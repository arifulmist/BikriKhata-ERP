import React, { useMemo, useState } from 'react';
import Decimal from 'decimal.js';
import {
  CheckCircle2,
  Layers,
  PackagePlus,
  Search,
  Settings2,
  ShieldCheck,
  Warehouse,
  X,
} from 'lucide-react';
import { AuthUser, BootstrapPayload, Lang } from '../types/erp';
import { t } from '../i18n/labels';
import { calculateWeightedAverageCost } from '../domain/vatPricingEngine';
import { playErrorBeep, playScanBeep } from '../utils/audioFeedback';
import { apiFetch } from '../utils/apiClient';

interface InventoryGrnViewProps {
  lang: Lang;
  authUser: AuthUser;
  bootstrap: BootstrapPayload;
  onRefresh: () => Promise<void>;
}

export const InventoryGrnView: React.FC<InventoryGrnViewProps> = ({
  lang,
  authUser,
  bootstrap,
  onRefresh,
}) => {
  const [search, setSearch] = useState('');
  const [subTab, setSubTab] = useState<'stock' | 'grn' | 'ledger'>('stock');

  // Direct GRN Form State
  const [supplierName, setSupplierName] = useState('মেসার্স ঢাকা ফুড সাপ্লায়ার্স');
  const [supplierInvoiceNo, setSupplierInvoiceNo] = useState('');
  const [landedCostTotal, setLandedCostTotal] = useState('0.00');
  const [selectedVariantId, setSelectedVariantId] = useState<number>(
    bootstrap.products[0]?.variant_id ?? 1
  );
  const [acceptedQty, setAcceptedQty] = useState('10');
  const [rejectedQty, setRejectedQty] = useState('0');
  const [unitCost, setUnitCost] = useState(bootstrap.products[0]?.unit_cost ?? '62.0000');
  const [batchNo, setBatchNo] = useState('');
  const [expiryDate, setExpiryDate] = useState('');
  const [grnQueue, setGrnQueue] = useState<
    Array<{
      variantId: number;
      nameBn: string;
      nameEn: string;
      sku: string;
      acceptedQty: string;
      rejectedQty: string;
      unitCost: string;
      batchNo: string;
      expiryDate: string;
    }>
  >([]);

  const [busy, setBusy] = useState(false);
  const [banner, setBanner] = useState<{ kind: 'success' | 'error'; text: string } | null>(null);

  const multiWarehouseEnabled = bootstrap.settings.enable_multi_warehouse === 'true';
  const glAccountingEnabled = bootstrap.settings.enable_gl_accounting === 'true';

  const filteredProducts = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return bootstrap.products;
    return bootstrap.products.filter(
      (p) =>
        p.name_bn.toLowerCase().includes(q) ||
        p.name_en.toLowerCase().includes(q) ||
        p.sku.toLowerCase().includes(q) ||
        p.barcodes.some((b) => b.includes(q))
    );
  }, [bootstrap.products, search]);

  const selectedProduct = useMemo(
    () => bootstrap.products.find((p) => p.variant_id === selectedVariantId) ?? bootstrap.products[0],
    [bootstrap.products, selectedVariantId]
  );

  // Live WAC Preview for current selected GRN item
  const liveWacPreview = useMemo(() => {
    if (!selectedProduct) return null;
    const totalAcc = grnQueue.reduce(
      (acc, i) => acc.add(i.acceptedQty || 0),
      new Decimal(acceptedQty || 0)
    );
    const landedShare =
      totalAcc.gt(0) && Number(landedCostTotal || 0) > 0
        ? new Decimal(landedCostTotal || 0)
            .mul(acceptedQty || 0)
            .div(totalAcc)
            .toDecimalPlaces(2)
        : new Decimal(0);

    return calculateWeightedAverageCost({
      oldQty: selectedProduct.stock_qty,
      oldAvgCost: selectedProduct.unit_cost,
      inQty: acceptedQty || 0,
      inUnitCost: unitCost || 0,
      landedCostAllocated: landedShare.toFixed(2),
    });
  }, [selectedProduct, acceptedQty, unitCost, landedCostTotal, grnQueue]);

  const handleToggleSetting = async (key: string, currentVal: boolean) => {
    try {
      const nextVal = currentVal ? 'false' : 'true';
      const res = await apiFetch('/api/v1/settings/toggle', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ key, value: nextVal }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json.error || 'Failed to update setting');
      playScanBeep();
      await onRefresh();
    } catch (err) {
      playErrorBeep();
      setBanner({ kind: 'error', text: (err as Error).message });
    }
  };

  const handleAddGrnLine = () => {
    if (!selectedProduct) return;
    if (Number(acceptedQty) <= 0) {
      playErrorBeep();
      setBanner({ kind: 'error', text: t(lang, 'গ্রহণকৃত পরিমাণ ০-এর বেশি হতে হবে', 'Accepted qty must be > 0') });
      return;
    }
    setGrnQueue((prev) => [
      ...prev,
      {
        variantId: selectedProduct.variant_id,
        nameBn: selectedProduct.name_bn,
        nameEn: selectedProduct.name_en,
        sku: selectedProduct.sku,
        acceptedQty: new Decimal(acceptedQty || 0).toFixed(selectedProduct.allow_decimal ? 3 : 0),
        rejectedQty: new Decimal(rejectedQty || 0).toFixed(selectedProduct.allow_decimal ? 3 : 0),
        unitCost: new Decimal(unitCost || 0).toFixed(4),
        batchNo: batchNo.trim(),
        expiryDate: expiryDate.trim(),
      },
    ]);
    playScanBeep();
  };

  const handlePostDirectGrn = async (e: React.FormEvent) => {
    e.preventDefault();
    const linesToSubmit =
      grnQueue.length > 0
        ? grnQueue
        : selectedProduct
        ? [
            {
              variantId: selectedProduct.variant_id,
              nameBn: selectedProduct.name_bn,
              nameEn: selectedProduct.name_en,
              sku: selectedProduct.sku,
              acceptedQty,
              rejectedQty,
              unitCost,
              batchNo: batchNo.trim(),
              expiryDate: expiryDate.trim(),
            },
          ]
        : [];

    if (linesToSubmit.length === 0) return;

    setBusy(true);
    try {
      const res = await apiFetch('/api/v1/inventory/grn', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          supplierName: supplierName.trim() || 'Local Supplier',
          supplierInvoiceNo: supplierInvoiceNo.trim() || undefined,
          landedCostTotal: landedCostTotal || '0.00',
          warehouseId: 1,
          items: linesToSubmit.map((l) => ({
            variantId: l.variantId,
            acceptedQty: l.acceptedQty,
            rejectedQty: l.rejectedQty,
            unitCost: l.unitCost,
            batchNo: l.batchNo || undefined,
            expiryDate: l.expiryDate || undefined,
          })),
        }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error);

      playScanBeep();
      setGrnQueue([]);
      setSupplierInvoiceNo('');
      setLandedCostTotal('0.00');
      setBatchNo('');
      setExpiryDate('');
      setBanner({
        kind: 'success',
        text: t(
          lang,
          `মাল গ্রহণ (GRN) সম্পন্ন: ${json.grnNo} · মোট মূল্য ৳${json.grandTotal} · WAC হালনাগাদ হয়েছে`,
          `Direct GRN Posted: ${json.grnNo} · Total ৳${json.grandTotal} · WAC & Ledger updated`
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
      {/* Header & Progressive Disclosure Toggles */}
      <div className="bg-white border border-slate-200 rounded-xl p-5 flex flex-wrap items-center justify-between gap-4">
        <div>
          <p className="text-xs font-medium text-slate-500">
            {t(
              lang,
              'ওয়েটেড এভারেজ কস্ট (WAC) · অপরিবর্তনীয় আইটেম লেজার',
              'Weighted Average Cost (WAC) · Immutable Append-Only Item Ledger'
            )}
          </p>
          <h1 className="text-2xl font-bold text-slate-900 mt-0.5">
            {t(lang, 'স্টক ও মাল গ্রহণ (Direct GRN)', 'Inventory, Stock & Direct GRN')}
          </h1>
        </div>

        {/* Progressive Disclosure Switches (Owner Only) */}
        {authUser.role_code === 'owner' && (
          <div className="flex flex-wrap items-center gap-3">
            <button
              type="button"
              onClick={() => handleToggleSetting('enable_multi_warehouse', multiWarehouseEnabled)}
              className={`h-10 px-3.5 rounded-lg border text-xs font-semibold flex items-center gap-2 cursor-pointer transition-colors ${
                multiWarehouseEnabled
                  ? 'bg-slate-900 text-white border-slate-900'
                  : 'bg-slate-50 text-slate-700 border-slate-300 hover:bg-slate-100'
              }`}
            >
              <Warehouse className="w-4 h-4" />
              {t(
                lang,
                `মাল্টি-গুদাম: ${multiWarehouseEnabled ? 'চালু' : 'বন্ধ'}`,
                `Multi-Warehouse: ${multiWarehouseEnabled ? 'ON' : 'OFF'}`
              )}
            </button>
            <button
              type="button"
              onClick={() => handleToggleSetting('enable_gl_accounting', glAccountingEnabled)}
              className={`h-10 px-3.5 rounded-lg border text-xs font-semibold flex items-center gap-2 cursor-pointer transition-colors ${
                glAccountingEnabled
                  ? 'bg-slate-900 text-white border-slate-900'
                  : 'bg-slate-50 text-slate-700 border-slate-300 hover:bg-slate-100'
              }`}
            >
              <Settings2 className="w-4 h-4" />
              {t(
                lang,
                `অ্যাকাউন্টিং GL: ${glAccountingEnabled ? 'চালু' : 'বন্ধ'}`,
                `GL Auto-Posting: ${glAccountingEnabled ? 'ON' : 'OFF'}`
              )}
            </button>
          </div>
        )}
      </div>

      {/* Progressive Disclosure Info Panels when enabled */}
      {(multiWarehouseEnabled || glAccountingEnabled) && (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          {multiWarehouseEnabled && (
            <div className="bg-white border border-slate-200 rounded-xl p-4">
              <div className="text-xs font-semibold text-slate-500 mb-2">
                {t(lang, 'সক্রিয় গুদামসমূহ (Warehouses)', 'Active Branch Warehouses')}
              </div>
              <div className="divide-y divide-slate-100 text-sm">
                {bootstrap.warehouses.map((w) => (
                  <div key={w.id} className="py-2 flex items-center justify-between">
                    <span className="font-semibold text-slate-900">
                      {lang === 'bn' ? w.name_bn : w.name_en}
                    </span>
                    <span className="font-mono-tabular text-xs text-slate-500">
                      {w.code} · {w.warehouse_type} {w.is_default ? '· Default' : ''}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}

          {glAccountingEnabled && (
            <div className="bg-white border border-slate-200 rounded-xl p-4">
              <div className="text-xs font-semibold text-slate-500 mb-2">
                {t(lang, 'বাংলাদেশ চার্ট অব অ্যাকাউন্টস (অটো-পোস্টিং প্রস্তুত)', 'BD Chart of Accounts (Phase 3 GL Active)')}
              </div>
              <div className="text-xs text-slate-700 space-y-1 font-mono-tabular">
                <div>Dr 1110 Cash / 1120 bKash · Cr 4100 Sales Revenue · Cr 2210 Output VAT</div>
                <div>Dr 5100 COGS (WAC) · Cr 1200 Inventory Asset</div>
                <div>Dr 1200 Inventory Asset (GRN + Landed) · Cr 2100 Accounts Payable</div>
              </div>
            </div>
          )}
        </div>
      )}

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

      {/* Sub-navigation tabs */}
      <div className="flex flex-wrap items-center gap-2 border-b border-slate-200 pb-3">
        {(
          [
            { id: 'stock', bn: `বর্তমান স্টক (${bootstrap.products.length})`, en: `Current Stock (${bootstrap.products.length})` },
            { id: 'grn', bn: 'সরাসরি মাল গ্রহণ (Direct GRN)', en: 'Receive Goods (Direct GRN)' },
            { id: 'ledger', bn: `অপরিবর্তনীয় স্টক লেজার (${bootstrap.ledgerEntries.length})`, en: `Immutable Item Ledger (${bootstrap.ledgerEntries.length})` },
          ] as const
        ).map((tab) => (
          <button
            key={tab.id}
            type="button"
            onClick={() => setSubTab(tab.id)}
            className={`h-10 px-4 rounded-lg text-sm font-semibold cursor-pointer transition-colors ${
              subTab === tab.id
                ? 'bg-slate-900 text-white'
                : 'bg-white border border-slate-200 text-slate-700 hover:bg-slate-50'
            }`}
          >
            {t(lang, tab.bn, tab.en)}
          </button>
        ))}
      </div>

      {/* TAB 1: CURRENT STOCK & MULTI-BARCODE CATALOG */}
      {subTab === 'stock' && (
        <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
          <div className="p-4 border-b border-slate-200 flex flex-wrap items-center justify-between gap-3">
            <div className="relative flex-1 min-w-[260px] max-w-md">
              <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder={t(lang, 'পণ্য, SKU বা বারকোড খুঁজুন...', 'Filter by Bangla/English name, SKU, or barcode...')}
                className="w-full h-10 pl-9 pr-3 border border-slate-300 rounded-lg text-sm"
              />
            </div>
            <button
              type="button"
              onClick={() => setSubTab('grn')}
              className="h-10 px-4 rounded-lg bg-emerald-700 hover:bg-emerald-800 text-white text-sm font-semibold flex items-center gap-2 cursor-pointer"
            >
              <PackagePlus className="w-4 h-4" />
              {t(lang, 'নতুন মাল গ্রহণ (GRN)', 'New Direct GRN')}
            </button>
          </div>

          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse text-sm">
              <thead>
                <tr className="bg-slate-50 border-b border-slate-200 text-xs font-semibold text-slate-500">
                  <th className="py-3 px-4">{t(lang, 'পণ্য ও বারকোড', 'Product & Multi-Barcodes')}</th>
                  <th className="py-3 px-3">{t(lang, 'ভ্যাট / SD', 'VAT / SD')}</th>
                  <th className="py-3 px-3 text-right">{t(lang, 'খুচরা মূল্য', 'Retail MRP')}</th>
                  <th className="py-3 px-3 text-right">{t(lang, 'গড় ক্রয়মূল্য (WAC)', 'Avg Cost (WAC)')}</th>
                  <th className="py-3 px-4 text-right">{t(lang, 'মজুদ স্টক', 'On-Hand Stock')}</th>
                  <th className="py-3 px-4">{t(lang, 'মেয়াদ (FEFO)', 'Nearest Expiry')}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {filteredProducts.map((p) => {
                  const qty = Number(p.stock_qty);
                  const isNeg = qty < 0;
                  const isLow = qty <= Number(p.min_stock);
                  return (
                    <tr key={p.variant_id} className="hover:bg-slate-50">
                      <td className="py-3 px-4">
                        <div className="font-semibold text-slate-900">
                          {lang === 'bn' ? p.name_bn : p.name_en}
                        </div>
                        <div className="text-xs text-slate-500 font-mono-tabular mt-0.5">
                          {p.sku} · {p.barcodes.join(', ') || (p.scale_plu_code ? `Scale PLU ${p.scale_plu_code}` : 'No Barcode')}
                        </div>
                      </td>
                      <td className="py-3 px-3 font-mono-tabular text-xs text-slate-600">
                        VAT {Number(p.vat_rate)}% {Number(p.sd_rate) > 0 ? `· SD ${Number(p.sd_rate)}%` : ''} ·{' '}
                        {p.price_includes_vat ? 'Incl.' : 'Excl.'}
                      </td>
                      <td className="py-3 px-3 text-right font-mono-tabular font-semibold text-slate-900">
                        ৳{p.retail_price}
                      </td>
                      <td className="py-3 px-3 text-right font-mono-tabular text-slate-700">
                        ৳{p.unit_cost}
                      </td>
                      <td
                        className={`py-3 px-4 text-right font-mono-tabular font-bold ${
                          isNeg ? 'text-red-700' : isLow ? 'text-amber-700' : 'text-emerald-800'
                        }`}
                      >
                        {p.stock_qty} {p.unit_bn}
                        {isNeg ? ' (NEG)' : isLow ? ' (LOW)' : ''}
                      </td>
                      <td className="py-3 px-4 font-mono-tabular text-xs text-slate-600">
                        {p.nearest_expiry ?? '—'}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* TAB 2: DIRECT GRN & LANDED COST WAC CALCULATOR */}
      {subTab === 'grn' && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-start">
          <form
            onSubmit={handlePostDirectGrn}
            className="lg:col-span-7 bg-white border border-slate-200 rounded-xl p-5 space-y-4"
          >
            <div className="border-b border-slate-200 pb-3">
              <h2 className="text-lg font-bold text-slate-900">
                {t(lang, 'সরাসরি ক্রয় ও গুদামে মাল গ্রহণ (GRN)', 'Post Direct Goods Receipt (GRN)')}
              </h2>
              <p className="text-xs text-slate-500">
                {t(
                  lang,
                  'ভ্যান ভাড়া/ল্যান্ডেড কস্ট আনুপাতিকভাবে যোগ হয়ে পণ্যের গড় ক্রয়মূল্য (WAC) স্বয়ংক্রিয়ভাবে হিসাব হবে।',
                  'Transport/landed cost allocates proportionally across accepted units to recompute Weighted Average Cost (WAC).'
                )}
              </p>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <div>
                <label className="block text-xs font-semibold text-slate-600 mb-1">
                  {t(lang, 'সরবরাহকারী (Supplier)', 'Supplier Name')}
                </label>
                <input
                  type="text"
                  required
                  value={supplierName}
                  onChange={(e) => setSupplierName(e.target.value)}
                  className="w-full h-10 px-3 border border-slate-300 rounded-lg text-sm"
                />
              </div>
              <div>
                <label className="block text-xs font-semibold text-slate-600 mb-1">
                  {t(lang, 'চালান নং (Supplier Inv)', 'Supplier Invoice No')}
                </label>
                <input
                  type="text"
                  value={supplierInvoiceNo}
                  onChange={(e) => setSupplierInvoiceNo(e.target.value)}
                  placeholder="CH-2026-884"
                  className="w-full h-10 px-3 border border-slate-300 rounded-lg text-sm font-mono-tabular"
                />
              </div>
              <div>
                <label className="block text-xs font-semibold text-slate-600 mb-1">
                  {t(lang, 'পরিবহন / ল্যান্ডেড খরচ (৳)', 'Landed / Van Cost (BDT)')}
                </label>
                <input
                  type="number"
                  step="0.01"
                  min={0}
                  value={landedCostTotal}
                  onChange={(e) => setLandedCostTotal(e.target.value)}
                  className="w-full h-10 px-3 border border-slate-300 rounded-lg text-sm font-mono-tabular"
                />
              </div>
            </div>

            <div className="p-4 bg-slate-50 border border-slate-200 rounded-lg space-y-3">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-semibold text-slate-600 mb-1">
                    {t(lang, 'পণ্য নির্বাচন করুন', 'Select Product Variant')}
                  </label>
                  <select
                    value={selectedVariantId}
                    onChange={(e) => {
                      const vid = Number(e.target.value);
                      setSelectedVariantId(vid);
                      const prod = bootstrap.products.find((p) => p.variant_id === vid);
                      if (prod) setUnitCost(prod.unit_cost);
                    }}
                    className="w-full h-10 px-3 border border-slate-300 rounded-lg bg-white text-sm font-semibold"
                  >
                    {bootstrap.products.map((p) => (
                      <option key={p.variant_id} value={p.variant_id}>
                        {lang === 'bn' ? p.name_bn : p.name_en} (স্টক: {p.stock_qty})
                      </option>
                    ))}
                  </select>
                </div>
                <div className="grid grid-cols-3 gap-2">
                  <div>
                    <label className="block text-xs font-semibold text-slate-600 mb-1">
                      {t(lang, 'গৃহীত (Acc)', 'Accepted')}
                    </label>
                    <input
                      type="number"
                      step="0.001"
                      value={acceptedQty}
                      onChange={(e) => setAcceptedQty(e.target.value)}
                      className="w-full h-10 px-2 border border-slate-300 rounded-lg bg-white text-sm font-mono-tabular"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-semibold text-slate-600 mb-1">
                      {t(lang, 'বাতিল (Rej)', 'Rejected')}
                    </label>
                    <input
                      type="number"
                      step="0.001"
                      min={0}
                      value={rejectedQty}
                      onChange={(e) => setRejectedQty(e.target.value)}
                      className="w-full h-10 px-2 border border-slate-300 rounded-lg bg-white text-sm font-mono-tabular"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-semibold text-slate-600 mb-1">
                      {t(lang, 'ক্রয় দর (৳)', 'Unit Cost')}
                    </label>
                    <input
                      type="number"
                      step="0.0001"
                      value={unitCost}
                      onChange={(e) => setUnitCost(e.target.value)}
                      className="w-full h-10 px-2 border border-slate-300 rounded-lg bg-white text-sm font-mono-tabular"
                    />
                  </div>
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 items-end">
                <div>
                  <label className="block text-xs font-semibold text-slate-600 mb-1">
                    {t(lang, 'ব্যাচ নং (ঐচ্ছিক)', 'Batch No (Optional)')}
                  </label>
                  <input
                    type="text"
                    value={batchNo}
                    onChange={(e) => setBatchNo(e.target.value)}
                    placeholder="BATCH-2026"
                    className="w-full h-10 px-3 border border-slate-300 rounded-lg bg-white text-sm font-mono-tabular"
                  />
                </div>
                <div>
                  <label className="block text-xs font-semibold text-slate-600 mb-1">
                    {t(lang, 'মেয়াদ (ঐচ্ছিক)', 'Expiry Date')}
                  </label>
                  <input
                    type="date"
                    value={expiryDate}
                    onChange={(e) => setExpiryDate(e.target.value)}
                    className="w-full h-10 px-3 border border-slate-300 rounded-lg bg-white text-sm font-mono-tabular"
                  />
                </div>
                <button
                  type="button"
                  onClick={handleAddGrnLine}
                  className="h-10 px-3 rounded-lg border border-slate-300 bg-white hover:bg-slate-100 text-sm font-semibold cursor-pointer"
                >
                  {t(lang, '+ তালিকায় যোগ করুন', '+ Add Line to GRN')}
                </button>
              </div>
            </div>

            {grnQueue.length > 0 && (
              <div className="border border-slate-200 rounded-lg divide-y divide-slate-100 text-sm">
                {grnQueue.map((line, i) => (
                  <div key={`${line.variantId}-${i}`} className="p-2.5 flex items-center justify-between">
                    <div>
                      <span className="font-semibold">{lang === 'bn' ? line.nameBn : line.nameEn}</span>
                      <span className="text-xs text-slate-500 ml-2 font-mono-tabular">
                        {line.acceptedQty} × ৳{line.unitCost}
                      </span>
                    </div>
                    <button
                      type="button"
                      onClick={() => setGrnQueue((p) => p.filter((_, idx) => idx !== i))}
                      className="text-red-600 text-xs font-semibold cursor-pointer"
                    >
                      {t(lang, 'বাদ দিন', 'Remove')}
                    </button>
                  </div>
                ))}
              </div>
            )}

            <button
              type="submit"
              disabled={busy}
              className="w-full h-12 bg-emerald-700 hover:bg-emerald-800 text-white font-bold rounded-lg cursor-pointer"
            >
              {t(lang, 'GRN পোস্ট করুন ও স্টক/WAC বাড়ান', 'Post GRN & Update Stock + WAC')}
            </button>
          </form>

          {/* Live WAC Preview Card */}
          <div className="lg:col-span-5 bg-white border border-slate-200 rounded-xl p-5 space-y-4">
            <h3 className="text-base font-bold text-slate-900 flex items-center gap-2 border-b border-slate-200 pb-3">
              <Layers className="w-4 h-4 text-emerald-700" />
              {t(lang, 'লাইভ WAC গড় খরচ প্রিভিউ', 'Live Weighted Average Cost Preview')}
            </h3>
            {selectedProduct && liveWacPreview && (
              <div className="space-y-2.5 text-sm">
                <div className="font-semibold text-slate-900">
                  {lang === 'bn' ? selectedProduct.name_bn : selectedProduct.name_en}
                </div>
                <div className="grid grid-cols-2 gap-2 p-3 bg-slate-50 rounded-lg border border-slate-200">
                  <span className="text-slate-600">{t(lang, 'আগের স্টক', 'Prior Qty')}</span>
                  <span className="text-right font-mono-tabular font-semibold">
                    {selectedProduct.stock_qty} {selectedProduct.unit_bn}
                  </span>
                  <span className="text-slate-600">{t(lang, 'আগের গড় দর', 'Prior Avg Cost')}</span>
                  <span className="text-right font-mono-tabular font-semibold">৳{selectedProduct.unit_cost}</span>
                  <span className="text-slate-600">{t(lang, 'নতুন স্টক', 'New Total Qty')}</span>
                  <span className="text-right font-mono-tabular font-bold text-slate-900">
                    {liveWacPreview.newQty} {selectedProduct.unit_bn}
                  </span>
                  <span className="text-slate-600">{t(lang, 'নতুন গড় ক্রয়মূল্য (WAC)', 'New WAC Cost')}</span>
                  <span className="text-right font-mono-tabular font-bold text-emerald-800">
                    ৳{liveWacPreview.newAvgCost}
                  </span>
                  <span className="text-slate-600">{t(lang, 'মোট ইনভেন্টরি মূল্য', 'New Stock Value')}</span>
                  <span className="text-right font-mono-tabular font-semibold">৳{liveWacPreview.newValue}</span>
                </div>
                <p className="text-xs text-slate-500">
                  {Number(selectedProduct.stock_qty) <= 0
                    ? t(
                        lang,
                        'নেগেটিভ/শূন্য স্টকের কারণে নতুন WAC সরাসরি আগত ক্রয়মূল্যে রিসেট হবে (Zero/Negative Reset Policy)।',
                        'Because prior stock is ≤ 0, WAC cleanly resets to incoming effective unit cost.'
                      )
                    : t(
                        lang,
                        'পুরানো স্টক মূল্য + (নতুন ক্রয় + ল্যান্ডেড খরচ) ÷ মোট পরিমাণ।',
                        '(Old Value + Incoming Value + Landed Share) ÷ New Total Quantity.'
                      )}
                </p>
              </div>
            )}
          </div>
        </div>
      )}

      {/* TAB 3: IMMUTABLE APPEND-ONLY ITEM LEDGER */}
      {subTab === 'ledger' && (
        <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
          <div className="px-4 py-3 border-b border-slate-200 bg-slate-50 flex items-center justify-between">
            <span className="text-sm font-bold text-slate-900 flex items-center gap-2">
              <ShieldCheck className="w-4 h-4 text-emerald-700" />
              {t(lang, 'অপরিবর্তনীয় স্টক লেজার (Append-Only Truth)', 'Immutable Item Ledger Entries (Single Source of Truth)')}
            </span>
            <span className="text-xs text-slate-500">
              {t(lang, 'UPDATE / DELETE ডাটাবেজ ট্রিগার দ্বারা নিষিদ্ধ', 'Protected by DB triggers against UPDATE/DELETE')}
            </span>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="border-b border-slate-200 text-slate-500 bg-slate-50/50">
                  <th className="py-2.5 px-3">{t(lang, 'তারিখ', 'Posting Date')}</th>
                  <th className="py-2.5 px-3">{t(lang, 'পণ্য', 'Product')}</th>
                  <th className="py-2.5 px-3">{t(lang, 'ধরন', 'Entry Type')}</th>
                  <th className="py-2.5 px-3 text-right">{t(lang, 'জমা (In)', 'Qty In')}</th>
                  <th className="py-2.5 px-3 text-right">{t(lang, 'খরচ (Out)', 'Qty Out')}</th>
                  <th className="py-2.5 px-3 text-right">{t(lang, 'ব্যালেন্স', 'Balance Qty')}</th>
                  <th className="py-2.5 px-3 text-right">{t(lang, 'WAC দর', 'Avg Cost')}</th>
                  <th className="py-2.5 px-3 text-right">{t(lang, 'মোট মূল্য', 'Balance Val')}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 font-mono-tabular">
                {bootstrap.ledgerEntries.map((row, idx) => (
                  <tr key={String(row.id ?? idx)} className="hover:bg-slate-50">
                    <td className="py-2.5 px-3 text-slate-600">
                      {String(row.business_date)}
                    </td>
                    <td className="py-2.5 px-3 font-sans font-semibold text-slate-900">
                      {lang === 'bn' ? String(row.product_name_bn) : String(row.product_name_en)}
                    </td>
                    <td className="py-2.5 px-3 uppercase font-semibold text-slate-700">
                      {String(row.entry_type)}
                    </td>
                    <td className="py-2.5 px-3 text-right text-emerald-700 font-semibold">
                      {Number(row.qty_in) > 0 ? `+${row.qty_in}` : '—'}
                    </td>
                    <td className="py-2.5 px-3 text-right text-red-700 font-semibold">
                      {Number(row.qty_out) > 0 ? `−${row.qty_out}` : '—'}
                    </td>
                    <td className="py-2.5 px-3 text-right font-bold text-slate-900">
                      {String(row.balance_qty)}
                    </td>
                    <td className="py-2.5 px-3 text-right text-slate-700">৳{String(row.avg_cost_after)}</td>
                    <td className="py-2.5 px-3 text-right text-slate-900">৳{String(row.balance_value)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
};
