'use client';

import React, { useState, useEffect, useCallback, useMemo } from 'react';
import { getSupabaseClient } from '@healthiva/supabase';
import {
  ClinicScheduleConfig,
  PartialClinicScheduleConfig,
  DayOfWeek,
  DAYS_OF_WEEK,
  ShiftWindow,
  ShiftBreak,
  SlotIntervalMinutes,
  AppointmentDurationMinutes,
  SUPPORTED_SLOT_INTERVALS,
  SUPPORTED_APPOINTMENT_DURATIONS,
  WeeklySchedule,
  DaySchedule,
} from '../../lib/types/scheduling';
import {
  DEFAULT_CLINIC_SCHEDULE,
  validateClinicScheduleConfig,
  timeToMinutes,
  formatTimeDisplay,
} from '../../lib/utils/scheduling';
import {
  CalendarIcon,
  ClockIcon,
  CheckCircleIcon,
  AlertTriangleIcon,
  PlusIcon,
  XIcon,
  BuildingIcon,
} from '../icons';

interface BranchSummary {
  id: string;
  name: string;
  code: string;
  is_active: boolean;
  city?: string | null;
}

interface ClinicScheduleEditorProps {
  initialBranchId?: string | null;
  onSaved?: () => void;
}

const DAY_LABELS: Record<DayOfWeek, string> = {
  monday: 'Monday',
  tuesday: 'Tuesday',
  wednesday: 'Wednesday',
  thursday: 'Thursday',
  friday: 'Friday',
  saturday: 'Saturday',
  sunday: 'Sunday',
};

function deepClone<T>(obj: T): T {
  return JSON.parse(JSON.stringify(obj));
}

