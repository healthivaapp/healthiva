/**
 * Healthiva Phase 4.2 — Remaining Live HTTP Gap Tests (healthiva-db-testing ONLY)
 *
 * Covers ONLY genuinely untested live HTTP scenarios:
 *   1. Cross-branch duplicate detection for branch-restricted staff + `import_anyway`.
 *   2. Resumable batch processing (55 rows: batch 1 = 50, resume batch 2 = 5).
 *   3. Historical + active dynamic fields in live Excel export.
 *   4. Exact audit_events counts + 0-row cleanup verification.
 */

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createClient } from '@supabase/supabase-js';
import ExcelJS from 'exceljs';
import pg from 'pg';

const EXPECTED_REF = 'bzpsuiktsemwtzqcetdx';
const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL || '';
const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || '';
const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY || '';
const testDbUrl = process.env.TEST_DATABASE_URL || '';
const baseUrl = (process.env.TEST_BASE_URL || 'http://127.0.0.1:3005').replace(/\/+$/, '');

assert.equal(process.env.CONFIRM_TEST_DB, 'healthiva-db-testing');
assert.equal(process.env.TEST_PROJECT_REF, EXPECTED_REF);
assert.ok(supabaseUrl.startsWith(`https://${EXPECTED_REF}.supabase.co`));

const parsedDb = new URL(testDbUrl);
assert.ok(decodeURIComponent(parsedDb.username).includes(`.${EXPECTED_REF}`));
assert.ok(parsedDb.hostname.endsWith('.pooler.supabase.com'));
assert.equal(parsedDb.port, '5432');

const admin = createClient(supabaseUrl, serviceKey, {
  auth: { autoRefreshToken: false, persistSession: false },
});

const pgCfg = {
  connectionString: testDbUrl,
  ssl: { rejectUnauthorized: false },
  connectionTimeoutMillis: 10000,
  statement_timeout: 30000,
};

async function apiFetch(path, token, init = {}) {
  const headers = new Headers(init.headers || {});
  if (token) headers.set('Authorization', `Bearer ${token}`);
  return fetch(`${baseUrl}${path}`, { ...init, headers });
}

