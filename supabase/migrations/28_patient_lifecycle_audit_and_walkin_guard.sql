-- ============================================================================
-- Migration 28 (FINAL TARGETED CORRECTION - PROPOSED - NOT EXECUTED):
-- Atomic Patient Lifecycle Transitions, Audit Persistence & Concurrency Guards
-- ============================================================================
-- Preflight (run read-only before applying):
--   SELECT proname, proowner::regrole
--   FROM pg_proc
--   WHERE pronamespace = 'public'::regnamespace
--     AND proname IN (
--       'fn_member_has_org_authority',
--       'fn_member_has_permission',
--       'fn_sync_patient_activity_on_encounter',
--       'fn_sync_patient_activity_on_appointment',
--       'process_patient_lifecycle_transitions',
--       'fn_checkin_with_upfront_billing'
--     );
-- ============================================================================

BEGIN;

-- ----------------------------------------------------------------------------
-- 1. UNFORGEABLE TRANSACTION CONTEXT TABLE FOR LIFECYCLE MUTATIONS
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.internal_lifecycle_tx_guards (
  txid BIGINT PRIMARY KEY,
  backend_pid INT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now()
);

ALTER TABLE public.internal_lifecycle_tx_guards OWNER TO postgres;
REVOKE ALL ON TABLE public.internal_lifecycle_tx_guards FROM PUBLIC, anon, authenticated, service_role;

-- ----------------------------------------------------------------------------
-- 2. DIRECT PATIENT STATUS & LIFECYCLE TIMESTAMP GUARD TRIGGER
-- ----------------------------------------------------------------------------
-- Protects `status`, `inactivated_at`, `archived_at`, and `last_activity_at`.
-- Permits changes ONLY when `(txid_current(), pg_backend_pid())` is explicitly
-- registered in `internal_lifecycle_tx_guards` by a trusted postgres-owned
-- SECURITY DEFINER lifecycle or clinical-activity function.
-- Preserves registration INSERT defaults and unrelated profile edits.
CREATE OR REPLACE FUNCTION public.fn_guard_direct_patient_status_update()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_has_tx_guard BOOLEAN := FALSE;
BEGIN
  IF (OLD.status IS NOT DISTINCT FROM NEW.status)
     AND (OLD.inactivated_at IS NOT DISTINCT FROM NEW.inactivated_at)
     AND (OLD.archived_at IS NOT DISTINCT FROM NEW.archived_at)
     AND (OLD.last_activity_at IS NOT DISTINCT FROM NEW.last_activity_at) THEN
    RETURN NEW;
  END IF;

  SELECT EXISTS (
    SELECT 1
    FROM public.internal_lifecycle_tx_guards g
    WHERE g.txid = pg_catalog.txid_current()
      AND g.backend_pid = pg_catalog.pg_backend_pid()
  ) INTO v_has_tx_guard;

  IF v_has_tx_guard THEN
    RETURN NEW;
  END IF;

  RAISE EXCEPTION 'Forbidden: Patient lifecycle status and lifecycle timestamps must be modified through authorized lifecycle or clinical workflows.'
    USING ERRCODE = '42501';
END;
$$;

ALTER FUNCTION public.fn_guard_direct_patient_status_update() OWNER TO postgres;
REVOKE ALL ON FUNCTION public.fn_guard_direct_patient_status_update() FROM PUBLIC, anon, authenticated, service_role;

DROP TRIGGER IF EXISTS trg_guard_direct_patient_status_update ON public.patients;
CREATE TRIGGER trg_guard_direct_patient_status_update
  BEFORE UPDATE OF status, inactivated_at, archived_at, last_activity_at
  ON public.patients
  FOR EACH ROW
  EXECUTE FUNCTION public.fn_guard_direct_patient_status_update();

