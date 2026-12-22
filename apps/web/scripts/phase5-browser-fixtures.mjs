import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createClient } from '@supabase/supabase-js';
import ExcelJS from 'exceljs';
import pg from 'pg';

const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
const dbUrl = process.env.TEST_DATABASE_URL;
const mode = process.argv[2] || 'setup';

assert.ok(supabaseUrl?.includes('bzpsuiktsemwtzqcetdx'), 'Must target healthiva-db-testing');
assert.ok(serviceRoleKey, 'SUPABASE_SERVICE_ROLE_KEY required');
assert.ok(dbUrl?.includes('bzpsuiktsemwtzqcetdx'), 'TEST_DATABASE_URL must target bzpsuiktsemwtzqcetdx');

const admin = createClient(supabaseUrl, serviceRoleKey, {
  auth: { autoRefreshToken: false, persistSession: false },
});

const pgClient = new pg.Client({
  connectionString: dbUrl,
  ssl: { rejectUnauthorized: false },
});

const STATE_PATH = path.resolve(
  'C:/Users/Admin/.gemini/antigravity/brain/81826e1b-edbf-48f5-b2ec-1ce5fe3c7f9f/scratch/phase5_browser_state.json'
);
const UPLOAD_PATH = path.resolve(
  'C:/Users/Admin/.gemini/antigravity/brain/81826e1b-edbf-48f5-b2ec-1ce5fe3c7f9f/browser_sandbox/uploads/phase5_browser_test.xlsx'
);

async function createUser(email, password, fullName) {
  const { data, error } = await admin.auth.admin.createUser({
    email,
    password,
    email_confirm: true,
    user_metadata: { full_name: fullName },
  });
  assert.ifError(error);
  return data.user.id;
}

