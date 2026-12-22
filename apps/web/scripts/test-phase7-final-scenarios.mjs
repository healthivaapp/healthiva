import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createClient } from '@supabase/supabase-js';
import ExcelJS from 'exceljs';
import pg from 'pg';

const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
const dbUrl = process.env.TEST_DATABASE_URL;
const cronSecret = process.env.CRON_SECRET || 'phase7_test_cron_secret';
const BASE_URL = 'http://127.0.0.1:3005';

assert.ok(supabaseUrl?.includes('bzpsuiktsemwtzqcetdx'), 'Must target healthiva-db-testing');
assert.ok(anonKey && serviceRoleKey && dbUrl?.includes('bzpsuiktsemwtzqcetdx'));

const admin = createClient(supabaseUrl, serviceRoleKey, {
  auth: { autoRefreshToken: false, persistSession: false },
});

const pgClient = new pg.Client({
  connectionString: dbUrl,
  ssl: { rejectUnauthorized: false },
});

async function createAuthedUser(prefix, name) {
  const email = `${prefix}_${crypto.randomBytes(4).toString('hex')}@healthiva.test`;
  const password = `P7_${crypto.randomBytes(8).toString('hex')}!`;
  const { data: created, error: cErr } = await admin.auth.admin.createUser({
    email,
    password,
    email_confirm: true,
    user_metadata: { full_name: name },
  });
  assert.ifError(cErr);
  const client = createClient(supabaseUrl, anonKey, {
    auth: { autoRefreshToken: false, persistSession: false },
  });
  const { data: signedIn, error: sErr } = await client.auth.signInWithPassword({ email, password });
  assert.ifError(sErr);
  return { id: created.user.id, email, token: signedIn.session.access_token };
}

async function apiFetch(path, token, init = {}) {
  return fetch(`${BASE_URL}${path}`, {
    ...init,
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(init.headers || {}),
    },
  });
}

async function buildWorkbook(clinicId, rowCount, prefix) {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Patients');
  ws.addRow(['Full Name *', 'Mobile Number']);
  for (let i = 1; i <= rowCount; i++) {
    ws.addRow([`${prefix} Patient ${i}`, `98${String(i).padStart(8, '0')}`]);
  }
  const meta = wb.addWorksheet('_HealthivaMeta', { state: 'veryHidden' });
  meta.getCell('A1').value = JSON.stringify({
    schemaVersion: 1,
    clinicId,
    formDefinitionId: null,
    formVersionId: null,
    versionNumber: 0,
    columns: [
      { colIndex: 1, header: 'Full Name *', fieldKey: 'full_name', isStandard: true, fieldType: 'text' },
      { colIndex: 2, header: 'Mobile Number', fieldKey: 'mobile', isStandard: true, fieldType: 'phone' },
    ],
  });
  return Buffer.from(await wb.xlsx.writeBuffer());
}