-- ----------------------------------------------------------------------------
-- 3. EXPLICITLY AUTHORIZE MIGRATION 21 CLINICAL ACTIVITY TRIGGERS
-- ----------------------------------------------------------------------------
-- Replaces Migration 21's encounter & appointment activity functions in-place
-- (without modifying Migration 21's file) to register and clean up the
-- `internal_lifecycle_tx_guards` row around their patient activity updates.
CREATE OR REPLACE FUNCTION public.fn_sync_patient_activity_on_encounter()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_prev_status VARCHAR(50);
  v_event_ts TIMESTAMPTZ;
  v_txid BIGINT := pg_catalog.txid_current();
  v_pid_num INT := pg_catalog.pg_backend_pid();
BEGIN
  IF NEW.queue_status IS NULL
     OR NEW.queue_status NOT IN ('waiting', 'called', 'in_consultation', 'completed') THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'UPDATE' AND (
    OLD.queue_status = NEW.queue_status AND
    (OLD.checked_in_at IS NOT DISTINCT FROM NEW.checked_in_at) AND
    (OLD.completed_at IS NOT DISTINCT FROM NEW.completed_at)
  ) THEN
    RETURN NEW;
  END IF;

  v_event_ts := GREATEST(
    CASE WHEN NEW.completed_at IS NOT NULL AND NEW.completed_at <= pg_catalog.now() THEN NEW.completed_at END,
    CASE WHEN NEW.called_at IS NOT NULL AND NEW.called_at <= pg_catalog.now() THEN NEW.called_at END,
    CASE WHEN NEW.checked_in_at IS NOT NULL AND NEW.checked_in_at <= pg_catalog.now() THEN NEW.checked_in_at END,
    CASE WHEN NEW.created_at IS NOT NULL AND NEW.created_at <= pg_catalog.now() THEN NEW.created_at END
  );

  IF v_event_ts IS NULL THEN
    RETURN NEW;
  END IF;

  SELECT p.status INTO v_prev_status
  FROM public.patients p
  WHERE p.id = NEW.patient_id
  FOR UPDATE;

  INSERT INTO public.internal_lifecycle_tx_guards (txid, backend_pid)
  VALUES (v_txid, v_pid_num)
  ON CONFLICT (txid) DO UPDATE SET backend_pid = EXCLUDED.backend_pid;

  BEGIN
    UPDATE public.patients
    SET
      last_activity_at = GREATEST(COALESCE(last_activity_at, '-infinity'::timestamptz), v_event_ts),
      status = 'active',
      inactivated_at = NULL,
      archived_at = NULL,
      updated_at = pg_catalog.now()
    WHERE id = NEW.patient_id;
  EXCEPTION WHEN OTHERS THEN
    DELETE FROM public.internal_lifecycle_tx_guards WHERE txid = v_txid;
    RAISE;
  END;

  DELETE FROM public.internal_lifecycle_tx_guards WHERE txid = v_txid;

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
      pg_catalog.jsonb_build_object(
        'previous_status', v_prev_status,
        'new_status', 'active',
        'trigger_source', 'encounter',
        'source_id', NEW.id,
        'queue_status', NEW.queue_status,
        'event_timestamp', v_event_ts,
        'transition_type', 'clinical_reactivation'
      ),
      pg_catalog.now()
    );
  END IF;

  RETURN NEW;
END;
$$;

ALTER FUNCTION public.fn_sync_patient_activity_on_encounter() OWNER TO postgres;
REVOKE ALL ON FUNCTION public.fn_sync_patient_activity_on_encounter() FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.fn_sync_patient_activity_on_appointment()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_prev_status VARCHAR(50);
  v_event_ts TIMESTAMPTZ;
  v_txid BIGINT := pg_catalog.txid_current();
  v_pid_num INT := pg_catalog.pg_backend_pid();
BEGIN
  IF NEW.status IS NULL OR NEW.status NOT IN ('checked_in', 'completed') THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'UPDATE' AND (OLD.status IS NOT NULL AND OLD.status IN ('checked_in', 'completed')) THEN
    RETURN NEW;
  END IF;

  IF NEW.checked_in_at IS NULL OR NEW.checked_in_at > pg_catalog.now() THEN
    RETURN NEW;
  END IF;

  v_event_ts := NEW.checked_in_at;

  SELECT p.status INTO v_prev_status
  FROM public.patients p
  WHERE p.id = NEW.patient_id
  FOR UPDATE;

  INSERT INTO public.internal_lifecycle_tx_guards (txid, backend_pid)
  VALUES (v_txid, v_pid_num)
  ON CONFLICT (txid) DO UPDATE SET backend_pid = EXCLUDED.backend_pid;

  BEGIN
    UPDATE public.patients
    SET
      last_activity_at = GREATEST(COALESCE(last_activity_at, '-infinity'::timestamptz), v_event_ts),
      status = 'active',
      inactivated_at = NULL,
      archived_at = NULL,
      updated_at = pg_catalog.now()
    WHERE id = NEW.patient_id;
  EXCEPTION WHEN OTHERS THEN
    DELETE FROM public.internal_lifecycle_tx_guards WHERE txid = v_txid;
    RAISE;
  END;

  DELETE FROM public.internal_lifecycle_tx_guards WHERE txid = v_txid;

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
      pg_catalog.jsonb_build_object(
        'previous_status', v_prev_status,
        'new_status', 'active',
        'trigger_source', 'appointment',
        'source_id', NEW.id,
        'appointment_status', NEW.status,
        'event_timestamp', v_event_ts,
        'transition_type', 'clinical_reactivation'
      ),
      pg_catalog.now()
    );
  END IF;

  RETURN NEW;
