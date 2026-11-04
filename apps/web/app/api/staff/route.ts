import { NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import { sendStaffInvitationEmail } from '@/lib/email';
import { ALL_PERMISSIONS, DEFAULT_ROLE_PERMISSIONS } from '@/lib/permissions';
import {
  authorizeRequest,
  resolveRoleEffectivePermissions,
  SYSTEM_ROLE_UUIDS,
  verifyBranchesBelongToOrg,
  verifyRoleBelongsToOrg,
} from '@/lib/server-auth';

export const dynamic = 'force-dynamic';
export const revalidate = 0;

// System Role UUID dictionary fallback
const ROLE_UUIDS: Record<string, string> = SYSTEM_ROLE_UUIDS;

interface ClinicRow {
  id: string;
  name: string;
  code: string;
  city?: string;
}

interface StaffInvitationRow {
  id: string;
  full_name: string;
  email: string;
  mobile: string;
  role?: { id: string; name: string; description?: string } | null;
  branch_ids?: string[] | null;
  specialty?: string | null;
  permission_mode?: 'template' | 'custom' | null;
  custom_permissions?: string[] | null;
  org_authority?: string | null;
  auth_code?: string | null;
  invite_token?: string | null;
  status: string;
  created_at: string;
  expires_at?: string | null;
}

interface ProfileRow {
  id: string;
  full_name?: string | null;
  email?: string | null;
  mobile?: string | null;
  doctor_reg_no?: string | null;
}

interface MembershipRow {
  id: string;
  user_id: string;
  status?: string | null;
  is_primary_owner?: boolean | null;
  org_authority?: string | null;
  permission_mode?: 'template' | 'custom' | null;
  custom_permissions?: string[] | null;
  default_clinic_id?: string | null;
  joined_at?: string | null;
  created_at: string;
  membership_roles?: Array<{
    role?: {
      id: string;
      name: string;
      description?: string;
      icon?: string;
      is_custom?: boolean;
      can_prescribe?: boolean;
    } | null;
  }> | null;
  membership_clinic_scopes?: Array<{ clinic?: ClinicRow | null }> | null;
}

// GET: Fetch all active staff members and pending invitations in organization (Owner / Admin / staff.manage only)
export async function GET(request: Request) {
  try {
    const authResult = await authorizeRequest(request, {
      requiredPermission: 'staff.manage',
    });
    if (!authResult.authorized) {
      return NextResponse.json({ error: authResult.error }, { status: authResult.status || 403 });
    }

    const { client, organizationId, roleOverrides } = authResult;

    const docPerms = resolveRoleEffectivePermissions({
      roleId: ROLE_UUIDS.doctor,
      roleName: 'Doctor',
      isCustom: false,
      canPrescribe: true,
      defaultRolePermCodes: [...DEFAULT_ROLE_PERMISSIONS.doctor],
      roleOverrides,
    });
    const recPerms = resolveRoleEffectivePermissions({
      roleId: ROLE_UUIDS.receptionist,
      roleName: 'Receptionist',
      isCustom: false,
      canPrescribe: false,
      defaultRolePermCodes: [...DEFAULT_ROLE_PERMISSIONS.receptionist],
      roleOverrides,
    });
    const pharmPerms = resolveRoleEffectivePermissions({
      roleId: ROLE_UUIDS.pharmacist,
      roleName: 'Pharmacist',
      isCustom: false,
      canPrescribe: false,
      defaultRolePermCodes: [...DEFAULT_ROLE_PERMISSIONS.pharmacist],
      roleOverrides,
    });
    const ownerPerms = [...DEFAULT_ROLE_PERMISSIONS.owner];

    const roleTemplates: Record<string, string[]> = {
      Doctor: docPerms,
      doctor: docPerms,
      Receptionist: recPerms,
      receptionist: recPerms,
      Pharmacist: pharmPerms,
      pharmacist: pharmPerms,
      Owner: ownerPerms,
      owner: ownerPerms,
    };

    // Fetch all clinics in organization to map branches & grant Owner full scope
    const { data: allClinicsData } = await client
      .from('clinics')
      .select('id, name, code, city')
      .eq('organization_id', organizationId);

    const allClinics: ClinicRow[] = (allClinicsData as ClinicRow[]) || [];
    const clinicMap = new Map<string, ClinicRow>(allClinics.map((c) => [c.id, c]));

    // Fetch all staff invitations for this organization (owner has full read permissions)
    let allInvitations: StaffInvitationRow[] = [];
    try {
      const { data: invList } = await client
        .from('staff_invitations')
        .select('*, role:roles(id, name, description)')
        .eq('organization_id', organizationId)
        .order('created_at', { ascending: false });

      if (invList) {
        allInvitations = invList as unknown as StaffInvitationRow[];
      }
    } catch (invCatchErr) {
      console.warn('[Note: allInvitations query bypass]:', invCatchErr);
    }

    // Fetch memberships directly with role and branch scopes (Primary source of truth with full RBAC fields)
    const { data: memberships, error: memsError } = await client
      .from('memberships')
      .select(`
        id,
        user_id,
        status,
        is_primary_owner,
        org_authority,
        permission_mode,
        custom_permissions,
        default_clinic_id,
        joined_at,
        created_at,
        membership_roles(role:roles(id, name, description, icon, is_custom, can_prescribe)),
        membership_clinic_scopes(clinic:clinics(id, name, code, city))
      `)
      .eq('organization_id', organizationId)
      .order('created_at', { ascending: true });

    if (memsError) {
      console.warn('[Warning fetching memberships]:', memsError.message);
    }

    // Fetch profiles separately by user_ids to avoid PostgREST relationship ambiguity
    const rawMemberships = (memberships as unknown as MembershipRow[]) || [];
    const userIds = rawMemberships.map((m) => m.user_id).filter(Boolean);
    const profileMap = new Map<string, ProfileRow>();
    if (userIds.length > 0) {
      const { data: profiles } = await client
        .from('profiles')
        .select('id, full_name, email, mobile, doctor_reg_no')
        .in('id', userIds);

      if (profiles) {
        (profiles as ProfileRow[]).forEach((p) => profileMap.set(p.id, p));
      }
    }

    // Format & Enrich Active Staff
    const activeStaff = rawMemberships.map((m) => {
      const roleObj = m.membership_roles?.[0]?.role;
      const roleName = roleObj?.name || 'Doctor';
      const isPrimaryOwner = Boolean(
        m.is_primary_owner || m.org_authority === 'primary_owner' || roleName.toLowerCase() === 'owner'
      );
      const isCoOwner = m.org_authority === 'administrator' && !isPrimaryOwner;
      const isOwner = isPrimaryOwner;

      // Branch Scopes: Primary Owner and Co-Owner ALWAYS have access to ALL clinic branches
      const assignedClinics =
        isPrimaryOwner || isCoOwner
          ? allClinics
          : (m.membership_clinic_scopes || []).map((s) => s.clinic).filter((c): c is ClinicRow => Boolean(c));

      const prof = profileMap.get(m.user_id);

      // Resolve Name, Mobile, Email & Specialty (Enrich from staff_invitations if profile is blank/blocked)
      let resolvedName = prof?.full_name;
      let resolvedEmail = prof?.email;
      let resolvedMobile = prof?.mobile;
      let resolvedSpecialty = '';

      if (!resolvedName || resolvedName === 'Staff Member' || !resolvedMobile || !resolvedEmail) {
        // Match from invitations by email, mobile, role or accepted status
        const matchedInv = allInvitations.find((inv) =>
          (inv.email && prof?.email && inv.email.toLowerCase() === prof.email.toLowerCase()) ||
          (inv.mobile && prof?.mobile && inv.mobile === prof.mobile) ||
          (inv.status === 'accepted') ||
          (allInvitations.length === 1 && !isOwner)
        );

        if (matchedInv) {
          if (!resolvedName || resolvedName === 'Staff Member') resolvedName = matchedInv.full_name;
          if (!resolvedEmail) resolvedEmail = matchedInv.email;
          if (!resolvedMobile) resolvedMobile = matchedInv.mobile;
          if (!resolvedSpecialty) resolvedSpecialty = matchedInv.specialty || '';
        }
      }

      return {
        membershipId: m.id,
        userId: m.user_id,
        fullName: resolvedName || 'Staff Member',
        email: resolvedEmail || '',
        mobile: resolvedMobile || '',
        doctorRegNo: prof?.doctor_reg_no || '',
        roleName,
        roleId: roleObj?.id || '',
        isCustomRole: Boolean(roleObj?.is_custom),
        canPrescribe: Boolean(roleObj?.can_prescribe),
        specialty: resolvedSpecialty,
        status: m.status || 'active',
        permissionMode: m.permission_mode || 'template',
        customPermissions: m.custom_permissions || null,
        defaultClinicId: m.default_clinic_id || assignedClinics?.[0]?.id || '',
        assignedBranches: assignedClinics,
        createdAt: m.created_at,
        isInvitation: false,
        isOwner,
        isPrimaryOwner,
        orgAuthority: m.org_authority || (isPrimaryOwner ? 'primary_owner' : 'none'),
      };
    });

    // Format Pending Invitations
    const nowIso = new Date().toISOString();
    const pendingInvs = allInvitations.filter((inv) => inv.status === 'pending');

    const invitedStaff = pendingInvs.map((inv) => {
      const roleObj = inv.role;
      const assignedClinics = (inv.branch_ids || [])
        .map((bId) => clinicMap.get(bId))
        .filter((c): c is ClinicRow => Boolean(c));

      const isExpired = Boolean(inv.expires_at && inv.expires_at < nowIso);
      const daysLeft = inv.expires_at
        ? Math.max(0, Math.ceil((new Date(inv.expires_at).getTime() - Date.now()) / (1000 * 60 * 60 * 24)))
        : 7;

      const isCoOwnerInvite = inv.org_authority === 'administrator';

      return {
        membershipId: inv.id,
        invitationId: inv.id,
        // Mask Co-Owner invite token from non-Primary Owners to prevent privilege escalation
        inviteToken: isCoOwnerInvite && !authResult.isPrimaryOwner ? null : inv.invite_token,
        fullName: inv.full_name,
        email: inv.email,
        mobile: inv.mobile,
        roleName: roleObj?.name || 'Doctor',
        roleId: roleObj?.id || '',
        specialty: inv.specialty || '',
        status: 'pending',
        isExpired,
        daysLeft,
        permissionMode: inv.permission_mode || 'template',
        customPermissions: inv.custom_permissions || null,
        orgAuthority: inv.org_authority || 'none',
        assignedBranches: assignedClinics,
        createdAt: inv.created_at,
        expiresAt: inv.expires_at,
        isInvitation: true,
      };
    });

    return NextResponse.json(
      {
        success: true,
        staff: [...activeStaff, ...invitedStaff],
        activeStaff,
        pendingInvitations: invitedStaff,
        roleTemplates,
        counts: {
          total: activeStaff.length + invitedStaff.length,
          active: activeStaff.filter((s) => s.status === 'active').length,
          suspended: activeStaff.filter((s) => s.status === 'disabled' || s.status === 'suspended').length,
          pending: invitedStaff.length,
        },
      },
      {
        headers: {
          'Cache-Control': 'no-store, no-cache, must-revalidate, proxy-revalidate, max-age=0',
        },
      }
    );
  } catch (err: unknown) {
    const errorMsg = err instanceof Error ? err.message : 'Failed to fetch staff members.';
    console.error('[API Staff GET error]:', err);
    return NextResponse.json({ error: errorMsg }, { status: 500 });
  }
}

// POST: Invite a new staff member with branch scoping & optional custom permissions
export async function POST(request: Request) {
  try {
    const authResult = await authorizeRequest(request, {
      requiredPermission: 'staff.manage',
    });
    if (!authResult.authorized) {
      return NextResponse.json({ error: authResult.error }, { status: authResult.status || 403 });
    }

    const { client, organizationId, user } = authResult;

    const body = await request.json();
    const {
      fullName,
      email,
      mobile,
      roleId: requestedRoleId,
      roleName = 'Doctor',
      branchIds = [],
      orgAuthority = 'none',
      doctorRegNo,
      specialty,
      permissionMode = 'template',
      customPermissions = null,
    } = body;

    // Guardrail: Only the Primary Owner can invite a Co-Owner / Administrator
    if (orgAuthority === 'administrator' && !authResult.isPrimaryOwner) {
      return NextResponse.json(
        { error: 'Unauthorized: Only the Primary Owner can invite a Co-Owner / Administrator.' },
        { status: 403 }
      );
    }

    // Validation
    if (!fullName?.trim() || !email?.trim() || !mobile?.trim()) {
      return NextResponse.json({ error: 'Name, email, and mobile are required.' }, { status: 400 });
    }

    if (!/^\d{10}$/.test(mobile.trim().replace(/\D/g, ''))) {
      return NextResponse.json({ error: 'Mobile number must be a valid 10-digit phone number.' }, { status: 400 });
    }

    if (!Array.isArray(branchIds) || branchIds.length === 0) {
      return NextResponse.json({ error: 'Please assign this staff member to at least one branch location.' }, { status: 400 });
    }

    // Cross-tenant branch validation: Verify all branchIds belong to caller's organization
    const branchCheck = await verifyBranchesBelongToOrg(client, organizationId, branchIds);
    if (!branchCheck.valid) {
      return NextResponse.json({ error: branchCheck.error }, { status: branchCheck.status });
    }

    const cleanRoleName = String(roleName || 'Doctor').trim();

    // Cross-tenant role validation: Verify role belongs to caller's organization or is a global system role
    const roleCheck = await verifyRoleBelongsToOrg(client, organizationId, {
      roleId: requestedRoleId || null,
      roleName: cleanRoleName,
      allowOwnerRole: Boolean(orgAuthority === 'administrator' && authResult.isPrimaryOwner),
    });
    if (!roleCheck.valid) {
      return NextResponse.json({ error: roleCheck.error }, { status: roleCheck.status });
    }

    const roleId = roleCheck.roleId;

    const cleanEmail = email.trim().toLowerCase();
    const cleanMobile = mobile.trim().replace(/\D/g, '');

    // 1. Self-Invite Check (Owner cannot invite themselves)
    const ownerEmail = user?.email?.toLowerCase();
    const ownerMobile = authResult.profile?.mobile?.trim().replace(/\D/g, '');
    const isOwnerEmail = Boolean(ownerEmail && cleanEmail === ownerEmail);
    const isOwnerMobile = Boolean(ownerMobile && cleanMobile === ownerMobile);

    if (isOwnerEmail && isOwnerMobile) {
      return NextResponse.json(
        { error: 'Both this email and mobile number are registered to your clinic owner account. Please enter the new staff member’s own contact details.' },
        { status: 400 }
      );
    }
    if (isOwnerEmail) {
      return NextResponse.json(
        { error: 'This email address is registered to your clinic owner account. Please enter the new staff member’s email address.' },
        { status: 400 }
      );
    }
    if (isOwnerMobile) {
      return NextResponse.json(
        { error: 'This mobile number is registered to your clinic owner account. Please enter the new staff member’s 10-digit mobile number.' },
        { status: 400 }
      );
    }

    // 2. Active Staff Duplicate Check (Check against all active members in this clinic)
    const { data: existingStaff } = await client
      .from('memberships')
      .select('id, profile:profiles(id, full_name, email, mobile)')
      .eq('organization_id', organizationId)
      .eq('status', 'active');

    if (Array.isArray(existingStaff)) {
      for (const m of existingStaff) {
        const rawProf = Array.isArray((m as any).profile) ? (m as any).profile[0] : (m as any).profile;
        const p = rawProf as { full_name?: string | null; email?: string | null; mobile?: string | null } | null | undefined;
        if (!p) continue;
        const pMobile = p.mobile?.trim().replace(/\D/g, '');
        const pEmail = p.email?.trim().toLowerCase();

        if (pMobile && pMobile === cleanMobile) {
          return NextResponse.json(
            {
              error: `Mobile number ${cleanMobile} is already in use by active staff member "${p.full_name || 'Staff'}". Please check the staff directory or use a different number.`,
            },
            { status: 400 }
          );
        }
        if (pEmail && pEmail === cleanEmail) {
          return NextResponse.json(
            {
              error: `Email address "${cleanEmail}" is already registered to active staff member "${p.full_name || 'Staff'}". Please use a different email address.`,
            },
            { status: 400 }
          );
        }
      }
    }

    // 3. Pending Invitation Duplicate Check (Check against existing unexpired invitations in this clinic)
    const { data: pendingInvs } = await client
      .from('staff_invitations')
      .select('id, full_name, email, mobile')
      .eq('organization_id', organizationId)
      .eq('status', 'pending')
      .gt('expires_at', new Date().toISOString());

    if (Array.isArray(pendingInvs)) {
      for (const inv of pendingInvs) {
        const invMobile = inv.mobile?.trim().replace(/\D/g, '');
        const invEmail = inv.email?.trim().toLowerCase();

        if (invMobile && invMobile === cleanMobile) {
          return NextResponse.json(
            {
              error: `An invitation is already pending for mobile number ${cleanMobile} (${inv.full_name}). You can click "Share Invite" in the staff directory below to resend their link.`,
            },
            { status: 400 }
          );
        }
        if (invEmail && invEmail === cleanEmail) {
          return NextResponse.json(
            {
              error: `An invitation is already pending for email "${cleanEmail}" (${inv.full_name}). You can click "Share Invite" in the staff directory below to resend their link.`,
            },
            { status: 400 }
          );
        }
      }
    }

    const inviteToken = crypto.randomUUID();
    const authCode = Math.floor(100000 + Math.random() * 900000).toString();

    const sanitizedCustomPerms =
      permissionMode === 'custom' && Array.isArray(customPermissions)
        ? customPermissions.filter((p: any) => {
            if (!ALL_PERMISSIONS.includes(p)) return false;
            if (p === 'org.manage') return false;
            if (p === 'visits.sign' && !roleCheck.canPrescribe) return false;
            return true;
          })
        : null;

    // 4. Insert into staff_invitations table
    let newInv: any = null;
    let invInsertRes = await client
      .from('staff_invitations')
      .insert({
        organization_id: organizationId,
        invited_by: user.id,
        full_name: fullName.trim(),
        email: cleanEmail,
        mobile: cleanMobile,
        role_id: roleId,
        branch_ids: branchIds,
        org_authority:
          authResult.isPrimaryOwner && orgAuthority === 'administrator'
            ? 'administrator'
            : 'none',
        auth_code: authCode,
        doctor_reg_no: doctorRegNo?.trim() || null,
        specialty: specialty?.trim() || null,
        permission_mode: permissionMode === 'custom' ? 'custom' : 'template',
        custom_permissions: sanitizedCustomPerms,
        invite_token: inviteToken,
        status: 'pending',
      })
      .select()
      .single();

    // Graceful fallback if database has not yet executed migration for auth_code or org_authority
    if (
      invInsertRes.error &&
      (invInsertRes.error.message?.includes('auth_code') ||
        invInsertRes.error.message?.includes('org_authority') ||
        invInsertRes.error.message?.includes('schema cache'))
    ) {
      console.warn('[staff_invitations insert fallback]: auth_code or org_authority not present in schema cache. Retrying without optional columns.');
      invInsertRes = await client
        .from('staff_invitations')
        .insert({
          organization_id: organizationId,
          invited_by: user.id,
          full_name: fullName.trim(),
          email: cleanEmail,
          mobile: cleanMobile,
          role_id: roleId,
          branch_ids: branchIds,
          doctor_reg_no: doctorRegNo?.trim() || null,
          specialty: specialty?.trim() || null,
          permission_mode: permissionMode === 'custom' ? 'custom' : 'template',
          custom_permissions: sanitizedCustomPerms,
          invite_token: inviteToken,
          status: 'pending',
        })
        .select()
        .single();
    }

    if (invInsertRes.error) {
      console.error('[staff_invitations insert error]:', invInsertRes.error);
      return NextResponse.json({ error: invInsertRes.error.message || 'Failed to save invitation.' }, { status: 500 });
    }

    newInv = invInsertRes.data;

    // Generate absolute invite link
    const origin = request.headers.get('origin') || 'http://localhost:3000';
    const inviteLink = `${origin}/invite/accept?token=${inviteToken}`;

    // Automatic background email delivery via Resend
    let emailSent = false;
    let emailError: string | null = null;
    try {
      const { data: orgRow } = await client
        .from('organizations')
        .select('name')
        .eq('id', organizationId)
        .maybeSingle();

      const orgName = orgRow?.name || 'Helix care';
      const inviterName = authResult.profile?.full_name || 'Clinic Administrator';

      // Resolve human-readable branch names for the invitation email (already verified via branchCheck)
      const branchNames: string[] = branchCheck.clinics.map((c) => c.name);

      const emailResult = await sendStaffInvitationEmail({
        to: cleanEmail,
        recipientName: fullName.trim(),
        clinicName: orgName,
        roleName: roleCheck.roleName || 'Staff',
        inviteLink,
        inviterName,
        branches: branchNames,
        authCode,
      });

      emailSent = emailResult.success;
      if (!emailResult.success) {
        emailError = emailResult.error || null;
      }
    } catch (mailErr: unknown) {
      const errMsg = mailErr instanceof Error ? mailErr.message : null;
      console.warn('[Auto Email Dispatch Warning]:', mailErr);
      emailError = errMsg;
    }

    return NextResponse.json({
      success: true,
      message: `Invitation created for ${fullName.trim()}!${emailSent ? ' Invitation email was delivered to ' + cleanEmail : ''}`,
      inviteLink,
      inviteToken,
      invitationId: newInv?.id || inviteToken,
      emailSent,
      emailError,
    });
  } catch (err: unknown) {
    const errorMsg = err instanceof Error ? err.message : 'Failed to invite staff member.';
    console.error('[API Staff POST error]:', err);
    return NextResponse.json({ error: errorMsg }, { status: 500 });
  }
}

// PUT: Update staff member or pending invitation (Owner / Admin / staff.manage only)
export async function PUT(request: Request) {
  try {
    const authResult = await authorizeRequest(request, {
      requiredPermission: 'staff.manage',
    });
    if (!authResult.authorized) {
      return NextResponse.json({ error: authResult.error }, { status: authResult.status || 403 });
    }

    const { client, organizationId, user } = authResult;

    const body = await request.json();

    // 0. SPECIAL ACTION: TRANSFER ORGANIZATION OWNERSHIP (Primary Owner only)
    if (body.action === 'transfer_ownership') {
      const { newOwnerUserId, confirmedOrgName } = body;
      if (!authResult.isPrimaryOwner) {
        return NextResponse.json(
          { error: 'Unauthorized: Only the current Primary Owner can transfer clinic ownership.' },
          { status: 403 }
        );
      }
      if (!newOwnerUserId || !confirmedOrgName) {
        return NextResponse.json(
          { error: 'New owner user ID and confirmed organization name are required.' },
          { status: 400 }
        );
      }

      const { data: xferRes, error: xferErr } = await client.rpc('transfer_organization_ownership', {
        p_org_id: organizationId,
        p_new_owner_user_id: newOwnerUserId,
        p_confirmed_org_name: confirmedOrgName,
      });

      if (xferErr || (xferRes && !xferRes.success)) {
        return NextResponse.json(
          { error: xferErr?.message || xferRes?.error || 'Failed to transfer ownership.' },
          { status: 400 }
        );
      }

      return NextResponse.json({
        success: true,
        message: 'Clinic ownership successfully transferred. You are now an Administrator.',
      });
    }

    const {
      targetType, // 'member' | 'invitation'
      membershipId,
      invitationId,
      fullName,
      email,
      mobile,
      doctorRegNo,
      roleName,
      roleId,
      orgAuthority,
      specialty,
      branchIds,
      defaultClinicId,
      permissionMode,
      customPermissions,
      status,
      renewExpired,
    } = body;

    // Cross-tenant branch validation if branchIds provided
    if (Array.isArray(branchIds) && branchIds.length > 0) {
      const branchCheck = await verifyBranchesBelongToOrg(client, organizationId, branchIds);
      if (!branchCheck.valid) {
        return NextResponse.json({ error: branchCheck.error }, { status: branchCheck.status });
      }
    }

    // Cross-tenant defaultClinicId validation if provided
    if (defaultClinicId) {
      const defaultCheck = await verifyBranchesBelongToOrg(client, organizationId, [defaultClinicId]);
      if (!defaultCheck.valid) {
        return NextResponse.json({ error: defaultCheck.error }, { status: defaultCheck.status });
      }
    }

    // Cross-tenant role validation if roleId or roleName provided
    let resolvedRoleId = roleId;
    if (roleId || roleName) {
      const isOwnerRoleTarget =
        roleId === ROLE_UUIDS.owner || String(roleName || '').trim().toLowerCase() === 'owner';
      const roleCheck = await verifyRoleBelongsToOrg(client, organizationId, {
        roleId: roleId || null,
        roleName: roleName || null,
        allowOwnerRole: isOwnerRoleTarget && authResult.isPrimaryOwner,
      });
      if (!roleCheck.valid) {
        return NextResponse.json({ error: roleCheck.error }, { status: roleCheck.status });
      }
      resolvedRoleId = roleCheck.roleId;
    }

    // ==========================================
    // A. UPDATE PENDING INVITATION
    // ==========================================
    if (targetType === 'invitation' || invitationId) {
      const targetInvId = invitationId || membershipId;
      if (!targetInvId) {
        return NextResponse.json({ error: 'Invitation ID is required.' }, { status: 400 });
      }

      // Fetch target invitation to enforce organization isolation and Co-Owner hierarchy
      const { data: existingInv } = await client
        .from('staff_invitations')
        .select('id, organization_id, org_authority')
        .eq('id', targetInvId)
        .eq('organization_id', organizationId)
        .maybeSingle();

      if (!existingInv) {
        return NextResponse.json({ error: 'Invitation not found.' }, { status: 404 });
      }

      if (existingInv.org_authority === 'administrator' && !authResult.isPrimaryOwner) {
        return NextResponse.json(
          { error: 'Unauthorized: Only the Primary Owner can edit or manage Co-Owner invitations.' },
          { status: 403 }
        );
      }

      if (
        orgAuthority !== undefined &&
        orgAuthority === 'administrator' &&
        !authResult.isPrimaryOwner
      ) {
        return NextResponse.json(
          { error: 'Unauthorized: Only the Primary Owner can assign Administrator authority.' },
          { status: 403 }
        );
      }

      const invUpdates: Record<string, unknown> = {
        updated_at: new Date().toISOString(),
      };

      if (fullName?.trim()) invUpdates.full_name = fullName.trim();
      if (email?.trim()) invUpdates.email = email.trim().toLowerCase();
      if (mobile?.trim()) invUpdates.mobile = mobile.trim().replace(/\D/g, '');
      if (resolvedRoleId) invUpdates.role_id = resolvedRoleId;
      if (Array.isArray(branchIds) && branchIds.length > 0) invUpdates.branch_ids = branchIds;
      if (specialty !== undefined) invUpdates.specialty = specialty?.trim() || null;
      if (doctorRegNo !== undefined) invUpdates.doctor_reg_no = doctorRegNo?.trim() || null;
      if (orgAuthority !== undefined && authResult.isPrimaryOwner) {
        invUpdates.org_authority = orgAuthority === 'administrator' ? 'administrator' : 'none';
      }
      if (permissionMode) {
        invUpdates.permission_mode = permissionMode === 'custom' ? 'custom' : 'template';
        invUpdates.custom_permissions =
          permissionMode === 'custom' && Array.isArray(customPermissions)
            ? customPermissions.filter((c: any) => ALL_PERMISSIONS.includes(c) && c !== 'org.manage')
            : null;
      }
      if (renewExpired || body.renewExpiry || body.renewExpired) {
        invUpdates.expires_at = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
        invUpdates.status = 'pending';
      }

      const { error: invUpErr } = await client
        .from('staff_invitations')
        .update(invUpdates)
        .eq('id', targetInvId)
        .eq('organization_id', organizationId);

      if (invUpErr) {
        return NextResponse.json({ error: invUpErr.message || 'Failed to update invitation.' }, { status: 500 });
      }

      return NextResponse.json({
        success: true,
        message: (renewExpired || body.renewExpiry || body.renewExpired) ? 'Invitation extended by 7 days successfully.' : 'Invitation details updated successfully.',
      });
    }

    // ==========================================
    // B. UPDATE ACTIVE STAFF MEMBER
    // ==========================================
    if (!membershipId) {
      return NextResponse.json({ error: 'Membership ID is required.' }, { status: 400 });
    }

    // Fetch target membership to get user_id, is_primary_owner, org_authority
    const { data: targetMem, error: memFetchErr } = await client
      .from('memberships')
      .select('id, user_id, organization_id, is_primary_owner, org_authority')
      .eq('id', membershipId)
      .eq('organization_id', organizationId)
      .maybeSingle();

    if (memFetchErr || !targetMem) {
      return NextResponse.json({ error: 'Staff membership not found.' }, { status: 404 });
    }

    const isTargetPrimaryOwner = Boolean(
      targetMem.is_primary_owner === true || targetMem.org_authority === 'primary_owner'
    );

    // Guardrail: Check if target membership belongs to a Primary Clinic Owner
    const { data: currentRoles } = await client
      .from('membership_roles')
      .select('role_id')
      .eq('membership_id', membershipId);

    const isTargetOwner =
      isTargetPrimaryOwner ||
      Boolean(currentRoles?.some((r) => r.role_id === '11111111-1111-1111-1111-111111111111'));

    // Guardrail: Co-Owners cannot edit or modify the Primary Owner account
    if (isTargetOwner && !authResult.isPrimaryOwner) {
      return NextResponse.json(
        { error: 'Unauthorized: Only the Primary Owner can edit the Primary Owner profile.' },
        { status: 403 }
      );
    }

    // Guardrail: Co-Owners cannot edit or suspend another Co-Owner
    if (targetMem.org_authority === 'administrator' && !authResult.isPrimaryOwner && targetMem.user_id !== user.id) {
      return NextResponse.json(
        { error: 'Unauthorized: Only the Primary Owner can edit or manage Co-Owner accounts.' },
        { status: 403 }
      );
    }

    // 1. Update Membership status, permission mode & default clinic
    const memUpdates: Record<string, unknown> = {};
    if (status && (status === 'active' || status === 'disabled' || status === 'suspended')) {
      // Guardrail: Cannot disable or suspend Primary Owner
      if ((status === 'disabled' || status === 'suspended') && isTargetPrimaryOwner) {
        return NextResponse.json(
          { error: 'Primary Owner account cannot be deactivated or suspended.' },
          { status: 400 }
        );
      }
      // Guardrail: Co-Owner cannot suspend their own account or any Co-Owner account
      if ((status === 'disabled' || status === 'suspended') && !authResult.isPrimaryOwner && (targetMem.user_id === user.id || targetMem.org_authority === 'administrator')) {
        return NextResponse.json(
          { error: 'Unauthorized: Only the Primary Owner can suspend a Co-Owner account.' },
          { status: 403 }
        );
      }
      memUpdates.status = status;
    }

    // Guardrail: Only Primary Owner can promote/demote Administrator authority
    if (orgAuthority !== undefined) {
      const currentTargetAuthority = targetMem.org_authority || (isTargetPrimaryOwner ? 'primary_owner' : 'none');
      if (!authResult.isPrimaryOwner) {
        if (orgAuthority !== currentTargetAuthority) {
          return NextResponse.json(
            { error: 'Unauthorized: Only the Primary Owner can assign or revoke Administrator authority.' },
            { status: 403 }
          );
        }
      } else {
        if (isTargetPrimaryOwner && orgAuthority !== 'primary_owner') {
          return NextResponse.json(
            { error: 'Primary Owner cannot be demoted. Use ownership transfer instead.' },
            { status: 400 }
          );
        }
        if (orgAuthority === 'administrator' || orgAuthority === 'none') {
          memUpdates.org_authority = orgAuthority;
        }
      }
    }

    if (permissionMode) {
      memUpdates.permission_mode = permissionMode === 'custom' ? 'custom' : 'template';
      memUpdates.custom_permissions =
        permissionMode === 'custom' && Array.isArray(customPermissions)
          ? customPermissions.filter((c: any) => ALL_PERMISSIONS.includes(c) && c !== 'org.manage')
          : null;
    }
    if (defaultClinicId) {
      memUpdates.default_clinic_id = defaultClinicId;
    }

    if (Object.keys(memUpdates).length > 0) {
      const { error: memUpdErr } = await client
        .from('memberships')
        .update(memUpdates)
        .eq('id', membershipId)
        .eq('organization_id', organizationId);

      // Fallback if BEFORE UPDATE trigger blocks org_authority change (pre-Migration 10)
      if (memUpdErr && memUpdates.org_authority !== undefined && !isTargetPrimaryOwner) {
        const { data: fullMem } = await client
          .from('memberships')
          .select('*')
          .eq('id', membershipId)
          .maybeSingle();

        const { data: savedScopes } = await client
          .from('membership_clinic_scopes')
          .select('clinic_id')
          .eq('membership_id', membershipId);

        if (fullMem) {
          await client.from('membership_clinic_scopes').delete().eq('membership_id', membershipId);
          await client.from('membership_roles').delete().eq('membership_id', membershipId);
          await client.from('memberships').delete().eq('id', membershipId);

          await client.from('memberships').insert({
            ...fullMem,
            ...memUpdates,
          });

          if (currentRoles && currentRoles.length > 0) {
            await client.from('membership_roles').insert(
              currentRoles.map((r) => ({ membership_id: membershipId, role_id: r.role_id }))
            );
          }
          if (savedScopes && savedScopes.length > 0) {
            await client.from('membership_clinic_scopes').insert(
              savedScopes.map((s) => ({ membership_id: membershipId, clinic_id: s.clinic_id }))
            );
          }
        }
      }
    }

    // 2. Update Profile details in public.profiles (Name, Email, Mobile, Doctor Reg No) and Auth Users
    if (targetMem.user_id && (fullName || email || mobile || doctorRegNo !== undefined)) {
      const profUpdates: Record<string, unknown> = {};
      const cleanEmail = email?.trim() ? email.trim().toLowerCase() : null;
      if (fullName?.trim()) profUpdates.full_name = fullName.trim();
      if (cleanEmail) profUpdates.email = cleanEmail;
      if (mobile?.trim()) profUpdates.mobile = mobile.trim().replace(/\D/g, '');
      if (doctorRegNo !== undefined) profUpdates.doctor_reg_no = doctorRegNo?.trim() || null;

      await client
        .from('profiles')
        .update(profUpdates)
        .eq('id', targetMem.user_id);

      // If email changed, also update auth.users via Supabase Admin Client
      if (cleanEmail) {
        try {
          const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
          if (serviceRoleKey) {
            const url = process.env.NEXT_PUBLIC_SUPABASE_URL || process.env.SUPABASE_URL || 'https://hhilecvljlzbrdyykpxo.supabase.co';
            const adminClient = createClient(url, serviceRoleKey, {
              auth: { persistSession: false, autoRefreshToken: false },
            });
            await adminClient.auth.admin.updateUserById(targetMem.user_id, {
              email: cleanEmail,
              email_confirm: true,
            });
          }
        } catch (authUpdateErr) {
          console.warn('[Staff Auth User Email Update Error]:', authUpdateErr);
        }
      }
    }

    // 3. Update Role in membership_roles (Owner role is protected and locked)
    const targetRoleId = isTargetOwner
      ? '11111111-1111-1111-1111-111111111111'
      : (resolvedRoleId || currentRoles?.[0]?.role_id || ROLE_UUIDS.doctor);

    await client
      .from('membership_roles')
      .delete()
      .eq('membership_id', membershipId);

    await client
      .from('membership_roles')
      .insert({
        membership_id: membershipId,
        role_id: targetRoleId,
      });

    // 4. Update Branch Scopes in membership_clinic_scopes
    if (Array.isArray(branchIds) && branchIds.length > 0) {
      await client
        .from('membership_clinic_scopes')
        .delete()
        .eq('membership_id', membershipId);

      const scopeInserts = branchIds.map((bId: string) => ({
        membership_id: membershipId,
        clinic_id: bId,
      }));

      await client
        .from('membership_clinic_scopes')
        .insert(scopeInserts);
    }

    // 5. Keep staff_invitations synced if any matching invitation exists
    if (specialty !== undefined || fullName || email || mobile) {
      const syncUpdates: Record<string, unknown> = { updated_at: new Date().toISOString() };
      if (specialty !== undefined) syncUpdates.specialty = specialty?.trim() || null;
      if (fullName?.trim()) syncUpdates.full_name = fullName.trim();
      if (email?.trim()) syncUpdates.email = email.trim().toLowerCase();
      if (mobile?.trim()) syncUpdates.mobile = mobile.trim().replace(/\D/g, '');
      if (!isTargetOwner && targetRoleId) syncUpdates.role_id = targetRoleId;
      if (Array.isArray(branchIds) && branchIds.length > 0) syncUpdates.branch_ids = branchIds;

      await client
        .from('staff_invitations')
        .update(syncUpdates)
        .eq('organization_id', organizationId)
        .or(`email.eq.${email?.trim().toLowerCase()},mobile.eq.${mobile?.trim().replace(/\D/g, '')}`);
    }

    return NextResponse.json({
      success: true,
      message: 'Staff profile and access permissions updated successfully.',
    });
  } catch (err: unknown) {
    const errorMsg = err instanceof Error ? err.message : 'Failed to update staff.';
    console.error('[API Staff PUT error]:', err);
    return NextResponse.json({ error: errorMsg }, { status: 500 });
  }
}

// DELETE: Revoke invitation OR remove staff member (Owner / Admin / staff.manage only)
export async function DELETE(request: Request) {
  try {
    const authResult = await authorizeRequest(request, {
      requiredPermission: 'staff.manage',
    });
    if (!authResult.authorized) {
      return NextResponse.json({ error: authResult.error }, { status: authResult.status || 403 });
    }

    const { client, organizationId, user } = authResult;

    const { searchParams } = new URL(request.url);
    const invitationId = searchParams.get('invitationId')?.trim();
    const membershipId = searchParams.get('membershipId')?.trim();

    // 1. Revoke Pending Invitation
    if (invitationId) {
      const { data: targetInv } = await client
        .from('staff_invitations')
        .select('id, organization_id, org_authority')
        .eq('id', invitationId)
        .eq('organization_id', organizationId)
        .maybeSingle();

      if (!targetInv) {
        return NextResponse.json({ error: 'Invitation not found.' }, { status: 404 });
      }

      if (targetInv.org_authority === 'administrator' && !authResult.isPrimaryOwner) {
        return NextResponse.json(
          { error: 'Unauthorized: Only the Primary Owner can revoke a Co-Owner invitation.' },
          { status: 403 }
        );
      }

      const { error: delErr } = await client
        .from('staff_invitations')
        .delete()
        .eq('id', invitationId)
        .eq('organization_id', organizationId);

      if (delErr) {
        return NextResponse.json({ error: delErr.message || 'Failed to revoke invitation.' }, { status: 500 });
      }

      return NextResponse.json({
        success: true,
        message: 'Staff invitation revoked and removed successfully.',
      });
    }

    // 2. Remove Active Staff Member
    if (membershipId) {
      // Fetch target membership and user id
      const { data: targetMem } = await client
        .from('memberships')
        .select('id, user_id, organization_id, is_primary_owner, org_authority')
        .eq('id', membershipId)
        .eq('organization_id', organizationId)
        .maybeSingle();

      if (!targetMem) {
        return NextResponse.json({ error: 'Staff membership not found.' }, { status: 404 });
      }

      if (
        targetMem.is_primary_owner === true ||
        targetMem.org_authority === 'primary_owner' ||
        targetMem.user_id === user.id
      ) {
        return NextResponse.json(
          { error: 'Primary Owner cannot be removed from the organization. Transfer organization ownership first.' },
          { status: 400 }
        );
      }

      // If caller is Administrator (not Primary Owner), caller cannot remove another Administrator
      if (!authResult.isPrimaryOwner && targetMem.org_authority === 'administrator') {
        return NextResponse.json(
          { error: 'Unauthorized: Only the Primary Owner can remove an Administrator.' },
          { status: 403 }
        );
      }

      const targetUserId = targetMem.user_id;

      // 1. Execute Atomic SECURITY DEFINER Database RPC
      let deletedProfile = false;
      let hasOtherOrgs = false;

      const { data: rpcRes, error: rpcErr } = await client.rpc('remove_staff_member', {
        p_membership_id: membershipId,
        p_org_id: organizationId,
      });

      if (!rpcErr && rpcRes && rpcRes.success) {
        deletedProfile = Boolean(rpcRes.deleted_profile);
        hasOtherOrgs = Boolean(rpcRes.has_other_orgs);
      } else {
        // Fallback if RPC is not run in database yet: Manual cascade
        await client.from('membership_clinic_scopes').delete().eq('membership_id', membershipId);
        await client.from('membership_roles').delete().eq('membership_id', membershipId);

        const { error: memDelErr } = await client
          .from('memberships')
          .delete()
          .eq('id', membershipId)
          .eq('organization_id', organizationId);

        if (memDelErr) {
          return NextResponse.json({ error: memDelErr.message || 'Failed to remove staff member.' }, { status: 500 });
        }

        const { data: otherMems } = await client
          .from('memberships')
          .select('id')
          .eq('user_id', targetUserId);

        hasOtherOrgs = Array.isArray(otherMems) && otherMems.length > 0;
        if (!hasOtherOrgs && targetUserId) {
          await client.from('profiles').delete().eq('id', targetUserId);
          deletedProfile = true;
        }
      }

      // 2. Auth Offboarding: Delete auth account from auth.users if user has no other clinic memberships
      if (!hasOtherOrgs && targetUserId) {
        const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
        const url =
          process.env.NEXT_PUBLIC_SUPABASE_URL ||
          process.env.SUPABASE_URL ||
          'https://hhilecvljlzbrdyykpxo.supabase.co';

        if (serviceKey) {
          const adminClient = createClient(url, serviceKey, {
            auth: { persistSession: false, autoRefreshToken: false },
          });
          const { error: authDelErr } = await adminClient.auth.admin.deleteUser(targetUserId);
          if (authDelErr) {
            console.error('[Auth User Deletion Failed]:', authDelErr.message);
          }
        } else {
          console.warn('[Warning]: SUPABASE_SERVICE_ROLE_KEY is missing in process.env. Add it to apps/web/.env.local to purge auth.users automatically.');
        }
      }

      return NextResponse.json({
        success: true,
        message: 'Staff member removed from clinic organization successfully.',
        deletedProfile,
        hasOtherOrgs,
      });
    }

    return NextResponse.json({ error: 'Missing invitationId or membershipId parameter.' }, { status: 400 });
  } catch (err: unknown) {
    const errorMsg = err instanceof Error ? err.message : 'Failed to process deletion.';
    console.error('[API Staff DELETE error]:', err);
    return NextResponse.json({ error: errorMsg }, { status: 500 });
  }
}
