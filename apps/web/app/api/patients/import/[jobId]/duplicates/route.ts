import { NextRequest, NextResponse } from 'next/server';
import { authorizeRequest } from '@/lib/server-auth';
import { saveDuplicateDecisions } from '@/lib/services/patient-import-service';
import type { DuplicateDecision } from '@/lib/validation/patient-import-validation';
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
    const body = (await request.json()) as {
      decisions?: Array<{ clientRowId: string; decision: DuplicateDecision }>;
    };

    const result = await saveDuplicateDecisions({
      auth,
      jobId,
      decisions: body.decisions || [],
    });

    return NextResponse.json(result);
  } catch (err) {
    return handleImportExportRouteError(err);
  }
}