async function setup() {
  await pgClient.connect();
  const pf = await pgClient.query('SELECT COUNT(*)::int AS orgs FROM public.organizations');
  assert.equal(pf.rows[0].orgs, 0, 'healthiva-db-testing must be empty before browser test setup');

  const password = `P5_${crypto.randomBytes(8).toString('hex')}!`;
  const ownerEmail = 'p5_owner@healthiva.test';
  const expEmail = 'p5_exp_rec@healthiva.test';
  const noneEmail = 'p5_none_rec@healthiva.test';

  const ownerId = await createUser(ownerEmail, password, 'Phase5 Owner');
  const expId = await createUser(expEmail, password, 'Phase5 Export Recep');
  const noneId = await createUser(noneEmail, password, 'Phase5 NoPerm Recep');

  const orgId = crypto.randomUUID();
  const clinicA1 = crypto.randomUUID();
  const clinicA2 = crypto.randomUUID();
  const formDefId = crypto.randomUUID();
  const v1Id = crypto.randomUUID();
  const existingPatId = crypto.randomUUID();

  await pgClient.query('BEGIN');
  await pgClient.query(
    'INSERT INTO public.profiles (id, full_name, email) VALUES ($1, $2, $3), ($4, $5, $6), ($7, $8, $9) ON CONFLICT (id) DO NOTHING',
    [ownerId, 'Phase5 Owner', ownerEmail, expId, 'Phase5 Export Recep', expEmail, noneId, 'Phase5 NoPerm Recep', noneEmail]
  );
  await pgClient.query(
    'INSERT INTO public.organizations (id, name, slug, primary_owner_user_id) VALUES ($1, $2, $3, $4)',
    [orgId, 'Phase5 Test Clinic', `p5-clinic-${orgId.slice(0, 8)}`, ownerId]
  );
  await pgClient.query(
    "INSERT INTO public.clinics (id, organization_id, name, code, is_active) VALUES ($1, $2, 'Main Branch', 'MAIN', TRUE), ($3, $2, 'West Branch', 'WEST', TRUE)",
    [clinicA1, orgId, clinicA2]
  );

  const rolesRes = await pgClient.query("SELECT id, name FROM public.roles WHERE name IN ('Owner', 'Receptionist')");
  const ownerRole = rolesRes.rows.find((r) => r.name === 'Owner');
  const recepRole = rolesRes.rows.find((r) => r.name === 'Receptionist');

  const mOwn = crypto.randomUUID();
  const mExp = crypto.randomUUID();
  const mNone = crypto.randomUUID();

  await pgClient.query(
    `INSERT INTO public.memberships (id, organization_id, user_id, status, is_primary_owner, org_authority, permission_mode, custom_permissions)
     VALUES ($1, $2, $3, 'active', TRUE, 'primary_owner', 'template', NULL),
            ($4, $2, $5, 'active', FALSE, 'none', 'custom', ARRAY['patient.register', 'patient.export']),
            ($6, $2, $7, 'active', FALSE, 'none', 'custom', ARRAY['patient.register'])`,
    [mOwn, orgId, ownerId, mExp, expId, mNone, noneId]
  );
  await pgClient.query(
    'INSERT INTO public.membership_roles (membership_id, role_id) VALUES ($1, $2), ($3, $4), ($5, $4)',
    [mOwn, ownerRole.id, mExp, recepRole.id, mNone]
  );
  await pgClient.query(
    'INSERT INTO public.membership_clinic_scopes (membership_id, clinic_id) VALUES ($1, $2), ($3, $2)',
    [mExp, clinicA1, mNone]
  );
  await pgClient.query(
    "INSERT INTO public.subscriptions (organization_id, plan_code, status, trial_ends_at) VALUES ($1, 'trial_pro', 'trialing', NOW() + INTERVAL '30 days') ON CONFLICT (organization_id) DO UPDATE SET status = 'trialing'",
    [orgId]
  );
  await pgClient.query(
    `INSERT INTO public.organization_settings (organization_id, specialty_template, workflow_json, brand_json, modules_json)
     VALUES ($1, 'general_clinic', $2::jsonb, $3::jsonb, $4::jsonb)
     ON CONFLICT (organization_id) DO NOTHING`,
    [
      orgId,
      JSON.stringify({
        consultation_fee: 30000,
        followup_fee: 15000,
        emergency_fee: 50000,
        token_style: 'T-###',
        reset_daily: true,
      }),
      JSON.stringify({
        print_header: 'Phase5 Test Clinic',
        logo_url: null,
      }),
      JSON.stringify({
        reception: true,
        billing: true,
        whatsapp_reminders: true,
        pharmacy: false,
      }),
    ]
  );

  const schema = [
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
      options: [{ id: 'opt_o_pos', label: 'O+' }, { id: 'opt_a_pos', label: 'A+' }],
      validation_rules: {},
    },
  ];

  await pgClient.query(
    "INSERT INTO public.form_definitions (id, organization_id, entity_type, form_key, title, status, current_version_number) VALUES ($1, $2, 'patient', 'patient_default', 'Patient Form', 'published', 1)",
    [formDefId, orgId]
  );
  await pgClient.query(
    'INSERT INTO public.form_version_snapshots (id, form_definition_id, organization_id, version_number, base_schema, branch_schemas) VALUES ($1, $2, $3, 1, $4::jsonb, $5::jsonb)',
    [v1Id, formDefId, orgId, JSON.stringify(schema), JSON.stringify({ [clinicA1]: schema, [clinicA2]: schema })]
  );
  await pgClient.query('UPDATE public.form_definitions SET current_version_id = $1 WHERE id = $2', [v1Id, formDefId]);

  await pgClient.query(
    "INSERT INTO public.patients (id, organization_id, primary_clinic_id, full_name, mobile, status, form_version_id, custom_fields) VALUES ($1, $2, $3, 'Cross Branch Patient', '+919811112222', 'active', $4, '{}'::jsonb)",
    [existingPatId, orgId, clinicA2, v1Id]
  );
  await pgClient.query('COMMIT');

  // Build valid .xlsx upload workbook matching clinicA1 + v1Id
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Patients');
  ws.addRow(['Full Name *', 'Mobile Number', 'Gender', 'Date of Birth', 'Email', 'Address', 'Patient Code (Auto if blank)', 'Blood Group']);
  ws.addRow(['Aarav BrowserTest', '9822334455', 'Male', '1990-05-12', 'aarav@example.com', 'Surat', '', 'O+']);
  ws.addRow(['Cross Branch Patient', '9811112222', 'Male', '', '', '', '', 'A+']);

  const metaSheet = wb.addWorksheet('_HealthivaMeta', { state: 'veryHidden' });
  metaSheet.getCell('A1').value = JSON.stringify({
    schemaVersion: 1,
    clinicId: clinicA1,
    formDefinitionId: formDefId,
    formVersionId: v1Id,
    versionNumber: 1,
    columns: [
      { colIndex: 1, header: 'Full Name *', fieldKey: 'full_name', isStandard: true, fieldType: 'text' },
      { colIndex: 2, header: 'Mobile Number', fieldKey: 'mobile', isStandard: true, fieldType: 'phone' },
      { colIndex: 3, header: 'Gender', fieldKey: 'gender', isStandard: true, fieldType: 'text' },
      { colIndex: 4, header: 'Date of Birth', fieldKey: 'date_of_birth', isStandard: true, fieldType: 'date' },
      { colIndex: 5, header: 'Email', fieldKey: 'email', isStandard: true, fieldType: 'email' },
      { colIndex: 6, header: 'Address', fieldKey: 'address', isStandard: true, fieldType: 'long_text' },
      { colIndex: 7, header: 'Patient Code (Auto if blank)', fieldKey: 'patient_code', isStandard: true, fieldType: 'text' },
      { colIndex: 8, header: 'Blood Group', fieldKey: 'blood_group', isStandard: false, fieldType: 'single_select' },
    ],
  });

  await fs.mkdir(path.dirname(UPLOAD_PATH), { recursive: true });
  await fs.writeFile(UPLOAD_PATH, Buffer.from(await wb.xlsx.writeBuffer()));

  await fs.mkdir(path.dirname(STATE_PATH), { recursive: true });
  await fs.writeFile(
    STATE_PATH,
    JSON.stringify({ orgId, clinicA1, clinicA2, ownerEmail, expEmail, noneEmail, password, userIds: [ownerId, expId, noneId] }, null, 2)
  );
  console.log(JSON.stringify({ status: 'READY', ownerEmail, expEmail, noneEmail, password, uploadFile: 'phase5_browser_test.xlsx' }));
  await pgClient.end();
}

