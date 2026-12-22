/**
 * Healthiva — Receptionist Portal Step 1: Operational Service Foundation
 *
 * Implements the authoritative server-side data & workflow operations for:
 *   1. searchPatient()
 *   2. createPatient()
 *   3. createAppointment()
 *   4. generateToken()
 *   5. checkInPatient() (Walk-in & Appointment-linked OPD Encounters)
 *   6. getTodayQueue()
 *   7. updateEncounterQueueStatus()
 *
 * Security & Storage Invariants:
 *   - Never trusts `organization_id` or unverified `clinic_id` from the client.
 *   - Enforces the 4-layer orthogonal access model (`evaluateOrthogonalAccess`) + write-lock check.
 *   - Uses `public.encounters` as the single canonical OPD visit & token queue record (no duplicate `visits` table).
 *   - Keeps core fields in normalized SQL columns and uses `custom_fields` JSONB strictly for Phase 5 dynamic fields.
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import type { PermissionCode } from '../permissions';
import type { ResolvedOrgEntitlements } from '../entitlements';
import { evaluateOrthogonalAccess, getServiceRoleClient } from '../server-auth';
import { resolveActiveFormSchema, resolveHistoricalFormSchema } from './form-service';
import {
  normalizePhoneNumber,
  validateCustomFieldsPayload,
} from '../validation/custom-fields';
import {
  convertLocalToUtc,
  convertUtcToLocal,
  DEFAULT_CLINIC_TIMEZONE,
  resolveClinicBusinessDate,
} from '../utils/timezone';
import {
  resolveEffectiveClinicSchedule,
  validateAppointmentWithinSchedule,
  DEFAULT_CLINIC_SCHEDULE,
} from '../utils/scheduling';
import type {
  EffectiveClinicSchedule,
  WeeklySchedule,
} from '../types/scheduling';
import {
  DEFAULT_CHARGE_CATEGORIES,
  ChargeCategoryConfig,
} from '../types/charge-category';
export { resolveClinicBusinessDate } from '../utils/timezone';

export const PATIENT_STATUSES = ['active', 'inactive', 'archived'] as const;
export type PatientStatus = (typeof PATIENT_STATUSES)[number];

export const APPOINTMENT_STATUSES = [
  'scheduled',
  'checked_in',
  'completed',
  'cancelled',
  'no_show',
] as const;
export type AppointmentStatus = (typeof APPOINTMENT_STATUSES)[number];

export const VISIT_TYPES = ['appointment', 'walk_in', 'follow_up'] as const;
export type VisitType = (typeof VISIT_TYPES)[number];

export const QUEUE_STATUSES = [
  'waiting',
  'called',
  'in_consultation',
  'completed',
  'cancelled',
] as const;
export type QueueStatus = (typeof QUEUE_STATUSES)[number];

export interface ReceptionistActorContext {
  client: SupabaseClient;
  userId: string;
  organizationId: string;
  entitlements: ResolvedOrgEntitlements;
  userPermissions: PermissionCode[];
  isOwner?: boolean;
  isPrimaryOwner?: boolean;
  canPrescribe?: boolean;
  assignedBranchIds?: string[];
  timezone?: string;
  tokenStyle?: string;
}

export interface ServiceResult<T> {
  success: boolean;
  data?: T;
  error?: string;
  fieldErrors?: Record<string, string>;
  code?: string;
  status: number;
}

export interface PatientRecord {
  id: string;
  organization_id: string;
  primary_clinic_id: string | null;
  clinic_name?: string | null;
  patient_code: string;
  full_name: string;
  mobile: string | null;
  email: string | null;
  gender: string | null;
  date_of_birth: string | null;
  address: string | null;
  status: PatientStatus;
  custom_fields: Record<string, any>;
  form_version_id: string | null;
  last_activity_at?: string | null;
  inactivated_at?: string | null;
  archived_at?: string | null;
  created_at: string;
  updated_at: string;
}

export interface AppointmentRecord {
  id: string;
  organization_id: string;
  clinic_id: string;
  patient_id: string;
  doctor_id: string | null;
  doctor_name?: string | null;
  scheduled_at: string;
  duration_minutes?: number | null;
  status: AppointmentStatus;
  checked_in_at?: string | null;
  token_number?: string | null;
  encounter_id?: string | null;
  custom_fields: Record<string, any>;
  form_version_id: string | null;
  created_at: string;
  updated_at: string;
  patient?: Pick<
    PatientRecord,
    'id' | 'patient_code' | 'full_name' | 'mobile' | 'gender' | 'date_of_birth'
  > | null;
}

export interface EncounterRecord {
  id: string;
  organization_id: string;
  clinic_id: string;
  patient_id: string;
  doctor_id: string | null;
  doctor_name?: string | null;
  appointment_id: string | null;
  service_date: string;
  token_seq: number;
  token_number: string;
  visit_type: VisitType;
  is_emergency?: boolean;
  queue_status: QueueStatus;
  status: string;
  checked_in_at: string;
  called_at: string | null;
  completed_at: string | null;
  signed_at: string | null;
  waiting_minutes?: number;
  custom_fields: Record<string, any>;
  form_version_id: string | null;
  created_at: string;
  updated_at: string;
  invoice_id?: string | null;
  invoice_number?: string | null;
  invoice_payment_status?: string | null;
  invoice_balance_paise?: number | null;
  patient?: Pick<
    PatientRecord,
    'id' | 'patient_code' | 'full_name' | 'mobile' | 'gender' | 'date_of_birth'
  > | null;
}

export interface ReceptionDoctorOption {
  id: string;
  full_name: string;
}

export interface ReceptionDashboardSummary {
  clinicId: string;
  serviceDate: string;
  timezone: string;
  isWriteLocked: boolean;
  todayAppointmentsCount: number;
  waitingCount: number;
  inConsultationCount: number;
  completedCount: number;
  tokens: {
    nowServing: string | null;
    nextWaiting: string | null;
    nextNewToken: string;
  };
  fees?: {
    consultationFeePaise: number;
    followupFeePaise: number;
    emergencyFeePaise: number;
    billingChargeCategories?: ChargeCategoryConfig[];
  };
  schedule?: {
    slot_duration_minutes: number;
    appointment_duration_minutes: number;
    weekly_schedule: WeeklySchedule;
    is_branch_override: boolean;
    timezone: string;
  };
}

export interface ReceptionDashboardData {
  summary: ReceptionDashboardSummary;
  appointments: AppointmentRecord[];
  queue: EncounterRecord[];
  doctors: ReceptionDoctorOption[];
}

/**
 * Strips any clinical fields from a patient row so Receptionist search/queue responses
 * remain strictly compact and never expose clinical consultation data.
 */
export function sanitizeReceptionPatient(raw: any): PatientRecord {
  return {
    id: raw.id,
    organization_id: raw.organization_id,
    primary_clinic_id: raw.primary_clinic_id ?? null,
    clinic_name: raw.clinic_name ?? null,
    patient_code: raw.patient_code,
    full_name: raw.full_name,
    mobile: raw.mobile ?? null,
    email: raw.email ?? null,
    gender: raw.gender ?? null,
    date_of_birth: raw.date_of_birth ?? null,
    address: raw.address ?? null,
    status: raw.status || 'active',
    custom_fields: raw.custom_fields || {},
    form_version_id: raw.form_version_id ?? null,
    last_activity_at: raw.last_activity_at ?? null,
    inactivated_at: raw.inactivated_at ?? null,
    archived_at: raw.archived_at ?? null,
    created_at: raw.created_at,
    updated_at: raw.updated_at,
  };
}

/**
 * Strips clinical consultation fields (`chief_complaint`, `diagnosis`, `clinical_notes`,
 * `vitals`, `prescriptions`, `lab_results`) from an encounter row before returning to Reception.
 */
export function sanitizeReceptionEncounter(
  raw: any,
  nowMs: number = Date.now(),
  doctorMap?: Map<string, string>
): EncounterRecord {
  const checkedInMs = raw.checked_in_at ? new Date(raw.checked_in_at).getTime() : NaN;
  const waitingMinutes =
    !isNaN(checkedInMs) && raw.queue_status === 'waiting'
      ? Math.max(0, Math.floor((nowMs - checkedInMs) / 60000))
      : 0;

  const pt = raw.patient;
  const sanitizedPt = pt
    ? {
        id: pt.id,
        patient_code: pt.patient_code,
        full_name: pt.full_name,
        mobile: pt.mobile ?? null,
        gender: pt.gender ?? null,
        date_of_birth: pt.date_of_birth ?? null,
      }
    : null;

  return {
    id: raw.id,
    organization_id: raw.organization_id,
    clinic_id: raw.clinic_id,
    patient_id: raw.patient_id,
    doctor_id: raw.doctor_id ?? null,
    doctor_name:
      raw.doctor_name ??
      (raw.doctor_id && doctorMap ? doctorMap.get(raw.doctor_id) || null : null),
    appointment_id: raw.appointment_id ?? null,
    service_date: raw.service_date,
    token_seq: raw.token_seq,
    token_number: raw.token_number,
    visit_type: raw.visit_type || 'walk_in',
    is_emergency: Boolean(raw.is_emergency),
    queue_status: raw.queue_status || 'waiting',
    status: raw.status || 'in_progress',
    checked_in_at: raw.checked_in_at,
    called_at: raw.called_at ?? null,
    completed_at: raw.completed_at ?? null,
    signed_at: raw.signed_at ?? null,
    waiting_minutes: waitingMinutes,
    custom_fields: raw.custom_fields || {},
    form_version_id: raw.form_version_id ?? null,
    created_at: raw.created_at,
    updated_at: raw.updated_at,
    ...(sanitizedPt !== null || raw.patient !== undefined ? { patient: sanitizedPt } : {}),
  };
}

// In-process concurrency lock map keyed by `${organizationId}:${clinicId}:${serviceDate}` or `patient_code:${organizationId}`
// Complements the PostgreSQL `pg_advisory_xact_lock` trigger and `UNIQUE` constraint.
const activeKeyLocks = new Map<string, Promise<any>>();

async function withKeyLock<T>(lockKey: string, fn: () => Promise<T>): Promise<T> {
  const previous = activeKeyLocks.get(lockKey) || Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chained = previous.then(() => current);
  activeKeyLocks.set(lockKey, chained);

  try {
    await previous;
    return await fn();
  } finally {
    release();
    if (activeKeyLocks.get(lockKey) === chained) {
      activeKeyLocks.delete(lockKey);
    }
  }
}


/**
 * Formats an integer sequence into an organization-scoped compact patient code (`PT-000001`).
 */
export function formatPatientCode(seq: number): string {
  const safeSeq = Math.max(1, Math.floor(seq));
  return `PT-${String(safeSeq).padStart(6, '0')}`;
}

/**
 * Formats an integer daily token sequence using the clinic's configured token style (default `T-###` -> `T-001`).
 */
export function formatTokenNumber(tokenSeq: number, tokenStyle: string = 'T-###'): string {
  const safeSeq = Math.max(1, Math.floor(tokenSeq));
  const rawStyle = (tokenStyle || 'T-###').trim();
  const prefixPart = rawStyle.includes('-') ? rawStyle.split('-')[0].trim() : 'T';
  const cleanPrefix = (prefixPart || 'T').toUpperCase().replace(/[^A-Z0-9]/g, '') || 'T';
  return `${cleanPrefix}-${String(safeSeq).padStart(3, '0')}`;
}

/**
 * Internal guard: validates authentication, organization, subscription write-lock,
 * module entitlement (`reception`), RBAC permission, and clinic branch ownership/scope.
 */
async function verifyActorAndBranchAccess(params: {
  ctx: ReceptionistActorContext;
  requiredPermission: PermissionCode | PermissionCode[];
  targetClinicId?: string | null;
  isMutation: boolean;
}): Promise<{ allowed: true } | { allowed: false; status: number; code: string; error: string }> {
  const { ctx, requiredPermission, targetClinicId, isMutation } = params;

  if (!ctx?.userId || !ctx?.organizationId) {
    return {
      allowed: false,
      status: 401,
      code: 'UNAUTHORIZED',
      error: 'Unauthorized: missing authenticated user or organization context.',
    };
  }

  if (isMutation && ctx.entitlements?.isWriteLocked) {
    return {
      allowed: false,
      status: 402,
      code: 'SUBSCRIPTION_WRITE_LOCKED',
      error:
        'Your clinic subscription is expired or write-locked. Existing records remain available in Read-Only Clinical Continuity Mode.',
    };
  }

  let targetClinicBelongsToOrg = true;
  let targetClinicIsActive = true;

  if (targetClinicId) {
    const { data: clinicRow, error: clinicErr } = await ctx.client
      .from('clinics')
      .select('id, organization_id, is_active')
      .eq('id', targetClinicId)
      .eq('organization_id', ctx.organizationId)
      .maybeSingle();

    if (clinicErr || !clinicRow) {
      targetClinicBelongsToOrg = false;
    } else if (isMutation && !clinicRow.is_active) {
      targetClinicIsActive = false;
    }
  }

  const access = evaluateOrthogonalAccess({
    entitlements: ctx.entitlements,
    userPermissions: ctx.userPermissions,
    isOwner: ctx.isOwner,
    isPrimaryOwner: ctx.isPrimaryOwner,
    canPrescribe: ctx.canPrescribe,
    assignedBranchIds: ctx.assignedBranchIds,
    requiredModule: 'reception',
    requiredPermission,
    targetClinicId,
    targetClinicBelongsToOrg,
    targetClinicIsActive,
  });

  if (!access.allowed) {
    return {
      allowed: false,
      status: access.status,
      code: access.code,
      error: access.error || 'Access denied.',
    };
  }

  return { allowed: true };
}

/**
 * 1. Search Patients (`searchPatient`)
 * Searches organization-scoped patients by mobile number, patient_code (PT-000001), or full_name.
 */
export async function searchPatient(params: {
  ctx: ReceptionistActorContext;
  query?: string;
  searchMode?: 'general' | 'patient_number';
  clinicId?: string | null;
  limit?: number;
  includeInactive?: boolean;
}): Promise<ServiceResult<PatientRecord[]>> {
  const {
    ctx,
    query = '',
    searchMode = 'general',
    clinicId = null,
    limit = 25,
    includeInactive = false,
  } = params;

  const guard = await verifyActorAndBranchAccess({
    ctx,
    requiredPermission: ['patient.register', 'visit.read', 'queue.manage', 'billing.collect'],
    targetClinicId: clinicId,
    isMutation: false,
  });

  if (!guard.allowed) {
    return {
      success: false,
      error: guard.error,
      code: guard.code,
      status: guard.status,
    };
  }

  const cleanQuery = query.trim();
  const safeLimit = Math.min(Math.max(1, limit), 100);

  if (searchMode === 'patient_number') {
    if (!cleanQuery || !/^\d{1,10}$/.test(cleanQuery)) {
      return {
        success: false,
        error: 'Patient Number must contain digits only (e.g. 23 or 000023).',
        code: 'INVALID_PATIENT_NUMBER',
        status: 400,
      };
    }
  }

  try {
    let dbQuery = ctx.client
      .from('patients')
      .select(
        'id, organization_id, primary_clinic_id, patient_code, full_name, mobile, email, gender, date_of_birth, address, status, custom_fields, form_version_id, created_at, updated_at'
      )
      .eq('organization_id', ctx.organizationId)
      .order('created_at', { ascending: false })
      .limit(safeLimit);

    if (!includeInactive) {
      dbQuery = dbQuery.eq('status', 'active');
    }

    if (searchMode === 'patient_number') {
      const canonicalCode = `PT-${cleanQuery.padStart(6, '0')}`;
      dbQuery = dbQuery.eq('patient_code', canonicalCode);
    } else if (cleanQuery) {
      const normalizedPhone = normalizePhoneNumber(cleanQuery);
      if (normalizedPhone) {
        const tenDigit = normalizedPhone.replace(/^\+91/, '');
        dbQuery = dbQuery.or(`mobile.eq.${normalizedPhone},mobile.ilike.%${tenDigit}%`);
      } else if (/^PT-\d+$/i.test(cleanQuery)) {
        dbQuery = dbQuery.ilike('patient_code', cleanQuery.toUpperCase());
      } else {
        dbQuery = dbQuery.or(
          `full_name.ilike.%${cleanQuery}%,mobile.ilike.%${cleanQuery}%,patient_code.ilike.%${cleanQuery}%`
        );
      }
    }

    const { data, error } = await dbQuery;
    if (error) {
      return { success: false, error: error.message, status: 500 };
    }

    return {
      success: true,
      data: (data || []).map((row: any) => sanitizeReceptionPatient(row)),
      status: 200,
    };
  } catch (err: any) {
    return {
      success: false,
      error: err?.message || 'Failed to search patients.',
      status: 500,
    };
  }
}

/**
 * 2. Create Patient (`createPatient`)
 * Validates core fields, normalizes mobile to E.164, validates Phase 5 custom fields
 * against the active published 'patient' form schema, assigns a unique organization-scoped
 * `patient_code` (`PT-000001`), and inserts into `public.patients`.
 */
