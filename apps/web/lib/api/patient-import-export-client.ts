'use client';

import { getSupabaseClient } from '@healthiva/supabase';
import type { ResolvedFieldSchema } from '@/lib/services/form-service';
import type {
  DuplicateDecision,
  ImportJobStatus,
  ImportRowStatus,
  RowValidationErrorItem,
  ValidationStatus,
} from '@/lib/validation/patient-import-validation';

export const IMPORT_MAX_UPLOAD_BYTES = 10 * 1024 * 1024; // 10 MB (matches excel-config.ts)
export const IMPORT_MAX_WORKBOOK_ROWS = 5000; // matches excel-config.ts
export const IMPORT_MAX_BATCH_SIZE = 50; // matches MAX_IMPORT_BATCH_SIZE
export const EXPORT_MAX_ROWS = 25_000; // matches excel-config.ts

export interface AuthorizedClinicOption {
  id: string;
  name: string;
  code: string;
  isActive: boolean;
}

export interface AuthorizedImportContext {
  organizationId: string;
  organizationName: string;
  isWriteLocked: boolean;
  clinics: AuthorizedClinicOption[];
  formVersionId: string | null;
  dynamicFields: ResolvedFieldSchema[];
}

export interface SafeImportJobSummary {
  id: string;
  organizationId: string;
  clinicId: string;
  fileName: string;
  fileSizeBytes: number;
  status: ImportJobStatus;
  totalRows: number;
  processedRows: number;
  successfulRows: number;
  failedRows: number;
  skippedRows: number;
  progressPercentage: number;
  startedAt: string | null;
  completedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface SafeImportRowSummary {
  id: string;
  jobId: string;
  clientRowId: string;
  rowNumber: number;
  status: ImportRowStatus;
  validationStatus: ValidationStatus;
  validationErrors: RowValidationErrorItem[];
  importError: string | null;
  patientId: string | null;
  processedAt: string | null;
}

export interface PaginatedResult<T> {
  items: T[];
  page: number;
  pageSize: number;
  totalCount: number;
  totalPages: number;
}

export interface UploadWorkbookResult {
  job: SafeImportJobSummary;
  validCount: number;
  invalidCount: number;
  duplicateWarningCount: number;
  formVersionId: string | null;
}

export interface BatchExecutionResult {
  job: SafeImportJobSummary;
  batchProcessed: number;
  batchSuccess: number;
  batchFailed: number;
  batchSkipped: number;
  remainingPending: number;
  isComplete: boolean;
}

export type ExportJobStatus = 'pending' | 'processing' | 'completed' | 'failed' | 'cancelled';

export interface ExportFiltersInput {
  clinicId?: string | null;
  status?: 'active' | 'inactive' | 'archived' | 'all';
  createdFrom?: string | null;
  createdTo?: string | null;
  search?: string | null;
}

export interface SafeExportJobSummary {
  id: string;
  organizationId: string;
  clinicId: string | null;
  fileName: string | null;
  fileSizeBytes: number | null;
  status: ExportJobStatus;
  filters: Record<string, unknown>;
  totalExportedRows: number;
  expiresAt: string | null;
  completedAt: string | null;
  createdAt: string;
  updatedAt: string;
  createdByName?: string | null;
  isCreatedBySelf?: boolean;
  canDownload?: boolean;
  workbookGenerationStatus: 'pending_excel_phase' | 'ready';
}

export class PatientImportExportClientError extends Error {
  public readonly status: number;
  public readonly code: string;
  public readonly retryable: boolean;

