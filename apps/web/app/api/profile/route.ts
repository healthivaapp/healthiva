import { NextResponse } from 'next/server';
import { authorizeRequest, AuthorizeSuccess } from '@/lib/server-auth';
import { getInitials, formatRoleDisplay } from '@/lib/avatar';

export const dynamic = 'force-dynamic';
export const revalidate = 0;

function formatSpecialtyLabel(raw?: string | null): string {
  if (!raw) return 'General Physician';
  const s = raw.toLowerCase().trim();
  if (s.includes('pediatric')) return 'Pediatrician';
  if (s.includes('dental')) return 'Dentist';
  if (s.includes('eye') || s.includes('ophthalm')) return 'Ophthalmologist';
  if (s.includes('ent')) return 'ENT Specialist';
  if (s.includes('ortho')) return 'Orthopedic Specialist';
  if (s.includes('derma')) return 'Dermatologist';
  if (s.includes('gynec') || s.includes('obgyn')) return 'Gynecologist';
  if (s.includes('cardio')) return 'Cardiologist';
  if (s.includes('ayurved')) return 'Ayurvedic Physician';
  if (s.includes('homeo')) return 'Homeopathic Physician';
  if (s.includes('physio')) return 'Physiotherapist';
  if (s.includes('general') || s.includes('opd') || s.includes('family')) return 'General Physician';
  return raw.charAt(0).toUpperCase() + raw.slice(1);
}

function formatMemberSince(rawDate?: string | null): string {
  if (!rawDate) return '—';
  const parsed = new Date(rawDate);
  if (Number.isNaN(parsed.getTime())) return '—';
  return new Intl.DateTimeFormat('en-GB', {
    day: '2-digit',
    month: 'long',
    year: 'numeric',
  }).format(parsed);
}

const ALLOWED_PATCH_KEYS = new Set(['fullName', 'full_name', 'mobile']);

