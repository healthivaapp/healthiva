/**
 * Healthiva - Centralized IANA Timezone & DateTime Engine
 *
 * Invariants:
 * 1. The clinic's configured organization timezone is the authoritative source of truth.
 * 2. Never assume browser local timezone or Node.js server runtime timezone equals clinic timezone.
 * 3. Never hardcode static UTC offsets like '+05:30' (which breaks non-IST timezones like Dubai, London, UTC).
 * 4. Stored timestamps in PostgreSQL (public.appointments.scheduled_at) are always TIMESTAMPTZ (UTC).
 * 5. Converters are Daylight Saving Time (DST) safe and mathematical convergence guaranteed.
 */

export const DEFAULT_CLINIC_TIMEZONE = 'Asia/Kolkata';

/**
 * Resolves the clinic's local business date (`YYYY-MM-DD`) in its configured timezone.
 * Fallback to 'Asia/Kolkata' if unconfigured or invalid.
 */
export function resolveClinicBusinessDate(
  timestamp: Date | string = new Date(),
  timezone: string = DEFAULT_CLINIC_TIMEZONE
): string {
  const dateObj = typeof timestamp === 'string' ? new Date(timestamp) : timestamp;
  const safeDate = isNaN(dateObj.getTime()) ? new Date() : dateObj;
  const safeTimezone = sanitizeTimezone(timezone);

  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: safeTimezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(safeDate);
  } catch {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: DEFAULT_CLINIC_TIMEZONE,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(safeDate);
  }
}

/**
 * Validates that an IANA timezone identifier is supported by the runtime.
 * Falls back to DEFAULT_CLINIC_TIMEZONE ('Asia/Kolkata') on invalid or empty strings.
 */
export function sanitizeTimezone(timezone?: string | null): string {
  if (!timezone || typeof timezone !== 'string' || !timezone.trim()) {
    return DEFAULT_CLINIC_TIMEZONE;
  }
  const clean = timezone.trim();
  try {
    // Check if Intl accepts the timezone identifier
    Intl.DateTimeFormat(undefined, { timeZone: clean });
    return clean;
  } catch {
    return DEFAULT_CLINIC_TIMEZONE;
  }
}

/**
 * Converts a clinic-local date ('YYYY-MM-DD') and time ('HH:mm') in the clinic's
 * configured IANA timezone into an exact, standard UTC ISO-8601 string.
 *
 * Algorithm:
 *  1. Constructs an initial UTC guess based on the wall-clock components.
 *  2. Evaluates the target timezone's wall-clock representation of that guess.
 *  3. Iteratively adjusts for the exact offset difference until convergence (max 2 steps).
 *  4. Correctly handles Daylight Saving Time (DST) switches and non-hourly offsets (+05:30, +05:45).
 */
export function convertLocalToUtc(
  dateStr: string,
  timeStr: string,
  timezone: string = DEFAULT_CLINIC_TIMEZONE
): string {
  const safeTimezone = sanitizeTimezone(timezone);

  // Parse YYYY-MM-DD
  const dateParts = dateStr.split(/[-/]/).map(Number);
  const year = dateParts[0] || new Date().getFullYear();
  const month = dateParts[1] || 1;
  const day = dateParts[2] || 1;

  // Parse HH:mm
  const timeParts = timeStr.split(':').map(Number);
  const hour = isNaN(timeParts[0]) ? 10 : timeParts[0];
  const minute = isNaN(timeParts[1]) ? 0 : timeParts[1];
  const second = isNaN(timeParts[2]) ? 0 : timeParts[2];

  const targetWallClockUtc = Date.UTC(year, month - 1, day, hour, minute, second);

  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone: safeTimezone,
    hourCycle: 'h23',
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
    second: 'numeric',
  });

  function getWallClockUtc(utcMs: number): number {
    const parts = formatter.formatToParts(new Date(utcMs));
    const p: Record<string, number> = {};
    for (const part of parts) {
      if (part.type !== 'literal') p[part.type] = Number(part.value);
    }
    const h = p.hour === 24 ? 0 : p.hour;
    return Date.UTC(p.year, p.month - 1, p.day, h, p.minute, p.second || 0);
  }

  let guess = targetWallClockUtc;
  for (let i = 0; i < 3; i++) {
    const wallAtGuess = getWallClockUtc(guess);
    const diff = targetWallClockUtc - wallAtGuess;
    if (diff === 0) break;
    guess += diff;
  }

  return new Date(guess).toISOString();
}

/**
 * Converts a UTC timestamp (ISO string or Date) into its clinic-local date and time parts.
 */
