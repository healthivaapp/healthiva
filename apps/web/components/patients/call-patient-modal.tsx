'use client';

import React, { useEffect, useState } from 'react';
import {
  CALL_OUTCOME_OPTIONS,
  formatCallOutcomeLabel,
  formatClinicDateTime,
  formatClinicTime,
  getCallOutcomeBadgeClass,
} from '@/lib/utils/reception-format';
import { CalendarIcon, ClockIcon, PhoneIcon, RefreshCwIcon, XIcon } from '@/components/icons';

export interface CallHistoryEntry {
  outcome?: string;
  notes?: string | null;
  called_at?: string;
  called_by_name?: string | null;
}

export interface CallPatientTarget {
  mode: 'appointment' | 'encounter';
  appointmentId?: string | null;
  encounterId?: string | null;
  tokenNumber?: string | null;
  scheduledAt?: string | null;
  checkedInAt?: string | null;
  doctorName?: string | null;
  patient?: {
    full_name?: string | null;
    patient_code?: string | null;
    mobile?: string | null;
  } | null;
  lastCallOutcome?: string | null;
  lastCallNote?: string | null;
  lastCalledAt?: string | null;
  callHistory?: CallHistoryEntry[];
}

interface CallPatientModalProps {
  target: CallPatientTarget | null;
  clinicId?: string | null;
  timezone?: string;
  isWriteLocked?: boolean;
  getAccessToken: () => Promise<string | null>;
  onClose: () => void;
  onSuccess: (result: {
    mode: 'appointment' | 'encounter';
    appointmentId?: string | null;
    encounterId?: string | null;
    outcome: string;
    notes: string | null;
    calledAt: string;
  }) => void;
  onError: (message: string) => void;
}

export function CallPatientModal(props: CallPatientModalProps) {
  if (!props.target) return null;
  const targetKey = `${props.target.mode}:${props.target.appointmentId || ''}:${props.target.encounterId || ''}:${props.target.lastCalledAt || ''}`;
  return <CallPatientModalInner key={targetKey} {...props} target={props.target} />;
}

