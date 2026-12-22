/**
 * Healthiva - Centralized Scheduling & Dynamic Slot Generation Engine
 *
 * Invariants:
 * 1. Clinic scheduling is calculated in clinic-local date and time, then converted to UTC via timezone engine.
 * 2. Slot interval is strictly independent from appointment duration.
 * 3. Shifts within a day cannot overlap; gaps between shifts are non-operating break hours.
 * 4. Named breaks inside a shift are strictly non-bookable.
 * 5. Closed days produce zero slots and reject all booking requests.
 * 6. Half-open intervals [start, end) are preserved across all overlap calculations.
 * 7. Branch overrides inherit missing configurations from organization defaults without mutating either.
 */

import {
  ClinicScheduleConfig,
  DayOfWeek,
  DaySchedule,
  EffectiveClinicSchedule,
  GeneratedShift,
  GeneratedSlot,
  GenerateSlotsOptions,
  GenerateSlotsResult,
  PartialClinicScheduleConfig,
  ScheduleConfigValidationResult,
  ScheduleValidationResult,
  ValidateAppointmentOptions,
  ShiftBreak,
  ShiftWindow,
  SlotIntervalMinutes,
  AppointmentDurationMinutes,
  SUPPORTED_APPOINTMENT_DURATIONS,
  SUPPORTED_SLOT_INTERVALS,
  DAYS_OF_WEEK,
  WeeklySchedule,
} from '../types/scheduling';
import {
  convertLocalToUtc,
  convertUtcToLocal,
  DEFAULT_CLINIC_TIMEZONE,
  isSlotOverlappingAppointment,
  sanitizeTimezone,
} from './timezone';

/**
 * Standard, production-grade default clinic schedule.
 * Mon-Fri: Morning OPD (09:00 - 13:00) & Evening OPD (17:00 - 21:00)
 * Saturday: Morning OPD (09:00 - 14:00)
 * Sunday: Closed (Weekly Off)
 */
export const DEFAULT_CLINIC_SCHEDULE: ClinicScheduleConfig = Object.freeze({
  slot_duration_minutes: 15,
  appointment_duration_minutes: 15,
  weekly_schedule: Object.freeze({
    monday: Object.freeze({
      is_closed: false,
      shifts: Object.freeze([
        Object.freeze({ name: 'Morning OPD', start: '09:00', end: '13:00' }),
        Object.freeze({ name: 'Evening OPD', start: '17:00', end: '21:00' }),
      ]) as unknown as ShiftWindow[],
    }),
    tuesday: Object.freeze({
      is_closed: false,
      shifts: Object.freeze([
        Object.freeze({ name: 'Morning OPD', start: '09:00', end: '13:00' }),
        Object.freeze({ name: 'Evening OPD', start: '17:00', end: '21:00' }),
      ]) as unknown as ShiftWindow[],
    }),
    wednesday: Object.freeze({
      is_closed: false,
      shifts: Object.freeze([
        Object.freeze({ name: 'Morning OPD', start: '09:00', end: '13:00' }),
        Object.freeze({ name: 'Evening OPD', start: '17:00', end: '21:00' }),
      ]) as unknown as ShiftWindow[],
    }),
    thursday: Object.freeze({
      is_closed: false,
      shifts: Object.freeze([
        Object.freeze({ name: 'Morning OPD', start: '09:00', end: '13:00' }),
        Object.freeze({ name: 'Evening OPD', start: '17:00', end: '21:00' }),
      ]) as unknown as ShiftWindow[],
    }),
    friday: Object.freeze({
      is_closed: false,
      shifts: Object.freeze([
        Object.freeze({ name: 'Morning OPD', start: '09:00', end: '13:00' }),
        Object.freeze({ name: 'Evening OPD', start: '17:00', end: '21:00' }),
      ]) as unknown as ShiftWindow[],
    }),
    saturday: Object.freeze({
      is_closed: false,
      shifts: Object.freeze([
        Object.freeze({ name: 'Morning OPD', start: '09:00', end: '14:00' }),
      ]) as unknown as ShiftWindow[],
    }),
    sunday: Object.freeze({
      is_closed: true,
      closed_reason: 'Weekly Off / Closed',
      shifts: Object.freeze([]) as unknown as ShiftWindow[],
    }),
  }) as unknown as WeeklySchedule,
});

