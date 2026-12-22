'use client';

import React, { useCallback, useEffect, useState } from 'react';
import {
  AlertCircleIcon,
  CheckIcon,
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
  saveImportDuplicateDecisions,
  type SafeImportJobSummary,
  type SafeImportRowSummary,
} from '@/lib/api/patient-import-export-client';
import type { DuplicateDecision } from '@/lib/validation/patient-import-validation';
import {
  DuplicateResolution,
  isUnresolvedDuplicateRow,
} from './duplicate-resolution';
import { ImportRowStateBadge } from './job-status-badge';

export interface ImportValidationStepProps {
  job: SafeImportJobSummary;
  onJobUpdated: (job: SafeImportJobSummary) => void;
  onUnresolvedDuplicatesChange?: (hasUnresolvedOnPage: boolean) => void;
}

type ValidationFilterTab = 'all' | 'valid' | 'invalid' | 'skipped';

export function ImportValidationStep({
  job,
  onJobUpdated,
  onUnresolvedDuplicatesChange,
}: ImportValidationStepProps) {
  const [rows, setRows] = useState<SafeImportRowSummary[]>([]);
  const [page, setPage] = useState(1);
  const [totalPages, setTotalPages] = useState(1);
  const [totalCount, setTotalCount] = useState(0);
  const [filterTab, setFilterTab] = useState<ValidationFilterTab>('all');
  const [counts, setCounts] = useState<{
    total: number;
    valid: number;
    invalid: number;
    skipped: number;
    duplicateWarnings: number;
  }>({
    total: job.totalRows,
    valid: 0,
    invalid: 0,
    skipped: job.skippedRows,
    duplicateWarnings: 0,
  });
  const [loading, setLoading] = useState(true);
  const [resolving, setResolving] = useState(false);
  const [downloadingErrors, setDownloadingErrors] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const loadValidationData = useCallback(async () => {
    setLoading(true);
    setErrorMsg(null);
    try {
      const [rowsRes, validRes, invalidRes, skippedRes, latestJob] = await Promise.all([
        getImportJobRows({
          jobId: job.id,
          page,
          pageSize: 20,
          validationStatus:
            filterTab === 'valid' || filterTab === 'invalid' ? filterTab : undefined,
          status: filterTab === 'skipped' ? 'skipped' : undefined,
        }),
        getImportJobRows({ jobId: job.id, page: 1, pageSize: 1, validationStatus: 'valid' }),
        getImportJobRows({ jobId: job.id, page: 1, pageSize: 1, validationStatus: 'invalid' }),
        getImportJobRows({ jobId: job.id, page: 1, pageSize: 1, status: 'skipped' }),
        getImportJob(job.id),
      ]);

      setRows(rowsRes.items);
      setTotalPages(rowsRes.totalPages);
      setTotalCount(rowsRes.totalCount);
      onJobUpdated(latestJob);

      const unresolvedOnPage = rowsRes.items.filter(isUnresolvedDuplicateRow).length;
      setCounts({
        total: latestJob.totalRows,
        valid: validRes.totalCount,
        invalid: Math.max(0, invalidRes.totalCount - skippedRes.totalCount),
        skipped: skippedRes.totalCount,
        duplicateWarnings: unresolvedOnPage,
      });
      onUnresolvedDuplicatesChange?.(unresolvedOnPage > 0);
    } catch (err) {
      setErrorMsg(
        err instanceof PatientImportExportClientError
          ? err.message
          : 'Unable to load validation results.'
      );
    } finally {
      setLoading(false);
    }
  }, [filterTab, job.id, onJobUpdated, onUnresolvedDuplicatesChange, page]);

  useEffect(() => {
    const timer = setTimeout(() => {
      void loadValidationData();
    }, 0);
    return () => clearTimeout(timer);
  }, [loadValidationData]);

  const handleResolveDuplicates = async (
    decisions: Array<{ clientRowId: string; decision: DuplicateDecision }>
  ) => {
    setResolving(true);
    setErrorMsg(null);
    try {
      await saveImportDuplicateDecisions(job.id, decisions);
      await loadValidationData();
    } catch (err) {
      setErrorMsg(
        err instanceof PatientImportExportClientError
          ? err.message
          : 'Unable to save duplicate decisions.'
      );
    } finally {
      setResolving(false);
    }
  };

  const handleDownloadErrors = async () => {
    setDownloadingErrors(true);
    setErrorMsg(null);
    try {
      await downloadImportErrorReport(job.id);
    } catch (err) {
      setErrorMsg(
        err instanceof PatientImportExportClientError
          ? err.message
          : 'Unable to download validation error report.'
      );
    } finally {
      setDownloadingErrors(false);
    }
  };

  const unresolvedRowsOnPage = rows.filter(isUnresolvedDuplicateRow);

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 sm:grid-cols-5 gap-2.5">
        <div className="rounded-xl bg-[#F0F9FF] border border-sky-100 p-2.5">
          <p className="text-[10px] font-bold uppercase tracking-wider text-slate-500">Total Rows</p>
          <p className="text-base font-black text-[#0F172A] tabular-nums mt-0.5">{counts.total}</p>
        </div>
        <div className="rounded-xl bg-emerald-50/70 border border-emerald-200/80 p-2.5">
          <p className="text-[10px] font-bold uppercase tracking-wider text-emerald-700">Valid</p>
          <p className="text-base font-black text-emerald-700 tabular-nums mt-0.5">{counts.valid}</p>
        </div>
        <div className="rounded-xl bg-rose-50/70 border border-rose-200/80 p-2.5">
          <p className="text-[10px] font-bold uppercase tracking-wider text-rose-700">Invalid</p>
          <p className="text-base font-black text-rose-700 tabular-nums mt-0.5">{counts.invalid}</p>
        </div>
        <div className="rounded-xl bg-amber-50/70 border border-amber-200/80 p-2.5">
          <p className="text-[10px] font-bold uppercase tracking-wider text-amber-800">
            Dup. Warnings (Page)
          </p>
          <p className="text-base font-black text-amber-800 tabular-nums mt-0.5">
            {counts.duplicateWarnings}
          </p>
        </div>
        <div className="rounded-xl bg-slate-50 border border-slate-200/80 p-2.5 col-span-2 sm:col-span-1">
          <p className="text-[10px] font-bold uppercase tracking-wider text-slate-500">Skipped</p>
          <p className="text-base font-black text-slate-700 tabular-nums mt-0.5">{counts.skipped}</p>
        </div>
      </div>

      <DuplicateResolution
        unresolvedRows={unresolvedRowsOnPage}
        busy={resolving}
        onResolve={handleResolveDuplicates}
      />

      {errorMsg && (
        <div className="rounded-xl border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-xs font-semibold text-rose-800 flex items-center gap-2">
          <AlertCircleIcon className="w-4 h-4 shrink-0" />
          <span>{errorMsg}</span>
        </div>
      )}

      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5 p-1 rounded-xl bg-slate-100 border border-slate-200/80">
          {(['all', 'valid', 'invalid', 'skipped'] as const).map((tab) => (
            <button
              key={tab}
              type="button"
              onClick={() => {
                setFilterTab(tab);
                setPage(1);
              }}
              className={`min-h-[34px] px-3 py-1 rounded-lg text-xs font-bold capitalize transition-all cursor-pointer ${
                filterTab === tab
                  ? 'bg-white text-[#042451] shadow-2xs'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              {tab}
            </button>
          ))}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {counts.invalid > 0 && (
            <button
              type="button"
              onClick={() => void handleDownloadErrors()}
              disabled={downloadingErrors}
              className="min-h-[36px] inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl border border-slate-300 bg-white hover:bg-slate-50 text-xs font-bold text-[#042451] cursor-pointer disabled:opacity-50"
            >
              <DownloadIcon className="w-3.5 h-3.5 text-[#009FE3]" />
              <span>{downloadingErrors ? 'Downloading...' : 'Download Error Report'}</span>
            </button>
          )}
          <button
            type="button"
            onClick={() => void loadValidationData()}
            disabled={loading}
            className="min-h-[36px] inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl border border-slate-200 bg-white hover:bg-slate-50 text-xs font-bold text-slate-700 cursor-pointer"
          >
            <RefreshCwIcon className={`w-3.5 h-3.5 text-[#009FE3] ${loading ? 'animate-spin' : ''}`} />
            <span>Refresh</span>
          </button>
        </div>
      </div>

      <div className="rounded-2xl border border-slate-200 overflow-hidden bg-white">
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse min-w-[600px]">
            <thead>
              <tr className="bg-slate-50 border-b border-slate-200 text-[11px] font-bold uppercase tracking-wider text-slate-500">
                <th className="py-2.5 px-3.5 w-20">Row</th>
                <th className="py-2.5 px-3.5 w-36">Status</th>
                <th className="py-2.5 px-3.5">Validation Details</th>
                <th className="py-2.5 px-3.5 w-48 text-right">Duplicate Action</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 text-xs">
              {loading && rows.length === 0 ? (
                <tr>
                  <td colSpan={4} className="py-8 text-center text-slate-500">
                    Loading validated rows...
                  </td>
                </tr>
              ) : rows.length === 0 ? (
                <tr>
                  <td colSpan={4} className="py-8 text-center text-slate-500">
                    No rows found for this filter.
                  </td>
                </tr>
              ) : (
                rows.map((row) => {
                  const isDup = isUnresolvedDuplicateRow(row);
                  const detailsText =
                    row.validationErrors.map((e) => e.message).join(' ') ||
                    row.importError ||
                    'Validated and ready to import';

                  return (
                    <tr key={row.id} className="hover:bg-slate-50/70">
                      <td className="py-2.5 px-3.5 font-bold text-[#0F172A] tabular-nums">
                        #{row.rowNumber}
                      </td>
                      <td className="py-2.5 px-3.5">
                        <ImportRowStateBadge
                          validationStatus={row.validationStatus}
                          rowStatus={row.status}
                          isDuplicateWarning={isDup}
                        />
                      </td>
                      <td className="py-2.5 px-3.5 text-slate-700">{detailsText}</td>
                      <td className="py-2.5 px-3.5 text-right">
                        {isDup ? (
                          <div className="inline-flex items-center gap-1.5">
                            <button
                              type="button"
                              disabled={resolving}
                              onClick={() =>
                                void handleResolveDuplicates([
                                  { clientRowId: row.clientRowId, decision: 'import_anyway' },
                                ])
                              }
                              className="min-h-[32px] inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-[#009FE3] hover:bg-[#0284C7] text-white text-[11px] font-bold cursor-pointer disabled:opacity-50"
                            >
                              <CheckIcon className="w-3 h-3" />
                              <span>Import Anyway</span>
                            </button>
                            <button
                              type="button"
                              disabled={resolving}
                              onClick={() =>
                                void handleResolveDuplicates([
                                  { clientRowId: row.clientRowId, decision: 'skip' },
                                ])
                              }
                              className="min-h-[32px] inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 text-slate-700 text-[11px] font-bold cursor-pointer disabled:opacity-50"
                            >
                              <XIcon className="w-3 h-3" />
                              <span>Skip</span>
                            </button>
                          </div>
                        ) : (
                          <span className="text-[11px] text-slate-400">—</span>
                        )}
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
              disabled={page <= 1 || loading}
              onClick={() => setPage((p) => Math.max(1, p - 1))}
              aria-label="Previous validation page"
              className="min-h-[36px] px-2.5 rounded-xl border border-slate-200 bg-white disabled:opacity-40 cursor-pointer"
            >
              <ChevronLeftIcon className="w-4 h-4" />
            </button>
            <button
              type="button"
              disabled={page >= totalPages || loading}
              onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
              aria-label="Next validation page"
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
