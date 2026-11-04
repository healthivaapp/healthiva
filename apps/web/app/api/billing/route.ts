import { NextRequest, NextResponse } from 'next/server';
import { authorizeRequest, AuthorizeSuccess } from '@/lib/server-auth';
import { PermissionCode } from '@/lib/permissions';
import {
  addInvoiceCharges,
  BillingActorContext,
  checkInWithUpfrontBilling,
  collectInvoicePayment,
  getInvoice,
  getInvoiceReceipt,
  refundPayment,
  voidInvoice,
} from '@/lib/services/billing-service';

export const dynamic = 'force-dynamic';

/**
 * Resolves the complete `BillingActorContext` from a verified `AuthorizeSuccess` result.
 */
async function buildBillingActorContext(
  auth: AuthorizeSuccess
): Promise<{
  ctx: BillingActorContext;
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
      userPermissions: userPermissions as PermissionCode[],
      isOwner,
      isPrimaryOwner,
      isAdministrator: membership.org_authority === 'administrator',
      canPrescribe,
      assignedBranchIds,
      timezone,
      tokenStyle,
    },
    fallbackClinicId: defaultBranch,
  };
}

/**
 * GET /api/billing
 *
 * Query options:
 *   - `invoice_id=...`: Retrieves full invoice details with items and payments.
 *   - `invoice_id=...&receipt=true&format=thermal_80mm|standard_a4`: Retrieves formatted receipt data contract.
 *   - `encounter_id=...`: Finds the invoice for an encounter and returns receipt or details.
 */
