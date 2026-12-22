-- ============================================================================
-- Migration 21: Patient Lifecycle & Qualifying Activity Tracking (Final Hardened)
-- ============================================================================
-- Architectural Invariants & Safety Mandates:
--   1. Column Addition Without Default:
--      Adds `last_activity_at TIMESTAMPTZ` without a default value initially.
--      Guarantees existing rows remain NULL during schema migration, preventing
--      premature `NOW()` population and allowing accurate historical backfill.
--   2. Appointment Attendance Invariant & Schema Enhancement:
--      Adds `checked_in_at TIMESTAMPTZ` to `public.appointments` to record genuine
--      clinical attendance. General `updated_at` and future `scheduled_at` are
--      NEVER used as qualifying activity, preventing administrative edits from
--      accidentally resetting inactivity or reactivating patients.
--   3. Strict Attendance Timestamp Guards (Anti-Future Invariant):
--      Attendance timestamps are strictly non-future (`checked_in_at <= NOW()`).
--      If `checked_in_at` is NULL or in the future (`checked_in_at > NOW()`),
--      the trigger exits immediately without updating patient activity or reactivating.
--      Invalid future timestamps are NEVER replaced with `NOW()`.
--   4. Genuine Attendance Transition Guards:
--      Only genuine transitions from a non-attended status (or INSERT) into
--      'checked_in' or 'completed' may record activity or reactivate patients.
--      Stale completions (e.g. checked_in -> completed) and administrative updates
--      (completed -> completed) do NOT record new activity or trigger reactivations.
--   5. Consistent Encounter Qualification & NULL Status Rejection:
--      Encounter trigger explicitly rejects NULL and non-qualifying queue statuses.
--      Historical backfill and live trigger use the EXACT same qualifying whitelist:
--      ('waiting', 'called', 'in_consultation', 'completed').
--      Cancelled visits, scheduled bookings, and no-shows are strictly excluded.
--   6. Administrative Edit Guards:
--      Encounter and appointment triggers exit immediately when status and timestamps
--      are unchanged, ensuring note edits, billing updates, and vitals recording
--      do not trigger false reactivations or spurious audit events.
--   7. Strict Privilege Hardening & Tenant Isolation:
--      The lifecycle stored procedure explicitly REVOKES execution from PUBLIC,
--      anon, and authenticated roles, and GRANTS execution only to service_role
--      and postgres. Supports optional tenant parameter `p_organization_id UUID`.
--   8. Single Scheduler Architecture (Vercel Cron Exclusivity):
--      Scheduling is exclusively executed by Vercel Cron targeting the authenticated
--      Next.js route `/api/cron/patient-lifecycle` at 02:00 IST (20:30 UTC).
--      No duplicate in-database pg_cron jobs are registered.
--   9. Immutable Audit Logging & Zero Hard Deletions:
--      Every automated lifecycle transition and clinical reactivation records
--      exactly ONE immutable event into `public.audit_events`. Zero hard deletions.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. ADD LIFECYCLE & ATTENDANCE COLUMNS (NULLABLE, NO DEFAULT)
-- ----------------------------------------------------------------------------
ALTER TABLE public.patients
  ADD COLUMN IF NOT EXISTS last_activity_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS inactivated_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS archived_at TIMESTAMPTZ;

-- Smallest safe schema enhancement: record genuine attendance on appointments
ALTER TABLE public.appointments
  ADD COLUMN IF NOT EXISTS checked_in_at TIMESTAMPTZ;

-- ----------------------------------------------------------------------------
-- 2. BACKFILL APPOINTMENT ATTENDANCE TIMESTAMPS
-- ----------------------------------------------------------------------------
-- 2A. Deterministic backfill for appointments that have linked encounters:
-- Aggregates qualifying encounter attendance by appointment_id using MAX(checked_in_at)
-- to ensure deterministic UPDATE behavior when multiple encounters match an appointment.
WITH qualifying_encounter_attendance AS (
  SELECT
    e.appointment_id,
    MAX(e.checked_in_at) AS latest_checked_in_at
  FROM public.encounters e
  WHERE e.appointment_id IS NOT NULL
    AND e.checked_in_at IS NOT NULL
    AND e.checked_in_at <= NOW()
    AND e.queue_status IS NOT NULL
    AND e.queue_status IN ('waiting', 'called', 'in_consultation', 'completed')
  GROUP BY e.appointment_id
)
UPDATE public.appointments a
SET checked_in_at = qea.latest_checked_in_at
FROM qualifying_encounter_attendance qea
WHERE a.id = qea.appointment_id
  AND a.checked_in_at IS NULL;

