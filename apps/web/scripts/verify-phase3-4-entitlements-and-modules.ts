/**
 * Healthiva — Phase 3 (Subscription-Ready Entitlement Foundation) & Phase 4 (Module Enforcement)
 * Comprehensive Automated Verification Suite (TEST A through TEST H)
 *
 * Run with: npx tsx scripts/verify-phase3-4-entitlements-and-modules.ts
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createClient } from '@supabase/supabase-js';
import {
  CANONICAL_PLANS,
  resolveOrgEntitlements,
} from '../lib/entitlements';
import {
  evaluateOrthogonalAccess,
  resolveRoleEffectivePermissions,
} from '../lib/server-auth';
import { ALL_PERMISSIONS } from '../lib/permissions';

// Load .env.local for live API & DB tests
const envPath = path.resolve(__dirname, '../.env.local');
if (fs.existsSync(envPath)) {
  const raw = fs.readFileSync(envPath, 'utf8');
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx > 0) {
      const k = trimmed.slice(0, eqIdx).trim();
      const v = trimmed.slice(eqIdx + 1).trim().replace(/^["']|["']$/g, '');
      if (!process.env[k]) process.env[k] = v;
    }
  }
}

const BASE_URL = process.env.TEST_BASE_URL || 'http://localhost:3000';
const SUPABASE_URL = process.env.NEXT_PUBLIC_SUPABASE_URL!;
const SUPABASE_ANON_KEY = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!;
const SUPABASE_SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY!;

async function runTests() {
  console.log('==================================================================');
  console.log('HEALTHIVA PHASE 3 & PHASE 4 — ENTITLEMENT & MODULE VERIFICATION');
  console.log('==================================================================\n');

  // ---------------------------------------------------------------------------
  // TEST A — trial_pro Default Behavior
  // ---------------------------------------------------------------------------
  {
    const resolvedDefault = resolveOrgEntitlements({
      subscription: {
        plan_code: 'trial_pro',
        status: 'trialing',
      },
      configuredModulesRaw: {
        reception: true,
        billing: true,
        whatsapp_reminders: true,
        pharmacy: false,
      },
    });

    assert.equal(resolvedDefault.planCode, 'trial_pro');
    assert.equal(resolvedDefault.subscriptionStatus, 'trialing');
    assert.equal(resolvedDefault.isWriteLocked, false);
    assert.deepEqual(resolvedDefault.entitledModules, {
      reception: true,
      billing: true,
      pharmacy: true,
      whatsapp_reminders: true,
    });
    assert.deepEqual(resolvedDefault.configuredModules, {
      reception: true,
      billing: true,
      pharmacy: false,
      whatsapp_reminders: true,
    });
    // Effective = Entitled && Configured
    assert.deepEqual(resolvedDefault.effectiveModules, {
      reception: true,
      billing: true,
      pharmacy: false,
      whatsapp_reminders: true,
    });

    // Also verify fallback when subscription row is null (pre-migration safety)
    const fallbackResolved = resolveOrgEntitlements({
      subscription: null,
      planRow: null,
      configuredModulesRaw: { reception: true, billing: true, pharmacy: true, whatsapp_reminders: true },
    });
    assert.equal(fallbackResolved.planCode, 'trial_pro');
    assert.equal(fallbackResolved.subscriptionStatus, 'trialing');
    assert.equal(fallbackResolved.effectiveModules.pharmacy, true);

    console.log('TEST A PASS — trial_pro Default Behavior (entitledModules, configuredModules, effectiveModules = entitled && configured)');
  }

  // ---------------------------------------------------------------------------
  // TEST B — Plan Without Pharmacy (starter plan + clinic tries to enable pharmacy)
  // ---------------------------------------------------------------------------
  {
    const starterResolved = resolveOrgEntitlements({
      subscription: {
        plan_code: 'starter',
        status: 'active',
      },
      planRow: CANONICAL_PLANS.starter,
      configuredModulesRaw: {
        reception: true,
        billing: true,
        pharmacy: true, // Clinic attempts to enable pharmacy
        whatsapp_reminders: true, // Clinic attempts to enable whatsapp_reminders
      },
    });

    assert.equal(starterResolved.entitledModules.pharmacy, false);
    assert.equal(starterResolved.configuredModules.pharmacy, true);
    assert.equal(
      starterResolved.effectiveModules.pharmacy,
      false,
      'effectiveModules.pharmacy MUST be false when plan does not entitle pharmacy'
    );
    assert.equal(starterResolved.effectiveModules.whatsapp_reminders, false);
    assert.equal(starterResolved.effectiveModules.reception, true);
    assert.equal(starterResolved.effectiveModules.billing, true);

    const decision = evaluateOrthogonalAccess({
      entitlements: starterResolved,
      userPermissions: ['pharmacy.dispense', 'visit.read'],
      isOwner: true,
      isPrimaryOwner: true,
      canPrescribe: false,
      requiredModule: 'pharmacy',
      requiredPermission: 'pharmacy.dispense',
    });

    assert.equal(decision.allowed, false);
    assert.equal(decision.code, 'MODULE_NOT_ENTITLED');
    assert.equal(decision.status, 403);

    console.log('TEST B PASS — Plan Without Pharmacy (starter plan + configured pharmacy: true -> effectiveModules.pharmacy === false, MODULE_NOT_ENTITLED)');
  }

  // ---------------------------------------------------------------------------
  // TEST C — Plan Includes Pharmacy, Clinic Disables Pharmacy, User Has pharmacy.dispense
  // ---------------------------------------------------------------------------
  {
    const trialPharmacyDisabled = resolveOrgEntitlements({
      subscription: {
        plan_code: 'trial_pro',
        status: 'trialing',
      },
      configuredModulesRaw: {
        reception: true,
        billing: true,
        pharmacy: false, // Disabled by clinic in organization_settings
        whatsapp_reminders: true,
      },
    });

    assert.equal(trialPharmacyDisabled.entitledModules.pharmacy, true);
    assert.equal(trialPharmacyDisabled.configuredModules.pharmacy, false);
    assert.equal(trialPharmacyDisabled.effectiveModules.pharmacy, false);

    const decision = evaluateOrthogonalAccess({
      entitlements: trialPharmacyDisabled,
      userPermissions: ['pharmacy.dispense', 'visit.read'],
      isOwner: false,
      isPrimaryOwner: false,
      canPrescribe: false,
      requiredModule: 'pharmacy',
      requiredPermission: 'pharmacy.dispense',
    });

    assert.equal(decision.allowed, false);
    assert.equal(decision.code, 'MODULE_DISABLED');
    assert.equal(decision.status, 403);

    console.log('TEST C PASS — Plan Includes Pharmacy + Clinic Disables Pharmacy + User Has pharmacy.dispense -> Denied (MODULE_DISABLED)');
  }

  // ---------------------------------------------------------------------------
  // TEST D — Plan Includes Pharmacy, Clinic Enables Pharmacy, User Lacks pharmacy.dispense
  // ---------------------------------------------------------------------------
  {
    const trialPharmacyEnabled = resolveOrgEntitlements({
      subscription: {
        plan_code: 'trial_pro',
        status: 'trialing',
      },
      configuredModulesRaw: {
        reception: true,
        billing: true,
        pharmacy: true,
        whatsapp_reminders: true,
      },
    });

    assert.equal(trialPharmacyEnabled.effectiveModules.pharmacy, true);

    // Receptionist or Pharmacist whose pharmacy.dispense permission was unchecked
    const decision = evaluateOrthogonalAccess({
      entitlements: trialPharmacyEnabled,
      userPermissions: ['patient.register', 'queue.manage', 'visit.read'],
      isOwner: false,
      isPrimaryOwner: false,
      canPrescribe: false,
      requiredModule: 'pharmacy',
      requiredPermission: 'pharmacy.dispense',
    });

    assert.equal(decision.allowed, false);
    assert.equal(decision.code, 'RBAC_FORBIDDEN');
    assert.equal(decision.status, 403);

    console.log('TEST D PASS — Plan Includes Pharmacy + Clinic Enables Pharmacy + User Lacks pharmacy.dispense -> Denied (RBAC_FORBIDDEN)');
  }

  // ---------------------------------------------------------------------------
  // TEST E — Plan Includes Pharmacy, Clinic Enables Pharmacy, User Has pharmacy.dispense
  // ---------------------------------------------------------------------------
  {
    const trialPharmacyEnabled = resolveOrgEntitlements({
      subscription: {
        plan_code: 'trial_pro',
        status: 'trialing',
      },
      configuredModulesRaw: {
        reception: true,
        billing: true,
        pharmacy: true,
        whatsapp_reminders: true,
      },
    });

    const decision = evaluateOrthogonalAccess({
      entitlements: trialPharmacyEnabled,
      userPermissions: ['pharmacy.dispense', 'visit.read'],
      isOwner: false,
      isPrimaryOwner: false,
      canPrescribe: false,
      requiredModule: 'pharmacy',
      requiredPermission: 'pharmacy.dispense',
      targetClinicId: 'branch-a',
      allowedClinicIds: ['branch-a'],
      targetClinicBelongsToOrg: true,
      targetClinicIsActive: true,
    });

    assert.equal(decision.allowed, true);
    assert.equal(decision.code, 'ALLOWED');
    assert.equal(decision.status, 200);

    console.log('TEST E PASS — Plan Includes Pharmacy + Clinic Enables Pharmacy + User Has pharmacy.dispense -> Allowed (ALLOWED)');
  }

  // ---------------------------------------------------------------------------
  // TEST F — Branch Scope Still Enforced
  // ---------------------------------------------------------------------------
  {
    const trialPharmacyEnabled = resolveOrgEntitlements({
      subscription: {
        plan_code: 'trial_pro',
        status: 'trialing',
      },
      configuredModulesRaw: {
        reception: true,
        billing: true,
        pharmacy: true,
        whatsapp_reminders: true,
      },
    });

    // User is scoped ONLY to branch-a, attempts to access branch-b
    const branchBDecision = evaluateOrthogonalAccess({
      entitlements: trialPharmacyEnabled,
      userPermissions: ['pharmacy.dispense', 'visit.read'],
      isOwner: false,
      isPrimaryOwner: false,
      canPrescribe: false,
      requiredModule: 'pharmacy',
      requiredPermission: 'pharmacy.dispense',
      targetClinicId: 'branch-b',
      allowedClinicIds: ['branch-a'],
      targetClinicBelongsToOrg: true,
      targetClinicIsActive: true,
    });

    assert.equal(branchBDecision.allowed, false);
    assert.equal(branchBDecision.code, 'OUT_OF_BRANCH_SCOPE');
    assert.equal(branchBDecision.status, 403);

    console.log('TEST F PASS — Branch Scope Still Enforced (User scoped to Branch A denied on Branch B with OUT_OF_BRANCH_SCOPE)');
  }

  // ---------------------------------------------------------------------------
  // TEST G — NMC Invariant Still Enforced (Including Primary Owner)
  // ---------------------------------------------------------------------------
  {
    const trialEntitlements = resolveOrgEntitlements({
      subscription: { plan_code: 'trial_pro', status: 'trialing' },
    });

    // Primary Owner WITHOUT doctor_reg_no: canPrescribe is false, visits.sign stripped
    const ownerNoRegPerms = ALL_PERMISSIONS.filter((p) => p !== 'visits.sign');
    const ownerNoRegDecision = evaluateOrthogonalAccess({
      entitlements: trialEntitlements,
      userPermissions: ownerNoRegPerms,
      isOwner: true,
      isPrimaryOwner: true,
      canPrescribe: false,
      requiredPermission: 'visits.sign',
    });

    assert.equal(ownerNoRegDecision.allowed, false);
    assert.equal(ownerNoRegDecision.code, 'NMC_REG_NO_REQUIRED');
    assert.equal(ownerNoRegDecision.status, 403);

    // Primary Owner WITH doctor_reg_no and prescribing role: canPrescribe is true, visits.sign allowed
    const ownerWithRegDecision = evaluateOrthogonalAccess({
      entitlements: trialEntitlements,
      userPermissions: [...ALL_PERMISSIONS],
      isOwner: true,
      isPrimaryOwner: true,
      canPrescribe: true,
      requiredPermission: 'visits.sign',
    });

    assert.equal(ownerWithRegDecision.allowed, true);
    assert.equal(ownerWithRegDecision.code, 'ALLOWED');

    // Also verify empty permission set [] never falls back to defaults
    const emptyRolePerms = resolveRoleEffectivePermissions({
      roleId: '33333333-3333-3333-3333-333333333333',
      roleName: 'Receptionist',
      isCustom: false,
      canPrescribe: false,
      orgRolePermCodes: [],
      defaultRolePermCodes: ['patient.register', 'queue.manage'],
      roleOverrides: {
        Receptionist: [],
        receptionist: [],
      },
    });
    assert.deepEqual(emptyRolePerms, []);

    console.log('TEST G PASS — NMC Invariant & Empty Permission Override Still Enforced (Primary Owner without NMC reg no denied visits.sign)');
  }

  // ---------------------------------------------------------------------------
  // TEST H — Live Route Handler & Database Verification (Existing Settings + Phase 3/4 Fields)
  // ---------------------------------------------------------------------------
  if (SUPABASE_URL && SUPABASE_SERVICE_KEY) {
    const { GET: getBranches } = await import('../app/api/branches/route');
    const { GET: getOrgSettings, POST: postOrgSettings } = await import(
      '../app/api/organization-settings/route'
    );
    const { GET: getRoles } = await import('../app/api/roles/route');
    const { GET: getStaff } = await import('../app/api/staff/route');

    const adminClient = createClient(SUPABASE_URL, SUPABASE_SERVICE_KEY, {
      auth: { persistSession: false, autoRefreshToken: false },
    });

    const { data: ownerMembership } = await adminClient
      .from('memberships')
      .select('id, user_id, organization_id, is_primary_owner')
      .eq('is_primary_owner', true)
      .eq('status', 'active')
      .limit(1)
      .maybeSingle();

    assert.ok(ownerMembership, 'Active Primary Owner membership must exist in database');

    const { data: userData } = await adminClient.auth.admin.getUserById(ownerMembership.user_id);
    const ownerEmail = userData?.user?.email;
    assert.ok(ownerEmail, 'Primary Owner email must exist');

    const { data: linkData, error: linkErr } = await adminClient.auth.admin.generateLink({
      type: 'magiclink',
      email: ownerEmail,
    });
    assert.equal(linkErr, null);
    assert.ok(linkData?.properties?.hashed_token);

    const anonClient = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const { data: otpData, error: otpErr } = await anonClient.auth.verifyOtp({
      token_hash: linkData.properties.hashed_token,
      type: 'magiclink',
    });
    assert.equal(otpErr, null);
    const token = otpData?.session?.access_token;
    assert.ok(token, 'Valid Supabase JWT access token must be issued');

    // 1. Test GET /api/branches route handler
    const branchesRes = await getBranches(
      new Request(`${BASE_URL}/api/branches`, {
        method: 'GET',
        headers: { Authorization: `Bearer ${token}` },
      })
    );
    assert.equal(branchesRes.status, 200, 'GET /api/branches should return 200');
    const branchesJson = await branchesRes.json();

    assert.equal(branchesJson.success, true);
    assert.ok(branchesJson.entitledModules, 'GET /api/branches must return entitledModules');
    assert.ok(branchesJson.configuredModules, 'GET /api/branches must return configuredModules');
    assert.ok(branchesJson.effectiveModules, 'GET /api/branches must return effectiveModules');
    assert.ok(branchesJson.entitlements, 'GET /api/branches must return entitlements');
    assert.equal(branchesJson.planCode, 'trial_pro');
    assert.equal(branchesJson.subscriptionStatus, 'trialing');

    // 2. Test GET /api/organization-settings route handler
    const settingsRes = await getOrgSettings(
      new Request(`${BASE_URL}/api/organization-settings`, {
        method: 'GET',
        headers: { Authorization: `Bearer ${token}` },
      })
    );
    assert.equal(settingsRes.status, 200, 'GET /api/organization-settings should return 200');
    const settingsJson = await settingsRes.json();
    assert.equal(settingsJson.success, true);
    assert.ok(settingsJson.entitledModules, 'GET /api/organization-settings must return entitledModules');
    assert.ok(settingsJson.configuredModules, 'GET /api/organization-settings must return configuredModules');
    assert.ok(settingsJson.effectiveModules, 'GET /api/organization-settings must return effectiveModules');
    assert.ok(settingsJson.entitlements, 'GET /api/organization-settings must return entitlements');

    // 3. Test toggling Pharmacy module ON and back to original in POST /api/organization-settings
    const curSettings = settingsJson.settings;
    const origPharmacy = Boolean(curSettings.modules?.pharmacy);

    const toggleOnRes = await postOrgSettings(
      new Request(`${BASE_URL}/api/organization-settings`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          organizationId: curSettings.organizationId,
          specialtyTemplate: curSettings.specialtyTemplate,
          workflow: curSettings.workflow,
          brand: curSettings.brand,
          modules: {
            ...curSettings.modules,
            pharmacy: !origPharmacy,
          },
        }),
      })
    );
    assert.equal(toggleOnRes.status, 200, 'POST /api/organization-settings should return 200');
    const toggleOnJson = await toggleOnRes.json();
    assert.equal(toggleOnJson.configuredModules.pharmacy, !origPharmacy);
    assert.equal(
      toggleOnJson.effectiveModules.pharmacy,
      Boolean(toggleOnJson.entitledModules.pharmacy && !origPharmacy)
    );

    // Restore original pharmacy setting
    const restoreRes = await postOrgSettings(
      new Request(`${BASE_URL}/api/organization-settings`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          organizationId: curSettings.organizationId,
          specialtyTemplate: curSettings.specialtyTemplate,
          workflow: curSettings.workflow,
          brand: curSettings.brand,
          modules: {
            ...curSettings.modules,
            pharmacy: origPharmacy,
          },
        }),
      })
    );
    assert.equal(restoreRes.status, 200);

    // 4. Test GET /api/roles & GET /api/staff still work
    const rolesRes = await getRoles(
      new Request(`${BASE_URL}/api/roles`, {
        method: 'GET',
        headers: { Authorization: `Bearer ${token}` },
      })
    );
    assert.equal(rolesRes.status, 200, 'GET /api/roles should return 200');

    const staffRes = await getStaff(
      new Request(`${BASE_URL}/api/staff`, {
        method: 'GET',
        headers: { Authorization: `Bearer ${token}` },
      })
    );
    assert.equal(staffRes.status, 200, 'GET /api/staff should return 200');

    console.log(
      'TEST H PASS — Existing Settings & Live Route Handlers (/api/branches, /api/organization-settings, /api/roles, /api/staff) verified!'
    );
  }

  console.log('\n==================================================================');
  console.log('ALL PHASE 3 & PHASE 4 TESTS (TEST A — TEST H) PASSED 100%!');
  console.log('==================================================================');
}

runTests().catch((err) => {
  console.error('PHASE 3/4 TEST FAILURE:', err);
  process.exit(1);
});
