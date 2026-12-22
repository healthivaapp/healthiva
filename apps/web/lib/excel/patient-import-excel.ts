import ExcelJS from 'exceljs';
import type { ResolvedFieldSchema } from '@/lib/services/form-service';
import { escapeExcelFormulaInjection } from '@/lib/services/patient-export-service';
import { normalizePhoneNumber } from '@/lib/validation/custom-fields';
import {
  buildCanonicalRawPayload,
  computeRowContentHash,
  ImportExportServiceError,
} from '@/lib/services/patient-import-service';
import type { ImportRowValidationInput } from '@/lib/validation/patient-import-validation';
import {
  getExcelOperationalLimits,
  hasXlsxZipMagicBytes,
  inspectXlsxZipSafety,
} from '@/lib/excel/excel-config';

if (typeof window !== 'undefined') {
  throw new Error('patient-import-excel is strictly server-only.');
}

const META_SHEET_NAME = '_HealthivaMeta';
const PATIENTS_SHEET_NAME = 'Patients';
const INSTRUCTIONS_SHEET_NAME = 'Instructions';

const IGNORED_BRANCH_HEADERS = new Set([
  'branch',
  'branch_id',
  'branch_name',
  'clinic',
  'clinic_id',
  'clinic_name',
  'primary_clinic_id',
]);

interface TemplateColumnMeta {
  colIndex: number;
  header: string;
  fieldKey: string;
  isStandard: boolean;
  fieldType: string;
}

interface TemplateMetadataPayload {
  schemaVersion: number;
  clinicId: string;
  formDefinitionId: string | null;
  formVersionId: string | null;
  versionNumber: number;
  columns: TemplateColumnMeta[];
}

export interface ErrorReportRowItem {
  rowNumber: number;
  clientRowId: string;
  patientName: string;
  status: string;
  errorCode: string;
  message: string;
}

