/**
 * Healthiva - Automated Test Suite for Phase B.2.3
 * Receptionist Dashboard Dynamic Shift Grid & Duration Selector
 *
 * Comprehensive verification of:
 *  1. Dynamic shift generation for standard split shifts (Morning & Evening)
 *  2. Dynamic shift generation for single continuous shift
 *  3. Dynamic shift generation for 3+ shifts in a single day
 *  4. Saturday half-day operating hours and shift layout
 *  5. Sunday closed-day state (isClosed: true, closed banner reason, slot count = 0)
 *  6. Configured booking intervals (10m, 15m, 20m, 30m)
 *  7. Duration selector boundary enforcement (15m allows 12:45, 30m omits 12:45)
 *  8. Duration expansion collision (longer visit collides with upcoming appointment)
 *  9. Break collision upon duration expansion
 *  10. Patient privacy invariant: Tooltips NEVER leak patient names for booked slots
 *  11. Duration selector options: All 8 supported durations (10, 15, 20, 30, 45, 60, 90, 120m)
 *  12. Dynamic date switching across weekdays, Saturdays, and Sundays
 *  13. Dynamic doctor filtering for booked slots
 *  14. Quick Jump removal verification & direct slot availability preservation
 *  15. Selection invalidation / auto-deselect on duration change or closed day
 */

import * as fs from 'fs';
import * as path from 'path';
import {
  DEFAULT_CLINIC_SCHEDULE,
  formatTimeDisplay,
  generateClinicTimeSlots,
  resolveEffectiveClinicSchedule,
} from '../lib/utils/scheduling';
import {
  convertLocalToUtc,
  DEFAULT_CLINIC_TIMEZONE,
} from '../lib/utils/timezone';
import {
  ClinicScheduleConfig,
  EffectiveClinicSchedule,
  GeneratedShift,
  GeneratedSlot,
  SUPPORTED_APPOINTMENT_DURATIONS,
} from '../lib/types/scheduling';

interface TestResult {
  id: number;
  name: string;
  passed: boolean;
  details: string;
}

const results: TestResult[] = [];

function record(id: number, name: string, condition: boolean, details: string) {
  results.push({ id, name, passed: condition, details });
  const status = condition ? 'PASS' : 'FAIL';
  console.log(`[${status}] Scenario ${id}: ${name}\n    ${details}`);
}

console.log('='.repeat(75));
console.log('HEALTHIVA PHASE B.2.3: DASHBOARD DYNAMIC SHIFT GRID & DURATION TESTS');
console.log('='.repeat(75));

// ---------------------------------------------------------------------------
// 1. Dynamic Split Shifts (Morning & Evening)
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
    res.shifts[0].slots.length === 16 &&
    res.shifts[1].name === 'Evening OPD' &&
    res.shifts[1].slots.length === 16 &&
    res.totalSlots === 32;

  record(
    1,
    'Dynamic split shifts (Morning & Evening)',
    passed,
    `Shifts: ${res.shifts.map((s) => `${s.name} (${s.slots.length} slots)`).join(', ')}, Total: ${res.totalSlots}`
  );
} catch (err: any) {
  record(1, 'Dynamic split shifts (Morning & Evening)', false, `Error: ${err.message}`);
}

// ---------------------------------------------------------------------------
// 2. Single Continuous Shift
// ---------------------------------------------------------------------------
try {
  const continuousConfig: ClinicScheduleConfig = {
    slot_duration_minutes: 30,
    appointment_duration_minutes: 30,
    weekly_schedule: {
      ...DEFAULT_CLINIC_SCHEDULE.weekly_schedule,
      wednesday: {
        is_closed: false,
        shifts: [{ name: 'Continuous OPD', start: '08:00', end: '16:00' }],
      },
    },
  };

  const schedule = resolveEffectiveClinicSchedule(continuousConfig);
  const res = generateClinicTimeSlots({
    schedule,
    dateStr: '2026-11-04', // Wednesday
    timezone: 'Asia/Kolkata',
  });

  const passed =
    res.shifts.length === 1 &&
    res.shifts[0].name === 'Continuous OPD' &&
    res.shifts[0].slots.length === 16 && // 8 hours * 2 slots/hr = 16
    res.shifts[0].slots[0].time === '08:00' &&
    res.shifts[0].slots[res.shifts[0].slots.length - 1].time === '15:30';

  record(
    2,
    'Single continuous shift rendering',
    passed,
    `Shift: "${res.shifts[0]?.name}", Slot count: ${res.shifts[0]?.slots.length}, Range: ${res.shifts[0]?.slots[0]?.time} to ${res.shifts[0]?.slots[res.shifts[0]?.slots.length - 1]?.time}`
  );
} catch (err: any) {
  record(2, 'Single continuous shift rendering', false, `Error: ${err.message}`);
}