-- 2B. Documented historical limitation & inferred backfill for unlinked appointments:
-- HISTORICAL LIMITATION NOTICE: Prior to Migration 21, `public.appointments` lacked
-- a dedicated `checked_in_at` column. When historical appointments with status
-- IN ('checked_in', 'completed') lack a linked encounter, the actual physical check-in
-- time was not persisted.
-- For these historical rows only, past `scheduled_at` (strictly <= NOW()) is used as
-- an INFERRED attendance baseline. This is explicitly an inferred historical timestamp,
-- not an exact physical check-in time.
-- Safety Invariants Applied:
--   - Applies ONLY to appointments with status 'checked_in' or 'completed'.
--   - scheduled_at must be non-null and <= NOW().
--   - checked_in_at must be NULL.
--   - Appointments with a qualifying linked encounter are strictly excluded from inferred backfill.
--   - Does NOT use `updated_at` (avoids administrative edits, batch scripts, or note updates).
--   - Does NOT use future `scheduled_at` (future dates cannot represent attendance).
--   - Does NOT invent timestamps for missing scheduled_at dates.
UPDATE public.appointments a
SET checked_in_at = a.scheduled_at
WHERE a.status IN ('checked_in', 'completed')
  AND a.checked_in_at IS NULL
  AND a.scheduled_at IS NOT NULL
  AND a.scheduled_at <= NOW()
  AND NOT EXISTS (
    SELECT 1
    FROM public.encounters e
    WHERE e.appointment_id = a.id
      AND e.queue_status IS NOT NULL
      AND e.queue_status IN ('waiting', 'called', 'in_consultation', 'completed')
  );

-- ----------------------------------------------------------------------------
-- 3. HISTORICAL PATIENT ACTIVITY BACKFILL
-- ----------------------------------------------------------------------------
-- Resolves the true latest qualifying clinical activity across:
--   a) Encounters: completed_at, called_at, checked_in_at, created_at
--      WHERE queue_status IN ('waiting', 'called', 'in_consultation', 'completed')
--      (strictly <= NOW())
--   b) Attended Appointments: checked_in_at (strictly <= NOW())
--      WHERE status IN ('checked_in', 'completed')
--   c) Registration Baseline: p.created_at (strictly <= NOW())
-- Overwrites ZERO non-null values; excludes all future/cancelled/no-show records.
WITH qualifying_encounter_activity AS (
  SELECT
    e.patient_id,
    MAX(
      GREATEST(
        CASE WHEN e.completed_at IS NOT NULL AND e.completed_at <= NOW() THEN e.completed_at END,
        CASE WHEN e.called_at IS NOT NULL AND e.called_at <= NOW() THEN e.called_at END,
        CASE WHEN e.checked_in_at IS NOT NULL AND e.checked_in_at <= NOW() THEN e.checked_in_at END,
        CASE WHEN e.created_at IS NOT NULL AND e.created_at <= NOW() THEN e.created_at END
      )
    ) AS latest_encounter_at
  FROM public.encounters e
  WHERE e.queue_status IS NOT NULL
    AND e.queue_status IN ('waiting', 'called', 'in_consultation', 'completed')
  GROUP BY e.patient_id
),
qualifying_appointment_activity AS (
  SELECT
    a.patient_id,
    MAX(
      CASE WHEN a.checked_in_at IS NOT NULL AND a.checked_in_at <= NOW() THEN a.checked_in_at END
    ) AS latest_appointment_at
  FROM public.appointments a
  WHERE a.status IS NOT NULL
    AND a.status IN ('checked_in', 'completed')
    AND a.checked_in_at IS NOT NULL
    AND a.checked_in_at <= NOW()
  GROUP BY a.patient_id
),
patient_resolved_activity AS (
  SELECT
    p.id AS patient_id,
    GREATEST(
      CASE WHEN p.created_at IS NOT NULL AND p.created_at <= NOW() THEN p.created_at ELSE NOW() END,
      COALESCE(qe.latest_encounter_at, '-infinity'::timestamptz),
      COALESCE(qa.latest_appointment_at, '-infinity'::timestamptz)
    ) AS resolved_last_activity_at
  FROM public.patients p
  LEFT JOIN qualifying_encounter_activity qe ON qe.patient_id = p.id
  LEFT JOIN qualifying_appointment_activity qa ON qa.patient_id = p.id
  WHERE p.last_activity_at IS NULL
)
UPDATE public.patients p
SET last_activity_at = LEAST(pra.resolved_last_activity_at, NOW())
FROM patient_resolved_activity pra
WHERE p.id = pra.patient_id
  AND p.last_activity_at IS NULL;

