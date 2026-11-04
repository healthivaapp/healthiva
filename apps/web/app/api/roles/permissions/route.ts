import { NextResponse } from 'next/server';
import {
  PermissionCode,
  ALL_PERMISSIONS,
  DEFAULT_ROLE_PERMISSIONS,
  MASTER_PERMISSIONS,
  PERMISSION_CATEGORIES,
} from '@/lib/permissions';
import {
  authorizeRequest,
  resolveRoleEffectivePermissions,
  syncRoleOverridesInSettings,
} from '@/lib/server-auth';

export const dynamic = 'force-dynamic';
export const revalidate = 0;

// Default fallback roles ensuring UI is never blank
const DEFAULT_ROLES = [
  {
    roleId: '22222222-2222-2222-2222-222222222222',
    roleName: 'Doctor',
    description: 'Consulting doctor: queue view, patient history, notes, sign prescriptions',
    permissions: [...DEFAULT_ROLE_PERMISSIONS.doctor],
    icon: 'stethoscope',
    isCustom: false,
    canPrescribe: true,
  },
  {
    roleId: '33333333-3333-3333-3333-333333333333',
    roleName: 'Receptionist',
    description: 'Front desk staff: patient registration, token generation, consultation billing',
    permissions: [...DEFAULT_ROLE_PERMISSIONS.receptionist],
    icon: 'user-check',
    isCustom: false,
    canPrescribe: false,
  },
  {
    roleId: '44444444-4444-4444-4444-444444444444',
    roleName: 'Pharmacist',
    description: 'In-house pharmacy staff: view signed prescriptions, record dispensed items',
    permissions: [...DEFAULT_ROLE_PERMISSIONS.pharmacist],
    icon: 'pill',
    isCustom: false,
    canPrescribe: false,
  },
];

// GET: Fetch system & custom roles and their effective permissions
export async function GET(request: Request) {
  try {
    const authResult = await authorizeRequest(request, {
      requiredPermission: ['org.manage', 'staff.manage'],
    });
    if (!authResult.authorized) {
      return NextResponse.json({ error: authResult.error }, { status: authResult.status || 403 });
    }

    const { client, organizationId, roleOverrides } = authResult;

    const [
      { data: roles },
      { data: allPermissions },
      { data: orgRolePerms },
      { data: defaultRolePerms },
    ] = await Promise.all([
      client
        .from('roles')
        .select('id, name, description, icon, is_custom, can_prescribe, organization_id')
        .or(`organization_id.is.null,organization_id.eq.${organizationId}`)
        .neq('name', 'Owner')
        .order('is_custom', { ascending: true })
        .order('name', { ascending: true }),
      client.from('permissions').select('id, code, description'),
      client
        .from('organization_role_permissions')
        .select('role_id, permission:permissions(code)')
        .eq('organization_id', organizationId),
      client.from('role_permissions').select('role_id, permission:permissions(code)'),
    ]);

    const roleMappings =
      roles && roles.length > 0
        ? roles.map((role: any) => {
            const clinicPermCodes = (orgRolePerms || [])
              .filter((orp: any) => orp.role_id === role.id)
              .map((orp: any) =>
                Array.isArray(orp.permission) ? orp.permission[0]?.code : orp.permission?.code
              )
              .filter(Boolean);

            const defPermCodes = (defaultRolePerms || [])
              .filter((drp: any) => drp.role_id === role.id)
              .map((drp: any) =>
                Array.isArray(drp.permission) ? drp.permission[0]?.code : drp.permission?.code
              )
              .filter(Boolean);

            const activeCodes = resolveRoleEffectivePermissions({
              roleId: String(role.id),
              roleName: String(role.name),
              isCustom: Boolean(role.is_custom),
              canPrescribe: Boolean(role.can_prescribe),
              orgRolePermCodes: clinicPermCodes,
              defaultRolePermCodes: defPermCodes,
              roleOverrides,
            });

            return {
              roleId: role.id,
              roleName: role.name,
              description: role.description,
              icon: role.icon || 'shield',
              isCustom: Boolean(role.is_custom),
              canPrescribe: Boolean(role.can_prescribe),
              organizationId: role.organization_id,
              permissions: activeCodes,
            };
          })
        : DEFAULT_ROLES;

    return NextResponse.json(
      {
        success: true,
        roles: roleMappings,
        allPermissions: allPermissions || [],
        masterPermissions: MASTER_PERMISSIONS,
        categories: PERMISSION_CATEGORIES,
      },
      {
        headers: {
          'Cache-Control': 'no-store, no-cache, must-revalidate, proxy-revalidate, max-age=0',
        },
      }
    );
  } catch (err: any) {
    console.error('[API Roles Permissions GET error]:', err);
    return NextResponse.json(
      {
        success: true,
        roles: DEFAULT_ROLES,
        allPermissions: [],
        masterPermissions: MASTER_PERMISSIONS,
        categories: PERMISSION_CATEGORIES,
        warning: 'Serving default role templates due to database connection.',
      },
      {
        headers: {
          'Cache-Control': 'no-store, no-cache, must-revalidate, proxy-revalidate, max-age=0',
        },
      }
    );
  }
}

