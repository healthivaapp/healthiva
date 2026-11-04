-- ============================================================================
-- HEALTHIVA CLINIC OS — MIGRATION 20: EMERGENCY BOOKING CHARGE & PERSISTENCE
-- ============================================================================
-- Objective:
--   1. Add / verify `is_emergency BOOLEAN NOT NULL DEFAULT FALSE` on `public.encounters`:
--      - Guarantees column exists with type BOOLEAN, NOT NULL, DEFAULT FALSE.
--      - Preserves existing emergency values if column already exists.
--      - Safely backfills historical rows to FALSE without altering existing data.
--   2. Drop the legacy 15-parameter function overload from Migration 19.
--   3. Create authoritative 16-parameter atomic check-in RPC:
--      `public.fn_checkin_with_upfront_billing(..., p_is_emergency BOOLEAN DEFAULT FALSE)`
--   4. Preserve 100% of Migration 19 subscription lifecycle gates:
--      - Permits: active, trialing, past_due
--      - Rejects: missing subscription, expired, cancelled, trial end null/passed
--   5. Authoritative server-side fee resolution inside transactional RPC:
--      - When `p_is_emergency = TRUE` -> charges `workflow_json.emergency_fee` (default 50,000 paise / ₹500).
--      - When `p_is_emergency = FALSE` & `p_visit_type = 'follow_up'` -> `workflow_json.followup_fee` (15,000 paise / ₹150).
--      - When `p_is_emergency = FALSE` & `p_visit_type != 'follow_up'` -> `workflow_json.consultation_fee` (30,000 paise / ₹300).
--   6. Item description in `public.invoice_items`:
--      - Emergency + waived: 'Waived Emergency Consultation Fee'
--      - Emergency + not waived: 'Emergency Consultation Fee'
--      - Follow-up + waived: 'Consultation Fee (Waived)' (preserves Migration 19)
--      - Follow-up + not waived: 'Follow-up Consultation Fee'
--      - New Case + waived: 'Consultation Fee (Waived)' (preserves Migration 19)
--      - New Case + not waived: 'New Consultation Fee'
--   7. Store `is_emergency` in `public.invoices.metadata` and `public.encounters.is_emergency`.
--   8. Hardened with SECURITY DEFINER, search_path = '', postgres ownership,
--      restricted execution grants, and PostgREST schema-cache reload notification.
-- ============================================================================

-- ============================================================================
-- 1. ADD / VERIFY COLUMN PUBLIC.ENCOUNTERS.IS_EMERGENCY
-- Guarantees:
--   - Column exists with type BOOLEAN
--   - Column is NOT NULL
--   - Default is FALSE
--   - Existing TRUE/FALSE values are never overwritten
--   - Historical NULL values are safely backfilled to FALSE
-- ============================================================================
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'encounters'
      AND column_name = 'is_emergency'
  ) THEN
    ALTER TABLE public.encounters
      ADD COLUMN is_emergency BOOLEAN NOT NULL DEFAULT FALSE;
  ELSE
    -- Column already exists: ensure type is boolean
    ALTER TABLE public.encounters
      ALTER COLUMN is_emergency TYPE BOOLEAN USING is_emergency::BOOLEAN;

    -- Backfill any unexpected NULL values without altering existing TRUE or FALSE values
    UPDATE public.encounters
    SET is_emergency = FALSE
    WHERE is_emergency IS NULL;

    -- Enforce DEFAULT FALSE
    ALTER TABLE public.encounters
      ALTER COLUMN is_emergency SET DEFAULT FALSE;

    -- Enforce NOT NULL
    ALTER TABLE public.encounters
      ALTER COLUMN is_emergency SET NOT NULL;
  END IF;
END $$;

-- ============================================================================
-- 2. DROP LEGACY 15-PARAMETER FUNCTION OVERLOAD
-- Prevents PostgreSQL ambiguous function resolution when called with default arguments.
-- ============================================================================
DROP FUNCTION IF EXISTS public.fn_checkin_with_upfront_billing(
  UUID, UUID, UUID, VARCHAR, UUID, BOOLEAN, TEXT, VARCHAR, BIGINT, VARCHAR, BOOLEAN, VARCHAR, VARCHAR, JSONB, UUID
);