-- Safe fallback: Any remaining NULL rows set strictly to their registration created_at (capped at NOW())
UPDATE public.patients
SET last_activity_at = LEAST(COALESCE(created_at, NOW()), NOW())
WHERE last_activity_at IS NULL;

-- ----------------------------------------------------------------------------
-- 4. SET DEFAULT NOW() FOR FUTURE PATIENT REGISTRATIONS
-- ----------------------------------------------------------------------------
ALTER TABLE public.patients
  ALTER COLUMN last_activity_at SET DEFAULT NOW();

-- ----------------------------------------------------------------------------
-- 5. PERFORMANCE & TENANT LIFECYCLE INDEXES
-- ----------------------------------------------------------------------------
CREATE INDEX IF NOT EXISTS idx_patients_org_lifecycle
  ON public.patients (organization_id, status, last_activity_at, inactivated_at);

CREATE INDEX IF NOT EXISTS idx_encounters_patient_lifecycle_activity
  ON public.encounters (patient_id, queue_status, checked_in_at, completed_at)
  WHERE queue_status IN ('waiting', 'called', 'in_consultation', 'completed');

CREATE INDEX IF NOT EXISTS idx_appointments_patient_lifecycle_activity
  ON public.appointments (patient_id, status, checked_in_at)
  WHERE status IN ('checked_in', 'completed');

-- ----------------------------------------------------------------------------
-- 6. CLINICAL ENCOUNTER ACTIVITY & REACTIVATION TRIGGER
-- ----------------------------------------------------------------------------
-- Fires when an encounter transitions into a qualifying clinical queue status.
-- Excludes:
--   - NULL or non-qualifying statuses
--   - Cancelled visits (`queue_status = 'cancelled'`)
--   - Administrative edits (no change in queue_status, checked_in_at, completed_at)
--   - Future event timestamps
CREATE OR REPLACE FUNCTION public.fn_sync_patient_activity_on_encounter()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_prev_status VARCHAR(50);
  v_event_ts TIMESTAMPTZ;
