-- ============================================================================
-- Healthiva — Migration 24 Permission Alignment Database Integration Tests
-- File: supabase/tests/migration_24_permission_alignment_tests.sql
--
-- Purpose:
--   Executable PostgreSQL assertions for all 20 permission-alignment scenarios
--   in Migration 24 (24_patient_import_export_permission_alignment.sql).
--   Runs inside BEGIN ... ROLLBACK with synthetic fixtures only.
--
-- Prerequisites:
--   - Migrations 01 through 24 applied in a disposable test database
--     (healthiva-db-testing) with 0 existing organizations/patients/jobs.
--   - Executed as postgres / supabase_admin (supports SET LOCAL ROLE).
-- ============================================================================

BEGIN;

-- ============================================================================
-- SECTION 0: EMPTY TEST DB PREFLIGHT & SECURITY DEFINER VERIFICATION
-- ============================================================================
DO $$
DECLARE
  v_org_count    BIGINT;
  v_pat_count    BIGINT;
  v_imp_count    BIGINT;
  v_exp_count    BIGINT;
  v_secdef       BOOLEAN;
  v_owner        NAME;
  v_config       TEXT[];
  v_sig          TEXT;
BEGIN
  -- 0a. Empty disposable testing database preflight check
  SELECT COUNT(*) INTO v_org_count FROM public.organizations;
  SELECT COUNT(*) INTO v_pat_count FROM public.patients;
  SELECT COUNT(*) INTO v_imp_count FROM public.patient_import_jobs;
  SELECT COUNT(*) INTO v_exp_count FROM public.patient_export_jobs;

  IF v_org_count <> 0 OR v_pat_count <> 0 OR v_imp_count <> 0 OR v_exp_count <> 0 THEN
    RAISE EXCEPTION 'PREFLIGHT FAILED: Refusing to run on non-empty database (orgs=%, patients=%, import_jobs=%, export_jobs=%)',
      v_org_count, v_pat_count, v_imp_count, v_exp_count;
  END IF;

  -- 0b. Verify exact signature, owner, SECURITY DEFINER, search_path & grants
  SELECT
    p.prosecdef,
    pg_get_userbyid(p.proowner),
    p.proconfig,
    pg_get_function_identity_arguments(p.oid)
  INTO v_secdef, v_owner, v_config, v_sig
  FROM pg_proc p
  JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = 'public' AND p.proname = 'fn_member_has_permission'
  LIMIT 1;

  IF v_sig IS DISTINCT FROM 'p_membership_id uuid, p_permission_code character varying' THEN
    RAISE EXCEPTION 'SECURITY CHECK FAILED: Unexpected fn_member_has_permission signature: %', v_sig;
  END IF;

  IF v_secdef IS NOT TRUE THEN
    RAISE EXCEPTION 'SECURITY CHECK FAILED: fn_member_has_permission must be SECURITY DEFINER';
  END IF;

  IF v_owner IS DISTINCT FROM 'postgres' THEN
    RAISE EXCEPTION 'SECURITY CHECK FAILED: fn_member_has_permission owner must be postgres (got %)', v_owner;
  END IF;

  IF v_config IS NULL OR NOT ('search_path=public, pg_temp' = ANY(v_config)) THEN
    RAISE EXCEPTION 'SECURITY CHECK FAILED: fn_member_has_permission must have search_path=public, pg_temp (got %)', v_config;
  END IF;

  IF has_function_privilege('anon', 'public.fn_member_has_permission(uuid, varchar)', 'EXECUTE') IS TRUE THEN
    RAISE EXCEPTION 'SECURITY CHECK FAILED: anon must not have EXECUTE on fn_member_has_permission';
  END IF;

  IF has_function_privilege('authenticated', 'public.fn_member_has_permission(uuid, varchar)', 'EXECUTE') IS TRUE THEN
    RAISE EXCEPTION 'SECURITY CHECK FAILED: authenticated must not have EXECUTE on fn_member_has_permission';
  END IF;

  IF has_function_privilege('service_role', 'public.fn_member_has_permission(uuid, varchar)', 'EXECUTE') IS NOT TRUE THEN
    RAISE EXCEPTION 'SECURITY CHECK FAILED: service_role must have EXECUTE on fn_member_has_permission';
  END IF;

  RAISE NOTICE '--- Section 0: Preflight & Migration 24 SECURITY DEFINER checks passed ---';
END $$;

