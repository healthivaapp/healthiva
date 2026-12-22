import crypto from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import { getServiceRoleClient, type AuthorizeSuccess } from '@/lib/server-auth';
import { resolveActiveFormSchema, type ResolvedFieldSchema } from '@/lib/services/form-service';
import {
  signWorkerTicket,
  verifyWorkerTicket,
} from '@/lib/security/worker-ticket-crypto';
import {
  ALLOWED_CANCELLATION_REASONS,
  buildExistingPatientLookupIndex,
  type CancellationReasonCode,
  type DuplicateDecision,
  type ImportJobStatus,
  type ImportRowStatus,
  type ImportRowValidationInput,
  type RowValidationErrorItem,
  validatePatientImportRow,
  type ValidationStatus,
} from '@/lib/validation/patient-import-validation';

if (typeof window !== 'undefined') {
  throw new Error('patient-import-service is strictly server-only.');
}

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export const MAX_IMPORT_BATCH_SIZE = 50;
const DEFAULT_LEASE_SECONDS = 60;
const DEFAULT_TICKET_SECONDS = 60;

export class ImportExportServiceError extends Error {
  public readonly statusCode: number;
  public readonly code: string;

  constructor(message: string, statusCode = 400, code = 'IMPORT_EXPORT_ERROR') {
    super(message);
    this.name = 'ImportExportServiceError';
    this.statusCode = statusCode;
    this.code = code;
  }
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

export interface BatchExecutionResult {
  job: SafeImportJobSummary;
  batchProcessed: number;
  batchSuccess: number;
  batchFailed: number;
  batchSkipped: number;
  remainingPending: number;
  isComplete: boolean;
}

interface RawImportJobRow {
  id: string;
  organization_id: string;
  clinic_id: string;
  created_by: string;
  file_name: string;
  file_size_bytes: number;
  mime_type: string;
  status: ImportJobStatus;
  total_rows: number;
  processed_rows: number;
  successful_rows: number;
  failed_rows: number;
  skipped_rows: number;
  started_at: string | null;
  completed_at: string | null;
  created_at: string;
  updated_at: string;
}

export function isValidUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_REGEX.test(value.trim());
}

export function sanitizeDisplayFileName(rawName: string): string {
  const base = rawName.replace(/^.*[/\\]/, '').trim();
  const safe = base.replace(/[^a-zA-Z0-9._\-\s]/g, '_').slice(0, 200);
  return safe || 'patient_import.xlsx';
}

export function toSafeImportJobSummary(raw: RawImportJobRow): SafeImportJobSummary {
  const total = Number(raw.total_rows || 0);
  const processed = Number(raw.processed_rows || 0);
  const progressPercentage =
    total > 0 ? Math.min(100, Math.round((processed / total) * 100)) : raw.status === 'completed' ? 100 : 0;

  return {
    id: raw.id,
    organizationId: raw.organization_id,
    clinicId: raw.clinic_id,
    fileName: raw.file_name,
    fileSizeBytes: Number(raw.file_size_bytes || 0),
    status: raw.status,
    totalRows: total,
    processedRows: processed,
    successfulRows: Number(raw.successful_rows || 0),
    failedRows: Number(raw.failed_rows || 0),
    skippedRows: Number(raw.skipped_rows || 0),
    progressPercentage,
    startedAt: raw.started_at ?? null,
    completedAt: raw.completed_at ?? null,
    createdAt: raw.created_at,
    updatedAt: raw.updated_at,
  };
}

export function toSafeImportRowSummary(raw: {
  id: string;
  job_id: string;
  client_row_id: string;
  row_number: number;
  status: ImportRowStatus;
  validation_status: ValidationStatus;
  validation_errors_json?: unknown;
  import_error?: string | null;
  patient_id?: string | null;
  processed_at?: string | null;
}): SafeImportRowSummary {
  return {
    id: raw.id,
    jobId: raw.job_id,
    clientRowId: raw.client_row_id,
    rowNumber: Number(raw.row_number),
    status: raw.status,
    validationStatus: raw.validation_status,
    validationErrors: Array.isArray(raw.validation_errors_json)
      ? (raw.validation_errors_json as RowValidationErrorItem[])
      : [],
    importError: raw.import_error ?? null,
    patientId: raw.patient_id ?? null,
    processedAt: raw.processed_at ?? null,
  };
}

export async function getAuthorizedClinicIdsForActor(
  auth: AuthorizeSuccess
): Promise<Set<string> | null> {
  if (auth.isOwner) {
    return null; // Owner/Admin org-wide branch visibility
  }
  const { data: scopes, error: scopeErr } = await auth.client
    .from('membership_clinic_scopes')
    .select('clinic_id')
    .eq('membership_id', auth.membership.id);

  if (scopeErr) {
    throw new ImportExportServiceError(
      'Unable to resolve authorized clinic branches for your account.',
      500,
      'BRANCH_SCOPE_QUERY_FAILED'
    );
  }

  return new Set((scopes || []).map((s: { clinic_id: string }) => s.clinic_id));
}

