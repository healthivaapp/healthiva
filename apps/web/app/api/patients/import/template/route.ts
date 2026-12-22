import { NextRequest, NextResponse } from 'next/server';
import { authorizeRequest } from '@/lib/server-auth';
import { getAuthorizedImportContext } from '@/lib/services/patient-import-service';
import { generatePatientImportTemplateWorkbook } from '@/lib/excel/patient-import-excel';
import { handleImportExportRouteError } from '@/lib/services/patient-import-route-helper';
import { resolveActiveFormSchema } from '@/lib/services/form-service';
import { getServiceRoleClient } from '@/lib/server-auth';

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
    const ctx = await getAuthorizedImportContext(auth, clinicId);

    const targetClinic =
      (clinicId && ctx.clinics.find((c) => c.id === clinicId)) || ctx.clinics[0];

    if (!targetClinic) {
      return NextResponse.json(
        { error: 'No active authorized clinic branch found for template generation.', code: 'NO_AUTHORIZED_CLINIC' },
        { status: 403 }
      );
    }

    const adminClient = getServiceRoleClient();
    const formRes = await resolveActiveFormSchema({
      client: adminClient,
      organizationId: auth.organizationId,
      entityType: 'patient',
      clinicId: targetClinic.id,
    });

    const buffer = await generatePatientImportTemplateWorkbook({
      clinicId: targetClinic.id,
      clinicName: targetClinic.name,
      formDefinitionId: formRes.formDefinitionId,
      formVersionId: formRes.formVersionId,
      versionNumber: formRes.versionNumber,
      dynamicFields: formRes.schema,
    });

    const safeCode = targetClinic.code.replace(/[^a-zA-Z0-9_-]/g, '_');
    const fileName = `healthiva_patient_import_template_${safeCode}.xlsx`;

    return new NextResponse(new Uint8Array(buffer), {
      status: 200,
      headers: {
        'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        'Content-Disposition': `attachment; filename="${fileName}"`,
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  } catch (err) {
    return handleImportExportRouteError(err);
  }
}
