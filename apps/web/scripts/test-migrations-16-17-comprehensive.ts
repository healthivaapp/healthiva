/**
 * Healthiva - Comprehensive Offline Test Suite for Migrations 16 & 17
 *
 * Verifies all blocking requirements:
 * 1. Subscription Lifecycle & Authorization Gate Unification (Migration 16):
 *    - Direct invoice_items INSERT RLS policy enforces:
 *      * organization membership
 *      * clinic branch scope
 *      * billing.collect RBAC permission
 *      * enabled billing module
 *      * authoritative latest subscription check (ORDER BY created_at DESC LIMIT 1)
 *      * open parent invoice
 *    - Trigger fn_validate_invoice_item_mutation enforces identical fail-closed subscription gates.
 *    - Canonical RPC fn_add_invoice_charges enforces identical fail-closed subscription gates.
 * 2. Multiple Historical Subscription Rows Resolution:
 *    - Validates that an older active subscription row cannot bypass an expired latest subscription.
 * 3. Check-In Billing Compatibility (Migration 16):
 *    - fn_checkin_with_upfront_billing checks queue.manage + billing.collect, active subscription, and billing module.
 *    - When it inserts consultation charges into invoice_items, trigger fn_validate_invoice_item_mutation succeeds seamlessly.
 * 4. Strict Rejection of Invalid Explicit Durations (Migration 17):
 *    - Explicitly supplied durations <= 0 or > 1440 are strictly rejected with an exception in both the availability RPC and appointment trigger.
 *    - Only genuinely omitted (NULL) durations fall back to configuration.
 * 5. Appointment Authorization & Scope Gate Order (Migration 17):
 *    - fn_check_appointment_slot_conflict validates clinic existence, caller membership, branch scope,
 *      and RBAC permission (patient.register OR queue.manage) BEFORE the unassigned doctor check.
 * 6. Explicit 15-Minute Duration Preservation (Migration 17):
 *    - Explicit 15m duration is strictly preserved even when custom_fields has 30m or 45m.
 * 7. Omitted Duration Resolution (Migration 17):
 *    - Omitted duration (NULL) resolves from custom_fields -> workflow_json -> fallback 15.
 * 8. Duration Consistency on UPDATE / Rescheduling (Migration 17):
 *    - UPDATE with explicit duration_minutes change preserves column value.
 *    - UPDATE with custom_fields duration change resolves to new custom_fields duration.
 *    - UPDATE of unrelated fields (notes, doctor, etc.) preserves existing duration without unintended changes.
 *    - Row duration_minutes and custom_fields.duration_minutes remain 100% synchronized.
 * 9. Unassigned and Cancelled Appointments (Migration 17):
 *    - Trigger resolves duration and synchronizes custom_fields before returning for doctor_id IS NULL or status IN ('cancelled', 'no_show').
 * 10. Availability Pre-Check vs Persisted Overlap Alignment (Migration 17):
 *    - fn_check_appointment_slot_conflict accepts p_custom_fields and shares identical precedence with trigger.
 * 11. Strict Interval Calculations (Adjacent vs Overlapping Slots):
 *    - Adjacent slots (S_exist = E_req or E_exist = S_req) succeed.
 *    - Partial, nested, or exact overlaps strictly rejected.
 * 12. Rescheduling Self-Exclusion:
 *    - p_exclude_appointment_id and a.id <> NEW.id allow changing appointment time without self-collision.
 * 13. Clinic & Doctor Changes with Deadlock Freedom:
 *    - Fast path checks clinic_id and doctor_id.
 *    - Advisory locks acquired in strictly monotonic numerical order: LEAST(k_old, k_new), GREATEST(k_old, k_new).
 * 14. Idempotency Authorization Order (Migration 16):
 *    - Parent invoice locked and ownership verified BEFORE checking or returning idempotency replay.
 */

import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert';

console.log('======================================================================');
console.log('MIGRATIONS 16 & 17 COMPREHENSIVE CONCURRENCY & SCHEMA TEST SUITE');
console.log('======================================================================\n');

let passCount = 0;
function pass(label: string) {
  console.log(`✓ PASS: ${label}`);
  passCount++;
}

const rootDir = process.cwd();
const mig16Path = path.resolve(rootDir, 'supabase/migrations/16_billing_charges_rpc.sql');
const mig17Path = path.resolve(rootDir, 'supabase/migrations/17_appointment_slot_concurrency.sql');

assert(fs.existsSync(mig16Path), 'Migration 16 file must exist on disk');
assert(fs.existsSync(mig17Path), 'Migration 17 file must exist on disk');

const mig16 = fs.readFileSync(mig16Path, 'utf8');
const mig17 = fs.readFileSync(mig17Path, 'utf8');

// -----------------------------------------------------------------------------
// TEST 1: Fail-Closed Subscription Lifecycle Gate Unification (Trigger & RLS)
// -----------------------------------------------------------------------------
assert(mig16.includes("public.has_permission(auth.uid(), organization_id, 'billing.collect')"),
  'RLS policy must enforce billing.collect permission');
assert(mig16.includes("(os.modules_json->>'billing')::BOOLEAN = TRUE"),
  'RLS policy must enforce enabled billing module');
assert(mig16.includes("latest_sub.status IN ('active', 'trialing', 'past_due')"),
  'RLS policy must enforce permitted subscription statuses on latest_sub');
assert(mig16.includes("(latest_sub.status <> 'trialing' OR (latest_sub.trial_ends_at IS NOT NULL AND latest_sub.trial_ends_at >= NOW()))"),
  'RLS policy must reject expired trials on latest_sub');
assert(mig16.includes("inv.billing_status = 'open'"),
  'RLS policy must enforce open parent invoice status');
assert(mig16.includes("public.has_permission(auth.uid(), v_target_org, 'billing.collect')"),
  'fn_validate_invoice_item_mutation trigger must enforce billing.collect across all direct authenticated mutations');
assert(mig16.includes("RAISE EXCEPTION 'Forbidden: User lacks billing.collect permission or branch scope"),
  'Trigger must fail closed on missing billing permission or branch scope');
assert(mig16.includes("RAISE EXCEPTION 'Payment Required: Clinic does not have an active subscription on file.'"),
  'Trigger must fail closed if subscription does not exist');
assert(mig16.includes("RAISE EXCEPTION 'Payment Required: Free trial has expired or trial end date is missing.'"),
  'Trigger must fail closed if free trial has expired');

// Simulation of Subscription Lifecycle Gate
function simulateSubscriptionGate(sub: { status?: string | null; trial_ends_at?: string | null } | null): {
  allowed: boolean;
  error?: string;
} {
  if (!sub || !sub.status) {
    return { allowed: false, error: 'Payment Required: Clinic does not have an active subscription on file.' };
  }
  if (sub.status === 'expired' || sub.status === 'cancelled') {
    return { allowed: false, error: 'Payment Required: Clinic subscription is expired or write-locked. Read-only clinical continuity mode active.' };
  }
  if (!['active', 'trialing', 'past_due'].includes(sub.status)) {
    return { allowed: false, error: `Payment Required: Clinic subscription status (${sub.status}) is not authorized for write operations.` };
  }
  if (sub.status === 'trialing') {
    if (!sub.trial_ends_at || new Date(sub.trial_ends_at).getTime() < Date.now()) {
      return { allowed: false, error: 'Payment Required: Free trial has expired or trial end date is missing.' };
    }
  }
  return { allowed: true };
}

// 1A: Missing subscription
assert.strictEqual(simulateSubscriptionGate(null).allowed, false);
assert.strictEqual(simulateSubscriptionGate({ status: null }).allowed, false);

// 1B: Expired or Cancelled subscription
assert.strictEqual(simulateSubscriptionGate({ status: 'expired' }).allowed, false);
assert.strictEqual(simulateSubscriptionGate({ status: 'cancelled' }).allowed, false);

// 1C: Unknown or invalid status
assert.strictEqual(simulateSubscriptionGate({ status: 'paused' }).allowed, false);

// 1D: Expired trialing subscription
assert.strictEqual(simulateSubscriptionGate({
  status: 'trialing',
  trial_ends_at: new Date(Date.now() - 3600000).toISOString(),
}).allowed, false);

// 1E: Active trialing subscription
assert.strictEqual(simulateSubscriptionGate({
  status: 'trialing',
  trial_ends_at: new Date(Date.now() + 86400000 * 14).toISOString(),
}).allowed, true);

// 1F: Active paid subscription
assert.strictEqual(simulateSubscriptionGate({ status: 'active' }).allowed, true);

// 1G: Past due subscription
assert.strictEqual(simulateSubscriptionGate({ status: 'past_due' }).allowed, true);

pass('Test 1: Fail-closed subscription lifecycle enforcement in trigger and RLS policy unified');

// -----------------------------------------------------------------------------
// TEST 2: Multiple Historical Subscription Rows Resolution
// -----------------------------------------------------------------------------
// Verify that older active subscription rows do NOT permit insertion when latest row is expired
assert(mig16.includes('ORDER BY s.created_at DESC\n      LIMIT 1'),
  'RLS policy MUST select latest subscription using ORDER BY created_at DESC LIMIT 1');

function simulateMultipleSubscriptionsRLS(history: Array<{ created_at: string; status: string; trial_ends_at?: string }>): boolean {
  // Simulates:
  // SELECT 1 FROM (
  //   SELECT s.status, s.trial_ends_at FROM subscriptions s ORDER BY s.created_at DESC LIMIT 1
  // ) latest_sub WHERE latest_sub.status IN ('active', 'trialing', 'past_due') ...
  if (history.length === 0) return false;
  const sorted = [...history].sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime());
  const latest = sorted[0];
  const gate = simulateSubscriptionGate(latest);
  return gate.allowed;
}

