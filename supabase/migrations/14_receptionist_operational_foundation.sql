-- ============================================================================
-- HEALTHIVA DATABASE MIGRATION — RECEPTIONIST PORTAL STEP 1
-- 14_receptionist_operational_foundation.sql
-- Description: Receptionist V1 Operational Database Foundation:
--   1. Organization-scoped compact `patient_code` (PT-000001) on `public.patients`
--   2. Controlled status constraint on `public.appointments`
--   3. Reuse `public.encounters` as OPD Visit & Token Queue (`token_number`,
--      `token_seq`, `service_date`, `visit_type`, `queue_status`,
--      `checked_in_at`, `called_at`, `completed_at`)
--   4. Concurrency-safe, timezone-aware daily token & patient code generation
--   5. Minimal B-tree operational indexes (Free-Tier storage optimized)
--   6. Organization + Branch-Scope RLS enforcement
-- ============================================================================

-- ============================================================================
-- 1. PATIENT FOUNDATION (`public.patients`)
-- ============================================================================

ALTER TABLE public.patients
  ADD COLUMN IF NOT EXISTS patient_code VARCHAR(20);

-- Safe, collision-free, idempotent backfill for any existing patient rows missing `patient_code`.
-- Preserves all existing non-empty `patient_code` values and starts numbering missing rows
-- strictly after each organization's highest existing PT-XXXXXX numeric sequence.
WITH org_max_patient_code AS (
  SELECT
    organization_id,
    COALESCE(
      MAX(
        CASE
          WHEN TRIM(patient_code) ~ '^PT-[0-9]+$'
          THEN SUBSTRING(TRIM(patient_code) FROM 4)::INT
          ELSE 0
        END
      ),
      0
    ) AS max_seq
  FROM public.patients
  WHERE patient_code IS NOT NULL AND TRIM(patient_code) <> ''
  GROUP BY organization_id
),
numbered_patients AS (
  SELECT
    p.id,
    COALESCE(om.max_seq, 0) + ROW_NUMBER() OVER (
      PARTITION BY p.organization_id
      ORDER BY p.created_at ASC, p.id ASC
    ) AS next_seq
  FROM public.patients p
  LEFT JOIN org_max_patient_code om ON om.organization_id = p.organization_id
  WHERE p.patient_code IS NULL OR TRIM(p.patient_code) = ''
)
UPDATE public.patients p
SET patient_code = 'PT-' || LPAD(np.next_seq::TEXT, 6, '0')
FROM numbered_patients np
WHERE p.id = np.id;

-- Enforce NOT NULL after all existing rows have been safely backfilled
ALTER TABLE public.patients
  ALTER COLUMN patient_code SET NOT NULL;

-- Normalize any unexpected status values before adding CHECK constraint
UPDATE public.patients
SET status = 'active'
WHERE status IS NULL OR status NOT IN ('active', 'inactive', 'archived');

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'uq_patients_org_patient_code'
      AND conrelid = 'public.patients'::regclass
  ) THEN
    ALTER TABLE public.patients
      ADD CONSTRAINT uq_patients_org_patient_code
      UNIQUE (organization_id, patient_code);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'chk_patients_status'
      AND conrelid = 'public.patients'::regclass
  ) THEN
    ALTER TABLE public.patients
      ADD CONSTRAINT chk_patients_status
      CHECK (status IN ('active', 'inactive', 'archived'));
  END IF;
END $$;

-- Concurrency-safe trigger function to auto-generate organization-scoped `patient_code` (PT-000001)
CREATE OR REPLACE FUNCTION public.fn_assign_patient_code()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_next_seq INT;
BEGIN
  -- Never overwrite a valid existing patient_code if an UPDATE omits or blanks it
  IF TG_OP = 'UPDATE'
     AND (NEW.patient_code IS NULL OR TRIM(NEW.patient_code) = '')
     AND OLD.patient_code IS NOT NULL
     AND TRIM(OLD.patient_code) <> '' THEN
    NEW.patient_code := OLD.patient_code;
  END IF;

  IF NEW.patient_code IS NULL OR TRIM(NEW.patient_code) = '' THEN
    -- Transaction-scoped advisory lock per organization prevents race conditions
    PERFORM pg_advisory_xact_lock(hashtext('patient_code:' || NEW.organization_id::TEXT));

    SELECT COALESCE(
      MAX(
        CASE
          WHEN TRIM(patient_code) ~ '^PT-[0-9]+$'
          THEN SUBSTRING(TRIM(patient_code) FROM 4)::INT
          ELSE 0
        END
      ),
      0
    ) + 1
    INTO v_next_seq
    FROM public.patients
    WHERE organization_id = NEW.organization_id;

    NEW.patient_code := 'PT-' || LPAD(v_next_seq::TEXT, 6, '0');
  END IF;

  NEW.updated_at := COALESCE(NEW.updated_at, NOW());
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_assign_patient_code ON public.patients;
CREATE TRIGGER trg_assign_patient_code
  BEFORE INSERT OR UPDATE ON public.patients
  FOR EACH ROW
  EXECUTE FUNCTION public.fn_assign_patient_code();

