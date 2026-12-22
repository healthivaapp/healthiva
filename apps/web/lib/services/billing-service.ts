/**
 * Healthiva — Step 2.2 Billing & Receipts Phase 2: Billing Service Layer
 *
 * Implements the authoritative server-side billing operations:
 *   1. checkInWithUpfrontBilling()   — Atomic check-in + upfront consultation fee collection + token issuance via RPC
 *   2. addInvoiceCharges()           — Post-consultation additional services/procedures on existing open bills
 *   3. collectInvoicePayment()       — Balance payment collection with cash tender/change or manual UPI confirmation
 *   4. refundPayment()               — Partial/full refund with refund ceiling and append-only ledger audit
 *   5. voidInvoice()                 — Admin/owner bill cancellation with mandatory reason and unrefunded fund protection
 *   6. getInvoiceReceipt()           — Complete receipt data model for thermal (80mm) and standard A4/A5 printouts
 *   7. getInvoice()                  — Detailed invoice lookup with itemized charges and payment history
 *
 * Security & Architectural Invariants:
 *   - Enforces the 4-layer orthogonal access model (`evaluateOrthogonalAccess`) + write-lock check.
 *   - Uses integer paise (BIGINT in SQL, integer number in TS) for all monetary math (no floating point currency).
 *   - Integrates directly with canonical `fn_checkin_with_upfront_billing` transactional RPC.
 *   - Enforces fail-closed keyed payment resolution and immutable consultation fee metadata.
 *   - Respects append-only financial immutability (zero hard deletes; payments are 100% immutable).
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import { createHash, randomUUID } from 'node:crypto';
import type { PermissionCode } from '../permissions';
import type { ResolvedOrgEntitlements } from '../entitlements';
import { evaluateOrthogonalAccess } from '../server-auth';
import { resolveActiveFormSchema } from './form-service';
import { validateCustomFieldsPayload } from '../validation/custom-fields';
import { resolveEffectiveClinicSchedule, validateAppointmentWithinSchedule } from '../utils/scheduling';
import { DEFAULT_CLINIC_TIMEZONE, getClinicNow } from '../utils/timezone';

// ============================================================================
// 1. CONSTANTS & DOMAIN TYPES
// ============================================================================

export const BILLING_STATUSES = ['draft', 'open', 'closed', 'voided'] as const;
export type BillingStatus = (typeof BILLING_STATUSES)[number];

export const PAYMENT_STATUSES = [
  'unpaid',
  'partially_paid',
  'paid',
  'waived',
  'partially_refunded',
  'refunded',
] as const;
export type PaymentStatus = (typeof PAYMENT_STATUSES)[number];

export const PAYMENT_METHODS = [
  'cash',
  'upi',
  'card',
  'bank_transfer',
  'other',
] as const;
export type PaymentMethod = (typeof PAYMENT_METHODS)[number];

export const PAYMENT_TYPES = ['payment', 'refund'] as const;
export type PaymentType = (typeof PAYMENT_TYPES)[number];

export const INVOICE_ITEM_TYPES = [
  'consultation',
  'procedure',
  'service',
  'medicine',
  'investigation',
  'other',
] as const;
export type InvoiceItemType = (typeof INVOICE_ITEM_TYPES)[number];

export interface BillingActorContext {
  client: SupabaseClient;
  userId: string;
  organizationId: string;
  entitlements: ResolvedOrgEntitlements;
  userPermissions: PermissionCode[];
  isOwner?: boolean;
  isPrimaryOwner?: boolean;
  isAdministrator?: boolean;
  canPrescribe?: boolean;
  assignedBranchIds?: string[];
  timezone?: string;
  tokenStyle?: string;
}

export interface ServiceResult<T> {
  success: boolean;
  data?: T;
  error?: string;
  fieldErrors?: Record<string, string>;
  code?: string;
  status: number;
}

export interface InvoiceRecord {
  id: string;
  organization_id: string;
  clinic_id: string;
  patient_id: string;
  encounter_id: string | null;
  appointment_id: string | null;
  invoice_number: string;
  financial_year: string;
  invoice_seq: number;
  invoice_date: string;
  billing_status: BillingStatus;
  payment_status: PaymentStatus;
  subtotal_paise: number;
  discount_paise: number;
  tax_paise: number;
  total_paise: number;
  paid_paise: number;
  refunded_paise: number;
  net_paid_paise: number;
  balance_paise: number;
  is_fee_waived: boolean;
  waiver_reason: string | null;
  waived_by: string | null;
  waived_at: string | null;
  void_reason: string | null;
  voided_by: string | null;
  voided_at: string | null;
  idempotency_key: string | null;
  request_hash: string | null;
  metadata: Record<string, any>;
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

export interface InvoiceItemRecord {
  id: string;
  invoice_id: string;
  organization_id: string;
  clinic_id: string;
  item_type: InvoiceItemType | string;
  description: string;
  quantity: number;
  unit_price_paise: number;
  discount_paise: number;
  tax_paise: number;
  total_paise: number;
  is_waived: boolean;
  metadata: Record<string, any>;
  created_at: string;
  updated_at: string;
}

export interface PaymentRecord {
  id: string;
  invoice_id: string;
  organization_id: string;
  clinic_id: string;
  parent_payment_id: string | null;
  payment_type: PaymentType;
  payment_method: PaymentMethod | string;
  amount_paise: number;
  tendered_paise: number | null;
  change_paise: number | null;
  transaction_reference: string | null;
  upi_verified_by_staff: boolean;
  refund_reason: string | null;
  idempotency_key: string | null;
  request_hash: string | null;
  metadata: Record<string, any>;
  collected_by: string | null;
  created_at: string;
}

export interface CheckInWithBillingInput {
  clinic_id: string;
  patient_id: string;
  appointment_id?: string | null;
  visit_type?: 'walk_in' | 'appointment' | 'follow_up';
  doctor_id?: string | null;
  is_emergency?: boolean;
  is_fee_waived?: boolean;
  waiver_reason?: string | null;
  payment_method?: 'cash' | 'upi';
  tendered_paise?: number | null;
  transaction_reference?: string | null;
  upi_verified_by_staff?: boolean;
  idempotency_key?: string | null;
  custom_fields?: Record<string, any>;
  form_version_id?: string | null;
}

export interface CheckInWithBillingResult {
  encounter_id: string;
  token_number: string;
  token_seq: number;
  invoice_id: string;
  invoice_number: string;
  payment_id: string | null;
  fee_paise: number;
  is_fee_waived: boolean;
  change_paise: number;
  idempotent_replay: boolean;
  is_emergency?: boolean;
  form_version_id?: string | null;
}

export interface AddInvoiceChargesInput {
  invoice_id: string;
  clinic_id: string;
  item_type?: InvoiceItemType;
  description: string;
  quantity?: number;
  unit_price_paise: number;
  discount_paise?: number;
  tax_paise?: number;
  idempotency_key?: string;
  metadata?: Record<string, any>;
}

export interface CollectPaymentInput {
  invoice_id: string;
  clinic_id: string;
  amount_paise: number;
  payment_method: 'cash' | 'upi' | 'card' | 'bank_transfer' | 'other';
  tendered_paise?: number | null;
  transaction_reference?: string | null;
  upi_verified_by_staff?: boolean;
  idempotency_key?: string;
}

export interface RefundPaymentInput {
  invoice_id: string;
  clinic_id: string;
  parent_payment_id: string;
  amount_paise: number;
  refund_reason: string;
  idempotency_key?: string;
}

export interface VoidInvoiceInput {
  invoice_id: string;
  clinic_id: string;
  void_reason: string;
}

export type ReceiptFormat = 'thermal_80mm' | 'standard_a4' | 'chart_label';

export interface ReceiptData {
  receipt_title: string;
  receipt_type: ReceiptFormat;
  generated_at: string;
  clinic: {
    id: string;
    name: string;
    address: string | null;
    phone: string | null;
    email: string | null;
    gstin: string | null;
    upi_vpa: string | null;
    logo_url: string | null;
  };
  patient: {
    id: string;
    patient_code: string;
    full_name: string;
    mobile: string | null;
    gender: string | null;
    date_of_birth: string | null;
    address: string | null;
    custom_fields?: Record<string, any> | null;
  };
  doctor: {
    id: string | null;
    full_name: string | null;
    doctor_reg_no: string | null;
  };
  encounter: {
    id: string | null;
    token_number: string | null;
    token_seq: number | null;
    service_date: string;
    visit_type: string;
    is_emergency?: boolean;
    checked_in_at: string | null;
  };
  invoice: {
    id: string;
    invoice_number: string;
    financial_year: string;
    invoice_date: string;
    billing_status: BillingStatus;
    payment_status: PaymentStatus;
    subtotal_paise: number;
    discount_paise: number;
    tax_paise: number;
    total_paise: number;
    paid_paise: number;
    refunded_paise: number;
    net_paid_paise: number;
    balance_paise: number;
    is_fee_waived: boolean;
    waiver_reason: string | null;
    void_reason: string | null;
  };
  items: Array<{
    id: string;
    item_type: string;
    description: string;
    quantity: number;
    unit_price_paise: number;
    discount_paise: number;
    tax_paise: number;
    total_paise: number;
    is_waived: boolean;
  }>;
  payments: Array<{
    id: string;
    payment_type: PaymentType;
    payment_method: string;
    amount_paise: number;
    tendered_paise: number | null;
    change_paise: number | null;
    transaction_reference: string | null;
    upi_verified_by_staff: boolean;
    refund_reason: string | null;
    created_at: string;
  }>;
}

// ============================================================================
// 2. INTERNAL AUTHORIZATION & CANONICAL HASHING HELPERS
// ============================================================================

/**
 * Validates caller membership, subscription write-lock, billing module toggle,
 * canonical permissions, and clinic branch access.
 */
