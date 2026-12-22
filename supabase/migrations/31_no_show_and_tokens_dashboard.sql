-- ============================================================================
-- Healthiva Migration 31: Appointment No-Show Automation, Queue Transition
-- Integrity, Audit Logging & Performance Indexes
-- ============================================================================
-- Additive, idempotent, and backward-compatible with Migrations 01-30.
-- Does NOT modify historical clinical, billing, or patient lifecycle records.
-- ============================================================================

BEGIN;

-- ----------------------------------------------------------------------------
-- 1. Appointment No-Show Tracking Columns & Indexes
-- ----------------------------------------------------------------------------
ALTER TABLE public.appointments
  ADD COLUMN IF NOT EXISTS no_show_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS no_show_reason TEXT,
  ADD COLUMN IF NOT EXISTS no_show_by UUID REFERENCES public.profiles(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS no_show_source VARCHAR(20);

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'chk_appointments_no_show_source'
      AND conrelid = 'public.appointments'::regclass
  ) THEN
    ALTER TABLE public.appointments
      ADD CONSTRAINT chk_appointments_no_show_source
      CHECK (no_show_source IS NULL OR no_show_source IN ('manual', 'auto'));
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_appointments_scheduled_no_show
  ON public.appointments (organization_id, scheduled_at)
  WHERE status = 'scheduled';

