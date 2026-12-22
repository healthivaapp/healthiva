'use client';

import React, { useEffect, useState } from 'react';
import {
  PrinterIcon,
  XIcon,
  FileTextIcon,
  AlertCircleIcon,
} from '../icons';
import type { ReceiptData, ReceiptFormat } from '@/lib/utils/billing-format';
import { formatPaiseToRupees } from '@/lib/utils/billing-format';
import { apiFetch } from '@/lib/api-client';
import { useModalScrollLock } from '@/lib/hooks/use-modal-scroll-lock';

export type LabelDesignVariant = 'design_a' | 'design_b';
export type PrintProfile = 'actual_size' | 'standard_sheet';

const PRINT_PROFILE_STORAGE_KEY = 'healthiva_receipt_print_profile';

interface ReceiptModalProps {
  invoiceId: string;
  clinicId?: string;
  initialFormat?: ReceiptFormat;
  token?: string | null;
  onClose: () => void;
}

/**
 * Builds standalone, isolated HTML document for printing 100mm x 50mm patient chart labels.
 * Strictly guarantees:
 *  - Exactly 1 physical page (MediaBox 100mm x 50mm).
 *  - 0% dashboard leakage, 0 blank pages, 0 repeated headers.
 *  - Complete removal of barcodes and QR codes.
 */
export function buildLabelPrintHtml(
  design: LabelDesignVariant,
  receipt: ReceiptData,
  printProfile: PrintProfile = 'actual_size'
): string {
  const isA = design === 'design_a';
  const isStandardSheet = printProfile === 'standard_sheet';

  const patientAge = receipt.patient.date_of_birth
    ? `${Math.max(0, new Date().getFullYear() - new Date(receipt.patient.date_of_birth).getFullYear())} Y`
    : null;

  const patientGender = receipt.patient.gender
    ? receipt.patient.gender.charAt(0).toUpperCase() + receipt.patient.gender.slice(1).toLowerCase()
    : null;

  const demographicsLine = [patientAge, patientGender].filter(Boolean).join(' / ') || 'Demographics —';

  const customFields = receipt.patient.custom_fields || {};
  const bloodGroup = (customFields.blood_group as string) || (customFields.bloodGroup as string) || null;
  const allergies = (customFields.allergies as string) || (customFields.allergy as string) || null;

  const serviceDateFormatted = receipt.encounter.service_date
    ? new Date(receipt.encounter.service_date).toLocaleDateString('en-IN', {
        day: '2-digit',
        month: 'short',
        year: 'numeric',
      })
    : new Date(receipt.invoice.invoice_date).toLocaleDateString('en-IN', {
        day: '2-digit',
        month: 'short',
        year: 'numeric',
      });

  const doctorName = receipt.doctor.full_name || 'Attending OPD Physician';
  const doctorReg = receipt.doctor.doctor_reg_no ? `Reg: ${receipt.doctor.doctor_reg_no}` : null;
  const clinicPhone = receipt.clinic.phone ? `Ph: ${receipt.clinic.phone}` : null;
  const tokenNumber = receipt.encounter.token_number || null;
  const visitTypeLabel = (receipt.encounter.visit_type || 'walk_in').replace('_', ' ').toUpperCase();

  return `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <title>${receipt.patient.patient_code}_Chart_Label</title>
  <style>
    @page {
      size: ${isStandardSheet ? 'A5 portrait' : '100mm 50mm'};
      margin: 0mm;
    }
    *, *::before, *::after {
      box-sizing: border-box;
      margin: 0;
      padding: 0;
      -webkit-print-color-adjust: exact !important;
      print-color-adjust: exact !important;
    }
    html, body {
      width: ${isStandardSheet ? '148mm' : '100mm'};
      height: ${isStandardSheet ? '208mm' : '50mm'};
      max-width: ${isStandardSheet ? '148mm' : '100mm'};
      max-height: ${isStandardSheet ? '208mm' : '50mm'};
      margin: 0 !important;
      padding: ${isStandardSheet ? '8mm 4mm' : '0'} !important;
      background: #ffffff;
      overflow: hidden !important;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
      color: #0f172a;
    }
    .label-page {
      width: 100mm;
      height: 50mm;
      max-width: 100mm;
      max-height: 50mm;
      box-sizing: border-box;
      padding: 2.2mm 2.8mm;
      overflow: hidden;
      display: flex;
      flex-direction: column;
      justify-content: space-between;
      page-break-after: avoid !important;
      page-break-inside: avoid !important;
      break-inside: avoid !important;
      ${isStandardSheet ? 'transform: scale(2); transform-origin: top left;' : ''}
    }
    @media print {
      html, body {
        width: ${isStandardSheet ? '148mm' : '100mm'} !important;
        height: ${isStandardSheet ? '208mm' : '50mm'} !important;
        max-width: ${isStandardSheet ? '148mm' : '100mm'} !important;
        max-height: ${isStandardSheet ? '208mm' : '50mm'} !important;
        margin: 0 !important;
        padding: ${isStandardSheet ? '8mm 4mm' : '0'} !important;
      }
    }
    .truncate {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
  </style>
</head>
<body>
  <div class="label-page">
    ${
      isA
        ? `
      <!-- ================= DESIGN A: CLINICAL SUMMARY (STRUCTURED GRID) ================= -->
      <!-- Top Clinic Header (Height ~8mm) -->
      <div style="display: flex; justify-content: space-between; align-items: center; border-bottom: 1.5px solid #0f172a; padding-bottom: 1.5px; line-height: 1.1;">
        <div style="display: flex; align-items: center; gap: 4px; max-width: 68mm;">
          ${receipt.clinic.logo_url ? `<img src="${receipt.clinic.logo_url}" style="width: 16px; height: 16px; object-fit: contain; border-radius: 2px;" alt="" />` : ''}
          <div class="truncate">
            <span style="font-size: 10px; font-weight: 900; text-transform: uppercase; letter-spacing: -0.2px; color: #0f172a;">${receipt.clinic.name}</span>
            ${clinicPhone ? `<span style="font-size: 7.5px; color: #475569; font-weight: 600; margin-left: 3px;">${clinicPhone}</span>` : ''}
          </div>
        </div>
        <div style="text-align: right; flex-shrink: 0;">
          <span style="font-size: 7.5px; font-weight: 800; text-transform: uppercase; letter-spacing: 0.5px; color: #0284c7; background: #e0f2fe; padding: 1px 3px; border-radius: 2px;">PATIENT FILE LABEL</span>
        </div>
      </div>

      <!-- Main Patient Demographics & Token (Height ~19mm) -->
      <div style="display: flex; justify-content: space-between; align-items: flex-start; padding: 2px 0 1px 0;">
        <div style="flex: 1; min-width: 0; padding-right: 4px;">
          <!-- Patient Name -->
          <div class="truncate" style="font-size: 13px; font-weight: 900; text-transform: uppercase; color: #0f172a; letter-spacing: -0.3px; line-height: 1.15;">
            ${receipt.patient.full_name}
          </div>
          <!-- UHID & Demographics -->
          <div style="display: flex; align-items: center; gap: 4px; margin-top: 2px; line-height: 1.1;">
            <span style="font-family: monospace; font-size: 10px; font-weight: 800; background: #0f172a; color: #ffffff; padding: 1px 4px; border-radius: 2px; letter-spacing: 0.2px;">
              ${receipt.patient.patient_code}
            </span>
            <span style="font-size: 9.5px; font-weight: 700; color: #334155;">
              ${demographicsLine}
            </span>
          </div>
          <!-- Contact & Date -->
          <div style="font-size: 8px; font-weight: 600; color: #64748b; margin-top: 2px; line-height: 1;">
            ${receipt.patient.mobile ? `<span>Mob: <strong style="color: #0f172a;">${receipt.patient.mobile}</strong></span>` : ''}
            ${serviceDateFormatted ? `<span style="margin-left: 4px;">Date: ${serviceDateFormatted}</span>` : ''}
          </div>
        </div>

        <!-- Token Box & Visit Type -->
        <div style="text-align: right; flex-shrink: 0; display: flex; flex-direction: column; align-items: flex-end;">
          ${
            tokenNumber
              ? `
            <div style="background: #0284c7; color: #ffffff; border-radius: 4px; padding: 2px 5px; text-align: center; min-width: 22mm;">
              <span style="font-size: 6.5px; font-weight: 800; text-transform: uppercase; letter-spacing: 0.5px; display: block; opacity: 0.9;">TOKEN</span>
              <span style="font-family: monospace; font-size: 14px; font-weight: 900; line-height: 1; display: block;">${tokenNumber}</span>
            </div>
          `
              : ''
          }
          <span style="font-size: 7.5px; font-weight: 700; color: #475569; text-transform: uppercase; margin-top: 2px;">
            ${visitTypeLabel}
          </span>
        </div>
      </div>

      <!-- Doctor & Clinical Strip (Height ~11mm) -->
      <div style="background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 3px; padding: 2px 3.5px; display: flex; justify-content: space-between; align-items: center; line-height: 1.15;">
        <div style="min-width: 0; flex: 1;">
          <span style="font-size: 7px; font-weight: 700; color: #64748b; text-transform: uppercase; display: block;">Consulting Practitioner</span>
          <span class="truncate" style="font-size: 9.5px; font-weight: 800; color: #0f172a; display: block;">
            ${doctorName}
          </span>
          ${doctorReg ? `<span style="font-size: 7.5px; font-family: monospace; color: #475569;">${doctorReg}</span>` : ''}
        </div>
        <div style="text-align: right; flex-shrink: 0; font-size: 7.5px; color: #334155; font-weight: 600;">
          ${receipt.invoice.invoice_number ? `<div>Bill: <span style="font-family: monospace; font-weight: 700;">${receipt.invoice.invoice_number}</span></div>` : ''}
        </div>
      </div>

      <!-- Bottom Clinical Footer (Height ~6mm) -->
      <div style="border-top: 1px dashed #cbd5e1; padding-top: 1.5px; display: flex; justify-content: space-between; align-items: center; font-size: 8px; font-weight: 700; color: #334155; line-height: 1;">
        <div style="display: flex; gap: 6px;">
          <span>Blood: <strong style="color: #0f172a;">${bloodGroup || '—'}</strong></span>
          <span>·</span>
          <span>Allergies: <strong style="color: #0f172a;">${allergies || 'None Reported'}</strong></span>
        </div>
        <span style="font-size: 7px; color: #94a3b8; font-weight: 800; text-transform: uppercase;">HEALTHIVA CLINIC OS</span>
      </div>
    `
        : `
      <!-- ================= DESIGN B: EXECUTIVE MEDICAL CHART (HIGH-LEGIBILITY COLUMN) ================= -->
      <div style="display: flex; height: 100%; gap: 3.5mm;">
        <!-- Left Branding & Token Column (~26mm) -->
        <div style="width: 26mm; flex-shrink: 0; border-right: 1.5px solid #0f172a; padding-right: 2.5mm; display: flex; flex-direction: column; justify-content: space-between;">
          <div>
            ${receipt.clinic.logo_url ? `<img src="${receipt.clinic.logo_url}" style="width: 20px; height: 20px; object-fit: contain; margin-bottom: 2px;" alt="" />` : ''}
            <div style="font-size: 9px; font-weight: 900; text-transform: uppercase; color: #0f172a; line-height: 1.1; word-break: break-word;">
              ${receipt.clinic.name}
            </div>
            ${clinicPhone ? `<div style="font-size: 7px; color: #64748b; font-weight: 600; margin-top: 1px;">${clinicPhone}</div>` : ''}
          </div>
          <div>
            ${
              tokenNumber
                ? `
              <div style="background: #0f172a; color: #ffffff; border-radius: 3px; padding: 2px 3px; text-align: center;">
                <span style="font-size: 6px; font-weight: 800; text-transform: uppercase; display: block; letter-spacing: 0.5px;">TOKEN</span>
                <span style="font-family: monospace; font-size: 13px; font-weight: 900; line-height: 1; display: block;">${tokenNumber}</span>
              </div>
            `
                : ''
            }
            <div style="font-size: 7px; font-weight: 800; color: #0284c7; text-transform: uppercase; text-align: center; margin-top: 2px;">
              CHART STICKER
            </div>
          </div>
        </div>

        <!-- Right Patient Medical Details Column (~66mm) -->
        <div style="flex: 1; min-width: 0; display: flex; flex-direction: column; justify-content: space-between;">
          <!-- Top Row: Patient Name & Code -->
          <div>
            <div class="truncate" style="font-size: 13.5px; font-weight: 900; text-transform: uppercase; color: #0f172a; letter-spacing: -0.3px; line-height: 1.15;">
              ${receipt.patient.full_name}
            </div>
            <div style="display: flex; align-items: center; gap: 5px; margin-top: 2px;">
              <span style="font-family: monospace; font-size: 10px; font-weight: 800; color: #0284c7; background: #f0f9ff; border: 1px solid #bae6fd; padding: 1px 4px; border-radius: 2px;">
                UHID: ${receipt.patient.patient_code}
              </span>
              <span style="font-size: 9px; font-weight: 700; color: #334155;">
                ${demographicsLine}
              </span>
            </div>
          </div>

          <!-- Middle Row: Doctor & Contact Grid -->
          <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 4px; background: #f8fafc; padding: 2.5px 3.5px; border-radius: 3px; border: 1px solid #e2e8f0; line-height: 1.15;">
            <div class="truncate">
              <span style="font-size: 6.5px; font-weight: 700; color: #64748b; text-transform: uppercase; display: block;">Doctor</span>
              <span style="font-size: 9px; font-weight: 800; color: #0f172a;" class="truncate">${doctorName}</span>
            </div>
            <div style="text-align: right;">
              <span style="font-size: 6.5px; font-weight: 700; color: #64748b; text-transform: uppercase; display: block;">Contact / Date</span>
              <span style="font-size: 8px; font-weight: 700; color: #0f172a;">${receipt.patient.mobile || serviceDateFormatted || '—'}</span>
            </div>
          </div>

          <!-- Bottom Row: Clinical Highlights -->
          <div style="display: flex; justify-content: space-between; align-items: center; font-size: 7.5px; font-weight: 700; color: #334155; border-top: 1px solid #e2e8f0; padding-top: 1.5px;">
            <span>Blood: <strong style="color: #0f172a;">${bloodGroup || '—'}</strong></span>
            <span>Allergies: <strong style="color: #0f172a;">${allergies || 'None'}</strong></span>
            <span style="color: #94a3b8; font-family: monospace;">${serviceDateFormatted || ''}</span>
          </div>
        </div>
      </div>
    `
    }
  </div>
</body>
</html>`;
}

