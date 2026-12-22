import { NextRequest, NextResponse } from 'next/server';
import { authorizeRequest } from '@/lib/server-auth';
import { processImportBatch } from '@/lib/services/patient-import-service';
import { handleImportExportRouteError } from '@/lib/services/patient-import-route-helper';

export const dynamic = 'force-dynamic';

export async function POST(
  request: NextRequest,
  context: { params: Promise<{ jobId: string }> }
) {
  try {
    const auth = await authorizeRequest(request, {
      requiredPermission: 'patient.import',
    });
    if (!auth.authorized) {
      return NextResponse.json({ error: auth.error, code: auth.code }, { status: auth.status });
    }

    const { jobId } = await context.params;
    let batchSize: number | undefined;
    try {
      const body = (await request.json()) as { batchSize?: number };
      if (body && body.batchSize !== undefined) {
        batchSize = Number(body.batchSize);
      }
    } catch {
      // Allow empty body (defaults to MAX_IMPORT_BATCH_SIZE = 50)
    }

    const result = await processImportBatch({ auth, jobId, batchSize });
    return NextResponse.json(result);
  } catch (err) {
    return handleImportExportRouteError(err);
  }
}