async function cleanup() {
  const raw = await fs.readFile(STATE_PATH, 'utf8');
  const state = JSON.parse(raw);
  await pgClient.connect();
  await pgClient.query('BEGIN');
  await pgClient.query("SELECT set_config('healthiva.rbac_internal_sync', 'on', true)");
  await pgClient.query('ALTER TABLE public.clinics DISABLE TRIGGER trg_guard_main_and_last_active_branch');
  await pgClient.query('ALTER TABLE public.form_version_snapshots DISABLE TRIGGER trg_prevent_snapshot_update');
  await pgClient.query('ALTER TABLE public.payments DISABLE TRIGGER USER');
  await pgClient.query('ALTER TABLE public.invoice_items DISABLE TRIGGER USER');
  await pgClient.query('ALTER TABLE public.invoices DISABLE TRIGGER USER');
  await pgClient.query('DELETE FROM public.audit_events WHERE organization_id = $1', [state.orgId]);
  await pgClient.query('DELETE FROM public.payments WHERE organization_id = $1', [state.orgId]);
  await pgClient.query('DELETE FROM public.invoice_items WHERE invoice_id IN (SELECT id FROM public.invoices WHERE organization_id = $1)', [state.orgId]);
  await pgClient.query('DELETE FROM public.invoices WHERE organization_id = $1', [state.orgId]);
  await pgClient.query('ALTER TABLE public.invoices ENABLE TRIGGER USER');
  await pgClient.query('ALTER TABLE public.invoice_items ENABLE TRIGGER USER');
  await pgClient.query('ALTER TABLE public.payments ENABLE TRIGGER USER');
  await pgClient.query('DELETE FROM public.encounters WHERE organization_id = $1', [state.orgId]);
  await pgClient.query('DELETE FROM public.appointments WHERE organization_id = $1', [state.orgId]);
  await pgClient.query('DELETE FROM public.patient_import_jobs WHERE organization_id = $1', [state.orgId]);
  await pgClient.query('DELETE FROM public.patient_export_jobs WHERE organization_id = $1', [state.orgId]);
  await pgClient.query('DELETE FROM public.patients WHERE organization_id = $1', [state.orgId]);
  await pgClient.query('UPDATE public.form_definitions SET current_version_id = NULL WHERE organization_id = $1', [state.orgId]);
  await pgClient.query('DELETE FROM public.form_version_snapshots WHERE organization_id = $1', [state.orgId]);
  await pgClient.query('DELETE FROM public.form_definitions WHERE organization_id = $1', [state.orgId]);
  await pgClient.query('DELETE FROM public.memberships WHERE organization_id = $1', [state.orgId]);
  await pgClient.query('DELETE FROM public.organizations WHERE id = $1', [state.orgId]);
  await pgClient.query('ALTER TABLE public.form_version_snapshots ENABLE TRIGGER trg_prevent_snapshot_update');
  await pgClient.query('ALTER TABLE public.clinics ENABLE TRIGGER trg_guard_main_and_last_active_branch');
  const verify = await pgClient.query(
    'SELECT (SELECT COUNT(*)::int FROM public.organizations) AS orgs, (SELECT COUNT(*)::int FROM public.audit_events) AS audits, (SELECT COUNT(*)::int FROM public.patients) AS patients'
  );
  assert.deepEqual(verify.rows[0], { orgs: 0, audits: 0, patients: 0 });
  await pgClient.query('COMMIT');
  for (const uid of state.userIds) {
    await admin.auth.admin.deleteUser(uid);
  }
  await pgClient.end();
  console.log('BROWSER_CLEANUP_OK');
}

if (mode === 'cleanup') {
  await cleanup();
} else {
  await setup();
}
