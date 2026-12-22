import { createClient, type SupabaseClient, type User } from '@supabase/supabase-js';
import { createHash } from 'node:crypto';
import {
  ALL_PERMISSIONS,
  DEFAULT_ROLE_PERMISSIONS,
  type PermissionCode,
  resolveEffectivePermissions,
} from '@/lib/permissions';
import {
  type FeatureKey,
  type ModuleKey,
  type ModulesMap,
  type RawPlanRecord,
  type RawSubscriptionRecord,
  type ResolvedOrgEntitlements,
  resolveOrgEntitlements,
} from '@/lib/entitlements';

export type ClinicModuleKey = ModuleKey;

export type ConfiguredModulesMap = ModulesMap;

export interface AuthorizeRequestOptions {
  /**
   * Required RBAC permission(s) from the canonical 11-permission catalog.
   * If an array is passed, caller must hold at least one (or all if requireAllPermissions = true).
   */
  requiredPermission?: PermissionCode | PermissionCode[];
  requireAllPermissions?: boolean;

  /**
   * Require the caller to be the Primary Owner (is_primary_owner === true).
   */
  requirePrimaryOwner?: boolean;

  /**
   * Require the caller to be Primary Owner or Co-Owner / Administrator.
   */
  requireAdminOrOwner?: boolean;

  /**
   * Optional Clinic Module gate (Entitlement -> Clinic Configuration -> Effective Module).
   */
  requiredModule?: ClinicModuleKey;

  /**
   * Optional Commercial Feature gate (Evaluated against plan entitlements).
   */
  requiredFeature?: FeatureKey;

  /**
   * Optional Branch Scope gate (verifies clinic_id belongs to org, is active on writes, and is in user's branch scope).
   */
  targetClinicId?: string | null;

  /**
   * Optional explicit organizationId from request payload to verify against the caller's active membership.
   */
  targetOrganizationId?: string | null;
}

export interface AuthorizedUserProfile {
  id: string;
  full_name: string | null;
  email: string | null;
  mobile: string | null;
  doctor_reg_no: string | null;
}

export interface AuthorizedMembership {
  id: string;
  user_id: string;
  organization_id: string;
  status: string;
  is_primary_owner: boolean;
  org_authority: 'primary_owner' | 'administrator' | 'none' | string;
  permission_mode: 'template' | 'custom' | string | null;
  custom_permissions: string[] | null;
  default_clinic_id: string | null;
  joined_at?: string | null;
  created_at?: string;
}

export interface AuthorizedRoleInfo {
  id: string;
  name: string;
  description?: string | null;
  icon?: string | null;
  is_custom: boolean;
  can_prescribe: boolean;
  organization_id?: string | null;
}

export interface AuthorizedClinicSummary {
  id: string;
  organization_id: string;
  name: string;
  code: string;
  is_active: boolean;
  address?: string | null;
  city?: string | null;
  phone?: string | null;
  email?: string | null;
  gstin?: string | null;
  upi_vpa?: string | null;
  created_at?: string | null;
}

export interface AuthorizeSuccess {
  authorized: true;
  client: SupabaseClient;
  user: User;
  profile: AuthorizedUserProfile | null;
  membership: AuthorizedMembership;
  organizationId: string;
  organizationName: string;
  timezone: string;
  specialty: string;
  logoUrl: string | null;
  workflowJson: Record<string, unknown>;
  clinics: AuthorizedClinicSummary[];
  scopedClinicIds: string[];
  isOwner: boolean;
  isPrimaryOwner: boolean;
  isAdministrator: boolean;
  orgAuthority: 'primary_owner' | 'administrator' | 'none';
  userRole: string;
  roleObj: AuthorizedRoleInfo | null;
  canPrescribe: boolean;
  userPermissions: PermissionCode[];
  entitledModules: ConfiguredModulesMap;
  configuredModules: ConfiguredModulesMap;
  effectiveModules: ConfiguredModulesMap;
  entitlements: ResolvedOrgEntitlements;
  roleOverrides: Record<string, string[]> | null;
}

export interface AuthorizeFailure {
  authorized: false;
  error: string;
  status: number;
  isSuspended?: boolean;
  code?: string;
}

export type AuthorizeResult = AuthorizeSuccess | AuthorizeFailure;

export const SYSTEM_ROLE_UUIDS: Record<string, string> = {
  owner: '11111111-1111-1111-1111-111111111111',
  doctor: '22222222-2222-2222-2222-222222222222',
  receptionist: '33333333-3333-3333-3333-333333333333',
  pharmacist: '44444444-4444-4444-4444-444444444444',
};

/**
 * Creates a user-scoped server-side Supabase client with the caller's validated Bearer JWT.
 * Ensures PostgreSQL RLS and `auth.uid()` resolve to the authenticated caller for all queries and RPCs.
 */
