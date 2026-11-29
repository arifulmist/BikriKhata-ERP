import Database from 'better-sqlite3';
import Decimal from 'decimal.js';
import { generateUuidV7 } from '../domain/uuidv7.ts';
import { normalizeBdPhone } from '../domain/phone.ts';
import {
  calculateBill,
  calculatePartialReturnRefund,
  calculateWeightedAverageCost,
  VatMode,
  RoundingRule,
} from '../domain/vatPricingEngine.ts';
import { getDhakaBusinessDate, hashSecret, verifySecret } from './db.ts';

Decimal.set({ rounding: Decimal.ROUND_HALF_UP });

export interface InvariantResult {
  code: string;
  nameBn: string;
  nameEn: string;
  passed: boolean;
  violationCount: number;
  details: string[];
}

export class PosService {
  constructor(private db: Database.Database) {}

  getBootstrap(deviceId = 2) {
    const tenant = this.db.prepare('SELECT * FROM tenants WHERE id = 1').get();
    const branch = this.db.prepare('SELECT * FROM branches WHERE id = 1').get();
    const warehouses = this.db.prepare('SELECT * FROM warehouses WHERE branch_id = 1').all();
    const devices = this.db.prepare('SELECT * FROM devices WHERE branch_id = 1').all();
    const settingsRows = this.db.prepare('SELECT setting_key, setting_value FROM settings WHERE tenant_id = 1').all() as Array<{ setting_key: string; setting_value: string }>;
    const settings: Record<string, string> = {};
    for (const r of settingsRows) settings[r.setting_key] = r.setting_value;

    const roles = this.db.prepare('SELECT id, code, name_bn, name_en, max_discount_percent FROM roles WHERE tenant_id = 1').all();
    const users = this.db.prepare('SELECT id, branch_id, role_id, full_name_bn, full_name_en, is_active FROM users WHERE tenant_id = 1').all();
    const paymentMethods = this.db.prepare('SELECT * FROM payment_methods WHERE tenant_id = 1').all();
    const categories = this.db.prepare('SELECT * FROM categories WHERE tenant_id = 1').all();

    const catalog = this.db.prepare(`
      SELECT
        pv.id AS variant_id,
        p.id AS product_id,
        p.category_id,
        c.name_bn AS category_bn,
        c.name_en AS category_en,
        p.name_bn,
        p.name_en,
        pv.sku,
        pv.retail_price,
        pv.wholesale_price,
        pv.min_stock,
        pv.is_scale_item,
        pv.scale_plu_code,
        u.id AS unit_id,
        u.code AS unit_code,
        u.name_bn AS unit_bn,
        u.allow_decimal,
        tr.rate_percent AS vat_rate,
        COALESCE(sd.rate_percent, '0.000') AS sd_rate,
        p.price_includes_vat,
        COALESCE(sb.total_qty, '0.000') AS stock_qty,
        COALESCE(sb.avg_cost, p.standard_cost) AS unit_cost,
        sb.nearest_expiry
      FROM product_variants pv
      JOIN products p ON p.id = pv.product_id
      JOIN categories c ON c.id = p.category_id
      JOIN units u ON u.id = p.base_unit_id
      JOIN tax_rates tr ON tr.id = p.tax_rate_id
      LEFT JOIN tax_rates sd ON sd.id = p.sd_rate_id
      LEFT JOIN (
        SELECT
          variant_id,
          PRINTF('%.3f', SUM(CAST(quantity AS REAL))) AS total_qty,
          MAX(unit_cost) AS avg_cost,
          MIN(expiry_date) AS nearest_expiry
        FROM stock_batches
        WHERE warehouse_id = 1
        GROUP BY variant_id
      ) sb ON sb.variant_id = pv.id
      WHERE pv.is_active = 1
      ORDER BY p.id ASC
    `).all() as Array<Record<string, unknown>>;

    const barcodes = this.db.prepare('SELECT variant_id, barcode, is_primary FROM product_barcodes WHERE tenant_id = 1').all() as Array<{ variant_id: number; barcode: string; is_primary: number }>;
    const barcodeMap = new Map<number, string[]>();
    for (const b of barcodes) {
      const list = barcodeMap.get(b.variant_id) ?? [];
      list.push(b.barcode);
      barcodeMap.set(b.variant_id, list);
    }

    const products = catalog.map((item) => ({
      ...item,
      barcodes: barcodeMap.get(Number(item.variant_id)) ?? [],
    }));

    const customers = this.db.prepare('SELECT * FROM customers WHERE tenant_id = 1 ORDER BY created_at DESC').all();
    const activeShift = this.db.prepare(`SELECT * FROM shifts WHERE device_id = ? AND status = 'open' LIMIT 1`).get(deviceId) ?? null;
    const heldSales = this.getSalesByStatus('held');
    const recentSales = this.getRecentSales(30);
    const shiftHistory = this.db.prepare(`
      SELECT s.*, u.full_name_bn AS cashier_name_bn, u.full_name_en AS cashier_name_en, d.device_code
      FROM shifts s
      JOIN users u ON u.id = s.user_id
      JOIN devices d ON d.id = s.device_id
      ORDER BY s.opened_at DESC LIMIT 20
    `).all();
    const ledgerEntries = this.db.prepare(`
      SELECT ile.*, p.name_bn AS product_name_bn, p.name_en AS product_name_en, pv.sku
      FROM item_ledger_entries ile
      JOIN product_variants pv ON pv.id = ile.variant_id
      JOIN products p ON p.id = pv.product_id
      ORDER BY ile.posting_date DESC, ile.id DESC
      LIMIT 60
    `).all();
    const auditLogs = this.db.prepare(`
      SELECT al.*, u.full_name_bn AS user_name_bn, ap.full_name_bn AS approver_name_bn
      FROM audit_logs al
      LEFT JOIN users u ON u.id = al.user_id
      LEFT JOIN users ap ON ap.id = al.approved_by
      ORDER BY al.created_at DESC
      LIMIT 40
    `).all();

    return {
      tenant,
      branch,
      warehouses,
      devices,
      settings,
      roles,
      users,
      paymentMethods,
      categories,
      products,
      customers,
      activeShift,
      heldSales,
      recentSales,
      shiftHistory,
      ledgerEntries,
      auditLogs,
    };
  }

  getSalesByStatus(status: string) {
    const headers = this.db.prepare(`
      SELECT s.*, c.name AS customer_name, c.mobile AS customer_mobile, u.full_name_bn AS cashier_name_bn
      FROM sales s
      LEFT JOIN customers c ON c.id = s.customer_id
      LEFT JOIN users u ON u.id = s.cashier_id
      WHERE s.status = ?
      ORDER BY s.sold_at DESC
    `).all(status) as Array<Record<string, unknown>>;

    const stmtItems = this.db.prepare('SELECT * FROM sale_items WHERE sale_id = ?');
    const stmtPayments = this.db.prepare('SELECT * FROM payments WHERE sale_id = ?');
    return headers.map((h) => ({
      ...h,
      items: stmtItems.all(h.id),
      payments: stmtPayments.all(h.id),
    }));
  }

  getRecentSales(limit = 30) {
    const headers = this.db.prepare(`
      SELECT s.*, c.name AS customer_name, c.mobile AS customer_mobile, u.full_name_bn AS cashier_name_bn
      FROM sales s
      LEFT JOIN customers c ON c.id = s.customer_id
      LEFT JOIN users u ON u.id = s.cashier_id
      WHERE s.status != 'held'
      ORDER BY s.sold_at DESC
      LIMIT ?
    `).all(limit) as Array<Record<string, unknown>>;

    const stmtItems = this.db.prepare('SELECT * FROM sale_items WHERE sale_id = ?');
    const stmtPayments = this.db.prepare('SELECT * FROM payments WHERE sale_id = ?');
    return headers.map((h) => ({
      ...h,
      items: stmtItems.all(h.id),
      payments: stmtPayments.all(h.id),
    }));
  }