  constructor(message: string, status: number, code = 'API_ERROR', retryable = false) {
    super(message);
    this.name = 'PatientImportExportClientError';
    this.status = status;
    this.code = code;
    this.retryable = retryable;
  }
}

const RAW_DB_ERROR_PATTERN =
  /postgres|pg_|sqlstate|relation |constraint |row-level security|violates |syntax error|duplicate key|\bfn_[a-z0-9_]+|\btrg_[a-z0-9_]+|\bp000[1-9]\b|\b42501\b/i;

const FRIENDLY_ERROR_CODE_MAP: Record<string, { message: string; retryable: boolean }> = {
  ONGOING_CLINICAL_CARE: {
    message:
      'This patient currently has an active consultation or queue visit today. Complete or cancel the active visit before changing status.',
    retryable: false,
  },
  PATIENT_NOT_ACTIVE: {
    message:
      'This patient is currently inactive or archived. Restore the patient to Active status from the Patients Directory first.',
    retryable: false,
  },
  OUT_OF_BRANCH_SCOPE: {
    message:
      'This patient belongs to a clinic branch outside your assigned access scope. Switch to an authorized branch or contact your Clinic Owner.',
    retryable: false,
  },
  INVALID_STATUS_TRANSITION: {
    message:
      'This status change is not allowed from the patient’s current status. Active patients can be marked Inactive; Inactive patients can be Restored or Archived; Archived patients can be Reactivated.',
    retryable: false,
  },
  ALREADY_IN_TARGET_STATUS: {
    message: 'This patient is already in the selected status.',
    retryable: false,
  },
  SUBSCRIPTION_WRITE_LOCKED: {
    message:
      'Your clinic subscription is currently in read-only mode. Renew or upgrade your plan to update patient records.',
    retryable: false,
  },
  CLINIC_INACTIVE: {
    message:
      'The selected clinic branch is inactive. Switch to an active branch to update patient records.',
    retryable: false,
  },
  NOT_FOUND: {
    message: 'This patient record could not be found in your clinic.',
    retryable: false,
  },
  LIFECYCLE_RPC_FAILED: {
    message:
      'We could not update the selected patient statuses right now. Please refresh and try again.',
    retryable: true,
  },
  AUDIT_LOG_FAILED: {
    message:
      'We could not complete the update safely right now. No changes were saved; please try again.',
    retryable: true,
  },
};

export function mapBulkLifecycleFailureReason(code?: string, fallbackReason?: string): string {
  if (code && FRIENDLY_ERROR_CODE_MAP[code]) {
    return FRIENDLY_ERROR_CODE_MAP[code].message;
  }
  if (fallbackReason && !RAW_DB_ERROR_PATTERN.test(fallbackReason)) {
    return fallbackReason;
  }
  return 'This patient could not be updated right now. Please refresh the list and try again.';
}

export function mapHttpErrorToFriendlyMessage(
  status: number,
  serverMessage?: string,
  code?: string
): { message: string; retryable: boolean } {
  if (code && FRIENDLY_ERROR_CODE_MAP[code]) {
    return FRIENDLY_ERROR_CODE_MAP[code];
  }

  const cleanMsg =
    serverMessage && !RAW_DB_ERROR_PATTERN.test(serverMessage) ? serverMessage : '';

  if (status === 401) {
    return {
      message: 'Your session has expired. Please sign in again to continue.',
      retryable: false,
    };
  }
  if (status === 402) {
    return {
      message:
        cleanMsg ||
        'Your clinic subscription is currently in read-only mode or does not include this feature.',
      retryable: false,
    };
  }
  if (status === 403) {
    return {
      message:
        cleanMsg ||
        'You do not have permission or branch access for this operation.',
      retryable: false,
    };
  }
  if (status === 404) {
    return {
      message: cleanMsg || 'The requested record was not found.',
      retryable: false,
    };
  }
  if (status === 409) {
    return {
      message:
        cleanMsg ||
        'This record was updated by someone else. Please refresh and try again.',
      retryable: code === 'LEASE_CONFLICT' || code === 'WORKER_BUSY',
    };
  }
  if (status === 410) {
    return {
      message:
        cleanMsg ||
        'This export job has expired. Please create a new export.',
      retryable: false,
    };
  }
  if (status === 413) {
    return {
      message:
        cleanMsg ||
        'The uploaded Excel workbook exceeds the maximum allowed 10 MB file size or row limit.',
      retryable: false,
    };
  }
  if (status >= 500) {
    return {
      message:
        cleanMsg ||
        'Something went wrong on our end. Please try again in a moment.',
      retryable: true,
    };
  }
  if (status === 429) {
    return {
      message: 'Too many requests right now. Please wait a moment and try again.',
      retryable: true,
    };
  }
  if (status >= 500) {
    return {
      message:
        cleanMsg ||
        'A temporary server error occurred while processing your request. You can retry safely.',
      retryable: true,
    };
  }
  return {
    message: cleanMsg || 'The request could not be completed. Please review your input and try again.',
    retryable: false,
  };
}

async function getAccessToken(): Promise<string> {
  const supabase = getSupabaseClient();
  const {
    data: { session },
  } = await supabase.auth.getSession();
  if (!session?.access_token) {
    throw new PatientImportExportClientError(
      'Your session has expired. Please sign in again.',
      401,
      'UNAUTHORIZED',
      false
    );
  }
  return session.access_token;
}

async function parseJsonResponse<T>(res: Response): Promise<T> {
  let payload: Record<string, unknown> = {};
  try {
    payload = (await res.json()) as Record<string, unknown>;
  } catch {
    payload = {};
  }

  if (!res.ok) {
    const code = typeof payload.code === 'string' ? payload.code : 'API_ERROR';
    const serverMsg = typeof payload.error === 'string' ? payload.error : undefined;
    const mapped = mapHttpErrorToFriendlyMessage(res.status, serverMsg, code);
    throw new PatientImportExportClientError(mapped.message, res.status, code, mapped.retryable);
  }

  return payload as T;
}

function extractDownloadFileName(res: Response, fallbackName: string): string {
  const disposition = res.headers.get('content-disposition') || '';
  const match = disposition.match(/filename\*?=(?:UTF-8''|")?([^";\n]+)"?/i);
  if (match?.[1]) {
    return decodeURIComponent(match[1].replace(/"/g, '').trim()) || fallbackName;
  }
  return fallbackName;
}

export function triggerAuthenticatedBlobDownload(blob: Blob, fileName: string): void {
  const objectUrl = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = objectUrl;
  anchor.download = fileName;
  anchor.style.display = 'none';
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
  setTimeout(() => {
    URL.revokeObjectURL(objectUrl);
  }, 1000);
}

export async function fetchImportContext(
  clinicId?: string | null,
  signal?: AbortSignal
): Promise<AuthorizedImportContext> {
  const token = await getAccessToken();
  const qs = clinicId ? `?clinic_id=${encodeURIComponent(clinicId)}` : '';
  const res = await fetch(`/api/patients/import/context${qs}`, {
    headers: { Authorization: `Bearer ${token}` },
    cache: 'no-store',
    signal,
  });
  const data = await parseJsonResponse<{ context: AuthorizedImportContext }>(res);
  return data.context;
}

export async function downloadImportTemplate(clinicId: string): Promise<string> {
  const token = await getAccessToken();
  const res = await fetch(
    `/api/patients/import/template?clinic_id=${encodeURIComponent(clinicId)}`,
    {
      headers: { Authorization: `Bearer ${token}` },
      cache: 'no-store',
    }
  );
  if (!res.ok) {
    await parseJsonResponse(res);
  }
  const blob = await res.blob();
  const fileName = extractDownloadFileName(res, 'healthiva_patient_import_template.xlsx');
  triggerAuthenticatedBlobDownload(blob, fileName);
  return fileName;
}

export async function listImportJobs(params: {
  page?: number;
  pageSize?: number;
  clinicId?: string | null;
  signal?: AbortSignal;
}): Promise<PaginatedResult<SafeImportJobSummary>> {
  const token = await getAccessToken();
  const qs = new URLSearchParams({
    page: String(params.page ?? 1),
    page_size: String(params.pageSize ?? 20),
  });
  if (params.clinicId) qs.set('clinic_id', params.clinicId);
  const res = await fetch(`/api/patients/import?${qs.toString()}`, {
    headers: { Authorization: `Bearer ${token}` },
    cache: 'no-store',
    signal: params.signal,
  });
  return parseJsonResponse<PaginatedResult<SafeImportJobSummary>>(res);
}

export async function createImportJob(params: {
  clinicId: string;
  fileName: string;
  fileSizeBytes: number;
  mimeType?: string;
}): Promise<SafeImportJobSummary> {
  const token = await getAccessToken();
  const res = await fetch('/api/patients/import', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      clinicId: params.clinicId,
      fileName: params.fileName,
      fileSizeBytes: params.fileSizeBytes,
      mimeType:
        params.mimeType ||
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    }),
  });
  const data = await parseJsonResponse<{ job: SafeImportJobSummary }>(res);
  return data.job;
}