/**
 * Deep clones any plain JS object to guarantee immutability.
 */
function deepClone<T>(obj: T): T {
  return JSON.parse(JSON.stringify(obj));
}

/**
 * Converts 'HH:mm' string to minutes from midnight (0 to 1439).
 */
export function timeToMinutes(timeStr: string): number {
  if (!timeStr || typeof timeStr !== 'string') return 0;
  const parts = timeStr.trim().split(':').map(Number);
  const hour = isNaN(parts[0]) ? 0 : parts[0];
  const minute = isNaN(parts[1]) ? 0 : parts[1];
  return Math.min(1439, Math.max(0, hour * 60 + minute));
}

/**
 * Converts minutes from midnight to 'HH:mm' string.
 */
export function minutesToTime(minutes: number): string {
  const safeMin = Math.min(1439, Math.max(0, Math.floor(minutes)));
  const h = Math.floor(safeMin / 60);
  const m = safeMin % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

/**
 * Formats 'HH:mm' into human-readable display string ('09:00 AM').
 */
export function formatTimeDisplay(timeStr: string): string {
  const min = timeToMinutes(timeStr);
  const h24 = Math.floor(min / 60);
  const m = min % 60;
  const period = h24 >= 12 ? 'PM' : 'AM';
  const h12 = h24 % 12 === 0 ? 12 : h24 % 12;
  return `${String(h12).padStart(2, '0')}:${String(m).padStart(2, '0')} ${period}`;
}

/**
 * Evaluates whether two half-open intervals [startA, endA) and [startB, endB) overlap.
 */
export function intervalsOverlap(
  startA: number,
  endA: number,
  startB: number,
  endB: number
): boolean {
  return startA < endB && endA > startB;
}

/**
 * Resolves the day of week ('monday' to 'sunday') for a 'YYYY-MM-DD' date string
 * in the specified clinic IANA timezone.
 */
export function getDayOfWeekFromDate(
  dateStr: string,
  timezone: string = DEFAULT_CLINIC_TIMEZONE
): DayOfWeek {
  const safeTz = sanitizeTimezone(timezone);
  // Convert 12:00 local on the given date to UTC to get an authoritative timestamp
  const noonUtcIso = convertLocalToUtc(dateStr, '12:00', safeTz);
  const noonDate = new Date(noonUtcIso);

  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone: safeTz,
    weekday: 'long',
  });

  const dayName = formatter.format(noonDate).toLowerCase();
  if (DAYS_OF_WEEK.includes(dayName as DayOfWeek)) {
    return dayName as DayOfWeek;
  }
  return 'monday';
}

/**
 * Validates a single ShiftWindow object.
 */