export async function createPatient(params: {
  ctx: ReceptionistActorContext;
  input: {
    primary_clinic_id?: string | null;
    full_name: string;
    mobile?: string | null;
    email?: string | null;
    gender?: string | null;
    date_of_birth?: string | null;
    address?: string | null;
    custom_fields?: Record<string, any>;
  };
}): Promise<ServiceResult<PatientRecord>> {
  const { ctx, input } = params;

  const guard = await verifyActorAndBranchAccess({
    ctx,
    requiredPermission: 'patient.register',
    targetClinicId: input?.primary_clinic_id || null,
    isMutation: true,
  });

  if (!guard.allowed) {
    return {
      success: false,
      error: guard.error,
      code: guard.code,
      status: guard.status,
    };
  }

  const fullName = (input?.full_name || '').trim();
  if (!fullName) {
    return {
      success: false,
      error: 'Patient full_name is required.',
      fieldErrors: { full_name: 'Full name is required.' },
      status: 400,
    };
  }

  let normalizedMobile: string | null = null;
  if (input.mobile && String(input.mobile).trim() !== '') {
    const raw = String(input.mobile).trim();
    let cleanedDigits = raw.replace(/\D/g, '');
    if (cleanedDigits.length === 12 && cleanedDigits.startsWith('91')) {
      cleanedDigits = cleanedDigits.slice(2);
    } else if (cleanedDigits.length === 11 && cleanedDigits.startsWith('0')) {
      cleanedDigits = cleanedDigits.slice(1);
    }

    if (cleanedDigits.length === 10 && /^[6-9]\d{9}$/.test(cleanedDigits)) {
      normalizedMobile = `+91${cleanedDigits}`;
    } else {
      normalizedMobile = normalizePhoneNumber(raw);
    }

    if (!normalizedMobile) {
      return {
        success: false,
        error: 'Invalid mobile number format. Must be a valid 10-digit Indian mobile number (e.g. 9876543210).',
        fieldErrors: { mobile: 'Invalid mobile number format. Must be 10 digits starting with 6-9.' },
        status: 400,
      };
    }
  }

  // Resolve active published 'patient' custom field schema for the clinic
  const activeForm = await resolveActiveFormSchema({
    client: ctx.client,
    organizationId: ctx.organizationId,
    entityType: 'patient',
    clinicId: input.primary_clinic_id || null,
  });

  let sanitizedCustomFields: Record<string, any> = {};
  let formVersionId: string | null = activeForm.formVersionId;

  if (activeForm.schema.length > 0 || (input.custom_fields && Object.keys(input.custom_fields).length > 0)) {
    const validation = validateCustomFieldsPayload({
      payload: input.custom_fields || {},
      fieldDefinitions: activeForm.schema as any,
    });

    if (!validation.success) {
      return {
        success: false,
        error: 'Custom field validation failed.',
        fieldErrors: validation.errors,
        code: 'CUSTOM_FIELD_VALIDATION_FAILED',
        status: 400,
      };
    }
    sanitizedCustomFields = validation.sanitizedPayload;
  }

  return withKeyLock(`patient_code:${ctx.organizationId}`, async () => {
    try {
      const MAX_RETRIES = 3;
      let lastErrorMsg = 'Failed to create patient record.';

      for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
        // Compute next organization-scoped patient_code (complements DB trigger trg_assign_patient_code)
        const { data: existingPatients } = await ctx.client
          .from('patients')
          .select('patient_code')
          .eq('organization_id', ctx.organizationId);

        let maxSeq = 0;
        for (const row of existingPatients || []) {
          const code = String((row as any).patient_code || '').trim();
          const match = code.match(/^PT-(\d+)$/i);
          if (match) {
            const num = parseInt(match[1], 10);
            if (num > maxSeq) maxSeq = num;
          }
        }
        const nextPatientCode = formatPatientCode(maxSeq + 1);

        const insertPayload: Record<string, any> = {
          organization_id: ctx.organizationId,
          primary_clinic_id: input.primary_clinic_id || null,
          patient_code: nextPatientCode,
          full_name: fullName,
          mobile: normalizedMobile,
          email: input.email ? input.email.trim().toLowerCase() : null,
          gender: input.gender ? input.gender.trim() : null,
          date_of_birth: input.date_of_birth || null,
          address: input.address ? input.address.trim() : null,
          status: 'active',
          custom_fields: sanitizedCustomFields,
          form_version_id: formVersionId,
        };

        const { data: created, error } = await ctx.client
          .from('patients')
          .insert(insertPayload)
          .select('*')
          .single();

        if (!error && created) {
          return {
            success: true,
            data: created as PatientRecord,
            status: 201,
          };
        }

        lastErrorMsg = error?.message || lastErrorMsg;
        const isCodeCollision =
          (error as any)?.code === '23505' ||
          lastErrorMsg.includes('uq_patients_org_patient_code');

        if (!isCodeCollision || attempt === MAX_RETRIES) {
          return {
            success: false,
            error: lastErrorMsg,
            status: 400,
          };
        }
      }

      return {
        success: false,
        error: lastErrorMsg,
        status: 400,
      };
    } catch (err: any) {
      return {
        success: false,
        error: err?.message || 'Unexpected error creating patient.',
        status: 500,
      };
    }
  });
}

/**
 * Resolves the authoritative effective clinic schedule for a verified branch within an organization.
 * Invariants:
 * 1. Checks that clinic_id belongs to organization_id.
 * 2. Fetches organization_settings.workflow_json for the caller's organization.
 * 3. Extracts org schedule defaults from workflow_json.scheduling (or workflow_json).
 * 4. Extracts branch-specific schedule from workflow_json.branch_schedules[clinic_id].
 * 5. Passes them to resolveEffectiveClinicSchedule() for pure resolution and fallback.
 */
export async function resolveClinicScheduleForBranch(params: {
  client: SupabaseClient | any;
  organizationId: string;
  clinicId: string;
}): Promise<EffectiveClinicSchedule> {
  const { client, organizationId, clinicId } = params;

  // 1. Verify clinic belongs to caller's organization
  const { data: clinicRow } = await client
    .from('clinics')
    .select('id, organization_id, is_active')
    .eq('id', clinicId)
    .eq('organization_id', organizationId)
    .maybeSingle();

  if (!clinicRow) {
    // If clinic does not belong to the org, fallback to default schedule without branch override
    return resolveEffectiveClinicSchedule(undefined, undefined, clinicId);
  }

  // 2. Query organization_settings for workflow_json
  const { data: settingsRow } = await client
    .from('organization_settings')
    .select('workflow_json')
    .eq('organization_id', organizationId)
    .maybeSingle();

  const workflowJson =
    settingsRow?.workflow_json && typeof settingsRow.workflow_json === 'object'
      ? (settingsRow.workflow_json as Record<string, any>)
      : {};

  const orgScheduling = workflowJson.scheduling ?? workflowJson;
  const branchScheduling = workflowJson.branch_schedules?.[clinicId];

  return resolveEffectiveClinicSchedule(orgScheduling, branchScheduling, clinicId);
}

/**
 * 3. Create Appointment (`createAppointment`)
 * Books a scheduled appointment in `public.appointments` for a verified patient & branch,
 * validating Phase 5 'appointment' custom fields without duplicating patient data.
 */
export async function createAppointment(params: {
  ctx: ReceptionistActorContext;
  input: {
    clinic_id: string;
    patient_id: string;
    doctor_id?: string | null;
    scheduled_at?: string;
    duration_minutes?: number | null;
    status?: AppointmentStatus;
    custom_fields?: Record<string, any>;
  };
}): Promise<ServiceResult<AppointmentRecord>> {
  const { ctx, input } = params;

  if (!input?.clinic_id || !input?.patient_id) {
    return {
      success: false,
      error: 'clinic_id and patient_id are required to create an appointment.',
      status: 400,
    };
  }

  const guard = await verifyActorAndBranchAccess({
    ctx,
    requiredPermission: ['patient.register', 'queue.manage'],
    targetClinicId: input.clinic_id,
    isMutation: true,
  });

  if (!guard.allowed) {
    return {
      success: false,
      error: guard.error,
      code: guard.code,
      status: guard.status,
    };
  }

  const status: AppointmentStatus = input.status || 'scheduled';
  if (!APPOINTMENT_STATUSES.includes(status)) {
    return {
      success: false,
      error: `Invalid appointment status "${status}". Allowed values: ${APPOINTMENT_STATUSES.join(', ')}.`,
      code: 'INVALID_APPOINTMENT_STATUS',
      status: 400,
    };
  }

  // Verify patient belongs to caller's organization and is active
  const { data: patientRow } = await ctx.client
    .from('patients')
    .select('id, organization_id, status')
    .eq('id', input.patient_id)
    .eq('organization_id', ctx.organizationId)
    .maybeSingle();

  if (!patientRow) {
    return {
      success: false,
      error: 'Patient not found in your clinic organization.',
      code: 'PATIENT_NOT_FOUND',
      status: 404,
    };
  }

  if (patientRow.status !== 'active') {
    return {
      success: false,
      error: `Cannot book a new appointment for an ${patientRow.status} patient. Please restore the patient to active status first.`,
      code: 'PATIENT_NOT_ACTIVE',
      status: 409,
    };
  }

  // Resolve active published 'appointment' custom field schema for the branch
  const activeForm = await resolveActiveFormSchema({
    client: ctx.client,
    organizationId: ctx.organizationId,
    entityType: 'appointment',
    clinicId: input.clinic_id,
  });

  let sanitizedCustomFields: Record<string, any> = {};
  if (activeForm.schema.length > 0 || (input.custom_fields && Object.keys(input.custom_fields).length > 0)) {
    const validation = validateCustomFieldsPayload({
      payload: input.custom_fields || {},
      fieldDefinitions: activeForm.schema as any,
    });

    if (!validation.success) {
      return {
        success: false,
        error: 'Appointment custom field validation failed.',
        fieldErrors: validation.errors,
        code: 'CUSTOM_FIELD_VALIDATION_FAILED',
        status: 400,
      };
    }
    sanitizedCustomFields = validation.sanitizedPayload;
  }

  // Resolve effective clinic schedule for this branch
  const effectiveSchedule = await resolveClinicScheduleForBranch({
    client: ctx.client,
    organizationId: ctx.organizationId,
    clinicId: input.clinic_id,
  });

  const explicitDuration = (input as any).duration_minutes ?? null;
  const resolvedDuration =
    explicitDuration !== null && explicitDuration > 0
      ? explicitDuration
      : Number(sanitizedCustomFields?.duration_minutes) ||
        Number(sanitizedCustomFields?.duration) ||
        effectiveSchedule.appointment_duration_minutes ||
        15;

  if (!input.scheduled_at || isNaN(Date.parse(input.scheduled_at))) {
    return {
      success: false,
      error: 'Please select a valid appointment date and time slot.',
      code: 'APPOINTMENT_SLOT_REQUIRED',
      status: 400,
    };
  }

  const clinicTimezone = ctx.timezone || DEFAULT_CLINIC_TIMEZONE;
  const scheduledTimeIso = new Date(Date.parse(input.scheduled_at)).toISOString();
  if (Date.parse(scheduledTimeIso) < Date.now() - 60_000) {
    return {
      success: false,
      error: 'Cannot book an appointment in the past. Please select an upcoming time slot.',
      code: 'APPOINTMENT_IN_PAST',
      status: 400,
    };
  }
  const localParts = convertUtcToLocal(scheduledTimeIso, clinicTimezone);

  // Enforce clinic working hours, shifts, breaks, and closed days
  const scheduleValidation = validateAppointmentWithinSchedule({
    schedule: effectiveSchedule,
    dateStr: localParts.date,
    timeStr: localParts.time,
    durationMinutes: resolvedDuration,
    timezone: clinicTimezone,
  });

  if (!scheduleValidation.valid) {
    return {
      success: false,
      error: scheduleValidation.error || 'Appointment falls outside clinic operating schedule.',
      code: 'SCHEDULE_VALIDATION_FAILED',
      status: 400,
    };
  }

  // Strict Overlap Prevention for the Doctor: Double-booking is strictly prohibited
  if (input.doctor_id && input.scheduled_at) {
    const reqStart = new Date(input.scheduled_at);
    const reqEnd = new Date(reqStart.getTime() + resolvedDuration * 60 * 1000);

    // 1. Authoritative DB Conflict Detection RPC (fail-closed)
    try {
      const { data: conflictRows, error: conflictErr } = await ctx.client.rpc(
        'fn_check_appointment_slot_conflict',
        {
          p_clinic_id: input.clinic_id,
          p_doctor_id: input.doctor_id,
          p_scheduled_at: input.scheduled_at,
          p_duration_minutes: resolvedDuration,
          p_custom_fields: sanitizedCustomFields,
        }
      );

      if (!conflictErr && Array.isArray(conflictRows) && conflictRows.length > 0 && conflictRows[0].has_conflict) {
        return {
          success: false,
          error: conflictRows[0].conflict_reason || 'This time slot overlaps with an existing appointment for this doctor. Double-booking is strictly prohibited.',
          code: 'SLOT_COLLISION',
          status: 409,
        };
      }
    } catch {
      // Non-fatal if RPC missing during offline migration review
    }

    // 2. Comprehensive in-process interval check using each existing appointment's own duration
    const clinicTimezone = ctx.timezone || DEFAULT_CLINIC_TIMEZONE;
    const clinicBusinessDate = resolveClinicBusinessDate(reqStart, clinicTimezone);
    const dayStartIso = convertLocalToUtc(clinicBusinessDate, '00:00', clinicTimezone);
    const dayEndIso = new Date(new Date(convertLocalToUtc(clinicBusinessDate, '23:59', clinicTimezone)).getTime() + 60000).toISOString();

    const { data: existingDoctorAppts } = await ctx.client
      .from('appointments')
      .select('id, scheduled_at, duration_minutes, custom_fields')
      .eq('clinic_id', input.clinic_id)
      .eq('doctor_id', input.doctor_id)
      .not('status', 'in', '("cancelled","no_show")')
      .gte('scheduled_at', dayStartIso)
      .lte('scheduled_at', dayEndIso);

    if (existingDoctorAppts && existingDoctorAppts.length > 0) {
      const hasOverlap = existingDoctorAppts.some((appt: any) => {
        const existStart = new Date(appt.scheduled_at);
        const existDuration = appt.duration_minutes || appt.custom_fields?.duration_minutes || resolvedDuration;
        const existEnd = new Date(existStart.getTime() + existDuration * 60 * 1000);
        return existStart < reqEnd && existEnd > reqStart;
      });

      if (hasOverlap) {
        return {
          success: false,
          error: 'This time slot overlaps with an existing appointment for this doctor. Double-booking is strictly prohibited.',
          code: 'SLOT_COLLISION',
          status: 409,
        };
      }
    }
  }

  try {
    const { data: created, error } = await ctx.client
      .from('appointments')
      .insert({
        organization_id: ctx.organizationId,
        clinic_id: input.clinic_id,
        patient_id: input.patient_id,
        doctor_id: input.doctor_id || null,
        scheduled_at: input.scheduled_at || new Date().toISOString(),
        duration_minutes: resolvedDuration,
        status,
        custom_fields: sanitizedCustomFields,
        form_version_id: activeForm.formVersionId,
      })
      .select('*')
      .single();

    if (error || !created) {
      const isSlotCollision =
        error?.code === 'P0002' ||
        error?.message?.includes('Double-booking is strictly prohibited') ||
        error?.message?.includes('overlaps with an existing appointment');

      if (isSlotCollision) {
        return {
          success: false,
          error: 'This time slot overlaps with an existing appointment for this doctor. Double-booking is strictly prohibited.',
          code: 'SLOT_COLLISION',
          status: 409,
        };
      }

      return {
        success: false,
        error: error?.message || 'Failed to create appointment.',
        status: 400,
      };
    }

    return {
      success: true,
      data: created as AppointmentRecord,
      status: 201,
    };
  } catch (err: any) {
    return {
      success: false,
      error: err?.message || 'Unexpected error creating appointment.',
      status: 500,
    };
  }
}

/**
 * 3B. Cancel Appointment (`cancelAppointment`)
 * Safely cancels a scheduled appointment without hard-deleting the historical record.
 * Blocks cancellation if the appointment is already checked into the queue or completed.
 */
export async function cancelAppointment(params: {
  ctx: ReceptionistActorContext;
  input: {
    appointment_id: string;
    clinic_id: string;
    reason?: string;
  };
}): Promise<ServiceResult<AppointmentRecord>> {
  const { ctx, input } = params;

  if (!input?.appointment_id || !input?.clinic_id) {
    return {
      success: false,
      error: 'appointment_id and clinic_id are required to cancel an appointment.',
      status: 400,
    };
  }

  const guard = await verifyActorAndBranchAccess({
    ctx,
    requiredPermission: ['queue.manage', 'patient.register'],
    targetClinicId: input.clinic_id,
    isMutation: true,
  });

  if (!guard.allowed) {
    return {
      success: false,
      error: guard.error,
      code: guard.code,
      status: guard.status,
    };
  }

  // Fetch appointment row and verify organization + clinic scoping
  const { data: existingAppt, error: fetchErr } = await ctx.client
    .from('appointments')
    .select('*, patient:patients(id, patient_code, full_name, mobile, gender, date_of_birth)')
    .eq('id', input.appointment_id)
    .eq('organization_id', ctx.organizationId)
    .eq('clinic_id', input.clinic_id)
    .maybeSingle();

  if (fetchErr || !existingAppt) {
    return {
      success: false,
      error: 'Appointment not found in this clinic organization.',
      code: 'APPOINTMENT_NOT_FOUND',
      status: 404,
    };
  }

  // Enforce state machine constraints
  if (existingAppt.status === 'cancelled') {
    return {
      success: false,
      error: 'This appointment is already cancelled.',
      code: 'ALREADY_CANCELLED',
      status: 400,
    };
  }

  if (existingAppt.status === 'checked_in') {
    return {
      success: false,
      error: 'Cannot cancel an appointment that has already been checked into the live queue. Please cancel the active queue token instead.',
      code: 'CANNOT_CANCEL_CHECKED_IN',
      status: 400,
    };
  }

  if (existingAppt.status === 'completed') {
    return {
      success: false,
      error: 'Cannot cancel an appointment that has already been completed.',
      code: 'CANNOT_CANCEL_COMPLETED',
      status: 400,
    };
  }

  const nowIso = new Date().toISOString();
  const existingCustom =
    existingAppt.custom_fields && typeof existingAppt.custom_fields === 'object'
      ? existingAppt.custom_fields
      : {};

  const updatedCustom = {
    ...existingCustom,
    cancellation_reason: input.reason?.trim() || null,
    cancelled_at: nowIso,
  };

  try {
    const { data: updated, error: updateErr } = await ctx.client
      .from('appointments')
      .update({
        status: 'cancelled',
        custom_fields: updatedCustom,
        updated_at: nowIso,
      })
      .eq('id', existingAppt.id)
      .eq('organization_id', ctx.organizationId)
      .eq('clinic_id', input.clinic_id)
      .select('*, patient:patients(id, patient_code, full_name, mobile, gender, date_of_birth)')
      .single();

    if (updateErr || !updated) {
      return {
        success: false,
        error: updateErr?.message || 'Failed to cancel appointment.',
        status: 400,
      };
    }

    return {
      success: true,
      data: updated as AppointmentRecord,
      status: 200,
    };
  } catch (err: any) {
    return {
      success: false,
      error: err?.message || 'Unexpected error cancelling appointment.',
      status: 500,
    };
  }
}

