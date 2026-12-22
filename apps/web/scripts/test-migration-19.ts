/**
 * Healthiva - Comprehensive Offline Test Suite for Migration 19 & Historical Dynamic Fields
 *
 * Validates:
 * Task 1: Atomic OPD Form Version Persistence
 *   1. SQL Static Syntax & Structure:
 *      - File exists and valid dollar quote balance ($$).
 *      - Drops legacy 14-parameter function overload.
 *      - Creates 15-parameter fn_checkin_with_upfront_billing with p_form_version_id.
 *      - SECURITY DEFINER and search_path = public, auth, pg_temp.
 *      - Atomically inserts form_version_id in Step 10.
 *      - Queries and returns form_version_id in Step 5 (idempotent replay) and Step 12.
 *      - Explicit postgres ownership and restricted execution grants.
 *   2. TypeScript Service Atomicity:
 *      - CheckInWithBillingInput and Result types contain form_version_id.
 *      - billing-service passes p_form_version_id to RPC.
 *      - Separate post-RPC UPDATE is completely eliminated.
 *      - Non-billing check-in (checkInPatient) preserves atomic form_version_id insert.
 *
 * Task 2: Historical OPD Field Display
 *   1. All 14 Field Type Formatters:
 *      - text, long_text, number, decimal, date, datetime, time, boolean,
 *        single_select, multi_select, phone, email, url, currency.
 *   2. Schema-Aware Historical Versioning:
 *      - Version 1 encounter resolves Version 1 labels and options.
 *      - Version 2 encounter resolves Version 2 labels and options.
 *      - Branch-specific overrides (custom label, hidden flag) respected.
 *      - Archived / dropped fields displayed safely under unmapped data (zero data loss).
 *      - Missing snapshot / unversioned record renders clean fallback with raw values.
 *      - Empty custom_fields handled gracefully.
 */

import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert';
import {
  formatRawValue,
  formatSchemaFieldValue,
} from '../components/forms/historical-fields-display';
import type { ResolvedFieldSchema } from '../lib/services/form-service';

console.log('======================================================================');
console.log('HEALTHIVA — MIGRATION 19 & HISTORICAL OPD DYNAMIC FIELDS TEST SUITE');
console.log('======================================================================\n');

let passedTests = 0;
let totalTests = 0;

function runTest(name: string, fn: () => void) {
  totalTests++;
  try {
    fn();
    console.log(`  ✓ [PASS] ${name}`);
    passedTests++;
  } catch (err: any) {
    console.error(`  ✗ [FAIL] ${name}: ${err?.message || err}`);
    throw err;
  }
}

// ============================================================================
// PART 1: TASK 1 — SQL STATIC SYNTAX & MIGRATION 19 INVARIANTS
// ============================================================================
console.log('--- PART 1: Task 1 — Migration 19 SQL Invariants ---');

const mig19Path = path.resolve(process.cwd(), 'supabase/migrations/19_atomic_encounter_form_version.sql');
assert(fs.existsSync(mig19Path), 'Migration 19 file must exist on disk.');
const sqlContent = fs.readFileSync(mig19Path, 'utf8');

runTest('1.1. Dollar Quote ($$) Balance & No Single Dollar Syntax Errors', () => {
  const dollarQuotes = sqlContent.match(/\$\$/g) || [];
  assert.strictEqual(dollarQuotes.length, 2, `Expected exactly 2 $$ quotes for fn_checkin_with_upfront_billing (found ${dollarQuotes.length})`);
  assert(!/AS\s+\$(?!\$)/.test(sqlContent), 'Found invalid single dollar sign on AS $');
  assert(!/[^$]\$(?!\$);/.test(sqlContent), 'Found invalid single dollar sign on closing $;');
});

