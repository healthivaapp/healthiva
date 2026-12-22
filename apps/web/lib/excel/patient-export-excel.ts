import ExcelJS from 'exceljs';
import type { ResolvedFieldSchema } from '@/lib/services/form-service';
import { escapeExcelFormulaInjection } from '@/lib/services/patient-export-service';
import { normalizePhoneNumber } from '@/lib/validation/custom-fields';

if (typeof window !== 'undefined') {
  throw new Error('patient-export-excel is strictly server-only.');
}

export interface ExportPatientRecord {
  id: string;
  patient_code: string | null;
  full_name: string;
  mobile: string | null;
  gender: string | null;
  date_of_birth: string | null;
  email: string | null;
  address: string | null;
  status: string;
  created_at: string;
  form_version_id: string | null;
  custom_fields: Record<string, unknown> | null;
}

export interface ExportDynamicColumn {
  fieldKey: string;
  header: string;
}

interface OptionLabelMaps {
  exact: Map<string, string>;
  lower: Map<string, string>;
}

function isSelectLikeField(field: ResolvedFieldSchema): boolean {
  if (!Array.isArray(field.options) || field.options.length === 0) return false;
  return (
    field.field_type === 'single_select' ||
    field.field_type === 'multi_select' ||
    field.field_type === 'radio' ||
    field.field_type === 'dropdown' ||
    field.widget_type === 'dropdown' ||
    field.widget_type === 'radio'
  );
}

function buildOptionLabelMaps(options: unknown): OptionLabelMaps | null {
  if (!Array.isArray(options) || options.length === 0) return null;
  const exact = new Map<string, string>();
  const lower = new Map<string, string>();
  for (const opt of options) {
    if (!opt || typeof opt !== 'object') continue;
    const id = typeof (opt as { id?: unknown }).id === 'string' ? (opt as { id: string }).id.trim() : '';
    const label =
      typeof (opt as { label?: unknown }).label === 'string'
        ? (opt as { label: string }).label.trim()
        : '';
    if (!id || !label) continue;
    if (!exact.has(id)) exact.set(id, label);
    const lowerId = id.toLowerCase();
    if (!lower.has(lowerId)) lower.set(lowerId, label);
  }
  return exact.size > 0 ? { exact, lower } : null;
}

function indexSchemaOptions(schema: ResolvedFieldSchema[] | undefined): Map<string, OptionLabelMaps> {
  const map = new Map<string, OptionLabelMaps>();
  if (!Array.isArray(schema)) return map;
  for (const field of schema) {
    if (!field?.field_key || !isSelectLikeField(field)) continue;
    const maps = buildOptionLabelMaps(field.options);
    if (maps && !map.has(field.field_key)) {
      map.set(field.field_key, maps);
    }
  }
  return map;
}

function resolveOptionIdToLabel(
  rawStr: string,
  orderedMaps: OptionLabelMaps[]
): string {
  for (const maps of orderedMaps) {
    const exactHit = maps.exact.get(rawStr);
    if (exactHit !== undefined) return exactHit;
    const lowerHit = maps.lower.get(rawStr.toLowerCase());
    if (lowerHit !== undefined) return lowerHit;
  }
  return rawStr;
}

/**
 * Formats valid phone numbers as explicit XLSX text without a literal leading
 * apostrophe (preserving `+` and leading zeros), while still neutralizing any
 * non-phone string that could be interpreted as an Excel formula.
 */
export function formatExportPhoneCell(rawPhone: unknown): string {
  if (rawPhone === null || rawPhone === undefined) return '';
  const trimmed = String(rawPhone).trim();
  if (!trimmed) return '';
  if (
    normalizePhoneNumber(trimmed) !== null ||
    /^0?\d{10}$/.test(trimmed.replace(/[\s\-()]/g, ''))
  ) {
    return trimmed;
  }
  return escapeExcelFormulaInjection(trimmed);
}

