/**
 * Healthiva — Canonical Commercial Entitlement Catalog & Resolver (Phase 3 & Phase 4)
 *
 * Architectural Invariant:
 * Commercial Entitlements are 100% orthogonal to Clinic Configuration, RBAC Permissions, and Branch Scope:
 *
 *   Commercial Entitlement (Plan)
 *           ↓
 *   Clinic Configuration (organization_settings.modules_json)
 *           ↓
 *   Effective Module / Feature (entitled && configured)
 *           ↓
 *   RBAC Permission (Role / User Capabilities + NMC Invariant)
 *           ↓
 *   Branch Scope (membership_clinic_scopes)
 *           ↓
 *   ALLOW / DENY
 *
 * Subscription plans NEVER grant RBAC permissions directly, and RBAC roles NEVER unlock unentitled modules.
 */

export type PlanCode = 'trial_pro' | 'starter' | 'growth' | 'multi_branch';

export type SubscriptionStatus =
  | 'trialing'
  | 'active'
  | 'past_due'
  | 'expired'
  | 'cancelled';

export type ModuleKey =
  | 'reception'
  | 'pharmacy'
  | 'billing'
  | 'whatsapp_reminders';

export type FeatureKey =
  | 'rbac.custom_roles'
  | 'reports.analytics'
  | 'multi_branch.management';

export type LimitKey =
  | 'max_branches'
  | 'max_staff'
  | 'max_custom_roles'
  | 'whatsapp_monthly_quota';

export const ALL_PLAN_CODES: readonly PlanCode[] = [
  'trial_pro',
  'starter',
  'growth',
  'multi_branch',
] as const;

export const ALL_SUBSCRIPTION_STATUSES: readonly SubscriptionStatus[] = [
  'trialing',
  'active',
  'past_due',
  'expired',
  'cancelled',
] as const;

export const ALL_MODULE_KEYS: readonly ModuleKey[] = [
  'reception',
  'pharmacy',
  'billing',
  'whatsapp_reminders',
] as const;

export const ALL_FEATURE_KEYS: readonly FeatureKey[] = [
  'rbac.custom_roles',
  'reports.analytics',
  'multi_branch.management',
] as const;

export const ALL_LIMIT_KEYS: readonly LimitKey[] = [
  'max_branches',
  'max_staff',
  'max_custom_roles',
  'whatsapp_monthly_quota',
] as const;

export type ModulesMap = Record<ModuleKey, boolean>;
export type FeaturesMap = Record<FeatureKey, boolean>;
export type LimitsMap = Record<LimitKey, number>;

export interface PlanDefinition {
  code: PlanCode;
  name: string;
  description: string;
  modules: ModulesMap;
  features: FeaturesMap;
  limits: LimitsMap;
}

/**
 * Default Clinic Configuration when `organization_settings.modules_json` has not been customized yet.
 */
export const DEFAULT_CONFIGURED_MODULES: ModulesMap = {
  reception: true,
  billing: true,
  whatsapp_reminders: true,
  pharmacy: false,
};

/**
 * Canonical Plan Catalog
 * Single source of truth for commercial plan entitlements across the application.
 * Note: Pricing and payment gateway identifiers are intentionally excluded until Phase 6.
 */
export const CANONICAL_PLANS: Record<PlanCode, PlanDefinition> = {
  trial_pro: {
    code: 'trial_pro',
    name: '30-Day Full Clinic Trial (Pro)',
    description: 'Full-featured 30-day trial with all clinic modules and multi-branch support.',
    modules: {
      reception: true,
      billing: true,
      pharmacy: true,
      whatsapp_reminders: true,
    },
    features: {
      'rbac.custom_roles': true,
      'reports.analytics': true,
      'multi_branch.management': true,
    },
    limits: {
      max_branches: 5,
      max_staff: 25,
      max_custom_roles: 10,
      whatsapp_monthly_quota: 500,
    },
  },
  starter: {
    code: 'starter',
    name: 'Starter Clinic Plan',
    description: 'Essential OPD, reception queue, and billing for single-branch clinics.',
    modules: {
      reception: true,
      billing: true,
      pharmacy: false,
      whatsapp_reminders: false,
    },
    features: {
      'rbac.custom_roles': false,
      'reports.analytics': false,
      'multi_branch.management': false,
    },
    limits: {
      max_branches: 1,
      max_staff: 5,
      max_custom_roles: 0,
      whatsapp_monthly_quota: 0,
    },
  },
  growth: {
    code: 'growth',
    name: 'Growth Polyclinic Plan',
    description: 'Complete clinic suite including in-house pharmacy, custom roles, and WhatsApp reminders.',
    modules: {
      reception: true,
      billing: true,
      pharmacy: true,
      whatsapp_reminders: true,
    },
    features: {
      'rbac.custom_roles': true,
      'reports.analytics': true,
      'multi_branch.management': false,
    },
    limits: {
      max_branches: 2,
      max_staff: 15,
      max_custom_roles: 5,
      whatsapp_monthly_quota: 1000,
    },
  },
  multi_branch: {
    code: 'multi_branch',
    name: 'Multi-Branch Enterprise Plan',
    description: 'Multi-location clinic chain management with full modules and expanded capacity.',
    modules: {
      reception: true,
      billing: true,
      pharmacy: true,
      whatsapp_reminders: true,
    },
    features: {
      'rbac.custom_roles': true,
      'reports.analytics': true,
      'multi_branch.management': true,
    },
    limits: {
      max_branches: 10,
      max_staff: 100,
      max_custom_roles: 25,
      whatsapp_monthly_quota: 5000,
    },
  },
};

