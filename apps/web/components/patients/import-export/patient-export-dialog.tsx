'use client';

import React, { useEffect, useState } from 'react';
import {
  AlertCircleIcon,
  CheckCircleIcon,
  DownloadIcon,
  FileSpreadsheetIcon,
  RefreshCwIcon,
  ShieldCheckIcon,
  XIcon,
} from '@/components/icons';
import {
  createExportJob,
  downloadExportWorkbook,
  EXPORT_MAX_ROWS,
  getExportJob,
  listExportJobs,
  PatientImportExportClientError,
  type ExportFiltersInput,
  type SafeExportJobSummary,
} from '@/lib/api/patient-import-export-client';
import { useBranch } from '@/context/branch-context';
import { useModalScrollLock } from '@/lib/hooks/use-modal-scroll-lock';
import { JobStatusBadge } from './job-status-badge';

export interface PatientExportDialogProps {
  onClose: () => void;
}

export function PatientExportDialog({ onClose }: PatientExportDialogProps) {
  useModalScrollLock(true);
  const { branches, activeBranch, isOwner } = useBranch();

  const [clinicId, setClinicId] = useState<string>(() => {
    if (activeBranch?.id) return activeBranch.id;
    return branches[0]?.id || '';
  });
  const [statusFilter, setStatusFilter] = useState<'all' | 'active' | 'inactive' | 'archived'>('all');
  const [createdFrom, setCreatedFrom] = useState<string>('');
  const [createdTo, setCreatedTo] = useState<string>('');
  const [search, setSearch] = useState<string>('');

  const [submitting, setSubmitting] = useState(false);
  const [downloadingJobId, setDownloadingJobId] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);
  const [sessionExports, setSessionExports] = useState<SafeExportJobSummary[]>([]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !submitting) onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose, submitting]);

  useEffect(() => {
    const timer = setTimeout(() => {
      void listExportJobs({ page: 1, pageSize: 5 })
        .then((res) => setSessionExports(res.items))
        .catch(() => {
          // Non-fatal in export modal; full history shows detailed error if needed
        });
    }, 0);
    return () => clearTimeout(timer);
  }, []);

  const branchNameMap = new Map(branches.map((b) => [b.id, `${b.name} (${b.code})`]));

  const handleCreateAndDownload = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitting) return;

    if (!isOwner && !clinicId) {
      setErrorMsg('Please select an authorized branch for this export.');
      return;
    }
    if (createdFrom && createdTo && createdFrom > createdTo) {
      setErrorMsg('Start date cannot be after end date.');
      return;
    }

    setSubmitting(true);
    setErrorMsg(null);
    setSuccessMsg(null);

    const filters: ExportFiltersInput = {
      clinicId: clinicId === '__ORG_ALL__' ? null : clinicId || null,
      status: statusFilter,
      createdFrom: createdFrom || null,
      createdTo: createdTo || null,
      search: search.trim() || null,
    };

    try {
      const createdJob = await createExportJob(filters);
      setSessionExports((prev) => [createdJob, ...prev]);

      const fileName = await downloadExportWorkbook(createdJob.id);
      const refreshedJob = await getExportJob(createdJob.id);
      setSessionExports((prev) =>
        prev.map((item) => (item.id === refreshedJob.id ? refreshedJob : item))
      );
      setSuccessMsg(
        `Exported ${refreshedJob.totalExportedRows.toLocaleString()} patient record${refreshedJob.totalExportedRows === 1 ? '' : 's'} to ${fileName}.`
      );
    } catch (err) {
      setErrorMsg(
        err instanceof PatientImportExportClientError
          ? err.message
          : 'Unable to complete patient export. Please try again.'
      );
    } finally {
      setSubmitting(false);
    }
  };

  const handleRedownload = async (jobId: string) => {
    if (downloadingJobId) return;
    setDownloadingJobId(jobId);
    setErrorMsg(null);
    try {
      await downloadExportWorkbook(jobId);
      const refreshed = await getExportJob(jobId);
      setSessionExports((prev) =>
        prev.map((item) => (item.id === refreshed.id ? refreshed : item))
      );
    } catch (err) {
      setErrorMsg(
        err instanceof PatientImportExportClientError
          ? err.message
          : 'Unable to download export workbook.'
      );
    } finally {
      setDownloadingJobId(null);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 backdrop-blur-[1px] p-0 sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="patient-export-dialog-title"
    >
      <div className="bg-white w-full h-full sm:h-auto sm:max-h-[90vh] sm:max-w-2xl sm:rounded-3xl border border-slate-200 shadow-2xl flex flex-col overflow-hidden">
        <div className="px-4 sm:px-6 py-4 border-b border-slate-100 bg-[#F0F9FF]/70 flex items-center justify-between gap-3">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-9 h-9 rounded-xl bg-[#009FE3] text-white flex items-center justify-center shrink-0">
              <FileSpreadsheetIcon className="w-5 h-5" />
            </div>
            <div className="min-w-0">
              <h2 id="patient-export-dialog-title" className="text-base font-black text-[#042451] truncate">
                Export Patients to Excel
              </h2>
              <p className="text-xs text-slate-600 truncate">
                Download patient demographics along with active and historical dynamic registration fields.
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={submitting}
            aria-label="Close export dialog"
            className="min-w-[40px] min-h-[40px] rounded-xl border border-slate-200 bg-white hover:bg-slate-50 flex items-center justify-center text-slate-600 cursor-pointer shrink-0 disabled:opacity-50"
          >
            <XIcon className="w-4 h-4" />
          </button>
        </div>

        <form onSubmit={(e) => void handleCreateAndDownload(e)} className="flex-1 overflow-y-auto p-4 sm:p-6 space-y-4">
          {errorMsg && (
            <div className="rounded-xl border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-xs font-semibold text-rose-800 flex items-center gap-2">
              <AlertCircleIcon className="w-4 h-4 shrink-0" />
              <span>{errorMsg}</span>
            </div>
          )}

          {successMsg && (
            <div className="rounded-xl border border-emerald-200 bg-emerald-50 px-3.5 py-2.5 text-xs font-semibold text-emerald-800 flex items-center gap-2">
              <CheckCircleIcon className="w-4 h-4 shrink-0" />
              <span>{successMsg}</span>
            </div>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
            <div className="space-y-1.5">
              <label htmlFor="export-branch" className="block text-xs font-bold text-[#042451]">
                Branch Scope
              </label>
              <select
                id="export-branch"
                value={clinicId}
                onChange={(e) => setClinicId(e.target.value)}
                className="w-full h-10 rounded-xl border border-slate-200 bg-white px-3 text-xs font-semibold text-slate-800"
              >
                {isOwner && (
                  <option value="__ORG_ALL__">All Branches (Organization-Wide)</option>
                )}
                {branches.map((b) => (
                  <option key={b.id} value={b.id}>
                    {b.name} ({b.code})
                  </option>
                ))}
              </select>
            </div>

            <div className="space-y-1.5">
              <label htmlFor="export-status" className="block text-xs font-bold text-[#042451]">
                Patient Status
              </label>
              <select
                id="export-status"
                value={statusFilter}
                onChange={(e) =>
                  setStatusFilter(e.target.value as 'all' | 'active' | 'inactive' | 'archived')
                }
                className="w-full h-10 rounded-xl border border-slate-200 bg-white px-3 text-xs font-semibold text-slate-800"
              >
                <option value="all">All Statuses</option>
                <option value="active">Active Only</option>
                <option value="inactive">Inactive Only</option>
                <option value="archived">Archived Only</option>
              </select>
            </div>

            <div className="space-y-1.5">
              <label htmlFor="export-from" className="block text-xs font-bold text-[#042451]">
                Registered From
              </label>
              <input
                id="export-from"
                type="date"
                value={createdFrom}
                onChange={(e) => setCreatedFrom(e.target.value)}
                className="w-full h-10 rounded-xl border border-slate-200 bg-white px-3 text-xs font-semibold text-slate-800"
              />
            </div>

            <div className="space-y-1.5">
              <label htmlFor="export-to" className="block text-xs font-bold text-[#042451]">
                Registered To
              </label>
              <input
                id="export-to"
                type="date"
                value={createdTo}
                onChange={(e) => setCreatedTo(e.target.value)}
                className="w-full h-10 rounded-xl border border-slate-200 bg-white px-3 text-xs font-semibold text-slate-800"
              />
            </div>

            <div className="space-y-1.5 sm:col-span-2">
              <label htmlFor="export-search" className="block text-xs font-bold text-[#042451]">
                Search Filter (Optional)
              </label>
              <input
                id="export-search"
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Filter by patient name, mobile number, or PT code"
                className="w-full h-10 rounded-xl border border-slate-200 bg-white px-3 text-xs font-medium text-slate-800 placeholder:text-slate-400"
              />
            </div>
          </div>

          <div className="rounded-2xl border border-sky-200/80 bg-[#F0F9FF]/70 p-3.5 flex items-start gap-2.5 text-xs text-[#042451]">
            <ShieldCheckIcon className="w-4 h-4 text-[#0284C7] shrink-0 mt-0.5" />
            <p>
              Exports include standard patient demographics plus active and historical dynamic registration fields, up to <strong>{EXPORT_MAX_ROWS.toLocaleString()} rows</strong> per workbook. Records are never silently truncated; if a filter exceeds {EXPORT_MAX_ROWS.toLocaleString()} patients, narrow your branch or date filters.
            </p>
          </div>

          {sessionExports.length > 0 && (
            <div className="space-y-2 pt-1">
              <div className="flex items-center justify-between gap-2">
                <p className="text-xs font-bold text-[#042451]">Recent Exports</p>
                <span className="text-[11px] text-slate-500">
                  Downloads regenerate .xlsx from current matching records
                </span>
              </div>
              <div className="rounded-2xl border border-slate-200 divide-y divide-slate-100">
                {sessionExports.map((exp) => (
                  <div
                    key={exp.id}
                    className="p-3 flex flex-wrap items-center justify-between gap-2 text-xs"
                  >
                    <div className="min-w-0">
                      <p className="font-bold text-[#0F172A] truncate">
                        {exp.clinicId
                          ? branchNameMap.get(exp.clinicId) || 'Authorized Branch'
                          : 'All Branches (Organization-Wide)'}
                      </p>
                      <p className="text-[11px] text-slate-500">
                        {new Date(exp.createdAt).toLocaleString()} •{' '}
                        {exp.totalExportedRows.toLocaleString()} rows
                      </p>
                    </div>
                    <div className="flex items-center gap-2">
                      <JobStatusBadge status={exp.status} />
                      {exp.canDownload !== false && (
                        <button
                          type="button"
                          disabled={downloadingJobId === exp.id}
                          onClick={() => void handleRedownload(exp.id)}
                          className="min-h-[32px] inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border border-slate-200 bg-white hover:bg-slate-50 text-[11px] font-bold text-[#042451] cursor-pointer disabled:opacity-50"
                        >
                          <DownloadIcon className="w-3.5 h-3.5 text-[#009FE3]" />
                          <span>
                            {downloadingJobId === exp.id ? 'Generating...' : 'Regenerate & Download'}
                          </span>
                        </button>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          <div className="flex flex-wrap items-center justify-end gap-2 pt-2 border-t border-slate-100">
            <button
              type="button"
              onClick={onClose}
              disabled={submitting}
              className="min-h-[42px] px-4 py-2 rounded-xl border border-slate-200 bg-white hover:bg-slate-50 text-xs font-bold text-slate-700 cursor-pointer disabled:opacity-50"
            >
              Close
            </button>
            <button
              type="submit"
              disabled={submitting}
              className="min-h-[42px] inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-[#009FE3] hover:bg-[#0284C7] disabled:opacity-50 text-white text-xs font-bold cursor-pointer"
            >
              {submitting ? (
                <RefreshCwIcon className="w-4 h-4 animate-spin" />
              ) : (
                <DownloadIcon className="w-4 h-4" />
              )}
              <span>{submitting ? 'Generating Export...' : 'Export Excel (.xlsx)'}</span>
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