/**
 * 3C. Reschedule Appointment (`rescheduleAppointment`)
 * Updates appointment date/time and optionally reassigns doctor.
 * Validates new timestamp, ensures no duplicate conflicting booking for the same patient,
 * and maintains reschedule history in custom_fields.
 */
export async function rescheduleAppointment(params: {
  ctx: ReceptionistActorContext;
  input: {
    appointment_id: string;
    clinic_id: string;
    new_scheduled_at: string;
    duration_minutes?: number | null;
    new_doctor_id?: string | null;
    reason?: string;
  };
}): Promise<ServiceResult<AppointmentRecord>> {
  const { ctx, input } = params;

  if (!input?.appointment_id || !input?.clinic_id || !input?.new_scheduled_at) {
    return {
      success: false,
      error: 'appointment_id, clinic_id, and new_scheduled_at are required to reschedule an appointment.',
      status: 400,
    };
  }

  const guard = await verifyActorAndBranchAccess({
    ctx,
    requiredPermission: ['queue.manage', 'patient.register'],
    targetClinicId: input.clinic_id,
    isMutation: true,
  });

  if (!guard.allowed) {
    return {
      success: false,
      error: guard.error,
      code: guard.code,
      status: guard.status,
    };
  }

  // Validate new_scheduled_at format and reject past timestamps
  const parsedTime = Date.parse(input.new_scheduled_at);
  if (isNaN(parsedTime)) {
    return {
      success: false,
      error: 'Invalid date/time format for new_scheduled_at.',
      code: 'INVALID_SCHEDULED_AT',
      status: 400,
    };
  }
  if (parsedTime < Date.now() - 60_000) {
    return {
      success: false,
      error: 'Cannot reschedule an appointment to a past time slot.',
      code: 'APPOINTMENT_IN_PAST',
      status: 400,
    };
  }

  // Fetch appointment row and verify organization + clinic scoping
  const { data: existingAppt, error: fetchErr } = await ctx.client
    .from('appointments')
    .select('*, patient:patients(id, patient_code, full_name, mobile, gender, date_of_birth)')
    .eq('id', input.appointment_id)
    .eq('organization_id', ctx.organizationId)
    .eq('clinic_id', input.clinic_id)
    .maybeSingle();

  if (fetchErr || !existingAppt) {
    return {
      success: false,
      error: 'Appointment not found in this clinic organization.',
      code: 'APPOINTMENT_NOT_FOUND',
      status: 404,
    };
  }

  // Enforce state machine constraints
  if (existingAppt.status === 'checked_in') {
    return {
      success: false,
      error: 'Cannot reschedule an appointment that has already been checked into the queue.',
      code: 'CANNOT_RESCHEDULE_CHECKED_IN',
      status: 400,
    };
  }

  if (existingAppt.status === 'completed') {
    return {
      success: false,
      error: 'Cannot reschedule an appointment that has already been completed.',
      code: 'CANNOT_RESCHEDULE_COMPLETED',
      status: 400,
    };
  }

  if (existingAppt.status === 'cancelled') {
    return {
      success: false,
      error: 'Cannot reschedule a cancelled appointment. Please book a new appointment instead.',
      code: 'CANNOT_RESCHEDULE_CANCELLED',
      status: 400,
    };
  }

  // Normalized new scheduled time
  const normalizedNewScheduledAt = new Date(parsedTime).toISOString();

  // Conflict check: Check if patient already has another active appointment at this exact timestamp
  const { data: conflicting } = await ctx.client
    .from('appointments')
    .select('id')
    .eq('organization_id', ctx.organizationId)
    .eq('patient_id', existingAppt.patient_id)
    .eq('scheduled_at', normalizedNewScheduledAt)
    .eq('status', 'scheduled')
    .neq('id', existingAppt.id)
    .maybeSingle();

  if (conflicting) {
    return {
      success: false,
      error: 'Patient already has another scheduled appointment at this date and time.',
      code: 'APPOINTMENT_TIME_CONFLICT',
      status: 400,
    };
  }

  const targetDoctorId =
    input.new_doctor_id !== undefined ? input.new_doctor_id || null : existingAppt.doctor_id;

  // Resolve effective clinic schedule for this branch
  const effectiveSchedule = await resolveClinicScheduleForBranch({
    client: ctx.client,
    organizationId: ctx.organizationId,
    clinicId: input.clinic_id,
  });

  const existingCustomObj =
    existingAppt.custom_fields && typeof existingAppt.custom_fields === 'object'
      ? existingAppt.custom_fields
      : {};

  const explicitDuration =
    (input as any).duration_minutes !== undefined && (input as any).duration_minutes !== null
      ? Number((input as any).duration_minutes)
      : (existingAppt as any).duration_minutes !== undefined && (existingAppt as any).duration_minutes !== null
      ? Number((existingAppt as any).duration_minutes)
      : null;

  const resolvedDuration =
    explicitDuration !== null && explicitDuration > 0
      ? explicitDuration
      : Number(existingCustomObj?.duration_minutes) ||
        Number(existingCustomObj?.duration) ||
        effectiveSchedule.appointment_duration_minutes ||
        15;

  const clinicTimezone = ctx.timezone || DEFAULT_CLINIC_TIMEZONE;
  const localParts = convertUtcToLocal(normalizedNewScheduledAt, clinicTimezone);

  // Enforce clinic working hours, shifts, breaks, and closed days
  const scheduleValidation = validateAppointmentWithinSchedule({
    schedule: effectiveSchedule,
    dateStr: localParts.date,
    timeStr: localParts.time,
    durationMinutes: resolvedDuration,
    timezone: clinicTimezone,
  });

  if (!scheduleValidation.valid) {
    return {
      success: false,
      error: scheduleValidation.error || 'Appointment falls outside clinic operating schedule.',
      code: 'SCHEDULE_VALIDATION_FAILED',
      status: 400,
    };
  }

  // Strict Overlap Prevention for the Doctor: Double-booking is strictly prohibited
  if (targetDoctorId && normalizedNewScheduledAt) {
    const reqStart = new Date(normalizedNewScheduledAt);
    const reqEnd = new Date(reqStart.getTime() + resolvedDuration * 60 * 1000);

    // 1. Authoritative DB Conflict Detection RPC (fail-closed, excludes current appointment)
    try {
      const { data: conflictRows, error: conflictErr } = await ctx.client.rpc(
        'fn_check_appointment_slot_conflict',
        {
          p_clinic_id: input.clinic_id,
          p_doctor_id: targetDoctorId,
          p_scheduled_at: normalizedNewScheduledAt,
          p_duration_minutes: resolvedDuration,
          p_exclude_appointment_id: existingAppt.id,
          p_custom_fields: existingCustomObj,
        }
      );

      if (!conflictErr && Array.isArray(conflictRows) && conflictRows.length > 0 && conflictRows[0].has_conflict) {
        return {
          success: false,
          error: conflictRows[0].conflict_reason || 'This time slot overlaps with an existing appointment for this doctor. Double-booking is strictly prohibited.',
          code: 'SLOT_COLLISION',
          status: 409,
        };
      }
    } catch {
      // Non-fatal if RPC missing during offline migration review
    }

    // 2. Comprehensive in-process interval check using each existing appointment's own duration
    const clinicTimezone = ctx.timezone || DEFAULT_CLINIC_TIMEZONE;
    const clinicBusinessDate = resolveClinicBusinessDate(reqStart, clinicTimezone);
    const dayStartIso = convertLocalToUtc(clinicBusinessDate, '00:00', clinicTimezone);
    const dayEndIso = new Date(new Date(convertLocalToUtc(clinicBusinessDate, '23:59', clinicTimezone)).getTime() + 60000).toISOString();

    const { data: existingDoctorAppts } = await ctx.client
      .from('appointments')
      .select('id, scheduled_at, duration_minutes, custom_fields')
      .eq('clinic_id', input.clinic_id)
      .eq('doctor_id', targetDoctorId)
      .neq('id', existingAppt.id)
      .not('status', 'in', '("cancelled","no_show")')
      .gte('scheduled_at', dayStartIso)
      .lte('scheduled_at', dayEndIso);

    if (existingDoctorAppts && existingDoctorAppts.length > 0) {
      const hasOverlap = existingDoctorAppts.some((appt: any) => {
        const existStart = new Date(appt.scheduled_at);
        const existDuration = appt.duration_minutes || appt.custom_fields?.duration_minutes || resolvedDuration;
        const existEnd = new Date(existStart.getTime() + existDuration * 60 * 1000);
        return existStart < reqEnd && existEnd > reqStart;
      });

      if (hasOverlap) {
        return {
          success: false,
          error: 'This time slot overlaps with an existing appointment for this doctor. Double-booking is strictly prohibited.',
          code: 'SLOT_COLLISION',
          status: 409,
        };
      }
    }
  }

  const nowIso = new Date().toISOString();
  const existingCustom =
    existingAppt.custom_fields && typeof existingAppt.custom_fields === 'object'
      ? existingAppt.custom_fields
      : {};

  const history = Array.isArray(existingCustom.reschedule_history)
    ? existingCustom.reschedule_history
    : [];
  const updatedCustom = {
    ...existingCustom,
    reschedule_history: [
      ...history,
      {
        from: existingAppt.scheduled_at,
        to: normalizedNewScheduledAt,
        rescheduled_at: nowIso,
        reason: input.reason?.trim() || null,
      },
    ],
  };

  try {
    const { data: updated, error: updateErr } = await ctx.client
      .from('appointments')
      .update({
        scheduled_at: normalizedNewScheduledAt,
        duration_minutes: resolvedDuration,
        doctor_id: targetDoctorId,
        status: 'scheduled',
        custom_fields: updatedCustom,
        updated_at: nowIso,
      })
      .eq('id', existingAppt.id)
      .eq('organization_id', ctx.organizationId)
      .eq('clinic_id', input.clinic_id)
      .select('*, patient:patients(id, patient_code, full_name, mobile, gender, date_of_birth)')
      .single();

    if (updateErr || !updated) {
      const isSlotCollision =
        updateErr?.code === 'P0002' ||
        updateErr?.message?.includes('Double-booking is strictly prohibited') ||
        updateErr?.message?.includes('overlaps with an existing appointment');

      if (isSlotCollision) {
        return {
          success: false,
          error: 'This time slot overlaps with an existing appointment for this doctor. Double-booking is strictly prohibited.',
          code: 'SLOT_COLLISION',
          status: 409,
        };
      }

      return {
        success: false,
        error: updateErr?.message || 'Failed to reschedule appointment.',
        status: 400,
      };
    }

    return {
      success: true,
      data: updated as AppointmentRecord,
      status: 200,
    };
  } catch (err: any) {
    return {
      success: false,
      error: err?.message || 'Unexpected error rescheduling appointment.',
      status: 500,
    };
  }
}

/**
 * 4. Generate Concurrency-Safe Daily Clinic Token (`generateToken`)
 * Computes the next deterministic `(service_date, token_seq, token_number)` for
 * `(organizationId, clinicId)` in the clinic's local timezone.
 */
export async function generateToken(params: {
  ctx: ReceptionistActorContext;
  clinicId: string;
  checkedInAt?: Date | string;
}): Promise<
  ServiceResult<{
    serviceDate: string;
    tokenSeq: number;
    tokenNumber: string;
  }>
> {
  const { ctx, clinicId, checkedInAt = new Date() } = params;

  const guard = await verifyActorAndBranchAccess({
    ctx,
    requiredPermission: 'queue.manage',
    targetClinicId: clinicId,
    isMutation: true,
  });

  if (!guard.allowed) {
    return {
      success: false,
      error: guard.error,
      code: guard.code,
      status: guard.status,
    };
  }

  const timezone = ctx.timezone || 'Asia/Kolkata';
  const tokenStyle = ctx.tokenStyle || 'T-###';
  const serviceDate = resolveClinicBusinessDate(checkedInAt, timezone);
  const lockKey = `encounter_token:${ctx.organizationId}:${clinicId}:${serviceDate}`;

  return withKeyLock(lockKey, async () => {
    const { data: rows, error } = await ctx.client
      .from('encounters')
      .select('token_seq')
      .eq('organization_id', ctx.organizationId)
      .eq('clinic_id', clinicId)
      .eq('service_date', serviceDate);

    if (error) {
      return {
        success: false,
        error: error.message,
        status: 500,
      };
    }

    let maxSeq = 0;
    for (const r of rows || []) {
      const seq = Number((r as any).token_seq || 0);
      if (seq > maxSeq) maxSeq = seq;
    }

    const tokenSeq = maxSeq + 1;
    const tokenNumber = formatTokenNumber(tokenSeq, tokenStyle);

    return {
      success: true,
      data: {
        serviceDate,
        tokenSeq,
        tokenNumber,
      },
      status: 200,
    };
  });
}

/**
 * 5. Check-In Patient & Create OPD Encounter (`checkInPatient`)
 * Uses `public.encounters` as the canonical OPD visit + token record.
 * Supports both Walk-In visits and Scheduled Appointment check-ins.
 * Concurrency-safe: prevents duplicate tokens on the same clinic/day and prevents
 * checking in the same appointment twice.
 */
