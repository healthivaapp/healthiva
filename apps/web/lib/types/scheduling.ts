/**
 * Healthiva - Centralized Scheduling & Clinic Availability Types
 *
 * Defines strongly typed models for:
 * 1. Clinic scheduling configuration (intervals, durations, weekly shifts, breaks).
 * 2. Organization defaults and branch-level partial overrides.
 * 3. Resolved effective clinic schedules.
 * 4. Runtime-generated time slots and shift containers.
 */

export const SUPPORTED_SLOT_INTERVALS = [5, 10, 15, 20, 30, 45, 60] as const;
export type SlotIntervalMinutes = (typeof SUPPORTED_SLOT_INTERVALS)[number];

export const SUPPORTED_APPOINTMENT_DURATIONS = [10, 15, 20, 30, 45, 60, 90, 120] as const;
export type AppointmentDurationMinutes = (typeof SUPPORTED_APPOINTMENT_DURATIONS)[number];

export const DAYS_OF_WEEK = [
  'monday',
  'tuesday',
  'wednesday',
  'thursday',
  'friday',
  'saturday',
  'sunday',
] as const;
export type DayOfWeek = (typeof DAYS_OF_WEEK)[number];

/**
 * Optional named break inside a shift (e.g. Lunch break, Prayer break, Tea break).
 */
export interface ShiftBreak {
  name: string;
  start: string; // 'HH:mm' in 24-hour format (e.g. '13:00')
  end: string;   // 'HH:mm' in 24-hour format (e.g. '14:00')
}

/**
 * Single operating shift window within a day.
 */
export interface ShiftWindow {
  name: string;
  start: string; // 'HH:mm' (e.g. '09:00')
  end: string;   // 'HH:mm' (e.g. '13:00')
  breaks?: ShiftBreak[];
}

/**
 * Operating schedule for a specific day of the week.
 */
export interface DaySchedule {
  is_closed: boolean;
  is_24_hours?: boolean;
  closed_reason?: string;
  shifts: ShiftWindow[];
}

/**
 * Full weekly operating schedule mapping every day of the week.
 */
export type WeeklySchedule = Record<DayOfWeek, DaySchedule>;

/**
 * Full, canonical clinic schedule configuration.
 */
export interface ClinicScheduleConfig {
  slot_duration_minutes: SlotIntervalMinutes;
  appointment_duration_minutes: AppointmentDurationMinutes;
  weekly_schedule: WeeklySchedule;
}

/**
 * Partial day schedule for branch-level overrides.
 */
export interface PartialDaySchedule {
  is_closed?: boolean;
  is_24_hours?: boolean;
  closed_reason?: string;
  shifts?: ShiftWindow[];
}

/**
 * Partial clinic schedule configuration for branch-level overrides.
 */
export interface PartialClinicScheduleConfig {
  slot_duration_minutes?: SlotIntervalMinutes;
  appointment_duration_minutes?: AppointmentDurationMinutes;
  weekly_schedule?: Partial<Record<DayOfWeek, PartialDaySchedule>>;
}

/**
 * An effective, fully resolved clinic schedule ready for runtime consumption.
 * Guarantees all fields are present, valid, and non-optional.
 */
export interface EffectiveClinicSchedule extends ClinicScheduleConfig {
  is_branch_override?: boolean;
  clinic_id?: string;
}

/**
 * Individual generated time slot within an active shift.
 */
export interface GeneratedSlot {
  time: string;                  // 'HH:mm' in clinic local time (e.g. '09:15')
  displayTime: string;           // Formatted time string (e.g. '09:15 AM')
  isoUtc: string;                // Exact ISO-8601 UTC timestamp
  isBooked: boolean;             // True if an active appointment overlaps this slot
  bookedByDoctorId?: string;     // Doctor ID if booked
  bookedPatientName?: string;    // Patient name for visual tooltip
  bookedAppointmentId?: string;  // Appointment ID if booked
  isPast: boolean;               // True if slot is in the past relative to clinic-now
  overlapsBreak: boolean;        // True if slot overlaps an internal shift break
}

/**
 * Runtime generated shift containing its operational slots and metadata.
 */
export interface GeneratedShift {
  name: string;
  start: string;                 // 'HH:mm'
  end: string;                   // 'HH:mm'
  displayHours: string;          // e.g. '09:00 AM – 01:00 PM'
  slots: GeneratedSlot[];
  breaks: ShiftBreak[];
  availableSlotCount: number;
  totalSlotCount: number;
}

/**
 * Input options for generating clinic time slots.
 */
export interface GenerateSlotsOptions {
  schedule: EffectiveClinicSchedule;
  dateStr: string;               // 'YYYY-MM-DD' in clinic local date
  timezone?: string;             // Clinic IANA timezone (default 'Asia/Kolkata')
  appointments?: Array<{
    id?: string;
    scheduled_at: string;        // UTC ISO string from database
    duration_minutes?: number | null; // Duration in minutes (default 15)
    doctor_id?: string | null;
    patient_name?: string;
    status?: string;             // 'scheduled' | 'confirmed' | 'cancelled' | 'no_show' | 'checked_in'
  }>;
  doctorId?: string;             // If provided, only check conflicts for this doctor (or unassigned)
  nowMs?: number;                // Testing override for clinic current time in ms
}

/**
 * Result of generating clinic time slots for a given day.
 */
export interface GenerateSlotsResult {
  date: string;                  // 'YYYY-MM-DD'
  dayOfWeek: DayOfWeek;
  timezone: string;
  isClosed: boolean;
  closedReason?: string;
  slotDurationMinutes: number;
  appointmentDurationMinutes: number;
  shifts: GeneratedShift[];
  totalSlots: number;
  availableSlots: number;
  bookedSlots: number;
}

/**
 * Input options for validating an appointment within a clinic's schedule.
 */
export interface ValidateAppointmentOptions {
  schedule: EffectiveClinicSchedule;
  dateStr: string;               // 'YYYY-MM-DD'
  timeStr: string;               // 'HH:mm'
  durationMinutes: number;       // Duration in minutes
  timezone?: string;             // Clinic IANA timezone
}

/**
 * Result of validating an appointment against the clinic schedule.
 */
export interface ScheduleValidationResult {
  valid: boolean;
  error?: string;
  matchedShift?: {
    name: string;
    start: string;
    end: string;
  };
}

/**
 * Validation result for external JSON configuration payloads.
 */
export interface ScheduleConfigValidationResult {
  valid: boolean;
  errors: string[];
  sanitized?: ClinicScheduleConfig;
}
