import { NextResponse } from 'next/server';
import { authorizeRequest } from '@/lib/server-auth';

function getFriendlyErrorMessage(error: any): string {
  if (!error) return '';
  const msg = typeof error === 'string' ? error : error.message || '';

  if (msg.includes('row-level security') || msg.includes('RLS')) {
    return 'Permission denied: You need owner privileges to perform this branch action.';
  }
  if (msg.includes('single JSON object') || msg.includes('PGRST116')) {
    return 'Branch updated successfully!';
  }
  if (msg.includes('duplicate key') || msg.includes('uq_clinic_org_code')) {
    return 'A branch with this Short Code (e.g. MAIN) already exists in your clinic.';
  }

  return 'Failed to save branch. Please check all required fields and try again.';
}

// GET: Fetch all branches for user's organization
export async function GET(request: Request) {
  try {
    const authResult = await authorizeRequest(request);
    if (!authResult.authorized) {
      return NextResponse.json(
        {
          error: authResult.error,
          isSuspended: Boolean(authResult.isSuspended),
        },
        { status: authResult.status || 403 }
      );
    }

    const {
      client,
      isOwner,
      userRole,
      userPermissions,
      organizationId,
      organizationName,
      membership,
    } = authResult;

    const { data: branches, error: fetchError } = await client
      .from('clinics')
      .select('*')
      .eq('organization_id', organizationId)
      .order('created_at', { ascending: true });

    if (fetchError) {
      return NextResponse.json({ error: getFriendlyErrorMessage(fetchError) }, { status: 400 });
    }

    let scopedBranches = branches || [];
    // If not owner, filter by membership_clinic_scopes if defined
    if (!isOwner && membership?.id) {
      const { data: scopes } = await client
        .from('membership_clinic_scopes')
        .select('clinic_id')
        .eq('membership_id', membership.id);

      if (scopes && scopes.length > 0) {
        const allowedIds = new Set(scopes.map((s: any) => s.clinic_id));
        scopedBranches = scopedBranches.filter((b: any) => allowedIds.has(b.id));
      }
    }

    return NextResponse.json({
      success: true,
      branches: scopedBranches,
      allBranches: branches || [],
      isOwner,
      isPrimaryOwner: authResult.isPrimaryOwner,
      isAdministrator: authResult.isAdministrator,
      orgAuthority: authResult.orgAuthority,
      userRole,
      userPermissions,
      canPrescribe: authResult.canPrescribe,
      entitledModules: authResult.entitledModules,
      configuredModules: authResult.configuredModules,
      effectiveModules: authResult.effectiveModules,
      entitlements: authResult.entitlements,
      subscriptionStatus: authResult.entitlements.subscriptionStatus,
      planCode: authResult.entitlements.planCode,
      planName: authResult.entitlements.planName,
      features: authResult.entitlements.effectiveFeatures,
      limits: authResult.entitlements.limits,
      organizationId,
      organizationName,
      defaultClinicId: membership?.default_clinic_id || null,
      logoUrl: authResult.logoUrl,
      profile: authResult.profile,
      specialty: authResult.specialty,
    });
  } catch (err: any) {
    console.error('[API Branches GET error]:', err);
    return NextResponse.json({ error: getFriendlyErrorMessage(err) }, { status: 500 });
  }
}

// POST: Add a new branch (Owner / Administrator / org.manage only)
export async function POST(request: Request) {
  try {
    const authResult = await authorizeRequest(request, {
      requiredPermission: 'org.manage',
    });
    if (!authResult.authorized) {
      return NextResponse.json({ error: authResult.error }, { status: authResult.status || 403 });
    }

    const { client, organizationId, membership } = authResult;

    const body = await request.json();
    const { name, code, address, phone, email, city, state, pincode, is_active } = body;

    if (!name?.trim() || !code?.trim()) {
      return NextResponse.json(
        { error: 'Branch name and branch code are required.' },
        { status: 400 }
      );
    }

    // Clean branch code (e.g. SUNRISE-ADJ)
    const cleanCode = code.trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '');

    // Insert into clinics
    const { data: newBranch, error: insertError } = await client
      .from('clinics')
      .insert({
        organization_id: organizationId,
        name: name.trim(),
        code: cleanCode,
        address: address?.trim() || null,
        phone: phone?.trim() || null,
        email: email?.trim() || null,
        city: city?.trim() || null,
        state: state?.trim() || null,
        pincode: pincode?.trim() || null,
        is_active: is_active !== undefined ? Boolean(is_active) : true,
      })
      .select()
      .maybeSingle();

    if (insertError) {
      return NextResponse.json({ error: getFriendlyErrorMessage(insertError) }, { status: 400 });
    }

    // Automatically assign owner to new branch scope if newBranch was returned
    if (newBranch?.id && membership?.id) {
      await client
        .from('membership_clinic_scopes')
        .insert({
          membership_id: membership.id,
          clinic_id: newBranch.id,
        });
    }

    return NextResponse.json({
      success: true,
      branch: newBranch,
      message: 'Branch created successfully.',
    });
  } catch (err: any) {
    console.error('[API Branches POST error]:', err);
    return NextResponse.json({ error: getFriendlyErrorMessage(err) }, { status: 500 });
  }
}

