import type {
  PatientRecord,
  PatientsDirectorySummary,
  PatientStatus,
} from '@/lib/services/receptionist-service';

export const PATIENT_DIRECTORY_CACHE_TTL_MS = 120_000;

export interface PatientDirectoryPayload {
  patients: PatientRecord[];
  summary: PatientsDirectorySummary;
  totalPages: number;
  totalCount: number;
}

export interface PatientDirectoryCacheKeyParams {
  userId: string;
  organizationId: string;
  clinicId: string;
  permissionSignature: string;
  query: string;
  searchMode?: 'general' | 'patient_number';
  status: PatientStatus | 'all';
  sort: string;
  page: number;
  pageSize: number;
}

interface CacheEntry {
  data: PatientDirectoryPayload;
  fetchedAt: number;
}

// Strictly in-memory cache (never persisted to localStorage/sessionStorage).
const cacheMap = new Map<string, CacheEntry>();
const inFlightMap = new Map<string, Promise<PatientDirectoryPayload>>();
let activeScopeSignature: string | null = null;
let mutationEpoch = 0;

export function buildPermissionSignature(params: {
  userRole: string;
  isOwner: boolean;
  isPrimaryOwner: boolean;
  userPermissions: string[];
}): string {
  const sortedPerms = [...params.userPermissions].sort().join(',');
  return `${params.userRole}|${params.isOwner ? 1 : 0}|${params.isPrimaryOwner ? 1 : 0}|${sortedPerms}`;
}

export function buildPatientDirectoryCacheKey(
  params: PatientDirectoryCacheKeyParams
): string {
  return JSON.stringify([
    params.userId,
    params.organizationId,
    params.clinicId,
    params.permissionSignature,
    params.query,
    params.searchMode || 'general',
    params.status,
    params.sort,
    params.page,
    params.pageSize,
  ]);
}

/**
 * Ensures cached directory data is immediately wiped whenever the authenticated
 * user, organization, or permission set changes (or on logout).
 */
export function syncPatientDirectoryAuthScope(scopeSignature: string | null): void {
  if (!scopeSignature) {
    clearPatientDirectoryCache();
    return;
  }
  if (activeScopeSignature !== null && activeScopeSignature !== scopeSignature) {
    clearPatientDirectoryCache();
  }
  activeScopeSignature = scopeSignature;
}

export function clearPatientDirectoryCache(): void {
  cacheMap.clear();
  inFlightMap.clear();
  activeScopeSignature = null;
  mutationEpoch++;
}

export function invalidatePatientDirectoryCache(): void {
  cacheMap.clear();
  inFlightMap.clear();
  mutationEpoch++;
}

export function getFreshPatientDirectoryEntry(
  key: string,
  now: number = Date.now()
): PatientDirectoryPayload | null {
  const entry = cacheMap.get(key);
  if (!entry) return null;
  if (now - entry.fetchedAt >= PATIENT_DIRECTORY_CACHE_TTL_MS) {
    cacheMap.delete(key);
    return null;
  }
  return entry.data;
}

export async function fetchPatientDirectoryWithCache(params: {
  key: string;
  scopeSignature: string;
  forceRefresh?: boolean;
  now?: number;
  fetcher: () => Promise<PatientDirectoryPayload>;
}): Promise<{
  data: PatientDirectoryPayload;
  fromCache: boolean;
  deduplicated: boolean;
}> {
  const { key, scopeSignature, forceRefresh = false, now = Date.now(), fetcher } = params;

  syncPatientDirectoryAuthScope(scopeSignature);

  if (forceRefresh) {
    invalidatePatientDirectoryCache();
  } else {
    const cached = getFreshPatientDirectoryEntry(key, now);
    if (cached) {
      return { data: cached, fromCache: true, deduplicated: false };
    }
  }

  const existingInFlight = inFlightMap.get(key);
  if (existingInFlight) {
    const data = await existingInFlight;
    return { data, fromCache: false, deduplicated: true };
  }

  const epochAtStart = mutationEpoch;
  const promise = (async () => {
    const result = await fetcher();
    // Only populate cache if the active auth scope and mutation epoch have not changed mid-flight
    if (activeScopeSignature === scopeSignature && mutationEpoch === epochAtStart) {
      cacheMap.set(key, { data: result, fetchedAt: Date.now() });
    }
    return result;
  })();

  inFlightMap.set(key, promise);
  try {
    const data = await promise;
    return { data, fromCache: false, deduplicated: false };
  } finally {
    inFlightMap.delete(key);
  }
}
