import { NextResponse } from 'next/server';
import { authorizeRequest } from '@/lib/server-auth';
import {
  ClinicScheduleConfig,
  PartialClinicScheduleConfig,
  SUPPORTED_APPOINTMENT_DURATIONS,
  SUPPORTED_SLOT_INTERVALS,
  SlotIntervalMinutes,
  AppointmentDurationMinutes,
  DayOfWeek,
  DAYS_OF_WEEK,
} from '@/lib/types/scheduling';
import {
  DEFAULT_CLINIC_SCHEDULE,
  resolveEffectiveClinicSchedule,
  validateClinicScheduleConfig,
} from '@/lib/utils/scheduling';

export const dynamic = 'force-dynamic';
export const revalidate = 0;

/**
 * Validates a partial clinic schedule configuration for branch-level overrides.
 */
function validatePartialScheduleConfig(raw: unknown): {
  valid: boolean;
  errors: string[];
  sanitized?: PartialClinicScheduleConfig;
} {
  const errors: string[] = [];
  if (!raw || typeof raw !== 'object') {
    return { valid: false, errors: ['Branch schedule override must be an object'] };
  }

  const obj = raw as Record<string, any>;
  const sanitized: PartialClinicScheduleConfig = {};

  // 1. Optional slot_duration_minutes
  if (obj.slot_duration_minutes !== undefined && obj.slot_duration_minutes !== null) {
    const slotDuration = Number(obj.slot_duration_minutes);
    if (!SUPPORTED_SLOT_INTERVALS.includes(slotDuration as SlotIntervalMinutes)) {
      errors.push(
        `Invalid slot_duration_minutes (${obj.slot_duration_minutes}). Must be one of: ${SUPPORTED_SLOT_INTERVALS.join(', ')}`
      );
    } else {
      sanitized.slot_duration_minutes = slotDuration as SlotIntervalMinutes;
    }
  }

  // 2. Optional appointment_duration_minutes
  if (obj.appointment_duration_minutes !== undefined && obj.appointment_duration_minutes !== null) {
    const apptDuration = Number(obj.appointment_duration_minutes);
    if (!SUPPORTED_APPOINTMENT_DURATIONS.includes(apptDuration as AppointmentDurationMinutes)) {
      errors.push(
        `Invalid appointment_duration_minutes (${obj.appointment_duration_minutes}). Must be one of: ${SUPPORTED_APPOINTMENT_DURATIONS.join(', ')}`
      );
    } else {
      sanitized.appointment_duration_minutes = apptDuration as AppointmentDurationMinutes;
    }
  }

  // 3. Optional weekly_schedule
  if (obj.weekly_schedule && typeof obj.weekly_schedule === 'object') {
    // If a full weekly schedule is provided, we can validate it through canonical validation
    const tempFullConfig: any = {
      slot_duration_minutes: sanitized.slot_duration_minutes ?? DEFAULT_CLINIC_SCHEDULE.slot_duration_minutes,
      appointment_duration_minutes: sanitized.appointment_duration_minutes ?? DEFAULT_CLINIC_SCHEDULE.appointment_duration_minutes,
      weekly_schedule: obj.weekly_schedule,
    };

    const fullVal = validateClinicScheduleConfig(tempFullConfig);
    if (!fullVal.valid) {
      errors.push(...fullVal.errors);
    } else if (fullVal.sanitized) {
      sanitized.weekly_schedule = fullVal.sanitized.weekly_schedule;
    }
  }

  if (errors.length > 0) {
    return { valid: false, errors };
  }

  return { valid: true, errors: [], sanitized };
}