END;
$$;

ALTER FUNCTION public.fn_sync_patient_activity_on_appointment() OWNER TO postgres;
REVOKE ALL ON FUNCTION public.fn_sync_patient_activity_on_appointment() FROM PUBLIC, anon, authenticated, service_role;

-- ----------------------------------------------------------------------------
-- 4. ATOMIC LIFECYCLE TRANSITION & AUDIT RPC (INDIVIDUAL & BULK)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.fn_transition_patient_lifecycle_batch(
  p_organization_id UUID,
  p_actor_user_id UUID,
  p_clinic_id UUID,
  p_patient_ids UUID[],
  p_target_status VARCHAR(50),
  p_transition_type VARCHAR(30) DEFAULT 'manual'
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_membership RECORD;
  v_is_org_authority BOOLEAN := FALSE;
  v_has_perm BOOLEAN := FALSE;
  v_clinic_active BOOLEAN := FALSE;
  v_allowed_clinic_ids UUID[] := ARRAY[]::UUID[];
  v_dedup_ids UUID[];
  v_pid UUID;
  v_patient RECORD;
  v_action VARCHAR(100);
  v_now TIMESTAMPTZ := pg_catalog.now();
  v_has_ongoing_care BOOLEAN := FALSE;
  v_updated_ids UUID[] := ARRAY[]::UUID[];
  v_skipped JSONB := '[]'::jsonb;
  v_failed JSONB := '[]'::jsonb;
  v_prev_status VARCHAR(50);
  v_txid BIGINT := pg_catalog.txid_current();
  v_pid_num INT := pg_catalog.pg_backend_pid();
BEGIN
  IF p_organization_id IS NULL OR p_actor_user_id IS NULL OR p_clinic_id IS NULL THEN
    RAISE EXCEPTION 'Bad Request: organization_id, actor_user_id, and clinic_id are required.'
      USING ERRCODE = 'P0002';
  END IF;

  IF p_target_status IS NULL OR p_target_status NOT IN ('active', 'inactive', 'archived') THEN
    RAISE EXCEPTION 'Bad Request: Invalid target patient status.'
      USING ERRCODE = 'P0002';
  END IF;

  IF p_transition_type IS NULL OR p_transition_type NOT IN ('manual', 'bulk') THEN
    RAISE EXCEPTION 'Bad Request: Invalid transition_type.'
      USING ERRCODE = 'P0002';
  END IF;

  SELECT pg_catalog.array_agg(DISTINCT t.id ORDER BY t.id ASC)
  INTO v_dedup_ids
  FROM pg_catalog.unnest(p_patient_ids) AS t(id)
  WHERE t.id IS NOT NULL;

  IF v_dedup_ids IS NULL OR pg_catalog.array_length(v_dedup_ids, 1) IS NULL THEN
    RAISE EXCEPTION 'Bad Request: At least one valid patient ID is required.'
      USING ERRCODE = 'P0002';
  END IF;

  IF pg_catalog.array_length(v_dedup_ids, 1) > 50 THEN
    RAISE EXCEPTION 'Bad Request: Cannot transition more than 50 patients in a single batch.'
      USING ERRCODE = 'P0002';
  END IF;

  SELECT c.is_active
  INTO v_clinic_active
  FROM public.clinics c
  WHERE c.id = p_clinic_id
    AND c.organization_id = p_organization_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Forbidden: Target clinic does not belong to this organization.'
      USING ERRCODE = '42501';
  END IF;

  IF v_clinic_active IS NOT TRUE THEN
    RAISE EXCEPTION 'Forbidden: Inactive branches cannot modify patient records.'
      USING ERRCODE = '42501';
  END IF;

  SELECT m.id, m.status
  INTO v_membership
  FROM public.memberships m
  WHERE m.organization_id = p_organization_id
    AND m.user_id = p_actor_user_id;

  IF NOT FOUND OR v_membership.status IS DISTINCT FROM 'active' THEN
    RAISE EXCEPTION 'Forbidden: Active organization membership required.'
      USING ERRCODE = '42501';
  END IF;

  v_is_org_authority := COALESCE(public.fn_member_has_org_authority(v_membership.id), FALSE);
  v_has_perm :=
    v_is_org_authority
    OR COALESCE(public.fn_member_has_permission(v_membership.id, 'patient.register'), FALSE)
    OR COALESCE(public.fn_member_has_permission(v_membership.id, 'org.manage'), FALSE);

  IF v_has_perm IS NOT TRUE THEN
    RAISE EXCEPTION 'Forbidden: Missing patient.register or org.manage permission.'
      USING ERRCODE = '42501';
  END IF;

  IF NOT v_is_org_authority THEN
    SELECT COALESCE(pg_catalog.array_agg(mcs.clinic_id), ARRAY[]::UUID[])
    INTO v_allowed_clinic_ids
    FROM public.membership_clinic_scopes mcs
    WHERE mcs.membership_id = v_membership.id
      AND mcs.clinic_id IS NOT NULL;

    IF NOT (p_clinic_id = ANY(v_allowed_clinic_ids)) THEN
      RAISE EXCEPTION 'Forbidden: Selected branch is outside your assigned scope.'
        USING ERRCODE = '42501';
    END IF;
  END IF;

  v_action := CASE p_target_status
    WHEN 'active' THEN 'patient.lifecycle.restored'
    WHEN 'inactive' THEN 'patient.lifecycle.inactivated'
    ELSE 'patient.lifecycle.archived'
  END;

  FOREACH v_pid IN ARRAY v_dedup_ids LOOP
    BEGIN
      SELECT p.id, p.status, p.primary_clinic_id
      INTO v_patient
      FROM public.patients p
      WHERE p.id = v_pid
        AND p.organization_id = p_organization_id
      FOR UPDATE;

      IF NOT FOUND THEN
        v_failed := v_failed || pg_catalog.jsonb_build_object(
          'id', v_pid,
          'code', 'NOT_FOUND',
          'reason', 'Patient record not found in this organization.'
        );
        CONTINUE;
      END IF;

      IF NOT v_is_org_authority AND (
        v_patient.primary_clinic_id IS NULL
        OR NOT (v_patient.primary_clinic_id = ANY(v_allowed_clinic_ids))
      ) THEN
        v_failed := v_failed || pg_catalog.jsonb_build_object(
          'id', v_pid,
          'code', 'OUT_OF_BRANCH_SCOPE',
          'reason', 'Patient belongs to a branch outside your assigned scope.'
        );
        CONTINUE;
      END IF;

      v_prev_status := v_patient.status;

      IF v_prev_status = p_target_status THEN
        v_skipped := v_skipped || pg_catalog.jsonb_build_object(
          'id', v_pid,
          'code', 'ALREADY_IN_TARGET_STATUS',
          'reason', 'Patient is already ' || p_target_status || '.'
        );
        CONTINUE;
      END IF;

      IF NOT (
        (v_prev_status = 'active' AND p_target_status = 'inactive')
        OR (v_prev_status = 'inactive' AND p_target_status IN ('archived', 'active'))
        OR (v_prev_status = 'archived' AND p_target_status = 'active')
      ) THEN
        v_failed := v_failed || pg_catalog.jsonb_build_object(
          'id', v_pid,
          'code', 'INVALID_STATUS_TRANSITION',
          'reason', 'Cannot transition patient from ' || v_prev_status || ' to ' || p_target_status || '.'
        );
        CONTINUE;
      END IF;

      IF p_target_status IN ('inactive', 'archived') THEN
        SELECT EXISTS (
          SELECT 1
          FROM public.encounters e
          WHERE e.patient_id = v_pid
            AND e.organization_id = p_organization_id
            AND e.queue_status IN ('waiting', 'called', 'in_consultation')
        ) INTO v_has_ongoing_care;

        IF v_has_ongoing_care THEN
          v_failed := v_failed || pg_catalog.jsonb_build_object(
            'id', v_pid,
            'code', 'ONGOING_CLINICAL_CARE',
            'reason', 'Patient currently has an active consultation or queue entry.'
          );
          CONTINUE;
        END IF;
      END IF;

      INSERT INTO public.internal_lifecycle_tx_guards (txid, backend_pid)
      VALUES (v_txid, v_pid_num)
      ON CONFLICT (txid) DO UPDATE SET backend_pid = EXCLUDED.backend_pid;

      UPDATE public.patients p
      SET
        status = p_target_status,
        updated_at = v_now,
        inactivated_at = CASE
          WHEN p_target_status = 'inactive' THEN v_now
          WHEN p_target_status = 'active' THEN NULL
          ELSE p.inactivated_at
        END,
        archived_at = CASE
          WHEN p_target_status = 'archived' THEN v_now
          WHEN p_target_status IN ('active', 'inactive') THEN NULL
          ELSE p.archived_at
        END,
        last_activity_at = CASE
          WHEN p_target_status = 'active' THEN GREATEST(COALESCE(p.last_activity_at, '-infinity'::timestamptz), v_now)
          ELSE p.last_activity_at
        END
      WHERE p.id = v_pid
        AND p.organization_id = p_organization_id;

      DELETE FROM public.internal_lifecycle_tx_guards WHERE txid = v_txid;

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
        v_action,
        'patient',
        v_pid,
        pg_catalog.jsonb_build_object(
          'previous_status', v_prev_status,
          'new_status', p_target_status,
          'transition_type', p_transition_type
        ),
        v_now
      );

      v_updated_ids := pg_catalog.array_append(v_updated_ids, v_pid);
    EXCEPTION WHEN OTHERS THEN
      DELETE FROM public.internal_lifecycle_tx_guards WHERE txid = v_txid;
      v_failed := v_failed || pg_catalog.jsonb_build_object(
        'id', v_pid,
        'code', 'TRANSITION_FAILED',
        'reason', 'Patient lifecycle transition could not be completed.'
      );
    END;
  END LOOP;

  RETURN pg_catalog.jsonb_build_object(
    'targetStatus', p_target_status,
    'updatedCount', COALESCE(pg_catalog.array_length(v_updated_ids, 1), 0),
    'skippedCount', pg_catalog.jsonb_array_length(v_skipped),
    'failedCount', pg_catalog.jsonb_array_length(v_failed),
    'updatedIds', pg_catalog.to_jsonb(v_updated_ids),
    'skipped', v_skipped,
    'failed', v_failed
  );
