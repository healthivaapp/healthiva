'use client';

import React, { useState } from 'react';
import NextLink from 'next/link';
import { useBranch } from '../context/branch-context';
import { ShieldCheckIcon } from './icons';
import { HealthivaScreenLoader } from './healthiva-screen-loader';
import { ModuleKey } from '@/lib/entitlements';
import { RECEPTION_DASHBOARD_PERMISSIONS } from '@/lib/permissions';
import { signOutUser } from '@healthiva/supabase';

export type ProtectedPortalType = 'doctor' | 'reception' | 'pharmacy';

interface PortalRouteGuardProps {
  portal: ProtectedPortalType;
  children: React.ReactNode;
}

const PORTAL_META: Record<
  ProtectedPortalType,
  { title: string; requiredSummary: string; moduleKey?: ModuleKey }
> = {
  doctor: {
    title: 'Doctor Consultation Portal',
    requiredSummary: 'Clinical Consultation & Prescribing (visit.write / visits.sign)',
  },
  reception: {
    title: 'Front Desk & Reception Portal',
    requiredSummary: 'Front Desk & Queue Management (patient.register / queue.manage / billing.collect)',
    moduleKey: 'reception',
  },
  pharmacy: {
    title: 'In-House Pharmacy Portal',
    requiredSummary: 'Pharmacy Dispensary (pharmacy.dispense)',
    moduleKey: 'pharmacy',
  },
};

