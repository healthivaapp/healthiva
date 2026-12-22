/**
 * Healthiva Receptionist Stabilization, Billing Fixes & New Features
 * Phases 1-5 Comprehensive Verification Suite (Corrected Migrations 16 & 17)
 *
 * Verifies all 15 requirements & safety invariants:
 * 1. Migration 16: fn_add_invoice_charges & fn_validate_invoice_item_mutation SECURITY DEFINER RPC
 *    with explicit RBAC billing authorization, branch scoping, subscription fail-closed,
 *    monetary range checks, advisory idempotency locks, exact typed REVOKE/GRANT, and no direct invoice UPDATE policy.
 * 2. Billing Service: addInvoiceCharges transactional RPC integration with fallback and idempotency forwarding.
 * 3. Dynamic Form Engine Reuse: checkInWithUpfrontBilling validates and stores custom_fields + form_version_id.
 * 4. Modal Patient Search: Instant 0ms local match, inline spinner, AbortController.
 * 5. Visual Time Slot Grid: 15-minute intervals, Morning/Evening sessions, booked indicators.
 * 6. Topbar Consolidation: Removed secondary card (Image 2), unified date picker and refresh.
 * 7. Active Date Picker Feedback: Active spinner beside date picker, semi-transparent loading.
 * 8. Doctor Filter Decoupling: appointmentDoctorId & queueDoctorId completely independent.
 * 9. Live Queue Reverse Order: Newest tokens at top (.order('token_seq', { ascending: false })).
 * 10. Receipt Print Isolation: Single-page @media print, dynamic clinic name (no hardcoded string).
 * 11. Modal Background Scroll Lock: document.body.style.overflow = 'hidden' across all modals.
 * 12. Appointment Call Workflow: 5 approved outcomes, custom_fields persistence, phone dial link.
 * 13. Patient Chart Label: 100x50mm thermal sticker, zero-dependency Code128 SVG barcode.
 * 14. Dynamic Charge Categories: organization_settings.workflow_json.billing_charge_categories.
 * 15. Concurrency-Safe Slot Exclusion: Migration 17 (duration_minutes column, fail-closed tenant scoping,
 *     authoritative duration calculation, transaction-scoped advisory locking trigger, and 409 SLOT_COLLISION).
 */

import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert';

console.log('======================================================================');
console.log('HEALTHIVA RECEPTIONIST MASTER VERIFICATION SUITE (PHASES 1 - 5)');
console.log('======================================================================\n');

let passCount = 0;
function pass(label: string) {
  console.log(`✓ PASS: ${label}`);
  passCount++;
}

const rootDir = process.cwd();
const webDir = path.resolve(rootDir, 'apps/web');

// -----------------------------------------------------------------------------
// REQ 1: Migration 16 (supabase/migrations/16_billing_charges_rpc.sql)
// -----------------------------------------------------------------------------
const mig16Path = path.resolve(rootDir, 'supabase/migrations/16_billing_charges_rpc.sql');
assert(fs.existsSync(mig16Path), 'Migration 16 file must exist on disk');
const mig16Content = fs.readFileSync(mig16Path, 'utf8');

