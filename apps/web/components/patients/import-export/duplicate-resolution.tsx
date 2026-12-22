'use client';

import React from 'react';
import { AlertTriangleIcon, CheckIcon, XIcon } from '@/components/icons';
import type { SafeImportRowSummary } from '@/lib/api/patient-import-export-client';
import type { DuplicateDecision } from '@/lib/validation/patient-import-validation';

export function isUnresolvedDuplicateRow(row: SafeImportRowSummary): boolean {
  return (
    row.importError === 'DUPLICATE_NAME_MOBILE_DECISION_REQUIRED' ||
    row.validationErrors.some((e) => e.code === 'DUPLICATE_NAME_MOBILE_DECISION_REQUIRED')
  );
}

export interface DuplicateResolutionProps {
  unresolvedRows: SafeImportRowSummary[];
  busy: boolean;
  disabled?: boolean;
  onResolve: (decisions: Array<{ clientRowId: string; decision: DuplicateDecision }>) => Promise<void>;
}

export function DuplicateResolution({
  unresolvedRows,
  busy,
  disabled,
  onResolve,
}: DuplicateResolutionProps) {
  if (unresolvedRows.length === 0) return null;

  const handleBulk = (decision: DuplicateDecision) => {
    const payload = unresolvedRows.map((r) => ({
      clientRowId: r.clientRowId,
      decision,
    }));
    void onResolve(payload);
  };

  return (
    <div className="rounded-2xl border border-amber-200 bg-amber-50/70 p-3.5 sm:p-4 space-y-2.5">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
        <div className="flex items-start gap-2.5">
          <AlertTriangleIcon className="w-5 h-5 text-amber-700 shrink-0 mt-0.5" />
          <div>
            <p className="text-xs font-bold text-amber-950">
              {unresolvedRows.length} duplicate warning{unresolvedRows.length === 1 ? '' : 's'} on this page require a decision
            </p>
            <p className="text-[11px] text-amber-800 mt-0.5">
              Same normalized name and mobile already exist in your organization. Choose Import Anyway to register a new patient record, or Skip to omit the row. Existing patients are never overwritten.
            </p>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <button
            type="button"
            disabled={busy || disabled}
            onClick={() => handleBulk('import_anyway')}
            className="min-h-[38px] inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-[#009FE3] hover:bg-[#0284C7] disabled:opacity-50 text-white text-xs font-bold transition-colors cursor-pointer"
          >
            <CheckIcon className="w-3.5 h-3.5" />
            <span>Import All Anyway</span>
          </button>
          <button
            type="button"
            disabled={busy || disabled}
            onClick={() => handleBulk('skip')}
            className="min-h-[38px] inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-white hover:bg-slate-50 border border-slate-300 disabled:opacity-50 text-slate-700 text-xs font-bold transition-colors cursor-pointer"
          >
            <XIcon className="w-3.5 h-3.5" />
            <span>Skip All</span>
          </button>
        </div>
      </div>
    </div>
  );
}
