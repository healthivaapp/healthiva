/**
 * Healthiva Phase 4.2 — Live HTTP API Integration Test Runner
 *
 * Covers all 13 Patient Import/Export API routes against `healthiva-db-testing`
 * (project ref: bzpsuiktsemwtzqcetdx) on http://127.0.0.1:3005.
 *
 * Prerequisites:
 *   1. Disposable Supabase project `healthiva-db-testing` (bzpsuiktsemwtzqcetdx)
 *      has Migrations 01-24 applied.
 *   2. Private `.env.test` has testing credentials (never production `.env.local`).
 *   3. Next.js server is started in an isolated test shell on http://127.0.0.1:3005.
 */

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createClient } from '@supabase/supabase-js';
import ExcelJS from 'exceljs';
import pg from 'pg';

const EXPECTED_CONFIRM = 'healthiva-db-testing';
const EXPECTED_REF = 'bzpsuiktsemwtzqcetdx';

const confirmDb = process.env.CONFIRM_TEST_DB;
const projectRef = process.env.TEST_PROJECT_REF;
const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL || '';
const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || '';
const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY || '';
const testDbUrl = process.env.TEST_DATABASE_URL || '';
const baseUrl = (process.env.TEST_BASE_URL || 'http://127.0.0.1:3005').replace(/\/+$/, '');

if (confirmDb !== EXPECTED_CONFIRM) {
  console.error(`ABORTED: CONFIRM_TEST_DB must equal "${EXPECTED_CONFIRM}".`);
  process.exit(1);
}
if (projectRef !== EXPECTED_REF || !supabaseUrl.startsWith(`https://${EXPECTED_REF}.supabase.co`)) {
  console.error(`ABORTED: Target must be disposable project ref "${EXPECTED_REF}".`);
  process.exit(1);
}
let parsedBaseUrl;
try {
  parsedBaseUrl = new URL(baseUrl);
} catch {
  console.error('ABORTED: TEST_BASE_URL is not a valid HTTP URL.');
  process.exit(1);
}
if (
  parsedBaseUrl.protocol !== 'http:' ||
  !['127.0.0.1', 'localhost'].includes(parsedBaseUrl.hostname) ||
  parsedBaseUrl.port !== '3005'
) {
  console.error(
    `ABORTED: TEST_BASE_URL must target http://127.0.0.1:3005 or http://localhost:3005 (got ${parsedBaseUrl.protocol}//${parsedBaseUrl.host}).`
  );
  process.exit(1);
}
if (!anonKey || !serviceKey || anonKey.includes('PASTE_TESTING_') || serviceKey.includes('PASTE_TESTING_')) {
  console.error('ABORTED: Missing or placeholder testing Supabase keys in environment.');
  process.exit(1);
}
if (!testDbUrl || testDbUrl.includes('PASTE_TESTING_')) {
  console.error('ABORTED: TEST_DATABASE_URL is mandatory and must not contain placeholders.');
  process.exit(1);
}

let parsedDbUrl;
try {
  parsedDbUrl = new URL(testDbUrl);
} catch {
  console.error('ABORTED: TEST_DATABASE_URL is not a valid PostgreSQL connection URL.');
  process.exit(1);
}
if (
  !decodeURIComponent(parsedDbUrl.username).includes(`.${EXPECTED_REF}`) ||
  !parsedDbUrl.hostname.endsWith('.pooler.supabase.com') ||
  parsedDbUrl.port !== '5432'
) {
  console.error(
    `ABORTED: TEST_DATABASE_URL must be a Supabase Session Pooler URL on port 5432 for "${EXPECTED_REF}" (got host=${parsedDbUrl.hostname}, port=${parsedDbUrl.port}).`
  );
  process.exit(1);
}

const AUTH_DIAG_ONLY =
  process.argv.includes('--auth-diag') || process.env.AUTH_DIAG_ONLY === '1';

const admin = createClient(supabaseUrl, serviceKey, {
  auth: { autoRefreshToken: false, persistSession: false },
});

function decodeJwtClaims(token) {
  const parts = String(token || '').split('.');
  if (parts.length !== 3) {
    throw new Error('Access token is not a valid 3-part JWT.');
  }
  const payloadJson = Buffer.from(parts[1], 'base64url').toString('utf8');
  return JSON.parse(payloadJson);
}

async function apiFetch(path, token, init = {}) {
  const headers = new Headers(init.headers || {});
  if (token) headers.set('Authorization', `Bearer ${token}`);
  return fetch(`${baseUrl}${path}`, { ...init, headers });
}

async function assertHttp(res, expectedStatus, meta) {
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  if (res.status !== expectedStatus) {
    const code = json?.code ?? 'none';
    const errMsg = json?.error ?? text.slice(0, 300);
    assert.equal(
      res.status,
      expectedStatus,
      `[${meta.testName}] ${meta.method} ${meta.endpoint} expected ${expectedStatus}, got ${res.status} (code=${code}, error=${errMsg})`
    );
  }
  return { status: res.status, json, text };
}

