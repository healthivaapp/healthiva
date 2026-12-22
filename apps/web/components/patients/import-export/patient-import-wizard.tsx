'use client';

import React, { useCallback, useEffect, useState } from 'react';
import {
  AlertCircleIcon,
  CheckIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  XIcon,
} from '@/components/icons';
import {
  completeImportValidation,
  createImportJob,
  fetchImportContext,
  PatientImportExportClientError,
  uploadImportWorkbook,
  type AuthorizedImportContext,
  type SafeImportJobSummary,
} from '@/lib/api/patient-import-export-client';
import { useModalScrollLock } from '@/lib/hooks/use-modal-scroll-lock';
import { ImportBranchStep } from './import-branch-step';
import { ImportProcessingStep } from './import-processing-step';
import { ImportResultStep } from './import-result-step';
import { ImportTemplateStep } from './import-template-step';
import { ImportUploadStep } from './import-upload-step';
import { ImportValidationStep } from './import-validation-step';

export interface PatientImportWizardProps {
  initialJob?: SafeImportJobSummary | null;
  onClose: () => void;
  onImportFinished: () => void;
  onOpenHistory: () => void;
}

const STEPS = [
  { num: 1, title: 'Branch' },
  { num: 2, title: 'Template' },
  { num: 3, title: 'Upload' },
  { num: 4, title: 'Validate' },
  { num: 5, title: 'Process' },
  { num: 6, title: 'Result' },
] as const;

function resolveInitialStep(job?: SafeImportJobSummary | null): number {
  if (!job) return 1;
  if (job.status === 'draft') return job.totalRows > 0 ? 4 : 3;
  if (job.status === 'validating') return 4;
  if (job.status === 'processing') return 5;
  return 6;
}

