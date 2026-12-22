import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test from 'node:test';
import type { SupabaseClient } from '@supabase/supabase-js';
import { recordRegeneratedDownloadAudit } from '../lib/services/patient-export-service';

function makeMockClient(handler: (fn: string, args: Record<string, unknown>) => Promise<{ error: { code?: string; message?: string } | null }>) {
  return {
    rpc: (fn: string, args: Record<string, unknown>) => handler(fn, args),
  } as unknown as SupabaseClient;
}

test('Migration 27 BFF audit fails closed when RPC is missing or errors (no warning fallback)', async () => {
  const client = makeMockClient(async () => ({
    error: { code: 'PGRST202', message: 'Could not find the function fn_record_patient_export_regenerated_download' },
  }));

  await assert.rejects(
    () =>
      recordRegeneratedDownloadAudit({
        adminClient: client,
        organizationId: crypto.randomUUID(),
        actorUserId: crypto.randomUUID(),
        exportJobId: crypto.randomUUID(),
        totalExportedRows: 10,
        downloadRequestId: crypto.randomUUID(),
      }),
    (err: unknown) =>
      err instanceof Error &&
      'code' in err &&
      (err as { code: string }).code === 'EXPORT_AUDIT_FAILED'
  );
});

test('Migration 27 BFF audit reuses identical download_request_id on transient retry', async () => {
  const seenIds: string[] = [];
  let calls = 0;
  const reqId = crypto.randomUUID();
  const client = makeMockClient(async (_fn, args) => {
    calls += 1;
    seenIds.push(String(args.p_download_request_id));
    if (calls === 1) {
      return { error: { code: '40001', message: 'serialization failure' } };
    }
    return { error: null };
  });

  await recordRegeneratedDownloadAudit({
    adminClient: client,
    organizationId: crypto.randomUUID(),
    actorUserId: crypto.randomUUID(),
    exportJobId: crypto.randomUUID(),
    totalExportedRows: 25,
    downloadRequestId: reqId,
  });

  assert.equal(calls, 2);
  assert.deepEqual(seenIds, [reqId, reqId]);
});