-- ============================================================================
-- 2. APPOINTMENT FOUNDATION (`public.appointments`)
-- ============================================================================

-- Normalize any legacy status values before adding controlled CHECK constraint
UPDATE public.appointments
SET status = 'scheduled'
WHERE status IS NULL
   OR status NOT IN ('scheduled', 'checked_in', 'completed', 'cancelled', 'no_show');

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'chk_appointments_status'
      AND conrelid = 'public.appointments'::regclass
  ) THEN
    ALTER TABLE public.appointments
      ADD CONSTRAINT chk_appointments_status
      CHECK (status IN ('scheduled', 'checked_in', 'completed', 'cancelled', 'no_show'));
  END IF;
END $$;

-- ============================================================================
-- 3. ENCOUNTER = OPD VISIT & TOKEN QUEUE FOUNDATION (`public.encounters`)
-- ============================================================================

-- Allow walk-in / check-in encounters to be created even if a doctor is assigned later
ALTER TABLE public.encounters
  ALTER COLUMN doctor_id DROP NOT NULL;

-- Add operational OPD visit & token columns to existing `public.encounters` table
ALTER TABLE public.encounters
  ADD COLUMN IF NOT EXISTS service_date DATE,
  ADD COLUMN IF NOT EXISTS token_seq INT,
  ADD COLUMN IF NOT EXISTS token_number VARCHAR(20),
  ADD COLUMN IF NOT EXISTS visit_type VARCHAR(20) NOT NULL DEFAULT 'walk_in',
  ADD COLUMN IF NOT EXISTS queue_status VARCHAR(20) NOT NULL DEFAULT 'waiting',
  ADD COLUMN IF NOT EXISTS checked_in_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  ADD COLUMN IF NOT EXISTS called_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS completed_at TIMESTAMPTZ;

-- Step 3A: Populate missing `service_date` first using organization timezone (default Asia/Kolkata)
UPDATE public.encounters e
SET service_date = (
  COALESCE(e.checked_in_at, e.created_at, NOW())
  AT TIME ZONE COALESCE(NULLIF(TRIM(o.timezone), ''), 'Asia/Kolkata')
)::DATE
FROM public.organizations o
WHERE o.id = e.organization_id
  AND e.service_date IS NULL;

UPDATE public.encounters
SET service_date = (COALESCE(checked_in_at, created_at, NOW()) AT TIME ZONE 'Asia/Kolkata')::DATE
WHERE service_date IS NULL;