function normalizeHeaderKey(header: string): string {
  return header
    .replace(/\*/g, '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

const STANDARD_HEADER_MAP: Record<string, string> = {
  full_name: 'full_name',
  patient_name: 'full_name',
  name: 'full_name',
  mobile: 'mobile',
  mobile_number: 'mobile',
  phone: 'mobile',
  phone_number: 'mobile',
  gender: 'gender',
  sex: 'gender',
  date_of_birth: 'date_of_birth',
  dob: 'date_of_birth',
  birth_date: 'date_of_birth',
  email: 'email',
  email_address: 'email',
  address: 'address',
  patient_code: 'patient_code',
};

function styleHeaderRow(row: ExcelJS.Row): void {
  row.height = 26;
  row.eachCell((cell) => {
    cell.font = { bold: true, color: { argb: 'FFFFFFFF' }, size: 11 };
    cell.fill = {
      type: 'pattern',
      pattern: 'solid',
      fgColor: { argb: 'FF009FE3' },
    };
    cell.alignment = { vertical: 'middle', horizontal: 'left' };
    cell.border = {
      bottom: { style: 'thin', color: { argb: 'FF0284C7' } },
    };
  });
}

function getOptionLabels(field: ResolvedFieldSchema): string[] {
  if (!Array.isArray(field.options)) return [];
  return field.options
    .filter((o: { is_archived?: boolean; label?: string }) => !o.is_archived && o.label)
    .map((o: { label: string }) => String(o.label).trim())
    .filter(Boolean);
}

/**
 * Generates a dynamic Excel (.xlsx) import template for a specific clinic's
 * published patient form schema, including Instructions and hidden metadata.
 */
export async function generatePatientImportTemplateWorkbook(params: {
  clinicId: string;
  clinicName: string;
  formDefinitionId: string | null;
  formVersionId: string | null;
  versionNumber: number;
  dynamicFields: ResolvedFieldSchema[];
}): Promise<Buffer> {
  const {
    clinicId,
    clinicName,
    formDefinitionId,
    formVersionId,
    versionNumber,
    dynamicFields,
  } = params;

  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'Healthiva Clinic OS';
  workbook.created = new Date();

  const activeDynamic = dynamicFields.filter((f) => !f.is_hidden);

  // --------------------------------------------------------------------------
  // Worksheet 1: Patients
  // --------------------------------------------------------------------------
  const sheet = workbook.addWorksheet(PATIENTS_SHEET_NAME, {
    views: [{ state: 'frozen', ySplit: 1 }],
  });

  const standardCols: Array<{
    header: string;
    fieldKey: string;
    fieldType: string;
    width: number;
    numFmt?: string;
  }> = [
    { header: 'Full Name *', fieldKey: 'full_name', fieldType: 'text', width: 28 },
    { header: 'Mobile Number', fieldKey: 'mobile', fieldType: 'phone', width: 18, numFmt: '@' },
    { header: 'Gender', fieldKey: 'gender', fieldType: 'single_select', width: 14 },
    { header: 'Date of Birth', fieldKey: 'date_of_birth', fieldType: 'date', width: 16, numFmt: 'yyyy-mm-dd' },
    { header: 'Email', fieldKey: 'email', fieldType: 'email', width: 26 },
    { header: 'Address', fieldKey: 'address', fieldType: 'long_text', width: 34 },
  ];

  const dynamicCols = activeDynamic.map((f) => ({
    header: `${f.label}${f.is_required ? ' *' : ''}`,
    fieldKey: f.field_key,
    fieldType: f.field_type,
    width: Math.min(36, Math.max(18, f.label.length + 6)),
    numFmt:
      f.field_type === 'phone' || f.field_type === 'text' || f.field_type === 'long_text'
        ? '@'
        : f.field_type === 'date'
        ? 'yyyy-mm-dd'
        : undefined,
    field: f,
  }));

  const allHeaders = [
    ...standardCols.map((c) => c.header),
    ...dynamicCols.map((c) => c.header),
  ];

  const headerRow = sheet.addRow(allHeaders);
  styleHeaderRow(headerRow);

  const metaColumns: TemplateColumnMeta[] = [];

  standardCols.forEach((col, i) => {
    const colIndex = i + 1;
    const xlCol = sheet.getColumn(colIndex);
    xlCol.width = col.width;
    if (col.numFmt) xlCol.numFmt = col.numFmt;
    metaColumns.push({
      colIndex,
      header: col.header,
      fieldKey: col.fieldKey,
      isStandard: true,
      fieldType: col.fieldType,
    });
  });

  dynamicCols.forEach((col, i) => {
    const colIndex = standardCols.length + i + 1;
    const xlCol = sheet.getColumn(colIndex);
    xlCol.width = col.width;
    if (col.numFmt) xlCol.numFmt = col.numFmt;
    metaColumns.push({
      colIndex,
      header: col.header,
      fieldKey: col.fieldKey,
      isStandard: false,
      fieldType: col.fieldType,
    });
  });

  // Apply Excel dropdown validations on rows 2..501
  const genderColIdx = 3;
  for (let r = 2; r <= 501; r++) {
    sheet.getCell(r, genderColIdx).dataValidation = {
      type: 'list',
      allowBlank: true,
      formulae: ['"male,female,other"'],
    };

    dynamicCols.forEach((col, i) => {
      const colIdx = standardCols.length + i + 1;
      if (col.fieldType === 'boolean') {
        sheet.getCell(r, colIdx).dataValidation = {
          type: 'list',
          allowBlank: !col.field.is_required,
          formulae: ['"true,false"'],
        };
      } else if (col.fieldType === 'single_select') {
        const labels = getOptionLabels(col.field);
        const joined = labels.join(',');
        if (labels.length > 0 && joined.length <= 240 && !joined.includes('"')) {
          sheet.getCell(r, colIdx).dataValidation = {
            type: 'list',
            allowBlank: !col.field.is_required,
            formulae: [`"${joined}"`],
          };
        }
      }
    });
  }

  // --------------------------------------------------------------------------
  // Worksheet 2: Instructions
  // --------------------------------------------------------------------------
  const info = workbook.addWorksheet(INSTRUCTIONS_SHEET_NAME);
  info.getColumn(1).width = 30;
  info.getColumn(2).width = 72;

  const titleRow = info.addRow(['Healthiva Patient Bulk Import Guide', `Target Branch: ${clinicName}`]);
  styleHeaderRow(titleRow);

  const instructionRows: Array<[string, string]> = [
    ['Required Fields', 'Full Name * is always required. Custom fields marked with * are required for this branch.'],
    ['Optional Fields', 'Mobile Number, Gender, Date of Birth, Email, and Address are optional. Missing mobile numbers are allowed.'],
    ['Patient Code', 'Do NOT enter Patient Codes. Healthiva automatically generates unique patient codes (e.g. PT-000001).'],
    ['Mobile Number Format', 'Store mobile numbers as text. Supports 10-digit Indian numbers (e.g. 9876543210) or E.164 (+919876543210).'],
    ['Date Formats', 'Use YYYY-MM-DD (e.g. 1992-08-15) or standard Excel Date cells. Future or ambiguous dates are rejected.'],
    ['Dropdowns & Options', 'Gender accepts male, female, or other. Dynamic dropdowns accept the exact option labels configured in Clinic Forms.'],
    ['Duplicate Patients', 'Same mobile + different name is allowed. Same name + same mobile triggers a warning where you choose Import Anyway or Skip.'],
    ['How to Upload', 'Fill rows starting at Row 2 in the "Patients" sheet, save as .xlsx, and upload in Healthiva. Do not rename headers or edit hidden metadata.'],
    ['Sample Row (Reference Only)', 'Full Name: Asha Patel | Mobile: 9876543210 | Gender: female | DOB: 1992-08-15 | Email: asha@example.com | Address: Vesu, Surat'],
  ];

  for (const [topic, detail] of instructionRows) {
    const r = info.addRow([topic, detail]);
    r.getCell(1).font = { bold: true };
    r.getCell(2).alignment = { wrapText: true };
  }

  // --------------------------------------------------------------------------
  // Worksheet 3: _HealthivaMeta (veryHidden)
  // --------------------------------------------------------------------------
  const metaSheet = workbook.addWorksheet(META_SHEET_NAME, { state: 'veryHidden' });
  const metaPayload: TemplateMetadataPayload = {
    schemaVersion: 1,
    clinicId,
    formDefinitionId,
    formVersionId,
    versionNumber,
    columns: metaColumns,
  };
  metaSheet.addRow([JSON.stringify(metaPayload)]);

  const arrayBuffer = await workbook.xlsx.writeBuffer();
  return Buffer.from(arrayBuffer);
}

function formatDateCellValue(val: ExcelJS.CellValue): { ok: true; value: string | null } | { ok: false } {
  if (val === null || val === undefined || val === '') {
    return { ok: true, value: null };
  }

  if (val instanceof Date) {
    if (Number.isNaN(val.getTime())) return { ok: false };
    const yyyy = val.getUTCFullYear();
    const mm = String(val.getUTCMonth() + 1).padStart(2, '0');
    const dd = String(val.getUTCDate()).padStart(2, '0');
    return { ok: true, value: `${yyyy}-${mm}-${dd}` };
  }

  const str = String(val).trim();
  if (!str) return { ok: true, value: null };

  // Strict YYYY-MM-DD
  if (/^\d{4}-\d{2}-\d{2}$/.test(str)) {
    const d = new Date(`${str}T00:00:00Z`);
    if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== str) {
      return { ok: false };
    }
    return { ok: true, value: str };
  }

  // DD/MM/YYYY or DD-MM-YYYY (unambiguous only if day > 12 or standard India DD/MM/YYYY)
  const dmy = str.match(/^(\d{2})[\/\-](\d{2})[\/\-](\d{4})$/);
  if (dmy) {
    const day = Number(dmy[1]);
    const month = Number(dmy[2]);
    const year = Number(dmy[3]);
    if (month < 1 || month > 12 || day < 1 || day > 31) return { ok: false };
    const iso = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    const d = new Date(`${iso}T00:00:00Z`);
    if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== iso) {
      return { ok: false };
    }
    return { ok: true, value: iso };
  }

  return { ok: false };
}