-- ============================================================================
-- SECTION 1: 20+ PERMISSION ALIGNMENT, REGRESSION & ISOLATION SCENARIOS
-- ============================================================================
DO $$
DECLARE
  v_owner_role_id        CONSTANT UUID := '11111111-1111-1111-1111-111111111111'::uuid;
  v_doctor_role_id       UUID;
  v_receptionist_role_id UUID;
  v_perm_import_id       UUID;
  v_perm_export_id       UUID;
  v_perm_register_id     UUID;

  -- Synthetic Orgs & Clinics
  v_org_a                UUID := gen_random_uuid();
  v_org_b                UUID := gen_random_uuid();
  v_clinic_a1            UUID := gen_random_uuid();
  v_clinic_b1            UUID := gen_random_uuid();

  -- Custom Roles
  v_custom_role_a        UUID := gen_random_uuid();
  v_custom_role_b        UUID := gen_random_uuid();
  v_custom_owner_named   UUID := gen_random_uuid();

  -- Synthetic Users
  v_u_primary_owner      UUID := gen_random_uuid();
  v_u_canon_owner        UUID := gen_random_uuid();
  v_u_admin_no_perm      UUID := gen_random_uuid();
  v_u_admin_with_perm    UUID := gen_random_uuid();
  v_u_admin_org_role     UUID := gen_random_uuid();
  v_u_recep_a            UUID := gen_random_uuid();
  v_u_doctor_a           UUID := gen_random_uuid();
  v_u_custom_role_a      UUID := gen_random_uuid();
  v_u_custom_owner_a     UUID := gen_random_uuid();
  v_u_custom_mode_a      UUID := gen_random_uuid();
  v_u_multirole_a        UUID := gen_random_uuid();
  v_u_suspended_a        UUID := gen_random_uuid();
  v_u_org_b_owner        UUID := gen_random_uuid();
  v_u_org_b_recep        UUID := gen_random_uuid();
  v_u_org_b_xtenant      UUID := gen_random_uuid();

  -- Synthetic Memberships
  v_m_primary_owner      UUID := gen_random_uuid();
  v_m_canon_owner        UUID := gen_random_uuid();
  v_m_admin_no_perm      UUID := gen_random_uuid();
  v_m_admin_with_perm    UUID := gen_random_uuid();
  v_m_admin_org_role     UUID := gen_random_uuid();
  v_m_recep_a            UUID := gen_random_uuid();
  v_m_doctor_a           UUID := gen_random_uuid();
  v_m_custom_role_a      UUID := gen_random_uuid();
  v_m_custom_owner_a     UUID := gen_random_uuid();
  v_m_custom_mode_a      UUID := gen_random_uuid();
  v_m_multirole_a        UUID := gen_random_uuid();
  v_m_suspended_a        UUID := gen_random_uuid();
  v_m_org_b_owner        UUID := gen_random_uuid();
  v_m_org_b_recep        UUID := gen_random_uuid();
  v_m_org_b_xtenant      UUID := gen_random_uuid();

  -- Import Job for Scenario 20 (revocation during import processing)
  v_job_id               UUID := gen_random_uuid();
  v_row_id               UUID := gen_random_uuid();
  v_lease                JSONB;
  v_ticket               JSONB;
  v_batch_res            JSONB;
  v_caught               BOOLEAN;
  v_errmsg               TEXT;
  v_patient_count        INT;
  v_job_row              RECORD;
