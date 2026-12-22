-- ============================================================================
-- Healthiva Migration 32: Authorized Backward Queue Stage Correction
-- ============================================================================
-- Updates `public.fn_transition_encounter_queue` to allow authorized
-- correction of accidental transitions from `in_consultation` back to
-- `called` or `waiting` ONLY when:
--   1. `p_is_correction = TRUE` is explicitly confirmed,
--   2. `signed_at IS NULL` (signed clinical records are strictly protected),
--   3. a non-empty `p_reason` is provided, and
--   4. actor holds `queue.manage` and branch scope.
-- Terminal `completed` and `cancelled` visits remain strictly locked.
-- ============================================================================

BEGIN;

DROP FUNCTION IF EXISTS public.fn_transition_encounter_queue(
  UUID, UUID, UUID, UUID, VARCHAR, VARCHAR, TEXT, TEXT
);

CREATE OR REPLACE FUNCTION public.fn_transition_encounter_queue(
  p_encounter_id UUID,
  p_organization_id UUID,
  p_clinic_id UUID,
  p_actor_user_id UUID,
  p_target_status VARCHAR(20),
  p_expected_status VARCHAR(20) DEFAULT NULL,
  p_reason TEXT DEFAULT NULL,
  p_call_note TEXT DEFAULT NULL,
  p_is_correction BOOLEAN DEFAULT FALSE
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
  v_is_correction BOOLEAN := COALESCE(p_is_correction, FALSE);
  v_is_backward_correction BOOLEAN := FALSE;
  v_actual_prev_stage VARCHAR(20);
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

  IF NOT COALESCE(public.fn_member_has_permission(v_mem.id, 'queue.manage'::VARCHAR), FALSE) THEN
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

  IF v_enc.queue_status = 'in_consultation' AND p_target_status IN ('called', 'waiting') THEN
    IF NOT v_is_correction THEN
      RAISE EXCEPTION 'Moving back from In Consultation requires an explicit stage correction with a reason'
        USING ERRCODE = 'P0001';
    END IF;
    IF v_enc.signed_at IS NOT NULL THEN
      RAISE EXCEPTION 'Cannot revert a signed clinical encounter'
        USING ERRCODE = 'P0001';
    END IF;
    IF COALESCE(NULLIF(BTRIM(COALESCE(v_enc.custom_fields->>'chief_complaint', '')), ''),
                NULLIF(BTRIM(COALESCE(v_enc.custom_fields->>'clinical_notes', '')), ''),
                NULLIF(BTRIM(COALESCE(v_enc.custom_fields->>'diagnosis', '')), ''),
                NULLIF(BTRIM(COALESCE(v_enc.custom_fields->>'prescription', '')), ''),
                NULLIF(BTRIM(COALESCE(v_enc.custom_fields->>'vitals', '')), ''),
                NULLIF(BTRIM(COALESCE(v_enc.custom_fields->>'symptoms', '')), ''),
                NULLIF(BTRIM(COALESCE(v_enc.custom_fields->>'examination', '')), '')) IS NOT NULL THEN
      RAISE EXCEPTION 'Cannot revert an encounter with recorded clinical notes or vitals'
        USING ERRCODE = 'P0001';
    END IF;
    IF v_clean_reason IS NULL THEN
      RAISE EXCEPTION 'A correction reason is required to revert from In Consultation'
        USING ERRCODE = '22023';
    END IF;

    -- Resolve the actual previous stage from authoritative audit history first, then custom_fields
    SELECT NULLIF(BTRIM(ae.details_json->>'from_status'), '')
    INTO v_actual_prev_stage
    FROM public.audit_events ae
    WHERE ae.organization_id = p_organization_id
      AND ae.entity_type = 'encounter'
      AND ae.entity_id = p_encounter_id
      AND ae.action = 'encounter.queue_in_consultation'
    ORDER BY ae.occurred_at DESC
    LIMIT 1;

    IF v_actual_prev_stage IS NULL THEN
      v_actual_prev_stage := NULLIF(BTRIM(COALESCE(v_enc.custom_fields->>'last_transition_from', '')), '');
    END IF;

    IF v_actual_prev_stage IS NULL THEN
      v_actual_prev_stage := CASE WHEN v_enc.called_at IS NOT NULL THEN 'called' ELSE 'waiting' END;
    END IF;

    IF v_actual_prev_stage NOT IN ('waiting', 'called') THEN
      RAISE EXCEPTION 'Previous stage (%) cannot be restored via queue correction', v_actual_prev_stage
        USING ERRCODE = 'P0001';
    END IF;

    IF p_target_status IS DISTINCT FROM v_actual_prev_stage THEN
      RAISE EXCEPTION 'Stage correction must return to the actual previous stage (%)', v_actual_prev_stage
        USING ERRCODE = 'P0001';
    END IF;

    v_is_backward_correction := TRUE;
  ELSIF NOT (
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

  v_custom := COALESCE(v_enc.custom_fields, '{}'::jsonb) || pg_catalog.jsonb_build_object(
    'last_transition_from', v_prev_status,
    'last_transition_at', v_now
  );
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
  IF v_is_backward_correction THEN
    v_custom := v_custom || pg_catalog.jsonb_build_object(
      'last_correction', pg_catalog.jsonb_build_object(
        'from_status', v_prev_status,
        'to_status', p_target_status,
        'reason', v_clean_reason,
        'corrected_at', v_now,
        'corrected_by', p_actor_user_id
      )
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
      WHEN v_is_backward_correction AND p_target_status = 'waiting' THEN NULL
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
    CASE WHEN v_is_backward_correction THEN 'encounter.queue_corrected' ELSE 'encounter.queue_' || p_target_status END,
    'encounter',
    p_encounter_id,
    pg_catalog.jsonb_build_object(
      'clinic_id', p_clinic_id,
      'from_status', v_prev_status,
      'to_status', p_target_status,
      'is_correction', v_is_backward_correction,
      'reason', v_clean_reason
    ),
    v_now
  );

  RETURN v_enc;
END;
$$;

ALTER FUNCTION public.fn_transition_encounter_queue(UUID, UUID, UUID, UUID, VARCHAR, VARCHAR, TEXT, TEXT, BOOLEAN) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.fn_transition_encounter_queue(UUID, UUID, UUID, UUID, VARCHAR, VARCHAR, TEXT, TEXT, BOOLEAN) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.fn_transition_encounter_queue(UUID, UUID, UUID, UUID, VARCHAR, VARCHAR, TEXT, TEXT, BOOLEAN) TO authenticated, service_role;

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
    COALESCE(public.fn_member_has_permission(v_mem.id, 'queue.manage'::VARCHAR), FALSE)
    OR COALESCE(public.fn_member_has_permission(v_mem.id, 'patient.register'::VARCHAR), FALSE)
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

NOTIFY pgrst, 'reload schema';

COMMIT;