/**
 * Builds standalone, isolated HTML document for printing 80mm continuous thermal receipts.
 */
export function buildThermalPrintHtml(
  receipt: ReceiptData,
  printProfile: PrintProfile = 'actual_size'
): string {
  const isStandardSheet = printProfile === 'standard_sheet';
  const serviceDateFormatted = receipt.encounter.service_date
    ? new Date(receipt.encounter.service_date).toLocaleDateString('en-IN')
    : new Date(receipt.invoice.invoice_date).toLocaleDateString('en-IN');

  const doctorMeta = receipt.doctor.full_name
    ? `${receipt.doctor.full_name}${receipt.doctor.doctor_reg_no ? ` (${receipt.doctor.doctor_reg_no})` : ''}`
    : null;

  // Dynamic roll height in mm so short slips don't waste paper and multi-item slips don't clip
  const estimatedHeightMm = Math.max(
    135,
    108 +
      receipt.items.length * 7 +
      receipt.payments.length * 6 +
      (receipt.encounter.token_number ? 18 : 0) +
      (receipt.clinic.address ? 8 : 0)
  );

  return `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <title>${receipt.invoice.invoice_number || 'OPD'}_Thermal_Receipt</title>
  <style>
    @page {
      size: ${isStandardSheet ? 'A5 portrait' : `80mm ${estimatedHeightMm}mm`};
      margin: 0mm;
    }
    *, *::before, *::after {
      box-sizing: border-box;
      margin: 0;
      padding: 0;
      -webkit-print-color-adjust: exact !important;
      print-color-adjust: exact !important;
    }
    html, body {
      width: ${isStandardSheet ? '148mm' : '80mm'};
      max-width: ${isStandardSheet ? '148mm' : '80mm'};
      margin: 0 !important;
      padding: 0 !important;
      background: #ffffff;
      color: #0f172a;
      font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", "Courier New", monospace;
      font-size: 11px;
      line-height: 1.3;
    }
    @media print {
      html, body {
        width: ${isStandardSheet ? '148mm' : '80mm'} !important;
        max-width: ${isStandardSheet ? '148mm' : '80mm'} !important;
        margin: 0 !important;
        padding: 0 !important;
      }
    }
    .thermal-sheet-shell {
      width: 100%;
      border-collapse: collapse;
    }
    .thermal-sheet-spacer {
      height: 8mm;
    }
    .thermal-receipt {
      width: 80mm;
      max-width: 80mm;
      padding: 3mm 4mm;
      box-sizing: border-box;
      margin: 0;
      ${isStandardSheet ? 'zoom: 1.8;' : ''}
    }
    .thermal-line-item {
      break-inside: avoid;
      page-break-inside: avoid;
    }
    .dashed-divider {
      border-bottom: 1px dashed #64748b;
      margin: 6px 0;
    }
    .flex-row {
      display: flex;
      justify-content: space-between;
      align-items: flex-start;
    }
    .bold { font-weight: 700; }
    .black { font-weight: 900; }
    .truncate {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
  </style>
</head>
<body>
  ${isStandardSheet ? '<table class="thermal-sheet-shell"><thead><tr><td class="thermal-sheet-spacer"></td></tr></thead><tfoot><tr><td class="thermal-sheet-spacer"></td></tr></tfoot><tbody><tr><td style="padding: 0 2mm;">' : ''}
  <div class="thermal-receipt">
    <!-- Clinic Header -->
    <div style="text-align: center; padding-bottom: 2px;">
      ${receipt.clinic.logo_url ? `<img src="${receipt.clinic.logo_url}" style="max-height: 28px; max-width: 56mm; object-fit: contain; margin: 0 auto 3px auto; display: block;" alt="" />` : ''}
      <div style="font-size: 12.5px; font-weight: 900; text-transform: uppercase;">${receipt.clinic.name}</div>
      ${receipt.clinic.address ? `<div style="font-size: 9.5px; color: #475569; margin-top: 1px;">${receipt.clinic.address}</div>` : ''}
      ${receipt.clinic.phone ? `<div style="font-size: 9.5px; color: #475569;">Ph: ${receipt.clinic.phone}</div>` : ''}
      ${receipt.clinic.gstin ? `<div style="font-size: 9px; font-weight: 700; color: #475569; margin-top: 1px;">GSTIN: ${receipt.clinic.gstin}</div>` : ''}
    </div>

    <!-- Token Number Banner -->
    ${
      receipt.encounter.token_number
        ? `
      <div style="background: #f1f5f9; border: 1px solid #cbd5e1; border-radius: 4px; padding: 4px; text-align: center; margin: 6px 0;">
        <div style="font-size: 9px; font-weight: 700; text-transform: uppercase; color: #64748b; letter-spacing: 0.5px;">TOKEN NUMBER</div>
        <div style="font-size: 22px; font-weight: 900; color: #0f172a; line-height: 1.1;">${receipt.encounter.token_number}</div>
        <div style="font-size: 8.5px; font-weight: 700; text-transform: uppercase; color: #64748b; letter-spacing: 0.5px;">${receipt.encounter.visit_type.replace('_', ' ')}</div>
      </div>
    `
        : '<div class="dashed-divider"></div>'
    }

    <!-- Bill Meta -->
    <div style="font-size: 10px; line-height: 1.35; padding: 2px 0;">
      <div class="flex-row">
        <span style="color: #64748b;">Bill No:</span>
        <span class="bold">${receipt.invoice.invoice_number}</span>
      </div>
      <div class="flex-row">
        <span style="color: #64748b;">Date:</span>
        <span>${serviceDateFormatted}</span>
      </div>
      <div class="flex-row">
        <span style="color: #64748b;">Patient:</span>
        <span class="bold truncate" style="max-width: 50mm;">${receipt.patient.full_name}</span>
      </div>
      <div class="flex-row">
        <span style="color: #64748b;">UHID / Code:</span>
        <span>${receipt.patient.patient_code}</span>
      </div>
      ${
        doctorMeta
          ? `
        <div class="flex-row" style="margin-top: 1px;">
          <span style="color: #64748b;">Doctor:</span>
          <span class="bold truncate" style="max-width: 50mm;">${doctorMeta}</span>
        </div>
      `
          : ''
      }
    </div>

    <div class="dashed-divider"></div>

    <!-- Itemized Charges -->
    <div>
      <div class="flex-row bold" style="font-size: 9.5px; color: #64748b; padding-bottom: 2px;">
        <span>Particulars</span>
        <span>Amount</span>
      </div>
      <div style="font-size: 10px; line-height: 1.35;">
        ${receipt.items
          .map(
            (item) => `
          <div class="flex-row thermal-line-item">
            <span class="truncate" style="max-width: 50mm;">${item.description}${item.quantity > 1 ? ` x${item.quantity}` : ''}</span>
            <span class="bold" style="flex-shrink: 0;">${item.is_waived ? 'WAIVED' : formatPaiseToRupees(item.total_paise)}</span>
          </div>
        `
          )
          .join('')}
      </div>
    </div>

    <div class="dashed-divider"></div>

    <!-- Summary Totals -->
    <div style="font-size: 10px; line-height: 1.35;">
      <div class="flex-row">
        <span style="color: #64748b;">Subtotal:</span>
        <span>${formatPaiseToRupees(receipt.invoice.subtotal_paise)}</span>
      </div>
      ${
        receipt.invoice.discount_paise > 0
          ? `
        <div class="flex-row bold" style="color: #047857;">
          <span>Discount:</span>
          <span>-${formatPaiseToRupees(receipt.invoice.discount_paise)}</span>
        </div>
      `
          : ''
      }
      ${
        receipt.invoice.tax_paise > 0
          ? `
        <div class="flex-row">
          <span style="color: #64748b;">Tax:</span>
          <span>+${formatPaiseToRupees(receipt.invoice.tax_paise)}</span>
        </div>
      `
          : ''
      }
      <div class="flex-row black" style="font-size: 11.5px; border-top: 1px solid #cbd5e1; padding-top: 2px; margin-top: 2px;">
        <span>Total:</span>
        <span>${formatPaiseToRupees(receipt.invoice.total_paise)}</span>
      </div>
      <div class="flex-row black" style="font-size: 11px; color: #047857;">
        <span>Paid:</span>
        <span>${formatPaiseToRupees(receipt.invoice.net_paid_paise)}</span>
      </div>
      ${
        receipt.invoice.balance_paise > 0
          ? `
        <div class="flex-row black" style="font-size: 11px; color: #e11d48;">
          <span>Balance Due:</span>
          <span>${formatPaiseToRupees(receipt.invoice.balance_paise)}</span>
        </div>
      `
          : ''
      }
    </div>

    <!-- Payments Breakdown -->
    <div style="font-size: 9.5px; margin-top: 4px; line-height: 1.25;">
      ${
        receipt.invoice.is_fee_waived
          ? `
        <div style="background: #f1f5f9; padding: 3px 5px; border-radius: 3px;">
          <span class="bold">Fee Waived:</span> ${receipt.invoice.waiver_reason}
        </div>
      `
          : receipt.payments
              .map(
                (p) => `
        <div class="flex-row" style="color: #475569;">
          <span>${p.payment_type.toUpperCase()} (${p.payment_method.toUpperCase()})${p.transaction_reference ? ` Ref: ${p.transaction_reference}` : ''}:</span>
          <span class="bold" style="color: #0f172a;">${formatPaiseToRupees(p.amount_paise)}</span>
        </div>
      `
              )
              .join('')
      }
    </div>

    <div class="dashed-divider"></div>

    <!-- Footer -->
    <div style="text-align: center; font-size: 8.5px; color: #64748b; padding-top: 2px;">
      <div>Please preserve this slip for your OPD consultation.</div>
      <div class="bold" style="color: #334155; margin-top: 2px;">${receipt.clinic.name || 'Healthiva Clinic'}</div>
    </div>
  </div>
  ${isStandardSheet ? '</td></tr></tbody></table>' : ''}
</body>
</html>`;
}

