-- ============================================================================
-- Migration 24: Patient Import/Export Permission Alignment
-- ============================================================================
-- Aligns public.fn_member_has_permission(UUID, VARCHAR) with the existing
-- Healthiva effective permission resolver in apps/web/lib/server-auth.ts:
--   1. Primary Owner (is_primary_owner / org_authority = 'primary_owner') and
--      canonical Owner role ('11111111-1111-1111-1111-111111111111') receive
--      all permissions by default. Custom roles named 'Owner' do NOT.
--   2. Custom permission_mode evaluates custom_permissions (NULL-safe).
--   3. Template permission_mode evaluates EVERY assigned role in membership_roles:
--        a. organization_role_permissions (scoped by organization_id + role_id)
--        b. organization_settings.workflow_json->'role_overrides' (preserving
--           intentionally empty `[]` overrides and failing closed on malformed
--           override values so revoked permissions are never restored)
--        c. Custom roles (is_custom = TRUE) have no factory fallback
--        d. System roles fall back to public.role_permissions only when no
--           organization override exists
--   4. Preserves Migration 22 semantics for unrelated permissions:
--        - NO automatic administrator org_authority bypass.
--        - NO bypass of visits.sign / can_prescribe restrictions.
--   5. Fails closed on NULL, inactive/suspended membership, cross-tenant role,
--      or unknown permission_mode.
-- ============================================================================

CREATE OR REPLACE FUNCTION public.fn_member_has_permission(
  p_membership_id UUID,
  p_permission_code VARCHAR
)
RETURNS BOOLEAN
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_membership RECORD;
  v_role RECORD;
  v_role_overrides JSONB := NULL;
  v_has_override_key BOOLEAN := FALSE;
  v_override_val JSONB := NULL;
  v_has_org_role_rows BOOLEAN := FALSE;
  v_norm_code TEXT;
  v_norm_role_name TEXT;