async function createAuthedUser(prefix, name) {
  const email = `${prefix}.${crypto.randomBytes(4).toString('hex')}@healthiva-test.local`;
  const password = `TestPass!${crypto.randomBytes(8).toString('hex')}`;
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

async function buildWorkbookBuffer(headers, rows) {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Patients');
  ws.addRow(headers);
  for (const r of rows) ws.addRow(r);
  return Buffer.from(await wb.xlsx.writeBuffer());
}

async function main() {
  const orgId = crypto.randomUUID();
  const clinicA1 = crypto.randomUUID();
  const clinicA2 = crypto.randomUUID();
  const formDefId = crypto.randomUUID();
  const v1Id = crypto.randomUUID();
  const v2Id = crypto.randomUUID();
  const existingPatId = crypto.randomUUID();
  const createdUserIds = [];
  let fixturesCreated = false;

  const pgClient = new pg.Client(pgCfg);
  await pgClient.connect();

  try {
    const pf = await pgClient.query('SELECT COUNT(*)::int AS orgs FROM public.organizations');
    assert.equal(pf.rows[0].orgs, 0, 'Database must be empty before gap tests');

    fixturesCreated = true;
    const owner = await createAuthedUser('p42_gap_own', 'Gap Owner');
    const recep = await createAuthedUser('p42_gap_rec', 'Gap Recep');
    createdUserIds.push(owner.id, recep.id);

    await pgClient.query('BEGIN');
    await pgClient.query(
      'INSERT INTO public.profiles (id, full_name, email) VALUES ($1, $2, $3), ($4, $5, $6) ON CONFLICT (id) DO NOTHING',
      [owner.id, 'Gap Owner', owner.email, recep.id, 'Gap Recep', recep.email]
    );
    await pgClient.query(
      'INSERT INTO public.organizations (id, name, slug, primary_owner_user_id) VALUES ($1, $2, $3, $4)',
      [orgId, 'Gap Org', `gap-org-${orgId.slice(0, 8)}`, owner.id]
    );
    await pgClient.query(
      "INSERT INTO public.clinics (id, organization_id, name, code, is_active) VALUES ($1, $2, 'Main A1', 'MAIN', TRUE), ($3, $2, 'Branch A2', 'BR2', TRUE)",
      [clinicA1, orgId, clinicA2]
    );
    const rolesRes = await pgClient.query("SELECT id, name FROM public.roles WHERE name IN ('Owner', 'Receptionist')");
    const ownerRole = rolesRes.rows.find((r) => r.name === 'Owner');
    const recepRole = rolesRes.rows.find((r) => r.name === 'Receptionist');
    const mOwn = crypto.randomUUID();
    const mRec = crypto.randomUUID();
    await pgClient.query(
      `INSERT INTO public.memberships (id, organization_id, user_id, status, is_primary_owner, org_authority, permission_mode, custom_permissions)
       VALUES ($1, $2, $3, 'active', TRUE, 'primary_owner', 'template', NULL),
              ($4, $2, $5, 'active', FALSE, 'none', 'custom', ARRAY['patient.import'])`,
      [mOwn, orgId, owner.id, mRec, recep.id]
    );
    await pgClient.query(
      'INSERT INTO public.membership_roles (membership_id, role_id) VALUES ($1, $2), ($3, $4)',
      [mOwn, ownerRole.id, mRec, recepRole.id]
    );
    // Receptionist scoped ONLY to clinicA1 (NOT clinicA2)
    await pgClient.query(
      'INSERT INTO public.membership_clinic_scopes (membership_id, clinic_id) VALUES ($1, $2)',
      [mRec, clinicA1]
    );

    // Seed historical v1 form snapshot & active v2 form snapshot
    const v1Schema = [
      {
        id: crypto.randomUUID(),
        field_key: 'legacy_allergy',
        label: 'Legacy Allergy',
        field_type: 'text',
        widget_type: 'default',
        is_required: false,
        is_searchable: false,
        is_hidden: false,
        display_order: 1,
        options: [],
        validation_rules: {},
      },
    ];
    const v2Schema = [
      {
        id: crypto.randomUUID(),
        field_key: 'blood_group',
        label: 'Blood Group',
        field_type: 'single_select',
        widget_type: 'dropdown',
        is_required: false,
        is_searchable: false,
        is_hidden: false,
        display_order: 1,
        options: [{ id: 'opt_o_pos', label: 'O+' }],
        validation_rules: {},
      },
    ];
    await pgClient.query(
      "INSERT INTO public.form_definitions (id, organization_id, entity_type, form_key, title, status, current_version_number) VALUES ($1, $2, 'patient', 'patient_default', 'Patient Form', 'published', 2)",
      [formDefId, orgId]
    );
    await pgClient.query(
      'INSERT INTO public.form_version_snapshots (id, form_definition_id, organization_id, version_number, base_schema, branch_schemas) VALUES ($1, $2, $3, 1, $4::jsonb, $5::jsonb), ($6, $2, $3, 2, $7::jsonb, $8::jsonb)',
      [
        v1Id,
        formDefId,
        orgId,
        JSON.stringify(v1Schema),
        JSON.stringify({ [clinicA1]: v1Schema }),
        v2Id,
        JSON.stringify(v2Schema),
        JSON.stringify({ [clinicA1]: v2Schema }),
      ]
    );
    await pgClient.query(
      'UPDATE public.form_definitions SET current_version_id = $1 WHERE id = $2',
      [v2Id, formDefId]
    );

    // Seed 1 historical patient in clinicA2 (different branch!) with v1 dynamic field
    await pgClient.query(
      "INSERT INTO public.patients (id, organization_id, primary_clinic_id, full_name, mobile, status, form_version_id, custom_fields) VALUES ($1, $2, $3, 'Cross Branch Patient', '+919811112222', 'active', $4, $5::jsonb)",
      [existingPatId, orgId, clinicA2, v1Id, JSON.stringify({ legacy_allergy: 'Penicillin' })]
    );
    await pgClient.query('COMMIT');

    // 1. Cross-branch duplicate detection + `import_anyway` by branch-restricted Receptionist
    const dupBuf = await buildWorkbookBuffer(
      ['Full Name *', 'Mobile Number', 'Blood Group'],
      [['Cross Branch Patient', '9811112222', 'O+']]
    );
    const cRes = await apiFetch('/api/patients/import', recep.token, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ clinicId: clinicA1, fileName: 'cross_branch.xlsx', fileSizeBytes: dupBuf.length }),
    });
    assert.equal(cRes.status, 201);
    const { job: dupJob } = await cRes.json();

    const fdDup = new FormData();
    fdDup.append('file', new Blob([dupBuf], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }), 'cross_branch.xlsx');
    const upDup = await apiFetch(`/api/patients/import/${dupJob.id}/rows`, recep.token, { method: 'POST', body: fdDup });
    assert.equal(upDup.status, 200);
    const upDupJson = await upDup.json();
    assert.equal(upDupJson.duplicateWarningCount, 1, 'Branch-restricted staff must detect duplicate from clinicA2');

    const rowsRes = await apiFetch(`/api/patients/import/${dupJob.id}/rows?page=1&page_size=10`, recep.token);
    const rowsJson = await rowsRes.json();
    const clientRowId = rowsJson.items[0].clientRowId;

    const decRes = await apiFetch(`/api/patients/import/${dupJob.id}/duplicates`, recep.token, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ decisions: [{ clientRowId, decision: 'import_anyway' }] }),
    });
    assert.equal(decRes.status, 200);

    const valRes = await apiFetch(`/api/patients/import/${dupJob.id}/validate`, recep.token, { method: 'POST' });
    assert.equal(valRes.status, 200);

    const procRes = await apiFetch(`/api/patients/import/${dupJob.id}/process`, recep.token, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ batchSize: 50 }),
    });
    assert.equal(procRes.status, 200);
    const procJson = await procRes.json();
    assert.equal(procJson.job.status, 'completed');
    assert.equal(procJson.job.successfulRows, 1);

    // 2. Resumable batch processing (55 rows: batch 1 = 50 -> processing, resume batch 2 = 5 -> completed)
    const rows55 = Array.from({ length: 55 }, (_, i) => [
      `Resume Patient ${i + 1}`,
      `950000${String(i + 1).padStart(4, '0')}`,
      'O+',
    ]);
    const buf55 = await buildWorkbookBuffer(['Full Name *', 'Mobile Number', 'Blood Group'], rows55);
    const rCreate = await apiFetch('/api/patients/import', owner.token, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ clinicId: clinicA1, fileName: 'resume_55.xlsx', fileSizeBytes: buf55.length }),
    });
    assert.equal(rCreate.status, 201);
    const { job: resJob } = await rCreate.json();

    const fd55 = new FormData();
    fd55.append('file', new Blob([buf55], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }), 'resume_55.xlsx');
    assert.equal((await apiFetch(`/api/patients/import/${resJob.id}/rows`, owner.token, { method: 'POST', body: fd55 })).status, 200);
    assert.equal((await apiFetch(`/api/patients/import/${resJob.id}/validate`, owner.token, { method: 'POST' })).status, 200);

    // Batch 1 (50 rows) -> still processing!
    const b1Res = await apiFetch(`/api/patients/import/${resJob.id}/process`, owner.token, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ batchSize: 50 }),
    });
    assert.equal(b1Res.status, 200);
    const b1Json = await b1Res.json();
    assert.equal(b1Json.job.status, 'processing');
    assert.equal(b1Json.job.processedRows, 50);

    // Resume Batch 2 (remaining 5 rows) -> completed with 55!
    const b2Res = await apiFetch(`/api/patients/import/${resJob.id}/process`, owner.token, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ batchSize: 50 }),
    });
    assert.equal(b2Res.status, 200);
    const b2Json = await b2Res.json();
    assert.equal(b2Json.job.status, 'completed');
    assert.equal(b2Json.job.successfulRows, 55);

    // 3. Historical + active dynamic fields in org-wide export
    const expRes = await apiFetch('/api/patients/export', owner.token, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ filters: {} }),
    });
    assert.equal(expRes.status, 201);
    const { job: expJob } = await expRes.json();

    const dlRes = await apiFetch(`/api/patients/export/${expJob.id}/download`, owner.token);
    assert.equal(dlRes.status, 200);
    const expWb = new ExcelJS.Workbook();
    await expWb.xlsx.load(Buffer.from(await dlRes.arrayBuffer()));
    const sheet = expWb.getWorksheet('Patients');
    const headers = sheet.getRow(1).values;
    const legacyColIdx = headers.findIndex((h) => String(h) === 'Legacy Allergy');
    const bloodColIdx = headers.findIndex((h) => String(h) === 'Blood Group');
    assert.ok(legacyColIdx > 0, 'Historical dynamic field column (Legacy Allergy) missing in export');
    assert.ok(bloodColIdx > 0, 'Active dynamic field column (Blood Group) missing in export');
    assert.equal(sheet.rowCount, 58, 'Expected 1 header + 57 patients (1 seeded + 1 import_anyway + 55 resumed)');
    assert.equal(sheet.getRow(2).getCell(legacyColIdx).value, 'Penicillin', 'Historical patient v1 custom_fields value must be exported');

    // 4. Exact audit_events counts
    const auditRes = await pgClient.query(
      'SELECT action, COUNT(*)::int AS cnt FROM public.audit_events WHERE organization_id = $1 GROUP BY action',
      [orgId]
    );
    const counts = new Map(auditRes.rows.map((r) => [r.action, r.cnt]));
    assert.equal(counts.get('patient_import.created'), 2);
    assert.equal(counts.get('patient_import.validated'), 2);
    assert.equal(counts.get('patient_import.completed'), 2);
    assert.equal(counts.get('patient_export.created'), 1);
    assert.equal(counts.get('patient_export.completed'), 1);

    console.log('ALL REMAINING LIVE HTTP GAP TESTS PASSED (import_anyway, cross-branch dup, resume 50+5, historical export fields, exact audit counts).');
  } finally {
    await pgClient.query('ROLLBACK').catch(() => {});
    if (fixturesCreated) {
      await pgClient.query('BEGIN');
      await pgClient.query("SELECT set_config('healthiva.rbac_internal_sync', 'on', true)");
      await pgClient.query('ALTER TABLE public.clinics DISABLE TRIGGER trg_guard_main_and_last_active_branch');
      await pgClient.query('ALTER TABLE public.form_version_snapshots DISABLE TRIGGER trg_prevent_snapshot_update');
      await pgClient.query('DELETE FROM public.audit_events WHERE organization_id = $1', [orgId]);
      await pgClient.query('DELETE FROM public.patient_import_jobs WHERE organization_id = $1', [orgId]);
      await pgClient.query('DELETE FROM public.patient_export_jobs WHERE organization_id = $1', [orgId]);
      await pgClient.query('DELETE FROM public.patients WHERE organization_id = $1', [orgId]);
      await pgClient.query('UPDATE public.form_definitions SET current_version_id = NULL WHERE organization_id = $1', [orgId]);
      await pgClient.query('DELETE FROM public.form_version_snapshots WHERE organization_id = $1', [orgId]);
      await pgClient.query('DELETE FROM public.form_definitions WHERE organization_id = $1', [orgId]);
      await pgClient.query('DELETE FROM public.memberships WHERE organization_id = $1', [orgId]);
      await pgClient.query('DELETE FROM public.organizations WHERE id = $1', [orgId]);
      await pgClient.query('ALTER TABLE public.form_version_snapshots ENABLE TRIGGER trg_prevent_snapshot_update');
      await pgClient.query('ALTER TABLE public.clinics ENABLE TRIGGER trg_guard_main_and_last_active_branch');
      const verify = await pgClient.query(
        'SELECT (SELECT COUNT(*)::int FROM public.organizations) AS orgs, (SELECT COUNT(*)::int FROM public.audit_events) AS audits'
      );
      assert.deepEqual(verify.rows[0], { orgs: 0, audits: 0 });
      await pgClient.query('COMMIT');
      for (const uid of createdUserIds) {
        await admin.auth.admin.deleteUser(uid);
      }
      console.log('[Cleanup] Gap test cleanup & 0-audit verification passed.');
    }
    await pgClient.end();
  }
}

main().catch((err) => {
  console.error('GAP TEST FAILED:', err);
  process.exit(1);
});
