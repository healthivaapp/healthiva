'use client';

import React, { useRef, useState } from 'react';
import {
  AlertCircleIcon,
  FileSpreadsheetIcon,
  TrashIcon,
  UploadIcon,
} from '@/components/icons';
import {
  IMPORT_MAX_UPLOAD_BYTES,
  IMPORT_MAX_WORKBOOK_ROWS,
} from '@/lib/api/patient-import-export-client';

export interface ImportUploadStepProps {
  selectedFile: File | null;
  uploading: boolean;
  errorMsg: string | null;
  onSelectFile: (file: File | null) => void;
  onClearError: () => void;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function ImportUploadStep({
  selectedFile,
  uploading,
  errorMsg,
  onSelectFile,
  onClearError,
}: ImportUploadStepProps) {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [dragActive, setDragActive] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);

  const validateAndPick = (file: File | null) => {
    setLocalError(null);
    onClearError();
    if (!file) return;

    if (!file.name.toLowerCase().endsWith('.xlsx')) {
      setLocalError('Invalid file type. Please select an Excel (.xlsx) workbook.');
      return;
    }
    if (file.size === 0) {
      setLocalError('The selected Excel file is empty.');
      return;
    }
    if (file.size > IMPORT_MAX_UPLOAD_BYTES) {
      const maxMb = Math.round(IMPORT_MAX_UPLOAD_BYTES / (1024 * 1024));
      setLocalError(`File exceeds the ${maxMb} MB maximum upload size.`);
      return;
    }

    onSelectFile(file);
  };

  const activeError = localError || errorMsg;

  return (
    <div className="space-y-4">
      <div>
        <h3 className="text-sm font-black text-[#042451]">Upload Filled Excel Workbook</h3>
        <p className="text-xs text-slate-600 mt-1">
          Select your completed <code className="text-[11px] bg-slate-100 px-1 rounded">.xlsx</code> template (max {Math.round(IMPORT_MAX_UPLOAD_BYTES / (1024 * 1024))} MB, {IMPORT_MAX_WORKBOOK_ROWS.toLocaleString()} rows). Records are validated on the server before any patient is created.
        </p>
      </div>

      <input
        ref={inputRef}
        type="file"
        accept=".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
        className="sr-only"
        aria-label="Choose Excel workbook"
        disabled={uploading}
        onChange={(e) => {
          const f = e.target.files?.[0] || null;
          validateAndPick(f);
          e.target.value = '';
        }}
      />

      {!selectedFile ? (
        <div
          role="button"
          tabIndex={0}
          onClick={() => !uploading && inputRef.current?.click()}
          onKeyDown={(e) => {
            if ((e.key === 'Enter' || e.key === ' ') && !uploading) {
              e.preventDefault();
              inputRef.current?.click();
            }
          }}
          onDragOver={(e) => {
            e.preventDefault();
            if (!uploading) setDragActive(true);
          }}
          onDragLeave={() => setDragActive(false)}
          onDrop={(e) => {
            e.preventDefault();
            setDragActive(false);
            if (!uploading) {
              validateAndPick(e.dataTransfer.files?.[0] || null);
            }
          }}
          className={`rounded-2xl border-2 border-dashed p-6 sm:p-10 text-center transition-all cursor-pointer ${
            dragActive
              ? 'border-[#009FE3] bg-[#E0F2FE]/50'
              : 'border-slate-300 bg-[#F0F9FF]/40 hover:border-[#009FE3] hover:bg-[#F0F9FF]'
          }`}
        >
          <div className="w-12 h-12 rounded-2xl bg-[#E0F2FE] text-[#0284C7] flex items-center justify-center mx-auto mb-3">
            <UploadIcon className="w-6 h-6" />
          </div>
          <p className="text-sm font-bold text-[#042451]">
            Drag and drop your Excel (.xlsx) file here
          </p>
          <p className="text-xs text-slate-500 mt-1">
            or click to browse from your computer
          </p>
        </div>
      ) : (
        <div className="rounded-2xl border border-sky-200 bg-[#F0F9FF]/70 p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="flex items-center gap-3 min-w-0">
            <div className="w-10 h-10 rounded-xl bg-[#009FE3] text-white flex items-center justify-center shrink-0">
              <FileSpreadsheetIcon className="w-5 h-5" />
            </div>
            <div className="min-w-0">
              <p className="text-xs font-black text-[#042451] truncate">{selectedFile.name}</p>
              <p className="text-[11px] text-slate-600 mt-0.5">
                {formatBytes(selectedFile.size)} • Ready to upload and validate
              </p>
            </div>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              disabled={uploading}
              onClick={() => inputRef.current?.click()}
              className="min-h-[38px] px-3 py-1.5 rounded-xl border border-slate-300 bg-white hover:bg-slate-50 disabled:opacity-50 text-xs font-bold text-slate-700 cursor-pointer"
            >
              Replace
            </button>
            <button
              type="button"
              disabled={uploading}
              onClick={() => {
                onSelectFile(null);
                setLocalError(null);
                onClearError();
              }}
              aria-label="Remove selected file"
              className="min-h-[38px] inline-flex items-center gap-1 px-3 py-1.5 rounded-xl border border-rose-200 bg-rose-50 hover:bg-rose-100 disabled:opacity-50 text-xs font-bold text-rose-700 cursor-pointer"
            >
              <TrashIcon className="w-3.5 h-3.5" />
              <span>Remove</span>
            </button>
          </div>
        </div>
      )}

      {uploading && (
        <div className="rounded-xl border border-sky-200 bg-sky-50 px-3.5 py-2.5 text-xs font-semibold text-[#0284C7]">
          Uploading and validating workbook on the server. Please do not close this window...
        </div>
      )}

      {activeError && (
        <div className="rounded-xl border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-xs font-semibold text-rose-800 flex items-center gap-2">
          <AlertCircleIcon className="w-4 h-4 shrink-0" />
          <span>{activeError}</span>
        </div>
      )}
    </div>
  );
}