export function PatientImportWizard({
  initialJob = null,
  onClose,
  onImportFinished,
  onOpenHistory,
}: PatientImportWizardProps) {
  useModalScrollLock(true);

  const [step, setStep] = useState<number>(() => resolveInitialStep(initialJob));
  const [context, setContext] = useState<AuthorizedImportContext | null>(null);
  const [contextLoading, setContextLoading] = useState(true);
  const [selectedClinicId, setSelectedClinicId] = useState<string>(initialJob?.clinicId || '');
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [job, setJob] = useState<SafeImportJobSummary | null>(initialJob);
  const [hasUnresolvedDuplicates, setHasUnresolvedDuplicates] = useState(false);

  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [confirmDiscardOpen, setConfirmDiscardOpen] = useState(false);

  const loadContext = useCallback(async (clinicId?: string | null) => {
    setContextLoading(true);
    setErrorMsg(null);
    try {
      const ctx = await fetchImportContext(clinicId);
      setContext(ctx);
      if (!clinicId && ctx.clinics.length === 1) {
        setSelectedClinicId(ctx.clinics[0].id);
      }
    } catch (err) {
      setErrorMsg(
        err instanceof PatientImportExportClientError
          ? err.message
          : 'Unable to load authorized branches for import.'
      );
    } finally {
      setContextLoading(false);
    }
  }, []);

  useEffect(() => {
    const timer = setTimeout(() => {
      void loadContext(initialJob?.clinicId || null);
    }, 0);
    return () => clearTimeout(timer);
  }, [initialJob?.clinicId, loadContext]);

  const handleSelectClinic = (clinicId: string) => {
    setSelectedClinicId(clinicId);
    void loadContext(clinicId);
  };

  const selectedClinic =
    context?.clinics.find((c) => c.id === (job?.clinicId || selectedClinicId)) || null;

  const requestClose = useCallback(() => {
    if (submitting) return;
    if (step === 5 && job && (job.status === 'processing' || job.status === 'validating')) {
      setConfirmDiscardOpen(true);
      return;
    }
    if (step === 6 && job && job.successfulRows > 0) {
      onImportFinished();
    }
    onClose();
  }, [job, onClose, onImportFinished, step, submitting]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') requestClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [requestClose]);

  const handleUploadSubmit = async () => {
    if (!selectedFile || !selectedClinic || submitting) return;
    setSubmitting(true);
    setErrorMsg(null);
    try {
      let activeJob = job;
      if (!activeJob) {
        activeJob = await createImportJob({
          clinicId: selectedClinic.id,
          fileName: selectedFile.name,
          fileSizeBytes: selectedFile.size,
          mimeType: selectedFile.type,
        });
        setJob(activeJob);
      }
      const uploadRes = await uploadImportWorkbook(activeJob.id, selectedFile);
      setJob(uploadRes.job);
      setSelectedFile(null);
      setStep(4);
    } catch (err) {
      setErrorMsg(
        err instanceof PatientImportExportClientError
          ? err.message
          : 'Upload failed. You can retry safely.'
      );
    } finally {
      setSubmitting(false);
    }
  };

  const handleStartProcessing = async () => {
    if (!job || submitting) return;
    setSubmitting(true);
    setErrorMsg(null);
    try {
      const updated = await completeImportValidation(job.id);
      setJob(updated);
      if (
        updated.status === 'completed' ||
        updated.status === 'failed' ||
        updated.status === 'cancelled'
      ) {
        setStep(6);
      } else {
        setStep(5);
      }
    } catch (err) {
      setErrorMsg(
        err instanceof PatientImportExportClientError
          ? err.message
          : 'Unable to start import processing.'
      );
    } finally {
      setSubmitting(false);
    }
  };

  const handleStartAnother = () => {
    setJob(null);
    setSelectedFile(null);
    setErrorMsg(null);
    setHasUnresolvedDuplicates(false);
    setStep(1);
    void loadContext(null);
  };

  const isWriteLocked = Boolean(context?.isWriteLocked);

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 backdrop-blur-[1px] p-0 sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="patient-import-wizard-title"
    >
      <div className="bg-white w-full h-full sm:h-auto sm:max-h-[92vh] sm:max-w-4xl sm:rounded-3xl border border-slate-200 shadow-2xl flex flex-col overflow-hidden">
        {/* Header */}
        <div className="px-4 sm:px-6 py-4 border-b border-slate-100 bg-[#F0F9FF]/70 flex items-center justify-between gap-3">
          <div className="min-w-0">
            <h2 id="patient-import-wizard-title" className="text-base font-black text-[#042451]">
              Import Patients from Excel
            </h2>
            <p className="text-xs text-slate-600 mt-0.5 truncate">
              Step {step} of {STEPS.length}: {STEPS[step - 1]?.title}
              {selectedClinic ? ` • ${selectedClinic.name}` : ''}
            </p>
          </div>
          <button
            type="button"
            onClick={requestClose}
            aria-label="Close import wizard"
            className="min-w-[40px] min-h-[40px] rounded-xl border border-slate-200 bg-white hover:bg-slate-50 flex items-center justify-center text-slate-600 cursor-pointer shrink-0"
          >
            <XIcon className="w-4 h-4" />
          </button>
        </div>

        {/* Responsive Stepper */}
        <div className="px-4 sm:px-6 py-3 border-b border-slate-100 bg-white">
          <ol className="grid grid-cols-3 sm:grid-cols-6 gap-2" aria-label="Import workflow steps">
            {STEPS.map((s) => {
              const isCurrent = s.num === step;
              const isDone = s.num < step;
              return (
                <li
                  key={s.num}
                  className={`flex items-center gap-2 px-2.5 py-1.5 rounded-xl border text-[11px] font-bold ${
                    isCurrent
                      ? 'border-[#009FE3] bg-[#F0F9FF] text-[#042451]'
                      : isDone
                        ? 'border-emerald-200 bg-emerald-50/70 text-emerald-800'
                        : 'border-slate-200/80 bg-slate-50 text-slate-400'
                  }`}
                >
                  <span
                    className={`w-5 h-5 rounded-full flex items-center justify-center text-[10px] font-black shrink-0 ${
                      isCurrent
                        ? 'bg-[#009FE3] text-white'
                        : isDone
                          ? 'bg-emerald-600 text-white'
                          : 'bg-slate-200 text-slate-600'
                    }`}
                  >
                    {isDone ? <CheckIcon className="w-3 h-3" /> : s.num}
                  </span>
                  <span className="truncate">{s.title}</span>
                </li>
              );
            })}
          </ol>
        </div>

        {/* Main Content */}
        <div className="flex-1 overflow-y-auto p-4 sm:p-6 space-y-4">
          {isWriteLocked && (
            <div className="rounded-xl border border-amber-200 bg-amber-50 px-3.5 py-2.5 text-xs font-semibold text-amber-900 flex items-center gap-2">
              <AlertCircleIcon className="w-4 h-4 text-amber-700 shrink-0" />
              <span>
                Your clinic subscription is currently in read-only mode. New patient imports are disabled, while existing patient records and exports remain accessible.
              </span>
            </div>
          )}

          {confirmDiscardOpen && (
            <div className="rounded-2xl border border-amber-200 bg-amber-50 p-4 space-y-2.5">
              <p className="text-xs font-bold text-amber-950">
                Leave active import processing?
              </p>
              <p className="text-xs text-amber-900">
                Batch processing will pause safely at the last completed batch. You can resume this job later from Import History.
              </p>
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={onClose}
                  className="min-h-[36px] px-3 py-1.5 rounded-xl bg-amber-700 hover:bg-amber-800 text-white text-xs font-bold cursor-pointer"
                >
                  Pause & Close
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmDiscardOpen(false)}
                  className="min-h-[36px] px-3 py-1.5 rounded-xl border border-slate-300 bg-white text-xs font-bold text-slate-700 cursor-pointer"
                >
                  Stay Here
                </button>
              </div>
            </div>
          )}

          {step !== 3 && errorMsg && (
            <div className="rounded-xl border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-xs font-semibold text-rose-800 flex items-center gap-2">
              <AlertCircleIcon className="w-4 h-4 shrink-0" />
              <span>{errorMsg}</span>
            </div>
          )}

          {step === 1 && (
            <ImportBranchStep
              context={context}
              selectedClinicId={selectedClinicId}
              loading={contextLoading}
              onSelectClinic={handleSelectClinic}
            />
          )}

          {step === 2 && context && selectedClinic && (
            <ImportTemplateStep context={context} selectedClinic={selectedClinic} />
          )}

          {step === 3 && (
            <ImportUploadStep
              selectedFile={selectedFile}
              uploading={submitting}
              errorMsg={errorMsg}
              onSelectFile={setSelectedFile}
              onClearError={() => setErrorMsg(null)}
            />
          )}

          {step === 4 && job && (
            <ImportValidationStep
              job={job}
              onJobUpdated={setJob}
              onUnresolvedDuplicatesChange={setHasUnresolvedDuplicates}
            />
          )}

          {step === 5 && job && (
            <ImportProcessingStep
              job={job}
              onJobUpdated={setJob}
              onTerminalState={(terminal) => {
                setJob(terminal);
                setStep(6);
                if (terminal.successfulRows > 0) {
                  onImportFinished();
                }
              }}
            />
          )}

          {step === 6 && job && (
            <ImportResultStep
              job={job}
              branchName={selectedClinic?.name || 'Authorized Branch'}
              onViewPatients={() => {
                onImportFinished();
                onClose();
              }}
              onOpenHistory={onOpenHistory}
              onStartAnother={handleStartAnother}
            />
          )}
        </div>

        {/* Sticky Footer */}
        {step < 5 && (
          <div className="px-4 sm:px-6 py-3.5 border-t border-slate-100 bg-slate-50/90 flex items-center justify-between gap-2 shrink-0">
            <div>
              {step > 1 && !(step === 4 && initialJob) && (
                <button
                  type="button"
                  disabled={submitting}
                  onClick={() => {
                    setErrorMsg(null);
                    setStep((s) => Math.max(1, s - 1));
                  }}
                  className="min-h-[40px] inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl border border-slate-300 bg-white hover:bg-slate-50 disabled:opacity-50 text-xs font-bold text-slate-700 cursor-pointer"
                >
                  <ChevronLeftIcon className="w-4 h-4" />
                  <span>Back</span>
                </button>
              )}
            </div>

            <div className="flex items-center gap-2">
              {step === 1 && (
                <button
                  type="button"
                  disabled={!selectedClinic || isWriteLocked}
                  onClick={() => setStep(2)}
                  className="min-h-[40px] inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-[#009FE3] hover:bg-[#0284C7] disabled:bg-slate-200 disabled:text-slate-400 text-white text-xs font-bold cursor-pointer"
                >
                  <span>Continue to Template</span>
                  <ChevronRightIcon className="w-4 h-4" />
                </button>
              )}

              {step === 2 && (
                <button
                  type="button"
                  disabled={isWriteLocked}
                  onClick={() => setStep(3)}
                  className="min-h-[40px] inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-[#009FE3] hover:bg-[#0284C7] disabled:bg-slate-200 disabled:text-slate-400 text-white text-xs font-bold cursor-pointer"
                >
                  <span>Continue to Upload</span>
                  <ChevronRightIcon className="w-4 h-4" />
                </button>
              )}

              {step === 3 && (
                <button
                  type="button"
                  disabled={!selectedFile || !selectedClinic || submitting || isWriteLocked}
                  onClick={() => void handleUploadSubmit()}
                  className="min-h-[40px] inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-[#009FE3] hover:bg-[#0284C7] disabled:bg-slate-200 disabled:text-slate-400 text-white text-xs font-bold cursor-pointer"
                >
                  <span>{submitting ? 'Uploading & Validating...' : 'Upload & Validate'}</span>
                  <ChevronRightIcon className="w-4 h-4" />
                </button>
              )}

              {step === 4 && job && (
                <button
                  type="button"
                  disabled={submitting || hasUnresolvedDuplicates || isWriteLocked}
                  onClick={() => void handleStartProcessing()}
                  className="min-h-[40px] inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-[#009FE3] hover:bg-[#0284C7] disabled:bg-slate-200 disabled:text-slate-400 text-white text-xs font-bold cursor-pointer"
                >
                  <span>{submitting ? 'Starting Import...' : 'Start Import Processing'}</span>
                  <ChevronRightIcon className="w-4 h-4" />
                </button>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
