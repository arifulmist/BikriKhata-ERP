import React, { useEffect, useMemo, useRef, useState } from 'react';
import Decimal from 'decimal.js';
import {
  Barcode,
  CheckCircle2,
  CreditCard,
  Lock,
  PauseCircle,
  PlayCircle,
  Printer,
  RotateCcw,
  Search,
  ShieldAlert,
  Smartphone,
  Trash2,
  UserPlus,
  Users,
  Wallet,
  X,
} from 'lucide-react';
import {
  AuthUser,
  BootstrapPayload,
  CustomerRecord,
  Lang,
  ProductItem,
  SaleRecord,
} from '../types/erp';
import { t } from '../i18n/labels';
import { calculateBill, VatMode } from '../domain/vatPricingEngine';
import { parseScaleBarcode } from '../domain/scaleBarcode';
import { generateUuidV7 } from '../domain/uuidv7';
import { renderBanglaThermalBitmap, EscPosBitmapResult } from '../domain/escposBangla';
import { OutboxSalePacket } from '../domain/syncProtocol';
import { playErrorBeep, playScanBeep } from '../utils/audioFeedback';
import { apiFetch } from '../utils/apiClient';

interface CartLine {
  lineId: string;
  variantId: number;
  nameBn: string;
  nameEn: string;
  sku: string;
  unitId: number;
  unitBn: string;
  allowDecimal: boolean;
  quantity: string;
  unitPrice: string;
  unitCost: string;
  itemDiscount: string;
  vatRate: string;
  sdRate: string;
  priceIncludesVat: boolean;
  stockQty: string;
}

interface PosCounterViewProps {
  lang: Lang;
  authUser: AuthUser;
  bootstrap: BootstrapPayload;
  deviceId: number;
  isOffline: boolean;
  outbox: OutboxSalePacket[];
  onQueueOfflinePacket: (pkt: OutboxSalePacket) => void;
  onRefresh: () => Promise<void>;
  externalCloseShiftTick?: number;
}

const BDT_DENOMINATIONS = [1000, 500, 200, 100, 50, 20, 10];

