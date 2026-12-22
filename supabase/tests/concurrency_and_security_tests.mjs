/**
 * Healthiva — Database Concurrency & Final Security Test Suite
 * File: concurrency_and_security_tests.mjs
 *
 * Target: Disposable Supabase test project ONLY (`healthiva-db-testing`).
 * Prerequisites:
 *   - Migrations 01 through 23 applied to `healthiva-db-testing`.
 *   - Empty database (0 organizations, 0 patients, 0 import/export jobs).
 *   - Node.js 18+ and `pg` package installed (`npm install pg`).
 *   - Environment variables set:
 *       $env:DATABASE_URL="postgresql://postgres.<PROJECT_REF>:<PASSWORD>@aws-0-<REGION>.pooler.supabase.com:5432/postgres"
 *       $env:TEST_PROJECT_REF="<PROJECT_REF>"
 *       $env:CONFIRM_TEST_DB="healthiva-db-testing"
 *       # Optional TLS CA path for Supabase Session Pooler:
 *       # $env:PGSSLROOTCERT="C:\path\to\prod-ca-2021.crt"
 *
 * Safety:
 *   - Verifies CONFIRM_TEST_DB === 'healthiva-db-testing' AND TEST_PROJECT_REF
 *     matches DATABASE_URL hostname or pooler username BEFORE connecting.
 *   - Never logs DATABASE_URL or passwords.
 *   - Uses synthetic test fixtures only and verifies cleanup before final pass.
 */

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import pg from 'pg';

const { Client } = pg;

const OWNER_ROLE_ID = '11111111-1111-1111-1111-111111111111';
const TRUSTED_FUNCTION_OWNERS = new Set(['postgres', 'supabase_admin']);

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function validateTargetEnvBeforeConnect() {
  if (process.env.CONFIRM_TEST_DB !== 'healthiva-db-testing') {
    throw new Error(
      'SAFETY ABORT: Set CONFIRM_TEST_DB=healthiva-db-testing before running this script.'
    );
  }

  const projectRef = (process.env.TEST_PROJECT_REF || '').trim();
  if (!projectRef) {
    throw new Error(
      'SAFETY ABORT: TEST_PROJECT_REF environment variable is required.'
    );
  }

  if (!process.env.DATABASE_URL) {
    throw new Error('SAFETY ABORT: DATABASE_URL environment variable is required.');
  }

  let parsedUrl;
  try {
    parsedUrl = new URL(process.env.DATABASE_URL);
  } catch {
    throw new Error('SAFETY ABORT: DATABASE_URL is not a valid PostgreSQL URI.');
  }

  const host = (parsedUrl.hostname || '').toLowerCase();
  const user = decodeURIComponent(parsedUrl.username || '');
  const refLower = projectRef.toLowerCase();

  const matchesDirectHost = host.includes(refLower);
  const matchesPoolerUser = user.toLowerCase().endsWith(`.${refLower}`);

  if (!matchesDirectHost && !matchesPoolerUser) {
    throw new Error(
      `SAFETY ABORT: DATABASE_URL host (${host}) / pooler user does not match TEST_PROJECT_REF (${projectRef}).`
    );
  }

  if (process.env.ALLOW_TEST_TRIGGER_CLEANUP !== 'true') {
    throw new Error(
      'SAFETY ABORT: Set ALLOW_TEST_TRIGGER_CLEANUP=true to authorize single-transaction MAIN-branch trigger disable/enable during disposable DB cleanup.'
    );
  }

  return { host, port: parsedUrl.port || '5432', projectRef };
}

function buildTlsConfig() {
  if (process.env.PGSSLMODE === 'disable') {
    return false;
  }
  const tls = { rejectUnauthorized: true };
  if (process.env.PGSSLROOTCERT) {
    tls.ca = fs.readFileSync(process.env.PGSSLROOTCERT, 'utf8');
  }
  return tls;
}

function createClient(sslConfig) {
  return new Client({
    connectionString: process.env.DATABASE_URL,
    ssl: sslConfig,
    connectionTimeoutMillis: 10000,
    query_timeout: 15000,
    statement_timeout: 15000,
    lock_timeout: 5000,
  });
}

async function applySessionTimeouts(client) {
  await client.query(`SET statement_timeout = '15s'`);
  await client.query(`SET lock_timeout = '5s'`);
}

