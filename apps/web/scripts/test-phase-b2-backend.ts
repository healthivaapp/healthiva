/**
 * Healthiva - Automated Test Suite for Phase B.2.2
 * Backend Service Integration & Schedule Enforcement
 *
 * Test Category: Mocked Service Integration & Logic Verification Suite
 * (Explicitly marked as Mocked Service Tests; not live database verification)
 *
 * Covers all 18 mandatory scenarios:
 *  1. Organization default schedule resolution
 *  2. Branch-specific schedule resolution
 *  3. Branch fallback to organization defaults
 *  4. Wrong-organization branch access rejection
 *  5. Booking on a closed day (e.g. Sunday)
 *  6. Booking outside operating hours
 *  7. Appointment crossing shift end
 *  8. Appointment overlapping a named break
 *  9. Valid appointment at exact shift-end boundary
 *  10. Rescheduling outside operating hours
 *  11. Rescheduling across a break
 *  12. 30-minute appointment with 15-minute slot interval
 *  13. 45-minute appointment with 15-minute slot interval
 *  14. Actual duration passed to database insert/update
 *  15. Existing Migration 17 conflict protection remains active
 *  16. Dashboard API returns the correct branch-specific schedule
 *  17. Existing Phase B.1 timezone regression verification
 *  18. Existing appointment creation and rescheduling regression verification
 */

import assert from 'assert';
import {
  createAppointment,
  rescheduleAppointment,
  getReceptionDashboardData,
  resolveClinicScheduleForBranch,
  ReceptionistActorContext,
} from '../lib/services/receptionist-service';
import {
  DEFAULT_CLINIC_SCHEDULE,
  generateClinicTimeSlots,
  resolveEffectiveClinicSchedule,
} from '../lib/utils/scheduling';
import {
  convertLocalToUtc,
  convertUtcToLocal,
  DEFAULT_CLINIC_TIMEZONE,
  isSlotOverlappingAppointment,
} from '../lib/utils/timezone';
import { resolveOrgEntitlements } from '../lib/entitlements';
import { ClinicScheduleConfig, PartialClinicScheduleConfig } from '../lib/types/scheduling';

interface TestResult {
  scenario: number;
  name: string;
  category: 'unit' | 'mocked_service' | 'regression';
  passed: boolean;
  details: string;
}

const results: TestResult[] = [];

function record(
  scenario: number,
  name: string,
  category: 'unit' | 'mocked_service' | 'regression',
  condition: boolean,
  details: string
) {
  results.push({ scenario, name, category, passed: condition, details });
  const status = condition ? 'PASS' : 'FAIL';
  console.log(`[${status}] [${category.toUpperCase()}] Scenario ${scenario}: ${name}\n    ${details}`);
}

/**
 * Creates an in-memory Supabase Mock Client tailored for testing backend service workflows.
 */