BEGIN
  -- 1. Explicitly reject NULL and non-qualifying queue statuses
  IF NEW.queue_status IS NULL
     OR NEW.queue_status NOT IN ('waiting', 'called', 'in_consultation', 'completed') THEN
    RETURN NEW;
  END IF;

  -- 2. Prevent administrative updates from resetting activity or reactivating
  IF TG_OP = 'UPDATE' AND (
    OLD.queue_status = NEW.queue_status AND
    (OLD.checked_in_at IS NOT DISTINCT FROM NEW.checked_in_at) AND
    (OLD.completed_at IS NOT DISTINCT FROM NEW.completed_at)
  ) THEN
    RETURN NEW;
  END IF;

  -- 3. Resolve genuine non-future clinical timestamp
  v_event_ts := GREATEST(
    CASE WHEN NEW.completed_at IS NOT NULL AND NEW.completed_at <= NOW() THEN NEW.completed_at END,
    CASE WHEN NEW.called_at IS NOT NULL AND NEW.called_at <= NOW() THEN NEW.called_at END,
    CASE WHEN NEW.checked_in_at IS NOT NULL AND NEW.checked_in_at <= NOW() THEN NEW.checked_in_at END,
    CASE WHEN NEW.created_at IS NOT NULL AND NEW.created_at <= NOW() THEN NEW.created_at END
  );

  IF v_event_ts IS NULL THEN
    RETURN NEW;
  END IF;

  -- Fetch current patient status
  SELECT status INTO v_prev_status
  FROM public.patients
  WHERE id = NEW.patient_id;

  -- Update last_activity_at; reactivate if previously inactive or archived
  UPDATE public.patients
  SET
    last_activity_at = GREATEST(COALESCE(last_activity_at, '-infinity'::timestamptz), v_event_ts),
    status = 'active',
    inactivated_at = NULL,
    archived_at = NULL,
    updated_at = NOW()
  WHERE id = NEW.patient_id;

  -- Audit log clinical reactivation ONLY if the patient was previously inactive or archived
  IF v_prev_status IN ('inactive', 'archived') THEN
    INSERT INTO public.audit_events (
      organization_id,
      actor_user_id,
      action,
      entity_type,
      entity_id,
      details_json,
      occurred_at
    ) VALUES (
      NEW.organization_id,
      NULL,
      'patient.lifecycle.reactivated',
      'patient',
      NEW.patient_id,
      jsonb_build_object(
        'previous_status', v_prev_status,
        'new_status', 'active',
        'trigger_source', 'encounter',
        'source_id', NEW.id,
        'queue_status', NEW.queue_status,
        'event_timestamp', v_event_ts,
        'transition_type', 'clinical_reactivation'
      ),
      NOW()
    );
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.fn_sync_patient_activity_on_encounter() FROM PUBLIC, anon;

DROP TRIGGER IF EXISTS trg_sync_patient_activity_on_encounter ON public.encounters;
CREATE TRIGGER trg_sync_patient_activity_on_encounter
  AFTER INSERT OR UPDATE OF queue_status, checked_in_at, completed_at
  ON public.encounters
  FOR EACH ROW
  EXECUTE FUNCTION public.fn_sync_patient_activity_on_encounter();

-- ----------------------------------------------------------------------------
-- 7. APPOINTMENT CLINICAL ATTENDANCE & REACTIVATION TRIGGERS
-- ----------------------------------------------------------------------------
-- 7A. BEFORE Trigger: Automatically records checked_in_at on genuine attendance transition
-- Assigns NOW() only when an appointment genuinely transitions into 'checked_in' or 'completed'
-- from a non-attended status (or on new INSERT) AND has no attendance timestamp.
CREATE OR REPLACE FUNCTION public.fn_assign_appointment_checked_in_at()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF NEW.status IN ('checked_in', 'completed')
     AND (TG_OP = 'INSERT' OR OLD.status IS NULL OR OLD.status NOT IN ('checked_in', 'completed'))
     AND NEW.checked_in_at IS NULL THEN
    NEW.checked_in_at := NOW();
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.fn_assign_appointment_checked_in_at() FROM PUBLIC, anon;

DROP TRIGGER IF EXISTS trg_assign_appointment_checked_in_at ON public.appointments;
CREATE TRIGGER trg_assign_appointment_checked_in_at
  BEFORE INSERT OR UPDATE OF status, checked_in_at
  ON public.appointments
  FOR EACH ROW
  EXECUTE FUNCTION public.fn_assign_appointment_checked_in_at();

-- 7B. AFTER Trigger: Synchronizes patient activity and triggers reactivation
-- Strict Attendance Transition & Timestamp Guards:
--   - Rejects NULL or non-attended statuses ('scheduled', 'cancelled', 'no_show').
--   - Rejects UPDATEs if OLD.status was already 'checked_in' or 'completed' (skips stale completion
--     transitions such as checked_in -> completed and administrative edits like completed -> completed).
--   - Only genuine transitions from a non-attended status (or INSERT) into 'checked_in' or 'completed'
--     qualify to update patient activity.
--   - If `NEW.checked_in_at` is NULL or in the future (`NEW.checked_in_at > NOW()`),
--     returns immediately without modifying patient activity or reactivating the patient.
--   - Never invents timestamps or replaces future timestamps with `NOW()`.
CREATE OR REPLACE FUNCTION public.fn_sync_patient_activity_on_appointment()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_prev_status VARCHAR(50);
  v_event_ts TIMESTAMPTZ;
