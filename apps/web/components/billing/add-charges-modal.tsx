'use client';

import React, { useEffect, useState, useRef } from 'react';
import {
  XIcon,
  PlusIcon,
  CreditCardIcon,
  AlertCircleIcon,
  CheckCircle2Icon,
  ReceiptIcon,
  RefreshCwIcon,
} from '../icons';
import type { InvoiceRecord, InvoiceItemRecord, PaymentRecord } from '@/lib/utils/billing-format';
import { formatPaiseToRupees, calculateCashChange } from '@/lib/utils/billing-format';
import { apiFetch } from '@/lib/api-client';
import {
  DEFAULT_CHARGE_CATEGORIES,
  ChargeCategoryConfig,
} from '@/lib/types/charge-category';
import { useModalScrollLock } from '@/lib/hooks/use-modal-scroll-lock';

export { DEFAULT_CHARGE_CATEGORIES };

interface AddChargesModalProps {
  invoiceId: string;
  clinicId: string;
  patientName: string;
  tokenNumber?: string | null;
  authToken?: string | null;
  canCollectBilling: boolean;
  isWriteLocked: boolean;
  categories?: Array<{ id: string; label: string; is_active?: boolean }>;
  onSuccess: () => void;
  onChargeAdded?: () => void;
  onOpenReceipt: (invoiceId: string) => void;
  onClose: () => void;
}