function validateShiftWindow(shift: unknown, shiftIndex: number, dayName: string, errors: string[]): ShiftWindow | null {
  if (!shift || typeof shift !== 'object') {
    errors.push(`${dayName}: Shift #${shiftIndex + 1} must be an object`);
    return null;
  }

  const s = shift as Record<string, unknown>;
  const name = typeof s.name === 'string' && s.name.trim() ? s.name.trim() : `Shift ${shiftIndex + 1}`;
  const start = typeof s.start === 'string' ? s.start.trim() : '';
  const end = typeof s.end === 'string' ? s.end.trim() : '';

  const timeRegex = /^([01]\d|2[0-3]):[0-5]\d$/;
  if (!timeRegex.test(start)) {
    errors.push(`${dayName}: Shift "${name}" has invalid start time "${start}". Expected HH:mm`);
    return null;
  }
  if (!timeRegex.test(end)) {
    errors.push(`${dayName}: Shift "${name}" has invalid end time "${end}". Expected HH:mm`);
    return null;
  }

  const startMin = timeToMinutes(start);
  const endMin = timeToMinutes(end);

  if (startMin >= endMin) {
    errors.push(`${dayName}: Shift "${name}" start time (${start}) must be strictly before end time (${end})`);
    return null;
  }

  // Validate optional breaks
  let validatedBreaks: ShiftBreak[] | undefined;
  if (Array.isArray(s.breaks)) {
    validatedBreaks = [];
    for (let bIdx = 0; bIdx < s.breaks.length; bIdx++) {
      const bRaw = s.breaks[bIdx];
      if (!bRaw || typeof bRaw !== 'object') {
        errors.push(`${dayName}: Shift "${name}" break #${bIdx + 1} must be an object`);
        continue;
      }
      const bObj = bRaw as Record<string, unknown>;
      const bName = typeof bObj.name === 'string' && bObj.name.trim() ? bObj.name.trim() : `Break ${bIdx + 1}`;
      const bStart = typeof bObj.start === 'string' ? bObj.start.trim() : '';
      const bEnd = typeof bObj.end === 'string' ? bObj.end.trim() : '';

      if (!timeRegex.test(bStart) || !timeRegex.test(bEnd)) {
        errors.push(`${dayName}: Shift "${name}" break "${bName}" has invalid time range (${bStart} - ${bEnd})`);
        continue;
      }

      const bStartMin = timeToMinutes(bStart);
      const bEndMin = timeToMinutes(bEnd);

      if (bStartMin >= bEndMin) {
        errors.push(`${dayName}: Shift "${name}" break "${bName}" start (${bStart}) must be before end (${bEnd})`);
        continue;
      }
      if (bStartMin < startMin || bEndMin > endMin) {
        errors.push(`${dayName}: Shift "${name}" break "${bName}" (${bStart} - ${bEnd}) must fall entirely within shift window (${start} - ${end})`);
        continue;
      }

      // Check break overlap with other breaks
      let breakOverlap = false;
      for (const existingB of validatedBreaks) {
        if (intervalsOverlap(bStartMin, bEndMin, timeToMinutes(existingB.start), timeToMinutes(existingB.end))) {
          errors.push(`${dayName}: Shift "${name}" break "${bName}" overlaps with break "${existingB.name}"`);
          breakOverlap = true;
          break;
        }
      }
      if (!breakOverlap) {
        validatedBreaks.push({ name: bName, start: bStart, end: bEnd });
      }
    }
  }

  return {
    name,
    start,
    end,
    breaks: validatedBreaks && validatedBreaks.length > 0 ? validatedBreaks : undefined,
  };
}

/**
 * Validates external or user-provided clinic schedule configuration JSON.
 * Guarantees zero runtime crashes when processing arbitrary incoming payloads.
 */