async function assertAuthorizedClinicForWrite(
  auth: AuthorizeSuccess,
  adminClient: SupabaseClient,
  clinicId: string
): Promise<void> {
  if (!isValidUuid(clinicId)) {
    throw new ImportExportServiceError('Valid clinicId is required.', 400, 'INVALID_CLINIC_ID');
  }

  const { data: clinic, error: clinicErr } = await auth.client
    .from('clinics')
    .select('id, organization_id, is_active')
    .eq('id', clinicId)
    .eq('organization_id', auth.organizationId)
    .maybeSingle();

  if (clinicErr) {
    throw new ImportExportServiceError(
      'Unable to verify target clinic branch.',
      500,
      'CLINIC_QUERY_FAILED'
    );
  }

  if (!clinic) {
    throw new ImportExportServiceError(
      'Target clinic does not belong to your organization.',
      403,
      'CROSS_TENANT_CLINIC'
    );
  }

  if (!clinic.is_active) {
    throw new ImportExportServiceError(
      'Cannot perform import operations on an inactive clinic.',
      403,
      'CLINIC_INACTIVE'
    );
  }

  if (!auth.isOwner) {
    const allowedIds = await getAuthorizedClinicIdsForActor(auth);
    if (!allowedIds || !allowedIds.has(clinicId)) {
      throw new ImportExportServiceError(
        'Access denied: You are not assigned to this clinic branch.',
        403,
        'OUT_OF_BRANCH_SCOPE'
      );
    }
  }
}

async function loadAndAuthorizeImportJob(params: {
  auth: AuthorizeSuccess;
  adminClient: SupabaseClient;
  jobId: string;
  requireWriteDelegation?: boolean;
}): Promise<RawImportJobRow> {
  const { auth, adminClient, jobId, requireWriteDelegation = false } = params;

  if (!isValidUuid(jobId)) {
    throw new ImportExportServiceError('Invalid import job ID.', 400, 'INVALID_JOB_ID');
  }

  const { data: job, error } = await adminClient
    .from('patient_import_jobs')
    .select(
      'id, organization_id, clinic_id, created_by, file_name, file_size_bytes, mime_type, status, total_rows, processed_rows, successful_rows, failed_rows, skipped_rows, started_at, completed_at, created_at, updated_at'
    )
    .eq('id', jobId)
    .maybeSingle();

  if (error || !job) {
    throw new ImportExportServiceError('Import job not found.', 404, 'JOB_NOT_FOUND');
  }

  const typedJob = job as RawImportJobRow;

  if (typedJob.organization_id !== auth.organizationId) {
    throw new ImportExportServiceError(
      'Access denied: Import job belongs to another organization.',
      403,
      'CROSS_TENANT_JOB'
    );
  }

  if (!auth.isOwner) {
    const allowedIds = await getAuthorizedClinicIdsForActor(auth);
    if (!allowedIds || !allowedIds.has(typedJob.clinic_id)) {
      throw new ImportExportServiceError(
        'Access denied: Import job clinic is outside your branch scope.',
        403,
        'OUT_OF_BRANCH_SCOPE'
      );
    }
  }

  if (requireWriteDelegation && typedJob.created_by !== auth.user.id && !auth.isOwner) {
    throw new ImportExportServiceError(
      'Access denied: Only the job creator or an organization authority can perform this action.',
      403,
      'DELEGATION_FORBIDDEN'
    );
  }

  return typedJob;
}

function assertNotWriteLocked(auth: AuthorizeSuccess): void {
  if (auth.entitlements.isWriteLocked) {
    throw new ImportExportServiceError(
      'Your clinic subscription or free trial has expired. Bulk patient import is disabled in read-only mode.',
      402,
      'SUBSCRIPTION_WRITE_LOCKED'
    );
  }
}

export async function getAuthorizedImportContext(
  auth: AuthorizeSuccess,
  selectedClinicId?: string | null
): Promise<AuthorizedImportContext> {
  const allowedIds = await getAuthorizedClinicIdsForActor(auth);

  const { data: clinicRows, error: clinicErr } = await auth.client
    .from('clinics')
    .select('id, name, code, is_active')
    .eq('organization_id', auth.organizationId)
    .eq('is_active', true)
    .order('created_at', { ascending: true });

  if (clinicErr) {
    throw new ImportExportServiceError(
      'Unable to load authorized clinic branches.',
      500,
      'CLINIC_QUERY_FAILED'
    );
  }

  const clinics: AuthorizedClinicOption[] = (clinicRows || [])
    .filter((c: { id: string }) => !allowedIds || allowedIds.has(c.id))
    .map((c: { id: string; name: string; code: string; is_active: boolean }) => ({
      id: c.id,
      name: c.name,
      code: c.code,
      isActive: Boolean(c.is_active),
    }));

  const effectiveClinicId =
    selectedClinicId && clinics.some((c) => c.id === selectedClinicId)
      ? selectedClinicId
      : clinics[0]?.id || null;

  const formRes = await resolveActiveFormSchema({
    client: auth.client,
    organizationId: auth.organizationId,
    entityType: 'patient',
    clinicId: effectiveClinicId,
  });

  return {
    organizationId: auth.organizationId,
    organizationName: auth.organizationName,
    isWriteLocked: auth.entitlements.isWriteLocked,
    clinics,
    formVersionId: formRes.success ? formRes.formVersionId : null,
    dynamicFields: formRes.success ? formRes.schema : [],
  };
}

