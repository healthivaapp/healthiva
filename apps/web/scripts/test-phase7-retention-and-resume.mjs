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
  const password = `P7R_${crypto.randomBytes(8).toString('hex')}!`;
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
  assert.equal(pf.rows[0].orgs, 0, 'healthiva-db-testing must be empty');

  const orgId = crypto.randomUUID();
  const clinicId = crypto.randomUUID();
  const userIds = [];

  try {
    const owner = await createAuthedUser('p7r_own', 'Retention Owner');
    userIds.push(owner.id);
    const mOwn = crypto.randomUUID();

    await pgClient.query('BEGIN');
    await pgClient.query(
      'INSERT INTO public.profiles (id, full_name, email) VALUES ($1,$2,$3) ON CONFLICT (id) DO UPDATE SET full_name = EXCLUDED.full_name',
      [owner.id, 'Retention Owner', owner.email]
    );
    await pgClient.query(
      'INSERT INTO public.organizations (id, name, slug, primary_owner_user_id) VALUES ($1,$2,$3,$4)',
      [orgId, 'Retention Org', `ret-${orgId.slice(0, 8)}`, owner.id]
    );
    await pgClient.query(
      "INSERT INTO public.clinics (id, organization_id, name, code, is_active) VALUES ($1,$2,'Main','MAIN',TRUE)",
      [clinicId, orgId]
    );
    const ownerRole = (await pgClient.query("SELECT id FROM public.roles WHERE name = 'Owner' LIMIT 1")).rows[0];
    await pgClient.query(
      "INSERT INTO public.memberships (id, organization_id, user_id, status, is_primary_owner, org_authority, permission_mode) VALUES ($1,$2,$3,'active',TRUE,'primary_owner','template')",
      [mOwn, orgId, owner.id]
    );
    await pgClient.query('INSERT INTO public.membership_roles (membership_id, role_id) VALUES ($1,$2)', [mOwn, ownerRole.id]);
    await pgClient.query(
      "INSERT INTO public.subscriptions (organization_id, plan_code, status, trial_ends_at) VALUES ($1,'trial_pro','trialing',NOW()+INTERVAL '30 days') ON CONFLICT (organization_id) DO UPDATE SET status='trialing'",
      [orgId]
    );

    // Seed 3 jobs for retention test:
    // 1) Expired terminal job (35 days old)
    // 2) Non-expired terminal job (5 days old)
    // 3) Active processing job
    const expJobId = crypto.randomUUID();
    const recentJobId = crypto.randomUUID();
    const activeJobId = crypto.randomUUID();

    await pgClient.query(
      `INSERT INTO public.patient_import_jobs
        (id, organization_id, clinic_id, created_by, file_name, file_size_bytes, mime_type, status, total_rows, processed_rows, successful_rows)
       VALUES
        ($1,$4,$5,$6,'old_sensitive_file.xlsx',1024,'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet','validating',1,0,0),
        ($2,$4,$5,$6,'recent_file.xlsx',1024,'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet','validating',1,0,0),
        ($3,$4,$5,$6,'active_file.xlsx',1024,'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet','validating',1,0,0)`,
      [expJobId, recentJobId, activeJobId, orgId, clinicId, owner.id]
    );

    const expRowId = crypto.randomUUID();
    const recRowId = crypto.randomUUID();
    const actRowId = crypto.randomUUID();
    await pgClient.query(
      `INSERT INTO public.patient_import_job_rows (id, job_id, organization_id, client_row_id, row_number, status, validation_status)
       VALUES ($1,$4,$7,'r1',1,'pending','valid'),
              ($2,$5,$7,'r1',1,'pending','valid'),
              ($3,$6,$7,'r1',1,'pending','valid')`,
      [expRowId, recRowId, actRowId, expJobId, recentJobId, activeJobId, orgId]
    );
    await pgClient.query(
      `INSERT INTO public.patient_import_raw_payloads (job_row_id, job_id, organization_id, client_row_id, raw_data_json)
       VALUES ($1,$4,$7,'r1','{"full_name":"Old Patient"}'::jsonb),
              ($2,$5,$7,'r1','{"full_name":"Recent Patient"}'::jsonb),
              ($3,$6,$7,'r1','{"full_name":"Active Patient"}'::jsonb)`,
      [expRowId, recRowId, actRowId, expJobId, recentJobId, activeJobId, orgId]
    );
    await pgClient.query(
      `INSERT INTO public.patient_import_staging_rows (job_row_id, job_id, organization_id, client_row_id, validated_data_json, is_locked)
       VALUES ($1,$4,$7,'r1','{"full_name":"Old Patient"}'::jsonb,TRUE),
              ($2,$5,$7,'r1','{"full_name":"Recent Patient"}'::jsonb,TRUE),
              ($3,$6,$7,'r1','{"full_name":"Active Patient"}'::jsonb,TRUE)`,
      [expRowId, recRowId, actRowId, expJobId, recentJobId, activeJobId, orgId]
    );

    await pgClient.query(
      "UPDATE public.patient_import_jobs SET status = 'processing' WHERE id IN ($1, $2, $3)",
      [expJobId, recentJobId, activeJobId]
    );
    await pgClient.query(
      "UPDATE public.patient_import_jobs SET status = 'completed', processed_rows = 1, successful_rows = 1, completed_at = NOW() - INTERVAL '35 days' WHERE id = $1",
      [expJobId]
    );
    await pgClient.query(
      "UPDATE public.patient_import_jobs SET status = 'completed', processed_rows = 1, successful_rows = 1, completed_at = NOW() - INTERVAL '5 days' WHERE id = $1",
      [recentJobId]
    );

    // Seed clinical patient + encounter to confirm preservation
    const patId = crypto.randomUUID();
    await pgClient.query(
      "INSERT INTO public.patients (id, organization_id, primary_clinic_id, full_name, mobile, status) VALUES ($1,$2,$3,'Preserved Clinical Patient','+919877776666','active')",
      [patId, orgId, clinicId]
    );
    await pgClient.query('COMMIT');

    // 1. Trigger retention cron & verify pruning + preservation
    const cronRes = await apiFetch('/api/cron/patient-import-retention', cronSecret, { method: 'POST' });
    assert.equal(cronRes.status, 200);
    const cronJson = await cronRes.json();
    assert.equal(cronJson.prunedJobs, 1, 'Exactly 1 expired job must be pruned');

    const rawCheck = await pgClient.query('SELECT job_id, raw_data_json FROM public.patient_import_raw_payloads WHERE organization_id = $1', [orgId]);
    const stgCheck = await pgClient.query('SELECT job_id, validated_data_json FROM public.patient_import_staging_rows WHERE organization_id = $1', [orgId]);
    const jobCheck = await pgClient.query('SELECT id, file_name FROM public.patient_import_jobs WHERE organization_id = $1', [orgId]);

    assert.deepEqual(rawCheck.rows.find((r) => r.job_id === expJobId).raw_data_json, {});
    assert.deepEqual(stgCheck.rows.find((r) => r.job_id === expJobId).validated_data_json, {});
    assert.notEqual(jobCheck.rows.find((j) => j.id === expJobId).file_name, 'old_sensitive_file.xlsx');
    assert.equal(rawCheck.rows.find((r) => r.job_id === recentJobId).raw_data_json.full_name, 'Recent Patient');
    assert.equal(rawCheck.rows.find((r) => r.job_id === activeJobId).raw_data_json.full_name, 'Active Patient');

    const patStillThere = await pgClient.query('SELECT COUNT(*)::int AS cnt FROM public.patients WHERE id = $1', [patId]);
    assert.equal(patStillThere.rows[0].cnt, 1, 'Clinical patient record must be preserved');
    const auditCount = await pgClient.query('SELECT COUNT(*)::int AS cnt FROM public.audit_events WHERE organization_id = $1', [orgId]);
    assert.equal(auditCount.rows[0].cnt, 3, 'All 3 creation audit events must be retained');

    // 2. Interrupted import -> refresh/resume recovery (50 + 10 = 60)
    const buf = await buildWorkbook(clinicId, 60, 'ResumeFlow');
    const cRes = await apiFetch('/api/patients/import', owner.token, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ clinicId, fileName: 'resume_60.xlsx', fileSizeBytes: buf.length }),
    });
    assert.equal(cRes.status, 201);
    const { job: resumeJob } = await cRes.json();

    const fd = new FormData();
    fd.append('file', new Blob([buf], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }), 'resume_60.xlsx');
    assert.equal((await apiFetch(`/api/patients/import/${resumeJob.id}/rows`, owner.token, { method: 'POST', body: fd })).status, 200);
    assert.equal((await apiFetch(`/api/patients/import/${resumeJob.id}/validate`, owner.token, { method: 'POST' })).status, 200);

    // Batch 1 (50) -> interrupted
    const b1 = await apiFetch(`/api/patients/import/${resumeJob.id}/process`, owner.token, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ batchSize: 50 }),
    });
    assert.equal(b1.status, 200);
    assert.equal((await b1.json()).job.status, 'processing');

    // Simulate page refresh: reload from history + job status
    const histRes = await apiFetch('/api/patients/import?page=1&page_size=20', owner.token);
    const histJson = await histRes.json();
    const persisted = histJson.items.find((j) => j.id === resumeJob.id);
    assert.equal(persisted.status, 'processing');
    assert.equal(persisted.successfulRows, 50);

    // Resume Batch 2 (10) -> completed
    const b2 = await apiFetch(`/api/patients/import/${resumeJob.id}/process`, owner.token, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ batchSize: 50 }),
    });
    assert.equal(b2.status, 200);
    const b2Json = await b2.json();
    assert.equal(b2Json.job.status, 'completed');
    assert.equal(b2Json.job.successfulRows, 60);

    console.log('RETENTION & RESUME REGRESSION PASSED (1 pruned, 2 preserved, 60/60 resumed cleanly).');
  } finally {
    await pgClient.query('ROLLBACK').catch(() => {});
    await pgClient.query('BEGIN');
    await pgClient.query("SELECT set_config('healthiva.rbac_internal_sync', 'on', true)");
    await pgClient.query('ALTER TABLE public.clinics DISABLE TRIGGER trg_guard_main_and_last_active_branch');
    await pgClient.query('DELETE FROM public.audit_events WHERE organization_id = $1', [orgId]);
    await pgClient.query('DELETE FROM public.patient_import_jobs WHERE organization_id = $1', [orgId]);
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
    console.log('[Cleanup] Verified 0 orgs, 0 audits, 0 patients.');
  }
}

main().catch((err) => {
  console.error('RETENTION & RESUME TEST FAILED:', err);
  process.exit(1);
});