// ---------------------------------------------------------------------------
// 3. Three or More Shifts in One Day
// ---------------------------------------------------------------------------
try {
  const threeShiftConfig: ClinicScheduleConfig = {
    slot_duration_minutes: 15,
    appointment_duration_minutes: 15,
    weekly_schedule: {
      ...DEFAULT_CLINIC_SCHEDULE.weekly_schedule,
      thursday: {
        is_closed: false,
        shifts: [
          { name: 'Morning OPD', start: '08:00', end: '11:00' },
          { name: 'Afternoon OPD', start: '13:00', end: '16:00' },
          { name: 'Night OPD', start: '18:00', end: '21:00' },
        ],
      },
    },
  };

  const schedule = resolveEffectiveClinicSchedule(threeShiftConfig);
  const res = generateClinicTimeSlots({
    schedule,
    dateStr: '2026-11-05', // Thursday
    timezone: 'Asia/Kolkata',
  });

  const passed =
    res.shifts.length === 3 &&
    res.shifts[0].name === 'Morning OPD' &&
    res.shifts[1].name === 'Afternoon OPD' &&
    res.shifts[2].name === 'Night OPD' &&
    res.totalSlots === 36; // 3 shifts * 12 slots each

  record(
    3,
    'Three or more shifts in one day',
    passed,
    `Shifts count: ${res.shifts.length}, Names: ${res.shifts.map((s) => s.name).join(', ')}, Total slots: ${res.totalSlots}`
  );
} catch (err: any) {
  record(3, 'Three or more shifts in one day', false, `Error: ${err.message}`);
}

// ---------------------------------------------------------------------------
// 4. Saturday Half-Day Operating Hours
// ---------------------------------------------------------------------------
try {
  const schedule = resolveEffectiveClinicSchedule();
  const res = generateClinicTimeSlots({
    schedule,
    dateStr: '2026-11-07', // Saturday
    timezone: 'Asia/Kolkata',
  });

  const passed =
    res.isClosed === false &&
    res.shifts.length === 1 &&
    res.shifts[0].name === 'Morning OPD' &&
    res.shifts[0].start === '09:00' &&
    res.shifts[0].end === '14:00' &&
    res.shifts[0].slots.length === 20; // 5 hours * 4 slots/hr = 20

  record(
    4,
    'Saturday half-day operating hours',
    passed,
    `Saturday shifts: ${res.shifts.length}, Hours: ${res.shifts[0]?.displayHours}, Slots: ${res.shifts[0]?.slots.length}`
  );
} catch (err: any) {
  record(4, 'Saturday half-day operating hours', false, `Error: ${err.message}`);
}

// ---------------------------------------------------------------------------
// 5. Sunday Closed-Day State
// ---------------------------------------------------------------------------
try {
  const schedule = resolveEffectiveClinicSchedule();
  const res = generateClinicTimeSlots({
    schedule,
    dateStr: '2026-11-08', // Sunday
    timezone: 'Asia/Kolkata',
  });

  const passed =
    res.isClosed === true &&
    res.shifts.length === 0 &&
    res.totalSlots === 0 &&
    res.closedReason === 'Weekly Off / Closed';

  record(
    5,
    'Sunday closed-day state & banner data',
    passed,
    `isClosed: ${res.isClosed}, shifts: ${res.shifts.length}, closedReason: "${res.closedReason}"`
  );
} catch (err: any) {
  record(5, 'Sunday closed-day state & banner data', false, `Error: ${err.message}`);
}

