-- ============================================================================
-- Healthiva — Migration 26 Audit Logging Database Integration Tests
-- File: supabase/tests/migration_26_audit_logging_tests.sql
--
-- Purpose:
--   Rollback-only PostgreSQL regression tests for Migration 26
--   (26_secure_patient_import_export_audit_logging.sql).
--
-- Prerequisites:
--   - Migrations 01 through 26 applied in disposable `healthiva-db-testing`.
--   - Executed as postgres / supabase_admin inside BEGIN ... ROLLBACK.
-- ============================================================================

BEGIN;

-- ============================================================================
-- SECTION 0: EMPTY DB PREFLIGHT & TRIGGER-ONLY SECURITY CHECKS
-- ============================================================================
DO $$
DECLARE
  v_org_count  BIGINT;
  v_pat_count  BIGINT;
  v_imp_count  BIGINT;
  v_exp_count  BIGINT;
  v_fn_name    TEXT;
  v_secdef     BOOLEAN;
  v_owner      NAME;
  v_config     TEXT[];
BEGIN
  SELECT COUNT(*) INTO v_org_count FROM public.organizations;
  SELECT COUNT(*) INTO v_pat_count FROM public.patients;
  SELECT COUNT(*) INTO v_imp_count FROM public.patient_import_jobs;
  SELECT COUNT(*) INTO v_exp_count FROM public.patient_export_jobs;

  IF v_org_count <> 0 OR v_pat_count <> 0 OR v_imp_count <> 0 OR v_exp_count <> 0 THEN
    RAISE EXCEPTION 'PREFLIGHT FAILED: Refusing to run on non-empty database';
  END IF;

  FOREACH v_fn_name IN ARRAY ARRAY[
    'fn_guard_patient_export_job_lifecycle',
    'fn_record_patient_import_export_audit',
    'fn_trg_audit_patient_job_events'
  ] LOOP
    SELECT p.prosecdef, pg_get_userbyid(p.proowner), p.proconfig
    INTO v_secdef, v_owner, v_config
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public' AND p.proname = v_fn_name
    LIMIT 1;

    IF v_secdef IS NOT TRUE THEN
      RAISE EXCEPTION 'SECURITY CHECK FAILED: % must be SECURITY DEFINER', v_fn_name;
    END IF;
    IF v_owner IS DISTINCT FROM 'postgres' THEN
      RAISE EXCEPTION 'SECURITY CHECK FAILED: % owner must be postgres (got %)', v_fn_name, v_owner;
    END IF;
    IF v_config IS NULL OR NOT ('search_path=pg_catalog, pg_temp' = ANY(v_config)) THEN
      RAISE EXCEPTION 'SECURITY CHECK FAILED: % must have search_path=pg_catalog, pg_temp (got %)', v_fn_name, v_config;
    END IF;
  END LOOP;

  IF has_function_privilege('anon', 'public.fn_record_patient_import_export_audit(uuid, uuid, varchar, varchar, uuid)', 'EXECUTE') IS TRUE
     OR has_function_privilege('authenticated', 'public.fn_record_patient_import_export_audit(uuid, uuid, varchar, varchar, uuid)', 'EXECUTE') IS TRUE
     OR has_function_privilege('service_role', 'public.fn_record_patient_import_export_audit(uuid, uuid, varchar, varchar, uuid)', 'EXECUTE') IS TRUE THEN
    RAISE EXCEPTION 'SECURITY CHECK FAILED: Direct EXECUTE on fn_record_patient_import_export_audit must be revoked from anon/authenticated/service_role';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_indexes
    WHERE schemaname = 'public'
      AND tablename = 'audit_events'
      AND indexname = 'uq_audit_events_patient_job_lifecycle'
  ) THEN
    RAISE EXCEPTION 'SECURITY CHECK FAILED: Partial unique index uq_audit_events_patient_job_lifecycle missing';
  END IF;

  RAISE NOTICE '--- Section 0: Migration 26 preflight & security checks passed ---';
END $$;

