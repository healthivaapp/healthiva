'use client';

import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { useSearchParams, useRouter } from 'next/navigation';
import { getSupabaseClient } from '@healthiva/supabase';
import { useBranch } from '../../context/branch-context';
import { DynamicFormRenderer } from '../forms/dynamic-form-renderer';
import { HistoricalFieldsDisplay } from '../forms/historical-fields-display';
import { ResolvedFieldSchema } from '@/lib/services/form-service';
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
import { formatPaiseToRupees, calculateCashChange, type ReceiptFormat } from '@/lib/services/billing-service';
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
  const [callOutcome, setCallOutcome] = useState<string>('confirmed_on_way');
  const [callNoteText, setCallNoteText] = useState<string>('');
  const [submittingCallAction, setSubmittingCallAction] = useState<boolean>(false);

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
  const [modalPatientResults, setModalPatientResults] = useState<PatientSummary[]>([]);
  const [modalDoctorId, setModalDoctorId] = useState<string>('');
  const [modalVisitType, setModalVisitType] = useState<'walk_in' | 'follow_up'>('walk_in');
  const [isEmergency, setIsEmergency] = useState<boolean>(false);
  const [modalScheduledTime, setModalScheduledTime] = useState<string>('10:00');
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

  // Centralized Modal Scroll Lock (Req 11: Prevent Background Scrolling)
  useEffect(() => {
    const isModalOpen = Boolean(
      activeModal ||
      chargesInvoice ||
      receiptInvoiceId ||
      selectedRecordDetails ||
      callingAppointment
    );
    if (isModalOpen) {
      const originalOverflow = document.body.style.overflow;
      document.body.style.overflow = 'hidden';
      return () => {
        document.body.style.overflow = originalOverflow;
      };
    }
  }, [activeModal, chargesInvoice, receiptInvoiceId, selectedRecordDetails, callingAppointment]);

  // Reschedule & Cancellation states
  const [selectedApptForAction, setSelectedApptForAction] = useState<DashboardAppointment | null>(null);
  const [rescheduleDate, setRescheduleDate] = useState<string>('');
  const [rescheduleTime, setRescheduleTime] = useState<string>('10:00');
  const [rescheduleDoctorId, setRescheduleDoctorId] = useState<string>('');
  const [actionReason, setActionReason] = useState<string>('');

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

  // Load operational dashboard data for active branch
  const fetchDashboard = useCallback(
    async (isSilent = false) => {
      if (!activeBranch?.id) {
        setLoading(false);
        return;
      }

      if (isSilent) {
        setRefreshing(true);
      } else {
        setLoading(true);
      }
      setErrorMsg(null);

      try {
        const token = await getAccessToken();
        if (!token) {
          setLoading(false);
          setRefreshing(false);
          setErrorMsg('Authentication session unavailable. Please refresh the page or log in again.');
          return;
        }

        const params = new URLSearchParams({
          clinic_id: activeBranch.id,
          service_date: selectedDate,
        });

        const res = await fetch(`/api/reception/dashboard?${params.toString()}`, {
          headers: { Authorization: `Bearer ${token}` },
        });
        const payload = await res.json();

        if (!res.ok || !payload.success) {
          setErrorMsg(payload.error || 'Unable to load reception dashboard.');
        } else if (payload.data) {
          setSummary(payload.data.summary);
          setAppointments(payload.data.appointments || []);
          setQueue(payload.data.queue || []);
          setDoctors(payload.data.doctors || []);
        }
      } catch (err: any) {
        setErrorMsg(err?.message || 'Network error loading reception dashboard.');
      } finally {
        setLoading(false);
        setRefreshing(false);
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

  // Debounced Patient Search (Mobile / Patient Code / Name)
  useEffect(() => {
    const clean = searchQuery.trim();
    if (!clean || !activeBranch?.id) {
      setSearchResults([]);
      setSearching(false);
      return;
    }

    const timer = setTimeout(async () => {
      setSearching(true);
      try {
        const token = await getAccessToken();
        if (!token) return;
        const params = new URLSearchParams({
          clinic_id: activeBranch.id,
          mode: 'search',
          q: clean,
          limit: '10',
        });
        const res = await fetch(`/api/reception/dashboard?${params.toString()}`, {
          headers: { Authorization: `Bearer ${token}` },
        });
        const payload = await res.json();
        if (res.ok && payload.success) {
          setSearchResults(payload.data || []);
          setSearchOpen(true);
        }
      } catch {
        // Ignore transient search errors
      } finally {
        setSearching(false);
      }
    }, 250);

    return () => clearTimeout(timer);
  }, [searchQuery, activeBranch?.id, getAccessToken]);

  // Modal patient lookup with instant 0ms in-memory cache + debounced server fetch + spinner (Req 4)
  useEffect(() => {
    const clean = modalPatientQuery.trim();
    if (!clean || !activeBranch?.id || !activeModal || activeModal === 'new_patient') {
      setModalPatientResults([]);
      setModalSearching(false);
      return;
    }

    const cleanLower = clean.toLowerCase();

    // 1. Instant 0ms In-Memory Cache Lookup from active appointments & queue
    const localMatches: PatientSummary[] = [];
    const seenPatientIds = new Set<string>();

    for (const appt of appointments) {
      if (appt.patient && !seenPatientIds.has(appt.patient.id)) {
        const name = (appt.patient.full_name || '').toLowerCase();
        const code = (appt.patient.patient_code || '').toLowerCase();
        const mobile = appt.patient.mobile || '';
        if (name.includes(cleanLower) || code.includes(cleanLower) || mobile.includes(clean)) {
          seenPatientIds.add(appt.patient.id);
          localMatches.push(appt.patient as any);
        }
      }
    }

    for (const q of queue) {
      if (q.patient && !seenPatientIds.has(q.patient.id)) {
        const name = (q.patient.full_name || '').toLowerCase();
        const code = (q.patient.patient_code || '').toLowerCase();
        const mobile = q.patient.mobile || '';
        if (name.includes(cleanLower) || code.includes(cleanLower) || mobile.includes(clean)) {
          seenPatientIds.add(q.patient.id);
          localMatches.push(q.patient as any);
        }
      }
    }

    if (localMatches.length > 0) {
      setModalPatientResults(localMatches);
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
          q: clean,
          limit: '8',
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
  }, [modalPatientQuery, activeBranch?.id, activeModal, appointments, queue, getAccessToken]);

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
      setModalPatientResults([]);
      setModalDoctorId(doctors[0]?.id || '');
      setModalVisitType('walk_in');
      setIsEmergency(false);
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
    const timePart = localParts ? localParts.time : '10:00';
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
      setModalError('Date and time are required.');
      return;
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
        const clinicNow = getClinicNow(clinicTimezone);
        const baseDate = modalApptDate || selectedDate || summary?.serviceDate || clinicNow.date;

        // Validate past appointment times for today in clinic timezone
        if (baseDate === clinicNow.date && modalScheduledTime) {
          const [appHour, appMin] = modalScheduledTime.split(':').map(Number);
          if (appHour < clinicNow.hour || (appHour === clinicNow.hour && appMin < clinicNow.minute)) {
            setModalError('Cannot book appointment in the past. Please select an upcoming time slot.');
            setModalSubmitting(false);
            return;
          }
        }

        const scheduledIso = convertLocalToUtc(baseDate, modalScheduledTime || '10:00', clinicTimezone);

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

      {/* Unified Operational Toolbar: Live Token Queue & Appointments (Req 6 & 7) */}
      <div className="bg-white rounded-2xl border border-slate-200/80 shadow-2xs p-3.5 flex flex-col xl:flex-row items-stretch xl:items-center justify-between gap-3">
        {/* Patient Lookup Input (Mobile / Patient Code / Name) */}
        <div className="relative flex-1" ref={searchContainerRef}>
          <SearchIcon className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2" />
          <input
            type="text"
            value={searchQuery}
            onFocus={() => searchResults.length > 0 && setSearchOpen(true)}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Quick patient lookup by 10-digit mobile, PT-000001 code, or full name..."
            className="w-full pl-9 pr-8 py-2 rounded-xl bg-slate-50 border border-slate-200/80 text-xs font-semibold text-slate-800 placeholder-slate-400 focus:outline-hidden focus:bg-white focus:border-[#009fe3] focus:ring-2 focus:ring-sky-100 transition-all"
          />
          {searchQuery && (
            <button
              type="button"
              onClick={() => {
                setSearchQuery('');
                setSearchResults([]);
                setSearchOpen(false);
              }}
              className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600 cursor-pointer"
            >
              <XIcon className="w-3.5 h-3.5" />
            </button>
          )}

          {/* Compact Search Results Dropdown */}
          {searchOpen && (searchQuery.trim().length > 0 || searching) && (
            <div className="absolute left-0 right-0 mt-1.5 bg-white rounded-2xl border border-slate-200 shadow-xl z-30 max-h-72 overflow-y-auto divide-y divide-slate-100">
              {searching ? (
                <div className="p-3.5 text-xs text-slate-500 font-semibold text-center">
                  Searching clinic patients...
                </div>
              ) : searchResults.length === 0 ? (
                <div className="p-3.5 flex items-center justify-between text-xs text-slate-500">
                  <span>No matching patient found for &ldquo;{searchQuery}&rdquo;.</span>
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
                      className="px-2.5 py-1 rounded-lg bg-[#009fe3] text-white font-bold text-[11px] cursor-pointer"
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
                        <span className="px-1.5 py-0.5 rounded bg-sky-50 text-[#009fe3] border border-sky-200/70 font-mono text-[10px] font-bold">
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
        </div>

        {/* Date Filter, Refresh & Quick Actions (Req 6 & 7: Relocated to Toolbar) */}
        <div className="flex items-center gap-2 flex-wrap shrink-0">
          {/* Interactive Date Picker with Loading Feedback */}
          <div className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl bg-slate-50 border border-slate-200/80 text-xs font-bold text-slate-700 hover:bg-slate-100 transition-colors">
            <CalendarIcon className="w-3.5 h-3.5 text-[#009fe3] shrink-0" />
            <input
              type="date"
              value={selectedDate}
              onChange={(e) => setSelectedDate(e.target.value)}
              className="bg-transparent border-none text-xs font-bold text-slate-700 focus:outline-hidden cursor-pointer"
              title="Change Service Date"
            />
            {loading && (
              <RefreshCwIcon data-testid="date-loading-spinner" className="w-3 h-3 text-[#009fe3] animate-spin shrink-0" />
            )}
            {selectedDate !== new Date().toISOString().split('T')[0] && (
              <button
                type="button"
                onClick={() => setSelectedDate(new Date().toISOString().split('T')[0])}
                className="px-1.5 py-0.5 text-[10px] bg-sky-100 text-[#009fe3] rounded hover:bg-sky-200 font-bold ml-0.5 cursor-pointer transition-colors"
                title="Reset to Today"
              >
                Today
              </button>
            )}
          </div>

          <button
            type="button"
            onClick={() => fetchDashboard(true)}
            disabled={refreshing || loading}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-white hover:bg-slate-50 border border-slate-200/80 text-xs font-bold text-slate-700 transition-colors cursor-pointer disabled:opacity-50"
            title="Refresh Dashboard"
          >
            <RefreshCwIcon
              className={`w-3.5 h-3.5 text-[#009fe3] ${refreshing ? 'animate-spin' : ''}`}
            />
            <span className="hidden sm:inline">Refresh</span>
          </button>

          <button
            type="button"
            disabled={!canRegisterPatient || isWriteLocked}
            onClick={() => openModal('new_patient')}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-[#009fe3] hover:bg-[#008bc7] disabled:bg-slate-100 disabled:text-slate-400 text-white text-xs font-bold transition-colors cursor-pointer"
          >
            <UserPlusIcon className="w-3.5 h-3.5" />
            <span>New Patient</span>
          </button>

          <button
            type="button"
            disabled={!canManageQueue || isWriteLocked}
            onClick={() => openModal('walk_in')}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-amber-500 hover:bg-amber-600 disabled:bg-slate-100 disabled:text-slate-400 text-white text-xs font-bold transition-colors cursor-pointer"
          >
            <UserCheckIcon className="w-3.5 h-3.5" />
            <span>Walk-in Check-in</span>
          </button>

          <button
            type="button"
            disabled={!canBookAppointment || isWriteLocked}
            onClick={() => openModal('book_appointment')}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 disabled:bg-slate-100 disabled:text-slate-400 text-white text-xs font-bold transition-colors cursor-pointer"
          >
            <CalendarIcon className="w-3.5 h-3.5" />
            <span>Book Appointment</span>
          </button>
        </div>
      </div>

      {errorMsg && (
        <div className="p-3.5 rounded-xl bg-rose-50 border border-rose-200 text-rose-700 text-xs font-bold flex items-center gap-2">
          <AlertTriangleIcon className="w-4 h-4 shrink-0" />
          <span>{errorMsg}</span>
        </div>
      )}

      {/* 3. Compact KPI Strip (4 Cards) + Live Token Tracker (3 Cards) */}
      <div className="grid grid-cols-1 xl:grid-cols-12 gap-3.5">
        {/* KPI Strip: Today's Appointments, Waiting, In Consultation, Completed */}
        <div data-testid="reception-kpi-strip" className="xl:col-span-7 grid grid-cols-2 sm:grid-cols-4 gap-3">
          <div className="bg-white rounded-2xl p-3.5 border border-slate-200/80 shadow-2xs flex items-center justify-between">
            <div>
              <span className="text-[11px] font-bold text-slate-500">Today&apos;s Appts</span>
              <div className="text-xl font-black text-slate-900 mt-0.5">
                {loading ? '—' : summary?.todayAppointmentsCount ?? 0}
              </div>
            </div>
            <div className="w-9 h-9 rounded-xl bg-sky-50 text-[#009fe3] flex items-center justify-center border border-sky-100 shrink-0">
              <CalendarIcon className="w-4 h-4" />
            </div>
          </div>

          <div className="bg-white rounded-2xl p-3.5 border border-slate-200/80 shadow-2xs flex items-center justify-between">
            <div>
              <span className="text-[11px] font-bold text-slate-500">Waiting</span>
              <div className="text-xl font-black text-amber-600 mt-0.5">
                {loading ? '—' : summary?.waitingCount ?? 0}
              </div>
            </div>
            <div className="w-9 h-9 rounded-xl bg-amber-50 text-amber-600 flex items-center justify-center border border-amber-100 shrink-0">
              <ClockIcon className="w-4 h-4" />
            </div>
          </div>

          <div className="bg-white rounded-2xl p-3.5 border border-slate-200/80 shadow-2xs flex items-center justify-between">
            <div>
              <span className="text-[11px] font-bold text-slate-500">In Consultation</span>
              <div className="text-xl font-black text-[#009fe3] mt-0.5">
                {loading ? '—' : summary?.inConsultationCount ?? 0}
              </div>
            </div>
            <div className="w-9 h-9 rounded-xl bg-sky-50 text-[#009fe3] flex items-center justify-center border border-sky-100 shrink-0">
              <StethoscopeIcon className="w-4 h-4" />
            </div>
          </div>

          <div className="bg-white rounded-2xl p-3.5 border border-slate-200/80 shadow-2xs flex items-center justify-between">
            <div>
              <span className="text-[11px] font-bold text-slate-500">Completed</span>
              <div className="text-xl font-black text-emerald-600 mt-0.5">
                {loading ? '—' : summary?.completedCount ?? 0}
              </div>
            </div>
            <div className="w-9 h-9 rounded-xl bg-emerald-50 text-emerald-600 flex items-center justify-center border border-emerald-100 shrink-0">
              <CheckCircleIcon className="w-4 h-4" />
            </div>
          </div>
        </div>

        {/* Live Token Section: Now Serving, Next Waiting, Next New Token */}
        <div data-testid="reception-token-strip" className="xl:col-span-5 bg-[#042451] text-white rounded-2xl p-3.5 shadow-2xs grid grid-cols-3 gap-2.5 items-center">
          <div className="bg-white/10 rounded-xl px-3 py-2 border border-white/10">
            <span className="text-[10px] font-bold uppercase tracking-wider text-sky-200 block">
              Now Serving
            </span>
            <span className="text-lg font-black font-mono text-emerald-300 mt-0.5 block">
              {loading ? '—' : summary?.tokens?.nowServing || '—'}
            </span>
          </div>

          <div className="bg-white/10 rounded-xl px-3 py-2 border border-white/10">
            <span className="text-[10px] font-bold uppercase tracking-wider text-sky-200 block">
              Next Waiting
            </span>
            <span className="text-lg font-black font-mono text-amber-300 mt-0.5 block">
              {loading ? '—' : summary?.tokens?.nextWaiting || '—'}
            </span>
          </div>

          <div className="bg-white/10 rounded-xl px-3 py-2 border border-white/10">
            <span className="text-[10px] font-bold uppercase tracking-wider text-sky-200 block">
              Next New Token
            </span>
            <span className="text-lg font-black font-mono text-white mt-0.5 block">
              {loading ? '—' : summary?.tokens?.nextNewToken || 'T-001'}
            </span>
          </div>
        </div>
      </div>

      {/* 4. Main Two-Column Operational Workspace: Today's Appointments + Live Waiting Queue */}
      <div className={`grid grid-cols-1 lg:grid-cols-12 gap-4 ${loading ? 'opacity-70 transition-opacity' : ''}`}>
        {/* Left Column (7/12): Today's Appointments Table */}
        <div data-testid="today-appointments-panel" className="lg:col-span-7 bg-white rounded-2xl border border-slate-200/80 shadow-2xs p-4 flex flex-col">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 pb-3 border-b border-slate-100 mb-3">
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

          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse min-w-[520px]">
              <thead>
                <tr className="border-b border-slate-100 text-[10px] font-bold text-slate-400 uppercase tracking-wider">
                  <th className="pb-2">Time</th>
                  <th className="pb-2">Patient</th>
                  <th className="pb-2">Code</th>
                  <th className="pb-2">Doctor</th>
                  <th className="pb-2">Status</th>
                  <th className="pb-2 text-right">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 text-xs">
                {loading ? (
                  <tr>
                    <td colSpan={6} className="py-8 text-center text-slate-400 font-semibold">
                      Loading today&apos;s appointments...
                    </td>
                  </tr>
                ) : filteredAppointments.length === 0 ? (
                  <tr>
                    <td colSpan={6} className="py-8 text-center text-slate-400 font-medium">
                      No appointments found for today matching the selected filters.
                    </td>
                  </tr>
                ) : (
                  filteredAppointments.map((appt) => {
                    const isCheckingIn = busyActionId === `checkin:${appt.id}`;
                    return (
                      <tr
                        key={appt.id}
                        onClick={() => setSelectedRecordDetails({ type: 'appointment', data: appt })}
                        className="hover:bg-sky-50/50 cursor-pointer transition-colors"
                        title="Click to view appointment details"
                      >
                        <td className="py-2.5 font-bold text-slate-600 whitespace-nowrap">
                          {formatTime(appt.scheduled_at)}
                        </td>
                        <td className="py-2.5">
                          <div className="font-bold text-slate-900">
                            {appt.patient?.full_name || 'Patient'}
                          </div>
                          {appt.patient?.mobile && (
                            <div className="text-[10px] text-slate-400 font-medium">
                              {appt.patient.mobile}
                            </div>
                          )}
                        </td>
                        <td className="py-2.5">
                          <span className="px-1.5 py-0.5 rounded bg-slate-100 text-slate-700 font-mono text-[10px] font-bold">
                            {appt.patient?.patient_code || '—'}
                          </span>
                        </td>
                        <td className="py-2.5 text-slate-600 font-medium">
                          {appt.doctor_name || 'Any Doctor'}
                        </td>
                        <td className="py-2.5">
                          <div className="flex items-center gap-1.5">
                            <span
                              className={`inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-bold border capitalize ${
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
                            {appt.token_number && (
                              <span className="px-1.5 py-0.5 rounded bg-[#042451] text-white font-mono text-[10px] font-bold">
                                {appt.token_number}
                              </span>
                            )}
                          </div>
                        </td>
                        <td className="py-2.5 text-right">
                          <div className="flex items-center justify-end gap-1.5">
                            {/* Call Patient Prior to Arrival (Req 12) */}
                            {appt.status === 'scheduled' && (
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  setCallingAppointment(appt);
                                  setCallOutcome('confirmed_on_way');
                                  setCallNoteText('');
                                }}
                                className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-bold text-sky-700 bg-sky-50 hover:bg-sky-100 border border-sky-200 rounded-lg transition-colors cursor-pointer"
                                title="Call patient regarding appointment"
                              >
                                <PhoneIcon className="w-3 h-3 text-[#009fe3]" />
                                <span>Call</span>
                              </button>
                            )}

                            {/* Reschedule Appointment */}
                            {appt.status === 'scheduled' && canManageQueue && (
                              <button
                                type="button"
                                disabled={isWriteLocked}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  openRescheduleModal(appt);
                                }}
                                className="inline-flex items-center gap-1 px-2 py-1 text-[11px] font-bold text-slate-700 bg-slate-50 hover:bg-slate-100 border border-slate-200 rounded-lg transition-colors cursor-pointer"
                                title="Reschedule appointment"
                              >
                                <PencilIcon className="w-3 h-3 text-slate-500" />
                                <span>Reschedule</span>
                              </button>
                            )}

                            {appt.status === 'scheduled' && canManageQueue ? (
                              <button
                                type="button"
                                disabled={isWriteLocked || isCheckingIn}
                                onClick={(e) => {
                                  e.stopPropagation();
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
                                className="px-2.5 py-1 text-[11px] font-bold text-white bg-[#009fe3] hover:bg-[#008bc7] disabled:bg-slate-200 disabled:text-slate-400 rounded-lg transition-colors cursor-pointer"
                              >
                                {isCheckingIn ? 'Checking in...' : 'Check In'}
                              </button>
                            ) : (
                              <span className="text-slate-300 font-bold">—</span>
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

        {/* Right Column (5/12): Live Waiting Room & Token Queue */}
        <div data-testid="live-queue-panel" className="lg:col-span-5 bg-white rounded-2xl border border-slate-200/80 shadow-2xs p-4 flex flex-col">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 pb-3 border-b border-slate-100 mb-3">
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
                  onClick={() => setSelectedRecordDetails({ type: 'queue', data: item })}
                  className="p-3 rounded-xl bg-slate-50/80 hover:bg-slate-100/70 border border-slate-200/70 space-y-2 cursor-pointer transition-colors"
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
                                {item.waiting_minutes ?? 0}m wait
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
                          ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                          : 'bg-amber-50 text-amber-700 border-amber-200'
                      }`}
                    >
                      {item.queue_status.replace('_', ' ')}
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

      {/* On-Demand Quick Action Modal (New Patient / Walk-in Check-in / Book Appointment) */}
      {activeModal && activeModal !== 'reschedule' && activeModal !== 'cancel_confirm' && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/40 backdrop-blur-xs">
          <div className="bg-white rounded-3xl border border-slate-200 shadow-2xl max-w-lg w-full max-h-[90vh] overflow-y-auto p-5 sm:p-6">
            <div className="flex items-center justify-between pb-3 border-b border-slate-100 mb-4">
              <div>
                <h3 className="text-base font-extrabold text-slate-900">
                  {activeModal === 'new_patient'
                    ? 'Register New Patient'
                    : activeModal === 'walk_in'
                    ? 'Walk-in Check-in & Issue Token'
                    : 'Book Appointment'}
                </h3>
                <p className="text-[11px] text-slate-400 font-medium">
                  Branch: {activeBranch?.name || 'Active Branch'}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setActiveModal(null)}
                className="p-1.5 rounded-lg text-slate-400 hover:text-slate-700 hover:bg-slate-100 cursor-pointer"
              >
                <XIcon className="w-4 h-4" />
              </button>
            </div>

            {modalError && (
              <div className="mb-3 p-3 rounded-xl bg-rose-50 border border-rose-200 text-rose-700 text-xs font-bold">
                {modalError}
              </div>
            )}

            <form onSubmit={handleModalSubmit} className="space-y-3.5">
              {activeModal === 'new_patient' ? (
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
                      {newPatientForm.mobile ? (
                        newPatientForm.mobile.length === 10 ? (
                          /^[6-9]\d{9}$/.test(newPatientForm.mobile) ? (
                            <p className="text-[10px] text-emerald-600 font-bold mt-1 flex items-center gap-1">
                              ✓ Valid 10-digit mobile number
                            </p>
                          ) : (
                            <p className="text-[10px] text-rose-600 font-bold mt-1 flex items-center gap-1">
                              ⚠ Indian mobile numbers must start with 6, 7, 8, or 9
                            </p>
                          )
                        ) : (
                          <p className="text-[10px] text-amber-600 font-medium mt-1">
                            Enter remaining {10 - newPatientForm.mobile.length} digit{10 - newPatientForm.mobile.length > 1 ? 's' : ''}
                          </p>
                        )
                      ) : (
                        <p className="text-[10px] text-slate-400 font-medium mt-1">
                          Indian 10-digit number without +91 or leading 0
                        </p>
                      )}
                    </div>

                    <div>
                      <label className="block text-xs font-bold text-slate-700 mb-1">
                        Gender
                      </label>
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
                          setNewPatientForm({
                            ...newPatientForm,
                            date_of_birth: e.target.value,
                          })
                        }
                        className="w-full px-3 py-2 rounded-xl border border-slate-200 text-xs font-medium focus:outline-hidden focus:border-[#009fe3]"
                      />
                    </div>
                  </div>
                </>
              ) : (
                <>
                  {/* Patient selector for Walk-in / Appointment */}
                  <div>
                    <label className="block text-xs font-bold text-slate-700 mb-1">
                      Patient <span className="text-rose-500">*</span>
                    </label>
                    {selectedPatient ? (
                      <div className="p-2.5 rounded-xl bg-sky-50 border border-sky-200 flex items-center justify-between">
                        <div>
                          <span className="text-xs font-extrabold text-slate-900">
                            {selectedPatient.full_name}
                          </span>
                          <span className="ml-2 px-1.5 py-0.5 rounded bg-white text-[#009fe3] font-mono text-[10px] font-bold">
                            {selectedPatient.patient_code}
                          </span>
                          {selectedPatient.mobile && (
                            <div className="text-[11px] text-slate-500">
                              {selectedPatient.mobile}
                            </div>
                          )}
                        </div>
                        <button
                          type="button"
                          onClick={() => {
                            setSelectedPatient(null);
                            setIsEmergency(false);
                          }}
                          className="text-xs font-bold text-rose-600 hover:underline cursor-pointer"
                        >
                          Change
                        </button>
                      </div>
                    ) : (
                      <div className="relative">
                        <div className="relative">
                          <SearchIcon className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
                          <input
                            type="text"
                            value={modalPatientQuery}
                            onChange={(e) => setModalPatientQuery(e.target.value)}
                            placeholder="Search patient by mobile, PT-000001, or name..."
                            className="w-full pl-9 pr-8 py-2 rounded-xl border border-slate-200 text-xs font-medium focus:outline-hidden focus:border-[#009fe3]"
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
                              className="absolute right-3 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600 cursor-pointer"
                            >
                              <XIcon className="w-3.5 h-3.5" />
                            </button>
                          ) : null}
                        </div>
                        {modalPatientResults.length > 0 && (
                          <div className="absolute left-0 right-0 top-full mt-1 bg-white rounded-xl border border-slate-200 shadow-2xl z-50 max-h-48 overflow-y-auto divide-y divide-slate-100">
                            {modalPatientResults.map((pt) => (
                              <button
                                key={pt.id}
                                type="button"
                                onClick={() => {
                                  setSelectedPatient(pt);
                                  setIsEmergency(false);
                                  setModalPatientResults([]);
                                  setModalPatientQuery('');
                                }}
                                className="w-full text-left px-3 py-2.5 hover:bg-sky-50 flex items-center justify-between text-xs cursor-pointer transition-colors"
                              >
                                <div>
                                  <div className="font-bold text-slate-900">{pt.full_name}</div>
                                  <div className="text-[10px] text-slate-400 font-medium">
                                    {pt.mobile || 'No mobile'} {pt.gender ? `· ${pt.gender}` : ''}
                                  </div>
                                </div>
                                <span className="font-mono text-[10px] font-bold px-1.5 py-0.5 rounded bg-sky-50 text-[#009fe3] border border-sky-100">
                                  {pt.patient_code}
                                </span>
                              </button>
                            ))}
                          </div>
                        )}
                      </div>
                    )}
                  </div>

                  <div className="space-y-3">
                    <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 gap-3">
                      <div>
                        <label className="block text-xs font-bold text-slate-700 mb-1">
                          Doctor (Optional)
                        </label>
                        <select
                          value={modalDoctorId}
                          onChange={(e) => setModalDoctorId(e.target.value)}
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

                      {activeModal === 'walk_in' && (
                        <div className="col-span-1 sm:col-span-2 md:col-span-3">
                          <div
                            data-testid="emergency-booking-card"
                            className={`p-3 rounded-2xl border transition-all ${
                              isEmergency
                                ? 'bg-rose-50/90 border-rose-300 ring-2 ring-rose-200/80 shadow-xs'
                                : 'bg-slate-50/80 border-slate-200/80 hover:border-slate-300'
                            }`}
                          >
                            <div className="flex items-center justify-between gap-3">
                              <div className="flex items-center gap-2.5 min-w-0">
                                <div
                                  className={`w-8 h-8 rounded-xl flex items-center justify-center shrink-0 transition-colors ${
                                    isEmergency ? 'bg-rose-600 text-white shadow-xs' : 'bg-slate-200 text-slate-600'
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
                                  <p className="text-[11px] text-slate-500 font-medium truncate sm:whitespace-normal">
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
                        </div>
                      )}

                      {activeModal === 'walk_in' ? (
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
                                  nextType === 'follow_up'
                                    ? followupFeePaise
                                    : consultationFeePaise;
                                setTenderedRupees((nextFee / 100).toFixed(2));
                              }
                            }}
                            className="w-full px-3 py-2 rounded-xl border border-slate-200 text-xs font-medium focus:outline-hidden focus:border-[#009fe3]"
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
                            value={modalApptDate || selectedDate || summary?.serviceDate || getClinicNow(clinicTimezone).date}
                            onChange={(e) => setModalApptDate(e.target.value)}
                            className="w-full px-3 py-2 rounded-xl border border-slate-200 text-xs font-medium focus:outline-hidden focus:border-[#009fe3]"
                          />
                        </div>
                      )}
                    </div>

                    {activeModal === 'book_appointment' && (
                      <div className="space-y-2">
                        <div className="flex items-center justify-between">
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
                              modalScheduledTime
                                ? 'text-[#009fe3] bg-sky-50 border-sky-200'
                                : 'text-slate-400 bg-slate-50 border-slate-200'
                            }`}
                          >
                            Selected: {modalScheduledTime || 'None'}
                          </span>
                        </div>

                        {/* Visual Time Slot Grid (Dynamic Shifts & Operating Hours) */}
                        <div className="p-3 bg-slate-50/80 rounded-2xl border border-slate-200/80 space-y-3.5">
                          {generatedSlotsData.isClosed ? (
                            <div
                              data-testid="clinic-closed-banner"
                              className="p-5 rounded-2xl bg-amber-50/70 border border-amber-200/80 text-center space-y-1.5"
                            >
                              <div className="inline-flex p-2 rounded-full bg-amber-100 text-amber-700 mb-1">
                                <CalendarIcon className="w-5 h-5" />
                              </div>
                              <h4 className="text-sm font-bold text-slate-800">Clinic Closed on this Day</h4>
                              <p className="text-xs text-amber-800 font-medium">
                                {generatedSlotsData.closedReason || 'The clinic is closed on this day.'}
                              </p>
                              <p className="text-[11px] text-slate-500">
                                Appointments cannot be scheduled on closed days. Please select an alternate date.
                              </p>
                            </div>
                          ) : generatedSlotsData.shifts.length === 0 ? (
                            <div className="p-4 rounded-xl bg-slate-100 text-slate-500 text-xs text-center">
                              No shifts configured for this day.
                            </div>
                          ) : (
                            <>
                              {generatedSlotsData.shifts.map((shift: GeneratedShift, sIdx: number) => (
                                <div key={shift.name || sIdx} className="space-y-1.5">
                                  <div className="flex items-center justify-between text-[11px] font-extrabold text-slate-600 mb-1">
                                    <div className="flex items-center gap-1.5">
                                      <span className="uppercase tracking-wider">{shift.name}</span>
                                      <span className="text-slate-400 font-normal">({shift.displayHours})</span>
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

                                  {/* Shift Breaks notice if present */}
                                  {shift.breaks && shift.breaks.length > 0 && (
                                    <div className="flex flex-wrap gap-1.5 mb-1.5">
                                      {shift.breaks.map((b: ShiftBreak, bIdx: number) => (
                                        <span
                                          key={bIdx}
                                          className="inline-flex items-center gap-1 text-[10px] font-medium text-amber-700 bg-amber-50/80 border border-amber-200/60 px-2 py-0.5 rounded-md"
                                        >
                                          <ClockIcon className="w-3 h-3 text-amber-500" />
                                          <span>
                                            Break: {b.name} ({formatTimeDisplay(b.start)} – {formatTimeDisplay(b.end)})
                                          </span>
                                        </span>
                                      ))}
                                    </div>
                                  )}

                                  <div className="grid grid-cols-4 sm:grid-cols-6 md:grid-cols-8 gap-1.5">
                                    {shift.slots.map((slot: GeneratedSlot) => {
                                      const isBooked = slot.isBooked;
                                      const overlapsBreak = slot.overlapsBreak;
                                      const isPast = slot.isPast;
                                      const isDisabled = isBooked || overlapsBreak || isPast;
                                      const isSelected = modalScheduledTime === slot.time;

                                      const tooltipTitle = isBooked
                                        ? 'Slot unavailable (Already booked)'
                                        : overlapsBreak
                                        ? 'Unavailable during scheduled clinic break'
                                        : isPast
                                        ? 'Slot has already passed for today'
                                        : `Select ${slot.displayTime}`;

                                      return (
                                        <button
                                          key={slot.time}
                                          type="button"
                                          disabled={isDisabled}
                                          onClick={() => setModalScheduledTime(slot.time)}
                                          title={tooltipTitle}
                                          className={`py-1.5 px-1 rounded-xl text-[11px] font-mono font-bold border transition-all text-center cursor-pointer ${
                                            isSelected
                                              ? 'bg-[#009fe3] text-white border-[#009fe3] shadow-xs ring-2 ring-sky-200'
                                              : isBooked
                                              ? 'bg-rose-50 text-rose-500 border-rose-200 line-through cursor-not-allowed opacity-90'
                                              : overlapsBreak
                                              ? 'bg-amber-50 text-amber-600 border-amber-200 cursor-not-allowed opacity-90'
                                              : isPast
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
                              ))}

                              {/* Slot Status Legend */}
                              <div className="flex flex-wrap items-center gap-3 pt-2 text-[10px] text-slate-500 font-medium">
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
                                  <span className="text-amber-600 font-semibold">Break / Closed</span>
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

                  {/* Upfront Billing Section for Walk-in / Appointment Check-in */}
                  {activeModal === 'walk_in' && isBillingEnabled && canCollectBilling && (
                    <div className="pt-3 border-t border-slate-100 space-y-3">
                      <div className="flex items-center justify-between">
                        <div className="flex items-center gap-1.5">
                          <ReceiptIcon className="w-4 h-4 text-[#009fe3]" />
                          <span className="text-xs font-black text-slate-900 uppercase tracking-wider">
                            {isEmergency ? 'Emergency Consultation Fee' : 'Upfront Consultation Fee'}
                          </span>
                        </div>
                        <span className="text-xs font-black text-slate-800 font-mono" data-testid="active-fee-display">
                          {formatPaiseToRupees(activeFeePaise)}
                        </span>
                      </div>

                      {/* Fee Waive Toggle */}
                      <div className="flex items-center justify-between p-2.5 rounded-xl bg-slate-50 border border-slate-200/80">
                        <div className="text-xs">
                          <span className="font-bold text-slate-800 block">Waive Consultation Fee</span>
                          <span className="text-[10px] text-slate-500 font-medium">
                            Requires mandatory reason (e.g. VIP, Doctor Courtesy)
                          </span>
                        </div>
                        <input
                          type="checkbox"
                          checked={isFeeWaived}
                          onChange={(e) => setIsFeeWaived(e.target.checked)}
                          className="w-4 h-4 text-[#009fe3] rounded border-slate-300 focus:ring-[#009fe3] cursor-pointer"
                        />
                      </div>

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
                        <div className="space-y-3">
                          {/* Payment Method Selector */}
                          <div>
                            <label className="block text-xs font-bold text-slate-700 mb-1.5">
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
                            <div className="p-3 rounded-2xl bg-amber-50/60 border border-amber-200/80 space-y-2.5">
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
                                <div className="p-2.5 rounded-xl bg-rose-50 border border-rose-200 text-xs font-bold text-rose-600 flex items-center justify-between">
                                  <span>Cash received must be at least {formatPaiseToRupees(activeFeePaise)}.</span>
                                  <span className="font-mono text-[11px]">
                                    Short: -{formatPaiseToRupees(activeFeePaise - activeTenderedPaise)}
                                  </span>
                                </div>
                              ) : (
                                <div className="flex items-center justify-between text-xs font-bold">
                                  <span className="text-slate-600">Change to return:</span>
                                  <span
                                    className={`font-mono text-sm ${
                                      activeChangePaise > 0 ? 'text-emerald-700' : 'text-slate-800'
                                    }`}
                                  >
                                    {formatPaiseToRupees(activeChangePaise)}
                                  </span>
                                </div>
                              )}
                            </div>
                          ) : (
                            <div className="p-3 rounded-2xl bg-sky-50/60 border border-sky-200/80 space-y-2.5">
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
                              <label className="flex items-start gap-2 text-xs font-semibold text-slate-800 cursor-pointer pt-1">
                                <input
                                  type="checkbox"
                                  required
                                  checked={upiVerified}
                                  onChange={(e) => setUpiVerified(e.target.checked)}
                                  className="mt-0.5 w-4 h-4 text-[#009fe3] rounded border-slate-300 focus:ring-[#009fe3]"
                                />
                                <span>
                                  I have manually verified payment credit on clinic soundbox / UPI merchant app{' '}
                                  <span className="text-rose-500">*</span>
                                </span>
                              </label>
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  )}
                </>
              )}

              {/* Phase 5 Dynamic Custom Fields (Loaded on demand with fixed-height skeleton - Issue 3) */}
              {schemaLoading ? (
                <div className="pt-2 border-t border-slate-100">
                  <div className="text-[11px] font-extrabold text-slate-400 uppercase tracking-wider mb-2">
                    Loading Branch Custom Fields...
                  </div>
                  <div className="min-h-[110px] rounded-2xl bg-slate-50/80 border border-slate-100 p-3 space-y-2.5 animate-pulse">
                    <div className="h-3 w-1/3 bg-slate-200 rounded"></div>
                    <div className="h-8 bg-slate-200/70 rounded-xl"></div>
                    <div className="h-3 w-1/4 bg-slate-200 rounded"></div>
                  </div>
                </div>
              ) : activeCustomSchema.length > 0 ? (
                <div className="pt-2 border-t border-slate-100">
                  <div className="text-[11px] font-extrabold text-slate-500 uppercase tracking-wider mb-2">
                    Clinic Custom Fields
                  </div>
                  <DynamicFormRenderer
                    schema={activeCustomSchema}
                    values={customFieldValues}
                    onChange={(k, v) =>
                      setCustomFieldValues((prev) => ({ ...prev, [k]: v }))
                    }
                    errors={customFieldErrors}
                    disabled={modalSubmitting}
                  />
                </div>
              ) : null}

              <div className="pt-3 border-t border-slate-100 flex items-center justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setActiveModal(null)}
                  className="px-4 py-2 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-bold cursor-pointer transition-colors"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={modalSubmitting || isWriteLocked || (activeModal === 'walk_in' && isCashInsufficient)}
                  className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-[#009fe3] hover:bg-[#008bc7] disabled:bg-slate-200 disabled:text-slate-400 text-white text-xs font-bold transition-all cursor-pointer shadow-xs"
                >
                  {modalSubmitting ? (
                    <>
                      <RefreshCwIcon className="w-3.5 h-3.5 animate-spin" />
                      <span>
                        {activeModal === 'new_patient'
                          ? 'Registering Patient...'
                          : activeModal === 'walk_in'
                          ? 'Issuing Token...'
                          : 'Booking Appointment...'}
                      </span>
                    </>
                  ) : (
                    <span>
                      {activeModal === 'new_patient'
                        ? 'Register Patient'
                        : activeModal === 'walk_in'
                        ? `Issue Token (${summary?.tokens?.nextNewToken || 'T-001'})`
                        : 'Book Appointment'}
                    </span>
                  )}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
      {/* Reschedule Appointment Modal */}
      {activeModal === 'reschedule' && selectedApptForAction && (
        <div
          data-testid="reschedule-modal"
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/40 backdrop-blur-xs font-sans"
        >
          <div className="bg-white rounded-3xl max-w-md w-full p-5 sm:p-6 shadow-2xl border border-slate-200">
            <div className="flex items-center justify-between pb-3 border-b border-slate-100 mb-3.5">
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

            {modalError && (
              <div className="p-2.5 rounded-xl bg-rose-50 border border-rose-200 text-rose-700 text-xs font-semibold mb-3">
                {modalError}
              </div>
            )}

            <form onSubmit={handleRescheduleSubmit} className="space-y-3">
              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1">
                  New Appointment Date <span className="text-rose-500">*</span>
                </label>
                <input
                  type="date"
                  required
                  value={rescheduleDate}
                  onChange={(e) => setRescheduleDate(e.target.value)}
                  className="w-full px-3 py-2 rounded-xl border border-slate-200 text-xs font-medium focus:outline-hidden focus:border-[#009fe3]"
                />
              </div>

              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1">
                  New Appointment Time <span className="text-rose-500">*</span>
                </label>
                <input
                  type="time"
                  required
                  value={rescheduleTime}
                  onChange={(e) => setRescheduleTime(e.target.value)}
                  className="w-full px-3 py-2 rounded-xl border border-slate-200 text-xs font-medium focus:outline-hidden focus:border-[#009fe3]"
                />
              </div>

              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1">
                  Doctor (Optional)
                </label>
                <select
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

      {/* Patient & Visit Detail View Modal (Issue 17) */}
      {selectedRecordDetails && (
        <div
          data-testid="record-details-modal"
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/40 backdrop-blur-xs font-sans"
          onClick={() => setSelectedRecordDetails(null)}
        >
          <div
            className="bg-white rounded-3xl max-w-lg w-full p-5 sm:p-6 shadow-2xl border border-slate-200 max-h-[90vh] overflow-y-auto space-y-4"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between pb-3 border-b border-slate-100">
              <div className="flex items-center gap-2">
                <div className="w-8 h-8 rounded-xl bg-sky-50 text-[#009fe3] flex items-center justify-center border border-sky-100">
                  {selectedRecordDetails.type === 'queue' ? (
                    <ClockIcon className="w-4 h-4" />
                  ) : (
                    <CalendarIcon className="w-4 h-4" />
                  )}
                </div>
                <div>
                  <h3 className="text-base font-extrabold text-slate-900">
                    {selectedRecordDetails.type === 'queue'
                      ? `Token Details · ${selectedRecordDetails.data.token_number}`
                      : 'Appointment Details'}
                  </h3>
                  <p className="text-[11px] text-slate-400 font-medium">
                    {activeBranch?.name || 'Active Branch'}
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setSelectedRecordDetails(null)}
                className="p-1.5 rounded-lg text-slate-400 hover:text-slate-700 hover:bg-slate-100 cursor-pointer"
              >
                <XIcon className="w-4 h-4" />
              </button>
            </div>

            {/* Patient Demographics Card */}
            <div className="p-3.5 rounded-2xl bg-slate-50 border border-slate-100 space-y-2">
              <div className="text-[11px] font-extrabold text-slate-400 uppercase tracking-wider">
                Patient Information
              </div>
              <div className="flex items-center justify-between">
                <div>
                  <div className="text-sm font-extrabold text-slate-900">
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
                    {selectedRecordDetails.data.patient?.gender && ` · ${selectedRecordDetails.data.patient.gender}`}
                  </div>
                </div>
                <span className="px-2 py-0.5 rounded-lg bg-white border border-slate-200 text-[#009fe3] font-mono text-xs font-bold shadow-2xs">
                  {selectedRecordDetails.data.patient?.patient_code || '—'}
                </span>
              </div>
            </div>

            {/* Visit / Scheduling Info */}
            <div className="p-3.5 rounded-2xl bg-slate-50 border border-slate-100 space-y-2">
              <div className="text-[11px] font-extrabold text-slate-400 uppercase tracking-wider">
                {selectedRecordDetails.type === 'queue' ? 'Queue & Visit Info' : 'Schedule Information'}
              </div>
              <div className="grid grid-cols-2 gap-2 text-xs">
                <div>
                  <span className="text-slate-400 font-medium block">Doctor:</span>
                  <span className="font-bold text-slate-800">
                    {selectedRecordDetails.data.doctor_name || selectedRecordDetails.data.doctor?.full_name || 'Unassigned / Any Doctor'}
                  </span>
                </div>
                <div>
                  <span className="text-slate-400 font-medium block">Status:</span>
                  <span className="font-bold text-slate-800 capitalize">
                    {(selectedRecordDetails.data.queue_status || selectedRecordDetails.data.status || '—').replace('_', ' ')}
                  </span>
                </div>
                <div>
                  <span className="text-slate-400 font-medium block">
                    {selectedRecordDetails.type === 'queue' ? 'Checked In:' : 'Scheduled Time:'}
                  </span>
                  <span className="font-bold text-slate-800">
                    {formatTime(selectedRecordDetails.data.checked_in_at || selectedRecordDetails.data.scheduled_at)}
                  </span>
                </div>
                {selectedRecordDetails.type === 'queue' && (
                  <div>
                    <span className="text-slate-400 font-medium block">Visit Type:</span>
                    <span className="font-bold text-slate-800 capitalize">
                      {(selectedRecordDetails.data.visit_type || 'walk_in').replace('_', '-')}
                    </span>
                  </div>
                )}
              </div>
            </div>

            {/* Financial & Billing Summary (if queue item with invoice) */}
            {selectedRecordDetails.type === 'queue' && selectedRecordDetails.data.invoice_id && (
              <div className="p-3.5 rounded-2xl bg-sky-50/60 border border-sky-100 space-y-2">
                <div className="flex items-center justify-between">
                  <div className="text-[11px] font-extrabold text-sky-800 uppercase tracking-wider">
                    Billing &amp; Payment Details
                  </div>
                  <span className="font-mono text-xs font-bold text-sky-900">
                    {selectedRecordDetails.data.invoice_number}
                  </span>
                </div>
                <div className="grid grid-cols-2 gap-2 text-xs pt-1">
                  <div>
                    <span className="text-slate-500 font-medium block">Payment Status:</span>
                    <span className="font-bold text-slate-900 capitalize">
                      {selectedRecordDetails.data.invoice_payment_status}
                    </span>
                  </div>
                  <div>
                    <span className="text-slate-500 font-medium block">Balance Due:</span>
                    <span className={`font-bold font-mono ${
                      (selectedRecordDetails.data.invoice_balance_paise || 0) > 0 ? 'text-rose-600' : 'text-emerald-700'
                    }`}>
                      {formatPaiseToRupees(selectedRecordDetails.data.invoice_balance_paise || 0)}
                    </span>
                  </div>
                </div>

                <div className="pt-2 flex items-center gap-2">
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

            {/* Schema-Aware Historical Dynamic Fields Display */}
            <HistoricalFieldsDisplay
              customFields={selectedRecordDetails.data.custom_fields}
              formVersionId={selectedRecordDetails.data.form_version_id}
              entityType={selectedRecordDetails.type === 'queue' ? 'encounter' : 'appointment'}
              clinicId={activeBranch?.id}
              getAccessToken={getAccessToken}
            />

            {/* Call History Card for Appointment */}
            {selectedRecordDetails.type === 'appointment' && (
              <div className="p-3.5 rounded-2xl bg-amber-50/60 border border-amber-200 space-y-2">
                <div className="flex items-center justify-between">
                  <div className="text-[11px] font-extrabold text-amber-900 uppercase tracking-wider flex items-center gap-1.5">
                    <PhoneIcon className="w-3.5 h-3.5 text-amber-700" />
                    <span>Call Log &amp; Follow-up</span>
                  </div>
                  {selectedRecordDetails.data.custom_fields?.last_call_outcome && (
                    <span className="px-2 py-0.5 rounded-full text-[10px] font-extrabold bg-amber-100 text-amber-800 border border-amber-300">
                      {selectedRecordDetails.data.custom_fields.last_call_outcome.replace(/_/g, ' ')}
                    </span>
                  )}
                </div>
                {selectedRecordDetails.data.custom_fields?.call_history &&
                Array.isArray(selectedRecordDetails.data.custom_fields.call_history) &&
                selectedRecordDetails.data.custom_fields.call_history.length > 0 ? (
                  <div className="space-y-1.5 pt-1">
                    {selectedRecordDetails.data.custom_fields.call_history.slice(-3).reverse().map((call: any, idx: number) => (
                      <div key={idx} className="p-2 rounded-xl bg-white border border-amber-100 text-xs text-slate-700">
                        <div className="flex items-center justify-between font-bold text-[11px]">
                          <span className="text-amber-800 capitalize">
                            {(call.outcome || 'Call').replace(/_/g, ' ')}
                          </span>
                          <span className="text-slate-400 text-[10px]">
                            {call.called_at ? new Date(call.called_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '—'}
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
                ) : (
                  <p className="text-xs text-slate-500 italic">No previous calls logged for this appointment.</p>
                )}
                <div className="pt-2 flex justify-end">
                  <button
                    type="button"
                    onClick={() => {
                      const appt = selectedRecordDetails.data;
                      setSelectedRecordDetails(null);
                      setCallingAppointment(appt);
                      setCallOutcome(appt.custom_fields?.last_call_outcome || 'confirmed_on_way');
                    }}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-amber-600 hover:bg-amber-700 text-white text-xs font-bold transition-colors cursor-pointer shadow-2xs"
                  >
                    <PhoneIcon className="w-3.5 h-3.5" />
                    <span>Log Call Outcome</span>
                  </button>
                </div>
              </div>
            )}

            <div className="pt-3 border-t border-slate-100 flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setSelectedRecordDetails(null)}
                className="px-4 py-2 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-bold cursor-pointer"
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Call Assistance Modal (Today's Appointments - Req 12) */}
      {callingAppointment && (
        <div
          data-testid="call-assistance-modal"
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/40 backdrop-blur-xs font-sans"
          onClick={() => setCallingAppointment(null)}
        >
          <div
            className="bg-white rounded-3xl max-w-md w-full p-5 sm:p-6 shadow-2xl border border-slate-200 space-y-4"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between pb-3 border-b border-slate-100">
              <div className="flex items-center gap-2 text-sky-600">
                <div className="w-8 h-8 rounded-xl bg-sky-50 text-[#009fe3] flex items-center justify-center border border-sky-100">
                  <PhoneIcon className="w-4 h-4" />
                </div>
                <div>
                  <h3 className="text-base font-extrabold text-slate-900">
                    Call Patient — Appointment Follow-up
                  </h3>
                  <p className="text-[11px] text-slate-400 font-medium">
                    Reception Desk Calling Assistance
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setCallingAppointment(null)}
                className="p-1.5 rounded-lg text-slate-400 hover:text-slate-700 hover:bg-slate-100 cursor-pointer"
              >
                <XIcon className="w-4 h-4" />
              </button>
            </div>

            {/* Patient Demographics & Phone dial link */}
            <div className="p-3.5 rounded-2xl bg-sky-50/60 border border-sky-100 space-y-2">
              <div className="flex items-center justify-between">
                <div>
                  <span className="text-xs font-extrabold text-slate-900">
                    {callingAppointment.patient?.full_name || 'Patient'}
                  </span>
                  <span className="ml-2 font-mono text-[10px] font-bold text-[#009fe3]">
                    {callingAppointment.patient?.patient_code || '—'}
                  </span>
                </div>
                <span className="px-2 py-0.5 rounded-lg bg-[#042451] text-white font-mono text-xs font-bold">
                  {formatTime(callingAppointment.scheduled_at)}
                </span>
              </div>

              <div className="text-xs text-slate-600">
                <span className="font-medium text-slate-400">Doctor: </span>
                <span className="font-bold text-slate-800">
                  {callingAppointment.doctor_name || 'Any Doctor'}
                </span>
              </div>

              <div className="flex items-center justify-between pt-1 border-t border-sky-200/50">
                <span className="text-xs font-medium text-slate-600">Patient Phone:</span>
                {callingAppointment.patient?.mobile ? (
                  <a
                    href={`tel:${callingAppointment.patient.mobile}`}
                    className="inline-flex items-center gap-1.5 px-3 py-1 rounded-xl bg-[#009fe3] text-white text-xs font-bold hover:bg-[#008bc7] transition-colors shadow-2xs"
                  >
                    <PhoneIcon className="w-3.5 h-3.5" />
                    <span>{callingAppointment.patient.mobile}</span>
                  </a>
                ) : (
                  <span className="text-xs text-slate-400 font-medium">No mobile registered</span>
                )}
              </div>
            </div>

            {/* 5 Approved Call Outcomes */}
            <div className="space-y-1.5">
              <label className="block text-xs font-bold text-slate-700">
                Call Outcome (5 Approved Options)
              </label>
              <div className="space-y-1.5">
                {[
                  {
                    value: 'confirmed_on_way',
                    label: 'Confirmed & On the way',
                    activeClass: 'bg-emerald-50 border-emerald-400 text-emerald-800 shadow-2xs',
                    radioClass: 'text-emerald-600',
                  },
                  {
                    value: 'delayed_15_30m',
                    label: 'Delayed (15–30 mins)',
                    activeClass: 'bg-amber-50 border-amber-300 text-amber-800 shadow-2xs',
                    radioClass: 'text-amber-600',
                  },
                  {
                    value: 'requested_reschedule',
                    label: 'Requested Reschedule',
                    activeClass: 'bg-indigo-50 border-indigo-300 text-indigo-700 shadow-2xs',
                    radioClass: 'text-indigo-600',
                  },
                  {
                    value: 'wants_cancel',
                    label: 'Wants to Cancel',
                    activeClass: 'bg-rose-50 border-rose-300 text-rose-700 shadow-2xs',
                    radioClass: 'text-rose-600',
                  },
                  {
                    value: 'unreachable',
                    label: 'Unreachable / No Answer',
                    activeClass: 'bg-slate-100 border-slate-300 text-slate-800 shadow-2xs',
                    radioClass: 'text-slate-600',
                  },
                ].map((opt) => (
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
                      name="appointment_call_outcome"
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

            {/* Call Notes Input */}
            <div>
              <label className="block text-xs font-bold text-slate-700 mb-1">
                Call Notes (Optional)
              </label>
              <input
                type="text"
                value={callNoteText}
                onChange={(e) => setCallNoteText(e.target.value)}
                placeholder="e.g. Traffic near Ring Road, arriving in 20 minutes..."
                className="w-full px-3 py-2 rounded-xl border border-slate-200 text-xs font-medium focus:outline-hidden focus:border-[#009fe3]"
              />
            </div>

            {/* Modal Buttons */}
            <div className="pt-3 border-t border-slate-100 flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setCallingAppointment(null)}
                className="px-4 py-2 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-bold cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={submittingCallAction || isWriteLocked}
                onClick={async () => {
                  if (!callingAppointment) return;
                  setSubmittingCallAction(true);
                  const apptId = callingAppointment.id;
                  const note = callNoteText.trim() || undefined;
                  const outcome = callOutcome || 'confirmed_on_way';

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
                        action: 'log_appointment_call',
                        clinic_id: activeBranch?.id,
                        appointment_id: apptId,
                        outcome,
                        notes: note,
                      }),
                    });

                    if (res.ok) {
                      showToast('success', `Call outcome logged: ${outcome.replace(/_/g, ' ')}`);
                      // Update local appointment record
                      setAppointments((prev) =>
                        prev.map((a) => {
                          if (a.id !== apptId) return a;
                          const existingHistory = Array.isArray(a.custom_fields?.call_history)
                            ? a.custom_fields.call_history
                            : [];
                          return {
                            ...a,
                            custom_fields: {
                              ...(a.custom_fields || {}),
                              last_call_outcome: outcome,
                              last_call_at: new Date().toISOString(),
                              call_history: [
                                ...existingHistory,
                                {
                                  outcome,
                                  notes: note,
                                  called_at: new Date().toISOString(),
                                },
                              ],
                            },
                          };
                        })
                      );
                    } else {
                      const errData = await res.json().catch(() => ({}));
                      showToast('error', errData.error || 'Failed to log call outcome');
                    }
                  } catch (err: any) {
                    showToast('error', err?.message || 'Error logging call');
                  } finally {
                    setCallingAppointment(null);
                    setSubmittingCallAction(false);
                    setCallNoteText('');
                  }
                }}
                className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-[#009fe3] hover:bg-[#008bc7] text-white text-xs font-bold cursor-pointer disabled:opacity-50 shadow-xs"
              >
                {submittingCallAction ? (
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
      )}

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