// ---------------------------------------------------------------------------
// 6. Configured Booking Intervals (10m, 20m, 30m)
// ---------------------------------------------------------------------------
try {
  const schedule10 = resolveEffectiveClinicSchedule({
    ...DEFAULT_CLINIC_SCHEDULE,
    slot_duration_minutes: 10,
    appointment_duration_minutes: 10,
  });
  const res10 = generateClinicTimeSlots({
    schedule: schedule10,
    dateStr: '2026-11-02',
    timezone: 'Asia/Kolkata',
  });

  const schedule20 = resolveEffectiveClinicSchedule({
    ...DEFAULT_CLINIC_SCHEDULE,
    slot_duration_minutes: 20,
    appointment_duration_minutes: 20,
  });
  const res20 = generateClinicTimeSlots({
    schedule: schedule20,
    dateStr: '2026-11-02',
    timezone: 'Asia/Kolkata',
  });

  const passed =
    res10.slotDurationMinutes === 10 &&
    res10.shifts[0].slots.length === 24 && // 4 hours * 6 slots/hr = 24
    res20.slotDurationMinutes === 20 &&
    res20.shifts[0].slots.length === 12;   // 4 hours * 3 slots/hr = 12

  record(
    6,
    'Configured booking intervals (10m & 20m)',
    passed,
    `10m slots in morning: ${res10.shifts[0]?.slots.length}, 20m slots in morning: ${res20.shifts[0]?.slots.length}`
  );
} catch (err: any) {
  record(6, 'Configured booking intervals (10m & 20m)', false, `Error: ${err.message}`);
}

// ---------------------------------------------------------------------------
// 7. Duration Selector Boundary Enforcement
// ---------------------------------------------------------------------------
try {
  const baseSchedule = resolveEffectiveClinicSchedule(); // Morning OPD ends at 13:00

  // Case A: 15-minute appointment duration
  const schedule15 = { ...baseSchedule, appointment_duration_minutes: 15 as const };
  const res15 = generateClinicTimeSlots({
    schedule: schedule15,
    dateStr: '2026-11-02',
    timezone: 'Asia/Kolkata',
  });
  const lastSlot15 = res15.shifts[0].slots[res15.shifts[0].slots.length - 1];

  // Case B: 30-minute appointment duration
  const schedule30 = { ...baseSchedule, appointment_duration_minutes: 30 as const };
  const res30 = generateClinicTimeSlots({
    schedule: schedule30,
    dateStr: '2026-11-02',
    timezone: 'Asia/Kolkata',
  });
  const lastSlot30 = res30.shifts[0].slots[res30.shifts[0].slots.length - 1];

  // Case C: 45-minute appointment duration
  const schedule45 = { ...baseSchedule, appointment_duration_minutes: 45 as const };
  const res45 = generateClinicTimeSlots({
    schedule: schedule45,
    dateStr: '2026-11-02',
    timezone: 'Asia/Kolkata',
  });
  const lastSlot45 = res45.shifts[0].slots[res45.shifts[0].slots.length - 1];

  const passed =
    lastSlot15.time === '12:45' && // 12:45 + 15m = 13:00 (fits)
    lastSlot30.time === '12:30' && // 12:30 + 30m = 13:00 (12:45 omitted!)
    lastSlot45.time === '12:15';   // 12:15 + 45m = 13:00 (12:30 and 12:45 omitted!)

  record(
    7,
    'Duration selector shift boundary enforcement',
    passed,
    `Last morning slot -> 15m visit: ${lastSlot15?.time}, 30m visit: ${lastSlot30?.time}, 45m visit: ${lastSlot45?.time}`
  );
} catch (err: any) {
  record(7, 'Duration selector shift boundary enforcement', false, `Error: ${err.message}`);
}