-- ============================================================================
-- SECTION 1: LIFECYCLE AUDITS, BRANCH/ACTOR GATES, PROFILE CASCADE & ATOMICITY
-- ============================================================================
DO $$
DECLARE
  v_owner_role_id        CONSTANT UUID := '11111111-1111-1111-1111-111111111111'::uuid;
  v_receptionist_role_id UUID;

  v_org_a                UUID := gen_random_uuid();
  v_org_b                UUID := gen_random_uuid();
  v_clinic_a1            UUID := gen_random_uuid();
  v_clinic_b1            UUID := gen_random_uuid();

  v_u_owner_a            UUID := gen_random_uuid();
  v_u_co_owner_a         UUID := gen_random_uuid();
  v_u_staff_a            UUID := gen_random_uuid();
  v_u_other_staff_a      UUID := gen_random_uuid();
  v_u_owner_b            UUID := gen_random_uuid();

  v_m_owner_a            UUID := gen_random_uuid();
  v_m_co_owner_a         UUID := gen_random_uuid();
  v_m_staff_a            UUID := gen_random_uuid();
  v_m_other_staff_a      UUID := gen_random_uuid();
  v_m_owner_b            UUID := gen_random_uuid();

  v_imp_job_id           UUID := gen_random_uuid();
  v_exp_job_id           UUID := gen_random_uuid();
  v_exp_job_2_id         UUID := gen_random_uuid();
  v_exp_job_3_id         UUID := gen_random_uuid();
  v_audit_count          INT;
  v_audit_row            RECORD;
  v_exp_completed_by     UUID;
  v_caught               BOOLEAN;
  v_errmsg               TEXT;
