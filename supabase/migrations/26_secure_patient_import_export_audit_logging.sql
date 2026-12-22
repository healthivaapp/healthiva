-- ============================================================================
-- Migration 26: Secure Patient Import/Export Audit Logging
-- ============================================================================
-- Atomically records non-spoofable, metadata-sanitized audit events for:
--   - patient_import.created
--   - patient_export.created
--   - patient_export.completed
--
-- Security Design:
--   1. Adds nullable completed_by UUID (ON DELETE SET NULL) to
--      public.patient_export_jobs so an Owner/Admin completing another user's
--      export is accurately attributed without blocking profile deletion.
--   2. Guards public.patient_export_jobs INSERT and UPDATE lifecycle via
--      BEFORE INSERT OR UPDATE trigger (fn_guard_patient_export_job_lifecycle):
--        - Enforces status = 'pending' and NULL completed_by/completed_at on INSERT.
--        - Enforces valid state transitions and terminal immutability (allowing
--          completed_by -> NULL only during actual profile deletion cascade).
--        - Requires explicit non-NULL completed_by on completion transitions.
--        - Revalidates active membership, independent patient.export permission,
--          org authority on delegation, active clinic, and branch scope.
--   3. Enforces concurrent idempotency via a narrow partial unique index on
--      public.audit_events limited to these 3 lifecycle events.
--   4. Trigger-only SECURITY DEFINER audit functions owned by postgres with
--      search_path = pg_catalog, pg_temp and pg_trigger_depth() >= 1 guard.
--      All direct EXECUTE privileges are revoked from PUBLIC, anon,
--      authenticated, and service_role.
--   5. Zero broad grants added to public.audit_events.
-- ============================================================================

BEGIN;

-- ----------------------------------------------------------------------------
-- 1. Track Accurate Export Completion Actor
-- ----------------------------------------------------------------------------
ALTER TABLE public.patient_export_jobs
  ADD COLUMN IF NOT EXISTS completed_by UUID REFERENCES public.profiles(id) ON DELETE SET NULL;

-- ----------------------------------------------------------------------------
-- 2. Preflight: Abort if Historical Duplicate Lifecycle Audit Rows Exist
-- ----------------------------------------------------------------------------
DO $$
DECLARE
  v_dup_count BIGINT;
BEGIN
  SELECT COUNT(*) INTO v_dup_count
  FROM (
    SELECT organization_id, action, entity_type, entity_id
    FROM public.audit_events
    WHERE action IN ('patient_import.created', 'patient_export.created', 'patient_export.completed')
      AND entity_type IN ('patient_import_job', 'patient_export_job')
    GROUP BY organization_id, action, entity_type, entity_id
    HAVING COUNT(*) > 1
  ) dups;

  IF v_dup_count > 0 THEN
    RAISE EXCEPTION 'Migration 26 preflight failed: % duplicate lifecycle audit group(s) already exist in public.audit_events',
      v_dup_count;
  END IF;
END $$;

-- ----------------------------------------------------------------------------
-- 3. Narrow Partial Unique Index for Concurrent Idempotency
-- ----------------------------------------------------------------------------
CREATE UNIQUE INDEX IF NOT EXISTS uq_audit_events_patient_job_lifecycle
  ON public.audit_events (organization_id, action, entity_type, entity_id)
  WHERE action IN ('patient_import.created', 'patient_export.created', 'patient_export.completed')
    AND entity_type IN ('patient_import_job', 'patient_export_job');

-- ----------------------------------------------------------------------------
-- 4. Guard Export Job Lifecycle Transitions, Branch Scope & Completion Actor
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.fn_guard_patient_export_job_lifecycle()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_actor_mem_id      UUID;
  v_has_perm          BOOLEAN;
  v_has_org_authority BOOLEAN;
  v_clinic_active     BOOLEAN;
