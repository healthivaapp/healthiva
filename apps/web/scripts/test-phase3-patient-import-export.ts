import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ALL_PERMISSIONS,
  DEFAULT_ROLE_PERMISSIONS,
  hasPermission,
  MASTER_PERMISSIONS,
  resolveEffectivePermissions,
} from '../lib/permissions';
import {
  evaluateOrthogonalAccess,
  resolveRoleEffectivePermissions,
} from '../lib/server-auth';
import { resolveOrgEntitlements } from '../lib/entitlements';
import {
  signWorkerTicket,
  verifyWorkerTicket,
  WORKER_TICKET_AUDIENCE,
} from '../lib/security/worker-ticket-crypto';
import {
  buildExistingPatientLookupIndex,
  validatePatientImportRow,
} from '../lib/validation/patient-import-validation';
import {
  isValidUuid,
  MAX_IMPORT_BATCH_SIZE,
  toSafeImportJobSummary,
  toSafeImportRowSummary,
} from '../lib/services/patient-import-service';
import {
  escapeExcelFormulaInjection,
  toSafeExportJobSummary,
} from '../lib/services/patient-export-service';

function makeTrialEntitlements(isExpired = false) {
  return resolveOrgEntitlements({
    subscription: {
      id: 'sub-1',
      organization_id: 'org-1',
      plan_code: 'trial_pro',
      status: isExpired ? 'expired' : 'trialing',
      trial_ends_at: isExpired
        ? new Date(Date.now() - 86400_000).toISOString()
        : new Date(Date.now() + 86400_000 * 10).toISOString(),
    },
    planRow: null,
    configuredModulesRaw: {},
  });
}

test('Permissions catalog includes patient.import and patient.export for Owner only by default', () => {
  assert.ok(ALL_PERMISSIONS.includes('patient.import'));
  assert.ok(ALL_PERMISSIONS.includes('patient.export'));
  assert.ok(MASTER_PERMISSIONS['patient.import']);
  assert.ok(MASTER_PERMISSIONS['patient.export']);

  assert.ok(DEFAULT_ROLE_PERMISSIONS.owner.includes('patient.import'));
  assert.ok(DEFAULT_ROLE_PERMISSIONS.owner.includes('patient.export'));
  assert.equal(DEFAULT_ROLE_PERMISSIONS.doctor.includes('patient.import'), false);
  assert.equal(DEFAULT_ROLE_PERMISSIONS.receptionist.includes('patient.import'), false);
  assert.equal(DEFAULT_ROLE_PERMISSIONS.pharmacist.includes('patient.import'), false);
  assert.equal(DEFAULT_ROLE_PERMISSIONS.receptionist.includes('patient.export'), false);
});

test('Primary Owner vs Administrator vs Custom Role permission enforcement', () => {
  const ent = makeTrialEntitlements(false);

  // Primary Owner gets patient.import & patient.export by default
  const primaryOwnerAccess = evaluateOrthogonalAccess({
    entitlements: ent,
    userPermissions: [...ALL_PERMISSIONS],
    isOwner: true,
    isPrimaryOwner: true,
    requiredPermission: 'patient.import',
    targetClinicId: 'clinic-1',
  });
  assert.equal(primaryOwnerAccess.allowed, true);

  // Administrator WITHOUT explicit patient.import is DENIED
  const adminDenied = evaluateOrthogonalAccess({
    entitlements: ent,
    userPermissions: ALL_PERMISSIONS.filter(
      (p) => p !== 'patient.import' && p !== 'patient.export'
    ),
    isOwner: true,
    isPrimaryOwner: false,
    requiredPermission: 'patient.import',
    targetClinicId: 'clinic-1',
  });
  assert.equal(adminDenied.allowed, false);
  assert.equal(adminDenied.status, 403);

  // Administrator WITH explicit patient.import is ALLOWED for import, DENIED for export
  const adminImportAllowed = evaluateOrthogonalAccess({
    entitlements: ent,
    userPermissions: ['patient.import'],
    isOwner: true,
    isPrimaryOwner: false,
    requiredPermission: 'patient.import',
  });
  assert.equal(adminImportAllowed.allowed, true);

  const adminExportDenied = evaluateOrthogonalAccess({
    entitlements: ent,
    userPermissions: ['patient.import'],
    isOwner: true,
    isPrimaryOwner: false,
    requiredPermission: 'patient.export',
  });
  assert.equal(adminExportDenied.allowed, false);

  // patient.register does NOT grant patient.import or patient.export
  assert.equal(hasPermission(['patient.register'], 'patient.import', false, false), false);
  assert.equal(hasPermission(['patient.register'], 'patient.export', false, false), false);

  // Custom role & custom permissions mode
  const customRolePerms = resolveRoleEffectivePermissions({
    roleId: 'custom-role-1',
    roleName: 'Data Coordinator',
    isCustom: true,
    canPrescribe: false,
    orgRolePermCodes: ['patient.import'],
  });
  assert.deepEqual(customRolePerms, ['patient.import']);

  const customModePerms = resolveEffectivePermissions('Receptionist', 'custom', [
    'patient.export',
  ]);
  assert.deepEqual(customModePerms, ['patient.export']);
});

