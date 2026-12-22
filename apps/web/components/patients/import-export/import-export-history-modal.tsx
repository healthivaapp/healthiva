'use client';

import React, { useEffect, useState } from 'react';
import { DownloadIcon, HistoryIcon, UploadIcon, XIcon } from '@/components/icons';
import type { SafeImportJobSummary } from '@/lib/api/patient-import-export-client';
import { useModalScrollLock } from '@/lib/hooks/use-modal-scroll-lock';
import { ExportHistory } from './export-history';
import { ImportHistory } from './import-history';

export interface ImportExportHistoryModalProps {
  canImport: boolean;
  canExport: boolean;
  isWriteLocked: boolean;
  initialTab?: 'import' | 'export';
  onClose: () => void;
  onResumeImportJob: (job: SafeImportJobSummary) => void;
}

export function ImportExportHistoryModal({
  canImport,
  canExport,
  isWriteLocked,
  initialTab,
  onClose,
  onResumeImportJob,
}: ImportExportHistoryModalProps) {
  useModalScrollLock(true);

  const [activeTab, setActiveTab] = useState<'import' | 'export'>(() => {
    if (initialTab === 'export' && canExport) return 'export';
    if (initialTab === 'import' && canImport) return 'import';
    return canImport ? 'import' : 'export';
  });

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 backdrop-blur-[1px] p-0 sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="import-export-history-title"
    >
      <div className="bg-white w-full h-full sm:h-auto sm:max-h-[90vh] sm:max-w-5xl sm:rounded-3xl border border-slate-200 shadow-2xl flex flex-col overflow-hidden">
        <div className="px-4 sm:px-6 py-4 border-b border-slate-100 bg-[#F0F9FF]/70 flex items-center justify-between gap-3">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-9 h-9 rounded-xl bg-[#009FE3] text-white flex items-center justify-center shrink-0">
              <HistoryIcon className="w-4 h-4" />
            </div>
            <div className="min-w-0">
              <h2 id="import-export-history-title" className="text-base font-black text-[#042451] truncate">
                Patient Import &amp; Export History
              </h2>
              <p className="text-xs text-slate-600 truncate">
                Review authorized bulk import jobs and persistent patient export records.
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close history"
            className="min-w-[40px] min-h-[40px] rounded-xl border border-slate-200 bg-white hover:bg-slate-50 flex items-center justify-center text-slate-600 cursor-pointer shrink-0"
          >
            <XIcon className="w-4 h-4" />
          </button>
        </div>

        {canImport && canExport && (
          <div className="px-4 sm:px-6 pt-3 border-b border-slate-100 bg-white flex items-center gap-2" role="tablist">
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'import'}
              onClick={() => setActiveTab('import')}
              className={`min-h-[40px] inline-flex items-center gap-1.5 px-3.5 py-2 border-b-2 text-xs font-bold transition-colors cursor-pointer ${
                activeTab === 'import'
                  ? 'border-[#009FE3] text-[#042451]'
                  : 'border-transparent text-slate-500 hover:text-slate-800'
              }`}
            >
              <UploadIcon className="w-3.5 h-3.5 text-[#009FE3]" />
              <span>Import History</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'export'}
              onClick={() => setActiveTab('export')}
              className={`min-h-[40px] inline-flex items-center gap-1.5 px-3.5 py-2 border-b-2 text-xs font-bold transition-colors cursor-pointer ${
                activeTab === 'export'
                  ? 'border-[#009FE3] text-[#042451]'
                  : 'border-transparent text-slate-500 hover:text-slate-800'
              }`}
            >
              <DownloadIcon className="w-3.5 h-3.5 text-[#009FE3]" />
              <span>Export History</span>
            </button>
          </div>
        )}

        <div className="flex-1 overflow-y-auto p-4 sm:p-6">
          {activeTab === 'import' && canImport && (
            <ImportHistory
              embedded
              canImport={canImport}
              isWriteLocked={isWriteLocked}
              onClose={onClose}
              onResumeJob={onResumeImportJob}
            />
          )}
          {activeTab === 'export' && canExport && <ExportHistory />}
        </div>
      </div>
    </div>
  );
}
