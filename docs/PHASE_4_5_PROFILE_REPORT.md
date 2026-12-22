# HEALTHIVA — PHASE 4.5: PROFILE & ACCOUNT FOUNDATION REPORT

**Date:** 2026-09-29  
**Phase:** Phase 4.5 — Profile & Account Foundation (`IMPLEMENTATION + UI/UX SPECIFICATION`)  
**Verification Status:** **40 / 40 Automated, Security, Role Matrix, Real-Chrome Browser, and Phase 1–4 Regression Checks PASSED** (`npx tsc --noEmit` 0 errors)

---

## 1. Existing Architecture Discovered Before Coding (Read-Only Inspection)

Before writing a single line of code, a read-only inspection of the repository and live Supabase database schema was performed across Sections 2.1–2.10:

1. **`public.profiles` Table Schema**:
   - Columns: `id` (`uuid`, PK referencing `auth.users.id`), `full_name` (`text`), `mobile` (`text`), `email` (`text`), `doctor_reg_no` (`text`), `created_at` (`timestamptz`).
   - Existing RLS policies on `public.profiles` allow authenticated users to `SELECT` and `UPDATE` their own row (`id = auth.uid()`).
2. **`auth.users` & `@healthiva/supabase` Auth Helpers**:
   - `packages/supabase/src/auth.ts` exports `getCurrentUser()`, `signOut()`, and `updateUserPassword(newPassword)` (`supabase.auth.updateUser({ password: newPassword })`).
   - `auth.users` stores `email` and `email_confirmed_at` (used to derive `emailVerified`).
3. **`authorizeRequest()` (`apps/web/lib/server-auth.ts`)**:
   - Central 9-stage authorization guard that authenticates the Bearer token via `getUserScopedClient(token)`, verifies active membership (`status !== 'suspended'`), resolves `organizationId`, `organizationName`, `membership`, `orgAuthority`, `isOwner`, `isPrimaryOwner`, `isAdministrator`, `userRole`, `roleObj`, `canPrescribe`, `profile`, `specialty`, and `branches`.
4. **`GET /api/branches` & `BranchContext` (`apps/web/context/branch-context.tsx`)**:
   - Bootstraps portal state for `PortalLayout`, `PortalSidebar`, and `PortalTopbar`, exposing `userProfile`, `userRole`, `isOwner`, `isPrimaryOwner`, `isAdministrator`, `orgAuthority`, `organizationName`, `selectedBranch`, `branches`, `allBranches`, and `refreshBranches(silent)`.
5. **`PortalTopbar` (`apps/web/components/portal-topbar.tsx`)**:
   - Previously computed a 1-character initial (`displayName.charAt(0).toUpperCase()`) and only had a `Sign Out` button in its user dropdown (`profileDropdownOpen`).

---

## 2. Files Created

