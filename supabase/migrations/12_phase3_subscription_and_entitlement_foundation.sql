-- ============================================================================
-- MIGRATION 12: Phase 3 & Phase 4 Subscription-Ready Entitlement Foundation
-- ============================================================================
-- Safely upgrades existing `public.subscriptions` (from 01_initial_core_schema.sql)
-- and creates `public.plans`:
--   1. Creates `public.plans` (Canonical commercial plan definitions: modules, features, limits)
--   2. Upgrades `public.subscriptions` with missing columns (`current_period_start`,
--      `current_period_end`, `metadata_json`, `updated_at`)
--   3. Normalizes legacy rows (`plan_code = 'trial' / 'paid_pro' -> 'trial_pro'`,
--      `status = 'trial_active' -> 'trialing'`) and deduplicates by `organization_id`
--   4. Adds `UNIQUE (organization_id)`, `FOREIGN KEY (plan_code)`, and `CHECK (status)` constraints
--   5. Backfills all existing organizations with `plan_code = 'trial_pro'`, `status = 'trialing'`
--   6. Updates `fn_sync_org_primary_owner` and `register_trial_clinic` so new signups
--      set `primary_owner_user_id` and seamlessly create/upsert `trial_pro` (`status = 'trialing'`)
--   7. Configures Row-Level Security (RLS) policies for tenant isolation
-- ============================================================================

-- 1. Create `public.plans` table (and ensure all columns exist if table already existed)
CREATE TABLE IF NOT EXISTS public.plans (
  code text PRIMARY KEY,
  name text NOT NULL,
  description text NOT NULL DEFAULT '',
  entitlements_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  modules jsonb NOT NULL DEFAULT '{}'::jsonb,
  features jsonb NOT NULL DEFAULT '{}'::jsonb,
  limits jsonb NOT NULL DEFAULT '{}'::jsonb,
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.plans ADD COLUMN IF NOT EXISTS description text NOT NULL DEFAULT '';
ALTER TABLE public.plans ADD COLUMN IF NOT EXISTS entitlements_json jsonb NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE public.plans ADD COLUMN IF NOT EXISTS modules jsonb NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE public.plans ADD COLUMN IF NOT EXISTS features jsonb NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE public.plans ADD COLUMN IF NOT EXISTS limits jsonb NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE public.plans ADD COLUMN IF NOT EXISTS is_active boolean NOT NULL DEFAULT true;
ALTER TABLE public.plans ADD COLUMN IF NOT EXISTS created_at timestamptz NOT NULL DEFAULT now();
ALTER TABLE public.plans ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now();

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'chk_plans_code_valid'
      AND conrelid = 'public.plans'::regclass
  ) THEN
    ALTER TABLE public.plans
      ADD CONSTRAINT chk_plans_code_valid
      CHECK (code IN ('trial_pro', 'starter', 'growth', 'multi_branch'));
  END IF;
END $$;