export function getAuthenticatedClient(token: string): SupabaseClient {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL || process.env.SUPABASE_URL;
  const anonKey =
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || process.env.SUPABASE_ANON_KEY;

  if (!url || !anonKey) {
    throw new Error(
      'NEXT_PUBLIC_SUPABASE_URL and NEXT_PUBLIC_SUPABASE_ANON_KEY must be configured.'
    );
  }

  return createClient(url, anonKey, {
    auth: { persistSession: false, autoRefreshToken: false },
    global: {
      headers: { Authorization: `Bearer ${token}` },
    },
  });
}

/**
 * Creates an admin/privileged Supabase client using SUPABASE_SERVICE_ROLE_KEY.
 * STRICTLY restricted to system-level maintenance, background cron jobs, or explicit admin actions.
 * NEVER use for normal user-scoped API requests or user-facing billing RPCs.
 */
export function getServiceRoleClient(): SupabaseClient {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL || process.env.SUPABASE_URL;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !serviceKey) {
    throw new Error(
      'NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required for privileged operations.'
    );
  }

  return createClient(url, serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
}

/**
 * Resolves effective permissions for a single role, properly handling the case
 * where an Owner/Administrator intentionally unchecks all permissions (`[]`)
 * without reverting back to factory defaults.
 */
export function resolveRoleEffectivePermissions(params: {
  roleId: string;
  roleName: string;
  isCustom: boolean;
  canPrescribe: boolean;
  orgRolePermCodes?: string[];
  defaultRolePermCodes?: string[];
  roleOverrides?: Record<string, string[]> | null;
}): PermissionCode[] {
  const {
    roleId,
    roleName,
    isCustom,
    canPrescribe,
    orgRolePermCodes = [],
    defaultRolePermCodes = [],
    roleOverrides = null,
  } = params;

  const normalizedName = (roleName || '').trim().toLowerCase();
  const CANONICAL_OWNER_ROLE_ID = '11111111-1111-1111-1111-111111111111';
  if (roleId === CANONICAL_OWNER_ROLE_ID || (!isCustom && normalizedName === 'owner')) {
    return [...ALL_PERMISSIONS];
  }

  let resolved: string[] = [];

  // 1. If organization_role_permissions has non-empty rows for this role, use them
  if (orgRolePermCodes.length > 0) {
    resolved = [...orgRolePermCodes];
  } else if (roleOverrides !== null && (typeof roleOverrides !== 'object' || Array.isArray(roleOverrides))) {
    // Malformed role_overrides root: fail closed instead of restoring factory defaults
    resolved = [];
  } else {
    // 2. Check explicit override in organization_settings.workflow_json.role_overrides
    // This preserves an intentionally empty array `[]` when an admin unchecks all permissions,
    // and fails closed if an explicit override key has a malformed non-array value.
    const hasKey = (k: string) =>
      Boolean(roleOverrides && k && Object.prototype.hasOwnProperty.call(roleOverrides, k));
    const hasExplicitKey = hasKey(roleId) || hasKey(roleName) || hasKey(normalizedName);
    const matchedVal = hasKey(roleId)
      ? roleOverrides![roleId]
      : hasKey(roleName)
      ? roleOverrides![roleName]
      : hasKey(normalizedName)
      ? roleOverrides![normalizedName]
      : undefined;

    if (hasExplicitKey) {
      resolved = Array.isArray(matchedVal) ? [...matchedVal] : [];
    } else if (isCustom) {
      // 3. Custom roles have no factory defaults; if no rows exist, permissions are []
      resolved = [];
    } else if (defaultRolePermCodes.length > 0) {
      // 4. Standard system role factory defaults from DB role_permissions
      resolved = [...defaultRolePermCodes];
    } else {
      // 5. Fallback to canonical TypeScript defaults
      resolved = [...(DEFAULT_ROLE_PERMISSIONS[normalizedName] || [])];
    }
  }

  // Filter to valid canonical permissions, strip org.manage from non-Owner roles, and enforce canPrescribe
  return resolved.filter((code): code is PermissionCode => {
    if (!ALL_PERMISSIONS.includes(code as PermissionCode)) return false;
    if (code === 'org.manage') return false;
    if (code === 'visits.sign' && !canPrescribe) return false;
    return true;
  });
}

/**
 * Synchronizes explicit role permission overrides (including empty `[]`) into
 * `organization_settings.workflow_json.role_overrides` so that empty permission sets
 * never fall back to factory defaults.
 */
export async function syncRoleOverridesInSettings(
  client: SupabaseClient,
  organizationId: string,
  roleId: string | null | undefined,
  roleName: string,
  sanitizedCodes: string[],
  removeRole = false
): Promise<void> {
  try {
    const { data: currentSettings } = await client
      .from('organization_settings')
      .select('workflow_json')
      .eq('organization_id', organizationId)
      .maybeSingle();

    const currentWorkflow = (currentSettings?.workflow_json as Record<string, unknown>) || {};
    const currentOverrides = {
      ...((currentWorkflow.role_overrides as Record<string, string[]>) || {}),
    };

    const cleanName = roleName.trim();
    const lowerName = cleanName.toLowerCase();

    if (removeRole) {
      if (roleId) delete currentOverrides[roleId];
      delete currentOverrides[cleanName];
      delete currentOverrides[lowerName];
    } else {
      if (roleId) currentOverrides[roleId] = sanitizedCodes;
      currentOverrides[cleanName] = sanitizedCodes;
      currentOverrides[lowerName] = sanitizedCodes;
    }

    const updatedWorkflow = {
      ...currentWorkflow,
      role_overrides: currentOverrides,
    };

    if (currentSettings) {
      await client
        .from('organization_settings')
        .update({
          workflow_json: updatedWorkflow,
          updated_at: new Date().toISOString(),
        })
        .eq('organization_id', organizationId);
    }
  } catch (err) {
    console.warn('[syncRoleOverridesInSettings non-critical warning]:', err);
  }
}