export async function createImportJob(params: {
  auth: AuthorizeSuccess;
  clinicId: string;
  fileName: string;
  fileSizeBytes: number;
  mimeType: string;
}): Promise<SafeImportJobSummary> {
  const { auth, clinicId, fileName, fileSizeBytes, mimeType } = params;
  assertNotWriteLocked(auth);

  const adminClient = getServiceRoleClient();
  await assertAuthorizedClinicForWrite(auth, adminClient, clinicId);

  const safeName = sanitizeDisplayFileName(fileName);
  const safeSize = Math.max(0, Math.floor(Number(fileSizeBytes || 0)));
  const safeMime = (mimeType || 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
    .trim()
    .slice(0, 100);

  const { data: created, error } = await adminClient
    .from('patient_import_jobs')
    .insert({
      organization_id: auth.organizationId,
      clinic_id: clinicId,
      created_by: auth.user.id,
      file_name: safeName,
      file_size_bytes: safeSize,
      mime_type: safeMime,
      status: 'draft',
      total_rows: 0,
    })
    .select(
      'id, organization_id, clinic_id, created_by, file_name, file_size_bytes, mime_type, status, total_rows, processed_rows, successful_rows, failed_rows, skipped_rows, started_at, completed_at, created_at, updated_at'
    )
    .single();

  if (error || !created) {
    console.error('[createImportJob DB error]:', {
      code: error?.code,
      message: error?.message,
      details: error?.details,
    });
    throw new ImportExportServiceError(
      'Unable to create patient import job.',
      400,
      'JOB_CREATE_FAILED'
    );
  }

  return toSafeImportJobSummary(created as RawImportJobRow);
}

export function buildCanonicalRawPayload(input: ImportRowValidationInput): Record<string, unknown> {
  const customFields = input.customFields ?? {};
  const sortedCustom: Record<string, unknown> = {};
  for (const key of Object.keys(customFields).sort()) {
    sortedCustom[key] = customFields[key] ?? null;
  }
  return {
    full_name: input.fullName ?? null,
    mobile: input.mobile ?? null,
    email: input.email ?? null,
    gender: input.gender ?? null,
    date_of_birth: input.dateOfBirth ?? null,
    address: input.address ?? null,
    patient_code: input.patientCode ?? null,
    custom_fields: sortedCustom,
  };
}

export function computeRowContentHash(rawPayload: Record<string, unknown>): string {
  const normalized = {
    full_name: rawPayload.full_name ?? null,
    mobile: rawPayload.mobile ?? null,
    email: rawPayload.email ?? null,
    gender: rawPayload.gender ?? null,
    date_of_birth: rawPayload.date_of_birth ?? null,
    address: rawPayload.address ?? null,
    patient_code: rawPayload.patient_code ?? null,
    custom_fields:
      rawPayload.custom_fields && typeof rawPayload.custom_fields === 'object'
        ? Object.keys(rawPayload.custom_fields as Record<string, unknown>)
            .sort()
            .reduce<Record<string, unknown>>((acc, k) => {
              acc[k] = (rawPayload.custom_fields as Record<string, unknown>)[k] ?? null;
              return acc;
            }, {})
        : {},
  };
  return crypto.createHash('sha256').update(JSON.stringify(normalized)).digest('hex');
}

export function resolveImportClientRowId(input: ImportRowValidationInput, idx: number): string {
  if (input.clientRowId && input.clientRowId.trim()) {
    return input.clientRowId.trim().slice(0, 100);
  }
  const hash = computeRowContentHash(buildCanonicalRawPayload(input));
  return `row-${idx + 1}-${hash.slice(0, 12)}`;
}

export function assertRetryDatasetMatchesExisting(params: {
  existingRawByClientId: Map<string, Record<string, unknown>>;
  incomingRows: Array<{ clientRowId: string; rawPayload: Record<string, unknown> }>;
  expectedTotalRows: number | null;
}): void {
  const { existingRawByClientId, incomingRows, expectedTotalRows } = params;
  if (existingRawByClientId.size === 0) return;

  const incomingById = new Map<string, Record<string, unknown>>();
  for (const row of incomingRows) {
    incomingById.set(row.clientRowId, row.rawPayload);
  }

  for (const [existingId, existingRaw] of existingRawByClientId.entries()) {
    const incomingRaw = incomingById.get(existingId);
    if (!incomingRaw) {
      throw new ImportExportServiceError(
        'Cannot upload a different dataset to an already-validated import job. Create a new import job instead.',
        409,
        'WORKBOOK_MISMATCH_ON_RETRY'
      );
    }
    if (computeRowContentHash(existingRaw) !== computeRowContentHash(incomingRaw)) {
      throw new ImportExportServiceError(
        'Row content has changed for an existing row ID. Create a new import job instead.',
        409,
        'WORKBOOK_MISMATCH_ON_RETRY'
      );
    }
  }

  // If the prior upload already persisted all expected rows, reject adding extra rows on retry
  if (
    expectedTotalRows !== null &&
    existingRawByClientId.size >= expectedTotalRows &&
    incomingById.size !== existingRawByClientId.size
  ) {
    throw new ImportExportServiceError(
      'Cannot alter row count on an already-validated import job. Create a new import job instead.',
      409,
      'WORKBOOK_MISMATCH_ON_RETRY'
    );
  }
}

export async function uploadAndValidateImportRows(params: {
  auth: AuthorizeSuccess;
  jobId: string;
  rows: ImportRowValidationInput[];
}): Promise<{
  job: SafeImportJobSummary;
  validCount: number;
  invalidCount: number;
  duplicateWarningCount: number;
  formVersionId: string | null;
}> {
  const { auth, jobId, rows } = params;
  assertNotWriteLocked(auth);

  if (!Array.isArray(rows) || rows.length === 0) {
    throw new ImportExportServiceError('At least one patient row is required.', 400, 'EMPTY_ROWS');
  }

  const adminClient = getServiceRoleClient();
  const job = await loadAndAuthorizeImportJob({
    auth,
    adminClient,
    jobId,
    requireWriteDelegation: true,
  });

  if (job.status !== 'draft' && job.status !== 'validating') {
    throw new ImportExportServiceError(
      `Cannot upload rows to job in "${job.status}" status.`,
      409,
      'INVALID_JOB_STATE'
    );
  }

  // Transition draft -> validating atomically (guards against concurrent initial uploads)
  if (job.status === 'draft') {
    const { data: transitioned } = await adminClient
      .from('patient_import_jobs')
      .update({ status: 'validating', total_rows: rows.length })
      .eq('id', job.id)
      .eq('status', 'draft')
      .select('id')
      .maybeSingle();

    if (!transitioned) {
      throw new ImportExportServiceError(
        'Concurrent upload detected for this import job. Retry after refreshing job status.',
        409,
        'CONCURRENT_UPLOAD_CONFLICT'
      );
    }
  } else if (job.total_rows === 0) {
    await adminClient
      .from('patient_import_jobs')
      .update({ total_rows: rows.length })
      .eq('id', job.id);
  }

  const formRes = await resolveActiveFormSchema({
    client: auth.client,
    organizationId: auth.organizationId,
    entityType: 'patient',
    clinicId: job.clinic_id,
  });
  if (!formRes.success) {
    throw new ImportExportServiceError(
      'Unable to resolve active patient form schema for target branch.',
      500,
      'FORM_SCHEMA_ERROR'
    );
  }

  const { data: existingPatients, error: patErr } = await auth.client
    .from('patients')
    .select('patient_code, mobile, full_name')
    .eq('organization_id', auth.organizationId);

  if (patErr) {
    throw new ImportExportServiceError(
      'Unable to query existing patients for duplicate detection.',
      500,
      'PATIENT_LOOKUP_FAILED'
    );
  }

  const existingIndex = buildExistingPatientLookupIndex(existingPatients || []);
  const seenWorkbookKeys = new Set<string>();

  // Check for already-persisted raw payloads to enforce content-verified idempotent retries
  const { data: alreadyPersistedPayloads } = await adminClient
    .from('patient_import_raw_payloads')
    .select('client_row_id, raw_data_json')
    .eq('job_id', job.id)
    .eq('organization_id', auth.organizationId);

  const existingRawByClientId = new Map<string, Record<string, unknown>>();
  for (const r of alreadyPersistedPayloads || []) {
    existingRawByClientId.set(
      String(r.client_row_id),
      (r.raw_data_json || {}) as Record<string, unknown>
    );
  }
  const existingClientRowIds = new Set(existingRawByClientId.keys());

  const preparedRows = rows.map((input, idx) => {
    const rawPayload = buildCanonicalRawPayload(input);
    const clientRowId = resolveImportClientRowId(input, idx);
    return { input, clientRowId, rawPayload };
  });

  assertRetryDatasetMatchesExisting({
    existingRawByClientId,
    incomingRows: preparedRows.map((p) => ({
      clientRowId: p.clientRowId,
      rawPayload: p.rawPayload,
    })),
    expectedTotalRows: job.total_rows ?? null,
  });

  let validCount = 0;
  let invalidCount = 0;
  let duplicateWarningCount = 0;

  const jobRowInserts: Array<Record<string, unknown>> = [];
  const rawPayloadInserts: Array<Record<string, unknown>> = [];
  const stagingInserts: Array<Record<string, unknown>> = [];

  for (let idx = 0; idx < preparedRows.length; idx++) {
    const { input, clientRowId, rawPayload } = preparedRows[idx];
    const rowNumber = Number.isInteger(input.rowNumber) && input.rowNumber > 0 ? input.rowNumber : idx + 1;

    const mergedIndex = {
      byCode: existingIndex.byCode,
      byMobileAndName: new Set([
        ...existingIndex.byMobileAndName,
        ...seenWorkbookKeys,
      ]),
    };

    const validated = validatePatientImportRow({
      input: { ...input, clientRowId, rowNumber },
      branchSchema: formRes.schema,
      existingIndex: mergedIndex,
    });

    if (validated.stagedPayload?.mobile && validated.stagedPayload?.full_name) {
      seenWorkbookKeys.add(
        `${validated.stagedPayload.mobile}|${validated.stagedPayload.full_name.trim().replace(/\s+/g, ' ').toLowerCase()}`
      );
    }

    if (validated.duplicateWarning) duplicateWarningCount += 1;
    if (validated.validationStatus === 'valid') validCount += 1;
    else invalidCount += 1;

    if (existingClientRowIds.has(clientRowId)) {
      continue; // Idempotent retry: skip already persisted row
    }

    const jobRowId = crypto.randomUUID();
    jobRowInserts.push({
      id: jobRowId,
      job_id: job.id,
      organization_id: auth.organizationId,
      client_row_id: clientRowId,
      row_number: rowNumber,
      status: 'pending',
      validation_status: validated.validationStatus,
      validation_errors_json: validated.errors,
      import_error: validated.importError,
    });

    rawPayloadInserts.push({
      job_row_id: jobRowId,
      job_id: job.id,
      organization_id: auth.organizationId,
      client_row_id: clientRowId,
      raw_data_json: rawPayload,
    });

    if (validated.validationStatus === 'valid' && validated.stagedPayload) {
      stagingInserts.push({
        job_row_id: jobRowId,
        job_id: job.id,
        organization_id: auth.organizationId,
        client_row_id: clientRowId,
        form_version_id: formRes.formVersionId,
        validated_data_json: validated.stagedPayload,
        is_locked: true,
      });
    }
  }

  if (jobRowInserts.length > 0) {
    const insertedRowIds = jobRowInserts.map((r) => String(r.id));
    const { error: rowErr } = await adminClient.from('patient_import_job_rows').insert(jobRowInserts);
    if (rowErr) {
      throw new ImportExportServiceError('Failed to persist import rows.', 400, 'ROW_PERSIST_FAILED');
    }

    const { error: rawErr } = await adminClient.from('patient_import_raw_payloads').insert(rawPayloadInserts);
    if (rawErr) {
      await adminClient
        .from('patient_import_job_rows')
        .delete()
        .in('id', insertedRowIds)
        .eq('job_id', job.id);
      throw new ImportExportServiceError('Failed to persist raw import payloads.', 400, 'RAW_PERSIST_FAILED');
    }

    if (stagingInserts.length > 0) {
      const { error: stgErr } = await adminClient.from('patient_import_staging_rows').insert(stagingInserts);
      if (stgErr) {
        await adminClient
          .from('patient_import_raw_payloads')
          .delete()
          .in('job_row_id', insertedRowIds)
          .eq('job_id', job.id);
        await adminClient
          .from('patient_import_job_rows')
          .delete()
          .in('id', insertedRowIds)
          .eq('job_id', job.id);
        throw new ImportExportServiceError(
          'Failed to persist validated staging rows.',
          400,
          'STAGING_PERSIST_FAILED'
        );
      }
    }
  }

  const updatedJob = await loadAndAuthorizeImportJob({ auth, adminClient, jobId: job.id });
  return {
    job: toSafeImportJobSummary(updatedJob),
    validCount,
    invalidCount,
    duplicateWarningCount,
    formVersionId: formRes.formVersionId,
  };
}

export async function getSafeImportJobStatus(
  auth: AuthorizeSuccess,
  jobId: string
): Promise<SafeImportJobSummary> {
  const adminClient = getServiceRoleClient();
  const job = await loadAndAuthorizeImportJob({ auth, adminClient, jobId });
  return toSafeImportJobSummary(job);
}

export async function getPaginatedValidationResults(params: {
  auth: AuthorizeSuccess;
  jobId: string;
  page?: number;
  pageSize?: number;
  validationStatus?: ValidationStatus;
  status?: ImportRowStatus;
}): Promise<PaginatedResult<SafeImportRowSummary>> {
  const { auth, jobId, validationStatus, status } = params;
  const page = Math.max(1, Math.floor(params.page || 1));
  const pageSize = Math.min(100, Math.max(1, Math.floor(params.pageSize || 25)));

  const adminClient = getServiceRoleClient();
  await loadAndAuthorizeImportJob({ auth, adminClient, jobId });

  let query = adminClient
    .from('patient_import_job_rows')
    .select(
      'id, job_id, client_row_id, row_number, status, validation_status, validation_errors_json, import_error, patient_id, processed_at',
      { count: 'exact' }
    )
    .eq('job_id', jobId)
    .eq('organization_id', auth.organizationId);

  if (validationStatus) {
    query = query.eq('validation_status', validationStatus);
  }
  if (status) {
    query = query.eq('status', status);
  }

  const from = (page - 1) * pageSize;
  const to = from + pageSize - 1;

  const { data, count, error } = await query
    .order('row_number', { ascending: true })
    .range(from, to);

  if (error) {
    throw new ImportExportServiceError('Unable to fetch validation results.', 500, 'FETCH_ROWS_FAILED');
  }

  const totalCount = count || 0;
  return {
    items: (data || []).map(toSafeImportRowSummary),
    page,
    pageSize,
    totalCount,
    totalPages: Math.max(1, Math.ceil(totalCount / pageSize)),
  };
}

export async function saveDuplicateDecisions(params: {
  auth: AuthorizeSuccess;
  jobId: string;
  decisions: Array<{ clientRowId: string; decision: DuplicateDecision }>;
}): Promise<{ updatedCount: number }> {
  const { auth, jobId, decisions } = params;
  assertNotWriteLocked(auth);

  if (!Array.isArray(decisions) || decisions.length === 0) {
    throw new ImportExportServiceError('At least one duplicate decision is required.', 400, 'EMPTY_DECISIONS');
  }

  const adminClient = getServiceRoleClient();
  const job = await loadAndAuthorizeImportJob({
    auth,
    adminClient,
    jobId,
    requireWriteDelegation: true,
  });

  if (job.status !== 'draft' && job.status !== 'validating') {
    throw new ImportExportServiceError(
      'Duplicate decisions can only be updated while job is in draft or validating status.',
      409,
      'INVALID_JOB_STATE'
    );
  }

  const formRes = await resolveActiveFormSchema({
    client: auth.client,
    organizationId: auth.organizationId,
    entityType: 'patient',
    clinicId: job.clinic_id,
  });

  let updatedCount = 0;

  for (const item of decisions) {
    if (!item.clientRowId || (item.decision !== 'import_anyway' && item.decision !== 'skip')) {
      throw new ImportExportServiceError('Invalid duplicate decision payload.', 400, 'INVALID_DECISION');
    }

    const { data: rowData } = await adminClient
      .from('patient_import_job_rows')
      .select('id, row_number, client_row_id')
      .eq('job_id', job.id)
      .eq('organization_id', auth.organizationId)
      .eq('client_row_id', item.clientRowId)
      .maybeSingle();

    if (!rowData) {
      throw new ImportExportServiceError(
        `Import row "${item.clientRowId}" not found.`,
        404,
        'ROW_NOT_FOUND'
      );
    }

    if (item.decision === 'skip') {
      await adminClient
        .from('patient_import_job_rows')
        .update({
          validation_status: 'invalid',
          import_error: 'DUPLICATE_NAME_MOBILE_SKIPPED',
          validation_errors_json: [
            {
              field: 'mobile',
              code: 'DUPLICATE_NAME_MOBILE_SKIPPED',
              message: 'Skipped by user due to matching name and mobile number.',
            },
          ],
        })
        .eq('id', rowData.id);
      updatedCount += 1;
      continue;
    }

    // import_anyway: re-validate raw payload and create locked staging row
    const { data: rawRow } = await adminClient
      .from('patient_import_raw_payloads')
      .select('raw_data_json')
      .eq('job_row_id', rowData.id)
      .maybeSingle();

    if (!rawRow?.raw_data_json) {
      throw new ImportExportServiceError('Original row payload missing.', 404, 'RAW_PAYLOAD_MISSING');
    }

    const raw = rawRow.raw_data_json as Record<string, unknown>;
    const validated = validatePatientImportRow({
      input: {
        clientRowId: rowData.client_row_id,
        rowNumber: rowData.row_number,
        fullName: raw.full_name as string | null,
        mobile: raw.mobile as string | null,
        email: raw.email as string | null,
        gender: raw.gender as string | null,
        dateOfBirth: raw.date_of_birth as string | null,
        address: raw.address as string | null,
        patientCode: raw.patient_code as string | null,
        customFields: (raw.custom_fields as Record<string, unknown>) || {},
        duplicateDecision: 'import_anyway',
      },
      branchSchema: formRes.schema,
      existingIndex: { byCode: new Set(), byMobileAndName: new Set() },
    });

    if (validated.validationStatus !== 'valid' || !validated.stagedPayload) {
      throw new ImportExportServiceError(
        'Row has non-duplicate validation errors and cannot be marked valid.',
        400,
        'ROW_STILL_INVALID'
      );
    }

    await adminClient.from('patient_import_staging_rows').upsert({
      job_row_id: rowData.id,
      job_id: job.id,
      organization_id: auth.organizationId,
      client_row_id: rowData.client_row_id,
      form_version_id: formRes.formVersionId,
      validated_data_json: validated.stagedPayload,
      is_locked: true,
    });

    await adminClient
      .from('patient_import_job_rows')
      .update({
        validation_status: 'valid',
        import_error: null,
        validation_errors_json: [],
      })
      .eq('id', rowData.id);

    updatedCount += 1;
  }

  return { updatedCount };
}

export async function completeImportValidation(
  auth: AuthorizeSuccess,
  jobId: string
): Promise<SafeImportJobSummary> {
  assertNotWriteLocked(auth);
  const adminClient = getServiceRoleClient();
  const job = await loadAndAuthorizeImportJob({
    auth,
    adminClient,
    jobId,
    requireWriteDelegation: true,
  });

  const { error } = await adminClient.rpc('fn_complete_patient_import_validation', {
    p_job_id: job.id,
    p_organization_id: auth.organizationId,
    p_actor_user_id: auth.user.id,
  });

  if (error) {
    throw new ImportExportServiceError(
      'Unable to complete import validation. Ensure all rows are validated and duplicate decisions are saved.',
      400,
      'VALIDATION_GATE_FAILED'
    );
  }

  const updated = await loadAndAuthorizeImportJob({ auth, adminClient, jobId: job.id });
  return toSafeImportJobSummary(updated);
}

export async function processImportBatch(params: {
  auth: AuthorizeSuccess;
  jobId: string;
  batchSize?: number;
}): Promise<BatchExecutionResult> {
  const { auth, jobId } = params;
  assertNotWriteLocked(auth);

  const batchSize = Math.floor(Number(params.batchSize ?? MAX_IMPORT_BATCH_SIZE));
  if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > MAX_IMPORT_BATCH_SIZE) {
    throw new ImportExportServiceError(
      `Batch size must be between 1 and ${MAX_IMPORT_BATCH_SIZE}.`,
      400,
      'INVALID_BATCH_SIZE'
    );
  }

  const adminClient = getServiceRoleClient();
  const job = await loadAndAuthorizeImportJob({
    auth,
    adminClient,
    jobId,
    requireWriteDelegation: true,
  });

  if (job.status !== 'processing') {
    throw new ImportExportServiceError(
      `Import job must be in "processing" status (current: "${job.status}").`,
      409,
      'INVALID_JOB_STATE'
    );
  }

  const workerId = `bff:${auth.user.id}:${crypto.randomUUID().slice(0, 8)}`;

  // 1. Acquire server-side lease
  const { data: leaseData, error: leaseErr } = await adminClient.rpc(
    'fn_acquire_patient_import_lease',
    {
      p_job_id: job.id,
      p_organization_id: auth.organizationId,
      p_clinic_id: job.clinic_id,
      p_worker_id: workerId,
      p_lease_seconds: DEFAULT_LEASE_SECONDS,
    }
  );

  if (leaseErr || !leaseData) {
    throw new ImportExportServiceError(
      'Another worker currently holds an active lease on this import job.',
      409,
      'LEASE_CONFLICT'
    );
  }

  const leaseToken = String(leaseData.lease_token);
  const fencingVersion = Number(leaseData.fencing_version);

  try {
    // 2. Register one-time worker ticket in DB
    const { data: ticketData, error: ticketErr } = await adminClient.rpc(
      'fn_issue_patient_import_worker_ticket',
      {
        p_job_id: job.id,
        p_organization_id: auth.organizationId,
        p_clinic_id: job.clinic_id,
        p_actor_user_id: auth.user.id,
        p_worker_id: workerId,
        p_lease_token: leaseToken,
        p_fencing_version: fencingVersion,
        p_ticket_duration_seconds: DEFAULT_TICKET_SECONDS,
      }
    );

    if (ticketErr || !ticketData?.ticket_id) {
      throw new ImportExportServiceError(
        'Unable to issue authorized worker ticket.',
        403,
        'TICKET_ISSUE_FAILED'
      );
    }

    // 3. Sign & verify HMAC-SHA256 worker ticket internally (never exposed to browser)
    const nowSec = Math.floor(Date.now() / 1000);
    const expiresSec = Math.floor(new Date(String(ticketData.expires_at)).getTime() / 1000);

    const signedTicket = signWorkerTicket({
      ticketId: String(ticketData.ticket_id),
      organizationId: auth.organizationId,
      clinicId: job.clinic_id,
      jobId: job.id,
      actorUserId: auth.user.id,
      workerId,
      leaseToken,
      fencingVersion,
      issuedAt: nowSec,
      expiresAt: Math.max(nowSec + 1, expiresSec),
    });

    const verified = verifyWorkerTicket(signedTicket, {
      organizationId: auth.organizationId,
      clinicId: job.clinic_id,
      jobId: job.id,
      actorUserId: auth.user.id,
      workerId,
      leaseToken,
      fencingVersion,
    });

    if (!verified.valid) {
      throw new ImportExportServiceError(verified.error, 403, verified.code);
    }

    // 4. Execute atomic batch RPC
    const { data: batchData, error: batchErr } = await adminClient.rpc(
      'fn_process_patient_import_batch',
      {
        p_job_id: job.id,
        p_organization_id: auth.organizationId,
        p_clinic_id: job.clinic_id,
        p_actor_user_id: auth.user.id,
        p_worker_id: workerId,
        p_lease_token: leaseToken,
        p_fencing_version: fencingVersion,
        p_ticket_id: verified.payload.ticketId,
        p_batch_size: batchSize,
      }
    );

    if (batchErr || !batchData) {
      throw new ImportExportServiceError(
        'Batch processing failed. Check job status and retry.',
        409,
        'BATCH_PROCESS_FAILED'
      );
    }

    const updated = await loadAndAuthorizeImportJob({ auth, adminClient, jobId: job.id });
    return {
      job: toSafeImportJobSummary(updated),
      batchProcessed: Number(batchData.batch_processed || 0),
      batchSuccess: Number(batchData.batch_success || 0),
      batchFailed: Number(batchData.batch_failed || 0),
      batchSkipped: Number(batchData.batch_skipped || 0),
      remainingPending: Number(batchData.remaining_pending || 0),
      isComplete: Boolean(batchData.is_complete),
    };
  } finally {
    // Release lease & revoke any unused tickets if job is still processing
    await adminClient
      .rpc('fn_release_patient_import_lease', {
        p_job_id: job.id,
        p_organization_id: auth.organizationId,
        p_worker_id: workerId,
        p_lease_token: leaseToken,
        p_fencing_version: fencingVersion,
      })
      .then(() => undefined, () => undefined);
  }
}