async function verifyTargetDatabase(client, targetInfo) {
  const res = await client.query(
    'SELECT current_database() AS db_name, current_user AS db_user'
  );
  const { db_name, db_user } = res.rows[0];
  console.log(
    `[Target Verified] host=${targetInfo.host}:${targetInfo.port}, project_ref=${targetInfo.projectRef}, database=${db_name}, user=${db_user}`
  );

  // Verify Migrations 22 & 23 tables exist
  const tblCheck = await client.query(`
    SELECT COUNT(*)::int AS cnt
    FROM information_schema.tables
    WHERE table_schema = 'public'
      AND table_name IN (
        'patient_import_jobs',
        'patient_export_jobs',
        'patient_import_job_rows',
        'patient_import_raw_payloads',
        'patient_import_staging_rows',
        'patient_import_worker_tickets'
      )
  `);
  assert.equal(
    tblCheck.rows[0].cnt,
    6,
    'Migrations 22 & 23 tables not found. Apply Migrations 01-23 before running.'
  );

  // Preflight empty-database safety check
  const emptyCheck = await client.query(`
    SELECT
      (SELECT COUNT(*)::int FROM public.organizations) AS orgs,
      (SELECT COUNT(*)::int FROM public.patients) AS patients,
      (SELECT COUNT(*)::int FROM public.patient_import_jobs) AS import_jobs,
      (SELECT COUNT(*)::int FROM public.patient_export_jobs) AS export_jobs
  `);
  const counts = emptyCheck.rows[0];
  if (
    counts.orgs !== 0 ||
    counts.patients !== 0 ||
    counts.import_jobs !== 0 ||
    counts.export_jobs !== 0
  ) {
    throw new Error(
      `SAFETY ABORT: Target database is not empty (organizations=${counts.orgs}, patients=${counts.patients}, import_jobs=${counts.import_jobs}, export_jobs=${counts.export_jobs}).`
    );
  }
  console.log('[Preflight Passed] Database is empty (0 orgs, 0 patients, 0 jobs).');
}

async function setupFixtures(client) {
  const fx = {
    orgA: crypto.randomUUID(),
    orgB: crypto.randomUUID(),
    clinicA1: crypto.randomUUID(),
    clinicB1: crypto.randomUUID(),
    ownerUser: crypto.randomUUID(),
    staffUser: crypto.randomUUID(),
    orgBOwner: crypto.randomUUID(),
    memOwner: crypto.randomUUID(),
    memStaff: crypto.randomUUID(),
    memOrgBOwner: crypto.randomUUID(),
  };

  await client.query('BEGIN');
  try {
    const rolesRes = await client.query(
      `SELECT id, name FROM public.roles WHERE name IN ('Doctor', 'Receptionist')`
    );
    const recRole = rolesRes.rows.find((r) => r.name === 'Receptionist');
    assert.ok(recRole, 'Seeded Receptionist role must exist');

    await client.query(
      `INSERT INTO auth.users (id, email) VALUES ($1, $2), ($3, $4), ($5, $6)`,
      [
        fx.ownerUser,
        `conc_owner_${fx.ownerUser.slice(0, 8)}@healthiva.local`,
        fx.staffUser,
        `conc_staff_${fx.staffUser.slice(0, 8)}@healthiva.local`,
        fx.orgBOwner,
        `conc_ownerb_${fx.orgBOwner.slice(0, 8)}@healthiva.local`,
      ]
    );

    await client.query(
      `INSERT INTO public.profiles (id, full_name, email) VALUES ($1, $2, $3), ($4, $5, $6), ($7, $8, $9)`,
      [
        fx.ownerUser,
        'Conc Test Owner A',
        `conc_owner_${fx.ownerUser.slice(0, 8)}@healthiva.local`,
        fx.staffUser,
        'Conc Test Staff A',
        `conc_staff_${fx.staffUser.slice(0, 8)}@healthiva.local`,
        fx.orgBOwner,
        'Conc Test Owner B',
        `conc_ownerb_${fx.orgBOwner.slice(0, 8)}@healthiva.local`,
      ]
    );

    await client.query(
      `INSERT INTO public.organizations (id, name, slug, primary_owner_user_id)
       VALUES ($1, $2, $3, $4), ($5, $6, $7, $8)`,
      [
        fx.orgA,
        'Conc Test Org A',
        `conc-org-a-${fx.orgA.slice(0, 8)}`,
        fx.ownerUser,
        fx.orgB,
        'Conc Test Org B',
        `conc-org-b-${fx.orgB.slice(0, 8)}`,
        fx.orgBOwner,
      ]
    );

    await client.query(
      `INSERT INTO public.clinics (id, organization_id, name, code, is_active)
       VALUES ($1, $2, 'Main A1', 'MAIN', TRUE), ($3, $4, 'Main B1', 'MAIN', TRUE)`,
      [fx.clinicA1, fx.orgA, fx.clinicB1, fx.orgB]
    );

    await client.query(
      `INSERT INTO public.memberships (id, organization_id, user_id, status, permission_mode, custom_permissions)
       VALUES
         ($1, $2, $3, 'active', 'template', NULL),
         ($4, $2, $5, 'active', 'custom', ARRAY['patient.import', 'patient.export']),
         ($6, $7, $8, 'active', 'template', NULL)`,
      [fx.memOwner, fx.orgA, fx.ownerUser, fx.memStaff, fx.staffUser, fx.memOrgBOwner, fx.orgB, fx.orgBOwner]
    );

    await client.query(
      `INSERT INTO public.membership_roles (membership_id, role_id)
       VALUES ($1, $2), ($3, $4), ($5, $2)`,
      [fx.memOwner, OWNER_ROLE_ID, fx.memStaff, recRole.id, fx.memOrgBOwner]
    );

    await client.query(
      `INSERT INTO public.membership_clinic_scopes (membership_id, clinic_id) VALUES ($1, $2)`,
      [fx.memStaff, fx.clinicA1]
    );

    await client.query('COMMIT');
    console.log('[Fixtures Created] Synthetic organizations, clinics, and users committed.');
    return fx;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  }
}

