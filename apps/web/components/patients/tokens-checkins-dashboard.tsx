'use client';

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useBranch } from '@/context/branch-context';
import { getSupabaseClient } from '@healthiva/supabase';
import { formatPaiseToRupees, formatPaymentStatusLabel } from '@/lib/utils/billing-format';
import { formatWaitDuration } from '@/lib/utils/timezone';
import { invalidatePatientDirectoryCache } from '@/lib/cache/patient-directory-cache';
import { ReceiptModal } from '@/components/billing/receipt-modal';
import { AddChargesModal } from '@/components/billing/add-charges-modal';
import { ReceptionQuickActionModal } from '@/components/patients/reception-quick-action-modal';
import {
  CallPatientModal,
  type CallHistoryEntry,
  type CallPatientTarget,
} from '@/components/patients/call-patient-modal';
import { HistoricalFieldsDisplay } from '@/components/forms/historical-fields-display';
import {
  formatCallOutcomeLabel,
  formatClinicDateTime,
  formatRecordStatusLabel,
  getCallOutcomeBadgeClass,
} from '@/lib/utils/reception-format';
import type { EffectiveClinicSchedule } from '@/lib/types/scheduling';
import {
  AlertCircleIcon,
  BoxesIcon,
  CalendarIcon,
  CheckCircle2Icon,
  ClockIcon,
  FileTextIcon,
  PhoneIcon,
  PlusIcon,
  ReceiptIcon,
  RefreshCwIcon,
  SearchIcon,
  UserCheckIcon,
  XIcon,
} from '@/components/icons';

type QueueStatus = 'waiting' | 'called' | 'in_consultation' | 'completed' | 'cancelled';

interface TokenItem {
  id: string;
  organization_id: string;
  clinic_id: string;
  patient_id: string;
  doctor_id: string | null;
  doctor_name?: string | null;
  appointment_id: string | null;
  service_date: string;
  token_seq: number;
  token_number: string;
  visit_type: 'appointment' | 'walk_in' | 'follow_up';
  queue_status: QueueStatus;
  status: string;
  checked_in_at: string;
  called_at: string | null;
  completed_at: string | null;
  signed_at: string | null;
  form_version_id?: string | null;
  last_correction_actor_name?: string | null;
  custom_fields?: Record<string, unknown> | null;
  invoice_id?: string | null;
  invoice_number?: string | null;
  invoice_payment_status?: string | null;
  invoice_total_paise?: number | null;
  invoice_paid_paise?: number | null;
  invoice_balance_paise?: number | null;
  waiting_minutes: number;
  wait_severity: 'normal' | 'warning' | 'high';
  is_prior_day_pending: boolean;
  previous_stage?: 'waiting' | 'called' | null;
  needs_review: boolean;
  needs_review_reasons: string[];
  patient?: {
    id: string;
    patient_code: string;
    full_name: string;
    mobile?: string | null;
    gender?: string | null;
  } | null;
  appointment_summary?: {
    id: string;
    scheduled_at: string;
    status: string;
    duration_minutes: number | null;
    custom_fields?: Record<string, unknown> | null;
  } | null;
}

interface AwaitingAppointment {
  id: string;
  clinic_id: string;
  patient_id: string;
  doctor_id: string | null;
  doctor_name?: string | null;
  scheduled_at: string;
  status: string;
  custom_fields?: Record<string, unknown> | null;
  patient?: {
    id: string;
    patient_code: string;
    full_name: string;
    mobile?: string | null;
  } | null;
}

interface TokensSummary {
  total: number;
  waiting: number;
  called: number;
  inConsultation: number;
  completed: number;
  cancelled: number;
  needsReview: number;
  outstandingPayments: number;
  avgWaitMinutes: number;
  longestWaitMinutes: number;
  nowServing: string | null;
  nextWaiting: string | null;
}

const STAGES: Array<{
  key: QueueStatus;
  label: string;
  dot: string;
  headerBg: string;
  border: string;
  badge: string;
}> = [
  {
    key: 'waiting',
    label: 'Waiting',
    dot: 'bg-orange-500',
    headerBg: 'bg-orange-50/90 border-orange-200 text-orange-900',
    border: 'border-orange-200/80',
    badge: 'bg-orange-100 text-orange-800 border-orange-200',
  },
  {
    key: 'called',
    label: 'Called',
    dot: 'bg-cyan-500',
    headerBg: 'bg-cyan-50/90 border-cyan-200 text-cyan-900',
    border: 'border-cyan-200/80',
    badge: 'bg-cyan-100 text-cyan-800 border-cyan-200',
  },
  {
    key: 'in_consultation',
    label: 'In Consultation',
    dot: 'bg-blue-600',
    headerBg: 'bg-blue-50/90 border-blue-200 text-blue-900',
    border: 'border-blue-200/80',
    badge: 'bg-blue-100 text-blue-800 border-blue-200',
  },
  {
    key: 'completed',
    label: 'Completed',
    dot: 'bg-emerald-500',
    headerBg: 'bg-emerald-50/90 border-emerald-200 text-emerald-900',
    border: 'border-emerald-200/80',
    badge: 'bg-emerald-100 text-emerald-800 border-emerald-200',
  },
  {
    key: 'cancelled',
    label: 'Cancelled',
    dot: 'bg-slate-400',
    headerBg: 'bg-slate-100/90 border-slate-200 text-slate-700',
    border: 'border-slate-200',
    badge: 'bg-slate-100 text-slate-700 border-slate-200',
  },
];

