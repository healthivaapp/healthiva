import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import zlib from 'node:zlib';
import ExcelJS from 'exceljs';
import type { ResolvedFieldSchema } from '../lib/services/form-service';
import {
  generatePatientImportErrorReportWorkbook,
  generatePatientImportTemplateWorkbook,
  parsePatientImportWorkbook,
} from '../lib/excel/patient-import-excel';
import {
  buildExportDynamicColumns,
  type ExportPatientRecord,
  formatExportPhoneCell,
  generatePatientExportWorkbook,
} from '../lib/excel/patient-export-excel';
import {
  buildPatientDirectoryCacheKey,
  buildPermissionSignature,
  clearPatientDirectoryCache,
  fetchPatientDirectoryWithCache,
  invalidatePatientDirectoryCache,
} from '../lib/cache/patient-directory-cache';
import {
  bulkDeactivatePatients,
  bulkTransitionPatientStatus,
} from '../lib/services/patient-bulk-service';
import {
  mapBulkLifecycleFailureReason,
  mapHttpErrorToFriendlyMessage,
} from '../lib/api/patient-import-export-client';
import {
  buildExistingPatientLookupIndex,
  validatePatientImportRow,
} from '../lib/validation/patient-import-validation';
import {
  hasXlsxZipMagicBytes,
  inspectXlsxZipSafety,
} from '../lib/excel/excel-config';
import { assertExportRowCountWithinLimit } from '../lib/services/patient-export-service';
import {
  assertRetryDatasetMatchesExisting,
  buildCanonicalRawPayload,
  resolveImportClientRowId,
} from '../lib/services/patient-import-service';
import {
  authorizeRequest,
  getAuthenticatedClient,
  getServiceRoleClient,
  resolveRoleEffectivePermissions,
} from '../lib/server-auth';

const SAMPLE_DYNAMIC_SCHEMA: ResolvedFieldSchema[] = [
  {
    id: 'fld-1',
    field_key: 'blood_group',
    label: 'Blood Group',
    field_type: 'single_select',
    widget_type: 'dropdown',
    is_required: true,
    is_searchable: true,
    is_hidden: false,
    display_order: 1,
    options: [
      { id: 'opt_a_pos', label: 'A+' },
      { id: 'opt_o_pos', label: 'O+' },
    ],
  },
  {
    id: 'fld-2',
    field_key: 'smoker',
    label: 'Smoker',
    field_type: 'boolean',
    widget_type: 'switch',
    is_required: false,
    is_searchable: false,
    is_hidden: false,
    display_order: 2,
  },
  {
    id: 'fld-3',
    field_key: 'hidden_branch_field',
    label: 'Hidden Field',
    field_type: 'text',
    widget_type: 'default',
    is_required: false,
    is_searchable: false,
    is_hidden: true,
    display_order: 3,
  },
];

test('Dynamic Excel template generation includes Patients, Instructions, and hidden metadata without fake patient rows', async () => {
  const buf = await generatePatientImportTemplateWorkbook({
    clinicId: 'clinic-1',
    clinicName: 'Surat Main Branch',
    formDefinitionId: 'def-1',
    formVersionId: 'ver-1',
    versionNumber: 1,
    dynamicFields: SAMPLE_DYNAMIC_SCHEMA,
  });

  assert.equal(hasXlsxZipMagicBytes(buf), true);

  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buf as unknown as ArrayBuffer);

  const patientsSheet = wb.getWorksheet('Patients');
  const instructionsSheet = wb.getWorksheet('Instructions');
  const metaSheet = wb.getWorksheet('_HealthivaMeta');

  assert.ok(patientsSheet);
  assert.ok(instructionsSheet);
  assert.ok(metaSheet);
  assert.equal(metaSheet.state, 'veryHidden');

  // Header row only, zero fake patient rows
  assert.equal(patientsSheet.actualRowCount, 1);
  const headers = [
    patientsSheet.getRow(1).getCell(1).value,
    patientsSheet.getRow(1).getCell(2).value,
    patientsSheet.getRow(1).getCell(3).value,
    patientsSheet.getRow(1).getCell(4).value,
    patientsSheet.getRow(1).getCell(5).value,
    patientsSheet.getRow(1).getCell(6).value,
    patientsSheet.getRow(1).getCell(7).value,
    patientsSheet.getRow(1).getCell(8).value,
  ];
  assert.deepEqual(headers, [
    'Full Name *',
    'Mobile Number',
    'Gender',
    'Date of Birth',
    'Email',
    'Address',
    'Blood Group *',
    'Smoker',
  ]);
});

test('Excel parsing handles Unicode names (Gujarati/Hindi), leading zeros, Excel Date cells, ignored branch columns, and dynamic option labels', async () => {
  const templateBuf = await generatePatientImportTemplateWorkbook({
    clinicId: 'clinic-1',
    clinicName: 'Surat Main Branch',
    formDefinitionId: 'def-1',
    formVersionId: 'ver-1',
    versionNumber: 1,
    dynamicFields: SAMPLE_DYNAMIC_SCHEMA,
  });

  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(templateBuf as unknown as ArrayBuffer);
  const sheet = wb.getWorksheet('Patients')!;

  // Add an attempted branch override column (must be ignored by parser)
  sheet.getRow(1).getCell(9).value = 'Branch';

  // Row 2: Gujarati name, leading zero mobile, Date cell, label option
  const r2 = sheet.getRow(2);
  r2.getCell(1).value = 'આશા પટેલ';
  r2.getCell(2).value = '09876543210';
  r2.getCell(3).value = 'female';
  r2.getCell(4).value = new Date(Date.UTC(1992, 7, 15));
  r2.getCell(5).value = 'asha@example.com';
  r2.getCell(6).value = 'Vesu, Surat';
  r2.getCell(7).value = 'O+';
  r2.getCell(8).value = 'yes';
  r2.getCell(9).value = 'OTHER_BRANCH_OVERRIDE';

  // Row 3: Completely empty row (must be skipped)
  // Row 4: Hindi name, missing mobile
  const r4 = sheet.getRow(4);
  r4.getCell(1).value = 'रमेश शर्मा';
  r4.getCell(7).value = 'A+';

  const uploadBuf = Buffer.from(await wb.xlsx.writeBuffer());
  const parsed = await parsePatientImportWorkbook({
    buffer: uploadBuf,
    expectedFormVersionId: 'ver-1',
    branchSchema: SAMPLE_DYNAMIC_SCHEMA,
  });

  assert.deepEqual(parsed.ignoredBranchColumns, ['Branch']);
  assert.equal(parsed.rows.length, 2);

  assert.equal(parsed.rows[0].rowNumber, 2);
  assert.match(parsed.rows[0].clientRowId, /^excel-row-2-[a-f0-9]{12}$/);
  assert.equal(parsed.rows[0].fullName, 'આશા પટેલ');
  assert.equal(parsed.rows[0].mobile, '09876543210');
  assert.equal(parsed.rows[0].dateOfBirth, '1992-08-15');
  assert.equal(parsed.rows[0].customFields?.blood_group, 'opt_o_pos');
  assert.equal(parsed.rows[0].customFields?.smoker, true);

  assert.equal(parsed.rows[1].rowNumber, 4);
  assert.equal(parsed.rows[1].fullName, 'रमेश शर्मा');
  assert.equal(parsed.rows[1].mobile, null);
  assert.equal(parsed.rows[1].customFields?.blood_group, 'opt_a_pos');
});

