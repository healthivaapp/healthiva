import { NextRequest, NextResponse } from 'next/server';
import { authorizeRequest } from '@/lib/server-auth';
import { cancelImportJob } from '@/lib/services/patient-import-service';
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
    let reasonCode: string | undefined;
    try {
      const body = (await request.json()) as { reasonCode?: string };
      reasonCode = body?.reasonCode;
    } catch {
      // Optional body
    }

    const job = await cancelImportJob({ auth, jobId, reasonCode });
    return NextResponse.json({ job });
  } catch (err) {
    return handleImportExportRouteError(err);
  }
}
