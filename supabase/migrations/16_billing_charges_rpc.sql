-- ============================================================================
-- Migration 16: Add Charges Transactional RPC & RLS Privilege Alignment
--
-- Objective:
--   1. Resolve "Bad Request: Parent invoice does not exist." on invoice item insertion.
--      Root cause: Trigger fn_validate_invoice_item_mutation() executes
--      SELECT ... FROM public.invoices FOR UPDATE under user RLS without SECURITY DEFINER
--      and without direct UPDATE policies on invoices for staff.
--   2. Author canonical, high-performance transactional RPC: public.fn_add_invoice_charges()
--      with SECURITY DEFINER, strict caller authentication, fail-closed RBAC billing permissions,
--      branch scoping, subscription write-lock verification, module checks, and row locks.
--   3. Strict Idempotency Authorization: Lock and verify parent invoice ownership BEFORE
--      checking or returning an idempotency replay, eliminating cross-clinic data disclosure.
--   4. Re-declare fn_validate_invoice_item_mutation() as SECURITY DEFINER with fixed search_path,
--      enforcing caller authorization (billing.collect, branch scope, subscription, billing module)
--      across all direct INSERT, UPDATE, and DELETE operations, while preserving financial safeguards,
--      audit immutability, and post-payment discount floors.
--   5. Consistent Charge-Category Enforcement:
--      - Widen public.invoice_items.item_type to VARCHAR(50) to prevent truncation of custom IDs.
--      - Validate categories consistently across fn_add_invoice_charges() and direct INSERT/UPDATE.
--      - Support admin-managed settings format (branch overrides and organization-wide categories).
--      - Canonical lowercase normalized category IDs (LOWER(TRIM(...))) matching Healthiva settings convention;
--        reject unknown or inactive categories with exception.
--      - Skip category validation on UPDATE when category is unchanged, guaranteeing historical
--        invoices remain 100% readable, updatable, and printable even when categories are deactivated.
--   6. Complete RLS Audit & Privilege Alignment:
--      - Disallow direct INSERT, UPDATE, or DELETE on public.invoices (created and updated only via RPCs & triggers).
--      - Define fail-closed INSERT, UPDATE, and DELETE policies on public.invoice_items.
--
-- NOTE: Offline migration file for manual review and execution in Supabase SQL Editor.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. SCHEMA UPGRADE: WIDEN item_type TO VARCHAR(50) AND description TO VARCHAR(500)
-- Prevents truncation of valid descriptive custom category IDs (e.g. 'physiotherapy_extended')
-- and detailed clinical procedure descriptions.
-- In PostgreSQL, increasing VARCHAR length is a catalog-only metadata change with zero row lock rewrites.
-- ----------------------------------------------------------------------------
ALTER TABLE public.invoice_items
  ALTER COLUMN item_type TYPE VARCHAR(50),
  ALTER COLUMN description TYPE VARCHAR(500);

-- ----------------------------------------------------------------------------
-- 2. RE-DECLARE fn_validate_invoice_item_mutation WITH SECURITY DEFINER
-- Preserves ALL financial safeguards from Migration 15 with elevated execution
-- context to serialize against parent invoice rows safely.
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.fn_validate_invoice_item_mutation()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_target_org UUID;
  v_target_clinic UUID;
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
  v_sub_status VARCHAR(50);
  v_trial_ends_at TIMESTAMPTZ;
  v_clean_item_type VARCHAR(50);
  v_is_valid_category BOOLEAN := FALSE;
