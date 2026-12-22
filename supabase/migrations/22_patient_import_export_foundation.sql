-- ============================================================================
-- Migration 22: Patient Import & Export Foundation
-- File: supabase/migrations/22_patient_import_export_foundation.sql
-- 
-- Objectives:
-- 1. Create canonical permissions using Migration 05 schema:
--    - 'patient.import' (UUID: a0111111-0000-0000-0000-000000000012)
--    - 'patient.export' (UUID: a0111111-0000-0000-0000-000000000013)
--    with strict two-way collision checks against public.permissions(id, code).
-- 2. Lookup and assert the system 'Owner' role using canonical UUID
--    '11111111-1111-1111-1111-111111111111' AND name = 'Owner'.
-- 3. Assert preflight check that neither permission is assigned to any non-Owner role.
-- 4. Grant 'patient.import' and 'patient.export' exclusively to system Owner.
--    No default grants to Admin, Doctor, Receptionist, or Pharmacist.
-- 5. Enforce composite unique constraints for tenant and branch integrity:
--    - public.clinics(id, organization_id)
--    - public.patients(id, organization_id)
--    - public.form_version_snapshots(id, organization_id)
-- 6. Helper Security Functions (SECURITY DEFINER, Search Path Fixed):
--    - public.fn_member_has_org_authority(p_membership_id UUID)
--      Validates organization-wide branch authority (Owner, Primary Owner, Administrator).
--    - public.fn_member_has_permission(p_membership_id UUID, p_permission_code VARCHAR)
--      SEPARATES org authority from feature permissions:
--      Only Canonical Owner / Primary Owner receives permissions by default.
--      Administrators and other staff MUST receive explicit assignment via
--      template role or custom_permissions array (Migration 05).
--      Fails closed on NULL or non-active memberships.
-- 7. Create core tracking tables:
--    - public.patient_import_jobs (enforcing clinic_id NOT NULL and exact counter sum invariant)
--    - public.patient_export_jobs
-- 8. Enforce creator active membership, permission, and branch scoping via verified schema:
--    - Import jobs require an authorized, active clinic.
--    - Org-wide export jobs (clinic_id IS NULL) require verified org authority.
-- 9. Secure BFF-only Table & Helper Privileges:
--    - REVOKE ALL direct client/authenticated access from internal job tables and helpers.
--    - GRANT EXECUTE and TABLE access exclusively to service_role.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. PERMISSION INSERTION WITH TWO-WAY COLLISION GUARDS (Migration 05 Schema)
-- ----------------------------------------------------------------------------
DO $$
DECLARE
  v_owner_role_id CONSTANT UUID := '11111111-1111-1111-1111-111111111111'::uuid;
  v_perm_import_id CONSTANT UUID := 'a0111111-0000-0000-0000-000000000012'::uuid;
  v_perm_export_id CONSTANT UUID := 'a0111111-0000-0000-0000-000000000013'::uuid;
  v_colliding_code TEXT;
  v_colliding_id UUID;
  v_colliding_role_name TEXT;
  v_colliding_perm_id UUID;
  v_owner_count INT;