-- 2. Seed canonical plans
INSERT INTO public.plans (code, name, description, modules, features, limits, entitlements_json, is_active)
VALUES
  (
    'trial_pro',
    '30-Day Full Clinic Trial (Pro)',
    'Full-featured 30-day trial with all clinic modules and multi-branch support.',
    '{"reception": true, "billing": true, "pharmacy": true, "whatsapp_reminders": true}'::jsonb,
    '{"rbac.custom_roles": true, "reports.analytics": true, "multi_branch.management": true}'::jsonb,
    '{"max_branches": 5, "max_staff": 25, "max_custom_roles": 10, "whatsapp_monthly_quota": 500}'::jsonb,
    '{
      "modules": {"reception": true, "billing": true, "pharmacy": true, "whatsapp_reminders": true},
      "features": {"rbac.custom_roles": true, "reports.analytics": true, "multi_branch.management": true},
      "limits": {"max_branches": 5, "max_staff": 25, "max_custom_roles": 10, "whatsapp_monthly_quota": 500}
    }'::jsonb,
    true
  ),
  (
    'starter',
    'Starter Clinic Plan',
    'Essential OPD, reception queue, and billing for single-branch clinics.',
    '{"reception": true, "billing": true, "pharmacy": false, "whatsapp_reminders": false}'::jsonb,
    '{"rbac.custom_roles": false, "reports.analytics": false, "multi_branch.management": false}'::jsonb,
    '{"max_branches": 1, "max_staff": 5, "max_custom_roles": 0, "whatsapp_monthly_quota": 0}'::jsonb,
    '{
      "modules": {"reception": true, "billing": true, "pharmacy": false, "whatsapp_reminders": false},
      "features": {"rbac.custom_roles": false, "reports.analytics": false, "multi_branch.management": false},
      "limits": {"max_branches": 1, "max_staff": 5, "max_custom_roles": 0, "whatsapp_monthly_quota": 0}
    }'::jsonb,
    true
  ),
  (
    'growth',
    'Growth Polyclinic Plan',
    'Complete clinic suite including in-house pharmacy, custom roles, and WhatsApp reminders.',
    '{"reception": true, "billing": true, "pharmacy": true, "whatsapp_reminders": true}'::jsonb,
    '{"rbac.custom_roles": true, "reports.analytics": true, "multi_branch.management": false}'::jsonb,
    '{"max_branches": 2, "max_staff": 15, "max_custom_roles": 5, "whatsapp_monthly_quota": 1000}'::jsonb,
    '{
      "modules": {"reception": true, "billing": true, "pharmacy": true, "whatsapp_reminders": true},
      "features": {"rbac.custom_roles": true, "reports.analytics": true, "multi_branch.management": false},
      "limits": {"max_branches": 2, "max_staff": 15, "max_custom_roles": 5, "whatsapp_monthly_quota": 1000}
    }'::jsonb,
    true
  ),
  (
    'multi_branch',
    'Multi-Branch Enterprise Plan',
    'Multi-location clinic chain management with full modules and expanded capacity.',
    '{"reception": true, "billing": true, "pharmacy": true, "whatsapp_reminders": true}'::jsonb,
    '{"rbac.custom_roles": true, "reports.analytics": true, "multi_branch.management": true}'::jsonb,
    '{"max_branches": 10, "max_staff": 100, "max_custom_roles": 25, "whatsapp_monthly_quota": 5000}'::jsonb,
    '{
      "modules": {"reception": true, "billing": true, "pharmacy": true, "whatsapp_reminders": true},
      "features": {"rbac.custom_roles": true, "reports.analytics": true, "multi_branch.management": true},
      "limits": {"max_branches": 10, "max_staff": 100, "max_custom_roles": 25, "whatsapp_monthly_quota": 5000}
    }'::jsonb,
    true
  )
ON CONFLICT (code) DO UPDATE SET
  name = EXCLUDED.name,
  description = EXCLUDED.description,
  modules = EXCLUDED.modules,
  features = EXCLUDED.features,
  limits = EXCLUDED.limits,
  entitlements_json = EXCLUDED.entitlements_json,
  is_active = EXCLUDED.is_active,
  updated_at = now();

-- 3. Create or upgrade `public.subscriptions` table
CREATE TABLE IF NOT EXISTS public.subscriptions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  plan_code text NOT NULL DEFAULT 'trial_pro',
  status text NOT NULL DEFAULT 'trialing',
  trial_started_at timestamptz DEFAULT now(),
  trial_ends_at timestamptz DEFAULT (now() + interval '30 days'),
  current_period_start timestamptz DEFAULT now(),
  current_period_end timestamptz DEFAULT (now() + interval '30 days'),
  metadata_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Add any columns missing from the legacy 01_initial_core_schema.sql `public.subscriptions` table
ALTER TABLE public.subscriptions ADD COLUMN IF NOT EXISTS trial_started_at timestamptz DEFAULT now();
ALTER TABLE public.subscriptions ADD COLUMN IF NOT EXISTS trial_ends_at timestamptz DEFAULT (now() + interval '30 days');
ALTER TABLE public.subscriptions ADD COLUMN IF NOT EXISTS current_period_start timestamptz DEFAULT now();
ALTER TABLE public.subscriptions ADD COLUMN IF NOT EXISTS current_period_end timestamptz DEFAULT (now() + interval '30 days');
ALTER TABLE public.subscriptions ADD COLUMN IF NOT EXISTS metadata_json jsonb NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE public.subscriptions ADD COLUMN IF NOT EXISTS created_at timestamptz NOT NULL DEFAULT now();
ALTER TABLE public.subscriptions ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now();

