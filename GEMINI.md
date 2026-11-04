# Healthiva — Permanent Architectural Rules & Governance Guidelines

This document contains the authoritative SaaS architecture, security invariants, RBAC/RLS rules, and memory context for the **Healthiva Clinic Management SaaS** project (`C:\Users\Admin\Documents\healthiva`).

---

## 1. Core Architectural Paradigm: 4-Layer Orthogonal Access Model

Effective access in Healthiva MUST be evaluated as the runtime intersection of 4 independent dimensions plus a quota check:

$$\text{Effective Access} = \text{Subscription State} \cap \text{Org Entitlement} \cap \text{Enabled Clinic Module} \cap (\text{User Permission} \times \text{Branch Scope})$$

### Rules:
1. **Do NOT flatten SaaS Plans into Roles/Permissions.**
2. **Do NOT model Modules as owners of Roles or Permissions.** Roles (e.g., Receptionist, Doctor) span across multiple modules (`reception`, `billing`, core OPD).
3. **Module Toggles vs. Entitlements**:
   - `organization_settings.modules_json` contains voluntary workspace toggles (`reception`, `billing`, `pharmacy`, `whatsapp_reminders`) configurable by the Clinic Owner.
   - Commercial entitlements (`max_branches`, `max_staff`, `rbac.custom_roles`) are governed strictly by the active Subscription Plan.
   - Effective modules are computed at runtime: `effectiveModules[m] = entitled[m] && configured[m]`.

---

## 2. 30-Day Free Trial & Read-Only Clinical Continuity

1. **No `if (is_trial) return true` Bypasses**: Free trials MUST be represented as a real `public.subscriptions` record (`plan_code = 'trial_pro'`, `status = 'trialing'`, `trial_ends_at = now() + 30 days`).
2. **Read-Only Clinical Continuity Mode**: When a trial or subscription expires (`expired` / `cancelled`), **NEVER block login or read access (GET/export)** to existing patient records, medical histories, or past invoices (India DPDP Act 2023 & MoHFW EHR Standards 2016 compliance).
3. **Write Locking on Expiry**: Expired clinics return `HTTP 402 Payment Required` on operational creation endpoints (`POST /PUT /DELETE` on patients, queue, visits, Rx, invoices).

---

## 3. Centralized Server Authorization Pipeline (`authorizeRequest`)

Every operational API route must pass through the 9-stage server authorization guard:

1. **Authentication**: Verify Bearer JWT via `supabase.auth.getUser(token)` $\rightarrow$ `401 Unauthorized`.
2. **Active Membership Resolution**: Resolve `memberships` row, verify `status !== 'suspended'` $\rightarrow$ `403 Account Suspended`.
3. **Subscription Lifecycle Gate**: Check `subscriptions.status`. If `expired` / `cancelled` and request is a Write, block write while allowing GET/Export/Billing $\rightarrow$ `402 Read-Only Mode`.
4. **Commercial Entitlement Gate**: Verify `entitlements.features[requiredFeature] === true` $\rightarrow$ `402 Upgrade Required`.
5. **Enabled Clinic Module Gate**: Verify `effectiveModules[requiredModule] === true` in `organization_settings.modules_json` $\rightarrow$ `403 Module Disabled`.
6. **Authority & Role Permission Gate**: Verify `org_authority` (for owner routes) or `effectivePermissions.includes(requiredPermission)` $\rightarrow$ `403 Forbidden`.
7. **NMC Clinical Prescribing Invariant**: If action is `visits.sign`, verify `can_prescribe === true` AND `Boolean(profile.doctor_reg_no)` (APPLIES TO ALL USERS INCLUDING PRIMARY OWNER) $\rightarrow$ `403 NMC Reg No Required`.
8. **Branch Scope Gate**: Verify target `clinic_id` belongs to `organization_id`, `is_active === true` (for writes), and is in user's `membership_clinic_scopes` $\rightarrow$ `403 Out of Branch Scope`.
9. **Resource Limit / Quota Gate**: Verify live `COUNT(*) < limit` for `max_branches`, `max_staff`, `whatsapp_monthly_quota` $\rightarrow$ `402 Quota Reached`.

---

## 4. Invariants & Security Mandates

