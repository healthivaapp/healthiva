-- ============================================================================
-- HEALTHIVA DATABASE MIGRATION — STEP 2.2 BILLING & RECEIPTS FOUNDATION (FINAL HARDENED)
-- 15_billing_and_receipts_foundation.sql
-- Description: Core Billing, Payments, Invoices, and Concurrency-Safe Sequence Foundation:
--   1. Add clinic-level UPI VPA and GSTIN columns to public.clinics
--   2. public.clinic_invoice_counters (concurrency-safe atomic FOR UPDATE sequence tracking with tenant guard)
--   3. public.invoices (1:1 visit binding, strict BIGINT integer paise, 2-axis lifecycle, durable idempotency)
--   4. public.invoice_items (itemized charges, line-item fee waiver discount, discount ceiling constraint, mutation trigger)
--   5. public.payments (immutable payments & linked refunds, manual UPI verification, strict idempotency)
--   6. Financial Year calculation function (rollover on April 1)
--   7. Invoice total & payment_status recalculation trigger function (balance preserves unpaid obligations after refunds)
--   8. Tenant & Financial Integrity Triggers:
--      8A. Zero hard-delete protection on financial records
--      8B. Cross-tenant and clinic ownership integrity trigger on public.invoices
--      8C. Clinic invoice counters tenant validation trigger
--      8D. Invoice item mutation, discount ceiling, and post-payment charge protection trigger
--      8E. 100% Payment ledger immutability
--      8F. Invoice voiding validation (requires reason, blocks voiding unrefunded payments)
--      8G. Payment insertion validation (FOR UPDATE invoice lock, balance overcollection guard, tenant consistency)
--   9. Refund ceiling & concurrency validation trigger (prevents refund > remaining paid)
--  10. Atomic check-in + upfront billing + token issuance RPC (doctor practitioner role check, canonical token lock, IS DISTINCT FROM idempotency)
--  11. Multi-tenant and branch-scoped Row Level Security (RLS) policies using canonical helpers
--  12. Principle of Least Privilege: Revoked unnecessary execution rights from PUBLIC and anon
-- ============================================================================

-- ============================================================================
-- 1. CLINIC EXTENSIONS (`public.clinics`)
-- ============================================================================

ALTER TABLE public.clinics
  ADD COLUMN IF NOT EXISTS upi_vpa VARCHAR(100),
  ADD COLUMN IF NOT EXISTS gstin VARCHAR(20);

COMMENT ON COLUMN public.clinics.upi_vpa IS 'Branch-specific UPI Virtual Payment Address (e.g. clinicname@okhdfcbank). Falls back to organization_settings.workflow_json->upi_vpa if NULL.';
COMMENT ON COLUMN public.clinics.gstin IS 'Branch GST Identification Number (if registered).';

-- ============================================================================
-- 2. CLINIC INVOICE COUNTERS (`public.clinic_invoice_counters`)
-- Concurrency-safe, gap-free, non-repeating sequence tracking per branch & financial year
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.clinic_invoice_counters (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  clinic_id UUID NOT NULL REFERENCES public.clinics(id) ON DELETE CASCADE,
  financial_year VARCHAR(10) NOT NULL, -- e.g. '26-27'
  last_invoice_seq BIGINT NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_clinic_invoice_counters UNIQUE (organization_id, clinic_id, financial_year),
  CONSTRAINT chk_clinic_invoice_counters_seq CHECK (last_invoice_seq >= 0)
);

-- Helper function: Calculates Indian Financial Year string (e.g. 2026-10-24 -> '26-27', 2027-02-10 -> '26-27', 2027-04-01 -> '27-28')
CREATE OR REPLACE FUNCTION public.fn_calculate_financial_year(p_date DATE DEFAULT CURRENT_DATE)
RETURNS VARCHAR(10)
LANGUAGE plpgsql
IMMUTABLE
AS $$
DECLARE
  v_year INT;
  v_month INT;
  v_start_yy VARCHAR(2);
  v_end_yy VARCHAR(2);
BEGIN
  v_year := EXTRACT(YEAR FROM p_date)::INT;
  v_month := EXTRACT(MONTH FROM p_date)::INT;

  IF v_month >= 4 THEN
    v_start_yy := LPAD((v_year % 100)::TEXT, 2, '0');
    v_end_yy := LPAD(((v_year + 1) % 100)::TEXT, 2, '0');
  ELSE
    v_start_yy := LPAD(((v_year - 1) % 100)::TEXT, 2, '0');
    v_end_yy := LPAD((v_year % 100)::TEXT, 2, '0');
  END IF;

  RETURN v_start_yy || '-' || v_end_yy;
END;
$$;

-- ============================================================================
-- 3. INVOICES TABLE (`public.invoices`)
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.invoices (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE RESTRICT,
  clinic_id UUID NOT NULL REFERENCES public.clinics(id) ON DELETE RESTRICT,
  patient_id UUID NOT NULL REFERENCES public.patients(id) ON DELETE RESTRICT,
  encounter_id UUID REFERENCES public.encounters(id) ON DELETE RESTRICT,
  appointment_id UUID REFERENCES public.appointments(id) ON DELETE SET NULL,
  
  -- Concurrency-safe monotonic invoice numbering (INV-2627-000001)
  invoice_number VARCHAR(32) NOT NULL,
  financial_year VARCHAR(10) NOT NULL,
  invoice_seq BIGINT NOT NULL,
  invoice_date DATE NOT NULL DEFAULT CURRENT_DATE,

  -- 2-Axis Lifecycle Status
  billing_status VARCHAR(20) NOT NULL DEFAULT 'open',
  payment_status VARCHAR(20) NOT NULL DEFAULT 'unpaid',

  -- Strict BIGINT Integer Paise Financial Accounting
  subtotal_paise BIGINT NOT NULL DEFAULT 0,
  discount_paise BIGINT NOT NULL DEFAULT 0,
  tax_paise BIGINT NOT NULL DEFAULT 0,
  total_paise BIGINT NOT NULL DEFAULT 0,
  paid_paise BIGINT NOT NULL DEFAULT 0,
  refunded_paise BIGINT NOT NULL DEFAULT 0,
  net_paid_paise BIGINT NOT NULL DEFAULT 0,
  balance_paise BIGINT NOT NULL DEFAULT 0,

  -- Audited Consultation Fee Waiver
  is_fee_waived BOOLEAN NOT NULL DEFAULT FALSE,
  waiver_reason TEXT,
  waived_by UUID REFERENCES auth.users(id),
  waived_at TIMESTAMPTZ,

  -- Voiding Audit
  void_reason TEXT,
  voided_by UUID REFERENCES auth.users(id),
  voided_at TIMESTAMPTZ,

  -- Network Resilience & Concurrency Idempotency
  idempotency_key VARCHAR(100),
  request_hash VARCHAR(64),

  -- Metadata & Auditing
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_by UUID REFERENCES auth.users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

  -- Constraints
  CONSTRAINT uq_invoices_clinic_number UNIQUE (clinic_id, invoice_number),
  CONSTRAINT uq_invoices_clinic_seq UNIQUE (clinic_id, financial_year, invoice_seq),
  CONSTRAINT uq_invoices_idempotency UNIQUE (clinic_id, idempotency_key),
  CONSTRAINT chk_invoices_billing_status CHECK (billing_status IN ('draft', 'open', 'closed', 'voided')),
  CONSTRAINT chk_invoices_payment_status CHECK (payment_status IN ('unpaid', 'partially_paid', 'paid', 'waived', 'partially_refunded', 'refunded')),
  CONSTRAINT chk_invoices_amounts CHECK (
    subtotal_paise >= 0 AND
    discount_paise >= 0 AND
    tax_paise >= 0 AND
    total_paise >= 0 AND
    paid_paise >= 0 AND
    refunded_paise >= 0 AND
    net_paid_paise >= 0 AND
    balance_paise >= 0
  ),
  CONSTRAINT chk_invoices_waiver_audit CHECK (
    (is_fee_waived = FALSE) OR 
    (is_fee_waived = TRUE AND waiver_reason IS NOT NULL AND TRIM(waiver_reason) <> '' AND waived_by IS NOT NULL AND waived_at IS NOT NULL)
  ),
  CONSTRAINT chk_invoices_void_audit CHECK (
    (billing_status <> 'voided') OR 
    (billing_status = 'voided' AND void_reason IS NOT NULL AND TRIM(void_reason) <> '' AND voided_by IS NOT NULL AND voided_at IS NOT NULL)
  )
);

-- Indexing for lookup performance & branch tenancy
CREATE INDEX IF NOT EXISTS idx_invoices_org_clinic_date ON public.invoices (organization_id, clinic_id, invoice_date DESC);
CREATE INDEX IF NOT EXISTS idx_invoices_patient ON public.invoices (organization_id, patient_id);
CREATE INDEX IF NOT EXISTS idx_invoices_encounter ON public.invoices (encounter_id) WHERE encounter_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_invoices_payment_status ON public.invoices (clinic_id, payment_status);