async function createAuthedUser(emailPrefix, fullName) {
  const email = `${emailPrefix}.${crypto.randomBytes(4).toString('hex')}@healthiva-test.local`;
  const password = `TestPass!${crypto.randomBytes(8).toString('hex')}`;
  const { data: created, error: createErr } = await admin.auth.admin.createUser({
    email,
    password,
    email_confirm: true,
    user_metadata: { full_name: fullName },
  });
  if (createErr || !created?.user) {
    throw new Error(`Failed creating test user ${email}: ${createErr?.message}`);
  }

  // Use an isolated ephemeral client per user so sessions never overwrite each other
  const userClient = createClient(supabaseUrl, anonKey, {
    auth: { autoRefreshToken: false, persistSession: false },
  });
  const { data: signedIn, error: signInErr } = await userClient.auth.signInWithPassword({
    email,
    password,
  });
  if (signInErr || !signedIn?.session?.access_token) {
    throw new Error(`Failed signing in test user ${email}: ${signInErr?.message}`);
  }

  const accessToken = signedIn.session.access_token;
  const claims = decodeJwtClaims(accessToken);
  const nowSec = Math.floor(Date.now() / 1000);

  assert.equal(claims.sub, created.user.id, 'JWT sub must match created user ID');
  assert.equal(claims.aud, 'authenticated', 'JWT aud must be authenticated');
  assert.ok(
    typeof claims.iss === 'string' && claims.iss.startsWith(`https://${EXPECTED_REF}.supabase.co/auth/v1`),
    `JWT issuer must belong to ${EXPECTED_REF}, got: ${claims.iss}`
  );
  assert.ok(typeof claims.exp === 'number' && claims.exp > nowSec, 'JWT must not be expired');

  const { data: verifiedUser, error: verifyErr } = await userClient.auth.getUser(accessToken);
  if (verifyErr || !verifiedUser?.user || verifiedUser.user.id !== created.user.id) {
    throw new Error(
      `Supabase Auth getUser(accessToken) verification failed for ${email}: ${verifyErr?.message || 'user mismatch'}`
    );
  }

  return {
    id: created.user.id,
    email,
    token: accessToken,
    iss: claims.iss,
    exp: claims.exp,
  };
}

async function buildWorkbookBuffer(headers, rows) {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Patients');
  ws.addRow(headers);
  for (const r of rows) {
    ws.addRow(r);
  }
  const arr = await wb.xlsx.writeBuffer();
  return Buffer.from(arr);
}

async function runImportFlow(token, clinicId, workbookBuffer, fileName) {
  // Route: POST /api/patients/import
  const createRes = await apiFetch('/api/patients/import', token, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ clinicId, fileName, fileSizeBytes: workbookBuffer.length }),
  });
  const { json: createJson } = await assertHttp(createRes, 201, {
    testName: `Create import job (${fileName})`,
    method: 'POST',
    endpoint: '/api/patients/import',
  });
  const job = createJson.job;

  // Route: POST /api/patients/import/[jobId]/rows
  const formData = new FormData();
  formData.append(
    'file',
    new Blob([workbookBuffer], {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    }),
    fileName
  );
  const uploadRes = await apiFetch(`/api/patients/import/${job.id}/rows`, token, {
    method: 'POST',
    body: formData,
  });
  const { json: uploadJson } = await assertHttp(uploadRes, 200, {
    testName: `Upload XLSX (${fileName})`,
    method: 'POST',
    endpoint: `/api/patients/import/${job.id}/rows`,
  });

  // Route: POST /api/patients/import/[jobId]/validate
  const validateRes = await apiFetch(`/api/patients/import/${job.id}/validate`, token, {
    method: 'POST',
  });
  const { json: valJson } = await assertHttp(validateRes, 200, {
    testName: `Complete validation (${fileName})`,
    method: 'POST',
    endpoint: `/api/patients/import/${job.id}/validate`,
  });

  let finalJob = valJson.job;
  let batches = 0;
  // Route: POST /api/patients/import/[jobId]/process
  while (finalJob.status === 'processing') {
    const procRes = await apiFetch(`/api/patients/import/${job.id}/process`, token, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ batchSize: 50 }),
    });
    const { json: procJson } = await assertHttp(procRes, 200, {
      testName: `Process batch ${batches + 1} (${fileName})`,
      method: 'POST',
      endpoint: `/api/patients/import/${job.id}/process`,
    });
    finalJob = procJson.job;
    batches += 1;
    if (batches > 100) throw new Error('Exceeded max batch loop iterations');
  }

  return { jobId: job.id, uploadJson, finalJob, batches };
}