/**
 * Builds standalone, isolated HTML document for printing Standard A4 Tax Invoices.
 */
export function buildA4PrintHtml(
  receipt: ReceiptData,
  _printProfile: PrintProfile = 'actual_size'
): string {
  void _printProfile;
  const serviceDateFormatted = receipt.encounter.service_date
    ? new Date(receipt.encounter.service_date).toLocaleDateString('en-IN')
    : new Date(receipt.invoice.invoice_date).toLocaleDateString('en-IN');

  return `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <title>${receipt.invoice.invoice_number || 'OPD'}_Tax_Invoice</title>
  <style>
    @page {
      size: A4 portrait;
      margin: 0mm;
    }
    *, *::before, *::after {
      box-sizing: border-box;
      margin: 0;
      padding: 0;
      -webkit-print-color-adjust: exact !important;
      print-color-adjust: exact !important;
    }
    html, body {
      width: 210mm;
      margin: 0 !important;
      padding: 0 !important;
      background: #ffffff;
      color: #0f172a;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
      font-size: 11.5px;
      line-height: 1.4;
    }
    @media print {
      html, body {
        width: 210mm !important;
        margin: 0 !important;
        padding: 0 !important;
      }
    }
    .a4-page-shell {
      width: 100%;
      border-collapse: collapse;
    }
    .a4-page-spacer {
      height: 12mm;
    }
    .a4-container {
      width: 100%;
      max-width: 100%;
      padding: 0 15mm;
      margin: 0;
    }
    .truncate {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    thead {
      display: table-header-group;
    }
    tr, .a4-summary, .a4-footer {
      break-inside: avoid;
      page-break-inside: avoid;
    }
  </style>
</head>
<body>
  <table class="a4-page-shell">
    <thead>
      <tr><td class="a4-page-spacer"></td></tr>
    </thead>
    <tfoot>
      <tr><td class="a4-page-spacer"></td></tr>
    </tfoot>
    <tbody>
      <tr>
        <td>
          <div class="a4-container">
    <!-- Header -->
    <div style="display: flex; justify-content: space-between; align-items: flex-start; border-bottom: 2px solid #0f172a; padding-bottom: 12px; margin-bottom: 12px;">
      <div style="display: flex; align-items: flex-start; gap: 10px;">
        ${receipt.clinic.logo_url ? `<img src="${receipt.clinic.logo_url}" style="max-height: 44px; max-width: 90px; object-fit: contain; border-radius: 4px; flex-shrink: 0;" alt="" />` : ''}
        <div>
          <h1 style="font-size: 18px; font-weight: 900; color: #0f172a; text-transform: uppercase;">${receipt.clinic.name}</h1>
          ${receipt.clinic.address ? `<p style="font-size: 11px; color: #475569; margin-top: 2px;">${receipt.clinic.address}</p>` : ''}
          <div style="font-size: 11px; color: #64748b; margin-top: 4px; display: flex; gap: 12px;">
            ${receipt.clinic.phone ? `<span>Phone: ${receipt.clinic.phone}</span>` : ''}
            ${receipt.clinic.email ? `<span>Email: ${receipt.clinic.email}</span>` : ''}
          </div>
          ${receipt.clinic.gstin ? `<p style="font-size: 10.5px; font-weight: 700; color: #334155; margin-top: 3px;">GSTIN: ${receipt.clinic.gstin}</p>` : ''}
        </div>
      </div>
      <div style="text-align: right;">
        <span style="display: inline-block; padding: 3px 8px; border-radius: 4px; background: #f1f5f9; color: #0f172a; font-weight: 800; font-size: 10.5px; text-transform: uppercase; letter-spacing: 0.5px; margin-bottom: 4px;">
          ${receipt.invoice.is_fee_waived ? 'Fee Waiver Slip' : 'OPD Consultation Invoice'}
        </span>
        <div style="font-family: monospace; font-weight: 900; font-size: 13px; color: #0f172a;">${receipt.invoice.invoice_number}</div>
        <div style="font-size: 11px; color: #64748b; margin-top: 2px;">Date: ${serviceDateFormatted}</div>
        ${
          receipt.encounter.token_number
            ? `
          <div style="margin-top: 6px; display: inline-flex; align-items: center; gap: 6px; padding: 2px 8px; border-radius: 4px; background: #042451; color: #ffffff; font-family: monospace; font-weight: 900; font-size: 13px;">
            <span>TOKEN</span>
            <span>${receipt.encounter.token_number}</span>
          </div>
        `
            : ''
        }
      </div>
    </div>

    <!-- Patient & Doctor Two-Column Meta -->
    <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 16px; border-bottom: 1px solid #e2e8f0; padding-bottom: 12px; margin-bottom: 14px;">
      <div>
        <span style="font-size: 9.5px; font-weight: 800; color: #94a3b8; text-transform: uppercase; letter-spacing: 0.5px; display: block; margin-bottom: 3px;">
          Patient Details
        </span>
        <div style="font-weight: 800; font-size: 13px; color: #0f172a;">${receipt.patient.full_name}</div>
        <div style="color: #475569; margin-top: 2px;">
          UHID: <span style="font-family: monospace; font-weight: 800; color: #0f172a;">${receipt.patient.patient_code}</span>
        </div>
        ${receipt.patient.mobile ? `<div>Phone: ${receipt.patient.mobile}</div>` : ''}
        ${receipt.patient.gender ? `<div style="text-transform: capitalize;">Gender: ${receipt.patient.gender}</div>` : ''}
      </div>

      <div>
        <span style="font-size: 9.5px; font-weight: 800; color: #94a3b8; text-transform: uppercase; letter-spacing: 0.5px; display: block; margin-bottom: 3px;">
          Consulting Practitioner
        </span>
        <div style="font-weight: 800; font-size: 13px; color: #0f172a;">
          ${receipt.doctor.full_name || 'Attending Physician'}
        </div>
        ${
          receipt.doctor.doctor_reg_no
            ? `
          <div style="color: #475569; margin-top: 2px;">
            NMC Reg No: <span style="font-family: monospace; font-weight: 700; color: #0f172a;">${receipt.doctor.doctor_reg_no}</span>
          </div>
        `
            : ''
        }
        <div style="color: #64748b; margin-top: 2px; text-transform: capitalize;">
          Visit: ${receipt.encounter.visit_type.replace('_', ' ')}
        </div>
      </div>
    </div>

    <!-- Line Items Table -->
    <div style="margin-bottom: 16px;">
      <table style="width: 100%; border-collapse: collapse; text-align: left;">
        <thead>
          <tr style="border-bottom: 1.5px solid #0f172a; font-size: 10px; font-weight: 800; color: #64748b; text-transform: uppercase; letter-spacing: 0.5px;">
            <th style="padding: 6px 4px;">#</th>
            <th style="padding: 6px 4px;">Description</th>
            <th style="padding: 6px 4px; text-align: right;">Unit Price</th>
            <th style="padding: 6px 4px; text-align: right;">Qty</th>
            <th style="padding: 6px 4px; text-align: right;">Discount</th>
            <th style="padding: 6px 4px; text-align: right;">GST / Tax</th>
            <th style="padding: 6px 4px; text-align: right;">Total</th>
          </tr>
        </thead>
        <tbody>
          ${receipt.items
            .map(
              (item, idx) => `
            <tr style="border-bottom: 1px solid #f1f5f9;">
              <td style="padding: 7px 4px; color: #94a3b8; font-family: monospace;">${idx + 1}</td>
              <td style="padding: 7px 4px; font-weight: 700; color: #0f172a;">${item.description}</td>
              <td style="padding: 7px 4px; text-align: right; font-family: monospace;">${formatPaiseToRupees(item.unit_price_paise)}</td>
              <td style="padding: 7px 4px; text-align: right; font-family: monospace;">${item.quantity}</td>
              <td style="padding: 7px 4px; text-align: right; font-family: monospace; color: #047857;">
                ${item.discount_paise > 0 ? `-${formatPaiseToRupees(item.discount_paise)}` : '—'}
              </td>
              <td style="padding: 7px 4px; text-align: right; font-family: monospace; color: #64748b;">
                ${item.tax_paise > 0 ? `+${formatPaiseToRupees(item.tax_paise)}` : '—'}
              </td>
              <td style="padding: 7px 4px; text-align: right; font-family: monospace; font-weight: 800; color: #0f172a;">
                ${item.is_waived ? 'WAIVED' : formatPaiseToRupees(item.total_paise)}
              </td>
            </tr>
          `
            )
            .join('')}
        </tbody>
      </table>
    </div>

    <!-- Totals & Payments Summary -->
    <div style="border-top: 1px solid #0f172a; padding-top: 12px; display: flex; justify-content: space-between; align-items: flex-start; margin-bottom: 24px;">
      <div style="width: 50%; padding-right: 16px;">
        <span style="font-size: 10px; font-weight: 800; color: #94a3b8; text-transform: uppercase; letter-spacing: 0.5px; display: block; margin-bottom: 4px;">
          Payment Transactions
        </span>
        ${
          receipt.invoice.is_fee_waived
            ? `
          <div style="background: #fef3c7; color: #92400e; padding: 8px; border-radius: 6px; font-size: 11px;">
            <span style="font-weight: 700;">Consultation Fee Waived:</span> ${receipt.invoice.waiver_reason}
          </div>
        `
            : receipt.payments
                .map(
                  (p, idx) => `
          <div key="${p.id || idx}" style="font-size: 11px; color: #475569; display: flex; justify-content: space-between; margin-bottom: 2px;">
            <span>
              ${p.payment_type.toUpperCase()} (${p.payment_method.toUpperCase()})${p.transaction_reference ? ` Ref: ${p.transaction_reference}` : ''}:
            </span>
            <span style="font-weight: 700; color: #0f172a; font-family: monospace;">
              ${formatPaiseToRupees(p.amount_paise)}
            </span>
          </div>
        `
                )
                .join('')
        }
      </div>

      <div style="width: 45%; max-width: 250px; text-align: right; font-family: monospace; font-size: 11.5px; line-height: 1.5;">
        <div style="display: flex; justify-content: space-between; color: #64748b;">
          <span>Subtotal:</span>
          <span>${formatPaiseToRupees(receipt.invoice.subtotal_paise)}</span>
        </div>
        ${
          receipt.invoice.discount_paise > 0
            ? `
          <div style="display: flex; justify-content: space-between; color: #047857; font-weight: 700;">
            <span>Discount:</span>
            <span>-${formatPaiseToRupees(receipt.invoice.discount_paise)}</span>
          </div>
        `
            : ''
        }
        ${
          receipt.invoice.tax_paise > 0
            ? `
          <div style="display: flex; justify-content: space-between; color: #64748b;">
            <span>GST / Tax:</span>
            <span>+${formatPaiseToRupees(receipt.invoice.tax_paise)}</span>
          </div>
        `
            : ''
        }
        <div style="display: flex; justify-content: space-between; font-size: 13.5px; font-weight: 900; border-top: 1.5px solid #0f172a; padding-top: 4px; margin-top: 4px; color: #0f172a;">
          <span>Total Amount:</span>
          <span>${formatPaiseToRupees(receipt.invoice.total_paise)}</span>
        </div>
        <div style="display: flex; justify-content: space-between; font-weight: 800; color: #047857;">
          <span>Total Paid:</span>
          <span>${formatPaiseToRupees(receipt.invoice.net_paid_paise)}</span>
        </div>
        ${
          receipt.invoice.balance_paise > 0
            ? `
          <div style="display: flex; justify-content: space-between; font-weight: 800; color: #e11d48;">
            <span>Balance Due:</span>
            <span>${formatPaiseToRupees(receipt.invoice.balance_paise)}</span>
          </div>
        `
            : ''
        }
      </div>
    </div>

    <!-- Footer Signature -->
    <div class="a4-footer" style="margin-top: 40px; padding-top: 16px; border-top: 1px solid #e2e8f0; display: flex; justify-content: space-between; align-items: flex-end; font-size: 10px; color: #64748b;">
      <div>
        Generated by ${receipt.clinic.name || 'Healthiva Clinic'} on ${new Date(receipt.generated_at).toLocaleString('en-IN')}
      </div>
      <div style="text-align: right;">
        <div style="height: 36px; border-bottom: 1px solid #94a3b8; width: 140px; margin-bottom: 4px;"></div>
        <span style="font-weight: 700;">Authorized Signatory</span>
      </div>
    </div>
          </div>
        </td>
      </tr>
    </tbody>
  </table>
</body>
</html>`;
}

