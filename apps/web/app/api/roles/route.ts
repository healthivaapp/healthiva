import { NextResponse } from 'next/server';
import { PermissionCode, ALL_PERMISSIONS } from '@/lib/permissions';
import {
  authorizeRequest,
  resolveRoleEffectivePermissions,
  syncRoleOverridesInSettings,
} from '@/lib/server-auth';

export const dynamic = 'force-dynamic';
export const revalidate = 0;

// GET: Fetch all roles available for this organization
export async function GET(request: Request) {
  try {
    const authResult = await authorizeRequest(request, {
      requiredPermission: ['org.manage', 'staff.manage'],
    });
    if (!authResult.authorized) {
      return NextResponse.json({ error: authResult.error }, { status: authResult.status || 403 });
    }

    const { client, organizationId, roleOverrides } = authResult;

    // Fetch roles and organization_role_permissions directly so empty permission sets (`[]`) are respected accurately
    const [{ data: roles, error: rolesError }, { data: orgRolePerms }, { data: defaultRolePerms }] =
      await Promise.all([
        client
          .from('roles')
          .select('id, name, description, icon, is_custom, can_prescribe, organization_id')
          .or(`organization_id.is.null,organization_id.eq.${organizationId}`)
          .neq('name', 'Owner')
          .order('is_custom', { ascending: true })
          .order('name', { ascending: true }),
        client
          .from('organization_role_permissions')
          .select('role_id, permission:permissions(code)')
          .eq('organization_id', organizationId),
        client
          .from('role_permissions')
          .select('role_id, permission:permissions(code)'),
      ]);

    if (rolesError) {
      return NextResponse.json({ error: rolesError.message }, { status: 500 });
    }

    const mapped = (roles || []).map((r) => {
      const clinicPerms = (orgRolePerms || [])
        .filter((orp: any) => orp.role_id === r.id)
        .map((orp: any) => (Array.isArray(orp.permission) ? orp.permission[0]?.code : orp.permission?.code))
        .filter(Boolean);

      const defaultPerms = (defaultRolePerms || [])
        .filter((drp: any) => drp.role_id === r.id)
        .map((drp: any) => (Array.isArray(drp.permission) ? drp.permission[0]?.code : drp.permission?.code))
        .filter(Boolean);

      const effectivePerms = resolveRoleEffectivePermissions({
        roleId: String(r.id),
        roleName: String(r.name),
        isCustom: Boolean(r.is_custom),
        canPrescribe: Boolean(r.can_prescribe),
        orgRolePermCodes: clinicPerms,
        defaultRolePermCodes: defaultPerms,
        roleOverrides,
      });

      return {
        id: r.id,
        name: r.name,
        description: r.description,
        icon: r.icon || 'shield',
        is_custom: Boolean(r.is_custom),
        can_prescribe: Boolean(r.can_prescribe),
        organization_id: r.organization_id,
        permissions: effectivePerms,
      };
    });

    return NextResponse.json({ success: true, roles: mapped });
  } catch (err: any) {
    console.error('[API Roles GET error]:', err);
    return NextResponse.json({ error: err.message || 'Internal server error' }, { status: 500 });
  }
}

// POST: Create or update a custom role
export async function POST(request: Request) {
  try {
    const authResult = await authorizeRequest(request, {
      requiredPermission: 'org.manage',
      requiredFeature: 'rbac.custom_roles',
    });
    if (!authResult.authorized) {
      return NextResponse.json(
        { error: authResult.error, code: authResult.code },
        { status: authResult.status || 403 }
      );
    }

    const { client, organizationId } = authResult;
    const body = await request.json();
    const { roleId, name, description, icon, permissionCodes } = body;

    if (!name || typeof name !== 'string' || !name.trim()) {
      return NextResponse.json({ error: 'Role name is required.' }, { status: 400 });
    }

    const trimmedName = name.trim();
    if (trimmedName.toLowerCase() === 'owner') {
      return NextResponse.json({ error: 'Cannot create or modify the Owner role.' }, { status: 400 });
    }

    // If roleId is provided, verify it belongs to caller's organization
    if (roleId) {
      const { data: existingRole } = await client
        .from('roles')
        .select('id, organization_id, is_custom')
        .eq('id', roleId)
        .maybeSingle();

      if (!existingRole) {
        return NextResponse.json({ error: 'Role not found.' }, { status: 404 });
      }
      if (existingRole.organization_id && existingRole.organization_id !== organizationId) {
        return NextResponse.json(
          { error: 'Cross-tenant security violation: Role belongs to another clinic organization.' },
          { status: 403 }
        );
      }
    }

    // Sanitize permission codes
    const sanitizedCodes: PermissionCode[] = Array.isArray(permissionCodes)
      ? permissionCodes.filter((c: any): c is PermissionCode => ALL_PERMISSIONS.includes(c))
      : [];

    // Block org.manage from being assigned to operational roles
    if (sanitizedCodes.includes('org.manage')) {
      return NextResponse.json(
        { error: 'Security Policy Violation: org.manage cannot be assigned to operational roles.' },
        { status: 400 }
      );
    }

    // Custom roles cannot prescribe
    const finalCodes = sanitizedCodes.filter((c) => c !== 'visits.sign');

    // 1. Try RPC save_role_capabilities
    const { data: rpcResult, error: rpcError } = await client.rpc('save_role_capabilities', {
      p_org_id: organizationId,
      p_role_id: roleId || null,
      p_role_name: trimmedName,
      p_description: description || '',
      p_icon: icon || 'shield',
      p_is_custom: true,
      p_permission_codes: finalCodes,
    });

    if (!rpcError && rpcResult && rpcResult.success) {
      await syncRoleOverridesInSettings(
        client,
        organizationId,
        rpcResult.role_id || roleId,
        trimmedName,
        finalCodes
      );
      return NextResponse.json({ success: true, roleId: rpcResult.role_id });
    }

    // If RPC failed with business logic violation
    if (rpcResult && rpcResult.success === false) {
      return NextResponse.json({ error: rpcResult.error }, { status: 400 });
    }

    // 2. Direct fallback
    let targetRoleId = roleId;
    if (!targetRoleId) {
      const { data: newRole, error: insErr } = await client
        .from('roles')
        .insert({
          name: trimmedName,
          description: description || '',
          icon: icon || 'shield',
          organization_id: organizationId,
          is_custom: true,
          can_prescribe: false,
        })
        .select('id')
        .single();

      if (insErr) {
        return NextResponse.json({ error: insErr.message }, { status: 500 });
      }
      targetRoleId = newRole.id;
    } else {
      const { error: updErr } = await client
        .from('roles')
        .update({
          name: trimmedName,
          description: description || '',
          icon: icon || 'shield',
        })
        .eq('id', targetRoleId)
        .eq('organization_id', organizationId);

      if (updErr) {
        return NextResponse.json({ error: updErr.message }, { status: 500 });
      }
    }

    // Update organization_role_permissions
    await client
      .from('organization_role_permissions')
      .delete()
      .eq('organization_id', organizationId)
      .eq('role_id', targetRoleId);

    if (finalCodes.length > 0) {
      const { data: permRows } = await client
        .from('permissions')
        .select('id, code')
        .in('code', finalCodes);

      if (permRows && permRows.length > 0) {
        const toInsert = permRows.map((p) => ({
          organization_id: organizationId,
          role_id: targetRoleId,
          permission_id: p.id,
        }));
        await client.from('organization_role_permissions').insert(toInsert);
      }
    }

    await syncRoleOverridesInSettings(
      client,
      organizationId,
      targetRoleId,
      trimmedName,
      finalCodes
    );

    return NextResponse.json({ success: true, roleId: targetRoleId });
  } catch (err: any) {
    console.error('[API Roles POST error]:', err);
    return NextResponse.json({ error: err.message || 'Internal server error' }, { status: 500 });
  }
}

