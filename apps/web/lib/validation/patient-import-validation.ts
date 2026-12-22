import type { ResolvedFieldSchema } from '@/lib/services/form-service';
import {
  type FieldDefinitionSchema,
  type FieldType,
  normalizePhoneNumber,
  validateCustomFieldsPayload,
} from '@/lib/validation/custom-fields';

export type ImportJobStatus =
  | 'draft'
  | 'validating'
  | 'processing'
  | 'completed'
  | 'failed'
  | 'cancelled';

export type ImportRowStatus = 'pending' | 'imported' | 'failed' | 'skipped';

export type ValidationStatus = 'pending' | 'valid' | 'invalid';

export type DuplicateDecision = 'import_anyway' | 'skip';

export type CancellationReasonCode =
  | 'USER_CANCELLED'
  | 'TIMEOUT_ABORT'
  | 'VALIDATION_ABORTED'
  | 'SYSTEM_SHUTDOWN'
  | 'ADMINISTRATIVE_CANCEL';

export const ALLOWED_CANCELLATION_REASONS: readonly CancellationReasonCode[] = [
  'USER_CANCELLED',
  'TIMEOUT_ABORT',
  'VALIDATION_ABORTED',
  'SYSTEM_SHUTDOWN',
  'ADMINISTRATIVE_CANCEL',
] as const;

export interface ImportRowValidationInput {
  clientRowId: string;
  rowNumber: number;
  fullName: string | null | undefined;
  mobile?: string | null;
  email?: string | null;
  gender?: string | null;
  dateOfBirth?: string | null;
  address?: string | null;
  patientCode?: string | null;
  customFields?: Record<string, unknown> | null;
  duplicateDecision?: DuplicateDecision | null;
}

export interface ValidatedPatientStagingPayload {
  full_name: string;
  mobile: string | null;
  email: string | null;
  gender: string | null;
  date_of_birth: string | null;
  address: string | null;
  custom_fields: Record<string, unknown>;
}

export interface RowValidationErrorItem {
  field: string;
  code: string;
  message: string;
}

export interface RowValidationResult {
  clientRowId: string;
  rowNumber: number;
  validationStatus: 'valid' | 'invalid';
  importError: string | null;
  errors: RowValidationErrorItem[];
  duplicateWarning: boolean;
  stagedPayload: ValidatedPatientStagingPayload | null;
}

export interface ExistingPatientLookupIndex {
  byCode: Set<string>;
  byMobileAndName: Set<string>;
}

const VALID_GENDERS = new Set(['male', 'female', 'other']);
const DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function normalizeNameForDuplicateKey(name: string): string {
  return name.trim().replace(/\s+/g, ' ').toLowerCase();
}

export function buildExistingPatientLookupIndex(
  patients: Array<{
    patient_code?: string | null;
    mobile?: string | null;
    full_name?: string | null;
  }>
): ExistingPatientLookupIndex {
  const byCode = new Set<string>();
  const byMobileAndName = new Set<string>();

  for (const p of patients) {
    const code = typeof p.patient_code === 'string' ? p.patient_code.trim().toUpperCase() : '';
    if (code) {
      byCode.add(code);
    }

    const mobileRaw = typeof p.mobile === 'string' ? p.mobile.trim() : '';
    const nameRaw = typeof p.full_name === 'string' ? p.full_name : '';
    if (mobileRaw && nameRaw.trim()) {
      const normalizedMobile = normalizePhoneNumber(mobileRaw) || mobileRaw;
      byMobileAndName.add(`${normalizedMobile}|${normalizeNameForDuplicateKey(nameRaw)}`);
    }
  }

  return { byCode, byMobileAndName };
}

function toFieldDefinitionSchemas(schema: ResolvedFieldSchema[]): FieldDefinitionSchema[] {
  return schema.map((f) => ({
    id: f.id,
    field_key: f.field_key,
    label: f.label,
    field_type: f.field_type as FieldType,
    widget_type: f.widget_type,
    is_required: Boolean(f.is_required),
    is_active: true,
    is_hidden: Boolean(f.is_hidden),
    validation_rules: f.validation_rules || undefined,
    options: Array.isArray(f.options) ? f.options : undefined,
  }));
}

/**
 * Validates a single patient import row against Healthiva's standard patient rules,
 * duplicate/patient-code invariants, and the target branch's published dynamic form schema.
 */