-- Ensure defaults on plan_code, status, and trial timestamps match Phase 3 canonical values
ALTER TABLE public.subscriptions ALTER COLUMN plan_code SET DEFAULT 'trial_pro';
ALTER TABLE public.subscriptions ALTER COLUMN status SET DEFAULT 'trialing';
ALTER TABLE public.subscriptions ALTER COLUMN trial_started_at SET DEFAULT now();
ALTER TABLE public.subscriptions ALTER COLUMN trial_ends_at SET DEFAULT (now() + interval '30 days');
ALTER TABLE public.subscriptions ALTER COLUMN current_period_start SET DEFAULT now();
ALTER TABLE public.subscriptions ALTER COLUMN current_period_end SET DEFAULT (now() + interval '30 days');

-- 4. Deduplicate existing rows per organization_id (if any organization had multiple rows before UNIQUE constraint)
DELETE FROM public.subscriptions s
USING (
  SELECT id,
         ROW_NUMBER() OVER (
           PARTITION BY organization_id
           ORDER BY created_at DESC NULLS LAST, id DESC
         ) AS rn
  FROM public.subscriptions
) ranked
WHERE s.id = ranked.id
  AND ranked.rn > 1;

-- 5. Normalize legacy `plan_code`, `status`, and period timestamps on existing rows (idempotent on re-run)
UPDATE public.subscriptions
SET
  plan_code = CASE
    WHEN plan_code IN ('trial_pro', 'starter', 'growth', 'multi_branch') THEN plan_code
    ELSE 'trial_pro'
  END,
  status = CASE
    WHEN plan_code NOT IN ('trial_pro', 'starter', 'growth', 'multi_branch') THEN 'trialing'
    WHEN status = 'trial_active' THEN 'trialing'
    WHEN status IN ('trialing', 'active', 'past_due', 'expired', 'cancelled') THEN status
    ELSE 'trialing'
  END,
  trial_started_at = COALESCE(trial_started_at, created_at, now()),
  trial_ends_at = CASE
    WHEN plan_code NOT IN ('trial_pro', 'starter', 'growth', 'multi_branch') OR status = 'trial_active'
      THEN GREATEST(COALESCE(trial_ends_at, now() + interval '30 days'), now() + interval '30 days')
    ELSE COALESCE(trial_ends_at, now() + interval '30 days')
  END,
  current_period_start = COALESCE(current_period_start, trial_started_at, created_at, now()),
  current_period_end = CASE
    WHEN plan_code NOT IN ('trial_pro', 'starter', 'growth', 'multi_branch') OR status = 'trial_active'
      THEN GREATEST(COALESCE(current_period_end, trial_ends_at, now() + interval '30 days'), now() + interval '30 days')
    ELSE COALESCE(current_period_end, trial_ends_at, now() + interval '30 days')
  END,
  updated_at = COALESCE(updated_at, now());

-- 6. Add UNIQUE(organization_id), FOREIGN KEY(plan_code), and CHECK(status) constraints idempotently
DO $$
BEGIN
  -- Ensure UNIQUE constraint on organization_id exists
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint c
    JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY(c.conkey)
    WHERE c.conrelid = 'public.subscriptions'::regclass
      AND c.contype = 'u'
      AND array_length(c.conkey, 1) = 1
      AND a.attname = 'organization_id'
  ) THEN
    ALTER TABLE public.subscriptions
      ADD CONSTRAINT uq_subscriptions_organization_id UNIQUE (organization_id);
  END IF;

  -- Ensure FOREIGN KEY on plan_code -> public.plans(code) exists
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'fk_subscriptions_plan_code'
      AND conrelid = 'public.subscriptions'::regclass
  ) THEN
    ALTER TABLE public.subscriptions
      ADD CONSTRAINT fk_subscriptions_plan_code
      FOREIGN KEY (plan_code) REFERENCES public.plans(code) ON UPDATE CASCADE;
  END IF;

  -- Ensure CHECK constraint on status exists
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'chk_subscriptions_status_valid'
      AND conrelid = 'public.subscriptions'::regclass
  ) THEN
    ALTER TABLE public.subscriptions
      ADD CONSTRAINT chk_subscriptions_status_valid
      CHECK (status IN ('trialing', 'active', 'past_due', 'expired', 'cancelled'));
  END IF;