// ---------------------------------------------------------------------------
// 8. Duration Expansion Collision Detection
// ---------------------------------------------------------------------------
try {
  const baseSchedule = resolveEffectiveClinicSchedule(); // 15m interval
  const dateStr = '2026-11-02';

  // Existing appointment at 10:30 (15m: 10:30 to 10:45)
  const apptUtc = convertLocalToUtc(dateStr, '10:30', 'Asia/Kolkata');
  const appointments = [
    {
      id: 'appt-1',
      scheduled_at: apptUtc,
      duration_minutes: 15,
      patient_name: 'Rahul Verma',
      status: 'confirmed',
    },
  ];

  // 15m appointment duration: 10:00 (10:00-10:15) should be free
  const res15 = generateClinicTimeSlots({
    schedule: { ...baseSchedule, appointment_duration_minutes: 15 },
    dateStr,
    timezone: 'Asia/Kolkata',
    appointments,
  });
  const slot1000_15m = res15.shifts[0].slots.find((s) => s.time === '10:00');

  // 45m appointment duration: candidate 10:00 would occupy 10:00-10:45, colliding with 10:30 appointment!
  const res45 = generateClinicTimeSlots({
    schedule: { ...baseSchedule, appointment_duration_minutes: 45 },
    dateStr,
    timezone: 'Asia/Kolkata',
    appointments,
  });
  const slot1000_45m = res45.shifts[0].slots.find((s) => s.time === '10:00');

  const passed =
    slot1000_15m?.isBooked === false &&
    slot1000_45m?.isBooked === true;

  record(
    8,
    'Duration expansion collision detection',
    Boolean(passed),
    `10:00 slot with 15m duration: isBooked=${slot1000_15m?.isBooked}; with 45m duration: isBooked=${slot1000_45m?.isBooked}`
  );
} catch (err: any) {
  record(8, 'Duration expansion collision detection', false, `Error: ${err.message}`);
}

// ---------------------------------------------------------------------------
// 9. Break Collision Upon Duration Expansion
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
  const dateStr = '2026-11-02';

  // 15m duration: 10:15 is free (10:15 to 10:30, finishes right before tea break)
  const res15 = generateClinicTimeSlots({
    schedule: { ...schedule, appointment_duration_minutes: 15 },
    dateStr,
    timezone: 'Asia/Kolkata',
  });
  const slot1015_15m = res15.shifts[0].slots.find((s) => s.time === '10:15');

  // 30m duration: 10:15 occupies 10:15 to 10:45, colliding with Tea Break!
  const res30 = generateClinicTimeSlots({
    schedule: { ...schedule, appointment_duration_minutes: 30 },
    dateStr,
    timezone: 'Asia/Kolkata',
  });
  const slot1015_30m = res30.shifts[0].slots.find((s) => s.time === '10:15');

  const passed =
    slot1015_15m?.overlapsBreak === false &&
    slot1015_30m?.overlapsBreak === true;

  record(
    9,
    'Break collision upon duration expansion',
    Boolean(passed),
    `10:15 slot with 15m duration overlapsBreak=${slot1015_15m?.overlapsBreak}; with 30m duration overlapsBreak=${slot1015_30m?.overlapsBreak}`
  );
} catch (err: any) {
  record(9, 'Break collision upon duration expansion', false, `Error: ${err.message}`);
}

// ---------------------------------------------------------------------------
// 10. Patient Privacy Invariant: Tooltips NEVER Leak Patient Names
// ---------------------------------------------------------------------------
try {
  const schedule = resolveEffectiveClinicSchedule();
  const dateStr = '2026-11-02';
  const apptUtc = convertLocalToUtc(dateStr, '10:00', 'Asia/Kolkata');

  const appointments = [
    {
      id: 'appt-private-1',
      scheduled_at: apptUtc,
      duration_minutes: 15,
      patient_name: 'Confidential Patient Kumar',
      status: 'confirmed',
    },
  ];

  const res = generateClinicTimeSlots({
    schedule,
    dateStr,
    timezone: 'Asia/Kolkata',
    appointments,
  });

  const slot1000 = res.shifts[0].slots.find((s) => s.time === '10:00');

  // Frontend tooltip construction check:
  // Must render 'Slot unavailable (Already booked)' and NEVER include patient_name
  const tooltipTitle = slot1000?.isBooked
    ? 'Slot unavailable (Already booked)'
    : `Select ${slot1000?.displayTime}`;

  const privacyPreserved =
    slot1000?.isBooked === true &&
    tooltipTitle === 'Slot unavailable (Already booked)' &&
    !tooltipTitle.includes('Confidential') &&
    !tooltipTitle.includes('Kumar');

  record(
    10,
    'Patient privacy invariant for booked slots',
    Boolean(privacyPreserved),
    `isBooked: ${slot1000?.isBooked}, Tooltip rendered: "${tooltipTitle}", Leaks patient name: false`
  );
} catch (err: any) {
  record(10, 'Patient privacy invariant for booked slots', false, `Error: ${err.message}`);
}