/**
 * Validates that all provided branch IDs exist and belong to the caller's organization.
 * Prevents cross-tenant branch scope injection.
 */
export async function verifyBranchesBelongToOrg(
  client: SupabaseClient,
  organizationId: string,
  branchIds: string[]
): Promise<{ valid: true; clinics: Array<{ id: string; name: string; code: string; is_active: boolean }> } | { valid: false; error: string; status: number }> {
  const uniqueIds = Array.from(
    new Set(
      (branchIds || [])
        .map((id) => (typeof id === 'string' ? id.trim() : ''))
        .filter(Boolean)
    )
  );

  if (uniqueIds.length === 0) {
    return {
      valid: false,
      error: 'At least one valid branch ID is required.',
      status: 400,
    };
  }

  const { data: rows, error } = await client
    .from('clinics')
    .select('id, name, code, is_active, organization_id')
    .eq('organization_id', organizationId)
    .in('id', uniqueIds);

  if (error || !rows || rows.length !== uniqueIds.length) {
    return {
      valid: false,
      error:
        'Cross-tenant security violation: One or more selected branches do not belong to your clinic organization.',
      status: 403,
    };
  }

  return {
    valid: true,
    clinics: rows.map((r) => ({
      id: String(r.id),
      name: String(r.name),
      code: String(r.code),
      is_active: Boolean(r.is_active),
    })),
  };
}

/**
 * Resolves and validates that a target role (by roleId or roleName) is either a global
 * system role (`organization_id IS NULL`) or a custom role belonging to the caller's organization.
 * Blocks cross-tenant custom role injection and unauthorized Owner role assignment.
 */
export async function verifyRoleBelongsToOrg(
  client: SupabaseClient,
  organizationId: string,
  params: { roleId?: string | null; roleName?: string | null; allowOwnerRole?: boolean }
): Promise<
  | {
      valid: true;
      roleId: string;
      roleName: string;
      isCustom: boolean;
      canPrescribe: boolean;
    }
  | { valid: false; error: string; status: number }
> {
  const { roleId, roleName, allowOwnerRole = false } = params;

  if (roleId) {
    const cleanId = String(roleId).trim();
    const { data: roleRow } = await client
      .from('roles')
      .select('id, name, is_custom, can_prescribe, organization_id')
      .eq('id', cleanId)
      .maybeSingle();

    if (!roleRow) {
      return { valid: false, error: 'Selected role was not found.', status: 404 };
    }

    if (roleRow.organization_id && roleRow.organization_id !== organizationId) {
      return {
        valid: false,
        error:
          'Cross-tenant security violation: Target role belongs to another clinic organization.',
        status: 403,
      };
    }

    if (!allowOwnerRole && String(roleRow.name).trim().toLowerCase() === 'owner') {
      return {
        valid: false,
        error: 'Security Policy Violation: The Owner role cannot be assigned via staff role assignment.',
        status: 403,
      };
    }

    return {
      valid: true,
      roleId: String(roleRow.id),
      roleName: String(roleRow.name),
      isCustom: Boolean(roleRow.is_custom),
      canPrescribe: Boolean(roleRow.can_prescribe),
    };
  }

  const cleanRoleName = String(roleName || 'Doctor').trim();
  const lowerRole = cleanRoleName.toLowerCase();

  if (!allowOwnerRole && lowerRole === 'owner') {
    return {
      valid: false,
      error: 'Security Policy Violation: The Owner role cannot be assigned via staff role assignment.',
      status: 403,
    };
  }

  // Query role scoped strictly to system roles (organization_id IS NULL) or caller's organization_id
  const { data: roleRows } = await client
    .from('roles')
    .select('id, name, is_custom, can_prescribe, organization_id')
    .ilike('name', cleanRoleName)
    .or(`organization_id.is.null,organization_id.eq.${organizationId}`);

  if (roleRows && roleRows.length > 0) {
    // Prefer org-specific match if both exist, otherwise system role
    const matched =
      roleRows.find((r) => r.organization_id === organizationId) || roleRows[0];
    return {
      valid: true,
      roleId: String(matched.id),
      roleName: String(matched.name),
      isCustom: Boolean(matched.is_custom),
      canPrescribe: Boolean(matched.can_prescribe),
    };
  }

  // Fallback for standard system roles if DB seed is not present
  if (SYSTEM_ROLE_UUIDS[lowerRole]) {
    return {
      valid: true,
      roleId: SYSTEM_ROLE_UUIDS[lowerRole],
      roleName: cleanRoleName,
      isCustom: false,
      canPrescribe: lowerRole === 'doctor' || lowerRole === 'owner',
    };
  }

  return {
    valid: false,
    error: `Role "${cleanRoleName}" does not exist in your clinic organization.`,
    status: 404,
  };
}

