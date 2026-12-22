'use client';

import React, { useState } from 'react';
import {
  AlertCircleIcon,
  AlertTriangleIcon,
  CheckCircleIcon,
  DownloadIcon,
  HistoryIcon,
  RefreshCwIcon,
  UsersIcon,
} from '@/components/icons';
import {
  downloadImportErrorReport,
  PatientImportExportClientError,
  type SafeImportJobSummary,
} from '@/lib/api/patient-import-export-client';
import { ImportProgressSummary } from './import-progress-summary';

export interface ImportResultStepProps {
  job: SafeImportJobSummary;
  branchName: string;
  onViewPatients: () => void;
  onOpenHistory: () => void;
  onStartAnother: () => void;
}

export function ImportResultStep({
  job,
  branchName,
  onViewPatients,
  onOpenHistory,
  onStartAnother,
}: ImportResultStepProps) {
  const [downloading, setDownloading] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const handleDownloadErrors = async () => {
    setDownloading(true);
    setErrorMsg(null);
    try {
      await downloadImportErrorReport(job.id);
    } catch (err) {
      setErrorMsg(
        err instanceof PatientImportExportClientError
          ? err.message
          : 'Unable to download error report.'
      );
    } finally {
      setDownloading(false);
    }
  };

  const isCancelled = job.status === 'cancelled';
  const isFailed = job.status === 'failed';
  const isPartial =
    job.status === 'completed' && (job.failedRows > 0 || job.skippedRows > 0);

  return (
    <div className="space-y-4">
      <div
        className={`rounded-2xl border p-4 flex items-start gap-3 ${
          isFailed
            ? 'border-rose-200 bg-rose-50 text-rose-900'
            : isCancelled || isPartial
              ? 'border-amber-200 bg-amber-50 text-amber-950'
              : 'border-emerald-200 bg-emerald-50 text-emerald-950'
        }`}
      >
        {isFailed ? (
          <AlertCircleIcon className="w-6 h-6 text-rose-600 shrink-0 mt-0.5" />
        ) : isCancelled || isPartial ? (
          <AlertTriangleIcon className="w-6 h-6 text-amber-600 shrink-0 mt-0.5" />
        ) : (
          <CheckCircleIcon className="w-6 h-6 text-emerald-600 shrink-0 mt-0.5" />
        )}
        <div className="space-y-1">
          <p className="text-sm font-black">
            {isFailed
              ? 'Patient import failed'
              : isCancelled
                ? 'Patient import cancelled'
                : isPartial
                  ? 'Import completed with skipped or failed rows'
                  : 'All patients imported successfully'}
          </p>
          <p className="text-xs opacity-90">
            Branch: <strong>{branchName}</strong>
            {job.startedAt ? ` • Started ${new Date(job.startedAt).toLocaleString()}` : ''}
            {job.completedAt ? ` • Finished ${new Date(job.completedAt).toLocaleString()}` : ''}
          </p>
        </div>
      </div>

      <ImportProgressSummary job={job} label="Final Import Summary" />

      {errorMsg && (
        <div className="rounded-xl border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-xs font-semibold text-rose-800 flex items-center gap-2">
          <AlertCircleIcon className="w-4 h-4 shrink-0" />
          <span>{errorMsg}</span>
        </div>
      )}

      <div className="flex flex-wrap items-center gap-2.5 pt-1">
        <button
          type="button"
          onClick={onViewPatients}
          className="min-h-[42px] inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-[#009FE3] hover:bg-[#0284C7] text-white text-xs font-bold cursor-pointer"
        >
          <UsersIcon className="w-4 h-4" />
          <span>View Patients</span>
        </button>

        {job.failedRows > 0 && (
          <button
            type="button"
            onClick={() => void handleDownloadErrors()}
            disabled={downloading}
            className="min-h-[42px] inline-flex items-center gap-2 px-4 py-2 rounded-xl border border-slate-300 bg-white hover:bg-slate-50 text-xs font-bold text-[#042451] cursor-pointer disabled:opacity-50"
          >
            <DownloadIcon className="w-4 h-4 text-[#009FE3]" />
            <span>{downloading ? 'Downloading...' : 'Download Error Report'}</span>
          </button>
        )}

        <button
          type="button"
          onClick={onOpenHistory}
          className="min-h-[42px] inline-flex items-center gap-2 px-4 py-2 rounded-xl border border-slate-200 bg-white hover:bg-slate-50 text-xs font-bold text-slate-700 cursor-pointer"
        >
          <HistoryIcon className="w-4 h-4 text-[#009FE3]" />
          <span>Import History</span>
        </button>

        <button
          type="button"
          onClick={onStartAnother}
          className="min-h-[42px] inline-flex items-center gap-2 px-4 py-2 rounded-xl border border-slate-200 bg-white hover:bg-slate-50 text-xs font-bold text-slate-700 cursor-pointer"
        >
          <RefreshCwIcon className="w-4 h-4 text-slate-500" />
          <span>Start Another Import</span>
        </button>
      </div>
    </div>
  );
}