-- ============================================================================
-- 3. CREATE AUTHORITATIVE 16-PARAMETER ATOMIC CHECK-IN RPC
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
  p_custom_fields JSONB DEFAULT '{}'::jsonb,
  p_form_version_id UUID DEFAULT NULL,
  p_is_emergency BOOLEAN DEFAULT FALSE
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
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
  v_form_version_id UUID;
  v_invoice_id UUID;
  v_payment_id UUID;
  v_change_paise BIGINT := 0;
  v_orig_fee_paise BIGINT;
  v_existing_invoice RECORD;
  v_appt_doctor_id UUID;
  v_is_emergency BOOLEAN := COALESCE(p_is_emergency, FALSE);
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
  -- STEP 4: CHECK SUBSCRIPTION WRITE-LOCK & MODULE TOGGLES
  -- Exact preservation of Migration 19 4-layer access validation rules:
  --   Permits: active, trialing, past_due
  --   Rejects: missing subscription, expired, cancelled, trial end null/passed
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

  -- Canonical write-lock enforcement: expired and cancelled lock writes
  IF v_sub_status IN ('expired', 'cancelled') THEN
    RAISE EXCEPTION 'Payment Required: Clinic subscription is expired or write-locked.';
  END IF;

  IF v_sub_status NOT IN ('active', 'trialing', 'past_due') THEN
    RAISE EXCEPTION 'Payment Required: Clinic subscription status (%) is not authorized for write operations.', v_sub_status;
  END IF;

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
  -- -------------------------------------------------------------------------
  SELECT * INTO v_existing_invoice
  FROM public.invoices
  WHERE clinic_id = p_clinic_id AND idempotency_key = p_idempotency_key;

  IF v_existing_invoice.id IS NOT NULL THEN
    IF v_existing_invoice.request_hash IS DISTINCT FROM p_request_hash THEN
      RAISE EXCEPTION 'Conflict: Idempotency key reused with different request payload.';
    END IF;

    SELECT id, token_number, token_seq, form_version_id, is_emergency
    INTO v_encounter_id, v_token_number, v_next_token_seq, v_form_version_id, v_is_emergency
    FROM public.encounters
    WHERE id = v_existing_invoice.encounter_id;

    -- Durable resolution of original check-in consultation fee:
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
      'change_paise', v_change_paise,
      'form_version_id', v_form_version_id,
      'is_emergency', COALESCE(v_is_emergency, (v_existing_invoice.metadata->>'is_emergency')::BOOLEAN, FALSE)
    );
  END IF;

  -- -------------------------------------------------------------------------
  -- STEP 6: VALIDATE VISIT TYPE, PATIENT, APPOINTMENT & DOCTOR AUTHORIZATION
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

  -- Appointment validation and doctor inheritance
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

    IF p_visit_type = 'walk_in' THEN
      p_visit_type := 'appointment';
    END IF;

    IF p_doctor_id IS NULL AND v_appt_doctor_id IS NOT NULL THEN
      p_doctor_id := v_appt_doctor_id;
    END IF;
  END IF;

  -- Validate doctor authorization if doctor_id is present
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
  -- STEP 6b: VALIDATE ENCOUNTER FORM VERSION SNAPSHOT INTEGRITY (IF PROVIDED)
  -- -------------------------------------------------------------------------
  IF p_form_version_id IS NOT NULL THEN
    IF NOT EXISTS (
      SELECT 1
      FROM public.form_version_snapshots fvs
      JOIN public.form_definitions fd ON fd.id = fvs.form_definition_id
      WHERE fvs.id = p_form_version_id
        AND fvs.organization_id = v_org_id
        AND fd.organization_id = v_org_id
        AND fd.entity_type = 'encounter'
    ) THEN
      RAISE EXCEPTION 'Bad Request: Invalid form_version_id "%". Snapshot does not exist, belongs to another organization, or is not an encounter form.', p_form_version_id
        USING ERRCODE = 'P0002';
    END IF;
  END IF;

  -- -------------------------------------------------------------------------
  -- STEP 7: RESOLVE TIMEZONE, DATE & CLINICAL FEES FROM SERVER SETTINGS
  -- Priority:
  --   1. p_is_emergency = TRUE    -> workflow_json.emergency_fee (default 50000 paise / ₹500)
  --   2. p_visit_type = follow_up -> workflow_json.followup_fee (default 15000 paise / ₹150)
  --   3. otherwise                -> workflow_json.consultation_fee (default 30000 paise / ₹300)
  -- -------------------------------------------------------------------------
  SELECT COALESCE(NULLIF(TRIM(timezone), ''), 'Asia/Kolkata')
  INTO v_timezone
  FROM public.organizations
  WHERE id = v_org_id;

  v_service_date := (NOW() AT TIME ZONE v_timezone)::DATE;
  v_fin_year := public.fn_calculate_financial_year(v_service_date);
  v_token_style := COALESCE(NULLIF(TRIM(v_workflow->>'token_style'), ''), 'T-###');

  IF v_is_emergency THEN
    v_fee_paise := COALESCE((v_workflow->>'emergency_fee')::BIGINT, 50000);
  ELSIF p_visit_type = 'follow_up' THEN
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
  -- STEP 10: ATOMIC ENCOUNTER INSERTION (WITH IS_EMERGENCY AND FORM_VERSION_ID)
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
    custom_fields,
    form_version_id,
    is_emergency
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
    p_custom_fields,
    p_form_version_id,
    v_is_emergency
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
  -- Item description logic per specifications:
  --   Emergency + waived: 'Waived Emergency Consultation Fee'
  --   Emergency + not waived: 'Emergency Consultation Fee'
  --   Follow-up + waived: 'Consultation Fee (Waived)' (preserves Migration 19)
  --   Follow-up + not waived: 'Follow-up Consultation Fee'
  --   New Case + waived: 'Consultation Fee (Waived)' (preserves Migration 19)
  --   New Case + not waived: 'New Consultation Fee'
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
    jsonb_build_object(
      'consultation_fee_paise', v_fee_paise,
      'is_emergency', v_is_emergency
    ),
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
      WHEN v_is_emergency AND p_is_fee_waived THEN 'Waived Emergency Consultation Fee'
      WHEN v_is_emergency THEN 'Emergency Consultation Fee'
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
    'idempotent_replay', FALSE,
    'encounter_id', v_encounter_id,
    'token_number', v_token_number,
    'token_seq', v_next_token_seq,
    'invoice_id', v_invoice_id,
    'invoice_number', v_invoice_number,
    'payment_id', v_payment_id,
    'fee_paise', v_fee_paise,
    'is_fee_waived', p_is_fee_waived,
    'change_paise', v_change_paise,
    'form_version_id', p_form_version_id,
    'is_emergency', v_is_emergency
  );