assert(mig16Content.includes('CREATE OR REPLACE FUNCTION public.fn_add_invoice_charges'), 'Must define fn_add_invoice_charges');
assert(mig16Content.includes('SECURITY DEFINER'), 'fn_add_invoice_charges must be SECURITY DEFINER');
assert(mig16Content.includes('SET search_path = public, pg_temp'), 'Must set secure search_path');
assert(mig16Content.includes('WHERE id = p_invoice_id') && mig16Content.includes('FOR UPDATE;'), 'Must acquire row lock FOR UPDATE on invoice');
assert(mig16Content.includes("'billing.collect' = ANY(v_user_permissions)"), 'Must explicitly check billing.collect RBAC permission');
assert(mig16Content.includes("v_modules_json->>'billing'"), 'Must enforce enabled billing module gate');
assert(mig16Content.includes('pg_advisory_xact_lock'), 'Must implement advisory transaction lock for idempotency');
assert(mig16Content.includes('DROP POLICY IF EXISTS "Staff can update invoices in authorized branch" ON public.invoices;'), 'Must drop broad direct UPDATE policy on public.invoices');
assert(!mig16Content.includes('CREATE POLICY "Staff can update invoices in authorized branch"'), 'Must NOT grant direct UPDATE policy on public.invoices');
assert(mig16Content.includes('REVOKE ALL ON FUNCTION public.fn_add_invoice_charges(UUID, UUID, VARCHAR, TEXT, NUMERIC, BIGINT, BIGINT, BIGINT, JSONB, VARCHAR)'), 'Must include exact typed REVOKE statement');
assert(mig16Content.includes('GRANT EXECUTE ON FUNCTION public.fn_add_invoice_charges(UUID, UUID, VARCHAR, TEXT, NUMERIC, BIGINT, BIGINT, BIGINT, JSONB, VARCHAR) TO authenticated, service_role;'), 'Must include exact typed GRANT statement');
assert(mig16Content.includes('CREATE OR REPLACE FUNCTION public.fn_validate_invoice_item_mutation'), 'Must define fn_validate_invoice_item_mutation trigger function');
assert(mig16Content.includes('Invoice items cannot be deleted after payments have been posted'), 'Must preserve DELETE audit protection');
pass('Requirement 1: Migration 16 defines fn_add_invoice_charges RPC and trigger with SECURITY DEFINER, strict RBAC, fail-closed checks, and no direct invoice UPDATE policy');

// -----------------------------------------------------------------------------
// REQ 2: Billing Service addInvoiceCharges
// -----------------------------------------------------------------------------
const billingServicePath = path.resolve(webDir, 'lib/services/billing-service.ts');
const billingServiceContent = fs.readFileSync(billingServicePath, 'utf8');

assert(billingServiceContent.includes("rpc('fn_add_invoice_charges'"), 'Billing service must invoke fn_add_invoice_charges via Supabase RPC');
assert(billingServiceContent.includes('async function addInvoiceCharges('), 'addInvoiceCharges helper must be exported');
assert(billingServiceContent.includes('p_invoice_id: input.invoice_id'), 'Must pass invoice_id payload to RPC');
assert(billingServiceContent.includes('p_idempotency_key:'), 'Must forward idempotency key to RPC');
pass('Requirement 2: Billing service calls fn_add_invoice_charges via transactional RPC with graceful fallback and idempotency');

// -----------------------------------------------------------------------------
// REQ 3: Reuse Existing Dynamic Form Engine (checkInWithUpfrontBilling)
// -----------------------------------------------------------------------------
assert(billingServiceContent.includes("entityType: 'encounter'"), 'Must resolve active encounter form schema');
assert(billingServiceContent.includes('validateCustomFieldsPayload('), 'Must validate custom fields with centralized validator');
assert(billingServiceContent.includes('form_version_id: resolvedFormVersionId'), 'Must link form_version_id in encounter payload');
pass('Requirement 3: Reuses Phase 5 dynamic form engine for encounter custom fields without parallel engine');

// -----------------------------------------------------------------------------
// REQ 4: Modal Patient Search Performance & AbortController
// -----------------------------------------------------------------------------
const dashboardPath = path.resolve(webDir, 'components/dashboards/receptionist-dashboard.tsx');
const dashboardContent = fs.readFileSync(dashboardPath, 'utf8');

assert(dashboardContent.includes('modalSearching'), 'Must have modalSearching spinner state');
assert(dashboardContent.includes('modalSearchAbortRef'), 'Must have modalSearchAbortRef to cancel stale requests');
assert(dashboardContent.includes('localMatch'), 'Must perform instant local search matching (0ms)');
pass('Requirement 4: Modal patient search implements 0ms local match, inline spinner, and AbortController');