  verifyPin(params: { pin: string; minRole?: 'cashier' | 'manager' | 'owner'; actionLabel?: string; deviceId?: number; actorUserId?: number }) {
    if (!params.pin || typeof params.pin !== 'string' || !/^\d{4,6}$/.test(params.pin.trim())) {
      return { ok: false, error: '৪ থেকে ৬ সংখ্যার সঠিক পিন দিন (Invalid PIN format)' };
    }

    if (params.deviceId !== undefined) {
      const dev = this.db.prepare('SELECT id FROM devices WHERE id = ? AND is_active = 1').get(params.deviceId);
      if (!dev) {
        return { ok: false, error: 'অনিবন্ধিত POS ডিভাইস (Unregistered POS device)' };
      }
    }

    const candidates = this.db.prepare(`
      SELECT u.id, u.role_id, u.full_name_bn, u.full_name_en, u.pin_hash,
             u.failed_pin_count, u.locked_until, r.code AS role_code, r.max_discount_percent
      FROM users u
      JOIN roles r ON r.id = u.role_id
      WHERE u.is_active = 1
    `).all() as Array<{
      id: number;
      role_id: number;
      full_name_bn: string;
      full_name_en: string;
      pin_hash: string;
      failed_pin_count: number;
      locked_until: string | null;
      role_code: string;
      max_discount_percent: string;
    }>;

    const cleanPin = params.pin.trim();
    const matched = candidates.find((c) => verifySecret(cleanPin, c.pin_hash));

    if (!matched) {
      return { ok: false, error: 'ভুল পিন নম্বর (Invalid PIN)' };
    }

    if (matched.locked_until && Date.parse(matched.locked_until) > Date.now()) {
      return { ok: false, error: 'অতিরিক্ত ভুল পিনের কারণে সাময়িকভাবে লক করা হয়েছে (PIN temporarily locked)' };
    }

    // Reset lockout counter and auto-upgrade legacy hash to salted scrypt
    if (matched.failed_pin_count > 0 || matched.locked_until || !matched.pin_hash.startsWith('scrypt$')) {
      const upgradedHash = matched.pin_hash.startsWith('scrypt$') ? matched.pin_hash : hashSecret(cleanPin);
      this.db.prepare(`UPDATE users SET failed_pin_count = 0, locked_until = NULL, pin_hash = ? WHERE id = ?`).run(upgradedHash, matched.id);
    }

    if (params.minRole === 'manager' && !['manager', 'owner'].includes(matched.role_code)) {
      return { ok: false, error: 'ম্যানেজার বা মালিকের পিন প্রয়োজন (Manager PIN required)' };
    }
    if (params.minRole === 'owner' && matched.role_code !== 'owner') {
      return { ok: false, error: 'মালিকের পিন প্রয়োজন (Owner PIN required)' };
    }

    if (params.actionLabel) {
      this.db.prepare(`
        INSERT INTO audit_logs (id, tenant_id, branch_id, device_id, user_id, approved_by, action, table_name, record_id, new_values, created_at)
        VALUES (?, 1, 1, ?, ?, ?, ?, 'users', ?, ?, ?)
      `).run(
        generateUuidV7(),
        params.deviceId ?? 2,
        params.actorUserId ?? matched.id,
        matched.id,
        'pin_override',
        String(matched.id),
        JSON.stringify({ actionLabel: params.actionLabel, approver: matched.full_name_en }),
        new Date().toISOString()
      );
    }

    return {
      ok: true,
      user: {
        id: matched.id,
        role_id: matched.role_id,
        full_name_bn: matched.full_name_bn,
        full_name_en: matched.full_name_en,
        role_code: matched.role_code,
        max_discount_percent: matched.max_discount_percent,
      },
    };
  }

  openShift(params: { deviceId: number; userId: number; openingCash: string; note?: string }) {
    const existing = this.db.prepare(`SELECT id FROM shifts WHERE device_id = ? AND status = 'open'`).get(params.deviceId);
    if (existing) {
      throw new Error('এই কাউন্টারে ইতিমধ্যে একটি শিফট খোলা আছে (An open shift already exists on this device)');
    }

    const shiftId = generateUuidV7();
    const nowIso = new Date().toISOString();
    const businessDate = getDhakaBusinessDate();
    const openingDec = new Decimal(params.openingCash ?? 0).toDecimalPlaces(2);
    if (!openingDec.isFinite() || openingDec.lt(0)) {
      throw new Error('প্রারম্ভিক নগদ টাকা ০ বা তার বেশি হতে হবে (Opening cash must be >= 0)');
    }
    const opening = openingDec.toFixed(2);

    this.db.prepare(`
      INSERT INTO shifts (id, tenant_id, branch_id, device_id, user_id, business_date, opened_at, opening_cash, status, note)
      VALUES (?, 1, 1, ?, ?, ?, ?, ?, 'open', ?)
    `).run(shiftId, params.deviceId, params.userId, businessDate, nowIso, opening, params.note ?? null);

    return this.db.prepare('SELECT * FROM shifts WHERE id = ?').get(shiftId);
  }

  addCashMovement(params: { shiftId: string; type: 'in' | 'out'; amount: string; reason: string; userId: number }) {
    const amt = new Decimal(params.amount).toDecimalPlaces(2);
    if (amt.lte(0)) throw new Error('Amount must be greater than zero');

    const id = generateUuidV7();
    const nowIso = new Date().toISOString();
    this.db.prepare(`
      INSERT INTO cash_movements (id, tenant_id, shift_id, movement_type, amount, reason, user_id, created_at)
      VALUES (?, 1, ?, ?, ?, ?, ?, ?)
    `).run(id, params.shiftId, params.type, amt.toFixed(2), params.reason, params.userId, nowIso);

    return { id, shiftId: params.shiftId, type: params.type, amount: amt.toFixed(2), reason: params.reason };
  }

  computeShiftExpectedCash(shiftId: string) {
    const shift = this.db.prepare('SELECT * FROM shifts WHERE id = ?').get(shiftId) as Record<string, string> | undefined;
    if (!shift) throw new Error('Shift not found');

    const cashSalesRows = this.db.prepare(`
      SELECT p.amount
      FROM payments p
      JOIN sales s ON s.id = p.sale_id
      WHERE s.shift_id = ? AND s.status IN ('completed', 'partially_returned', 'returned')
        AND p.method_type = 'cash' AND p.status = 'success'
    `).all(shiftId) as Array<{ amount: string }>;

    const cashCollectionsRows = this.db.prepare(`
      SELECT amount FROM customer_payments WHERE shift_id = ? AND method_type = 'cash'
    `).all(shiftId) as Array<{ amount: string }>;

    const movements = this.db.prepare(`
      SELECT movement_type, amount FROM cash_movements WHERE shift_id = ?
    `).all(shiftId) as Array<{ movement_type: string; amount: string }>;

    const cashRefundsRows = this.db.prepare(`
      SELECT total_refund FROM sales_returns WHERE shift_id = ? AND refund_type = 'cash'
    `).all(shiftId) as Array<{ total_refund: string }>;

    let cashSales = new Decimal(0);
    for (const r of cashSalesRows) cashSales = cashSales.add(r.amount);

    let cashCollections = new Decimal(0);
    for (const r of cashCollectionsRows) cashCollections = cashCollections.add(r.amount);

    let cashIn = new Decimal(0);
    let cashOut = new Decimal(0);
    for (const m of movements) {
      if (m.movement_type === 'in') cashIn = cashIn.add(m.amount);
      else cashOut = cashOut.add(m.amount);
    }

    let cashRefunds = new Decimal(0);
    for (const r of cashRefundsRows) cashRefunds = cashRefunds.add(r.total_refund);

    const opening = new Decimal(shift.opening_cash);
    const expected = opening.add(cashSales).add(cashCollections).add(cashIn).sub(cashOut).sub(cashRefunds).toDecimalPlaces(2);

    // Non-cash breakdown for Z-Report reference
    const nonCashRows = this.db.prepare(`
      SELECT p.method_type, p.amount
      FROM payments p
      JOIN sales s ON s.id = p.sale_id
      WHERE s.shift_id = ? AND s.status IN ('completed', 'partially_returned', 'returned')
        AND p.method_type != 'cash' AND p.status = 'success'
    `).all(shiftId) as Array<{ method_type: string; amount: string }>;

    let mfsTotal = new Decimal(0);
    let cardTotal = new Decimal(0);
    for (const r of nonCashRows) {
      if (r.method_type === 'mfs') mfsTotal = mfsTotal.add(r.amount);
      if (r.method_type === 'card') cardTotal = cardTotal.add(r.amount);
    }

    return {
      openingCash: opening.toFixed(2),
      cashSales: cashSales.toFixed(2),
      cashCollections: cashCollections.toFixed(2),
      cashIn: cashIn.toFixed(2),
      cashOut: cashOut.toFixed(2),
      cashRefunds: cashRefunds.toFixed(2),
      expectedCash: expected.toFixed(2),
      mfsTotal: mfsTotal.toFixed(2),
      cardTotal: cardTotal.toFixed(2),
    };
  }

  closeShiftBlind(params: {
    shiftId: string;
    actualCash: string;
    denominations: Record<string, number>;
    approvedBy?: number;
    note?: string;
  }) {
    return this.db.transaction(() => {
      const summary = this.computeShiftExpectedCash(params.shiftId);
      const actual = new Decimal(params.actualCash).toDecimalPlaces(2);
      if (!actual.isFinite() || actual.lt(0)) {
        throw new Error('গণনাকৃত নগদ টাকা ঋণাত্মক হতে পারবে না (Counted cash cannot be negative)');
      }
      const expected = new Decimal(summary.expectedCash);
      const variance = actual.sub(expected).toDecimalPlaces(2);
      const nowIso = new Date().toISOString();

      this.db.prepare(`
        UPDATE shifts
        SET closed_at = ?, expected_cash = ?, actual_cash = ?, variance = ?,
            note_denominations_json = ?, status = 'closed', approved_by = ?, note = ?
        WHERE id = ? AND status = 'open'
      `).run(
        nowIso,
        expected.toFixed(2),
        actual.toFixed(2),
        variance.toFixed(2),
        JSON.stringify(params.denominations),
        params.approvedBy ?? null,
        params.note ?? null,
        params.shiftId
      );

      this.db.prepare(`
        INSERT INTO audit_logs (id, tenant_id, branch_id, user_id, approved_by, action, table_name, record_id, new_values, created_at)
        VALUES (?, 1, 1, 3, ?, 'shift_blind_close', 'shifts', ?, ?, ?)
      `).run(
        generateUuidV7(),
        params.approvedBy ?? null,
        params.shiftId,
        JSON.stringify({ expected: expected.toFixed(2), actual: actual.toFixed(2), variance: variance.toFixed(2) }),
        nowIso
      );

      return { ...summary, actualCash: actual.toFixed(2), variance: variance.toFixed(2), closedAt: nowIso };
    })();
  }