export async function getImportJob(
  jobId: string,
  signal?: AbortSignal
): Promise<SafeImportJobSummary> {
  const token = await getAccessToken();
  const res = await fetch(`/api/patients/import/${encodeURIComponent(jobId)}`, {
    headers: { Authorization: `Bearer ${token}` },
    cache: 'no-store',
    signal,
  });
  const data = await parseJsonResponse<{ job: SafeImportJobSummary }>(res);
  return data.job;
}

export async function getImportJobRows(params: {
  jobId: string;
  page?: number;
  pageSize?: number;
  validationStatus?: ValidationStatus;
  status?: ImportRowStatus;
  signal?: AbortSignal;
}): Promise<PaginatedResult<SafeImportRowSummary>> {
  const token = await getAccessToken();
  const qs = new URLSearchParams({
    page: String(params.page ?? 1),
    page_size: String(params.pageSize ?? 25),
  });
  if (params.validationStatus) qs.set('validation_status', params.validationStatus);
  if (params.status) qs.set('status', params.status);

  const res = await fetch(
    `/api/patients/import/${encodeURIComponent(params.jobId)}/rows?${qs.toString()}`,
    {
      headers: { Authorization: `Bearer ${token}` },
      cache: 'no-store',
      signal: params.signal,
    }
  );
  return parseJsonResponse<PaginatedResult<SafeImportRowSummary>>(res);
}