-- ============================================================================
-- 4. INVOICE ITEMS TABLE (`public.invoice_items`)
-- Itemized charges, fee waiver line items, medicine/service billing
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.invoice_items (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  invoice_id UUID NOT NULL REFERENCES public.invoices(id) ON DELETE RESTRICT,
  organization_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE RESTRICT,
  clinic_id UUID NOT NULL REFERENCES public.clinics(id) ON DELETE RESTRICT,
  
  item_type VARCHAR(30) NOT NULL DEFAULT 'service',
  description VARCHAR(255) NOT NULL,
  quantity NUMERIC(10, 2) NOT NULL DEFAULT 1,
  unit_price_paise BIGINT NOT NULL DEFAULT 0,
  discount_paise BIGINT NOT NULL DEFAULT 0,
  tax_paise BIGINT NOT NULL DEFAULT 0,
  total_paise BIGINT NOT NULL DEFAULT 0,
  is_waived BOOLEAN NOT NULL DEFAULT FALSE,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

  CONSTRAINT chk_invoice_items_qty CHECK (quantity > 0),
  CONSTRAINT chk_invoice_items_amounts CHECK (
    unit_price_paise >= 0 AND
    discount_paise >= 0 AND
    tax_paise >= 0 AND
    total_paise >= 0
  ),
  CONSTRAINT chk_invoice_items_discount_ceiling CHECK (
    discount_paise <= (unit_price_paise * quantity)
  )
);

CREATE INDEX IF NOT EXISTS idx_invoice_items_invoice ON public.invoice_items (invoice_id);
CREATE INDEX IF NOT EXISTS idx_invoice_items_org_clinic ON public.invoice_items (organization_id, clinic_id);

-- ============================================================================
-- 5. PAYMENTS TABLE (`public.payments`)
-- Immutable ledger for payments and refunds (Strict append-only)
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.payments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  invoice_id UUID NOT NULL REFERENCES public.invoices(id) ON DELETE RESTRICT,
  organization_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE RESTRICT,
  clinic_id UUID NOT NULL REFERENCES public.clinics(id) ON DELETE RESTRICT,
  parent_payment_id UUID REFERENCES public.payments(id) ON DELETE RESTRICT,

  payment_type VARCHAR(20) NOT NULL DEFAULT 'payment',
  payment_method VARCHAR(20) NOT NULL,
  amount_paise BIGINT NOT NULL,
  
  -- Cash Tender Accounting
  tendered_paise BIGINT,
  change_paise BIGINT,

  -- UPI Verification & Audit
  transaction_reference VARCHAR(100),
  upi_verified_by_staff BOOLEAN NOT NULL DEFAULT FALSE,
  refund_reason TEXT,

  -- Idempotency
  idempotency_key VARCHAR(100),
  request_hash VARCHAR(64),

  -- Ledger Metadata
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  collected_by UUID REFERENCES auth.users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

  -- Constraints
  CONSTRAINT uq_payments_idempotency UNIQUE (clinic_id, idempotency_key),
  CONSTRAINT chk_payments_type CHECK (payment_type IN ('payment', 'refund')),
  CONSTRAINT chk_payments_method CHECK (payment_method IN ('cash', 'upi', 'card', 'bank_transfer', 'other')),
  CONSTRAINT chk_payments_amount CHECK (amount_paise > 0),
  CONSTRAINT chk_payments_cash_tender CHECK (
    payment_method <> 'cash' OR 
    (payment_method = 'cash' AND tendered_paise IS NOT NULL AND tendered_paise >= amount_paise AND change_paise = (tendered_paise - amount_paise))
  ),
  CONSTRAINT chk_payments_refund_parent CHECK (
    (payment_type <> 'refund') OR 
    (payment_type = 'refund' AND parent_payment_id IS NOT NULL AND refund_reason IS NOT NULL AND TRIM(refund_reason) <> '')
  )
);