test('Excel parser rejects stale template version, non-XLSX file, empty workbook, formula cells, and oversized files', async () => {
  // Non-XLSX file
  await assert.rejects(
    parsePatientImportWorkbook({
      buffer: Buffer.from('not-a-zip-xlsx-file'),
      expectedFormVersionId: 'ver-1',
      branchSchema: SAMPLE_DYNAMIC_SCHEMA,
    }),
    /Invalid file format/i
  );

  // Empty template (no patient rows)
  const emptyTpl = await generatePatientImportTemplateWorkbook({
    clinicId: 'clinic-1',
    clinicName: 'Main',
    formDefinitionId: 'def-1',
    formVersionId: 'ver-1',
    versionNumber: 1,
    dynamicFields: SAMPLE_DYNAMIC_SCHEMA,
  });

  await assert.rejects(
    parsePatientImportWorkbook({
      buffer: emptyTpl,
      expectedFormVersionId: 'ver-1',
      branchSchema: SAMPLE_DYNAMIC_SCHEMA,
    }),
    /contains no (data|non-empty patient) rows/i
  );

  // Stale template version
  await assert.rejects(
    parsePatientImportWorkbook({
      buffer: emptyTpl,
      expectedFormVersionId: 'ver-2-newer',
      branchSchema: SAMPLE_DYNAMIC_SCHEMA,
    }),
    /form schema has changed/i
  );

  // Formula cell rejection
  const wbFormula = new ExcelJS.Workbook();
  await wbFormula.xlsx.load(emptyTpl as unknown as ArrayBuffer);
  const sFormula = wbFormula.getWorksheet('Patients')!;
  sFormula.getRow(2).getCell(1).value = { formula: '1+1', result: 2 };
  const formulaBuf = Buffer.from(await wbFormula.xlsx.writeBuffer());

  await assert.rejects(
    parsePatientImportWorkbook({
      buffer: formulaBuf,
      expectedFormVersionId: 'ver-1',
      branchSchema: SAMPLE_DYNAMIC_SCHEMA,
    }),
    /Formula cell detected/i
  );

  // Oversized file limit
  const prevLimit = process.env.PATIENT_IMPORT_MAX_UPLOAD_BYTES;
  process.env.PATIENT_IMPORT_MAX_UPLOAD_BYTES = '100';
  try {
    await assert.rejects(
      parsePatientImportWorkbook({
        buffer: emptyTpl,
        expectedFormVersionId: 'ver-1',
        branchSchema: SAMPLE_DYNAMIC_SCHEMA,
      }),
      /exceeds maximum allowed size/i
    );
  } finally {
    if (prevLimit === undefined) delete process.env.PATIENT_IMPORT_MAX_UPLOAD_BYTES;
    else process.env.PATIENT_IMPORT_MAX_UPLOAD_BYTES = prevLimit;
  }
});

test('1,000+ synthetic patient workbook parsing and validation with within-workbook duplicates', async () => {
  const wb = new ExcelJS.Workbook();
  const sheet = wb.addWorksheet('Patients');
  sheet.addRow(['Full Name *', 'Mobile Number', 'Date of Birth', 'Blood Group *']);

  for (let i = 1; i <= 1005; i++) {
    // Row 500 duplicates Row 1 name + mobile
    const name = i === 500 ? 'Synthetic Patient 1' : `Synthetic Patient ${i}`;
    const mobile = i === 500 ? '9876500001' : i % 10 === 0 ? '' : `98765${String(i).padStart(5, '0')}`;
    sheet.addRow([name, mobile, '1990-01-01', 'O+']);
  }

  const buf = Buffer.from(await wb.xlsx.writeBuffer());
  const parsed = await parsePatientImportWorkbook({
    buffer: buf,
    expectedFormVersionId: null,
    branchSchema: SAMPLE_DYNAMIC_SCHEMA,
  });
  assert.equal(parsed.rows.length, 1005);

  const existingIndex = buildExistingPatientLookupIndex([]);
  const seen = new Set<string>();
  let valid = 0;
  let dupWarnings = 0;

  for (const row of parsed.rows) {
    const res = validatePatientImportRow({
      input: row,
      branchSchema: SAMPLE_DYNAMIC_SCHEMA,
      existingIndex: {
        byCode: existingIndex.byCode,
        byMobileAndName: new Set([...existingIndex.byMobileAndName, ...seen]),
      },
    });
    if (res.stagedPayload?.mobile && res.stagedPayload?.full_name) {
      seen.add(
        `${res.stagedPayload.mobile}|${res.stagedPayload.full_name.trim().toLowerCase()}`
      );
    }
    if (res.validationStatus === 'valid') valid += 1;
    if (res.duplicateWarning) dupWarnings += 1;
  }

  assert.equal(valid, 1004);
  assert.equal(dupWarnings, 1);
});

