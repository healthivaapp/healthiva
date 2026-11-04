-- ============================================================================
-- HEALTHIVA CLINIC OS — MIGRATION 18: PAYMENT TRIGGER RLS & TIMEZONE FIX
-- ============================================================================
-- Fixes two issues discovered during live testing of Migrations 16 & 17:
--
-- 1. FIX PAYMENT TRIGGER ROW-LEVEL SECURITY CONTEXT (Issue 1)
--    Problem: fn_validate_payment_insertion() and fn_validate_payment_refund() were
--             declared as SECURITY INVOKER. Under PostgreSQL Row Level Security,
--             executing `SELECT ... FROM public.invoices ... FOR UPDATE` under an
--             authenticated staff role requires an UPDATE RLS policy on invoices.
--             Because invoices has only a SELECT policy for tenant members,
--             PostgreSQL silently filters out the invoice row, causing
--             `v_inv_org_id` to evaluate to NULL and raising:
--             'Bad Request: Target invoice does not exist.' (P0001).
--             Additionally, public.payments lacked an explicit authenticated
--             INSERT RLS policy for direct client insertions.
--    Solution:
--      a) Re-declare fn_validate_payment_insertion() as SECURITY DEFINER with
--         empty search_path (`SET search_path = ''`) and fully-qualified schemas.
--         Note: Special SQL language constructs (COALESCE, GREATEST) are used
--         without schema qualification as they are SQL syntax constructs, not functions.
--      b) Enforce fail-closed caller RBAC (billing.collect / billing.refund), branch
--         scope, active subscription, and billing module checks when auth.uid() IS NOT NULL.
--      c) Re-declare fn_validate_payment_refund() as SECURITY DEFINER with row-lock.
--      d) Add explicit INSERT RLS policy on public.payments for authenticated staff.
--      e) Use NUMERIC variables for payment and refund aggregations to prevent
--         BIGINT overflow on large ledgers, and explicitly filter payment_type = 'refund'.
--
-- 2. FIX APPOINTMENT CONFLICT MESSAGE TIMEZONE FORMATTING (Issue 2)
--    Problem: fn_check_appointment_slot_conflict() formatted conflicting appointment
--             timestamps using `to_char(v_conflict_time, 'YYYY-MM-DD HH24:MI')`.
--             Because PostgreSQL's server session timezone defaults to UTC on cloud
--             hosts, an appointment booked at 12:15 PM IST (06:45 UTC) was displayed
--             in conflict error messages as:
--             'Conflict: Doctor already has an active appointment at 2026-10-30 06:45.'
--    Solution:
--      a) Resolve the clinic organization's configured IANA timezone from
--         public.organizations (with safe validation against pg_catalog.pg_timezone_names
--         and defensive fallback to 'Asia/Kolkata').
--      b) Format the conflict timestamp using `v_conflict_time AT TIME ZONE v_clinic_tz`.
--         Result: 'Conflict: Doctor already has an active appointment at 2026-10-30 12:15.'
-- ============================================================================

-- ============================================================================
-- 1. HARDENED PAYMENT INSERTION TRIGGER (SECURITY DEFINER + CALLER RBAC)
-- ============================================================================

CREATE OR REPLACE FUNCTION public.fn_validate_payment_insertion()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_inv_org_id UUID;
  v_inv_clinic_id UUID;
  v_inv_billing_status VARCHAR(20);
  v_inv_payment_status VARCHAR(20);
  v_inv_total NUMERIC;
  v_actual_paid NUMERIC;
  v_actual_refunded NUMERIC;
  v_actual_net_paid NUMERIC;
  v_live_balance NUMERIC;
  v_sub_status VARCHAR(50);
  v_trial_ends_at TIMESTAMPTZ;