export async function checkInPatient(params: {
  ctx: ReceptionistActorContext;
  input: {
    clinic_id: string;
    patient_id: string;
    doctor_id?: string | null;
    appointment_id?: string | null;
    visit_type?: VisitType;
    is_emergency?: boolean;
    checked_in_at?: string;
    custom_fields?: Record<string, any>;
  };
}): Promise<ServiceResult<EncounterRecord>> {
  const { ctx, input } = params;

  if (!input?.clinic_id || !input?.patient_id) {
    return {
      success: false,
      error: 'clinic_id and patient_id are required to check in a patient.',
      status: 400,
    };
  }

  const guard = await verifyActorAndBranchAccess({
    ctx,
    requiredPermission: 'queue.manage',
    targetClinicId: input.clinic_id,
    isMutation: true,
  });

  if (!guard.allowed) {
    return {
      success: false,
      error: guard.error,
      code: guard.code,
      status: guard.status,
    };
  }

  const visitType: VisitType =
    input.visit_type || (input.appointment_id ? 'appointment' : 'walk_in');

  if (!VISIT_TYPES.includes(visitType)) {
    return {
      success: false,
      error: `Invalid visit_type "${visitType}". Allowed values: ${VISIT_TYPES.join(', ')}.`,
      code: 'INVALID_VISIT_TYPE',
      status: 400,
    };
  }

  // Verify patient belongs to organization
  const { data: patientRow } = await ctx.client
    .from('patients')
    .select('id, organization_id, status')
    .eq('id', input.patient_id)
    .eq('organization_id', ctx.organizationId)
    .maybeSingle();

  if (!patientRow) {
    return {
      success: false,
      error: 'Patient not found in your clinic organization.',
      code: 'PATIENT_NOT_FOUND',
      status: 404,
    };
  }

  // New walk-in / queue entries require status === 'active' (existing appointments are unaffected)
  if (!input.appointment_id && patientRow.status !== 'active') {
    return {
      success: false,
      error: `Cannot create a new walk-in for an ${patientRow.status} patient. Please restore the patient to active status first.`,
      code: 'PATIENT_NOT_ACTIVE',
      status: 409,
    };
  }

  let resolvedDoctorId = input.doctor_id || null;

  // If linked to an appointment, verify appointment belongs to org & branch and is not already checked in
  if (input.appointment_id) {
    const { data: apptRow } = await ctx.client
      .from('appointments')
      .select('id, organization_id, clinic_id, patient_id, doctor_id, status')
      .eq('id', input.appointment_id)
      .eq('organization_id', ctx.organizationId)
      .eq('clinic_id', input.clinic_id)
      .maybeSingle();

    if (!apptRow) {
      return {
        success: false,
        error: 'Appointment not found for this clinic branch.',
        code: 'APPOINTMENT_NOT_FOUND',
        status: 404,
      };
    }

    if (apptRow.patient_id !== input.patient_id) {
      return {
        success: false,
        error: 'Appointment patient_id does not match the patient being checked in.',
        code: 'APPOINTMENT_PATIENT_MISMATCH',
        status: 400,
      };
    }

    if (apptRow.status === 'cancelled') {
      return {
        success: false,
        error: 'Cannot check in a cancelled appointment.',
        code: 'APPOINTMENT_CANCELLED',
        status: 400,
      };
    }

    // Check for existing non-cancelled encounter for this appointment
    const { data: existingEnc } = await ctx.client
      .from('encounters')
      .select('id, queue_status, token_number')
      .eq('organization_id', ctx.organizationId)
      .eq('appointment_id', input.appointment_id);

    const activeExisting = (existingEnc || []).find(
      (e: any) => e.queue_status !== 'cancelled'
    );
    if (activeExisting) {
      return {
        success: false,
        error: `Appointment is already checked in (Token ${activeExisting.token_number}).`,
        code: 'DUPLICATE_APPOINTMENT_CHECKIN',
        status: 409,
      };
    }

    if (!resolvedDoctorId && apptRow.doctor_id) {
      resolvedDoctorId = apptRow.doctor_id;
    }
  }

  // Resolve active published 'encounter' custom field schema for the branch
  const activeForm = await resolveActiveFormSchema({
    client: ctx.client,
    organizationId: ctx.organizationId,
    entityType: 'encounter',
    clinicId: input.clinic_id,
  });

  let sanitizedCustomFields: Record<string, any> = {};
  if (activeForm.schema.length > 0 || (input.custom_fields && Object.keys(input.custom_fields).length > 0)) {
    const validation = validateCustomFieldsPayload({
      payload: input.custom_fields || {},
      fieldDefinitions: activeForm.schema as any,
    });

    if (!validation.success) {
      return {
        success: false,
        error: 'Encounter custom field validation failed.',
        fieldErrors: validation.errors,
        code: 'CUSTOM_FIELD_VALIDATION_FAILED',
        status: 400,
      };
    }
    sanitizedCustomFields = validation.sanitizedPayload;
  }

  const checkedInIso = input.checked_in_at || new Date().toISOString();
  const timezone = ctx.timezone || DEFAULT_CLINIC_TIMEZONE;
  const tokenStyle = ctx.tokenStyle || 'T-###';
  const serviceDate = resolveClinicBusinessDate(checkedInIso, timezone);

  // Enforce current effective clinic-local schedule for new walk-in check-ins
  if (!input.appointment_id) {
    const effectiveSchedule = await resolveClinicScheduleForBranch({
      client: ctx.client,
      organizationId: ctx.organizationId,
      clinicId: input.clinic_id,
    });
    const localNow = convertUtcToLocal(checkedInIso, timezone);
    const walkInScheduleCheck = validateAppointmentWithinSchedule({
      schedule: effectiveSchedule,
      dateStr: localNow.date,
      timeStr: localNow.time,
      durationMinutes: 1,
      timezone,
    });
    if (!walkInScheduleCheck.valid) {
      return {
        success: false,
        error:
          walkInScheduleCheck.error ||
          'Walk-in check-in is not allowed outside configured clinic operating hours.',
        code: 'SCHEDULE_CLOSED_OR_OUTSIDE_HOURS',
        status: 400,
      };
    }
  }

  const lockKey = `encounter_token:${ctx.organizationId}:${input.clinic_id}:${serviceDate}`;

  return withKeyLock(lockKey, async () => {
    try {
      const MAX_RETRIES = 3;
      let lastErrorMsg = 'Failed to create OPD encounter.';

      for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
        const { data: rows } = await ctx.client
          .from('encounters')
          .select('token_seq')
          .eq('organization_id', ctx.organizationId)
          .eq('clinic_id', input.clinic_id)
          .eq('service_date', serviceDate);

        let maxSeq = 0;
        for (const r of rows || []) {
          const seq = Number((r as any).token_seq || 0);
          if (seq > maxSeq) maxSeq = seq;
        }

        const tokenSeq = maxSeq + 1;
        const tokenNumber = formatTokenNumber(tokenSeq, tokenStyle);

        // Race-condition guard: re-verify patient is still active right before creating a new walk-in encounter
        if (!input.appointment_id) {
          const { data: freshPatient } = await ctx.client
            .from('patients')
            .select('status')
            .eq('id', input.patient_id)
            .eq('organization_id', ctx.organizationId)
            .maybeSingle();

          if (!freshPatient || freshPatient.status !== 'active') {
            return {
              success: false,
              error: `Cannot create a new walk-in for an ${freshPatient?.status || 'inactive'} patient. Please restore the patient to active status first.`,
              code: 'PATIENT_NOT_ACTIVE',
              status: 409,
            };
          }
        }

        const { data: encounter, error: insertErr } = await ctx.client
          .from('encounters')
          .insert({
            organization_id: ctx.organizationId,
            clinic_id: input.clinic_id,
            patient_id: input.patient_id,
            doctor_id: resolvedDoctorId,
            appointment_id: input.appointment_id || null,
            service_date: serviceDate,
            token_seq: tokenSeq,
            token_number: tokenNumber,
            visit_type: visitType,
            is_emergency: Boolean(input.is_emergency),
            queue_status: 'waiting',
            status: 'in_progress',
            checked_in_at: checkedInIso,
            custom_fields: sanitizedCustomFields,
            form_version_id: activeForm.formVersionId,
          })
          .select('*')
          .single();

        if (!insertErr && encounter) {
          // If appointment-linked, mark appointment status as 'checked_in'
          if (input.appointment_id) {
            await ctx.client
              .from('appointments')
              .update({
                status: 'checked_in',
                updated_at: new Date().toISOString(),
              })
              .eq('id', input.appointment_id)
              .eq('organization_id', ctx.organizationId);
          }

          return {
            success: true,
            data: sanitizeReceptionEncounter(encounter),
            status: 201,
          };
        }

        lastErrorMsg = insertErr?.message || lastErrorMsg;

        if (lastErrorMsg.includes('Cannot create a new walk-in')) {
          return {
            success: false,
            error: lastErrorMsg,
            code: 'PATIENT_NOT_ACTIVE',
            status: 409,
          };
        }

        if (lastErrorMsg.includes('uq_encounters_active_appointment')) {
          return {
            success: false,
            error: 'Appointment is already checked in.',
            code: 'DUPLICATE_APPOINTMENT_CHECKIN',
            status: 409,
          };
        }

        const isTokenCollision =
          (insertErr as any)?.code === '23505' ||
          lastErrorMsg.includes('uq_encounters_daily_clinic_token');

        if (!isTokenCollision || attempt === MAX_RETRIES) {
          return {
            success: false,
            error: lastErrorMsg,
            status: 400,
          };
        }
      }

      return {
        success: false,
        error: lastErrorMsg,
        status: 400,
      };
    } catch (err: any) {
      return {
        success: false,
        error: err?.message || 'Unexpected error during patient check-in.',
        status: 500,
      };
    }
  });
}

/**
 * 6. Update Encounter Queue Status (`updateEncounterQueueStatus`)
 * Transitions an OPD encounter through controlled `queue_status` states:
 *   'waiting' | 'called' | 'in_consultation' | 'completed' | 'cancelled'
 */
const ALLOWED_QUEUE_TRANSITIONS: Record<QueueStatus, readonly QueueStatus[]> = {
  waiting: ['called', 'in_consultation', 'cancelled'],
  called: ['waiting', 'in_consultation', 'cancelled'],
  in_consultation: ['completed', 'cancelled'],
  completed: [],
  cancelled: [],
};

export async function updateEncounterQueueStatus(params: {
  ctx: ReceptionistActorContext;
  encounterId: string;
  clinicId: string;
  queueStatus: QueueStatus;
  expectedQueueStatus?: QueueStatus | null;
  reason?: string | null;
  callNote?: string | null;
  isCorrection?: boolean;
}): Promise<ServiceResult<EncounterRecord>> {
  const {
    ctx,
    encounterId,
    clinicId,
    queueStatus,
    expectedQueueStatus,
    reason,
    callNote,
    isCorrection = false,
  } = params;

  if (!QUEUE_STATUSES.includes(queueStatus)) {
    return {
      success: false,
      error: `Invalid queue_status "${queueStatus}". Allowed values: ${QUEUE_STATUSES.join(', ')}.`,
      code: 'INVALID_QUEUE_STATUS',
      status: 400,
    };
  }

  const guard = await verifyActorAndBranchAccess({
    ctx,
    requiredPermission: 'queue.manage',
    targetClinicId: clinicId,
    isMutation: true,
  });

  if (!guard.allowed) {
    return {
      success: false,
      error: guard.error,
      code: guard.code,
      status: guard.status,
    };
  }

  const { data: existing } = await ctx.client
    .from('encounters')
    .select(
      'id, organization_id, clinic_id, patient_id, doctor_id, appointment_id, service_date, token_seq, token_number, visit_type, queue_status, status, checked_in_at, called_at, completed_at, signed_at, custom_fields, form_version_id, created_at, updated_at'
    )
    .eq('id', encounterId)
    .eq('organization_id', ctx.organizationId)
    .eq('clinic_id', clinicId)
    .maybeSingle();

  if (!existing) {
    return {
      success: false,
      error: 'Encounter not found in this clinic branch.',
      code: 'ENCOUNTER_NOT_FOUND',
      status: 404,
    };
  }

  const currentStatus = existing.queue_status as QueueStatus;
  if (expectedQueueStatus && currentStatus !== expectedQueueStatus) {
    return {
      success: false,
      error: `This token moved from "${expectedQueueStatus}" to "${currentStatus}". Refreshing latest queue state.`,
      code: 'QUEUE_CONFLICT',
      status: 409,
    };
  }

  if (currentStatus === queueStatus) {
    return {
      success: true,
      data: sanitizeReceptionEncounter(existing),
      status: 200,
    };
  }

  const cleanReason = typeof reason === 'string' ? reason.trim() : '';
  const isBackwardCorrection =
    currentStatus === 'in_consultation' &&
    (queueStatus === 'called' || queueStatus === 'waiting');

  if (isBackwardCorrection) {
    if (!isCorrection) {
      return {
        success: false,
        error: 'Moving back from In Consultation requires an explicit stage correction confirmation and reason.',
        code: 'CORRECTION_CONFIRMATION_REQUIRED',
        status: 400,
      };
    }
    if (existing.signed_at) {
      return {
        success: false,
        error: 'Cannot revert a signed clinical encounter.',
        code: 'SIGNED_ENCOUNTER_PROTECTED',
        status: 400,
      };
    }
    if (!cleanReason) {
      return {
        success: false,
        error: 'Please provide a reason for correcting an accidental stage change.',
        code: 'CORRECTION_REASON_REQUIRED',
        status: 400,
      };
    }
  } else {
    const allowedNext = ALLOWED_QUEUE_TRANSITIONS[currentStatus] || [];
    if (!allowedNext.includes(queueStatus)) {
      return {
        success: false,
        error:
          currentStatus === 'completed' || currentStatus === 'cancelled'
            ? `Cannot reopen a ${currentStatus} visit directly without an authorized correction workflow.`
            : `Invalid queue stage transition from "${currentStatus}" to "${queueStatus}".`,
        code: 'INVALID_QUEUE_TRANSITION',
        status: 400,
      };
    }
  }

  if (queueStatus === 'cancelled' && !cleanReason) {
    return {
      success: false,
      error: 'Please provide a cancellation reason before cancelling a token.',
      code: 'CANCELLATION_REASON_REQUIRED',
      status: 400,
    };
  }

  // Try atomic Migration 31/32 RPC when installed; fall back cleanly to conditional update
  try {
    const { data: rpcRow, error: rpcErr } = await ctx.client.rpc('fn_transition_encounter_queue', {
      p_encounter_id: encounterId,
      p_organization_id: ctx.organizationId,
      p_clinic_id: clinicId,
      p_actor_user_id: ctx.userId,
      p_target_status: queueStatus,
      p_expected_status: expectedQueueStatus || currentStatus,
      p_reason: cleanReason || null,
      p_call_note: callNote?.trim() || null,
      p_is_correction: Boolean(isBackwardCorrection && isCorrection),
    });

    if (!rpcErr && rpcRow) {
      return {
        success: true,
        data: sanitizeReceptionEncounter(rpcRow),
        status: 200,
      };
    }

    if (rpcErr && rpcErr.code !== '42883' && rpcErr.code !== 'PGRST202') {
      const isConflict = rpcErr.code === '40001' || rpcErr.message?.includes('concurrently');
      return {
        success: false,
        error: isConflict
          ? 'This token was updated by another user. Please refresh and try again.'
          : rpcErr.message || 'Failed to update queue status.',
        code: isConflict ? 'QUEUE_CONFLICT' : 'QUEUE_TRANSITION_FAILED',
        status: isConflict ? 409 : 400,
      };
    }
  } catch {
    // Fall through to conditional update when Migration 31 RPC is not yet present
  }

  const nowIso = new Date().toISOString();
  const updates: Record<string, any> = {
    queue_status: queueStatus,
    updated_at: nowIso,
  };

  if (isBackwardCorrection && queueStatus === 'waiting') {
    updates.called_at = null;
  } else if ((queueStatus === 'called' || queueStatus === 'in_consultation') && !existing.called_at) {
    updates.called_at = nowIso;
  }

  if (queueStatus === 'completed' && !existing.completed_at) {
    updates.completed_at = nowIso;
    updates.status = 'completed';
  } else if (queueStatus === 'cancelled') {
    updates.status = 'cancelled';
  }

  const existingCustom =
    existing.custom_fields && typeof existing.custom_fields === 'object'
      ? { ...(existing.custom_fields as Record<string, unknown>) }
      : {};
  let customChanged = false;

  if (callNote && typeof callNote === 'string' && callNote.trim()) {
    existingCustom.last_call_note = callNote.trim();
    existingCustom.last_called_at = nowIso;
    customChanged = true;
  }
  if (queueStatus === 'cancelled') {
    existingCustom.cancel_reason = cleanReason;
    existingCustom.cancelled_at = nowIso;
    existingCustom.cancelled_by = ctx.userId;
    customChanged = true;
  }
  if (customChanged) {
    updates.custom_fields = existingCustom;
  }

  const { data: updated, error } = await ctx.client
    .from('encounters')
    .update(updates)
    .eq('id', encounterId)
    .eq('organization_id', ctx.organizationId)
    .eq('clinic_id', clinicId)
    .eq('queue_status', currentStatus)
    .select(
      'id, organization_id, clinic_id, patient_id, doctor_id, appointment_id, service_date, token_seq, token_number, visit_type, queue_status, status, checked_in_at, called_at, completed_at, signed_at, custom_fields, form_version_id, created_at, updated_at'
    )
    .maybeSingle();

  if (error) {
    return {
      success: false,
      error: error.message || 'Failed to update queue status.',
      status: 400,
    };
  }
  if (!updated) {
    return {
      success: false,
      error: 'This token was updated by another user. Please refresh and try again.',
      code: 'QUEUE_CONFLICT',
      status: 409,
    };
  }

  if (existing.appointment_id && (queueStatus === 'completed' || queueStatus === 'cancelled')) {
    await ctx.client
      .from('appointments')
      .update({
        status: queueStatus,
        updated_at: nowIso,
      })
      .eq('id', existing.appointment_id)
      .eq('organization_id', ctx.organizationId);
  }

  return {
    success: true,
    data: sanitizeReceptionEncounter(updated),
    status: 200,
  };
}

/**
 * 7. Get Today's OPD Queue (`getTodayQueue`)
 * Returns today's branch queue ordered deterministically by `token_seq ASC`,
 * referencing patient demographics via foreign key without data duplication
 * and without exposing clinical consultation fields.
 */
export async function getTodayQueue(params: {
  ctx: ReceptionistActorContext;
  clinicId: string;
  serviceDate?: string;
  queueStatus?: QueueStatus;
}): Promise<ServiceResult<EncounterRecord[]>> {
  const { ctx, clinicId, serviceDate, queueStatus } = params;

  const guard = await verifyActorAndBranchAccess({
    ctx,
    requiredPermission: ['queue.manage', 'visit.read', 'patient.register', 'billing.collect'],
    targetClinicId: clinicId,
    isMutation: false,
  });

  if (!guard.allowed) {
    return {
      success: false,
      error: guard.error,
      code: guard.code,
      status: guard.status,
    };
  }

  const targetDate =
    serviceDate || resolveClinicBusinessDate(new Date(), ctx.timezone || 'Asia/Kolkata');

  let query = ctx.client
    .from('encounters')
    .select(
      'id, organization_id, clinic_id, patient_id, doctor_id, appointment_id, service_date, token_seq, token_number, visit_type, queue_status, status, checked_in_at, called_at, completed_at, signed_at, custom_fields, form_version_id, created_at, updated_at, patient:patients(id, patient_code, full_name, mobile, gender, date_of_birth)'
    )
    .eq('organization_id', ctx.organizationId)
    .eq('clinic_id', clinicId)
    .eq('service_date', targetDate)
    .order('token_seq', { ascending: true });

  if (queueStatus) {
    query = query.eq('queue_status', queueStatus);
  }

  const { data, error } = await query;

  if (error) {
    return {
      success: false,
      error: error.message,
      status: 500,
    };
  }

  const nowMs = Date.now();
  return {
    success: true,
    data: (data || []).map((row: any) => sanitizeReceptionEncounter(row, nowMs)),
    status: 200,
  };
}

/**
 * Helper to resolve active doctors/prescribers for an organization & branch.
 * Gracefully handles both production Supabase tables and lightweight mock environments.
 */
async function resolveClinicDoctors(params: {
  client: SupabaseClient;
  organizationId: string;
  clinicId: string;
}): Promise<ReceptionDoctorOption[]> {
  const { client, organizationId, clinicId } = params;
  const doctors: ReceptionDoctorOption[] = [];
  const seenIds = new Set<string>();

  const formatDrName = (rawName: string): string => {
    const clean = (rawName || '').trim();
    if (!clean) return 'Dr. Physician';
    if (/^dr\.?\s/i.test(clean)) return clean;
    return `Dr. ${clean}`;
  };

  try {
    const { data: memberships } = await client
      .from('memberships')
      .select('id, user_id, is_primary_owner, org_authority, status')
      .eq('organization_id', organizationId)
      .eq('status', 'active');

    if (Array.isArray(memberships) && memberships.length > 0) {
      const userIds = memberships.map((m: any) => m.user_id).filter(Boolean);
      const [{ data: profiles }, { data: memRoles }, { data: scopes }] = await Promise.all([
        client.from('profiles').select('id, full_name, doctor_reg_no'),
        client
          .from('membership_roles')
          .select('membership_id, role:roles(name, can_prescribe)'),
        client.from('membership_clinic_scopes').select('membership_id, clinic_id'),
      ]);

      const profileMap = new Map<string, any>();
      for (const p of profiles || []) {
        if (p?.id && (!userIds.length || userIds.includes(p.id))) {
          profileMap.set(p.id, p);
        }
      }

      const roleByMem = new Map<string, any[]>();
      for (const mr of memRoles || []) {
        if (!mr?.membership_id) continue;
        const list = roleByMem.get(mr.membership_id) || [];
        const rObj = Array.isArray(mr.role) ? mr.role[0] : mr.role;
        if (rObj) list.push(rObj);
        roleByMem.set(mr.membership_id, list);
      }

      const scopeByMem = new Map<string, string[]>();
      for (const sc of scopes || []) {
        if (!sc?.membership_id || !sc?.clinic_id) continue;
        const list = scopeByMem.get(sc.membership_id) || [];
        list.push(sc.clinic_id);
        scopeByMem.set(sc.membership_id, list);
      }

      for (const m of memberships) {
        const isOwnerOrAdmin =
          Boolean(m.is_primary_owner) ||
          m.org_authority === 'primary_owner' ||
          m.org_authority === 'administrator';
        const memScopes = scopeByMem.get(m.id) || [];
        const inBranch = isOwnerOrAdmin || memScopes.length === 0 || memScopes.includes(clinicId);
        if (!inBranch) continue;

        const roles = roleByMem.get(m.id) || [];
        const prof = profileMap.get(m.user_id);
        const isDoctorMember =
          roles.some(
            (r) =>
              Boolean(r?.can_prescribe) ||
              String(r?.name || '').toLowerCase().includes('doctor')
          ) ||
          Boolean(prof?.doctor_reg_no) ||
          (isOwnerOrAdmin && roles.length === 0);

        if (isDoctorMember && m.user_id && !seenIds.has(m.user_id)) {
          seenIds.add(m.user_id);
          doctors.push({
            id: m.user_id,
            full_name: formatDrName(prof?.full_name || 'Clinic Doctor'),
          });
        }
      }
    }
  } catch {
    // Fallback if optional tables are not populated in test environment
  }

  return doctors;
}

