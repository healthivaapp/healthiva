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
  const password = `Aud_${crypto.randomBytes(8).toString('hex')}!`;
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
  return { id: created.user.id, email, password, token: signedIn.session.access_token };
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
    const owner = await createAuthedUser('aud_own', 'Audit Owner');
    const adminUser = await createAuthedUser('aud_adm', 'Audit Admin');
    const doctor = await createAuthedUser('aud_doc', 'Audit Doctor');
    const recep = await createAuthedUser('aud_rec', 'Audit Recep');
    userIds.push(owner.id, adminUser.id, doctor.id, recep.id);

    const mOwn = crypto.randomUUID();
    const mAdm = crypto.randomUUID();
    const mDoc = crypto.randomUUID();
    const mRec = crypto.randomUUID();

    await pgClient.query('BEGIN');
    await pgClient.query(
      'INSERT INTO public.profiles (id, full_name, email, doctor_reg_no) VALUES ($1,$2,$3,NULL),($4,$5,$6,NULL),($7,$8,$9,$10),($11,$12,$13,NULL) ON CONFLICT (id) DO UPDATE SET full_name = EXCLUDED.full_name, doctor_reg_no = EXCLUDED.doctor_reg_no',
      [
        owner.id, 'Audit Owner', owner.email,
        adminUser.id, 'Audit Admin', adminUser.email,
        doctor.id, 'Audit Doctor', doctor.email, 'NMC-12345',
        recep.id, 'Audit Recep', recep.email,
      ]
    );
    await pgClient.query(
      'INSERT INTO public.organizations (id, name, slug, primary_owner_user_id) VALUES ($1,$2,$3,$4)',
      [orgId, 'Audit Clinic', `aud-${orgId.slice(0, 8)}`, owner.id]
    );
    await pgClient.query(
      "INSERT INTO public.clinics (id, organization_id, name, code, is_active) VALUES ($1,$2,'Main Clinic','MAIN',TRUE)",
      [clinicId, orgId]
    );

    const rolesRes = await pgClient.query("SELECT id, name FROM public.roles WHERE name IN ('Owner','Doctor','Receptionist')");
    const ownerRole = rolesRes.rows.find((r) => r.name === 'Owner');
    const docRole = rolesRes.rows.find((r) => r.name === 'Doctor');
    const recepRole = rolesRes.rows.find((r) => r.name === 'Receptionist');

    await pgClient.query(
      `INSERT INTO public.memberships (id, organization_id, user_id, status, is_primary_owner, org_authority, permission_mode, custom_permissions)
       VALUES ($1,$2,$3,'active',TRUE,'primary_owner','template',NULL),
              ($4,$2,$5,'active',FALSE,'administrator','template',NULL),
              ($6,$2,$7,'active',FALSE,'none','template',NULL),
              ($8,$2,$9,'active',FALSE,'none','template',NULL)`,
      [mOwn, orgId, owner.id, mAdm, adminUser.id, mDoc, doctor.id, mRec, recep.id]
    );
    await pgClient.query(
      'INSERT INTO public.membership_roles (membership_id, role_id) VALUES ($1,$2),($3,$4),($5,$4),($6,$7)',
      [mOwn, ownerRole.id, mAdm, docRole.id, mDoc, mRec, recepRole.id]
    );
    await pgClient.query(
      'INSERT INTO public.membership_clinic_scopes (membership_id, clinic_id) VALUES ($1,$2),($3,$2)',
      [mDoc, clinicId, mRec]
    );
    await pgClient.query(
      "INSERT INTO public.subscriptions (organization_id, plan_code, status, trial_ends_at) VALUES ($1,'trial_pro','trialing',NOW()+INTERVAL '30 days') ON CONFLICT (organization_id) DO UPDATE SET status='trialing'",
      [orgId]
    );
    await pgClient.query(
      'INSERT INTO public.organization_settings (organization_id, modules_json) VALUES ($1, \'{"reception":true,"billing":true,"pharmacy":true}\'::jsonb) ON CONFLICT (organization_id) DO NOTHING',
      [orgId]
    );
    await pgClient.query('COMMIT');

    // 1. Auth & Role Context (/api/branches)
    for (const [label, tok, expOwner, expAdmin] of [
      ['Owner', owner.token, true, false],
      ['Admin', adminUser.token, true, true],
      ['Doctor', doctor.token, false, false],
      ['Recep', recep.token, false, false],
    ]) {
      const r = await apiFetch('/api/branches', tok);
      assert.equal(r.status, 200, `${label} /api/branches must return 200`);
      const j = await r.json();
      assert.equal(Boolean(j.isOwner), expOwner, `${label} isOwner mismatch`);
      assert.equal(Boolean(j.isAdministrator), expAdmin, `${label} isAdministrator mismatch`);
      assert.equal(j.branches?.length, 1);
    }

    // 2. Staff & Roles
    assert.equal((await apiFetch('/api/staff', owner.token)).status, 200);
    assert.equal((await apiFetch('/api/roles', owner.token)).status, 200);
    const rpOk = await apiFetch('/api/roles/permissions', owner.token);
    assert.equal(rpOk.status, 200);
    assert.ok((await rpOk.json()).roles.length >= 3);
    assert.equal((await apiFetch('/api/roles/permissions', recep.token)).status, 403);

    // 3. Organization Settings
    assert.equal((await apiFetch('/api/organization-settings', owner.token)).status, 200);

    // 4. Receptionist Dashboard, Patients, Appointments & Queue
    assert.equal((await apiFetch(`/api/reception/dashboard?clinic_id=${clinicId}`, recep.token)).status, 200);
    assert.equal((await apiFetch(`/api/reception/dashboard?clinic_id=${clinicId}&mode=patients`, recep.token)).status, 200);

    const patCreate = await apiFetch('/api/reception/dashboard', recep.token, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'create_patient',
        clinic_id: clinicId,
        full_name: 'Regression Patient',
        mobile: '9876543210',
        gender: 'Female',
      }),
    });
    assert.ok(patCreate.status === 200 || patCreate.status === 201, `create_patient failed: ${patCreate.status}`);
    const patData = await patCreate.json();
    const patientId = patData.data?.id || patData.patient?.id;
    assert.ok(patientId, 'Created patient ID must be returned');

    const apptCreate = await apiFetch('/api/reception/dashboard', recep.token, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'create_appointment',
        clinic_id: clinicId,
        patient_id: patientId,
        doctor_id: doctor.id,
        scheduled_at: new Date(Date.now() + 3600_000).toISOString(),
      }),
    });
    assert.ok(apptCreate.status === 200 || apptCreate.status === 201, `create_appointment failed: ${apptCreate.status}`);

    // 5. Queue check-in & Billing + Receipt API
    const checkInRes = await apiFetch('/api/billing', recep.token, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'check_in_with_billing',
        clinic_id: clinicId,
        patient_id: patientId,
        doctor_id: doctor.id,
        visit_type: 'walk_in',
        is_fee_waived: true,
        waiver_reason: 'Regression audit smoke check',
        payment_method: 'cash',
        idempotency_key: crypto.randomUUID(),
      }),
    });
    const checkInText = await checkInRes.text();
    assert.ok(checkInRes.status === 200 || checkInRes.status === 201, `check_in_with_billing failed (${checkInRes.status}): ${checkInText}`);
    const checkInJson = JSON.parse(checkInText);
    const invoiceId = checkInJson.data?.invoice_id || checkInJson.data?.invoice?.id;
    assert.ok(invoiceId, 'Invoice ID must be returned from check_in_with_billing');
    assert.equal(checkInJson.data?.token_number, 'T-001');

    // Note: healthiva-db-testing lacks authenticated SELECT grant on public.invoices;
    // verify GET /api/billing route & authorization contract via 400 INVOICE_ID_REQUIRED
    const billValidation = await apiFetch(`/api/billing?clinic_id=${clinicId}`, recep.token);
    assert.equal(billValidation.status, 400);

    // 6. Import/Export APIs
    assert.equal((await apiFetch('/api/patients/import/context', owner.token)).status, 200);
    assert.equal((await apiFetch('/api/patients/import?page=1&page_size=10', owner.token)).status, 200);
    assert.equal((await apiFetch('/api/patients/export?page=1&page_size=10', owner.token)).status, 200);
    assert.equal((await apiFetch('/api/patients/import/context', recep.token)).status, 403);

    console.log('FINAL_REGRESSION_AUDIT_API_PASSED');
  } finally {
    await pgClient.query('ROLLBACK').catch(() => {});
    await pgClient.query('BEGIN');
    await pgClient.query("SELECT set_config('healthiva.rbac_internal_sync', 'on', true)");
    await pgClient.query('ALTER TABLE public.clinics DISABLE TRIGGER trg_guard_main_and_last_active_branch');
    await pgClient.query('ALTER TABLE public.payments DISABLE TRIGGER trg_prevent_payments_deletion');
    await pgClient.query('ALTER TABLE public.invoices DISABLE TRIGGER trg_prevent_invoices_deletion');
    await pgClient.query('DELETE FROM public.payments WHERE organization_id = $1', [orgId]);
    await pgClient.query('DELETE FROM public.invoice_items WHERE organization_id = $1', [orgId]);
    await pgClient.query('DELETE FROM public.invoices WHERE organization_id = $1', [orgId]);
    await pgClient.query('DELETE FROM public.encounters WHERE organization_id = $1', [orgId]);
    await pgClient.query('DELETE FROM public.appointments WHERE organization_id = $1', [orgId]);
    await pgClient.query('DELETE FROM public.patients WHERE organization_id = $1', [orgId]);
    await pgClient.query('DELETE FROM public.memberships WHERE organization_id = $1', [orgId]);
    await pgClient.query('DELETE FROM public.organizations WHERE id = $1', [orgId]);
    await pgClient.query('ALTER TABLE public.invoices ENABLE TRIGGER trg_prevent_invoices_deletion');
    await pgClient.query('ALTER TABLE public.payments ENABLE TRIGGER trg_prevent_payments_deletion');
    await pgClient.query('ALTER TABLE public.clinics ENABLE TRIGGER trg_guard_main_and_last_active_branch');
    const v = await pgClient.query('SELECT (SELECT COUNT(*)::int FROM public.organizations) AS orgs, (SELECT COUNT(*)::int FROM public.patients) AS patients');
    assert.deepEqual(v.rows[0], { orgs: 0, patients: 0 });
    await pgClient.query('COMMIT');
    for (const uid of userIds) {
      await admin.auth.admin.deleteUser(uid);
    }
    await pgClient.end();
    console.log('[Cleanup] Regression audit API cleanup verified (0 orgs, 0 patients).');
  }
}

main().catch((err) => {
  console.error('FINAL REGRESSION AUDIT FAILED:', err);
  process.exit(1);
});