BEGIN
  -- -------------------------------------------------------------------------
  -- BILLING AUTHORIZATION GATE FOR DIRECT AUTHENTICATED MUTATIONS
  -- When executed within an authenticated caller context (auth.uid() IS NOT NULL),
  -- verify that caller possesses billing.collect permission, active branch scope,
  -- unexpired subscription, and enabled billing module across INSERT, UPDATE, DELETE.
  -- -------------------------------------------------------------------------
  IF auth.uid() IS NOT NULL THEN
    IF TG_OP = 'DELETE' THEN
      v_target_org := OLD.organization_id;
      v_target_clinic := OLD.clinic_id;
    ELSE
      v_target_org := NEW.organization_id;
      v_target_clinic := NEW.clinic_id;
    END IF;

    -- A. RBAC & Branch Scope Gate
    IF NOT (
      public.has_permission(auth.uid(), v_target_org, 'billing.collect')
      AND public.user_has_clinic_access(v_target_org, v_target_clinic)
    ) THEN
      RAISE EXCEPTION 'Forbidden: User lacks billing.collect permission or branch scope for clinic %.', v_target_clinic;
    END IF;

    -- B. Subscription Lifecycle Gate (Fail-Closed, 100% unified with fn_add_invoice_charges and fn_checkin_with_upfront_billing)
    SELECT status, trial_ends_at
    INTO v_sub_status, v_trial_ends_at
    FROM public.subscriptions
    WHERE organization_id = v_target_org
    ORDER BY created_at DESC
    LIMIT 1;

    IF v_sub_status IS NULL THEN
      RAISE EXCEPTION 'Payment Required: Clinic does not have an active subscription on file.';
    END IF;

    IF v_sub_status IN ('expired', 'cancelled') THEN
      RAISE EXCEPTION 'Payment Required: Clinic subscription is expired or write-locked. Read-only clinical continuity mode active.';
    END IF;

    IF v_sub_status NOT IN ('active', 'trialing', 'past_due') THEN
      RAISE EXCEPTION 'Payment Required: Clinic subscription status (%) is not authorized for write operations.', v_sub_status;
    END IF;

    IF v_sub_status = 'trialing' AND (v_trial_ends_at IS NULL OR v_trial_ends_at < NOW()) THEN
      RAISE EXCEPTION 'Payment Required: Free trial has expired or trial end date is missing.';
    END IF;

    -- C. Enabled Clinic Module Gate
    IF NOT EXISTS (
      SELECT 1 FROM public.organization_settings os
      WHERE os.organization_id = v_target_org
        AND (os.modules_json->>'billing')::BOOLEAN = TRUE
    ) THEN
      RAISE EXCEPTION 'Forbidden: Billing module is not enabled for this clinic organization.';
    END IF;
  END IF;

  -- -------------------------------------------------------------------------
  -- CHARGE CATEGORY VALIDATION (CONSISTENT WITH fn_add_invoice_charges)
  -- Validates category on INSERT and when item_type changes on UPDATE.
  -- Preserves existing category on UPDATE if unchanged, ensuring historical invoices
  -- remain fully editable and readable even if custom categories are later deactivated.
  -- -------------------------------------------------------------------------
  IF TG_OP = 'INSERT' OR (TG_OP = 'UPDATE' AND NEW.item_type IS DISTINCT FROM OLD.item_type) THEN
    v_clean_item_type := LOWER(TRIM(COALESCE(NEW.item_type, 'procedure')));

    -- 1. Built-in clinical billing categories
    IF v_clean_item_type IN (
      'consultation', 'procedure', 'service', 'medicine', 'investigation', 'lab_test',
      'pharmacy', 'nursing', 'room_charge', 'administrative',
      'tax', 'discount', 'other'
    ) THEN
      v_is_valid_category := TRUE;
    ELSE
      -- 2. Admin-managed custom categories from organization_settings.workflow_json
      SELECT EXISTS (
        SELECT 1
        FROM public.organization_settings os,
             LATERAL jsonb_array_elements(
               COALESCE(
                 CASE
                   WHEN jsonb_typeof(os.workflow_json->'branch_overrides'->NEW.clinic_id::TEXT->'billing_charge_categories') = 'array'
                   THEN os.workflow_json->'branch_overrides'->NEW.clinic_id::TEXT->'billing_charge_categories'
                   WHEN jsonb_typeof(os.workflow_json->'clinic_overrides'->NEW.clinic_id::TEXT->'billing_charge_categories') = 'array'
                   THEN os.workflow_json->'clinic_overrides'->NEW.clinic_id::TEXT->'billing_charge_categories'
                   WHEN jsonb_typeof(os.workflow_json->'billing_charge_categories') = 'array'
                   THEN os.workflow_json->'billing_charge_categories'
                   ELSE '[]'::jsonb
                 END,
                 '[]'::jsonb
               )
             ) AS cat
        WHERE os.organization_id = NEW.organization_id
          AND (
            (
              jsonb_typeof(cat) = 'object'
              AND LOWER(TRIM(COALESCE(cat->>'id', ''))) = v_clean_item_type
              AND COALESCE((cat->>'is_active')::BOOLEAN, TRUE) = TRUE
            )
            OR (
              jsonb_typeof(cat) = 'string'
              AND LOWER(TRIM(trim(both '"' from cat::text))) = v_clean_item_type
            )
          )
      ) INTO v_is_valid_category;
    END IF;

    IF NOT v_is_valid_category THEN
      RAISE EXCEPTION 'Bad Request: Item category "%" is not an active recognized billing category.', NEW.item_type;
    END IF;

    NEW.item_type := v_clean_item_type;
  END IF;

  -- -------------------------------------------------------------------------
  -- OPERATION-SPECIFIC INTEGRITY CHECKS
  -- -------------------------------------------------------------------------
  IF TG_OP = 'INSERT' THEN
    -- 1. Validate quantity, unit price, discount, and tax ceilings
    -- Enforces equivalent financial guards across direct INSERT and the canonical RPC
    IF NEW.quantity IS NULL OR NEW.quantity <= 0 THEN
      RAISE EXCEPTION 'Bad Request: Quantity must be greater than zero.';
    END IF;

    IF NEW.quantity > 10000 THEN
      RAISE EXCEPTION 'Bad Request: Quantity exceeds maximum allowed limit (10,000).';
    END IF;

    IF NEW.unit_price_paise IS NULL OR NEW.unit_price_paise < 0 THEN
      RAISE EXCEPTION 'Bad Request: Unit price cannot be negative.';
    END IF;

    IF NEW.unit_price_paise > 1000000000 THEN -- Maximum 1 Crore INR (10,000,000.00 INR)
      RAISE EXCEPTION 'Bad Request: Unit price exceeds maximum allowed transaction limit.';
    END IF;

    v_gross_charge := ROUND(NEW.unit_price_paise * NEW.quantity)::BIGINT;
    IF NEW.discount_paise IS NULL OR NEW.discount_paise < 0 THEN
      RAISE EXCEPTION 'Bad Request: Discount cannot be negative.';
    END IF;

    IF NEW.discount_paise > v_gross_charge THEN
      RAISE EXCEPTION 'Bad Request: Line-item discount (% paise) cannot exceed gross charge (% paise).',
        NEW.discount_paise, v_gross_charge;
    END IF;

    IF NEW.tax_paise IS NULL OR NEW.tax_paise < 0 THEN
      RAISE EXCEPTION 'Bad Request: Tax cannot be negative.';
    END IF;

    IF NEW.tax_paise > v_gross_charge THEN
      RAISE EXCEPTION 'Bad Request: Tax (% paise) cannot exceed gross charge (% paise).',
        NEW.tax_paise, v_gross_charge;
    END IF;

    IF NEW.tax_paise > 1000000000 THEN -- Maximum 1 Crore INR
      RAISE EXCEPTION 'Bad Request: Tax exceeds maximum allowed transaction limit.';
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

    -- Validate quantity, unit price, discount, and tax ceilings
    -- Enforces equivalent financial guards across direct UPDATE and the canonical RPC
    IF NEW.quantity IS NULL OR NEW.quantity <= 0 THEN
      RAISE EXCEPTION 'Bad Request: Quantity must be greater than zero.';
    END IF;

    IF NEW.quantity > 10000 THEN
      RAISE EXCEPTION 'Bad Request: Quantity exceeds maximum allowed limit (10,000).';
    END IF;

    IF NEW.unit_price_paise IS NULL OR NEW.unit_price_paise < 0 THEN
      RAISE EXCEPTION 'Bad Request: Unit price cannot be negative.';
    END IF;

    IF NEW.unit_price_paise > 1000000000 THEN -- Maximum 1 Crore INR (10,000,000.00 INR)
      RAISE EXCEPTION 'Bad Request: Unit price exceeds maximum allowed transaction limit.';
    END IF;

    v_gross_charge := ROUND(NEW.unit_price_paise * NEW.quantity)::BIGINT;
    IF NEW.discount_paise IS NULL OR NEW.discount_paise < 0 THEN
      RAISE EXCEPTION 'Bad Request: Discount cannot be negative.';
    END IF;

    IF NEW.discount_paise > v_gross_charge THEN
      RAISE EXCEPTION 'Bad Request: Line-item discount (% paise) cannot exceed gross charge (% paise).',
        NEW.discount_paise, v_gross_charge;
    END IF;

    IF NEW.tax_paise IS NULL OR NEW.tax_paise < 0 THEN
      RAISE EXCEPTION 'Bad Request: Tax cannot be negative.';
    END IF;

    IF NEW.tax_paise > v_gross_charge THEN
      RAISE EXCEPTION 'Bad Request: Tax (% paise) cannot exceed gross charge (% paise).',
        NEW.tax_paise, v_gross_charge;
    END IF;

    IF NEW.tax_paise > 1000000000 THEN -- Maximum 1 Crore INR
      RAISE EXCEPTION 'Bad Request: Tax exceeds maximum allowed transaction limit.';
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

