/**
 * Healthiva - Automated Test Suite for Phase B.2.1
 * Core Scheduling Engine & Dynamic Slot Generator
 *
 * Verifies all 17 required scenarios:
 *  1. Default schedule (15m interval, Mon-Fri split shifts, Sat half-day, Sun closed)
 *  2. 10-minute slot interval
 *  3. 20-minute slot interval
 *  4. Single continuous shift
 *  5. Three shifts in one day
 *  6. Closed Sunday
 *  7. Saturday half-day
 *  8. Named break inside a shift
 *  9. Appointment crossing shift end
 *  10. Appointment overlapping a break
 *  11. 30-minute appointment with 15-minute interval
 *  12. 45-minute appointment with 15-minute interval
 *  13. Branch override priority
 *  14. Partial branch inheritance
 *  15. Invalid and overlapping shift configurations
 *  16. Timezone conversion using existing Phase B.1 utilities
 *  17. No mutation of original organization or branch configuration
 */

import {
  DEFAULT_CLINIC_SCHEDULE,
  formatTimeDisplay,
  generateClinicTimeSlots,
  getDayOfWeekFromDate,
  minutesToTime,
  resolveEffectiveClinicSchedule,
  timeToMinutes,
  validateAppointmentWithinSchedule,
  validateClinicScheduleConfig,
} from '../lib/utils/scheduling';
import {
  convertLocalToUtc,
  convertUtcToLocal,
  DEFAULT_CLINIC_TIMEZONE,
} from '../lib/utils/timezone';
import { ClinicScheduleConfig, PartialClinicScheduleConfig } from '../lib/types/scheduling';

interface TestResult {
  scenario: number;
  name: string;
  passed: boolean;
  details: string;
}

const results: TestResult[] = [];

function record(scenario: number, name: string, condition: boolean, details: string) {
  results.push({ scenario, name, passed: condition, details });
  const status = condition ? 'PASS' : 'FAIL';
  console.log(`[${status}] Scenario ${scenario}: ${name}\n    ${details}`);
}

console.log('='.repeat(75));
console.log('HEALTHIVA PHASE B.2.1: SCHEDULING ENGINE & SLOT GENERATOR TESTS');
console.log('='.repeat(75));

// ---------------------------------------------------------------------------
// 1. Default Schedule
// ---------------------------------------------------------------------------
try {
  const schedule = resolveEffectiveClinicSchedule();
  const res = generateClinicTimeSlots({
    schedule,
    dateStr: '2026-11-02', // Monday
    timezone: 'Asia/Kolkata',
  });

  const passed =
    res.isClosed === false &&
    res.shifts.length === 2 &&
    res.shifts[0].name === 'Morning OPD' &&
    res.shifts[0].slots.length === 16 && // 09:00 to 13:00 @ 15m
    res.shifts[0].slots[0].time === '09:00' &&
    res.shifts[0].slots[15].time === '12:45' &&
    res.shifts[1].name === 'Evening OPD' &&
    res.shifts[1].slots.length === 16 && // 17:00 to 21:00 @ 15m
    res.totalSlots === 32 &&
    res.availableSlots === 32;

  record(
    1,
    'Default schedule generation',
    passed,
    `Shifts: ${res.shifts.length}, Morning slots: ${res.shifts[0]?.slots.length}, Evening slots: ${res.shifts[1]?.slots.length}, Total: ${res.totalSlots}`
  );
} catch (err: any) {
  record(1, 'Default schedule generation', false, `Error: ${err.message}`);
}

