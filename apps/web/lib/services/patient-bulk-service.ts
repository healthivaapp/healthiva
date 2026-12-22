import type { SupabaseClient } from '@supabase/supabase-js';
import type { PermissionCode } from '@/lib/permissions';
import type { ResolvedOrgEntitlements } from '@/lib/entitlements';
import { getServiceRoleClient } from '@/lib/server-auth';

export type BulkPatientStatus = 'active' | 'inactive' | 'archived';

export interface BulkPatientActorContext {
  client: SupabaseClient;
  rpcClient?: SupabaseClient;
  userId: string;
  organizationId: string;
  entitlements: ResolvedOrgEntitlements;
  userPermissions: PermissionCode[];
  isOwner?: boolean;
  assignedBranchIds?: string[];
}

export interface BulkLifecycleResultItem {
  id: string;
  code: string;
  reason: string;
}

export interface BulkLifecyclePatientsResult {
  targetStatus: BulkPatientStatus;
  updatedCount: number;
  skippedCount: number;
  failedCount: number;
  updatedIds: string[];
  skipped: BulkLifecycleResultItem[];
  failed: BulkLifecycleResultItem[];
}

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_BULK_LIFECYCLE_IDS = 50;

/**
 * Executes an atomic, branch-isolated, permission-verified patient lifecycle
 * transition (`active -> inactive`, `inactive -> archived`, `inactive -> active`,
 * or `archived -> active`) via `fn_transition_patient_lifecycle_batch`.
 */
export async function bulkTransitionPatientStatus(params: {
  ctx: BulkPatientActorContext;
  clinicId: string;
  patientIds: unknown;
  targetStatus: unknown;
  transitionType?: 'manual' | 'bulk';
}): Promise<{
  success: boolean;
  data?: BulkLifecyclePatientsResult;
  error?: string;
  code?: string;
  status: number;
}> {
  const { ctx, clinicId, patientIds, targetStatus, transitionType = 'bulk' } = params;

  if (ctx.entitlements?.isWriteLocked) {
    return {
      success: false,
      error:
        'Your clinic subscription is expired or write-locked. Existing records remain available in Read-Only Clinical Continuity Mode.',
      code: 'SUBSCRIPTION_WRITE_LOCKED',
      status: 402,
    };
  }

  const hasPerm =
    Boolean(ctx.isOwner) ||
    ctx.userPermissions.includes('patient.register') ||
    ctx.userPermissions.includes('org.manage');

  if (!hasPerm) {
    return {
      success: false,
      error: 'You do not have permission to update patient lifecycle status.',
      code: 'FORBIDDEN',
      status: 403,
    };
  }

  if (targetStatus !== 'active' && targetStatus !== 'inactive' && targetStatus !== 'archived') {
    return {
      success: false,
      error: 'Invalid target patient status. Allowed: active, inactive, archived.',
      code: 'INVALID_PATIENT_STATUS',
      status: 400,
    };
  }

  if (!clinicId || !UUID_REGEX.test(clinicId)) {
    return {
      success: false,
      error: 'A valid clinic_id is required.',
      code: 'CLINIC_ID_REQUIRED',
      status: 400,
    };
  }

  if (!ctx.isOwner && !(ctx.assignedBranchIds || []).includes(clinicId)) {
    return {
      success: false,
      error: 'Selected branch is outside your assigned branch scope.',
      code: 'OUT_OF_BRANCH_SCOPE',
      status: 403,
    };
  }

  if (!Array.isArray(patientIds) || patientIds.length === 0) {
    return {
      success: false,
      error: 'Select at least one patient to update.',
      code: 'EMPTY_PATIENT_SELECTION',
      status: 400,
    };
  }

  const uniqueIds = Array.from(
    new Set(
      patientIds
        .map((id) => (typeof id === 'string' ? id.trim() : ''))
        .filter((id) => UUID_REGEX.test(id))
    )
  );

  if (uniqueIds.length === 0) {
    return {
      success: false,
      error: 'No valid patient IDs provided.',
      code: 'INVALID_PATIENT_IDS',
      status: 400,
    };
  }

  if (uniqueIds.length > MAX_BULK_LIFECYCLE_IDS) {
    return {
      success: false,
      error: `Cannot update more than ${MAX_BULK_LIFECYCLE_IDS} patients in a single request.`,
      code: 'BULK_LIMIT_EXCEEDED',
      status: 400,
    };
  }

  try {
    const adminClient = ctx.rpcClient || getServiceRoleClient();
    const { data, error } = await adminClient.rpc('fn_transition_patient_lifecycle_batch', {
      p_organization_id: ctx.organizationId,
      p_actor_user_id: ctx.userId,
      p_clinic_id: clinicId,
      p_patient_ids: uniqueIds,
      p_target_status: targetStatus,
      p_transition_type: transitionType,
    });

    if (error) {
      const msg = error.message || 'Failed to transition patient lifecycle status.';
      const status = msg.startsWith('Forbidden')
        ? 403
        : msg.startsWith('Bad Request')
        ? 400
        : 500;
      return {
        success: false,
        error: msg,
        code: status === 403 ? 'FORBIDDEN' : status === 400 ? 'BAD_REQUEST' : 'LIFECYCLE_RPC_FAILED',
        status,
      };
    }

    const result = data as BulkLifecyclePatientsResult;
    return {
      success: true,
      data: result,
      status: 200,
    };
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : 'Failed to update selected patients.';
    return {
      success: false,
      error: message,
      status: 500,
    };
  }
}

export async function bulkDeactivatePatients(params: {
  ctx: BulkPatientActorContext;
  clinicId: string;
  patientIds: unknown;
}) {
  return bulkTransitionPatientStatus({
    ...params,
    targetStatus: 'inactive',
  });
}