async function buildProfileResponse(authResult: AuthorizeSuccess) {
  const {
    client,
    user,
    profile,
    membership,
    organizationId,
    organizationName,
    specialty: orgSpecialty,
    isOwner,
    isPrimaryOwner,
    isAdministrator,
    orgAuthority,
    userRole,
    roleObj,
  } = authResult;

  // Fetch最新の profile row directly for the authenticated user
  const { data: freshProfile } = await client
    .from('profiles')
    .select('id, full_name, email, mobile, doctor_reg_no, created_at')
    .eq('id', user.id)
    .maybeSingle();

  const effectiveProfile = freshProfile || profile;

  // Fetch organization clinics to resolve Current Branch & Branch Access summary
  const { data: allBranches } = await client
    .from('clinics')
    .select('id, name, code, is_active')
    .eq('organization_id', organizationId)
    .order('created_at', { ascending: true });

  const activeOrgBranches = (allBranches || []).filter((b: any) => b.is_active !== false);
  let authorizedBranches = activeOrgBranches;

  if (!isOwner && membership?.id) {
    const { data: scopeRows } = await client
      .from('membership_clinic_scopes')
      .select('clinic_id')
      .eq('membership_id', membership.id);

    if (scopeRows && scopeRows.length > 0) {
      const allowedIds = new Set(scopeRows.map((s: any) => s.clinic_id));
      authorizedBranches = activeOrgBranches.filter((b: any) => allowedIds.has(b.id));
    } else {
      authorizedBranches = [];
    }
  }

  // Resolve Current Branch Name (READ-ONLY)
  const defaultBranchObj = membership?.default_clinic_id
    ? authorizedBranches.find((b: any) => b.id === membership.default_clinic_id) ||
      (allBranches || []).find((b: any) => b.id === membership.default_clinic_id)
    : null;

  const fallbackMainBranch =
    authorizedBranches.find((b: any) => String(b.code || '').toUpperCase() === 'MAIN') ||
    authorizedBranches[0] ||
    activeOrgBranches[0] ||
    null;

  const currentBranchName = defaultBranchObj?.name || fallbackMainBranch?.name || 'Main Branch';

  // Resolve Branch Access Summary (without exposing internal clinic UUIDs)
  let branchAccess = 'All authorized branches';
  if (!isOwner) {
    if (authorizedBranches.length === 1) {
      branchAccess = authorizedBranches[0].name;
    } else if (authorizedBranches.length > 1) {
      branchAccess = `${authorizedBranches.length} authorized branches`;
    } else {
      branchAccess = 'No branches assigned';
    }
  }

  // Resolve Role Display Label using canonical server-resolved role & authority
  const roleLabel = formatRoleDisplay({
    isPrimaryOwner,
    isAdministrator,
    orgAuthority,
    userRole,
    roleName: roleObj?.name || null,
  });

  // Resolve Member Since date (prefer memberships.joined_at -> memberships.created_at -> user.created_at)
  const rawMemberDate =
    membership?.joined_at ||
    membership?.created_at ||
    (freshProfile as any)?.created_at ||
    user.created_at ||
    null;
  const memberSince = formatMemberSince(rawMemberDate);

  // Resolve Canonical Name, Email, Mobile & Verification Status
  const fullName =
    effectiveProfile?.full_name?.trim() ||
    user.user_metadata?.full_name?.trim() ||
    user.user_metadata?.name?.trim() ||
    user.email?.split('@')[0] ||
    'Clinic Member';

  // Source of truth for authentication identity is auth.users.email
  const email = user.email || effectiveProfile?.email || '';
  const emailVerified = Boolean(user.email_confirmed_at);
  const mobile = effectiveProfile?.mobile || user.user_metadata?.mobile || '';
  const avatarInitials = getInitials(fullName, email);

  // Role-Aware Professional Information: ONLY for Doctor users
  const isDoctorProfile =
    !isPrimaryOwner &&
    !isAdministrator &&
    (String(userRole || '').toLowerCase() === 'doctor' ||
      String(roleObj?.name || '').toLowerCase() === 'doctor');

  let professional: { specialty: string; doctorRegNo: string | null } | null = null;

  if (isDoctorProfile) {
    let rawSpecialty: string | null = null;

    // 1. Check personal invitation specialty if doctor was invited into this organization
    if (email) {
      try {
        const { data: invRow } = await client
          .from('staff_invitations')
          .select('specialty')
          .eq('organization_id', organizationId)
          .ilike('email', email.trim())
          .order('created_at', { ascending: false })
          .limit(1)
          .maybeSingle();

        if (invRow?.specialty?.trim()) {
          rawSpecialty = invRow.specialty.trim();
        }
      } catch {
        // Ignore invitation lookup fallback error
      }
    }

    // 2. Fallback to user_metadata.specialty or organization specialty_template
    if (!rawSpecialty) {
      rawSpecialty =
        (typeof user.user_metadata?.specialty === 'string' && user.user_metadata.specialty.trim()) ||
        orgSpecialty ||
        'general_opd';
    }

    professional = {
      specialty: formatSpecialtyLabel(rawSpecialty),
      doctorRegNo: effectiveProfile?.doctor_reg_no?.trim() || null,
    };
  }

  return {
    profile: {
      fullName,
      email,
      mobile,
      emailVerified,
      accountStatus: membership?.status === 'active' ? 'Active' : 'Restricted',
      role: roleLabel,
      organizationName,
      currentBranchName,
      branchAccess,
      memberSince,
      avatarInitials,
    },
    professional,
  };
}

// GET /api/profile — Fetch authenticated user's own profile
export async function GET(request: Request) {
  try {
    const url = new URL(request.url);
    const requestedOrgId = url.searchParams.get('organizationId') || url.searchParams.get('organization_id');
    const requestedUserId = url.searchParams.get('userId') || url.searchParams.get('user_id') || url.searchParams.get('profileId');

    const authResult = await authorizeRequest(
      request,
      requestedOrgId ? { targetOrganizationId: requestedOrgId } : {}
    );

    if (!authResult.authorized) {
      return NextResponse.json(
        { error: authResult.error },
        { status: authResult.status || 403 }
      );
    }

    // Reject any attempt to read another user's profile
    if (requestedUserId && requestedUserId.trim() !== authResult.user.id) {
      return NextResponse.json(
        { error: 'Access denied: You can only view your own profile.' },
        { status: 403 }
      );
    }

    const payload = await buildProfileResponse(authResult);

    return NextResponse.json({
      success: true,
      ...payload,
    });
  } catch (err) {
    console.error('[API Profile GET error]:', err);
    return NextResponse.json(
      { error: 'Unable to load your profile. Please try again.' },
      { status: 500 }
    );
  }
}