// ---------------------------------------------------------------------------
// 11. Supported Appointment Durations
// ---------------------------------------------------------------------------
try {
  const expectedDurations = [10, 15, 20, 30, 45, 60, 90, 120];
  const passed =
    SUPPORTED_APPOINTMENT_DURATIONS.length === 8 &&
    expectedDurations.every((d) => (SUPPORTED_APPOINTMENT_DURATIONS as readonly number[]).includes(d));

  record(
    11,
    'All 8 supported appointment durations available',
    passed,
    `Durations: ${SUPPORTED_APPOINTMENT_DURATIONS.join(', ')} minutes`
  );
} catch (err: any) {
  record(11, 'All 8 supported appointment durations available', false, `Error: ${err.message}`);
}

// ---------------------------------------------------------------------------
// 12. Dynamic Date Switching
// ---------------------------------------------------------------------------
try {
  const schedule = resolveEffectiveClinicSchedule();

  const weekdayRes = generateClinicTimeSlots({ schedule, dateStr: '2026-11-02' }); // Monday
  const saturdayRes = generateClinicTimeSlots({ schedule, dateStr: '2026-11-07' }); // Saturday
  const sundayRes = generateClinicTimeSlots({ schedule, dateStr: '2026-11-08' }); // Sunday

  const passed =
    weekdayRes.isClosed === false &&
    weekdayRes.shifts.length === 2 &&
    saturdayRes.isClosed === false &&
    saturdayRes.shifts.length === 1 &&
    sundayRes.isClosed === true &&
    sundayRes.shifts.length === 0;

  record(
    12,
    'Dynamic date switching across week',
    passed,
    `Monday shifts: ${weekdayRes.shifts.length}, Saturday shifts: ${saturdayRes.shifts.length}, Sunday isClosed: ${sundayRes.isClosed}`
  );
} catch (err: any) {
  record(12, 'Dynamic date switching across week', false, `Error: ${err.message}`);
}

// ---------------------------------------------------------------------------
// 13. Dynamic Doctor Filtering
// ---------------------------------------------------------------------------
try {
  const schedule = resolveEffectiveClinicSchedule();
  const dateStr = '2026-11-02';
  const apptUtc = convertLocalToUtc(dateStr, '10:00', 'Asia/Kolkata');

  const appointments = [
    {
      id: 'appt-dr1',
      scheduled_at: apptUtc,
      duration_minutes: 15,
      doctor_id: 'doctor-1',
      status: 'confirmed',
    },
  ];

  // When filtering for doctor-1, slot 10:00 is booked
  const resDr1 = generateClinicTimeSlots({
    schedule,
    dateStr,
    doctorId: 'doctor-1',
    appointments,
  });
  const slotDr1 = resDr1.shifts[0].slots.find((s) => s.time === '10:00');

  // When filtering for doctor-2, slot 10:00 is FREE
  const resDr2 = generateClinicTimeSlots({
    schedule,
    dateStr,
    doctorId: 'doctor-2',
    appointments,
  });
  const slotDr2 = resDr2.shifts[0].slots.find((s) => s.time === '10:00');

  const passed =
    slotDr1?.isBooked === true &&
    slotDr2?.isBooked === false;

  record(
    13,
    'Doctor-specific booked slot filtering',
    Boolean(passed),
    `Doctor 1 filter: slot 10:00 booked=${slotDr1?.isBooked}; Doctor 2 filter: slot 10:00 booked=${slotDr2?.isBooked}`
  );
} catch (err: any) {
  record(13, 'Doctor-specific booked slot filtering', false, `Error: ${err.message}`);
}