BEGIN
  -- 1. Ignore NULL or non-attended statuses (scheduled, cancelled, no_show)
  IF NEW.status IS NULL OR NEW.status NOT IN ('checked_in', 'completed') THEN
    RETURN NEW;
  END IF;

  -- 2. Skip if OLD.status was already 'checked_in' or 'completed'
  --    Prevents stale appointment completion (checked_in -> completed) and administrative updates
  --    (completed -> completed) from resetting patient activity or reactivating the patient.
  IF TG_OP = 'UPDATE' AND (OLD.status IS NOT NULL AND OLD.status IN ('checked_in', 'completed')) THEN
    RETURN NEW;
  END IF;

  -- 3. Strict attendance timestamp verification:
  --    If checked_in_at is NULL or in the future, do not invent a timestamp and do not replace with NOW().
  --    Return immediately without updating activity or reactivating.
  IF NEW.checked_in_at IS NULL OR NEW.checked_in_at > NOW() THEN
    RETURN NEW;
  END IF;

  v_event_ts := NEW.checked_in_at;

  SELECT status INTO v_prev_status
  FROM public.patients
  WHERE id = NEW.patient_id;

  UPDATE public.patients
  SET
    last_activity_at = GREATEST(COALESCE(last_activity_at, '-infinity'::timestamptz), v_event_ts),
    status = 'active',
    inactivated_at = NULL,
    archived_at = NULL,
    updated_at = NOW()
  WHERE id = NEW.patient_id;

  IF v_prev_status IN ('inactive', 'archived') THEN
    INSERT INTO public.audit_events (
      organization_id,
      actor_user_id,
      action,
      entity_type,
      entity_id,
      details_json,
      occurred_at
    ) VALUES (
      NEW.organization_id,
      NULL,
      'patient.lifecycle.reactivated',
      'patient',
      NEW.patient_id,
      jsonb_build_object(
        'previous_status', v_prev_status,
        'new_status', 'active',
        'trigger_source', 'appointment',
        'source_id', NEW.id,
        'appointment_status', NEW.status,
        'event_timestamp', v_event_ts,
        'transition_type', 'clinical_reactivation'
      ),
      NOW()
    );
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.fn_sync_patient_activity_on_appointment() FROM PUBLIC, anon;

DROP TRIGGER IF EXISTS trg_sync_patient_activity_on_appointment ON public.appointments;
CREATE TRIGGER trg_sync_patient_activity_on_appointment
  AFTER INSERT OR UPDATE OF status, checked_in_at
  ON public.appointments
  FOR EACH ROW
  EXECUTE FUNCTION public.fn_sync_patient_activity_on_appointment();