// ---------------------------------------------------------------------------
// 2. 10-Minute Slot Interval
// ---------------------------------------------------------------------------
try {
  const customConfig: ClinicScheduleConfig = {
    slot_duration_minutes: 10,
    appointment_duration_minutes: 10,
    weekly_schedule: {
      ...DEFAULT_CLINIC_SCHEDULE.weekly_schedule,
      monday: {
        is_closed: false,
        shifts: [{ name: 'OPD 10m', start: '09:00', end: '11:00' }],
      },
    },
  };

  const schedule = resolveEffectiveClinicSchedule(customConfig);
  const res = generateClinicTimeSlots({
    schedule,
    dateStr: '2026-11-02',
    timezone: 'Asia/Kolkata',
  });

  const slots = res.shifts[0].slots;
  const passed =
    res.slotDurationMinutes === 10 &&
    slots.length === 12 && // 2 hours = 120 mins / 10 = 12 slots
    slots[0].time === '09:00' &&
    slots[1].time === '09:10' &&
    slots[2].time === '09:20' &&
    slots[11].time === '10:50';

  record(
    2,
    '10-minute slot interval',
    passed,
    `Generated ${slots.length} slots. First 3: ${slots.slice(0, 3).map((s) => s.time).join(', ')}. Last: ${slots[slots.length - 1]?.time}`
  );
} catch (err: any) {
  record(2, '10-minute slot interval', false, `Error: ${err.message}`);
}

// ---------------------------------------------------------------------------
// 3. 20-Minute Slot Interval
// ---------------------------------------------------------------------------
try {
  const customConfig: ClinicScheduleConfig = {
    slot_duration_minutes: 20,
    appointment_duration_minutes: 20,
    weekly_schedule: {
      ...DEFAULT_CLINIC_SCHEDULE.weekly_schedule,
      monday: {
        is_closed: false,
        shifts: [{ name: 'OPD 20m', start: '10:00', end: '12:00' }],
      },
    },
  };

  const schedule = resolveEffectiveClinicSchedule(customConfig);
  const res = generateClinicTimeSlots({
    schedule,
    dateStr: '2026-11-02',
    timezone: 'Asia/Kolkata',
  });

  const slots = res.shifts[0].slots;
  const passed =
    res.slotDurationMinutes === 20 &&
    slots.length === 6 && // 2 hours = 120 mins / 20 = 6 slots
    slots[0].time === '10:00' &&
    slots[1].time === '10:20' &&
    slots[2].time === '10:40' &&
    slots[3].time === '11:00' &&
    slots[4].time === '11:20' &&
    slots[5].time === '11:40';

  record(
    3,
    '20-minute slot interval',
    passed,
    `Generated ${slots.length} slots: ${slots.map((s) => s.time).join(', ')}`
  );
} catch (err: any) {
  record(3, '20-minute slot interval', false, `Error: ${err.message}`);
}

// ---------------------------------------------------------------------------
// 4. Single Continuous Shift
// ---------------------------------------------------------------------------
try {
  const customConfig: ClinicScheduleConfig = {
    slot_duration_minutes: 30,
    appointment_duration_minutes: 30,
    weekly_schedule: {
      ...DEFAULT_CLINIC_SCHEDULE.weekly_schedule,
      wednesday: {
        is_closed: false,
        shifts: [{ name: 'Continuous Shift', start: '08:30', end: '16:30' }],
      },
    },
  };

  const schedule = resolveEffectiveClinicSchedule(customConfig);
  const res = generateClinicTimeSlots({
    schedule,
    dateStr: '2026-11-04', // Wednesday
    timezone: 'Asia/Kolkata',
  });

  const slots = res.shifts[0].slots;
  const passed =
    res.shifts.length === 1 &&
    slots.length === 16 && // 8 hours = 480 mins / 30 = 16 slots
    slots[0].time === '08:30' &&
    slots[slots.length - 1].time === '16:00';

  record(
    4,
    'Single continuous shift',
    passed,
    `Shift: "${res.shifts[0].name}" (${res.shifts[0].displayHours}), Slots: ${slots.length}, Range: ${slots[0]?.time} to ${slots[slots.length - 1]?.time}`
  );
} catch (err: any) {
  record(4, 'Single continuous shift', false, `Error: ${err.message}`);
}

