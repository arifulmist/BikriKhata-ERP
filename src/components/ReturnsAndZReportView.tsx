import React, { useMemo, useState } from 'react';
import Decimal from 'decimal.js';
import {
  Ban,
  CheckCircle2,
  ClipboardList,
  RotateCcw,
  Search,
  ShieldAlert,
  X,
} from 'lucide-react';
import { AuthUser, BootstrapPayload, Lang, SaleRecord } from '../types/erp';
import { t } from '../i18n/labels';
import { calculatePartialReturnRefund } from '../domain/vatPricingEngine';
import { playErrorBeep, playScanBeep } from '../utils/audioFeedback';
import { apiFetch } from '../utils/apiClient';

interface ReturnsAndZReportViewProps {
  lang: Lang;
  authUser: AuthUser;
  bootstrap: BootstrapPayload;
  onRefresh: () => Promise<void>;
}

export const ReturnsAndZReportView: React.FC<ReturnsAndZReportViewProps> = ({
  lang,
  authUser,
  bootstrap,
  onRefresh,
}) => {
  const [subTab, setSubTab] = useState<'returns' | 'zreports' | 'audit'>('returns');
  const [invoiceSearch, setInvoiceSearch] = useState('');
  const [selectedSaleId, setSelectedSaleId] = useState<string>(
    bootstrap.recentSales[0]?.id ?? ''
  );

  // Return state
  const [returnQtyMap, setReturnQtyMap] = useState<Record<string, string>>({});
  const [conditionMap, setConditionMap] = useState<Record<string, 'good' | 'damaged'>>({});
  const [refundType, setRefundType] = useState<'cash' | 'store_credit'>('cash');
  const [returnReason, setReturnReason] = useState('গ্রাহক পণ্য পরিবর্তন করেছেন');

  // Void & Return Approval Modal with Manager PIN
  const [voidModal, setVoidModal] = useState<{ open: boolean; sale: SaleRecord | null }>({
    open: false,
    sale: null,
  });
  const [voidPin, setVoidPin] = useState('');
  const [voidReason, setVoidReason] = useState('ভুল এন্ট্রি (Wrong entry)');
  const [returnPinModal, setReturnPinModal] = useState(false);
  const [returnPin, setReturnPin] = useState('');

  const [busy, setBusy] = useState(false);
  const [banner, setBanner] = useState<{ kind: 'success' | 'error'; text: string } | null>(null);

  const filteredSales = useMemo(() => {
    const q = invoiceSearch.trim().toLowerCase();
    if (!q) return bootstrap.recentSales;
    return bootstrap.recentSales.filter(
      (s) =>
        s.invoice_no.toLowerCase().includes(q) ||
        (s.customer_name && s.customer_name.toLowerCase().includes(q)) ||
        (s.customer_mobile && s.customer_mobile.includes(q))
    );
  }, [bootstrap.recentSales, invoiceSearch]);

  const selectedSale = useMemo(
    () =>
      bootstrap.recentSales.find((s) => s.id === selectedSaleId) ??
      filteredSales[0] ??
      null,
    [bootstrap.recentSales, filteredSales, selectedSaleId]
  );

  // Preview total refund across selected return quantities
  const returnPreview = useMemo(() => {
    if (!selectedSale) return { items: [], totalRefund: '0.00' };
    let total = new Decimal(0);
    const lines: Array<{
      saleItemId: string;
      returnQty: string;
      condition: 'good' | 'damaged';
      refundAmount: string;
    }> = [];

    for (const item of selectedSale.items) {
      const reqQty = returnQtyMap[item.id];
      if (!reqQty || Number(reqQty) <= 0) continue;
      const calc = calculatePartialReturnRefund({
        soldQty: item.quantity,
        alreadyReturnedQty: item.returned_qty,
        lineTotal: item.line_total,
        returnQty: reqQty,
      });
      if (calc.valid) {
        total = total.add(calc.refundAmount);
        lines.push({
          saleItemId: item.id,
          returnQty: reqQty,
          condition: conditionMap[item.id] ?? 'good',
          refundAmount: calc.refundAmount,
        });
      }
    }
    return { items: lines, totalRefund: total.toDecimalPlaces(2).toFixed(2) };
  }, [selectedSale, returnQtyMap, conditionMap]);

  const executeReturnSubmit = async (overrideToken?: string) => {
    if (!selectedSale || returnPreview.items.length === 0) return;
    setBusy(true);
    try {
      const res = await apiFetch('/api/v1/sales/return', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          saleId: selectedSale.id,
          shiftId: bootstrap.activeShift?.id,
          refundType,
          reason: returnReason,
          overrideToken,
          items: returnPreview.items.map((x) => ({
            saleItemId: x.saleItemId,
            returnQty: x.returnQty,
            condition: x.condition,
          })),
        }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error);

      playScanBeep();
      setReturnQtyMap({});
      setReturnPinModal(false);
      setReturnPin('');
      setBanner({
        kind: 'success',
        text: t(
          lang,
          `ফেরত সম্পন্ন (${json.returnNo}): ৳${json.totalRefund} (${refundType === 'cash' ? 'নগদ ফেরত' : 'স্টোর ক্রেডিট'})`,
          `Return Processed (${json.returnNo}): ৳${json.totalRefund} via ${refundType}`
        ),
      });
      await onRefresh();
    } catch (err) {
      playErrorBeep();
      setBanner({ kind: 'error', text: (err as Error).message });
    } finally {
      setBusy(false);
    }
  };

  const handleSubmitReturn = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedSale || returnPreview.items.length === 0) {
      playErrorBeep();
      setBanner({
        kind: 'error',
        text: t(lang, 'ফেরতের জন্য অন্তত একটি পণ্যের পরিমাণ লিখুন', 'Enter return quantity for at least one line item'),
      });
      return;
    }

    if (authUser.role_code === 'cashier') {
      setReturnPin('');
      setReturnPinModal(true);
      return;
    }
    await executeReturnSubmit();
  };

  const handleConfirmReturnWithPin = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedSale) return;
    setBusy(true);
    try {
      const pinRes = await apiFetch('/api/v1/auth/pin-verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          pin: returnPin,
          minRole: 'manager',
          mode: 'override',
          actionLabel: `Sales Return ${selectedSale.invoice_no}`,
        }),
      });
      const pinJson = await pinRes.json();
      if (!pinRes.ok || !pinJson.ok || !pinJson.overrideToken) {
        throw new Error(pinJson.error || 'Invalid Manager PIN');
      }
      await executeReturnSubmit(pinJson.overrideToken as string);
    } catch (err) {
      playErrorBeep();
      setBanner({ kind: 'error', text: (err as Error).message });
      setBusy(false);
    }
  };

  const handleConfirmVoid = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!voidModal.sale) return;
    setBusy(true);
    try {
      const pinRes = await apiFetch('/api/v1/auth/pin-verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          pin: voidPin,
          minRole: 'manager',
          mode: 'override',
          actionLabel: `Void Invoice ${voidModal.sale.invoice_no}`,
        }),
      });
      const pinJson = await pinRes.json();
      if (!pinRes.ok || !pinJson.ok || !pinJson.overrideToken) {
        throw new Error(pinJson.error || 'Invalid Manager PIN');
      }

      const res = await apiFetch('/api/v1/sales/void', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          saleId: voidModal.sale.id,
          overrideToken: pinJson.overrideToken,
          reason: voidReason,
        }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error);

      playScanBeep();
      setVoidModal({ open: false, sale: null });
      setVoidPin('');
      setBanner({
        kind: 'success',
        text: t(
          lang,
          `বিল ${json.invoiceNo} বাতিল (Void) করা হয়েছে ও স্টক ফেরত এসেছে`,
          `Invoice ${json.invoiceNo} voided with Manager approval & stock restored`
        ),
      });
      await onRefresh();
    } catch (err) {
      playErrorBeep();
      setBanner({ kind: 'error', text: (err as Error).message });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-5">
      {/* Header */}
      <div className="bg-white border border-slate-200 rounded-xl p-5 flex flex-wrap items-center justify-between gap-4">
        <div>
          <p className="text-xs font-medium text-slate-500">
            {t(
              lang,
              'আংশিক ফেরত (ভালো বনাম ড্যামেজ স্টক) · শিফট Z-রিপোর্ট · অপরিবর্তনীয় অডিট লগ',
              'Partial Sales Returns (Good vs Damaged) · Shift Z-Reports · Append-Only Audit Log'
            )}
          </p>
          <h1 className="text-2xl font-bold text-slate-900 mt-0.5">
            {t(lang, 'বিক্রয় ফেরত, বাতিল ও Z-রিপোর্ট', 'Returns, Voids & Shift Z-Reports')}
          </h1>
        </div>

        <div className="flex flex-wrap gap-2">
          {(
            [
              { id: 'returns', bn: 'ইনভয়েস ও ফেরত', en: 'Invoices & Returns' },
              { id: 'zreports', bn: `Z-রিপোর্ট ইতিহাস (${bootstrap.shiftHistory.length})`, en: `Z-Reports (${bootstrap.shiftHistory.length})` },
              { id: 'audit', bn: `অডিট লগ (${bootstrap.auditLogs.length})`, en: `Audit Trail (${bootstrap.auditLogs.length})` },
            ] as const
          ).map((tab) => (
            <button
              key={tab.id}
              type="button"
              onClick={() => setSubTab(tab.id)}
              className={`h-10 px-4 rounded-lg text-sm font-semibold cursor-pointer ${
                subTab === tab.id
                  ? 'bg-slate-900 text-white'
                  : 'bg-slate-50 border border-slate-300 text-slate-700 hover:bg-slate-100'
              }`}
            >
              {t(lang, tab.bn, tab.en)}
            </button>
          ))}
        </div>
      </div>

      {banner && (
        <div
          className={`px-4 py-3 rounded-lg border text-sm font-medium flex items-center justify-between ${
            banner.kind === 'success'
              ? 'bg-emerald-50 border-emerald-300 text-emerald-900'
              : 'bg-red-50 border-red-300 text-red-900'
          }`}
        >
          <span className="flex items-center gap-2">
            <CheckCircle2 className="w-4 h-4 shrink-0" />
            {banner.text}
          </span>
          <button type="button" onClick={() => setBanner(null)}>
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {/* TAB 1: INVOICE SEARCH + PARTIAL RETURN / VOID */}
      {subTab === 'returns' && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-start">
          {/* Left 5 Cols: Recent Invoices List */}
          <div className="lg:col-span-5 bg-white border border-slate-200 rounded-xl overflow-hidden">
            <div className="p-3 border-b border-slate-200">
              <div className="relative">
                <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
                <input
                  type="text"
                  value={invoiceSearch}
                  onChange={(e) => setInvoiceSearch(e.target.value)}
                  placeholder={t(lang, 'ইনভয়েস নং বা গ্রাহকের নাম খুঁজুন...', 'Search invoice no or customer...')}
                  className="w-full h-10 pl-9 pr-3 border border-slate-300 rounded-lg text-sm"
                />
              </div>
            </div>
            <div className="divide-y divide-slate-100 max-h-[540px] overflow-y-auto">
              {filteredSales.map((s) => {
                const active = selectedSale?.id === s.id;
                return (
                  <button
                    key={s.id}
                    type="button"
                    onClick={() => {
                      setSelectedSaleId(s.id);
                      setReturnQtyMap({});
                    }}
                    className={`w-full text-left p-3.5 hover:bg-slate-50 transition-colors cursor-pointer flex items-center justify-between ${
                      active ? 'bg-emerald-50/70' : ''
                    }`}
                  >
                    <div>
                      <div className="font-mono-tabular font-bold text-sm text-slate-900">
                        {s.invoice_no}
                        {s.negative_stock_flag === 1 && (
                          <span className="ml-2 text-xs text-amber-700 font-sans">· Neg-Stock</span>
                        )}
                      </div>
                      <div className="text-xs text-slate-500 mt-0.5">
                        {s.customer_name ?? t(lang, 'ওয়াক-ইন', 'Walk-in')} · {s.business_date} ·{' '}
                        <span
                          className={`font-semibold uppercase ${
                            s.status === 'voided'
                              ? 'text-red-700'
                              : s.status === 'completed'
                              ? 'text-emerald-700'
                              : 'text-amber-700'
                          }`}
                        >
                          {s.status}
                        </span>
                      </div>
                    </div>
                    <div className="text-right font-mono-tabular">
                      <div className="font-bold text-slate-900">৳{s.grand_total}</div>
                      {Number(s.due_amount) > 0 && (
                        <div className="text-xs text-red-700">Due ৳{s.due_amount}</div>
                      )}
                    </div>
                  </button>
                );
              })}
            </div>
          </div>

          {/* Right 7 Cols: Selected Invoice Return / Void Workspace */}
          <div className="lg:col-span-7 bg-white border border-slate-200 rounded-xl p-5 space-y-4">
            {!selectedSale ? (
              <div className="py-12 text-center text-slate-500 text-sm">
                {t(lang, 'বাম পাশ থেকে একটি ইনভয়েস নির্বাচন করুন', 'Select an invoice from the left')}
              </div>
            ) : (
              <>
                <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 pb-3">
                  <div>
                    <div className="font-mono-tabular text-lg font-bold text-slate-900">
                      {selectedSale.invoice_no}
                    </div>
                    <div className="text-xs text-slate-500">
                      {selectedSale.customer_name ?? t(lang, 'ওয়াক-ইন ক্রেতা', 'Walk-in Customer')} ·{' '}
                      {t(lang, 'সর্বমোট:', 'Total:')} ৳{selectedSale.grand_total} ·{' '}
                      {t(lang, 'পরিশোধিত:', 'Paid:')} ৳{selectedSale.paid_amount} ·{' '}
                      {t(lang, 'অবস্থা:', 'Status:')} <strong className="uppercase">{selectedSale.status}</strong>
                    </div>
                  </div>
                  {selectedSale.status === 'completed' && (
                    <button
                      type="button"
                      onClick={() => setVoidModal({ open: true, sale: selectedSale })}
                      className="h-10 px-3.5 rounded-lg border border-red-300 bg-red-50 hover:bg-red-100 text-red-800 text-xs font-semibold flex items-center gap-1.5 cursor-pointer"
                    >
                      <Ban className="w-4 h-4" />
                      {t(lang, 'পুরো বিল বাতিল (Manager PIN)', 'Void Whole Bill (PIN)')}
                    </button>
                  )}
                </div>

                {['completed', 'partially_returned'].includes(selectedSale.status) ? (
                  <form onSubmit={handleSubmitReturn} className="space-y-4">
                    <div className="overflow-x-auto border border-slate-200 rounded-lg">
                      <table className="w-full text-left border-collapse text-sm">
                        <thead>
                          <tr className="bg-slate-50 border-b border-slate-200 text-xs font-semibold text-slate-500">
                            <th className="py-2.5 px-3">{t(lang, 'পণ্য', 'Item')}</th>
                            <th className="py-2.5 px-3 text-right">{t(lang, 'বিক্রি / ফেরত', 'Sold / Ret')}</th>
                            <th className="py-2.5 px-3 text-center">{t(lang, 'ফেরত পরিমাণ', 'Return Qty')}</th>
                            <th className="py-2.5 px-3">{t(lang, 'অবস্থা', 'Condition')}</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-100">
                          {selectedSale.items.map((item) => {
                            const maxRemaining = new Decimal(item.quantity).sub(item.returned_qty);
                            const cond = conditionMap[item.id] ?? 'good';
                            return (
                              <tr key={item.id}>
                                <td className="py-2.5 px-3">
                                  <div className="font-semibold text-slate-900">{item.product_name_snapshot}</div>
                                  <div className="text-xs font-mono-tabular text-slate-500">
                                    Line Total: ৳{item.line_total}
                                  </div>
                                </td>
                                <td className="py-2.5 px-3 text-right font-mono-tabular text-xs">
                                  {item.quantity} / <span className="text-amber-700">{item.returned_qty}</span>
                                </td>
                                <td className="py-2.5 px-3 text-center">
                                  <input
                                    type="number"
                                    step="0.001"
                                    min={0}
                                    max={maxRemaining.toNumber()}
                                    disabled={maxRemaining.lte(0)}
                                    value={returnQtyMap[item.id] ?? ''}
                                    placeholder="0"
                                    onChange={(e) =>
                                      setReturnQtyMap((p) => ({ ...p, [item.id]: e.target.value }))
                                    }
                                    className="w-24 h-9 px-2 text-center font-mono-tabular border border-slate-300 rounded bg-white disabled:bg-slate-100"
                                  />
                                </td>
                                <td className="py-2.5 px-3">
                                  <select
                                    value={cond}
                                    onChange={(e) =>
                                      setConditionMap((p) => ({
                                        ...p,
                                        [item.id]: e.target.value as 'good' | 'damaged',
                                      }))
                                    }
                                    className="h-9 px-2 border border-slate-300 rounded bg-white text-xs font-semibold"
                                  >
                                    <option value="good">{t(lang, 'ভালো (সেলস ফ্লোরে)', 'Good (Restock Floor)')}</option>
                                    <option value="damaged">{t(lang, 'ক্ষতিগ্রস্ত (ড্যামেজ)', 'Damaged (Write-off)')}</option>
                                  </select>
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                      <div>
                        <label className="block text-xs font-semibold text-slate-600 mb-1">
                          {t(lang, 'ফেরতের মাধ্যম', 'Refund Method')}
                        </label>
                        <div className="grid grid-cols-2 gap-2">
                          <button
                            type="button"
                            onClick={() => setRefundType('cash')}
                            className={`h-10 rounded-lg border text-xs font-semibold cursor-pointer ${
                              refundType === 'cash'
                                ? 'bg-slate-900 text-white border-slate-900'
                                : 'bg-white border-slate-300'
                            }`}
                          >
                            {t(lang, 'নগদ টাকা ফেরত', 'Cash Refund')}
                          </button>
                          <button
                            type="button"
                            disabled={!selectedSale.customer_id}
                            onClick={() => setRefundType('store_credit')}
                            className={`h-10 rounded-lg border text-xs font-semibold cursor-pointer disabled:opacity-40 ${
                              refundType === 'store_credit'
                                ? 'bg-slate-900 text-white border-slate-900'
                                : 'bg-white border-slate-300'
                            }`}
                          >
                            {t(lang, 'স্টোর ক্রেডিট', 'Store Credit')}
                          </button>
                        </div>
                      </div>
                      <div>
                        <label className="block text-xs font-semibold text-slate-600 mb-1">
                          {t(lang, 'ফেরতের কারণ', 'Return Reason')}
                        </label>
                        <input
                          type="text"
                          required
                          value={returnReason}
                          onChange={(e) => setReturnReason(e.target.value)}
                          className="w-full h-10 px-3 border border-slate-300 rounded-lg text-sm"
                        />
                      </div>
                    </div>

                    <div className="p-3.5 bg-slate-50 border border-slate-200 rounded-lg flex items-center justify-between">
                      <span className="text-sm font-semibold text-slate-700">
                        {t(lang, 'আনুপাতিক ফেরতযোগ্য টাকা (ডিসকাউন্ট ও ভ্যাট সমন্বিত):', 'Proportional Refund Amount:')}
                      </span>
                      <span className="text-xl font-bold font-mono-tabular text-slate-900">
                        ৳{returnPreview.totalRefund}
                      </span>
                    </div>

                    <button
                      type="submit"
                      disabled={busy || returnPreview.items.length === 0}
                      className="w-full h-11 bg-amber-700 hover:bg-amber-800 disabled:bg-slate-300 text-white font-bold rounded-lg flex items-center justify-center gap-2 cursor-pointer"
                    >
                      <RotateCcw className="w-4 h-4" />
                      {t(lang, 'আংশিক ফেরত সম্পন্ন করুন', 'Process Sales Return')}
                    </button>
                  </form>
                ) : (
                  <div className="p-4 rounded-lg bg-slate-50 border border-slate-200 text-sm text-slate-600">
                    {t(
                      lang,
                      `এই ইনভয়েসটির অবস্থা "${selectedSale.status}" — আর ফেরত নেওয়া যাবে না।`,
                      `Invoice status is "${selectedSale.status}" — no further return/void actions available.`
                    )}
                  </div>
                )}
              </>
            )}
          </div>
        </div>
      )}

      {/* TAB 2: SHIFT Z-REPORT HISTORY */}
      {subTab === 'zreports' && (
        <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse text-sm">
              <thead>
                <tr className="bg-slate-50 border-b border-slate-200 text-xs font-semibold text-slate-500">
                  <th className="py-3 px-4">{t(lang, 'কাউন্টার ও ক্যাশিয়ার', 'Counter & Cashier')}</th>
                  <th className="py-3 px-3">{t(lang, 'ব্যবসার দিন', 'Business Date')}</th>
                  <th className="py-3 px-3 text-right">{t(lang, 'ওপেনিং ক্যাশ', 'Opening')}</th>
                  <th className="py-3 px-3 text-right">{t(lang, 'প্রত্যাশিত নগদ', 'Expected')}</th>
                  <th className="py-3 px-3 text-right">{t(lang, 'গণনাকৃত নগদ', 'Actual')}</th>
                  <th className="py-3 px-3 text-right">{t(lang, 'পার্থক্য', 'Variance')}</th>
                  <th className="py-3 px-4">{t(lang, 'অবস্থা', 'Status')}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 font-mono-tabular">
                {bootstrap.shiftHistory.map((sh) => (
                  <tr key={sh.id} className="hover:bg-slate-50">
                    <td className="py-3 px-4 font-sans">
                      <div className="font-semibold text-slate-900">
                        {sh.device_code} · {lang === 'bn' ? sh.cashier_name_bn : sh.cashier_name_en}
                      </div>
                      <div className="text-xs text-slate-500 font-mono-tabular">
                        {new Date(sh.opened_at).toLocaleString()}
                      </div>
                    </td>
                    <td className="py-3 px-3 text-slate-700">{sh.business_date}</td>
                    <td className="py-3 px-3 text-right">৳{sh.opening_cash}</td>
                    <td className="py-3 px-3 text-right">{sh.expected_cash ? `৳${sh.expected_cash}` : '—'}</td>
                    <td className="py-3 px-3 text-right">{sh.actual_cash ? `৳${sh.actual_cash}` : '—'}</td>
                    <td
                      className={`py-3 px-3 text-right font-bold ${
                        sh.variance && Number(sh.variance) !== 0 ? 'text-red-700' : 'text-emerald-700'
                      }`}
                    >
                      {sh.variance ? `৳${sh.variance}` : '—'}
                    </td>
                    <td className="py-3 px-4 uppercase text-xs font-bold">
                      <span className={sh.status === 'open' ? 'text-emerald-700' : 'text-slate-600'}>
                        {sh.status}
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* TAB 3: IMMUTABLE AUDIT LOGS */}
      {subTab === 'audit' && (
        <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
          <div className="px-4 py-3 border-b border-slate-200 bg-slate-50 flex items-center justify-between">
            <span className="text-sm font-bold text-slate-900 flex items-center gap-2">
              <ClipboardList className="w-4 h-4 text-slate-700" />
              {t(lang, 'অপরিবর্তনীয় অডিট ট্রেইল (Manager Overrides & Voids)', 'Immutable Audit Trail (approved_by tracked)')}
            </span>
          </div>
          <div className="divide-y divide-slate-100 text-xs">
            {bootstrap.auditLogs.length === 0 ? (
              <div className="p-8 text-center text-slate-500">
                {t(lang, 'এখনো কোনো অডিট এন্ট্রি নেই', 'No audit events recorded yet')}
              </div>
            ) : (
              bootstrap.auditLogs.map((al, idx) => (
                <div key={String(al.id ?? idx)} className="p-3.5 flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <span className="font-mono-tabular font-bold uppercase text-slate-900">
                      {String(al.action)}
                    </span>
                    <span className="text-slate-500 ml-2">
                      · {String(al.table_name)} · Actor: {String(al.user_name_bn ?? 'System')}
                      {al.approver_name_bn ? ` · Approved By: ${String(al.approver_name_bn)}` : ''}
                    </span>
                    <div className="font-mono-tabular text-slate-600 mt-1 break-all">
                      {String(al.new_values ?? '')}
                    </div>
                  </div>
                  <div className="font-mono-tabular text-slate-400">
                    {new Date(String(al.created_at)).toLocaleString()}
                  </div>
                </div>
              ))
            )}
          </div>
        </div>
      )}

      {/* MODAL: VOID WHOLE BILL WITH MANAGER PIN */}
      {voidModal.open && voidModal.sale && (
        <div className="fixed inset-0 bg-slate-900/50 z-50 flex items-center justify-center p-4">
          <div className="bg-white border border-slate-200 rounded-xl max-w-md w-full p-6 space-y-4">
            <div className="flex items-start justify-between">
              <div className="flex items-center gap-2 text-red-700">
                <ShieldAlert className="w-5 h-5" />
                <h3 className="text-lg font-bold">
                  {t(lang, `ইনভয়েস বাতিল (${voidModal.sale.invoice_no})`, `Void Invoice (${voidModal.sale.invoice_no})`)}
                </h3>
              </div>
              <button onClick={() => setVoidModal({ open: false, sale: null })}>
                <X className="w-5 h-5" />
              </button>
            </div>
            <form onSubmit={handleConfirmVoid} className="space-y-3">
              <input
                type="text"
                required
                value={voidReason}
                onChange={(e) => setVoidReason(e.target.value)}
                placeholder={t(lang, 'বাতিলের কারণ', 'Reason for void')}
                className="w-full h-10 px-3 border border-slate-300 rounded-lg text-sm"
              />
              <input
                type="password"
                inputMode="numeric"
                maxLength={6}
                required
                autoFocus
                value={voidPin}
                onChange={(e) => setVoidPin(e.target.value)}
                placeholder="••••"
                className="w-full h-11 px-3 border border-slate-300 rounded-lg font-mono-tabular tracking-widest text-lg"
              />
              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setVoidModal({ open: false, sale: null })}
                  className="h-10 px-4 rounded-lg border border-slate-300 text-sm font-semibold"
                >
                  {t(lang, 'ফিরে যান', 'Cancel')}
                </button>
                <button
                  type="submit"
                  disabled={busy}
                  className="h-10 px-4 rounded-lg bg-red-700 hover:bg-red-800 text-white text-sm font-semibold cursor-pointer"
                >
                  {t(lang, 'বাতিল নিশ্চিত করুন', 'Confirm Void')}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* MODAL: SALES RETURN MANAGER PIN APPROVAL (when cashier submits return) */}
      {returnPinModal && (
        <div className="fixed inset-0 bg-slate-900/50 z-50 flex items-center justify-center p-4">
          <div className="bg-white border border-slate-200 rounded-xl max-w-md w-full p-6 space-y-4">
            <div className="flex items-start justify-between">
              <div className="flex items-center gap-2 text-amber-800">
                <ShieldAlert className="w-5 h-5" />
                <h3 className="text-lg font-bold">
                  {t(lang, 'ফেরত অনুমোদনের জন্য ম্যানেজার পিন দিন', 'Manager PIN Required for Return')}
                </h3>
              </div>
              <button onClick={() => setReturnPinModal(false)}>
                <X className="w-5 h-5" />
              </button>
            </div>
            <p className="text-xs text-slate-600">
              {t(
                lang,
                `মোট ফেরত: ৳${returnPreview.totalRefund} — অনুমোদনের জন্য ম্যানেজার বা মালিকের পিন দিন।`,
                `Refund Total: ৳${returnPreview.totalRefund} — Manager or Owner approval required.`
              )}
            </p>
            <form onSubmit={handleConfirmReturnWithPin} className="space-y-3">
              <input
                type="password"
                inputMode="numeric"
                maxLength={6}
                required
                autoFocus
                value={returnPin}
                onChange={(e) => setReturnPin(e.target.value)}
                placeholder="••••"
                className="w-full h-11 px-3 border border-slate-300 rounded-lg font-mono-tabular tracking-widest text-lg"
              />
              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setReturnPinModal(false)}
                  className="h-10 px-4 rounded-lg border border-slate-300 text-sm font-semibold"
                >
                  {t(lang, 'ফিরে যান', 'Cancel')}
                </button>
                <button
                  type="submit"
                  disabled={busy}
                  className="h-10 px-4 rounded-lg bg-amber-700 hover:bg-amber-800 text-white text-sm font-semibold cursor-pointer"
                >
                  {t(lang, 'অনুমোদন ও ফেরত সম্পন্ন করুন', 'Approve & Process Return')}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};