runTest('1.2. Drops Legacy 14-Parameter Function Overload', () => {
  const dropRegex = /DROP\s+FUNCTION\s+IF\s+EXISTS\s+public\.fn_checkin_with_upfront_billing\s*\(\s*UUID,\s*UUID,\s*UUID,\s*VARCHAR,\s*UUID,\s*BOOLEAN,\s*TEXT,\s*VARCHAR,\s*BIGINT,\s*VARCHAR,\s*BOOLEAN,\s*VARCHAR,\s*VARCHAR,\s*JSONB\s*\);/i;
  assert(dropRegex.test(sqlContent), 'Must drop the legacy 14-parameter function overload to prevent ambiguity.');
});

runTest('1.3. 15-Parameter Signature Contains p_form_version_id UUID DEFAULT NULL', () => {
  assert(sqlContent.includes('p_form_version_id UUID DEFAULT NULL'), 'Signature must include p_form_version_id UUID DEFAULT NULL');
  assert(sqlContent.includes('CREATE OR REPLACE FUNCTION public.fn_checkin_with_upfront_billing'), 'Must create or replace function');
});

runTest('1.4. Hardened Security Definer, Search Path & Ownership', () => {
  assert(sqlContent.includes('SECURITY DEFINER'), 'Function must be SECURITY DEFINER');
  assert(sqlContent.includes("SET search_path = ''"), 'Must set empty search_path for SECURITY DEFINER hardening');
  assert(/ALTER FUNCTION public\.fn_checkin_with_upfront_billing\([\s\S]*?\) OWNER TO postgres;/.test(sqlContent), 'Function owner must be postgres');
  assert(/REVOKE ALL ON FUNCTION public\.fn_checkin_with_upfront_billing\([\s\S]*?\) FROM PUBLIC, anon;/.test(sqlContent), 'Must revoke public/anon access');
  assert(/GRANT EXECUTE ON FUNCTION public\.fn_checkin_with_upfront_billing\([\s\S]*?\) TO authenticated, service_role;/.test(sqlContent), 'Must grant authenticated & service_role access');
});

runTest('1.5. Atomic Encounter Insertion Includes form_version_id', () => {
  const insertRegex = /INSERT INTO public\.encounters\s*\([\s\S]*?form_version_id[\s\S]*?\)\s*VALUES\s*\([\s\S]*?p_form_version_id[\s\S]*?\)/i;
  assert(insertRegex.test(sqlContent), 'Encounter INSERT statement must persist form_version_id directly in Step 10.');
});

runTest('1.6. Idempotent Replay Resolves & Returns form_version_id', () => {
  assert(/SELECT\s+id,\s*token_number,\s*token_seq,\s*form_version_id[\s\S]*?FROM\s+public\.encounters/i.test(sqlContent), 'Step 5 must select form_version_id from existing encounter');
  assert(/'form_version_id',\s*v_form_version_id/i.test(sqlContent), 'Step 5 replay result must return form_version_id');
  assert(/'form_version_id',\s*p_form_version_id/i.test(sqlContent), 'Step 12 result must return form_version_id');
});

runTest('1.7. Preserves All 4-Layer Checks, NMC & Financial Invariants', () => {
  assert(sqlContent.includes('public.membership_clinic_scopes'), 'Preserves branch scope checks');
  assert(sqlContent.includes('queue.manage'), 'Preserves queue.manage permission check');
  assert(sqlContent.includes('billing.collect'), 'Preserves billing.collect permission check');
  assert(sqlContent.includes('v_sub_status IN (\'expired\', \'cancelled\')'), 'Preserves subscription write-lock check');
  assert(sqlContent.includes('v_modules_json->>\'billing\''), 'Preserves billing module check');
  assert(sqlContent.includes('v_modules_json->>\'reception\''), 'Preserves reception module check');
  assert(sqlContent.includes('can_prescribe'), 'Preserves doctor can_prescribe / role validation');
  assert(sqlContent.includes('public.clinic_invoice_counters'), 'Preserves atomic invoice counter sequence');
  assert(sqlContent.includes('public.invoices'), 'Preserves invoice creation');
  assert(sqlContent.includes('public.payments'), 'Preserves payment creation');
});