BEGIN
  -- 1.1 Two-way collision check for 'patient.import'
  -- Direction A: Proposed UUID must not belong to a different permission code
  SELECT code INTO v_colliding_code 
  FROM public.permissions 
  WHERE id = v_perm_import_id AND code <> 'patient.import';
  
  IF v_colliding_code IS NOT NULL THEN
    RAISE EXCEPTION 'Fatal: Proposed patient.import UUID % is already assigned to permission code %', 
      v_perm_import_id, v_colliding_code;
  END IF;

  -- Direction B: Proposed code must not exist under a different UUID
  SELECT id INTO v_colliding_id 
  FROM public.permissions 
  WHERE code = 'patient.import' AND id <> v_perm_import_id;
  
  IF v_colliding_id IS NOT NULL THEN
    RAISE EXCEPTION 'Fatal: Permission code patient.import already exists under unexpected UUID %', 
      v_colliding_id;
  END IF;

  -- 1.2 Two-way collision check for 'patient.export'
  -- Direction A: Proposed UUID must not belong to a different permission code
  SELECT code INTO v_colliding_code 
  FROM public.permissions 
  WHERE id = v_perm_export_id AND code <> 'patient.export';
  
  IF v_colliding_code IS NOT NULL THEN
    RAISE EXCEPTION 'Fatal: Proposed patient.export UUID % is already assigned to permission code %', 
      v_perm_export_id, v_colliding_code;
  END IF;

  -- Direction B: Proposed code must not exist under a different UUID
  SELECT id INTO v_colliding_id 
  FROM public.permissions 
  WHERE code = 'patient.export' AND id <> v_perm_export_id;
  
  IF v_colliding_id IS NOT NULL THEN
    RAISE EXCEPTION 'Fatal: Permission code patient.export already exists under unexpected UUID %', 
      v_colliding_id;
  END IF;

  -- 1.3 Upsert permissions using exact Migration 05 columns (id, code, description)
  INSERT INTO public.permissions (id, code, description)
  VALUES 
    (
      v_perm_import_id, 
      'patient.import', 
      'Allows bulk importing patients via Excel (.xlsx) files within tenant scope'
    ),
    (
      v_perm_export_id, 
      'patient.export', 
      'Allows exporting patient records to Excel (.xlsx) within tenant scope'
    )
  ON CONFLICT (id) DO UPDATE SET
    code = EXCLUDED.code,
    description = EXCLUDED.description;

  -- --------------------------------------------------------------------------
  -- 2. SYSTEM OWNER RESOLUTION & STRICT EXCLUSIVE GRANT
  -- --------------------------------------------------------------------------
  SELECT COUNT(*) INTO v_owner_count
  FROM public.roles
  WHERE id = v_owner_role_id 
    AND name = 'Owner';

  IF v_owner_count <> 1 THEN
    RAISE EXCEPTION 'Fatal: System Owner role (ID: %, Name: Owner) not found or ambiguous (found %)', 
      v_owner_role_id, v_owner_count;
  END IF;

  -- 2.1 Preflight assertion: Check if either permission is already assigned to a non-Owner role
  SELECT r.name, rp.permission_id INTO v_colliding_role_name, v_colliding_perm_id
  FROM public.role_permissions rp
  JOIN public.roles r ON r.id = rp.role_id
  WHERE rp.permission_id IN (v_perm_import_id, v_perm_export_id)
    AND rp.role_id <> v_owner_role_id
  LIMIT 1;

  IF v_colliding_role_name IS NOT NULL THEN
    RAISE EXCEPTION 'Fatal preflight error: Permission % is already assigned to non-Owner role %', 
      v_colliding_perm_id, v_colliding_role_name;
  END IF;

  -- 2.2 Grant exclusively to system Owner. Do not grant to Doctor, Receptionist, or Pharmacist.
  INSERT INTO public.role_permissions (role_id, permission_id)
  VALUES 
    (v_owner_role_id, v_perm_import_id),
    (v_owner_role_id, v_perm_export_id)
  ON CONFLICT (role_id, permission_id) DO NOTHING;

END $$;

-- ----------------------------------------------------------------------------
-- 3. COMPOSITE UNIQUE CONSTRAINTS FOR TENANT AND BRANCH INTEGRITY
-- ----------------------------------------------------------------------------
DO $$
BEGIN
  -- 3.1 clinics(id, organization_id)
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint 
    WHERE conname = 'uq_clinics_id_org' 
      AND conrelid = 'public.clinics'::regclass
  ) THEN
    ALTER TABLE public.clinics 
      ADD CONSTRAINT uq_clinics_id_org UNIQUE (id, organization_id);
  END IF;

  -- 3.2 patients(id, organization_id)
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint 
    WHERE conname = 'uq_patients_id_org' 
      AND conrelid = 'public.patients'::regclass
  ) THEN
    ALTER TABLE public.patients 
      ADD CONSTRAINT uq_patients_id_org UNIQUE (id, organization_id);
  END IF;

  -- 3.3 form_version_snapshots(id, organization_id) (Migration 13)
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint 
    WHERE conname = 'uq_form_version_snapshots_id_org' 
      AND conrelid = 'public.form_version_snapshots'::regclass
  ) THEN
    ALTER TABLE public.form_version_snapshots 
      ADD CONSTRAINT uq_form_version_snapshots_id_org UNIQUE (id, organization_id);
  END IF;
END $$;

-- ----------------------------------------------------------------------------
-- 4. PERMISSION & AUTHORITY EVALUATION HELPERS (Separated & Fails Closed)
-- ----------------------------------------------------------------------------