export function ClinicScheduleEditor({ initialBranchId, onSaved }: ClinicScheduleEditorProps) {
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [resetting, setResetting] = useState(false);
  const [successMessage, setSuccessMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  // Scoping: null means Organization Defaults; string is clinic_id
  const [selectedBranchId, setSelectedBranchId] = useState<string | null>(initialBranchId || null);
  const [branches, setBranches] = useState<BranchSummary[]>([]);

  // Schedules state
  const [orgSchedule, setOrgSchedule] = useState<ClinicScheduleConfig>(deepClone(DEFAULT_CLINIC_SCHEDULE));
  const [currentEditSchedule, setCurrentEditSchedule] = useState<ClinicScheduleConfig>(
    deepClone(DEFAULT_CLINIC_SCHEDULE)
  );

  // Branch override tracking
  const [allBranchOverrides, setAllBranchOverrides] = useState<Record<string, PartialClinicScheduleConfig>>({});
  const [isBranchOverrideActive, setIsBranchOverrideActive] = useState<boolean>(false);

  // Unsaved changes tracking
  const [isDirty, setIsDirty] = useState<boolean>(false);

  // 1. Fetch scheduling settings from backend API
  const fetchSettings = useCallback(async (branchIdToLoad?: string | null) => {
    try {
      setLoading(true);
      setErrorMessage(null);

      const supabase = getSupabaseClient();
      const {
        data: { session },
      } = await supabase.auth.getSession();
      const token = session?.access_token;
      if (!token) return;

      const url = branchIdToLoad
        ? `/api/organization-settings/scheduling?clinic_id=${encodeURIComponent(branchIdToLoad)}`
        : '/api/organization-settings/scheduling';

      const res = await fetch(url, {
        headers: { Authorization: `Bearer ${token}` },
      });
      const data = await res.json();

      if (!res.ok || data.error) {
        throw new Error(data.error || 'Failed to load scheduling configuration.');
      }

      setBranches(data.branches || []);
      setOrgSchedule(data.orgSchedule || deepClone(DEFAULT_CLINIC_SCHEDULE));
      setAllBranchOverrides(data.allBranchOverrides || {});

      if (branchIdToLoad && data.selectedClinic) {
        setIsBranchOverrideActive(Boolean(data.isOverride));
        setCurrentEditSchedule(
          data.effectiveSchedule ? deepClone(data.effectiveSchedule) : deepClone(data.orgSchedule || DEFAULT_CLINIC_SCHEDULE)
        );
      } else {
        setIsBranchOverrideActive(false);
        setCurrentEditSchedule(deepClone(data.orgSchedule || DEFAULT_CLINIC_SCHEDULE));
      }
      setIsDirty(false);
    } catch (err: any) {
      console.error('[ClinicScheduleEditor Load Error]:', err);
      setErrorMessage(err?.message || 'Error loading scheduling settings.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    fetchSettings(selectedBranchId);
  }, [fetchSettings, selectedBranchId]);

  // Client-side real-time validation
  const validationErrors = useMemo(() => {
    const val = validateClinicScheduleConfig(currentEditSchedule);
    return val.valid ? [] : val.errors;
  }, [currentEditSchedule]);

  // Handler: Change Interval
  const handleIntervalChange = (val: number) => {
    setCurrentEditSchedule((prev) => ({
      ...prev,
      slot_duration_minutes: val as SlotIntervalMinutes,
    }));
    setIsDirty(true);
  };

  // Handler: Change Duration
  const handleDurationChange = (val: number) => {
    setCurrentEditSchedule((prev) => ({
      ...prev,
      appointment_duration_minutes: val as AppointmentDurationMinutes,
    }));
    setIsDirty(true);
  };

  // Handler: Set Day Mode ('open' | '24_hours' | 'closed')
  const handleSetDayMode = (day: DayOfWeek, targetMode: 'open' | '24_hours' | 'closed') => {
    setCurrentEditSchedule((prev) => {
      const next = deepClone(prev);
      const dayEntry = next.weekly_schedule[day];

      if (targetMode === 'closed') {
        dayEntry.is_closed = true;
        dayEntry.is_24_hours = undefined;
        dayEntry.closed_reason = 'Weekly Off / Closed';
        dayEntry.shifts = [];
      } else if (targetMode === '24_hours') {
        dayEntry.is_closed = false;
        dayEntry.is_24_hours = true;
        dayEntry.closed_reason = undefined;
        // Preserve previously configured shifts so switching back to Open restores them
      } else {
        dayEntry.is_closed = false;
        dayEntry.is_24_hours = undefined;
        dayEntry.closed_reason = undefined;
        if (!dayEntry.shifts || dayEntry.shifts.length === 0) {
          dayEntry.shifts = [
            { name: 'Morning OPD', start: '09:00', end: '13:00' },
          ];
        }
      }
      return next;
    });
    setIsDirty(true);
  };

  // Handler: Update Day Closed Reason
  const handleClosedReasonChange = (day: DayOfWeek, reason: string) => {
    setCurrentEditSchedule((prev) => {
      const next = deepClone(prev);
      next.weekly_schedule[day].closed_reason = reason;
      return next;
    });
    setIsDirty(true);
  };

  // Handler: Add Shift to Day
  const handleAddShift = (day: DayOfWeek) => {
    setCurrentEditSchedule((prev) => {
      const next = deepClone(prev);
      const existingShifts = next.weekly_schedule[day].shifts;
      let newName = 'Evening OPD';
      let newStart = '17:00';
      let newEnd = '21:00';

      if (existingShifts.length === 1) {
        const firstEnd = existingShifts[0].end;
        if (timeToMinutes(firstEnd) <= 840) {
          newName = 'Evening OPD';
          newStart = '17:00';
          newEnd = '21:00';
        } else {
          newName = 'Afternoon OPD';
          newStart = '14:00';
          newEnd = '18:00';
        }
      } else if (existingShifts.length >= 2) {
        newName = `Shift ${existingShifts.length + 1}`;
        newStart = '21:00';
        newEnd = '23:00';
      }

      next.weekly_schedule[day].shifts.push({
        name: newName,
        start: newStart,
        end: newEnd,
      });
      return next;
    });
    setIsDirty(true);
  };

  // Handler: Remove Shift from Day
  const handleRemoveShift = (day: DayOfWeek, shiftIndex: number) => {
    setCurrentEditSchedule((prev) => {
      const next = deepClone(prev);
      next.weekly_schedule[day].shifts.splice(shiftIndex, 1);
      if (next.weekly_schedule[day].shifts.length === 0) {
        next.weekly_schedule[day].is_closed = true;
        next.weekly_schedule[day].closed_reason = 'Weekly Off / Closed';
      }
      return next;
    });
    setIsDirty(true);
  };

  // Handler: Edit Shift
  const handleUpdateShift = (
    day: DayOfWeek,
    shiftIndex: number,
    field: 'name' | 'start' | 'end',
    val: string
  ) => {
    setCurrentEditSchedule((prev) => {
      const next = deepClone(prev);
      next.weekly_schedule[day].shifts[shiftIndex][field] = val;
      return next;
    });
    setIsDirty(true);
  };

  // Handler: Add Break to Shift
  const handleAddBreak = (day: DayOfWeek, shiftIndex: number) => {
    setCurrentEditSchedule((prev) => {
      const next = deepClone(prev);
      const shift = next.weekly_schedule[day].shifts[shiftIndex];
      if (!shift.breaks) shift.breaks = [];

      const shiftStartMins = timeToMinutes(shift.start);
      const shiftEndMins = timeToMinutes(shift.end);
      const midMins = Math.floor((shiftStartMins + shiftEndMins) / 2);

      // Default 30 min break around middle of shift
      const bStartHour = String(Math.floor(midMins / 60)).padStart(2, '0');
      const bStartMin = String(midMins % 60).padStart(2, '0');
      const endMins = midMins + 30;
      const bEndHour = String(Math.floor(endMins / 60)).padStart(2, '0');
      const bEndMin = String(endMins % 60).padStart(2, '0');

      shift.breaks.push({
        name: 'Tea / Rest Break',
        start: `${bStartHour}:${bStartMin}`,
        end: `${bEndHour}:${bEndMin}`,
      });
      return next;
    });
    setIsDirty(true);
  };

  // Handler: Remove Break from Shift
  const handleRemoveBreak = (day: DayOfWeek, shiftIndex: number, breakIndex: number) => {
    setCurrentEditSchedule((prev) => {
      const next = deepClone(prev);
      next.weekly_schedule[day].shifts[shiftIndex].breaks?.splice(breakIndex, 1);
      return next;
    });
    setIsDirty(true);
  };

  // Handler: Update Break
  const handleUpdateBreak = (
    day: DayOfWeek,
    shiftIndex: number,
    breakIndex: number,
    field: 'name' | 'start' | 'end',
    val: string
  ) => {
    setCurrentEditSchedule((prev) => {
      const next = deepClone(prev);
      const b = next.weekly_schedule[day].shifts[shiftIndex].breaks?.[breakIndex];
      if (b) {
        b[field] = val;
      }
      return next;
    });
    setIsDirty(true);
  };

  // Preset: Copy Monday shifts to Mon-Fri
  const handleCopyMondayToWeekdays = () => {
    setCurrentEditSchedule((prev) => {
      const next = deepClone(prev);
      const monSchedule = deepClone(next.weekly_schedule.monday);
      const weekdays: DayOfWeek[] = ['tuesday', 'wednesday', 'thursday', 'friday'];
      for (const d of weekdays) {
        next.weekly_schedule[d] = deepClone(monSchedule);
      }
      return next;
    });
    setIsDirty(true);
  };

  // Preset: Saturday Half-Day (09:00 - 14:00)
  const handleSetSaturdayHalfDay = () => {
    setCurrentEditSchedule((prev) => {
      const next = deepClone(prev);
      next.weekly_schedule.saturday = {
        is_closed: false,
        shifts: [{ name: 'Morning OPD', start: '09:00', end: '14:00' }],
      };
      return next;
    });
    setIsDirty(true);
  };

  // Preset: Set Continuous Shift (08:00 - 16:00)
  const handleSetContinuousWeekdayShifts = () => {
    setCurrentEditSchedule((prev) => {
      const next = deepClone(prev);
      const days: DayOfWeek[] = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday'];
      for (const d of days) {
        next.weekly_schedule[d] = {
          is_closed: false,
          shifts: [
            {
              name: 'Continuous OPD',
              start: '08:00',
              end: '16:00',
              breaks: [{ name: 'Lunch Break', start: '13:00', end: '13:45' }],
            },
          ],
        };
      }
      return next;
    });
    setIsDirty(true);
  };

  // Handler: Enable branch override toggle
  const handleToggleBranchOverride = (checked: boolean) => {
    if (checked) {
      setIsBranchOverrideActive(true);
      setIsDirty(true);
    } else {
      // Revert to organization defaults
      handleResetBranchToDefault();
    }
  };

  // Save Schedule Changes
  const handleSave = async () => {
    try {
      if (validationErrors.length > 0) {
        setErrorMessage('Please fix schedule validation errors before saving.');
        return;
      }

      setSaving(true);
      setErrorMessage(null);
      setSuccessMessage(null);

      const supabase = getSupabaseClient();
      const {
        data: { session },
      } = await supabase.auth.getSession();
      const token = session?.access_token;
      if (!token) throw new Error('Session expired. Please log in again.');

      const payload = selectedBranchId
        ? {
            clinic_id: selectedBranchId,
            schedule: currentEditSchedule,
          }
        : {
            schedule: currentEditSchedule,
          };

      const res = await fetch('/api/organization-settings/scheduling', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(payload),
      });

      const data = await res.json();
      if (!res.ok || data.error) {
        throw new Error(data.error || 'Failed to save clinic schedule.');
      }

      setSuccessMessage(data.message || 'Schedule configuration saved successfully!');
      setIsDirty(false);
      if (selectedBranchId) {
        setIsBranchOverrideActive(true);
      }
      await fetchSettings(selectedBranchId);
      if (onSaved) onSaved();
    } catch (err: any) {
      console.error('[Save Schedule Error]:', err);
      setErrorMessage(err?.message || 'Failed to save schedule settings.');
    } finally {
      setSaving(false);
    }
  };

  // Reset Branch to Organization Default
  const handleResetBranchToDefault = async () => {
    if (!selectedBranchId) return;

    if (
      !window.confirm(
        'Reset this branch to Organization Defaults? This branch will remove its custom schedule override and inherit the organization schedule.'
      )
    ) {
      return;
    }

    try {
      setResetting(true);
      setErrorMessage(null);
      setSuccessMessage(null);

      const supabase = getSupabaseClient();
      const {
        data: { session },
      } = await supabase.auth.getSession();
      const token = session?.access_token;
      if (!token) return;

      const res = await fetch('/api/organization-settings/scheduling', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          clinic_id: selectedBranchId,
          reset_to_default: true,
        }),
      });

      const data = await res.json();
      if (!res.ok || data.error) {
        throw new Error(data.error || 'Failed to reset branch schedule.');
      }

      setSuccessMessage(data.message || 'Branch reset to organization defaults.');
      setIsBranchOverrideActive(false);
      setIsDirty(false);
      await fetchSettings(selectedBranchId);
      if (onSaved) onSaved();
    } catch (err: any) {
      console.error('[Reset Branch Error]:', err);
      setErrorMessage(err?.message || 'Failed to reset branch schedule.');
    } finally {
      setResetting(false);
    }
  };

  const selectedBranchObj = branches.find((b) => b.id === selectedBranchId);

  if (loading) {
    return (
      <div className="bg-white rounded-2xl border border-slate-200/80 p-8 flex flex-col items-center justify-center text-center">
        <div className="inline-block animate-spin rounded-full h-8 w-8 border-b-2 border-[#009fe3] mb-3" />
        <div className="text-xs font-semibold text-slate-500">Loading clinic schedule and shifts...</div>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {/* Notifications */}
      {successMessage && (
        <div className="p-4 rounded-xl bg-emerald-50 border border-emerald-200 text-emerald-800 text-sm font-semibold flex items-center justify-between">
          <div className="flex items-center gap-2">
            <CheckCircleIcon className="w-5 h-5 text-emerald-600 shrink-0" />
            <span>{successMessage}</span>
          </div>
          <button
            onClick={() => setSuccessMessage(null)}
            className="text-emerald-700 hover:text-emerald-900 font-bold text-xs cursor-pointer"
          >
            Dismiss
          </button>
        </div>
      )}

      {errorMessage && (
        <div className="p-4 rounded-xl bg-rose-50 border border-rose-200 text-rose-800 text-sm font-semibold flex items-center justify-between">
          <div className="flex items-center gap-2">
            <AlertTriangleIcon className="w-5 h-5 text-rose-600 shrink-0" />
            <span>{errorMessage}</span>
          </div>
          <button
            onClick={() => setErrorMessage(null)}
            className="text-rose-700 hover:text-rose-900 font-bold text-xs cursor-pointer"
          >
            Dismiss
          </button>
        </div>
      )}

      {/* Scope Selector Card */}
      <div className="bg-white rounded-2xl border border-slate-200/80 p-6 shadow-2xs">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 pb-5 border-b border-slate-100">
          <div>
            <div className="flex items-center gap-2 text-xs font-bold text-[#009fe3] uppercase tracking-wider mb-1">
              <BuildingIcon className="w-4 h-4" />
              <span>Schedule Scope</span>
            </div>
            <h2 className="text-lg font-extrabold text-slate-800">
              {selectedBranchId ? `Branch: ${selectedBranchObj?.name || 'Custom Branch'}` : 'Organization Defaults'}
            </h2>
            <p className="text-xs text-slate-500 mt-0.5">
              {selectedBranchId
                ? 'Configure branch-specific hours or inherit organization baseline.'
                : 'Default working hours and shift intervals applied to all clinic branches.'}
            </p>
          </div>

          <div className="flex items-center gap-3">
            <select
              data-testid="schedule-scope-selector"
              value={selectedBranchId || ''}
              onChange={(e) => {
                const val = e.target.value;
                setSelectedBranchId(val ? val : null);
              }}
              className="bg-slate-50 border border-slate-200 text-slate-700 text-xs font-bold rounded-xl px-3.5 py-2.5 focus:outline-none focus:ring-2 focus:ring-[#009fe3]/20 focus:border-[#009fe3] cursor-pointer"
            >
              <option value="">Organization Defaults (All Branches)</option>
              {branches.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.name} ({b.code}){allBranchOverrides[b.id] ? ' — Override Active' : ' — Inherited'}
                </option>
              ))}
            </select>
          </div>
        </div>

        {/* Branch Override Status Banner */}
        {selectedBranchId && (
          <div className="mt-4 p-4 rounded-xl bg-slate-50 border border-slate-200/90 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="flex items-center gap-3">
              <div
                className={`w-3 h-3 rounded-full shrink-0 ${
                  isBranchOverrideActive ? 'bg-emerald-500 animate-pulse' : 'bg-slate-400'
                }`}
              />
              <div>
                <div className="text-xs font-bold text-slate-800">
                  {isBranchOverrideActive ? (
                    <span className="text-emerald-700">Custom Branch Override Active</span>
                  ) : (
                    <span className="text-slate-600">Inheriting from Organization Defaults</span>
                  )}
                </div>
                <div className="text-[11px] text-slate-500">
                  {isBranchOverrideActive
                    ? 'This branch runs on its own customized hours and intervals.'
                    : 'Changes saved here will apply only to this branch once override is enabled.'}
                </div>
              </div>
            </div>

            <div className="flex items-center gap-2">
              {!isBranchOverrideActive ? (
                <button
                  data-testid="branch-override-toggle"
                  type="button"
                  onClick={() => handleToggleBranchOverride(true)}
                  className="bg-[#009fe3] hover:bg-[#008bc7] text-white text-xs font-bold px-3.5 py-1.5 rounded-lg transition-colors cursor-pointer"
                >
                  Enable Branch Override
                </button>
              ) : (
                <button
                  data-testid="reset-branch-btn"
                  type="button"
                  onClick={handleResetBranchToDefault}
                  disabled={resetting}
                  className="bg-slate-200 hover:bg-slate-300 text-slate-700 text-xs font-bold px-3.5 py-1.5 rounded-lg transition-colors cursor-pointer"
                >
                  {resetting ? 'Resetting...' : 'Reset to Organization Default'}
                </button>
              )}
            </div>
          </div>
        )}
      </div>

      {/* Interval & Duration Configuration Card */}
      <div className="bg-white rounded-2xl border border-slate-200/80 p-6 shadow-2xs">
        <div className="flex items-center gap-2 text-xs font-bold text-[#009fe3] uppercase tracking-wider mb-1">
          <ClockIcon className="w-4 h-4" />
          <span>Timing & Slot Granularity</span>
        </div>
        <h3 className="text-base font-bold text-slate-800 mb-1">Booking Intervals & Visit Duration</h3>
        <p className="text-xs text-slate-500 mb-6">
          Booking interval and appointment duration are independent settings. For example, a 15-minute booking interval with a 30-minute appointment duration occupies two 15-minute slots on the receptionist grid.
        </p>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
          {/* Booking Interval */}
          <div className="p-4 rounded-xl border border-slate-200 bg-slate-50/50">
            <label className="block text-xs font-bold text-slate-700 mb-1">
              Booking Slot Interval
            </label>
            <p className="text-[11px] text-slate-500 mb-3">
              How frequently slots appear on the booking grid (e.g. every 15 mins).
            </p>
            <select
              data-testid="slot-interval-selector"
              value={currentEditSchedule.slot_duration_minutes}
              onChange={(e) => handleIntervalChange(Number(e.target.value))}
              className="w-full bg-white border border-slate-300 text-slate-800 text-sm font-semibold rounded-xl px-3.5 py-2.5 focus:outline-none focus:ring-2 focus:ring-[#009fe3]/20 focus:border-[#009fe3]"
            >
              {SUPPORTED_SLOT_INTERVALS.map((intVal) => (
                <option key={intVal} value={intVal}>
                  {intVal} minutes
                </option>
              ))}
            </select>
          </div>

          {/* Default Appointment Duration */}
          <div className="p-4 rounded-xl border border-slate-200 bg-slate-50/50">
            <label className="block text-xs font-bold text-slate-700 mb-1">
              Default Appointment Duration
            </label>
            <p className="text-[11px] text-slate-500 mb-3">
              Default duration for newly booked visits. Occupies required consecutive slots.
            </p>
            <select
              data-testid="appointment-duration-selector"
              value={currentEditSchedule.appointment_duration_minutes}
              onChange={(e) => handleDurationChange(Number(e.target.value))}
              className="w-full bg-white border border-slate-300 text-slate-800 text-sm font-semibold rounded-xl px-3.5 py-2.5 focus:outline-none focus:ring-2 focus:ring-[#009fe3]/20 focus:border-[#009fe3]"
            >
              {SUPPORTED_APPOINTMENT_DURATIONS.map((durVal) => (
                <option key={durVal} value={durVal}>
                  {durVal} minutes
                </option>
              ))}
            </select>
          </div>
        </div>
      </div>

      {/* Quick Action Presets */}
      <div className="bg-slate-50 rounded-2xl border border-slate-200/80 p-4 flex flex-wrap items-center justify-between gap-3">
        <div className="text-xs font-bold text-slate-700 flex items-center gap-1.5">
          <CalendarIcon className="w-4 h-4 text-[#009fe3]" />
          <span>Quick Schedule Templates:</span>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={handleCopyMondayToWeekdays}
            className="text-xs font-semibold px-3 py-1.5 rounded-lg bg-white border border-slate-200 text-slate-700 hover:bg-slate-100 hover:text-slate-900 transition-colors cursor-pointer"
          >
            Copy Monday to Mon–Fri
          </button>
          <button
            type="button"
            onClick={handleSetSaturdayHalfDay}
            className="text-xs font-semibold px-3 py-1.5 rounded-lg bg-white border border-slate-200 text-slate-700 hover:bg-slate-100 hover:text-slate-900 transition-colors cursor-pointer"
          >
            Saturday Half-Day (09:00–14:00)
          </button>
          <button
            type="button"
            onClick={handleSetContinuousWeekdayShifts}
            className="text-xs font-semibold px-3 py-1.5 rounded-lg bg-white border border-slate-200 text-slate-700 hover:bg-slate-100 hover:text-slate-900 transition-colors cursor-pointer"
          >
            Continuous Shift (08:00–16:00)
          </button>
        </div>
      </div>

      {/* Weekly Working Hours (Mon - Sun) */}
      <div className="space-y-4">
        {DAYS_OF_WEEK.map((day) => {
          const daySchedule = currentEditSchedule.weekly_schedule[day] as DaySchedule;
          const isClosed = Boolean(daySchedule?.is_closed);
          const is24Hours = !isClosed && Boolean(daySchedule?.is_24_hours);
          const dayMode: 'open' | '24_hours' | 'closed' = isClosed
            ? 'closed'
            : is24Hours
            ? '24_hours'
            : 'open';

          return (
            <div
              key={day}
              data-testid={`day-card-${day}`}
              className={`rounded-2xl border transition-all p-4 sm:p-5 ${
                isClosed
                  ? 'bg-slate-50/80 border-slate-200/80'
                  : 'bg-white border-slate-200/80 shadow-2xs'
              }`}
            >
              {/* Day Header */}
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-3 border-b border-slate-100">
                <div className="flex items-center gap-3">
                  <span className="text-sm font-extrabold text-slate-800 w-28">
                    {DAY_LABELS[day]}
                  </span>
                  <span
                    className={`text-[11px] font-bold px-2.5 py-0.5 rounded-full ${
                      isClosed
                        ? 'bg-amber-100 text-amber-800 border border-amber-200'
                        : is24Hours
                        ? 'bg-sky-100 text-[#009fe3] border border-sky-200'
                        : 'bg-emerald-100 text-emerald-800 border border-emerald-200'
                    }`}
                  >
                    {isClosed
                      ? 'Closed / Off'
                      : is24Hours
                      ? 'Open 24 Hours'
                      : `${daySchedule.shifts.length} Shift(s)`}
                  </span>
                </div>

                <div className="flex flex-wrap items-center gap-2 sm:gap-3">
                  {/* Three-state segmented pill toggle: Open / 24 Hours / Closed */}
                  <div
                    data-testid={`day-toggle-${day}`}
                    className="inline-flex flex-wrap items-center p-0.5 rounded-xl bg-slate-100 border border-slate-200"
                  >
                    <button
                      type="button"
                      data-testid={`day-toggle-${day}-open`}
                      onClick={() => handleSetDayMode(day, 'open')}
                      className={`inline-flex items-center gap-1.5 px-2.5 sm:px-3 py-1 rounded-lg text-xs font-bold transition-all cursor-pointer ${
                        dayMode === 'open'
                          ? 'bg-emerald-600 text-white shadow-xs'
                          : 'text-slate-600 hover:text-slate-900'
                      }`}
                    >
                      <CheckCircleIcon className="w-3.5 h-3.5" />
                      <span>Open</span>
                    </button>
                    <button
                      type="button"
                      data-testid={`day-toggle-${day}-24h`}
                      onClick={() => handleSetDayMode(day, '24_hours')}
                      className={`inline-flex items-center gap-1.5 px-2.5 sm:px-3 py-1 rounded-lg text-xs font-bold transition-all cursor-pointer ${
                        dayMode === '24_hours'
                          ? 'bg-[#009fe3] text-white shadow-xs'
                          : 'text-slate-600 hover:text-slate-900'
                      }`}
                    >
                      <ClockIcon className="w-3.5 h-3.5" />
                      <span>24 Hours</span>
                    </button>
                    <button
                      type="button"
                      data-testid={`day-toggle-${day}-closed`}
                      onClick={() => handleSetDayMode(day, 'closed')}
                      className={`inline-flex items-center gap-1.5 px-2.5 sm:px-3 py-1 rounded-lg text-xs font-bold transition-all cursor-pointer ${
                        dayMode === 'closed'
                          ? 'bg-rose-600 text-white shadow-xs'
                          : 'text-slate-600 hover:text-slate-900'
                      }`}
                    >
                      <XIcon className="w-3.5 h-3.5" />
                      <span>Closed</span>
                    </button>
                  </div>

                  {dayMode === 'open' && (
                    <button
                      data-testid={`add-shift-btn-${day}`}
                      type="button"
                      onClick={() => handleAddShift(day)}
                      className="inline-flex items-center gap-1 text-xs font-bold text-[#009fe3] hover:text-[#008bc7] px-2.5 py-1 rounded-lg border border-[#009fe3]/30 hover:bg-[#009fe3]/5 transition-colors cursor-pointer"
                    >
                      <PlusIcon className="w-3.5 h-3.5" />
                      <span>Add Shift</span>
                    </button>
                  )}
                </div>
              </div>

              {/* Closed State Banner / 24-Hour Banner / Active Shifts List */}
              {isClosed ? (
                <div className="pt-3 flex flex-col sm:flex-row sm:items-center gap-3">
                  <span className="text-xs font-semibold text-amber-800 shrink-0">
                    Reason for closure:
                  </span>
                  <input
                    type="text"
                    value={daySchedule.closed_reason || 'Weekly Off / Closed'}
                    onChange={(e) => handleClosedReasonChange(day, e.target.value)}
                    placeholder="e.g. Weekly Off / Closed"
                    className="flex-1 bg-white border border-slate-200 text-xs text-slate-700 px-3 py-1.5 rounded-lg focus:outline-none focus:ring-1 focus:ring-amber-500"
                  />
                </div>
              ) : is24Hours ? (
                <div
                  data-testid={`day-24h-banner-${day}`}
                  className="pt-3 flex items-center gap-2.5 text-xs text-sky-900 bg-sky-50/70 border border-sky-200/80 rounded-xl px-3.5 py-2.5 mt-3"
                >
                  <ClockIcon className="w-4 h-4 text-[#009fe3] shrink-0" />
                  <span>
                    <strong>Open 24 Hours (12:00 AM – 12:00 AM):</strong> Continuous availability for appointments and walk-ins throughout this local calendar day. Previously configured shifts are preserved.
                  </span>
                </div>
              ) : (
                /* Active Shifts List */
                <div className="pt-4 space-y-4">
                  {daySchedule.shifts.map((shift, sIdx) => (
                    <div
                      key={sIdx}
                      className="p-4 rounded-xl border border-slate-200/90 bg-slate-50/50 space-y-3"
                    >
                      {/* Shift Row */}
                      <div className="flex flex-col md:flex-row md:items-center gap-3">
                        <div className="w-full md:w-1/3">
                          <label className="block text-[11px] font-bold text-slate-600 mb-1">
                            Shift Name
                          </label>
                          <input
                            data-testid={`shift-name-input-${day}-${sIdx}`}
                            type="text"
                            value={shift.name}
                            onChange={(e) =>
                              handleUpdateShift(day, sIdx, 'name', e.target.value)
                            }
                            placeholder="e.g. Morning OPD"
                            className="w-full bg-white border border-slate-300 text-xs font-semibold text-slate-800 px-3 py-1.5 rounded-lg focus:outline-none focus:ring-2 focus:ring-[#009fe3]/20 focus:border-[#009fe3]"
                          />
                        </div>

                        <div className="flex items-center gap-2 w-full md:w-1/2">
                          <div className="flex-1">
                            <label className="block text-[11px] font-bold text-slate-600 mb-1">
                              Start Time
                            </label>
                            <input
                              data-testid={`shift-start-input-${day}-${sIdx}`}
                              type="time"
                              value={shift.start}
                              onChange={(e) =>
                                handleUpdateShift(day, sIdx, 'start', e.target.value)
                              }
                              className="w-full bg-white border border-slate-300 text-xs font-semibold text-slate-800 px-3 py-1.5 rounded-lg focus:outline-none focus:ring-2 focus:ring-[#009fe3]/20 focus:border-[#009fe3]"
                            />
                          </div>

                          <span className="text-slate-400 font-bold mt-4">—</span>

                          <div className="flex-1">
                            <label className="block text-[11px] font-bold text-slate-600 mb-1">
                              End Time
                            </label>
                            <input
                              data-testid={`shift-end-input-${day}-${sIdx}`}
                              type="time"
                              value={shift.end}
                              onChange={(e) =>
                                handleUpdateShift(day, sIdx, 'end', e.target.value)
                              }
                              className="w-full bg-white border border-slate-300 text-xs font-semibold text-slate-800 px-3 py-1.5 rounded-lg focus:outline-none focus:ring-2 focus:ring-[#009fe3]/20 focus:border-[#009fe3]"
                            />
                          </div>
                        </div>

                        <div className="flex items-center justify-end gap-2 md:mt-4">
                          <button
                            type="button"
                            onClick={() => handleAddBreak(day, sIdx)}
                            className="text-[11px] font-bold text-slate-600 hover:text-slate-900 border border-slate-200 bg-white px-2.5 py-1.5 rounded-lg hover:bg-slate-100 transition-colors cursor-pointer"
                          >
                            + Break
                          </button>

                          {daySchedule.shifts.length > 1 && (
                            <button
                              type="button"
                              onClick={() => handleRemoveShift(day, sIdx)}
                              title="Remove Shift"
                              className="text-slate-400 hover:text-rose-600 p-1.5 rounded-lg hover:bg-rose-50 transition-colors cursor-pointer"
                            >
                              <XIcon className="w-4 h-4" />
                            </button>
                          )}
                        </div>
                      </div>

                      {/* Breaks Inside Shift */}
                      {shift.breaks && shift.breaks.length > 0 && (
                        <div className="pt-2 pl-3 border-l-2 border-[#009fe3]/30 space-y-2">
                          <div className="text-[11px] font-bold text-slate-500 uppercase tracking-wider">
                            Non-Booking Breaks:
                          </div>
                          {shift.breaks.map((b, bIdx) => (
                            <div key={bIdx} className="flex flex-wrap items-center gap-2">
                              <input
                                data-testid={`break-name-input-${day}-${sIdx}-${bIdx}`}
                                type="text"
                                value={b.name}
                                onChange={(e) =>
                                  handleUpdateBreak(day, sIdx, bIdx, 'name', e.target.value)
                                }
                                placeholder="e.g. Lunch Break"
                                className="w-36 bg-white border border-slate-300 text-[11px] text-slate-700 px-2.5 py-1 rounded-md"
                              />
                              <input
                                data-testid={`break-start-input-${day}-${sIdx}-${bIdx}`}
                                type="time"
                                value={b.start}
                                onChange={(e) =>
                                  handleUpdateBreak(day, sIdx, bIdx, 'start', e.target.value)
                                }
                                className="bg-white border border-slate-300 text-[11px] text-slate-700 px-2 py-1 rounded-md"
                              />
                              <span className="text-slate-400 text-xs">—</span>
                              <input
                                data-testid={`break-end-input-${day}-${sIdx}-${bIdx}`}
                                type="time"
                                value={b.end}
                                onChange={(e) =>
                                  handleUpdateBreak(day, sIdx, bIdx, 'end', e.target.value)
                                }
                                className="bg-white border border-slate-300 text-[11px] text-slate-700 px-2 py-1 rounded-md"
                              />
                              <button
                                type="button"
                                onClick={() => handleRemoveBreak(day, sIdx, bIdx)}
                                className="text-slate-400 hover:text-rose-600 p-1 rounded-md transition-colors cursor-pointer"
                                title="Remove Break"
                              >
                                <XIcon className="w-3.5 h-3.5" />
                              </button>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>
          );
        })}
      </div>

      {/* Validation Errors Callout */}
      {validationErrors.length > 0 && (
        <div className="p-4 rounded-xl bg-rose-50 border border-rose-200 text-rose-800 space-y-1">
          <div className="flex items-center gap-2 text-xs font-bold text-rose-700">
            <AlertTriangleIcon className="w-4 h-4" />
            <span>Schedule Configuration Incomplete or Overlapping:</span>
          </div>
          <ul className="list-disc list-inside text-xs space-y-0.5 text-rose-700">
            {validationErrors.map((err, i) => (
              <li key={i}>{err}</li>
            ))}
          </ul>
        </div>
      )}

      {/* Bottom Save Bar */}
      <div className="bg-white rounded-2xl border border-slate-200/80 p-4 shadow-2xs flex items-center justify-between gap-4 sticky bottom-4 z-10">
        <div className="text-xs text-slate-500 font-semibold">
          {isDirty ? (
            <span className="text-amber-600 font-bold">● Unsaved changes detected</span>
          ) : (
            <span>All schedule settings are synced.</span>
          )}
        </div>

        <div className="flex items-center gap-3">
          {isDirty && (
            <button
              type="button"
              onClick={() => fetchSettings(selectedBranchId)}
              className="text-xs font-bold text-slate-600 hover:text-slate-900 px-3.5 py-2 rounded-xl transition-colors cursor-pointer"
            >
              Reset Changes
            </button>
          )}

          <button
            data-testid="save-schedule-btn"
            type="button"
            onClick={handleSave}
            disabled={saving || validationErrors.length > 0}
            className="bg-[#009fe3] hover:bg-[#008bc7] disabled:opacity-50 text-white text-xs sm:text-sm font-bold px-5 py-2 rounded-xl transition-colors flex items-center gap-2 cursor-pointer shadow-none"
          >
            {saving ? (
              <>
                <svg className="animate-spin h-4 w-4 text-white" viewBox="0 0 24 24" fill="none">
                  <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                  <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z" />
                </svg>
                <span>Saving Schedule...</span>
              </>
            ) : (
              <span>Save Schedule Changes</span>
            )}
          </button>
        </div>
      </div>
    </div>
  );
}