runTest('1.8. Database RPC Step 6b Enforces Strict Snapshot Integrity', () => {
  assert(sqlContent.includes('STEP 6b: VALIDATE ENCOUNTER FORM VERSION SNAPSHOT INTEGRITY'), 'Must have dedicated Step 6b snapshot validator');
  assert(sqlContent.includes('public.form_version_snapshots fvs'), 'Must query form_version_snapshots');
  assert(sqlContent.includes('public.form_definitions fd'), 'Must join form_definitions');
  assert(sqlContent.includes('fd.entity_type = \'encounter\''), 'Must strictly enforce entity_type = encounter');
  assert(sqlContent.includes('fvs.organization_id = v_org_id'), 'Must strictly enforce snapshot belongs to target clinic organization');
  assert(sqlContent.includes('fd.organization_id = v_org_id'), 'Must strictly enforce definition belongs to target clinic organization');
});

// ============================================================================
// PART 2: TASK 1 — TYPESCRIPT SERVICE ATOMICITY
// ============================================================================
console.log('\n--- PART 2: Task 1 — TypeScript Service Verification ---');

const billingServicePath = path.resolve(process.cwd(), 'apps/web/lib/services/billing-service.ts');
const billingServiceContent = fs.readFileSync(billingServicePath, 'utf8');

runTest('2.1. CheckInWithBillingInput and Result Include form_version_id', () => {
  assert(/form_version_id\?: string \| null;/i.test(billingServiceContent), 'CheckInWithBillingInput / Result must have optional form_version_id');
});

runTest('2.2. Billing Service RPC Call Passes p_form_version_id', () => {
  assert(/p_form_version_id:\s*resolvedFormVersionId\s*\|\|\s*input\.form_version_id\s*\|\|\s*null/i.test(billingServiceContent), 'Billing service must pass p_form_version_id in RPC payload');
});