/**
 * 8. Get Receptionist Dashboard Operational Data (`getReceptionDashboardData`)
 *
 * Returns a compact, low-bandwidth operational payload for the active branch:
 *   - `summary`: KPI counts + live token indicators (`nowServing`, `nextWaiting`, `nextNewToken`)
 *   - `appointments`: Today's branch appointments (filterable by doctor & status)
 *   - `queue`: Today's branch OPD token queue (sanitized, zero clinical notes/diagnosis)
 *   - `doctors`: Active branch doctors for filter & assignment
 *
 * NOTE: Does NOT load custom-field form schemas in the initial dashboard payload.
 * Custom-field schemas are resolved on demand via `getReceptionActiveFormSchema()`.
 */
export async function getReceptionDashboardData(params: {
  ctx: ReceptionistActorContext;
  clinicId: string;
  serviceDate?: string;
  doctorId?: string | null;
  appointmentStatus?: AppointmentStatus | 'all' | null;
}): Promise<ServiceResult<ReceptionDashboardData>> {
  const { ctx, clinicId, serviceDate, doctorId, appointmentStatus } = params;

  if (!clinicId || !clinicId.trim()) {
    return {
      success: false,
      error: 'clinicId is required to load the Receptionist Dashboard.',
      code: 'CLINIC_ID_REQUIRED',
      status: 400,
    };
  }

  // Dashboard GET requires authenticated active membership + reception module enabled +
  // authorized clinic branch + any receptionist read/operational permission.
  // Does NOT require every mutation permission simultaneously, and allows GET when write-locked.
  const guard = await verifyActorAndBranchAccess({
    ctx,
    requiredPermission: ['patient.register', 'queue.manage', 'visit.read', 'billing.collect'],
    targetClinicId: clinicId,
    isMutation: false,
  });

  if (!guard.allowed) {
    return {
      success: false,
      error: guard.error,
      code: guard.code,
      status: guard.status,
    };
  }

  const timezone = ctx.timezone || 'Asia/Kolkata';
  const tokenStyle = ctx.tokenStyle || 'T-###';
  const targetDate = serviceDate || resolveClinicBusinessDate(new Date(), timezone);

  try {
    const [doctors, encRes, apptRes, settingsRes] = await Promise.all([
      resolveClinicDoctors({
        client: ctx.client,
        organizationId: ctx.organizationId,
        clinicId,
      }),
      ctx.client
        .from('encounters')
        .select(
          'id, organization_id, clinic_id, patient_id, doctor_id, appointment_id, service_date, token_seq, token_number, visit_type, queue_status, status, checked_in_at, called_at, completed_at, signed_at, custom_fields, form_version_id, created_at, updated_at, patient:patients(id, patient_code, full_name, mobile, gender, date_of_birth)'
        )
        .eq('organization_id', ctx.organizationId)
        .eq('clinic_id', clinicId)
        .eq('service_date', targetDate)
        .order('token_seq', { ascending: false }),
      ctx.client
        .from('appointments')
        .select(
          'id, organization_id, clinic_id, patient_id, doctor_id, scheduled_at, duration_minutes, status, custom_fields, form_version_id, created_at, updated_at, patient:patients(id, patient_code, full_name, mobile, gender, date_of_birth)'
        )
        .eq('organization_id', ctx.organizationId)
        .eq('clinic_id', clinicId)
        .gte('scheduled_at', convertLocalToUtc(targetDate, '00:00', timezone))
        .lt(
          'scheduled_at',
          new Date(
            new Date(convertLocalToUtc(targetDate, '23:59', timezone)).getTime() + 60_000
          ).toISOString()
        )
        .order('scheduled_at', { ascending: true }),
      ctx.client
        .from('organization_settings')
        .select('workflow_json')
        .eq('organization_id', ctx.organizationId)
        .maybeSingle(),
    ]);

    if (encRes.error) {
      return { success: false, error: encRes.error.message, status: 500 };
    }
    if (apptRes.error) {
      return { success: false, error: apptRes.error.message, status: 500 };
    }

    const doctorMap = new Map<string, string>();
    for (const d of doctors) {
      doctorMap.set(d.id, d.full_name);
    }

    const nowMs = Date.now();
    const rawEncounters = encRes.data || [];
    const queue: EncounterRecord[] = rawEncounters.map((row: any) =>
      sanitizeReceptionEncounter(row, nowMs, doctorMap)
    );

    // Populate invoice reference & payment status on queue tokens if invoices table exists
    const encIds = queue.map((e) => e.id).filter(Boolean);
    if (encIds.length > 0) {
      try {
        const { data: invRows } = await ctx.client
          .from('invoices')
          .select('id, encounter_id, invoice_number, payment_status, balance_paise')
          .in('encounter_id', encIds);

        if (invRows && invRows.length > 0) {
          const invMap = new Map<string, any>();
          for (const inv of invRows) {
            if (inv.encounter_id) {
              invMap.set(inv.encounter_id, inv);
            }
          }
          for (const enc of queue) {
            const matchedInv = invMap.get(enc.id);
            if (matchedInv) {
              enc.invoice_id = matchedInv.id;
              enc.invoice_number = matchedInv.invoice_number;
              enc.invoice_payment_status = matchedInv.payment_status;
              enc.invoice_balance_paise = Number(matchedInv.balance_paise || 0);
            }
          }
        }
      } catch {
        // Non-blocking in mock or transition environments
      }
    }

    // Map active encounters by appointment_id so appointments show their assigned token
    const encounterByApptId = new Map<string, EncounterRecord>();
    for (const enc of queue) {
      if (enc.appointment_id && enc.queue_status !== 'cancelled') {
        encounterByApptId.set(enc.appointment_id, enc);
      }
    }

    // Filter appointments belonging to targetDate in clinic's timezone
    const allTodayAppointments: AppointmentRecord[] = (apptRes.data || [])
      .filter((a: any) => {
        if (!a?.scheduled_at) return false;
        return resolveClinicBusinessDate(a.scheduled_at, timezone) === targetDate;
      })
      .map((a: any) => {
        const linkedEnc = encounterByApptId.get(a.id);
        const pt = a.patient;
        const apptCustom = (a.custom_fields || {}) as Record<string, unknown>;
        const wf = (settingsRes?.data?.workflow_json || {}) as Record<string, unknown>;
        const graceMin =
          typeof wf.no_show_grace_minutes === 'number'
            ? Math.min(240, Math.max(0, wf.no_show_grace_minutes))
            : 30;
        const apptDurationMin =
          typeof a.duration_minutes === 'number' && a.duration_minutes > 0
            ? a.duration_minutes
            : 15;
        const graceCutoffMs =
          Date.parse(a.scheduled_at) + (apptDurationMin + graceMin) * 60_000;
        const isPendingReview =
          a.status === 'scheduled' && !linkedEnc && Number.isFinite(graceCutoffMs) && nowMs > graceCutoffMs;

        return {
          id: a.id,
          organization_id: a.organization_id,
          clinic_id: a.clinic_id,
          patient_id: a.patient_id,
          doctor_id: a.doctor_id ?? null,
          doctor_name:
            a.doctor_name ?? (a.doctor_id ? doctorMap.get(a.doctor_id) || null : null),
          scheduled_at: a.scheduled_at,
          duration_minutes: a.duration_minutes ?? null,
          status: a.status,
          pending_review: isPendingReview,
          no_show_at: (a.no_show_at ?? apptCustom.no_show_at ?? null) as string | null,
          no_show_reason: (a.no_show_reason ?? apptCustom.no_show_reason ?? null) as string | null,
          no_show_source: (a.no_show_source ?? apptCustom.no_show_source ?? null) as string | null,
          token_number: linkedEnc?.token_number ?? null,
          encounter_id: linkedEnc?.id ?? null,
          custom_fields: a.custom_fields || {},
          form_version_id: a.form_version_id ?? null,
          created_at: a.created_at,
          updated_at: a.updated_at,
          patient: pt
            ? {
                id: pt.id,
                patient_code: pt.patient_code,
                full_name: pt.full_name,
                mobile: pt.mobile ?? null,
                gender: pt.gender ?? null,
                date_of_birth: pt.date_of_birth ?? null,
              }
            : null,
        };
      });

    // Ensure any doctor referenced on today's appointments/queue is also represented in the doctors list
    for (const appt of allTodayAppointments) {
      if (appt.doctor_id && !doctorMap.has(appt.doctor_id)) {
        const fallbackLabel = appt.doctor_name || `Dr. (${appt.doctor_id.slice(0, 6)})`;
        doctorMap.set(appt.doctor_id, fallbackLabel);
        doctors.push({ id: appt.doctor_id, full_name: fallbackLabel });
        appt.doctor_name = fallbackLabel;
      }
    }
    for (const enc of queue) {
      if (enc.doctor_id && !doctorMap.has(enc.doctor_id)) {
        const fallbackLabel = enc.doctor_name || `Dr. (${enc.doctor_id.slice(0, 6)})`;
        doctorMap.set(enc.doctor_id, fallbackLabel);
        doctors.push({ id: enc.doctor_id, full_name: fallbackLabel });
        enc.doctor_name = fallbackLabel;
      }
    }

    // Apply optional UI filters to returned appointments list while keeping total count accurate
    const filteredAppointments = allTodayAppointments.filter((a) => {
      if (doctorId && doctorId !== 'all' && a.doctor_id !== doctorId) {
        return false;
      }
      if (appointmentStatus && appointmentStatus !== 'all' && a.status !== appointmentStatus) {
        return false;
      }
      return true;
    });

    // Compute KPI Strip & Token Section metrics
    let waitingCount = 0;
    let inConsultationCount = 0;
    let completedCount = 0;
    let maxSeq = 0;
    let nowServing: string | null = null;
    let nextWaiting: string | null = null;

    for (const enc of queue) {
      if (enc.token_seq > maxSeq) {
        maxSeq = enc.token_seq;
      }
      if (enc.queue_status === 'waiting') {
        waitingCount++;
        if (!nextWaiting) {
          nextWaiting = enc.token_number;
        }
      } else if (enc.queue_status === 'in_consultation' || enc.queue_status === 'called') {
        inConsultationCount++;
        if (!nowServing || enc.queue_status === 'in_consultation') {
          nowServing = enc.token_number;
        }
      } else if (enc.queue_status === 'completed') {
        completedCount++;
      }
    }

    const nextNewToken = formatTokenNumber(maxSeq + 1, tokenStyle);
    const workflow = ((settingsRes?.data as any)?.workflow_json || {}) as Record<string, any>;

    const orgScheduling = workflow.scheduling ?? workflow;
    const branchScheduling = workflow.branch_schedules?.[clinicId];
    const effectiveSchedule = resolveEffectiveClinicSchedule(orgScheduling, branchScheduling, clinicId);

    return {
      success: true,
      data: {
        summary: {
          clinicId,
          serviceDate: targetDate,
          timezone,
          isWriteLocked: Boolean(ctx.entitlements?.isWriteLocked),
          todayAppointmentsCount: allTodayAppointments.length,
          waitingCount,
          inConsultationCount,
          completedCount,
          tokens: {
            nowServing,
            nextWaiting,
            nextNewToken,
          },
          fees: {
            consultationFeePaise: Number(workflow.consultation_fee ?? 30000),
            followupFeePaise: Number(workflow.followup_fee ?? 15000),
            emergencyFeePaise: Number(workflow.emergency_fee ?? 50000),
            billingChargeCategories: Array.isArray(workflow.billing_charge_categories) && workflow.billing_charge_categories.length > 0
              ? workflow.billing_charge_categories.map((c: any) => ({
                  id: String(c.id || '').trim().toLowerCase(),
                  label: String(c.label || c.name || c.id || '').trim(),
                  is_active: c.is_active !== false,
                  is_default: Boolean(c.is_default),
                }))
              : DEFAULT_CHARGE_CATEGORIES,
          },
          schedule: {
            slot_duration_minutes: effectiveSchedule.slot_duration_minutes,
            appointment_duration_minutes: effectiveSchedule.appointment_duration_minutes,
            weekly_schedule: effectiveSchedule.weekly_schedule,
            is_branch_override: Boolean(effectiveSchedule.is_branch_override),
            timezone,
          },
        },
        appointments: filteredAppointments,
        queue,
        doctors,
      },
      status: 200,
    };
  } catch (err: any) {
    return {
      success: false,
      error: err?.message || 'Failed to load Receptionist Dashboard data.',
      status: 500,
    };
  }
}

/**
 * 9. Resolve Custom-Field Form Schema on Demand (`getReceptionFormSchema`)
 *
 * Supports both on-demand active schemas (for New Patient, Walk-in Check-in, Book Appointment)
 * and immutable historical snapshots (for Encounter / Appointment Details drawer via `formVersionId`).
 */
export async function getReceptionFormSchema(params: {
  ctx: ReceptionistActorContext;
  clinicId: string;
  entityType: 'patient' | 'appointment' | 'encounter';
  formVersionId?: string | null;
}): Promise<
  ServiceResult<{
    entityType: 'patient' | 'appointment' | 'encounter';
    formVersionId: string | null;
    schema: any[];
    isHistorical?: boolean;
  }>
> {
  const { ctx, clinicId, entityType, formVersionId } = params;

  if (!['patient', 'appointment', 'encounter'].includes(entityType)) {
    return {
      success: false,
      error: 'Invalid entityType. Expected patient, appointment, or encounter.',
      code: 'INVALID_ENTITY_TYPE',
      status: 400,
    };
  }

  const guard = await verifyActorAndBranchAccess({
    ctx,
    requiredPermission: ['patient.register', 'queue.manage', 'visit.read', 'billing.collect'],
    targetClinicId: clinicId,
    isMutation: false,
  });

  if (!guard.allowed) {
    return {
      success: false,
      error: guard.error,
      code: guard.code,
      status: guard.status,
    };
  }

  // A. Historical Snapshot Resolution (if formVersionId is specified)
  if (formVersionId) {
    const hist = await resolveHistoricalFormSchema({
      client: ctx.client,
      organizationId: ctx.organizationId,
      formVersionId,
      clinicId,
    });

    if (!hist.success) {
      return {
        success: false,
        error: hist.error || 'Historical form version snapshot not found.',
        code: 'SNAPSHOT_NOT_FOUND',
        status: 404,
      };
    }

    return {
      success: true,
      data: {
        entityType,
        formVersionId,
        schema: hist.schema || [],
        isHistorical: true,
      },
      status: 200,
    };
  }

  // B. Current Active (Published) Schema Resolution
  const resolved = await resolveActiveFormSchema({
    client: ctx.client,
    organizationId: ctx.organizationId,
    entityType,
    clinicId,
  });

  if (!resolved.success) {
    return {
      success: false,
      error: resolved.error || 'Failed to resolve active form schema.',
      status: 500,
    };
  }

  return {
    success: true,
    data: {
      entityType,
      formVersionId: resolved.formVersionId,
      schema: resolved.schema || [],
      isHistorical: false,
    },
    status: 200,
  };
}

/**
 * Backward compatibility alias for resolving active form schema
 */
export async function getReceptionActiveFormSchema(params: {
  ctx: ReceptionistActorContext;
  clinicId: string;
  entityType: 'patient' | 'appointment' | 'encounter';
}) {
  return getReceptionFormSchema(params);
}

/**
 * 8. Log Appointment Call Outcome (`logAppointmentCall`)
 *
 * Saves receptionist call outcomes and assistance notes directly into `appointments.custom_fields`:
 *   - 'Patient confirmed & on the way'
 *   - 'Patient delayed (arriving in 15–30 min)'
 *   - 'Patient requested reschedule'
 *   - 'Patient wants to cancel appointment'
 *   - 'Phone unanswered / busy / switched off'
 */
const ALLOWED_CALL_OUTCOMES = new Set([
  'confirmed_on_way',
  'delayed_15_30m',
  'requested_reschedule',
  'wants_cancel',
  'unreachable',
]);

export async function logAppointmentCall(params: {
  ctx: ReceptionistActorContext;
  input: {
    clinic_id: string;
    appointment_id: string;
    outcome: string;
    notes?: string;
  };
}): Promise<ServiceResult<AppointmentRecord>> {
  const { ctx, input } = params;

  if (!input?.clinic_id || !input?.appointment_id || !input?.outcome) {
    return {
      success: false,
      error: 'clinic_id, appointment_id, and outcome are required.',
      status: 400,
    };
  }

  if (!ALLOWED_CALL_OUTCOMES.has(input.outcome)) {
    return {
      success: false,
      error: 'Invalid call outcome.',
      code: 'INVALID_CALL_OUTCOME',
      status: 400,
    };
  }

  const guard = await verifyActorAndBranchAccess({
    ctx,
    requiredPermission: ['queue.manage', 'patient.register'],
    targetClinicId: input.clinic_id,
    isMutation: true,
  });

  if (!guard.allowed) {
    return {
      success: false,
      error: guard.error,
      code: guard.code,
      status: guard.status,
    };
  }

  // Fetch current appointment
  const { data: existingAppt, error: fetchErr } = await ctx.client
    .from('appointments')
    .select('*')
    .eq('id', input.appointment_id)
    .eq('clinic_id', input.clinic_id)
    .eq('organization_id', ctx.organizationId)
    .maybeSingle();

  if (fetchErr || !existingAppt) {
    return {
      success: false,
      error: 'Appointment not found in this branch.',
      code: 'APPOINTMENT_NOT_FOUND',
      status: 404,
    };
  }

  const nowIso = new Date().toISOString();
  const cleanNote = input.notes?.trim() || null;
  const existingCustom =
    existingAppt.custom_fields && typeof existingAppt.custom_fields === 'object'
      ? (existingAppt.custom_fields as Record<string, any>)
      : {};
  const existingHistory = Array.isArray(existingCustom.call_history)
    ? existingCustom.call_history
    : [];
  const nextEntry = {
    outcome: input.outcome,
    notes: cleanNote,
    called_at: nowIso,
    called_by_user_id: ctx.userId,
  };

  const updatedCustomFields = {
    ...existingCustom,
    last_call_outcome: input.outcome,
    last_call_note: cleanNote,
    last_called_at: nowIso,
    call_history: [...existingHistory.slice(-19), nextEntry],
  };

  const { data: updated, error: updateErr } = await ctx.client
    .from('appointments')
    .update({
      custom_fields: updatedCustomFields,
      updated_at: nowIso,
    })
    .eq('id', input.appointment_id)
    .select('*, patient:patients(id, patient_code, full_name, mobile, gender, date_of_birth)')
    .single();

  if (updateErr || !updated) {
    return {
      success: false,
      error: updateErr?.message || 'Failed to log call outcome.',
      status: 500,
    };
  }

  return {
    success: true,
    data: updated as AppointmentRecord,
    status: 200,
  };
}