// POST: Update permission codes for a role
export async function POST(request: Request) {
  try {
    const authResult = await authorizeRequest(request, {
      requiredPermission: 'org.manage',
    });
    if (!authResult.authorized) {
      return NextResponse.json({ error: authResult.error }, { status: authResult.status || 403 });
    }

    const { client, organizationId } = authResult;
    const body = await request.json();
    const { roleId, roleName } = body;
    const permissionCodes = body.permissionCodes ?? body.permissions;

    if ((!roleId && !roleName) || !Array.isArray(permissionCodes)) {
      return NextResponse.json(
        { error: 'Role identifier and permissionCodes array are required.' },
        { status: 400 }
      );
    }

    // Sanitize incoming permission codes to canonical 11 keys
    let sanitizedCodes: PermissionCode[] = permissionCodes.filter((c: any): c is PermissionCode =>
      ALL_PERMISSIONS.includes(c)
    );

    // SECURITY: org.manage cannot be assigned to operational roles
    if (sanitizedCodes.includes('org.manage')) {
      return NextResponse.json(
        { error: 'Security Policy Violation: org.manage cannot be delegated to operational roles.' },
        { status: 400 }
      );
    }

    // 1. Resolve role record
    let targetRoleId = roleId;
    let targetRoleRow: any = null;

    if (targetRoleId) {
      const { data: rRow } = await client
        .from('roles')
        .select('id, name, is_custom, can_prescribe, organization_id')
        .eq('id', targetRoleId)
        .maybeSingle();
      targetRoleRow = rRow;
    } else if (roleName) {
      const { data: rRow } = await client
        .from('roles')
        .select('id, name, is_custom, can_prescribe, organization_id')
        .ilike('name', roleName.trim())
        .or(`organization_id.is.null,organization_id.eq.${organizationId}`)
        .maybeSingle();
      targetRoleRow = rRow;
      if (targetRoleRow) targetRoleId = targetRoleRow.id;
    }

    if (!targetRoleRow) {
      return NextResponse.json({ error: 'Role not found.' }, { status: 404 });
    }

    if (String(targetRoleRow.name || '').trim().toLowerCase() === 'owner') {
      return NextResponse.json(
        { error: 'The Owner role is immutable and cannot be modified.' },
        { status: 400 }
      );
    }

    // Cross-tenant verification: If role has organization_id, it MUST match caller org
    if (targetRoleRow.organization_id && targetRoleRow.organization_id !== organizationId) {
      return NextResponse.json(
        { error: 'Cross-tenant security violation: Target role belongs to another clinic organization.' },
        { status: 403 }
      );
    }

    // Medical Prescriber Rule: Only certified prescribers can hold visits.sign
    if (!targetRoleRow.can_prescribe && sanitizedCodes.includes('visits.sign')) {
      sanitizedCodes = sanitizedCodes.filter((c) => c !== 'visits.sign');
    }

    const effectiveRoleName = targetRoleRow.name;

    // 2. Try atomic RPC save_role_capabilities first
    try {
      const { data: rpcRes, error: rpcErr } = await client.rpc('save_role_capabilities', {
        p_org_id: organizationId,
        p_role_id: targetRoleId,
        p_role_name: effectiveRoleName,
        p_description: null,
        p_icon: null,
        p_is_custom: Boolean(targetRoleRow.is_custom),
        p_permission_codes: sanitizedCodes,
      });

      if (!rpcErr && rpcRes && rpcRes.success) {
        // Sync explicit role override (including empty `[]`) into organization_settings.workflow_json.role_overrides
        await syncRoleOverridesInSettings(
          client,
          organizationId,
          targetRoleId,
          effectiveRoleName,
          sanitizedCodes
        );
        return NextResponse.json({
          success: true,
          message: `Capabilities updated for ${effectiveRoleName} role in your clinic!`,
        });
      }
    } catch (rpcCatchErr) {
      console.warn('[Note: save_role_capabilities RPC fallback]:', rpcCatchErr);
    }

    // 3. Direct Relational Upsert: Replacement Model on organization_role_permissions
    await client
      .from('organization_role_permissions')
      .delete()
      .eq('organization_id', organizationId)
      .eq('role_id', targetRoleId);

    if (sanitizedCodes.length > 0) {
      const { data: perms } = await client
        .from('permissions')
        .select('id, code')
        .in('code', sanitizedCodes);

      if (perms && perms.length > 0) {
        const inserts = perms.map((p: any) => ({
          organization_id: organizationId,
          role_id: targetRoleId,
          permission_id: p.id,
        }));
        await client.from('organization_role_permissions').insert(inserts);
      }
    }

    // Sync explicit role override (including empty `[]`) into organization_settings.workflow_json.role_overrides
    await syncRoleOverridesInSettings(
      client,
      organizationId,
      targetRoleId,
      effectiveRoleName,
      sanitizedCodes
    );

    return NextResponse.json({
      success: true,
      message: `Capabilities updated for ${effectiveRoleName} role in your clinic!`,
    });
  } catch (err: any) {
    console.error('[API Roles Permissions POST error]:', err);
    return NextResponse.json(
      { error: err?.message || 'Failed to update role permissions.' },
      { status: 500 }
    );
  }
}

export async function PUT(request: Request) {
  return POST(request);
}


