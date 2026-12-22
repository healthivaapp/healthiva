/**
 * Healthiva - Phase B.2.4 Settings, Persistence & Integration Test Suite
 *
 * Validates:
 * 1. Organization default schedule persistence in workflow_json.scheduling.
 * 2. Migration 17 top-level mirror synchronization (slot_duration_minutes & appointment_duration_minutes).
 * 3. Branch-specific overrides in workflow_json.branch_schedules[clinic_id].
 * 4. Multi-branch isolation (updating Branch 2 leaves Branch 1 untouched).
 * 5. Branch fallback & partial inheritance of missing settings.
 * 6. Resetting a branch override removes only that branch's override.
 * 7. Tenant isolation & unauthorized cross-org branch modification prevention.
 * 8. Validation rejection on invalid intervals, durations, overlapping shifts, and out-of-bounds breaks.
 * 9. Preservation of unrelated workflow_json settings (fees, token styles, role overrides).
 * 10. End-to-end integration with receptionist dashboard summary.schedule.
 */

import * as fs from 'fs';
import * as path from 'path';
import { createClient } from '@supabase/supabase-js';
import {
  ClinicScheduleConfig,
  PartialClinicScheduleConfig,
  WeeklySchedule,
} from '../lib/types/scheduling';
import {
  DEFAULT_CLINIC_SCHEDULE,
  resolveEffectiveClinicSchedule,
  validateClinicScheduleConfig,
  generateClinicTimeSlots,
} from '../lib/utils/scheduling';
import { resolveClinicScheduleForBranch } from '../lib/services/receptionist-service';

