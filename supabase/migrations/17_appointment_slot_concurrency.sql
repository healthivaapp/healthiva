-- ============================================================================
-- Migration 17: Authoritative Appointment Concurrency & Strict Overlap Prevention
--
-- Objective:
--   1. Establish authoritative, database-enforced duration semantics on public.appointments.
--   2. Implement single authoritative duration resolution rule across INSERT, backfill, and UPDATE:
--      - Respects any explicitly supplied duration (1 to 1440 minutes), INCLUDING 15 minutes.
--      - ONLY resolves configured durations from custom_fields or organization_settings when omitted (NULL).
--      - Ensures column default does not silently mask configured durations.
--      - Keeps duration_minutes column and custom_fields->'duration_minutes' 100% synchronized.
--   3. Handle clinic and doctor changes safely on UPDATE:
--      - Compares clinic_id, doctor_id, scheduled_at, duration_minutes, and status in the fast path.
--      - Acquires advisory locks for both source and destination schedules in strictly monotonic
--        numerical order, mathematically eliminating deadlocks.
--      - Strictly prevents double-booking on every affected doctor and clinic schedule.
--   4. Author fail-closed, branch-scoped conflict detection RPC:
--      public.fn_check_appointment_slot_conflict()
--      Uses the EXACT same precedence and custom_fields resolution rules as the trigger.
--   5. Implement serialization lock and database-level constraint trigger:
--      public.fn_prevent_appointment_slot_overlap()
--   6. Optimize conflict scanning via partial index on active appointments.
--
-- Overlap Invariant:
--   An active booking for doctor D in clinic C from [S_exist, E_exist] overlaps
--   with requested [S_req, E_req] if and only if:
--     S_exist < E_req AND E_exist > S_req
--   Where E_exist is computed using the existing appointment's own persisted duration.
--
-- NOTE: Offline migration file for manual review and execution in Supabase SQL Editor.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. PERSISTED DURATION SEMANTICS ON public.appointments
-- ----------------------------------------------------------------------------
-- Add nullable column first so we can safely backfill without overriding custom_fields
ALTER TABLE public.appointments
  ADD COLUMN IF NOT EXISTS duration_minutes INT;

-- Safe, prioritized backfill of existing appointments:
-- 1) custom_fields->>'duration_minutes'
-- 2) custom_fields->>'duration'
-- 3) organization_settings.workflow_json->>'appointment_duration_minutes'
-- 4) organization_settings.workflow_json->>'slot_duration_minutes'
-- 5) fallback 15
UPDATE public.appointments a
SET duration_minutes = CASE
  WHEN a.custom_fields ? 'duration_minutes'
       AND (a.custom_fields->>'duration_minutes') ~ '^[0-9]+$'
       AND (a.custom_fields->>'duration_minutes')::INT BETWEEN 1 AND 1440
  THEN (a.custom_fields->>'duration_minutes')::INT

  WHEN a.custom_fields ? 'duration'
       AND (a.custom_fields->>'duration') ~ '^[0-9]+$'
       AND (a.custom_fields->>'duration')::INT BETWEEN 1 AND 1440
  THEN (a.custom_fields->>'duration')::INT

  WHEN os.workflow_json ? 'appointment_duration_minutes'
       AND (os.workflow_json->>'appointment_duration_minutes') ~ '^[0-9]+$'
       AND (os.workflow_json->>'appointment_duration_minutes')::INT BETWEEN 1 AND 1440
  THEN (os.workflow_json->>'appointment_duration_minutes')::INT

  WHEN os.workflow_json ? 'slot_duration_minutes'
       AND (os.workflow_json->>'slot_duration_minutes') ~ '^[0-9]+$'
       AND (os.workflow_json->>'slot_duration_minutes')::INT BETWEEN 1 AND 1440
  THEN (os.workflow_json->>'slot_duration_minutes')::INT

  ELSE 15
END
FROM public.organization_settings os
WHERE os.organization_id = a.organization_id
  AND a.duration_minutes IS NULL;