export function validateClinicScheduleConfig(raw: unknown): ScheduleConfigValidationResult {
  const errors: string[] = [];
  if (!raw || typeof raw !== 'object') {
    return {
      valid: false,
      errors: ['Schedule configuration must be a non-null object'],
    };
  }

  const obj = raw as Record<string, unknown>;

  // 1. Validate slot_duration_minutes
  const slotDuration = Number(obj.slot_duration_minutes);
  if (!SUPPORTED_SLOT_INTERVALS.includes(slotDuration as SlotIntervalMinutes)) {
    errors.push(
      `Invalid slot_duration_minutes (${obj.slot_duration_minutes}). Must be one of: ${SUPPORTED_SLOT_INTERVALS.join(', ')}`
    );
  }

  // 2. Validate appointment_duration_minutes
  const apptDuration = Number(obj.appointment_duration_minutes);
  if (!SUPPORTED_APPOINTMENT_DURATIONS.includes(apptDuration as AppointmentDurationMinutes)) {
    errors.push(
      `Invalid appointment_duration_minutes (${obj.appointment_duration_minutes}). Must be one of: ${SUPPORTED_APPOINTMENT_DURATIONS.join(', ')}`
    );
  }

  // 3. Validate weekly_schedule
  const weeklyRaw = obj.weekly_schedule;
  if (!weeklyRaw || typeof weeklyRaw !== 'object') {
    errors.push('weekly_schedule must be an object containing schedules for each day of the week');
    return { valid: false, errors };
  }

  const sanitizedWeekly: Partial<WeeklySchedule> = {};
  const weeklyObj = weeklyRaw as Record<string, unknown>;

  for (const day of DAYS_OF_WEEK) {
    const dayRaw = weeklyObj[day];
    if (!dayRaw || typeof dayRaw !== 'object') {
      errors.push(`Missing day schedule for "${day}" in weekly_schedule`);
      continue;
    }

    const dObj = dayRaw as Record<string, unknown>;
    const isClosed = Boolean(dObj.is_closed);
    const is24Hours = !isClosed && Boolean(dObj.is_24_hours);
    const closedReason = typeof dObj.closed_reason === 'string' ? dObj.closed_reason.trim() : undefined;

    const validatedShifts: ShiftWindow[] = [];
    if (!isClosed) {
      if (!is24Hours && !Array.isArray(dObj.shifts)) {
        errors.push(`${day}: shifts must be an array when clinic is open`);
      } else if (!is24Hours && Array.isArray(dObj.shifts) && dObj.shifts.length === 0) {
        errors.push(`${day}: at least one shift must be defined when clinic is not closed`);
      } else if (Array.isArray(dObj.shifts)) {
        for (let i = 0; i < dObj.shifts.length; i++) {
          const shift = validateShiftWindow(dObj.shifts[i], i, day, errors);
          if (shift) {
            // Check shift overlap within the same day
            const sStart = timeToMinutes(shift.start);
            const sEnd = timeToMinutes(shift.end);
            let hasOverlap = false;

            for (const existingShift of validatedShifts) {
              const eStart = timeToMinutes(existingShift.start);
              const eEnd = timeToMinutes(existingShift.end);
              if (intervalsOverlap(sStart, sEnd, eStart, eEnd)) {
                errors.push(
                  `${day}: Shift "${shift.name}" (${shift.start} - ${shift.end}) overlaps with shift "${existingShift.name}" (${existingShift.start} - ${existingShift.end})`
                );
                hasOverlap = true;
                break;
              }
            }

            if (!hasOverlap) {
              validatedShifts.push(shift);
            }
          }
        }
      }
    }

    sanitizedWeekly[day] = {
      is_closed: isClosed,
      is_24_hours: is24Hours ? true : undefined,
      closed_reason: isClosed ? closedReason || 'Closed' : undefined,
      shifts: validatedShifts,
    };
  }

  if (errors.length > 0) {
    return { valid: false, errors };
  }

  return {
    valid: true,
    errors: [],
    sanitized: {
      slot_duration_minutes: slotDuration as SlotIntervalMinutes,
      appointment_duration_minutes: apptDuration as AppointmentDurationMinutes,
      weekly_schedule: sanitizedWeekly as WeeklySchedule,
    },
  };
}

/**
 * Resolves an authoritative, effective clinic schedule by combining:
 * 1. Default clinic schedule baseline.
 * 2. Organization-level schedule defaults (from organization_settings.workflow_json.scheduling).
 * 3. Branch-level overrides (from organization_settings.workflow_json.branch_schedules[clinic_id]).
 *
 * Guaranteed Invariants:
 * - Pure function.
 * - Does not mutate orgConfig, branchConfig, or DEFAULT_CLINIC_SCHEDULE.
 * - Fully resolves missing properties via inheritance.
 */
