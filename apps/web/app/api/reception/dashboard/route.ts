import { NextRequest, NextResponse } from 'next/server';
import { authorizeRequest, AuthorizeSuccess } from '@/lib/server-auth';
import { PermissionCode } from '@/lib/permissions';
import {
  AppointmentStatus,
  cancelAppointment,
  checkInPatient,
  createAppointment,
  createPatient,
  getReceptionActiveFormSchema,
  getReceptionFormSchema,
  getReceptionDashboardData,
  logAppointmentCall,
  QueueStatus,
  ReceptionistActorContext,
  rescheduleAppointment,
  searchPatient,
  updateEncounterQueueStatus,
  VisitType,
} from '@/lib/services/receptionist-service';
import {
  checkInWithUpfrontBilling,
  type BillingActorContext,
} from '@/lib/services/billing-service';

export const dynamic = 'force-dynamic';

const DASHBOARD_READ_PERMISSIONS: PermissionCode[] = [
  'patient.register',
  'queue.manage',
  'visit.read',
  'billing.collect',
];

/**
 * Resolves the complete `ReceptionistActorContext` (including branch scope IDs,
 * clinic timezone, and token style) from a verified `AuthorizeSuccess` result.
 */
async function buildReceptionistActorContext(
  auth: AuthorizeSuccess
): Promise<{
  ctx: ReceptionistActorContext;
  fallbackClinicId: string | null;
}> {
  const {
    client,
    user,
    membership,
    organizationId,
    entitlements,
    userPermissions,
    isOwner,
    isPrimaryOwner,
    canPrescribe,
  } = auth;

  const [scopesRes, orgRes, settingsRes, clinicsRes] = await Promise.all([
    client
      .from('membership_clinic_scopes')
      .select('clinic_id')
      .eq('membership_id', membership.id),
    client
      .from('organizations')
      .select('timezone')
      .eq('id', organizationId)
      .maybeSingle(),
    client
      .from('organization_settings')
      .select('workflow_json')
      .eq('organization_id', organizationId)
      .maybeSingle(),
    client
      .from('clinics')
      .select('id, code, is_active')
      .eq('organization_id', organizationId)
      .order('created_at', { ascending: true }),
  ]);

  const scopedClinicIds = (scopesRes.data || [])
    .map((r: any) => String(r.clinic_id || ''))
    .filter(Boolean);

  const allOrgClinicIds = (clinicsRes.data || [])
    .map((c: any) => String(c.id || ''))
    .filter(Boolean);

  const assignedBranchIds = isOwner ? allOrgClinicIds : scopedClinicIds;

  const activeClinics = (clinicsRes.data || []).filter(
    (c: any) => c.is_active && (isOwner || scopedClinicIds.includes(c.id))
  );

  const defaultBranch =
    (membership.default_clinic_id &&
    activeClinics.some((c: any) => c.id === membership.default_clinic_id)
      ? membership.default_clinic_id
      : null) ||
    activeClinics.find((c: any) => c.code === 'MAIN')?.id ||
    activeClinics[0]?.id ||
    assignedBranchIds[0] ||
    null;

  const timezone =
    typeof (orgRes.data as any)?.timezone === 'string' &&
    (orgRes.data as any).timezone.trim()
      ? (orgRes.data as any).timezone.trim()
      : 'Asia/Kolkata';

  const workflowJson = ((settingsRes.data as any)?.workflow_json || {}) as Record<
    string,
    any
  >;
  const tokenStyle =
    typeof workflowJson.token_style === 'string' && workflowJson.token_style.trim()
      ? workflowJson.token_style.trim()
      : 'T-###';

  return {
    ctx: {
      client,
      userId: user.id,
      organizationId,
      entitlements,
      userPermissions,
      isOwner,
      isPrimaryOwner,
      canPrescribe,
      assignedBranchIds,
      timezone,
      tokenStyle,
    },
    fallbackClinicId: defaultBranch,
  };
}