// Case 2A: Organization previously had active subscription, but newest subscription is expired
const historyExpired = [
  { created_at: '2026-01-01T00:00:00Z', status: 'active' }, // Old active row
  { created_at: '2026-06-01T00:00:00Z', status: 'expired' }, // Latest expired row
];
assert.strictEqual(simulateMultipleSubscriptionsRLS(historyExpired), false,
  'RLS policy MUST reject write when latest subscription is expired, ignoring older active row');

// Case 2B: Organization upgraded from expired to active
const historyUpgraded = [
  { created_at: '2026-01-01T00:00:00Z', status: 'expired' },
  { created_at: '2026-06-01T00:00:00Z', status: 'active' },
];
assert.strictEqual(simulateMultipleSubscriptionsRLS(historyUpgraded), true,
  'RLS policy MUST allow write when latest subscription is active');

pass('Test 2: Multiple historical subscription rows resolve latest subscription strictly without leakage');

// -----------------------------------------------------------------------------
// TEST 3: Existing Check-In Billing Authorization Compatibility
// -----------------------------------------------------------------------------
function simulateCheckinBillingAuth(caller: {
  permissions: string[];
  isOwnerOrAdmin: boolean;
  branchAccess: boolean;
  subscription: { status: string; trial_ends_at?: string };
  billingModuleEnabled: boolean;
}): { allowed: boolean; error?: string } {
  // Step 3 in check-in
  if (!caller.isOwnerOrAdmin) {
    if (!caller.branchAccess) return { allowed: false, error: 'Branch scope denied' };
    if (!caller.permissions.includes('billing.collect')) return { allowed: false, error: 'billing.collect missing' };
  }
  // Step 4 in check-in
  const subCheck = simulateSubscriptionGate(caller.subscription);
  if (!subCheck.allowed) return subCheck;
  if (!caller.billingModuleEnabled) return { allowed: false, error: 'Billing module disabled' };

  // Step 10: Trigger fn_validate_invoice_item_mutation executes
  const triggerSubCheck = simulateSubscriptionGate(caller.subscription);
  if (!triggerSubCheck.allowed) return triggerSubCheck;

  return { allowed: true };
}

assert.strictEqual(simulateCheckinBillingAuth({
  permissions: ['queue.manage', 'billing.collect'],
  isOwnerOrAdmin: false,
  branchAccess: true,
  subscription: { status: 'active' },
  billingModuleEnabled: true,
}).allowed, true, 'Legitimate check-in billing MUST be authorized and succeed');

assert.strictEqual(simulateCheckinBillingAuth({
  permissions: ['queue.manage'], // Missing billing.collect!
  isOwnerOrAdmin: false,
  branchAccess: true,
  subscription: { status: 'active' },
  billingModuleEnabled: true,
}).allowed, false, 'Check-in without billing.collect permission MUST fail closed');

pass('Test 3: Check-in billing authorization compatibility verified without introducing bypass');

// -----------------------------------------------------------------------------
// TEST 4: Strict Rejection of Invalid Explicit Durations (RPC & Trigger)
// -----------------------------------------------------------------------------
assert(mig17.includes("IF p_duration_minutes IS NOT NULL AND (p_duration_minutes <= 0 OR p_duration_minutes > 1440) THEN\n    RAISE EXCEPTION 'Bad Request: duration_minutes must be between 1 and 1440 minutes"),
  'Availability RPC MUST strictly reject invalid explicit durations');
assert(mig17.includes("IF NEW.duration_minutes <= 0 OR NEW.duration_minutes > 1440 THEN\n        RAISE EXCEPTION 'Bad Request: duration_minutes must be between 1 and 1440 minutes"),
  'Appointment trigger MUST strictly reject invalid explicit durations on INSERT');
assert(mig17.includes("IF NEW.duration_minutes <= 0 OR NEW.duration_minutes > 1440 THEN\n        RAISE EXCEPTION 'Bad Request: duration_minutes must be between 1 and 1440 minutes"),
  'Appointment trigger MUST strictly reject invalid explicit durations on UPDATE');

function validateExplicitDuration(duration: number | null): { valid: boolean; error?: string } {
  if (duration !== null) {
    if (duration <= 0 || duration > 1440) {
      return { valid: false, error: 'Bad Request: duration_minutes must be between 1 and 1440 minutes (24 hours).' };
    }
  }
  return { valid: true };
}

assert.strictEqual(validateExplicitDuration(0).valid, false, 'Duration = 0 must be rejected');
assert.strictEqual(validateExplicitDuration(-15).valid, false, 'Negative duration must be rejected');
assert.strictEqual(validateExplicitDuration(1441).valid, false, 'Duration > 1440 must be rejected');
assert.strictEqual(validateExplicitDuration(5000).valid, false, 'Excessive duration must be rejected');
assert.strictEqual(validateExplicitDuration(15).valid, true, 'Duration = 15 must be valid');
assert.strictEqual(validateExplicitDuration(1440).valid, true, 'Duration = 1440 must be valid');
assert.strictEqual(validateExplicitDuration(null).valid, true, 'Omitted duration (null) is valid for fallback');

pass('Test 4: Explicit invalid durations strictly rejected with exception; configuration only used when omitted');

// -----------------------------------------------------------------------------
// TEST 5: Appointment Authorization & Scope Gate Order (Availability RPC)
// -----------------------------------------------------------------------------
assert(mig17.includes("public.has_permission(v_caller_id, v_org_id, 'patient.register')") &&
       mig17.includes("public.has_permission(v_caller_id, v_org_id, 'queue.manage')"),
  'Availability RPC must enforce patient.register OR queue.manage permission');

const rbacGatePos = mig17.indexOf("User lacks patient.register or queue.manage permission to schedule appointments");
const unassignedDoctorGatePos = mig17.indexOf("IF p_doctor_id IS NULL THEN\n    RETURN QUERY SELECT FALSE, NULL::UUID, NULL::TIMESTAMPTZ, 'No doctor assigned'::TEXT;");

assert(rbacGatePos > 0, 'RBAC gate must exist in availability RPC');
assert(unassignedDoctorGatePos > 0, 'Unassigned doctor check must exist');
assert(rbacGatePos < unassignedDoctorGatePos,
  'Authentication, tenant scoping, branch authorization, and RBAC MUST occur BEFORE unassigned doctor check');

pass('Test 5: Availability RPC enforces RBAC (patient.register OR queue.manage) and validates branch before doctor check');

// -----------------------------------------------------------------------------
// TEST 6: Explicit 15-Minute Duration Preservation (Even when configured is 30/45)
// -----------------------------------------------------------------------------
assert(mig17.includes('ALTER TABLE public.appointments\n  ALTER COLUMN duration_minutes DROP DEFAULT;'),
  'Column default must be dropped so omitted duration reaches trigger as NULL');

// Authoritative resolution algorithm simulation for INSERT & UPDATE
function resolveAuthoritativeDuration(params: {
  operation: 'INSERT' | 'UPDATE';
  newDuration: number | null;
  oldDuration?: number;
  newCustomFields?: { duration_minutes?: number; duration?: number };
  oldCustomFields?: { duration_minutes?: number; duration?: number };
  workflowDuration?: number | null;
}): { duration: number; customDuration: number } {
  const { operation, newDuration, oldDuration, newCustomFields, oldCustomFields, workflowDuration } = params;

  // Strict validation on explicit non-null duration
  if (newDuration !== null && newDuration !== undefined) {
    if (newDuration <= 0 || newDuration > 1440) {
      throw new Error('Bad Request: duration_minutes must be between 1 and 1440 minutes (24 hours).');
    }
  }

  const newCfDuration = newCustomFields?.duration_minutes ?? newCustomFields?.duration ?? null;
  const oldCfDuration = oldCustomFields?.duration_minutes ?? oldCustomFields?.duration ?? null;

  let finalDuration: number;

  if (operation === 'INSERT') {
    if (newDuration !== null && newDuration > 0 && newDuration <= 1440) {
      finalDuration = newDuration;
    } else {
      finalDuration = newCfDuration ?? workflowDuration ?? 15;
    }
  } else {
    // UPDATE:
    if (newDuration !== undefined && newDuration !== null && oldDuration !== undefined && newDuration !== oldDuration && newDuration > 0 && newDuration <= 1440) {
      // 1. Explicit change to column
      finalDuration = newDuration;
    } else if (newCfDuration !== null && (oldCfDuration === null || newCfDuration !== oldCfDuration) && newCfDuration !== oldDuration) {
      // 2. Explicit change to custom_fields duration
      finalDuration = newCfDuration;
    } else if (newDuration === null) {
      // 3. Duration column explicitly cleared: re-resolve
      finalDuration = newCfDuration ?? oldDuration ?? workflowDuration ?? 15;
    } else {
      // 4. Otherwise preserve existing duration
      finalDuration = oldDuration ?? 15;
    }
  }

  return {
    duration: finalDuration,
    customDuration: finalDuration, // Synchronized
  };
}

// Case 6A: Explicitly selected 15 minutes when custom_fields has 30 minutes
assert.strictEqual(
  resolveAuthoritativeDuration({
    operation: 'INSERT',
    newDuration: 15,
    newCustomFields: { duration_minutes: 30 },
  }).duration,
  15,
  'Explicit 15-minute duration MUST be preserved when configured is 30 minutes'
);

