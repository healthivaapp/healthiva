-- ============================================================================
-- HEALTHIVA DATABASE MIGRATION — PHASE 5.1
-- 13_phase5_dynamic_form_foundation_and_rls.sql
-- Description: Dynamic Form Architecture Foundation, RLS, Storage-Efficient Schemas,
--              and Immutable Snapshot Versioning Engine
-- ============================================================================

-- 1. Create `public.form_definitions` container table
CREATE TABLE IF NOT EXISTS public.form_definitions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    organization_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
    entity_type VARCHAR(64) NOT NULL, -- 'patient', 'appointment', 'encounter'
    form_key VARCHAR(64) NOT NULL, -- e.g. 'patient_registration', 'opd_encounter'
    title VARCHAR(255) NOT NULL,
    description TEXT,
    status VARCHAR(32) NOT NULL DEFAULT 'draft', -- 'draft', 'published', 'archived'
    current_version_id UUID, -- Foreign key added below after form_version_snapshots creation
    current_version_number INT NOT NULL DEFAULT 0,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT uq_form_def_org_entity_form_key UNIQUE (organization_id, entity_type, form_key),
    CONSTRAINT chk_form_def_status CHECK (status IN ('draft', 'published', 'archived'))
);

-- 2. Create `public.form_field_definitions` base field table
CREATE TABLE IF NOT EXISTS public.form_field_definitions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    organization_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
    form_definition_id UUID NOT NULL REFERENCES public.form_definitions(id) ON DELETE CASCADE,
    field_key VARCHAR(64) NOT NULL, -- e.g. 'secondary_insurance_no', 'dosha_type'
    label VARCHAR(255) NOT NULL,
    description TEXT,
    field_type VARCHAR(32) NOT NULL, -- 'text', 'long_text', 'number', 'decimal', 'date', 'datetime', 'time', 'boolean', 'single_select', 'multi_select', 'phone', 'email', 'url', 'currency'
    widget_type VARCHAR(32) NOT NULL DEFAULT 'default', -- 'switch', 'checkbox', 'yes_no_pill', 'dropdown', 'radio'
    placeholder VARCHAR(255),
    default_value JSONB,
    validation_rules JSONB NOT NULL DEFAULT '{}'::jsonb,
    options JSONB NOT NULL DEFAULT '[]'::jsonb, -- [{ "id": "opt_1", "label": "Option A" }]
    is_required BOOLEAN NOT NULL DEFAULT false,
    is_searchable BOOLEAN NOT NULL DEFAULT false,
    is_active BOOLEAN NOT NULL DEFAULT true,
    display_order INT NOT NULL DEFAULT 0,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT uq_form_field_def_form_key UNIQUE (form_definition_id, field_key),
    CONSTRAINT chk_form_field_type CHECK (field_type IN (
      'text', 'long_text', 'number', 'decimal', 'date', 'datetime', 'time',
      'boolean', 'single_select', 'multi_select', 'phone', 'email', 'url', 'currency'
    ))
);

-- 3. Create `public.form_field_branch_overrides` table
CREATE TABLE IF NOT EXISTS public.form_field_branch_overrides (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    organization_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
    clinic_id UUID NOT NULL REFERENCES public.clinics(id) ON DELETE CASCADE,
    form_field_definition_id UUID NOT NULL REFERENCES public.form_field_definitions(id) ON DELETE CASCADE,
    is_hidden BOOLEAN DEFAULT false,
    is_required_override BOOLEAN DEFAULT NULL, -- NULL inherits base definition
    display_order_override INT DEFAULT NULL,
    custom_label VARCHAR(255) DEFAULT NULL,
    custom_placeholder VARCHAR(255) DEFAULT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT uq_branch_field_override UNIQUE (clinic_id, form_field_definition_id)
);

-- 4. Create `public.form_version_snapshots` table
CREATE TABLE IF NOT EXISTS public.form_version_snapshots (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    organization_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
    form_definition_id UUID NOT NULL REFERENCES public.form_definitions(id) ON DELETE RESTRICT,
    version_number INT NOT NULL,
    base_schema JSONB NOT NULL DEFAULT '[]'::jsonb, -- Base field array frozen at publish time
    branch_schemas JSONB NOT NULL DEFAULT '{}'::jsonb, -- Map of { [clinic_id]: resolved_field_array } frozen at publish time
    published_by UUID REFERENCES public.profiles(id) ON DELETE SET NULL,
    published_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT uq_form_version_snapshot UNIQUE (form_definition_id, version_number)
);

-- Circular FK on form_definitions.current_version_id referencing form_version_snapshots(id)
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'fk_form_def_current_version'
  ) THEN
    ALTER TABLE public.form_definitions
      ADD CONSTRAINT fk_form_def_current_version
      FOREIGN KEY (current_version_id) REFERENCES public.form_version_snapshots(id) ON DELETE SET NULL;
  END IF;
END $$;