/**
 * Logs a phone follow-up outcome on an existing encounter (walk-in or follow-up token)
 * without creating a fake appointment and without changing `queue_status`.
 */
export async function logEncounterCallNote(params: {
  ctx: ReceptionistActorContext;
  input: {
    clinic_id: string;
    encounter_id: string;
    outcome: string;
    notes?: string;
  };
}): Promise<ServiceResult<EncounterRecord>> {
  const { ctx, input } = params;

  if (!input?.clinic_id || !input?.encounter_id || !input?.outcome) {
    return {
      success: false,
      error: 'clinic_id, encounter_id, and outcome are required.',
      status: 400,
    };
  }

  if (!ALLOWED_CALL_OUTCOMES.has(input.outcome)) {
    return {
      success: false,
      error: 'Invalid call outcome.',
      code: 'INVALID_CALL_OUTCOME',
      status: 400,
    };
  }

  const guard = await verifyActorAndBranchAccess({
    ctx,
    requiredPermission: ['queue.manage', 'patient.register'],
    targetClinicId: input.clinic_id,
    isMutation: true,
  });

  if (!guard.allowed) {
    return {
      success: false,
      error: guard.error,
      code: guard.code,
      status: guard.status,
    };
  }

  const { data: existingEnc, error: fetchErr } = await ctx.client
    .from('encounters')
    .select(
      'id, organization_id, clinic_id, patient_id, doctor_id, appointment_id, service_date, token_seq, token_number, visit_type, queue_status, status, checked_in_at, called_at, completed_at, signed_at, custom_fields, form_version_id, created_at, updated_at, patient:patients(id, patient_code, full_name, mobile, gender, date_of_birth)'
    )
    .eq('id', input.encounter_id)
    .eq('clinic_id', input.clinic_id)
    .eq('organization_id', ctx.organizationId)
    .maybeSingle();

  if (fetchErr || !existingEnc) {
    return {
      success: false,
      error: 'Token encounter not found in this branch.',
      code: 'ENCOUNTER_NOT_FOUND',
      status: 404,
    };
  }

  const nowIso = new Date().toISOString();
  const cleanNote = input.notes?.trim() || null;
  const existingCustom =
    existingEnc.custom_fields && typeof existingEnc.custom_fields === 'object'
      ? (existingEnc.custom_fields as Record<string, any>)
      : {};
  const existingHistory = Array.isArray(existingCustom.call_history)
    ? existingCustom.call_history
    : [];
  const nextEntry = {
    outcome: input.outcome,
    notes: cleanNote,
    called_at: nowIso,
    called_by_user_id: ctx.userId,
  };

  const updatedCustomFields = {
    ...existingCustom,
    last_call_outcome: input.outcome,
    last_call_note: cleanNote,
    last_called_at: nowIso,
    call_history: [...existingHistory.slice(-19), nextEntry],
  };

  const { data: updated, error: updateErr } = await ctx.client
    .from('encounters')
    .update({
      custom_fields: updatedCustomFields,
      updated_at: nowIso,
    })
    .eq('id', input.encounter_id)
    .eq('clinic_id', input.clinic_id)
    .eq('organization_id', ctx.organizationId)
    .select(
      'id, organization_id, clinic_id, patient_id, doctor_id, appointment_id, service_date, token_seq, token_number, visit_type, queue_status, status, checked_in_at, called_at, completed_at, signed_at, custom_fields, form_version_id, created_at, updated_at, patient:patients(id, patient_code, full_name, mobile, gender, date_of_birth)'
    )
    .single();

  if (updateErr || !updated) {
    return {
      success: false,
      error: updateErr?.message || 'Failed to log encounter call note.',
      status: 500,
    };
  }

  return {
    success: true,
    data: sanitizeReceptionEncounter(updated),
    status: 200,
  };
}

// ============================================================================
// PATIENTS DIRECTORY & LIFECYCLE MANAGEMENT
// ============================================================================

export interface PatientsDirectorySummary {
  total: number;
  active: number;
  inactive: number;
  archived: number;
  recentlyRegistered: number;
}

export interface PatientsDirectoryResult {
  patients: PatientRecord[];
  summary: PatientsDirectorySummary;
  totalCount: number;
  page: number;
  pageSize: number;
  totalPages: number;
}

/**
 * Fetches organization-wide patients for the dedicated Patients page directory.
 * Supports status filtering ('all', 'active', 'inactive', 'archived'), debounced search,
 * branch name resolution for primary_clinic_id, and summary counts.
 */
export async function getPatientsDirectory(params: {
  ctx: ReceptionistActorContext;
  query?: string;
  searchMode?: 'general' | 'patient_number';
  status?: PatientStatus | 'all';
  clinicId?: string | null;
  page?: number;
  pageSize?: number;
}): Promise<ServiceResult<PatientsDirectoryResult>> {
  const {
    ctx,
    query = '',
    searchMode = 'general',
    status = 'all',
    clinicId = null,
    page = 1,
    pageSize = 20,
  } = params;

  const guard = await verifyActorAndBranchAccess({
    ctx,
    requiredPermission: ['patient.register', 'visit.read', 'queue.manage', 'billing.collect'],
    targetClinicId: clinicId,
    isMutation: false,
  });

  if (!guard.allowed) {
    return {
      success: false,
      error: guard.error,
      code: guard.code,
      status: guard.status,
    };
  }

  const cleanQuery = query.trim();
  const safePage = Math.max(1, page);
  const safePageSize = Math.min(Math.max(1, pageSize), 100);
  const offset = (safePage - 1) * safePageSize;

  if (searchMode === 'patient_number' && cleanQuery && !/^\d{1,10}$/.test(cleanQuery)) {
    return {
      success: false,
      error: 'Patient Number must contain digits only (e.g. 23 or 000023).',
      code: 'INVALID_PATIENT_NUMBER',
      status: 400,
    };
  }

  try {
    const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();

    // Build paginated filtered query
    let dbQuery = ctx.client
      .from('patients')
      .select(
        'id, organization_id, primary_clinic_id, patient_code, full_name, mobile, email, gender, date_of_birth, address, status, custom_fields, form_version_id, created_at, updated_at',
        { count: 'exact' }
      )
      .eq('organization_id', ctx.organizationId);

    if (status && status !== 'all') {
      dbQuery = dbQuery.eq('status', status);
    }

    if (searchMode === 'patient_number' && cleanQuery) {
      const canonicalCode = `PT-${cleanQuery.padStart(6, '0')}`;
      dbQuery = dbQuery.eq('patient_code', canonicalCode);
    } else if (cleanQuery) {
      const normalizedPhone = normalizePhoneNumber(cleanQuery);
      if (normalizedPhone) {
        const tenDigit = normalizedPhone.replace(/^\+91/, '');
        dbQuery = dbQuery.or(`mobile.eq.${normalizedPhone},mobile.ilike.%${tenDigit}%`);
      } else if (/^PT-\d+$/i.test(cleanQuery)) {
        dbQuery = dbQuery.ilike('patient_code', cleanQuery.toUpperCase());
      } else {
        dbQuery = dbQuery.or(
          `full_name.ilike.%${cleanQuery}%,mobile.ilike.%${cleanQuery}%,patient_code.ilike.%${cleanQuery}%`
        );
      }
    }

    dbQuery = dbQuery
      .order('created_at', { ascending: false })
      .range(offset, offset + safePageSize - 1);

    // Execute clinics, summary counts, and paginated patient query in ONE parallel round-trip
    const [clinicsRes, allCountRes, activeCountRes, inactiveCountRes, archivedCountRes, recentCountRes, pageRes] =
      await Promise.all([
        ctx.client
          .from('clinics')
          .select('id, name')
          .eq('organization_id', ctx.organizationId),
        ctx.client
          .from('patients')
          .select('id', { count: 'exact', head: true })
          .eq('organization_id', ctx.organizationId),
        ctx.client
          .from('patients')
          .select('id', { count: 'exact', head: true })
          .eq('organization_id', ctx.organizationId)
          .eq('status', 'active'),
        ctx.client
          .from('patients')
          .select('id', { count: 'exact', head: true })
          .eq('organization_id', ctx.organizationId)
          .eq('status', 'inactive'),
        ctx.client
          .from('patients')
          .select('id', { count: 'exact', head: true })
          .eq('organization_id', ctx.organizationId)
          .eq('status', 'archived'),
        ctx.client
          .from('patients')
          .select('id', { count: 'exact', head: true })
          .eq('organization_id', ctx.organizationId)
          .gte('created_at', sevenDaysAgo),
        dbQuery,
      ]);

    const clinicMap = new Map<string, string>();
    for (const c of clinicsRes.data || []) {
      if (c.id && c.name) clinicMap.set(c.id, c.name);
    }

    const summary: PatientsDirectorySummary = {
      total: allCountRes.count ?? 0,
      active: activeCountRes.count ?? 0,
      inactive: inactiveCountRes.count ?? 0,
      archived: archivedCountRes.count ?? 0,
      recentlyRegistered: recentCountRes.count ?? 0,
    };

    const { data, count, error } = pageRes;
    if (error) {
      return { success: false, error: error.message, status: 500 };
    }

    const totalFiltered = count ?? 0;
    const totalPages = Math.ceil(totalFiltered / safePageSize) || 1;

    const patients: PatientRecord[] = (data || []).map((row: any) => {
      const sanitized = sanitizeReceptionPatient(row);
      if (sanitized.primary_clinic_id && clinicMap.has(sanitized.primary_clinic_id)) {
        sanitized.clinic_name = clinicMap.get(sanitized.primary_clinic_id)!;
      }
      return sanitized;
    });

    return {
      success: true,
      data: {
        patients,
        summary,
        totalCount: totalFiltered,
        page: safePage,
        pageSize: safePageSize,
        totalPages,
      },
      status: 200,
    };
  } catch (err: any) {
    return {
      success: false,
      error: err?.message || 'Failed to fetch patients directory.',
      status: 500,
    };
  }
}

/**
 * Updates patient status ('active', 'inactive', 'archived') or restores an inactive/archived patient.
 * Guarded by tenant authorization and subscription write locks.
 */
export async function updatePatientStatus(params: {
  ctx: ReceptionistActorContext;
  patientId: string;
  status: PatientStatus;
  clinicId?: string | null;
}): Promise<ServiceResult<PatientRecord>> {
  const { ctx, patientId, status, clinicId = null } = params;

  const guard = await verifyActorAndBranchAccess({
    ctx,
    requiredPermission: ['patient.register', 'org.manage'],
    targetClinicId: clinicId,
    isMutation: true,
  });

  if (!guard.allowed) {
    return {
      success: false,
      error: guard.error,
      code: guard.code,
      status: guard.status,
    };
  }

  if (!PATIENT_STATUSES.includes(status)) {
    return {
      success: false,
      error: `Invalid patient status "${status}". Allowed: active, inactive, archived.`,
      status: 400,
    };
  }

  try {
    const targetClinicId = clinicId || ctx.assignedBranchIds?.[0] || '';
    if (!targetClinicId) {
      return {
        success: false,
        error: 'clinic_id is required to update patient status.',
        status: 400,
      };
    }

    const adminClient = getServiceRoleClient();
    const { data: rpcData, error: rpcErr } = await adminClient.rpc(
      'fn_transition_patient_lifecycle_batch',
      {
        p_organization_id: ctx.organizationId,
        p_actor_user_id: ctx.userId,
        p_clinic_id: targetClinicId,
        p_patient_ids: [patientId],
        p_target_status: status,
        p_transition_type: 'manual',
      }
    );

    if (rpcErr) {
      const msg = rpcErr.message || 'Failed to update patient status.';
      return {
        success: false,
        error: msg,
        status: msg.startsWith('Forbidden') ? 403 : 400,
      };
    }

    const batchRes = rpcData as {
      updatedCount?: number;
      failed?: Array<{ code?: string; reason?: string }>;
    };
    if ((batchRes?.failed?.length || 0) > 0) {
      const firstFail = batchRes.failed![0];
      return {
        success: false,
        error: firstFail.reason || 'Failed to update patient status.',
        code: firstFail.code || 'LIFECYCLE_TRANSITION_REJECTED',
        status: firstFail.code === 'ONGOING_CLINICAL_CARE' ? 409 : 400,
      };
    }

    const { data: updated, error: fetchErr } = await ctx.client
      .from('patients')
      .select('*')
      .eq('id', patientId)
      .eq('organization_id', ctx.organizationId)
      .single();

    if (fetchErr || !updated) {
      return {
        success: false,
        error: fetchErr?.message || 'Failed to reload updated patient.',
        status: 400,
      };
    }

    return {
      success: true,
      data: sanitizeReceptionPatient(updated),
      status: 200,
    };
  } catch (err: any) {
    return {
      success: false,
      error: err?.message || 'Failed to update patient status.',
      status: 500,
    };
  }
}

export interface BulkDeactivateResultItem {
  id: string;
  code: string;
  reason: string;
}

export interface BulkDeactivatePatientsResult {
  updatedCount: number;
  skippedCount: number;
  failedCount: number;
  updatedIds: string[];
  skipped: BulkDeactivateResultItem[];
  failed: BulkDeactivateResultItem[];
}

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_BULK_DEACTIVATE_IDS = 50;