- **NMC Prescribing Invariant**: `visits.sign` ALWAYS requires `can_prescribe = true` AND a valid non-empty `profiles.doctor_reg_no`. Primary Owners CANNOT bypass this.
- **MAIN Branch Protection**: The `MAIN` branch (`code === 'MAIN'`) can NEVER be deactivated or deleted. There must always be at least 1 active branch.
- **Service Role Key Restriction**: Avoid using `SUPABASE_SERVICE_ROLE_KEY` for regular user queries. Use user-scoped Supabase client with forwarded JWT so PostgreSQL RLS enforces `organization_id` isolation automatically.
- **No Hard Deletes on Downgrade**: Downgrading a plan or expiring a trial soft-locks excess branches/staff (`status = 'suspended'`, `is_active = false`), preserving foreign keys and historical records 100%.

---

## 5. Schema & Multi-Tenancy Design

- **Tenant vs. Branch Scope**:
  - SaaS Tenant = `organizations` (`organization_id`).
  - Physical Branch = `clinics` (`clinics.organization_id`).
  - Clinical tables (`patients`, `visits`, `queue`, `prescriptions`, `invoices`, `inventory`) MUST contain BOTH `organization_id` (for tenant isolation & cross-branch medical history) AND `clinic_id` (for branch-level queueing & cash desk).

---

## 6. Implementation Order Roadmap

1. **Step 1**: Fix immediate security gaps in Settings APIs (`/api/organization-settings`, `/upload-logo`, `/api/staff`, `/reset-password`, server-side `MAIN` branch protection).
2. **Step 2**: Define canonical Feature, Limit & Module catalog in `apps/web/lib/permissions.ts`.
3. **Step 3**: Create `public.plans`, `public.subscriptions`, and `public.organization_usage` database schema.
4. **Step 4**: Build `authorizeRequest()` centralized authorization guard.
5. **Step 5**: Wire `effectiveModules`, `subscription`, and `entitlements` into `/api/branches` and `BranchProvider`.
6. **Step 6**: Enforce Branch, Staff, and Custom Role quotas in APIs.
7. **Step 7**: Add Trial Countdown Badge & Read-Only Clinical Continuity Banner.
8. **Step 8**: Build Core Clinical Tables & APIs (`patients`, `queue`, `visits`, `prescriptions`, `invoices`, `inventory`) with `organization_id` + `clinic_id`.
9. **Step 9**: Implement Downgrade Resolution Wizard & `audit_logs`.
10. **Step 10**: Integrate Payment Gateway (Razorpay/Stripe) & Webhooks.

---

## 7. Clinic OS Master Blueprint Foundations

1. **Product Positioning ("Clinic Assistant + Paper Companion")**:
   - Built for 1–3 doctor OPD clinics (Surat-first, India).
   - Patient keeps their physical paper file; doctors can continue handwriting or use fast structured digital Rx; Clinic OS powers Reception, Token Queue, Billing, Follow-up Reminders, and optional In-House Pharmacy.
2. **Per-Organization Medicine Master (`medicine_master`)**:
   - Scoped to `organization_id` (and optional `clinic_id`), managed by the clinic's own pharmacy via single-item form or CSV/Excel bulk import (`brand_name`, `generic_name`, `strength`, `dosage_form`, `default_dosage`, `stock_qty`, `low_stock_threshold`, `unit_price_paise`).
   - Doctors only see their clinic's stocked medicines during prescribing, with real-time stock badges.
3. **Phone Appointment Booking vs. Walk-In Visits**:
   - Future phone/WhatsApp bookings are stored in `appointments` (`scheduled`, `confirmed`, `checked_in`, `cancelled`, `no_show`) with light patient creation on phone call and evening-before WhatsApp reminders.
   - Only when the patient physically arrives and clicks **Check In** does the appointment convert into a live `visit` + `queue_entry` token.

---

## 8. Phase 4.5 — Profile & Account Foundation (`/profile` & `/api/profile`)

- **Scope**: Personal identity & account settings ("Who am I in Healthiva?").
- **Editable in `public.profiles`**: `full_name`, `phone`, `email` (synced with `auth.users`), and `doctor_reg_no` (only when `can_prescribe` or doctor/owner role applies).
- **Read-Only Work Information**: Resolved strictly from `authorizeRequest()` (`roleDisplay`, `organizationName`, `currentBranch`, `memberSince`, `branchAccessMode`, `authorizedBranches`). Never accepts `organization_id` or role claims from the client.
- **Clinical Prescribing Readiness Card**: Displays `Ready to sign prescriptions` (`can_prescribe && Boolean(doctor_reg_no)`) vs. `Action required: NMC Registration Number missing`.

---