BEGIN
  -- -------------------------------------------------------------------------
  -- STEP 1: DIRECT MUTATION AUTHORIZATION GATE
  -- When executed within an authenticated caller context (auth.uid() IS NOT NULL),
  -- enforce Healthiva's 4-layer access model: Branch Scope, RBAC Permissions,
  -- Subscription Lifecycle, and Enabled Clinic Module.
  -- -------------------------------------------------------------------------
  IF auth.uid() IS NOT NULL THEN
    -- A. Branch Access Gate
    IF NOT public.user_has_clinic_access(NEW.organization_id, NEW.clinic_id) THEN
      RAISE EXCEPTION 'Forbidden: Caller is not authorized for clinic branch %.', NEW.clinic_id
        USING ERRCODE = '42501';
    END IF;

    -- B. RBAC Permission Gate (billing.collect for payments, billing.refund for refunds)
    -- Note: public.has_permission() automatically grants implicit access to Primary Owners & Administrators
    IF NEW.payment_type = 'refund' THEN
      IF NOT public.has_permission(auth.uid(), NEW.organization_id, 'billing.refund') THEN
        RAISE EXCEPTION 'Forbidden: User lacks billing.refund permission.'
          USING ERRCODE = '42501';
      END IF;
    ELSE
      IF NOT public.has_permission(auth.uid(), NEW.organization_id, 'billing.collect') THEN
        RAISE EXCEPTION 'Forbidden: User lacks billing.collect permission.'
          USING ERRCODE = '42501';
      END IF;
    END IF;

    -- C. Subscription Lifecycle Gate (Fail-closed; preserves Read-Only Continuity Mode)
    SELECT status, trial_ends_at
    INTO v_sub_status, v_trial_ends_at
    FROM public.subscriptions
    WHERE organization_id = NEW.organization_id
    ORDER BY created_at DESC
    LIMIT 1;

    IF v_sub_status IS NULL THEN
      RAISE EXCEPTION 'Payment Required: Clinic does not have an active subscription on file.'
        USING ERRCODE = 'P0003';
    END IF;

    IF v_sub_status IN ('expired', 'cancelled') THEN
      RAISE EXCEPTION 'Payment Required: Clinic subscription is expired or write-locked. Read-only clinical continuity mode active.'
        USING ERRCODE = 'P0003';
    END IF;

    IF v_sub_status NOT IN ('active', 'trialing', 'past_due') THEN
      RAISE EXCEPTION 'Payment Required: Clinic subscription status (%) is not authorized for write operations.', v_sub_status
        USING ERRCODE = 'P0003';
    END IF;

    IF v_sub_status = 'trialing' AND (v_trial_ends_at IS NULL OR v_trial_ends_at < NOW()) THEN
      RAISE EXCEPTION 'Payment Required: Free trial has expired or trial end date is missing.'
        USING ERRCODE = 'P0003';
    END IF;

    -- D. Enabled Clinic Module Gate
    IF NOT EXISTS (
      SELECT 1 FROM public.organization_settings os
      WHERE os.organization_id = NEW.organization_id
        AND (os.modules_json->>'billing')::BOOLEAN = TRUE
    ) THEN
      RAISE EXCEPTION 'Forbidden: Billing module is not enabled for this clinic organization.'
        USING ERRCODE = '42501';
    END IF;
  END IF;

  -- -------------------------------------------------------------------------
  -- STEP 2: VALIDATE CLINIC BELONGS TO PAYMENT ORGANIZATION & IS ACTIVE
  -- -------------------------------------------------------------------------
  IF NOT EXISTS (
    SELECT 1 FROM public.clinics
    WHERE id = NEW.clinic_id AND organization_id = NEW.organization_id AND is_active = TRUE
  ) THEN
    RAISE EXCEPTION 'Bad Request: Clinic % does not belong to organization % or is inactive.', NEW.clinic_id, NEW.organization_id
      USING ERRCODE = 'P0001';
  END IF;

  -- -------------------------------------------------------------------------
  -- STEP 3: LOCK PARENT INVOICE ROW FOR UPDATE TO SERIALIZE CONCURRENT PAYMENTS
  -- Executed with SECURITY DEFINER privileges to prevent RLS hiding rows under FOR UPDATE
  -- -------------------------------------------------------------------------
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

  -- -------------------------------------------------------------------------
  -- STEP 4: STATE-SPECIFIC FINANCIAL VALIDATIONS FOR PAYMENTS VS REFUNDS
  -- -------------------------------------------------------------------------
  IF NEW.payment_type = 'payment' THEN
    IF v_inv_billing_status = 'voided' THEN
      RAISE EXCEPTION 'Bad Request: Cannot post payment to a voided invoice.' USING ERRCODE = 'P0004';
    END IF;
    IF v_inv_billing_status = 'closed' THEN
      RAISE EXCEPTION 'Bad Request: Cannot post payment to a closed invoice.' USING ERRCODE = 'P0004';
    END IF;

    -- Positive amount validation
    IF NEW.amount_paise IS NULL OR NEW.amount_paise <= 0 THEN
      RAISE EXCEPTION 'Bad Request: Payment amount must be greater than zero.' USING ERRCODE = 'P0001';
    END IF;

    -- Financial overflow guard (1 billion INR = 100,000,000,000 paise)
    IF NEW.amount_paise > 100000000000 THEN
      RAISE EXCEPTION 'Bad Request: Payment amount exceeds maximum permissible threshold (1,000,000,000.00 INR).'
        USING ERRCODE = 'P0001';
    END IF;

    -- Live recalculation of collected funds in arbitrary precision NUMERIC while holding row lock
    SELECT
      COALESCE(SUM(CASE WHEN payment_type = 'payment' THEN amount_paise ELSE 0 END), 0),
      COALESCE(SUM(CASE WHEN payment_type = 'refund' THEN amount_paise ELSE 0 END), 0)
    INTO
      v_actual_paid,
      v_actual_refunded
    FROM public.payments
    WHERE invoice_id = NEW.invoice_id;

    v_actual_net_paid := GREATEST(0::NUMERIC, v_actual_paid - v_actual_refunded);
    v_live_balance := GREATEST(0::NUMERIC, v_inv_total - v_actual_net_paid);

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

    IF NEW.amount_paise IS NULL OR NEW.amount_paise <= 0 THEN
      RAISE EXCEPTION 'Bad Request: Refund amount must be greater than zero.' USING ERRCODE = 'P0001';
    END IF;

    IF NEW.amount_paise > 100000000000 THEN
      RAISE EXCEPTION 'Bad Request: Refund amount exceeds maximum permissible threshold.' USING ERRCODE = 'P0001';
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
-- 2. HARDENED PAYMENT REFUND TRIGGER (SECURITY DEFINER + ROW LOCK)
-- ============================================================================

