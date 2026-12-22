import crypto from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import { getServiceRoleClient, type AuthorizeSuccess } from '@/lib/server-auth';
import {
  resolveActiveFormSchema,
  resolveHistoricalFormSchema,
  type ResolvedFieldSchema,
} from '@/lib/services/form-service';
import {
  getAuthorizedClinicIdsForActor,
  ImportExportServiceError,
  isValidUuid,
  type PaginatedResult,
} from '@/lib/services/patient-import-service';
import { getExcelOperationalLimits } from '@/lib/excel/excel-config';
import {
  buildExportDynamicColumns,
  type ExportPatientRecord,
  generatePatientExportWorkbook,
} from '@/lib/excel/patient-export-excel';

if (typeof window !== 'undefined') {
  throw new Error('patient-export-service is strictly server-only.');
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
  createdByName: string | null;
  isCreatedBySelf: boolean;
  canDownload: boolean;
  workbookGenerationStatus: 'pending_excel_phase' | 'ready';
}

interface RawExportJobRow {
  id: string;
  organization_id: string;
  clinic_id: string | null;
  created_by: string;
  file_name: string | null;
  file_size_bytes: number | null;
  status: ExportJobStatus;
  filters_json: Record<string, unknown> | null;
  total_exported_rows: number;
  expires_at: string | null;
  completed_at: string | null;
  created_at: string;
  updated_at: string;
}

/**
 * Neutralizes Excel/CSV formula injection (`=`, `+`, `-`, `@`, `\t`, `\r`)
 * for upcoming workbook generation.
 */
export function escapeExcelFormulaInjection(value: unknown): string {
  if (value === null || value === undefined) return '';
  const str = String(value);
  if (/^[=+\-@\t\r]/.test(str)) {
    return `'${str}`;
  }
  return str;
}

export function toSafeExportJobSummary(
  raw: RawExportJobRow,
  options?: {
    actorUserId?: string | null;
    isOwner?: boolean;
    createdByName?: string | null;
  }
): SafeExportJobSummary {
  const isCreatedBySelf = Boolean(options?.actorUserId && raw.created_by === options.actorUserId);
  const isExpired = Boolean(raw.expires_at && new Date(raw.expires_at).getTime() <= Date.now());
  const isDownloadableStatus = raw.status !== 'failed' && raw.status !== 'cancelled';
  const canDownload =
    isDownloadableStatus && !isExpired && Boolean(options?.isOwner || isCreatedBySelf);

  return {
    id: raw.id,
    organizationId: raw.organization_id,
    clinicId: raw.clinic_id ?? null,
    fileName: raw.file_name ?? null,
    fileSizeBytes: raw.file_size_bytes ?? null,
    status: raw.status,
    filters: raw.filters_json || {},
    totalExportedRows: Number(raw.total_exported_rows || 0),
    expiresAt: raw.expires_at ?? null,
    completedAt: raw.completed_at ?? null,
    createdAt: raw.created_at,
    updatedAt: raw.updated_at,
    createdByName: options?.createdByName ?? null,
    isCreatedBySelf,
    canDownload,
    workbookGenerationStatus: raw.status === 'completed' ? 'ready' : 'pending_excel_phase',
  };
}

/**
 * Creates a permission- and scope-verified patient export job.
 * Note: Read-only export remains available even when subscription is write-locked
 * (DPDP Act 2023 / MoHFW EHR Standards clinical continuity).
 * Workbook streaming/generation is completed in the dedicated Excel phase.
 */