function extractPlainCellText(cell: ExcelJS.Cell): { hasFormula: boolean; text: string } {
  const val = cell.value;
  if (val === null || val === undefined) {
    return { hasFormula: false, text: '' };
  }
  if (
    cell.type === ExcelJS.ValueType.Formula ||
    (typeof val === 'object' && val !== null && ('formula' in val || 'sharedFormula' in val))
  ) {
    return { hasFormula: true, text: '' };
  }
  if (typeof val === 'object' && val !== null && 'richText' in val && Array.isArray(val.richText)) {
    return {
      hasFormula: false,
      text: val.richText.map((part) => part.text || '').join('').trim(),
    };
  }
  if (typeof val === 'object' && val !== null && 'text' in val) {
    return { hasFormula: false, text: String((val as { text: unknown }).text ?? '').trim() };
  }
  return { hasFormula: false, text: String(val).trim() };
}

function stripLegacyPhoneApostrophe(raw: string): string {
  if (!raw.startsWith("'")) return raw;
  const candidate = raw.slice(1).trim();
  if (!candidate) return raw;
  if (
    normalizePhoneNumber(candidate) !== null ||
    /^0?\d{10}$/.test(candidate.replace(/[\s\-()]/g, ''))
  ) {
    return candidate;
  }
  return raw;
}