END $$;

-- 7. Indexes for fast tenant & status lookups
CREATE INDEX IF NOT EXISTS idx_subscriptions_organization_id ON public.subscriptions(organization_id);
CREATE INDEX IF NOT EXISTS idx_subscriptions_plan_code ON public.subscriptions(plan_code);
CREATE INDEX IF NOT EXISTS idx_subscriptions_status ON public.subscriptions(status);

-- 8. Trigger to normalize any legacy inserts/updates on `public.subscriptions`
CREATE OR REPLACE FUNCTION public.normalize_subscription_record()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF NEW.plan_code IS NULL OR NEW.plan_code NOT IN ('trial_pro', 'starter', 'growth', 'multi_branch') THEN
    NEW.plan_code := 'trial_pro';
  END IF;

  IF NEW.status IS NULL OR NEW.status = 'trial_active' OR NEW.status NOT IN ('trialing', 'active', 'past_due', 'expired', 'cancelled') THEN
    NEW.status := 'trialing';
  END IF;

  NEW.trial_started_at := COALESCE(NEW.trial_started_at, now());
  NEW.trial_ends_at := COALESCE(NEW.trial_ends_at, now() + interval '30 days');
  NEW.current_period_start := COALESCE(NEW.current_period_start, NEW.trial_started_at, now());
  NEW.current_period_end := COALESCE(NEW.current_period_end, NEW.trial_ends_at, now() + interval '30 days');
  NEW.updated_at := now();

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_normalize_subscription_record ON public.subscriptions;
CREATE TRIGGER trg_normalize_subscription_record
BEFORE INSERT OR UPDATE ON public.subscriptions
FOR EACH ROW
EXECUTE FUNCTION public.normalize_subscription_record();

-- 9. Backfill all existing organizations with `trial_pro` (`status = 'trialing'`)
INSERT INTO public.subscriptions (
  organization_id,
  plan_code,
  status,
  trial_started_at,
  trial_ends_at,
  current_period_start,
  current_period_end
)
SELECT
  o.id,
  'trial_pro',
  'trialing',
  now(),
  now() + interval '30 days',
  now(),
  now() + interval '30 days'
FROM public.organizations o
ON CONFLICT (organization_id) DO NOTHING;

-- 10. Trigger to auto-provision `trial_pro` subscription whenever a new organization is created
CREATE OR REPLACE FUNCTION public.provision_organization_trial_subscription()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  INSERT INTO public.subscriptions (
    organization_id,
    plan_code,
    status,
    trial_started_at,
    trial_ends_at,
    current_period_start,
    current_period_end
  )
  VALUES (
    NEW.id,
    'trial_pro',
    'trialing',
    now(),
    now() + interval '30 days',
    now(),
    now() + interval '30 days'
  )
  ON CONFLICT (organization_id) DO NOTHING;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_provision_org_trial_subscription ON public.organizations;
CREATE TRIGGER trg_provision_org_trial_subscription
AFTER INSERT ON public.organizations
FOR EACH ROW
EXECUTE FUNCTION public.provision_organization_trial_subscription();

-- 11. Ensure `fn_sync_org_primary_owner` (from Migration 09) safely handles TG_OP = 'INSERT'
--     when `primary_owner_user_id` is provided directly during organization creation
CREATE OR REPLACE FUNCTION public.fn_sync_org_primary_owner()
RETURNS TRIGGER
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, auth, pg_temp
AS $$
BEGIN
    IF NEW.primary_owner_user_id IS NOT NULL AND 
       (TG_OP = 'INSERT' OR OLD.primary_owner_user_id IS NULL OR OLD.primary_owner_user_id != NEW.primary_owner_user_id) THEN
        
        -- Set session variable so guard triggers permit the synchronization
        PERFORM set_config('healthiva.rbac_internal_sync', 'on', true);

        -- Demote old owner membership if exists to Administrator (only applicable on UPDATE)
        IF TG_OP = 'UPDATE' AND OLD.primary_owner_user_id IS NOT NULL THEN
            UPDATE public.memberships
            SET is_primary_owner = FALSE,
                org_authority = 'administrator'
            WHERE organization_id = NEW.id
              AND user_id = OLD.primary_owner_user_id;
        END IF;

        -- Promote new owner membership
        UPDATE public.memberships
        SET is_primary_owner = TRUE,
            org_authority = 'primary_owner',
            status = 'active'
        WHERE organization_id = NEW.id
          AND user_id = NEW.primary_owner_user_id;

        PERFORM set_config('healthiva.rbac_internal_sync', 'off', true);
    END IF;

    RETURN NEW;