-- 5. Immutability Trigger on form_version_snapshots (No UPDATE, No DELETE)
CREATE OR REPLACE FUNCTION public.prevent_snapshot_mutation()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
BEGIN
  RAISE EXCEPTION 'Form version snapshots are immutable. UPDATE and DELETE operations are forbidden.';
END;
$$;

DROP TRIGGER IF EXISTS trg_prevent_snapshot_update ON public.form_version_snapshots;
CREATE TRIGGER trg_prevent_snapshot_update
  BEFORE UPDATE OR DELETE ON public.form_version_snapshots
  FOR EACH ROW
  EXECUTE FUNCTION public.prevent_snapshot_mutation();

-- 6. Core Entity Tables Foundation & Enhancement (patients, appointments, encounters)
CREATE TABLE IF NOT EXISTS public.patients (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    organization_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
    primary_clinic_id UUID REFERENCES public.clinics(id) ON DELETE SET NULL,
    full_name VARCHAR(255) NOT NULL,
    mobile VARCHAR(20),
    email VARCHAR(255),
    gender VARCHAR(20),
    date_of_birth DATE,
    address TEXT,
    status VARCHAR(50) DEFAULT 'active',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE public.patients ADD COLUMN IF NOT EXISTS custom_fields JSONB NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE public.patients ADD COLUMN IF NOT EXISTS form_version_id UUID REFERENCES public.form_version_snapshots(id) ON DELETE RESTRICT;

CREATE TABLE IF NOT EXISTS public.appointments (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    organization_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
    clinic_id UUID NOT NULL REFERENCES public.clinics(id) ON DELETE CASCADE,
    patient_id UUID NOT NULL REFERENCES public.patients(id) ON DELETE CASCADE,
    doctor_id UUID REFERENCES public.profiles(id) ON DELETE SET NULL,
    status VARCHAR(50) DEFAULT 'scheduled',
    scheduled_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE public.appointments ADD COLUMN IF NOT EXISTS custom_fields JSONB NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE public.appointments ADD COLUMN IF NOT EXISTS form_version_id UUID REFERENCES public.form_version_snapshots(id) ON DELETE RESTRICT;

CREATE TABLE IF NOT EXISTS public.encounters (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    organization_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
    clinic_id UUID NOT NULL REFERENCES public.clinics(id) ON DELETE CASCADE,
    patient_id UUID NOT NULL REFERENCES public.patients(id) ON DELETE CASCADE,
    doctor_id UUID NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
    appointment_id UUID REFERENCES public.appointments(id) ON DELETE SET NULL,
    status VARCHAR(50) DEFAULT 'in_progress',
    signed_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE public.encounters ADD COLUMN IF NOT EXISTS custom_fields JSONB NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE public.encounters ADD COLUMN IF NOT EXISTS form_version_id UUID REFERENCES public.form_version_snapshots(id) ON DELETE RESTRICT;

-- 7. Minimal Target Performance & Isolation Indexes
CREATE INDEX IF NOT EXISTS idx_form_defs_org_entity ON public.form_definitions (organization_id, entity_type);
CREATE INDEX IF NOT EXISTS idx_form_defs_org_key ON public.form_definitions (organization_id, form_key);

CREATE INDEX IF NOT EXISTS idx_form_field_defs_form_id ON public.form_field_definitions (form_definition_id) WHERE is_active = true;
CREATE INDEX IF NOT EXISTS idx_form_field_defs_org_id ON public.form_field_definitions (organization_id);

CREATE INDEX IF NOT EXISTS idx_branch_field_overrides_clinic ON public.form_field_branch_overrides (clinic_id);
CREATE INDEX IF NOT EXISTS idx_branch_field_overrides_field ON public.form_field_branch_overrides (form_field_definition_id);

CREATE INDEX IF NOT EXISTS idx_form_snapshots_org_form_ver ON public.form_version_snapshots (organization_id, form_definition_id, version_number DESC);

CREATE INDEX IF NOT EXISTS idx_patients_org_id ON public.patients (organization_id);
CREATE INDEX IF NOT EXISTS idx_appointments_org_clinic ON public.appointments (organization_id, clinic_id);
CREATE INDEX IF NOT EXISTS idx_encounters_org_clinic ON public.encounters (organization_id, clinic_id);

-- 8. Multi-Tenant Row Level Security (RLS) Policies
ALTER TABLE public.form_definitions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.form_field_definitions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.form_field_branch_overrides ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.form_version_snapshots ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.patients ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.appointments ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.encounters ENABLE ROW LEVEL SECURITY;

-- Policies for form_definitions
DROP POLICY IF EXISTS "Tenant members can view form_definitions" ON public.form_definitions;
CREATE POLICY "Tenant members can view form_definitions"
  ON public.form_definitions FOR SELECT
  USING (organization_id IN (SELECT public.get_user_organization_ids()));

DROP POLICY IF EXISTS "Tenant members can insert form_definitions" ON public.form_definitions;
CREATE POLICY "Tenant members can insert form_definitions"
  ON public.form_definitions FOR INSERT
  WITH CHECK (organization_id IN (SELECT public.get_user_organization_ids()));

DROP POLICY IF EXISTS "Tenant members can update form_definitions" ON public.form_definitions;
CREATE POLICY "Tenant members can update form_definitions"
  ON public.form_definitions FOR UPDATE
  USING (organization_id IN (SELECT public.get_user_organization_ids()));

-- Policies for form_field_definitions
DROP POLICY IF EXISTS "Tenant members can view form_field_definitions" ON public.form_field_definitions;
CREATE POLICY "Tenant members can view form_field_definitions"
  ON public.form_field_definitions FOR SELECT
  USING (organization_id IN (SELECT public.get_user_organization_ids()));

DROP POLICY IF EXISTS "Tenant members can insert form_field_definitions" ON public.form_field_definitions;
CREATE POLICY "Tenant members can insert form_field_definitions"
  ON public.form_field_definitions FOR INSERT
  WITH CHECK (organization_id IN (SELECT public.get_user_organization_ids()));

DROP POLICY IF EXISTS "Tenant members can update form_field_definitions" ON public.form_field_definitions;
CREATE POLICY "Tenant members can update form_field_definitions"
  ON public.form_field_definitions FOR UPDATE
  USING (organization_id IN (SELECT public.get_user_organization_ids()));

DROP POLICY IF EXISTS "Tenant members can delete form_field_definitions" ON public.form_field_definitions;
CREATE POLICY "Tenant members can delete form_field_definitions"
  ON public.form_field_definitions FOR DELETE
  USING (organization_id IN (SELECT public.get_user_organization_ids()));

-- Policies for form_field_branch_overrides
DROP POLICY IF EXISTS "Tenant members can view form_field_branch_overrides" ON public.form_field_branch_overrides;
CREATE POLICY "Tenant members can view form_field_branch_overrides"
  ON public.form_field_branch_overrides FOR SELECT
  USING (organization_id IN (SELECT public.get_user_organization_ids()));

DROP POLICY IF EXISTS "Tenant members can insert form_field_branch_overrides" ON public.form_field_branch_overrides;
CREATE POLICY "Tenant members can insert form_field_branch_overrides"
  ON public.form_field_branch_overrides FOR INSERT
  WITH CHECK (organization_id IN (SELECT public.get_user_organization_ids()));

DROP POLICY IF EXISTS "Tenant members can update form_field_branch_overrides" ON public.form_field_branch_overrides;
CREATE POLICY "Tenant members can update form_field_branch_overrides"
  ON public.form_field_branch_overrides FOR UPDATE
  USING (organization_id IN (SELECT public.get_user_organization_ids()));

-- Policies for form_version_snapshots
DROP POLICY IF EXISTS "Tenant members can view form_version_snapshots" ON public.form_version_snapshots;
CREATE POLICY "Tenant members can view form_version_snapshots"
  ON public.form_version_snapshots FOR SELECT
  USING (organization_id IN (SELECT public.get_user_organization_ids()));

DROP POLICY IF EXISTS "Tenant members can insert form_version_snapshots" ON public.form_version_snapshots;
CREATE POLICY "Tenant members can insert form_version_snapshots"
  ON public.form_version_snapshots FOR INSERT
  WITH CHECK (organization_id IN (SELECT public.get_user_organization_ids()));

-- Policies for patients
DROP POLICY IF EXISTS "Tenant members can view patients" ON public.patients;
CREATE POLICY "Tenant members can view patients"
  ON public.patients FOR SELECT
  USING (organization_id IN (SELECT public.get_user_organization_ids()));

DROP POLICY IF EXISTS "Tenant members can manage patients" ON public.patients;
CREATE POLICY "Tenant members can manage patients"
  ON public.patients FOR ALL
  USING (organization_id IN (SELECT public.get_user_organization_ids()));

-- Policies for appointments
DROP POLICY IF EXISTS "Tenant members can view appointments" ON public.appointments;
CREATE POLICY "Tenant members can view appointments"
  ON public.appointments FOR SELECT
  USING (organization_id IN (SELECT public.get_user_organization_ids()));

DROP POLICY IF EXISTS "Tenant members can manage appointments" ON public.appointments;
CREATE POLICY "Tenant members can manage appointments"
  ON public.appointments FOR ALL
  USING (organization_id IN (SELECT public.get_user_organization_ids()));

-- Policies for encounters
DROP POLICY IF EXISTS "Tenant members can view encounters" ON public.encounters;
CREATE POLICY "Tenant members can view encounters"
  ON public.encounters FOR SELECT
  USING (organization_id IN (SELECT public.get_user_organization_ids()));

DROP POLICY IF EXISTS "Tenant members can manage encounters" ON public.encounters;
CREATE POLICY "Tenant members can manage encounters"
  ON public.encounters FOR ALL
  USING (organization_id IN (SELECT public.get_user_organization_ids()));

-- Grant permissions to authenticated users
GRANT USAGE ON SCHEMA public TO authenticated;
GRANT ALL ON ALL TABLES IN SCHEMA public TO authenticated;