-- 4.1 Organization-wide Authority Helper (Owner / Primary Owner / Administrator)
-- Determines organization-wide branch scoping authority (e.g. org-wide export).
-- Uses deterministic EXISTS checks to support multiple assigned roles cleanly.
CREATE OR REPLACE FUNCTION public.fn_member_has_org_authority(p_membership_id UUID)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT CASE
    WHEN p_membership_id IS NULL THEN FALSE
    ELSE EXISTS (
      SELECT 1
      FROM public.memberships m
      WHERE m.id = p_membership_id
        AND m.status = 'active'
        AND (
          m.is_primary_owner = TRUE
          OR m.org_authority IN ('primary_owner', 'administrator')
          OR EXISTS (
            SELECT 1
            FROM public.membership_roles mr
            WHERE mr.membership_id = m.id
              AND mr.role_id = '11111111-1111-1111-1111-111111111111'::uuid
          )
        )
    )
  END;
$$;

-- 4.2 Feature Permission Resolver
-- STRICT SEPARATION: Administrator org_authority does NOT imply feature permissions!
-- Canonical Owner and Primary Owner receive all permissions by default.
-- Administrators and other staff must have explicit grants via custom_permissions
-- or template role_permissions. Fails closed on NULL, unknown modes, or non-active memberships.
CREATE OR REPLACE FUNCTION public.fn_member_has_permission(
  p_membership_id UUID, 
  p_permission_code VARCHAR
)
RETURNS BOOLEAN
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_membership RECORD;
BEGIN
  -- Strict parameter validation: fail closed
  IF p_membership_id IS NULL OR p_permission_code IS NULL OR TRIM(p_permission_code) = '' THEN
    RETURN FALSE;
  END IF;

  SELECT m.id, m.status, m.permission_mode, m.custom_permissions, m.is_primary_owner, m.org_authority
  INTO v_membership
  FROM public.memberships m
  WHERE m.id = p_membership_id AND m.status = 'active';

  -- Non-existent or non-active member fails closed
  IF NOT FOUND THEN
    RETURN FALSE;
  END IF;

  -- 1. Canonical Owner / Primary Owner bypass:
  -- Only Owner (by canonical role, is_primary_owner, or org_authority = 'primary_owner')
  -- receives patient.import and patient.export by default.
  -- IMPORTANT: org_authority = 'administrator' does NOT bypass feature permissions!
  IF v_membership.is_primary_owner IS TRUE 
     OR v_membership.org_authority = 'primary_owner'
     OR EXISTS (
       SELECT 1 FROM public.membership_roles mr
       WHERE mr.membership_id = p_membership_id 
         AND mr.role_id = '11111111-1111-1111-1111-111111111111'::uuid
     ) THEN
    RETURN TRUE;
  END IF;

  -- 2. Custom permission mode (Migration 05): NULL-safe evaluation of custom_permissions array
  IF v_membership.permission_mode = 'custom' THEN
    RETURN COALESCE(
      v_membership.custom_permissions IS NOT NULL
      AND p_permission_code = ANY(v_membership.custom_permissions),
      FALSE
    );
  END IF;

  -- 3. Template permission mode (Migration 05): resolve via role assignments
  IF v_membership.permission_mode = 'template' THEN
    RETURN COALESCE(EXISTS (
      SELECT 1 
      FROM public.membership_roles mr
      JOIN public.role_permissions rp ON rp.role_id = mr.role_id
      JOIN public.permissions p ON p.id = rp.permission_id AND p.code = p_permission_code
      WHERE mr.membership_id = p_membership_id
    ), FALSE);
  END IF;

  -- 4. Reject unknown or NULL permission modes (fail closed)
  RETURN FALSE;
END;
$$;

-- Exact signature revocations and grants: restrict helper execution to service_role
REVOKE ALL ON FUNCTION public.fn_member_has_org_authority(UUID) FROM public, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fn_member_has_org_authority(UUID) TO service_role;

REVOKE ALL ON FUNCTION public.fn_member_has_permission(UUID, VARCHAR) FROM public, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fn_member_has_permission(UUID, VARCHAR) TO service_role;