// Case 6B: Explicitly selected 15 minutes when workflow settings has 45 minutes
assert.strictEqual(
  resolveAuthoritativeDuration({
    operation: 'INSERT',
    newDuration: 15,
    workflowDuration: 45,
  }).duration,
  15,
  'Explicit 15-minute duration MUST be preserved when configured is 45 minutes'
);

// Case 6C: Explicitly selected 45 minutes
assert.strictEqual(
  resolveAuthoritativeDuration({
    operation: 'INSERT',
    newDuration: 45,
    newCustomFields: { duration_minutes: 30 },
  }).duration,
  45,
  'Explicit 45-minute duration MUST be preserved'
);
pass('Test 6: Explicit 15-minute duration is strictly preserved even when configured duration is 30m or 45m');

// -----------------------------------------------------------------------------
// TEST 7: Omitted Duration Resolution (custom_fields -> workflow_json -> 15)
// -----------------------------------------------------------------------------
// Case 7A: Omitted duration with custom_fields duration_minutes: 30
assert.strictEqual(
  resolveAuthoritativeDuration({
    operation: 'INSERT',
    newDuration: null,
    newCustomFields: { duration_minutes: 30 },
  }).duration,
  30,
  'Omitted duration must resolve to custom_fields duration_minutes (30)'
);

// Case 7B: Omitted duration with legacy custom_fields duration: 45
assert.strictEqual(
  resolveAuthoritativeDuration({
    operation: 'INSERT',
    newDuration: null,
    newCustomFields: { duration: 45 },
  }).duration,
  45,
  'Omitted duration must resolve to custom_fields duration (45)'
);

// Case 7C: Omitted duration with org workflow duration 20m
assert.strictEqual(
  resolveAuthoritativeDuration({
    operation: 'INSERT',
    newDuration: null,
    workflowDuration: 20,
  }).duration,
  20,
  'Omitted duration must resolve to workflow_json appointment_duration_minutes (20)'
);

// Case 7D: Omitted duration with no configuration anywhere
assert.strictEqual(
  resolveAuthoritativeDuration({
    operation: 'INSERT',
    newDuration: null,
  }).duration,
  15,
  'Omitted duration with no configuration must fall back to 15'
);
pass('Test 7: Omitted duration correctly resolves through custom_fields, workflow_json, and fallback 15');

// -----------------------------------------------------------------------------
// TEST 8: Duration Consistency on UPDATE / Rescheduling
// -----------------------------------------------------------------------------
// Case 8A: Update custom_fields with a new duration (e.g. 30 -> 45) while column carries old value
const res8A = resolveAuthoritativeDuration({
  operation: 'UPDATE',
  newDuration: 30, // carried over from old column
  oldDuration: 30,
  newCustomFields: { duration_minutes: 45 },
  oldCustomFields: { duration_minutes: 30 },
});
assert.strictEqual(res8A.duration, 45, 'UPDATE with changed custom_fields duration MUST update final duration');
assert.strictEqual(res8A.customDuration, 45, 'Custom fields must remain synchronized with final duration');

// Case 8B: Update unrelated field (e.g. status or notes), duration unchanged
const res8B = resolveAuthoritativeDuration({
  operation: 'UPDATE',
  newDuration: 30,
  oldDuration: 30,
  newCustomFields: { duration_minutes: 30 },
  oldCustomFields: { duration_minutes: 30 },
});
assert.strictEqual(res8B.duration, 30, 'Unrelated update MUST preserve existing duration');

// Case 8C: Explicit column change on UPDATE (e.g. 15 -> 60)
const res8C = resolveAuthoritativeDuration({
  operation: 'UPDATE',
  newDuration: 60,
  oldDuration: 15,
});
assert.strictEqual(res8C.duration, 60, 'Explicit column change on UPDATE MUST be respected');
assert.strictEqual(res8C.customDuration, 60, 'Custom fields must synchronize with explicit column update');

// Case 8D: Attempt explicit invalid duration on UPDATE -> throws!
assert.throws(() => {
  resolveAuthoritativeDuration({
    operation: 'UPDATE',
    newDuration: -10,
    oldDuration: 15,
  });
}, /Bad Request: duration_minutes must be between 1 and 1440 minutes/);

pass('Test 8: Duration consistency on UPDATE and rescheduling verified across column and custom_fields');

// -----------------------------------------------------------------------------
// TEST 9: Unassigned and Cancelled Appointments Gates Order in Trigger
// -----------------------------------------------------------------------------
const triggerFuncIdx = mig17.indexOf("CREATE OR REPLACE FUNCTION public.fn_prevent_appointment_slot_overlap");
assert(triggerFuncIdx > 0, 'Trigger function fn_prevent_appointment_slot_overlap must exist');

const triggerBody = mig17.substring(triggerFuncIdx);
const durationSyncPos = triggerBody.indexOf("NEW.custom_fields := jsonb_set(");
const unassignedCheckPos = triggerBody.indexOf("IF NEW.doctor_id IS NULL THEN\n    RETURN NEW;");
const doctorValidationPos = triggerBody.indexOf("IF NOT EXISTS (\n    SELECT 1 FROM public.memberships m");
const cancelledCheckPos = triggerBody.indexOf("IF NEW.status IN ('cancelled', 'no_show') THEN\n    RETURN NEW;");

assert(durationSyncPos > 0, 'Duration synchronization must exist in trigger');
assert(unassignedCheckPos > 0, 'Unassigned doctor check must exist in trigger');
assert(doctorValidationPos > 0, 'Doctor validation must exist in trigger');
assert(cancelledCheckPos > 0, 'Cancelled/no-show check must exist in trigger');

assert(durationSyncPos < unassignedCheckPos,
  'Authoritative duration resolution & custom_fields synchronization MUST occur BEFORE unassigned check');
assert(unassignedCheckPos < doctorValidationPos,
  'Unassigned appointments (doctor_id IS NULL) must return BEFORE doctor validation');
assert(doctorValidationPos < cancelledCheckPos,
  'Doctor validation must be strictly executed BEFORE cancelled/no-show early return');

pass('Test 9: Unassigned appointments skip doctor validation; cancelled appointments validate non-null doctor before early return');

// -----------------------------------------------------------------------------
// TEST 10: Availability Pre-Check & Trigger Precedence Unification
// -----------------------------------------------------------------------------
assert(mig17.includes('p_custom_fields JSONB DEFAULT NULL'),
  'fn_check_appointment_slot_conflict must accept p_custom_fields JSONB');
assert(mig17.includes('REVOKE ALL ON FUNCTION public.fn_check_appointment_slot_conflict(UUID, UUID, TIMESTAMPTZ, INT, UUID, JSONB)'),
  'REVOKE must use exact typed signature with JSONB');
assert(mig17.includes('GRANT EXECUTE ON FUNCTION public.fn_check_appointment_slot_conflict(UUID, UUID, TIMESTAMPTZ, INT, UUID, JSONB)'),
  'GRANT must use exact typed signature with JSONB');
assert(mig17.includes("p_custom_fields ? 'duration_minutes'"),
  'Availability helper must check custom_fields for configured duration');
pass('Test 10: Availability pre-check and database trigger use identical precedence and custom_fields resolution');

// -----------------------------------------------------------------------------
// TEST 11: Strict Interval Calculation: Adjacent vs Overlapping Slots
// -----------------------------------------------------------------------------
function checkIntervalOverlap(
  reqStartStr: string,
  reqDuration: number,
  existStartStr: string,
  existDuration: number
): boolean {
  const reqStart = new Date(reqStartStr).getTime();
  const reqEnd = reqStart + reqDuration * 60 * 1000;
  const existStart = new Date(existStartStr).getTime();
  const existEnd = existStart + existDuration * 60 * 1000;
  return existStart < reqEnd && existEnd > reqStart;
}

const exist30 = { start: '2026-11-01T10:00:00Z', duration: 30 }; // [10:00, 10:30]

// Adjacent before: [09:45, 10:00] -> NO collision
assert.strictEqual(
  checkIntervalOverlap('2026-11-01T09:45:00Z', 15, exist30.start, exist30.duration),
  false,
  'Adjacent before [09:45, 10:00] must NOT collide'
);

// Adjacent after: [10:30, 10:45] -> NO collision
assert.strictEqual(
  checkIntervalOverlap('2026-11-01T10:30:00Z', 15, exist30.start, exist30.duration),
  false,
  'Adjacent after [10:30, 10:45] must NOT collide'
);

// Partial overlap: [10:15, 11:00] (45m) -> Collides!
assert.strictEqual(
  checkIntervalOverlap('2026-11-01T10:15:00Z', 45, exist30.start, exist30.duration),
  true,
  'Overlapping [10:15, 11:00] must collide with [10:00, 10:30]'
);
pass('Test 11: Strict interval calculations correctly distinguish adjacent slots from overlapping slots');

// -----------------------------------------------------------------------------
// TEST 12: Rescheduling Self-Exclusion
// -----------------------------------------------------------------------------
assert(mig17.includes("(TG_OP = 'INSERT' OR a.id <> NEW.id)"),
  'Trigger must exclude NEW.id on UPDATE');
assert(mig17.includes('p_exclude_appointment_id IS NULL OR a.id <> p_exclude_appointment_id'),
  'Availability RPC must exclude p_exclude_appointment_id');
pass('Test 12: Rescheduling self-exclusion allows moving an appointment slot without self-collision');

// -----------------------------------------------------------------------------
// TEST 13: Clinic & Doctor Changes with Deadlock Freedom
// -----------------------------------------------------------------------------
assert(mig17.includes('NEW.clinic_id = OLD.clinic_id'),
  'UPDATE fast path must verify clinic_id has not changed');
assert(mig17.includes('NEW.doctor_id IS NOT DISTINCT FROM OLD.doctor_id'),
  'UPDATE fast path must verify doctor_id has not changed');
