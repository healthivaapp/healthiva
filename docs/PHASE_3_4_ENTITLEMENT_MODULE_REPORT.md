# Healthiva — Phase 3 (Subscription-Ready Entitlement Foundation) & Phase 4 (Module Enforcement) A-to-Z Implementation Report

---

## Executive Summary

Phase 3 (**Subscription-Ready Entitlement Foundation**) and Phase 4 (**Module Enforcement**) have been implemented and verified across the Healthiva codebase.

The architecture now enforces the **5-Layer Orthogonal SaaS Access Model**:

```text
Commercial Entitlement (Plan: public.plans + public.subscriptions)
        ↓
Clinic Configuration (organization_settings.modules_json)
        ↓
Effective Module / Feature (entitledModules[m] && configuredModules[m])
        ↓
RBAC Permission (Role / User Capabilities + Universal NMC visits.sign Invariant)
        ↓
Branch Scope (membership_clinic_scopes)
        ↓
ALLOW / DENY
```

### Strict Scope Compliance
- **No** Razorpay or Stripe SDKs, payment checkout, webhooks, billing invoices, or upgrade/downgrade payment flows were added (reserved for Phase 6).
- **No** Phase 5 clinical tables/workflows were started.
- **100% Backward Compatibility**: Existing clinics automatically receive a `trial_pro` (`status = 'trialing'`) subscription row via migration backfill and also fall back gracefully in application code if the SQL migration has not yet been executed.

---

## 1. Files Created