CREATE INDEX IF NOT EXISTS idx_payments_invoice ON public.payments (invoice_id);
CREATE INDEX IF NOT EXISTS idx_payments_org_clinic_date ON public.payments (organization_id, clinic_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_payments_parent ON public.payments (parent_payment_id) WHERE parent_payment_id IS NOT NULL;

-- ============================================================================
-- 6. RECALCULATION ENGINE (Deterministic Totals & Payment Status)
-- Preserves outstanding debt obligations (v_balance = total - net_paid) upon refund
-- ============================================================================

CREATE OR REPLACE FUNCTION public.fn_recalculate_invoice_totals(p_invoice_id UUID)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_subtotal BIGINT := 0;
  v_discount BIGINT := 0;
  v_tax BIGINT := 0;
  v_total BIGINT := 0;
  v_paid BIGINT := 0;
  v_refunded BIGINT := 0;
  v_net_paid BIGINT := 0;
  v_balance BIGINT := 0;
  v_is_waived BOOLEAN := FALSE;
  v_billing_status VARCHAR(20);
  v_payment_status VARCHAR(20);
BEGIN
  -- 1. Compute item totals
  SELECT
    COALESCE(SUM(unit_price_paise * quantity), 0),
    COALESCE(SUM(discount_paise), 0),
    COALESCE(SUM(tax_paise), 0),
    COALESCE(SUM(total_paise), 0),
    BOOL_OR(is_waived)
  INTO
    v_subtotal,
    v_discount,
    v_tax,
    v_total,
    v_is_waived
  FROM public.invoice_items
  WHERE invoice_id = p_invoice_id;

  -- 2. Compute payment and refund totals
  SELECT
    COALESCE(SUM(CASE WHEN payment_type = 'payment' THEN amount_paise ELSE 0 END), 0),
    COALESCE(SUM(CASE WHEN payment_type = 'refund' THEN amount_paise ELSE 0 END), 0)
  INTO
    v_paid,
    v_refunded
  FROM public.payments
  WHERE invoice_id = p_invoice_id;

  v_net_paid := GREATEST(0, v_paid - v_refunded);

  -- Fetch current billing status
  SELECT billing_status INTO v_billing_status
  FROM public.invoices
  WHERE id = p_invoice_id;

  -- 3. Derive payment_status and balance deterministically
  -- Outstanding financial obligations remain enforceable on active invoices (balance = total - net_paid)
  -- unless the invoice is validly voided or item charges are formally adjusted/discounted.
  IF v_billing_status = 'voided' THEN
    v_balance := 0;
    IF v_refunded > 0 AND v_net_paid = 0 THEN
      v_payment_status := 'refunded';
    ELSIF v_refunded > 0 AND v_net_paid > 0 THEN
      v_payment_status := 'partially_refunded';
    ELSIF v_paid = 0 THEN
      IF COALESCE(v_is_waived, FALSE) = TRUE THEN
        v_payment_status := 'waived';
      ELSE
        v_payment_status := 'unpaid';
      END IF;
    ELSE
      v_payment_status := 'paid';
    END IF;
  ELSE
    -- Active invoice (open or closed): balance reflects actual remaining uncollected charge
    v_balance := GREATEST(0, v_total - v_net_paid);

    IF v_refunded > 0 THEN
      IF v_net_paid = 0 THEN
        v_payment_status := 'refunded';
      ELSE
        v_payment_status := 'partially_refunded';
      END IF;
    ELSIF v_total = 0 THEN
      IF COALESCE(v_is_waived, FALSE) = TRUE THEN
        v_payment_status := 'waived';
      ELSE
        v_payment_status := 'paid';
      END IF;
      v_balance := 0;
    ELSIF v_net_paid = 0 THEN
      v_payment_status := 'unpaid';
    ELSIF v_net_paid >= v_total THEN
      v_payment_status := 'paid';
      v_balance := 0;
    ELSE
      v_payment_status := 'partially_paid';
    END IF;
  END IF;

  -- 4. Update the invoice row
  UPDATE public.invoices
  SET
    subtotal_paise = v_subtotal,
    discount_paise = v_discount,
    tax_paise = v_tax,
    total_paise = v_total,
    paid_paise = v_paid,
    refunded_paise = v_refunded,
    net_paid_paise = v_net_paid,
    balance_paise = v_balance,
    payment_status = v_payment_status,
    updated_at = NOW()
  WHERE id = p_invoice_id;
END;
$$;

-- Triggers to automatically invoke recalculation engine
CREATE OR REPLACE FUNCTION public.trg_invoice_items_recalc()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    PERFORM public.fn_recalculate_invoice_totals(OLD.invoice_id);
    RETURN OLD;
  ELSE
    PERFORM public.fn_recalculate_invoice_totals(NEW.invoice_id);
    IF TG_OP = 'UPDATE' AND OLD.invoice_id <> NEW.invoice_id THEN
      PERFORM public.fn_recalculate_invoice_totals(OLD.invoice_id);
    END IF;
    RETURN NEW;
  END IF;
END;
$$;

DROP TRIGGER IF EXISTS trg_recalc_after_invoice_items ON public.invoice_items;
CREATE TRIGGER trg_recalc_after_invoice_items
AFTER INSERT OR UPDATE OR DELETE ON public.invoice_items
FOR EACH ROW EXECUTE FUNCTION public.trg_invoice_items_recalc();

CREATE OR REPLACE FUNCTION public.trg_payments_recalc()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    PERFORM public.fn_recalculate_invoice_totals(OLD.invoice_id);
    RETURN OLD;
  ELSE
    PERFORM public.fn_recalculate_invoice_totals(NEW.invoice_id);
    RETURN NEW;
  END IF;
END;
$$;

DROP TRIGGER IF EXISTS trg_recalc_after_payments ON public.payments;
CREATE TRIGGER trg_recalc_after_payments
AFTER INSERT OR UPDATE OR DELETE ON public.payments
FOR EACH ROW EXECUTE FUNCTION public.trg_payments_recalc();

-- ============================================================================
-- 7. ZERO HARD-DELETION AUDIT TRIGGERS & TAMPERING GUARDS
-- ============================================================================

-- 8A. Prevent hard deletes of invoices and payments
CREATE OR REPLACE FUNCTION public.fn_prevent_financial_deletion()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'Financial records cannot be hard deleted. Use voiding or refunding for audit compliance.';
END;
$$;

DROP TRIGGER IF EXISTS trg_prevent_invoices_deletion ON public.invoices;
CREATE TRIGGER trg_prevent_invoices_deletion
BEFORE DELETE ON public.invoices
FOR EACH ROW EXECUTE FUNCTION public.fn_prevent_financial_deletion();

DROP TRIGGER IF EXISTS trg_prevent_payments_deletion ON public.payments;
CREATE TRIGGER trg_prevent_payments_deletion
BEFORE DELETE ON public.payments
FOR EACH ROW EXECUTE FUNCTION public.fn_prevent_financial_deletion();

-- ============================================================================
-- 8B. VALIDATE INVOICE TENANT & CLINIC OWNERSHIP CONSISTENCY
-- Prevents cross-tenant or mismatched patient, encounter, clinic, and appointment injection
-- ============================================================================

CREATE OR REPLACE FUNCTION public.fn_validate_invoice_tenant_consistency()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
  v_enc_org UUID;
  v_enc_clinic UUID;
  v_enc_patient UUID;
  v_appt_org UUID;
  v_appt_clinic UUID;
  v_appt_patient UUID;
BEGIN
  -- 1. Immutability of tenant, clinic, and patient on UPDATE
  IF TG_OP = 'UPDATE' THEN
    IF NEW.organization_id <> OLD.organization_id OR NEW.clinic_id <> OLD.clinic_id THEN
      RAISE EXCEPTION 'Bad Request: Cannot alter organization or clinic of an existing invoice.'
        USING ERRCODE = 'P0001';
    END IF;
    IF NEW.patient_id <> OLD.patient_id THEN
      RAISE EXCEPTION 'Bad Request: Cannot alter patient of an existing invoice.'
        USING ERRCODE = 'P0001';
    END IF;

    -- Immutability of consultation_fee_paise in invoice metadata on UPDATE
    IF OLD.metadata ? 'consultation_fee_paise' THEN
      IF NOT (NEW.metadata ? 'consultation_fee_paise') OR
         (NEW.metadata->>'consultation_fee_paise')::BIGINT IS DISTINCT FROM (OLD.metadata->>'consultation_fee_paise')::BIGINT THEN
        RAISE EXCEPTION 'Data Integrity Violation: consultation_fee_paise in invoice metadata is immutable and cannot be modified or removed.'
          USING ERRCODE = 'P0005';
      END IF;
    END IF;
  END IF;

  -- 2. Verify clinic belongs to invoice organization (Critical Tenant Isolation)
  IF NOT EXISTS (
    SELECT 1 FROM public.clinics
    WHERE id = NEW.clinic_id AND organization_id = NEW.organization_id
  ) THEN
    RAISE EXCEPTION 'Bad Request: Clinic % does not belong to organization %.', NEW.clinic_id, NEW.organization_id
      USING ERRCODE = 'P0001';
  END IF;

  -- 3. Verify patient belongs to invoice organization
  IF NEW.patient_id IS NOT NULL THEN
    IF NOT EXISTS (
      SELECT 1 FROM public.patients
      WHERE id = NEW.patient_id AND organization_id = NEW.organization_id
    ) THEN
      RAISE EXCEPTION 'Bad Request: Patient does not belong to invoice organization.'
        USING ERRCODE = 'P0001';
    END IF;
  END IF;

  -- 4. Verify encounter matches invoice organization, clinic, and patient
  IF NEW.encounter_id IS NOT NULL THEN
    SELECT organization_id, clinic_id, patient_id
    INTO v_enc_org, v_enc_clinic, v_enc_patient
    FROM public.encounters
    WHERE id = NEW.encounter_id;

    IF v_enc_org IS NULL THEN
      RAISE EXCEPTION 'Bad Request: Referenced encounter does not exist.'
        USING ERRCODE = 'P0001';
    END IF;

    IF v_enc_org <> NEW.organization_id OR v_enc_clinic <> NEW.clinic_id OR v_enc_patient <> NEW.patient_id THEN
      RAISE EXCEPTION 'Bad Request: Encounter does not match invoice organization, clinic, or patient.'
        USING ERRCODE = 'P0001';
    END IF;
  END IF;

  -- 5. Verify appointment matches invoice organization, clinic, and patient
  IF NEW.appointment_id IS NOT NULL THEN
    SELECT organization_id, clinic_id, patient_id
    INTO v_appt_org, v_appt_clinic, v_appt_patient
    FROM public.appointments
    WHERE id = NEW.appointment_id;

    IF v_appt_org IS NULL THEN
      RAISE EXCEPTION 'Bad Request: Referenced appointment does not exist.'
        USING ERRCODE = 'P0001';
    END IF;

    IF v_appt_org <> NEW.organization_id OR v_appt_clinic <> NEW.clinic_id OR v_appt_patient <> NEW.patient_id THEN
      RAISE EXCEPTION 'Bad Request: Appointment does not match invoice organization, clinic, or patient.'
        USING ERRCODE = 'P0001';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_validate_invoice_tenant_consistency ON public.invoices;
CREATE TRIGGER trg_validate_invoice_tenant_consistency
BEFORE INSERT OR UPDATE ON public.invoices
FOR EACH ROW EXECUTE FUNCTION public.fn_validate_invoice_tenant_consistency();

-- ============================================================================
-- 8C. VALIDATE CLINIC INVOICE COUNTERS TENANT INTEGRITY
-- ============================================================================

CREATE OR REPLACE FUNCTION public.fn_validate_clinic_counter_tenant()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM public.clinics
    WHERE id = NEW.clinic_id AND organization_id = NEW.organization_id
  ) THEN
    RAISE EXCEPTION 'Bad Request: Clinic % does not belong to organization %.', NEW.clinic_id, NEW.organization_id
      USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_validate_clinic_counter_tenant ON public.clinic_invoice_counters;
CREATE TRIGGER trg_validate_clinic_counter_tenant
BEFORE INSERT OR UPDATE ON public.clinic_invoice_counters
FOR EACH ROW EXECUTE FUNCTION public.fn_validate_clinic_counter_tenant();

-- ============================================================================
-- 8D. PROTECT INVOICE ITEM RELATIONSHIPS, MUTATIONS, AND POST-PAYMENT DISCOUNTS
-- ============================================================================

CREATE OR REPLACE FUNCTION public.fn_validate_invoice_item_mutation()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
  v_parent_org UUID;
  v_parent_clinic UUID;
  v_parent_status VARCHAR(20);
  v_parent_payment_status VARCHAR(20);
  v_parent_total BIGINT;
  v_parent_paid BIGINT;
  v_parent_refunded BIGINT;
  v_parent_net_paid BIGINT;
  v_dest_org UUID;
  v_dest_clinic UUID;
  v_dest_status VARCHAR(20);
  v_gross_charge BIGINT;
  v_projected_total BIGINT;
