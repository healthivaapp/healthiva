import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createClient } from '@supabase/supabase-js';
import pg from 'pg';

const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
const dbUrl = process.env.TEST_DATABASE_URL;
const BASE_URL = 'http://127.0.0.1:3005';

assert.ok(supabaseUrl?.includes('bzpsuiktsemwtzqcetdx'), 'Must target healthiva-db-testing');
assert.ok(anonKey && serviceRoleKey && dbUrl?.includes('.bzpsuiktsemwtzqcetdx'));

const admin = createClient(supabaseUrl, serviceRoleKey, {
  auth: { autoRefreshToken: false, persistSession: false },
});

const pgClient = new pg.Client({
  connectionString: dbUrl,
  ssl: { rejectUnauthorized: false },
});

const createdUserIds = [];
const createdOrgIds = [];

async function createAuthedUser(prefix, name) {
  const email = `${prefix}_${crypto.randomUUID().slice(0, 8)}@healthiva.test`;
  const password = `Lc_${crypto.randomBytes(8).toString('hex')}!`;
  const { data: created, error: cErr } = await admin.auth.admin.createUser({
    email,
    password,
    email_confirm: true,
    user_metadata: { full_name: name },
  });
  assert.ifError(cErr);
  createdUserIds.push(created.user.id);

  const client = createClient(supabaseUrl, anonKey, {
    auth: { autoRefreshToken: false, persistSession: false },
  });
  const { data: signedIn, error: sErr } = await client.auth.signInWithPassword({ email, password });
  assert.ifError(sErr);
  return { id: created.user.id, email, password, token: signedIn.session.access_token };
}