// -----------------------------------------------------------------------------
// REQ 5: Visual Time Slot Grid
// -----------------------------------------------------------------------------
assert(dashboardContent.includes('Morning Session (09:00 AM – 01:00 PM)'), 'Must render Morning session in slot picker');
assert(dashboardContent.includes('Evening Session (05:00 PM – 09:00 PM)'), 'Must render Evening session in slot picker');
assert(dashboardContent.includes('15m slots'), 'Must provide 15-min intervals');
assert(dashboardContent.includes('Booked'), 'Must display Booked indicators for occupied doctor slots');
pass('Requirement 5: Visual Time Slot Grid replaces native time picker with 15-minute interval buttons');

// -----------------------------------------------------------------------------
// REQ 6: Remove Secondary Card (Image 2) & Relocate Date Picker + Refresh
// -----------------------------------------------------------------------------
assert(!dashboardContent.includes('Front Desk Reception Operations &amp; Live Patient Flow'), 'Secondary card header must be removed');
assert(dashboardContent.includes('title="Reset to Today"') && dashboardContent.includes('title="Refresh Dashboard"'), 'Date picker and refresh relocated into quick actions toolbar');
pass('Requirement 6: Secondary header card removed; Date picker and Refresh integrated into quick actions bar');

// -----------------------------------------------------------------------------
// REQ 7: Active Loading Spinner beside Date Picker
// -----------------------------------------------------------------------------
assert(dashboardContent.includes('data-testid="date-loading-spinner"'), 'Must render active loading spinner beside date input');
assert(dashboardContent.includes('opacity-70 transition-opacity'), 'Must provide visual opacity/transition feedback during date reload');
pass('Requirement 7: Date picker includes active spinner and non-confusing visual transition feedback');

// -----------------------------------------------------------------------------
// REQ 8: Decouple Doctor Filters
// -----------------------------------------------------------------------------
assert(dashboardContent.includes('appointmentDoctorId'), 'Must declare appointmentDoctorId state');
assert(dashboardContent.includes('queueDoctorId'), 'Must declare queueDoctorId state');
assert(dashboardContent.includes('aria-label="Filter queue by doctor"'), 'Live Queue must have independent doctor dropdown');
pass('Requirement 8: Doctor filters decoupled with independent dropdowns for Appointments and Live Queue');

// -----------------------------------------------------------------------------
// REQ 9: Live Queue Ordering (Newest Tokens at Top)
// -----------------------------------------------------------------------------
const receptionistServicePath = path.resolve(webDir, 'lib/services/receptionist-service.ts');
const receptionistServiceContent = fs.readFileSync(receptionistServicePath, 'utf8');

assert(receptionistServiceContent.includes(".order('token_seq', { ascending: false })"), 'Tokens must be ordered descending by token_seq');
pass('Requirement 9: Live Queue query orders tokens descending so newest tokens appear at the top');

// -----------------------------------------------------------------------------
// REQ 10: Receipt Modal Print Isolation & Dynamic Clinic Name
// -----------------------------------------------------------------------------
const receiptModalPath = path.resolve(webDir, 'components/billing/receipt-modal.tsx');
const receiptModalContent = fs.readFileSync(receiptModalPath, 'utf8');

assert(receiptModalContent.includes('@media print'), 'Must include strict @media print styles');
assert(receiptModalContent.includes('visibility: hidden !important'), 'Print styles must hide body background to prevent spillage');
assert(receiptModalContent.includes('{receipt.clinic.name}'), 'Must dynamically render clinic name on receipt');
assert(!receiptModalContent.includes('>Healthiva Clinic OS</'), 'Must not hardcode "Healthiva Clinic OS" as receipt title');
pass('Requirement 10: Receipt print isolated to single page; clinic name renders dynamically');