/**
 * Centralized Server-Side Authorization Pipeline (`authorizeRequest`)
 *
 * Evaluates the layered SaaS access model:
 *   1. Authentication (Bearer JWT verification)
 *   2. Active Membership & Tenant Resolution (with suspended check & cross-tenant org verification)
 *   3. Entitlement & Clinic Module Gate (ready for Phase 3/4: Entitlement -> Clinic Configuration -> Effective Module)
 *   4. Authority & RBAC Permission Gate (+ Universal NMC `visits.sign` Invariant for ALL users including Primary Owner)
 *   5. Branch Scope Gate (verifies target clinic_id belongs to org, is active for writes, and is in user's scope)
 */
const AUTH_USER_CACHE_TTL_MS = 5_000;
const authUserCache = new Map<string, { user: User; expiresAt: number }>();
const authUserInFlight = new Map<string, Promise<{ user: User | null; error: unknown }>>();

function getJwtExpMs(token: string): number {
  try {
    const parts = token.split('.');
    if (parts.length !== 3) return 0;
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    return typeof payload?.exp === 'number' ? payload.exp * 1000 : 0;
  } catch {
    return 0;
  }
}

async function getVerifiedAuthUser(
  client: SupabaseClient,
  token: string,
  skipCache = false
): Promise<{ user: User | null; error: unknown }> {
  const tokenHash = createHash('sha256').update(token).digest('hex');
  const now = Date.now();
  if (!skipCache) {
    const cached = authUserCache.get(tokenHash);
    if (cached && cached.expiresAt > now) {
      return { user: cached.user, error: null };
    }
    if (cached) {
      authUserCache.delete(tokenHash);
    }
  }

  const existingInFlight = authUserInFlight.get(tokenHash);
  if (existingInFlight) {
    return existingInFlight;
  }

  const promise = (async () => {
    const { data, error } = await client.auth.getUser(token);
    if (!error && data?.user) {
      const expMs = getJwtExpMs(token);
      const ttl = expMs > 0 ? Math.min(AUTH_USER_CACHE_TTL_MS, Math.max(0, expMs - Date.now())) : AUTH_USER_CACHE_TTL_MS;
      if (ttl > 200) {
        if (authUserCache.size > 500) {
          authUserCache.clear();
        }
        authUserCache.set(tokenHash, { user: data.user, expiresAt: Date.now() + ttl });
      }
      return { user: data.user, error: null };
    }
    return { user: null, error };
  })();

  authUserInFlight.set(tokenHash, promise);
  try {
    return await promise;
  } finally {
    authUserInFlight.delete(tokenHash);
  }
}