// ---------------------------------------------------------------------------
// 5. Three Shifts in One Day
// ---------------------------------------------------------------------------
try {
  const customConfig: ClinicScheduleConfig = {
    slot_duration_minutes: 15,
    appointment_duration_minutes: 15,
    weekly_schedule: {
      ...DEFAULT_CLINIC_SCHEDULE.weekly_schedule,
      thursday: {
        is_closed: false,
        shifts: [
          { name: 'Morning OPD', start: '08:00', end: '11:00' },
          { name: 'Afternoon OPD', start: '13:00', end: '15:00' },
          { name: 'Night OPD', start: '19:00', end: '22:00' },
        ],
      },
    },
  };

  const schedule = resolveEffectiveClinicSchedule(customConfig);
  const res = generateClinicTimeSlots({
    schedule,
    dateStr: '2026-11-05', // Thursday
    timezone: 'Asia/Kolkata',
  });

  const passed =
    res.shifts.length === 3 &&
    res.shifts[0].slots.length === 12 && // 3 hours = 12 slots
    res.shifts[1].slots.length === 8 &&  // 2 hours = 8 slots
    res.shifts[2].slots.length === 12 && // 3 hours = 12 slots
    res.totalSlots === 32;

  record(
    5,
    'Three shifts in one day',
    passed,
    `Shifts generated: ${res.shifts.map((s) => `${s.name} (${s.slots.length} slots)`).join(', ')}`
  );
} catch (err: any) {
  record(5, 'Three shifts in one day', false, `Error: ${err.message}`);
}

// ---------------------------------------------------------------------------
// 6. Closed Sunday
// ---------------------------------------------------------------------------
try {
  const schedule = resolveEffectiveClinicSchedule();
  const res = generateClinicTimeSlots({
    schedule,
    dateStr: '2026-11-08', // Sunday
    timezone: 'Asia/Kolkata',
  });

  const val = validateAppointmentWithinSchedule({
    schedule,
    dateStr: '2026-11-08',
    timeStr: '10:00',
    durationMinutes: 15,
    timezone: 'Asia/Kolkata',
  });

  const passed =
    res.isClosed === true &&
    res.shifts.length === 0 &&
    res.totalSlots === 0 &&
    val.valid === false &&
    Boolean(val.error?.includes('Clinic is closed on Sunday'));

  record(
    6,
    'Closed Sunday handling',
    passed,
    `isClosed: ${res.isClosed}, totalSlots: ${res.totalSlots}, booking rejection: "${val.error}"`
  );
} catch (err: any) {
  record(6, 'Closed Sunday handling', false, `Error: ${err.message}`);
}

// ---------------------------------------------------------------------------
// 7. Saturday Half-Day
// ---------------------------------------------------------------------------
try {
  const schedule = resolveEffectiveClinicSchedule();
  const res = generateClinicTimeSlots({
    schedule,
    dateStr: '2026-11-07', // Saturday
    timezone: 'Asia/Kolkata',
  });

  const eveningBooking = validateAppointmentWithinSchedule({
    schedule,
    dateStr: '2026-11-07',
    timeStr: '17:00',
    durationMinutes: 15,
    timezone: 'Asia/Kolkata',
  });

  const morningBooking = validateAppointmentWithinSchedule({
    schedule,
    dateStr: '2026-11-07',
    timeStr: '10:00',
    durationMinutes: 15,
    timezone: 'Asia/Kolkata',
  });

  const passed =
    res.shifts.length === 1 &&
    res.shifts[0].name === 'Morning OPD' &&
    res.shifts[0].slots.length === 20 && // 09:00 to 14:00 @ 15m = 20 slots
    eveningBooking.valid === false &&
    eveningBooking.error?.includes('outside clinic operating hours') &&
    morningBooking.valid === true;

  record(
    7,
    'Saturday half-day operating hours',
    Boolean(passed),
    `Morning slots: ${res.shifts[0]?.slots.length}, Evening booking rejection: "${eveningBooking.error}"`
  );
} catch (err: any) {
  record(7, 'Saturday half-day operating hours', false, `Error: ${err.message}`);
}