export interface RawSubscriptionRecord {
  id?: string;
  organization_id?: string;
  plan_code?: string | null;
  status?: string | null;
  trial_ends_at?: string | null;
  current_period_end?: string | null;
}

export interface RawPlanRecord {
  code?: string | null;
  name?: string | null;
  description?: string | null;
  modules?: Record<string, unknown> | null;
  features?: Record<string, unknown> | null;
  limits?: Record<string, unknown> | null;
  entitlements_json?: {
    modules?: Record<string, unknown> | null;
    features?: Record<string, unknown> | null;
    limits?: Record<string, unknown> | null;
  } | null;
}

export interface ResolvedOrgEntitlements {
  planCode: PlanCode;
  planName: string;
  subscriptionStatus: SubscriptionStatus;
  trialEndsAt: string | null;
  currentPeriodEnd: string | null;
  /**
   * True only when subscription status is 'expired' or 'cancelled'.
   * During Phase 3/4, 'trialing' and 'active' (and 'past_due') allow normal clinic writes.
   */
  isWriteLocked: boolean;
  /**
   * A. What the commercial plan allows.
   */
  entitledModules: ModulesMap;
  /**
   * B. What the Clinic Owner enabled in `organization_settings.modules_json`.
   */
  configuredModules: ModulesMap;
  /**
   * C. Runtime intersection: `entitledModules[m] && configuredModules[m]`.
   * If `isWriteLocked` is true on an expired subscription, operational modules remain readable
   * for clinical continuity while write operations are gated by `isWriteLocked`.
   */
  effectiveModules: ModulesMap;
  /**
   * Commercial features allowed by the plan.
   */
  entitledFeatures: FeaturesMap;
  /**
   * Effective features active for the organization.
   */
  effectiveFeatures: FeaturesMap;
  /**
   * Quantitative resource quotas defined by the plan.
   */
  limits: LimitsMap;
}

export function isValidPlanCode(code: unknown): code is PlanCode {
  return typeof code === 'string' && (ALL_PLAN_CODES as readonly string[]).includes(code);
}

export function isValidSubscriptionStatus(status: unknown): status is SubscriptionStatus {
  return (
    typeof status === 'string' &&
    (ALL_SUBSCRIPTION_STATUSES as readonly string[]).includes(status)
  );
}

/**
 * Normalizes raw `organization_settings.modules_json` into a strict `ModulesMap`.
 */
export function normalizeConfiguredModules(
  rawModules?: Record<string, unknown> | null
): ModulesMap {
  if (!rawModules || typeof rawModules !== 'object') {
    return { ...DEFAULT_CONFIGURED_MODULES };
  }
  return {
    reception: rawModules.reception !== false,
    billing: rawModules.billing !== false,
    whatsapp_reminders:
      rawModules.whatsapp_reminders !== undefined
        ? rawModules.whatsapp_reminders !== false
        : rawModules.whatsappReminders !== undefined
        ? rawModules.whatsappReminders !== false
        : true,
    pharmacy: Boolean(rawModules.pharmacy),
  };
}

/**
 * Pure, deterministic resolver that computes an organization's commercial entitlements,
 * configured modules, and effective modules (`entitled && configured`).
 *
 * Defaults seamlessly to `trial_pro` (`status = 'trialing'`) if an organization does not
 * yet have a subscription row or if the database migration has not been applied yet.
 */