END;
$$;

-- 12. Update `public.register_trial_clinic` RPC so onboarding sets `primary_owner_user_id`,
--     upserts `trial_pro` / `trialing` cleanly, and preserves 100% of existing onboarding behavior
CREATE OR REPLACE FUNCTION public.register_trial_clinic(
    p_user_id UUID,
    p_clinic_name VARCHAR(255),
    p_owner_name VARCHAR(255),
    p_mobile VARCHAR(20),
    p_email VARCHAR(255),
    p_specialty VARCHAR(100) DEFAULT 'General OPD'
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, auth, pg_temp
AS $$
DECLARE
    v_slug VARCHAR(100);
    v_clean_name VARCHAR(100);
    v_random_suffix VARCHAR(6);
    v_org_id UUID;
    v_subscription_id UUID;
    v_clinic_id UUID;
    v_membership_id UUID;
    v_owner_role_id UUID := '11111111-1111-1111-1111-111111111111';
BEGIN
    -- Pre-check: Ensure mobile number is not already used by another user
    IF EXISTS (
        SELECT 1 FROM public.profiles 
        WHERE mobile = p_mobile AND id != p_user_id
    ) THEN
        RAISE EXCEPTION 'This mobile number is already registered with another clinic account. Please log in or use another number.';
    END IF;

    -- 1. Create or Update User Profile in public.profiles
    INSERT INTO public.profiles (id, full_name, mobile, email, is_platform_admin, created_at)
    VALUES (p_user_id, p_owner_name, p_mobile, p_email, FALSE, NOW())
    ON CONFLICT (id) DO UPDATE
    SET full_name = EXCLUDED.full_name,
        mobile = EXCLUDED.mobile,
        email = EXCLUDED.email;

    -- 2. Generate Unique Clean Slug (e.g. helix-multispeciality-8a4f)
    v_clean_name := LOWER(REGEXP_REPLACE(p_clinic_name, '[^a-zA-Z0-9]', '-', 'g'));
    v_clean_name := REGEXP_REPLACE(v_clean_name, '-+', '-', 'g');
    v_clean_name := TRIM(BOTH '-' FROM v_clean_name);
    IF v_clean_name = '' THEN
        v_clean_name := 'clinic';
    END IF;
    v_random_suffix := SUBSTRING(MD5(RANDOM()::TEXT || NOW()::TEXT) FROM 1 FOR 4);
    v_slug := v_clean_name || '-' || v_random_suffix;

    -- 3. Create Organization (Root Tenant) with primary_owner_user_id set for RBAC triggers
    INSERT INTO public.organizations (
        name,
        slug,
        status,
        data_mode,
        timezone,
        country_code,
        primary_owner_user_id,
        created_at,
        updated_at
    )
    VALUES (
        p_clinic_name,
        v_slug,
        'trial_active',
        'shared',
        'Asia/Kolkata',
        'IN',
        p_user_id,
        NOW(),
        NOW()
    )
    RETURNING id INTO v_org_id;

    -- 4. Create or Upsert 30-Day Free Trial Subscription (`trial_pro` / `trialing`)
    INSERT INTO public.subscriptions (
        organization_id,
        plan_code,
        status,
        trial_started_at,
        trial_ends_at,
        current_period_start,
        current_period_end,
        created_at,
        updated_at
    )
    VALUES (
        v_org_id,
        'trial_pro',
        'trialing',
        NOW(),
        NOW() + INTERVAL '30 days',
        NOW(),
        NOW() + INTERVAL '30 days',
        NOW(),
        NOW()
    )
    ON CONFLICT (organization_id) DO UPDATE
    SET plan_code = 'trial_pro',
        status = 'trialing',
        trial_started_at = EXCLUDED.trial_started_at,
        trial_ends_at = EXCLUDED.trial_ends_at,
        current_period_start = EXCLUDED.current_period_start,
        current_period_end = EXCLUDED.current_period_end,
        updated_at = NOW()
    RETURNING id INTO v_subscription_id;

    -- 5. Create Main Clinic Location (Branch)
    INSERT INTO public.clinics (
        organization_id,
        name,
        code,
        phone,
        email,
        city,
        is_active,
        created_at
    )
    VALUES (
        v_org_id,
        p_clinic_name || ' Main',
        'MAIN',
        p_mobile,
        p_email,
        'Surat',
        TRUE,
        NOW()
    )
    RETURNING id INTO v_clinic_id;

    -- 6. Create Organization Settings (₹300 / 30000 paise fee & module switches)
    INSERT INTO public.organization_settings (
        organization_id,
        specialty_template,
        workflow_json,
        brand_json,
        modules_json,
        created_at,
        updated_at
    )
    VALUES (
        v_org_id,
        p_specialty,
        jsonb_build_object(
            'consultation_fee', 30000,
            'followup_fee', 15000,
            'emergency_fee', 50000,
            'token_style', 'T-###',
            'reset_daily', TRUE
        ),
        jsonb_build_object(
            'print_header', p_clinic_name,
            'logo_url', NULL
        ),
        jsonb_build_object(
            'reception', TRUE,
            'billing', TRUE,
            'whatsapp_reminders', TRUE,
            'pharmacy', FALSE
        ),
        NOW(),
        NOW()
    )
    ON CONFLICT (organization_id) DO NOTHING;

    -- 7. Create Active Membership for Primary Owner (synchronized with RBAC owner projection guards)
    PERFORM set_config('healthiva.rbac_internal_sync', 'on', true);

    INSERT INTO public.memberships (
        organization_id,
        user_id,
        status,
        is_primary_owner,
        org_authority,
        default_clinic_id,
        joined_at,
        created_at
    )
    VALUES (
        v_org_id,
        p_user_id,
        'active',
        TRUE,
        'primary_owner',
        v_clinic_id,
        NOW(),
        NOW()
    )
    ON CONFLICT (organization_id, user_id) DO UPDATE
    SET status = 'active',
        is_primary_owner = TRUE,
        org_authority = 'primary_owner',
        default_clinic_id = COALESCE(EXCLUDED.default_clinic_id, public.memberships.default_clinic_id)
    RETURNING id INTO v_membership_id;

    PERFORM set_config('healthiva.rbac_internal_sync', 'off', true);

    -- 8. Assign Owner Role in membership_roles
    INSERT INTO public.membership_roles (
        membership_id,
        role_id
    )
    VALUES (
        v_membership_id,
        v_owner_role_id
    )
    ON CONFLICT DO NOTHING;

    -- 9. Assign Owner to Default Main Branch Scope
    INSERT INTO public.membership_clinic_scopes (
        membership_id,
        clinic_id
    )
    VALUES (
        v_membership_id,
        v_clinic_id
    )
    ON CONFLICT DO NOTHING;

    -- 10. Return Unified JSON Result
    RETURN jsonb_build_object(
        'success', TRUE,
        'organization_id', v_org_id,
        'clinic_id', v_clinic_id,
        'subscription_id', v_subscription_id,
        'membership_id', v_membership_id,
        'slug', v_slug
    );
EXCEPTION
    WHEN OTHERS THEN
        RAISE EXCEPTION 'Failed to register trial clinic: %', SQLERRM;
END;
$$;

GRANT EXECUTE ON FUNCTION public.register_trial_clinic TO anon, authenticated, service_role;

-- 13. Row-Level Security (RLS)
ALTER TABLE public.plans ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.subscriptions ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Authenticated users can view active plans" ON public.plans;
CREATE POLICY "Authenticated users can view active plans"
  ON public.plans
  FOR SELECT
  TO authenticated
  USING (true);

DROP POLICY IF EXISTS "Organization members can view their subscription" ON public.subscriptions;
CREATE POLICY "Organization members can view their subscription"
  ON public.subscriptions
  FOR SELECT
  TO authenticated
  USING (
    EXISTS (
      SELECT 1
      FROM public.memberships m
      WHERE m.organization_id = subscriptions.organization_id
        AND m.user_id = auth.uid()
        AND m.status = 'active'
    )
  );
