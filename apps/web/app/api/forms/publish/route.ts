import { NextRequest, NextResponse } from 'next/server';
import { authorizeRequest } from '@/lib/server-auth';
import { publishFormVersionSnapshot } from '@/lib/services/form-service';

export const dynamic = 'force-dynamic';

/**
 * POST /api/forms/publish
 * Publishes a form container definition, creating an immutable snapshot with base + branch schemas.
 */
export async function POST(request: NextRequest) {
  try {
    const authResult = await authorizeRequest(request, {
      requiredPermission: 'org.manage',
    });

    if (!authResult.authorized) {
      return NextResponse.json(
        { error: authResult.error },
        { status: authResult.status }
      );
    }

    const { organizationId, client, user, entitlements } = authResult;

    if (entitlements.isWriteLocked) {
      return NextResponse.json(
        { error: 'Your subscription is write-locked or expired. Please renew your plan to publish forms.' },
        { status: 403 }
      );
    }

    const body = await request.json();
    const { form_definition_id } = body;

    if (!form_definition_id) {
      return NextResponse.json(
        { error: 'Missing form_definition_id parameter.' },
        { status: 400 }
      );
    }

    const publishResult = await publishFormVersionSnapshot({
      client,
      organizationId,
      formDefinitionId: form_definition_id,
      publishedByUserId: user.id,
    });

    if (!publishResult.success) {
      return NextResponse.json(
        { error: publishResult.error },
        { status: 400 }
      );
    }

    return NextResponse.json({
      success: true,
      snapshotId: publishResult.snapshotId,
      versionNumber: publishResult.versionNumber,
      message: `Form Version ${publishResult.versionNumber} published successfully.`,
    });
  } catch (err: any) {
    return NextResponse.json(
      { error: err?.message || 'Internal server error during form publish.' },
      { status: 500 }
    );
  }
}