// PATCH /api/profile — Strictly update authenticated user's own allowed profile fields (fullName, mobile)
export async function PATCH(request: Request) {
  try {
    const url = new URL(request.url);
    const requestedOrgId = url.searchParams.get('organizationId') || url.searchParams.get('organization_id');
    const requestedUserId = url.searchParams.get('userId') || url.searchParams.get('user_id') || url.searchParams.get('profileId');

    const authResult = await authorizeRequest(
      request,
      requestedOrgId ? { targetOrganizationId: requestedOrgId } : {}
    );

    if (!authResult.authorized) {
      return NextResponse.json(
        { error: authResult.error },
        { status: authResult.status || 403 }
      );
    }

    if (requestedUserId && requestedUserId.trim() !== authResult.user.id) {
      return NextResponse.json(
        { error: 'Access denied: You cannot modify another user’s profile.' },
        { status: 403 }
      );
    }

    let body: Record<string, unknown>;
    try {
      body = await request.json();
    } catch {
      return NextResponse.json(
        { error: 'Invalid request payload.' },
        { status: 400 }
      );
    }

    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return NextResponse.json(
        { error: 'Invalid request payload.' },
        { status: 400 }
      );
    }

    // Enforce strict allowlist: reject any attempt to pass restricted/protected fields
    const bodyKeys = Object.keys(body);
    const forbiddenKeys = bodyKeys.filter((k) => !ALLOWED_PATCH_KEYS.has(k));

    if (forbiddenKeys.length > 0) {
      return NextResponse.json(
        {
          error: 'Access denied: Only personal Full Name and Mobile Number can be updated from your profile.',
        },
        { status: 403 }
      );
    }

    const rawFullName =
      body.fullName !== undefined
        ? body.fullName
        : body.full_name !== undefined
        ? body.full_name
        : undefined;
    const rawMobile = body.mobile;

    if (rawFullName === undefined && rawMobile === undefined) {
      return NextResponse.json(
        { error: 'No editable profile changes provided.' },
        { status: 400 }
      );
    }

    const updates: Record<string, string | null> = {};

    if (rawFullName !== undefined) {
      if (typeof rawFullName !== 'string') {
        return NextResponse.json(
          { error: 'Full Name must be a valid text value.' },
          { status: 400 }
        );
      }
      const cleanName = rawFullName.trim().replace(/\s+/g, ' ');
      if (cleanName.length < 2 || cleanName.length > 100) {
        return NextResponse.json(
          { error: 'Full Name must be between 2 and 100 characters.' },
          { status: 400 }
        );
      }
      updates.full_name = cleanName;
    }

    if (rawMobile !== undefined) {
      if (rawMobile !== null && typeof rawMobile !== 'string') {
        return NextResponse.json(
          { error: 'Mobile Number must be a valid string.' },
          { status: 400 }
        );
      }
      const trimmedMobile = (rawMobile || '').trim();
      if (!trimmedMobile) {
        updates.mobile = null;
      } else {
        let digits = trimmedMobile.replace(/\D/g, '');
        if (digits.length === 12 && digits.startsWith('91')) {
          digits = digits.slice(2);
        } else if (digits.length === 11 && digits.startsWith('0')) {
          digits = digits.slice(1);
        }
        if (!/^\d{10}$/.test(digits)) {
          return NextResponse.json(
            { error: 'Please enter a valid 10-digit mobile number.' },
            { status: 400 }
          );
        }
        updates.mobile = digits;
      }
    }

    const { client, user, organizationId } = authResult;

    // Update strictly the authenticated user's own row in public.profiles
    const { error: updateError } = await client
      .from('profiles')
      .update(updates)
      .eq('id', user.id);

    if (updateError) {
      console.error('[API Profile PATCH updateError]:', updateError);
      return NextResponse.json(
        { error: 'Unable to update your profile. Please try again.' },
        { status: 500 }
      );
    }

    // Keep matching staff_invitations record in sync if one exists for this user in the same org
    if (user.email) {
      try {
        const invSync: Record<string, unknown> = {
          updated_at: new Date().toISOString(),
        };
        if (updates.full_name !== undefined) invSync.full_name = updates.full_name;
        if (updates.mobile !== undefined) invSync.mobile = updates.mobile;

        await client
          .from('staff_invitations')
          .update(invSync)
          .eq('organization_id', organizationId)
          .ilike('email', user.email.trim());
      } catch {
        // Non-blocking invitation sync
      }
    }

    const payload = await buildProfileResponse(authResult);

    return NextResponse.json({
      success: true,
      message: 'Profile updated successfully.',
      ...payload,
    });
  } catch (err) {
    console.error('[API Profile PATCH error]:', err);
    return NextResponse.json(
      { error: 'Unable to update your profile. Please try again.' },
      { status: 500 }
    );
  }
}