| # | File Path | Purpose |
| :--- | :--- | :--- |
| 1 | [`apps/web/lib/entitlements.ts`](file:///c:/Users/Admin/Documents/healthiva/apps/web/lib/entitlements.ts) | Canonical Commercial Entitlement Catalog (`PlanCode`, `SubscriptionStatus`, `ModuleKey`, `FeatureKey`, `LimitKey`, `CANONICAL_PLANS`) and pure deterministic resolver `resolveOrgEntitlements()`. |
| 2 | [`supabase/migrations/12_phase3_subscription_and_entitlement_foundation.sql`](file:///c:/Users/Admin/Documents/healthiva/supabase/migrations/12_phase3_subscription_and_entitlement_foundation.sql) | Idempotent PostgreSQL migration creating `public.plans` and `public.subscriptions`, seeding the 4 canonical plans (`trial_pro`, `starter`, `growth`, `multi_branch`), backfilling existing organizations with `trial_pro`, adding RLS policies, and installing trigger `trg_provision_org_trial_subscription` for new organizations. |
| 3 | [`apps/web/scripts/verify-phase3-4-entitlements-and-modules.ts`](file:///c:/Users/Admin/Documents/healthiva/apps/web/scripts/verify-phase3-4-entitlements-and-modules.ts) | Automated verification suite covering **TEST A** through **TEST H** (unit + live route handler + Supabase integration tests). |
| 4 | [`docs/PHASE_3_4_ENTITLEMENT_MODULE_REPORT.md`](file:///c:/Users/Admin/Documents/healthiva/docs/PHASE_3_4_ENTITLEMENT_MODULE_REPORT.md) | Complete A-to-Z architectural and implementation reference for Phase 3 & Phase 4. |

---

## 2. Files Modified

| # | File Path | Summary of Changes |
| :--- | :--- | :--- |
| 1 | [`apps/web/lib/server-auth.ts`](file:///c:/Users/Admin/Documents/healthiva/apps/web/lib/server-auth.ts) | Extended [`authorizeRequest()`](file:///c:/Users/Admin/Documents/healthiva/apps/web/lib/server-auth.ts#L458-L908) to load the organization's `subscriptions` + `plans` record, invoke [`resolveOrgEntitlements()`](file:///c:/Users/Admin/Documents/healthiva/apps/web/lib/entitlements.ts#L304-L422), enforce `requiredFeature` (`FEATURE_NOT_ENTITLED`) and `requiredModule` (`MODULE_NOT_ENTITLED` vs `MODULE_DISABLED`), return `entitledModules`, `configuredModules`, `effectiveModules`, and `entitlements`, and export pure 5-layer evaluator [`evaluateOrthogonalAccess()`](file:///c:/Users/Admin/Documents/healthiva/apps/web/lib/server-auth.ts#L914-L1038). |
| 2 | [`apps/web/app/api/branches/route.ts`](file:///c:/Users/Admin/Documents/healthiva/apps/web/app/api/branches/route.ts) | Updated [`GET /api/branches`](file:///c:/Users/Admin/Documents/healthiva/apps/web/app/api/branches/route.ts#L22-L100) to expose `entitledModules`, `configuredModules`, `effectiveModules`, `entitlements`, `subscriptionStatus`, `planCode`, `planName`, `features`, and `limits`. |
| 3 | [`apps/web/app/api/organization-settings/route.ts`](file:///c:/Users/Admin/Documents/healthiva/apps/web/app/api/organization-settings/route.ts) | Updated [`GET`](file:///c:/Users/Admin/Documents/healthiva/apps/web/app/api/organization-settings/route.ts#L9-L90) and [`POST`](file:///c:/Users/Admin/Documents/healthiva/apps/web/app/api/organization-settings/route.ts#L93-L225) to expose `entitledModules`, `configuredModules`, `effectiveModules`, and `entitlements`, and clamped unentitled modules to `false` on `POST` so unentitled modules cannot be activated via API bypass. |
| 4 | [`apps/web/app/api/roles/route.ts`](file:///c:/Users/Admin/Documents/healthiva/apps/web/app/api/roles/route.ts) | Updated [`POST /api/roles`](file:///c:/Users/Admin/Documents/healthiva/apps/web/app/api/roles/route.ts#L88-L102) (custom role creation) to pass `requiredFeature: 'rbac.custom_roles'` to `authorizeRequest()`. |
| 5 | [`apps/web/context/branch-context.tsx`](file:///c:/Users/Admin/Documents/healthiva/apps/web/context/branch-context.tsx) | Updated [`BranchProvider`](file:///c:/Users/Admin/Documents/healthiva/apps/web/context/branch-context.tsx#L90-L499) and [`useBranch()`](file:///c:/Users/Admin/Documents/healthiva/apps/web/context/branch-context.tsx#L501-L507) to expose `entitledModules`, `configuredModules`, `effectiveModules`, `activeModules` (alias for `effectiveModules`), `entitlements`, and `isModuleEnabled(moduleKey)`. |
| 6 | [`apps/web/components/portal-sidebar.tsx`](file:///c:/Users/Admin/Documents/healthiva/apps/web/components/portal-sidebar.tsx) | Updated [`PortalSidebar`](file:///c:/Users/Admin/Documents/healthiva/apps/web/components/portal-sidebar.tsx#L49-L178) so navigation items across `doctor`, `receptionist`, `pharmacy`, and `owner` portals require **both** `isModuleEnabled(moduleKey)` and `hasPermission(permission)`. |
| 7 | [`apps/web/components/portal-route-guard.tsx`](file:///c:/Users/Admin/Documents/healthiva/apps/web/components/portal-route-guard.tsx) | Updated [`PortalRouteGuard`](file:///c:/Users/Admin/Documents/healthiva/apps/web/components/portal-route-guard.tsx#L38-L157) to enforce `isModuleEnabled(moduleKey)` (`entitledModules && configuredModules`) AND RBAC permissions (`pharmacy.dispense` for `/pharmacy`, reception permissions for `/reception`, clinical permissions for `/doctor`), displaying distinct lock messages when locked by plan vs. disabled by clinic vs. missing RBAC permission. |
| 8 | [`apps/web/app/organization-settings/page.tsx`](file:///c:/Users/Admin/Documents/healthiva/apps/web/app/organization-settings/page.tsx) | Updated Tab 4 (`Active Clinic System Modules`) to display the active plan badge and distinguish 3 module states: `[✓ Enabled]`, `[Disabled by Clinic]`, and `[🔒 Not included in current plan]` (with toggle disabled when unentitled). |

---

## 3. Database Migration Details

Migration file: [`supabase/migrations/12_phase3_subscription_and_entitlement_foundation.sql`](file:///c:/Users/Admin/Documents/healthiva/supabase/migrations/12_phase3_subscription_and_entitlement_foundation.sql)

### What the Migration Does:
1. **Creates `public.plans`**:
   - Stores commercial plan definitions (`trial_pro`, `starter`, `growth`, `multi_branch`) with structured JSONB columns for `modules`, `features`, `limits`, and composite `entitlements_json`.
   - Seeds all 4 canonical plans idempotently via `ON CONFLICT (code) DO UPDATE`.
2. **Creates `public.subscriptions`**:
   - Stores one subscription record per organization (`UNIQUE (organization_id)`), referencing `public.organizations(id) ON DELETE CASCADE` and `public.plans(code) ON UPDATE CASCADE`.
   - Enforces valid lifecycle statuses via `CHECK (status IN ('trialing', 'active', 'past_due', 'expired', 'cancelled'))`.
3. **Row-Level Security (RLS)**:
   - Enables RLS on both `public.plans` and `public.subscriptions`.
   - `plans_select_authenticated`: All authenticated users can read active plan catalog rows.
   - `subscriptions_select_org_member`: Organization members can read only their own organization's subscription row (`organization_id IN (SELECT organization_id FROM public.memberships WHERE user_id = auth.uid())`).
4. **Backfill for Existing Organizations**:
   - Inserts a `trial_pro` (`status = 'trialing'`, `trial_ends_at = now() + interval '30 days'`) subscription row for every existing organization in `public.organizations` that does not yet have one.
5. **Automatic Provisioning Trigger for New Organizations**:
   - Creates `public.handle_new_organization_trial_subscription()` (`SECURITY DEFINER`) and attaches trigger `trg_provision_org_trial_subscription` (`AFTER INSERT ON public.organizations`) so every newly onboarded clinic automatically starts with a `trial_pro` subscription record.

---

## 4. New Tables and Columns

### Table 1: `public.plans`

| Column | Type | Constraints / Default | Description |
| :--- | :--- | :--- | :--- |
| `code` | `TEXT` | `PRIMARY KEY` | Canonical plan identifier (`trial_pro`, `starter`, `growth`, `multi_branch`) |
| `name` | `TEXT` | `NOT NULL` | Human-readable plan display name |
| `description` | `TEXT` | `NOT NULL DEFAULT ''` | Commercial description of the plan |
| `is_active` | `BOOLEAN` | `NOT NULL DEFAULT TRUE` | Whether the plan is active in the catalog |
| `modules` | `JSONB` | `NOT NULL DEFAULT '{}'::jsonb` | Entitled modules map (`reception`, `billing`, `pharmacy`, `whatsapp_reminders`) |
| `features` | `JSONB` | `NOT NULL DEFAULT '{}'::jsonb` | Entitled features map (`rbac.custom_roles`, `reports.analytics`, `multi_branch.management`) |
| `limits` | `JSONB` | `NOT NULL DEFAULT '{}'::jsonb` | Resource quotas (`max_branches`, `max_staff`, `max_custom_roles`, `whatsapp_monthly_quota`) |
| `entitlements_json` | `JSONB` | `NOT NULL DEFAULT '{}'::jsonb` | Composite JSONB snapshot (`{ modules, features, limits }`) |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | Creation timestamp |
| `updated_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | Last update timestamp |

### Table 2: `public.subscriptions`

| Column | Type | Constraints / Default | Description |
| :--- | :--- | :--- | :--- |
| `id` | `UUID` | `PRIMARY KEY DEFAULT gen_random_uuid()` | Subscription primary key |
| `organization_id` | `UUID` | `NOT NULL UNIQUE REFERENCES public.organizations(id) ON DELETE CASCADE` | 1-to-1 tenant organization link |
| `plan_code` | `TEXT` | `NOT NULL DEFAULT 'trial_pro' REFERENCES public.plans(code)` | Active commercial plan code |
| `status` | `TEXT` | `NOT NULL DEFAULT 'trialing' CHECK (...)` | Lifecycle state (`trialing`, `active`, `past_due`, `expired`, `cancelled`) |
| `trial_starts_at` | `TIMESTAMPTZ` | `DEFAULT NOW()` | Trial start timestamp |
| `trial_ends_at` | `TIMESTAMPTZ` | `DEFAULT (NOW() + INTERVAL '30 days')` | Trial expiration timestamp |
| `current_period_start` | `TIMESTAMPTZ` | `DEFAULT NOW()` | Current billing period start |
| `current_period_end` | `TIMESTAMPTZ` | `DEFAULT (NOW() + INTERVAL '30 days')` | Current billing period end |
| `metadata_json` | `JSONB` | `NOT NULL DEFAULT '{}'::jsonb` | Extensible metadata for future Phase 6 gateway integration |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | Creation timestamp |
| `updated_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` | Last update timestamp |

---

## 5. Entitlement Architecture

Defined in [`apps/web/lib/entitlements.ts`](file:///c:/Users/Admin/Documents/healthiva/apps/web/lib/entitlements.ts):

### Canonical Plan Matrix (`CANONICAL_PLANS`)

| Capability / Quota | `trial_pro` (Default) | `starter` | `growth` | `multi_branch` |
| :--- | :---: | :---: | :---: | :---: |
| **Module: `reception`** | `true` | `true` | `true` | `true` |
| **Module: `billing`** | `true` | `true` | `true` | `true` |
| **Module: `pharmacy`** | `true` | `false` | `true` | `true` |
| **Module: `whatsapp_reminders`** | `true` | `false` | `true` | `true` |
| **Feature: `rbac.custom_roles`** | `true` | `false` | `true` | `true` |
| **Feature: `reports.analytics`** | `true` | `false` | `true` | `true` |
| **Feature: `multi_branch.management`** | `true` | `false` | `false` | `true` |
| **Limit: `max_branches`** | `5` | `1` | `2` | `10` |
| **Limit: `max_staff`** | `25` | `5` | `15` | `100` |
| **Limit: `max_custom_roles`** | `10` | `0` | `5` | `25` |
| **Limit: `whatsapp_monthly_quota`** | `500` | `0` | `1000` | `5000` |

### Key Orthogonality Rules
1. **Commercial Plans never grant RBAC permissions**: Having `pharmacy: true` in `trial_pro` or `growth` does **not** grant `pharmacy.dispense` to a Receptionist or Doctor.
2. **RBAC Roles never unlock unentitled modules**: A user with `pharmacy.dispense` (or even the Primary Owner) cannot access Pharmacy when `effectiveModules.pharmacy === false`.

---

## 6. Effective Module Resolution Flow

In [`resolveOrgEntitlements()`](file:///c:/Users/Admin/Documents/healthiva/apps/web/lib/entitlements.ts#L304-L422):

1. **Layer 1 — `entitledModules` (Commercial Entitlement)**:
   Resolved from the organization's `subscriptions.plan_code` and `plans.modules` (falling back to `CANONICAL_PLANS['trial_pro']` if no subscription row exists yet).
2. **Layer 2 — `configuredModules` (Clinic Configuration)**:
   Resolved from `organization_settings.modules_json` via [`normalizeConfiguredModules()`](file:///c:/Users/Admin/Documents/healthiva/apps/web/lib/entitlements.ts#L278-L295) (defaulting to `{ reception: true, billing: true, whatsapp_reminders: true, pharmacy: false }`).
3. **Layer 3 — `effectiveModules` (Runtime Intersection)**:
   Computed strictly as:
   ```ts
   effectiveModules: {
     reception: Boolean(entitledModules.reception && configuredModules.reception),
     billing: Boolean(entitledModules.billing && configuredModules.billing),
     pharmacy: Boolean(entitledModules.pharmacy && configuredModules.pharmacy),
     whatsapp_reminders: Boolean(
       entitledModules.whatsapp_reminders && configuredModules.whatsapp_reminders
     ),
   }
   ```

---

## 7. API Changes

1. **[`authorizeRequest()` (`apps/web/lib/server-auth.ts`)](file:///c:/Users/Admin/Documents/healthiva/apps/web/lib/server-auth.ts#L458-L908)**:
   - Queries `subscriptions` joined with `plans` for the authenticated user's `organization_id` (wrapped in a safe fallback so pre-migration environments default to `trial_pro` / `trialing`).
   - Computes `entitlements = resolveOrgEntitlements({ subscription, planRow, configuredModulesRaw })`.
   - Enforces `options.requiredFeature`:
     - If `!entitlements.effectiveFeatures[requiredFeature]`, returns `HTTP 403` with `code: 'FEATURE_NOT_ENTITLED'`.
   - Enforces `options.requiredModule`:
     - If `!entitledModules[requiredModule]`, returns `HTTP 403` with `code: 'MODULE_NOT_ENTITLED'`.
     - If `!configuredModules[requiredModule]`, returns `HTTP 403` with `code: 'MODULE_DISABLED'`.
   - Enforces RBAC permissions + Universal NMC `visits.sign` invariant (`code: 'NMC_REG_NO_REQUIRED'`) + Branch Scope (`targetClinicId`).
2. **[`GET /api/branches` (`apps/web/app/api/branches/route.ts`)](file:///c:/Users/Admin/Documents/healthiva/apps/web/app/api/branches/route.ts#L69-L97)**:
   - Returns `entitledModules`, `configuredModules`, `effectiveModules`, `entitlements`, `subscriptionStatus`, `planCode`, `planName`, `features`, and `limits`.
3. **[`GET & POST /api/organization-settings` (`apps/web/app/api/organization-settings/route.ts`)](file:///c:/Users/Admin/Documents/healthiva/apps/web/app/api/organization-settings/route.ts#L1-L225)**:
   - `GET`: Returns `entitledModules`, `configuredModules`, `effectiveModules`, and `entitlements`.
   - `POST`: Clamps any unentitled module (`!entitledModules[m]`) to `false` before saving `modules_json`, preventing API bypass of plan entitlements, and returns recomputed `entitledModules`, `configuredModules`, `effectiveModules`, and `entitlements`.
4. **[`POST /api/roles` (`apps/web/app/api/roles/route.ts`)](file:///c:/Users/Admin/Documents/healthiva/apps/web/app/api/roles/route.ts#L88-L102)**:
   - Enforces `requiredFeature: 'rbac.custom_roles'` when creating or updating custom roles.

---

## 8. UI Changes

1. **[`BranchProvider` (`apps/web/context/branch-context.tsx`)](file:///c:/Users/Admin/Documents/healthiva/apps/web/context/branch-context.tsx)**:
   - Hydrates and exposes `entitledModules`, `configuredModules`, `effectiveModules`, `activeModules` (alias for `effectiveModules`), `entitlements`, and `isModuleEnabled(moduleKey)`.
2. **[`PortalSidebar` (`apps/web/components/portal-sidebar.tsx`)](file:///c:/Users/Admin/Documents/healthiva/apps/web/components/portal-sidebar.tsx)**:
   - Filters navigation links across all portals (`doctor`, `receptionist`, `pharmacy`, `owner`) using:
     ```ts
     const moduleAllowed = !item.moduleKey || isModuleEnabled(item.moduleKey);
     const permissionAllowed = !item.permission || hasPermission(item.permission);
     return moduleAllowed && permissionAllowed;
     ```
   - Pharmacy and Inventory links only appear when `isModuleEnabled('pharmacy') && hasPermission('pharmacy.dispense')`.
   - Billing links only appear when `isModuleEnabled('billing') && hasPermission('billing.collect')`.
   - Reception links only appear when `isModuleEnabled('reception')` and the user holds the required reception permission.
   - Reports/Analytics links only appear when `hasPermission('reports.read')`.
3. **[`PortalRouteGuard` (`apps/web/components/portal-route-guard.tsx`)](file:///c:/Users/Admin/Documents/healthiva/apps/web/components/portal-route-guard.tsx)**:
   - Blocks direct URL navigation (`/reception`, `/pharmacy`, `/doctor`) when either the module is inactive (`!isModuleEnabled(moduleKey)`) OR the user lacks the required RBAC permission (`pharmacy.dispense` for `/pharmacy`, reception permissions for `/reception`, clinical permissions for `/doctor`).
   - Displays distinct, accurate restriction messages for:
     - **Plan Lock**: Module is not included in the clinic's current plan (`!entitledModules[m]`).
     - **Clinic Config Lock**: Module is disabled in Clinic Settings (`!configuredModules[m]`), with a direct button for Owners to enable it in `/organization-settings`.
     - **RBAC Lock**: User's role lacks the required permission capability.
4. **[`Organization Settings` (`apps/web/app/organization-settings/page.tsx`)](file:///c:/Users/Admin/Documents/healthiva/apps/web/app/organization-settings/page.tsx)**:
   - In Tab 4 (`Active Modules`), displays the active plan badge (`Plan: 30-Day Full Clinic Trial (Pro)`) and renders 3 distinct states per module:
     - Entitled + enabled $\rightarrow$ `[✓ Enabled]`
     - Entitled + disabled $\rightarrow$ `[Disabled by Clinic]`
     - Not entitled $\rightarrow$ `[🔒 Not included in current plan]` (with toggle disabled).

---

## 9. Security Considerations

- **Server-Side Enforcement First**: UI hiding in `PortalSidebar` and `PortalRouteGuard` is backed by server-side enforcement in `authorizeRequest()` and `/api/organization-settings`.
- **No Privilege Escalation via Plan or Module**: Enabling `pharmacy` in `organization_settings` or holding `trial_pro` never grants `pharmacy.dispense` to unauthorized roles.
- **No Unentitled Module Activation via API**: Submitting `pharmacy: true` to `POST /api/organization-settings` when `entitledModules.pharmacy === false` is clamped to `false` on the server and `effectiveModules.pharmacy` remains `false`.
- **Universal NMC Prescribing Invariant Preserved**: `visits.sign` continues to require `can_prescribe = true` AND a non-empty `profiles.doctor_reg_no` for all users, including Primary Owners.

---

## 10. Tests Performed and Results

Executed via `npx tsc --noEmit` and `npx tsx scripts/verify-phase3-4-entitlements-and-modules.ts`:

| Test ID | Scenario Tested | Expected Result | Actual Result |
| :--- | :--- | :--- | :--- |
| **TypeScript Check** | `npx tsc --noEmit` across `apps/web` | `0 errors` | **PASS (`0 errors`)** |
| **TEST A** | `trial_pro` default behavior (`entitledModules`, `configuredModules`, `effectiveModules = entitled && configured`, plus pre-migration fallback) | `planCode = 'trial_pro'`, `status = 'trialing'`, `effectiveModules` matches `entitled && configured` | **PASS** |
| **TEST B** | Plan without Pharmacy (`starter` plan) + clinic tries to enable `pharmacy: true` | `effectiveModules.pharmacy === false`, access denied with `MODULE_NOT_ENTITLED` (`403`) | **PASS** |
| **TEST C** | Plan includes Pharmacy (`trial_pro`) + clinic disables `pharmacy: false` + user has `pharmacy.dispense` | `effectiveModules.pharmacy === false`, access denied with `MODULE_DISABLED` (`403`) | **PASS** |
| **TEST D** | Plan includes Pharmacy (`trial_pro`) + clinic enables `pharmacy: true` + user lacks `pharmacy.dispense` | `effectiveModules.pharmacy === true`, access denied with `RBAC_FORBIDDEN` (`403`) | **PASS** |
| **TEST E** | Plan includes Pharmacy (`trial_pro`) + clinic enables `pharmacy: true` + user has `pharmacy.dispense` + valid branch scope | Access allowed (`ALLOWED`, `200`) | **PASS** |
| **TEST F** | Branch scope enforcement (`trial_pro` + `pharmacy` enabled + `pharmacy.dispense` + user scoped to Branch A accessing Branch B) | Access to Branch B denied with `OUT_OF_BRANCH_SCOPE` (`403`) | **PASS** |
| **TEST G** | Universal NMC Invariant + Empty Permission Set (`[]`) preservation | Primary Owner without `doctor_reg_no` denied `visits.sign` (`NMC_REG_NO_REQUIRED`); `[]` role override stays `[]` | **PASS** |
| **TEST H** | Live Route Handlers & DB integration (`GET /api/branches`, `GET & POST /api/organization-settings`, `GET /api/roles`, `GET /api/staff`) | All endpoints return `200`, expose `entitledModules`, `configuredModules`, `effectiveModules`, `entitlements`, and persist module toggles | **PASS** |

---

## 11. Any Remaining Risks

1. **Applying Migration 12 in Supabase SQL Editor**:
   - While the application code in `authorizeRequest()` and `resolveOrgEntitlements()` includes a zero-downtime fallback to `trial_pro` (`status = 'trialing'`) even before the SQL migration is run, you should execute [`supabase/migrations/12_phase3_subscription_and_entitlement_foundation.sql`](file:///c:/Users/Admin/Documents/healthiva/supabase/migrations/12_phase3_subscription_and_entitlement_foundation.sql) in the Supabase SQL Editor so `public.plans` and `public.subscriptions` are persisted in PostgreSQL.
2. **Resource Quota Enforcement (`max_branches`, `max_staff`, `max_custom_roles`)**:
   - The canonical limits are now defined in `public.plans` and returned in `authResult.entitlements.limits` and `/api/branches`. Hard quota-blocking on branch/staff creation (`HTTP 402 Quota Reached`) and trial expiration read-only continuity banners are scheduled for the future subscription enforcement phase.

---

## 12. Exact Next Recommended Phase

1. **Apply SQL Migration 12**:
   Run [`supabase/migrations/12_phase3_subscription_and_entitlement_foundation.sql`](file:///c:/Users/Admin/Documents/healthiva/supabase/migrations/12_phase3_subscription_and_entitlement_foundation.sql) in your Supabase SQL Editor.
2. **Proceed to Phase 5 — Core Clinical Operations & Multi-Branch Data Architecture**:
   - Build the core operational clinical tables and APIs (`patients`, `queue`, `visits`, `prescriptions`, `invoices`, `inventory`) with dual `organization_id` (tenant-level medical history continuity) + `clinic_id` (branch-level operational queueing and cash desk).
   - Wire every Phase 5 operational API route through `authorizeRequest(request, { requiredModule, requiredPermission, targetClinicId })` so the 5-layer model (`Entitlement -> Clinic Configuration -> Effective Module -> RBAC Permission -> Branch Scope`) automatically governs all clinical operations.