-- Step 3B: Collision-free backfill for any existing encounter rows missing `token_seq` or `token_number`.
-- Preserves existing `token_seq` and `token_number` values and starts numbering missing rows
-- strictly after each (organization_id, clinic_id, service_date)'s highest existing sequence.
WITH daily_max_token AS (
  SELECT
    organization_id,
    clinic_id,
    service_date,
    COALESCE(
      MAX(
        GREATEST(
          COALESCE(token_seq, 0),
          CASE
            WHEN TRIM(token_number) ~ '^[A-Za-z0-9]+-[0-9]+$'
            THEN SPLIT_PART(TRIM(token_number), '-', 2)::INT
            ELSE 0
          END
        )
      ),
      0
    ) AS max_seq
  FROM public.encounters
  WHERE service_date IS NOT NULL
    AND (token_seq IS NOT NULL OR (token_number IS NOT NULL AND TRIM(token_number) <> ''))
  GROUP BY organization_id, clinic_id, service_date
),
backfilled_encounters AS (
  SELECT
    e.id,
    COALESCE(
      e.token_seq,
      COALESCE(dmt.max_seq, 0) + ROW_NUMBER() OVER (
        PARTITION BY e.organization_id, e.clinic_id, e.service_date
        ORDER BY COALESCE(e.checked_in_at, e.created_at, NOW()) ASC, e.id ASC
      )
    ) AS resolved_seq
  FROM public.encounters e
  LEFT JOIN daily_max_token dmt
    ON dmt.organization_id = e.organization_id
   AND dmt.clinic_id = e.clinic_id
   AND dmt.service_date = e.service_date
  WHERE e.token_seq IS NULL
     OR e.token_number IS NULL
     OR TRIM(e.token_number) = ''
     OR e.visit_type IS NULL
     OR e.visit_type NOT IN ('appointment', 'walk_in', 'follow_up')
     OR e.queue_status IS NULL
     OR e.queue_status NOT IN ('waiting', 'called', 'in_consultation', 'completed', 'cancelled')
)
UPDATE public.encounters e
SET
  token_seq = COALESCE(e.token_seq, be.resolved_seq),
  token_number = COALESCE(
    NULLIF(TRIM(e.token_number), ''),
    'T-' || LPAD(COALESCE(e.token_seq, be.resolved_seq)::TEXT, 3, '0')
  ),
  visit_type = CASE
    WHEN e.visit_type IN ('appointment', 'walk_in', 'follow_up') THEN e.visit_type
    WHEN e.appointment_id IS NOT NULL THEN 'appointment'
    ELSE 'walk_in'
  END,
  queue_status = CASE
    WHEN e.queue_status IN ('waiting', 'called', 'in_consultation', 'completed', 'cancelled') THEN e.queue_status
    ELSE 'waiting'
  END
FROM backfilled_encounters be
WHERE e.id = be.id;

-- Enforce NOT NULL after all existing rows have been safely backfilled
ALTER TABLE public.encounters
  ALTER COLUMN service_date SET NOT NULL,
  ALTER COLUMN token_seq SET NOT NULL,
  ALTER COLUMN token_number SET NOT NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'chk_encounters_visit_type'
      AND conrelid = 'public.encounters'::regclass
  ) THEN
    ALTER TABLE public.encounters
      ADD CONSTRAINT chk_encounters_visit_type
      CHECK (visit_type IN ('appointment', 'walk_in', 'follow_up'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'chk_encounters_queue_status'
      AND conrelid = 'public.encounters'::regclass
  ) THEN
    ALTER TABLE public.encounters
      ADD CONSTRAINT chk_encounters_queue_status
      CHECK (queue_status IN ('waiting', 'called', 'in_consultation', 'completed', 'cancelled'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'chk_encounters_token_seq_positive'
      AND conrelid = 'public.encounters'::regclass
  ) THEN
    ALTER TABLE public.encounters
      ADD CONSTRAINT chk_encounters_token_seq_positive
      CHECK (token_seq IS NULL OR token_seq > 0);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'uq_encounters_daily_clinic_token_seq'
      AND conrelid = 'public.encounters'::regclass
  ) THEN
    ALTER TABLE public.encounters
      ADD CONSTRAINT uq_encounters_daily_clinic_token_seq
      UNIQUE (organization_id, clinic_id, service_date, token_seq);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'uq_encounters_daily_clinic_token_number'
      AND conrelid = 'public.encounters'::regclass
  ) THEN
    ALTER TABLE public.encounters
      ADD CONSTRAINT uq_encounters_daily_clinic_token_number
      UNIQUE (organization_id, clinic_id, service_date, token_number);
  END IF;
END $$;

-- Prevent checking in the same appointment twice while an active encounter exists
CREATE UNIQUE INDEX IF NOT EXISTS uq_encounters_active_appointment
  ON public.encounters (appointment_id)
  WHERE appointment_id IS NOT NULL AND queue_status != 'cancelled';

-- ============================================================================
-- 4. CONCURRENCY-SAFE, TIMEZONE-AWARE DAILY TOKEN GENERATOR
-- ============================================================================