test('Cross-tenant, branch scope, and subscription write-lock enforcement', () => {
  const ent = makeTrialEntitlements(false);

  const crossTenant = evaluateOrthogonalAccess({
    entitlements: ent,
    userPermissions: ['patient.import'],
    isOwner: false,
    isPrimaryOwner: false,
    assignedBranchIds: ['clinic-1'],
    requiredPermission: 'patient.import',
    targetClinicId: 'clinic-other-org',
    targetClinicBelongsToOrg: false,
  });
  assert.equal(crossTenant.allowed, false);
  assert.equal(crossTenant.code, 'CROSS_TENANT_BRANCH');

  const outOfScope = evaluateOrthogonalAccess({
    entitlements: ent,
    userPermissions: ['patient.import'],
    isOwner: false,
    isPrimaryOwner: false,
    assignedBranchIds: ['clinic-1'],
    requiredPermission: 'patient.import',
    targetClinicId: 'clinic-2',
    targetClinicBelongsToOrg: true,
  });
  assert.equal(outOfScope.allowed, false);
  assert.equal(outOfScope.code, 'OUT_OF_BRANCH_SCOPE');

  const expiredEnt = makeTrialEntitlements(true);
  assert.equal(expiredEnt.isWriteLocked, true);
});

test('Worker ticket HMAC-SHA256 signing, verification, and tamper rejection', () => {
  const originalSecret = process.env.PATIENT_IMPORT_WORKER_TICKET_SECRET;
  process.env.PATIENT_IMPORT_WORKER_TICKET_SECRET =
    'test-only-hmac-secret-minimum-32-chars-long-value';

  try {
    const now = Math.floor(Date.now() / 1000);
    const token = signWorkerTicket({
      ticketId: 'ticket-1',
      organizationId: 'org-1',
      clinicId: 'clinic-1',
      jobId: 'job-1',
      actorUserId: 'user-1',
      workerId: 'bff:user-1',
      leaseToken: 'lease-1',
      fencingVersion: 1,
      issuedAt: now,
      expiresAt: now + 60,
    });

    const ok = verifyWorkerTicket(token, {
      organizationId: 'org-1',
      clinicId: 'clinic-1',
      jobId: 'job-1',
      actorUserId: 'user-1',
      workerId: 'bff:user-1',
      leaseToken: 'lease-1',
      fencingVersion: 1,
      nowSeconds: now + 5,
    });
    assert.equal(ok.valid, true);
    if (ok.valid) {
      assert.equal(ok.payload.audience, WORKER_TICKET_AUDIENCE);
    }

    // Tampered signature
    const tampered = `${token.slice(0, -4)}AAAA`;
    const badSig = verifyWorkerTicket(tampered, {
      organizationId: 'org-1',
      clinicId: 'clinic-1',
      jobId: 'job-1',
      actorUserId: 'user-1',
    });
    assert.equal(badSig.valid, false);
    if (!badSig.valid) assert.equal(badSig.code, 'INVALID_SIGNATURE');

    // Expired ticket
    const expired = verifyWorkerTicket(token, {
      organizationId: 'org-1',
      clinicId: 'clinic-1',
      jobId: 'job-1',
      actorUserId: 'user-1',
      nowSeconds: now + 120,
    });
    assert.equal(expired.valid, false);
    if (!expired.valid) assert.equal(expired.code, 'TICKET_EXPIRED');

    // Mismatched job binding
    const wrongJob = verifyWorkerTicket(token, {
      organizationId: 'org-1',
      clinicId: 'clinic-1',
      jobId: 'job-other',
      actorUserId: 'user-1',
      nowSeconds: now + 5,
    });
    assert.equal(wrongJob.valid, false);
    if (!wrongJob.valid) assert.equal(wrongJob.code, 'TICKET_BINDING_MISMATCH');

    // Mismatched fencing version
    const wrongFence = verifyWorkerTicket(token, {
      organizationId: 'org-1',
      clinicId: 'clinic-1',
      jobId: 'job-1',
      actorUserId: 'user-1',
      fencingVersion: 2,
      nowSeconds: now + 5,
    });
    assert.equal(wrongFence.valid, false);
    if (!wrongFence.valid) assert.equal(wrongFence.code, 'TICKET_FENCING_MISMATCH');
  } finally {
    if (originalSecret === undefined) {
      delete process.env.PATIENT_IMPORT_WORKER_TICKET_SECRET;
    } else {
      process.env.PATIENT_IMPORT_WORKER_TICKET_SECRET = originalSecret;
    }
  }
});