END;
$$;

ALTER FUNCTION public.fn_transition_patient_lifecycle_batch(UUID, UUID, UUID, UUID[], VARCHAR, VARCHAR) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.fn_transition_patient_lifecycle_batch(UUID, UUID, UUID, UUID[], VARCHAR, VARCHAR) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fn_transition_patient_lifecycle_batch(UUID, UUID, UUID, UUID[], VARCHAR, VARCHAR) TO service_role;

-- ----------------------------------------------------------------------------
-- 5. CONCURRENCY-SAFE ACTIVE-PATIENT & APPOINTMENT GUARDS ON ENCOUNTERS
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.fn_guard_active_patient_for_new_walkin()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_patient_status VARCHAR(50);
  v_appt_status VARCHAR(50);
BEGIN
  IF NEW.appointment_id IS NOT NULL THEN
    SELECT a.status
    INTO v_appt_status
    FROM public.appointments a
    WHERE a.id = NEW.appointment_id
      AND a.organization_id = NEW.organization_id
      AND a.clinic_id = NEW.clinic_id
      AND a.patient_id = NEW.patient_id
    FOR UPDATE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Bad Request: Appointment does not match patient, clinic, or organization.'
        USING ERRCODE = 'P0002';
    END IF;

    IF v_appt_status IS NULL OR v_appt_status NOT IN ('scheduled', 'confirmed') THEN
      RAISE EXCEPTION 'Conflict: Appointment is not eligible for check-in.'
        USING ERRCODE = 'P0001';
    END IF;

    PERFORM 1
    FROM public.patients p
    WHERE p.id = NEW.patient_id
      AND p.organization_id = NEW.organization_id
    FOR UPDATE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Bad Request: Patient not found in this organization.'
        USING ERRCODE = 'P0002';
    END IF;

    RETURN NEW;
  END IF;

  SELECT p.status
  INTO v_patient_status
  FROM public.patients p
  WHERE p.id = NEW.patient_id
    AND p.organization_id = NEW.organization_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Bad Request: Patient not found in this organization.'
      USING ERRCODE = 'P0002';
  END IF;

  IF v_patient_status IS DISTINCT FROM 'active' THEN
    RAISE EXCEPTION 'Conflict: Cannot create a new walk-in for a non-active patient. Please restore the patient to active status first.'
      USING ERRCODE = 'P0001';
  END IF;

  RETURN NEW;