BEGIN
  SELECT id INTO v_doctor_role_id FROM public.roles WHERE name = 'Doctor' LIMIT 1;
  SELECT id INTO v_receptionist_role_id FROM public.roles WHERE name = 'Receptionist' LIMIT 1;
  SELECT id INTO v_perm_import_id FROM public.permissions WHERE code = 'patient.import';
  SELECT id INTO v_perm_export_id FROM public.permissions WHERE code = 'patient.export';
  SELECT id INTO v_perm_register_id FROM public.permissions WHERE code = 'patient.register';

  IF v_doctor_role_id IS NULL OR v_receptionist_role_id IS NULL
     OR v_perm_import_id IS NULL OR v_perm_export_id IS NULL OR v_perm_register_id IS NULL THEN
    RAISE EXCEPTION 'PRECONDITION FAILED: Seeded roles or permissions missing';
  END IF;

  -- Users & Profiles (with separate primary owner for Org B!)
  INSERT INTO auth.users (id, email)
  VALUES
    (v_u_primary_owner,   'm24_powner_' || left(v_u_primary_owner::text, 8) || '@healthiva.local'),
    (v_u_canon_owner,     'm24_cowner_' || left(v_u_canon_owner::text, 8) || '@healthiva.local'),
    (v_u_admin_no_perm,   'm24_adm0_' || left(v_u_admin_no_perm::text, 8) || '@healthiva.local'),
    (v_u_admin_with_perm, 'm24_adm1_' || left(v_u_admin_with_perm::text, 8) || '@healthiva.local'),
    (v_u_admin_org_role,  'm24_adm2_' || left(v_u_admin_org_role::text, 8) || '@healthiva.local'),
    (v_u_recep_a,         'm24_rec_' || left(v_u_recep_a::text, 8) || '@healthiva.local'),
    (v_u_doctor_a,        'm24_doc_' || left(v_u_doctor_a::text, 8) || '@healthiva.local'),
    (v_u_custom_role_a,   'm24_crole_' || left(v_u_custom_role_a::text, 8) || '@healthiva.local'),
    (v_u_custom_owner_a,  'm24_cown_' || left(v_u_custom_owner_a::text, 8) || '@healthiva.local'),
    (v_u_custom_mode_a,   'm24_cmode_' || left(v_u_custom_mode_a::text, 8) || '@healthiva.local'),
    (v_u_multirole_a,     'm24_multi_' || left(v_u_multirole_a::text, 8) || '@healthiva.local'),
    (v_u_suspended_a,     'm24_susp_' || left(v_u_suspended_a::text, 8) || '@healthiva.local'),
    (v_u_org_b_owner,     'm24_bown_' || left(v_u_org_b_owner::text, 8) || '@healthiva.local'),
    (v_u_org_b_recep,     'm24_orgb_' || left(v_u_org_b_recep::text, 8) || '@healthiva.local'),
    (v_u_org_b_xtenant,   'm24_bxten_' || left(v_u_org_b_xtenant::text, 8) || '@healthiva.local');

  INSERT INTO public.profiles (id, full_name, email)
  VALUES
    (v_u_primary_owner,   'M24 Primary Owner A', 'm24_powner@healthiva.local'),
    (v_u_canon_owner,     'M24 Canon Owner A',   'm24_cowner@healthiva.local'),
    (v_u_admin_no_perm,   'M24 Admin NoPerm',    'm24_adm0@healthiva.local'),
    (v_u_admin_with_perm, 'M24 Admin Custom',    'm24_adm1@healthiva.local'),
    (v_u_admin_org_role,  'M24 Admin OrgRole',   'm24_adm2@healthiva.local'),
    (v_u_recep_a,         'M24 Recep A',         'm24_rec@healthiva.local'),
    (v_u_doctor_a,        'M24 Doctor A',        'm24_doc@healthiva.local'),
    (v_u_custom_role_a,   'M24 CustomRole A',    'm24_crole@healthiva.local'),
    (v_u_custom_owner_a,  'M24 CustomOwner A',   'm24_cown@healthiva.local'),
    (v_u_custom_mode_a,   'M24 CustomMode A',    'm24_cmode@healthiva.local'),
    (v_u_multirole_a,     'M24 MultiRole A',     'm24_multi@healthiva.local'),
    (v_u_suspended_a,     'M24 Suspended A',     'm24_susp@healthiva.local'),
    (v_u_org_b_owner,     'M24 Primary Owner B', 'm24_bown@healthiva.local'),
    (v_u_org_b_recep,     'M24 Recep B',         'm24_orgb@healthiva.local'),
    (v_u_org_b_xtenant,   'M24 CrossTenant B',   'm24_bxten@healthiva.local');

  -- Organizations & Clinics
  INSERT INTO public.organizations (id, name, slug, primary_owner_user_id)
  VALUES
    (v_org_a, 'M24 Org A', 'm24-org-a-' || left(v_org_a::text, 8), v_u_primary_owner),
    (v_org_b, 'M24 Org B', 'm24-org-b-' || left(v_org_b::text, 8), v_u_org_b_owner);

  INSERT INTO public.clinics (id, organization_id, name, code, is_active)
  VALUES
    (v_clinic_a1, v_org_a, 'M24 Main A1', 'MAIN', TRUE),
    (v_clinic_b1, v_org_b, 'M24 Main B1', 'MAIN', TRUE);

  -- Custom Roles (Org A and Org B, including spoofed custom role named '  Owner  ')
  INSERT INTO public.roles (id, name, description, is_custom, can_prescribe, organization_id)
  VALUES
    (v_custom_role_a,      'Data Coordinator A', 'Custom role for Org A', TRUE, FALSE, v_org_a),
    (v_custom_role_b,      'Data Coordinator B', 'Custom role for Org B', TRUE, FALSE, v_org_b),
    (v_custom_owner_named, '  Owner  ',          'Spoofed Owner name',    TRUE, FALSE, v_org_a);

  -- Memberships
  INSERT INTO public.memberships (id, organization_id, user_id, status, is_primary_owner, org_authority, permission_mode, custom_permissions)
  VALUES
    (v_m_primary_owner,   v_org_a, v_u_primary_owner,   'active',    TRUE,  'primary_owner', 'template', NULL),
    (v_m_canon_owner,     v_org_a, v_u_canon_owner,     'active',    FALSE, 'none',          'template', NULL),
    (v_m_admin_no_perm,   v_org_a, v_u_admin_no_perm,   'active',    FALSE, 'administrator', 'template', NULL),
    (v_m_admin_with_perm, v_org_a, v_u_admin_with_perm, 'active',    FALSE, 'administrator', 'custom',   ARRAY['patient.import', 'patient.export']),
    (v_m_admin_org_role,  v_org_a, v_u_admin_org_role,  'active',    FALSE, 'administrator', 'template', NULL),
    (v_m_recep_a,         v_org_a, v_u_recep_a,         'active',    FALSE, 'none',          'template', NULL),
    (v_m_doctor_a,        v_org_a, v_u_doctor_a,        'active',    FALSE, 'none',          'template', NULL),
    (v_m_custom_role_a,   v_org_a, v_u_custom_role_a,   'active',    FALSE, 'none',          'template', NULL),
    (v_m_custom_owner_a,  v_org_a, v_u_custom_owner_a,  'active',    FALSE, 'none',          'template', NULL),
    (v_m_custom_mode_a,   v_org_a, v_u_custom_mode_a,   'active',    FALSE, 'none',          'custom',   ARRAY['patient.import', NULL]),
    (v_m_multirole_a,     v_org_a, v_u_multirole_a,     'active',    FALSE, 'none',          'template', NULL),
    (v_m_suspended_a,     v_org_a, v_u_suspended_a,     'suspended', FALSE, 'none',          'custom',   ARRAY['patient.import', 'patient.export']),
    (v_m_org_b_owner,     v_org_b, v_u_org_b_owner,     'active',    TRUE,  'primary_owner', 'template', NULL),
    (v_m_org_b_recep,     v_org_b, v_u_org_b_recep,     'active',    FALSE, 'none',          'template', NULL),
    (v_m_org_b_xtenant,   v_org_b, v_u_org_b_xtenant,   'active',    FALSE, 'none',          'template', NULL);

  -- Role Assignments
  INSERT INTO public.membership_roles (membership_id, role_id)
  VALUES
    (v_m_primary_owner,   v_doctor_role_id),       -- Primary owner even without Owner role row
    (v_m_canon_owner,     v_owner_role_id),        -- Canonical Owner role
    (v_m_admin_no_perm,   v_custom_role_b),        -- Admin with no Org A grants
    (v_m_admin_with_perm, v_doctor_role_id),       -- Admin in custom mode
    (v_m_admin_org_role,  v_custom_role_a),        -- Admin in template mode inheriting Org A role perms
    (v_m_recep_a,         v_receptionist_role_id),
    (v_m_doctor_a,        v_doctor_role_id),
    (v_m_custom_role_a,   v_custom_role_a),
    (v_m_custom_owner_a,  v_custom_owner_named),   -- Custom role named '  Owner  '
    (v_m_custom_mode_a,   v_receptionist_role_id),
    (v_m_multirole_a,     v_receptionist_role_id), -- Multiple roles: Receptionist + Doctor
    (v_m_multirole_a,     v_doctor_role_id),
    (v_m_suspended_a,     v_owner_role_id),
    (v_m_org_b_owner,     v_owner_role_id),
    (v_m_org_b_recep,     v_receptionist_role_id),
    (v_m_org_b_xtenant,   v_custom_role_a);        -- Org B member linked to Org A custom role (must be ignored!)

  -- Clinic Scopes
  INSERT INTO public.membership_clinic_scopes (membership_id, clinic_id)
  VALUES
    (v_m_recep_a,  v_clinic_a1),
    (v_m_doctor_a, v_clinic_a1);

  -- Org A role overrides in organization_role_permissions:
  --   Receptionist in Org A   -> patient.import ONLY (not patient.export)
  --   Doctor in Org A         -> patient.export ONLY (not patient.import)
  --   Custom Role A in Org A  -> patient.import + patient.register
  INSERT INTO public.organization_role_permissions (organization_id, role_id, permission_id)
  VALUES
    (v_org_a, v_receptionist_role_id, v_perm_import_id),
    (v_org_a, v_doctor_role_id,       v_perm_export_id),
    (v_org_a, v_custom_role_a,        v_perm_import_id),
    (v_org_a, v_custom_role_a,        v_perm_register_id);

  -- 1. Primary Owner default access
  IF public.fn_member_has_permission(v_m_primary_owner, 'patient.import') IS NOT TRUE
     OR public.fn_member_has_permission(v_m_primary_owner, 'patient.export') IS NOT TRUE THEN
    RAISE EXCEPTION 'TEST 1 FAILED: Primary Owner must have import & export by default';
  END IF;

  -- 2. Canonical Owner default access
  IF public.fn_member_has_permission(v_m_canon_owner, 'patient.import') IS NOT TRUE
     OR public.fn_member_has_permission(v_m_canon_owner, 'patient.export') IS NOT TRUE THEN
    RAISE EXCEPTION 'TEST 2 FAILED: Canonical Owner must have import & export by default';
  END IF;

  -- 3. Administrator without explicit permission:
  --    Must return FALSE for patient.import, patient.export, AND unrelated org.manage / visits.sign!
  IF public.fn_member_has_permission(v_m_admin_no_perm, 'patient.import') IS DISTINCT FROM FALSE
     OR public.fn_member_has_permission(v_m_admin_no_perm, 'patient.export') IS DISTINCT FROM FALSE
     OR public.fn_member_has_permission(v_m_admin_no_perm, 'org.manage') IS DISTINCT FROM FALSE
     OR public.fn_member_has_permission(v_m_admin_no_perm, 'visits.sign') IS DISTINCT FROM FALSE THEN
    RAISE EXCEPTION 'TEST 3 FAILED: Administrator without explicit grants must return FALSE for import, export, org.manage, and visits.sign';
  END IF;

  -- 3b. Custom role named '  Owner  ' must NOT receive automatic Owner privileges
  IF public.fn_member_has_permission(v_m_custom_owner_a, 'patient.import') IS DISTINCT FROM FALSE
     OR public.fn_member_has_permission(v_m_custom_owner_a, 'patient.export') IS DISTINCT FROM FALSE
     OR public.fn_member_has_permission(v_m_custom_owner_a, 'patient.register') IS DISTINCT FROM FALSE
     OR public.fn_member_has_permission(v_m_custom_owner_a, 'org.manage') IS DISTINCT FROM FALSE
     OR public.fn_member_has_permission(v_m_custom_owner_a, 'visits.sign') IS DISTINCT FROM FALSE THEN
    RAISE EXCEPTION 'TEST 3b FAILED: Custom role named Owner must not receive automatic privileged access';
  END IF;

  -- 4a. Administrator with explicit custom permission mode
  IF public.fn_member_has_permission(v_m_admin_with_perm, 'patient.import') IS NOT TRUE
     OR public.fn_member_has_permission(v_m_admin_with_perm, 'patient.export') IS NOT TRUE THEN
    RAISE EXCEPTION 'TEST 4a FAILED: Administrator with explicit custom import/export must return TRUE';
  END IF;

  -- 4b. Administrator inheriting explicit org-specific role permissions (import=TRUE, export=FALSE)
  IF public.fn_member_has_permission(v_m_admin_org_role, 'patient.import') IS NOT TRUE
     OR public.fn_member_has_permission(v_m_admin_org_role, 'patient.export') IS DISTINCT FROM FALSE THEN
    RAISE EXCEPTION 'TEST 4b FAILED: Administrator with org-specific role permission must inherit import=TRUE, export=FALSE';
  END IF;

  -- 5. Receptionist with org-specific import permission (and NOT export or visits.sign)
  IF public.fn_member_has_permission(v_m_recep_a, 'patient.import') IS NOT TRUE
     OR public.fn_member_has_permission(v_m_recep_a, 'patient.export') IS DISTINCT FROM FALSE
     OR public.fn_member_has_permission(v_m_recep_a, 'visits.sign') IS DISTINCT FROM FALSE THEN
    RAISE EXCEPTION 'TEST 5 & 11 FAILED: Receptionist in Org A must have import=TRUE, export=FALSE, visits.sign=FALSE';
  END IF;

  -- 6. Doctor with org-specific export permission (and NOT import)
  IF public.fn_member_has_permission(v_m_doctor_a, 'patient.export') IS NOT TRUE
     OR public.fn_member_has_permission(v_m_doctor_a, 'patient.import') IS DISTINCT FROM FALSE THEN
    RAISE EXCEPTION 'TEST 6 & 11 FAILED: Doctor in Org A must have export=TRUE and import=FALSE';
  END IF;

  -- 7. Custom organization role
  IF public.fn_member_has_permission(v_m_custom_role_a, 'patient.import') IS NOT TRUE
     OR public.fn_member_has_permission(v_m_custom_role_a, 'patient.export') IS DISTINCT FROM FALSE THEN
    RAISE EXCEPTION 'TEST 7 FAILED: Custom role in Org A must have import=TRUE, export=FALSE';
  END IF;

  -- 8 & 10. Template mode + Multiple assigned roles (Receptionist has import + Doctor has export => multi-role has BOTH!)
  IF public.fn_member_has_permission(v_m_multirole_a, 'patient.import') IS NOT TRUE
     OR public.fn_member_has_permission(v_m_multirole_a, 'patient.export') IS NOT TRUE THEN
    RAISE EXCEPTION 'TEST 8 & 10 FAILED: Multi-role template user must inherit union of Receptionist(import) + Doctor(export)';
  END IF;

  -- 9. Custom permission mode (with NULL element in array)
  IF public.fn_member_has_permission(v_m_custom_mode_a, 'patient.import') IS NOT TRUE
     OR public.fn_member_has_permission(v_m_custom_mode_a, 'patient.export') IS DISTINCT FROM FALSE THEN
    RAISE EXCEPTION 'TEST 9 FAILED: Custom permission mode must grant patient.import and deny patient.export';
  END IF;

  -- 14 & 15. Fallback when no org override exists + Cross-tenant isolation:
  -- Org B Receptionist (separate non-owner user) falls back to factory role_permissions
  -- (patient.register=TRUE, patient.import=FALSE, patient.export=FALSE)
  IF public.fn_member_has_permission(v_m_org_b_recep, 'patient.register') IS NOT TRUE
     OR public.fn_member_has_permission(v_m_org_b_recep, 'patient.import') IS DISTINCT FROM FALSE
     OR public.fn_member_has_permission(v_m_org_b_recep, 'patient.export') IS DISTINCT FROM FALSE THEN
    RAISE EXCEPTION 'TEST 14 & 15a FAILED: Org B Receptionist must fall back to factory defaults and remain isolated from Org A';
  END IF;

  -- 15b. Cross-tenant custom-role isolation: Org B member linked to Org A custom role must receive FALSE
  IF public.fn_member_has_permission(v_m_org_b_xtenant, 'patient.import') IS DISTINCT FROM FALSE
     OR public.fn_member_has_permission(v_m_org_b_xtenant, 'patient.register') IS DISTINCT FROM FALSE THEN
    RAISE EXCEPTION 'TEST 15b FAILED: Cross-tenant custom role from Org A must be denied in Org B';
  END IF;

  -- 12 & 13. Explicitly empty organization override (`[]`) & Revoked org-level permission:
  -- Remove Org A's organization_role_permissions for Receptionist and record `[]` in role_overrides.
  -- Must NOT fall back to factory role_permissions (patient.register must be FALSE!).
  DELETE FROM public.organization_role_permissions
  WHERE organization_id = v_org_a AND role_id = v_receptionist_role_id;

  INSERT INTO public.organization_settings (organization_id, workflow_json)
  VALUES (
    v_org_a,
    jsonb_build_object('role_overrides', jsonb_build_object(v_receptionist_role_id::text, '[]'::jsonb))
  )
  ON CONFLICT (organization_id) DO UPDATE
  SET workflow_json = COALESCE(public.organization_settings.workflow_json, '{}'::jsonb)
    || jsonb_build_object('role_overrides', jsonb_build_object(v_receptionist_role_id::text, '[]'::jsonb));

  IF public.fn_member_has_permission(v_m_recep_a, 'patient.import') IS DISTINCT FROM FALSE
     OR public.fn_member_has_permission(v_m_recep_a, 'patient.register') IS DISTINCT FROM FALSE THEN
    RAISE EXCEPTION 'TEST 12 & 13 FAILED: Empty org role_overrides [] must block factory fallback';
  END IF;

  -- 13b. Malformed role_overrides (non-array value & non-object root) must fail closed, NOT restore factory permissions
  UPDATE public.organization_settings
  SET workflow_json = jsonb_build_object('role_overrides', jsonb_build_object(v_receptionist_role_id::text, 'malformed-string'))
  WHERE organization_id = v_org_a;

  IF public.fn_member_has_permission(v_m_recep_a, 'patient.register') IS DISTINCT FROM FALSE THEN
    RAISE EXCEPTION 'TEST 13b FAILED: Malformed non-array role_override value must fail closed';
  END IF;

  UPDATE public.organization_settings
  SET workflow_json = jsonb_build_object('role_overrides', '["bad-root"]'::jsonb)
  WHERE organization_id = v_org_a;

  IF public.fn_member_has_permission(v_m_recep_a, 'patient.register') IS DISTINCT FROM FALSE THEN
    RAISE EXCEPTION 'TEST 13c FAILED: Malformed non-object role_overrides root must fail closed';
  END IF;

  -- 16. Suspended membership must be denied even if Owner role
  IF public.fn_member_has_permission(v_m_suspended_a, 'patient.import') IS DISTINCT FROM FALSE THEN
    RAISE EXCEPTION 'TEST 16 FAILED: Suspended membership must be denied';
  END IF;

  -- 17. NULL-safe authorization
  IF public.fn_member_has_permission(NULL, 'patient.import') IS DISTINCT FROM FALSE
     OR public.fn_member_has_permission(v_m_primary_owner, NULL) IS DISTINCT FROM FALSE
     OR public.fn_member_has_permission(v_m_primary_owner, '   ') IS DISTINCT FROM FALSE THEN
    RAISE EXCEPTION 'TEST 17 FAILED: NULL/empty arguments must fail closed to FALSE';
  END IF;

  -- 19. Authorized execution by service_role against existing synthetic membership
  SET LOCAL ROLE service_role;
  IF public.fn_member_has_permission(v_m_primary_owner, 'patient.import') IS NOT TRUE
     OR public.fn_member_has_permission(v_m_admin_no_perm, 'patient.import') IS DISTINCT FROM FALSE THEN
    RESET ROLE;
    RAISE EXCEPTION 'TEST 19 FAILED: service_role must be able to execute fn_member_has_permission on active memberships';
  END IF;
  RESET ROLE;

  -- 20. Permission revocation during import processing (exact Migration 22/23 tables & RPC signatures):
  DELETE FROM public.organization_settings WHERE organization_id = v_org_a;
  INSERT INTO public.organization_role_permissions (organization_id, role_id, permission_id)
  VALUES (v_org_a, v_receptionist_role_id, v_perm_import_id);

  IF public.fn_member_has_permission(v_m_recep_a, 'patient.import') IS NOT TRUE THEN
    RAISE EXCEPTION 'TEST 20 PRECONDITION FAILED: Receptionist A must have patient.import before revocation';
  END IF;

  INSERT INTO public.patient_import_jobs (
    id, organization_id, clinic_id, created_by, file_name, file_size_bytes, mime_type, status, total_rows
  ) VALUES (
    v_job_id,
    v_org_a,
    v_clinic_a1,
    v_u_recep_a,
    'm24_test.xlsx',
    1024,
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'validating',
    1
  );

  INSERT INTO public.patient_import_job_rows (
    id, job_id, organization_id, row_number, client_row_id, validation_status, status
  ) VALUES (
    v_row_id, v_job_id, v_org_a, 2, 'm24-r1', 'valid', 'pending'
  );

  INSERT INTO public.patient_import_raw_payloads (
    job_id, job_row_id, organization_id, client_row_id, raw_data_json
  ) VALUES (
    v_job_id, v_row_id, v_org_a, 'm24-r1', '{"full_name":"Test Revoke"}'::jsonb
  );

  INSERT INTO public.patient_import_staging_rows (
    job_row_id, job_id, organization_id, client_row_id, validated_data_json, is_locked, locked_at
  ) VALUES (
    v_row_id, v_job_id, v_org_a, 'm24-r1',
    jsonb_build_object('full_name', 'Test Revoke', 'mobile', '+919876543210'),
    TRUE, now()
  );

  PERFORM public.fn_complete_patient_import_validation(v_job_id, v_org_a, v_u_recep_a);

  v_lease := public.fn_acquire_patient_import_lease(
    v_job_id,
    v_org_a,
    v_clinic_a1,
    'm24-worker-1',
    60
  );

  v_ticket := public.fn_issue_patient_import_worker_ticket(
    v_job_id,
    v_org_a,
    v_clinic_a1,
    v_u_recep_a,
    'm24-worker-1',
    (v_lease->>'lease_token')::uuid,
    (v_lease->>'fencing_version')::bigint,
    30
  );

  -- Revoke Receptionist patient.import mid-flight!
  DELETE FROM public.organization_role_permissions
  WHERE organization_id = v_org_a AND role_id = v_receptionist_role_id AND permission_id = v_perm_import_id;

  IF public.fn_member_has_permission(v_m_recep_a, 'patient.import') IS DISTINCT FROM FALSE THEN
    RAISE EXCEPTION 'TEST 20 FAILED: Receptionist A must no longer have patient.import after revocation';
  END IF;

  v_caught := FALSE;
  BEGIN
    v_batch_res := public.fn_process_patient_import_batch(
      v_job_id,
      v_org_a,
      v_clinic_a1,
      v_u_recep_a,
      'm24-worker-1',
      (v_lease->>'lease_token')::uuid,
      (v_lease->>'fencing_version')::bigint,
      (v_ticket->>'ticket_id')::uuid,
      10
    );
  EXCEPTION WHEN OTHERS THEN
    v_caught := TRUE;
    v_errmsg := SQLERRM;
  END;

  IF NOT v_caught OR v_errmsg NOT ILIKE '%patient.import%' THEN
    RAISE EXCEPTION 'TEST 20 FAILED: Expected patient.import revocation rejection during batch processing, got caught=%, msg=%', v_caught, v_errmsg;
  END IF;

  SELECT COUNT(*) INTO v_patient_count FROM public.patients WHERE organization_id = v_org_a;
  IF v_patient_count <> 0 THEN
    RAISE EXCEPTION 'TEST 20 FAILED: No patient should be created after permission revocation (found %)', v_patient_count;
  END IF;

  SELECT processed_rows, successful_rows, failed_rows, skipped_rows
  INTO v_job_row
  FROM public.patient_import_jobs
  WHERE id = v_job_id;

  IF v_job_row.processed_rows <> 0 OR v_job_row.successful_rows <> 0
     OR v_job_row.failed_rows <> 0 OR v_job_row.skipped_rows <> 0 THEN
    RAISE EXCEPTION 'TEST 20 FAILED: Job counters must remain 0 after aborted batch (got %)', v_job_row;
  END IF;

  RAISE NOTICE '--- Section 1: Tests 1-17, 19 & 20 passed ---';