CREATE OR REPLACE FUNCTION public.fn_assign_encounter_token_and_timestamps()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_timezone VARCHAR(50);
  v_token_style VARCHAR(32);
  v_prefix VARCHAR(10);
  v_next_seq INT;
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW.checked_in_at := COALESCE(NEW.checked_in_at, NOW());

    -- Resolve organization timezone and configured token prefix/style
    SELECT
      COALESCE(NULLIF(TRIM(o.timezone), ''), 'Asia/Kolkata'),
      COALESCE(os.workflow_json->>'token_style', 'T-###')
    INTO v_timezone, v_token_style
    FROM public.organizations o
    LEFT JOIN public.organization_settings os ON os.organization_id = o.id
    WHERE o.id = NEW.organization_id;

    v_timezone := COALESCE(v_timezone, 'Asia/Kolkata');
    v_token_style := COALESCE(v_token_style, 'T-###');

    -- Compute clinic's local business service_date
    IF NEW.service_date IS NULL THEN
      NEW.service_date := (NEW.checked_in_at AT TIME ZONE v_timezone)::DATE;
    END IF;

    -- Acquire transaction-level advisory lock scoped to (organization_id, clinic_id, service_date)
    PERFORM pg_advisory_xact_lock(
      hashtext(
        'encounter_token:' ||
        NEW.organization_id::TEXT || ':' ||
        NEW.clinic_id::TEXT || ':' ||
        NEW.service_date::TEXT
      )
    );

    IF NEW.token_seq IS NULL THEN
      SELECT COALESCE(MAX(token_seq), 0) + 1
      INTO v_next_seq
      FROM public.encounters
      WHERE organization_id = NEW.organization_id
        AND clinic_id = NEW.clinic_id
        AND service_date = NEW.service_date;

      NEW.token_seq := v_next_seq;
    END IF;

    IF NEW.token_number IS NULL OR TRIM(NEW.token_number) = '' THEN
      v_prefix := SPLIT_PART(v_token_style, '-', 1);
      IF v_prefix IS NULL OR TRIM(v_prefix) = '' OR v_prefix = v_token_style THEN
        v_prefix := 'T';
      END IF;
      NEW.token_number := UPPER(TRIM(v_prefix)) || '-' || LPAD(NEW.token_seq::TEXT, 3, '0');
    END IF;

    IF NEW.queue_status IN ('called', 'in_consultation') AND NEW.called_at IS NULL THEN
      NEW.called_at := NOW();
    END IF;

    IF NEW.queue_status = 'completed' AND NEW.completed_at IS NULL THEN
      NEW.completed_at := NOW();
    END IF;

    NEW.updated_at := NOW();
    RETURN NEW;
  ELSIF TG_OP = 'UPDATE' THEN
    -- Preserve immutable daily token identity across updates
    NEW.service_date := COALESCE(NEW.service_date, OLD.service_date);
    NEW.token_seq := COALESCE(NEW.token_seq, OLD.token_seq);
    IF NEW.token_number IS NULL OR TRIM(NEW.token_number) = '' THEN
      NEW.token_number := OLD.token_number;
    END IF;

    IF NEW.queue_status IN ('called', 'in_consultation') AND OLD.called_at IS NULL AND NEW.called_at IS NULL THEN
      NEW.called_at := NOW();
    END IF;

    IF NEW.queue_status = 'completed' AND OLD.completed_at IS NULL AND NEW.completed_at IS NULL THEN
      NEW.completed_at := NOW();
    END IF;

    NEW.updated_at := NOW();
    RETURN NEW;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_assign_encounter_token ON public.encounters;
CREATE TRIGGER trg_assign_encounter_token
  BEFORE INSERT OR UPDATE ON public.encounters
  FOR EACH ROW
  EXECUTE FUNCTION public.fn_assign_encounter_token_and_timestamps();

-- ============================================================================
-- 5. MINIMAL JUSTIFIED OPERATIONAL B-TREE INDEXES
--    (Zero GIN indexes on custom_fields, Zero duplicate indexes)
-- ============================================================================

-- Patients: fast search by 10-digit/E.164 mobile and case-insensitive full_name
-- Note: (organization_id, patient_code) is already indexed by uq_patients_org_patient_code
CREATE INDEX IF NOT EXISTS idx_patients_org_mobile
  ON public.patients (organization_id, mobile);

CREATE INDEX IF NOT EXISTS idx_patients_org_name_lower
  ON public.patients (organization_id, LOWER(full_name));

-- Appointments: fast schedule lookup by branch/date, patient history, and status
CREATE INDEX IF NOT EXISTS idx_appointments_org_clinic_sched
  ON public.appointments (organization_id, clinic_id, scheduled_at);

CREATE INDEX IF NOT EXISTS idx_appointments_org_patient_sched
  ON public.appointments (organization_id, patient_id, scheduled_at DESC);

CREATE INDEX IF NOT EXISTS idx_appointments_clinic_sched_status
  ON public.appointments (clinic_id, scheduled_at, status);