-- ----------------------------------------------------------------------------
-- 2. Encounter Cancellation Tracking & Needs-Review / Membership Indexes
-- ----------------------------------------------------------------------------
ALTER TABLE public.encounters
  ADD COLUMN IF NOT EXISTS cancelled_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS cancel_reason TEXT,
  ADD COLUMN IF NOT EXISTS cancelled_by UUID REFERENCES public.profiles(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_encounters_org_clinic_needs_review
  ON public.encounters (organization_id, clinic_id, service_date, queue_status)
  WHERE queue_status IN ('waiting', 'called', 'in_consultation');

CREATE INDEX IF NOT EXISTS idx_memberships_user_status
  ON public.memberships (user_id, status);

-- ----------------------------------------------------------------------------
-- 3. Automatic End-of-Day Appointment No-Show Processor (Cron RPC)
--    - Runs as postgres SECURITY DEFINER with restricted search_path.
--    - Callable ONLY by service_role (/api/cron/appointment-no-show).
--    - Marks eligible scheduled appointments as no_show ONLY after:
--        (a) appointment end + org grace period (default 30m) has elapsed, AND
--        (b) the appointment's clinic-local day has ended.
--    - Protects checked-in / active encounters, future appointments, and
--      orgs where auto_no_show_enabled = false.
--    - Never creates tokens, encounters, invoices, or payments.
--    - Records atomic audit_events rows.
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.fn_process_appointment_no_shows()
RETURNS TABLE (marked_count INT, skipped_count INT)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_marked INT := 0;
  v_skipped INT := 0;
  v_rec RECORD;
  v_tz TEXT;
  v_grace_minutes INT;
  v_auto_enabled BOOLEAN;
  v_duration_minutes INT;
  v_effective_end_with_grace TIMESTAMPTZ;
  v_now TIMESTAMPTZ := pg_catalog.now();
BEGIN
  FOR v_rec IN
    SELECT
      a.id,
      a.organization_id,
      a.clinic_id,
      a.patient_id,
      a.scheduled_at,
      a.duration_minutes,
      o.timezone AS org_timezone,
      os.workflow_json
    FROM public.appointments a
    JOIN public.organizations o
      ON o.id = a.organization_id
    LEFT JOIN public.organization_settings os
      ON os.organization_id = a.organization_id
    WHERE a.status = 'scheduled'
      AND a.scheduled_at < v_now
    ORDER BY a.scheduled_at ASC
    FOR UPDATE OF a SKIP LOCKED
  LOOP
    v_tz := COALESCE(NULLIF(BTRIM(v_rec.org_timezone), ''), 'Asia/Kolkata');

    v_auto_enabled := CASE
      WHEN v_rec.workflow_json IS NOT NULL
       AND (v_rec.workflow_json ? 'auto_no_show_enabled')
       AND LOWER(COALESCE(v_rec.workflow_json->>'auto_no_show_enabled', 'true')) = 'false'
      THEN FALSE
      ELSE TRUE
    END;

    IF NOT v_auto_enabled THEN
      v_skipped := v_skipped + 1;
      CONTINUE;
    END IF;

    v_grace_minutes := 30;
    IF v_rec.workflow_json IS NOT NULL
       AND (v_rec.workflow_json ? 'no_show_grace_minutes')
       AND (v_rec.workflow_json->>'no_show_grace_minutes') ~ '^[0-9]{1,3}$' THEN
      v_grace_minutes := LEAST(240, GREATEST(0, (v_rec.workflow_json->>'no_show_grace_minutes')::INT));
    END IF;

    v_duration_minutes := LEAST(240, GREATEST(5, COALESCE(v_rec.duration_minutes, 15)));
    v_effective_end_with_grace :=
      v_rec.scheduled_at
      + (v_duration_minutes || ' minutes')::INTERVAL
      + (v_grace_minutes || ' minutes')::INTERVAL;

    -- Require BOTH grace-period expiration AND clinic-local day completion
    IF v_now < v_effective_end_with_grace
       OR (v_now AT TIME ZONE v_tz)::DATE <= (v_effective_end_with_grace AT TIME ZONE v_tz)::DATE THEN
      v_skipped := v_skipped + 1;
      CONTINUE;
    END IF;

    -- Protect any appointment that already has a non-cancelled encounter
    IF EXISTS (
      SELECT 1
      FROM public.encounters e
      WHERE e.appointment_id = v_rec.id
        AND e.queue_status <> 'cancelled'
    ) THEN
      v_skipped := v_skipped + 1;
      CONTINUE;
    END IF;

    UPDATE public.appointments
    SET
      status = 'no_show',
      no_show_at = v_now,
      no_show_reason = 'Automatically marked No Show after appointment day ended.',
      no_show_by = NULL,
      no_show_source = 'auto',
      updated_at = v_now
    WHERE id = v_rec.id
      AND status = 'scheduled';

    IF FOUND THEN
      INSERT INTO public.audit_events (
        organization_id,
        actor_user_id,
        action,
        entity_type,
        entity_id,
        details_json,
        occurred_at
      ) VALUES (
        v_rec.organization_id,
        NULL,
        'appointment.auto_no_show',
        'appointment',
        v_rec.id,
        pg_catalog.jsonb_build_object(
          'clinic_id', v_rec.clinic_id,
          'patient_id', v_rec.patient_id,
          'scheduled_at', v_rec.scheduled_at,
          'grace_minutes', v_grace_minutes,
          'timezone', v_tz,
          'source', 'auto'
        ),
        v_now
      );
      v_marked := v_marked + 1;
    ELSE
      v_skipped := v_skipped + 1;
    END IF;
  END LOOP;

  RETURN QUERY SELECT v_marked, v_skipped;
END;
$$;

ALTER FUNCTION public.fn_process_appointment_no_shows() OWNER TO postgres;
REVOKE ALL ON FUNCTION public.fn_process_appointment_no_shows() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fn_process_appointment_no_shows() TO service_role;

-- ----------------------------------------------------------------------------
-- 4. Atomic Manual Appointment No-Show RPC
--    - Prevents race condition with simultaneous check-in.
--    - Rejects future appointments, non-scheduled appointments, and
--      appointments with active encounters.
--    - Records atomic audit_events entry.
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.fn_mark_appointment_no_show(
  p_appointment_id UUID,
  p_organization_id UUID,
  p_clinic_id UUID,
  p_actor_user_id UUID,
  p_reason TEXT DEFAULT NULL
)
RETURNS public.appointments
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_appt public.appointments;
  v_mem RECORD;
  v_now TIMESTAMPTZ := pg_catalog.now();
  v_reason TEXT := COALESCE(NULLIF(BTRIM(p_reason), ''), 'Marked No Show by front desk');
  v_caller_uid UUID := auth.uid();
BEGIN
  IF v_caller_uid IS NOT NULL AND v_caller_uid IS DISTINCT FROM p_actor_user_id THEN
    RAISE EXCEPTION 'Unauthorized actor mismatch' USING ERRCODE = '42501';
  END IF;

  SELECT m.id, m.is_primary_owner, m.org_authority
  INTO v_mem
  FROM public.memberships m
  WHERE m.organization_id = p_organization_id
    AND m.user_id = p_actor_user_id
    AND m.status = 'active'
  LIMIT 1;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Active organization membership required' USING ERRCODE = '42501';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM public.clinics c
    WHERE c.id = p_clinic_id
      AND c.organization_id = p_organization_id
      AND c.is_active = TRUE
  ) THEN
    RAISE EXCEPTION 'Active clinic branch not found in organization' USING ERRCODE = '42501';
  END IF;

  IF NOT (
    COALESCE(v_mem.is_primary_owner, FALSE)
    OR v_mem.org_authority IN ('primary_owner', 'administrator')
  ) AND NOT EXISTS (
    SELECT 1
    FROM public.membership_clinic_scopes mcs
    WHERE mcs.membership_id = v_mem.id
      AND mcs.clinic_id = p_clinic_id
  ) THEN
    RAISE EXCEPTION 'Actor is not authorized for this clinic branch' USING ERRCODE = '42501';
  END IF;

  IF NOT (
    COALESCE(public.fn_member_has_permission(p_organization_id, p_actor_user_id, 'queue.manage'), FALSE)
    OR COALESCE(public.fn_member_has_permission(p_organization_id, p_actor_user_id, 'patient.register'), FALSE)
  ) THEN
    RAISE EXCEPTION 'Missing permission to mark appointment No Show' USING ERRCODE = '42501';
  END IF;

  SELECT *
  INTO v_appt
  FROM public.appointments a
  WHERE a.id = p_appointment_id
    AND a.organization_id = p_organization_id
    AND a.clinic_id = p_clinic_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Appointment not found in this clinic branch' USING ERRCODE = 'P0002';
  END IF;

  IF v_appt.status <> 'scheduled' THEN
    RAISE EXCEPTION 'Only scheduled appointments can be marked No Show (current: %)', v_appt.status
      USING ERRCODE = 'P0001';
  END IF;

  IF v_appt.scheduled_at > v_now THEN
    RAISE EXCEPTION 'Future appointments cannot be marked No Show' USING ERRCODE = 'P0001';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.encounters e
    WHERE e.appointment_id = p_appointment_id
      AND e.queue_status <> 'cancelled'
  ) THEN
    RAISE EXCEPTION 'Cannot mark No Show: appointment already has an active check-in encounter'
      USING ERRCODE = 'P0001';
  END IF;

  UPDATE public.appointments
  SET
    status = 'no_show',
    no_show_at = v_now,
    no_show_reason = v_reason,
    no_show_by = p_actor_user_id,
    no_show_source = 'manual',
    updated_at = v_now
  WHERE id = p_appointment_id
  RETURNING * INTO v_appt;

  INSERT INTO public.audit_events (
    organization_id,
    actor_user_id,
    action,
    entity_type,
    entity_id,
    details_json,
    occurred_at
  ) VALUES (
    p_organization_id,
    p_actor_user_id,
    'appointment.manual_no_show',
    'appointment',
    p_appointment_id,
    pg_catalog.jsonb_build_object(
      'clinic_id', p_clinic_id,
      'patient_id', v_appt.patient_id,
      'scheduled_at', v_appt.scheduled_at,
      'reason', v_reason,
      'source', 'manual'
    ),
    v_now
  );

  RETURN v_appt;