async function setupSyntheticFixturesInPg({
  orgAId,
  orgBId,
  clinicA1,
  clinicB1,
  ownerA,
  adminNoPerm,
  recepImportOnly,
  ownerB,
}) {
  const client = new pg.Client({
    connectionString: testDbUrl,
    ssl: { rejectUnauthorized: false },
    connectionTimeoutMillis: 10000,
    statement_timeout: 30000,
  });
  await client.connect();
  try {
    await client.query('BEGIN');

    // Ensure profiles exist (upsert safely in case auth.users trigger already inserted them)
    await client.query(
      `
      INSERT INTO public.profiles (id, full_name, email)
      VALUES
        ($1, 'Phase42 Owner A', $2),
        ($3, 'Phase42 Admin NoPerm', $4),
        ($5, 'Phase42 Recep Import', $6),
        ($7, 'Phase42 Owner B', $8)
      ON CONFLICT (id) DO UPDATE
      SET full_name = EXCLUDED.full_name,
          email = EXCLUDED.email
      `,
      [
        ownerA.id,
        ownerA.email,
        adminNoPerm.id,
        adminNoPerm.email,
        recepImportOnly.id,
        recepImportOnly.email,
        ownerB.id,
        ownerB.email,
      ]
    );

    // Organizations (triggers auto-provision trial_pro subscription & primary owner sync)
    await client.query(
      `
      INSERT INTO public.organizations (id, name, slug, primary_owner_user_id)
      VALUES
        ($1, 'Phase42 Test Org A', $2, $3),
        ($4, 'Phase42 Test Org B', $5, $6)
      `,
      [
        orgAId,
        `p42-org-a-${orgAId.slice(0, 8)}`,
        ownerA.id,
        orgBId,
        `p42-org-b-${orgBId.slice(0, 8)}`,
        ownerB.id,
      ]
    );

    // Clinics (MAIN branches)
    await client.query(
      `
      INSERT INTO public.clinics (id, organization_id, name, code, is_active)
      VALUES
        ($1, $2, 'Main A1', 'MAIN', TRUE),
        ($3, $4, 'Main B1', 'MAIN', TRUE)
      `,
      [clinicA1, orgAId, clinicB1, orgBId]
    );

    // Lookup seeded roles & permissions
    const rolesRes = await client.query(
      "SELECT id, name FROM public.roles WHERE name IN ('Owner', 'Doctor', 'Receptionist')"
    );
    const ownerRole = rolesRes.rows.find((r) => r.name === 'Owner');
    const doctorRole = rolesRes.rows.find((r) => r.name === 'Doctor');
    const recepRole = rolesRes.rows.find((r) => r.name === 'Receptionist');
    assert.ok(ownerRole && doctorRole && recepRole, 'Seeded Owner/Doctor/Receptionist roles missing');

    const permsRes = await client.query(
      "SELECT id, code FROM public.permissions WHERE code IN ('patient.import', 'patient.export')"
    );
    const importPerm = permsRes.rows.find((p) => p.code === 'patient.import');
    assert.ok(importPerm, 'Seeded patient.import permission missing');

    const mOwnerA = crypto.randomUUID();
    const mAdminNP = crypto.randomUUID();
    const mRecep = crypto.randomUUID();
    const mOwnerB = crypto.randomUUID();

    await client.query(
      `
      INSERT INTO public.memberships (
        id, organization_id, user_id, status, is_primary_owner, org_authority, permission_mode
      )
      VALUES
        ($1, $2, $3, 'active', TRUE, 'primary_owner', 'template'),
        ($4, $2, $5, 'active', FALSE, 'administrator', 'template'),
        ($6, $2, $7, 'active', FALSE, 'none', 'template'),
        ($8, $9, $10, 'active', TRUE, 'primary_owner', 'template')
      `,
      [
        mOwnerA,
        orgAId,
        ownerA.id,
        mAdminNP,
        adminNoPerm.id,
        mRecep,
        recepImportOnly.id,
        mOwnerB,
        orgBId,
        ownerB.id,
      ]
    );

    await client.query(
      `
      INSERT INTO public.membership_roles (membership_id, role_id)
      VALUES
        ($1, $2),
        ($3, $4),
        ($5, $6),
        ($7, $2)
      `,
      [mOwnerA, ownerRole.id, mAdminNP, doctorRole.id, mRecep, recepRole.id, mOwnerB]
    );

    await client.query(
      'INSERT INTO public.membership_clinic_scopes (membership_id, clinic_id) VALUES ($1, $2)',
      [mRecep, clinicA1]
    );

    // Grant Org A Receptionist patient.import ONLY (not patient.export)
    await client.query(
      'INSERT INTO public.organization_role_permissions (organization_id, role_id, permission_id) VALUES ($1, $2, $3)',
      [orgAId, recepRole.id, importPerm.id]
    );

    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw new Error(
      `Synthetic pg fixture setup failed: ${err instanceof Error ? err.message : String(err)}`
    );
  } finally {
    await client.end();
  }
}