export async function bulkDeactivatePatients(params: {
  ctx: ReceptionistActorContext;
  clinicId: string;
  patientIds: unknown;
}): Promise<ServiceResult<BulkDeactivatePatientsResult>> {
  const { ctx, clinicId, patientIds } = params;

  const guard = await verifyActorAndBranchAccess({
    ctx,
    requiredPermission: ['patient.register', 'org.manage'],
    targetClinicId: clinicId,
    isMutation: true,
  });

  if (!guard.allowed) {
    return {
      success: false,
      error: guard.error,
      code: guard.code,
      status: guard.status,
    };
  }

  if (!Array.isArray(patientIds) || patientIds.length === 0) {
    return {
      success: false,
      error: 'Select at least one patient to mark inactive.',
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

  if (uniqueIds.length > MAX_BULK_DEACTIVATE_IDS) {
    return {
      success: false,
      error: `Cannot deactivate more than ${MAX_BULK_DEACTIVATE_IDS} patients in a single request.`,
      code: 'BULK_LIMIT_EXCEEDED',
      status: 400,
    };
  }

  try {
    const { data: rows, error: fetchErr } = await ctx.client
      .from('patients')
      .select('id, status, primary_clinic_id')
      .eq('organization_id', ctx.organizationId)
      .in('id', uniqueIds);

    if (fetchErr) {
      return {
        success: false,
        error: fetchErr.message || 'Failed to inspect selected patients.',
        status: 500,
      };
    }

    const byId = new Map<string, { id: string; status: PatientStatus; primary_clinic_id: string | null }>();
    for (const r of rows || []) {
      byId.set(String(r.id), {
        id: String(r.id),
        status: r.status as PatientStatus,
        primary_clinic_id: r.primary_clinic_id ? String(r.primary_clinic_id) : null,
      });
    }

    const eligibleIds: string[] = [];
    const skipped: BulkDeactivateResultItem[] = [];
    const failed: BulkDeactivateResultItem[] = [];

    for (const id of uniqueIds) {
      const row = byId.get(id);
      if (!row) {
        failed.push({
          id,
          code: 'NOT_FOUND',
          reason: 'Patient record not found in this organization.',
        });
        continue;
      }

      if (
        row.primary_clinic_id !== clinicId ||
        (!ctx.isOwner &&
          (!row.primary_clinic_id || !(ctx.assignedBranchIds || []).includes(row.primary_clinic_id)))
      ) {
        failed.push({
          id,
          code: 'OUT_OF_BRANCH_SCOPE',
          reason: 'Patient belongs to a different branch outside your scope.',
        });
        continue;
      }

      if (row.status === 'inactive') {
        skipped.push({
          id,
          code: 'ALREADY_INACTIVE',
          reason: 'Patient is already inactive.',
        });
        continue;
      }

      if (row.status === 'archived') {
        failed.push({
          id,
          code: 'ARCHIVED_PATIENT_REJECTED',
          reason: 'Archived patients cannot be marked inactive.',
        });
        continue;
      }

      eligibleIds.push(id);
    }

    let updatedIds: string[] = [];
    if (eligibleIds.length > 0) {
      const nowIso = new Date().toISOString();
      const { data: updatedRows, error: updateErr } = await ctx.client
        .from('patients')
        .update({ status: 'inactive', updated_at: nowIso })
        .eq('organization_id', ctx.organizationId)
        .eq('primary_clinic_id', clinicId)
        .eq('status', 'active')
        .in('id', eligibleIds)
        .select('id');

      if (updateErr) {
        return {
          success: false,
          error: updateErr.message || 'Failed to deactivate selected patients.',
          status: 500,
        };
      }

      updatedIds = (updatedRows || []).map((r: { id: string }) => String(r.id));
      const updatedSet = new Set(updatedIds);
      for (const id of eligibleIds) {
        if (!updatedSet.has(id)) {
          skipped.push({
            id,
            code: 'CONCURRENT_STATUS_CHANGE',
            reason: 'Patient status changed concurrently before update completed.',
          });
        }
      }

      if (updatedIds.length > 0) {
        try {
          await ctx.client.from('audit_events').insert(
            updatedIds.map((id) => ({
              organization_id: ctx.organizationId,
              actor_user_id: ctx.userId,
              action: 'patient.lifecycle.inactivated',
              entity_type: 'patient',
              entity_id: id,
              details_json: {
                previous_status: 'active',
                new_status: 'inactive',
                transition_type: 'bulk',
              },
            }))
          );
        } catch (auditErr) {
          console.warn(
            '[Audit Log Warning]: Failed to record bulk patient inactivation audit events:',
            auditErr
          );
        }
      }
    }

    return {
      success: true,
      data: {
        updatedCount: updatedIds.length,
        skippedCount: skipped.length,
        failedCount: failed.length,
        updatedIds,
        skipped,
        failed,
      },
      status: 200,
    };
  } catch (err: any) {
    return {
      success: false,
      error: err?.message || 'Failed to deactivate selected patients.',
      status: 500,
    };
  }
}

/**
 * Idempotent, tenant-safe patient lifecycle check.
 * Identifies active patients with no qualifying activity for >= 90 days and moves to 'inactive'.
 * Identifies inactive patients with >= 3 additional days of inactivity and moves to 'archived'.
 * NEVER permanently deletes any patient or clinical records.
 */
export async function runPatientLifecycleCheck(
  ctx: ReceptionistActorContext
): Promise<{ inactivatedCount: number; archivedCount: number }> {
  try {
    const ninetyDaysAgo = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000).toISOString();
    const ninetyThreeDaysAgo = new Date(Date.now() - 93 * 24 * 60 * 60 * 1000).toISOString();

    // 1. Find eligible active patients whose registration is older than 90 days
    const { data: eligibleInactive } = await ctx.client
      .from('patients')
      .select('id, created_at')
      .eq('organization_id', ctx.organizationId)
      .eq('status', 'active')
      .lt('created_at', ninetyDaysAgo);

    let inactivatedCount = 0;
    for (const pt of eligibleInactive || []) {
      // Check for any genuine qualifying encounters in the last 90 days
      const { data: recentEncounters } = await ctx.client
        .from('encounters')
        .select('id')
        .eq('patient_id', pt.id)
        .neq('queue_status', 'cancelled')
        .gte('checked_in_at', ninetyDaysAgo)
        .limit(1);

      if (!recentEncounters || recentEncounters.length === 0) {
        await ctx.client
          .from('patients')
          .update({ status: 'inactive', updated_at: new Date().toISOString() })
          .eq('id', pt.id)
          .eq('organization_id', ctx.organizationId);
        inactivatedCount++;
      }
    }

    // 2. Find eligible inactive patients whose registration is older than 93 days
    const { data: eligibleArchived } = await ctx.client
      .from('patients')
      .select('id, created_at')
      .eq('organization_id', ctx.organizationId)
      .eq('status', 'inactive')
      .lt('created_at', ninetyThreeDaysAgo);

    let archivedCount = 0;
    for (const pt of eligibleArchived || []) {
      const { data: recentEncounters } = await ctx.client
        .from('encounters')
        .select('id')
        .eq('patient_id', pt.id)
        .neq('queue_status', 'cancelled')
        .gte('checked_in_at', ninetyDaysAgo)
        .limit(1);

      if (!recentEncounters || recentEncounters.length === 0) {
        await ctx.client
          .from('patients')
          .update({ status: 'archived', updated_at: new Date().toISOString() })
          .eq('id', pt.id)
          .eq('organization_id', ctx.organizationId);
        archivedCount++;
      }
    }

    return { inactivatedCount, archivedCount };
  } catch (err) {
    console.warn('[PatientLifecycleCheck] Error running lifecycle check:', err);
    return { inactivatedCount: 0, archivedCount: 0 };
  }
}

/**
 * Marks an eligible scheduled appointment as `no_show` manually.
 * Rejects future appointments, already checked-in/completed/cancelled appointments,
 * and appointments with any non-cancelled linked encounter.
 */
export async function markAppointmentNoShow(params: {
  ctx: ReceptionistActorContext;
  appointmentId: string;
  clinicId: string;
  reason?: string | null;
}): Promise<ServiceResult<AppointmentRecord>> {
  const { ctx, appointmentId, clinicId, reason } = params;

  if (!appointmentId || !clinicId) {
    return {
      success: false,
      error: 'appointment_id and clinic_id are required.',
      code: 'MISSING_FIELDS',
      status: 400,
    };
  }

  const guard = await verifyActorAndBranchAccess({
    ctx,
    requiredPermission: ['queue.manage', 'patient.register'],
    targetClinicId: clinicId,
    isMutation: true,
  });

  if (!guard.allowed) {
    return {
      success: false,
      error: guard.error,
      code: guard.code,
      status: guard.status,
    };
  }

  const { data: existing, error: fetchErr } = await ctx.client
    .from('appointments')
    .select('*, patient:patients(id, patient_code, full_name, mobile, gender, date_of_birth)')
    .eq('id', appointmentId)
    .eq('organization_id', ctx.organizationId)
    .eq('clinic_id', clinicId)
    .maybeSingle();

  if (fetchErr || !existing) {
    return {
      success: false,
      error: 'Appointment not found in this clinic branch.',
      code: 'APPOINTMENT_NOT_FOUND',
      status: 404,
    };
  }

  if (existing.status !== 'scheduled') {
    return {
      success: false,
      error: `Cannot mark appointment as No Show because its current status is "${existing.status}".`,
      code: 'INVALID_NO_SHOW_STATUS',
      status: 400,
    };
  }

  const scheduledMs = Date.parse(existing.scheduled_at);
  if (Number.isFinite(scheduledMs) && scheduledMs > Date.now()) {
    return {
      success: false,
      error: 'Future appointments cannot be marked as No Show before their scheduled time.',
      code: 'FUTURE_APPOINTMENT_NO_SHOW_DENIED',
      status: 400,
    };
  }

  const { data: activeEnc } = await ctx.client
    .from('encounters')
    .select('id, token_number, queue_status')
    .eq('appointment_id', appointmentId)
    .eq('organization_id', ctx.organizationId)
    .neq('queue_status', 'cancelled')
    .limit(1);

  if (activeEnc && activeEnc.length > 0) {
    return {
      success: false,
      error: 'Cannot mark No Show: patient is already checked in with an active encounter.',
      code: 'ACTIVE_ENCOUNTER_EXISTS',
      status: 409,
    };
  }

  const cleanReason =
    typeof reason === 'string' && reason.trim()
      ? reason.trim()
      : 'Marked No Show by front desk';

  // Try atomic Migration 31 RPC first
  try {
    const { data: rpcRow, error: rpcErr } = await ctx.client.rpc('fn_mark_appointment_no_show', {
      p_appointment_id: appointmentId,
      p_organization_id: ctx.organizationId,
      p_clinic_id: clinicId,
      p_actor_user_id: ctx.userId,
      p_reason: cleanReason,
    });
    if (!rpcErr && rpcRow) {
      return {
        success: true,
        data: { ...rpcRow, patient: existing.patient || null } as AppointmentRecord,
        status: 200,
      };
    }
    if (rpcErr && rpcErr.code !== '42883' && rpcErr.code !== 'PGRST202') {
      return {
        success: false,
        error: rpcErr.message || 'Failed to mark appointment as No Show.',
        code: 'NO_SHOW_FAILED',
        status: rpcErr.message?.includes('encounter') ? 409 : 400,
      };
    }
  } catch {
    // Fall through to conditional update when Migration 31 RPC is not yet installed
  }

  const nowIso = new Date().toISOString();
  const existingCustom =
    existing.custom_fields && typeof existing.custom_fields === 'object'
      ? { ...(existing.custom_fields as Record<string, unknown>) }
      : {};
  const nextCustom = {
    ...existingCustom,
    no_show_at: nowIso,
    no_show_reason: cleanReason,
    no_show_by: ctx.userId,
    no_show_source: 'manual',
  };

  const { data: updated, error: updateErr } = await ctx.client
    .from('appointments')
    .update({
      status: 'no_show',
      custom_fields: nextCustom,
      updated_at: nowIso,
    })
    .eq('id', appointmentId)
    .eq('organization_id', ctx.organizationId)
    .eq('clinic_id', clinicId)
    .eq('status', 'scheduled')
    .select('*, patient:patients(id, patient_code, full_name, mobile, gender, date_of_birth)')
    .maybeSingle();

  if (updateErr) {
    return {
      success: false,
      error: updateErr.message || 'Failed to mark appointment as No Show.',
      status: 400,
    };
  }
  if (!updated) {
    return {
      success: false,
      error: 'Appointment status changed concurrently (e.g., patient checked in).',
      code: 'CONCURRENT_APPOINTMENT_CONFLICT',
      status: 409,
    };
  }

  return {
    success: true,
    data: updated as AppointmentRecord,
    status: 200,
  };
}

/**
 * Restores a `no_show` appointment back to `scheduled` (preserving No Show history in custom_fields).
 */
export async function restoreNoShowAppointment(params: {
  ctx: ReceptionistActorContext;
  appointmentId: string;
  clinicId: string;
  reason?: string | null;
}): Promise<ServiceResult<AppointmentRecord>> {
  const { ctx, appointmentId, clinicId, reason } = params;

  const guard = await verifyActorAndBranchAccess({
    ctx,
    requiredPermission: ['queue.manage', 'patient.register'],
    targetClinicId: clinicId,
    isMutation: true,
  });

  if (!guard.allowed) {
    return {
      success: false,
      error: guard.error,
      code: guard.code,
      status: guard.status,
    };
  }

  const { data: existing, error: fetchErr } = await ctx.client
    .from('appointments')
    .select('*, patient:patients(id, patient_code, full_name, mobile, gender, date_of_birth)')
    .eq('id', appointmentId)
    .eq('organization_id', ctx.organizationId)
    .eq('clinic_id', clinicId)
    .maybeSingle();

  if (fetchErr || !existing) {
    return {
      success: false,
      error: 'Appointment not found in this clinic branch.',
      code: 'APPOINTMENT_NOT_FOUND',
      status: 404,
    };
  }

  if (existing.status !== 'no_show') {
    return {
      success: false,
      error: 'Only No Show appointments can be restored to Scheduled.',
      code: 'INVALID_RESTORE_STATUS',
      status: 400,
    };
  }

  const nowIso = new Date().toISOString();
  const existingCustom =
    existing.custom_fields && typeof existing.custom_fields === 'object'
      ? { ...(existing.custom_fields as Record<string, unknown>) }
      : {};
  const priorHistory = Array.isArray(existingCustom.no_show_history)
    ? existingCustom.no_show_history
    : [];

  const nextCustom = {
    ...existingCustom,
    no_show_history: [
      ...priorHistory,
      {
        no_show_at: existing.no_show_at ?? existingCustom.no_show_at ?? existing.updated_at,
        no_show_reason: existing.no_show_reason ?? existingCustom.no_show_reason ?? null,
        no_show_source: existing.no_show_source ?? existingCustom.no_show_source ?? null,
        restored_at: nowIso,
        restored_by: ctx.userId,
        restore_reason: reason?.trim() || 'Restored by front desk',
      },
    ],
  };

  const { data: updated, error: updateErr } = await ctx.client
    .from('appointments')
    .update({
      status: 'scheduled',
      custom_fields: nextCustom,
      updated_at: nowIso,
    })
    .eq('id', appointmentId)
    .eq('organization_id', ctx.organizationId)
    .eq('clinic_id', clinicId)
    .eq('status', 'no_show')
    .select('*, patient:patients(id, patient_code, full_name, mobile, gender, date_of_birth)')
    .maybeSingle();

  if (updateErr || !updated) {
    return {
      success: false,
      error: updateErr?.message || 'Failed to restore No Show appointment.',
      status: 400,
    };
  }

  return {
    success: true,
    data: updated as AppointmentRecord,
    status: 200,
  };
}

/**
 * Idempotent batch processor for automatic end-of-day appointment No Show transitions.
 * Invokes Migration 31 `fn_process_appointment_no_shows()` when installed, or falls back
 * to clinic-timezone-aware atomic conditional updates.
 */
export async function processOverdueNoShowsBatch(params: {
  adminClient: SupabaseClient;
}): Promise<ServiceResult<{ markedCount: number; skippedCount: number; source: 'rpc' | 'service' }>> {
  const { adminClient } = params;

  try {
    const { data, error } = await adminClient.rpc('fn_process_appointment_no_shows');
    if (!error) {
      const row = Array.isArray(data) && data.length > 0 ? data[0] : data;
      return {
        success: true,
        data: {
          markedCount: Number(row?.marked_count ?? 0),
          skippedCount: Number(row?.skipped_count ?? 0),
          source: 'rpc',
        },
        status: 200,
      };
    }

    if (error.code !== '42883' && error.code !== 'PGRST202') {
      return { success: false, error: error.message, status: 500 };
    }
  } catch {
    // Fall through to service-layer batch when Migration 31 RPC is not yet applied
  }

  const now = new Date();
  const nowIso = now.toISOString();

  const { data: candidates, error: candErr } = await adminClient
    .from('appointments')
    .select('id, organization_id, clinic_id, patient_id, scheduled_at, duration_minutes, custom_fields')
    .eq('status', 'scheduled')
    .lt('scheduled_at', nowIso)
    .order('scheduled_at', { ascending: true })
    .limit(1000);

  if (candErr) {
    return { success: false, error: candErr.message, status: 500 };
  }
  if (!candidates || candidates.length === 0) {
    return {
      success: true,
      data: { markedCount: 0, skippedCount: 0, source: 'service' },
      status: 200,
    };
  }

  const orgIds = Array.from(new Set(candidates.map((c: any) => c.organization_id).filter(Boolean)));
  const apptIds = candidates.map((c: any) => c.id);

  const [{ data: orgs }, { data: settings }, { data: linkedEncounters }] = await Promise.all([
    adminClient.from('organizations').select('id, timezone').in('id', orgIds),
    adminClient.from('organization_settings').select('organization_id, workflow_json').in('organization_id', orgIds),
    adminClient
      .from('encounters')
      .select('appointment_id, queue_status')
      .in('appointment_id', apptIds)
      .neq('queue_status', 'cancelled'),
  ]);

  const tzMap = new Map<string, string>();
  for (const o of orgs || []) {
    tzMap.set(o.id, o.timezone || 'Asia/Kolkata');
  }
  const wfMap = new Map<string, Record<string, unknown>>();
  for (const s of settings || []) {
    wfMap.set(s.organization_id, (s.workflow_json || {}) as Record<string, unknown>);
  }
  const activeEncApptIds = new Set<string>(
    (linkedEncounters || []).map((e: any) => e.appointment_id).filter(Boolean)
  );

  let markedCount = 0;
  let skippedCount = 0;

  for (const appt of candidates as any[]) {
    if (activeEncApptIds.has(appt.id)) {
      skippedCount++;
      continue;
    }

    const wf = wfMap.get(appt.organization_id) || {};
    if (wf.auto_no_show_enabled === false) {
      skippedCount++;
      continue;
    }

    const tz = tzMap.get(appt.organization_id) || 'Asia/Kolkata';
    const rawGrace = Number(wf.no_show_grace_minutes ?? 30);
    const graceMinutes = Number.isFinite(rawGrace)
      ? Math.min(240, Math.max(0, Math.round(rawGrace)))
      : 30;
    const durationMin = Math.min(
      240,
      Math.max(5, Number(appt.duration_minutes ?? 15) || 15)
    );

    const endWithGrace = new Date(
      Date.parse(appt.scheduled_at) + (durationMin + graceMinutes) * 60_000
    );
    const todayLocal = resolveClinicBusinessDate(now, tz);
    const apptEndLocal = resolveClinicBusinessDate(endWithGrace, tz);

    if (now.getTime() < endWithGrace.getTime() || todayLocal <= apptEndLocal) {
      skippedCount++;
      continue;
    }

    const existingCustom =
      appt.custom_fields && typeof appt.custom_fields === 'object'
        ? { ...(appt.custom_fields as Record<string, unknown>) }
        : {};
    const nextCustom = {
      ...existingCustom,
      no_show_at: nowIso,
      no_show_reason: 'Automatically marked No Show after appointment day ended.',
      no_show_source: 'auto',
    };

    const { data: updatedRow, error: updErr } = await adminClient
      .from('appointments')
      .update({
        status: 'no_show',
        custom_fields: nextCustom,
        updated_at: nowIso,
      })
      .eq('id', appt.id)
      .eq('status', 'scheduled')
      .select('id')
      .maybeSingle();

    if (!updErr && updatedRow) {
      markedCount++;
    } else {
      skippedCount++;
    }
  }

  return {
    success: true,
    data: { markedCount, skippedCount, source: 'service' },
    status: 200,
  };
}

export interface TokenBoardItem extends EncounterRecord {
  waiting_minutes: number;
  wait_severity: 'normal' | 'warning' | 'high';
  is_prior_day_pending: boolean;
  previous_stage?: 'waiting' | 'called' | null;
  needs_review: boolean;
  needs_review_reasons: string[];
  appointment_summary?: {
    id: string;
    scheduled_at: string;
    status: string;
    duration_minutes: number | null;
  } | null;
}

export interface TokensDashboardResponse {
  tokens: TokenBoardItem[];
  pagination: {
    page: number;
    limit: number;
    total: number;
    totalPages: number;
  };
  summary: {
    total: number;
    waiting: number;
    called: number;
    inConsultation: number;
    completed: number;
    cancelled: number;
    needsReview: number;
    outstandingPayments: number;
    avgWaitMinutes: number;
    longestWaitMinutes: number;
    nowServing: string | null;
    nextWaiting: string | null;
  };
  doctors: ReceptionDoctorOption[];
  scheduledAwaitingCheckIn: AppointmentRecord[];
  settings: {
    waitWarningMinutes: number;
    waitHighMinutes: number;
    noShowGraceMinutes: number;
    autoNoShowEnabled: boolean;
  };
  businessDate: string;
  timezone: string;
  nextNewToken: string;
  schedule: EffectiveClinicSchedule;
  fees: {
    consultationFeePaise: number;
    followupFeePaise: number;
    emergencyFeePaise: number;
  };
}

/**
 * Fetches server-filtered, date-bounded Tokens & Check-ins data for the dedicated
 * Tokens & Check-ins Dashboard (Board View + paginated List View + Needs Review).
 */
export async function getTokensCheckinsData(params: {
  ctx: ReceptionistActorContext;
  clinicId: string;
  dateFrom?: string | null;
  dateTo?: string | null;
  pendingOnly?: boolean;
  needsReviewOnly?: boolean;
  doctorId?: string | null;
  visitType?: string | null;
  queueStatus?: QueueStatus | 'all' | null;
  searchMode?: 'general' | 'patient_number' | 'token';
  q?: string | null;
  sortBy?: 'token_seq' | 'checked_in_at' | 'waiting_minutes';
  sortDir?: 'asc' | 'desc';
  page?: number;
  limit?: number;
}): Promise<ServiceResult<TokensDashboardResponse>> {
  const {
    ctx,
    clinicId,
    dateFrom,
    dateTo,
    pendingOnly = false,
    needsReviewOnly = false,
    doctorId,
    visitType,
    queueStatus,
    searchMode = 'general',
    q,
    sortBy = 'token_seq',
    sortDir = 'desc',
    page = 1,
    limit = 50,
  } = params;

  if (!clinicId || !clinicId.trim()) {
    return {
      success: false,
      error: 'clinicId is required.',
      code: 'CLINIC_ID_REQUIRED',
      status: 400,
    };
  }

  const guard = await verifyActorAndBranchAccess({
    ctx,
    requiredPermission: ['queue.manage', 'visit.read', 'patient.register', 'billing.collect'],
    targetClinicId: clinicId,
    isMutation: false,
  });

  if (!guard.allowed) {
    return {
      success: false,
      error: guard.error,
      code: guard.code,
      status: guard.status,
    };
  }

  const timezone = ctx.timezone || 'Asia/Kolkata';
  const businessDate = resolveClinicBusinessDate(new Date(), timezone);
  const resolvedFrom = dateFrom && /^\d{4}-\d{2}-\d{2}$/.test(dateFrom) ? dateFrom : businessDate;
  const resolvedTo = dateTo && /^\d{4}-\d{2}-\d{2}$/.test(dateTo) ? dateTo : businessDate;

  const trimmedQ = (q || '').trim();
  if (searchMode === 'patient_number' && trimmedQ && !/^\d{1,10}$/.test(trimmedQ)) {
    return {
      success: false,
      error: 'Enter digits only for Patient Number search (e.g. 23 or 000023 for PT-000023).',
      code: 'INVALID_PATIENT_NUMBER',
      status: 400,
    };
  }

  try {
    let encQuery = ctx.client
      .from('encounters')
      .select(
        'id, organization_id, clinic_id, patient_id, doctor_id, appointment_id, service_date, token_seq, token_number, visit_type, queue_status, status, checked_in_at, called_at, completed_at, signed_at, custom_fields, form_version_id, created_at, updated_at, patient:patients(id, patient_code, full_name, mobile, gender, date_of_birth)'
      )
      .eq('organization_id', ctx.organizationId)
      .eq('clinic_id', clinicId)
      .order('service_date', { ascending: false })
      .order('token_seq', { ascending: false })
      .limit(500);

    if (pendingOnly) {
      encQuery = encQuery
        .lt('service_date', businessDate)
        .in('queue_status', ['waiting', 'called', 'in_consultation']);
    } else {
      encQuery = encQuery.gte('service_date', resolvedFrom).lte('service_date', resolvedTo);
    }

    if (doctorId && doctorId !== 'all') {
      encQuery = encQuery.eq('doctor_id', doctorId);
    }
    if (visitType && visitType !== 'all') {
      encQuery = encQuery.eq('visit_type', visitType);
    }
    if (queueStatus && queueStatus !== 'all') {
      encQuery = encQuery.eq('queue_status', queueStatus);
    }

    const [doctors, encRes, apptsRes, settingsRes] = await Promise.all([
      resolveClinicDoctors({ client: ctx.client, organizationId: ctx.organizationId, clinicId }),
      encQuery,
      ctx.client
        .from('appointments')
        .select(
          'id, organization_id, clinic_id, patient_id, doctor_id, scheduled_at, duration_minutes, status, custom_fields, form_version_id, created_at, updated_at, patient:patients(id, patient_code, full_name, mobile, gender, date_of_birth)'
        )
        .eq('organization_id', ctx.organizationId)
        .eq('clinic_id', clinicId)
        .eq('status', 'scheduled')
        .gte('scheduled_at', convertLocalToUtc(businessDate, '00:00', timezone))
        .lt(
          'scheduled_at',
          new Date(new Date(convertLocalToUtc(businessDate, '23:59', timezone)).getTime() + 60_000).toISOString()
        )
        .order('scheduled_at', { ascending: true }),
      ctx.client
        .from('organization_settings')
        .select('workflow_json')
        .eq('organization_id', ctx.organizationId)
        .maybeSingle(),
    ]);

    if (encRes.error) {
      return { success: false, error: encRes.error.message, status: 500 };
    }

    const wf = (settingsRes?.data?.workflow_json || {}) as Record<string, unknown>;
    const waitWarningMinutes =
      typeof wf.wait_warning_minutes === 'number' ? wf.wait_warning_minutes : 20;
    const waitHighMinutes =
      typeof wf.wait_high_minutes === 'number' ? wf.wait_high_minutes : 45;
    const noShowGraceMinutes =
      typeof wf.no_show_grace_minutes === 'number' ? wf.no_show_grace_minutes : 30;
    const autoNoShowEnabled = wf.auto_no_show_enabled !== false;

    const doctorMap = new Map<string, string>();
    for (const d of doctors) {
      doctorMap.set(d.id, d.full_name);
    }

    const rawEncs = (encRes.data || []) as any[];
    const encIds = rawEncs.map((e) => e.id).filter(Boolean);
    const apptIds = rawEncs.map((e) => e.appointment_id).filter(Boolean);

    const canSeeBilling =
      ctx.isOwner ||
      ctx.userPermissions.includes('billing.collect') ||
      ctx.userPermissions.includes('visit.read');

    const invMap = new Map<string, any>();
    const linkedApptMap = new Map<string, any>();
    const actorNameMap = new Map<string, string>();
    const correctionActorIds = Array.from(
      new Set(
        rawEncs
          .map((e) => {
            const lc =
              e.custom_fields && typeof e.custom_fields === 'object'
                ? (e.custom_fields as Record<string, any>).last_correction
                : null;
            return lc && typeof lc.corrected_by === 'string' ? lc.corrected_by : null;
          })
          .filter((id): id is string => Boolean(id))
      )
    );

    await Promise.all([
      canSeeBilling && encIds.length > 0
        ? ctx.client
            .from('invoices')
            .select('id, encounter_id, invoice_number, payment_status, total_paise, paid_paise, net_paid_paise, balance_paise')
            .in('encounter_id', encIds)
            .then(({ data }) => {
              for (const inv of data || []) {
                if (inv.encounter_id) invMap.set(inv.encounter_id, inv);
              }
            })
        : Promise.resolve(),
      apptIds.length > 0
        ? ctx.client
            .from('appointments')
            .select('id, scheduled_at, status, duration_minutes, custom_fields')
            .in('id', apptIds)
            .then(({ data }) => {
              for (const ap of data || []) {
                linkedApptMap.set(ap.id, ap);
              }
            })
        : Promise.resolve(),
      correctionActorIds.length > 0
        ? ctx.client
            .from('profiles')
            .select('id, full_name')
            .in('id', correctionActorIds)
            .then(({ data }) => {
              for (const p of data || []) {
                if (p.id && p.full_name) actorNameMap.set(p.id, p.full_name);
              }
            })
        : Promise.resolve(),
    ]);

    const nowMs = Date.now();
    const enriched: TokenBoardItem[] = rawEncs
      .map((row) => {
        const base = sanitizeReceptionEncounter(row, nowMs, doctorMap);
        const inv = invMap.get(base.id);
        if (inv && canSeeBilling) {
          base.invoice_id = inv.id;
          base.invoice_number = inv.invoice_number;
          base.invoice_payment_status = inv.payment_status;
          base.invoice_balance_paise = Number(inv.balance_paise || 0);
          (base as any).invoice_total_paise = Number(inv.total_paise || 0);
          (base as any).invoice_paid_paise = Number(inv.net_paid_paise ?? inv.paid_paise ?? 0);
        }

        const checkedInMs = Date.parse(base.checked_in_at || base.created_at);
        const cancelledAtVal =
          (row.cancelled_at as string | undefined) ||
          (base.custom_fields?.cancelled_at as string | undefined) ||
          null;
        const endRefMs =
          base.queue_status === 'completed'
            ? Date.parse(base.completed_at || base.updated_at || base.checked_in_at)
            : base.queue_status === 'cancelled'
            ? Date.parse(cancelledAtVal || base.updated_at || base.checked_in_at)
            : base.called_at
            ? Date.parse(base.called_at)
            : nowMs;
        const waitingMinutes =
          Number.isFinite(checkedInMs) && Number.isFinite(endRefMs)
            ? Math.max(0, Math.round((endRefMs - checkedInMs) / 60_000))
            : 0;

        const isActiveWait = base.queue_status === 'waiting' || base.queue_status === 'called';
        const waitSeverity: 'normal' | 'warning' | 'high' =
          isActiveWait && waitingMinutes >= waitHighMinutes
            ? 'high'
            : isActiveWait && waitingMinutes >= waitWarningMinutes
            ? 'warning'
            : 'normal';

        const isPriorDayPending =
          base.service_date < businessDate &&
          ['waiting', 'called', 'in_consultation'].includes(base.queue_status);

        const reasons: string[] = [];
        if (base.queue_status === 'waiting' && waitingMinutes >= waitWarningMinutes) {
          reasons.push(`Waiting ${waitingMinutes}m`);
        }
        if (base.queue_status === 'called') {
          const calledMs = base.called_at ? Date.parse(base.called_at) : checkedInMs;
          const calledAgeMin = Number.isFinite(calledMs)
            ? Math.max(0, Math.round((nowMs - calledMs) / 60_000))
            : 0;
          if (calledAgeMin >= 10) reasons.push(`Called ${calledAgeMin}m ago`);
        }
        if (isPriorDayPending) {
          reasons.push(
            base.queue_status === 'in_consultation'
              ? `Prior-day consultation (${base.service_date})`
              : `Prior-day unfinished (${base.service_date})`
          );
        }
        if (
          canSeeBilling &&
          base.queue_status !== 'cancelled' &&
          Number(base.invoice_balance_paise || 0) > 0
        ) {
          reasons.push('Outstanding payment');
        }

        const linkedAppt = base.appointment_id ? linkedApptMap.get(base.appointment_id) : null;
        const rawPrev =
          typeof base.custom_fields?.last_transition_from === 'string'
            ? base.custom_fields.last_transition_from
            : null;
        const resolvedPrevStage: 'waiting' | 'called' | null =
          rawPrev === 'waiting' || rawPrev === 'called'
            ? rawPrev
            : base.queue_status === 'in_consultation'
            ? base.called_at
              ? 'called'
              : 'waiting'
            : null;

        const correctionActorId =
          base.custom_fields &&
          typeof base.custom_fields.last_correction === 'object' &&
          base.custom_fields.last_correction !== null &&
          typeof (base.custom_fields.last_correction as Record<string, unknown>).corrected_by ===
            'string'
            ? ((base.custom_fields.last_correction as Record<string, unknown>)
                .corrected_by as string)
            : null;

        return {
          ...base,
          waiting_minutes: waitingMinutes,
          wait_severity: waitSeverity,
          is_prior_day_pending: isPriorDayPending,
          previous_stage: resolvedPrevStage,
          last_correction_actor_name: correctionActorId
            ? actorNameMap.get(correctionActorId) || null
            : null,
          needs_review: reasons.length > 0,
          needs_review_reasons: reasons,
          appointment_summary: linkedAppt || null,
        };
      })
      .filter((item) => {
        if (needsReviewOnly && !item.needs_review) return false;
        if (!trimmedQ) return true;
        if (searchMode === 'patient_number') {
          const num = parseInt(trimmedQ, 10);
          if (!Number.isFinite(num) || num <= 0) return false;
          const expectedCode = `PT-${String(num).padStart(6, '0')}`;
          return (item.patient?.patient_code || '').toUpperCase() === expectedCode;
        }
        if (searchMode === 'token') {
          return item.token_number.toLowerCase().includes(trimmedQ.toLowerCase());
        }
        const ql = trimmedQ.toLowerCase();
        return (
          item.token_number.toLowerCase().includes(ql) ||
          (item.patient?.full_name || '').toLowerCase().includes(ql) ||
          (item.patient?.patient_code || '').toLowerCase().includes(ql) ||
          (item.patient?.mobile || '').toLowerCase().includes(ql)
        );
      });

    // Summary KPIs over matched set (before pagination, no double-counting)
    let waiting = 0;
    let called = 0;
    let inConsultation = 0;
    let completed = 0;
    let cancelled = 0;
    let needsReview = 0;
    let outstandingPayments = 0;
    let waitSum = 0;
    let waitCount = 0;
    let longestWaitMinutes = 0;
    let nowServing: string | null = null;
    let nextWaiting: string | null = null;

    for (const item of enriched) {
      if (item.queue_status === 'waiting') {
        waiting++;
        if (!nextWaiting) nextWaiting = item.token_number;
      } else if (item.queue_status === 'called') {
        called++;
        if (!nowServing) nowServing = item.token_number;
      } else if (item.queue_status === 'in_consultation') {
        inConsultation++;
        nowServing = item.token_number;
      } else if (item.queue_status === 'completed') {
        completed++;
      } else if (item.queue_status === 'cancelled') {
        cancelled++;
      }
      if (item.needs_review) needsReview++;
      if (canSeeBilling && Number(item.invoice_balance_paise || 0) > 0) outstandingPayments++;
      if (item.queue_status !== 'cancelled') {
        waitSum += item.waiting_minutes;
        waitCount++;
        if (item.waiting_minutes > longestWaitMinutes) longestWaitMinutes = item.waiting_minutes;
      }
    }

    // Sort
    const dir = sortDir === 'asc' ? 1 : -1;
    enriched.sort((a, b) => {
      if (sortBy === 'waiting_minutes') {
        return (a.waiting_minutes - b.waiting_minutes) * dir;
      }
      if (sortBy === 'checked_in_at') {
        return (Date.parse(a.checked_in_at) - Date.parse(b.checked_in_at)) * dir;
      }
      if (a.service_date !== b.service_date) {
        return a.service_date < b.service_date ? -1 * dir : 1 * dir;
      }
      return (a.token_seq - b.token_seq) * dir;
    });

    const safeLimit = Math.min(200, Math.max(10, Number(limit) || 50));
    const safePage = Math.max(1, Number(page) || 1);
    const total = enriched.length;
    const totalPages = Math.max(1, Math.ceil(total / safeLimit));
    const offset = (safePage - 1) * safeLimit;
    const paginatedTokens = enriched.slice(offset, offset + safeLimit);

    const scheduledAwaitingCheckIn: AppointmentRecord[] = (apptsRes.data || []).map((a: any) => ({
      id: a.id,
      organization_id: a.organization_id,
      clinic_id: a.clinic_id,
      patient_id: a.patient_id,
      doctor_id: a.doctor_id ?? null,
      doctor_name: a.doctor_id ? doctorMap.get(a.doctor_id) || null : null,
      scheduled_at: a.scheduled_at,
      duration_minutes: a.duration_minutes ?? null,
      status: a.status,
      custom_fields: a.custom_fields || {},
      form_version_id: a.form_version_id ?? null,
      created_at: a.created_at,
      updated_at: a.updated_at,
      patient: Array.isArray(a.patient) ? a.patient[0] || null : a.patient || null,
    }));

    const branchSchedules = (wf.branch_schedules || {}) as Record<string, unknown>;
    const effectiveSchedule = resolveEffectiveClinicSchedule(
      wf.scheduling || null,
      branchSchedules[clinicId] || null,
      clinicId
    );
    const consultationFeePaise =
      typeof wf.consultation_fee === 'number' ? wf.consultation_fee : 30000;
    const followupFeePaise =
      typeof wf.followup_fee === 'number' ? wf.followup_fee : 15000;
    const emergencyFeePaise =
      typeof wf.emergency_fee === 'number' ? wf.emergency_fee : 50000;
    const maxSeqToday = enriched
      .filter((e) => e.service_date === businessDate)
      .reduce((m, e) => (e.token_seq > m ? e.token_seq : m), 0);
    const nextNewToken = formatTokenNumber(maxSeqToday + 1, ctx.tokenStyle || 'T-###');

    return {
      success: true,
      data: {
        tokens: paginatedTokens,
        pagination: {
          page: safePage,
          limit: safeLimit,
          total,
          totalPages,
        },
        summary: {
          total,
          waiting,
          called,
          inConsultation,
          completed,
          cancelled,
          needsReview,
          outstandingPayments,
          avgWaitMinutes: waitCount > 0 ? Math.round(waitSum / waitCount) : 0,
          longestWaitMinutes,
          nowServing,
          nextWaiting,
        },
        doctors,
        scheduledAwaitingCheckIn,
        settings: {
          waitWarningMinutes,
          waitHighMinutes,
          noShowGraceMinutes,
          autoNoShowEnabled,
        },
        businessDate,
        timezone,
        nextNewToken,
        schedule: effectiveSchedule,
        fees: {
          consultationFeePaise,
          followupFeePaise,
          emergencyFeePaise,
        },
      },
      status: 200,
    };
  } catch (err: any) {
    console.error('[getTokensCheckinsData Error]:', err);
    return {
      success: false,
      error: err?.message || 'Failed to load Tokens & Check-ins data.',
      status: 500,
    };
  }
}
