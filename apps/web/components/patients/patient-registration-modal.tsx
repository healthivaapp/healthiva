'use client';

import React, { useState, useEffect, useCallback, useRef } from 'react';
import {
  XIcon,
  UserPlusIcon,
  PhoneIcon,
  MailIcon,
  MapPinIcon,
  CalendarIcon,
  UserIcon,
  RefreshCwIcon,
  AlertCircleIcon,
  CheckCircle2Icon,
} from '../icons';
import { getSupabaseClient } from '@healthiva/supabase';
import { useBranch } from '../../context/branch-context';
import { DynamicFormRenderer } from '../forms/dynamic-form-renderer';
import { ResolvedFieldSchema } from '@/lib/services/form-service';
import { useModalScrollLock } from '@/lib/hooks/use-modal-scroll-lock';

export interface PatientRegistrationModalProps {
  isOpen: boolean;
  onClose: () => void;
  onSuccess?: (patient: any) => void;
  prefillMobile?: string;
  prefillFullName?: string;
}

export function PatientRegistrationModal({
  isOpen,
  onClose,
  onSuccess,
  prefillMobile = '',
  prefillFullName = '',
}: PatientRegistrationModalProps) {
  const { activeBranch, entitlements, hasPermission, isOwner } = useBranch();
  const isWriteLocked = Boolean(entitlements?.isWriteLocked);
  const canRegister = Boolean(isOwner || hasPermission('patient.register'));

  // Global background scroll lock
  useModalScrollLock(isOpen);

  const [form, setForm] = useState({
    full_name: prefillFullName,
    mobile: prefillMobile,
    email: '',
    gender: 'male',
    date_of_birth: '',
    address: '',
  });

  const [customFieldValues, setCustomFieldValues] = useState<Record<string, any>>({});
  const [customFieldErrors, setCustomFieldErrors] = useState<Record<string, string>>({});
  const [activeSchema, setActiveSchema] = useState<ResolvedFieldSchema[]>([]);
  const [schemaLoading, setSchemaLoading] = useState<boolean>(false);

  const [submitting, setSubmitting] = useState<boolean>(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [successResult, setSuccessResult] = useState<any | null>(null);

  const schemaCacheRef = useRef<Record<string, ResolvedFieldSchema[]>>({});

  // Sync prefill values whenever modal opens or props change
  useEffect(() => {
    if (isOpen) {
      let cleanMobile = prefillMobile ? prefillMobile.replace(/\D/g, '') : '';
      if (cleanMobile.length === 12 && cleanMobile.startsWith('91')) {
        cleanMobile = cleanMobile.slice(2);
      } else if (cleanMobile.length === 11 && cleanMobile.startsWith('0')) {
        cleanMobile = cleanMobile.slice(1);
      }
      cleanMobile = cleanMobile.slice(0, 10);

      setForm({
        full_name: prefillFullName || '',
        mobile: cleanMobile,
        email: '',
        gender: 'male',
        date_of_birth: '',
        address: '',
      });
      setCustomFieldValues({});
      setCustomFieldErrors({});
      setErrorMessage(null);
      setSuccessResult(null);
    }
  }, [isOpen, prefillMobile, prefillFullName]);

  // Load published patient form schema on demand
  const loadPatientSchema = useCallback(async () => {
    if (!activeBranch?.id) return;
    const cacheKey = `patient:${activeBranch.id}`;
    if (schemaCacheRef.current[cacheKey]) {
      setActiveSchema(schemaCacheRef.current[cacheKey]);
      return;
    }

    setSchemaLoading(true);
    try {
      const supabase = getSupabaseClient();
      const {
        data: { session },
      } = await supabase.auth.getSession();
      const token = session?.access_token;
      if (!token) return;

      const params = new URLSearchParams({
        clinic_id: activeBranch.id,
        mode: 'form_schema',
        entity_type: 'patient',
      });

      const res = await fetch(`/api/reception/dashboard?${params.toString()}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      const payload = await res.json();
      if (payload.success && Array.isArray(payload.data?.schema)) {
        schemaCacheRef.current[cacheKey] = payload.data.schema;
        setActiveSchema(payload.data.schema);
      } else {
        setActiveSchema([]);
      }
    } catch {
      setActiveSchema([]);
    } finally {
      setSchemaLoading(false);
    }
  }, [activeBranch?.id]);

  useEffect(() => {
    if (isOpen) {
      loadPatientSchema();
    }
  }, [isOpen, loadPatientSchema]);

  if (!isOpen) return null;

  const isMobileValid =
    !form.mobile || (form.mobile.length === 10 && /^[6-9]\d{9}$/.test(form.mobile));

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeBranch?.id || isWriteLocked || !canRegister) return;

    setErrorMessage(null);
    setCustomFieldErrors({});

    const fullNameTrim = form.full_name.trim();
    if (!fullNameTrim) {
      setErrorMessage('Patient full name is required.');
      return;
    }

    if (form.mobile && !/^[6-9]\d{9}$/.test(form.mobile)) {
      setErrorMessage('Please enter a valid 10-digit Indian mobile number starting with 6, 7, 8, or 9.');
      return;
    }

    if (form.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(form.email.trim())) {
      setErrorMessage('Please enter a valid email address.');
      return;
    }

    setSubmitting(true);
    try {
      const supabase = getSupabaseClient();
      const {
        data: { session },
      } = await supabase.auth.getSession();
      const token = session?.access_token;
      if (!token) {
        setErrorMessage('Authentication session expired. Please sign in again.');
        setSubmitting(false);
        return;
      }

      const res = await fetch('/api/reception/dashboard', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          action: 'create_patient',
          clinic_id: activeBranch.id,
          full_name: fullNameTrim,
          mobile: form.mobile ? form.mobile.trim() : null,
          email: form.email ? form.email.trim().toLowerCase() : null,
          gender: form.gender,
          date_of_birth: form.date_of_birth || null,
          address: form.address ? form.address.trim() : null,
          custom_fields: customFieldValues,
        }),
      });

      const payload = await res.json();
      if (!res.ok || !payload.success) {
        if (payload.fieldErrors) {
          setCustomFieldErrors(payload.fieldErrors);
        }
        setErrorMessage(payload.error || 'Failed to register patient. Please check your inputs.');
        return;
      }

      const createdPt = payload.data;
      setSuccessResult(createdPt);
      if (onSuccess) {
        onSuccess(createdPt);
      }
    } catch {
      setErrorMessage('Network or server error while registering patient. Please try again.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-4 bg-slate-900/60 backdrop-blur-xs animate-in fade-in duration-150"
      data-testid="patient-registration-modal"
      onClick={(e) => {
        if (e.target === e.currentTarget && !submitting) onClose();
      }}
    >
      <div className="relative w-full max-w-3xl lg:max-w-4xl bg-white rounded-3xl border border-slate-200/90 shadow-2xl flex flex-col h-[90vh] max-h-[720px] overflow-hidden">
        {/* Header */}
        <div className="px-6 py-4 border-b border-slate-100 flex items-center justify-between bg-gradient-to-r from-sky-50/60 via-white to-white shrink-0">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-2xl bg-[#009fe3]/10 text-[#009fe3] flex items-center justify-center shrink-0">
              <UserPlusIcon className="w-5 h-5" />
            </div>
            <div>
              <h3 className="text-base font-extrabold text-slate-900 tracking-tight">
                Register New Patient
              </h3>
              <p className="text-xs text-slate-500 font-medium">
                Registered At: <span className="font-bold text-slate-700">{activeBranch?.name || 'Main Branch'}</span>
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-2 rounded-xl text-slate-400 hover:text-slate-700 hover:bg-slate-100 transition-colors cursor-pointer"
            title="Close"
          >
            <XIcon className="w-5 h-5" />
          </button>
        </div>

        {/* Content Body */}
        <div className="p-6 overflow-y-auto flex-1">
          {successResult ? (
            /* Success View */
            <div className="py-8 px-4 text-center max-w-md mx-auto">
              <div className="w-14 h-14 rounded-2xl bg-emerald-100 text-emerald-600 flex items-center justify-center mx-auto mb-4">
                <CheckCircle2Icon className="w-8 h-8" />
              </div>
              <h4 className="text-lg font-black text-slate-900 mb-1">
                Patient Registered Successfully!
              </h4>
              <p className="text-xs text-slate-500 mb-4">
                A permanent healthcare record has been created with organization-wide visibility.
              </p>

              <div className="p-4 rounded-2xl bg-sky-50 border border-sky-200/80 mb-6 text-left space-y-2">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-bold text-slate-500">Patient Code:</span>
                  <span className="px-2.5 py-1 rounded-lg bg-white border border-sky-300 text-[#009fe3] font-mono text-sm font-black shadow-2xs">
                    {successResult.patient_code}
                  </span>
                </div>
                <div className="flex items-center justify-between">
                  <span className="text-xs font-bold text-slate-500">Full Name:</span>
                  <span className="text-xs font-extrabold text-slate-900">{successResult.full_name}</span>
                </div>
                {successResult.mobile && (
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-bold text-slate-500">Mobile Number:</span>
                    <span className="text-xs font-semibold text-slate-700 font-mono">{successResult.mobile}</span>
                  </div>
                )}
              </div>

              <div className="flex items-center justify-center gap-3">
                <button
                  type="button"
                  onClick={() => {
                    setSuccessResult(null);
                    setForm({
                      full_name: '',
                      mobile: '',
                      email: '',
                      gender: 'male',
                      date_of_birth: '',
                      address: '',
                    });
                    setCustomFieldValues({});
                  }}
                  className="px-4 py-2.5 rounded-xl border border-slate-200 text-xs font-bold text-slate-700 hover:bg-slate-50 transition-colors cursor-pointer"
                >
                  + Register Another Patient
                </button>
                <button
                  type="button"
                  onClick={onClose}
                  className="px-5 py-2.5 rounded-xl bg-[#009fe3] hover:bg-[#008bc7] text-white text-xs font-bold transition-colors cursor-pointer shadow-xs"
                >
                  Done
                </button>
              </div>
            </div>
          ) : (
            /* Registration Form */
            <form id="patient-registration-form" onSubmit={handleSubmit} className="space-y-6">
              {errorMessage && (
                <div className="p-3.5 rounded-2xl bg-rose-50 border border-rose-200 text-rose-700 text-xs font-bold flex items-start gap-2.5">
                  <AlertCircleIcon className="w-4 h-4 shrink-0 mt-0.5" />
                  <span>{errorMessage}</span>
                </div>
              )}

              {isWriteLocked && (
                <div className="p-3.5 rounded-2xl bg-amber-50 border border-amber-200 text-amber-800 text-xs font-bold flex items-start gap-2.5">
                  <AlertCircleIcon className="w-4 h-4 shrink-0 mt-0.5" />
                  <span>Workspace is currently in Read-Only mode. New patient registrations are suspended until subscription is updated.</span>
                </div>
              )}

              {/* 2-Column Desktop Grid Layout */}
              <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
                {/* Column 1: Personal Information */}
                <div className="space-y-4">
                  <div className="flex items-center gap-2 pb-2 border-b border-slate-100">
                    <UserIcon className="w-4 h-4 text-[#009fe3]" />
                    <h4 className="text-xs font-extrabold text-slate-900 uppercase tracking-wider">
                      Personal Information
                    </h4>
                  </div>

                  <div>
                    <label className="block text-xs font-bold text-slate-700 mb-1">
                      Full Name <span className="text-rose-500">*</span>
                    </label>
                    <input
                      type="text"
                      required
                      value={form.full_name}
                      onChange={(e) => setForm({ ...form, full_name: e.target.value })}
                      placeholder="e.g. Ramesh Patel"
                      className="w-full px-3.5 py-2.5 rounded-xl border border-slate-200 text-xs font-medium focus:outline-hidden focus:border-[#009fe3] transition-colors"
                      disabled={submitting || isWriteLocked}
                    />
                  </div>

                  <div className="grid grid-cols-2 gap-3">
                    <div>
                      <label className="block text-xs font-bold text-slate-700 mb-1">
                        Gender
                      </label>
                      <select
                        value={form.gender}
                        onChange={(e) => setForm({ ...form, gender: e.target.value })}
                        className="w-full px-3 py-2.5 rounded-xl border border-slate-200 text-xs font-medium focus:outline-hidden focus:border-[#009fe3] transition-colors bg-white cursor-pointer"
                        disabled={submitting || isWriteLocked}
                      >
                        <option value="male">Male</option>
                        <option value="female">Female</option>
                        <option value="other">Other</option>
                      </select>
                    </div>

                    <div>
                      <label className="block text-xs font-bold text-slate-700 mb-1">
                        Date of Birth
                      </label>
                      <input
                        type="date"
                        value={form.date_of_birth}
                        onChange={(e) => setForm({ ...form, date_of_birth: e.target.value })}
                        className="w-full px-3 py-2.5 rounded-xl border border-slate-200 text-xs font-medium focus:outline-hidden focus:border-[#009fe3] transition-colors"
                        disabled={submitting || isWriteLocked}
                      />
                    </div>
                  </div>
                </div>

                {/* Column 2: Contact Information */}
                <div className="space-y-4">
                  <div className="flex items-center gap-2 pb-2 border-b border-slate-100">
                    <PhoneIcon className="w-4 h-4 text-[#009fe3]" />
                    <h4 className="text-xs font-extrabold text-slate-900 uppercase tracking-wider">
                      Contact Information
                    </h4>
                  </div>

                  <div>
                    <div className="flex items-center justify-between mb-1">
                      <label className="block text-xs font-bold text-slate-700">
                        Mobile Number <span className="text-slate-400 font-normal">(10 digits)</span>
                      </label>
                      <span className="text-[10px] font-semibold text-slate-400 font-mono">
                        {form.mobile.length}/10
                      </span>
                    </div>
                    <div className="relative">
                      <input
                        type="tel"
                        maxLength={10}
                        value={form.mobile}
                        onChange={(e) => {
                          const val = e.target.value.replace(/\D/g, '').slice(0, 10);
                          setForm({ ...form, mobile: val });
                        }}
                        placeholder="10-digit mobile (e.g. 9876543210)"
                        className={`w-full px-3.5 py-2.5 rounded-xl border text-xs font-mono font-medium focus:outline-hidden transition-colors ${
                          form.mobile.length === 10
                            ? /^[6-9]\d{9}$/.test(form.mobile)
                              ? 'border-emerald-400 bg-emerald-50/20 focus:border-emerald-500'
                              : 'border-rose-300 bg-rose-50/20 focus:border-rose-400'
                            : 'border-slate-200 focus:border-[#009fe3]'
                        }`}
                        disabled={submitting || isWriteLocked}
                      />
                    </div>

                    {form.mobile ? (
                      form.mobile.length === 10 ? (
                        /^[6-9]\d{9}$/.test(form.mobile) ? (
                          <p className="text-[10px] text-emerald-600 font-bold mt-1 flex items-center gap-1">
                            ✓ Valid Indian 10-digit mobile number
                          </p>
                        ) : (
                          <p className="text-[10px] text-rose-600 font-bold mt-1 flex items-center gap-1">
                            ⚠ Indian mobile numbers must start with 6, 7, 8, or 9
                          </p>
                        )
                      ) : (
                        <p className="text-[10px] text-amber-600 font-medium mt-1">
                          Enter remaining {10 - form.mobile.length} digit{10 - form.mobile.length > 1 ? 's' : ''}
                        </p>
                      )
                    ) : (
                      <p className="text-[10px] text-slate-400 font-medium mt-1">
                        Indian 10-digit number without +91 or leading 0. Multiple family members may share one number.
                      </p>
                    )}
                  </div>

                  <div>
                    <label className="block text-xs font-bold text-slate-700 mb-1">
                      Email Address <span className="text-slate-400 font-normal">(Optional)</span>
                    </label>
                    <input
                      type="email"
                      value={form.email}
                      onChange={(e) => setForm({ ...form, email: e.target.value })}
                      placeholder="e.g. ramesh.patel@gmail.com"
                      className="w-full px-3.5 py-2.5 rounded-xl border border-slate-200 text-xs font-medium focus:outline-hidden focus:border-[#009fe3] transition-colors"
                      disabled={submitting || isWriteLocked}
                    />
                  </div>

                  <div>
                    <label className="block text-xs font-bold text-slate-700 mb-1">
                      Residential Address <span className="text-slate-400 font-normal">(Optional)</span>
                    </label>
                    <textarea
                      rows={2}
                      value={form.address}
                      onChange={(e) => setForm({ ...form, address: e.target.value })}
                      placeholder="e.g. Flat 302, Gokul Residency, Ring Road, Surat"
                      className="w-full px-3.5 py-2 rounded-xl border border-slate-200 text-xs font-medium focus:outline-hidden focus:border-[#009fe3] transition-colors resize-none"
                      disabled={submitting || isWriteLocked}
                    />
                  </div>
                </div>
              </div>

              {/* Clinic Additional Patient Information Section */}
              {activeSchema.length > 0 && (
                <div className="pt-4 border-t border-slate-100">
                  <div className="flex items-center justify-between mb-3">
                    <div className="flex items-center gap-2">
                      <span className="w-2 h-2 rounded-full bg-[#009fe3]" />
                      <h4 className="text-xs font-extrabold text-slate-900 uppercase tracking-wider">
                        Additional Patient Information
                      </h4>
                    </div>
                    <span className="text-[11px] text-slate-400 font-medium">Clinic-specific information</span>
                  </div>
                  <DynamicFormRenderer
                    schema={activeSchema}
                    values={customFieldValues}
                    onChange={(fieldKey, value) =>
                      setCustomFieldValues((prev) => ({ ...prev, [fieldKey]: value }))
                    }
                    errors={customFieldErrors}
                    disabled={submitting || isWriteLocked}
                  />
                </div>
              )}
            </form>
          )}
        </div>

        {/* Footer Actions */}
        {!successResult && (
          <div className="px-6 py-4 border-t border-slate-100 bg-slate-50/70 flex items-center justify-between shrink-0">
            <div className="text-[11px] text-slate-400 font-medium">
              Patient code <span className="font-mono font-bold text-slate-600">(PT-XXXXXX)</span> will be generated automatically.
            </div>

            <div className="flex items-center gap-2.5">
              <button
                type="button"
                onClick={onClose}
                disabled={submitting}
                className="px-4 py-2.5 rounded-xl border border-slate-200 hover:bg-slate-100 text-slate-600 text-xs font-bold transition-colors cursor-pointer disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                type="submit"
                form="patient-registration-form"
                disabled={submitting || !form.full_name.trim() || !isMobileValid || isWriteLocked || !canRegister}
                className="inline-flex items-center gap-2 px-5 py-2.5 rounded-xl bg-[#009fe3] hover:bg-[#008bc7] text-white text-xs font-bold transition-colors cursor-pointer disabled:bg-slate-100 disabled:text-slate-400 shadow-xs"
              >
                {submitting ? (
                  <>
                    <RefreshCwIcon className="w-3.5 h-3.5 animate-spin" />
                    <span>Registering Patient...</span>
                  </>
                ) : (
                  <>
                    <UserPlusIcon className="w-3.5 h-3.5" />
                    <span>Register Patient</span>
                  </>
                )}
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