export async function cancelImportJob(params: {
  auth: AuthorizeSuccess;
  jobId: string;
  reasonCode?: string;
}): Promise<SafeImportJobSummary> {
  const { auth, jobId, reasonCode } = params;
  assertNotWriteLocked(auth);

  const adminClient = getServiceRoleClient();
  const job = await loadAndAuthorizeImportJob({
    auth,
    adminClient,
    jobId,
    requireWriteDelegation: true,
  });

  const safeReason: CancellationReasonCode = ALLOWED_CANCELLATION_REASONS.includes(
    reasonCode as CancellationReasonCode
  )
    ? (reasonCode as CancellationReasonCode)
    : 'USER_CANCELLED';

  const { error } = await adminClient.rpc('fn_cancel_patient_import_job', {
    p_job_id: job.id,
    p_organization_id: auth.organizationId,
    p_actor_user_id: auth.user.id,
    p_reason: safeReason,
  });

  if (error) {
    throw new ImportExportServiceError(
      'Unable to cancel import job.',
      409,
      'CANCEL_FAILED'
    );
  }

  const updated = await loadAndAuthorizeImportJob({ auth, adminClient, jobId: job.id });
  return toSafeImportJobSummary(updated);
}

export async function listImportHistory(params: {
  auth: AuthorizeSuccess;
  page?: number;
  pageSize?: number;
  clinicId?: string | null;
}): Promise<PaginatedResult<SafeImportJobSummary>> {
  const { auth, clinicId } = params;
  const page = Math.max(1, Math.floor(params.page || 1));
  const pageSize = Math.min(50, Math.max(1, Math.floor(params.pageSize || 20)));

  const adminClient = getServiceRoleClient();
  const allowedIds = await getAuthorizedClinicIdsForActor(auth);

  if (clinicId && !isValidUuid(clinicId)) {
    throw new ImportExportServiceError('Invalid clinicId filter.', 400, 'INVALID_CLINIC_ID');
  }
  if (clinicId && allowedIds && !allowedIds.has(clinicId)) {
    throw new ImportExportServiceError('Access denied to target clinic.', 403, 'OUT_OF_BRANCH_SCOPE');
  }

  let query = adminClient
    .from('patient_import_jobs')
    .select(
      'id, organization_id, clinic_id, created_by, file_name, file_size_bytes, mime_type, status, total_rows, processed_rows, successful_rows, failed_rows, skipped_rows, started_at, completed_at, created_at, updated_at',
      { count: 'exact' }
    )
    .eq('organization_id', auth.organizationId);

  if (clinicId) {
    query = query.eq('clinic_id', clinicId);
  } else if (allowedIds) {
    const ids = Array.from(allowedIds);
    if (ids.length === 0) {
      return { items: [], page, pageSize, totalCount: 0, totalPages: 1 };
    }
    query = query.in('clinic_id', ids);
  }

  const from = (page - 1) * pageSize;
  const to = from + pageSize - 1;

  const { data, count, error } = await query
    .order('created_at', { ascending: false })
    .range(from, to);

  if (error) {
    throw new ImportExportServiceError('Unable to load import history.', 500, 'HISTORY_FAILED');
  }

  const totalCount = count || 0;
  return {
    items: (data || []).map((r) => toSafeImportJobSummary(r as RawImportJobRow)),
    page,
    pageSize,
    totalCount,
    totalPages: Math.max(1, Math.ceil(totalCount / pageSize)),
  };
}

