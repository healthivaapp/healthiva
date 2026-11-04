'use client';

import React from 'react';
import { ResolvedFieldSchema } from '@/lib/services/form-service';

export interface DynamicFormRendererProps {
  schema: ResolvedFieldSchema[];
  values: Record<string, any>;
  onChange: (fieldKey: string, value: any) => void;
  errors?: Record<string, string>;
  disabled?: boolean;
  className?: string;
}

export function DynamicFormRenderer({
  schema,
  values,
  onChange,
  errors = {},
  disabled = false,
  className = '',
}: DynamicFormRendererProps) {
  const visibleFields = schema
    .filter((f) => !f.is_hidden)
    .sort((a, b) => (a.display_order ?? 0) - (b.display_order ?? 0));

  if (visibleFields.length === 0) {
    return null;
  }

  return (
    <div className={`grid grid-cols-1 md:grid-cols-2 gap-4 ${className}`}>
      {visibleFields.map((field) => {
        const val = values[field.field_key] ?? field.default_value ?? '';
        const err = errors[field.field_key];
        const isFullWidth = field.field_type === 'long_text' || field.field_type === 'multi_select';

        return (
          <div
            key={field.id || field.field_key}
            className={`${isFullWidth ? 'md:col-span-2' : 'col-span-1'} space-y-1.5`}
          >
            {/* Field Label */}
            <div className="flex items-center justify-between">
              <label className="block text-xs font-semibold text-slate-700">
                {field.label}
                {field.is_required && <span className="text-rose-500 ml-1">*</span>}
              </label>
              {field.description && (
                <span className="text-[10px] text-slate-400 font-normal">{field.description}</span>
              )}
            </div>

            {/* Field Input Control */}
            {renderFieldInput({ field, val, onChange, disabled, err })}

            {/* Error Message */}
            {err && <p className="text-[11px] font-medium text-rose-500 mt-1">{err}</p>}
          </div>
        );
      })}
    </div>
  );
}