test('Error report XLSX and Export XLSX neutralize formula injection and preserve active + historical dynamic fields', async () => {
  // 1. Error report workbook
  const errBuf = await generatePatientImportErrorReportWorkbook({
    jobId: 'job-1',
    fileName: 'patients.xlsx',
    rows: [
      {
        rowNumber: 3,
        clientRowId: 'excel-row-3',
        patientName: '=CMD("calc")',
        status: 'failed',
        errorCode: 'INVALID_MOBILE',
        message: 'Invalid mobile number',
      },
    ],
  });

  const errWb = new ExcelJS.Workbook();
  await errWb.xlsx.load(errBuf as unknown as ArrayBuffer);
  const errSheet = errWb.getWorksheet('Import Errors')!;
  assert.equal(errSheet.getRow(2).getCell(3).value, '\'=CMD("calc")');

  // 2. Export workbook with active + historical renamed/removed dynamic fields
  const activeSchema: ResolvedFieldSchema[] = [
    {
      id: 'f1',
      field_key: 'allergy',
      label: 'Allergies',
      field_type: 'text',
      widget_type: 'default',
      is_required: false,
      is_searchable: false,
      is_hidden: false,
      display_order: 1,
    },
  ];
  const historicalSchemas: ResolvedFieldSchema[][] = [
    [
      {
        id: 'f_old',
        field_key: 'legacy_ref',
        label: 'Allergies', // Same label as active field -> must disambiguate!
        field_type: 'text',
        widget_type: 'default',
        is_required: false,
        is_searchable: false,
        is_hidden: false,
        display_order: 1,
      },
    ],
  ];

  const patients = [
    {
      id: 'p-1',
      patient_code: 'PT-000001',
      full_name: '+HYPERLINK("http://evil")',
      mobile: '+919876543210',
      gender: 'female',
      date_of_birth: '1992-08-15',
      email: 'asha@example.com',
      address: '@SUM(1,2)',
      status: 'active',
      created_at: '2026-12-14T10:00:00Z',
      form_version_id: 'ver-old',
      custom_fields: { allergy: 'Peanuts', legacy_ref: 'REF-99' },
    },
  ];

  const dynCols = buildExportDynamicColumns({
    activeSchema,
    historicalSchemas,
    patients,
  });
  assert.equal(dynCols.length, 2);
  assert.equal(dynCols[0].header, 'Allergies [allergy]');
  assert.equal(dynCols[1].header, 'Allergies [legacy_ref]');

  const exportBuf = await generatePatientExportWorkbook({
    patients,
    dynamicColumns: dynCols,
  });

  const expWb = new ExcelJS.Workbook();
  await expWb.xlsx.load(exportBuf as unknown as ArrayBuffer);
  const expSheet = expWb.getWorksheet('Patients')!;
  assert.equal(expSheet.getRow(2).getCell(1).value, 'PT-000001');
  assert.equal(expSheet.getRow(2).getCell(2).value, '\'+HYPERLINK("http://evil")');
  assert.equal(expSheet.getRow(2).getCell(3).value, '+919876543210');
  assert.equal(expSheet.getRow(2).getCell(3).numFmt, '@');
  assert.notEqual(expSheet.getRow(2).getCell(3).type, ExcelJS.ValueType.Formula);
  assert.equal(expSheet.getRow(2).getCell(7).value, '\'@SUM(1,2)');
  assert.equal(expSheet.getRow(2).getCell(10).value, 'Peanuts');
  assert.equal(expSheet.getRow(2).getCell(11).value, 'REF-99');
});

function buildSyntheticZipBuffer(entries: Array<{ name: string; uncompressedSize: number }>): Buffer {
  const cdChunks: Buffer[] = [];
  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const cd = Buffer.alloc(46 + nameBuf.length);
    cd.writeUInt32LE(0x02014b50, 0); // PK\x01\x02
    cd.writeUInt32LE(entry.uncompressedSize, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    nameBuf.copy(cd, 46);
    cdChunks.push(cd);
  }
  const localHeader = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0, 0, 0, 0]);
  const cdOffset = localHeader.length;
  const cdBuf = Buffer.concat(cdChunks);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); // PK\x05\x06
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(cdOffset, 16);
  return Buffer.concat([localHeader, cdBuf, eocd]);
}

test('Phase 4.1 Test 6: ZIP bomb & externalLinks guard rejects unsafe XLSX before decompression', () => {
  const zipBomb = buildSyntheticZipBuffer([
    { name: 'xl/worksheets/sheet1.xml', uncompressedSize: 60 * 1024 * 1024 },
  ]);
  const bombRes = inspectXlsxZipSafety(zipBomb, 50 * 1024 * 1024, 500);
  assert.equal(bombRes.ok, false);
  assert.equal(bombRes.reason, 'ZIP_BOMB_DETECTED');

  const extLinkZip = buildSyntheticZipBuffer([
    { name: 'xl/externalLinks/externalLink1.xml', uncompressedSize: 1024 },
  ]);
  const extRes = inspectXlsxZipSafety(extLinkZip, 50 * 1024 * 1024, 500);
  assert.equal(extRes.ok, false);
  assert.equal(extRes.reason, 'EXTERNAL_WORKBOOK_LINKS_NOT_ALLOWED');
});