/**
 * Parses an uploaded `.xlsx` workbook buffer for an authorized import job
 * and persists + validates all rows into raw/staging tables.
 */
export async function uploadExcelWorkbookAndValidate(params: {
  auth: AuthorizeSuccess;
  jobId: string;
  buffer: Buffer;
}) {
  const { auth, jobId, buffer } = params;
  assertNotWriteLocked(auth);

  const adminClient = getServiceRoleClient();
  const job = await loadAndAuthorizeImportJob({
    auth,
    adminClient,
    jobId,
    requireWriteDelegation: true,
  });

  if (job.status !== 'draft' && job.status !== 'validating') {
    throw new ImportExportServiceError(
      `Cannot upload Excel workbook to job in "${job.status}" status.`,
      409,
      'INVALID_JOB_STATE'
    );
  }

  const formRes = await resolveActiveFormSchema({
    client: auth.client,
    organizationId: auth.organizationId,
    entityType: 'patient',
    clinicId: job.clinic_id,
  });

  if (!formRes.success) {
    throw new ImportExportServiceError(
      'Unable to resolve active patient form schema for target branch.',
      500,
      'FORM_SCHEMA_ERROR'
    );
  }

  const { parsePatientImportWorkbook } = await import('@/lib/excel/patient-import-excel');
  const parsed = await parsePatientImportWorkbook({
    buffer,
    expectedClinicId: job.clinic_id,
    expectedFormDefinitionId: formRes.formDefinitionId,
    expectedFormVersionId: formRes.formVersionId,
    branchSchema: formRes.schema,
  });

  const result = await uploadAndValidateImportRows({
    auth,
    jobId: job.id,
    rows: parsed.rows,
  });

  return {
    ...result,
    ignoredBranchColumns: parsed.ignoredBranchColumns,
  };
}