CREATE OR REPLACE FUNCTION public.fn_validate_payment_refund()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_parent_amount NUMERIC;
  v_parent_inv_id UUID;
  v_parent_org_id UUID;
  v_parent_clinic_id UUID;
  v_parent_type VARCHAR(20);
  v_already_refunded NUMERIC;
BEGIN
  IF NEW.payment_type = 'refund' THEN
    IF NEW.parent_payment_id IS NULL THEN
      RAISE EXCEPTION 'Bad Request: Refund must reference a valid parent payment.' USING ERRCODE = 'P0004';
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
      RAISE EXCEPTION 'Bad Request: Parent payment not found.' USING ERRCODE = 'P0001';
    END IF;

    -- 2. Require parent record to be an original payment, not another refund
    IF v_parent_type <> 'payment' THEN
      RAISE EXCEPTION 'Bad Request: Cannot issue a refund against a refund record.' USING ERRCODE = 'P0004';
    END IF;

    -- 3. Verify parent payment and refund belong to the same invoice, organization, and clinic
    IF NEW.invoice_id <> v_parent_inv_id OR
       NEW.organization_id <> v_parent_org_id OR
       NEW.clinic_id <> v_parent_clinic_id THEN
      RAISE EXCEPTION 'Bad Request: Refund organization, clinic, and invoice must strictly match parent payment.' USING ERRCODE = 'P0001';
    END IF;

    -- 4. Sum existing refunds against this parent payment using arbitrary-precision NUMERIC
    -- Explicitly filters payment_type = 'refund' for strict schema and ledger consistency
    SELECT COALESCE(SUM(amount_paise), 0) INTO v_already_refunded
    FROM public.payments
    WHERE parent_payment_id = NEW.parent_payment_id
      AND payment_type = 'refund'
      AND id <> COALESCE(NEW.id, '00000000-0000-0000-0000-000000000000'::UUID);

    IF (v_already_refunded + NEW.amount_paise) > v_parent_amount THEN
      RAISE EXCEPTION 'Refund amount (% paise) exceeds remaining refundable balance (% paise).',
        NEW.amount_paise, (v_parent_amount - v_already_refunded)
        USING ERRCODE = 'P0004';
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
-- 3. ROW LEVEL SECURITY (RLS) POLICIES FOR PAYMENTS
-- ============================================================================

