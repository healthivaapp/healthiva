import { NextRequest, NextResponse } from 'next/server';
import { authorizeRequest } from '@/lib/server-auth';
import {
  createExportJob,
  listExportHistory,
  type ExportFiltersInput,
  type ExportJobStatus,
} from '@/lib/services/patient-export-service';
import { handleImportExportRouteError } from '@/lib/services/patient-import-route-helper';

export const dynamic = 'force-dynamic';

export async function GET(request: NextRequest) {
  try {
    const auth = await authorizeRequest(request, {
      requiredPermission: 'patient.export',
    });
    if (!auth.authorized) {
      return NextResponse.json({ error: auth.error, code: auth.code }, { status: auth.status });
    }

    const url = new URL(request.url);
    const page = Number(url.searchParams.get('page') || 1);
    const pageSize = Number(url.searchParams.get('page_size') || 20);
    const clinicId = url.searchParams.get('clinic_id');
    const status = (url.searchParams.get('status') || null) as ExportJobStatus | null;

    const history = await listExportHistory({ auth, page, pageSize, clinicId, status });
    return NextResponse.json(history);
  } catch (err) {
    return handleImportExportRouteError(err);
  }
}

export async function POST(request: NextRequest) {
  try {
    const auth = await authorizeRequest(request, {
      requiredPermission: 'patient.export',
    });
    if (!auth.authorized) {
      return NextResponse.json({ error: auth.error, code: auth.code }, { status: auth.status });
    }

    let filters: ExportFiltersInput = {};
    try {
      const body = (await request.json()) as { filters?: ExportFiltersInput };
      if (body?.filters && typeof body.filters === 'object') {
        filters = body.filters;
      }
    } catch {
      // Optional filters
    }

    const job = await createExportJob({ auth, filters });
    return NextResponse.json({ job }, { status: 201 });
  } catch (err) {
    return handleImportExportRouteError(err);
  }
}
