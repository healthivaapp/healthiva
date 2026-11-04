import { NextRequest, NextResponse } from 'next/server';
import { authorizeRequest } from '@/lib/server-auth';
import { verifyCustomFieldEntitlement } from '@/lib/entitlements';
import { isReservedKeyCollision } from '@/lib/validation/custom-fields';

export const dynamic = 'force-dynamic';

/**
 * GET /api/forms?entity_type=patient
 * Fetches form definition, base field definitions, branch overrides, and plan quotas.
 */
export async function GET(request: NextRequest) {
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

    const { organizationId, client, entitlements } = authResult;
    const url = new URL(request.url);
    const entityType = url.searchParams.get('entity_type') || 'patient';

    // 1. Get or create Form Container Definition
    let { data: formDef } = await client
      .from('form_definitions')
      .select('*')
      .eq('organization_id', organizationId)
      .eq('entity_type', entityType)
      .limit(1)
      .maybeSingle();

    if (!formDef) {
      const defaultTitleMap: Record<string, string> = {
        patient: 'Patient Registration Form',
        appointment: 'Appointment Intake Form',
        encounter: 'OPD Clinical Encounter Form',
      };

      const defaultKeyMap: Record<string, string> = {
        patient: 'patient_registration',
        appointment: 'appointment_intake',
        encounter: 'opd_encounter',
      };

      const { data: newDef, error: createError } = await client
        .from('form_definitions')
        .insert({
          organization_id: organizationId,
          entity_type: entityType,
          form_key: defaultKeyMap[entityType] || `${entityType}_form`,
          title: defaultTitleMap[entityType] || `${entityType} Form`,
          status: 'draft',
        })
        .select('*')
        .single();

      if (createError) {
        return NextResponse.json(
          { error: createError.message },
          { status: 500 }
        );
      }
      formDef = newDef;
    }

    // 2. Fetch Active Field Definitions
    const { data: fields } = await client
      .from('form_field_definitions')
      .select('*')
      .eq('form_definition_id', formDef.id)
      .eq('organization_id', organizationId)
      .order('display_order', { ascending: true });

    // 3. Fetch Branch Overrides
    const fieldIds = (fields || []).map((f: any) => f.id);
    let branchOverrides: any[] = [];
    if (fieldIds.length > 0) {
      const { data: overrides } = await client
        .from('form_field_branch_overrides')
        .select('*')
        .eq('organization_id', organizationId)
        .in('form_field_definition_id', fieldIds);

      branchOverrides = overrides || [];
    }

    // 4. Fetch Clinics (Branches)
    const { data: clinics } = await client
      .from('clinics')
      .select('id, name, code, city')
      .eq('organization_id', organizationId);

    // 5. Calculate Quota
    const activeCustomFieldCount = (fields || []).filter((f: any) => f.is_active).length;
    const planCode = entitlements.planCode;
    const defaultLimitMap: Record<string, number> = {
      starter: 3,
      growth: 15,
      multi_branch: 50,
      trial_pro: 50,
    };
    const maxAllowed =
      (entitlements.limits as any)?.max_custom_fields_per_entity ??
      defaultLimitMap[planCode] ??
      15;

    return NextResponse.json({
      success: true,
      formDefinition: formDef,
      fields: fields || [],
      branchOverrides: branchOverrides || [],
      clinics: clinics || [],
      quota: {
        used: activeCustomFieldCount,
        maxAllowed,
        planCode,
        planName: entitlements.planName,
        isWriteLocked: entitlements.isWriteLocked,
      },
    });
  } catch (err: any) {
    return NextResponse.json(
      { error: err?.message || 'Internal server error' },
      { status: 500 }
    );
  }
}