function resolveDynamicFieldDisplayValue(params: {
  rawVal: unknown;
  fieldKey: string;
  formVersionId: string | null;
  activeOptionIndex: Map<string, OptionLabelMaps>;
  historicalOptionIndices: Map<string, Map<string, OptionLabelMaps>>;
  phoneFieldKeys: Set<string>;
}): string | number {
  const {
    rawVal,
    fieldKey,
    formVersionId,
    activeOptionIndex,
    historicalOptionIndices,
    phoneFieldKeys,
  } = params;
  if (rawVal === null || rawVal === undefined || rawVal === '') return '';

  const orderedMaps: OptionLabelMaps[] = [];
  if (formVersionId) {
    const histMap = historicalOptionIndices.get(formVersionId)?.get(fieldKey);
    if (histMap) orderedMaps.push(histMap);
  }
  const activeMap = activeOptionIndex.get(fieldKey);
  if (activeMap) orderedMaps.push(activeMap);
  for (const [verId, verIndex] of historicalOptionIndices.entries()) {
    if (verId === formVersionId) continue;
    const fallbackMap = verIndex.get(fieldKey);
    if (fallbackMap) orderedMaps.push(fallbackMap);
  }

  if (Array.isArray(rawVal)) {
    const labels = rawVal
      .filter((item) => item !== null && item !== undefined && String(item).trim() !== '')
      .map((item) => resolveOptionIdToLabel(String(item), orderedMaps));
    if (labels.length === 0) return '';
    return escapeExcelFormulaInjection(labels.join(', '));
  }
  if (typeof rawVal === 'boolean') return rawVal ? 'true' : 'false';
  if (typeof rawVal === 'number') return rawVal;

  const resolved = resolveOptionIdToLabel(String(rawVal), orderedMaps);
  if (phoneFieldKeys.has(fieldKey)) {
    return formatExportPhoneCell(resolved);
  }
  return escapeExcelFormulaInjection(resolved);
}

/**
 * Resolves a unified, collision-safe list of dynamic columns covering both
 * active branch fields and historical snapshot / stored custom_fields keys.
 * Duplicate display labels are disambiguated with `[field_key]`.
 */
export function buildExportDynamicColumns(params: {
  activeSchema: ResolvedFieldSchema[];
  historicalSchemas: ResolvedFieldSchema[][];
  patients: ExportPatientRecord[];
}): ExportDynamicColumn[] {
  const { activeSchema, historicalSchemas, patients } = params;
  const labelByKey = new Map<string, string>();
  const orderedKeys: string[] = [];

  const registerKey = (key: string, label?: string) => {
    if (!key) return;
    if (!labelByKey.has(key)) {
      orderedKeys.push(key);
      labelByKey.set(key, label?.trim() || key);
    } else if (label && label.trim()) {
      // Active schema label takes precedence if registered first
    }
  };

  for (const f of activeSchema) {
    registerKey(f.field_key, f.label);
  }
  for (const schema of historicalSchemas) {
    for (const f of schema) {
      registerKey(f.field_key, f.label);
    }
  }
  for (const p of patients) {
    if (p.custom_fields && typeof p.custom_fields === 'object') {
      for (const k of Object.keys(p.custom_fields)) {
        registerKey(k, k);
      }
    }
  }

  // Disambiguate duplicate display labels
  const labelCounts = new Map<string, number>();
  for (const label of labelByKey.values()) {
    const norm = label.toLowerCase();
    labelCounts.set(norm, (labelCounts.get(norm) || 0) + 1);
  }

  return orderedKeys.map((fieldKey) => {
    const label = labelByKey.get(fieldKey) || fieldKey;
    const isDup = (labelCounts.get(label.toLowerCase()) || 0) > 1;
    return {
      fieldKey,
      header: isDup && label !== fieldKey ? `${label} [${fieldKey}]` : label,
    };
  });
}

/**
 * Builds a sanitized, formula-injection-safe Excel (.xlsx) workbook
 * containing ONLY authorized patient directory fields and dynamic fields.
 */