// DELETE: Delete a custom role
export async function DELETE(request: Request) {
  try {
    const authResult = await authorizeRequest(request, {
      requiredPermission: 'org.manage',
    });
    if (!authResult.authorized) {
      return NextResponse.json({ error: authResult.error }, { status: authResult.status || 403 });
    }

    const { client, organizationId } = authResult;
    const { searchParams } = new URL(request.url);
    const roleId = searchParams.get('id');

    if (!roleId) {
      return NextResponse.json({ error: 'Role id parameter is required.' }, { status: 400 });
    }

    // Verify target role exists, is custom, and belongs to caller's organization
    const { data: targetRole } = await client
      .from('roles')
      .select('id, name, is_custom, organization_id')
      .eq('id', roleId)
      .maybeSingle();

    if (!targetRole) {
      return NextResponse.json({ error: 'Role not found.' }, { status: 404 });
    }
    if (!targetRole.is_custom) {
      return NextResponse.json({ error: 'System roles cannot be deleted.' }, { status: 400 });
    }
    if (targetRole.organization_id !== organizationId) {
      return NextResponse.json(
        { error: 'Cross-tenant security violation: Role belongs to another organization.' },
        { status: 403 }
      );
    }

    // 1. Try RPC delete_custom_role
    const { data: rpcResult, error: rpcError } = await client.rpc('delete_custom_role', {
      p_org_id: organizationId,
      p_role_id: roleId,
    });

    if (!rpcError && rpcResult && rpcResult.success) {
      await syncRoleOverridesInSettings(client, organizationId, roleId, targetRole.name, [], true);
      return NextResponse.json({ success: true });
    }

    if (rpcResult && rpcResult.success === false) {
      return NextResponse.json({ error: rpcResult.error }, { status: 400 });
    }

    // 2. Direct fallback with dependency check
    const { data: assignedStaff } = await client
      .from('membership_roles')
      .select('membership:memberships!inner(organization_id)')
      .eq('role_id', roleId)
      .eq('membership.organization_id', organizationId);

    if (assignedStaff && assignedStaff.length > 0) {
      return NextResponse.json(
        {
          error: `Cannot delete role: Currently assigned to ${assignedStaff.length} staff member(s). Reassign them first.`,
        },
        { status: 400 }
      );
    }

    const { data: pendingInvites } = await client
      .from('staff_invitations')
      .select('id')
      .eq('role_id', roleId)
      .eq('organization_id', organizationId)
      .eq('status', 'pending');

    if (pendingInvites && pendingInvites.length > 0) {
      return NextResponse.json(
        {
          error: `Cannot delete role: Referenced by ${pendingInvites.length} pending invitation(s). Cancel or update them first.`,
        },
        { status: 400 }
      );
    }

    await client
      .from('organization_role_permissions')
      .delete()
      .eq('organization_id', organizationId)
      .eq('role_id', roleId);

    const { error: delErr } = await client
      .from('roles')
      .delete()
      .eq('id', roleId)
      .eq('organization_id', organizationId);

    if (delErr) {
      return NextResponse.json({ error: delErr.message }, { status: 500 });
    }

    await syncRoleOverridesInSettings(client, organizationId, roleId, targetRole.name, [], true);

    return NextResponse.json({ success: true });
  } catch (err: any) {
    console.error('[API Roles DELETE error]:', err);
    return NextResponse.json({ error: err.message || 'Internal server error' }, { status: 500 });
  }
}