/**
 * Builds an Excel (.xlsx) error report for failed/skipped rows of an authorized import job.
 */
export async function getImportErrorReportBuffer(
  auth: AuthorizeSuccess,
  jobId: string
): Promise<{ buffer: Buffer; fileName: string }> {
  const adminClient = getServiceRoleClient();
  const job = await loadAndAuthorizeImportJob({ auth, adminClient, jobId });

  const { data: badRows, error } = await adminClient
    .from('patient_import_job_rows')
    .select('id, row_number, client_row_id, status, validation_status, import_error, validation_errors_json')
    .eq('job_id', job.id)
    .eq('organization_id', auth.organizationId)
    .or('status.in.(failed,skipped),validation_status.eq.invalid')
    .order('row_number', { ascending: true })
    .limit(5000);

  if (error) {
    throw new ImportExportServiceError('Unable to load error report rows.', 500, 'ERROR_REPORT_FAILED');
  }

  const rowIds = (badRows || []).map((r: { id: string }) => r.id);
  const nameByRowId = new Map<string, string>();
  if (rowIds.length > 0) {
    const { data: rawRows } = await adminClient
      .from('patient_import_raw_payloads')
      .select('job_row_id, raw_data_json')
      .in('job_row_id', rowIds);

    for (const raw of rawRows || []) {
      const payload = raw.raw_data_json as { full_name?: unknown } | null;
      if (payload?.full_name) {
        nameByRowId.set(raw.job_row_id, String(payload.full_name));
      }
    }
  }

  const { generatePatientImportErrorReportWorkbook } = await import(
    '@/lib/excel/patient-import-excel'
  );

  const reportRows = (badRows || []).map((r: {
    id: string;
    row_number: number;
    client_row_id: string;
    status: string;
    validation_status: string;
    import_error: string | null;
    validation_errors_json: unknown;
  }) => {
    const errs = Array.isArray(r.validation_errors_json)
      ? (r.validation_errors_json as RowValidationErrorItem[])
      : [];
    const message =
      errs.map((e) => e.message).filter(Boolean).join('; ') ||
      r.import_error ||
      'Row failed validation or import.';

    return {
      rowNumber: r.row_number,
      clientRowId: r.client_row_id,
      patientName: nameByRowId.get(r.id) || '',
      status: r.status !== 'pending' ? r.status : r.validation_status,
      errorCode: r.import_error || errs[0]?.code || 'ROW_VALIDATION_FAILED',
      message,
    };
  });

  const buffer = await generatePatientImportErrorReportWorkbook({
    jobId: job.id,
    fileName: job.file_name,
    rows: reportRows,
  });

  const safeBase = job.file_name.replace(/\.xlsx$/i, '').replace(/[^a-zA-Z0-9_-]/g, '_');
  return {
    buffer,
    fileName: `${safeBase}_errors.xlsx`,
  };
}