export async function generatePatientExportWorkbook(params: {
  patients: ExportPatientRecord[];
  dynamicColumns: ExportDynamicColumn[];
  activeSchema?: ResolvedFieldSchema[];
  historicalSchemaByVersionId?:
    | Map<string, ResolvedFieldSchema[]>
    | Record<string, ResolvedFieldSchema[]>;
}): Promise<Buffer> {
  const { patients, dynamicColumns, activeSchema, historicalSchemaByVersionId } = params;

  const activeOptionIndex = indexSchemaOptions(activeSchema);
  const historicalOptionIndices = new Map<string, Map<string, OptionLabelMaps>>();
  const phoneFieldKeys = new Set<string>();
  const collectPhoneFields = (schema?: ResolvedFieldSchema[]) => {
    if (!Array.isArray(schema)) return;
    for (const f of schema) {
      if (f?.field_key && f.field_type === 'phone') {
        phoneFieldKeys.add(f.field_key);
      }
    }
  };
  collectPhoneFields(activeSchema);
  if (historicalSchemaByVersionId instanceof Map) {
    for (const [verId, schema] of historicalSchemaByVersionId.entries()) {
      historicalOptionIndices.set(verId, indexSchemaOptions(schema));
      collectPhoneFields(schema);
    }
  } else if (historicalSchemaByVersionId && typeof historicalSchemaByVersionId === 'object') {
    for (const [verId, schema] of Object.entries(historicalSchemaByVersionId)) {
      historicalOptionIndices.set(verId, indexSchemaOptions(schema));
      collectPhoneFields(schema);
    }
  }

  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'Healthiva Clinic OS';
  workbook.created = new Date();

  const sheet = workbook.addWorksheet('Patients', {
    views: [{ state: 'frozen', ySplit: 1 }],
  });

  const standardHeaders = [
    'Patient Code',
    'Full Name',
    'Mobile Number',
    'Gender',
    'Date of Birth',
    'Email',
    'Address',
    'Status',
    'Registered At',
  ];

  const allHeaders = [
    ...standardHeaders,
    ...dynamicColumns.map((c) => escapeExcelFormulaInjection(c.header)),
  ];

  const headerRow = sheet.addRow(allHeaders);
  headerRow.height = 26;
  headerRow.eachCell((cell) => {
    cell.font = { bold: true, color: { argb: 'FFFFFFFF' }, size: 11 };
    cell.fill = {
      type: 'pattern',
      pattern: 'solid',
      fgColor: { argb: 'FF009FE3' },
    };
    cell.alignment = { vertical: 'middle', horizontal: 'left' };
  });

  const widths = [16, 26, 18, 12, 15, 26, 32, 12, 22];
  widths.forEach((w, idx) => {
    sheet.getColumn(idx + 1).width = w;
  });
  sheet.getColumn(1).numFmt = '@';
  sheet.getColumn(3).numFmt = '@';

  dynamicColumns.forEach((col, idx) => {
    const colObj = sheet.getColumn(standardHeaders.length + idx + 1);
    colObj.width = Math.min(36, Math.max(18, col.header.length + 6));
    if (phoneFieldKeys.has(col.fieldKey)) {
      colObj.numFmt = '@';
    }
  });

  for (const p of patients) {
    const cf = p.custom_fields && typeof p.custom_fields === 'object' ? p.custom_fields : {};
    const dynamicValues = dynamicColumns.map((col) =>
      resolveDynamicFieldDisplayValue({
        rawVal: cf[col.fieldKey],
        fieldKey: col.fieldKey,
        formVersionId: p.form_version_id,
        activeOptionIndex,
        historicalOptionIndices,
        phoneFieldKeys,
      })
    );

    const row = sheet.addRow([
      escapeExcelFormulaInjection(p.patient_code || ''),
      escapeExcelFormulaInjection(p.full_name),
      formatExportPhoneCell(p.mobile),
      escapeExcelFormulaInjection(p.gender || ''),
      escapeExcelFormulaInjection(p.date_of_birth || ''),
      escapeExcelFormulaInjection(p.email || ''),
      escapeExcelFormulaInjection(p.address || ''),
      escapeExcelFormulaInjection(p.status),
      escapeExcelFormulaInjection(p.created_at ? p.created_at.slice(0, 10) : ''),
      ...dynamicValues,
    ]);

    // Ensure untrusted string cells remain literal text
    row.getCell(1).numFmt = '@';
    row.getCell(3).numFmt = '@';
    dynamicColumns.forEach((col, idx) => {
      if (phoneFieldKeys.has(col.fieldKey)) {
        row.getCell(standardHeaders.length + idx + 1).numFmt = '@';
      }
    });
  }

  const arrayBuffer = await workbook.xlsx.writeBuffer();
  return Buffer.from(arrayBuffer);
}