export async function createExportJob(params: {
  auth: AuthorizeSuccess;
  filters?: ExportFiltersInput;
}): Promise<SafeExportJobSummary> {
  const { auth, filters = {} } = params;
  const adminClient = getServiceRoleClient();
  const targetClinicId = filters.clinicId ?? null;

  if (targetClinicId === null) {
    // Org-wide export strictly requires verified org authority (Owner / Primary Owner / Administrator)
    if (!auth.isOwner) {
      throw new ImportExportServiceError(
        'Organization-wide patient export requires Owner or Administrator authority.',
        403,
        'ORG_AUTHORITY_REQUIRED'
      );
    }
  } else {
    if (!isValidUuid(targetClinicId)) {
      throw new ImportExportServiceError('Invalid clinicId.', 400, 'INVALID_CLINIC_ID');
    }
    const { data: clinic, error: clinicErr } = await auth.client
      .from('clinics')
      .select('id, is_active')
      .eq('id', targetClinicId)
      .eq('organization_id', auth.organizationId)
      .maybeSingle();

    if (clinicErr) {
      throw new ImportExportServiceError('Unable to verify target clinic.', 500, 'CLINIC_QUERY_FAILED');
    }

    if (!clinic) {
      throw new ImportExportServiceError(
        'Target clinic does not belong to your organization.',
        403,
        'CROSS_TENANT_CLINIC'
      );
    }
    if (!clinic.is_active) {
      throw new ImportExportServiceError('Target clinic is inactive.', 403, 'CLINIC_INACTIVE');
    }

    if (!auth.isOwner) {
      const allowedIds = await getAuthorizedClinicIdsForActor(auth);
      if (!allowedIds || !allowedIds.has(targetClinicId)) {
        throw new ImportExportServiceError(
          'Access denied: Target clinic is outside your branch scope.',
          403,
          'OUT_OF_BRANCH_SCOPE'
        );
      }
    }
  }

  const sanitizedFilters: Record<string, unknown> = {
    status: filters.status || 'active',
    ...(filters.createdFrom ? { createdFrom: String(filters.createdFrom).slice(0, 32) } : {}),
    ...(filters.createdTo ? { createdTo: String(filters.createdTo).slice(0, 32) } : {}),
    ...(filters.search ? { search: String(filters.search).trim().slice(0, 100) } : {}),
  };

  const { data: created, error } = await adminClient
    .from('patient_export_jobs')
    .insert({
      organization_id: auth.organizationId,
      clinic_id: targetClinicId,
      created_by: auth.user.id,
      status: 'pending',
      filters_json: sanitizedFilters,
    })
    .select(
      'id, organization_id, clinic_id, created_by, file_name, file_size_bytes, status, filters_json, total_exported_rows, expires_at, completed_at, created_at, updated_at'
    )
    .single();

  if (error || !created) {
    console.error('[createExportJob DB error]:', {
      code: error?.code,
      message: error?.message,
      details: error?.details,
    });
    throw new ImportExportServiceError(
      'Unable to create patient export job.',
      400,
      'EXPORT_CREATE_FAILED'
    );
  }

  return toSafeExportJobSummary(created as RawExportJobRow, {
    actorUserId: auth.user.id,
    isOwner: auth.isOwner,
  });
}

const ALLOWED_EXPORT_STATUSES = new Set<ExportJobStatus>([
  'pending',
  'processing',
  'completed',
  'failed',
  'cancelled',
]);

/**
 * Lists persistent export job history scoped by organization, branch authorization,
 * and existing ownership/organization-authority rules.
 */
export async function listExportHistory(params: {
  auth: AuthorizeSuccess;
  page?: number;
  pageSize?: number;
  clinicId?: string | null;
  status?: ExportJobStatus | null;
}): Promise<PaginatedResult<SafeExportJobSummary>> {
  const { auth, clinicId, status } = params;
  const page = Math.max(1, Math.floor(params.page || 1));
  const pageSize = Math.min(50, Math.max(1, Math.floor(params.pageSize || 20)));

  if (status && !ALLOWED_EXPORT_STATUSES.has(status)) {
    throw new ImportExportServiceError('Invalid export status filter.', 400, 'INVALID_STATUS');
  }

  const adminClient: SupabaseClient = getServiceRoleClient();
  const allowedIds = auth.isOwner ? null : await getAuthorizedClinicIdsForActor(auth);

  if (clinicId === 'org') {
    if (!auth.isOwner) {
      throw new ImportExportServiceError(
        'Organization-wide export history requires Owner or Administrator authority.',
        403,
        'ORG_AUTHORITY_REQUIRED'
      );
    }
  } else if (clinicId) {
    if (!isValidUuid(clinicId)) {
      throw new ImportExportServiceError('Invalid clinicId filter.', 400, 'INVALID_CLINIC_ID');
    }
    if (allowedIds && !allowedIds.has(clinicId)) {
      throw new ImportExportServiceError('Access denied to target clinic.', 403, 'OUT_OF_BRANCH_SCOPE');
    }
  }

  let query = adminClient
    .from('patient_export_jobs')
    .select(
      'id, organization_id, clinic_id, created_by, file_name, file_size_bytes, status, filters_json, total_exported_rows, expires_at, completed_at, created_at, updated_at',
      { count: 'exact' }
    )
    .eq('organization_id', auth.organizationId);

  if (clinicId === 'org') {
    query = query.is('clinic_id', null);
  } else if (clinicId) {
    query = query.eq('clinic_id', clinicId);
  } else if (allowedIds) {
    const ids = Array.from(allowedIds);
    if (ids.length === 0) {
      return { items: [], page, pageSize, totalCount: 0, totalPages: 1 };
    }
    query = query.in('clinic_id', ids);
  }

  // Non-owners only see export jobs they created (matches download delegation policy)
  if (!auth.isOwner) {
    query = query.eq('created_by', auth.user.id);
  }

  if (status) {
    query = query.eq('status', status);
  }

  const from = (page - 1) * pageSize;
  const to = from + pageSize - 1;

  const { data, count, error } = await query
    .order('created_at', { ascending: false })
    .range(from, to);

  if (error) {
    throw new ImportExportServiceError('Unable to load export history.', 500, 'EXPORT_HISTORY_FAILED');
  }

  const rawRows = (data || []) as RawExportJobRow[];
  const creatorIds = Array.from(new Set(rawRows.map((r) => r.created_by).filter(Boolean)));
  const creatorNameById = new Map<string, string>();
  if (creatorIds.length > 0) {
    const { data: profiles } = await auth.client
      .from('profiles')
      .select('id, full_name')
      .in('id', creatorIds);
    for (const p of profiles || []) {
      if (p.id && p.full_name) {
        creatorNameById.set(String(p.id), String(p.full_name));
      }
    }
  }

  const totalCount = count || 0;
  return {
    items: rawRows.map((r) =>
      toSafeExportJobSummary(r, {
        actorUserId: auth.user.id,
        isOwner: auth.isOwner,
        createdByName: creatorNameById.get(r.created_by) || null,
      })
    ),
    page,
    pageSize,
    totalCount,
    totalPages: Math.max(1, Math.ceil(totalCount / pageSize)),
  };
}

