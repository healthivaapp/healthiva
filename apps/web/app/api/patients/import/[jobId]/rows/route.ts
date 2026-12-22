import { NextRequest, NextResponse } from 'next/server';
import { authorizeRequest } from '@/lib/server-auth';
import {
  getPaginatedValidationResults,
  uploadAndValidateImportRows,
  uploadExcelWorkbookAndValidate,
} from '@/lib/services/patient-import-service';
import type {
  ImportRowStatus,
  ImportRowValidationInput,
  ValidationStatus,
} from '@/lib/validation/patient-import-validation';
import { handleImportExportRouteError } from '@/lib/services/patient-import-route-helper';

export const dynamic = 'force-dynamic';

export async function GET(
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
    const url = new URL(request.url);
    const page = Number(url.searchParams.get('page') || 1);
    const pageSize = Number(url.searchParams.get('page_size') || 25);
    const validationStatus = (url.searchParams.get('validation_status') || undefined) as
      | ValidationStatus
      | undefined;
    const status = (url.searchParams.get('status') || undefined) as
      | ImportRowStatus
      | undefined;

    const results = await getPaginatedValidationResults({
      auth,
      jobId,
      page,
      pageSize,
      validationStatus,
      status,
    });
    return NextResponse.json(results);
  } catch (err) {
    return handleImportExportRouteError(err);
  }
}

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
    const contentType = (request.headers.get('content-type') || '').toLowerCase();

    if (contentType.includes('multipart/form-data')) {
      const formData = await request.formData();
      const file = formData.get('file');
      if (!file || !(file instanceof File)) {
        return NextResponse.json(
          { error: 'An Excel (.xlsx) file field named "file" is required.', code: 'FILE_REQUIRED' },
          { status: 400 }
        );
      }

      const arrayBuffer = await file.arrayBuffer();
      const buffer = Buffer.from(arrayBuffer);
      const result = await uploadExcelWorkbookAndValidate({ auth, jobId, buffer });
      return NextResponse.json(result);
    }

    const body = (await request.json()) as { rows?: ImportRowValidationInput[] };
    const result = await uploadAndValidateImportRows({
      auth,
      jobId,
      rows: body.rows || [],
    });

    return NextResponse.json(result);
  } catch (err) {
    return handleImportExportRouteError(err);
  }
}