/**
 * POST /api/forms
 * Creates a new field definition or updates an existing field.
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

    const { organizationId, client, entitlements } = authResult;
    const body = await request.json();

    const {
      form_definition_id,
      field_id,
      field_key,
      label,
      description,
      field_type,
      widget_type,
      placeholder,
      default_value,
      validation_rules,
      options,
      is_required,
      is_searchable,
      display_order,
    } = body;

    if (!form_definition_id || !field_key || !label || !field_type) {
      return NextResponse.json(
        { error: 'Missing required parameters (form_definition_id, field_key, label, field_type).' },
        { status: 400 }
      );
    }

    // 1. Reserved Key Collision Check
    if (isReservedKeyCollision(field_key)) {
      return NextResponse.json(
        { error: `Field key '${field_key}' collides with a reserved system column name.` },
        { status: 400 }
      );
    }

    // 2. Fetch Form Container Definition
    const { data: formDef } = await client
      .from('form_definitions')
      .select('*')
      .eq('id', form_definition_id)
      .eq('organization_id', organizationId)
      .single();

    if (!formDef) {
      return NextResponse.json(
        { error: 'Form definition not found.' },
        { status: 404 }
      );
    }

    // 3. Check Subscription Quotas for NEW field additions
    if (!field_id) {
      const { data: existingFields } = await client
        .from('form_field_definitions')
        .select('id')
        .eq('form_definition_id', form_definition_id)
        .eq('organization_id', organizationId)
        .eq('is_active', true);

      const currentCount = (existingFields || []).length;
      const entitlementCheck = verifyCustomFieldEntitlement({
        entitlements,
        entityType: formDef.entity_type,
        currentFieldCount: currentCount,
      });

      if (!entitlementCheck.allowed) {
        return NextResponse.json(
          { error: entitlementCheck.reason },
          { status: 403 }
        );
      }
    }

    // 4. Create or Update Field Definition
    const fieldData = {
      organization_id: organizationId,
      form_definition_id,
      field_key: field_key.trim().toLowerCase().replace(/\s+/g, '_'),
      label: label.trim(),
      description: description ? description.trim() : null,
      field_type,
      widget_type: widget_type || 'default',
      placeholder: placeholder ? placeholder.trim() : null,
      default_value: default_value ?? null,
      validation_rules: validation_rules || {},
      options: options || [],
      is_required: Boolean(is_required),
      is_searchable: Boolean(is_searchable),
      display_order: typeof display_order === 'number' ? display_order : 0,
      is_active: true,
      updated_at: new Date().toISOString(),
    };

    let fieldRecord: any;
    if (field_id) {
      const { data: updated, error: updateErr } = await client
        .from('form_field_definitions')
        .update(fieldData)
        .eq('id', field_id)
        .eq('organization_id', organizationId)
        .select('*')
        .single();

      if (updateErr) {
        return NextResponse.json({ error: updateErr.message }, { status: 400 });
      }
      fieldRecord = updated;
    } else {
      const { data: created, error: createErr } = await client
        .from('form_field_definitions')
        .insert(fieldData)
        .select('*')
        .single();

      if (createErr) {
        return NextResponse.json({ error: createErr.message }, { status: 400 });
      }
      fieldRecord = created;
    }

    // Mark form container status as draft after edits
    await client
      .from('form_definitions')
      .update({ status: 'draft', updated_at: new Date().toISOString() })
      .eq('id', form_definition_id)
      .eq('organization_id', organizationId);

    return NextResponse.json({
      success: true,
      field: fieldRecord,
    });
  } catch (err: any) {
    return NextResponse.json(
      { error: err?.message || 'Internal server error' },
      { status: 500 }
    );
  }
}

/**
 * DELETE /api/forms?field_id=xxx
 * Soft Archives a field definition (sets is_active = false).
 */
export async function DELETE(request: NextRequest) {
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
    const url = new URL(request.url);
    const fieldId = url.searchParams.get('field_id');

    if (!fieldId) {
      return NextResponse.json(
        { error: 'Field ID parameter missing.' },
        { status: 400 }
      );
    }

    const { data: field, error: fetchErr } = await client
      .from('form_field_definitions')
      .select('form_definition_id')
      .eq('id', fieldId)
      .eq('organization_id', organizationId)
      .single();

    if (fetchErr || !field) {
      return NextResponse.json({ error: 'Field not found.' }, { status: 404 });
    }

    const { error: archiveErr } = await client
      .from('form_field_definitions')
      .update({ is_active: false, updated_at: new Date().toISOString() })
      .eq('id', fieldId)
      .eq('organization_id', organizationId);

    if (archiveErr) {
      return NextResponse.json({ error: archiveErr.message }, { status: 400 });
    }

    await client
      .from('form_definitions')
      .update({ status: 'draft', updated_at: new Date().toISOString() })
      .eq('id', field.form_definition_id)
      .eq('organization_id', organizationId);

    return NextResponse.json({
      success: true,
      message: 'Field archived successfully.',
    });
  } catch (err: any) {
    return NextResponse.json(
      { error: err?.message || 'Internal server error' },
      { status: 500 }
    );
  }
}