export function PortalRouteGuard({ portal, children }: PortalRouteGuardProps) {
  const {
    isOwner,
    isPrimaryOwner,
    isAdministrator,
    loading,
    userRole,
    entitledModules,
    configuredModules,
    entitlements,
    isModuleEnabled,
    hasPermission,
  } = useBranch();

  if (loading || (!isOwner && !isPrimaryOwner && !isAdministrator && !userRole)) {
    return (
      <HealthivaScreenLoader
        message="Verifying workspace access..."
        subMessage="Checking module entitlements, role capabilities, and branch permissions"
        fullScreen
      />
    );
  }

  const meta = PORTAL_META[portal];
  const normalizedRole = String(userRole || '').trim().toLowerCase();
  const hasOwnerAuthority = Boolean(isPrimaryOwner || isOwner || isAdministrator);

  // 1. Evaluate Commercial Entitlement & Clinic Module Configuration (Layer 1 & Layer 2)
  const requiredModule = meta.moduleKey;
  const isModuleUnentitled = Boolean(
    requiredModule && entitledModules && entitledModules[requiredModule] === false
  );
  const isModuleDisabledByClinic = Boolean(
    requiredModule &&
      !isModuleUnentitled &&
      configuredModules &&
      configuredModules[requiredModule] === false
  );
  const isModuleInactive = Boolean(
    requiredModule && (!isModuleEnabled || !isModuleEnabled(requiredModule))
  );

  // 2. Evaluate Role & RBAC Permission Access (Layer 3)
  let isAllowed = false;

  if (!isModuleInactive) {
    if (hasOwnerAuthority) {
      isAllowed = true;
    } else if (portal === 'doctor') {
      // Doctor Portal strictly requires clinical consultation write/sign permissions
      // (or Doctor role with at least visit.read/visit.write/visits.sign).
      // Receptionists and Pharmacists hold `visit.read` only for their own desks and cannot enter `/doctor`.
      isAllowed =
        hasPermission('visit.write') ||
        hasPermission('visits.sign') ||
        (normalizedRole === 'doctor' && hasPermission('visit.read'));
    } else if (portal === 'reception') {
      // Receptionist Desk & Patient Directory access is governed strictly by Receptionist Dashboard permissions
      // (any role, including Doctor, Receptionist, or Staff, is granted access if they hold the required permission)
      isAllowed = RECEPTION_DASHBOARD_PERMISSIONS.some((p) => hasPermission(p));
    } else if (portal === 'pharmacy') {
      // Pharmacy Portal requires both `isModuleEnabled('pharmacy')` AND `hasPermission('pharmacy.dispense')`
      isAllowed = hasPermission('pharmacy.dispense');
    }
  }

  const [isSigningOut, setIsSigningOut] = useState(false);
  const [signOutError, setSignOutError] = useState<string | null>(null);

  const handleSignOut = async () => {
    if (isSigningOut) return;
    setIsSigningOut(true);
    setSignOutError(null);
    try {
      if (typeof window !== 'undefined') {
        localStorage.removeItem('healthiva_user_role');
      }
      const res = await signOutUser();
      if (res?.error) {
        setSignOutError(res.error);
        setIsSigningOut(false);
        return;
      }
      // Hard navigation ensures complete memory cleanup and clean session invalidation
      window.location.href = '/login?signed_out=true';
    } catch (err: any) {
      setSignOutError(err?.message || 'Failed to sign out. Please try again.');
      setIsSigningOut(false);
    }
  };

  // Dynamically compute genuinely authorized alternate workspaces (excluding current restricted portal)
  const alternateWorkspaces: Array<{ title: string; href: string }> = [];

  if (hasOwnerAuthority && portal !== 'doctor') {
    alternateWorkspaces.push({ title: 'Clinic Administration', href: '/dashboard' });
  }

  if (portal !== 'doctor') {
    const canAccessDoctor =
      hasOwnerAuthority ||
      hasPermission('visit.write') ||
      hasPermission('visits.sign') ||
      (normalizedRole === 'doctor' && hasPermission('visit.read'));
    if (canAccessDoctor) {
      alternateWorkspaces.push({ title: 'Doctor Consultation Desk', href: '/doctor' });
    }
  }

  if (portal !== 'reception') {
    const canAccessReception =
      (isModuleEnabled ? isModuleEnabled('reception') : true) &&
      RECEPTION_DASHBOARD_PERMISSIONS.some((p) => hasPermission(p));
    if (canAccessReception) {
      alternateWorkspaces.push({ title: 'Front Desk & Reception', href: '/reception' });
    }
  }

  if (portal !== 'pharmacy') {
    const canAccessPharmacy =
      (isModuleEnabled ? isModuleEnabled('pharmacy') : true) &&
      hasPermission('pharmacy.dispense');
    if (canAccessPharmacy) {
      alternateWorkspaces.push({ title: 'Pharmacy Counter', href: '/pharmacy' });
    }
  }

  if (!isAllowed) {
    return (
      <div className="min-h-screen bg-[#f8fbfe] flex items-center justify-center p-4 font-sans selection:bg-[#009fe3] selection:text-white">
        <div className="max-w-md w-full bg-white rounded-3xl border border-slate-200/80 p-8 text-center shadow-lg">
          <div className="w-16 h-16 rounded-2xl bg-rose-50 border border-rose-100 flex items-center justify-center mx-auto mb-4">
            <ShieldCheckIcon className="w-8 h-8 text-rose-600" />
          </div>
          <h2 className="text-xl font-extrabold text-slate-900 tracking-tight mb-2">
            Access Restricted: {meta.title}
          </h2>
          {isModuleUnentitled ? (
            <p className="text-xs sm:text-sm text-slate-500 leading-relaxed mb-6">
              The <strong className="text-slate-700">{meta.title}</strong> module is not included in your clinic&apos;s current plan (
              <strong className="text-slate-700">{entitlements?.planName || 'Current Plan'}</strong>).
            </p>
          ) : isModuleDisabledByClinic || isModuleInactive ? (
            <p className="text-xs sm:text-sm text-slate-500 leading-relaxed mb-6">
              The <strong className="text-slate-700">{meta.title}</strong> module is currently disabled in Clinic Settings.
            </p>
          ) : (
            <p className="text-xs sm:text-sm text-slate-500 leading-relaxed mb-6">
              You are currently signed in with the{' '}
              <strong className="capitalize text-slate-700">{userRole || 'Staff'}</strong> role,
              which does not include{' '}
              <strong className="text-slate-700">{meta.requiredSummary}</strong> capabilities.
            </p>
          )}

          {signOutError && (
            <div className="bg-rose-50 border border-rose-200 rounded-xl p-3 text-rose-700 text-xs font-medium mb-4 text-left">
              {signOutError}
            </div>
          )}

          <div className="space-y-2.5">
            {hasOwnerAuthority && isModuleDisabledByClinic && (
              <NextLink
                href="/organization-settings"
                className="inline-flex items-center justify-center w-full bg-slate-900 hover:bg-slate-800 text-white text-xs sm:text-sm font-bold py-3 rounded-xl transition-colors cursor-pointer shadow-none"
              >
                Enable Module in Clinic Settings →
              </NextLink>
            )}

            {alternateWorkspaces.length > 0 ? (
              <>
                <NextLink
                  href={alternateWorkspaces[0].href}
                  className="inline-flex items-center justify-center w-full bg-[#009fe3] hover:bg-[#008bc7] text-white text-xs sm:text-sm font-bold py-3 rounded-xl transition-colors cursor-pointer shadow-none"
                >
                  Go to {alternateWorkspaces[0].title} →
                </NextLink>
                <button
                  type="button"
                  onClick={handleSignOut}
                  disabled={isSigningOut}
                  className="inline-flex items-center justify-center w-full bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs sm:text-sm font-bold py-2.5 rounded-xl transition-colors cursor-pointer disabled:opacity-60 disabled:cursor-not-allowed"
                >
                  {isSigningOut ? 'Signing out...' : 'Sign Out & Switch Account'}
                </button>
              </>
            ) : (
              <div className="space-y-3">
                <div className="bg-amber-50 border border-amber-200 rounded-xl p-3 text-amber-800 text-xs text-left">
                  No other clinic workspaces are currently accessible with your account permissions. Please sign out and sign in with an authorized account or contact your clinic administrator.
                </div>
                <button
                  type="button"
                  onClick={handleSignOut}
                  disabled={isSigningOut}
                  className="inline-flex items-center justify-center w-full bg-[#009fe3] hover:bg-[#008bc7] text-white text-xs sm:text-sm font-bold py-3 rounded-xl transition-colors cursor-pointer shadow-none disabled:opacity-60 disabled:cursor-not-allowed"
                >
                  {isSigningOut ? (
                    <span className="flex items-center gap-2">
                      <span className="w-4 h-4 rounded-full border-2 border-white/30 border-t-white animate-spin" />
                      <span>Signing out...</span>
                    </span>
                  ) : (
                    'Sign Out & Return to Login'
                  )}
                </button>
              </div>
            )}
          </div>
        </div>
      </div>
    );
  }

  return <>{children}</>;
}
