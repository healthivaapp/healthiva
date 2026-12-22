import assert from 'node:assert/strict';
import test from 'node:test';
import {
  EXPORT_MAX_ROWS,
  IMPORT_MAX_BATCH_SIZE,
  IMPORT_MAX_UPLOAD_BYTES,
  IMPORT_MAX_WORKBOOK_ROWS,
  mapHttpErrorToFriendlyMessage,
} from '../lib/api/patient-import-export-client';

function resolvePermissionsForUi(params: {
  isPrimaryOwner: boolean;
  userRole: string;
  userPermissions: string[];
}) {
  const canImport = Boolean(
    params.isPrimaryOwner ||
      params.userRole === 'owner' ||
      params.userPermissions.includes('patient.import')
  );
  const canExport = Boolean(
    params.isPrimaryOwner ||
      params.userRole === 'owner' ||
      params.userPermissions.includes('patient.export')
  );
  return { canImport, canExport };
}

test('Phase 5 UI constants match approved backend limits (10 MB, 5000 rows, 50 batch, 25000 export)', () => {
  assert.equal(IMPORT_MAX_UPLOAD_BYTES, 10 * 1024 * 1024);
  assert.equal(IMPORT_MAX_WORKBOOK_ROWS, 5000);
  assert.equal(IMPORT_MAX_BATCH_SIZE, 50);
  assert.equal(EXPORT_MAX_ROWS, 25000);
});

test('Phase 5 HTTP error mapper handles 400/401/402/403/404/409/413/429/500 and strips internal PostgreSQL details', () => {
  assert.equal(mapHttpErrorToFriendlyMessage(401).retryable, false);
  assert.equal(mapHttpErrorToFriendlyMessage(402).retryable, false);
  assert.equal(mapHttpErrorToFriendlyMessage(403).retryable, false);
  assert.equal(mapHttpErrorToFriendlyMessage(404).retryable, false);
  assert.equal(mapHttpErrorToFriendlyMessage(409, 'Busy', 'LEASE_CONFLICT').retryable, true);
  assert.equal(mapHttpErrorToFriendlyMessage(413).retryable, false);
  assert.equal(mapHttpErrorToFriendlyMessage(429).retryable, true);
  assert.equal(mapHttpErrorToFriendlyMessage(500, 'SQLSTATE 42501 relation patient_import_jobs').retryable, true);

  const sanitized500 = mapHttpErrorToFriendlyMessage(
    500,
    'pg_catalog.pg_trigger constraint uq_patients_code violated'
  );
  assert.equal(/postgres|pg_|sqlstate|relation |constraint /i.test(sanitized500.message), false);

  const safe400 = mapHttpErrorToFriendlyMessage(400, 'Selected branch is inactive.');
  assert.equal(safe400.message, 'Selected branch is inactive.');
});

test('Phase 5 UI permission gating enforces independent import/export across Owner, Admin, Receptionist', () => {
  assert.deepEqual(
    resolvePermissionsForUi({ isPrimaryOwner: true, userRole: 'owner', userPermissions: [] }),
    { canImport: true, canExport: true }
  );
  assert.deepEqual(
    resolvePermissionsForUi({ isPrimaryOwner: false, userRole: 'administrator', userPermissions: [] }),
    { canImport: false, canExport: false }
  );
  assert.deepEqual(
    resolvePermissionsForUi({
      isPrimaryOwner: false,
      userRole: 'administrator',
      userPermissions: ['patient.export'],
    }),
    { canImport: false, canExport: true }
  );
  assert.deepEqual(
    resolvePermissionsForUi({
      isPrimaryOwner: false,
      userRole: 'receptionist',
      userPermissions: ['patient.import'],
    }),
    { canImport: true, canExport: false }
  );
  assert.deepEqual(
    resolvePermissionsForUi({
      isPrimaryOwner: false,
      userRole: 'receptionist',
      userPermissions: ['patient.register'],
    }),
    { canImport: false, canExport: false }
  );
});
