-- ============================================================================
-- HEALTHIVA - Migration 11: Phase 1 Security & RBAC Invariants
-- 1. Universal NMC Prescribing Invariant (`visits.sign`) in public.has_permission
--    (Applies to ALL users including Primary Owner)
-- 2. Empty Permission-Set (`[]`) Preservation in public.has_permission &
--    public.get_organization_roles
-- 3. Database-Level MAIN Branch & Last-Active-Branch Protection Trigger on public.clinics
-- ============================================================================

-- 1. FUNCTION: public.has_permission (Universal NMC Invariant + Empty-Set Override Support)
CREATE OR REPLACE FUNCTION public.has_permission(
    p_user_id UUID,
    p_org_id UUID,
    p_permission_code TEXT
) RETURNS BOOLEAN
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public, auth, pg_temp
AS $$
DECLARE
    v_membership_id UUID;
    v_is_primary_owner BOOLEAN;
    v_org_authority VARCHAR(30);
    v_permission_mode VARCHAR(20);
    v_custom_perms TEXT[];
    v_role_id UUID;
    v_role_name VARCHAR(100);
    v_role_is_custom BOOLEAN;
    v_role_can_prescribe BOOLEAN;
    v_doctor_reg_no VARCHAR(100);
    v_role_overrides JSONB;
    v_explicit_override JSONB;
BEGIN
    -- 1. Fetch active membership, authority, and assigned role
    SELECT m.id, m.is_primary_owner, m.org_authority, m.permission_mode, m.custom_permissions,
           mr.role_id, r.name, COALESCE(r.is_custom, FALSE), COALESCE(r.can_prescribe, FALSE)
    INTO v_membership_id, v_is_primary_owner, v_org_authority, v_permission_mode, v_custom_perms,
         v_role_id, v_role_name, v_role_is_custom, v_role_can_prescribe
    FROM public.memberships m
    LEFT JOIN public.membership_roles mr ON mr.membership_id = m.id
    LEFT JOIN public.roles r ON r.id = mr.role_id
    WHERE m.user_id = p_user_id
      AND m.organization_id = p_org_id
      AND m.status = 'active'
    LIMIT 1;

    IF v_membership_id IS NULL THEN
        RETURN FALSE;
    END IF;

    -- 2. UNIVERSAL NMC CLINICAL PRESCRIBING INVARIANT:
    -- Evaluated BEFORE Primary Owner bypass! Even Primary Owner must hold prescriber eligibility
    -- AND a valid non-empty NMC registration number in public.profiles to hold `visits.sign`.
    IF p_permission_code = 'visits.sign' THEN
        IF COALESCE(v_role_can_prescribe, FALSE) IS NOT TRUE AND v_is_primary_owner IS NOT TRUE THEN
            RETURN FALSE;
        END IF;

        SELECT doctor_reg_no INTO v_doctor_reg_no
        FROM public.profiles
        WHERE id = p_user_id;

        IF v_doctor_reg_no IS NULL OR TRIM(v_doctor_reg_no) = '' THEN
            RETURN FALSE;
        END IF;

        -- If Primary Owner or Administrator with valid NMC Reg No & prescriber role, allow
        IF v_is_primary_owner = TRUE OR v_org_authority = 'administrator' THEN
            RETURN TRUE;
        END IF;
    END IF;

    -- 3. Primary Owner & Administrator hold full governance/operational access (except visits.sign handled above)
    IF v_is_primary_owner = TRUE OR v_org_authority = 'administrator' THEN
        RETURN TRUE;
    END IF;

    -- Non-owner operational roles can never hold org.manage
    IF p_permission_code = 'org.manage' THEN
        RETURN FALSE;
    END IF;

    -- 4. Individual Custom Permissions Override
    IF v_permission_mode = 'custom' THEN
        RETURN (v_custom_perms IS NOT NULL AND p_permission_code = ANY(v_custom_perms));
    END IF;

    -- 5. Role Capabilities: Replacement Model in organization_role_permissions
    IF EXISTS (
        SELECT 1 FROM public.organization_role_permissions
        WHERE organization_id = p_org_id AND role_id = v_role_id
    ) THEN
        RETURN EXISTS (
            SELECT 1
            FROM public.organization_role_permissions orp
            JOIN public.permissions p ON p.id = orp.permission_id
            WHERE orp.organization_id = p_org_id
              AND orp.role_id = v_role_id
              AND p.code = p_permission_code
        );
    END IF;

    -- 6. Check explicit override in organization_settings.workflow_json -> 'role_overrides'
    -- Preserves intentionally empty `[]` permission sets when an admin unchecks all capabilities!
    SELECT workflow_json -> 'role_overrides' INTO v_role_overrides
    FROM public.organization_settings
    WHERE organization_id = p_org_id;

    IF v_role_overrides IS NOT NULL AND jsonb_typeof(v_role_overrides) = 'object' THEN
        v_explicit_override := COALESCE(
            v_role_overrides -> (v_role_id::TEXT),
            v_role_overrides -> v_role_name,
            v_role_overrides -> LOWER(COALESCE(v_role_name, ''))
        );
        IF v_explicit_override IS NOT NULL AND jsonb_typeof(v_explicit_override) = 'array' THEN
            RETURN v_explicit_override ? p_permission_code;
        END IF;
    END IF;

    -- 7. Custom roles have no factory defaults
    IF v_role_is_custom = TRUE THEN
        RETURN FALSE;
    END IF;

    -- 8. Factory Default Fallback: System role permissions
    RETURN EXISTS (
        SELECT 1
        FROM public.role_permissions rp
        JOIN public.permissions p ON p.id = rp.permission_id
        WHERE rp.role_id = v_role_id
          AND p.code = p_permission_code
    );
