import React, { useEffect, useState } from 'react';
import { AlertTriangle, ArrowDownLeft, Banknote, RefreshCw, ShieldAlert, TrendingUp, UserX, Users, X } from 'lucide-react';
import { BootstrapPayload, CockpitData, CustomerRecord, Lang } from '../types/erp';
import { t } from '../i18n/labels';
import { apiFetch } from '../utils/apiClient';

interface OwnerCockpitViewProps {
  lang: Lang;
  bootstrap: BootstrapPayload;
  onRefresh: () => Promise<void>;
  onJumpToPos: () => void;
}

export const OwnerCockpitView: React.FC<OwnerCockpitViewProps> = ({
  lang,
  bootstrap,
  onRefresh,
  onJumpToPos,
}) => {
  const [cockpit, setCockpit] = useState<CockpitData | null>(null);
  const [loading, setLoading] = useState(true);

  const [collectModal, setCollectModal] = useState(false);
  const [collectCustId, setCollectCustId] = useState('');
  const [collectAmount, setCollectAmount] = useState('');
  const [collectMethod, setCollectMethod] = useState<'cash' | 'mfs'>('cash');
  const [collectRef, setCollectRef] = useState('');
  const [msg, setMsg] = useState<string | null>(null);
  const [anonymizeTarget, setAnonymizeTarget] = useState<CustomerRecord | null>(null);

  const loadCockpit = async () => {
    setLoading(true);
    try {
      const res = await apiFetch('/api/v1/cockpit');
      if (!res.ok) {
        setCockpit(null);
        return;
      }
      const data = await res.json();
      setCockpit(data);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadCockpit();
  }, [bootstrap.recentSales.length]);

  const customersWithDue = bootstrap.customers.filter((c) => Number(c.due_balance) > 0);

  const handleCollectDue = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!collectCustId) return;
    const res = await apiFetch('/api/v1/customers/collect', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        customerId: collectCustId,
        shiftId: bootstrap.activeShift?.id,
        methodType: collectMethod,
        amount: collectAmount,
        referenceNo: collectRef,
      }),
    });
    const json = await res.json();
    if (res.ok) {
      setMsg(t(lang, `বাকি আদায় রিসিদ ${json.receiptNo}: ৳${json.paid} গৃহীত`, `Collection Receipt ${json.receiptNo}: ৳${json.paid} recorded`));
      setCollectModal(false);
      setCollectAmount('');
      await onRefresh();
      await loadCockpit();
    } else {
      setMsg(json.error || 'Collection failed');
    }
  };

  const handleAnonymizeCustomer = async () => {
    if (!anonymizeTarget) return;
    const res = await apiFetch(`/api/v1/customers/${encodeURIComponent(anonymizeTarget.id)}`, {
      method: 'DELETE',
    });
    const json = await res.json();
    if (res.ok) {
      setMsg(
        t(
          lang,
          `গ্রাহক (${anonymizeTarget.customer_code}) এর ব্যক্তিগত তথ্য নিরাপদভাবে অজ্ঞাতনামা করা হয়েছে`,
          `Customer (${anonymizeTarget.customer_code}) PII anonymized while preserving ledger balances`
        )
      );
      setAnonymizeTarget(null);
      await onRefresh();
    } else {
      setMsg(json.error || 'Anonymization failed');
    }
  };

  if (loading && !cockpit) {
    return (
      <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-4">
        {[1, 2, 3, 4].map((i) => (
          <div key={i} className="h-36 bg-white border border-slate-200 rounded-xl animate-pulse" />
        ))}
      </div>
    );
  }

  if (!cockpit) return null;

  const totalAlertCount =
    cockpit.alerts.lowStock.length +
    cockpit.alerts.expiringSoon.length +
    cockpit.alerts.offlineDevices.length +
    cockpit.alerts.negativeStockSales.length;

  return (
    <div className="space-y-6">
      {/* Header Row */}
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <p className="text-xs font-medium text-slate-500">
            {t(lang, `${bootstrap.branch.name_bn} · ব্যবসার দিন: ${cockpit.businessDate}`, `${bootstrap.branch.name_en} · Business Date: ${cockpit.businessDate}`)}
          </p>
          <h1 className="text-2xl font-bold text-slate-900 mt-0.5">
            {t(lang, 'মালিকের ৫-সংখ্যার দৈনিক ককপিট', "Owner's 5-Number Daily Cockpit")}
          </h1>
        </div>
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            onClick={() => {
              setCollectCustId(customersWithDue[0]?.id ?? '');
              setCollectModal(true);
            }}
            className="h-11 px-4 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 text-sm font-semibold flex items-center gap-2 cursor-pointer"
          >
            <ArrowDownLeft className="w-4 h-4 text-emerald-700" />
            {t(lang, 'বাকি আদায় করুন', 'Collect Due (Baki)')}
          </button>
          <button
            type="button"
            onClick={onJumpToPos}
            className="h-11 px-4 rounded-lg bg-emerald-700 hover:bg-emerald-800 text-white text-sm font-semibold cursor-pointer"
          >
            {t(lang, 'বিক্রি কাউন্টার খুলুন', 'Open POS Counter')}
          </button>
          <button
            type="button"
            onClick={loadCockpit}
            className="h-11 px-3 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 cursor-pointer"
            aria-label="Refresh"
          >
            <RefreshCw className="w-4 h-4 text-slate-600" />
          </button>
        </div>
      </div>

      {msg && (
        <div className="p-3.5 rounded-lg bg-emerald-50 border border-emerald-200 text-emerald-900 text-sm font-medium flex justify-between">
          <span>{msg}</span>
          <button onClick={() => setMsg(null)}><X className="w-4 h-4" /></button>
        </div>
      )}

      {/* The 4 Giant Numeric Cards */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        <div className="bg-white border border-slate-200 rounded-xl p-5 flex flex-col justify-between">
          <div className="flex items-center justify-between text-xs font-semibold text-slate-500">
            <span>{t(lang, '১. আজকের মোট বিক্রি', "1. Today's Sales")}</span>
            <TrendingUp className="w-4 h-4 text-emerald-700" />
          </div>
          <div className="text-3xl font-bold font-mono-tabular text-slate-900 mt-3">
            ৳{Number(cockpit.todaySales).toLocaleString()}
          </div>
          <div className="text-xs text-slate-500 mt-2">
            {t(lang, `মোট ${cockpit.billCount}টি সম্পন্ন বিল`, `${cockpit.billCount} completed bills today`)}
          </div>
        </div>

        <div className="bg-white border border-slate-200 rounded-xl p-5 flex flex-col justify-between">
          <div className="flex items-center justify-between text-xs font-semibold text-slate-500">
            <span>{t(lang, '২. নগদ ও ব্যাংক/MFS ব্যালেন্স', '2. Cash & Bank/MFS')}</span>
            <Banknote className="w-4 h-4 text-slate-700" />
          </div>
          <div className="text-2xl font-bold font-mono-tabular text-slate-900 mt-3">
            ৳{Number(cockpit.cashBalance).toLocaleString()}
          </div>
          <div className="text-xs text-slate-600 mt-2 font-mono-tabular">
            {t(lang, 'বিকাশ/কার্ড:', 'MFS/Card:')} ৳{Number(cockpit.mfsBankBalance).toLocaleString()}
          </div>
        </div>

        <div className="bg-white border border-slate-200 rounded-xl p-5 flex flex-col justify-between">
          <div className="flex items-center justify-between text-xs font-semibold text-slate-500">
            <span>{t(lang, '৩. আনুমানিক লাভ (WAC)', '3. Estimated Profit')}</span>
            <span className="font-mono-tabular text-emerald-700 font-bold">{cockpit.profitMarginPct}%</span>
          </div>
          <div className="text-3xl font-bold font-mono-tabular text-emerald-800 mt-3">
            ৳{Number(cockpit.estimatedProfit).toLocaleString()}
          </div>
          <div className="text-xs text-slate-500 mt-2">
            {t(lang, 'ভ্যাট বাদ দিয়ে ওয়েটেড গড় খরচ অনুযায়ী', 'Excl. VAT, based on WAC COGS')}
          </div>
        </div>

        <div className="bg-white border border-slate-200 rounded-xl p-5 flex flex-col justify-between">
          <div className="flex items-center justify-between text-xs font-semibold text-slate-500">
            <span>{t(lang, '৪. গ্রাহকের বাকি ও আদায়', '4. Customer Due & Collection')}</span>
            <Users className="w-4 h-4 text-red-700" />
          </div>
          <div className="text-3xl font-bold font-mono-tabular text-red-700 mt-3">
            ৳{Number(cockpit.totalCustomerDue).toLocaleString()}
          </div>
          <div className="text-xs text-emerald-700 font-semibold mt-2 font-mono-tabular">
            {t(lang, `আদায় হয়েছে: ৳${Number(cockpit.todayCollections).toLocaleString()}`, `Collected: ৳${Number(cockpit.todayCollections).toLocaleString()}`)}
          </div>
        </div>
      </div>

      {/* Card 5: Urgent Alerts + Customer Baki Ledger */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
        <div className="lg:col-span-7 bg-white border border-slate-200 rounded-xl p-5 space-y-3">
          <div className="flex items-center justify-between border-b border-slate-200 pb-3">
            <h2 className="text-base font-bold text-slate-900 flex items-center gap-2">
              <AlertTriangle className="w-5 h-5 text-amber-600" />
              {t(lang, `৫. জরুরি সতর্কবার্তা (${totalAlertCount}টি)`, `5. Urgent Alerts (${totalAlertCount})`)}
            </h2>
          </div>

          <div className="space-y-2.5 text-sm">
            {cockpit.alerts.lowStock.map((item, idx) => (
              <div key={`ls-${idx}`} className="p-3 rounded-lg bg-amber-50 border border-amber-200 flex items-center justify-between">
                <span className="font-medium text-amber-950">
                  {t(lang, `কম স্টক: ${item.name_bn}`, `Low Stock: ${item.name_en}`)}
                </span>
                <span className="font-mono-tabular font-bold text-amber-900">
                  {item.qty} / min {item.min_stock}
                </span>
              </div>
            ))}

            {cockpit.alerts.expiringSoon.map((b, idx) => (
              <div key={`exp-${idx}`} className="p-3 rounded-lg bg-red-50 border border-red-200 flex items-center justify-between">
                <span className="font-medium text-red-950">
                  {t(lang, `মেয়াদ আসন্ন (${b.batch_no}): ${b.name_bn}`, `Expiring Batch (${b.batch_no}): ${b.name_en}`)}
                </span>
                <span className="font-mono-tabular font-bold text-red-800">{b.expiry_date}</span>
              </div>
            ))}

            {cockpit.alerts.offlineDevices.map((d, idx) => (
              <div key={`off-${idx}`} className="p-3 rounded-lg bg-red-50 border border-red-200 flex items-center justify-between">
                <span className="font-medium text-red-950">
                  {t(lang, `অফলাইন কাউন্টার: ${d.device_name}`, `Stale Sync Counter: ${d.device_name}`)}
                </span>
                <span className="font-mono-tabular text-xs text-red-800">
                  Last sync: {new Date(d.last_synced_at).toLocaleTimeString()}
                </span>
              </div>
            ))}

            {cockpit.alerts.negativeStockSales.map((ns, idx) => (
              <div key={`neg-${idx}`} className="p-3 rounded-lg bg-amber-50 border border-amber-200 flex items-center justify-between">
                <span className="font-medium text-amber-950">
                  {t(lang, `অফলাইন নেগেটিভ স্টক বিক্রয়: ${ns.invoice_no}`, `Negative Stock Alert: ${ns.invoice_no}`)}
                </span>
                <span className="text-xs font-semibold text-amber-800">{t(lang, 'সমন্বয় প্রয়োজন', 'Review Stock')}</span>
              </div>
            ))}
          </div>
        </div>

        {/* Customer Due Summary Table */}
        <div className="lg:col-span-5 bg-white border border-slate-200 rounded-xl p-5 space-y-3">
          <div className="flex items-center justify-between border-b border-slate-200 pb-3">
            <h2 className="text-base font-bold text-slate-900">
              {t(lang, 'বাকিদার গ্রাহক তালিকা (খাতা)', 'Customer Due Ledger (Baki)')}
            </h2>
          </div>
          <div className="divide-y divide-slate-100">
            {bootstrap.customers.map((c) => (
              <div key={c.id} className="py-3 flex items-center justify-between">
                <div>
                  <div className="font-semibold text-sm text-slate-900">{c.name}</div>
                  <div className="text-xs font-mono-tabular text-slate-500">{c.mobile ?? '—'} · {c.loyalty_points} pts</div>
                </div>
                <div className="text-right space-y-1">
                  <div className={`font-mono-tabular font-bold text-base ${Number(c.due_balance) > 0 ? 'text-red-700' : 'text-emerald-700'}`}>
                    ৳{c.due_balance}
                  </div>
                  <div className="flex items-center justify-end gap-3">
                    {Number(c.due_balance) > 0 && (
                      <button
                        type="button"
                        onClick={() => {
                          setCollectCustId(c.id);
                          setCollectAmount(c.due_balance);
                          setCollectModal(true);
                        }}
                        className="text-xs font-semibold text-slate-700 underline cursor-pointer"
                      >
                        {t(lang, 'আদায় করুন', 'Collect')}
                      </button>
                    )}
                    {c.name !== 'Anonymized Customer' && (
                      <button
                        type="button"
                        onClick={() => setAnonymizeTarget(c)}
                        title={t(lang, 'ব্যক্তিগত তথ্য মুছুন (PII Anonymize)', 'Anonymize Customer PII')}
                        className="text-xs font-semibold text-slate-500 hover:text-red-700 flex items-center gap-1 cursor-pointer"
                      >
                        <UserX className="w-3.5 h-3.5" />
                        {t(lang, 'তথ্য মুছুন', 'Redact PII')}
                      </button>
                    )}
                  </div>
                </div>
              </div>
            ))}
          </div>
        </div>
      </div>

      {/* Due Collection Modal */}
      {collectModal && (
        <div className="fixed inset-0 bg-slate-900/50 z-50 flex items-center justify-center p-4">
          <div className="bg-white border border-slate-200 rounded-xl max-w-md w-full p-6 space-y-4">
            <div className="flex items-center justify-between border-b border-slate-200 pb-3">
              <h3 className="text-lg font-bold">{t(lang, 'বাকি আদায় এন্ট্রি', 'Collect Customer Due')}</h3>
              <button onClick={() => setCollectModal(false)}><X className="w-5 h-5" /></button>
            </div>
            <form onSubmit={handleCollectDue} className="space-y-3">
              <select
                value={collectCustId}
                onChange={(e) => setCollectCustId(e.target.value)}
                className="w-full h-11 px-3 border border-slate-300 rounded-lg text-sm"
                required
              >
                <option value="">{t(lang, 'গ্রাহক বেছে নিন', 'Select Customer')}</option>
                {customersWithDue.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name} (বাকি: ৳{c.due_balance})
                  </option>
                ))}
              </select>
              <input
                type="number"
                step="0.01"
                required
                value={collectAmount}
                onChange={(e) => setCollectAmount(e.target.value)}
                placeholder={t(lang, 'আদায়কৃত টাকা (৳)', 'Collection Amount (BDT)')}
                className="w-full h-11 px-3 border border-slate-300 rounded-lg font-mono-tabular"
              />
              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  onClick={() => setCollectMethod('cash')}
                  className={`h-10 rounded-lg border text-sm font-semibold ${collectMethod === 'cash' ? 'bg-slate-900 text-white' : 'bg-white border-slate-300'}`}
                >
                  {t(lang, 'নগদ (Cash)', 'Cash')}
                </button>
                <button
                  type="button"
                  onClick={() => setCollectMethod('mfs')}
                  className={`h-10 rounded-lg border text-sm font-semibold ${collectMethod === 'mfs' ? 'bg-slate-900 text-white' : 'bg-white border-slate-300'}`}
                >
                  bKash / Nagad
                </button>
              </div>
              {collectMethod === 'mfs' && (
                <input
                  type="text"
                  value={collectRef}
                  onChange={(e) => setCollectRef(e.target.value)}
                  placeholder="TrxID"
                  className="w-full h-10 px-3 border border-slate-300 rounded-lg font-mono-tabular text-sm"
                />
              )}
              <button type="submit" className="w-full h-11 bg-emerald-700 hover:bg-emerald-800 text-white font-semibold rounded-lg cursor-pointer">
                {t(lang, 'আদায় নিশ্চিত করুন', 'Record Collection')}
              </button>
            </form>
          </div>
        </div>
      )}

      {/* Customer PII Anonymization Confirmation Modal */}
      {anonymizeTarget && (
        <div className="fixed inset-0 bg-slate-900/50 z-50 flex items-center justify-center p-4">
          <div className="bg-white border border-slate-200 rounded-xl max-w-md w-full p-6 space-y-4">
            <div className="flex items-start justify-between">
              <div className="flex items-center gap-2 text-red-700">
                <ShieldAlert className="w-5 h-5 shrink-0" />
                <h3 className="text-lg font-bold">
                  {t(lang, 'গ্রাহকের ব্যক্তিগত তথ্য মুছবেন?', 'Anonymize Customer PII?')}
                </h3>
              </div>
              <button onClick={() => setAnonymizeTarget(null)}>
                <X className="w-5 h-5" />
              </button>
            </div>
            <p className="text-sm text-slate-600">
              {t(
                lang,
                `গ্রাহক "${anonymizeTarget.name}" (${anonymizeTarget.customer_code})-এর নাম, মোবাইল নম্বর ও ঠিকানা স্থায়ীভাবে মুছে ফেলা হবে, তবে আর্থিক বাকি/আদায়ের হিসাব অক্ষুণ্ণ থাকবে।`,
                `This permanently redacts name, mobile number, and address for "${anonymizeTarget.name}" (${anonymizeTarget.customer_code}) while keeping ledger balances and audit invariants intact.`
              )}
            </p>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setAnonymizeTarget(null)}
                className="h-10 px-4 rounded-lg border border-slate-300 text-sm font-semibold"
              >
                {t(lang, 'বাতিল', 'Cancel')}
              </button>
              <button
                type="button"
                onClick={handleAnonymizeCustomer}
                className="h-10 px-4 rounded-lg bg-red-700 hover:bg-red-800 text-white text-sm font-semibold cursor-pointer"
              >
                {t(lang, 'স্থায়ীভাবে অজ্ঞাতনামা করুন', 'Confirm Redact PII')}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