## 9. Phase 5 — Dynamic & Custom Form Field Engine (Revision 3.1)

1. **Hybrid Relational + Versioned JSONB Architecture**:
   - Core operational columns (`id`, `organization_id`, `clinic_id`, `full_name`, `mobile`, `email`, `gender`, `date_of_birth`, `address`, `status`, timestamps) remain first-class SQL columns.
   - Custom fields are stored in `custom_fields JSONB NOT NULL DEFAULT '{}'::jsonb` alongside `form_version_id UUID REFERENCES public.form_version_snapshots(id) ON DELETE RESTRICT`.
   - **V1 Supported Entities Only**: `patient` (`public.patients`), `appointment` (`public.appointments`), and `encounter` (`public.encounters`).
2. **4 Core Form Engine Tables (`Migration 13`)**:
   - `public.form_definitions`: Container per `(organization_id, entity_type, form_key)` with `status` (`'draft' | 'published' | 'archived'`), `current_version_id`, and `current_version_number`.
   - `public.form_field_definitions`: Draft base fields (`field_key`, `label`, `description`, `field_type` across 14 types: `text`, `long_text`, `number`, `decimal`, `date`, `datetime`, `time`, `boolean`, `single_select`, `multi_select`, `phone`, `email`, `url`, `currency`; `widget_type`: `default`, `switch`, `checkbox`, `yes_no_pill`, `dropdown`, `radio`; `options`: `[{ id, label }]`; `validation_rules`; `is_required`; `is_searchable`; `is_active`; `display_order`). Soft-archived via `is_active = false` (never hard-deleted).
   - `public.form_field_branch_overrides`: Per-branch (`clinic_id`) overrides (`is_hidden`, `is_required_override`, `display_order_override`, `custom_label`, `custom_placeholder`).
   - `public.form_version_snapshots`: Immutable published snapshots containing both `base_schema` (JSONB array) and `branch_schemas` (JSONB map `{ [clinic_id]: ResolvedFieldSchema[] }`). Protected by PostgreSQL trigger `trg_prevent_snapshot_update` (`prevent_snapshot_mutation()`) which blocks any `UPDATE` or `DELETE`.
3. **Historical Branch-Override Versioning (Revision 3.1 Invariant)**:
   - At publish time, `publishFormVersionSnapshot()` (`apps/web/lib/services/form-service.ts`) pre-compiles and freezes `branch_schemas` for every clinic in the organization inside `form_version_snapshots`.
   - Historical records with a `form_version_id` are resolved via `resolveHistoricalFormSchema()`, which reads `snapshot.branch_schemas[clinicId]` (falling back to `snapshot.base_schema`), guaranteeing that subsequent draft edits or later branch overrides never alter historical clinical records.
4. **Central Validator & Anti-Collision Rules (`apps/web/lib/validation/custom-fields.ts`)**:
   - `RESERVED_FIELD_KEYS` blocks collisions with core relational columns (`id`, `organization_id`, `clinic_id`, `full_name`, `mobile`, `phone`, `email`, `gender`, `date_of_birth`, `address`, `status`, `custom_fields`, `form_version_id`, etc.).
   - `validateCustomFieldsPayload()` strips unknown keys (`droppedKeys`), drops branch-hidden fields (`is_hidden`), enforces required/min/max/length/pattern rules, validates `single_select` / `multi_select` against option IDs (`opt_*`), and normalizes `phone` fields to strict E.164 (`+91...`) via `normalizePhoneNumber()`.
5. **Commercial Plan Quotas (`verifyCustomFieldEntitlement` in `apps/web/lib/entitlements.ts`)**:
   - Active custom fields per entity are capped by plan (`starter`: 3, `growth`: 15, `multi_branch`: 50, `trial_pro`: 50) and blocked when `isWriteLocked === true`.
6. **APIs, Form Builder UI & Renderer**:
   - APIs: `GET/POST/DELETE /api/forms`, `POST /api/forms/publish`, `POST /api/forms/overrides` (all guarded by `authorizeRequest(request, { requiredPermission: 'org.manage' })`).
   - UI: `/settings/fields` (`apps/web/app/settings/fields/page.tsx`) with entity tabs (`patient`, `appointment`, `encounter`), quota badge, Add/Edit Field modal, Branch Override drawer, and in-app Archive & Publish modals.
   - Renderer: `<DynamicFormRenderer />` (`apps/web/components/forms/dynamic-form-renderer.tsx`) for rendering resolved active or historical schemas across all 14 field types and custom widgets.

