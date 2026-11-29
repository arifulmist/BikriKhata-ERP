import React, { useCallback, useEffect, useState } from 'react';
import {
  CloudOff,
  KeyRound,
  Languages,
  Lock,
  LogOut,
  RefreshCw,
  ShieldCheck,
  UploadCloud,
  Wifi,
} from 'lucide-react';
import { ActiveTab, AuthUser, BootstrapPayload, Lang } from './types/erp';
import { NAV_LABELS, t } from './i18n/labels';
import { OutboxSalePacket } from './domain/syncProtocol';
import { PosCounterView } from './components/PosCounterView';
import { OwnerCockpitView } from './components/OwnerCockpitView';
import { InventoryGrnView } from './components/InventoryGrnView';
import { ReturnsAndZReportView } from './components/ReturnsAndZReportView';
import { Phase0LabView } from './components/Phase0LabView';
import { playErrorBeep, playScanBeep } from './utils/audioFeedback';
import { apiFetch, setInMemorySessionToken } from './utils/apiClient';

const OUTBOX_KEY = 'bk_offline_outbox_v1';

export default function App() {
  const [lang, setLang] = useState<Lang>('bn');
  const [activeTab, setActiveTab] = useState<ActiveTab>('pos');
  const [deviceId, setDeviceId] = useState<number>(2);
  const [isOffline, setIsOffline] = useState<boolean>(false);

  const [authChecked, setAuthChecked] = useState<boolean>(false);
  const [authUser, setAuthUser] = useState<AuthUser | null>(null);
  const [loginPin, setLoginPin] = useState<string>('');
  const [loginError, setLoginError] = useState<string | null>(null);
  const [loginBusy, setLoginBusy] = useState<boolean>(false);

  const [bootstrap, setBootstrap] = useState<BootstrapPayload | null>(null);
  const [loading, setLoading] = useState<boolean>(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [syncingOutbox, setSyncingOutbox] = useState<boolean>(false);
  const [syncNotice, setSyncNotice] = useState<string | null>(null);
  const [closeShiftTick, setCloseShiftTick] = useState<number>(0);

  const [outbox, setOutbox] = useState<OutboxSalePacket[]>(() => {
    try {
      const raw = localStorage.getItem(OUTBOX_KEY);
      return raw ? JSON.parse(raw) : [];
    } catch {
      return [];
    }
  });

  useEffect(() => {
    try {
      localStorage.setItem(OUTBOX_KEY, JSON.stringify(outbox));
    } catch {
      // ignore storage quota errors
    }
  }, [outbox]);

  const checkSession = useCallback(async () => {
    try {
      const res = await apiFetch('/api/v1/auth/session');
      if (res.ok) {
        const data = (await res.json()) as { authenticated: boolean; user?: AuthUser; deviceId?: number };
        if (data.authenticated && data.user) {
          setAuthUser(data.user);
          if (data.deviceId) setDeviceId(data.deviceId);
        } else {
          setAuthUser(null);
        }
      } else {
        setAuthUser(null);
      }
    } catch {
      setAuthUser(null);
    } finally {
      setAuthChecked(true);
    }
  }, []);

  useEffect(() => {
    checkSession();
  }, [checkSession]);

  const fetchBootstrap = useCallback(
    async (targetDeviceId = deviceId) => {
      if (!authUser) return;
      try {
        setLoading(true);
        setLoadError(null);
        const res = await apiFetch(`/api/v1/bootstrap?deviceId=${targetDeviceId}`);
        if (res.status === 401) {
          setInMemorySessionToken(null);
          setAuthUser(null);
          setBootstrap(null);
          setLoginError(t(lang, 'সেশন মেয়াদোত্তীর্ণ হয়েছে, পুনরায় পিন দিন', 'Session could not be verified — please sign in again'));
          return;
        }
        if (!res.ok) throw new Error(`Server returned ${res.status}`);
        const data = (await res.json()) as BootstrapPayload;
        setBootstrap(data);
      } catch (err) {
        setLoadError((err as Error).message);
      } finally {
        setLoading(false);
      }
    },
    [authUser, deviceId, lang]
  );

  useEffect(() => {
    if (authUser) {
      fetchBootstrap(deviceId);
    }
  }, [authUser, deviceId, fetchBootstrap]);

  const handlePinSignIn = async (e: React.FormEvent) => {
    e.preventDefault();
    setLoginBusy(true);
    setLoginError(null);
    try {
      const res = await apiFetch('/api/v1/auth/pin-verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pin: loginPin.trim(), deviceId, mode: 'login' }),
      });
      const json = await res.json();
      if (!res.ok || !json.ok) {
        playErrorBeep();
        setLoginError(json.error || t(lang, 'পিন সঠিক নয়', 'Invalid PIN'));
        return;
      }
      playScanBeep();
      if (json.sessionToken) {
        setInMemorySessionToken(json.sessionToken as string);
      }
      setLoginPin('');
      setLoading(true);
      setAuthUser(json.user as AuthUser);
    } catch (err) {
      playErrorBeep();
      setLoginError((err as Error).message);
    } finally {
      setLoginBusy(false);
    }
  };

  const handleLogout = async () => {
    try {
      await apiFetch('/api/v1/auth/logout', { method: 'POST' });
    } catch {
      // ignore network error on lock
    }
    setInMemorySessionToken(null);
    setAuthUser(null);
    setBootstrap(null);
    setActiveTab('pos');
    setLoginPin('');
    setLoginError(null);
  };

  const handleQueueOfflinePacket = useCallback((pkt: OutboxSalePacket) => {
    setOutbox((prev) => [...prev, pkt]);
  }, []);

  const flushOutbox = useCallback(async () => {
    if (isOffline || outbox.length === 0 || syncingOutbox || !authUser) return;
    setSyncingOutbox(true);
    let syncedCount = 0;
    const remaining: OutboxSalePacket[] = [];

    for (const pkt of outbox) {
      try {
        const res = await apiFetch('/api/v1/sync/push', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            saleId: pkt.payload.saleId,
            invoiceNo: pkt.payload.invoiceNo,
            deviceId: pkt.deviceId,
            warehouseId: pkt.warehouseId,
            shiftId: pkt.payload.shiftId,
            customerId: pkt.payload.customerId,
            status: 'completed',
            soldAt: pkt.payload.soldAt,
            businessDate: pkt.payload.businessDate,
            billDiscount: pkt.payload.billDiscount,
            serviceCharge: pkt.payload.serviceCharge,
            items: pkt.payload.items.map((it) => ({
              id: it.id,
              variantId: it.variantId,
              quantity: it.quantity,
              unitPrice: it.unitPrice,
              itemDiscount: it.itemDiscount,
            })),
            payments: pkt.payload.payments,
          }),
        });
        if (!res.ok) {
          remaining.push({
            ...pkt,
            retryCount: pkt.retryCount + 1,
            status: pkt.retryCount >= 3 ? 'DEAD_LETTER' : 'RETRY_BACKOFF',
          });
        } else {
          syncedCount += 1;
        }
      } catch {
        remaining.push({
          ...pkt,
          retryCount: pkt.retryCount + 1,
          status: pkt.retryCount >= 3 ? 'DEAD_LETTER' : 'RETRY_BACKOFF',
        });
      }
    }

    setOutbox(remaining);
    setSyncingOutbox(false);

    if (syncedCount > 0) {
      playScanBeep();
      setSyncNotice(
        t(
          lang,
          `আউটবক্স থেকে ${syncedCount}টি অফলাইন বিল সার্ভারে সিঙ্ক হয়েছে`,
          `Synced ${syncedCount} offline outbox bill(s) to server`
        )
      );
      await fetchBootstrap(deviceId);
    } else if (remaining.length > 0) {
      playErrorBeep();
    }
  }, [isOffline, outbox, syncingOutbox, authUser, lang, fetchBootstrap, deviceId]);

  // Auto-flush outbox when transitioning from Offline -> Online
  useEffect(() => {
    if (!isOffline && outbox.length > 0 && authUser) {
      flushOutbox();
    }
  }, [isOffline, outbox.length, authUser, flushOutbox]);

  const handlePrimaryHeaderCta = () => {
    if (activeTab !== 'pos') {
      setActiveTab('pos');
      return;
    }
    if (bootstrap?.activeShift) {
      setCloseShiftTick((n) => n + 1);
    }
  };

  // Show loading spinner while verifying session cookie
  if (!authChecked) {
    return (
      <div className="min-h-screen bg-[#F8FAFC] flex items-center justify-center p-4">
        <div className="bg-white border border-slate-200 rounded-xl p-10 text-center space-y-3">
          <RefreshCw className="w-6 h-6 text-slate-400 animate-spin mx-auto" />
          <p className="text-sm font-medium text-slate-600">
            {t(lang, 'সেশন যাচাই করা হচ্ছে...', 'Verifying terminal session...')}
          </p>
        </div>
      </div>
    );
  }

  // Unauthenticated Terminal Sign-In Gate
  if (!authUser) {
    return (
      <div className="min-h-screen bg-[#F8FAFC] flex flex-col">
        <header className="bg-white border-b border-slate-200">
          <div className="max-w-7xl mx-auto px-4 h-16 flex items-center justify-between">
            <span className="text-lg font-bold tracking-tight text-slate-900">
              {lang === 'bn' ? 'বিক্রি-খাতা ERP' : 'BikriKhata ERP'}
            </span>
            <button
              type="button"
              onClick={() => setLang((l) => (l === 'bn' ? 'en' : 'bn'))}
              className="h-9 px-3 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 text-xs font-semibold text-slate-800 flex items-center gap-1.5 cursor-pointer"
            >
              <Languages className="w-3.5 h-3.5" />
              {lang === 'bn' ? 'বাংলা / EN' : 'EN / বাংলা'}
            </button>
          </div>
        </header>

        <main className="flex-1 flex items-center justify-center p-4">
          <div className="bg-white border border-slate-200 rounded-2xl max-w-md w-full p-8 space-y-6 shadow-sm">
            <div className="flex items-start gap-3 border-b border-slate-200 pb-5">
              <div className="w-11 h-11 rounded-xl bg-emerald-50 border border-emerald-200 flex items-center justify-center shrink-0">
                <ShieldCheck className="w-6 h-6 text-emerald-700" />
              </div>
              <div>
                <h1 className="text-xl font-bold text-slate-900">
                  {t(lang, 'POS টার্মিনাল সাইন-ইন', 'POS Terminal Sign-In')}
                </h1>
                <p className="text-xs text-slate-500 mt-1">
                  {t(
                    lang,
                    'বিক্রি বা ড্যাশবোর্ড ব্যবহারের জন্য আপনার ব্যক্তিগত ৪-৬ সংখ্যার স্টাফ পিন দিন।',
                    'Enter your assigned 4–6 digit staff PIN to unlock this POS counter.'
                  )}
                </p>
              </div>
            </div>

            {loginError && (
              <div className="p-3 rounded-lg bg-red-50 border border-red-200 text-red-800 text-sm font-medium">
                {loginError}
              </div>
            )}

            <form onSubmit={handlePinSignIn} className="space-y-4">
              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1.5">
                  {t(lang, 'POS কাউন্টার নির্বাচন', 'Select Counter Device')}
                </label>
                <select
                  value={deviceId}
                  onChange={(e) => setDeviceId(Number(e.target.value))}
                  className="w-full h-11 px-3 border border-slate-300 rounded-lg bg-white text-sm font-semibold text-slate-800"
                >
                  <option value={1}>C1 · Counter 1 (Main)</option>
                  <option value={2}>C2 · Counter 2 (Express)</option>
                </select>
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1.5">
                  {t(lang, 'স্টাফ / ম্যানেজার পিন', 'Staff / Manager PIN')}
                </label>
                <div className="relative">
                  <KeyRound className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2" />
                  <input
                    type="password"
                    inputMode="numeric"
                    autoFocus
                    maxLength={6}
                    required
                    value={loginPin}
                    onChange={(e) => setLoginPin(e.target.value)}
                    placeholder="••••"
                    className="w-full h-13 pl-10 pr-4 text-xl font-mono-tabular tracking-widest border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-emerald-600"
                  />
                </div>
              </div>

              <button
                type="submit"
                disabled={loginBusy}
                className="w-full h-12 bg-emerald-700 hover:bg-emerald-800 disabled:bg-slate-400 text-white font-semibold rounded-lg flex items-center justify-center gap-2 cursor-pointer transition-colors"
              >
                <Lock className="w-4 h-4" />
                {loginBusy
                  ? t(lang, 'যাচাই হচ্ছে...', 'Verifying...')
                  : t(lang, 'টার্মিনাল আনলক করুন', 'Unlock Terminal')}
              </button>
            </form>
          </div>
        </main>
      </div>
    );
  }

  const isManagerOrOwner = authUser.role_code === 'manager' || authUser.role_code === 'owner';

  return (
    <div className="min-h-screen bg-[#F8FAFC] text-slate-900 flex flex-col">
      {/* STRICT 3-ZONE TOP BAR */}
      <header className="bg-white border-b border-slate-200 sticky top-0 z-40">
        <div className="max-w-7xl mx-auto px-4 h-16 flex items-center justify-between gap-4">
          {/* Zone 1: Brand Wordmark */}
          <button
            type="button"
            onClick={() => setActiveTab('pos')}
            className="text-lg font-bold tracking-tight text-slate-900 whitespace-nowrap shrink-0 cursor-pointer"
          >
            {lang === 'bn' ? 'বিক্রি-খাতা ERP' : 'BikriKhata ERP'}
          </button>

          {/* Zone 2: Single-line Navigation */}
          <nav className="flex items-center gap-1 overflow-x-auto">
            {(Object.keys(NAV_LABELS) as ActiveTab[]).map((tabKey) => {
              const isActive = activeTab === tabKey;
              return (
                <button
                  key={tabKey}
                  type="button"
                  onClick={() => setActiveTab(tabKey)}
                  className={`h-9 px-3 rounded-lg text-sm font-semibold whitespace-nowrap shrink-0 cursor-pointer transition-colors ${
                    isActive
                      ? 'bg-slate-900 text-white'
                      : 'text-slate-600 hover:bg-slate-100 hover:text-slate-900'
                  }`}
                >
                  {lang === 'bn' ? NAV_LABELS[tabKey].bn : NAV_LABELS[tabKey].en}
                </button>
              );
            })}
          </nav>

          {/* Zone 3: Single Primary Action CTA */}
          <button
            type="button"
            onClick={handlePrimaryHeaderCta}
            className="h-9 px-4 rounded-lg bg-emerald-700 hover:bg-emerald-800 text-white text-sm font-semibold whitespace-nowrap shrink-0 cursor-pointer"
          >
            {activeTab !== 'pos'
              ? t(lang, 'বিক্রি কাউন্টার', 'Open Counter')
              : bootstrap?.activeShift
              ? t(lang, 'শিফট বন্ধ', 'Close Shift')
              : t(lang, 'শিফট শুরু', 'Open Shift')}
          </button>
        </div>
      </header>

      {/* WORKSPACE TOOLBAR (Language, Counter, Offline Outbox Simulator, Active Staff & Lock) */}
      <div className="bg-white border-b border-slate-200">
        <div className="max-w-7xl mx-auto px-4 py-2.5 flex flex-wrap items-center justify-between gap-3 text-xs">
          <div className="flex flex-wrap items-center gap-3 text-slate-600">
            <span className="font-semibold text-slate-800">
              {bootstrap
                ? lang === 'bn'
                  ? bootstrap.tenant.name_bn
                  : bootstrap.tenant.name_en
                : 'Loading...'}
            </span>
            {bootstrap && (
              <span className="font-mono-tabular">
                · BIN {bootstrap.branch.bin_number} · VAT {bootstrap.settings.default_vat_mode}
              </span>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            {/* Active Staff Badge */}
            <div className="h-8 px-2.5 rounded-md bg-slate-100 border border-slate-200 flex items-center gap-1.5 font-semibold text-slate-800">
              <span>{lang === 'bn' ? authUser.full_name_bn : authUser.full_name_en}</span>
              <span className="uppercase text-[10px] px-1.5 py-0.5 rounded bg-slate-800 text-white font-mono-tabular">
                {authUser.role_code}
              </span>
            </div>

            {/* Counter Switcher */}
            {bootstrap && (
              <select
                value={deviceId}
                onChange={(e) => setDeviceId(Number(e.target.value))}
                aria-label="POS Counter Device"
                className="h-8 px-2.5 rounded-md border border-slate-300 bg-white text-xs font-semibold text-slate-800"
              >
                {bootstrap.devices.map((d) => (
                  <option key={d.id} value={d.id}>
                    {d.device_code} · {d.device_name}
                  </option>
                ))}
              </select>
            )}

            {/* Online / Offline Simulator + Outbox */}
            <button
              type="button"
              onClick={() => setIsOffline((v) => !v)}
              className={`h-8 px-3 rounded-md border font-semibold flex items-center gap-1.5 cursor-pointer transition-colors ${
                isOffline
                  ? 'bg-amber-50 border-amber-300 text-amber-900'
                  : 'bg-emerald-50 border-emerald-300 text-emerald-900'
              }`}
            >
              {isOffline ? <CloudOff className="w-3.5 h-3.5" /> : <Wifi className="w-3.5 h-3.5" />}
              {isOffline
                ? t(lang, 'অফলাইন মোড (Outbox)', 'Offline Mode')
                : t(lang, 'অনলাইন সিঙ্ক', 'Online Sync')}
            </button>

            {outbox.length > 0 && (
              <button
                type="button"
                disabled={isOffline || syncingOutbox}
                onClick={flushOutbox}
                className="h-8 px-3 rounded-md bg-slate-900 text-white font-mono-tabular font-semibold flex items-center gap-1.5 disabled:opacity-50 cursor-pointer"
              >
                <UploadCloud className="w-3.5 h-3.5" />
                {syncingOutbox
                  ? 'Syncing...'
                  : t(lang, `আউটবক্স (${outbox.length}) সিঙ্ক`, `Flush Outbox (${outbox.length})`)}
              </button>
            )}

            {/* Bilingual Toggle */}
            <button
              type="button"
              onClick={() => setLang((l) => (l === 'bn' ? 'en' : 'bn'))}
              className="h-8 px-3 rounded-md border border-slate-300 bg-white hover:bg-slate-50 font-semibold text-slate-800 flex items-center gap-1.5 cursor-pointer"
            >
              <Languages className="w-3.5 h-3.5" />
              {lang === 'bn' ? 'বাংলা / EN' : 'EN / বাংলা'}
            </button>

            {/* Lock / Logout */}
            <button
              type="button"
              onClick={handleLogout}
              className="h-8 px-2.5 rounded-md border border-red-200 bg-red-50 hover:bg-red-100 text-red-800 font-semibold flex items-center gap-1.5 cursor-pointer"
            >
              <LogOut className="w-3.5 h-3.5" />
              {t(lang, 'লক / লগআউট', 'Lock')}
            </button>
          </div>
        </div>
      </div>

      {/* MAIN CONTENT SHELL */}
      <main className="flex-1 max-w-7xl w-full mx-auto px-4 py-5">
        {syncNotice && (
          <div className="mb-4 px-4 py-2.5 rounded-lg bg-emerald-50 border border-emerald-300 text-emerald-900 text-sm font-medium flex items-center justify-between">
            <span>{syncNotice}</span>
            <button
              type="button"
              onClick={() => setSyncNotice(null)}
              className="text-xs font-semibold underline cursor-pointer"
            >
              {t(lang, 'বন্ধ করুন', 'Dismiss')}
            </button>
          </div>
        )}

        {loading && !bootstrap ? (
          <div className="bg-white border border-slate-200 rounded-xl p-12 text-center space-y-3">
            <RefreshCw className="w-6 h-6 text-slate-400 animate-spin mx-auto" />
            <p className="text-sm font-medium text-slate-600">
              {t(lang, 'দোকানের ডাটাবেজ ও স্টক লোড হচ্ছে...', 'Loading BikriKhata POS & ERP database...')}
            </p>
          </div>
        ) : loadError && !bootstrap ? (
          <div className="bg-white border border-red-200 rounded-xl p-8 text-center space-y-3">
            <p className="text-base font-bold text-red-700">{loadError}</p>
            <button
              type="button"
              onClick={() => fetchBootstrap(deviceId)}
              className="h-10 px-4 rounded-lg bg-slate-900 text-white text-sm font-semibold cursor-pointer"
            >
              {t(lang, 'পুনরায় চেষ্টা করুন', 'Retry Connection')}
            </button>
          </div>
        ) : bootstrap ? (
          <>
            {activeTab === 'pos' && (
              <PosCounterView
                lang={lang}
                authUser={authUser}
                bootstrap={bootstrap}
                deviceId={deviceId}
                isOffline={isOffline}
                outbox={outbox}
                onQueueOfflinePacket={handleQueueOfflinePacket}
                onRefresh={() => fetchBootstrap(deviceId)}
                externalCloseShiftTick={closeShiftTick}
              />
            )}

            {activeTab === 'cockpit' && (
              isManagerOrOwner ? (
                <OwnerCockpitView
                  lang={lang}
                  bootstrap={bootstrap}
                  onRefresh={() => fetchBootstrap(deviceId)}
                  onJumpToPos={() => setActiveTab('pos')}
                />
              ) : (
                <RoleRestrictedBanner lang={lang} onLock={handleLogout} />
              )
            )}

            {activeTab === 'inventory' && (
              <InventoryGrnView
                lang={lang}
                authUser={authUser}
                bootstrap={bootstrap}
                onRefresh={() => fetchBootstrap(deviceId)}
              />
            )}

            {activeTab === 'returns' && (
              <ReturnsAndZReportView
                lang={lang}
                authUser={authUser}
                bootstrap={bootstrap}
                onRefresh={() => fetchBootstrap(deviceId)}
              />
            )}

            {activeTab === 'phase0' && (
              isManagerOrOwner ? (
                <Phase0LabView
                  lang={lang}
                  bootstrap={bootstrap}
                  onRefresh={() => fetchBootstrap(deviceId)}
                />
              ) : (
                <RoleRestrictedBanner lang={lang} onLock={handleLogout} />
              )
            )}
          </>
        ) : null}
      </main>
    </div>
  );
}

function RoleRestrictedBanner({ lang, onLock }: { lang: Lang; onLock: () => void }) {
  return (
    <div className="bg-white border border-amber-300 rounded-xl p-8 max-w-lg mx-auto text-center space-y-4">
      <Lock className="w-8 h-8 text-amber-700 mx-auto" />
      <h2 className="text-lg font-bold text-slate-900">
        {t(lang, 'ম্যানেজার বা মালিকের অনুমতি প্রয়োজন', 'Manager or Owner Access Required')}
      </h2>
      <p className="text-sm text-slate-600">
        {t(
          lang,
          'নিরাপত্তার জন্য এই বিভাগটি শুধুমাত্র ম্যানেজার বা মালিকের জন্য সংরক্ষিত। অনুগ্রহ করে টার্মিনাল লক করে ম্যানেজার পিন দিয়ে সাইন-ইন করুন।',
          'This section is restricted to Manager or Owner roles. Lock the terminal and sign in with a Manager or Owner PIN.'
        )}
      </p>
      <button
        type="button"
        onClick={onLock}
        className="h-10 px-5 rounded-lg bg-slate-900 text-white text-sm font-semibold cursor-pointer"
      >
        {t(lang, 'টার্মিনাল লক ও সাইন-ইন পরিবর্তন', 'Switch User / Sign In')}
      </button>
    </div>
  );
}
