'use client';

import React, { useState } from 'react';
import {
  AlertCircleIcon,
  CheckCircleIcon,
  DownloadIcon,
  FileSpreadsheetIcon,
  ShieldCheckIcon,
} from '@/components/icons';
import {
  downloadImportTemplate,
  IMPORT_MAX_UPLOAD_BYTES,
  IMPORT_MAX_WORKBOOK_ROWS,
  PatientImportExportClientError,
  type AuthorizedClinicOption,
  type AuthorizedImportContext,
} from '@/lib/api/patient-import-export-client';

export interface ImportTemplateStepProps {
  context: AuthorizedImportContext;
  selectedClinic: AuthorizedClinicOption;
}

export function ImportTemplateStep({ context, selectedClinic }: ImportTemplateStepProps) {
  const [downloading, setDownloading] = useState(false);
  const [downloadedName, setDownloadedName] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const handleDownload = async () => {
    setDownloading(true);
    setErrorMsg(null);
    try {
      const fileName = await downloadImportTemplate(selectedClinic.id);
      setDownloadedName(fileName);
    } catch (err) {
      setErrorMsg(
        err instanceof PatientImportExportClientError
          ? err.message
          : 'Unable to download the Excel template.'
      );
    } finally {
      setDownloading(false);
    }
  };

  const maxMb = Math.round(IMPORT_MAX_UPLOAD_BYTES / (1024 * 1024));

  return (
    <div className="space-y-4">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 rounded-2xl border border-sky-200 bg-[#F0F9FF] p-4">
        <div className="flex items-start gap-3">
          <div className="w-10 h-10 rounded-xl bg-[#009FE3] text-white flex items-center justify-center shrink-0">
            <FileSpreadsheetIcon className="w-5 h-5" />
          </div>
          <div>
            <p className="text-xs font-black text-[#042451]">
              Excel Template for {selectedClinic.name} ({selectedClinic.code})
            </p>
            <p className="text-[11px] text-slate-600 mt-0.5">
              {context.formVersionId
                ? `Includes standard patient columns plus ${context.dynamicFields.length} published dynamic field${context.dynamicFields.length === 1 ? '' : 's'} for this branch.`
                : 'Includes standard Healthiva patient registration columns.'}
            </p>
          </div>
        </div>
        <button
          type="button"
          onClick={() => void handleDownload()}
          disabled={downloading}
          className="min-h-[42px] inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl bg-[#009FE3] hover:bg-[#0284C7] disabled:opacity-50 text-white text-xs font-bold shadow-xs transition-colors cursor-pointer shrink-0"
        >
          <DownloadIcon className="w-4 h-4" />
          <span>{downloading ? 'Generating Template...' : 'Download Template (.xlsx)'}</span>
        </button>
      </div>

      {downloadedName && (
        <div className="rounded-xl border border-emerald-200 bg-emerald-50 px-3.5 py-2.5 text-xs font-semibold text-emerald-800 flex items-center gap-2">
          <CheckCircleIcon className="w-4 h-4 shrink-0" />
          <span>Template downloaded: {downloadedName}</span>
        </div>
      )}

      {errorMsg && (
        <div className="rounded-xl border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-xs font-semibold text-rose-800 flex items-center gap-2">
          <AlertCircleIcon className="w-4 h-4 shrink-0" />
          <span>{errorMsg}</span>
        </div>
      )}

      {context.dynamicFields.length > 0 && (
        <div className="rounded-2xl border border-slate-200 bg-white p-4 space-y-2.5">
          <p className="text-xs font-bold text-[#042451]">
            Published Dynamic Fields Included in Template
          </p>
          <div className="flex flex-wrap gap-2">
            {context.dynamicFields.map((field) => (
              <span
                key={field.field_key}
                className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-slate-50 border border-slate-200 text-[11px] font-semibold text-slate-700"
              >
                <span>{field.label}</span>
                {field.is_required && <span className="text-rose-600 font-black">*</span>}
              </span>
            ))}
          </div>
        </div>
      )}

      <div className="rounded-2xl border border-slate-200 bg-white p-4 space-y-2.5">
        <div className="flex items-center gap-2 text-xs font-bold text-[#042451]">
          <ShieldCheckIcon className="w-4 h-4 text-[#009FE3]" />
          <span>Important Template & Validation Rules</span>
        </div>
        <ul className="space-y-1.5 text-xs text-slate-600 list-disc pl-5">
          <li>Fill patient records only in the <strong className="text-slate-800">Patients</strong> worksheet and follow the <strong className="text-slate-800">Instructions</strong> worksheet.</li>
          <li>Do not rename, delete, or alter the protected template structure or hidden metadata sheet.</li>
          <li><strong className="text-slate-800">Full Name</strong> is required. Missing mobile numbers are permitted when supported by your clinic registration schema.</li>
          <li>Patient codes (<code className="text-[11px] bg-slate-100 px-1 rounded">PT-...</code>) are generated automatically. Existing patient codes cannot be overwritten.</li>
          <li>Supported format: <strong className="text-slate-800">.xlsx</strong> up to <strong className="text-slate-800">{maxMb} MB</strong> and <strong className="text-slate-800">{IMPORT_MAX_WORKBOOK_ROWS.toLocaleString()} rows</strong> per workbook.</li>
        </ul>
      </div>
    </div>
  );
}
