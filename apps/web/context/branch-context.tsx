'use client';

import React, { createContext, useContext, useState, useEffect, useCallback } from 'react';
import { getSupabaseClient } from '@healthiva/supabase';
import {
  ModuleKey,
  ModulesMap,
  ResolvedOrgEntitlements,
  resolveOrgEntitlements,
} from '@/lib/entitlements';

export interface Branch {
  id: string;
  organization_id: string;
  name: string;
  code: string;
  address: string | null;
  phone: string | null;
  city: string | null;
  is_active: boolean;
}

export interface UserProfile {
  id: string;
  fullName: string;
  email: string;
  mobile?: string | null;
  specialty?: string | null;
  doctorRegNo?: string | null;
}

export function formatSpecialtyTitle(raw?: string | null): string {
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

export type SystemRole = 'owner' | 'doctor' | 'receptionist' | 'pharmacist' | string;
export type AppMode = 'doctor' | 'owner';

interface BranchContextType {
  branches: Branch[];
  activeBranch: Branch | null;
  setActiveBranch: (branch: Branch) => void;
  refreshBranches: (isSilent?: boolean) => Promise<void>;
  loading: boolean;
  isOwner: boolean;
  isPrimaryOwner: boolean;
  isAdministrator: boolean;
  orgAuthority: string;
  userRole: SystemRole;
  userPermissions: string[];
  canPrescribe: boolean;
  entitledModules: ModulesMap;
  configuredModules: ModulesMap;
  effectiveModules: ModulesMap;
  activeModules: ModulesMap;
  entitlements: ResolvedOrgEntitlements;
  isModuleEnabled: (moduleKey: ModuleKey) => boolean;
  hasPermission: (key: string) => boolean;
  mode: AppMode;
  toggleMode: () => void;
  setMode: (mode: AppMode) => void;
  currentUser: any;
  userProfile: UserProfile | null;
  updateUserProfile: (updates: Partial<UserProfile>) => void;
  specialty: string;
  organizationName: string;
  logoUrl: string | null;
  updateLogoUrl: (url: string | null) => void;
  isSuspended: boolean;
  suspendedReason: string | null;
  sidebarCollapsed: boolean;
  toggleSidebar: () => void;
  setSidebarCollapsed: (collapsed: boolean) => void;
  mobileSidebarOpen: boolean;
  setMobileSidebarOpen: (open: boolean) => void;
  toggleMobileSidebar: () => void;
}

const DEFAULT_ENTITLEMENTS = resolveOrgEntitlements();

const BranchContext = createContext<BranchContextType | undefined>(undefined);

export function BranchProvider({ children }: { children: React.ReactNode }) {
  const [branches, setBranches] = useState<Branch[]>([]);
  const [activeBranch, setActiveBranchState] = useState<Branch | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [isOwner, setIsOwner] = useState<boolean>(false);
  const [isPrimaryOwner, setIsPrimaryOwner] = useState<boolean>(false);
  const [isAdministrator, setIsAdministrator] = useState<boolean>(false);
  const [orgAuthority, setOrgAuthority] = useState<string>('none');
  const [userRole, setUserRole] = useState<SystemRole>(() => {
    if (typeof window !== 'undefined') {
      return (localStorage.getItem('healthiva_user_role') as SystemRole) || '';
    }
    return '';
  });
  const [userPermissions, setUserPermissions] = useState<string[]>([]);
  const [canPrescribe, setCanPrescribe] = useState<boolean>(false);
  const [entitledModules, setEntitledModules] = useState<ModulesMap>(
    DEFAULT_ENTITLEMENTS.entitledModules
  );
  const [configuredModules, setConfiguredModules] = useState<ModulesMap>(
    DEFAULT_ENTITLEMENTS.configuredModules
  );
  const [effectiveModules, setEffectiveModules] = useState<ModulesMap>(
    DEFAULT_ENTITLEMENTS.effectiveModules
  );
  const [entitlements, setEntitlements] = useState<ResolvedOrgEntitlements>(
    DEFAULT_ENTITLEMENTS
  );
  const [mode, setModeState] = useState<AppMode>('owner');

  const [isSuspended, setIsSuspended] = useState<boolean>(false);
  const [suspendedReason, setSuspendedReason] = useState<string | null>(null);

  const isModuleEnabled = useCallback(
    (moduleKey: ModuleKey): boolean => {
      return Boolean(effectiveModules[moduleKey]);
    },
    [effectiveModules]
  );

  const hasPermission = useCallback(
    (key: string): boolean => {
      // Universal NMC Clinical Invariant: visits.sign ALWAYS requires verified prescriber status + NMC registration number
      // (already evaluated into userPermissions on the server for ALL users, including Primary Owner)
      if (key === 'visits.sign') {
        return userPermissions.includes('visits.sign');
      }
      if (isPrimaryOwner || isOwner) return true;
      return userPermissions.includes(key);
    },
    [isOwner, isPrimaryOwner, userPermissions]
  );
  const [currentUser, setCurrentUser] = useState<any>(null);
  const [userProfile, setUserProfile] = useState<UserProfile | null>(null);
  const updateUserProfile = useCallback((updates: Partial<UserProfile>) => {
    setUserProfile((prev) => (prev ? { ...prev, ...updates } : null));
  }, []);
  const [specialty, setSpecialty] = useState<string>('General Physician');
  const [organizationName, setOrganizationName] = useState<string>('Healthiva Clinic');
  const [logoUrl, setLogoUrl] = useState<string | null>(null);
  const [sidebarCollapsed, setSidebarCollapsedState] = useState<boolean>(false);
  const [mobileSidebarOpen, setMobileSidebarOpen] = useState<boolean>(false);

  const toggleMobileSidebar = () => {
    setMobileSidebarOpen((prev) => !prev);
  };

  const updateLogoUrl = useCallback((newUrl: string | null) => {
    if (newUrl) {
      const stamped = newUrl.includes('?') ? newUrl : `${newUrl}?v=${Date.now()}`;
      setLogoUrl(stamped);
    } else {
      setLogoUrl(null);
    }
  }, []);

  useEffect(() => {
    if (typeof window !== 'undefined') {
      const saved = localStorage.getItem('healthiva_sidebar_collapsed');
      if (saved === 'true') {
        setSidebarCollapsedState(true);
      }
    }
  }, []);

  const setSidebarCollapsed = (collapsed: boolean) => {
    setSidebarCollapsedState(collapsed);
    if (typeof window !== 'undefined') {
      localStorage.setItem('healthiva_sidebar_collapsed', String(collapsed));
    }
  };

  const toggleSidebar = () => {
    const next = !sidebarCollapsed;
    setSidebarCollapsed(next);
  };

  // Track whether initial clinic hydration has completed for the current user so tab switches never flash full-screen loaders
  const hasHydratedRef = React.useRef<boolean>(false);
  const hydratedUserIdRef = React.useRef<string | null>(null);
  const inFlightRefreshRef = React.useRef<Promise<void> | null>(null);

  // Load user role, operating mode, and branches (deduplicated & single-hop session resolution)
  const refreshBranches = useCallback(async (isSilent = false) => {
    if (inFlightRefreshRef.current) {
      return inFlightRefreshRef.current;
    }

    const run = async () => {
      const shouldShowLoader = !isSilent && !hasHydratedRef.current;
      try {
        if (shouldShowLoader) {
          setLoading(true);
        }

        const supabase = getSupabaseClient();
        let session = (await supabase.auth.getSession()).data?.session;
        if (!session?.access_token) {
          await new Promise((r) => setTimeout(r, 120));
          session = (await supabase.auth.getSession()).data?.session;
        }

        const token = session?.access_token;
        const user = session?.user ?? null;

        if (!user || !token) {
          hasHydratedRef.current = false;
          hydratedUserIdRef.current = null;
          setBranches([]);
          setActiveBranchState(null);
          setCurrentUser(null);
          setUserProfile(null);
          setLoading(false);
          return;
        }

        // If a different user logged in without page reload, show loader for the new user's initial hydration
        if (hydratedUserIdRef.current && hydratedUserIdRef.current !== user.id && !isSilent) {
          hasHydratedRef.current = false;
          setLoading(true);
        }

        setCurrentUser(user);

        const res = await fetch('/api/branches', {
          headers: {
            Authorization: `Bearer ${token}`,
          },
        });

      const data = await res.json();

        if (data.isSuspended) {
          hasHydratedRef.current = true;
          hydratedUserIdRef.current = user.id;
          setIsSuspended(true);
          setSuspendedReason(data.error || 'Your staff account has been suspended by the clinic owner.');
          setLoading(false);
          return;
        } else {
          setIsSuspended(false);
          setSuspendedReason(null);
        }

        if (data.success && Array.isArray(data.branches)) {
          hasHydratedRef.current = true;
          hydratedUserIdRef.current = user.id;
          setBranches(data.branches);
          const resolvedRole: SystemRole = (data.userRole || 'doctor').toLowerCase();
          const ownerCheck = Boolean(data.isOwner ?? (resolvedRole === 'owner'));
          const primaryCheck = Boolean(data.isPrimaryOwner ?? false);
          const adminCheck = Boolean(data.isAdministrator ?? false);
          const authLevel = data.orgAuthority || (primaryCheck ? 'primary_owner' : adminCheck ? 'administrator' : 'none');

          setUserRole(resolvedRole);
          if (typeof window !== 'undefined') {
            localStorage.setItem('healthiva_user_role', resolvedRole);
            if (user?.id) {
              localStorage.setItem(`healthiva_user_role_${user.id}`, resolvedRole);
            }
          }
          setIsOwner(ownerCheck);
          setIsPrimaryOwner(primaryCheck);
          setIsAdministrator(adminCheck);
          setOrgAuthority(authLevel);
          if (Array.isArray(data.userPermissions)) {
            setUserPermissions(data.userPermissions);
          }
          setCanPrescribe(Boolean(data.canPrescribe ?? (Array.isArray(data.userPermissions) && data.userPermissions.includes('visits.sign'))));

          if (data.entitledModules && typeof data.entitledModules === 'object') {
            setEntitledModules({
              reception: data.entitledModules.reception !== false,
              billing: data.entitledModules.billing !== false,
              pharmacy: Boolean(data.entitledModules.pharmacy),
              whatsapp_reminders: Boolean(data.entitledModules.whatsapp_reminders),
            });
          }

          if (data.configuredModules && typeof data.configuredModules === 'object') {
            setConfiguredModules({
              reception: data.configuredModules.reception !== false,
              billing: data.configuredModules.billing !== false,
              pharmacy: Boolean(data.configuredModules.pharmacy),
              whatsapp_reminders: Boolean(data.configuredModules.whatsapp_reminders),
            });
          }

          const resolvedModules = data.effectiveModules || data.configuredModules;
          if (resolvedModules && typeof resolvedModules === 'object') {
            setEffectiveModules({
              reception: resolvedModules.reception !== false,
              billing: resolvedModules.billing !== false,
              pharmacy: Boolean(resolvedModules.pharmacy),
              whatsapp_reminders: Boolean(resolvedModules.whatsapp_reminders),
            });
          }

          if (data.entitlements && typeof data.entitlements === 'object') {
            setEntitlements(data.entitlements);
          }

          // Populate real user profile and specialty
          const resolvedName =
            data.profile?.full_name ||
            user.user_metadata?.full_name ||
            user.user_metadata?.name ||
            user.email?.split('@')[0] ||
            'Clinic Member';

          const rawSpecialty = data.specialty || user.user_metadata?.specialty || null;

          setUserProfile({
            id: user.id,
            fullName: resolvedName,
            email: data.profile?.email || user.email || '',
            mobile: data.profile?.mobile || user.user_metadata?.mobile || null,
            specialty: rawSpecialty,
            doctorRegNo: data.profile?.doctor_reg_no || null,
          });

          if (rawSpecialty) {
            setSpecialty(formatSpecialtyTitle(rawSpecialty));
          }

          if (data.organizationName) {
            setOrganizationName(data.organizationName);
          }

          if (data.logoUrl) {
            setLogoUrl(data.logoUrl);
          } else if (user.user_metadata?.logo_url) {
            setLogoUrl(user.user_metadata.logo_url);
          } else {
            setLogoUrl(null);
          }

          // Load mode from localStorage if user is owner
          const savedMode = typeof window !== 'undefined' ? localStorage.getItem('healthiva_app_mode') : null;
          if (savedMode === 'doctor' || savedMode === 'owner') {
            setModeState(savedMode);
          } else if (!ownerCheck) {
            // If not owner, lock to doctor mode if doctor, or owner mode
            setModeState(resolvedRole === 'doctor' ? 'doctor' : 'owner');
          }

          // Determine active branch: User-scoped storage key prevents cross-account branch leakage
          const userStorageKey = user?.id ? `healthiva_active_branch_id_${user.id}` : 'healthiva_active_branch_id';
          const activeBranches = data.branches.filter((b: Branch) => b.is_active);
          const userSavedBranchId = typeof window !== 'undefined' ? localStorage.getItem(userStorageKey) : null;

          const defaultBranch = data.defaultClinicId
            ? activeBranches.find((b: Branch) => b.id === data.defaultClinicId)
            : null;

          const matchedUserSavedBranch = activeBranches.find((b: Branch) => b.id === userSavedBranchId);

          // Priority order:
          // 1. Assigned Default Primary Branch (always auto-selected on login when set by owner)
          // 2. User's manually saved active branch for this specific user ID
          // 3. Fallback to MAIN code or first available active branch
          if (defaultBranch) {
            setActiveBranchState(defaultBranch);
            if (typeof window !== 'undefined') {
              localStorage.setItem(userStorageKey, defaultBranch.id);
            }
          } else if (matchedUserSavedBranch) {
            setActiveBranchState(matchedUserSavedBranch);
          } else if (activeBranches.length > 0) {
            const fallbackBranch = activeBranches.find((b: Branch) => b.code === 'MAIN') || activeBranches[0];
            setActiveBranchState(fallbackBranch);
            if (typeof window !== 'undefined') {
              localStorage.setItem(userStorageKey, fallbackBranch.id);
            }
          }
        }
      } catch (err) {
        console.error('[BranchContext refreshBranches error]:', err);
      } finally {
        setLoading(false);
      }
    };

    const promise = run().finally(() => {
      inFlightRefreshRef.current = null;
    });
    inFlightRefreshRef.current = promise;
    return promise;
  }, []);

  useEffect(() => {
    // Initial mount: load data with visual loading state only on first hydration
    refreshBranches(false);

    // Silent background revalidation when user switches tabs or returns to the window
    let lastRevalidation = Date.now();
    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible' && Date.now() - lastRevalidation > 15000) {
        lastRevalidation = Date.now();
        refreshBranches(true); // Silent revalidation prevents flashing full-screen loaders
      }
    };

    document.addEventListener('visibilitychange', handleVisibilityChange);

    // Supabase real-time auth state listener
    // Note: @supabase/auth-js fires 'SIGNED_IN' on tab focus recovery (_recoverAndRefresh).
    // If the same user is already hydrated, always revalidate silently (isSilent = true) to avoid loader flashes.
    let authSubscription: { unsubscribe: () => void } | null = null;
    try {
      const supabase = getSupabaseClient();
      const { data } = supabase.auth.onAuthStateChange((event, session) => {
        if (event === 'SIGNED_IN' || event === 'USER_UPDATED' || event === 'TOKEN_REFRESHED') {
          const isAlreadyHydratedForUser =
            hasHydratedRef.current &&
            (!session?.user?.id || hydratedUserIdRef.current === session.user.id);
          refreshBranches(isAlreadyHydratedForUser || event === 'TOKEN_REFRESHED');
        } else if (event === 'SIGNED_OUT') {
          hasHydratedRef.current = false;
          hydratedUserIdRef.current = null;
          setCurrentUser(null);
          setUserProfile(null);
          setBranches([]);
          setActiveBranchState(null);
          setIsOwner(false);
          setIsPrimaryOwner(false);
          setIsAdministrator(false);
          setOrgAuthority('none');
          setUserRole('');
          if (typeof window !== 'undefined') {
            localStorage.removeItem('healthiva_user_role');
          }
          setUserPermissions([]);
          setCanPrescribe(false);
          setEntitledModules(DEFAULT_ENTITLEMENTS.entitledModules);
          setConfiguredModules(DEFAULT_ENTITLEMENTS.configuredModules);
          setEffectiveModules(DEFAULT_ENTITLEMENTS.effectiveModules);
          setEntitlements(DEFAULT_ENTITLEMENTS);
          setLoading(false);
        }
      });
      authSubscription = data?.subscription || null;
    } catch (e) {
      console.warn('[BranchContext Auth Listener]:', e);
    }

    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      authSubscription?.unsubscribe();
    };
  }, [refreshBranches]);

  const setActiveBranch = (branch: Branch) => {
    setActiveBranchState(branch);
    if (typeof window !== 'undefined') {
      const userStorageKey = currentUser?.id ? `healthiva_active_branch_id_${currentUser.id}` : 'healthiva_active_branch_id';
      localStorage.setItem(userStorageKey, branch.id);
      localStorage.setItem('healthiva_active_branch_id', branch.id);
    }
  };

  const setMode = (newMode: AppMode) => {
    setModeState(newMode);
    if (typeof window !== 'undefined') {
      localStorage.setItem('healthiva_app_mode', newMode);
    }
  };

  const toggleMode = () => {
    const nextMode = mode === 'doctor' ? 'owner' : 'doctor';
    setMode(nextMode);
  };

  useEffect(() => {
    const handleLogoEvent = (e: any) => {
      if (e?.detail?.logoUrl !== undefined) {
        updateLogoUrl(e.detail.logoUrl);
      } else {
        refreshBranches();
      }
    };
    if (typeof window !== 'undefined') {
      window.addEventListener('healthiva:logo_updated', handleLogoEvent);
      return () => window.removeEventListener('healthiva:logo_updated', handleLogoEvent);
    }
  }, [updateLogoUrl, refreshBranches]);

  return (
    <BranchContext.Provider
      value={{
        branches,
        activeBranch,
        setActiveBranch,
        refreshBranches,
        loading,
        isOwner,
        isPrimaryOwner,
        isAdministrator,
        orgAuthority,
        userRole,
        userPermissions,
        canPrescribe,
        entitledModules,
        configuredModules,
        effectiveModules,
        activeModules: effectiveModules,
        entitlements,
        isModuleEnabled,
        hasPermission,
        mode,
        toggleMode,
        setMode,
        currentUser,
        userProfile,
        updateUserProfile,
        specialty,
        organizationName,
        logoUrl,
        updateLogoUrl,
        isSuspended,
        suspendedReason,
        sidebarCollapsed,
        toggleSidebar,
        setSidebarCollapsed,
        mobileSidebarOpen,
        setMobileSidebarOpen,
        toggleMobileSidebar,
      }}
    >
      {children}
    </BranchContext.Provider>
  );
}

export function useBranch(): BranchContextType {
  const context = useContext(BranchContext);
  if (!context) {
    throw new Error('useBranch must be used within a BranchProvider');
  }
  return context;
}
