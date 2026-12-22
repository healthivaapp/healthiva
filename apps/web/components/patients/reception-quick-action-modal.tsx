'use client';

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { getSupabaseClient } from '@healthiva/supabase';
import { useBranch } from '@/context/branch-context';
import { DynamicFormRenderer } from '@/components/forms/dynamic-form-renderer';
import type { ResolvedFieldSchema } from '@/lib/services/form-service';
import { useModalScrollLock } from '@/lib/hooks/use-modal-scroll-lock';
import {
  AlertTriangleIcon,
  CalendarIcon,
  ClockIcon,
  CreditCardIcon,
  PhoneIcon,
  ReceiptIcon,
  RefreshCwIcon,
  RupeeIcon,
  SearchIcon,
  StethoscopeIcon,
  UserCheckIcon,
  XIcon,
} from '@/components/icons';
import { calculateCashChange, formatPaiseToRupees } from '@/lib/utils/billing-format';
import { convertLocalToUtc, getClinicNow } from '@/lib/utils/timezone';
import {
  DEFAULT_CLINIC_SCHEDULE,
  formatTimeDisplay,
  generateClinicTimeSlots,
} from '@/lib/utils/scheduling';
import type {
  EffectiveClinicSchedule,
  GenerateSlotsOptions,
  GeneratedShift,
  GeneratedSlot,
  ShiftBreak,
} from '@/lib/types/scheduling';

export interface ModalPatientSummary {
  id: string;
  patient_code: string;
  full_name: string;
  mobile: string | null;
  gender: string | null;
  date_of_birth?: string | null;
}

export interface ModalDoctorOption {
  id: string;
  full_name: string;
}

export interface ModalCheckInSuccessData {
  tokenNumber: string;
  tokenSeq: number;
  patientName: string;
  patientCode: string;
  invoiceId: string;
  invoiceNumber: string;
  feePaise: number;
  isWaived: boolean;
  changePaise: number;
}

export interface ReceptionQuickActionModalProps {
  mode: 'new_patient' | 'walk_in' | 'book_appointment';
  doctors: ModalDoctorOption[];
  clinicTimezone: string;
  schedule?: EffectiveClinicSchedule | null;
  appointments?: GenerateSlotsOptions['appointments'];
  cachedPatients?: ModalPatientSummary[];
  fees?: {
    consultationFeePaise: number;
    followupFeePaise: number;
    emergencyFeePaise: number;
  };
  serviceDate?: string;
  selectedDate?: string;
  nextNewToken?: string;
  initialPatient?: ModalPatientSummary | null;
  initialApptForCheckIn?: {
    id: string;
    doctor_id: string | null;
    patient?: ModalPatientSummary | null;
  } | null;
  onClose: () => void;
  onSuccess: (result: {
    mode: 'new_patient' | 'walk_in' | 'book_appointment';
    message: string;
    chartLabelInvoiceId?: string | null;
    checkinSuccessData?: ModalCheckInSuccessData | null;
  }) => void;
}