-- ----------------------------------------------------------------------------
-- 8. AUDITED, TENANT-SAFE, IDEMPOTENT LIFECYCLE STORED PROCEDURE
-- ----------------------------------------------------------------------------
-- Evaluates patient activity against approved lifecycle boundaries:
--   Rule 1: Active patients with no qualifying activity for >= 90 days -> 'inactive'
--   Rule 2: Inactive patients with >= 3 additional days since inactivation -> 'archived'
-- Concurrency-safe: uses `FOR UPDATE SKIP LOCKED` inside CTEs.
-- Audited: records exactly ONE atomic entry into `public.audit_events` per transitioned patient.
-- Access-controlled: REVOKE from PUBLIC/anon/authenticated; GRANT to service_role/postgres.
CREATE OR REPLACE FUNCTION public.process_patient_lifecycle_transitions(
  p_organization_id UUID DEFAULT NULL
)
RETURNS TABLE (
  inactivated_count INT,
  archived_count INT
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_inactivated INT := 0;
  v_archived INT := 0;
BEGIN
  -- Rule 1: Active -> Inactive (90 consecutive days or more without qualifying clinical activity)
  WITH eligible_inactive AS (
    SELECT p.id, p.organization_id, p.last_activity_at
    FROM public.patients p
    WHERE p.status = 'active'
      AND COALESCE(p.last_activity_at, p.created_at) <= (NOW() - INTERVAL '90 days')
      AND (p_organization_id IS NULL OR p.organization_id = p_organization_id)
    FOR UPDATE SKIP LOCKED
  ),
  moved_inactive AS (
    UPDATE public.patients p
    SET
      status = 'inactive',
      inactivated_at = NOW(),
      updated_at = NOW()
    FROM eligible_inactive ei
    WHERE p.id = ei.id
    RETURNING p.id, p.organization_id, ei.last_activity_at
  ),
  logged_inactive AS (
    INSERT INTO public.audit_events (
      organization_id,
      actor_user_id,
      action,
      entity_type,
      entity_id,
      details_json,
      occurred_at
    )
    SELECT
      mi.organization_id,
      NULL,
      'patient.lifecycle.inactivated',
      'patient',
      mi.id,
      jsonb_build_object(
        'previous_status', 'active',
        'new_status', 'inactive',
        'reason', 'inactivity_90_days',
        'last_activity_at', mi.last_activity_at,
        'transition_type', 'automated_lifecycle'
      ),
      NOW()
    FROM moved_inactive mi
    RETURNING entity_id
  )
  SELECT COUNT(*) INTO v_inactivated FROM moved_inactive;

  -- Rule 2: Inactive -> Archived (3 additional days or more after inactivation)
  WITH eligible_archived AS (
    SELECT p.id, p.organization_id, p.inactivated_at
    FROM public.patients p
    WHERE p.status = 'inactive'
      AND p.inactivated_at IS NOT NULL
      AND p.inactivated_at <= (NOW() - INTERVAL '3 days')
      AND (p_organization_id IS NULL OR p.organization_id = p_organization_id)
    FOR UPDATE SKIP LOCKED
  ),
  moved_archived AS (
    UPDATE public.patients p
    SET
      status = 'archived',
      archived_at = NOW(),
      updated_at = NOW()
    FROM eligible_archived ea
    WHERE p.id = ea.id
    RETURNING p.id, p.organization_id, ea.inactivated_at
  ),
  logged_archived AS (
    INSERT INTO public.audit_events (
      organization_id,
      actor_user_id,
      action,
      entity_type,
      entity_id,
      details_json,
      occurred_at
    )
    SELECT
      ma.organization_id,
      NULL,
      'patient.lifecycle.archived',
      'patient',
      ma.id,
      jsonb_build_object(
        'previous_status', 'inactive',
        'new_status', 'archived',
        'reason', 'inactivity_93_days',
        'inactivated_at', ma.inactivated_at,
        'transition_type', 'automated_lifecycle'
      ),
      NOW()
    FROM moved_archived ma
    RETURNING entity_id
  )
  SELECT COUNT(*) INTO v_archived FROM moved_archived;

  RETURN QUERY SELECT v_inactivated, v_archived;
END;
$$;

-- ----------------------------------------------------------------------------
-- 9. STRICT ACCESS CONTROL & PRIVILEGE HARDENING
-- ----------------------------------------------------------------------------
REVOKE ALL ON FUNCTION public.process_patient_lifecycle_transitions(UUID) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.process_patient_lifecycle_transitions(UUID) FROM anon;
REVOKE ALL ON FUNCTION public.process_patient_lifecycle_transitions(UUID) FROM authenticated;

GRANT EXECUTE ON FUNCTION public.process_patient_lifecycle_transitions(UUID) TO service_role;
GRANT EXECUTE ON FUNCTION public.process_patient_lifecycle_transitions(UUID) TO postgres;

-- ----------------------------------------------------------------------------
-- 10. SCHEDULER DEPLOYMENT NOTE (Vercel Cron Exclusivity)
-- ----------------------------------------------------------------------------
-- Healthiva executes this stored procedure daily at 02:00 IST (20:30 UTC)
-- via Vercel Cron targeting:
--   POST /api/cron/patient-lifecycle
--   Headers: { Authorization: "Bearer <CRON_SECRET>" }
-- No in-database pg_cron jobs are registered to eliminate dual-scheduler
-- collisions and cloud extension incompatibilities.