END $$;

-- ============================================================================
-- SECTION 2: TEST 18 — UNAUTHORIZED ROLE EXECUTION (anon / authenticated)
-- ============================================================================
DO $$
DECLARE
  v_caught BOOLEAN;
BEGIN
  -- 18a. Unauthorized execution by anon
  v_caught := FALSE;
  BEGIN
    SET LOCAL ROLE anon;
    PERFORM public.fn_member_has_permission(gen_random_uuid(), 'patient.import');
  EXCEPTION WHEN insufficient_privilege THEN
    v_caught := TRUE;
  END;
  RESET ROLE;
  IF NOT v_caught THEN
    RAISE EXCEPTION 'TEST 18a FAILED: anon must be denied EXECUTE on fn_member_has_permission';
  END IF;

  -- 18b. Unauthorized execution by authenticated
  v_caught := FALSE;
  BEGIN
    SET LOCAL ROLE authenticated;
    PERFORM public.fn_member_has_permission(gen_random_uuid(), 'patient.import');
  EXCEPTION WHEN insufficient_privilege THEN
    v_caught := TRUE;
  END;
  RESET ROLE;
  IF NOT v_caught THEN
    RAISE EXCEPTION 'TEST 18b FAILED: authenticated must be denied EXECUTE on fn_member_has_permission';
  END IF;

  RAISE NOTICE '--- Section 2: Test 18 (anon & authenticated denial) passed ---';
END $$;

ROLLBACK;