// ---------------------------------------------------------------------------
// 8. Named Break Inside a Shift
// ---------------------------------------------------------------------------
try {
  const customConfig: ClinicScheduleConfig = {
    slot_duration_minutes: 30,
    appointment_duration_minutes: 30,
    weekly_schedule: {
      ...DEFAULT_CLINIC_SCHEDULE.weekly_schedule,
      monday: {
        is_closed: false,
        shifts: [
          {
            name: 'Full Day with Lunch',
            start: '09:00',
            end: '15:00',
            breaks: [{ name: 'Lunch & Rest', start: '12:30', end: '13:30' }],
          },
        ],
      },
    },
  };

  const schedule = resolveEffectiveClinicSchedule(customConfig);
  const res = generateClinicTimeSlots({
    schedule,
    dateStr: '2026-11-02',
    timezone: 'Asia/Kolkata',
  });

  const slots = res.shifts[0].slots;
  const slot1200 = slots.find((s) => s.time === '12:00');
  const slot1230 = slots.find((s) => s.time === '12:30');
  const slot1300 = slots.find((s) => s.time === '13:00');
  const slot1330 = slots.find((s) => s.time === '13:30');

  const passed =
    slot1200?.overlapsBreak === false &&
    slot1230?.overlapsBreak === true &&
    slot1300?.overlapsBreak === true &&
    slot1330?.overlapsBreak === false;

  record(
    8,
    'Named break inside shift',
    Boolean(passed),
    `12:00 break: ${slot1200?.overlapsBreak}, 12:30 break: ${slot1230?.overlapsBreak}, 13:00 break: ${slot1300?.overlapsBreak}, 13:30 break: ${slot1330?.overlapsBreak}`
  );
} catch (err: any) {
  record(8, 'Named break inside shift', false, `Error: ${err.message}`);
}

// ---------------------------------------------------------------------------
// 9. Appointment Crossing Shift End
// ---------------------------------------------------------------------------
try {
  const schedule = resolveEffectiveClinicSchedule(); // Shift ends at 13:00

  // 1. Try booking 30 min at 12:45 (ends at 13:15, crossing 13:00 end)
  const valCrossing = validateAppointmentWithinSchedule({
    schedule,
    dateStr: '2026-11-02',
    timeStr: '12:45',
    durationMinutes: 30,
    timezone: 'Asia/Kolkata',
  });

  // 2. Try booking 15 min at 12:45 (ends at 13:00, exact fit)
  const valFit = validateAppointmentWithinSchedule({
    schedule,
    dateStr: '2026-11-02',
    timeStr: '12:45',
    durationMinutes: 15,
    timezone: 'Asia/Kolkata',
  });

  // 3. Verify slot generator omits 12:45 when appointment duration is 30m
  const schedule30m: ClinicScheduleConfig = {
    ...schedule,
    appointment_duration_minutes: 30,
  };
  const res30m = generateClinicTimeSlots({
    schedule: resolveEffectiveClinicSchedule(schedule30m),
    dateStr: '2026-11-02',
    timezone: 'Asia/Kolkata',
  });
  const morningSlots30m = res30m.shifts[0].slots;
  const lastMorningSlot = morningSlots30m[morningSlots30m.length - 1];

  const passed =
    valCrossing.valid === false &&
    valCrossing.error?.includes('exceeds shift operating hours') &&
    valFit.valid === true &&
    lastMorningSlot.time === '12:30'; // 12:30 + 30m = 13:00 (12:45 omitted)

  record(
    9,
    'Appointment crossing shift end boundary',
    Boolean(passed),
    `Crossing rejected: "${valCrossing.error}". Exact fit valid: ${valFit.valid}. Last 30m slot generated: ${lastMorningSlot?.time}`
  );
} catch (err: any) {
  record(9, 'Appointment crossing shift end boundary', false, `Error: ${err.message}`);
}