BEGIN
  -- 1. Strict parameter validation: fail closed
  IF p_membership_id IS NULL OR p_permission_code IS NULL THEN
    RETURN FALSE;
  END IF;

  v_norm_code := TRIM(p_permission_code);
  IF v_norm_code = '' THEN
    RETURN FALSE;
  END IF;

  -- 2. Resolve active membership only
  SELECT
    m.id,
    m.organization_id,
    m.status,
    m.permission_mode,
    m.custom_permissions,
    m.is_primary_owner,
    m.org_authority
  INTO v_membership
  FROM public.memberships m
  WHERE m.id = p_membership_id
    AND m.status = 'active';

  IF NOT FOUND THEN
    RETURN FALSE;
  END IF;

  -- 3. Primary Owner / Canonical Owner UUID bypass ONLY
  -- Custom roles named 'Owner' must NOT receive automatic privileged access.
  IF v_membership.is_primary_owner IS TRUE
     OR v_membership.org_authority = 'primary_owner'
     OR EXISTS (
       SELECT 1
       FROM public.membership_roles mr
       WHERE mr.membership_id = p_membership_id
         AND mr.role_id = '11111111-1111-1111-1111-111111111111'::uuid
     ) THEN
    RETURN TRUE;
  END IF;

  -- 4. Custom permission mode (NULL-safe array check)
  IF v_membership.permission_mode = 'custom' THEN
    RETURN COALESCE(
      v_membership.custom_permissions IS NOT NULL
      AND v_norm_code = ANY(v_membership.custom_permissions),
      FALSE
    );
  END IF;

  -- 5. Template permission mode: evaluate assigned roles without expanding
  --    administrator privileges or bypassing visits.sign prescribing checks.
  IF v_membership.permission_mode = 'template' THEN
    -- Non-Owner roles never receive org.manage via role templates
    IF v_norm_code = 'org.manage' THEN
      RETURN FALSE;
    END IF;

    -- Load organization-level role_overrides once
    SELECT os.workflow_json->'role_overrides'
    INTO v_role_overrides
    FROM public.organization_settings os
    WHERE os.organization_id = v_membership.organization_id;

    -- Evaluate every assigned role (supports multi-role memberships)
    FOR v_role IN
      SELECT
        r.id,
        r.name,
        r.is_custom,
        r.can_prescribe,
        r.organization_id AS role_org_id
      FROM public.membership_roles mr
      JOIN public.roles r ON r.id = mr.role_id
      WHERE mr.membership_id = p_membership_id
    LOOP
      -- Cross-tenant guard: ignore custom roles belonging to another organization
      IF v_role.role_org_id IS NOT NULL
         AND v_role.role_org_id IS DISTINCT FROM v_membership.organization_id THEN
        CONTINUE;
      END IF;

      -- Prescribing invariant: visits.sign requires can_prescribe = TRUE on the role
      IF v_norm_code = 'visits.sign' AND v_role.can_prescribe IS NOT TRUE THEN
        CONTINUE;
      END IF;

      -- 5a. Check organization_role_permissions for (organization_id, role_id)
      SELECT EXISTS (
        SELECT 1
        FROM public.organization_role_permissions orp
        WHERE orp.organization_id = v_membership.organization_id
          AND orp.role_id = v_role.id
      )
      INTO v_has_org_role_rows;

      IF v_has_org_role_rows IS TRUE THEN
        IF EXISTS (
          SELECT 1
          FROM public.organization_role_permissions orp
          JOIN public.permissions p ON p.id = orp.permission_id
          WHERE orp.organization_id = v_membership.organization_id
            AND orp.role_id = v_role.id
            AND p.code = v_norm_code
        ) THEN
          RETURN TRUE;
        END IF;
        -- Organization has explicit rows for this role; do NOT fall back to factory defaults
        CONTINUE;
      END IF;

      -- 5b. Check explicit override in organization_settings.workflow_json.role_overrides
      -- Malformed override structures (non-object root or non-array role value)
      -- MUST fail closed and NEVER fall back to factory role_permissions.
      IF v_role_overrides IS NOT NULL THEN
        IF jsonb_typeof(v_role_overrides) <> 'object' THEN
          CONTINUE;
        END IF;

        v_has_override_key := FALSE;
        v_override_val := NULL;
        v_norm_role_name := LOWER(TRIM(COALESCE(v_role.name, '')));

        IF v_role_overrides ? v_role.id::text THEN
          v_has_override_key := TRUE;
          v_override_val := v_role_overrides -> v_role.id::text;
        ELSIF v_role.name IS NOT NULL AND (v_role_overrides ? v_role.name) THEN
          v_has_override_key := TRUE;
          v_override_val := v_role_overrides -> v_role.name;
        ELSIF v_norm_role_name <> '' AND (v_role_overrides ? v_norm_role_name) THEN
          v_has_override_key := TRUE;
          v_override_val := v_role_overrides -> v_norm_role_name;
        END IF;

        IF v_has_override_key IS TRUE THEN
          IF v_override_val IS NOT NULL AND jsonb_typeof(v_override_val) = 'array' THEN
            IF EXISTS (
              SELECT 1
              FROM jsonb_array_elements_text(v_override_val) AS elem
              WHERE elem = v_norm_code
            ) THEN
              RETURN TRUE;
            END IF;
          END IF;
          -- Explicit override (empty [], non-matching, or malformed non-array) blocks factory fallback
          CONTINUE;
        END IF;
      END IF;

      -- 5c. Custom roles have no factory defaults
      IF v_role.is_custom IS TRUE THEN
        CONTINUE;
      END IF;

      -- 5d. System role factory defaults in public.role_permissions
      IF EXISTS (
        SELECT 1
        FROM public.role_permissions rp
        JOIN public.permissions p ON p.id = rp.permission_id
        WHERE rp.role_id = v_role.id
          AND p.code = v_norm_code
      ) THEN
        RETURN TRUE;
      END IF;
    END LOOP;

    RETURN FALSE;
  END IF;

  -- 6. Reject unknown or NULL permission_mode (fail closed)
  RETURN FALSE;
END;
$$;

-- Preserve exact SECURITY DEFINER signature revocations and grants
REVOKE ALL ON FUNCTION public.fn_member_has_permission(UUID, VARCHAR) FROM public, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fn_member_has_permission(UUID, VARCHAR) TO service_role;