END;
$$;

-- 2. RPC: public.get_organization_roles (Preserves Empty `[]` Overrides)
CREATE OR REPLACE FUNCTION public.get_organization_roles(
    p_org_id UUID
) RETURNS JSONB
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public, auth, pg_temp
AS $$
DECLARE
    v_roles JSONB;
    v_role_overrides JSONB;
BEGIN
    SELECT workflow_json -> 'role_overrides' INTO v_role_overrides
    FROM public.organization_settings
    WHERE organization_id = p_org_id;

    SELECT jsonb_agg(role_obj) INTO v_roles
    FROM (
        SELECT jsonb_build_object(
            'id', r.id,
            'name', r.name,
            'description', r.description,
            'icon', COALESCE(r.icon, 'shield'),
            'is_custom', COALESCE(r.is_custom, FALSE),
            'can_prescribe', COALESCE(r.can_prescribe, FALSE),
            'organization_id', r.organization_id,
            'permissions', COALESCE(
                -- 1. Non-empty rows in organization_role_permissions
                (
                    SELECT jsonb_agg(p.code)
                    FROM public.organization_role_permissions orp
                    JOIN public.permissions p ON p.id = orp.permission_id
                    WHERE orp.organization_id = p_org_id AND orp.role_id = r.id
                ),
                -- 2. Explicit override in organization_settings.workflow_json.role_overrides (including `[]`)
                CASE
                    WHEN v_role_overrides IS NOT NULL AND jsonb_typeof(v_role_overrides) = 'object' THEN
                        COALESCE(
                            v_role_overrides -> (r.id::TEXT),
                            v_role_overrides -> r.name,
                            v_role_overrides -> LOWER(r.name)
                        )
                    ELSE NULL
                END,
                -- 3. Custom roles default to `[]`
                CASE WHEN COALESCE(r.is_custom, FALSE) = TRUE THEN '[]'::jsonb ELSE NULL END,
                -- 4. Standard system role factory defaults
                (
                    SELECT jsonb_agg(p.code)
                    FROM public.role_permissions rp
                    JOIN public.permissions p ON p.id = rp.permission_id
                    WHERE rp.role_id = r.id
                ),
                '[]'::jsonb
            )
        ) AS role_obj
        FROM public.roles r
        WHERE (r.organization_id IS NULL OR r.organization_id = p_org_id)
          AND LOWER(TRIM(r.name)) != 'owner'
        ORDER BY r.is_custom ASC, r.name ASC
    ) sub;

    RETURN COALESCE(v_roles, '[]'::jsonb);
END;
$$;

-- 3. TRIGGER: Guard MAIN Branch and Last Active Branch on public.clinics
CREATE OR REPLACE FUNCTION public.fn_guard_main_and_last_active_branch()
RETURNS TRIGGER
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_other_active_count INT := 0;
BEGIN
    IF TG_OP = 'DELETE' THEN
        IF UPPER(TRIM(COALESCE(OLD.code, ''))) = 'MAIN' THEN
            RAISE EXCEPTION 'Security Policy Violation: The primary MAIN branch cannot be deleted.';
        END IF;

        IF OLD.is_active = TRUE THEN
            SELECT COUNT(*) INTO v_other_active_count
            FROM public.clinics
            WHERE organization_id = OLD.organization_id
              AND is_active = TRUE
              AND id != OLD.id;

            IF v_other_active_count = 0 THEN
                RAISE EXCEPTION 'Security Policy Violation: Cannot delete the only active branch in the clinic.';
            END IF;
        END IF;

        RETURN OLD;
    ELSIF TG_OP = 'UPDATE' THEN
        IF UPPER(TRIM(COALESCE(OLD.code, ''))) = 'MAIN' THEN
            IF UPPER(TRIM(COALESCE(NEW.code, ''))) != 'MAIN' THEN
                RAISE EXCEPTION 'Security Policy Violation: The primary MAIN branch code cannot be modified.';
            END IF;
            IF NEW.is_active = FALSE THEN
                RAISE EXCEPTION 'Security Policy Violation: The primary MAIN branch cannot be deactivated.';
            END IF;
        END IF;

        IF OLD.is_active = TRUE AND NEW.is_active = FALSE THEN
            SELECT COUNT(*) INTO v_other_active_count
            FROM public.clinics
            WHERE organization_id = OLD.organization_id
              AND is_active = TRUE
              AND id != OLD.id;

            IF v_other_active_count = 0 THEN
                RAISE EXCEPTION 'Security Policy Violation: Cannot deactivate the only active branch in your clinic. At least one branch must remain active.';
            END IF;
        END IF;

        RETURN NEW;
    END IF;

    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_guard_main_and_last_active_branch ON public.clinics;
CREATE TRIGGER trg_guard_main_and_last_active_branch
BEFORE UPDATE OR DELETE ON public.clinics
FOR EACH ROW EXECUTE FUNCTION public.fn_guard_main_and_last_active_branch();