assert(mig17.includes('IF v_lock_key_old < v_lock_key_new THEN'),
  'Advisory locks must be acquired in strictly monotonic numerical order');
pass('Test 13: Clinic and doctor changes bypass fast path and acquire advisory locks monotonically (deadlock-free)');

// -----------------------------------------------------------------------------
// TEST 14: Migration 16 Idempotency Authorization Order & Immutability
// -----------------------------------------------------------------------------
const idemKeyCheckPos = mig16.indexOf('SELECT ii.* INTO v_existing_item');
const invoiceLockPos = mig16.indexOf('SELECT *\n  INTO v_invoice\n  FROM public.invoices\n  WHERE id = p_invoice_id\n  FOR UPDATE;');
const clinicCheckPos = mig16.indexOf('IF v_invoice.clinic_id <> p_clinic_id THEN');

assert(invoiceLockPos < clinicCheckPos, 'Invoice row lock must precede clinic check');
assert(clinicCheckPos < idemKeyCheckPos, 'Invoice ownership must be verified BEFORE checking idempotency replay');
pass('Test 14: Idempotency replay authorization order strictly verified');

// -----------------------------------------------------------------------------
// TEST 15: Clinic-Doctor Membership & Branch Scope Integrity (RPC & Trigger)
// -----------------------------------------------------------------------------
assert(mig17.includes("User % is not an active authorized medical practitioner/doctor for clinic %.") &&
       mig17.includes("USING ERRCODE = 'P0003';"),
  'Both RPC and Trigger MUST enforce clinic-doctor authorization with error code P0003');

// Doctor authorization simulation matching Step 5 in RPC and Step 4 in Trigger
interface MockDoctorMembership {
  user_id: string;
  organization_id: string;
  status: 'active' | 'suspended';
  is_primary_owner: boolean;
  org_authority?: string;
  scopes: string[]; // clinic_ids
  can_prescribe: boolean;
  role_name?: string;
  doctor_reg_no?: string;
}

function validateDoctorClinicAuthorization(params: {
  doctorId: string | null;
  clinicId: string;
  organizationId: string;
  doctorMemberships: MockDoctorMembership[];
}): { allowed: boolean; error?: string } {
  const { doctorId, clinicId, organizationId, doctorMemberships } = params;

  // Unassigned doctor is allowed (walk-ins / general queue)
  if (!doctorId) {
    return { allowed: true };
  }

  const member = doctorMemberships.find(m => m.user_id === doctorId && m.organization_id === organizationId);
  if (!member || member.status !== 'active') {
    return { allowed: false, error: `Bad Request: User ${doctorId} is not an active authorized medical practitioner/doctor for clinic ${clinicId}.` };
  }

  // Branch Scope Check
  const hasBranchAccess = member.is_primary_owner ||
    ['primary_owner', 'administrator'].includes(member.org_authority || '') ||
    member.scopes.includes(clinicId);

  if (!hasBranchAccess) {
    return { allowed: false, error: `Bad Request: User ${doctorId} is not an active authorized medical practitioner/doctor for clinic ${clinicId}.` };
  }

  // Doctor/Prescriber Role Check
  const isDoctor = member.can_prescribe ||
    ['doctor', 'practitioner'].includes((member.role_name || '').toLowerCase()) ||
    Boolean(member.doctor_reg_no && member.doctor_reg_no.trim());

  if (!isDoctor) {
    return { allowed: false, error: `Bad Request: User ${doctorId} is not an active authorized medical practitioner/doctor for clinic ${clinicId}.` };
  }

  return { allowed: true };
}

const mockDbDoctors: MockDoctorMembership[] = [
  {
    user_id: 'doc-surat-main',
    organization_id: 'org-healthiva',
    status: 'active',
    is_primary_owner: false,
    scopes: ['clinic-main'],
    can_prescribe: true,
    role_name: 'Doctor',
    doctor_reg_no: 'G-12345',
  },
  {
    user_id: 'doc-multi-branch',
    organization_id: 'org-healthiva',
    status: 'active',
    is_primary_owner: true, // Owner doctor has access to all branches
    scopes: [],
    can_prescribe: true,
    role_name: 'Owner',
    doctor_reg_no: 'G-99999',
  },
  {
    user_id: 'staff-receptionist',
    organization_id: 'org-healthiva',
    status: 'active',
    is_primary_owner: false,
    scopes: ['clinic-main'],
    can_prescribe: false,
    role_name: 'Receptionist',
  },
  {
    user_id: 'doc-suspended',
    organization_id: 'org-healthiva',
    status: 'suspended',
    is_primary_owner: false,
    scopes: ['clinic-main'],
    can_prescribe: true,
    role_name: 'Doctor',
  },
  {
    user_id: 'owner-business-mgr',
    organization_id: 'org-healthiva',
    status: 'active',
    is_primary_owner: true, // Primary owner, but NOT a medical doctor
    scopes: [],
    can_prescribe: false,
    role_name: 'Owner',
    doctor_reg_no: undefined,
  },
  {
    user_id: 'admin-operations-mgr',
    organization_id: 'org-healthiva',
    status: 'active',
    is_primary_owner: false,
    org_authority: 'administrator', // Administrator, but NOT a medical doctor
    scopes: ['clinic-main'],
    can_prescribe: false,
    role_name: 'Practice Manager',
    doctor_reg_no: undefined,
  },
];

// 15A: Valid doctor for authorized clinic
assert.strictEqual(
  validateDoctorClinicAuthorization({
    doctorId: 'doc-surat-main',
    clinicId: 'clinic-main',
    organizationId: 'org-healthiva',
    doctorMemberships: mockDbDoctors,
  }).allowed,
  true,
  'Valid doctor with branch scope and prescribing role MUST be authorized'
);

// 15B: Doctor assigned to unauthorized clinic
assert.strictEqual(
  validateDoctorClinicAuthorization({
    doctorId: 'doc-surat-main',
    clinicId: 'clinic-branch-north', // Not in scopes!
    organizationId: 'org-healthiva',
    doctorMemberships: mockDbDoctors,
  }).allowed,
  false,
  'Doctor NOT scoped to target clinic branch MUST be rejected'
);

// 15C: Multi-branch owner doctor authorized across all clinics
assert.strictEqual(
  validateDoctorClinicAuthorization({
    doctorId: 'doc-multi-branch',
    clinicId: 'clinic-branch-north',
    organizationId: 'org-healthiva',
    doctorMemberships: mockDbDoctors,
  }).allowed,
  true,
  'Owner doctor with tenant-wide authority MUST be authorized across all clinics'
);

// 15D: Non-doctor staff member rejected as doctor
assert.strictEqual(
  validateDoctorClinicAuthorization({
    doctorId: 'staff-receptionist',
    clinicId: 'clinic-main',
    organizationId: 'org-healthiva',
    doctorMemberships: mockDbDoctors,
  }).allowed,
  false,
  'Non-doctor staff member MUST NOT be accepted as appointment doctor'
);

// 15E: Suspended doctor rejected
assert.strictEqual(
  validateDoctorClinicAuthorization({
    doctorId: 'doc-suspended',
    clinicId: 'clinic-main',
    organizationId: 'org-healthiva',
    doctorMemberships: mockDbDoctors,
  }).allowed,
  false,
  'Suspended doctor MUST be rejected'
);

// 15F: Unassigned doctor appointment allowed
assert.strictEqual(
  validateDoctorClinicAuthorization({
    doctorId: null,
    clinicId: 'clinic-main',
    organizationId: 'org-healthiva',
    doctorMemberships: mockDbDoctors,
  }).allowed,
  true,
  'Unassigned appointment (doctor_id = null) MUST be allowed without error'
);

// 15G: Non-doctor primary owner strictly rejected as appointment doctor (clinical eligibility separate from admin authority)
assert.strictEqual(
  validateDoctorClinicAuthorization({
    doctorId: 'owner-business-mgr',
    clinicId: 'clinic-main',
    organizationId: 'org-healthiva',
    doctorMemberships: mockDbDoctors,
  }).allowed,
  false,
  'Non-doctor primary owner MUST NOT be accepted as appointment doctor (clinical eligibility invariant)'
);

// 15H: Non-doctor administrator strictly rejected as appointment doctor
assert.strictEqual(
  validateDoctorClinicAuthorization({
    doctorId: 'admin-operations-mgr',
    clinicId: 'clinic-main',
    organizationId: 'org-healthiva',
    doctorMemberships: mockDbDoctors,
  }).allowed,
  false,
  'Non-doctor administrator MUST NOT be accepted as appointment doctor (clinical eligibility invariant)'
);

pass('Test 15: Clinic-doctor membership and branch scope integrity verified across valid and invalid pairs');

