import { NextResponse } from 'next/server';
import { sendPasswordResetEmail } from '@/lib/email';
import { authorizeRequest } from '@/lib/server-auth';

export async function POST(request: Request) {
  try {
    const authResult = await authorizeRequest(request, {
      requiredPermission: 'staff.manage',
    });
    if (!authResult.authorized) {
      return NextResponse.json({ error: authResult.error }, { status: authResult.status || 403 });
    }

    const { client, organizationId, organizationName, user } = authResult;

    const body = await request.json();
    const { email, name } = body;

    if (!email?.trim()) {
      return NextResponse.json({ error: 'Staff email address is required.' }, { status: 400 });
    }

    const cleanEmail = email.trim().toLowerCase();

    // Verify target email belongs to a staff member in the caller's organization
    const { data: matchedProfiles } = await client
      .from('profiles')
      .select('id, email, full_name')
      .ilike('email', cleanEmail);

    const profileIds = (matchedProfiles || []).map((p: any) => p.id);
    let targetMember: any = null;

    if (profileIds.length > 0) {
      const { data: orgMembers } = await client
        .from('memberships')
        .select('id, user_id, is_primary_owner, org_authority')
        .eq('organization_id', organizationId)
        .in('user_id', profileIds);

      targetMember = Array.isArray(orgMembers) && orgMembers.length > 0 ? orgMembers[0] : null;
    }

    if (!targetMember) {
      return NextResponse.json(
        {
          error:
            'Cross-tenant security violation: Target email does not belong to any staff member in your clinic organization.',
        },
        { status: 403 }
      );
    }

    const isTargetPrimaryOwner = Boolean(
      targetMember.is_primary_owner === true || targetMember.org_authority === 'primary_owner'
    );

    // Enforce 3-Tier Authority Hierarchy on Password Resets
    if (isTargetPrimaryOwner && !authResult.isPrimaryOwner) {
      return NextResponse.json(
        { error: 'Unauthorized: Only the Primary Owner can reset the Primary Owner password.' },
        { status: 403 }
      );
    }

    if (
      targetMember.org_authority === 'administrator' &&
      !authResult.isPrimaryOwner &&
      targetMember.user_id !== user.id
    ) {
      return NextResponse.json(
        { error: 'Unauthorized: Only the Primary Owner can reset another Co-Owner’s password.' },
        { status: 403 }
      );
    }

    const clinicName = organizationName || 'Your Clinic';
    const origin = request.headers.get('origin') || 'https://healthiva.in';
    const resetLink = `${origin}/reset-password?email=${encodeURIComponent(cleanEmail)}`;

    // Trigger Supabase Auth password recovery (if configured)
    try {
      await client.auth.resetPasswordForEmail(cleanEmail, {
        redirectTo: resetLink,
      });
    } catch (sbErr) {
      console.warn('[Supabase resetPasswordForEmail fallback]:', sbErr);
    }

    // Dispatch branded Healthiva HTML reset email via Resend
    const emailRes = await sendPasswordResetEmail({
      to: cleanEmail,
      recipientName: name?.trim() || 'Staff Member',
      clinicName,
      resetLink,
    });

    if (!emailRes.success) {
      return NextResponse.json({ error: emailRes.error || 'Failed to dispatch email.' }, { status: 500 });
    }

    return NextResponse.json({
      success: true,
      message: `Password reset instructions delivered to ${cleanEmail} via Resend!`,
    });
  } catch (err: unknown) {
    const errorMsg = err instanceof Error ? err.message : 'Failed to process password reset.';
    console.error('[API Staff Reset Password error]:', err);
    return NextResponse.json({ error: errorMsg }, { status: 500 });
  }
}