-- Ensure Row Level Security is enabled on public.payments
ALTER TABLE public.payments ENABLE ROW LEVEL SECURITY;

-- Ensure authenticated staff can insert payments into authorized branches
DROP POLICY IF EXISTS "Tenant members can insert payments" ON public.payments;
CREATE POLICY "Tenant members can insert payments"
  ON public.payments FOR INSERT
  TO authenticated
  WITH CHECK (
    organization_id IN (SELECT public.get_user_organization_ids())
    AND public.user_has_clinic_access(organization_id, clinic_id)
  );

-- Re-assert canonical SELECT policy for payments
DROP POLICY IF EXISTS "Tenant members can view payments" ON public.payments;
CREATE POLICY "Tenant members can view payments"
  ON public.payments FOR SELECT
  TO authenticated
  USING (
    organization_id IN (SELECT public.get_user_organization_ids())
    AND public.user_has_clinic_access(organization_id, clinic_id)
  );

-- Function execution privilege hardening
REVOKE ALL ON FUNCTION public.fn_validate_payment_insertion() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.fn_validate_payment_insertion() TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.fn_validate_payment_refund() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.fn_validate_payment_refund() TO authenticated, service_role;

ALTER FUNCTION public.fn_validate_payment_insertion() OWNER TO postgres;
ALTER FUNCTION public.fn_validate_payment_refund() OWNER TO postgres;

-- ============================================================================
-- ============================================================================
-- 4. RECALCULATION ENGINE TRIGGER SECURITY HARDENING (SECURITY DEFINER)
-- Hardens the internal triggers that recalculate invoice totals upon payment and
-- invoice item mutations.
--
-- Why this is required:
-- Migration 15 line 1622 revoked execute on public.fn_recalculate_invoice_totals(UUID)
-- from authenticated/anon to prevent external RPC execution. However, the after-mutation
-- triggers (trg_recalc_after_payments and trg_recalc_after_invoice_items) were declared
-- as SECURITY INVOKER. When an authenticated receptionist mutates a payment or item,
-- the trigger runs under the receptionist's session context and is denied permission to
-- call fn_recalculate_invoice_totals.
--
-- Security Design:
-- 1. We DO NOT grant authenticated direct execute rights on fn_recalculate_invoice_totals(UUID).
--    It remains strictly private and protected against direct client RPC invocation.
-- 2. We re-declare the trigger functions (trg_payments_recalc and trg_invoice_items_recalc)
--    as SECURITY DEFINER with empty search_path (SET search_path = '').
-- 3. We explicitly set the owner of both functions to postgres (the superuser role that
--    already possesses execute permissions on fn_recalculate_invoice_totals).
-- 4. When fired by database mutations, the trigger switches execution context to postgres.
-- 5. External clients cannot invoke trigger functions directly as they return type TRIGGER.
-- ============================================================================

-- Hardened payments recalculation trigger function (SECURITY DEFINER)
CREATE OR REPLACE FUNCTION public.trg_payments_recalc()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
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

ALTER FUNCTION public.trg_payments_recalc() OWNER TO postgres;
REVOKE ALL ON FUNCTION public.trg_payments_recalc() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.trg_payments_recalc() TO authenticated, service_role;

-- Hardened invoice items recalculation trigger function (SECURITY DEFINER)
CREATE OR REPLACE FUNCTION public.trg_invoice_items_recalc()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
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

ALTER FUNCTION public.trg_invoice_items_recalc() OWNER TO postgres;
REVOKE ALL ON FUNCTION public.trg_invoice_items_recalc() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.trg_invoice_items_recalc() TO authenticated, service_role;