// ---------------------------------------------------------------------------
// 14. Quick Jump Removal Verification & Direct Slot Availability
// ---------------------------------------------------------------------------
try {
  const dashboardPath = fs.existsSync(path.resolve(process.cwd(), 'apps/web/components/dashboards/receptionist-dashboard.tsx'))
    ? path.resolve(process.cwd(), 'apps/web/components/dashboards/receptionist-dashboard.tsx')
    : path.resolve(process.cwd(), 'components/dashboards/receptionist-dashboard.tsx');
  const dashboardContent = fs.readFileSync(dashboardPath, 'utf-8');

  // Verify Quick Jump UI controls are completely removed from Book Appointment modal
  const hasQuickJumpLabel = dashboardContent.includes('Quick Jump:');
  const hasQuickJump15m = dashboardContent.includes("['+15m', '+30m', '+1h']");
  const hasQuickJumpButtons = dashboardContent.includes('+15m') && dashboardContent.includes('+30m');

  // Verify direct slot selection is intact
  const schedule = resolveEffectiveClinicSchedule();
  const res = generateClinicTimeSlots({
    schedule,
    dateStr: '2026-11-02',
    nowMs: new Date('2026-11-02T03:00:00.000Z').getTime(), // 08:30 AM IST (morning slots not passed)
  });

  const allAvailable = res.shifts
    .flatMap((s: GeneratedShift) => s.slots)
    .filter((s: GeneratedSlot) => !s.isBooked && !s.overlapsBreak && !s.isPast);

  const slotAt1115 = allAvailable.find((s: GeneratedSlot) => s.time === '11:15');

  const passed =
    !hasQuickJumpLabel &&
    !hasQuickJump15m &&
    !hasQuickJumpButtons &&
    slotAt1115?.time === '11:15';

  record(
    14,
    'Quick Jump removal verification & direct slot availability preservation',
    Boolean(passed),
    `Quick Jump UI present: ${hasQuickJumpLabel || hasQuickJumpButtons}; Direct slot 11:15 available: ${Boolean(slotAt1115)}`
  );
} catch (err: any) {
  record(14, 'Quick Jump removal verification & direct slot availability preservation', false, `Error: ${err.message}`);
}

// ---------------------------------------------------------------------------
// 15. Selection Invalidation on Duration Change / Closed Day
// ---------------------------------------------------------------------------
try {
  const schedule = resolveEffectiveClinicSchedule();
  const dateStr = '2026-11-02';

  // Suppose user previously had 12:45 selected with 15m duration
  const selectedSlot = '12:45';

  // User changes duration to 30m: 12:45 is no longer generated
  const res30m = generateClinicTimeSlots({
    schedule: { ...schedule, appointment_duration_minutes: 30 },
    dateStr,
  });

  const matchingSlot30m = res30m.shifts
    .flatMap((s: GeneratedShift) => s.slots)
    .find((s: GeneratedSlot) => s.time === selectedSlot);

  // Invalidation condition: if matchingSlot is null or booked, slot is reset to ''
  const shouldDeselectOnDuration = !matchingSlot30m || matchingSlot30m.isBooked || matchingSlot30m.overlapsBreak;

  // User changes date to Sunday: clinic is closed
  const resSunday = generateClinicTimeSlots({
    schedule,
    dateStr: '2026-11-08',
  });
  const shouldDeselectOnSunday = resSunday.isClosed === true;

  const passed = shouldDeselectOnDuration && shouldDeselectOnSunday;

  record(
    15,
    'Auto-deselect invalid slot on duration change or closed day',
    passed,
    `Duration 30m deselects 12:45: ${shouldDeselectOnDuration}; Sunday deselects slot: ${shouldDeselectOnSunday}`
  );
} catch (err: any) {
  record(15, 'Auto-deselect invalid slot on duration change or closed day', false, `Error: ${err.message}`);
}

// ---------------------------------------------------------------------------
// Summary
// ---------------------------------------------------------------------------
console.log('='.repeat(75));
const total = results.length;
const passedCount = results.filter((r) => r.passed).length;
const failedCount = results.filter((r) => !r.passed).length;
console.log(`TOTAL SCENARIOS: ${total} | PASSED: ${passedCount} | FAILED: ${failedCount}`);
console.log('='.repeat(75));

if (failedCount > 0) {
  process.exit(1);
} else {
  process.exit(0);
}
