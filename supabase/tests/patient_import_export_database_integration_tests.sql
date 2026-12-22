-- ============================================================================
-- Healthiva — Patient Import & Export Database Integration Test Suite
-- File: patient_import_export_database_integration_tests.sql
--
-- Purpose:
--   Executable PostgreSQL verification suite for Migrations 22 and 23 against
--   a clean Healthiva schema (Migrations 01 through 21 applied).
--   Uses transaction-scoped fixtures (BEGIN ... ROLLBACK) so no test data
--   persists after execution.
--
-- Prerequisites:
--   - Migrations 01 through 21 applied.
--   - Migration 22 (migration_22_patient_import_export_foundation.sql) applied.
--   - Migration 23 (migration_23_secure_patient_import_processing.sql) applied.
--   - Executed as a privileged role (postgres / supabase_admin) in a disposable
--     test database (supports SET LOCAL ROLE service_role / authenticated / anon).
-- ============================================================================

BEGIN;

-- ============================================================================
-- SECTION 0: VERIFY SECURITY DEFINER OWNERSHIP, SEARCH_PATH & GRANTS
-- ============================================================================
DO $$
DECLARE
  v_fn_name TEXT;
  v_secdef  BOOLEAN;
  v_config  TEXT[];
  v_funcs   TEXT[] := ARRAY[
    'fn_member_has_org_authority',
    'fn_member_has_permission',
    'fn_complete_patient_import_validation',
    'fn_acquire_patient_import_lease',
    'fn_issue_patient_import_worker_ticket',
    'fn_renew_patient_import_lease',
    'fn_release_patient_import_lease',
    'fn_cancel_patient_import_job',
    'fn_process_patient_import_batch',
    'fn_prune_patient_import_retention'
  ];
BEGIN
  FOREACH v_fn_name IN ARRAY v_funcs LOOP
    SELECT p.prosecdef, p.proconfig
    INTO v_secdef, v_config
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public' AND p.proname = v_fn_name
    LIMIT 1;

    IF v_secdef IS NOT TRUE THEN
      RAISE EXCEPTION 'SECURITY CHECK FAILED: % must be SECURITY DEFINER', v_fn_name;
    END IF;

    IF v_config IS NULL OR NOT ('search_path=public, pg_temp' = ANY(v_config)) THEN
      RAISE EXCEPTION 'SECURITY CHECK FAILED: % must have fixed search_path=public, pg_temp (got %)', v_fn_name, v_config;
    END IF;
  END LOOP;
  RAISE NOTICE '--- Section 0: SECURITY DEFINER & search_path checks passed ---';
END $$;

-- ============================================================================
-- SECTION 1: FIXTURES, PERMISSIONS, ROLES, STATE MACHINE & 101-PATIENT TEST
-- ============================================================================
DO $$
DECLARE
  -- Canonical Role IDs (Migration 05)
  v_owner_role_id        CONSTANT UUID := '11111111-1111-1111-1111-111111111111'::uuid;
  v_doctor_role_id       UUID;
  v_receptionist_role_id UUID;

  -- Synthetic Test Tenant A & Tenant B IDs
  v_org_a                UUID := gen_random_uuid();
  v_org_b                UUID := gen_random_uuid();
  v_clinic_a1            UUID := gen_random_uuid();
  v_clinic_a2            UUID := gen_random_uuid();
  v_clinic_b1            UUID := gen_random_uuid();

  -- Synthetic Users
  v_owner_user           UUID := gen_random_uuid();
  v_admin_no_perm_user   UUID := gen_random_uuid();
  v_admin_with_perm_user UUID := gen_random_uuid();
  v_staff_custom_user    UUID := gen_random_uuid();
  v_staff_multirole_user UUID := gen_random_uuid();
  v_org_b_owner_user     UUID := gen_random_uuid();

  -- Membership IDs
  v_mem_owner            UUID := gen_random_uuid();
  v_mem_admin_no_perm    UUID := gen_random_uuid();
  v_mem_admin_with_perm  UUID := gen_random_uuid();
  v_mem_staff_custom     UUID := gen_random_uuid();
  v_mem_staff_multirole  UUID := gen_random_uuid();
  v_mem_org_b_owner      UUID := gen_random_uuid();

  -- Pre-existing Patient & Appointment (Clinical History Preservation)
  v_existing_patient_id  UUID := gen_random_uuid();
  v_existing_appt_id     UUID := gen_random_uuid();

  -- Job & Row IDs
  v_job_id               UUID;
  v_job_101_id           UUID;
  v_row_1                UUID := gen_random_uuid();
  v_row_2                UUID := gen_random_uuid();
  v_row_3                UUID := gen_random_uuid();
  v_row_4                UUID := gen_random_uuid();
  v_temp_row_id          UUID;

  -- Lease / Ticket / Result Variables
  v_res                  JSONB;
  v_lease                JSONB;
  v_lease_2              JSONB;
  v_ticket               JSONB;
  v_ticket_2             JSONB;
  v_distinct_codes       INT;
  v_sub_count            INT;
  v_perm_import_id       UUID;
  v_perm_export_id       UUID;
  v_i                    INT;

  -- Error Diagnostic Variables
  v_sqlstate             TEXT;
  v_errmsg               TEXT;
  v_caught               BOOLEAN;
