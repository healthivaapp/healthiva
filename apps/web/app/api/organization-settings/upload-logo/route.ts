import { NextResponse } from 'next/server';
import { authorizeRequest } from '@/lib/server-auth';

export async function POST(request: Request) {
  try {
    const formData = await request.formData();
    const file = formData.get('file') as File | null;
    const requestedOrgId = (formData.get('organizationId') as string)?.trim() || null;

    const authResult = await authorizeRequest(request, {
      requiredPermission: 'org.manage',
      targetOrganizationId: requestedOrgId,
    });

    if (!authResult.authorized) {
      return NextResponse.json(
        { error: authResult.error },
        { status: authResult.status || 403 }
      );
    }

    if (!file) {
      return NextResponse.json({ error: 'No logo image file provided.' }, { status: 400 });
    }

    const { client, organizationId } = authResult;

    // Convert file to Buffer for Supabase Storage upload
    const arrayBuffer = await file.arrayBuffer();
    const buffer = Buffer.from(arrayBuffer);

    const bucketName = 'clinic-assets';
    const filePath = `org/${organizationId}/logo.webp`;

    // Upload / Overwrite logo
    const { error: uploadError } = await client.storage
      .from(bucketName)
      .upload(filePath, buffer, {
        contentType: 'image/webp',
        upsert: true,
        cacheControl: '3600',
      });

    if (uploadError) {
      console.error('[Supabase Storage Upload Error]:', uploadError);
      return NextResponse.json({ error: `Upload failed: ${uploadError.message}` }, { status: 500 });
    }

    // Get public URL (with cache-busting timestamp query for fresh display)
    const { data: { publicUrl } } = client.storage.from(bucketName).getPublicUrl(filePath);
    const stampedUrl = `${publicUrl}?v=${Date.now()}`;

    // Update brand_json in organization_settings
    const { data: existingSettings } = await client
      .from('organization_settings')
      .select('brand_json')
      .eq('organization_id', organizationId)
      .maybeSingle();

    const updatedBrand = {
      ...(existingSettings?.brand_json || {}),
      logo_url: publicUrl,
    };

    await client
      .from('organization_settings')
      .update({ brand_json: updatedBrand, updated_at: new Date().toISOString() })
      .eq('organization_id', organizationId);

    return NextResponse.json({
      success: true,
      logoUrl: stampedUrl,
      rawUrl: publicUrl,
      message: 'Clinic logo uploaded and compressed successfully.',
    });
  } catch (err: any) {
    console.error('[API Logo Upload Error]:', err);
    return NextResponse.json(
      { error: err?.message || 'Failed to upload clinic logo.' },
      { status: 500 }
    );
  }
}
