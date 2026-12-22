-- ============================================================================
-- Migration 27 Rollback-Only Integration Tests (Run AFTER applying Migration 27)
-- ============================================================================
-- Covers:
--   1. Successful regenerated download audit persistence
--   2. Separate download requests (distinct download_request_id) -> 2 rows
--   3. Retry idempotency (same download_request_id, same actor & rows) -> 1 row
--   4. Conflicting download_request_id (actor mismatch or row count mismatch) -> P0001
--   5. Row count > 25000 rejected -> P0001
--   6. Revoked patient.export permission rejected -> P0001
--   7. Execution privileges (anon/authenticated denied, service_role allowed)
-- ============================================================================

BEGIN;

DO $$
DECLARE
  v_owner_id   UUID := gen_random_uuid();
  v_staff_id   UUID := gen_random_uuid();
  v_org_id     UUID := gen_random_uuid();
  v_clinic_id  UUID := gen_random_uuid();
  v_m_own_id   UUID := gen_random_uuid();
  v_m_stf_id   UUID := gen_random_uuid();
  v_owner_role UUID := '11111111-1111-1111-1111-111111111111'::uuid;
  v_recep_role UUID;
  v_job_id     UUID;
  v_req1       UUID := gen_random_uuid();
  v_req2       UUID := gen_random_uuid();
  v_a1         UUID;
  v_a1_retry   UUID;
  v_a2         UUID;
  v_cnt        INT;
BEGIN
  -- Verify function privileges
  IF has_function_privilege('anon', 'public.fn_record_patient_export_regenerated_download(uuid, uuid, uuid, integer, uuid)', 'EXECUTE')
     OR has_function_privilege('authenticated', 'public.fn_record_patient_export_regenerated_download(uuid, uuid, uuid, integer, uuid)', 'EXECUTE') THEN
    RAISE EXCEPTION 'Security test failed: anon/authenticated must NOT execute fn_record_patient_export_regenerated_download';
  END IF;
  IF NOT has_function_privilege('service_role', 'public.fn_record_patient_export_regenerated_download(uuid, uuid, uuid, integer, uuid)', 'EXECUTE') THEN
    RAISE EXCEPTION 'Security test failed: service_role must execute fn_record_patient_export_regenerated_download';
  END IF;

  INSERT INTO auth.users (id, instance_id, aud, role, email, encrypted_password, email_confirmed_at, created_at, updated_at)
  VALUES
    (v_owner_id, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'm27_own@test.local', 'hash', NOW(), NOW(), NOW()),
    (v_staff_id, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'm27_stf@test.local', 'hash', NOW(), NOW(), NOW());

  INSERT INTO public.profiles (id, full_name, email)
  VALUES (v_owner_id, 'M27 Owner', 'm27_own@test.local'), (v_staff_id, 'M27 Staff', 'm27_stf@test.local')
  ON CONFLICT (id) DO UPDATE SET full_name = EXCLUDED.full_name;

  INSERT INTO public.organizations (id, name, slug, primary_owner_user_id)
  VALUES (v_org_id, 'M27 Org', 'm27-org-' || LEFT(v_org_id::text, 8), v_owner_id);

  INSERT INTO public.clinics (id, organization_id, name, code, is_active)
  VALUES (v_clinic_id, v_org_id, 'Main', 'MAIN', TRUE);

  SELECT id INTO v_recep_role FROM public.roles WHERE name = 'Receptionist' LIMIT 1;

  INSERT INTO public.memberships (id, organization_id, user_id, status, is_primary_owner, org_authority, permission_mode, custom_permissions)
  VALUES
    (v_m_own_id, v_org_id, v_owner_id, 'active', TRUE, 'primary_owner', 'template', NULL),
    (v_m_stf_id, v_org_id, v_staff_id, 'active', FALSE, 'none', 'custom', ARRAY['patient.export']);

  INSERT INTO public.membership_roles (membership_id, role_id)
  VALUES (v_m_own_id, v_owner_role), (v_m_stf_id, v_recep_role);

  INSERT INTO public.membership_clinic_scopes (membership_id, clinic_id)
  VALUES (v_m_stf_id, v_clinic_id);

  INSERT INTO public.patient_export_jobs (organization_id, clinic_id, created_by, status)
  VALUES (v_org_id, v_clinic_id, v_staff_id, 'pending')
  RETURNING id INTO v_job_id;

  UPDATE public.patient_export_jobs
  SET status = 'completed', completed_by = v_staff_id, total_exported_rows = 12
  WHERE id = v_job_id;

  -- Test 1: Successful regenerated download
  v_a1 := public.fn_record_patient_export_regenerated_download(v_org_id, v_staff_id, v_job_id, 12, v_req1);

  -- Test 2: Retry idempotency (same request ID, same actor & row count)
  v_a1_retry := public.fn_record_patient_export_regenerated_download(v_org_id, v_staff_id, v_job_id, 12, v_req1);
  IF v_a1 IS DISTINCT FROM v_a1_retry THEN
    RAISE EXCEPTION 'Retry idempotency failed: expected same audit ID';
  END IF;

  -- Test 3: Separate download request (new request ID) creates distinct audit row
  v_a2 := public.fn_record_patient_export_regenerated_download(v_org_id, v_owner_id, v_job_id, 12, v_req2);
  SELECT COUNT(*)::int INTO v_cnt
  FROM public.audit_events
  WHERE entity_id = v_job_id AND action = 'patient_export.regenerated_download';
  IF v_cnt <> 2 THEN
    RAISE EXCEPTION 'Expected 2 distinct regenerated_download audit rows, got %', v_cnt;
  END IF;

  -- Test 4: Conflicting download_request_id (actor mismatch) rejected
  BEGIN
    PERFORM public.fn_record_patient_export_regenerated_download(v_org_id, v_owner_id, v_job_id, 12, v_req1);
    RAISE EXCEPTION 'Expected actor mismatch failure';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM NOT LIKE '%Conflicting download_request_id%' THEN
      RAISE;
    END IF;
  END;

  -- Test 5: Conflicting download_request_id (row count mismatch) rejected
  BEGIN
    PERFORM public.fn_record_patient_export_regenerated_download(v_org_id, v_staff_id, v_job_id, 99, v_req1);
    RAISE EXCEPTION 'Expected row count mismatch failure';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM NOT LIKE '%Conflicting download_request_id%' THEN
      RAISE;
    END IF;
  END;

  -- Test 6: Row count > 25000 rejected
  BEGIN
    PERFORM public.fn_record_patient_export_regenerated_download(v_org_id, v_staff_id, v_job_id, 25001, gen_random_uuid());
    RAISE EXCEPTION 'Expected >25000 limit failure';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM NOT LIKE '%25000%' THEN
      RAISE;
    END IF;
  END;

  -- Test 7: Revoked patient.export permission rejected
  UPDATE public.memberships SET custom_permissions = ARRAY[]::text[] WHERE id = v_m_stf_id;
  BEGIN
    PERFORM public.fn_record_patient_export_regenerated_download(v_org_id, v_staff_id, v_job_id, 12, gen_random_uuid());
    RAISE EXCEPTION 'Expected revoked permission failure';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM NOT LIKE '%lacks patient.export permission%' THEN
      RAISE;
    END IF;
  END;
END $$;

ROLLBACK;
