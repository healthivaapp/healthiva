'use client';

import React, { useState, useEffect, useCallback, useRef } from 'react';
import { useRouter } from 'next/navigation';
import {
  UsersIcon,
  UserCheckIcon,
  UserXIcon,
  ArchiveIcon,
  CalendarIcon,
  SearchIcon,
  PlusIcon,
  RefreshCwIcon,
  XIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  PhoneIcon,
  MailIcon,
  MapPinIcon,
  EyeIcon,
  RotateCcwIcon,
  TicketIcon,
  AlertCircleIcon,
  CheckCircle2Icon,
  BuildingIcon,
  ClockIcon,
  UploadIcon,
  DownloadIcon,
  HistoryIcon,
} from '../icons';
import { getSupabaseClient } from '@healthiva/supabase';
import { useBranch } from '../../context/branch-context';
import {
  PatientRecord,
  PatientsDirectorySummary,
  PatientStatus,
} from '@/lib/services/receptionist-service';
import { PatientRegistrationModal } from './patient-registration-modal';
import { PatientImportWizard } from './import-export/patient-import-wizard';
import { ImportExportHistoryModal } from './import-export/import-export-history-modal';
import { PatientExportDialog } from './import-export/patient-export-dialog';
import {
  mapBulkLifecycleFailureReason,
  mapHttpErrorToFriendlyMessage,
  type SafeImportJobSummary,
} from '@/lib/api/patient-import-export-client';
import { useModalScrollLock } from '@/lib/hooks/use-modal-scroll-lock';
import {
  buildPatientDirectoryCacheKey,
  buildPermissionSignature,
  clearPatientDirectoryCache,
  fetchPatientDirectoryWithCache,
  invalidatePatientDirectoryCache,
  syncPatientDirectoryAuthScope,
} from '@/lib/cache/patient-directory-cache';

export interface PatientDirectoryProps {
  initialAction?: string | null;
}