-- ----------------------------------------------------------------------------
-- 5. BASE TABLE: public.patient_import_jobs
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.patient_import_jobs (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    organization_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
    clinic_id UUID NOT NULL REFERENCES public.clinics(id) ON DELETE RESTRICT,
    created_by UUID NOT NULL REFERENCES public.profiles(id) ON DELETE RESTRICT,
    file_name VARCHAR(255) NOT NULL,
    file_size_bytes BIGINT NOT NULL,
    mime_type VARCHAR(100) NOT NULL,
    status VARCHAR(50) NOT NULL DEFAULT 'draft',
    total_rows INT NOT NULL DEFAULT 0,
    processed_rows INT NOT NULL DEFAULT 0,
    successful_rows INT NOT NULL DEFAULT 0,
    failed_rows INT NOT NULL DEFAULT 0,
    skipped_rows INT NOT NULL DEFAULT 0,
    error_summary_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    locked_by VARCHAR(100),
    lease_token UUID,
    fencing_version BIGINT NOT NULL DEFAULT 0,
    lease_expires_at TIMESTAMPTZ,
    started_at TIMESTAMPTZ,
    completed_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    -- Composite unique constraint for child row referencing
    CONSTRAINT uq_patient_import_jobs_id_org 
      UNIQUE (id, organization_id),

    -- Composite FK: Ensure clinic_id belongs to the exact same organization
    CONSTRAINT fk_patient_import_jobs_clinic_org 
      FOREIGN KEY (clinic_id, organization_id) 
      REFERENCES public.clinics(id, organization_id) 
      ON DELETE RESTRICT,

    -- Composite FK: Ensure creator user is an enrolled member of the exact same organization
    CONSTRAINT fk_patient_import_jobs_creator_membership 
      FOREIGN KEY (organization_id, created_by) 
      REFERENCES public.memberships(organization_id, user_id) 
      ON DELETE RESTRICT,

    -- Status state machine check
    CONSTRAINT chk_patient_import_jobs_status 
      CHECK (status IN ('draft', 'validating', 'processing', 'completed', 'failed', 'cancelled')),

    -- Non-negative counter checks and exact sum invariant
    CONSTRAINT chk_patient_import_jobs_counters 
      CHECK (
        total_rows >= 0 AND 
        processed_rows >= 0 AND 
        successful_rows >= 0 AND 
        failed_rows >= 0 AND 
        skipped_rows >= 0 AND 
        processed_rows <= total_rows AND
        processed_rows = (successful_rows + failed_rows + skipped_rows)
      ),

    -- Fencing monotonicity check
    CONSTRAINT chk_patient_import_jobs_fencing 
      CHECK (fencing_version >= 0)
);

CREATE INDEX IF NOT EXISTS idx_patient_import_jobs_org_status 
  ON public.patient_import_jobs (organization_id, status);

CREATE INDEX IF NOT EXISTS idx_patient_import_jobs_created_by 
  ON public.patient_import_jobs (created_by);

CREATE INDEX IF NOT EXISTS idx_patient_import_jobs_lease 
  ON public.patient_import_jobs (status, lease_expires_at) 
  WHERE status = 'processing';

-- ----------------------------------------------------------------------------
-- 6. BASE TABLE: public.patient_export_jobs
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.patient_export_jobs (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    organization_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
    clinic_id UUID REFERENCES public.clinics(id) ON DELETE SET NULL,
    created_by UUID NOT NULL REFERENCES public.profiles(id) ON DELETE RESTRICT,
    file_name VARCHAR(255),
    file_size_bytes BIGINT,
    status VARCHAR(50) NOT NULL DEFAULT 'pending',
    filters_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    total_exported_rows INT NOT NULL DEFAULT 0,
    expires_at TIMESTAMPTZ,
    completed_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    CONSTRAINT uq_patient_export_jobs_id_org 
      UNIQUE (id, organization_id),

    -- Composite FK: clinic belongs to the organization (if specified)
    CONSTRAINT fk_patient_export_jobs_clinic_org 
      FOREIGN KEY (clinic_id, organization_id) 
      REFERENCES public.clinics(id, organization_id) 
      ON DELETE RESTRICT,

    -- Composite FK: creator belongs to the organization
    CONSTRAINT fk_patient_export_jobs_creator_membership 
      FOREIGN KEY (organization_id, created_by) 
      REFERENCES public.memberships(organization_id, user_id) 
      ON DELETE RESTRICT,

    CONSTRAINT chk_patient_export_jobs_status 
      CHECK (status IN ('pending', 'processing', 'completed', 'failed', 'cancelled')),

    CONSTRAINT chk_patient_export_jobs_rows 
      CHECK (total_exported_rows >= 0)
);

