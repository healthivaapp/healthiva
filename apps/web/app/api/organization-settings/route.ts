import { NextResponse } from 'next/server';
import { authorizeRequest } from '@/lib/server-auth';
import { resolveOrgEntitlements } from '@/lib/entitlements';
import { validateClinicScheduleConfig, DEFAULT_CLINIC_SCHEDULE } from '@/lib/utils/scheduling';
import {
  DEFAULT_CHARGE_CATEGORIES,
  validateChargeCategories,
  ChargeCategoryConfig,
} from '@/lib/types/charge-category';

export const dynamic = 'force-dynamic';
export const revalidate = 0;

// GET: Fetch organization settings for the current user's organization
export async function GET(request: Request) {
  try {
    const authResult = await authorizeRequest(request);
    if (!authResult.authorized) {
      return NextResponse.json({ error: authResult.error }, { status: authResult.status || 403 });
    }

    const {
      client,
      organizationId,
      user,
      entitledModules,
      configuredModules,
      effectiveModules,
      entitlements,
    } = authResult;

    // 1. Fetch organization details
    const { data: org } = await client
      .from('organizations')
      .select('id, name, slug, status')
      .eq('id', organizationId)
      .maybeSingle();

    // 2. Fetch organization settings
    const { data: settings } = await client
      .from('organization_settings')
      .select('*')
      .eq('organization_id', organizationId)
      .maybeSingle();

    // 3. Fallback to defaults if record not yet created
    const workflow = settings?.workflow_json || {};
    const brand = settings?.brand_json || {};
    const modules = settings?.modules_json || {};

    // 4. Resolve organization-level charge categories with safe default fallbacks
    const rawCategories = workflow.billing_charge_categories;
    let billingChargeCategories: ChargeCategoryConfig[] = DEFAULT_CHARGE_CATEGORIES;
    if (Array.isArray(rawCategories) && rawCategories.length > 0) {
      billingChargeCategories = rawCategories.map((c: any) => ({
        id: String(c.id || '').trim().toLowerCase(),
        label: String(c.label || c.name || c.id || '').trim(),
        is_active: c.is_active !== false,
        is_default: Boolean(c.is_default),
      }));
    }

    const formattedData = {
      organizationId,
      organizationName: org?.name || user?.user_metadata?.clinic_name || 'Clinic',
      organizationSlug: org?.slug || '',
      specialtyTemplate: settings?.specialty_template || user?.user_metadata?.specialty || 'General OPD',
      workflow: {
        // Expose amounts in Rupees for frontend convenience, derived from stored paise
        consultationFeeRupees: typeof workflow.consultation_fee === 'number' ? workflow.consultation_fee / 100 : 300,
        followupFeeRupees: typeof workflow.followup_fee === 'number' ? workflow.followup_fee / 100 : 150,
        emergencyFeeRupees: typeof workflow.emergency_fee === 'number' ? workflow.emergency_fee / 100 : 500,
        tokenStyle: workflow.token_style || 'T-###',
        resetDaily: workflow.reset_daily !== false,
        noShowGraceMinutes:
          typeof workflow.no_show_grace_minutes === 'number'
            ? workflow.no_show_grace_minutes
            : 30,
        autoNoShowEnabled: workflow.auto_no_show_enabled !== false,
        waitWarningMinutes:
          typeof workflow.wait_warning_minutes === 'number'
            ? workflow.wait_warning_minutes
            : 20,
        waitHighMinutes:
          typeof workflow.wait_high_minutes === 'number'
            ? workflow.wait_high_minutes
            : 45,
        scheduling: workflow.scheduling || DEFAULT_CLINIC_SCHEDULE,
        branchSchedules: workflow.branch_schedules || {},
        slotDurationMinutes: workflow.slot_duration_minutes || workflow.scheduling?.slot_duration_minutes || 15,
        appointmentDurationMinutes: workflow.appointment_duration_minutes || workflow.scheduling?.appointment_duration_minutes || 15,
        billingChargeCategories,
        billing_charge_categories: billingChargeCategories,
      },
      brand: {
        logoUrl: brand.logo_url || null,
        printHeader: brand.print_header || org?.name || user?.user_metadata?.clinic_name || '',
      },
      modules: {
        reception: modules.reception !== false,
        billing: modules.billing !== false,
        whatsappReminders: modules.whatsapp_reminders !== false,
        whatsapp_reminders: modules.whatsapp_reminders !== false,
        pharmacy: Boolean(modules.pharmacy),
      },
      entitledModules,
      configuredModules,
      effectiveModules,
      entitlements,
      rawSettings: settings,
    };

    return NextResponse.json({
      success: true,
      settings: formattedData,
      data: formattedData,
      entitledModules,
      configuredModules,
      effectiveModules,
      entitlements,
      rawSettings: settings,
    });
  } catch (err: any) {
    console.error('[API Organization Settings GET Error]:', err);
    return NextResponse.json(
      { error: err?.message || 'Failed to fetch organization settings.' },
      { status: 500 }
    );
  }
}

