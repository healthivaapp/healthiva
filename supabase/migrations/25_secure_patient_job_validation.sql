-- ============================================================================
-- Migration 25: Secure Patient Import/Export Job Validation Trigger
-- ============================================================================
-- Fixes the service-role-only BFF privilege blocker on
-- public.fn_validate_job_creator_and_clinic() introduced in Migration 22.
--
-- Root Cause:
--   Migration 22 defined fn_validate_job_creator_and_clinic() as SECURITY
--   INVOKER. When the server-side Next.js BFF inserts into
--   public.patient_import_jobs or public.patient_export_jobs as service_role,
--   the trigger failed with `permission denied for table memberships` because
--   service_role intentionally does not hold broad SELECT grants on
--   public.memberships, public.clinics, or public.membership_clinic_scopes.
--
-- Correction:
--   1. Convert public.fn_validate_job_creator_and_clinic() to SECURITY DEFINER
--      owned by postgres with restricted search_path = pg_catalog, pg_temp and
--      explicitly schema-qualified references.
--   2. Revoke EXECUTE from PUBLIC, anon, and authenticated; grant EXECUTE only
--      to service_role.
--   3. Verify the trigger is attached exclusively to public.patient_import_jobs
--      and public.patient_export_jobs.
--   4. Preserve all existing membership, permission, org-authority, active
--      clinic, branch-scope, and cross-tenant checks.
-- ============================================================================

BEGIN;

CREATE OR REPLACE FUNCTION public.fn_validate_job_creator_and_clinic()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_membership_id UUID;
  v_has_org_authority BOOLEAN;
  v_has_permission BOOLEAN;
  v_clinic_active BOOLEAN;
  v_perm_code VARCHAR(50);
BEGIN
  -- 1. Identify required permission based on target table
  IF TG_TABLE_SCHEMA IS DISTINCT FROM 'public' THEN
    RAISE EXCEPTION 'Unexpected schema % on trigger fn_validate_job_creator_and_clinic', TG_TABLE_SCHEMA;
  END IF;

  IF TG_TABLE_NAME = 'patient_import_jobs' THEN
    v_perm_code := 'patient.import';
    IF NEW.clinic_id IS NULL THEN
      RAISE EXCEPTION 'Validation error: Patient import jobs require a valid, non-null clinic_id';
    END IF;
  ELSIF TG_TABLE_NAME = 'patient_export_jobs' THEN
    v_perm_code := 'patient.export';
  ELSE
    RAISE EXCEPTION 'Unexpected table % on trigger fn_validate_job_creator_and_clinic', TG_TABLE_NAME;
  END IF;

  -- 2. Verify creator has an ACTIVE membership in the organization
  SELECT m.id INTO v_membership_id
  FROM public.memberships m
  WHERE m.user_id = NEW.created_by
    AND m.organization_id = NEW.organization_id
    AND m.status = 'active';

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Security violation: Job creator % does not have an active membership in organization %',
      NEW.created_by, NEW.organization_id;
  END IF;

  -- 3. Check independent permission (patient.import or patient.export; NULL-safe)
  v_has_permission := public.fn_member_has_permission(v_membership_id, v_perm_code);
  IF v_has_permission IS NOT TRUE THEN
    RAISE EXCEPTION 'Security violation: Job creator % lacks required permission %',
      NEW.created_by, v_perm_code;
  END IF;

  -- 4. Check organization authority level
  v_has_org_authority := public.fn_member_has_org_authority(v_membership_id);

  -- 5. Branch scoping validation
  IF NEW.clinic_id IS NULL THEN
    -- Only export jobs may have clinic_id IS NULL (organization-wide export)
    IF v_has_org_authority IS NOT TRUE THEN
      RAISE EXCEPTION 'Security violation: Organization-wide export (clinic_id IS NULL) requires organization-wide authority for creator %',
        NEW.created_by;
    END IF;
  ELSE
    -- Verify clinic belongs to organization and is active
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

    -- Non-org-authority staff must have an explicit branch scope entry
    IF v_has_org_authority IS NOT TRUE THEN
      IF NOT EXISTS (
        SELECT 1
        FROM public.membership_clinic_scopes mcs
        WHERE mcs.membership_id = v_membership_id
          AND mcs.clinic_id = NEW.clinic_id
      ) THEN
        RAISE EXCEPTION 'Security violation: Job creator % is not authorized for branch %',
          NEW.created_by, NEW.clinic_id;
      END IF;
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

ALTER FUNCTION public.fn_validate_job_creator_and_clinic() OWNER TO postgres;

REVOKE ALL ON FUNCTION public.fn_validate_job_creator_and_clinic() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fn_validate_job_creator_and_clinic() TO service_role;

-- Verify trigger attachment exclusively on patient_import_jobs & patient_export_jobs
DO $$
DECLARE
  v_trigger_tables TEXT[];
BEGIN
  SELECT ARRAY_AGG(c.relname::text ORDER BY c.relname::text)
  INTO v_trigger_tables
  FROM pg_catalog.pg_trigger t
  JOIN pg_catalog.pg_class c ON c.oid = t.tgrelid
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  JOIN pg_catalog.pg_proc p ON p.oid = t.tgfoid
  WHERE n.nspname = 'public'
    AND p.proname = 'fn_validate_job_creator_and_clinic'
    AND NOT t.tgisinternal;

  IF v_trigger_tables IS DISTINCT FROM ARRAY['patient_export_jobs', 'patient_import_jobs'] THEN
    RAISE EXCEPTION 'Migration 25 verification failed: unexpected trigger attachment %', v_trigger_tables;
  END IF;
END $$;

COMMIT;
