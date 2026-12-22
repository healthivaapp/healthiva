'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { AlertCircleIcon, RefreshCwIcon, ShieldCheckIcon, XIcon } from '@/components/icons';
import {
  cancelImportJob,
  getImportJob,
  IMPORT_MAX_BATCH_SIZE,
  PatientImportExportClientError,
  processImportBatch,
  type SafeImportJobSummary,
} from '@/lib/api/patient-import-export-client';
import { ImportProgressSummary } from './import-progress-summary';

export interface ImportProcessingStepProps {
  job: SafeImportJobSummary;
  onJobUpdated: (job: SafeImportJobSummary) => void;
  onTerminalState: (job: SafeImportJobSummary) => void;
}

const MAX_CONSECUTIVE_RETRIES = 2;

export function ImportProcessingStep({
  job,
  onJobUpdated,
  onTerminalState,
}: ImportProcessingStepProps) {
  const [running, setRunning] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [showCancelConfirm, setShowCancelConfirm] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [retryableError, setRetryableError] = useState(false);

  const loopActiveRef = useRef(false);
  const abortRef = useRef<AbortController | null>(null);

  const runSequentialBatches = useCallback(async () => {
    if (loopActiveRef.current) return;
    if (job.status === 'completed' || job.status === 'failed' || job.status === 'cancelled') {
      onTerminalState(job);
      return;
    }

    loopActiveRef.current = true;
    setRunning(true);
    setErrorMsg(null);
    setRetryableError(false);

    const ctrl = new AbortController();
    abortRef.current = ctrl;
    let consecutiveRetries = 0;

    try {
      while (loopActiveRef.current && !ctrl.signal.aborted) {
        try {
          const res = await processImportBatch(job.id, IMPORT_MAX_BATCH_SIZE, ctrl.signal);
          consecutiveRetries = 0;
          onJobUpdated(res.job);

          if (
            res.isComplete ||
            res.remainingPending === 0 ||
            res.job.status === 'completed' ||
            res.job.status === 'failed' ||
            res.job.status === 'cancelled'
          ) {
            onTerminalState(res.job);
            break;
          }
        } catch (err) {
          if (ctrl.signal.aborted) break;

          const isClientErr = err instanceof PatientImportExportClientError;
          const canRetry = isClientErr
            ? err.retryable
            : err instanceof TypeError; // network error

          if (canRetry && consecutiveRetries < MAX_CONSECUTIVE_RETRIES) {
            consecutiveRetries += 1;
            await new Promise((r) => setTimeout(r, 1500));
            continue;
          }

          // Refresh persisted job state in case it completed or was cancelled concurrently
          try {
            const latest = await getImportJob(job.id, ctrl.signal);
            onJobUpdated(latest);
            if (
              latest.status === 'completed' ||
              latest.status === 'failed' ||
              latest.status === 'cancelled'
            ) {
              onTerminalState(latest);
              break;
            }
          } catch {
            // Keep original error
          }

          setErrorMsg(
            isClientErr
              ? err.message
              : 'A network interruption paused batch processing. You can resume safely from the last completed batch.'
          );
          setRetryableError(canRetry || (isClientErr && err.status >= 500));
          break;
        }
      }
    } finally {
      loopActiveRef.current = false;
      setRunning(false);
    }
  }, [job, onJobUpdated, onTerminalState]);

  useEffect(() => {
    const timer = setTimeout(() => {
      void runSequentialBatches();
    }, 0);
    return () => {
      clearTimeout(timer);
      loopActiveRef.current = false;
      abortRef.current?.abort();
    };
    // Only auto-start when entering this step for a specific job ID
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [job.id]);

  const handleConfirmCancel = async () => {
    setCancelling(true);
    setErrorMsg(null);
    loopActiveRef.current = false;
    abortRef.current?.abort();

    try {
      const cancelled = await cancelImportJob(job.id, 'USER_CANCELLED');
      onJobUpdated(cancelled);
      setShowCancelConfirm(false);
      onTerminalState(cancelled);
    } catch (err) {
      setErrorMsg(
        err instanceof PatientImportExportClientError
          ? err.message
          : 'Unable to cancel import job.'
      );
    } finally {
      setCancelling(false);
    }
  };

  return (
    <div className="space-y-4">
      <ImportProgressSummary job={job} label="Server-Driven Batch Processing (50 rows/batch)" />

      <div className="rounded-2xl border border-sky-200/80 bg-[#F0F9FF]/70 p-3.5 flex items-start gap-2.5 text-xs text-[#042451]">
        <ShieldCheckIcon className="w-4 h-4 text-[#0284C7] shrink-0 mt-0.5" />
        <p>
          Processing runs sequentially in batches of up to {IMPORT_MAX_BATCH_SIZE} patients while this screen remains open. If you close or refresh your browser, processing pauses safely at the last committed batch and can be resumed later from Import History.
        </p>
      </div>

      {errorMsg && (
        <div className="rounded-xl border border-rose-200 bg-rose-50 px-3.5 py-3 text-xs text-rose-900 space-y-2">
          <div className="flex items-start gap-2 font-semibold">
            <AlertCircleIcon className="w-4 h-4 shrink-0 mt-0.5 text-rose-600" />
            <span>{errorMsg}</span>
          </div>
          {!running && (
            <button
              type="button"
              onClick={() => void runSequentialBatches()}
              className="min-h-[36px] inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-[#009FE3] hover:bg-[#0284C7] text-white text-xs font-bold cursor-pointer"
            >
              <RefreshCwIcon className="w-3.5 h-3.5" />
              <span>{retryableError ? 'Retry Batch Processing' : 'Resume Processing'}</span>
            </button>
          )}
        </div>
      )}

      {showCancelConfirm ? (
        <div className="rounded-2xl border border-rose-200 bg-rose-50 p-4 space-y-3">
          <p className="text-xs font-bold text-rose-950">
            Cancel remaining import processing?
          </p>
          <p className="text-xs text-rose-800">
            Any patients already imported ({job.successfulRows.toLocaleString()}) will remain registered and will not be automatically deleted. Remaining pending rows will be cancelled.
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={cancelling}
              onClick={() => void handleConfirmCancel()}
              className="min-h-[38px] px-3.5 py-1.5 rounded-xl bg-rose-600 hover:bg-rose-700 disabled:opacity-50 text-white text-xs font-bold cursor-pointer"
            >
              {cancelling ? 'Cancelling...' : 'Yes, Cancel Remaining Import'}
            </button>
            <button
              type="button"
              disabled={cancelling}
              onClick={() => setShowCancelConfirm(false)}
              className="min-h-[38px] px-3.5 py-1.5 rounded-xl border border-slate-300 bg-white hover:bg-slate-50 text-slate-700 text-xs font-bold cursor-pointer"
            >
              Continue Importing
            </button>
          </div>
        </div>
      ) : (
        <div className="flex items-center justify-end">
          <button
            type="button"
            disabled={cancelling}
            onClick={() => setShowCancelConfirm(true)}
            className="min-h-[40px] inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl border border-rose-200 bg-rose-50 hover:bg-rose-100 text-xs font-bold text-rose-700 cursor-pointer"
          >
            <XIcon className="w-4 h-4" />
            <span>Cancel Import</span>
          </button>
        </div>
      )}
    </div>
  );
}