-- ----------------------------------------------------------------------------
-- 3. CANONICAL TRANSACTIONAL RPC: fn_add_invoice_charges
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.fn_add_invoice_charges(
  p_clinic_id UUID,
  p_invoice_id UUID,
  p_item_type VARCHAR(50),
  p_description TEXT,
  p_quantity NUMERIC(10, 2),
  p_unit_price_paise BIGINT,
  p_discount_paise BIGINT DEFAULT 0,
  p_tax_paise BIGINT DEFAULT 0,
  p_metadata JSONB DEFAULT '{}'::jsonb,
  p_idempotency_key VARCHAR(100) DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_caller_uid UUID;
  v_org_id UUID;
  v_membership_id UUID;
  v_membership_status VARCHAR(50);
  v_is_primary_owner BOOLEAN;
  v_is_admin BOOLEAN;
  v_user_permissions TEXT[];
  v_sub_status VARCHAR(50);
  v_trial_ends_at TIMESTAMPTZ;
  v_modules_json JSONB;
  v_invoice RECORD;
  v_new_item RECORD;
  v_existing_item RECORD;
  v_updated_invoice RECORD;
  v_gross_charge BIGINT;
  v_line_total BIGINT;
  v_clean_desc TEXT;
  v_clean_idem_key VARCHAR(100);
  v_safe_item_type VARCHAR(50);
  v_safe_qty NUMERIC(10, 2);
  v_safe_unit_price BIGINT;
  v_safe_discount BIGINT;
  v_safe_tax BIGINT;
  v_item_metadata JSONB;
  v_is_valid_category BOOLEAN := FALSE;
BEGIN
  -- -------------------------------------------------------------------------
  -- STEP 1: CALLER AUTHENTICATION
  -- -------------------------------------------------------------------------
  v_caller_uid := auth.uid();
  IF v_caller_uid IS NULL THEN
    RAISE EXCEPTION 'Unauthorized: Caller authentication token required.';
  END IF;

  -- -------------------------------------------------------------------------
  -- STEP 2: VALIDATE TARGET CLINIC AND RESOLVE ORGANIZATION
  -- -------------------------------------------------------------------------
  SELECT c.organization_id INTO v_org_id
  FROM public.clinics c
  WHERE c.id = p_clinic_id AND c.is_active = TRUE;

  IF v_org_id IS NULL THEN
    RAISE EXCEPTION 'Not Found: Target clinic is either inactive or does not exist.';
  END IF;

  -- -------------------------------------------------------------------------
  -- STEP 3: RESOLVE MEMBERSHIP AND EXPLICIT RBAC BILLING PERMISSIONS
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
  WHERE m.user_id = v_caller_uid
    AND m.organization_id = v_org_id;

  IF v_membership_id IS NULL OR v_membership_status <> 'active' THEN
    RAISE EXCEPTION 'Forbidden: Active organization membership required for this clinic.';
  END IF;

  -- Branch scoping and RBAC gate:
  -- Owners and administrators have tenant-wide authority.
  -- Non-admin staff MUST have branch access and 'billing.collect' permission.
  IF NOT (v_is_primary_owner OR v_is_admin) THEN
    IF NOT EXISTS (
      SELECT 1 FROM public.membership_clinic_scopes
      WHERE membership_id = v_membership_id
        AND clinic_id = p_clinic_id
    ) THEN
      RAISE EXCEPTION 'Forbidden: User is not authorized for branch scope %.', p_clinic_id;
    END IF;

    IF NOT ('billing.collect' = ANY(v_user_permissions)) THEN
      RAISE EXCEPTION 'Forbidden: User lacks billing.collect permission to add charges.';
    END IF;
  END IF;

  -- -------------------------------------------------------------------------
  -- STEP 4: SUBSCRIPTION WRITE-LOCK CHECK (FAIL-CLOSED)
  -- -------------------------------------------------------------------------
  SELECT status, trial_ends_at
  INTO v_sub_status, v_trial_ends_at
  FROM public.subscriptions
  WHERE organization_id = v_org_id
  ORDER BY created_at DESC
  LIMIT 1;

  IF v_sub_status IS NULL THEN
    RAISE EXCEPTION 'Payment Required: Clinic does not have an active subscription on file.';
  END IF;

  IF v_sub_status IN ('expired', 'cancelled') THEN
    RAISE EXCEPTION 'Payment Required: Clinic subscription is expired or write-locked. Read-only clinical continuity mode active.';
  END IF;

  IF v_sub_status NOT IN ('active', 'trialing', 'past_due') THEN
    RAISE EXCEPTION 'Payment Required: Clinic subscription status (%) is not authorized for write operations.', v_sub_status;
  END IF;

  IF v_sub_status = 'trialing' AND (v_trial_ends_at IS NULL OR v_trial_ends_at < NOW()) THEN
    RAISE EXCEPTION 'Payment Required: Free trial has expired or trial end date is missing.';
  END IF;

  -- -------------------------------------------------------------------------
  -- STEP 5: ENABLED CLINIC MODULE GATE
  -- -------------------------------------------------------------------------
  SELECT modules_json INTO v_modules_json
  FROM public.organization_settings
  WHERE organization_id = v_org_id;

  IF v_modules_json IS NULL OR NOT (COALESCE((v_modules_json->>'billing')::BOOLEAN, FALSE) = TRUE) THEN
    RAISE EXCEPTION 'Forbidden: Billing module is not enabled for this clinic organization.';
  END IF;

  -- -------------------------------------------------------------------------
  -- STEP 6: INPUT SANITIZATION & MONETARY RANGE VALIDATION
  -- -------------------------------------------------------------------------
  v_clean_desc := TRIM(COALESCE(p_description, ''));
  IF v_clean_desc = '' THEN
    RAISE EXCEPTION 'Bad Request: Item description is required.';
  END IF;

  IF length(v_clean_desc) > 500 THEN
    RAISE EXCEPTION 'Bad Request: Item description cannot exceed 500 characters.';
  END IF;

  v_safe_qty := COALESCE(p_quantity, 1.0);
  IF v_safe_qty <= 0 THEN
    RAISE EXCEPTION 'Bad Request: Quantity must be greater than zero.';
  END IF;

  IF v_safe_qty > 10000 THEN
    RAISE EXCEPTION 'Bad Request: Quantity exceeds maximum allowed limit (10,000).';
  END IF;

  v_safe_unit_price := COALESCE(p_unit_price_paise, 0);
  IF v_safe_unit_price < 0 THEN
    RAISE EXCEPTION 'Bad Request: Unit price cannot be negative.';
  END IF;

  IF v_safe_unit_price > 1000000000 THEN -- Maximum 1 Crore INR (10,000,000.00 INR)
    RAISE EXCEPTION 'Bad Request: Unit price exceeds maximum allowed transaction limit.';
  END IF;

  v_safe_discount := COALESCE(p_discount_paise, 0);
  IF v_safe_discount < 0 THEN
    RAISE EXCEPTION 'Bad Request: Discount cannot be negative.';
  END IF;

  v_gross_charge := ROUND(v_safe_unit_price * v_safe_qty)::BIGINT;
  IF v_safe_discount > v_gross_charge THEN
    RAISE EXCEPTION 'Bad Request: Discount (% paise) cannot exceed gross charge (% paise).',
      v_safe_discount, v_gross_charge;
  END IF;

  v_safe_tax := COALESCE(p_tax_paise, 0);
  IF v_safe_tax < 0 THEN
    RAISE EXCEPTION 'Bad Request: Tax cannot be negative.';
  END IF;

  -- Explicit tax ceiling guard: Tax cannot exceed 100% of the gross charge or the absolute transaction limit (1 Crore INR).
  -- In Indian clinical OPD/healthcare billing, GST is capped between 0% and 28%. An upper bound of 100% of gross charge
  -- provides a bulletproof mathematical safety ceiling preventing BIGINT arithmetic overflow while supporting all legitimate tax scenarios.
  IF v_safe_tax > v_gross_charge THEN
    RAISE EXCEPTION 'Bad Request: Tax (% paise) cannot exceed gross charge (% paise).',
      v_safe_tax, v_gross_charge;
  END IF;

  IF v_safe_tax > 1000000000 THEN -- Maximum 1 Crore INR (10,000,000.00 INR)
    RAISE EXCEPTION 'Bad Request: Tax exceeds maximum allowed transaction limit.';
  END IF;

  -- -------------------------------------------------------------------------
  -- CHARGE CATEGORY VALIDATION & PRESERVATION
  -- Validates item_type against approved standard categories or active custom categories.
  -- Rejects invalid/inactive categories with exception; does NOT silently map to 'other'.
  -- -------------------------------------------------------------------------
  v_safe_item_type := LOWER(TRIM(COALESCE(p_item_type, 'procedure')));

  IF length(v_safe_item_type) > 50 THEN
    RAISE EXCEPTION 'Bad Request: Item category exceeds 50 characters.';
  END IF;

  -- Check standard built-in categories first
  IF v_safe_item_type IN (
    'consultation', 'procedure', 'service', 'medicine', 'investigation', 'lab_test',
    'pharmacy', 'nursing', 'room_charge', 'administrative',
    'tax', 'discount', 'other'
  ) THEN
    v_is_valid_category := TRUE;
  ELSE
    -- Check clinic-specific and organization-wide admin-managed custom categories
    SELECT EXISTS (
      SELECT 1
      FROM public.organization_settings os,
           LATERAL jsonb_array_elements(
             COALESCE(
               CASE
                 WHEN jsonb_typeof(os.workflow_json->'branch_overrides'->p_clinic_id::TEXT->'billing_charge_categories') = 'array'
                 THEN os.workflow_json->'branch_overrides'->p_clinic_id::TEXT->'billing_charge_categories'
                 WHEN jsonb_typeof(os.workflow_json->'clinic_overrides'->p_clinic_id::TEXT->'billing_charge_categories') = 'array'
                 THEN os.workflow_json->'clinic_overrides'->p_clinic_id::TEXT->'billing_charge_categories'
                 WHEN jsonb_typeof(os.workflow_json->'billing_charge_categories') = 'array'
                 THEN os.workflow_json->'billing_charge_categories'
                 ELSE '[]'::jsonb
               END,
               '[]'::jsonb
             )
           ) AS cat
      WHERE os.organization_id = v_org_id
        AND (
          (
            jsonb_typeof(cat) = 'object'
            AND LOWER(TRIM(COALESCE(cat->>'id', ''))) = v_safe_item_type
            AND COALESCE((cat->>'is_active')::BOOLEAN, TRUE) = TRUE
          )
          OR (
            jsonb_typeof(cat) = 'string'
            AND LOWER(TRIM(trim(both '"' from cat::text))) = v_safe_item_type
          )
        )
    ) INTO v_is_valid_category;
  END IF;

  IF NOT v_is_valid_category THEN
    RAISE EXCEPTION 'Bad Request: Item category "%" is not an active recognized billing category.', p_item_type;
  END IF;

  v_line_total := GREATEST(0, (v_gross_charge - v_safe_discount) + v_safe_tax);

  -- -------------------------------------------------------------------------
  -- STEP 7: SERIALIZATION LOCK & INVOICE ROW LOCKING (FOR UPDATE)
  -- Crucial: Lock and verify parent invoice BEFORE checking or returning
  -- idempotency replay to prevent cross-tenant/cross-clinic data disclosure!
  -- -------------------------------------------------------------------------
  v_clean_idem_key := NULLIF(TRIM(COALESCE(p_idempotency_key, '')), '');
  IF v_clean_idem_key IS NOT NULL THEN
    PERFORM pg_advisory_xact_lock(hashtext('idem_charge:' || p_invoice_id::TEXT || ':' || v_clean_idem_key));
  END IF;

  SELECT *
  INTO v_invoice
  FROM public.invoices
  WHERE id = p_invoice_id
  FOR UPDATE;

  IF v_invoice.id IS NULL THEN
    RAISE EXCEPTION 'Not Found: Parent invoice does not exist.';
  END IF;

  IF v_invoice.organization_id <> v_org_id THEN
    RAISE EXCEPTION 'Forbidden: Invoice organization does not match target clinic organization.';
  END IF;

  IF v_invoice.clinic_id <> p_clinic_id THEN
    RAISE EXCEPTION 'Forbidden: Invoice clinic (%) does not match target clinic (%).',
      v_invoice.clinic_id, p_clinic_id;
  END IF;

  -- -------------------------------------------------------------------------
  -- STEP 8: SAFE IDEMPOTENCY REPLAY CHECK (HOLDING ROW LOCK & SCOPE VERIFIED)
  -- -------------------------------------------------------------------------
  IF v_clean_idem_key IS NOT NULL THEN
    SELECT ii.* INTO v_existing_item
    FROM public.invoice_items ii
    WHERE ii.invoice_id = v_invoice.id
      AND (ii.metadata->>'idempotency_key' = v_clean_idem_key);

    IF v_existing_item.id IS NOT NULL THEN
      RETURN jsonb_build_object(
        'success', true,
        'invoice', to_jsonb(v_invoice),
        'item', to_jsonb(v_existing_item),
        'idempotent_replay', true
      );
    END IF;
  END IF;

  -- -------------------------------------------------------------------------
  -- STEP 9: INVOICE STATE VALIDATION FOR NEW CHARGES
  -- -------------------------------------------------------------------------
  IF v_invoice.billing_status <> 'open' THEN
    RAISE EXCEPTION 'Cannot add invoice items to an invoice with status "%".', v_invoice.billing_status;
  END IF;

  -- -------------------------------------------------------------------------
  -- STEP 10: INSERT INVOICE ITEM
  -- -------------------------------------------------------------------------
  v_item_metadata := COALESCE(p_metadata, '{}'::jsonb);
  IF v_clean_idem_key IS NOT NULL THEN
    v_item_metadata := jsonb_set(v_item_metadata, '{idempotency_key}', to_jsonb(v_clean_idem_key));
  END IF;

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
    is_waived,
    metadata
  ) VALUES (
    v_invoice.id,
    v_org_id,
    p_clinic_id,
    v_safe_item_type,
    v_clean_desc,
    v_safe_qty,
    v_safe_unit_price,
    v_safe_discount,
    v_safe_tax,
    v_line_total,
    false,
    v_item_metadata
  )
  RETURNING * INTO v_new_item;

  -- -------------------------------------------------------------------------
  -- STEP 11: FETCH RECALCULATED INVOICE TOTALS (UPDATED BY TRIGGER)
  -- -------------------------------------------------------------------------
  SELECT *
  INTO v_updated_invoice
  FROM public.invoices
  WHERE id = v_invoice.id;

  -- -------------------------------------------------------------------------
  -- STEP 12: RETURN STRICT TYPESCRIPT-COMPATIBLE PAYLOAD
  -- -------------------------------------------------------------------------
  RETURN jsonb_build_object(
    'success', true,
    'invoice', to_jsonb(v_updated_invoice),
    'item', to_jsonb(v_new_item)
  );
