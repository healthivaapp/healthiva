import { NextRequest, NextResponse } from 'next/server';
import { authorizeRequest } from '@/lib/server-auth';

export const dynamic = 'force-dynamic';

/**
 * POST /api/forms/overrides
 * Upserts a branch override (is_hidden, is_required_override, custom_label, custom_placeholder)
 */
export async function POST(request: NextRequest) {
  try {
    const authResult = await authorizeRequest(request, {
      requiredPermission: 'org.manage',
    });

    if (!authResult.authorized) {
      return NextResponse.json(
        { error: authResult.error },
        { status: authResult.status }
      );
    }

    const { organizationId, client } = authResult;
    const body = await request.json();

    const {
      clinic_id,
      form_field_definition_id,
      is_hidden,
      is_required_override,
      display_order_override,
      custom_label,
      custom_placeholder,
    } = body;

    if (!clinic_id || !form_field_definition_id) {
      return NextResponse.json(
        { error: 'Missing required clinic_id or form_field_definition_id.' },
        { status: 400 }
      );
    }

    // Verify clinic belongs to organization
    const { data: clinic } = await client
      .from('clinics')
      .select('id')
      .eq('id', clinic_id)
      .eq('organization_id', organizationId)
      .single();

    if (!clinic) {
      return NextResponse.json(
        { error: 'Clinic branch not found or access denied.' },
        { status: 404 }
      );
    }

    // Upsert branch override
    const overrideData = {
      organization_id: organizationId,
      clinic_id,
      form_field_definition_id,
      is_hidden: Boolean(is_hidden),
      is_required_override: is_required_override !== undefined ? is_required_override : null,
      display_order_override: typeof display_order_override === 'number' ? display_order_override : null,
      custom_label: custom_label ? custom_label.trim() : null,
      custom_placeholder: custom_placeholder ? custom_placeholder.trim() : null,
      updated_at: new Date().toISOString(),
    };

    const { data: upserted, error: upsertErr } = await client
      .from('form_field_branch_overrides')
      .upsert(overrideData, {
        onConflict: 'clinic_id,form_field_definition_id',
      })
      .select('*')
      .single();

    if (upsertErr) {
      return NextResponse.json({ error: upsertErr.message }, { status: 400 });
    }

    return NextResponse.json({
      success: true,
      override: upserted,
    });
  } catch (err: any) {
    return NextResponse.json(
      { error: err?.message || 'Internal server error' },
      { status: 500 }
    );
  }
}
