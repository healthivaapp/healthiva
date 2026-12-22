import { convertUtcToLocal } from '@/lib/utils/timezone';

export interface CallOutcomeOption {
  value:
    | 'confirmed_on_way'
    | 'delayed_15_30m'
    | 'requested_reschedule'
    | 'wants_cancel'
    | 'unreachable';
  label: string;
  activeClass: string;
  badgeClass: string;
  radioClass: string;
}

export const CALL_OUTCOME_OPTIONS: CallOutcomeOption[] = [
  {
    value: 'confirmed_on_way',
    label: 'Confirmed & On the way',
    activeClass: 'bg-emerald-50 border-emerald-400 text-emerald-800 shadow-2xs',
    badgeClass: 'bg-emerald-100 text-emerald-800 border-emerald-300',
    radioClass: 'text-emerald-600',
  },
  {
    value: 'delayed_15_30m',
    label: 'Delayed (15–30 mins)',
    activeClass: 'bg-amber-50 border-amber-300 text-amber-800 shadow-2xs',
    badgeClass: 'bg-amber-100 text-amber-800 border-amber-300',
    radioClass: 'text-amber-600',
  },
  {
    value: 'requested_reschedule',
    label: 'Requested Reschedule',
    activeClass: 'bg-indigo-50 border-indigo-300 text-indigo-700 shadow-2xs',
    badgeClass: 'bg-indigo-100 text-indigo-800 border-indigo-300',
    radioClass: 'text-indigo-600',
  },
  {
    value: 'wants_cancel',
    label: 'Wants to Cancel',
    activeClass: 'bg-rose-50 border-rose-300 text-rose-700 shadow-2xs',
    badgeClass: 'bg-rose-100 text-rose-800 border-rose-300',
    radioClass: 'text-rose-600',
  },
  {
    value: 'unreachable',
    label: 'Unreachable / No Answer',
    activeClass: 'bg-slate-100 border-slate-300 text-slate-800 shadow-2xs',
    badgeClass: 'bg-slate-100 text-slate-700 border-slate-300',
    radioClass: 'text-slate-600',
  },
];

const CALL_OUTCOME_LABEL_MAP = new Map<string, string>(
  CALL_OUTCOME_OPTIONS.map((o) => [o.value, o.label])
);

const CALL_OUTCOME_BADGE_MAP = new Map<string, string>(
  CALL_OUTCOME_OPTIONS.map((o) => [o.value, o.badgeClass])
);

export function formatCallOutcomeLabel(outcome?: string | null): string {
  if (!outcome) return 'Call Logged';
  const mapped = CALL_OUTCOME_LABEL_MAP.get(outcome);
  if (mapped) return mapped;
  return outcome
    .replace(/_/g, ' ')
    .replace(/\b\w/g, (ch) => ch.toUpperCase());
}

export function getCallOutcomeBadgeClass(outcome?: string | null): string {
  if (!outcome) return 'bg-amber-100 text-amber-800 border-amber-300';
  return CALL_OUTCOME_BADGE_MAP.get(outcome) || 'bg-amber-100 text-amber-800 border-amber-300';
}

export function formatRecordStatusLabel(status?: string | null): string {
  if (!status) return '—';
  switch (status) {
    case 'waiting':
      return 'Waiting';
    case 'called':
      return 'Called';
    case 'in_consultation':
      return 'In Consultation';
    case 'completed':
      return 'Completed';
    case 'cancelled':
      return 'Cancelled';
    case 'scheduled':
      return 'Scheduled';
    case 'confirmed':
      return 'Confirmed';
    case 'checked_in':
      return 'Checked In';
    case 'no_show':
      return 'No Show';
    case 'walk_in':
      return 'Walk-in';
    case 'follow_up':
      return 'Follow-up';
    case 'appointment':
      return 'Appointment';
    default:
      return status
        .replace(/_/g, ' ')
        .replace(/\b\w/g, (ch) => ch.toUpperCase());
}
}

/**
 * Formats an ISO UTC timestamp in the clinic's local timezone (e.g., "19 Dec 2026, 10:30 AM").
 */
export function formatClinicDateTime(
  isoString?: string | null,
  timezone = 'Asia/Kolkata'
): string {
  if (!isoString) return '—';
  try {
    const local = convertUtcToLocal(isoString, timezone);
    if (!local.date || !local.formattedTime) return '—';
    const [yearStr, monthStr, dayStr] = local.date.split('-');
    const year = Number(yearStr);
    const month = Number(monthStr);
    const day = Number(dayStr);
    if (!Number.isFinite(year) || !Number.isFinite(month) || !Number.isFinite(day)) {
      return '—';
    }
    const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    const monthName = months[month - 1] || monthStr;
    return `${String(day).padStart(2, '0')} ${monthName} ${year}, ${local.formattedTime}`;
  } catch {
    return '—';
  }
}

/**
 * Formats an ISO UTC timestamp to clinic local time only (e.g., "10:30 AM").
 */
export function formatClinicTime(
  isoString?: string | null,
  timezone = 'Asia/Kolkata'
): string {
  if (!isoString) return '—';
  try {
    const local = convertUtcToLocal(isoString, timezone);
    return local.formattedTime || '—';
  } catch {
    return '—';
  }
}