END;
$$;

-- ----------------------------------------------------------------------------
-- 4. PERMISSIONS & GRANTS (PRINCIPLE OF LEAST PRIVILEGE)
-- ----------------------------------------------------------------------------
REVOKE ALL ON FUNCTION public.fn_validate_invoice_item_mutation() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.fn_validate_invoice_item_mutation() TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.fn_add_invoice_charges(UUID, UUID, VARCHAR, TEXT, NUMERIC, BIGINT, BIGINT, BIGINT, JSONB, VARCHAR) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.fn_add_invoice_charges(UUID, UUID, VARCHAR, TEXT, NUMERIC, BIGINT, BIGINT, BIGINT, JSONB, VARCHAR) TO authenticated, service_role;

-- ----------------------------------------------------------------------------
-- 5. RLS PRIVILEGE ALIGNMENT (PRESERVE INVOICE IMMUTABILITY & PREVENT DIRECT BYPASS)
-- ----------------------------------------------------------------------------
-- Explicitly drop any direct INSERT, UPDATE, or DELETE policies on public.invoices.
-- Invoices are strictly created and mutated via authorized transactional RPCs (e.g. fn_checkin_with_upfront_billing)
-- and internal calculation triggers (trg_invoice_items_recalc, trg_payments_recalc).
DROP POLICY IF EXISTS "Staff can insert invoices in authorized branch" ON public.invoices;
DROP POLICY IF EXISTS "Staff can update invoices in authorized branch" ON public.invoices;
DROP POLICY IF EXISTS "Staff can delete invoices in authorized branch" ON public.invoices;