// ---------------------------------------------------------------------------
// 10. Appointment Overlapping a Break
// ---------------------------------------------------------------------------
try {
  const customConfig: ClinicScheduleConfig = {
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
            breaks: [{ name: 'Tea Break', start: '10:30', end: '11:00' }],
          },
        ],
      },
    },
  };

  const schedule = resolveEffectiveClinicSchedule(customConfig);

  const valOverlap = validateAppointmentWithinSchedule({
    schedule,
    dateStr: '2026-11-02',
    timeStr: '10:15',
    durationMinutes: 30, // 10:15 - 10:45 overlaps 10:30 - 11:00
    timezone: 'Asia/Kolkata',
  });

  const valClear = validateAppointmentWithinSchedule({
    schedule,
    dateStr: '2026-11-02',
    timeStr: '10:00',
    durationMinutes: 15, // 10:00 - 10:15 is clear
    timezone: 'Asia/Kolkata',
  });

  const passed =
    valOverlap.valid === false &&
    valOverlap.error?.includes('Tea Break') &&
    valClear.valid === true;

  record(
    10,
    'Appointment overlapping break validation',
    Boolean(passed),
    `Overlap rejection: "${valOverlap.error}". Clear booking valid: ${valClear.valid}`
  );
} catch (err: any) {
  record(10, 'Appointment overlapping break validation', false, `Error: ${err.message}`);
}

// ---------------------------------------------------------------------------
// 11. 30-Minute Appointment with 15-Minute Interval
// ---------------------------------------------------------------------------
try {
  const schedule = resolveEffectiveClinicSchedule(); // 15m intervals
  const dateStr = '2026-11-02';

  // Existing 30-minute appointment from 10:00 to 10:30
  const apptUtc = convertLocalToUtc(dateStr, '10:00', 'Asia/Kolkata');
  const appointments = [
    {
      id: 'appt-30m-1',
      scheduled_at: apptUtc,
      duration_minutes: 30,
      patient_name: 'Aarav Patel',
      status: 'confirmed',
    },
  ];

  const res = generateClinicTimeSlots({
    schedule,
    dateStr,
    timezone: 'Asia/Kolkata',
    appointments,
  });

  const slots = res.shifts[0].slots;
  const slot0945 = slots.find((s) => s.time === '09:45');
  const slot1000 = slots.find((s) => s.time === '10:00');
  const slot1015 = slots.find((s) => s.time === '10:15');
  const slot1030 = slots.find((s) => s.time === '10:30');

  const passed =
    slot0945?.isBooked === false &&
    slot1000?.isBooked === true &&
    slot1015?.isBooked === true &&
    slot1030?.isBooked === false;

  record(
    11,
    '30m appointment blocking two 15m slots',
    Boolean(passed),
    `09:45 booked: ${slot0945?.isBooked}, 10:00 booked: ${slot1000?.isBooked}, 10:15 booked: ${slot1015?.isBooked}, 10:30 booked: ${slot1030?.isBooked}`
  );
} catch (err: any) {
  record(11, '30m appointment blocking two 15m slots', false, `Error: ${err.message}`);
}

