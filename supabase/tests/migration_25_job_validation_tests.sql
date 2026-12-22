-- ============================================================================
-- Healthiva — Migration 25 Job Validation Trigger Database Integration Tests
-- File: supabase/tests/migration_25_job_validation_tests.sql
--
-- Purpose:
--   Rollback-only PostgreSQL regression tests for Migration 25
--   (25_secure_patient_job_validation.sql), verifying real inserts into
--   public.patient_import_jobs and public.patient_export_jobs under
--   SET LOCAL ROLE service_role.
--
-- Prerequisites:
--   - Migrations 01 through 25 applied in disposable `healthiva-db-testing`.
--   - Database has 0 existing organizations, patients, or import/export jobs.
--   - Executed as postgres / supabase_admin.
-- ============================================================================

BEGIN;

-- ============================================================================
-- SECTION 0: EMPTY DB PREFLIGHT & TRIGGER SECURITY CONFIGURATION CHECKS
-- ============================================================================
DO $$
DECLARE
  v_org_count      BIGINT;
  v_pat_count      BIGINT;
  v_imp_count      BIGINT;
  v_exp_count      BIGINT;
  v_secdef         BOOLEAN;
  v_owner          NAME;
  v_config         TEXT[];
  v_trigger_tables TEXT[];
BEGIN
  SELECT COUNT(*) INTO v_org_count FROM public.organizations;
  SELECT COUNT(*) INTO v_pat_count FROM public.patients;
  SELECT COUNT(*) INTO v_imp_count FROM public.patient_import_jobs;
  SELECT COUNT(*) INTO v_exp_count FROM public.patient_export_jobs;

  IF v_org_count <> 0 OR v_pat_count <> 0 OR v_imp_count <> 0 OR v_exp_count <> 0 THEN
    RAISE EXCEPTION 'PREFLIGHT FAILED: Refusing to run on non-empty database (orgs=%, patients=%, import=%, export=%)',
      v_org_count, v_pat_count, v_imp_count, v_exp_count;
  END IF;

  SELECT p.prosecdef, pg_get_userbyid(p.proowner), p.proconfig
  INTO v_secdef, v_owner, v_config
  FROM pg_proc p
  JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = 'public' AND p.proname = 'fn_validate_job_creator_and_clinic'
  LIMIT 1;

  IF v_secdef IS NOT TRUE THEN
    RAISE EXCEPTION 'SECURITY CHECK FAILED: fn_validate_job_creator_and_clinic must be SECURITY DEFINER';
  END IF;

  IF v_owner IS DISTINCT FROM 'postgres' THEN
    RAISE EXCEPTION 'SECURITY CHECK FAILED: fn_validate_job_creator_and_clinic owner must be postgres (got %)', v_owner;
  END IF;

  IF v_config IS NULL OR NOT ('search_path=pg_catalog, pg_temp' = ANY(v_config)) THEN
    RAISE EXCEPTION 'SECURITY CHECK FAILED: fn_validate_job_creator_and_clinic must have search_path=pg_catalog, pg_temp (got %)', v_config;
  END IF;

  IF has_function_privilege('anon', 'public.fn_validate_job_creator_and_clinic()', 'EXECUTE') IS TRUE THEN
    RAISE EXCEPTION 'SECURITY CHECK FAILED: anon must not have EXECUTE on fn_validate_job_creator_and_clinic';
  END IF;

  IF has_function_privilege('authenticated', 'public.fn_validate_job_creator_and_clinic()', 'EXECUTE') IS TRUE THEN
    RAISE EXCEPTION 'SECURITY CHECK FAILED: authenticated must not have EXECUTE on fn_validate_job_creator_and_clinic';
  END IF;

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
    RAISE EXCEPTION 'SECURITY CHECK FAILED: Unexpected trigger attachment %', v_trigger_tables;
  END IF;

  RAISE NOTICE '--- Section 0: Migration 25 preflight & trigger security checks passed ---';