export function resolveEffectiveClinicSchedule(
  orgConfigRaw?: unknown,
  branchConfigRaw?: unknown,
  clinicId?: string
): EffectiveClinicSchedule {
  // 1. Establish baseline from DEFAULT_CLINIC_SCHEDULE
  const baseline: ClinicScheduleConfig = deepClone(DEFAULT_CLINIC_SCHEDULE);

  // 2. Merge organization-level configuration if valid
  if (orgConfigRaw && typeof orgConfigRaw === 'object') {
    const orgObj = orgConfigRaw as Record<string, unknown>;
    const orgScheduleRaw = orgObj.scheduling ?? orgObj; // support direct scheduling object or parent container

    const orgValidation = validateClinicScheduleConfig(orgScheduleRaw);
    if (orgValidation.valid && orgValidation.sanitized) {
      baseline.slot_duration_minutes = orgValidation.sanitized.slot_duration_minutes;
      baseline.appointment_duration_minutes = orgValidation.sanitized.appointment_duration_minutes;
      baseline.weekly_schedule = orgValidation.sanitized.weekly_schedule;
    } else {
      // Partial fallback: extract whatever valid fields exist on organization config
      if (
        typeof orgObj.slot_duration_minutes === 'number' &&
        SUPPORTED_SLOT_INTERVALS.includes(orgObj.slot_duration_minutes as SlotIntervalMinutes)
      ) {
        baseline.slot_duration_minutes = orgObj.slot_duration_minutes as SlotIntervalMinutes;
      }
      if (
        typeof orgObj.appointment_duration_minutes === 'number' &&
        SUPPORTED_APPOINTMENT_DURATIONS.includes(orgObj.appointment_duration_minutes as AppointmentDurationMinutes)
      ) {
        baseline.appointment_duration_minutes = orgObj.appointment_duration_minutes as AppointmentDurationMinutes;
      }
    }
  }

  // 3. Apply branch-specific partial overrides if provided
  let isBranchOverride = false;
  if (branchConfigRaw && typeof branchConfigRaw === 'object') {
    const branchObj = branchConfigRaw as PartialClinicScheduleConfig;

    // Override slot interval if specified
    if (
      typeof branchObj.slot_duration_minutes === 'number' &&
      SUPPORTED_SLOT_INTERVALS.includes(branchObj.slot_duration_minutes as SlotIntervalMinutes)
    ) {
      baseline.slot_duration_minutes = branchObj.slot_duration_minutes;
      isBranchOverride = true;
    }

    // Override appointment duration if specified
    if (
      typeof branchObj.appointment_duration_minutes === 'number' &&
      SUPPORTED_APPOINTMENT_DURATIONS.includes(branchObj.appointment_duration_minutes as AppointmentDurationMinutes)
    ) {
      baseline.appointment_duration_minutes = branchObj.appointment_duration_minutes;
      isBranchOverride = true;
    }

    // Override day schedules if specified
    if (branchObj.weekly_schedule && typeof branchObj.weekly_schedule === 'object') {
      for (const day of DAYS_OF_WEEK) {
        const branchDay = branchObj.weekly_schedule[day];
        if (branchDay && typeof branchDay === 'object') {
          // If branch day is closed
          if (branchDay.is_closed === true) {
            baseline.weekly_schedule[day] = {
              is_closed: true,
              closed_reason: branchDay.closed_reason || 'Closed for this branch',
              shifts: [],
            };
            isBranchOverride = true;
          } else if (branchDay.is_24_hours === true) {
            const tempErrors: string[] = [];
            const validShifts: ShiftWindow[] = [];
            if (Array.isArray(branchDay.shifts)) {
              for (let sIdx = 0; sIdx < branchDay.shifts.length; sIdx++) {
                const validated = validateShiftWindow(branchDay.shifts[sIdx], sIdx, day, tempErrors);
                if (validated) validShifts.push(validated);
              }
            }
            baseline.weekly_schedule[day] = {
              is_closed: false,
              is_24_hours: true,
              shifts: validShifts,
            };
            isBranchOverride = true;
          } else if (Array.isArray(branchDay.shifts) && branchDay.shifts.length > 0) {
            // Validate branch shifts
            const tempErrors: string[] = [];
            const validShifts: ShiftWindow[] = [];
            for (let sIdx = 0; sIdx < branchDay.shifts.length; sIdx++) {
              const validated = validateShiftWindow(branchDay.shifts[sIdx], sIdx, day, tempErrors);
              if (validated) validShifts.push(validated);
            }
            if (validShifts.length > 0) {
              baseline.weekly_schedule[day] = {
                is_closed: false,
                shifts: validShifts,
              };
              isBranchOverride = true;
            }
          }
        }
      }
    }
  }

  return {
    ...baseline,
    is_branch_override: isBranchOverride,
    clinic_id: clinicId,
  };
}

