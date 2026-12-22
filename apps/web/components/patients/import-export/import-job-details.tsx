'use client';

import React, { useCallback, useEffect, useState } from 'react';
import {
  AlertCircleIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  DownloadIcon,
  RefreshCwIcon,
  XIcon,
} from '@/components/icons';
import {
  downloadImportErrorReport,
  getImportJob,
  getImportJobRows,
  PatientImportExportClientError,
  type SafeImportJobSummary,
  type SafeImportRowSummary,
} from '@/lib/api/patient-import-export-client';
import { useModalScrollLock } from '@/lib/hooks/use-modal-scroll-lock';
import { ImportProgressSummary } from './import-progress-summary';
import { ImportRowStateBadge, JobStatusBadge } from './job-status-badge';

export interface ImportJobDetailsProps {
  jobId: string;
  branchName?: string;
  canResume?: boolean;
  canCancel?: boolean;
  onClose: () => void;
  onResumeJob?: (job: SafeImportJobSummary) => void;
  onRequestCancelJob?: (job: SafeImportJobSummary) => void;
}

export function ImportJobDetails({
  jobId,
  branchName,
  canResume,
  canCancel,
  onClose,
  onResumeJob,
  onRequestCancelJob,
}: ImportJobDetailsProps) {
  useModalScrollLock(true);

  const [job, setJob] = useState<SafeImportJobSummary | null>(null);
  const [rows, setRows] = useState<SafeImportRowSummary[]>([]);
  const [page, setPage] = useState(1);
  const [totalPages, setTotalPages] = useState(1);
  const [totalCount, setTotalCount] = useState(0);
  const [statusFilter, setStatusFilter] = useState<string>('all');
  const [loading, setLoading] = useState(true);
  const [downloadingErrors, setDownloadingErrors] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const loadDetails = useCallback(async () => {
    setLoading(true);
    setErrorMsg(null);
    try {
      const [jobRes, rowsRes] = await Promise.all([
        getImportJob(jobId),
        getImportJobRows({
          jobId,
          page,
          pageSize: 15,
          validationStatus:
            statusFilter === 'valid' || statusFilter === 'invalid' ? statusFilter : undefined,
          status:
            statusFilter === 'imported' ||
            statusFilter === 'failed' ||
            statusFilter === 'skipped'
              ? statusFilter
              : undefined,
        }),
      ]);
      setJob(jobRes);
      setRows(rowsRes.items);
      setTotalPages(rowsRes.totalPages);
      setTotalCount(rowsRes.totalCount);
    } catch (err) {
      setErrorMsg(
        err instanceof PatientImportExportClientError
          ? err.message
          : 'Unable to load import job details.'
      );
    } finally {
      setLoading(false);
    }
  }, [jobId, page, statusFilter]);

  useEffect(() => {
    const timer = setTimeout(() => {
      void loadDetails();
    }, 0);
    return () => clearTimeout(timer);
  }, [loadDetails]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  const handleDownloadErrors = async () => {
    setDownloadingErrors(true);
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
      setDownloadingErrors(false);
    }
  };

  const isNonTerminal =
    job && (job.status === 'draft' || job.status === 'validating' || job.status === 'processing');

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 backdrop-blur-[1px] p-0 sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="import-job-details-title"
    >
      <div className="bg-white w-full h-full sm:h-auto sm:max-h-[90vh] sm:max-w-4xl sm:rounded-3xl border border-slate-200 shadow-2xl flex flex-col overflow-hidden">
        <div className="px-4 sm:px-6 py-4 border-b border-slate-100 flex items-center justify-between gap-3 bg-[#F0F9FF]/60">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h2 id="import-job-details-title" className="text-base font-black text-[#042451] truncate">
                {job?.fileName || 'Import Job Details'}
              </h2>
              {job && <JobStatusBadge status={job.status} />}
            </div>
            <p className="text-xs text-slate-600 mt-0.5 truncate">
              {branchName ? `Branch: ${branchName} • ` : ''}
              Created {job ? new Date(job.createdAt).toLocaleString() : '...'}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close job details"
            className="min-w-[40px] min-h-[40px] rounded-xl border border-slate-200 bg-white hover:bg-slate-50 flex items-center justify-center text-slate-600 cursor-pointer shrink-0"
          >
            <XIcon className="w-4 h-4" />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto p-4 sm:p-6 space-y-4">
          {errorMsg && (
            <div className="rounded-xl border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-xs font-semibold text-rose-800 flex items-center gap-2">
              <AlertCircleIcon className="w-4 h-4 shrink-0" />
              <span>{errorMsg}</span>
            </div>
          )}

          {job && <ImportProgressSummary job={job} label="Job Summary" />}

          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <label htmlFor="details-row-filter" className="text-xs font-bold text-slate-600">
                Filter rows:
              </label>
              <select
                id="details-row-filter"
                value={statusFilter}
                onChange={(e) => {
                  setStatusFilter(e.target.value);
                  setPage(1);
                }}
                className="h-9 rounded-xl border border-slate-200 bg-white px-3 text-xs font-semibold text-slate-700"
              >
                <option value="all">All ({job?.totalRows ?? totalCount})</option>
                <option value="imported">Imported</option>
                <option value="failed">Failed</option>
                <option value="skipped">Skipped</option>
                <option value="valid">Validated Ready</option>
                <option value="invalid">Validation Errors</option>
              </select>
            </div>
            <button
              type="button"
              onClick={() => void loadDetails()}
              disabled={loading}
              className="min-h-[36px] inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl border border-slate-200 bg-white hover:bg-slate-50 text-xs font-bold text-slate-700 cursor-pointer"
            >
              <RefreshCwIcon className={`w-3.5 h-3.5 text-[#009FE3] ${loading ? 'animate-spin' : ''}`} />
              <span>Refresh</span>
            </button>
          </div>

          <div className="rounded-2xl border border-slate-200 overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse min-w-[560px]">
                <thead>
                  <tr className="bg-slate-50 border-b border-slate-200 text-[11px] font-bold uppercase tracking-wider text-slate-500">
                    <th className="py-2.5 px-3.5">Row #</th>
                    <th className="py-2.5 px-3.5">State</th>
                    <th className="py-2.5 px-3.5">Details / Errors</th>
                    <th className="py-2.5 px-3.5">Processed</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 text-xs">
                  {loading && rows.length === 0 ? (
                    <tr>
                      <td colSpan={4} className="py-8 text-center text-slate-500">
                        Loading row statuses...
                      </td>
                    </tr>
                  ) : rows.length === 0 ? (
                    <tr>
                      <td colSpan={4} className="py-8 text-center text-slate-500">
                        No rows match the selected filter.
                      </td>
                    </tr>
                  ) : (
                    rows.map((r) => {
                      const errText =
                        r.validationErrors.map((e) => e.message).join(' ') ||
                        r.importError ||
                        (r.status === 'imported' ? 'Patient registered successfully' : 'Ready');
                      return (
                        <tr key={r.id} className="hover:bg-slate-50/70">
                          <td className="py-2.5 px-3.5 font-bold text-[#0F172A] tabular-nums">
                            #{r.rowNumber}
                          </td>
                          <td className="py-2.5 px-3.5">
                            <ImportRowStateBadge
                              validationStatus={r.validationStatus}
                              rowStatus={r.status}
                              isDuplicateWarning={
                                r.importError === 'DUPLICATE_NAME_MOBILE_DECISION_REQUIRED'
                              }
                            />
                          </td>
                          <td className="py-2.5 px-3.5 text-slate-700">{errText}</td>
                          <td className="py-2.5 px-3.5 text-slate-500 whitespace-nowrap">
                            {r.processedAt ? new Date(r.processedAt).toLocaleTimeString() : '—'}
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
                Page {page} of {totalPages} ({totalCount} rows)
              </span>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  disabled={page <= 1}
                  onClick={() => setPage((p) => Math.max(1, p - 1))}
                  className="min-h-[36px] px-2.5 rounded-xl border border-slate-200 bg-white disabled:opacity-40 cursor-pointer"
                  aria-label="Previous page"
                >
                  <ChevronLeftIcon className="w-4 h-4" />
                </button>
                <button
                  type="button"
                  disabled={page >= totalPages}
                  onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                  className="min-h-[36px] px-2.5 rounded-xl border border-slate-200 bg-white disabled:opacity-40 cursor-pointer"
                  aria-label="Next page"
                >
                  <ChevronRightIcon className="w-4 h-4" />
                </button>
              </div>
            </div>
          )}
        </div>

        <div className="px-4 sm:px-6 py-3.5 border-t border-slate-100 bg-slate-50/70 flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            {job && job.failedRows > 0 && (
              <button
                type="button"
                onClick={() => void handleDownloadErrors()}
                disabled={downloadingErrors}
                className="min-h-[40px] inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl border border-slate-300 bg-white hover:bg-slate-50 text-xs font-bold text-[#042451] cursor-pointer disabled:opacity-50"
              >
                <DownloadIcon className="w-4 h-4 text-[#009FE3]" />
                <span>{downloadingErrors ? 'Downloading...' : 'Download Error Report'}</span>
              </button>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {isNonTerminal && canCancel && onRequestCancelJob && job && (
              <button
                type="button"
                onClick={() => onRequestCancelJob(job)}
                className="min-h-[40px] px-3.5 py-2 rounded-xl border border-rose-200 bg-rose-50 hover:bg-rose-100 text-xs font-bold text-rose-700 cursor-pointer"
              >
                Cancel Import
              </button>
            )}
            {isNonTerminal && canResume && onResumeJob && job && (
              <button
                type="button"
                onClick={() => onResumeJob(job)}
                className="min-h-[40px] px-4 py-2 rounded-xl bg-[#009FE3] hover:bg-[#0284C7] text-white text-xs font-bold cursor-pointer"
              >
                {job.status === 'processing' ? 'Resume Import' : 'Continue Validation'}
              </button>
            )}
            <button
              type="button"
              onClick={onClose}
              className="min-h-[40px] px-4 py-2 rounded-xl border border-slate-200 bg-white hover:bg-slate-50 text-xs font-bold text-slate-700 cursor-pointer"
            >
              Close
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