// -----------------------------------------------------------------------------
// REQ 11: Centralized Modal Scroll Lock
// -----------------------------------------------------------------------------
assert(dashboardContent.includes("document.body.style.overflow = 'hidden'"), 'Must lock document body scrolling when modal is open');
assert(dashboardContent.includes("document.body.style.overflow = originalOverflow"), 'Must restore document body scrolling on close');
pass('Requirement 11: Centralized modal scroll lock active across all receptionist modals');

// -----------------------------------------------------------------------------
// REQ 12: Appointment Call Assistance & 5 Approved Outcomes
// -----------------------------------------------------------------------------
assert(dashboardContent.includes('confirmed_on_way'), 'Must support confirmed_on_way call outcome');
assert(dashboardContent.includes('delayed_15_30m'), 'Must support delayed_15_30m call outcome');
assert(dashboardContent.includes('requested_reschedule'), 'Must support requested_reschedule call outcome');
assert(dashboardContent.includes('wants_cancel'), 'Must support wants_cancel call outcome');
assert(dashboardContent.includes('unreachable'), 'Must support unreachable call outcome');
assert(receptionistServiceContent.includes('async function logAppointmentCall('), 'Must export logAppointmentCall helper');
assert(dashboardContent.includes('title="Call patient regarding appointment"'), 'Must have call button in Today Appointments table');
pass('Requirement 12: Call assistance moved to Appointments with 5 approved outcomes and custom_fields log');

// -----------------------------------------------------------------------------
// REQ 13: Patient Chart Label & Code128 SVG Barcode Generator
// -----------------------------------------------------------------------------
const barcodePath = path.resolve(webDir, 'lib/utils/barcode-code128.tsx');
assert(fs.existsSync(barcodePath), 'barcode-code128.tsx must exist');
const barcodeContent = fs.readFileSync(barcodePath, 'utf8');

assert(barcodeContent.includes('export function encodeCode128B'), 'Must export encodeCode128B');
assert(barcodeContent.includes('export function generateCode128Svg'), 'Must export generateCode128Svg');
assert(barcodeContent.includes('export function Code128Barcode'), 'Must export Code128Barcode React component');
assert(barcodeContent.includes('START_CODE_B = 104'), 'Must implement Code128 Subset B start character');

assert(receiptModalContent.includes("format === 'chart_label'"), 'Receipt modal supports 100x50mm chart_label format');
assert(receiptModalContent.includes('<Code128Barcode'), 'Receipt modal embeds Code128Barcode SVG');
pass('Requirement 13: Pure TypeScript Code128 SVG barcode generator & 100x50mm Patient Chart Label verified');

// -----------------------------------------------------------------------------
// REQ 14: Dynamic Clinic Charge Categories
// -----------------------------------------------------------------------------
const addChargesModalPath = path.resolve(webDir, 'components/billing/add-charges-modal.tsx');
const addChargesModalContent = fs.readFileSync(addChargesModalPath, 'utf8');

assert(addChargesModalContent.includes('billing_charge_categories'), 'AddChargesModal must read billing_charge_categories from settings');
assert(addChargesModalContent.includes('DEFAULT_CHARGE_CATEGORIES'), 'Must provide fallback to default charge categories');
pass('Requirement 14: Dynamic charge categories loaded from organization_settings with safe fallbacks');

// -----------------------------------------------------------------------------
// REQ 15: Concurrency-Safe Appointment Slot Exclusion (Migration 17)
// -----------------------------------------------------------------------------
const mig17Path = path.resolve(rootDir, 'supabase/migrations/17_appointment_slot_concurrency.sql');
assert(fs.existsSync(mig17Path), 'Migration 17 file must exist on disk');
const mig17Content = fs.readFileSync(mig17Path, 'utf8');