/**
 * Generates runtime operational time slots for a specific calendar date and clinic schedule.
 *
 * Guarantees:
 * 1. Slot generation respects the clinic's local date and operating hours.
 * 2. Generated slots fit the FULL appointment duration inside the active shift.
 * 3. Does not generate slots that run past shift end or divide unevenly.
 * 4. Half-open interval overlap [start, end) marks existing appointments as booked.
 * 5. A longer appointment marks every subsequent slot whose start time overlaps its duration as booked.
 */
export function generateClinicTimeSlots(options: GenerateSlotsOptions): GenerateSlotsResult {
  const {
    schedule,
    dateStr,
    timezone = DEFAULT_CLINIC_TIMEZONE,
    appointments = [],
    doctorId,
    nowMs,
  } = options;

  const safeTz = sanitizeTimezone(timezone);
  const dayOfWeek = getDayOfWeekFromDate(dateStr, safeTz);
  const daySchedule = schedule.weekly_schedule[dayOfWeek] || { is_closed: true, shifts: [] };

  const slotInterval = schedule.slot_duration_minutes;
  const apptDuration = schedule.appointment_duration_minutes;
  const is24Hours = !daySchedule.is_closed && Boolean(daySchedule.is_24_hours);

  // If day is closed, return empty shifts immediately
  if (daySchedule.is_closed || (!is24Hours && (!daySchedule.shifts || daySchedule.shifts.length === 0))) {
    return {
      date: dateStr,
      dayOfWeek,
      timezone: safeTz,
      isClosed: true,
      closedReason: daySchedule.closed_reason || 'Clinic is closed on this day',
      slotDurationMinutes: slotInterval,
      appointmentDurationMinutes: apptDuration,
      shifts: [],
      totalSlots: 0,
      availableSlots: 0,
      bookedSlots: 0,
    };
  }

  const effectiveShifts: ShiftWindow[] = is24Hours
    ? [{ name: 'Open 24 Hours', start: '00:00', end: '24:00' }]
    : daySchedule.shifts;

  // Filter active appointments for booking conflict check
  const activeAppts = appointments.filter((appt) => {
    if (!appt.scheduled_at) return false;
    const status = (appt.status || 'scheduled').toLowerCase();
    if (status === 'cancelled' || status === 'no_show') return false;
    if (doctorId && appt.doctor_id && appt.doctor_id !== doctorId) return false;
    return true;
  });

  const generatedShifts: GeneratedShift[] = [];
  let totalSlots = 0;
  let availableSlots = 0;
  let bookedSlots = 0;

  const currentEvaluationMs = nowMs ?? Date.now();

  for (const shift of effectiveShifts) {
    const shiftStartMin = shift.start === '24:00' ? 1440 : timeToMinutes(shift.start);
    const shiftEndMin = shift.end === '24:00' ? 1440 : timeToMinutes(shift.end);
    const shiftSlots: GeneratedSlot[] = [];

    // Step through the shift window at slotInterval increments
    for (let curMin = shiftStartMin; curMin < shiftEndMin; curMin += slotInterval) {
      // Invariant: Generate only slots where the complete appointment duration fits inside the active shift
      const apptEndMin = curMin + apptDuration;
      if (apptEndMin > shiftEndMin) {
        // Complete appointment duration cannot fit before shift end
        break;
      }

      const slotTimeStr = minutesToTime(curMin);
      const slotDisplayTime = formatTimeDisplay(slotTimeStr);
      const slotIsoUtc = convertLocalToUtc(dateStr, slotTimeStr, safeTz);
      const slotUtcMs = new Date(slotIsoUtc).getTime();

      // Check if slot is in the past
      const isPast = slotUtcMs < currentEvaluationMs;

      // Check if slot overlaps any named break inside the shift
      let overlapsBreak = false;
      if (shift.breaks && shift.breaks.length > 0) {
        for (const b of shift.breaks) {
          const bStartMin = timeToMinutes(b.start);
          const bEndMin = timeToMinutes(b.end);
          if (intervalsOverlap(curMin, apptEndMin, bStartMin, bEndMin)) {
            overlapsBreak = true;
            break;
          }
        }
      }

      // Check if any existing appointment overlaps the candidate appointment interval [curMin, curMin + apptDuration)
      // Exactly matches Migration 17 half-open interval overlap semantics: S_exist < E_req AND E_exist > S_req
      let isBooked = false;
      let bookedByDoctorId: string | undefined;
      let bookedPatientName: string | undefined;
      let bookedAppointmentId: string | undefined;

      const candidateDuration = apptDuration;

      for (const appt of activeAppts) {
        const overlaps = isSlotOverlappingAppointment({
          slotStartLocal: slotTimeStr,
          slotDurationMinutes: candidateDuration,
          selectedDateLocal: dateStr,
          apptScheduledAtUtc: appt.scheduled_at,
          apptDurationMinutes: appt.duration_minutes ?? 15,
          timezone: safeTz,
        });

        if (overlaps) {
          isBooked = true;
          bookedByDoctorId = appt.doctor_id ?? undefined;
          bookedPatientName = appt.patient_name;
          bookedAppointmentId = appt.id;
          break;
        }
      }

      const slot: GeneratedSlot = {
        time: slotTimeStr,
        displayTime: slotDisplayTime,
        isoUtc: slotIsoUtc,
        isBooked,
        bookedByDoctorId,
        bookedPatientName,
        bookedAppointmentId,
        isPast,
        overlapsBreak,
      };

      shiftSlots.push(slot);
      totalSlots++;
      if (isBooked || overlapsBreak) {
        bookedSlots++;
      } else if (!isPast) {
        availableSlots++;
      }
    }

    const shiftDisplayHours =
      shift.end === '24:00'
        ? '12:00 AM – 12:00 AM (24 Hours)'
        : `${formatTimeDisplay(shift.start)} – ${formatTimeDisplay(shift.end)}`;
    const availableInShift = shiftSlots.filter((s) => !s.isBooked && !s.overlapsBreak && !s.isPast).length;

    generatedShifts.push({
      name: shift.name,
      start: shift.start,
      end: shift.end,
      displayHours: shiftDisplayHours,
      slots: shiftSlots,
      breaks: shift.breaks ? deepClone(shift.breaks) : [],
      availableSlotCount: availableInShift,
      totalSlotCount: shiftSlots.length,
    });
  }

  return {
    date: dateStr,
    dayOfWeek,
    timezone: safeTz,
    isClosed: false,
    slotDurationMinutes: slotInterval,
    appointmentDurationMinutes: apptDuration,
    shifts: generatedShifts,
    totalSlots,
    availableSlots,
    bookedSlots,
  };
}