END;
$$;

ALTER FUNCTION public.fn_guard_active_patient_for_new_walkin() OWNER TO postgres;
REVOKE ALL ON FUNCTION public.fn_guard_active_patient_for_new_walkin() FROM PUBLIC, anon, authenticated, service_role;

DROP TRIGGER IF EXISTS trg_guard_active_patient_for_new_walkin ON public.encounters;
CREATE TRIGGER trg_guard_active_patient_for_new_walkin
  BEFORE INSERT
  ON public.encounters
  FOR EACH ROW
  EXECUTE FUNCTION public.fn_guard_active_patient_for_new_walkin();

CREATE OR REPLACE FUNCTION public.fn_guard_active_patient_for_new_appointment()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_patient_status VARCHAR(50);
BEGIN
  SELECT p.status
  INTO v_patient_status
  FROM public.patients p
  WHERE p.id = NEW.patient_id
    AND p.organization_id = NEW.organization_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Bad Request: Patient not found in this organization.'
      USING ERRCODE = 'P0002';
  END IF;

  IF v_patient_status IS DISTINCT FROM 'active' THEN
    RAISE EXCEPTION 'Conflict: Cannot book a new appointment for a non-active patient. Please restore the patient to active status first.'
      USING ERRCODE = 'P0001';
  END IF;

  RETURN NEW;