export function PatientDirectory({ initialAction }: PatientDirectoryProps) {
  const router = useRouter();
  const {
    activeBranch,
    currentUser,
    entitlements,
    hasPermission,
    isOwner,
    isPrimaryOwner,
    userRole,
    userPermissions,
  } = useBranch();
  const isWriteLocked = Boolean(entitlements?.isWriteLocked);
  const canRegister = Boolean(isOwner || hasPermission('patient.register'));
  const canBulkDeactivate = Boolean(canRegister && !isWriteLocked);
  const canManageQueue = Boolean(isOwner || hasPermission('queue.manage'));
  const canImport = Boolean(
    isPrimaryOwner || userRole === 'owner' || userPermissions.includes('patient.import')
  );
  const canExport = Boolean(
    isPrimaryOwner || userRole === 'owner' || userPermissions.includes('patient.export')
  );

  const [patients, setPatients] = useState<PatientRecord[]>([]);
  const [summary, setSummary] = useState<PatientsDirectorySummary>({
    total: 0,
    active: 0,
    inactive: 0,
    archived: 0,
    recentlyRegistered: 0,
  });

  const [loading, setLoading] = useState<boolean>(true);
  const [refreshing, setRefreshing] = useState<boolean>(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // Search & Filter State
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [searchMode, setSearchMode] = useState<'general' | 'patient_number'>('general');
  const searchValidationError =
    searchMode === 'patient_number' &&
    searchQuery.trim() !== '' &&
    !/^\d{1,10}$/.test(searchQuery.trim())
      ? 'Enter digits only (e.g. 23 or 000023 for PT-000023).'
      : null;
  const [debouncedQuery, setDebouncedQuery] = useState<string>('');
  const [statusFilter, setStatusFilter] = useState<PatientStatus | 'all'>('all');
  const [currentPage, setCurrentPage] = useState<number>(1);
  const [totalPages, setTotalPages] = useState<number>(1);
  const [totalCount, setTotalCount] = useState<number>(0);
  const pageSize = 15;

  // Modals & Drawers
  const [isRegisterOpen, setIsRegisterOpen] = useState<boolean>(initialAction === 'register');
  const [prefillMobileForRegister, setPrefillMobileForRegister] = useState<string>('');
  const [prefillNameForRegister, setPrefillNameForRegister] = useState<string>('');
  const [selectedPatientForDetails, setSelectedPatientForDetails] = useState<PatientRecord | null>(null);
  const [statusActionTarget, setStatusActionTarget] = useState<{
    patient: PatientRecord;
    newStatus: PatientStatus;
  } | null>(null);
  const [statusUpdating, setStatusUpdating] = useState<boolean>(false);
  const [selectedPatientIds, setSelectedPatientIds] = useState<string[]>([]);
  const [bulkTargetStatus, setBulkTargetStatus] = useState<PatientStatus | null>(null);
  const [bulkUpdating, setBulkUpdating] = useState<boolean>(false);
  const [bulkResultSummary, setBulkResultSummary] = useState<{
    actionLabel: string;
    updatedCount: number;
    skippedCount: number;
    failedCount: number;
    failures: Array<{ id: string; label: string; reason: string }>;
  } | null>(null);
  const [toastMessage, setToastMessage] = useState<{ type: 'success' | 'error'; text: string } | null>(null);
  const [isImportWizardOpen, setIsImportWizardOpen] = useState<boolean>(false);
  const [resumeImportJob, setResumeImportJob] = useState<SafeImportJobSummary | null>(null);
  const [isImportHistoryOpen, setIsImportHistoryOpen] = useState<boolean>(false);
  const [isExportDialogOpen, setIsExportDialogOpen] = useState<boolean>(false);

  // Scroll lock for details drawer or status dialogs
  useModalScrollLock(
    Boolean(selectedPatientForDetails || statusActionTarget || bulkTargetStatus || bulkResultSummary)
  );

  const searchAbortRef = useRef<AbortController | null>(null);
  const fetchSeqRef = useRef<number>(0);
  const bulkSubmitInFlightRef = useRef<boolean>(false);
  const activeBranchId = activeBranch?.id || '';
  const activeOrgId = activeBranch?.organization_id || '';
  const currentUserId = currentUser?.id ? String(currentUser.id) : '';
  const permissionSignature = buildPermissionSignature({
    userRole,
    isOwner,
    isPrimaryOwner,
    userPermissions,
  });

  // Clear in-memory cache on logout or auth/org/permission scope change
  useEffect(() => {
    const supabase = getSupabaseClient();
    const {
      data: { subscription },
    } = supabase.auth.onAuthStateChange((event) => {
      if (event === 'SIGNED_OUT') {
        clearPatientDirectoryCache();
        setPatients([]);
        setSelectedPatientIds([]);
      }
    });
    return () => {
      subscription.unsubscribe();
    };
  }, []);

  useEffect(() => {
    if (!currentUserId || !activeOrgId) {
      syncPatientDirectoryAuthScope(null);
      return;
    }
    syncPatientDirectoryAuthScope(`${currentUserId}:${activeOrgId}:${permissionSignature}`);
  }, [currentUserId, activeOrgId, permissionSignature]);

  const showToast = useCallback((type: 'success' | 'error', text: string) => {
    setToastMessage({ type, text });
    setTimeout(() => {
      setToastMessage((prev) => (prev?.text === text ? null : prev));
    }, 4500);
  }, []);

  // Debounce search query input (280ms) with strict Patient Number validation (0 API calls on invalid input)
  useEffect(() => {
    const clean = searchQuery.trim();
    if (searchMode === 'patient_number' && clean && !/^\d{1,10}$/.test(clean)) {
      return;
    }
    const timer = setTimeout(() => {
      setDebouncedQuery(clean);
      setCurrentPage(1);
    }, 280);
    return () => clearTimeout(timer);
  }, [searchQuery, searchMode]);

  // Main Data Fetcher (120s in-memory cache + concurrent request deduplication)
  const fetchDirectory = useCallback(
    async (isManualRefresh = false) => {
      if (!activeBranchId) return;

      if (isManualRefresh) setRefreshing(true);
      else setLoading(true);

      setErrorMsg(null);
      searchAbortRef.current?.abort();
      const abortCtrl = new AbortController();
      searchAbortRef.current = abortCtrl;
      const reqSeq = ++fetchSeqRef.current;

      try {
        const supabase = getSupabaseClient();
        const {
          data: { session },
        } = await supabase.auth.getSession();
        const token = session?.access_token;
        const resolvedUserId = session?.user?.id || currentUserId;
        if (!token || !resolvedUserId) {
          clearPatientDirectoryCache();
          setErrorMsg('Authentication session unavailable. Please sign in again.');
          setLoading(false);
          setRefreshing(false);
          return;
        }

        const scopeSig = `${resolvedUserId}:${activeOrgId}:${permissionSignature}`;
        const cacheKey = buildPatientDirectoryCacheKey({
          userId: resolvedUserId,
          organizationId: activeOrgId,
          clinicId: activeBranchId,
          permissionSignature,
          query: debouncedQuery,
          searchMode,
          status: statusFilter,
          sort: 'created_at:desc',
          page: currentPage,
          pageSize,
        });

        const { data } = await fetchPatientDirectoryWithCache({
          key: cacheKey,
          scopeSignature: scopeSig,
          forceRefresh: isManualRefresh,
          fetcher: async () => {
            const params = new URLSearchParams({
              clinic_id: activeBranchId,
              mode: 'patients',
              search_mode: searchMode,
              q: debouncedQuery,
              status: statusFilter,
              page: String(currentPage),
              pageSize: String(pageSize),
            });

            const res = await fetch(`/api/reception/dashboard?${params.toString()}`, {
              headers: { Authorization: `Bearer ${token}` },
              signal: abortCtrl.signal,
            });

            const payload = await res.json();
            if (!res.ok || !payload.success) {
              throw new Error(
                mapHttpErrorToFriendlyMessage(res.status, payload.error, payload.code).message
              );
            }

            return {
              patients: payload.data.patients || [],
              summary: payload.data.summary || {
                total: 0,
                active: 0,
                inactive: 0,
                archived: 0,
                recentlyRegistered: 0,
              },
              totalPages: payload.data.totalPages || 1,
              totalCount: payload.data.totalCount || 0,
            };
          },
        });

        if (reqSeq !== fetchSeqRef.current) return;
        setPatients(data.patients);
        setSummary(data.summary);
        setTotalPages(data.totalPages);
        setTotalCount(data.totalCount);
      } catch (err: unknown) {
        if (!(err instanceof DOMException && err.name === 'AbortError')) {
          const msg = err instanceof Error ? err.message : '';
          setErrorMsg(msg || 'Unable to connect to the server. Please check your connection.');
        }
      } finally {
        setLoading(false);
        setRefreshing(false);
      }
    },
    [
      activeBranchId,
      activeOrgId,
      currentUserId,
      permissionSignature,
      debouncedQuery,
      searchMode,
      statusFilter,
      currentPage,
      pageSize,
    ]
  );

  useEffect(() => {
    const timer = setTimeout(() => {
      void fetchDirectory();
    }, 0);
    return () => clearTimeout(timer);
  }, [fetchDirectory]);

  // Handle Initial Route Action
  useEffect(() => {
    if (initialAction === 'register') {
      const timer = setTimeout(() => {
        setIsRegisterOpen(true);
      }, 0);
      return () => clearTimeout(timer);
    }
  }, [initialAction]);

  // Handle Patient Status Update (Restore / Inactivate / Archive)
  const handleUpdateStatusConfirm = async () => {
    if (!statusActionTarget || !activeBranch?.id || isWriteLocked) return;
    setStatusUpdating(true);

    try {
      const supabase = getSupabaseClient();
      const {
        data: { session },
      } = await supabase.auth.getSession();
      const token = session?.access_token;
      if (!token) {
        showToast('error', 'Authentication session expired.');
        setStatusUpdating(false);
        return;
      }

      const res = await fetch('/api/reception/dashboard', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          action: 'update_patient_status',
          clinic_id: activeBranch.id,
          patient_id: statusActionTarget.patient.id,
          status: statusActionTarget.newStatus,
        }),
      });

      const payload = await res.json();
      if (!res.ok || !payload.success) {
        showToast(
          'error',
          mapHttpErrorToFriendlyMessage(res.status, payload.error, payload.code).message
        );
        return;
      }

      const statusLabel =
        statusActionTarget.newStatus === 'active'
          ? 'restored to Active'
          : statusActionTarget.newStatus === 'inactive'
          ? 'marked Inactive'
          : 'archived';

      showToast(
        'success',
        `Patient ${statusActionTarget.patient.full_name} (${statusActionTarget.patient.patient_code}) ${statusLabel}.`
      );
      setStatusActionTarget(null);
      invalidatePatientDirectoryCache();
      fetchDirectory(true);
    } catch {
      showToast('error', 'Something went wrong while updating patient status.');
    } finally {
      setStatusUpdating(false);
    }
  };

  const eligiblePagePatients = canBulkDeactivate ? patients : [];
  const eligibleIdSet = new Set(eligiblePagePatients.map((pt) => pt.id));
  const activeSelectedIds = selectedPatientIds.filter((id) => eligibleIdSet.has(id));
  const selectedSet = new Set(activeSelectedIds);
  const selectedPatientsOnPage = eligiblePagePatients.filter((pt) => selectedSet.has(pt.id));
  const selectedStatuses = new Set(selectedPatientsOnPage.map((pt) => pt.status));
  const canBulkMarkInactive =
    statusFilter === 'active' || (statusFilter === 'all' && selectedStatuses.has('active'));
  const canBulkRestore =
    statusFilter === 'inactive' || (statusFilter === 'all' && selectedStatuses.has('inactive'));
  const canBulkArchive =
    statusFilter === 'inactive' || (statusFilter === 'all' && selectedStatuses.has('inactive'));
  const canBulkReactivate =
    statusFilter === 'archived' ||
    (statusFilter === 'all' && selectedStatuses.has('archived') && !selectedStatuses.has('inactive'));
  const allEligibleSelected =
    eligiblePagePatients.length > 0 &&
    eligiblePagePatients.every((pt) => selectedSet.has(pt.id));

  const toggleSelectPatient = (patientId: string) => {
    setSelectedPatientIds((prev) =>
      prev.includes(patientId) ? prev.filter((id) => id !== patientId) : [...prev, patientId]
    );
  };

  const toggleSelectAllEligible = () => {
    if (allEligibleSelected) {
      setSelectedPatientIds([]);
    } else {
      setSelectedPatientIds(eligiblePagePatients.map((pt) => pt.id));
    }
  };

  const handleBulkLifecycleConfirm = async () => {
    if (
      !activeBranchId ||
      !bulkTargetStatus ||
      activeSelectedIds.length === 0 ||
      !canBulkDeactivate ||
      bulkUpdating ||
      bulkSubmitInFlightRef.current
    ) {
      return;
    }
    bulkSubmitInFlightRef.current = true;
    setBulkUpdating(true);

    try {
      const supabase = getSupabaseClient();
      const {
        data: { session },
      } = await supabase.auth.getSession();
      const token = session?.access_token;
      if (!token) {
        showToast('error', 'Authentication session expired.');
        return;
      }

      const res = await fetch('/api/reception/dashboard', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          action: 'bulk_update_patient_status',
          clinic_id: activeBranchId,
          patient_ids: activeSelectedIds,
          status: bulkTargetStatus,
        }),
      });

      const payload = await res.json();
      if (!res.ok || !payload.success) {
        showToast(
          'error',
          mapHttpErrorToFriendlyMessage(res.status, payload.error, payload.code).message
        );
        return;
      }

      const {
        updatedCount = 0,
        skippedCount = 0,
        failedCount = 0,
        failed = [],
      } = payload.data || {};
      const actionVerb =
        bulkTargetStatus === 'active'
          ? statusFilter === 'archived'
            ? 'reactivated'
            : 'restored to Active'
          : bulkTargetStatus === 'inactive'
          ? 'marked Inactive'
          : 'archived';
      const actionTitle =
        bulkTargetStatus === 'active'
          ? statusFilter === 'archived'
            ? 'Bulk Reactivation Result'
            : 'Bulk Restore Result'
          : bulkTargetStatus === 'inactive'
          ? 'Bulk Inactivation Result'
          : 'Bulk Archive Result';

      setBulkTargetStatus(null);
      setSelectedPatientIds([]);
      fetchSeqRef.current++;
      invalidatePatientDirectoryCache();
      fetchDirectory(true);

      if (failedCount > 0 && Array.isArray(failed)) {
        const patientById = new Map(patients.map((pt) => [pt.id, pt]));
        setBulkResultSummary({
          actionLabel: actionTitle,
          updatedCount,
          skippedCount,
          failedCount,
          failures: failed.map((item: { id?: string; code?: string; reason?: string }) => {
            const pt = item.id ? patientById.get(item.id) : undefined;
            const label = pt
              ? `${pt.full_name} (${pt.patient_code || 'Patient'})`
              : 'Selected Patient';
            return {
              id: item.id || label,
              label,
              reason: mapBulkLifecycleFailureReason(item.code, item.reason),
            };
          }),
        });
      } else {
        const parts: string[] = [`${updatedCount} ${actionVerb}`];
        if (skippedCount > 0) parts.push(`${skippedCount} skipped`);
        showToast('success', `Bulk update complete: ${parts.join(', ')}.`);
      }
    } catch {
      showToast('error', 'Something went wrong while updating selected patients.');
    } finally {
      bulkSubmitInFlightRef.current = false;
      setBulkUpdating(false);
    }
  };

  // Helper for computing Patient Age from Date of Birth
  const formatAge = (dobString: string | null) => {
    if (!dobString) return null;
    try {
      const dob = new Date(dobString);
      const now = new Date();
      let age = now.getFullYear() - dob.getFullYear();
      const m = now.getMonth() - dob.getMonth();
      if (m < 0 || (m === 0 && now.getDate() < dob.getDate())) {
        age--;
      }
      return age >= 0 ? `${age} yrs` : null;
    } catch {
      return null;
    }
  };

  // Helper for Initials Avatar
  const getInitials = (name: string) => {
    const parts = name.trim().split(/\s+/);
    if (parts.length >= 2) {
      return `${parts[0][0]}${parts[parts.length - 1][0]}`.toUpperCase();
    }
    return name.slice(0, 2).toUpperCase() || 'PT';
  };

  // Helper for formatting custom field values
  const formatCustomFieldValue = (val: unknown): string => {
    if (val === null || val === undefined || val === '') return '—';
    if (typeof val === 'boolean') return val ? 'Yes' : 'No';
    if (Array.isArray(val)) {
      return val.map((v) => formatCustomFieldValue(v)).join(', ');
    }
    const s = String(val);
    const optionLabelMap: Record<string, string> = {
      opt_a_pos: 'A Positive (A+)',
      opt_a_neg: 'A Negative (A-)',
      opt_b_pos: 'B Positive (B+)',
      opt_b_neg: 'B Negative (B-)',
      opt_ab_pos: 'AB Positive (AB+)',
      opt_ab_neg: 'AB Negative (AB-)',
      opt_o_pos: 'O Positive (O+)',
      opt_o_neg: 'O Negative (O-)',
      opt_yes: 'Yes',
      opt_no: 'No',
    };
    if (optionLabelMap[s.toLowerCase()]) {
      return optionLabelMap[s.toLowerCase()];
    }
    if (s.startsWith('opt_')) {
      return s
        .slice(4)
        .split('_')
        .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
        .join(' ');
    }
    return s;
  };

  // Smart Search Pre-fill Detection
  const isSearchPhoneCandidate =
    debouncedQuery &&
    /^\+?\d{7,12}$/.test(debouncedQuery.replace(/[\s-]/g, ''));
  const isSearchNameCandidate =
    debouncedQuery &&
    !isSearchPhoneCandidate &&
    !/^PT-\d+$/i.test(debouncedQuery) &&
    debouncedQuery.length >= 3;

  const handleOpenRegisterFromSearch = () => {
    if (isSearchPhoneCandidate) {
      setPrefillMobileForRegister(debouncedQuery.replace(/\D/g, ''));
      setPrefillNameForRegister('');
    } else if (isSearchNameCandidate) {
      setPrefillNameForRegister(debouncedQuery);
      setPrefillMobileForRegister('');
    } else {
      setPrefillMobileForRegister('');
      setPrefillNameForRegister('');
    }
    setIsRegisterOpen(true);
  };

  return (
    <div className="space-y-4">
      {/* Toast Notification */}
      {toastMessage && (
        <div
          className={`fixed bottom-5 right-5 z-50 px-4 py-3 rounded-2xl shadow-xl border text-xs font-bold flex items-center gap-2.5 transition-all animate-in fade-in slide-in-from-bottom-2 ${
            toastMessage.type === 'success'
              ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
              : 'bg-rose-50 border-rose-200 text-rose-800'
          }`}
        >
          {toastMessage.type === 'success' ? (
            <CheckCircle2Icon className="w-4 h-4 text-emerald-600 shrink-0" />
          ) : (
            <AlertCircleIcon className="w-4 h-4 text-rose-600 shrink-0" />
          )}
          <span>{toastMessage.text}</span>
        </div>
      )}

      {/* Five KPI Cards */}
      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-3 sm:gap-3.5 items-stretch">
        {/* Total Patients */}
        <div className="bg-white rounded-2xl border border-slate-200/80 p-3.5 sm:p-4 shadow-2xs flex items-center gap-3">
          <div className="w-10 h-10 rounded-xl bg-sky-50 text-[#009fe3] flex items-center justify-center shrink-0">
            <UsersIcon className="w-5 h-5" />
          </div>
          <div className="min-w-0 flex-1">
            <p className="text-[11px] font-bold text-slate-400 uppercase tracking-wider leading-tight">
              Total Patients
            </p>
            <p className="text-xl font-black text-slate-900 tracking-tight mt-0.5">
              {summary.total}
            </p>
          </div>
        </div>

        {/* Active Patients */}
        <div className="bg-white rounded-2xl border border-slate-200/80 p-3.5 sm:p-4 shadow-2xs flex items-center gap-3">
          <div className="w-10 h-10 rounded-xl bg-emerald-50 text-emerald-600 flex items-center justify-center shrink-0">
            <UserCheckIcon className="w-5 h-5" />
          </div>
          <div className="min-w-0 flex-1">
            <p className="text-[11px] font-bold text-slate-400 uppercase tracking-wider leading-tight">
              Active Patients
            </p>
            <p className="text-xl font-black text-emerald-600 tracking-tight mt-0.5">
              {summary.active}
            </p>
          </div>
        </div>

        {/* Inactive Patients */}
        <div className="bg-white rounded-2xl border border-slate-200/80 p-3.5 sm:p-4 shadow-2xs flex items-center gap-3">
          <div className="w-10 h-10 rounded-xl bg-amber-50 text-amber-600 flex items-center justify-center shrink-0">
            <ClockIcon className="w-5 h-5" />
          </div>
          <div className="min-w-0 flex-1">
            <p className="text-[11px] font-bold text-slate-400 uppercase tracking-wider leading-tight">
              Inactive Patients
            </p>
            <p className="text-xl font-black text-amber-600 tracking-tight mt-0.5">
              {summary.inactive}
            </p>
          </div>
        </div>

        {/* Archived Patients */}
        <div className="bg-white rounded-2xl border border-slate-200/80 p-3.5 sm:p-4 shadow-2xs flex items-center gap-3">
          <div className="w-10 h-10 rounded-xl bg-slate-100 text-slate-600 flex items-center justify-center shrink-0">
            <ArchiveIcon className="w-5 h-5" />
          </div>
          <div className="min-w-0 flex-1">
            <p className="text-[11px] font-bold text-slate-400 uppercase tracking-wider leading-tight">
              Archived Patients
            </p>
            <p className="text-xl font-black text-slate-700 tracking-tight mt-0.5">
              {summary.archived}
            </p>
          </div>
        </div>

        {/* Registered This Week */}
        <div className="bg-white rounded-2xl border border-slate-200/80 p-3.5 sm:p-4 shadow-2xs flex items-center gap-3 col-span-2 sm:col-span-1 lg:col-span-1">
          <div className="w-10 h-10 rounded-xl bg-indigo-50 text-indigo-600 flex items-center justify-center shrink-0">
            <CalendarIcon className="w-5 h-5" />
          </div>
          <div className="min-w-0 flex-1">
            <p className="text-[11px] font-bold text-slate-400 uppercase tracking-wider leading-tight">
              Registered This Week
            </p>
            <p className="text-xl font-black text-indigo-600 tracking-tight mt-0.5">
              {summary.recentlyRegistered}
            </p>
          </div>
        </div>
      </div>

      {/* 3. Search and Action Buttons Toolbar */}
      <div className="flex flex-col xl:flex-row xl:flex-wrap items-stretch xl:items-start gap-2.5 xl:gap-3">
        {/* Search Mode Toggle + Search Field */}
        <div className="flex-1 min-w-0 sm:min-w-[320px] space-y-1.5">
          <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2">
            <div
              data-testid="directory-search-mode-toggle"
              className="inline-flex items-center p-0.5 rounded-xl bg-slate-100 border border-slate-200/90 text-xs font-bold shrink-0 self-start sm:self-auto"
            >
              <button
                type="button"
                data-testid="directory-search-mode-general"
                onClick={() => {
                  if (searchMode !== 'general') {
                    searchAbortRef.current?.abort();
                    setSearchMode('general');
                    setSearchQuery('');
                    setDebouncedQuery('');
                    setCurrentPage(1);
                    setSelectedPatientIds([]);
                  }
                }}
                className={`px-3 py-2 rounded-lg transition-all cursor-pointer whitespace-nowrap ${
                  searchMode === 'general'
                    ? 'bg-white text-slate-900 shadow-2xs'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                General Search
              </button>
              <button
                type="button"
                data-testid="directory-search-mode-patient-number"
                onClick={() => {
                  if (searchMode !== 'patient_number') {
                    searchAbortRef.current?.abort();
                    setSearchMode('patient_number');
                    setSearchQuery('');
                    setDebouncedQuery('');
                    setCurrentPage(1);
                    setSelectedPatientIds([]);
                  }
                }}
                className={`px-3 py-2 rounded-lg transition-all cursor-pointer whitespace-nowrap ${
                  searchMode === 'patient_number'
                    ? 'bg-white text-[#009fe3] shadow-2xs'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                Patient Number
              </button>
            </div>

            <div className="relative flex-1 min-w-0">
              <SearchIcon className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="text"
                inputMode={searchMode === 'patient_number' ? 'numeric' : 'text'}
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder={
                  searchMode === 'patient_number'
                    ? 'Enter patient number digits (e.g. 23 for PT-000023)...'
                    : 'Search patients by name, mobile, or ID (PT-...)'
                }
                aria-label="Search patients directory"
                className={`w-full h-11 pl-10 pr-9 rounded-xl border text-xs font-medium focus:outline-hidden focus:ring-2 transition-all bg-white shadow-2xs placeholder:text-slate-400 text-slate-800 ${
                  searchValidationError
                    ? 'border-rose-400 focus:border-rose-500 focus:ring-rose-100'
                    : 'border-slate-200/90 focus:border-[#009fe3] focus:ring-sky-100'
                }`}
              />
              {searchQuery && (
                <button
                  type="button"
                  onClick={() => {
                    setSearchQuery('');
                    setDebouncedQuery('');
                  }}
                  className="absolute right-3 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600 cursor-pointer p-0.5"
                  title="Clear Search"
                >
                  <XIcon className="w-3.5 h-3.5" />
                </button>
              )}
            </div>
          </div>

          {searchValidationError && (
            <p
              data-testid="directory-search-validation-error"
              className="text-[11px] font-semibold text-rose-600 pl-1"
            >
              {searchValidationError}
            </p>
          )}
        </div>

        {/* Action Buttons Together on Right */}
        <div className="flex flex-wrap items-center gap-2 sm:gap-2.5 xl:shrink-0">
          {canImport && (
            <button
              type="button"
              disabled={isWriteLocked}
              onClick={() => {
                setResumeImportJob(null);
                setIsImportWizardOpen(true);
              }}
              className="h-11 inline-flex items-center justify-center gap-2 px-3.5 rounded-xl bg-white hover:bg-[#F0F9FF] disabled:bg-slate-100 disabled:text-slate-400 border border-slate-200/90 text-xs font-bold text-[#042451] shadow-2xs transition-colors cursor-pointer whitespace-nowrap"
              title="Import Patients from Excel"
            >
              <UploadIcon className="w-4 h-4 text-[#009FE3]" />
              <span>Import Patients</span>
            </button>
          )}

          {canExport && (
            <button
              type="button"
              onClick={() => setIsExportDialogOpen(true)}
              className="h-11 inline-flex items-center justify-center gap-2 px-3.5 rounded-xl bg-white hover:bg-[#F0F9FF] border border-slate-200/90 text-xs font-bold text-[#042451] shadow-2xs transition-colors cursor-pointer whitespace-nowrap"
              title="Export Patients to Excel"
            >
              <DownloadIcon className="w-4 h-4 text-[#009FE3]" />
              <span>Export Patients</span>
            </button>
          )}

          {(canImport || canExport) && (
            <button
              type="button"
              onClick={() => setIsImportHistoryOpen(true)}
              className="h-11 inline-flex items-center justify-center gap-2 px-3.5 rounded-xl bg-white hover:bg-slate-50 border border-slate-200/90 text-xs font-bold text-slate-700 shadow-2xs transition-colors cursor-pointer whitespace-nowrap"
              title="View Patient Import and Export History"
            >
              <HistoryIcon className="w-4 h-4 text-[#009FE3]" />
              <span>Import/Export History</span>
            </button>
          )}

          <button
            type="button"
            onClick={() => fetchDirectory(true)}
            disabled={refreshing || loading}
            className="h-11 inline-flex items-center justify-center gap-2 px-4 rounded-xl bg-white hover:bg-slate-50 border border-slate-200/90 text-xs font-bold text-slate-700 shadow-2xs transition-colors cursor-pointer disabled:opacity-50"
            title="Refresh Directory"
          >
            <RefreshCwIcon
              className={`w-3.5 h-3.5 text-[#009fe3] ${refreshing ? 'animate-spin' : ''}`}
            />
            <span>Refresh</span>
          </button>

          <button
            type="button"
            disabled={!canRegister || isWriteLocked}
            onClick={() => {
              setPrefillMobileForRegister('');
              setPrefillNameForRegister('');
              setIsRegisterOpen(true);
            }}
            className="h-11 inline-flex items-center justify-center gap-2 px-4.5 rounded-xl bg-[#009fe3] hover:bg-[#008bc7] disabled:bg-slate-100 disabled:text-slate-400 text-white text-xs font-bold shadow-xs transition-colors cursor-pointer whitespace-nowrap"
          >
            <PlusIcon className="w-4 h-4" />
            <span>New Patient</span>
          </button>
        </div>
      </div>

      {/* 4. Patient List Container */}
      <div className="bg-white rounded-3xl border border-slate-200/90 shadow-2xs overflow-hidden">
        {/* Status Filter Tabs */}
        <div className="p-3 sm:p-3.5 border-b border-slate-100 flex items-center justify-between">
          <div className="flex items-center gap-1.5 p-1 bg-slate-50 rounded-2xl border border-slate-200/70 overflow-x-auto">
            <button
              type="button"
              onClick={() => {
                setStatusFilter('all');
                setCurrentPage(1);
                setSelectedPatientIds([]);
              }}
              className={`px-3.5 py-1.5 rounded-xl text-xs font-bold transition-all cursor-pointer whitespace-nowrap ${
                statusFilter === 'all'
                  ? 'bg-white text-slate-900 shadow-2xs border border-slate-200/80 font-black'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              All Patients <span className="ml-1 text-[10px] text-slate-400 font-normal">({summary.total})</span>
            </button>
            <button
              type="button"
              onClick={() => {
                setStatusFilter('active');
                setCurrentPage(1);
                setSelectedPatientIds([]);
              }}
              className={`px-3.5 py-1.5 rounded-xl text-xs font-bold transition-all cursor-pointer whitespace-nowrap ${
                statusFilter === 'active'
                  ? 'bg-white text-emerald-700 shadow-2xs border border-emerald-200/80 font-black'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              Active <span className="ml-1 text-[10px] text-emerald-600/70 font-normal">({summary.active})</span>
            </button>
            <button
              type="button"
              onClick={() => {
                setStatusFilter('inactive');
                setCurrentPage(1);
                setSelectedPatientIds([]);
              }}
              className={`px-3.5 py-1.5 rounded-xl text-xs font-bold transition-all cursor-pointer whitespace-nowrap ${
                statusFilter === 'inactive'
                  ? 'bg-white text-amber-700 shadow-2xs border border-amber-200/80 font-black'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              Inactive <span className="ml-1 text-[10px] text-amber-600/70 font-normal">({summary.inactive})</span>
            </button>
            <button
              type="button"
              onClick={() => {
                setStatusFilter('archived');
                setCurrentPage(1);
                setSelectedPatientIds([]);
              }}
              className={`px-3.5 py-1.5 rounded-xl text-xs font-bold transition-all cursor-pointer whitespace-nowrap ${
                statusFilter === 'archived'
                  ? 'bg-white text-slate-700 shadow-2xs border border-slate-300 font-black'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              Archived <span className="ml-1 text-[10px] text-slate-400 font-normal">({summary.archived})</span>
            </button>
          </div>
        </div>

        {/* Smart Search Shortcut Banner when Search yields No Match */}
        {!loading && patients.length === 0 && debouncedQuery && (
          <div className="p-6 bg-sky-50/50 border-b border-sky-100/80 text-center">
            <div className="max-w-md mx-auto space-y-3">
              <div className="w-10 h-10 rounded-2xl bg-[#009fe3]/10 text-[#009fe3] flex items-center justify-center mx-auto">
                <SearchIcon className="w-5 h-5" />
              </div>
              <div>
                <h4 className="text-sm font-extrabold text-slate-900">
                  {isSearchPhoneCandidate
                    ? 'No patient found for this mobile number.'
                    : `No patients match "${debouncedQuery}".`}
                </h4>
                <p className="text-xs text-slate-500 mt-1">
                  You can register a new patient profile immediately. The searched value will be pre-filled automatically.
                </p>
              </div>

              {canRegister && !isWriteLocked && (
                <button
                  type="button"
                  onClick={handleOpenRegisterFromSearch}
                  className="inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-[#009fe3] hover:bg-[#008bc7] text-white text-xs font-bold transition-colors cursor-pointer shadow-xs"
                >
                  <PlusIcon className="w-4 h-4" />
                  <span>+ Register New Patient</span>
                </button>
              )}
            </div>
          </div>
        )}

        {/* Error Banner */}
        {errorMsg && (
          <div className="p-4 bg-rose-50 border-b border-rose-100 text-rose-700 text-xs font-bold flex items-center gap-2">
            <AlertCircleIcon className="w-4 h-4 shrink-0" />
            <span>{errorMsg}</span>
          </div>
        )}

        {/* Bulk Selection Toolbar */}
        {canBulkDeactivate && activeSelectedIds.length > 0 && (
          <div className="px-4 py-2.5 bg-sky-50/90 border-b border-sky-200/80 flex flex-wrap items-center justify-between gap-2.5">
            <div className="flex items-center gap-2 text-xs font-extrabold text-[#042451]">
              <CheckCircle2Icon className="w-4 h-4 text-[#009FE3] shrink-0" />
              <span>
                {activeSelectedIds.length} patient{activeSelectedIds.length === 1 ? '' : 's'} selected
              </span>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={bulkUpdating}
                onClick={() => setSelectedPatientIds([])}
                className="px-3 py-1.5 rounded-xl bg-white hover:bg-slate-50 border border-slate-200 text-slate-700 text-xs font-bold transition-colors cursor-pointer"
              >
                Clear Selection
              </button>
              {canBulkMarkInactive && (
                <button
                  type="button"
                  disabled={bulkUpdating}
                  onClick={() => setBulkTargetStatus('inactive')}
                  className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-xl bg-amber-600 hover:bg-amber-700 text-white text-xs font-bold shadow-2xs transition-colors cursor-pointer disabled:opacity-50"
                >
                  <UserXIcon className="w-3.5 h-3.5" />
                  <span>Mark as Inactive</span>
                </button>
              )}
              {canBulkRestore && (
                <button
                  type="button"
                  disabled={bulkUpdating}
                  onClick={() => setBulkTargetStatus('active')}
                  className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold shadow-2xs transition-colors cursor-pointer disabled:opacity-50"
                >
                  <RotateCcwIcon className="w-3.5 h-3.5" />
                  <span>Restore</span>
                </button>
              )}
              {canBulkArchive && (
                <button
                  type="button"
                  disabled={bulkUpdating}
                  onClick={() => setBulkTargetStatus('archived')}
                  className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-xl bg-slate-700 hover:bg-slate-800 text-white text-xs font-bold shadow-2xs transition-colors cursor-pointer disabled:opacity-50"
                >
                  <ArchiveIcon className="w-3.5 h-3.5" />
                  <span>Archive</span>
                </button>
              )}
              {canBulkReactivate && (
                <button
                  type="button"
                  disabled={bulkUpdating}
                  onClick={() => setBulkTargetStatus('active')}
                  className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold shadow-2xs transition-colors cursor-pointer disabled:opacity-50"
                >
                  <RotateCcwIcon className="w-3.5 h-3.5" />
                  <span>Reactivate</span>
                </button>
              )}
            </div>
          </div>
        )}

        {/* Directory Table */}
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs border-collapse">
            <thead>
              <tr className="bg-slate-50/70 border-b border-slate-100 text-[11px] font-extrabold text-slate-500 uppercase tracking-wider">
                {canBulkDeactivate && (
                  <th className="py-3 pl-4 pr-2 w-10">
                    <input
                      type="checkbox"
                      aria-label="Select all patients on this page"
                      checked={allEligibleSelected}
                      disabled={loading || eligiblePagePatients.length === 0}
                      onChange={toggleSelectAllEligible}
                      className="w-4 h-4 rounded border-slate-300 text-[#009FE3] focus:ring-[#009FE3] cursor-pointer disabled:opacity-40"
                    />
                  </th>
                )}
                <th className="py-3 px-4 whitespace-nowrap">Patient ID</th>
                <th className="py-3 px-4">Patient Name</th>
                <th className="py-3 px-4 whitespace-nowrap">Age / Gender</th>
                <th className="py-3 px-4 whitespace-nowrap">Mobile Number</th>
                <th className="py-3 px-4 whitespace-nowrap">Registered At</th>
                <th className="py-3 px-4 whitespace-nowrap">Registration Date</th>
                <th className="py-3 px-4">Status</th>
                <th className="py-3 px-4 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {loading ? (
                <tr>
                  <td colSpan={canBulkDeactivate ? 9 : 8} className="py-16 text-center text-slate-400">
                    <div className="flex flex-col items-center justify-center gap-2">
                      <RefreshCwIcon className="w-6 h-6 text-[#009fe3] animate-spin" />
                      <span className="text-xs font-bold text-slate-600">Loading patients directory...</span>
                    </div>
                  </td>
                </tr>
              ) : patients.length === 0 ? (
                <tr>
                  <td colSpan={canBulkDeactivate ? 9 : 8} className="py-16 text-center text-slate-400">
                    <div className="flex flex-col items-center justify-center gap-2">
                      <UsersIcon className="w-8 h-8 text-slate-300" />
                      <p className="text-xs font-bold text-slate-600">No patients found</p>
                      <p className="text-[11px] text-slate-400">
                        {debouncedQuery
                          ? 'Try adjusting your search terms or filters.'
                          : 'No patient records currently exist in this category.'}
                      </p>
                    </div>
                  </td>
                </tr>
              ) : (
                patients.map((pt) => {
                  const ageDisplay = formatAge(pt.date_of_birth);
                  const isSelected = selectedSet.has(pt.id);
                  return (
                    <tr
                      key={pt.id}
                      className={`hover:bg-slate-50/80 transition-colors group cursor-default ${
                        isSelected ? 'bg-sky-50/50' : ''
                      }`}
                    >
                      {canBulkDeactivate && (
                        <td className="py-3 pl-4 pr-2 w-10">
                          <input
                            type="checkbox"
                            aria-label={`Select ${pt.full_name}`}
                            checked={isSelected}
                            disabled={bulkUpdating}
                            onChange={() => toggleSelectPatient(pt.id)}
                            className="w-4 h-4 rounded border-slate-300 text-[#009FE3] focus:ring-[#009FE3] cursor-pointer disabled:opacity-30 disabled:cursor-not-allowed"
                          />
                        </td>
                      )}
                      {/* 1. Patient Code / ID */}
                      <td className="py-3 px-4 font-mono font-bold text-slate-700 whitespace-nowrap">
                        <span className="px-2 py-0.5 rounded-md bg-sky-50 border border-sky-200/70 text-[#009fe3] text-[11px]">
                          {pt.patient_code}
                        </span>
                      </td>

                      {/* 2. Patient Name & Avatar */}
                      <td className="py-3 px-4">
                        <div className="flex items-center gap-3">
                          <div className="w-8 h-8 rounded-full bg-gradient-to-tr from-[#009fe3]/20 to-sky-100 text-[#009fe3] font-black text-xs flex items-center justify-center shrink-0">
                            {getInitials(pt.full_name)}
                          </div>
                          <div className="min-w-0">
                            <span className="font-extrabold text-slate-900 group-hover:text-[#009fe3] transition-colors truncate block">
                              {pt.full_name}
                            </span>
                            {pt.email && (
                              <span className="text-[10px] text-slate-400 truncate block">
                                {pt.email}
                              </span>
                            )}
                          </div>
                        </div>
                      </td>

                      {/* 3. Age / Gender */}
                      <td className="py-3 px-4 text-slate-600 font-medium whitespace-nowrap">
                        {ageDisplay ? (
                          <span>
                            {ageDisplay} <span className="text-slate-300">/</span> {pt.gender || '—'}
                          </span>
                        ) : (
                          <span className="capitalize">{pt.gender || '—'}</span>
                        )}
                      </td>

                      {/* 4. Mobile Number */}
                      <td className="py-3 px-4 whitespace-nowrap">
                        {pt.mobile ? (
                          <a
                            href={`tel:${pt.mobile}`}
                            className="font-mono text-slate-700 hover:text-[#009fe3] transition-colors font-medium inline-flex items-center gap-1.5"
                          >
                            <PhoneIcon className="w-3 h-3 text-slate-400" />
                            <span>{pt.mobile}</span>
                          </a>
                        ) : (
                          <span className="text-slate-400 font-mono text-[11px]">No mobile</span>
                        )}
                      </td>

                      {/* 5. Registered At (Branch) */}
                      <td className="py-3 px-4 text-slate-600 font-medium">
                        <div className="inline-flex items-center gap-1.5 text-slate-600">
                          <BuildingIcon className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                          <span className="truncate max-w-[130px]">
                            {pt.clinic_name || activeBranch?.name || 'Main Branch'}
                          </span>
                        </div>
                      </td>

                      {/* 6. Registration Date */}
                      <td className="py-3 px-4 text-slate-500 font-medium text-[11px] whitespace-nowrap">
                        {new Date(pt.created_at).toLocaleDateString('en-IN', {
                          day: '2-digit',
                          month: 'short',
                          year: 'numeric',
                        })}
                      </td>

                      {/* 7. Status Badge */}
                      <td className="py-3 px-4 whitespace-nowrap">
                        {pt.status === 'active' ? (
                          <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full bg-emerald-50 text-emerald-700 border border-emerald-200/80 text-[10px] font-extrabold">
                            <span className="w-1.5 h-1.5 rounded-full bg-emerald-500" />
                            Active
                          </span>
                        ) : pt.status === 'inactive' ? (
                          <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full bg-amber-50 text-amber-700 border border-amber-200/80 text-[10px] font-extrabold">
                            <span className="w-1.5 h-1.5 rounded-full bg-amber-500" />
                            Inactive
                          </span>
                        ) : (
                          <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full bg-slate-100 text-slate-600 border border-slate-200 text-[10px] font-extrabold">
                            <span className="w-1.5 h-1.5 rounded-full bg-slate-400" />
                            Archived
                          </span>
                        )}
                      </td>

                      {/* 8. Quick Actions */}
                      <td className="py-3 px-4 text-right whitespace-nowrap">
                        <div className="flex items-center justify-end gap-1.5">
                          {/* View Details Drawer */}
                          <button
                            type="button"
                            onClick={() => setSelectedPatientForDetails(pt)}
                            className="p-1.5 rounded-lg text-slate-400 hover:text-slate-800 hover:bg-slate-100 transition-colors cursor-pointer"
                            title="View Patient Record"
                          >
                            <EyeIcon className="w-4 h-4" />
                          </button>

                          {/* Front Desk Token Quick Action */}
                          {canManageQueue && !isWriteLocked && (
                            <button
                              type="button"
                              onClick={() => {
                                router.push(`/reception?search=${encodeURIComponent(pt.patient_code)}`);
                              }}
                              className="p-1.5 rounded-lg text-[#009fe3] hover:text-[#008bc7] hover:bg-sky-50 transition-colors cursor-pointer"
                              title="Issue Token / Check-in on Front Desk"
                            >
                              <TicketIcon className="w-4 h-4" />
                            </button>
                          )}

                          {/* Restore / Inactivate Action */}
                          {pt.status !== 'active' ? (
                            <button
                              type="button"
                              disabled={isWriteLocked}
                              onClick={() =>
                                setStatusActionTarget({
                                  patient: pt,
                                  newStatus: 'active',
                                })
                              }
                              className="px-2 py-1 rounded-lg bg-emerald-50 hover:bg-emerald-100 text-emerald-700 text-[11px] font-bold transition-colors cursor-pointer inline-flex items-center gap-1 border border-emerald-200/70"
                              title="Restore Patient to Active"
                            >
                              <RotateCcwIcon className="w-3 h-3" />
                              <span>Restore</span>
                            </button>
                          ) : (
                            <button
                              type="button"
                              disabled={isWriteLocked}
                              onClick={() =>
                                setStatusActionTarget({
                                  patient: pt,
                                  newStatus: 'inactive',
                                })
                              }
                              className="p-1.5 rounded-lg text-slate-400 hover:text-amber-600 hover:bg-amber-50 transition-colors cursor-pointer"
                              title="Mark Patient Inactive"
                            >
                              <UserXIcon className="w-4 h-4" />
                            </button>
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

        {/* Pagination Footer */}
        <div className="p-4 border-t border-slate-100 bg-slate-50/50 flex flex-col sm:flex-row items-center justify-between gap-3 text-xs text-slate-500 font-medium">
          <div>
            Showing{' '}
            <span className="font-bold text-slate-800">
              {totalCount === 0 ? 0 : (currentPage - 1) * pageSize + 1}
            </span>
            –
            <span className="font-bold text-slate-800">
              {Math.min(currentPage * pageSize, totalCount)}
            </span>{' '}
            of <span className="font-bold text-slate-800">{totalCount}</span> patients
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={currentPage <= 1 || loading}
              onClick={() => setCurrentPage((p) => Math.max(1, p - 1))}
              className="p-2 rounded-xl border border-slate-200 bg-white hover:bg-slate-50 text-slate-600 disabled:opacity-40 transition-colors cursor-pointer shadow-2xs"
              title="Previous Page"
            >
              <ChevronLeftIcon className="w-4 h-4" />
            </button>
            <span className="text-xs font-bold text-slate-700 px-2">
              Page {currentPage} of {totalPages}
            </span>
            <button
              type="button"
              disabled={currentPage >= totalPages || loading}
              onClick={() => setCurrentPage((p) => Math.min(totalPages, p + 1))}
              className="p-2 rounded-xl border border-slate-200 bg-white hover:bg-slate-50 text-slate-600 disabled:opacity-40 transition-colors cursor-pointer shadow-2xs"
              title="Next Page"
            >
              <ChevronRightIcon className="w-4 h-4" />
            </button>
          </div>
        </div>
      </div>

      {/* Patient Registration Modal (Shared Horizontal Redesign) */}
      <PatientRegistrationModal
        isOpen={isRegisterOpen}
        onClose={() => setIsRegisterOpen(false)}
        prefillMobile={prefillMobileForRegister}
        prefillFullName={prefillNameForRegister}
        onSuccess={(createdPt) => {
          showToast('success', `Registered ${createdPt.full_name} (${createdPt.patient_code})`);
          invalidatePatientDirectoryCache();
          fetchDirectory(true);
        }}
      />

      {/* Patient Details Drawer / Modal */}
      {selectedPatientForDetails && (
        <div
          onClick={(e) => {
            if (e.target === e.currentTarget) setSelectedPatientForDetails(null);
          }}
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/50 backdrop-blur-xs animate-in fade-in duration-150"
        >
          <div className="bg-white rounded-3xl border border-slate-200 shadow-2xl max-w-lg w-full max-h-[90vh] flex flex-col overflow-hidden">
            {/* Drawer Header */}
            <div className="p-5 border-b border-slate-100 flex items-center justify-between bg-sky-50/40 shrink-0">
              <div className="flex items-center gap-3">
                <div className="w-10 h-10 rounded-2xl bg-[#009fe3]/10 text-[#009fe3] flex items-center justify-center font-black text-sm">
                  {getInitials(selectedPatientForDetails.full_name)}
                </div>
                <div>
                  <h3 className="text-base font-extrabold text-slate-900">
                    {selectedPatientForDetails.full_name}
                  </h3>
                  <span className="font-mono text-xs font-bold text-[#009fe3]">
                    {selectedPatientForDetails.patient_code}
                  </span>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setSelectedPatientForDetails(null)}
                className="p-2 rounded-xl text-slate-400 hover:text-slate-700 hover:bg-slate-100 cursor-pointer transition-colors"
                title="Close Profile"
              >
                <XIcon className="w-4 h-4" />
              </button>
            </div>

            {/* Details Content */}
            <div className="p-6 overflow-y-auto space-y-5 text-xs">
              <div className="grid grid-cols-2 gap-4 pb-4 border-b border-slate-100">
                <div>
                  <p className="text-[11px] font-bold text-slate-400 uppercase tracking-wider">Status</p>
                  <p className="mt-1 font-bold text-slate-800 capitalize">{selectedPatientForDetails.status}</p>
                </div>
                <div>
                  <p className="text-[11px] font-bold text-slate-400 uppercase tracking-wider">Gender</p>
                  <p className="mt-1 font-bold text-slate-800 capitalize">{selectedPatientForDetails.gender || 'Not specified'}</p>
                </div>
                <div>
                  <p className="text-[11px] font-bold text-slate-400 uppercase tracking-wider">Date of Birth</p>
                  <p className="mt-1 font-bold text-slate-800">
                    {selectedPatientForDetails.date_of_birth
                      ? `${selectedPatientForDetails.date_of_birth} (${formatAge(selectedPatientForDetails.date_of_birth)})`
                      : '—'}
                  </p>
                </div>
                <div>
                  <p className="text-[11px] font-bold text-slate-400 uppercase tracking-wider">Registered At</p>
                  <p className="mt-1 font-bold text-slate-800">
                    {selectedPatientForDetails.clinic_name || activeBranch?.name || 'Main Branch'}
                  </p>
                </div>
              </div>

              {/* Contact Information */}
              <div className="space-y-3 pb-4 border-b border-slate-100">
                <p className="text-[11px] font-extrabold text-slate-900 uppercase tracking-wider">Contact & Address</p>
                <div className="flex items-center gap-2 text-slate-700">
                  <PhoneIcon className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                  <span className="font-mono font-medium">{selectedPatientForDetails.mobile || 'No mobile provided'}</span>
                </div>
                <div className="flex items-center gap-2 text-slate-700">
                  <MailIcon className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                  <span className="font-medium">{selectedPatientForDetails.email || 'No email provided'}</span>
                </div>
                <div className="flex items-start gap-2 text-slate-700">
                  <MapPinIcon className="w-3.5 h-3.5 text-slate-400 shrink-0 mt-0.5" />
                  <span className="font-medium leading-relaxed">{selectedPatientForDetails.address || 'No residential address recorded'}</span>
                </div>
              </div>

              {/* Dynamic Custom Fields */}
              {selectedPatientForDetails.custom_fields &&
                Object.keys(selectedPatientForDetails.custom_fields).length > 0 && (
                  <div className="space-y-2">
                    <p className="text-[11px] font-extrabold text-slate-900 uppercase tracking-wider">
                      Additional Patient Information
                    </p>
                    <div className="p-3.5 rounded-2xl bg-slate-50 border border-slate-100 space-y-2.5">
                      {Object.entries(selectedPatientForDetails.custom_fields).map(([key, val]) => (
                        <div key={key} className="flex items-center justify-between text-xs">
                          <span className="font-bold text-slate-500 capitalize">
                            {key.replace(/_/g, ' ')}:
                          </span>
                          <span className="font-extrabold text-slate-800">
                            {formatCustomFieldValue(val)}
                          </span>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
            </div>

            {/* Drawer Footer */}
            <div className="p-4 border-t border-slate-100 bg-slate-50 flex items-center justify-between shrink-0">
              <span className="text-[11px] text-slate-400 font-medium">
                Registered on{' '}
                {new Date(selectedPatientForDetails.created_at).toLocaleDateString('en-IN', {
                  day: '2-digit',
                  month: 'short',
                  year: 'numeric',
                })}
              </span>
              <button
                type="button"
                onClick={() => setSelectedPatientForDetails(null)}
                className="px-4 py-2 rounded-xl bg-white border border-slate-200 hover:bg-slate-50 text-slate-700 text-xs font-bold transition-colors cursor-pointer"
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Status Confirmation Modal (Restore / Inactivate) */}
      {statusActionTarget && (
        <div
          onClick={(e) => {
            if (e.target === e.currentTarget) setStatusActionTarget(null);
          }}
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/50 backdrop-blur-xs animate-in fade-in duration-150"
        >
          <div className="bg-white rounded-3xl border border-slate-200 shadow-2xl max-w-sm w-full p-6 text-center space-y-4">
            <div
              className={`w-12 h-12 rounded-2xl mx-auto flex items-center justify-center ${
                statusActionTarget.newStatus === 'active'
                  ? 'bg-emerald-50 text-emerald-600'
                  : 'bg-amber-50 text-amber-600'
              }`}
            >
              {statusActionTarget.newStatus === 'active' ? (
                <RotateCcwIcon className="w-6 h-6" />
              ) : (
                <UserXIcon className="w-6 h-6" />
              )}
            </div>

            <div>
              <h4 className="text-base font-extrabold text-slate-900">
                {statusActionTarget.newStatus === 'active' ? 'Restore Patient?' : 'Mark Patient Inactive?'}
              </h4>
              <p className="text-xs text-slate-500 mt-1">
                {statusActionTarget.newStatus === 'active'
                  ? `Restore ${statusActionTarget.patient.full_name} (${statusActionTarget.patient.patient_code}) back to active status. All historical records remain intact.`
                  : `Mark ${statusActionTarget.patient.full_name} (${statusActionTarget.patient.patient_code}) as inactive. The record will remain fully accessible in the directory.`}
              </p>
            </div>

            <div className="flex items-center justify-center gap-2.5 pt-2">
              <button
                type="button"
                disabled={statusUpdating}
                onClick={() => setStatusActionTarget(null)}
                className="px-4 py-2 rounded-xl border border-slate-200 hover:bg-slate-50 text-slate-600 text-xs font-bold transition-colors cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={statusUpdating}
                onClick={handleUpdateStatusConfirm}
                className={`px-4 py-2 rounded-xl text-white text-xs font-bold transition-colors cursor-pointer shadow-xs ${
                  statusActionTarget.newStatus === 'active'
                    ? 'bg-emerald-600 hover:bg-emerald-700'
                    : 'bg-amber-600 hover:bg-amber-700'
                }`}
              >
                {statusUpdating ? 'Updating...' : statusActionTarget.newStatus === 'active' ? 'Confirm Restore' : 'Confirm Inactivate'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Bulk Lifecycle Confirmation Modal */}
      {bulkTargetStatus && (
        <div
          onClick={(e) => {
            if (e.target === e.currentTarget && !bulkUpdating) setBulkTargetStatus(null);
          }}
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/50 backdrop-blur-xs animate-in fade-in duration-150"
        >
          <div className="bg-white rounded-3xl border border-slate-200 shadow-2xl max-w-md w-full p-6 text-center space-y-4">
            <div
              className={`w-12 h-12 rounded-2xl mx-auto flex items-center justify-center ${
                bulkTargetStatus === 'active'
                  ? 'bg-emerald-50 text-emerald-600'
                  : bulkTargetStatus === 'inactive'
                  ? 'bg-amber-50 text-amber-600'
                  : 'bg-slate-100 text-slate-700'
              }`}
            >
              {bulkTargetStatus === 'active' ? (
                <RotateCcwIcon className="w-6 h-6" />
              ) : bulkTargetStatus === 'inactive' ? (
                <UserXIcon className="w-6 h-6" />
              ) : (
                <ArchiveIcon className="w-6 h-6" />
              )}
            </div>
            <div>
              <h4 className="text-base font-extrabold text-slate-900">
                {bulkTargetStatus === 'active'
                  ? `Restore ${activeSelectedIds.length} Patient${activeSelectedIds.length === 1 ? '' : 's'} to Active?`
                  : bulkTargetStatus === 'inactive'
                  ? `Mark ${activeSelectedIds.length} Patient${activeSelectedIds.length === 1 ? '' : 's'} Inactive?`
                  : `Archive ${activeSelectedIds.length} Patient${activeSelectedIds.length === 1 ? '' : 's'}?`}
              </h4>
              <p className="text-xs text-slate-500 mt-1.5 leading-relaxed">
                {bulkTargetStatus === 'active'
                  ? 'Eligible inactive or archived patients will be restored to active status. All historical clinical and billing records remain intact.'
                  : 'Eligible patients will transition to the selected status. All patient profiles, clinical visits, prescriptions, and billing records are permanently retained and never deleted.'}
              </p>
            </div>
            <div className="flex items-center justify-center gap-2.5 pt-2">
              <button
                type="button"
                disabled={bulkUpdating}
                onClick={() => setBulkTargetStatus(null)}
                className="px-4 py-2 rounded-xl border border-slate-200 hover:bg-slate-50 text-slate-600 text-xs font-bold transition-colors cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={bulkUpdating}
                onClick={handleBulkLifecycleConfirm}
                className={`px-4 py-2 rounded-xl text-white text-xs font-bold transition-colors cursor-pointer shadow-xs disabled:opacity-50 ${
                  bulkTargetStatus === 'active'
                    ? 'bg-emerald-600 hover:bg-emerald-700'
                    : bulkTargetStatus === 'inactive'
                    ? 'bg-amber-600 hover:bg-amber-700'
                    : 'bg-slate-700 hover:bg-slate-800'
                }`}
              >
                {bulkUpdating
                  ? 'Updating...'
                  : bulkTargetStatus === 'active'
                  ? 'Confirm Restore'
                  : bulkTargetStatus === 'inactive'
                  ? 'Confirm Mark Inactive'
                  : 'Confirm Archive'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Bulk Action Result Dialog (Partial / Full Failures) */}
      {bulkResultSummary && (
        <div
          onClick={(e) => {
            if (e.target === e.currentTarget) setBulkResultSummary(null);
          }}
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/50 backdrop-blur-xs animate-in fade-in duration-150"
        >
          <div className="bg-white rounded-3xl border border-slate-200 shadow-2xl max-w-lg w-full p-6 space-y-4">
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-center gap-3">
                <div className="w-10 h-10 rounded-2xl bg-amber-50 text-amber-600 flex items-center justify-center shrink-0">
                  <AlertCircleIcon className="w-5 h-5" />
                </div>
                <div>
                  <h4 className="text-base font-extrabold text-slate-900">
                    {bulkResultSummary.actionLabel}
                  </h4>
                  <p className="text-xs text-slate-500 mt-0.5">
                    Review which patients could not be updated and why.
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setBulkResultSummary(null)}
                className="p-1.5 rounded-xl text-slate-400 hover:text-slate-700 hover:bg-slate-100 cursor-pointer"
                title="Close"
              >
                <XIcon className="w-4 h-4" />
              </button>
            </div>

            <div className="grid grid-cols-3 gap-2 text-center text-xs">
              <div className="p-2.5 rounded-2xl bg-emerald-50 border border-emerald-200/70">
                <p className="text-[10px] font-bold text-emerald-700 uppercase">Updated</p>
                <p className="text-lg font-black text-emerald-700">{bulkResultSummary.updatedCount}</p>
              </div>
              <div className="p-2.5 rounded-2xl bg-slate-50 border border-slate-200">
                <p className="text-[10px] font-bold text-slate-500 uppercase">Skipped</p>
                <p className="text-lg font-black text-slate-700">{bulkResultSummary.skippedCount}</p>
              </div>
              <div className="p-2.5 rounded-2xl bg-rose-50 border border-rose-200/70">
                <p className="text-[10px] font-bold text-rose-700 uppercase">Failed</p>
                <p className="text-lg font-black text-rose-700">{bulkResultSummary.failedCount}</p>
              </div>
            </div>

            <div className="max-h-56 overflow-y-auto space-y-2 pr-1">
              {bulkResultSummary.failures.map((f) => (
                <div
                  key={f.id}
                  className="p-3 rounded-2xl bg-rose-50/60 border border-rose-200/70 text-xs"
                >
                  <p className="font-extrabold text-slate-900">{f.label}</p>
                  <p className="text-rose-700 mt-0.5 leading-relaxed">{f.reason}</p>
                </div>
              ))}
            </div>

            <div className="flex justify-end pt-1">
              <button
                type="button"
                onClick={() => setBulkResultSummary(null)}
                className="px-4 py-2 rounded-xl bg-[#009fe3] hover:bg-[#008bc7] text-white text-xs font-bold transition-colors cursor-pointer"
              >
                Got It
              </button>
            </div>
          </div>
        </div>
      )}

      {isImportWizardOpen && canImport && (
        <PatientImportWizard
          initialJob={resumeImportJob}
          onClose={() => {
            setIsImportWizardOpen(false);
            setResumeImportJob(null);
          }}
          onImportFinished={() => {
            invalidatePatientDirectoryCache();
            void fetchDirectory(true);
          }}
          onOpenHistory={() => {
            setIsImportWizardOpen(false);
            setResumeImportJob(null);
            setIsImportHistoryOpen(true);
          }}
        />
      )}

      {isImportHistoryOpen && (canImport || canExport) && (
        <ImportExportHistoryModal
          canImport={canImport}
          canExport={canExport}
          isWriteLocked={isWriteLocked}
          onClose={() => setIsImportHistoryOpen(false)}
          onResumeImportJob={(job) => {
            setIsImportHistoryOpen(false);
            setResumeImportJob(job);
            setIsImportWizardOpen(true);
          }}
        />
      )}

      {isExportDialogOpen && canExport && (
        <PatientExportDialog onClose={() => setIsExportDialogOpen(false)} />
      )}
    </div>
  );
}