// GET: Fetch organization schedule and optionally branch override
export async function GET(request: Request) {
  try {
    const authResult = await authorizeRequest(request);
    if (!authResult.authorized) {
      return NextResponse.json({ error: authResult.error }, { status: authResult.status || 403 });
    }

    const { client, organizationId } = authResult;
    const { searchParams } = new URL(request.url);
    const clinicId = searchParams.get('clinic_id');

    // 1. Fetch all clinics in organization for navigation
    const { data: clinics, error: clinicsErr } = await client
      .from('clinics')
      .select('id, name, code, is_active, city')
      .eq('organization_id', organizationId)
      .order('created_at', { ascending: true });

    if (clinicsErr) {
      console.error('[API Scheduling GET Clinics Error]:', clinicsErr);
    }

    // 2. Fetch organization_settings
    const { data: settingsRow, error: settingsErr } = await client
      .from('organization_settings')
      .select('workflow_json')
      .eq('organization_id', organizationId)
      .maybeSingle();

    if (settingsErr) {
      console.error('[API Scheduling GET Settings Error]:', settingsErr);
    }

    const workflowJson = (settingsRow?.workflow_json as Record<string, any>) || {};
    const orgSchedulingRaw = workflowJson.scheduling || DEFAULT_CLINIC_SCHEDULE;

    // Validate and sanitize org schedule
    const orgVal = validateClinicScheduleConfig(orgSchedulingRaw);
    const orgSchedule = orgVal.valid && orgVal.sanitized ? orgVal.sanitized : DEFAULT_CLINIC_SCHEDULE;

    const allBranchOverrides = (workflowJson.branch_schedules as Record<string, any>) || {};

    if (clinicId) {
      // Verify clinic belongs to organization
      const clinicRow = clinics?.find((c: any) => c.id === clinicId);
      if (!clinicRow) {
        return NextResponse.json(
          { error: 'Branch not found in your clinic organization.' },
          { status: 404 }
        );
      }

      const branchOverride = allBranchOverrides[clinicId] || null;
      const effectiveSchedule = resolveEffectiveClinicSchedule(orgSchedule, branchOverride, clinicId);

      return NextResponse.json({
        success: true,
        organizationId,
        branches: clinics || [],
        selectedClinic: clinicRow,
        orgSchedule,
        branchOverride,
        effectiveSchedule,
        isOverride: Boolean(effectiveSchedule.is_branch_override),
        allBranchOverrides,
      });
    }

    return NextResponse.json({
      success: true,
      organizationId,
      branches: clinics || [],
      orgSchedule,
      allBranchOverrides,
    });
  } catch (err: any) {
    console.error('[API Scheduling GET Error]:', err);
    return NextResponse.json(
      { error: err?.message || 'Failed to fetch clinic scheduling settings.' },
      { status: 500 }
    );
  }
}

