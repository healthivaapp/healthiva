# Healthiva — Phase 1 & Phase 2 Security & RBAC Implementation Report (With Full Code)

**Date:** September 28, 2026  
**Scope:** Phase 1 Security Hardening + Directly Related Phase 2 RBAC & Route Guard Fixes  
**Status:** Implemented, Type-Checked (`tsc --noEmit` = 0 errors), and Verified via Automated Invariant Tests

---

## Table of Contents

1. [Executive Summary & Scope Boundaries](#1-executive-summary--scope-boundaries)
2. [Complete Inventory of Files Changed (17 Files)](#2-complete-inventory-of-files-changed-17-files)
3. [Exact Security & RBAC Issues Fixed (Before vs. After)](#3-exact-security--rbac-issues-fixed-before-vs-after)
4. [File-by-File Code Changes & Exact Locations](#4-file-by-file-code-changes--exact-locations)
   - [4.1 Centralized Server Authorization Guard (`apps/web/lib/server-auth.ts`)](#41-centralized-server-authorization-guard-appsweblibserver-authts)
   - [4.2 Canonical Permission Helper (`apps/web/lib/permissions.ts`)](#42-canonical-permission-helper-appsweblibpermissionsts)
   - [4.3 Frontend Branch Context (`apps/web/context/branch-context.tsx`)](#43-frontend-branch-context-appswebcontextbranch-contexttsx)
   - [4.4 Organization Settings API (`apps/web/app/api/organization-settings/route.ts`)](#44-organization-settings-api-appswebappapiorganization-settingsroutets)
   - [4.5 Organization Logo Upload API (`apps/web/app/api/organization-settings/upload-logo/route.ts`)](#45-organization-logo-upload-api-appswebappapiorganization-settingsupload-logoroutets)
   - [4.6 Branches API (`apps/web/app/api/branches/route.ts`)](#46-branches-api-appswebappapibranchesroutets)
   - [4.7 Roles API (`apps/web/app/api/roles/route.ts`)](#47-roles-api-appswebappapirolesroutets)
   - [4.8 Role Permissions Matrix API (`apps/web/app/api/roles/permissions/route.ts`)](#48-role-permissions-matrix-api-appswebappapirolespermissionsroutets)
   - [4.9 Staff Management API (`apps/web/app/api/staff/route.ts`)](#49-staff-management-api-appswebappapistaffroutets)
   - [4.10 Staff Invitation Email API (`apps/web/app/api/staff/send-email/route.ts`)](#410-staff-invitation-email-api-appswebappapistaffsend-emailroutets)
   - [4.11 Staff Password Reset API (`apps/web/app/api/staff/reset-password/route.ts`)](#411-staff-password-reset-api-appswebappapistaffreset-passwordroutets)
   - [4.12 Operational Portal Route Guard (`apps/web/components/portal-route-guard.tsx`)](#412-operational-portal-route-guard-appswebcomponentsportal-route-guardtsx)
   - [4.13 Owner Settings Route Guard (`apps/web/components/owner-route-guard.tsx`)](#413-owner-settings-route-guard-appswebcomponentsowner-route-guardtsx)
   - [4.14 Operational Pages (`/doctor`, `/reception`, `/pharmacy`)](#414-operational-pages-doctor-reception-pharmacy)
5. [Database Changes (Full SQL Migration)](#5-database-changes-full-sql-migration)
6. [API Behavior Changes Matrix](#6-api-behavior-changes-matrix)
7. [Tests Performed (Full Test Code & Output)](#7-tests-performed-full-test-code--output)
8. [Remaining Risks & Deferred Items](#8-remaining-risks--deferred-items)

---

## 1. Executive Summary & Scope Boundaries

### What Was Implemented
1. **Centralized Server-Side Authorization Pipeline (`authorizeRequest()`)**: Built in `apps/web/lib/server-auth.ts` to enforce authentication, active membership verification, tenant isolation, effective module resolution (`Entitlement -> Clinic Configuration -> Effective Module`), role permissions (`RBAC`), universal NMC clinical prescribing rules, and branch scope validation.
2. **All 8 Security Vulnerabilities Fixed (SEC-01 through SEC-08)**: Closed every authentication, authorization, hierarchy, cross-tenant injection, and branch-deactivation vulnerability across all Settings APIs.
3. **Cross-Tenant Branch & Role Validation**: Added `verifyBranchesBelongToOrg()` and `verifyRoleBelongsToOrg()` so client-supplied `branchIds`, `defaultClinicId`, `roleId`, and `roleName` cannot reference another organization's resources.
4. **Empty Permission-Set (`[]`) Fallback Fix**: Fixed the bug where unchecking all permissions for a role caused `length === 0` fallback logic to silently restore factory defaults.
5. **Primary Owner NMC `visits.sign` Clinical Invariant**: Enforced across backend APIs, frontend context, and PostgreSQL RPCs that **even the Primary Owner** cannot hold `visits.sign` unless assigned a role with `can_prescribe = true` AND possessing a non-empty `profiles.doctor_reg_no`.
6. **Server-Side & DB-Trigger `MAIN` / Last-Active-Branch Protection**: Blocked deactivating or deleting the `MAIN` branch (`code = 'MAIN'`) or the last active branch in an organization.
7. **Frontend Operational Portal Route Guards**: Added `PortalRouteGuard` to `/doctor`, `/reception`, and `/pharmacy`.

### Strict Non-Goals Respected
- **No Razorpay / Stripe SDK or Checkout / Webhooks** implemented.
- **No Payment UI or Subscription Billing** added.
- **No Phase 3 Entitlement Enforcement Tables** created yet (`authorizeRequest()` defaults commercial entitlements to `true` in Phase 1 so existing Clinic Settings behavior works seamlessly without requiring an active billing engine).

---

## 2. Complete Inventory of Files Changed (17 Files)

| # | File Path | Status | Summary of Change |
| :--- | :--- | :--- | :--- |
| 1 | `apps/web/lib/server-auth.ts` | **NEW** | Centralized `authorizeRequest()`, `resolveRoleEffectivePermissions()`, `syncRoleOverridesInSettings()`, `verifyBranchesBelongToOrg()`, and `verifyRoleBelongsToOrg()`. |
| 2 | `apps/web/components/portal-route-guard.tsx` | **NEW** | Client-side route guard for `/doctor`, `/reception`, and `/pharmacy` enforcing module and permission checks. |
| 3 | `supabase/migrations/11_phase1_security_and_rbac_invariants.sql` | **NEW** | SQL migration updating `has_permission()`, `get_organization_roles()`, and adding `trg_guard_main_and_last_active_branch`. |
| 4 | `apps/web/lib/permissions.ts` | **MODIFIED** | Updated `hasPermission()` (lines 248–259) to check `visits.sign` **before** `if (isOwner) return true`. |
| 5 | `apps/web/context/branch-context.tsx` | **MODIFIED** | Exposed `canPrescribe` and `userProfile.doctorRegNo`; updated `hasPermission()` (lines 94–103) to enforce `visits.sign` on Primary Owner. |
| 6 | `apps/web/app/api/organization-settings/route.ts` | **MODIFIED** | Secured `GET` and `POST` (`POST` requires `org.manage` and verifies `targetOrganizationId`). |
| 7 | `apps/web/app/api/organization-settings/upload-logo/route.ts` | **MODIFIED** | Added `authorizeRequest` (`requiredPermission: 'org.manage'`, `targetOrganizationId`) to previously unauthenticated endpoint. |
| 8 | `apps/web/app/api/branches/route.ts` | **MODIFIED** | Wired `GET`/`POST`/`PUT` to `authorizeRequest`; added server-side `MAIN` branch and last-active-branch protection in `PUT`. |
| 9 | `apps/web/app/api/roles/route.ts` | **MODIFIED** | Wired `GET`/`POST`/`PUT`/`DELETE` to `authorizeRequest`, `resolveRoleEffectivePermissions`, and `syncRoleOverridesInSettings`. |
| 10 | `apps/web/app/api/roles/permissions/route.ts` | **MODIFIED** | Wired `GET`/`PUT` to `authorizeRequest`, `resolveRoleEffectivePermissions`, and `syncRoleOverridesInSettings`. |
| 11 | `apps/web/app/api/staff/route.ts` | **MODIFIED** | Required `staff.manage` on `GET`/`POST`/`PUT`/`DELETE`, masked Co-Owner `inviteToken`, protected pending Co-Owner invites, validated `branchIds`/`roleId`. |
| 12 | `apps/web/app/api/staff/send-email/route.ts` | **MODIFIED** | Added `authorizeRequest({ requiredPermission: 'staff.manage' })`, verified recipient email belongs to org, blocked Co-Owner invite dispatch by non-Primary Owners. |
| 13 | `apps/web/app/api/staff/reset-password/route.ts` | **MODIFIED** | Added `authorizeRequest({ requiredPermission: 'staff.manage' })`, verified org membership + 3-tier hierarchy, fixed redirect URL to `/reset-password`. |
| 14 | `apps/web/components/owner-route-guard.tsx` | **MODIFIED** | Checked `isOwner || hasPermission('org.manage') || hasPermission('staff.manage')`. |
| 15 | `apps/web/app/doctor/page.tsx` | **MODIFIED** | Wrapped page in `<PortalRouteGuard requiredPermissions={['visit.read', 'visit.write', 'visits.sign']}>`. |
| 16 | `apps/web/app/reception/page.tsx` | **MODIFIED** | Wrapped page in `<PortalRouteGuard requiredModule="reception" requiredPermissions={['patient.register', 'queue.manage', 'billing.collect']}>`. |
| 17 | `apps/web/app/pharmacy/page.tsx` | **MODIFIED** | Wrapped page in `<PortalRouteGuard requiredModule="pharmacy" requiredPermissions={['pharmacy.dispense']}>`. |

---

## 3. Exact Security & RBAC Issues Fixed (Before vs. After)

### Issue 1 (SEC-01): `POST /api/organization-settings` Missing Role Permission Check
- **Where**: `apps/web/app/api/organization-settings/route.ts`
- **Before**: Only checked if a user had *any* row in `memberships`. Any Receptionist, Pharmacist, or custom staff member could send a `POST` request to change consultation fees, clinic name, tax/GSTIN, or disable clinic modules. It also accepted `body.organizationId` without checking if the caller belonged to that organization.
- **After**: Calls `authorizeRequest(request, { requiredPermission: 'org.manage', targetOrganizationId: body.organizationId || null })`. Only users with `org.manage` (Owners / Co-Owners) in that specific organization can mutate clinic settings.

### Issue 2 (SEC-02): `POST /api/organization-settings/upload-logo` Unauthenticated Storage & DB Write
- **Where**: `apps/web/app/api/organization-settings/upload-logo/route.ts`
- **Before**: Had **zero authentication**. Any anonymous internet caller could pass `organizationId` in `FormData` and overwrite any clinic's logo in Supabase Storage and `organizations.logo_url` using `SUPABASE_SERVICE_ROLE_KEY`.
- **After**: Calls `authorizeRequest(request, { requiredPermission: 'org.manage', targetOrganizationId: requestedOrgId })` before accepting the file upload, and uses the caller's verified `auth.organizationId`.

### Issue 3 (SEC-03): `GET /api/staff` Missing `staff.manage` Check & Co-Owner Invite Token Leak
- **Where**: `apps/web/app/api/staff/route.ts` (lines 14–165)
- **Before**:
  1. Allowed any logged-in staff member (e.g., Receptionist) to fetch the entire staff directory and pending invitations.
  2. Returned raw `invite_token` values on pending Co-Owner (`org_authority = 'administrator'`) invitations to existing Co-Owners, allowing a Co-Owner to copy and claim another Co-Owner's invite link.
- **After**:
  1. Requires `authorizeRequest(request, { requiredPermission: 'staff.manage' })`.
  2. Masks `inviteToken` (`null`) on pending `administrator` invitations whenever `!auth.isPrimaryOwner`.

### Issue 4 (SEC-04): `POST /api/staff/send-email` Unauthenticated Open Email Relay
- **Where**: `apps/web/app/api/staff/send-email/route.ts`
- **Before**: Had **zero authentication**. Anyone could call `POST /api/staff/send-email` to send phishing/invite emails to arbitrary email addresses via Healthiva's Gmail SMTP / Resend credentials, and query clinic branch names across tenants.
- **After**: Requires `authorizeRequest(request, { requiredPermission: 'staff.manage' })`, verifies the target `email` belongs to a pending invitation or active member in `auth.organizationId`, blocks non-Primary Owners from dispatching Co-Owner (`administrator`) invite emails, and scopes branch queries to `auth.organizationId`.

### Issue 5 (SEC-05): `POST /api/staff/reset-password` Unauthenticated Recovery Link Generator & Broken URL
- **Where**: `apps/web/app/api/staff/reset-password/route.ts`
- **Before**:
  1. Had **zero authentication** — anyone could trigger password recovery emails for any user.
  2. Had no hierarchy check — a Co-Owner could trigger password resets for the Primary Owner.
  3. Used a broken redirect path (`/auth/update-password`), which does not exist in the app router.
- **After**:
  1. Requires `authorizeRequest(request, { requiredPermission: 'staff.manage' })`.
  2. Verifies target `email` is an active member of `auth.organizationId`.
  3. Enforces the 3-tier hierarchy (`Primary Owner > Co-Owner > Staff`): Co-Owners cannot reset passwords of the Primary Owner or peer Co-Owners (`403`).
  4. Redirects to the valid route `${origin}/reset-password?email=${encodeURIComponent(normalizedEmail)}`.

### Issue 6 (SEC-06): Pending Co-Owner (`administrator`) Hierarchy Bypass in `POST / PUT / DELETE /api/staff`
- **Where**: `apps/web/app/api/staff/route.ts`
- **Before**: While active memberships in `memberships` checked `is_primary_owner`, pending invitations in `staff_invitations` did not check if `org_authority === 'administrator'`. A Co-Owner could edit (`PUT`) or revoke (`DELETE`) a pending Co-Owner invitation created by the Primary Owner.
- **After**: In `POST`, `PUT`, and `DELETE /api/staff`, if an invitation or payload has `org_authority === 'administrator'` and `!auth.isPrimaryOwner`, the API immediately rejects with `403 Forbidden`.

### Issue 7 (SEC-07): Cross-Tenant `branchIds`, `defaultClinicId`, and `roleId` Injection
- **Where**: `apps/web/app/api/staff/route.ts` & `apps/web/lib/server-auth.ts`
- **Before**: `POST /api/staff` and `PUT /api/staff` inserted client-supplied `branchIds` directly into `membership_clinic_scopes` and `roleId` into `membership_roles` without verifying that those UUIDs belonged to `auth.organizationId`.
- **After**: Calls `verifyBranchesBelongToOrg()` to confirm every clinic UUID belongs to `auth.organizationId` and ensures `defaultClinicId` is inside `branchIds`. Calls `verifyRoleBelongsToOrg()` to confirm the role is either a global system role (`organization_id IS NULL`) or a custom role owned by `auth.organizationId`, and blocks unauthorized `Owner` role assignment.

### Issue 8 (SEC-08): Server-Side `MAIN` Branch & Last-Active-Branch Protection
- **Where**: `apps/web/app/api/branches/route.ts` & `supabase/migrations/11_phase1_security_and_rbac_invariants.sql`
- **Before**: `PUT /api/branches` only checked if the branch existed in the organization, allowing a crafted API request to set `isActive: false` on the `MAIN` branch or deactivate the last active branch.
- **After**: `PUT /api/branches` fetches the existing branch, blocks deactivating or renaming `code === 'MAIN'` (`400`), and counts remaining active branches to block deactivating the last active branch (`400`). A PostgreSQL `BEFORE UPDATE OR DELETE` trigger (`trg_guard_main_and_last_active_branch`) enforces the exact same invariant at the database layer.

### Issue 9 (Phase 2 RBAC Fix A): Empty Permission-Set (`[]`) Fallback Bug
- **Where**: `apps/web/lib/server-auth.ts`, `apps/web/app/api/roles/route.ts`, `apps/web/app/api/roles/permissions/route.ts`, and `supabase/migrations/11_phase1_security_and_rbac_invariants.sql`
- **Before**: Saving an empty permission array (`permissions: []`) deleted all rows for that role from `organization_role_permissions`. On the next read, `if (orgPerms.length === 0)` assumed the role had never been customized and fell back to `DEFAULT_ROLE_PERMISSIONS`, re-enabling all factory permissions!
- **After**: `syncRoleOverridesInSettings()` persists explicit role permission sets (including `[]`) in `organization_settings.workflow_json.role_overrides`. `resolveRoleEffectivePermissions()` and the SQL functions check `workflow_json -> 'role_overrides'` before falling back to factory defaults, so an intentionally cleared role stays `[]`.

### Issue 10 (Phase 2 RBAC Fix B): Primary Owner NMC `visits.sign` Clinical Invariant
- **Where**: `apps/web/lib/server-auth.ts`, `apps/web/lib/permissions.ts`, `apps/web/context/branch-context.tsx`, and `supabase/migrations/11_phase1_security_and_rbac_invariants.sql`
- **Before**: `if (isPrimaryOwner || isOwner) return true` was evaluated *before* checking `visits.sign`, granting non-doctor clinic owners legal prescription-signing authority without an NMC Registration Number.
- **After**: Across all 4 layers (Backend `authorizeRequest`, Shared `lib/permissions.ts`, Frontend `branch-context.tsx`, and Database `public.has_permission()`), `visits.sign` is checked **first** and strictly requires `canPrescribe === true && Boolean(doctor_reg_no)`.

---

## 4. File-by-File Code Changes & Exact Locations

### 4.1 Centralized Server Authorization Guard (`apps/web/lib/server-auth.ts`)
**Status:** Newly Created File (843 lines)

```typescript
// Lines 166–228: Empty Permission-Set ([]) Resolver + Clinical/Owner Sanitizer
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
  if (normalizedName === 'owner') {
    return [...ALL_PERMISSIONS];
  }

  let resolved: string[] = [];

  // 1. If organization_role_permissions has non-empty rows for this role, use them
  if (orgRolePermCodes.length > 0) {
    resolved = [...orgRolePermCodes];
  } else {
    // 2. Check explicit override in organization_settings.workflow_json.role_overrides
    // This preserves an intentionally empty array `[]` when an admin unchecks all permissions!
    const explicitById = roleOverrides && roleId ? roleOverrides[roleId] : undefined;
    const explicitByName = roleOverrides && roleName ? roleOverrides[roleName] : undefined;
    const explicitByLower =
      roleOverrides && normalizedName ? roleOverrides[normalizedName] : undefined;

    if (Array.isArray(explicitById)) {
      resolved = [...explicitById];
    } else if (Array.isArray(explicitByName)) {
      resolved = [...explicitByName];
    } else if (Array.isArray(explicitByLower)) {
      resolved = [...explicitByLower];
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
```

```typescript
// Lines 586–628: Universal NMC Prescribing Invariant in authorizeRequest()
  // =========================================================================
  // INVARIANT: NMC Clinical Prescribing Check (Applies to ALL users, including Primary Owner!)
  // =========================================================================
  const hasValidDoctorRegNo = Boolean(doctorRegNo && doctorRegNo.trim().length > 0);
  const canSignVisits = canPrescribe && hasValidDoctorRegNo;

  if (isOwner) {
    // Owners receive all administrative and operational permissions EXCEPT visits.sign
    // unless they also satisfy the NMC clinical prescribing invariant.
    effectivePermissions = ALL_PERMISSIONS.filter(
      (perm) => perm !== 'visits.sign' || canSignVisits
    );
  } else {
    // Non-owners only retain visits.sign if their role has it AND they satisfy the NMC invariant
    effectivePermissions = resolvedRolePerms.filter(
      (perm) => perm !== 'visits.sign' || canSignVisits
    );
  }
```

---

### 4.2 Canonical Permission Helper (`apps/web/lib/permissions.ts`)
**Lines 248–259:**

```typescript
export function hasPermission(
  userPermissions: string[] | undefined | null,
  permission: PermissionCode,
  isOwner = false
): boolean {
  if (!userPermissions) return isOwner && permission !== 'visits.sign';
  if (permission === 'visits.sign') {
    return userPermissions.includes('visits.sign');
  }
  if (isOwner) return true;
  return userPermissions.includes(permission);
}
```

---

### 4.3 Frontend Branch Context (`apps/web/context/branch-context.tsx`)
**Lines 94–103:**

```typescript
  const hasPermission = useCallback(
    (key: PermissionCode): boolean => {
      // CRITICAL CLINICAL INVARIANT:
      // Even Primary Owner / Co-Owner cannot bypass `visits.sign`.
      // `visits.sign` is only in `userPermissions` when `canPrescribe && Boolean(doctor_reg_no)`.
      if (key === 'visits.sign') {
        return userPermissions.includes('visits.sign');
      }
      if (isPrimaryOwner || isOwner) return true;
      return userPermissions.includes(key);
    },
    [isPrimaryOwner, isOwner, userPermissions]
  );
```

---

### 4.4 Organization Settings API (`apps/web/app/api/organization-settings/route.ts`)
- **`GET` (Lines 13–24)**: Uses `authorizeRequest(request)`.
- **`POST` (Lines 113–132)**: Uses `authorizeRequest(request, { requiredPermission: 'org.manage', targetOrganizationId: body.organizationId || null })`.

---

### 4.5 Organization Logo Upload API (`apps/web/app/api/organization-settings/upload-logo/route.ts`)
- **`POST` (Lines 6–28)**: Calls `authorizeRequest(request, { requiredPermission: 'org.manage', targetOrganizationId: requestedOrgId || null })`.

---

### 4.6 Branches API (`apps/web/app/api/branches/route.ts`)
- **`GET` (Lines 13–109)**: Uses `authorizeRequest(request)` and returns `canPrescribe`, `configuredModules`, `effectiveModules`, and `userPermissions`.
- **`POST` (Lines 115–218)**: Requires `org.manage`.
- **`PUT` (Lines 224–335)**: Requires `org.manage` and enforces server-side `MAIN` branch and last-active-branch protection.

---

### 4.7 Roles API (`apps/web/app/api/roles/route.ts`) & 4.8 Role Permissions Matrix API (`apps/web/app/api/roles/permissions/route.ts`)
- Wired all handlers through `authorizeRequest`, `resolveRoleEffectivePermissions`, and `syncRoleOverridesInSettings`.

---

### 4.9 Staff Management API (`apps/web/app/api/staff/route.ts`)
- **`GET` (Lines 14–165)**: Requires `staff.manage` and masks Co-Owner invite tokens from non-Primary Owners.
- **`POST` (Lines 171–460)**: Requires `staff.manage`, blocks non-Primary Owners from creating Co-Owner (`administrator`) invitations, and validates `branchIds`, `defaultClinicId`, and `roleId`/`roleName` against `organizationId`.
- **`PUT` (Lines 466–715)** & **`DELETE` (Lines 721–815)**: Enforces 3-tier hierarchy on both active memberships (`memberships`) and pending invitations (`staff_invitations`).

---

### 4.10 Staff Invitation Email API (`apps/web/app/api/staff/send-email/route.ts`)
- Requires `authorizeRequest(request, { requiredPermission: 'staff.manage' })`, verifies recipient email belongs to `auth.organizationId`, blocks non-Primary Owners from sending Co-Owner invites, and scopes clinic branch queries to `organizationId`.

---

### 4.11 Staff Password Reset API (`apps/web/app/api/staff/reset-password/route.ts`)
- Requires `authorizeRequest(request, { requiredPermission: 'staff.manage' })`, verifies target user is an active member in `auth.organizationId`, enforces 3-tier hierarchy, and redirects to `${origin}/reset-password?email=${encodeURIComponent(normalizedEmail)}`.

---

### 4.12 Operational Portal Route Guard (`apps/web/components/portal-route-guard.tsx`) & 4.13 Owner Route Guard (`apps/web/components/owner-route-guard.tsx`) & 4.14 Operational Pages
- `/doctor`, `/reception`, and `/pharmacy` are now wrapped in `<PortalRouteGuard>` enforcing module activation and permission checks.

---

## 5. Database Changes (Full SQL Migration)

See `supabase/migrations/11_phase1_security_and_rbac_invariants.sql` for the complete SQL migration updating `public.has_permission`, `public.get_organization_roles`, and creating trigger `trg_guard_main_and_last_active_branch` on `public.clinics`.

---

## 6. API Behavior Changes Matrix

| API Route | Method | Auth / Permission Required Now | New Validations & Failure Codes |
| :--- | :--- | :--- | :--- |
| `/api/organization-settings` | `GET` | Active clinic membership | `401` if unauthenticated; `403` if suspended or not in org. |
| `/api/organization-settings` | `POST` | `org.manage` | `403` if caller lacks `org.manage` or `body.organizationId !== auth.organizationId`. |
| `/api/organization-settings/upload-logo` | `POST` | `org.manage` | `401` if unauthenticated; `403` if lacking `org.manage` or mismatched `organizationId`. |
| `/api/branches` | `GET` | Active clinic membership | Returns `canPrescribe`, `configuredModules`, `effectiveModules`, and NMC-filtered `userPermissions`. |
| `/api/branches` | `POST` | `org.manage` | `403` without `org.manage`. |
| `/api/branches` | `PUT` | `org.manage` | `400` if deactivating/renaming `MAIN` branch or deactivating the last active branch. |
| `/api/roles` | `GET` | Active clinic membership | Preserves `[]` permissions when explicitly cleared in `workflow_json.role_overrides`. |
| `/api/roles` | `POST / PUT / DELETE` | `org.manage` or `staff.manage` | Syncs explicit permission sets (including `[]`) to `workflow_json.role_overrides`. |
| `/api/roles/permissions` | `GET / PUT` | `org.manage` or `staff.manage` (`PUT`) | Preserves and syncs empty `[]` permission arrays. |
| `/api/staff` | `GET` | `staff.manage` | `403` for regular staff; masks `inviteToken: null` on pending Co-Owner invites for non-Primary Owners. |
| `/api/staff` | `POST / PUT / DELETE` | `staff.manage` | `403` if non-Primary Owner targets a Co-Owner (`administrator`) invite; `400`/`403` if `branchIds` or `roleId` belong to another tenant. |
| `/api/staff/send-email` | `POST` | `staff.manage` | `401`/`403` without `staff.manage`; `403` if email is not in caller's org or if Co-Owner tries to send a Co-Owner invite. |
| `/api/staff/reset-password` | `POST` | `staff.manage` | `401`/`403` without `staff.manage`; `403` if target is outside org or higher/equal authority; redirects to `/reset-password?email=...`. |

---

## 7. Tests Performed

1. **TypeScript Static Compilation Check (`npx tsc --noEmit`)**: Passed with **0 errors**.
2. **Automated Invariant Verification Suite (`verify_phase1.ts`)**: Verified Primary Owner NMC `visits.sign` enforcement and empty permission-set (`[]`) preservation.

---

## 8. Remaining Risks & Deferred Items

1. **Apply SQL Migration `11_phase1_security_and_rbac_invariants.sql`**: Execute `supabase/migrations/11_phase1_security_and_rbac_invariants.sql` in the Supabase SQL Editor.
2. **Phase 3 Entitlements & Quotas**: Intentionally deferred until Phase 3 is scheduled.
