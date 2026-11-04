'use client';

import React, { useState, useEffect } from 'react';
import NextLink from 'next/link';
import { SettingsLayout } from '../../../components/settings-layout';
import { getSession } from '@healthiva/supabase';
import {
  FileTextIcon,
  StethoscopeIcon,
  BoxesIcon,
  PlusIcon,
  TrashIcon,
  CheckIcon,
  BuildingIcon,
  CheckCircleIcon,
  AlertTriangleIcon,
  XIcon,
} from '../../../components/icons';
import { isReservedKeyCollision } from '@/lib/validation/custom-fields';

export default function DynamicFieldsSettingsPage() {
  const [session, setSession] = useState<any>(null);
  const [entityType, setEntityType] = useState<'patient' | 'appointment' | 'encounter'>('patient');

  // Loading & Form State
  const [loading, setLoading] = useState(true);
  const [publishing, setPublishing] = useState(false);
  const [formDef, setFormDef] = useState<any>(null);
  const [fields, setFields] = useState<any[]>([]);
  const [branchOverrides, setBranchOverrides] = useState<any[]>([]);
  const [clinics, setClinics] = useState<any[]>([]);
  const [quota, setQuota] = useState<any>({ used: 0, maxAllowed: 15, planCode: 'growth' });
  const [message, setMessage] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  // Add / Edit Modal State
  const [showModal, setShowModal] = useState(false);
  const [editingField, setEditingField] = useState<any>(null);

  // In-App Archive Confirmation Modal State
  const [fieldToArchive, setFieldToArchive] = useState<any>(null);
  const [archiving, setArchiving] = useState(false);

  // In-App Publish Result Modal State
  const [publishModal, setPublishModal] = useState<{
    isOpen: boolean;
    success: boolean;
    versionNumber?: number;
    title?: string;
    message?: string;
  } | null>(null);

  // Modal Form Fields
  const [fieldKey, setFieldKey] = useState('');
  const [label, setLabel] = useState('');
  const [fieldType, setFieldType] = useState('text');
  const [widgetType, setWidgetType] = useState('default');
  const [placeholder, setPlaceholder] = useState('');
  const [description, setDescription] = useState('');
  const [isRequired, setIsRequired] = useState(false);
  const [options, setOptions] = useState<Array<{ id: string; label: string }>>([]);
  const [newOptLabel, setNewOptLabel] = useState('');

  // Branch Override Drawer State
  const [showBranchDrawer, setShowBranchDrawer] = useState(false);
  const [selectedClinicId, setSelectedClinicId] = useState<string>('');
  const [selectedFieldForOverride, setSelectedFieldForOverride] = useState<any>(null);
  const [overrideHidden, setOverrideHidden] = useState(false);
  const [overrideRequired, setOverrideRequired] = useState<boolean | null>(null);
  const [overrideLabel, setOverrideLabel] = useState('');

  useEffect(() => {
    async function init() {
      const sess = await getSession();
      setSession(sess);
    }
    init();
  }, []);

  useEffect(() => {
    fetchFormData(entityType);
  }, [entityType, session]);

  async function fetchFormData(type: string) {
    if (!session?.access_token) return;
    setLoading(true);
    setMessage(null);

    try {
      const res = await fetch(`/api/forms?entity_type=${type}`, {
        headers: { Authorization: `Bearer ${session.access_token}` },
      });
      const data = await res.json();

      if (data.success) {
        setFormDef(data.formDefinition);
        setFields(data.fields || []);
        setBranchOverrides(data.branchOverrides || []);
        setClinics(data.clinics || []);
        setQuota(data.quota || {});
        if (data.clinics?.length > 0 && !selectedClinicId) {
          setSelectedClinicId(data.clinics[0].id);
        }
      } else {
        setMessage({ type: 'error', text: data.error || 'Failed to load form definitions.' });
      }
    } catch {
      setMessage({ type: 'error', text: 'Error connecting to server.' });
    } finally {
      setLoading(false);
    }
  }

  function openCreateModal() {
    setEditingField(null);
    setFieldKey('');
    setLabel('');
    setFieldType('text');
    setWidgetType('default');
    setPlaceholder('');
    setDescription('');
    setIsRequired(false);
    setOptions([]);
    setNewOptLabel('');
    setShowModal(true);
  }

  function openEditModal(field: any) {
    setEditingField(field);
    setFieldKey(field.field_key);
    setLabel(field.label);
    setFieldType(field.field_type);
    setWidgetType(field.widget_type || 'default');
    setPlaceholder(field.placeholder || '');
    setDescription(field.description || '');
    setIsRequired(field.is_required);
    setOptions(field.options || []);
    setNewOptLabel('');
    setShowModal(true);
  }

  function addOptionItem() {
    if (!newOptLabel.trim()) return;
    const optId = `opt_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`;
    setOptions([...options, { id: optId, label: newOptLabel.trim() }]);
    setNewOptLabel('');
  }

  function removeOptionItem(id: string) {
    setOptions(options.filter((o) => o.id !== id));
  }

  async function handleSaveField(e: React.FormEvent) {
    e.preventDefault();
    if (!session?.access_token || !formDef) return;

    if (!fieldKey.trim() || !label.trim()) {
      setMessage({ type: 'error', text: 'Field key and Label are required.' });
      return;
    }

    if (isReservedKeyCollision(fieldKey)) {
      setMessage({ type: 'error', text: `Field key '${fieldKey}' collides with a reserved system column name.` });
      return;
    }

    try {
      const res = await fetch('/api/forms', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${session.access_token}`,
        },
        body: JSON.stringify({
          form_definition_id: formDef.id,
          field_id: editingField?.id,
          field_key: fieldKey.trim().toLowerCase().replace(/\s+/g, '_'),
          label: label.trim(),
          description,
          field_type: fieldType,
          widget_type: widgetType,
          placeholder,
          is_required: isRequired,
          options,
          display_order: editingField ? editingField.display_order : fields.length + 1,
        }),
      });

      const data = await res.json();
      if (data.success) {
        setMessage({ type: 'success', text: `Field '${label}' saved successfully as Draft.` });
        setShowModal(false);
        fetchFormData(entityType);
      } else {
        setMessage({ type: 'error', text: data.error || 'Failed to save field.' });
      }
    } catch {
      setMessage({ type: 'error', text: 'Server error saving field.' });
    }
  }

  // Confirm Archive Custom Field API call
  async function confirmArchiveField() {
    if (!session?.access_token || !fieldToArchive) return;
    setArchiving(true);

    try {
      const res = await fetch(`/api/forms?field_id=${fieldToArchive.id}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${session.access_token}` },
      });
      const data = await res.json();
      if (data.success) {
        setMessage({ type: 'success', text: `Field '${fieldToArchive.label}' archived successfully.` });
        setFieldToArchive(null);
        fetchFormData(entityType);
      } else {
        setMessage({ type: 'error', text: data.error || 'Failed to archive field.' });
      }
    } catch {
      setMessage({ type: 'error', text: 'Server error archiving field.' });
    } finally {
      setArchiving(false);
    }
  }

  // Publish Form API call
  async function handlePublishForm() {
    if (!session?.access_token || !formDef) return;
    setPublishing(true);
    setMessage(null);

    try {
      const res = await fetch('/api/forms/publish', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${session.access_token}`,
        },
        body: JSON.stringify({ form_definition_id: formDef.id }),
      });

      const data = await res.json();
      if (data.success) {
        setPublishModal({
          isOpen: true,
          success: true,
          versionNumber: data.versionNumber,
          title: 'Form Published Successfully!',
          message: `Form Version Snapshot #${data.versionNumber} is now live across all branches. Past patient encounters and historical records will continue rendering seamlessly.`,
        });
        fetchFormData(entityType);
      } else {
        setPublishModal({
          isOpen: true,
          success: false,
          title: 'Publishing Failed',
          message: data.error || 'Failed to publish form snapshot.',
        });
      }
    } catch {
      setPublishModal({
        isOpen: true,
        success: false,
        title: 'Publishing Failed',
        message: 'Server error occurred while attempting to publish form snapshot.',
      });
    } finally {
      setPublishing(false);
    }
  }

  function openBranchOverrideDrawer(field: any) {
    setSelectedFieldForOverride(field);
    const ov = branchOverrides.find(
      (b) => b.clinic_id === selectedClinicId && b.form_field_definition_id === field.id
    );
    setOverrideHidden(ov?.is_hidden || false);
    setOverrideRequired(ov?.is_required_override ?? null);
    setOverrideLabel(ov?.custom_label || '');
    setShowBranchDrawer(true);
  }

  async function handleSaveBranchOverride() {
    if (!session?.access_token || !selectedFieldForOverride || !selectedClinicId) return;

    try {
      const res = await fetch('/api/forms/overrides', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${session.access_token}`,
        },
        body: JSON.stringify({
          clinic_id: selectedClinicId,
          form_field_definition_id: selectedFieldForOverride.id,
          is_hidden: overrideHidden,
          is_required_override: overrideRequired,
          custom_label: overrideLabel,
        }),
      });

      const data = await res.json();
      if (data.success) {
        setMessage({ type: 'success', text: 'Branch override updated.' });
        setShowBranchDrawer(false);
        fetchFormData(entityType);
      } else {
        setMessage({ type: 'error', text: data.error || 'Failed to save branch override.' });
      }
    } catch {
      setMessage({ type: 'error', text: 'Server error saving branch override.' });
    }
  }

  const activeFields = fields.filter((f) => f.is_active);

  return (
    <SettingsLayout
      user={session?.user}
      activeTab="fields"
      title="Dynamic Clinical & Intake Forms Builder"
      description="Design custom intake forms, OPD consultation questionnaires, and specialty vitals."
    >
      {/* Top Banner Alert Notifications */}
      {message && (
        <div
          className={`mb-6 p-4 rounded-2xl border text-xs font-semibold flex items-center justify-between ${
            message.type === 'success'
              ? 'bg-emerald-50 text-emerald-800 border-emerald-200'
              : 'bg-rose-50 text-rose-800 border-rose-200'
          }`}
        >
          <span>{message.text}</span>
          <button onClick={() => setMessage(null)} className="text-slate-400 hover:text-slate-600 cursor-pointer">
            ✕
          </button>
        </div>
      )}

      {/* Header Controls & Quotas */}
      <div className="bg-white rounded-3xl border border-slate-200/80 shadow-xs p-6 mb-8">
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-6 pb-6 border-b border-slate-100">
          <div>
            <div className="flex items-center gap-3 mb-1">
              <h2 className="text-xl font-black text-slate-900 tracking-tight">
                {formDef ? formDef.title : 'Form Builder'}
              </h2>
              {formDef && (
                <span
                  className={`px-2.5 py-0.5 rounded-full text-[11px] font-bold ${
                    formDef.status === 'published'
                      ? 'bg-emerald-50 text-emerald-700 border border-emerald-200'
                      : 'bg-amber-50 text-amber-700 border border-amber-200'
                  }`}
                >
                  {formDef.status === 'published'
                    ? `Published (v${formDef.current_version_number})`
                    : 'Draft Updates'}
                </span>
              )}
            </div>
            <p className="text-xs text-slate-500">
              Configure fields for {entityType.toUpperCase()} forms across your clinic branches.
            </p>
          </div>

          <div className="flex items-center gap-3">
            <button
              onClick={openCreateModal}
              disabled={quota.used >= quota.maxAllowed}
              className="inline-flex items-center gap-2 px-4 py-2.5 rounded-xl bg-[#009fe3] hover:bg-[#008bc7] text-white text-xs font-bold transition-all disabled:opacity-50 cursor-pointer shadow-xs"
            >
              <PlusIcon className="w-4 h-4" />
              <span>Add Custom Field</span>
            </button>

            <button
              onClick={handlePublishForm}
              disabled={publishing || activeFields.length === 0}
              className="inline-flex items-center gap-2 px-4 py-2.5 rounded-xl bg-slate-900 hover:bg-slate-800 text-white text-xs font-bold transition-all disabled:opacity-50 cursor-pointer shadow-xs"
            >
              {publishing ? (
                <>
                  <svg className="animate-spin h-3.5 w-3.5 text-white" viewBox="0 0 24 24" fill="none">
                    <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                    <path
                      className="opacity-75"
                      fill="currentColor"
                      d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"
                    />
                  </svg>
                  <span>Publishing...</span>
                </>
              ) : (
                <>
                  <CheckIcon className="w-4 h-4" />
                  <span>Publish Form</span>
                </>
              )}
            </button>
          </div>
        </div>

        {/* Entity Tabs & Plan Usage */}
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 pt-6">
          <div className="flex items-center gap-2 bg-slate-100/80 p-1 rounded-2xl w-fit">
            {(['patient', 'appointment', 'encounter'] as const).map((t) => (
              <button
                key={t}
                onClick={() => setEntityType(t)}
                className={`px-4 py-2 rounded-xl text-xs font-bold transition-all cursor-pointer ${
                  entityType === t
                    ? 'bg-white text-slate-900 shadow-xs'
                    : 'text-slate-500 hover:text-slate-900'
                }`}
              >
                {t === 'patient' ? 'Patient Intake' : t === 'appointment' ? 'Appointments' : 'OPD Encounters'}
              </button>
            ))}
          </div>

          <div className="flex items-center gap-3 bg-slate-50 px-4 py-2.5 rounded-2xl border border-slate-200/60 text-xs">
            <BoxesIcon className="w-4 h-4 text-[#009fe3]" />
            <span className="font-semibold text-slate-700">
              Custom Field Quota: <strong className="text-slate-900">{quota.used}</strong> / {quota.maxAllowed}
            </span>
            <span className="text-[10px] font-bold px-2 py-0.5 rounded-md bg-sky-100 text-[#009fe3] uppercase">
              {quota.planCode || 'Growth'} Plan
            </span>
          </div>
        </div>
      </div>

      {/* Field Canvas / List */}
      <div className="bg-white rounded-3xl border border-slate-200/80 shadow-xs p-6">
        <h3 className="text-sm font-bold text-slate-900 mb-4 flex items-center gap-2">
          <span>Active Form Fields ({activeFields.length})</span>
        </h3>

        {loading ? (
          <div className="py-12 text-center text-xs text-slate-400">Loading form fields...</div>
        ) : activeFields.length === 0 ? (
          <div className="py-16 text-center border-2 border-dashed border-slate-200 rounded-2xl p-8">
            <FileTextIcon className="w-10 h-10 text-slate-300 mx-auto mb-3" />
            <h4 className="text-sm font-bold text-slate-800 mb-1">No Custom Fields Configured</h4>
            <p className="text-xs text-slate-500 max-w-sm mx-auto mb-6">
              Click &quot;Add Custom Field&quot; to define custom intake questions or specialty vitals for this form.
            </p>
            <button
              onClick={openCreateModal}
              className="inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-sky-50 text-[#009fe3] text-xs font-bold hover:bg-sky-100 transition-colors"
            >
              <PlusIcon className="w-4 h-4" />
              <span>Create First Field</span>
            </button>
          </div>
        ) : (
          <div className="space-y-3">
            {activeFields.map((field, idx) => (
              <div
                key={field.id}
                className="flex items-center justify-between p-4 rounded-2xl bg-slate-50/80 border border-slate-200/60 hover:border-slate-300 transition-all"
              >
                <div className="flex items-center gap-4">
                  <div className="w-8 h-8 rounded-xl bg-white border border-slate-200 flex items-center justify-center text-xs font-bold text-slate-500 shadow-2xs">
                    {idx + 1}
                  </div>
                  <div>
                    <div className="flex items-center gap-2">
                      <h4 className="text-sm font-bold text-slate-900">{field.label}</h4>
                      <code className="text-[10px] bg-slate-200/70 text-slate-600 px-2 py-0.5 rounded-md font-mono">
                        {field.field_key}
                      </code>
                      {field.is_required && (
                        <span className="text-[10px] bg-rose-50 text-rose-600 font-bold px-2 py-0.5 rounded-md border border-rose-200">
                          Required
                        </span>
                      )}
                    </div>
                    {field.description && (
                      <p className="text-xs text-slate-500 mt-0.5">{field.description}</p>
                    )}
                  </div>
                </div>

                <div className="flex items-center gap-3">
                  <span className="text-xs font-bold uppercase tracking-wider px-2.5 py-1 rounded-lg bg-sky-50 text-[#009fe3] border border-sky-100">
                    {field.field_type}
                  </span>

                  {clinics.length > 1 && (
                    <button
                      onClick={() => openBranchOverrideDrawer(field)}
                      title="Configure Branch Overrides"
                      className="p-2 rounded-xl bg-white border border-slate-200 hover:bg-slate-100 text-slate-600 transition-colors cursor-pointer"
                    >
                      <BuildingIcon className="w-4 h-4" />
                    </button>
                  )}

                  <button
                    onClick={() => openEditModal(field)}
                    className="px-3 py-1.5 rounded-xl bg-white border border-slate-200 hover:bg-slate-100 text-xs font-bold text-slate-700 transition-colors cursor-pointer"
                  >
                    Edit
                  </button>

                  <button
                    onClick={() => setFieldToArchive(field)}
                    className="p-2 rounded-xl bg-white border border-slate-200 hover:bg-rose-50 text-slate-400 hover:text-rose-600 transition-colors cursor-pointer"
                    title="Archive Custom Field"
                  >
                    <TrashIcon className="w-4 h-4" />
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Add / Edit Field Modal */}
      {showModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/50 backdrop-blur-xs animate-in fade-in duration-150">
          <div className="bg-white rounded-2xl max-w-lg w-full p-6 shadow-2xl border border-slate-200 animate-in zoom-in-95 duration-150 max-h-[90vh] overflow-y-auto">
            <div className="flex items-center justify-between pb-3 mb-4 border-b border-slate-100">
              <h3 className="text-sm font-bold text-slate-900">
                {editingField ? 'Edit Custom Field' : 'Add Custom Field'}
              </h3>
              <button
                type="button"
                onClick={() => setShowModal(false)}
                className="p-1 rounded-lg text-slate-400 hover:text-slate-600 hover:bg-slate-100 transition-colors cursor-pointer"
              >
                <XIcon className="w-4 h-4" />
              </button>
            </div>

            <form onSubmit={handleSaveField} className="space-y-4">
              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1">Field Label *</label>
                <input
                  type="text"
                  required
                  value={label}
                  placeholder="e.g. Ayush Registration Number"
                  onChange={(e) => {
                    setLabel(e.target.value);
                    if (!editingField) {
                      setFieldKey(e.target.value.toLowerCase().replace(/[^a-z0-9]/g, '_'));
                    }
                  }}
                  className="w-full px-3.5 py-2.5 rounded-xl border border-slate-200 text-xs sm:text-sm font-medium focus:border-[#009fe3] focus:outline-hidden"
                />
              </div>

              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1">
                  Field Key (Internal Identifier) *
                </label>
                <input
                  type="text"
                  required
                  disabled={Boolean(editingField)}
                  value={fieldKey}
                  placeholder="ayush_reg_no"
                  onChange={(e) => setFieldKey(e.target.value.toLowerCase().replace(/[^a-z0-9_]/g, ''))}
                  className="w-full px-3.5 py-2.5 rounded-xl border border-slate-200 text-xs sm:text-sm font-mono focus:border-[#009fe3] focus:outline-hidden disabled:bg-slate-50"
                />
                {isReservedKeyCollision(fieldKey) && (
                  <p className="text-[11px] font-bold text-rose-500 mt-1 flex items-center gap-1">
                    <AlertTriangleIcon className="w-3.5 h-3.5" />
                    Key &apos;{fieldKey}&apos; collides with a reserved system column.
                  </p>
                )}
              </div>

              <div className="grid grid-cols-2 gap-4">
                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1">Field Type *</label>
                  <select
                    value={fieldType}
                    onChange={(e) => setFieldType(e.target.value)}
                    className="w-full px-3.5 py-2.5 rounded-xl border border-slate-200 text-xs sm:text-sm font-medium focus:border-[#009fe3] focus:outline-hidden"
                  >
                    <option value="text">Text (Single Line)</option>
                    <option value="long_text">Long Text (Multi-line)</option>
                    <option value="number">Integer Number</option>
                    <option value="decimal">Decimal / Vitals</option>
                    <option value="boolean">Boolean (Yes/No)</option>
                    <option value="date">Date</option>
                    <option value="datetime">Date & Time</option>
                    <option value="time">Time</option>
                    <option value="single_select">Single Select (Dropdown)</option>
                    <option value="multi_select">Multi Select (Checkbox)</option>
                    <option value="phone">Phone Number (E.164)</option>
                    <option value="email">Email Address</option>
                    <option value="url">Web Link (URL)</option>
                  </select>
                </div>

                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1">UI Widget</label>
                  <select
                    value={widgetType}
                    onChange={(e) => setWidgetType(e.target.value)}
                    className="w-full px-3.5 py-2.5 rounded-xl border border-slate-200 text-xs sm:text-sm font-medium focus:border-[#009fe3] focus:outline-hidden"
                  >
                    <option value="default">Default</option>
                    {fieldType === 'boolean' && (
                      <>
                        <option value="switch">Switch Toggle</option>
                        <option value="yes_no_pill">Yes/No Pill</option>
                        <option value="checkbox">Checkbox</option>
                      </>
                    )}
                    {fieldType === 'single_select' && <option value="radio">Radio Pills</option>}
                  </select>
                </div>
              </div>

              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1">Placeholder Text</label>
                <input
                  type="text"
                  value={placeholder}
                  placeholder="Enter placeholder..."
                  onChange={(e) => setPlaceholder(e.target.value)}
                  className="w-full px-3.5 py-2.5 rounded-xl border border-slate-200 text-xs sm:text-sm font-medium focus:border-[#009fe3] focus:outline-hidden"
                />
              </div>

              {/* Select Options Builder */}
              {(fieldType === 'single_select' || fieldType === 'multi_select') && (
                <div className="border border-slate-200/80 rounded-2xl p-4 bg-slate-50/50 space-y-3">
                  <label className="block text-xs font-bold text-slate-800">Select Options Catalog</label>

                  <div className="flex gap-2">
                    <input
                      type="text"
                      value={newOptLabel}
                      placeholder="Add Option (e.g. Male, Female)"
                      onChange={(e) => setNewOptLabel(e.target.value)}
                      className="flex-1 px-3.5 py-2 rounded-xl border border-slate-200 text-xs font-medium bg-white focus:outline-hidden"
                    />
                    <button
                      type="button"
                      onClick={addOptionItem}
                      className="px-3.5 py-2 rounded-xl bg-slate-900 hover:bg-slate-800 text-white text-xs font-bold transition-colors cursor-pointer"
                    >
                      Add
                    </button>
                  </div>

                  <div className="flex flex-wrap gap-2 pt-1">
                    {options.map((o) => (
                      <span
                        key={o.id}
                        className="inline-flex items-center gap-1.5 px-3 py-1 rounded-lg bg-white border border-slate-200 text-xs font-semibold text-slate-700"
                      >
                        {o.label}
                        <button
                          type="button"
                          onClick={() => removeOptionItem(o.id)}
                          className="text-slate-400 hover:text-rose-500 transition-colors cursor-pointer"
                        >
                          ✕
                        </button>
                      </span>
                    ))}
                  </div>
                </div>
              )}

              <label className="flex items-center gap-2 cursor-pointer pt-2">
                <input
                  type="checkbox"
                  checked={isRequired}
                  onChange={(e) => setIsRequired(e.target.checked)}
                  className="w-4 h-4 rounded-md text-[#009fe3]"
                />
                <span className="text-xs font-bold text-slate-700">Make field mandatory (Required)</span>
              </label>

              <div className="mt-6 flex items-center justify-end gap-2.5 pt-4 border-t border-slate-100">
                <button
                  type="button"
                  onClick={() => setShowModal(false)}
                  className="px-4 py-2 text-xs font-semibold text-slate-700 hover:text-slate-900 rounded-xl hover:bg-slate-100 border border-slate-200 transition-colors cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="px-4 py-2 text-xs font-bold text-white bg-[#009fe3] hover:bg-[#008bc7] rounded-xl transition-colors shadow-xs cursor-pointer"
                >
                  Save Field
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Branch Overrides Drawer */}
      {showBranchDrawer && selectedFieldForOverride && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 backdrop-blur-xs flex items-center justify-end animate-in fade-in duration-150">
          <div className="bg-white h-full max-w-md w-full p-6 sm:p-8 shadow-2xl flex flex-col justify-between animate-in slide-in-from-right duration-200 border-l border-slate-200">
            <div>
              <div className="flex items-center justify-between pb-4 border-b border-slate-100 mb-6">
                <div>
                  <h3 className="text-sm font-bold text-slate-900">Branch Field Override</h3>
                  <p className="text-xs text-slate-500 mt-0.5">Customize field rules for a specific location</p>
                </div>
                <button
                  onClick={() => setShowBranchDrawer(false)}
                  className="p-1 rounded-lg text-slate-400 hover:text-slate-600 hover:bg-slate-100 transition-colors cursor-pointer"
                >
                  <XIcon className="w-4 h-4" />
                </button>
              </div>

              <div className="space-y-4">
                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1">Target Branch Location</label>
                  <select
                    value={selectedClinicId}
                    onChange={(e) => setSelectedClinicId(e.target.value)}
                    className="w-full px-3.5 py-2.5 rounded-xl border border-slate-200 text-xs sm:text-sm font-medium"
                  >
                    {clinics.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.name} ({c.city})
                      </option>
                    ))}
                  </select>
                </div>

                <div className="p-4 rounded-xl bg-slate-50 border border-slate-200/80">
                  <h4 className="text-xs font-bold text-slate-900 mb-1">Base Field Info</h4>
                  <p className="text-xs text-slate-600">
                    Field Label: <strong>{selectedFieldForOverride.label}</strong> (<code className="font-mono text-slate-700">{selectedFieldForOverride.field_key}</code>)
                  </p>
                </div>

                <label className="flex items-center gap-2 cursor-pointer pt-2">
                  <input
                    type="checkbox"
                    checked={overrideHidden}
                    onChange={(e) => setOverrideHidden(e.target.checked)}
                    className="w-4 h-4 rounded-md text-rose-500"
                  />
                  <span className="text-xs font-bold text-slate-700">Hide field at this branch</span>
                </label>

                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1">Custom Branch Label Alias</label>
                  <input
                    type="text"
                    value={overrideLabel}
                    placeholder={selectedFieldForOverride.label}
                    onChange={(e) => setOverrideLabel(e.target.value)}
                    className="w-full px-3.5 py-2.5 rounded-xl border border-slate-200 text-xs sm:text-sm font-medium"
                  />
                </div>
              </div>
            </div>

            <div className="mt-6 flex items-center justify-end gap-2.5 pt-4 border-t border-slate-100">
              <button
                type="button"
                onClick={() => setShowBranchDrawer(false)}
                className="px-4 py-2 text-xs font-semibold text-slate-700 hover:text-slate-900 rounded-xl hover:bg-slate-100 border border-slate-200 transition-colors cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleSaveBranchOverride}
                className="px-4 py-2 text-xs font-bold text-white bg-slate-900 hover:bg-slate-800 rounded-xl transition-colors shadow-xs cursor-pointer"
              >
                Save Branch Override
              </button>
            </div>
          </div>
        </div>
      )}

      {/* In-App Confirmation Modal: Archive Custom Field */}
      {fieldToArchive && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/50 backdrop-blur-xs animate-in fade-in duration-150">
          <div className="bg-white rounded-2xl max-w-md w-full p-6 shadow-2xl border border-slate-200 animate-in zoom-in-95 duration-150">
            <div className="flex items-start gap-4">
              <div className="w-10 h-10 rounded-xl bg-rose-50 text-rose-600 flex items-center justify-center shrink-0 border border-rose-100">
                <TrashIcon className="w-5 h-5" />
              </div>
              <div className="min-w-0 flex-1">
                <h3 className="text-sm font-bold text-slate-900">
                  Archive Custom Field
                </h3>
                <p className="text-xs text-slate-500 mt-1 leading-relaxed">
                  Are you sure you want to archive <span className="font-bold text-slate-800">&quot;{fieldToArchive.label}&quot;</span> (<code className="font-mono text-slate-700 bg-slate-100 px-1.5 py-0.5 rounded text-[11px]">{fieldToArchive.field_key}</code>)?
                </p>
                <p className="text-xs text-slate-500 mt-2 leading-relaxed">
                  This field will be hidden from new intake forms. Past patient records and historical version snapshots will remain <span className="font-semibold text-slate-700">100% intact</span>.
                </p>
              </div>
            </div>

            <div className="mt-6 flex items-center justify-end gap-2.5 pt-4 border-t border-slate-100">
              <button
                type="button"
                disabled={archiving}
                onClick={() => setFieldToArchive(null)}
                className="px-4 py-2 text-xs font-semibold text-slate-700 hover:text-slate-900 rounded-xl hover:bg-slate-100 border border-slate-200 transition-colors cursor-pointer disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={archiving}
                onClick={confirmArchiveField}
                className="px-4 py-2 text-xs font-bold text-white bg-rose-600 hover:bg-rose-700 rounded-xl transition-colors shadow-xs flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
              >
                {archiving ? (
                  <>
                    <svg className="animate-spin h-3.5 w-3.5 text-white" viewBox="0 0 24 24" fill="none">
                      <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                      <path
                        className="opacity-75"
                        fill="currentColor"
                        d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"
                      />
                    </svg>
                    <span>Archiving...</span>
                  </>
                ) : (
                  <>
                    <TrashIcon className="w-4 h-4" />
                    <span>Archive Field</span>
                  </>
                )}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* In-App Feedback Modal: Publish Form Result */}
      {publishModal?.isOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/50 backdrop-blur-xs animate-in fade-in duration-150">
          <div className="bg-white rounded-2xl max-w-md w-full p-6 shadow-2xl border border-slate-200 animate-in zoom-in-95 duration-150">
            <div className="flex items-start gap-4">
              <div
                className={`w-10 h-10 rounded-xl flex items-center justify-center shrink-0 border ${
                  publishModal.success
                    ? 'bg-emerald-50 text-emerald-600 border-emerald-100'
                    : 'bg-rose-50 text-rose-600 border-rose-100'
                }`}
              >
                {publishModal.success ? (
                  <CheckCircleIcon className="w-5 h-5" />
                ) : (
                  <AlertTriangleIcon className="w-5 h-5" />
                )}
              </div>
              <div className="min-w-0 flex-1">
                <h3 className="text-sm font-bold text-slate-900">{publishModal.title}</h3>
                <p className="text-xs text-slate-500 mt-1 leading-relaxed">{publishModal.message}</p>
              </div>
            </div>

            <div className="mt-6 flex items-center justify-end pt-4 border-t border-slate-100">
              <button
                type="button"
                onClick={() => setPublishModal(null)}
                className={`px-4 py-2 text-xs font-bold text-white rounded-xl transition-colors shadow-xs cursor-pointer ${
                  publishModal.success ? 'bg-slate-900 hover:bg-slate-800' : 'bg-rose-600 hover:bg-rose-700'
                }`}
              >
                {publishModal.success ? 'Got it' : 'Close'}
              </button>
            </div>
          </div>
        </div>
      )}
    </SettingsLayout>
  );
}