test('Phase 4.1 Test 7: Rejects duplicate column mappings, ambiguous labels, and clinicId mismatch', async () => {
  // 1. Duplicate column mapping (Mobile Number + Phone both map to mobile)
  const dupWb = new ExcelJS.Workbook();
  const dupWs = dupWb.addWorksheet('Patients');
  dupWs.addRow(['Full Name *', 'Mobile Number', 'Phone']);
  dupWs.addRow(['Asha', '9876543210', '9876543211']);
  const dupBuf = Buffer.from(await dupWb.xlsx.writeBuffer());

  await assert.rejects(
    () =>
      parsePatientImportWorkbook({
        buffer: dupBuf,
        expectedFormVersionId: null,
        branchSchema: [],
      }),
    (err: { code?: string }) => err.code === 'DUPLICATE_COLUMN_MAPPING'
  );

  // 2. Ambiguous dynamic field label
  const ambigSchema: ResolvedFieldSchema[] = [
    { ...SAMPLE_DYNAMIC_SCHEMA[0], id: 'f1', field_key: 'note_one', label: 'Notes', field_type: 'text', options: [] },
    { ...SAMPLE_DYNAMIC_SCHEMA[0], id: 'f2', field_key: 'note_two', label: 'Notes', field_type: 'text', options: [] },
  ];
  const ambigWb = new ExcelJS.Workbook();
  const ambigWs = ambigWb.addWorksheet('Patients');
  ambigWs.addRow(['Full Name *', 'Notes']);
  ambigWs.addRow(['Asha', 'Some note']);
  const ambigBuf = Buffer.from(await ambigWb.xlsx.writeBuffer());

  await assert.rejects(
    () =>
      parsePatientImportWorkbook({
        buffer: ambigBuf,
        expectedFormVersionId: null,
        branchSchema: ambigSchema,
      }),
    (err: { code?: string }) => err.code === 'AMBIGUOUS_COLUMN_HEADER'
  );

  // 3. _HealthivaMeta clinicId mismatch
  const tplBuf = await generatePatientImportTemplateWorkbook({
    clinicId: 'clinic-A',
    clinicName: 'Clinic A',
    formDefinitionId: 'def-1',
    formVersionId: 'ver-1',
    versionNumber: 1,
    dynamicFields: [],
  });
  const wbTpl = new ExcelJS.Workbook();
  await wbTpl.xlsx.load(tplBuf as unknown as ArrayBuffer);
  wbTpl.getWorksheet('Patients')!.addRow(['Asha', '9876543210', 'female', '1990-01-01', '', '']);
  const filledBuf = Buffer.from(await wbTpl.xlsx.writeBuffer());

  await assert.rejects(
    () =>
      parsePatientImportWorkbook({
        buffer: filledBuf,
        expectedClinicId: 'clinic-B',
        expectedFormDefinitionId: 'def-1',
        expectedFormVersionId: 'ver-1',
        branchSchema: [],
      }),
    (err: { code?: string }) => err.code === 'TEMPLATE_CLINIC_MISMATCH'
  );
});

test('Phase 4.1 Test 8: Export row limit throws EXPORT_ROW_LIMIT_EXCEEDED instead of truncating', () => {
  assert.doesNotThrow(() => assertExportRowCountWithinLimit(25_000, 25_000));
  assert.throws(
    () => assertExportRowCountWithinLimit(25_001, 25_000),
    (err: { code?: string; statusCode?: number }) =>
      err.code === 'EXPORT_ROW_LIMIT_EXCEEDED' && err.statusCode === 400
  );
});

test('Phase 4.1 Test 9: resolveRoleEffectivePermissions respects empty [] override & import/export independence', () => {
  const emptyOverridePerms = resolveRoleEffectivePermissions({
    roleId: 'role-recep',
    roleName: 'Receptionist',
    isCustom: false,
    canPrescribe: false,
    orgRolePermCodes: [],
    defaultRolePermCodes: ['patient.register'],
    roleOverrides: { 'role-recep': [] },
  });
  assert.deepEqual(emptyOverridePerms, []);

  const importOnlyPerms = resolveRoleEffectivePermissions({
    roleId: 'role-recep',
    roleName: 'Receptionist',
    isCustom: false,
    canPrescribe: false,
    orgRolePermCodes: ['patient.import'],
    defaultRolePermCodes: ['patient.register'],
    roleOverrides: null,
  });
  assert.deepEqual(importOnlyPerms, ['patient.import']);
});