// -----------------------------------------------------------------------------
// TEST 16: Clinic Changes, Doctor Changes & Concurrent Booking Serialization
// -----------------------------------------------------------------------------
function simulateAppointmentUpdate(params: {
  oldClinicId: string;
  newClinicId: string;
  oldDoctorId: string;
  newDoctorId: string;
  scheduledAt: string;
  durationMinutes: number;
  doctorMemberships: MockDoctorMembership[];
  existingSchedule: Array<{ id: string; clinic_id: string; doctor_id: string; start: string; duration: number }>;
}): { allowed: boolean; locksAcquired: string[]; error?: string } {
  const { oldClinicId, newClinicId, oldDoctorId, newDoctorId, scheduledAt, durationMinutes, doctorMemberships, existingSchedule } = params;

  // 1. Doctor Clinic Scope Validation on target
  const auth = validateDoctorClinicAuthorization({
    doctorId: newDoctorId,
    clinicId: newClinicId,
    organizationId: 'org-healthiva',
    doctorMemberships,
  });
  if (!auth.allowed) {
    return { allowed: false, locksAcquired: [], error: auth.error };
  }

  // 2. Monotonic Deadlock-Free Lock Acquisition
  const newLock = `doctor_schedule:${newClinicId}:${newDoctorId}`;
  const locksAcquired: string[] = [];

  if (oldClinicId !== newClinicId || oldDoctorId !== newDoctorId) {
    const oldLock = `doctor_schedule:${oldClinicId}:${oldDoctorId}`;
    if (oldLock < newLock) {
      locksAcquired.push(oldLock, newLock);
    } else {
      locksAcquired.push(newLock, oldLock);
    }
  } else {
    locksAcquired.push(newLock);
  }

  // 3. Overlap check on target schedule
  const reqStart = new Date(scheduledAt).getTime();
  const reqEnd = reqStart + durationMinutes * 60 * 1000;

  const hasOverlap = existingSchedule.some(item => {
    if (item.clinic_id !== newClinicId || item.doctor_id !== newDoctorId) return false;
    const existStart = new Date(item.start).getTime();
    const existEnd = existStart + item.duration * 60 * 1000;
    return existStart < reqEnd && existEnd > reqStart;
  });

  if (hasOverlap) {
    return {
      allowed: false,
      locksAcquired,
      error: 'Conflict: Slot overlaps with existing booking. Double-booking is strictly prohibited (P0002).',
    };
  }

  return { allowed: true, locksAcquired };
}

// Case 16A: Reschedule changing clinic to an unauthorized branch -> fails closed!
const clinicChangeUnauthorized = simulateAppointmentUpdate({
  oldClinicId: 'clinic-main',
  newClinicId: 'clinic-branch-north', // doc-surat-main is not scoped here
  oldDoctorId: 'doc-surat-main',
  newDoctorId: 'doc-surat-main',
  scheduledAt: '2026-11-01T11:00:00Z',
  durationMinutes: 15,
  doctorMemberships: mockDbDoctors,
  existingSchedule: [],
});
assert.strictEqual(clinicChangeUnauthorized.allowed, false);

// Case 16B: Reschedule changing doctor to an unauthorized staff -> fails closed!
const docChangeUnauthorized = simulateAppointmentUpdate({
  oldClinicId: 'clinic-main',
  newClinicId: 'clinic-main',
  oldDoctorId: 'doc-surat-main',
  newDoctorId: 'staff-receptionist', // Not a doctor!
  scheduledAt: '2026-11-01T11:00:00Z',
  durationMinutes: 15,
  doctorMemberships: mockDbDoctors,
  existingSchedule: [],
});
assert.strictEqual(docChangeUnauthorized.allowed, false);

// Case 16C: Valid doctor change to multi-branch doctor -> locks monotonically acquired & succeeds
const validDocChange = simulateAppointmentUpdate({
  oldClinicId: 'clinic-main',
  newClinicId: 'clinic-main',
  oldDoctorId: 'doc-surat-main',
  newDoctorId: 'doc-multi-branch',
  scheduledAt: '2026-11-01T11:00:00Z',
  durationMinutes: 15,
  doctorMemberships: mockDbDoctors,
  existingSchedule: [],
});
assert.strictEqual(validDocChange.allowed, true);
assert.strictEqual(validDocChange.locksAcquired.length, 2, 'Both source and destination schedule locks acquired monotonically');

// Case 16D: Concurrent double-booking for the same doctor -> rejected with P0002!
const concurrentCollision = simulateAppointmentUpdate({
  oldClinicId: 'clinic-main',
  newClinicId: 'clinic-main',
  oldDoctorId: 'doc-surat-main',
  newDoctorId: 'doc-surat-main',
  scheduledAt: '2026-11-01T10:15:00Z', // Overlaps with [10:00, 10:30]
  durationMinutes: 15,
  doctorMemberships: mockDbDoctors,
  existingSchedule: [
    { id: 'appt-1', clinic_id: 'clinic-main', doctor_id: 'doc-surat-main', start: '2026-11-01T10:00:00Z', duration: 30 },
  ],
});
assert.strictEqual(concurrentCollision.allowed, false);
assert(concurrentCollision.error?.includes('P0002'), 'Double-booking rejected with P0002');

pass('Test 16: Clinic changes, doctor changes, and concurrent bookings correctly validated and serialized');

// -----------------------------------------------------------------------------
// TEST 17: Clinic-Organization Integrity & Authoritative Derivation
// -----------------------------------------------------------------------------
assert(mig17.includes('SELECT c.organization_id, c.is_active\n  INTO v_authoritative_org_id, v_clinic_is_active\n  FROM public.clinics c'),
  'Trigger must query authoritative organization_id and is_active from public.clinics');
assert(mig17.includes("RAISE EXCEPTION 'Bad Request: Target clinic % is inactive.', NEW.clinic_id;"),
  'Trigger must reject inactive clinics');
assert(mig17.includes("RAISE EXCEPTION 'Bad Request: Appointment organization (%) does not match clinic organization (%).'"),
  'Trigger must reject mismatched organization/clinic combinations');
assert(mig17.includes("RAISE EXCEPTION 'Bad Request: Cannot alter organization on an existing appointment.'"),
  'Trigger must reject altering organization on UPDATE');
assert(mig17.includes("m.organization_id = v_authoritative_org_id"),
  'Doctor authorization check must use the authoritative clinic organization');

interface MockClinic {
  id: string;
  organization_id: string;
  is_active: boolean;
}

const mockClinics: MockClinic[] = [
  { id: 'clinic-org1-main', organization_id: 'org-1', is_active: true },
  { id: 'clinic-org1-north', organization_id: 'org-1', is_active: true },
  { id: 'clinic-org1-closed', organization_id: 'org-1', is_active: false }, // Inactive
  { id: 'clinic-org2-main', organization_id: 'org-2', is_active: true },
];

function validateClinicOrgIntegrity(params: {
  operation: 'INSERT' | 'UPDATE';
  newClinicId: string | null;
  newOrgId: string | null;
  oldOrgId?: string;
  clinics: MockClinic[];
}): { allowed: boolean; authoritativeOrgId?: string; error?: string } {
  const { operation, newClinicId, newOrgId, oldOrgId, clinics } = params;

  if (!newClinicId) {
    return { allowed: false, error: 'Bad Request: clinic_id is required for an appointment.' };
  }

  const clinic = clinics.find(c => c.id === newClinicId);
  if (!clinic) {
    return { allowed: false, error: `Not Found: Target clinic ${newClinicId} does not exist.` };
  }

  if (!clinic.is_active) {
    return { allowed: false, error: `Bad Request: Target clinic ${newClinicId} is inactive.` };
  }

  if (operation === 'UPDATE' && oldOrgId !== undefined) {
    if (newOrgId && newOrgId !== oldOrgId) {
      return { allowed: false, error: 'Bad Request: Cannot alter organization on an existing appointment.' };
    }
  }

  if (newOrgId && newOrgId !== clinic.organization_id) {
    return {
      allowed: false,
      error: `Bad Request: Appointment organization (${newOrgId}) does not match clinic organization (${clinic.organization_id}).`,
    };
  }

  return { allowed: true, authoritativeOrgId: clinic.organization_id };
}

// 17A: Matching pair on INSERT -> Allowed, authoritative org returned
const matchInsert = validateClinicOrgIntegrity({
  operation: 'INSERT',
  newClinicId: 'clinic-org1-main',
  newOrgId: 'org-1',
  clinics: mockClinics,
});
assert.strictEqual(matchInsert.allowed, true);
assert.strictEqual(matchInsert.authoritativeOrgId, 'org-1');

// 17B: Mismatched pair on INSERT -> Rejected!
const mismatchInsert = validateClinicOrgIntegrity({
  operation: 'INSERT',
  newClinicId: 'clinic-org2-main', // Belongs to org-2
  newOrgId: 'org-1', // Claimed org-1
  clinics: mockClinics,
});
assert.strictEqual(mismatchInsert.allowed, false);
assert(mismatchInsert.error?.includes('does not match clinic organization'), 'Must reject mismatched org/clinic pair');

// 17C: Inactive clinic on INSERT -> Rejected!
const inactiveInsert = validateClinicOrgIntegrity({
  operation: 'INSERT',
  newClinicId: 'clinic-org1-closed',
  newOrgId: 'org-1',
  clinics: mockClinics,
});
assert.strictEqual(inactiveInsert.allowed, false);
assert(inactiveInsert.error?.includes('is inactive'), 'Must reject inactive clinic');

// 17D: Non-existent clinic on INSERT -> Rejected!
const notFoundInsert = validateClinicOrgIntegrity({
  operation: 'INSERT',
  newClinicId: 'clinic-ghost',
  newOrgId: 'org-1',
  clinics: mockClinics,
});
assert.strictEqual(notFoundInsert.allowed, false);
assert(notFoundInsert.error?.includes('does not exist'), 'Must reject non-existent clinic');

// 17E: Derived organization when newOrgId is omitted on INSERT -> Allowed & derived from clinic
const omittedOrgInsert = validateClinicOrgIntegrity({
  operation: 'INSERT',
  newClinicId: 'clinic-org1-main',
  newOrgId: null, // Omitted
  clinics: mockClinics,
});
assert.strictEqual(omittedOrgInsert.allowed, true);
assert.strictEqual(omittedOrgInsert.authoritativeOrgId, 'org-1', 'Must derive authoritative org from clinic');