export async function authorizeRequest(
  request: Request,
  options: AuthorizeRequestOptions = {}
): Promise<AuthorizeResult> {
  // ---------------------------------------------------------------------------
  // STAGE 1: Authentication (Bearer JWT)
  // ---------------------------------------------------------------------------
  const authHeader = request.headers.get('Authorization');
  const token = authHeader?.replace(/^Bearer\s+/i, '').trim() || '';

  if (!token) {
    return {
      authorized: false,
      error: 'Unauthorized: missing access token.',
      status: 401,
    };
  }

  const client = getAuthenticatedClient(token);
  const isReadMethod = request.method === 'GET' || request.method === 'HEAD';
  const { user, error: userError } = await getVerifiedAuthUser(client, token, !isReadMethod);

  if (userError || !user) {
    return {
      authorized: false,
      error: 'Unauthorized: invalid or expired session. Please log in again.',
      status: 401,
    };
  }

  // ---------------------------------------------------------------------------
  // STAGE 2: Membership Resolution & Suspended Account Check
  // ---------------------------------------------------------------------------
  const { data: memberships, error: memError } = await client
    .from('memberships')
    .select(
      'id, user_id, organization_id, status, is_primary_owner, org_authority, permission_mode, custom_permissions, default_clinic_id, joined_at, created_at'
    )
    .eq('user_id', user.id)
    .order('created_at', { ascending: true });

  if (memError || !memberships || memberships.length === 0) {
    return {
      authorized: false,
      error: 'No active clinic organization found for this user.',
      status: 403,
    };
  }

  // If caller passed an explicit targetOrganizationId, verify they have a membership in that organization
  let membership: AuthorizedMembership | undefined;
  if (options.targetOrganizationId) {
    const cleanTargetOrgId = options.targetOrganizationId.trim();
    membership = memberships.find(
      (m) => m.organization_id === cleanTargetOrgId
    ) as AuthorizedMembership | undefined;

    if (!membership) {
      return {
        authorized: false,
        error:
          'Cross-tenant security violation: You do not belong to the target clinic organization.',
        status: 403,
      };
    }
  } else {
    // Prefer active membership; if none active, pick the first to surface suspended status accurately
    membership = (memberships.find((m) => m.status === 'active') ||
      memberships[0]) as AuthorizedMembership;
  }

  if (membership.status === 'suspended' || membership.status === 'disabled') {
    return {
      authorized: false,
      error:
        'Your staff access account has been suspended by the clinic owner. Please contact your clinic administrator.',
      isSuspended: true,
      status: 403,
    };
  }

  if (membership.status !== 'active') {
    return {
      authorized: false,
      error: 'No active clinic membership found for this user.',
      status: 403,
    };
  }

  const organizationId = membership.organization_id;

  // ---------------------------------------------------------------------------
  // STAGE 3: Fetch Role, Profile, Organization, Settings, Subscription, Clinics & Scopes in Parallel
  // ---------------------------------------------------------------------------
  const [memRoleRes, profileRes, orgRes, orgSettingsRes, subRes, clinicsRes, scopesRes] = await Promise.all([
    client
      .from('membership_roles')
      .select('role_id, role:roles(id, name, description, icon, is_custom, can_prescribe, organization_id)')
      .eq('membership_id', membership.id),
    client
      .from('profiles')
      .select('id, full_name, email, mobile, doctor_reg_no')
      .eq('id', user.id)
      .maybeSingle(),
    client
      .from('organizations')
      .select('id, name, slug, timezone')
      .eq('id', organizationId)
      .maybeSingle(),
    client
      .from('organization_settings')
      .select('specialty_template, brand_json, workflow_json, modules_json')
      .eq('organization_id', organizationId)
      .maybeSingle(),
    client
      .from('subscriptions')
      .select(
        'id, organization_id, plan_code, status, trial_ends_at, current_period_end, plan:plans(code, name, description, modules, features, limits, entitlements_json)'
      )
      .eq('organization_id', organizationId)
      .maybeSingle(),
    client
      .from('clinics')
      .select('id, organization_id, name, code, is_active, address, city, phone, email, gstin, upi_vpa, created_at')
      .eq('organization_id', organizationId)
      .order('created_at', { ascending: true }),
    client
      .from('membership_clinic_scopes')
      .select('clinic_id')
      .eq('membership_id', membership.id),
  ]);

  const memRoleRows = Array.isArray(memRoleRes.data) ? memRoleRes.data : [];
  const allRoleObjs: AuthorizedRoleInfo[] = memRoleRows
    .map((row: any) => {
      const r = row?.role;
      return Array.isArray(r) ? r[0] || null : r || null;
    })
    .filter((r): r is AuthorizedRoleInfo => Boolean(r));

  // Prefer operational or prescribing role if user has multiple roles, or fall back to first role
  const roleObj: AuthorizedRoleInfo | null =
    allRoleObjs.find((r) => Boolean(r.can_prescribe)) ||
    allRoleObjs.find((r) => String(r.name || '').toLowerCase() !== 'owner') ||
    allRoleObjs[0] ||
    null;
  const primaryRoleId = roleObj?.id || (memRoleRows[0]?.role_id ? String(memRoleRows[0].role_id) : null);

  const roleName = (roleObj?.name || 'Owner').toLowerCase();
  const isPrimaryOwner = Boolean(
    membership.is_primary_owner === true ||
      membership.org_authority === 'primary_owner' ||
      roleName === 'owner'
  );
  const isAdministrator = Boolean(
    !isPrimaryOwner && membership.org_authority === 'administrator'
  );
  const isOwner = isPrimaryOwner || isAdministrator;
  const orgAuthority: 'primary_owner' | 'administrator' | 'none' = isPrimaryOwner
    ? 'primary_owner'
    : isAdministrator
    ? 'administrator'
    : 'none';

  const profile = (profileRes.data as AuthorizedUserProfile | null) || null;
  const org = orgRes.data;
  const orgSettings = orgSettingsRes.data;

  const brandJson = (orgSettings?.brand_json as Record<string, unknown>) || {};
  const workflowJson = (orgSettings?.workflow_json as Record<string, unknown>) || {};
  const modulesJson = (orgSettings?.modules_json as Record<string, unknown>) || {};

  const logoUrl =
    (typeof brandJson.logo_url === 'string' ? brandJson.logo_url : null) ||
    (typeof user.user_metadata?.logo_url === 'string' ? user.user_metadata.logo_url : null) ||
    null;

  const roleOverrides =
    (workflowJson.role_overrides as Record<string, string[]> | undefined) || null;

  // Resolve organization subscription & commercial plan from parallel Stage 3 query
  let subscriptionRow: RawSubscriptionRecord | null = null;
  let planRow: RawPlanRecord | null = null;
  if (!subRes.error && subRes.data) {
    subscriptionRow = subRes.data as unknown as RawSubscriptionRecord;
    const rawPlan = (subRes.data as any).plan;
    planRow = Array.isArray(rawPlan) ? rawPlan[0] || null : rawPlan || null;
  }

  const orgClinics = (Array.isArray(clinicsRes.data) ? clinicsRes.data : []) as AuthorizedClinicSummary[];
  const scopedClinicIds = (Array.isArray(scopesRes.data) ? scopesRes.data : [])
    .map((r: any) => String(r.clinic_id || ''))
    .filter(Boolean);
  const timezone =
    typeof (orgRes.data as any)?.timezone === 'string' && (orgRes.data as any).timezone.trim()
      ? (orgRes.data as any).timezone.trim()
      : 'Asia/Kolkata';

  // Resolve orthogonal Commercial Entitlements, Clinic Configuration, and Effective Modules
  const entitlements = resolveOrgEntitlements({
    subscription: subscriptionRow,
    planRow,
    configuredModulesRaw: modulesJson,
  });

  const entitledModules: ConfiguredModulesMap = entitlements.entitledModules;
  const configuredModules: ConfiguredModulesMap = entitlements.configuredModules;
  const effectiveModules: ConfiguredModulesMap = entitlements.effectiveModules;

  // ---------------------------------------------------------------------------
  // STAGE 4: Resolve Effective User Permissions + Universal NMC Invariant
  // ---------------------------------------------------------------------------
  let userPermissions: PermissionCode[] = [];

  if (isPrimaryOwner) {
    userPermissions = [...ALL_PERMISSIONS];
  } else if (
    membership.permission_mode === 'custom' &&
    Array.isArray(membership.custom_permissions)
  ) {
    const customResolved = resolveEffectivePermissions(
      roleName,
      'custom',
      membership.custom_permissions,
      roleOverrides
    ).filter((p) => p !== 'org.manage');

    if (isAdministrator) {
      const adminBase = ALL_PERMISSIONS.filter(
        (p) => p !== 'patient.import' && p !== 'patient.export'
      );
      const explicitImportExport = customResolved.filter(
        (p) => p === 'patient.import' || p === 'patient.export'
      );
      userPermissions = Array.from(new Set([...adminBase, ...explicitImportExport]));
    } else {
      userPermissions = customResolved;
    }
  } else if (primaryRoleId) {
    const roleId = String(primaryRoleId);
    const [{ data: orgRolePerms }, { data: defRolePerms }] = await Promise.all([
      client
        .from('organization_role_permissions')
        .select('permission:permissions(code)')
        .eq('organization_id', organizationId)
        .eq('role_id', roleId),
      client
        .from('role_permissions')
        .select('permission:permissions(code)')
        .eq('role_id', roleId),
    ]);

    const orgRolePermCodes = (orgRolePerms || [])
      .map((row: { permission?: { code?: string } | Array<{ code?: string }> | null }) =>
        Array.isArray(row.permission) ? row.permission[0]?.code : row.permission?.code
      )
      .filter((c): c is string => Boolean(c));

    const defaultRolePermCodes = (defRolePerms || [])
      .map((row: { permission?: { code?: string } | Array<{ code?: string }> | null }) =>
        Array.isArray(row.permission) ? row.permission[0]?.code : row.permission?.code
      )
      .filter((c): c is string => Boolean(c));

    const roleResolved = resolveRoleEffectivePermissions({
      roleId,
      roleName: roleObj?.name || roleName,
      isCustom: Boolean(roleObj?.is_custom),
      canPrescribe: Boolean(roleObj?.can_prescribe),
      orgRolePermCodes,
      defaultRolePermCodes,
      roleOverrides,
    });

    if (isAdministrator) {
      const adminBase = ALL_PERMISSIONS.filter(
        (p) => p !== 'patient.import' && p !== 'patient.export'
      );
      const explicitImportExport = roleResolved.filter(
        (p) => p === 'patient.import' || p === 'patient.export'
      );
      userPermissions = Array.from(new Set([...adminBase, ...explicitImportExport]));
    } else {
      userPermissions = roleResolved;
    }
  } else {
    const fallbackResolved = resolveEffectivePermissions(
      roleName,
      (membership.permission_mode as 'template' | 'custom') || 'template',
      membership.custom_permissions,
      roleOverrides
    ).filter((p) => p !== 'org.manage');

    if (isAdministrator) {
      const adminBase = ALL_PERMISSIONS.filter(
        (p) => p !== 'patient.import' && p !== 'patient.export'
      );
      const explicitImportExport = fallbackResolved.filter(
        (p) => p === 'patient.import' || p === 'patient.export'
      );
      userPermissions = Array.from(new Set([...adminBase, ...explicitImportExport]));
    } else {
      userPermissions = fallbackResolved;
    }
  }

  // UNIVERSAL NMC CLINICAL PRESCRIBING INVARIANT:
  // Applies to ALL users, INCLUDING Primary Owner and Co-Owner!
  // A user can hold `visits.sign` ONLY if at least one assigned role has `can_prescribe = true`
  // AND they have a non-empty NMC Doctor Registration Number (`profile.doctor_reg_no`).
  const roleAllowsPrescribing =
    allRoleObjs.length > 0
      ? allRoleObjs.some((r) => Boolean(r.can_prescribe))
      : false;
  const hasValidDoctorRegNo = Boolean(profile?.doctor_reg_no?.trim());
  const canPrescribe = roleAllowsPrescribing && hasValidDoctorRegNo;

  if (!canPrescribe) {
    userPermissions = userPermissions.filter((p) => p !== 'visits.sign');
  }

  // ---------------------------------------------------------------------------
  // STAGE 5: Evaluate Commercial Feature & Effective Module Gates
  //          (Commercial Entitlement -> Clinic Configuration -> Effective Module)
  // ---------------------------------------------------------------------------
  if (options.requiredFeature) {
    const featKey = options.requiredFeature;
    if (!entitlements.effectiveFeatures[featKey]) {
      return {
        authorized: false,
        error: `The "${featKey}" capability is not included in your current clinic plan (${entitlements.planName}).`,
        status: 403,
        code: 'FEATURE_NOT_ENTITLED',
      };
    }
  }

  if (options.requiredModule) {
    const modKey = options.requiredModule;
    if (!entitledModules[modKey]) {
      return {
        authorized: false,
        error: `The "${modKey}" module is not included in your current clinic plan (${entitlements.planName}).`,
        status: 403,
        code: 'MODULE_NOT_ENTITLED',
      };
    }
    if (!configuredModules[modKey]) {
      return {
        authorized: false,
        error: `The "${modKey}" module is currently disabled in Clinic Settings.`,
        status: 403,
        code: 'MODULE_DISABLED',
      };
    }
    if (!effectiveModules[modKey]) {
      return {
        authorized: false,
        error: `The "${modKey}" module is currently inactive for this clinic.`,
        status: 403,
        code: 'MODULE_DISABLED',
      };
    }
  }

  // ---------------------------------------------------------------------------
  // STAGE 6: Evaluate Authority & RBAC Permission Gates
  // ---------------------------------------------------------------------------
  if (options.requirePrimaryOwner && !isPrimaryOwner) {
    return {
      authorized: false,
      error: 'Access denied: Only the Primary Clinic Owner can perform this action.',
      status: 403,
    };
  }

  if (options.requireAdminOrOwner && !isOwner) {
    return {
      authorized: false,
      error:
        'Access denied: Only Clinic Owners and Administrators can perform this action.',
      status: 403,
    };
  }

  if (options.requiredPermission) {
    const requiredList = Array.isArray(options.requiredPermission)
      ? options.requiredPermission
      : [options.requiredPermission];

    // Special check if visits.sign is explicitly required
    if (requiredList.includes('visits.sign') && !canPrescribe) {
      return {
        authorized: false,
        error:
          'Clinical Compliance Restriction: Signing digital prescriptions (visits.sign) requires a clinical prescriber role and a verified NMC Doctor Registration Number.',
        status: 403,
        code: 'NMC_REG_NO_REQUIRED',
      };
    }

    const hasPerm = (perm: PermissionCode): boolean => {
      if (perm === 'visits.sign') {
        return canPrescribe && userPermissions.includes('visits.sign');
      }
      if (perm === 'patient.import' || perm === 'patient.export') {
        if (isPrimaryOwner) return true;
        return userPermissions.includes(perm);
      }
      if (isOwner) return true;
      return userPermissions.includes(perm);
    };

    const permitted = options.requireAllPermissions
      ? requiredList.every(hasPerm)
      : requiredList.some(hasPerm);

    if (!permitted) {
      return {
        authorized: false,
        error: `Access denied: Missing required permission (${requiredList.join(' or ')}).`,
        status: 403,
      };
    }
  }

  // ---------------------------------------------------------------------------
  // STAGE 7: Evaluate Optional Branch Scope Gate (`targetClinicId`) using Stage 3 data
  // ---------------------------------------------------------------------------
  if (options.targetClinicId) {
    const cleanClinicId = options.targetClinicId.trim();
    const clinicRow = orgClinics.find((c) => c.id === cleanClinicId);

    if (!clinicRow) {
      return {
        authorized: false,
        error:
          'Cross-tenant security violation: Target branch does not belong to your clinic organization.',
        status: 403,
      };
    }

    const isWriteMethod = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(
      request.method.toUpperCase()
    );
    if (isWriteMethod && !clinicRow.is_active) {
      return {
        authorized: false,
        error: 'Cannot perform operational writes on an inactive clinic branch.',
        status: 403,
      };
    }

    if (!isOwner && !scopedClinicIds.includes(cleanClinicId)) {
      return {
        authorized: false,
        error: 'Access denied: You are not assigned to this clinic branch scope.',
        status: 403,
      };
    }
  }

  return {
    authorized: true,
    client,
    user,
    profile,
    membership,
    organizationId,
    organizationName: org?.name || 'My Clinic',
    timezone,
    specialty: String(orgSettings?.specialty_template || 'general_opd'),
    logoUrl,
    workflowJson,
    clinics: orgClinics,
    scopedClinicIds,
    isOwner,
    isPrimaryOwner,
    isAdministrator,
    orgAuthority,
    userRole: roleName,
    roleObj,
    canPrescribe,
    userPermissions,
    entitledModules,
    configuredModules,
    effectiveModules,
    entitlements,
    roleOverrides,
  };
}