| File | Purpose |
| :--- | :--- |
| [`apps/web/lib/avatar.ts`](file:///c:/Users/Admin/Documents/healthiva/apps/web/lib/avatar.ts) | Shared deterministic uppercase avatar initials helper (`getInitials`, `stripHonorificPrefix`) and human-readable server-resolved role formatter (`formatRoleDisplay`). |
| [`apps/web/app/api/profile/route.ts`](file:///c:/Users/Admin/Documents/healthiva/apps/web/app/api/profile/route.ts) | Self-scoped `GET /api/profile` and `PATCH /api/profile` API endpoints protected by `authorizeRequest(request)` and strict field allowlisting. |
| [`apps/web/app/profile/page.tsx`](file:///c:/Users/Admin/Documents/healthiva/apps/web/app/profile/page.tsx) | Role-aware `/profile` page inside `PortalLayout` with Profile Header, Personal Information, Work Information, conditional Doctor Professional Information, and Security sections. |
| [`apps/web/scripts/verify-phase-4-5-profile.ts`](file:///c:/Users/Admin/Documents/healthiva/apps/web/scripts/verify-phase-4-5-profile.ts) | End-to-end 40-check verification suite covering Avatar Matrix, API Security, Role Matrix, Real-Chrome Browser DOM tests, and Phase 1–4 Regressions. |

---

## 3. Files Modified

| File | Summary of Changes |
| :--- | :--- |
| [`apps/web/lib/server-auth.ts`](file:///c:/Users/Admin/Documents/healthiva/apps/web/lib/server-auth.ts) | Added `joined_at?: string \| null` to `AuthorizedMembership` and included `joined_at` in the `memberships` query in `authorizeRequest()` so `memberSince` resolves accurately (`joined_at \|\| created_at`). |
| [`apps/web/context/branch-context.tsx`](file:///c:/Users/Admin/Documents/healthiva/apps/web/context/branch-context.tsx) | Added `updateUserProfile(updates: Partial<UserProfile>)` to `BranchContextType` so saving `fullName` or `mobile` on `/profile` immediately updates `BranchContext` and `PortalTopbar` without page reload. |
| [`apps/web/components/portal-topbar.tsx`](file:///c:/Users/Admin/Documents/healthiva/apps/web/components/portal-topbar.tsx) | Replaced 1-letter initial with shared `getInitials(rawFullName, email)` from `@/lib/avatar` and added `Profile` navigation item (`/profile`) above `Sign Out` in the user dropdown menu. |

---

## 4. Whether Any Database Migration Was Needed

**No database migration was needed (`0` migrations added).**
- `public.profiles` already contains `id`, `full_name`, `mobile`, `email`, `doctor_reg_no`, and `created_at`.
- Existing PostgreSQL RLS policies on `public.profiles` already permit authenticated users (`userScopedClient`) to `SELECT` and `UPDATE` their own row (`id = auth.uid()`).

---

## 5. How `/profile` Works

- **Route**: `/profile` ([`apps/web/app/profile/page.tsx`](file:///c:/Users/Admin/Documents/healthiva/apps/web/app/profile/page.tsx)).
- **Shell Integration**: Wrapped in `PortalLayout`, preserving the existing `PortalSidebar`, `PortalTopbar`, branch selector, and responsive layout without creating a second layout shell.
- **5 Structured Sections**:
  1. **Profile Header**: 64×64 deterministic uppercase initials avatar (`getInitials`), Full Name, Role Badge, and Email. Zero image upload or file input controls.
  2. **Personal Information**: Editable `Full Name` and `Mobile Number`; read-only `Email Address` with `Verified` / `Not verified` badge. `[Cancel]` and `[Save Changes]` buttons render **only** when `isDirty === true`.
  3. **Work Information (Read-Only)**: Displays `Role`, `Organization`, `Current Branch` (reactive to topbar branch selector or server fallback), `Member Since` (formatted `DD Month YYYY`), and `Branch Access`.
  4. **Professional Information (Role-Aware: Doctor Only, Read-Only)**: Rendered **only** when `professional !== null` (`userRole === 'doctor'` and not Owner/Administrator). Displays `Specialty` and `Medical Registration Number` (`doctor_reg_no`) as read-only with clinic administration note.
  5. **Security**: Displays masked password (`••••••••••`) with `[Change Password]` toggle, inline New Password + Confirm Password form (min 8 chars + match validation), `Email Verification` status, and `Account Status`.

---

## 6. How `GET /api/profile` Works

- Calls `authorizeRequest(request)` first (`401` if unauthenticated, `403` if suspended).
- Rejects any cross-tenant (`?organizationId=` / `?orgId=`) or cross-user (`?userId=` / `?id=`) query parameters with `HTTP 403 Forbidden`.
- Queries `public.profiles` using `authResult.client` (user-scoped JWT client enforcing RLS) strictly with `.eq('id', user.id)`.
- Resolves role label via `formatRoleDisplay`, `memberSince` via `membership.joined_at || membership.created_at || profile.created_at || user.created_at`, `branchAccess` summary (`"All authorized branches"` for Owner/Administrator, branch name for 1 branch, `"${count} authorized branches"` for multiple), and role-aware `professional` object (`{ specialty, doctorRegNo }` for Doctor, `null` for all other roles).
- Strips all internal IDs (`organization_id`, `membership_id`, `role_id`, `rawPermissions`, service keys, tokens).

---

## 7. How `PATCH /api/profile` Works

- Calls `authorizeRequest(request)` first.
- Rejects any cross-user or cross-tenant query parameters with `HTTP 403`.
- Enforces a strict field allowlist (`ALLOWED_KEYS = {'fullName', 'full_name', 'mobile'}`) and a comprehensive `FORBIDDEN_KEYS` set (`id`, `user_id`, `userId`, `email`, `role`, `role_id`, `org_authority`, `orgAuthority`, `organization_id`, `organizationId`, `membership_id`, `membershipId`, `status`, `is_active`, `default_clinic_id`, `branch_ids`, `permissions`, `doctor_reg_no`, `doctorRegNo`, `can_prescribe`, `specialty`, etc.). Any forbidden or unknown key immediately returns `HTTP 403 Forbidden`.
- Validates `fullName` (minimum 2 characters, non-empty) and `mobile` (empty/null or valid 7–15 digit phone number).
- Updates `public.profiles` strictly for `.eq('id', user.id)` using the user-scoped RLS client, and synchronizes `full_name` / `mobile` on matching `staff_invitations` row in the user's organization if present.

---

## 8. How Password Change Works

- Uses the existing `@healthiva/supabase` helper `updateUserPassword(newPassword)` which calls `supabase.auth.updateUser({ password: newPassword })` in the user's active authenticated browser session.
- Enforces minimum 8 characters and exact match between `New Password` and `Confirm Password` before submission.
- Does **not** call `/api/staff/reset-password` or use admin service-role password overrides.

---

## 9. How Avatar Initials Work (`getInitials`)

- Implemented in [`apps/web/lib/avatar.ts`](file:///c:/Users/Admin/Documents/healthiva/apps/web/lib/avatar.ts):
  1. Trims whitespace and collapses multiple spaces.
  2. Strips leading honorific prefix (`Dr.` / `Dr `) via `stripHonorificPrefix()` when followed by the person's name (`"Dr. Amit Patel"` $\rightarrow$ `"Amit Patel"` $\rightarrow$ `"AP"`).
  3. Multi-word name: first letter of first word + first letter of last word (`"Mohit Vora"` $\rightarrow$ `"MV"`, `"Rahul Patel"` $\rightarrow$ `"RP"`).
  4. Single-word name: first letter (`"Mohit"` $\rightarrow$ `"M"`).
  5. Empty/missing name: falls back to first alphanumeric character of `email`, or `"U"`.

---

## 10. How Topbar & Profile Stay Synchronized

- Both `PortalTopbar` ([`apps/web/components/portal-topbar.tsx`](file:///c:/Users/Admin/Documents/healthiva/apps/web/components/portal-topbar.tsx)) and `/profile` ([`apps/web/app/profile/page.tsx`](file:///c:/Users/Admin/Documents/healthiva/apps/web/app/profile/page.tsx)) import `getInitials` from [`apps/web/lib/avatar.ts`](file:///c:/Users/Admin/Documents/healthiva/apps/web/lib/avatar.ts).
- When `PATCH /api/profile` succeeds on `/profile`, the page immediately calls `updateUserProfile({ full_name, mobile })` on `BranchContext` AND triggers `refreshBranches(true)` in the background.
- Both the Profile Header avatar/name and the Topbar avatar/name update instantaneously without requiring a browser reload.

---

## 11. Role-by-Role Behavior Matrix

| Persona | Role Display | Work Info Branch Access | Professional Information Section | Editable Fields |
| :--- | :--- | :--- | :--- | :--- |
| **Primary Owner** (`Mohit vora`) | `Owner` | `All authorized branches` | Hidden (`professional: null`) | `fullName`, `mobile`, own password |
| **Co-Owner / Administrator** (`Khushi patel`) | `Administrator` | `All authorized branches` | Hidden (`professional: null`) | `fullName`, `mobile`, own password |
| **Doctor** (`Doctor` role) | `Doctor` | Scoped branches (`1` or `N authorized branches`) | **Visible (Read-Only)**: `Specialty` & `Medical Registration Number` (`doctor_reg_no`) | `fullName`, `mobile`, own password |
| **Receptionist** (`Manshi sojitra`) | `Receptionist` | `2 authorized branches` | Hidden (`professional: null`) | `fullName`, `mobile`, own password |
| **Pharmacist** (`Pharmacist` role) | `Pharmacist` | Scoped branches | Hidden (`professional: null`) | `fullName`, `mobile`, own password |

---

## 12. Security Test Results (`SEC-1` – `SEC-13`)

| Test ID | Security Scenario | Expected | Actual | Status |
| :--- | :--- | :--- | :--- | :--- |
| `SEC-1` | Unauthenticated `GET /api/profile` | `401 Unauthorized` | `HTTP 401` | ✅ PASS |
| `SEC-2` | Authenticated `GET /api/profile` returns own profile & zero sensitive internal IDs | `200 OK`, no leaked keys | `HTTP 200`, `email=mohitvora617@gmail.com` | ✅ PASS |
| `SEC-3` | Authenticated `PATCH /api/profile` updates `fullName` & `mobile` and recalculates initials (`MV` $\rightarrow$ `MS` $\rightarrow$ `MV`) | `200 OK` | `updatedInitials=MS`, `restoredInitials=MV` | ✅ PASS |
| `SEC-4` | Attempt to update another user's profile (`?userId=` or body `userId`) | `403 Forbidden` | `queryStatus=403, bodyStatus=403` | ✅ PASS |
| `SEC-5` | Attempt to modify `organization_id` | `403 Forbidden` | `HTTP 403` | ✅ PASS |
| `SEC-6` | Attempt to modify `role` / `role_id` | `403 Forbidden` | `HTTP 403` | ✅ PASS |
| `SEC-7` | Attempt to modify `membership_id` / `org_authority` / `status` | `403 Forbidden` | `HTTP 403` | ✅ PASS |
| `SEC-8` | Attempt to modify `default_clinic_id` / `branch_ids` | `403 Forbidden` | `HTTP 403` | ✅ PASS |
| `SEC-9` | Attempt to modify RBAC `permissions` | `403 Forbidden` | `HTTP 403` | ✅ PASS |
| `SEC-10` | Attempt to modify `doctor_reg_no` or `can_prescribe` | `403 Forbidden` | `HTTP 403` | ✅ PASS |
| `SEC-11` | Cross-tenant (`?organizationId=`) & cross-user (`?userId=`) `GET /api/profile` | `403 Forbidden` | `crossOrgStatus=403, crossUserStatus=403` | ✅ PASS |
| `SEC-12` | Attempt to modify `email` via `PATCH /api/profile` | `403 Forbidden` | `HTTP 403` | ✅ PASS |
| `SEC-13` | Authenticated password update via `supabase.auth.updateUser({ password })` | Succeeds & keeps session valid | `sessionValid=true, err1=none, err2=none` | ✅ PASS |

---

## 13. Browser / Real-Human Test Results (`BROWSER-1` – `BROWSER-9`)

| Test ID | Browser Scenario (Headless Google Chrome via CDP) | Result | Status |
| :--- | :--- | :--- | :--- |
| `BROWSER-1` | Topbar avatar renders shared 2-letter initials (`MV`) for `Mohit vora` | `hasMV=true` | ✅ PASS |
| `BROWSER-2` | Clicking topbar avatar opens menu with `Profile` (`/profile`) and `Sign Out` | `hasProfileLink=true, href=/profile, hasSignOut=true` | ✅ PASS |
| `BROWSER-3` | Profile Header renders `MV` avatar, `Mohit vora`, `Owner` badge, email, and `0` file/image upload inputs | `avatar=MV, role=Owner, fileInputs=0` | ✅ PASS |
| `BROWSER-4` | Personal Info: Email is `readOnly` with `Verified` badge; `[Save Changes]` is hidden when form is clean | `emailReadOnly=true, verifiedBadge=Verified, saveBtnVisible=false` | ✅ PASS |
| `BROWSER-5` | Work Info displays `Role=Owner`, `Organization=Helix care`, `BranchAccess=All authorized branches`, and hides Doctor section | `workRole=Owner, workOrg=Helix care, hasProfSection=false` | ✅ PASS |
| `BROWSER-6` | Live Name Edit in UI (`Mohit vora` $\rightarrow$ `Mohit Shah` $\rightarrow$ `Mohit vora`) reveals `[Save Changes]` and updates both Profile Header & Topbar avatar (`MV` $\rightarrow$ `MS` $\rightarrow$ `MV`) without reload | `dirtyBtnShown=true, headerAvatar=MS, topbarHasMS=true` | ✅ PASS |
| `BROWSER-7` | Security section `[Change Password]` button opens inline form with `#profile-new-password` and `#profile-confirm-password` | `hasNewPw=true, hasConfirmPw=true` | ✅ PASS |
| `BROWSER-8` | Responsive Mobile Layout (`375px` viewport width) has zero horizontal overflow | `scrollWidth=375, clientWidth=375` | ✅ PASS |
| `BROWSER-9` | Doctor Persona in Browser renders read-only `Professional Information` card with `Specialty` (`Cardiologist`) & `Medical Registration Number` (`GJ-MC-44210`) | `role=Doctor, specialty=Cardiologist, regNo=GJ-MC-44210` | ✅ PASS |

---

## 14. Avatar Initials Test Results (`AVATAR-1` – `AVATAR-6`)

| Test ID | Input | Expected Output | Actual Output | Status |
| :--- | :--- | :--- | :--- | :--- |
| `AVATAR-1` | `"Mohit Vora"` | `"MV"` | `"MV"` | ✅ PASS |
| `AVATAR-2` | `"Mohit"` | `"M"` | `"M"` | ✅ PASS |
| `AVATAR-3` | `"Rahul Patel"` | `"RP"` | `"RP"` | ✅ PASS |
| `AVATAR-4` | `"Dr. Amit Patel"` | `"AP"` | `"AP"` | ✅ PASS |
| `AVATAR-5` | `"  Mohit Vora  "` | `"MV"` | `"MV"` | ✅ PASS |
| `AVATAR-6` | `""` (with `mohit@example.com`) / `null` | `"M"` / `"U"` | `"M"` / `"U"` | ✅ PASS |

---

## 15. Responsive UI Verification

- Verified at Desktop (`1280×900`) and Mobile (`375×812`) viewports in Google Chrome (`BROWSER-8`).
- Grid columns cleanly stack from 2-column desktop layouts (`sm:grid-cols-2`) to 1-column mobile cards with `scrollWidth === clientWidth === 375px` (zero horizontal overflow).

---

## 16. Phase 1–4 Regression Verification (`REG-1` – `REG-7`)

| Test ID | Regression Area | Result | Status |
| :--- | :--- | :--- | :--- |
| `REG-1` | Centralized Authorization (`authorizeRequest` on `/api/branches`) | `unauth=401, auth=200` | ✅ PASS |
| `REG-2` | Tenant Isolation (Cross-tenant `targetOrganizationId` blocked with `403`) | `crossOrgStatus=403, scopedOrg=c2531bc8-cd5b-4b26-96ea-a6ae70b4a647` | ✅ PASS |
| `REG-3` | RBAC Enforcement (Receptionist blocked from `POST /api/staff` with `403`) | `HTTP 403` | ✅ PASS |
| `REG-4` | NMC Rule (Primary Owner without `doctor_reg_no` blocked from `visits.sign` with `403`) | `authorized=false, status=403` | ✅ PASS |
| `REG-5` | Branch Scope & MAIN Branch Protection (`PUT /api/branches` deactivating `MAIN` blocked with `400`) | `HTTP 400` | ✅ PASS |
| `REG-6` | Module Entitlement (`effectiveModules`, `configuredModules`, `entitlements` intact) | `effectiveModules={"reception":true,"billing":true,"pharmacy":false,"whatsapp_reminders":true}` | ✅ PASS |
| `REG-7` | Subscription Foundation (`planCode=trial_pro`, `subscriptionStatus=trialing`) | `planCode=trial_pro, subscriptionStatus=trialing` | ✅ PASS |

---

## 17. Explicit Architectural Confirmations

- ✓ **No profile picture upload was added**
- ✓ **No new profile table was created**
- ✓ **No duplicate RBAC/role logic was created**
- ✓ **No subscription/billing UI was added to Profile**
- ✓ **No staff/clinic settings controls were added to Profile**
- ✓ **`authorizeRequest()` was reused**
- ✓ **Existing `public.profiles` was reused**
- ✓ **Existing `BranchContext` was reused**
- ✓ **Shared `getInitials()` is used in both Topbar and Profile**
- ✓ **Doctor fields are read-only on `/profile`**
- ✓ **Phase 1–4 behavior remains intact**