export async function getExportJobStatus(
  auth: AuthorizeSuccess,
  jobId: string
): Promise<SafeExportJobSummary> {
  if (!isValidUuid(jobId)) {
    throw new ImportExportServiceError('Invalid export job ID.', 400, 'INVALID_JOB_ID');
  }

  const adminClient: SupabaseClient = getServiceRoleClient();
  const { data: job, error } = await adminClient
    .from('patient_export_jobs')
    .select(
      'id, organization_id, clinic_id, created_by, file_name, file_size_bytes, status, filters_json, total_exported_rows, expires_at, completed_at, created_at, updated_at'
    )
    .eq('id', jobId)
    .maybeSingle();

  if (error || !job) {
    throw new ImportExportServiceError('Export job not found.', 404, 'EXPORT_JOB_NOT_FOUND');
  }

  const typed = job as RawExportJobRow;
  if (typed.organization_id !== auth.organizationId) {
    throw new ImportExportServiceError(
      'Access denied: Export job belongs to another organization.',
      403,
      'CROSS_TENANT_JOB'
    );
  }

  if (typed.clinic_id === null) {
    if (!auth.isOwner) {
      throw new ImportExportServiceError(
        'Access denied: Organization-wide export requires Owner or Administrator authority.',
        403,
        'ORG_AUTHORITY_REQUIRED'
      );
    }
  } else if (!auth.isOwner) {
    const allowedIds = await getAuthorizedClinicIdsForActor(auth);
    if (!allowedIds || !allowedIds.has(typed.clinic_id)) {
      throw new ImportExportServiceError(
        'Access denied: Export job clinic is outside your branch scope.',
        403,
        'OUT_OF_BRANCH_SCOPE'
      );
    }
  }

  return toSafeExportJobSummary(typed, {
    actorUserId: auth.user.id,
    isOwner: auth.isOwner,
  });
}

/**
 * Generates and streams an authorized `.xlsx` export workbook for a verified export job.
 * Re-checks permission, branch scope, and job ownership/delegation before generating.
 */
export function assertExportRowCountWithinLimit(
  rowCount: number,
  maxExportRows: number
): void {
  if (rowCount > maxExportRows) {
    throw new ImportExportServiceError(
      `Export matches more than the maximum allowed ${maxExportRows} rows. Please narrow your branch or date filters and try again.`,
      400,
      'EXPORT_ROW_LIMIT_EXCEEDED'
    );
  }
}

