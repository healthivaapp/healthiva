-- ============================================================================
-- Healthiva — Recovery Cleanup Script (healthiva-db-testing ONLY)
-- File: recovery_cleanup_healthiva_db_testing.sql
--
-- WARNING:
--   Execute ONLY against the disposable `healthiva-db-testing` database.
--   NEVER execute against the production or primary Healthiva database.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- STEP 1: INSPECT & VERIFY SYNTHETIC RECORDS BEFORE DELETING ANYTHING
-- ----------------------------------------------------------------------------
SELECT id, name, slug, primary_owner_user_id, created_at
FROM public.organizations
WHERE slug LIKE 'conc-org-%';

SELECT id, email, created_at
FROM auth.users
WHERE email LIKE 'conc_%@healthiva.local';

SELECT
  (SELECT COUNT(*) FROM public.organizations) AS total_orgs,
  (SELECT COUNT(*) FROM public.clinics) AS total_clinics,
  (SELECT COUNT(*) FROM public.patients) AS total_patients,
  (SELECT COUNT(*) FROM public.patient_import_jobs) AS total_import_jobs,
  (SELECT COUNT(*) FROM public.patient_export_jobs) AS total_export_jobs,
  (SELECT COUNT(*) FROM public.profiles) AS total_profiles,
  (SELECT COUNT(*) FROM auth.users WHERE email LIKE 'conc_%@healthiva.local') AS synthetic_auth_users;

-- ----------------------------------------------------------------------------
-- STEP 2: TRANSACTIONAL RECOVERY CLEANUP (SYNTHETIC RECORDS ONLY)
-- ----------------------------------------------------------------------------
BEGIN;

-- Safety guard: abort if any non-synthetic organization exists
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM public.organizations WHERE slug NOT LIKE 'conc-org-%'
  ) THEN
    RAISE EXCEPTION 'SAFETY ABORT: Non-synthetic organizations detected. Refusing cleanup.';
  END IF;
END $$;

-- 1. Delete synthetic import/export jobs and patients
DELETE FROM public.patient_import_jobs
WHERE organization_id IN (SELECT id FROM public.organizations WHERE slug LIKE 'conc-org-%');

DELETE FROM public.patient_export_jobs
WHERE organization_id IN (SELECT id FROM public.organizations WHERE slug LIKE 'conc-org-%');

DELETE FROM public.patients
WHERE organization_id IN (SELECT id FROM public.organizations WHERE slug LIKE 'conc-org-%');

-- 2. Use supported Migration 09 GUC for cascading primary-owner membership deletion
SELECT set_config('healthiva.rbac_internal_sync', 'on', true);

-- 3. Temporarily disable Migration 11 MAIN-branch guard inside this transaction only
ALTER TABLE public.clinics DISABLE TRIGGER trg_guard_main_and_last_active_branch;

DELETE FROM public.organizations
WHERE slug LIKE 'conc-org-%';

ALTER TABLE public.clinics ENABLE TRIGGER trg_guard_main_and_last_active_branch;

-- 4. Verify trigger restoration before committing
DO $$
DECLARE
  v_enabled CHAR;
BEGIN
  SELECT tgenabled INTO v_enabled
  FROM pg_trigger
  WHERE tgrelid = 'public.clinics'::regclass
    AND tgname = 'trg_guard_main_and_last_active_branch';

  IF v_enabled IS DISTINCT FROM 'O' THEN
    RAISE EXCEPTION 'CRITICAL: trg_guard_main_and_last_active_branch was not restored (tgenabled=%)', v_enabled;
  END IF;
END $$;

-- 5. Delete synthetic auth.users (cascades to public.profiles)
DELETE FROM auth.users
WHERE email LIKE 'conc_%@healthiva.local';

COMMIT;

-- ----------------------------------------------------------------------------
-- STEP 3: POST-CLEANUP VERIFICATION
-- ----------------------------------------------------------------------------
SELECT
  (SELECT COUNT(*) FROM public.organizations) AS organizations,
  (SELECT COUNT(*) FROM public.clinics) AS clinics,
  (SELECT COUNT(*) FROM public.patients) AS patients,
  (SELECT COUNT(*) FROM public.patient_import_jobs) AS import_jobs,
  (SELECT COUNT(*) FROM public.patient_export_jobs) AS export_jobs,
  (SELECT COUNT(*) FROM public.profiles) AS profiles,
  (SELECT COUNT(*) FROM auth.users WHERE email LIKE 'conc_%@healthiva.local') AS synthetic_auth_users,
  (SELECT tgenabled FROM pg_trigger WHERE tgrelid = 'public.clinics'::regclass AND tgname = 'trg_guard_main_and_last_active_branch') AS main_branch_trigger_state;
