-- ============================================================================
-- Rollback for Migration 24: Restore Migration 22 fn_member_has_permission
-- ============================================================================
-- Restores the exact Migration 22 definition and privileges for
-- public.fn_member_has_permission(UUID, VARCHAR).
-- Do NOT execute without explicit approval.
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
BEGIN
  IF p_membership_id IS NULL OR p_permission_code IS NULL OR TRIM(p_permission_code) = '' THEN
    RETURN FALSE;
  END IF;

  SELECT m.id, m.status, m.permission_mode, m.custom_permissions, m.is_primary_owner, m.org_authority
  INTO v_membership
  FROM public.memberships m
  WHERE m.id = p_membership_id AND m.status = 'active';

  IF NOT FOUND THEN
    RETURN FALSE;
  END IF;

  IF v_membership.is_primary_owner IS TRUE
     OR v_membership.org_authority = 'primary_owner'
     OR EXISTS (
       SELECT 1 FROM public.membership_roles mr
       WHERE mr.membership_id = p_membership_id
         AND mr.role_id = '11111111-1111-1111-1111-111111111111'::uuid
     ) THEN
    RETURN TRUE;
  END IF;

  IF v_membership.permission_mode = 'custom' THEN
    RETURN COALESCE(
      v_membership.custom_permissions IS NOT NULL
      AND p_permission_code = ANY(v_membership.custom_permissions),
      FALSE
    );
  END IF;

  IF v_membership.permission_mode = 'template' THEN
    RETURN COALESCE(EXISTS (
      SELECT 1
      FROM public.membership_roles mr
      JOIN public.role_permissions rp ON rp.role_id = mr.role_id
      JOIN public.permissions p ON p.id = rp.permission_id AND p.code = p_permission_code
      WHERE mr.membership_id = p_membership_id
    ), FALSE);
  END IF;

  RETURN FALSE;
END;
$$;

REVOKE ALL ON FUNCTION public.fn_member_has_permission(UUID, VARCHAR) FROM public, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fn_member_has_permission(UUID, VARCHAR) TO service_role;
