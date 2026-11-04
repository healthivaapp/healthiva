import { SupabaseClient } from '@supabase/supabase-js';

export interface FieldDefinitionRow {
  id: string;
  field_key: string;
  label: string;
  description?: string | null;
  field_type: string;
  widget_type: string;
  placeholder?: string | null;
  default_value?: any;
  validation_rules?: any;
  options?: any;
  is_required: boolean;
  is_searchable: boolean;
  display_order: number;
  is_active: boolean;
}

export interface BranchOverrideRow {
  clinic_id: string;
  form_field_definition_id: string;
  is_hidden: boolean;
  is_required_override?: boolean | null;
  display_order_override?: number | null;
  custom_label?: string | null;
  custom_placeholder?: string | null;
}

export interface ResolvedFieldSchema {
  id: string;
  field_key: string;
  label: string;
  description?: string | null;
  field_type: string;
  widget_type: string;
  placeholder?: string | null;
  default_value?: any;
  validation_rules?: any;
  options?: any;
  is_required: boolean;
  is_searchable: boolean;
  is_hidden: boolean;
  display_order: number;
}

export interface PublishFormResult {
  success: boolean;
  snapshotId?: string;
  versionNumber?: number;
  error?: string;
}

/**
 * Publishes a form definition, creating an immutable snapshot containing
 * both the base_schema and frozen branch_schemas for all clinics in the tenant.
 */
export async function publishFormVersionSnapshot(params: {
  client: SupabaseClient;
  organizationId: string;
  formDefinitionId: string;
  publishedByUserId?: string | null;
}): Promise<PublishFormResult> {
  const { client, organizationId, formDefinitionId, publishedByUserId } = params;

  try {
    // 1. Fetch Form Container Definition
    const { data: formDef, error: formError } = await client
      .from('form_definitions')
      .select('*')
      .eq('id', formDefinitionId)
      .eq('organization_id', organizationId)
      .single();

    if (formError || !formDef) {
      return { success: false, error: 'Form definition not found or access denied.' };
    }

    // 2. Fetch Active Base Field Definitions
    const { data: baseFieldsData, error: fieldsError } = await client
      .from('form_field_definitions')
      .select('*')
      .eq('form_definition_id', formDefinitionId)
      .eq('organization_id', organizationId)
      .eq('is_active', true)
      .order('display_order', { ascending: true });

    if (fieldsError || !baseFieldsData) {
      return { success: false, error: 'Failed to fetch base form fields.' };
    }

    const baseFields: FieldDefinitionRow[] = baseFieldsData;

    // 3. Fetch All Clinics for Tenant
    const { data: clinicsData } = await client
      .from('clinics')
      .select('id')
      .eq('organization_id', organizationId);

    const clinicIds = (clinicsData || []).map((c) => c.id);

    // 4. Fetch All Branch Overrides for Fields
    const fieldIds = baseFields.map((f) => f.id);
    let branchOverrides: BranchOverrideRow[] = [];

    if (fieldIds.length > 0) {
      const { data: overridesData } = await client
        .from('form_field_branch_overrides')
        .select('*')
        .eq('organization_id', organizationId)
        .in('form_field_definition_id', fieldIds);

      branchOverrides = overridesData || [];
    }

    // Map overrides by clinic_id -> form_field_definition_id
    const overrideMap = new Map<string, BranchOverrideRow>();
    branchOverrides.forEach((ov) => {
      overrideMap.set(`${ov.clinic_id}:${ov.form_field_definition_id}`, ov);
    });

    // 5. Compile Base Schema Payload
    const compiledBaseSchema: ResolvedFieldSchema[] = baseFields.map((field) => ({
      id: field.id,
      field_key: field.field_key,
      label: field.label,
      description: field.description,
      field_type: field.field_type,
      widget_type: field.widget_type,
      placeholder: field.placeholder,
      default_value: field.default_value,
      validation_rules: field.validation_rules,
      options: field.options,
      is_required: field.is_required,
      is_searchable: field.is_searchable,
      is_hidden: false,
      display_order: field.display_order,
    }));

    // 6. Compile Branch-Resolved Schemas Payload
    const compiledBranchSchemas: Record<string, ResolvedFieldSchema[]> = {};

    clinicIds.forEach((clinicId) => {
      const resolvedList: ResolvedFieldSchema[] = baseFields.map((field) => {
        const ov = overrideMap.get(`${clinicId}:${field.id}`);

        return {
          id: field.id,
          field_key: field.field_key,
          label: ov?.custom_label || field.label,
          description: field.description,
          field_type: field.field_type,
          widget_type: field.widget_type,
          placeholder: ov?.custom_placeholder || field.placeholder,
          default_value: field.default_value,
          validation_rules: field.validation_rules,
          options: field.options,
          is_required: ov?.is_required_override ?? field.is_required,
          is_searchable: field.is_searchable,
          is_hidden: ov?.is_hidden ?? false,
          display_order: ov?.display_order_override ?? field.display_order,
        };
      });

      compiledBranchSchemas[clinicId] = resolvedList;
    });

    // 7. Increment Version Number & Create Snapshot
    const nextVersionNumber = (formDef.current_version_number || 0) + 1;

    const { data: snapshot, error: snapshotError } = await client
      .from('form_version_snapshots')
      .insert({
        organization_id: organizationId,
        form_definition_id: formDefinitionId,
        version_number: nextVersionNumber,
        base_schema: compiledBaseSchema,
        branch_schemas: compiledBranchSchemas,
        published_by: publishedByUserId || null,
        published_at: new Date().toISOString(),
      })
      .select('id')
      .single();

    if (snapshotError || !snapshot) {
      return { success: false, error: snapshotError?.message || 'Failed to create form version snapshot.' };
    }

    // 8. Update Form Container Status & Current Version ID
    const { error: updateError } = await client
      .from('form_definitions')
      .update({
        status: 'published',
        current_version_id: snapshot.id,
        current_version_number: nextVersionNumber,
        updated_at: new Date().toISOString(),
      })
      .eq('id', formDefinitionId)
      .eq('organization_id', organizationId);

    if (updateError) {
      return { success: false, error: 'Failed to update form definition status.' };
    }

    // 9. Write Audit Event into public.audit_events
    await client.from('audit_events').insert({
      organization_id: organizationId,
      actor_user_id: publishedByUserId || null,
      action: 'form_definition.published',
      entity_type: 'form_definition',
      entity_id: formDefinitionId,
      details_json: {
        form_key: formDef.form_key,
        version_number: nextVersionNumber,
        snapshot_id: snapshot.id,
        total_base_fields: baseFields.length,
        total_branches: clinicIds.length,
      },
    });

    return {
      success: true,
      snapshotId: snapshot.id,
      versionNumber: nextVersionNumber,
    };
  } catch (err: any) {
    return { success: false, error: err?.message || 'Unexpected error during form publish.' };
  }
}