-- Disallow unvalidated direct item mutations that bypass billing authorization.
-- Direct table INSERT, UPDATE, and DELETE on public.invoice_items must strictly verify
-- billing.collect, branch access, active subscription, enabled billing module, and open parent invoice.
DROP POLICY IF EXISTS "Staff can insert invoice items in authorized branch" ON public.invoice_items;
CREATE POLICY "Staff can insert invoice items in authorized branch"
ON public.invoice_items
FOR INSERT
TO authenticated
WITH CHECK (
  organization_id IN (SELECT public.get_user_organization_ids())
  AND public.user_has_clinic_access(organization_id, clinic_id)
  AND public.has_permission(auth.uid(), organization_id, 'billing.collect')
  AND EXISTS (
    SELECT 1 FROM public.organization_settings os
    WHERE os.organization_id = invoice_items.organization_id
      AND (os.modules_json->>'billing')::BOOLEAN = TRUE
  )
  AND EXISTS (
    SELECT 1 FROM (
      SELECT s.status, s.trial_ends_at
      FROM public.subscriptions s
      WHERE s.organization_id = invoice_items.organization_id
      ORDER BY s.created_at DESC
      LIMIT 1
    ) latest_sub
    WHERE latest_sub.status IN ('active', 'trialing', 'past_due')
      AND (latest_sub.status <> 'trialing' OR (latest_sub.trial_ends_at IS NOT NULL AND latest_sub.trial_ends_at >= NOW()))
  )
  AND EXISTS (
    SELECT 1 FROM public.invoices inv
    WHERE inv.id = invoice_items.invoice_id
      AND inv.organization_id = invoice_items.organization_id
      AND inv.clinic_id = invoice_items.clinic_id
      AND inv.billing_status = 'open'
  )
);

