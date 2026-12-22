'use client';

import React from 'react';
import {
  AlertCircleIcon,
  AlertTriangleIcon,
  CheckCircleIcon,
  ClockIcon,
  FileTextIcon,
  RefreshCwIcon,
  XIcon,
} from '@/components/icons';
import type { ImportJobStatus, ImportRowStatus, ValidationStatus } from '@/lib/validation/patient-import-validation';
import type { ExportJobStatus } from '@/lib/api/patient-import-export-client';

export type AnyJobStatus = ImportJobStatus | ExportJobStatus;

const JOB_STATUS_CONFIG: Record<
  AnyJobStatus,
  { label: string; className: string; icon: 'draft' | 'validating' | 'processing' | 'completed' | 'failed' | 'cancelled' | 'pending' }
> = {
  draft: {
    label: 'Draft',
    className: 'bg-slate-100 text-slate-700 border-slate-200',
    icon: 'draft',
  },
  pending: {
    label: 'Pending',
    className: 'bg-sky-50 text-[#0284C7] border-sky-200',
    icon: 'pending',
  },
  validating: {
    label: 'Validating',
    className: 'bg-amber-50 text-amber-800 border-amber-200',
    icon: 'validating',
  },
  processing: {
    label: 'Processing',
    className: 'bg-sky-50 text-[#0284C7] border-sky-200',
    icon: 'processing',
  },
  completed: {
    label: 'Completed',
    className: 'bg-emerald-50 text-emerald-800 border-emerald-200',
    icon: 'completed',
  },
  failed: {
    label: 'Failed',
    className: 'bg-rose-50 text-rose-800 border-rose-200',
    icon: 'failed',
  },
  cancelled: {
    label: 'Cancelled',
    className: 'bg-slate-100 text-slate-600 border-slate-300',
    icon: 'cancelled',
  },
};

export function JobStatusBadge({ status }: { status: AnyJobStatus }) {
  const cfg = JOB_STATUS_CONFIG[status] || JOB_STATUS_CONFIG.draft;
  return (
    <span
      className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full border text-[11px] font-bold whitespace-nowrap ${cfg.className}`}
    >
      {cfg.icon === 'completed' && <CheckCircleIcon className="w-3.5 h-3.5 shrink-0" />}
      {cfg.icon === 'failed' && <AlertCircleIcon className="w-3.5 h-3.5 shrink-0" />}
      {cfg.icon === 'cancelled' && <XIcon className="w-3.5 h-3.5 shrink-0" />}
      {cfg.icon === 'processing' && <RefreshCwIcon className="w-3.5 h-3.5 shrink-0 animate-spin" />}
      {cfg.icon === 'validating' && <AlertTriangleIcon className="w-3.5 h-3.5 shrink-0" />}
      {cfg.icon === 'pending' && <ClockIcon className="w-3.5 h-3.5 shrink-0" />}
      {cfg.icon === 'draft' && <FileTextIcon className="w-3.5 h-3.5 shrink-0" />}
      <span>{cfg.label}</span>
    </span>
  );
}

export function ImportRowStateBadge({
  validationStatus,
  rowStatus,
  isDuplicateWarning,
}: {
  validationStatus: ValidationStatus;
  rowStatus: ImportRowStatus;
  isDuplicateWarning?: boolean;
}) {
  if (rowStatus === 'imported') {
    return (
      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-emerald-50 text-emerald-700 border border-emerald-200 text-[11px] font-bold whitespace-nowrap">
        <CheckCircleIcon className="w-3 h-3 shrink-0" />
        <span>Imported</span>
      </span>
    );
  }
  if (rowStatus === 'skipped') {
    return (
      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-slate-100 text-slate-700 border border-slate-200 text-[11px] font-bold whitespace-nowrap">
        <XIcon className="w-3 h-3 shrink-0" />
        <span>Skipped</span>
      </span>
    );
  }
  if (rowStatus === 'failed') {
    return (
      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-rose-50 text-rose-700 border border-rose-200 text-[11px] font-bold whitespace-nowrap">
        <AlertCircleIcon className="w-3 h-3 shrink-0" />
        <span>Failed</span>
      </span>
    );
  }
  if (isDuplicateWarning) {
    return (
      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-amber-50 text-amber-800 border border-amber-200 text-[11px] font-bold whitespace-nowrap">
        <AlertTriangleIcon className="w-3 h-3 shrink-0" />
        <span>Duplicate Warning</span>
      </span>
    );
  }
  if (validationStatus === 'valid') {
    return (
      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-emerald-50 text-emerald-700 border border-emerald-200 text-[11px] font-bold whitespace-nowrap">
        <CheckCircleIcon className="w-3 h-3 shrink-0" />
        <span>Valid</span>
      </span>
    );
  }
  if (validationStatus === 'invalid') {
    return (
      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-rose-50 text-rose-700 border border-rose-200 text-[11px] font-bold whitespace-nowrap">
        <AlertCircleIcon className="w-3 h-3 shrink-0" />
        <span>Invalid</span>
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-slate-100 text-slate-600 border border-slate-200 text-[11px] font-bold whitespace-nowrap">
      <ClockIcon className="w-3 h-3 shrink-0" />
      <span>Pending</span>
    </span>
  );
}
