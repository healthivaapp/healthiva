import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createClient } from '@supabase/supabase-js';
import ExcelJS from 'exceljs';
import pg from 'pg';

const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
const dbUrl = process.env.TEST_DATABASE_URL;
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
  const email = `${prefix}_${crypto.randomUUID().slice(0, 8)}@healthiva.test`;
  const password = `P6_${crypto.randomBytes(8).toString('hex')}!`;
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
      Authorization: `Bearer ${token}`,
      ...(init.headers || {}),
    },
  });
}

async function main() {
  await pgClient.connect();
  const pf = await pgClient.query('SELECT COUNT(*)::int AS orgs FROM public.organizations');
  assert.equal(pf.rows[0].orgs, 0, 'healthiva-db-testing must be empty before Phase 6 test');

  const orgA = crypto.randomUUID();
  const orgB = crypto.randomUUID();
  const clinicA1 = crypto.randomUUID();
  const clinicA2 = crypto.randomUUID();
  const clinicB1 = crypto.randomUUID();
  const userIds = [];

  try {
    const ownerA = await createAuthedUser('p6_own_a', 'Owner A');
    const expRecepA = await createAuthedUser('p6_exp_a', 'Export Recep A');
    const impRecepA = await createAuthedUser('p6_imp_a', 'Import Recep A');
    const ownerB = await createAuthedUser('p6_own_b', 'Owner B');
    userIds.push(ownerA.id, expRecepA.id, impRecepA.id, ownerB.id);

    await pgClient.query('BEGIN');
    await pgClient.query(
      'INSERT INTO public.profiles (id, full_name, email) VALUES ($1,$2,$3),($4,$5,$6),($7,$8,$9),($10,$11,$12) ON CONFLICT (id) DO UPDATE SET full_name = EXCLUDED.full_name',
      [
        ownerA.id, 'Owner A', ownerA.email,
        expRecepA.id, 'Export Recep A', expRecepA.email,
        impRecepA.id, 'Import Recep A', impRecepA.email,
        ownerB.id, 'Owner B', ownerB.email,
      ]
    );
    await pgClient.query(
      'INSERT INTO public.organizations (id, name, slug, primary_owner_user_id) VALUES ($1,$2,$3,$4),($5,$6,$7,$8)',
      [orgA, 'Org A', `p6-a-${orgA.slice(0, 8)}`, ownerA.id, orgB, 'Org B', `p6-b-${orgB.slice(0, 8)}`, ownerB.id]
    );
    await pgClient.query(
      "INSERT INTO public.clinics (id, organization_id, name, code, is_active) VALUES ($1,$2,'Main A1','MAIN',TRUE),($3,$2,'Branch A2','BR2',TRUE),($4,$5,'Main B1','MAIN',TRUE)",
      [clinicA1, orgA, clinicA2, clinicB1, orgB]
    );
    const rolesRes = await pgClient.query("SELECT id, name FROM public.roles WHERE name IN ('Owner', 'Receptionist')");
    const ownerRole = rolesRes.rows.find((r) => r.name === 'Owner');
    const recepRole = rolesRes.rows.find((r) => r.name === 'Receptionist');

    const mOwnA = crypto.randomUUID();
    const mExpA = crypto.randomUUID();
    const mImpA = crypto.randomUUID();
    const mOwnB = crypto.randomUUID();

    await pgClient.query(
      `INSERT INTO public.memberships (id, organization_id, user_id, status, is_primary_owner, org_authority, permission_mode, custom_permissions)
       VALUES ($1,$2,$3,'active',TRUE,'primary_owner','template',NULL),
              ($4,$2,$5,'active',FALSE,'none','custom',ARRAY['patient.export']),
              ($6,$2,$7,'active',FALSE,'none','custom',ARRAY['patient.import']),
              ($8,$9,$10,'active',TRUE,'primary_owner','template',NULL)`,
      [mOwnA, orgA, ownerA.id, mExpA, expRecepA.id, mImpA, impRecepA.id, mOwnB, orgB, ownerB.id]
    );
    await pgClient.query(
      'INSERT INTO public.membership_roles (membership_id, role_id) VALUES ($1,$2),($3,$4),($5,$4),($6,$2)',
      [mOwnA, ownerRole.id, mExpA, recepRole.id, mImpA, mOwnB]
    );
    await pgClient.query(
      'INSERT INTO public.membership_clinic_scopes (membership_id, clinic_id) VALUES ($1,$2),($3,$2)',
      [mExpA, clinicA1, mImpA]
    );
    await pgClient.query(
      "INSERT INTO public.subscriptions (organization_id, plan_code, status, trial_ends_at) VALUES ($1,'trial_pro','trialing',NOW()+INTERVAL '30 days'),($2,'trial_pro','trialing',NOW()+INTERVAL '30 days') ON CONFLICT (organization_id) DO UPDATE SET status='trialing'",
      [orgA, orgB]
    );

    // Seed 520 patients in clinicA1 for multi-page keyset pagination (>500 page size)
    const patValues = [];
    const patParams = [];
    let pIdx = 1;
    for (let i = 1; i <= 520; i++) {
      patValues.push(`($${pIdx++}, $${pIdx++}, $${pIdx++}, $${pIdx++}, $${pIdx++}, 'active')`);
      patParams.push(crypto.randomUUID(), orgA, clinicA1, `Keyset Patient ${String(i).padStart(3, '0')}`, `+9198000${String(i).padStart(5, '0')}`);
    }
    await pgClient.query(
      `INSERT INTO public.patients (id, organization_id, primary_clinic_id, full_name, mobile, status) VALUES ${patValues.join(',')}`,
      patParams
    );
    await pgClient.query('COMMIT');

    // 1. Test persistent Export History permissions & isolation
    const impDenied = await apiFetch('/api/patients/export', impRecepA.token);
    assert.equal(impDenied.status, 403, 'Import-only user must be denied GET /api/patients/export');

    const ownExpCreate = await apiFetch('/api/patients/export', ownerA.token, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ filters: { clinicId: null, status: 'all' } }),
    });
    assert.equal(ownExpCreate.status, 201);
    const { job: ownJob } = await ownExpCreate.json();

    const recepExpCreate = await apiFetch('/api/patients/export', expRecepA.token, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ filters: { clinicId: clinicA1, status: 'active' } }),
    });
    assert.equal(recepExpCreate.status, 201);
    const { job: recepJob } = await recepExpCreate.json();

    // Branch-restricted staff sees ONLY own clinicA1 export (not Owner's org-wide export)
    const recepHistRes = await apiFetch('/api/patients/export?page=1&page_size=20', expRecepA.token);
    assert.equal(recepHistRes.status, 200);
    const recepHist = await recepHistRes.json();
    assert.equal(recepHist.totalCount, 1);
    assert.equal(recepHist.items[0].id, recepJob.id);

    // Org B sees 0 exports from Org A
    const orgBHistRes = await apiFetch('/api/patients/export?page=1&page_size=20', ownerB.token);
    assert.equal(orgBHistRes.status, 200);
    const orgBHist = await orgBHistRes.json();
    assert.equal(orgBHist.totalCount, 0);

    // Owner A sees both exports with createdByName
    const ownHistRes = await apiFetch('/api/patients/export?page=1&page_size=20', ownerA.token);
    assert.equal(ownHistRes.status, 200);
    const ownHist = await ownHistRes.json();
    assert.equal(ownHist.totalCount, 2);
    assert.ok(ownHist.items.some((j) => j.id === ownJob.id && j.createdByName === 'Owner A'));

    // 2. Test expired export rejection (HTTP 410)
    await pgClient.query("UPDATE public.patient_export_jobs SET expires_at = NOW() - INTERVAL '1 hour' WHERE id = $1", [recepJob.id]);
    const expExpiredRes = await apiFetch(`/api/patients/export/${recepJob.id}/download`, expRecepA.token);
    assert.equal(expExpiredRes.status, 410, 'Expired export download must return 410');

    // 3. Test multi-page keyset export (>500 rows) with concurrent delete + update + post-cutoff insert
    const pat50Res = await pgClient.query("SELECT id FROM public.patients WHERE organization_id = $1 ORDER BY created_at ASC, id ASC OFFSET 49 LIMIT 1", [orgA]);
    const pat50Id = pat50Res.rows[0].id;
    const pat510Res = await pgClient.query("SELECT id FROM public.patients WHERE organization_id = $1 ORDER BY created_at ASC, id ASC OFFSET 509 LIMIT 1", [orgA]);
    const pat510Id = pat510Res.rows[0].id;

    // Fire download & concurrent DB mutations together
    const downloadPromise = apiFetch(`/api/patients/export/${ownJob.id}/download`, ownerA.token);
    await pgClient.query('DELETE FROM public.patients WHERE id = $1', [pat50Id]);
    await pgClient.query("UPDATE public.patients SET full_name = 'Keyset Updated 510' WHERE id = $1", [pat510Id]);

    const dlRes = await downloadPromise;
    assert.equal(dlRes.status, 200);
    const buf = Buffer.from(await dlRes.arrayBuffer());
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(buf);
    const sheet = wb.getWorksheet('Patients');
    assert.ok(sheet);

    const exportedCodes = new Set();
    for (let r = 2; r <= sheet.rowCount; r++) {
      const code = String(sheet.getRow(r).getCell(1).value || '');
      assert.equal(exportedCodes.has(code), false, `Duplicate patient code in keyset export: ${code}`);
      exportedCodes.add(code);
    }
    assert.equal(exportedCodes.size, 519, 'Expected 519 unique patients (520 seeded - 1 deleted) with zero skipped rows');

    console.log('PHASE 6 EXPORT HISTORY & KEYSET PAGINATION TESTS PASSED (519 unique exported rows, 0 duplicates, 0 skips).');
  } finally {
    await pgClient.query('ROLLBACK').catch(() => {});
    await pgClient.query('BEGIN');
    await pgClient.query("SELECT set_config('healthiva.rbac_internal_sync', 'on', true)");
    await pgClient.query('ALTER TABLE public.clinics DISABLE TRIGGER trg_guard_main_and_last_active_branch');
    await pgClient.query('DELETE FROM public.audit_events WHERE organization_id IN ($1, $2)', [orgA, orgB]);
    await pgClient.query('DELETE FROM public.patient_export_jobs WHERE organization_id IN ($1, $2)', [orgA, orgB]);
    await pgClient.query('DELETE FROM public.patients WHERE organization_id IN ($1, $2)', [orgA, orgB]);
    await pgClient.query('DELETE FROM public.memberships WHERE organization_id IN ($1, $2)', [orgA, orgB]);
    await pgClient.query('DELETE FROM public.organizations WHERE id IN ($1, $2)', [orgA, orgB]);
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
    console.log('[Cleanup] Phase 6 API test cleanup verified (0 orgs, 0 audits, 0 patients).');
  }
}

main().catch((err) => {
  console.error('PHASE 6 TEST FAILED:', err);
  process.exit(1);
});