/**
 * Resolves the historical branch-specific field schema for a clinical record.
 */
export async function resolveHistoricalFormSchema(params: {
  client: SupabaseClient;
  organizationId: string;
  formVersionId: string;
  clinicId?: string | null;
}): Promise<{ success: boolean; schema: ResolvedFieldSchema[]; error?: string }> {
  const { client, organizationId, formVersionId, clinicId } = params;

  try {
    const { data: snapshot, error } = await client
      .from('form_version_snapshots')
      .select('base_schema, branch_schemas')
      .eq('id', formVersionId)
      .eq('organization_id', organizationId)
      .single();

    if (error || !snapshot) {
      return { success: false, schema: [], error: 'Version snapshot not found.' };
    }

    const branchSchemas = snapshot.branch_schemas || {};
    if (clinicId && branchSchemas[clinicId]) {
      return { success: true, schema: branchSchemas[clinicId] };
    }

    return { success: true, schema: snapshot.base_schema || [] };
  } catch (err: any) {
    return { success: false, schema: [], error: err?.message || 'Error resolving snapshot schema.' };
  }
}

/**
 * Resolves the currently active (published) branch-specific field schema for a given
 * organization, entity type ('patient' | 'appointment' | 'encounter'), and clinic.
 *
 * Strictly READ-ONLY: Never creates or mutates form definitions. If no published
 * form version exists for the entity, returns an empty schema (`[]`) with `formVersionId: null`.
 */
export async function resolveActiveFormSchema(params: {
  client: SupabaseClient;
  organizationId: string;
  entityType: 'patient' | 'appointment' | 'encounter' | string;
  clinicId?: string | null;
}): Promise<{
  success: boolean;
  formDefinitionId: string | null;
  formVersionId: string | null;
  versionNumber: number;
  schema: ResolvedFieldSchema[];
  error?: string;
}> {
  const { client, organizationId, entityType, clinicId } = params;

  if (!organizationId || !entityType) {
    return {
      success: false,
      formDefinitionId: null,
      formVersionId: null,
      versionNumber: 0,
      schema: [],
      error: 'organizationId and entityType are required.',
    };
  }

  try {
    const { data: formDef, error: defError } = await client
      .from('form_definitions')
      .select('id, status, current_version_id, current_version_number')
      .eq('organization_id', organizationId)
      .eq('entity_type', entityType)
      .order('updated_at', { ascending: false })
      .limit(1)
      .maybeSingle();

    if (defError) {
      return {
        success: false,
        formDefinitionId: null,
        formVersionId: null,
        versionNumber: 0,
        schema: [],
        error: defError.message,
      };
    }

    // If no form definition or no published snapshot exists yet, return empty schema cleanly
    if (!formDef || !formDef.current_version_id) {
      return {
        success: true,
        formDefinitionId: formDef?.id || null,
        formVersionId: null,
        versionNumber: 0,
        schema: [],
      };
    }

    const histResult = await resolveHistoricalFormSchema({
      client,
      organizationId,
      formVersionId: formDef.current_version_id,
      clinicId,
    });

    if (!histResult.success) {
      return {
        success: false,
        formDefinitionId: formDef.id,
        formVersionId: formDef.current_version_id,
        versionNumber: formDef.current_version_number || 0,
        schema: [],
        error: histResult.error,
      };
    }

    return {
      success: true,
      formDefinitionId: formDef.id,
      formVersionId: formDef.current_version_id,
      versionNumber: formDef.current_version_number || 1,
      schema: histResult.schema,
    };
  } catch (err: any) {
    return {
      success: false,
      formDefinitionId: null,
      formVersionId: null,
      versionNumber: 0,
      schema: [],
      error: err?.message || 'Error resolving active form schema.',
    };
  }
}