DROP POLICY IF EXISTS "Staff can update invoice items in authorized branch" ON public.invoice_items;
CREATE POLICY "Staff can update invoice items in authorized branch"
ON public.invoice_items
FOR UPDATE
TO authenticated
USING (
  organization_id IN (SELECT public.get_user_organization_ids())
  AND public.user_has_clinic_access(organization_id, clinic_id)
  AND public.has_permission(auth.uid(), organization_id, 'billing.collect')
  AND EXISTS (
    SELECT 1 FROM public.organization_settings os
    WHERE os.organization_id = invoice_items.organization_id
      AND (os.modules_json->>'billing')::BOOLEAN = TRUE
  )
  AND EXISTS (
    SELECT 1 FROM (
      SELECT s.status, s.trial_ends_at
      FROM public.subscriptions s
      WHERE s.organization_id = invoice_items.organization_id
      ORDER BY s.created_at DESC
      LIMIT 1
    ) latest_sub
    WHERE latest_sub.status IN ('active', 'trialing', 'past_due')
      AND (latest_sub.status <> 'trialing' OR (latest_sub.trial_ends_at IS NOT NULL AND latest_sub.trial_ends_at >= NOW()))
  )
  AND EXISTS (
    SELECT 1 FROM public.invoices inv
    WHERE inv.id = invoice_items.invoice_id
      AND inv.organization_id = invoice_items.organization_id
      AND inv.clinic_id = invoice_items.clinic_id
      AND inv.billing_status = 'open'
  )
)
WITH CHECK (
  organization_id IN (SELECT public.get_user_organization_ids())
  AND public.user_has_clinic_access(organization_id, clinic_id)
  AND public.has_permission(auth.uid(), organization_id, 'billing.collect')
  AND EXISTS (
    SELECT 1 FROM public.organization_settings os
    WHERE os.organization_id = invoice_items.organization_id
      AND (os.modules_json->>'billing')::BOOLEAN = TRUE
  )
  AND EXISTS (
    SELECT 1 FROM (
      SELECT s.status, s.trial_ends_at
      FROM public.subscriptions s
      WHERE s.organization_id = invoice_items.organization_id
      ORDER BY s.created_at DESC
      LIMIT 1
    ) latest_sub
    WHERE latest_sub.status IN ('active', 'trialing', 'past_due')
      AND (latest_sub.status <> 'trialing' OR (latest_sub.trial_ends_at IS NOT NULL AND latest_sub.trial_ends_at >= NOW()))
  )
  AND EXISTS (
    SELECT 1 FROM public.invoices inv
    WHERE inv.id = invoice_items.invoice_id
      AND inv.organization_id = invoice_items.organization_id
      AND inv.clinic_id = invoice_items.clinic_id
      AND inv.billing_status = 'open'
  )
);