async function main() {
  await pgClient.connect();
  const pf = await pgClient.query('SELECT COUNT(*)::int AS orgs FROM public.organizations');
  assert.equal(pf.rows[0].orgs, 0, 'healthiva-db-testing must be empty before Phase 7 tests');

  const orgId = crypto.randomUUID();
  const clinicMain = crypto.randomUUID();
  const clinicSec = crypto.randomUUID();
  const userIds = [];

  try {
    const owner = await createAuthedUser('p7_own', 'P7 Owner');
    const staff = await createAuthedUser('p7_stf', 'P7 Staff');
    userIds.push(owner.id, staff.id);

    const mOwn = crypto.randomUUID();
    const mStf = crypto.randomUUID();

    await pgClient.query('BEGIN');
    await pgClient.query(
      'INSERT INTO public.profiles (id, full_name, email) VALUES ($1,$2,$3),($4,$5,$6) ON CONFLICT (id) DO UPDATE SET full_name = EXCLUDED.full_name',
      [owner.id, 'P7 Owner', owner.email, staff.id, 'P7 Staff', staff.email]
    );
    await pgClient.query(
      'INSERT INTO public.organizations (id, name, slug, primary_owner_user_id) VALUES ($1,$2,$3,$4)',
      [orgId, 'P7 Org', `p7-${orgId.slice(0, 8)}`, owner.id]
    );
    await pgClient.query(
      "INSERT INTO public.clinics (id, organization_id, name, code, is_active) VALUES ($1,$2,'Main','MAIN',TRUE),($3,$2,'Branch 2','BR2',TRUE)",
      [clinicMain, orgId, clinicSec]
    );
    const rolesRes = await pgClient.query("SELECT id, name FROM public.roles WHERE name IN ('Owner', 'Receptionist')");
    const ownerRole = rolesRes.rows.find((r) => r.name === 'Owner');
    const recepRole = rolesRes.rows.find((r) => r.name === 'Receptionist');

    await pgClient.query(
      `INSERT INTO public.memberships (id, organization_id, user_id, status, is_primary_owner, org_authority, permission_mode, custom_permissions)
       VALUES ($1,$2,$3,'active',TRUE,'primary_owner','template',NULL),
              ($4,$2,$5,'active',FALSE,'none','custom',ARRAY['patient.import','patient.export'])`,
      [mOwn, orgId, owner.id, mStf, staff.id]
    );
    await pgClient.query(
      'INSERT INTO public.membership_roles (membership_id, role_id) VALUES ($1,$2),($3,$4)',
      [mOwn, ownerRole.id, mStf, recepRole.id]
    );
    await pgClient.query(
      'INSERT INTO public.membership_clinic_scopes (membership_id, clinic_id) VALUES ($1,$2),($1,$3)',
      [mStf, clinicMain, clinicSec]
    );
    await pgClient.query(
      "INSERT INTO public.subscriptions (organization_id, plan_code, status, trial_ends_at) VALUES ($1,'trial_pro','trialing',NOW()+INTERVAL '30 days') ON CONFLICT (organization_id) DO UPDATE SET status='trialing'",
      [orgId]
    );
    await pgClient.query('COMMIT');

    // 1. Interrupted import -> partial cancellation preserves imported rows
    const buf1 = await buildWorkbook(clinicMain, 60, 'CancelTest');
    const j1Res = await apiFetch('/api/patients/import', staff.token, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ clinicId: clinicMain, fileName: 'cancel_60.xlsx', fileSizeBytes: buf1.length }),
    });
    assert.equal(j1Res.status, 201);
    const { job: job1 } = await j1Res.json();

    const fd1 = new FormData();
    fd1.append('file', new Blob([buf1], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }), 'cancel_60.xlsx');
    assert.equal((await apiFetch(`/api/patients/import/${job1.id}/rows`, staff.token, { method: 'POST', body: fd1 })).status, 200);
    assert.equal((await apiFetch(`/api/patients/import/${job1.id}/validate`, staff.token, { method: 'POST' })).status, 200);

    const p1 = await apiFetch(`/api/patients/import/${job1.id}/process`, staff.token, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ batchSize: 50 }),
    });
    assert.equal(p1.status, 200);
    const p1Json = await p1.json();
    assert.equal(p1Json.job.status, 'processing');
    assert.equal(p1Json.job.successfulRows, 50);

    const cancelRes = await apiFetch(`/api/patients/import/${job1.id}/cancel`, staff.token, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reasonCode: 'USER_CANCELLED' }),
    });
    assert.equal(cancelRes.status, 200);
    const { job: cancelledJob } = await cancelRes.json();
    assert.equal(cancelledJob.status, 'cancelled');
    assert.equal(cancelledJob.successfulRows, 50);

    const patCountRes = await pgClient.query('SELECT COUNT(*)::int AS cnt FROM public.patients WHERE organization_id = $1', [orgId]);
    assert.equal(patCountRes.rows[0].cnt, 50, 'Partial cancellation must preserve already-imported 50 patients');

    // 2. Regenerated export download authorization & clinic.is_active enforcement
    const expCreate = await apiFetch('/api/patients/export', staff.token, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ filters: { clinicId: clinicSec, status: 'all' } }),
    });
    assert.equal(expCreate.status, 201);
    const { job: expJob } = await expCreate.json();

    assert.equal((await apiFetch(`/api/patients/export/${expJob.id}/download`, staff.token)).status, 200);

    // Deactivate clinicSec -> regenerated download must return 403
    await pgClient.query('UPDATE public.clinics SET is_active = FALSE WHERE id = $1', [clinicSec]);
    assert.equal((await apiFetch(`/api/patients/export/${expJob.id}/download`, staff.token)).status, 403, 'Inactive clinic must block regenerated export download');
    await pgClient.query('UPDATE public.clinics SET is_active = TRUE WHERE id = $1', [clinicSec]);

    // 3. Permission revocation mid-import & mid-export
    const buf2 = await buildWorkbook(clinicMain, 60, 'RevokeTest');
    const j2Res = await apiFetch('/api/patients/import', staff.token, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ clinicId: clinicMain, fileName: 'revoke_60.xlsx', fileSizeBytes: buf2.length }),
    });
    const { job: job2 } = await j2Res.json();
    const fd2 = new FormData();
    fd2.append('file', new Blob([buf2], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }), 'revoke_60.xlsx');
    assert.equal((await apiFetch(`/api/patients/import/${job2.id}/rows`, staff.token, { method: 'POST', body: fd2 })).status, 200);
    assert.equal((await apiFetch(`/api/patients/import/${job2.id}/validate`, staff.token, { method: 'POST' })).status, 200);
    assert.equal((await apiFetch(`/api/patients/import/${job2.id}/process`, staff.token, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ batchSize: 50 }) })).status, 200);

    // Revoke both patient.import and patient.export mid-processing
    await pgClient.query('UPDATE public.memberships SET custom_permissions = ARRAY[]::text[] WHERE id = $1', [mStf]);
    assert.equal((await apiFetch(`/api/patients/import/${job2.id}/process`, staff.token, { method: 'POST' })).status, 403, 'Revoked permission must block batch resume');
    assert.equal((await apiFetch(`/api/patients/export/${expJob.id}/download`, staff.token)).status, 403, 'Revoked permission must block regenerated export');

    // 4. Retention Cron Endpoint auth & execution
    assert.equal((await apiFetch('/api/cron/patient-import-retention', null, { method: 'POST' })).status, 401);
    const cronOk = await apiFetch('/api/cron/patient-import-retention', cronSecret, { method: 'POST' });
    assert.equal(cronOk.status, 200);
    const cronJson = await cronOk.json();
    assert.equal(cronJson.success, true);
    assert.equal(cronJson.retentionDays, 30);

    console.log('PHASE 7 FINAL SCENARIOS PASSED (partial cancel 50, permission revocation 403, inactive clinic 403, retention cron 401/200).');
  } finally {
    await pgClient.query('ROLLBACK').catch(() => {});
    await pgClient.query('BEGIN');
    await pgClient.query("SELECT set_config('healthiva.rbac_internal_sync', 'on', true)");
    await pgClient.query('ALTER TABLE public.clinics DISABLE TRIGGER trg_guard_main_and_last_active_branch');
    await pgClient.query('DELETE FROM public.audit_events WHERE organization_id = $1', [orgId]);
    await pgClient.query('DELETE FROM public.patient_import_jobs WHERE organization_id = $1', [orgId]);
    await pgClient.query('DELETE FROM public.patient_export_jobs WHERE organization_id = $1', [orgId]);
    await pgClient.query('DELETE FROM public.patients WHERE organization_id = $1', [orgId]);
    await pgClient.query('DELETE FROM public.memberships WHERE organization_id = $1', [orgId]);
    await pgClient.query('DELETE FROM public.organizations WHERE id = $1', [orgId]);
    await pgClient.query('ALTER TABLE public.clinics ENABLE TRIGGER trg_guard_main_and_last_active_branch');
    const verify = await pgClient.query(
      'SELECT (SELECT COUNT(*)::int FROM public.organizations) AS orgs, (SELECT COUNT(*)::int FROM public.audit_events) AS audits, (SELECT COUNT(*)::int FROM public.patients) AS patients'
    );
    assert.deepEqual(verify.rows[0], { orgs: 0, audits: 0, patients: 0 });
    await pgClient.query('COMMIT');
    for (const uid of userIds) {
      await admin.auth.admin.deleteUser(uid);
    }
    await pgClient.end();
    console.log('[Cleanup] Phase 7 cleanup verified (0 orgs, 0 audits, 0 patients).');
  }
}

main().catch((err) => {
  console.error('PHASE 7 TEST FAILED:', err);
  process.exit(1);
});
