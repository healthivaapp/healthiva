/**
 * Healthiva - Dynamic Charge Category Types, Defaults & Validators
 *
 * Scope: Organization-level billing charge categories.
 * Stored in: public.organization_settings.workflow_json.billing_charge_categories
 */

export interface ChargeCategoryConfig {
  id: string;
  label: string;
  is_active: boolean;
  is_default: boolean;
}

export const DEFAULT_CHARGE_CATEGORIES: ChargeCategoryConfig[] = [
  { id: 'procedure', label: 'Procedure (e.g. Dressing)', is_active: true, is_default: true },
  { id: 'service', label: 'Clinical Service (e.g. ECG)', is_active: true, is_default: true },
  { id: 'medicine', label: 'Medicine / Consumable', is_active: true, is_default: true },
  { id: 'investigation', label: 'Investigation / Lab', is_active: true, is_default: true },
  { id: 'other', label: 'Other Services', is_active: true, is_default: true },
];

/**
 * System-reserved invoice item types that cannot be used as custom charge category IDs.
 * - 'consultation': Reserved for doctor OPD visits.
 * - 'tax': Reserved for invoice tax accounting.
 * - 'discount': Reserved for invoice discounts.
 */
export const RESERVED_CHARGE_CATEGORY_IDS = new Set<string>([
  'consultation',
  'tax',
  'discount',
]);

/**
 * Generates a valid slugified category ID from a human-readable name.
 * e.g. "Dental Scaling & Polishing" -> "dental_scaling_polishing"
 */
export function slugifyCategoryId(name: string): string {
  const slug = name
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 40);

  return slug;
}

/**
 * Validates and sanitizes a complete list of charge categories for an organization.
 * Enforces:
 *  - Array structure
 *  - Label: 1-80 characters, trimmed
 *  - ID: /^[a-z0-9_]{2,40}$/
 *  - Reserved system IDs rejection
 *  - Unique IDs (case-insensitive)
 *  - Unique labels (case-insensitive)
 *  - is_active & is_default booleans
 */
export function validateChargeCategories(
  incoming: unknown
): { valid: boolean; error?: string; categories?: ChargeCategoryConfig[] } {
  if (!Array.isArray(incoming)) {
    return { valid: false, error: 'billing_charge_categories must be an array of category objects.' };
  }

  const seenIds = new Set<string>();
  const seenLabels = new Set<string>();
  const sanitized: ChargeCategoryConfig[] = [];

  for (let i = 0; i < incoming.length; i++) {
    const item = incoming[i];
    if (!item || typeof item !== 'object') {
      return { valid: false, error: `Invalid category at index ${i}. Must be an object.` };
    }

    const rawId = typeof item.id === 'string' ? item.id.trim().toLowerCase() : '';
    const rawLabel = typeof item.label === 'string' ? item.label.trim() : '';

    if (!rawLabel || rawLabel.length < 1 || rawLabel.length > 80) {
      return { valid: false, error: `Category at index ${i} has an invalid label. Must be 1 to 80 characters.` };
    }

    const idRegex = /^[a-z0-9_]{2,40}$/;
    if (!idRegex.test(rawId)) {
      return {
        valid: false,
        error: `Category "${rawLabel}" has an invalid ID "${rawId}". Must be 2-40 characters containing only lowercase letters, numbers, and underscores.`,
      };
    }

    if (RESERVED_CHARGE_CATEGORY_IDS.has(rawId)) {
      return {
        valid: false,
        error: `Category ID "${rawId}" is a reserved system keyword and cannot be used as a custom charge category.`,
      };
    }

    if (seenIds.has(rawId)) {
      return { valid: false, error: `Duplicate category ID "${rawId}" detected.` };
    }
    seenIds.add(rawId);

    const normalizedLabel = rawLabel.toLowerCase();
    if (seenLabels.has(normalizedLabel)) {
      return { valid: false, error: `Duplicate category label "${rawLabel}" detected.` };
    }
    seenLabels.add(normalizedLabel);

    sanitized.push({
      id: rawId,
      label: rawLabel,
      is_active: item.is_active !== false,
      is_default: Boolean(item.is_default),
    });
  }

  return { valid: true, categories: sanitized };
}