// ---------------------------------------------------------------------------
// 12. 45-Minute Appointment with 15-Minute Interval
// ---------------------------------------------------------------------------
try {
  const schedule = resolveEffectiveClinicSchedule(); // 15m intervals
  const dateStr = '2026-11-02';

  // Existing 45-minute appointment from 10:00 to 10:45
  const apptUtc = convertLocalToUtc(dateStr, '10:00', 'Asia/Kolkata');
  const appointments = [
    {
      id: 'appt-45m-1',
      scheduled_at: apptUtc,
      duration_minutes: 45,
      patient_name: 'Priya Sharma',
      status: 'scheduled',
    },
  ];

  const res = generateClinicTimeSlots({
    schedule,
    dateStr,
    timezone: 'Asia/Kolkata',
    appointments,
  });

  const slots = res.shifts[0].slots;
  const slot1000 = slots.find((s) => s.time === '10:00');
  const slot1015 = slots.find((s) => s.time === '10:15');
  const slot1030 = slots.find((s) => s.time === '10:30');
  const slot1045 = slots.find((s) => s.time === '10:45');

  const passed =
    slot1000?.isBooked === true &&
    slot1015?.isBooked === true &&
    slot1030?.isBooked === true &&
    slot1045?.isBooked === false;

  record(
    12,
    '45m appointment blocking three 15m slots',
    Boolean(passed),
    `10:00 booked: ${slot1000?.isBooked}, 10:15 booked: ${slot1015?.isBooked}, 10:30 booked: ${slot1030?.isBooked}, 10:45 booked: ${slot1045?.isBooked}`
  );
} catch (err: any) {
  record(12, '45m appointment blocking three 15m slots', false, `Error: ${err.message}`);
}

// ---------------------------------------------------------------------------
// 13. Branch Override Priority
// ---------------------------------------------------------------------------
try {
  const orgConfig: ClinicScheduleConfig = {
    slot_duration_minutes: 15,
    appointment_duration_minutes: 15,
    weekly_schedule: DEFAULT_CLINIC_SCHEDULE.weekly_schedule,
  };

  const branchOverride: PartialClinicScheduleConfig = {
    slot_duration_minutes: 20,
    appointment_duration_minutes: 20,
  };

  const resolvedBranch = resolveEffectiveClinicSchedule(orgConfig, branchOverride, 'branch-uuid-1');
  const resolvedDefault = resolveEffectiveClinicSchedule(orgConfig, undefined, 'branch-uuid-2');

  const passed =
    resolvedBranch.slot_duration_minutes === 20 &&
    resolvedBranch.appointment_duration_minutes === 20 &&
    resolvedBranch.is_branch_override === true &&
    resolvedBranch.clinic_id === 'branch-uuid-1' &&
    resolvedDefault.slot_duration_minutes === 15 &&
    resolvedDefault.appointment_duration_minutes === 15 &&
    resolvedDefault.is_branch_override === false;

  record(
    13,
    'Branch override priority over org default',
    passed,
    `Branch interval: ${resolvedBranch.slot_duration_minutes}m, Default branch interval: ${resolvedDefault.slot_duration_minutes}m`
  );
} catch (err: any) {
  record(13, 'Branch override priority over org default', false, `Error: ${err.message}`);
}

// ---------------------------------------------------------------------------
// 14. Partial Branch Inheritance
// ---------------------------------------------------------------------------
try {
  const orgConfig: ClinicScheduleConfig = {
    slot_duration_minutes: 15,
    appointment_duration_minutes: 30,
    weekly_schedule: DEFAULT_CLINIC_SCHEDULE.weekly_schedule,
  };

  // Branch override ONLY marks Tuesday closed and leaves interval & duration unspecified
  const branchOverride: PartialClinicScheduleConfig = {
    weekly_schedule: {
      tuesday: {
        is_closed: true,
        closed_reason: 'Branch Sanitization Day',
      },
    },
  };

  const resolved = resolveEffectiveClinicSchedule(orgConfig, branchOverride, 'branch-uuid-sub');

  const passed =
    resolved.slot_duration_minutes === 15 &&          // inherited from org
    resolved.appointment_duration_minutes === 30 &&   // inherited from org
    resolved.weekly_schedule.monday.is_closed === false && // inherited from org
    resolved.weekly_schedule.tuesday.is_closed === true &&  // overridden by branch
    resolved.weekly_schedule.tuesday.closed_reason === 'Branch Sanitization Day';

  record(
    14,
    'Partial branch inheritance of missing settings',
    passed,
    `Inherited interval: ${resolved.slot_duration_minutes}m, Inherited duration: ${resolved.appointment_duration_minutes}m, Overridden Tuesday closed: ${resolved.weekly_schedule.tuesday.is_closed}`
  );
} catch (err: any) {
  record(14, 'Partial branch inheritance of missing settings', false, `Error: ${err.message}`);
}