function CallPatientModalInner({
  target,
  clinicId,
  timezone = 'Asia/Kolkata',
  isWriteLocked = false,
  getAccessToken,
  onClose,
  onSuccess,
  onError,
}: Omit<CallPatientModalProps, 'target'> & { target: CallPatientTarget }) {
  const [callOutcome, setCallOutcome] = useState<string>(
    target.lastCallOutcome || 'confirmed_on_way'
  );
  const [callNoteText, setCallNoteText] = useState<string>('');
  const [submitting, setSubmitting] = useState<boolean>(false);

  useEffect(() => {
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !submitting) onClose();
    };
    window.addEventListener('keydown', handleKey);
    return () => window.removeEventListener('keydown', handleKey);
  }, [submitting, onClose]);

  const isAppointment = target.mode === 'appointment' && Boolean(target.appointmentId);
  const historyList = Array.isArray(target.callHistory) ? target.callHistory : [];

  const handleSubmit = async () => {
    if (!clinicId) {
      onError('Active branch is required.');
      return;
    }
    setSubmitting(true);
    const note = callNoteText.trim() || null;
    const outcome = callOutcome || 'confirmed_on_way';
    const calledAt = new Date().toISOString();

    try {
      const token = await getAccessToken();
      if (!token) {
        onError('Authentication session unavailable. Please sign in again.');
        return;
      }

      const payload = isAppointment
        ? {
            action: 'log_appointment_call',
            clinic_id: clinicId,
            appointment_id: target.appointmentId,
            outcome,
            notes: note ?? undefined,
          }
        : {
            action: 'log_encounter_call',
            clinic_id: clinicId,
            encounter_id: target.encounterId,
            outcome,
            notes: note ?? undefined,
          };

      const res = await fetch('/api/reception/dashboard', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(payload),
      });

      const data = await res.json().catch(() => ({}));
      if (!res.ok || data.success === false) {
        onError(data.error || 'Failed to log call outcome.');
        return;
      }

      onSuccess({
        mode: isAppointment ? 'appointment' : 'encounter',
        appointmentId: target.appointmentId,
        encounterId: target.encounterId,
        outcome,
        notes: note,
        calledAt,
      });
      onClose();
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Error logging call';
      onError(msg);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      data-testid="call-assistance-modal"
      role="dialog"
      aria-modal="true"
      aria-labelledby="call-patient-modal-title"
      className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-4 bg-slate-900/45 backdrop-blur-xs font-sans"
      onClick={() => {
        if (!submitting) onClose();
      }}
    >
      <div
        className="bg-white rounded-3xl max-w-3xl w-full shadow-2xl border border-slate-200 flex flex-col max-h-[90vh] overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Sticky Header */}
        <div className="flex items-center justify-between px-5 sm:px-6 py-4 border-b border-slate-100 shrink-0 bg-white">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-9 h-9 rounded-xl bg-sky-50 text-[#009fe3] flex items-center justify-center border border-sky-100 shrink-0">
              <PhoneIcon className="w-4 h-4" />
            </div>
            <div className="min-w-0">
              <h3
                id="call-patient-modal-title"
                className="text-base font-extrabold text-slate-900 truncate"
              >
                {isAppointment
                  ? 'Call Patient — Appointment Follow-up'
                  : 'Call Patient — Token Follow-up'}
              </h3>
              <p className="text-[11px] text-slate-500 font-medium truncate">
                Reception Desk Calling Assistance • Does not alter queue stage
              </p>
            </div>
          </div>
          <button
            type="button"
            aria-label="Close call patient modal"
            onClick={onClose}
            disabled={submitting}
            className="p-1.5 rounded-lg text-slate-400 hover:text-slate-700 hover:bg-slate-100 cursor-pointer shrink-0"
          >
            <XIcon className="w-4 h-4" />
          </button>
        </div>

        {/* Scrollable Two-Column Body */}
        <div className="p-5 sm:p-6 overflow-y-auto flex-1">
          <div className="grid grid-cols-1 md:grid-cols-12 gap-5">
            {/* Left Column: Patient & Visit Context + Recent Calls */}
            <div className="md:col-span-5 space-y-3.5">
              <div className="p-4 rounded-2xl bg-sky-50/70 border border-sky-100 space-y-3">
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="text-sm font-extrabold text-slate-900 truncate">
                      {target.patient?.full_name || 'Patient'}
                    </div>
                    <div className="font-mono text-[11px] font-bold text-[#009fe3]">
                      {target.patient?.patient_code || '—'}
                    </div>
                  </div>
                  {target.tokenNumber ? (
                    <span className="px-2.5 py-1 rounded-lg bg-[#042451] text-white font-mono text-xs font-extrabold shrink-0">
                      {target.tokenNumber}
                    </span>
                  ) : target.scheduledAt ? (
                    <span className="px-2.5 py-1 rounded-lg bg-[#042451] text-white font-mono text-xs font-bold shrink-0">
                      {formatClinicTime(target.scheduledAt, timezone)}
                    </span>
                  ) : null}
                </div>

                <div className="space-y-1.5 text-xs text-slate-600 pt-2 border-t border-sky-200/60">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-slate-500 font-medium">Doctor:</span>
                    <span className="font-bold text-slate-800 truncate">
                      {target.doctorName || 'Any Doctor'}
                    </span>
                  </div>
                  {target.scheduledAt && (
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-slate-500 font-medium inline-flex items-center gap-1">
                        <CalendarIcon className="w-3 h-3" />
                        Scheduled:
                      </span>
                      <span className="font-semibold text-slate-800">
                        {formatClinicTime(target.scheduledAt, timezone)}
                      </span>
                    </div>
                  )}
                  {target.checkedInAt && (
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-slate-500 font-medium inline-flex items-center gap-1">
                        <ClockIcon className="w-3 h-3" />
                        Checked In:
                      </span>
                      <span className="font-semibold text-slate-800">
                        {formatClinicTime(target.checkedInAt, timezone)}
                      </span>
                    </div>
                  )}
                </div>

                <div className="flex items-center justify-between pt-2.5 border-t border-sky-200/60">
                  <span className="text-xs font-semibold text-slate-600">Patient Phone:</span>
                  {target.patient?.mobile ? (
                    <a
                      href={`tel:${target.patient.mobile}`}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-[#009fe3] text-white text-xs font-bold hover:bg-[#008bc7] transition-colors shadow-2xs"
                    >
                      <PhoneIcon className="w-3.5 h-3.5" />
                      <span>{target.patient.mobile}</span>
                    </a>
                  ) : (
                    <span className="text-xs text-slate-400 font-medium">No mobile registered</span>
                  )}
                </div>
              </div>

              {/* Recent Call History */}
              <div className="p-3.5 rounded-2xl bg-amber-50/60 border border-amber-200/80 space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[11px] font-extrabold uppercase tracking-wider text-amber-900">
                    Recent Call Log
                  </span>
                  {target.lastCallOutcome && (
                    <span
                      className={`px-2 py-0.5 rounded-full text-[10px] font-extrabold border ${getCallOutcomeBadgeClass(
                        target.lastCallOutcome
                      )}`}
                    >
                      {formatCallOutcomeLabel(target.lastCallOutcome)}
                    </span>
                  )}
                </div>
                {historyList.length > 0 ? (
                  <div className="space-y-1.5 max-h-36 overflow-y-auto pr-0.5">
                    {historyList
                      .slice(-3)
                      .reverse()
                      .map((entry, idx) => (
                        <div
                          key={idx}
                          className="p-2 rounded-xl bg-white border border-amber-100 text-[11px]"
                        >
                          <div className="flex items-center justify-between gap-2 font-bold">
                            <span className="text-amber-900">
                              {formatCallOutcomeLabel(entry.outcome)}
                            </span>
                            <span className="text-slate-400 text-[10px] shrink-0">
                              {formatClinicDateTime(entry.called_at, timezone)}
                            </span>
                          </div>
                          {entry.notes && (
                            <p className="text-slate-600 mt-0.5 italic">&ldquo;{entry.notes}&rdquo;</p>
                          )}
                        </div>
                      ))}
                  </div>
                ) : target.lastCallOutcome ? (
                  <div className="p-2 rounded-xl bg-white border border-amber-100 text-[11px]">
                    <div className="flex items-center justify-between gap-2 font-bold">
                      <span className="text-amber-900">
                        {formatCallOutcomeLabel(target.lastCallOutcome)}
                      </span>
                      <span className="text-slate-400 text-[10px]">
                        {formatClinicDateTime(target.lastCalledAt, timezone)}
                      </span>
                    </div>
                    {target.lastCallNote && (
                      <p className="text-slate-600 mt-0.5 italic">
                        &ldquo;{target.lastCallNote}&rdquo;
                      </p>
                    )}
                  </div>
                ) : (
                  <p className="text-xs text-slate-500 italic">No previous calls logged yet.</p>
                )}
              </div>
            </div>

            {/* Right Column: Call Outcome Options & Notes */}
            <div className="md:col-span-7 space-y-4">
              <div className="space-y-2">
                <label className="block text-xs font-extrabold text-slate-700 uppercase tracking-wider">
                  Call Outcome
                </label>
                <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-1 gap-2">
                  {CALL_OUTCOME_OPTIONS.map((opt) => (
                    <label
                      key={opt.value}
                      className={`flex items-center gap-2.5 p-2.5 rounded-xl border text-xs font-bold cursor-pointer transition-all ${
                        callOutcome === opt.value
                          ? opt.activeClass
                          : 'bg-white border-slate-200 text-slate-700 hover:bg-slate-50'
                      }`}
                    >
                      <input
                        type="radio"
                        name="patient_call_outcome"
                        value={opt.value}
                        checked={callOutcome === opt.value}
                        onChange={(e) => setCallOutcome(e.target.value)}
                        className={opt.radioClass}
                      />
                      <span>{opt.label}</span>
                    </label>
                  ))}
                </div>
              </div>

              <div>
                <label className="block text-xs font-extrabold text-slate-700 uppercase tracking-wider mb-1.5">
                  Call Notes (Optional)
                </label>
                <textarea
                  rows={2}
                  value={callNoteText}
                  onChange={(e) => setCallNoteText(e.target.value)}
                  placeholder="e.g. Traffic near Ring Road, arriving in 20 minutes..."
                  className="w-full px-3 py-2 rounded-xl border border-slate-200 text-xs font-medium focus:outline-hidden focus:border-[#009fe3] resize-none"
                />
              </div>
            </div>
          </div>
        </div>

        {/* Sticky Footer */}
        <div className="px-5 sm:px-6 py-3.5 border-t border-slate-100 bg-slate-50/70 flex items-center justify-end gap-2 shrink-0">
          <button
            type="button"
            onClick={onClose}
            disabled={submitting}
            className="px-4 py-2 rounded-xl bg-white border border-slate-200 hover:bg-slate-100 text-slate-700 text-xs font-bold cursor-pointer"
          >
            Cancel
          </button>
          <button
            type="button"
            disabled={submitting || isWriteLocked}
            onClick={() => void handleSubmit()}
            className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-[#009fe3] hover:bg-[#008bc7] text-white text-xs font-bold cursor-pointer disabled:opacity-50 shadow-xs"
          >
            {submitting ? (
              <>
                <RefreshCwIcon className="w-3.5 h-3.5 animate-spin" />
                <span>Logging...</span>
              </>
            ) : (
              <span>Save Call Outcome</span>
            )}
          </button>
        </div>
      </div>
    </div>
  );
}