export async function GET(request: NextRequest) {
  try {
    const url = new URL(request.url);
    const invoiceIdParam = url.searchParams.get('invoice_id')?.trim();
    const encounterIdParam = url.searchParams.get('encounter_id')?.trim();
    const requestedClinicId = url.searchParams.get('clinic_id')?.trim() || null;
    const isReceipt = url.searchParams.get('receipt') === 'true';
    const rawFormat = url.searchParams.get('format');
    const format = (rawFormat === 'standard_a4' || rawFormat === 'chart_label'
      ? rawFormat
      : 'thermal_80mm') as 'thermal_80mm' | 'standard_a4' | 'chart_label';

    const authResult = await authorizeRequest(request, {
      requiredModule: 'billing',
      requiredPermission: ['billing.collect', 'billing.refund', 'visit.read'],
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

    const { ctx, fallbackClinicId } = await buildBillingActorContext(authResult);
    const targetClinicId = requestedClinicId || fallbackClinicId;

    let targetInvoiceId = invoiceIdParam;

    // If encounter_id was provided instead of invoice_id, look up the invoice
    if (!targetInvoiceId && encounterIdParam) {
      const { data: invRow, error: invErr } = await ctx.client
        .from('invoices')
        .select('id')
        .eq('encounter_id', encounterIdParam)
        .eq('organization_id', ctx.organizationId)
        .maybeSingle();

      if (invErr || !invRow) {
        return NextResponse.json(
          {
            success: false,
            error: 'No invoice found for this encounter.',
            code: 'INVOICE_NOT_FOUND',
          },
          { status: 404 }
        );
      }
      targetInvoiceId = invRow.id;
    }

    if (!targetInvoiceId) {
      return NextResponse.json(
        {
          success: false,
          error: 'invoice_id or encounter_id is required.',
          code: 'INVOICE_ID_REQUIRED',
        },
        { status: 400 }
      );
    }

    if (isReceipt) {
      const receiptRes = await getInvoiceReceipt({
        ctx,
        invoiceId: targetInvoiceId,
        clinicId: targetClinicId || undefined,
        format,
      });
      return NextResponse.json(receiptRes, { status: receiptRes.status });
    }

    const invRes = await getInvoice({
      ctx,
      invoiceId: targetInvoiceId,
      clinicId: targetClinicId || undefined,
    });

    return NextResponse.json(invRes, { status: invRes.status });
  } catch (err: any) {
    return NextResponse.json(
      {
        success: false,
        error: err?.message || 'Unexpected error in GET /api/billing.',
      },
      { status: 500 }
    );
  }
}

/**
 * POST /api/billing
 *
 * Supported Actions:
 *   - `check_in_with_billing`: Calls `checkInWithUpfrontBilling()` (Requires `billing.collect` + `queue.manage`)
 *   - `add_charges`: Calls `addInvoiceCharges()` (Requires `billing.collect`)
 *   - `collect_payment`: Calls `collectInvoicePayment()` (Requires `billing.collect`)
 *   - `refund_payment`: Calls `refundPayment()` (Requires `billing.refund`)
 *   - `void_invoice`: Calls `voidInvoice()` (Requires Admin or Primary Owner)
 */
export async function POST(request: NextRequest) {
  try {
    const body = await request.json().catch(() => ({}));
    const action = String(body?.action || '').trim().toLowerCase();
    const requestedClinicId =
      typeof body?.clinic_id === 'string' && body.clinic_id.trim()
        ? body.clinic_id.trim()
        : null;

    let requiredPermission: PermissionCode | PermissionCode[] = 'billing.collect';
    let requireAdminOrOwner = false;

    if (action === 'check_in_with_billing') {
      requiredPermission = ['billing.collect', 'queue.manage'];
    } else if (action === 'add_charges' || action === 'collect_payment') {
      requiredPermission = 'billing.collect';
    } else if (action === 'refund_payment') {
      requiredPermission = 'billing.refund';
    } else if (action === 'void_invoice') {
      requiredPermission = 'billing.refund';
      requireAdminOrOwner = true;
    } else {
      return NextResponse.json(
        {
          success: false,
          error: `Unsupported billing action "${action}".`,
          code: 'INVALID_ACTION',
        },
        { status: 400 }
      );
    }

    const authResult = await authorizeRequest(request, {
      requiredModule: 'billing',
      requiredPermission,
      requireAllPermissions: action === 'check_in_with_billing',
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

    // Write-lock guard: mutations return 402 Payment Required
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

    const { ctx, fallbackClinicId } = await buildBillingActorContext(authResult);
    const targetClinicId = requestedClinicId || fallbackClinicId;

    if (!targetClinicId) {
      return NextResponse.json(
        {
          success: false,
          error: 'clinic_id is required for billing operations.',
          code: 'CLINIC_ID_REQUIRED',
        },
        { status: 400 }
      );
    }

    // 1. Check-In with Upfront Billing
    if (action === 'check_in_with_billing') {
      const result = await checkInWithUpfrontBilling({
        ctx,
        input: {
          clinic_id: targetClinicId,
          patient_id: body.patient_id,
          appointment_id: body.appointment_id || null,
          visit_type: body.visit_type,
          doctor_id: body.doctor_id || null,
          is_emergency: Boolean(body.is_emergency),
          is_fee_waived: Boolean(body.is_fee_waived),
          waiver_reason: body.waiver_reason,
          payment_method: body.payment_method || 'cash',
          tendered_paise: body.tendered_paise !== undefined && body.tendered_paise !== null ? Number(body.tendered_paise) : null,
          transaction_reference: body.transaction_reference,
          upi_verified_by_staff: Boolean(body.upi_verified_by_staff),
          idempotency_key: body.idempotency_key,
          custom_fields: body.custom_fields,
          form_version_id: body.form_version_id || null,
        },
      });
      return NextResponse.json(result, { status: result.status });
    }

    // 2. Add Charges to an Existing Invoice
    if (action === 'add_charges') {
      const result = await addInvoiceCharges({
        ctx,
        input: {
          invoice_id: body.invoice_id,
          clinic_id: targetClinicId,
          item_type: body.item_type || 'procedure',
          description: body.description,
          quantity: body.quantity !== undefined ? Number(body.quantity) : 1,
          unit_price_paise: Number(body.unit_price_paise || 0),
          discount_paise: body.discount_paise !== undefined ? Number(body.discount_paise) : 0,
          tax_paise: body.tax_paise !== undefined ? Number(body.tax_paise) : 0,
          idempotency_key: body.idempotency_key,
          metadata: body.metadata,
        },
      });
      return NextResponse.json(result, { status: result.status });
    }

    // 3. Collect Balance Payment on an Open Invoice
    if (action === 'collect_payment') {
      const result = await collectInvoicePayment({
        ctx,
        input: {
          invoice_id: body.invoice_id,
          clinic_id: targetClinicId,
          amount_paise: Number(body.amount_paise || 0),
          payment_method: body.payment_method || 'cash',
          tendered_paise: body.tendered_paise !== undefined && body.tendered_paise !== null ? Number(body.tendered_paise) : null,
          transaction_reference: body.transaction_reference,
          upi_verified_by_staff: Boolean(body.upi_verified_by_staff),
          idempotency_key: body.idempotency_key,
        },
      });
      return NextResponse.json(result, { status: result.status });
    }

    // 4. Refund Payment
    if (action === 'refund_payment') {
      const result = await refundPayment({
        ctx,
        input: {
          invoice_id: body.invoice_id,
          clinic_id: targetClinicId,
          parent_payment_id: body.parent_payment_id,
          amount_paise: Number(body.amount_paise || 0),
          refund_reason: body.refund_reason,
          idempotency_key: body.idempotency_key,
        },
      });
      return NextResponse.json(result, { status: result.status });
    }

    // 5. Void Invoice
    if (action === 'void_invoice') {
      if (requireAdminOrOwner && !ctx.isPrimaryOwner && !ctx.isOwner && !ctx.isAdministrator) {
        return NextResponse.json(
          {
            success: false,
            error: 'Forbidden: High-risk invoice voiding requires Primary Owner or Administrator authority.',
            code: 'FORBIDDEN_ADMIN_REQUIRED',
          },
          { status: 403 }
        );
      }

      const result = await voidInvoice({
        ctx,
        input: {
          invoice_id: body.invoice_id,
          clinic_id: targetClinicId,
          void_reason: body.void_reason,
        },
      });
      return NextResponse.json(result, { status: result.status });
    }

    return NextResponse.json(
      {
        success: false,
        error: 'Unhandled billing action.',
      },
      { status: 400 }
    );
  } catch (err: any) {
    return NextResponse.json(
      {
        success: false,
        error: err?.message || 'Unexpected error in POST /api/billing.',
      },
      { status: 500 }
    );
  }
}