/**
 * Pure, deterministic 5-layer authorization evaluator for testing and runtime checks:
 *   Commercial Entitlement -> Clinic Configuration -> Effective Module -> RBAC Permission -> Branch Scope -> ALLOW / DENY
 */
export function evaluateOrthogonalAccess(params: {
  entitlements: ResolvedOrgEntitlements;
  userPermissions: PermissionCode[];
  isOwner?: boolean;
  isPrimaryOwner?: boolean;
  canPrescribe?: boolean;
  assignedBranchIds?: string[];
  allowedClinicIds?: string[];
  requiredModule?: ClinicModuleKey;
  requiredFeature?: FeatureKey;
  requiredPermission?: PermissionCode | PermissionCode[];
  requireAllPermissions?: boolean;
  targetClinicId?: string | null;
  targetClinicBelongsToOrg?: boolean;
  targetClinicIsActive?: boolean;
}): { allowed: boolean; code: string; status: number; error?: string } {
  const {
    entitlements,
    userPermissions,
    isOwner = false,
    isPrimaryOwner = false,
    canPrescribe = false,
    assignedBranchIds,
    allowedClinicIds,
    requiredModule,
    requiredFeature,
    requiredPermission,
    requireAllPermissions = false,
    targetClinicId,
    targetClinicBelongsToOrg = true,
    targetClinicIsActive = true,
  } = params;

  const branchScopes = assignedBranchIds || allowedClinicIds || [];

  // 1. Commercial Feature Check
  if (requiredFeature && !entitlements.effectiveFeatures[requiredFeature]) {
    return {
      allowed: false,
      code: 'FEATURE_NOT_ENTITLED',
      status: 403,
      error: `Feature "${requiredFeature}" is not included in plan "${entitlements.planCode}".`,
    };
  }

  // 2. Commercial Module Entitlement -> Clinic Configuration -> Effective Module Check
  if (requiredModule) {
    if (!entitlements.entitledModules[requiredModule]) {
      return {
        allowed: false,
        code: 'MODULE_NOT_ENTITLED',
        status: 403,
        error: `Module "${requiredModule}" is not included in plan "${entitlements.planCode}".`,
      };
    }
    if (!entitlements.configuredModules[requiredModule]) {
      return {
        allowed: false,
        code: 'MODULE_DISABLED',
        status: 403,
        error: `Module "${requiredModule}" is disabled in clinic configuration.`,
      };
    }
    if (!entitlements.effectiveModules[requiredModule]) {
      return {
        allowed: false,
        code: 'MODULE_DISABLED',
        status: 403,
        error: `Module "${requiredModule}" is not active.`,
      };
    }
  }

  // 3. RBAC Permission + Universal NMC Invariant Check
  // Subscription / Module entitlement NEVER grants RBAC permissions automatically.
  if (requiredPermission) {
    const requiredList = Array.isArray(requiredPermission)
      ? requiredPermission
      : [requiredPermission];

    if (requiredList.includes('visits.sign') && !canPrescribe) {
      return {
        allowed: false,
        code: 'NMC_REG_NO_REQUIRED',
        status: 403,
        error: 'visits.sign requires prescriber status and NMC registration number.',
      };
    }

    const hasPerm = (perm: PermissionCode): boolean => {
      if (perm === 'visits.sign') {
        return canPrescribe && userPermissions.includes('visits.sign');
      }
      if (perm === 'patient.import' || perm === 'patient.export') {
        if (isPrimaryOwner) return true;
        return userPermissions.includes(perm);
      }
      if (isOwner) return true;
      return userPermissions.includes(perm);
    };

    const permitted = requireAllPermissions
      ? requiredList.every(hasPerm)
      : requiredList.some(hasPerm);

    if (!permitted) {
      return {
        allowed: false,
        code: 'RBAC_FORBIDDEN',
        status: 403,
        error: `Missing required RBAC permission: ${requiredList.join(', ')}.`,
      };
    }
  }

  // 4. Branch Scope Check
  if (targetClinicId) {
    if (!targetClinicBelongsToOrg) {
      return {
        allowed: false,
        code: 'CROSS_TENANT_BRANCH',
        status: 403,
        error: 'Target branch does not belong to your clinic organization.',
      };
    }
    if (!targetClinicIsActive) {
      return {
        allowed: false,
        code: 'BRANCH_INACTIVE',
        status: 403,
        error: 'Target branch is inactive.',
      };
    }
    if (!isOwner && !branchScopes.includes(targetClinicId)) {
      return {
        allowed: false,
        code: 'OUT_OF_BRANCH_SCOPE',
        status: 403,
        error: `User is not assigned to branch "${targetClinicId}".`,
      };
    }
  }

  return { allowed: true, code: 'ALLOWED', status: 200 };
}