// POST/PUT: Update organization settings (Owner / Administrator / org.manage only)
export async function POST(request: Request) {
  try {
    const body = await request.json();
    const authResult = await authorizeRequest(request, {
      requiredPermission: 'org.manage',
      targetOrganizationId: body.organizationId || null,
    });

    if (!authResult.authorized) {
      return NextResponse.json({ error: authResult.error }, { status: authResult.status || 403 });
    }

    const { client, organizationId, entitledModules, entitlements } = authResult;

    const {
      specialtyTemplate,
      workflow = {},
      brand = {},
      modules = {},
    } = body;

    // Ensure all fees are converted to integer paise to eliminate decimal errors
    const consultation_fee = Math.round(Number(workflow.consultationFeeRupees ?? 300) * 100);
    const followup_fee = Math.round(Number(workflow.followupFeeRupees ?? 150) * 100);
    const emergency_fee = Math.round(Number(workflow.emergencyFeeRupees ?? 500) * 100);

    const token_style = String(workflow.tokenStyle || 'T-###').trim();
    const reset_daily = workflow.resetDaily !== false;

    const print_header = String(brand.printHeader || '').trim();
    const logo_url = brand.logoUrl ? String(brand.logoUrl).trim() : null;

    const requestedWhatsapp =
      modules.whatsapp_reminders !== undefined
        ? modules.whatsapp_reminders !== false
        : modules.whatsappReminders !== false;

    // Unentitled modules cannot be activated even if submitted directly to the API
    const reception = entitledModules.reception ? modules.reception !== false : false;
    const billing = entitledModules.billing ? modules.billing !== false : false;
    const whatsapp_reminders = entitledModules.whatsapp_reminders ? requestedWhatsapp : false;
    const pharmacy = entitledModules.pharmacy ? Boolean(modules.pharmacy) : false;

    const specialty_template = String(specialtyTemplate || 'General OPD').trim();

    // Fetch existing settings row (or prepare to insert if not yet created)
    const { data: existing } = await client
      .from('organization_settings')
      .select('id, workflow_json')
      .eq('organization_id', organizationId)
      .maybeSingle();

    const existingWorkflow = (existing?.workflow_json as any) || {};
    const existingOverrides = existingWorkflow.role_overrides;

    const rawGrace = Number(workflow.noShowGraceMinutes ?? existingWorkflow.no_show_grace_minutes ?? 30);
    const no_show_grace_minutes = Number.isFinite(rawGrace)
      ? Math.min(240, Math.max(0, Math.round(rawGrace)))
      : 30;
    const auto_no_show_enabled =
      workflow.autoNoShowEnabled !== undefined
        ? Boolean(workflow.autoNoShowEnabled)
        : existingWorkflow.auto_no_show_enabled !== false;
    const rawWaitWarn = Number(workflow.waitWarningMinutes ?? existingWorkflow.wait_warning_minutes ?? 20);
    const wait_warning_minutes = Number.isFinite(rawWaitWarn)
      ? Math.min(120, Math.max(5, Math.round(rawWaitWarn)))
      : 20;
    const rawWaitHigh = Number(workflow.waitHighMinutes ?? existingWorkflow.wait_high_minutes ?? 45);
    const wait_high_minutes = Number.isFinite(rawWaitHigh)
      ? Math.min(240, Math.max(wait_warning_minutes, Math.round(rawWaitHigh)))
      : Math.max(wait_warning_minutes, 45);

    // Check optional scheduling payload
    const incomingScheduling = workflow.scheduling || body.scheduling;
    let validatedScheduling = existingWorkflow.scheduling;
    let slotDurationMinutes = existingWorkflow.slot_duration_minutes;
    let appointmentDurationMinutes = existingWorkflow.appointment_duration_minutes;

    if (incomingScheduling && typeof incomingScheduling === 'object') {
      const valResult = validateClinicScheduleConfig(incomingScheduling);
      if (!valResult.valid || !valResult.sanitized) {
        return NextResponse.json(
          { error: 'Invalid scheduling configuration', details: valResult.errors },
          { status: 400 }
        );
      }
      validatedScheduling = valResult.sanitized;
      slotDurationMinutes = valResult.sanitized.slot_duration_minutes;
      appointmentDurationMinutes = valResult.sanitized.appointment_duration_minutes;
    }

    // Check optional charge categories payload
    const incomingCategories =
      workflow.billingChargeCategories ??
      workflow.billing_charge_categories ??
      body.billingChargeCategories ??
      body.billing_charge_categories;

    let validatedCategories: ChargeCategoryConfig[] | undefined = undefined;
    if (incomingCategories !== undefined) {
      const valResult = validateChargeCategories(incomingCategories);
      if (!valResult.valid || !valResult.categories) {
        return NextResponse.json(
          { error: valResult.error || 'Invalid charge category configuration' },
          { status: 400 }
        );
      }
      validatedCategories = valResult.categories;
    }

    const savedModulesJson = {
      reception,
      billing,
      whatsapp_reminders,
      pharmacy,
    };

    const payload = {
      organization_id: organizationId,
      specialty_template,
      workflow_json: {
        ...existingWorkflow,
        consultation_fee,
        followup_fee,
        emergency_fee,
        token_style,
        reset_daily,
        no_show_grace_minutes,
        auto_no_show_enabled,
        wait_warning_minutes,
        wait_high_minutes,
        ...(validatedScheduling ? { scheduling: validatedScheduling } : {}),
        ...(slotDurationMinutes ? { slot_duration_minutes: slotDurationMinutes } : {}),
        ...(appointmentDurationMinutes ? { appointment_duration_minutes: appointmentDurationMinutes } : {}),
        ...(existingOverrides ? { role_overrides: existingOverrides } : {}),
        ...(validatedCategories !== undefined ? { billing_charge_categories: validatedCategories } : {}),
      },
      brand_json: {
        print_header,
        logo_url,
      },
      modules_json: savedModulesJson,
      updated_at: new Date().toISOString(),
    };

    let updatedSettings: any = null;
    let saveError: any = null;

    if (existing) {
      const { data, error } = await client
        .from('organization_settings')
        .update(payload)
        .eq('organization_id', organizationId)
        .select()
        .single();
      updatedSettings = data;
      saveError = error;
    } else {
      const { data, error } = await client
        .from('organization_settings')
        .insert(payload)
        .select()
        .single();
      updatedSettings = data;
      saveError = error;
    }

    if (saveError) {
      console.error('[API Organization Settings Save Error]:', saveError);
      return NextResponse.json({ error: saveError.message }, { status: 400 });
    }

    const updatedEntitlements = resolveOrgEntitlements({
      subscription: {
        plan_code: entitlements.planCode,
        status: entitlements.subscriptionStatus,
        trial_ends_at: entitlements.trialEndsAt,
        current_period_end: entitlements.currentPeriodEnd,
      },
      planRow: {
        code: entitlements.planCode,
        name: entitlements.planName,
        modules: entitlements.entitledModules,
        features: entitlements.entitledFeatures,
        limits: entitlements.limits,
      },
      configuredModulesRaw: savedModulesJson,
    });

    return NextResponse.json({
      success: true,
      message: 'Organization settings updated successfully.',
      settings: updatedSettings,
      entitledModules: updatedEntitlements.entitledModules,
      configuredModules: updatedEntitlements.configuredModules,
      effectiveModules: updatedEntitlements.effectiveModules,
      entitlements: updatedEntitlements,
    });
  } catch (err: any) {
    console.error('[API Organization Settings POST Error]:', err);
    return NextResponse.json(
      { error: err?.message || 'Failed to update organization settings.' },
      { status: 500 }
    );
  }
}