function renderFieldInput({
  field,
  val,
  onChange,
  disabled,
  err,
}: {
  field: ResolvedFieldSchema;
  val: any;
  onChange: (fieldKey: string, value: any) => void;
  disabled: boolean;
  err?: string;
}) {
  const baseInputStyles = `w-full px-3.5 py-2.5 rounded-xl border text-xs sm:text-sm font-medium transition-all focus:outline-hidden disabled:bg-slate-50 disabled:text-slate-400 ${
    err
      ? 'border-rose-300 bg-rose-50/20 text-rose-900 focus:border-rose-500 focus:ring-2 focus:ring-rose-200'
      : 'border-slate-200 bg-white text-slate-800 focus:border-[#009fe3] focus:ring-2 focus:ring-sky-100'
  }`;

  switch (field.field_type) {
    case 'boolean': {
      const boolVal = Boolean(val);

      if (field.widget_type === 'switch') {
        return (
          <label className="inline-flex items-center cursor-pointer gap-2.5 select-none pt-1">
            <input
              type="checkbox"
              checked={boolVal}
              disabled={disabled}
              onChange={(e) => onChange(field.field_key, e.target.checked)}
              className="sr-only peer"
            />
            <div className="relative w-9 h-5 bg-slate-200 peer-focus:outline-hidden rounded-full peer peer-checked:after:translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-white after:border-slate-300 after:border after:rounded-full after:h-4 after:w-4 after:transition-all peer-checked:bg-[#009fe3]" />
            <span className="text-xs font-medium text-slate-700">
              {boolVal ? 'Yes' : 'No'}
            </span>
          </label>
        );
      }

      if (field.widget_type === 'yes_no_pill') {
        return (
          <div className="flex items-center gap-2 pt-1">
            <button
              type="button"
              disabled={disabled}
              onClick={() => onChange(field.field_key, true)}
              className={`px-4 py-1.5 rounded-lg text-xs font-bold transition-all cursor-pointer ${
                boolVal
                  ? 'bg-[#009fe3] text-white shadow-xs'
                  : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
              }`}
            >
              Yes
            </button>
            <button
              type="button"
              disabled={disabled}
              onClick={() => onChange(field.field_key, false)}
              className={`px-4 py-1.5 rounded-lg text-xs font-bold transition-all cursor-pointer ${
                !boolVal
                  ? 'bg-slate-700 text-white shadow-xs'
                  : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
              }`}
            >
              No
            </button>
          </div>
        );
      }

      return (
        <label className="inline-flex items-center gap-2 text-xs font-medium text-slate-700 cursor-pointer pt-1">
          <input
            type="checkbox"
            checked={boolVal}
            disabled={disabled}
            onChange={(e) => onChange(field.field_key, e.target.checked)}
            className="w-4 h-4 rounded-md text-[#009fe3] focus:ring-[#009fe3] border-slate-300"
          />
          <span>{field.label}</span>
        </label>
      );
    }

    case 'long_text': {
      return (
        <textarea
          rows={3}
          value={String(val || '')}
          disabled={disabled}
          placeholder={field.placeholder || `Enter ${field.label}...`}
          onChange={(e) => onChange(field.field_key, e.target.value)}
          className={baseInputStyles}
        />
      );
    }

    case 'phone': {
      return (
        <div className="relative flex items-center">
          <span className="absolute left-3 text-xs font-bold text-slate-500 select-none">+91</span>
          <input
            type="tel"
            value={String(val || '').replace(/^\+91/, '')}
            disabled={disabled}
            placeholder={field.placeholder || '9876543210'}
            onChange={(e) => {
              const numOnly = e.target.value.replace(/\D/g, '');
              onChange(field.field_key, numOnly ? `+91${numOnly}` : '');
            }}
            className={`${baseInputStyles} pl-11`}
          />
        </div>
      );
    }

    case 'single_select': {
      const options: Array<{ id: string; label: string }> = field.options || [];

      if (field.widget_type === 'radio') {
        return (
          <div className="flex flex-wrap gap-2 pt-1">
            {options.map((opt) => {
              const isSelected = String(val) === (opt.id || opt.label);
              return (
                <button
                  key={opt.id || opt.label}
                  type="button"
                  disabled={disabled}
                  onClick={() => onChange(field.field_key, opt.id || opt.label)}
                  className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition-all cursor-pointer ${
                    isSelected
                      ? 'bg-sky-50 text-[#009fe3] border border-sky-300'
                      : 'bg-slate-50 text-slate-600 border border-slate-200 hover:bg-slate-100'
                  }`}
                >
                  {opt.label}
                </button>
              );
            })}
          </div>
        );
      }

      return (
        <select
          value={String(val || '')}
          disabled={disabled}
          onChange={(e) => onChange(field.field_key, e.target.value)}
          className={baseInputStyles}
        >
          <option value="">Select {field.label}...</option>
          {options.map((opt) => (
            <option key={opt.id || opt.label} value={opt.id || opt.label}>
              {opt.label}
            </option>
          ))}
        </select>
      );
    }

    case 'multi_select': {
      const options: Array<{ id: string; label: string }> = field.options || [];
      const selectedList: string[] = Array.isArray(val) ? val : [];

      return (
        <div className="flex flex-wrap gap-2 pt-1">
          {options.map((opt) => {
            const optKey = opt.id || opt.label;
            const isChecked = selectedList.includes(optKey);
            return (
              <button
                key={optKey}
                type="button"
                disabled={disabled}
                onClick={() => {
                  if (isChecked) {
                    onChange(
                      field.field_key,
                      selectedList.filter((k) => k !== optKey)
                    );
                  } else {
                    onChange(field.field_key, [...selectedList, optKey]);
                  }
                }}
                className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition-all cursor-pointer ${
                  isChecked
                    ? 'bg-[#009fe3] text-white shadow-xs'
                    : 'bg-slate-50 text-slate-600 border border-slate-200 hover:bg-slate-100'
                }`}
              >
                {opt.label}
              </button>
            );
          })}
        </div>
      );
    }

    case 'number':
    case 'decimal':
    case 'currency': {
      return (
        <input
          type="number"
          step={field.field_type === 'number' ? '1' : 'any'}
          value={val !== undefined && val !== null ? val : ''}
          disabled={disabled}
          placeholder={field.placeholder || `Enter ${field.label}...`}
          onChange={(e) => onChange(field.field_key, e.target.valueAsNumber || e.target.value)}
          className={baseInputStyles}
        />
      );
    }

    case 'date': {
      return (
        <input
          type="date"
          value={String(val || '')}
          disabled={disabled}
          onChange={(e) => onChange(field.field_key, e.target.value)}
          className={baseInputStyles}
        />
      );
    }

    case 'datetime': {
      return (
        <input
          type="datetime-local"
          value={String(val || '')}
          disabled={disabled}
          onChange={(e) => onChange(field.field_key, e.target.value)}
          className={baseInputStyles}
        />
      );
    }

    case 'time': {
      return (
        <input
          type="time"
          value={String(val || '')}
          disabled={disabled}
          onChange={(e) => onChange(field.field_key, e.target.value)}
          className={baseInputStyles}
        />
      );
    }

    case 'email': {
      return (
        <input
          type="email"
          value={String(val || '')}
          disabled={disabled}
          placeholder={field.placeholder || 'example@healthiva.in'}
          onChange={(e) => onChange(field.field_key, e.target.value)}
          className={baseInputStyles}
        />
      );
    }

    case 'url': {
      return (
        <input
          type="url"
          value={String(val || '')}
          disabled={disabled}
          placeholder={field.placeholder || 'https://...'}
          onChange={(e) => onChange(field.field_key, e.target.value)}
          className={baseInputStyles}
        />
      );
    }

    case 'text':
    default: {
      return (
        <input
          type="text"
          value={String(val || '')}
          disabled={disabled}
          placeholder={field.placeholder || `Enter ${field.label}...`}
          onChange={(e) => onChange(field.field_key, e.target.value)}
          className={baseInputStyles}
        />
      );
    }
  }
}