BEGIN
  -- 4a. Enforce valid initial state on INSERT (prevent direct completed-job insertion)
  IF TG_OP = 'INSERT' THEN
    IF NEW.status IS DISTINCT FROM 'pending' THEN
      RAISE EXCEPTION 'Export job must start in pending status (attempted: %)', NEW.status;
    END IF;
    IF NEW.completed_by IS NOT NULL OR NEW.completed_at IS NOT NULL THEN
      RAISE EXCEPTION 'New export job cannot pre-populate completed_by or completed_at';
    END IF;
    RETURN NEW;
  END IF;

  -- 4b. Protect immutable identity fields on UPDATE
  IF NEW.id IS DISTINCT FROM OLD.id OR
     NEW.organization_id IS DISTINCT FROM OLD.organization_id OR
     NEW.clinic_id IS DISTINCT FROM OLD.clinic_id OR
     NEW.created_by IS DISTINCT FROM OLD.created_by OR
     NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'Export job identity, organization, clinic, creator, and created_at are immutable';
  END IF;

  -- 4c. Terminal-state immutability (compatible with completed_by ON DELETE SET NULL)
  IF OLD.status IN ('completed', 'failed', 'cancelled') THEN
    IF NEW.status IS DISTINCT FROM OLD.status OR
       NEW.total_exported_rows IS DISTINCT FROM OLD.total_exported_rows OR
       NEW.file_name IS DISTINCT FROM OLD.file_name OR
       NEW.file_size_bytes IS DISTINCT FROM OLD.file_size_bytes OR
       NEW.completed_at IS DISTINCT FROM OLD.completed_at THEN
      RAISE EXCEPTION 'Cannot modify terminal export job % (status: %)', OLD.id, OLD.status;
    END IF;

    IF NEW.completed_by IS DISTINCT FROM OLD.completed_by THEN
      -- Permit NULL cascade ONLY when the referenced profile was actually deleted
      IF NEW.completed_by IS NOT NULL
         OR EXISTS (SELECT 1 FROM public.profiles p WHERE p.id = OLD.completed_by) THEN
        RAISE EXCEPTION 'Cannot modify completed_by of terminal export job %', OLD.id;
      END IF;
    END IF;

    RETURN NEW;
  END IF;

  -- 4d. Validate allowed non-terminal status transitions
  IF NEW.status IS DISTINCT FROM OLD.status THEN
    IF OLD.status = 'pending' AND NEW.status NOT IN ('processing', 'completed', 'failed', 'cancelled') THEN
      RAISE EXCEPTION 'Invalid export job status transition from pending to %', NEW.status;
    ELSIF OLD.status = 'processing' AND NEW.status NOT IN ('completed', 'failed', 'cancelled') THEN
      RAISE EXCEPTION 'Invalid export job status transition from processing to %', NEW.status;
    END IF;
  END IF;

  -- 4e. Completion gate: explicit actor, permission, org authority & branch scope
  IF NEW.status = 'completed' AND OLD.status IS DISTINCT FROM 'completed' THEN
    IF NEW.completed_by IS NULL THEN
      RAISE EXCEPTION 'Security violation: completed_by is required when completing export job %', NEW.id;
    END IF;

    SELECT m.id INTO v_actor_mem_id
    FROM public.memberships m
    WHERE m.organization_id = NEW.organization_id
      AND m.user_id = NEW.completed_by
      AND m.status = 'active';

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Security violation: Export completion actor % does not have an active membership in organization %',
        NEW.completed_by, NEW.organization_id;
    END IF;

    v_has_perm := public.fn_member_has_permission(v_actor_mem_id, 'patient.export');
    IF v_has_perm IS NOT TRUE THEN
      RAISE EXCEPTION 'Security violation: Export completion actor % lacks patient.export permission',
        NEW.completed_by;
    END IF;

    v_has_org_authority := public.fn_member_has_org_authority(v_actor_mem_id);

    IF NEW.completed_by IS DISTINCT FROM NEW.created_by AND v_has_org_authority IS NOT TRUE THEN
      RAISE EXCEPTION 'Security violation: Actor % is not authorized to complete export job % created by another user',
        NEW.completed_by, NEW.id;
    END IF;

    IF NEW.clinic_id IS NULL THEN
      IF v_has_org_authority IS NOT TRUE THEN
        RAISE EXCEPTION 'Security violation: Organization-wide export completion requires organization-wide authority for actor %',
          NEW.completed_by;
      END IF;
    ELSE
      SELECT c.is_active INTO v_clinic_active
      FROM public.clinics c
      WHERE c.id = NEW.clinic_id
        AND c.organization_id = NEW.organization_id;

      IF NOT FOUND THEN
        RAISE EXCEPTION 'Target clinic % does not belong to organization %',
          NEW.clinic_id, NEW.organization_id;
      END IF;

      IF v_clinic_active IS NOT TRUE THEN
        RAISE EXCEPTION 'Target clinic % is inactive in organization %',
          NEW.clinic_id, NEW.organization_id;
      END IF;

      IF v_has_org_authority IS NOT TRUE THEN
        IF NOT EXISTS (
          SELECT 1
          FROM public.membership_clinic_scopes mcs
          WHERE mcs.membership_id = v_actor_mem_id
            AND mcs.clinic_id = NEW.clinic_id
        ) THEN
          RAISE EXCEPTION 'Security violation: Export completion actor % is not authorized for branch %',
            NEW.completed_by, NEW.clinic_id;
        END IF;
      END IF;
    END IF;

    NEW.completed_at := COALESCE(NEW.completed_at, pg_catalog.clock_timestamp());
  END IF;

  RETURN NEW;