export function convertUtcToLocal(
  utcTimestamp: Date | string,
  timezone: string = DEFAULT_CLINIC_TIMEZONE
): {
  date: string; // 'YYYY-MM-DD'
  time: string; // 'HH:mm'
  hour: number;
  minute: number;
  formattedTime: string; // '10:00 AM'
} {
  const d = typeof utcTimestamp === 'string' ? new Date(utcTimestamp) : utcTimestamp;
  const safeDate = isNaN(d.getTime()) ? new Date() : d;
  const safeTimezone = sanitizeTimezone(timezone);

  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone: safeTimezone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });

  const parts = formatter.formatToParts(safeDate);
  const p: Record<string, string> = {};
  for (const part of parts) {
    if (part.type !== 'literal') p[part.type] = part.value;
  }

  const date = `${p.year}-${p.month}-${p.day}`;
  const hNum = Number(p.hour === '24' ? '00' : p.hour);
  const mNum = Number(p.minute);
  const time = `${String(hNum).padStart(2, '0')}:${String(mNum).padStart(2, '0')}`;

  let formattedTime = time;
  try {
    formattedTime = new Intl.DateTimeFormat('en-IN', {
      timeZone: safeTimezone,
      hour: '2-digit',
      minute: '2-digit',
      hour12: true,
    }).format(safeDate);
  } catch {
    formattedTime = time;
  }

  return {
    date,
    time,
    hour: hNum,
    minute: mNum,
    formattedTime,
  };
}

/**
 * Returns the current date and time in the clinic's local timezone.
 */
export function getClinicNow(timezone: string = DEFAULT_CLINIC_TIMEZONE): {
  date: string; // 'YYYY-MM-DD'
  time: string; // 'HH:mm'
  hour: number;
  minute: number;
  currentMs: number;
} {
  const now = new Date();
  const local = convertUtcToLocal(now, timezone);
  return {
    date: local.date,
    time: local.time,
    hour: local.hour,
    minute: local.minute,
    currentMs: now.getTime(),
  };
}

/**
 * Evaluates whether an appointment (starting at `apptScheduledAtUtc` with duration `apptDurationMinutes`)
 * overlaps with a grid slot (starting at `slotStartLocal` on `selectedDateLocal` for `slotDurationMinutes`).
 *
 * Mathematical Invariant:
 *  Interval [S_slot, E_slot) overlaps with [S_appt, E_appt) if and only if:
 *    S_appt < E_slot AND E_appt > S_slot
 */
export function isSlotOverlappingAppointment(params: {
  slotStartLocal: string; // '10:00'
  slotDurationMinutes?: number; // default 15
  selectedDateLocal: string; // 'YYYY-MM-DD'
  apptScheduledAtUtc: string; // ISO string from database
  apptDurationMinutes?: number; // default 15
  timezone: string;
}): boolean {
  const {
    slotStartLocal,
    slotDurationMinutes = 15,
    selectedDateLocal,
    apptScheduledAtUtc,
    apptDurationMinutes = 15,
    timezone,
  } = params;

  if (!apptScheduledAtUtc) return false;

  const apptStartMs = new Date(apptScheduledAtUtc).getTime();
  if (isNaN(apptStartMs)) return false;

  const apptEndMs = apptStartMs + Math.max(1, apptDurationMinutes) * 60 * 1000;

  // Convert slot start to exact UTC timestamp
  const slotStartIso = convertLocalToUtc(selectedDateLocal, slotStartLocal, timezone);
  const slotStartMs = new Date(slotStartIso).getTime();
  const slotEndMs = slotStartMs + Math.max(1, slotDurationMinutes) * 60 * 1000;

  // Overlap condition
  return apptStartMs < slotEndMs && apptEndMs > slotStartMs;
}

/**
 * Formats waiting duration minutes into a compact human-readable string:
 * e.g. `25` -> `25m`, `80` -> `1h 20m`, `1530` -> `1d 1h 30m`, `140723` -> `97d 17h 23m`.
 * Omits zero units (except `0m` when duration is 0).
 */
export function formatWaitDuration(minutes: number | null | undefined): string {
  const safeMin = Math.max(0, Math.round(Number(minutes) || 0));
  if (safeMin === 0) return '0m';
  const days = Math.floor(safeMin / 1440);
  const hours = Math.floor((safeMin % 1440) / 60);
  const mins = safeMin % 60;
  const parts: string[] = [];
  if (days > 0) parts.push(`${days}d`);
  if (hours > 0) parts.push(`${hours}h`);
  if (mins > 0) parts.push(`${mins}m`);
  return parts.join(' ');
}
