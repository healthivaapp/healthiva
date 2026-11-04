import { NextResponse } from 'next/server';
import { sendStaffInvitationEmail } from '@/lib/email';
import { authorizeRequest } from '@/lib/server-auth';

export async function POST(request: Request) {
  try {
    const authResult = await authorizeRequest(request, {
      requiredPermission: 'staff.manage',
    });
    if (!authResult.authorized) {
      return NextResponse.json({ error: authResult.error }, { status: authResult.status || 403 });
    }

    const { client, organizationId, organizationName, profile } = authResult;
    const clinicName = organizationName || 'Helix care';

    const body = await request.json();
    const { email, name, role, inviteLink, branches } = body;

    if (!email || !inviteLink) {
      return NextResponse.json(
        { error: 'Email address and invitation link are required.' },
        { status: 400 }
      );
    }

    const cleanEmail = String(email).trim().toLowerCase();

    // Verify recipient email belongs to a pending invitation or member in caller's organization
    const { data: matchedInv } = await client
      .from('staff_invitations')
      .select('id, email, org_authority, auth_code')
      .eq('organization_id', organizationId)
      .ilike('email', cleanEmail)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();

    if (!matchedInv) {
      const { data: matchedProfiles } = await client
        .from('profiles')
        .select('id, email')
        .ilike('email', cleanEmail);

      const profileIds = (matchedProfiles || []).map((p: any) => p.id);
      let matchedMember: any = null;

      if (profileIds.length > 0) {
        const { data: mRows } = await client
          .from('memberships')
          .select('id, is_primary_owner, org_authority')
          .eq('organization_id', organizationId)
          .in('user_id', profileIds)
          .limit(1)
          .maybeSingle();
        matchedMember = mRows;
      }

      if (!matchedMember) {
        return NextResponse.json(
          {
            error:
              'Cross-tenant security violation: Recipient email is not associated with any invitation or staff member in your clinic organization.',
          },
          { status: 403 }
        );
      }
    } else if (matchedInv.org_authority === 'administrator' && !authResult.isPrimaryOwner) {
      return NextResponse.json(
        {
          error:
            'Unauthorized: Only the Primary Owner can dispatch or resend Co-Owner invitation emails.',
        },
        { status: 403 }
      );
    }

    const inviterName = profile?.full_name || 'Clinic Administrator';

    // Resolve human-readable branch names scoped to caller's organization
    let branchNames: string[] = [];
    if (Array.isArray(branches) && branches.length > 0) {
      const firstItem = String(branches[0]);
      const isUuid = /^[0-9a-fA-F-]{36}$/.test(firstItem);
      if (isUuid) {
        const { data: cRows } = await client
          .from('clinics')
          .select('name')
          .eq('organization_id', organizationId)
          .in('id', branches);
        if (cRows && cRows.length > 0) {
          branchNames = cRows.map((c: any) => c.name);
        }
      } else {
        branchNames = branches.map((b: any) => (typeof b === 'string' ? b : b?.name || 'Branch'));
      }
    }

    // Dispatch email via Resend
    const result = await sendStaffInvitationEmail({
      to: cleanEmail,
      recipientName: name || 'Staff Member',
      clinicName,
      roleName: role || 'Staff',
      inviteLink,
      inviterName,
      branches: branchNames,
      authCode: matchedInv?.auth_code || undefined,
    });

    if (!result.success) {
      return NextResponse.json(
        { error: result.error || 'Failed to dispatch email via Resend.' },
        { status: 500 }
      );
    }

    return NextResponse.json({
      success: true,
      message: `Invitation email sent successfully to ${cleanEmail}!`,
      deliveryId: result.id,
    });
  } catch (err: any) {
    console.error('[API Send Email Error]:', err);
    return NextResponse.json(
      { error: err?.message || 'Failed to dispatch invitation email.' },
      { status: 500 }
    );
  }
}