/**
 * GET /api/reception/dashboard
 *
 * Modes:
 *   1. Default (`mode=dashboard`): Returns compact operational data (`summary`, `appointments`, `queue`, `doctors`).
 *      Does NOT load custom-field schemas in the initial payload.
 *   2. `mode=search&q=...`: Searches patients by mobile, patient_code, or name (compact identity fields only).
 *   3. `mode=form_schema&entity_type=patient|appointment|encounter`: Resolves active custom-field schema on demand.
 */
export async function GET(request: NextRequest) {
  try {
    const url = new URL(request.url);
    const requestedClinicId = url.searchParams.get('clinic_id')?.trim() || null;
    const mode = (url.searchParams.get('mode') || 'dashboard').trim().toLowerCase();

    const authResult = await authorizeRequest(request, {
      requiredModule: 'reception',
      requiredPermission: DASHBOARD_READ_PERMISSIONS,
      requireAllPermissions: false,
      targetClinicId: requestedClinicId,
    });

    if (!authResult.authorized) {
      return NextResponse.json(
        {
          success: false,
          error: authResult.error,
          code: authResult.code || 'UNAUTHORIZED',
        },
        { status: authResult.status }
      );
    }

    const { ctx, fallbackClinicId } = await buildReceptionistActorContext(authResult);
    const targetClinicId = requestedClinicId || fallbackClinicId;

    if (!targetClinicId) {
      return NextResponse.json(
        {
          success: false,
          error: 'No authorized active clinic branch found for your account.',
          code: 'NO_AUTHORIZED_BRANCH',
        },
        { status: 403 }
      );
    }

    // Mode 1: Fast Patient Search (Mobile / Patient Code / Name)
    if (mode === 'search') {
      const query = url.searchParams.get('q') ?? url.searchParams.get('query') ?? '';
      const limitParam = Number(url.searchParams.get('limit') || 20);
      const searchRes = await searchPatient({
        ctx,
        clinicId: targetClinicId,
        query,
        limit: isNaN(limitParam) ? 20 : limitParam,
      });

      return NextResponse.json(searchRes, { status: searchRes.status });
    }

    // Mode 2: On-Demand Active or Historical Custom-Field Schema Resolution
    if (mode === 'form_schema') {
      const entityType = (url.searchParams.get('entity_type') || 'patient')
        .trim()
        .toLowerCase() as 'patient' | 'appointment' | 'encounter';
      const formVersionId = url.searchParams.get('form_version_id')?.trim() || null;

      const schemaRes = await getReceptionFormSchema({
        ctx,
        clinicId: targetClinicId,
        entityType,
        formVersionId,
      });

      return NextResponse.json(schemaRes, { status: schemaRes.status });
    }

    // Mode 3: Default Operational Dashboard Payload
    const serviceDate = url.searchParams.get('service_date')?.trim() || undefined;
    const doctorId = url.searchParams.get('doctor_id')?.trim() || null;
    const statusFilter = (url.searchParams.get('status')?.trim() || null) as
      | AppointmentStatus
      | 'all'
      | null;

    const dashRes = await getReceptionDashboardData({
      ctx,
      clinicId: targetClinicId,
      serviceDate,
      doctorId,
      appointmentStatus: statusFilter,
    });

    return NextResponse.json(dashRes, { status: dashRes.status });
  } catch (err: any) {
    return NextResponse.json(
      {
        success: false,
        error: err?.message || 'Unexpected error in GET /api/reception/dashboard.',
      },
      { status: 500 }
    );
  }
}

/**
 * POST /api/reception/dashboard
 *
 * Executes independent RBAC-guarded & write-lock-checked reception actions:
 *   - `action: 'create_patient'`      -> requires `patient.register`
 *   - `action: 'create_appointment'`  -> requires `patient.register` OR `queue.manage`
 *   - `action: 'check_in'`            -> requires `queue.manage`
 *   - `action: 'update_queue_status'` -> requires `queue.manage`
 */
