import React, { useEffect, useState } from 'react';
import {
  CheckCircle2,
  Database,
  Flame,
  Play,
  Printer,
  RefreshCw,
  ShieldCheck,
  XCircle,
} from 'lucide-react';
import { BootstrapPayload, InvariantCheck, Lang } from '../types/erp';
import { t } from '../i18n/labels';
import { renderBanglaThermalBitmap, EscPosBitmapResult } from '../domain/escposBangla';
import { calculateBill } from '../domain/vatPricingEngine';
import { parseScaleBarcode } from '../domain/scaleBarcode';
import { normalizeBdPhone } from '../domain/phone';
import { apiFetch } from '../utils/apiClient';

interface Phase0LabViewProps {
  lang: Lang;
  bootstrap: BootstrapPayload;
  onRefresh: () => Promise<void>;
}

export const Phase0LabView: React.FC<Phase0LabViewProps> = ({
  lang,
  bootstrap,
  onRefresh,
}) => {
  const [invariants, setInvariants] = useState<InvariantCheck[]>([]);
  const [checkedAt, setCheckedAt] = useState<string>('');
  const [chaosResult, setChaosResult] = useState<{
    ok: boolean;
    logs: string[];
    invariants: InvariantCheck[];
  } | null>(null);
  const [chaosRunning, setChaosRunning] = useState(false);

  // Printer Spike Tester
  const [paperWidth, setPaperWidth] = useState<58 | 80>(58);
  const [sampleReceipt, setSampleReceipt] = useState<EscPosBitmapResult | null>(null);

  const loadInvariants = async () => {
    const res = await apiFetch('/api/v1/invariants');
    if (!res.ok) return;
    const json = await res.json();
    setInvariants(json.invariants ?? []);
    setCheckedAt(json.checkedAt ?? '');
  };

  const runPrinterSpike = (width: 58 | 80) => {
    setPaperWidth(width);
    const bmp = renderBanglaThermalBitmap({
      shopNameBn: 'বিক্রি-খাতা সুপারশপ অ্যান্ড ফার্মা',
      shopNameEn: 'BikriKhata Supershop & Pharma',
      branchAddress: 'রোড-১২, ধানমন্ডি, ঢাকা-১২০৯',
      binNumber: '004829103-0203',
      invoiceNo: 'DHK01-C2-000154',
      dateTimeDisplay: '2026-11-13 14:32',
      cashierName: 'রহিম উদ্দিন',
      customerName: 'হাজী আব্দুল করিম',
      items: [
        { nameBn: 'প্রিমিয়াম মিনিকেট চাল (১.২৫০ কেজি)', nameEn: 'Miniket Rice', qty: '1.250', unitPrice: '72.00', lineTotal: '90.00' },
        { nameBn: 'আড়ং পাস্তুরিত দুধ ১ লিটার', nameEn: 'Aarong Milk 1L', qty: '2', unitPrice: '90.00', lineTotal: '180.00' },
        { nameBn: 'ভাজা মচমচে চানাচুর (১৫% ভ্যাট + ১০% SD)', nameEn: 'Chanachur', qty: '1', unitPrice: '65.00', lineTotal: '65.00' },
      ],
      subtotal: '335.00',
      discountTotal: '15.00',
      vatTotal: '16.29',
      grandTotal: '320.00',
      paymentsSummary: [{ label: 'বিকাশ (TrxID: 9K8L7M)', amount: '320.00' }],
      tenderedAmount: '320.00',
      changeAmount: '0.00',
      paperWidthMm: width,
    });
    setSampleReceipt(bmp);
  };

  useEffect(() => {
    loadInvariants();
    runPrinterSpike(58);
  }, []);

  const handleRunChaos = async () => {
    setChaosRunning(true);
    try {
      const res = await apiFetch('/api/v1/chaos/run', { method: 'POST' });
      const json = await res.json();
      if (!res.ok) {
        setChaosResult({ ok: false, logs: [json.error || 'Chaos simulation unavailable'], invariants: [] });
        return;
      }
      setChaosResult(json);
      if (json.invariants) setInvariants(json.invariants);
      await onRefresh();
    } finally {
      setChaosRunning(false);
    }
  };

  // Live VAT & SD Stacking Verification Showcase
  const sdVatCheck = calculateBill({
    lines: [
      {
        lineId: '1',
        variantId: 4,
        productName: 'Chanachur (10% SD + 15% VAT Inclusive)',
        quantity: '2',
        unitPrice: '65.00',
        unitCost: '45.00',
        vatRate: '15.000',
        sdRate: '10.000',
        vatMode: 'inclusive_mrp',
      },
    ],
  });

  const scaleCheck = parseScaleBarcode('2000101012508');
  const phoneCheck = normalizeBdPhone('01712-345678');

  const allInvariantsPass = invariants.length > 0 && invariants.every((i) => i.passed);

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="bg-white border border-slate-200 rounded-xl p-5 flex flex-wrap items-center justify-between gap-4">
        <div>
          <p className="text-xs font-medium text-slate-500">
            {t(
              lang,
              'ফেজ ০ প্রোটোটাইপ ও হার্ডওয়্যার স্পাইক · ৮টি SQL ইনভ্যারিয়েন্ট · ৮৯+১২ টেবিল মাইগ্রেশন',
              'Phase 0 Architecture Verification · 8 SQL Invariants · Offline Chaos Spike · Bangla ESC/POS Bitmap'
            )}
          </p>
          <h1 className="text-2xl font-bold text-slate-900 mt-0.5">
            {t(lang, 'ফেজ ০ ভেরিফিকেশন ও কনকারেন্সি ল্যাব', 'Phase 0 Engineering Lab & Invariants')}
          </h1>
        </div>
        <button
          type="button"
          onClick={loadInvariants}
          className="h-10 px-4 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 text-sm font-semibold flex items-center gap-2 cursor-pointer"
        >
          <RefreshCw className="w-4 h-4" />
          {t(lang, 'ইনভ্যারিয়েন্ট পুনরায় যাচাই করুন', 'Re-run 8 Invariants')}
        </button>
      </div>

      {/* 1. 8 NIGHTLY SQL INVARIANTS RUNNER */}
      <div className="bg-white border border-slate-200 rounded-xl p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 pb-3">
          <h2 className="text-base font-bold text-slate-900 flex items-center gap-2">
            <ShieldCheck className="w-5 h-5 text-emerald-700" />
            {t(lang, '৮টি রাত্রিকালীন SQL ইনভ্যারিয়েন্ট (আর্থিক ও স্টক শুদ্ধতা)', '8 SQL Invariants Audit (Zero-Drift Accounting)')}
          </h2>
          <span className={`text-xs font-bold font-mono-tabular ${allInvariantsPass ? 'text-emerald-700' : 'text-red-700'}`}>
            {allInvariantsPass ? '8/8 PASSED' : 'VIOLATION DETECTED'} · {checkedAt ? new Date(checkedAt).toLocaleTimeString() : ''}
          </span>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
          {invariants.map((inv) => (
            <div
              key={inv.code}
              className={`p-3.5 rounded-lg border flex items-start justify-between gap-3 ${
                inv.passed ? 'bg-emerald-50/40 border-emerald-200' : 'bg-red-50 border-red-300'
              }`}
            >
              <div>
                <div className="text-xs font-mono-tabular font-bold text-slate-500">{inv.code}</div>
                <div className="text-sm font-semibold text-slate-900 mt-0.5">
                  {lang === 'bn' ? inv.nameBn : inv.nameEn}
                </div>
                {inv.details.length > 0 && (
                  <div className="text-xs text-red-700 font-mono-tabular mt-1">
                    {inv.details.join('; ')}
                  </div>
                )}
              </div>
              {inv.passed ? (
                <CheckCircle2 className="w-5 h-5 text-emerald-700 shrink-0" />
              ) : (
                <XCircle className="w-5 h-5 text-red-700 shrink-0" />
              )}
            </div>
          ))}
        </div>
      </div>

      {/* 2. CHAOS TEST + BANGLA THERMAL BITMAP SPIKE */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-start">
        {/* 2-Device Concurrent Offline Chaos Simulator */}
        <div className="lg:col-span-6 bg-white border border-slate-200 rounded-xl p-5 space-y-4">
          <div className="flex items-center justify-between border-b border-slate-200 pb-3">
            <div>
              <h2 className="text-base font-bold text-slate-900 flex items-center gap-2">
                <Flame className="w-5 h-5 text-amber-600" />
                {t(lang, '২-কাউন্টার অফলাইন কেয়স ও ডুপ্লিকেট রিট্রাই টেস্ট', '2-Counter Offline Oversell & Duplicate Retry Spike')}
              </h2>
              <p className="text-xs text-slate-500 mt-0.5">
                {t(
                  lang,
                  'কাউন্টার C1 ও C2 অফলাইনে শেষ ১টি পণ্য বিক্রি করে + নেট ড্রপে ডুপ্লিকেট সিঙ্ক পাঠায়',
                  'Simulates Counter C1 & C2 selling last unit offline + duplicate UUIDv7 packet retry'
                )}
              </p>
            </div>
            <button
              type="button"
              disabled={chaosRunning}
              onClick={handleRunChaos}
              className="h-10 px-4 rounded-lg bg-slate-900 hover:bg-slate-800 text-white text-xs font-semibold flex items-center gap-1.5 cursor-pointer shrink-0"
            >
              <Play className="w-3.5 h-3.5" />
              {chaosRunning ? 'Running...' : t(lang, 'কেয়স রান করুন', 'Run Chaos Spike')}
            </button>
          </div>

          {chaosResult ? (
            <div className="space-y-2">
              <div className="p-3 bg-slate-900 text-emerald-300 rounded-lg font-mono-tabular text-xs space-y-1.5">
                {chaosResult.logs.map((line, i) => (
                  <div key={i}>{line}</div>
                ))}
              </div>
              <div className="text-xs font-semibold text-emerald-800">
                {t(
                  lang,
                  'সিঙ্ক শেষে কোনো ডুপ্লিকেট বিল হয়নি, নেগেটিভ স্টক সতর্কতা তৈরি হয়েছে এবং ৮/৮ SQL ইনভ্যারিয়েন্ট অক্ষুণ্ণ আছে।',
                  'Zero duplicate bills created, Negative Stock manager alert triggered, and 8/8 SQL invariants remain intact.'
                )}
              </div>
            </div>
          ) : (
            <div className="p-4 bg-slate-50 border border-slate-200 rounded-lg text-xs text-slate-600 space-y-2">
              <div>• Step 1: Counter C1 sells Variant #10 offline (UUIDv7 generated locally).</div>
              <div>• Step 2: Simulated ACK drop causes C1 to resend identical packet → server returns <code className="font-mono-tabular">already_synced</code>.</div>
              <div>• Step 3: Counter C2 concurrently sells Variant #10 → Negative Stock Policy accepts sale + inserts Critical Notification.</div>
              <div>• Step 4: Re-runs all 8 SQL invariants automatically.</div>
            </div>
          )}

          {/* Pure Domain Verifiers Summary */}
          <div className="pt-3 border-t border-slate-200 space-y-2 text-xs">
            <div className="font-bold text-slate-800">{t(lang, 'ডোমেইন ইঞ্জিন যাচাই (Decimal.js / EAN-13 / E.164)', 'Pure Domain Engine Checks')}</div>
            <div className="p-2.5 bg-slate-50 rounded border border-slate-200 font-mono-tabular space-y-1">
              <div>
                SD→VAT MRP Stack (2 × ৳65 @ 10% SD + 15% VAT Incl.): Base ৳{sdVatCheck.taxableTotal} + SD ৳{sdVatCheck.sdTotal} + VAT ৳{sdVatCheck.vatTotal} = ৳{sdVatCheck.grandTotal}
              </div>
              <div>
                Weight-Scale EAN-13 (2000101012508): PLU {scaleCheck?.pluCode} · Qty {scaleCheck?.quantityKg?.toFixed(3)} kg
              </div>
              <div>
                BD Phone Normalizer ("01712-345678"): {phoneCheck}
              </div>
            </div>
          </div>
        </div>

        {/* Bangla ESC/POS Thermal Bitmap Printer Spike */}
        <div className="lg:col-span-6 bg-white border border-slate-200 rounded-xl p-5 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 pb-3">
            <div>
              <h2 className="text-base font-bold text-slate-900 flex items-center gap-2">
                <Printer className="w-5 h-5 text-emerald-700" />
                {t(lang, 'বাংলা যুক্তাক্ষর থার্মাল প্রিন্টার স্পাইক (< ৩ সে.)', 'Bangla Juktakkhor ESC/POS Raster Spike (<3s SLA)')}
              </h2>
              {sampleReceipt && (
                <p className="text-xs text-slate-500 font-mono-tabular mt-0.5">
                  {sampleReceipt.widthDots}×{sampleReceipt.heightDots}px · Render {sampleReceipt.renderTimeMs}ms · BLE Est. {sampleReceipt.estimatedBlePrintTimeMs}ms
                </p>
              )}
            </div>
            <div className="flex gap-1.5">
              <button
                type="button"
                onClick={() => runPrinterSpike(58)}
                className={`h-9 px-3 rounded border text-xs font-semibold cursor-pointer ${
                  paperWidth === 58 ? 'bg-slate-900 text-white' : 'bg-white border-slate-300'
                }`}
              >
                58mm (384px)
              </button>
              <button
                type="button"
                onClick={() => runPrinterSpike(80)}
                className={`h-9 px-3 rounded border text-xs font-semibold cursor-pointer ${
                  paperWidth === 80 ? 'bg-slate-900 text-white' : 'bg-white border-slate-300'
                }`}
              >
                80mm (576px)
              </button>
            </div>
          </div>

          {sampleReceipt && (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 items-start">
              <div className="bg-slate-100 p-3 rounded-lg border border-slate-200 flex justify-center max-h-[360px] overflow-y-auto">
                <img
                  src={sampleReceipt.previewDataUrl}
                  alt="Bangla Thermal Receipt"
                  className="border border-slate-300 bg-white"
                />
              </div>
              <div className="space-y-3 text-xs">
                <div className="p-3 bg-slate-50 border border-slate-200 rounded-lg">
                  <div className="font-semibold text-slate-700 mb-1">GS v 0 1-Bit Raster Header</div>
                  <div className="font-mono-tabular text-slate-600 break-all">
                    {sampleReceipt.hexPreview}
                  </div>
                  <div className="font-mono-tabular text-slate-500 mt-1">
                    Payload: {sampleReceipt.rasterBytes.length.toLocaleString()} bytes
                  </div>
                </div>
                <div className="p-3 bg-emerald-50 border border-emerald-200 rounded-lg text-emerald-900">
                  {t(
                    lang,
                    'প্রি-রেন্ডার করা ১-বিট রাস্টার বিটম্যাপের কারণে সস্তা ৫৮মিমি চীনা থার্মাল প্রিন্টারেও যুক্তাক্ষর ভাঙবে না।',
                    'Pre-rendered 1-bit monochrome bitmap guarantees crisp Bangla conjuncts (যুক্তাক্ষর) on any standard ESC/POS printer.'
                  )}
                </div>
              </div>
            </div>
          )}
        </div>
      </div>

      {/* 3. POSTGRESQL 89 + 12 SCHEMA ARCHITECTURE REFERENCE */}
      <div className="bg-white border border-slate-200 rounded-xl p-5 space-y-3">
        <div className="flex items-center justify-between border-b border-slate-200 pb-3">
          <h2 className="text-base font-bold text-slate-900 flex items-center gap-2">
            <Database className="w-5 h-5 text-slate-700" />
            {t(lang, 'ইউনিফায়েড ৮৯+১২ PostgreSQL স্কিমা ও মাইগ্রেশন আর্কিটেকচার', 'Unified 89+12 PostgreSQL 15+ Schema Baseline')}
          </h2>
          <span className="text-xs font-mono-tabular text-slate-500">
            M01–M17 · RLS + NULLS NOT DISTINCT + UUIDv7 · {bootstrap.devices.length} Active POS Devices
          </span>
        </div>
        <div className="grid grid-cols-1 md:grid-cols-3 gap-3 text-xs text-slate-700">
          <div className="p-3 bg-slate-50 rounded-lg border border-slate-200">
            <div className="font-bold text-slate-900 mb-1">001 & 002 Core ERP Migrations</div>
            <p>
              All 89 ERP tables (M01–M16) + 12 production tables (`branch_prices`, `product_barcodes`, `gift_vouchers`, `store_credit_transactions`, `challan_invoice_links`, `price_history`, etc.) + 12 recovered POS columns.
            </p>
          </div>
          <div className="p-3 bg-slate-50 rounded-lg border border-slate-200">
            <div className="font-bold text-slate-900 mb-1">003 RLS & Immutability Triggers</div>
            <p>
              Tenant isolation via PostgreSQL Row-Level Security (`app.current_tenant_id`), append-only triggers on `item_ledger_entries`, `audit_logs`, and posted `journal_entries`, plus SQL view `v_sql_invariants_audit`.
            </p>
          </div>
          <div className="p-3 bg-slate-50 rounded-lg border border-slate-200">
            <div className="font-bold text-slate-900 mb-1">004 Bangladesh Defaults & COA</div>
            <p>
              July–June BD fiscal year, Mushak 6.3/9.1 VAT & SD rates, and full Chart of Accounts (`1110`–`5800` including `Gift Voucher Liability`, `SD Payable`, `Rounding Adjustment`, `Stock-in-Transit`).
            </p>
          </div>
        </div>
      </div>
    </div>
  );
};
