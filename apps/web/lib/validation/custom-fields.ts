/**
 * Healthiva — Phase 5 Central Custom Fields Validator & Sanitizer
 * Authoritative Server Validation Engine
 */

export const RESERVED_FIELD_KEYS = [
  'id',
  'organization_id',
  'clinic_id',
  'primary_clinic_id',
  'created_at',
  'updated_at',
  'full_name',
  'first_name',
  'last_name',
  'mobile',
  'phone',
  'email',
  'gender',
  'date_of_birth',
  'dob',
  'address',
  'city',
  'state',
  'pincode',
  'status',
  'is_active',
  'doctor_id',
  'patient_id',
  'appointment_id',
  'encounter_id',
  'patient_code',
  'service_date',
  'token_seq',
  'token_number',
  'visit_type',
  'queue_status',
  'checked_in_at',
  'called_at',
  'completed_at',
  'signed_at',
  'custom_fields',
  'form_version_id',
  'metadata_json',
] as const;

export type ReservedFieldKey = (typeof RESERVED_FIELD_KEYS)[number];

export type FieldType =
  | 'text'
  | 'long_text'
  | 'number'
  | 'decimal'
  | 'date'
  | 'datetime'
  | 'time'
  | 'boolean'
  | 'single_select'
  | 'multi_select'
  | 'phone'
  | 'email'
  | 'url'
  | 'currency';

export interface OptionItem {
  id: string;
  label: string;
  is_archived?: boolean;
}

export interface ValidationRules {
  min?: number;
  max?: number;
  minLength?: number;
  maxLength?: number;
  pattern?: string;
  required?: boolean;
}

export interface FieldDefinitionSchema {
  id: string;
  field_key: string;
  label: string;
  field_type: FieldType;
  widget_type?: string;
  is_required: boolean;
  is_active?: boolean;
  is_hidden?: boolean;
  validation_rules?: ValidationRules;
  options?: OptionItem[];
}

export interface BranchOverrideSchema {
  is_hidden?: boolean;
  is_required_override?: boolean | null;
  custom_label?: string | null;
}

export interface ValidationResult {
  success: boolean;
  sanitizedPayload: Record<string, any>;
  errors: Record<string, string>;
  droppedKeys: string[];
}

/**
 * Normalizes raw phone inputs to strict E.164 international format.
 * Defaults to India (+91) format if no country prefix is supplied.
 */
export function normalizePhoneNumber(rawInput: string, defaultCountryCode: string = '+91'): string | null {
  if (!rawInput || typeof rawInput !== 'string') return null;

  let cleaned = rawInput.trim().replace(/[\s\-\(\)]/g, '');
  if (!cleaned) return null;

  if (cleaned.startsWith('+')) {
    // E.164 pattern: + followed by 7 to 15 digits
    if (/^\+[1-9]\d{6,14}$/.test(cleaned)) {
      return cleaned;
    }
    return null;
  }

  // Handle domestic Indian numbers starting with 0 or 10 digits
  if (cleaned.startsWith('0')) {
    cleaned = cleaned.substring(1);
  }

  if (/^[6-9]\d{9}$/.test(cleaned)) {
    return `${defaultCountryCode}${cleaned}`;
  }

  return null;
}

/**
 * Validates whether a proposed field key collides with reserved system column names.
 */
export function isReservedKeyCollision(key: string): boolean {
  if (!key) return true;
  const lowerKey = key.trim().toLowerCase();
  return RESERVED_FIELD_KEYS.some((rk) => rk.toLowerCase() === lowerKey);
}

/**
 * Central Server Custom Fields Validator
 * Strips unknown keys, enforces reserved-key anti-collision, branch overrides,
 * type boundaries, option ID stability, and E.164 phone normalization.
 */
