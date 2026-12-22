'use client';

import React, { useCallback, useEffect, useState } from 'react';
import {
  AlertCircleIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  DownloadIcon,
  EyeIcon,
  HistoryIcon,
  RefreshCwIcon,
  XIcon,
} from '@/components/icons';
import {
  cancelImportJob,
  downloadImportErrorReport,
  listImportJobs,
  PatientImportExportClientError,
  type SafeImportJobSummary,
} from '@/lib/api/patient-import-export-client';
import { useBranch } from '@/context/branch-context';
import { useModalScrollLock } from '@/lib/hooks/use-modal-scroll-lock';
import { ImportJobDetails } from './import-job-details';
import { JobStatusBadge } from './job-status-badge';

export interface ImportHistoryProps {
  embedded?: boolean;
  canImport: boolean;
  isWriteLocked: boolean;
  onClose: () => void;
  onResumeJob: (job: SafeImportJobSummary) => void;
}

export function ImportHistory({
  embedded = false,
  canImport,
  isWriteLocked,
  onClose,
  onResumeJob,
}: ImportHistoryProps) {
  useModalScrollLock(!embedded);
  const { branches } = useBranch();

  const [jobs, setJobs] = useState<SafeImportJobSummary[]>([]);
  const [page, setPage] = useState(1);
  const [totalPages, setTotalPages] = useState(1);
  const [totalCount, setTotalCount] = useState(0);
  const [clinicFilter, setClinicFilter] = useState<string>('');
  const [loading, setLoading] = useState(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [selectedJobId, setSelectedJobId] = useState<string | null>(null);
  const [cancelTarget, setCancelTarget] = useState<SafeImportJobSummary | null>(null);
  const [cancelling, setCancelling] = useState(false);
  const [downloadingId, setDownloadingId] = useState<string | null>(null);

  const branchNameMap = new Map(branches.map((b) => [b.id, `${b.name} (${b.code})`]));

  const loadHistory = useCallback(async () => {
    setLoading(true);
    setErrorMsg(null);
    try {
      const res = await listImportJobs({
        page,
        pageSize: 10,
        clinicId: clinicFilter || null,
      });
      setJobs(res.items);
      setTotalPages(res.totalPages);
      setTotalCount(res.totalCount);
    } catch (err) {
      setErrorMsg(
        err instanceof PatientImportExportClientError
          ? err.message
          : 'Unable to load import history.'
      );
    } finally {
      setLoading(false);
    }
  }, [clinicFilter, page]);

  useEffect(() => {
    const timer = setTimeout(() => {
      void loadHistory();
    }, 0);
    return () => clearTimeout(timer);
  }, [loadHistory]);

  useEffect(() => {
    if (embedded) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !selectedJobId && !cancelTarget) onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [cancelTarget, embedded, onClose, selectedJobId]);

  const handleDownloadErrors = async (jobId: string) => {
    setDownloadingId(jobId);
    setErrorMsg(null);
    try {
      await downloadImportErrorReport(jobId);
    } catch (err) {
      setErrorMsg(
        err instanceof PatientImportExportClientError
          ? err.message
          : 'Unable to download error report.'
      );
    } finally {
      setDownloadingId(null);
    }
  };

  const handleConfirmCancel = async () => {
    if (!cancelTarget) return;
    setCancelling(true);
    setErrorMsg(null);
    try {
      await cancelImportJob(cancelTarget.id, 'USER_CANCELLED');
      setCancelTarget(null);
      await loadHistory();
    } catch (err) {
      setErrorMsg(
        err instanceof PatientImportExportClientError
          ? err.message
          : 'Unable to cancel import job.'
      );
    } finally {
      setCancelling(false);
    }
  };

  const bodyContent = (
    <div className={embedded ? 'space-y-4' : 'flex-1 overflow-y-auto p-4 sm:p-6 space-y-4'}>
          <div className="flex flex-wrap items-center justify-between gap-2.5">
            <div className="flex items-center gap-2">
              <label htmlFor="history-branch-filter" className="text-xs font-bold text-slate-600">
                Branch:
              </label>
              <select
                id="history-branch-filter"
                value={clinicFilter}
                onChange={(e) => {
                  setClinicFilter(e.target.value);
                  setPage(1);
                }}
                className="h-9 rounded-xl border border-slate-200 bg-white px-3 text-xs font-semibold text-slate-700"
              >
                <option value="">All Authorized Branches</option>
                {branches.map((b) => (
                  <option key={b.id} value={b.id}>
                    {b.name} ({b.code})
                  </option>
                ))}
              </select>
            </div>

            <button
              type="button"
              onClick={() => void loadHistory()}
              disabled={loading}
              className="min-h-[36px] inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl border border-slate-200 bg-white hover:bg-slate-50 text-xs font-bold text-slate-700 cursor-pointer"
            >
              <RefreshCwIcon className={`w-3.5 h-3.5 text-[#009FE3] ${loading ? 'animate-spin' : ''}`} />
              <span>Refresh</span>
            </button>
          </div>

          {errorMsg && (
            <div className="rounded-xl border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-xs font-semibold text-rose-800 flex items-center gap-2">
              <AlertCircleIcon className="w-4 h-4 shrink-0" />
              <span>{errorMsg}</span>
            </div>
          )}

          {cancelTarget && (
            <div className="rounded-2xl border border-rose-200 bg-rose-50 p-4 space-y-2.5">
              <p className="text-xs font-bold text-rose-950">
                Cancel import &ldquo;{cancelTarget.fileName}&rdquo;?
              </p>
              <p className="text-xs text-rose-800">
                Already imported patients ({cancelTarget.successfulRows.toLocaleString()}) will not be automatically deleted. Remaining pending rows will be cancelled.
              </p>
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  disabled={cancelling}
                  onClick={() => void handleConfirmCancel()}
                  className="min-h-[36px] px-3 py-1.5 rounded-xl bg-rose-600 hover:bg-rose-700 disabled:opacity-50 text-white text-xs font-bold cursor-pointer"
                >
                  {cancelling ? 'Cancelling...' : 'Confirm Cancel'}
                </button>
                <button
                  type="button"
                  disabled={cancelling}
                  onClick={() => setCancelTarget(null)}
                  className="min-h-[36px] px-3 py-1.5 rounded-xl border border-slate-300 bg-white text-xs font-bold text-slate-700 cursor-pointer"
                >
                  Keep Job
                </button>
              </div>
            </div>
          )}

          <div className="rounded-2xl border border-slate-200 overflow-hidden bg-white">
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse min-w-[740px]">
                <thead>
                  <tr className="bg-slate-50 border-b border-slate-200 text-[11px] font-bold uppercase tracking-wider text-slate-500">
                    <th className="py-2.5 px-3.5">Workbook</th>
                    <th className="py-2.5 px-3.5">Branch</th>
                    <th className="py-2.5 px-3.5">Created</th>
                    <th className="py-2.5 px-3.5">Counts (OK / Err / Skip)</th>
                    <th className="py-2.5 px-3.5">Status</th>
                    <th className="py-2.5 px-3.5 text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 text-xs">
                  {loading && jobs.length === 0 ? (
                    <tr>
                      <td colSpan={6} className="py-10 text-center text-slate-500">
                        Loading import history...
                      </td>
                    </tr>
                  ) : jobs.length === 0 ? (
                    <tr>
                      <td colSpan={6} className="py-10 text-center text-slate-500">
                        No import jobs found for the selected filter.
                      </td>
                    </tr>
                  ) : (
                    jobs.map((job) => {
                      const isNonTerminal =
                        job.status === 'draft' ||
                        job.status === 'validating' ||
                        job.status === 'processing';
                      return (
                        <tr key={job.id} className="hover:bg-slate-50/70">
                          <td className="py-3 px-3.5 font-bold text-[#0F172A] max-w-[200px] truncate">
                            {job.fileName}
                          </td>
                          <td className="py-3 px-3.5 text-slate-600">
                            {branchNameMap.get(job.clinicId) || 'Authorized Branch'}
                          </td>
                          <td className="py-3 px-3.5 text-slate-500 whitespace-nowrap">
                            {new Date(job.createdAt).toLocaleString()}
                          </td>
                          <td className="py-3 px-3.5 tabular-nums whitespace-nowrap">
                            <span className="font-bold text-slate-800">{job.totalRows}</span>{' '}
                            <span className="text-slate-400">•</span>{' '}
                            <span className="font-semibold text-emerald-700">{job.successfulRows}</span> /{' '}
                            <span className="font-semibold text-rose-700">{job.failedRows}</span> /{' '}
                            <span className="font-semibold text-slate-600">{job.skippedRows}</span>
                          </td>
                          <td className="py-3 px-3.5">
                            <JobStatusBadge status={job.status} />
                          </td>
                          <td className="py-3 px-3.5 text-right">
                            <div className="inline-flex items-center justify-end gap-1.5">
                              <button
                                type="button"
                                onClick={() => setSelectedJobId(job.id)}
                                className="min-h-[32px] inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border border-slate-200 bg-white hover:bg-slate-50 text-[11px] font-bold text-slate-700 cursor-pointer"
                              >
                                <EyeIcon className="w-3.5 h-3.5" />
                                <span>Details</span>
                              </button>

                              {isNonTerminal && canImport && !isWriteLocked && (
                                <button
                                  type="button"
                                  onClick={() => onResumeJob(job)}
                                  className="min-h-[32px] px-2.5 py-1 rounded-lg bg-[#009FE3] hover:bg-[#0284C7] text-white text-[11px] font-bold cursor-pointer"
                                >
                                  {job.status === 'processing' ? 'Resume' : 'Resolve'}
                                </button>
                              )}

                              {job.failedRows > 0 && (
                                <button
                                  type="button"
                                  disabled={downloadingId === job.id}
                                  onClick={() => void handleDownloadErrors(job.id)}
                                  className="min-h-[32px] inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border border-slate-200 bg-white hover:bg-slate-50 text-[11px] font-bold text-[#042451] cursor-pointer disabled:opacity-50"
                                >
                                  <DownloadIcon className="w-3.5 h-3.5 text-[#009FE3]" />
                                  <span>Errors</span>
                                </button>
                              )}

                              {isNonTerminal && canImport && !isWriteLocked && (
                                <button
                                  type="button"
                                  onClick={() => setCancelTarget(job)}
                                  className="min-h-[32px] px-2.5 py-1 rounded-lg border border-rose-200 bg-rose-50 hover:bg-rose-100 text-[11px] font-bold text-rose-700 cursor-pointer"
                                >
                                  Cancel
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
          </div>

          {totalPages > 1 && (
            <div className="flex items-center justify-between gap-2 text-xs text-slate-600">
              <span>
                Page {page} of {totalPages} ({totalCount} jobs)
              </span>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  disabled={page <= 1 || loading}
                  onClick={() => setPage((p) => Math.max(1, p - 1))}
                  aria-label="Previous history page"
                  className="min-h-[36px] px-2.5 rounded-xl border border-slate-200 bg-white disabled:opacity-40 cursor-pointer"
                >
                  <ChevronLeftIcon className="w-4 h-4" />
                </button>
                <button
                  type="button"
                  disabled={page >= totalPages || loading}
                  onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                  aria-label="Next history page"
                  className="min-h-[36px] px-2.5 rounded-xl border border-slate-200 bg-white disabled:opacity-40 cursor-pointer"
                >
                  <ChevronRightIcon className="w-4 h-4" />
                </button>
              </div>
            </div>
          )}
    </div>
  );

  if (embedded) {
    return (
      <>
        {bodyContent}
        {selectedJobId && (
          <ImportJobDetails
            jobId={selectedJobId}
            branchName={
              branchNameMap.get(jobs.find((j) => j.id === selectedJobId)?.clinicId || '') || undefined
            }
            canResume={canImport && !isWriteLocked}
            canCancel={canImport && !isWriteLocked}
            onClose={() => setSelectedJobId(null)}
            onResumeJob={(j) => {
              setSelectedJobId(null);
              onResumeJob(j);
            }}
            onRequestCancelJob={(j) => {
              setSelectedJobId(null);
              setCancelTarget(j);
            }}
          />
        )}
      </>
    );
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 backdrop-blur-[1px] p-0 sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="import-history-title"
    >
      <div className="bg-white w-full h-full sm:h-auto sm:max-h-[90vh] sm:max-w-5xl sm:rounded-3xl border border-slate-200 shadow-2xl flex flex-col overflow-hidden">
        <div className="px-4 sm:px-6 py-4 border-b border-slate-100 bg-[#F0F9FF]/70 flex items-center justify-between gap-3">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-9 h-9 rounded-xl bg-[#009FE3] text-white flex items-center justify-center shrink-0">
              <HistoryIcon className="w-4 h-4" />
            </div>
            <div className="min-w-0">
              <h2 id="import-history-title" className="text-base font-black text-[#042451] truncate">
                Patient Import History
              </h2>
              <p className="text-xs text-slate-600 truncate">
                Review completed, pending, or cancelled bulk patient imports across your authorized branches.
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close import history"
            className="min-w-[40px] min-h-[40px] rounded-xl border border-slate-200 bg-white hover:bg-slate-50 flex items-center justify-center text-slate-600 cursor-pointer shrink-0"
          >
            <XIcon className="w-4 h-4" />
          </button>
        </div>

        {bodyContent}
      </div>

      {selectedJobId && (
        <ImportJobDetails
          jobId={selectedJobId}
          branchName={
            branchNameMap.get(jobs.find((j) => j.id === selectedJobId)?.clinicId || '') || undefined
          }
          canResume={canImport && !isWriteLocked}
          canCancel={canImport && !isWriteLocked}
          onClose={() => setSelectedJobId(null)}
          onResumeJob={(j) => {
            setSelectedJobId(null);
            onResumeJob(j);
          }}
          onRequestCancelJob={(j) => {
            setSelectedJobId(null);
            setCancelTarget(j);
          }}
        />
      )}
    </div>
  );
}
