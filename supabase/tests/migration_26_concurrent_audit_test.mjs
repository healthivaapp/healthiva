/**
 * Healthiva — Migration 26 Concurrent Audit Idempotency Test
 * File: supabase/tests/migration_26_concurrent_audit_test.mjs
 *
 * Uses two independent PostgreSQL sessions (connA as Owner, connB as Staff)
 * against `healthiva-db-testing` to verify concurrent export completion
 * preserves the winning completion actor and records exactly 1 audit event.
 */

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import pg from 'pg';

const EXPECTED_REF = 'bzpsuiktsemwtzqcetdx';
const testDbUrl = process.env.TEST_DATABASE_URL || '';

if (process.env.CONFIRM_TEST_DB !== 'healthiva-db-testing' || process.env.TEST_PROJECT_REF !== EXPECTED_REF) {
  console.error('ABORTED: CONFIRM_TEST_DB=healthiva-db-testing and TEST_PROJECT_REF=bzpsuiktsemwtzqcetdx are required.');
  process.exit(1);
}

let parsedUrl;
try {
  parsedUrl = new URL(testDbUrl);
} catch {
  console.error('ABORTED: Valid TEST_DATABASE_URL is required.');
  process.exit(1);
}
if (
  !decodeURIComponent(parsedUrl.username).includes(`.${EXPECTED_REF}`) ||
  !parsedUrl.hostname.endsWith('.pooler.supabase.com') ||
  parsedUrl.port !== '5432'
) {
  console.error('ABORTED: TEST_DATABASE_URL must target the bzpsuiktsemwtzqcetdx Session Pooler on port 5432.');
  process.exit(1);
}

const clientCfg = {
  connectionString: testDbUrl,
  ssl: { rejectUnauthorized: false },
  connectionTimeoutMillis: 10000,
  statement_timeout: 20000,
};