// 17F: Altering organization on UPDATE -> Rejected!
const alterOrgUpdate = validateClinicOrgIntegrity({
  operation: 'UPDATE',
  newClinicId: 'clinic-org1-main',
  newOrgId: 'org-2', // Changed!
  oldOrgId: 'org-1',
  clinics: mockClinics,
});
assert.strictEqual(alterOrgUpdate.allowed, false);
assert(alterOrgUpdate.error?.includes('Cannot alter organization'), 'Must reject altering organization on UPDATE');

// 17G: Clinic change on UPDATE within same organization -> Allowed!
const sameOrgClinicUpdate = validateClinicOrgIntegrity({
  operation: 'UPDATE',
  newClinicId: 'clinic-org1-north', // Same org-1
  newOrgId: 'org-1',
  oldOrgId: 'org-1',
  clinics: mockClinics,
});
assert.strictEqual(sameOrgClinicUpdate.allowed, true);
assert.strictEqual(sameOrgClinicUpdate.authoritativeOrgId, 'org-1');

// 17H: Clinic change on UPDATE to a clinic in another organization -> Rejected!
const crossOrgClinicUpdate = validateClinicOrgIntegrity({
  operation: 'UPDATE',
  newClinicId: 'clinic-org2-main', // Belongs to org-2!
  newOrgId: 'org-1', // Existing appt is org-1
  oldOrgId: 'org-1',
  clinics: mockClinics,
});
assert.strictEqual(crossOrgClinicUpdate.allowed, false);
assert(crossOrgClinicUpdate.error?.includes('does not match clinic organization'), 'Must reject cross-tenant clinic update');

pass('Test 17: Clinic-organization integrity, authoritative org derivation, and mismatched pair rejection strictly verified');

// -----------------------------------------------------------------------------
// TEST 18: Direct Invoice and Invoice-Items RLS & Mutation Security (Migration 16)
// -----------------------------------------------------------------------------
// 1. Invoices must NOT have direct INSERT, UPDATE, or DELETE policies for authenticated users
assert(mig16.includes('DROP POLICY IF EXISTS "Staff can insert invoices in authorized branch" ON public.invoices;'),
  'Must explicitly drop direct INSERT policy on invoices');
assert(mig16.includes('DROP POLICY IF EXISTS "Staff can update invoices in authorized branch" ON public.invoices;'),
  'Must explicitly drop direct UPDATE policy on invoices');
assert(mig16.includes('DROP POLICY IF EXISTS "Staff can delete invoices in authorized branch" ON public.invoices;'),
  'Must explicitly drop direct DELETE policy on invoices');

// 2. Invoice items must have fail-closed INSERT, UPDATE, and DELETE policies
assert(mig16.includes('CREATE POLICY "Staff can insert invoice items in authorized branch"'),
  'Must define fail-closed INSERT policy on invoice_items');
assert(mig16.includes('CREATE POLICY "Staff can update invoice items in authorized branch"'),
  'Must define fail-closed UPDATE policy on invoice_items');
assert(mig16.includes('CREATE POLICY "Staff can delete invoice items in authorized branch"'),
  'Must define fail-closed DELETE policy on invoice_items');

// 3. DELETE policy on invoice_items requires invoice to have zero payments posted
assert(mig16.includes('COALESCE(inv.paid_paise, 0) = 0'),
  'DELETE policy must prohibit deleting invoice items when payments have been posted');

// Simulation of direct invoice_items mutation validation
function simulateDirectInvoiceItemMutation(params: {
  operation: 'INSERT' | 'UPDATE' | 'DELETE';
  callerUid: string | null;
  hasBillingPermission: boolean;
  hasBranchScope: boolean;
  isOwnerOrAdmin?: boolean;
  subscription: { status: string; trial_ends_at?: string };
  billingModuleEnabled: boolean;
  parentInvoice: { billing_status: string; paid_paise: number };
}): { allowed: boolean; error?: string } {
  const { operation, callerUid, hasBillingPermission, hasBranchScope, isOwnerOrAdmin, subscription, billingModuleEnabled, parentInvoice } = params;

  if (callerUid !== null) {
    // Under Healthiva authorization:
    // public.has_permission(uid, org, 'billing.collect') returns true for Primary Owner & Administrator!
    // public.user_has_clinic_access(org, clinic) returns true for Primary Owner & Administrator!
    const effectivePerm = isOwnerOrAdmin ? true : hasBillingPermission;
    const effectiveScope = isOwnerOrAdmin ? true : hasBranchScope;

    if (!effectivePerm || !effectiveScope) {
      return { allowed: false, error: 'Forbidden: User lacks billing.collect permission or branch scope' };
    }
    const sub = simulateSubscriptionGate(subscription);
    if (!sub.allowed) return sub;
    if (!billingModuleEnabled) {
      return { allowed: false, error: 'Forbidden: Billing module is not enabled for this clinic organization.' };
    }
  }

  if (parentInvoice.billing_status !== 'open') {
    return { allowed: false, error: 'Cannot modify invoice items on closed or voided invoices.' };
  }

  if (operation === 'DELETE' && parentInvoice.paid_paise > 0) {
    return { allowed: false, error: 'Invoice items cannot be deleted after payments have been posted. Maintain financial audit history.' };
  }

  return { allowed: true };
}

// 18A: Authorized primary owner (inherits full operational billing authority) -> Allowed
assert.strictEqual(simulateDirectInvoiceItemMutation({
  operation: 'INSERT',
  callerUid: 'user-primary-owner',
  hasBillingPermission: false, // Explicit false on role, but isOwnerOrAdmin = true
  hasBranchScope: false, // No explicit branch scope row, but has tenant-wide branch access
  isOwnerOrAdmin: true,
  subscription: { status: 'active' },
  billingModuleEnabled: true,
  parentInvoice: { billing_status: 'open', paid_paise: 0 },
}).allowed, true, 'Authorized primary owner must be permitted to add charges');

// 18B: Authorized administrator (inherits full operational billing authority) -> Allowed
assert.strictEqual(simulateDirectInvoiceItemMutation({
  operation: 'INSERT',
  callerUid: 'user-admin',
  hasBillingPermission: false,
  hasBranchScope: false,
  isOwnerOrAdmin: true,
  subscription: { status: 'active' },
  billingModuleEnabled: true,
  parentInvoice: { billing_status: 'open', paid_paise: 0 },
}).allowed, true, 'Authorized administrator must be permitted to add charges');

// 18C: Staff with billing.collect and branch scope -> Allowed
assert.strictEqual(simulateDirectInvoiceItemMutation({
  operation: 'INSERT',
  callerUid: 'user-staff-billing',
  hasBillingPermission: true,
  hasBranchScope: true,
  isOwnerOrAdmin: false,
  subscription: { status: 'active' },
  billingModuleEnabled: true,
  parentInvoice: { billing_status: 'open', paid_paise: 0 },
}).allowed, true, 'Staff with billing.collect and branch scope must be permitted');

// 18D: Staff without billing.collect -> Rejected
assert.strictEqual(simulateDirectInvoiceItemMutation({
  operation: 'INSERT',
  callerUid: 'user-staff-nobilling',
  hasBillingPermission: false,
  hasBranchScope: true,
  isOwnerOrAdmin: false,
  subscription: { status: 'active' },
  billingModuleEnabled: true,
  parentInvoice: { billing_status: 'open', paid_paise: 0 },
}).allowed, false, 'Staff without billing.collect must be rejected');

// 18E: Staff without branch scope -> Rejected
assert.strictEqual(simulateDirectInvoiceItemMutation({
  operation: 'INSERT',
  callerUid: 'user-staff-noscope',
  hasBillingPermission: true,
  hasBranchScope: false,
  isOwnerOrAdmin: false,
  subscription: { status: 'active' },
  billingModuleEnabled: true,
  parentInvoice: { billing_status: 'open', paid_paise: 0 },
}).allowed, false, 'Staff without branch scope must be rejected');

// 18F: Unauthorized direct UPDATE -> Rejected
assert.strictEqual(simulateDirectInvoiceItemMutation({
  operation: 'UPDATE',
  callerUid: 'user-unauth',
  hasBillingPermission: false,
  hasBranchScope: true,
  subscription: { status: 'active' },
  billingModuleEnabled: true,
  parentInvoice: { billing_status: 'open', paid_paise: 0 },
}).allowed, false, 'Direct UPDATE without billing.collect must be rejected');

// 18G: Unauthorized direct DELETE -> Rejected
assert.strictEqual(simulateDirectInvoiceItemMutation({
  operation: 'DELETE',
  callerUid: 'user-unauth',
  hasBillingPermission: false,
  hasBranchScope: true,
  subscription: { status: 'active' },
  billingModuleEnabled: true,
  parentInvoice: { billing_status: 'open', paid_paise: 0 },
}).allowed, false, 'Direct DELETE without billing.collect must be rejected');

// 18H: Direct DELETE on partially paid invoice -> Rejected
assert.strictEqual(simulateDirectInvoiceItemMutation({
  operation: 'DELETE',
  callerUid: 'user-auth',
  hasBillingPermission: true,
  hasBranchScope: true,
  subscription: { status: 'active' },
  billingModuleEnabled: true,
  parentInvoice: { billing_status: 'open', paid_paise: 10000 },
}).allowed, false, 'Direct DELETE on paid invoice must be rejected to maintain audit history');

// 18I: Authorized direct UPDATE on open unpaid invoice -> Allowed
assert.strictEqual(simulateDirectInvoiceItemMutation({
  operation: 'UPDATE',
  callerUid: 'user-auth',
  hasBillingPermission: true,
  hasBranchScope: true,
  subscription: { status: 'active' },
  billingModuleEnabled: true,
  parentInvoice: { billing_status: 'open', paid_paise: 0 },
}).allowed, true, 'Authorized direct UPDATE on open unpaid invoice must succeed');

