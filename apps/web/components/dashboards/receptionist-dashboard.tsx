'use client';

import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { createPortal } from 'react-dom';
import { useSearchParams, useRouter } from 'next/navigation';
import { getSupabaseClient } from '@healthiva/supabase';
import { useBranch } from '../../context/branch-context';
import { usePortalHeaderSlots } from '../portal-layout';
import { DynamicFormRenderer } from '../forms/dynamic-form-renderer';
import { HistoricalFieldsDisplay } from '../forms/historical-fields-display';
import { ResolvedFieldSchema } from '@/lib/services/form-service';
import { useModalScrollLock } from '@/lib/hooks/use-modal-scroll-lock';
import { formatWaitDuration } from '@/lib/utils/timezone';
import { ReceptionQuickActionModal } from '@/components/patients/reception-quick-action-modal';
import { CallPatientModal } from '@/components/patients/call-patient-modal';
import {
  formatCallOutcomeLabel,
  formatClinicDateTime,
  formatRecordStatusLabel,
  getCallOutcomeBadgeClass,
} from '@/lib/utils/reception-format';
import { invalidatePatientDirectoryCache } from '@/lib/cache/patient-directory-cache';
import {
  CalendarIcon,
  UserCheckIcon,
  ClockIcon,
  UserPlusIcon,
  SearchIcon,
  RefreshCwIcon,
  BuildingIcon,
  CheckCircleIcon,
  StethoscopeIcon,
  AlertTriangleIcon,
  XIcon,
  LockIcon,
  ReceiptIcon,
  PencilIcon,
  CreditCardIcon,
  PrinterIcon,
  PhoneIcon,
  EyeIcon,
  FileTextIcon,
  RupeeIcon,
} from '../icons';
import { ReceiptModal } from '../billing/receipt-modal';
import { AddChargesModal } from '../billing/add-charges-modal';
import {
  formatPaiseToRupees,
  formatPaymentStatusLabel,
  calculateCashChange,
  type ReceiptFormat,
} from '@/lib/utils/billing-format';
import { getClientAccessToken } from '@/lib/api-client';
import {
  convertLocalToUtc,
  convertUtcToLocal,
  isSlotOverlappingAppointment,
  getClinicNow,
  DEFAULT_CLINIC_TIMEZONE,
} from '@/lib/utils/timezone';
import {
  DEFAULT_CLINIC_SCHEDULE,
  formatTimeDisplay,
  generateClinicTimeSlots,
} from '@/lib/utils/scheduling';
import {
  EffectiveClinicSchedule,
  GeneratedShift,
  GeneratedSlot,
  ShiftBreak,
  SUPPORTED_APPOINTMENT_DURATIONS,
} from '@/lib/types/scheduling';
import { ChargeCategoryConfig } from '@/lib/types/charge-category';

interface ReceptionistDashboardProps {
  user?: any;
}

interface PatientSummary {
  id: string;
  patient_code: string;
  full_name: string;
  mobile: string | null;
  gender: string | null;
  date_of_birth: string | null;
}

interface DashboardAppointment {
  id: string;
  clinic_id: string;
  patient_id: string;
  doctor_id: string | null;
  doctor_name?: string | null;
  scheduled_at: string;
  duration_minutes?: number | null;
  status: 'scheduled' | 'checked_in' | 'completed' | 'cancelled' | 'no_show';
  pending_review?: boolean;
  no_show_at?: string | null;
  no_show_reason?: string | null;
  no_show_source?: string | null;
  token_number?: string | null;
  encounter_id?: string | null;
  patient?: PatientSummary | null;
  custom_fields?: Record<string, any> | null;
  form_version_id?: string | null;
}

interface DashboardQueueItem {
  id: string;
  clinic_id: string;
  patient_id: string;
  doctor_id: string | null;
  doctor_name?: string | null;
  appointment_id: string | null;
  service_date: string;
  token_seq: number;
  token_number: string;
  visit_type: 'walk_in' | 'appointment' | 'follow_up';
  queue_status: 'waiting' | 'called' | 'in_consultation' | 'completed' | 'cancelled';
  checked_in_at: string;
  called_at: string | null;
  completed_at: string | null;
  waiting_minutes?: number;
  invoice_id?: string | null;
  invoice_number?: string | null;
  invoice_payment_status?: string | null;
  invoice_balance_paise?: number | null;
  patient?: PatientSummary | null;
  custom_fields?: Record<string, any> | null;
  form_version_id?: string | null;
}

interface DoctorOption {
  id: string;
  full_name: string;
}

interface DashboardSummary {
  clinicId: string;
  serviceDate: string;
  timezone?: string;
  isWriteLocked: boolean;
  todayAppointmentsCount: number;
  waitingCount: number;
  inConsultationCount: number;
  completedCount: number;
  tokens: {
    nowServing: string | null;
    nextWaiting: string | null;
    nextNewToken: string;
  };
  fees?: {
    consultationFeePaise: number;
    followupFeePaise: number;
    emergencyFeePaise: number;
    billingChargeCategories?: ChargeCategoryConfig[];
  };
  schedule?: EffectiveClinicSchedule;
}

type ModalMode =
  | 'new_patient'
  | 'walk_in'
  | 'book_appointment'
  | 'reschedule'
  | 'cancel_confirm'
  | null;