async function verifyBillingAccess(params: {
  ctx: BillingActorContext;
  requiredPermission: PermissionCode | PermissionCode[];
  requireAllPermissions?: boolean;
  targetClinicId?: string | null;
  isMutation: boolean;
  requireAdminOrOwner?: boolean;
}): Promise<{ allowed: true } | { allowed: false; status: number; code: string; error: string }> {
  const {
    ctx,
    requiredPermission,
    requireAllPermissions = false,
    targetClinicId,
    isMutation,
    requireAdminOrOwner,
  } = params;

  if (!ctx?.userId || !ctx?.organizationId) {
    return {
      allowed: false,
      status: 401,
      code: 'UNAUTHORIZED',
      error: 'Unauthorized: Missing authenticated user or organization context.',
    };
  }

  if (isMutation && ctx.entitlements?.isWriteLocked) {
    return {
      allowed: false,
      status: 402,
      code: 'SUBSCRIPTION_WRITE_LOCKED',
      error:
        'Your clinic subscription is expired or write-locked. Existing records remain available in Read-Only Clinical Continuity Mode.',
    };
  }

  if (requireAdminOrOwner && !ctx.isPrimaryOwner && !ctx.isOwner && !ctx.isAdministrator) {
    return {
      allowed: false,
      status: 403,
      code: 'FORBIDDEN_ADMIN_REQUIRED',
      error: 'Forbidden: High-risk invoice operation requires Primary Owner or Administrator authority.',
    };
  }

  let targetClinicBelongsToOrg = true;
  let targetClinicIsActive = true;

  if (targetClinicId) {
    const { data: clinicRow, error: clinicErr } = await ctx.client
      .from('clinics')
      .select('id, organization_id, is_active')
      .eq('id', targetClinicId)
      .eq('organization_id', ctx.organizationId)
      .maybeSingle();

    if (clinicErr || !clinicRow) {
      targetClinicBelongsToOrg = false;
    } else if (isMutation && !clinicRow.is_active) {
      targetClinicIsActive = false;
    }
  }

  const access = evaluateOrthogonalAccess({
    entitlements: ctx.entitlements,
    userPermissions: ctx.userPermissions,
    isOwner: ctx.isOwner,
    isPrimaryOwner: ctx.isPrimaryOwner,
    canPrescribe: ctx.canPrescribe,
    assignedBranchIds: ctx.assignedBranchIds,
    requiredModule: 'billing',
    requiredPermission,
    requireAllPermissions,
    targetClinicId,
    targetClinicBelongsToOrg,
    targetClinicIsActive,
  });

  if (!access.allowed) {
    return {
      allowed: false,
      status: access.status,
      code: access.code,
      error: access.error || 'Access denied for billing operation.',
    };
  }

  return { allowed: true };
}

/**
 * Computes a deterministic SHA-256 hash of check-in parameters to enforce
 * IS DISTINCT FROM idempotency validation across client retries.
 */
export function computeCheckInRequestHash(params: {
  clinicId: string;
  patientId: string;
  appointmentId?: string | null;
  visitType?: string;
  doctorId?: string | null;
  isEmergency?: boolean;
  isFeeWaived?: boolean;
  waiverReason?: string | null;
  paymentMethod?: string;
  tenderedPaise?: number | null;
  transactionReference?: string | null;
  upiVerifiedByStaff?: boolean;
}): string {
  const normalized = {
    clinicId: params.clinicId,
    patientId: params.patientId,
    appointmentId: params.appointmentId || null,
    visitType: params.visitType || 'walk_in',
    doctorId: params.doctorId || null,
    isEmergency: Boolean(params.isEmergency),
    isFeeWaived: Boolean(params.isFeeWaived),
    waiverReason: params.waiverReason ? params.waiverReason.trim() : null,
    paymentMethod: params.paymentMethod || 'cash',
    tenderedPaise: params.tenderedPaise !== undefined && params.tenderedPaise !== null ? Number(params.tenderedPaise) : null,
    transactionReference: params.transactionReference ? params.transactionReference.trim() : null,
    upiVerifiedByStaff: Boolean(params.upiVerifiedByStaff),
  };
  return createHash('sha256').update(JSON.stringify(normalized)).digest('hex');
}

/**
 * Computes cash change safely in integer paise.
 */
export function calculateCashChange(tenderedPaise: number, payablePaise: number): number {
  if (tenderedPaise < payablePaise) {
    throw new Error(`Cash tendered (${tenderedPaise} paise) cannot be less than payable amount (${payablePaise} paise).`);
  }
  return Math.max(0, Math.round(tenderedPaise - payablePaise));
}

/**
 * Formats integer paise into standard Indian Rupee string (`₹300.00`, `₹1,000.00`).
 */