export function ReceptionQuickActionModal({
  mode,
  doctors,
  clinicTimezone,
  schedule,
  appointments = [],
  cachedPatients = [],
  fees,
  serviceDate,
  selectedDate,
  nextNewToken = 'T-001',
  initialPatient = null,
  initialApptForCheckIn = null,
  onClose,
  onSuccess,
}: ReceptionQuickActionModalProps) {
  useModalScrollLock(true);
  const { activeBranch, hasPermission, isOwner, isModuleEnabled, entitlements } = useBranch();
  const activeBranchId = activeBranch?.id || null;
  const isWriteLocked = Boolean(entitlements?.isWriteLocked);
  const isBillingEnabled = Boolean(isModuleEnabled('billing'));
  const canCollectBilling = Boolean(
    isBillingEnabled && (isOwner || hasPermission('billing.collect'))
  );

  // Patient Registration Form
  const [newPatientForm, setNewPatientForm] = useState({
    full_name: '',
    mobile: '',
    gender: 'male',
    date_of_birth: '',
    address: '',
  });

  // Walk-in / Book Appointment Form State
  const [selectedPatient, setSelectedPatient] = useState<ModalPatientSummary | null>(
    initialApptForCheckIn?.patient || initialPatient || null
  );
  const [modalPatientQuery, setModalPatientQuery] = useState<string>('');
  const [modalSearchMode, setModalSearchMode] = useState<'general' | 'patient_number'>('general');
  const [modalPatientResults, setModalPatientResults] = useState<ModalPatientSummary[]>([]);
  const [modalSearching, setModalSearching] = useState<boolean>(false);
  const [modalDoctorId, setModalDoctorId] = useState<string>(
    initialApptForCheckIn?.doctor_id || ''
  );
  const [modalVisitType, setModalVisitType] = useState<'walk_in' | 'follow_up'>('walk_in');
  const [isEmergency, setIsEmergency] = useState<boolean>(false);
  const [modalScheduledTime, setModalScheduledTime] = useState<string>('');
  const [modalApptDate, setModalApptDate] = useState<string>(
    selectedDate || serviceDate || getClinicNow(clinicTimezone).date
  );

  // Upfront Billing Form State
  const consultationFeePaise = fees?.consultationFeePaise ?? 30000;
  const followupFeePaise = fees?.followupFeePaise ?? 15000;
  const emergencyFeePaise = fees?.emergencyFeePaise ?? 50000;

  const [isFeeWaived, setIsFeeWaived] = useState<boolean>(false);
  const [waiverReason, setWaiverReason] = useState<string>('');
  const [paymentMethod, setPaymentMethod] = useState<'cash' | 'upi'>('cash');
  const [tenderedRupees, setTenderedRupees] = useState<string>(
    (consultationFeePaise / 100).toFixed(2)
  );
  const [upiRef, setUpiRef] = useState<string>('');
  const [upiVerified, setUpiVerified] = useState<boolean>(false);
  const checkinIdempotencyKeyRef = useRef<string>(crypto.randomUUID());

  // Dynamic Custom Fields
  const [activeCustomSchema, setActiveCustomSchema] = useState<ResolvedFieldSchema[]>([]);
  const [schemaLoading, setSchemaLoading] = useState<boolean>(true);
  const [schemaError, setSchemaError] = useState<string | null>(null);
  const [customFieldValues, setCustomFieldValues] = useState<Record<string, unknown>>({});
  const [customFieldErrors, setCustomFieldErrors] = useState<Record<string, string>>({});
  const schemaCacheRef = useRef<Record<string, ResolvedFieldSchema[]>>({});
  const schemaAbortRef = useRef<AbortController | null>(null);

  // Submission State
  const [modalSubmitting, setModalSubmitting] = useState<boolean>(false);
  const [modalError, setModalError] = useState<string | null>(null);

  const modalSearchAbortRef = useRef<AbortController | null>(null);
  const searchCacheRef = useRef<
    Map<string, { ts: number; results: ModalPatientSummary[] }>
  >(new Map());

  const modalSearchValidationError =
    modalSearchMode === 'patient_number' &&
    modalPatientQuery.trim() !== '' &&
    !/^\d{1,10}$/.test(modalPatientQuery.trim())
      ? 'Enter digits only (e.g. 23 for PT-000023).'
      : null;

  const getAccessToken = useCallback(async (): Promise<string | null> => {
    const supabase = getSupabaseClient();
    const { data } = await supabase.auth.getSession();
    return data?.session?.access_token || null;
  }, []);

  // Load Dynamic Form Schema (preserving branch cache, abort safety, and visible error state)
  const loadCustomSchema = useCallback(
    async (forceRefresh = false) => {
      if (!activeBranchId) return;
      const entityType =
        mode === 'new_patient'
          ? 'patient'
          : mode === 'walk_in'
          ? 'encounter'
          : 'appointment';
      const cacheKey = `${activeBranchId}:${entityType}`;

      setSchemaError(null);
      setCustomFieldValues({});
      setCustomFieldErrors({});

      if (!forceRefresh && schemaCacheRef.current[cacheKey]) {
        setActiveCustomSchema(schemaCacheRef.current[cacheKey]);
        setSchemaLoading(false);
        return;
      }

      schemaAbortRef.current?.abort();
      const ctrl = new AbortController();
      schemaAbortRef.current = ctrl;

      setSchemaLoading(true);
      setActiveCustomSchema([]);

      try {
        const token = await getAccessToken();
        if (!token || ctrl.signal.aborted) {
          if (!ctrl.signal.aborted) {
            setSchemaError('Session expired while loading custom fields. Please retry.');
          }
          return;
        }
        const params = new URLSearchParams({
          clinic_id: activeBranchId,
          mode: 'form_schema',
          entity_type: entityType,
        });
        const res = await fetch(`/api/reception/dashboard?${params.toString()}`, {
          headers: { Authorization: `Bearer ${token}` },
          signal: ctrl.signal,
        });
        const payload = await res.json();
        if (ctrl.signal.aborted) return;

        if (!res.ok || !payload.success || !payload.data) {
          setSchemaError(
            payload?.error || 'Unable to load clinic custom fields. Please retry.'
          );
          return;
        }

        const schema = Array.isArray(payload.data.schema) ? payload.data.schema : [];
        schemaCacheRef.current[cacheKey] = schema;
        setActiveCustomSchema(schema);
      } catch (err: unknown) {
        if (!(err instanceof DOMException && err.name === 'AbortError')) {
          setSchemaError('Network error loading clinic custom fields. Please retry.');
        }
      } finally {
        if (!ctrl.signal.aborted) {
          setSchemaLoading(false);
        }
      }
    },
    [activeBranchId, mode, getAccessToken]
  );

  useEffect(() => {
    const timer = setTimeout(() => {
      void loadCustomSchema();
    }, 0);
    return () => {
      clearTimeout(timer);
      schemaAbortRef.current?.abort();
    };
  }, [loadCustomSchema]);

  // Dynamic Shift & Slot Generator
  const defaultApptDuration = schedule?.appointment_duration_minutes || 15;
  const generatedSlotsData = useMemo(() => {
    const baseSchedule = schedule || DEFAULT_CLINIC_SCHEDULE;
    const targetDate =
      modalApptDate || selectedDate || serviceDate || getClinicNow(clinicTimezone).date;

    return generateClinicTimeSlots({
      schedule: baseSchedule,
      dateStr: targetDate,
      timezone: clinicTimezone,
      appointments,
      doctorId: modalDoctorId || undefined,
    });
  }, [schedule, modalApptDate, selectedDate, serviceDate, clinicTimezone, appointments, modalDoctorId]);

  const effectiveScheduledTime = useMemo(() => {
    if (!modalScheduledTime || generatedSlotsData.isClosed) return '';
    const matchingSlot = generatedSlotsData.shifts
      .flatMap((s: GeneratedShift) => s.slots)
      .find((s: GeneratedSlot) => s.time === modalScheduledTime);
    if (!matchingSlot || matchingSlot.isBooked || matchingSlot.overlapsBreak || matchingSlot.isPast) {
      return '';
    }
    return modalScheduledTime;
  }, [generatedSlotsData, modalScheduledTime]);

  // Patient Lookup (0ms local cache + Patient Number mode + debounced server search)
  useEffect(() => {
    const clean = modalPatientQuery.trim();
    if (!clean || !activeBranchId || mode === 'new_patient' || modalSearchValidationError) {
      modalSearchAbortRef.current?.abort();
      return;
    }

    const cleanLower = clean.toLowerCase();
    const canonicalCode =
      modalSearchMode === 'patient_number' ? `PT-${clean.padStart(6, '0')}` : null;

    const matchesPatient = (pt: ModalPatientSummary) => {
      if (modalSearchMode === 'patient_number') {
        return (pt.patient_code || '').toUpperCase() === canonicalCode;
      }
      const name = (pt.full_name || '').toLowerCase();
      const code = (pt.patient_code || '').toLowerCase();
      const mobile = pt.mobile || '';
      return name.includes(cleanLower) || code.includes(cleanLower) || mobile.includes(clean);
    };

    const localMatches: ModalPatientSummary[] = [];
    const seen = new Set<string>();
    for (const pt of cachedPatients) {
      if (!seen.has(pt.id) && matchesPatient(pt)) {
        seen.add(pt.id);
        localMatches.push(pt);
      }
    }

    const cacheKey = `${activeBranchId}:${modalSearchMode}:${canonicalCode || cleanLower}`;
    const cached = searchCacheRef.current.get(cacheKey);
    if (cached && Date.now() - cached.ts < 20_000) {
      const t = setTimeout(() => {
        setModalPatientResults(cached.results);
        setModalSearching(false);
      }, 0);
      return () => clearTimeout(t);
    }

    const abortCtrl = new AbortController();
    modalSearchAbortRef.current?.abort();
    modalSearchAbortRef.current = abortCtrl;

    const initTimer = setTimeout(() => {
      setModalPatientResults(localMatches);
      setModalSearching(true);
    }, 0);

    const timer = setTimeout(async () => {
      try {
        const token = await getAccessToken();
        if (!token || abortCtrl.signal.aborted) {
          setModalSearching(false);
          return;
        }
        const params = new URLSearchParams({
          clinic_id: activeBranchId,
          mode: 'search',
          search_mode: modalSearchMode,
          q: clean,
          limit: modalSearchMode === 'patient_number' ? '5' : '8',
        });
        const res = await fetch(`/api/reception/dashboard?${params.toString()}`, {
          headers: { Authorization: `Bearer ${token}` },
          signal: abortCtrl.signal,
        });
        const payload = await res.json();
        if (res.ok && payload.success && !abortCtrl.signal.aborted) {
          const serverList: ModalPatientSummary[] = payload.data || [];
          searchCacheRef.current.set(cacheKey, { ts: Date.now(), results: serverList });
          setModalPatientResults(serverList);
        }
      } catch {
        // Ignore aborted
      } finally {
        if (!abortCtrl.signal.aborted) setModalSearching(false);
      }
    }, 220);

    return () => {
      clearTimeout(initTimer);
      clearTimeout(timer);
      abortCtrl.abort();
    };
  }, [
    modalPatientQuery,
    modalSearchMode,
    modalSearchValidationError,
    activeBranchId,
    mode,
    cachedPatients,
    getAccessToken,
  ]);

  const visiblePatientResults =
    !modalPatientQuery.trim() || modalSearchValidationError ? [] : modalPatientResults;

  // Derived Upfront Billing Calculations
  const activeFeePaise = isEmergency
    ? emergencyFeePaise
    : modalVisitType === 'follow_up'
    ? followupFeePaise
    : consultationFeePaise;
  const parsedTendered = parseFloat(tenderedRupees);
  const activeTenderedPaise =
    isNaN(parsedTendered) || parsedTendered < 0 ? 0 : Math.round(parsedTendered * 100);
  const isCashInsufficient =
    mode === 'walk_in' && !isFeeWaived && paymentMethod === 'cash' && activeTenderedPaise < activeFeePaise;
  const activeChangePaise =
    activeTenderedPaise >= activeFeePaise
      ? calculateCashChange(activeTenderedPaise, activeFeePaise)
      : 0;

  const handleModalSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeBranchId || isWriteLocked) return;

    setModalError(null);
    setCustomFieldErrors({});
    setModalSubmitting(true);

    try {
      const token = await getAccessToken();
      if (!token) {
        setModalError('Authentication session expired or unavailable. Please sign in again.');
        return;
      }

      if (mode === 'new_patient') {
        if (newPatientForm.mobile && !/^[6-9]\d{9}$/.test(newPatientForm.mobile)) {
          setModalError(
            'Please enter a valid 10-digit Indian mobile number starting with 6, 7, 8, or 9.'
          );
          return;
        }
        const res = await fetch('/api/reception/dashboard', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({
            action: 'create_patient',
            clinic_id: activeBranchId,
            full_name: newPatientForm.full_name,
            mobile: newPatientForm.mobile,
            gender: newPatientForm.gender,
            date_of_birth: newPatientForm.date_of_birth || null,
            address: newPatientForm.address || null,
            custom_fields: customFieldValues,
          }),
        });
        const payload = await res.json();
        if (!res.ok || !payload.success) {
          if (payload.fieldErrors) setCustomFieldErrors(payload.fieldErrors);
          setModalError(payload.error || 'Failed to register patient.');
          return;
        }
        onSuccess({
          mode: 'new_patient',
          message: `Registered ${payload.data?.full_name} (${payload.data?.patient_code})`,
        });
        return;
      }

      if (!selectedPatient?.id) {
        setModalError('Please search and select a patient first.');
        return;
      }

      if (mode === 'walk_in') {
        if (isBillingEnabled && canCollectBilling) {
          const feePaise = activeFeePaise;
          if (isFeeWaived) {
            if (!waiverReason.trim()) {
              setModalError('Waiver reason is required when consultation fee is waived.');
              return;
            }
          } else if (paymentMethod === 'cash') {
            const parsed = parseFloat(tenderedRupees);
            const tenderedPaise = isNaN(parsed) || parsed < 0 ? 0 : Math.round(parsed * 100);
            if (tenderedPaise < feePaise) {
              setModalError(`Cash received must be at least ${formatPaiseToRupees(feePaise)}.`);
              return;
            }
          } else if (paymentMethod === 'upi' && !upiVerified) {
            setModalError(
              'Please verify the UPI payment credit on clinic soundbox / app and check the verification box.'
            );
            return;
          }

          const tenderedPaise = isFeeWaived
            ? 0
            : paymentMethod === 'cash'
            ? Math.round((parseFloat(tenderedRupees) || 0) * 100)
            : feePaise;

          const res = await fetch('/api/billing', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${token}`,
            },
            body: JSON.stringify({
              action: 'check_in_with_billing',
              clinic_id: activeBranchId,
              patient_id: selectedPatient.id,
              doctor_id: modalDoctorId || null,
              appointment_id: initialApptForCheckIn?.id || null,
              visit_type: initialApptForCheckIn ? 'appointment' : modalVisitType,
              is_emergency: isEmergency,
              fee_paise: feePaise,
              is_fee_waived: isFeeWaived,
              waiver_reason: isFeeWaived ? waiverReason.trim() : null,
              payment_method: isFeeWaived ? undefined : paymentMethod,
              tendered_paise: isFeeWaived ? undefined : tenderedPaise,
              transaction_reference:
                !isFeeWaived && paymentMethod === 'upi' ? upiRef.trim() || undefined : undefined,
              upi_verified_by_staff: !isFeeWaived && paymentMethod === 'upi' ? upiVerified : false,
              idempotency_key: checkinIdempotencyKeyRef.current,
              custom_fields: customFieldValues,
            }),
          });

          const payload = await res.json();
          if (!res.ok || !payload.success) {
            if (payload.fieldErrors) setCustomFieldErrors(payload.fieldErrors);
            setModalError(payload.error || 'Check-in with upfront billing failed.');
            return;
          }

          const isNewCase = modalVisitType === 'walk_in';
          if (isNewCase && payload.data?.invoice_id) {
            onSuccess({
              mode: 'walk_in',
              message: `Issued Token ${payload.data.token_number} for ${selectedPatient.full_name} — Patient Chart Label ready`,
              chartLabelInvoiceId: payload.data.invoice_id,
            });
            return;
          }

          onSuccess({
            mode: 'walk_in',
            message: `Issued Token ${payload.data.token_number} for ${selectedPatient.full_name}`,
            checkinSuccessData: {
              tokenNumber: payload.data.token_number,
              tokenSeq: payload.data.token_seq,
              patientName: selectedPatient.full_name,
              patientCode: selectedPatient.patient_code,
              invoiceId: payload.data.invoice_id,
              invoiceNumber: payload.data.invoice_number,
              feePaise: payload.data.fee_paise,
              isWaived: Boolean(payload.data.is_fee_waived),
              changePaise: payload.data.change_paise || 0,
            },
          });
          return;
        }

        const res = await fetch('/api/reception/dashboard', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({
            action: 'check_in',
            clinic_id: activeBranchId,
            patient_id: selectedPatient.id,
            doctor_id: modalDoctorId || null,
            visit_type: modalVisitType,
            is_emergency: isEmergency,
            custom_fields: customFieldValues,
          }),
        });
        const payload = await res.json();
        if (!res.ok || !payload.success) {
          if (payload.fieldErrors) setCustomFieldErrors(payload.fieldErrors);
          setModalError(payload.error || 'Walk-in check-in failed.');
          return;
        }
        onSuccess({
          mode: 'walk_in',
          message: `Issued Token ${payload.data?.token_number} for ${selectedPatient.full_name}`,
        });
        return;
      }

      if (mode === 'book_appointment') {
        if (!effectiveScheduledTime) {
          setModalError('Please select an available appointment time slot.');
          return;
        }
        const clinicNow = getClinicNow(clinicTimezone);
        const baseDate = modalApptDate || selectedDate || serviceDate || clinicNow.date;
        if (baseDate === clinicNow.date) {
          const [appHour, appMin] = effectiveScheduledTime.split(':').map(Number);
          if (appHour < clinicNow.hour || (appHour === clinicNow.hour && appMin < clinicNow.minute)) {
            setModalError(
              'Cannot book appointment in the past. Please select an upcoming time slot.'
            );
            return;
          }
        }
        const scheduledIso = convertLocalToUtc(baseDate, effectiveScheduledTime, clinicTimezone);
        const res = await fetch('/api/reception/dashboard', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({
            action: 'create_appointment',
            clinic_id: activeBranchId,
            patient_id: selectedPatient.id,
            doctor_id: modalDoctorId || null,
            scheduled_at: scheduledIso,
            duration_minutes: defaultApptDuration,
            custom_fields: customFieldValues,
          }),
        });
        const payload = await res.json();
        if (!res.ok || !payload.success) {
          if (payload.fieldErrors) setCustomFieldErrors(payload.fieldErrors);
          setModalError(payload.error || 'Failed to book appointment.');
          return;
        }
        onSuccess({
          mode: 'book_appointment',
          message: `Appointment booked for ${selectedPatient.full_name}`,
        });
      }
    } catch (err: unknown) {
      setModalError(err instanceof Error ? err.message : 'Unexpected error submitting action.');
    } finally {
      setModalSubmitting(false);
    }
  };

  return (
    <div
      data-testid={`modal-${mode}`}
      className={`fixed inset-0 z-50 flex justify-center bg-slate-900/40 backdrop-blur-xs ${
        mode === 'new_patient' ? 'items-center p-4' : 'items-end sm:items-center p-0 sm:p-4'
      }`}
    >
      <div
        className={`bg-white shadow-2xl w-full flex flex-col overflow-hidden ${
          mode === 'new_patient'
            ? 'rounded-3xl border border-slate-200 max-w-lg max-h-[90vh]'
            : 'h-[100dvh] sm:h-auto sm:max-h-[90dvh] sm:max-w-[96vw] lg:max-w-[1060px] xl:max-w-[1140px] rounded-none sm:rounded-3xl border-0 sm:border sm:border-slate-200'
        }`}
      >
        {/* Compact Sticky Modal Header */}
        <div className="shrink-0 px-4 sm:px-6 py-3 sm:py-3.5 border-b border-slate-100 flex items-center justify-between gap-3 bg-white">
          <div className="flex items-center gap-2.5 min-w-0">
            {mode !== 'new_patient' && (
              <div
                className={`w-9 h-9 rounded-xl flex items-center justify-center shrink-0 border ${
                  mode === 'walk_in'
                    ? 'bg-amber-50 text-amber-600 border-amber-200/80'
                    : 'bg-emerald-50 text-emerald-600 border-emerald-200/80'
                }`}
              >
                {mode === 'walk_in' ? (
                  <UserCheckIcon className="w-4 h-4" />
                ) : (
                  <CalendarIcon className="w-4 h-4" />
                )}
              </div>
            )}
            <div className="min-w-0">
              <h3 className="text-sm sm:text-base font-extrabold text-slate-900 truncate">
                {mode === 'new_patient'
                  ? 'Register New Patient'
                  : mode === 'walk_in'
                  ? 'Walk-in Check-in & Issue Token'
                  : 'Book Appointment'}
              </h3>
              <p className="text-[11px] text-slate-400 font-medium truncate">
                Branch: {activeBranch?.name || 'Active Branch'}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close modal"
            className="p-2 rounded-xl text-slate-400 hover:text-slate-700 hover:bg-slate-100 cursor-pointer shrink-0 transition-colors"
          >
            <XIcon className="w-4 h-4" />
          </button>
        </div>

        <form onSubmit={handleModalSubmit} className="flex-1 min-h-0 flex flex-col">
          <div className="flex-1 min-h-0 overflow-y-auto px-4 sm:px-6 py-3.5 sm:py-4 space-y-3">
            {modalError && (
              <div
                role="alert"
                className="p-3 rounded-xl bg-rose-50 border border-rose-200 text-rose-700 text-xs font-bold flex items-start gap-2"
              >
                <AlertTriangleIcon className="w-4 h-4 shrink-0 mt-0.5" />
                <span>{modalError}</span>
              </div>
            )}

            {mode === 'new_patient' ? (
              <>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label className="block text-xs font-bold text-slate-700 mb-1">
                      Full Name <span className="text-rose-500">*</span>
                    </label>
                    <input
                      type="text"
                      required
                      value={newPatientForm.full_name}
                      onChange={(e) =>
                        setNewPatientForm({ ...newPatientForm, full_name: e.target.value })
                      }
                      placeholder="e.g. Ramesh Patel"
                      className="w-full px-3 py-2 rounded-xl border border-slate-200 text-xs font-medium focus:outline-hidden focus:border-[#009fe3]"
                    />
                  </div>
                  <div>
                    <div className="flex items-center justify-between mb-1">
                      <label className="block text-xs font-bold text-slate-700">
                        Mobile Number <span className="text-slate-400 font-normal">(10 digits)</span>
                      </label>
                      <span className="text-[10px] font-semibold text-slate-400 font-mono">
                        {newPatientForm.mobile.length}/10
                      </span>
                    </div>
                    <input
                      type="tel"
                      maxLength={10}
                      value={newPatientForm.mobile}
                      onChange={(e) => {
                        const val = e.target.value.replace(/\D/g, '').slice(0, 10);
                        setNewPatientForm({ ...newPatientForm, mobile: val });
                      }}
                      placeholder="10-digit mobile (e.g. 9876543210)"
                      className={`w-full px-3 py-2 rounded-xl border text-xs font-mono font-medium focus:outline-hidden ${
                        newPatientForm.mobile.length === 10
                          ? /^[6-9]\d{9}$/.test(newPatientForm.mobile)
                            ? 'border-emerald-400 bg-emerald-50/20 focus:border-emerald-500'
                            : 'border-rose-300 bg-rose-50/20 focus:border-rose-400'
                          : 'border-slate-200 focus:border-[#009fe3]'
                      }`}
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-bold text-slate-700 mb-1">Gender</label>
                    <select
                      value={newPatientForm.gender}
                      onChange={(e) =>
                        setNewPatientForm({ ...newPatientForm, gender: e.target.value })
                      }
                      className="w-full px-3 py-2 rounded-xl border border-slate-200 text-xs font-medium focus:outline-hidden focus:border-[#009fe3]"
                    >
                      <option value="male">Male</option>
                      <option value="female">Female</option>
                      <option value="other">Other</option>
                    </select>
                  </div>
                  <div>
                    <label className="block text-xs font-bold text-slate-700 mb-1">
                      Date of Birth
                    </label>
                    <input
                      type="date"
                      value={newPatientForm.date_of_birth}
                      onChange={(e) =>
                        setNewPatientForm({ ...newPatientForm, date_of_birth: e.target.value })
                      }
                      className="w-full px-3 py-2 rounded-xl border border-slate-200 text-xs font-medium focus:outline-hidden focus:border-[#009fe3]"
                    />
                  </div>
                </div>
                {schemaLoading ? (
                  <div className="pt-2 border-t border-slate-100 text-[11px] font-bold text-slate-400">
                    Loading Branch Custom Fields...
                  </div>
                ) : schemaError ? (
                  <div
                    role="alert"
                    data-testid="custom-fields-error"
                    className="p-3 rounded-xl bg-rose-50 border border-rose-200 text-rose-700 text-xs font-semibold flex items-center justify-between gap-2"
                  >
                    <span>{schemaError}</span>
                    <button
                      type="button"
                      onClick={() => void loadCustomSchema(true)}
                      className="px-2.5 py-1 rounded-lg bg-white border border-rose-200 text-rose-700 font-bold cursor-pointer shrink-0"
                    >
                      Retry
                    </button>
                  </div>
                ) : activeCustomSchema.length > 0 ? (
                  <div className="pt-2 border-t border-slate-100">
                    <div className="text-[11px] font-extrabold text-slate-500 uppercase tracking-wider mb-2">
                      Clinic Custom Fields
                    </div>
                    <DynamicFormRenderer
                      schema={activeCustomSchema}
                      values={customFieldValues}
                      onChange={(k, v) => setCustomFieldValues((prev) => ({ ...prev, [k]: v }))}
                      errors={customFieldErrors}
                      disabled={modalSubmitting}
                    />
                  </div>
                ) : null}
              </>
            ) : (
              <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-start">
                {/* Left Column (~42%): Patient Information + Dynamic Custom Fields */}
                <div className="lg:col-span-5 flex flex-col gap-3 min-w-0">
                  <div className="bg-slate-50/80 rounded-2xl border border-slate-200/80 p-3.5 space-y-2.5">
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-1.5">
                        <SearchIcon className="w-3.5 h-3.5 text-[#009fe3] shrink-0" />
                        <span className="text-xs font-black text-slate-800 uppercase tracking-wider">
                          Patient Information
                        </span>
                      </div>
                      <span className="text-[10px] font-bold text-rose-500">* Required</span>
                    </div>

                    {selectedPatient ? (
                      <div
                        data-testid="selected-patient-card"
                        className="p-3 rounded-xl bg-white border border-sky-200 shadow-2xs flex items-start justify-between gap-2.5"
                      >
                        <div className="flex items-start gap-2.5 min-w-0">
                          <div className="w-9 h-9 rounded-xl bg-sky-50 border border-sky-200/80 text-[#009fe3] font-black text-xs flex items-center justify-center shrink-0">
                            {(selectedPatient.full_name || 'P')
                              .split(' ')
                              .map((w) => w[0])
                              .slice(0, 2)
                              .join('')
                              .toUpperCase()}
                          </div>
                          <div className="min-w-0">
                            <div className="flex items-center gap-1.5 flex-wrap">
                              <span className="text-xs font-extrabold text-slate-900 truncate">
                                {selectedPatient.full_name}
                              </span>
                              <span className="px-1.5 py-0.5 rounded bg-sky-50 text-[#009fe3] border border-sky-200/70 font-mono text-[10px] font-bold shrink-0">
                                {selectedPatient.patient_code}
                              </span>
                            </div>
                            <div className="flex items-center gap-2 text-[11px] text-slate-500 font-medium mt-1 flex-wrap">
                              {selectedPatient.mobile && (
                                <span className="inline-flex items-center gap-1">
                                  <PhoneIcon className="w-3 h-3 text-slate-400" />
                                  {selectedPatient.mobile}
                                </span>
                              )}
                              {selectedPatient.gender && (
                                <span className="capitalize">· {selectedPatient.gender}</span>
                              )}
                            </div>
                          </div>
                        </div>
                        <button
                          type="button"
                          onClick={() => {
                            setSelectedPatient(null);
                            setIsEmergency(false);
                          }}
                          className="px-2 py-1 rounded-lg text-[11px] font-bold text-rose-600 hover:bg-rose-50 cursor-pointer shrink-0 transition-colors"
                        >
                          Change
                        </button>
                      </div>
                    ) : (
                      <div className="space-y-2">
                        <div
                          data-testid="modal-search-mode-toggle"
                          className="inline-flex items-center p-0.5 rounded-lg bg-slate-200/70 border border-slate-200 text-[11px] font-bold"
                        >
                          <button
                            type="button"
                            data-testid="search-mode-general"
                            onClick={() => {
                              if (modalSearchMode !== 'general') {
                                modalSearchAbortRef.current?.abort();
                                setModalSearchMode('general');
                                setModalPatientQuery('');
                                setModalPatientResults([]);
                              }
                            }}
                            className={`px-2.5 py-1 rounded-md transition-all cursor-pointer ${
                              modalSearchMode === 'general'
                                ? 'bg-white text-slate-900 shadow-2xs'
                                : 'text-slate-600 hover:text-slate-900'
                            }`}
                          >
                            General Search
                          </button>
                          <button
                            type="button"
                            data-testid="search-mode-patient-number"
                            onClick={() => {
                              if (modalSearchMode !== 'patient_number') {
                                modalSearchAbortRef.current?.abort();
                                setModalSearchMode('patient_number');
                                setModalPatientQuery('');
                                setModalPatientResults([]);
                              }
                            }}
                            className={`px-2.5 py-1 rounded-md transition-all cursor-pointer ${
                              modalSearchMode === 'patient_number'
                                ? 'bg-white text-[#009fe3] shadow-2xs'
                                : 'text-slate-600 hover:text-slate-900'
                            }`}
                          >
                            Patient Number
                          </button>
                        </div>

                        <div className="relative">
                          <div className="relative">
                            <SearchIcon className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                            <input
                              type="text"
                              inputMode={modalSearchMode === 'patient_number' ? 'numeric' : 'text'}
                              value={modalPatientQuery}
                              onChange={(e) => setModalPatientQuery(e.target.value)}
                              placeholder={
                                modalSearchMode === 'patient_number'
                                  ? 'Enter patient number digits (e.g. 23 for PT-000023)...'
                                  : 'Search by mobile, PT-000001, or name...'
                              }
                              aria-label="Search patient"
                              className={`w-full pl-9 pr-8 py-2.5 sm:py-2 rounded-xl border bg-white text-xs font-medium focus:outline-hidden focus:ring-2 ${
                                modalSearchValidationError
                                  ? 'border-rose-400 focus:border-rose-500 focus:ring-rose-100'
                                  : 'border-slate-200 focus:border-[#009fe3] focus:ring-sky-100'
                              }`}
                            />
                            {modalSearching ? (
                              <RefreshCwIcon className="w-3.5 h-3.5 text-[#009fe3] animate-spin absolute right-3 top-1/2 -translate-y-1/2" />
                            ) : modalPatientQuery ? (
                              <button
                                type="button"
                                onClick={() => {
                                  setModalPatientQuery('');
                                  setModalPatientResults([]);
                                }}
                                aria-label="Clear search"
                                className="absolute right-3 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600 cursor-pointer"
                              >
                                <XIcon className="w-3.5 h-3.5" />
                              </button>
                            ) : null}
                          </div>
                          {modalSearchValidationError && (
                            <p
                              data-testid="modal-search-validation-error"
                              className="text-[11px] font-semibold text-rose-600 mt-1"
                            >
                              {modalSearchValidationError}
                            </p>
                          )}
                          {visiblePatientResults.length > 0 && !modalSearchValidationError && (
                            <div className="absolute left-0 right-0 top-full mt-1 bg-white rounded-xl border border-slate-200 shadow-2xl z-50 max-h-52 overflow-y-auto divide-y divide-slate-100">
                              {visiblePatientResults.map((pt) => (
                                <button
                                  key={pt.id}
                                  type="button"
                                  onClick={() => {
                                    setSelectedPatient(pt);
                                    setIsEmergency(false);
                                    setModalPatientResults([]);
                                    setModalPatientQuery('');
                                  }}
                                  className="w-full text-left px-3 py-2.5 hover:bg-sky-50 flex items-center justify-between gap-2 text-xs cursor-pointer transition-colors"
                                >
                                  <div className="min-w-0">
                                    <div className="font-bold text-slate-900 truncate">
                                      {pt.full_name}
                                    </div>
                                    <div className="text-[10px] text-slate-400 font-medium">
                                      {pt.mobile || 'No mobile'} {pt.gender ? `· ${pt.gender}` : ''}
                                    </div>
                                  </div>
                                  <span className="font-mono text-[10px] font-bold px-1.5 py-0.5 rounded bg-sky-50 text-[#009fe3] border border-sky-100 shrink-0">
                                    {pt.patient_code}
                                  </span>
                                </button>
                              ))}
                            </div>
                          )}
                        </div>
                      </div>
                    )}
                  </div>

                  {schemaLoading ? (
                    <div className="bg-slate-50/70 rounded-2xl border border-slate-200/80 p-3.5">
                      <div className="text-[11px] font-extrabold text-slate-400 uppercase tracking-wider mb-2">
                        Loading Branch Custom Fields...
                      </div>
                      <div className="min-h-[96px] rounded-xl bg-white border border-slate-100 p-3 space-y-2 animate-pulse">
                        <div className="h-3 w-1/3 bg-slate-200 rounded"></div>
                        <div className="h-8 bg-slate-200/70 rounded-xl"></div>
                      </div>
                    </div>
                  ) : schemaError ? (
                    <div
                      role="alert"
                      data-testid="custom-fields-error"
                      className="p-3 rounded-2xl bg-rose-50 border border-rose-200 text-rose-700 text-xs font-semibold flex items-center justify-between gap-2"
                    >
                      <span>{schemaError}</span>
                      <button
                        type="button"
                        onClick={() => void loadCustomSchema(true)}
                        className="px-2.5 py-1 rounded-lg bg-white border border-rose-200 text-rose-700 font-bold cursor-pointer shrink-0"
                      >
                        Retry
                      </button>
                    </div>
                  ) : activeCustomSchema.length > 0 ? (
                    <div className="bg-slate-50/70 rounded-2xl border border-slate-200/80 p-3.5 space-y-2.5">
                      <div className="text-[11px] font-extrabold text-slate-600 uppercase tracking-wider">
                        Clinic Custom Fields
                      </div>
                      <DynamicFormRenderer
                        schema={activeCustomSchema}
                        values={customFieldValues}
                        onChange={(k, v) => setCustomFieldValues((prev) => ({ ...prev, [k]: v }))}
                        errors={customFieldErrors}
                        disabled={modalSubmitting}
                      />
                    </div>
                  ) : null}
                </div>

                {/* Right Column (~58%) */}
                <div className="lg:col-span-7 flex flex-col gap-3 min-w-0">
                  <div className="bg-white rounded-2xl border border-slate-200/80 p-3.5 space-y-3">
                    <div className="flex items-center gap-1.5">
                      {mode === 'walk_in' ? (
                        <StethoscopeIcon className="w-3.5 h-3.5 text-[#009fe3] shrink-0" />
                      ) : (
                        <CalendarIcon className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
                      )}
                      <span className="text-xs font-black text-slate-800 uppercase tracking-wider">
                        {mode === 'walk_in' ? 'Visit & Doctor' : 'Schedule & Appointment Slot'}
                      </span>
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                      <div>
                        <label className="block text-xs font-bold text-slate-700 mb-1">
                          Doctor (Optional)
                        </label>
                        <select
                          value={modalDoctorId}
                          onChange={(e) => setModalDoctorId(e.target.value)}
                          className="w-full px-3 py-2 rounded-xl border border-slate-200 bg-white text-xs font-medium focus:outline-hidden focus:border-[#009fe3]"
                        >
                          <option value="">Unassigned / Any Doctor</option>
                          {doctors.map((d) => (
                            <option key={d.id} value={d.id}>
                              {d.full_name}
                            </option>
                          ))}
                        </select>
                      </div>

                      {mode === 'walk_in' ? (
                        <div>
                          <label className="block text-xs font-bold text-slate-700 mb-1">
                            Visit Type
                          </label>
                          <select
                            data-testid="modal-visit-type-selector"
                            value={modalVisitType}
                            onChange={(e) => {
                              const nextType = e.target.value as 'walk_in' | 'follow_up';
                              setModalVisitType(nextType);
                              if (!isEmergency) {
                                const nextFee =
                                  nextType === 'follow_up' ? followupFeePaise : consultationFeePaise;
                                setTenderedRupees((nextFee / 100).toFixed(2));
                              }
                            }}
                            className="w-full px-3 py-2 rounded-xl border border-slate-200 bg-white text-xs font-medium focus:outline-hidden focus:border-[#009fe3]"
                          >
                            <option value="walk_in">Walk-in Consultation</option>
                            <option value="follow_up">Follow-up Visit</option>
                          </select>
                        </div>
                      ) : (
                        <div>
                          <label className="block text-xs font-bold text-slate-700 mb-1">
                            Appointment Date
                          </label>
                          <input
                            type="date"
                            data-testid="modal-appointment-date-input"
                            value={modalApptDate}
                            onChange={(e) => setModalApptDate(e.target.value)}
                            className="w-full px-3 py-2 rounded-xl border border-slate-200 bg-white text-xs font-medium focus:outline-hidden focus:border-[#009fe3]"
                          />
                        </div>
                      )}
                    </div>

                    {mode === 'walk_in' && (
                      <div
                        data-testid="emergency-booking-card"
                        className={`p-3 rounded-xl border transition-all ${
                          isEmergency
                            ? 'bg-rose-50/90 border-rose-300 ring-2 ring-rose-200/80 shadow-xs'
                            : 'bg-slate-50/80 border-slate-200/80 hover:border-slate-300'
                        }`}
                      >
                        <div className="flex items-center justify-between gap-3">
                          <div className="flex items-center gap-2.5 min-w-0">
                            <div
                              className={`w-8 h-8 rounded-xl flex items-center justify-center shrink-0 transition-colors ${
                                isEmergency
                                  ? 'bg-rose-600 text-white shadow-xs'
                                  : 'bg-slate-200 text-slate-600'
                              }`}
                            >
                              <AlertTriangleIcon className="w-4 h-4" />
                            </div>
                            <div className="min-w-0">
                              <div className="flex items-center gap-2">
                                <span className="text-xs font-extrabold text-slate-800">
                                  Emergency Booking
                                </span>
                                {isEmergency && (
                                  <span
                                    data-testid="emergency-active-badge"
                                    className="text-[9px] font-black tracking-wider uppercase px-2 py-0.5 rounded-full bg-rose-600 text-white shadow-2xs"
                                  >
                                    Active
                                  </span>
                                )}
                              </div>
                              <p className="text-[11px] text-slate-500 font-medium">
                                {isEmergency
                                  ? `Emergency flat fee applied: ${formatPaiseToRupees(emergencyFeePaise)} (replaces routine charge)`
                                  : `Toggle to apply flat emergency charge (${formatPaiseToRupees(emergencyFeePaise)})`}
                              </p>
                            </div>
                          </div>
                          <label className="relative inline-flex items-center cursor-pointer shrink-0">
                            <input
                              type="checkbox"
                              data-testid="emergency-booking-switch"
                              checked={isEmergency}
                              onChange={(e) => {
                                const nextEmergency = e.target.checked;
                                setIsEmergency(nextEmergency);
                                const nextFee = nextEmergency
                                  ? emergencyFeePaise
                                  : modalVisitType === 'follow_up'
                                  ? followupFeePaise
                                  : consultationFeePaise;
                                setTenderedRupees((nextFee / 100).toFixed(2));
                              }}
                              className="sr-only peer"
                            />
                            <div className="w-11 h-6 bg-slate-200 peer-focus:outline-hidden rounded-full peer peer-checked:after:translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-white after:border-slate-300 after:border after:rounded-full after:h-5 after:w-5 after:transition-all peer-checked:bg-rose-600"></div>
                          </label>
                        </div>
                      </div>
                    )}

                    {mode === 'book_appointment' && (
                      <div className="space-y-2 pt-1">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex items-center gap-2">
                            <label className="block text-xs font-bold text-slate-700">
                              Select Appointment Slot
                            </label>
                            <span className="text-[10px] font-semibold text-slate-500 bg-slate-100 px-2 py-0.5 rounded-md border border-slate-200/60">
                              {generatedSlotsData.slotDurationMinutes}m slot interval
                            </span>
                          </div>
                          <span
                            data-testid="selected-slot-badge"
                            className={`text-[11px] font-bold px-2.5 py-0.5 rounded-md border ${
                              effectiveScheduledTime
                                ? 'text-[#009fe3] bg-sky-50 border-sky-200'
                                : 'text-slate-400 bg-slate-50 border-slate-200'
                            }`}
                          >
                            Selected: {effectiveScheduledTime || 'None'}
                          </span>
                        </div>

                        <div className="p-2.5 sm:p-3 bg-slate-50/80 rounded-xl border border-slate-200/80 space-y-3">
                          {generatedSlotsData.isClosed ? (
                            <div
                              data-testid="clinic-closed-banner"
                              className="p-4 rounded-xl bg-amber-50/70 border border-amber-200/80 text-center space-y-1.5"
                            >
                              <div className="inline-flex p-2 rounded-full bg-amber-100 text-amber-700 mb-0.5">
                                <CalendarIcon className="w-4 h-4" />
                              </div>
                              <h4 className="text-sm font-bold text-slate-800">
                                Clinic Closed on this Day
                              </h4>
                              <p className="text-xs text-amber-800 font-medium">
                                {generatedSlotsData.closedReason ||
                                  'The clinic is closed on this day.'}
                              </p>
                              <p className="text-[11px] text-slate-500">
                                Appointments cannot be scheduled on closed days. Please select an
                                alternate date.
                              </p>
                            </div>
                          ) : generatedSlotsData.shifts.length === 0 ? (
                            <div className="p-4 rounded-xl bg-slate-100 text-slate-500 text-xs text-center">
                              No shifts configured for this day.
                            </div>
                          ) : (
                            <>
                              {generatedSlotsData.shifts.map(
                                (shift: GeneratedShift, sIdx: number) => (
                                  <div key={shift.name || sIdx} className="space-y-1.5">
                                    <div className="flex flex-wrap items-center justify-between gap-1 text-[11px] font-extrabold text-slate-600">
                                      <div className="flex items-center gap-1.5">
                                        <span className="uppercase tracking-wider">
                                          {shift.name}
                                        </span>
                                        <span className="text-slate-400 font-normal">
                                          ({shift.displayHours})
                                        </span>
                                      </div>
                                      <div className="flex items-center gap-2">
                                        <span className="text-[10px] text-slate-400 font-medium lowercase">
                                          {generatedSlotsData.slotDurationMinutes}m slots
                                        </span>
                                        <span className="text-[10px] font-bold text-slate-500 bg-white px-2 py-0.5 rounded-md border border-slate-200">
                                          {shift.availableSlotCount} free
                                        </span>
                                      </div>
                                    </div>

                                    {shift.breaks && shift.breaks.length > 0 && (
                                      <div className="flex flex-wrap gap-1.5">
                                        {shift.breaks.map((b: ShiftBreak, bIdx: number) => (
                                          <span
                                            key={bIdx}
                                            className="inline-flex items-center gap-1 text-[10px] font-medium text-amber-700 bg-amber-50/80 border border-amber-200/60 px-2 py-0.5 rounded-md"
                                          >
                                            <ClockIcon className="w-3 h-3 text-amber-500" />
                                            <span>
                                              Break: {b.name} ({formatTimeDisplay(b.start)} –{' '}
                                              {formatTimeDisplay(b.end)})
                                            </span>
                                          </span>
                                        ))}
                                      </div>
                                    )}

                                    <div className="grid grid-cols-3 min-[420px]:grid-cols-4 sm:grid-cols-6 xl:grid-cols-8 gap-1.5">
                                      {shift.slots.map((slot: GeneratedSlot) => {
                                        const isDisabled =
                                          slot.isBooked || slot.overlapsBreak || slot.isPast;
                                        const isSelected = effectiveScheduledTime === slot.time;
                                        const tooltipTitle = slot.isBooked
                                          ? 'Slot unavailable (Already booked)'
                                          : slot.overlapsBreak
                                          ? 'Unavailable during scheduled clinic break'
                                          : slot.isPast
                                          ? 'Slot has already passed for today'
                                          : `Select ${slot.displayTime}`;

                                        return (
                                          <button
                                            key={slot.time}
                                            type="button"
                                            disabled={isDisabled}
                                            onClick={() => setModalScheduledTime(slot.time)}
                                            title={tooltipTitle}
                                            className={`py-1.5 px-1 rounded-lg text-[11px] font-mono font-bold border transition-all text-center cursor-pointer ${
                                              isSelected
                                                ? 'bg-[#009fe3] text-white border-[#009fe3] shadow-xs ring-2 ring-sky-200'
                                                : slot.isBooked
                                                ? 'bg-rose-50 text-rose-500 border-rose-200 line-through cursor-not-allowed opacity-90'
                                                : slot.overlapsBreak
                                                ? 'bg-amber-50 text-amber-600 border-amber-200 cursor-not-allowed opacity-90'
                                                : slot.isPast
                                                ? 'bg-slate-100 text-slate-400 border-slate-200 cursor-not-allowed opacity-60'
                                                : 'bg-white hover:bg-sky-50 text-slate-700 hover:text-[#009fe3] border-slate-200 hover:border-[#009fe3]'
                                            }`}
                                          >
                                            {slot.time}
                                          </button>
                                        );
                                      })}
                                    </div>
                                  </div>
                                )
                              )}
                              <div className="flex flex-wrap items-center gap-3 pt-1.5 border-t border-slate-200/60 text-[10px] text-slate-500 font-medium">
                                <div className="flex items-center gap-1.5">
                                  <span className="w-2.5 h-2.5 rounded-sm bg-white border border-slate-300" />
                                  <span>Available</span>
                                </div>
                                <div className="flex items-center gap-1.5">
                                  <span className="w-2.5 h-2.5 rounded-sm bg-rose-50 border border-rose-200" />
                                  <span className="text-rose-600 font-semibold">Booked</span>
                                </div>
                                <div className="flex items-center gap-1.5">
                                  <span className="w-2.5 h-2.5 rounded-sm bg-amber-50 border border-amber-200" />
                                  <span className="text-amber-600 font-semibold">
                                    Break / Closed
                                  </span>
                                </div>
                                <div className="flex items-center gap-1.5">
                                  <span className="w-2.5 h-2.5 rounded-sm bg-slate-100 border border-slate-200" />
                                  <span className="text-slate-500">Past</span>
                                </div>
                              </div>
                            </>
                          )}
                        </div>
                      </div>
                    )}
                  </div>

                  {/* Upfront Billing Section */}
                  {mode === 'walk_in' && isBillingEnabled && canCollectBilling && (
                    <div className="bg-white rounded-2xl border border-slate-200/80 p-3.5 space-y-2.5">
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex items-center gap-1.5">
                          <ReceiptIcon className="w-3.5 h-3.5 text-[#009fe3] shrink-0" />
                          <span className="text-xs font-black text-slate-800 uppercase tracking-wider">
                            {isEmergency
                              ? 'Emergency Consultation Fee'
                              : 'Upfront Consultation Fee'}
                          </span>
                        </div>
                        <span
                          className="text-xs font-black text-slate-900 font-mono bg-slate-100 px-2 py-0.5 rounded-lg"
                          data-testid="active-fee-display"
                        >
                          {formatPaiseToRupees(activeFeePaise)}
                        </span>
                      </div>

                      <label className="flex items-center justify-between gap-3 p-2.5 rounded-xl bg-slate-50 border border-slate-200/80 cursor-pointer">
                        <div className="text-xs min-w-0">
                          <span className="font-bold text-slate-800 block">
                            Waive Consultation Fee
                          </span>
                          <span className="text-[10px] text-slate-500 font-medium">
                            Requires mandatory reason (e.g. VIP, Doctor Courtesy)
                          </span>
                        </div>
                        <input
                          type="checkbox"
                          checked={isFeeWaived}
                          onChange={(e) => setIsFeeWaived(e.target.checked)}
                          className="w-4 h-4 text-[#009fe3] rounded border-slate-300 focus:ring-[#009fe3] cursor-pointer shrink-0"
                        />
                      </label>

                      {isFeeWaived ? (
                        <div>
                          <label className="block text-xs font-bold text-slate-700 mb-1">
                            Waiver Reason <span className="text-rose-500">*</span>
                          </label>
                          <input
                            type="text"
                            required
                            placeholder="e.g. Doctor relative, VIP courtesy, post-op review"
                            value={waiverReason}
                            onChange={(e) => setWaiverReason(e.target.value)}
                            className="w-full px-3 py-2 rounded-xl border border-slate-200 text-xs font-medium focus:outline-hidden focus:border-[#009fe3]"
                          />
                        </div>
                      ) : (
                        <div className="space-y-2.5">
                          <div>
                            <label className="block text-xs font-bold text-slate-700 mb-1">
                              Payment Method <span className="text-rose-500">*</span>
                            </label>
                            <div className="grid grid-cols-2 gap-2">
                              <button
                                type="button"
                                onClick={() => setPaymentMethod('cash')}
                                className={`py-2 px-3 rounded-xl border text-xs font-bold transition-all cursor-pointer flex items-center justify-center gap-1.5 ${
                                  paymentMethod === 'cash'
                                    ? 'bg-sky-50 border-[#009fe3] text-[#009fe3] shadow-xs'
                                    : 'bg-white border-slate-200 text-slate-700 hover:bg-slate-50'
                                }`}
                              >
                                <RupeeIcon className="w-3.5 h-3.5 text-emerald-600" />
                                <span>Cash</span>
                              </button>
                              <button
                                type="button"
                                onClick={() => setPaymentMethod('upi')}
                                className={`py-2 px-3 rounded-xl border text-xs font-bold transition-all cursor-pointer flex items-center justify-center gap-1.5 ${
                                  paymentMethod === 'upi'
                                    ? 'bg-sky-50 border-[#009fe3] text-[#009fe3] shadow-xs'
                                    : 'bg-white border-slate-200 text-slate-700 hover:bg-slate-50'
                                }`}
                              >
                                <CreditCardIcon className="w-3.5 h-3.5 text-purple-600" />
                                <span>UPI / QR</span>
                              </button>
                            </div>
                          </div>

                          {paymentMethod === 'cash' ? (
                            <div className="p-2.5 rounded-xl bg-amber-50/60 border border-amber-200/80 space-y-2">
                              <div>
                                <div className="flex items-center justify-between mb-1">
                                  <label className="block text-xs font-bold text-slate-700">
                                    Tendered Cash (₹)
                                  </label>
                                  <span className="text-[11px] font-semibold text-slate-500">
                                    Payable: {formatPaiseToRupees(activeFeePaise)}
                                  </span>
                                </div>
                                <input
                                  type="number"
                                  step="any"
                                  min="0"
                                  value={tenderedRupees}
                                  onChange={(e) => setTenderedRupees(e.target.value)}
                                  placeholder="Amount handed by patient"
                                  className={`w-full px-3 py-2 rounded-xl border bg-white text-xs font-bold font-mono focus:outline-hidden ${
                                    isCashInsufficient
                                      ? 'border-rose-400 focus:border-rose-500'
                                      : 'border-slate-200 focus:border-[#009fe3]'
                                  }`}
                                />
                              </div>
                              {isCashInsufficient ? (
                                <div className="p-2 rounded-lg bg-rose-50 border border-rose-200 text-xs font-bold text-rose-600 flex items-center justify-between gap-2">
                                  <span>
                                    Cash received must be at least{' '}
                                    {formatPaiseToRupees(activeFeePaise)}.
                                  </span>
                                  <span className="font-mono text-[11px] shrink-0">
                                    Remaining:{' '}
                                    {formatPaiseToRupees(activeFeePaise - activeTenderedPaise)}
                                  </span>
                                </div>
                              ) : (
                                <div className="flex items-center justify-between text-xs font-bold">
                                  <span className="text-slate-600">Change to return:</span>
                                  <span
                                    className={`font-mono text-sm ${
                                      activeChangePaise > 0
                                        ? 'text-emerald-700'
                                        : 'text-slate-800'
                                    }`}
                                  >
                                    {formatPaiseToRupees(activeChangePaise)}
                                  </span>
                                </div>
                              )}
                            </div>
                          ) : (
                            <div className="p-2.5 rounded-xl bg-sky-50/60 border border-sky-200/80 space-y-2">
                              <div>
                                <label className="block text-xs font-bold text-slate-700 mb-1">
                                  UPI Reference / UTR (Optional)
                                </label>
                                <input
                                  type="text"
                                  placeholder="12-digit UTR or transaction ID"
                                  value={upiRef}
                                  onChange={(e) => setUpiRef(e.target.value)}
                                  className="w-full px-3 py-2 rounded-xl border border-slate-200 bg-white text-xs font-medium focus:outline-hidden focus:border-[#009fe3]"
                                />
                              </div>
                              <label className="flex items-start gap-2 text-xs font-semibold text-slate-800 cursor-pointer pt-0.5">
                                <input
                                  type="checkbox"
                                  required
                                  checked={upiVerified}
                                  onChange={(e) => setUpiVerified(e.target.checked)}
                                  className="mt-0.5 w-4 h-4 text-[#009fe3] rounded border-slate-300 focus:ring-[#009fe3] shrink-0"
                                />
                                <span>
                                  I have manually verified payment credit on clinic soundbox / UPI
                                  merchant app <span className="text-rose-500">*</span>
                                </span>
                              </label>
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              </div>
            )}
          </div>

          {/* Accessible Sticky Footer */}
          <div className="shrink-0 px-4 sm:px-6 py-3 border-t border-slate-100 bg-white flex items-center justify-between gap-2">
            <div className="hidden sm:flex items-center gap-2 text-[11px] text-slate-500 font-medium min-w-0">
              {mode !== 'new_patient' &&
                (selectedPatient ? (
                  <span className="truncate">
                    Patient: <strong className="text-slate-800">{selectedPatient.full_name}</strong>{' '}
                    ({selectedPatient.patient_code})
                  </span>
                ) : (
                  <span>Select a patient to continue</span>
                ))}
            </div>
            <div className="flex items-center justify-end gap-2 ml-auto">
              <button
                type="button"
                onClick={onClose}
                className="min-h-[38px] px-4 py-2 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-bold cursor-pointer transition-colors"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={
                  modalSubmitting || isWriteLocked || (mode === 'walk_in' && isCashInsufficient)
                }
                className="min-h-[38px] inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-[#009fe3] hover:bg-[#008bc7] disabled:bg-slate-200 disabled:text-slate-400 text-white text-xs font-bold transition-all cursor-pointer shadow-xs"
              >
                {modalSubmitting ? (
                  <>
                    <RefreshCwIcon className="w-3.5 h-3.5 animate-spin" />
                    <span>
                      {mode === 'new_patient'
                        ? 'Registering Patient...'
                        : mode === 'walk_in'
                        ? 'Issuing Token...'
                        : 'Booking Appointment...'}
                    </span>
                  </>
                ) : (
                  <span>
                    {mode === 'new_patient'
                      ? 'Register Patient'
                      : mode === 'walk_in'
                      ? `Issue Token (${nextNewToken})`
                      : 'Book Appointment'}
                  </span>
                )}
              </button>
            </div>
          </div>
        </form>
      </div>
    </div>
  );
}
