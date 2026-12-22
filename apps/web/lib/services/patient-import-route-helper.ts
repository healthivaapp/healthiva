import { NextResponse } from 'next/server';
import { ImportExportServiceError } from '@/lib/services/patient-import-service';

export function handleImportExportRouteError(err: unknown): NextResponse {
  if (err instanceof ImportExportServiceError) {
    return NextResponse.json(
      { error: err.message, code: err.code },
      { status: err.statusCode }
    );
  }
  return NextResponse.json(
    { error: 'An unexpected server error occurred.', code: 'INTERNAL_SERVER_ERROR' },
    { status: 500 }
  );
}