async function cleanupFixtures({ orgIds, createdUserIds }) {
  if (testDbUrl) {
    const client = new pg.Client({
      connectionString: testDbUrl,
      ssl: { rejectUnauthorized: false },
      connectionTimeoutMillis: 10000,
      statement_timeout: 30000,
    });
    await client.connect();
    try {
      await client.query('BEGIN');
      await client.query("SELECT set_config('healthiva.rbac_internal_sync', 'on', true)");
      await client.query(
        'ALTER TABLE public.clinics DISABLE TRIGGER trg_guard_main_and_last_active_branch'
      );
      if (orgIds.length > 0) {
        await client.query('DELETE FROM public.audit_events WHERE organization_id = ANY($1)', [orgIds]);
        await client.query('DELETE FROM public.patient_import_jobs WHERE organization_id = ANY($1)', [orgIds]);
        await client.query('DELETE FROM public.patient_export_jobs WHERE organization_id = ANY($1)', [orgIds]);
        await client.query('DELETE FROM public.patients WHERE organization_id = ANY($1)', [orgIds]);
        await client.query('DELETE FROM public.organization_role_permissions WHERE organization_id = ANY($1)', [orgIds]);
        await client.query('DELETE FROM public.memberships WHERE organization_id = ANY($1)', [orgIds]);
        await client.query('DELETE FROM public.organizations WHERE id = ANY($1)', [orgIds]);
      }
      await client.query(
        'ALTER TABLE public.clinics ENABLE TRIGGER trg_guard_main_and_last_active_branch'
      );
      const trigCheck = await client.query(
        "SELECT tgenabled FROM pg_trigger WHERE tgname = 'trg_guard_main_and_last_active_branch' AND tgrelid = 'public.clinics'::regclass"
      );
      assert.equal(
        trigCheck.rows[0]?.tgenabled,
        'O',
        'trg_guard_main_and_last_active_branch must be restored to enabled (O)'
      );
      const countsCheck = await client.query(`
        SELECT
          (SELECT COUNT(*)::int FROM public.organizations) AS orgs,
          (SELECT COUNT(*)::int FROM public.patients) AS patients,
          (SELECT COUNT(*)::int FROM public.patient_import_jobs) AS import_jobs,
          (SELECT COUNT(*)::int FROM public.patient_export_jobs) AS export_jobs
      `);
      assert.deepEqual(
        countsCheck.rows[0],
        { orgs: 0, patients: 0, import_jobs: 0, export_jobs: 0 },
        'Cleanup verification failed: leftover synthetic records detected'
      );
      await client.query('COMMIT');
      console.log('[Cleanup] Transactional DB cleanup, 0-row verification & trigger restoration passed.');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      await client.end();
    }
  } else if (orgIds.length > 0) {
    await admin.from('patient_import_jobs').delete().in('organization_id', orgIds);
    await admin.from('patient_export_jobs').delete().in('organization_id', orgIds);
    await admin.from('patients').delete().in('organization_id', orgIds);
    await admin.from('organization_role_permissions').delete().in('organization_id', orgIds);
    await admin.from('memberships').delete().in('organization_id', orgIds);
    const { error: orgDelErr } = await admin.from('organizations').delete().in('id', orgIds);
    if (orgDelErr) {
      console.warn(
        `[Cleanup Note] Organization deletion blocked by MAIN branch guard (${orgDelErr.message}). Set TEST_DATABASE_URL or run recovery_cleanup_healthiva_db_testing.sql for orgIds: ${orgIds.join(', ')}`
      );
    }
  }

  for (const uid of createdUserIds) {
    await admin.auth.admin.deleteUser(uid);
  }
}