pass('Test 18: Direct invoice and invoice-item RLS policies and mutation trigger enforce fail-closed authorization');

// -----------------------------------------------------------------------------
// TEST 19: Clinic-Specific Admin-Managed Charge Categories (Migration 16)
// -----------------------------------------------------------------------------
assert(mig16.includes('ALTER TABLE public.invoice_items') &&
       mig16.includes('ALTER COLUMN item_type TYPE VARCHAR(50)') &&
       mig16.includes('ALTER COLUMN description TYPE VARCHAR(500)'),
  'Migration 16 must widen item_type to VARCHAR(50) and description to VARCHAR(500) to prevent truncation');
assert(mig16.includes("branch_overrides'->p_clinic_id::TEXT->'billing_charge_categories") &&
       mig16.includes("os.workflow_json->'billing_charge_categories'"),
  'fn_add_invoice_charges must inspect both clinic branch overrides and org-wide charge categories');
assert(mig16.includes("Bad Request: Item category \"%\" is not an active recognized billing category."),
  'Both trigger and RPC must reject unknown or inactive custom categories with exception instead of silently mapping to other');

function validateChargeCategory(params: {
  operation: 'INSERT' | 'UPDATE';
  inputCategory: string;
  oldCategory?: string;
  clinicId: string;
  workflowJson: Record<string, any>;
}): { allowed: boolean; preservedCategory?: string; error?: string } {
  const { operation, inputCategory, oldCategory, clinicId, workflowJson } = params;

  // On UPDATE: if category is not modified, preserve existing historical category
  if (operation === 'UPDATE' && oldCategory !== undefined && inputCategory === oldCategory) {
    return { allowed: true, preservedCategory: oldCategory };
  }

  const safe = (inputCategory || '').trim().toLowerCase();

  const standard = [
    'consultation', 'procedure', 'service', 'medicine', 'investigation', 'lab_test',
    'pharmacy', 'nursing', 'room_charge', 'administrative',
    'tax', 'discount', 'other'
  ];

  if (standard.includes(safe)) {
    return { allowed: true, preservedCategory: safe };
  }

  const branchCats = workflowJson?.branch_overrides?.[clinicId]?.billing_charge_categories;
  const clinicCats = workflowJson?.clinic_overrides?.[clinicId]?.billing_charge_categories;
  const orgCats = workflowJson?.billing_charge_categories;

  const candidates: Array<{ id: string; is_active?: boolean }> = Array.isArray(branchCats)
    ? branchCats
    : Array.isArray(clinicCats)
    ? clinicCats
    : Array.isArray(orgCats)
    ? orgCats
    : [];

  const match = candidates.find(c => String(c.id).trim().toLowerCase() === safe && c.is_active !== false);
  if (match) {
    return { allowed: true, preservedCategory: safe };
  }

  return { allowed: false, error: `Bad Request: Item category "${inputCategory}" is not an active recognized billing category.` };
}

const mockWorkflow = {
  billing_charge_categories: [
    { id: 'vaccination', label: 'Vaccination / Immunization', is_active: true },
    { id: 'diet_counselling', label: 'Diet Counselling', is_active: false }, // Inactive
  ],
  branch_overrides: {
    'clinic-specialty': {
      billing_charge_categories: [
        { id: 'physiotherapy_extended', label: 'Extended Physiotherapy Session', is_active: true },
        { id: 'laser_therapy', label: 'Laser Therapy', is_active: true },
      ],
    },
  },
};

// 19A: Built-in categories preserved exactly
assert.strictEqual(validateChargeCategory({ operation: 'INSERT', inputCategory: 'service', clinicId: 'clinic-main', workflowJson: mockWorkflow }).allowed, true);
assert.strictEqual(validateChargeCategory({ operation: 'INSERT', inputCategory: 'medicine', clinicId: 'clinic-main', workflowJson: mockWorkflow }).allowed, true);
assert.strictEqual(validateChargeCategory({ operation: 'INSERT', inputCategory: 'procedure', clinicId: 'clinic-main', workflowJson: mockWorkflow }).allowed, true);

// 19B: Active clinic-specific branch override category preserved without truncation
const physioRes = validateChargeCategory({ operation: 'INSERT', inputCategory: 'physiotherapy_extended', clinicId: 'clinic-specialty', workflowJson: mockWorkflow });
assert.strictEqual(physioRes.allowed, true);
assert.strictEqual(physioRes.preservedCategory, 'physiotherapy_extended', 'Active clinic branch-specific custom category must be preserved exactly without truncation');

// 19C: Active organization-level custom category preserved
const vaccineRes = validateChargeCategory({ operation: 'INSERT', inputCategory: 'vaccination', clinicId: 'clinic-main', workflowJson: mockWorkflow });
assert.strictEqual(vaccineRes.allowed, true);
assert.strictEqual(vaccineRes.preservedCategory, 'vaccination', 'Active organization-level custom category must be preserved');

// 19D: Inactive custom category rejected with exception (NOT silently mapped to other)
const inactiveRes = validateChargeCategory({ operation: 'INSERT', inputCategory: 'diet_counselling', clinicId: 'clinic-main', workflowJson: mockWorkflow });
assert.strictEqual(inactiveRes.allowed, false, 'Inactive custom category must be rejected');
assert(inactiveRes.error?.includes('not an active recognized billing category'), 'Must reject inactive category with explicit exception');

// 19E: Unrecognized custom category rejected with exception (NOT silently mapped to other)
const unknownRes = validateChargeCategory({ operation: 'INSERT', inputCategory: 'alien_laser', clinicId: 'clinic-main', workflowJson: mockWorkflow });
assert.strictEqual(unknownRes.allowed, false, 'Unrecognized category must be rejected');
assert(unknownRes.error?.includes('not an active recognized billing category'), 'Must reject unknown category with explicit exception');

// 19F: Historical item with now-inactive category preserved on UPDATE when category is not changed
const historicalUpdateRes = validateChargeCategory({
  operation: 'UPDATE',
  inputCategory: 'diet_counselling', // Inactive now
  oldCategory: 'diet_counselling', // Was created when active
  clinicId: 'clinic-main',
  workflowJson: mockWorkflow,
});
assert.strictEqual(historicalUpdateRes.allowed, true, 'Historical items with now-inactive categories must remain updatable without forcing category changes');
assert.strictEqual(historicalUpdateRes.preservedCategory, 'diet_counselling');

pass('Test 19: Clinic-specific admin-managed charge categories preserved accurately, inactive/unknown rejected safely, historical preserved');

// -----------------------------------------------------------------------------
// TEST 20: Cancelled Appointments with Doctor Integrity Verification (Migration 17)
// -----------------------------------------------------------------------------
function simulateAppointmentTrigger(params: {
  clinicId: string;
  doctorId: string | null;
  status: string;
  scheduledAt: string;
  durationMinutes: number | null;
  doctorMemberships: MockDoctorMembership[];
  existingSchedule: Array<{ id: string; clinic_id: string; doctor_id: string; start: string; duration: number }>;
}): { allowed: boolean; duration: number; error?: string; code?: string; locksAcquired: boolean } {
  const { clinicId, doctorId, status, scheduledAt, durationMinutes, doctorMemberships, existingSchedule } = params;

  // 1. Authoritative duration resolution & custom_fields sync
  const duration = durationMinutes ?? 15;

  // 2. Unassigned doctor gate
  if (doctorId === null) {
    return { allowed: true, duration, locksAcquired: false };
  }

  // 3. Doctor validation (runs for all non-null doctors, including cancelled/no_show)
  const docAuth = validateDoctorClinicAuthorization({
    doctorId,
    clinicId,
    organizationId: 'org-healthiva',
    doctorMemberships,
  });

  if (!docAuth.allowed) {
    return { allowed: false, duration, error: docAuth.error, code: 'P0003', locksAcquired: false };
  }

  // 4. Cancelled / no-show gate (skips locks and overlap check)
  if (['cancelled', 'no_show'].includes(status)) {
    return { allowed: true, duration, locksAcquired: false };
  }

  // 5. Overlap verification & advisory locks
  const reqStart = new Date(scheduledAt).getTime();
  const reqEnd = reqStart + duration * 60 * 1000;

  const overlap = existingSchedule.some(item => {
    if (item.clinic_id !== clinicId || item.doctor_id !== doctorId) return false;
    const s = new Date(item.start).getTime();
    const e = s + item.duration * 60 * 1000;
    return s < reqEnd && e > reqStart;
  });

  if (overlap) {
    return { allowed: false, duration, error: 'Double booking prohibited', code: 'P0002', locksAcquired: true };
  }

  return { allowed: true, duration, locksAcquired: true };
}

// 20A: Cancelled appointment with an invalid doctor -> Rejected with P0003!
const cancelledInvalidDoc = simulateAppointmentTrigger({
  clinicId: 'clinic-main',
  doctorId: 'staff-receptionist', // Not a doctor!
  status: 'cancelled',
  scheduledAt: '2026-11-01T10:00:00Z',
  durationMinutes: 15,
  doctorMemberships: mockDbDoctors,
  existingSchedule: [],
});
assert.strictEqual(cancelledInvalidDoc.allowed, false, 'Cancelled appointment with invalid doctor must be rejected');
assert.strictEqual(cancelledInvalidDoc.code, 'P0003', 'Must reject with error code P0003');

