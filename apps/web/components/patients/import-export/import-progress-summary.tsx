'use client';

import React from 'react';
import type { SafeImportJobSummary } from '@/lib/api/patient-import-export-client';
import { JobStatusBadge } from './job-status-badge';

export interface ImportProgressSummaryProps {
  job: SafeImportJobSummary;
  label?: string;
}

export function ImportProgressSummary({ job, label }: ImportProgressSummaryProps) {
  const pct = Math.min(100, Math.max(0, Math.round(job.progressPercentage || 0)));

  return (
    <div className="bg-white rounded-2xl border border-slate-200/90 p-4 space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <p className="text-xs font-bold text-[#042451]">
            {label || 'Persisted Import Progress'}
          </p>
          <p className="text-[11px] text-slate-500 mt-0.5">
            Processed {job.processedRows.toLocaleString()} of {job.totalRows.toLocaleString()} patient records
          </p>
        </div>
        <div className="flex items-center gap-2.5">
          <span className="text-sm font-black text-[#0284C7] tabular-nums">{pct}%</span>
          <JobStatusBadge status={job.status} />
        </div>
      </div>

      <div
        role="progressbar"
        aria-label={label || 'Patient import progress'}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={pct}
        className="w-full h-3 rounded-full bg-[#E0F2FE] overflow-hidden"
      >
        <div
          className={`h-full rounded-full transition-all duration-300 ${
            job.status === 'failed'
              ? 'bg-rose-500'
              : job.status === 'cancelled'
                ? 'bg-slate-400'
                : job.status === 'completed'
                  ? 'bg-emerald-500'
                  : 'bg-[#009FE3]'
          }`}
          style={{ width: `${pct}%` }}
        />
      </div>

      <div className="sr-only" aria-live="polite">
        Import status {job.status}: {pct}% complete, {job.successfulRows} imported, {job.failedRows} failed,{' '}
        {job.skippedRows} skipped.
      </div>

      <div className="grid grid-cols-2 sm:grid-cols-5 gap-2.5">
        <div className="rounded-xl bg-[#F0F9FF] border border-sky-100 p-2.5">
          <p className="text-[10px] font-bold uppercase tracking-wider text-slate-500">Total</p>
          <p className="text-base font-black text-[#0F172A] tabular-nums mt-0.5">
            {job.totalRows.toLocaleString()}
          </p>
        </div>
        <div className="rounded-xl bg-slate-50 border border-slate-200/80 p-2.5">
          <p className="text-[10px] font-bold uppercase tracking-wider text-slate-500">Processed</p>
          <p className="text-base font-black text-[#042451] tabular-nums mt-0.5">
            {job.processedRows.toLocaleString()}
          </p>
        </div>
        <div className="rounded-xl bg-emerald-50/70 border border-emerald-200/80 p-2.5">
          <p className="text-[10px] font-bold uppercase tracking-wider text-emerald-700">Imported</p>
          <p className="text-base font-black text-emerald-700 tabular-nums mt-0.5">
            {job.successfulRows.toLocaleString()}
          </p>
        </div>
        <div className="rounded-xl bg-rose-50/70 border border-rose-200/80 p-2.5">
          <p className="text-[10px] font-bold uppercase tracking-wider text-rose-700">Failed</p>
          <p className="text-base font-black text-rose-700 tabular-nums mt-0.5">
            {job.failedRows.toLocaleString()}
          </p>
        </div>
        <div className="rounded-xl bg-slate-50 border border-slate-200/80 p-2.5 col-span-2 sm:col-span-1">
          <p className="text-[10px] font-bold uppercase tracking-wider text-slate-500">Skipped</p>
          <p className="text-base font-black text-slate-700 tabular-nums mt-0.5">
            {job.skippedRows.toLocaleString()}
          </p>
        </div>
      </div>
    </div>
  );
}