BEGIN
  IF TG_OP = 'INSERT' THEN
    -- 1. Validate discount ceiling
    v_gross_charge := ROUND(NEW.unit_price_paise * NEW.quantity)::BIGINT;
    IF NEW.discount_paise > v_gross_charge THEN
      RAISE EXCEPTION 'Bad Request: Line-item discount (% paise) cannot exceed gross charge (% paise).',
        NEW.discount_paise, v_gross_charge;
    END IF;

    -- 2. Validate parent invoice with exclusive row lock FOR UPDATE
    -- Serializes item insertion with concurrent payment insertions
    SELECT organization_id, clinic_id, billing_status, payment_status, total_paise, paid_paise, refunded_paise, net_paid_paise
    INTO v_parent_org, v_parent_clinic, v_parent_status, v_parent_payment_status, v_parent_total, v_parent_paid, v_parent_refunded, v_parent_net_paid
    FROM public.invoices
    WHERE id = NEW.invoice_id
    FOR UPDATE;

    IF v_parent_org IS NULL THEN
      RAISE EXCEPTION 'Bad Request: Parent invoice does not exist.';
    END IF;

    IF NEW.organization_id <> v_parent_org OR NEW.clinic_id <> v_parent_clinic THEN
      RAISE EXCEPTION 'Bad Request: Invoice item organization and clinic must match parent invoice.';
    END IF;

    IF v_parent_status IN ('closed', 'voided') THEN
      RAISE EXCEPTION 'Cannot add invoice items to closed or voided invoices.';
    END IF;

    NEW.total_paise := GREATEST(0, (NEW.unit_price_paise * NEW.quantity) - NEW.discount_paise + NEW.tax_paise);
    RETURN NEW;

  ELSIF TG_OP = 'DELETE' THEN
    -- Validate parent invoice with exclusive row lock FOR UPDATE
    SELECT billing_status, payment_status, total_paise, paid_paise, refunded_paise, net_paid_paise
    INTO v_parent_status, v_parent_payment_status, v_parent_total, v_parent_paid, v_parent_refunded, v_parent_net_paid
    FROM public.invoices
    WHERE id = OLD.invoice_id
    FOR UPDATE;

    IF v_parent_status IN ('closed', 'voided') THEN
      RAISE EXCEPTION 'Invoice items cannot be deleted from closed or voided invoices.';
    END IF;

    IF COALESCE(v_parent_paid, 0) > 0 THEN
      RAISE EXCEPTION 'Invoice items cannot be deleted after payments have been posted. Maintain financial audit history.';
    END IF;

    RETURN OLD;

  ELSIF TG_OP = 'UPDATE' THEN
    IF NEW.organization_id <> OLD.organization_id OR NEW.clinic_id <> OLD.clinic_id THEN
      RAISE EXCEPTION 'Bad Request: Cannot alter organization or clinic on an existing invoice item.';
    END IF;

    -- Validate discount ceiling
    v_gross_charge := ROUND(NEW.unit_price_paise * NEW.quantity)::BIGINT;
    IF NEW.discount_paise > v_gross_charge THEN
      RAISE EXCEPTION 'Bad Request: Line-item discount (% paise) cannot exceed gross charge (% paise).',
        NEW.discount_paise, v_gross_charge;
    END IF;

    IF NEW.invoice_id <> OLD.invoice_id THEN
      -- Moving item between two invoices:
      -- Lock both invoices in deterministic UUID order to eliminate deadlock hazard
      IF OLD.invoice_id < NEW.invoice_id THEN
        SELECT organization_id, clinic_id, billing_status, payment_status, total_paise, paid_paise, refunded_paise, net_paid_paise
        INTO v_parent_org, v_parent_clinic, v_parent_status, v_parent_payment_status, v_parent_total, v_parent_paid, v_parent_refunded, v_parent_net_paid
        FROM public.invoices WHERE id = OLD.invoice_id FOR UPDATE;

        SELECT organization_id, clinic_id, billing_status
        INTO v_dest_org, v_dest_clinic, v_dest_status
        FROM public.invoices WHERE id = NEW.invoice_id FOR UPDATE;
      ELSE
        SELECT organization_id, clinic_id, billing_status
        INTO v_dest_org, v_dest_clinic, v_dest_status
        FROM public.invoices WHERE id = NEW.invoice_id FOR UPDATE;

        SELECT organization_id, clinic_id, billing_status, payment_status, total_paise, paid_paise, refunded_paise, net_paid_paise
        INTO v_parent_org, v_parent_clinic, v_parent_status, v_parent_payment_status, v_parent_total, v_parent_paid, v_parent_refunded, v_parent_net_paid
        FROM public.invoices WHERE id = OLD.invoice_id FOR UPDATE;
      END IF;

      IF v_parent_status IN ('closed', 'voided') OR COALESCE(v_parent_paid, 0) > 0 THEN
        RAISE EXCEPTION 'Cannot move invoice items out of a paid, closed, or voided invoice.';
      END IF;

      IF v_dest_org IS NULL THEN
        RAISE EXCEPTION 'Bad Request: Destination invoice does not exist.';
      END IF;

      IF v_dest_org <> NEW.organization_id OR v_dest_clinic <> NEW.clinic_id THEN
        RAISE EXCEPTION 'Bad Request: Destination invoice must belong to the same organization and clinic.';
      END IF;

      IF v_dest_status IN ('closed', 'voided') THEN
        RAISE EXCEPTION 'Cannot move invoice items into a closed or voided invoice.';
      END IF;
    ELSE
      -- Updates on the same invoice: acquire row lock FOR UPDATE
      SELECT billing_status, payment_status, total_paise, paid_paise, refunded_paise, net_paid_paise
      INTO v_parent_status, v_parent_payment_status, v_parent_total, v_parent_paid, v_parent_refunded, v_parent_net_paid
      FROM public.invoices
      WHERE id = OLD.invoice_id
      FOR UPDATE;

      IF v_parent_status IN ('closed', 'voided') THEN
        RAISE EXCEPTION 'Invoice item fields cannot be modified on closed or voided invoices.';
      END IF;

      -- Post-payment charge protection:
      -- When payments exist, verify the projected new invoice total does NOT fall below already collected net payments
      NEW.total_paise := GREATEST(0, (NEW.unit_price_paise * NEW.quantity) - NEW.discount_paise + NEW.tax_paise);
      IF COALESCE(v_parent_net_paid, 0) > 0 THEN
        v_projected_total := (v_parent_total - OLD.total_paise) + NEW.total_paise;
        IF v_projected_total < v_parent_net_paid THEN
          RAISE EXCEPTION 'Cannot reduce invoice total (% paise) below already collected net payments (% paise). Issue a refund first via the payment ledger.',
            v_projected_total, v_parent_net_paid;
        END IF;
      END IF;
    END IF;

    NEW.total_paise := GREATEST(0, (NEW.unit_price_paise * NEW.quantity) - NEW.discount_paise + NEW.tax_paise);
    RETURN NEW;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_validate_invoice_item_mutation ON public.invoice_items;
CREATE TRIGGER trg_validate_invoice_item_mutation
BEFORE INSERT OR UPDATE OR DELETE ON public.invoice_items
FOR EACH ROW EXECUTE FUNCTION public.fn_validate_invoice_item_mutation();

-- ============================================================================
-- 8E. ENFORCE 100% STRICT PAYMENT LEDGER IMMUTABILITY (NO UPDATES PERMITTED)
-- ============================================================================

CREATE OR REPLACE FUNCTION public.fn_prevent_payment_tampering()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    RAISE EXCEPTION 'Payment records are strictly immutable. All updates are prohibited for financial audit compliance. Issue a linked child refund record for any financial adjustments.';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_prevent_payment_tampering ON public.payments;
CREATE TRIGGER trg_prevent_payment_tampering
BEFORE UPDATE ON public.payments
FOR EACH ROW EXECUTE FUNCTION public.fn_prevent_payment_tampering();

-- ============================================================================
-- 8F. VALIDATE VOIDING OF INVOICES
-- ============================================================================

CREATE OR REPLACE FUNCTION public.fn_validate_invoice_voiding()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.billing_status = 'voided' AND OLD.billing_status <> 'voided' THEN
    IF NEW.void_reason IS NULL OR TRIM(NEW.void_reason) = '' THEN
      RAISE EXCEPTION 'Bad Request: Void reason is mandatory when voiding an invoice.';
    END IF;

    IF NEW.net_paid_paise > 0 THEN
      RAISE EXCEPTION 'Bad Request: Cannot void an invoice with unrefunded payments. Issue a full or partial refund before voiding.';
    END IF;

    NEW.voided_at := NOW();
    NEW.voided_by := auth.uid();
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_validate_invoice_voiding ON public.invoices;
CREATE TRIGGER trg_validate_invoice_voiding
BEFORE UPDATE OF billing_status ON public.invoices
FOR EACH ROW EXECUTE FUNCTION public.fn_validate_invoice_voiding();

-- ============================================================================
-- 8G. VALIDATE PAYMENT INSERTION & OVERCOLLECTION PREVENTION
-- Exclusive FOR UPDATE lock serializes concurrent payments and rejects overpayments
-- ============================================================================

CREATE OR REPLACE FUNCTION public.fn_validate_payment_insertion()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
  v_inv_org_id UUID;
  v_inv_clinic_id UUID;
  v_inv_billing_status VARCHAR(20);
  v_inv_payment_status VARCHAR(20);
  v_inv_total BIGINT;
  v_actual_paid BIGINT;
  v_actual_refunded BIGINT;
  v_actual_net_paid BIGINT;
  v_live_balance BIGINT;