// POST: Save organization schedule or branch-specific override
export async function POST(request: Request) {
  try {
    const authResult = await authorizeRequest(request, {
      requiredPermission: 'org.manage',
    });

    if (!authResult.authorized) {
      return NextResponse.json({ error: authResult.error }, { status: authResult.status || 403 });
    }

    const { client, organizationId } = authResult;
    const body = await request.json();
    const { clinic_id, reset_to_default, schedule } = body;

    // Fetch existing organization_settings row to guarantee atomic JSONB updates
    const { data: existingRow, error: fetchErr } = await client
      .from('organization_settings')
      .select('id, workflow_json')
      .eq('organization_id', organizationId)
      .maybeSingle();

    if (fetchErr) {
      console.error('[API Scheduling POST Fetch Error]:', fetchErr);
      return NextResponse.json(
        { error: 'Failed to retrieve clinic settings for update.' },
        { status: 500 }
      );
    }

    const existingWorkflow = (existingRow?.workflow_json as Record<string, any>) || {};
    const existingBranchSchedules = {
      ...((existingWorkflow.branch_schedules as Record<string, any>) || {}),
    };

    // =========================================================================
    // BRANCH-SPECIFIC SCHEDULE CONFIGURATION
    // =========================================================================
    if (clinic_id) {
      // 1. Verify branch ownership: clinic must belong to caller's organization
      const { data: clinicRow, error: clinicErr } = await client
        .from('clinics')
        .select('id, name, code, organization_id')
        .eq('id', clinic_id)
        .eq('organization_id', organizationId)
        .maybeSingle();

      if (clinicErr || !clinicRow) {
        return NextResponse.json(
          { error: 'Branch not found in your clinic organization.' },
          { status: 404 }
        );
      }

      // Case A: Reset branch to organization default
      if (reset_to_default === true) {
        delete existingBranchSchedules[clinic_id];

        const updatedWorkflow = {
          ...existingWorkflow,
          branch_schedules: existingBranchSchedules,
        };

        const { error: saveErr } = await client
          .from('organization_settings')
          .update({
            workflow_json: updatedWorkflow,
            updated_at: new Date().toISOString(),
          })
          .eq('organization_id', organizationId);

        if (saveErr) {
          console.error('[API Scheduling Reset Branch Error]:', saveErr);
          return NextResponse.json({ error: saveErr.message }, { status: 400 });
        }

        const orgSchedule = existingWorkflow.scheduling || DEFAULT_CLINIC_SCHEDULE;
        const effectiveSchedule = resolveEffectiveClinicSchedule(orgSchedule, undefined, clinic_id);

        return NextResponse.json({
          success: true,
          message: `Branch "${clinicRow.name}" schedule reset to organization defaults.`,
          isOverride: false,
          effectiveSchedule,
          allBranchOverrides: existingBranchSchedules,
        });
      }

      // Case B: Save branch override
      if (!schedule || typeof schedule !== 'object') {
        return NextResponse.json(
          { error: 'Missing schedule configuration payload for branch override.' },
          { status: 400 }
        );
      }

      const branchVal = validatePartialScheduleConfig(schedule);
      if (!branchVal.valid || !branchVal.sanitized) {
        return NextResponse.json(
          {
            error: 'Invalid branch schedule configuration.',
            details: branchVal.errors,
          },
          { status: 400 }
        );
      }

      // Update ONLY this branch's override, leaving other branches completely untouched
      existingBranchSchedules[clinic_id] = branchVal.sanitized;

      const updatedWorkflow = {
        ...existingWorkflow,
        branch_schedules: existingBranchSchedules,
      };

      const { error: saveErr } = await client
        .from('organization_settings')
        .update({
          workflow_json: updatedWorkflow,
          updated_at: new Date().toISOString(),
        })
        .eq('organization_id', organizationId);

      if (saveErr) {
        console.error('[API Scheduling Save Branch Override Error]:', saveErr);
        return NextResponse.json({ error: saveErr.message }, { status: 400 });
      }

      const orgSchedule = existingWorkflow.scheduling || DEFAULT_CLINIC_SCHEDULE;
      const effectiveSchedule = resolveEffectiveClinicSchedule(
        orgSchedule,
        branchVal.sanitized,
        clinic_id
      );

      return NextResponse.json({
        success: true,
        message: `Branch "${clinicRow.name}" schedule override saved successfully.`,
        isOverride: true,
        branchOverride: branchVal.sanitized,
        effectiveSchedule,
        allBranchOverrides: existingBranchSchedules,
      });
    }

    // =========================================================================
    // ORGANIZATION DEFAULT SCHEDULE CONFIGURATION
    // =========================================================================
    if (!schedule || typeof schedule !== 'object') {
      return NextResponse.json(
        { error: 'Missing schedule configuration payload for organization default.' },
        { status: 400 }
      );
    }

    const orgVal = validateClinicScheduleConfig(schedule);
    if (!orgVal.valid || !orgVal.sanitized) {
      return NextResponse.json(
        {
          error: 'Invalid organization schedule configuration.',
          details: orgVal.errors,
        },
        { status: 400 }
      );
    }

    // Crucial Migration 17 Compatibility:
    // Synchronize top-level duration mirrors so Migration 17 triggers and RPCs
    // resolve the exact same duration when explicit duration is omitted.
    const updatedWorkflow = {
      ...existingWorkflow,
      scheduling: orgVal.sanitized,
      slot_duration_minutes: orgVal.sanitized.slot_duration_minutes,
      appointment_duration_minutes: orgVal.sanitized.appointment_duration_minutes,
    };

    let saveError: any = null;
    if (existingRow) {
      const { error } = await client
        .from('organization_settings')
        .update({
          workflow_json: updatedWorkflow,
          updated_at: new Date().toISOString(),
        })
        .eq('organization_id', organizationId);
      saveError = error;
    } else {
      const { error } = await client.from('organization_settings').insert({
        organization_id: organizationId,
        workflow_json: updatedWorkflow,
        updated_at: new Date().toISOString(),
      });
      saveError = error;
    }

    if (saveError) {
      console.error('[API Scheduling Save Org Default Error]:', saveError);
      return NextResponse.json({ error: saveError.message }, { status: 400 });
    }

    return NextResponse.json({
      success: true,
      message: 'Organization OPD schedule and working hours updated successfully.',
      schedule: orgVal.sanitized,
      allBranchOverrides: existingBranchSchedules,
    });
  } catch (err: any) {
    console.error('[API Scheduling POST Error]:', err);
    return NextResponse.json(
      { error: err?.message || 'Failed to update clinic scheduling settings.' },
      { status: 500 }
    );
  }
}