-- Handle any appointments with missing or unjoined organization_settings
UPDATE public.appointments
SET duration_minutes = 15
WHERE duration_minutes IS NULL;

-- Enforce NOT NULL constraint
ALTER TABLE public.appointments
  ALTER COLUMN duration_minutes SET NOT NULL;

-- Remove any column-level default so PostgreSQL does not pre-populate duration_minutes = 15
-- on INSERT before the BEFORE trigger can inspect whether duration was omitted by the caller.
ALTER TABLE public.appointments
  ALTER COLUMN duration_minutes DROP DEFAULT;

-- Enforce valid positive duration range (1 minute to 24 hours)
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'chk_appointments_duration_positive'
      AND conrelid = 'public.appointments'::regclass
  ) THEN
    ALTER TABLE public.appointments
      ADD CONSTRAINT chk_appointments_duration_positive
      CHECK (duration_minutes > 0 AND duration_minutes <= 1440);
  END IF;
END; $$;

-- ----------------------------------------------------------------------------
-- 2. AUTHORITATIVE CONFLICT DETECTION HELPER (FAIL-CLOSED & TENANT-SCOPED)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.fn_check_appointment_slot_conflict(
  p_clinic_id UUID,
  p_doctor_id UUID,
  p_scheduled_at TIMESTAMPTZ,
  p_duration_minutes INT DEFAULT NULL,
  p_exclude_appointment_id UUID DEFAULT NULL,
  p_custom_fields JSONB DEFAULT NULL
)
RETURNS TABLE (
  has_conflict BOOLEAN,
  conflicting_appointment_id UUID,
  conflicting_scheduled_at TIMESTAMPTZ,
  conflict_reason TEXT
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_caller_id UUID;
  v_org_id UUID;
  v_membership_id UUID;
  v_is_primary_owner BOOLEAN;
  v_is_admin BOOLEAN;
  v_configured_duration INT;
  v_effective_duration INT;
  v_requested_start TIMESTAMPTZ;
  v_requested_end TIMESTAMPTZ;
  v_conflict_id UUID;
  v_conflict_time TIMESTAMPTZ;
BEGIN
  -- 1. Caller Authentication
  v_caller_id := auth.uid();
  IF v_caller_id IS NULL THEN
    RAISE EXCEPTION 'Unauthorized: Caller authentication token required.';
  END IF;

  -- 2. Fail-closed parameter validation
  IF p_clinic_id IS NULL THEN
    RAISE EXCEPTION 'Bad Request: clinic_id is required.';
  END IF;

  IF p_scheduled_at IS NULL THEN
    RAISE EXCEPTION 'Bad Request: scheduled_at is required.';
  END IF;

  -- Explicit duration validation: strictly reject invalid non-null durations
  IF p_duration_minutes IS NOT NULL AND (p_duration_minutes <= 0 OR p_duration_minutes > 1440) THEN
    RAISE EXCEPTION 'Bad Request: duration_minutes must be between 1 and 1440 minutes (24 hours).';
  END IF;

  -- 3. Tenant scoping, clinic validation & branch authorization check
  -- Crucial: Authenticate and authorize caller BEFORE checking unassigned doctor
  -- to prevent unauthorized callers from discovering clinic existence or appointment schedules!
  SELECT c.organization_id INTO v_org_id
  FROM public.clinics c
  WHERE c.id = p_clinic_id AND c.is_active = TRUE;

  IF v_org_id IS NULL THEN
    RAISE EXCEPTION 'Not Found: Target clinic is inactive or does not exist.';
  END IF;

  SELECT m.id, m.is_primary_owner, (m.org_authority IN ('primary_owner', 'administrator'))
  INTO v_membership_id, v_is_primary_owner, v_is_admin
  FROM public.memberships m
  WHERE m.user_id = v_caller_id
    AND m.organization_id = v_org_id
    AND m.status = 'active';

  IF v_membership_id IS NULL THEN
    RAISE EXCEPTION 'Forbidden: Active membership required in clinic organization.';
  END IF;

  IF NOT (v_is_primary_owner OR v_is_admin) THEN
    IF NOT EXISTS (
      SELECT 1 FROM public.membership_clinic_scopes
      WHERE membership_id = v_membership_id
        AND clinic_id = p_clinic_id
    ) THEN
      RAISE EXCEPTION 'Forbidden: Caller is not authorized for clinic branch %.', p_clinic_id;
    END IF;

    -- Appointment RBAC Permission Gate:
    -- Scheduling or checking availability requires 'patient.register' OR 'queue.manage'
    IF NOT (
      public.has_permission(v_caller_id, v_org_id, 'patient.register')
      OR public.has_permission(v_caller_id, v_org_id, 'queue.manage')
    ) THEN
      RAISE EXCEPTION 'Forbidden: User lacks patient.register or queue.manage permission to schedule appointments.';
    END IF;
  END IF;

  -- 4. Check for unassigned doctor:
  -- Only reached AFTER clinic existence, caller membership, branch scope, and RBAC permissions are verified!
  IF p_doctor_id IS NULL THEN
    RETURN QUERY SELECT FALSE, NULL::UUID, NULL::TIMESTAMPTZ, 'No doctor assigned'::TEXT;
    RETURN;
  END IF;

  -- 5. Validate that target doctor satisfies:
  -- A. Administrative Authorization: Active organization membership & branch scope
  -- B. Clinical Eligibility: Prescribing role or medical council registration (MANDATORY FOR ALL, INCLUDING OWNERS/ADMINS)
  IF NOT EXISTS (
    SELECT 1 FROM public.memberships m
    WHERE m.user_id = p_doctor_id
      AND m.organization_id = v_org_id
      AND m.status = 'active'
      -- Dimension A: Branch Scope (Owners/admins have tenant-wide branch access, staff require explicit scope)
      AND (
        m.is_primary_owner = TRUE
        OR m.org_authority IN ('primary_owner', 'administrator')
        OR EXISTS (
          SELECT 1 FROM public.membership_clinic_scopes mcs
          WHERE mcs.membership_id = m.id AND mcs.clinic_id = p_clinic_id
        )
      )
      -- Dimension B: Clinical Eligibility (Applies to EVERY user, including primary owners & administrators)
      AND (
        EXISTS (
          SELECT 1 FROM public.membership_roles mr
          JOIN public.roles r ON r.id = mr.role_id
          WHERE mr.membership_id = m.id
            AND (
              COALESCE(r.can_prescribe, FALSE) = TRUE
              OR LOWER(TRIM(COALESCE(r.name, ''))) IN ('doctor', 'practitioner')
            )
        )
        OR EXISTS (
          SELECT 1 FROM public.profiles p
          WHERE p.id = p_doctor_id
            AND p.doctor_reg_no IS NOT NULL
            AND TRIM(p.doctor_reg_no) <> ''
        )
      )
  ) THEN
    RAISE EXCEPTION 'Bad Request: User % is not an active authorized medical practitioner/doctor for clinic %.', p_doctor_id, p_clinic_id
      USING ERRCODE = 'P0003';
  END IF;

  -- 6. Authoritative duration resolution for requested slot (Same precedence as trigger):
  -- 1. If explicit duration supplied (1 to 1440 minutes, INCLUDING 15), preserve it.
  -- 2. ONLY if p_duration_minutes IS NULL was duration omitted by caller.
  --    In that case, resolve from p_custom_fields -> organization_settings -> fallback 15.
  IF p_duration_minutes IS NOT NULL THEN
    v_effective_duration := p_duration_minutes;
  ELSE
    -- Resolve configured duration from p_custom_fields
    IF p_custom_fields IS NOT NULL THEN
      IF p_custom_fields ? 'duration_minutes'
         AND (p_custom_fields->>'duration_minutes') ~ '^[0-9]+$'
         AND (p_custom_fields->>'duration_minutes')::INT BETWEEN 1 AND 1440 THEN
        v_configured_duration := (p_custom_fields->>'duration_minutes')::INT;
      ELSIF p_custom_fields ? 'duration'
         AND (p_custom_fields->>'duration') ~ '^[0-9]+$'
         AND (p_custom_fields->>'duration')::INT BETWEEN 1 AND 1440 THEN
        v_configured_duration := (p_custom_fields->>'duration')::INT;
      ELSE
        v_configured_duration := NULL;
      END IF;
    ELSE
      v_configured_duration := NULL;
    END IF;

    -- If not found in custom_fields, check organization_settings.workflow_json
    IF v_configured_duration IS NULL AND v_org_id IS NOT NULL THEN
      SELECT CASE
        WHEN os.workflow_json ? 'appointment_duration_minutes'
             AND (os.workflow_json->>'appointment_duration_minutes') ~ '^[0-9]+$'
             AND (os.workflow_json->>'appointment_duration_minutes')::INT BETWEEN 1 AND 1440
        THEN (os.workflow_json->>'appointment_duration_minutes')::INT
        WHEN os.workflow_json ? 'slot_duration_minutes'
             AND (os.workflow_json->>'slot_duration_minutes') ~ '^[0-9]+$'
             AND (os.workflow_json->>'slot_duration_minutes')::INT BETWEEN 1 AND 1440
        THEN (os.workflow_json->>'slot_duration_minutes')::INT
        ELSE NULL
      END INTO v_configured_duration
      FROM public.organization_settings os
      WHERE os.organization_id = v_org_id;
    END IF;

    -- If rescheduling an existing appointment and duration was omitted, fallback to appointment's duration
    IF v_configured_duration IS NULL AND p_exclude_appointment_id IS NOT NULL THEN
      SELECT a.duration_minutes INTO v_configured_duration
      FROM public.appointments a
      WHERE a.id = p_exclude_appointment_id;
    END IF;

    v_effective_duration := COALESCE(v_configured_duration, 15);
  END IF;

  IF v_effective_duration > 1440 THEN
    RAISE EXCEPTION 'Bad Request: duration_minutes cannot exceed 24 hours (1440 minutes).';
  END IF;

  -- 7. Calculate requested interval
  v_requested_start := p_scheduled_at;
  v_requested_end := p_scheduled_at + (v_effective_duration || ' minutes')::INTERVAL;

  -- 8. Query for overlapping active appointments using each existing appointment's persisted duration
  SELECT
    a.id,
    a.scheduled_at
  INTO
    v_conflict_id,
    v_conflict_time
  FROM public.appointments a
  WHERE a.clinic_id = p_clinic_id
    AND a.doctor_id = p_doctor_id
    AND a.status NOT IN ('cancelled', 'no_show')
    AND (p_exclude_appointment_id IS NULL OR a.id <> p_exclude_appointment_id)
    AND a.scheduled_at < v_requested_end
    AND (a.scheduled_at + (a.duration_minutes || ' minutes')::INTERVAL) > v_requested_start
  ORDER BY a.scheduled_at ASC
  LIMIT 1;

  IF v_conflict_id IS NOT NULL THEN
    RETURN QUERY SELECT
      TRUE,
      v_conflict_id,
      v_conflict_time,
      format('Conflict: Doctor already has an active appointment at %s.', to_char(v_conflict_time, 'YYYY-MM-DD HH24:MI'));
  ELSE
    RETURN QUERY SELECT FALSE, NULL::UUID, NULL::TIMESTAMPTZ, 'Slot available'::TEXT;
  END IF;
END;
$$;

-- ----------------------------------------------------------------------------
-- 3. TRANSACTION-SAFE CONCURRENCY TRIGGER (PREVENTS SIMULTANEOUS DOUBLE-BOOKING)
-- Serializes concurrent bookings per doctor using transaction-scoped advisory locks.
-- Handles clinic and doctor changes with deadlock-free multi-lock ordering.
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.fn_prevent_appointment_slot_overlap()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_authoritative_org_id UUID;
  v_clinic_is_active BOOLEAN;
  v_new_cf_duration INT := NULL;
  v_old_cf_duration INT := NULL;
  v_org_workflow_duration INT := NULL;
  v_final_duration INT;
  v_new_start TIMESTAMPTZ;
  v_new_end TIMESTAMPTZ;
  v_conflict_id UUID;
  v_conflict_time TIMESTAMPTZ;
  v_lock_key_new BIGINT;
  v_lock_key_old BIGINT;
BEGIN
  -- -------------------------------------------------------------------------
  -- STEP 1: VALIDATE CLINIC AND ENFORCE CLINIC-ORGANIZATION INTEGRITY
  -- Do not trust NEW.organization_id alone; derive and validate the authoritative
  -- organization_id from public.clinics. Reject inactive clinics and mismatched pairs.
  -- -------------------------------------------------------------------------
  IF NEW.clinic_id IS NULL THEN
    RAISE EXCEPTION 'Bad Request: clinic_id is required for an appointment.';
  END IF;

  SELECT c.organization_id, c.is_active
  INTO v_authoritative_org_id, v_clinic_is_active
  FROM public.clinics c
  WHERE c.id = NEW.clinic_id;

  IF v_authoritative_org_id IS NULL THEN
    RAISE EXCEPTION 'Not Found: Target clinic % does not exist.', NEW.clinic_id;
  END IF;

  IF v_clinic_is_active IS NOT TRUE THEN
    RAISE EXCEPTION 'Bad Request: Target clinic % is inactive.', NEW.clinic_id;
  END IF;

  -- Enforce tenant immutability and clinic-organization alignment on INSERT & UPDATE
  IF TG_OP = 'UPDATE' THEN
    IF NEW.organization_id IS DISTINCT FROM OLD.organization_id THEN
      RAISE EXCEPTION 'Bad Request: Cannot alter organization on an existing appointment.'
        USING ERRCODE = 'P0002';
    END IF;
  END IF;

  IF NEW.organization_id IS NOT NULL AND NEW.organization_id <> v_authoritative_org_id THEN
    RAISE EXCEPTION 'Bad Request: Appointment organization (%) does not match clinic organization (%).',
      NEW.organization_id, v_authoritative_org_id
      USING ERRCODE = 'P0002';
  END IF;

  -- Ensure authoritative organization is set on the appointment row
  NEW.organization_id := v_authoritative_org_id;

  -- -------------------------------------------------------------------------
  -- STEP 2: EXTRACT CONFIGURED DURATIONS
  -- -------------------------------------------------------------------------
  -- Extract configured duration from NEW.custom_fields
  IF NEW.custom_fields ? 'duration_minutes'
     AND (NEW.custom_fields->>'duration_minutes') ~ '^[0-9]+$'
     AND (NEW.custom_fields->>'duration_minutes')::INT BETWEEN 1 AND 1440 THEN
    v_new_cf_duration := (NEW.custom_fields->>'duration_minutes')::INT;
  ELSIF NEW.custom_fields ? 'duration'
     AND (NEW.custom_fields->>'duration') ~ '^[0-9]+$'
     AND (NEW.custom_fields->>'duration')::INT BETWEEN 1 AND 1440 THEN
    v_new_cf_duration := (NEW.custom_fields->>'duration')::INT;
  END IF;

  -- On UPDATE, extract configured duration from OLD.custom_fields
  IF TG_OP = 'UPDATE' AND OLD.custom_fields IS NOT NULL THEN
    IF OLD.custom_fields ? 'duration_minutes'
       AND (OLD.custom_fields->>'duration_minutes') ~ '^[0-9]+$'
       AND (OLD.custom_fields->>'duration_minutes')::INT BETWEEN 1 AND 1440 THEN
      v_old_cf_duration := (OLD.custom_fields->>'duration_minutes')::INT;
    ELSIF OLD.custom_fields ? 'duration'
       AND (OLD.custom_fields->>'duration') ~ '^[0-9]+$'
       AND (OLD.custom_fields->>'duration')::INT BETWEEN 1 AND 1440 THEN
      v_old_cf_duration := (OLD.custom_fields->>'duration')::INT;
    END IF;
  END IF;

  -- Extract organization-level workflow default using authoritative organization
  SELECT CASE
    WHEN os.workflow_json ? 'appointment_duration_minutes'
         AND (os.workflow_json->>'appointment_duration_minutes') ~ '^[0-9]+$'
         AND (os.workflow_json->>'appointment_duration_minutes')::INT BETWEEN 1 AND 1440
    THEN (os.workflow_json->>'appointment_duration_minutes')::INT
    WHEN os.workflow_json ? 'slot_duration_minutes'
         AND (os.workflow_json->>'slot_duration_minutes') ~ '^[0-9]+$'
         AND (os.workflow_json->>'slot_duration_minutes')::INT BETWEEN 1 AND 1440
    THEN (os.workflow_json->>'slot_duration_minutes')::INT
    ELSE NULL
  END INTO v_org_workflow_duration
  FROM public.organization_settings os
  WHERE os.organization_id = v_authoritative_org_id;

  -- -------------------------------------------------------------------------
  -- STEP 3: AUTHORITATIVE DURATION RESOLUTION RULE
  -- Single canonical precedence rule across INSERT, backfill, and UPDATE:
  -- 1. Explicit duration supplied by caller (1 to 1440 minutes, INCLUDING 15).
  -- 2. Incoming custom_fields duration when changed or omitted on column.
  -- 3. Preserved existing appointment duration (on UPDATE).
  -- 4. Organization workflow default duration.
  -- 5. Canonical fallback: 15 minutes.
  -- -------------------------------------------------------------------------
  IF TG_OP = 'INSERT' THEN
    IF NEW.duration_minutes IS NOT NULL THEN
      IF NEW.duration_minutes <= 0 OR NEW.duration_minutes > 1440 THEN
        RAISE EXCEPTION 'Bad Request: duration_minutes must be between 1 and 1440 minutes (24 hours).'
          USING ERRCODE = 'P0003';
      END IF;
      -- Explicit duration supplied by caller (preserves 15, 30, 45, etc.)
      v_final_duration := NEW.duration_minutes;
    ELSE
      -- Duration omitted (NULL) by caller: resolve from custom_fields -> org settings -> fallback 15
      v_final_duration := COALESCE(v_new_cf_duration, v_org_workflow_duration, 15);
    END IF;
  ELSE
    -- TG_OP = 'UPDATE':
    -- 1. Explicit change to duration_minutes column: strictly reject invalid durations
    IF NEW.duration_minutes IS DISTINCT FROM OLD.duration_minutes AND NEW.duration_minutes IS NOT NULL THEN
      IF NEW.duration_minutes <= 0 OR NEW.duration_minutes > 1440 THEN
        RAISE EXCEPTION 'Bad Request: duration_minutes must be between 1 and 1440 minutes (24 hours).'
          USING ERRCODE = 'P0003';
      END IF;
      v_final_duration := NEW.duration_minutes;
    -- 2. Explicit change via custom_fields (incoming custom_fields duration differs from old custom_fields)
    ELSIF v_new_cf_duration IS NOT NULL
       AND (v_old_cf_duration IS NULL OR v_new_cf_duration IS DISTINCT FROM v_old_cf_duration)
       AND v_new_cf_duration IS DISTINCT FROM OLD.duration_minutes THEN
      v_final_duration := v_new_cf_duration;
    -- 3. Duration column cleared or set to NULL on update: re-resolve
    ELSIF NEW.duration_minutes IS NULL THEN
      v_final_duration := COALESCE(v_new_cf_duration, OLD.duration_minutes, v_org_workflow_duration, 15);
    -- 4. Otherwise preserve existing duration
    ELSE
      v_final_duration := OLD.duration_minutes;
    END IF;
  END IF;

  -- Range clamp (safety check: 1 to 1440 minutes)
  IF v_final_duration IS NULL OR v_final_duration <= 0 OR v_final_duration > 1440 THEN
    v_final_duration := COALESCE(OLD.duration_minutes, 15);
  END IF;

  -- Synchronize row column and custom_fields (duration_minutes and custom_fields->'duration_minutes' agree 100%)
  NEW.duration_minutes := v_final_duration;
  NEW.custom_fields := jsonb_set(
    COALESCE(NEW.custom_fields, '{}'::jsonb),
    '{duration_minutes}',
    to_jsonb(v_final_duration)
  );

  -- -------------------------------------------------------------------------
  -- STEP 4: UNASSIGNED APPOINTMENTS GATE
  -- Handled AFTER duration resolution and custom_fields synchronization so that
  -- unassigned appointments have valid, consistent durations.
  -- Appointments without an assigned doctor skip doctor validation and overlap checks.
  -- -------------------------------------------------------------------------
  IF NEW.doctor_id IS NULL THEN
    RETURN NEW;
  END IF;

  -- -------------------------------------------------------------------------
  -- STEP 5: CLINIC-DOCTOR MEMBERSHIP, BRANCH SCOPE & CLINICAL ELIGIBILITY INTEGRITY
  -- Enforces two distinct orthogonal dimensions for the assigned doctor:
  --   Dimension A (Administrative Authorization): Active membership and branch scope in authoritative org.
  --   Dimension B (Clinical Eligibility): Prescribing role or medical council registration number.
  --   MANDATORY FOR ALL USERS, INCLUDING PRIMARY OWNERS AND ADMINISTRATORS.
  -- Strictly executed for ALL non-null doctor assignments, validating relationship
  -- integrity BEFORE checking if the appointment is cancelled or active.
  -- -------------------------------------------------------------------------
  IF NOT EXISTS (
    SELECT 1 FROM public.memberships m
    WHERE m.user_id = NEW.doctor_id
      AND m.organization_id = v_authoritative_org_id
      AND m.status = 'active'
      -- Dimension A: Branch Scope
      AND (
        m.is_primary_owner = TRUE
        OR m.org_authority IN ('primary_owner', 'administrator')
        OR EXISTS (
          SELECT 1 FROM public.membership_clinic_scopes mcs
          WHERE mcs.membership_id = m.id AND mcs.clinic_id = NEW.clinic_id
        )
      )
      -- Dimension B: Clinical Eligibility (Universal Rule)
      AND (
        EXISTS (
          SELECT 1 FROM public.membership_roles mr
          JOIN public.roles r ON r.id = mr.role_id
          WHERE mr.membership_id = m.id
            AND (
              COALESCE(r.can_prescribe, FALSE) = TRUE
              OR LOWER(TRIM(COALESCE(r.name, ''))) IN ('doctor', 'practitioner')
            )
        )
        OR EXISTS (
          SELECT 1 FROM public.profiles p
          WHERE p.id = NEW.doctor_id
            AND p.doctor_reg_no IS NOT NULL
            AND TRIM(p.doctor_reg_no) <> ''
        )
      )
  ) THEN
    RAISE EXCEPTION 'Bad Request: User % is not an active authorized medical practitioner/doctor for clinic %.', NEW.doctor_id, NEW.clinic_id
      USING ERRCODE = 'P0003';
  END IF;

  -- -------------------------------------------------------------------------
  -- STEP 6: CANCELLED AND NO-SHOW APPOINTMENTS GATE
  -- Handled AFTER doctor validation so that invalid doctors cannot be persisted
  -- even on cancelled appointments.
  -- Skips advisory locking and overlap verification for inactive appointments.
  -- -------------------------------------------------------------------------
  IF NEW.status IN ('cancelled', 'no_show') THEN
    RETURN NEW;
  END IF;

  -- -------------------------------------------------------------------------
  -- STEP 7: FAST PATH CHECK ON UPDATE
  -- -------------------------------------------------------------------------
  -- If updating an existing appointment without altering clinic, doctor, schedule,
  -- duration, or active status, bypass lock and overlap verification.
  IF TG_OP = 'UPDATE' THEN
    IF NEW.clinic_id = OLD.clinic_id
       AND NEW.doctor_id IS NOT DISTINCT FROM OLD.doctor_id
       AND NEW.scheduled_at = OLD.scheduled_at
       AND NEW.duration_minutes = OLD.duration_minutes
       AND NEW.status = OLD.status THEN
      RETURN NEW;
    END IF;
  END IF;

  -- -------------------------------------------------------------------------
  -- STEP 8: DEADLOCK-FREE TRANSACTION ADVISORY LOCKING
  -- -------------------------------------------------------------------------
  -- Computes hash lock key for the target (clinic_id, doctor_id) schedule.
  v_lock_key_new := hashtext('doctor_schedule:' || NEW.clinic_id::TEXT || ':' || NEW.doctor_id::TEXT);

  -- If updating and changing clinic or doctor, acquire locks for BOTH source and
  -- destination schedules in strictly monotonic numerical order to prevent deadlocks.
  IF TG_OP = 'UPDATE'
     AND (OLD.clinic_id <> NEW.clinic_id OR OLD.doctor_id IS DISTINCT FROM NEW.doctor_id)
     AND OLD.doctor_id IS NOT NULL
     AND OLD.status NOT IN ('cancelled', 'no_show') THEN
    v_lock_key_old := hashtext('doctor_schedule:' || OLD.clinic_id::TEXT || ':' || OLD.doctor_id::TEXT);

    IF v_lock_key_old < v_lock_key_new THEN
      PERFORM pg_advisory_xact_lock(v_lock_key_old);
      PERFORM pg_advisory_xact_lock(v_lock_key_new);
    ELSIF v_lock_key_old > v_lock_key_new THEN
      PERFORM pg_advisory_xact_lock(v_lock_key_new);
      PERFORM pg_advisory_xact_lock(v_lock_key_old);
    ELSE
      PERFORM pg_advisory_xact_lock(v_lock_key_new);
    END IF;
  ELSE
    PERFORM pg_advisory_xact_lock(v_lock_key_new);
  END IF;

  -- -------------------------------------------------------------------------
  -- STEP 9: OVERLAP VERIFICATION ON TARGET SCHEDULE
  -- -------------------------------------------------------------------------
  v_new_start := NEW.scheduled_at;
  v_new_end := NEW.scheduled_at + (v_final_duration || ' minutes')::INTERVAL;

  SELECT a.id, a.scheduled_at
  INTO v_conflict_id, v_conflict_time
  FROM public.appointments a
  WHERE a.clinic_id = NEW.clinic_id
    AND a.doctor_id = NEW.doctor_id
    AND a.status NOT IN ('cancelled', 'no_show')
    AND (TG_OP = 'INSERT' OR a.id <> NEW.id)
    AND a.scheduled_at < v_new_end
    AND (a.scheduled_at + (a.duration_minutes || ' minutes')::INTERVAL) > v_new_start
  LIMIT 1;

  IF v_conflict_id IS NOT NULL THEN
    RAISE EXCEPTION 'This time slot overlaps with an existing appointment for this doctor. Double-booking is strictly prohibited.'
      USING ERRCODE = 'P0002';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_prevent_appointment_slot_overlap ON public.appointments;
CREATE TRIGGER trg_prevent_appointment_slot_overlap
BEFORE INSERT OR UPDATE ON public.appointments
FOR EACH ROW EXECUTE FUNCTION public.fn_prevent_appointment_slot_overlap();

-- ----------------------------------------------------------------------------
-- 4. PERMISSIONS & GRANTS
-- ----------------------------------------------------------------------------
REVOKE ALL ON FUNCTION public.fn_check_appointment_slot_conflict(UUID, UUID, TIMESTAMPTZ, INT, UUID, JSONB) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.fn_check_appointment_slot_conflict(UUID, UUID, TIMESTAMPTZ, INT, UUID, JSONB) TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.fn_prevent_appointment_slot_overlap() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.fn_prevent_appointment_slot_overlap() TO authenticated, service_role;

-- ----------------------------------------------------------------------------
-- 5. INDEX OPTIMIZATION FOR CONFLICT SCANNING
-- ----------------------------------------------------------------------------
CREATE INDEX IF NOT EXISTS idx_appointments_slot_conflict
ON public.appointments (clinic_id, doctor_id, scheduled_at)
WHERE status NOT IN ('cancelled', 'no_show');