END $$;

-- ============================================================================
-- SECTION 1: JOB VALIDATION TESTS UNDER SET LOCAL ROLE service_role
-- ============================================================================
DO $$
DECLARE
  v_owner_role_id        CONSTANT UUID := '11111111-1111-1111-1111-111111111111'::uuid;
  v_doctor_role_id       UUID;
  v_receptionist_role_id UUID;
  v_perm_import_id       UUID;
  v_perm_export_id       UUID;

  v_org_a                UUID := gen_random_uuid();
  v_org_b                UUID := gen_random_uuid();
  v_clinic_a1            UUID := gen_random_uuid();
  v_clinic_a2            UUID := gen_random_uuid();
  v_clinic_a_inactive    UUID := gen_random_uuid();
  v_clinic_b1            UUID := gen_random_uuid();

  v_u_owner_a            UUID := gen_random_uuid();
  v_u_admin_noperm       UUID := gen_random_uuid();
  v_u_recep_auth         UUID := gen_random_uuid();
  v_u_recep_noperm       UUID := gen_random_uuid();
  v_u_suspended          UUID := gen_random_uuid();
  v_u_owner_b            UUID := gen_random_uuid();

  v_m_owner_a            UUID := gen_random_uuid();
  v_m_admin_noperm       UUID := gen_random_uuid();
  v_m_recep_auth         UUID := gen_random_uuid();
  v_m_recep_noperm       UUID := gen_random_uuid();
  v_m_suspended          UUID := gen_random_uuid();
  v_m_owner_b            UUID := gen_random_uuid();

  v_caught               BOOLEAN;
  v_errmsg               TEXT;