// ---------------------------------------------------------------------------
// 15. Invalid and Overlapping Shift Configurations
// ---------------------------------------------------------------------------
try {
  // Case A: Invalid slot interval (7 minutes is unsupported)
  const invalidInterval = validateClinicScheduleConfig({
    slot_duration_minutes: 7,
    appointment_duration_minutes: 15,
    weekly_schedule: DEFAULT_CLINIC_SCHEDULE.weekly_schedule,
  });

  // Case B: Inverted shift times (09:00 end before 13:00 start)
  const invertedShift = validateClinicScheduleConfig({
    slot_duration_minutes: 15,
    appointment_duration_minutes: 15,
    weekly_schedule: {
      ...DEFAULT_CLINIC_SCHEDULE.weekly_schedule,
      monday: {
        is_closed: false,
        shifts: [{ name: 'Bad Shift', start: '13:00', end: '09:00' }],
      },
    },
  });

  // Case C: Overlapping shifts on the same day (09:00 - 13:00 and 12:00 - 16:00)
  const overlappingShifts = validateClinicScheduleConfig({
    slot_duration_minutes: 15,
    appointment_duration_minutes: 15,
    weekly_schedule: {
      ...DEFAULT_CLINIC_SCHEDULE.weekly_schedule,
      monday: {
        is_closed: false,
        shifts: [
          { name: 'Shift 1', start: '09:00', end: '13:00' },
          { name: 'Shift 2', start: '12:00', end: '16:00' },
        ],
      },
    },
  });

  // Case D: Break outside shift boundary (Break 14:00 - 15:00 outside Shift 09:00 - 13:00)
  const breakOutsideShift = validateClinicScheduleConfig({
    slot_duration_minutes: 15,
    appointment_duration_minutes: 15,
    weekly_schedule: {
      ...DEFAULT_CLINIC_SCHEDULE.weekly_schedule,
      monday: {
        is_closed: false,
        shifts: [
          {
            name: 'Shift 1',
            start: '09:00',
            end: '13:00',
            breaks: [{ name: 'Late Break', start: '14:00', end: '15:00' }],
          },
        ],
      },
    },
  });

  const passed =
    invalidInterval.valid === false &&
    invalidInterval.errors.some((e) => e.includes('Invalid slot_duration_minutes')) &&
    invertedShift.valid === false &&
    invertedShift.errors.some((e) => e.includes('must be strictly before end time')) &&
    overlappingShifts.valid === false &&
    overlappingShifts.errors.some((e) => e.includes('overlaps with shift')) &&
    breakOutsideShift.valid === false &&
    breakOutsideShift.errors.some((e) => e.includes('must fall entirely within shift window'));

  record(
    15,
    'Invalid and overlapping shift validation',
    passed,
    `Rejected: invalid interval (${invalidInterval.errors[0]}), inverted shift (${invertedShift.errors[0]}), overlapping shifts (${overlappingShifts.errors[0]}), out-of-bounds break (${breakOutsideShift.errors[0]})`
  );
} catch (err: any) {
  record(15, 'Invalid and overlapping shift validation', false, `Error: ${err.message}`);
}