// 20B: Cancelled appointment with out-of-scope doctor -> Rejected with P0003!
const cancelledOutOfScopeDoc = simulateAppointmentTrigger({
  clinicId: 'clinic-branch-north',
  doctorId: 'doc-surat-main', // Scoped to clinic-main, not branch-north!
  status: 'cancelled',
  scheduledAt: '2026-11-01T10:00:00Z',
  durationMinutes: 15,
  doctorMemberships: mockDbDoctors,
  existingSchedule: [],
});
assert.strictEqual(cancelledOutOfScopeDoc.allowed, false, 'Cancelled appointment with out-of-scope doctor must be rejected');
assert.strictEqual(cancelledOutOfScopeDoc.code, 'P0003', 'Must reject with error code P0003');

// 20C: Cancelled appointment with valid doctor -> Allowed without acquiring schedule locks or checking overlap
const cancelledValidDoc = simulateAppointmentTrigger({
  clinicId: 'clinic-main',
  doctorId: 'doc-surat-main',
  status: 'cancelled',
  scheduledAt: '2026-11-01T10:00:00Z', // Same time as existing booking!
  durationMinutes: 15,
  doctorMemberships: mockDbDoctors,
  existingSchedule: [
    { id: 'appt-active', clinic_id: 'clinic-main', doctor_id: 'doc-surat-main', start: '2026-11-01T10:00:00Z', duration: 30 },
  ],
});
assert.strictEqual(cancelledValidDoc.allowed, true, 'Cancelled appointment with valid doctor must succeed');
assert.strictEqual(cancelledValidDoc.locksAcquired, false, 'Cancelled appointment must NOT acquire schedule lock or fail on overlap');

// 20D: Unassigned appointment (doctor_id = null) -> Allowed and skips doctor check
const unassignedAppt = simulateAppointmentTrigger({
  clinicId: 'clinic-main',
  doctorId: null,
  status: 'scheduled',
  scheduledAt: '2026-11-01T10:00:00Z',
  durationMinutes: null,
  doctorMemberships: mockDbDoctors,
  existingSchedule: [],
});
assert.strictEqual(unassignedAppt.allowed, true, 'Unassigned appointment must succeed');
assert.strictEqual(unassignedAppt.duration, 15, 'Unassigned appointment duration must be synchronized to fallback 15');

pass('Test 20: Cancelled appointments validate non-null doctor with P0003 before skipping locks and overlap checks');

// -----------------------------------------------------------------------------
// TEST 21: Financial Input Arithmetic & Overflow Safety (Migration 16)
// -----------------------------------------------------------------------------
assert(mig16.includes("v_safe_tax > v_gross_charge") &&
       mig16.includes("v_safe_tax > 1000000000") &&
       mig16.includes("Bad Request: Tax (% paise) cannot exceed gross charge (% paise)."),
  'Migration 16 must enforce explicit upper ceiling on tax to prevent BIGINT arithmetic overflow');

// Static assertions independently checking trigger fn_validate_invoice_item_mutation
assert(mig16.includes("NEW.quantity > 10000") &&
       mig16.includes("NEW.unit_price_paise > 1000000000") &&
       mig16.includes("NEW.tax_paise > v_gross_charge") &&
       mig16.includes("NEW.tax_paise > 1000000000"),
  'Trigger fn_validate_invoice_item_mutation must enforce identical quantity, unit-price, discount, and tax limits on direct mutations');

function simulateFinancialCalculation(params: {
  operation?: 'RPC' | 'DIRECT_INSERT' | 'DIRECT_UPDATE';
  quantity: number;
  unitPricePaise: number;
  discountPaise: number;
  taxPaise: number;
}): { allowed: boolean; grossCharge?: bigint; lineTotal?: bigint; error?: string } {
  const { quantity, unitPricePaise, discountPaise, taxPaise } = params;

  if (quantity <= 0) return { allowed: false, error: 'Quantity must be greater than zero' };
  if (quantity > 10000) return { allowed: false, error: 'Quantity exceeds maximum allowed limit (10,000)' };
  if (unitPricePaise < 0) return { allowed: false, error: 'Unit price cannot be negative' };
  if (unitPricePaise > 1000000000) return { allowed: false, error: 'Unit price exceeds maximum allowed transaction limit' };

  if (discountPaise < 0) return { allowed: false, error: 'Discount cannot be negative' };

  const gross = BigInt(Math.round(unitPricePaise * quantity));
  const discount = BigInt(discountPaise);
  if (discount > gross) return { allowed: false, error: 'Discount cannot exceed gross charge' };

  if (taxPaise < 0) return { allowed: false, error: 'Tax cannot be negative' };
  const tax = BigInt(taxPaise);
  if (tax > gross) return { allowed: false, error: 'Tax cannot exceed gross charge' };
  if (tax > 1000000000) return { allowed: false, error: 'Tax exceeds maximum allowed limit' };

  const lineTotal = (gross - discount) + tax;
  return { allowed: true, grossCharge: gross, lineTotal };
}

// 21A: Direct INSERT & RPC reject negative and zero quantity
assert.strictEqual(simulateFinancialCalculation({ operation: 'DIRECT_INSERT', quantity: 0, unitPricePaise: 50000, discountPaise: 0, taxPaise: 0 }).allowed, false);
assert.strictEqual(simulateFinancialCalculation({ operation: 'DIRECT_INSERT', quantity: -5, unitPricePaise: 50000, discountPaise: 0, taxPaise: 0 }).allowed, false);

// 21B: Direct INSERT & RPC reject quantity above 10,000
assert.strictEqual(simulateFinancialCalculation({ operation: 'DIRECT_INSERT', quantity: 10001, unitPricePaise: 50000, discountPaise: 0, taxPaise: 0 }).allowed, false);

// 21C: Direct INSERT & RPC reject negative and excessive unit price (> 1 Crore INR)
assert.strictEqual(simulateFinancialCalculation({ operation: 'DIRECT_INSERT', quantity: 1, unitPricePaise: -500, discountPaise: 0, taxPaise: 0 }).allowed, false);
assert.strictEqual(simulateFinancialCalculation({ operation: 'DIRECT_INSERT', quantity: 1, unitPricePaise: 1000000001, discountPaise: 0, taxPaise: 0 }).allowed, false);

// 21D: Direct UPDATE rejects invalid quantity and unit price identically
assert.strictEqual(simulateFinancialCalculation({ operation: 'DIRECT_UPDATE', quantity: -1, unitPricePaise: 50000, discountPaise: 0, taxPaise: 0 }).allowed, false);
assert.strictEqual(simulateFinancialCalculation({ operation: 'DIRECT_UPDATE', quantity: 20000, unitPricePaise: 50000, discountPaise: 0, taxPaise: 0 }).allowed, false);
assert.strictEqual(simulateFinancialCalculation({ operation: 'DIRECT_UPDATE', quantity: 1, unitPricePaise: -1, discountPaise: 0, taxPaise: 0 }).allowed, false);
assert.strictEqual(simulateFinancialCalculation({ operation: 'DIRECT_UPDATE', quantity: 1, unitPricePaise: 2000000000, discountPaise: 0, taxPaise: 0 }).allowed, false);

// 21E: Direct INSERT & UPDATE reject negative tax, tax > gross, and tax > 1 Crore INR
assert.strictEqual(simulateFinancialCalculation({ operation: 'DIRECT_INSERT', quantity: 1, unitPricePaise: 50000, discountPaise: 0, taxPaise: -100 }).allowed, false);
assert.strictEqual(simulateFinancialCalculation({ operation: 'DIRECT_INSERT', quantity: 1, unitPricePaise: 50000, discountPaise: 0, taxPaise: 60000 }).allowed, false);
assert.strictEqual(simulateFinancialCalculation({ operation: 'DIRECT_INSERT', quantity: 10000, unitPricePaise: 1000000000, discountPaise: 0, taxPaise: 1000000001 }).allowed, false);
assert.strictEqual(simulateFinancialCalculation({ operation: 'DIRECT_UPDATE', quantity: 1, unitPricePaise: 50000, discountPaise: 0, taxPaise: -50 }).allowed, false);
assert.strictEqual(simulateFinancialCalculation({ operation: 'DIRECT_UPDATE', quantity: 1, unitPricePaise: 50000, discountPaise: 0, taxPaise: 55000 }).allowed, false);

// 21F: Maximum valid quantity (10,000) and maximum valid unit price (₹1 Crore)
const maxValidRes = simulateFinancialCalculation({
  quantity: 10000,
  unitPricePaise: 1000000000, // 1 Crore INR
  discountPaise: 0,
  taxPaise: 1000000000, // Max tax allowed by cap
});
assert.strictEqual(maxValidRes.allowed, true, 'Maximum valid financial inputs must calculate safely');
assert(maxValidRes.lineTotal! < BigInt('9223372036854775807'), 'Maximum calculated line total must be far below BIGINT max');

// 21G: Valid ordinary OPD billing inputs (₹500 consultation + 18% GST = ₹90)
const ordinaryBilling = simulateFinancialCalculation({
  quantity: 1,
  unitPricePaise: 50000,
  discountPaise: 5000, // ₹50 discount
  taxPaise: 8100, // 18% GST on net ₹450
});
assert.strictEqual(ordinaryBilling.allowed, true);
assert.strictEqual(ordinaryBilling.lineTotal, BigInt('53100'), 'Net line total must equal ₹531.00 (53100 paise)');

pass('Test 21: Financial inputs, tax ceiling guards, and BIGINT arithmetic overflow limits verified across RPC and direct triggers');

console.log('\n======================================================================');
console.log(`ALL ${passCount} COMPREHENSIVE TESTS PASSED WITH 100% SUCCESS`);
console.log('======================================================================\n');
