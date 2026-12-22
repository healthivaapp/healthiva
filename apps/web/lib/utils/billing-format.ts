/**
 * Client-safe billing types, constants, and currency formatting helpers.
 * Server-only billing operations and Node.js cryptography remain in
 * `apps/web/lib/services/billing-service.ts`.
 */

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
  metadata: Record<string, unknown>;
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
  metadata: Record<string, unknown>;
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
  metadata: Record<string, unknown>;
  collected_by: string | null;
  created_at: string;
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
    custom_fields?: Record<string, unknown> | null;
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

/**
 * Computes cash change in integer paise without floating-point errors.
 */
export function calculateCashChange(tenderedPaise: number, payablePaise: number): number {
  if (tenderedPaise < payablePaise) {
    throw new Error(
      `Cash tendered (${tenderedPaise} paise) cannot be less than payable amount (${payablePaise} paise).`
    );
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
 * Maps internal payment status codes (`unpaid`, `partially_paid`, etc.)
 * to user-friendly presentation labels.
 */
export function formatPaymentStatusLabel(status: string | null | undefined): string {
  switch ((status || '').trim().toLowerCase()) {
    case 'paid':
      return 'Paid';
    case 'partially_paid':
      return 'Partially Paid';
    case 'unpaid':
      return 'Payment Pending';
    case 'waived':
      return 'Fee Waived';
    case 'partially_refunded':
      return 'Partially Refunded';
    case 'refunded':
      return 'Refunded';
    default:
      return status ? String(status).replace(/_/g, ' ') : 'Pending';
  }
}