BEGIN
  -- 1. Validate clinic belongs to payment organization
  IF NOT EXISTS (
    SELECT 1 FROM public.clinics
    WHERE id = NEW.clinic_id AND organization_id = NEW.organization_id
  ) THEN
    RAISE EXCEPTION 'Bad Request: Clinic % does not belong to organization %.', NEW.clinic_id, NEW.organization_id
      USING ERRCODE = 'P0001';
  END IF;

  -- 2. Lock parent invoice row FOR UPDATE to serialize concurrent payments
  SELECT
    organization_id,
    clinic_id,
    billing_status,
    payment_status,
    total_paise
  INTO
    v_inv_org_id,
    v_inv_clinic_id,
    v_inv_billing_status,
    v_inv_payment_status,
    v_inv_total
  FROM public.invoices
  WHERE id = NEW.invoice_id
  FOR UPDATE;

  IF v_inv_org_id IS NULL THEN
    RAISE EXCEPTION 'Bad Request: Target invoice does not exist.' USING ERRCODE = 'P0001';
  END IF;

  IF NEW.organization_id <> v_inv_org_id OR NEW.clinic_id <> v_inv_clinic_id THEN
    RAISE EXCEPTION 'Bad Request: Payment organization and clinic must strictly match target invoice.' USING ERRCODE = 'P0001';
  END IF;

  -- 3. State-specific validation for payments vs refunds
  IF NEW.payment_type = 'payment' THEN
    IF v_inv_billing_status = 'voided' THEN
      RAISE EXCEPTION 'Bad Request: Cannot post payment to a voided invoice.' USING ERRCODE = 'P0004';
    END IF;
    IF v_inv_billing_status = 'closed' THEN
      RAISE EXCEPTION 'Bad Request: Cannot post payment to a closed invoice.' USING ERRCODE = 'P0004';
    END IF;

    -- Live recalculation of collected funds while holding row lock
    SELECT
      COALESCE(SUM(CASE WHEN payment_type = 'payment' THEN amount_paise ELSE 0 END), 0),
      COALESCE(SUM(CASE WHEN payment_type = 'refund' THEN amount_paise ELSE 0 END), 0)
    INTO
      v_actual_paid,
      v_actual_refunded
    FROM public.payments
    WHERE invoice_id = NEW.invoice_id;

    v_actual_net_paid := GREATEST(0, v_actual_paid - v_actual_refunded);
    v_live_balance := GREATEST(0, v_inv_total - v_actual_net_paid);

    IF v_live_balance = 0 THEN
      RAISE EXCEPTION 'Bad Request: Invoice is already fully paid or has zero balance payable.' USING ERRCODE = 'P0004';
    END IF;

    IF NEW.amount_paise > v_live_balance THEN
      RAISE EXCEPTION 'Bad Request: Payment amount (% paise) exceeds remaining invoice balance (% paise).',
        NEW.amount_paise, v_live_balance
        USING ERRCODE = 'P0004';
    END IF;

  ELSIF NEW.payment_type = 'refund' THEN
    IF NEW.parent_payment_id IS NULL THEN
      RAISE EXCEPTION 'Bad Request: Refund must reference a valid parent payment.' USING ERRCODE = 'P0004';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_validate_payment_insertion ON public.payments;
CREATE TRIGGER trg_validate_payment_insertion
BEFORE INSERT ON public.payments
FOR EACH ROW EXECUTE FUNCTION public.fn_validate_payment_insertion();

-- ============================================================================
-- 9. REFUND CEILING & CONCURRENCY VALIDATION TRIGGER
-- Prevents refunding more than the original payment's available balance under concurrent load
-- ============================================================================

CREATE OR REPLACE FUNCTION public.fn_validate_payment_refund()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
  v_parent_amount BIGINT;
  v_parent_inv_id UUID;
  v_parent_org_id UUID;
  v_parent_clinic_id UUID;
  v_parent_type VARCHAR(20);
  v_already_refunded BIGINT;
BEGIN
  IF NEW.payment_type = 'refund' THEN
    IF NEW.parent_payment_id IS NULL THEN
      RAISE EXCEPTION 'Bad Request: Refund must reference a valid parent payment.';
    END IF;

    -- 1. Fetch parent payment with row-level lock FOR UPDATE to serialize concurrent refund requests
    SELECT
      amount_paise,
      invoice_id,
      organization_id,
      clinic_id,
      payment_type
    INTO
      v_parent_amount,
      v_parent_inv_id,
      v_parent_org_id,
      v_parent_clinic_id,
      v_parent_type
    FROM public.payments
    WHERE id = NEW.parent_payment_id
    FOR UPDATE;

    IF v_parent_amount IS NULL THEN
      RAISE EXCEPTION 'Bad Request: Parent payment not found.';
    END IF;

    -- 2. Require parent record to be an original payment, not another refund
    IF v_parent_type <> 'payment' THEN
      RAISE EXCEPTION 'Bad Request: Cannot issue a refund against a refund record.';
    END IF;

    -- 3. Verify parent payment and refund belong to the same invoice, organization, and clinic
    IF NEW.invoice_id <> v_parent_inv_id OR
       NEW.organization_id <> v_parent_org_id OR
       NEW.clinic_id <> v_parent_clinic_id THEN
      RAISE EXCEPTION 'Bad Request: Refund organization, clinic, and invoice must strictly match parent payment.';
    END IF;

    -- 4. Sum existing refunds against this parent payment
    SELECT COALESCE(SUM(amount_paise), 0) INTO v_already_refunded
    FROM public.payments
    WHERE parent_payment_id = NEW.parent_payment_id
      AND id <> COALESCE(NEW.id, '00000000-0000-0000-0000-000000000000'::UUID);

    IF (v_already_refunded + NEW.amount_paise) > v_parent_amount THEN
      RAISE EXCEPTION 'Refund amount (% paise) exceeds remaining refundable balance (% paise).',
        NEW.amount_paise, (v_parent_amount - v_already_refunded);
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_validate_payment_refund ON public.payments;
CREATE TRIGGER trg_validate_payment_refund
BEFORE INSERT OR UPDATE ON public.payments
FOR EACH ROW EXECUTE FUNCTION public.fn_validate_payment_refund();

-- ============================================================================
-- 10. ATOMIC CHECK-IN WITH UPFRONT BILLING & TOKEN ISSUANCE RPC
-- Executes visit creation, token assignment, invoice creation, and payment in 1 atomic transaction
-- ============================================================================