END;
$$;

ALTER FUNCTION public.fn_guard_patient_export_job_lifecycle() OWNER TO postgres;
REVOKE ALL ON FUNCTION public.fn_guard_patient_export_job_lifecycle() FROM PUBLIC, anon, authenticated, service_role;

DROP TRIGGER IF EXISTS trg_guard_patient_export_job_lifecycle ON public.patient_export_jobs;
CREATE TRIGGER trg_guard_patient_export_job_lifecycle
  BEFORE INSERT OR UPDATE ON public.patient_export_jobs
  FOR EACH ROW
  EXECUTE FUNCTION public.fn_guard_patient_export_job_lifecycle();

-- ----------------------------------------------------------------------------
-- 5. Trigger-Only Internal Audit Helper (Zero Direct RPC Exposure)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.fn_record_patient_import_export_audit(
  p_organization_id UUID,
  p_actor_user_id   UUID,
  p_action          VARCHAR,
  p_entity_type     VARCHAR,
  p_entity_id       UUID
)
RETURNS UUID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_audit_id     UUID;
  v_norm_action  TEXT;
  v_norm_entity  TEXT;
  v_safe_details JSONB;
  v_imp          RECORD;
  v_exp          RECORD;
BEGIN
  IF pg_catalog.pg_trigger_depth() < 1 THEN
    RAISE EXCEPTION 'Security violation: Direct invocation of internal audit helper is prohibited';
  END IF;

  IF p_organization_id IS NULL OR p_actor_user_id IS NULL OR
     p_action IS NULL OR p_entity_type IS NULL OR p_entity_id IS NULL THEN
    RAISE EXCEPTION 'Audit error: organization_id, actor_user_id, action, entity_type, and entity_id are required';
  END IF;

  v_norm_action := pg_catalog.btrim(p_action);
  v_norm_entity := pg_catalog.btrim(p_entity_type);

  IF v_norm_action = 'patient_import.created' AND v_norm_entity = 'patient_import_job' THEN
    SELECT j.id, j.organization_id, j.clinic_id, j.created_by, j.file_size_bytes
    INTO v_imp
    FROM public.patient_import_jobs j
    WHERE j.id = p_entity_id;

    IF NOT FOUND OR v_imp.organization_id IS DISTINCT FROM p_organization_id
       OR v_imp.created_by IS DISTINCT FROM p_actor_user_id THEN
      RAISE EXCEPTION 'Audit security violation: Import job % ownership/actor mismatch', p_entity_id;
    END IF;

    v_safe_details := pg_catalog.jsonb_strip_nulls(pg_catalog.jsonb_build_object(
      'job_id', v_imp.id,
      'clinic_id', v_imp.clinic_id,
      'file_size_bytes', v_imp.file_size_bytes
    ));
  ELSIF v_norm_action = 'patient_export.created' AND v_norm_entity = 'patient_export_job' THEN
    SELECT j.id, j.organization_id, j.clinic_id, j.created_by
    INTO v_exp
    FROM public.patient_export_jobs j
    WHERE j.id = p_entity_id;

    IF NOT FOUND OR v_exp.organization_id IS DISTINCT FROM p_organization_id
       OR v_exp.created_by IS DISTINCT FROM p_actor_user_id THEN
      RAISE EXCEPTION 'Audit security violation: Export job % ownership/actor mismatch', p_entity_id;
    END IF;

    v_safe_details := pg_catalog.jsonb_strip_nulls(pg_catalog.jsonb_build_object(
      'job_id', v_exp.id,
      'clinic_id', v_exp.clinic_id,
      'scope', CASE WHEN v_exp.clinic_id IS NULL THEN 'organization' ELSE 'branch' END
    ));
  ELSIF v_norm_action = 'patient_export.completed' AND v_norm_entity = 'patient_export_job' THEN
    SELECT j.id, j.organization_id, j.clinic_id, j.completed_by, j.status, j.total_exported_rows
    INTO v_exp
    FROM public.patient_export_jobs j
    WHERE j.id = p_entity_id;

    IF NOT FOUND OR v_exp.organization_id IS DISTINCT FROM p_organization_id
       OR v_exp.status IS DISTINCT FROM 'completed'
       OR v_exp.completed_by IS NULL
       OR v_exp.completed_by IS DISTINCT FROM p_actor_user_id THEN
      RAISE EXCEPTION 'Audit security violation: Export job % completion state/actor mismatch', p_entity_id;
    END IF;

    v_safe_details := pg_catalog.jsonb_strip_nulls(pg_catalog.jsonb_build_object(
      'job_id', v_exp.id,
      'clinic_id', v_exp.clinic_id,
      'total_exported_rows', v_exp.total_exported_rows
    ));
  ELSE
    RAISE EXCEPTION 'Audit security violation: Unsupported action/entity pair (%, %)',
      v_norm_action, v_norm_entity;
  END IF;

  INSERT INTO public.audit_events (
    organization_id,
    actor_user_id,
    action,
    entity_type,
    entity_id,
    details_json
  ) VALUES (
    p_organization_id,
    p_actor_user_id,
    v_norm_action,
    v_norm_entity,
    p_entity_id,
    v_safe_details
  )
  ON CONFLICT (organization_id, action, entity_type, entity_id)
    WHERE action IN ('patient_import.created', 'patient_export.created', 'patient_export.completed')
      AND entity_type IN ('patient_import_job', 'patient_export_job')
  DO NOTHING
  RETURNING id INTO v_audit_id;

  IF v_audit_id IS NULL THEN
    SELECT ae.id INTO v_audit_id
    FROM public.audit_events ae
    WHERE ae.organization_id = p_organization_id
      AND ae.action = v_norm_action
      AND ae.entity_type = v_norm_entity
      AND ae.entity_id = p_entity_id
    LIMIT 1;
  END IF;

  RETURN v_audit_id;