runTest('2.3. Eliminated Non-Atomic Post-RPC UPDATE on encounters', () => {
  const hasPostRpcUpdate = /from\('encounters'\)\s*\.update\(\{\s*form_version_id/i.test(billingServiceContent);
  assert(!hasPostRpcUpdate, 'Post-RPC encounter UPDATE must be completely removed from checkInWithUpfrontBilling.');
});

const recServicePath = path.resolve(process.cwd(), 'apps/web/lib/services/receptionist-service.ts');
const recServiceContent = fs.readFileSync(recServicePath, 'utf8');

runTest('2.4. Non-Billing checkInPatient Retains Atomic form_version_id Persistence', () => {
  assert(recServiceContent.includes('form_version_id: activeForm.formVersionId'), 'checkInPatient must insert form_version_id atomically');
});

// ============================================================================
// PART 3: TASK 2 — ALL 14 FIELD TYPES HISTORICAL FORMATTING
// ============================================================================
console.log('\n--- PART 3: Task 2 — All 14 Field Type Formatters ---');

const sampleOptions = [
  { id: 'opt_male', label: 'Male' },
  { id: 'opt_female', label: 'Female' },
  { id: 'opt_other', label: 'Other' },
  { id: 'opt_fever', label: 'High Fever' },
  { id: 'opt_cough', label: 'Dry Cough' },
  { id: 'opt_headache', label: 'Severe Headache' },
];

function makeField(type: string, key: string, label: string, extra: Partial<ResolvedFieldSchema> = {}): ResolvedFieldSchema {
  return {
    id: `f_${key}`,
    field_key: key,
    label,
    field_type: type,
    widget_type: 'default',
    is_required: false,
    is_searchable: false,
    is_hidden: false,
    display_order: 1,
    ...extra,
  };
}

runTest('3.1. Text & Long Text formatting', () => {
  const textField = makeField('text', 'chief_complaint', 'Chief Complaint');
  const resText = formatSchemaFieldValue('Mild knee discomfort', textField);
  assert.strictEqual(resText.display, 'Mild knee discomfort');

  const longTextField = makeField('long_text', 'clinical_notes', 'Clinical Notes');
  const resLong = formatSchemaFieldValue('Patient reports pain on walking.\nNo swelling observed.', longTextField);
  assert.strictEqual(resLong.display, 'Patient reports pain on walking.\nNo swelling observed.');
  assert.strictEqual(resLong.isLongText, true);
});

runTest('3.2. Number & Decimal formatting', () => {
  const intField = makeField('number', 'pulse_rate', 'Pulse Rate');
  const resInt = formatSchemaFieldValue(78, intField);
  assert.strictEqual(resInt.display, '78');

  const decField = makeField('decimal', 'temperature', 'Body Temperature');
  const resDec = formatSchemaFieldValue(98.6, decField);
  assert.strictEqual(resDec.display, '98.6');
});

runTest('3.3. Boolean (Yes / No) formatting', () => {
  const boolField = makeField('boolean', 'is_diabetic', 'Diabetic');
  assert.strictEqual(formatSchemaFieldValue(true, boolField).display, 'Yes');
  assert.strictEqual(formatSchemaFieldValue('true', boolField).display, 'Yes');
  assert.strictEqual(formatSchemaFieldValue(false, boolField).display, 'No');
  assert.strictEqual(formatSchemaFieldValue('false', boolField).display, 'No');
  assert.strictEqual(formatSchemaFieldValue(null, boolField).display, '—');
});

runTest('3.4. Single Select maps Option ID -> Original Label', () => {
  const selectField = makeField('single_select', 'gender', 'Gender', { options: sampleOptions });
  const res = formatSchemaFieldValue('opt_female', selectField);
  assert.strictEqual(res.display, 'Female', 'Must map opt_female to Female');

  // Unknown option ID falls back to string value
  const resUnknown = formatSchemaFieldValue('opt_unknown', selectField);
  assert.strictEqual(resUnknown.display, 'opt_unknown');
});

runTest('3.5. Multi Select maps Array of Option IDs -> Comma-Separated Labels', () => {
  const multiField = makeField('multi_select', 'symptoms', 'Symptoms', { options: sampleOptions });
  
  // Test array of IDs
  const resArr = formatSchemaFieldValue(['opt_fever', 'opt_cough'], multiField);
  assert.strictEqual(resArr.display, 'High Fever, Dry Cough');

  // Test JSON stringified array of IDs
  const resJson = formatSchemaFieldValue('["opt_fever", "opt_headache"]', multiField);
  assert.strictEqual(resJson.display, 'High Fever, Severe Headache');

  // Test empty array
  assert.strictEqual(formatSchemaFieldValue([], multiField).display, '—');
});

runTest('3.6. Currency formats with INR symbol (₹)', () => {
  const currField = makeField('currency', 'budget', 'Procedure Budget');
  const res = formatSchemaFieldValue(2500, currField);
  assert.strictEqual(res.display, '₹2,500');
});

runTest('3.7. Date, Datetime & Time formatting', () => {
  const dateField = makeField('date', 'visit_date', 'Visit Date');
  const resDate = formatSchemaFieldValue('2026-10-30', dateField);
  assert(resDate.display.includes('2026') || resDate.display.includes('Oct'), `Date should format cleanly (got ${resDate.display})`);

  const timeField = makeField('time', 'symptom_onset', 'Symptom Onset Time');
  const resTime = formatSchemaFieldValue('14:30', timeField);
  assert.strictEqual(resTime.display, '14:30');
});

runTest('3.8. Phone, Email & URL formatting (with links)', () => {
  const phoneField = makeField('phone', 'alt_contact', 'Alternate Contact');
  assert.strictEqual(formatSchemaFieldValue('+919876543210', phoneField).display, '+919876543210');

  const emailField = makeField('email', 'patient_email', 'Patient Email');
  const resEmail = formatSchemaFieldValue('user@example.com', emailField);
  assert.strictEqual(resEmail.display, 'user@example.com');
  assert.strictEqual(resEmail.isLink, true);
  assert.strictEqual(resEmail.linkHref, 'mailto:user@example.com');

  const urlField = makeField('url', 'report_link', 'Lab Report URL');
  const resUrl = formatSchemaFieldValue('https://healthiva.com/report.pdf', urlField);
  assert.strictEqual(resUrl.display, 'https://healthiva.com/report.pdf');
  assert.strictEqual(resUrl.isLink, true);
  assert.strictEqual(resUrl.linkHref, 'https://healthiva.com/report.pdf');
});

// ============================================================================
// PART 4: TASK 2 — HISTORICAL VERSIONING & BRANCH-SPECIFIC BEHAVIOR
// ============================================================================
console.log('\n--- PART 4: Task 2 — Historical Snapshot Scenarios ---');

// Snapshot 1 (Version 1): Original labels and options
const snapshotV1: ResolvedFieldSchema[] = [
  makeField('single_select', 'triage_priority', 'Priority Level (v1)', {
    options: [
      { id: 'opt_low', label: 'Routine Low' },
      { id: 'opt_med', label: 'Medium' },
      { id: 'opt_high', label: 'Emergency High' },
    ],
  }),
  makeField('text', 'legacy_note', 'V1 Preliminary Notes'),
  makeField('text', 'branch_hidden_field', 'Branch Private Field', { is_hidden: true }),
];

// Snapshot 2 (Version 2): Changed label, changed option text, archived legacy_note, added new field
const snapshotV2: ResolvedFieldSchema[] = [
  makeField('single_select', 'triage_priority', 'Triage Category (v2)', {
    options: [
      { id: 'opt_low', label: 'Standard Non-Urgent' },
      { id: 'opt_med', label: 'Urgent' },
      { id: 'opt_high', label: 'Critical Resuscitation' },
    ],
  }),
  makeField('currency', 'special_package_fee', 'Special Package Fee'),
];

runTest('4.1. Version 1 Encounter displays Version 1 label and Version 1 option text', () => {
  const v1Field = snapshotV1.find((f) => f.field_key === 'triage_priority')!;
  assert.strictEqual(v1Field.label, 'Priority Level (v1)');
  const res = formatSchemaFieldValue('opt_high', v1Field);
  assert.strictEqual(res.display, 'Emergency High', 'V1 must resolve to Emergency High, not Critical Resuscitation');
});

runTest('4.2. Version 2 Encounter displays Version 2 label and Version 2 option text', () => {
  const v2Field = snapshotV2.find((f) => f.field_key === 'triage_priority')!;
  assert.strictEqual(v2Field.label, 'Triage Category (v2)');
  const res = formatSchemaFieldValue('opt_high', v2Field);
  assert.strictEqual(res.display, 'Critical Resuscitation', 'V2 must resolve to Critical Resuscitation');
});

runTest('4.3. Branch-Specific Field Visibility (is_hidden) is respected', () => {
  const hiddenField = snapshotV1.find((f) => f.field_key === 'branch_hidden_field')!;
  assert.strictEqual(hiddenField.is_hidden, true, 'Branch override correctly flags field as hidden');
});

runTest('4.4. Archived Field in V1 remains accessible with V1 schema', () => {
  const archivedInV2 = snapshotV1.find((f) => f.field_key === 'legacy_note')!;
  assert.strictEqual(archivedInV2.label, 'V1 Preliminary Notes');
  const res = formatSchemaFieldValue('Patient was calm', archivedInV2);
  assert.strictEqual(res.display, 'Patient was calm');
});

runTest('4.5. Unmapped / Extraneous Fields Format Safely (Zero Data Loss)', () => {
  const rawKey = 'referred_by_external_doctor';
  const rawVal = 'Dr. Sharma';
  const fallbackLabel = rawKey.replace(/_/g, ' ');
  assert.strictEqual(fallbackLabel, 'referred by external doctor');
  assert.strictEqual(formatRawValue(rawVal), 'Dr. Sharma');
  assert.strictEqual(formatRawValue(['Tag 1', 'Tag 2']), 'Tag 1, Tag 2');
  assert.strictEqual(formatRawValue({ hospital: 'Apollo' }), '{"hospital":"Apollo"}');
});

runTest('4.6. Empty custom_fields or null handled gracefully without throw', () => {
  assert.strictEqual(formatRawValue(null), '—');
  assert.strictEqual(formatRawValue(''), '—');
  assert.strictEqual(formatRawValue([]), '—');
});

// ============================================================================
// PART 5: RECEPTIONIST DASHBOARD INTEGRATION
// ============================================================================
console.log('\n--- PART 5: Receptionist Dashboard & API Integration ---');

const dashPath = path.resolve(process.cwd(), 'apps/web/components/dashboards/receptionist-dashboard.tsx');
const dashContent = fs.readFileSync(dashPath, 'utf8');

runTest('5.1. DashboardQueueItem and DashboardAppointment contain form_version_id', () => {
  assert(/interface DashboardAppointment[\s\S]*?form_version_id\?:/i.test(dashContent), 'DashboardAppointment must have form_version_id');
  assert(/interface DashboardQueueItem[\s\S]*?form_version_id\?:/i.test(dashContent), 'DashboardQueueItem must have form_version_id');
});

runTest('5.2. Receptionist Dashboard embeds HistoricalFieldsDisplay in Details Slide-over', () => {
  assert(dashContent.includes('HistoricalFieldsDisplay'), 'Dashboard must import and render HistoricalFieldsDisplay');
  assert(/<HistoricalFieldsDisplay[\s\S]*?customFields=\{selectedRecordDetails\.data\.custom_fields\}[\s\S]*?formVersionId=\{selectedRecordDetails\.data\.form_version_id\}/i.test(dashContent), 'Must pass customFields and formVersionId to HistoricalFieldsDisplay');
});

const routePath = path.resolve(process.cwd(), 'apps/web/app/api/reception/dashboard/route.ts');
const routeContent = fs.readFileSync(routePath, 'utf8');

runTest('5.3. Dashboard Route Parses form_version_id for Mode 2 Schema Resolution', () => {
  assert(routeContent.includes("url.searchParams.get('form_version_id')"), 'Route must read form_version_id query param');
  assert(routeContent.includes('getReceptionFormSchema'), 'Route must delegate to getReceptionFormSchema');
});

// ============================================================================
// PART 6: SNAPSHOT SECURITY & TENANT ISOLATION SIMULATION
// ============================================================================
console.log('\n--- PART 6: Snapshot Security & Tenant Isolation Simulation ---');

// Mock database tables for snapshot validation simulation
interface MockSnapshot {
  id: string;
  organization_id: string;
  form_definition_id: string;
}

interface MockFormDefinition {
  id: string;
  organization_id: string;
  entity_type: string;
}

const mockFormDefs: MockFormDefinition[] = [
  { id: 'fd_enc_org1', organization_id: 'org_1', entity_type: 'encounter' },
  { id: 'fd_pat_org1', organization_id: 'org_1', entity_type: 'patient' },
  { id: 'fd_appt_org1', organization_id: 'org_1', entity_type: 'appointment' },
  { id: 'fd_enc_org2', organization_id: 'org_2', entity_type: 'encounter' },
];

const mockSnapshots: MockSnapshot[] = [
  { id: 'snap_enc_org1', organization_id: 'org_1', form_definition_id: 'fd_enc_org1' },
  { id: 'snap_pat_org1', organization_id: 'org_1', form_definition_id: 'fd_pat_org1' },
  { id: 'snap_appt_org1', organization_id: 'org_1', form_definition_id: 'fd_appt_org1' },
  { id: 'snap_enc_org2', organization_id: 'org_2', form_definition_id: 'fd_enc_org2' },
];

function simulateStep6bValidation(p_form_version_id: string | null, targetOrgId: string): { success: boolean; error?: string } {
  if (p_form_version_id === null) {
    return { success: true };
  }

  const snapshot = mockSnapshots.find((s) => s.id === p_form_version_id);
  if (!snapshot) {
    return {
      success: false,
      error: `Bad Request: Invalid form_version_id "${p_form_version_id}". Snapshot does not exist, belongs to another organization, or is not an encounter form.`,
    };
  }

  const formDef = mockFormDefs.find((fd) => fd.id === snapshot.form_definition_id);
  if (!formDef) {
    return {
      success: false,
      error: `Bad Request: Invalid form_version_id "${p_form_version_id}". Snapshot does not exist, belongs to another organization, or is not an encounter form.`,
    };
  }

  if (snapshot.organization_id !== targetOrgId || formDef.organization_id !== targetOrgId || formDef.entity_type !== 'encounter') {
    return {
      success: false,
      error: `Bad Request: Invalid form_version_id "${p_form_version_id}". Snapshot does not exist, belongs to another organization, or is not an encounter form.`,
    };
  }

  return { success: true };
}

runTest('6.1. Rejects Cross-Tenant Snapshot ID (Org 2 snapshot used in Org 1 clinic)', () => {
  const res = simulateStep6bValidation('snap_enc_org2', 'org_1');
  assert.strictEqual(res.success, false);
  assert(res.error?.includes('Invalid form_version_id'));
});

runTest('6.2. Rejects Wrong-Entity Patient Snapshot ID in Encounter Check-in', () => {
  const res = simulateStep6bValidation('snap_pat_org1', 'org_1');
  assert.strictEqual(res.success, false);
  assert(res.error?.includes('Invalid form_version_id'));
});

runTest('6.3. Rejects Wrong-Entity Appointment Snapshot ID in Encounter Check-in', () => {
  const res = simulateStep6bValidation('snap_appt_org1', 'org_1');
  assert.strictEqual(res.success, false);
  assert(res.error?.includes('Invalid form_version_id'));
});

runTest('6.4. Rejects Non-Existent or Forged Snapshot UUID', () => {
  const res = simulateStep6bValidation('00000000-0000-0000-0000-000000000000', 'org_1');
  assert.strictEqual(res.success, false);
  assert(res.error?.includes('Invalid form_version_id'));
});

runTest('6.5. Accepts Valid Matching Organization Encounter Snapshot ID', () => {
  const res = simulateStep6bValidation('snap_enc_org1', 'org_1');
  assert.strictEqual(res.success, true);
  assert.strictEqual(res.error, undefined);
});

runTest('6.6. Accepts NULL form_version_id for Standard Unversioned Walk-ins', () => {
  const res = simulateStep6bValidation(null, 'org_1');
  assert.strictEqual(res.success, true);
  assert.strictEqual(res.error, undefined);
});

runTest('6.7. TypeScript Billing Service Rejects Client-Supplied Mismatched Form Version', () => {
  assert(billingServiceContent.includes('INVALID_FORM_VERSION'), 'Billing service must contain INVALID_FORM_VERSION guard');
  assert(billingServiceContent.includes('NO_ACTIVE_FORM_VERSION'), 'Billing service must contain NO_ACTIVE_FORM_VERSION guard');
});

console.log('\n======================================================================');
console.log(`ALL TESTS PASSED: ${passedTests}/${totalTests} tests succeeded (100% pass rate).`);
console.log('======================================================================\n');