/**
 * Universal isolated print executor for ALL formats.
 *
 * Strict Invariants:
 *  1. Never uses `visibility: hidden`, `width: 0`, or `height: 0` on the iframe.
 *     Chromium marks unrendered/invisible iframes as non-printable, resulting in blank white pages.
 *  2. Positions iframe fixed off-screen at `left: -10000px` with real layout dimensions.
 *  3. Injects 100% self-contained HTML (zero dashboard DOM, zero parent modals).
 *  4. Waits for document ready and `fonts.ready` before invoking print.
 */
export function executeIsolatedPrint(htmlContent: string) {
  const existing = document.getElementById('healthiva-isolated-print-frame');
  if (existing && existing.parentNode) {
    existing.parentNode.removeChild(existing);
  }
  const iframe = document.createElement('iframe');
  iframe.id = 'healthiva-isolated-print-frame';
  iframe.style.position = 'fixed';
  iframe.style.left = '-10000px';
  iframe.style.top = '0';
  iframe.style.width = '1000px';
  iframe.style.height = '1000px';
  iframe.style.border = '0';
  iframe.style.opacity = '0';
  iframe.style.pointerEvents = 'none';
  iframe.setAttribute('aria-hidden', 'true');
  iframe.setAttribute('tabindex', '-1');
  document.body.appendChild(iframe);

  const frameDoc = iframe.contentWindow?.document || iframe.contentDocument;
  const frameWin = iframe.contentWindow;
  if (!frameDoc || !frameWin) {
    console.error('Failed to access print iframe document');
    return;
  }

  frameDoc.open();
  frameDoc.write(htmlContent);
  frameDoc.close();

  let printed = false;
  const doPrint = () => {
    if (printed) return;
    printed = true;
    try {
      frameWin.focus();
      frameWin.print();
    } catch (err) {
      console.error('Error invoking isolated print:', err);
    }
  };

  const imgs = Array.from(frameDoc.querySelectorAll('img'));
  const imgPromises = imgs.map(
    (img) =>
      new Promise<void>((resolve) => {
        if (img.complete) {
          resolve();
          return;
        }
        img.addEventListener('load', () => resolve(), { once: true });
        img.addEventListener('error', () => resolve(), { once: true });
      })
  );
  const fontsPromise =
    frameWin.document.fonts && frameWin.document.fonts.ready
      ? frameWin.document.fonts.ready.catch(() => undefined)
      : Promise.resolve();

  Promise.race([
    Promise.all([fontsPromise, ...imgPromises]),
    new Promise<void>((resolve) => setTimeout(resolve, 1200)),
  ]).then(() => {
    setTimeout(doPrint, 120);
  });
}

