# Healthiva SaaS Architecture, Security Audit & Development Memory Rules

This rule document formalizes the full architectural specification, security audit findings, database schema guidelines, and implementation roadmap from the **Healthiva SaaS Architecture Deep Research & Project Audit Report (September 2026)**.

---

## Key Governance & Architectural Principles

### 1. Existing Foundation to PRESERVE (KEEP IT)
- **3-Tier Governance Hierarchy**: Primary Owner $\rightarrow$ Co-Owner / Administrator $\rightarrow$ Operational Staff.
- **11-Key Canonical Permission Model**: Defined in `apps/web/lib/permissions.ts`.
- **NMC Medical Prescribing Invariant**: `visits.sign` requires `can_prescribe = true` AND `profiles.doctor_reg_no`.
- **Branch Scoping Model**: `clinics` table + `membership_clinic_scopes`.

### 2. The 4-Layer Orthogonal Access Control Model
Do NOT flatten SaaS Plans into Roles/Permissions. Effective access is evaluated at runtime as:
$$\text{Effective Access} = \text{Subscription State} \cap \text{Org Entitlement} \cap \text{Enabled Clinic Module} \cap (\text{User Permission} \times \text{Branch Scope})$$

- **Modules** (`organization_settings.modules_json`): Voluntary workspace toggles (`reception`, `billing`, `pharmacy`, `whatsapp_reminders`) set by the Clinic Owner.
- **Entitlements**: Plan-based capacities (`max_branches`, `max_staff`, `rbac.custom_roles`) set by commercial subscription.
- **Effective Modules**: `effectiveModules[m] = entitled[m] && configured[m]`.

### 3. Free Trial & Read-Only Clinical Continuity
- **30-Day Free Trial**: Modeled as a real `public.subscriptions` record (`plan_code = 'trial_pro'`, `status = 'trialing'`, `trial_ends_at = now() + 30 days`).
- **Read-Only Mode on Expiry**: When subscription/trial expires, NEVER block login or GET/export of clinical data (DPDP Act 2023 & MoHFW EHR Standards 2016). Block operational writes (`POST/PUT/DELETE`) with `HTTP 402 Payment Required`.

### 4. 9-Stage Server-Side Authorization Pipeline (`authorizeRequest`)
1. **Authentication**: JWT verification via `supabase.auth.getUser(token)` $\rightarrow$ `401`.
2. **Active Membership Resolution**: `memberships.status !== 'suspended'` $\rightarrow$ `403`.
3. **Subscription Lifecycle Gate**: Check `subscriptions.status` (Write vs. Read) $\rightarrow$ `402 Read-Only Mode`.
4. **Commercial Entitlement Gate**: `entitlements.features[requiredFeature]` $\rightarrow$ `402 Upgrade Required`.
5. **Enabled Clinic Module Gate**: `effectiveModules[requiredModule] === true` $\rightarrow$ `403 Module Disabled`.
6. **Authority & Role Permission Gate**: `org_authority` or `effectivePermissions.includes(...)` $\rightarrow$ `403 Forbidden`.
7. **NMC Prescribing Invariant**: `can_prescribe === true && doctor_reg_no` $\rightarrow$ `403 NMC Reg No Required`.
8. **Branch Scope Gate**: `clinic_id` in `membership_clinic_scopes` & `is_active === true` $\rightarrow$ `403 Out of Branch Scope`.
9. **Resource Limit Gate**: `COUNT(*) < limit` $\rightarrow$ `402 Quota Reached`.

---

## Audit Vulnerabilities to Patch
1. **Unprotected Settings Endpoints**: `POST /api/organization-settings` and `/upload-logo` must require Owner/Admin (`org.manage`).
2. **Staff Invite Token Leak**: `GET /api/staff` must be restricted to Owner/Admin (`staff.manage`).
3. **Primary Owner NMC Bypass**: Ensure Primary Owner cannot bypass `doctor_reg_no` check for `visits.sign`.
4. **Missing `modules_json` in `/api/branches`**: Expose `effectiveModules` in `GET /api/branches` and `BranchProvider`.
5. **Unprotected Portal Pages**: Wrap `/doctor`, `/reception`, `/pharmacy` in `<PortalRouteGuard>`.
6. **Server-Side MAIN Branch Protection**: Prevent deactivating `MAIN` branch via direct `PUT /api/branches`.

---

## Database Architecture Guidelines
- **Tenant Scope vs. Branch Scope**: Every clinical table (`patients`, `visits`, `queue`, `prescriptions`, `invoices`, `inventory`) MUST have both `organization_id` (Tenant) AND `clinic_id` (Branch).
- **Relational Tables**:
  - `public.plans` (`code`, `features_json`, `limits_json`)
  - `public.subscriptions` (`organization_id`, `plan_code`, `status`, `trial_starts_at`, `trial_ends_at`, `custom_entitlements_json`)
  - `public.organization_usage` (`organization_id`, `period_month`, `whatsapp_sent_count`, `sms_sent_count`)
  - `public.audit_logs` (`id`, `organization_id`, `actor_user_id`, `action`, `entity_type`, `entity_id`, `metadata_json`, `created_at`)

---

## 10-Step Development Order
1. Fix immediate security & governance bugs in existing Settings APIs.
2. Define canonical catalog (Plan, Feature, Limit, Module) in `apps/web/lib/permissions.ts`.
3. Create `plans`, `subscriptions`, and `organization_usage` DB schema.
4. Build `authorizeRequest()` centralized server authorization guard.
5. Wire `effectiveModules`, `subscription`, and `entitlements` into `/api/branches` and `BranchProvider`.
6. Enforce Branch, Staff & Custom Role quotas in Settings APIs.
7. Add Trial Countdown Badge & Read-Only Clinical Continuity Banner.
8. Build Core Clinical Tables & APIs (`patients`, `queue`, `visits`, `prescriptions`, `invoices`, `inventory`).
9. Implement Downgrade Resolution Wizard & `audit_logs`.
10. Integrate Payment Gateway (Razorpay/Stripe) & Webhooks.