async function waitForServer() {
  for (let i = 0; i < 30; i++) {
    try {
      const res = await fetch(`${BASE_URL}/api/reception/dashboard?mode=patients`);
      if (res.status === 401 || res.status === 200) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error('Isolated server did not become ready on 127.0.0.1:3005');
}

async function cleanup() {
  const { rows: leftoverOrgs } = await pgClient.query(
    `SELECT id FROM public.organizations WHERE id = ANY($1::uuid[]) OR name LIKE 'Lifecycle Test Org%'`,
    [createdOrgIds]
  );
  const orgIdsToClean = leftoverOrgs.map((r) => r.id);
  if (orgIdsToClean.length > 0) {
    await pgClient.query('BEGIN');
    await pgClient.query('ALTER TABLE public.clinics DISABLE TRIGGER USER');
    await pgClient.query('ALTER TABLE public.memberships DISABLE TRIGGER USER');
    await pgClient.query('ALTER TABLE public.payments DISABLE TRIGGER USER');
    await pgClient.query('ALTER TABLE public.invoice_items DISABLE TRIGGER USER');
    await pgClient.query('ALTER TABLE public.invoices DISABLE TRIGGER USER');
    for (const t of [
      'audit_events',
      'payments',
      'invoices',
      'encounters',
      'appointments',
      'patients',
      'memberships',
      'organization_settings',
      'subscriptions',
      'clinics',
    ]) {
      if (t === 'invoices') {
        await pgClient.query(
          'DELETE FROM public.invoice_items WHERE invoice_id IN (SELECT id FROM public.invoices WHERE organization_id = ANY($1::uuid[]))',
          [orgIdsToClean]
        );
      }
      if (t === 'memberships') {
        await pgClient.query(
          'DELETE FROM public.membership_clinic_scopes WHERE membership_id IN (SELECT id FROM public.memberships WHERE organization_id = ANY($1::uuid[]))',
          [orgIdsToClean]
        );
        await pgClient.query(
          'DELETE FROM public.membership_roles WHERE membership_id IN (SELECT id FROM public.memberships WHERE organization_id = ANY($1::uuid[]))',
          [orgIdsToClean]
        );
      }
      await pgClient.query(
        `DELETE FROM public.${t} WHERE organization_id = ANY($1::uuid[])`,
        [orgIdsToClean]
      );
    }
    await pgClient.query('DELETE FROM public.organizations WHERE id = ANY($1::uuid[])', [orgIdsToClean]);
    await pgClient.query('ALTER TABLE public.invoices ENABLE TRIGGER USER');
    await pgClient.query('ALTER TABLE public.invoice_items ENABLE TRIGGER USER');
    await pgClient.query('ALTER TABLE public.payments ENABLE TRIGGER USER');
    await pgClient.query('ALTER TABLE public.memberships ENABLE TRIGGER USER');
    await pgClient.query('ALTER TABLE public.clinics ENABLE TRIGGER USER');
    await pgClient.query('COMMIT');
  }

  for (const uid of createdUserIds) {
    await pgClient.query('DELETE FROM public.profiles WHERE id = $1', [uid]);
    await admin.auth.admin.deleteUser(uid);
  }
}

async function run() {
  await pgClient.connect();
  await waitForServer();

  const ownerA = await createAuthedUser('lc_owner_a', 'Lifecycle Owner A');
  const recepA = await createAuthedUser('lc_recep_a', 'Lifecycle Recep A');
  const ownerB = await createAuthedUser('lc_owner_b', 'Lifecycle Owner B');

  const orgA = crypto.randomUUID();
  const orgB = crypto.randomUUID();
  createdOrgIds.push(orgA, orgB);

  const clinicA1 = crypto.randomUUID();
  const clinicA2 = crypto.randomUUID();
  const clinicB1 = crypto.randomUUID();

  await pgClient.query(
    `INSERT INTO public.profiles (id, full_name, email)
     VALUES ($1, 'Lifecycle Owner A', $2),
            ($3, 'Lifecycle Recep A', $4),
            ($5, 'Lifecycle Owner B', $6)
     ON CONFLICT (id) DO NOTHING`,
    [ownerA.id, ownerA.email, recepA.id, recepA.email, ownerB.id, ownerB.email]
  );

  await pgClient.query(
    `INSERT INTO public.organizations (id, name, slug, primary_owner_user_id)
     VALUES ($1, 'Lifecycle Test Org A', $2, $3),
            ($4, 'Lifecycle Test Org B', $5, $6)`,
    [orgA, `lc-org-a-${orgA.slice(0, 8)}`, ownerA.id, orgB, `lc-org-b-${orgB.slice(0, 8)}`, ownerB.id]
  );

  await pgClient.query(
    `INSERT INTO public.clinics (id, organization_id, name, code, is_active)
     VALUES ($1, $2, 'Main Branch', 'MAIN', true),
            ($3, $2, 'Branch Two', 'BR2', true),
            ($4, $5, 'Org B Main', 'MAIN', true)
     ON CONFLICT DO NOTHING`,
    [clinicA1, orgA, clinicA2, clinicB1, orgB]
  );

  await pgClient.query(
    `INSERT INTO public.organization_settings (organization_id, modules_json, workflow_json)
     VALUES ($1, '{"reception":true,"billing":true,"pharmacy":false,"whatsapp_reminders":false}'::jsonb, '{"token_style":"T-###","consultation_fee":30000}'::jsonb),
            ($2, '{"reception":true,"billing":false,"pharmacy":false,"whatsapp_reminders":false}'::jsonb, '{"token_style":"T-###"}'::jsonb)
     ON CONFLICT (organization_id) DO UPDATE SET
       modules_json = EXCLUDED.modules_json,
       workflow_json = EXCLUDED.workflow_json`,
    [orgA, orgB]
  );

  await pgClient.query(
    `INSERT INTO public.subscriptions (organization_id, plan_code, status, trial_ends_at)
     VALUES ($1, 'trial_pro', 'trialing', NOW() + INTERVAL '25 days'),
            ($2, 'trial_pro', 'trialing', NOW() + INTERVAL '25 days')
     ON CONFLICT (organization_id) DO UPDATE SET
       plan_code = EXCLUDED.plan_code,
       status = EXCLUDED.status,
       trial_ends_at = EXCLUDED.trial_ends_at`,
    [orgA, orgB]
  );

  const memOwnerA = crypto.randomUUID();
  const memRecepA = crypto.randomUUID();
  const memOwnerB = crypto.randomUUID();
  await pgClient.query(
    `INSERT INTO public.memberships (id, organization_id, user_id, status, org_authority, is_primary_owner, permission_mode, custom_permissions, default_clinic_id)
     VALUES ($1, $2, $3, 'active', 'primary_owner', true, 'template', ARRAY[]::text[], $4),
            ($5, $2, $6, 'active', 'none', false, 'custom', ARRAY['patient.register','queue.manage','visit.read','billing.collect']::text[], $4),
            ($7, $8, $9, 'active', 'primary_owner', true, 'template', ARRAY[]::text[], $10)
     ON CONFLICT (organization_id, user_id) DO UPDATE SET
       status = EXCLUDED.status,
       org_authority = EXCLUDED.org_authority,
       is_primary_owner = EXCLUDED.is_primary_owner,
       permission_mode = EXCLUDED.permission_mode,
       custom_permissions = EXCLUDED.custom_permissions,
       default_clinic_id = EXCLUDED.default_clinic_id`,
    [memOwnerA, orgA, ownerA.id, clinicA1, memRecepA, recepA.id, memOwnerB, orgB, ownerB.id, clinicB1]
  );

  const { rows: resolvedMemRecep } = await pgClient.query(
    `SELECT id FROM public.memberships WHERE organization_id = $1 AND user_id = $2`,
    [orgA, recepA.id]
  );
  await pgClient.query(
    `INSERT INTO public.membership_clinic_scopes (membership_id, clinic_id)
     VALUES ($1, $2) ON CONFLICT DO NOTHING`,
    [resolvedMemRecep[0].id, clinicA1]
  );

  const p1 = crypto.randomUUID();
  const p2 = crypto.randomUUID();
  const p3 = crypto.randomUUID();
  const pB = crypto.randomUUID();
  const pWalkinActive = crypto.randomUUID();

  await pgClient.query(
    `INSERT INTO public.patients (id, organization_id, primary_clinic_id, full_name, mobile, status)
     VALUES ($1, $2, $3, 'Alpha Active', '+919800000001', 'active'),
            ($4, $2, $3, 'Beta InQueue', '+919800000002', 'active'),
            ($5, $2, $6, 'Gamma Branch2', '+919800000003', 'active'),
            ($7, $8, $9, 'Delta OrgB', '+919800000004', 'active'),
            ($10, $2, $3, 'Epsilon Walkin', '+919800000005', 'active')`,
    [p1, orgA, clinicA1, p2, p3, clinicA2, pB, orgB, clinicB1, pWalkinActive]
  );

  const apptId = crypto.randomUUID();
  await pgClient.query(
    `INSERT INTO public.appointments (id, organization_id, clinic_id, patient_id, scheduled_at, status)
     VALUES ($1, $2, $3, $4, NOW() + INTERVAL '1 hour', 'scheduled')`,
    [apptId, orgA, clinicA1, p1]
  );

  await pgClient.query(
    `INSERT INTO public.encounters (id, organization_id, clinic_id, patient_id, service_date, token_seq, token_number, visit_type, queue_status, status)
     VALUES ($1, $2, $3, $4, CURRENT_DATE, 1, 'T-001', 'walk_in', 'waiting', 'in_progress')`,
    [crypto.randomUUID(), orgA, clinicA1, p2]
  );

  // 1. Patient registration & Excel import job creation regression (not blocked by new guards)
  const regRes = await fetch(`${BASE_URL}/api/reception/dashboard`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${recepA.token}` },
    body: JSON.stringify({
      action: 'create_patient',
      clinic_id: clinicA1,
      full_name: 'Registered Patient',
      mobile: '9800000099',
    }),
  });
  assert.equal(regRes.status, 201);

  const importCtxRes = await fetch(`${BASE_URL}/api/patients/import/context?clinicId=${clinicA1}`, {
    headers: { Authorization: `Bearer ${ownerA.token}` },
  });
  assert.equal(importCtxRes.status, 200);

  // 2. Search returns active patient p1
  const searchActiveRes = await fetch(
    `${BASE_URL}/api/reception/dashboard?clinic_id=${clinicA1}&mode=search&q=Alpha`,
    { headers: { Authorization: `Bearer ${recepA.token}` } }
  );
  assert.equal(searchActiveRes.status, 200);
  const searchActiveBody = await searchActiveRes.json();
  assert.equal(searchActiveBody.data.length, 1);

  // 3. Bulk deactivate p1 (active -> inactive) + p2 (in queue -> failed) + p3 (branch 2 -> failed for recepA) + pB (org B -> failed)
  const bulkDeactRes = await fetch(`${BASE_URL}/api/reception/dashboard`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${recepA.token}` },
    body: JSON.stringify({
      action: 'bulk_update_patient_status',
      clinic_id: clinicA1,
      patient_ids: [p1, p2, p3, pB],
      status: 'inactive',
    }),
  });
  assert.equal(bulkDeactRes.status, 200);
  const bulkDeactBody = await bulkDeactRes.json();
  assert.equal(bulkDeactBody.data.updatedCount, 1);
  assert.equal(bulkDeactBody.data.failedCount, 3);

  // 4. Search no longer returns inactive p1
  const searchInactiveRes = await fetch(
    `${BASE_URL}/api/reception/dashboard?clinic_id=${clinicA1}&mode=search&q=Alpha`,
    { headers: { Authorization: `Bearer ${recepA.token}` } }
  );
  const searchInactiveBody = await searchInactiveRes.json();
  assert.equal(searchInactiveBody.data.length, 0);

  // 5. Direct API walk-in, upfront-billing walk-in, and new appointment rejected for inactive p1 (409)
  const walkinInactiveRes = await fetch(`${BASE_URL}/api/reception/dashboard`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${recepA.token}` },
    body: JSON.stringify({ action: 'check_in', clinic_id: clinicA1, patient_id: p1, visit_type: 'walk_in' }),
  });
  assert.equal(walkinInactiveRes.status, 409);

  const billingWalkinInactiveRes = await fetch(`${BASE_URL}/api/reception/dashboard`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${recepA.token}` },
    body: JSON.stringify({
      action: 'check_in_with_billing',
      clinic_id: clinicA1,
      patient_id: p1,
      visit_type: 'walk_in',
      payment_method: 'cash',
      tendered_paise: 30000,
    }),
  });
  assert.equal(billingWalkinInactiveRes.status, 409);

  const apptInactiveRes = await fetch(`${BASE_URL}/api/reception/dashboard`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${recepA.token}` },
    body: JSON.stringify({ action: 'create_appointment', clinic_id: clinicA1, patient_id: p1 }),
  });
  assert.equal(apptInactiveRes.status, 409);

  // 6. Active patient upfront-billing walk-in succeeds (201) AND existing appointment check-in succeeds (201)
  const billingWalkinActiveRes = await fetch(`${BASE_URL}/api/reception/dashboard`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerA.token}` },
    body: JSON.stringify({
      action: 'check_in_with_billing',
      clinic_id: clinicA1,
      patient_id: pWalkinActive,
      visit_type: 'walk_in',
      payment_method: 'cash',
      tendered_paise: 30000,
    }),
  });
  assert.equal(billingWalkinActiveRes.status, 201);

  const existingApptCheckinRes = await fetch(`${BASE_URL}/api/reception/dashboard`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerA.token}` },
    body: JSON.stringify({
      action: 'check_in',
      clinic_id: clinicA1,
      patient_id: p1,
      appointment_id: apptId,
      visit_type: 'appointment',
      payment_method: 'cash',
      tendered_paise: 30000,
    }),
  });
  assert.equal(existingApptCheckinRes.status, 201);

  // 7. Owner multi-branch bulk inactive -> archived -> active
  const ownerBranch2Res = await fetch(`${BASE_URL}/api/reception/dashboard`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerA.token}` },
    body: JSON.stringify({
      action: 'bulk_update_patient_status',
      clinic_id: clinicA1,
      patient_ids: [p3],
      status: 'inactive',
    }),
  });
  assert.equal(ownerBranch2Res.status, 200);

  const archiveRes = await fetch(`${BASE_URL}/api/reception/dashboard`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerA.token}` },
    body: JSON.stringify({
      action: 'bulk_update_patient_status',
      clinic_id: clinicA1,
      patient_ids: [p3],
      status: 'archived',
    }),
  });
  assert.equal(archiveRes.status, 200);

  const restoreRes = await fetch(`${BASE_URL}/api/reception/dashboard`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerA.token}` },
    body: JSON.stringify({
      action: 'bulk_update_patient_status',
      clinic_id: clinicA1,
      patient_ids: [p3],
      status: 'active',
    }),
  });
  assert.equal(restoreRes.status, 200);

  // 8. Verify audit_events persisted & internal_lifecycle_tx_guards is empty
  const { rows: auditRows } = await pgClient.query(
    `SELECT action, actor_user_id FROM public.audit_events WHERE organization_id = $1 AND entity_id = ANY($2::uuid[])`,
    [orgA, [p1, p3]]
  );
  assert.ok(auditRows.length >= 4, `Expected >= 4 lifecycle audit rows, got ${auditRows.length}`);

  const { rows: guardRows } = await pgClient.query(
    `SELECT COUNT(*)::int AS cnt FROM public.internal_lifecycle_tx_guards`
  );
  assert.equal(guardRows[0].cnt, 0);

  console.log('LIVE_LIFECYCLE_HTTP_TESTS_PASSED');
}

run()
  .catch((err) => {
    console.error('LIVE_LIFECYCLE_TEST_FAILED:', err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await cleanup();
    await pgClient.end().catch(() => {});
  });