export function ReceiptModal({
  invoiceId,
  clinicId,
  initialFormat = 'thermal_80mm',
  token,
  onClose,
}: ReceiptModalProps) {
  // Prevent background page scrolling while modal is open
  useModalScrollLock(true);

  const [format, setFormat] = useState<ReceiptFormat>(initialFormat);
  const [labelDesign, setLabelDesign] = useState<LabelDesignVariant>('design_a');
  const [printProfile, setPrintProfile] = useState<PrintProfile>(() => {
    if (typeof window === 'undefined') return 'actual_size';
    try {
      const saved = window.localStorage.getItem(PRINT_PROFILE_STORAGE_KEY);
      return saved === 'standard_sheet' ? 'standard_sheet' : 'actual_size';
    } catch {
      return 'actual_size';
    }
  });
  const [receipt, setReceipt] = useState<ReceiptData | null>(null);

  const handleProfileChange = (next: PrintProfile) => {
    setPrintProfile(next);
    try {
      window.localStorage.setItem(PRINT_PROFILE_STORAGE_KEY, next);
    } catch {
      // Ignore storage errors in restricted environments
    }
  };
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setFormat(initialFormat);
  }, [initialFormat]);

  useEffect(() => {
    let isMounted = true;
    async function loadReceipt() {
      setLoading(true);
      setError(null);
      try {
        const queryParams = new URLSearchParams({
          invoice_id: invoiceId,
          receipt: 'true',
          format,
        });
        if (clinicId) {
          queryParams.set('clinic_id', clinicId);
        }

        const payload = await apiFetch<ReceiptData>(`/api/billing?${queryParams.toString()}`, {
          method: 'GET',
          token,
        });

        if (!isMounted) return;

        if (!payload.success || !payload.data) {
          setError(payload.error || 'Failed to load receipt details.');
        } else {
          setReceipt(payload.data);
        }
      } catch (err: any) {
        if (!isMounted) return;
        setError(err?.message || 'Error loading receipt.');
      } finally {
        if (isMounted) setLoading(false);
      }
    }

    loadReceipt();
    return () => {
      isMounted = false;
    };
  }, [invoiceId, clinicId, format, token]);

  const handlePrint = () => {
    if (!receipt) return;

    if (format === 'chart_label') {
      const html = buildLabelPrintHtml(labelDesign, receipt, printProfile);
      executeIsolatedPrint(html);
    } else if (format === 'thermal_80mm') {
      const html = buildThermalPrintHtml(receipt, printProfile);
      executeIsolatedPrint(html);
    } else {
      const html = buildA4PrintHtml(receipt, printProfile);
      executeIsolatedPrint(html);
    }
  };

  // Intercept Ctrl+P / Cmd+P while Receipt Modal is active to execute isolated print, and Escape to close
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
        return;
      }
      if ((e.ctrlKey || e.metaKey) && (e.key === 'p' || e.key === 'P')) {
        e.preventDefault();
        e.stopPropagation();
        handlePrint();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [receipt, format, labelDesign, printProfile, onClose]);

  return (
    <div
      className="fixed inset-0 z-[60] flex items-center justify-center p-3 sm:p-4 bg-slate-900/60 backdrop-blur-xs overflow-y-auto"
      data-testid="receipt-modal"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="relative w-full max-w-2xl bg-white rounded-3xl shadow-2xl border border-slate-200 overflow-hidden flex flex-col max-h-[92vh]">
        {/* Modal Header & Format Switcher */}
        <div className="px-5 py-4 border-b border-slate-100 flex flex-wrap items-center justify-between gap-3 bg-slate-50/70">
          <div className="flex items-center gap-2.5">
            <div className="w-8 h-8 rounded-xl bg-[#009fe3]/10 text-[#009fe3] flex items-center justify-center">
              <FileTextIcon className="w-4 h-4" />
            </div>
            <div>
              <h2 className="text-sm font-extrabold text-slate-900">
                {receipt?.invoice.invoice_number || 'OPD Receipt'}
              </h2>
              <p className="text-[11px] text-slate-500 font-medium">
                {format === 'thermal_80mm'
                  ? '80mm Thermal Slip'
                  : format === 'chart_label'
                  ? 'Patient Chart Label (100×50mm Sticker)'
                  : 'Standard A4 Tax Invoice'}
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2 w-full sm:w-auto justify-end">
            {/* Format Toggle */}
            <div className="inline-flex flex-wrap rounded-xl bg-slate-200/80 p-0.5 text-xs font-bold text-slate-600">
              <button
                type="button"
                onClick={() => setFormat('thermal_80mm')}
                className={`px-2.5 py-1 rounded-lg transition-colors cursor-pointer ${
                  format === 'thermal_80mm' ? 'bg-white text-slate-900 shadow-2xs' : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                80mm Thermal
              </button>
              <button
                type="button"
                onClick={() => setFormat('standard_a4')}
                className={`px-2.5 py-1 rounded-lg transition-colors cursor-pointer ${
                  format === 'standard_a4' ? 'bg-white text-slate-900 shadow-2xs' : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                Standard A4
              </button>
              <button
                type="button"
                onClick={() => setFormat('chart_label')}
                className={`px-2.5 py-1 rounded-lg transition-colors cursor-pointer ${
                  format === 'chart_label' ? 'bg-white text-slate-900 shadow-2xs' : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                Chart Label (100×50mm)
              </button>
            </div>

            <button
              type="button"
              onClick={handlePrint}
              disabled={loading || !receipt}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-[#009fe3] hover:bg-[#008bc7] text-white text-xs font-bold shadow-2xs transition-colors cursor-pointer disabled:opacity-50"
              title="Print Receipt"
            >
              <PrinterIcon className="w-3.5 h-3.5" />
              <span>Print</span>
            </button>

            <button
              type="button"
              onClick={onClose}
              className="p-1.5 text-slate-400 hover:text-slate-600 rounded-lg hover:bg-slate-100 transition-colors cursor-pointer"
              title="Close"
            >
              <XIcon className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Compact Print Profile Selector Bar */}
        <div className="px-5 py-2 bg-white border-b border-slate-100 flex flex-wrap items-center justify-between gap-2 text-xs">
          <div className="flex items-center gap-2">
            <span className="font-extrabold text-slate-600 uppercase tracking-wider text-[10px]">
              Print Profile:
            </span>
            <div className="inline-flex rounded-lg bg-slate-100 p-0.5 border border-slate-200/80">
              <button
                type="button"
                data-testid="print-profile-actual"
                onClick={() => handleProfileChange('actual_size')}
                className={`px-2.5 py-1 rounded-md text-[11px] font-bold transition-all cursor-pointer ${
                  printProfile === 'actual_size'
                    ? 'bg-white text-slate-900 shadow-2xs'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                Actual Size
              </button>
              <button
                type="button"
                data-testid="print-profile-standard"
                onClick={() => handleProfileChange('standard_sheet')}
                className={`px-2.5 py-1 rounded-md text-[11px] font-bold transition-all cursor-pointer ${
                  printProfile === 'standard_sheet'
                    ? 'bg-white text-slate-900 shadow-2xs'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                Standard Sheet
              </button>
            </div>
          </div>
          <span className="text-[10px] text-slate-500 font-semibold">
            {printProfile === 'actual_size'
              ? format === 'thermal_80mm'
                ? '80mm Roll • 100%'
                : format === 'chart_label'
                ? '100×50mm Label • 100%'
                : 'A4 Portrait • 100%'
              : format === 'thermal_80mm'
              ? 'A5 Portrait • 125% scale'
              : format === 'chart_label'
              ? 'A5 Landscape • 200% scale'
              : 'A4 Portrait • 100% scale'}
          </span>
        </div>

        {/* Sub-toolbar: Design Selection for Chart Label (100x50mm) */}
        {format === 'chart_label' && (
          <div className="px-5 py-2.5 bg-sky-50/60 border-b border-sky-100/80 flex items-center justify-between text-xs">
            <div className="flex items-center gap-2">
              <span className="font-extrabold text-slate-700 uppercase tracking-wider text-[10px]">
                Sticker Design:
              </span>
              <div className="inline-flex rounded-lg bg-white/90 p-0.5 border border-slate-200/80 shadow-2xs">
                <button
                  type="button"
                  onClick={() => setLabelDesign('design_a')}
                  className={`px-2.5 py-1 rounded-md text-[11px] font-bold transition-all cursor-pointer ${
                    labelDesign === 'design_a'
                      ? 'bg-slate-900 text-white shadow-xs'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                  data-testid="select-design-a"
                >
                  Design A · Clinical Summary
                </button>
                <button
                  type="button"
                  onClick={() => setLabelDesign('design_b')}
                  className={`px-2.5 py-1 rounded-md text-[11px] font-bold transition-all cursor-pointer ${
                    labelDesign === 'design_b'
                      ? 'bg-slate-900 text-white shadow-xs'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                  data-testid="select-design-b"
                >
                  Design B · File Chart Header
                </button>
              </div>
            </div>
            <div className="text-[10px] text-slate-500 font-semibold hidden sm:block">
              100mm × 50mm Thermal Sticker · 1 Label per Print
            </div>
          </div>
        )}

        {/* Modal Body Preview */}
        <div className="p-5 overflow-y-auto flex-1 bg-slate-50/30 flex justify-center">
          {loading ? (
            <div className="py-16 text-center text-xs text-slate-400 font-semibold animate-pulse">
              Generating receipt slip...
            </div>
          ) : error ? (
            <div className="py-12 px-4 text-center max-w-sm">
              <AlertCircleIcon className="w-8 h-8 text-rose-500 mx-auto mb-2" />
              <div className="text-xs font-bold text-slate-800">{error}</div>
              <button
                type="button"
                onClick={onClose}
                className="mt-4 px-3 py-1.5 rounded-xl bg-slate-200 text-xs font-bold text-slate-700 cursor-pointer"
              >
                Close
              </button>
            </div>
          ) : receipt ? (
            format === 'thermal_80mm' ? (
              /* ========================================================== */
              /* 1. THERMAL 80mm RECEIPT SLIP PREVIEW                       */
              /* ========================================================== */
              <div
                className="w-full max-w-[340px] bg-white rounded-2xl border border-slate-200 shadow-sm p-4 font-mono text-[11px] leading-tight text-slate-900"
                data-testid="thermal-80mm-preview"
              >
                {/* Clinic Header */}
                <div className="text-center pb-2.5 border-b border-dashed border-slate-300">
                  <h3 className="font-extrabold text-xs uppercase tracking-tight text-slate-900">
                    {receipt.clinic.name}
                  </h3>
                  {receipt.clinic.address && (
                    <p className="text-[10px] text-slate-600 mt-0.5">{receipt.clinic.address}</p>
                  )}
                  {receipt.clinic.phone && (
                    <p className="text-[10px] text-slate-600">Ph: {receipt.clinic.phone}</p>
                  )}
                  {receipt.clinic.gstin && (
                    <p className="text-[9px] text-slate-500 font-bold mt-0.5">GSTIN: {receipt.clinic.gstin}</p>
                  )}
                </div>

                {/* Big Token Number Banner */}
                {receipt.encounter.token_number && (
                  <div className="my-2.5 py-2 px-3 bg-slate-100 rounded-xl text-center border border-slate-200">
                    <span className="text-[10px] uppercase font-bold text-slate-500 block">
                      Token Number
                    </span>
                    <span className="text-2xl font-black tracking-wider text-slate-900 block font-mono">
                      {receipt.encounter.token_number}
                    </span>
                    <span className="text-[9px] font-bold text-slate-500 uppercase tracking-widest mt-0.5 block">
                      {receipt.encounter.visit_type.replace('_', ' ')}
                    </span>
                  </div>
                )}

                {/* Patient & Doctor Meta */}
                <div className="py-2 border-b border-dashed border-slate-300 space-y-1 text-[10px]">
                  <div className="flex justify-between">
                    <span className="text-slate-500">Bill No:</span>
                    <span className="font-bold">{receipt.invoice.invoice_number}</span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-slate-500">Date:</span>
                    <span>{new Date(receipt.invoice.invoice_date).toLocaleDateString('en-IN')}</span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-slate-500">Patient:</span>
                    <span className="font-bold truncate max-w-[170px]">{receipt.patient.full_name}</span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-slate-500">UHID / Code:</span>
                    <span>{receipt.patient.patient_code}</span>
                  </div>
                  {receipt.doctor.full_name && (
                    <div className="flex justify-between pt-0.5">
                      <span className="text-slate-500">Doctor:</span>
                      <span className="font-bold truncate max-w-[170px]">
                        {receipt.doctor.full_name}
                        {receipt.doctor.doctor_reg_no ? ` (${receipt.doctor.doctor_reg_no})` : ''}
                      </span>
                    </div>
                  )}
                </div>

                {/* Itemized Charges */}
                <div className="py-2 border-b border-dashed border-slate-300">
                  <div className="flex justify-between text-[10px] font-bold text-slate-500 pb-1">
                    <span>Particulars</span>
                    <span>Amount</span>
                  </div>
                  <div className="space-y-1">
                    {receipt.items.map((item) => (
                      <div key={item.id} className="flex justify-between text-[10px]">
                        <span className="truncate pr-2 max-w-[190px]">
                          {item.description} {item.quantity > 1 ? `x${item.quantity}` : ''}
                        </span>
                        <span className="font-bold shrink-0">
                          {item.is_waived ? 'WAIVED' : formatPaiseToRupees(item.total_paise)}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>

                {/* Summary Totals */}
                <div className="py-2 border-b border-dashed border-slate-300 space-y-1 text-[10px]">
                  <div className="flex justify-between">
                    <span className="text-slate-500">Subtotal:</span>
                    <span>{formatPaiseToRupees(receipt.invoice.subtotal_paise)}</span>
                  </div>
                  {receipt.invoice.discount_paise > 0 && (
                    <div className="flex justify-between text-emerald-700 font-bold">
                      <span>Discount:</span>
                      <span>-{formatPaiseToRupees(receipt.invoice.discount_paise)}</span>
                    </div>
                  )}
                  {receipt.invoice.tax_paise > 0 && (
                    <div className="flex justify-between">
                      <span className="text-slate-500">Tax:</span>
                      <span>+{formatPaiseToRupees(receipt.invoice.tax_paise)}</span>
                    </div>
                  )}
                  <div className="flex justify-between text-xs font-black pt-1 border-t border-slate-200">
                    <span>Total:</span>
                    <span>{formatPaiseToRupees(receipt.invoice.total_paise)}</span>
                  </div>
                  <div className="flex justify-between text-xs font-black text-emerald-700">
                    <span>Paid:</span>
                    <span>{formatPaiseToRupees(receipt.invoice.net_paid_paise)}</span>
                  </div>
                  {receipt.invoice.balance_paise > 0 && (
                    <div className="flex justify-between text-xs font-black text-rose-600">
                      <span>Balance Due:</span>
                      <span>{formatPaiseToRupees(receipt.invoice.balance_paise)}</span>
                    </div>
                  )}
                </div>

                {/* Payment Breakdown / Waiver Note */}
                <div className="py-2 text-[10px] space-y-0.5">
                  {receipt.invoice.is_fee_waived ? (
                    <div className="bg-slate-100 p-1.5 rounded text-[9.5px] text-slate-700">
                      <span className="font-bold">Fee Waived:</span> {receipt.invoice.waiver_reason}
                    </div>
                  ) : (
                    receipt.payments.map((p, idx) => (
                      <div key={p.id || idx} className="flex justify-between text-slate-600">
                        <span>
                          {p.payment_type.toUpperCase()} ({p.payment_method.toUpperCase()})
                          {p.transaction_reference ? ` Ref: ${p.transaction_reference}` : ''}:
                        </span>
                        <span className="font-bold text-slate-900">
                          {formatPaiseToRupees(p.amount_paise)}
                        </span>
                      </div>
                    ))
                  )}
                </div>

                {/* Footer */}
                <div className="pt-2 text-center text-[9px] text-slate-400 border-t border-dashed border-slate-300">
                  <p>Please preserve this slip for your OPD consultation.</p>
                  <p className="font-bold text-slate-500">{receipt.clinic.name || 'Healthiva Clinic'}</p>
                </div>
              </div>
            ) : format === 'chart_label' ? (
              /* ========================================================== */
              /* 2. PATIENT CHART LABEL (100mm × 50mm THERMAL STICKER)     */
              /* ========================================================== */
              <div
                className="bg-white border-2 border-slate-300 rounded-xl shadow-sm text-slate-900 font-sans mx-auto overflow-hidden"
                style={{
                  width: '100mm',
                  height: '50mm',
                  maxHeight: '50mm',
                  boxSizing: 'border-box',
                  padding: '2.2mm 2.8mm',
                }}
                data-testid="patient-chart-label"
              >
                {labelDesign === 'design_a' ? (
                  /* ================= DESIGN A: CLINICAL SUMMARY (STRUCTURED GRID) ================= */
                  <div className="h-full flex flex-col justify-between select-none">
                    {/* Top Clinic Header (Height ~8mm) */}
                    <div className="flex justify-between items-center border-b-[1.5px] border-slate-900 pb-0.5 leading-none">
                      <div className="flex items-center gap-1.5 max-w-[68mm] truncate">
                        {receipt.clinic.logo_url && (
                          <img
                            src={receipt.clinic.logo_url}
                            alt=""
                            className="w-4 h-4 object-contain rounded-xs"
                          />
                        )}
                        <span className="text-[10px] font-black uppercase text-slate-900 tracking-tight truncate">
                          {receipt.clinic.name}
                        </span>
                        {receipt.clinic.phone && (
                          <span className="text-[7.5px] font-bold text-slate-500 truncate">
                            Ph: {receipt.clinic.phone}
                          </span>
                        )}
                      </div>
                      <span className="text-[7.5px] font-extrabold uppercase text-[#009fe3] bg-sky-50 px-1.5 py-0.5 rounded-xs shrink-0 tracking-wider">
                        PATIENT FILE LABEL
                      </span>
                    </div>

                    {/* Main Patient Demographics & Token (Height ~19mm) */}
                    <div className="flex justify-between items-start py-0.5">
                      <div className="flex-1 min-w-0 pr-1">
                        <div className="text-[13px] font-black uppercase text-slate-900 tracking-tight leading-tight truncate">
                          {receipt.patient.full_name}
                        </div>
                        <div className="flex items-center gap-1.5 mt-0.5">
                          <span className="font-mono text-[10px] font-black bg-slate-900 text-white px-1.5 py-0.5 rounded-xs leading-none">
                            {receipt.patient.patient_code}
                          </span>
                          <span className="text-[9.5px] font-bold text-slate-700 leading-none">
                            {[
                              receipt.patient.date_of_birth
                                ? `${Math.max(0, new Date().getFullYear() - new Date(receipt.patient.date_of_birth).getFullYear())} Y`
                                : null,
                              receipt.patient.gender
                                ? receipt.patient.gender.charAt(0).toUpperCase() + receipt.patient.gender.slice(1).toLowerCase()
                                : null,
                            ]
                              .filter(Boolean)
                              .join(' / ') || 'Demographics —'}
                          </span>
                        </div>
                        <div className="text-[8px] font-semibold text-slate-500 mt-1 flex gap-2 leading-none">
                          {receipt.patient.mobile && (
                            <span>
                              Mob: <strong className="text-slate-900">{receipt.patient.mobile}</strong>
                            </span>
                          )}
                          <span>
                            Date: {receipt.encounter.service_date || new Date(receipt.invoice.invoice_date).toLocaleDateString('en-IN')}
                          </span>
                        </div>
                      </div>

                      <div className="text-right shrink-0 flex flex-col items-end">
                        {receipt.encounter.token_number && (
                          <div className="bg-[#009fe3] text-white rounded-md px-2 py-0.5 text-center min-w-[22mm]">
                            <span className="text-[6.5px] font-extrabold uppercase tracking-widest block opacity-90 leading-none">
                              TOKEN
                            </span>
                            <span className="font-mono text-sm font-black leading-none block mt-0.5">
                              {receipt.encounter.token_number}
                            </span>
                          </div>
                        )}
                        <span className="text-[7.5px] font-bold text-slate-600 uppercase mt-1 leading-none">
                          {(receipt.encounter.visit_type || 'walk_in').replace('_', ' ')}
                        </span>
                      </div>
                    </div>

                    {/* Doctor & Clinical Strip (Height ~11mm) */}
                    <div className="bg-slate-50 border border-slate-200 rounded-sm px-1.5 py-0.5 flex justify-between items-center leading-tight">
                      <div className="min-w-0 flex-1 truncate">
                        <span className="text-[6.5px] font-bold uppercase text-slate-400 block leading-none">
                          Consulting Practitioner
                        </span>
                        <span className="text-[9.5px] font-black text-slate-900 truncate block">
                          {receipt.doctor.full_name || 'Attending OPD Physician'}
                        </span>
                        {receipt.doctor.doctor_reg_no && (
                          <span className="text-[7.5px] font-mono font-semibold text-slate-600 leading-none block">
                            Reg: {receipt.doctor.doctor_reg_no}
                          </span>
                        )}
                      </div>
                      {receipt.invoice.invoice_number && (
                        <div className="text-right shrink-0 text-[7.5px] font-medium text-slate-600">
                          Bill: <span className="font-mono font-bold text-slate-900">{receipt.invoice.invoice_number}</span>
                        </div>
                      )}
                    </div>

                    {/* Bottom Clinical Footer (Height ~6mm) */}
                    <div className="border-t border-dashed border-slate-300 pt-0.5 flex justify-between items-center text-[8px] font-bold text-slate-700 leading-none">
                      <div className="flex items-center gap-2 truncate">
                        <span>
                          Blood: <strong className="text-slate-900">{(receipt.patient.custom_fields?.blood_group as string) || '—'}</strong>
                        </span>
                        <span>·</span>
                        <span className="truncate">
                          Allergies: <strong className="text-slate-900">{(receipt.patient.custom_fields?.allergies as string) || 'None Reported'}</strong>
                        </span>
                      </div>
                      <span className="text-[7px] font-black text-slate-400 uppercase tracking-wider shrink-0">
                        HEALTHIVA CLINIC OS
                      </span>
                    </div>
                  </div>
                ) : (
                  /* ================= DESIGN B: EXECUTIVE MEDICAL CHART (HIGH-LEGIBILITY COLUMN) ================= */
                  <div className="h-full flex gap-3 select-none">
                    {/* Left Branding & Token Column (~26mm) */}
                    <div className="w-[26mm] shrink-0 border-r-[1.5px] border-slate-900 pr-1.5 flex flex-col justify-between">
                      <div>
                        {receipt.clinic.logo_url && (
                          <img
                            src={receipt.clinic.logo_url}
                            alt=""
                            className="w-5 h-5 object-contain rounded-xs mb-0.5"
                          />
                        )}
                        <div className="text-[9px] font-black uppercase text-slate-900 leading-tight">
                          {receipt.clinic.name}
                        </div>
                        {receipt.clinic.phone && (
                          <div className="text-[7px] text-slate-500 font-semibold mt-0.5">
                            Ph: {receipt.clinic.phone}
                          </div>
                        )}
                      </div>

                      <div>
                        {receipt.encounter.token_number && (
                          <div className="bg-slate-900 text-white rounded-xs p-1 text-center">
                            <span className="text-[6px] font-extrabold uppercase tracking-widest block leading-none">
                              TOKEN
                            </span>
                            <span className="font-mono text-xs font-black block leading-none mt-0.5">
                              {receipt.encounter.token_number}
                            </span>
                          </div>
                        )}
                        <div className="text-[7px] font-extrabold text-[#009fe3] uppercase text-center mt-0.5 tracking-wider">
                          CHART STICKER
                        </div>
                      </div>
                    </div>

                    {/* Right Patient Medical Details Column (~66mm) */}
                    <div className="flex-1 min-w-0 flex flex-col justify-between">
                      {/* Top Row: Patient Name & Code */}
                      <div>
                        <div className="text-[13.5px] font-black uppercase text-slate-900 tracking-tight leading-tight truncate">
                          {receipt.patient.full_name}
                        </div>
                        <div className="flex items-center gap-1.5 mt-0.5">
                          <span className="font-mono text-[10px] font-black text-[#009fe3] bg-sky-50 border border-sky-200 px-1.5 py-0.5 rounded-xs leading-none">
                            UHID: {receipt.patient.patient_code}
                          </span>
                          <span className="text-[9px] font-bold text-slate-700">
                            {[
                              receipt.patient.date_of_birth
                                ? `${Math.max(0, new Date().getFullYear() - new Date(receipt.patient.date_of_birth).getFullYear())} Y`
                                : null,
                              receipt.patient.gender
                                ? receipt.patient.gender.charAt(0).toUpperCase() + receipt.patient.gender.slice(1).toLowerCase()
                                : null,
                            ]
                              .filter(Boolean)
                              .join(' / ') || 'Demographics —'}
                          </span>
                        </div>
                      </div>

                      {/* Middle Row: Doctor & Contact Grid */}
                      <div className="grid grid-cols-2 gap-1.5 bg-slate-50 p-1 rounded-xs border border-slate-200 leading-tight">
                        <div className="truncate">
                          <span className="text-[6.5px] font-bold text-slate-400 uppercase block leading-none">
                            Doctor
                          </span>
                          <span className="text-[9px] font-black text-slate-900 truncate block">
                            {receipt.doctor.full_name || 'General OPD'}
                          </span>
                        </div>
                        <div className="text-right">
                          <span className="text-[6.5px] font-bold text-slate-400 uppercase block leading-none">
                            Contact / Date
                          </span>
                          <span className="text-[8px] font-bold text-slate-900 truncate block">
                            {receipt.patient.mobile || receipt.encounter.service_date || '—'}
                          </span>
                        </div>
                      </div>

                      {/* Bottom Row: Clinical Highlights */}
                      <div className="flex justify-between items-center text-[7.5px] font-bold text-slate-700 border-t border-slate-200 pt-0.5 leading-none">
                        <span>
                          Blood: <strong className="text-slate-900">{(receipt.patient.custom_fields?.blood_group as string) || '—'}</strong>
                        </span>
                        <span>
                          Allergies: <strong className="text-slate-900">{(receipt.patient.custom_fields?.allergies as string) || 'None'}</strong>
                        </span>
                        <span className="text-slate-400 font-mono">
                          {receipt.encounter.service_date || ''}
                        </span>
                      </div>
                    </div>
                  </div>
                )}
              </div>
            ) : (
              /* ========================================================== */
              /* 3. STANDARD A4 TAX INVOICE PREVIEW                         */
              /* ========================================================== */
              <div
                className="w-full bg-white rounded-2xl border border-slate-200 shadow-sm p-6 text-slate-900 text-xs"
                data-testid="standard-a4-preview"
              >
                {/* Header */}
                <div className="flex justify-between items-start pb-4 border-b border-slate-200">
                  <div>
                    <h2 className="text-lg font-black text-slate-900">{receipt.clinic.name}</h2>
                    {receipt.clinic.address && <p className="text-slate-600 mt-0.5">{receipt.clinic.address}</p>}
                    <div className="text-slate-500 text-[11px] mt-1 space-x-3">
                      {receipt.clinic.phone && <span>Phone: {receipt.clinic.phone}</span>}
                      {receipt.clinic.email && <span>Email: {receipt.clinic.email}</span>}
                    </div>
                    {receipt.clinic.gstin && (
                      <p className="text-[11px] font-bold text-slate-700 mt-0.5">GSTIN: {receipt.clinic.gstin}</p>
                    )}
                  </div>
                  <div className="text-right">
                    <span className="inline-block px-2.5 py-1 rounded-md bg-slate-100 text-slate-800 font-bold text-[11px] uppercase tracking-wider mb-1.5">
                      {receipt.invoice.is_fee_waived ? 'Fee Waiver Slip' : 'OPD Consultation Invoice'}
                    </span>
                    <div className="font-mono font-bold text-slate-900">{receipt.invoice.invoice_number}</div>
                    <div className="text-[11px] text-slate-500">
                      Date: {new Date(receipt.invoice.invoice_date).toLocaleDateString('en-IN')}
                    </div>
                    {receipt.encounter.token_number && (
                      <div className="mt-2 inline-flex items-center gap-1.5 px-3 py-1 rounded-lg bg-[#042451] text-white font-mono font-black text-sm">
                        <span>TOKEN</span>
                        <span>{receipt.encounter.token_number}</span>
                      </div>
                    )}
                  </div>
                </div>

                {/* Patient & Doctor Two-Column Meta */}
                <div className="grid grid-cols-2 gap-4 py-4 border-b border-slate-200 text-slate-700">
                  <div>
                    <span className="text-[10px] font-bold text-slate-400 uppercase tracking-wider block mb-1">
                      Patient Details
                    </span>
                    <div className="font-bold text-slate-900 text-sm">{receipt.patient.full_name}</div>
                    <div className="text-slate-600 mt-0.5">
                      UHID: <span className="font-mono font-bold text-slate-900">{receipt.patient.patient_code}</span>
                    </div>
                    {receipt.patient.mobile && <div>Phone: {receipt.patient.mobile}</div>}
                    {receipt.patient.gender && <div>Gender: {receipt.patient.gender}</div>}
                  </div>

                  <div>
                    <span className="text-[10px] font-bold text-slate-400 uppercase tracking-wider block mb-1">
                      Consulting Practitioner
                    </span>
                    <div className="font-bold text-slate-900 text-sm">
                      {receipt.doctor.full_name || 'Attending Physician'}
                    </div>
                    {receipt.doctor.doctor_reg_no && (
                      <div className="text-slate-600 mt-0.5 font-medium">
                        NMC Reg No: <span className="font-mono font-bold text-slate-900">{receipt.doctor.doctor_reg_no}</span>
                      </div>
                    )}
                    <div className="text-slate-500 mt-0.5 capitalize">
                      Visit: {receipt.encounter.visit_type.replace('_', ' ')}
                    </div>
                  </div>
                </div>

                {/* Line Items Table */}
                <div className="py-4">
                  <table className="w-full text-left border-collapse">
                    <thead>
                      <tr className="border-b border-slate-200 text-[10px] font-bold text-slate-400 uppercase tracking-wider">
                        <th className="pb-2">#</th>
                        <th className="pb-2">Description</th>
                        <th className="pb-2 text-right">Unit Price</th>
                        <th className="pb-2 text-right">Qty</th>
                        <th className="pb-2 text-right">Discount</th>
                        <th className="pb-2 text-right">GST / Tax</th>
                        <th className="pb-2 text-right">Total</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {receipt.items.map((item, idx) => (
                        <tr key={item.id}>
                          <td className="py-2.5 text-slate-400 font-mono">{idx + 1}</td>
                          <td className="py-2.5 font-bold text-slate-900">{item.description}</td>
                          <td className="py-2.5 text-right font-mono">{formatPaiseToRupees(item.unit_price_paise)}</td>
                          <td className="py-2.5 text-right font-mono">{item.quantity}</td>
                          <td className="py-2.5 text-right font-mono text-emerald-700">
                            {item.discount_paise > 0 ? `-${formatPaiseToRupees(item.discount_paise)}` : '—'}
                          </td>
                          <td className="py-2.5 text-right font-mono text-slate-600">
                            {item.tax_paise > 0 ? `+${formatPaiseToRupees(item.tax_paise)}` : '—'}
                          </td>
                          <td className="py-2.5 text-right font-mono font-bold text-slate-900">
                            {item.is_waived ? 'WAIVED' : formatPaiseToRupees(item.total_paise)}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>

                {/* Totals & Payments Summary */}
                <div className="border-t border-slate-200 pt-3 flex justify-between items-start">
                  <div className="w-1/2 pr-4 space-y-1.5">
                    <span className="text-[10px] font-bold text-slate-400 uppercase tracking-wider block">
                      Payment Transactions
                    </span>
                    {receipt.invoice.is_fee_waived ? (
                      <div className="bg-amber-50 text-amber-900 p-2 rounded-lg text-[11px]">
                        <span className="font-bold">Consultation Fee Waived:</span> {receipt.invoice.waiver_reason}
                      </div>
                    ) : (
                      receipt.payments.map((p, idx) => (
                        <div key={p.id || idx} className="text-[11px] text-slate-600 flex justify-between">
                          <span>
                            {p.payment_type.toUpperCase()} ({p.payment_method.toUpperCase()})
                            {p.transaction_reference ? ` Ref: ${p.transaction_reference}` : ''}:
                          </span>
                          <span className="font-bold text-slate-900 font-mono">
                            {formatPaiseToRupees(p.amount_paise)}
                          </span>
                        </div>
                      ))
                    )}
                  </div>

                  <div className="w-1/2 max-w-[240px] space-y-1.5 text-right font-mono">
                    <div className="flex justify-between text-slate-600">
                      <span>Subtotal:</span>
                      <span>{formatPaiseToRupees(receipt.invoice.subtotal_paise)}</span>
                    </div>
                    {receipt.invoice.discount_paise > 0 && (
                      <div className="flex justify-between text-emerald-700 font-bold">
                        <span>Discount:</span>
                        <span>-{formatPaiseToRupees(receipt.invoice.discount_paise)}</span>
                      </div>
                    )}
                    {receipt.invoice.tax_paise > 0 && (
                      <div className="flex justify-between text-slate-700 font-medium">
                        <span>GST / Tax:</span>
                        <span>+{formatPaiseToRupees(receipt.invoice.tax_paise)}</span>
                      </div>
                    )}
                    <div className="flex justify-between text-sm font-black border-t border-slate-200 pt-1 text-slate-900">
                      <span>Total Amount:</span>
                      <span>{formatPaiseToRupees(receipt.invoice.total_paise)}</span>
                    </div>
                    <div className="flex justify-between text-emerald-700 font-bold">
                      <span>Total Paid:</span>
                      <span>{formatPaiseToRupees(receipt.invoice.net_paid_paise)}</span>
                    </div>
                    {receipt.invoice.balance_paise > 0 && (
                      <div className="flex justify-between text-rose-600 font-bold">
                        <span>Balance Due:</span>
                        <span>{formatPaiseToRupees(receipt.invoice.balance_paise)}</span>
                      </div>
                    )}
                  </div>
                </div>

                {/* Footer Signature */}
                <div className="mt-8 pt-6 border-t border-slate-100 flex justify-between items-end text-[10px] text-slate-400">
                  <div>
                    Generated by {receipt.clinic.name || 'Healthiva Clinic'} on {new Date(receipt.generated_at).toLocaleString('en-IN')}
                  </div>
                  <div className="text-right">
                    <div className="h-8 border-b border-slate-300 w-36 mb-1"></div>
                    <span>Authorized Signatory</span>
                  </div>
                </div>
              </div>
            )
          ) : null}
        </div>
      </div>
    </div>
  );
}