export function validateCustomFieldsPayload(params: {
  payload: Record<string, any>;
  fieldDefinitions: FieldDefinitionSchema[];
  branchOverrides?: Record<string, BranchOverrideSchema>;
}): ValidationResult {
  const { payload, fieldDefinitions, branchOverrides = {} } = params;

  const sanitizedPayload: Record<string, any> = {};
  const errors: Record<string, string> = {};
  const droppedKeys: string[] = [];

  const declaredFieldMap = new Map<string, FieldDefinitionSchema>();
  fieldDefinitions.forEach((def) => {
    if (def.is_active !== false) {
      declaredFieldMap.set(def.field_key, def);
    }
  });

  // 1. Identify unknown/unmapped keys to drop
  for (const rawKey of Object.keys(payload || {})) {
    if (!declaredFieldMap.has(rawKey)) {
      droppedKeys.push(rawKey);
    }
  }

  // 2. Validate declared active fields against payload
  declaredFieldMap.forEach((def, fieldKey) => {
    // Reserved key collision guard
    if (isReservedKeyCollision(fieldKey)) {
      errors[fieldKey] = `Field key '${fieldKey}' collides with a reserved system column name.`;
      return;
    }

    const override = branchOverrides[def.id] || branchOverrides[fieldKey];

    // Branch override: is_hidden drops field from payload
    if (override?.is_hidden || def.is_hidden) {
      if (payload && payload[fieldKey] !== undefined) {
        droppedKeys.push(fieldKey);
      }
      return;
    }

    const effectiveRequired = override?.is_required_override ?? def.is_required ?? def.validation_rules?.required ?? false;
    const rawVal = payload ? payload[fieldKey] : undefined;

    // Required check
    if (effectiveRequired && (rawVal === undefined || rawVal === null || rawVal === '')) {
      errors[fieldKey] = `${def.label || fieldKey} is required.`;
      return;
    }

    // Skip empty optional fields
    if (rawVal === undefined || rawVal === null || rawVal === '') {
      return;
    }

    const rules = def.validation_rules || {};

    // Type-specific validation
    switch (def.field_type) {
      case 'boolean': {
        if (typeof rawVal === 'boolean') {
          sanitizedPayload[fieldKey] = rawVal;
        } else if (rawVal === 'true' || rawVal === 1) {
          sanitizedPayload[fieldKey] = true;
        } else if (rawVal === 'false' || rawVal === 0) {
          sanitizedPayload[fieldKey] = false;
        } else {
          errors[fieldKey] = `Must be a valid boolean.`;
        }
        break;
      }

      case 'number':
      case 'currency': {
        const num = Number(rawVal);
        if (isNaN(num)) {
          errors[fieldKey] = `Must be a valid number.`;
        } else {
          if (rules.min !== undefined && num < rules.min) {
            errors[fieldKey] = `Value cannot be less than ${rules.min}.`;
          } else if (rules.max !== undefined && num > rules.max) {
            errors[fieldKey] = `Value cannot be greater than ${rules.max}.`;
          } else {
            sanitizedPayload[fieldKey] = num;
          }
        }
        break;
      }

      case 'decimal': {
        const dec = Number(rawVal);
        if (isNaN(dec)) {
          errors[fieldKey] = `Must be a valid decimal number.`;
        } else {
          if (rules.min !== undefined && dec < rules.min) {
            errors[fieldKey] = `Value cannot be less than ${rules.min}.`;
          } else if (rules.max !== undefined && dec > rules.max) {
            errors[fieldKey] = `Value cannot be greater than ${rules.max}.`;
          } else {
            sanitizedPayload[fieldKey] = dec;
          }
        }
        break;
      }

      case 'phone': {
        const normalized = normalizePhoneNumber(String(rawVal));
        if (!normalized) {
          errors[fieldKey] = `Invalid phone number format. Must follow E.164 (e.g. +919876543210).`;
        } else {
          sanitizedPayload[fieldKey] = normalized;
        }
        break;
      }

      case 'email': {
        const strVal = String(rawVal).trim().toLowerCase();
        const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
        if (!emailRegex.test(strVal)) {
          errors[fieldKey] = `Invalid email address format.`;
        } else {
          sanitizedPayload[fieldKey] = strVal;
        }
        break;
      }

      case 'url': {
        const strVal = String(rawVal).trim();
        try {
          new URL(strVal);
          sanitizedPayload[fieldKey] = strVal;
        } catch {
          errors[fieldKey] = `Invalid URL format.`;
        }
        break;
      }

      case 'single_select': {
        const strVal = String(rawVal);
        const validOptions = (def.options || []).map((o) => o.id || o.label);
        if (validOptions.length > 0 && !validOptions.includes(strVal)) {
          errors[fieldKey] = `Selected value is not a valid option.`;
        } else {
          sanitizedPayload[fieldKey] = strVal;
        }
        break;
      }

      case 'multi_select': {
        if (!Array.isArray(rawVal)) {
          errors[fieldKey] = `Must be an array of selected options.`;
        } else {
          const validOptions = (def.options || []).map((o) => o.id || o.label);
          const invalidItems = rawVal.filter((item) => !validOptions.includes(String(item)));
          if (validOptions.length > 0 && invalidItems.length > 0) {
            errors[fieldKey] = `Contains invalid option selection.`;
          } else {
            sanitizedPayload[fieldKey] = rawVal.map((v) => String(v));
          }
        }
        break;
      }

      case 'text':
      case 'long_text':
      case 'date':
      case 'datetime':
      case 'time':
      default: {
        const strVal = String(rawVal);
        if (rules.minLength !== undefined && strVal.length < rules.minLength) {
          errors[fieldKey] = `Must be at least ${rules.minLength} characters long.`;
        } else if (rules.maxLength !== undefined && strVal.length > rules.maxLength) {
          errors[fieldKey] = `Cannot exceed ${rules.maxLength} characters.`;
        } else if (rules.pattern) {
          try {
            const reg = new RegExp(rules.pattern);
            if (!reg.test(strVal)) {
              errors[fieldKey] = `Value does not match required format.`;
            } else {
              sanitizedPayload[fieldKey] = strVal;
            }
          } catch {
            sanitizedPayload[fieldKey] = strVal;
          }
        } else {
          sanitizedPayload[fieldKey] = strVal;
        }
        break;
      }
    }
  });

  return {
    success: Object.keys(errors).length === 0,
    sanitizedPayload,
    errors,
    droppedKeys,
  };
}