export function validatePatientImportRow(params: {
  input: ImportRowValidationInput;
  branchSchema: ResolvedFieldSchema[];
  existingIndex: ExistingPatientLookupIndex;
}): RowValidationResult {
  const { input, branchSchema, existingIndex } = params;
  const errors: RowValidationErrorItem[] = [];
  let duplicateWarning = false;

  // 1. Standard full_name
  const fullName = typeof input.fullName === 'string' ? input.fullName.trim() : '';
  if (!fullName) {
    errors.push({
      field: 'full_name',
      code: 'REQUIRED_FIELD_MISSING',
      message: 'Patient full name is required.',
    });
  } else if (fullName.length > 255) {
    errors.push({
      field: 'full_name',
      code: 'FIELD_LENGTH_EXCEEDED',
      message: 'Patient full name must be 255 characters or fewer.',
    });
  }

  // 2. Optional mobile (missing mobile is explicitly allowed)
  let normalizedMobile: string | null = null;
  const rawMobile = typeof input.mobile === 'string' ? input.mobile.trim() : '';
  if (rawMobile) {
    normalizedMobile = normalizePhoneNumber(rawMobile);
    if (!normalizedMobile) {
      errors.push({
        field: 'mobile',
        code: 'INVALID_MOBILE',
        message: 'Mobile number must be a valid 10-digit or E.164 phone number.',
      });
    }
  }

  // 3. Optional email
  let cleanEmail: string | null = null;
  const rawEmail = typeof input.email === 'string' ? input.email.trim() : '';
  if (rawEmail) {
    if (!EMAIL_REGEX.test(rawEmail) || rawEmail.length > 255) {
      errors.push({
        field: 'email',
        code: 'INVALID_EMAIL',
        message: 'Email address format is invalid.',
      });
    } else {
      cleanEmail = rawEmail.toLowerCase();
    }
  }

  // 4. Optional gender
  let cleanGender: string | null = null;
  const rawGender = typeof input.gender === 'string' ? input.gender.trim().toLowerCase() : '';
  if (rawGender) {
    if (!VALID_GENDERS.has(rawGender)) {
      errors.push({
        field: 'gender',
        code: 'INVALID_GENDER',
        message: 'Gender must be male, female, or other.',
      });
    } else {
      cleanGender = rawGender;
    }
  }

  // 5. Optional date_of_birth (YYYY-MM-DD, not in the future)
  let cleanDob: string | null = null;
  const rawDob = typeof input.dateOfBirth === 'string' ? input.dateOfBirth.trim() : '';
  if (rawDob) {
    if (!DATE_REGEX.test(rawDob)) {
      errors.push({
        field: 'date_of_birth',
        code: 'INVALID_DATE_OF_BIRTH',
        message: 'Date of birth must be in YYYY-MM-DD format.',
      });
    } else {
      const parsed = new Date(`${rawDob}T00:00:00Z`);
      const now = new Date();
      if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== rawDob || parsed > now) {
        errors.push({
          field: 'date_of_birth',
          code: 'INVALID_DATE_OF_BIRTH',
          message: 'Date of birth must be a valid past or current date.',
        });
      } else {
        cleanDob = rawDob;
      }
    }
  }

  // 6. Optional address
  const rawAddress = typeof input.address === 'string' ? input.address.trim() : '';
  const cleanAddress = rawAddress ? rawAddress : null;

  // 7. Existing patient_code hard conflict check (never overwrite or reuse uploaded codes)
  const rawCode = typeof input.patientCode === 'string' ? input.patientCode.trim().toUpperCase() : '';
  if (rawCode && existingIndex.byCode.has(rawCode)) {
    errors.push({
      field: 'patient_code',
      code: 'EXISTING_PATIENT_CODE_CONFLICT',
      message: 'An existing patient already uses this patient code.',
    });
  }

  // 8. Dynamic custom fields validation against branch published schema
  const rawCustom = input.customFields && typeof input.customFields === 'object' ? input.customFields : {};
  const fieldDefs = toFieldDefinitionSchemas(branchSchema);
  const customResult = validateCustomFieldsPayload({
    payload: rawCustom,
    fieldDefinitions: fieldDefs,
  });

  // Never silently discard unknown dynamic field keys
  if (customResult.droppedKeys.length > 0) {
    errors.push({
      field: 'custom_fields',
      code: 'UNKNOWN_DYNAMIC_FIELD',
      message: `Unknown or unsupported custom field key(s): ${customResult.droppedKeys.join(', ')}.`,
    });
  }

  for (const [key, msg] of Object.entries(customResult.errors)) {
    errors.push({
      field: `custom_fields.${key}`,
      code: 'INVALID_CUSTOM_FIELD',
      message: msg,
    });
  }

  // 9. Duplicate policy: Same mobile + same name requires Import Anyway or Skip
  let importError: string | null = null;
  if (normalizedMobile && fullName) {
    const dupKey = `${normalizedMobile}|${normalizeNameForDuplicateKey(fullName)}`;
    if (existingIndex.byMobileAndName.has(dupKey)) {
      duplicateWarning = true;
      if (input.duplicateDecision === 'skip') {
        return {
          clientRowId: input.clientRowId,
          rowNumber: input.rowNumber,
          validationStatus: 'invalid',
          importError: 'DUPLICATE_NAME_MOBILE_SKIPPED',
          errors: [
            {
              field: 'mobile',
              code: 'DUPLICATE_NAME_MOBILE_SKIPPED',
              message: 'Skipped by user due to matching name and mobile number.',
            },
          ],
          duplicateWarning: true,
          stagedPayload: null,
        };
      }
      if (input.duplicateDecision !== 'import_anyway') {
        errors.push({
          field: 'mobile',
          code: 'DUPLICATE_NAME_MOBILE_DECISION_REQUIRED',
          message: 'Patient with same name and mobile already exists. Choose Import Anyway or Skip.',
        });
        importError = 'DUPLICATE_NAME_MOBILE_DECISION_REQUIRED';
      }
    }
  }

  if (errors.length > 0) {
    return {
      clientRowId: input.clientRowId,
      rowNumber: input.rowNumber,
      validationStatus: 'invalid',
      importError: importError || errors[0].code || 'ROW_VALIDATION_FAILED',
      errors,
      duplicateWarning,
      stagedPayload: null,
    };
  }

  return {
    clientRowId: input.clientRowId,
    rowNumber: input.rowNumber,
    validationStatus: 'valid',
    importError: null,
    errors: [],
    duplicateWarning,
    stagedPayload: {
      full_name: fullName,
      mobile: normalizedMobile,
      email: cleanEmail,
      gender: cleanGender,
      date_of_birth: cleanDob,
      address: cleanAddress,
      custom_fields: customResult.sanitizedPayload,
    },
  };
}