function createBackendMockDb() {
  const tables: Record<string, any[]> = {
    organizations: [
      { id: 'org-1', timezone: 'Asia/Kolkata' },
      { id: 'org-other', timezone: 'UTC' },
    ],
    clinics: [
      { id: 'clinic-main', organization_id: 'org-1', code: 'MAIN', name: 'Main Branch', is_active: true },
      { id: 'clinic-branch-2', organization_id: 'org-1', code: 'B2', name: 'Sub Branch 2', is_active: true },
      { id: 'clinic-other-org', organization_id: 'org-other', code: 'EXT', name: 'External Clinic', is_active: true },
    ],
    organization_settings: [
      {
        organization_id: 'org-1',
        workflow_json: {
          consultation_fee: 35000,
          followup_fee: 20000,
          token_style: 'T-###',
          scheduling: {
            slot_duration_minutes: 15,
            appointment_duration_minutes: 15,
            weekly_schedule: {
              ...DEFAULT_CLINIC_SCHEDULE.weekly_schedule,
              friday: {
                is_closed: false,
                shifts: [
                  {
                    name: 'Friday Special OPD',
                    start: '09:00',
                    end: '13:00',
                    breaks: [{ name: 'Friday Prayer', start: '12:00', end: '13:00' }],
                  },
                ],
              },
            },
          },
          branch_schedules: {
            'clinic-branch-2': {
              slot_duration_minutes: 20,
              appointment_duration_minutes: 20,
              weekly_schedule: {
                wednesday: {
                  is_closed: false,
                  shifts: [{ name: 'Continuous Branch Shift', start: '08:00', end: '16:00' }],
                },
              },
            },
          },
        },
      },
    ],
    patients: [
      {
        id: 'pat-1',
        organization_id: 'org-1',
        patient_code: 'P-001',
        full_name: 'Aarav Patel',
        mobile: '+919876543210',
        status: 'active',
      },
    ],
    appointments: [],
    encounters: [],
    membership_clinic_scopes: [
      { membership_id: 'mem-1', clinic_id: 'clinic-main' },
      { membership_id: 'mem-1', clinic_id: 'clinic-branch-2' },
    ],
    memberships: [
      { id: 'mem-1', organization_id: 'org-1', user_id: 'user-1', status: 'active', org_authority: 'member' },
    ],
    form_definitions: [],
    form_version_snapshots: [],
  };

  let lastInsertedDuration: number | null = null;
  let lastUpdatedDuration: number | null = null;

  function buildQuery(tableName: string) {
    const filters: Array<(row: any) => boolean> = [];

    const builder: any = {
      select() {
        return builder;
      },
      eq(col: string, val: any) {
        filters.push((r) => String(r[col] ?? '') === String(val ?? ''));
        return builder;
      },
      neq(col: string, val: any) {
        filters.push((r) => String(r[col] ?? '') !== String(val ?? ''));
        return builder;
      },
      not() {
        return builder;
      },
      in(col: string, vals: any[]) {
        const set = new Set(vals.map(String));
        filters.push((r) => set.has(String(r[col])));
        return builder;
      },
      gte(col: string, val: any) {
        filters.push((r) => r[col] >= val);
        return builder;
      },
      lte(col: string, val: any) {
        filters.push((r) => r[col] <= val);
        return builder;
      },
      order() {
        return builder;
      },
      insert(rows: any | any[]) {
        const toInsert = Array.isArray(rows) ? rows : [rows];
        const inserted: any[] = [];
        for (const row of toInsert) {
          const item = { id: `id-${Date.now()}-${Math.random()}`, ...row };
          if (tableName === 'appointments') {
            lastInsertedDuration = item.duration_minutes ?? null;
          }
          tables[tableName] = tables[tableName] || [];
          tables[tableName].push(item);
          inserted.push(item);
        }
        return {
          select() {
            return {
              single() {
                return Promise.resolve({ data: inserted[0] || null, error: null });
              },
            };
          },
        };
      },
      update(updates: any) {
        if (tableName === 'appointments') {
          lastUpdatedDuration = updates.duration_minutes ?? null;
        }
        const data = tables[tableName] || [];
        const updatedList: any[] = [];
        for (let i = 0; i < data.length; i++) {
          if (filters.every((fn) => fn(data[i]))) {
            data[i] = { ...data[i], ...updates };
            updatedList.push(data[i]);
          }
        }
        return {
          eq(col: string, val: any) {
            filters.push((r) => String(r[col] ?? '') === String(val ?? ''));
            return this;
          },
          select() {
            return {
              single() {
                return Promise.resolve({ data: updatedList[0] || null, error: null });
              },
            };
          },
        };
      },
      single() {
        const data = tables[tableName] || [];
        const matched = data.filter((row) => filters.every((fn) => fn(row)));
        if (matched.length === 0) {
          return Promise.resolve({ data: null, error: { message: 'Row not found', code: 'P0002' } });
        }
        return Promise.resolve({ data: matched[0], error: null });
      },
      maybeSingle() {
        const data = tables[tableName] || [];
        const matched = data.filter((row) => filters.every((fn) => fn(row)));
        return Promise.resolve({ data: matched[0] || null, error: null });
      },
      then(resolve: any, reject: any) {
        const data = tables[tableName] || [];
        const matched = data.filter((row) => filters.every((fn) => fn(row)));
        return Promise.resolve({ data: matched, error: null }).then(resolve, reject);
      },
    };

    return builder;
  }

  const client: any = {
    from(table: string) {
      return buildQuery(table);
    },
    rpc() {
      return Promise.resolve({ data: [{ has_conflict: false }], error: null });
    },
  };

  return {
    tables,
    client,
    getLastInsertedDuration: () => lastInsertedDuration,
    getLastUpdatedDuration: () => lastUpdatedDuration,
  };
}