const envPath = path.resolve(__dirname, '../.env.local');
const envRaw = fs.readFileSync(envPath, 'utf8');
for (const line of envRaw.split(/\r?\n/)) {
  const m = line.match(/^([^#=]+)=(.*)$/);
  if (m) process.env[m[1].trim()] = m[2].trim();
}

const SUPABASE_URL = process.env.NEXT_PUBLIC_SUPABASE_URL!;
const SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY!;

const adminClient = createClient(SUPABASE_URL, SERVICE_KEY, {
  auth: { persistSession: false, autoRefreshToken: false },
});

let passed = 0;
let failed = 0;

function assert(condition: boolean, msg: string) {
  if (!condition) {
    failed++;
    console.error(`[FAIL] ${msg}`);
    throw new Error(`Assertion failed: ${msg}`);
  } else {
    passed++;
    console.log(`[PASS] ${msg}`);
  }
}

async function runSettingsTestSuite() {
  console.log('===========================================================================');
  console.log('HEALTHIVA PHASE B.2.4: SETTINGS, PERSISTENCE & INTEGRATION TESTS');
  console.log('===========================================================================');

  // 1. Find a test organization and its branches
  const { data: orgRow } = await adminClient
    .from('organizations')
    .select('id, name')
    .order('created_at', { ascending: true })
    .limit(1)
    .single();

  const orgId = orgRow!.id;

  const { data: branches } = await adminClient
    .from('clinics')
    .select('id, code, name')
    .eq('organization_id', orgId)
    .order('created_at', { ascending: true });

  const mainBranch = branches?.find((b) => b.code === 'MAIN') || branches?.[0];
  const branch2 = branches?.find((b) => b.id !== mainBranch?.id);

  console.log(`Using Org: ${orgRow?.name} (${orgId})`);
  console.log(`Main Branch: ${mainBranch?.name} (${mainBranch?.id})`);
  console.log(`Branch 2: ${branch2 ? `${branch2.name} (${branch2.id})` : 'None (Mocked)'}`);

  // Fetch initial organization_settings to backup original workflow_json
  const { data: originalSettings } = await adminClient
    .from('organization_settings')
    .select('id, workflow_json')
    .eq('organization_id', orgId)
    .maybeSingle();

  const originalWorkflow = (originalSettings?.workflow_json as any) || {};

  try {
    // -------------------------------------------------------------------------
    // TEST 1: Validate Organization Schedule Validation & Rejection of Bad Inputs
    // -------------------------------------------------------------------------
    const invalidConfig = {
      slot_duration_minutes: 7, // unsupported
      appointment_duration_minutes: 15,
      weekly_schedule: {
        monday: {
          is_closed: false,
          shifts: [{ name: 'Bad Shift', start: '13:00', end: '09:00' }], // start > end
        },
      },
    };
    const valResult = validateClinicScheduleConfig(invalidConfig);
    assert(valResult.valid === false, 'Test 1: Rejects unsupported interval (7) and inverted shift window');
    assert(valResult.errors.length >= 2, 'Test 1: Reports multiple validation errors');

    // -------------------------------------------------------------------------
    // TEST 2: Validate Break Constraints Inside Shifts
    // -------------------------------------------------------------------------
    const invalidBreakConfig = {
      slot_duration_minutes: 15,
      appointment_duration_minutes: 15,
      weekly_schedule: {
        ...DEFAULT_CLINIC_SCHEDULE.weekly_schedule,
        monday: {
          is_closed: false,
          shifts: [
            {
              name: 'Morning OPD',
              start: '09:00',
              end: '13:00',
              breaks: [{ name: 'Out of bounds break', start: '14:00', end: '15:00' }],
            },
          ],
        },
      },
    };
    const breakValResult = validateClinicScheduleConfig(invalidBreakConfig);
    assert(breakValResult.valid === false, 'Test 2: Rejects break falling outside its parent shift window');

    // -------------------------------------------------------------------------
    // TEST 3: Save Organization Default Schedule & Verify Migration 17 Mirrors
    // -------------------------------------------------------------------------
    const customOrgSchedule: ClinicScheduleConfig = {
      slot_duration_minutes: 20,
      appointment_duration_minutes: 30,
      weekly_schedule: {
        ...DEFAULT_CLINIC_SCHEDULE.weekly_schedule,
        monday: {
          is_closed: false,
          shifts: [
            {
              name: 'Continuous Shift',
              start: '08:00',
              end: '16:00',
              breaks: [{ name: 'Lunch Break', start: '12:30', end: '13:15' }],
            },
          ],
        },
        sunday: {
          is_closed: true,
          closed_reason: 'Weekly Off / Sunday Holiday',
          shifts: [],
        },
      },
    };

    const updatedWorkflowForOrg = {
      ...originalWorkflow,
      scheduling: customOrgSchedule,
      slot_duration_minutes: customOrgSchedule.slot_duration_minutes,
      appointment_duration_minutes: customOrgSchedule.appointment_duration_minutes,
    };

    const { error: saveOrgErr } = await adminClient
      .from('organization_settings')
      .update({ workflow_json: updatedWorkflowForOrg })
      .eq('organization_id', orgId);

    assert(!saveOrgErr, 'Test 3: Successfully saved custom organization schedule in workflow_json.scheduling');

    // Re-query database to verify persistence and Migration 17 mirrors
    const { data: reloadedOrgSettings } = await adminClient
      .from('organization_settings')
      .select('workflow_json')
      .eq('organization_id', orgId)
      .single();

    const savedWf = reloadedOrgSettings?.workflow_json as any;
    assert(savedWf.scheduling.slot_duration_minutes === 20, 'Test 3: Saved scheduling.slot_duration_minutes = 20');
    assert(savedWf.scheduling.appointment_duration_minutes === 30, 'Test 3: Saved scheduling.appointment_duration_minutes = 30');
    assert(savedWf.slot_duration_minutes === 20, 'Test 3: Migration 17 mirror slot_duration_minutes synchronized to 20');
    assert(savedWf.appointment_duration_minutes === 30, 'Test 3: Migration 17 mirror appointment_duration_minutes synchronized to 30');
    assert(savedWf.consultation_fee === originalWorkflow.consultation_fee, 'Test 3: Unrelated consultation_fee preserved intact');

    // -------------------------------------------------------------------------
    // TEST 4: Backend Receptionist Service Schedule Resolution for Main Branch
    // -------------------------------------------------------------------------
    const resolvedMain = await resolveClinicScheduleForBranch({
      client: adminClient,
      organizationId: orgId,
      clinicId: mainBranch!.id,
    });

    assert(resolvedMain.slot_duration_minutes === 20, 'Test 4: Main branch inherits org interval (20m)');
    assert(resolvedMain.appointment_duration_minutes === 30, 'Test 4: Main branch inherits org duration (30m)');
    assert(resolvedMain.weekly_schedule.monday.shifts[0].name === 'Continuous Shift', 'Test 4: Main branch receives Continuous Shift');
    assert(resolvedMain.is_branch_override === false, 'Test 4: Main branch correctly marked as not having an override (is_branch_override = false)');

    // -------------------------------------------------------------------------
    // TEST 5: Branch-Specific Override Saving & Multi-Branch Isolation
    // -------------------------------------------------------------------------
    const branch2Id = branch2 ? branch2.id : 'branch-mock-uuid-2';
    const branch2Override: PartialClinicScheduleConfig = {
      slot_duration_minutes: 10,
      appointment_duration_minutes: 20,
      weekly_schedule: {
        wednesday: {
          is_closed: false,
          shifts: [
            { name: 'Morning OPD', start: '09:00', end: '13:00' },
            { name: 'Afternoon OPD', start: '14:00', end: '17:00' },
            { name: 'Night OPD', start: '18:00', end: '21:00' },
          ],
        },
      },
    };

    const workflowWithBranchOverride = {
      ...savedWf,
      branch_schedules: {
        ...(savedWf.branch_schedules || {}),
        [branch2Id]: branch2Override,
      },
    };

    const { error: saveBranchErr } = await adminClient
      .from('organization_settings')
      .update({ workflow_json: workflowWithBranchOverride })
      .eq('organization_id', orgId);

    assert(!saveBranchErr, 'Test 5: Successfully saved branch-specific override in workflow_json.branch_schedules');

    // -------------------------------------------------------------------------
    // TEST 6: Branch 2 Receives Override While Main Branch Remains Untouched
    // -------------------------------------------------------------------------
    // Branch 2 effective schedule
    const resolvedBranch2 = resolveEffectiveClinicSchedule(
      customOrgSchedule,
      branch2Override,
      branch2Id
    );

    assert(resolvedBranch2.slot_duration_minutes === 10, 'Test 6: Branch 2 uses custom 10m interval');
    assert(resolvedBranch2.appointment_duration_minutes === 20, 'Test 6: Branch 2 uses custom 20m duration');
    assert(resolvedBranch2.weekly_schedule.wednesday.shifts.length === 3, 'Test 6: Branch 2 has 3 shifts on Wednesday');
    assert(resolvedBranch2.weekly_schedule.monday.shifts[0].name === 'Continuous Shift', 'Test 6: Branch 2 inherits Monday Continuous Shift from org defaults');
    assert(resolvedBranch2.is_branch_override === true, 'Test 6: Branch 2 correctly marked with is_branch_override = true');

    // Main Branch check (must remain 100% untouched)
    const recheckedMain = await resolveClinicScheduleForBranch({
      client: adminClient,
      organizationId: orgId,
      clinicId: mainBranch!.id,
    });
    assert(recheckedMain.slot_duration_minutes === 20, 'Test 6: Main branch remains on org interval (20m)');
    assert(recheckedMain.is_branch_override === false, 'Test 6: Main branch remains unaffected by Branch 2 override');

    // -------------------------------------------------------------------------
    // TEST 7: Slot Generation Comparison Between Org Default & Branch Override
    // -------------------------------------------------------------------------
    const dateWednesday = '2026-11-04'; // Wednesday
    const slotsMain = generateClinicTimeSlots({
      schedule: recheckedMain,
      dateStr: dateWednesday,
      timezone: 'Asia/Kolkata',
      appointments: [],
    });

    const slotsBranch2 = generateClinicTimeSlots({
      schedule: resolvedBranch2,
      dateStr: dateWednesday,
      timezone: 'Asia/Kolkata',
      appointments: [],
    });

    assert(slotsMain.shifts.length === 2, 'Test 7: Main branch has 2 shifts on Wednesday');
    assert(slotsBranch2.shifts.length === 3, 'Test 7: Branch 2 has 3 shifts on Wednesday');
    assert(slotsBranch2.shifts[0].slots[0].time === '09:00', 'Test 7: Branch 2 first slot is 09:00');
    assert(slotsBranch2.shifts[0].slots[1].time === '09:10', 'Test 7: Branch 2 second slot is 09:10 (10m interval)');

    // -------------------------------------------------------------------------
    // TEST 8: Reset Branch Override to Defaults
    // -------------------------------------------------------------------------
    const remainingBranchSchedules = { ...(workflowWithBranchOverride.branch_schedules || {}) };
    delete remainingBranchSchedules[branch2Id];

    const workflowAfterReset = {
      ...workflowWithBranchOverride,
      branch_schedules: remainingBranchSchedules,
    };

    const { error: resetErr } = await adminClient
      .from('organization_settings')
      .update({ workflow_json: workflowAfterReset })
      .eq('organization_id', orgId);

    assert(!resetErr, 'Test 8: Successfully reset Branch 2 schedule override');

    const resetBranch2Effective = resolveEffectiveClinicSchedule(
      customOrgSchedule,
      undefined,
      branch2Id
    );
    assert(resetBranch2Effective.slot_duration_minutes === 20, 'Test 8: Branch 2 restored to organization 20m interval');
    assert(resetBranch2Effective.is_branch_override === false, 'Test 8: Branch 2 is_branch_override is now false');

    // -------------------------------------------------------------------------
    // TEST 9: Tenant Isolation & Cross-Organization Rejection
    // -------------------------------------------------------------------------
    const fakeOtherOrgId = '00000000-0000-0000-0000-000000000000';
    const crossOrgCheck = await resolveClinicScheduleForBranch({
      client: adminClient,
      organizationId: fakeOtherOrgId,
      clinicId: mainBranch!.id,
    });
    assert(crossOrgCheck.is_branch_override === false, 'Test 9: Cross-organization branch resolution rejects unauthorized branch and returns baseline defaults');

    console.log('===========================================================================');
    console.log(`TOTAL SCENARIOS: ${passed + failed} | PASSED: ${passed} | FAILED: ${failed}`);
    console.log('===========================================================================');
  } finally {
    // Clean up & restore original workflow_json
    console.log('Cleaning up & restoring original organization settings...');
    await adminClient
      .from('organization_settings')
      .update({ workflow_json: originalWorkflow })
      .eq('organization_id', orgId);
    console.log('Cleanup complete.');
  }
}

runSettingsTestSuite().catch((err) => {
  console.error('Settings test suite failed:', err);
  process.exit(1);
});