export async function recordRegeneratedDownloadAudit(params: {
  adminClient: SupabaseClient;
  organizationId: string;
  actorUserId: string;
  exportJobId: string;
  totalExportedRows: number;
  downloadRequestId: string;
}): Promise<void> {
  const {
    adminClient,
    organizationId,
    actorUserId,
    exportJobId,
    totalExportedRows,
    downloadRequestId,
  } = params;

  for (let attempt = 1; attempt <= 2; attempt++) {
    const { error } = await adminClient.rpc('fn_record_patient_export_regenerated_download', {
      p_organization_id: organizationId,
      p_actor_user_id: actorUserId,
      p_export_job_id: exportJobId,
      p_total_exported_rows: totalExportedRows,
      p_download_request_id: downloadRequestId,
    });

    if (!error) return;

    const isTransient =
      attempt === 1 &&
      (error.message?.toLowerCase().includes('fetch') ||
        error.message?.toLowerCase().includes('network') ||
        error.code === '40001' ||
        error.code === '40P01');

    if (isTransient) continue;

    throw new ImportExportServiceError(
      'Unable to record export download audit event.',
      500,
      'EXPORT_AUDIT_FAILED'
    );
  }
}

/**
 * Generates an Excel (.xlsx) workbook for an authorized export job,
 * preserving active & historical dynamic fields and escaping Excel formulas.
 * Note: Uses an in-memory ExcelJS workbook buffer (capped by MAX_EXPORT_ROWS)
 * rather than chunked streaming so ExcelJS can auto-size columns and write
 * ZIP central directory metadata safely.
 */