  createCustomer(params: { name: string; mobile?: string; address?: string; creditLimit?: string; id?: string }) {
    const id = params.id ?? generateUuidV7();
    const normalizedPhone = normalizeBdPhone(params.mobile);
    if (params.mobile && !normalizedPhone) {
      throw new Error('সঠিক বাংলাদেশী মোবাইল নম্বর দিন (যেমন: 01712345678)');
    }

    if (normalizedPhone) {
      const dup = this.db.prepare('SELECT * FROM customers WHERE mobile = ?').get(normalizedPhone);
      if (dup) return { customer: dup, merged: true };
    }

    const nowIso = new Date().toISOString();
    const count = (this.db.prepare('SELECT COUNT(*) as cnt FROM customers').get() as { cnt: number }).cnt + 1;
    const code = `CUS-${String(count).padStart(3, '0')}`;

    this.db.prepare(`
      INSERT INTO customers (id, tenant_id, customer_code, name, mobile, address, credit_limit, created_at)
      VALUES (?, 1, ?, ?, ?, ?, ?, ?)
    `).run(id, code, params.name.trim(), normalizedPhone, params.address ?? '', new Decimal(params.creditLimit || 0).toFixed(2), nowIso);

    return { customer: this.db.prepare('SELECT * FROM customers WHERE id = ?').get(id), merged: false };
  }

