'use client';

import React, { useCallback, useEffect, useState } from 'react';
import {
  AlertCircleIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  DownloadIcon,
  RefreshCwIcon,
  ShieldCheckIcon,
} from '@/components/icons';
import {
  downloadExportWorkbook,
  listExportJobs,
  PatientImportExportClientError,
  type ExportJobStatus,
  type SafeExportJobSummary,
} from '@/lib/api/patient-import-export-client';
import { useBranch } from '@/context/branch-context';
import { JobStatusBadge } from './job-status-badge';

function formatAppliedFilters(filters: Record<string, unknown>): string {
  const parts: string[] = [];
  if (typeof filters.status === 'string' && filters.status !== 'all') {
    parts.push(`Status: ${filters.status}`);
  }
  if (typeof filters.createdFrom === 'string' && filters.createdFrom) {
    parts.push(`From: ${filters.createdFrom}`);
  }
  if (typeof filters.createdTo === 'string' && filters.createdTo) {
    parts.push(`To: ${filters.createdTo}`);
  }
  if (typeof filters.search === 'string' && filters.search) {
    parts.push(`Search: "${filters.search}"`);
  }
  return parts.length > 0 ? parts.join(' • ') : 'All matching patients';
}

export function ExportHistory() {
  const { branches, isOwner } = useBranch();

  const [jobs, setJobs] = useState<SafeExportJobSummary[]>([]);
  const [page, setPage] = useState(1);
  const [totalPages, setTotalPages] = useState(1);
  const [totalCount, setTotalCount] = useState(0);
  const [clinicFilter, setClinicFilter] = useState<string>('');
  const [statusFilter, setStatusFilter] = useState<string>('');
  const [loading, setLoading] = useState(true);
  const [downloadingId, setDownloadingId] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const branchNameMap = new Map(branches.map((b) => [b.id, `${b.name} (${b.code})`]));

  const loadHistory = useCallback(async () => {
    setLoading(true);
    setErrorMsg(null);
    try {
      const res = await listExportJobs({
        page,
        pageSize: 10,
        clinicId: clinicFilter || null,
        status: (statusFilter || null) as ExportJobStatus | null,
      });
      setJobs(res.items);
      setTotalPages(res.totalPages);
      setTotalCount(res.totalCount);
    } catch (err) {
      setErrorMsg(
        err instanceof PatientImportExportClientError
          ? err.message
          : 'Unable to load export history.'
      );
    } finally {
      setLoading(false);
    }
  }, [clinicFilter, page, statusFilter]);

  useEffect(() => {
    const timer = setTimeout(() => {
      void loadHistory();
    }, 0);
    return () => clearTimeout(timer);
  }, [loadHistory]);

  const handleDownload = async (jobId: string) => {
    setDownloadingId(jobId);
    setErrorMsg(null);
    try {
      await downloadExportWorkbook(jobId);
      await loadHistory();
    } catch (err) {
      setErrorMsg(
        err instanceof PatientImportExportClientError
          ? err.message
          : 'Unable to regenerate and download export workbook.'
      );
    } finally {
      setDownloadingId(null);
    }
  };

  return (
    <div className="space-y-4">
      <div className="rounded-2xl border border-sky-200/80 bg-[#F0F9FF]/70 p-3.5 flex items-start gap-2.5 text-xs text-[#042451]">
        <ShieldCheckIcon className="w-4 h-4 text-[#0284C7] shrink-0 mt-0.5" />
        <p>
          Export downloads regenerate the <code className="text-[11px] bg-white px-1 rounded">.xlsx</code> workbook on demand using the job&apos;s saved branch scope and filters against current authorized patient records (not a static archived file).
        </p>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex flex-wrap items-center gap-2.5">
          <div className="flex items-center gap-2">
            <label htmlFor="export-history-branch" className="text-xs font-bold text-slate-600">
              Scope:
            </label>
            <select
              id="export-history-branch"
              value={clinicFilter}
              onChange={(e) => {
                setClinicFilter(e.target.value);
                setPage(1);
              }}
              className="h-9 rounded-xl border border-slate-200 bg-white px-3 text-xs font-semibold text-slate-700"
            >
              <option value="">All Authorized Scopes</option>
              {isOwner && <option value="org">Organization-Wide Only</option>}
              {branches.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.name} ({b.code})
                </option>
              ))}
            </select>
          </div>

          <div className="flex items-center gap-2">
            <label htmlFor="export-history-status" className="text-xs font-bold text-slate-600">
              Status:
            </label>
            <select
              id="export-history-status"
              value={statusFilter}
              onChange={(e) => {
                setStatusFilter(e.target.value);
                setPage(1);
              }}
              className="h-9 rounded-xl border border-slate-200 bg-white px-3 text-xs font-semibold text-slate-700"
            >
              <option value="">All Statuses</option>
              <option value="completed">Completed</option>
              <option value="pending">Pending</option>
              <option value="processing">Processing</option>
              <option value="failed">Failed</option>
              <option value="cancelled">Cancelled</option>
            </select>
          </div>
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

      <div className="rounded-2xl border border-slate-200 overflow-hidden bg-white">
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse min-w-[780px]">
            <thead>
              <tr className="bg-slate-50 border-b border-slate-200 text-[11px] font-bold uppercase tracking-wider text-slate-500">
                <th className="py-2.5 px-3.5">Export Date</th>
                <th className="py-2.5 px-3.5">Created By</th>
                <th className="py-2.5 px-3.5">Scope / Branch</th>
                <th className="py-2.5 px-3.5">Applied Filters</th>
                <th className="py-2.5 px-3.5">Rows</th>
                <th className="py-2.5 px-3.5">Status</th>
                <th className="py-2.5 px-3.5 text-right">Action</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 text-xs">
              {loading && jobs.length === 0 ? (
                <tr>
                  <td colSpan={7} className="py-10 text-center text-slate-500">
                    Loading export history...
                  </td>
                </tr>
              ) : jobs.length === 0 ? (
                <tr>
                  <td colSpan={7} className="py-10 text-center text-slate-500">
                    No export jobs found for the selected filter.
                  </td>
                </tr>
              ) : (
                jobs.map((job) => (
                  <tr key={job.id} className="hover:bg-slate-50/70">
                    <td className="py-3 px-3.5 text-slate-700 whitespace-nowrap font-medium">
                      {new Date(job.createdAt).toLocaleString()}
                    </td>
                    <td className="py-3 px-3.5 text-slate-700 font-semibold">
                      {job.createdByName || (job.isCreatedBySelf ? 'You' : 'Authorized Staff')}
                    </td>
                    <td className="py-3 px-3.5 text-slate-700">
                      {job.clinicId
                        ? branchNameMap.get(job.clinicId) || 'Authorized Branch'
                        : 'All Branches (Org-Wide)'}
                    </td>
                    <td className="py-3 px-3.5 text-slate-600 max-w-[220px] truncate" title={formatAppliedFilters(job.filters)}>
                      {formatAppliedFilters(job.filters)}
                    </td>
                    <td className="py-3 px-3.5 font-bold text-[#0F172A] tabular-nums">
                      {job.totalExportedRows.toLocaleString()}
                    </td>
                    <td className="py-3 px-3.5">
                      <JobStatusBadge status={job.status} />
                    </td>
                    <td className="py-3 px-3.5 text-right">
                      {job.canDownload ? (
                        <button
                          type="button"
                          disabled={downloadingId === job.id}
                          onClick={() => void handleDownload(job.id)}
                          className="min-h-[32px] inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border border-slate-200 bg-white hover:bg-[#F0F9FF] text-[11px] font-bold text-[#042451] cursor-pointer disabled:opacity-50"
                          title="Regenerate and download Excel workbook"
                        >
                          <DownloadIcon className="w-3.5 h-3.5 text-[#009FE3]" />
                          <span>{downloadingId === job.id ? 'Generating...' : 'Regenerate & Download'}</span>
                        </button>
                      ) : (
                        <span className="text-[11px] text-slate-400">Unavailable</span>
                      )}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>

      {totalPages > 1 && (
        <div className="flex items-center justify-between gap-2 text-xs text-slate-600">
          <span>
            Page {page} of {totalPages} ({totalCount} exports)
          </span>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              disabled={page <= 1 || loading}
              onClick={() => setPage((p) => Math.max(1, p - 1))}
              aria-label="Previous export history page"
              className="min-h-[36px] px-2.5 rounded-xl border border-slate-200 bg-white disabled:opacity-40 cursor-pointer"
            >
              <ChevronLeftIcon className="w-4 h-4" />
            </button>
            <button
              type="button"
              disabled={page >= totalPages || loading}
              onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
              aria-label="Next export history page"
              className="min-h-[36px] px-2.5 rounded-xl border border-slate-200 bg-white disabled:opacity-40 cursor-pointer"
            >
              <ChevronRightIcon className="w-4 h-4" />
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