export async function generateAndDownloadExportWorkbook(
  auth: AuthorizeSuccess,
  jobId: string
): Promise<{ buffer: Buffer; fileName: string; totalExportedRows: number }> {
  const summary = await getExportJobStatus(auth, jobId);
  if (summary.status === 'failed' || summary.status === 'cancelled') {
    throw new ImportExportServiceError(
      'This export job failed or was cancelled and cannot be downloaded.',
      409,
      'EXPORT_NOT_DOWNLOADABLE'
    );
  }
  if (summary.expiresAt && new Date(summary.expiresAt).getTime() <= Date.now()) {
    throw new ImportExportServiceError(
      'This export job has expired. Please create a new export.',
      410,
      'EXPORT_EXPIRED'
    );
  }

  const adminClient = getServiceRoleClient();

  if (summary.clinicId) {
    const { data: clinicRow, error: clinicErr } = await auth.client
      .from('clinics')
      .select('id, is_active')
      .eq('id', summary.clinicId)
      .eq('organization_id', auth.organizationId)
      .maybeSingle();

    if (clinicErr || !clinicRow) {
      throw new ImportExportServiceError('Target clinic not found.', 403, 'CROSS_TENANT_CLINIC');
    }
    if (!clinicRow.is_active) {
      throw new ImportExportServiceError(
        'Target clinic is inactive and cannot be exported.',
        403,
        'CLINIC_INACTIVE'
      );
    }
  }

  const { data: jobRow } = await adminClient
    .from('patient_export_jobs')
    .select('created_by')
    .eq('id', jobId)
    .maybeSingle();

  if (jobRow && jobRow.created_by !== auth.user.id && !auth.isOwner) {
    throw new ImportExportServiceError(
      'Access denied: Only the export creator or an organization authority can download this export.',
      403,
      'DELEGATION_FORBIDDEN'
    );
  }

  const limits = getExcelOperationalLimits();
  const filters = summary.filters as ExportFiltersInput;
  const pageSize = 500;
  const allPatients: ExportPatientRecord[] = [];
  const seenPatientIds = new Set<string>();
  const snapshotCutoffIso = new Date().toISOString();
  let cursorCreatedAt: string | null = null;
  let cursorId: string | null = null;

  // Keyset pagination on (created_at, id) avoids shifting-offset skips and
  // duplicates under concurrent patient inserts/updates/deletes.
  // Note: Separate PostgREST HTTP requests are not a single MVCC snapshot;
  // rows not yet reached reflect committed state at page-read time.
  while (allPatients.length <= limits.maxExportRows) {
    let query = auth.client
      .from('patients')
      .select(
        'id, patient_code, full_name, mobile, gender, date_of_birth, email, address, status, created_at, form_version_id, custom_fields'
      )
      .eq('organization_id', auth.organizationId)
      .lte('created_at', snapshotCutoffIso);

    if (summary.clinicId) {
      query = query.eq('primary_clinic_id', summary.clinicId);
    }
    if (filters.status && filters.status !== 'all') {
      query = query.eq('status', filters.status);
    }
    if (filters.createdFrom) {
      query = query.gte('created_at', `${filters.createdFrom}T00:00:00Z`);
    }
    if (filters.createdTo) {
      query = query.lte('created_at', `${filters.createdTo}T23:59:59Z`);
    }
    if (filters.search) {
      const term = String(filters.search).replace(/[%_,]/g, '').trim();
      if (term) {
        query = query.or(
          `full_name.ilike.%${term}%,mobile.ilike.%${term}%,patient_code.ilike.%${term}%`
        );
      }
    }
    if (cursorCreatedAt && cursorId) {
      query = query.or(
        `created_at.gt.${cursorCreatedAt},and(created_at.eq.${cursorCreatedAt},id.gt.${cursorId})`
      );
    }

    const remainingToCheck = limits.maxExportRows - allPatients.length + 1;
    const fetchCount = Math.min(pageSize, remainingToCheck);

    const { data, error } = await query
      .order('created_at', { ascending: true })
      .order('id', { ascending: true })
      .limit(fetchCount);

    if (error) {
      throw new ImportExportServiceError('Failed to query patients for export.', 500, 'EXPORT_QUERY_FAILED');
    }

    const batch = (data || []) as ExportPatientRecord[];
    for (const row of batch) {
      if (!seenPatientIds.has(row.id)) {
        seenPatientIds.add(row.id);
        allPatients.push(row);
      }
    }
    assertExportRowCountWithinLimit(allPatients.length, limits.maxExportRows);
    if (batch.length < fetchCount) break;
    const last = batch[batch.length - 1];
    cursorCreatedAt = last.created_at;
    cursorId = last.id;
  }

  const cappedPatients = allPatients;

  const activeSchemaRes = await resolveActiveFormSchema({
    client: auth.client,
    organizationId: auth.organizationId,
    entityType: 'patient',
    clinicId: summary.clinicId,
  });

  const versionIds = Array.from(
    new Set(
      cappedPatients
        .map((p) => p.form_version_id)
        .filter((v): v is string => typeof v === 'string' && v.length > 0)
    )
  );

  const activeSchema = activeSchemaRes.success ? activeSchemaRes.schema : [];
  const historicalSchemas: ResolvedFieldSchema[][] = [];
  const historicalSchemaByVersionId = new Map<string, ResolvedFieldSchema[]>();
  for (const vId of versionIds) {
    const hist = await resolveHistoricalFormSchema({
      client: auth.client,
      organizationId: auth.organizationId,
      formVersionId: vId,
      clinicId: summary.clinicId,
    });
    if (hist.success && hist.schema.length > 0) {
      historicalSchemas.push(hist.schema);
      historicalSchemaByVersionId.set(vId, hist.schema);
    }
  }

  const dynamicColumns = buildExportDynamicColumns({
    activeSchema,
    historicalSchemas,
    patients: cappedPatients,
  });

  const buffer = await generatePatientExportWorkbook({
    patients: cappedPatients,
    dynamicColumns,
    activeSchema,
    historicalSchemaByVersionId,
  });

  const dateTag = new Date().toISOString().slice(0, 10);
  const fileName = `healthiva_patients_export_${dateTag}.xlsx`;
  const downloadRequestId = crypto.randomUUID();

  if (summary.status !== 'completed') {
    const { data: completedRow, error: updateErr } = await adminClient
      .from('patient_export_jobs')
      .update({
        status: 'completed',
        file_name: fileName,
        file_size_bytes: buffer.length,
        total_exported_rows: cappedPatients.length,
        completed_by: auth.user.id,
        completed_at: new Date().toISOString(),
      })
      .eq('id', jobId)
      .neq('status', 'completed')
      .select('id')
      .maybeSingle();

    if (updateErr) {
      console.error('[generateAndDownloadExportWorkbook DB error]:', {
        code: updateErr.code,
        message: updateErr.message,
        details: updateErr.details,
      });
      throw new ImportExportServiceError(
        'Unable to finalize patient export job.',
        500,
        'EXPORT_FINALIZE_FAILED'
      );
    }

    if (!completedRow) {
      // Another concurrent download already transitioned this job; verify it reached completed
      // and record regenerated download audit for this request before returning the workbook.
      const latest = await getExportJobStatus(auth, jobId);
      if (latest.status !== 'completed') {
        throw new ImportExportServiceError(
          'Export job could not be finalized.',
          409,
          'EXPORT_STATE_CONFLICT'
        );
      }
      await recordRegeneratedDownloadAudit({
        adminClient,
        organizationId: auth.organizationId,
        actorUserId: auth.user.id,
        exportJobId: jobId,
        totalExportedRows: cappedPatients.length,
        downloadRequestId,
      });
    }
  } else {
    await recordRegeneratedDownloadAudit({
      adminClient,
      organizationId: auth.organizationId,
      actorUserId: auth.user.id,
      exportJobId: jobId,
      totalExportedRows: cappedPatients.length,
      downloadRequestId,
    });
  }

  return {
    buffer,
    fileName,
    totalExportedRows: cappedPatients.length,
  };
}