function mapDynamicCellValue(
  cell: ExcelJS.Cell,
  field: ResolvedFieldSchema
): { ok: true; value: unknown } | { ok: false; error: string } {
  const extracted = extractPlainCellText(cell);
  if (extracted.hasFormula) {
    return { ok: false, error: 'Formula cells are not permitted in import workbooks.' };
  }

  if (field.field_type === 'date') {
    const dateRes = formatDateCellValue(cell.value);
    if (!dateRes.ok) {
      return { ok: false, error: `Invalid date value for ${field.label}.` };
    }
    return { ok: true, value: dateRes.value };
  }

  const raw =
    field.field_type === 'phone' ? stripLegacyPhoneApostrophe(extracted.text) : extracted.text;
  if (!raw) {
    return { ok: true, value: null };
  }

  if (field.field_type === 'boolean') {
    const lower = raw.toLowerCase();
    if (['true', 'yes', '1'].includes(lower)) return { ok: true, value: true };
    if (['false', 'no', '0'].includes(lower)) return { ok: true, value: false };
    return { ok: false, error: `Boolean field ${field.label} must be true/false or yes/no.` };
  }

  if (field.field_type === 'number' || field.field_type === 'decimal' || field.field_type === 'currency') {
    const num = Number(raw);
    if (Number.isNaN(num)) {
      return { ok: false, error: `Numeric field ${field.label} must be a valid number.` };
    }
    return { ok: true, value: num };
  }

  if (field.field_type === 'single_select' && Array.isArray(field.options)) {
    const match = field.options.find(
      (o: { id?: string; label?: string }) =>
        String(o.id || '').toLowerCase() === raw.toLowerCase() ||
        String(o.label || '').trim().toLowerCase() === raw.toLowerCase()
    );
    return { ok: true, value: match ? match.id : raw };
  }

  if (field.field_type === 'multi_select' && Array.isArray(field.options)) {
    const parts = raw.split(',').map((p) => p.trim()).filter(Boolean);
    const mapped = parts.map((part) => {
      const match = field.options.find(
        (o: { id?: string; label?: string }) =>
          String(o.id || '').toLowerCase() === part.toLowerCase() ||
          String(o.label || '').trim().toLowerCase() === part.toLowerCase()
      );
      return match ? match.id : part;
    });
    return { ok: true, value: mapped };
  }

  return { ok: true, value: raw };
}