async function main() {
  const admin = new pg.Client(clientCfg);
  const connA = new pg.Client(clientCfg);
  const connB = new pg.Client(clientCfg);

  const orgId = crypto.randomUUID();
  const clinicId = crypto.randomUUID();
  const ownerId = crypto.randomUUID();
  const staffId = crypto.randomUUID();
  const ownerMemId = crypto.randomUUID();
  const staffMemId = crypto.randomUUID();
  const expJobId = crypto.randomUUID();
  let fixturesCreated = false;

  await admin.connect();
  await connA.connect();
  await connB.connect();

  try {
    const pf = await admin.query(
      'SELECT (SELECT COUNT(*)::int FROM public.organizations) AS orgs, (SELECT COUNT(*)::int FROM public.patient_export_jobs) AS jobs'
    );
    assert.deepEqual(pf.rows[0], { orgs: 0, jobs: 0 }, 'Testing database must be empty before running concurrency test');

    fixturesCreated = true;
    await admin.query('BEGIN');
    await admin.query('INSERT INTO auth.users (id, email) VALUES ($1, $2), ($3, $4)', [
      ownerId,
      `m26_conc_own_${ownerId.slice(0, 8)}@healthiva.local`,
      staffId,
      `m26_conc_stf_${staffId.slice(0, 8)}@healthiva.local`,
    ]);
    await admin.query('INSERT INTO public.profiles (id, full_name, email) VALUES ($1, $2, $3), ($4, $5, $6)', [
      ownerId,
      'M26 Concurrency Owner',
      'm26_conc_own@healthiva.local',
      staffId,
      'M26 Concurrency Staff',
      'm26_conc_stf@healthiva.local',
    ]);
    await admin.query(
      'INSERT INTO public.organizations (id, name, slug, primary_owner_user_id) VALUES ($1, $2, $3, $4)',
      [orgId, 'M26 Conc Org', `m26-conc-${orgId.slice(0, 8)}`, ownerId]
    );
    await admin.query(
      "INSERT INTO public.clinics (id, organization_id, name, code, is_active) VALUES ($1, $2, 'Main', 'MAIN', TRUE)",
      [clinicId, orgId]
    );
    await admin.query(
      `INSERT INTO public.memberships (id, organization_id, user_id, status, is_primary_owner, org_authority, permission_mode, custom_permissions)
       VALUES
         ($1, $2, $3, 'active', TRUE, 'primary_owner', 'template', NULL),
         ($4, $2, $5, 'active', FALSE, 'none', 'custom', ARRAY['patient.export'])`,
      [ownerMemId, orgId, ownerId, staffMemId, staffId]
    );
    await admin.query(
      `INSERT INTO public.membership_roles (membership_id, role_id)
       SELECT $1::uuid, '11111111-1111-1111-1111-111111111111'::uuid
       UNION ALL
       (SELECT $2::uuid, id FROM public.roles WHERE name = 'Receptionist' LIMIT 1)`,
      [ownerMemId, staffMemId]
    );
    await admin.query(
      'INSERT INTO public.membership_clinic_scopes (membership_id, clinic_id) VALUES ($1, $2)',
      [staffMemId, clinicId]
    );
    await admin.query(
      "INSERT INTO public.patient_export_jobs (id, organization_id, clinic_id, created_by, status) VALUES ($1, $2, $3, $4, 'pending')",
      [expJobId, orgId, clinicId, staffId]
    );
    await admin.query('COMMIT');

    const completeQuery = `
      UPDATE public.patient_export_jobs
      SET status = 'completed', completed_by = $2, total_exported_rows = 5, completed_at = now()
      WHERE id = $1 AND status <> 'completed'
    `;
    const runSession = async (conn, actorId) => {
      await conn.query('BEGIN');
      await conn.query('SET LOCAL ROLE service_role');
      const res = await conn.query(completeQuery, [expJobId, actorId]);
      await conn.query('COMMIT');
      return res.rowCount;
    };

    const results = await Promise.all([runSession(connA, ownerId), runSession(connB, staffId)]);
    const totalUpdated = results[0] + results[1];
    assert.equal(totalUpdated, 1, `Expected exactly 1 concurrent session to win, got ${JSON.stringify(results)}`);

    const jobRes = await admin.query('SELECT status, completed_by FROM public.patient_export_jobs WHERE id = $1', [expJobId]);
    assert.equal(jobRes.rows[0].status, 'completed');

    const auditRes = await admin.query(
      "SELECT actor_user_id FROM public.audit_events WHERE organization_id = $1 AND action = 'patient_export.completed' AND entity_id = $2",
      [orgId, expJobId]
    );
    assert.equal(auditRes.rows.length, 1, 'Expected exactly 1 patient_export.completed audit row under concurrency');
    assert.equal(
      auditRes.rows[0].actor_user_id,
      jobRes.rows[0].completed_by,
      'Audit actor_user_id must match winning completed_by'
    );

    console.log('CONCURRENT AUDIT IDEMPOTENCY TEST PASSED.');
  } finally {
    await connA.query('ROLLBACK').catch(() => {});
    await connB.query('ROLLBACK').catch(() => {});
    await admin.query('ROLLBACK').catch(() => {});
    if (fixturesCreated) {
      try {
        await admin.query('BEGIN');
        await admin.query("SELECT set_config('healthiva.rbac_internal_sync', 'on', true)");
        await admin.query('ALTER TABLE public.clinics DISABLE TRIGGER trg_guard_main_and_last_active_branch');
        await admin.query('DELETE FROM public.audit_events WHERE organization_id = $1', [orgId]);
        await admin.query('DELETE FROM public.patient_export_jobs WHERE organization_id = $1', [orgId]);
        await admin.query('DELETE FROM public.memberships WHERE organization_id = $1', [orgId]);
        await admin.query('DELETE FROM public.organizations WHERE id = $1', [orgId]);
        await admin.query('DELETE FROM auth.users WHERE id = ANY($1)', [[ownerId, staffId]]);
        await admin.query('ALTER TABLE public.clinics ENABLE TRIGGER trg_guard_main_and_last_active_branch');
        const trig = await admin.query(
          "SELECT tgenabled FROM pg_trigger WHERE tgname = 'trg_guard_main_and_last_active_branch' AND tgrelid = 'public.clinics'::regclass"
        );
        assert.equal(trig.rows[0]?.tgenabled, 'O');
        await admin.query('COMMIT');
      } catch (cleanupErr) {
        await admin.query('ROLLBACK').catch(() => {});
        console.error('CLEANUP WARNING:', cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr));
      }
    }
    await Promise.all([admin.end(), connA.end(), connB.end()]);
  }
}

main().catch((err) => {
  console.error('CONCURRENT AUDIT TEST FAILED:', err instanceof Error ? err.message : String(err));
  process.exit(1);
});