BEGIN
  SELECT id INTO v_doctor_role_id FROM public.roles WHERE name = 'Doctor' LIMIT 1;
  SELECT id INTO v_receptionist_role_id FROM public.roles WHERE name = 'Receptionist' LIMIT 1;
  SELECT id INTO v_perm_import_id FROM public.permissions WHERE code = 'patient.import';
  SELECT id INTO v_perm_export_id FROM public.permissions WHERE code = 'patient.export';

  INSERT INTO auth.users (id, email)
  VALUES
    (v_u_owner_a,      'm25_owna_' || left(v_u_owner_a::text, 8) || '@healthiva.local'),
    (v_u_admin_noperm, 'm25_adm0_' || left(v_u_admin_noperm::text, 8) || '@healthiva.local'),
    (v_u_recep_auth,   'm25_reca_' || left(v_u_recep_auth::text, 8) || '@healthiva.local'),
    (v_u_recep_noperm, 'm25_rec0_' || left(v_u_recep_noperm::text, 8) || '@healthiva.local'),
    (v_u_suspended,    'm25_susp_' || left(v_u_suspended::text, 8) || '@healthiva.local'),
    (v_u_owner_b,      'm25_ownb_' || left(v_u_owner_b::text, 8) || '@healthiva.local');

  INSERT INTO public.profiles (id, full_name, email)
  VALUES
    (v_u_owner_a,      'M25 Owner A',       'm25_owna@healthiva.local'),
    (v_u_admin_noperm, 'M25 Admin NoPerm',  'm25_adm0@healthiva.local'),
    (v_u_recep_auth,   'M25 Recep Auth',    'm25_reca@healthiva.local'),
    (v_u_recep_noperm, 'M25 Recep NoPerm',  'm25_rec0@healthiva.local'),
    (v_u_suspended,    'M25 Suspended',     'm25_susp@healthiva.local'),
    (v_u_owner_b,      'M25 Owner B',       'm25_ownb@healthiva.local');

  INSERT INTO public.organizations (id, name, slug, primary_owner_user_id)
  VALUES
    (v_org_a, 'M25 Org A', 'm25-org-a-' || left(v_org_a::text, 8), v_u_owner_a),
    (v_org_b, 'M25 Org B', 'm25-org-b-' || left(v_org_b::text, 8), v_u_owner_b);

  INSERT INTO public.clinics (id, organization_id, name, code, is_active)
  VALUES
    (v_clinic_a1,         v_org_a, 'M25 Main A1',     'MAIN', TRUE),
    (v_clinic_a2,         v_org_a, 'M25 Branch A2',   'BR2',  TRUE),
    (v_clinic_a_inactive, v_org_a, 'M25 Inactive A3', 'BR3',  FALSE),
    (v_clinic_b1,         v_org_b, 'M25 Main B1',     'MAIN', TRUE);

  INSERT INTO public.memberships (id, organization_id, user_id, status, is_primary_owner, org_authority, permission_mode, custom_permissions)
  VALUES
    (v_m_owner_a,      v_org_a, v_u_owner_a,      'active',    TRUE,  'primary_owner', 'template', NULL),
    (v_m_admin_noperm, v_org_a, v_u_admin_noperm, 'active',    FALSE, 'administrator', 'template', NULL),
    (v_m_recep_auth,   v_org_a, v_u_recep_auth,   'active',    FALSE, 'none',          'custom',   ARRAY['patient.import', 'patient.export']),
    (v_m_recep_noperm, v_org_a, v_u_recep_noperm, 'active',    FALSE, 'none',          'template', NULL),
    (v_m_suspended,    v_org_a, v_u_suspended,    'suspended', FALSE, 'none',          'custom',   ARRAY['patient.import', 'patient.export']),
    (v_m_owner_b,      v_org_b, v_u_owner_b,      'active',    TRUE,  'primary_owner', 'template', NULL);

  INSERT INTO public.membership_roles (membership_id, role_id)
  VALUES
    (v_m_owner_a,      v_owner_role_id),
    (v_m_admin_noperm, v_doctor_role_id),
    (v_m_recep_auth,   v_receptionist_role_id),
    (v_m_recep_noperm, v_receptionist_role_id),
    (v_m_suspended,    v_owner_role_id),
    (v_m_owner_b,      v_owner_role_id);

  -- Authorized receptionist has scope ONLY for v_clinic_a1 (NOT v_clinic_a2)
  INSERT INTO public.membership_clinic_scopes (membership_id, clinic_id)
  VALUES (v_m_recep_auth, v_clinic_a1);

  -- Switch to real BFF role: service_role
  SET LOCAL ROLE service_role;

  -- 1. Authorized import job creation succeeds (staff with patient.import + clinic scope)
  INSERT INTO public.patient_import_jobs (
    organization_id, clinic_id, created_by, file_name, file_size_bytes, mime_type
  ) VALUES (
    v_org_a, v_clinic_a1, v_u_recep_auth, 'm25_ok.xlsx', 1024,
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
  );

  -- 2. Authorized export job creation succeeds (scoped staff & org-wide owner)
  INSERT INTO public.patient_export_jobs (
    organization_id, clinic_id, created_by, filters_json
  ) VALUES (
    v_org_a, v_clinic_a1, v_u_recep_auth, '{}'::jsonb
  );
  INSERT INTO public.patient_export_jobs (
    organization_id, clinic_id, created_by, filters_json
  ) VALUES (
    v_org_a, NULL, v_u_owner_a, '{}'::jsonb
  );

  -- 3. Unauthorized administrator is rejected
  v_caught := FALSE;
  BEGIN
    INSERT INTO public.patient_import_jobs (
      organization_id, clinic_id, created_by, file_name, file_size_bytes, mime_type
    ) VALUES (
      v_org_a, v_clinic_a1, v_u_admin_noperm, 'adm.xlsx', 1024,
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    );
  EXCEPTION WHEN OTHERS THEN
    v_caught := TRUE; v_errmsg := SQLERRM;
  END;
  IF NOT v_caught OR v_errmsg NOT ILIKE '%lacks required permission patient.import%' THEN
    RAISE EXCEPTION 'TEST 3 FAILED: Expected permission rejection for admin, got caught=%, msg=%', v_caught, v_errmsg;
  END IF;

  -- 4a. Unauthorized receptionist is rejected on export
  v_caught := FALSE;
  BEGIN
    INSERT INTO public.patient_export_jobs (
      organization_id, clinic_id, created_by, filters_json
    ) VALUES (v_org_a, v_clinic_a1, v_u_recep_noperm, '{}'::jsonb);
  EXCEPTION WHEN OTHERS THEN
    v_caught := TRUE; v_errmsg := SQLERRM;
  END;
  IF NOT v_caught OR v_errmsg NOT ILIKE '%lacks required permission patient.export%' THEN
    RAISE EXCEPTION 'TEST 4a FAILED: Expected export permission rejection for receptionist, got caught=%, msg=%', v_caught, v_errmsg;
  END IF;

  -- 4b. Unauthorized receptionist is rejected on import
  v_caught := FALSE;
  BEGIN
    INSERT INTO public.patient_import_jobs (
      organization_id, clinic_id, created_by, file_name, file_size_bytes, mime_type
    ) VALUES (
      v_org_a, v_clinic_a1, v_u_recep_noperm, 'unauth_recep.xlsx', 1024,
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    );
  EXCEPTION WHEN OTHERS THEN
    v_caught := TRUE; v_errmsg := SQLERRM;
  END;
  IF NOT v_caught OR v_errmsg NOT ILIKE '%lacks required permission patient.import%' THEN
    RAISE EXCEPTION 'TEST 4b FAILED: Expected import permission rejection for receptionist, got caught=%, msg=%', v_caught, v_errmsg;
  END IF;

  -- 5. Cross-organization clinic is rejected
  v_caught := FALSE;
  BEGIN
    INSERT INTO public.patient_import_jobs (
      organization_id, clinic_id, created_by, file_name, file_size_bytes, mime_type
    ) VALUES (
      v_org_a, v_clinic_b1, v_u_owner_a, 'xtenant.xlsx', 1024,
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    );
  EXCEPTION WHEN OTHERS THEN
    v_caught := TRUE; v_errmsg := SQLERRM;
  END;
  IF NOT v_caught OR v_errmsg NOT ILIKE '%does not belong to organization%' THEN
    RAISE EXCEPTION 'TEST 5 FAILED: Expected cross-org clinic rejection, got caught=%, msg=%', v_caught, v_errmsg;
  END IF;

  -- 6. Unauthorized branch is rejected (v_clinic_a2 is not in v_m_recep_auth scopes)
  v_caught := FALSE;
  BEGIN
    INSERT INTO public.patient_import_jobs (
      organization_id, clinic_id, created_by, file_name, file_size_bytes, mime_type
    ) VALUES (
      v_org_a, v_clinic_a2, v_u_recep_auth, 'branch.xlsx', 1024,
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    );
  EXCEPTION WHEN OTHERS THEN
    v_caught := TRUE; v_errmsg := SQLERRM;
  END;
  IF NOT v_caught OR v_errmsg NOT ILIKE '%not authorized for branch%' THEN
    RAISE EXCEPTION 'TEST 6 FAILED: Expected branch scope rejection, got caught=%, msg=%', v_caught, v_errmsg;
  END IF;

  -- 7. Inactive/suspended membership is rejected
  v_caught := FALSE;
  BEGIN
    INSERT INTO public.patient_import_jobs (
      organization_id, clinic_id, created_by, file_name, file_size_bytes, mime_type
    ) VALUES (
      v_org_a, v_clinic_a1, v_u_suspended, 'susp.xlsx', 1024,
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    );
  EXCEPTION WHEN OTHERS THEN
    v_caught := TRUE; v_errmsg := SQLERRM;
  END;
  IF NOT v_caught OR v_errmsg NOT ILIKE '%does not have an active membership%' THEN
    RAISE EXCEPTION 'TEST 7 FAILED: Expected inactive membership rejection, got caught=%, msg=%', v_caught, v_errmsg;
  END IF;

  -- 8. Inactive clinic is rejected
  v_caught := FALSE;
  BEGIN
    INSERT INTO public.patient_import_jobs (
      organization_id, clinic_id, created_by, file_name, file_size_bytes, mime_type
    ) VALUES (
      v_org_a, v_clinic_a_inactive, v_u_owner_a, 'inact.xlsx', 1024,
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    );
  EXCEPTION WHEN OTHERS THEN
    v_caught := TRUE; v_errmsg := SQLERRM;
  END;
  IF NOT v_caught OR v_errmsg NOT ILIKE '%is inactive%' THEN
    RAISE EXCEPTION 'TEST 8 FAILED: Expected inactive clinic rejection, got caught=%, msg=%', v_caught, v_errmsg;
  END IF;

  -- 9. Missing import clinic (NULL) is rejected
  v_caught := FALSE;
  BEGIN
    INSERT INTO public.patient_import_jobs (
      organization_id, clinic_id, created_by, file_name, file_size_bytes, mime_type
    ) VALUES (
      v_org_a, NULL, v_u_owner_a, 'nullclinic.xlsx', 1024,
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    );
  EXCEPTION WHEN OTHERS THEN
    v_caught := TRUE; v_errmsg := SQLERRM;
  END;
  IF NOT v_caught OR v_errmsg NOT ILIKE '%non-null clinic_id%' THEN
    RAISE EXCEPTION 'TEST 9 FAILED: Expected non-null clinic_id rejection for import, got caught=%, msg=%', v_caught, v_errmsg;
  END IF;

  -- 10. Organization-wide export requires organization authority (rejected for non-authority staff)
  v_caught := FALSE;
  BEGIN
    INSERT INTO public.patient_export_jobs (
      organization_id, clinic_id, created_by, filters_json
    ) VALUES (v_org_a, NULL, v_u_recep_auth, '{}'::jsonb);
  EXCEPTION WHEN OTHERS THEN
    v_caught := TRUE; v_errmsg := SQLERRM;
  END;
  IF NOT v_caught OR v_errmsg NOT ILIKE '%requires organization-wide authority%' THEN
    RAISE EXCEPTION 'TEST 10 FAILED: Expected org-authority rejection for NULL-clinic export, got caught=%, msg=%', v_caught, v_errmsg;
  END IF;

  RESET ROLE;

  -- 11. Direct authenticated and anonymous job writes remain prohibited
  v_caught := FALSE;
  BEGIN
    SET LOCAL ROLE authenticated;
    INSERT INTO public.patient_import_jobs (
      organization_id, clinic_id, created_by, file_name, file_size_bytes, mime_type
    ) VALUES (
      v_org_a, v_clinic_a1, v_u_owner_a, 'auth_denied.xlsx', 1024,
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    );
  EXCEPTION WHEN insufficient_privilege THEN
    v_caught := TRUE;
  END;
  RESET ROLE;
  IF NOT v_caught THEN
    RAISE EXCEPTION 'TEST 11a FAILED: authenticated must be denied INSERT on patient_import_jobs';
  END IF;

  v_caught := FALSE;
  BEGIN
    SET LOCAL ROLE anon;
    INSERT INTO public.patient_export_jobs (
      organization_id, clinic_id, created_by, filters_json
    ) VALUES (v_org_a, v_clinic_a1, v_u_owner_a, '{}'::jsonb);
  EXCEPTION WHEN insufficient_privilege THEN
    v_caught := TRUE;
  END;
  RESET ROLE;
  IF NOT v_caught THEN
    RAISE EXCEPTION 'TEST 11b FAILED: anon must be denied INSERT on patient_export_jobs';
  END IF;

  RAISE NOTICE '--- Section 1: All 11 service_role & privilege tests passed ---';
END $$;

ROLLBACK;