BEGIN
  -- --------------------------------------------------------------------------
  -- 0. VERIFIED FIXTURE SETUP (Aligned with Migrations 01-21)
  -- --------------------------------------------------------------------------
  SELECT id INTO v_doctor_role_id FROM public.roles WHERE name = 'Doctor' LIMIT 1;
  SELECT id INTO v_receptionist_role_id FROM public.roles WHERE name = 'Receptionist' LIMIT 1;

  IF v_doctor_role_id IS NULL OR v_receptionist_role_id IS NULL THEN
    RAISE EXCEPTION 'PRECONDITION FAILED: Seeded Doctor or Receptionist role not found';
  END IF;

  INSERT INTO auth.users (id, email)
  VALUES
    (v_owner_user,           'owner_test_' || left(v_owner_user::text, 8) || '@healthiva.local'),
    (v_admin_no_perm_user,   'admin_noperm_' || left(v_admin_no_perm_user::text, 8) || '@healthiva.local'),
    (v_admin_with_perm_user, 'admin_perm_' || left(v_admin_with_perm_user::text, 8) || '@healthiva.local'),
    (v_staff_custom_user,    'staff_custom_' || left(v_staff_custom_user::text, 8) || '@healthiva.local'),
    (v_staff_multirole_user, 'staff_multi_' || left(v_staff_multirole_user::text, 8) || '@healthiva.local'),
    (v_org_b_owner_user,     'owner_b_' || left(v_org_b_owner_user::text, 8) || '@healthiva.local');

  INSERT INTO public.profiles (id, full_name, email)
  VALUES
    (v_owner_user,           'Test Owner A',     'owner_test@healthiva.local'),
    (v_admin_no_perm_user,   'Admin No Perm',    'admin_noperm@healthiva.local'),
    (v_admin_with_perm_user, 'Admin With Perm',  'admin_perm@healthiva.local'),
    (v_staff_custom_user,    'Staff Custom',     'staff_custom@healthiva.local'),
    (v_staff_multirole_user, 'Staff MultiRole',  'staff_multi@healthiva.local'),
    (v_org_b_owner_user,     'Test Owner B',     'owner_b@healthiva.local');

  INSERT INTO public.organizations (id, name, slug, primary_owner_user_id)
  VALUES
    (v_org_a, 'Test Clinic Org A', 'test-clinic-org-a-' || left(v_org_a::text, 8), v_owner_user),
    (v_org_b, 'Test Clinic Org B', 'test-clinic-org-b-' || left(v_org_b::text, 8), v_org_b_owner_user);

  SELECT COUNT(*) INTO v_sub_count
  FROM public.subscriptions
  WHERE organization_id IN (v_org_a, v_org_b) AND plan_code = 'trial_pro';
  IF v_sub_count IS DISTINCT FROM 2 THEN
    RAISE EXCEPTION 'FIXTURE CHECK FAILED: Expected 2 auto-provisioned subscriptions, found %', v_sub_count;
  END IF;

  INSERT INTO public.clinics (id, organization_id, name, code, is_active)
  VALUES
    (v_clinic_a1, v_org_a, 'Main Branch A1',     'MAIN', TRUE),
    (v_clinic_a2, v_org_a, 'Inactive Branch A2', 'BR2',  FALSE),
    (v_clinic_b1, v_org_b, 'Main Branch B1',     'MAIN', TRUE);

  INSERT INTO public.memberships (id, organization_id, user_id, status, is_primary_owner, org_authority, permission_mode, custom_permissions)
  VALUES
    (v_mem_owner,           v_org_a, v_owner_user,           'active', TRUE,  'primary_owner', 'template', NULL),
    (v_mem_admin_no_perm,   v_org_a, v_admin_no_perm_user,   'active', FALSE, 'administrator', 'template', NULL),
    (v_mem_admin_with_perm, v_org_a, v_admin_with_perm_user, 'active', FALSE, 'administrator', 'custom',   ARRAY['patient.import', 'patient.export']),
    (v_mem_staff_custom,    v_org_a, v_staff_custom_user,    'active', FALSE, 'none',          'custom',   ARRAY['patient.register', NULL]),
    (v_mem_staff_multirole, v_org_a, v_staff_multirole_user, 'active', FALSE, 'none',          'template', NULL),
    (v_mem_org_b_owner,     v_org_b, v_org_b_owner_user,     'active', TRUE,  'primary_owner', 'template', NULL);

  INSERT INTO public.membership_roles (membership_id, role_id)
  VALUES
    (v_mem_owner,           v_owner_role_id),
    (v_mem_admin_no_perm,   v_doctor_role_id),
    (v_mem_admin_with_perm, v_doctor_role_id),
    (v_mem_staff_custom,    v_receptionist_role_id),
    (v_mem_staff_multirole, v_doctor_role_id),
    (v_mem_staff_multirole, v_owner_role_id),
    (v_mem_org_b_owner,     v_owner_role_id);

  INSERT INTO public.membership_clinic_scopes (membership_id, clinic_id)
  VALUES
    (v_mem_staff_custom, v_clinic_a1);

  INSERT INTO public.patients (id, organization_id, primary_clinic_id, full_name, mobile, status)
  VALUES (v_existing_patient_id, v_org_a, v_clinic_a1, 'Existing Clinical Patient', '+919800000001', 'active');

  INSERT INTO public.appointments (id, organization_id, clinic_id, patient_id, status)
  VALUES (v_existing_appt_id, v_org_a, v_clinic_a1, v_existing_patient_id, 'scheduled');

  -- --------------------------------------------------------------------------
  -- TEST 1: PERMISSION SEEDING & OWNER-ONLY ROLE LINKING
  -- --------------------------------------------------------------------------
  SELECT id INTO v_perm_import_id FROM public.permissions WHERE code = 'patient.import';
  SELECT id INTO v_perm_export_id FROM public.permissions WHERE code = 'patient.export';

  IF v_perm_import_id IS NULL OR v_perm_export_id IS NULL THEN
    RAISE EXCEPTION 'TEST 1 FAILED: patient.import or patient.export permission missing';
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.role_permissions
    WHERE permission_id IN (v_perm_import_id, v_perm_export_id)
      AND role_id <> v_owner_role_id
  ) THEN
    RAISE EXCEPTION 'TEST 1 FAILED: import/export permissions granted to non-Owner role';
  END IF;

  -- --------------------------------------------------------------------------
  -- TEST 2: NULL-SAFE PERMISSIONS, AUTHORITY SEPARATION & NULL PERMISSION_MODE
  -- --------------------------------------------------------------------------
  IF public.fn_member_has_permission(v_mem_owner, 'patient.import') IS NOT TRUE THEN
    RAISE EXCEPTION 'TEST 2.1 FAILED: Owner should have patient.import';
  END IF;

  IF public.fn_member_has_org_authority(v_mem_admin_no_perm) IS NOT TRUE THEN
    RAISE EXCEPTION 'TEST 2.2a FAILED: Administrator should have org_authority';
  END IF;
  IF public.fn_member_has_permission(v_mem_admin_no_perm, 'patient.import') IS DISTINCT FROM FALSE THEN
    RAISE EXCEPTION 'TEST 2.2b FAILED: Administrator without explicit grant must return FALSE';
  END IF;

  IF public.fn_member_has_permission(v_mem_admin_with_perm, 'patient.import') IS NOT TRUE THEN
    RAISE EXCEPTION 'TEST 2.3 FAILED: Administrator with explicit custom grant should return TRUE';
  END IF;

  IF public.fn_member_has_permission(v_mem_staff_custom, 'patient.import') IS DISTINCT FROM FALSE THEN
    RAISE EXCEPTION 'TEST 2.4 FAILED: Custom array with NULL element must return exact FALSE';
  END IF;

  IF public.fn_member_has_permission(NULL, 'patient.import') IS DISTINCT FROM FALSE OR
     public.fn_member_has_permission(v_mem_owner, NULL) IS DISTINCT FROM FALSE OR
     public.fn_member_has_org_authority(NULL) IS DISTINCT FROM FALSE THEN
    RAISE EXCEPTION 'TEST 2.5 FAILED: NULL arguments must return exact FALSE';
  END IF;

  IF public.fn_member_has_org_authority(v_mem_staff_multirole) IS NOT TRUE THEN
    RAISE EXCEPTION 'TEST 2.6 FAILED: Multi-role member with Owner role must return TRUE';
  END IF;

  UPDATE public.memberships SET permission_mode = NULL WHERE id = v_mem_staff_custom;
  IF public.fn_member_has_permission(v_mem_staff_custom, 'patient.register') IS DISTINCT FROM FALSE THEN
    RAISE EXCEPTION 'TEST 2.7 FAILED: NULL permission_mode must fail closed (FALSE)';
  END IF;
  UPDATE public.memberships SET permission_mode = 'custom' WHERE id = v_mem_staff_custom;

  UPDATE public.memberships SET status = 'suspended' WHERE id = v_mem_admin_with_perm;
  IF public.fn_member_has_permission(v_mem_admin_with_perm, 'patient.import') IS DISTINCT FROM FALSE THEN
    RAISE EXCEPTION 'TEST 2.8 FAILED: Suspended membership must return FALSE';
  END IF;
  UPDATE public.memberships SET status = 'active' WHERE id = v_mem_admin_with_perm;

  -- --------------------------------------------------------------------------
  -- TEST 3: AUTHENTICATED, ANON & AUTHORIZED SERVICE_ROLE PRIVILEGES
  -- --------------------------------------------------------------------------
  -- 3.1 authenticated role cannot SELECT internal tables (SQLSTATE 42501)
  v_caught := FALSE;
  BEGIN
    SET LOCAL ROLE authenticated;
    PERFORM 1 FROM public.patient_import_jobs LIMIT 1;
  EXCEPTION WHEN insufficient_privilege THEN
    v_caught := TRUE;
  WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE, v_errmsg = MESSAGE_TEXT;
    RESET ROLE;
    RAISE EXCEPTION 'TEST 3.1 FAILED: expected 42501, got [%] %', v_sqlstate, v_errmsg;
  END;
  RESET ROLE;
  IF v_caught IS NOT TRUE THEN
    RAISE EXCEPTION 'TEST 3.1 FAILED: authenticated should not SELECT patient_import_jobs';
  END IF;

  -- 3.2 anon role cannot execute helper functions (SQLSTATE 42501)
  v_caught := FALSE;
  BEGIN
    SET LOCAL ROLE anon;
    PERFORM public.fn_member_has_permission(v_mem_owner, 'patient.import');
  EXCEPTION WHEN insufficient_privilege THEN
    v_caught := TRUE;
  WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE, v_errmsg = MESSAGE_TEXT;
    RESET ROLE;
    RAISE EXCEPTION 'TEST 3.2 FAILED: expected 42501, got [%] %', v_sqlstate, v_errmsg;
  END;
  RESET ROLE;
  IF v_caught IS NOT TRUE THEN
    RAISE EXCEPTION 'TEST 3.2 FAILED: anon should not execute fn_member_has_permission';
  END IF;

  -- 3.3 authenticated role cannot execute fn_process_patient_import_batch (SQLSTATE 42501)
  v_caught := FALSE;
  BEGIN
    SET LOCAL ROLE authenticated;
    PERFORM public.fn_process_patient_import_batch(NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, 10);
  EXCEPTION WHEN insufficient_privilege THEN
    v_caught := TRUE;
  WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE, v_errmsg = MESSAGE_TEXT;
    RESET ROLE;
    RAISE EXCEPTION 'TEST 3.3 FAILED: expected 42501, got [%] %', v_sqlstate, v_errmsg;
  END;
  RESET ROLE;
  IF v_caught IS NOT TRUE THEN
    RAISE EXCEPTION 'TEST 3.3 FAILED: authenticated should not execute fn_process_patient_import_batch';
  END IF;

  -- 3.4 service_role CAN execute helper functions and internal tables
  SET LOCAL ROLE service_role;
  IF public.fn_member_has_permission(v_mem_owner, 'patient.import') IS NOT TRUE THEN
    RESET ROLE;
    RAISE EXCEPTION 'TEST 3.4 FAILED: service_role must be able to execute fn_member_has_permission';
  END IF;
  RESET ROLE;

  -- --------------------------------------------------------------------------
  -- TEST 4: CLINIC, BRANCH AUTHORITY & CROSS-TENANT ISOLATION
  -- --------------------------------------------------------------------------
  -- 4.1 Inactive clinic rejected
  v_caught := FALSE;
  BEGIN
    INSERT INTO public.patient_import_jobs (organization_id, clinic_id, created_by, file_name, file_size_bytes, mime_type)
    VALUES (v_org_a, v_clinic_a2, v_owner_user, 'test.xlsx', 1024, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  EXCEPTION WHEN raise_exception THEN
    GET STACKED DIAGNOSTICS v_errmsg = MESSAGE_TEXT;
    IF v_errmsg LIKE '%inactive%' THEN v_caught := TRUE; ELSE RAISE; END IF;
  END;
  IF v_caught IS NOT TRUE THEN
    RAISE EXCEPTION 'TEST 4.1 FAILED: Inactive clinic should raise inactive exception';
  END IF;

  -- 4.2 Branch-scoped staff with explicit patient.export cannot create org-wide (NULL clinic) export
  UPDATE public.memberships
  SET permission_mode = 'custom', custom_permissions = ARRAY['patient.export', 'patient.import']
  WHERE id = v_mem_staff_custom;

  v_caught := FALSE;
  BEGIN
    INSERT INTO public.patient_export_jobs (organization_id, clinic_id, created_by)
    VALUES (v_org_a, NULL, v_staff_custom_user);
  EXCEPTION WHEN raise_exception THEN
    GET STACKED DIAGNOSTICS v_errmsg = MESSAGE_TEXT;
    IF v_errmsg LIKE '%Organization-wide export%' THEN v_caught := TRUE; ELSE RAISE; END IF;
  END;
  IF v_caught IS NOT TRUE THEN
    RAISE EXCEPTION 'TEST 4.2 FAILED: Branch-scoped user should be blocked from org-wide export';
  END IF;

  -- 4.3 Cross-org clinic mismatch rejected by BEFORE INSERT trigger fn_validate_job_creator_and_clinic
  v_caught := FALSE;
  BEGIN
    INSERT INTO public.patient_import_jobs (organization_id, clinic_id, created_by, file_name, file_size_bytes, mime_type)
    VALUES (v_org_a, v_clinic_b1, v_owner_user, 'cross_org.xlsx', 1024, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  EXCEPTION WHEN raise_exception THEN
    GET STACKED DIAGNOSTICS v_errmsg = MESSAGE_TEXT;
    IF v_errmsg LIKE '%does not belong to organization%' THEN v_caught := TRUE; ELSE RAISE; END IF;
  END;
  IF v_caught IS NOT TRUE THEN
    RAISE EXCEPTION 'TEST 4.3 FAILED: Cross-org clinic should be rejected by trigger';
  END IF;

  -- --------------------------------------------------------------------------
  -- TEST 5: STATE TRANSITIONS, VALIDATION GATE, MISSING MOBILE & DUPLICATES
  -- --------------------------------------------------------------------------
  INSERT INTO public.patient_import_jobs (id, organization_id, clinic_id, created_by, file_name, file_size_bytes, mime_type, status, total_rows)
  VALUES (gen_random_uuid(), v_org_a, v_clinic_a1, v_staff_custom_user, 'patients.xlsx', 2048, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'draft', 4)
  RETURNING id INTO v_job_id;

  v_caught := FALSE;
  BEGIN
    PERFORM public.fn_complete_patient_import_validation(v_job_id, v_org_a, v_staff_custom_user);
  EXCEPTION WHEN raise_exception THEN
    GET STACKED DIAGNOSTICS v_errmsg = MESSAGE_TEXT;
    IF v_errmsg LIKE '%must be in validating status%' THEN v_caught := TRUE; ELSE RAISE; END IF;
  END;
  IF v_caught IS NOT TRUE THEN
    RAISE EXCEPTION 'TEST 5.1 FAILED: Validation completion on draft job must be rejected';
  END IF;

  v_caught := FALSE;
  BEGIN
    UPDATE public.patient_import_jobs SET status = 'processing' WHERE id = v_job_id;
  EXCEPTION WHEN raise_exception THEN
    GET STACKED DIAGNOSTICS v_errmsg = MESSAGE_TEXT;
    IF v_errmsg LIKE '%Invalid status transition%' THEN v_caught := TRUE; ELSE RAISE; END IF;
  END;
  IF v_caught IS NOT TRUE THEN
    RAISE EXCEPTION 'TEST 5.2 FAILED: Direct draft -> processing must be rejected';
  END IF;

  UPDATE public.patient_import_jobs SET status = 'validating' WHERE id = v_job_id;

  INSERT INTO public.patient_import_job_rows (id, job_id, organization_id, client_row_id, row_number, validation_status, import_error)
  VALUES
    (v_row_1, v_job_id, v_org_a, 'c-1', 1, 'valid',   NULL),
    (v_row_2, v_job_id, v_org_a, 'c-2', 2, 'valid',   NULL),
    (v_row_3, v_job_id, v_org_a, 'c-3', 3, 'invalid', 'DUPLICATE_NAME_MOBILE_SKIPPED'),
    (v_row_4, v_job_id, v_org_a, 'c-4', 4, 'invalid', 'ROW_VALIDATION_FAILED');

  INSERT INTO public.patient_import_raw_payloads (job_row_id, job_id, organization_id, client_row_id, raw_data_json)
  VALUES
    (v_row_1, v_job_id, v_org_a, 'c-1', '{"full_name":"Asha Patel","mobile":"+919876543210"}'::jsonb),
    (v_row_2, v_job_id, v_org_a, 'c-2', '{"full_name":"No Mobile Patient","mobile":null}'::jsonb),
    (v_row_3, v_job_id, v_org_a, 'c-3', '{"full_name":"Dup Patient","mobile":"+919876543211"}'::jsonb),
    (v_row_4, v_job_id, v_org_a, 'c-4', '{"full_name":"","mobile":"+919876543212"}'::jsonb);

  INSERT INTO public.patient_import_staging_rows (job_row_id, job_id, organization_id, client_row_id, validated_data_json, is_locked)
  VALUES
    (v_row_1, v_job_id, v_org_a, 'c-1', '{"full_name":"Asha Patel","mobile":"+919876543210"}'::jsonb, TRUE),
    (v_row_2, v_job_id, v_org_a, 'c-2', '{"full_name":"No Mobile Patient","mobile":null}'::jsonb, TRUE);

  v_caught := FALSE;
  BEGIN
    PERFORM public.fn_complete_patient_import_validation(v_job_id, v_org_a, v_admin_no_perm_user);
  EXCEPTION WHEN raise_exception THEN
    GET STACKED DIAGNOSTICS v_errmsg = MESSAGE_TEXT;
    IF v_errmsg LIKE '%lacks patient.import permission%' THEN v_caught := TRUE; ELSE RAISE; END IF;
  END;
  IF v_caught IS NOT TRUE THEN
    RAISE EXCEPTION 'TEST 5.3 FAILED: Unauthorized actor should not complete validation';
  END IF;

  -- Execute as service_role
  SET LOCAL ROLE service_role;
  v_res := public.fn_complete_patient_import_validation(v_job_id, v_org_a, v_staff_custom_user);
  RESET ROLE;

  IF (v_res->>'status') IS DISTINCT FROM 'processing' OR
     (v_res->>'valid_rows')::INT IS DISTINCT FROM 2 OR
     (v_res->>'failed_rows')::INT IS DISTINCT FROM 1 OR
     (v_res->>'skipped_rows')::INT IS DISTINCT FROM 1 THEN
    RAISE EXCEPTION 'TEST 5.4 FAILED: Unexpected validation summary %', v_res;
  END IF;

  -- --------------------------------------------------------------------------
  -- TEST 6: JOB-ROW & STAGING IMMUTABILITY + SERVICE_ROLE BATCH EXECUTION
  -- --------------------------------------------------------------------------
  v_caught := FALSE;
  BEGIN
    INSERT INTO public.patient_import_staging_rows (job_row_id, job_id, organization_id, client_row_id, validated_data_json, is_locked)
    VALUES (v_row_4, v_job_id, v_org_a, 'c-4', '{"full_name":"Injected"}'::jsonb, TRUE);
  EXCEPTION WHEN raise_exception THEN
    GET STACKED DIAGNOSTICS v_errmsg = MESSAGE_TEXT;
    IF v_errmsg LIKE '%validation gate is closed%' THEN v_caught := TRUE; ELSE RAISE; END IF;
  END;
  IF v_caught IS NOT TRUE THEN
    RAISE EXCEPTION 'TEST 6.1 FAILED: Staging insert after validation closed must be blocked';
  END IF;

  v_caught := FALSE;
  BEGIN
    INSERT INTO public.patient_import_job_rows (job_id, organization_id, client_row_id, row_number)
    VALUES (v_job_id, v_org_a, 'c-99', 99);
  EXCEPTION WHEN raise_exception THEN
    GET STACKED DIAGNOSTICS v_errmsg = MESSAGE_TEXT;
    IF v_errmsg LIKE '%validation gate is closed%' THEN v_caught := TRUE; ELSE RAISE; END IF;
  END;
  IF v_caught IS NOT TRUE THEN
    RAISE EXCEPTION 'TEST 6.2 FAILED: Job row insert after validation closed must be blocked';
  END IF;

  v_caught := FALSE;
  BEGIN
    UPDATE public.patient_import_job_rows SET validation_status = 'valid' WHERE id = v_row_4;
  EXCEPTION WHEN raise_exception THEN
    GET STACKED DIAGNOSTICS v_errmsg = MESSAGE_TEXT;
    IF v_errmsg LIKE '%cannot be modified after validation gate closes%' THEN v_caught := TRUE; ELSE RAISE; END IF;
  END;
  IF v_caught IS NOT TRUE THEN
    RAISE EXCEPTION 'TEST 6.3 FAILED: Validation decision change after gate closes must be blocked';
  END IF;

  v_caught := FALSE;
  BEGIN
    DELETE FROM public.patient_import_job_rows WHERE id = v_row_1;
  EXCEPTION WHEN raise_exception THEN
    GET STACKED DIAGNOSTICS v_errmsg = MESSAGE_TEXT;
    IF v_errmsg LIKE '%Cannot delete import job row%' THEN v_caught := TRUE; ELSE RAISE; END IF;
  END;
  IF v_caught IS NOT TRUE THEN
    RAISE EXCEPTION 'TEST 6.4 FAILED: Direct job row deletion after validation closed must be blocked';
  END IF;

  SET LOCAL ROLE service_role;
  v_lease := public.fn_acquire_patient_import_lease(v_job_id, v_org_a, v_clinic_a1, 'worker-1', 60);
  v_ticket := public.fn_issue_patient_import_worker_ticket(
    v_job_id, v_org_a, v_clinic_a1, v_staff_custom_user, 'worker-1',
    (v_lease->>'lease_token')::UUID, (v_lease->>'fencing_version')::BIGINT, 60
  );
  v_res := public.fn_process_patient_import_batch(
    v_job_id, v_org_a, v_clinic_a1, v_staff_custom_user, 'worker-1',
    (v_lease->>'lease_token')::UUID, (v_lease->>'fencing_version')::BIGINT,
    (v_ticket->>'ticket_id')::UUID, 50
  );
  RESET ROLE;

  IF (v_res->>'batch_success')::INT IS DISTINCT FROM 2 OR (v_res->>'is_complete')::BOOLEAN IS NOT TRUE THEN
    RAISE EXCEPTION 'TEST 6.5 FAILED: Expected 2 imported rows and completion, got %', v_res;
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.patient_import_job_rows r
    JOIN public.patients p ON p.id = r.patient_id
    WHERE r.job_id = v_job_id AND r.status = 'imported'
      AND (p.patient_code IS NULL OR TRIM(p.patient_code) = '' OR p.status <> 'active')
  ) THEN
    RAISE EXCEPTION 'TEST 6.6 FAILED: Imported patients missing Migration 14 patient_code or active status';
  END IF;

  -- --------------------------------------------------------------------------
  -- TEST 7: 101-PATIENT MULTI-BATCH (50 + 50 + 1), RESUMPTION & REPLAY
  -- --------------------------------------------------------------------------
  INSERT INTO public.patient_import_jobs (id, organization_id, clinic_id, created_by, file_name, file_size_bytes, mime_type, status, total_rows)
  VALUES (gen_random_uuid(), v_org_a, v_clinic_a1, v_staff_custom_user, 'bulk_101.xlsx', 10240, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'validating', 101)
  RETURNING id INTO v_job_101_id;

  FOR v_i IN 1..101 LOOP
    v_temp_row_id := gen_random_uuid();
    INSERT INTO public.patient_import_job_rows (id, job_id, organization_id, client_row_id, row_number, validation_status)
    VALUES (v_temp_row_id, v_job_101_id, v_org_a, 'b101-' || v_i, v_i, 'valid');

    INSERT INTO public.patient_import_raw_payloads (job_row_id, job_id, organization_id, client_row_id, raw_data_json)
    VALUES (v_temp_row_id, v_job_101_id, v_org_a, 'b101-' || v_i, jsonb_build_object('full_name', 'Bulk Patient ' || v_i));

    INSERT INTO public.patient_import_staging_rows (job_row_id, job_id, organization_id, client_row_id, validated_data_json, is_locked)
    VALUES (v_temp_row_id, v_job_101_id, v_org_a, 'b101-' || v_i, jsonb_build_object('full_name', 'Bulk Patient ' || v_i), TRUE);
  END LOOP;

  SET LOCAL ROLE service_role;
  v_res := public.fn_complete_patient_import_validation(v_job_101_id, v_org_a, v_staff_custom_user);
  IF (v_res->>'status') IS DISTINCT FROM 'processing' THEN
    RESET ROLE;
    RAISE EXCEPTION 'TEST 7.0 FAILED: Expected processing status, got %', v_res;
  END IF;

  v_lease := public.fn_acquire_patient_import_lease(v_job_101_id, v_org_a, v_clinic_a1, 'worker-1', 60);
  v_ticket := public.fn_issue_patient_import_worker_ticket(
    v_job_101_id, v_org_a, v_clinic_a1, v_staff_custom_user, 'worker-1',
    (v_lease->>'lease_token')::UUID, (v_lease->>'fencing_version')::BIGINT, 60
  );
  RESET ROLE;

  -- 7.1 Batch size 51 rejected
  v_caught := FALSE;
  BEGIN
    PERFORM public.fn_process_patient_import_batch(
      v_job_101_id, v_org_a, v_clinic_a1, v_staff_custom_user, 'worker-1',
      (v_lease->>'lease_token')::UUID, (v_lease->>'fencing_version')::BIGINT,
      (v_ticket->>'ticket_id')::UUID, 51
    );
  EXCEPTION WHEN raise_exception THEN
    GET STACKED DIAGNOSTICS v_errmsg = MESSAGE_TEXT;
    IF v_errmsg LIKE '%Invalid batch_size%' THEN v_caught := TRUE; ELSE RAISE; END IF;
  END;
  IF v_caught IS NOT TRUE THEN
    RAISE EXCEPTION 'TEST 7.1 FAILED: Batch size 51 must be rejected';
  END IF;

  -- 7.2 Process Batch 1 (50 rows) as service_role
  SET LOCAL ROLE service_role;
  v_res := public.fn_process_patient_import_batch(
    v_job_101_id, v_org_a, v_clinic_a1, v_staff_custom_user, 'worker-1',
    (v_lease->>'lease_token')::UUID, (v_lease->>'fencing_version')::BIGINT,
    (v_ticket->>'ticket_id')::UUID, 50
  );
  RESET ROLE;
  IF (v_res->>'batch_success')::INT IS DISTINCT FROM 50 OR (v_res->>'remaining_pending')::INT IS DISTINCT FROM 51 THEN
    RAISE EXCEPTION 'TEST 7.2 FAILED: Batch 1 expected 50 success and 51 remaining, got %', v_res;
  END IF;

  -- 7.3 Ticket replay while job is STILL processing must be rejected
  v_caught := FALSE;
  BEGIN
    PERFORM public.fn_process_patient_import_batch(
      v_job_101_id, v_org_a, v_clinic_a1, v_staff_custom_user, 'worker-1',
      (v_lease->>'lease_token')::UUID, (v_lease->>'fencing_version')::BIGINT,
      (v_ticket->>'ticket_id')::UUID, 50
    );
  EXCEPTION WHEN raise_exception THEN
    GET STACKED DIAGNOSTICS v_errmsg = MESSAGE_TEXT;
    IF v_errmsg LIKE '%Replay attack prevented%' THEN v_caught := TRUE; ELSE RAISE; END IF;
  END;
  IF v_caught IS NOT TRUE THEN
    RAISE EXCEPTION 'TEST 7.3 FAILED: Ticket replay while processing must be rejected';
  END IF;

  -- 7.4 Simulate lease expiry & verify expired lease cannot issue ticket (NESTED BEGIN/EXCEPTION!)
  UPDATE public.patient_import_jobs
  SET lease_expires_at = CLOCK_TIMESTAMP() - INTERVAL '10 seconds'
  WHERE id = v_job_101_id;

  v_caught := FALSE;
  BEGIN
    PERFORM public.fn_issue_patient_import_worker_ticket(
      v_job_101_id, v_org_a, v_clinic_a1, v_staff_custom_user, 'worker-1',
      (v_lease->>'lease_token')::UUID, (v_lease->>'fencing_version')::BIGINT, 60
    );
  EXCEPTION WHEN raise_exception THEN
    GET STACKED DIAGNOSTICS v_errmsg = MESSAGE_TEXT;
    IF v_errmsg LIKE '%worker lease on job % expired%' THEN v_caught := TRUE; ELSE RAISE; END IF;
  END;
  IF v_caught IS NOT TRUE THEN
    RAISE EXCEPTION 'TEST 7.4a FAILED: Issuing ticket on expired lease must be rejected';
  END IF;

  -- 7.4b Resumption by worker-2 (fencing increments to 2)
  SET LOCAL ROLE service_role;
  v_lease_2 := public.fn_acquire_patient_import_lease(v_job_101_id, v_org_a, v_clinic_a1, 'worker-2', 60);
  IF (v_lease_2->>'fencing_version')::BIGINT IS DISTINCT FROM 2 THEN
    RESET ROLE;
    RAISE EXCEPTION 'TEST 7.4b FAILED: Expected fencing_version 2, got %', v_lease_2;
  END IF;

  v_ticket_2 := public.fn_issue_patient_import_worker_ticket(
    v_job_101_id, v_org_a, v_clinic_a1, v_staff_custom_user, 'worker-2',
    (v_lease_2->>'lease_token')::UUID, (v_lease_2->>'fencing_version')::BIGINT, 60
  );
  RESET ROLE;

  -- 7.5 Mid-flight branch scope removal must block batch even with valid ticket
  DELETE FROM public.membership_clinic_scopes WHERE membership_id = v_mem_staff_custom AND clinic_id = v_clinic_a1;
  v_caught := FALSE;
  BEGIN
    PERFORM public.fn_process_patient_import_batch(
      v_job_101_id, v_org_a, v_clinic_a1, v_staff_custom_user, 'worker-2',
      (v_lease_2->>'lease_token')::UUID, (v_lease_2->>'fencing_version')::BIGINT,
      (v_ticket_2->>'ticket_id')::UUID, 50
    );
  EXCEPTION WHEN raise_exception THEN
    GET STACKED DIAGNOSTICS v_errmsg = MESSAGE_TEXT;
    IF v_errmsg LIKE '%branch scope for clinic % was revoked%' THEN v_caught := TRUE; ELSE RAISE; END IF;
  END;
  IF v_caught IS NOT TRUE THEN
    RAISE EXCEPTION 'TEST 7.5 FAILED: Branch scope removal must block batch execution';
  END IF;
  INSERT INTO public.membership_clinic_scopes (membership_id, clinic_id) VALUES (v_mem_staff_custom, v_clinic_a1);

  -- 7.6 Process Batch 2 (50 rows) and Batch 3 (1 remaining row) as service_role
  SET LOCAL ROLE service_role;
  v_res := public.fn_process_patient_import_batch(
    v_job_101_id, v_org_a, v_clinic_a1, v_staff_custom_user, 'worker-2',
    (v_lease_2->>'lease_token')::UUID, (v_lease_2->>'fencing_version')::BIGINT,
    (v_ticket_2->>'ticket_id')::UUID, 50
  );
  IF (v_res->>'batch_success')::INT IS DISTINCT FROM 50 OR (v_res->>'remaining_pending')::INT IS DISTINCT FROM 1 THEN
    RESET ROLE;
    RAISE EXCEPTION 'TEST 7.6a FAILED: Batch 2 expected 50 success and 1 remaining, got %', v_res;
  END IF;

  v_ticket_2 := public.fn_issue_patient_import_worker_ticket(
    v_job_101_id, v_org_a, v_clinic_a1, v_staff_custom_user, 'worker-2',
    (v_lease_2->>'lease_token')::UUID, (v_lease_2->>'fencing_version')::BIGINT, 60
  );
  v_res := public.fn_process_patient_import_batch(
    v_job_101_id, v_org_a, v_clinic_a1, v_staff_custom_user, 'worker-2',
    (v_lease_2->>'lease_token')::UUID, (v_lease_2->>'fencing_version')::BIGINT,
    (v_ticket_2->>'ticket_id')::UUID, 50
  );
  RESET ROLE;

  IF (v_res->>'batch_success')::INT IS DISTINCT FROM 1 OR (v_res->>'is_complete')::BOOLEAN IS NOT TRUE THEN
    RAISE EXCEPTION 'TEST 7.6b FAILED: Batch 3 expected 1 success and completion, got %', v_res;
  END IF;

  -- Verify 50 + 50 + 1 = 101 distinct patients & patient codes created without duplicates
  SELECT COUNT(DISTINCT p.id) INTO v_distinct_codes
  FROM public.patient_import_job_rows r
  JOIN public.patients p ON p.id = r.patient_id
  WHERE r.job_id = v_job_101_id AND r.status = 'imported';

  IF v_distinct_codes IS DISTINCT FROM 101 THEN
    RAISE EXCEPTION 'TEST 7.7 FAILED: Expected 101 distinct imported patients, got %', v_distinct_codes;
  END IF;

  RAISE NOTICE '--- Section 1: 101-patient multi-batch & security tests passed ---';
END $$;

-- ============================================================================
-- SECTION 2: ALL-SKIPPED, ALL-FAILED, PARTIAL CANCELLATION & RETENTION TESTS
-- ============================================================================
DO $$
DECLARE
  v_org_a UUID; v_clinic_a1 UUID; v_owner_user UUID; v_admin_no_perm UUID;
  v_job_skip UUID; v_job_fail UUID; v_job_cancel UUID;
  v_job_active UUID; v_job_old_term UUID; v_job_old_cancel UUID;
  v_r1 UUID := gen_random_uuid(); v_r2 UUID := gen_random_uuid(); v_r3 UUID := gen_random_uuid();
  v_r_act UUID := gen_random_uuid(); v_r_old UUID := gen_random_uuid(); v_r_old_can UUID := gen_random_uuid();
  v_lease JSONB; v_ticket JSONB; v_res JSONB;
  v_errmsg TEXT; v_caught BOOLEAN;
BEGIN
  SELECT id, primary_owner_user_id INTO v_org_a, v_owner_user FROM public.organizations WHERE slug LIKE 'test-clinic-org-a-%' LIMIT 1;
  SELECT id INTO v_clinic_a1 FROM public.clinics WHERE organization_id = v_org_a AND code = 'MAIN';
  SELECT user_id INTO v_admin_no_perm FROM public.memberships WHERE organization_id = v_org_a AND org_authority = 'administrator' AND permission_mode = 'template' LIMIT 1;

  -- 8.1 All-skipped job -> completed
  INSERT INTO public.patient_import_jobs (id, organization_id, clinic_id, created_by, file_name, file_size_bytes, mime_type, status, total_rows)
  VALUES (gen_random_uuid(), v_org_a, v_clinic_a1, v_owner_user, 'all_skip.xlsx', 512, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'validating', 1)
  RETURNING id INTO v_job_skip;

  INSERT INTO public.patient_import_job_rows (job_id, organization_id, client_row_id, row_number, validation_status, import_error)
  VALUES (v_job_skip, v_org_a, 's-1', 1, 'invalid', 'DUPLICATE_NAME_MOBILE_SKIPPED');

  v_res := public.fn_complete_patient_import_validation(v_job_skip, v_org_a, v_owner_user);
  IF (v_res->>'status') IS DISTINCT FROM 'completed' OR (v_res->>'skipped_rows')::INT IS DISTINCT FROM 1 THEN
    RAISE EXCEPTION 'TEST 8.1 FAILED: All-skipped job expected completed, got %', v_res;
  END IF;

  -- 8.2 All-failed job -> failed
  INSERT INTO public.patient_import_jobs (id, organization_id, clinic_id, created_by, file_name, file_size_bytes, mime_type, status, total_rows)
  VALUES (gen_random_uuid(), v_org_a, v_clinic_a1, v_owner_user, 'all_fail.xlsx', 512, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'validating', 1)
  RETURNING id INTO v_job_fail;

  INSERT INTO public.patient_import_job_rows (job_id, organization_id, client_row_id, row_number, validation_status, import_error)
  VALUES (v_job_fail, v_org_a, 'f-1', 1, 'invalid', 'MISSING_REQUIRED_NAME');

  v_res := public.fn_complete_patient_import_validation(v_job_fail, v_org_a, v_owner_user);
  IF (v_res->>'status') IS DISTINCT FROM 'failed' OR (v_res->>'failed_rows')::INT IS DISTINCT FROM 1 THEN
    RAISE EXCEPTION 'TEST 8.2 FAILED: All-failed job expected failed, got %', v_res;
  END IF;

  -- 8.3 Partial import cancellation + unauthorized cancellation rejection
  INSERT INTO public.patient_import_jobs (id, organization_id, clinic_id, created_by, file_name, file_size_bytes, mime_type, status, total_rows)
  VALUES (gen_random_uuid(), v_org_a, v_clinic_a1, v_owner_user, 'partial_cancel.xlsx', 512, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'validating', 3)
  RETURNING id INTO v_job_cancel;

  INSERT INTO public.patient_import_job_rows (id, job_id, organization_id, client_row_id, row_number, validation_status)
  VALUES
    (v_r1, v_job_cancel, v_org_a, 'pc-1', 1, 'valid'),
    (v_r2, v_job_cancel, v_org_a, 'pc-2', 2, 'valid'),
    (v_r3, v_job_cancel, v_org_a, 'pc-3', 3, 'valid');

  INSERT INTO public.patient_import_staging_rows (job_row_id, job_id, organization_id, client_row_id, validated_data_json, is_locked)
  VALUES
    (v_r1, v_job_cancel, v_org_a, 'pc-1', '{"full_name":"Partial 1"}'::jsonb, TRUE),
    (v_r2, v_job_cancel, v_org_a, 'pc-2', '{"full_name":"Partial 2"}'::jsonb, TRUE),
    (v_r3, v_job_cancel, v_org_a, 'pc-3', '{"full_name":"Partial 3"}'::jsonb, TRUE);

  PERFORM public.fn_complete_patient_import_validation(v_job_cancel, v_org_a, v_owner_user);
  v_lease := public.fn_acquire_patient_import_lease(v_job_cancel, v_org_a, v_clinic_a1, 'worker-1', 60);
  v_ticket := public.fn_issue_patient_import_worker_ticket(
    v_job_cancel, v_org_a, v_clinic_a1, v_owner_user, 'worker-1',
    (v_lease->>'lease_token')::UUID, (v_lease->>'fencing_version')::BIGINT, 60
  );
  PERFORM public.fn_process_patient_import_batch(
    v_job_cancel, v_org_a, v_clinic_a1, v_owner_user, 'worker-1',
    (v_lease->>'lease_token')::UUID, (v_lease->>'fencing_version')::BIGINT,
    (v_ticket->>'ticket_id')::UUID, 1
  );

  v_caught := FALSE;
  BEGIN
    PERFORM public.fn_cancel_patient_import_job(v_job_cancel, v_org_a, v_admin_no_perm, 'USER_CANCELLED');
  EXCEPTION WHEN raise_exception THEN
    GET STACKED DIAGNOSTICS v_errmsg = MESSAGE_TEXT;
    IF v_errmsg LIKE '%lacks patient.import permission%' THEN v_caught := TRUE; ELSE RAISE; END IF;
  END;
  IF v_caught IS NOT TRUE THEN
    RAISE EXCEPTION 'TEST 8.3a FAILED: Unauthorized cancellation must be rejected';
  END IF;

  SET LOCAL ROLE service_role;
  v_res := public.fn_cancel_patient_import_job(v_job_cancel, v_org_a, v_owner_user, 'USER_CANCELLED');
  RESET ROLE;
  IF (v_res->>'skipped_rows')::INT IS DISTINCT FROM 2 THEN
    RAISE EXCEPTION 'TEST 8.3b FAILED: Expected 2 skipped rows on partial cancel, got %', v_res;
  END IF;

  -- 8.4 Setup isolated retention fixtures:
  -- A) Active processing job (must NEVER be pruned)
  INSERT INTO public.patient_import_jobs (id, organization_id, clinic_id, created_by, file_name, file_size_bytes, mime_type, status, total_rows)
  VALUES (gen_random_uuid(), v_org_a, v_clinic_a1, v_owner_user, 'active_keep.xlsx', 512, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'validating', 1)
  RETURNING id INTO v_job_active;

  INSERT INTO public.patient_import_job_rows (id, job_id, organization_id, client_row_id, row_number, validation_status)
  VALUES (v_r_act, v_job_active, v_org_a, 'act-1', 1, 'valid');
  INSERT INTO public.patient_import_raw_payloads (job_row_id, job_id, organization_id, client_row_id, raw_data_json)
  VALUES (v_r_act, v_job_active, v_org_a, 'act-1', '{"full_name":"Active Keep"}'::jsonb);
  INSERT INTO public.patient_import_staging_rows (job_row_id, job_id, organization_id, client_row_id, validated_data_json, is_locked)
  VALUES (v_r_act, v_job_active, v_org_a, 'act-1', '{"full_name":"Active Keep"}'::jsonb, TRUE);
  PERFORM public.fn_complete_patient_import_validation(v_job_active, v_org_a, v_owner_user);

  -- B) Old completed job (> 31 days) with raw & locked staging payloads
  INSERT INTO public.patient_import_jobs (id, organization_id, clinic_id, created_by, file_name, file_size_bytes, mime_type, status, total_rows)
  VALUES (gen_random_uuid(), v_org_a, v_clinic_a1, v_owner_user, 'old_terminal_sensitive_name.xlsx', 512, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'validating', 1)
  RETURNING id INTO v_job_old_term;

  INSERT INTO public.patient_import_job_rows (id, job_id, organization_id, client_row_id, row_number, validation_status)
  VALUES (v_r_old, v_job_old_term, v_org_a, 'old-1', 1, 'valid');
  INSERT INTO public.patient_import_raw_payloads (job_row_id, job_id, organization_id, client_row_id, raw_data_json)
  VALUES (v_r_old, v_job_old_term, v_org_a, 'old-1', '{"full_name":"Old Patient PII"}'::jsonb);
  INSERT INTO public.patient_import_staging_rows (job_row_id, job_id, organization_id, client_row_id, validated_data_json, is_locked)
  VALUES (v_r_old, v_job_old_term, v_org_a, 'old-1', '{"full_name":"Old Patient PII"}'::jsonb, TRUE);
  PERFORM public.fn_complete_patient_import_validation(v_job_old_term, v_org_a, v_owner_user);
  v_lease := public.fn_acquire_patient_import_lease(v_job_old_term, v_org_a, v_clinic_a1, 'worker-1', 60);
  v_ticket := public.fn_issue_patient_import_worker_ticket(
    v_job_old_term, v_org_a, v_clinic_a1, v_owner_user, 'worker-1',
    (v_lease->>'lease_token')::UUID, (v_lease->>'fencing_version')::BIGINT, 60
  );
  PERFORM public.fn_process_patient_import_batch(
    v_job_old_term, v_org_a, v_clinic_a1, v_owner_user, 'worker-1',
    (v_lease->>'lease_token')::UUID, (v_lease->>'fencing_version')::BIGINT,
    (v_ticket->>'ticket_id')::UUID, 50
  );

  -- C) Old cancelled job (> 31 days) containing UNLOCKED staging row (is_locked = FALSE)
  INSERT INTO public.patient_import_jobs (id, organization_id, clinic_id, created_by, file_name, file_size_bytes, mime_type, status, total_rows)
  VALUES (gen_random_uuid(), v_org_a, v_clinic_a1, v_owner_user, 'old_cancelled_unlocked.xlsx', 512, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'validating', 1)
  RETURNING id INTO v_job_old_cancel;

  INSERT INTO public.patient_import_job_rows (id, job_id, organization_id, client_row_id, row_number, validation_status)
  VALUES (v_r_old_can, v_job_old_cancel, v_org_a, 'old-can-1', 1, 'valid');
  INSERT INTO public.patient_import_raw_payloads (job_row_id, job_id, organization_id, client_row_id, raw_data_json)
  VALUES (v_r_old_can, v_job_old_cancel, v_org_a, 'old-can-1', '{"full_name":"Cancelled PII"}'::jsonb);
  INSERT INTO public.patient_import_staging_rows (job_row_id, job_id, organization_id, client_row_id, validated_data_json, is_locked)
  VALUES (v_r_old_can, v_job_old_cancel, v_org_a, 'old-can-1', '{"full_name":"Cancelled PII"}'::jsonb, FALSE);
  PERFORM public.fn_cancel_patient_import_job(v_job_old_cancel, v_org_a, v_owner_user, 'USER_CANCELLED');