async function cleanupFixtures(client, fx) {
  if (!fx) return false;
  console.log('[Cleanup] Removing synthetic test fixtures...');
  await client.query('BEGIN');
  try {
    await client.query(`DELETE FROM public.patient_import_jobs WHERE organization_id IN ($1, $2)`, [fx.orgA, fx.orgB]);
    await client.query(`DELETE FROM public.patient_export_jobs WHERE organization_id IN ($1, $2)`, [fx.orgA, fx.orgB]);
    await client.query(`DELETE FROM public.patients WHERE organization_id IN ($1, $2)`, [fx.orgA, fx.orgB]);

    // Supported Migration 09 mechanism for deleting primary owner memberships on cascade
    await client.query(`SELECT set_config('healthiva.rbac_internal_sync', 'on', true)`);

    // Migration 11 trg_guard_main_and_last_active_branch has no bypass GUC;
    // temporarily disable inside this single disposable-DB transaction and verify restoration.
    await client.query(`ALTER TABLE public.clinics DISABLE TRIGGER trg_guard_main_and_last_active_branch`);
    await client.query(`DELETE FROM public.organizations WHERE id IN ($1, $2)`, [fx.orgA, fx.orgB]);
    await client.query(`ALTER TABLE public.clinics ENABLE TRIGGER trg_guard_main_and_last_active_branch`);

    // Verify trigger is restored (tgenabled = 'O') before committing
    const trgCheck = await client.query(`
      SELECT tgenabled::text AS enabled
      FROM pg_trigger
      WHERE tgrelid = 'public.clinics'::regclass
        AND tgname = 'trg_guard_main_and_last_active_branch'
    `);
    assert.equal(trgCheck.rows.length, 1, 'trg_guard_main_and_last_active_branch must exist');
    assert.equal(trgCheck.rows[0].enabled, 'O', 'trg_guard_main_and_last_active_branch must be re-enabled');

    await client.query(`DELETE FROM auth.users WHERE id IN ($1, $2, $3)`, [
      fx.ownerUser,
      fx.staffUser,
      fx.orgBOwner,
    ]);
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  }

  const verify = await client.query(`
    SELECT
      (SELECT COUNT(*)::int FROM public.organizations WHERE id IN ($1, $2)) AS orgs,
      (SELECT COUNT(*)::int FROM public.clinics WHERE organization_id IN ($1, $2)) AS clinics,
      (SELECT COUNT(*)::int FROM public.patients WHERE organization_id IN ($1, $2)) AS patients,
      (SELECT COUNT(*)::int FROM public.patient_import_jobs WHERE organization_id IN ($1, $2)) AS import_jobs,
      (SELECT COUNT(*)::int FROM public.patient_export_jobs WHERE organization_id IN ($1, $2)) AS export_jobs,
      (SELECT COUNT(*)::int FROM public.profiles WHERE id IN ($3, $4, $5)) AS profiles,
      (SELECT COUNT(*)::int FROM auth.users WHERE id IN ($3, $4, $5)) AS auth_users
  `, [fx.orgA, fx.orgB, fx.ownerUser, fx.staffUser, fx.orgBOwner]);
  const c = verify.rows[0];
  assert.equal(c.orgs, 0, `Cleanup verification failed: organizations=${c.orgs}`);
  assert.equal(c.clinics, 0, `Cleanup verification failed: clinics=${c.clinics}`);
  assert.equal(c.patients, 0, `Cleanup verification failed: patients=${c.patients}`);
  assert.equal(c.import_jobs, 0, `Cleanup verification failed: import_jobs=${c.import_jobs}`);
  assert.equal(c.export_jobs, 0, `Cleanup verification failed: export_jobs=${c.export_jobs}`);
  assert.equal(c.profiles, 0, `Cleanup verification failed: profiles=${c.profiles}`);
  assert.equal(c.auth_users, 0, `Cleanup verification failed: auth_users=${c.auth_users}`);
  console.log('[Cleanup Complete] Verified 0 synthetic orgs, clinics, patients, jobs, profiles, and auth.users.');
  return true;
}

async function expectInsufficientPrivilege(client, roleName, sql, params = []) {
  await client.query('BEGIN');
  try {
    await client.query(`SET LOCAL ROLE ${roleName}`);
    await assert.rejects(client.query(sql, params), { code: '42501' });
  } finally {
    await client.query('ROLLBACK').catch(() => {});
  }
}

