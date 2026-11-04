'use client';

import React, { useState, useEffect } from 'react';
import type { ResolvedFieldSchema } from '@/lib/services/form-service';

export interface HistoricalFieldsDisplayProps {
  customFields?: Record<string, any> | null;
  formVersionId?: string | null;
  entityType?: 'patient' | 'appointment' | 'encounter';
  clinicId?: string | null;
  getAccessToken?: () => Promise<string | null>;
  className?: string;
  // Optional pre-resolved schema (useful for offline tests or direct passing)
  preResolvedSchema?: ResolvedFieldSchema[] | null;
}

// Module-level in-memory cache to avoid duplicate fetches for the same version and branch
const historicalSchemaCache = new Map<string, ResolvedFieldSchema[]>();

/**
 * Format raw primitive or object values safely when no schema definition is available.
 */
export function formatRawValue(val: any): string {
  if (val === null || val === undefined || val === '') return '—';
  if (typeof val === 'boolean') return val ? 'Yes' : 'No';
  if (Array.isArray(val)) {
    if (val.length === 0) return '—';
    return val.map((item) => (typeof item === 'object' ? JSON.stringify(item) : String(item))).join(', ');
  }
  if (typeof val === 'object') {
    try {
      return JSON.stringify(val);
    } catch {
      return String(val);
    }
  }
  return String(val);
}

/**
 * Format a field value according to its schema type and configured option catalog.
 */
export function formatSchemaFieldValue(
  val: any,
  field: ResolvedFieldSchema
): { display: string; isLink?: boolean; linkHref?: string; isLongText?: boolean } {
  if (val === null || val === undefined || val === '') {
    return { display: '—' };
  }

  const fieldType = (field.field_type || '').toLowerCase();
  const options: Array<{ id: string; label: string; value?: string }> = Array.isArray(field.options)
    ? field.options
    : [];

  switch (fieldType) {
    case 'boolean': {
      if (val === true || val === 'true') return { display: 'Yes' };
      if (val === false || val === 'false') return { display: 'No' };
      return { display: String(val) };
    }

    case 'single_select': {
      const matched = options.find(
        (opt) => String(opt.id) === String(val) || String(opt.value) === String(val)
      );
      return { display: matched ? matched.label : String(val) };
    }

    case 'multi_select': {
      let rawArray: any[] = [];
      if (Array.isArray(val)) {
        rawArray = val;
      } else if (typeof val === 'string') {
        try {
          const parsed = JSON.parse(val);
          rawArray = Array.isArray(parsed) ? parsed : [val];
        } catch {
          rawArray = val.split(',').map((s) => s.trim()).filter(Boolean);
        }
      } else {
        rawArray = [val];
      }

      if (rawArray.length === 0) return { display: '—' };

      const labels = rawArray.map((item) => {
        const matched = options.find(
          (opt) => String(opt.id) === String(item) || String(opt.value) === String(item)
        );
        return matched ? matched.label : String(item);
      });

      return { display: labels.join(', ') };
    }

    case 'currency': {
      const num = Number(val);
      if (!isNaN(num)) {
        return { display: `₹${num.toLocaleString('en-IN')}` };
      }
      return { display: String(val) };
    }

    case 'number':
    case 'decimal': {
      const num = Number(val);
      if (!isNaN(num)) {
        return { display: num.toLocaleString('en-IN') };
      }
      return { display: String(val) };
    }

    case 'date': {
      try {
        const d = new Date(val);
        if (!isNaN(d.getTime())) {
          return {
            display: d.toLocaleDateString('en-IN', {
              year: 'numeric',
              month: 'short',
              day: 'numeric',
            }),
          };
        }
      } catch {
        // Fall back to raw string
      }
      return { display: String(val) };
    }

    case 'datetime': {
      try {
        const d = new Date(val);
        if (!isNaN(d.getTime())) {
          return {
            display: d.toLocaleString('en-IN', {
              year: 'numeric',
              month: 'short',
              day: 'numeric',
              hour: '2-digit',
              minute: '2-digit',
            }),
          };
        }
      } catch {
        // Fall back to raw string
      }
      return { display: String(val) };
    }

    case 'time': {
      return { display: String(val) };
    }

    case 'phone': {
      return { display: String(val) };
    }

    case 'email': {
      const str = String(val).trim();
      return { display: str, isLink: true, linkHref: `mailto:${str}` };
    }

    case 'url': {
      const str = String(val).trim();
      const href = str.startsWith('http://') || str.startsWith('https://') ? str : `https://${str}`;
      return { display: str, isLink: true, linkHref: href };
    }

    case 'long_text': {
      return { display: String(val), isLongText: true };
    }

    case 'text':
    default: {
      return { display: String(val) };
    }
  }
}