export interface ParsedWorkbookResult {
  rows: ImportRowValidationInput[];
  ignoredBranchColumns: string[];
  formVersionId: string | null;
}

/**
 * Parses and validates an uploaded `.xlsx` workbook buffer into structured
 * `ImportRowValidationInput[]` rows using server-side schema verification.
 */
export async function parsePatientImportWorkbook(params: {
  buffer: Buffer;
  expectedClinicId?: string;
  expectedFormDefinitionId?: string | null;
  expectedFormVersionId: string | null;
  branchSchema: ResolvedFieldSchema[];
}): Promise<ParsedWorkbookResult> {
  const {
    buffer,
    expectedClinicId,
    expectedFormDefinitionId,
    expectedFormVersionId,
    branchSchema,
  } = params;
  const limits = getExcelOperationalLimits();

  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    throw new ImportExportServiceError('Uploaded Excel file is empty.', 400, 'EMPTY_WORKBOOK');
  }
  if (buffer.length > limits.maxUploadBytes) {
    throw new ImportExportServiceError(
      `Uploaded Excel file exceeds maximum allowed size of ${Math.round(limits.maxUploadBytes / (1024 * 1024))} MB.`,
      413,
      'FILE_TOO_LARGE'
    );
  }
  if (!hasXlsxZipMagicBytes(buffer)) {
    throw new ImportExportServiceError(
      'Invalid file format. Only valid .xlsx Excel workbooks are accepted.',
      400,
      'INVALID_XLSX_FILE'
    );
  }

  const zipCheck = inspectXlsxZipSafety(
    buffer,
    limits.maxDecompressedBytes,
    limits.maxZipEntries
  );
  if (!zipCheck.ok) {
    throw new ImportExportServiceError(
      zipCheck.message || 'Unsafe or malformed XLSX archive.',
      zipCheck.reason === 'ZIP_BOMB_DETECTED' ? 413 : 400,
      zipCheck.reason || 'INVALID_XLSX_ARCHIVE'
    );
  }

  const workbook = new ExcelJS.Workbook();
  try {
    await workbook.xlsx.load(buffer as unknown as ArrayBuffer);
  } catch {
    throw new ImportExportServiceError(
      'Unable to parse Excel workbook. The file may be corrupted or malformed.',
      400,
      'MALFORMED_WORKBOOK'
    );
  }

  if (workbook.worksheets.length === 0) {
    throw new ImportExportServiceError('Excel workbook contains no worksheets.', 400, 'EMPTY_WORKBOOK');
  }
  if (workbook.worksheets.length > limits.maxWorkbookSheets) {
    throw new ImportExportServiceError(
      `Workbook exceeds maximum allowed worksheet limit (${limits.maxWorkbookSheets}).`,
      400,
      'TOO_MANY_WORKSHEETS'
    );
  }

  // Verify _HealthivaMeta if present (never silently remap stale template versions or wrong clinic/form)
  const metaSheet = workbook.getWorksheet(META_SHEET_NAME);
  const metaColumnsByIndex = new Map<number, TemplateColumnMeta>();
  if (metaSheet) {
    const rawMetaCell = metaSheet.getRow(1).getCell(1).value;
    if (rawMetaCell) {
      try {
        const meta = JSON.parse(String(rawMetaCell)) as Partial<TemplateMetadataPayload>;
        if (expectedClinicId && meta.clinicId && meta.clinicId !== expectedClinicId) {
          throw new ImportExportServiceError(
            'This template was generated for a different clinic branch. Please download the template for the selected clinic.',
            409,
            'TEMPLATE_CLINIC_MISMATCH'
          );
        }
        if (
          expectedFormDefinitionId &&
          meta.formDefinitionId &&
          meta.formDefinitionId !== expectedFormDefinitionId
        ) {
          throw new ImportExportServiceError(
            'Template form definition does not match the active clinic patient form.',
            409,
            'TEMPLATE_FORM_MISMATCH'
          );
        }
        if (
          expectedFormVersionId &&
          meta.formVersionId &&
          meta.formVersionId !== expectedFormVersionId
        ) {
          throw new ImportExportServiceError(
            'The clinic patient form schema has changed since this template was downloaded. Please download a fresh template.',
            409,
            'STALE_TEMPLATE_VERSION'
          );
        }
        if (Array.isArray(meta.columns)) {
          for (const col of meta.columns) {
            if (
              typeof col?.colIndex === 'number' &&
              Number.isInteger(col.colIndex) &&
              col.colIndex > 0 &&
              typeof col.fieldKey === 'string' &&
              col.fieldKey.trim() !== '' &&
              typeof col.header === 'string'
            ) {
              metaColumnsByIndex.set(col.colIndex, col);
            } else {
              throw new ImportExportServiceError(
                'Template metadata contains invalid column definitions.',
                400,
                'INVALID_TEMPLATE_METADATA'
              );
            }
          }
        }
      } catch (err) {
        if (err instanceof ImportExportServiceError) throw err;
        throw new ImportExportServiceError('Invalid template metadata.', 400, 'INVALID_TEMPLATE_METADATA');
      }
    }
  }

  const sheet =
    workbook.getWorksheet(PATIENTS_SHEET_NAME) ||
    workbook.worksheets.find((ws) => ws.state !== 'veryHidden' && ws.name !== INSTRUCTIONS_SHEET_NAME);

  if (!sheet || sheet.rowCount < 2) {
    throw new ImportExportServiceError(
      'The Patients worksheet contains no data rows to import.',
      400,
      'EMPTY_WORKBOOK'
    );
  }

  const dataRowCount = sheet.rowCount - 1;
  if (dataRowCount > limits.maxWorkbookRows) {
    throw new ImportExportServiceError(
      `Workbook exceeds maximum allowed row limit (${limits.maxWorkbookRows}).`,
      400,
      'ROW_LIMIT_EXCEEDED'
    );
  }

  const totalEstimatedCells = workbook.worksheets.reduce(
    (sum, ws) => sum + ws.rowCount * Math.max(1, ws.columnCount),
    0
  );
  if (totalEstimatedCells > limits.maxEstimatedCells) {
    throw new ImportExportServiceError(
      'Workbook exceeds maximum allowed cell count.',
      400,
      'CELL_LIMIT_EXCEEDED'
    );
  }

  const modelSharedStrings = (workbook as unknown as { model?: { sharedStrings?: unknown[] } })
    .model?.sharedStrings;
  if (
    Array.isArray(modelSharedStrings) &&
    modelSharedStrings.length > limits.maxSharedStrings
  ) {
    throw new ImportExportServiceError(
      'Workbook exceeds maximum allowed shared string entries.',
      400,
      'SHARED_STRINGS_LIMIT_EXCEEDED'
    );
  }

  // Build dynamic schema lookup by field_key and normalized label (detecting ambiguous labels)
  const fieldByKey = new Map<string, ResolvedFieldSchema>();
  const fieldByNormalizedLabel = new Map<string, ResolvedFieldSchema>();
  const ambiguousNormalizedLabels = new Set<string>();
  for (const f of branchSchema) {
    if (!f.is_hidden) {
      fieldByKey.set(f.field_key, f);
      const normLabel = normalizeHeaderKey(f.label);
      if (fieldByNormalizedLabel.has(normLabel)) {
        ambiguousNormalizedLabels.add(normLabel);
      } else {
        fieldByNormalizedLabel.set(normLabel, f);
      }
    }
  }

  const headerRow = sheet.getRow(1);
  const colMapping = new Map<
    number,
    | { kind: 'standard'; key: string }
    | { kind: 'dynamic'; field: ResolvedFieldSchema }
    | { kind: 'ignored_branch' }
  >();
  const seenMappedKeys = new Set<string>();
  const unknownColumns: string[] = [];
  const ignoredBranchColumns: string[] = [];

  const registerMapping = (
    colNumber: number,
    rawHeader: string,
    mapped:
      | { kind: 'standard'; key: string }
      | { kind: 'dynamic'; field: ResolvedFieldSchema }
  ) => {
    const uniqueKey =
      mapped.kind === 'standard' ? `std:${mapped.key}` : `dyn:${mapped.field.field_key}`;
    if (seenMappedKeys.has(uniqueKey)) {
      throw new ImportExportServiceError(
        `Duplicate column mapping detected for header "${rawHeader}".`,
        400,
        'DUPLICATE_COLUMN_MAPPING'
      );
    }
    seenMappedKeys.add(uniqueKey);
    colMapping.set(colNumber, mapped);
  };

  headerRow.eachCell({ includeEmpty: false }, (cell, colNumber) => {
    const extracted = extractPlainCellText(cell);
    if (extracted.hasFormula) {
      throw new ImportExportServiceError(
        'Formula cells are not permitted in header rows.',
        400,
        'FORMULA_NOT_ALLOWED'
      );
    }
    const rawHeader = extracted.text;
    const norm = normalizeHeaderKey(rawHeader);
    if (!norm) return;

    if (IGNORED_BRANCH_HEADERS.has(norm)) {
      colMapping.set(colNumber, { kind: 'ignored_branch' });
      ignoredBranchColumns.push(rawHeader);
      return;
    }

    const metaCol = metaColumnsByIndex.get(colNumber);
    if (metaCol && metaCol.header === rawHeader) {
      if (metaCol.isStandard) {
        registerMapping(colNumber, rawHeader, { kind: 'standard', key: metaCol.fieldKey });
        return;
      }
      const dynField = fieldByKey.get(metaCol.fieldKey);
      if (dynField) {
        registerMapping(colNumber, rawHeader, { kind: 'dynamic', field: dynField });
        return;
      }
    }

    if (STANDARD_HEADER_MAP[norm]) {
      registerMapping(colNumber, rawHeader, { kind: 'standard', key: STANDARD_HEADER_MAP[norm] });
      return;
    }

    const dynByKey = fieldByKey.get(norm);
    if (dynByKey) {
      registerMapping(colNumber, rawHeader, { kind: 'dynamic', field: dynByKey });
      return;
    }

    if (ambiguousNormalizedLabels.has(norm)) {
      throw new ImportExportServiceError(
        `Ambiguous dynamic column header "${rawHeader}". Use the exact field_key or download a fresh template.`,
        400,
        'AMBIGUOUS_COLUMN_HEADER'
      );
    }

    const dynByLabel = fieldByNormalizedLabel.get(norm);
    if (dynByLabel) {
      registerMapping(colNumber, rawHeader, { kind: 'dynamic', field: dynByLabel });
      return;
    }

    unknownColumns.push(rawHeader);
  });

  if (unknownColumns.length > 0) {
    throw new ImportExportServiceError(
      `Unsupported or unknown column(s): ${unknownColumns.join(', ')}.`,
      400,
      'UNKNOWN_COLUMNS'
    );
  }

  const parsedRows: ImportRowValidationInput[] = [];

  for (let r = 2; r <= sheet.rowCount; r++) {
    const row = sheet.getRow(r);
    let hasAnyValue = false;
    const record: Record<string, unknown> = {};
    const customFields: Record<string, unknown> = {};

    for (const [colNumber, mapping] of colMapping.entries()) {
      if (mapping.kind === 'ignored_branch') continue;

      const cell = row.getCell(colNumber);
      const extracted = extractPlainCellText(cell);
      if (extracted.hasFormula) {
        throw new ImportExportServiceError(
          `Formula cell detected at row ${r}, column ${colNumber}. Formulas are not permitted.`,
          400,
          'FORMULA_NOT_ALLOWED'
        );
      }

      if (mapping.kind === 'standard') {
        if (mapping.key === 'date_of_birth') {
          if (cell.value !== null && cell.value !== undefined && cell.value !== '') {
            hasAnyValue = true;
            const dateRes = formatDateCellValue(cell.value);
            record.date_of_birth = dateRes.ok ? dateRes.value : '__INVALID_DATE__';
          }
        } else if (extracted.text) {
          hasAnyValue = true;
          record[mapping.key] =
            mapping.key === 'mobile'
              ? stripLegacyPhoneApostrophe(extracted.text)
              : extracted.text;
        }
      } else {
        if (cell.value !== null && cell.value !== undefined && String(cell.value).trim() !== '') {
          hasAnyValue = true;
          const mappedDyn = mapDynamicCellValue(cell, mapping.field);
          if (!mappedDyn.ok) {
            customFields[mapping.field.field_key] = '__INVALID_DYNAMIC_VALUE__';
          } else {
            customFields[mapping.field.field_key] = mappedDyn.value;
          }
        }
      }
    }

    if (!hasAnyValue) {
      continue; // Skip completely empty Excel rows
    }

    const rowInput: ImportRowValidationInput = {
      clientRowId: '',
      rowNumber: r,
      fullName: (record.full_name as string) || '',
      mobile: (record.mobile as string) || null,
      email: (record.email as string) || null,
      gender: (record.gender as string) || null,
      dateOfBirth: (record.date_of_birth as string) || null,
      address: (record.address as string) || null,
      patientCode: (record.patient_code as string) || null,
      customFields,
    };
    const rowHash = computeRowContentHash(buildCanonicalRawPayload(rowInput));
    parsedRows.push({
      ...rowInput,
      clientRowId: `excel-row-${r}-${rowHash.slice(0, 12)}`,
    });
  }

  if (parsedRows.length === 0) {
    throw new ImportExportServiceError(
      'The Patients worksheet contains no non-empty patient rows.',
      400,
      'EMPTY_WORKBOOK'
    );
  }

  return {
    rows: parsedRows,
    ignoredBranchColumns,
    formVersionId: expectedFormVersionId,
  };
}