async function createValidatingJobWithRows(client, orgId, clinicId, actorId, rowCount, fileName) {
  const jobId = crypto.randomUUID();
  await client.query(
    `INSERT INTO public.patient_import_jobs
       (id, organization_id, clinic_id, created_by, file_name, file_size_bytes, mime_type, status, total_rows)
     VALUES ($1, $2, $3, $4, $5, 1024, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'validating', $6)`,
    [jobId, orgId, clinicId, actorId, fileName, rowCount]
  );

  const rowIds = [];
  for (let i = 1; i <= rowCount; i++) {
    const rowId = crypto.randomUUID();
    rowIds.push(rowId);
    await client.query(
      `INSERT INTO public.patient_import_job_rows (id, job_id, organization_id, client_row_id, row_number, validation_status)
       VALUES ($1, $2, $3, $4, $5, 'valid')`,
      [rowId, jobId, orgId, `row-${i}`, i]
    );
    await client.query(
      `INSERT INTO public.patient_import_raw_payloads (job_row_id, job_id, organization_id, client_row_id, raw_data_json)
       VALUES ($1, $2, $3, $4, $5::jsonb)`,
      [rowId, jobId, orgId, `row-${i}`, JSON.stringify({ full_name: `Test Patient ${i}` })]
    );
    await client.query(
      `INSERT INTO public.patient_import_staging_rows (job_row_id, job_id, organization_id, client_row_id, validated_data_json, is_locked)
       VALUES ($1, $2, $3, $4, $5::jsonb, TRUE)`,
      [rowId, jobId, orgId, `row-${i}`, JSON.stringify({ full_name: `Test Patient ${i}` })]
    );
  }
  return { jobId, rowIds };
}

