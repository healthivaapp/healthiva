import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createClient } from '@supabase/supabase-js';
import pg from 'pg';

const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
const dbUrl = process.env.TEST_DATABASE_URL;
const BASE_URL = 'http://127.0.0.1:3005';

assert.ok(supabaseUrl?.includes('bzpsuiktsemwtzqcetdx'));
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
  const password = `M27_${crypto.randomBytes(8).toString('hex')}!`;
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
    headers: { Authorization: `Bearer ${token}`, ...(init.headers || {}) },
  });
}

async function main() {
  await pgClient.connect();
  const pf = await pgClient.query('SELECT COUNT(*)::int AS orgs FROM public.organizations');
  assert.equal(pf.rows[0].orgs, 0, 'healthiva-db-testing must be empty');

  const orgId = crypto.randomUUID();
  const clinicId = crypto.randomUUID();
  const userIds = [];

  try {
    const owner = await createAuthedUser('m27_own', 'M27 Owner');
    const staff = await createAuthedUser('m27_stf', 'M27 Staff');
    userIds.push(owner.id, staff.id);

    const mOwn = crypto.randomUUID();
    const mStf = crypto.randomUUID();

    await pgClient.query('BEGIN');
    await pgClient.query(
      'INSERT INTO public.profiles (id, full_name, email) VALUES ($1,$2,$3),($4,$5,$6) ON CONFLICT (id) DO UPDATE SET full_name = EXCLUDED.full_name',
      [owner.id, 'M27 Owner', owner.email, staff.id, 'M27 Staff', staff.email]
    );
    await pgClient.query(
      'INSERT INTO public.organizations (id, name, slug, primary_owner_user_id) VALUES ($1,$2,$3,$4)',
      [orgId, 'M27 Live Org', `m27-${orgId.slice(0, 8)}`, owner.id]
    );
    await pgClient.query(
      "INSERT INTO public.clinics (id, organization_id, name, code, is_active) VALUES ($1,$2,'Main','MAIN',TRUE)",
      [clinicId, orgId]
    );
    const rolesRes = await pgClient.query("SELECT id, name FROM public.roles WHERE name IN ('Owner', 'Receptionist')");
    const ownerRole = rolesRes.rows.find((r) => r.name === 'Owner');
    const recepRole = rolesRes.rows.find((r) => r.name === 'Receptionist');

    await pgClient.query(
      `INSERT INTO public.memberships (id, organization_id, user_id, status, is_primary_owner, org_authority, permission_mode, custom_permissions)
       VALUES ($1,$2,$3,'active',TRUE,'primary_owner','template',NULL),
              ($4,$2,$5,'active',FALSE,'none','custom',ARRAY['patient.export'])`,
      [mOwn, orgId, owner.id, mStf, staff.id]
    );
    await pgClient.query('INSERT INTO public.membership_roles (membership_id, role_id) VALUES ($1,$2),($3,$4)', [
      mOwn, ownerRole.id, mStf, recepRole.id,
    ]);
    await pgClient.query('INSERT INTO public.membership_clinic_scopes (membership_id, clinic_id) VALUES ($1,$2)', [
      mStf, clinicId,
    ]);
    await pgClient.query(
      "INSERT INTO public.subscriptions (organization_id, plan_code, status, trial_ends_at) VALUES ($1,'trial_pro','trialing',NOW()+INTERVAL '30 days') ON CONFLICT (organization_id) DO UPDATE SET status='trialing'",
      [orgId]
    );
    await pgClient.query(
      "INSERT INTO public.patients (organization_id, primary_clinic_id, full_name, mobile, status) VALUES ($1,$2,'M27 Patient','+919812345678','active')",
      [orgId, clinicId]
    );
    await pgClient.query('COMMIT');

    // 1. Initial export + 2 separate regenerated downloads (staff + owner)
    const exp1Res = await apiFetch('/api/patients/export', staff.token, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ filters: { clinicId, status: 'all' } }),
    });
    assert.equal(exp1Res.status, 201);
    const { job: job1 } = await exp1Res.json();

    assert.equal((await apiFetch(`/api/patients/export/${job1.id}/download`, staff.token)).status, 200);
    assert.equal((await apiFetch(`/api/patients/export/${job1.id}/download`, staff.token)).status, 200);
    assert.equal((await apiFetch(`/api/patients/export/${job1.id}/download`, owner.token)).status, 200);

    const a1 = await pgClient.query(
      'SELECT action, actor_user_id, details_json FROM public.audit_events WHERE entity_id = $1 ORDER BY occurred_at ASC',
      [job1.id]
    );
    const completed1 = a1.rows.filter((r) => r.action === 'patient_export.completed');
    const regen1 = a1.rows.filter((r) => r.action === 'patient_export.regenerated_download');
    assert.equal(completed1.length, 1);
    assert.equal(regen1.length, 2);
    assert.equal(regen1[0].actor_user_id, staff.id);
    assert.equal(regen1[1].actor_user_id, owner.id);
    assert.notEqual(regen1[0].details_json.download_request_id, regen1[1].details_json.download_request_id);

    // 2. Concurrent initial export completion -> 1 completed + 1 regenerated_download (loser)
    const exp2Res = await apiFetch('/api/patients/export', staff.token, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ filters: { clinicId, status: 'all' } }),
    });
    assert.equal(exp2Res.status, 201);
    const { job: job2 } = await exp2Res.json();

    const [c1, c2] = await Promise.all([
      apiFetch(`/api/patients/export/${job2.id}/download`, staff.token),
      apiFetch(`/api/patients/export/${job2.id}/download`, owner.token),
    ]);
    assert.equal(c1.status, 200);
    assert.equal(c2.status, 200);

    const a2 = await pgClient.query(
      'SELECT action FROM public.audit_events WHERE entity_id = $1',
      [job2.id]
    );
    assert.equal(a2.rows.filter((r) => r.action === 'patient_export.completed').length, 1);
    assert.equal(a2.rows.filter((r) => r.action === 'patient_export.regenerated_download').length, 1);

    // 3. Audit failure blocks regenerated workbook delivery (fail closed 500)
    await pgClient.query(
      'REVOKE EXECUTE ON FUNCTION public.fn_record_patient_export_regenerated_download(UUID, UUID, UUID, INT, UUID) FROM service_role'
    );
    try {
      const failRes = await apiFetch(`/api/patients/export/${job1.id}/download`, staff.token);
      assert.equal(failRes.status, 500, 'Audit persistence failure must block file delivery');
      const failJson = await failRes.json();
      assert.equal(failJson.code, 'EXPORT_AUDIT_FAILED');
    } finally {
      await pgClient.query(
        'GRANT EXECUTE ON FUNCTION public.fn_record_patient_export_regenerated_download(UUID, UUID, UUID, INT, UUID) TO service_role'
      );
    }

    console.log('MIGRATION 27 LIVE HTTP REGRESSION PASSED (regen audits, concurrent loser, fail-closed 500).');
  } finally {
    await pgClient.query('ROLLBACK').catch(() => {});
    await pgClient.query('BEGIN');
    await pgClient.query("SELECT set_config('healthiva.rbac_internal_sync', 'on', true)");
    await pgClient.query('ALTER TABLE public.clinics DISABLE TRIGGER trg_guard_main_and_last_active_branch');
    await pgClient.query('DELETE FROM public.audit_events WHERE organization_id = $1', [orgId]);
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
    console.log('[Cleanup] M27 live HTTP cleanup verified (0 orgs, 0 audits, 0 patients).');
  }
}

main().catch((err) => {
  console.error('M27 LIVE HTTP TEST FAILED:', err);
  process.exit(1);
});