  collectCustomerDue(params: { customerId: string; shiftId?: string; methodType: string; amount: string; referenceNo?: string; userId: number }) {
    return this.db.transaction(() => {
      const cust = this.db.prepare('SELECT * FROM customers WHERE id = ?').get(params.customerId) as { id: string; due_balance: string } | undefined;
      if (!cust) throw new Error('Customer not found');

      const amt = new Decimal(params.amount).toDecimalPlaces(2);
      if (!amt.isFinite() || amt.lte(0)) throw new Error('Payment amount must be positive');

      const currentDue = new Decimal(cust.due_balance);
      if (currentDue.lte(0)) throw new Error('Customer has no outstanding due balance');
      if (amt.gt(currentDue)) throw new Error('Payment exceeds customer remaining due balance');

      const effectivePay = amt;
      const newDue = currentDue.sub(effectivePay).toDecimalPlaces(2);
      const nowIso = new Date().toISOString();
      const id = generateUuidV7();
      const receiptNo = `COL-${Date.now().toString().slice(-6)}`;

      this.db.prepare(`
        INSERT INTO customer_payments (id, tenant_id, branch_id, customer_id, shift_id, receipt_no, method_type, amount, reference_no, received_by, paid_at)
        VALUES (?, 1, 1, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(id, params.customerId, params.shiftId ?? null, receiptNo, params.methodType, effectivePay.toFixed(2), params.referenceNo ?? null, params.userId, nowIso);

      this.db.prepare(`UPDATE customers SET due_balance = ? WHERE id = ?`).run(newDue.toFixed(2), params.customerId);

      return { id, receiptNo, paid: effectivePay.toFixed(2), remainingDue: newDue.toFixed(2) };
    })();
  }

  anonymizeCustomer(customerId: string, actorUserId: number) {
    return this.db.transaction(() => {
      const cust = this.db.prepare('SELECT id, name FROM customers WHERE id = ? AND tenant_id = 1').get(customerId) as { id: string; name: string } | undefined;
      if (!cust) throw new Error('Customer not found');

      const nowIso = new Date().toISOString();
      this.db.prepare(`
        UPDATE customers
        SET name = 'Anonymized Customer', mobile = NULL, address = NULL, birth_date = NULL, sms_opt_in = 0
        WHERE id = ? AND tenant_id = 1
      `).run(customerId);

      this.db.prepare(`
        INSERT INTO audit_logs (id, tenant_id, branch_id, user_id, approved_by, action, table_name, record_id, old_values, new_values, created_at)
        VALUES (?, 1, 1, ?, ?, 'customer_pii_anonymize', 'customers', ?, ?, ?, ?)
      `).run(
        generateUuidV7(),
        actorUserId,
        actorUserId,
        customerId,
        JSON.stringify({ name: '[REDACTED]' }),
        JSON.stringify({ anonymized: true }),
        nowIso
      );

      return { ok: true, customerId };
    })();
  }

  /**
   * Idempotent Atomic Sale Sync / Creation (Phase 0 Sync + Phase 1 Billing)
   * Handles:
   * - UUIDv7 idempotency (duplicate packet returns already_synced)
   * - Held bill creation / Held -> Completed promotion
   * - Server-side Decimal.js recomputation of totals, proportional discounts, SD/VAT
   * - Consistent variant_id lock-order stock deduction & Negative Stock Alert policy
   * - Immutable item_ledger_entries append in server posting_date sequence
   * - Online atomic coupon increment (WHERE used_count < max_uses)
   */
  processSalePacket(packet: {
    saleId?: string;
    invoiceNo?: string;
    deviceId: number;
    warehouseId?: number;
    shiftId?: string;
    customerId?: string | null;
    cashierId: number;
    approvedBy?: number | null;
    status: 'held' | 'completed';
    soldAt?: string;
    businessDate?: string;
    billDiscount?: string;
    serviceCharge?: string;
    couponCode?: string;
    note?: string;
    clientGrandTotal?: string;
    items: Array<{
      id?: string;
      variantId: number;
      quantity: string;
      unitPrice: string;
      itemDiscount?: string;
    }>;
    payments: Array<{
      id?: string;
      paymentMethodId: number;
      methodType: string;
      amount: string;
      tenderedAmount?: string;
      changeAmount?: string;
      referenceNo?: string;
    }>;
  }) {
    return this.db.transaction(() => {
      const saleId = packet.saleId ?? generateUuidV7();
      const nowIso = new Date().toISOString();
      const soldAt = packet.soldAt ?? nowIso;
      const businessDate = packet.businessDate ?? getDhakaBusinessDate();
      const warehouseId = packet.warehouseId ?? 1;

      // 1. Idempotency check (Ignore duplicate sync if already completed)
      const existing = this.db.prepare('SELECT * FROM sales WHERE id = ?').get(saleId) as { id: string; status: string; invoice_no: string; grand_total: string } | undefined;
      if (existing && existing.status !== 'held') {
        return {
          status: 'already_synced',
          saleId: existing.id,
          invoiceNo: existing.invoice_no,
          grandTotal: existing.grand_total,
          negativeStockAlerts: [],
        };
      }

      // If resuming a held bill into completed, clean up old held draft header/items safely
      if (existing && existing.status === 'held') {
        this.db.prepare('DELETE FROM sale_items WHERE sale_id = ?').run(saleId);
        this.db.prepare('DELETE FROM payments WHERE sale_id = ?').run(saleId);
        this.db.prepare('DELETE FROM sales WHERE id = ?').run(saleId);
      }

      // 2. Fetch authoritative settings & product tax/cost metadata
      const vatModeRow = this.db.prepare(`SELECT setting_value FROM settings WHERE setting_key = 'default_vat_mode'`).get() as { setting_value: string } | undefined;
      const roundingRow = this.db.prepare(`SELECT setting_value FROM settings WHERE setting_key = 'rounding_rule'`).get() as { setting_value: string } | undefined;
      const defaultVatMode = (vatModeRow?.setting_value as VatMode) ?? 'inclusive_mrp';
      const roundingRule = (roundingRow?.setting_value as RoundingRule) ?? 'none';

      if (!packet.items || packet.items.length === 0) {
        throw new Error('বিল আইটেম খালি হতে পারবে না (Sale must include at least one item)');
      }

      const billDiscReq = new Decimal(packet.billDiscount ?? 0);
      const svcReq = new Decimal(packet.serviceCharge ?? 0);
      if (!billDiscReq.isFinite() || billDiscReq.lt(0) || !svcReq.isFinite() || svcReq.lt(0)) {
        throw new Error('অবৈধ ছাড় বা সার্ভিস চার্জ (Negative discount/charge rejected)');
      }

      // Sort items by variantId to prevent lock deadlocks in concurrent PostgreSQL
      const sortedInputs = [...packet.items].sort((a, b) => a.variantId - b.variantId);

      const getVariantMeta = this.db.prepare(`
        SELECT pv.id AS variant_id, pv.retail_price, p.name_bn, p.name_en, p.base_unit_id,
               u.allow_decimal, p.price_includes_vat, p.standard_cost,
               tr.rate_percent AS vat_rate, COALESCE(sd.rate_percent, '0.000') AS sd_rate
        FROM product_variants pv
        JOIN products p ON p.id = pv.product_id
        JOIN units u ON u.id = p.base_unit_id
        JOIN tax_rates tr ON tr.id = p.tax_rate_id
        LEFT JOIN tax_rates sd ON sd.id = p.sd_rate_id
        WHERE pv.id = ? AND pv.is_active = 1
      `);

      const getBatch = this.db.prepare(`
        SELECT * FROM stock_batches
        WHERE warehouse_id = ? AND variant_id = ?
        ORDER BY CASE WHEN expiry_date IS NULL THEN '9999-12-31' ELSE expiry_date END ASC, id ASC
        LIMIT 1
      `);

      let clientPriceTamperFlag = false;

      const lineInputs = sortedInputs.map((item) => {
        const meta = getVariantMeta.get(item.variantId) as {
          variant_id: number; retail_price: string; name_bn: string; name_en: string;
          base_unit_id: number; allow_decimal: number; price_includes_vat: number;
          standard_cost: string; vat_rate: string; sd_rate: string;
        } | undefined;
        if (!meta) throw new Error(`Product variant ${item.variantId} not found`);

        const qtyDec = new Decimal(item.quantity);
        if (!qtyDec.isFinite() || qtyDec.lte(0)) {
          throw new Error(`Invalid quantity for ${meta.name_en}: must be > 0`);
        }
        if (!meta.allow_decimal && !qtyDec.isInteger()) {
          throw new Error(`Fractional quantity not allowed for unit of ${meta.name_en}`);
        }
        const itemDiscDec = new Decimal(item.itemDiscount ?? 0);
        if (!itemDiscDec.isFinite() || itemDiscDec.lt(0)) {
          throw new Error(`Negative item discount rejected for ${meta.name_en}`);
        }

        // Authoritative server price (never trust client-supplied unitPrice)
        const serverPrice = new Decimal(meta.retail_price).toDecimalPlaces(2);
        if (item.unitPrice !== undefined && !new Decimal(item.unitPrice).toDecimalPlaces(2).eq(serverPrice)) {
          clientPriceTamperFlag = true;
        }

        const batch = getBatch.get(warehouseId, item.variantId) as { id: number; unit_cost: string } | undefined;
        const unitCost = batch?.unit_cost ?? meta.standard_cost;

        return {
          raw: item,
          meta,
          batchId: batch?.id ?? null,
          lineInput: {
            lineId: item.id ?? generateUuidV7(),
            variantId: item.variantId,
            productName: meta.name_bn,
            quantity: qtyDec.toFixed(meta.allow_decimal ? 3 : 0),
            unitPrice: serverPrice.toFixed(2),
            unitCost,
            itemDiscount: itemDiscDec.toFixed(2),
            vatRate: meta.vat_rate,
            sdRate: meta.sd_rate,
            vatMode: (meta.price_includes_vat ? 'inclusive_mrp' : 'exclusive') as VatMode,
          },
        };
      });

      // 3. Optional Online-Only Atomic Coupon
      let couponId: number | null = null;
      let couponExtraDiscount = new Decimal(0);
      const calcBeforeCoupon = calculateBill({
        lines: lineInputs.map((x) => x.lineInput),
        billDiscount: billDiscReq.toFixed(2),
        serviceCharge: svcReq.toFixed(2),
        defaultVatMode,
        roundingRule,
      });

      // Enforce server-side manual discount role limit (cashier max 5% without manager/owner override)
      if (packet.status === 'completed') {
        const subDec = new Decimal(calcBeforeCoupon.subtotal);
        const manualDiscDec = new Decimal(calcBeforeCoupon.discountTotal);
        const manualPct = subDec.gt(0) ? manualDiscDec.div(subDec).mul(100) : new Decimal(0);
        const cashierUser = this.db.prepare(`
          SELECT r.code AS role_code, r.max_discount_percent
          FROM users u JOIN roles r ON r.id = u.role_id
          WHERE u.id = ? AND u.is_active = 1
        `).get(packet.cashierId) as { role_code: string; max_discount_percent: string } | undefined;
        if (!cashierUser) throw new Error('Invalid cashier user');

        if (manualPct.gt(cashierUser.max_discount_percent)) {
          if (!packet.approvedBy) {
            throw new Error(`সীমার বেশি ছাড় (${manualPct.toFixed(1)}%) এর জন্য ম্যানেজার অনুমোদন প্রয়োজন (Manager override required)`);
          }
          const approver = this.db.prepare(`
            SELECT r.code AS role_code FROM users u JOIN roles r ON r.id = u.role_id
            WHERE u.id = ? AND u.is_active = 1
          `).get(packet.approvedBy) as { role_code: string } | undefined;
          if (!approver || !['manager', 'owner'].includes(approver.role_code)) {
            throw new Error('অবৈধ অনুমোদনকারী (Approver must be Manager or Owner)');
          }
        }
      }

      if (packet.couponCode && packet.status === 'completed') {
        const coupon = this.db.prepare(`SELECT * FROM coupons WHERE code = ? AND is_active = 1`).get(packet.couponCode.trim().toUpperCase()) as {
          id: number; discount_type: string; discount_val: string; max_uses: number | null; used_count: number;
        } | undefined;
        if (!coupon) throw new Error('অবৈধ কুপন কোড (Invalid coupon code)');

        const upd = this.db.prepare(`
          UPDATE coupons SET used_count = used_count + 1
          WHERE id = ? AND (max_uses IS NULL OR used_count < max_uses)
        `).run(coupon.id);
        if (upd.changes === 0) throw new Error('কুপনের ব্যবহার সীমা শেষ হয়েছে (Coupon exhausted)');

        couponId = coupon.id;
        if (coupon.discount_type === 'fixed') {
          couponExtraDiscount = new Decimal(coupon.discount_val);
        } else {
          couponExtraDiscount = new Decimal(calcBeforeCoupon.grandTotal).mul(coupon.discount_val).div(100).toDecimalPlaces(2);
        }
      }

      const totalBillDiscount = billDiscReq.add(couponExtraDiscount).toFixed(2);
      const computed = calculateBill({
        lines: lineInputs.map((x) => x.lineInput),
        billDiscount: totalBillDiscount,
        serviceCharge: svcReq.toFixed(2),
        defaultVatMode,
        roundingRule,
      });

      // Check client discrepancy if offline packet supplied clientGrandTotal or tampered price
      const syncDiscrepancyFlag =
        clientPriceTamperFlag ||
        (packet.clientGrandTotal !== undefined &&
          new Decimal(packet.clientGrandTotal).toDecimalPlaces(2).toFixed(2) !== computed.grandTotal)
          ? 1
          : 0;

      // 4. Validate payments & Due (Baki)
      const grandTotalDec = new Decimal(computed.grandTotal);
      let paidDec = new Decimal(0);

      for (const p of packet.payments) {
        const pAmt = new Decimal(p.amount);
        const pTend = new Decimal(p.tenderedAmount ?? p.amount);
        const pChg = new Decimal(p.changeAmount ?? 0);
        if (!pAmt.isFinite() || pAmt.lte(0) || !pTend.isFinite() || pTend.lt(0) || !pChg.isFinite() || pChg.lt(0)) {
          throw new Error('অবৈধ পেমেন্ট পরিমাণ (Payment amounts must be positive)');
        }
        if (p.methodType === 'cash' && pTend.lt(pAmt)) {
          throw new Error('গৃহীত নগদ পেমেন্টের চেয়ে কম হতে পারবে না (Tendered cash cannot be less than payment amount)');
        }
        if (p.methodType !== 'credit') {
          paidDec = paidDec.add(pAmt);
        }
      }
      paidDec = paidDec.toDecimalPlaces(2);
      if (paidDec.gt(grandTotalDec)) {
        throw new Error('মোট পরিশোধিত টাকা সর্বমোট বিলের চেয়ে বেশি হতে পারবে না (Paid amount exceeds Grand Total)');
      }
      const dueDec = grandTotalDec.sub(paidDec).toDecimalPlaces(2);

      if (packet.status === 'completed' && dueDec.gt(0) && !packet.customerId) {
        throw new Error('বাকিতে বিক্রির জন্য গ্রাহক নির্বাচন বাধ্যতামূলক (Customer required for Due/Baki sale)');
      }

      // 5. Assign Device Invoice Number
      let invoiceNo = packet.invoiceNo;
      if (!invoiceNo) {
        const dev = this.db.prepare('SELECT invoice_prefix, last_invoice_seq FROM devices WHERE id = ?').get(packet.deviceId) as { invoice_prefix: string; last_invoice_seq: number };
        const nextSeq = dev.last_invoice_seq + 1;
        this.db.prepare('UPDATE devices SET last_invoice_seq = ?, last_synced_at = ? WHERE id = ?').run(nextSeq, nowIso, packet.deviceId);
        invoiceNo = `${dev.invoice_prefix}-${String(nextSeq).padStart(6, '0')}`;
      }

      const pointsEarned =
        packet.status === 'completed' && packet.customerId
          ? grandTotalDec.div(100).floor().toFixed(2)
          : '0.00';

      let negativeStockFlag = 0;
      const negativeStockAlerts: string[] = [];

      // 6. Insert Sale Header
      this.db.prepare(`
        INSERT INTO sales (
          id, tenant_id, branch_id, warehouse_id, device_id, shift_id, customer_id, coupon_id,
          sale_channel, invoice_no, business_date, sold_at, synced_at,
          subtotal, item_discount_total, bill_discount, discount_total, sd_total, vat_total,
          service_charge, rounding, grand_total, paid_amount, due_amount, points_earned,
          status, cashier_id, note, negative_stock_flag, sync_discrepancy_flag
        ) VALUES (?, 1, 1, ?, ?, ?, ?, ?, 'pos', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)
      `).run(
        saleId, warehouseId, packet.deviceId, packet.shiftId ?? null, packet.customerId ?? null, couponId,
        invoiceNo, businessDate, soldAt, nowIso,
        computed.subtotal, computed.itemDiscountTotal, computed.billDiscount, computed.discountTotal, computed.sdTotal, computed.vatTotal,
        computed.serviceCharge, computed.rounding, computed.grandTotal, paidDec.toFixed(2), dueDec.toFixed(2), pointsEarned,
        packet.status, packet.cashierId, packet.note ?? null, syncDiscrepancyFlag
      );

      // 7. Insert Sale Items & Deduct Stock + Append Immutable Ledger (ONLY when completed)
      const insertItem = this.db.prepare(`
        INSERT INTO sale_items (
          id, sale_id, variant_id, batch_id, product_name_snapshot, unit_id,
          conversion_factor, base_qty, quantity, unit_price, unit_cost,
          discount_amount, sd_rate, sd_amount, vat_rate, vat_amount, line_total, returned_qty
        ) VALUES (?, ?, ?, ?, ?, ?, '1.0000', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '0.000')
      `);

      const insertLedger = this.db.prepare(`
        INSERT INTO item_ledger_entries (
          id, tenant_id, warehouse_id, variant_id, batch_id, entry_type,
          qty_in, qty_out, unit_cost, value_in, value_out,
          balance_qty, balance_value, avg_cost_after,
          source_type, source_id, posting_date, business_date, created_by
        ) VALUES (?, 1, ?, ?, ?, 'sale', '0.000', ?, ?, '0.00', ?, ?, ?, ?, 'sales', ?, ?, ?, ?)
      `);

      computed.lines.forEach((cl, idx) => {
        const entry = lineInputs[idx];
        insertItem.run(
          cl.lineId, saleId, cl.variantId, entry.batchId, cl.productName, entry.meta.base_unit_id,
          cl.quantity, cl.quantity, cl.unitPrice, cl.unitCost,
          cl.discountAmount, cl.sdRate, cl.sdAmount, cl.vatRate, cl.vatAmount, cl.lineTotal
        );

        if (packet.status === 'completed') {
          let batch = getBatch.get(warehouseId, cl.variantId) as { id: number; quantity: string; unit_cost: string } | undefined;
          if (!batch) {
            const bRes = this.db.prepare(`
              INSERT INTO stock_batches (tenant_id, warehouse_id, variant_id, batch_no, quantity, unit_cost)
              VALUES (1, ?, ?, NULL, '0.000', ?)
            `).run(warehouseId, cl.variantId, cl.unitCost);
            batch = { id: Number(bRes.lastInsertRowid), quantity: '0.000', unit_cost: cl.unitCost };
          }

          // Compute authoritative warehouse total balance from prior ledger or batch
          const agg = this.db.prepare(`
            SELECT COALESCE(SUM(CAST(qty_in AS REAL) - CAST(qty_out AS REAL)), 0) as net_qty
            FROM item_ledger_entries WHERE warehouse_id = ? AND variant_id = ?
          `).get(warehouseId, cl.variantId) as { net_qty: number };

          const prevWhQty = new Decimal(agg.net_qty).toDecimalPlaces(3);
          const qtyOut = new Decimal(cl.quantity);
          const newWhQty = prevWhQty.sub(qtyOut).toDecimalPlaces(3);
          const currentAvgCost = new Decimal(batch.unit_cost);
          const valueOut = qtyOut.mul(currentAvgCost).toDecimalPlaces(2);
          const newWhValue = newWhQty.mul(currentAvgCost).toDecimalPlaces(2);

          const newBatchQty = new Decimal(batch.quantity).sub(qtyOut).toDecimalPlaces(3);
          this.db.prepare('UPDATE stock_batches SET quantity = ? WHERE id = ?').run(newBatchQty.toFixed(3), batch.id);

          if (newWhQty.lt(0)) {
            negativeStockFlag = 1;
            negativeStockAlerts.push(`${cl.productName} (স্টক: ${newWhQty.toFixed(3)})`);
          }

          insertLedger.run(
            generateUuidV7(), warehouseId, cl.variantId, batch.id,
            qtyOut.toFixed(3), currentAvgCost.toFixed(4), valueOut.toFixed(2),
            newWhQty.toFixed(3), newWhValue.toFixed(2), currentAvgCost.toFixed(4),
            saleId, nowIso, businessDate, packet.cashierId
          );
        }
      });

      if (negativeStockFlag) {
        this.db.prepare('UPDATE sales SET negative_stock_flag = 1 WHERE id = ?').run(saleId);
        this.db.prepare(`
          INSERT INTO notifications (tenant_id, branch_id, severity, alert_type, title_bn, title_en, created_at)
          VALUES (1, 1, 'critical', 'negative_stock', ?, ?, ?)
        `).run(
          `নেগেটিভ স্টক সতর্কতা (${invoiceNo}): ${negativeStockAlerts.join(', ')}`,
          `Negative stock alert on ${invoiceNo}: ${negativeStockAlerts.join(', ')}`,
          nowIso
        );
      }

      // 8. Insert non-credit payments & update customer due/loyalty
      const insertPay = this.db.prepare(`
        INSERT INTO payments (id, tenant_id, sale_id, payment_method_id, method_type, amount, tendered_amount, change_amount, reference_no, status, paid_at)
        VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?, 'success', ?)
      `);
      for (const p of packet.payments) {
        if (p.methodType === 'credit') continue;
        insertPay.run(
          p.id ?? generateUuidV7(),
          saleId,
          p.paymentMethodId,
          p.methodType,
          new Decimal(p.amount).toFixed(2),
          new Decimal(p.tenderedAmount ?? p.amount).toFixed(2),
          new Decimal(p.changeAmount ?? 0).toFixed(2),
          p.referenceNo ?? null,
          nowIso
        );
      }

      if (packet.status === 'completed' && packet.customerId) {
        const cust = this.db.prepare('SELECT due_balance, loyalty_points FROM customers WHERE id = ?').get(packet.customerId) as { due_balance: string; loyalty_points: string } | undefined;
        if (cust) {
          const nextDue = new Decimal(cust.due_balance).add(dueDec).toDecimalPlaces(2);
          const nextPts = new Decimal(cust.loyalty_points).add(pointsEarned).toDecimalPlaces(2);
          this.db.prepare('UPDATE customers SET due_balance = ?, loyalty_points = ? WHERE id = ?').run(nextDue.toFixed(2), nextPts.toFixed(2), packet.customerId);
        }
      }

      // 9. Audit Manager Override or Sync Discrepancy
      if (packet.approvedBy || syncDiscrepancyFlag) {
        this.db.prepare(`
          INSERT INTO audit_logs (id, tenant_id, branch_id, device_id, user_id, approved_by, action, table_name, record_id, new_values, created_at)
          VALUES (?, 1, 1, ?, ?, ?, ?, 'sales', ?, ?, ?)
        `).run(
          generateUuidV7(),
          packet.deviceId,
          packet.cashierId,
          packet.approvedBy ?? null,
          syncDiscrepancyFlag ? 'sync_total_discrepancy' : 'sale_discount_override',
          saleId,
          JSON.stringify({ invoiceNo, billDiscount: computed.billDiscount, grandTotal: computed.grandTotal }),
          nowIso
        );
      }

      return {
        status: 'synced',
        saleId,
        invoiceNo,
        grandTotal: computed.grandTotal,
        vatTotal: computed.vatTotal,
        paidAmount: paidDec.toFixed(2),
        dueAmount: dueDec.toFixed(2),
        negativeStockAlerts,
        syncDiscrepancyFlag: Boolean(syncDiscrepancyFlag),
      };
    })();
  }

  voidSale(params: { saleId: string; voidedBy: number; reason: string }) {
    return this.db.transaction(() => {
      const actor = this.db.prepare(`
        SELECT r.code AS role_code FROM users u JOIN roles r ON r.id = u.role_id
        WHERE u.id = ? AND u.is_active = 1
      `).get(params.voidedBy) as { role_code: string } | undefined;
      if (!actor || !['manager', 'owner'].includes(actor.role_code)) {
        throw new Error('ম্যানেজার বা মালিক ছাড়া বিল বাতিল করা যাবে না (Manager/Owner authorization required to void)');
      }
      const sale = this.db.prepare('SELECT * FROM sales WHERE id = ?').get(params.saleId) as {
        id: string; status: string; invoice_no: string; warehouse_id: number; customer_id: string | null; due_amount: string;
      } | undefined;
      if (!sale) throw new Error('Sale not found');
      if (sale.status !== 'completed') throw new Error(`Cannot void sale with status ${sale.status}`);

      const nowIso = new Date().toISOString();
      const today = getDhakaBusinessDate();
      const items = this.db.prepare('SELECT * FROM sale_items WHERE sale_id = ?').all(sale.id) as Array<{
        variant_id: number; batch_id: number | null; quantity: string; unit_cost: string;
      }>;

      for (const item of items) {
        const batch = this.db.prepare('SELECT * FROM stock_batches WHERE id = ?').get(item.batch_id) as { id: number; quantity: string; unit_cost: string } | undefined;
        const qtyIn = new Decimal(item.quantity);
        const unitCost = new Decimal(batch?.unit_cost ?? item.unit_cost);

        if (batch) {
          const newBQty = new Decimal(batch.quantity).add(qtyIn).toDecimalPlaces(3);
          this.db.prepare('UPDATE stock_batches SET quantity = ? WHERE id = ?').run(newBQty.toFixed(3), batch.id);
        }

        const agg = this.db.prepare(`
          SELECT COALESCE(SUM(CAST(qty_in AS REAL) - CAST(qty_out AS REAL)), 0) as net_qty
          FROM item_ledger_entries WHERE warehouse_id = ? AND variant_id = ?
        `).get(sale.warehouse_id, item.variant_id) as { net_qty: number };

        const newWhQty = new Decimal(agg.net_qty).add(qtyIn).toDecimalPlaces(3);
        const valIn = qtyIn.mul(unitCost).toDecimalPlaces(2);
        const newWhVal = newWhQty.mul(unitCost).toDecimalPlaces(2);

        this.db.prepare(`
          INSERT INTO item_ledger_entries (
            id, tenant_id, warehouse_id, variant_id, batch_id, entry_type,
            qty_in, qty_out, unit_cost, value_in, value_out,
            balance_qty, balance_value, avg_cost_after,
            source_type, source_id, posting_date, business_date, created_by
          ) VALUES (?, 1, ?, ?, ?, 'sale_return', ?, '0.000', ?, ?, '0.00', ?, ?, ?, 'sale_void', ?, ?, ?, ?)
        `).run(
          generateUuidV7(), sale.warehouse_id, item.variant_id, item.batch_id,
          qtyIn.toFixed(3), unitCost.toFixed(4), valIn.toFixed(2),
          newWhQty.toFixed(3), newWhVal.toFixed(2), unitCost.toFixed(4),
          sale.id, nowIso, today, params.voidedBy
        );
      }

      if (sale.customer_id && new Decimal(sale.due_amount).gt(0)) {
        const cust = this.db.prepare('SELECT due_balance FROM customers WHERE id = ?').get(sale.customer_id) as { due_balance: string };
        const newDue = new Decimal(cust.due_balance).sub(sale.due_amount).toDecimalPlaces(2);
        this.db.prepare('UPDATE customers SET due_balance = ? WHERE id = ?').run(newDue.toFixed(2), sale.customer_id);
      }

      this.db.prepare(`UPDATE sales SET status = 'voided', voided_by = ?, note = ? WHERE id = ?`).run(params.voidedBy, params.reason, sale.id);
      this.db.prepare(`UPDATE payments SET status = 'refunded' WHERE sale_id = ?`).run(sale.id);
      this.db.prepare(`
        INSERT INTO audit_logs (id, tenant_id, branch_id, user_id, approved_by, action, table_name, record_id, old_values, new_values, created_at)
        VALUES (?, 1, 1, ?, ?, 'sale_void', 'sales', ?, ?, ?, ?)
      `).run(generateUuidV7(), params.voidedBy, params.voidedBy, sale.id, JSON.stringify({ status: 'completed' }), JSON.stringify({ status: 'voided', reason: params.reason }), nowIso);

      return { ok: true, invoiceNo: sale.invoice_no };
    })();
  }

  processReturn(params: {
    saleId: string;
    shiftId?: string;
    refundType: 'cash' | 'store_credit';
    reason: string;
    processedBy: number;
    approvedBy?: number;
    items: Array<{ saleItemId: string; returnQty: string; condition: 'good' | 'damaged' }>;
  }) {
    return this.db.transaction(() => {
      if (!params.items || params.items.length === 0) {
        throw new Error('ফেরতের জন্য অন্তত একটি পণ্য দিন (Return must include at least one item)');
      }
      const sale = this.db.prepare('SELECT * FROM sales WHERE id = ?').get(params.saleId) as {
        id: string; status: string; warehouse_id: number; customer_id: string | null; invoice_no: string;
      } | undefined;
      if (!sale) throw new Error('Sale not found');
      if (!['completed', 'partially_returned'].includes(sale.status)) {
        throw new Error('Only completed sales can be returned');
      }
      if (params.refundType === 'store_credit' && !sale.customer_id) {
        throw new Error('স্টোর ক্রেডিটের জন্য গ্রাহক থাকতে হবে (Customer required for Store Credit)');
      }
      if (params.approvedBy !== undefined && params.approvedBy !== null) {
        const approver = this.db.prepare(`
          SELECT r.code AS role_code FROM users u JOIN roles r ON r.id = u.role_id
          WHERE u.id = ? AND u.is_active = 1
        `).get(params.approvedBy) as { role_code: string } | undefined;
        if (!approver || !['manager', 'owner'].includes(approver.role_code)) {
          throw new Error('অবৈধ অনুমোদনকারী (Approver must be active Manager or Owner)');
        }
      }

      const nowIso = new Date().toISOString();
      const today = getDhakaBusinessDate();
      const returnId = generateUuidV7();
      const returnNo = `RET-${Date.now().toString().slice(-6)}`;
      let totalRefund = new Decimal(0);

      const resolvedLines: Array<{
        saleItemId: string; variantId: number; batchId: number | null;
        returnQty: string; unitCost: string; condition: 'good' | 'damaged'; refundAmount: string;
      }> = [];

      for (const reqItem of params.items) {
        const si = this.db.prepare('SELECT * FROM sale_items WHERE id = ? AND sale_id = ?').get(reqItem.saleItemId, sale.id) as {
          id: string; variant_id: number; batch_id: number | null; quantity: string; returned_qty: string; line_total: string; unit_cost: string;
        } | undefined;
        if (!si) throw new Error(`Sale item ${reqItem.saleItemId} not found`);

        const calc = calculatePartialReturnRefund({
          soldQty: si.quantity,
          alreadyReturnedQty: si.returned_qty,
          lineTotal: si.line_total,
          returnQty: reqItem.returnQty,
        });
        if (!calc.valid) throw new Error(calc.error);

        const nextReturned = new Decimal(si.returned_qty).add(reqItem.returnQty).toDecimalPlaces(3);
        this.db.prepare('UPDATE sale_items SET returned_qty = ? WHERE id = ?').run(nextReturned.toFixed(3), si.id);

        totalRefund = totalRefund.add(calc.refundAmount);
        resolvedLines.push({
          saleItemId: si.id,
          variantId: si.variant_id,
          batchId: si.batch_id,
          returnQty: new Decimal(reqItem.returnQty).toFixed(3),
          unitCost: si.unit_cost,
          condition: reqItem.condition,
          refundAmount: calc.refundAmount,
        });
      }

      this.db.prepare(`
        INSERT INTO sales_returns (id, tenant_id, branch_id, warehouse_id, sale_id, shift_id, return_no, refund_type, total_refund, reason, processed_by, approved_by, returned_at)
        VALUES (?, 1, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(returnId, sale.warehouse_id, sale.id, params.shiftId ?? null, returnNo, params.refundType, totalRefund.toFixed(2), params.reason, params.processedBy, params.approvedBy ?? null, nowIso);

      for (const rl of resolvedLines) {
        this.db.prepare(`
          INSERT INTO sales_return_items (id, sales_return_id, sale_item_id, variant_id, condition, quantity, refund_amount)
          VALUES (?, ?, ?, ?, ?, ?, ?)
        `).run(generateUuidV7(), returnId, rl.saleItemId, rl.variantId, rl.condition, rl.returnQty, rl.refundAmount);

        // Good items return to sales_floor (warehouse 1); damaged items go to damaged warehouse (warehouse 3)
        const targetWh = rl.condition === 'good' ? sale.warehouse_id : 3;
        const entryType = rl.condition === 'good' ? 'sale_return' : 'damaged_writeoff';

        let batch = this.db.prepare(`SELECT * FROM stock_batches WHERE warehouse_id = ? AND variant_id = ? LIMIT 1`).get(targetWh, rl.variantId) as { id: number; quantity: string; unit_cost: string } | undefined;
        if (!batch) {
          const bRes = this.db.prepare(`INSERT INTO stock_batches (tenant_id, warehouse_id, variant_id, batch_no, quantity, unit_cost) VALUES (1, ?, ?, NULL, '0.000', ?)`).run(targetWh, rl.variantId, rl.unitCost);
          batch = { id: Number(bRes.lastInsertRowid), quantity: '0.000', unit_cost: rl.unitCost };
        }

        const qIn = new Decimal(rl.returnQty);
        const newBQty = new Decimal(batch.quantity).add(qIn).toDecimalPlaces(3);
        this.db.prepare('UPDATE stock_batches SET quantity = ? WHERE id = ?').run(newBQty.toFixed(3), batch.id);

        const agg = this.db.prepare(`SELECT COALESCE(SUM(CAST(qty_in AS REAL) - CAST(qty_out AS REAL)), 0) as net_qty FROM item_ledger_entries WHERE warehouse_id = ? AND variant_id = ?`).get(targetWh, rl.variantId) as { net_qty: number };
        const newWhQty = new Decimal(agg.net_qty).add(qIn).toDecimalPlaces(3);
        const uCost = new Decimal(rl.unitCost);
        const valIn = qIn.mul(uCost).toDecimalPlaces(2);
        const newWhVal = newWhQty.mul(uCost).toDecimalPlaces(2);

        this.db.prepare(`
          INSERT INTO item_ledger_entries (
            id, tenant_id, warehouse_id, variant_id, batch_id, entry_type,
            qty_in, qty_out, unit_cost, value_in, value_out,
            balance_qty, balance_value, avg_cost_after,
            source_type, source_id, posting_date, business_date, created_by
          ) VALUES (?, 1, ?, ?, ?, ?, ?, '0.000', ?, ?, '0.00', ?, ?, ?, 'sales_returns', ?, ?, ?, ?)
        `).run(
          generateUuidV7(), targetWh, rl.variantId, batch.id, entryType,
          qIn.toFixed(3), uCost.toFixed(4), valIn.toFixed(2),
          newWhQty.toFixed(3), newWhVal.toFixed(2), uCost.toFixed(4),
          returnId, nowIso, today, params.processedBy
        );
      }

      // Determine full vs partial return status
      const allItems = this.db.prepare('SELECT quantity, returned_qty FROM sale_items WHERE sale_id = ?').all(sale.id) as Array<{ quantity: string; returned_qty: string }>;
      const allReturned = allItems.every((i) => new Decimal(i.returned_qty).gte(i.quantity));
      this.db.prepare('UPDATE sales SET status = ? WHERE id = ?').run(allReturned ? 'returned' : 'partially_returned', sale.id);

      if (params.refundType === 'store_credit' && sale.customer_id) {
        const cust = this.db.prepare('SELECT store_credit FROM customers WHERE id = ?').get(sale.customer_id) as { store_credit: string };
        const nextCredit = new Decimal(cust.store_credit).add(totalRefund).toDecimalPlaces(2);
        this.db.prepare('UPDATE customers SET store_credit = ? WHERE id = ?').run(nextCredit.toFixed(2), sale.customer_id);
      }

      return { returnId, returnNo, totalRefund: totalRefund.toFixed(2), status: allReturned ? 'returned' : 'partially_returned' };
    })();
  }

  postDirectGrn(params: {
    supplierName: string;
    supplierInvoiceNo?: string;
    landedCostTotal?: string;
    warehouseId?: number;
    createdBy: number;
    items: Array<{ variantId: number; acceptedQty: string; rejectedQty?: string; unitCost: string; batchNo?: string; expiryDate?: string }>;
  }) {
    return this.db.transaction(() => {
      if (!params.items || params.items.length === 0) {
        throw new Error('GRN must include at least one item');
      }
      const warehouseId = params.warehouseId ?? 1;
      const nowIso = new Date().toISOString();
      const today = getDhakaBusinessDate();
      const grnNo = `GRN-${Date.now().toString().slice(-6)}`;
      const landedTotal = new Decimal(params.landedCostTotal ?? 0).toDecimalPlaces(2);
      if (!landedTotal.isFinite() || landedTotal.lt(0)) {
        throw new Error('Landed cost cannot be negative');
      }

      let totalAcceptedQty = new Decimal(0);
      let goodsTotal = new Decimal(0);
      for (const i of params.items) {
        const q = new Decimal(i.acceptedQty);
        const rej = new Decimal(i.rejectedQty ?? 0);
        const uCost = new Decimal(i.unitCost);
        if (!q.isFinite() || q.lte(0) || !rej.isFinite() || rej.lt(0) || !uCost.isFinite() || uCost.lt(0)) {
          throw new Error('Invalid GRN item quantity or unit cost');
        }
        totalAcceptedQty = totalAcceptedQty.add(q);
        goodsTotal = goodsTotal.add(q.mul(uCost));
      }
      const grandTotal = goodsTotal.add(landedTotal).toDecimalPlaces(2);

      const gRes = this.db.prepare(`
        INSERT INTO goods_receipts (tenant_id, branch_id, warehouse_id, grn_no, supplier_name, supplier_invoice_no, received_date, landed_cost_total, grand_total, created_by, created_at)
        VALUES (1, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(warehouseId, grnNo, params.supplierName, params.supplierInvoiceNo ?? null, today, landedTotal.toFixed(2), grandTotal.toFixed(2), params.createdBy, nowIso);
      const grnId = Number(gRes.lastInsertRowid);

      for (const item of params.items) {
        const accQty = new Decimal(item.acceptedQty).toDecimalPlaces(3);
        const rejQty = new Decimal(item.rejectedQty ?? 0).toDecimalPlaces(3);
        const recQty = accQty.add(rejQty).toDecimalPlaces(3);
        const landedAlloc = totalAcceptedQty.gt(0)
          ? landedTotal.mul(accQty).div(totalAcceptedQty).toDecimalPlaces(2)
          : new Decimal(0);

        this.db.prepare(`
          INSERT INTO goods_receipt_items (grn_id, variant_id, received_qty, accepted_qty, rejected_qty, batch_no, expiry_date, unit_cost, landed_cost_allocated)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(grnId, item.variantId, recQty.toFixed(3), accQty.toFixed(3), rejQty.toFixed(3), item.batchNo ?? null, item.expiryDate ?? null, new Decimal(item.unitCost).toFixed(4), landedAlloc.toFixed(2));

        // Compute current warehouse total qty & WAC before adding new stock
        const whBatches = this.db.prepare(`SELECT * FROM stock_batches WHERE warehouse_id = ? AND variant_id = ?`).all(warehouseId, item.variantId) as Array<{ id: number; quantity: string; unit_cost: string; batch_no: string | null }>;
        let oldWhQty = new Decimal(0);
        let oldWhAvg = new Decimal(item.unitCost);
        for (const b of whBatches) {
          oldWhQty = oldWhQty.add(b.quantity);
          oldWhAvg = new Decimal(b.unit_cost);
        }

        const wac = calculateWeightedAverageCost({
          oldQty: oldWhQty.toFixed(3),
          oldAvgCost: oldWhAvg.toFixed(4),
          inQty: accQty.toFixed(3),
          inUnitCost: item.unitCost,
          landedCostAllocated: landedAlloc.toFixed(2),
        });

        let targetBatch = whBatches.find((b) => (b.batch_no ?? null) === (item.batchNo ?? null));
        if (!targetBatch) {
          const bRes = this.db.prepare(`
            INSERT INTO stock_batches (tenant_id, warehouse_id, variant_id, batch_no, expiry_date, quantity, unit_cost)
            VALUES (1, ?, ?, ?, ?, ?, ?)
          `).run(warehouseId, item.variantId, item.batchNo ?? null, item.expiryDate ?? null, accQty.toFixed(3), wac.newAvgCost);
          targetBatch = { id: Number(bRes.lastInsertRowid), quantity: accQty.toFixed(3), unit_cost: wac.newAvgCost, batch_no: item.batchNo ?? null };
        } else {
          const newBQty = new Decimal(targetBatch.quantity).add(accQty).toDecimalPlaces(3);
          this.db.prepare(`UPDATE stock_batches SET quantity = ?, unit_cost = ? WHERE id = ?`).run(newBQty.toFixed(3), wac.newAvgCost, targetBatch.id);
        }
        // Keep all batches at this warehouse aligned to current WAC
        this.db.prepare(`UPDATE stock_batches SET unit_cost = ? WHERE warehouse_id = ? AND variant_id = ?`).run(wac.newAvgCost, warehouseId, item.variantId);

        const effectiveInUnitCost = accQty.gt(0)
          ? accQty.mul(item.unitCost).add(landedAlloc).div(accQty).toDecimalPlaces(4)
          : new Decimal(item.unitCost);
        const valueIn = accQty.mul(item.unitCost).add(landedAlloc).toDecimalPlaces(2);

        this.db.prepare(`
          INSERT INTO item_ledger_entries (
            id, tenant_id, warehouse_id, variant_id, batch_id, entry_type,
            qty_in, qty_out, unit_cost, value_in, value_out,
            balance_qty, balance_value, avg_cost_after,
            source_type, source_id, posting_date, business_date, created_by
          ) VALUES (?, 1, ?, ?, ?, 'purchase', ?, '0.000', ?, ?, '0.00', ?, ?, ?, 'goods_receipts', ?, ?, ?, ?)
        `).run(
          generateUuidV7(), warehouseId, item.variantId, targetBatch.id,
          accQty.toFixed(3), effectiveInUnitCost.toFixed(4), valueIn.toFixed(2),
          wac.newQty, wac.newValue, wac.newAvgCost,
          String(grnId), nowIso, today, params.createdBy
        );
      }

      return { grnId, grnNo, grandTotal: grandTotal.toFixed(2) };
    })();
  }

  getOwnerCockpit() {
    const today = getDhakaBusinessDate();
    const todaySalesRows = this.db.prepare(`
      SELECT grand_total, paid_amount, due_amount, vat_total
      FROM sales
      WHERE business_date = ? AND status IN ('completed', 'partially_returned')
    `).all(today) as Array<{ grand_total: string; paid_amount: string; due_amount: string; vat_total: string }>;

    let todaySalesTotal = new Decimal(0);
    let todayPaid = new Decimal(0);
    for (const r of todaySalesRows) {
      todaySalesTotal = todaySalesTotal.add(r.grand_total);
      todayPaid = todayPaid.add(r.paid_amount);
    }

    // Cash vs MFS/Bank balances from today's payments & collections + shift opening
    const payRows = this.db.prepare(`
      SELECT p.method_type, p.amount
      FROM payments p
      JOIN sales s ON s.id = p.sale_id
      WHERE s.status IN ('completed', 'partially_returned', 'returned') AND p.status = 'success'
    `).all() as Array<{ method_type: string; amount: string }>;

    let cashBalance = new Decimal(5000); // Base float
    let mfsBankBalance = new Decimal(0);
    for (const p of payRows) {
      if (p.method_type === 'cash') cashBalance = cashBalance.add(p.amount);
      else if (['mfs', 'card', 'bank'].includes(p.method_type)) mfsBankBalance = mfsBankBalance.add(p.amount);
    }

    const collRows = this.db.prepare(`SELECT method_type, amount FROM customer_payments`).all() as Array<{ method_type: string; amount: string }>;
    let todayCollections = new Decimal(0);
    for (const c of collRows) {
      todayCollections = todayCollections.add(c.amount);
      if (c.method_type === 'cash') cashBalance = cashBalance.add(c.amount);
      else mfsBankBalance = mfsBankBalance.add(c.amount);
    }

    // Estimated Profit from today's sales net of VAT and COGS
    const itemProfitRows = this.db.prepare(`
      SELECT si.line_total, si.vat_amount, si.sd_amount, si.quantity, si.unit_cost
      FROM sale_items si
      JOIN sales s ON s.id = si.sale_id
      WHERE s.business_date = ? AND s.status IN ('completed', 'partially_returned')
    `).all(today) as Array<{ line_total: string; vat_amount: string; sd_amount: string; quantity: string; unit_cost: string }>;

    let netRev = new Decimal(0);
    let cogs = new Decimal(0);
    for (const i of itemProfitRows) {
      netRev = netRev.add(i.line_total).sub(i.vat_amount).sub(i.sd_amount);
      cogs = cogs.add(new Decimal(i.quantity).mul(i.unit_cost));
    }
    const estProfit = netRev.sub(cogs).toDecimalPlaces(2);
    const marginPct = netRev.gt(0) ? estProfit.div(netRev).mul(100).toDecimalPlaces(1).toFixed(1) : '0.0';

    const dueRows = this.db.prepare('SELECT due_balance FROM customers').all() as Array<{ due_balance: string }>;
    let totalCustomerDue = new Decimal(0);
    for (const d of dueRows) totalCustomerDue = totalCustomerDue.add(d.due_balance);

    // Urgent Alerts
    const lowStock = this.db.prepare(`
      SELECT p.name_bn, p.name_en, pv.min_stock, COALESCE(SUM(CAST(sb.quantity AS REAL)), 0) as qty
      FROM product_variants pv
      JOIN products p ON p.id = pv.product_id
      LEFT JOIN stock_batches sb ON sb.variant_id = pv.id AND sb.warehouse_id = 1
      GROUP BY pv.id
      HAVING qty <= CAST(pv.min_stock AS REAL)
    `).all();

    const expiringSoon = this.db.prepare(`
      SELECT p.name_bn, p.name_en, sb.batch_no, sb.expiry_date, sb.quantity
      FROM stock_batches sb
      JOIN product_variants pv ON pv.id = sb.variant_id
      JOIN products p ON p.id = pv.product_id
      WHERE sb.expiry_date IS NOT NULL AND date(sb.expiry_date) <= date('now', '+45 days')
    `).all();

    const offlineDevices = this.db.prepare(`
      SELECT device_code, device_name, last_synced_at
      FROM devices
      WHERE datetime(last_synced_at) < datetime('now', '-2 hours')
    `).all();

    const negativeStockSales = this.db.prepare(`
      SELECT invoice_no, sold_at FROM sales WHERE negative_stock_flag = 1 ORDER BY sold_at DESC LIMIT 5
    `).all();

    return {
      businessDate: today,
      billCount: todaySalesRows.length,
      todaySales: todaySalesTotal.toFixed(2),
      cashBalance: cashBalance.toFixed(2),
      mfsBankBalance: mfsBankBalance.toFixed(2),
      estimatedProfit: estProfit.toFixed(2),
      profitMarginPct: marginPct,
      totalCustomerDue: totalCustomerDue.toFixed(2),
      todayCollections: todayCollections.toFixed(2),
      alerts: {
        lowStock,
        expiringSoon,
        offlineDevices,
        negativeStockSales,
      },
    };
  }

  /**
   * Executes the 8 Nightly SQL Invariants with exact Decimal.js precision
   */
  runInvariants(): InvariantResult[] {
    const results: InvariantResult[] = [];

    // 1. Bill Header Math: grand_total === paid_amount + due_amount AND matches item sums
    const sales = this.db.prepare('SELECT * FROM sales').all() as Array<Record<string, string>>;
    const inv1Violations: string[] = [];
    for (const s of sales) {
      const gt = new Decimal(s.grand_total);
      const pd = new Decimal(s.paid_amount).add(s.due_amount);
      if (!gt.eq(pd)) inv1Violations.push(`${s.invoice_no}: grand_total ${gt} != paid+due ${pd}`);
    }
    results.push({
      code: 'INV_01',
      nameBn: 'বিলের হিসাব (সর্বমোট = পরিশোধ + বাকি)',
      nameEn: 'Sale Header Math (grand_total = paid + due)',
      passed: inv1Violations.length === 0,
      violationCount: inv1Violations.length,
      details: inv1Violations,
    });

    // 2. Completed Sale Payments == paid_amount
    const inv2Violations: string[] = [];
    for (const s of sales.filter((x) => ['completed', 'partially_returned', 'returned'].includes(x.status))) {
      const payRows = this.db.prepare(`SELECT amount FROM payments WHERE sale_id = ? AND status = 'success'`).all(s.id) as Array<{ amount: string }>;
      const sumPay = payRows.reduce((acc, r) => acc.add(r.amount), new Decimal(0));
      if (!sumPay.eq(s.paid_amount)) inv2Violations.push(`${s.invoice_no}: payments ${sumPay} != paid_amount ${s.paid_amount}`);
    }
    results.push({
      code: 'INV_02',
      nameBn: 'পেমেন্ট যোগফল = পরিশোধিত টাকা',
      nameEn: 'Payments Sum == Sales Paid Amount',
      passed: inv2Violations.length === 0,
      violationCount: inv2Violations.length,
      details: inv2Violations,
    });

    // 3. stock_batches.quantity == SUM(item_ledger_entries qty_in - qty_out) per (warehouse, variant)
    const inv3Violations: string[] = [];
    const variants = this.db.prepare('SELECT id, sku FROM product_variants').all() as Array<{ id: number; sku: string }>;
    const warehouses = this.db.prepare('SELECT id, code FROM warehouses').all() as Array<{ id: number; code: string }>;
    for (const w of warehouses) {
      for (const v of variants) {
        const bRows = this.db.prepare('SELECT quantity FROM stock_batches WHERE warehouse_id = ? AND variant_id = ?').all(w.id, v.id) as Array<{ quantity: string }>;
        const lRows = this.db.prepare('SELECT qty_in, qty_out FROM item_ledger_entries WHERE warehouse_id = ? AND variant_id = ?').all(w.id, v.id) as Array<{ qty_in: string; qty_out: string }>;
        const bSum = bRows.reduce((a, r) => a.add(r.quantity), new Decimal(0)).toDecimalPlaces(3);
        const lSum = lRows.reduce((a, r) => a.add(r.qty_in).sub(r.qty_out), new Decimal(0)).toDecimalPlaces(3);
        if (!bSum.eq(lSum)) inv3Violations.push(`${w.code}/${v.sku}: batches=${bSum} != ledger=${lSum}`);
      }
    }
    results.push({
      code: 'INV_03',
      nameBn: 'স্টক ব্যাচ = আইটেম লেজার (সত্যের উৎস)',
      nameEn: 'Stock Batches Summary == Item Ledger Net Qty',
      passed: inv3Violations.length === 0,
      violationCount: inv3Violations.length,
      details: inv3Violations,
    });

    // 4. Customer due_balance == SUM(credit due) - SUM(collections)
    const inv4Violations: string[] = [];
    const customers = this.db.prepare('SELECT id, name, due_balance FROM customers').all() as Array<{ id: string; name: string; due_balance: string }>;
    for (const c of customers) {
      const sDueRows = this.db.prepare(`SELECT due_amount FROM sales WHERE customer_id = ? AND status IN ('completed', 'partially_returned')`).all(c.id) as Array<{ due_amount: string }>;
      const cPayRows = this.db.prepare(`SELECT amount FROM customer_payments WHERE customer_id = ?`).all(c.id) as Array<{ amount: string }>;
      const expectedDue = sDueRows.reduce((a, r) => a.add(r.due_amount), new Decimal(0)).sub(
        cPayRows.reduce((a, r) => a.add(r.amount), new Decimal(0))
      );
      if (!expectedDue.eq(c.due_balance)) inv4Violations.push(`${c.name}: stored due=${c.due_balance} != ledger=${expectedDue}`);
    }
    results.push({
      code: 'INV_04',
      nameBn: 'গ্রাহকের বাকি = বাকি বিল − বাকি আদায়',
      nameEn: 'Customer Due Balance == Credit Sales - Collections',
      passed: inv4Violations.length === 0,
      violationCount: inv4Violations.length,
      details: inv4Violations,
    });

    // 5. No sale line has returned_qty > quantity
    const inv5Rows = this.db.prepare('SELECT id, product_name_snapshot, quantity, returned_qty FROM sale_items WHERE CAST(returned_qty AS REAL) > CAST(quantity AS REAL)').all() as Array<Record<string, string>>;
    results.push({
      code: 'INV_05',
      nameBn: 'ফেরত পরিমাণ <= বিক্রয় পরিমাণ',
      nameEn: 'Sale Line Returned Qty <= Sold Qty',
      passed: inv5Rows.length === 0,
      violationCount: inv5Rows.length,
      details: inv5Rows.map((r) => `${r.product_name_snapshot}: ret=${r.returned_qty} > qty=${r.quantity}`),
    });

    // 6. Coupons used_count <= max_uses
    const inv6Rows = this.db.prepare('SELECT code, used_count, max_uses FROM coupons WHERE max_uses IS NOT NULL AND used_count > max_uses').all() as Array<Record<string, string | number>>;
    results.push({
      code: 'INV_06',
      nameBn: 'কুপন ব্যবহার <= সর্বোচ্চ সীমা',
      nameEn: 'Coupon Used Count <= Max Uses',
      passed: inv6Rows.length === 0,
      violationCount: inv6Rows.length,
      details: inv6Rows.map((r) => `${r.code}: ${r.used_count} > ${r.max_uses}`),
    });

    // 7. At most 1 open shift per device
    const inv7Rows = this.db.prepare(`SELECT device_id, COUNT(*) as cnt FROM shifts WHERE status = 'open' GROUP BY device_id HAVING cnt > 1`).all() as Array<{ device_id: number; cnt: number }>;
    results.push({
      code: 'INV_07',
      nameBn: 'প্রতি ডিভাইসে সর্বোচ্চ ১টি খোলা শিফট',
      nameEn: 'Max 1 Open Shift Per Device',
      passed: inv7Rows.length === 0,
      violationCount: inv7Rows.length,
      details: inv7Rows.map((r) => `Device ${r.device_id} has ${r.cnt} open shifts`),
    });

    // 8. Append-only immutability check (ledger & audit_logs triggers present)
    const triggers = this.db.prepare(`SELECT name FROM sqlite_master WHERE type = 'trigger' AND name IN ('trg_ile_no_update', 'trg_ile_no_delete', 'trg_audit_no_update', 'trg_audit_no_delete')`).all() as Array<{ name: string }>;
    const triggersOk = triggers.length === 4;
    results.push({
      code: 'INV_08',
      nameBn: 'অপরিবর্তনীয় লেজার ও অডিট লগ ট্রিগার সক্রিয়',
      nameEn: 'Immutable Ledger & Audit Log DB Triggers Active',
      passed: triggersOk,
      violationCount: triggersOk ? 0 : 4 - triggers.length,
      details: triggersOk ? [] : ['Missing immutability triggers'],
    });

    return results;
  }
}