test('Patient import validation rules: duplicates, missing mobile, patient_code conflict, dynamic fields', () => {
  const existingIndex = buildExistingPatientLookupIndex([
    { patient_code: 'PT-000001', mobile: '+919876543210', full_name: 'Asha Patel' },
  ]);

  const branchSchema = [
    {
      id: 'f-1',
      field_key: 'blood_group',
      label: 'Blood Group',
      field_type: 'single_select',
      widget_type: 'dropdown',
      is_required: true,
      is_searchable: true,
      is_hidden: false,
      display_order: 1,
      options: [{ id: 'opt_o_pos', label: 'O+' }],
    },
  ];

  // 1. Missing mobile allowed
  const noMobile = validatePatientImportRow({
    input: {
      clientRowId: 'r-1',
      rowNumber: 1,
      fullName: 'Kiran Shah',
      mobile: null,
      customFields: { blood_group: 'opt_o_pos' },
    },
    branchSchema,
    existingIndex,
  });
  assert.equal(noMobile.validationStatus, 'valid');
  assert.equal(noMobile.stagedPayload?.mobile, null);

  // 2. Same mobile + different name allowed
  const sameMobDiffName = validatePatientImportRow({
    input: {
      clientRowId: 'r-2',
      rowNumber: 2,
      fullName: 'Ramesh Patel',
      mobile: '9876543210',
      customFields: { blood_group: 'opt_o_pos' },
    },
    branchSchema,
    existingIndex,
  });
  assert.equal(sameMobDiffName.validationStatus, 'valid');

  // 3. Same mobile + same name -> requires decision; skip produces DUPLICATE_NAME_MOBILE_SKIPPED
  const dupPending = validatePatientImportRow({
    input: {
      clientRowId: 'r-3',
      rowNumber: 3,
      fullName: 'Asha Patel',
      mobile: '9876543210',
      customFields: { blood_group: 'opt_o_pos' },
    },
    branchSchema,
    existingIndex,
  });
  assert.equal(dupPending.validationStatus, 'invalid');
  assert.equal(dupPending.importError, 'DUPLICATE_NAME_MOBILE_DECISION_REQUIRED');

  const dupSkip = validatePatientImportRow({
    input: {
      clientRowId: 'r-3',
      rowNumber: 3,
      fullName: 'Asha Patel',
      mobile: '9876543210',
      customFields: { blood_group: 'opt_o_pos' },
      duplicateDecision: 'skip',
    },
    branchSchema,
    existingIndex,
  });
  assert.equal(dupSkip.validationStatus, 'invalid');
  assert.equal(dupSkip.importError, 'DUPLICATE_NAME_MOBILE_SKIPPED');

  // 4. Existing patient_code is hard conflict
  const codeConflict = validatePatientImportRow({
    input: {
      clientRowId: 'r-4',
      rowNumber: 4,
      fullName: 'New Name',
      patientCode: 'pt-000001',
      customFields: { blood_group: 'opt_o_pos' },
    },
    branchSchema,
    existingIndex,
  });
  assert.equal(codeConflict.validationStatus, 'invalid');
  assert.equal(codeConflict.importError, 'EXISTING_PATIENT_CODE_CONFLICT');

  // 5. Unknown dynamic field rejected (not silently dropped)
  const unknownField = validatePatientImportRow({
    input: {
      clientRowId: 'r-5',
      rowNumber: 5,
      fullName: 'Test Unknown',
      customFields: { blood_group: 'opt_o_pos', rogue_field: '123' },
    },
    branchSchema,
    existingIndex,
  });
  assert.equal(unknownField.validationStatus, 'invalid');
  assert.equal(unknownField.importError, 'UNKNOWN_DYNAMIC_FIELD');
});

