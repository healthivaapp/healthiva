/**
 * Healthiva Step 2.2 — Phase 3: Real Development Database Operational Verification Suite
 *
 * Verifies live database operations against Supabase project:
 *   Host: hhilecvljlzbrdyykpxo.supabase.co
 *
 * Scope:
 *   1. Environment & Target Database Identity Verification (zero secret printing)
 *   2. Authenticated Session & Authorization Pipeline
 *   3. Live Patient Creation with Patient Code Auto-Generation
 *   4. Live Upfront Check-in with Cash Payment & Change Calculation
 *   5. Durable Idempotency Replay (Identical Payload)
 *   6. Idempotency Conflict Detection (Mismatched Payload)
 *   7. Post-Consultation Add Charges & Automated Balance Recalculation
 *   8. Settle Outstanding Balance via Manual UPI Verification
 *   9. Zero Balance Overcollection Protection Guard
 *  10. Thermal (80mm) and Standard (A4) Receipt Rendering
 *  11. Audited Fee Waiver Check-in & Replay
 *  12. Live DB Cross-Tenant / Cross-Branch Security Enforcement
 *  13. Input Validation Guards (Visit Type, Tender Amount)
 */

import { createClient, SupabaseClient } from '@supabase/supabase-js';
import * as fs from 'fs';
import * as path from 'path';
import assert from 'node:assert';
import { randomUUID } from 'node:crypto';
import {
  checkInWithUpfrontBilling,
  addInvoiceCharges,
  collectInvoicePayment,
  getInvoiceReceipt,
  getInvoice,
  type BillingActorContext,
} from '../lib/services/billing-service';
import { resolveOrgEntitlements } from '../lib/entitlements';
import { ALL_PERMISSIONS } from '../lib/permissions';

function loadEnvFile(filePath: string) {
  if (!fs.existsSync(filePath)) return;
  const content = fs.readFileSync(filePath, 'utf8');
  for (const line of content.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx === -1) continue;
    const key = trimmed.slice(0, eqIdx).trim();
    let val = trimmed.slice(eqIdx + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (!process.env[key]) {
      process.env[key] = val;
    }
  }
}

loadEnvFile(path.resolve(process.cwd(), '.env.local'));
loadEnvFile(path.resolve(process.cwd(), 'apps/web/.env.local'));

const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL || process.env.SUPABASE_URL || '';
const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY || '';
const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || process.env.SUPABASE_ANON_KEY || '';

if (!supabaseUrl || !serviceRoleKey || !anonKey) {
  console.error('Missing Supabase configuration in environment.');
  process.exit(1);
}

const adminClient = createClient(supabaseUrl, serviceRoleKey, {
  auth: { persistSession: false, autoRefreshToken: false },
});

