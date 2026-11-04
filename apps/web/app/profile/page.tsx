'use client';

import React, { useState, useEffect, useCallback } from 'react';
import { useRouter } from 'next/navigation';
import { PortalLayout } from '@/components/portal-layout';
import { useBranch } from '@/context/branch-context';
import {
  getCurrentUser,
  getSupabaseClient,
  updateUserPassword,
} from '@healthiva/supabase';
import { getInitials } from '@/lib/avatar';
import {
  UserIcon,
  MailIcon,
  PhoneIcon,
  BuildingIcon,
  ShieldCheckIcon,
  StethoscopeIcon,
  LockIcon,
  CheckCircleIcon,
  AlertTriangleIcon,
  EyeIcon,
  EyeOffIcon,
  ClockIcon,
} from '@/components/icons';

interface ProfileData {
  fullName: string;
  email: string;
  mobile: string;
  emailVerified: boolean;
  accountStatus: string;
  role: string;
  organizationName: string;
  currentBranchName: string;
  branchAccess: string;
  memberSince: string;
  avatarInitials: string;
}

interface ProfessionalData {
  specialty: string;
  doctorRegNo: string | null;
}

export default function ProfilePage() {
  const router = useRouter();
  const {
    activeBranch,
    userProfile,
    updateUserProfile,
    refreshBranches,
  } = useBranch();

  const [user, setUser] = useState<any>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [sessionExpired, setSessionExpired] = useState<boolean>(false);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [profile, setProfile] = useState<ProfileData | null>(null);
  const [professional, setProfessional] = useState<ProfessionalData | null>(null);

  // Editable Personal Information state
  const [fullName, setFullName] = useState<string>('');
  const [mobile, setMobile] = useState<string>('');
  const [savingProfile, setSavingProfile] = useState<boolean>(false);
  const [profileError, setProfileError] = useState<string | null>(null);
  const [profileSuccess, setProfileSuccess] = useState<string | null>(null);

  // Change Password state (reusing existing updateUserPassword flow)
  const [changingPassword, setChangingPassword] = useState<boolean>(false);
  const [newPassword, setNewPassword] = useState<string>('');
  const [confirmPassword, setConfirmPassword] = useState<string>('');
  const [showNewPassword, setShowNewPassword] = useState<boolean>(false);
  const [showConfirmPassword, setShowConfirmPassword] = useState<boolean>(false);
  const [savingPassword, setSavingPassword] = useState<boolean>(false);
  const [passwordError, setPasswordError] = useState<string | null>(null);
  const [passwordSuccess, setPasswordSuccess] = useState<string | null>(null);

  const fetchProfile = useCallback(async () => {
    try {
      setLoadError(null);
      const currentUser = await getCurrentUser();
      if (!currentUser) {
        setSessionExpired(true);
        router.replace('/login');
        return;
      }
      setUser(currentUser);

      const supabase = getSupabaseClient();
      const {
        data: { session },
      } = await supabase.auth.getSession();

      if (!session?.access_token) {
        setSessionExpired(true);
        router.replace('/login');
        return;
      }

      const res = await fetch('/api/profile', {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${session.access_token}`,
        },
        cache: 'no-store',
      });

      if (res.status === 401) {
        setSessionExpired(true);
        router.replace('/login');
        return;
      }

      const data = await res.json();

      if (!res.ok || !data.success || !data.profile) {
        setLoadError(data.error || 'Unable to load your profile. Please try again.');
        setLoading(false);
        return;
      }

      setProfile(data.profile);
      setProfessional(data.professional || null);
      setFullName(data.profile.fullName || '');
      setMobile(data.profile.mobile || '');
    } catch {
      setLoadError('Unable to load your profile. Please check your connection and try again.');
    } finally {
      setLoading(false);
    }
  }, [router]);

  useEffect(() => {
    fetchProfile();
  }, [fetchProfile]);

  const normalizeMobileComparison = (val: string) => {
    const trimmed = (val || '').trim();
    if (!trimmed) return '';
    let digits = trimmed.replace(/\D/g, '');
    if (digits.length === 12 && digits.startsWith('91')) {
      digits = digits.slice(2);
    } else if (digits.length === 11 && digits.startsWith('0')) {
      digits = digits.slice(1);
    }
    return digits;
  };

  const hasPersonalChanges = Boolean(
    profile &&
      (fullName.trim().replace(/\s+/g, ' ') !== (profile.fullName || '').trim() ||
        normalizeMobileComparison(mobile) !== normalizeMobileComparison(profile.mobile || ''))
  );

  const handleCancelPersonal = () => {
    if (!profile) return;
    setFullName(profile.fullName || '');
    setMobile(profile.mobile || '');
    setProfileError(null);
    setProfileSuccess(null);
  };

  const handleSavePersonal = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!profile || !hasPersonalChanges) return;

    setProfileError(null);
    setProfileSuccess(null);

    const cleanName = fullName.trim().replace(/\s+/g, ' ');
    if (cleanName.length < 2 || cleanName.length > 100) {
      setProfileError('Full Name must be between 2 and 100 characters.');
      return;
    }

    const trimmedMobile = mobile.trim();
    let cleanMobile = '';
    if (trimmedMobile) {
      let digits = trimmedMobile.replace(/\D/g, '');
      if (digits.length === 12 && digits.startsWith('91')) {
        digits = digits.slice(2);
      } else if (digits.length === 11 && digits.startsWith('0')) {
        digits = digits.slice(1);
      }
      if (!/^\d{10}$/.test(digits)) {
        setProfileError('Please enter a valid 10-digit mobile number.');
        return;
      }
      cleanMobile = digits;
    }

    setSavingProfile(true);
    try {
      const supabase = getSupabaseClient();
      const {
        data: { session },
      } = await supabase.auth.getSession();

      if (!session?.access_token) {
        setSessionExpired(true);
        router.replace('/login');
        return;
      }

      const res = await fetch('/api/profile', {
        method: 'PATCH',
        headers: {
          Authorization: `Bearer ${session.access_token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          fullName: cleanName,
          mobile: cleanMobile,
        }),
      });

      if (res.status === 401) {
        setSessionExpired(true);
        router.replace('/login');
        return;
      }

      const data = await res.json();

      if (!res.ok || !data.success || !data.profile) {
        setProfileError(data.error || 'Unable to update your profile. Please try again.');
        setSavingProfile(false);
        return;
      }

      setProfile(data.profile);
      setProfessional(data.professional || null);
      setFullName(data.profile.fullName || '');
      setMobile(data.profile.mobile || '');

      // Synchronize BranchContext immediately so PortalTopbar name & initials update without reload
      updateUserProfile({
        fullName: data.profile.fullName,
        mobile: data.profile.mobile || null,
      });
      await refreshBranches(true);

      setProfileSuccess('Your personal profile information has been saved.');
    } catch {
      setProfileError('Unable to update your profile. Please try again.');
    } finally {
      setSavingProfile(false);
    }
  };

  const handlePasswordSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setPasswordError(null);
    setPasswordSuccess(null);

    if (!newPassword.trim() || !confirmPassword.trim()) {
      setPasswordError('Please enter and confirm your new password.');
      return;
    }

    if (newPassword.length < 8) {
      setPasswordError('Password must be at least 8 characters long.');
      return;
    }

    if (newPassword !== confirmPassword) {
      setPasswordError('Passwords do not match. Please re-enter.');
      return;
    }

    setSavingPassword(true);
    try {
      const result = await updateUserPassword(newPassword.trim());
      if (result.error) {
        setPasswordError(result.error);
      } else {
        setNewPassword('');
        setConfirmPassword('');
        setShowNewPassword(false);
        setShowConfirmPassword(false);
        setChangingPassword(false);
        setPasswordSuccess('Your password has been updated successfully.');
      }
    } catch {
      setPasswordError('Unable to update password. Please try again.');
    } finally {
      setSavingPassword(false);
    }
  };

  const displayFullName = profile?.fullName || userProfile?.fullName || 'Clinic Member';
  const displayEmail = profile?.email || userProfile?.email || user?.email || '';
  const displayRole = profile?.role || 'Staff Member';
  const displayInitials = getInitials(displayFullName, displayEmail);
  const displayCurrentBranch = activeBranch?.name || profile?.currentBranchName || 'Main Branch';

  if (sessionExpired) {
    return (
      <div className="min-h-screen bg-[#f8fbfe] flex items-center justify-center p-6 font-sans">
        <div className="bg-white rounded-2xl border border-slate-200 p-6 max-w-md w-full text-center shadow-xs">
          <p className="text-sm font-bold text-slate-800 mb-1">Session Expired</p>
          <p className="text-xs text-slate-500">Redirecting you to login...</p>
        </div>
      </div>
    );
  }

  return (
    <PortalLayout user={user}>
      <div className="max-w-4xl mx-auto space-y-6 pb-8">
        {/* Page Title Header */}
        <div>
          <h1 className="text-2xl sm:text-[26px] font-bold text-[#0f172a] tracking-tight">
            Profile
          </h1>
          <p className="text-sm text-slate-500 mt-1">
            View your clinic identity and manage your personal account settings.
          </p>
        </div>

        {/* Loading Skeleton */}
        {loading ? (
          <div className="space-y-6" aria-busy="true" aria-label="Loading profile">
            <div className="bg-white rounded-2xl border border-slate-200/80 p-6 flex items-center gap-5 animate-pulse">
              <div className="w-16 h-16 sm:w-20 sm:h-20 rounded-full bg-slate-200 shrink-0" />
              <div className="space-y-2.5 flex-1">
                <div className="h-5 w-44 bg-slate-200 rounded-md" />
                <div className="h-4 w-24 bg-slate-100 rounded-full" />
                <div className="h-3.5 w-52 bg-slate-100 rounded-md" />
              </div>
            </div>
            <div className="bg-white rounded-2xl border border-slate-200/80 p-6 space-y-4 animate-pulse">
              <div className="h-5 w-40 bg-slate-200 rounded-md" />
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 pt-2">
                <div className="h-11 bg-slate-100 rounded-xl" />
                <div className="h-11 bg-slate-100 rounded-xl" />
                <div className="h-11 bg-slate-100 rounded-xl" />
              </div>
            </div>
            <div className="bg-white rounded-2xl border border-slate-200/80 p-6 space-y-4 animate-pulse">
              <div className="h-5 w-36 bg-slate-200 rounded-md" />
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 pt-2">
                <div className="h-14 bg-slate-100 rounded-xl" />
                <div className="h-14 bg-slate-100 rounded-xl" />
                <div className="h-14 bg-slate-100 rounded-xl" />
                <div className="h-14 bg-slate-100 rounded-xl" />
              </div>
            </div>
          </div>
        ) : loadError ? (
          <div className="bg-white rounded-2xl border border-rose-200 p-6 text-center space-y-3">
            <div className="w-10 h-10 rounded-xl bg-rose-50 text-rose-600 flex items-center justify-center mx-auto">
              <AlertTriangleIcon className="w-5 h-5" />
            </div>
            <h2 className="text-base font-bold text-slate-900">Unable to Load Profile</h2>
            <p className="text-xs text-slate-500 max-w-md mx-auto">{loadError}</p>
            <button
              type="button"
              onClick={fetchProfile}
              className="inline-flex items-center justify-center px-4 py-2 rounded-xl bg-[#009fe3] hover:bg-[#008bc7] text-white text-xs font-bold transition-colors cursor-pointer"
            >
              Retry
            </button>
          </div>
        ) : (
          <>
            {/* ============================================================== */}
            {/* A. PROFILE HEADER                                              */}
            {/* ============================================================== */}
            <section
              aria-label="Profile Header"
              className="bg-white rounded-2xl border border-slate-200/80 p-6 sm:p-7 shadow-2xs"
            >
              <div className="flex flex-col sm:flex-row sm:items-center gap-4 sm:gap-6">
                {/* Deterministic Initials Avatar (No Upload / No Image) */}
                <div
                  aria-label={`Avatar initials ${displayInitials}`}
                  className="w-16 h-16 sm:w-20 sm:h-20 rounded-full bg-[#042451] text-white text-xl sm:text-2xl font-extrabold flex items-center justify-center ring-4 ring-sky-50 shrink-0 select-none"
                >
                  {displayInitials}
                </div>

                <div className="min-w-0 flex-1 space-y-1.5">
                  <div className="flex flex-wrap items-center gap-2.5">
                    <h2
                      data-testid="profile-header-name"
                      className="text-xl sm:text-2xl font-bold text-[#0f172a] tracking-tight truncate"
                    >
                      {displayFullName}
                    </h2>
                    <span
                      data-testid="profile-header-role"
                      className="inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-semibold bg-sky-50 text-[#009fe3] border border-sky-200/70"
                    >
                      {displayRole}
                    </span>
                  </div>

                  <p
                    data-testid="profile-header-email"
                    className="text-sm text-slate-500 font-medium truncate"
                  >
                    {displayEmail}
                  </p>
                </div>
              </div>
            </section>

            {/* ============================================================== */}
            {/* B. PERSONAL INFORMATION                                        */}
            {/* ============================================================== */}
            <section
              aria-labelledby="personal-info-heading"
              className="bg-white rounded-2xl border border-slate-200/80 p-6 sm:p-7 shadow-2xs"
            >
              <div className="mb-5 pb-4 border-b border-slate-100">
                <h2
                  id="personal-info-heading"
                  className="text-base sm:text-[17px] font-semibold text-[#0f172a]"
                >
                  Personal Information
                </h2>
                <p className="text-xs sm:text-[13px] text-slate-500 mt-0.5">
                  Manage your personal account information.
                </p>
              </div>

              {profileError && (
                <div
                  role="alert"
                  className="mb-4 rounded-xl bg-rose-50 border border-rose-200 px-4 py-3 text-xs font-medium text-rose-700 flex items-center gap-2"
                >
                  <AlertTriangleIcon className="w-4 h-4 text-rose-500 shrink-0" />
                  <span>{profileError}</span>
                </div>
              )}

              {profileSuccess && (
                <div
                  role="status"
                  className="mb-4 rounded-xl bg-emerald-50 border border-emerald-200 px-4 py-3 text-xs font-medium text-emerald-700 flex items-center gap-2"
                >
                  <CheckCircleIcon className="w-4 h-4 text-emerald-600 shrink-0" />
                  <span>{profileSuccess}</span>
                </div>
              )}

              <form onSubmit={handleSavePersonal} className="space-y-5">
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-5">
                  {/* Full Name */}
                  <div>
                    <label
                      htmlFor="profile-full-name"
                      className="block text-[13px] font-medium text-slate-700 mb-1.5"
                    >
                      Full Name
                    </label>
                    <div className="relative">
                      <UserIcon className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                      <input
                        id="profile-full-name"
                        type="text"
                        value={fullName}
                        onChange={(e) => {
                          setFullName(e.target.value);
                          setProfileError(null);
                          setProfileSuccess(null);
                        }}
                        placeholder="Enter your full name"
                        maxLength={100}
                        required
                        className="w-full pl-10 pr-3.5 py-2.5 rounded-xl border border-slate-200 bg-white text-sm text-slate-900 font-medium placeholder:text-slate-400 focus:outline-none focus:border-[#009fe3] focus:ring-3 focus:ring-[#009fe3]/15 transition-all"
                      />
                    </div>
                  </div>

                  {/* Mobile Number */}
                  <div>
                    <label
                      htmlFor="profile-mobile"
                      className="block text-[13px] font-medium text-slate-700 mb-1.5"
                    >
                      Mobile Number
                    </label>
                    <div className="relative">
                      <PhoneIcon className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                      <input
                        id="profile-mobile"
                        type="tel"
                        value={mobile}
                        onChange={(e) => {
                          setMobile(e.target.value);
                          setProfileError(null);
                          setProfileSuccess(null);
                        }}
                        placeholder="+91 98765 43210"
                        maxLength={15}
                        className="w-full pl-10 pr-3.5 py-2.5 rounded-xl border border-slate-200 bg-white text-sm text-slate-900 font-medium placeholder:text-slate-400 focus:outline-none focus:border-[#009fe3] focus:ring-3 focus:ring-[#009fe3]/15 transition-all"
                      />
                    </div>
                  </div>

                  {/* Email (Read-Only Identity) */}
                  <div className="sm:col-span-2">
                    <div className="flex items-center justify-between mb-1.5">
                      <label
                        htmlFor="profile-email"
                        className="block text-[13px] font-medium text-slate-700"
                      >
                        Email
                      </label>
                      {profile?.emailVerified ? (
                        <span
                          data-testid="profile-email-verified"
                          className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-semibold bg-emerald-50 text-emerald-700 border border-emerald-200/70"
                        >
                          <CheckCircleIcon className="w-3 h-3 text-emerald-600" />
                          <span>Verified</span>
                        </span>
                      ) : (
                        <span
                          data-testid="profile-email-unverified"
                          className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-semibold bg-amber-50 text-amber-700 border border-amber-200/70"
                        >
                          <span>Not verified</span>
                        </span>
                      )}
                    </div>
                    <div className="relative">
                      <MailIcon className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                      <input
                        id="profile-email"
                        type="email"
                        value={displayEmail}
                        readOnly
                        aria-readonly="true"
                        className="w-full pl-10 pr-3.5 py-2.5 rounded-xl border border-slate-200/80 bg-slate-50 text-sm text-slate-500 font-medium cursor-not-allowed focus:outline-none"
                      />
                    </div>
                    <p className="text-[12px] text-slate-400 mt-1">
                      Your email address is your primary sign-in identity and cannot be modified here.
                    </p>
                  </div>
                </div>

                {/* Action Buttons — Only displayed when there are actual edits */}
                {hasPersonalChanges && (
                  <div className="pt-3 border-t border-slate-100 flex items-center justify-end gap-2.5">
                    <button
                      type="button"
                      onClick={handleCancelPersonal}
                      disabled={savingProfile}
                      className="px-4 py-2.5 rounded-xl border border-slate-200 bg-white hover:bg-slate-50 text-slate-700 text-xs sm:text-sm font-semibold transition-colors cursor-pointer disabled:opacity-50"
                    >
                      Cancel
                    </button>
                    <button
                      type="submit"
                      disabled={savingProfile}
                      className="px-5 py-2.5 rounded-xl bg-[#009fe3] hover:bg-[#008bc7] text-white text-xs sm:text-sm font-semibold transition-colors cursor-pointer disabled:opacity-60"
                    >
                      {savingProfile ? 'Saving...' : 'Save Changes'}
                    </button>
                  </div>
                )}
              </form>
            </section>

            {/* ============================================================== */}
            {/* C. WORK INFORMATION (Read-Only)                                */}
            {/* ============================================================== */}
            <section
              aria-labelledby="work-info-heading"
              className="bg-white rounded-2xl border border-slate-200/80 p-6 sm:p-7 shadow-2xs"
            >
              <div className="mb-5 pb-4 border-b border-slate-100">
                <h2
                  id="work-info-heading"
                  className="text-base sm:text-[17px] font-semibold text-[#0f172a]"
                >
                  Work Information
                </h2>
                <p className="text-xs sm:text-[13px] text-slate-500 mt-0.5">
                  Your role and clinic access.
                </p>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div className="p-4 rounded-xl bg-slate-50/70 border border-slate-200/60">
                  <div className="flex items-center gap-2 text-[12px] font-medium text-slate-500 mb-1">
                    <ShieldCheckIcon className="w-3.5 h-3.5 text-[#009fe3]" />
                    <span>Role</span>
                  </div>
                  <p
                    data-testid="work-role"
                    className="text-sm font-semibold text-slate-900"
                  >
                    {displayRole}
                  </p>
                </div>

                <div className="p-4 rounded-xl bg-slate-50/70 border border-slate-200/60">
                  <div className="flex items-center gap-2 text-[12px] font-medium text-slate-500 mb-1">
                    <BuildingIcon className="w-3.5 h-3.5 text-[#009fe3]" />
                    <span>Organization</span>
                  </div>
                  <p
                    data-testid="work-organization"
                    className="text-sm font-semibold text-slate-900 truncate"
                  >
                    {profile?.organizationName || 'Healthiva Clinic'}
                  </p>
                </div>

                <div className="p-4 rounded-xl bg-slate-50/70 border border-slate-200/60">
                  <div className="flex items-center gap-2 text-[12px] font-medium text-slate-500 mb-1">
                    <BuildingIcon className="w-3.5 h-3.5 text-[#009fe3]" />
                    <span>Current Branch</span>
                  </div>
                  <p
                    data-testid="work-current-branch"
                    className="text-sm font-semibold text-slate-900 truncate"
                  >
                    {displayCurrentBranch}
                  </p>
                </div>

                <div className="p-4 rounded-xl bg-slate-50/70 border border-slate-200/60">
                  <div className="flex items-center gap-2 text-[12px] font-medium text-slate-500 mb-1">
                    <ClockIcon className="w-3.5 h-3.5 text-[#009fe3]" />
                    <span>Member Since</span>
                  </div>
                  <p
                    data-testid="work-member-since"
                    className="text-sm font-semibold text-slate-900"
                  >
                    {profile?.memberSince || '—'}
                  </p>
                </div>

                <div className="p-4 rounded-xl bg-slate-50/70 border border-slate-200/60 sm:col-span-2">
                  <div className="flex items-center gap-2 text-[12px] font-medium text-slate-500 mb-1">
                    <BuildingIcon className="w-3.5 h-3.5 text-[#009fe3]" />
                    <span>Branch Access</span>
                  </div>
                  <p
                    data-testid="work-branch-access"
                    className="text-sm font-semibold text-slate-900"
                  >
                    {profile?.branchAccess || 'All authorized branches'}
                  </p>
                </div>
              </div>
            </section>

            {/* ============================================================== */}
            {/* D. PROFESSIONAL INFORMATION (Doctor Only — Read-Only)          */}
            {/* ============================================================== */}
            {professional && (
              <section
                aria-labelledby="professional-info-heading"
                data-testid="professional-info-section"
                className="bg-white rounded-2xl border border-slate-200/80 p-6 sm:p-7 shadow-2xs"
              >
                <div className="mb-5 pb-4 border-b border-slate-100">
                  <h2
                    id="professional-info-heading"
                    className="text-base sm:text-[17px] font-semibold text-[#0f172a]"
                  >
                    Professional Information
                  </h2>
                  <p className="text-xs sm:text-[13px] text-slate-500 mt-0.5">
                    Your clinical specialty and medical council registration details.
                  </p>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                  <div className="p-4 rounded-xl bg-slate-50/70 border border-slate-200/60">
                    <div className="flex items-center gap-2 text-[12px] font-medium text-slate-500 mb-1">
                      <StethoscopeIcon className="w-3.5 h-3.5 text-[#009fe3]" />
                      <span>Specialty</span>
                    </div>
                    <p
                      data-testid="professional-specialty"
                      className="text-sm font-semibold text-slate-900"
                    >
                      {professional.specialty || 'General Physician'}
                    </p>
                  </div>

                  <div className="p-4 rounded-xl bg-slate-50/70 border border-slate-200/60">
                    <div className="flex items-center gap-2 text-[12px] font-medium text-slate-500 mb-1">
                      <ShieldCheckIcon className="w-3.5 h-3.5 text-[#009fe3]" />
                      <span>Medical Registration Number</span>
                    </div>
                    <p
                      data-testid="professional-reg-no"
                      className="text-sm font-semibold text-slate-900"
                    >
                      {professional.doctorRegNo || 'Not registered'}
                    </p>
                  </div>
                </div>
              </section>
            )}

            {/* ============================================================== */}
            {/* E. SECURITY                                                    */}
            {/* ============================================================== */}
            <section
              aria-labelledby="security-heading"
              className="bg-white rounded-2xl border border-slate-200/80 p-6 sm:p-7 shadow-2xs"
            >
              <div className="mb-5 pb-4 border-b border-slate-100">
                <h2
                  id="security-heading"
                  className="text-base sm:text-[17px] font-semibold text-[#0f172a]"
                >
                  Security
                </h2>
                <p className="text-xs sm:text-[13px] text-slate-500 mt-0.5">
                  Manage your account password and security status.
                </p>
              </div>

              {passwordError && (
                <div
                  role="alert"
                  className="mb-4 rounded-xl bg-rose-50 border border-rose-200 px-4 py-3 text-xs font-medium text-rose-700 flex items-center gap-2"
                >
                  <AlertTriangleIcon className="w-4 h-4 text-rose-500 shrink-0" />
                  <span>{passwordError}</span>
                </div>
              )}

              {passwordSuccess && (
                <div
                  role="status"
                  className="mb-4 rounded-xl bg-emerald-50 border border-emerald-200 px-4 py-3 text-xs font-medium text-emerald-700 flex items-center gap-2"
                >
                  <CheckCircleIcon className="w-4 h-4 text-emerald-600 shrink-0" />
                  <span>{passwordSuccess}</span>
                </div>
              )}

              <div className="space-y-4">
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 p-4 rounded-xl bg-slate-50/70 border border-slate-200/60">
                  <div className="space-y-1">
                    <div className="flex items-center gap-2 text-[13px] font-semibold text-slate-800">
                      <LockIcon className="w-4 h-4 text-[#009fe3]" />
                      <span>Password</span>
                    </div>
                    <p className="text-sm font-bold tracking-widest text-slate-500 select-none">
                      ••••••••••
                    </p>
                  </div>

                  {!changingPassword && (
                    <button
                      type="button"
                      onClick={() => {
                        setChangingPassword(true);
                        setPasswordError(null);
                        setPasswordSuccess(null);
                      }}
                      className="self-start sm:self-center px-4 py-2 rounded-xl border border-slate-200 bg-white hover:bg-slate-50 text-slate-800 text-xs sm:text-sm font-semibold transition-colors cursor-pointer"
                    >
                      Change Password
                    </button>
                  )}
                </div>

                {changingPassword && (
                  <form
                    onSubmit={handlePasswordSubmit}
                    className="p-4 sm:p-5 rounded-xl border border-slate-200 bg-slate-50/40 space-y-4"
                  >
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                      <div>
                        <label
                          htmlFor="profile-new-password"
                          className="block text-[13px] font-medium text-slate-700 mb-1.5"
                        >
                          New Password (min 8 chars)
                        </label>
                        <div className="relative">
                          <input
                            id="profile-new-password"
                            type={showNewPassword ? 'text' : 'password'}
                            value={newPassword}
                            onChange={(e) => setNewPassword(e.target.value)}
                            placeholder="••••••••"
                            required
                            minLength={8}
                            className="w-full px-3.5 py-2.5 pr-10 rounded-xl border border-slate-200 bg-white text-sm text-slate-900 font-medium placeholder:text-slate-400 focus:outline-none focus:border-[#009fe3] focus:ring-3 focus:ring-[#009fe3]/15 transition-all"
                          />
                          <button
                            type="button"
                            onClick={() => setShowNewPassword(!showNewPassword)}
                            aria-label={showNewPassword ? 'Hide new password' : 'Show new password'}
                            className="absolute right-3 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600 p-1 cursor-pointer"
                          >
                            {showNewPassword ? (
                              <EyeOffIcon className="w-4 h-4" />
                            ) : (
                              <EyeIcon className="w-4 h-4" />
                            )}
                          </button>
                        </div>
                      </div>

                      <div>
                        <label
                          htmlFor="profile-confirm-password"
                          className="block text-[13px] font-medium text-slate-700 mb-1.5"
                        >
                          Confirm New Password
                        </label>
                        <div className="relative">
                          <input
                            id="profile-confirm-password"
                            type={showConfirmPassword ? 'text' : 'password'}
                            value={confirmPassword}
                            onChange={(e) => setConfirmPassword(e.target.value)}
                            placeholder="••••••••"
                            required
                            minLength={8}
                            className="w-full px-3.5 py-2.5 pr-10 rounded-xl border border-slate-200 bg-white text-sm text-slate-900 font-medium placeholder:text-slate-400 focus:outline-none focus:border-[#009fe3] focus:ring-3 focus:ring-[#009fe3]/15 transition-all"
                          />
                          <button
                            type="button"
                            onClick={() => setShowConfirmPassword(!showConfirmPassword)}
                            aria-label={
                              showConfirmPassword ? 'Hide confirm password' : 'Show confirm password'
                            }
                            className="absolute right-3 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600 p-1 cursor-pointer"
                          >
                            {showConfirmPassword ? (
                              <EyeOffIcon className="w-4 h-4" />
                            ) : (
                              <EyeIcon className="w-4 h-4" />
                            )}
                          </button>
                        </div>
                      </div>
                    </div>

                    <div className="flex items-center justify-end gap-2.5 pt-2">
                      <button
                        type="button"
                        onClick={() => {
                          setChangingPassword(false);
                          setNewPassword('');
                          setConfirmPassword('');
                          setPasswordError(null);
                        }}
                        disabled={savingPassword}
                        className="px-4 py-2 rounded-xl border border-slate-200 bg-white hover:bg-slate-50 text-slate-700 text-xs sm:text-sm font-semibold transition-colors cursor-pointer disabled:opacity-50"
                      >
                        Cancel
                      </button>
                      <button
                        type="submit"
                        disabled={savingPassword}
                        className="px-5 py-2 rounded-xl bg-[#009fe3] hover:bg-[#008bc7] text-white text-xs sm:text-sm font-semibold transition-colors cursor-pointer disabled:opacity-60"
                      >
                        {savingPassword ? 'Updating password...' : 'Update Password'}
                      </button>
                    </div>
                  </form>
                )}

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 pt-1">
                  <div className="p-4 rounded-xl bg-slate-50/70 border border-slate-200/60 flex items-center justify-between">
                    <span className="text-[13px] font-medium text-slate-600">
                      Email Verification
                    </span>
                    <span className="text-xs font-semibold text-emerald-700 bg-emerald-50 border border-emerald-200/70 px-2.5 py-0.5 rounded-full">
                      {profile?.emailVerified ? 'Verified' : 'Not verified'}
                    </span>
                  </div>

                  <div className="p-4 rounded-xl bg-slate-50/70 border border-slate-200/60 flex items-center justify-between">
                    <span className="text-[13px] font-medium text-slate-600">
                      Account Status
                    </span>
                    <span className="text-xs font-semibold text-emerald-700 bg-emerald-50 border border-emerald-200/70 px-2.5 py-0.5 rounded-full">
                      {profile?.accountStatus || 'Active'}
                    </span>
                  </div>
                </div>
              </div>
            </section>
          </>
        )}
      </div>
    </PortalLayout>
  );
}