// PUT: Update branch details (Owner / Administrator / org.manage only)
export async function PUT(request: Request) {
  try {
    const authResult = await authorizeRequest(request, {
      requiredPermission: 'org.manage',
    });
    if (!authResult.authorized) {
      return NextResponse.json({ error: authResult.error }, { status: authResult.status || 403 });
    }

    const { client, organizationId } = authResult;

    const body = await request.json();
    const { id, name, code, address, phone, email, city, state, pincode, is_active } = body;

    if (!id) {
      return NextResponse.json({ error: 'Branch ID is required.' }, { status: 400 });
    }

    // Verify target branch exists and belongs to caller's organization
    const { data: existingBranch, error: existingErr } = await client
      .from('clinics')
      .select('id, code, is_active, organization_id')
      .eq('id', id)
      .eq('organization_id', organizationId)
      .maybeSingle();

    if (existingErr || !existingBranch) {
      return NextResponse.json(
        { error: 'Branch not found in your clinic organization.' },
        { status: 404 }
      );
    }

    const isMainBranch = String(existingBranch.code || '').trim().toUpperCase() === 'MAIN';
    const cleanCode = code ? code.trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '') : undefined;

    // 1. Server-side MAIN Branch Protection: MAIN branch code cannot be changed and MAIN cannot be deactivated
    if (isMainBranch) {
      if (cleanCode && cleanCode !== 'MAIN') {
        return NextResponse.json(
          { error: 'The primary MAIN branch code is locked and cannot be modified.' },
          { status: 400 }
        );
      }
      if (is_active === false) {
        return NextResponse.json(
          { error: 'The primary MAIN branch cannot be deactivated.' },
          { status: 400 }
        );
      }
    }

    // 2. Server-side Last-Active-Branch Protection: At least 1 active branch must remain
    if (is_active === false && existingBranch.is_active !== false) {
      const { data: otherActiveBranches } = await client
        .from('clinics')
        .select('id')
        .eq('organization_id', organizationId)
        .eq('is_active', true)
        .neq('id', id);

      if (!otherActiveBranches || otherActiveBranches.length === 0) {
        return NextResponse.json(
          {
            error:
              'Cannot deactivate the only active branch in your clinic. At least one branch must remain active.',
          },
          { status: 400 }
        );
      }
    }

    const updatePayload: any = {};
    if (name) updatePayload.name = name.trim();
    if (cleanCode) updatePayload.code = cleanCode;
    if (address !== undefined) updatePayload.address = address?.trim() || null;
    if (phone !== undefined) updatePayload.phone = phone?.trim() || null;
    if (email !== undefined) updatePayload.email = email?.trim() || null;
    if (city !== undefined) updatePayload.city = city?.trim() || null;
    if (state !== undefined) updatePayload.state = state?.trim() || null;
    if (pincode !== undefined) updatePayload.pincode = pincode?.trim() || null;
    if (is_active !== undefined) updatePayload.is_active = Boolean(is_active);

    const { data: updatedBranch, error: updateError } = await client
      .from('clinics')
      .update(updatePayload)
      .eq('id', id)
      .eq('organization_id', organizationId)
      .select()
      .maybeSingle();

    if (updateError) {
      return NextResponse.json({ error: getFriendlyErrorMessage(updateError) }, { status: 400 });
    }

    return NextResponse.json({
      success: true,
      branch: updatedBranch,
      message: 'Branch updated successfully.',
    });
  } catch (err: any) {
    console.error('[API Branches PUT error]:', err);
    return NextResponse.json({ error: getFriendlyErrorMessage(err) }, { status: 500 });
  }
}