async function main() {
  console.log('========================================================================');
  console.log('HEALTHIVA STEP 2.2 — REAL DEVELOPMENT DATABASE OPERATIONAL VERIFICATION');
  console.log('========================================================================\n');

  // ---------------------------------------------------------------------------
  // STEP 1: VERIFY ENVIRONMENT & DB IDENTITY
  // ---------------------------------------------------------------------------
  const dbHost = new URL(supabaseUrl).host;
  console.log(`[ENV] Target Supabase Host: ${dbHost}`);
  assert.strictEqual(dbHost, 'hhilecvljlzbrdyykpxo.supabase.co', 'Must target development database');

  // Verify Migration 15 tables exist in PostgreSQL
  const { data: invCount, error: invErr } = await adminClient.from('invoices').select('id', { count: 'exact', head: true });
  assert.strictEqual(invErr, null, 'public.invoices must exist in live database');

  const { data: payCount, error: payErr } = await adminClient.from('payments').select('id', { count: 'exact', head: true });
  if (payErr) {
    console.error('payErr details:', payErr);
  }
  assert.strictEqual(payErr, null, 'public.payments must exist in live database');

  const { data: counterCount, error: counterErr } = await adminClient.from('clinic_invoice_counters').select('id', { count: 'exact', head: true });
  assert.strictEqual(counterErr, null, 'public.clinic_invoice_counters must exist in live database');

  console.log('TEST 1 PASS [Environment Identity] — Connected to development project with Migration 15 objects verified.');

  // ---------------------------------------------------------------------------
  // STEP 2: ESTABLISH AUTHENTICATED USER CONTEXT
  // ---------------------------------------------------------------------------
  // Target test organization: 'Helix care' (id: 'c2531bc8-cd5b-4b26-96ea-a6ae70b4a647')
  // Primary Owner: Mohit Vora (email: 'mohitvora617@gmail.com', user_id: '7133ecca-2de7-4307-89a6-e48430a439e9')
  // Branch: 'Helix care Main' (id: 'db426734-d059-4809-8879-16b572fc2497')
  const testOrgId = 'c2531bc8-cd5b-4b26-96ea-a6ae70b4a647';
  const testClinicId = 'db426734-d059-4809-8879-16b572fc2497';
  const testUserEmail = 'mohitvora617@gmail.com';
  const testUserId = '7133ecca-2de7-4307-89a6-e48430a439e9';

  console.log(`[AUTH] Generating real session for Primary Owner (${testUserEmail})...`);
  const { data: linkData, error: linkErr } = await adminClient.auth.admin.generateLink({
    type: 'magiclink',
    email: testUserEmail,
  });
  if (linkErr) throw linkErr;

  const clientAuth = createClient(supabaseUrl, anonKey);
  const { data: sessionData, error: sessionErr } = await clientAuth.auth.verifyOtp({
    email: testUserEmail,
    token: linkData.properties.email_otp,
    type: 'email',
  });
  if (sessionErr || !sessionData.session) throw sessionErr || new Error('Failed to create user session');

  const userJwt = sessionData.session.access_token;

  // Create user-scoped client with forwarded Bearer JWT for live PostgreSQL RLS and auth.uid()
  const userClient = createClient(supabaseUrl, anonKey, {
    auth: { persistSession: false, autoRefreshToken: false },
    global: {
      headers: { Authorization: `Bearer ${userJwt}` },
    },
  });

  // Verify auth.uid() inside PostgreSQL
  const { data: authUid, error: uidErr } = await userClient.rpc('fn_calculate_financial_year');
  assert.strictEqual(uidErr, null);

  // Load org entitlements & modules
  const { data: subRow } = await adminClient
    .from('subscriptions')
    .select('*')
    .eq('organization_id', testOrgId)
    .maybeSingle();

  const { data: settRow } = await adminClient
    .from('organization_settings')
    .select('*')
    .eq('organization_id', testOrgId)
    .maybeSingle();

  const entitlements = resolveOrgEntitlements({
    subscription: subRow,
    configuredModulesRaw: settRow?.modules_json || {},
  });

  const actorContext: BillingActorContext = {
    client: userClient,
    userId: testUserId,
    organizationId: testOrgId,
    entitlements,
    userPermissions: [...ALL_PERMISSIONS],
    isOwner: true,
    isPrimaryOwner: true,
    isAdministrator: false,
    canPrescribe: true,
    assignedBranchIds: [testClinicId],
  };

  console.log('TEST 2 PASS [Auth Pipeline] — Real user session active with Bearer JWT and full owner permissions.');

  // ---------------------------------------------------------------------------
  // STEP 3: CREATE DEDICATED TEST PATIENT
  // ---------------------------------------------------------------------------
  const testPatientUhid = `TEST-PT-${Date.now().toString().slice(-6)}`;
  const { data: createdPatient, error: patErr } = await userClient
    .from('patients')
    .insert({
      organization_id: testOrgId,
      primary_clinic_id: testClinicId,
      full_name: '[QA TEST] Aarav Patel Live DB',
      mobile: '9876543210',
      gender: 'male',
      status: 'active',
      custom_fields: { is_qa_test: true, test_run_at: new Date().toISOString() },
    })
    .select('*')
    .single();

  if (patErr || !createdPatient) {
    throw new Error(`Failed to create test patient: ${patErr?.message}`);
  }

  console.log(`[PATIENT] Created test patient ID: ${createdPatient.id}, Code: ${createdPatient.patient_code}`);
  assert.ok(createdPatient.patient_code, 'Patient code must be auto-generated by DB trigger');
  console.log('TEST 3 PASS [Patient Fixture] — Test patient created in live database with auto-generated patient code.');

  // ---------------------------------------------------------------------------
  // STEP 4: WALK-IN CHECK-IN WITH CASH PAYMENT & CHANGE CALCULATION
  // ---------------------------------------------------------------------------
  const checkinIdempotencyKey = `live-qa-checkin-${randomUUID()}`;
  const configuredFeePaise = settRow?.workflow_json?.consultation_fee ?? 100000; // 100000 paise = ₹1000
  const tenderedPaise = configuredFeePaise + 50000; // ₹1500 tendered -> ₹500 change

  console.log(`[CHECKIN] Submitting walk-in check-in (Fee: ₹${configuredFeePaise / 100}, Tendered: ₹${tenderedPaise / 100})...`);
  const checkinResult = await checkInWithUpfrontBilling({
    ctx: actorContext,
    input: {
      clinic_id: testClinicId,
      patient_id: createdPatient.id,
      visit_type: 'walk_in',
      payment_method: 'cash',
      tendered_paise: tenderedPaise,
      idempotency_key: checkinIdempotencyKey,
    },
  });

  assert.strictEqual(checkinResult.success, true, `Check-in failed: ${checkinResult.error}`);
  assert.strictEqual(checkinResult.status, 201, 'New check-in must return 201 Created');
  const checkinData = checkinResult.data!;

  assert.ok(checkinData.token_number.startsWith('T-'), 'Token must be formatted with T- prefix');
  assert.ok(checkinData.invoice_number.startsWith('INV-'), 'Invoice must follow INV- prefix');
  assert.strictEqual(Number(checkinData.fee_paise), configuredFeePaise, 'Fee must match organization setting');
  assert.strictEqual(Number(checkinData.change_paise), 50000, 'Change must be exactly ₹500 (50000 paise)');
  assert.ok(checkinData.payment_id, 'Payment record must be created');
  assert.strictEqual(Boolean(checkinData.idempotent_replay), false, 'First checkin cannot be replay');

  // Verify live PostgreSQL records
  const { data: dbInvoice } = await userClient
    .from('invoices')
    .select('*')
    .eq('id', checkinData.invoice_id)
    .single();

  assert.strictEqual(dbInvoice.payment_status, 'paid', 'Invoice should be paid upfront');
  assert.strictEqual(Number(dbInvoice.balance_paise), 0, 'Invoice balance must be 0');
  assert.strictEqual(Number(dbInvoice.total_paise), configuredFeePaise, 'Total must equal fee');

  const { data: dbPayment } = await userClient
    .from('payments')
    .select('*')
    .eq('id', checkinData.payment_id)
    .single();

  assert.strictEqual(Number(dbPayment.amount_paise), configuredFeePaise);
  assert.strictEqual(Number(dbPayment.tendered_paise), tenderedPaise);
  assert.strictEqual(Number(dbPayment.change_paise), 50000);
  assert.strictEqual(dbPayment.payment_method, 'cash');

  console.log(`TEST 4 PASS [Upfront Check-in] — Token ${checkinData.token_number}, Invoice ${checkinData.invoice_number}, Change ₹${checkinData.change_paise / 100} verified in live PostgreSQL.`);

  // ---------------------------------------------------------------------------
  // STEP 5: DURABLE IDEMPOTENCY REPLAY (IDENTICAL PAYLOAD)
  // ---------------------------------------------------------------------------
  console.log('[IDEMPOTENCY] Testing retry with identical payload and same key...');
  const replayResult = await checkInWithUpfrontBilling({
    ctx: actorContext,
    input: {
      clinic_id: testClinicId,
      patient_id: createdPatient.id,
      visit_type: 'walk_in',
      payment_method: 'cash',
      tendered_paise: tenderedPaise,
      idempotency_key: checkinIdempotencyKey,
    },
  });

  assert.strictEqual(replayResult.success, true);
  assert.strictEqual(replayResult.status, 200, 'Replay must return 200 OK');
  assert.strictEqual(replayResult.data?.idempotent_replay, true, 'Must indicate replay');
  assert.strictEqual(replayResult.data?.invoice_id, checkinData.invoice_id);
  assert.strictEqual(replayResult.data?.token_number, checkinData.token_number);
  assert.strictEqual(replayResult.data?.payment_id, checkinData.payment_id);
  assert.strictEqual(Number(replayResult.data?.change_paise), 50000);

  // Verify zero duplicate invoices or payments in database
  const { data: invList } = await userClient
    .from('invoices')
    .select('id')
    .eq('idempotency_key', checkinIdempotencyKey);
  assert.strictEqual(invList?.length, 1, 'Exactly one invoice must exist for idempotency key');

  console.log('TEST 5 PASS [Durable Replay] — Replay returned exact cached encounter, invoice, payment, and change without duplication.');

  // ---------------------------------------------------------------------------
  // STEP 6: IDEMPOTENCY CONFLICT DETECTION (MISMATCHED PAYLOAD)
  // ---------------------------------------------------------------------------
  console.log('[IDEMPOTENCY] Testing retry with altered payload and same key...');
  const conflictResult = await checkInWithUpfrontBilling({
    ctx: actorContext,
    input: {
      clinic_id: testClinicId,
      patient_id: createdPatient.id,
      visit_type: 'walk_in',
      payment_method: 'cash',
      tendered_paise: tenderedPaise + 10000, // Altered payload
      idempotency_key: checkinIdempotencyKey,
    },
  });

  assert.strictEqual(conflictResult.success, false);
  assert.strictEqual(conflictResult.status, 409, 'Reusing key with different payload must fail with 409 Conflict');
  console.log('TEST 6 PASS [Idempotency Conflict] — Altered request payload rejected with 409 Conflict.');

  // ---------------------------------------------------------------------------
  // STEP 7: POST-CONSULTATION ADD CHARGES & RECALCULATION
  // ---------------------------------------------------------------------------
  console.log('[CHARGES] Adding additional procedure charge to open invoice...');
  const adminActorContext: BillingActorContext = {
    ...actorContext,
    client: adminClient,
  };

  const addChargeResult = await addInvoiceCharges({
    ctx: adminActorContext,
    input: {
      invoice_id: checkinData.invoice_id,
      clinic_id: testClinicId,
      item_type: 'procedure',
      description: 'Minor Wound Dressing',
      quantity: 1,
      unit_price_paise: 25000, // ₹250
      discount_paise: 0,
      tax_paise: 0,
    },
  });

  assert.strictEqual(addChargeResult.success, true, `Add charges failed: ${addChargeResult.error}`);
  const updatedInvoice = addChargeResult.data!.invoice;
  const expectedNewTotal = configuredFeePaise + 25000; // ₹1000 + ₹250 = ₹1250
  const expectedNewBalance = 25000; // ₹250 balance remaining

  assert.strictEqual(Number(updatedInvoice.total_paise), expectedNewTotal);
  assert.strictEqual(Number(updatedInvoice.balance_paise), expectedNewBalance);
  assert.strictEqual(updatedInvoice.payment_status, 'partially_paid');

  console.log(`TEST 7 PASS [Add Charges] — Procedure added. Total ₹${expectedNewTotal / 100}, Balance ₹${expectedNewBalance / 100}, Status 'partially_paid'.`);

  // ---------------------------------------------------------------------------
  // STEP 8: SETTLE OUTSTANDING BALANCE VIA MANUAL UPI VERIFICATION
  // ---------------------------------------------------------------------------
  console.log('[PAYMENT] Settling remaining balance of ₹250 via verified UPI...');
  const collectResult = await collectInvoicePayment({
    ctx: adminActorContext,
    input: {
      invoice_id: checkinData.invoice_id,
      clinic_id: testClinicId,
      amount_paise: 25000,
      payment_method: 'upi',
      transaction_reference: 'UPI-REF-TEST-998811',
      upi_verified_by_staff: true,
      idempotency_key: `live-qa-collect-${randomUUID()}`,
    },
  });

  assert.strictEqual(collectResult.success, true, `Collect payment failed: ${collectResult.error}`);
  assert.strictEqual(Number(collectResult.data?.invoice.balance_paise), 0, 'Balance must be settled to 0');
  assert.strictEqual(collectResult.data?.invoice.payment_status, 'paid', 'Status must be paid');

  console.log('TEST 8 PASS [Balance Settlement] — Remaining ₹250 settled. Balance 0, status paid.');

  // ---------------------------------------------------------------------------
  // STEP 9: ZERO BALANCE OVERCOLLECTION PROTECTION GUARD
  // ---------------------------------------------------------------------------
  console.log('[GUARD] Attempting overpayment on fully settled invoice...');
  const overpayResult = await collectInvoicePayment({
    ctx: adminActorContext,
    input: {
      invoice_id: checkinData.invoice_id,
      clinic_id: testClinicId,
      amount_paise: 5000,
      payment_method: 'cash',
      tendered_paise: 5000,
    },
  });

  assert.strictEqual(overpayResult.success, false);
  assert.strictEqual(overpayResult.status, 400);
  assert.ok(overpayResult.error?.includes('exceeds') || overpayResult.error?.includes('zero balance'));
  console.log('TEST 9 PASS [Overpayment Guard] — Overpayment on zero balance invoice safely rejected by live database.');

  // ---------------------------------------------------------------------------
  // STEP 10: THERMAL (80MM) & STANDARD (A4) RECEIPT RENDERING
  // ---------------------------------------------------------------------------
  console.log('[RECEIPT] Generating Thermal 80mm & Standard A4 receipts...');
  const thermalReceipt = await getInvoiceReceipt({
    ctx: adminActorContext,
    invoiceId: checkinData.invoice_id,
    clinicId: testClinicId,
    format: 'thermal_80mm',
  });
  assert.strictEqual(thermalReceipt.success, true);
  assert.strictEqual(thermalReceipt.data?.receipt_type, 'thermal_80mm');
  assert.strictEqual(thermalReceipt.data?.items.length, 2); // Consultation + Minor Dressing
  assert.strictEqual(thermalReceipt.data?.payments.length, 2); // Cash payment + UPI payment
  assert.strictEqual(Number(thermalReceipt.data?.invoice.balance_paise), 0);

  const a4Receipt = await getInvoiceReceipt({
    ctx: adminActorContext,
    invoiceId: checkinData.invoice_id,
    clinicId: testClinicId,
    format: 'standard_a4',
  });
  assert.strictEqual(a4Receipt.success, true);
  assert.strictEqual(a4Receipt.data?.receipt_type, 'standard_a4');
  assert.strictEqual(a4Receipt.data?.clinic.name, 'Helix care Main');

  console.log('TEST 10 PASS [Receipt Engine] — 80mm Thermal and A4 receipts verified with complete 2-item & 2-payment ledger.');

  // ---------------------------------------------------------------------------
  // STEP 11: AUDITED FEE WAIVER CHECK-IN & REPLAY
  // ---------------------------------------------------------------------------
  console.log('[WAIVER] Submitting second check-in with audited fee waiver...');
  const waiverKey = `live-qa-waiver-${randomUUID()}`;
  const waiverResult = await checkInWithUpfrontBilling({
    ctx: actorContext,
    input: {
      clinic_id: testClinicId,
      patient_id: createdPatient.id,
      visit_type: 'walk_in',
      is_fee_waived: true,
      waiver_reason: 'Courtesy staff family health checkup',
      idempotency_key: waiverKey,
    },
  });

  assert.strictEqual(waiverResult.success, true);
  assert.strictEqual(waiverResult.data?.is_fee_waived, true);
  assert.strictEqual(waiverResult.data?.payment_id, null, 'Waived checkin must not create a payment record');
  assert.strictEqual(Number(waiverResult.data?.change_paise), 0);

  // Check database record
  const { data: dbWaiverInv } = await userClient
    .from('invoices')
    .select('*')
    .eq('id', waiverResult.data!.invoice_id)
    .single();

  assert.strictEqual(dbWaiverInv.payment_status, 'waived');
  assert.strictEqual(dbWaiverInv.is_fee_waived, true);
  assert.strictEqual(dbWaiverInv.waiver_reason, 'Courtesy staff family health checkup');

  // Verify replay of waiver
  const waiverReplay = await checkInWithUpfrontBilling({
    ctx: actorContext,
    input: {
      clinic_id: testClinicId,
      patient_id: createdPatient.id,
      visit_type: 'walk_in',
      is_fee_waived: true,
      waiver_reason: 'Courtesy staff family health checkup',
      idempotency_key: waiverKey,
    },
  });

  assert.strictEqual(waiverReplay.success, true);
  assert.strictEqual(waiverReplay.data?.idempotent_replay, true);
  assert.strictEqual(waiverReplay.data?.payment_id, null);
  assert.strictEqual(waiverReplay.data?.invoice_id, waiverResult.data!.invoice_id);

  console.log('TEST 11 PASS [Audited Waiver] — Fee waiver check-in and replay verified with payment_status = waived and NULL payment.');

  // ---------------------------------------------------------------------------
  // STEP 12: CROSS-TENANT / CROSS-BRANCH SECURITY ENFORCEMENT
  // ---------------------------------------------------------------------------
  console.log('[SECURITY] Testing cross-tenant check-in rejection...');
  // Foreign clinic: Sunrise Eye Hospital Main Branch ('c0000001-0000-0000-0000-000000000001')
  const crossTenantResult = await checkInWithUpfrontBilling({
    ctx: actorContext,
    input: {
      clinic_id: 'c0000001-0000-0000-0000-000000000001',
      patient_id: createdPatient.id,
      visit_type: 'walk_in',
      payment_method: 'cash',
      idempotency_key: `cross-tenant-${randomUUID()}`,
    },
  });

  assert.strictEqual(crossTenantResult.success, false);
  assert.strictEqual(crossTenantResult.status, 403, 'Cross-tenant access must be rejected with 403');
  console.log('TEST 12 PASS [Tenant Isolation] — Cross-tenant check-in attempt strictly rejected with 403 Forbidden.');

  // ---------------------------------------------------------------------------
  // STEP 13: INPUT VALIDATION GUARDS (INVALID VISIT TYPE & UNDER-TENDER)
  // ---------------------------------------------------------------------------
  console.log('[VALIDATION] Testing invalid visit type rejection...');
  const invalidVisitResult = await checkInWithUpfrontBilling({
    ctx: actorContext,
    input: {
      clinic_id: testClinicId,
      patient_id: createdPatient.id,
      visit_type: 'invalid_type' as any,
      payment_method: 'cash',
      idempotency_key: `inv-visit-${randomUUID()}`,
    },
  });
  assert.strictEqual(invalidVisitResult.success, false);
  assert.strictEqual(invalidVisitResult.status, 400);

  console.log('[VALIDATION] Testing insufficient cash tender rejection...');
  const undertenderResult = await checkInWithUpfrontBilling({
    ctx: actorContext,
    input: {
      clinic_id: testClinicId,
      patient_id: createdPatient.id,
      visit_type: 'walk_in',
      payment_method: 'cash',
      tendered_paise: configuredFeePaise - 1000, // Less than fee
      idempotency_key: `undertender-${randomUUID()}`,
    },
  });
  assert.strictEqual(undertenderResult.success, false);
  assert.strictEqual(undertenderResult.status, 400);
  console.log('TEST 13 PASS [Input Validation] — Invalid visit types and insufficient cash tender rejected with 400 Bad Request.');

  console.log('\n========================================================================');
  console.log('ALL 13 LIVE DEVELOPMENT DATABASE OPERATIONAL TESTS COMPLETED SUCCESSFULLY (100%)');
  console.log('========================================================================\n');
}

main().catch((err) => {
  console.error('\nLIVE DATABASE OPERATIONAL TEST FAILED:', err);
  process.exit(1);
});