END;
$$;

ALTER FUNCTION public.fn_guard_active_patient_for_new_appointment() OWNER TO postgres;
REVOKE ALL ON FUNCTION public.fn_guard_active_patient_for_new_appointment() FROM PUBLIC, anon, authenticated, service_role;

DROP TRIGGER IF EXISTS trg_guard_active_patient_for_new_appointment ON public.appointments;
CREATE TRIGGER trg_guard_active_patient_for_new_appointment
  BEFORE INSERT
  ON public.appointments
  FOR EACH ROW
  EXECUTE FUNCTION public.fn_guard_active_patient_for_new_appointment();

-- ----------------------------------------------------------------------------
-- 6. AUTOMATIC LIFECYCLE PROCESSING: LOCK FIRST, THEN FRESH RECHECK STATEMENT
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.process_patient_lifecycle_transitions(
  p_organization_id UUID DEFAULT NULL
)
RETURNS TABLE (
  inactivated_count INT,
  archived_count INT
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_inactivated INT := 0;
  v_archived INT := 0;
  v_inactive_candidate_ids UUID[] := ARRAY[]::UUID[];
  v_archive_candidate_ids UUID[] := ARRAY[]::UUID[];
  v_txid BIGINT := pg_catalog.txid_current();
  v_pid_num INT := pg_catalog.pg_backend_pid();
BEGIN
  INSERT INTO public.internal_lifecycle_tx_guards (txid, backend_pid)
  VALUES (v_txid, v_pid_num)
  ON CONFLICT (txid) DO UPDATE SET backend_pid = EXCLUDED.backend_pid;

  -- Rule 1 Step A: Acquire FOR UPDATE SKIP LOCKED patient locks in deterministic order
  SELECT COALESCE(pg_catalog.array_agg(locked.id), ARRAY[]::UUID[])
  INTO v_inactive_candidate_ids
  FROM (
    SELECT p.id
    FROM public.patients p
    WHERE p.status = 'active'
      AND COALESCE(p.last_activity_at, p.created_at) <= (pg_catalog.now() - INTERVAL '90 days')
      AND (p_organization_id IS NULL OR p.organization_id = p_organization_id)
    ORDER BY p.id ASC
    FOR UPDATE SKIP LOCKED
  ) locked;

  -- Rule 1 Step B: Separate SQL statement with fresh snapshot after locks are held
  IF pg_catalog.array_length(v_inactive_candidate_ids, 1) IS NOT NULL THEN
    WITH moved_inactive AS (
      UPDATE public.patients p
      SET
        status = 'inactive',
        inactivated_at = pg_catalog.now(),
        updated_at = pg_catalog.now()
      WHERE p.id = ANY(v_inactive_candidate_ids)
        AND p.status = 'active'
        AND COALESCE(p.last_activity_at, p.created_at) <= (pg_catalog.now() - INTERVAL '90 days')
        AND NOT EXISTS (
          SELECT 1
          FROM public.encounters e
          WHERE e.patient_id = p.id
            AND e.organization_id = p.organization_id
            AND e.queue_status IN ('waiting', 'called', 'in_consultation')
        )
        AND NOT EXISTS (
          SELECT 1
          FROM public.appointments a
          WHERE a.patient_id = p.id
            AND a.organization_id = p.organization_id
            AND a.status IN ('scheduled', 'confirmed')
            AND a.scheduled_at >= pg_catalog.now()
        )
      RETURNING p.id, p.organization_id, p.last_activity_at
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
        pg_catalog.jsonb_build_object(
          'previous_status', 'active',
          'new_status', 'inactive',
          'reason', 'inactivity_90_days',
          'last_activity_at', mi.last_activity_at,
          'transition_type', 'automated_lifecycle'
        ),
        pg_catalog.now()
      FROM moved_inactive mi
      RETURNING entity_id
    )
    SELECT COUNT(*) INTO v_inactivated FROM moved_inactive;
  END IF;

  -- Rule 2 Step A: Acquire FOR UPDATE SKIP LOCKED patient locks for 3-day archiving
  SELECT COALESCE(pg_catalog.array_agg(locked.id), ARRAY[]::UUID[])
  INTO v_archive_candidate_ids
  FROM (
    SELECT p.id
    FROM public.patients p
    WHERE p.status = 'inactive'
      AND p.inactivated_at IS NOT NULL
      AND p.inactivated_at <= (pg_catalog.now() - INTERVAL '3 days')
      AND (p_organization_id IS NULL OR p.organization_id = p_organization_id)
    ORDER BY p.id ASC
    FOR UPDATE SKIP LOCKED
  ) locked;

  -- Rule 2 Step B: Separate SQL statement with fresh snapshot after locks are held
  IF pg_catalog.array_length(v_archive_candidate_ids, 1) IS NOT NULL THEN
    WITH moved_archived AS (
      UPDATE public.patients p
      SET
        status = 'archived',
        archived_at = pg_catalog.now(),
        updated_at = pg_catalog.now()
      WHERE p.id = ANY(v_archive_candidate_ids)
        AND p.status = 'inactive'
        AND p.inactivated_at IS NOT NULL
        AND p.inactivated_at <= (pg_catalog.now() - INTERVAL '3 days')
        AND NOT EXISTS (
          SELECT 1
          FROM public.encounters e
          WHERE e.patient_id = p.id
            AND e.organization_id = p.organization_id
            AND e.queue_status IN ('waiting', 'called', 'in_consultation')
        )
        AND NOT EXISTS (
          SELECT 1
          FROM public.appointments a
          WHERE a.patient_id = p.id
            AND a.organization_id = p.organization_id
            AND a.status IN ('scheduled', 'confirmed')
            AND a.scheduled_at >= pg_catalog.now()
        )
      RETURNING p.id, p.organization_id, p.inactivated_at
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
        pg_catalog.jsonb_build_object(
          'previous_status', 'inactive',
          'new_status', 'archived',
          'reason', 'inactivity_93_days',
          'inactivated_at', ma.inactivated_at,
          'transition_type', 'automated_lifecycle'
        ),
        pg_catalog.now()
      FROM moved_archived ma
      RETURNING entity_id
    )
    SELECT COUNT(*) INTO v_archived FROM moved_archived;
  END IF;

  DELETE FROM public.internal_lifecycle_tx_guards WHERE txid = v_txid;

  RETURN QUERY SELECT v_inactivated, v_archived;
EXCEPTION WHEN OTHERS THEN
  DELETE FROM public.internal_lifecycle_tx_guards WHERE txid = v_txid;
  RAISE;
END;
$$;

ALTER FUNCTION public.process_patient_lifecycle_transitions(UUID) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.process_patient_lifecycle_transitions(UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.process_patient_lifecycle_transitions(UUID) TO service_role, postgres;

COMMIT;