const INTERNAL_TOKEN_FIELD_KEYS = new Set([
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

const ALLOWED_TRANSITIONS: Record<QueueStatus, readonly QueueStatus[]> = {
  waiting: ['called', 'in_consultation', 'cancelled'],
  called: ['waiting', 'in_consultation', 'cancelled'],
  in_consultation: ['completed', 'cancelled', 'called', 'waiting'],
  completed: [],
  cancelled: [],
};

function formatTimeShort(iso: string | null | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', hour12: true });
}

export function TokensCheckinsDashboard() {
  const { activeBranch, hasPermission, isOwner, entitlements, isModuleEnabled } = useBranch();
  const activeBranchId = activeBranch?.id || null;

  const isWriteLocked = Boolean(entitlements?.isWriteLocked);
  const canManageQueue = Boolean(isOwner || hasPermission('queue.manage'));
  const canCallPatient = Boolean(
    isOwner || hasPermission('queue.manage') || hasPermission('patient.register')
  );
  const canCollectBilling = Boolean(
    isModuleEnabled('billing') && (isOwner || hasPermission('billing.collect'))
  );
  const canSeeBilling = Boolean(
    canCollectBilling || isOwner || hasPermission('visit.read')
  );

  // View & Filter State
  const [viewMode, setViewMode] = useState<'board' | 'list'>('board');
  const [mobileStage, setMobileStage] = useState<QueueStatus>('waiting');
  const [dateFrom, setDateFrom] = useState<string>('');
  const [dateTo, setDateTo] = useState<string>('');
  const [pendingOnly, setPendingOnly] = useState<boolean>(false);
  const [needsReviewOnly, setNeedsReviewOnly] = useState<boolean>(false);
  const [doctorId, setDoctorId] = useState<string>('all');
  const [visitType, setVisitType] = useState<string>('all');
  const [queueStatusFilter, setQueueStatusFilter] = useState<string>('all');
  const [searchMode, setSearchMode] = useState<'general' | 'patient_number' | 'token'>('general');
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [debouncedQuery, setDebouncedQuery] = useState<string>('');
  const [sortBy, setSortBy] = useState<'token_seq' | 'checked_in_at' | 'waiting_minutes'>('token_seq');
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('desc');
  const [page, setPage] = useState<number>(1);
  const [showAwaitingPanel, setShowAwaitingPanel] = useState<boolean>(false);

  const searchValidationError =
    searchMode === 'patient_number' &&
    searchQuery.trim() !== '' &&
    !/^\d{1,10}$/.test(searchQuery.trim())
      ? 'Enter digits only (e.g. 23 or 000023 for PT-000023).'
      : null;

  // Data State
  const [tokens, setTokens] = useState<TokenItem[]>([]);
  const [summary, setSummary] = useState<TokensSummary>({
    total: 0,
    waiting: 0,
    called: 0,
    inConsultation: 0,
    completed: 0,
    cancelled: 0,
    needsReview: 0,
    outstandingPayments: 0,
    avgWaitMinutes: 0,
    longestWaitMinutes: 0,
    nowServing: null,
    nextWaiting: null,
  });
  const [doctors, setDoctors] = useState<Array<{ id: string; full_name: string }>>([]);
  const [awaiting, setAwaiting] = useState<AwaitingAppointment[]>([]);
  const [businessDate, setBusinessDate] = useState<string>('');
  const [clinicTimezone, setClinicTimezone] = useState<string>('Asia/Kolkata');
  const [nextNewToken, setNextNewToken] = useState<string>('T-001');
  const [clinicSchedule, setClinicSchedule] = useState<EffectiveClinicSchedule | null>(null);
  const [clinicFees, setClinicFees] = useState({
    consultationFeePaise: 30000,
    followupFeePaise: 15000,
    emergencyFeePaise: 50000,
  });
  const [totalCount, setTotalCount] = useState<number>(0);
  const [totalPages, setTotalPages] = useState<number>(1);
  const [loading, setLoading] = useState<boolean>(true);
  const [refreshing, setRefreshing] = useState<boolean>(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [toast, setToast] = useState<{
    type: 'success' | 'error';
    text: string;
    actionLabel?: string;
    onAction?: () => void;
  } | null>(null);

  // Interaction State
  const [draggedToken, setDraggedToken] = useState<TokenItem | null>(null);
  const [dragOverStage, setDragOverStage] = useState<QueueStatus | null>(null);
  const [busyTokenId, setBusyTokenId] = useState<string | null>(null);
  const [selectedToken, setSelectedToken] = useState<TokenItem | null>(null);
  const [callTarget, setCallTarget] = useState<CallPatientTarget | null>(null);
  const [cancelTarget, setCancelTarget] = useState<TokenItem | null>(null);
  const [cancelReason, setCancelReason] = useState<string>('');
  const [correctionTarget, setCorrectionTarget] = useState<{
    token: TokenItem;
    targetStatus: 'called' | 'waiting';
  } | null>(null);
  const [correctionReason, setCorrectionReason] = useState<string>('');
  const [activeActionModal, setActiveActionModal] = useState<'walk_in' | 'book_appointment' | null>(
    null
  );
  const [receiptInvoiceId, setReceiptInvoiceId] = useState<string | null>(null);
  const [receiptInitialFormat, setReceiptInitialFormat] = useState<'thermal_80mm' | 'chart_label'>(
    'thermal_80mm'
  );
  const [addChargesTarget, setAddChargesTarget] = useState<TokenItem | null>(null);
  const [authTokenCache, setAuthTokenCache] = useState<string | null>(null);

  const abortRef = useRef<AbortController | null>(null);

  const showToast = useCallback(
    (
      type: 'success' | 'error',
      text: string,
      action?: { label: string; onClick: () => void }
    ) => {
      setToast({
        type,
        text,
        actionLabel: action?.label,
        onAction: action?.onClick,
      });
      setTimeout(() => {
        setToast((prev) => (prev?.text === text ? null : prev));
      }, 6500);
    },
    []
  );

  const getToken = useCallback(async (): Promise<string | null> => {
    const supabase = getSupabaseClient();
    const { data } = await supabase.auth.getSession();
    const tok = data?.session?.access_token || null;
    if (tok) setAuthTokenCache(tok);
    return tok;
  }, []);

  useEffect(() => {
    const clean = searchQuery.trim();
    if (searchMode === 'patient_number' && clean && !/^\d{1,10}$/.test(clean)) {
      return;
    }
    const timer = setTimeout(() => {
      setDebouncedQuery(clean);
      setPage(1);
    }, 260);
    return () => clearTimeout(timer);
  }, [searchQuery, searchMode]);

  const fetchTokensData = useCallback(
    async (isSilent = false) => {
      if (!activeBranchId) return;
      if (isSilent) setRefreshing(true);
      else setLoading(true);
      setErrorMsg(null);

      abortRef.current?.abort();
      const ctrl = new AbortController();
      abortRef.current = ctrl;

      try {
        const tok = await getToken();
        if (!tok) {
          setErrorMsg('Session expired. Please sign in again.');
          return;
        }
        const params = new URLSearchParams({
          mode: 'tokens',
          clinic_id: activeBranchId,
          page: String(page),
          limit: viewMode === 'board' ? '200' : '25',
          sort_by: sortBy,
          sort_dir: sortDir,
        });
        if (dateFrom) params.set('date_from', dateFrom);
        if (dateTo) params.set('date_to', dateTo);
        if (pendingOnly) params.set('pending_only', 'true');
        if (needsReviewOnly) params.set('needs_review_only', 'true');
        if (doctorId !== 'all') params.set('doctor_id', doctorId);
        if (visitType !== 'all') params.set('visit_type', visitType);
        if (queueStatusFilter !== 'all') params.set('queue_status', queueStatusFilter);
        if (debouncedQuery) {
          params.set('search_mode', searchMode);
          params.set('q', debouncedQuery);
        }

        const res = await fetch(`/api/reception/dashboard?${params.toString()}`, {
          headers: { Authorization: `Bearer ${tok}` },
          signal: ctrl.signal,
        });
        const payload = await res.json();
        if (!res.ok || !payload.success) {
          setErrorMsg(payload.error || 'Failed to load Tokens & Check-ins.');
          return;
        }
        const d = payload.data;
        setTokens(d.tokens || []);
        setSummary(d.summary);
        setDoctors(d.doctors || []);
        setAwaiting(d.scheduledAwaitingCheckIn || []);
        setBusinessDate(d.businessDate || '');
        if (d.timezone) setClinicTimezone(d.timezone);
        if (d.nextNewToken) setNextNewToken(d.nextNewToken);
        if (d.schedule) setClinicSchedule(d.schedule);
        if (d.fees) setClinicFees(d.fees);
        if (!dateFrom && d.businessDate) setDateFrom(d.businessDate);
        if (!dateTo && d.businessDate) setDateTo(d.businessDate);
        setTotalCount(d.pagination?.total || 0);
        setTotalPages(d.pagination?.totalPages || 1);

        setSelectedToken((prev) =>
          prev ? (d.tokens || []).find((t: TokenItem) => t.id === prev.id) || prev : null
        );
      } catch (err: unknown) {
        if (!(err instanceof DOMException && err.name === 'AbortError')) {
          setErrorMsg(err instanceof Error ? err.message : 'Network error loading tokens.');
        }
      } finally {
        setLoading(false);
        setRefreshing(false);
      }
    },
    [
      activeBranchId,
      page,
      viewMode,
      sortBy,
      sortDir,
      dateFrom,
      dateTo,
      pendingOnly,
      needsReviewOnly,
      doctorId,
      visitType,
      queueStatusFilter,
      searchMode,
      debouncedQuery,
      getToken,
    ]
  );

  useEffect(() => {
    const t = setTimeout(() => {
      void fetchTokensData();
    }, 0);
    return () => {
      clearTimeout(t);
      abortRef.current?.abort();
    };
  }, [fetchTokensData]);

  // Reliable live refresh every 30s
  useEffect(() => {
    const id = setInterval(() => {
      void fetchTokensData(true);
    }, 30_000);
    return () => clearInterval(id);
  }, [fetchTokensData]);

  const handleTransition = async (
    tokenItem: TokenItem,
    targetStatus: QueueStatus,
    reasonText?: string,
    isCorrection = false
  ) => {
    if (!activeBranch?.id || !canManageQueue || isWriteLocked) return;
    if (busyTokenId === tokenItem.id) return;

    if (tokenItem.queue_status === targetStatus) return;

    const allowed = ALLOWED_TRANSITIONS[tokenItem.queue_status] || [];
    if (!allowed.includes(targetStatus)) {
      showToast(
        'error',
        tokenItem.queue_status === 'completed' || tokenItem.queue_status === 'cancelled'
          ? `Cannot reopen a ${tokenItem.queue_status} visit directly.`
          : `Invalid stage move from ${tokenItem.queue_status.replace('_', ' ')} to ${targetStatus.replace('_', ' ')}.`
      );
      return;
    }

    const isBackward =
      tokenItem.queue_status === 'in_consultation' &&
      (targetStatus === 'called' || targetStatus === 'waiting');

    if (isBackward) {
      if (tokenItem.signed_at) {
        showToast('error', 'Signed clinical encounters cannot be moved back.');
        return;
      }
      const actualPrev =
        tokenItem.previous_stage || (tokenItem.called_at ? 'called' : 'waiting');
      if (targetStatus !== actualPrev) {
        showToast(
          'error',
          `Stage correction must return to the actual previous stage (${actualPrev.replace('_', ' ')}).`
        );
        return;
      }
      if (!isCorrection || !reasonText?.trim()) {
        setCorrectionTarget({ token: tokenItem, targetStatus });
        setCorrectionReason('');
        return;
      }
    }

    if (targetStatus === 'cancelled' && !reasonText?.trim()) {
      setCancelTarget(tokenItem);
      setCancelReason('');
      return;
    }

    const previousTokens = tokens;
    setBusyTokenId(tokenItem.id);
    setTokens((prev) =>
      prev.map((t) => (t.id === tokenItem.id ? { ...t, queue_status: targetStatus } : t))
    );

    try {
      const tok = await getToken();
      const res = await fetch('/api/reception/dashboard', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${tok}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          action: 'update_queue_status',
          clinic_id: activeBranch.id,
          encounter_id: tokenItem.id,
          queue_status: targetStatus,
          expected_queue_status: tokenItem.queue_status,
          reason: reasonText?.trim() || undefined,
          is_correction: isBackward && isCorrection,
        }),
      });
      const payload = await res.json();
      if (!res.ok || !payload.success) {
        setTokens(previousTokens);
        showToast('error', payload.error || 'Could not update token stage.');
        return;
      }
      invalidatePatientDirectoryCache();
      const leftFilteredView =
        (targetStatus === 'completed' || targetStatus === 'cancelled') &&
        (pendingOnly || needsReviewOnly || (queueStatusFilter !== 'all' && queueStatusFilter !== targetStatus));

      showToast(
        'success',
        leftFilteredView
          ? `${tokenItem.token_number} marked ${targetStatus.replace('_', ' ')} and moved out of this filtered view.`
          : `${tokenItem.token_number} moved to ${targetStatus.replace('_', ' ')}.`,
        leftFilteredView
          ? {
              label: 'View Historical Record',
              onClick: () => {
                setPendingOnly(false);
                setNeedsReviewOnly(false);
                setQueueStatusFilter('all');
                setDateFrom(tokenItem.service_date);
                setDateTo(tokenItem.service_date);
                setPage(1);
                setToast(null);
              },
            }
          : undefined
      );
      setCancelTarget(null);
      setCancelReason('');
      setCorrectionTarget(null);
      setCorrectionReason('');
      await fetchTokensData(true);
    } catch (err: unknown) {
      setTokens(previousTokens);
      showToast('error', err instanceof Error ? err.message : 'Network error updating token.');
    } finally {
      setBusyTokenId(null);
    }
  };

  const handleQuickCheckInAppointment = async (appt: AwaitingAppointment) => {
    if (!activeBranch?.id || !canManageQueue || isWriteLocked) return;
    setBusyTokenId(appt.id);
    try {
      const tok = await getToken();
      const res = await fetch('/api/reception/dashboard', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${tok}`,
          'Content-Type': 'application/json',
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
        showToast('error', payload.error || 'Failed to check in appointment.');
        return;
      }
      invalidatePatientDirectoryCache();
      showToast(
        'success',
        `Checked in ${appt.patient?.full_name || 'Patient'} — ${payload.data?.token_number || 'Token issued'}`
      );
      await fetchTokensData(true);
    } catch (err: unknown) {
      showToast('error', err instanceof Error ? err.message : 'Error checking in appointment.');
    } finally {
      setBusyTokenId(null);
    }
  };

  const tokensByStage = useMemo(() => {
    const grouped: Record<QueueStatus, TokenItem[]> = {
      waiting: [],
      called: [],
      in_consultation: [],
      completed: [],
      cancelled: [],
    };
    for (const t of tokens) {
      grouped[t.queue_status]?.push(t);
    }
    return grouped;
  }, [tokens]);

  return (
    <div className="space-y-4">
      {toast && (
        <div
          className={`fixed top-5 right-5 z-50 px-4 py-3 rounded-xl shadow-lg border text-xs font-bold flex items-center gap-2 ${
            toast.type === 'success'
              ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
              : 'bg-rose-50 border-rose-200 text-rose-800'
          }`}
        >
          {toast.type === 'success' ? (
            <CheckCircle2Icon className="w-4 h-4 shrink-0" />
          ) : (
            <AlertCircleIcon className="w-4 h-4 shrink-0" />
          )}
          <span>{toast.text}</span>
          {toast.actionLabel && toast.onAction && (
            <button
              type="button"
              onClick={toast.onAction}
              className="ml-2 px-2 py-1 rounded-lg bg-white border border-emerald-300 text-emerald-800 hover:bg-emerald-100 cursor-pointer whitespace-nowrap"
            >
              {toast.actionLabel}
            </button>
          )}
        </div>
      )}

      {/* Top Action Bar */}
      <div className="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-3 bg-white rounded-2xl border border-slate-200/80 p-4 shadow-2xs">
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            data-testid="tokens-open-walkin"
            disabled={isWriteLocked || !canManageQueue}
            onClick={() => setActiveActionModal('walk_in')}
            className="h-9 px-3.5 rounded-xl bg-[#009fe3] hover:bg-[#008bc7] disabled:bg-slate-200 disabled:text-slate-400 text-white text-xs font-bold inline-flex items-center gap-1.5 cursor-pointer"
          >
            <PlusIcon className="w-3.5 h-3.5" />
            <span>Walk-in Check-in</span>
          </button>
          <button
            type="button"
            data-testid="tokens-open-book"
            disabled={isWriteLocked}
            onClick={() => setActiveActionModal('book_appointment')}
            className="h-9 px-3.5 rounded-xl bg-white hover:bg-slate-50 border border-slate-200 text-slate-800 text-xs font-bold inline-flex items-center gap-1.5 cursor-pointer"
          >
            <CalendarIcon className="w-3.5 h-3.5 text-[#009fe3]" />
            <span>Book Appointment</span>
          </button>
          <button
            type="button"
            onClick={() => setShowAwaitingPanel((v) => !v)}
            className={`h-9 px-3 rounded-xl border text-xs font-bold inline-flex items-center gap-1.5 cursor-pointer ${
              showAwaitingPanel
                ? 'bg-sky-50 border-sky-200 text-[#009fe3]'
                : 'bg-white border-slate-200 text-slate-700 hover:bg-slate-50'
            }`}
          >
            <UserCheckIcon className="w-3.5 h-3.5" />
            <span>Awaiting Check-in ({awaiting.length})</span>
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="inline-flex items-center p-0.5 rounded-xl bg-slate-100 border border-slate-200 text-xs font-bold">
            <button
              type="button"
              data-testid="tokens-view-board"
              onClick={() => setViewMode('board')}
              className={`px-3 py-1.5 rounded-lg inline-flex items-center gap-1.5 cursor-pointer ${
                viewMode === 'board' ? 'bg-white text-[#042451] shadow-2xs' : 'text-slate-600'
              }`}
            >
              <BoxesIcon className="w-3.5 h-3.5" />
              <span>Board</span>
            </button>
            <button
              type="button"
              data-testid="tokens-view-list"
              onClick={() => setViewMode('list')}
              className={`px-3 py-1.5 rounded-lg inline-flex items-center gap-1.5 cursor-pointer ${
                viewMode === 'list' ? 'bg-white text-[#042451] shadow-2xs' : 'text-slate-600'
              }`}
            >
              <FileTextIcon className="w-3.5 h-3.5" />
              <span>List</span>
            </button>
          </div>
          <button
            type="button"
            onClick={() => fetchTokensData(true)}
            disabled={refreshing}
            title="Refresh Tokens"
            className="h-9 px-3 rounded-xl bg-white hover:bg-slate-50 border border-slate-200 text-slate-700 text-xs font-bold inline-flex items-center gap-1.5 cursor-pointer"
          >
            <RefreshCwIcon className={`w-3.5 h-3.5 ${refreshing ? 'animate-spin' : ''}`} />
            <span className="hidden sm:inline">Refresh</span>
          </button>
        </div>
      </div>

      {/* Scheduled Appointments Awaiting Check-in Collapsible Strip */}
      {showAwaitingPanel && (
        <div className="bg-white rounded-2xl border border-sky-200 p-4 shadow-2xs space-y-2.5">
          <div className="flex items-center justify-between">
            <h3 className="text-xs font-extrabold uppercase tracking-wider text-slate-700">
              Scheduled Appointments Awaiting Check-in ({awaiting.length})
            </h3>
            <button
              type="button"
              onClick={() => setShowAwaitingPanel(false)}
              className="text-slate-400 hover:text-slate-600 cursor-pointer"
            >
              <XIcon className="w-4 h-4" />
            </button>
          </div>
          {awaiting.length === 0 ? (
            <p className="text-xs text-slate-500">No scheduled appointments awaiting check-in today.</p>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-2.5">
              {awaiting.map((appt) => (
                <div
                  key={appt.id}
                  className="flex items-center justify-between gap-2 p-2.5 rounded-xl bg-slate-50 border border-slate-200/80"
                >
                  <div className="min-w-0">
                    <div className="text-xs font-bold text-slate-800 truncate">
                      {appt.patient?.full_name || 'Patient'}{' '}
                      <span className="font-mono text-[10px] text-slate-500">
                        {appt.patient?.patient_code}
                      </span>
                    </div>
                    <div className="text-[11px] text-slate-500">
                      {formatTimeShort(appt.scheduled_at)} • {appt.doctor_name || 'Any Doctor'}
                    </div>
                  </div>
                  <div className="flex items-center gap-1.5 shrink-0">
                    {canCallPatient && !isWriteLocked && (
                      <button
                        type="button"
                        onClick={() =>
                          setCallTarget({
                            mode: 'appointment',
                            appointmentId: appt.id,
                            scheduledAt: appt.scheduled_at,
                            doctorName: appt.doctor_name || null,
                            patient: appt.patient,
                            lastCallOutcome:
                              typeof appt.custom_fields?.last_call_outcome === 'string'
                                ? appt.custom_fields.last_call_outcome
                                : null,
                            lastCallNote:
                              typeof appt.custom_fields?.last_call_note === 'string'
                                ? appt.custom_fields.last_call_note
                                : null,
                            lastCalledAt:
                              typeof appt.custom_fields?.last_called_at === 'string'
                                ? appt.custom_fields.last_called_at
                                : null,
                            callHistory: Array.isArray(appt.custom_fields?.call_history)
                              ? (appt.custom_fields.call_history as CallHistoryEntry[])
                              : [],
                          })
                        }
                        className="inline-flex items-center gap-1 px-2 py-1.5 rounded-lg bg-sky-50 hover:bg-sky-100 border border-sky-200 text-sky-700 text-[11px] font-bold cursor-pointer"
                        title="Call patient regarding appointment"
                      >
                        <PhoneIcon className="w-3 h-3 text-[#009fe3]" />
                        <span>Call</span>
                      </button>
                    )}
                    <button
                      type="button"
                      disabled={isWriteLocked || !canManageQueue || busyTokenId === appt.id}
                      onClick={() => handleQuickCheckInAppointment(appt)}
                      className="px-2.5 py-1.5 rounded-lg bg-[#009fe3] hover:bg-[#008bc7] disabled:bg-slate-200 text-white text-[11px] font-bold shrink-0 cursor-pointer"
                    >
                      {busyTokenId === appt.id ? '...' : 'Check In'}
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Summary KPI Strip */}
      <div className="grid grid-cols-2 sm:grid-cols-4 xl:grid-cols-8 gap-2.5">
        <div className="bg-white rounded-xl border border-slate-200/80 p-3">
          <div className="text-[10px] font-bold uppercase text-slate-400">Total</div>
          <div className="text-lg font-black text-slate-900">{summary.total}</div>
        </div>
        <div className="bg-orange-50/70 rounded-xl border border-orange-200/80 p-3">
          <div className="text-[10px] font-bold uppercase text-orange-700">Waiting</div>
          <div className="text-lg font-black text-orange-800">{summary.waiting}</div>
        </div>
        <div className="bg-cyan-50/70 rounded-xl border border-cyan-200/80 p-3">
          <div className="text-[10px] font-bold uppercase text-cyan-700">Called</div>
          <div className="text-lg font-black text-cyan-800">{summary.called}</div>
        </div>
        <div className="bg-blue-50/70 rounded-xl border border-blue-200/80 p-3">
          <div className="text-[10px] font-bold uppercase text-blue-700">In Consult</div>
          <div className="text-lg font-black text-blue-800">{summary.inConsultation}</div>
        </div>
        <div className="bg-emerald-50/70 rounded-xl border border-emerald-200/80 p-3">
          <div className="text-[10px] font-bold uppercase text-emerald-700">Completed</div>
          <div className="text-lg font-black text-emerald-800">{summary.completed}</div>
        </div>
        <div className="bg-slate-50 rounded-xl border border-slate-200 p-3">
          <div className="text-[10px] font-bold uppercase text-slate-500">Cancelled</div>
          <div className="text-lg font-black text-slate-700">{summary.cancelled}</div>
        </div>
        <div className="bg-amber-50/70 rounded-xl border border-amber-200/80 p-3">
          <div className="text-[10px] font-bold uppercase text-amber-700">Needs Review</div>
          <div className="text-lg font-black text-amber-800">{summary.needsReview}</div>
        </div>
        <div className="bg-white rounded-xl border border-slate-200/80 p-3">
          <div className="text-[10px] font-bold uppercase text-slate-400">Avg / Max Wait</div>
          <div className="text-sm font-black text-slate-900 mt-0.5">
            {formatWaitDuration(summary.avgWaitMinutes)} / {formatWaitDuration(summary.longestWaitMinutes)}
          </div>
          <div className="text-[10px] text-slate-500 truncate">
            Now: {summary.nowServing || '—'} • Next: {summary.nextWaiting || '—'}
          </div>
        </div>
      </div>

      {/* Filters & Search Toolbar */}
      <div className="bg-white rounded-2xl border border-slate-200/80 p-3.5 space-y-3 shadow-2xs">
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            title="Show today's tokens across all stages"
            onClick={() => {
              setPendingOnly(false);
              setNeedsReviewOnly(false);
              setDateFrom(businessDate);
              setDateTo(businessDate);
              setPage(1);
            }}
            className={`h-8 px-3 rounded-lg text-xs font-bold border cursor-pointer ${
              !pendingOnly && !needsReviewOnly && dateFrom === businessDate && dateTo === businessDate
                ? 'bg-[#042451] text-white border-[#042451]'
                : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-50'
            }`}
          >
            Today
          </button>
          <button
            type="button"
            data-testid="tokens-filter-previous-pending"
            title="Unfinished tokens (Waiting, Called, or In Consultation) from prior dates awaiting manual resolution"
            onClick={() => {
              setPendingOnly((v) => !v);
              setPage(1);
            }}
            className={`h-8 px-3 rounded-lg text-xs font-bold border cursor-pointer ${
              pendingOnly
                ? 'bg-amber-600 text-white border-amber-600'
                : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-50'
            }`}
          >
            Previous Pending
          </button>
          <button
            type="button"
            data-testid="tokens-filter-needs-review"
            title="Tokens with long waiting times, prior-day unfinished consultations, or outstanding payments"
            onClick={() => {
              setNeedsReviewOnly((v) => !v);
              setPage(1);
            }}
            className={`h-8 px-3 rounded-lg text-xs font-bold border cursor-pointer ${
              needsReviewOnly
                ? 'bg-orange-600 text-white border-orange-600'
                : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-50'
            }`}
          >
            Needs Review ({summary.needsReview})
          </button>
          <button
            type="button"
            data-testid="tokens-filter-previous-visits"
            title="View all historical visits from the past 30 days, including Completed and Cancelled tokens"
            onClick={() => {
              const base = businessDate ? new Date(`${businessDate}T00:00:00Z`) : new Date();
              const yest = new Date(base.getTime() - 86_400_000).toISOString().slice(0, 10);
              const monthAgo = new Date(base.getTime() - 30 * 86_400_000).toISOString().slice(0, 10);
              setPendingOnly(false);
              setNeedsReviewOnly(false);
              setQueueStatusFilter('all');
              setDateFrom(monthAgo);
              setDateTo(yest);
              setPage(1);
            }}
            className={`h-8 px-3 rounded-lg text-xs font-bold border cursor-pointer ${
              !pendingOnly && dateTo && businessDate && dateTo < businessDate
                ? 'bg-slate-800 text-white border-slate-800'
                : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-50'
            }`}
          >
            Previous Visits
          </button>

          {!pendingOnly && (
            <div className="flex items-center gap-1.5 text-xs">
              <input
                type="date"
                value={dateFrom}
                onChange={(e) => {
                  setDateFrom(e.target.value);
                  setPage(1);
                }}
                className="h-8 px-2 rounded-lg border border-slate-200 text-xs font-semibold text-slate-700"
              />
              <span className="text-slate-400">to</span>
              <input
                type="date"
                value={dateTo}
                onChange={(e) => {
                  setDateTo(e.target.value);
                  setPage(1);
                }}
                className="h-8 px-2 rounded-lg border border-slate-200 text-xs font-semibold text-slate-700"
              />
            </div>
          )}

          <select
            value={doctorId}
            onChange={(e) => {
              setDoctorId(e.target.value);
              setPage(1);
            }}
            className="h-8 px-2.5 rounded-lg border border-slate-200 text-xs font-semibold text-slate-700 bg-white"
          >
            <option value="all">All Doctors</option>
            {doctors.map((d) => (
              <option key={d.id} value={d.id}>
                {d.full_name}
              </option>
            ))}
          </select>

          <select
            value={visitType}
            onChange={(e) => {
              setVisitType(e.target.value);
              setPage(1);
            }}
            className="h-8 px-2.5 rounded-lg border border-slate-200 text-xs font-semibold text-slate-700 bg-white"
          >
            <option value="all">All Visit Types</option>
            <option value="walk_in">Walk-in</option>
            <option value="appointment">Appointment</option>
            <option value="follow_up">Follow-up</option>
          </select>

          <select
            value={queueStatusFilter}
            onChange={(e) => {
              setQueueStatusFilter(e.target.value);
              setPage(1);
            }}
            className="h-8 px-2.5 rounded-lg border border-slate-200 text-xs font-semibold text-slate-700 bg-white"
          >
            <option value="all">All Stages</option>
            {STAGES.map((s) => (
              <option key={s.key} value={s.key}>
                {s.label}
              </option>
            ))}
          </select>
        </div>

        {/* Search Mode Toggle + Input */}
        <div className="flex flex-col sm:flex-row sm:items-center gap-2">
          <div className="inline-flex items-center p-0.5 rounded-xl bg-slate-100 border border-slate-200 text-xs font-bold self-start">
            {(['general', 'patient_number', 'token'] as const).map((m) => (
              <button
                key={m}
                type="button"
                onClick={() => {
                  if (searchMode !== m) {
                    setSearchMode(m);
                    setSearchQuery('');
                    setDebouncedQuery('');
                    setPage(1);
                  }
                }}
                className={`px-2.5 py-1.5 rounded-lg cursor-pointer whitespace-nowrap ${
                  searchMode === m ? 'bg-white text-[#009fe3] shadow-2xs' : 'text-slate-600'
                }`}
              >
                {m === 'general' ? 'General' : m === 'patient_number' ? 'Patient Number' : 'Token'}
              </button>
            ))}
          </div>
          <div className="relative flex-1 min-w-0">
            <SearchIcon className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="text"
              inputMode={searchMode === 'patient_number' ? 'numeric' : 'text'}
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder={
                searchMode === 'patient_number'
                  ? 'Digits only (e.g. 23 for PT-000023)...'
                  : searchMode === 'token'
                  ? 'Search token (e.g. T-001)...'
                  : 'Search patient name, mobile, PT code, or token...'
              }
              className={`w-full h-9 pl-9 pr-8 rounded-xl border text-xs font-medium bg-white ${
                searchValidationError
                  ? 'border-rose-400 focus:ring-rose-100'
                  : 'border-slate-200 focus:border-[#009fe3]'
              }`}
            />
          </div>
        </div>
        {searchValidationError && (
          <p className="text-[11px] font-semibold text-rose-600">{searchValidationError}</p>
        )}
      </div>

      {errorMsg && (
        <div className="p-3 rounded-xl bg-rose-50 border border-rose-200 text-xs font-bold text-rose-700">
          {errorMsg}
        </div>
      )}

      {loading ? (
        <div className="p-10 text-center text-xs font-bold text-slate-500 bg-white rounded-2xl border border-slate-200">
          Loading Tokens &amp; Check-ins...
        </div>
      ) : viewMode === 'board' ? (
        <>
          {/* Mobile Stage Selector (< lg) */}
          <div className="flex lg:hidden gap-1.5 overflow-x-auto pb-1">
            {STAGES.map((st) => (
              <button
                key={st.key}
                type="button"
                onClick={() => setMobileStage(st.key)}
                className={`px-3 py-1.5 rounded-xl text-xs font-bold border whitespace-nowrap cursor-pointer ${
                  mobileStage === st.key ? st.headerBg : 'bg-white border-slate-200 text-slate-600'
                }`}
              >
                {st.label} ({tokensByStage[st.key].length})
              </button>
            ))}
          </div>

          {/* 5-Column Kanban Board (desktop) / Active Stage (mobile) */}
          <div className="grid grid-cols-1 lg:grid-cols-5 gap-3 items-start">
            {STAGES.map((stage) => {
              const stageTokens = tokensByStage[stage.key];
              const isDropTarget =
                draggedToken !== null &&
                draggedToken.queue_status !== stage.key &&
                (draggedToken.queue_status === 'in_consultation' &&
                (stage.key === 'called' || stage.key === 'waiting')
                  ? !draggedToken.signed_at &&
                    stage.key ===
                      (draggedToken.previous_stage ||
                        (draggedToken.called_at ? 'called' : 'waiting'))
                  : (ALLOWED_TRANSITIONS[draggedToken.queue_status] || []).includes(stage.key));
              const isHovered = dragOverStage === stage.key;

              return (
                <div
                  key={stage.key}
                  data-testid={`tokens-column-${stage.key}`}
                  onDragOver={(e) => {
                    if (canManageQueue && !isWriteLocked && draggedToken) {
                      e.preventDefault();
                      setDragOverStage(stage.key);
                    }
                  }}
                  onDragLeave={() => setDragOverStage(null)}
                  onDrop={(e) => {
                    e.preventDefault();
                    setDragOverStage(null);
                    if (draggedToken) {
                      void handleTransition(draggedToken, stage.key);
                      setDraggedToken(null);
                    }
                  }}
                  className={`${
                    mobileStage === stage.key ? 'block' : 'hidden lg:block'
                  } rounded-2xl border bg-slate-50/70 p-2.5 min-h-[320px] transition-all ${
                    isHovered && isDropTarget
                      ? 'ring-2 ring-[#009fe3] border-[#009fe3] bg-sky-50/40'
                      : isHovered && draggedToken && !isDropTarget
                      ? 'ring-2 ring-rose-400 border-rose-300 bg-rose-50/30'
                      : stage.border
                  }`}
                >
                  <div
                    className={`flex items-center justify-between gap-1.5 px-2.5 py-2 rounded-xl border mb-2.5 ${stage.headerBg}`}
                  >
                    <div className="flex items-center gap-1.5 text-xs font-extrabold min-w-0">
                      <span className={`w-2 h-2 rounded-full shrink-0 ${stage.dot}`} />
                      <span className="truncate">{stage.label}</span>
                    </div>
                    <span className="text-[11px] font-black px-2 py-0.5 rounded-full bg-white/80 shrink-0">
                      {stageTokens.length}
                    </span>
                  </div>

                  <div className="space-y-2.5">
                    {stageTokens.length === 0 ? (
                      <div className="py-8 text-center text-[11px] font-semibold text-slate-400">
                        No tokens in {stage.label}
                      </div>
                    ) : (
                      stageTokens.map((t) => {
                        const isTerminal =
                          t.queue_status === 'completed' || t.queue_status === 'cancelled';
                        const canDrag = canManageQueue && !isWriteLocked && !isTerminal;
                        const isGreenCompleted = t.queue_status === 'completed';

                        return (
                          <div
                            key={t.id}
                            data-testid={`token-card-${t.id}`}
                            draggable={canDrag}
                            onDragStart={() => setDraggedToken(t)}
                            onDragEnd={() => {
                              setDraggedToken(null);
                              setDragOverStage(null);
                            }}
                            onClick={() => setSelectedToken(t)}
                            className={`rounded-xl border p-3 shadow-2xs transition-all cursor-pointer ${
                              isGreenCompleted
                                ? 'bg-emerald-50/70 border-emerald-200 hover:border-emerald-300'
                                : 'bg-white border-slate-200/90 hover:border-[#009fe3]'
                            } ${busyTokenId === t.id ? 'opacity-60' : ''}`}
                          >
                            <div className="flex items-center justify-between gap-1.5 mb-1.5">
                              <span className="px-2 py-0.5 rounded-md bg-[#042451] text-white font-mono text-[11px] font-extrabold whitespace-nowrap shrink-0">
                                {t.token_number}
                              </span>
                              <span
                                className={`text-[10px] font-bold px-1.5 py-0.5 rounded border whitespace-nowrap shrink-0 ${
                                  t.wait_severity === 'high'
                                    ? 'bg-rose-50 text-rose-700 border-rose-200'
                                    : t.wait_severity === 'warning'
                                    ? 'bg-amber-50 text-amber-700 border-amber-200'
                                    : 'bg-slate-50 text-slate-600 border-slate-200'
                                }`}
                              >
                                <ClockIcon className="w-2.5 h-2.5 inline mr-0.5" />
                                {formatWaitDuration(t.waiting_minutes)}
                              </span>
                            </div>

                            <div className="text-xs font-extrabold text-slate-900 truncate">
                              {t.patient?.full_name || 'Patient'}
                            </div>
                            <div className="text-[11px] font-mono text-slate-500">
                              {t.patient?.patient_code || '—'} • {t.visit_type.replace('_', ' ')}
                            </div>
                            <div className="text-[11px] text-slate-600 mt-1 truncate">
                              {t.doctor_name || 'Unassigned Doctor'} • {formatTimeShort(t.checked_in_at)}
                            </div>

                            {t.needs_review && (
                              <div className="mt-1.5 flex flex-wrap gap-1">
                                {t.needs_review_reasons.map((r) => (
                                  <span
                                    key={r}
                                    className="px-1.5 py-0.5 rounded bg-amber-100 text-amber-800 text-[10px] font-bold"
                                  >
                                    {r}
                                  </span>
                                ))}
                              </div>
                            )}

                            {canSeeBilling && t.invoice_payment_status && (
                              <div className="mt-1.5 text-[10px] font-bold text-slate-600">
                                Bill:{' '}
                                <span
                                  className={
                                    Number(t.invoice_balance_paise || 0) > 0
                                      ? 'text-rose-600'
                                      : 'text-emerald-700'
                                  }
                                >
                                  {formatPaymentStatusLabel(t.invoice_payment_status)}
                                  {Number(t.invoice_balance_paise || 0) > 0
                                    ? ` (${formatPaiseToRupees(Number(t.invoice_balance_paise))} due)`
                                    : ''}
                                </span>
                              </div>
                            )}

                            {/* Accessible Quick Stage Buttons */}
                            {canManageQueue && !isWriteLocked && !isTerminal && (
                              <div
                                className="mt-2.5 pt-2 border-t border-slate-100 flex flex-wrap gap-1"
                                onClick={(e) => e.stopPropagation()}
                              >
                                {t.queue_status === 'waiting' && (
                                  <button
                                    type="button"
                                    onClick={() => void handleTransition(t, 'called')}
                                    className="px-2 py-1 rounded-lg bg-cyan-50 hover:bg-cyan-100 text-cyan-800 text-[10px] font-bold cursor-pointer"
                                  >
                                    Call
                                  </button>
                                )}
                                {t.queue_status === 'called' && (
                                  <>
                                    {canCallPatient && (
                                      <button
                                        type="button"
                                        onClick={() => {
                                          const useAppt = Boolean(t.appointment_id);
                                          const callSrc = useAppt
                                            ? t.appointment_summary?.custom_fields || t.custom_fields
                                            : t.custom_fields;
                                          setCallTarget({
                                            mode: useAppt ? 'appointment' : 'encounter',
                                            appointmentId: t.appointment_id,
                                            encounterId: t.id,
                                            tokenNumber: t.token_number,
                                            scheduledAt: t.appointment_summary?.scheduled_at || null,
                                            checkedInAt: t.checked_in_at,
                                            doctorName: t.doctor_name || null,
                                            patient: t.patient,
                                            lastCallOutcome:
                                              typeof callSrc?.last_call_outcome === 'string'
                                                ? callSrc.last_call_outcome
                                                : null,
                                            lastCallNote:
                                              typeof callSrc?.last_call_note === 'string'
                                                ? callSrc.last_call_note
                                                : null,
                                            lastCalledAt:
                                              typeof callSrc?.last_called_at === 'string'
                                                ? callSrc.last_called_at
                                                : null,
                                            callHistory: Array.isArray(callSrc?.call_history)
                                              ? (callSrc.call_history as CallHistoryEntry[])
                                              : [],
                                          });
                                        }}
                                        className="inline-flex items-center gap-1 px-2 py-1 rounded-lg bg-sky-50 hover:bg-sky-100 border border-sky-200 text-sky-800 text-[10px] font-bold cursor-pointer"
                                        title="Call patient and log outcome"
                                      >
                                        <PhoneIcon className="w-2.5 h-2.5 text-[#009fe3]" />
                                        <span>Call Patient</span>
                                      </button>
                                    )}
                                    <button
                                      type="button"
                                      onClick={() => void handleTransition(t, 'waiting')}
                                      className="px-2 py-1 rounded-lg bg-orange-50 hover:bg-orange-100 text-orange-800 text-[10px] font-bold cursor-pointer"
                                    >
                                      Back to Wait
                                    </button>
                                    <button
                                      type="button"
                                      onClick={() => void handleTransition(t, 'in_consultation')}
                                      className="px-2 py-1 rounded-lg bg-blue-50 hover:bg-blue-100 text-blue-800 text-[10px] font-bold cursor-pointer"
                                    >
                                      Start Consult
                                    </button>
                                  </>
                                )}
                                {t.queue_status === 'in_consultation' && (
                                  <>
                                    {!t.signed_at && (
                                      <button
                                        type="button"
                                        onClick={() =>
                                          void handleTransition(
                                            t,
                                            t.previous_stage || (t.called_at ? 'called' : 'waiting')
                                          )
                                        }
                                        className="px-2 py-1 rounded-lg bg-cyan-50 hover:bg-cyan-100 text-cyan-800 text-[10px] font-bold cursor-pointer"
                                        title="Correct accidental move to In Consultation"
                                      >
                                        {(t.previous_stage || (t.called_at ? 'called' : 'waiting')) ===
                                        'waiting'
                                          ? 'Back to Wait'
                                          : 'Back to Called'}
                                      </button>
                                    )}
                                    <button
                                      type="button"
                                      onClick={() => void handleTransition(t, 'completed')}
                                      className="px-2 py-1 rounded-lg bg-emerald-50 hover:bg-emerald-100 text-emerald-800 text-[10px] font-bold cursor-pointer"
                                    >
                                      Complete
                                    </button>
                                  </>
                                )}
                                <button
                                  type="button"
                                  onClick={() => {
                                    setCancelTarget(t);
                                    setCancelReason('');
                                  }}
                                  className="px-2 py-1 rounded-lg bg-rose-50 hover:bg-rose-100 text-rose-700 text-[10px] font-bold cursor-pointer ml-auto"
                                >
                                  Cancel
                                </button>
                              </div>
                            )}
                          </div>
                        );
                      })
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </>
      ) : (
        /* Paginated List View */
        <div className="bg-white rounded-2xl border border-slate-200/80 shadow-2xs overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="bg-slate-50 border-b border-slate-200 text-[11px] font-bold uppercase text-slate-500">
                  <th className="py-3 px-3">
                    <button
                      type="button"
                      onClick={() => {
                        setSortBy('token_seq');
                        setSortDir((d) => (d === 'asc' ? 'desc' : 'asc'));
                      }}
                      className="cursor-pointer hover:text-slate-900"
                    >
                      Token {sortBy === 'token_seq' ? (sortDir === 'asc' ? '↑' : '↓') : ''}
                    </button>
                  </th>
                  <th className="py-3 px-3">Patient</th>
                  <th className="py-3 px-3">Doctor / Type</th>
                  <th className="py-3 px-3">
                    <button
                      type="button"
                      onClick={() => {
                        setSortBy('waiting_minutes');
                        setSortDir((d) => (d === 'asc' ? 'desc' : 'asc'));
                      }}
                      className="cursor-pointer hover:text-slate-900"
                    >
                      Wait {sortBy === 'waiting_minutes' ? (sortDir === 'asc' ? '↑' : '↓') : ''}
                    </button>
                  </th>
                  <th className="py-3 px-3">Stage</th>
                  {canSeeBilling && <th className="py-3 px-3">Payment</th>}
                  <th className="py-3 px-3 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {tokens.map((t) => {
                  const stageMeta = STAGES.find((s) => s.key === t.queue_status) || STAGES[0];
                  return (
                    <tr
                      key={t.id}
                      onClick={() => setSelectedToken(t)}
                      className="hover:bg-slate-50/80 cursor-pointer"
                    >
                      <td className="py-2.5 px-3 font-mono font-extrabold text-[#042451]">
                        {t.token_number}
                        <div className="text-[10px] font-sans text-slate-400">{t.service_date}</div>
                      </td>
                      <td className="py-2.5 px-3">
                        <div className="font-bold text-slate-900">{t.patient?.full_name || 'Patient'}</div>
                        <div className="text-[11px] font-mono text-slate-500">
                          {t.patient?.patient_code}
                        </div>
                      </td>
                      <td className="py-2.5 px-3">
                        <div className="font-semibold text-slate-700">{t.doctor_name || 'Unassigned'}</div>
                        <div className="text-[10px] uppercase text-slate-400">{t.visit_type.replace('_', ' ')}</div>
                      </td>
                      <td className="py-2.5 px-3 font-bold">
                        {formatWaitDuration(t.waiting_minutes)}
                        {t.needs_review && (
                          <div className="text-[10px] text-amber-700 font-bold">Needs Review</div>
                        )}
                      </td>
                      <td className="py-2.5 px-3">
                        <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold border ${stageMeta.badge}`}>
                          {stageMeta.label}
                        </span>
                      </td>
                      {canSeeBilling && (
                        <td className="py-2.5 px-3 text-[11px] font-bold">
                          {t.invoice_payment_status ? (
                            <span
                              className={
                                Number(t.invoice_balance_paise || 0) > 0
                                  ? 'text-rose-600'
                                  : 'text-emerald-700'
                              }
                            >
                              {formatPaymentStatusLabel(t.invoice_payment_status)}
                            </span>
                          ) : (
                            '—'
                          )}
                        </td>
                      )}
                      <td className="py-2.5 px-3 text-right" onClick={(e) => e.stopPropagation()}>
                        <div className="inline-flex items-center justify-end gap-1.5">
                          {canCallPatient && !isWriteLocked && t.queue_status === 'called' && (
                            <button
                              type="button"
                              onClick={() => {
                                const useAppt = Boolean(t.appointment_id);
                                const callSrc = useAppt
                                  ? t.appointment_summary?.custom_fields || t.custom_fields
                                  : t.custom_fields;
                                setCallTarget({
                                  mode: useAppt ? 'appointment' : 'encounter',
                                  appointmentId: t.appointment_id,
                                  encounterId: t.id,
                                  tokenNumber: t.token_number,
                                  scheduledAt: t.appointment_summary?.scheduled_at || null,
                                  checkedInAt: t.checked_in_at,
                                  doctorName: t.doctor_name || null,
                                  patient: t.patient,
                                  lastCallOutcome:
                                    typeof callSrc?.last_call_outcome === 'string'
                                      ? callSrc.last_call_outcome
                                      : null,
                                  lastCallNote:
                                    typeof callSrc?.last_call_note === 'string'
                                      ? callSrc.last_call_note
                                      : null,
                                  lastCalledAt:
                                    typeof callSrc?.last_called_at === 'string'
                                      ? callSrc.last_called_at
                                      : null,
                                  callHistory: Array.isArray(callSrc?.call_history)
                                    ? (callSrc.call_history as CallHistoryEntry[])
                                    : [],
                                });
                              }}
                              className="inline-flex items-center gap-1 px-2 py-1 rounded-lg bg-sky-50 hover:bg-sky-100 border border-sky-200 text-sky-800 font-bold text-[11px] cursor-pointer"
                            >
                              <PhoneIcon className="w-3 h-3 text-[#009fe3]" />
                              <span>Call</span>
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => setSelectedToken(t)}
                            className="px-2.5 py-1 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-700 font-bold text-[11px] cursor-pointer"
                          >
                            Details
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <div className="flex items-center justify-between px-4 py-3 border-t border-slate-100 text-xs font-semibold text-slate-600">
            <span>
              Page {page} of {totalPages} ({totalCount} tokens)
            </span>
            <div className="flex gap-2">
              <button
                type="button"
                disabled={page <= 1}
                onClick={() => setPage((p) => Math.max(1, p - 1))}
                className="px-3 py-1 rounded-lg border border-slate-200 disabled:opacity-40 cursor-pointer"
              >
                Prev
              </button>
              <button
                type="button"
                disabled={page >= totalPages}
                onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                className="px-3 py-1 rounded-lg border border-slate-200 disabled:opacity-40 cursor-pointer"
              >
                Next
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Adaptive Horizontal Token Details Modal */}
      {selectedToken && (() => {
        const callSource = selectedToken.appointment_id
          ? selectedToken.appointment_summary?.custom_fields || selectedToken.custom_fields
          : selectedToken.custom_fields;
        const callHistory = Array.isArray(callSource?.call_history)
          ? (callSource.call_history as CallHistoryEntry[])
          : [];
        const lastCallOutcome =
          typeof callSource?.last_call_outcome === 'string' ? callSource.last_call_outcome : null;
        const lastCallNote =
          typeof callSource?.last_call_note === 'string' ? callSource.last_call_note : null;
        const lastCalledAt =
          typeof callSource?.last_called_at === 'string' ? callSource.last_called_at : null;
        const isTerminalToken =
          selectedToken.queue_status === 'completed' || selectedToken.queue_status === 'cancelled';

        const lastCorrection =
          selectedToken.custom_fields?.last_correction &&
          typeof selectedToken.custom_fields.last_correction === 'object'
            ? (selectedToken.custom_fields.last_correction as {
                from_status?: string;
                to_status?: string;
                reason?: string;
                corrected_at?: string;
                corrected_by?: string;
              })
            : null;
        const hasStageCorrection = Boolean(
          lastCorrection &&
            (lastCorrection.from_status || lastCorrection.to_status || lastCorrection.reason)
        );
        const hasVisibleCustomFields = Object.keys(selectedToken.custom_fields || {}).some(
          (k) => !INTERNAL_TOKEN_FIELD_KEYS.has(k)
        );
        const hasAppointment = Boolean(selectedToken.appointment_summary);
        const hasCallSection =
          callHistory.length > 0 ||
          Boolean(lastCallOutcome) ||
          (canCallPatient && !isWriteLocked && !isTerminalToken);
        const hasRightColumn =
          hasVisibleCustomFields || hasStageCorrection || hasAppointment || hasCallSection;

        return (
          <div
            data-testid="token-details-modal"
            role="dialog"
            aria-modal="true"
            className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-4 bg-slate-900/45 backdrop-blur-xs font-sans"
            onClick={() => setSelectedToken(null)}
          >
            <div
              className={`bg-white rounded-3xl ${
                hasRightColumn ? 'max-w-4xl' : 'max-w-2xl'
              } w-full shadow-2xl border border-slate-200 flex flex-col max-h-[90vh] overflow-hidden`}
              onClick={(e) => e.stopPropagation()}
            >
              {/* Sticky Header */}
              <div className="flex items-center justify-between px-5 sm:px-6 py-4 border-b border-slate-100 shrink-0 bg-white">
                <div className="flex items-center gap-3 min-w-0">
                  <span className="px-2.5 py-1 rounded-lg bg-[#042451] text-white font-mono text-xs font-extrabold shrink-0">
                    {selectedToken.token_number}
                  </span>
                  <div className="min-w-0">
                    <h3 className="text-base font-extrabold text-slate-900 truncate">
                      {selectedToken.patient?.full_name || 'Patient'}
                    </h3>
                    <p className="text-[11px] text-slate-500 font-medium truncate">
                      {selectedToken.patient?.patient_code || '—'} • {activeBranch?.name || 'Active Branch'}
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  aria-label="Close token details"
                  onClick={() => setSelectedToken(null)}
                  className="p-1.5 rounded-lg text-slate-400 hover:text-slate-700 hover:bg-slate-100 cursor-pointer shrink-0"
                >
                  <XIcon className="w-4 h-4" />
                </button>
              </div>

              {/* Scrollable Adaptive Body */}
              <div className="p-5 sm:p-6 overflow-y-auto flex-1">
                {hasRightColumn ? (
                  <div className="grid grid-cols-1 md:grid-cols-12 gap-4">
                    {/* Left Column: Patient Info, Visit Details, Billing */}
                    <div className="md:col-span-6 space-y-3.5">
                      {/* Patient Info */}
                      <div className="p-3.5 rounded-2xl bg-slate-50 border border-slate-200/80 space-y-2">
                        <div className="text-[11px] font-extrabold text-slate-400 uppercase tracking-wider">
                          Patient Information
                        </div>
                        <div className="flex items-start justify-between gap-2">
                          <div className="min-w-0">
                            <div className="text-sm font-extrabold text-slate-900 truncate">
                              {selectedToken.patient?.full_name || 'Patient'}
                            </div>
                            <div className="text-xs text-slate-500 font-medium mt-0.5">
                              {selectedToken.patient?.mobile ? (
                                <a
                                  href={`tel:${selectedToken.patient.mobile}`}
                                  className="text-[#009fe3] hover:underline font-bold inline-flex items-center gap-1"
                                >
                                  <PhoneIcon className="w-3 h-3" />
                                  <span>{selectedToken.patient.mobile}</span>
                                </a>
                              ) : (
                                'No mobile registered'
                              )}
                              {selectedToken.patient?.gender &&
                                ` · ${formatRecordStatusLabel(selectedToken.patient.gender)}`}
                            </div>
                          </div>
                          <span className="px-2.5 py-0.5 rounded-lg bg-white border border-slate-200 text-[#009fe3] font-mono text-xs font-bold shadow-2xs shrink-0">
                            {selectedToken.patient?.patient_code || '—'}
                          </span>
                        </div>
                      </div>

                      {/* Visit Details */}
                      <div className="p-3.5 rounded-2xl bg-slate-50 border border-slate-200/80 space-y-2">
                        <div className="text-[11px] font-extrabold text-slate-400 uppercase tracking-wider">
                          Visit &amp; Queue Details
                        </div>
                        <div className="grid grid-cols-2 gap-2.5 text-xs">
                          <div>
                            <span className="text-slate-400 font-medium block">Stage</span>
                            <span className="font-bold text-slate-900">
                              {formatRecordStatusLabel(selectedToken.queue_status)}
                            </span>
                          </div>
                          <div>
                            <span className="text-slate-400 font-medium block">Doctor</span>
                            <span className="font-bold text-slate-900">
                              {selectedToken.doctor_name || 'Unassigned'}
                            </span>
                          </div>
                          <div>
                            <span className="text-slate-400 font-medium block">Visit Type</span>
                            <span className="font-bold text-slate-900">
                              {formatRecordStatusLabel(selectedToken.visit_type)}
                            </span>
                          </div>
                          <div>
                            <span className="text-slate-400 font-medium block">Wait Duration</span>
                            <span className="font-bold text-slate-900">
                              {formatWaitDuration(selectedToken.waiting_minutes)}
                            </span>
                          </div>
                        </div>
                      </div>

                      {Boolean(selectedToken.custom_fields?.cancel_reason) && (
                        <div className="p-3.5 rounded-2xl border border-rose-200 bg-rose-50 text-xs">
                          <div className="font-bold text-rose-800">Cancellation Reason</div>
                          <div className="text-rose-700 mt-0.5">
                            {String(selectedToken.custom_fields?.cancel_reason)}
                          </div>
                        </div>
                      )}

                      {/* Billing */}
                      {canSeeBilling && selectedToken.invoice_id && (
                        <div className="p-3.5 rounded-2xl border border-sky-200/80 bg-sky-50/60 space-y-2.5 text-xs">
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-[11px] font-extrabold uppercase tracking-wider text-sky-900">
                              Billing &amp; Payment • {selectedToken.invoice_number || ''}
                            </span>
                            <span
                              className={`px-2 py-0.5 rounded-full font-bold text-[10px] border ${
                                Number(selectedToken.invoice_balance_paise || 0) > 0
                                  ? 'bg-rose-50 text-rose-700 border-rose-200'
                                  : 'bg-emerald-50 text-emerald-700 border-emerald-200'
                              }`}
                            >
                              {formatPaymentStatusLabel(selectedToken.invoice_payment_status)}
                            </span>
                          </div>
                          <div className="grid grid-cols-3 gap-2 p-2.5 rounded-xl bg-white border border-sky-100 text-[11px]">
                            <div>
                              <span className="text-slate-400 block text-[10px] font-bold">Total</span>
                              <span className="font-bold text-slate-900">
                                {formatPaiseToRupees(Number(selectedToken.invoice_total_paise || 0))}
                              </span>
                            </div>
                            <div>
                              <span className="text-slate-400 block text-[10px] font-bold">Paid</span>
                              <span className="font-bold text-emerald-700">
                                {formatPaiseToRupees(Number(selectedToken.invoice_paid_paise || 0))}
                              </span>
                            </div>
                            <div>
                              <span className="text-slate-400 block text-[10px] font-bold">
                                Outstanding
                              </span>
                              <span
                                className={`font-bold ${
                                  Number(selectedToken.invoice_balance_paise || 0) > 0
                                    ? 'text-rose-600'
                                    : 'text-slate-700'
                                }`}
                              >
                                {formatPaiseToRupees(Number(selectedToken.invoice_balance_paise || 0))}
                              </span>
                            </div>
                          </div>
                          <div className="flex gap-2">
                            <button
                              type="button"
                              onClick={() => setReceiptInvoiceId(selectedToken.invoice_id!)}
                              className="flex-1 h-8 rounded-xl bg-white hover:bg-slate-50 border border-slate-200 text-slate-800 font-bold inline-flex items-center justify-center gap-1 cursor-pointer"
                            >
                              <ReceiptIcon className="w-3.5 h-3.5 text-[#009fe3]" />
                              <span>Receipt</span>
                            </button>
                            {canCollectBilling && !isWriteLocked && (
                              <button
                                type="button"
                                onClick={() => setAddChargesTarget(selectedToken)}
                                className="flex-1 h-8 rounded-xl bg-[#009fe3] hover:bg-[#008bc7] text-white font-bold cursor-pointer"
                              >
                                Add Charges / Pay
                              </button>
                            )}
                          </div>
                        </div>
                      )}
                    </div>

                    {/* Right Column: Visit Information (Custom Fields), Stage Correction, Linked Appointment, Call History & Status Timeline */}
                    <div className="md:col-span-6 space-y-3.5">
                      {hasVisibleCustomFields && (
                        <HistoricalFieldsDisplay
                          customFields={selectedToken.custom_fields}
                          formVersionId={selectedToken.form_version_id}
                          entityType="encounter"
                          clinicId={activeBranchId || undefined}
                          getAccessToken={getToken}
                        />
                      )}

                      {hasStageCorrection && lastCorrection && (
                        <div className="p-3.5 rounded-2xl border border-indigo-200 bg-indigo-50/60 text-xs space-y-2">
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-[11px] font-extrabold uppercase tracking-wider text-indigo-900">
                              Stage Correction
                            </span>
                            <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-white border border-indigo-200 text-indigo-800">
                              {formatRecordStatusLabel(lastCorrection.from_status)} →{' '}
                              {formatRecordStatusLabel(lastCorrection.to_status)}
                            </span>
                          </div>
                          {lastCorrection.reason && (
                            <p className="text-indigo-950 font-medium">
                              Reason: <span className="font-bold">{lastCorrection.reason}</span>
                            </p>
                          )}
                          <div className="grid grid-cols-2 gap-2 text-[11px] text-indigo-900/90 pt-1 border-t border-indigo-200/60">
                            <div>
                              <span className="text-indigo-700/80 block text-[10px] font-bold">
                                Corrected By
                              </span>
                              <span className="font-bold">
                                {selectedToken.last_correction_actor_name || 'Authorized Staff'}
                              </span>
                            </div>
                            <div>
                              <span className="text-indigo-700/80 block text-[10px] font-bold">
                                Corrected At
                              </span>
                              <span className="font-semibold">
                                {formatClinicDateTime(lastCorrection.corrected_at, clinicTimezone)}
                              </span>
                            </div>
                          </div>
                        </div>
                      )}

                      {hasAppointment && selectedToken.appointment_summary && (
                        <div className="p-3.5 rounded-2xl border border-sky-200 bg-sky-50/50 text-xs space-y-1.5">
                          <div className="text-[11px] font-extrabold uppercase tracking-wider text-sky-900">
                            Linked Appointment
                          </div>
                          <div className="grid grid-cols-2 gap-2 text-sky-900">
                            <div>
                              <span className="text-sky-700/80 block text-[10px] font-bold">
                                Scheduled At
                              </span>
                              <span className="font-bold">
                                {formatClinicDateTime(
                                  selectedToken.appointment_summary.scheduled_at,
                                  clinicTimezone
                                )}
                              </span>
                            </div>
                            <div>
                              <span className="text-sky-700/80 block text-[10px] font-bold">
                                Appointment Status
                              </span>
                              <span className="font-bold">
                                {formatRecordStatusLabel(selectedToken.appointment_summary.status)}
                              </span>
                            </div>
                          </div>
                        </div>
                      )}

                      {hasCallSection && (
                        <div className="p-3.5 rounded-2xl bg-amber-50/60 border border-amber-200 space-y-2">
                          <div className="flex items-center justify-between gap-2">
                            <div className="text-[11px] font-extrabold text-amber-900 uppercase tracking-wider flex items-center gap-1.5">
                              <PhoneIcon className="w-3.5 h-3.5 text-amber-700" />
                              <span>Call History</span>
                            </div>
                            {lastCallOutcome && (
                              <span
                                className={`px-2 py-0.5 rounded-full text-[10px] font-extrabold border ${getCallOutcomeBadgeClass(
                                  lastCallOutcome
                                )}`}
                              >
                                {formatCallOutcomeLabel(lastCallOutcome)}
                              </span>
                            )}
                          </div>
                          {callHistory.length > 0 ? (
                            <div className="space-y-1.5 max-h-40 overflow-y-auto pr-0.5">
                              {callHistory
                                .slice(-5)
                                .reverse()
                                .map((call: CallHistoryEntry, idx: number) => (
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
                          ) : lastCallOutcome ? (
                            <div className="p-2.5 rounded-xl bg-white border border-amber-100 text-xs text-slate-700">
                              <div className="flex items-center justify-between gap-2 font-bold text-[11px]">
                                <span className="text-amber-900">
                                  {formatCallOutcomeLabel(lastCallOutcome)}
                                </span>
                                <span className="text-slate-400 text-[10px] shrink-0">
                                  {formatClinicDateTime(lastCalledAt, clinicTimezone)}
                                </span>
                              </div>
                              {lastCallNote && (
                                <p className="text-slate-600 text-[11px] mt-0.5 italic">
                                  &ldquo;{lastCallNote}&rdquo;
                                </p>
                              )}
                            </div>
                          ) : (
                            <p className="text-xs text-slate-500 italic">No calls logged yet.</p>
                          )}
                          {canCallPatient && !isWriteLocked && !isTerminalToken && (
                            <div className="pt-1 flex justify-end">
                              <button
                                type="button"
                                onClick={() => {
                                  const tok = selectedToken;
                                  setSelectedToken(null);
                                  setCallTarget({
                                    mode: tok.appointment_id ? 'appointment' : 'encounter',
                                    appointmentId: tok.appointment_id,
                                    encounterId: tok.id,
                                    tokenNumber: tok.token_number,
                                    scheduledAt: tok.appointment_summary?.scheduled_at || null,
                                    checkedInAt: tok.checked_in_at,
                                    doctorName: tok.doctor_name || null,
                                    patient: tok.patient,
                                    lastCallOutcome,
                                    lastCallNote,
                                    lastCalledAt,
                                    callHistory,
                                  });
                                }}
                                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-amber-600 hover:bg-amber-700 text-white text-xs font-bold cursor-pointer shadow-2xs"
                              >
                                <PhoneIcon className="w-3.5 h-3.5" />
                                <span>Log Call Outcome</span>
                              </button>
                            </div>
                          )}
                        </div>
                      )}

                      {/* Status Timeline */}
                      <div className="p-3.5 rounded-2xl bg-slate-50 border border-slate-200/80 space-y-2 text-xs">
                        <div className="text-[11px] font-extrabold text-slate-400 uppercase tracking-wider">
                          Status Timeline
                        </div>
                        <div className="grid grid-cols-2 gap-2.5">
                          <div>
                            <span className="text-slate-400 font-medium block">Checked In</span>
                            <span className="font-semibold text-slate-800">
                              {formatClinicDateTime(selectedToken.checked_in_at, clinicTimezone)}
                            </span>
                          </div>
                          <div>
                            <span className="text-slate-400 font-medium block">Called</span>
                            <span className="font-semibold text-slate-800">
                              {formatClinicDateTime(selectedToken.called_at, clinicTimezone)}
                            </span>
                          </div>
                          <div>
                            <span className="text-slate-400 font-medium block">Completed</span>
                            <span className="font-semibold text-slate-800">
                              {formatClinicDateTime(selectedToken.completed_at, clinicTimezone)}
                            </span>
                          </div>
                          <div>
                            <span className="text-slate-400 font-medium block">Signed</span>
                            <span className="font-semibold text-slate-800">
                              {formatClinicDateTime(selectedToken.signed_at, clinicTimezone)}
                            </span>
                          </div>
                        </div>
                      </div>
                    </div>
                  </div>
                ) : (
                  /* Compact Adaptive Layout when no optional right-column sections exist (zero empty white space) */
                  <div className="space-y-3.5">
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
                      {/* Patient Info */}
                      <div className="p-3.5 rounded-2xl bg-slate-50 border border-slate-200/80 space-y-2">
                        <div className="text-[11px] font-extrabold text-slate-400 uppercase tracking-wider">
                          Patient Information
                        </div>
                        <div className="flex items-start justify-between gap-2">
                          <div className="min-w-0">
                            <div className="text-sm font-extrabold text-slate-900 truncate">
                              {selectedToken.patient?.full_name || 'Patient'}
                            </div>
                            <div className="text-xs text-slate-500 font-medium mt-0.5">
                              {selectedToken.patient?.mobile ? (
                                <a
                                  href={`tel:${selectedToken.patient.mobile}`}
                                  className="text-[#009fe3] hover:underline font-bold inline-flex items-center gap-1"
                                >
                                  <PhoneIcon className="w-3 h-3" />
                                  <span>{selectedToken.patient.mobile}</span>
                                </a>
                              ) : (
                                'No mobile registered'
                              )}
                              {selectedToken.patient?.gender &&
                                ` · ${formatRecordStatusLabel(selectedToken.patient.gender)}`}
                            </div>
                          </div>
                          <span className="px-2.5 py-0.5 rounded-lg bg-white border border-slate-200 text-[#009fe3] font-mono text-xs font-bold shadow-2xs shrink-0">
                            {selectedToken.patient?.patient_code || '—'}
                          </span>
                        </div>
                      </div>

                      {/* Visit Details */}
                      <div className="p-3.5 rounded-2xl bg-slate-50 border border-slate-200/80 space-y-2">
                        <div className="text-[11px] font-extrabold text-slate-400 uppercase tracking-wider">
                          Visit &amp; Queue Details
                        </div>
                        <div className="grid grid-cols-2 gap-2 text-xs">
                          <div>
                            <span className="text-slate-400 font-medium block">Stage</span>
                            <span className="font-bold text-slate-900">
                              {formatRecordStatusLabel(selectedToken.queue_status)}
                            </span>
                          </div>
                          <div>
                            <span className="text-slate-400 font-medium block">Doctor</span>
                            <span className="font-bold text-slate-900">
                              {selectedToken.doctor_name || 'Unassigned'}
                            </span>
                          </div>
                          <div>
                            <span className="text-slate-400 font-medium block">Visit Type</span>
                            <span className="font-bold text-slate-900">
                              {formatRecordStatusLabel(selectedToken.visit_type)}
                            </span>
                          </div>
                          <div>
                            <span className="text-slate-400 font-medium block">Wait Duration</span>
                            <span className="font-bold text-slate-900">
                              {formatWaitDuration(selectedToken.waiting_minutes)}
                            </span>
                          </div>
                        </div>
                      </div>
                    </div>

                    {Boolean(selectedToken.custom_fields?.cancel_reason) && (
                      <div className="p-3.5 rounded-2xl border border-rose-200 bg-rose-50 text-xs">
                        <div className="font-bold text-rose-800">Cancellation Reason</div>
                        <div className="text-rose-700 mt-0.5">
                          {String(selectedToken.custom_fields?.cancel_reason)}
                        </div>
                      </div>
                    )}

                    {/* Billing */}
                    {canSeeBilling && selectedToken.invoice_id && (
                      <div className="p-3.5 rounded-2xl border border-sky-200/80 bg-sky-50/60 space-y-2.5 text-xs">
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-[11px] font-extrabold uppercase tracking-wider text-sky-900">
                            Billing &amp; Payment • {selectedToken.invoice_number || ''}
                          </span>
                          <span
                            className={`px-2 py-0.5 rounded-full font-bold text-[10px] border ${
                              Number(selectedToken.invoice_balance_paise || 0) > 0
                                ? 'bg-rose-50 text-rose-700 border-rose-200'
                                : 'bg-emerald-50 text-emerald-700 border-emerald-200'
                            }`}
                          >
                            {formatPaymentStatusLabel(selectedToken.invoice_payment_status)}
                          </span>
                        </div>
                        <div className="grid grid-cols-3 gap-2 p-2.5 rounded-xl bg-white border border-sky-100 text-[11px]">
                          <div>
                            <span className="text-slate-400 block text-[10px] font-bold">Total</span>
                            <span className="font-bold text-slate-900">
                              {formatPaiseToRupees(Number(selectedToken.invoice_total_paise || 0))}
                            </span>
                          </div>
                          <div>
                            <span className="text-slate-400 block text-[10px] font-bold">Paid</span>
                            <span className="font-bold text-emerald-700">
                              {formatPaiseToRupees(Number(selectedToken.invoice_paid_paise || 0))}
                            </span>
                          </div>
                          <div>
                            <span className="text-slate-400 block text-[10px] font-bold">
                              Outstanding
                            </span>
                            <span
                              className={`font-bold ${
                                Number(selectedToken.invoice_balance_paise || 0) > 0
                                  ? 'text-rose-600'
                                  : 'text-slate-700'
                              }`}
                            >
                              {formatPaiseToRupees(Number(selectedToken.invoice_balance_paise || 0))}
                            </span>
                          </div>
                        </div>
                        <div className="flex gap-2">
                          <button
                            type="button"
                            onClick={() => setReceiptInvoiceId(selectedToken.invoice_id!)}
                            className="flex-1 h-8 rounded-xl bg-white hover:bg-slate-50 border border-slate-200 text-slate-800 font-bold inline-flex items-center justify-center gap-1 cursor-pointer"
                          >
                            <ReceiptIcon className="w-3.5 h-3.5 text-[#009fe3]" />
                            <span>Receipt</span>
                          </button>
                          {canCollectBilling && !isWriteLocked && (
                            <button
                              type="button"
                              onClick={() => setAddChargesTarget(selectedToken)}
                              className="flex-1 h-8 rounded-xl bg-[#009fe3] hover:bg-[#008bc7] text-white font-bold cursor-pointer"
                            >
                              Add Charges / Pay
                            </button>
                          )}
                        </div>
                      </div>
                    )}

                    {/* Compact Horizontal Status Timeline */}
                    <div className="p-3.5 rounded-2xl bg-slate-50 border border-slate-200/80 space-y-2 text-xs">
                      <div className="text-[11px] font-extrabold text-slate-400 uppercase tracking-wider">
                        Status Timeline
                      </div>
                      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
                        <div>
                          <span className="text-slate-400 font-medium block">Checked In</span>
                          <span className="font-semibold text-slate-800">
                            {formatClinicDateTime(selectedToken.checked_in_at, clinicTimezone)}
                          </span>
                        </div>
                        <div>
                          <span className="text-slate-400 font-medium block">Called</span>
                          <span className="font-semibold text-slate-800">
                            {formatClinicDateTime(selectedToken.called_at, clinicTimezone)}
                          </span>
                        </div>
                        <div>
                          <span className="text-slate-400 font-medium block">Completed</span>
                          <span className="font-semibold text-slate-800">
                            {formatClinicDateTime(selectedToken.completed_at, clinicTimezone)}
                          </span>
                        </div>
                        <div>
                          <span className="text-slate-400 font-medium block">Signed</span>
                          <span className="font-semibold text-slate-800">
                            {formatClinicDateTime(selectedToken.signed_at, clinicTimezone)}
                          </span>
                        </div>
                      </div>
                    </div>
                  </div>
                )}
              </div>

              {/* Sticky Footer */}
              <div className="px-5 sm:px-6 py-3.5 border-t border-slate-100 bg-slate-50/70 flex items-center justify-end gap-2 shrink-0">
                <button
                  type="button"
                  onClick={() => setSelectedToken(null)}
                  className="px-4 py-2 rounded-xl bg-white border border-slate-200 hover:bg-slate-100 text-slate-700 text-xs font-bold cursor-pointer"
                >
                  Close
                </button>
              </div>
            </div>
          </div>
        );
      })()}

      {/* Shared Horizontal Call Patient Modal */}
      <CallPatientModal
        target={callTarget}
        clinicId={activeBranchId}
        timezone={clinicTimezone}
        isWriteLocked={isWriteLocked}
        getAccessToken={getToken}
        onClose={() => setCallTarget(null)}
        onSuccess={({ outcome }) => {
          setToast({
            type: 'success',
            text: `Call outcome logged: ${formatCallOutcomeLabel(outcome)}`,
          });
          void fetchTokensData(true);
        }}
        onError={(msg) => setToast({ type: 'error', text: msg })}
      />

      {/* Cancellation Reason Modal */}
      {cancelTarget && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl border border-slate-200 max-w-md w-full p-5 space-y-4 shadow-xl">
            <h3 className="text-sm font-extrabold text-slate-900">
              Cancel Token {cancelTarget.token_number}
            </h3>
            <p className="text-xs text-slate-600">
              Provide a reason to cancel {cancelTarget.patient?.full_name || 'this patient'}&apos;s token.
            </p>
            <input
              type="text"
              value={cancelReason}
              onChange={(e) => setCancelReason(e.target.value)}
              placeholder="e.g. Patient left before consultation"
              className="w-full h-10 px-3 rounded-xl border border-slate-200 text-xs font-medium"
            />
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => {
                  setCancelTarget(null);
                  setCancelReason('');
                }}
                className="px-3.5 py-2 rounded-xl border border-slate-200 text-xs font-bold text-slate-700 cursor-pointer"
              >
                Keep Token
              </button>
              <button
                type="button"
                disabled={!cancelReason.trim() || busyTokenId === cancelTarget.id}
                onClick={() => void handleTransition(cancelTarget, 'cancelled', cancelReason)}
                className="px-3.5 py-2 rounded-xl bg-rose-600 hover:bg-rose-700 disabled:bg-slate-200 text-white text-xs font-bold cursor-pointer"
              >
                Confirm Cancel
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Stage Correction Confirmation Modal */}
      {correctionTarget && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl border border-slate-200 max-w-md w-full p-5 space-y-4 shadow-xl">
            <h3 className="text-sm font-extrabold text-slate-900">
              Correct Stage for {correctionTarget.token.token_number}
            </h3>
            <p className="text-xs text-slate-600">
              Move {correctionTarget.token.patient?.full_name || 'this patient'} back from{' '}
              <strong>In Consultation</strong> to{' '}
              <strong className="capitalize">{correctionTarget.targetStatus}</strong>. This
              correction is audited.
            </p>
            <input
              type="text"
              data-testid="tokens-correction-reason-input"
              value={correctionReason}
              onChange={(e) => setCorrectionReason(e.target.value)}
              placeholder="e.g. Accidental drag-and-drop before patient entered"
              className="w-full h-10 px-3 rounded-xl border border-slate-200 text-xs font-medium"
            />
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => {
                  setCorrectionTarget(null);
                  setCorrectionReason('');
                }}
                className="px-3.5 py-2 rounded-xl border border-slate-200 text-xs font-bold text-slate-700 cursor-pointer"
              >
                Keep in Consultation
              </button>
              <button
                type="button"
                data-testid="tokens-correction-confirm-btn"
                disabled={!correctionReason.trim() || busyTokenId === correctionTarget.token.id}
                onClick={() =>
                  void handleTransition(
                    correctionTarget.token,
                    correctionTarget.targetStatus,
                    correctionReason,
                    true
                  )
                }
                className="px-3.5 py-2 rounded-xl bg-[#009fe3] hover:bg-[#008bc7] disabled:bg-slate-200 text-white text-xs font-bold cursor-pointer"
              >
                Confirm Correction
              </button>
            </div>
          </div>
        </div>
      )}

      {activeActionModal && (
        <ReceptionQuickActionModal
          mode={activeActionModal}
          doctors={doctors}
          clinicTimezone={clinicTimezone}
          schedule={clinicSchedule}
          appointments={awaiting.map((a) => ({
            id: a.id,
            doctor_id: a.doctor_id,
            scheduled_at: a.scheduled_at,
            status: a.status,
            patient: a.patient ? { full_name: a.patient.full_name } : null,
          }))}
          cachedPatients={tokens
            .map((t) =>
              t.patient
                ? {
                    id: t.patient.id,
                    patient_code: t.patient.patient_code,
                    full_name: t.patient.full_name,
                    mobile: t.patient.mobile ?? null,
                    gender: t.patient.gender ?? null,
                  }
                : null
            )
            .filter((p): p is NonNullable<typeof p> => Boolean(p))}
          fees={clinicFees}
          serviceDate={businessDate}
          nextNewToken={nextNewToken}
          onClose={() => setActiveActionModal(null)}
          onSuccess={({ message, chartLabelInvoiceId }) => {
            setActiveActionModal(null);
            invalidatePatientDirectoryCache();
            showToast('success', message);
            void fetchTokensData(true);
            if (chartLabelInvoiceId && canSeeBilling) {
              setReceiptInitialFormat('chart_label');
              setReceiptInvoiceId(chartLabelInvoiceId);
            }
          }}
        />
      )}

      {receiptInvoiceId && activeBranch?.id && (
        <ReceiptModal
          invoiceId={receiptInvoiceId}
          clinicId={activeBranch.id}
          initialFormat={receiptInitialFormat}
          token={authTokenCache}
          onClose={() => {
            setReceiptInvoiceId(null);
            setReceiptInitialFormat('thermal_80mm');
          }}
        />
      )}

      {addChargesTarget && addChargesTarget.invoice_id && activeBranch?.id && (
        <AddChargesModal
          invoiceId={addChargesTarget.invoice_id}
          clinicId={activeBranch.id}
          patientName={addChargesTarget.patient?.full_name || 'Patient'}
          tokenNumber={addChargesTarget.token_number}
          authToken={authTokenCache}
          canCollectBilling={canCollectBilling}
          isWriteLocked={isWriteLocked}
          onChargeAdded={() => void fetchTokensData(true)}
          onSuccess={() => {
            setAddChargesTarget(null);
            void fetchTokensData(true);
          }}
          onOpenReceipt={(invId) => {
            setAddChargesTarget(null);
            setReceiptInvoiceId(invId);
          }}
          onClose={() => {
            setAddChargesTarget(null);
            void fetchTokensData(true);
          }}
        />
      )}
    </div>
  );
}