END $$;

-- Isolate historical timestamp backdating using a test-only trigger disable/enable
-- inside the rolled-back transaction (production triggers remain 100% enabled during pruning!)
ALTER TABLE public.patient_import_jobs DISABLE TRIGGER trg_enforce_patient_import_job_terminal_immutability;
UPDATE public.patient_import_jobs
SET completed_at = CLOCK_TIMESTAMP() - INTERVAL '31 days'
WHERE file_name IN ('old_terminal_sensitive_name.xlsx', 'old_cancelled_unlocked.xlsx');
ALTER TABLE public.patient_import_jobs ENABLE TRIGGER trg_enforce_patient_import_job_terminal_immutability;

DO $$
DECLARE
  v_org_a UUID;
  v_pruned INT;
  v_errmsg TEXT;
  v_caught BOOLEAN;
  v_raw_json JSONB;
  v_stg_json JSONB;
  v_fname TEXT;
  v_appt_count INT;
  v_patient_count INT;
BEGIN
  SELECT id INTO v_org_a FROM public.organizations WHERE slug LIKE 'test-clinic-org-a-%' LIMIT 1;

  -- 8.5 Reject < 30 days & premature direct clearing of recent/active payloads
  v_caught := FALSE;
  BEGIN
    PERFORM public.fn_prune_patient_import_retention(15);
  EXCEPTION WHEN raise_exception THEN
    GET STACKED DIAGNOSTICS v_errmsg = MESSAGE_TEXT;
    IF v_errmsg LIKE '%must be between 30 and 3650%' THEN v_caught := TRUE; ELSE RAISE; END IF;
  END;
  IF v_caught IS NOT TRUE THEN
    RAISE EXCEPTION 'TEST 8.5a FAILED: retention_days < 30 must be rejected';
  END IF;

  -- Premature raw payload clearing blocked
  v_caught := FALSE;
  BEGIN
    UPDATE public.patient_import_raw_payloads
    SET raw_data_json = '{}'::jsonb
    WHERE job_id IN (SELECT id FROM public.patient_import_jobs WHERE file_name = 'active_keep.xlsx');
  EXCEPTION WHEN raise_exception THEN
    GET STACKED DIAGNOSTICS v_errmsg = MESSAGE_TEXT;
    IF v_errmsg LIKE '%premature retention%' THEN v_caught := TRUE; ELSE RAISE; END IF;
  END;
  IF v_caught IS NOT TRUE THEN
    RAISE EXCEPTION 'TEST 8.5b FAILED: Premature raw payload clearing must be blocked';
  END IF;

  -- Premature staging payload clearing blocked
  v_caught := FALSE;
  BEGIN
    UPDATE public.patient_import_staging_rows
    SET validated_data_json = '{}'::jsonb
    WHERE job_id IN (SELECT id FROM public.patient_import_jobs WHERE file_name = 'active_keep.xlsx');
  EXCEPTION WHEN raise_exception THEN
    GET STACKED DIAGNOSTICS v_errmsg = MESSAGE_TEXT;
    IF v_errmsg LIKE '%premature retention%' THEN v_caught := TRUE; ELSE RAISE; END IF;
  END;
  IF v_caught IS NOT TRUE THEN
    RAISE EXCEPTION 'TEST 8.5c FAILED: Premature staging payload clearing must be blocked';
  END IF;

  -- 8.6 Execute fn_prune_patient_import_retention(30) as service_role
  SET LOCAL ROLE service_role;
  v_pruned := public.fn_prune_patient_import_retention(30);
  RESET ROLE;

  IF v_pruned IS DISTINCT FROM 2 THEN
    RAISE EXCEPTION 'TEST 8.6a FAILED: Expected 2 pruned raw payload rows (old terminal + old cancelled), got %', v_pruned;
  END IF;

  -- Verify old terminal job raw/staging cleared & filename anonymized
  SELECT r.raw_data_json, s.validated_data_json, j.file_name
  INTO v_raw_json, v_stg_json, v_fname
  FROM public.patient_import_jobs j
  JOIN public.patient_import_raw_payloads r ON r.job_id = j.id
  JOIN public.patient_import_staging_rows s ON s.job_id = j.id
  WHERE j.id = (SELECT id FROM public.patient_import_jobs WHERE file_name LIKE 'redacted_import_%' AND status = 'completed' LIMIT 1);

  IF v_raw_json IS DISTINCT FROM '{}'::jsonb OR v_stg_json IS DISTINCT FROM '{}'::jsonb OR v_fname NOT LIKE 'redacted_import_%' THEN
    RAISE EXCEPTION 'TEST 8.6b FAILED: Old terminal job was not properly pruned/anonymized';
  END IF;

  -- Verify old cancelled job with unlocked staging row was also cleared & anonymized
  SELECT r.raw_data_json, s.validated_data_json
  INTO v_raw_json, v_stg_json
  FROM public.patient_import_jobs j
  JOIN public.patient_import_raw_payloads r ON r.job_id = j.id
  JOIN public.patient_import_staging_rows s ON s.job_id = j.id
  WHERE j.status = 'cancelled' AND j.file_name LIKE 'redacted_import_%' LIMIT 1;

  IF v_raw_json IS DISTINCT FROM '{}'::jsonb OR v_stg_json IS DISTINCT FROM '{}'::jsonb THEN
    RAISE EXCEPTION 'TEST 8.6c FAILED: Old cancelled job unlocked staging/raw payload was not cleared';
  END IF;

  -- Verify active import job payloads & filename preserved
  SELECT r.raw_data_json, s.validated_data_json, j.file_name
  INTO v_raw_json, v_stg_json, v_fname
  FROM public.patient_import_jobs j
  JOIN public.patient_import_raw_payloads r ON r.job_id = j.id
  JOIN public.patient_import_staging_rows s ON s.job_id = j.id
  WHERE j.file_name = 'active_keep.xlsx';

  IF v_raw_json = '{}'::jsonb OR v_stg_json = '{}'::jsonb OR v_fname IS DISTINCT FROM 'active_keep.xlsx' THEN
    RAISE EXCEPTION 'TEST 8.6d FAILED: Active import job payloads must be preserved';
  END IF;

  -- Verify existing patient & clinical history preserved
  SELECT COUNT(*) INTO v_appt_count FROM public.appointments WHERE organization_id = v_org_a;
  SELECT COUNT(*) INTO v_patient_count FROM public.patients WHERE organization_id = v_org_a;
  IF v_appt_count IS DISTINCT FROM 1 OR v_patient_count < 105 THEN
    RAISE EXCEPTION 'TEST 8.7 FAILED: Clinical history or imported patients lost (appts=%, patients=%)', v_appt_count, v_patient_count;
  END IF;

  RAISE NOTICE '--- Section 2: All-skipped, all-failed, partial cancel & retention tests passed ---';