-- ============================================================================
-- 5. TIMEZONE-AWARE APPOINTMENT SLOT CONFLICT DETECTION RPC
-- Resolves clinic organization timezone from public.organizations and displays
-- conflicting appointment times in local clinic time instead of UTC.
-- ============================================================================

CREATE OR REPLACE FUNCTION public.fn_check_appointment_slot_conflict(
  p_clinic_id UUID,
  p_doctor_id UUID,
  p_scheduled_at TIMESTAMPTZ,
  p_duration_minutes INT DEFAULT NULL,
  p_exclude_appointment_id UUID DEFAULT NULL,
  p_custom_fields JSONB DEFAULT NULL
)
RETURNS TABLE (
  has_conflict BOOLEAN,
  conflicting_appointment_id UUID,
  conflicting_scheduled_at TIMESTAMPTZ,
  conflict_reason TEXT
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_caller_id UUID;
  v_org_id UUID;
  v_clinic_tz VARCHAR(50);
  v_membership_id UUID;
  v_is_primary_owner BOOLEAN;
  v_is_admin BOOLEAN;
  v_configured_duration INT;
  v_effective_duration INT;
  v_requested_start TIMESTAMPTZ;
  v_requested_end TIMESTAMPTZ;
  v_conflict_id UUID;
  v_conflict_time TIMESTAMPTZ;
BEGIN
  -- 1. Caller Authentication
  v_caller_id := auth.uid();
  IF v_caller_id IS NULL THEN
    RAISE EXCEPTION 'Unauthorized: Caller authentication token required.';
  END IF;

  -- 2. Input Validation
  IF p_clinic_id IS NULL THEN
    RAISE EXCEPTION 'Bad Request: clinic_id is required.';
  END IF;

  IF p_scheduled_at IS NULL THEN
    RAISE EXCEPTION 'Bad Request: scheduled_at timestamp is required.';
  END IF;

  -- Explicit duration validation: strictly reject invalid non-null durations
  IF p_duration_minutes IS NOT NULL AND (p_duration_minutes <= 0 OR p_duration_minutes > 1440) THEN
    RAISE EXCEPTION 'Bad Request: duration_minutes must be between 1 and 1440 minutes (24 hours).';
  END IF;

  -- 3. Tenant scoping, clinic validation, timezone resolution & branch authorization check
  -- Authenticate and authorize caller BEFORE checking unassigned doctor
  -- to prevent unauthorized callers from discovering clinic existence or appointment schedules!
  SELECT
    c.organization_id,
    CASE
      WHEN EXISTS (SELECT 1 FROM pg_catalog.pg_timezone_names WHERE name = o.timezone) THEN o.timezone
      ELSE 'Asia/Kolkata'
    END
  INTO
    v_org_id,
    v_clinic_tz
  FROM public.clinics c
  JOIN public.organizations o ON o.id = c.organization_id
  WHERE c.id = p_clinic_id AND c.is_active = TRUE;

  IF v_org_id IS NULL THEN
    RAISE EXCEPTION 'Not Found: Target clinic is inactive or does not exist.';
  END IF;

  SELECT m.id, m.is_primary_owner, (m.org_authority IN ('primary_owner', 'administrator'))
  INTO v_membership_id, v_is_primary_owner, v_is_admin
  FROM public.memberships m
  WHERE m.user_id = v_caller_id
    AND m.organization_id = v_org_id
    AND m.status = 'active';

  IF v_membership_id IS NULL THEN
    RAISE EXCEPTION 'Forbidden: Active membership required in clinic organization.';
  END IF;

  IF NOT (v_is_primary_owner OR v_is_admin) THEN
    IF NOT EXISTS (
      SELECT 1 FROM public.membership_clinic_scopes
      WHERE membership_id = v_membership_id
        AND clinic_id = p_clinic_id
    ) THEN
      RAISE EXCEPTION 'Forbidden: Caller is not authorized for clinic branch %.', p_clinic_id;
    END IF;

    -- Appointment RBAC Permission Gate:
    -- Scheduling or checking availability requires 'patient.register' OR 'queue.manage'
    IF NOT (
      public.has_permission(v_caller_id, v_org_id, 'patient.register')
      OR public.has_permission(v_caller_id, v_org_id, 'queue.manage')
    ) THEN
      RAISE EXCEPTION 'Forbidden: User lacks patient.register or queue.manage permission to schedule appointments.';
    END IF;
  END IF;

  -- 4. Check for unassigned doctor:
  -- Only reached AFTER clinic existence, caller membership, branch scope, and RBAC permissions are verified!
  IF p_doctor_id IS NULL THEN
    RETURN QUERY SELECT FALSE, NULL::UUID, NULL::TIMESTAMPTZ, 'No doctor assigned'::TEXT;
    RETURN;
  END IF;

  -- 5. Validate that target doctor satisfies:
  -- A. Administrative Authorization: Active organization membership & branch scope
  -- B. Clinical Eligibility: Prescribing role or medical council registration (MANDATORY FOR ALL, INCLUDING OWNERS/ADMINS)
  IF NOT EXISTS (
    SELECT 1 FROM public.memberships m
    WHERE m.user_id = p_doctor_id
      AND m.organization_id = v_org_id
      AND m.status = 'active'
      -- Dimension A: Branch Scope (Owners/admins have tenant-wide branch access, staff require explicit scope)
      AND (
        m.is_primary_owner = TRUE
        OR m.org_authority IN ('primary_owner', 'administrator')
        OR EXISTS (
          SELECT 1 FROM public.membership_clinic_scopes mcs
          WHERE mcs.membership_id = m.id AND mcs.clinic_id = p_clinic_id
        )
      )
      -- Dimension B: Clinical Eligibility (Applies to EVERY user, including primary owners & administrators)
      AND (
        EXISTS (
          SELECT 1 FROM public.membership_roles mr
          JOIN public.roles r ON r.id = mr.role_id
          WHERE mr.membership_id = m.id
            AND (
              COALESCE(r.can_prescribe, FALSE) = TRUE
              OR LOWER(TRIM(COALESCE(r.name, ''))) IN ('doctor', 'practitioner')
            )
        )
        OR EXISTS (
          SELECT 1 FROM public.profiles p
          WHERE p.id = p_doctor_id
            AND p.doctor_reg_no IS NOT NULL
            AND TRIM(p.doctor_reg_no) <> ''
        )
      )
  ) THEN
    RAISE EXCEPTION 'Bad Request: User % is not an active authorized medical practitioner/doctor for clinic %.', p_doctor_id, p_clinic_id
      USING ERRCODE = 'P0003';
  END IF;

  -- 6. Authoritative duration resolution for requested slot (Same precedence as trigger):
  -- 1. If explicit duration supplied (1 to 1440 minutes, INCLUDING 15), preserve it.
  -- 2. ONLY if p_duration_minutes IS NULL was duration omitted by caller.
  --    In that case, resolve from p_custom_fields -> organization_settings -> fallback 15.
  IF p_duration_minutes IS NOT NULL THEN
    v_effective_duration := p_duration_minutes;
  ELSE
    -- Check p_custom_fields for 'duration_minutes' or 'duration'
    IF p_custom_fields IS NOT NULL THEN
      IF p_custom_fields ? 'duration_minutes'
         AND (p_custom_fields->>'duration_minutes') ~ '^[0-9]+$'
         AND (p_custom_fields->>'duration_minutes')::INT BETWEEN 1 AND 1440 THEN
        v_configured_duration := (p_custom_fields->>'duration_minutes')::INT;
      ELSIF p_custom_fields ? 'duration'
         AND (p_custom_fields->>'duration') ~ '^[0-9]+$'
         AND (p_custom_fields->>'duration')::INT BETWEEN 1 AND 1440 THEN
        v_configured_duration := (p_custom_fields->>'duration')::INT;
      END IF;
    END IF;

    -- Check organization_settings workflow_json
    IF v_configured_duration IS NULL THEN
      SELECT CASE
        WHEN os.workflow_json ? 'appointment_duration_minutes'
             AND (os.workflow_json->>'appointment_duration_minutes') ~ '^[0-9]+$'
             AND (os.workflow_json->>'appointment_duration_minutes')::INT BETWEEN 1 AND 1440
        THEN (os.workflow_json->>'appointment_duration_minutes')::INT
        WHEN os.workflow_json ? 'slot_duration_minutes'
             AND (os.workflow_json->>'slot_duration_minutes') ~ '^[0-9]+$'
             AND (os.workflow_json->>'slot_duration_minutes')::INT BETWEEN 1 AND 1440
        THEN (os.workflow_json->>'slot_duration_minutes')::INT
        ELSE NULL
      END INTO v_configured_duration
      FROM public.organization_settings os
      WHERE os.organization_id = v_org_id;
    END IF;

    -- If rescheduling an existing appointment and duration was omitted, fallback to appointment's duration
    IF v_configured_duration IS NULL AND p_exclude_appointment_id IS NOT NULL THEN
      SELECT a.duration_minutes INTO v_configured_duration
      FROM public.appointments a
      WHERE a.id = p_exclude_appointment_id;
    END IF;

    v_effective_duration := COALESCE(v_configured_duration, 15);
  END IF;

  IF v_effective_duration > 1440 THEN
    RAISE EXCEPTION 'Bad Request: duration_minutes cannot exceed 24 hours (1440 minutes).';
  END IF;

  -- 7. Calculate requested interval
  v_requested_start := p_scheduled_at;
  v_requested_end := p_scheduled_at + (v_effective_duration || ' minutes')::INTERVAL;

  -- 8. Query for overlapping active appointments using each existing appointment's persisted duration
  SELECT
    a.id,
    a.scheduled_at
  INTO
    v_conflict_id,
    v_conflict_time
  FROM public.appointments a
  WHERE a.clinic_id = p_clinic_id
    AND a.doctor_id = p_doctor_id
    AND a.status NOT IN ('cancelled', 'no_show')
    AND (p_exclude_appointment_id IS NULL OR a.id <> p_exclude_appointment_id)
    AND a.scheduled_at < v_requested_end
    AND (a.scheduled_at + (a.duration_minutes || ' minutes')::INTERVAL) > v_requested_start
  ORDER BY a.scheduled_at ASC
  LIMIT 1;

  -- 9. Return formatted conflict in local clinic timezone
  IF v_conflict_id IS NOT NULL THEN
    RETURN QUERY SELECT
      TRUE,
      v_conflict_id,
      v_conflict_time,
      format(
        'Conflict: Doctor already has an active appointment at %s.',
        to_char(v_conflict_time AT TIME ZONE COALESCE(v_clinic_tz, 'Asia/Kolkata'), 'YYYY-MM-DD HH24:MI')
      );
  ELSE
    RETURN QUERY SELECT FALSE, NULL::UUID, NULL::TIMESTAMPTZ, 'Slot available'::TEXT;
  END IF;
END;
$$;

-- Permissions and grants for conflict check RPC
REVOKE ALL ON FUNCTION public.fn_check_appointment_slot_conflict(UUID, UUID, TIMESTAMPTZ, INT, UUID, JSONB) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.fn_check_appointment_slot_conflict(UUID, UUID, TIMESTAMPTZ, INT, UUID, JSONB) TO authenticated, service_role;

ALTER FUNCTION public.fn_check_appointment_slot_conflict(UUID, UUID, TIMESTAMPTZ, INT, UUID, JSONB) OWNER TO postgres;

-- ============================================================================
-- 6. DOCUMENTED ROLLBACK PLAN
-- In the event Migration 18 needs to be reverted to Migration 15/17 state:
-- ============================================================================
/*
-- 1. Revert public.payments INSERT policy
DROP POLICY IF EXISTS "Tenant members can insert payments" ON public.payments;

-- 2. To rollback triggers and RPCs to Migration 15/17:
--    Re-execute the corresponding sections of 15_billing_and_receipts_foundation.sql
--    and 17_appointment_slot_concurrency.sql in Supabase SQL editor.
*/