END;
$$;

ALTER FUNCTION public.fn_mark_appointment_no_show(UUID, UUID, UUID, UUID, TEXT) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.fn_mark_appointment_no_show(UUID, UUID, UUID, UUID, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.fn_mark_appointment_no_show(UUID, UUID, UUID, UUID, TEXT) TO authenticated, service_role;

-- ----------------------------------------------------------------------------
-- 5. Atomic Encounter Queue Transition RPC
--    - Enforces valid stage transitions & optimistic concurrency.
--    - Blocks reopening completed/cancelled encounters.
--    - Requires non-empty reason for cancellation.
--    - Syncs linked appointment completion/cancellation and writes audit_events.
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.fn_transition_encounter_queue(
  p_encounter_id UUID,
  p_organization_id UUID,
  p_clinic_id UUID,
  p_actor_user_id UUID,
  p_target_status VARCHAR(20),
  p_expected_status VARCHAR(20) DEFAULT NULL,
  p_reason TEXT DEFAULT NULL,
  p_call_note TEXT DEFAULT NULL
)
RETURNS public.encounters
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_enc public.encounters;
  v_mem RECORD;
  v_prev_status VARCHAR(20);
  v_now TIMESTAMPTZ := pg_catalog.now();
  v_caller_uid UUID := auth.uid();
  v_clean_reason TEXT := NULLIF(BTRIM(COALESCE(p_reason, '')), '');
  v_clean_note TEXT := NULLIF(BTRIM(COALESCE(p_call_note, '')), '');
  v_custom JSONB;
BEGIN
  IF v_caller_uid IS NOT NULL AND v_caller_uid IS DISTINCT FROM p_actor_user_id THEN
    RAISE EXCEPTION 'Unauthorized actor mismatch' USING ERRCODE = '42501';
  END IF;

  IF p_target_status NOT IN ('waiting', 'called', 'in_consultation', 'completed', 'cancelled') THEN
    RAISE EXCEPTION 'Invalid target queue status: %', p_target_status USING ERRCODE = '22023';
  END IF;

  SELECT m.id, m.is_primary_owner, m.org_authority
  INTO v_mem
  FROM public.memberships m
  WHERE m.organization_id = p_organization_id
    AND m.user_id = p_actor_user_id
    AND m.status = 'active'
  LIMIT 1;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Active organization membership required' USING ERRCODE = '42501';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM public.clinics c
    WHERE c.id = p_clinic_id
      AND c.organization_id = p_organization_id
      AND c.is_active = TRUE
  ) THEN
    RAISE EXCEPTION 'Active clinic branch not found in organization' USING ERRCODE = '42501';
  END IF;

  IF NOT (
    COALESCE(v_mem.is_primary_owner, FALSE)
    OR v_mem.org_authority IN ('primary_owner', 'administrator')
  ) AND NOT EXISTS (
    SELECT 1
    FROM public.membership_clinic_scopes mcs
    WHERE mcs.membership_id = v_mem.id
      AND mcs.clinic_id = p_clinic_id
  ) THEN
    RAISE EXCEPTION 'Actor is not authorized for this clinic branch' USING ERRCODE = '42501';
  END IF;

  IF NOT COALESCE(public.fn_member_has_permission(p_organization_id, p_actor_user_id, 'queue.manage'), FALSE) THEN
    RAISE EXCEPTION 'Missing queue.manage permission' USING ERRCODE = '42501';
  END IF;

  SELECT *
  INTO v_enc
  FROM public.encounters e
  WHERE e.id = p_encounter_id
    AND e.organization_id = p_organization_id
    AND e.clinic_id = p_clinic_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Encounter not found in this clinic branch' USING ERRCODE = 'P0002';
  END IF;

  v_prev_status := v_enc.queue_status;

  IF p_expected_status IS NOT NULL AND v_enc.queue_status IS DISTINCT FROM p_expected_status THEN
    RAISE EXCEPTION 'Queue stage changed concurrently (expected %, actual %)', p_expected_status, v_enc.queue_status
      USING ERRCODE = '40001';
  END IF;

  IF v_enc.queue_status IN ('completed', 'cancelled') THEN
    RAISE EXCEPTION 'Cannot transition % encounter without an authorized correction workflow', v_enc.queue_status
      USING ERRCODE = 'P0001';
  END IF;

  IF v_enc.queue_status = p_target_status THEN
    RETURN v_enc;
  END IF;

  -- Validated state machine
  IF NOT (
    (v_enc.queue_status = 'waiting' AND p_target_status IN ('called', 'in_consultation', 'cancelled'))
    OR (v_enc.queue_status = 'called' AND p_target_status IN ('waiting', 'in_consultation', 'cancelled'))
    OR (v_enc.queue_status = 'in_consultation' AND p_target_status IN ('completed', 'cancelled'))
  ) THEN
    RAISE EXCEPTION 'Invalid queue transition from % to %', v_enc.queue_status, p_target_status
      USING ERRCODE = 'P0001';
  END IF;

  IF p_target_status = 'cancelled' AND v_clean_reason IS NULL THEN
    RAISE EXCEPTION 'A cancellation reason is required' USING ERRCODE = '22023';
  END IF;

  v_custom := COALESCE(v_enc.custom_fields, '{}'::jsonb);
  IF v_clean_note IS NOT NULL THEN
    v_custom := v_custom || pg_catalog.jsonb_build_object(
      'last_call_note', v_clean_note,
      'last_called_at', v_now
    );
  END IF;
  IF p_target_status = 'cancelled' THEN
    v_custom := v_custom || pg_catalog.jsonb_build_object(
      'cancel_reason', v_clean_reason,
      'cancelled_at', v_now,
      'cancelled_by', p_actor_user_id
    );
  END IF;

  UPDATE public.encounters
  SET
    queue_status = p_target_status,
    status = CASE
      WHEN p_target_status = 'completed' THEN 'completed'
      WHEN p_target_status = 'cancelled' THEN 'cancelled'
      ELSE status
    END,
    called_at = CASE
      WHEN p_target_status IN ('called', 'in_consultation') AND called_at IS NULL THEN v_now
      ELSE called_at
    END,
    completed_at = CASE
      WHEN p_target_status = 'completed' AND completed_at IS NULL THEN v_now
      ELSE completed_at
    END,
    cancelled_at = CASE
      WHEN p_target_status = 'cancelled' THEN v_now
      ELSE cancelled_at
    END,
    cancel_reason = CASE
      WHEN p_target_status = 'cancelled' THEN v_clean_reason
      ELSE cancel_reason
    END,
    cancelled_by = CASE
      WHEN p_target_status = 'cancelled' THEN p_actor_user_id
      ELSE cancelled_by
    END,
    custom_fields = v_custom,
    updated_at = v_now
  WHERE id = p_encounter_id
  RETURNING * INTO v_enc;

  IF v_enc.appointment_id IS NOT NULL AND p_target_status IN ('completed', 'cancelled') THEN
    UPDATE public.appointments
    SET
      status = p_target_status,
      updated_at = v_now
    WHERE id = v_enc.appointment_id
      AND organization_id = p_organization_id;
  END IF;

  INSERT INTO public.audit_events (
    organization_id,
    actor_user_id,
    action,
    entity_type,
    entity_id,
    details_json,
    occurred_at
  ) VALUES (
    p_organization_id,
    p_actor_user_id,
    'encounter.queue_' || p_target_status,
    'encounter',
    p_encounter_id,
    pg_catalog.jsonb_build_object(
      'clinic_id', p_clinic_id,
      'from_status', v_prev_status,
      'to_status', p_target_status,
      'reason', v_clean_reason
    ),
    v_now
  );

  RETURN v_enc;
END;
$$;

ALTER FUNCTION public.fn_transition_encounter_queue(UUID, UUID, UUID, UUID, VARCHAR, VARCHAR, TEXT, TEXT) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.fn_transition_encounter_queue(UUID, UUID, UUID, UUID, VARCHAR, VARCHAR, TEXT, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.fn_transition_encounter_queue(UUID, UUID, UUID, UUID, VARCHAR, VARCHAR, TEXT, TEXT) TO authenticated, service_role;

COMMIT;