export function HistoricalFieldsDisplay({
  customFields,
  formVersionId,
  entityType = 'encounter',
  clinicId,
  getAccessToken,
  className = '',
  preResolvedSchema,
}: HistoricalFieldsDisplayProps) {
  const [schema, setSchema] = useState<ResolvedFieldSchema[] | null>(preResolvedSchema || null);
  const [isLoading, setIsLoading] = useState<boolean>(false);
  const [isSnapshotMissing, setIsSnapshotMissing] = useState<boolean>(false);

  // Filter out internal system keys like call_history
  const validEntries = Object.entries(customFields || {}).filter(([k]) => k !== 'call_history');

  useEffect(() => {
    if (preResolvedSchema !== undefined) {
      setSchema(preResolvedSchema);
      return;
    }

    if (!formVersionId) {
      setSchema(null);
      setIsSnapshotMissing(false);
      return;
    }

    const cacheKey = `${clinicId || 'default'}:${entityType}:${formVersionId}`;
    if (historicalSchemaCache.has(cacheKey)) {
      setSchema(historicalSchemaCache.get(cacheKey)!);
      setIsSnapshotMissing(false);
      return;
    }

    let isMounted = true;
    async function loadSnapshot() {
      if (!getAccessToken || !formVersionId) return;
      setIsLoading(true);
      setIsSnapshotMissing(false);

      try {
        const token = await getAccessToken();
        if (!token) return;

        const params = new URLSearchParams({
          mode: 'form_schema',
          entity_type: entityType,
          form_version_id: formVersionId,
        });
        if (clinicId) params.set('clinic_id', clinicId);

        const res = await fetch(`/api/reception/dashboard?${params.toString()}`, {
          headers: { Authorization: `Bearer ${token}` },
        });

        const payload = await res.json();
        if (!isMounted) return;

        if (res.ok && payload.success && Array.isArray(payload.data?.schema)) {
          const resolved = payload.data.schema as ResolvedFieldSchema[];
          historicalSchemaCache.set(cacheKey, resolved);
          setSchema(resolved);
          setIsSnapshotMissing(false);
        } else {
          setSchema(null);
          setIsSnapshotMissing(true);
        }
      } catch {
        if (isMounted) {
          setSchema(null);
          setIsSnapshotMissing(true);
        }
      } finally {
        if (isMounted) {
          setIsLoading(false);
        }
      }
    }

    loadSnapshot();

    return () => {
      isMounted = false;
    };
  }, [formVersionId, entityType, clinicId, getAccessToken, preResolvedSchema]);

  if (!customFields || validEntries.length === 0) {
    return null;
  }

  // 1. Loading state
  if (isLoading) {
    return (
      <div className={`p-3.5 rounded-2xl bg-slate-50 border border-slate-100 space-y-2 ${className}`}>
        <div className="flex items-center justify-between">
          <span className="text-[11px] font-extrabold text-slate-400 uppercase tracking-wider">
            Loading Historical Details...
          </span>
          <span className="w-3.5 h-3.5 border-2 border-sky-500 border-t-transparent rounded-full animate-spin" />
        </div>
      </div>
    );
  }

  // 2. Fallback display when form_version_id is missing or snapshot failed to resolve
  if (!schema || isSnapshotMissing) {
    return (
      <div className={`p-3.5 rounded-2xl bg-slate-50 border border-slate-100 space-y-2.5 ${className}`}>
        <div className="flex items-center justify-between">
          <div className="text-[11px] font-extrabold text-slate-400 uppercase tracking-wider">
            Additional Details &amp; Custom Fields
          </div>
          <span className="px-2 py-0.5 rounded-md text-[10px] font-bold bg-slate-200/70 text-slate-600">
            {formVersionId && isSnapshotMissing ? 'Historical Snapshot Unavailable' : 'Unversioned Record'}
          </span>
        </div>
        <div className="grid grid-cols-2 gap-2 text-xs">
          {validEntries.map(([key, val]) => (
            <div key={key}>
              <span className="text-slate-400 font-medium block capitalize">
                {key.replace(/_/g, ' ')}:
              </span>
              <span className="font-bold text-slate-800 break-words">
                {formatRawValue(val)}
              </span>
            </div>
          ))}
        </div>
      </div>
    );
  }

  // 3. Schema-aware historical display
  // Respect frozen branch visibility (!is_hidden) and sort by display_order
  const visibleSchemaFields = schema
    .filter((f) => !f.is_hidden)
    .sort((a, b) => (a.display_order ?? 0) - (b.display_order ?? 0));

  const schemaFieldKeySet = new Set(schema.map((f) => f.field_key));

  // Identify fields present in customFields that match visible schema fields
  const matchedSchemaFields = visibleSchemaFields.filter((f) => f.field_key in customFields);

  // Identify unmapped / archived / dropped fields (present in customFields but not in the schema)
  const unmappedEntries = validEntries.filter(([k]) => !schemaFieldKeySet.has(k));

  return (
    <div className={`p-3.5 rounded-2xl bg-slate-50 border border-slate-100 space-y-3 ${className}`}>
      <div className="flex items-center justify-between">
        <div className="text-[11px] font-extrabold text-slate-500 uppercase tracking-wider">
          Encounter Clinical Details
        </div>
        <span className="px-2 py-0.5 rounded-md text-[10px] font-bold bg-sky-100 text-sky-800 border border-sky-200">
          Historical Schema Active
        </span>
      </div>

      {matchedSchemaFields.length > 0 ? (
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 text-xs">
          {matchedSchemaFields.map((field) => {
            const rawVal = customFields[field.field_key];
            const formatted = formatSchemaFieldValue(rawVal, field);
            const isFullWidth = formatted.isLongText || field.field_type === 'multi_select';

            return (
              <div
                key={field.id || field.field_key}
                className={isFullWidth ? 'sm:col-span-2' : 'col-span-1'}
              >
                <span className="text-slate-400 font-medium block">
                  {field.label}:
                </span>
                {formatted.isLink && formatted.linkHref ? (
                  <a
                    href={formatted.linkHref}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="font-bold text-sky-600 hover:underline break-all"
                  >
                    {formatted.display}
                  </a>
                ) : (
                  <span className="font-bold text-slate-800 break-words whitespace-pre-wrap">
                    {formatted.display}
                  </span>
                )}
              </div>
            );
          })}
        </div>
      ) : (
        <p className="text-xs text-slate-400 italic">No configured fields filled for this visit.</p>
      )}

      {/* Render unmapped / archived fields to guarantee ZERO data loss */}
      {unmappedEntries.length > 0 && (
        <div className="pt-2 border-t border-slate-200/60 space-y-1.5">
          <div className="text-[10px] font-bold text-slate-400 uppercase tracking-wider">
            Other Recorded Data
          </div>
          <div className="grid grid-cols-2 gap-2 text-xs">
            {unmappedEntries.map(([key, val]) => (
              <div key={key}>
                <span className="text-slate-400 font-medium block capitalize">
                  {key.replace(/_/g, ' ')}:
                </span>
                <span className="font-bold text-slate-700 break-words">
                  {formatRawValue(val)}
                </span>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