function buildRealDeflatedZip(entries: Array<{ name: string; content: Buffer; spoofedCdUncompressedSize?: number }>): Buffer {
  const localParts: Buffer[] = [];
  const cdParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const compressed = zlib.deflateRawSync(entry.content);
    const localHeader = Buffer.alloc(30 + nameBuf.length);
    localHeader.writeUInt32LE(0x04034b50, 0); // PK\x03\x04
    localHeader.writeUInt16LE(8, 8); // DEFLATE
    localHeader.writeUInt32LE(compressed.length, 18);
    localHeader.writeUInt32LE(entry.content.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    nameBuf.copy(localHeader, 30);

    const cd = Buffer.alloc(46 + nameBuf.length);
    cd.writeUInt32LE(0x02014b50, 0); // PK\x01\x02
    cd.writeUInt16LE(8, 10); // DEFLATE
    cd.writeUInt32LE(compressed.length, 20);
    cd.writeUInt32LE(entry.spoofedCdUncompressedSize ?? entry.content.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt32LE(offset, 42);
    nameBuf.copy(cd, 46);

    localParts.push(localHeader, compressed);
    cdParts.push(cd);
    offset += localHeader.length + compressed.length;
  }

  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([...localParts, cdBuf, eocd]);
}

test('Phase 4.1 Test 10: Actual bounded ZIP decompression catches spoofed CD sizes & external .rels', () => {
  const spoofedBomb = buildRealDeflatedZip([
    {
      name: 'xl/worksheets/sheet1.xml',
      content: Buffer.alloc(120 * 1024, 'A'),
      spoofedCdUncompressedSize: 16,
    },
  ]);
  const bombCheck = inspectXlsxZipSafety(spoofedBomb, 50 * 1024, 500);
  assert.equal(bombCheck.ok, false);
  assert.equal(bombCheck.reason, 'ZIP_BOMB_DETECTED');

  const externalRelsZip = buildRealDeflatedZip([
    {
      name: 'xl/_rels/workbook.xml.rels',
      content: Buffer.from(
        '<Relationships><Relationship Id="rId1" Target="https://evil.example/book.xlsx" TargetMode="External"/></Relationships>',
        'utf8'
      ),
    },
  ]);
  const relsCheck = inspectXlsxZipSafety(externalRelsZip, 5 * 1024 * 1024, 500);
  assert.equal(relsCheck.ok, false);
  assert.equal(relsCheck.reason, 'EXTERNAL_WORKBOOK_LINKS_NOT_ALLOWED');
});

test('Phase 4.1 Test 11: Custom role named Owner and malformed roleOverrides fail closed', () => {
  const spoofedOwnerPerms = resolveRoleEffectivePermissions({
    roleId: 'custom-role-uuid-not-canonical',
    roleName: '  Owner  ',
    isCustom: true,
    canPrescribe: false,
    orgRolePermCodes: [],
    defaultRolePermCodes: [],
    roleOverrides: null,
  });
  assert.deepEqual(spoofedOwnerPerms, []);

  const malformedOverridePerms = resolveRoleEffectivePermissions({
    roleId: 'role-recep',
    roleName: 'Receptionist',
    isCustom: false,
    canPrescribe: false,
    orgRolePermCodes: [],
    defaultRolePermCodes: ['patient.register'],
    roleOverrides: { 'role-recep': 'not-an-array' as unknown as string[] },
  });
  assert.deepEqual(malformedOverridePerms, []);
});

test('Phase 4.1 Test 12: Upload content fingerprint rejects changed values/workbooks on retry & allows partial recovery', () => {
  const rowA = { clientRowId: '', rowNumber: 1, fullName: 'Asha Patel', mobile: '9876543210' };
  const rowB = { clientRowId: '', rowNumber: 1, fullName: 'Rohan Shah', mobile: '9876543210' };
  const idA = resolveImportClientRowId(rowA, 0);
  const idB = resolveImportClientRowId(rowB, 0);
  assert.notEqual(idA, idB, 'Different row content at same index must produce different clientRowId');

  const rawA = buildCanonicalRawPayload(rowA);
  const rawB = buildCanonicalRawPayload(rowB);
  const existingMap = new Map<string, Record<string, unknown>>([[idA, rawA]]);

  // 1. Identical retry passes
  assert.doesNotThrow(() =>
    assertRetryDatasetMatchesExisting({
      existingRawByClientId: existingMap,
      incomingRows: [{ clientRowId: idA, rawPayload: rawA }],
      expectedTotalRows: 1,
    })
  );

  // 2. Changed values with identical clientRowId rejected
  assert.throws(
    () =>
      assertRetryDatasetMatchesExisting({
        existingRawByClientId: existingMap,
        incomingRows: [{ clientRowId: idA, rawPayload: rawB }],
        expectedTotalRows: 1,
      }),
    (err: { code?: string }) => err.code === 'WORKBOOK_MISMATCH_ON_RETRY'
  );

  // 3. Changed workbook with identical row count rejected
  assert.throws(
    () =>
      assertRetryDatasetMatchesExisting({
        existingRawByClientId: existingMap,
        incomingRows: [{ clientRowId: idB, rawPayload: rawB }],
        expectedTotalRows: 1,
      }),
    (err: { code?: string }) => err.code === 'WORKBOOK_MISMATCH_ON_RETRY'
  );

  // 4. Partial upload failure recovery (row 1 persisted, row 2 missing) passes when row 1 matches
  assert.doesNotThrow(() =>
    assertRetryDatasetMatchesExisting({
      existingRawByClientId: existingMap,
      incomingRows: [
        { clientRowId: idA, rawPayload: rawA },
        { clientRowId: idB, rawPayload: rawB },
      ],
      expectedTotalRows: 2,
    })
  );
});

test('Phase 4.2 Auth Regression 13: server-auth fails closed when Supabase env vars are missing (no hardcoded fallback)', () => {
  const prevUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const prevSupaUrl = process.env.SUPABASE_URL;
  const prevAnon = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  const prevSupaAnon = process.env.SUPABASE_ANON_KEY;
  const prevSvc = process.env.SUPABASE_SERVICE_ROLE_KEY;

  try {
    delete process.env.NEXT_PUBLIC_SUPABASE_URL;
    delete process.env.SUPABASE_URL;
    delete process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
    delete process.env.SUPABASE_ANON_KEY;
    delete process.env.SUPABASE_SERVICE_ROLE_KEY;

    assert.throws(
      () => getAuthenticatedClient('dummy-token'),
      /NEXT_PUBLIC_SUPABASE_URL and NEXT_PUBLIC_SUPABASE_ANON_KEY must be configured/
    );
    assert.throws(
      () => getServiceRoleClient(),
      /NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required/
    );
  } finally {
    if (prevUrl !== undefined) process.env.NEXT_PUBLIC_SUPABASE_URL = prevUrl;
    if (prevSupaUrl !== undefined) process.env.SUPABASE_URL = prevSupaUrl;
    if (prevAnon !== undefined) process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = prevAnon;
    if (prevSupaAnon !== undefined) process.env.SUPABASE_ANON_KEY = prevSupaAnon;
    if (prevSvc !== undefined) process.env.SUPABASE_SERVICE_ROLE_KEY = prevSvc;
  }
});

test('Phase 4.2 Auth Regression 14: authorizeRequest rejects missing, invalid, and wrong-project tokens with 401', async () => {
  // 1. Missing Authorization header -> 401
  const missingRes = await authorizeRequest(
    new Request('http://127.0.0.1:3005/api/patients/import/context')
  );
  assert.equal(missingRes.authorized, false);
  assert.equal(missingRes.status, 401);

  // 2. Invalid / wrong-project token rejected by configured Auth endpoint -> 401
  const stubServer = http.createServer((_req, res) => {
    res.writeHead(401, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ message: 'invalid JWT: wrong project' }));
  });
  await new Promise<void>((resolve) => stubServer.listen(0, '127.0.0.1', resolve));
  const address = stubServer.address();
  const port = typeof address === 'object' && address ? address.port : 0;

  const prevUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const prevAnon = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  try {
    process.env.NEXT_PUBLIC_SUPABASE_URL = `http://127.0.0.1:${port}`;
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'test-anon-key';

    const invalidRes = await authorizeRequest(
      new Request('http://127.0.0.1:3005/api/patients/import/context', {
        headers: { Authorization: 'Bearer wrong-project.jwt.token' },
      })
    );
    assert.equal(invalidRes.authorized, false);
    assert.equal(invalidRes.status, 401);
  } finally {
    if (prevUrl !== undefined) process.env.NEXT_PUBLIC_SUPABASE_URL = prevUrl;
    else delete process.env.NEXT_PUBLIC_SUPABASE_URL;
    if (prevAnon !== undefined) process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = prevAnon;
    else delete process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
    await new Promise<void>((resolve) => stubServer.close(() => resolve()));
  }
});