async function runTests() {
  const targetInfo = validateTargetEnvBeforeConnect();
  const sslConfig = buildTlsConfig();

  const adminClient = createClient(sslConfig);
  const connA = createClient(sslConfig);
  const connB = createClient(sslConfig);
  let fx = null;
  let cleanupDone = false;

  try {
    await Promise.all([adminClient.connect(), connA.connect(), connB.connect()]);
    await Promise.all([
      applySessionTimeouts(adminClient),
      applySessionTimeouts(connA),
      applySessionTimeouts(connB),
    ]);

    await verifyTargetDatabase(adminClient, targetInfo);
    fx = await setupFixtures(adminClient);

    // ========================================================================
    // TASK 1: CONCURRENCY TESTS
    // ========================================================================

    // 1.1 Concurrent staging insertion vs. validation completion
    console.log('Running Test 1.1: Concurrent staging insertion vs. validation completion...');
    const j1Id = crypto.randomUUID();
    const j1r1 = crypto.randomUUID();
    const j1r2 = crypto.randomUUID();
    await adminClient.query(
      `INSERT INTO public.patient_import_jobs (id, organization_id, clinic_id, created_by, file_name, file_size_bytes, mime_type, status, total_rows)
       VALUES ($1, $2, $3, $4, 'conc_gate.xlsx', 512, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'validating', 2)`,
      [j1Id, fx.orgA, fx.clinicA1, fx.ownerUser]
    );
    await adminClient.query(
      `INSERT INTO public.patient_import_job_rows (id, job_id, organization_id, client_row_id, row_number, validation_status, import_error)
       VALUES
         ($1, $3, $4, 'r-1', 1, 'valid', NULL),
         ($2, $3, $4, 'r-2', 2, 'invalid', 'ROW_VALIDATION_FAILED')`,
      [j1r1, j1r2, j1Id, fx.orgA]
    );
    await adminClient.query(
      `INSERT INTO public.patient_import_staging_rows (job_row_id, job_id, organization_id, client_row_id, validated_data_json, is_locked)
       VALUES ($1, $2, $3, 'r-1', '{"full_name":"Gate Patient 1"}'::jsonb, TRUE)`,
      [j1r1, j1Id, fx.orgA]
    );

    await connA.query('BEGIN');
    await connA.query(`SELECT public.fn_complete_patient_import_validation($1, $2, $3)`, [
      j1Id,
      fx.orgA,
      fx.ownerUser,
    ]);

    let connBSettled = false;
    const connBInsertPromise = connB
      .query(
        `INSERT INTO public.patient_import_staging_rows (job_row_id, job_id, organization_id, client_row_id, validated_data_json, is_locked)
         VALUES ($1, $2, $3, 'r-2', '{"full_name":"Race Inject"}'::jsonb, TRUE)`,
        [j1r2, j1Id, fx.orgA]
      )
      .then(
        () => ({ ok: true }),
        (err) => ({ ok: false, err })
      )
      .finally(() => {
        connBSettled = true;
      });

    await sleep(300);
    assert.equal(connBSettled, false, 'Conn B staging insert must block on FOR SHARE lock while Conn A validates');
    await connA.query('COMMIT');
    const connBResult = await connBInsertPromise;
    assert.equal(connBResult.ok, false, 'Conn B staging insert must fail after validation closes');
    assert.match(connBResult.err.message, /validation gate is closed/i);
    console.log('  PASS 1.1');

    // 1.2 Two workers attempting to acquire the same import lease
    console.log('Running Test 1.2: Concurrent lease acquisition race...');
    const [leaseResA, leaseResB] = await Promise.allSettled([
      connA.query(`SELECT public.fn_acquire_patient_import_lease($1, $2, $3, 'worker-A', 60) AS res`, [
        j1Id,
        fx.orgA,
        fx.clinicA1,
      ]),
      connB.query(`SELECT public.fn_acquire_patient_import_lease($1, $2, $3, 'worker-B', 60) AS res`, [
        j1Id,
        fx.orgA,
        fx.clinicA1,
      ]),
    ]);
    const fulfilled = [leaseResA, leaseResB].filter((r) => r.status === 'fulfilled');
    const rejected = [leaseResA, leaseResB].filter((r) => r.status === 'rejected');
    assert.equal(fulfilled.length, 1, 'Exactly one worker should acquire the lease');
    assert.equal(rejected.length, 1, 'Exactly one worker should be rejected');
    assert.match(rejected[0].reason.message, /Active lease currently held by worker/i);

    const lease1 = fulfilled[0].value.rows[0].res;
    const winnerWorker = lease1.worker_id;
    const loserWorker = winnerWorker === 'worker-A' ? 'worker-B' : 'worker-A';

    const t1Res = await adminClient.query(
      `SELECT public.fn_issue_patient_import_worker_ticket($1, $2, $3, $4, $5, $6, $7, 60) AS res`,
      [j1Id, fx.orgA, fx.clinicA1, fx.ownerUser, winnerWorker, lease1.lease_token, lease1.fencing_version]
    );
    const ticket1 = t1Res.rows[0].res;
    console.log('  PASS 1.2');

    // 1.3 Expired lease takeover + 1.4 Old worker rejection after fencing change
    console.log('Running Tests 1.3 & 1.4: Expired lease takeover & stale fencing rejection...');
    await adminClient.query(
      `UPDATE public.patient_import_jobs SET lease_expires_at = CLOCK_TIMESTAMP() - INTERVAL '5 seconds' WHERE id = $1`,
      [j1Id]
    );

    const takeoverRes = await connB.query(
      `SELECT public.fn_acquire_patient_import_lease($1, $2, $3, $4, 60) AS res`,
      [j1Id, fx.orgA, fx.clinicA1, loserWorker]
    );
    const lease2 = takeoverRes.rows[0].res;
    assert.equal(Number(lease2.fencing_version), 2, 'Fencing version must increment to 2 on takeover');

    await assert.rejects(
      connA.query(
        `SELECT public.fn_process_patient_import_batch($1, $2, $3, $4, $5, $6, $7, $8, 50)`,
        [
          j1Id,
          fx.orgA,
          fx.clinicA1,
          fx.ownerUser,
          winnerWorker,
          lease1.lease_token,
          lease1.fencing_version,
          ticket1.ticket_id,
        ]
      ),
      /Worker mismatch|Lease token mismatch|Fencing token stale/i
    );
    console.log('  PASS 1.3 & 1.4');

    // 1.5 Concurrent batch execution without duplicate patients
    console.log('Running Test 1.5: Concurrent batch execution without duplicate patients...');
    const { jobId: j2Id } = await createValidatingJobWithRows(
      adminClient,
      fx.orgA,
      fx.clinicA1,
      fx.ownerUser,
      10,
      'conc_batch.xlsx'
    );
    await adminClient.query(`SELECT public.fn_complete_patient_import_validation($1, $2, $3)`, [
      j2Id,
      fx.orgA,
      fx.ownerUser,
    ]);
    const j2Lease = (
      await adminClient.query(
        `SELECT public.fn_acquire_patient_import_lease($1, $2, $3, 'worker-batch', 60) AS res`,
        [j2Id, fx.orgA, fx.clinicA1]
      )
    ).rows[0].res;
    const j2T1 = (
      await adminClient.query(
        `SELECT public.fn_issue_patient_import_worker_ticket($1, $2, $3, $4, 'worker-batch', $5, $6, 60) AS res`,
        [j2Id, fx.orgA, fx.clinicA1, fx.ownerUser, j2Lease.lease_token, j2Lease.fencing_version]
      )
    ).rows[0].res;
    const j2T2 = (
      await adminClient.query(
        `SELECT public.fn_issue_patient_import_worker_ticket($1, $2, $3, $4, 'worker-batch', $5, $6, 60) AS res`,
        [j2Id, fx.orgA, fx.clinicA1, fx.ownerUser, j2Lease.lease_token, j2Lease.fencing_version]
      )
    ).rows[0].res;

    const [b1, b2] = await Promise.all([
      connA.query(
        `SELECT public.fn_process_patient_import_batch($1, $2, $3, $4, 'worker-batch', $5, $6, $7, 5) AS res`,
        [j2Id, fx.orgA, fx.clinicA1, fx.ownerUser, j2Lease.lease_token, j2Lease.fencing_version, j2T1.ticket_id]
      ),
      connB.query(
        `SELECT public.fn_process_patient_import_batch($1, $2, $3, $4, 'worker-batch', $5, $6, $7, 5) AS res`,
        [j2Id, fx.orgA, fx.clinicA1, fx.ownerUser, j2Lease.lease_token, j2Lease.fencing_version, j2T2.ticket_id]
      ),
    ]);
    assert.equal(b1.rows[0].res.batch_success + b2.rows[0].res.batch_success, 10);

    const j2Patients = await adminClient.query(
      `SELECT COUNT(DISTINCT patient_id)::int AS cnt FROM public.patient_import_job_rows WHERE job_id = $1 AND status = 'imported'`,
      [j2Id]
    );
    assert.equal(j2Patients.rows[0].cnt, 10, 'All 10 patients must be unique without duplicates');
    console.log('  PASS 1.5');

    // 1.6 Ticket replay prevention + 1.7 Cancellation during active batch + 1.8 Counter consistency
    console.log('Running Tests 1.6, 1.7 & 1.8: Ticket replay, concurrent cancellation & counter consistency...');
    const { jobId: j3Id } = await createValidatingJobWithRows(
      adminClient,
      fx.orgA,
      fx.clinicA1,
      fx.ownerUser,
      4,
      'conc_cancel.xlsx'
    );
    await adminClient.query(`SELECT public.fn_complete_patient_import_validation($1, $2, $3)`, [
      j3Id,
      fx.orgA,
      fx.ownerUser,
    ]);
    const j3Lease = (
      await adminClient.query(
        `SELECT public.fn_acquire_patient_import_lease($1, $2, $3, 'worker-c', 60) AS res`,
        [j3Id, fx.orgA, fx.clinicA1]
      )
    ).rows[0].res;
    const j3T1 = (
      await adminClient.query(
        `SELECT public.fn_issue_patient_import_worker_ticket($1, $2, $3, $4, 'worker-c', $5, $6, 60) AS res`,
        [j3Id, fx.orgA, fx.clinicA1, fx.ownerUser, j3Lease.lease_token, j3Lease.fencing_version]
      )
    ).rows[0].res;
    const j3T2 = (
      await adminClient.query(
        `SELECT public.fn_issue_patient_import_worker_ticket($1, $2, $3, $4, 'worker-c', $5, $6, 60) AS res`,
        [j3Id, fx.orgA, fx.clinicA1, fx.ownerUser, j3Lease.lease_token, j3Lease.fencing_version]
      )
    ).rows[0].res;

    await adminClient.query(
      `SELECT public.fn_process_patient_import_batch($1, $2, $3, $4, 'worker-c', $5, $6, $7, 2)`,
      [j3Id, fx.orgA, fx.clinicA1, fx.ownerUser, j3Lease.lease_token, j3Lease.fencing_version, j3T1.ticket_id]
    );
    await assert.rejects(
      adminClient.query(
        `SELECT public.fn_process_patient_import_batch($1, $2, $3, $4, 'worker-c', $5, $6, $7, 2)`,
        [j3Id, fx.orgA, fx.clinicA1, fx.ownerUser, j3Lease.lease_token, j3Lease.fencing_version, j3T1.ticket_id]
      ),
      /Replay attack prevented/i
    );

    await connA.query('BEGIN');
    await connA.query(
      `SELECT public.fn_process_patient_import_batch($1, $2, $3, $4, 'worker-c', $5, $6, $7, 1)`,
      [j3Id, fx.orgA, fx.clinicA1, fx.ownerUser, j3Lease.lease_token, j3Lease.fencing_version, j3T2.ticket_id]
    );

    let cancelSettled = false;
    const cancelPromise = connB
      .query(`SELECT public.fn_cancel_patient_import_job($1, $2, $3, 'USER_CANCELLED') AS res`, [
        j3Id,
        fx.orgA,
        fx.ownerUser,
      ])
      .finally(() => {
        cancelSettled = true;
      });

    await sleep(300);
    assert.equal(cancelSettled, false, 'Concurrent cancel must wait for active batch lock');
    await connA.query('COMMIT');
    const cancelRes = (await cancelPromise).rows[0].res;
    assert.equal(cancelRes.cancelled, true);
    assert.equal(cancelRes.skipped_rows, 1);

    const j3State = (
      await adminClient.query(
        `SELECT status, total_rows, processed_rows, successful_rows, failed_rows, skipped_rows
         FROM public.patient_import_jobs WHERE id = $1`,
        [j3Id]
      )
    ).rows[0];
    assert.equal(j3State.status, 'cancelled');
    assert.equal(j3State.total_rows, 4);
    assert.equal(j3State.processed_rows, 4);
    assert.equal(j3State.successful_rows, 3);
    assert.equal(j3State.failed_rows, 0);
    assert.equal(j3State.skipped_rows, 1);
    console.log('  PASS 1.6, 1.7 & 1.8');

    // ========================================================================
    // TASK 2: REMAINING SECURITY TESTS
    // ========================================================================
    console.log('Running Task 2 Security Tests...');
    const { jobId: j4Id } = await createValidatingJobWithRows(
      adminClient,
      fx.orgA,
      fx.clinicA1,
      fx.staffUser,
      2,
      'sec_test.xlsx'
    );
    await adminClient.query(`SELECT public.fn_complete_patient_import_validation($1, $2, $3)`, [
      j4Id,
      fx.orgA,
      fx.staffUser,
    ]);
    const j4Lease = (
      await adminClient.query(
        `SELECT public.fn_acquire_patient_import_lease($1, $2, $3, 'worker-sec', 60) AS res`,
        [j4Id, fx.orgA, fx.clinicA1]
      )
    ).rows[0].res;
    const j4T1 = (
      await adminClient.query(
        `SELECT public.fn_issue_patient_import_worker_ticket($1, $2, $3, $4, 'worker-sec', $5, $6, 60) AS res`,
        [j4Id, fx.orgA, fx.clinicA1, fx.staffUser, j4Lease.lease_token, j4Lease.fencing_version]
      )
    ).rows[0].res;

    // 2.1 Invalid audience rejection
    await adminClient.query(
      `UPDATE public.patient_import_worker_tickets SET audience = 'wrong:audience' WHERE ticket_id = $1`,
      [j4T1.ticket_id]
    );
    await assert.rejects(
      adminClient.query(
        `SELECT public.fn_process_patient_import_batch($1, $2, $3, $4, 'worker-sec', $5, $6, $7, 50)`,
        [j4Id, fx.orgA, fx.clinicA1, fx.staffUser, j4Lease.lease_token, j4Lease.fencing_version, j4T1.ticket_id]
      ),
      /credentials or audience do not match/i
    );
    await adminClient.query(
      `UPDATE public.patient_import_worker_tickets SET audience = 'healthiva:patient_import' WHERE ticket_id = $1`,
      [j4T1.ticket_id]
    );

    // 2.2 Permission revocation during import
    await adminClient.query(
      `UPDATE public.memberships SET custom_permissions = ARRAY['patient.register'] WHERE id = $1`,
      [fx.memStaff]
    );
    await assert.rejects(
      adminClient.query(
        `SELECT public.fn_process_patient_import_batch($1, $2, $3, $4, 'worker-sec', $5, $6, $7, 50)`,
        [j4Id, fx.orgA, fx.clinicA1, fx.staffUser, j4Lease.lease_token, j4Lease.fencing_version, j4T1.ticket_id]
      ),
      /permission patient\.import was revoked/i
    );
    await adminClient.query(
      `UPDATE public.memberships SET custom_permissions = ARRAY['patient.import', 'patient.export'] WHERE id = $1`,
      [fx.memStaff]
    );

    // 2.3 Membership suspension & branch scope removal
    await adminClient.query(`UPDATE public.memberships SET status = 'suspended' WHERE id = $1`, [fx.memStaff]);
    await assert.rejects(
      adminClient.query(
        `SELECT public.fn_process_patient_import_batch($1, $2, $3, $4, 'worker-sec', $5, $6, $7, 50)`,
        [j4Id, fx.orgA, fx.clinicA1, fx.staffUser, j4Lease.lease_token, j4Lease.fencing_version, j4T1.ticket_id]
      ),
      /membership is no longer active/i
    );
    await adminClient.query(`UPDATE public.memberships SET status = 'active' WHERE id = $1`, [fx.memStaff]);

    await adminClient.query(
      `DELETE FROM public.membership_clinic_scopes WHERE membership_id = $1 AND clinic_id = $2`,
      [fx.memStaff, fx.clinicA1]
    );
    await assert.rejects(
      adminClient.query(
        `SELECT public.fn_process_patient_import_batch($1, $2, $3, $4, 'worker-sec', $5, $6, $7, 50)`,
        [j4Id, fx.orgA, fx.clinicA1, fx.staffUser, j4Lease.lease_token, j4Lease.fencing_version, j4T1.ticket_id]
      ),
      /branch scope for clinic .* was revoked/i
    );
    await adminClient.query(
      `INSERT INTO public.membership_clinic_scopes (membership_id, clinic_id) VALUES ($1, $2)`,
      [fx.memStaff, fx.clinicA1]
    );

    // 2.4 Lease renewal, lease release & unused ticket revocation
    const renewRes = (
      await adminClient.query(
        `SELECT public.fn_renew_patient_import_lease($1, $2, 'worker-sec', $3, $4, 120) AS res`,
        [j4Id, fx.orgA, j4Lease.lease_token, j4Lease.fencing_version]
      )
    ).rows[0].res;
    assert.equal(renewRes.renewed, true);

    const releaseRes = (
      await adminClient.query(
        `SELECT public.fn_release_patient_import_lease($1, $2, 'worker-sec', $3, $4) AS released`,
        [j4Id, fx.orgA, j4Lease.lease_token, j4Lease.fencing_version]
      )
    ).rows[0].released;
    assert.equal(releaseRes, true);

    const ticketRow = (
      await adminClient.query(`SELECT revoked_at FROM public.patient_import_worker_tickets WHERE ticket_id = $1`, [
        j4T1.ticket_id,
      ])
    ).rows[0];
    assert.ok(ticketRow.revoked_at !== null, 'Unused ticket must be revoked on lease release');

    // 2.5 SECURITY DEFINER ownership & search_path
    const secDefRes = await adminClient.query(`
      SELECT p.proname, p.prosecdef, r.rolname AS owner_name, p.proconfig
      FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
      JOIN pg_roles r ON r.oid = p.proowner
      WHERE n.nspname = 'public'
        AND p.proname IN (
          'fn_member_has_org_authority', 'fn_member_has_permission',
          'fn_complete_patient_import_validation', 'fn_acquire_patient_import_lease',
          'fn_issue_patient_import_worker_ticket', 'fn_renew_patient_import_lease',
          'fn_release_patient_import_lease', 'fn_cancel_patient_import_job',
          'fn_process_patient_import_batch', 'fn_prune_patient_import_retention'
        )
    `);
    assert.equal(secDefRes.rows.length, 10);
    for (const row of secDefRes.rows) {
      assert.equal(row.prosecdef, true, `${row.proname} must be SECURITY DEFINER`);
      assert.ok(
        TRUSTED_FUNCTION_OWNERS.has(row.owner_name),
        `${row.proname} owner (${row.owner_name}) is not in approved trusted roles`
      );
      assert.ok(row.proconfig?.includes('search_path=public, pg_temp'), `${row.proname} must fix search_path`);
    }

    // 2.6 Independent authenticated & anon access restriction checks (separate transactions!)
    for (const roleName of ['authenticated', 'anon']) {
      await expectInsufficientPrivilege(connA, roleName, 'SELECT 1 FROM public.patient_import_jobs LIMIT 1');
      await expectInsufficientPrivilege(connA, roleName, 'SELECT 1 FROM public.patient_import_staging_rows LIMIT 1');
      await expectInsufficientPrivilege(
        connA,
        roleName,
        'SELECT public.fn_member_has_permission($1, $2)',
        [fx.memOwner, 'patient.import']
      );
      await expectInsufficientPrivilege(
        connA,
        roleName,
        'SELECT public.fn_process_patient_import_batch(NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, 10)'
      );
    }

    // 2.7 Cross-organization & branch isolation
    await assert.rejects(
      adminClient.query(
        `INSERT INTO public.patient_import_jobs (organization_id, clinic_id, created_by, file_name, file_size_bytes, mime_type)
         VALUES ($1, $2, $3, 'iso.xlsx', 100, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')`,
        [fx.orgA, fx.clinicB1, fx.ownerUser]
      ),
      /does not belong to organization/i
    );
    await assert.rejects(
      adminClient.query(
        `INSERT INTO public.patient_export_jobs (organization_id, clinic_id, created_by) VALUES ($1, NULL, $2)`,
        [fx.orgA, fx.staffUser]
      ),
      /Organization-wide export/i
    );
    console.log('  PASS Task 2 Security Tests');

    // Roll back any open transactions before cleanup, then run and verify cleanup
    await Promise.allSettled([
      connA.query('ROLLBACK').catch(() => {}),
      connB.query('ROLLBACK').catch(() => {}),
      adminClient.query('ROLLBACK').catch(() => {}),
    ]);
    cleanupDone = await cleanupFixtures(adminClient, fx);
    assert.equal(cleanupDone, true, 'Cleanup must succeed before final pass');

    console.log('\nALL CONCURRENCY AND SECURITY TESTS PASSED AND CLEANED UP.');
  } finally {
    await Promise.allSettled([
      connA.query('ROLLBACK').catch(() => {}),
      connB.query('ROLLBACK').catch(() => {}),
      adminClient.query('ROLLBACK').catch(() => {}),
    ]);
    if (!cleanupDone && fx) {
      await cleanupFixtures(adminClient, fx).catch((err) => {
        console.error('Cleanup error:', err.message);
      });
    }
    await Promise.allSettled([adminClient.end(), connA.end(), connB.end()]);
  }
}

runTests().catch((err) => {
  console.error('TEST SUITE FAILED:', err.message);
  process.exit(1);
});
