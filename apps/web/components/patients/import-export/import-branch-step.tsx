'use client';

import React from 'react';
import { AlertCircleIcon, BuildingIcon, CheckCircleIcon, FileSpreadsheetIcon } from '@/components/icons';
import type { AuthorizedImportContext } from '@/lib/api/patient-import-export-client';

export interface ImportBranchStepProps {
  context: AuthorizedImportContext | null;
  selectedClinicId: string;
  loading: boolean;
  onSelectClinic: (clinicId: string) => void;
}

export function ImportBranchStep({
  context,
  selectedClinicId,
  loading,
  onSelectClinic,
}: ImportBranchStepProps) {
  if (loading && !context) {
    return (
      <div className="space-y-3 py-4">
        <div className="h-16 rounded-2xl bg-slate-100 animate-pulse" />
        <div className="h-24 rounded-2xl bg-slate-100 animate-pulse" />
      </div>
    );
  }

  const clinics = context?.clinics || [];

  if (clinics.length === 0) {
    return (
      <div className="rounded-2xl border border-rose-200 bg-rose-50 p-4 flex items-start gap-3">
        <AlertCircleIcon className="w-5 h-5 text-rose-600 shrink-0 mt-0.5" />
        <div className="text-xs text-rose-900 space-y-1">
          <p className="font-bold">No active authorized clinic branches available</p>
          <p>
            You must be assigned to at least one active clinic branch to import patients. Contact your clinic owner or administrator if you believe this is an error.
          </p>
        </div>
      </div>
    );
  }

  const selectedClinic = clinics.find((c) => c.id === selectedClinicId) || null;

  return (
    <div className="space-y-4">
      <div>
        <h3 className="text-sm font-black text-[#042451]">Select Target Clinic Branch</h3>
        <p className="text-xs text-slate-600 mt-1">
          Choose the branch where these imported patients will be registered. Imported patients remain visible across your authorized organization directory while maintaining branch-level registration attribution.
        </p>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3" role="radiogroup" aria-label="Target clinic branch">
        {clinics.map((clinic) => {
          const isSelected = clinic.id === selectedClinicId;
          return (
            <button
              key={clinic.id}
              type="button"
              role="radio"
              aria-checked={isSelected}
              onClick={() => onSelectClinic(clinic.id)}
              className={`text-left p-4 rounded-2xl border transition-all cursor-pointer flex items-start gap-3 min-h-[72px] ${
                isSelected
                  ? 'border-[#009FE3] bg-[#F0F9FF] ring-2 ring-[#E0F2FE]'
                  : 'border-slate-200 bg-white hover:border-slate-300 hover:bg-slate-50/70'
              }`}
            >
              <div
                className={`w-9 h-9 rounded-xl flex items-center justify-center shrink-0 ${
                  isSelected ? 'bg-[#009FE3] text-white' : 'bg-slate-100 text-slate-600'
                }`}
              >
                <BuildingIcon className="w-4 h-4" />
              </div>
              <div className="min-w-0 flex-1">
                <div className="flex items-center justify-between gap-2">
                  <p className="text-xs font-black text-[#0F172A] truncate">{clinic.name}</p>
                  {isSelected && <CheckCircleIcon className="w-4 h-4 text-[#009FE3] shrink-0" />}
                </div>
                <p className="text-[11px] font-semibold text-slate-500 mt-0.5">
                  Code: {clinic.code} • Active Branch
                </p>
              </div>
            </button>
          );
        })}
      </div>

      {selectedClinic && (
        <div className="rounded-2xl border border-sky-200/80 bg-[#F0F9FF]/70 p-3.5 flex items-start gap-3">
          <FileSpreadsheetIcon className="w-5 h-5 text-[#0284C7] shrink-0 mt-0.5" />
          <div className="text-xs text-[#042451] space-y-1">
            <p className="font-bold">
              Selected Branch: {selectedClinic.name} ({selectedClinic.code})
            </p>
            <p className="text-slate-600">
              {context?.formVersionId
                ? `Published registration form active (${context.dynamicFields.length} custom field${context.dynamicFields.length === 1 ? '' : 's'} configured for this branch).`
                : 'Standard patient registration schema active (no custom fields published yet).'}
            </p>
          </div>
        </div>
      )}
    </div>
  );
}