BEGIN
  SELECT id INTO v_receptionist_role_id FROM public.roles WHERE name = 'Receptionist' LIMIT 1;

  INSERT INTO auth.users (id, email)
  VALUES
    (v_u_owner_a,       'm26_owna_' || left(v_u_owner_a::text, 8) || '@healthiva.local'),
    (v_u_co_owner_a,    'm26_cooa_' || left(v_u_co_owner_a::text, 8) || '@healthiva.local'),
    (v_u_staff_a,       'm26_stfa_' || left(v_u_staff_a::text, 8) || '@healthiva.local'),
    (v_u_other_staff_a, 'm26_otha_' || left(v_u_other_staff_a::text, 8) || '@healthiva.local'),
    (v_u_owner_b,       'm26_ownb_' || left(v_u_owner_b::text, 8) || '@healthiva.local');

  INSERT INTO public.profiles (id, full_name, email)
  VALUES
    (v_u_owner_a,       'M26 Owner A',      'm26_owna@healthiva.local'),
    (v_u_co_owner_a,    'M26 CoOwner A',    'm26_cooa@healthiva.local'),
    (v_u_staff_a,       'M26 Staff A',      'm26_stfa@healthiva.local'),
    (v_u_other_staff_a, 'M26 OtherStaff A', 'm26_otha@healthiva.local'),
    (v_u_owner_b,       'M26 Owner B',      'm26_ownb@healthiva.local');

  INSERT INTO public.organizations (id, name, slug, primary_owner_user_id)
  VALUES
    (v_org_a, 'M26 Org A', 'm26-org-a-' || left(v_org_a::text, 8), v_u_owner_a),
    (v_org_b, 'M26 Org B', 'm26-org-b-' || left(v_org_b::text, 8), v_u_owner_b);

  INSERT INTO public.clinics (id, organization_id, name, code, is_active)
  VALUES
    (v_clinic_a1, v_org_a, 'M26 Main A1', 'MAIN', TRUE),
    (v_clinic_b1, v_org_b, 'M26 Main B1', 'MAIN', TRUE);

  INSERT INTO public.memberships (id, organization_id, user_id, status, is_primary_owner, org_authority, permission_mode, custom_permissions)
  VALUES
    (v_m_owner_a,       v_org_a, v_u_owner_a,       'active', TRUE,  'primary_owner', 'template', NULL),
    (v_m_co_owner_a,    v_org_a, v_u_co_owner_a,    'active', FALSE, 'none',          'template', NULL),
    (v_m_staff_a,       v_org_a, v_u_staff_a,       'active', FALSE, 'none',          'custom',   ARRAY['patient.import', 'patient.export']),
    (v_m_other_staff_a, v_org_a, v_u_other_staff_a, 'active', FALSE, 'none',          'custom',   ARRAY['patient.import', 'patient.export']),
    (v_m_owner_b,       v_org_b, v_u_owner_b,       'active', TRUE,  'primary_owner', 'template', NULL);

  INSERT INTO public.membership_roles (membership_id, role_id)
  VALUES
    (v_m_owner_a,       v_owner_role_id),
    (v_m_co_owner_a,    v_owner_role_id),
    (v_m_staff_a,       v_receptionist_role_id),
    (v_m_other_staff_a, v_receptionist_role_id),
    (v_m_owner_b,       v_owner_role_id);

  INSERT INTO public.membership_clinic_scopes (membership_id, clinic_id)
  VALUES
    (v_m_staff_a,       v_clinic_a1),
    (v_m_other_staff_a, v_clinic_a1);

  -- Direct call even as postgres must fail because pg_trigger_depth() < 1
  v_caught := FALSE;
  BEGIN
    PERFORM public.fn_record_patient_import_export_audit(
      v_org_a, v_u_owner_a, 'patient_import.created', 'patient_import_job', gen_random_uuid()
    );
  EXCEPTION WHEN OTHERS THEN
    v_caught := TRUE; v_errmsg := SQLERRM;
  END;
  IF NOT v_caught OR v_errmsg NOT ILIKE '%Direct invocation%' THEN
    RAISE EXCEPTION 'TEST DIRECT CALL FAILED: Expected pg_trigger_depth guard, got caught=%, msg=%', v_caught, v_errmsg;
  END IF;

  SET LOCAL ROLE service_role;

  -- 1. Direct completed-job insertion must be rejected
  v_caught := FALSE;
  BEGIN
    INSERT INTO public.patient_export_jobs (
      organization_id, clinic_id, created_by, status, completed_by
    ) VALUES (v_org_a, v_clinic_a1, v_u_owner_a, 'completed', v_u_owner_a);
  EXCEPTION WHEN OTHERS THEN
    v_caught := TRUE; v_errmsg := SQLERRM;
  END;
  IF NOT v_caught OR v_errmsg NOT ILIKE '%must start in pending status%' THEN
    RAISE EXCEPTION 'TEST 1 FAILED: Direct completed export insert must be rejected, got caught=%, msg=%', v_caught, v_errmsg;
  END IF;

  -- 2. Import creation audit (patient_import.created)
  INSERT INTO public.patient_import_jobs (
    id, organization_id, clinic_id, created_by, file_name, file_size_bytes, mime_type
  ) VALUES (
    v_imp_job_id, v_org_a, v_clinic_a1, v_u_staff_a, 'SecretPatientNames.xlsx', 2048,
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
  );

  RESET ROLE;
  SELECT actor_user_id, details_json INTO v_audit_row
  FROM public.audit_events
  WHERE organization_id = v_org_a
    AND action = 'patient_import.created'
    AND entity_type = 'patient_import_job'
    AND entity_id = v_imp_job_id;
  SET LOCAL ROLE service_role;

  IF v_audit_row.actor_user_id IS DISTINCT FROM v_u_staff_a THEN
    RAISE EXCEPTION 'TEST 2a FAILED: Expected actor v_u_staff_a, got %', v_audit_row.actor_user_id;
  END IF;
  IF v_audit_row.details_json ? 'file_name' OR v_audit_row.details_json::text ILIKE '%SecretPatientNames%' THEN
    RAISE EXCEPTION 'TEST 2b FAILED: Audit details leaked filename/PII: %', v_audit_row.details_json;
  END IF;

  -- 3. Export creation audit (patient_export.created)
  INSERT INTO public.patient_export_jobs (
    id, organization_id, clinic_id, created_by, filters_json
  ) VALUES (
    v_exp_job_id, v_org_a, v_clinic_a1, v_u_staff_a, '{}'::jsonb
  );

  -- 4. Missing completion actor (completed_by = NULL) must be rejected
  v_caught := FALSE;
  BEGIN
    UPDATE public.patient_export_jobs
    SET status = 'completed', completed_by = NULL, total_exported_rows = 5
    WHERE id = v_exp_job_id;
  EXCEPTION WHEN OTHERS THEN
    v_caught := TRUE; v_errmsg := SQLERRM;
  END;
  IF NOT v_caught OR v_errmsg NOT ILIKE '%completed_by is required%' THEN
    RAISE EXCEPTION 'TEST 4 FAILED: Missing completed_by must be rejected, got caught=%, msg=%', v_caught, v_errmsg;
  END IF;

  -- 5. Same-org & cross-org actor spoofing rejected
  v_caught := FALSE;
  BEGIN
    UPDATE public.patient_export_jobs
    SET status = 'completed', completed_by = v_u_other_staff_a, total_exported_rows = 5
    WHERE id = v_exp_job_id;
  EXCEPTION WHEN OTHERS THEN
    v_caught := TRUE; v_errmsg := SQLERRM;
  END;
  IF NOT v_caught OR v_errmsg NOT ILIKE '%not authorized to complete export job%' THEN
    RAISE EXCEPTION 'TEST 5a FAILED: Expected same-org spoofing rejection, got caught=%, msg=%', v_caught, v_errmsg;
  END IF;

  v_caught := FALSE;
  BEGIN
    UPDATE public.patient_export_jobs
    SET status = 'completed', completed_by = v_u_owner_b, total_exported_rows = 5
    WHERE id = v_exp_job_id;
  EXCEPTION WHEN OTHERS THEN
    v_caught := TRUE; v_errmsg := SQLERRM;
  END;
  IF NOT v_caught OR v_errmsg NOT ILIKE '%does not have an active membership%' THEN
    RAISE EXCEPTION 'TEST 5b FAILED: Expected cross-org spoofing rejection, got caught=%, msg=%', v_caught, v_errmsg;
  END IF;

  -- 6. Valid delegated completion by co-owner (v_u_co_owner_a) -> audit actor = v_u_co_owner_a
  UPDATE public.patient_export_jobs
  SET status = 'completed',
      file_name = 'export_test.xlsx',
      file_size_bytes = 4096,
      total_exported_rows = 12,
      completed_by = v_u_co_owner_a,
      completed_at = now()
  WHERE id = v_exp_job_id;

  RESET ROLE;
  SELECT actor_user_id, details_json INTO v_audit_row
  FROM public.audit_events
  WHERE organization_id = v_org_a
    AND action = 'patient_export.completed'
    AND entity_type = 'patient_export_job'
    AND entity_id = v_exp_job_id;
  SET LOCAL ROLE service_role;

  IF v_audit_row.actor_user_id IS DISTINCT FROM v_u_co_owner_a THEN
    RAISE EXCEPTION 'TEST 6 FAILED: Expected completed actor v_u_co_owner_a, got %', v_audit_row.actor_user_id;
  END IF;

  -- 7. Invalid terminal lifecycle transition & retry idempotency
  v_caught := FALSE;
  BEGIN
    UPDATE public.patient_export_jobs SET status = 'pending' WHERE id = v_exp_job_id;
  EXCEPTION WHEN OTHERS THEN
    v_caught := TRUE; v_errmsg := SQLERRM;
  END;
  IF NOT v_caught OR v_errmsg NOT ILIKE '%terminal export job%' THEN
    RAISE EXCEPTION 'TEST 7a FAILED: Terminal transition must be rejected, got caught=%, msg=%', v_caught, v_errmsg;
  END IF;

  UPDATE public.patient_export_jobs SET updated_at = now() WHERE id = v_exp_job_id;
  RESET ROLE;
  SELECT COUNT(*) INTO v_audit_count
  FROM public.audit_events
  WHERE organization_id = v_org_a AND action = 'patient_export.completed' AND entity_id = v_exp_job_id;
  SET LOCAL ROLE service_role;
  IF v_audit_count <> 1 THEN
    RAISE EXCEPTION 'TEST 7b FAILED: Retry update must not duplicate audit row (got %)', v_audit_count;
  END IF;

  -- 8. Branch permission revoked before completion -> rejected
  INSERT INTO public.patient_export_jobs (
    id, organization_id, clinic_id, created_by, filters_json
  ) VALUES (v_exp_job_2_id, v_org_a, v_clinic_a1, v_u_staff_a, '{}'::jsonb);

  RESET ROLE;
  DELETE FROM public.membership_clinic_scopes WHERE membership_id = v_m_staff_a AND clinic_id = v_clinic_a1;
  SET LOCAL ROLE service_role;

  v_caught := FALSE;
  BEGIN
    UPDATE public.patient_export_jobs
    SET status = 'completed', completed_by = v_u_staff_a, total_exported_rows = 1
    WHERE id = v_exp_job_2_id;
  EXCEPTION WHEN OTHERS THEN
    v_caught := TRUE; v_errmsg := SQLERRM;
  END;
  IF NOT v_caught OR v_errmsg NOT ILIKE '%not authorized for branch%' THEN
    RAISE EXCEPTION 'TEST 8 FAILED: Revoked branch scope must block completion, got caught=%, msg=%', v_caught, v_errmsg;
  END IF;

  -- 9. Export permission revoked before completion -> rejected
  INSERT INTO public.patient_export_jobs (
    id, organization_id, clinic_id, created_by, filters_json
  ) VALUES (v_exp_job_3_id, v_org_a, v_clinic_a1, v_u_other_staff_a, '{}'::jsonb);

  RESET ROLE;
  UPDATE public.memberships SET custom_permissions = ARRAY['patient.import']::text[] WHERE id = v_m_other_staff_a;
  SET LOCAL ROLE service_role;

  v_caught := FALSE;
  BEGIN
    UPDATE public.patient_export_jobs
    SET status = 'completed', completed_by = v_u_other_staff_a, total_exported_rows = 1
    WHERE id = v_exp_job_3_id;
  EXCEPTION WHEN OTHERS THEN
    v_caught := TRUE; v_errmsg := SQLERRM;
  END;
  IF NOT v_caught OR v_errmsg NOT ILIKE '%lacks patient.export permission%' THEN
    RAISE EXCEPTION 'TEST 9 FAILED: Revoked patient.export must block completion, got caught=%, msg=%', v_caught, v_errmsg;
  END IF;

  -- 10. Profile lifecycle compatibility: deleting co-owner profile cascades completed_by -> NULL
  --     without hitting terminal-immutability blocker, while keeping audit_events row!
  RESET ROLE;
  DELETE FROM public.profiles WHERE id = v_u_co_owner_a;
  SELECT completed_by INTO v_exp_completed_by FROM public.patient_export_jobs WHERE id = v_exp_job_id;
  IF v_exp_completed_by IS NOT NULL THEN
    RAISE EXCEPTION 'TEST 10 FAILED: Profile deletion must cascade completed_by to NULL (got %)', v_exp_completed_by;
  END IF;
  SELECT COUNT(*) INTO v_audit_count
  FROM public.audit_events
  WHERE organization_id = v_org_a AND action = 'patient_export.completed' AND entity_id = v_exp_job_id;
  IF v_audit_count <> 1 THEN
    RAISE EXCEPTION 'TEST 10b FAILED: Historical audit row must remain after profile deletion';
  END IF;

  -- 11. Unrelated Migration 21/23 audit events remain unaffected by partial unique index
  INSERT INTO public.audit_events (organization_id, actor_user_id, action, entity_type, entity_id, details_json)
  VALUES
    (v_org_a, v_u_owner_a, 'patient_import.validated', 'patient_import_job', v_imp_job_id, '{}'::jsonb),
    (v_org_a, v_u_owner_a, 'patient_import.validated', 'patient_import_job', v_imp_job_id, '{}'::jsonb);

  -- 12. Direct execution by anon, authenticated, and service_role must fail
  FOREACH v_errmsg IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
    v_caught := FALSE;
    BEGIN
      EXECUTE format('SET LOCAL ROLE %I', v_errmsg);
      PERFORM public.fn_record_patient_import_export_audit(
        v_org_a, v_u_owner_a, 'patient_import.created', 'patient_import_job', v_imp_job_id
      );
    EXCEPTION WHEN insufficient_privilege THEN
      v_caught := TRUE;
    END;
    RESET ROLE;
    IF NOT v_caught THEN
      RAISE EXCEPTION 'TEST 12 FAILED: Role % must be denied direct EXECUTE', v_errmsg;
    END IF;
  END LOOP;

  RAISE NOTICE '--- Section 1: All 12 Migration 26 hardened audit & lifecycle tests passed ---';
END $$;

ROLLBACK;