test('Export resolves single_select, radio, dropdown, and multi_select option IDs to labels with historical & import compatibility', async () => {
  const activeSchema: ResolvedFieldSchema[] = [
    {
      id: 'f-bg',
      field_key: 'blood_group',
      label: 'Blood Group',
      field_type: 'single_select',
      widget_type: 'dropdown',
      is_required: false,
      is_searchable: true,
      is_hidden: false,
      display_order: 1,
      options: [
        { id: 'opt_a_pos', label: 'A+' },
        { id: 'opt_b_pos', label: 'B+' },
        { id: 'opt_ab_pos', label: 'AB+' },
        { id: 'opt_formula', label: '=1+1' },
      ],
    },
    {
      id: 'f-ref',
      field_key: 'referral_source',
      label: 'Referral Source',
      field_type: 'single_select',
      widget_type: 'radio',
      is_required: false,
      is_searchable: false,
      is_hidden: false,
      display_order: 2,
      options: [
        { id: 'opt_walkin', label: 'Walk-in' },
        { id: 'opt_doc', label: 'Doctor Referral' },
      ],
    },
    {
      id: 'f-alg',
      field_key: 'known_allergies',
      label: 'Known Allergies',
      field_type: 'multi_select',
      widget_type: 'default',
      is_required: false,
      is_searchable: false,
      is_hidden: false,
      display_order: 3,
      options: [
        { id: 'opt_pen', label: 'Penicillin' },
        { id: 'opt_sulfa', label: 'Sulfa' },
        { id: 'opt_dust', label: 'Dust' },
      ],
    },
  ];

  const v1Schema: ResolvedFieldSchema[] = [
    {
      ...activeSchema[0],
      options: [
        { id: 'opt_a_pos', label: 'A+ (Legacy)' },
        { id: 'opt_legacy_grp', label: 'Bombay Blood' },
      ],
    },
  ];

  const historicalSchemaByVersionId = new Map<string, ResolvedFieldSchema[]>([
    ['ver-v1', v1Schema],
  ]);

  const patients: ExportPatientRecord[] = [
    {
      id: 'p-1',
      patient_code: 'PT-101',
      full_name: 'Riya Patel',
      mobile: '+919876543211',
      gender: 'female',
      date_of_birth: '1994-05-10',
      email: 'riya@example.com',
      address: 'Surat',
      status: 'active',
      created_at: '2026-12-15T10:00:00Z',
      form_version_id: 'ver-v2',
      custom_fields: {
        blood_group: 'opt_a_pos',
        referral_source: 'opt_walkin',
        known_allergies: ['opt_pen', 'opt_sulfa'],
      },
    },
    {
      id: 'p-2',
      patient_code: 'PT-102',
      full_name: 'Karan Shah',
      mobile: '+919876543212',
      gender: 'male',
      date_of_birth: '1990-03-15',
      email: null,
      address: null,
      status: 'active',
      created_at: '2026-12-15T10:05:00Z',
      form_version_id: 'ver-v1',
      custom_fields: {
        blood_group: 'opt_legacy_grp',
        referral_source: '',
        known_allergies: [],
      },
    },
    {
      id: 'p-3',
      patient_code: 'PT-103',
      full_name: 'Meera Joshi',
      mobile: '+919876543213',
      gender: 'female',
      date_of_birth: null,
      email: null,
      address: null,
      status: 'active',
      created_at: '2026-12-15T10:10:00Z',
      form_version_id: null,
      custom_fields: {
        blood_group: 'O-',
        referral_source: 'opt_unknown_99',
        known_allergies: ['opt_unknown_allergy'],
      },
    },
    {
      id: 'p-4',
      patient_code: 'PT-104',
      full_name: 'Dev Mehta',
      mobile: '+919876543214',
      gender: 'male',
      date_of_birth: null,
      email: null,
      address: null,
      status: 'active',
      created_at: '2026-12-15T10:15:00Z',
      form_version_id: 'ver-v2',
      custom_fields: {
        blood_group: 'opt_formula',
      },
    },
  ];

  const dynCols = buildExportDynamicColumns({
    activeSchema,
    historicalSchemas: [v1Schema],
    patients,
  });

  const exportBuf = await generatePatientExportWorkbook({
    patients,
    dynamicColumns: dynCols,
    activeSchema,
    historicalSchemaByVersionId,
  });

  const reopened = new ExcelJS.Workbook();
  await reopened.xlsx.load(exportBuf as unknown as ArrayBuffer);
  const sheet = reopened.getWorksheet('Patients')!;

  // Row 2: Active v2 option IDs -> human-readable labels
  assert.equal(sheet.getRow(2).getCell(10).value, 'A+');
  assert.equal(sheet.getRow(2).getCell(11).value, 'Walk-in');
  assert.equal(sheet.getRow(2).getCell(12).value, 'Penicillin, Sulfa');

  // Row 3: Historical v1 option ID -> historical label; empty fields preserved
  assert.equal(sheet.getRow(3).getCell(10).value, 'Bombay Blood');
  assert.equal(sheet.getRow(3).getCell(11).value, '');
  assert.equal(sheet.getRow(3).getCell(12).value, '');

  // Row 4: Existing readable value & unknown option IDs preserved safely
  assert.equal(sheet.getRow(4).getCell(10).value, 'O-');
  assert.equal(sheet.getRow(4).getCell(11).value, 'opt_unknown_99');
  assert.equal(sheet.getRow(4).getCell(12).value, 'opt_unknown_allergy');

  // Row 5: Formula-injection protection preserved on resolved option label
  assert.equal(sheet.getRow(5).getCell(10).value, "'=1+1");

  // Import compatibility: re-importing Row 2's exported display values maps back to option IDs
  const roundTripWb = new ExcelJS.Workbook();
  const rtSheet = roundTripWb.addWorksheet('Patients');
  rtSheet.addRow(['Full Name', 'Mobile Number', 'Blood Group', 'Referral Source', 'Known Allergies']);
  rtSheet.addRow([
    'Riya Patel',
    '+919876543211',
    sheet.getRow(2).getCell(10).value,
    sheet.getRow(2).getCell(11).value,
    sheet.getRow(2).getCell(12).value,
  ]);
  const rtBuf = Buffer.from(await roundTripWb.xlsx.writeBuffer());
  const parsed = await parsePatientImportWorkbook({
    buffer: rtBuf,
    expectedFormVersionId: null,
    branchSchema: activeSchema,
  });
  assert.equal(parsed.rows.length, 1);
  assert.equal(parsed.rows[0].customFields?.blood_group, 'opt_a_pos');
  assert.equal(parsed.rows[0].customFields?.referral_source, 'opt_walkin');
  assert.deepEqual(parsed.rows[0].customFields?.known_allergies, ['opt_pen', 'opt_sulfa']);
});

