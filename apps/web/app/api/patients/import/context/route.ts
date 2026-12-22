import { NextRequest, NextResponse } from 'next/server';
import { authorizeRequest } from '@/lib/server-auth';
import { getAuthorizedImportContext } from '@/lib/services/patient-import-service';
import { handleImportExportRouteError } from '@/lib/services/patient-import-route-helper';

export const dynamic = 'force-dynamic';

export async function GET(request: NextRequest) {
  try {
    const auth = await authorizeRequest(request, {
      requiredPermission: 'patient.import',
    });
    if (!auth.authorized) {
      return NextResponse.json({ error: auth.error, code: auth.code }, { status: auth.status });
    }

    const clinicId = new URL(request.url).searchParams.get('clinic_id');
    const context = await getAuthorizedImportContext(auth, clinicId);
    return NextResponse.json({ context });
  } catch (err) {
    return handleImportExportRouteError(err);
  }
}