export function resolveOrgEntitlements(params: {
  subscription?: RawSubscriptionRecord | null;
  planRow?: RawPlanRecord | null;
  configuredModulesRaw?: Record<string, unknown> | null;
} = {}): ResolvedOrgEntitlements {
  const { subscription, planRow, configuredModulesRaw } = params;

  // 1. Resolve canonical PlanCode (defaulting to 'trial_pro' for backward compatibility)
  const rawPlanCode = subscription?.plan_code || planRow?.code || 'trial_pro';
  const planCode: PlanCode = isValidPlanCode(rawPlanCode) ? rawPlanCode : 'trial_pro';
  const canonicalPlan = CANONICAL_PLANS[planCode];

  // 2. Resolve SubscriptionStatus (defaulting to 'trialing')
  const rawStatus = subscription?.status || 'trialing';
  const subscriptionStatus: SubscriptionStatus = isValidSubscriptionStatus(rawStatus)
    ? rawStatus
    : 'trialing';

  // 3. Determine write-lock state (trialing and active are unlocked)
  const isWriteLocked =
    subscriptionStatus === 'expired' || subscriptionStatus === 'cancelled';

  // 4. Resolve Entitled Modules from DB planRow (if present) merged over canonical catalog
  const dbModules =
    planRow?.modules || planRow?.entitlements_json?.modules || null;

  const entitledModules: ModulesMap = {
    reception:
      typeof dbModules?.reception === 'boolean'
        ? dbModules.reception
        : canonicalPlan.modules.reception,
    billing:
      typeof dbModules?.billing === 'boolean'
        ? dbModules.billing
        : canonicalPlan.modules.billing,
    pharmacy:
      typeof dbModules?.pharmacy === 'boolean'
        ? dbModules.pharmacy
        : canonicalPlan.modules.pharmacy,
    whatsapp_reminders:
      typeof dbModules?.whatsapp_reminders === 'boolean'
        ? dbModules.whatsapp_reminders
        : canonicalPlan.modules.whatsapp_reminders,
  };

  // 5. Resolve Configured Modules from `organization_settings.modules_json`
  const configuredModules = normalizeConfiguredModules(configuredModulesRaw);

  // 6. Compute Effective Modules = Entitled && Configured
  const effectiveModules: ModulesMap = {
    reception: Boolean(entitledModules.reception && configuredModules.reception),
    billing: Boolean(entitledModules.billing && configuredModules.billing),
    pharmacy: Boolean(entitledModules.pharmacy && configuredModules.pharmacy),
    whatsapp_reminders: Boolean(
      entitledModules.whatsapp_reminders && configuredModules.whatsapp_reminders
    ),
  };

  // 7. Resolve Entitled & Effective Features
  const dbFeatures =
    planRow?.features || planRow?.entitlements_json?.features || null;

  const entitledFeatures: FeaturesMap = {
    'rbac.custom_roles':
      typeof dbFeatures?.['rbac.custom_roles'] === 'boolean'
        ? dbFeatures['rbac.custom_roles']
        : canonicalPlan.features['rbac.custom_roles'],
    'reports.analytics':
      typeof dbFeatures?.['reports.analytics'] === 'boolean'
        ? dbFeatures['reports.analytics']
        : canonicalPlan.features['reports.analytics'],
    'multi_branch.management':
      typeof dbFeatures?.['multi_branch.management'] === 'boolean'
        ? dbFeatures['multi_branch.management']
        : canonicalPlan.features['multi_branch.management'],
  };

  const effectiveFeatures: FeaturesMap = {
    ...entitledFeatures,
  };

  // 8. Resolve Limits
  const dbLimits =
    planRow?.limits || planRow?.entitlements_json?.limits || null;

  const limits: LimitsMap = {
    max_branches:
      typeof dbLimits?.max_branches === 'number'
        ? dbLimits.max_branches
        : canonicalPlan.limits.max_branches,
    max_staff:
      typeof dbLimits?.max_staff === 'number'
        ? dbLimits.max_staff
        : canonicalPlan.limits.max_staff,
    max_custom_roles:
      typeof dbLimits?.max_custom_roles === 'number'
        ? dbLimits.max_custom_roles
        : canonicalPlan.limits.max_custom_roles,
    whatsapp_monthly_quota:
      typeof dbLimits?.whatsapp_monthly_quota === 'number'
        ? dbLimits.whatsapp_monthly_quota
        : canonicalPlan.limits.whatsapp_monthly_quota,
  };

  return {
    planCode,
    planName: planRow?.name || canonicalPlan.name,
    subscriptionStatus,
    trialEndsAt: subscription?.trial_ends_at || null,
    currentPeriodEnd: subscription?.current_period_end || null,
    isWriteLocked,
    entitledModules,
    configuredModules,
    effectiveModules,
    entitledFeatures,
    effectiveFeatures,

    limits,
  };
}

/**
 * Phase 5 Custom Field Entitlement Check Helper
 * Evaluates whether an organization can create or update a custom field on a specific entity type.
 */
export function verifyCustomFieldEntitlement(params: {
  entitlements: ResolvedOrgEntitlements;
  entityType: string;
  currentFieldCount: number;
}): { allowed: boolean; reason?: string } {
  const { entitlements, entityType, currentFieldCount } = params;

  if (entitlements.isWriteLocked) {
    return {
      allowed: false,
      reason: 'Your subscription is expired or write-locked. Please renew your plan to manage custom fields.',
    };
  }

  const planCode = entitlements.planCode;
  const defaultLimitMap: Record<PlanCode, number> = {
    starter: 3,
    growth: 15,
    multi_branch: 50,
    trial_pro: 50,
  };

  const maxAllowed =
    (entitlements.limits as any)?.max_custom_fields_per_entity ?? defaultLimitMap[planCode] ?? 15;

  if (currentFieldCount >= maxAllowed) {
    return {
      allowed: false,
      reason: `Reached maximum limit of ${maxAllowed} custom fields for '${entityType}' under your current plan (${entitlements.planName}).`,
    };
  }

  return { allowed: true };
}