END;
$$;

-- ============================================================================
-- 4. PERMISSIONS, SECURITY & OWNERSHIP HARDENING
-- ============================================================================
REVOKE ALL ON FUNCTION public.fn_checkin_with_upfront_billing(
  UUID, UUID, UUID, VARCHAR, UUID, BOOLEAN, TEXT, VARCHAR, BIGINT, VARCHAR, BOOLEAN, VARCHAR, VARCHAR, JSONB, UUID, BOOLEAN
) FROM PUBLIC, anon;

GRANT EXECUTE ON FUNCTION public.fn_checkin_with_upfront_billing(
  UUID, UUID, UUID, VARCHAR, UUID, BOOLEAN, TEXT, VARCHAR, BIGINT, VARCHAR, BOOLEAN, VARCHAR, VARCHAR, JSONB, UUID, BOOLEAN
) TO authenticated, service_role;

ALTER FUNCTION public.fn_checkin_with_upfront_billing(
  UUID, UUID, UUID, VARCHAR, UUID, BOOLEAN, TEXT, VARCHAR, BIGINT, VARCHAR, BOOLEAN, VARCHAR, VARCHAR, JSONB, UUID, BOOLEAN
) OWNER TO postgres;

-- ============================================================================
-- 5. RELOAD POSTGREST SCHEMA CACHE
-- Informs PostgREST to immediately refresh its schema cache to recognize the
-- new 16-parameter RPC signature without requiring server restart.
-- ============================================================================
NOTIFY pgrst, 'reload schema';

-- ============================================================================
-- 6. VERIFICATION & AUDIT QUERIES (FOR MANUAL EXECUTION & VALIDATION)
-- ============================================================================
/*
-- 1. Verify encounters.is_emergency column exists with DEFAULT false and is NOT NULL
SELECT column_name, data_type, is_nullable, column_default
FROM information_schema.columns
WHERE table_schema = 'public'
  AND table_name = 'encounters'
  AND column_name = 'is_emergency';

-- 2. Verify authoritative 16-parameter function overload exists
SELECT proname, pronargs, proargnames
FROM pg_proc
WHERE proname = 'fn_checkin_with_upfront_billing';

-- 3. Verify legacy overloads are removed (should return exactly 1 row)
SELECT count(*) as overload_count
FROM pg_proc
WHERE proname = 'fn_checkin_with_upfront_billing';
*/

-- ============================================================================
-- 7. DOCUMENTED ROLLBACK PLAN
-- In the event Migration 20 needs to be reverted to Migration 19:
-- 1. Drop the 16-parameter RPC overload.
-- 2. Restore the Migration 19 15-parameter RPC overload by re-executing Sections 2 & 3
--    of supabase/migrations/19_atomic_encounter_form_version.sql.
-- 3. Invalidate and reload the PostgREST schema cache.
-- 4. Revert application code to the compatible Migration 19 deployment.
--
-- CRITICAL DATA INTEGRITY INVARIANT:
-- DO NOT drop the public.encounters.is_emergency column! Preserving the column
-- guarantees that all historical TRUE and FALSE encounter audit flags remain 100%
-- intact and avoids destructive data loss on existing clinical encounters.
-- ============================================================================
/*
-- Step 1: Drop 16-parameter function overload
DROP FUNCTION IF EXISTS public.fn_checkin_with_upfront_billing(
  UUID, UUID, UUID, VARCHAR, UUID, BOOLEAN, TEXT, VARCHAR, BIGINT, VARCHAR, BOOLEAN, VARCHAR, VARCHAR, JSONB, UUID, BOOLEAN
);

-- Step 2: Restore 15-parameter RPC overload
-- Re-execute Sections 2 & 3 of supabase/migrations/19_atomic_encounter_form_version.sql

-- Step 3: Reload PostgREST schema cache
NOTIFY pgrst, 'reload schema';

-- Step 4: Application Code
-- Roll back application code to the Migration 19 compatible release.
-- The encounters.is_emergency column is intentionally preserved.
*/