DROP POLICY IF EXISTS "Staff can delete invoice items in authorized branch" ON public.invoice_items;
CREATE POLICY "Staff can delete invoice items in authorized branch"
ON public.invoice_items
FOR DELETE
TO authenticated
USING (
  organization_id IN (SELECT public.get_user_organization_ids())
  AND public.user_has_clinic_access(organization_id, clinic_id)
  AND public.has_permission(auth.uid(), organization_id, 'billing.collect')
  AND EXISTS (
    SELECT 1 FROM public.organization_settings os
    WHERE os.organization_id = invoice_items.organization_id
      AND (os.modules_json->>'billing')::BOOLEAN = TRUE
  )
  AND EXISTS (
    SELECT 1 FROM (
      SELECT s.status, s.trial_ends_at
      FROM public.subscriptions s
      WHERE s.organization_id = invoice_items.organization_id
      ORDER BY s.created_at DESC
      LIMIT 1
    ) latest_sub
    WHERE latest_sub.status IN ('active', 'trialing', 'past_due')
      AND (latest_sub.status <> 'trialing' OR (latest_sub.trial_ends_at IS NOT NULL AND latest_sub.trial_ends_at >= NOW()))
  )
  AND EXISTS (
    SELECT 1 FROM public.invoices inv
    WHERE inv.id = invoice_items.invoice_id
      AND inv.organization_id = invoice_items.organization_id
      AND inv.clinic_id = invoice_items.clinic_id
      AND inv.billing_status = 'open'
      AND COALESCE(inv.paid_paise, 0) = 0
  )
);

-- ----------------------------------------------------------------------------
-- 6. INDEX FOR IDEMPOTENCY KEY LOOKUP
-- ----------------------------------------------------------------------------
CREATE INDEX IF NOT EXISTS idx_invoice_items_idempotency
ON public.invoice_items (invoice_id, (metadata->>'idempotency_key'))
WHERE (metadata->>'idempotency_key') IS NOT NULL;