/**
 * Validates whether a requested appointment falls within active clinic shifts and does not cross
 * operating hours, shift ends, or scheduled breaks.
 */
export function validateAppointmentWithinSchedule(
  options: ValidateAppointmentOptions
): ScheduleValidationResult {
  const {
    schedule,
    dateStr,
    timeStr,
    durationMinutes,
    timezone = DEFAULT_CLINIC_TIMEZONE,
  } = options;

  const safeTz = sanitizeTimezone(timezone);
  const dayOfWeek = getDayOfWeekFromDate(dateStr, safeTz);
  const daySchedule = schedule.weekly_schedule[dayOfWeek];

  const capitalizedDay = dayOfWeek.charAt(0).toUpperCase() + dayOfWeek.slice(1);

  // 1. Check if clinic is closed on this day
  if (!daySchedule || daySchedule.is_closed) {
    const reason = daySchedule?.closed_reason ? ` (${daySchedule.closed_reason})` : '';
    return {
      valid: false,
      error: `Clinic is closed on ${capitalizedDay}${reason}`,
    };
  }

  const apptStartMin = timeToMinutes(timeStr);
  const safeDuration = Math.max(1, durationMinutes);
  const apptEndMin = apptStartMin + safeDuration;

  if (daySchedule.is_24_hours) {
    if (apptEndMin > 1440) {
      const nextDayIdx = (DAYS_OF_WEEK.indexOf(dayOfWeek) + 1) % DAYS_OF_WEEK.length;
      const nextDaySchedule = schedule.weekly_schedule[DAYS_OF_WEEK[nextDayIdx]];
      if (!nextDaySchedule || nextDaySchedule.is_closed || !nextDaySchedule.is_24_hours) {
        return {
          valid: false,
          error: `Appointment duration (${safeDuration} mins) extends past midnight into closed hours on the following day`,
        };
      }
    }
    return {
      valid: true,
      matchedShift: {
        name: 'Open 24 Hours',
        start: '00:00',
        end: '24:00',
      },
    };
  }

  if (!daySchedule.shifts || daySchedule.shifts.length === 0) {
    return {
      valid: false,
      error: `Clinic is closed on ${capitalizedDay} (no operating shifts scheduled)`,
    };
  }

  // 2. Locate the shift that contains the appointment start time
  let matchedShift: ShiftWindow | null = null;
  for (const shift of daySchedule.shifts) {
    const sStart = timeToMinutes(shift.start);
    const sEnd = timeToMinutes(shift.end);
    if (apptStartMin >= sStart && apptStartMin < sEnd) {
      matchedShift = shift;
      break;
    }
  }

  if (!matchedShift) {
    // Check if start time falls into an inter-shift break
    const sortedShifts = [...daySchedule.shifts].sort(
      (a, b) => timeToMinutes(a.start) - timeToMinutes(b.start)
    );

    const firstStart = timeToMinutes(sortedShifts[0].start);
    const lastEnd = timeToMinutes(sortedShifts[sortedShifts.length - 1].end);

    if (apptStartMin < firstStart || apptStartMin >= lastEnd) {
      return {
        valid: false,
        error: `Appointment time (${formatTimeDisplay(timeStr)}) is outside clinic operating hours (${formatTimeDisplay(sortedShifts[0].start)} – ${formatTimeDisplay(sortedShifts[sortedShifts.length - 1].end)})`,
      };
    }

    return {
      valid: false,
      error: `Appointment time (${formatTimeDisplay(timeStr)}) falls during clinic break / non-operating hours between shifts`,
    };
  }

  // 3. Verify appointment end does not exceed shift end
  const shiftEndMin = timeToMinutes(matchedShift.end);
  if (apptEndMin > shiftEndMin) {
    return {
      valid: false,
      error: `Appointment duration (${safeDuration} mins) exceeds shift operating hours. Shift "${matchedShift.name}" ends at ${formatTimeDisplay(matchedShift.end)}`,
    };
  }

  // 4. Verify appointment does not overlap any internal shift breaks
  if (matchedShift.breaks && matchedShift.breaks.length > 0) {
    for (const b of matchedShift.breaks) {
      const bStartMin = timeToMinutes(b.start);
      const bEndMin = timeToMinutes(b.end);
      if (intervalsOverlap(apptStartMin, apptEndMin, bStartMin, bEndMin)) {
        return {
          valid: false,
          error: `Appointment (${formatTimeDisplay(timeStr)} – ${formatTimeDisplay(minutesToTime(apptEndMin))}) overlaps scheduled clinic break "${b.name}" (${formatTimeDisplay(b.start)} – ${formatTimeDisplay(b.end)})`,
        };
      }
    }
  }

  return {
    valid: true,
    matchedShift: {
      name: matchedShift.name,
      start: matchedShift.start,
      end: matchedShift.end,
    },
  };
}