async function main() {
  const createdUserIds = [];
  let orgAId = null;
  let orgBId = null;
  let fixturesCreated = false;

  try {
    console.log(
      `[Preflight] Project Ref: ${EXPECTED_REF} | Supabase API: ${supabaseUrl} | Pooler: ${parsedDbUrl.hostname}:${parsedDbUrl.port}${parsedDbUrl.pathname} | HTTP Server: ${baseUrl}`
    );

    // Empty disposable DB preflight check BEFORE creating any fixtures
    const preflightClient = new pg.Client({
      connectionString: testDbUrl,
      ssl: { rejectUnauthorized: false },
      connectionTimeoutMillis: 10000,
      statement_timeout: 15000,
    });
    await preflightClient.connect();
    try {
      const pf = await preflightClient.query(`
        SELECT
          (SELECT COUNT(*)::int FROM public.organizations) AS orgs,
          (SELECT COUNT(*)::int FROM public.patients) AS patients,
          (SELECT COUNT(*)::int FROM public.patient_import_jobs) AS import_jobs,
          (SELECT COUNT(*)::int FROM public.patient_export_jobs) AS export_jobs
      `);
      const row = pf.rows[0];
      assert.deepEqual(
        row,
        { orgs: 0, patients: 0, import_jobs: 0, export_jobs: 0 },
        `ABORTED: Testing database is not empty (${JSON.stringify(row)})`
      );
    } finally {
      await preflightClient.end();
    }

    // Verify server is up and enforcing auth BEFORE creating any fixtures
    const preflightProbe = await apiFetch('/api/patients/import/context', null);
    assert.equal(
      preflightProbe.status,
      401,
      `Expected 401 from ${baseUrl}/api/patients/import/context unauthenticated, got ${preflightProbe.status}`
    );

    // 1. Create synthetic auth users & acquire real JWTs (isolated per user + getUser verified)
    console.log(`[Fixture Setup] Creating synthetic auth users (mode=${AUTH_DIAG_ONLY ? 'auth-diag' : 'full'})...`);
    fixturesCreated = true;
    const ownerA = await createAuthedUser('p42_owner_a', 'Phase42 Owner A');
    createdUserIds.push(ownerA.id);
    console.log(
      `[Auth Verified] ownerA userId=${ownerA.id} iss=${ownerA.iss} exp=${new Date(ownerA.exp * 1000).toISOString()}`
    );

    if (AUTH_DIAG_ONLY) {
      // Minimal 1-org, 1-clinic diagnostic fixture
      orgAId = crypto.randomUUID();
      const clinicA1 = crypto.randomUUID();
      const client = new pg.Client({
        connectionString: testDbUrl,
        ssl: { rejectUnauthorized: false },
        connectionTimeoutMillis: 10000,
        statement_timeout: 30000,
      });
      await client.connect();
      try {
        await client.query('BEGIN');
        await client.query(
          `INSERT INTO public.profiles (id, full_name, email) VALUES ($1, 'Phase42 Diag Owner', $2)
           ON CONFLICT (id) DO UPDATE SET full_name = EXCLUDED.full_name, email = EXCLUDED.email`,
          [ownerA.id, ownerA.email]
        );
        await client.query(
          `INSERT INTO public.organizations (id, name, slug, primary_owner_user_id) VALUES ($1, 'Phase42 Diag Org', $2, $3)`,
          [orgAId, `p42-org-a-${orgAId.slice(0, 8)}`, ownerA.id]
        );
        await client.query(
          `INSERT INTO public.clinics (id, organization_id, name, code, is_active) VALUES ($1, $2, 'Main A1', 'MAIN', TRUE)`,
          [clinicA1, orgAId]
        );
        const roleRow = await client.query("SELECT id FROM public.roles WHERE name = 'Owner' LIMIT 1");
        const mId = crypto.randomUUID();
        await client.query(
          `INSERT INTO public.memberships (id, organization_id, user_id, status, is_primary_owner, org_authority, permission_mode)
           VALUES ($1, $2, $3, 'active', TRUE, 'primary_owner', 'template')`,
          [mId, orgAId, ownerA.id]
        );
        await client.query(
          'INSERT INTO public.membership_roles (membership_id, role_id) VALUES ($1, $2)',
          [mId, roleRow.rows[0].id]
        );
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw err;
      } finally {
        await client.end();
      }

      const diagRes = await apiFetch('/api/patients/import/context', ownerA.token);
      const diagText = await diagRes.text();
      let diagJson = {};
      try {
        diagJson = JSON.parse(diagText);
      } catch {
        diagJson = {};
      }
      const diagCtx = diagJson.context;
      const returnedClinicIds = Array.isArray(diagCtx?.clinics)
        ? diagCtx.clinics.map((c) => c.id)
        : [];
      console.log(
        `[Context Diag] status=${diagRes.status} expectedOrg=${orgAId} returnedOrg=${diagCtx?.organizationId ?? 'null'} expectedClinic=${clinicA1} returnedClinics=${JSON.stringify(returnedClinicIds)} count=${returnedClinicIds.length} apiCode=${diagJson.code ?? 'none'}`
      );
      if (diagRes.status !== 200) {
        console.error(`[Auth Diag Error] HTTP ${diagRes.status} body=${diagText}`);
      }
      assert.equal(diagRes.status, 200, `Auth diag expected 200, got ${diagRes.status}: ${diagText}`);
      assert.equal(diagCtx?.organizationId, orgAId, 'Returned organizationId must match synthetic orgAId');
      assert.ok(
        returnedClinicIds.includes(clinicA1),
        `Returned clinics must contain synthetic clinicA1 (expected ${clinicA1}, got ${JSON.stringify(returnedClinicIds)})`
      );
      console.log('AUTH DIAGNOSTIC PASSED: Server accepted testing JWT and returned matching org/clinic.');
      return;
    }

    const adminNoPerm = await createAuthedUser('p42_admin_np', 'Phase42 Admin NoPerm');
    const recepImportOnly = await createAuthedUser('p42_recep', 'Phase42 Recep Import');
    const ownerB = await createAuthedUser('p42_owner_b', 'Phase42 Owner B');
    createdUserIds.push(adminNoPerm.id, recepImportOnly.id, ownerB.id);

    // 2. Create synthetic Orgs, Clinics, Memberships & Role Permissions via pg Session Pooler
    console.log('[Fixture Setup] Creating synthetic orgs, clinics, memberships, and role grants in pg...');
    orgAId = crypto.randomUUID();
    orgBId = crypto.randomUUID();
    const clinicA1 = crypto.randomUUID();
    const clinicB1 = crypto.randomUUID();

    await setupSyntheticFixturesInPg({
      orgAId,
      orgBId,
      clinicA1,
      clinicB1,
      ownerA,
      adminNoPerm,
      recepImportOnly,
      ownerB,
    });
    console.log('[Fixture Setup] Synthetic fixtures ready.');

    // 3. Verify Next.js server points to the exact same bzpsuiktsemwtzqcetdx DB!
    // Route 1: GET /api/patients/import/context
    const ctxRes = await apiFetch('/api/patients/import/context', ownerA.token);
    const ctxBodyText = await ctxRes.text();
    if (ctxRes.status !== 200) {
      console.error(`[Context API Error] HTTP ${ctxRes.status} body=${ctxBodyText}`);
    }
    assert.equal(ctxRes.status, 200, `Server must accept JWT from healthiva-db-testing (got ${ctxRes.status}: ${ctxBodyText})`);
    const ctxJson = JSON.parse(ctxBodyText);
    assert.ok(
      Array.isArray(ctxJson.context?.clinics) && ctxJson.context.clinics.some((c) => c.id === clinicA1),
      'Server must return synthetic clinicA1 from healthiva-db-testing (server DB mismatch check)'
    );

    const adminDeniedRes = await apiFetch('/api/patients/import', adminNoPerm.token, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ clinicId: clinicA1, fileName: 'denied.xlsx' }),
    });
    assert.equal(adminDeniedRes.status, 403, 'Administrator without explicit patient.import must get 403');

    // 4. Route 2: GET /api/patients/import/template
    const tplRes = await apiFetch(`/api/patients/import/template?clinic_id=${clinicA1}`, ownerA.token);
    assert.equal(tplRes.status, 200);
    const tplBuf = Buffer.from(await tplRes.arrayBuffer());
    const tplWb = new ExcelJS.Workbook();
    await tplWb.xlsx.load(tplBuf);
    assert.ok(tplWb.getWorksheet('Patients'), 'Template must have Patients worksheet');
    assert.ok(tplWb.getWorksheet('Instructions'), 'Template must have Instructions worksheet');

    // 5. Test 1-patient flow + idempotent retry + altered-workbook rejection
    const singleBuf = await buildWorkbookBuffer(
      ['Full Name *', 'Mobile Number', 'Gender', 'Date of Birth', 'Address'],
      [['=1+1 Formula Name', '9876543210', 'female', '1990-05-10', 'Surat']]
    );

    const retryCreateRes = await apiFetch('/api/patients/import', recepImportOnly.token, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        clinicId: clinicA1,
        fileName: 'retry_check.xlsx',
        fileSizeBytes: singleBuf.length,
      }),
    });
    const { json: retryCreateJson } = await assertHttp(retryCreateRes, 201, {
      testName: 'Create retry-check import job',
      method: 'POST',
      endpoint: '/api/patients/import',
    });
    const retryJob = retryCreateJson.job;

    const fd1 = new FormData();
    fd1.append('file', new Blob([singleBuf], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }), 'retry_check.xlsx');
    const up1 = await apiFetch(`/api/patients/import/${retryJob.id}/rows`, recepImportOnly.token, { method: 'POST', body: fd1 });
    await assertHttp(up1, 200, {
      testName: 'Initial upload XLSX',
      method: 'POST',
      endpoint: `/api/patients/import/${retryJob.id}/rows`,
    });

    // Route: GET /api/patients/import/[jobId]/rows
    const listRowsRes = await apiFetch(`/api/patients/import/${retryJob.id}/rows?page=1&page_size=20`, recepImportOnly.token);
    await assertHttp(listRowsRes, 200, {
      testName: 'List paginated validation rows',
      method: 'GET',
      endpoint: `/api/patients/import/${retryJob.id}/rows`,
    });

    // Identical retry must succeed idempotently
    const fd2 = new FormData();
    fd2.append('file', new Blob([singleBuf], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }), 'retry_check.xlsx');
    const up2 = await apiFetch(`/api/patients/import/${retryJob.id}/rows`, recepImportOnly.token, { method: 'POST', body: fd2 });
    await assertHttp(up2, 200, {
      testName: 'Idempotent identical workbook retry',
      method: 'POST',
      endpoint: `/api/patients/import/${retryJob.id}/rows`,
    });

    // Altered workbook with same row count must return 409
    const alteredBuf = await buildWorkbookBuffer(
      ['Full Name *', 'Mobile Number', 'Gender', 'Date of Birth', 'Address'],
      [['Different Patient', '9876543210', 'female', '1990-05-10', 'Surat']]
    );
    const fd3 = new FormData();
    fd3.append('file', new Blob([alteredBuf], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }), 'retry_check.xlsx');
    const up3 = await apiFetch(`/api/patients/import/${retryJob.id}/rows`, recepImportOnly.token, { method: 'POST', body: fd3 });
    await assertHttp(up3, 409, {
      testName: 'Reject altered workbook on retry',
      method: 'POST',
      endpoint: `/api/patients/import/${retryJob.id}/rows`,
    });

    // Route: POST /api/patients/import/[jobId]/cancel
    const cancelRes = await apiFetch(`/api/patients/import/${retryJob.id}/cancel`, recepImportOnly.token, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reasonCode: 'USER_REQUESTED' }),
    });
    await assertHttp(cancelRes, 200, {
      testName: 'Cancel validating import job',
      method: 'POST',
      endpoint: `/api/patients/import/${retryJob.id}/cancel`,
    });

    // Import 1 patient cleanly
    const singleFlow = await runImportFlow(recepImportOnly.token, clinicA1, singleBuf, 'single.xlsx');
    assert.equal(singleFlow.finalJob.status, 'completed');
    assert.equal(singleFlow.finalJob.successfulRows, 1);

    // Route: GET /api/patients/import/[jobId] & cross-tenant isolation
    const statusRes = await apiFetch(`/api/patients/import/${singleFlow.jobId}`, recepImportOnly.token);
    assert.equal(statusRes.status, 200);
    const statusJson = await statusRes.json();
    assert.equal(statusJson.job.lease_token, undefined, 'Must never expose lease_token');

    const crossTenantRes = await apiFetch(`/api/patients/import/${singleFlow.jobId}`, ownerB.token);
    assert.equal(crossTenantRes.status, 403, 'Org B owner must get 403 for Org A job');

    // Test duplicate warning + PATCH /api/patients/import/[jobId]/duplicates (skip)
    const dupBuf = await buildWorkbookBuffer(
      ['Full Name *', 'Mobile Number', 'Gender', 'Date of Birth', 'Address'],
      [['=1+1 Formula Name', '9876543210', 'female', '1990-05-10', 'Surat']]
    );
    const dupCreateRes = await apiFetch('/api/patients/import', ownerA.token, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ clinicId: clinicA1, fileName: 'dup_skip.xlsx', fileSizeBytes: dupBuf.length }),
    });
    const { json: dupCreateJson } = await assertHttp(dupCreateRes, 201, {
      testName: 'Create duplicate-skip job',
      method: 'POST',
      endpoint: '/api/patients/import',
    });
    const dupJob = dupCreateJson.job;
    const dupFd = new FormData();
    dupFd.append('file', new Blob([dupBuf], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }), 'dup_skip.xlsx');
    const dupUpRes = await apiFetch(`/api/patients/import/${dupJob.id}/rows`, ownerA.token, { method: 'POST', body: dupFd });
    await assertHttp(dupUpRes, 200, {
      testName: 'Upload duplicate row XLSX',
      method: 'POST',
      endpoint: `/api/patients/import/${dupJob.id}/rows`,
    });
    const dupRowsRes = await apiFetch(`/api/patients/import/${dupJob.id}/rows?page=1&page_size=10`, ownerA.token);
    const { json: dupRowsJson } = await assertHttp(dupRowsRes, 200, {
      testName: 'Fetch duplicate row',
      method: 'GET',
      endpoint: `/api/patients/import/${dupJob.id}/rows`,
    });
    const dupClientRowId = dupRowsJson.items?.[0]?.clientRowId;
    assert.ok(dupClientRowId, 'Duplicate job row clientRowId must be returned');

    // Route: POST /api/patients/import/[jobId]/duplicates
    const dupPostRes = await apiFetch(`/api/patients/import/${dupJob.id}/duplicates`, ownerA.token, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ decisions: [{ clientRowId: dupClientRowId, decision: 'skip' }] }),
    });
    await assertHttp(dupPostRes, 200, {
      testName: 'Save duplicate skip decision',
      method: 'POST',
      endpoint: `/api/patients/import/${dupJob.id}/duplicates`,
    });
    const dupValRes = await apiFetch(`/api/patients/import/${dupJob.id}/validate`, ownerA.token, { method: 'POST' });
    const { json: dupValJson } = await assertHttp(dupValRes, 200, {
      testName: 'Complete validation for all-skipped job',
      method: 'POST',
      endpoint: `/api/patients/import/${dupJob.id}/validate`,
    });
    assert.equal(dupValJson.job.skippedRows, 1);

    // Route: GET /api/patients/import/[jobId]/errors
    const errReportRes = await apiFetch(`/api/patients/import/${dupJob.id}/errors`, ownerA.token);
    assert.equal(errReportRes.status, 200, 'Error report download must return 200');
    const errWb = new ExcelJS.Workbook();
    await errWb.xlsx.load(Buffer.from(await errReportRes.arrayBuffer()));
    assert.ok(errWb.getWorksheet('Import Errors'), 'Error report must contain Import Errors sheet');

    // Receptionist without patient.export must get 403 on export
    const recepExportDenied = await apiFetch('/api/patients/export', recepImportOnly.token, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ filters: { clinicId: clinicA1 } }),
    });
    await assertHttp(recepExportDenied, 403, {
      testName: 'Receptionist without patient.export denied',
      method: 'POST',
      endpoint: '/api/patients/export',
    });

    // 6. Test 51-patient multi-batch (50 + 1)
    const rows51 = Array.from({ length: 51 }, (_, i) => [
      `Batch51 Patient ${i + 1}`,
      `980000${String(i + 1).padStart(4, '0')}`,
      'male',
      '1988-01-15',
      'Surat',
    ]);
    const buf51 = await buildWorkbookBuffer(
      ['Full Name *', 'Mobile Number', 'Gender', 'Date of Birth', 'Address'],
      rows51
    );
    const flow51 = await runImportFlow(ownerA.token, clinicA1, buf51, 'patients_51.xlsx');
    assert.equal(flow51.finalJob.successfulRows, 51);
    assert.equal(flow51.batches, 2);

    // 7. Test 101-patient multi-batch (50 + 50 + 1)
    const rows101 = Array.from({ length: 101 }, (_, i) => [
      `Batch101 Patient ${i + 1}`,
      `970000${String(i + 1).padStart(4, '0')}`,
      'other',
      '1992-07-20',
      'Surat',
    ]);
    const buf101 = await buildWorkbookBuffer(
      ['Full Name *', 'Mobile Number', 'Gender', 'Date of Birth', 'Address'],
      rows101
    );
    const flow101 = await runImportFlow(ownerA.token, clinicA1, buf101, 'patients_101.xlsx');
    assert.equal(flow101.finalJob.successfulRows, 101);
    assert.equal(flow101.batches, 3);

    // 8. Test 1,000-patient performance benchmark (measured)
    const t0 = Date.now();
    const rows1000 = Array.from({ length: 1000 }, (_, i) => [
      `Perf1000 Patient ${i + 1}`,
      `960000${String(i + 1).padStart(4, '0')}`,
      'female',
      '1995-03-01',
      'Surat',
    ]);
    const buf1000 = await buildWorkbookBuffer(
      ['Full Name *', 'Mobile Number', 'Gender', 'Date of Birth', 'Address'],
      rows1000
    );
    const flow1000 = await runImportFlow(ownerA.token, clinicA1, buf1000, 'patients_1000.xlsx');
    const elapsedMs = Date.now() - t0;
    assert.equal(flow1000.finalJob.successfulRows, 1000);
    console.log(`[Benchmark] 1,000-patient end-to-end import completed in ${elapsedMs} ms (${flow1000.batches} batches)`);

    // 9. Route: GET /api/patients/import (history)
    const histRes = await apiFetch('/api/patients/import?page=1&limit=20', ownerA.token);
    assert.equal(histRes.status, 200);

    // 10. Export routes: POST /api/patients/export, GET /api/patients/export/[jobId], GET /api/patients/export/[jobId]/download
    const expCreate = await apiFetch('/api/patients/export', ownerA.token, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ filters: { clinicId: clinicA1 } }),
    });
    const { json: expCreateJson } = await assertHttp(expCreate, 201, {
      testName: 'Create patient export job',
      method: 'POST',
      endpoint: '/api/patients/export',
    });
    const expJob = expCreateJson.job;

    const expJobRes = await apiFetch(`/api/patients/export/${expJob.id}`, ownerA.token);
    await assertHttp(expJobRes, 200, {
      testName: 'Get export job status',
      method: 'GET',
      endpoint: `/api/patients/export/${expJob.id}`,
    });

    const expDl = await apiFetch(`/api/patients/export/${expJob.id}/download`, ownerA.token);
    assert.equal(expDl.status, 200);
    const expWb = new ExcelJS.Workbook();
    await expWb.xlsx.load(Buffer.from(await expDl.arrayBuffer()));
    const expSheet = expWb.getWorksheet('Patients');
    assert.ok(expSheet && expSheet.rowCount >= 1154, 'Exported workbook must contain all 1,153 imported patients');
    const formulaCellText = String(expSheet.getRow(2).getCell(2).value || '');
    assert.ok(formulaCellText.startsWith("'="), `Formula injection must be escaped, got: ${formulaCellText}`);

    // 11. Verify actual database audit_events records created by Migration 26
    const auditClient = new pg.Client({
      connectionString: testDbUrl,
      ssl: { rejectUnauthorized: false },
      connectionTimeoutMillis: 10000,
      statement_timeout: 15000,
    });
    await auditClient.connect();
    try {
      const auditRes = await auditClient.query(
        `
        SELECT action, COUNT(*)::int AS cnt
        FROM public.audit_events
        WHERE organization_id = $1
          AND action IN ('patient_import.created', 'patient_export.created', 'patient_export.completed')
        GROUP BY action
        `,
        [orgAId]
      );
      const counts = new Map(auditRes.rows.map((r) => [r.action, r.cnt]));
      assert.ok((counts.get('patient_import.created') || 0) >= 1, 'Expected patient_import.created audit event');
      assert.equal(counts.get('patient_export.created'), 1, 'Expected exactly 1 patient_export.created audit event');
      assert.equal(counts.get('patient_export.completed'), 1, 'Expected exactly 1 patient_export.completed audit event');
    } finally {
      await auditClient.end();
    }

    console.log('ALL 13 LIVE HTTP API ROUTES, AUDIT EVENTS & INTEGRATION TESTS PASSED.');
  } finally {
    if (fixturesCreated) {
      try {
        await cleanupFixtures({
          orgIds: [orgAId, orgBId].filter(Boolean),
          createdUserIds,
        });
      } catch (cleanupErr) {
        console.error(
          '[Cleanup Warning] Fixture cleanup encountered an error (original test result preserved):',
          cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr)
        );
      }
    }
  }
}

main().catch((err) => {
  console.error('LIVE HTTP TEST FAILED:', err);
  process.exit(1);
});