-- Encounters: live queue filtering by branch/service_date/queue_status and patient visit history
-- Note: (organization_id, clinic_id, service_date, token_seq) is already indexed by uq_encounters_daily_clinic_token_seq
CREATE INDEX IF NOT EXISTS idx_encounters_org_clinic_queue
  ON public.encounters (organization_id, clinic_id, service_date, queue_status);

CREATE INDEX IF NOT EXISTS idx_encounters_patient_created
  ON public.encounters (patient_id, created_at DESC);

-- ============================================================================
-- 6. MULTI-TENANT & BRANCH-SCOPE ROW LEVEL SECURITY (RLS)
-- ============================================================================

-- Helper: Verifies p_clinic_id belongs to p_org_id AND caller is an active member
-- of p_org_id who is either an Owner/Admin or explicitly scoped to p_clinic_id
-- in `public.membership_clinic_scopes`.
CREATE OR REPLACE FUNCTION public.user_has_clinic_access(
  p_org_id UUID,
  p_clinic_id UUID
)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, auth, pg_temp
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.memberships m
    INNER JOIN public.clinics c
      ON c.id = p_clinic_id
     AND c.organization_id = p_org_id
    WHERE m.user_id = auth.uid()
      AND m.organization_id = p_org_id
      AND m.status = 'active'
      AND (
        m.is_primary_owner = TRUE
        OR m.org_authority IN ('primary_owner', 'administrator')
        OR EXISTS (
          SELECT 1
          FROM public.membership_clinic_scopes mcs
          WHERE mcs.membership_id = m.id
            AND mcs.clinic_id = p_clinic_id
        )
      )
  );
$$;

GRANT EXECUTE ON FUNCTION public.user_has_clinic_access(UUID, UUID) TO authenticated, service_role;

-- Ensure RLS remains enabled on all operational tables
ALTER TABLE public.patients ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.appointments ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.encounters ENABLE ROW LEVEL SECURITY;

-- Patients RLS: Organization-scoped SELECT (returning patients can visit any authorized branch of the org)
-- and branch-scope validated INSERT/UPDATE when primary_clinic_id is specified.
DROP POLICY IF EXISTS "Tenant members can view patients" ON public.patients;
CREATE POLICY "Tenant members can view patients"
  ON public.patients FOR SELECT
  USING (organization_id IN (SELECT public.get_user_organization_ids()));

DROP POLICY IF EXISTS "Tenant members can manage patients" ON public.patients;
CREATE POLICY "Tenant members can manage patients"
  ON public.patients FOR ALL
  USING (organization_id IN (SELECT public.get_user_organization_ids()))
  WITH CHECK (
    organization_id IN (SELECT public.get_user_organization_ids())
    AND (
      primary_clinic_id IS NULL
      OR public.user_has_clinic_access(organization_id, primary_clinic_id)
    )
  );

-- Appointments RLS: Organization + Branch-Scope isolated
DROP POLICY IF EXISTS "Tenant members can view appointments" ON public.appointments;
CREATE POLICY "Tenant members can view appointments"
  ON public.appointments FOR SELECT
  USING (
    organization_id IN (SELECT public.get_user_organization_ids())
    AND public.user_has_clinic_access(organization_id, clinic_id)
  );

DROP POLICY IF EXISTS "Tenant members can manage appointments" ON public.appointments;
CREATE POLICY "Tenant members can manage appointments"
  ON public.appointments FOR ALL
  USING (
    organization_id IN (SELECT public.get_user_organization_ids())
    AND public.user_has_clinic_access(organization_id, clinic_id)
  )
  WITH CHECK (
    organization_id IN (SELECT public.get_user_organization_ids())
    AND public.user_has_clinic_access(organization_id, clinic_id)
  );

-- Encounters RLS: Organization + Branch-Scope isolated
DROP POLICY IF EXISTS "Tenant members can view encounters" ON public.encounters;
CREATE POLICY "Tenant members can view encounters"
  ON public.encounters FOR SELECT
  USING (
    organization_id IN (SELECT public.get_user_organization_ids())
    AND public.user_has_clinic_access(organization_id, clinic_id)
  );

DROP POLICY IF EXISTS "Tenant members can manage encounters" ON public.encounters;
CREATE POLICY "Tenant members can manage encounters"
  ON public.encounters FOR ALL
  USING (
    organization_id IN (SELECT public.get_user_organization_ids())
    AND public.user_has_clinic_access(organization_id, clinic_id)
  )
  WITH CHECK (
    organization_id IN (SELECT public.get_user_organization_ids())
    AND public.user_has_clinic_access(organization_id, clinic_id)
  );