CREATE INDEX IF NOT EXISTS idx_patient_export_jobs_org_status 
  ON public.patient_export_jobs (organization_id, status);

-- ----------------------------------------------------------------------------
-- 7. ACTIVE MEMBERSHIP & BRANCH SCOPING VALIDATION TRIGGER
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.fn_validate_job_creator_and_clinic()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
  v_membership_id UUID;
  v_has_org_authority BOOLEAN;
  v_has_permission BOOLEAN;
  v_clinic_active BOOLEAN;
  v_perm_code VARCHAR(50);
BEGIN
  -- 1. Identify which permission is required based on target table
  IF TG_TABLE_NAME = 'patient_import_jobs' THEN
    v_perm_code := 'patient.import';
    -- Patient import jobs strictly require a target clinic (never NULL)
    IF NEW.clinic_id IS NULL THEN
      RAISE EXCEPTION 'Validation error: Patient import jobs require a valid, non-null clinic_id';
    END IF;
  ELSIF TG_TABLE_NAME = 'patient_export_jobs' THEN
    v_perm_code := 'patient.export';
  ELSE
    RAISE EXCEPTION 'Unexpected table % on trigger fn_validate_job_creator_and_clinic', TG_TABLE_NAME;
  END IF;

  -- 2. Verify creator has an ACTIVE membership in the organization (Migration 01 schema)
  SELECT m.id INTO v_membership_id
  FROM public.memberships m
  WHERE m.user_id = NEW.created_by
    AND m.organization_id = NEW.organization_id
    AND m.status = 'active';

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Security violation: Job creator % does not have an active membership in organization %', 
      NEW.created_by, NEW.organization_id;
  END IF;

  -- 3. Check if creator has the required permission (supporting template + custom modes)
  v_has_permission := public.fn_member_has_permission(v_membership_id, v_perm_code);
  IF v_has_permission IS NOT TRUE THEN
    RAISE EXCEPTION 'Security violation: Job creator % lacks required permission %', 
      NEW.created_by, v_perm_code;
  END IF;

  -- 4. Check organization authority level (Owner / Primary Owner / Administrator)
  v_has_org_authority := public.fn_member_has_org_authority(v_membership_id);

  -- 5. Branch scoping validation
  IF NEW.clinic_id IS NULL THEN
    -- Only export jobs may have clinic_id IS NULL (organization-wide export).
    -- This strictly requires verified organization-wide authority.
    IF v_has_org_authority IS NOT TRUE THEN
      RAISE EXCEPTION 'Security violation: Organization-wide export (clinic_id IS NULL) requires organization-wide authority for creator %',
        NEW.created_by;
    END IF;
  ELSE
    -- Clinic is specified: verify it belongs to organization and is active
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

    -- Branch scoping: Org authority has org-wide branch scope;
    -- non-org-authority staff must have an explicit scope entry in membership_clinic_scopes.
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

DROP TRIGGER IF EXISTS trg_validate_patient_import_job_creator ON public.patient_import_jobs;
CREATE TRIGGER trg_validate_patient_import_job_creator
  BEFORE INSERT OR UPDATE OF created_by, clinic_id, organization_id ON public.patient_import_jobs
  FOR EACH ROW
  EXECUTE FUNCTION public.fn_validate_job_creator_and_clinic();

DROP TRIGGER IF EXISTS trg_validate_patient_export_job_creator ON public.patient_export_jobs;
CREATE TRIGGER trg_validate_patient_export_job_creator
  BEFORE INSERT OR UPDATE OF created_by, clinic_id, organization_id ON public.patient_export_jobs
  FOR EACH ROW
  EXECUTE FUNCTION public.fn_validate_job_creator_and_clinic();

-- ----------------------------------------------------------------------------
-- 8. STRICT INTERNAL TABLE ACCESS (BFF ARCHITECTURE: SERVICE-ROLE ONLY)
-- ----------------------------------------------------------------------------
-- Direct client/authenticated access strictly revoked. All interaction is mediated
-- by the server-side Next.js BFF using service_role, projecting sanitized fields.
ALTER TABLE public.patient_import_jobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.patient_export_jobs ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.patient_import_jobs FROM public, anon, authenticated;
GRANT ALL ON public.patient_import_jobs TO service_role;

REVOKE ALL ON public.patient_export_jobs FROM public, anon, authenticated;
GRANT ALL ON public.patient_export_jobs TO service_role;
