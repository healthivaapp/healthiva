import { NextRequest, NextResponse } from 'next/server';
import { authorizeRequest } from '@/lib/server-auth';
import { getExportJobStatus } from '@/lib/services/patient-export-service';
import { handleImportExportRouteError } from '@/lib/services/patient-import-route-helper';

export const dynamic = 'force-dynamic';

export async function GET(
  request: NextRequest,
  context: { params: Promise<{ jobId: string }> }
) {
  try {
    const auth = await authorizeRequest(request, {
      requiredPermission: 'patient.export',
    });
    if (!auth.authorized) {
      return NextResponse.json({ error: auth.error, code: auth.code }, { status: auth.status });
    }

    const { jobId } = await context.params;
    const job = await getExportJobStatus(auth, jobId);
    return NextResponse.json({ job });
  } catch (err) {
    return handleImportExportRouteError(err);
  }
}