END;
$$;

ALTER FUNCTION public.fn_record_patient_import_export_audit(UUID, UUID, VARCHAR, VARCHAR, UUID)
  OWNER TO postgres;

REVOKE ALL ON FUNCTION public.fn_record_patient_import_export_audit(UUID, UUID, VARCHAR, VARCHAR, UUID)
  FROM PUBLIC, anon, authenticated, service_role;

-- ----------------------------------------------------------------------------
-- 6. Atomic Database-Side Lifecycle Audit Triggers
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.fn_trg_audit_patient_job_events()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF TG_TABLE_SCHEMA IS DISTINCT FROM 'public' THEN
    RAISE EXCEPTION 'Unexpected schema % on fn_trg_audit_patient_job_events', TG_TABLE_SCHEMA;
  END IF;

  IF TG_TABLE_NAME = 'patient_import_jobs' AND TG_OP = 'INSERT' THEN
    PERFORM public.fn_record_patient_import_export_audit(
      NEW.organization_id,
      NEW.created_by,
      'patient_import.created',
      'patient_import_job',
      NEW.id
    );
  ELSIF TG_TABLE_NAME = 'patient_export_jobs' AND TG_OP = 'INSERT' THEN
    PERFORM public.fn_record_patient_import_export_audit(
      NEW.organization_id,
      NEW.created_by,
      'patient_export.created',
      'patient_export_job',
      NEW.id
    );
  ELSIF TG_TABLE_NAME = 'patient_export_jobs' AND TG_OP = 'UPDATE' THEN
    IF OLD.status IS DISTINCT FROM 'completed' AND NEW.status = 'completed' THEN
      PERFORM public.fn_record_patient_import_export_audit(
        NEW.organization_id,
        NEW.completed_by,
        'patient_export.completed',
        'patient_export_job',
        NEW.id
      );
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

ALTER FUNCTION public.fn_trg_audit_patient_job_events() OWNER TO postgres;

REVOKE ALL ON FUNCTION public.fn_trg_audit_patient_job_events()
  FROM PUBLIC, anon, authenticated, service_role;

DROP TRIGGER IF EXISTS trg_audit_patient_import_job_created ON public.patient_import_jobs;
CREATE TRIGGER trg_audit_patient_import_job_created
  AFTER INSERT ON public.patient_import_jobs
  FOR EACH ROW
  EXECUTE FUNCTION public.fn_trg_audit_patient_job_events();

DROP TRIGGER IF EXISTS trg_audit_patient_export_job_created ON public.patient_export_jobs;
CREATE TRIGGER trg_audit_patient_export_job_created
  AFTER INSERT ON public.patient_export_jobs
  FOR EACH ROW
  EXECUTE FUNCTION public.fn_trg_audit_patient_job_events();

DROP TRIGGER IF EXISTS trg_audit_patient_export_job_completed ON public.patient_export_jobs;
CREATE TRIGGER trg_audit_patient_export_job_completed
  AFTER UPDATE OF status ON public.patient_export_jobs
  FOR EACH ROW
  WHEN (OLD.status IS DISTINCT FROM 'completed' AND NEW.status = 'completed')
  EXECUTE FUNCTION public.fn_trg_audit_patient_job_events();

COMMIT;