export async function POST(request: NextRequest) {
  try {
    const body = await request.json().catch(() => ({}));
    const action = String(body?.action || '').trim().toLowerCase();
    const requestedClinicId =
      typeof body?.clinic_id === 'string' && body.clinic_id.trim()
        ? body.clinic_id.trim()
        : typeof body?.primary_clinic_id === 'string' && body.primary_clinic_id.trim()
        ? body.primary_clinic_id.trim()
        : null;

    let requiredPermission: PermissionCode | PermissionCode[] = 'queue.manage';
    const isBillingCheckIn =
      action === 'check_in_with_billing' ||
      (action === 'check_in' && (body.payment_method !== undefined || body.is_fee_waived !== undefined));

    if (action === 'create_patient') {
      requiredPermission = 'patient.register';
    } else if (
      action === 'create_appointment' ||
      action === 'reschedule_appointment' ||
      action === 'log_appointment_call'
    ) {
      requiredPermission = ['patient.register', 'queue.manage'];
    } else if (isBillingCheckIn) {
      requiredPermission = ['queue.manage', 'billing.collect'];
    } else if (
      action === 'check_in' ||
      action === 'update_queue_status' ||
      action === 'cancel_appointment'
    ) {
      requiredPermission = 'queue.manage';
    } else {
      return NextResponse.json(
        {
          success: false,
          error: `Unsupported reception dashboard action "${action}".`,
          code: 'INVALID_ACTION',
        },
        { status: 400 }
      );
    }

    const authResult = await authorizeRequest(request, {
      requiredModule: 'reception',
      requiredPermission,
      requireAllPermissions: false,
      targetClinicId: requestedClinicId,
    });

    if (!authResult.authorized) {
      return NextResponse.json(
        {
          success: false,
          error: authResult.error,
          code: authResult.code || 'FORBIDDEN',
        },
        { status: authResult.status }
      );
    }

    // Explicit Subscription Write-Lock Gate (HTTP 402 Payment Required)
    if (authResult.entitlements.isWriteLocked) {
      return NextResponse.json(
        {
          success: false,
          error:
            'Your clinic subscription is expired or write-locked. Existing records remain available in Read-Only Clinical Continuity Mode.',
          code: 'SUBSCRIPTION_WRITE_LOCKED',
        },
        { status: 402 }
      );
    }

    const { ctx, fallbackClinicId } = await buildReceptionistActorContext(authResult);
    const targetClinicId = requestedClinicId || fallbackClinicId;

    if (!targetClinicId) {
      return NextResponse.json(
        {
          success: false,
          error: 'clinic_id is required for this reception action.',
          code: 'CLINIC_ID_REQUIRED',
        },
        { status: 400 }
      );
    }

    if (action === 'create_patient') {
      const result = await createPatient({
        ctx,
        input: {
          primary_clinic_id: targetClinicId,
          full_name: body.full_name,
          mobile: body.mobile,
          email: body.email,
          gender: body.gender,
          date_of_birth: body.date_of_birth,
          address: body.address,
          custom_fields: body.custom_fields,
        },
      });
      return NextResponse.json(result, { status: result.status });
    }

    if (action === 'create_appointment') {
      const result = await createAppointment({
        ctx,
        input: {
          clinic_id: targetClinicId,
          patient_id: body.patient_id,
          doctor_id: body.doctor_id || null,
          scheduled_at: body.scheduled_at,
          duration_minutes: body.duration_minutes !== undefined && body.duration_minutes !== null ? Number(body.duration_minutes) : undefined,
          status: body.status,
          custom_fields: body.custom_fields,
        },
      });
      return NextResponse.json(result, { status: result.status });
    }

    if (action === 'cancel_appointment') {
      const result = await cancelAppointment({
        ctx,
        input: {
          clinic_id: targetClinicId,
          appointment_id: String(body.appointment_id || ''),
          reason: body.reason,
        },
      });
      return NextResponse.json(result, { status: result.status });
    }

    if (action === 'reschedule_appointment') {
      const result = await rescheduleAppointment({
        ctx,
        input: {
          clinic_id: targetClinicId,
          appointment_id: String(body.appointment_id || ''),
          new_scheduled_at: String(body.new_scheduled_at || ''),
          duration_minutes: body.duration_minutes !== undefined && body.duration_minutes !== null ? Number(body.duration_minutes) : undefined,
          new_doctor_id: body.new_doctor_id,
          reason: body.reason,
        },
      });
      return NextResponse.json(result, { status: result.status });
    }

    if (action === 'check_in' || action === 'check_in_with_billing') {
      if (
        isBillingCheckIn ||
        (authResult.entitlements.effectiveModules?.billing &&
          (authResult.userPermissions.includes('billing.collect') || authResult.isOwner))
      ) {
        const billingCtx: BillingActorContext = {
          client: ctx.client,
          userId: ctx.userId,
          organizationId: ctx.organizationId,
          entitlements: ctx.entitlements,
          userPermissions: ctx.userPermissions,
          isOwner: ctx.isOwner,
          isPrimaryOwner: ctx.isPrimaryOwner,
          isAdministrator: authResult.membership.org_authority === 'administrator',
          canPrescribe: ctx.canPrescribe,
          assignedBranchIds: ctx.assignedBranchIds,
          timezone: ctx.timezone,
          tokenStyle: ctx.tokenStyle,
        };

        const result = await checkInWithUpfrontBilling({
          ctx: billingCtx,
          input: {
            clinic_id: targetClinicId,
            patient_id: body.patient_id,
            doctor_id: body.doctor_id || null,
            appointment_id: body.appointment_id || null,
            visit_type: body.visit_type,
            is_emergency: Boolean(body.is_emergency),
            is_fee_waived: Boolean(body.is_fee_waived),
            waiver_reason: body.waiver_reason,
            payment_method: body.payment_method || 'cash',
            tendered_paise:
              body.tendered_paise !== undefined && body.tendered_paise !== null
                ? Number(body.tendered_paise)
                : null,
            transaction_reference: body.transaction_reference,
            upi_verified_by_staff: Boolean(body.upi_verified_by_staff),
            idempotency_key: body.idempotency_key,
            custom_fields: body.custom_fields,
          },
        });
        return NextResponse.json(result, { status: result.status });
      }

      const result = await checkInPatient({
        ctx,
        input: {
          clinic_id: targetClinicId,
          patient_id: body.patient_id,
          doctor_id: body.doctor_id || null,
          appointment_id: body.appointment_id || null,
          visit_type: (body.visit_type as VisitType) || undefined,
          is_emergency: Boolean(body.is_emergency),
          checked_in_at: body.checked_in_at,
          custom_fields: body.custom_fields,
        },
      });
      return NextResponse.json(result, { status: result.status });
    }

    if (action === 'update_queue_status') {
      const result = await updateEncounterQueueStatus({
        ctx,
        encounterId: String(body.encounter_id || ''),
        clinicId: targetClinicId,
        queueStatus: body.queue_status as QueueStatus,
        callNote: typeof body.call_note === 'string' ? body.call_note : null,
      });
      return NextResponse.json(result, { status: result.status });
    }

    if (action === 'log_appointment_call') {
      const result = await logAppointmentCall({
        ctx,
        input: {
          clinic_id: targetClinicId,
          appointment_id: String(body.appointment_id || ''),
          outcome: String(body.outcome || ''),
          notes: typeof body.notes === 'string' ? body.notes : undefined,
        },
      });
      return NextResponse.json(result, { status: result.status });
    }

    return NextResponse.json(
      {
        success: false,
        error: 'Unhandled action.',
      },
      { status: 400 }
    );
  } catch (err: any) {
    return NextResponse.json(
      {
        success: false,
        error: err?.message || 'Unexpected error in POST /api/reception/dashboard.',
      },
      { status: 500 }
    );
  }
}