export async function uploadImportWorkbook(
  jobId: string,
  file: File
): Promise<UploadWorkbookResult> {
  const token = await getAccessToken();
  const formData = new FormData();
  formData.append('file', file);
  const res = await fetch(`/api/patients/import/${encodeURIComponent(jobId)}/rows`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
    body: formData,
  });
  return parseJsonResponse<UploadWorkbookResult>(res);
}

export async function saveImportDuplicateDecisions(
  jobId: string,
  decisions: Array<{ clientRowId: string; decision: DuplicateDecision }>
): Promise<{ updatedCount: number }> {
  const token = await getAccessToken();
  const res = await fetch(`/api/patients/import/${encodeURIComponent(jobId)}/duplicates`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ decisions }),
  });
  return parseJsonResponse<{ updatedCount: number }>(res);
}

export async function completeImportValidation(jobId: string): Promise<SafeImportJobSummary> {
  const token = await getAccessToken();
  const res = await fetch(`/api/patients/import/${encodeURIComponent(jobId)}/validate`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
  });
  const data = await parseJsonResponse<{ job: SafeImportJobSummary }>(res);
  return data.job;
}

export async function processImportBatch(
  jobId: string,
  batchSize = IMPORT_MAX_BATCH_SIZE,
  signal?: AbortSignal
): Promise<BatchExecutionResult> {
  const token = await getAccessToken();
  const res = await fetch(`/api/patients/import/${encodeURIComponent(jobId)}/process`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ batchSize: Math.min(IMPORT_MAX_BATCH_SIZE, Math.max(1, batchSize)) }),
    signal,
  });
  return parseJsonResponse<BatchExecutionResult>(res);
}

export async function downloadImportErrorReport(jobId: string): Promise<string> {
  const token = await getAccessToken();
  const res = await fetch(`/api/patients/import/${encodeURIComponent(jobId)}/errors`, {
    headers: { Authorization: `Bearer ${token}` },
    cache: 'no-store',
  });
  if (!res.ok) {
    await parseJsonResponse(res);
  }
  const blob = await res.blob();
  const fileName = extractDownloadFileName(res, `patient_import_errors_${jobId.slice(0, 8)}.xlsx`);
  triggerAuthenticatedBlobDownload(blob, fileName);
  return fileName;
}

export async function cancelImportJob(
  jobId: string,
  reasonCode: 'USER_CANCELLED' = 'USER_CANCELLED'
): Promise<SafeImportJobSummary> {
  const token = await getAccessToken();
  const res = await fetch(`/api/patients/import/${encodeURIComponent(jobId)}/cancel`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ reasonCode }),
  });
  const data = await parseJsonResponse<{ job: SafeImportJobSummary }>(res);
  return data.job;
}

export async function listExportJobs(params: {
  page?: number;
  pageSize?: number;
  clinicId?: string | null;
  status?: ExportJobStatus | null;
  signal?: AbortSignal;
}): Promise<PaginatedResult<SafeExportJobSummary>> {
  const token = await getAccessToken();
  const qs = new URLSearchParams({
    page: String(params.page ?? 1),
    page_size: String(params.pageSize ?? 20),
  });
  if (params.clinicId) qs.set('clinic_id', params.clinicId);
  if (params.status) qs.set('status', params.status);
  const res = await fetch(`/api/patients/export?${qs.toString()}`, {
    headers: { Authorization: `Bearer ${token}` },
    cache: 'no-store',
    signal: params.signal,
  });
  return parseJsonResponse<PaginatedResult<SafeExportJobSummary>>(res);
}

export async function createExportJob(
  filters: ExportFiltersInput
): Promise<SafeExportJobSummary> {
  const token = await getAccessToken();
  const res = await fetch('/api/patients/export', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ filters }),
  });
  const data = await parseJsonResponse<{ job: SafeExportJobSummary }>(res);
  return data.job;
}

export async function getExportJob(jobId: string): Promise<SafeExportJobSummary> {
  const token = await getAccessToken();
  const res = await fetch(`/api/patients/export/${encodeURIComponent(jobId)}`, {
    headers: { Authorization: `Bearer ${token}` },
    cache: 'no-store',
  });
  const data = await parseJsonResponse<{ job: SafeExportJobSummary }>(res);
  return data.job;
}

export async function downloadExportWorkbook(jobId: string): Promise<string> {
  const token = await getAccessToken();
  const res = await fetch(`/api/patients/export/${encodeURIComponent(jobId)}/download`, {
    headers: { Authorization: `Bearer ${token}` },
    cache: 'no-store',
  });
  if (!res.ok) {
    await parseJsonResponse(res);
  }
  const blob = await res.blob();
  const fileName = extractDownloadFileName(res, `healthiva_patients_export_${jobId.slice(0, 8)}.xlsx`);
  triggerAuthenticatedBlobDownload(blob, fileName);
  return fileName;
}