test('Phone export writes explicit text without apostrophe, preserves formula protection, and imports both modern and legacy apostrophe phones', async () => {
  assert.equal(formatExportPhoneCell('+919876543210'), '+919876543210');
  assert.equal(formatExportPhoneCell('09876543210'), '09876543210');
  assert.equal(formatExportPhoneCell('+HYPERLINK("http://evil")'), "'+HYPERLINK(\"http://evil\")");
  assert.equal(formatExportPhoneCell('=1+1'), "'=1+1");

  const phoneFieldSchema: ResolvedFieldSchema[] = [
    {
      id: 'f-alt-phone',
      field_key: 'alt_phone',
      label: 'Alternate Phone',
      field_type: 'phone',
      widget_type: 'default',
      is_required: false,
      is_searchable: false,
      is_hidden: false,
      display_order: 1,
    },
  ];

  const patients: ExportPatientRecord[] = [
    {
      id: 'p-ph-1',
      patient_code: 'PT-201',
      full_name: 'Asha',
      mobile: '+919876543210',
      gender: 'female',
      date_of_birth: null,
      email: null,
      address: null,
      status: 'active',
      created_at: '2026-12-16T08:00:00Z',
      form_version_id: null,
      custom_fields: { alt_phone: '+919811122233' },
    },
    {
      id: 'p-ph-2',
      patient_code: 'PT-202',
      full_name: 'Ravi',
      mobile: '09876543211',
      gender: 'male',
      date_of_birth: null,
      email: null,
      address: null,
      status: 'active',
      created_at: '2026-12-16T08:01:00Z',
      form_version_id: null,
      custom_fields: {},
    },
  ];

  const dynCols = buildExportDynamicColumns({
    activeSchema: phoneFieldSchema,
    historicalSchemas: [],
    patients,
  });

  const exportBuf = await generatePatientExportWorkbook({
    patients,
    dynamicColumns: dynCols,
    activeSchema: phoneFieldSchema,
  });

  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(exportBuf as unknown as ArrayBuffer);
  const sheet = wb.getWorksheet('Patients')!;
  assert.equal(sheet.getRow(2).getCell(3).value, '+919876543210');
  assert.equal(sheet.getRow(2).getCell(3).numFmt, '@');
  assert.equal(sheet.getRow(2).getCell(10).value, '+919811122233');
  assert.equal(sheet.getRow(2).getCell(10).numFmt, '@');
  assert.equal(sheet.getRow(3).getCell(3).value, '09876543211');
  assert.equal(sheet.getRow(3).getCell(3).numFmt, '@');

  // Round-trip import: modern +91, 0-prefixed, legacy '+91, and reject invalid '=1+1
  const rtWb = new ExcelJS.Workbook();
  const rtSheet = rtWb.addWorksheet('Patients');
  rtSheet.addRow(['Full Name', 'Mobile Number', 'Alternate Phone']);
  rtSheet.addRow(['Modern Phone', '+919876543210', '+919811122233']);
  rtSheet.addRow(['Legacy Apostrophe', "'+919876543212", "'+919822233344"]);
  rtSheet.addRow(['Bad Apostrophe', "'=1+1", "'=SUM(1,2)"]);

  const rtBuf = Buffer.from(await rtWb.xlsx.writeBuffer());
  const parsed = await parsePatientImportWorkbook({
    buffer: rtBuf,
    expectedFormVersionId: null,
    branchSchema: phoneFieldSchema,
  });
  assert.equal(parsed.rows.length, 3);
  assert.equal(parsed.rows[0].mobile, '+919876543210');
  assert.equal(parsed.rows[0].customFields?.alt_phone, '+919811122233');
  assert.equal(parsed.rows[1].mobile, '+919876543212');
  assert.equal(parsed.rows[1].customFields?.alt_phone, '+919822233344');
  // Bad apostrophe string was NOT stripped so phone validation will reject it
  assert.equal(parsed.rows[2].mobile, "'=1+1");
  assert.equal(parsed.rows[2].customFields?.alt_phone, "'=SUM(1,2)");
});