export const PosCounterView: React.FC<PosCounterViewProps> = ({
  lang,
  authUser,
  bootstrap,
  deviceId,
  isOffline,
  onQueueOfflinePacket,
  onRefresh,
  externalCloseShiftTick,
}) => {
  const searchInputRef = useRef<HTMLInputElement>(null);
  const tenderedInputRef = useRef<HTMLInputElement>(null);

  const activeDevice = useMemo(
    () => bootstrap.devices.find((d) => d.id === deviceId) ?? bootstrap.devices[0],
    [bootstrap.devices, deviceId]
  );

  // Screen 1: Shift Open State
  const [openingCash, setOpeningCash] = useState('5000');
  const [shiftNote, setShiftNote] = useState('');
  const [showOpeningDenom, setShowOpeningDenom] = useState(false);
  const [openingDenoms, setOpeningDenoms] = useState<Record<string, number>>({});

  // Screen 2: Billing Counter State
  const [searchQuery, setSearchQuery] = useState('');
  const [cart, setCart] = useState<CartLine[]>(() => {
    try {
      const saved = localStorage.getItem(`bk_active_cart_${deviceId}`);
      return saved ? JSON.parse(saved) : [];
    } catch {
      return [];
    }
  });
  const [resumedSaleId, setResumedSaleId] = useState<string | null>(null);
  const [selectedCustomerId, setSelectedCustomerId] = useState<string | null>(null);
  const [billDiscount, setBillDiscount] = useState('0');
  const [couponCode, setCouponCode] = useState('');
  const [approvedOverrideToken, setApprovedOverrideToken] = useState<string | null>(null);

  // Payment State (Split Payment Ready)
  const [paymentMode, setPaymentMode] = useState<'cash' | 'mfs' | 'card' | 'credit' | 'split'>('cash');
  const [tenderedCash, setTenderedCash] = useState('');
  const [mfsMethod, setMfsMethod] = useState<'BKASH' | 'NAGAD'>('BKASH');
  const [mfsAmount, setMfsAmount] = useState('');
  const [mfsRef, setMfsRef] = useState('');
  const [cardAmount, setCardAmount] = useState('');
  const [cardRef, setCardRef] = useState('');
  const [dueAmountSplit, setDueAmountSplit] = useState('');

  // Status Banner (Audio + Visual feedback)
  const [scanBanner, setScanBanner] = useState<{ kind: 'success' | 'warning' | 'error'; text: string } | null>(null);

  // Modals
  const [showHoldModal, setShowHoldModal] = useState(false);
  const [showCustomerModal, setShowCustomerModal] = useState(false);
  const [newCustName, setNewCustName] = useState('');
  const [newCustPhone, setNewCustPhone] = useState('');
  const [showCashMoveModal, setShowCashMoveModal] = useState(false);
  const [cashMoveType, setCashMoveType] = useState<'in' | 'out'>('out');
  const [cashMoveAmount, setCashMoveAmount] = useState('');
  const [cashMoveReason, setCashMoveReason] = useState('');
  const [showDiscountModal, setShowDiscountModal] = useState(false);
  const [discountDraft, setDiscountDraft] = useState('0');

  // Inline Manager PIN Override Modal
  const [pinModal, setPinModal] = useState<{
    open: boolean;
    titleBn: string;
    titleEn: string;
    onSuccess: (overrideToken: string) => void;
  }>({ open: false, titleBn: '', titleEn: '', onSuccess: () => {} });
  const [pinInput, setPinInput] = useState('');
  const [pinError, setPinError] = useState('');

  // Screen 3: Blind Shift Close Modal
  const [showCloseShift, setShowCloseShift] = useState(false);
  const [closeDenoms, setCloseDenoms] = useState<Record<string, number>>({});
  const [closeCoins, setCloseCoins] = useState('0');
  const [closeReport, setCloseReport] = useState<{
    openingCash: string;
    cashSales: string;
    cashCollections: string;
    cashIn: string;
    cashOut: string;
    cashRefunds: string;
    expectedCash: string;
    actualCash: string;
    variance: string;
    mfsTotal: string;
    cardTotal: string;
  } | null>(null);

  // Receipt Print Preview Modal
  const [receiptModal, setReceiptModal] = useState<{
    open: boolean;
    paperWidth: 58 | 80;
    result: EscPosBitmapResult | null;
    lastReceiptInput: Parameters<typeof renderBanglaThermalBitmap>[0] | null;
  }>({ open: false, paperWidth: 58, result: null, lastReceiptInput: null });

  const [busy, setBusy] = useState(false);

  // Persist running cart on every change (Zero-loss on power cut)
  useEffect(() => {
    try {
      localStorage.setItem(`bk_active_cart_${deviceId}`, JSON.stringify(cart));
    } catch {
      // ignore storage quota errors
    }
  }, [cart, deviceId]);

  useEffect(() => {
    if (externalCloseShiftTick && externalCloseShiftTick > 0 && bootstrap.activeShift) {
      setShowCloseShift(true);
    }
  }, [externalCloseShiftTick, bootstrap.activeShift]);

  const selectedCustomer: CustomerRecord | null = useMemo(
    () => bootstrap.customers.find((c) => c.id === selectedCustomerId) ?? null,
    [bootstrap.customers, selectedCustomerId]
  );

  // Live Bill Math via Pure Decimal.js Engine
  const computedBill = useMemo(() => {
    return calculateBill({
      lines: cart.map((l) => ({
        lineId: l.lineId,
        variantId: l.variantId,
        productName: lang === 'bn' ? l.nameBn : l.nameEn,
        quantity: l.quantity,
        unitPrice: l.unitPrice,
        unitCost: l.unitCost,
        itemDiscount: l.itemDiscount,
        vatRate: l.vatRate,
        sdRate: l.sdRate,
        vatMode: (l.priceIncludesVat ? 'inclusive_mrp' : 'exclusive') as VatMode,
      })),
      billDiscount: billDiscount || '0',
      defaultVatMode: (bootstrap.settings.default_vat_mode as VatMode) ?? 'inclusive_mrp',
      roundingRule: (bootstrap.settings.rounding_rule as 'none' | 'nearest_1' | 'nearest_5') ?? 'none',
    });
  }, [cart, billDiscount, lang, bootstrap.settings]);

  const grandTotalNum = Number(computedBill.grandTotal);

  const cashChangeDisplay = useMemo(() => {
    if (paymentMode === 'cash') {
      const tend = new Decimal(tenderedCash || 0);
      const diff = tend.sub(computedBill.grandTotal);
      return diff.gte(0) ? diff.toFixed(2) : '0.00';
    }
    if (paymentMode === 'split') {
      const mfs = new Decimal(mfsAmount || 0);
      const card = new Decimal(cardAmount || 0);
      const due = new Decimal(dueAmountSplit || 0);
      const cashNeeded = new Decimal(computedBill.grandTotal).sub(mfs).sub(card).sub(due);
      const tend = new Decimal(tenderedCash || 0);
      const diff = tend.sub(Decimal.max(0, cashNeeded));
      return diff.gte(0) ? diff.toFixed(2) : '0.00';
    }
    return '0.00';
  }, [paymentMode, tenderedCash, mfsAmount, cardAmount, dueAmountSplit, computedBill.grandTotal]);

  const addProductToCart = (prod: ProductItem, overrideQty?: string) => {
    const qtyToAdd = overrideQty ?? '1';
    const currentStock = new Decimal(prod.stock_qty);
    const existing = cart.find((c) => c.variantId === prod.variant_id);
    const nextQty = existing
      ? new Decimal(existing.quantity).add(qtyToAdd)
      : new Decimal(qtyToAdd);

    if (currentStock.lt(nextQty)) {
      playErrorBeep();
      setScanBanner({
        kind: 'warning',
        text: t(
          lang,
          `সতর্কতা: "${prod.name_bn}"-এর স্টক কম (${prod.stock_qty} ${prod.unit_bn}) — নেগেটিভ স্টক অনুমোদিত`,
          `Alert: "${prod.name_en}" low/zero stock (${prod.stock_qty}) — negative stock policy active`
        ),
      });
    } else {
      playScanBeep();
      setScanBanner({
        kind: 'success',
        text: t(
          lang,
          `যোগ হয়েছে: ${prod.name_bn} (${qtyToAdd} ${prod.unit_bn})`,
          `Added: ${prod.name_en} (${qtyToAdd} ${prod.unit_code})`
        ),
      });
    }

    setCart((prev) => {
      if (existing) {
        return prev.map((line) =>
          line.variantId === prod.variant_id
            ? { ...line, quantity: nextQty.toFixed(prod.allow_decimal ? 3 : 0) }
            : line
        );
      }
      return [
        ...prev,
        {
          lineId: generateUuidV7(),
          variantId: prod.variant_id,
          nameBn: prod.name_bn,
          nameEn: prod.name_en,
          sku: prod.sku,
          unitId: prod.unit_id,
          unitBn: prod.unit_bn,
          allowDecimal: Boolean(prod.allow_decimal),
          quantity: new Decimal(qtyToAdd).toFixed(prod.allow_decimal ? 3 : 0),
          unitPrice: prod.retail_price,
          unitCost: prod.unit_cost,
          itemDiscount: '0.00',
          vatRate: prod.vat_rate,
          sdRate: prod.sd_rate,
          priceIncludesVat: Boolean(prod.price_includes_vat),
          stockQty: prod.stock_qty,
        },
      ];
    });
  };

  const handleBarcodeOrSearchSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const q = searchQuery.trim();
    if (!q) return;

    // 1. Check weight-scale EAN-13 (starts with 2, 13 digits)
    const scaleParsed = parseScaleBarcode(q);
    if (scaleParsed) {
      const matched = bootstrap.products.find((p) => p.scale_plu_code === scaleParsed.pluCode);
      if (matched && scaleParsed.quantityKg) {
        addProductToCart(matched, scaleParsed.quantityKg.toFixed(3));
        setSearchQuery('');
        return;
      }
    }

    // 2. Exact barcode or SKU match
    const exact = bootstrap.products.find(
      (p) => p.barcodes.includes(q) || p.sku.toLowerCase() === q.toLowerCase()
    );
    if (exact) {
      addProductToCart(exact);
      setSearchQuery('');
      return;
    }

    // 3. First filtered text match
    if (filteredProducts.length === 1) {
      addProductToCart(filteredProducts[0]);
      setSearchQuery('');
      return;
    }

    playErrorBeep();
    setScanBanner({
      kind: 'error',
      text: t(lang, `বারকোড/পণ্য পাওয়া যায়নি: "${q}"`, `Barcode or item not found: "${q}"`),
    });
  };

  const filteredProducts = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return bootstrap.products;
    return bootstrap.products.filter(
      (p) =>
        p.name_bn.toLowerCase().includes(q) ||
        p.name_en.toLowerCase().includes(q) ||
        p.sku.toLowerCase().includes(q) ||
        p.barcodes.some((b) => b.includes(q))
    );
  }, [bootstrap.products, searchQuery]);

  // Keyboard Shortcuts [F1]-[F12]
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!bootstrap.activeShift) return;
      if (e.key === 'F1') {
        e.preventDefault();
        searchInputRef.current?.focus();
      } else if (e.key === 'F2') {
        e.preventDefault();
        if (cart.length > 0) handleSubmitSale('held');
      } else if (e.key === 'F3') {
        e.preventDefault();
        setShowHoldModal(true);
      } else if (e.key === 'F4') {
        e.preventDefault();
        setShowCustomerModal(true);
      } else if (e.key === 'F5') {
        e.preventDefault();
        setShowCashMoveModal(true);
      } else if (e.key === 'F7') {
        e.preventDefault();
        if (cart.length > 0) {
          setPinError('');
          setPinInput('');
          setPinModal({
            open: true,
            titleBn: 'চলমান কার্ট বাতিল করতে ম্যানেজার পিন দিন',
            titleEn: 'Manager PIN required to clear/void active cart',
            onSuccess: () => resetCart(),
          });
        }
      } else if (e.key === 'F8') {
        e.preventDefault();
        promptDiscountChange();
      } else if (e.key === 'F9') {
        e.preventDefault();
        setPaymentMode('cash');
        setTimeout(() => tenderedInputRef.current?.focus(), 40);
      } else if (e.key === 'F12') {
        e.preventDefault();
        if (cart.length > 0) handleSubmitSale('completed');
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  const promptDiscountChange = () => {
    setDiscountDraft(billDiscount);
    setShowDiscountModal(true);
  };

  const applyBillDiscountDraft = (e: React.FormEvent) => {
    e.preventDefault();
    const discVal = new Decimal(discountDraft || 0);
    const sub = new Decimal(computedBill.subtotal);
    const pct = sub.gt(0) ? discVal.div(sub).mul(100) : new Decimal(0);
    setShowDiscountModal(false);

    const cashierMaxPct = new Decimal(authUser.max_discount_percent || '5.00');
    const isElevated = authUser.role_code === 'manager' || authUser.role_code === 'owner';

    // Cashier limit is 5% (or role cap); require Manager PIN modal if exceeded
    if (!isElevated && pct.gt(cashierMaxPct) && !approvedOverrideToken) {
      setPinError('');
      setPinInput('');
      setPinModal({
        open: true,
        titleBn: `সীমার বেশি ছাড় (${pct.toFixed(1)}%) অনুমোদনের জন্য ম্যানেজার পিন দিন`,
        titleEn: `Manager PIN required to approve ${pct.toFixed(1)}% discount override`,
        onSuccess: (token) => {
          setApprovedOverrideToken(token);
          setBillDiscount(discVal.toFixed(2));
        },
      });
      return;
    }
    setBillDiscount(discVal.toFixed(2));
  };

  const handleOpenShift = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      const res = await apiFetch('/api/v1/shifts/open', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          deviceId,
          openingCash,
          note: shiftNote,
        }),
      });
      if (!res.ok) {
        const err = await res.json();
        throw new Error(err.error);
      }
      playScanBeep();
      await onRefresh();
    } catch (err) {
      playErrorBeep();
      setScanBanner({ kind: 'error', text: (err as Error).message });
    } finally {
      setBusy(false);
    }
  };

  const handleSubmitSale = async (status: 'held' | 'completed') => {
    if (cart.length === 0) return;
    if (!bootstrap.activeShift) return;

    if (status === 'completed' && (paymentMode === 'credit' || Number(dueAmountSplit || 0) > 0) && !selectedCustomerId) {
      playErrorBeep();
      setScanBanner({
        kind: 'error',
        text: t(lang, 'বাকি (Due) বিলের জন্য গ্রাহক নির্বাচন বাধ্যতামূলক [F4]', 'Customer selection is required for Due/Baki sales [F4]'),
      });
      setShowCustomerModal(true);
      return;
    }

    if (status === 'completed' && couponCode.trim() && isOffline) {
      playErrorBeep();
      setScanBanner({
        kind: 'error',
        text: t(lang, 'একবার-ব্যবহারযোগ্য কুপন অফলাইনে প্রযোজ্য নয় (অনলাইন প্রয়োজন)', 'Single-use coupons require online connection'),
      });
      return;
    }

    // Build payments array
    const pmCash = bootstrap.paymentMethods.find((m) => m.method_type === 'cash')?.id ?? 1;
    const pmMfs = bootstrap.paymentMethods.find((m) => m.code === mfsMethod)?.id ?? 2;
    const pmCard = bootstrap.paymentMethods.find((m) => m.method_type === 'card')?.id ?? 4;
    const pmDue = bootstrap.paymentMethods.find((m) => m.method_type === 'credit')?.id ?? 5;

    const paymentsPayload: Array<{
      id: string;
      paymentMethodId: number;
      methodType: string;
      amount: string;
      tenderedAmount: string;
      changeAmount: string;
      referenceNo?: string;
    }> = [];

    const totalDec = new Decimal(computedBill.grandTotal);
    let finalTendered = '0.00';
    let finalChange = '0.00';

    if (status === 'completed') {
      if (paymentMode === 'cash') {
        const tend = new Decimal(tenderedCash || computedBill.grandTotal);
        if (tend.lt(totalDec)) {
          playErrorBeep();
          setScanBanner({
            kind: 'error',
            text: t(lang, 'গৃহীত নগদ টাকা সর্বমোটের চেয়ে কম!', 'Tendered cash is less than Grand Total!'),
          });
          return;
        }
        const chg = tend.sub(totalDec).toDecimalPlaces(2);
        finalTendered = tend.toFixed(2);
        finalChange = chg.toFixed(2);
        paymentsPayload.push({
          id: generateUuidV7(),
          paymentMethodId: pmCash,
          methodType: 'cash',
          amount: totalDec.toFixed(2),
          tenderedAmount: finalTendered,
          changeAmount: finalChange,
        });
      } else if (paymentMode === 'mfs') {
        if (!mfsRef.trim()) {
          playErrorBeep();
          setScanBanner({ kind: 'error', text: t(lang, 'বিকাশ/নগদ TrxID লিখুন', 'Enter bKash/Nagad TrxID reference') });
          return;
        }
        paymentsPayload.push({
          id: generateUuidV7(),
          paymentMethodId: pmMfs,
          methodType: 'mfs',
          amount: totalDec.toFixed(2),
          tenderedAmount: totalDec.toFixed(2),
          changeAmount: '0.00',
          referenceNo: mfsRef.trim(),
        });
      } else if (paymentMode === 'card') {
        paymentsPayload.push({
          id: generateUuidV7(),
          paymentMethodId: pmCard,
          methodType: 'card',
          amount: totalDec.toFixed(2),
          tenderedAmount: totalDec.toFixed(2),
          changeAmount: '0.00',
          referenceNo: cardRef.trim() || 'POS-CARD',
        });
      } else if (paymentMode === 'credit') {
        paymentsPayload.push({
          id: generateUuidV7(),
          paymentMethodId: pmDue,
          methodType: 'credit',
          amount: totalDec.toFixed(2),
          tenderedAmount: '0.00',
          changeAmount: '0.00',
        });
      } else if (paymentMode === 'split') {
        const mfsVal = new Decimal(mfsAmount || 0).toDecimalPlaces(2);
        const cardVal = new Decimal(cardAmount || 0).toDecimalPlaces(2);
        const dueVal = new Decimal(dueAmountSplit || 0).toDecimalPlaces(2);
        const cashVal = totalDec.sub(mfsVal).sub(cardVal).sub(dueVal).toDecimalPlaces(2);
        if (cashVal.lt(0)) {
          playErrorBeep();
          setScanBanner({ kind: 'error', text: t(lang, 'স্প্লিট পেমেন্টের যোগফল সর্বমোটের চেয়ে বেশি!', 'Split payments exceed Grand Total!') });
          return;
        }
        if (cashVal.gt(0)) {
          const tend = new Decimal(tenderedCash || cashVal.toFixed(2));
          const chg = Decimal.max(0, tend.sub(cashVal)).toDecimalPlaces(2);
          finalTendered = tend.toFixed(2);
          finalChange = chg.toFixed(2);
          paymentsPayload.push({
            id: generateUuidV7(),
            paymentMethodId: pmCash,
            methodType: 'cash',
            amount: cashVal.toFixed(2),
            tenderedAmount: finalTendered,
            changeAmount: finalChange,
          });
        }
        if (mfsVal.gt(0)) {
          paymentsPayload.push({
            id: generateUuidV7(),
            paymentMethodId: pmMfs,
            methodType: 'mfs',
            amount: mfsVal.toFixed(2),
            tenderedAmount: mfsVal.toFixed(2),
            changeAmount: '0.00',
            referenceNo: mfsRef.trim() || 'MFS-REF',
          });
        }
        if (cardVal.gt(0)) {
          paymentsPayload.push({
            id: generateUuidV7(),
            paymentMethodId: pmCard,
            methodType: 'card',
            amount: cardVal.toFixed(2),
            tenderedAmount: cardVal.toFixed(2),
            changeAmount: '0.00',
            referenceNo: cardRef.trim() || 'CARD-REF',
          });
        }
        if (dueVal.gt(0)) {
          paymentsPayload.push({
            id: generateUuidV7(),
            paymentMethodId: pmDue,
            methodType: 'credit',
            amount: dueVal.toFixed(2),
            tenderedAmount: '0.00',
            changeAmount: '0.00',
          });
        }
      }
    }

    const saleId = resumedSaleId ?? generateUuidV7();
    const nowIso = new Date().toISOString();
    const localSeq = activeDevice.last_invoice_seq + Math.floor(Math.random() * 50) + 1;
    const offlineInvoiceNo = `${activeDevice.invoice_prefix}-OFF-${String(localSeq).padStart(4, '0')}`;

    const salePayload = {
      saleId,
      invoiceNo: isOffline ? offlineInvoiceNo : undefined,
      deviceId,
      warehouseId: 1,
      shiftId: bootstrap.activeShift.id,
      customerId: selectedCustomerId,
      overrideToken: approvedOverrideToken ?? undefined,
      status,
      soldAt: nowIso,
      businessDate: bootstrap.activeShift.business_date,
      billDiscount: billDiscount || '0.00',
      couponCode: couponCode.trim() || undefined,
      clientGrandTotal: computedBill.grandTotal,
      items: cart.map((c) => ({
        id: c.lineId,
        variantId: c.variantId,
        quantity: c.quantity,
        unitPrice: c.unitPrice,
        itemDiscount: c.itemDiscount,
      })),
      payments: paymentsPayload,
    };

    // Offline Mode: queue atomic Outbox Packet locally & print thermal receipt immediately!
    if (isOffline && status === 'completed') {
      const packet: OutboxSalePacket = {
        packetId: generateUuidV7(),
        deviceId,
        deviceCode: activeDevice.device_code,
        branchId: bootstrap.branch.id,
        warehouseId: 1,
        createdAt: nowIso,
        retryCount: 0,
        status: 'LOCAL_QUEUED',
        payload: {
          saleId,
          invoiceNo: offlineInvoiceNo,
          shiftId: bootstrap.activeShift.id,
          customerId: selectedCustomerId,
          cashierId: bootstrap.activeShift.user_id,
          businessDate: bootstrap.activeShift.business_date,
          soldAt: nowIso,
          billDiscount: billDiscount || '0.00',
          serviceCharge: '0.00',
          items: cart.map((c) => ({
            id: c.lineId,
            variantId: c.variantId,
            productNameSnapshot: c.nameBn,
            unitId: c.unitId,
            quantity: c.quantity,
            unitPrice: c.unitPrice,
            itemDiscount: c.itemDiscount,
            vatRate: c.vatRate,
            sdRate: c.sdRate,
          })),
          payments: paymentsPayload,
        },
      };
      onQueueOfflinePacket(packet);
      playScanBeep();
      openThermalReceipt(offlineInvoiceNo, paymentsPayload, finalTendered, finalChange);
      resetCart();
      setScanBanner({
        kind: 'warning',
        text: t(
          lang,
          `অফলাইন বিল ${offlineInvoiceNo} লোকাল আউটবক্সে সেভ হয়েছে — নেট এলে সিঙ্ক হবে`,
          `Offline bill ${offlineInvoiceNo} saved to Outbox — will sync automatically`
        ),
      });
      return;
    }

    setBusy(true);
    try {
      const res = await apiFetch('/api/v1/sync/push', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(salePayload),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error);

      playScanBeep();
      if (status === 'completed') {
        openThermalReceipt(json.invoiceNo, paymentsPayload, finalTendered, finalChange);
        setScanBanner({
          kind: json.negativeStockAlerts?.length ? 'warning' : 'success',
          text:
            json.negativeStockAlerts?.length > 0
              ? t(lang, `বিল ${json.invoiceNo} সম্পন্ন (নেগেটিভ স্টক সতর্কতা!)`, `Bill ${json.invoiceNo} completed (Negative stock alert!)`)
              : t(lang, `বিল ${json.invoiceNo} সম্পন্ন ও প্রিন্ট প্রস্তুত`, `Bill ${json.invoiceNo} completed & ready to print`),
        });
      } else {
        setScanBanner({ kind: 'warning', text: t(lang, `বিল ${json.invoiceNo} হোল্ড করা হয়েছে`, `Bill ${json.invoiceNo} placed on Hold`) });
      }
      resetCart();
      await onRefresh();
    } catch (err) {
      playErrorBeep();
      setScanBanner({ kind: 'error', text: (err as Error).message });
    } finally {
      setBusy(false);
    }
  };

  const resetCart = () => {
    setCart([]);
      setResumedSaleId(null);
      setSelectedCustomerId(null);
      setBillDiscount('0');
      setCouponCode('');
      setApprovedOverrideToken(null);
      setTenderedCash('');
      setMfsAmount('');
      setMfsRef('');
      setCardAmount('');
      setCardRef('');
      setDueAmountSplit('');
      setPaymentMode('cash');
    };

    const openThermalReceipt = (
      invoiceNo: string,
      paymentsPayload: Array<{ methodType: string; amount: string; referenceNo?: string }>,
      tendered: string,
      change: string
    ) => {
      const receiptInput = {
        shopNameBn: bootstrap.tenant.name_bn,
        shopNameEn: bootstrap.tenant.name_en,
        branchAddress: bootstrap.branch.address_bn,
        binNumber: bootstrap.branch.bin_number,
        invoiceNo,
        dateTimeDisplay: new Date().toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' }),
        cashierName: lang === 'bn' ? authUser.full_name_bn : authUser.full_name_en,
      customerName: selectedCustomer?.name ?? 'ওয়াক-ইন ক্রেতা',
      items: computedBill.lines.map((l, i) => ({
        nameBn: cart[i]?.nameBn ?? l.productName,
        nameEn: cart[i]?.nameEn ?? l.productName,
        qty: l.quantity,
        unitPrice: l.unitPrice,
        lineTotal: l.lineTotal,
      })),
      subtotal: computedBill.subtotal,
      discountTotal: computedBill.discountTotal,
      vatTotal: computedBill.vatTotal,
      grandTotal: computedBill.grandTotal,
      paymentsSummary: paymentsPayload.map((p) => ({
        label: p.methodType === 'cash' ? 'নগদ' : p.methodType === 'mfs' ? mfsMethod : p.methodType === 'card' ? 'কার্ড' : 'বাকি',
        amount: p.amount,
        ref: p.referenceNo,
      })),
      tenderedAmount: tendered,
      changeAmount: change,
      paperWidthMm: receiptModal.paperWidth,
    };

    const bmp = renderBanglaThermalBitmap(receiptInput);
    setReceiptModal({
      open: true,
      paperWidth: receiptModal.paperWidth,
      result: bmp,
      lastReceiptInput: receiptInput,
    });
  };

  const handleResumeHeldSale = (sale: SaleRecord) => {
    const restored: CartLine[] = sale.items.map((it) => {
      const prod = bootstrap.products.find((p) => p.variant_id === it.variant_id);
      return {
        lineId: it.id,
        variantId: it.variant_id,
        nameBn: prod?.name_bn ?? it.product_name_snapshot,
        nameEn: prod?.name_en ?? it.product_name_snapshot,
        sku: prod?.sku ?? '',
        unitId: prod?.unit_id ?? 1,
        unitBn: prod?.unit_bn ?? 'পিস',
        allowDecimal: Boolean(prod?.allow_decimal),
        quantity: it.quantity,
        unitPrice: it.unit_price,
        unitCost: prod?.unit_cost ?? '0.0000',
        itemDiscount: '0.00',
        vatRate: prod?.vat_rate ?? '0.000',
        sdRate: prod?.sd_rate ?? '0.000',
        priceIncludesVat: Boolean(prod?.price_includes_vat ?? 1),
        stockQty: prod?.stock_qty ?? '0.000',
      };
    });
    setCart(restored);
    setResumedSaleId(sale.id);
    setSelectedCustomerId(sale.customer_id);
    setShowHoldModal(false);
    playScanBeep();
    setScanBanner({
      kind: 'success',
      text: t(lang, `হোল্ড বিল ${sale.invoice_no} কার্টে আনা হয়েছে`, `Resumed held bill ${sale.invoice_no}`),
    });
  };

  const handleVerifyManagerPin = async (e: React.FormEvent) => {
    e.preventDefault();
    const res = await apiFetch('/api/v1/auth/pin-verify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        pin: pinInput,
        minRole: 'manager',
        mode: 'override',
        actionLabel: pinModal.titleEn,
        deviceId,
      }),
    });
    const json = await res.json();
    if (!res.ok || !json.ok || !json.overrideToken) {
      playErrorBeep();
      setPinError(json.error || 'Invalid Manager PIN');
      return;
    }
    playScanBeep();
    pinModal.onSuccess(json.overrideToken as string);
    setPinModal((p) => ({ ...p, open: false }));
  };

  const closeTotalActual = useMemo(() => {
    let sum = new Decimal(closeCoins || 0);
    for (const d of BDT_DENOMINATIONS) {
      sum = sum.add(d * (closeDenoms[String(d)] ?? 0));
    }
    return sum.toDecimalPlaces(2).toFixed(2);
  }, [closeDenoms, closeCoins]);

  const handleBlindShiftClose = async () => {
    if (!bootstrap.activeShift) return;
    setBusy(true);
    try {
      const res = await apiFetch('/api/v1/shifts/close', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          shiftId: bootstrap.activeShift.id,
          actualCash: closeTotalActual,
          denominations: closeDenoms,
        }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error);
      setCloseReport(json);
      playScanBeep();
      await onRefresh();
    } catch (err) {
      playErrorBeep();
      setScanBanner({ kind: 'error', text: (err as Error).message });
    } finally {
      setBusy(false);
    }
  };

  // =========================================================================
  // SCREEN 1: SHIFT OPEN (When no open shift exists on selected counter)
  // =========================================================================
  if (!bootstrap.activeShift) {
    return (
      <div className="max-w-xl mx-auto py-8">
        <div className="bg-white border border-slate-200 rounded-xl p-8">
          <div className="border-b border-slate-200 pb-5 mb-6">
            <p className="text-xs font-medium text-slate-500">
              {t(lang, `${bootstrap.branch.name_bn} · কাউন্টার ${activeDevice.device_code}`, `${bootstrap.branch.name_en} · Counter ${activeDevice.device_code}`)}
            </p>
            <h1 className="text-2xl font-bold text-slate-900 mt-1">
              {t(lang, 'নতুন শিফট শুরু করুন', 'Open Counter Shift')}
            </h1>
            <p className="text-sm text-slate-600 mt-1">
              {t(
                lang,
                `স্বাক্ষরিত স্টাফ: ${authUser.full_name_bn} — বিক্রি শুরু করার আগে ক্যাশ ড্রয়ারের প্রারম্ভিক টাকা দিন।`,
                `Signed in as ${authUser.full_name_en} — enter opening drawer float to begin billing.`
              )}
            </p>
          </div>

          {scanBanner && (
            <div className="mb-5 p-3.5 rounded-lg border border-red-200 bg-red-50 text-red-800 text-sm font-medium">
              {scanBanner.text}
            </div>
          )}

          <form onSubmit={handleOpenShift} className="space-y-5">
            <div>
              <label className="block text-sm font-semibold text-slate-800 mb-2">
                {t(lang, 'ওপেনিং ক্যাশ (ড্রয়ারে নগদ টাকা ৳)', 'Opening Cash Float (BDT)')}
              </label>
              <input
                type="number"
                step="0.01"
                min={0}
                value={openingCash}
                onChange={(e) => setOpeningCash(e.target.value)}
                className="w-full h-14 px-4 text-2xl font-bold font-mono-tabular border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-emerald-600"
                required
              />
              <button
                type="button"
                onClick={() => setShowOpeningDenom((v) => !v)}
                className="mt-2 text-xs font-medium text-slate-600 hover:text-slate-900 underline"
              >
                {t(lang, 'নোট গুনে বসান (ঐচ্ছিক)', 'Count BDT denominations (optional)')}
              </button>

              {showOpeningDenom && (
                <div className="mt-3 grid grid-cols-2 sm:grid-cols-4 gap-2 p-3 bg-slate-50 border border-slate-200 rounded-lg">
                  {BDT_DENOMINATIONS.map((d) => (
                    <div key={d} className="flex items-center justify-between gap-2 text-sm">
                      <span className="font-mono-tabular font-semibold text-slate-700">৳{d}</span>
                      <input
                        type="number"
                        min={0}
                        value={openingDenoms[String(d)] ?? ''}
                        placeholder="0"
                        onChange={(e) => {
                          const updated = { ...openingDenoms, [String(d)]: Number(e.target.value || 0) };
                          setOpeningDenoms(updated);
                          const total = BDT_DENOMINATIONS.reduce((s, val) => s + val * (updated[String(val)] ?? 0), 0);
                          setOpeningCash(String(total));
                        }}
                        className="w-16 h-9 px-2 text-right font-mono-tabular border border-slate-300 rounded bg-white"
                      />
                    </div>
                  ))}
                </div>
              )}
            </div>

            <div>
              <label className="block text-sm font-semibold text-slate-800 mb-2">
                {t(lang, 'শিফট নোট (ঐচ্ছিক)', 'Shift Note (Optional)')}
              </label>
              <input
                type="text"
                value={shiftNote}
                onChange={(e) => setShiftNote(e.target.value)}
                placeholder={t(lang, 'সকালের শিফট', 'Morning shift')}
                className="w-full h-12 px-4 text-base border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-emerald-600"
              />
            </div>

            <button
              type="submit"
              disabled={busy}
              className="w-full h-14 bg-emerald-700 hover:bg-emerald-800 text-white text-lg font-semibold rounded-lg transition-colors flex items-center justify-center gap-2 cursor-pointer"
            >
              <PlayCircle className="w-5 h-5" />
              {t(lang, 'শিফট শুরু করুন', 'Open Shift & Start Selling')}
            </button>
          </form>
        </div>
      </div>
    );
  }

  // =========================================================================
  // SCREEN 2: ZERO-CONFUSION POS BILLING COUNTER
  // =========================================================================
  return (
    <div className="space-y-4">
      {/* Top Counter Search & Shortcut Bar */}
      <div className="bg-white border border-slate-200 rounded-xl p-3 flex flex-wrap items-center gap-3">
        <form onSubmit={handleBarcodeOrSearchSubmit} className="flex-1 min-w-[280px] flex items-center gap-2">
          <div className="relative flex-1">
            <Search className="w-5 h-5 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2" />
            <input
              ref={searchInputRef}
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder={t(
                lang,
                'বারকোড স্ক্যান বা পণ্যের বাংলা/ইংরেজি নাম লিখুন... [F1]',
                'Scan barcode (incl. 2xxxxx weight) or search item... [F1]'
              )}
              className="w-full h-12 pl-11 pr-4 text-base border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-emerald-600"
            />
          </div>
          <button
            type="submit"
            className="h-12 px-4 bg-slate-900 hover:bg-slate-800 text-white text-sm font-semibold rounded-lg whitespace-nowrap shrink-0 cursor-pointer flex items-center gap-2"
          >
            <Barcode className="w-4 h-4" />
            {t(lang, 'স্ক্যান', 'Scan')}
          </button>
        </form>

        <button
          type="button"
          onClick={() => setShowCustomerModal(true)}
          className={`h-12 px-4 rounded-lg border text-sm font-semibold whitespace-nowrap shrink-0 flex items-center gap-2 cursor-pointer ${
            selectedCustomer
              ? 'bg-emerald-50 border-emerald-300 text-emerald-900'
              : 'bg-slate-50 border-slate-300 text-slate-800 hover:bg-slate-100'
          }`}
        >
          <Users className="w-4 h-4" />
          {selectedCustomer ? selectedCustomer.name : t(lang, 'গ্রাহক: ওয়াক-ইন [F4]', 'Customer: Walk-in [F4]')}
        </button>

        <button
          type="button"
          onClick={() => setShowCloseShift(true)}
          className="h-12 px-4 rounded-lg border border-red-300 bg-red-50 hover:bg-red-100 text-red-800 text-sm font-semibold whitespace-nowrap shrink-0 flex items-center gap-2 cursor-pointer"
        >
          <Lock className="w-4 h-4" />
          {t(lang, 'শিফট বন্ধ (Z-রিপোর্ট)', 'Close Shift')}
        </button>
      </div>

      {/* Scan Audio/Visual Feedback Banner */}
      {scanBanner && (
        <div
          className={`px-4 py-2.5 rounded-lg border text-sm font-medium flex items-center justify-between ${
            scanBanner.kind === 'success'
              ? 'bg-emerald-50 border-emerald-300 text-emerald-900'
              : scanBanner.kind === 'warning'
              ? 'bg-amber-50 border-amber-300 text-amber-900'
              : 'bg-red-50 border-red-300 text-red-900'
          }`}
        >
          <span>{scanBanner.text}</span>
          <button type="button" onClick={() => setScanBanner(null)} className="text-current opacity-70 hover:opacity-100">
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {/* Main Two-Column Counter Grid */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-start">
        {/* Left 7 Cols: Active Cart + Quick Touch Product Grid */}
        <div className="lg:col-span-7 space-y-4">
          {/* Active Cart Table */}
          <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
            <div className="px-4 py-3 border-b border-slate-200 flex items-center justify-between bg-slate-50">
              <div className="text-sm font-semibold text-slate-800">
                {t(lang, `চলমান বিল (${cart.length}টি পণ্য)`, `Active Cart (${cart.length} items)`)}
                {resumedSaleId && (
                  <span className="ml-2 text-amber-700 font-normal">· {t(lang, 'হোল্ড থেকে আনা', 'Resumed')}</span>
                )}
              </div>
              {cart.length > 0 && (
                <button
                  type="button"
                  onClick={() => {
                    setPinError('');
                    setPinInput('');
                    setPinModal({
                      open: true,
                      titleBn: 'চলমান কার্ট বাতিল করতে ম্যানেজার পিন দিন',
                      titleEn: 'Manager PIN required to clear/void active cart',
                      onSuccess: () => resetCart(),
                    });
                  }}
                  className="text-xs font-semibold text-red-700 hover:underline flex items-center gap-1 cursor-pointer"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                  {t(lang, 'কার্ট খালি করুন [F7]', 'Clear Cart [F7]')}
                </button>
              )}
            </div>

            {cart.length === 0 ? (
              <div className="py-12 px-6 text-center text-slate-500">
                <p className="text-base font-medium text-slate-700">
                  {t(lang, 'কার্ট খালি আছে', 'Cart is empty')}
                </p>
                <p className="text-sm mt-1">
                  {t(
                    lang,
                    'পণ্য যোগ করতে বারকোড স্ক্যান করুন অথবা নিচের পণ্য টাইলসে ক্লিক করুন।',
                    'Scan a barcode or tap any product tile below to start billing.'
                  )}
                </p>
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse">
                  <thead>
                    <tr className="border-b border-slate-200 text-xs font-semibold text-slate-500 bg-slate-50/50">
                      <th className="py-2.5 px-4">{t(lang, 'পণ্য', 'Item')}</th>
                      <th className="py-2.5 px-3 text-center">{t(lang, 'পরিমাণ', 'Qty')}</th>
                      <th className="py-2.5 px-3 text-right">{t(lang, 'দর (৳)', 'Rate')}</th>
                      <th className="py-2.5 px-4 text-right">{t(lang, 'মোট (৳)', 'Total')}</th>
                      <th className="py-2.5 px-2"></th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 text-base">
                    {cart.map((line, idx) => {
                      const computedLine = computedBill.lines[idx];
                      return (
                        <tr key={line.lineId} className="hover:bg-slate-50">
                          <td className="py-3 px-4">
                            <div className="font-semibold text-slate-900">
                              {lang === 'bn' ? line.nameBn : line.nameEn}
                            </div>
                            <div className="text-xs text-slate-500">
                              {line.sku} · VAT {Number(line.vatRate)}% {line.priceIncludesVat ? t(lang, '(অন্তর্ভুক্ত)', '(Incl.)') : '(Excl.)'}
                            </div>
                          </td>
                          <td className="py-3 px-3">
                            <div className="flex items-center justify-center gap-1.5">
                              <button
                                type="button"
                                onClick={() => {
                                  const next = new Decimal(line.quantity).sub(line.allowDecimal ? 0.5 : 1);
                                  if (next.lte(0)) {
                                    setCart((p) => p.filter((x) => x.lineId !== line.lineId));
                                  } else {
                                    setCart((p) =>
                                      p.map((x) =>
                                        x.lineId === line.lineId
                                          ? { ...x, quantity: next.toFixed(line.allowDecimal ? 3 : 0) }
                                          : x
                                      )
                                    );
                                  }
                                }}
                                className="w-10 h-10 rounded-lg border border-slate-300 bg-white hover:bg-slate-100 font-bold text-lg cursor-pointer"
                              >
                                −
                              </button>
                              <input
                                type="number"
                                step={line.allowDecimal ? '0.05' : '1'}
                                value={line.quantity}
                                onChange={(e) => {
                                  const val = e.target.value;
                                  setCart((p) =>
                                    p.map((x) => (x.lineId === line.lineId ? { ...x, quantity: val } : x))
                                  );
                                }}
                                className="w-20 h-10 text-center font-mono-tabular font-semibold border border-slate-300 rounded-lg"
                              />
                              <button
                                type="button"
                                onClick={() => {
                                  const next = new Decimal(line.quantity).add(line.allowDecimal ? 0.5 : 1);
                                  setCart((p) =>
                                    p.map((x) =>
                                      x.lineId === line.lineId
                                        ? { ...x, quantity: next.toFixed(line.allowDecimal ? 3 : 0) }
                                        : x
                                    )
                                  );
                                }}
                                className="w-10 h-10 rounded-lg border border-slate-300 bg-white hover:bg-slate-100 font-bold text-lg cursor-pointer"
                              >
                                +
                              </button>
                            </div>
                          </td>
                          <td className="py-3 px-3 text-right font-mono-tabular text-slate-700">
                            ৳{line.unitPrice}
                          </td>
                          <td className="py-3 px-4 text-right font-mono-tabular font-bold text-slate-900">
                            ৳{computedLine?.lineTotal ?? '0.00'}
                          </td>
                          <td className="py-3 px-2 text-right">
                            <button
                              type="button"
                              onClick={() => setCart((p) => p.filter((x) => x.lineId !== line.lineId))}
                              className="p-2 text-slate-400 hover:text-red-600 cursor-pointer"
                              aria-label="Remove"
                            >
                              <X className="w-4 h-4" />
                            </button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}

            {/* Quick Operation Shortcut Bar */}
            <div className="p-3 border-t border-slate-200 bg-slate-50 flex flex-wrap gap-2">
              <button
                type="button"
                disabled={cart.length === 0 || busy}
                onClick={() => handleSubmitSale('held')}
                className="h-12 px-4 rounded-lg border border-amber-300 bg-amber-50 hover:bg-amber-100 disabled:opacity-40 text-amber-900 text-sm font-semibold flex items-center gap-2 cursor-pointer"
              >
                <PauseCircle className="w-4 h-4" />
                {t(lang, 'হোল্ড [F2]', 'Hold [F2]')}
              </button>
              <button
                type="button"
                onClick={() => setShowHoldModal(true)}
                className="h-12 px-4 rounded-lg border border-slate-300 bg-white hover:bg-slate-100 text-slate-800 text-sm font-semibold flex items-center gap-2 cursor-pointer"
              >
                <RotateCcw className="w-4 h-4" />
                {t(lang, `রিজিউম (${bootstrap.heldSales.length}) [F3]`, `Resume (${bootstrap.heldSales.length}) [F3]`)}
              </button>
              <button
                type="button"
                onClick={() => setShowCashMoveModal(true)}
                className="h-12 px-4 rounded-lg border border-slate-300 bg-white hover:bg-slate-100 text-slate-800 text-sm font-semibold flex items-center gap-2 cursor-pointer"
              >
                <Wallet className="w-4 h-4" />
                {t(lang, 'জমা / খরচ [F5]', 'Cash In/Out [F5]')}
              </button>
              <button
                type="button"
                onClick={promptDiscountChange}
                className="h-12 px-4 rounded-lg border border-slate-300 bg-white hover:bg-slate-100 text-slate-800 text-sm font-semibold cursor-pointer"
              >
                {t(lang, 'ছাড় [F8]', 'Discount [F8]')}
              </button>
            </div>
          </div>

          {/* Quick-Tap Product Tiles (Touch-Friendly 48px+ targets) */}
          <div className="bg-white border border-slate-200 rounded-xl p-4">
            <div className="flex items-center justify-between mb-3">
              <h3 className="text-sm font-semibold text-slate-800">
                {t(lang, 'দ্রুত পণ্য বাটন (টাচ গ্রিড)', 'Quick Touch Product Grid')}
              </h3>
              <span className="text-xs text-slate-500">
                {t(lang, `${filteredProducts.length}টি পণ্য`, `${filteredProducts.length} items`)}
              </span>
            </div>
            <div className="grid grid-cols-2 sm:grid-cols-3 gap-2.5">
              {filteredProducts.map((p) => {
                const low = Number(p.stock_qty) <= Number(p.min_stock);
                return (
                  <button
                    key={p.variant_id}
                    type="button"
                    onClick={() => addProductToCart(p)}
                    className="text-left p-3 rounded-lg border border-slate-200 hover:border-emerald-600 hover:bg-emerald-50/40 transition-colors min-h-[76px] flex flex-col justify-between cursor-pointer"
                  >
                    <div className="text-sm font-semibold text-slate-900 line-clamp-2">
                      {lang === 'bn' ? p.name_bn : p.name_en}
                    </div>
                    <div className="flex items-center justify-between mt-2 text-xs">
                      <span className="font-mono-tabular font-bold text-slate-900 text-sm">৳{p.retail_price}</span>
                      <span className={`font-mono-tabular ${low ? 'text-amber-700 font-semibold' : 'text-slate-500'}`}>
                        {p.stock_qty} {p.unit_bn}
                      </span>
                    </div>
                  </button>
                );
              })}
            </div>
          </div>
        </div>

        {/* Right 5 Cols: Summary, Quick Cash Pills, Split Payment & Pay/Print */}
        <div className="lg:col-span-5 bg-white border border-slate-200 rounded-xl p-5 space-y-4">
          {/* Totals Box */}
          <div className="space-y-2 text-base border-b border-slate-200 pb-4">
            <div className="flex justify-between text-slate-600">
              <span>{t(lang, 'মোট মূল্য (Subtotal)', 'Subtotal')}</span>
              <span className="font-mono-tabular font-semibold">৳{computedBill.subtotal}</span>
            </div>
            <div className="flex justify-between text-slate-600">
              <span>{t(lang, 'ছাড় (Discount)', 'Discount')}</span>
              <span className="font-mono-tabular text-red-700">−৳{computedBill.discountTotal}</span>
            </div>
            <div className="flex justify-between text-sm text-slate-500">
              <span>{t(lang, 'অন্তর্ভুক্ত ভ্যাট ও সম্পূরক শুল্ক', 'Included VAT & SD')}</span>
              <span className="font-mono-tabular">৳{computedBill.vatTotal} / SD ৳{computedBill.sdTotal}</span>
            </div>
            <div className="flex justify-between text-sm text-slate-500">
              <span>{t(lang, 'রাউন্ডিং', 'Rounding')}</span>
              <span className="font-mono-tabular">৳{computedBill.rounding}</span>
            </div>
            <div className="pt-2 border-t border-slate-200 flex justify-between items-baseline">
              <span className="text-lg font-bold text-slate-900">{t(lang, 'সর্বমোট', 'Grand Total')}</span>
              <span className="text-3xl font-bold font-mono-tabular text-slate-900">৳{computedBill.grandTotal}</span>
            </div>
          </div>

          {/* Online-only Coupon */}
          <div className="flex items-center gap-2">
            <input
              type="text"
              value={couponCode}
              onChange={(e) => setCouponCode(e.target.value)}
              disabled={isOffline}
              placeholder={
                isOffline
                  ? t(lang, 'অফলাইনে কুপন বন্ধ', 'Coupons offline-disabled')
                  : t(lang, 'কুপন কোড (যেমন EID50 / VIP10)', 'Coupon code (e.g. EID50)')
              }
              className="flex-1 h-11 px-3 text-sm border border-slate-300 rounded-lg disabled:bg-slate-100"
            />
          </div>

          {/* Payment Method Segmented Controls */}
          <div>
            <div className="text-xs font-semibold text-slate-500 mb-2">
              {t(lang, 'পেমেন্ট মাধ্যম', 'Payment Method')}
            </div>
            <div className="grid grid-cols-3 sm:grid-cols-5 gap-1.5">
              {(
                [
                  { id: 'cash', bn: 'নগদ [F9]', en: 'Cash [F9]' },
                  { id: 'mfs', bn: 'বিকাশ/নগদ', en: 'bKash/Nagad' },
                  { id: 'card', bn: 'কার্ড', en: 'Card' },
                  { id: 'credit', bn: 'বাকি (Due)', en: 'Due (Baki)' },
                  { id: 'split', bn: 'স্প্লিট', en: 'Split' },
                ] as const
              ).map((pm) => (
                <button
                  key={pm.id}
                  type="button"
                  onClick={() => setPaymentMode(pm.id)}
                  className={`h-12 px-2 rounded-lg border text-xs font-semibold whitespace-nowrap cursor-pointer transition-colors ${
                    paymentMode === pm.id
                      ? pm.id === 'credit'
                        ? 'bg-red-700 border-red-700 text-white'
                        : 'bg-slate-900 border-slate-900 text-white'
                      : 'bg-white border-slate-300 text-slate-700 hover:bg-slate-50'
                  }`}
                >
                  {t(lang, pm.bn, pm.en)}
                </button>
              ))}
            </div>
          </div>

          {/* Quick-Tap BDT Cash Note Buttons + Tendered Input */}
          {(paymentMode === 'cash' || paymentMode === 'split') && (
            <div className="space-y-3 bg-slate-50 p-3.5 rounded-lg border border-slate-200">
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  onClick={() => setTenderedCash(computedBill.grandTotal)}
                  className="h-11 px-3 rounded-lg bg-emerald-700 hover:bg-emerald-800 text-white text-sm font-semibold cursor-pointer"
                >
                  {t(lang, `সমান ৳${computedBill.grandTotal}`, `Exact ৳${computedBill.grandTotal}`)}
                </button>
                {[100, 500, 1000, 2000].map((note) => (
                  <button
                    key={note}
                    type="button"
                    onClick={() => setTenderedCash(String(note))}
                    className="h-11 px-3 rounded-lg border border-slate-300 bg-white hover:bg-slate-100 text-slate-900 font-mono-tabular text-sm font-semibold cursor-pointer"
                  >
                    ৳{note}
                  </button>
                ))}
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-semibold text-slate-600 mb-1">
                    {t(lang, 'গৃহীত নগদ (Tendered)', 'Cash Tendered')}
                  </label>
                  <input
                    ref={tenderedInputRef}
                    type="number"
                    step="0.01"
                    value={tenderedCash}
                    onChange={(e) => setTenderedCash(e.target.value)}
                    placeholder={computedBill.grandTotal}
                    className="w-full h-12 px-3 text-xl font-bold font-mono-tabular border border-slate-300 rounded-lg bg-white"
                  />
                </div>
                <div>
                  <label className="block text-xs font-semibold text-slate-600 mb-1">
                    {t(lang, 'ফেরত টাকা (Change)', 'Change Due')}
                  </label>
                  <div className="w-full h-12 px-3 flex items-center text-xl font-bold font-mono-tabular bg-emerald-50 border border-emerald-200 rounded-lg text-emerald-800">
                    ৳{cashChangeDisplay}
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* MFS Input */}
          {(paymentMode === 'mfs' || paymentMode === 'split') && (
            <div className="p-3 bg-slate-50 border border-slate-200 rounded-lg space-y-2">
              <div className="flex items-center gap-2">
                <Smartphone className="w-4 h-4 text-slate-600" />
                <select
                  value={mfsMethod}
                  onChange={(e) => setMfsMethod(e.target.value as 'BKASH' | 'NAGAD')}
                  className="h-10 px-2 border border-slate-300 rounded bg-white text-sm font-semibold"
                >
                  <option value="BKASH">bKash Merchant</option>
                  <option value="NAGAD">Nagad Merchant</option>
                </select>
                {paymentMode === 'split' && (
                  <input
                    type="number"
                    placeholder="MFS ৳"
                    value={mfsAmount}
                    onChange={(e) => setMfsAmount(e.target.value)}
                    className="w-28 h-10 px-2 font-mono-tabular border border-slate-300 rounded bg-white text-sm"
                  />
                )}
                <input
                  type="text"
                  placeholder="TrxID (e.g. 9K8L7M)"
                  value={mfsRef}
                  onChange={(e) => setMfsRef(e.target.value)}
                  className="flex-1 h-10 px-2.5 border border-slate-300 rounded bg-white text-sm font-mono-tabular"
                />
              </div>
            </div>
          )}

          {/* Card Input */}
          {(paymentMode === 'card' || paymentMode === 'split') && (
            <div className="p-3 bg-slate-50 border border-slate-200 rounded-lg flex items-center gap-2">
              <CreditCard className="w-4 h-4 text-slate-600" />
              {paymentMode === 'split' && (
                <input
                  type="number"
                  placeholder="Card ৳"
                  value={cardAmount}
                  onChange={(e) => setCardAmount(e.target.value)}
                  className="w-28 h-10 px-2 font-mono-tabular border border-slate-300 rounded bg-white text-sm"
                />
              )}
              <input
                type="text"
                placeholder={t(lang, 'কার্ড অনুমোদন নং / শেষ ৪ অঙ্ক', 'Card Auth / Last 4 digits')}
                value={cardRef}
                onChange={(e) => setCardRef(e.target.value)}
                className="flex-1 h-10 px-2.5 border border-slate-300 rounded bg-white text-sm font-mono-tabular"
              />
            </div>
          )}

          {/* Split Due Input */}
          {paymentMode === 'split' && (
            <div className="p-3 bg-red-50 border border-red-200 rounded-lg flex items-center justify-between gap-3">
              <span className="text-sm font-semibold text-red-900">{t(lang, 'বাকি (Due) অংশ:', 'Due (Baki) Portion:')}</span>
              <input
                type="number"
                placeholder="0.00"
                value={dueAmountSplit}
                onChange={(e) => setDueAmountSplit(e.target.value)}
                className="w-32 h-10 px-2.5 font-mono-tabular border border-red-300 rounded bg-white text-sm"
              />
            </div>
          )}

          {paymentMode === 'credit' && (
            <div className="p-3 bg-red-50 border border-red-200 rounded-lg text-sm text-red-900 font-medium">
              {selectedCustomer
                ? t(
                    lang,
                    `গ্রাহক: ${selectedCustomer.name} · বর্তমান বাকি: ৳${selectedCustomer.due_balance}`,
                    `Customer: ${selectedCustomer.name} · Current Due: ৳${selectedCustomer.due_balance}`
                  )
                : t(lang, 'সতর্কতা: বাকির জন্য গ্রাহক নির্বাচন করুন [F4]', 'Warning: Select a customer for Baki [F4]')}
            </div>
          )}

          {/* Pay & Print Primary CTA */}
          <button
            type="button"
            disabled={cart.length === 0 || busy || grandTotalNum < 0}
            onClick={() => handleSubmitSale('completed')}
            className="w-full h-14 bg-emerald-700 hover:bg-emerald-800 disabled:bg-slate-300 text-white text-lg font-bold rounded-xl transition-colors flex items-center justify-center gap-2.5 cursor-pointer"
          >
            <Printer className="w-5 h-5" />
            {t(lang, 'বিক্রি ও থার্মাল প্রিন্ট [F12]', 'Pay & Print Receipt [F12]')}
          </button>
        </div>
      </div>

      {/* =================================================================== */}
      {/* MODAL: INLINE MANAGER PIN OVERRIDE                                  */}
      {/* =================================================================== */}
      {pinModal.open && (
        <div className="fixed inset-0 bg-slate-900/50 z-50 flex items-center justify-center p-4">
          <div className="bg-white border border-slate-200 rounded-xl max-w-md w-full p-6 space-y-4">
            <div className="flex items-start justify-between">
              <div className="flex items-center gap-2.5 text-amber-800">
                <ShieldAlert className="w-5 h-5 shrink-0" />
                <h3 className="text-lg font-bold">{t(lang, 'ম্যানেজার অনুমোদন প্রয়োজন', 'Manager PIN Override')}</h3>
              </div>
              <button onClick={() => setPinModal((p) => ({ ...p, open: false }))} className="text-slate-400 hover:text-slate-700">
                <X className="w-5 h-5" />
              </button>
            </div>
            <p className="text-sm text-slate-700">{t(lang, pinModal.titleBn, pinModal.titleEn)}</p>
            {pinError && <p className="text-sm font-semibold text-red-700 bg-red-50 p-2 rounded">{pinError}</p>}
            <form onSubmit={handleVerifyManagerPin} className="space-y-4">
              <input
                type="password"
                inputMode="numeric"
                autoFocus
                maxLength={6}
                value={pinInput}
                onChange={(e) => setPinInput(e.target.value)}
                placeholder="••••"
                className="w-full h-12 px-4 text-xl font-mono-tabular tracking-widest border border-slate-300 rounded-lg"
                required
              />
              <div className="flex gap-2 justify-end">
                <button
                  type="button"
                  onClick={() => setPinModal((p) => ({ ...p, open: false }))}
                  className="h-11 px-4 rounded-lg border border-slate-300 text-sm font-semibold"
                >
                  {t(lang, 'বাতিল', 'Cancel')}
                </button>
                <button
                  type="submit"
                  className="h-11 px-5 rounded-lg bg-slate-900 text-white text-sm font-semibold cursor-pointer"
                >
                  {t(lang, 'অনুমোদন দিন', 'Approve Override')}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* =================================================================== */}
      {/* MODAL: HOLD BILLS RESUME [F3]                                       */}
      {/* =================================================================== */}
      {showHoldModal && (
        <div className="fixed inset-0 bg-slate-900/50 z-50 flex items-center justify-center p-4">
          <div className="bg-white border border-slate-200 rounded-xl max-w-lg w-full p-6 space-y-4">
            <div className="flex items-center justify-between border-b border-slate-200 pb-3">
              <h3 className="text-lg font-bold text-slate-900">{t(lang, 'হোল্ড করা বিলসমূহ', 'Held Bills')}</h3>
              <button onClick={() => setShowHoldModal(false)}><X className="w-5 h-5" /></button>
            </div>
            {bootstrap.heldSales.length === 0 ? (
              <p className="text-sm text-slate-500 py-6 text-center">{t(lang, 'কোনো হোল্ড বিল নেই', 'No held bills')}</p>
            ) : (
              <div className="space-y-2 max-h-80 overflow-y-auto">
                {bootstrap.heldSales.map((s) => (
                  <div key={s.id} className="p-3 border border-slate-200 rounded-lg flex items-center justify-between">
                    <div>
                      <div className="font-mono-tabular font-bold text-sm text-slate-900">{s.invoice_no}</div>
                      <div className="text-xs text-slate-500">
                        {s.items.length} items · ৳{s.grand_total}
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => handleResumeHeldSale(s)}
                      className="h-10 px-4 rounded-lg bg-emerald-700 text-white text-sm font-semibold cursor-pointer"
                    >
                      {t(lang, 'রিজিউম', 'Resume')}
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      {/* =================================================================== */}
      {/* MODAL: CUSTOMER SELECT & QUICK E.164 REGISTER [F4]                  */}
      {/* =================================================================== */}
      {showCustomerModal && (
        <div className="fixed inset-0 bg-slate-900/50 z-50 flex items-center justify-center p-4">
          <div className="bg-white border border-slate-200 rounded-xl max-w-lg w-full p-6 space-y-4">
            <div className="flex items-center justify-between border-b border-slate-200 pb-3">
              <h3 className="text-lg font-bold text-slate-900">{t(lang, 'গ্রাহক নির্বাচন / নতুন যোগ', 'Select or Add Customer')}</h3>
              <button onClick={() => setShowCustomerModal(false)}><X className="w-5 h-5" /></button>
            </div>
            <div className="space-y-2 max-h-60 overflow-y-auto">
              <button
                type="button"
                onClick={() => {
                  setSelectedCustomerId(null);
                  setShowCustomerModal(false);
                }}
                className="w-full text-left p-3 rounded-lg border border-slate-200 hover:bg-slate-50 text-sm font-semibold"
              >
                {t(lang, 'ওয়াক-ইন ক্রেতা (নাম ছাড়া)', 'Walk-in Customer (No profile)')}
              </button>
              {bootstrap.customers.map((c) => (
                <button
                  key={c.id}
                  type="button"
                  onClick={() => {
                    setSelectedCustomerId(c.id);
                    setShowCustomerModal(false);
                  }}
                  className="w-full text-left p-3 rounded-lg border border-slate-200 hover:bg-emerald-50 flex items-center justify-between cursor-pointer"
                >
                  <div>
                    <div className="font-semibold text-sm text-slate-900">{c.name}</div>
                    <div className="text-xs font-mono-tabular text-slate-500">{c.mobile ?? 'No Phone'} · {c.customer_code}</div>
                  </div>
                  <div className="text-right text-xs font-mono-tabular">
                    <div className={Number(c.due_balance) > 0 ? 'text-red-700 font-bold' : 'text-slate-500'}>
                      {t(lang, 'বাকি:', 'Due:')} ৳{c.due_balance}
                    </div>
                    <div className="text-emerald-700">{c.loyalty_points} pts</div>
                  </div>
                </button>
              ))}
            </div>

            <form
              onSubmit={async (e) => {
                e.preventDefault();
                try {
                  const res = await apiFetch('/api/v1/customers', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ name: newCustName, mobile: newCustPhone }),
                  });
                  const json = await res.json();
                  if (!res.ok) throw new Error(json.error);
                  setSelectedCustomerId(json.customer.id);
                  setNewCustName('');
                  setNewCustPhone('');
                  setShowCustomerModal(false);
                  await onRefresh();
                } catch (err) {
                  setScanBanner({ kind: 'error', text: (err as Error).message });
                }
              }}
              className="pt-3 border-t border-slate-200 space-y-2"
            >
              <div className="text-xs font-semibold text-slate-600 flex items-center gap-1.5">
                <UserPlus className="w-3.5 h-3.5" />
                {t(lang, 'নতুন গ্রাহক (মোবাইল +880 ফরম্যাটে স্বয়ংক্রিয় সেভ হবে)', 'Quick Add Customer (Auto E.164 +880)')}
              </div>
              <div className="grid grid-cols-2 gap-2">
                <input
                  type="text"
                  required
                  value={newCustName}
                  onChange={(e) => setNewCustName(e.target.value)}
                  placeholder={t(lang, 'গ্রাহকের নাম', 'Customer name')}
                  className="h-10 px-3 border border-slate-300 rounded-lg text-sm"
                />
                <input
                  type="text"
                  required
                  value={newCustPhone}
                  onChange={(e) => setNewCustPhone(e.target.value)}
                  placeholder="017XXXXXXXX"
                  className="h-10 px-3 border border-slate-300 rounded-lg text-sm font-mono-tabular"
                />
              </div>
              <button type="submit" className="w-full h-10 bg-slate-900 text-white text-sm font-semibold rounded-lg cursor-pointer">
                {t(lang, 'গ্রাহক সেভ ও নির্বাচন করুন', 'Save & Attach Customer')}
              </button>
            </form>
          </div>
        </div>
      )}

      {/* =================================================================== */}
      {/* MODAL: CASH IN / OUT [F5]                                           */}
      {/* =================================================================== */}
      {showCashMoveModal && (
        <div className="fixed inset-0 bg-slate-900/50 z-50 flex items-center justify-center p-4">
          <div className="bg-white border border-slate-200 rounded-xl max-w-md w-full p-6 space-y-4">
            <div className="flex items-center justify-between border-b border-slate-200 pb-3">
              <h3 className="text-lg font-bold text-slate-900">{t(lang, 'ড্রয়ার জমা / খরচ', 'Drawer Cash In / Out')}</h3>
              <button onClick={() => setShowCashMoveModal(false)}><X className="w-5 h-5" /></button>
            </div>
            <form
              onSubmit={async (e) => {
                e.preventDefault();
                await apiFetch('/api/v1/shifts/cash-movement', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({
                    shiftId: bootstrap.activeShift!.id,
                    type: cashMoveType,
                    amount: cashMoveAmount,
                    reason: cashMoveReason,
                  }),
                });
                setCashMoveAmount('');
                setCashMoveReason('');
                setShowCashMoveModal(false);
                setScanBanner({ kind: 'success', text: t(lang, 'ক্যাশ এন্ট্রি সংরক্ষিত হয়েছে', 'Cash movement recorded') });
              }}
              className="space-y-3"
            >
              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  onClick={() => setCashMoveType('in')}
                  className={`h-11 rounded-lg border text-sm font-semibold ${cashMoveType === 'in' ? 'bg-emerald-700 text-white border-emerald-700' : 'bg-white border-slate-300'}`}
                >
                  {t(lang, 'জমা (Cash In)', 'Cash In')}
                </button>
                <button
                  type="button"
                  onClick={() => setCashMoveType('out')}
                  className={`h-11 rounded-lg border text-sm font-semibold ${cashMoveType === 'out' ? 'bg-amber-700 text-white border-amber-700' : 'bg-white border-slate-300'}`}
                >
                  {t(lang, 'খরচ (Cash Out)', 'Cash Out')}
                </button>
              </div>
              <input
                type="number"
                required
                step="0.01"
                value={cashMoveAmount}
                onChange={(e) => setCashMoveAmount(e.target.value)}
                placeholder={t(lang, 'টাকার পরিমাণ (৳)', 'Amount (BDT)')}
                className="w-full h-11 px-3 border border-slate-300 rounded-lg font-mono-tabular"
              />
              <input
                type="text"
                required
                value={cashMoveReason}
                onChange={(e) => setCashMoveReason(e.target.value)}
                placeholder={t(lang, 'কারণ (যেমন: চা-নাস্তা, ক্যাশ রিফিল)', 'Reason (e.g., Tea/Snacks, Float top-up)')}
                className="w-full h-11 px-3 border border-slate-300 rounded-lg"
              />
              <button type="submit" className="w-full h-11 bg-slate-900 text-white font-semibold rounded-lg cursor-pointer">
                {t(lang, 'এন্ট্রি সেভ করুন', 'Save Cash Movement')}
              </button>
            </form>
          </div>
        </div>
      )}

      {/* =================================================================== */}
      {/* MODAL: BILL DISCOUNT [F8]                                           */}
      {/* =================================================================== */}
      {showDiscountModal && (
        <div className="fixed inset-0 bg-slate-900/50 z-50 flex items-center justify-center p-4">
          <div className="bg-white border border-slate-200 rounded-xl max-w-sm w-full p-6 space-y-4">
            <div className="flex items-center justify-between border-b border-slate-200 pb-3">
              <h3 className="text-lg font-bold text-slate-900">{t(lang, 'বিল ছাড় [F8]', 'Bill Discount [F8]')}</h3>
              <button onClick={() => setShowDiscountModal(false)}><X className="w-5 h-5" /></button>
            </div>
            <form onSubmit={applyBillDiscountDraft} className="space-y-3">
              <p className="text-xs text-slate-500">
                {t(
                  lang,
                  'ক্যাশিয়ার সর্বোচ্চ ৫% ছাড় দিতে পারবেন; ৫%-এর বেশি ছাড়ের জন্য ম্যানেজার অনুমোদন লাগবে।',
                  'Cashier limit is 5%; discounts >5% trigger an inline Manager PIN override.'
                )}
              </p>
              <input
                type="number"
                step="0.01"
                min={0}
                autoFocus
                value={discountDraft}
                onChange={(e) => setDiscountDraft(e.target.value)}
                className="w-full h-12 px-3 border border-slate-300 rounded-lg font-mono-tabular text-xl font-bold"
              />
              <div className="flex gap-2 justify-end">
                <button
                  type="button"
                  onClick={() => setShowDiscountModal(false)}
                  className="h-10 px-4 rounded-lg border border-slate-300 text-sm font-semibold"
                >
                  {t(lang, 'বাতিল', 'Cancel')}
                </button>
                <button
                  type="submit"
                  className="h-10 px-5 rounded-lg bg-slate-900 text-white text-sm font-semibold cursor-pointer"
                >
                  {t(lang, 'ছাড় প্রয়োগ করুন', 'Apply Discount')}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* =================================================================== */}
      {/* SCREEN 3 MODAL: BLIND SHIFT CLOSE & Z-REPORT                        */}
      {/* =================================================================== */}
      {showCloseShift && (
        <div className="fixed inset-0 bg-slate-900/50 z-50 flex items-center justify-center p-4 overflow-y-auto">
          <div className="bg-white border border-slate-200 rounded-xl max-w-2xl w-full p-6 space-y-5">
            <div className="flex items-center justify-between border-b border-slate-200 pb-3">
              <div>
                <h3 className="text-xl font-bold text-slate-900">
                  {t(lang, 'ব্লাইন্ড শিফট ক্লোজ (নগদ গণনা)', 'Blind Shift Close & Z-Report')}
                </h3>
                <p className="text-xs text-slate-500">
                  {t(lang, 'প্রথমে ড্রয়ারের নোট গুনুন — নিশ্চিত করার পর প্রত্যাশিত হিসাব দেখাবে।', 'Count physical drawer notes first — expected cash reveals only after submission.')}
                </p>
              </div>
              <button
                onClick={() => {
                  setShowCloseShift(false);
                  setCloseReport(null);
                }}
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            {!closeReport ? (
              <div className="space-y-4">
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                  {BDT_DENOMINATIONS.map((d) => (
                    <div key={d} className="p-2.5 bg-slate-50 border border-slate-200 rounded-lg">
                      <div className="text-xs font-mono-tabular font-semibold text-slate-600">৳{d}</div>
                      <input
                        type="number"
                        min={0}
                        value={closeDenoms[String(d)] ?? ''}
                        placeholder="0"
                        onChange={(e) => setCloseDenoms((prev) => ({ ...prev, [String(d)]: Number(e.target.value || 0) }))}
                        className="w-full mt-1 h-10 px-2 text-right font-mono-tabular font-bold border border-slate-300 rounded bg-white"
                      />
                    </div>
                  ))}
                  <div className="p-2.5 bg-slate-50 border border-slate-200 rounded-lg">
                    <div className="text-xs font-semibold text-slate-600">{t(lang, 'খুচরা (৳)', 'Coins / Other')}</div>
                    <input
                      type="number"
                      min={0}
                      value={closeCoins}
                      onChange={(e) => setCloseCoins(e.target.value)}
                      className="w-full mt-1 h-10 px-2 text-right font-mono-tabular font-bold border border-slate-300 rounded bg-white"
                    />
                  </div>
                </div>

                <div className="p-4 bg-slate-900 text-white rounded-lg flex items-center justify-between">
                  <span className="text-sm font-semibold">{t(lang, 'মোট গণনাকৃত নগদ (Actual Cash):', 'Total Counted Cash:')}</span>
                  <span className="text-2xl font-bold font-mono-tabular">৳{closeTotalActual}</span>
                </div>

                <button
                  type="button"
                  disabled={busy}
                  onClick={handleBlindShiftClose}
                  className="w-full h-12 bg-red-700 hover:bg-red-800 text-white font-bold rounded-lg cursor-pointer"
                >
                  {t(lang, 'নগদ গণনা নিশ্চিত করুন ও Z-রিপোর্ট দেখুন', 'Lock Count & Reveal Z-Report')}
                </button>
              </div>
            ) : (
              <div className="space-y-4">
                <div className="grid grid-cols-2 gap-3 text-sm bg-slate-50 p-4 rounded-lg border border-slate-200">
                  <div>{t(lang, 'ওপেনিং ক্যাশ', 'Opening Float')}</div>
                  <div className="text-right font-mono-tabular font-semibold">৳{closeReport.openingCash}</div>
                  <div>{t(lang, 'নগদ বিক্রি (+)', 'Cash Sales (+)')}</div>
                  <div className="text-right font-mono-tabular font-semibold">৳{closeReport.cashSales}</div>
                  <div>{t(lang, 'নগদে বাকি আদায় (+)', 'Cash Collections (+)')}</div>
                  <div className="text-right font-mono-tabular font-semibold">৳{closeReport.cashCollections}</div>
                  <div>{t(lang, 'ক্যাশ ইন (+) / আউট (−)', 'Cash In (+) / Out (−)')}</div>
                  <div className="text-right font-mono-tabular">৳{closeReport.cashIn} / −৳{closeReport.cashOut}</div>
                  <div>{t(lang, 'নগদ ফেরত (−)', 'Cash Refunds (−)')}</div>
                  <div className="text-right font-mono-tabular">−৳{closeReport.cashRefunds}</div>
                  <div className="border-t border-slate-300 pt-2 font-bold">{t(lang, 'প্রত্যাশিত নগদ', 'Expected Cash')}</div>
                  <div className="border-t border-slate-300 pt-2 text-right font-mono-tabular font-bold">৳{closeReport.expectedCash}</div>
                  <div className="font-bold">{t(lang, 'গণনাকৃত নগদ', 'Counted Actual Cash')}</div>
                  <div className="text-right font-mono-tabular font-bold">৳{closeReport.actualCash}</div>
                  <div className="font-bold">{t(lang, 'পার্থক্য (Variance)', 'Variance')}</div>
                  <div className={`text-right font-mono-tabular font-bold ${Number(closeReport.variance) === 0 ? 'text-emerald-700' : 'text-red-700'}`}>
                    ৳{closeReport.variance}
                  </div>
                </div>
                <div className="text-xs text-slate-500 flex justify-between">
                  <span>MFS (bKash/Nagad): ৳{closeReport.mfsTotal}</span>
                  <span>Card: ৳{closeReport.cardTotal}</span>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    setShowCloseShift(false);
                    setCloseReport(null);
                  }}
                  className="w-full h-11 bg-slate-900 text-white font-semibold rounded-lg cursor-pointer"
                >
                  {t(lang, 'সম্পন্ন', 'Done')}
                </button>
              </div>
            )}
          </div>
        </div>
      )}

      {/* =================================================================== */}
      {/* MODAL: 58mm / 80mm BANGLA THERMAL BITMAP RECEIPT PREVIEW            */}
      {/* =================================================================== */}
      {receiptModal.open && receiptModal.result && (
        <div className="fixed inset-0 bg-slate-900/60 z-50 flex items-center justify-center p-4 overflow-y-auto">
          <div className="bg-white border border-slate-200 rounded-xl max-w-2xl w-full p-6 space-y-4">
            <div className="flex items-center justify-between border-b border-slate-200 pb-3">
              <div>
                <h3 className="text-lg font-bold text-slate-900 flex items-center gap-2">
                  <CheckCircle2 className="w-5 h-5 text-emerald-700" />
                  {t(lang, 'বাংলা থার্মাল রিসিদ প্রিভিউ (ESC/POS বিটম্যাপ)', 'Bangla Thermal Receipt (ESC/POS Raster Bitmap)')}
                </h3>
                <p className="text-xs text-slate-500 font-mono-tabular">
                  {receiptModal.result.widthDots}×{receiptModal.result.heightDots}px · Render: {receiptModal.result.renderTimeMs}ms · Est. BLE Print: {receiptModal.result.estimatedBlePrintTimeMs}ms (&lt;3000ms SLA)
                </p>
              </div>
              <button onClick={() => setReceiptModal((p) => ({ ...p, open: false }))}><X className="w-5 h-5" /></button>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-4 items-start">
              <div className="bg-slate-100 p-4 rounded-lg border border-slate-200 flex justify-center max-h-[420px] overflow-y-auto">
                <img
                  src={receiptModal.result.previewDataUrl}
                  alt="Bangla Thermal Receipt Bitmap"
                  className="border border-slate-300 bg-white shadow-sm"
                />
              </div>
              <div className="space-y-3 text-sm">
                <div className="flex gap-2">
                  <button
                    type="button"
                    onClick={() => {
                      if (!receiptModal.lastReceiptInput) return;
                      const nextInput = { ...receiptModal.lastReceiptInput, paperWidthMm: 58 as const };
                      setReceiptModal((p) => ({ ...p, paperWidth: 58, result: renderBanglaThermalBitmap(nextInput), lastReceiptInput: nextInput }));
                    }}
                    className={`flex-1 h-10 rounded-lg border font-semibold ${receiptModal.paperWidth === 58 ? 'bg-slate-900 text-white' : 'bg-white border-slate-300'}`}
                  >
                    58mm (384 dots)
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      if (!receiptModal.lastReceiptInput) return;
                      const nextInput = { ...receiptModal.lastReceiptInput, paperWidthMm: 80 as const };
                      setReceiptModal((p) => ({ ...p, paperWidth: 80, result: renderBanglaThermalBitmap(nextInput), lastReceiptInput: nextInput }));
                    }}
                    className={`flex-1 h-10 rounded-lg border font-semibold ${receiptModal.paperWidth === 80 ? 'bg-slate-900 text-white' : 'bg-white border-slate-300'}`}
                  >
                    80mm (576 dots)
                  </button>
                </div>
                <div className="p-3 bg-slate-50 border border-slate-200 rounded-lg">
                  <div className="text-xs font-semibold text-slate-600 mb-1">ESC/POS GS v 0 Raster Header + Payload</div>
                  <div className="font-mono-tabular text-xs text-slate-700 break-all">
                    {receiptModal.result.hexPreview} ... ({receiptModal.result.rasterBytes.length.toLocaleString()} bytes)
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => window.print()}
                  className="w-full h-11 bg-emerald-700 hover:bg-emerald-800 text-white font-semibold rounded-lg flex items-center justify-center gap-2 cursor-pointer"
                >
                  <Printer className="w-4 h-4" />
                  {t(lang, 'প্রিন্টারে পাঠান', 'Send to Printer')}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