CREATE OR REPLACE FUNCTION public.fn_checkin_with_upfront_billing(
  p_clinic_id UUID,
  p_patient_id UUID,
  p_appointment_id UUID DEFAULT NULL,
  p_visit_type VARCHAR(20) DEFAULT 'walk_in',
  p_doctor_id UUID DEFAULT NULL,
  p_is_fee_waived BOOLEAN DEFAULT FALSE,
  p_waiver_reason TEXT DEFAULT NULL,
  p_payment_method VARCHAR(20) DEFAULT 'cash',
  p_tendered_paise BIGINT DEFAULT NULL,
  p_transaction_reference VARCHAR(100) DEFAULT NULL,
  p_upi_verified_by_staff BOOLEAN DEFAULT FALSE,
  p_idempotency_key VARCHAR(100) DEFAULT NULL,
  p_request_hash VARCHAR(64) DEFAULT NULL,
  p_custom_fields JSONB DEFAULT '{}'::jsonb
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, auth, pg_temp
AS $$
DECLARE
  v_caller_id UUID := auth.uid();
  v_org_id UUID;
  v_membership_id UUID;
  v_membership_status VARCHAR(50);
  v_user_permissions TEXT[];
  v_is_primary_owner BOOLEAN;
  v_is_admin BOOLEAN;
  v_sub_status VARCHAR(50);
  v_trial_ends_at TIMESTAMPTZ;
  v_modules_json JSONB;
  v_workflow JSONB;
  v_timezone VARCHAR(50);
  v_service_date DATE;
  v_token_style VARCHAR(20);
  v_fee_paise BIGINT;
  v_fin_year VARCHAR(10);
  v_next_token_seq INT;
  v_token_number VARCHAR(20);
  v_next_inv_seq BIGINT;
  v_invoice_number VARCHAR(32);
  v_encounter_id UUID;
  v_invoice_id UUID;
  v_payment_id UUID;
  v_change_paise BIGINT := 0;
  v_orig_fee_paise BIGINT;
  v_existing_invoice RECORD;
  v_appt_doctor_id UUID;
BEGIN
  -- -------------------------------------------------------------------------
  -- STEP 1: AUTHENTICATION, IDEMPOTENCY MANDATES & CONCURRENCY SERIALIZATION
  -- -------------------------------------------------------------------------
  IF v_caller_id IS NULL THEN
    RAISE EXCEPTION 'Unauthorized: Caller authentication token required.';
  END IF;

  IF p_idempotency_key IS NULL OR TRIM(p_idempotency_key) = '' THEN
    RAISE EXCEPTION 'Bad Request: Idempotency key is required.';
  END IF;

  IF p_request_hash IS NULL OR TRIM(p_request_hash) = '' THEN
    RAISE EXCEPTION 'Bad Request: Request hash is required for idempotency verification.';
  END IF;

  -- Acquire an advisory transaction lock on (clinic_id, idempotency_key)
  PERFORM pg_advisory_xact_lock(hashtext('idem:' || p_clinic_id::TEXT || ':' || p_idempotency_key));

  -- -------------------------------------------------------------------------
  -- STEP 2: RESOLVE TARGET CLINIC & ORGANIZATION
  -- -------------------------------------------------------------------------
  SELECT c.organization_id INTO v_org_id
  FROM public.clinics c
  WHERE c.id = p_clinic_id AND c.is_active = TRUE;

  IF v_org_id IS NULL THEN
    RAISE EXCEPTION 'Not Found: Target clinic is either inactive or does not exist.';
  END IF;

  -- -------------------------------------------------------------------------
  -- STEP 3: RESOLVE CALLER MEMBERSHIP IN THE TARGET ORGANIZATION
  -- -------------------------------------------------------------------------
  SELECT
    m.id,
    m.status,
    m.is_primary_owner,
    (m.org_authority IN ('primary_owner', 'administrator')),
    COALESCE(
      (
        SELECT array_agg(p.code)
        FROM public.membership_roles mr
        JOIN public.role_permissions rp ON rp.role_id = mr.role_id
        JOIN public.permissions p ON p.id = rp.permission_id
        WHERE mr.membership_id = m.id
      ),
      ARRAY[]::TEXT[]
    )
  INTO
    v_membership_id,
    v_membership_status,
    v_is_primary_owner,
    v_is_admin,
    v_user_permissions
  FROM public.memberships m
  WHERE m.user_id = v_caller_id
    AND m.organization_id = v_org_id;

  IF v_membership_id IS NULL OR v_membership_status <> 'active' THEN
    RAISE EXCEPTION 'Forbidden: Active organization membership required for this clinic.';
  END IF;

  -- Verify branch scope and permissions for non-admin/non-owner staff
  IF NOT (v_is_primary_owner OR v_is_admin) THEN
    IF NOT EXISTS (
      SELECT 1 FROM public.membership_clinic_scopes
      WHERE membership_id = v_membership_id
        AND clinic_id = p_clinic_id
    ) THEN
      RAISE EXCEPTION 'Forbidden: User is not authorized for this branch scope.';
    END IF;

    IF NOT ('queue.manage' = ANY(v_user_permissions) AND 'billing.collect' = ANY(v_user_permissions)) THEN
      RAISE EXCEPTION 'Forbidden: User lacks queue.manage or billing.collect permissions.';
    END IF;
  END IF;

  -- -------------------------------------------------------------------------
  -- STEP 4: CHECK SUBSCRIPTION WRITE-LOCK (MATCHES CANONICAL POLICIES) & MODULE TOGGLES
  -- -------------------------------------------------------------------------
  SELECT status, trial_ends_at INTO v_sub_status, v_trial_ends_at
  FROM public.subscriptions
  WHERE organization_id = v_org_id
  ORDER BY created_at DESC
  LIMIT 1;

  -- Fail-closed: missing subscription row is strictly rejected
  IF v_sub_status IS NULL THEN
    RAISE EXCEPTION 'Payment Required: Clinic does not have an active subscription on file.';
  END IF;

  -- Canonical write-lock enforcement (matches apps/web/lib/server-auth.ts and entitlements.ts):
  -- 'expired' and 'cancelled' lock writes (402 Payment Required)
  IF v_sub_status IN ('expired', 'cancelled') THEN
    RAISE EXCEPTION 'Payment Required: Clinic subscription is expired or write-locked.';
  END IF;

  -- 'past_due', 'active', and valid 'trialing' permit writes under canonical policy
  IF v_sub_status NOT IN ('active', 'trialing', 'past_due') THEN
    RAISE EXCEPTION 'Payment Required: Clinic subscription status (%) is not authorized for write operations.', v_sub_status;
  END IF;

  -- For free trials, missing trial_ends_at or past trial_ends_at strictly locks writes
  IF v_sub_status = 'trialing' AND (v_trial_ends_at IS NULL OR v_trial_ends_at < NOW()) THEN
    RAISE EXCEPTION 'Payment Required: Free trial has expired or trial end date is missing.';
  END IF;

  SELECT
    modules_json,
    workflow_json
  INTO
    v_modules_json,
    v_workflow
  FROM public.organization_settings
  WHERE organization_id = v_org_id;

  IF v_modules_json IS NULL THEN
    RAISE EXCEPTION 'Forbidden: Organization settings not configured.';
  END IF;

  IF NOT (COALESCE((v_modules_json->>'reception')::BOOLEAN, FALSE) = TRUE) THEN
    RAISE EXCEPTION 'Forbidden: Reception module is disabled for this clinic.';
  END IF;

  IF NOT (COALESCE((v_modules_json->>'billing')::BOOLEAN, FALSE) = TRUE) THEN
    RAISE EXCEPTION 'Forbidden: Billing module is disabled for this clinic.';
  END IF;

  -- -------------------------------------------------------------------------
  -- STEP 5: IDEMPOTENCY CHECK (REPLAY GATE BEFORE ENTITY MUTATIONS)
  -- If this check-in request was already completed, safely replay cached result.
  -- Uses IS DISTINCT FROM to prevent NULL request_hash bypass.
  -- -------------------------------------------------------------------------
  SELECT * INTO v_existing_invoice
  FROM public.invoices
  WHERE clinic_id = p_clinic_id AND idempotency_key = p_idempotency_key;

  IF v_existing_invoice.id IS NOT NULL THEN
    IF v_existing_invoice.request_hash IS DISTINCT FROM p_request_hash THEN
      RAISE EXCEPTION 'Conflict: Idempotency key reused with different request payload.';
    END IF;

    SELECT id, token_number, token_seq INTO v_encounter_id, v_token_number, v_next_token_seq
    FROM public.encounters
    WHERE id = v_existing_invoice.encounter_id;

    -- Durable resolution of original check-in consultation fee:
    -- Priority 1: Immutable check-in metadata on invoice
    -- Priority 2: Original consultation line item (earliest created)
    -- Priority 3: Invoice subtotal fallback
    v_orig_fee_paise := (v_existing_invoice.metadata->>'consultation_fee_paise')::BIGINT;
    IF v_orig_fee_paise IS NULL THEN
      SELECT unit_price_paise INTO v_orig_fee_paise
      FROM public.invoice_items
      WHERE invoice_id = v_existing_invoice.id
        AND item_type = 'consultation'
      ORDER BY created_at ASC
      LIMIT 1;
    END IF;
    IF v_orig_fee_paise IS NULL THEN
      v_orig_fee_paise := v_existing_invoice.subtotal_paise;
    END IF;

    -- Durable resolution of original check-in payment:
    -- Strictly resolved via payment's clinic_id & check-in idempotency_key (enforced unique by uq_payments_idempotency)
    -- If non-waived and matching keyed payment record is missing, fail closed immediately.
    IF NOT v_existing_invoice.is_fee_waived THEN
      SELECT id, COALESCE(change_paise, 0) INTO v_payment_id, v_change_paise
      FROM public.payments
      WHERE clinic_id = p_clinic_id
        AND idempotency_key = p_idempotency_key
        AND payment_type = 'payment';

      IF v_payment_id IS NULL THEN
        RAISE EXCEPTION 'Data Integrity Violation: Initial check-in payment record missing for idempotency key %.', p_idempotency_key
          USING ERRCODE = 'P0004';
      END IF;
    ELSE
      v_payment_id := NULL;
      v_change_paise := 0;
    END IF;

    RETURN jsonb_build_object(
      'success', TRUE,
      'idempotent_replay', TRUE,
      'encounter_id', v_encounter_id,
      'token_number', v_token_number,
      'token_seq', v_next_token_seq,
      'invoice_id', v_existing_invoice.id,
      'invoice_number', v_existing_invoice.invoice_number,
      'payment_id', v_payment_id,
      'fee_paise', v_orig_fee_paise,
      'is_fee_waived', v_existing_invoice.is_fee_waived,
      'change_paise', v_change_paise
    );
  END IF;

  -- -------------------------------------------------------------------------
  -- STEP 6: VALIDATE VISIT TYPE, PATIENT, APPOINTMENT & DOCTOR AUTHORIZATION
  -- Executed strictly for NEW check-in requests.
  -- -------------------------------------------------------------------------
  IF p_visit_type IS NULL OR p_visit_type NOT IN ('appointment', 'walk_in', 'follow_up') THEN
    RAISE EXCEPTION 'Bad Request: Invalid visit_type "%". Allowed values are appointment, walk_in, follow_up.', COALESCE(p_visit_type, 'NULL')
      USING ERRCODE = 'P0002';
  END IF;

  IF p_patient_id IS NULL THEN
    RAISE EXCEPTION 'Bad Request: Patient ID is required.';
  END IF;

  PERFORM 1 FROM public.patients
  WHERE id = p_patient_id AND organization_id = v_org_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Bad Request: Patient not found in this organization.';
  END IF;

  -- Appointment validation and doctor inheritance / synchronization
  IF p_appointment_id IS NOT NULL THEN
    SELECT doctor_id INTO v_appt_doctor_id
    FROM public.appointments
    WHERE id = p_appointment_id
      AND organization_id = v_org_id
      AND clinic_id = p_clinic_id
      AND patient_id = p_patient_id
      AND status = 'scheduled'
    FOR UPDATE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Bad Request: Appointment not found, does not match patient/branch, or is already checked in / cancelled.';
    END IF;

    -- If appointment checkin, ensure visit_type defaults to 'appointment' if walk_in was passed
    IF p_visit_type = 'walk_in' THEN
      p_visit_type := 'appointment';
    END IF;

    -- If doctor was not explicitly supplied, inherit appointment's assigned doctor
    IF p_doctor_id IS NULL AND v_appt_doctor_id IS NOT NULL THEN
      p_doctor_id := v_appt_doctor_id;
    END IF;
  END IF;

  -- Validate doctor authorization if doctor_id is present
  -- Doctor must hold an active practitioner/doctor role (can_prescribe = true or Doctor/Practitioner role)
  -- and be scoped to the target clinic or hold org administrator/owner authority
  IF p_doctor_id IS NOT NULL THEN
    IF NOT EXISTS (
      SELECT 1 FROM public.memberships m
      JOIN public.membership_roles mr ON mr.membership_id = m.id
      JOIN public.roles r ON r.id = mr.role_id
      LEFT JOIN public.membership_clinic_scopes mcs ON mcs.membership_id = m.id
      WHERE m.user_id = p_doctor_id
        AND m.organization_id = v_org_id
        AND m.status = 'active'
        AND (
          m.is_primary_owner = TRUE
          OR m.org_authority IN ('primary_owner', 'administrator')
          OR mcs.clinic_id = p_clinic_id
        )
        AND (
          COALESCE(r.can_prescribe, FALSE) = TRUE
          OR LOWER(TRIM(r.name)) IN ('doctor', 'practitioner')
        )
    ) THEN
      RAISE EXCEPTION 'Bad Request: User % is not an active authorized medical practitioner/doctor for clinic %.', p_doctor_id, p_clinic_id
        USING ERRCODE = 'P0003';
    END IF;
  END IF;

  -- -------------------------------------------------------------------------
  -- STEP 7: RESOLVE TIMEZONE, DATE & CLINICAL FEES FROM SERVER SETTINGS
  -- -------------------------------------------------------------------------
  SELECT COALESCE(NULLIF(TRIM(timezone), ''), 'Asia/Kolkata')
  INTO v_timezone
  FROM public.organizations
  WHERE id = v_org_id;

  v_service_date := (NOW() AT TIME ZONE v_timezone)::DATE;
  v_fin_year := public.fn_calculate_financial_year(v_service_date);
  v_token_style := COALESCE(NULLIF(TRIM(v_workflow->>'token_style'), ''), 'T-###');

  IF p_visit_type = 'follow_up' THEN
    v_fee_paise := COALESCE((v_workflow->>'followup_fee')::BIGINT, 15000);
  ELSE
    v_fee_paise := COALESCE((v_workflow->>'consultation_fee')::BIGINT, 30000);
  END IF;

  -- Validate waiver or payment
  IF p_is_fee_waived THEN
    IF p_waiver_reason IS NULL OR TRIM(p_waiver_reason) = '' THEN
      RAISE EXCEPTION 'Bad Request: Waiver reason is mandatory when consultation fee is waived.';
    END IF;
  ELSE
    IF p_payment_method NOT IN ('cash', 'upi') THEN
      RAISE EXCEPTION 'Bad Request: Only cash and upi payment methods are supported.';
    END IF;

    IF p_payment_method = 'cash' THEN
      IF p_tendered_paise IS NULL THEN
        p_tendered_paise := v_fee_paise;
      END IF;

      IF p_tendered_paise < v_fee_paise THEN
        RAISE EXCEPTION 'Bad Request: Cash tendered (% paise) cannot be less than payable amount (% paise).', p_tendered_paise, v_fee_paise;
      END IF;

      v_change_paise := p_tendered_paise - v_fee_paise;
    ELSIF p_payment_method = 'upi' THEN
      IF NOT p_upi_verified_by_staff THEN
        RAISE EXCEPTION 'Bad Request: Receptionist manual UPI payment verification is required.';
      END IF;
      p_tendered_paise := NULL;
      v_change_paise := 0;
    END IF;
  END IF;

  -- -------------------------------------------------------------------------
  -- STEP 8: ATOMIC DAILY TOKEN GENERATION (CANONICAL ADVISORY LOCK PARITY)
  -- Exactly matches Migration 14 fn_assign_encounter_token_and_timestamps lock key
  -- -------------------------------------------------------------------------
  PERFORM pg_advisory_xact_lock(
    hashtext(
      'encounter_token:' ||
      v_org_id::TEXT || ':' ||
      p_clinic_id::TEXT || ':' ||
      v_service_date::TEXT
    )
  );

  SELECT COALESCE(MAX(token_seq), 0) + 1 INTO v_next_token_seq
  FROM public.encounters
  WHERE organization_id = v_org_id
    AND clinic_id = p_clinic_id
    AND service_date = v_service_date;

  v_token_number := 'T-' || LPAD(v_next_token_seq::TEXT, 3, '0');

  -- -------------------------------------------------------------------------
  -- STEP 9: ATOMIC INVOICE NUMBER GENERATION (ROW-LEVEL COUNTER LOCK)
  -- -------------------------------------------------------------------------
  INSERT INTO public.clinic_invoice_counters (
    organization_id, clinic_id, financial_year, last_invoice_seq
  ) VALUES (
    v_org_id, p_clinic_id, v_fin_year, 0
  ) ON CONFLICT (organization_id, clinic_id, financial_year) DO NOTHING;

  UPDATE public.clinic_invoice_counters
  SET last_invoice_seq = last_invoice_seq + 1,
      updated_at = NOW()
  WHERE organization_id = v_org_id
    AND clinic_id = p_clinic_id
    AND financial_year = v_fin_year
  RETURNING last_invoice_seq INTO v_next_inv_seq;

  v_invoice_number := 'INV-' || REPLACE(v_fin_year, '-', '') || '-' || LPAD(v_next_inv_seq::TEXT, 6, '0');

  -- -------------------------------------------------------------------------
  -- STEP 10: INSERT ENCOUNTER (OPD VISIT)
  -- -------------------------------------------------------------------------
  INSERT INTO public.encounters (
    organization_id,
    clinic_id,
    patient_id,
    doctor_id,
    appointment_id,
    service_date,
    token_seq,
    token_number,
    visit_type,
    queue_status,
    status,
    checked_in_at,
    custom_fields
  ) VALUES (
    v_org_id,
    p_clinic_id,
    p_patient_id,
    p_doctor_id,
    p_appointment_id,
    v_service_date,
    v_next_token_seq,
    v_token_number,
    p_visit_type,
    'waiting',
    'in_progress',
    NOW(),
    p_custom_fields
  ) RETURNING id INTO v_encounter_id;

  -- Synchronize appointment status and doctor if appointment-linked
  IF p_appointment_id IS NOT NULL THEN
    UPDATE public.appointments
    SET status = 'checked_in',
        doctor_id = p_doctor_id,
        updated_at = NOW()
    WHERE id = p_appointment_id;
  END IF;

  -- -------------------------------------------------------------------------
  -- STEP 11: INSERT INVOICE & CONSULTATION LINE ITEM
  -- -------------------------------------------------------------------------
  INSERT INTO public.invoices (
    organization_id,
    clinic_id,
    patient_id,
    encounter_id,
    appointment_id,
    invoice_number,
    financial_year,
    invoice_seq,
    invoice_date,
    billing_status,
    payment_status,
    subtotal_paise,
    discount_paise,
    tax_paise,
    total_paise,
    paid_paise,
    refunded_paise,
    net_paid_paise,
    balance_paise,
    is_fee_waived,
    waiver_reason,
    waived_by,
    waived_at,
    idempotency_key,
    request_hash,
    metadata,
    created_by
  ) VALUES (
    v_org_id,
    p_clinic_id,
    p_patient_id,
    v_encounter_id,
    p_appointment_id,
    v_invoice_number,
    v_fin_year,
    v_next_inv_seq,
    v_service_date,
    'open',
    CASE WHEN p_is_fee_waived THEN 'waived' ELSE 'paid' END,
    v_fee_paise,
    CASE WHEN p_is_fee_waived THEN v_fee_paise ELSE 0 END,
    0,
    CASE WHEN p_is_fee_waived THEN 0 ELSE v_fee_paise END,
    CASE WHEN p_is_fee_waived THEN 0 ELSE v_fee_paise END,
    0,
    CASE WHEN p_is_fee_waived THEN 0 ELSE v_fee_paise END,
    0,
    p_is_fee_waived,
    p_waiver_reason,
    CASE WHEN p_is_fee_waived THEN v_caller_id ELSE NULL END,
    CASE WHEN p_is_fee_waived THEN NOW() ELSE NULL END,
    p_idempotency_key,
    p_request_hash,
    jsonb_build_object('consultation_fee_paise', v_fee_paise),
    v_caller_id
  ) RETURNING id INTO v_invoice_id;

  INSERT INTO public.invoice_items (
    invoice_id,
    organization_id,
    clinic_id,
    item_type,
    description,
    quantity,
    unit_price_paise,
    discount_paise,
    tax_paise,
    total_paise,
    is_waived
  ) VALUES (
    v_invoice_id,
    v_org_id,
    p_clinic_id,
    'consultation',
    CASE
      WHEN p_is_fee_waived THEN 'Consultation Fee (Waived)'
      WHEN p_visit_type = 'follow_up' THEN 'Follow-up Consultation Fee'
      ELSE 'New Consultation Fee'
    END,
    1,
    v_fee_paise,
    CASE WHEN p_is_fee_waived THEN v_fee_paise ELSE 0 END,
    0,
    CASE WHEN p_is_fee_waived THEN 0 ELSE v_fee_paise END,
    p_is_fee_waived
  );

  -- -------------------------------------------------------------------------
  -- STEP 12: INSERT PAYMENT RECORD (IF NOT WAIVED)
  -- -------------------------------------------------------------------------
  IF NOT p_is_fee_waived THEN
    INSERT INTO public.payments (
      invoice_id,
      organization_id,
      clinic_id,
      payment_type,
      payment_method,
      amount_paise,
      tendered_paise,
      change_paise,
      transaction_reference,
      upi_verified_by_staff,
      idempotency_key,
      request_hash,
      collected_by
    ) VALUES (
      v_invoice_id,
      v_org_id,
      p_clinic_id,
      'payment',
      p_payment_method,
      v_fee_paise,
      p_tendered_paise,
      v_change_paise,
      p_transaction_reference,
      p_upi_verified_by_staff,
      p_idempotency_key,
      p_request_hash,
      v_caller_id
    ) RETURNING id INTO v_payment_id;
  END IF;

  RETURN jsonb_build_object(
    'success', TRUE,
    'encounter_id', v_encounter_id,
    'token_number', v_token_number,
    'token_seq', v_next_token_seq,
    'invoice_id', v_invoice_id,
    'invoice_number', v_invoice_number,
    'payment_id', v_payment_id,
    'fee_paise', v_fee_paise,
    'is_fee_waived', p_is_fee_waived,
    'change_paise', v_change_paise
  );
END;
$$;

-- ============================================================================
-- 11. ROW LEVEL SECURITY (RLS) POLICIES
-- Uses canonical public.get_user_organization_ids() & public.user_has_clinic_access()
-- ============================================================================

ALTER TABLE public.clinic_invoice_counters ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.invoices ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.invoice_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.payments ENABLE ROW LEVEL SECURITY;

-- Clinic invoice counters: Accessible only to active organization owners/administrators
DROP POLICY IF EXISTS "Tenant admins can view clinic invoice counters" ON public.clinic_invoice_counters;
CREATE POLICY "Tenant admins can view clinic invoice counters"
  ON public.clinic_invoice_counters FOR SELECT
  TO authenticated
  USING (
    organization_id IN (SELECT public.get_user_organization_ids())
    AND EXISTS (
      SELECT 1 FROM public.memberships m
      WHERE m.user_id = auth.uid()
        AND m.organization_id = clinic_invoice_counters.organization_id
        AND m.status = 'active'
        AND (m.is_primary_owner = TRUE OR m.org_authority IN ('primary_owner', 'administrator'))
    )
  );

-- Invoices: Scoped strictly by organization and authorized branch
DROP POLICY IF EXISTS "Tenant members can view invoices" ON public.invoices;
CREATE POLICY "Tenant members can view invoices"
  ON public.invoices FOR SELECT
  TO authenticated
  USING (
    organization_id IN (SELECT public.get_user_organization_ids())
    AND public.user_has_clinic_access(organization_id, clinic_id)
  );

-- Invoice items: Scoped by organization, authorized branch, and verified parent invoice
DROP POLICY IF EXISTS "Tenant members can view invoice items" ON public.invoice_items;
CREATE POLICY "Tenant members can view invoice items"
  ON public.invoice_items FOR SELECT
  TO authenticated
  USING (
    organization_id IN (SELECT public.get_user_organization_ids())
    AND public.user_has_clinic_access(organization_id, clinic_id)
    AND EXISTS (
      SELECT 1 FROM public.invoices i
      WHERE i.id = invoice_items.invoice_id
        AND i.organization_id = invoice_items.organization_id
        AND i.clinic_id = invoice_items.clinic_id
    )
  );

-- Payments: Scoped strictly by organization and authorized branch
DROP POLICY IF EXISTS "Tenant members can view payments" ON public.payments;
CREATE POLICY "Tenant members can view payments"
  ON public.payments FOR SELECT
  TO authenticated
  USING (
    organization_id IN (SELECT public.get_user_organization_ids())
    AND public.user_has_clinic_access(organization_id, clinic_id)
  );

-- ============================================================================
-- 12. SECURITY PRIVILEGE HARDENING (PRINCIPLE OF LEAST PRIVILEGE)
-- Revoke execution from PUBLIC / anon and grant only required execution roles
-- ============================================================================

-- Pure mathematical calculation: available to authenticated users and service_role
REVOKE ALL ON FUNCTION public.fn_calculate_financial_year(DATE) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.fn_calculate_financial_year(DATE) TO authenticated, service_role;

-- Recalculation engine: internal trigger helper, NEVER directly callable by authenticated/anon
REVOKE ALL ON FUNCTION public.fn_recalculate_invoice_totals(UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fn_recalculate_invoice_totals(UUID) TO postgres, service_role;

-- Operational Check-in RPC: callable only by authenticated staff and service_role
REVOKE ALL ON FUNCTION public.fn_checkin_with_upfront_billing(UUID, UUID, UUID, VARCHAR, UUID, BOOLEAN, TEXT, VARCHAR, BIGINT, VARCHAR, BOOLEAN, VARCHAR, VARCHAR, JSONB) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.fn_checkin_with_upfront_billing(UUID, UUID, UUID, VARCHAR, UUID, BOOLEAN, TEXT, VARCHAR, BIGINT, VARCHAR, BOOLEAN, VARCHAR, VARCHAR, JSONB) TO authenticated, service_role;

-- Trigger functions: revoked from public/anon
REVOKE ALL ON FUNCTION public.trg_invoice_items_recalc() FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.trg_payments_recalc() FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.fn_prevent_financial_deletion() FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.fn_validate_invoice_tenant_consistency() FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.fn_validate_clinic_counter_tenant() FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.fn_validate_invoice_item_mutation() FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.fn_prevent_payment_tampering() FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.fn_validate_invoice_voiding() FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.fn_validate_payment_refund() FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.fn_validate_payment_insertion() FROM PUBLIC, anon;

-- ============================================================================
-- 13. DOCUMENTED ROLLBACK PLAN
-- In the event Migration 15 needs to be rolled back:
-- ============================================================================
/*
DROP FUNCTION IF EXISTS public.fn_checkin_with_upfront_billing(UUID, UUID, UUID, VARCHAR, UUID, BOOLEAN, TEXT, VARCHAR, BIGINT, VARCHAR, BOOLEAN, VARCHAR, VARCHAR, JSONB);
DROP TRIGGER IF EXISTS trg_validate_payment_insertion ON public.payments;
DROP FUNCTION IF EXISTS public.fn_validate_payment_insertion();
DROP TRIGGER IF EXISTS trg_validate_payment_refund ON public.payments;
DROP FUNCTION IF EXISTS public.fn_validate_payment_refund();
DROP TRIGGER IF EXISTS trg_validate_invoice_voiding ON public.invoices;
DROP FUNCTION IF EXISTS public.fn_validate_invoice_voiding();
DROP TRIGGER IF EXISTS trg_prevent_payment_tampering ON public.payments;
DROP FUNCTION IF EXISTS public.fn_prevent_payment_tampering();
DROP TRIGGER IF EXISTS trg_validate_invoice_item_mutation ON public.invoice_items;
DROP FUNCTION IF EXISTS public.fn_validate_invoice_item_mutation();
DROP TRIGGER IF EXISTS trg_validate_clinic_counter_tenant ON public.clinic_invoice_counters;
DROP FUNCTION IF EXISTS public.fn_validate_clinic_counter_tenant();
DROP TRIGGER IF EXISTS trg_validate_invoice_tenant_consistency ON public.invoices;
DROP FUNCTION IF EXISTS public.fn_validate_invoice_tenant_consistency();
DROP TRIGGER IF EXISTS trg_prevent_payments_deletion ON public.payments;
DROP TRIGGER IF EXISTS trg_prevent_invoices_deletion ON public.invoices;
DROP FUNCTION IF EXISTS public.fn_prevent_financial_deletion();
DROP TRIGGER IF EXISTS trg_recalc_after_payments ON public.payments;
DROP FUNCTION IF EXISTS public.trg_payments_recalc();
DROP TRIGGER IF EXISTS trg_recalc_after_invoice_items ON public.invoice_items;
DROP FUNCTION IF EXISTS public.trg_invoice_items_recalc();
DROP FUNCTION IF EXISTS public.fn_recalculate_invoice_totals(UUID);
DROP FUNCTION IF EXISTS public.fn_calculate_financial_year(DATE);

DROP TABLE IF EXISTS public.payments CASCADE;
DROP TABLE IF EXISTS public.invoice_items CASCADE;
DROP TABLE IF EXISTS public.invoices CASCADE;
DROP TABLE IF EXISTS public.clinic_invoice_counters CASCADE;

ALTER TABLE public.clinics DROP COLUMN IF EXISTS upi_vpa;
ALTER TABLE public.clinics DROP COLUMN IF EXISTS gstin;
*/