END $$;

ROLLBACK;

-- ============================================================================
-- SECTION 3: REPRODUCIBLE MULTI-SESSION CONCURRENCY FIXTURES & COMMANDS
-- ============================================================================
-- Run in a disposable test database:
--
-- Step 1 (Setup committed concurrency fixture in Terminal 1):
--   BEGIN;
--   INSERT INTO auth.users (id, email) VALUES ('aaaa1111-0000-0000-0000-000000000001', 'conc_owner@healthiva.local');
--   INSERT INTO public.profiles (id, full_name, email) VALUES ('aaaa1111-0000-0000-0000-000000000001', 'Conc Owner', 'conc_owner@healthiva.local');
--   INSERT INTO public.organizations (id, name, slug, primary_owner_user_id)
--   VALUES ('bbbb1111-0000-0000-0000-000000000001', 'Conc Org', 'conc-org-test', 'aaaa1111-0000-0000-0000-000000000001');
--   INSERT INTO public.clinics (id, organization_id, name, code, is_active)
--   VALUES ('cccc1111-0000-0000-0000-000000000001', 'bbbb1111-0000-0000-0000-000000000001', 'Main', 'MAIN', TRUE);
--   INSERT INTO public.memberships (id, organization_id, user_id, status)
--   VALUES ('dddd1111-0000-0000-0000-000000000001', 'bbbb1111-0000-0000-0000-000000000001', 'aaaa1111-0000-0000-0000-000000000001', 'active');
--   INSERT INTO public.membership_roles (membership_id, role_id)
--   VALUES ('dddd1111-0000-0000-0000-000000000001', '11111111-1111-1111-1111-111111111111');
--   INSERT INTO public.patient_import_jobs (id, organization_id, clinic_id, created_by, file_name, file_size_bytes, mime_type, status, total_rows)
--   VALUES ('eeee1111-0000-0000-0000-000000000001', 'bbbb1111-0000-0000-0000-000000000001', 'cccc1111-0000-0000-0000-000000000001', 'aaaa1111-0000-0000-0000-000000000001', 'conc.xlsx', 100, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'validating', 1);
--   INSERT INTO public.patient_import_job_rows (id, job_id, organization_id, client_row_id, row_number, validation_status)
--   VALUES ('ffff1111-0000-0000-0000-000000000001', 'eeee1111-0000-0000-0000-000000000001', 'bbbb1111-0000-0000-0000-000000000001', 'conc-1', 1, 'valid');
--   COMMIT;
--
-- Step 2 (Test A — Concurrent Staging Insert vs Validation Completion):
--   Terminal 1:
--     BEGIN;
--     SELECT public.fn_complete_patient_import_validation('eeee1111-0000-0000-0000-000000000001', 'bbbb1111-0000-0000-0000-000000000001', 'aaaa1111-0000-0000-0000-000000000001');
--     -- (Fails because staging is missing; or insert staging first for a second row and test inserting a 2nd staging row!)
--   Terminal 2:
--     INSERT INTO public.patient_import_staging_rows (job_row_id, job_id, organization_id, client_row_id, validated_data_json, is_locked)
--     VALUES ('ffff1111-0000-0000-0000-000000000001', 'eeee1111-0000-0000-0000-000000000001', 'bbbb1111-0000-0000-0000-000000000001', 'conc-1', '{"full_name":"Conc Patient"}'::jsonb, TRUE);
--   Terminal 1: COMMIT;
--
-- Step 3 (Cleanup disposable fixture):
--   DELETE FROM public.organizations WHERE id = 'bbbb1111-0000-0000-0000-000000000001';
--   DELETE FROM auth.users WHERE id = 'aaaa1111-0000-0000-0000-000000000001';
-- ============================================================================