// ---------------------------------------------------------------------------
// 16. Timezone Conversion Using Phase B.1 Utilities
// ---------------------------------------------------------------------------
try {
  // Test clinic in Asia/Dubai (+04:00)
  const dubaiTz = 'Asia/Dubai';
  const schedule = resolveEffectiveClinicSchedule();
  const dateStr = '2026-11-02';

  // 10:00 local in Dubai is 06:00 UTC
  const slotIsoUtc = convertLocalToUtc(dateStr, '10:00', dubaiTz);
  const backToLocal = convertUtcToLocal(slotIsoUtc, dubaiTz);

  // An appointment stored at 06:00 UTC must mark the 10:00 Dubai slot as booked
  const resDubai = generateClinicTimeSlots({
    schedule,
    dateStr,
    timezone: dubaiTz,
    appointments: [
      {
        scheduled_at: slotIsoUtc,
        duration_minutes: 15,
        status: 'confirmed',
      },
    ],
  });

  const slot1000Dubai = resDubai.shifts[0].slots.find((s) => s.time === '10:00');
  const slot0945Dubai = resDubai.shifts[0].slots.find((s) => s.time === '09:45');

  const passed =
    slotIsoUtc.endsWith('T06:00:00.000Z') &&
    backToLocal.time === '10:00' &&
    slot1000Dubai?.isBooked === true &&
    slot0945Dubai?.isBooked === false;

  record(
    16,
    'Timezone conversion with Phase B.1 utilities',
    Boolean(passed),
    `Dubai 10:00 local -> UTC: ${slotIsoUtc}, back to local: ${backToLocal.time}, booked in grid: ${slot1000Dubai?.isBooked}`
  );
} catch (err: any) {
  record(16, 'Timezone conversion with Phase B.1 utilities', false, `Error: ${err.message}`);
}

// ---------------------------------------------------------------------------
// 17. No Mutation of Original Objects
// ---------------------------------------------------------------------------
try {
  const orgConfig: ClinicScheduleConfig = {
    slot_duration_minutes: 15,
    appointment_duration_minutes: 15,
    weekly_schedule: deepClone(DEFAULT_CLINIC_SCHEDULE.weekly_schedule),
  };

  const branchOverride: PartialClinicScheduleConfig = {
    slot_duration_minutes: 30,
    appointment_duration_minutes: 45,
    weekly_schedule: {
      monday: {
        is_closed: false,
        shifts: [{ name: 'Overridden Shift', start: '10:00', end: '18:00' }],
      },
    },
  };

  const orgConfigSnapshot = JSON.stringify(orgConfig);
  const branchOverrideSnapshot = JSON.stringify(branchOverride);
  const defaultScheduleSnapshot = JSON.stringify(DEFAULT_CLINIC_SCHEDULE);

  // Perform resolution multiple times
  resolveEffectiveClinicSchedule(orgConfig, branchOverride, 'branch-1');
  resolveEffectiveClinicSchedule(orgConfig, undefined, 'branch-2');
  resolveEffectiveClinicSchedule(undefined, branchOverride, 'branch-3');

  const orgUnchanged = JSON.stringify(orgConfig) === orgConfigSnapshot;
  const branchUnchanged = JSON.stringify(branchOverride) === branchOverrideSnapshot;
  const defaultUnchanged = JSON.stringify(DEFAULT_CLINIC_SCHEDULE) === defaultScheduleSnapshot;

  const passed = orgUnchanged && branchUnchanged && defaultUnchanged;

  record(
    17,
    'Immutability & zero-mutation guarantee',
    passed,
    `Org config unchanged: ${orgUnchanged}, Branch config unchanged: ${branchUnchanged}, DEFAULT_CLINIC_SCHEDULE unchanged: ${defaultUnchanged}`
  );
} catch (err: any) {
  record(17, 'Immutability & zero-mutation guarantee', false, `Error: ${err.message}`);
}

// ---------------------------------------------------------------------------
// Summary
// ---------------------------------------------------------------------------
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

function deepClone<T>(obj: T): T {
  return JSON.parse(JSON.stringify(obj));
}