export function AddChargesModal({
  invoiceId,
  clinicId,
  patientName,
  tokenNumber,
  authToken,
  canCollectBilling,
  isWriteLocked,
  categories: propCategories,
  onSuccess,
  onChargeAdded,
  onOpenReceipt,
  onClose,
}: AddChargesModalProps) {
  // Prevent background page scrolling while modal is open
  useModalScrollLock(true);

  const [invoice, setInvoice] = useState<(InvoiceRecord & { items: InvoiceItemRecord[]; payments: PaymentRecord[] }) | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);
  const [chargeCategories, setChargeCategories] = useState<Array<{ id: string; label: string }>>(
    propCategories && propCategories.length > 0 ? propCategories : DEFAULT_CHARGE_CATEGORIES
  );

  // New Charge Form State
  const [chargeType, setChargeType] = useState<string>(() => chargeCategories[0]?.id || 'procedure');
  const [chargeDesc, setChargeDesc] = useState<string>('');
  const [chargeQty, setChargeQty] = useState<number>(1);
  const [chargePriceRupees, setChargePriceRupees] = useState<string>('');
  const [chargeDiscountRupees, setChargeDiscountRupees] = useState<string>('0');
  const [chargeTaxRupees, setChargeTaxRupees] = useState<string>('0');
  const [addingCharge, setAddingCharge] = useState<boolean>(false);
  const [chargeError, setChargeError] = useState<string | null>(null);

  // Collect Payment Form State
  const [collectAmountRupees, setCollectAmountRupees] = useState<string>('');
  const [collectMethod, setCollectMethod] = useState<'cash' | 'upi'>('cash');
  const [collectTenderedRupees, setCollectTenderedRupees] = useState<string>('');
  const [collectUpiRef, setCollectUpiRef] = useState<string>('');
  const [collectUpiVerified, setCollectUpiVerified] = useState<boolean>(false);
  const [collectingPayment, setCollectingPayment] = useState<boolean>(false);
  const [paymentError, setPaymentError] = useState<string | null>(null);
  const [paymentSuccessMsg, setPaymentSuccessMsg] = useState<string | null>(null);

  // Sync version ref to guard against out-of-order async responses and stale data overwrites
  const syncVersionRef = useRef(0);

  const fetchInvoiceDetails = async (silent = false, version?: number) => {
    const reqVersion = version !== undefined ? version : ++syncVersionRef.current;
    if (!silent) setLoading(true);
    setError(null);
    try {
      const payload = await apiFetch<InvoiceRecord & { items: InvoiceItemRecord[]; payments: PaymentRecord[] }>(
        `/api/billing?invoice_id=${invoiceId}&clinic_id=${clinicId}`,
        {
          method: 'GET',
          token: authToken,
        }
      );

      // Discard stale background response if a newer mutation or fetch was triggered in the meantime
      if (reqVersion !== syncVersionRef.current) return;

      if (!payload.success || !payload.data) {
        setError(payload.error || 'Failed to load invoice details.');
      } else {
        setInvoice(payload.data);
        const balPaise = Number(payload.data?.balance_paise || 0);
        setCollectAmountRupees(balPaise > 0 ? (balPaise / 100).toFixed(2) : '0.00');
        setCollectTenderedRupees(balPaise > 0 ? (balPaise / 100).toFixed(2) : '0.00');
      }
    } catch (err: any) {
      if (reqVersion === syncVersionRef.current) {
        setError(err?.message || 'Error loading invoice.');
      }
    } finally {
      if (!silent && reqVersion === syncVersionRef.current) {
        setLoading(false);
      }
    }
  };

  useEffect(() => {
    fetchInvoiceDetails();
  }, [invoiceId, clinicId, authToken]);

  useEffect(() => {
    if (propCategories && propCategories.length > 0) {
      const active = propCategories.filter((c: any) => c.is_active !== false);
      setChargeCategories(active);
      if (active.length > 0) {
        setChargeType((prev) => (active.some((c) => c.id === prev) ? prev : active[0].id));
      } else {
        setChargeType('');
      }
      return;
    }

    let isMounted = true;
    async function loadOrgCategories() {
      try {
        const res = await apiFetch<any>('/api/organization-settings', {
          method: 'GET',
          token: authToken,
        });
        if (!isMounted) return;
        const orgCategories =
          res?.settings?.workflow?.billingChargeCategories ||
          res?.data?.workflow?.billingChargeCategories ||
          res?.settings?.workflow?.billing_charge_categories ||
          res?.data?.workflow?.billing_charge_categories;

        if (Array.isArray(orgCategories) && orgCategories.length > 0) {
          const active = orgCategories.filter((c: any) => c.is_active !== false);
          setChargeCategories(active);
          if (active.length > 0) {
            setChargeType((prev) => (active.some((c) => c.id === prev) ? prev : active[0].id));
          } else {
            setChargeType('');
          }
        } else {
          setChargeCategories(DEFAULT_CHARGE_CATEGORIES);
          setChargeType(DEFAULT_CHARGE_CATEGORIES[0].id);
        }
      } catch {
        if (isMounted) {
          setChargeCategories(DEFAULT_CHARGE_CATEGORIES);
          setChargeType(DEFAULT_CHARGE_CATEGORIES[0].id);
        }
      }
    }
    loadOrgCategories();
    return () => {
      isMounted = false;
    };
  }, [propCategories, authToken]);

  // Handle Add Charge
  const handleAddCharge = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isWriteLocked || !canCollectBilling) return;

    if (chargeCategories.length === 0 || !chargeType) {
      setChargeError('No active charge categories configured. Please ask an administrator to configure charge categories in Organization Settings.');
      return;
    }

    const desc = chargeDesc.trim();
    if (!desc) {
      setChargeError('Charge description is required.');
      return;
    }

    const priceRupees = parseFloat(chargePriceRupees);
    if (isNaN(priceRupees) || priceRupees <= 0) {
      setChargeError('Price must be greater than zero.');
      return;
    }

    const discountRupees = parseFloat(chargeDiscountRupees || '0');
    if (discountRupees < 0 || discountRupees > priceRupees * chargeQty) {
      setChargeError('Discount cannot exceed gross charge.');
      return;
    }

    setAddingCharge(true);
    setChargeError(null);
    try {
      const unitPricePaise = Math.round(priceRupees * 100);
      const discountPaise = Math.round(discountRupees * 100);
      const taxRupees = parseFloat(chargeTaxRupees || '0');
      const taxPaise = isNaN(taxRupees) || taxRupees < 0 ? 0 : Math.round(taxRupees * 100);

      const payload = await apiFetch('/api/billing', {
        method: 'POST',
        token: authToken,
        body: JSON.stringify({
          action: 'add_charges',
          clinic_id: clinicId,
          invoice_id: invoiceId,
          item_type: chargeType,
          description: desc,
          quantity: chargeQty,
          unit_price_paise: unitPricePaise,
          discount_paise: discountPaise,
          tax_paise: taxPaise,
        }),
      });

      if (!payload.success) {
        setChargeError(payload.error || 'Failed to add charge.');
        return;
      }

      // Reset form
      setChargeDesc('');
      setChargePriceRupees('');
      setChargeDiscountRupees('0');
      setChargeQty(1);

      // Increment sync version to guard against stale out-of-order responses
      const currentVer = ++syncVersionRef.current;

      // Instantly update invoice state & outstanding balance without closing modal
      if (payload.data?.invoice) {
        const newItem = payload.data.item;
        setInvoice((prev) => {
          const existingItems = prev?.items || [];
          const deduplicatedItems = newItem
            ? [...existingItems.filter((it) => it.id !== newItem.id), newItem]
            : existingItems;

          return {
            ...payload.data.invoice,
            items: deduplicatedItems,
            payments: prev?.payments || [],
          };
        });

        const balPaise = Number(payload.data.invoice.balance_paise || 0);
        setCollectAmountRupees(balPaise > 0 ? (balPaise / 100).toFixed(2) : '0.00');
        setCollectTenderedRupees(balPaise > 0 ? (balPaise / 100).toFixed(2) : '0.00');

        // Silent sync in background to confirm complete server-calculated relations
        fetchInvoiceDetails(true, currentVer);
      } else {
        await fetchInvoiceDetails(false, currentVer);
      }

      // Notify parent dashboard to reload queue/billing in background without closing modal
      onChargeAdded?.();
    } catch (err: any) {
      setChargeError(err?.message || 'Error adding charge.');
    } finally {
      setAddingCharge(false);
    }
  };

  // Handle Collect Balance Payment
  const handleCollectPayment = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isWriteLocked || !canCollectBilling || !invoice) return;

    const amtRupees = parseFloat(collectAmountRupees);
    if (isNaN(amtRupees) || amtRupees <= 0) {
      setPaymentError('Payment amount must be greater than zero.');
      return;
    }

    const amtPaise = Math.round(amtRupees * 100);
    if (amtPaise > invoice.balance_paise) {
      setPaymentError(`Payment amount cannot exceed balance (${formatPaiseToRupees(invoice.balance_paise)}).`);
      return;
    }

    let tenderedPaise: number | null = null;
    if (collectMethod === 'cash') {
      const tenderedRupees = parseFloat(collectTenderedRupees);
      if (isNaN(tenderedRupees) || tenderedRupees < amtRupees) {
        setPaymentError('Cash tendered cannot be less than collected amount.');
        return;
      }
      tenderedPaise = Math.round(tenderedRupees * 100);
    } else if (collectMethod === 'upi') {
      if (!collectUpiVerified) {
        setPaymentError('Manual receptionist verification is required for UPI payments.');
        return;
      }
    }

    setCollectingPayment(true);
    setPaymentError(null);
    setPaymentSuccessMsg(null);
    try {
      const payload = await apiFetch('/api/billing', {
        method: 'POST',
        token: authToken,
        body: JSON.stringify({
          action: 'collect_payment',
          clinic_id: clinicId,
          invoice_id: invoiceId,
          amount_paise: amtPaise,
          payment_method: collectMethod,
          tendered_paise: tenderedPaise,
          transaction_reference: collectUpiRef.trim() || undefined,
          upi_verified_by_staff: collectUpiVerified,
        }),
      });

      if (!payload.success) {
        setPaymentError(payload.error || 'Failed to record payment.');
        return;
      }

      setPaymentSuccessMsg(
        `Successfully collected ${formatPaiseToRupees(amtPaise)} via ${collectMethod.toUpperCase()}!`
      );
      setCollectUpiRef('');
      setCollectUpiVerified(false);

      const payVer = ++syncVersionRef.current;
      await fetchInvoiceDetails(false, payVer);
      onSuccess();
    } catch (err: any) {
      setPaymentError(err?.message || 'Error collecting payment.');
    } finally {
      setCollectingPayment(false);
    }
  };

  const balancePaise = Number(invoice?.balance_paise || 0);

  // Auto calculate change for cash balance collection
  const cashChangePaise =
    collectMethod === 'cash' &&
    parseFloat(collectTenderedRupees) >= parseFloat(collectAmountRupees || '0')
      ? Math.round(parseFloat(collectTenderedRupees) * 100) - Math.round(parseFloat(collectAmountRupees || '0') * 100)
      : 0;

  // Close modal on Escape key
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [onClose]);

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-4 bg-slate-900/60 backdrop-blur-xs overflow-y-auto"
      data-testid="add-charges-modal"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="relative w-full max-w-2xl bg-white rounded-3xl shadow-2xl border border-slate-200 overflow-hidden flex flex-col max-h-[92vh]">
        {/* Modal Header */}
        <div className="px-5 py-4 border-b border-slate-100 flex items-center justify-between gap-3 bg-slate-50/70">
          <div className="flex items-center gap-2.5">
            <div className="w-8 h-8 rounded-xl bg-emerald-50 text-emerald-600 flex items-center justify-center font-bold">
              ₹
            </div>
            <div>
              <div className="flex items-center gap-2">
                <h2 className="text-sm font-extrabold text-slate-900">
                  {patientName}
                </h2>
                {tokenNumber && (
                  <span className="px-1.5 py-0.5 rounded bg-[#042451] text-white font-mono text-[10px] font-bold">
                    {tokenNumber}
                  </span>
                )}
              </div>
              <p className="text-[11px] text-slate-500 font-medium font-mono">
                Invoice: {invoice?.invoice_number || 'Loading...'}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2">
            {invoice && (
              <button
                type="button"
                onClick={() => onOpenReceipt(invoice.id)}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-bold transition-colors cursor-pointer"
                title="View Receipt Slip"
              >
                <ReceiptIcon className="w-3.5 h-3.5" />
                <span>Receipt</span>
              </button>
            )}

            <button
              type="button"
              onClick={onClose}
              className="p-1.5 text-slate-400 hover:text-slate-600 rounded-lg hover:bg-slate-100 transition-colors cursor-pointer"
            >
              <XIcon className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Modal Body */}
        <div className="p-5 overflow-y-auto flex-1 space-y-5">
          {loading && !invoice ? (
            <div className="py-12 text-center text-xs text-slate-400 font-semibold animate-pulse">
              Loading bill &amp; charges...
            </div>
          ) : error ? (
            <div className="p-4 rounded-xl bg-rose-50 border border-rose-200 text-rose-700 text-xs font-semibold">
              {error}
            </div>
          ) : invoice ? (
            <>
              {/* Financial Summary Card */}
              <div className="p-3.5 rounded-2xl bg-slate-50 border border-slate-200/80 grid grid-cols-4 gap-2 text-center">
                <div>
                  <span className="text-[10px] font-bold text-slate-400 uppercase tracking-wider block">
                    Subtotal
                  </span>
                  <span className="text-xs font-extrabold text-slate-800 font-mono mt-0.5 block">
                    {formatPaiseToRupees(invoice.subtotal_paise)}
                  </span>
                </div>
                <div>
                  <span className="text-[10px] font-bold text-slate-400 uppercase tracking-wider block">
                    Total Bill
                  </span>
                  <span className="text-xs font-black text-slate-900 font-mono mt-0.5 block">
                    {formatPaiseToRupees(invoice.total_paise)}
                  </span>
                </div>
                <div>
                  <span className="text-[10px] font-bold text-slate-400 uppercase tracking-wider block">
                    Collected
                  </span>
                  <span className="text-xs font-extrabold text-emerald-600 font-mono mt-0.5 block">
                    {formatPaiseToRupees(invoice.net_paid_paise)}
                  </span>
                </div>
                <div className={balancePaise > 0 ? 'bg-rose-50 rounded-xl p-1 border border-rose-200' : ''}>
                  <span className={`text-[10px] font-bold uppercase tracking-wider block ${balancePaise > 0 ? 'text-rose-700' : 'text-slate-400'}`}>
                    Balance Due
                  </span>
                  <span className={`text-xs font-black font-mono mt-0.5 block ${balancePaise > 0 ? 'text-rose-600' : 'text-slate-700'}`}>
                    {formatPaiseToRupees(balancePaise)}
                  </span>
                </div>
              </div>

              {/* Existing Line Items */}
              <div>
                <h3 className="text-xs font-extrabold text-slate-800 mb-2">Itemized Charges</h3>
                <div className="rounded-xl border border-slate-200 overflow-hidden divide-y divide-slate-100 text-xs">
                  {invoice.items.map((item) => (
                    <div key={item.id} className="p-2.5 flex items-center justify-between hover:bg-slate-50">
                      <div className="min-w-0 pr-2">
                        <div className="font-bold text-slate-900 truncate">
                          {item.description}
                        </div>
                        <div className="text-[10px] text-slate-400 font-medium capitalize">
                          {item.item_type} · Qty: {item.quantity} · {formatPaiseToRupees(item.unit_price_paise)} ea
                        </div>
                      </div>
                      <div className="text-right font-mono font-bold text-slate-800 shrink-0">
                        {item.is_waived ? 'WAIVED' : formatPaiseToRupees(item.total_paise)}
                      </div>
                    </div>
                  ))}
                </div>
              </div>

              {/* Form 1: Add New Charge (Procedure, Service, Dressing) */}
              <div className="p-4 rounded-2xl bg-white border border-slate-200 shadow-2xs">
                <h3 className="text-xs font-extrabold text-slate-900 mb-3 flex items-center gap-1.5">
                  <PlusIcon className="w-3.5 h-3.5 text-[#009fe3]" />
                  <span>Add Procedure / Additional Charge</span>
                </h3>

                {chargeError && (
                  <div className="mb-3 p-2.5 rounded-xl bg-rose-50 border border-rose-200 text-rose-700 text-xs font-medium flex items-center gap-2">
                    <AlertCircleIcon className="w-4 h-4 shrink-0 text-rose-500" />
                    <span>{chargeError}</span>
                  </div>
                )}

                <form onSubmit={handleAddCharge} className="space-y-3">
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                    <div>
                      <label className="text-[10px] font-bold text-slate-500 block mb-1">
                        Charge Category
                      </label>
                      {chargeCategories.length > 0 ? (
                        <select
                          data-testid="charge-category-select"
                          value={chargeType}
                          onChange={(e) => setChargeType(e.target.value)}
                          className="w-full text-xs font-semibold bg-slate-50 border border-slate-200 rounded-xl px-2.5 py-2 focus:bg-white focus:border-[#009fe3]"
                        >
                          {chargeCategories.map((cat) => (
                            <option key={cat.id} value={cat.id}>
                              {cat.label}
                            </option>
                          ))}
                        </select>
                      ) : (
                        <div
                          data-testid="no-categories-warning"
                          className="text-[11px] font-semibold text-amber-700 bg-amber-50 border border-amber-200 rounded-xl px-2.5 py-2"
                        >
                          No active categories configured. Ask an administrator to configure in Settings.
                        </div>
                      )}
                    </div>

                    <div className="sm:col-span-2">
                      <label className="text-[10px] font-bold text-slate-500 block mb-1">
                        Item Description
                      </label>
                      <input
                        type="text"
                        value={chargeDesc}
                        onChange={(e) => setChargeDesc(e.target.value)}
                        placeholder="e.g. Wound Dressing, Nebulization, Injection"
                        className="w-full text-xs font-semibold bg-slate-50 border border-slate-200 rounded-xl px-3 py-2 focus:bg-white focus:border-[#009fe3]"
                      />
                    </div>
                  </div>

                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
                    <div>
                      <label className="text-[10px] font-bold text-slate-500 block mb-1">
                        Quantity
                      </label>
                      <input
                        type="number"
                        min="1"
                        value={chargeQty}
                        onChange={(e) => setChargeQty(Math.max(1, parseInt(e.target.value) || 1))}
                        className="w-full text-xs font-mono font-bold bg-slate-50 border border-slate-200 rounded-xl px-3 py-2 focus:bg-white focus:border-[#009fe3]"
                      />
                    </div>

                    <div>
                      <label className="text-[10px] font-bold text-slate-500 block mb-1">
                        Unit Price (₹)
                      </label>
                      <input
                        type="number"
                        step="0.01"
                        min="0"
                        value={chargePriceRupees}
                        onChange={(e) => setChargePriceRupees(e.target.value)}
                        placeholder="e.g. 200.00"
                        className="w-full text-xs font-mono font-bold bg-slate-50 border border-slate-200 rounded-xl px-3 py-2 focus:bg-white focus:border-[#009fe3]"
                      />
                    </div>

                    <div>
                      <label className="text-[10px] font-bold text-slate-500 block mb-1">
                        Discount (₹)
                      </label>
                      <input
                        type="number"
                        step="0.01"
                        min="0"
                        value={chargeDiscountRupees}
                        onChange={(e) => setChargeDiscountRupees(e.target.value)}
                        placeholder="0.00"
                        className="w-full text-xs font-mono font-bold bg-slate-50 border border-slate-200 rounded-xl px-3 py-2 focus:bg-white focus:border-[#009fe3]"
                      />
                    </div>

                    <div>
                      <label className="text-[10px] font-bold text-slate-500 block mb-1">
                        GST / Tax (₹)
                      </label>
                      <input
                        type="number"
                        step="0.01"
                        min="0"
                        value={chargeTaxRupees}
                        onChange={(e) => setChargeTaxRupees(e.target.value)}
                        placeholder="0.00"
                        className="w-full text-xs font-mono font-bold bg-slate-50 border border-slate-200 rounded-xl px-3 py-2 focus:bg-white focus:border-[#009fe3]"
                      />
                    </div>
                  </div>

                  <button
                    type="submit"
                    disabled={addingCharge || isWriteLocked || !canCollectBilling || chargeCategories.length === 0}
                    className="w-full py-2 px-3 rounded-xl bg-slate-800 hover:bg-slate-900 disabled:bg-slate-200 disabled:text-slate-400 text-white text-xs font-bold transition-colors cursor-pointer"
                  >
                    {addingCharge ? 'Adding Charge...' : '+ Add Charge to Bill'}
                  </button>
                </form>
              </div>

              {/* Form 2: Collect Balance Payment (if balance > 0) */}
              {balancePaise > 0 ? (
                <div className="p-4 rounded-2xl bg-emerald-50/50 border border-emerald-200 shadow-2xs">
                  <h3 className="text-xs font-extrabold text-slate-900 mb-3 flex items-center justify-between">
                    <span className="flex items-center gap-1.5">
                      <CreditCardIcon className="w-3.5 h-3.5 text-emerald-600" />
                      <span>Collect Outstanding Balance</span>
                    </span>
                    <span className="text-emerald-700 font-mono font-black text-sm">
                      {formatPaiseToRupees(balancePaise)}
                    </span>
                  </h3>

                  {paymentError && (
                    <div className="mb-3 p-2.5 rounded-xl bg-rose-50 border border-rose-200 text-rose-700 text-xs font-medium flex items-center gap-2">
                      <AlertCircleIcon className="w-4 h-4 shrink-0 text-rose-500" />
                      <span>{paymentError}</span>
                    </div>
                  )}

                  {paymentSuccessMsg && (
                    <div className="mb-3 p-2.5 rounded-xl bg-emerald-50 border border-emerald-200 text-emerald-800 text-xs font-medium flex items-center gap-2">
                      <CheckCircle2Icon className="w-4 h-4 shrink-0 text-emerald-600" />
                      <span>{paymentSuccessMsg}</span>
                    </div>
                  )}

                  <form onSubmit={handleCollectPayment} className="space-y-3">
                    <div className="grid grid-cols-2 gap-2.5">
                      <div>
                        <label className="text-[10px] font-bold text-slate-500 block mb-1">
                          Amount to Collect (₹)
                        </label>
                        <input
                          type="number"
                          step="0.01"
                          max={(balancePaise / 100).toFixed(2)}
                          value={collectAmountRupees}
                          onChange={(e) => setCollectAmountRupees(e.target.value)}
                          className="w-full text-xs font-mono font-bold bg-white border border-slate-200 rounded-xl px-3 py-2 focus:border-emerald-500"
                        />
                      </div>

                      <div>
                        <label className="text-[10px] font-bold text-slate-500 block mb-1">
                          Payment Mode
                        </label>
                        <div className="grid grid-cols-2 gap-1.5 p-1 rounded-xl bg-slate-200/80 text-xs font-bold">
                          <button
                            type="button"
                            onClick={() => setCollectMethod('cash')}
                            className={`py-1 rounded-lg text-center cursor-pointer transition-colors ${
                              collectMethod === 'cash' ? 'bg-white text-slate-900 shadow-2xs' : 'text-slate-600'
                            }`}
                          >
                            Cash
                          </button>
                          <button
                            type="button"
                            onClick={() => setCollectMethod('upi')}
                            className={`py-1 rounded-lg text-center cursor-pointer transition-colors ${
                              collectMethod === 'upi' ? 'bg-white text-slate-900 shadow-2xs' : 'text-slate-600'
                            }`}
                          >
                            UPI
                          </button>
                        </div>
                      </div>
                    </div>

                    {collectMethod === 'cash' ? (
                      <div className="p-3 bg-white rounded-xl border border-slate-200 flex items-center justify-between gap-3">
                        <div className="flex-1">
                          <label className="text-[10px] font-bold text-slate-500 block mb-1">
                            Cash Tendered (₹)
                          </label>
                          <input
                            type="number"
                            step="0.01"
                            value={collectTenderedRupees}
                            onChange={(e) => setCollectTenderedRupees(e.target.value)}
                            placeholder={collectAmountRupees}
                            className="w-full text-xs font-mono font-bold bg-slate-50 border border-slate-200 rounded-lg px-2.5 py-1.5"
                          />
                        </div>
                        <div className="text-right">
                          <span className="text-[10px] font-bold text-slate-400 uppercase tracking-wider block">
                            Change to Return
                          </span>
                          <span className="text-sm font-black font-mono text-emerald-600 block">
                            {formatPaiseToRupees(cashChangePaise)}
                          </span>
                        </div>
                      </div>
                    ) : (
                      <div className="p-3 bg-white rounded-xl border border-slate-200 space-y-2">
                        <div>
                          <label className="text-[10px] font-bold text-slate-500 block mb-1">
                            UPI Reference / UTR (Optional)
                          </label>
                          <input
                            type="text"
                            value={collectUpiRef}
                            onChange={(e) => setCollectUpiRef(e.target.value)}
                            placeholder="e.g. 4293819201"
                            className="w-full text-xs font-mono bg-slate-50 border border-slate-200 rounded-lg px-2.5 py-1.5"
                          />
                        </div>
                        <label className="flex items-start gap-2 cursor-pointer pt-1">
                          <input
                            type="checkbox"
                            checked={collectUpiVerified}
                            onChange={(e) => setCollectUpiVerified(e.target.checked)}
                            className="mt-0.5 rounded border-slate-300 text-emerald-600 focus:ring-emerald-500"
                          />
                          <span className="text-[11px] font-bold text-slate-700">
                            I confirm that the patient&apos;s UPI payment has been received in the clinic bank account.
                          </span>
                        </label>
                      </div>
                    )}

                    <button
                      type="submit"
                      disabled={collectingPayment || isWriteLocked || !canCollectBilling}
                      className="w-full py-2.5 px-3 rounded-xl bg-emerald-600 hover:bg-emerald-700 disabled:bg-slate-200 disabled:text-slate-400 text-white text-xs font-extrabold shadow-sm transition-colors cursor-pointer"
                    >
                      {collectingPayment ? 'Recording Payment...' : `Collect ₹${collectAmountRupees || '0'} Balance`}
                    </button>
                  </form>
                </div>
              ) : (
                <div className="p-3 rounded-xl bg-emerald-50 border border-emerald-200 text-emerald-800 text-xs font-bold flex items-center justify-between">
                  <span className="flex items-center gap-1.5">
                    <CheckCircle2Icon className="w-4 h-4 text-emerald-600" />
                    <span>Bill is fully settled (Zero Balance).</span>
                  </span>
                  <button
                    type="button"
                    onClick={() => onOpenReceipt(invoice.id)}
                    className="px-2.5 py-1 rounded-lg bg-emerald-600 text-white text-[11px] font-bold cursor-pointer hover:bg-emerald-700"
                  >
                    View Receipt
                  </button>
                </div>
              )}
            </>
          ) : null}
        </div>
      </div>
    </div>
  );
}
