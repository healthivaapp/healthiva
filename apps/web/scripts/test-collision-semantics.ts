/**
 * Healthiva - Verification of Candidate Appointment Collision Semantics
 *
 * Verifies half-open interval overlap [S_exist, E_exist) vs [S_req, E_req)
 * exactly according to Migration 17 SQL specification:
 * S_exist < E_req AND E_exist > S_req
 */

import {
  DEFAULT_CLINIC_SCHEDULE,
  generateClinicTimeSlots,
  resolveEffectiveClinicSchedule,
} from '../lib/utils/scheduling';
import {
  convertLocalToUtc,
  isSlotOverlappingAppointment,
} from '../lib/utils/timezone';
import { ClinicScheduleConfig } from '../lib/types/scheduling';

console.log('='.repeat(75));
console.log('HEALTHIVA CANDIDATE APPOINTMENT COLLISION SEMANTICS TESTS');
console.log('='.repeat(75));

const dateStr = '2026-11-02';
const tz = 'Asia/Kolkata';

let allPassed = true;

function assert(scenario: string, condition: boolean, details: string) {
  if (condition) {
    console.log(`[PASS] ${scenario}\n    ${details}`);
  } else {
    console.log(`[FAIL] ${scenario}\n    ${details}`);
    allPassed = false;
  }
}

// ---------------------------------------------------------------------------
// Primary Scenario:
// Slot interval: 15m. Selected duration: 10m.
// Existing: 10:10–10:20. Candidate: 10:00–10:10.
// Half-open: [10:00, 10:10) and [10:10, 10:20) do NOT overlap!
// Expected: 10:00 must remain AVAILABLE.
// ---------------------------------------------------------------------------
{
  const scheduleConfig: ClinicScheduleConfig = {
    ...DEFAULT_CLINIC_SCHEDULE,
    slot_duration_minutes: 15,
    appointment_duration_minutes: 10,
  };
  const schedule = resolveEffectiveClinicSchedule(scheduleConfig);

  const appt1010Utc = convertLocalToUtc(dateStr, '10:10', tz);
  const appointments = [
    {
      id: 'appt-1010',
      scheduled_at: appt1010Utc,
      duration_minutes: 10, // 10:10 to 10:20
      status: 'confirmed',
    },
  ];

  const res = generateClinicTimeSlots({
    schedule,
    dateStr,
    timezone: tz,
    appointments,
    nowMs: new Date('2026-11-02T03:00:00.000Z').getTime(), // 08:30 AM IST
  });

  const slot1000 = res.shifts[0].slots.find((s) => s.time === '10:00');
  const slot1015 = res.shifts[0].slots.find((s) => s.time === '10:15');

  assert(
    'Primary Scenario: 10m visit on 15m interval with 10:10–10:20 existing booking',
    slot1000?.isBooked === false && slot1015?.isBooked === true,
    `Slot 10:00 (10:00–10:10) isBooked: ${slot1000?.isBooked} (Expected: false, AVAILABLE). Slot 10:15 (10:15–10:25) isBooked: ${slot1015?.isBooked} (Expected: true, overlaps 10:10-10:20).`
  );
}

// ---------------------------------------------------------------------------
// Scenario 1:
// Existing appointment 10:00–10:10; candidate 10:00–10:10.
// Expected: 10:00 is BOOKED.
// ---------------------------------------------------------------------------
{
  const overlap = isSlotOverlappingAppointment({
    slotStartLocal: '10:00',
    slotDurationMinutes: 10,
    selectedDateLocal: dateStr,
    apptScheduledAtUtc: convertLocalToUtc(dateStr, '10:00', tz),
    apptDurationMinutes: 10,
    timezone: tz,
  });

  assert(
    'Scenario 1: Existing 10:00–10:10; Candidate 10:00–10:10',
    overlap === true,
    `Overlaps: ${overlap} (Expected: true, Booked)`
  );
}

// ---------------------------------------------------------------------------
// Scenario 2:
// Existing appointment 10:00–10:20; candidate 10:15–10:25.
// Expected: 10:15 is BOOKED.
// ---------------------------------------------------------------------------
{
  const overlap = isSlotOverlappingAppointment({
    slotStartLocal: '10:15',
    slotDurationMinutes: 10,
    selectedDateLocal: dateStr,
    apptScheduledAtUtc: convertLocalToUtc(dateStr, '10:00', tz),
    apptDurationMinutes: 20,
    timezone: tz,
  });

  assert(
    'Scenario 2: Existing 10:00–10:20; Candidate 10:15–10:25',
    overlap === true,
    `Overlaps: ${overlap} (Expected: true, Booked)`
  );
}

// ---------------------------------------------------------------------------
// Scenario 3:
// Existing appointment 10:00–10:30; candidate 10:15–10:25.
// Expected: 10:15 is BOOKED.
// ---------------------------------------------------------------------------
{
  const overlap = isSlotOverlappingAppointment({
    slotStartLocal: '10:15',
    slotDurationMinutes: 10,
    selectedDateLocal: dateStr,
    apptScheduledAtUtc: convertLocalToUtc(dateStr, '10:00', tz),
    apptDurationMinutes: 30,
    timezone: tz,
  });

  assert(
    'Scenario 3: Existing 10:00–10:30; Candidate 10:15–10:25',
    overlap === true,
    `Overlaps: ${overlap} (Expected: true, Booked)`
  );
}

// ---------------------------------------------------------------------------
// Scenario 4:
// Existing appointment 10:00–10:30; candidate 10:30–10:40.
// Half-open: [10:00, 10:30) and [10:30, 10:40) meet at exact boundary.
// Expected: 10:30 is AVAILABLE (not booked).
// ---------------------------------------------------------------------------
{
  const overlap = isSlotOverlappingAppointment({
    slotStartLocal: '10:30',
    slotDurationMinutes: 10,
    selectedDateLocal: dateStr,
    apptScheduledAtUtc: convertLocalToUtc(dateStr, '10:00', tz),
    apptDurationMinutes: 30,
    timezone: tz,
  });

  assert(
    'Scenario 4: Existing 10:00–10:30; Candidate 10:30–10:40',
    overlap === false,
    `Overlaps: ${overlap} (Expected: false, AVAILABLE)`
  );
}

console.log('='.repeat(75));
if (allPassed) {
  console.log('ALL COLLISION SEMANTICS TESTS PASSED');
  process.exit(0);
} else {
  console.log('SOME COLLISION SEMANTICS TESTS FAILED');
  process.exit(1);
}