test('Safe API projections strip internal lease/worker/ticket fields & formula injection helper works', () => {
  assert.equal(MAX_IMPORT_BATCH_SIZE, 50);
  assert.equal(isValidUuid('not-a-uuid'), false);
  assert.equal(isValidUuid('11111111-1111-4111-8111-111111111111'), true);

  const rawJob = {
    id: '11111111-1111-4111-8111-111111111111',
    organization_id: 'org-1',
    clinic_id: 'clinic-1',
    created_by: 'user-1',
    file_name: 'patients.xlsx',
    file_size_bytes: 2048,
    mime_type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    status: 'processing' as const,
    total_rows: 100,
    processed_rows: 50,
    successful_rows: 48,
    failed_rows: 1,
    skipped_rows: 1,
    locked_by: 'bff:secret-worker',
    lease_token: 'secret-lease-token',
    fencing_version: 3,
    lease_expires_at: '2026-12-14T18:00:00Z',
    started_at: '2026-12-14T17:00:00Z',
    completed_at: null,
    created_at: '2026-12-14T16:59:00Z',
    updated_at: '2026-12-14T17:00:00Z',
  };

  const safeJob = toSafeImportJobSummary(rawJob);
  assert.equal(safeJob.progressPercentage, 50);
  assert.equal('locked_by' in safeJob, false);
  assert.equal('lease_token' in safeJob, false);
  assert.equal('fencing_version' in safeJob, false);
  assert.equal('lease_expires_at' in safeJob, false);

  const safeRow = toSafeImportRowSummary({
    id: 'row-1',
    job_id: rawJob.id,
    client_row_id: 'c-1',
    row_number: 1,
    status: 'imported',
    validation_status: 'valid',
    validation_errors_json: [],
    import_error: null,
    patient_id: 'pat-1',
    processed_at: '2026-12-14T17:00:00Z',
  });
  assert.equal('raw_data_json' in safeRow, false);

  const safeExport = toSafeExportJobSummary({
    id: 'exp-1',
    organization_id: 'org-1',
    clinic_id: null,
    created_by: 'user-1',
    file_name: null,
    file_size_bytes: null,
    status: 'pending',
    filters_json: { status: 'active' },
    total_exported_rows: 0,
    expires_at: null,
    completed_at: null,
    created_at: '2026-12-14T17:00:00Z',
    updated_at: '2026-12-14T17:00:00Z',
  });
  assert.equal(safeExport.workbookGenerationStatus, 'pending_excel_phase');

  assert.equal(escapeExcelFormulaInjection('=CMD()'), "'=CMD()");
  assert.equal(escapeExcelFormulaInjection('+1+1'), "'+1+1");
  assert.equal(escapeExcelFormulaInjection('-2+3'), "'-2+3");
  assert.equal(escapeExcelFormulaInjection('@SUM(A1)'), "'@SUM(A1)");
  assert.equal(escapeExcelFormulaInjection('Asha Patel'), 'Asha Patel');
});