/**
 * Generates a downloadable XLSX error report containing only failed/skipped rows
 * with formula-injection protection on every string cell.
 */
export async function generatePatientImportErrorReportWorkbook(params: {
  jobId: string;
  fileName: string;
  rows: ErrorReportRowItem[];
}): Promise<Buffer> {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'Healthiva Clinic OS';
  workbook.created = new Date();

  const sheet = workbook.addWorksheet('Import Errors', {
    views: [{ state: 'frozen', ySplit: 1 }],
  });

  const headerRow = sheet.addRow([
    'Excel Row',
    'Client Row ID',
    'Patient Name',
    'Status',
    'Error Code',
    'Correction Instructions',
  ]);
  styleHeaderRow(headerRow);

  sheet.getColumn(1).width = 12;
  sheet.getColumn(2).width = 18;
  sheet.getColumn(3).width = 28;
  sheet.getColumn(4).width = 14;
  sheet.getColumn(5).width = 34;
  sheet.getColumn(6).width = 54;

  for (const item of params.rows) {
    const r = sheet.addRow([
      item.rowNumber,
      escapeExcelFormulaInjection(item.clientRowId),
      escapeExcelFormulaInjection(item.patientName),
      escapeExcelFormulaInjection(item.status),
      escapeExcelFormulaInjection(item.errorCode),
      escapeExcelFormulaInjection(item.message),
    ]);
    r.eachCell((c) => {
      c.numFmt = '@';
    });
  }

  const arrayBuffer = await workbook.xlsx.writeBuffer();
  return Buffer.from(arrayBuffer);
}
