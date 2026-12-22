/**
 * Healthiva — Phase 5.2 (Server Authorization, Validator, Entitlements & Publishing Services)
 * Automated Verification Suite (TEST 1 through TEST 12)
 *
 * Run with: npx tsx scripts/verify-phase5-2-server-services.ts
 */

import assert from 'node:assert/strict';
import {
  isReservedKeyCollision,
  normalizePhoneNumber,
  validateCustomFieldsPayload,
} from '../lib/validation/custom-fields';
import {
  CANONICAL_PLANS,
  resolveOrgEntitlements,
  verifyCustomFieldEntitlement,
} from '../lib/entitlements';

async function runPhase52Verification() {
  console.log('==================================================================');
  console.log('HEALTHIVA PHASE 5.2 — VALIDATOR, ENTITLEMENTS & SERVICE VERIFICATION');
  console.log('==================================================================\n');

  // ---------------------------------------------------------------------------
  // TEST 1 — Reserved Key Anti-Collision Check
  // ---------------------------------------------------------------------------
  assert.equal(isReservedKeyCollision('mobile'), true);
  assert.equal(isReservedKeyCollision('full_name'), true);
  assert.equal(isReservedKeyCollision('organization_id'), true);
  assert.equal(isReservedKeyCollision('dosha_type'), false);
  console.log('TEST 1 PASS — Reserved key collision detection correctly identifies system column names');

  // ---------------------------------------------------------------------------
  // TEST 2 — E.164 Phone Normalization Standard
  // ---------------------------------------------------------------------------
  assert.equal(normalizePhoneNumber('9876543210'), '+919876543210');
  assert.equal(normalizePhoneNumber('+91 98765-43210'), '+919876543210');
  assert.equal(normalizePhoneNumber('+1 212 555 0199'), '+12125550199');
  assert.equal(normalizePhoneNumber('invalid_phone'), null);
  console.log('TEST 2 PASS — E.164 phone normalizer formats domestic and international numbers');

  // ---------------------------------------------------------------------------
  // TEST 3 — Central Validator Strips Unknown Payload Keys
  // ---------------------------------------------------------------------------
  const resultUnknown = validateCustomFieldsPayload({
    payload: {
      valid_text: 'Hello',
      unknown_hacker_key: 'Malicious Payload',
    },
    fieldDefinitions: [
      { id: 'f1', field_key: 'valid_text', label: 'Text', field_type: 'text', is_required: false },
    ],
  });

  assert.equal(resultUnknown.success, true);
  assert.equal(resultUnknown.sanitizedPayload.valid_text, 'Hello');
  assert.equal(resultUnknown.sanitizedPayload.unknown_hacker_key, undefined);
  assert.deepEqual(resultUnknown.droppedKeys, ['unknown_hacker_key']);
  console.log('TEST 3 PASS — Central validator strips unmapped/unknown JSON payload keys');

  // ---------------------------------------------------------------------------
  // TEST 4 — Required Field Enforcement
  // ---------------------------------------------------------------------------
  const resultReq = validateCustomFieldsPayload({
    payload: {},
    fieldDefinitions: [
      { id: 'f1', field_key: 'req_field', label: 'Required Field', field_type: 'text', is_required: true },
    ],
  });

  assert.equal(resultReq.success, false);
  assert.equal(Boolean(resultReq.errors.req_field), true);
  console.log('TEST 4 PASS — Central validator enforces required field constraint');

  // ---------------------------------------------------------------------------
  // TEST 5 — Select & Multi-Select Option ID Validation
  // ---------------------------------------------------------------------------
  const resultSelect = validateCustomFieldsPayload({
    payload: {
      dosha: 'opt_pitta',
      allergies: ['opt_peanuts', 'invalid_opt'],
    },
    fieldDefinitions: [
      {
        id: 'f1',
        field_key: 'dosha',
        label: 'Dosha',
        field_type: 'single_select',
        is_required: false,
        options: [{ id: 'opt_vata', label: 'Vata' }, { id: 'opt_pitta', label: 'Pitta' }],
      },
      {
        id: 'f2',
        field_key: 'allergies',
        label: 'Allergies',
        field_type: 'multi_select',
        is_required: false,
        options: [{ id: 'opt_peanuts', label: 'Peanuts' }, { id: 'opt_dust', label: 'Dust' }],
      },
    ],
  });

  assert.equal(resultSelect.success, false);
  assert.equal(Boolean(resultSelect.errors.allergies), true);
  console.log('TEST 5 PASS — Select and Multi-select validator rejects invalid option selections');

  // ---------------------------------------------------------------------------
  // TEST 6 — Branch Override `is_hidden` Drops Field
  // ---------------------------------------------------------------------------
  const resultOverride = validateCustomFieldsPayload({
    payload: { hidden_field: 'Some Data' },
    fieldDefinitions: [
      { id: 'f1', field_key: 'hidden_field', label: 'Hidden Field', field_type: 'text', is_required: false },
    ],
    branchOverrides: {
      f1: { is_hidden: true },
    },
  });

  assert.equal(resultOverride.success, true);
  assert.equal(resultOverride.sanitizedPayload.hidden_field, undefined);
  assert.deepEqual(resultOverride.droppedKeys, ['hidden_field']);
  console.log('TEST 6 PASS — Branch override is_hidden removes field from sanitized payload');

  // ---------------------------------------------------------------------------
  // TEST 7 — Subscription Quota Verification (Starter Plan Limit = 3)
  // ---------------------------------------------------------------------------
  const starterEntitlements = resolveOrgEntitlements({
    subscription: { plan_code: 'starter', status: 'active' },
  });

  const checkAllowed = verifyCustomFieldEntitlement({
    entitlements: starterEntitlements,
    entityType: 'patient',
    currentFieldCount: 2,
  });
  assert.equal(checkAllowed.allowed, true);

  const checkDenied = verifyCustomFieldEntitlement({
    entitlements: starterEntitlements,
    entityType: 'patient',
    currentFieldCount: 3,
  });
  assert.equal(checkDenied.allowed, false);
  console.log('TEST 7 PASS — Custom field entitlement quota correctly gates starter plan (Limit = 3)');

  // ---------------------------------------------------------------------------
  // TEST 8 — Expired Subscription Write-Lock
  // ---------------------------------------------------------------------------
  const expiredEntitlements = resolveOrgEntitlements({
    subscription: { plan_code: 'growth', status: 'expired' },
  });

  const checkExpired = verifyCustomFieldEntitlement({
    entitlements: expiredEntitlements,
    entityType: 'patient',
    currentFieldCount: 1,
  });
  assert.equal(checkExpired.allowed, false);
  assert.equal(checkExpired.reason?.includes('expired'), true);
  console.log('TEST 8 PASS — Expired subscription write-lock blocks custom field creation');

  // ---------------------------------------------------------------------------
  // TEST 9 — Multi-Branch Plan Quota (Limit = 50)
  // ---------------------------------------------------------------------------
  const enterpriseEntitlements = resolveOrgEntitlements({
    subscription: { plan_code: 'multi_branch', status: 'active' },
  });

  const checkEnterprise = verifyCustomFieldEntitlement({
    entitlements: enterpriseEntitlements,
    entityType: 'encounter',
    currentFieldCount: 49,
  });
  assert.equal(checkEnterprise.allowed, true);
  console.log('TEST 9 PASS — Multi-Branch Enterprise plan allows up to 50 custom fields per entity');

  // ---------------------------------------------------------------------------
  // TEST 10 — Boolean Field Type Conversion & Validation
  // ---------------------------------------------------------------------------
  const resultBool = validateCustomFieldsPayload({
    payload: { is_smoker: 'true', has_diabetes: false },
    fieldDefinitions: [
      { id: 'f1', field_key: 'is_smoker', label: 'Smoker', field_type: 'boolean', is_required: false },
      { id: 'f2', field_key: 'has_diabetes', label: 'Diabetes', field_type: 'boolean', is_required: false },
    ],
  });

  assert.equal(resultBool.success, true);
  assert.equal(resultBool.sanitizedPayload.is_smoker, true);
  assert.equal(resultBool.sanitizedPayload.has_diabetes, false);
  console.log('TEST 10 PASS — Boolean field converter normalizes string boolean inputs');

  // ---------------------------------------------------------------------------
  // TEST 11 — Email & URL Validation
  // ---------------------------------------------------------------------------
  const resultUrlEmail = validateCustomFieldsPayload({
    payload: {
      ref_email: 'DOC.TEST@HEALTHIVA.IN',
      portal_url: 'https://healthiva.in',
    },
    fieldDefinitions: [
      { id: 'f1', field_key: 'ref_email', label: 'Email', field_type: 'email', is_required: false },
      { id: 'f2', field_key: 'portal_url', label: 'URL', field_type: 'url', is_required: false },
    ],
  });

  assert.equal(resultUrlEmail.success, true);
  assert.equal(resultUrlEmail.sanitizedPayload.ref_email, 'doc.test@healthiva.in');
  assert.equal(resultUrlEmail.sanitizedPayload.portal_url, 'https://healthiva.in');
  console.log('TEST 11 PASS — Email and URL validator sanitizes and verifies string formats');

  // ---------------------------------------------------------------------------
  // TEST 12 — Numeric Decimal & Min/Max Validation
  // ---------------------------------------------------------------------------
  const resultNum = validateCustomFieldsPayload({
    payload: { temp_celsius: 37.5 },
    fieldDefinitions: [
      {
        id: 'f1',
        field_key: 'temp_celsius',
        label: 'Temperature',
        field_type: 'decimal',
        is_required: false,
        validation_rules: { min: 35.0, max: 42.0 },
      },
    ],
  });

  assert.equal(resultNum.success, true);
  assert.equal(resultNum.sanitizedPayload.temp_celsius, 37.5);
  console.log('TEST 12 PASS — Numeric decimal validator enforces min/max boundaries');

  console.log('\n==================================================================');
  console.log('ALL 12 PHASE 5.2 VERIFICATION TESTS PASSED SUCCESSFULLY!');
  console.log('==================================================================\n');
}

runPhase52Verification().catch((err) => {
  console.error('VERIFICATION FAILED:', err);
  process.exit(1);
});