export function ReceptionistDashboard({ user }: ReceptionistDashboardProps) {
  const router = useRouter();
  const {
    activeBranch,
    userProfile,
    currentUser,
    entitlements,
    hasPermission,
    isOwner,
    isModuleEnabled,
  } = useBranch();

  const receptionistName =
    userProfile?.fullName ||
    user?.user_metadata?.full_name ||
    currentUser?.user_metadata?.full_name ||
    user?.email?.split('@')[0] ||
    'Front Desk';

  // RBAC permissions & Subscription Write-Lock evaluation
  const canRegisterPatient = Boolean(isOwner || hasPermission('patient.register'));
  const canManageQueue = Boolean(isOwner || hasPermission('queue.manage'));
  const canBookAppointment = Boolean(canRegisterPatient || canManageQueue);
  const canCollectBilling = Boolean(isOwner || hasPermission('billing.collect'));
  const isBillingEnabled = Boolean(isModuleEnabled ? isModuleEnabled('billing') : true);

  const [summary, setSummary] = useState<DashboardSummary | null>(null);
  const clinicTimezone = summary?.timezone || DEFAULT_CLINIC_TIMEZONE;
  const [appointments, setAppointments] = useState<DashboardAppointment[]>([]);
  const [queue, setQueue] = useState<DashboardQueueItem[]>([]);
  const [doctors, setDoctors] = useState<DoctorOption[]>([]);
  const [loading, setLoading] = useState<boolean>(true);
  const [refreshing, setRefreshing] = useState<boolean>(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [toastMsg, setToastMsg] = useState<{ type: 'success' | 'error'; text: string } | null>(
    null
  );

  const { leftSlotEl, rightBeforeBranchSlotEl } = usePortalHeaderSlots();

  // Independent Doctor Filters for In-Memory Filtering (Issue 13 & Req 8)
  const [appointmentDoctorId, setAppointmentDoctorId] = useState<string>('all');
  const [queueDoctorId, setQueueDoctorId] = useState<string>('all');

  // Interactive Service Date (Issue 12 & Req 7)
  const [selectedDate, setSelectedDate] = useState<string>(() => {
    return new Date().toISOString().split('T')[0];
  });

  // Table In-Line Search States (Issue 15)
  const [appointmentSearchQuery, setAppointmentSearchQuery] = useState<string>('');
  const [queueSearchQuery, setQueueSearchQuery] = useState<string>('');

  // Record Details Slide-over / Modal (Issue 17 & Req 3)
  const [selectedRecordDetails, setSelectedRecordDetails] = useState<{
    type: 'appointment' | 'queue';
    data: any;
  } | null>(null);

  // Call Assistance Modal State (Issue 18 & Req 12: Moved to Appointments Table)
  const [callingAppointment, setCallingAppointment] = useState<DashboardAppointment | null>(null);
  const [openApptMenuId, setOpenApptMenuId] = useState<string | null>(null);

  useEffect(() => {
    if (!openApptMenuId) return;
    const handleOutside = () => setOpenApptMenuId(null);
    const handleEsc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpenApptMenuId(null);
    };
    window.addEventListener('click', handleOutside);
    window.addEventListener('keydown', handleEsc);
    return () => {
      window.removeEventListener('click', handleOutside);
      window.removeEventListener('keydown', handleEsc);
    };
  }, [openApptMenuId]);

  // Modal patient search spinner & cancellation (Req 4)
  const [modalSearching, setModalSearching] = useState<boolean>(false);
  const modalSearchAbortRef = useRef<AbortController | null>(null);

  // Patient Quick Search State
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [searchResults, setSearchResults] = useState<PatientSummary[]>([]);
  const [searching, setSearching] = useState<boolean>(false);
  const [searchOpen, setSearchOpen] = useState<boolean>(false);
  const searchContainerRef = useRef<HTMLDivElement>(null);

  // Action busy state
  const [busyActionId, setBusyActionId] = useState<string | null>(null);

  // Quick Action Modal & Lazy Custom-Field Schema State
  const [activeModal, setActiveModal] = useState<ModalMode>(null);
  const [schemaLoading, setSchemaLoading] = useState<boolean>(false);
  const [activeCustomSchema, setActiveCustomSchema] = useState<ResolvedFieldSchema[]>([]);
  const [customFieldValues, setCustomFieldValues] = useState<Record<string, any>>({});
  const [customFieldErrors, setCustomFieldErrors] = useState<Record<string, string>>({});
  const [modalError, setModalError] = useState<string | null>(null);
  const [modalSubmitting, setModalSubmitting] = useState<boolean>(false);
  const schemaCacheRef = useRef<Record<string, ResolvedFieldSchema[]>>({});
  const lastKnownTokenRef = useRef<string | null>(null);

  // New Patient Form State
  const [newPatientForm, setNewPatientForm] = useState({
    full_name: '',
    mobile: '',
    gender: 'male',
    date_of_birth: '',
    address: '',
  });

  // Walk-in Check-in / Book Appointment Form State
  const [selectedPatient, setSelectedPatient] = useState<PatientSummary | null>(null);
  const [modalPatientQuery, setModalPatientQuery] = useState<string>('');
  const [modalSearchMode, setModalSearchMode] = useState<'general' | 'patient_number'>('general');
  const [modalSearchValidationError, setModalSearchValidationError] = useState<string | null>(null);
  const [modalPatientResults, setModalPatientResults] = useState<PatientSummary[]>([]);
  const [modalDoctorId, setModalDoctorId] = useState<string>('');
  const [modalVisitType, setModalVisitType] = useState<'walk_in' | 'follow_up'>('walk_in');
  const [isEmergency, setIsEmergency] = useState<boolean>(false);
  const [modalScheduledTime, setModalScheduledTime] = useState<string>('');
  const [modalApptDate, setModalApptDate] = useState<string>('');
  const [selectedApptForCheckIn, setSelectedApptForCheckIn] = useState<DashboardAppointment | null>(null);

  // Clinic configured default appointment duration from effective schedule
  const defaultApptDuration = summary?.schedule?.appointment_duration_minutes || 15;

  // Dynamic Shift & Slot Generator for the active branch and selected date
  const generatedSlotsData = useMemo(() => {
    const baseSchedule = summary?.schedule || DEFAULT_CLINIC_SCHEDULE;
    const targetDate = modalApptDate || selectedDate || summary?.serviceDate || getClinicNow(clinicTimezone).date;

    return generateClinicTimeSlots({
      schedule: baseSchedule,
      dateStr: targetDate,
      timezone: clinicTimezone,
      appointments,
      doctorId: modalDoctorId || undefined,
    });
  }, [
    summary?.schedule,
    modalApptDate,
    selectedDate,
    summary?.serviceDate,
    clinicTimezone,
    appointments,
    modalDoctorId,
  ]);

  // Automatically clear slot selection if it is no longer valid or available
  useEffect(() => {
    if (!modalScheduledTime) return;
    if (generatedSlotsData.isClosed) {
      setModalScheduledTime('');
      return;
    }
    const matchingSlot = generatedSlotsData.shifts
      .flatMap((s: GeneratedShift) => s.slots)
      .find((s: GeneratedSlot) => s.time === modalScheduledTime);

    if (!matchingSlot || matchingSlot.isBooked || matchingSlot.overlapsBreak || matchingSlot.isPast) {
      setModalScheduledTime('');
    }
  }, [generatedSlotsData, modalScheduledTime]);

  // Upfront Billing Form State
  const [isFeeWaived, setIsFeeWaived] = useState<boolean>(false);
  const [waiverReason, setWaiverReason] = useState<string>('');
  const [paymentMethod, setPaymentMethod] = useState<'cash' | 'upi'>('cash');
  const [tenderedRupees, setTenderedRupees] = useState<string>('300.00');
  const [upiRef, setUpiRef] = useState<string>('');
  const [upiVerified, setUpiVerified] = useState<boolean>(false);
  const checkinIdempotencyKeyRef = useRef<string>('');

  // Derived Upfront Billing Calculations
  const emergencyFeePaise = summary?.fees?.emergencyFeePaise ?? 50000;
  const followupFeePaise = summary?.fees?.followupFeePaise ?? 15000;
  const consultationFeePaise = summary?.fees?.consultationFeePaise ?? 30000;

  const activeFeePaise = isEmergency
    ? emergencyFeePaise
    : modalVisitType === 'follow_up'
    ? followupFeePaise
    : consultationFeePaise;
  const parsedTendered = parseFloat(tenderedRupees);
  const activeTenderedPaise =
    isNaN(parsedTendered) || parsedTendered < 0 ? 0 : Math.round(parsedTendered * 100);
  const isCashInsufficient =
    activeModal === 'walk_in' && !isFeeWaived && paymentMethod === 'cash' && activeTenderedPaise < activeFeePaise;
  const activeChangePaise =
    activeTenderedPaise >= activeFeePaise ? calculateCashChange(activeTenderedPaise, activeFeePaise) : 0;

  // Check-in Success & Print Dialog State
  const [checkinSuccessData, setCheckinSuccessData] = useState<{
    tokenNumber: string;
    tokenSeq: number;
    patientName: string;
    patientCode: string;
    invoiceId: string;
    invoiceNumber: string;
    feePaise: number;
    isWaived: boolean;
    changePaise: number;
  } | null>(null);

  // Receipt Modal State
  const [receiptInvoiceId, setReceiptInvoiceId] = useState<string | null>(null);
  const [receiptInitialFormat, setReceiptInitialFormat] = useState<ReceiptFormat>('thermal_80mm');

  // Add Charges / Settle Modal State
  const [chargesInvoice, setChargesInvoice] = useState<{
    invoiceId: string;
    patientName: string;
    tokenNumber?: string | null;
  } | null>(null);

  const [accessToken, setAccessToken] = useState<string | null>(null);

  // Centralized Reference-Counted Modal Scroll Lock (Supports Nested Dialogs & Layout Shift Prevention)
  const isDashboardModalOpen = Boolean(
    activeModal ||
    chargesInvoice ||
    receiptInvoiceId ||
    selectedRecordDetails ||
    callingAppointment ||
    checkinSuccessData
  );
  useModalScrollLock(isDashboardModalOpen);

  // Reschedule & Cancellation states
  const [selectedApptForAction, setSelectedApptForAction] = useState<DashboardAppointment | null>(null);
  const [rescheduleDate, setRescheduleDate] = useState<string>('');
  const [rescheduleTime, setRescheduleTime] = useState<string>('');
  const [rescheduleDoctorId, setRescheduleDoctorId] = useState<string>('');
  const [actionReason, setActionReason] = useState<string>('');

  const rescheduleSlotsData = useMemo(() => {
    const baseSchedule = summary?.schedule || DEFAULT_CLINIC_SCHEDULE;
    const targetDate = rescheduleDate || summary?.serviceDate || getClinicNow(clinicTimezone).date;
    const otherAppointments = selectedApptForAction
      ? appointments.filter((a) => a.id !== selectedApptForAction.id)
      : appointments;

    return generateClinicTimeSlots({
      schedule: baseSchedule,
      dateStr: targetDate,
      timezone: clinicTimezone,
      appointments: otherAppointments,
      doctorId: rescheduleDoctorId || undefined,
    });
  }, [
    summary?.schedule,
    rescheduleDate,
    summary?.serviceDate,
    clinicTimezone,
    appointments,
    selectedApptForAction,
    rescheduleDoctorId,
  ]);

  useEffect(() => {
    if (activeModal !== 'reschedule' || !rescheduleTime) return;
    if (rescheduleSlotsData.isClosed) {
      setRescheduleTime('');
      return;
    }
    const matchingSlot = rescheduleSlotsData.shifts
      .flatMap((s: GeneratedShift) => s.slots)
      .find((s: GeneratedSlot) => s.time === rescheduleTime);
    if (!matchingSlot || matchingSlot.isBooked || matchingSlot.overlapsBreak || matchingSlot.isPast) {
      setRescheduleTime('');
    }
  }, [activeModal, rescheduleSlotsData, rescheduleTime]);

  const isWriteLocked = Boolean(entitlements?.isWriteLocked || summary?.isWriteLocked);

  const showToast = useCallback((type: 'success' | 'error', text: string) => {
    setToastMsg({ type, text });
    setTimeout(() => {
      setToastMsg((prev) => (prev?.text === text ? null : prev));
    }, 4000);
  }, []);

  const getAccessToken = useCallback(async (): Promise<string | null> => {
    const token = await getClientAccessToken();
    if (token) {
      lastKnownTokenRef.current = token;
    }
    return token || lastKnownTokenRef.current;
  }, []);

  const dashboardCacheRef = useRef<Map<string, { data: any; ts: number }>>(new Map());
  const dashboardAbortRef = useRef<AbortController | null>(null);
  const headerSearchAbortRef = useRef<AbortController | null>(null);
  const searchCacheRef = useRef<Map<string, { results: PatientSummary[]; ts: number }>>(new Map());

  // Load operational dashboard data for active branch (with 20s TTL cache & stale request cancellation)
  const fetchDashboard = useCallback(
    async (isSilent = false) => {
      if (!activeBranch?.id) {
        setLoading(false);
        return;
      }

      const cacheKey = `${activeBranch.id}:${selectedDate}`;
      if (!isSilent) {
        const cached = dashboardCacheRef.current.get(cacheKey);
        if (cached && Date.now() - cached.ts < 20_000) {
          setSummary(cached.data.summary);
          setAppointments(cached.data.appointments || []);
          setQueue(cached.data.queue || []);
          setDoctors(cached.data.doctors || []);
          setLoading(false);
          setRefreshing(false);
          return;
        }
        setLoading(true);
      } else {
        dashboardCacheRef.current.delete(cacheKey);
        setRefreshing(true);
      }
      setErrorMsg(null);

      dashboardAbortRef.current?.abort();
      const abortCtrl = new AbortController();
      dashboardAbortRef.current = abortCtrl;

      try {
        const token = await getAccessToken();
        if (!token || abortCtrl.signal.aborted) {
          setLoading(false);
          setRefreshing(false);
          if (!token) {
            setErrorMsg('Authentication session unavailable. Please refresh the page or log in again.');
          }
          return;
        }

        const params = new URLSearchParams({
          clinic_id: activeBranch.id,
          service_date: selectedDate,
        });

        const res = await fetch(`/api/reception/dashboard?${params.toString()}`, {
          headers: { Authorization: `Bearer ${token}` },
          signal: abortCtrl.signal,
        });
        const payload = await res.json();

        if (abortCtrl.signal.aborted) return;

        if (!res.ok || !payload.success) {
          setErrorMsg(payload.error || 'Unable to load reception dashboard.');
        } else if (payload.data) {
          dashboardCacheRef.current.set(cacheKey, { data: payload.data, ts: Date.now() });
          setSummary(payload.data.summary);
          setAppointments(payload.data.appointments || []);
          setQueue(payload.data.queue || []);
          setDoctors(payload.data.doctors || []);
        }
      } catch (err: any) {
        if (err?.name !== 'AbortError') {
          setErrorMsg(err?.message || 'Network error loading reception dashboard.');
        }
      } finally {
        if (!abortCtrl.signal.aborted) {
          setLoading(false);
          setRefreshing(false);
        }
      }
    },
    [activeBranch?.id, getAccessToken, selectedDate]
  );

  useEffect(() => {
    fetchDashboard(false);
  }, [fetchDashboard]);

  // Client-Side Instant Doctor & In-Line Search Filtering (Issues 13, 14, 15 & Req 8)
  const filteredAppointments = React.useMemo(() => {
    return appointments.filter((appt) => {
      // Issue 14: Filter out checked-in or completed appointments so they only live in Live Queue
      if (appt.status === 'checked_in' || appt.status === 'completed' || appt.token_number) {
        return false;
      }
      // Req 8: Independent appointment doctor filter
      if (appointmentDoctorId !== 'all' && appt.doctor_id !== appointmentDoctorId) {
        return false;
      }
      // Issue 15: In-table search filter
      if (appointmentSearchQuery.trim()) {
        const q = appointmentSearchQuery.trim().toLowerCase();
        const nameMatch = (appt.patient?.full_name || '').toLowerCase().includes(q);
        const codeMatch = (appt.patient?.patient_code || '').toLowerCase().includes(q);
        const mobileMatch = (appt.patient?.mobile || '').includes(q);
        if (!nameMatch && !codeMatch && !mobileMatch) return false;
      }
      return true;
    });
  }, [appointments, appointmentDoctorId, appointmentSearchQuery]);

  const filteredQueue = React.useMemo(() => {
    return queue.filter((item) => {
      // Req 8: Independent live queue doctor filter
      if (queueDoctorId !== 'all' && item.doctor_id !== queueDoctorId) {
        return false;
      }
      // Issue 15: In-table search filter
      if (queueSearchQuery.trim()) {
        const q = queueSearchQuery.trim().toLowerCase();
        const tokenMatch = (item.token_number || '').toLowerCase().includes(q);
        const nameMatch = (item.patient?.full_name || '').toLowerCase().includes(q);
        const codeMatch = (item.patient?.patient_code || '').toLowerCase().includes(q);
        const mobileMatch = (item.patient?.mobile || '').includes(q);
        if (!tokenMatch && !nameMatch && !codeMatch && !mobileMatch) return false;
      }
      return true;
    });
  }, [queue, queueDoctorId, queueSearchQuery]);

  // Debounced Patient Search (Mobile / Patient Code / Name) with AbortController & short TTL cache
  useEffect(() => {
    const clean = searchQuery.trim();
    if (!clean || !activeBranch?.id) {
      headerSearchAbortRef.current?.abort();
      setSearchResults([]);
      setSearching(false);
      return;
    }

    const cacheKey = `${activeBranch.id}:general:${clean.toLowerCase()}`;
    const cached = searchCacheRef.current.get(cacheKey);
    if (cached && Date.now() - cached.ts < 20_000) {
      setSearchResults(cached.results);
      setSearchOpen(true);
      setSearching(false);
      return;
    }

    headerSearchAbortRef.current?.abort();
    const abortCtrl = new AbortController();
    headerSearchAbortRef.current = abortCtrl;

    const timer = setTimeout(async () => {
      setSearching(true);
      try {
        const token = await getAccessToken();
        if (!token || abortCtrl.signal.aborted) return;
        const params = new URLSearchParams({
          clinic_id: activeBranch.id,
          mode: 'search',
          q: clean,
          limit: '10',
        });
        const res = await fetch(`/api/reception/dashboard?${params.toString()}`, {
          headers: { Authorization: `Bearer ${token}` },
          signal: abortCtrl.signal,
        });
        const payload = await res.json();
        if (res.ok && payload.success && !abortCtrl.signal.aborted) {
          const rows = payload.data || [];
          searchCacheRef.current.set(cacheKey, { results: rows, ts: Date.now() });
          setSearchResults(rows);
          setSearchOpen(true);
        }
      } catch (err: any) {
        if (err?.name !== 'AbortError') {
          // Ignore transient search errors
        }
      } finally {
        if (!abortCtrl.signal.aborted) {
          setSearching(false);
        }
      }
    }, 250);

    return () => {
      clearTimeout(timer);
      abortCtrl.abort();
    };
  }, [searchQuery, activeBranch?.id, getAccessToken]);

  // Modal patient lookup with instant 0ms in-memory cache + exact Patient Number mode + debounced server fetch
  useEffect(() => {
    const clean = modalPatientQuery.trim();
    if (!clean || !activeBranch?.id || !activeModal || activeModal === 'new_patient' || activeModal === 'reschedule') {
      modalSearchAbortRef.current?.abort();
      setModalPatientResults([]);
      setModalSearchValidationError(null);
      setModalSearching(false);
      return;
    }

    if (modalSearchMode === 'patient_number') {
      if (!/^\d{1,10}$/.test(clean)) {
        modalSearchAbortRef.current?.abort();
        setModalPatientResults([]);
        setModalSearching(false);
        setModalSearchValidationError('Enter digits only (e.g. 23 for PT-000023).');
        return;
      }
      setModalSearchValidationError(null);
    } else {
      setModalSearchValidationError(null);
    }

    const cleanLower = clean.toLowerCase();
    const canonicalCode = modalSearchMode === 'patient_number' ? `PT-${clean.padStart(6, '0')}` : null;

    // 1. Instant 0ms In-Memory Cache Lookup from active appointments & queue
    const localMatches: PatientSummary[] = [];
    const seenPatientIds = new Set<string>();

    const matchesPatient = (pt: PatientSummary) => {
      if (modalSearchMode === 'patient_number') {
        return (pt.patient_code || '').toUpperCase() === canonicalCode;
      }
      const name = (pt.full_name || '').toLowerCase();
      const code = (pt.patient_code || '').toLowerCase();
      const mobile = pt.mobile || '';
      return name.includes(cleanLower) || code.includes(cleanLower) || mobile.includes(clean);
    };

    for (const appt of appointments) {
      if (appt.patient && !seenPatientIds.has(appt.patient.id) && matchesPatient(appt.patient)) {
        seenPatientIds.add(appt.patient.id);
        localMatches.push(appt.patient);
      }
    }

    for (const q of queue) {
      if (q.patient && !seenPatientIds.has(q.patient.id) && matchesPatient(q.patient)) {
        seenPatientIds.add(q.patient.id);
        localMatches.push(q.patient);
      }
    }

    const cacheKey = `${activeBranch.id}:${modalSearchMode}:${canonicalCode || cleanLower}`;
    const cached = searchCacheRef.current.get(cacheKey);
    if (cached && Date.now() - cached.ts < 20_000) {
      setModalPatientResults(cached.results);
      setModalSearching(false);
      return;
    }

    if (localMatches.length > 0) {
      setModalPatientResults(localMatches);
    } else {
      setModalPatientResults([]);
    }

    // 2. Background Debounced Server Lookup with Loading Spinner & AbortController
    setModalSearching(true);
    modalSearchAbortRef.current?.abort();
    const abortCtrl = new AbortController();
    modalSearchAbortRef.current = abortCtrl;

    const timer = setTimeout(async () => {
      try {
        const token = await getAccessToken();
        if (!token || abortCtrl.signal.aborted) {
          setModalSearching(false);
          return;
        }
        const params = new URLSearchParams({
          clinic_id: activeBranch.id,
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
          const serverList: PatientSummary[] = payload.data || [];
          const merged = [...localMatches];
          for (const s of serverList) {
            if (!seenPatientIds.has(s.id)) {
              seenPatientIds.add(s.id);
              merged.push(s);
            }
          }
          searchCacheRef.current.set(cacheKey, { results: merged, ts: Date.now() });
          setModalPatientResults(merged);
        }
      } catch (err: any) {
        if (err?.name !== 'AbortError') {
          // Keep local matches
        }
      } finally {
        if (!abortCtrl.signal.aborted) {
          setModalSearching(false);
        }
      }
    }, 180);

    return () => {
      clearTimeout(timer);
      abortCtrl.abort();
    };
  }, [modalPatientQuery, modalSearchMode, activeBranch?.id, activeModal, appointments, queue, getAccessToken]);

  // Close search dropdown on outside click
  useEffect(() => {
    function handleOutside(e: MouseEvent) {
      if (
        searchContainerRef.current &&
        !searchContainerRef.current.contains(e.target as Node)
      ) {
        setSearchOpen(false);
      }
    }
    document.addEventListener('mousedown', handleOutside);
    return () => document.removeEventListener('mousedown', handleOutside);
  }, []);

  // On-demand lazy resolution of active custom-field schema (Requirement 6)
  const loadCustomSchemaOnDemand = useCallback(
    async (entityType: 'patient' | 'appointment' | 'encounter') => {
      if (!activeBranch?.id) return;
      const cacheKey = `${activeBranch.id}:${entityType}`;
      if (schemaCacheRef.current[cacheKey]) {
        setActiveCustomSchema(schemaCacheRef.current[cacheKey]);
        return;
      }

      setSchemaLoading(true);
      setActiveCustomSchema([]);
      try {
        const token = await getAccessToken();
        if (!token) return;
        const params = new URLSearchParams({
          clinic_id: activeBranch.id,
          mode: 'form_schema',
          entity_type: entityType,
        });
        const res = await fetch(`/api/reception/dashboard?${params.toString()}`, {
          headers: { Authorization: `Bearer ${token}` },
        });
        const payload = await res.json();
        if (res.ok && payload.success && payload.data) {
          const schema = Array.isArray(payload.data.schema) ? payload.data.schema : [];
          schemaCacheRef.current[cacheKey] = schema;
          setActiveCustomSchema(schema);
        }
      } catch {
        setActiveCustomSchema([]);
      } finally {
        setSchemaLoading(false);
      }
    },
    [activeBranch?.id, getAccessToken]
  );

  const openModal = useCallback(
    (mode: ModalMode, prefillPatient?: PatientSummary | null) => {
      if (!mode || isWriteLocked) return;
      setModalError(null);
      setCustomFieldValues({});
      setCustomFieldErrors({});
      setSelectedPatient(prefillPatient || null);
      setSelectedApptForCheckIn(null);
      setModalPatientQuery('');
      setModalSearchMode('general');
      setModalSearchValidationError(null);
      setModalPatientResults([]);
      setModalDoctorId(doctors[0]?.id || '');
      setModalVisitType('walk_in');
      setIsEmergency(false);
      setModalScheduledTime('');
      setModalApptDate(selectedDate || summary?.serviceDate || getClinicNow(clinicTimezone).date);
      setIsFeeWaived(false);
      setWaiverReason('');
      setPaymentMethod('cash');
      setUpiRef('');
      setUpiVerified(false);
      checkinIdempotencyKeyRef.current = crypto.randomUUID();
      const defaultFee = summary?.fees?.consultationFeePaise || 30000;
      setTenderedRupees((defaultFee / 100).toFixed(2));
      setActiveModal(mode);
      setSearchOpen(false);

      const entityType =
        mode === 'new_patient'
          ? 'patient'
          : mode === 'walk_in'
          ? 'encounter'
          : 'appointment';

      loadCustomSchemaOnDemand(entityType);
    },
    [doctors, isWriteLocked, loadCustomSchemaOnDemand, summary?.fees?.consultationFeePaise]
  );

  // 1-Click Appointment Check-in
  const handleCheckInAppointment = async (appt: DashboardAppointment) => {
    if (!activeBranch?.id || !canManageQueue || isWriteLocked) return;
    setBusyActionId(`checkin:${appt.id}`);
    try {
      const token = await getAccessToken();
      if (!token) {
        showToast('error', 'Authentication session unavailable. Please sign in again.');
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
          clinic_id: activeBranch.id,
          patient_id: appt.patient_id,
          doctor_id: appt.doctor_id,
          appointment_id: appt.id,
          visit_type: 'appointment',
        }),
      });
      const payload = await res.json();

      if (!res.ok || !payload.success) {
        showToast('error', payload.error || 'Check-in failed.');
      } else {
        showToast(
          'success',
          `Checked in ${appt.patient?.full_name || 'Patient'} — Token ${payload.data?.token_number}`
        );
        fetchDashboard(true);
      }
    } catch (err: any) {
      showToast('error', err?.message || 'Error checking in appointment.');
    } finally {
      setBusyActionId(null);
    }
  };

  // Controlled Queue Status Transitions: Call, In Consultation, Complete, Cancel
  const handleQueueStatusChange = async (
    encounterId: string,
    nextStatus: 'called' | 'in_consultation' | 'completed' | 'cancelled',
    callNote?: string | null
  ) => {
    if (!activeBranch?.id || !canManageQueue || isWriteLocked) return;
    setBusyActionId(`queue:${encounterId}:${nextStatus}`);

    // Issue 19: Optimistic UI update
    const previousQueue = [...queue];
    setQueue((prev) =>
      prev.map((item) =>
        item.id === encounterId
          ? {
              ...item,
              queue_status: nextStatus,
              called_at: nextStatus === 'called' || nextStatus === 'in_consultation' ? new Date().toISOString() : item.called_at,
              completed_at: nextStatus === 'completed' ? new Date().toISOString() : item.completed_at,
            }
          : item
      )
    );

    try {
      const token = await getAccessToken();
      if (!token) {
        setQueue(previousQueue);
        showToast('error', 'Authentication session unavailable. Please sign in again.');
        return;
      }

      const res = await fetch('/api/reception/dashboard', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          action: 'update_queue_status',
          clinic_id: activeBranch.id,
          encounter_id: encounterId,
          queue_status: nextStatus,
          call_note: callNote || undefined,
        }),
      });
      const payload = await res.json();

      if (!res.ok || !payload.success) {
        setQueue(previousQueue);
        showToast('error', payload.error || 'Failed to update queue status.');
      } else {
        showToast('success', `Token ${payload.data?.token_number} marked as ${nextStatus.replace('_', ' ')}.`);
        fetchDashboard(true);
      }
    } catch (err: any) {
      setQueue(previousQueue);
      showToast('error', err?.message || 'Error updating queue status.');
    } finally {
      setBusyActionId(null);
    }
  };

  // Appointment No-Show & Restore Handlers
  const handleMarkNoShow = async (appt: DashboardAppointment) => {
    if (isWriteLocked || !canManageQueue || !activeBranch?.id) return;
    setBusyActionId(appt.id);
    try {
      const token = await getAccessToken();
      const res = await fetch('/api/reception/dashboard', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          action: 'mark_no_show',
          clinic_id: activeBranch.id,
          appointment_id: appt.id,
          reason: 'Marked No Show from Front Desk',
        }),
      });
      const payload = await res.json();
      if (!res.ok || !payload.success) {
        showToast('error', payload.error || 'Failed to mark appointment as No Show.');
        return;
      }
      showToast('success', `${appt.patient?.full_name || 'Patient'} marked as No Show.`);
      await fetchDashboard(true);
    } catch (err: any) {
      showToast('error', err?.message || 'Error marking appointment as No Show.');
    } finally {
      setBusyActionId(null);
    }
  };

  const handleRestoreNoShow = async (appt: DashboardAppointment) => {
    if (isWriteLocked || !canManageQueue || !activeBranch?.id) return;
    setBusyActionId(appt.id);
    try {
      const token = await getAccessToken();
      const res = await fetch('/api/reception/dashboard', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          action: 'restore_no_show',
          clinic_id: activeBranch.id,
          appointment_id: appt.id,
          reason: 'Restored to Scheduled from Front Desk',
        }),
      });
      const payload = await res.json();
      if (!res.ok || !payload.success) {
        showToast('error', payload.error || 'Failed to restore appointment.');
        return;
      }
      showToast('success', `Restored ${appt.patient?.full_name || 'Patient'} to Scheduled.`);
      await fetchDashboard(true);
    } catch (err: any) {
      showToast('error', err?.message || 'Error restoring appointment.');
    } finally {
      setBusyActionId(null);
    }
  };

  // Appointment Cancellation Modal Trigger
  const openCancelModal = (appt: DashboardAppointment) => {
    if (isWriteLocked || !canManageQueue) return;
    setSelectedApptForAction(appt);
    setActionReason('');
    setModalError(null);
    setActiveModal('cancel_confirm');
  };

  // Appointment Rescheduling Modal Trigger
  const openRescheduleModal = (appt: DashboardAppointment) => {
    if (isWriteLocked || !canManageQueue) return;
    setSelectedApptForAction(appt);
    const localParts = appt.scheduled_at
      ? convertUtcToLocal(appt.scheduled_at, clinicTimezone)
      : null;
    const datePart = localParts
      ? localParts.date
      : summary?.serviceDate || getClinicNow(clinicTimezone).date;
    const timePart = localParts ? localParts.time : '';
    setRescheduleDate(datePart);
    setRescheduleTime(timePart);
    setRescheduleDoctorId(appt.doctor_id || doctors[0]?.id || '');
    setActionReason('');
    setModalError(null);
    setActiveModal('reschedule');
  };

  // Submit Appointment Cancellation
  const handleCancelSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeBranch?.id || !selectedApptForAction || isWriteLocked) return;

    setModalSubmitting(true);
    setModalError(null);
    try {
      const token = await getAccessToken();
      if (!token) {
        setModalError('Authentication session expired or unavailable. Please sign in again.');
        setModalSubmitting(false);
        return;
      }

      const res = await fetch('/api/reception/dashboard', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          action: 'cancel_appointment',
          clinic_id: activeBranch.id,
          appointment_id: selectedApptForAction.id,
          reason: actionReason.trim() || undefined,
        }),
      });

      const payload = await res.json();
      if (!res.ok || !payload.success) {
        setModalError(payload.error || 'Failed to cancel appointment.');
        return;
      }

      showToast(
        'success',
        `Appointment for ${selectedApptForAction.patient?.full_name || 'Patient'} has been cancelled.`
      );
      setActiveModal(null);
      setSelectedApptForAction(null);
      fetchDashboard(true);
    } catch (err: any) {
      setModalError(err?.message || 'Error cancelling appointment.');
    } finally {
      setModalSubmitting(false);
    }
  };

  // Submit Appointment Reschedule
  const handleRescheduleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeBranch?.id || !selectedApptForAction || isWriteLocked) return;
    if (!rescheduleDate || !rescheduleTime) {
      setModalError('Please select a reschedule date and an available time slot.');
      return;
    }

    const clinicNow = getClinicNow(clinicTimezone);
    if (rescheduleDate === clinicNow.date) {
      const [appHour, appMin] = rescheduleTime.split(':').map(Number);
      if (appHour < clinicNow.hour || (appHour === clinicNow.hour && appMin < clinicNow.minute)) {
        setModalError('Cannot reschedule an appointment to a past time slot.');
        return;
      }
    }

    setModalSubmitting(true);
    setModalError(null);
    try {
      const token = await getAccessToken();
      if (!token) {
        setModalError('Authentication session expired or unavailable. Please sign in again.');
        setModalSubmitting(false);
        return;
      }

      const combinedIso = convertLocalToUtc(rescheduleDate, rescheduleTime, clinicTimezone);

      const res = await fetch('/api/reception/dashboard', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          action: 'reschedule_appointment',
          clinic_id: activeBranch.id,
          appointment_id: selectedApptForAction.id,
          new_scheduled_at: combinedIso,
          duration_minutes: defaultApptDuration,
          new_doctor_id: rescheduleDoctorId || null,
          reason: actionReason.trim() || undefined,
        }),
      });

      const payload = await res.json();
      if (!res.ok || !payload.success) {
        setModalError(payload.error || 'Failed to reschedule appointment.');
        return;
      }

      showToast(
        'success',
        `Rescheduled appointment for ${selectedApptForAction.patient?.full_name || 'Patient'}.`
      );
      setActiveModal(null);
      setSelectedApptForAction(null);
      fetchDashboard(true);
    } catch (err: any) {
      setModalError(err?.message || 'Error rescheduling appointment.');
    } finally {
      setModalSubmitting(false);
    }
  };

  // Submit Quick Action Modal (New Patient / Walk-in Check-in / Book Appointment)
  const handleModalSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeBranch?.id || !activeModal || isWriteLocked) return;

    setModalError(null);
    setCustomFieldErrors({});
    setModalSubmitting(true);

    try {
      const token = await getAccessToken();
      if (!token) {
        setModalError('Authentication session expired or unavailable. Please sign in again.');
        setModalSubmitting(false);
        return;
      }

      if (activeModal === 'new_patient') {
        if (newPatientForm.mobile && !/^[6-9]\d{9}$/.test(newPatientForm.mobile)) {
          setModalError('Please enter a valid 10-digit Indian mobile number starting with 6, 7, 8, or 9.');
          setModalSubmitting(false);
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
            clinic_id: activeBranch.id,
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
        showToast(
          'success',
          `Registered ${payload.data?.full_name} (${payload.data?.patient_code})`
        );
        setNewPatientForm({
          full_name: '',
          mobile: '',
          gender: 'male',
          date_of_birth: '',
          address: '',
        });
        setActiveModal(null);
        setIsEmergency(false);
        fetchDashboard(true);
        return;
      }

      if (!selectedPatient?.id) {
        setModalError('Please search and select a patient first.');
        return;
      }

      if (activeModal === 'walk_in') {
        if (isBillingEnabled && canCollectBilling) {
          const emergencyFee = summary?.fees?.emergencyFeePaise ?? 50000;
          const followupFee = summary?.fees?.followupFeePaise ?? 15000;
          const consultationFee = summary?.fees?.consultationFeePaise ?? 30000;

          const feePaise = isEmergency
            ? emergencyFee
            : modalVisitType === 'follow_up'
            ? followupFee
            : consultationFee;

          if (isFeeWaived) {
            if (!waiverReason.trim()) {
              setModalError('Waiver reason is required when consultation fee is waived.');
              setModalSubmitting(false);
              return;
            }
          } else {
            if (paymentMethod === 'cash') {
              const parsed = parseFloat(tenderedRupees);
              const tenderedPaise = isNaN(parsed) || parsed < 0 ? 0 : Math.round(parsed * 100);
              if (tenderedPaise < feePaise) {
                setModalError(
                  `Cash received must be at least ${formatPaiseToRupees(feePaise)}.`
                );
                setModalSubmitting(false);
                return;
              }
            } else if (paymentMethod === 'upi') {
              if (!upiVerified) {
                setModalError(
                  'Please verify the UPI payment credit on clinic soundbox / app and check the verification box.'
                );
                setModalSubmitting(false);
                return;
              }
            }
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
              clinic_id: activeBranch.id,
              patient_id: selectedPatient.id,
              doctor_id: modalDoctorId || null,
              appointment_id: selectedApptForCheckIn?.id || null,
              visit_type: selectedApptForCheckIn ? 'appointment' : modalVisitType,
              is_emergency: isEmergency,
              fee_paise: feePaise,
              is_fee_waived: isFeeWaived,
              waiver_reason: isFeeWaived ? waiverReason.trim() : null,
              payment_method: isFeeWaived ? undefined : paymentMethod,
              tendered_paise: isFeeWaived ? undefined : tenderedPaise,
              transaction_reference: !isFeeWaived && paymentMethod === 'upi' ? (upiRef.trim() || undefined) : undefined,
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

          // Explicit positive New Case classification: only 'walk_in' qualifies as a New Case consultation
          const isNewCase = modalVisitType === 'walk_in';

          if (isNewCase && payload.data?.invoice_id) {
            setActiveModal(null);
            setIsEmergency(false);
            setSelectedApptForCheckIn(null);
            setReceiptInitialFormat('chart_label');
            setReceiptInvoiceId(payload.data.invoice_id);
            showToast(
              'success',
              `Issued Token ${payload.data.token_number} for ${selectedPatient.full_name} — Patient Chart Label ready`
            );
            fetchDashboard(true);
            return;
          }

          setCheckinSuccessData({
            tokenNumber: payload.data.token_number,
            tokenSeq: payload.data.token_seq,
            patientName: selectedPatient.full_name,
            patientCode: selectedPatient.patient_code,
            invoiceId: payload.data.invoice_id,
            invoiceNumber: payload.data.invoice_number,
            feePaise: payload.data.fee_paise,
            isWaived: Boolean(payload.data.is_fee_waived),
            changePaise: payload.data.change_paise || 0,
          });

          setActiveModal(null);
          setIsEmergency(false);
          setSelectedApptForCheckIn(null);
          showToast(
            'success',
            `Issued Token ${payload.data.token_number} for ${selectedPatient.full_name}`
          );
          fetchDashboard(true);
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
            clinic_id: activeBranch.id,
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
        showToast(
          'success',
          `Issued Token ${payload.data?.token_number} for ${selectedPatient.full_name}`
        );
        setActiveModal(null);
        setIsEmergency(false);
        fetchDashboard(true);
        return;
      }

      if (activeModal === 'book_appointment') {
        if (!modalScheduledTime) {
          setModalError('Please select an available appointment time slot.');
          setModalSubmitting(false);
          return;
        }

        const clinicNow = getClinicNow(clinicTimezone);
        const baseDate = modalApptDate || selectedDate || summary?.serviceDate || clinicNow.date;

        // Validate past appointment times for today in clinic timezone
        if (baseDate === clinicNow.date) {
          const [appHour, appMin] = modalScheduledTime.split(':').map(Number);
          if (appHour < clinicNow.hour || (appHour === clinicNow.hour && appMin < clinicNow.minute)) {
            setModalError('Cannot book appointment in the past. Please select an upcoming time slot.');
            setModalSubmitting(false);
            return;
          }
        }

        const scheduledIso = convertLocalToUtc(baseDate, modalScheduledTime, clinicTimezone);

        const res = await fetch('/api/reception/dashboard', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({
            action: 'create_appointment',
            clinic_id: activeBranch.id,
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
        showToast('success', `Appointment booked for ${selectedPatient.full_name}`);
        setActiveModal(null);
        setIsEmergency(false);
        fetchDashboard(true);
      }
    } catch (err: any) {
      setModalError(err?.message || 'Unexpected error submitting action.');
    } finally {
      setModalSubmitting(false);
    }
  };

  const formatTime = (iso: string) => {
    if (!iso) return '—';
    try {
      return convertUtcToLocal(iso, clinicTimezone).formattedTime;
    } catch {
      return '—';
    }
  };

  const formatBusinessDate = (dateStr?: string) => {
    if (!dateStr) return 'Today';
    try {
      const isoAtMidnight = convertLocalToUtc(dateStr, '00:00', clinicTimezone);
      return new Intl.DateTimeFormat('en-IN', {
        timeZone: clinicTimezone,
        weekday: 'short',
        day: '2-digit',
        month: 'short',
        year: 'numeric',
      }).format(new Date(isoAtMidnight));
    } catch {
      return dateStr;
    }
  };

  const activeQueueItems = queue.filter((q) => q.queue_status !== 'cancelled');

  return (
    <div className="space-y-4">
      {/* Compact Toast Feedback */}
      {toastMsg && (
        <div
          className={`flex items-center justify-between px-4 py-2.5 rounded-xl text-xs font-bold border shadow-xs ${
            toastMsg.type === 'success'
              ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
              : 'bg-rose-50 border-rose-200 text-rose-800'
          }`}
        >
          <span>{toastMsg.text}</span>
          <button
            type="button"
            onClick={() => setToastMsg(null)}
            className="text-slate-400 hover:text-slate-700 cursor-pointer ml-3"
          >
            <XIcon className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* Subscription Write-Lock Continuity Banner (Requirement 11) */}
      {isWriteLocked && (
        <div
          data-testid="write-lock-banner"
          className="flex items-center gap-2.5 px-4 py-2.5 rounded-xl bg-amber-50 border border-amber-200 text-amber-900 text-xs"
        >
          <LockIcon className="w-4 h-4 text-amber-600 shrink-0" />
          <div className="flex-1">
            <span className="font-extrabold">Read-Only Clinical Continuity Mode:</span>{' '}
            Your clinic subscription is write-locked. Patient search, today&apos;s appointments, and
            queue viewing remain active, while new registrations, check-ins, and status updates are
            disabled.
          </div>
        </div>
      )}

      {/* Relocated Top Header Controls: Quick Patient Search (Left) & Date + Compact Refresh (Right before Branch) */}
      {leftSlotEl &&
        createPortal(
          <div className="relative w-full" ref={searchContainerRef}>
            <SearchIcon className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="text"
              value={searchQuery}
              onFocus={() => searchResults.length > 0 && setSearchOpen(true)}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search patients by mobile, UHID, or name..."
              aria-label="Quick patient lookup"
              className="w-full pl-8 pr-7 py-1.5 rounded-xl bg-slate-50 border border-slate-200/80 text-xs font-semibold text-slate-800 placeholder-slate-400 focus:outline-hidden focus:bg-white focus:border-[#009fe3] focus:ring-2 focus:ring-sky-100 transition-all"
            />
            {searchQuery && (
              <button
                type="button"
                onClick={() => {
                  setSearchQuery('');
                  setSearchResults([]);
                  setSearchOpen(false);
                }}
                aria-label="Clear patient search"
                className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600 cursor-pointer"
              >
                <XIcon className="w-3.5 h-3.5" />
              </button>
            )}

            {/* Compact Search Results Dropdown */}
            {searchOpen && (searchQuery.trim().length > 0 || searching) && (
              <div className="fixed left-3 right-3 sm:absolute sm:left-0 sm:right-auto sm:w-[420px] md:w-[460px] mt-1.5 bg-white rounded-2xl border border-slate-200 shadow-xl z-50 max-h-72 overflow-y-auto divide-y divide-slate-100">
                {searching ? (
                  <div className="p-3.5 text-xs text-slate-500 font-semibold text-center">
                    Searching clinic patients...
                  </div>
                ) : searchResults.length === 0 ? (
                  <div className="p-3.5 flex items-center justify-between gap-2 text-xs text-slate-500">
                    <span className="truncate">No matching patient found for &ldquo;{searchQuery}&rdquo;.</span>
                    {canRegisterPatient && !isWriteLocked && (
                      <button
                        type="button"
                        onClick={() => {
                          setNewPatientForm((prev) => ({
                            ...prev,
                            full_name: /^[a-zA-Z\s]+$/.test(searchQuery.trim())
                              ? searchQuery.trim()
                              : prev.full_name,
                            mobile: /^[0-9+\s-]+$/.test(searchQuery.trim())
                              ? searchQuery.trim()
                              : prev.mobile,
                          }));
                          openModal('new_patient');
                        }}
                        className="px-2.5 py-1 rounded-lg bg-[#009fe3] text-white font-bold text-[11px] shrink-0 cursor-pointer"
                      >
                        + Register New Patient
                      </button>
                    )}
                  </div>
                ) : (
                  searchResults.map((pt) => (
                    <div
                      key={pt.id}
                      className="px-3.5 py-2.5 flex items-center justify-between gap-2 hover:bg-slate-50"
                    >
                      <div className="min-w-0">
                        <div className="flex items-center gap-2">
                          <span className="text-xs font-extrabold text-slate-900 truncate">
                            {pt.full_name}
                          </span>
                          <span className="px-1.5 py-0.5 rounded bg-sky-50 text-[#009fe3] border border-sky-200/70 font-mono text-[10px] font-bold shrink-0">
                            {pt.patient_code}
                          </span>
                        </div>
                        <div className="text-[11px] text-slate-500 font-medium mt-0.5">
                          {pt.mobile || 'No mobile'} {pt.gender ? `· ${pt.gender}` : ''}
                        </div>
                      </div>

                      <div className="flex items-center gap-1.5 shrink-0">
                        {canManageQueue && (
                          <button
                            type="button"
                            disabled={isWriteLocked}
                            onClick={() => openModal('walk_in', pt)}
                            className="px-2.5 py-1 rounded-lg bg-[#009fe3] hover:bg-[#008bc7] disabled:bg-slate-200 disabled:text-slate-400 text-white text-[11px] font-bold transition-colors cursor-pointer"
                          >
                            Walk-in Token
                          </button>
                        )}
                        {canBookAppointment && (
                          <button
                            type="button"
                            disabled={isWriteLocked}
                            onClick={() => openModal('book_appointment', pt)}
                            className="px-2.5 py-1 rounded-lg bg-slate-100 hover:bg-slate-200 disabled:bg-slate-100 disabled:text-slate-400 text-slate-700 text-[11px] font-bold transition-colors cursor-pointer"
                          >
                            Book Appt
                          </button>
                        )}
                      </div>
                    </div>
                  ))
                )}
              </div>
            )}
          </div>,
          leftSlotEl
        )}

      {rightBeforeBranchSlotEl &&
        createPortal(
          <div className="flex items-center gap-1.5 shrink-0">
            {/* Compact Date Selector */}
            <div className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl bg-slate-50 border border-slate-200/80 text-xs font-bold text-slate-700 hover:bg-slate-100 transition-colors">
              <CalendarIcon className="w-3.5 h-3.5 text-[#009fe3] shrink-0" />
              <input
                type="date"
                value={selectedDate}
                onChange={(e) => setSelectedDate(e.target.value)}
                aria-label="Service Date"
                className="bg-transparent border-none text-xs font-bold text-slate-700 focus:outline-hidden cursor-pointer w-[108px] sm:w-auto"
                title="Change Service Date"
              />
              {loading && (
                <RefreshCwIcon
                  data-testid="date-loading-spinner"
                  className="w-3 h-3 text-[#009fe3] animate-spin shrink-0"
                />
              )}
              {selectedDate !== new Date().toISOString().split('T')[0] && (
                <button
                  type="button"
                  onClick={() => setSelectedDate(new Date().toISOString().split('T')[0])}
                  className="px-1.5 py-0.5 text-[10px] bg-sky-100 text-[#009fe3] rounded hover:bg-sky-200 font-bold cursor-pointer transition-colors"
                  title="Reset to Today"
                >
                  Today
                </button>
              )}
            </div>

            {/* Compact Refresh Icon Button with Tooltip */}
            <button
              type="button"
              onClick={() => fetchDashboard(true)}
              disabled={refreshing || loading}
              className="group relative inline-flex items-center justify-center w-8 h-8 rounded-xl bg-slate-50 hover:bg-slate-100 border border-slate-200/80 text-[#009fe3] transition-colors cursor-pointer disabled:opacity-50 shrink-0"
              title="Refresh Dashboard"
              aria-label="Refresh Dashboard"
            >
              <RefreshCwIcon className={`w-3.5 h-3.5 ${refreshing ? 'animate-spin' : ''}`} />
              <span className="pointer-events-none absolute top-full mt-1.5 left-1/2 -translate-x-1/2 px-2 py-0.5 rounded-md bg-slate-900 text-white text-[10px] font-semibold whitespace-nowrap opacity-0 group-hover:opacity-100 transition-opacity shadow-md z-50">
                Refresh
              </span>
            </button>
          </div>,
          rightBeforeBranchSlotEl
        )}

      {errorMsg && (
        <div className="p-3 rounded-xl bg-rose-50 border border-rose-200 text-rose-700 text-xs font-bold flex items-center gap-2">
          <AlertTriangleIcon className="w-4 h-4 shrink-0" />
          <span>{errorMsg}</span>
        </div>
      )}

      {/* Main 60:40 Compact Two-Column Operational Workspace */}
      <div
        className={`grid grid-cols-1 lg:grid-cols-[minmax(0,3fr)_minmax(0,2fr)] gap-3.5 items-stretch ${
          loading ? 'opacity-70 transition-opacity' : ''
        }`}
      >
        {/* Left Column (~60%): 4 Statistics + Today's Appointments */}
        <div className="flex flex-col gap-3.5 min-w-0">
          {/* 4 Statistics above Today's Appointments */}
          <div data-testid="reception-kpi-strip" className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
            <div className="bg-white rounded-2xl px-3 py-2.5 border border-slate-200/80 shadow-2xs flex items-center justify-between gap-2">
              <div className="min-w-0">
                <span className="text-[11px] font-bold text-slate-500 block truncate">
                  Today&apos;s Appointments
                </span>
                <div className="text-lg font-black text-slate-900 leading-tight mt-0.5">
                  {loading ? '—' : summary?.todayAppointmentsCount ?? 0}
                </div>
              </div>
              <div className="w-8 h-8 rounded-xl bg-sky-50 text-[#009fe3] flex items-center justify-center border border-sky-100 shrink-0">
                <CalendarIcon className="w-4 h-4" />
              </div>
            </div>

            <div className="bg-white rounded-2xl px-3 py-2.5 border border-slate-200/80 shadow-2xs flex items-center justify-between gap-2">
              <div className="min-w-0">
                <span className="text-[11px] font-bold text-slate-500 block truncate">
                  Waiting
                </span>
                <div className="text-lg font-black text-amber-600 leading-tight mt-0.5">
                  {loading ? '—' : summary?.waitingCount ?? 0}
                </div>
              </div>
              <div className="w-8 h-8 rounded-xl bg-amber-50 text-amber-600 flex items-center justify-center border border-amber-100 shrink-0">
                <ClockIcon className="w-4 h-4" />
              </div>
            </div>

            <div className="bg-white rounded-2xl px-3 py-2.5 border border-slate-200/80 shadow-2xs flex items-center justify-between gap-2">
              <div className="min-w-0">
                <span className="text-[11px] font-bold text-slate-500 block truncate">
                  In Consultation
                </span>
                <div className="text-lg font-black text-[#009fe3] leading-tight mt-0.5">
                  {loading ? '—' : summary?.inConsultationCount ?? 0}
                </div>
              </div>
              <div className="w-8 h-8 rounded-xl bg-sky-50 text-[#009fe3] flex items-center justify-center border border-sky-100 shrink-0">
                <StethoscopeIcon className="w-4 h-4" />
              </div>
            </div>

            <div className="bg-white rounded-2xl px-3 py-2.5 border border-slate-200/80 shadow-2xs flex items-center justify-between gap-2">
              <div className="min-w-0">
                <span className="text-[11px] font-bold text-slate-500 block truncate">
                  Completed
                </span>
                <div className="text-lg font-black text-emerald-600 leading-tight mt-0.5">
                  {loading ? '—' : summary?.completedCount ?? 0}
                </div>
              </div>
              <div className="w-8 h-8 rounded-xl bg-emerald-50 text-emerald-600 flex items-center justify-center border border-emerald-100 shrink-0">
                <CheckCircleIcon className="w-4 h-4" />
              </div>
            </div>
          </div>

          {/* Today's Appointments Table */}
          <div data-testid="today-appointments-panel" className="flex-1 bg-white rounded-2xl border border-slate-200/80 shadow-2xs p-3.5 flex flex-col min-w-0">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 pb-2.5 border-b border-slate-100 mb-2.5">
              <div>
                <h2 className="text-sm font-extrabold text-slate-900 tracking-tight">
                  Today&apos;s Appointments
                </h2>
                <p className="text-[11px] text-slate-400 font-medium">
                Scheduled patients for {activeBranch?.name || 'this branch'}
              </p>
            </div>

            {/* Doctor Filter (Issue 13 & Req 8) & In-table Search (Issue 15) */}
            <div className="flex items-center gap-2 flex-wrap">
              <div className="relative">
                <SearchIcon className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2" />
                <input
                  type="text"
                  value={appointmentSearchQuery}
                  onChange={(e) => setAppointmentSearchQuery(e.target.value)}
                  placeholder="Filter appointments..."
                  className="pl-7 pr-6 py-1.5 rounded-lg bg-slate-50 border border-slate-200/80 text-xs font-medium text-slate-800 placeholder-slate-400 focus:outline-hidden focus:bg-white focus:border-[#009fe3] w-36 sm:w-44 transition-all"
                />
                {appointmentSearchQuery && (
                  <button
                    type="button"
                    onClick={() => setAppointmentSearchQuery('')}
                    className="absolute right-1.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600 cursor-pointer"
                  >
                    <XIcon className="w-3 h-3" />
                  </button>
                )}
              </div>

              <select
                value={appointmentDoctorId}
                onChange={(e) => setAppointmentDoctorId(e.target.value)}
                aria-label="Filter appointments by doctor"
                className="text-xs font-bold text-slate-700 bg-slate-50 px-2.5 py-1.5 rounded-lg border border-slate-200/80 focus:outline-hidden focus:border-[#009fe3]"
              >
                <option value="all">All Doctors</option>
                {doctors.map((doc) => (
                  <option key={doc.id} value={doc.id}>
                    {doc.full_name}
                  </option>
                ))}
              </select>
            </div>
          </div>

          {/* Compact Card List (< 640px mobile and 1024px-1279px narrow 2-col tablet) */}
          <div className="sm:hidden lg:block xl:hidden space-y-2.5">
            {loading ? (
              <div className="py-8 text-center text-xs text-slate-400 font-semibold">
                Loading today&apos;s appointments...
              </div>
            ) : filteredAppointments.length === 0 ? (
              <div className="py-8 text-center text-xs text-slate-400 font-medium">
                No appointments found for today matching the selected filters.
              </div>
            ) : (
              filteredAppointments.map((appt) => {
                const isCheckingIn = busyActionId === `checkin:${appt.id}`;
                const canShowNoShow =
                  appt.status === 'scheduled' &&
                  canManageQueue &&
                  Date.parse(appt.scheduled_at) <= Date.now();
                const canReschedule =
                  (appt.status === 'scheduled' || appt.status === 'no_show') && canManageQueue;
                const hasOverflowActions =
                  appt.status === 'scheduled' || canReschedule || canShowNoShow;

                return (
                  <div
                    key={appt.id}
                    onClick={() => setSelectedRecordDetails({ type: 'appointment', data: appt })}
                    className="p-3 rounded-xl border border-slate-200/80 bg-slate-50/60 hover:bg-sky-50/50 cursor-pointer transition-colors space-y-2"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <div className="flex items-center gap-2 flex-wrap">
                          <span className="text-xs font-extrabold text-slate-700 whitespace-nowrap">
                            {formatTime(appt.scheduled_at)}
                          </span>
                          <span className="text-xs font-bold text-slate-900 truncate">
                            {appt.patient?.full_name || 'Patient'}
                          </span>
                        </div>
                        <div className="mt-1 flex items-center gap-1.5 flex-wrap">
                          <span className="inline-flex items-center px-1.5 py-0.5 rounded bg-white border border-slate-200 text-slate-700 font-mono text-[10px] font-bold whitespace-nowrap">
                            {appt.patient?.patient_code || '—'}
                          </span>
                          {appt.patient?.mobile && (
                            <span className="text-[11px] text-slate-500 font-medium whitespace-nowrap">
                              {appt.patient.mobile}
                            </span>
                          )}
                        </div>
                        <div className="text-[11px] text-slate-500 font-medium mt-1">
                          {appt.doctor_name || 'Any Doctor'}
                        </div>
                      </div>

                      <div className="flex flex-col items-end gap-1 shrink-0">
                        <span
                          className={`inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-bold border capitalize whitespace-nowrap ${
                            appt.status === 'checked_in'
                              ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                              : appt.status === 'completed'
                              ? 'bg-sky-50 text-[#009fe3] border-sky-200'
                              : appt.status === 'cancelled' || appt.status === 'no_show'
                              ? 'bg-rose-50 text-rose-600 border-rose-200'
                              : 'bg-amber-50 text-amber-700 border-amber-200'
                          }`}
                        >
                          {appt.status.replace('_', ' ')}
                        </span>
                        {appt.pending_review && (
                          <span
                            data-testid={`appt-pending-review-${appt.id}`}
                            className="inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-bold bg-orange-50 text-orange-700 border border-orange-200 whitespace-nowrap"
                          >
                            Pending Review
                          </span>
                        )}
                        {appt.token_number && (
                          <span className="px-1.5 py-0.5 rounded bg-[#042451] text-white font-mono text-[10px] font-bold whitespace-nowrap">
                            {appt.token_number}
                          </span>
                        )}
                      </div>
                    </div>

                    <div
                      className="pt-2 border-t border-slate-200/70 flex items-center justify-end gap-1.5"
                      onClick={(e) => e.stopPropagation()}
                    >
                      {appt.status === 'no_show' && canManageQueue && (
                        <button
                          type="button"
                          disabled={isWriteLocked || busyActionId === appt.id}
                          onClick={() => handleRestoreNoShow(appt)}
                          className="h-7 inline-flex items-center px-2.5 text-[11px] font-bold text-emerald-700 bg-emerald-50 hover:bg-emerald-100 border border-emerald-200 rounded-lg transition-colors cursor-pointer whitespace-nowrap"
                        >
                          Restore
                        </button>
                      )}
                      {appt.status === 'scheduled' && canManageQueue && (
                        <button
                          type="button"
                          disabled={isWriteLocked || isCheckingIn}
                          onClick={() => {
                            if (isBillingEnabled && canCollectBilling) {
                              setSelectedApptForCheckIn(appt);
                              setSelectedPatient(appt.patient || null);
                              setModalDoctorId(appt.doctor_id || '');
                              setModalVisitType('walk_in');
                              setIsEmergency(false);
                              checkinIdempotencyKeyRef.current = crypto.randomUUID();
                              const feePaise = summary?.fees?.consultationFeePaise || 30000;
                              setTenderedRupees((feePaise / 100).toFixed(2));
                              setIsFeeWaived(false);
                              setWaiverReason('');
                              setPaymentMethod('cash');
                              setUpiRef('');
                              setUpiVerified(false);
                              setActiveModal('walk_in');
                              loadCustomSchemaOnDemand('encounter');
                            } else {
                              handleCheckInAppointment(appt);
                            }
                          }}
                          className="h-7 inline-flex items-center px-2.5 text-[11px] font-bold text-white bg-[#009fe3] hover:bg-[#008bc7] disabled:bg-slate-200 disabled:text-slate-400 rounded-lg transition-colors cursor-pointer whitespace-nowrap"
                        >
                          {isCheckingIn ? 'Checking in...' : 'Check In'}
                        </button>
                      )}
                      {hasOverflowActions && (
                        <div className="relative">
                          <button
                            type="button"
                            aria-label="More appointment actions"
                            data-testid={`appt-actions-menu-mobile-${appt.id}`}
                            onClick={(e) => {
                              e.stopPropagation();
                              setOpenApptMenuId((prev) => (prev === appt.id ? null : appt.id));
                            }}
                            className="h-7 w-7 inline-flex items-center justify-center rounded-lg border border-slate-200 bg-white hover:bg-slate-100 text-slate-600 cursor-pointer"
                          >
                            <svg className="w-3.5 h-3.5" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                              <circle cx="12" cy="5" r="2" />
                              <circle cx="12" cy="12" r="2" />
                              <circle cx="12" cy="19" r="2" />
                            </svg>
                          </button>
                          {openApptMenuId === appt.id && (
                            <div
                              className="absolute right-0 mt-1 w-40 rounded-xl bg-white border border-slate-200 shadow-lg py-1 z-30 text-left"
                              onClick={(e) => e.stopPropagation()}
                            >
                              {appt.status === 'scheduled' && (
                                <button
                                  type="button"
                                  onClick={() => {
                                    setOpenApptMenuId(null);
                                    setCallingAppointment(appt);
                                  }}
                                  className="w-full px-3 py-1.5 text-left text-xs font-semibold text-sky-700 hover:bg-sky-50 flex items-center gap-2 cursor-pointer"
                                >
                                  <PhoneIcon className="w-3.5 h-3.5 text-[#009fe3]" />
                                  <span>Call</span>
                                </button>
                              )}
                              {canReschedule && (
                                <button
                                  type="button"
                                  disabled={isWriteLocked}
                                  onClick={() => {
                                    setOpenApptMenuId(null);
                                    openRescheduleModal(appt);
                                  }}
                                  className="w-full px-3 py-1.5 text-left text-xs font-semibold text-slate-700 hover:bg-slate-50 flex items-center gap-2 cursor-pointer disabled:opacity-50"
                                >
                                  <PencilIcon className="w-3.5 h-3.5 text-slate-500" />
                                  <span>{appt.status === 'no_show' ? 'Rebook' : 'Reschedule'}</span>
                                </button>
                              )}
                              {canShowNoShow && (
                                <button
                                  type="button"
                                  disabled={isWriteLocked || busyActionId === appt.id}
                                  onClick={() => {
                                    setOpenApptMenuId(null);
                                    handleMarkNoShow(appt);
                                  }}
                                  className="w-full px-3 py-1.5 text-left text-xs font-semibold text-rose-700 hover:bg-rose-50 flex items-center gap-2 cursor-pointer disabled:opacity-50"
                                >
                                  <span>No Show</span>
                                </button>
                              )}
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  </div>
                );
              })
            )}
          </div>

          {/* Desktop & Wide Tablet Table (640px-1023px and >= 1280px) */}
          <div className="hidden sm:block lg:hidden xl:block overflow-visible">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-slate-100 text-[10px] font-bold text-slate-400 uppercase tracking-wider">
                  <th className="pb-2.5 pr-3 whitespace-nowrap">Time</th>
                  <th className="pb-2.5 px-2">Patient</th>
                  <th className="pb-2.5 px-2">Doctor</th>
                  <th className="pb-2.5 px-2">Status</th>
                  <th className="pb-2.5 pl-2 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 text-xs">
                {loading ? (
                  <tr>
                    <td colSpan={5} className="py-8 text-center text-slate-400 font-semibold">
                      Loading today&apos;s appointments...
                    </td>
                  </tr>
                ) : filteredAppointments.length === 0 ? (
                  <tr>
                    <td colSpan={5} className="py-8 text-center text-slate-400 font-medium">
                      No appointments found for today matching the selected filters.
                    </td>
                  </tr>
                ) : (
                  filteredAppointments.map((appt) => {
                    const isCheckingIn = busyActionId === `checkin:${appt.id}`;
                    const canShowNoShow =
                      appt.status === 'scheduled' &&
                      canManageQueue &&
                      Date.parse(appt.scheduled_at) <= Date.now();
                    const canReschedule =
                      (appt.status === 'scheduled' || appt.status === 'no_show') && canManageQueue;
                    const hasOverflowActions =
                      appt.status === 'scheduled' || canReschedule || canShowNoShow;

                    return (
                      <tr
                        key={appt.id}
                        onClick={() => setSelectedRecordDetails({ type: 'appointment', data: appt })}
                        className="hover:bg-sky-50/50 cursor-pointer transition-colors"
                        title="Click to view appointment details"
                      >
                        <td className="py-3 pr-3 font-bold text-slate-700 whitespace-nowrap align-top">
                          {formatTime(appt.scheduled_at)}
                        </td>
                        <td className="py-3 px-2 align-top min-w-[165px]">
                          <div className="font-bold text-slate-900 leading-snug">
                            {appt.patient?.full_name || 'Patient'}
                          </div>
                          <div className="mt-1 flex flex-wrap items-center gap-1.5">
                            <span className="inline-flex items-center px-1.5 py-0.5 rounded bg-slate-100 text-slate-700 font-mono text-[10px] font-bold whitespace-nowrap shrink-0">
                              {appt.patient?.patient_code || '—'}
                            </span>
                            {appt.patient?.mobile && (
                              <span className="text-[11px] text-slate-500 font-medium whitespace-nowrap">
                                {appt.patient.mobile}
                              </span>
                            )}
                          </div>
                        </td>
                        <td className="py-3 px-2 text-slate-600 font-medium align-top">
                          {appt.doctor_name || 'Any Doctor'}
                        </td>
                        <td className="py-3 px-2 align-top">
                          <div className="flex flex-col items-start gap-1">
                            <span
                              className={`inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-bold border capitalize whitespace-nowrap ${
                                appt.status === 'checked_in'
                                  ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                                  : appt.status === 'completed'
                                  ? 'bg-sky-50 text-[#009fe3] border-sky-200'
                                  : appt.status === 'cancelled' || appt.status === 'no_show'
                                  ? 'bg-rose-50 text-rose-600 border-rose-200'
                                  : 'bg-amber-50 text-amber-700 border-amber-200'
                              }`}
                            >
                              {appt.status.replace('_', ' ')}
                            </span>
                            {appt.pending_review && (
                              <span
                                data-testid={`appt-pending-review-${appt.id}`}
                                className="inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-bold bg-orange-50 text-orange-700 border border-orange-200 whitespace-nowrap"
                              >
                                Pending Review
                              </span>
                            )}
                            {appt.token_number && (
                              <span className="px-1.5 py-0.5 rounded bg-[#042451] text-white font-mono text-[10px] font-bold whitespace-nowrap">
                                {appt.token_number}
                              </span>
                            )}
                          </div>
                        </td>
                        <td className="py-3 pl-2 text-right align-top">
                          <div
                            className="inline-flex items-center justify-end gap-1.5"
                            onClick={(e) => e.stopPropagation()}
                          >
                            {/* Call Patient visible on wide desktop (xl+), inside overflow menu on narrower viewports */}
                            {appt.status === 'scheduled' && (
                              <button
                                type="button"
                                onClick={() => setCallingAppointment(appt)}
                                className="hidden xl:inline-flex h-7 items-center gap-1 px-2.5 text-[11px] font-bold text-sky-700 bg-sky-50 hover:bg-sky-100 border border-sky-200 rounded-lg transition-colors cursor-pointer whitespace-nowrap"
                                title="Call patient regarding appointment"
                              >
                                <PhoneIcon className="w-3 h-3 text-[#009fe3]" />
                                <span>Call</span>
                              </button>
                            )}

                            {appt.status === 'no_show' && canManageQueue && (
                              <button
                                type="button"
                                disabled={isWriteLocked || busyActionId === appt.id}
                                onClick={() => handleRestoreNoShow(appt)}
                                className="h-7 inline-flex items-center px-2.5 text-[11px] font-bold text-emerald-700 bg-emerald-50 hover:bg-emerald-100 border border-emerald-200 rounded-lg transition-colors cursor-pointer whitespace-nowrap"
                                title="Restore No Show appointment back to Scheduled"
                              >
                                Restore
                              </button>
                            )}

                            {appt.status === 'scheduled' && canManageQueue ? (
                              <button
                                type="button"
                                disabled={isWriteLocked || isCheckingIn}
                                onClick={() => {
                                  if (isBillingEnabled && canCollectBilling) {
                                    setSelectedApptForCheckIn(appt);
                                    setSelectedPatient(appt.patient || null);
                                    setModalDoctorId(appt.doctor_id || '');
                                    setModalVisitType('walk_in');
                                    setIsEmergency(false);
                                    checkinIdempotencyKeyRef.current = crypto.randomUUID();
                                    const feePaise = summary?.fees?.consultationFeePaise || 30000;
                                    setTenderedRupees((feePaise / 100).toFixed(2));
                                    setIsFeeWaived(false);
                                    setWaiverReason('');
                                    setPaymentMethod('cash');
                                    setUpiRef('');
                                    setUpiVerified(false);
                                    setActiveModal('walk_in');
                                    loadCustomSchemaOnDemand('encounter');
                                  } else {
                                    handleCheckInAppointment(appt);
                                  }
                                }}
                                className="h-7 inline-flex items-center px-2.5 text-[11px] font-bold text-white bg-[#009fe3] hover:bg-[#008bc7] disabled:bg-slate-200 disabled:text-slate-400 rounded-lg transition-colors cursor-pointer whitespace-nowrap"
                              >
                                {isCheckingIn ? 'Checking in...' : 'Check In'}
                              </button>
                            ) : !hasOverflowActions && appt.status !== 'no_show' ? (
                              <span className="text-slate-300 font-bold">—</span>
                            ) : null}

                            {hasOverflowActions && (
                              <div className="relative">
                                <button
                                  type="button"
                                  aria-label="More appointment actions"
                                  data-testid={`appt-actions-menu-${appt.id}`}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    setOpenApptMenuId((prev) => (prev === appt.id ? null : appt.id));
                                  }}
                                  className="h-7 w-7 inline-flex items-center justify-center rounded-lg border border-slate-200 bg-white hover:bg-slate-100 text-slate-600 cursor-pointer"
                                  title="More actions"
                                >
                                  <svg className="w-3.5 h-3.5" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                                    <circle cx="12" cy="5" r="2" />
                                    <circle cx="12" cy="12" r="2" />
                                    <circle cx="12" cy="19" r="2" />
                                  </svg>
                                </button>
                                {openApptMenuId === appt.id && (
                                  <div
                                    className="absolute right-0 mt-1 w-40 rounded-xl bg-white border border-slate-200 shadow-lg py-1 z-30 text-left"
                                    onClick={(e) => e.stopPropagation()}
                                  >
                                    {appt.status === 'scheduled' && (
                                      <button
                                        type="button"
                                        onClick={() => {
                                          setOpenApptMenuId(null);
                                          setCallingAppointment(appt);
                                        }}
                                        className="xl:hidden w-full px-3 py-1.5 text-left text-xs font-semibold text-sky-700 hover:bg-sky-50 flex items-center gap-2 cursor-pointer"
                                      >
                                        <PhoneIcon className="w-3.5 h-3.5 text-[#009fe3]" />
                                        <span>Call</span>
                                      </button>
                                    )}
                                    {canReschedule && (
                                      <button
                                        type="button"
                                        disabled={isWriteLocked}
                                        onClick={() => {
                                          setOpenApptMenuId(null);
                                          openRescheduleModal(appt);
                                        }}
                                        className="w-full px-3 py-1.5 text-left text-xs font-semibold text-slate-700 hover:bg-slate-50 flex items-center gap-2 cursor-pointer disabled:opacity-50"
                                      >
                                        <PencilIcon className="w-3.5 h-3.5 text-slate-500" />
                                        <span>{appt.status === 'no_show' ? 'Rebook' : 'Reschedule'}</span>
                                      </button>
                                    )}
                                    {canShowNoShow && (
                                      <button
                                        type="button"
                                        disabled={isWriteLocked || busyActionId === appt.id}
                                        onClick={() => {
                                          setOpenApptMenuId(null);
                                          handleMarkNoShow(appt);
                                        }}
                                        className="w-full px-3 py-1.5 text-left text-xs font-semibold text-rose-700 hover:bg-rose-50 flex items-center gap-2 cursor-pointer disabled:opacity-50"
                                      >
                                        <span>No Show</span>
                                      </button>
                                    )}
                                  </div>
                                )}
                              </div>
                            )}
                          </div>
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        </div>
        </div>

        {/* Right Column (~40%): Unified Quick Actions Card + Live Waiting Queue */}
        <div className="flex flex-col gap-3.5 min-w-0">
          {/* Unified Quick Actions Card: 3 Action Buttons above 3 Token Indicators */}
          <div
            data-testid="reception-quick-actions-card"
            className="bg-white rounded-2xl border border-slate-200/80 shadow-2xs p-3 flex flex-col gap-2.5 min-w-0"
          >
            <div className="flex flex-wrap gap-1.5">
              <button
                type="button"
                disabled={!canRegisterPatient || isWriteLocked}
                onClick={() => router.push('/reception/patients?action=register')}
                className="flex-1 min-w-[96px] inline-flex items-center justify-center gap-1 px-2 py-1.5 rounded-xl bg-[#009fe3] hover:bg-[#008bc7] disabled:bg-slate-100 disabled:text-slate-400 text-white text-[11px] font-bold transition-colors cursor-pointer whitespace-nowrap"
              >
                <UserPlusIcon className="w-3.5 h-3.5 shrink-0" />
                <span>New Patient</span>
              </button>

              <button
                type="button"
                disabled={!canManageQueue || isWriteLocked}
                onClick={() => openModal('walk_in')}
                className="flex-1 min-w-[112px] inline-flex items-center justify-center gap-1 px-2 py-1.5 rounded-xl bg-amber-500 hover:bg-amber-600 disabled:bg-slate-100 disabled:text-slate-400 text-white text-[11px] font-bold transition-colors cursor-pointer whitespace-nowrap"
              >
                <UserCheckIcon className="w-3.5 h-3.5 shrink-0" />
                <span>Walk-in Check-in</span>
              </button>

              <button
                type="button"
                disabled={!canBookAppointment || isWriteLocked}
                onClick={() => openModal('book_appointment')}
                className="flex-1 min-w-[118px] inline-flex items-center justify-center gap-1 px-2 py-1.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 disabled:bg-slate-100 disabled:text-slate-400 text-white text-[11px] font-bold transition-colors cursor-pointer whitespace-nowrap"
              >
                <CalendarIcon className="w-3.5 h-3.5 shrink-0" />
                <span>Book Appointment</span>
              </button>
            </div>

            <div
              data-testid="reception-token-strip"
              className="bg-[#042451] text-white rounded-xl p-2 grid grid-cols-3 gap-1.5 items-center"
            >
              <div className="bg-white/10 rounded-lg px-2 py-1.5 border border-white/10 min-w-0">
                <span className="text-[9px] xl:text-[10px] font-bold uppercase tracking-tight xl:tracking-wider text-sky-200 block leading-tight">
                  Now Serving
                </span>
                <span className="text-sm xl:text-base font-black font-mono text-emerald-300 mt-0.5 block leading-tight">
                  {loading ? '—' : summary?.tokens?.nowServing || '—'}
                </span>
              </div>

              <div className="bg-white/10 rounded-lg px-2 py-1.5 border border-white/10 min-w-0">
                <span className="text-[9px] xl:text-[10px] font-bold uppercase tracking-tight xl:tracking-wider text-sky-200 block leading-tight">
                  Next Waiting
                </span>
                <span className="text-sm xl:text-base font-black font-mono text-amber-300 mt-0.5 block leading-tight">
                  {loading ? '—' : summary?.tokens?.nextWaiting || '—'}
                </span>
              </div>

              <div className="bg-white/10 rounded-lg px-2 py-1.5 border border-white/10 min-w-0">
                <span className="text-[9px] xl:text-[10px] font-bold uppercase tracking-tight xl:tracking-wider text-sky-200 block leading-tight">
                  Next New Token
                </span>
                <span className="text-sm xl:text-base font-black font-mono text-white mt-0.5 block leading-tight">
                  {loading ? '—' : summary?.tokens?.nextNewToken || 'T-001'}
                </span>
              </div>
            </div>
          </div>

          {/* Live Waiting Room & Token Queue */}
          <div data-testid="live-queue-panel" className="flex-1 bg-white rounded-2xl border border-slate-200/80 shadow-2xs p-3.5 flex flex-col min-w-0">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 pb-2.5 border-b border-slate-100 mb-2.5">
              <div>
                <h2 className="text-sm font-extrabold text-slate-900 tracking-tight">
                  Live Waiting Queue
                </h2>
              <p className="text-[11px] text-slate-400 font-medium">
                Ordered by daily branch token sequence
              </p>
            </div>
            <div className="flex items-center gap-2 flex-wrap">
              {/* Independent Queue Doctor Filter (Req 8) */}
              <select
                value={queueDoctorId}
                onChange={(e) => setQueueDoctorId(e.target.value)}
                aria-label="Filter queue by doctor"
                className="text-xs font-bold text-slate-700 bg-slate-50 px-2 py-1 rounded-lg border border-slate-200/80 focus:outline-hidden focus:border-[#009fe3]"
              >
                <option value="all">All Doctors</option>
                {doctors.map((doc) => (
                  <option key={doc.id} value={doc.id}>
                    {doc.full_name}
                  </option>
                ))}
              </select>

              {/* In-Table Queue Search (Issue 15) */}
              <div className="relative">
                <SearchIcon className="w-3 h-3 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2" />
                <input
                  type="text"
                  value={queueSearchQuery}
                  onChange={(e) => setQueueSearchQuery(e.target.value)}
                  placeholder="Filter queue..."
                  className="pl-7 pr-6 py-1 rounded-lg bg-slate-50 border border-slate-200/80 text-xs font-medium text-slate-800 placeholder-slate-400 focus:outline-hidden focus:bg-white focus:border-[#009fe3] w-24 sm:w-28 transition-all"
                />
                {queueSearchQuery && (
                  <button
                    type="button"
                    onClick={() => setQueueSearchQuery('')}
                    className="absolute right-1.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600 cursor-pointer"
                  >
                    <XIcon className="w-3 h-3" />
                  </button>
                )}
              </div>
              <span className="px-2 py-0.5 rounded-full bg-sky-50 text-[#009fe3] border border-sky-100 text-[11px] font-extrabold shrink-0">
                {filteredQueue.length} Tokens
              </span>
            </div>
          </div>

          <div className="space-y-2.5 max-h-[460px] overflow-y-auto pr-0.5">
            {loading ? (
              <div className="py-8 text-center text-xs text-slate-400 font-semibold">
                Loading live token queue...
              </div>
            ) : filteredQueue.length === 0 ? (
              <div className="py-8 text-center text-xs text-slate-400 font-medium">
                No patients in queue matching the filters.
              </div>
            ) : (
              filteredQueue.map((item) => (
                <div
                  key={item.id}
                  data-testid={`queue-card-${item.token_number}`}
                  data-queue-status={item.queue_status}
                  onClick={() => setSelectedRecordDetails({ type: 'queue', data: item })}
                  className={`p-3 rounded-xl border space-y-2 cursor-pointer transition-colors ${
                    item.queue_status === 'completed'
                      ? 'bg-emerald-50/80 hover:bg-emerald-50 border-emerald-300/80'
                      : 'bg-slate-50/80 hover:bg-slate-100/70 border-slate-200/70'
                  }`}
                  title="Click to view queue &amp; billing details"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="flex items-center gap-2 min-w-0">
                      <span className="px-2 py-0.5 rounded-lg bg-[#042451] text-white font-mono text-xs font-black shrink-0">
                        {item.token_number}
                      </span>
                      <div className="min-w-0">
                        <div className="text-xs font-extrabold text-slate-900 truncate">
                          {item.patient?.full_name || 'Patient'}
                        </div>
                        <div className="flex items-center gap-1.5 text-[10px] text-slate-500 font-semibold">
                          <span className="font-mono">{item.patient?.patient_code || '—'}</span>
                          <span>·</span>
                          <span className="capitalize">{item.visit_type.replace('_', '-')}</span>
                          {item.queue_status === 'waiting' && (
                            <>
                              <span>·</span>
                              <span className="text-amber-600 font-bold">
                                {formatWaitDuration(item.waiting_minutes)} wait
                              </span>
                            </>
                          )}
                        </div>
                      </div>
                    </div>

                    <span
                      className={`px-2 py-0.5 rounded-full text-[10px] font-bold border capitalize shrink-0 ${
                        item.queue_status === 'in_consultation'
                          ? 'bg-sky-50 text-[#009fe3] border-sky-200'
                          : item.queue_status === 'called'
                          ? 'bg-indigo-50 text-indigo-700 border-indigo-200'
                          : item.queue_status === 'completed'
                          ? 'bg-emerald-100 text-emerald-800 border-emerald-300'
                          : 'bg-amber-50 text-amber-700 border-amber-200'
                      }`}
                    >
                      {item.queue_status === 'completed' ? '✓ Completed' : item.queue_status.replace('_', ' ')}
                    </span>
                  </div>

                  {/* Billing status tag & receipt / charges buttons */}
                  {item.invoice_id && (
                    <div className="flex items-center gap-1.5 pt-0.5 flex-wrap">
                      {item.invoice_payment_status === 'paid' ? (
                        <span className="px-1.5 py-0.5 rounded-md bg-emerald-50 text-emerald-700 border border-emerald-200 text-[10px] font-bold">
                          ✓ Paid
                        </span>
                      ) : item.invoice_payment_status === 'waived' ? (
                        <span className="px-1.5 py-0.5 rounded-md bg-amber-50 text-amber-700 border border-amber-200 text-[10px] font-bold">
                          Waived
                        </span>
                      ) : (item.invoice_balance_paise ?? 0) > 0 ? (
                        <span className="px-1.5 py-0.5 rounded-md bg-rose-50 text-rose-700 border border-rose-200 text-[10px] font-bold">
                          Due: {formatPaiseToRupees(item.invoice_balance_paise || 0)}
                        </span>
                      ) : (
                        <span className="px-1.5 py-0.5 rounded-md bg-slate-100 text-slate-600 border border-slate-200 text-[10px] font-bold">
                          {item.invoice_payment_status}
                        </span>
                      )}

                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          setReceiptInitialFormat('thermal_80mm');
                          setReceiptInvoiceId(item.invoice_id!);
                        }}
                        className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md bg-white hover:bg-slate-100 border border-slate-200 text-[10px] font-bold text-slate-700 transition-colors cursor-pointer"
                        title="Print Receipt / Thermal Slip"
                      >
                        <ReceiptIcon className="w-3 h-3 text-[#009fe3]" />
                        <span>Receipt</span>
                      </button>

                      {canCollectBilling && !isWriteLocked && (
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            setChargesInvoice({
                              invoiceId: item.invoice_id!,
                              patientName: item.patient?.full_name || 'Patient',
                              tokenNumber: item.token_number,
                            });
                          }}
                          className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md bg-sky-50 hover:bg-sky-100 border border-sky-200 text-[10px] font-bold text-[#009fe3] transition-colors cursor-pointer"
                          title="Add Charges / Settle Balance"
                        >
                          <CreditCardIcon className="w-3 h-3 text-[#009fe3]" />
                          <span>+ Charges</span>
                        </button>
                      )}
                    </div>
                  )}

                  {/* Controlled Queue Status Actions (Issue 9: Styled Pills with Spinners, Issue 18: Call assistance) */}
                  {canManageQueue && item.queue_status !== 'completed' && (
                    <div className="flex items-center gap-1.5 pt-1 border-t border-slate-200/60 flex-wrap">
                      {item.queue_status === 'waiting' && (
                        <button
                          type="button"
                          disabled={
                            isWriteLocked || busyActionId === `queue:${item.id}:called`
                          }
                          onClick={(e) => {
                            e.stopPropagation();
                            handleQueueStatusChange(item.id, 'called');
                          }}
                          className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-sky-50 hover:bg-sky-100 border border-sky-200 disabled:opacity-50 text-sky-700 text-[11px] font-bold transition-colors cursor-pointer"
                        >
                          {busyActionId === `queue:${item.id}:called` ? (
                            <RefreshCwIcon className="w-3 h-3 animate-spin" />
                          ) : (
                            <PhoneIcon className="w-3 h-3 text-sky-600" />
                          )}
                          <span>Mark Called</span>
                        </button>
                      )}

                      {(item.queue_status === 'waiting' || item.queue_status === 'called') && (
                        <button
                          type="button"
                          disabled={
                            isWriteLocked ||
                            busyActionId === `queue:${item.id}:in_consultation`
                          }
                          onClick={(e) => {
                            e.stopPropagation();
                            handleQueueStatusChange(item.id, 'in_consultation');
                          }}
                          className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-indigo-50 hover:bg-indigo-100 border border-indigo-200 disabled:opacity-50 text-indigo-700 text-[11px] font-bold transition-colors cursor-pointer"
                        >
                          {busyActionId === `queue:${item.id}:in_consultation` ? (
                            <RefreshCwIcon className="w-3 h-3 animate-spin" />
                          ) : (
                            <StethoscopeIcon className="w-3 h-3 text-indigo-600" />
                          )}
                          <span>In Consultation</span>
                        </button>
                      )}

                      <button
                        type="button"
                        disabled={
                          isWriteLocked || busyActionId === `queue:${item.id}:completed`
                        }
                        onClick={(e) => {
                          e.stopPropagation();
                          handleQueueStatusChange(item.id, 'completed');
                        }}
                        className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-emerald-50 hover:bg-emerald-100 border border-emerald-200 disabled:opacity-50 text-emerald-700 text-[11px] font-bold transition-colors cursor-pointer"
                      >
                        {busyActionId === `queue:${item.id}:completed` ? (
                          <RefreshCwIcon className="w-3 h-3 animate-spin" />
                        ) : (
                          <CheckCircleIcon className="w-3 h-3 text-emerald-600" />
                        )}
                        <span>Complete</span>
                      </button>

                      {(item.queue_status === 'waiting' || item.queue_status === 'called') && (
                        <button
                          type="button"
                          disabled={
                            isWriteLocked || busyActionId === `queue:${item.id}:cancelled`
                          }
                          onClick={(e) => {
                            e.stopPropagation();
                            handleQueueStatusChange(item.id, 'cancelled');
                          }}
                          className="inline-flex items-center gap-1 px-2 py-1 rounded-lg bg-rose-50 hover:bg-rose-100 border border-rose-200 disabled:opacity-50 text-rose-600 text-[11px] font-bold transition-colors cursor-pointer ml-auto"
                        >
                          {busyActionId === `queue:${item.id}:cancelled` ? (
                            <RefreshCwIcon className="w-3 h-3 animate-spin" />
                          ) : (
                            <XIcon className="w-3 h-3 text-rose-500" />
                          )}
                          <span>Cancel</span>
                        </button>
                      )}
                    </div>
                  )}
                </div>
              ))
            )}
          </div>
        </div>
        </div>
      </div>

      {/* Shared Quick Action Modal (New Patient / Walk-in Check-in / Book Appointment) */}
      {activeModal && activeModal !== 'reschedule' && activeModal !== 'cancel_confirm' && (
        <ReceptionQuickActionModal
          mode={activeModal}
          doctors={doctors}
          clinicTimezone={clinicTimezone}
          schedule={summary?.schedule}
          appointments={appointments}
          cachedPatients={[
            ...appointments.map((a) => a.patient).filter((pt): pt is PatientSummary => Boolean(pt)),
            ...queue.map((q) => q.patient).filter((pt): pt is PatientSummary => Boolean(pt)),
          ]}
          fees={summary?.fees}
          serviceDate={summary?.serviceDate}
          selectedDate={selectedDate}
          nextNewToken={summary?.tokens?.nextNewToken || 'T-001'}
          initialPatient={selectedPatient}
          initialApptForCheckIn={selectedApptForCheckIn}
          onClose={() => {
            setActiveModal(null);
            setSelectedApptForCheckIn(null);
          }}
          onSuccess={({ message, chartLabelInvoiceId, checkinSuccessData: nextSuccess }) => {
            setActiveModal(null);
            setSelectedApptForCheckIn(null);
            invalidatePatientDirectoryCache();
            showToast('success', message);
            if (chartLabelInvoiceId) {
              setReceiptInitialFormat('chart_label');
              setReceiptInvoiceId(chartLabelInvoiceId);
            }
            if (nextSuccess) {
              setCheckinSuccessData(nextSuccess);
            }
            fetchDashboard(true);
          }}
        />
      )}

      {/* Reschedule Appointment Modal (Slot-Based) */}
      {activeModal === 'reschedule' && selectedApptForAction && (
        <div
          data-testid="reschedule-modal"
          className="fixed inset-0 z-50 flex items-end sm:items-center justify-center p-0 sm:p-4 bg-slate-900/40 backdrop-blur-xs font-sans"
        >
          <div className="bg-white h-[100dvh] sm:h-auto sm:max-h-[90dvh] sm:rounded-3xl max-w-2xl w-full shadow-2xl border-0 sm:border sm:border-slate-200 flex flex-col overflow-hidden">
            <div className="shrink-0 px-4 sm:px-6 py-3.5 border-b border-slate-100 flex items-center justify-between gap-3">
              <div>
                <h3 className="text-base font-extrabold text-slate-900">Reschedule Appointment</h3>
                <p className="text-[11px] text-slate-500 font-medium">
                  {selectedApptForAction.patient?.full_name}{' '}
                  <span className="font-mono text-[#009fe3]">
                    ({selectedApptForAction.patient?.patient_code})
                  </span>
                </p>
              </div>
              <button
                type="button"
                onClick={() => {
                  setActiveModal(null);
                  setIsEmergency(false);
                  setSelectedApptForAction(null);
                }}
                className="p-1.5 rounded-lg text-slate-400 hover:text-slate-700 hover:bg-slate-100 cursor-pointer"
              >
                <XIcon className="w-4 h-4" />
              </button>
            </div>

            <form onSubmit={handleRescheduleSubmit} className="flex-1 min-h-0 flex flex-col">
              <div className="flex-1 min-h-0 overflow-y-auto px-4 sm:px-6 py-4 space-y-3.5">
                {modalError && (
                  <div
                    role="alert"
                    className="p-2.5 rounded-xl bg-rose-50 border border-rose-200 text-rose-700 text-xs font-semibold"
                  >
                    {modalError}
                  </div>
                )}

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label className="block text-xs font-bold text-slate-700 mb-1">
                      New Appointment Date <span className="text-rose-500">*</span>
                    </label>
                    <input
                      type="date"
                      required
                      data-testid="reschedule-date-input"
                      value={rescheduleDate}
                      onChange={(e) => setRescheduleDate(e.target.value)}
                      className="w-full px-3 py-2 rounded-xl border border-slate-200 text-xs font-medium focus:outline-hidden focus:border-[#009fe3]"
                    />
                  </div>

                  <div>
                    <label className="block text-xs font-bold text-slate-700 mb-1">
                      Doctor (Optional)
                    </label>
                    <select
                      data-testid="reschedule-doctor-select"
                      value={rescheduleDoctorId}
                      onChange={(e) => setRescheduleDoctorId(e.target.value)}
                      className="w-full px-3 py-2 rounded-xl border border-slate-200 text-xs font-medium focus:outline-hidden focus:border-[#009fe3]"
                    >
                      <option value="">Unassigned / Any Doctor</option>
                      {doctors.map((d) => (
                        <option key={d.id} value={d.id}>
                          {d.full_name}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>

                <div className="space-y-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <label className="block text-xs font-bold text-slate-700">
                      Select New Time Slot <span className="text-rose-500">*</span>
                    </label>
                    <span
                      data-testid="reschedule-selected-slot-badge"
                      className={`text-[11px] font-bold px-2.5 py-0.5 rounded-md border ${
                        rescheduleTime
                          ? 'text-[#009fe3] bg-sky-50 border-sky-200'
                          : 'text-slate-400 bg-slate-50 border-slate-200'
                      }`}
                    >
                      Selected: {rescheduleTime || 'None'}
                    </span>
                  </div>

                  <div className="p-2.5 sm:p-3 bg-slate-50/80 rounded-xl border border-slate-200/80 space-y-3">
                    {rescheduleSlotsData.isClosed ? (
                      <div className="p-4 rounded-xl bg-amber-50/70 border border-amber-200/80 text-center space-y-1">
                        <h4 className="text-sm font-bold text-slate-800">Clinic Closed on this Day</h4>
                        <p className="text-xs text-amber-800 font-medium">
                          {rescheduleSlotsData.closedReason || 'The clinic is closed on this day.'}
                        </p>
                      </div>
                    ) : rescheduleSlotsData.shifts.length === 0 ? (
                      <div className="p-4 rounded-xl bg-slate-100 text-slate-500 text-xs text-center">
                        No shifts configured for this day.
                      </div>
                    ) : (
                      rescheduleSlotsData.shifts.map((shift: GeneratedShift, sIdx: number) => (
                        <div key={shift.name || sIdx} className="space-y-1.5">
                          <div className="flex flex-wrap items-center justify-between gap-1 text-[11px] font-extrabold text-slate-600">
                            <div className="flex items-center gap-1.5">
                              <span className="uppercase tracking-wider">{shift.name}</span>
                              <span className="text-slate-400 font-normal">({shift.displayHours})</span>
                            </div>
                            <span className="text-[10px] font-bold text-slate-500 bg-white px-2 py-0.5 rounded-md border border-slate-200">
                              {shift.availableSlotCount} free
                            </span>
                          </div>
                          <div className="grid grid-cols-3 min-[420px]:grid-cols-4 sm:grid-cols-6 gap-1.5">
                            {shift.slots.map((slot: GeneratedSlot) => {
                              const isDisabled = slot.isBooked || slot.overlapsBreak || slot.isPast;
                              const isSelected = rescheduleTime === slot.time;
                              return (
                                <button
                                  key={slot.time}
                                  type="button"
                                  disabled={isDisabled}
                                  onClick={() => setRescheduleTime(slot.time)}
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
                      ))
                    )}
                  </div>
                </div>

                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1">
                    Reason for Rescheduling (Optional)
                  </label>
                  <input
                    type="text"
                    placeholder="e.g. Patient requested morning slot"
                    value={actionReason}
                    onChange={(e) => setActionReason(e.target.value)}
                    className="w-full px-3 py-2 rounded-xl border border-slate-200 text-xs font-medium focus:outline-hidden focus:border-[#009fe3]"
                  />
                </div>
              </div>

              <div className="shrink-0 px-4 sm:px-6 py-3 border-t border-slate-100 bg-white flex items-center justify-end gap-2">
                <button
                  type="button"
                  onClick={() => {
                    setActiveModal(null);
                    setIsEmergency(false);
                    setSelectedApptForAction(null);
                  }}
                  className="px-4 py-2 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-bold cursor-pointer"
                >
                  Close
                </button>
                <button
                  type="submit"
                  disabled={modalSubmitting || isWriteLocked}
                  className="px-4 py-2 rounded-xl bg-[#009fe3] hover:bg-[#008bc7] disabled:bg-slate-200 disabled:text-slate-400 text-white text-xs font-bold cursor-pointer"
                >
                  {modalSubmitting ? 'Rescheduling...' : 'Confirm Reschedule'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Cancel Appointment Confirmation Modal */}
      {activeModal === 'cancel_confirm' && selectedApptForAction && (
        <div
          data-testid="cancel-confirm-modal"
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/40 backdrop-blur-xs font-sans"
        >
          <div className="bg-white rounded-3xl max-w-md w-full p-5 sm:p-6 shadow-2xl border border-slate-200">
            <div className="flex items-center justify-between pb-3 border-b border-slate-100 mb-3.5">
              <div className="flex items-center gap-2 text-rose-600">
                <AlertTriangleIcon className="w-5 h-5" />
                <h3 className="text-base font-extrabold text-slate-900">Cancel Appointment</h3>
              </div>
              <button
                type="button"
                onClick={() => {
                  setActiveModal(null);
        setIsEmergency(false);
                  setSelectedApptForAction(null);
                }}
                className="p-1.5 rounded-lg text-slate-400 hover:text-slate-700 hover:bg-slate-100 cursor-pointer"
              >
                <XIcon className="w-4 h-4" />
              </button>
            </div>

            {modalError && (
              <div className="p-2.5 rounded-xl bg-rose-50 border border-rose-200 text-rose-700 text-xs font-semibold mb-3">
                {modalError}
              </div>
            )}

            <form onSubmit={handleCancelSubmit} className="space-y-3">
              <p className="text-xs text-slate-600 leading-relaxed">
                Are you sure you want to cancel the scheduled appointment for{' '}
                <strong className="text-slate-900">
                  {selectedApptForAction.patient?.full_name}
                </strong>{' '}
                <span className="font-mono text-[#009fe3]">
                  ({selectedApptForAction.patient?.patient_code})
                </span>{' '}
                at{' '}
                <strong className="text-slate-900">
                  {formatTime(selectedApptForAction.scheduled_at)}
                </strong>
                ?
              </p>

              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1">
                  Cancellation Reason (Optional)
                </label>
                <input
                  type="text"
                  placeholder="e.g. Patient called to cancel / Unavailable"
                  value={actionReason}
                  onChange={(e) => setActionReason(e.target.value)}
                  className="w-full px-3 py-2 rounded-xl border border-slate-200 text-xs font-medium focus:outline-hidden focus:border-[#009fe3]"
                />
              </div>

              <div className="pt-3 border-t border-slate-100 flex items-center justify-end gap-2">
                <button
                  type="button"
                  onClick={() => {
                    setActiveModal(null);
        setIsEmergency(false);
                    setSelectedApptForAction(null);
                  }}
                  className="px-4 py-2 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-bold cursor-pointer"
                >
                  Keep Appointment
                </button>
                <button
                  type="submit"
                  disabled={modalSubmitting || isWriteLocked}
                  className="px-4 py-2 rounded-xl bg-rose-600 hover:bg-rose-700 disabled:bg-slate-200 disabled:text-slate-400 text-white text-xs font-bold cursor-pointer"
                >
                  {modalSubmitting ? 'Cancelling...' : 'Confirm Cancel'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Check-in Success & Print Dialog Modal */}
      {checkinSuccessData && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/40 backdrop-blur-xs font-sans">
          <div className="bg-white rounded-3xl max-w-sm w-full p-6 shadow-2xl border border-slate-200 text-center space-y-4">
            <div className="w-12 h-12 rounded-2xl bg-emerald-50 text-emerald-600 flex items-center justify-center mx-auto border border-emerald-100">
              <CheckCircleIcon className="w-6 h-6" />
            </div>
            <div>
              <span className="text-[10px] font-extrabold uppercase tracking-wider text-slate-400">
                Token Issued
              </span>
              <div className="text-3xl font-black font-mono text-slate-900 mt-0.5">
                {checkinSuccessData.tokenNumber}
              </div>
              <p className="text-xs font-bold text-slate-700 mt-1">
                {checkinSuccessData.patientName}{' '}
                <span className="font-mono text-[#009fe3]">
                  ({checkinSuccessData.patientCode})
                </span>
              </p>
            </div>

            <div className="p-3 rounded-2xl bg-slate-50 border border-slate-100 text-left text-xs space-y-1.5">
              <div className="flex items-center justify-between">
                <span className="text-slate-500 font-medium">Invoice No</span>
                <span className="font-mono font-bold text-slate-800">
                  {checkinSuccessData.invoiceNumber}
                </span>
              </div>
              <div className="flex items-center justify-between">
                <span className="text-slate-500 font-medium">Consultation Fee</span>
                <span className="font-bold text-slate-800">
                  {checkinSuccessData.isWaived
                    ? 'Waived (₹0.00)'
                    : formatPaiseToRupees(checkinSuccessData.feePaise)}
                </span>
              </div>
              {checkinSuccessData.changePaise > 0 && (
                <div className="flex items-center justify-between pt-1 border-t border-slate-200 text-emerald-700 font-bold">
                  <span>Change Returned</span>
                  <span>{formatPaiseToRupees(checkinSuccessData.changePaise)}</span>
                </div>
              )}
            </div>

            <div className="grid grid-cols-2 gap-2 pt-2">
              <button
                type="button"
                onClick={() => {
                  const invId = checkinSuccessData.invoiceId;
                  setCheckinSuccessData(null);
                  setReceiptInitialFormat('thermal_80mm');
                  setReceiptInvoiceId(invId);
                }}
                className="inline-flex items-center justify-center gap-1.5 px-3 py-2.5 rounded-xl bg-slate-900 hover:bg-slate-800 text-white text-xs font-bold transition-colors cursor-pointer"
              >
                <ReceiptIcon className="w-4 h-4 text-sky-400" />
                <span>Print Slip</span>
              </button>

              <button
                type="button"
                onClick={() => setCheckinSuccessData(null)}
                className="px-3 py-2.5 rounded-xl bg-[#009fe3] hover:bg-[#008bc7] text-white text-xs font-bold transition-colors cursor-pointer"
              >
                Done
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Patient & Visit Detail View Modal (Adaptive Horizontal) */}
      {selectedRecordDetails && (() => {
        const internalKeys = new Set([
          'call_history',
          'last_call_outcome',
          'last_call_note',
          'last_called_at',
          'last_call_at',
          'last_transition_at',
          'last_transition_from',
          'last_transition_by',
          'last_transition_reason',
          'last_correction',
          'correction_history',
          'stage_correction_history',
          'cancel_reason',
          'cancelled_at',
          'cancelled_by',
          'cancelled_by_user_id',
        ]);
        const hasVisibleCustomFields = Object.keys(
          selectedRecordDetails.data.custom_fields || {}
        ).some((k) => !internalKeys.has(k));
        const hasRightColumn =
          selectedRecordDetails.type === 'appointment' || hasVisibleCustomFields;

        return (
        <div
          data-testid="record-details-modal"
          role="dialog"
          aria-modal="true"
          className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-4 bg-slate-900/45 backdrop-blur-xs font-sans"
          onClick={() => setSelectedRecordDetails(null)}
        >
          <div
            className={`bg-white rounded-3xl ${
              hasRightColumn ? 'max-w-4xl' : 'max-w-2xl'
            } w-full shadow-2xl border border-slate-200 flex flex-col max-h-[90vh] overflow-hidden`}
            onClick={(e) => e.stopPropagation()}
          >
            {/* Sticky Header */}
            <div className="flex items-center justify-between px-5 sm:px-6 py-4 border-b border-slate-100 shrink-0 bg-white">
              <div className="flex items-center gap-2.5 min-w-0">
                <div className="w-9 h-9 rounded-xl bg-sky-50 text-[#009fe3] flex items-center justify-center border border-sky-100 shrink-0">
                  {selectedRecordDetails.type === 'queue' ? (
                    <ClockIcon className="w-4 h-4" />
                  ) : (
                    <CalendarIcon className="w-4 h-4" />
                  )}
                </div>
                <div className="min-w-0">
                  <h3 className="text-base font-extrabold text-slate-900 truncate">
                    {selectedRecordDetails.type === 'queue'
                      ? `Token Details · ${selectedRecordDetails.data.token_number}`
                      : 'Appointment Details'}
                  </h3>
                  <p className="text-[11px] text-slate-500 font-medium truncate">
                    {activeBranch?.name || 'Active Branch'}
                  </p>
                </div>
              </div>
              <button
                type="button"
                aria-label="Close details modal"
                onClick={() => setSelectedRecordDetails(null)}
                className="p-1.5 rounded-lg text-slate-400 hover:text-slate-700 hover:bg-slate-100 cursor-pointer shrink-0"
              >
                <XIcon className="w-4 h-4" />
              </button>
            </div>

            {/* Scrollable Adaptive Body */}
            <div className="p-5 sm:p-6 overflow-y-auto flex-1">
              <div
                className={
                  hasRightColumn
                    ? 'grid grid-cols-1 md:grid-cols-12 gap-5'
                    : 'space-y-4'
                }
              >
                {/* Left Column: Patient, Schedule/Visit & Billing */}
                <div className={hasRightColumn ? 'md:col-span-6 space-y-4' : 'space-y-4'}>
                  {/* Patient Demographics Card */}
                  <div className="p-4 rounded-2xl bg-slate-50 border border-slate-200/80 space-y-2.5">
                    <div className="text-[11px] font-extrabold text-slate-400 uppercase tracking-wider">
                      Patient Information
                    </div>
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <div className="text-sm font-extrabold text-slate-900 truncate">
                          {selectedRecordDetails.data.patient?.full_name || 'Patient'}
                        </div>
                        <div className="text-xs text-slate-500 font-medium mt-0.5">
                          {selectedRecordDetails.data.patient?.mobile ? (
                            <a
                              href={`tel:${selectedRecordDetails.data.patient.mobile}`}
                              className="text-[#009fe3] hover:underline font-bold inline-flex items-center gap-1"
                            >
                              <PhoneIcon className="w-3 h-3" />
                              <span>{selectedRecordDetails.data.patient.mobile}</span>
                            </a>
                          ) : (
                            'No mobile registered'
                          )}
                          {selectedRecordDetails.data.patient?.gender &&
                            ` · ${formatRecordStatusLabel(selectedRecordDetails.data.patient.gender)}`}
                        </div>
                      </div>
                      <span className="px-2.5 py-0.5 rounded-lg bg-white border border-slate-200 text-[#009fe3] font-mono text-xs font-bold shadow-2xs shrink-0">
                        {selectedRecordDetails.data.patient?.patient_code || '—'}
                      </span>
                    </div>
                  </div>

                  {/* Visit / Scheduling Info */}
                  <div className="p-4 rounded-2xl bg-slate-50 border border-slate-200/80 space-y-2.5">
                    <div className="text-[11px] font-extrabold text-slate-400 uppercase tracking-wider">
                      {selectedRecordDetails.type === 'queue'
                        ? 'Queue & Visit Info'
                        : 'Schedule Information'}
                    </div>
                    <div className="grid grid-cols-2 gap-3 text-xs">
                      <div>
                        <span className="text-slate-400 font-medium block">Doctor</span>
                        <span className="font-bold text-slate-800">
                          {selectedRecordDetails.data.doctor_name ||
                            selectedRecordDetails.data.doctor?.full_name ||
                            'Unassigned / Any Doctor'}
                        </span>
                      </div>
                      <div>
                        <span className="text-slate-400 font-medium block">Status</span>
                        <span className="font-bold text-slate-800">
                          {formatRecordStatusLabel(
                            selectedRecordDetails.data.queue_status ||
                              selectedRecordDetails.data.status
                          )}
                        </span>
                      </div>
                      <div>
                        <span className="text-slate-400 font-medium block">
                          {selectedRecordDetails.type === 'queue'
                            ? 'Checked In'
                            : 'Scheduled Time'}
                        </span>
                        <span className="font-bold text-slate-800">
                          {formatClinicDateTime(
                            selectedRecordDetails.data.checked_in_at ||
                              selectedRecordDetails.data.scheduled_at,
                            clinicTimezone
                          )}
                        </span>
                      </div>
                      {selectedRecordDetails.type === 'queue' ? (
                        <div>
                          <span className="text-slate-400 font-medium block">Visit Type</span>
                          <span className="font-bold text-slate-800">
                            {formatRecordStatusLabel(
                              selectedRecordDetails.data.visit_type || 'walk_in'
                            )}
                          </span>
                        </div>
                      ) : (
                        <div>
                          <span className="text-slate-400 font-medium block">Duration</span>
                          <span className="font-bold text-slate-800">
                            {selectedRecordDetails.data.duration_minutes
                              ? `${selectedRecordDetails.data.duration_minutes} mins`
                              : 'Standard Slot'}
                          </span>
                        </div>
                      )}
                    </div>
                  </div>

                  {/* Financial & Billing Summary (if queue item with invoice) */}
                  {selectedRecordDetails.type === 'queue' &&
                    selectedRecordDetails.data.invoice_id && (
                      <div className="p-4 rounded-2xl bg-sky-50/70 border border-sky-200/80 space-y-2.5">
                        <div className="flex items-center justify-between gap-2">
                          <div className="text-[11px] font-extrabold text-sky-900 uppercase tracking-wider">
                            Billing &amp; Payment
                          </div>
                          <span className="font-mono text-xs font-bold text-sky-900">
                            {selectedRecordDetails.data.invoice_number}
                          </span>
                        </div>
                        <div className="grid grid-cols-2 gap-2.5 text-xs pt-1">
                          <div>
                            <span className="text-slate-500 font-medium block">Payment Status</span>
                            <span className="font-bold text-slate-900">
                              {formatPaymentStatusLabel(
                                selectedRecordDetails.data.invoice_payment_status
                              )}
                            </span>
                          </div>
                          <div>
                            <span className="text-slate-500 font-medium block">Balance Due</span>
                            <span
                              className={`font-bold font-mono ${
                                (selectedRecordDetails.data.invoice_balance_paise || 0) > 0
                                  ? 'text-rose-600'
                                  : 'text-emerald-700'
                              }`}
                            >
                              {formatPaiseToRupees(
                                selectedRecordDetails.data.invoice_balance_paise || 0
                              )}
                            </span>
                          </div>
                        </div>

                        <div className="pt-2 flex flex-wrap items-center gap-2">
                          <button
                            type="button"
                            onClick={() => {
                              const invId = selectedRecordDetails.data.invoice_id;
                              setSelectedRecordDetails(null);
                              setReceiptInitialFormat('thermal_80mm');
                              setReceiptInvoiceId(invId);
                            }}
                            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-white hover:bg-slate-50 border border-slate-200 text-xs font-bold text-slate-800 transition-colors cursor-pointer shadow-2xs"
                          >
                            <ReceiptIcon className="w-3.5 h-3.5 text-[#009fe3]" />
                            <span>Print Receipt</span>
                          </button>

                          {canCollectBilling && !isWriteLocked && (
                            <button
                              type="button"
                              onClick={() => {
                                const rec = selectedRecordDetails.data;
                                setSelectedRecordDetails(null);
                                setChargesInvoice({
                                  invoiceId: rec.invoice_id,
                                  patientName: rec.patient?.full_name || 'Patient',
                                  tokenNumber: rec.token_number,
                                });
                              }}
                              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-sky-600 hover:bg-sky-700 text-white text-xs font-bold transition-colors cursor-pointer shadow-2xs"
                            >
                              <CreditCardIcon className="w-3.5 h-3.5" />
                              <span>+ Add Charges</span>
                            </button>
                          )}
                        </div>
                      </div>
                    )}
                </div>

                {/* Right Column: Historical Custom Fields & Call Log */}
                {hasRightColumn && (
                <div className="md:col-span-6 space-y-4">
                  {/* Schema-Aware Historical Dynamic Fields Display */}
                  {hasVisibleCustomFields && (
                    <HistoricalFieldsDisplay
                      customFields={selectedRecordDetails.data.custom_fields}
                      formVersionId={selectedRecordDetails.data.form_version_id}
                      entityType={
                        selectedRecordDetails.type === 'queue' ? 'encounter' : 'appointment'
                      }
                      clinicId={activeBranch?.id}
                      getAccessToken={getAccessToken}
                    />
                  )}

                  {/* Call History Card */}
                  {selectedRecordDetails.type === 'appointment' && (
                    <div className="p-4 rounded-2xl bg-amber-50/60 border border-amber-200 space-y-2.5">
                      <div className="flex items-center justify-between gap-2">
                        <div className="text-[11px] font-extrabold text-amber-900 uppercase tracking-wider flex items-center gap-1.5">
                          <PhoneIcon className="w-3.5 h-3.5 text-amber-700" />
                          <span>Call Log &amp; Follow-up</span>
                        </div>
                        {selectedRecordDetails.data.custom_fields?.last_call_outcome && (
                          <span
                            className={`px-2 py-0.5 rounded-full text-[10px] font-extrabold border ${getCallOutcomeBadgeClass(
                              selectedRecordDetails.data.custom_fields.last_call_outcome
                            )}`}
                          >
                            {formatCallOutcomeLabel(
                              selectedRecordDetails.data.custom_fields.last_call_outcome
                            )}
                          </span>
                        )}
                      </div>
                      {selectedRecordDetails.data.custom_fields?.call_history &&
                      Array.isArray(selectedRecordDetails.data.custom_fields.call_history) &&
                      selectedRecordDetails.data.custom_fields.call_history.length > 0 ? (
                        <div className="space-y-1.5 pt-1 max-h-48 overflow-y-auto pr-0.5">
                          {selectedRecordDetails.data.custom_fields.call_history
                            .slice(-5)
                            .reverse()
                            .map((call: any, idx: number) => (
                              <div
                                key={idx}
                                className="p-2.5 rounded-xl bg-white border border-amber-100 text-xs text-slate-700"
                              >
                                <div className="flex items-center justify-between gap-2 font-bold text-[11px]">
                                  <span className="text-amber-900">
                                    {formatCallOutcomeLabel(call.outcome)}
                                  </span>
                                  <span className="text-slate-400 text-[10px] shrink-0">
                                    {formatClinicDateTime(call.called_at, clinicTimezone)}
                                  </span>
                                </div>
                                {call.notes && (
                                  <p className="text-slate-600 text-[11px] mt-0.5 italic">
                                    &ldquo;{call.notes}&rdquo;
                                  </p>
                                )}
                              </div>
                            ))}
                        </div>
                      ) : selectedRecordDetails.data.custom_fields?.last_call_outcome ? (
                        <div className="p-2.5 rounded-xl bg-white border border-amber-100 text-xs text-slate-700">
                          <div className="flex items-center justify-between gap-2 font-bold text-[11px]">
                            <span className="text-amber-900">
                              {formatCallOutcomeLabel(
                                selectedRecordDetails.data.custom_fields.last_call_outcome
                              )}
                            </span>
                            <span className="text-slate-400 text-[10px] shrink-0">
                              {formatClinicDateTime(
                                selectedRecordDetails.data.custom_fields.last_called_at ||
                                  selectedRecordDetails.data.custom_fields.last_call_at,
                                clinicTimezone
                              )}
                            </span>
                          </div>
                          {selectedRecordDetails.data.custom_fields?.last_call_note && (
                            <p className="text-slate-600 text-[11px] mt-0.5 italic">
                              &ldquo;{selectedRecordDetails.data.custom_fields.last_call_note}&rdquo;
                            </p>
                          )}
                        </div>
                      ) : (
                        <p className="text-xs text-slate-500 italic">
                          No previous calls logged for this appointment.
                        </p>
                      )}
                      {selectedRecordDetails.data.status === 'scheduled' && (
                        <div className="pt-1 flex justify-end">
                          <button
                            type="button"
                            onClick={() => {
                              const appt = selectedRecordDetails.data;
                              setSelectedRecordDetails(null);
                              setCallingAppointment(appt);
                            }}
                            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-amber-600 hover:bg-amber-700 text-white text-xs font-bold transition-colors cursor-pointer shadow-2xs"
                          >
                            <PhoneIcon className="w-3.5 h-3.5" />
                            <span>Log Call Outcome</span>
                          </button>
                        </div>
                      )}
                    </div>
                  )}
                </div>
                )}
              </div>
            </div>

            {/* Sticky Footer */}
            <div className="px-5 sm:px-6 py-3.5 border-t border-slate-100 bg-slate-50/70 flex items-center justify-end gap-2 shrink-0">
              <button
                type="button"
                onClick={() => setSelectedRecordDetails(null)}
                className="px-4 py-2 rounded-xl bg-white border border-slate-200 hover:bg-slate-100 text-slate-700 text-xs font-bold cursor-pointer"
              >
                Close
              </button>
            </div>
          </div>
        </div>
        );
      })()}

      {/* Call Assistance Modal (Horizontal Two-Column) */}
      <CallPatientModal
        target={
          callingAppointment
            ? {
                mode: 'appointment',
                appointmentId: callingAppointment.id,
                scheduledAt: callingAppointment.scheduled_at,
                doctorName: callingAppointment.doctor_name,
                patient: callingAppointment.patient,
                lastCallOutcome:
                  typeof callingAppointment.custom_fields?.last_call_outcome === 'string'
                    ? callingAppointment.custom_fields.last_call_outcome
                    : null,
                lastCallNote:
                  typeof callingAppointment.custom_fields?.last_call_note === 'string'
                    ? callingAppointment.custom_fields.last_call_note
                    : null,
                lastCalledAt:
                  typeof callingAppointment.custom_fields?.last_called_at === 'string'
                    ? callingAppointment.custom_fields.last_called_at
                    : null,
                callHistory: Array.isArray(callingAppointment.custom_fields?.call_history)
                  ? callingAppointment.custom_fields.call_history
                  : [],
              }
            : null
        }
        clinicId={activeBranch?.id}
        timezone={clinicTimezone}
        isWriteLocked={isWriteLocked}
        getAccessToken={getAccessToken}
        onClose={() => setCallingAppointment(null)}
        onSuccess={({ appointmentId, outcome, notes, calledAt }) => {
          showToast('success', `Call outcome logged: ${formatCallOutcomeLabel(outcome)}`);
          if (!appointmentId) return;
          setAppointments((prev) =>
            prev.map((a) => {
              if (a.id !== appointmentId) return a;
              const existingHistory = Array.isArray(a.custom_fields?.call_history)
                ? a.custom_fields.call_history
                : [];
              return {
                ...a,
                custom_fields: {
                  ...(a.custom_fields || {}),
                  last_call_outcome: outcome,
                  last_call_note: notes,
                  last_called_at: calledAt,
                  call_history: [
                    ...existingHistory,
                    {
                      outcome,
                      notes,
                      called_at: calledAt,
                    },
                  ],
                },
              };
            })
          );
        }}
        onError={(msg) => showToast('error', msg)}
      />

      {/* Add Charges / Settle Modal */}
      {chargesInvoice && (
        <AddChargesModal
          invoiceId={chargesInvoice.invoiceId}
          patientName={chargesInvoice.patientName}
          tokenNumber={chargesInvoice.tokenNumber}
          clinicId={activeBranch?.id || ''}
          authToken={lastKnownTokenRef.current}
          canCollectBilling={canCollectBilling}
          isWriteLocked={isWriteLocked}
          categories={summary?.fees?.billingChargeCategories}
          onChargeAdded={() => {
            fetchDashboard(true);
          }}
          onOpenReceipt={(invId) => {
            setChargesInvoice(null);
            setReceiptInitialFormat('thermal_80mm');
            setReceiptInvoiceId(invId);
            fetchDashboard(true);
          }}
          onClose={() => setChargesInvoice(null)}
          onSuccess={() => {
            showToast('success', `Billing updated for ${chargesInvoice.patientName}`);
            setChargesInvoice(null);
            fetchDashboard(true);
          }}
        />
      )}

      {/* 80mm Thermal, A4 Receipt & Patient Chart Label Modal */}
      {receiptInvoiceId && (
        <ReceiptModal
          key={`${receiptInvoiceId}-${receiptInitialFormat}`}
          invoiceId={receiptInvoiceId}
          clinicId={activeBranch?.id}
          initialFormat={receiptInitialFormat}
          token={lastKnownTokenRef.current}
          onClose={() => {
            setReceiptInvoiceId(null);
            setReceiptInitialFormat('thermal_80mm');
          }}
        />
      )}
    </div>
  );
}