export function formatPaiseToRupees(paise: number): string {
  const safePaise = Math.round(paise || 0);
  const rupees = (safePaise / 100).toLocaleString('en-IN', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  return `₹${rupees}`;
}

/**
 * Computes the Indian Financial Year string (e.g. `'26-27'`) for a given date.
 */
export function calculateFinancialYear(dateInput: Date | string = new Date()): string {
  const d = typeof dateInput === 'string' ? new Date(dateInput) : dateInput;
  const year = d.getUTCFullYear();
  const month = d.getUTCMonth() + 1; // 1 - 12
  if (month >= 4) {
    const startYY = String(year % 100).padStart(2, '0');
    const endYY = String((year + 1) % 100).padStart(2, '0');
    return `${startYY}-${endYY}`;
  } else {
    const startYY = String((year - 1) % 100).padStart(2, '0');
    const endYY = String(year % 100).padStart(2, '0');
    return `${startYY}-${endYY}`;
  }
}

// ============================================================================
// 3. CORE BILLING OPERATIONS
// ============================================================================

/**
 * 1. Check-In Patient with Upfront Billing & Token Issuance (`checkInWithUpfrontBilling`)
 *
 * Executes the complete upfront payment collection and token issuance in one atomic transaction:
 *   - Verifies caller permissions (`billing.collect` AND `queue.manage`) and branch scope.
 *   - Fetches clinic fees from `organization_settings.workflow_json` (`consultation_fee` / `followup_fee`).
 *   - Validates cash tendered amount or manual UPI staff verification.
 *   - Enforces mandatory reason for audited fee waivers.
 *   - Calculates deterministic `request_hash` and calls transactional RPC `fn_checkin_with_upfront_billing`.
 *   - Supports safe idempotent replay: client retries return original token, encounter, and payment records.
 */
export async function checkInWithUpfrontBilling(params: {
  ctx: BillingActorContext;
  input: CheckInWithBillingInput;
}): Promise<ServiceResult<CheckInWithBillingResult>> {
  const { ctx, input } = params;

  if (!input?.clinic_id || !input?.patient_id) {
    return {
      success: false,
      error: 'clinic_id and patient_id are required for check-in with billing.',
      status: 400,
    };
  }

  // 1. Authorization: Requires billing.collect AND queue.manage
  const guard = await verifyBillingAccess({
    ctx,
    requiredPermission: ['billing.collect', 'queue.manage'],
    requireAllPermissions: true,
    targetClinicId: input.clinic_id,
    isMutation: true,
  });

  if (!guard.allowed) {
    return {
      success: false,
      error: guard.error,
      code: guard.code,
      status: guard.status,
    };
  }

  // Also verify reception module is enabled
  if (!ctx.entitlements.effectiveModules?.reception) {
    return {
      success: false,
      error: 'Forbidden: Reception module is disabled for this clinic.',
      code: 'MODULE_DISABLED',
      status: 403,
    };
  }

  const visitType = input.visit_type || (input.appointment_id ? 'appointment' : 'walk_in');
  if (!['walk_in', 'appointment', 'follow_up'].includes(visitType)) {
    return {
      success: false,
      error: `Invalid visit_type "${visitType}". Allowed values are walk_in, appointment, follow_up.`,
      code: 'INVALID_VISIT_TYPE',
      status: 400,
    };
  }

  // 2. Fetch clinic fee configuration from organization_settings
  const { data: settingsRow, error: settingsErr } = await ctx.client
    .from('organization_settings')
    .select('workflow_json, modules_json')
    .eq('organization_id', ctx.organizationId)
    .maybeSingle();

  if (settingsErr || !settingsRow) {
    return {
      success: false,
      error: 'Organization settings could not be loaded.',
      code: 'SETTINGS_NOT_FOUND',
      status: 500,
    };
  }

  const workflow = (settingsRow.workflow_json as Record<string, any>) || {};
  const isEmergency = Boolean(input.is_emergency);
  const emergencyFeePaise = Number(workflow.emergency_fee ?? 50000);
  const consultationFeePaise = Number(workflow.consultation_fee ?? 30000);
  const followupFeePaise = Number(workflow.followup_fee ?? 15000);

  const feePaise = isEmergency
    ? emergencyFeePaise
    : visitType === 'follow_up'
    ? followupFeePaise
    : consultationFeePaise;

  // 3. Validate payment or fee waiver inputs
  const isFeeWaived = Boolean(input.is_fee_waived);
  let effectivePaymentMethod = input.payment_method || 'cash';
  let effectiveTenderedPaise: number | null = null;
  let upiVerifiedByStaff = Boolean(input.upi_verified_by_staff);

  if (isFeeWaived) {
    const waiverReason = input.waiver_reason?.trim();
    if (!waiverReason) {
      return {
        success: false,
        error: 'Bad Request: Waiver reason is mandatory when consultation fee is waived.',
        fieldErrors: { waiver_reason: 'Waiver reason is required' },
        code: 'WAIVER_REASON_REQUIRED',
        status: 400,
      };
    }
  } else {
    if (!['cash', 'upi'].includes(effectivePaymentMethod)) {
      return {
        success: false,
        error: `Bad Request: Unsupported payment method "${effectivePaymentMethod}". Upfront check-in supports cash and upi.`,
        code: 'INVALID_PAYMENT_METHOD',
        status: 400,
      };
    }

    if (effectivePaymentMethod === 'cash') {
      effectiveTenderedPaise =
        input.tendered_paise !== undefined && input.tendered_paise !== null
          ? Number(input.tendered_paise)
          : feePaise;

      if (isNaN(effectiveTenderedPaise) || effectiveTenderedPaise < feePaise) {
        return {
          success: false,
          error: `Bad Request: Cash tendered (${effectiveTenderedPaise} paise) cannot be less than payable amount (${feePaise} paise).`,
          fieldErrors: { tendered_paise: 'Tendered amount is less than fee' },
          code: 'INSUFFICIENT_TENDER',
          status: 400,
        };
      }
    } else if (effectivePaymentMethod === 'upi') {
      if (!upiVerifiedByStaff) {
        return {
          success: false,
          error: 'Bad Request: Receptionist manual UPI payment verification is required before issuing token.',
          fieldErrors: { upi_verified_by_staff: 'Manual confirmation required' },
          code: 'UPI_VERIFICATION_REQUIRED',
          status: 400,
        };
      }
      effectiveTenderedPaise = null;
    }
  }

  // 4. Concurrency Idempotency & Hashing
  const idempotencyKey = input.idempotency_key?.trim() || randomUUID();
  const requestHash = computeCheckInRequestHash({
    clinicId: input.clinic_id,
    patientId: input.patient_id,
    appointmentId: input.appointment_id,
    visitType,
    doctorId: input.doctor_id,
    isEmergency,
    isFeeWaived,
    waiverReason: input.waiver_reason,
    paymentMethod: isFeeWaived ? undefined : effectivePaymentMethod,
    tenderedPaise: effectiveTenderedPaise,
    transactionReference: input.transaction_reference,
    upiVerifiedByStaff,
  });

  // 4b. Resolve active published 'encounter' custom field schema and validate
  let sanitizedCustomFields: Record<string, any> = {};
  let resolvedFormVersionId: string | null = null;
  try {
    const activeEncounterForm = await resolveActiveFormSchema({
      client: ctx.client,
      organizationId: ctx.organizationId,
      entityType: 'encounter',
      clinicId: input.clinic_id,
    });
    resolvedFormVersionId = activeEncounterForm.formVersionId;

    // Verify client-supplied form_version_id against the resolved active encounter form version for this branch
    if (input.form_version_id) {
      if (!activeEncounterForm.formVersionId) {
        return {
          success: false,
          error: 'Bad Request: No active published encounter form exists for this clinic.',
          code: 'NO_ACTIVE_FORM_VERSION',
          status: 400,
        };
      }
      if (input.form_version_id !== activeEncounterForm.formVersionId) {
        return {
          success: false,
          error: 'Bad Request: Provided form_version_id does not match the active published encounter form for this clinic.',
          code: 'INVALID_FORM_VERSION',
          status: 400,
        };
      }
    }

    if (activeEncounterForm.schema.length > 0 || (input.custom_fields && Object.keys(input.custom_fields).length > 0)) {
      const validation = validateCustomFieldsPayload({
        payload: input.custom_fields || {},
        fieldDefinitions: activeEncounterForm.schema as any,
      });
      if (!validation.success) {
        return {
          success: false,
          error: 'Encounter custom field validation failed.',
          fieldErrors: validation.errors,
          code: 'CUSTOM_FIELD_VALIDATION_FAILED',
          status: 400,
        };
      }
      sanitizedCustomFields = validation.sanitizedPayload;
    }
  } catch {
    sanitizedCustomFields = input.custom_fields || {};
  }

  // 4c. Enforce active patient status for new walk-ins (prevent accidental reactivation via trigger)
  if (!input.appointment_id) {
    const { data: patientRow } = await ctx.client
      .from('patients')
      .select('id, status')
      .eq('id', input.patient_id)
      .eq('organization_id', ctx.organizationId)
      .maybeSingle();

    if (!patientRow) {
      return {
        success: false,
        error: 'Patient not found in your clinic organization.',
        code: 'PATIENT_NOT_FOUND',
        status: 404,
      };
    }

    if (patientRow.status !== 'active') {
      return {
        success: false,
        error: `Cannot create a new walk-in for an ${patientRow.status} patient. Please restore the patient to active status first.`,
        code: 'PATIENT_NOT_ACTIVE',
        status: 409,
      };
    }

    // 4d. Enforce current effective clinic-local schedule for new walk-ins (no emergency bypass)
    const workflowObj = (settingsRow.workflow_json as Record<string, any>) || {};
    const orgSchedule = workflowObj.scheduling ?? workflowObj;
    const branchSchedules = (workflowObj.branch_schedules as Record<string, any>) || {};
    const effectiveSchedule = resolveEffectiveClinicSchedule(
      orgSchedule,
      branchSchedules[input.clinic_id],
      input.clinic_id
    );
    const clinicTz = ctx.timezone || DEFAULT_CLINIC_TIMEZONE;
    const clinicNow = getClinicNow(clinicTz);
    const walkInScheduleCheck = validateAppointmentWithinSchedule({
      schedule: effectiveSchedule,
      dateStr: clinicNow.date,
      timeStr: clinicNow.time,
      durationMinutes: 1,
      timezone: clinicTz,
    });
    if (!walkInScheduleCheck.valid) {
      return {
        success: false,
        error:
          walkInScheduleCheck.error ||
          'Walk-in check-in is not allowed outside configured clinic operating hours.',
        code: 'SCHEDULE_CLOSED_OR_OUTSIDE_HOURS',
        status: 400,
      };
    }
  }

  // 5. Invoke Canonical Transactional RPC
  const { data: rpcResult, error: rpcError } = await ctx.client.rpc(
    'fn_checkin_with_upfront_billing',
    {
      p_clinic_id: input.clinic_id,
      p_patient_id: input.patient_id,
      p_appointment_id: input.appointment_id || null,
      p_visit_type: visitType,
      p_doctor_id: input.doctor_id || null,
      p_is_fee_waived: isFeeWaived,
      p_waiver_reason: isFeeWaived ? input.waiver_reason?.trim() : null,
      p_payment_method: effectivePaymentMethod,
      p_tendered_paise: effectiveTenderedPaise,
      p_transaction_reference: input.transaction_reference?.trim() || null,
      p_upi_verified_by_staff: upiVerifiedByStaff,
      p_idempotency_key: idempotencyKey,
      p_request_hash: requestHash,
      p_custom_fields: sanitizedCustomFields,
      p_form_version_id: resolvedFormVersionId || input.form_version_id || null,
      p_is_emergency: isEmergency,
    }
  );

  if (rpcError) {
    const errorMsg = rpcError.message || 'Check-in transaction failed.';
    let statusCode = 400;
    let errorCode = 'CHECKIN_FAILED';

    if (errorMsg.includes('Unauthorized')) {
      statusCode = 401;
      errorCode = 'UNAUTHORIZED';
    } else if (errorMsg.includes('Forbidden') || rpcError.code === 'P0003') {
      statusCode = 403;
      errorCode = 'FORBIDDEN';
    } else if (errorMsg.includes('Payment Required')) {
      statusCode = 402;
      errorCode = 'SUBSCRIPTION_LOCKED';
    } else if (errorMsg.includes('Conflict') || errorMsg.includes('uq_invoices_idempotency')) {
      statusCode = 409;
      errorCode = errorMsg.includes('Cannot create a new walk-in')
        ? 'PATIENT_NOT_ACTIVE'
        : 'IDEMPOTENCY_CONFLICT';
    } else if (errorMsg.includes('Data Integrity Violation') || rpcError.code === 'P0004') {
      statusCode = 500;
      errorCode = 'DATA_INTEGRITY_VIOLATION';
    }

    return {
      success: false,
      error: errorMsg,
      code: errorCode,
      status: statusCode,
    };
  }

  const rawResult = Array.isArray(rpcResult) ? rpcResult[0] : rpcResult;
  const result = rawResult as CheckInWithBillingResult;

  return {
    success: true,
    data: result,
    status: result.idempotent_replay ? 200 : 201,
  };
}

/**
 * 2. Add Charges / Additional Services to an Invoice (`addInvoiceCharges`)
 *
 * Appends procedures, tests, or medicines to an active consultation bill:
 *   - Verifies invoice exists, belongs to caller's org/clinic, and is open.
 *   - Enforces discount ceiling (`discount_paise <= unit_price_paise * quantity`).
 *   - Inserts into `public.invoice_items`.
 *   - DB recalculation trigger automatically updates invoice `subtotal_paise`, `total_paise`, `balance_paise`.
 */
export async function addInvoiceCharges(params: {
  ctx: BillingActorContext;
  input: AddInvoiceChargesInput;
}): Promise<ServiceResult<{ invoice: InvoiceRecord; item: InvoiceItemRecord }>> {
  const { ctx, input } = params;

  if (!input?.invoice_id || !input?.clinic_id) {
    return {
      success: false,
      error: 'invoice_id and clinic_id are required.',
      status: 400,
    };
  }

  const desc = input.description?.trim();
  if (!desc) {
    return {
      success: false,
      error: 'Item description is required.',
      fieldErrors: { description: 'Description is mandatory' },
      status: 400,
    };
  }

  const qty = Number(input.quantity ?? 1);
  if (isNaN(qty) || qty <= 0) {
    return {
      success: false,
      error: 'Quantity must be greater than zero.',
      fieldErrors: { quantity: 'Must be > 0' },
      status: 400,
    };
  }

  const unitPrice = Number(input.unit_price_paise ?? 0);
  if (isNaN(unitPrice) || unitPrice < 0) {
    return {
      success: false,
      error: 'Unit price cannot be negative.',
      fieldErrors: { unit_price_paise: 'Cannot be negative' },
      status: 400,
    };
  }

  const discount = Number(input.discount_paise ?? 0);
  const gross = Math.round(unitPrice * qty);
  if (discount < 0 || discount > gross) {
    return {
      success: false,
      error: `Discount (${discount} paise) cannot exceed gross charge (${gross} paise).`,
      fieldErrors: { discount_paise: 'Exceeds gross amount' },
      status: 400,
    };
  }

  const tax = Number(input.tax_paise ?? 0);
  const total = Math.max(0, gross - discount + tax);

  // 1. Authorization
  const guard = await verifyBillingAccess({
    ctx,
    requiredPermission: 'billing.collect',
    targetClinicId: input.clinic_id,
    isMutation: true,
  });

  if (!guard.allowed) {
    return {
      success: false,
      error: guard.error,
      code: guard.code,
      status: guard.status,
    };
  }

  // 2. Fetch invoice and ensure open status
  const { data: invoice, error: invErr } = await ctx.client
    .from('invoices')
    .select('*')
    .eq('id', input.invoice_id)
    .eq('organization_id', ctx.organizationId)
    .eq('clinic_id', input.clinic_id)
    .maybeSingle();

  if (invErr || !invoice) {
    return {
      success: false,
      error: 'Invoice not found in your clinic branch.',
      code: 'INVOICE_NOT_FOUND',
      status: 404,
    };
  }

  if (invoice.billing_status !== 'open') {
    return {
      success: false,
      error: `Cannot add charges to an invoice with status "${invoice.billing_status}".`,
      code: 'INVOICE_NOT_OPEN',
      status: 400,
    };
  }

  // 3. Invoke Canonical Transactional RPC fn_add_invoice_charges
  const itemType = input.item_type || 'procedure';
  const { data: rpcData, error: rpcErr } = await ctx.client.rpc('fn_add_invoice_charges', {
    p_clinic_id: input.clinic_id,
    p_invoice_id: input.invoice_id,
    p_item_type: itemType,
    p_description: desc,
    p_quantity: qty,
    p_unit_price_paise: unitPrice,
    p_discount_paise: discount,
    p_tax_paise: tax,
    p_metadata: input.metadata || {},
    p_idempotency_key: (input as any).idempotency_key || null,
  });

  if (!rpcErr && rpcData) {
    const parsed = typeof rpcData === 'string' ? JSON.parse(rpcData) : rpcData;
    return {
      success: true,
      data: {
        invoice: parsed.invoice as InvoiceRecord,
        item: parsed.item as InvoiceItemRecord,
      },
      status: 201,
    };
  }

  // If RPC is missing in DB (e.g. migration 16 pending manual run in Supabase SQL editor), fallback to direct insert
  if (rpcErr && (rpcErr.code === '42883' || rpcErr.message?.includes('does not exist'))) {
    const { data: newItem, error: itemErr } = await ctx.client
      .from('invoice_items')
      .insert({
        invoice_id: input.invoice_id,
        organization_id: ctx.organizationId,
        clinic_id: input.clinic_id,
        item_type: itemType,
        description: desc,
        quantity: qty,
        unit_price_paise: unitPrice,
        discount_paise: discount,
        tax_paise: tax,
        total_paise: total,
        is_waived: false,
        metadata: input.metadata || {},
      })
      .select('*')
      .single();

    if (itemErr || !newItem) {
      const isMissingParent = itemErr?.message?.includes('Parent invoice does not exist');
      return {
        success: false,
        error: isMissingParent
          ? 'Failed to add charge: Database migration 16 required. Please execute supabase/migrations/16_billing_charges_rpc.sql in Supabase SQL Editor.'
          : itemErr?.message || 'Failed to add charge to invoice.',
        code: isMissingParent ? 'MIGRATION_16_REQUIRED' : 'ITEM_INSERTION_FAILED',
        status: 400,
      };
    }

    const { data: updatedInvoice } = await ctx.client
      .from('invoices')
      .select('*')
      .eq('id', input.invoice_id)
      .single();

    return {
      success: true,
      data: {
        invoice: updatedInvoice as InvoiceRecord,
        item: newItem as InvoiceItemRecord,
      },
      status: 201,
    };
  }

  return {
    success: false,
    error: rpcErr?.message || 'Failed to add charge to invoice.',
    code: 'RPC_FAILED',
    status: 400,
  };
}

/**
 * 3. Collect Payment on an Existing Invoice (`collectInvoicePayment`)
 *
 * Collects a partial or full balance payment on an open bill:
 *   - Checks that amount does not exceed remaining invoice balance.
 *   - Verifies cash tendered or receptionist manual UPI confirmation.
 *   - Generates unique idempotency key with deterministic request hash.
 *   - Database trigger locks invoice `FOR UPDATE` and prevents concurrent overcollection races.
 *   - Database recalculation trigger updates `paid_paise`, `balance_paise`, and `payment_status`.
 */
export async function collectInvoicePayment(params: {
  ctx: BillingActorContext;
  input: CollectPaymentInput;
}): Promise<ServiceResult<{ invoice: InvoiceRecord; payment: PaymentRecord }>> {
  const { ctx, input } = params;

  if (!input?.invoice_id || !input?.clinic_id) {
    return {
      success: false,
      error: 'invoice_id and clinic_id are required.',
      status: 400,
    };
  }

  const amount = Number(input.amount_paise ?? 0);
  if (isNaN(amount) || amount <= 0) {
    return {
      success: false,
      error: 'Payment amount must be greater than zero.',
      fieldErrors: { amount_paise: 'Must be > 0' },
      status: 400,
    };
  }

  const paymentMethod = input.payment_method || 'cash';
  if (!PAYMENT_METHODS.includes(paymentMethod as any)) {
    return {
      success: false,
      error: `Unsupported payment method "${paymentMethod}".`,
      code: 'INVALID_PAYMENT_METHOD',
      status: 400,
    };
  }

  // 1. Authorization
  const guard = await verifyBillingAccess({
    ctx,
    requiredPermission: 'billing.collect',
    targetClinicId: input.clinic_id,
    isMutation: true,
  });

  if (!guard.allowed) {
    return {
      success: false,
      error: guard.error,
      code: guard.code,
      status: guard.status,
    };
  }

  // 2. Fetch invoice and verify balance
  const { data: invoice, error: invErr } = await ctx.client
    .from('invoices')
    .select('*')
    .eq('id', input.invoice_id)
    .eq('organization_id', ctx.organizationId)
    .eq('clinic_id', input.clinic_id)
    .maybeSingle();

  if (invErr || !invoice) {
    return {
      success: false,
      error: 'Invoice not found in your clinic branch.',
      code: 'INVOICE_NOT_FOUND',
      status: 404,
    };
  }

  if (invoice.billing_status !== 'open') {
    return {
      success: false,
      error: `Cannot collect payment on an invoice with status "${invoice.billing_status}".`,
      code: 'INVOICE_NOT_OPEN',
      status: 400,
    };
  }

  if (amount > Number(invoice.balance_paise)) {
    return {
      success: false,
      error: `Payment amount (${amount} paise) exceeds remaining invoice balance (${invoice.balance_paise} paise).`,
      fieldErrors: { amount_paise: 'Exceeds balance payable' },
      code: 'OVERPAYMENT_REJECTED',
      status: 400,
    };
  }

  // 3. Validate tender / UPI
  let tenderedPaise: number | null = null;
  let changePaise: number | null = null;

  if (paymentMethod === 'cash') {
    tenderedPaise =
      input.tendered_paise !== undefined && input.tendered_paise !== null
        ? Number(input.tendered_paise)
        : amount;

    if (isNaN(tenderedPaise) || tenderedPaise < amount) {
      return {
        success: false,
        error: `Cash tendered (${tenderedPaise} paise) cannot be less than collected amount (${amount} paise).`,
        fieldErrors: { tendered_paise: 'Insufficient cash tendered' },
        code: 'INSUFFICIENT_TENDER',
        status: 400,
      };
    }
    changePaise = tenderedPaise - amount;
  } else if (paymentMethod === 'upi') {
    if (!input.upi_verified_by_staff) {
      return {
        success: false,
        error: 'Receptionist manual UPI payment verification is required.',
        fieldErrors: { upi_verified_by_staff: 'Manual verification required' },
        code: 'UPI_VERIFICATION_REQUIRED',
        status: 400,
      };
    }
  }

  const idempotencyKey = input.idempotency_key?.trim() || randomUUID();
  const requestHash = createHash('sha256')
    .update(
      JSON.stringify({
        invoiceId: input.invoice_id,
        amount,
        paymentMethod,
        tenderedPaise,
        transactionReference: input.transaction_reference?.trim() || null,
      })
    )
    .digest('hex');

  // Check if payment with this idempotency key already exists for the clinic
  const { data: existingPayment } = await ctx.client
    .from('payments')
    .select('*')
    .eq('clinic_id', input.clinic_id)
    .eq('idempotency_key', idempotencyKey)
    .maybeSingle();

  if (existingPayment) {
    if (existingPayment.request_hash && existingPayment.request_hash !== requestHash) {
      return {
        success: false,
        error: 'Conflict: Idempotency key reused with different request payload.',
        code: 'IDEMPOTENCY_CONFLICT',
        status: 409,
      };
    }
    // Return idempotent replay
    return {
      success: true,
      data: {
        invoice: invoice as InvoiceRecord,
        payment: existingPayment as PaymentRecord,
      },
      status: 200,
    };
  }

  // 4. Insert Payment record (trigger trg_validate_payment_insertion serializes and validates balance)
  const { data: newPayment, error: pmtErr } = await ctx.client
    .from('payments')
    .insert({
      invoice_id: input.invoice_id,
      organization_id: ctx.organizationId,
      clinic_id: input.clinic_id,
      payment_type: 'payment',
      payment_method: paymentMethod,
      amount_paise: amount,
      tendered_paise: tenderedPaise,
      change_paise: changePaise,
      transaction_reference: input.transaction_reference?.trim() || null,
      upi_verified_by_staff: Boolean(input.upi_verified_by_staff),
      idempotency_key: idempotencyKey,
      request_hash: requestHash,
      collected_by: ctx.userId,
    })
    .select('*')
    .single();

  if (pmtErr || !newPayment) {
    return {
      success: false,
      error: pmtErr?.message || 'Failed to record payment.',
      code: 'PAYMENT_INSERTION_FAILED',
      status: 400,
    };
  }

  // 5. Fetch updated invoice
  const { data: updatedInvoice } = await ctx.client
    .from('invoices')
    .select('*')
    .eq('id', input.invoice_id)
    .single();

  return {
    success: true,
    data: {
      invoice: updatedInvoice as InvoiceRecord,
      payment: newPayment as PaymentRecord,
    },
    status: 201,
  };
}

/**
 * 4. Issue a Refund on a Prior Payment (`refundPayment`)
 *
 * Appends a verified refund record to the immutable payment ledger:
 *   - Requires `billing.refund` canonical permission.
 *   - Validates that parent payment exists and belongs to the invoice.
 *   - Enforces refund ceiling: refund amount cannot exceed parent payment net collected funds.
 *   - Mandatory non-empty `refund_reason` recorded for audit.
 *   - Never overwrites or deletes existing payments; strictly append-only.
 */
export async function refundPayment(params: {
  ctx: BillingActorContext;
  input: RefundPaymentInput;
}): Promise<ServiceResult<{ invoice: InvoiceRecord; refund: PaymentRecord }>> {
  const { ctx, input } = params;

  if (!input?.invoice_id || !input?.clinic_id || !input?.parent_payment_id) {
    return {
      success: false,
      error: 'invoice_id, clinic_id, and parent_payment_id are required.',
      status: 400,
    };
  }

  const amount = Number(input.amount_paise ?? 0);
  if (isNaN(amount) || amount <= 0) {
    return {
      success: false,
      error: 'Refund amount must be greater than zero.',
      fieldErrors: { amount_paise: 'Must be > 0' },
      status: 400,
    };
  }

  const reason = input.refund_reason?.trim();
  if (!reason) {
    return {
      success: false,
      error: 'Bad Request: Refund reason is mandatory for financial ledger audit.',
      fieldErrors: { refund_reason: 'Mandatory reason required' },
      status: 400,
    };
  }

  // 1. Authorization: Requires canonical billing.refund permission
  const guard = await verifyBillingAccess({
    ctx,
    requiredPermission: 'billing.refund',
    targetClinicId: input.clinic_id,
    isMutation: true,
  });

  if (!guard.allowed) {
    return {
      success: false,
      error: guard.error,
      code: guard.code,
      status: guard.status,
    };
  }

  // 2. Fetch parent payment and verify refundable balance
  const { data: parentPayment, error: pmtErr } = await ctx.client
    .from('payments')
    .select('*')
    .eq('id', input.parent_payment_id)
    .eq('invoice_id', input.invoice_id)
    .eq('organization_id', ctx.organizationId)
    .eq('clinic_id', input.clinic_id)
    .maybeSingle();

  if (pmtErr || !parentPayment) {
    return {
      success: false,
      error: 'Parent payment record not found.',
      code: 'PARENT_PAYMENT_NOT_FOUND',
      status: 404,
    };
  }

  if (parentPayment.payment_type !== 'payment') {
    return {
      success: false,
      error: 'Cannot issue a refund against a refund record.',
      code: 'INVALID_PARENT_PAYMENT',
      status: 400,
    };
  }

  // Fetch all prior refunds against this parent payment
  const { data: existingRefunds } = await ctx.client
    .from('payments')
    .select('amount_paise')
    .eq('parent_payment_id', input.parent_payment_id)
    .eq('payment_type', 'refund');

  const priorRefundedTotal = (existingRefunds || []).reduce(
    (sum, r: any) => sum + Number(r.amount_paise || 0),
    0
  );

  const maxRefundable = Number(parentPayment.amount_paise) - priorRefundedTotal;
  if (amount > maxRefundable) {
    return {
      success: false,
      error: `Refund amount (${amount} paise) exceeds remaining refundable amount (${maxRefundable} paise) on parent payment.`,
      fieldErrors: { amount_paise: 'Exceeds refundable balance' },
      code: 'REFUND_CEILING_EXCEEDED',
      status: 400,
    };
  }

  const idempotencyKey = input.idempotency_key?.trim() || randomUUID();
  const requestHash = createHash('sha256')
    .update(
      JSON.stringify({
        invoiceId: input.invoice_id,
        parentPaymentId: input.parent_payment_id,
        amount,
        reason,
      })
    )
    .digest('hex');

  // Check if refund with this idempotency key already exists
  const { data: existingRefund } = await ctx.client
    .from('payments')
    .select('*')
    .eq('clinic_id', input.clinic_id)
    .eq('idempotency_key', idempotencyKey)
    .maybeSingle();

  if (existingRefund) {
    if (existingRefund.request_hash && existingRefund.request_hash !== requestHash) {
      return {
        success: false,
        error: 'Conflict: Idempotency key reused with different request payload.',
        code: 'IDEMPOTENCY_CONFLICT',
        status: 409,
      };
    }
    // Return idempotent replay
    const { data: currentInvoice } = await ctx.client
      .from('invoices')
      .select('*')
      .eq('id', input.invoice_id)
      .single();

    return {
      success: true,
      data: {
        invoice: currentInvoice as InvoiceRecord,
        refund: existingRefund as PaymentRecord,
      },
      status: 200,
    };
  }

  // 3. Insert refund record (database trigger trg_validate_payment_refund enforces ceiling)
  const { data: newRefund, error: insertErr } = await ctx.client
    .from('payments')
    .insert({
      invoice_id: input.invoice_id,
      organization_id: ctx.organizationId,
      clinic_id: input.clinic_id,
      parent_payment_id: input.parent_payment_id,
      payment_type: 'refund',
      payment_method: parentPayment.payment_method,
      amount_paise: amount,
      refund_reason: reason,
      idempotency_key: idempotencyKey,
      request_hash: requestHash,
      collected_by: ctx.userId,
    })
    .select('*')
    .single();

  if (insertErr || !newRefund) {
    return {
      success: false,
      error: insertErr?.message || 'Failed to process refund.',
      code: 'REFUND_FAILED',
      status: 400,
    };
  }

  // 4. Fetch updated invoice (automatically recalculated by trg_payments_recalc)
  const { data: updatedInvoice } = await ctx.client
    .from('invoices')
    .select('*')
    .eq('id', input.invoice_id)
    .single();

  return {
    success: true,
    data: {
      invoice: updatedInvoice as InvoiceRecord,
      refund: newRefund as PaymentRecord,
    },
    status: 201,
  };
}

/**
 * 5. Void an Invoice (`voidInvoice`)
 *
 * High-risk administrative operation:
 *   - Requires Primary Owner or Administrator authority.
 *   - Mandatory non-empty `void_reason`.
 *   - Strictly blocked if invoice has collected unrefunded payments (`net_paid_paise > 0`).
 *   - Sets `billing_status = 'voided'`, sets `balance_paise = 0`.
 */
export async function voidInvoice(params: {
  ctx: BillingActorContext;
  input: VoidInvoiceInput;
}): Promise<ServiceResult<InvoiceRecord>> {
  const { ctx, input } = params;

  if (!input?.invoice_id || !input?.clinic_id) {
    return {
      success: false,
      error: 'invoice_id and clinic_id are required.',
      status: 400,
    };
  }

  const reason = input.void_reason?.trim();
  if (!reason) {
    return {
      success: false,
      error: 'Bad Request: Void reason is mandatory when voiding an invoice.',
      fieldErrors: { void_reason: 'Mandatory reason required' },
      status: 400,
    };
  }

  // 1. Authorization: Requires Admin or Owner
  const guard = await verifyBillingAccess({
    ctx,
    requiredPermission: 'billing.refund',
    targetClinicId: input.clinic_id,
    isMutation: true,
    requireAdminOrOwner: true,
  });

  if (!guard.allowed) {
    return {
      success: false,
      error: guard.error,
      code: guard.code,
      status: guard.status,
    };
  }

  // 2. Fetch invoice and verify unrefunded balance
  const { data: invoice, error: invErr } = await ctx.client
    .from('invoices')
    .select('*')
    .eq('id', input.invoice_id)
    .eq('organization_id', ctx.organizationId)
    .eq('clinic_id', input.clinic_id)
    .maybeSingle();

  if (invErr || !invoice) {
    return {
      success: false,
      error: 'Invoice not found in your clinic branch.',
      code: 'INVOICE_NOT_FOUND',
      status: 404,
    };
  }

  if (invoice.billing_status === 'voided') {
    return {
      success: false,
      error: 'Invoice is already voided.',
      code: 'ALREADY_VOIDED',
      status: 400,
    };
  }

  if (Number(invoice.net_paid_paise) > 0) {
    return {
      success: false,
      error: 'Bad Request: Cannot void an invoice with unrefunded payments. Issue a full refund before voiding.',
      code: 'UNREFUNDED_PAYMENTS_EXIST',
      status: 400,
    };
  }

  // 3. Update invoice status to 'voided' (trigger trg_validate_invoice_voiding audits voided_at & voided_by)
  const { data: voidedInvoice, error: updateErr } = await ctx.client
    .from('invoices')
    .update({
      billing_status: 'voided',
      void_reason: reason,
      voided_by: ctx.userId,
      voided_at: new Date().toISOString(),
      balance_paise: 0,
      updated_at: new Date().toISOString(),
    })
    .eq('id', input.invoice_id)
    .select('*')
    .single();

  if (updateErr || !voidedInvoice) {
    return {
      success: false,
      error: updateErr?.message || 'Failed to void invoice.',
      code: 'VOID_FAILED',
      status: 400,
    };
  }

  return {
    success: true,
    data: voidedInvoice as InvoiceRecord,
    status: 200,
  };
}

/**
 * 6. Get Invoice & Unified Receipt Data (`getInvoiceReceipt`)
 *
 * Generates the complete receipt data contract supporting both Thermal (80mm)
 * and Standard Tax Invoice (A4/A5) formats:
 *   - Resolves clinic branding (name, address, phone, GSTIN, UPI VPA, logo).
 *   - Resolves patient details (patient code, name, mobile, age, gender).
 *   - Resolves doctor details (name, registration number).
 *   - Resolves encounter & token details (service date, token number).
 *   - Resolves itemized charges and complete payment breakdown.
 */
export async function getInvoiceReceipt(params: {
  ctx: BillingActorContext;
  invoiceId: string;
  clinicId?: string;
  format?: ReceiptFormat;
}): Promise<ServiceResult<ReceiptData>> {
  const { ctx, invoiceId, clinicId, format = 'thermal_80mm' } = params;

  if (!invoiceId) {
    return {
      success: false,
      error: 'invoiceId is required.',
      status: 400,
    };
  }

  // 1. Authorization: Requires visit.read, billing.collect, or billing.refund
  const guard = await verifyBillingAccess({
    ctx,
    requiredPermission: ['billing.collect', 'billing.refund', 'visit.read'],
    targetClinicId: clinicId,
    isMutation: false,
  });

  if (!guard.allowed) {
    return {
      success: false,
      error: guard.error,
      code: guard.code,
      status: guard.status,
    };
  }

  // 2. Fetch Invoice
  const { data: inv, error: invErr } = await ctx.client
    .from('invoices')
    .select('*')
    .eq('id', invoiceId)
    .eq('organization_id', ctx.organizationId)
    .maybeSingle();

  if (invErr || !inv) {
    return {
      success: false,
      error: 'Invoice not found.',
      code: 'INVOICE_NOT_FOUND',
      status: 404,
    };
  }

  // 3. Fetch Related Clinic, Patient, Encounter, Doctor, Items, and Payments in Parallel
  const [clinicRes, patientRes, encRes, itemsRes, paymentsRes, settingsRes] = await Promise.all([
    ctx.client
      .from('clinics')
      .select('id, name, address, phone, email, gstin, upi_vpa')
      .eq('id', inv.clinic_id)
      .single(),
    ctx.client
      .from('patients')
      .select('id, patient_code, full_name, mobile, gender, date_of_birth, address, custom_fields')
      .eq('id', inv.patient_id)
      .single(),
    inv.encounter_id
      ? ctx.client
          .from('encounters')
          .select('id, token_number, token_seq, service_date, visit_type, checked_in_at, doctor_id, is_emergency')
          .eq('id', inv.encounter_id)
          .maybeSingle()
      : Promise.resolve({ data: null, error: null }),
    ctx.client
      .from('invoice_items')
      .select('*')
      .eq('invoice_id', invoiceId)
      .order('created_at', { ascending: true }),
    ctx.client
      .from('payments')
      .select('*')
      .eq('invoice_id', invoiceId)
      .order('created_at', { ascending: true }),
    ctx.client
      .from('organization_settings')
      .select('brand_json')
      .eq('organization_id', ctx.organizationId)
      .maybeSingle(),
  ]);

  const brand = (settingsRes?.data?.brand_json as Record<string, any>) || {};
  const logoUrl = brand.logo_url || null;

  const rawClinic = clinicRes.data as any;
  const clinic = {
    id: rawClinic?.id || inv.clinic_id,
    name: rawClinic?.name || 'Healthiva Clinic',
    address: rawClinic?.address || null,
    phone: rawClinic?.phone || null,
    email: rawClinic?.email || null,
    gstin: rawClinic?.gstin || null,
    upi_vpa: rawClinic?.upi_vpa || null,
    logo_url: logoUrl,
  };

  const patient = patientRes.data || {
    id: inv.patient_id,
    patient_code: 'PT-000000',
    full_name: 'Patient',
    mobile: null,
    gender: null,
    date_of_birth: null,
    address: null,
  };

  const encounter = encRes.data || {
    id: null,
    token_number: null,
    token_seq: null,
    service_date: inv.invoice_date,
    visit_type: 'walk_in',
    is_emergency: false,
    checked_in_at: inv.created_at,
    doctor_id: null,
  };

  // Resolve Doctor name & registration number if doctor_id exists
  let doctorInfo: { id: string | null; full_name: string | null; doctor_reg_no: string | null } = {
    id: null,
    full_name: null,
    doctor_reg_no: null,
  };

  const doctorId = encounter.doctor_id;
  if (doctorId) {
    const { data: docProfile } = await ctx.client
      .from('profiles')
      .select('id, full_name, doctor_reg_no')
      .eq('id', doctorId)
      .maybeSingle();

    if (docProfile) {
      doctorInfo = {
        id: docProfile.id,
        full_name: docProfile.full_name,
        doctor_reg_no: docProfile.doctor_reg_no,
      };
    }
  }

  const receiptData: ReceiptData = {
    receipt_title: inv.is_fee_waived ? 'OPD Token Slip & Fee Waiver' : 'OPD Consultation Receipt & Token Slip',
    receipt_type: format,
    generated_at: new Date().toISOString(),
    clinic: {
      id: clinic.id,
      name: clinic.name,
      address: clinic.address,
      phone: clinic.phone,
      email: clinic.email,
      gstin: clinic.gstin,
      upi_vpa: clinic.upi_vpa,
      logo_url: clinic.logo_url,
    },
    patient: {
      id: patient.id,
      patient_code: patient.patient_code,
      full_name: patient.full_name,
      mobile: patient.mobile,
      gender: patient.gender,
      date_of_birth: patient.date_of_birth,
      address: patient.address,
    },
    doctor: doctorInfo,
    encounter: {
      id: encounter.id,
      token_number: encounter.token_number,
      token_seq: encounter.token_seq,
      service_date: encounter.service_date,
      visit_type: encounter.visit_type,
      is_emergency: Boolean(encounter.is_emergency || inv.metadata?.is_emergency),
      checked_in_at: encounter.checked_in_at,
    },
    invoice: {
      id: inv.id,
      invoice_number: inv.invoice_number,
      financial_year: inv.financial_year,
      invoice_date: inv.invoice_date,
      billing_status: inv.billing_status,
      payment_status: inv.payment_status,
      subtotal_paise: inv.subtotal_paise,
      discount_paise: inv.discount_paise,
      tax_paise: inv.tax_paise,
      total_paise: inv.total_paise,
      paid_paise: inv.paid_paise,
      refunded_paise: inv.refunded_paise,
      net_paid_paise: inv.net_paid_paise,
      balance_paise: inv.balance_paise,
      is_fee_waived: inv.is_fee_waived,
      waiver_reason: inv.waiver_reason,
      void_reason: inv.void_reason,
    },
    items: (itemsRes.data || []).map((item: any) => ({
      id: item.id,
      item_type: item.item_type,
      description: item.description,
      quantity: Number(item.quantity || 1),
      unit_price_paise: Number(item.unit_price_paise || 0),
      discount_paise: Number(item.discount_paise || 0),
      tax_paise: Number(item.tax_paise || 0),
      total_paise: Number(item.total_paise || 0),
      is_waived: Boolean(item.is_waived),
    })),
    payments: (paymentsRes.data || []).map((p: any) => ({
      id: p.id,
      payment_type: p.payment_type,
      payment_method: p.payment_method,
      amount_paise: Number(p.amount_paise || 0),
      tendered_paise: p.tendered_paise !== null ? Number(p.tendered_paise) : null,
      change_paise: p.change_paise !== null ? Number(p.change_paise) : null,
      transaction_reference: p.transaction_reference,
      upi_verified_by_staff: Boolean(p.upi_verified_by_staff),
      refund_reason: p.refund_reason,
      created_at: p.created_at,
    })),
  };

  return {
    success: true,
    data: receiptData,
    status: 200,
  };
}

/**
 * 7. Get Full Invoice Details (`getInvoice`)
 *
 * Retrieves an invoice with its line items and payment transactions.
 */
export async function getInvoice(params: {
  ctx: BillingActorContext;
  invoiceId: string;
  clinicId?: string;
}): Promise<
  ServiceResult<
    InvoiceRecord & {
      items: InvoiceItemRecord[];
      payments: PaymentRecord[];
    }
  >
> {
  const { ctx, invoiceId, clinicId } = params;

  if (!invoiceId) {
    return {
      success: false,
      error: 'invoiceId is required.',
      status: 400,
    };
  }

  // 1. Authorization
  const guard = await verifyBillingAccess({
    ctx,
    requiredPermission: ['billing.collect', 'billing.refund', 'visit.read'],
    targetClinicId: clinicId,
    isMutation: false,
  });

  if (!guard.allowed) {
    return {
      success: false,
      error: guard.error,
      code: guard.code,
      status: guard.status,
    };
  }

  // 2. Fetch invoice
  const { data: inv, error: invErr } = await ctx.client
    .from('invoices')
    .select('*')
    .eq('id', invoiceId)
    .eq('organization_id', ctx.organizationId)
    .maybeSingle();

  if (invErr || !inv) {
    return {
      success: false,
      error: 'Invoice not found.',
      code: 'INVOICE_NOT_FOUND',
      status: 404,
    };
  }

  // 3. Fetch items and payments
  const [itemsRes, paymentsRes] = await Promise.all([
    ctx.client
      .from('invoice_items')
      .select('*')
      .eq('invoice_id', invoiceId)
      .order('created_at', { ascending: true }),
    ctx.client
      .from('payments')
      .select('*')
      .eq('invoice_id', invoiceId)
      .order('created_at', { ascending: true }),
  ]);

  return {
    success: true,
    data: {
      ...(inv as InvoiceRecord),
      items: (itemsRes.data || []) as InvoiceItemRecord[],
      payments: (paymentsRes.data || []) as PaymentRecord[],
    },
    status: 200,
  };
}
