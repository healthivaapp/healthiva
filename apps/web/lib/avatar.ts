/**
 * Deterministic Avatar Initials & Role Display Utilities
 * Shared across PortalTopbar, Profile Page, and Profile API.
 */

/**
 * Strips leading clinical honorifics ("Dr.", "Dr ") so initials reflect the person's actual given/family name.
 * Example:
 *   "Dr. Amit Patel" -> "Amit Patel"
 *   "Mohit Vora"     -> "Mohit Vora"
 */
export function stripHonorificPrefix(rawName?: string | null): string {
  if (!rawName || typeof rawName !== 'string') return '';
  return rawName.trim().replace(/^dr\.?\s+/i, '').trim();
}

/**
 * Generates uppercase avatar initials from a user's full name.
 * Rules:
 * - Two or more name words: first character of first name + first character of last name
 *   ("Mohit Vora" -> "MV", "Rahul Patel" -> "RP", "Dr. Amit Patel" -> "AP")
 * - One word: first character ("Mohit" -> "M", "John" -> "J")
 * - Trims whitespace and ignores empty fragments
 * - Safe fallback if name is empty/null
 */
export function getInitials(fullName?: string | null, fallbackEmail?: string | null): string {
  const cleaned = stripHonorificPrefix(fullName);
  if (cleaned) {
    const parts = cleaned.split(/\s+/).filter(Boolean);
    if (parts.length >= 2) {
      const first = parts[0].charAt(0);
      const last = parts[parts.length - 1].charAt(0);
      return `${first}${last}`.toUpperCase();
    }
    if (parts.length === 1) {
      return parts[0].charAt(0).toUpperCase();
    }
  }

  // If stripping honorific left nothing (e.g. literally "Dr."), check original trimmed string
  const rawTrimmed = typeof fullName === 'string' ? fullName.trim() : '';
  if (rawTrimmed) {
    return rawTrimmed.charAt(0).toUpperCase();
  }

  const emailTrimmed = typeof fallbackEmail === 'string' ? fallbackEmail.trim() : '';
  if (emailTrimmed) {
    return emailTrimmed.charAt(0).toUpperCase();
  }

  return 'U';
}

/**
 * Resolves a human-readable role label from centralized authorization state.
 */
export function formatRoleDisplay(params: {
  isPrimaryOwner?: boolean;
  isAdministrator?: boolean;
  orgAuthority?: string | null;
  userRole?: string | null;
  roleName?: string | null;
}): string {
  const { isPrimaryOwner, isAdministrator, orgAuthority, userRole, roleName } = params;

  if (isPrimaryOwner || orgAuthority === 'primary_owner') {
    return 'Owner';
  }
  if (isAdministrator || orgAuthority === 'administrator') {
    return 'Administrator';
  }

  const raw = (roleName || userRole || '').trim();
  const normalized = raw.toLowerCase();

  if (normalized === 'owner') return 'Owner';
  if (normalized === 'administrator') return 'Administrator';
  if (normalized === 'doctor') return 'Doctor';
  if (normalized === 'receptionist') return 'Receptionist';
  if (normalized === 'pharmacist' || normalized === 'pharmacy') return 'Pharmacist';

  if (raw) {
    return raw.charAt(0).toUpperCase() + raw.slice(1);
  }

  return 'Staff Member';
}