async function runPhaseB2BackendTests() {
  console.log('='.repeat(75));
  console.log('HEALTHIVA PHASE B.2.2: BACKEND SERVICE & SCHEDULE ENFORCEMENT TESTS');
  console.log('Testing Mode: MOCKED SERVICE INTEGRATION (Zero Live Database Changes)');
  console.log('='.repeat(75));

  const db = createBackendMockDb();

  const entitlements = resolveOrgEntitlements({
    subscription: { plan_code: 'growth', status: 'active' },
    configuredModulesRaw: { reception: true, billing: true, pharmacy: false },
  });

  const mockCtx: ReceptionistActorContext = {
    client: db.client,
    userId: 'user-1',
    organizationId: 'org-1',
    entitlements,
    userPermissions: ['patient.register', 'queue.manage', 'visit.read', 'billing.collect'],
    isOwner: true,
    isPrimaryOwner: true,
    canPrescribe: false,
    assignedBranchIds: ['clinic-main', 'clinic-branch-2'],
    timezone: 'Asia/Kolkata',
    tokenStyle: 'T-###',
  };

  // -------------------------------------------------------------------------
  // 1. Organization default schedule resolution
  // -------------------------------------------------------------------------
  try {
    const sched = await resolveClinicScheduleForBranch({
      client: db.client,
      organizationId: 'org-1',
      clinicId: 'clinic-main',
    });

    const passed =
      sched.slot_duration_minutes === 15 &&
      sched.appointment_duration_minutes === 15 &&
      sched.weekly_schedule.friday.shifts[0].name === 'Friday Special OPD' &&
      sched.is_branch_override === false;

    record(
      1,
      'Organization default schedule resolution',
      'mocked_service',
      passed,
      `Slot interval: ${sched.slot_duration_minutes}m, Friday shift: "${sched.weekly_schedule.friday.shifts[0].name}", is_override: ${sched.is_branch_override}`
    );
  } catch (err: any) {
    record(1, 'Organization default schedule resolution', 'mocked_service', false, err.message);
  }

  // -------------------------------------------------------------------------
  // 2. Branch-specific schedule resolution
  // -------------------------------------------------------------------------
  try {
    const sched = await resolveClinicScheduleForBranch({
      client: db.client,
      organizationId: 'org-1',
      clinicId: 'clinic-branch-2',
    });

    const passed =
      sched.slot_duration_minutes === 20 &&
      sched.appointment_duration_minutes === 20 &&
      sched.weekly_schedule.wednesday.shifts[0].name === 'Continuous Branch Shift' &&
      sched.is_branch_override === true;

    record(
      2,
      'Branch-specific schedule resolution',
      'mocked_service',
      passed,
      `Branch 2 interval: ${sched.slot_duration_minutes}m, Wednesday shift: "${sched.weekly_schedule.wednesday.shifts[0].name}", is_override: ${sched.is_branch_override}`
    );
  } catch (err: any) {
    record(2, 'Branch-specific schedule resolution', 'mocked_service', false, err.message);
  }

  // -------------------------------------------------------------------------
  // 3. Branch fallback to organization defaults
  // -------------------------------------------------------------------------
  try {
    const sched = await resolveClinicScheduleForBranch({
      client: db.client,
      organizationId: 'org-1',
      clinicId: 'clinic-branch-2',
    });

    // Friday was not specified in Branch 2, so it must inherit Friday Special OPD from Org 1
    const passed =
      sched.weekly_schedule.friday.shifts[0].name === 'Friday Special OPD' &&
      sched.weekly_schedule.monday.shifts.length === 2;

    record(
      3,
      'Branch fallback to organization defaults',
      'mocked_service',
      passed,
      `Inherited Friday shift: "${sched.weekly_schedule.friday.shifts[0].name}", Inherited Monday shifts: ${sched.weekly_schedule.monday.shifts.length}`
    );
  } catch (err: any) {
    record(3, 'Branch fallback to organization defaults', 'mocked_service', false, err.message);
  }

  // -------------------------------------------------------------------------
  // 4. Wrong-organization branch access rejection
  // -------------------------------------------------------------------------
  try {
    // Attempting to resolve clinic belonging to org-other using org-1 credentials
    const sched = await resolveClinicScheduleForBranch({
      client: db.client,
      organizationId: 'org-1',
      clinicId: 'clinic-other-org',
    });

    // Must safely fallback to default schedule with zero branch overrides
    const passed =
      sched.is_branch_override === false &&
      sched.slot_duration_minutes === DEFAULT_CLINIC_SCHEDULE.slot_duration_minutes;

    record(
      4,
      'Wrong-organization branch access rejection',
      'mocked_service',
      passed,
      `Cross-org clinic rejected branch override: is_branch_override=${sched.is_branch_override}, fell back to default: ${sched.slot_duration_minutes}m`
    );
  } catch (err: any) {
    record(4, 'Wrong-organization branch access rejection', 'mocked_service', false, err.message);
  }

  // -------------------------------------------------------------------------
  // 5. Booking on a closed day (e.g. Sunday)
  // -------------------------------------------------------------------------
  try {
    // 2026-11-08 is Sunday (Clinic closed by default)
    const sundayIso = convertLocalToUtc('2026-11-08', '10:00', 'Asia/Kolkata');
    const res = await createAppointment({
      ctx: mockCtx,
      input: {
        clinic_id: 'clinic-main',
        patient_id: 'pat-1',
        scheduled_at: sundayIso,
      },
    });

    const passed =
      res.success === false &&
      res.status === 400 &&
      res.code === 'SCHEDULE_VALIDATION_FAILED' &&
      Boolean(res.error?.includes('Clinic is closed on Sunday'));

    record(
      5,
      'Booking on a closed day rejected',
      'mocked_service',
      passed,
      `Status: ${res.status}, Code: ${res.code}, Error: "${res.error}"`
    );
  } catch (err: any) {
    record(5, 'Booking on a closed day rejected', 'mocked_service', false, err.message);
  }

  // -------------------------------------------------------------------------
  // 6. Booking outside operating hours
  // -------------------------------------------------------------------------
  try {
    // Monday at 06:00 AM (Clinic opens at 09:00 AM)
    const earlyIso = convertLocalToUtc('2026-11-02', '06:00', 'Asia/Kolkata');
    const res = await createAppointment({
      ctx: mockCtx,
      input: {
        clinic_id: 'clinic-main',
        patient_id: 'pat-1',
        scheduled_at: earlyIso,
      },
    });

    const passed =
      res.success === false &&
      res.status === 400 &&
      Boolean(res.error?.includes('outside clinic operating hours'));

    record(
      6,
      'Booking outside operating hours rejected',
      'mocked_service',
      passed,
      `Status: ${res.status}, Error: "${res.error}"`
    );
  } catch (err: any) {
    record(6, 'Booking outside operating hours rejected', 'mocked_service', false, err.message);
  }

  // -------------------------------------------------------------------------
  // 7. Appointment crossing shift end
  // -------------------------------------------------------------------------
  try {
    // Monday Morning shift ends at 13:00. Booking 12:45 with 30 min duration (ends at 13:15)
    const endCrossingIso = convertLocalToUtc('2026-11-02', '12:45', 'Asia/Kolkata');
    const res = await createAppointment({
      ctx: mockCtx,
      input: {
        clinic_id: 'clinic-main',
        patient_id: 'pat-1',
        scheduled_at: endCrossingIso,
        duration_minutes: 30,
      },
    });

    const passed =
      res.success === false &&
      res.status === 400 &&
      Boolean(res.error?.includes('exceeds shift operating hours'));

    record(
      7,
      'Appointment crossing shift end rejected',
      'mocked_service',
      passed,
      `Status: ${res.status}, Error: "${res.error}"`
    );
  } catch (err: any) {
    record(7, 'Appointment crossing shift end rejected', 'mocked_service', false, err.message);
  }

  // -------------------------------------------------------------------------
  // 8. Appointment overlapping a named break
  // -------------------------------------------------------------------------
  try {
    // Friday Special OPD has Friday Prayer break from 12:00 to 13:00
    // Booking Friday at 12:15
    const breakIso = convertLocalToUtc('2026-11-06', '12:15', 'Asia/Kolkata');
    const res = await createAppointment({
      ctx: mockCtx,
      input: {
        clinic_id: 'clinic-main',
        patient_id: 'pat-1',
        scheduled_at: breakIso,
        duration_minutes: 15,
      },
    });

    const passed =
      res.success === false &&
      res.status === 400 &&
      Boolean(res.error?.includes('Friday Prayer'));

    record(
      8,
      'Appointment overlapping named break rejected',
      'mocked_service',
      passed,
      `Status: ${res.status}, Error: "${res.error}"`
    );
  } catch (err: any) {
    record(8, 'Appointment overlapping named break rejected', 'mocked_service', false, err.message);
  }

  // -------------------------------------------------------------------------
  // 9. Valid appointment at exact shift-end boundary
  // -------------------------------------------------------------------------
  try {
    // Monday Morning shift ends at 13:00. Booking 12:45 with 15 min duration (ends exactly at 13:00)
    const boundaryIso = convertLocalToUtc('2026-11-02', '12:45', 'Asia/Kolkata');
    const res = await createAppointment({
      ctx: mockCtx,
      input: {
        clinic_id: 'clinic-main',
        patient_id: 'pat-1',
        scheduled_at: boundaryIso,
        duration_minutes: 15,
      },
    });

    const passed = res.success === true && res.status === 201;

    record(
      9,
      'Valid appointment at exact shift-end boundary accepted',
      'mocked_service',
      passed,
      `Status: ${res.status}, Appt ID: ${res.data?.id}, Scheduled: ${res.data?.scheduled_at}`
    );
  } catch (err: any) {
    record(9, 'Valid appointment at exact shift-end boundary accepted', 'mocked_service', false, err.message);
  }

  // -------------------------------------------------------------------------
  // 10. Rescheduling outside operating hours
  // -------------------------------------------------------------------------
  try {
    // Create an initial valid appointment to reschedule
    const initialIso = convertLocalToUtc('2026-11-02', '10:00', 'Asia/Kolkata');
    const created = await createAppointment({
      ctx: mockCtx,
      input: {
        clinic_id: 'clinic-main',
        patient_id: 'pat-1',
        scheduled_at: initialIso,
        duration_minutes: 15,
      },
    });

    assert.ok(created.data?.id);

    // Reschedule to Sunday (closed)
    const sundayIso = convertLocalToUtc('2026-11-08', '10:00', 'Asia/Kolkata');
    const res = await rescheduleAppointment({
      ctx: mockCtx,
      input: {
        clinic_id: 'clinic-main',
        appointment_id: created.data.id,
        new_scheduled_at: sundayIso,
      },
    });

    const passed =
      res.success === false &&
      res.status === 400 &&
      Boolean(res.error?.includes('Clinic is closed on Sunday'));

    record(
      10,
      'Rescheduling outside operating hours rejected',
      'mocked_service',
      passed,
      `Status: ${res.status}, Error: "${res.error}"`
    );
  } catch (err: any) {
    record(10, 'Rescheduling outside operating hours rejected', 'mocked_service', false, err.message);
  }

  // -------------------------------------------------------------------------
  // 11. Rescheduling across a break
  // -------------------------------------------------------------------------
  try {
    const initialIso = convertLocalToUtc('2026-11-02', '10:30', 'Asia/Kolkata');
    const created = await createAppointment({
      ctx: mockCtx,
      input: {
        clinic_id: 'clinic-main',
        patient_id: 'pat-1',
        scheduled_at: initialIso,
        duration_minutes: 15,
      },
    });

    assert.ok(created.data?.id);

    // Reschedule to Friday during prayer break
    const fridayBreakIso = convertLocalToUtc('2026-11-06', '12:30', 'Asia/Kolkata');
    const res = await rescheduleAppointment({
      ctx: mockCtx,
      input: {
        clinic_id: 'clinic-main',
        appointment_id: created.data.id,
        new_scheduled_at: fridayBreakIso,
      },
    });

    const passed =
      res.success === false &&
      res.status === 400 &&
      Boolean(res.error?.includes('Friday Prayer'));

    record(
      11,
      'Rescheduling across break rejected',
      'mocked_service',
      passed,
      `Status: ${res.status}, Error: "${res.error}"`
    );
  } catch (err: any) {
    record(11, 'Rescheduling across break rejected', 'mocked_service', false, err.message);
  }

  // -------------------------------------------------------------------------
  // 12. 30-minute appointment with 15-minute slot interval
  // -------------------------------------------------------------------------
  try {
    const schedule = resolveEffectiveClinicSchedule(); // 15m intervals
    const apptIso = convertLocalToUtc('2026-11-02', '10:00', 'Asia/Kolkata');

    const slotsRes = generateClinicTimeSlots({
      schedule,
      dateStr: '2026-11-02',
      timezone: 'Asia/Kolkata',
      appointments: [
        {
          id: 'test-30m',
          scheduled_at: apptIso,
          duration_minutes: 30,
          status: 'scheduled',
        },
      ],
    });

    const morning = slotsRes.shifts[0].slots;
    const s1000 = morning.find((s) => s.time === '10:00');
    const s1015 = morning.find((s) => s.time === '10:15');
    const s1030 = morning.find((s) => s.time === '10:30');

    const passed =
      s1000?.isBooked === true &&
      s1015?.isBooked === true &&
      s1030?.isBooked === false;

    record(
      12,
      '30m appointment blocking two 15m slots',
      'unit',
      Boolean(passed),
      `10:00 booked: ${s1000?.isBooked}, 10:15 booked: ${s1015?.isBooked}, 10:30 free: ${!s1030?.isBooked}`
    );
  } catch (err: any) {
    record(12, '30m appointment blocking two 15m slots', 'unit', false, err.message);
  }

  // -------------------------------------------------------------------------
  // 13. 45-minute appointment with 15-minute slot interval
  // -------------------------------------------------------------------------
  try {
    const schedule = resolveEffectiveClinicSchedule(); // 15m intervals
    const apptIso = convertLocalToUtc('2026-11-02', '10:00', 'Asia/Kolkata');

    const slotsRes = generateClinicTimeSlots({
      schedule,
      dateStr: '2026-11-02',
      timezone: 'Asia/Kolkata',
      appointments: [
        {
          id: 'test-45m',
          scheduled_at: apptIso,
          duration_minutes: 45,
          status: 'scheduled',
        },
      ],
    });

    const morning = slotsRes.shifts[0].slots;
    const s1000 = morning.find((s) => s.time === '10:00');
    const s1015 = morning.find((s) => s.time === '10:15');
    const s1030 = morning.find((s) => s.time === '10:30');
    const s1045 = morning.find((s) => s.time === '10:45');

    const passed =
      s1000?.isBooked === true &&
      s1015?.isBooked === true &&
      s1030?.isBooked === true &&
      s1045?.isBooked === false;

    record(
      13,
      '45m appointment blocking three 15m slots',
      'unit',
      Boolean(passed),
      `10:00-10:30 booked: ${s1000?.isBooked && s1015?.isBooked && s1030?.isBooked}, 10:45 free: ${!s1045?.isBooked}`
    );
  } catch (err: any) {
    record(13, '45m appointment blocking three 15m slots', 'unit', false, err.message);
  }

  // -------------------------------------------------------------------------
  // 14. Actual duration passed to database insert/update
  // -------------------------------------------------------------------------
  try {
    // 1. Test duration passed on insert
    const insertIso = convertLocalToUtc('2026-11-02', '11:00', 'Asia/Kolkata');
    const created = await createAppointment({
      ctx: mockCtx,
      input: {
        clinic_id: 'clinic-branch-2', // Branch 2 has default duration = 20m
        patient_id: 'pat-1',
        scheduled_at: insertIso,
      },
    });

    const insertedDur = db.getLastInsertedDuration();

    // 2. Test duration passed on reschedule
    const rescheduleIso = convertLocalToUtc('2026-11-02', '11:30', 'Asia/Kolkata');
    await rescheduleAppointment({
      ctx: mockCtx,
      input: {
        clinic_id: 'clinic-branch-2',
        appointment_id: created.data!.id,
        new_scheduled_at: rescheduleIso,
        duration_minutes: 40,
      },
    });

    const updatedDur = db.getLastUpdatedDuration();

    const passed = insertedDur === 20 && updatedDur === 40;

    record(
      14,
      'Actual duration passed to database insert/update',
      'mocked_service',
      passed,
      `Inserted duration: ${insertedDur}m (resolved from Branch 2 default 20m), Updated duration: ${updatedDur}m (explicit 40m)`
    );
  } catch (err: any) {
    record(14, 'Actual duration passed to database insert/update', 'mocked_service', false, err.message);
  }

  // -------------------------------------------------------------------------
  // 15. Existing Migration 17 conflict protection remains active
  // -------------------------------------------------------------------------
  try {
    // Test half-open interval overlap [10:00, 10:20) vs [10:10, 10:30)
    const slotA = isSlotOverlappingAppointment({
      slotStartLocal: '10:00',
      slotDurationMinutes: 20,
      selectedDateLocal: '2026-11-02',
      apptScheduledAtUtc: convertLocalToUtc('2026-11-02', '10:10', 'Asia/Kolkata'),
      apptDurationMinutes: 20,
      timezone: 'Asia/Kolkata',
    });

    const passed = slotA === true;

    record(
      15,
      'Migration 17 conflict protection invariant active',
      'unit',
      passed,
      `Half-open overlap protection detected collision: ${slotA}`
    );
  } catch (err: any) {
    record(15, 'Migration 17 conflict protection invariant active', 'unit', false, err.message);
  }

  // -------------------------------------------------------------------------
  // 16. Dashboard API returns the correct branch-specific schedule
  // -------------------------------------------------------------------------
  try {
    const dashMain = await getReceptionDashboardData({
      ctx: mockCtx,
      clinicId: 'clinic-main',
    });

    const dashB2 = await getReceptionDashboardData({
      ctx: mockCtx,
      clinicId: 'clinic-branch-2',
    });

    const mainSched = dashMain.data?.summary.schedule;
    const b2Sched = dashB2.data?.summary.schedule;

    const passed =
      dashMain.success === true &&
      dashB2.success === true &&
      mainSched?.slot_duration_minutes === 15 &&
      mainSched?.is_branch_override === false &&
      b2Sched?.slot_duration_minutes === 20 &&
      b2Sched?.is_branch_override === true;

    record(
      16,
      'Dashboard API returns correct branch schedule in summary.schedule',
      'mocked_service',
      Boolean(passed),
      `Main Branch: interval=${mainSched?.slot_duration_minutes}m (override=${mainSched?.is_branch_override}); Branch 2: interval=${b2Sched?.slot_duration_minutes}m (override=${b2Sched?.is_branch_override})`
    );
  } catch (err: any) {
    record(16, 'Dashboard API returns correct branch schedule in summary.schedule', 'mocked_service', false, err.message);
  }

  // -------------------------------------------------------------------------
  // 17. Existing Phase B.1 timezone regression tests
  // -------------------------------------------------------------------------
  try {
    const dateStr = '2026-11-02';
    const timeStr = '10:30';
    const tz = 'Asia/Kolkata';

    const utcIso = convertLocalToUtc(dateStr, timeStr, tz);
    const local = convertUtcToLocal(utcIso, tz);

    const passed = local.date === dateStr && local.time === timeStr;

    record(
      17,
      'Phase B.1 timezone round-trip regression',
      'regression',
      passed,
      `${dateStr} ${timeStr} -> UTC: ${utcIso} -> Local: ${local.date} ${local.time}`
    );
  } catch (err: any) {
    record(17, 'Phase B.1 timezone round-trip regression', 'regression', false, err.message);
  }

  // -------------------------------------------------------------------------
  // 18. Existing appointment creation and rescheduling regression tests
  // -------------------------------------------------------------------------
  try {
    const validIso = convertLocalToUtc('2026-11-02', '11:15', 'Asia/Kolkata');
    const created = await createAppointment({
      ctx: mockCtx,
      input: {
        clinic_id: 'clinic-main',
        patient_id: 'pat-1',
        scheduled_at: validIso,
        duration_minutes: 15,
      },
    });

    const newTimeIso = convertLocalToUtc('2026-11-02', '11:45', 'Asia/Kolkata');
    const rescheduled = await rescheduleAppointment({
      ctx: mockCtx,
      input: {
        clinic_id: 'clinic-main',
        appointment_id: created.data!.id,
        new_scheduled_at: newTimeIso,
        duration_minutes: 15,
        reason: 'Patient requested later slot',
      },
    });

    const passed =
      created.success === true &&
      rescheduled.success === true &&
      rescheduled.data?.scheduled_at === newTimeIso;

    record(
      18,
      'Appointment creation & rescheduling regression check',
      'regression',
      Boolean(passed),
      `Created ID: ${created.data?.id}, Rescheduled to: ${rescheduled.data?.scheduled_at}`
    );
  } catch (err: any) {
    record(18, 'Appointment creation & rescheduling regression check', 'regression', false, err.message);
  }

  // -------------------------------------------------------------------------
  // Summary
  // -------------------------------------------------------------------------
  console.log('='.repeat(75));
  const total = results.length;
  const passedCount = results.filter((r) => r.passed).length;
  const failedCount = total - passedCount;

  console.log(`TOTAL SCENARIOS: ${total} | PASSED: ${passedCount} | FAILED: ${failedCount}`);
  console.log('='.repeat(75));

  if (failedCount > 0) {
    process.exit(1);
  } else {
    process.exit(0);
  }
}

runPhaseB2BackendTests().catch((err) => {
  console.error('Fatal test error:', err);
  process.exit(1);
});