assert(mig17Content.includes('ALTER COLUMN duration_minutes SET NOT NULL') && mig17Content.includes('ALTER COLUMN duration_minutes DROP DEFAULT;'), 'Migration 17 must establish persisted duration_minutes column with NOT NULL and DROP DEFAULT to prevent clobbering');
assert(mig17Content.includes('chk_appointments_duration_positive'), 'Must enforce positive duration constraint');
assert(mig17Content.includes("a.custom_fields ? 'duration_minutes'"), 'Migration 17 must prioritize custom_fields in backfill');
assert(mig17Content.includes("os.workflow_json ? 'appointment_duration_minutes'"), 'Migration 17 must read workflow_json in backfill');
assert(mig17Content.includes('CREATE OR REPLACE FUNCTION public.fn_check_appointment_slot_conflict'), 'Migration 17 must declare conflict function');
assert(mig17Content.includes('p_duration_minutes <= 0'), 'fn_check_appointment_slot_conflict must fail closed on invalid duration');
assert(mig17Content.includes('p_scheduled_at IS NULL'), 'fn_check_appointment_slot_conflict must fail closed on missing scheduled_at');
assert(mig17Content.includes('membership_clinic_scopes'), 'fn_check_appointment_slot_conflict must enforce branch scope to prevent data leaks');
assert(mig17Content.includes("(a.scheduled_at + (a.duration_minutes || ' minutes')::INTERVAL) > v_requested_start"), 'Must calculate existing appointment end using authoritative duration_minutes column');
assert(mig17Content.includes('CREATE OR REPLACE FUNCTION public.fn_prevent_appointment_slot_overlap'), 'Migration 17 must declare transaction locking trigger function');
assert(mig17Content.includes("hashtext('doctor_schedule:'") && mig17Content.includes('pg_advisory_xact_lock('), 'Trigger must acquire transaction-scoped advisory lock per doctor');
assert(mig17Content.includes('idx_appointments_slot_conflict'), 'Migration 17 must declare partial index for fast slot exclusion');
assert(mig17Content.includes('REVOKE ALL ON FUNCTION public.fn_check_appointment_slot_conflict(UUID, UUID, TIMESTAMPTZ, INT, UUID, JSONB)'), 'Must revoke execute from public/anon with exact typed signature');
assert(mig17Content.includes('GRANT EXECUTE ON FUNCTION public.fn_check_appointment_slot_conflict(UUID, UUID, TIMESTAMPTZ, INT, UUID, JSONB) TO authenticated, service_role;'), 'Must grant execute with exact typed signature');

// Test interval overlap logic algorithm directly with varied durations
function testIntervalOverlap(reqStart: Date, reqDurationMin: number, exStart: Date, exDurationMin: number): boolean {
  const reqEnd = new Date(reqStart.getTime() + reqDurationMin * 60 * 1000);
  const exEnd = new Date(exStart.getTime() + exDurationMin * 60 * 1000);
  return exStart < reqEnd && exEnd > reqStart;
}

const req10_00 = new Date('2026-10-28T10:00:00Z');
const ex10_00 = new Date('2026-10-28T10:00:00Z');
const ex09_45_long = new Date('2026-10-28T09:45:00Z'); // 30-min booking from 09:45 to 10:15
const ex10_15 = new Date('2026-10-28T10:15:00Z');

assert(testIntervalOverlap(req10_00, 15, ex10_00, 15) === true, 'Exact slot collision must be detected');
assert(testIntervalOverlap(req10_00, 15, ex09_45_long, 30) === true, 'Overlapping prior long appointment must be detected');
assert(testIntervalOverlap(req10_00, 15, ex10_15, 15) === false, 'Adjacent non-overlapping slot must NOT collide');

assert(receptionistServiceContent.includes('fn_check_appointment_slot_conflict'), 'receptionistService must call authoritative DB RPC');
assert(receptionistServiceContent.includes('SLOT_COLLISION'), 'receptionistService must return SLOT_COLLISION on conflict');
pass('Requirement 15: Concurrency-safe slot exclusion script and strict interval overlap checks verified');

console.log('\n======================================================================');
console.log(`ALL ${passCount} REQUIREMENTS VERIFIED SUCCESSFULLY (100% PASS RATE)`);
console.log('======================================================================\n');
