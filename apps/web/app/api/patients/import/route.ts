import { NextRequest, NextResponse } from 'next/server';
import { authorizeRequest } from '@/lib/server-auth';
import {
  createImportJob,
  listImportHistory,
} from '@/lib/services/patient-import-service';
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

    const url = new URL(request.url);
    const page = Number(url.searchParams.get('page') || 1);
    const pageSize = Number(url.searchParams.get('page_size') || 20);
    const clinicId = url.searchParams.get('clinic_id');

    const history = await listImportHistory({ auth, page, pageSize, clinicId });
    return NextResponse.json(history);
  } catch (err) {
    return handleImportExportRouteError(err);
  }
}

export async function POST(request: NextRequest) {
  try {
    const auth = await authorizeRequest(request, {
      requiredPermission: 'patient.import',
    });
    if (!auth.authorized) {
      return NextResponse.json({ error: auth.error, code: auth.code }, { status: auth.status });
    }

    const body = (await request.json()) as {
      clinicId?: string;
      fileName?: string;
      fileSizeBytes?: number;
      mimeType?: string;
    };

    const job = await createImportJob({
      auth,
      clinicId: String(body.clinicId || ''),
      fileName: String(body.fileName || 'patient_import.xlsx'),
      fileSizeBytes: Number(body.fileSizeBytes || 0),
      mimeType: String(
        body.mimeType || 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
      ),
    });

    return NextResponse.json({ job }, { status: 201 });
  } catch (err) {
    return handleImportExportRouteError(err);
  }
}