test('Patient directory cache deduplicates concurrent fetches, respects 120s TTL, and clears on invalidation or scope change', async () => {
  clearPatientDirectoryCache();
  let networkCalls = 0;
  const permSig = buildPermissionSignature({
    userRole: 'receptionist',
    isOwner: false,
    isPrimaryOwner: false,
    userPermissions: ['patient.register' as const],
  });
  const scopeSig = `user-1:org-1:${permSig}`;
  const key = buildPatientDirectoryCacheKey({
    userId: 'user-1',
    organizationId: 'org-1',
    clinicId: 'clinic-1',
    permissionSignature: permSig,
    query: '',
    status: 'all',
    sort: 'created_at:desc',
    page: 1,
    pageSize: 15,
  });

  const makePayload = () => ({
    patients: [],
    summary: { total: 0, active: 0, inactive: 0, archived: 0, recentlyRegistered: 0 },
    totalPages: 1,
    totalCount: 0,
  });

  // Concurrent requests share a single fetcher call
  const [r1, r2] = await Promise.all([
    fetchPatientDirectoryWithCache({
      key,
      scopeSignature: scopeSig,
      fetcher: async () => {
        networkCalls++;
        await new Promise((r) => setTimeout(r, 15));
        return makePayload();
      },
    }),
    fetchPatientDirectoryWithCache({
      key,
      scopeSignature: scopeSig,
      fetcher: async () => {
        networkCalls++;
        return makePayload();
      },
    }),
  ]);
  assert.equal(networkCalls, 1);
  assert.equal(r1.fromCache || r2.fromCache, false);
  assert.equal(r2.deduplicated, true);

  // Subsequent call within 120s hits memory cache (0 network calls)
  const r3 = await fetchPatientDirectoryWithCache({
    key,
    scopeSignature: scopeSig,
    fetcher: async () => {
      networkCalls++;
      return makePayload();
    },
  });
  assert.equal(r3.fromCache, true);
  assert.equal(networkCalls, 1);

  // Explicit invalidation forces refetch
  invalidatePatientDirectoryCache();
  const r4 = await fetchPatientDirectoryWithCache({
    key,
    scopeSignature: scopeSig,
    fetcher: async () => {
      networkCalls++;
      return makePayload();
    },
  });
  assert.equal(r4.fromCache, false);
  assert.equal(networkCalls, 2);

  // Scope/permission change clears prior cache
  const changedScope = `user-1:org-2:${permSig}`;
  const otherOrgKey = buildPatientDirectoryCacheKey({
    userId: 'user-1',
    organizationId: 'org-2',
    clinicId: 'clinic-2',
    permissionSignature: permSig,
    query: '',
    status: 'all',
    sort: 'created_at:desc',
    page: 1,
    pageSize: 15,
  });
  await fetchPatientDirectoryWithCache({
    key: otherOrgKey,
    scopeSignature: changedScope,
    fetcher: async () => {
      networkCalls++;
      return makePayload();
    },
  });
  assert.equal(networkCalls, 3);
  clearPatientDirectoryCache();
});

test('bulkTransitionPatientStatus validates permissions/branch/bounds and delegates atomically to fn_transition_patient_lifecycle_batch', async () => {
  const clinicA = '11111111-1111-4111-8111-111111111111';
  const clinicB = '22222222-2222-4222-8222-222222222222';
  const pActive = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
  const pInactive = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2';
  const pArchived = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3';

  const rpcCalls: Array<{ fn: string; args: Record<string, unknown> }> = [];
  const mockClient = {} as Parameters<typeof bulkDeactivatePatients>[0]['ctx']['client'];
  const mockRpcClient = {
    async rpc(fn: string, args: Record<string, unknown>) {
      rpcCalls.push({ fn, args });
      return {
        data: {
          targetStatus: args.p_target_status,
          updatedCount: (args.p_patient_ids as string[]).length,
          skippedCount: 0,
          failedCount: 0,
          updatedIds: args.p_patient_ids,
          skipped: [],
          failed: [],
        },
        error: null,
      };
    },
  } as unknown as Parameters<typeof bulkDeactivatePatients>[0]['ctx']['rpcClient'];

  const baseCtx = {
    client: mockClient,
    rpcClient: mockRpcClient,
    userId: 'user-1',
    organizationId: 'org-1',
    entitlements: { isWriteLocked: false } as Parameters<typeof bulkDeactivatePatients>[0]['ctx']['entitlements'],
    userPermissions: ['patient.register' as const],
    isOwner: false,
    assignedBranchIds: [clinicA],
  };

  // 1. Unauthorized user -> 403
  const unauthRes = await bulkDeactivatePatients({
    ctx: { ...baseCtx, userPermissions: [] },
    clinicId: clinicA,
    patientIds: [pActive],
  });
  assert.equal(unauthRes.success, false);
  assert.equal(unauthRes.status, 403);

  // 2. Branch-scoped user targeting unassigned branch -> 403
  const outOfBranchRes = await bulkDeactivatePatients({
    ctx: baseCtx,
    clinicId: clinicB,
    patientIds: [pActive],
  });
  assert.equal(outOfBranchRes.success, false);
  assert.equal(outOfBranchRes.status, 403);

  // 3. Deduplicates IDs and delegates atomically to fn_transition_patient_lifecycle_batch
  const deactRes = await bulkDeactivatePatients({
    ctx: baseCtx,
    clinicId: clinicA,
    patientIds: [pActive, pActive, pInactive],
  });
  assert.equal(deactRes.success, true);
  assert.equal(rpcCalls[0].fn, 'fn_transition_patient_lifecycle_batch');
  assert.deepEqual(rpcCalls[0].args.p_patient_ids, [pActive, pInactive]);
  assert.equal(rpcCalls[0].args.p_target_status, 'inactive');

  // 4. Archive and Restore transitions
  const archRes = await bulkTransitionPatientStatus({
    ctx: baseCtx,
    clinicId: clinicA,
    patientIds: [pInactive],
    targetStatus: 'archived',
  });
  assert.equal(archRes.success, true);
  assert.equal(rpcCalls[1].args.p_target_status, 'archived');

  const restoreRes = await bulkTransitionPatientStatus({
    ctx: { ...baseCtx, isOwner: true },
    clinicId: clinicB,
    patientIds: [pArchived],
    targetStatus: 'active',
  });
  assert.equal(restoreRes.success, true);
  assert.equal(rpcCalls[2].args.p_target_status, 'active');
});

test('Shared error mapper scrubs raw PostgreSQL errors and maps lifecycle codes to friendly messages', () => {
  const rawDb = mapHttpErrorToFriendlyMessage(
    500,
    'new row violates row-level security policy for table "patients" (SQLSTATE 42501)'
  );
  assert.doesNotMatch(rawDb.message, /postgres|sqlstate|row-level security|patients/i);
  assert.match(rawDb.message, /something went wrong/i);

  const ongoing = mapBulkLifecycleFailureReason('ONGOING_CLINICAL_CARE');
  assert.match(ongoing, /active consultation or queue visit today/i);

  const branchScope = mapHttpErrorToFriendlyMessage(403, undefined, 'OUT_OF_BRANCH_SCOPE');
  assert.match(branchScope.message, /outside your assigned access scope/i);
});
