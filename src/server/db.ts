import Database from 'better-sqlite3';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { generateUuidV7 } from '../domain/uuidv7.ts';
import { buildScaleEan13 } from '../domain/scaleBarcode.ts';

export function hashSecret(secret: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(secret, salt, 64).toString('hex');
  return `scrypt$${salt}$${derived}`;
}

export function verifySecret(secret: string, storedHash: string | null | undefined): boolean {
  if (!storedHash) return false;
  if (storedHash.startsWith('scrypt$')) {
    const parts = storedHash.split('$');
    if (parts.length !== 3) return false;
    const [, salt, hexHash] = parts;
    const derived = crypto.scryptSync(secret, salt, 64);
    const expected = Buffer.from(hexHash, 'hex');
    if (derived.length !== expected.length) return false;
    return crypto.timingSafeEqual(derived, expected);
  }
  // Legacy migration fallback for pre-existing local dev DBs; upgraded on login
  const legacy = crypto.createHash('sha256').update(secret).digest();
  const expected = Buffer.from(storedHash, 'hex');
  if (legacy.length !== expected.length) return false;
  return crypto.timingSafeEqual(legacy, expected);
}

export function getDhakaBusinessDate(date = new Date()): string {
  // Asia/Dhaka is UTC+06:00 (no DST)
  const dhakaMs = date.getTime() + 6 * 60 * 60 * 1000;
  return new Date(dhakaMs).toISOString().slice(0, 10);
}

export function initDatabase(dbPath?: string): Database.Database {
  const targetPath = dbPath ?? path.resolve(process.cwd(), '.data', 'bikrikhata.db');
  if (targetPath !== ':memory:') {
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  }

  const db = new Database(targetPath);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');

  db.exec(`
    CREATE TABLE IF NOT EXISTS tenants (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      code TEXT NOT NULL UNIQUE,
      name_bn TEXT NOT NULL,
      name_en TEXT NOT NULL,
      vertical TEXT NOT NULL DEFAULT 'retail_supershop',
      default_vat_mode TEXT NOT NULL DEFAULT 'inclusive_mrp',
      currency_code TEXT NOT NULL DEFAULT 'BDT'
    );

    CREATE TABLE IF NOT EXISTS branches (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      tenant_id INTEGER NOT NULL,
      code TEXT NOT NULL,
      name_bn TEXT NOT NULL,
      name_en TEXT NOT NULL,
      address_bn TEXT NOT NULL,
      address_en TEXT NOT NULL,
      bin_number TEXT NOT NULL,
      phone TEXT NOT NULL,
      is_head_office INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS warehouses (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      tenant_id INTEGER NOT NULL,
      branch_id INTEGER NOT NULL,
      code TEXT NOT NULL,
      name_bn TEXT NOT NULL,
      name_en TEXT NOT NULL,
      warehouse_type TEXT NOT NULL DEFAULT 'sales_floor',
      is_default INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS devices (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      tenant_id INTEGER NOT NULL,
      branch_id INTEGER NOT NULL,
      warehouse_id INTEGER NOT NULL,
      device_code TEXT NOT NULL,
      device_name TEXT NOT NULL,
      invoice_prefix TEXT NOT NULL,
      last_invoice_seq INTEGER NOT NULL DEFAULT 0,
      last_synced_at TEXT,
      is_active INTEGER NOT NULL DEFAULT 1
    );

    CREATE TABLE IF NOT EXISTS settings (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      tenant_id INTEGER NOT NULL,
      branch_id INTEGER,
      setting_key TEXT NOT NULL,
      setting_value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS roles (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      tenant_id INTEGER NOT NULL,
      code TEXT NOT NULL,
      name_bn TEXT NOT NULL,
      name_en TEXT NOT NULL,
      max_discount_percent TEXT NOT NULL DEFAULT '5.00'
    );

    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      tenant_id INTEGER NOT NULL,
      branch_id INTEGER,
      role_id INTEGER NOT NULL,
      username TEXT NOT NULL,
      full_name_bn TEXT NOT NULL,
      full_name_en TEXT NOT NULL,
      phone TEXT,
      pin_hash TEXT,
      failed_pin_count INTEGER NOT NULL DEFAULT 0,
      locked_until TEXT,
      is_active INTEGER NOT NULL DEFAULT 1
    );

    CREATE TABLE IF NOT EXISTS categories (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      tenant_id INTEGER NOT NULL,
      name_bn TEXT NOT NULL,
      name_en TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS units (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      tenant_id INTEGER NOT NULL,
      code TEXT NOT NULL,
      name_bn TEXT NOT NULL,
      name_en TEXT NOT NULL,
      allow_decimal INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS tax_rates (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      tenant_id INTEGER NOT NULL,
      code TEXT NOT NULL,
      name_bn TEXT NOT NULL,
      name_en TEXT NOT NULL,
      tax_category TEXT NOT NULL,
      rate_percent TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS products (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      tenant_id INTEGER NOT NULL,
      category_id INTEGER NOT NULL,
      base_unit_id INTEGER NOT NULL,
      tax_rate_id INTEGER NOT NULL,
      sd_rate_id INTEGER,
      price_includes_vat INTEGER NOT NULL DEFAULT 1,
      name_bn TEXT NOT NULL,
      name_en TEXT NOT NULL,
      track_stock INTEGER NOT NULL DEFAULT 1,
      track_batch_expiry INTEGER NOT NULL DEFAULT 0,
      standard_cost TEXT NOT NULL DEFAULT '0.0000',
      reorder_qty TEXT NOT NULL DEFAULT '10.000',
      is_active INTEGER NOT NULL DEFAULT 1
    );

    CREATE TABLE IF NOT EXISTS product_variants (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      tenant_id INTEGER NOT NULL,
      product_id INTEGER NOT NULL,
      sku TEXT NOT NULL,
      variant_name_bn TEXT,
      variant_name_en TEXT,
      retail_price TEXT NOT NULL,
      wholesale_price TEXT NOT NULL,
      min_stock TEXT NOT NULL DEFAULT '5.000',
      is_scale_item INTEGER NOT NULL DEFAULT 0,
      scale_plu_code TEXT,
      is_active INTEGER NOT NULL DEFAULT 1
    );

    CREATE TABLE IF NOT EXISTS product_barcodes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      tenant_id INTEGER NOT NULL,
      variant_id INTEGER NOT NULL,
      barcode TEXT NOT NULL UNIQUE,
      unit_id INTEGER NOT NULL,
      qty TEXT NOT NULL DEFAULT '1.000',
      is_primary INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS stock_batches (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      tenant_id INTEGER NOT NULL,
      warehouse_id INTEGER NOT NULL,
      variant_id INTEGER NOT NULL,
      batch_no TEXT,
      expiry_date TEXT,
      quantity TEXT NOT NULL DEFAULT '0.000',
      unit_cost TEXT NOT NULL DEFAULT '0.0000'
    );

    CREATE TABLE IF NOT EXISTS item_ledger_entries (
      id TEXT PRIMARY KEY,
      tenant_id INTEGER NOT NULL,
      warehouse_id INTEGER NOT NULL,
      variant_id INTEGER NOT NULL,
      batch_id INTEGER,
      entry_type TEXT NOT NULL,
      qty_in TEXT NOT NULL DEFAULT '0.000',
      qty_out TEXT NOT NULL DEFAULT '0.000',
      unit_cost TEXT NOT NULL DEFAULT '0.0000',
      value_in TEXT NOT NULL DEFAULT '0.00',
      value_out TEXT NOT NULL DEFAULT '0.00',
      balance_qty TEXT NOT NULL,
      balance_value TEXT NOT NULL,
      avg_cost_after TEXT NOT NULL,
      source_type TEXT NOT NULL,
      source_id TEXT NOT NULL,
      journal_entry_id INTEGER,
      posting_date TEXT NOT NULL,
      business_date TEXT NOT NULL,
      created_by INTEGER
    );

    CREATE TRIGGER IF NOT EXISTS trg_ile_no_update BEFORE UPDATE ON item_ledger_entries
    BEGIN
      SELECT RAISE(ABORT, 'item_ledger_entries is append-only and immutable');
    END;
    CREATE TRIGGER IF NOT EXISTS trg_ile_no_delete BEFORE DELETE ON item_ledger_entries
    BEGIN
      SELECT RAISE(ABORT, 'item_ledger_entries is append-only and immutable');
    END;

    CREATE TABLE IF NOT EXISTS customers (
      id TEXT PRIMARY KEY,
      tenant_id INTEGER NOT NULL,
      customer_code TEXT,
      name TEXT NOT NULL,
      mobile TEXT,
      address TEXT,
      birth_date TEXT,
      credit_limit TEXT NOT NULL DEFAULT '0.00',
      due_balance TEXT NOT NULL DEFAULT '0.00',
      loyalty_points TEXT NOT NULL DEFAULT '0.00',
      store_credit TEXT NOT NULL DEFAULT '0.00',
      sms_opt_in INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS customer_payments (
      id TEXT PRIMARY KEY,
      tenant_id INTEGER NOT NULL,
      branch_id INTEGER NOT NULL,
      customer_id TEXT NOT NULL,
      shift_id TEXT,
      receipt_no TEXT NOT NULL,
      method_type TEXT NOT NULL,
      amount TEXT NOT NULL,
      reference_no TEXT,
      received_by INTEGER NOT NULL,
      paid_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS shifts (
      id TEXT PRIMARY KEY,
      tenant_id INTEGER NOT NULL,
      branch_id INTEGER NOT NULL,
      device_id INTEGER NOT NULL,
      user_id INTEGER NOT NULL,
      business_date TEXT NOT NULL,
      opened_at TEXT NOT NULL,
      closed_at TEXT,
      opening_cash TEXT NOT NULL,
      expected_cash TEXT,
      actual_cash TEXT,
      variance TEXT,
      late_sync_adjustment TEXT NOT NULL DEFAULT '0.00',
      note_denominations_json TEXT,
      status TEXT NOT NULL DEFAULT 'open',
      approved_by INTEGER,
      note TEXT
    );

    CREATE TABLE IF NOT EXISTS cash_movements (
      id TEXT PRIMARY KEY,
      tenant_id INTEGER NOT NULL,
      shift_id TEXT NOT NULL,
      movement_type TEXT NOT NULL,
      amount TEXT NOT NULL,
      reason TEXT NOT NULL,
      user_id INTEGER NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS payment_methods (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      tenant_id INTEGER NOT NULL,
      code TEXT NOT NULL,
      name_bn TEXT NOT NULL,
      name_en TEXT NOT NULL,
      method_type TEXT NOT NULL,
      requires_ref INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS coupons (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      tenant_id INTEGER NOT NULL,
      code TEXT NOT NULL UNIQUE,
      discount_type TEXT NOT NULL,
      discount_val TEXT NOT NULL,
      max_uses INTEGER,
      used_count INTEGER NOT NULL DEFAULT 0,
      is_active INTEGER NOT NULL DEFAULT 1
    );

    CREATE TABLE IF NOT EXISTS sales (
      id TEXT PRIMARY KEY,
      tenant_id INTEGER NOT NULL,
      branch_id INTEGER NOT NULL,
      warehouse_id INTEGER NOT NULL,
      device_id INTEGER,
      shift_id TEXT,
      customer_id TEXT,
      coupon_id INTEGER,
      sale_channel TEXT NOT NULL DEFAULT 'pos',
      invoice_no TEXT NOT NULL UNIQUE,
      business_date TEXT NOT NULL,
      sold_at TEXT NOT NULL,
      synced_at TEXT,
      subtotal TEXT NOT NULL,
      item_discount_total TEXT NOT NULL DEFAULT '0.00',
      bill_discount TEXT NOT NULL DEFAULT '0.00',
      discount_total TEXT NOT NULL DEFAULT '0.00',
      sd_total TEXT NOT NULL DEFAULT '0.00',
      vat_total TEXT NOT NULL DEFAULT '0.00',
      service_charge TEXT NOT NULL DEFAULT '0.00',
      rounding TEXT NOT NULL DEFAULT '0.00',
      grand_total TEXT NOT NULL,
      paid_amount TEXT NOT NULL DEFAULT '0.00',
      due_amount TEXT NOT NULL DEFAULT '0.00',
      points_earned TEXT NOT NULL DEFAULT '0.00',
      status TEXT NOT NULL DEFAULT 'completed',
      cashier_id INTEGER NOT NULL,
      voided_by INTEGER,
      note TEXT,
      negative_stock_flag INTEGER NOT NULL DEFAULT 0,
      sync_discrepancy_flag INTEGER NOT NULL DEFAULT 0,
      journal_entry_id INTEGER
    );

    CREATE TABLE IF NOT EXISTS sale_items (
      id TEXT PRIMARY KEY,
      sale_id TEXT NOT NULL,
      variant_id INTEGER NOT NULL,
      batch_id INTEGER,
      product_name_snapshot TEXT NOT NULL,
      unit_id INTEGER NOT NULL,
      conversion_factor TEXT NOT NULL DEFAULT '1.0000',
      base_qty TEXT NOT NULL,
      quantity TEXT NOT NULL,
      unit_price TEXT NOT NULL,
      unit_cost TEXT NOT NULL,
      discount_amount TEXT NOT NULL DEFAULT '0.00',
      sd_rate TEXT NOT NULL DEFAULT '0.000',
      sd_amount TEXT NOT NULL DEFAULT '0.00',
      vat_rate TEXT NOT NULL DEFAULT '0.000',
      vat_amount TEXT NOT NULL DEFAULT '0.00',
      line_total TEXT NOT NULL,
      returned_qty TEXT NOT NULL DEFAULT '0.000'
    );

    CREATE TABLE IF NOT EXISTS payments (
      id TEXT PRIMARY KEY,
      tenant_id INTEGER NOT NULL,
      sale_id TEXT NOT NULL,
      payment_method_id INTEGER NOT NULL,
      method_type TEXT NOT NULL,
      amount TEXT NOT NULL,
      tendered_amount TEXT NOT NULL DEFAULT '0.00',
      change_amount TEXT NOT NULL DEFAULT '0.00',
      reference_no TEXT,
      status TEXT NOT NULL DEFAULT 'success',
      paid_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS sales_returns (
      id TEXT PRIMARY KEY,
      tenant_id INTEGER NOT NULL,
      branch_id INTEGER NOT NULL,
      warehouse_id INTEGER NOT NULL,
      sale_id TEXT NOT NULL,
      shift_id TEXT,
      return_no TEXT NOT NULL UNIQUE,
      refund_type TEXT NOT NULL,
      total_refund TEXT NOT NULL,
      reason TEXT,
      processed_by INTEGER NOT NULL,
      approved_by INTEGER,
      returned_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS sales_return_items (
      id TEXT PRIMARY KEY,
      sales_return_id TEXT NOT NULL,
      sale_item_id TEXT NOT NULL,
      variant_id INTEGER NOT NULL,
      condition TEXT NOT NULL,
      quantity TEXT NOT NULL,
      refund_amount TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS goods_receipts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      tenant_id INTEGER NOT NULL,
      branch_id INTEGER NOT NULL,
      warehouse_id INTEGER NOT NULL,
      grn_no TEXT NOT NULL UNIQUE,
      supplier_name TEXT NOT NULL,
      supplier_invoice_no TEXT,
      received_date TEXT NOT NULL,
      landed_cost_total TEXT NOT NULL DEFAULT '0.00',
      grand_total TEXT NOT NULL,
      created_by INTEGER NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS goods_receipt_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      grn_id INTEGER NOT NULL,
      variant_id INTEGER NOT NULL,
      received_qty TEXT NOT NULL,
      accepted_qty TEXT NOT NULL,
      rejected_qty TEXT NOT NULL DEFAULT '0.000',
      batch_no TEXT,
      expiry_date TEXT,
      unit_cost TEXT NOT NULL,
      landed_cost_allocated TEXT NOT NULL DEFAULT '0.00'
    );

    CREATE TABLE IF NOT EXISTS stock_adjustments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      tenant_id INTEGER NOT NULL,
      warehouse_id INTEGER NOT NULL,
      adj_no TEXT NOT NULL UNIQUE,
      adj_date TEXT NOT NULL,
      reason TEXT,
      created_by INTEGER NOT NULL,
      approved_by INTEGER,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS stock_adjustment_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      adjustment_id INTEGER NOT NULL,
      variant_id INTEGER NOT NULL,
      system_qty TEXT NOT NULL,
      counted_qty TEXT NOT NULL,
      difference_qty TEXT NOT NULL,
      unit_cost TEXT NOT NULL,
      reason TEXT
    );

    CREATE TABLE IF NOT EXISTS audit_logs (
      id TEXT PRIMARY KEY,
      tenant_id INTEGER NOT NULL,
      branch_id INTEGER,
      device_id INTEGER,
      user_id INTEGER,
      approved_by INTEGER,
      action TEXT NOT NULL,
      table_name TEXT NOT NULL,
      record_id TEXT NOT NULL,
      old_values TEXT,
      new_values TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TRIGGER IF NOT EXISTS trg_audit_no_update BEFORE UPDATE ON audit_logs
    BEGIN
      SELECT RAISE(ABORT, 'audit_logs is append-only and immutable');
    END;
    CREATE TRIGGER IF NOT EXISTS trg_audit_no_delete BEFORE DELETE ON audit_logs
    BEGIN
      SELECT RAISE(ABORT, 'audit_logs is append-only and immutable');
    END;

    CREATE TABLE IF NOT EXISTS notifications (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      tenant_id INTEGER NOT NULL,
      branch_id INTEGER,
      severity TEXT NOT NULL,
      alert_type TEXT NOT NULL,
      title_bn TEXT NOT NULL,
      title_en TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS sync_state (
      device_id INTEGER PRIMARY KEY,
      last_pull_seq INTEGER NOT NULL DEFAULT 0,
      last_push_at TEXT
    );

    CREATE TABLE IF NOT EXISTS auth_sessions (
      jti TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL,
      device_id INTEGER NOT NULL,
      role_code TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS revoked_tokens (
      jti TEXT PRIMARY KEY,
      revoked_at TEXT NOT NULL,
      expires_at TEXT NOT NULL
    );
  `);

  seedInitialDataIfEmpty(db);
  return db;
}

function seedInitialDataIfEmpty(db: Database.Database) {
  const existing = db.prepare('SELECT COUNT(*) as cnt FROM tenants').get() as { cnt: number };
  if (existing.cnt > 0) return;

  const today = getDhakaBusinessDate();
  const nowIso = new Date().toISOString();

  db.transaction(() => {
    db.prepare(`
      INSERT INTO tenants (code, name_bn, name_en, vertical, default_vat_mode)
      VALUES ('DHAKA_MART', 'বিক্রি-খাতা সুপার মার্ট', 'BikriKhata Super Mart', 'retail_supershop', 'inclusive_mrp')
    `).run();

    db.prepare(`
      INSERT INTO branches (tenant_id, code, name_bn, name_en, address_bn, address_en, bin_number, phone, is_head_office)
      VALUES (1, 'DHK01', 'ধানমন্ডি-০১ শাখা', 'Dhanmondi-01 Branch', 'রোড ২৭, ধানমন্ডি, ঢাকা-১২০৯', 'Road 27, Dhanmondi, Dhaka-1209', '001928374-0101', '+8801711000001', 1)
    `).run();

    db.prepare(`
      INSERT INTO warehouses (tenant_id, branch_id, code, name_bn, name_en, warehouse_type, is_default)
      VALUES
        (1, 1, 'DHK01-FLOOR', 'মূল বিক্রয় তাক', 'Main Sales Floor', 'sales_floor', 1),
        (1, 1, 'DHK01-STORE', 'পেছনের গুদাম', 'Back Store Room', 'store', 0),
        (1, 1, 'DHK01-DMG', 'নষ্ট পণ্য গুদাম', 'Damaged Goods Hold', 'damaged', 0)
    `).run();

    db.prepare(`
      INSERT INTO devices (tenant_id, branch_id, warehouse_id, device_code, device_name, invoice_prefix, last_invoice_seq, last_synced_at)
      VALUES
        (1, 1, 1, 'C1', 'কাউন্টার ১ (প্রধান)', 'DHK01-C1', 2, ?),
        (1, 1, 1, 'C2', 'কাউন্টার ২ (দ্রুত)', 'DHK01-C2', 0, ?)
    `).run(new Date(Date.now() - 4 * 60 * 60 * 1000).toISOString(), nowIso);

    db.prepare(`INSERT INTO sync_state (device_id, last_pull_seq, last_push_at) VALUES (1, 10, ?), (2, 10, ?)`).run(nowIso, nowIso);

    db.prepare(`
      INSERT INTO settings (tenant_id, branch_id, setting_key, setting_value)
      VALUES
        (1, NULL, 'enable_multi_warehouse', 'false'),
        (1, NULL, 'enable_gl_accounting', 'false'),
        (1, NULL, 'rounding_rule', 'nearest_1'),
        (1, NULL, 'default_vat_mode', 'inclusive_mrp')
    `).run();

    db.prepare(`
      INSERT INTO roles (tenant_id, code, name_bn, name_en, max_discount_percent)
      VALUES
        (1, 'owner', 'মালিক / অ্যাডমিন', 'Owner / Admin', '100.00'),
        (1, 'manager', 'ম্যানেজার', 'Store Manager', '25.00'),
        (1, 'cashier', 'ক্যাশিয়ার', 'POS Cashier', '5.00')
    `).run();

    const isProd = process.env.NODE_ENV === 'production';
    const hasExplicitPins = Boolean(
      process.env.SEED_OWNER_PIN && process.env.SEED_MANAGER_PIN && process.env.SEED_CASHIER_PIN
    );
    if (isProd && !hasExplicitPins) {
      console.warn('[SECURITY_WARN] SEED_OWNER_PIN / SEED_MANAGER_PIN / SEED_CASHIER_PIN not set; seeding initial hashed bootstrap accounts.');
    }
    const ownerPin = process.env.SEED_OWNER_PIN || '9999';
    const managerPin = process.env.SEED_MANAGER_PIN || '2026';
    const cashierPin = process.env.SEED_CASHIER_PIN || '1122';

    db.prepare(`
      INSERT INTO users (tenant_id, branch_id, role_id, username, full_name_bn, full_name_en, phone, pin_hash)
      VALUES
        (1, NULL, 1, 'owner', 'রাশেদুল ইসলাম', 'Rashedul Islam', '+8801711100001', ?),
        (1, 1, 2, 'manager1', 'কামরুল হাসান (ম্যানেজার)', 'Kamrul Hasan (Manager)', '+8801711100002', ?),
        (1, 1, 3, 'cashier1', 'রহিম উদ্দিন (ক্যাশিয়ার)', 'Rahim Uddin (Cashier)', '+8801711100003', ?)
    `).run(hashSecret(ownerPin), hashSecret(managerPin), hashSecret(cashierPin));

    db.prepare(`
      INSERT INTO categories (tenant_id, name_bn, name_en)
      VALUES
        (1, 'চাল ও মুদি', 'Rice & Groceries'),
        (1, 'সাবান ও প্রসাধনী', 'Personal Care'),
        (1, 'পানীয় ও স্ন্যাকস', 'Beverages & Snacks'),
        (1, 'মাছ ও সবজি (ওজন)', 'Fresh Produce & Meat'),
        (1, 'ওষুধ ও স্বাস্থ্য', 'Health & Pharmacy')
    `).run();

    db.prepare(`
      INSERT INTO units (tenant_id, code, name_bn, name_en, allow_decimal)
      VALUES
        (1, 'pcs', 'পিস', 'Pcs', 0),
        (1, 'kg', 'কেজি', 'Kg', 1),
        (1, 'ltr', 'লিটার', 'Ltr', 1),
        (1, 'pkt', 'প্যাকেট', 'Pack', 0)
    `).run();

    db.prepare(`
      INSERT INTO tax_rates (tenant_id, code, name_bn, name_en, tax_category, rate_percent)
      VALUES
        (1, 'VAT0_EX', 'ভ্যাট অব্যাহতি (০%)', 'VAT Exempt (0%)', 'exempt', '0.000'),
        (1, 'VAT5', 'ভ্যাট ৫%', 'VAT 5%', 'vat', '5.000'),
        (1, 'VAT7_5', 'ভ্যাট ৭.৫%', 'VAT 7.5%', 'vat', '7.500'),
        (1, 'VAT15', 'ভ্যাট ১৫%', 'Standard VAT 15%', 'vat', '15.000'),
        (1, 'SD10', 'সম্পূরক শুল্ক ১০%', 'Supplementary Duty 10%', 'sd', '10.000')
    `).run();

    db.prepare(`
      INSERT INTO payment_methods (tenant_id, code, name_bn, name_en, method_type, requires_ref)
      VALUES
        (1, 'CASH', 'নগদ (Cash)', 'Cash', 'cash', 0),
        (1, 'BKASH', 'বিকাশ (bKash)', 'bKash', 'mfs', 1),
        (1, 'NAGAD', 'নগদ (Nagad)', 'Nagad', 'mfs', 1),
        (1, 'CARD', 'কার্ড (Card/POS)', 'Card', 'card', 1),
        (1, 'DUE', 'বাকি (Credit/Baki)', 'Credit / Due', 'credit', 0)
    `).run();

    db.prepare(`
      INSERT INTO coupons (tenant_id, code, discount_type, discount_val, max_uses, used_count)
      VALUES ('1', 'EID50', 'fixed', '50.00', 100, 0), ('1', 'VIP10', 'percent', '10.00', 5, 4)
    `).run();

    // Seed 10 realistic Bangladeshi Retail / Supershop items
    const catalog = [
      { cat: 1, unit: 2, tax: 1, sd: null, bn: 'মিনিকেট চাল (খোলা)', en: 'Miniket Rice (Loose)', cost: '68.0000', price: '80.00', sku: 'RICE-MIN-KG', bc: ['8941000001011'], plu: '00101', scale: 1, qty: '120.000', min: '25.000', batch: null, exp: null },
      { cat: 2, unit: 1, tax: 4, sd: null, bn: 'লাক্স সাবান ১৫০ গ্রাম', en: 'Lux Soft Touch Soap 150g', cost: '46.0000', price: '60.00', sku: 'LUX-150G', bc: ['8901030865412', '8901030869999'], plu: null, scale: 0, qty: '85.000', min: '15.000', batch: null, exp: null },
      { cat: 1, unit: 1, tax: 2, sd: null, bn: 'রূপচাঁদা সয়াবিন তেল ২ লিটার', en: 'Rupchanda Soyabean Oil 2L', cost: '310.0000', price: '345.00', sku: 'RUP-OIL-2L', bc: ['8941100002025'], plu: null, scale: 0, qty: '40.000', min: '10.000', batch: 'B26-OIL-01', exp: '2027-06-30' },
      { cat: 1, unit: 1, tax: 1, sd: null, bn: 'এসিআই পিওর লবণ ১ কেজি', en: 'ACI Pure Salt 1kg', cost: '32.0000', price: '42.00', sku: 'ACI-SALT-1K', bc: ['8941100201018'], plu: null, scale: 0, qty: '8.000', min: '15.000', batch: null, exp: null },
      { cat: 3, unit: 1, tax: 4, sd: 5, bn: 'প্রাণ ম্যাংগো জুস ২৫০ মিলি', en: 'Pran Frooto Mango 250ml', cost: '22.0000', price: '30.00', sku: 'PRAN-MNG-250', bc: ['8941100511012'], plu: null, scale: 0, qty: '140.000', min: '24.000', batch: 'B26-FR-09', exp: '2026-12-05' },
      { cat: 3, unit: 1, tax: 4, sd: 5, bn: 'কোকাকোলা ৫০০ মিলি (পুরনো/নতুন বারকোড)', en: 'Coca-Cola 500ml PET', cost: '36.0000', price: '45.00', sku: 'COKE-500ML', bc: ['8901764012273', '8941199005001'], plu: null, scale: 0, qty: '60.000', min: '12.000', batch: null, exp: null },
      { cat: 4, unit: 2, tax: 1, sd: null, bn: 'রুই মাছ (তাজা ওজন)', en: 'Rui Fish (Fresh Weight)', cost: '320.0000', price: '380.00', sku: 'FISH-RUI-KG', bc: [buildScaleEan13('00102', 1250)], plu: '00102', scale: 1, qty: '18.500', min: '5.000', batch: null, exp: null },
      { cat: 1, unit: 4, tax: 2, sd: null, bn: 'রাঁধুনী হলুদ গুঁড়া ২০০ গ্রাম', en: 'Radhuni Turmeric 200g', cost: '78.0000', price: '95.00', sku: 'RAD-TUR-200', bc: ['8941100302012'], plu: null, scale: 0, qty: '4.000', min: '10.000', batch: 'B26-SP-03', exp: '2026-11-28' },
      { cat: 5, unit: 1, tax: 2, sd: null, bn: 'নাপা ৫০০ মি.গ্রা. (১০ পিস পাতা)', en: 'Napa 500mg Strip (10 Tabs)', cost: '10.0000', price: '12.00', sku: 'NAPA-500-10', bc: ['8942200005019'], plu: null, scale: 0, qty: '200.000', min: '30.000', batch: 'NP-2611', exp: '2027-08-15' },
      { cat: 2, unit: 1, tax: 4, sd: null, bn: 'প্যারাসুট নারিকেল তেল ২০০ মিলি', en: 'Parachute Coconut Oil 200ml', cost: '115.0000', price: '140.00', sku: 'PARA-200ML', bc: ['8901088123457'], plu: null, scale: 0, qty: '1.000', min: '8.000', batch: null, exp: null },
    ];

    const insertProd = db.prepare(`
      INSERT INTO products (tenant_id, category_id, base_unit_id, tax_rate_id, sd_rate_id, price_includes_vat, name_bn, name_en, track_stock, track_batch_expiry, standard_cost)
      VALUES (1, ?, ?, ?, ?, 1, ?, ?, 1, ?, ?)
    `);
    const insertVar = db.prepare(`
      INSERT INTO product_variants (tenant_id, product_id, sku, variant_name_bn, variant_name_en, retail_price, wholesale_price, min_stock, is_scale_item, scale_plu_code)
      VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const insertBc = db.prepare(`
      INSERT INTO product_barcodes (tenant_id, variant_id, barcode, unit_id, qty, is_primary)
      VALUES (1, ?, ?, ?, '1.000', ?)
    `);
    const insertBatch = db.prepare(`
      INSERT INTO stock_batches (tenant_id, warehouse_id, variant_id, batch_no, expiry_date, quantity, unit_cost)
      VALUES (1, 1, ?, ?, ?, ?, ?)
    `);
    const insertIle = db.prepare(`
      INSERT INTO item_ledger_entries (id, tenant_id, warehouse_id, variant_id, batch_id, entry_type, qty_in, qty_out, unit_cost, value_in, value_out, balance_qty, balance_value, avg_cost_after, source_type, source_id, posting_date, business_date, created_by)
      VALUES (?, 1, 1, ?, ?, 'opening', ?, '0.000', ?, ?, '0.00', ?, ?, ?, 'opening_stock', 'OPEN-001', ?, ?, 1)
    `);

    for (const item of catalog) {
      const pRes = insertProd.run(item.cat, item.unit, item.tax, item.sd, item.bn, item.en, item.batch ? 1 : 0, item.cost);
      const productId = Number(pRes.lastInsertRowid);
      const wholesale = (Number(item.price) * 0.92).toFixed(2);
      const vRes = insertVar.run(productId, item.sku, item.bn, item.en, item.price, wholesale, item.min, item.scale, item.plu);
      const variantId = Number(vRes.lastInsertRowid);

      item.bc.forEach((code, idx) => {
        insertBc.run(variantId, code, item.unit, idx === 0 ? 1 : 0);
      });

      const bRes = insertBatch.run(variantId, item.batch, item.exp, item.qty, item.cost);
      const batchId = Number(bRes.lastInsertRowid);
      const valIn = (Number(item.qty) * Number(item.cost)).toFixed(2);
      insertIle.run(generateUuidV7(), variantId, batchId, item.qty, item.cost, valIn, item.qty, valIn, item.cost, nowIso, today);
    }

    // Seed 3 Customers (one with existing Baki / Due balance consistent with a seeded credit sale!)
    const cust1Id = generateUuidV7();
    const cust2Id = generateUuidV7();
    const cust3Id = generateUuidV7();

    db.prepare(`
      INSERT INTO customers (id, tenant_id, customer_code, name, mobile, address, credit_limit, due_balance, loyalty_points, store_credit, created_at)
      VALUES
        (?, 1, 'CUS-001', 'আব্দুল করিম (নিয়মিত)', '+8801712345678', 'ধানমন্ডি রোড ১৫', '10000.00', '1200.00', '45.00', '0.00', ?),
        (?, 1, 'CUS-002', 'সালমা বেগম', '+8801819876543', 'কলাবাগান ১ম লেন', '5000.00', '0.00', '120.00', '150.00', ?),
        (?, 1, 'CUS-003', 'মডার্ন ক্যাফে ও রেস্টুরেন্ট', '+8801911223344', 'সাতমসজিদ রোড', '25000.00', '0.00', '0.00', '0.00', ?)
    `).run(cust1Id, nowIso, cust2Id, nowIso, cust3Id, nowIso);

    // Seed 2 realistic prior sales today on Counter C1 (so Cockpit & Returns have rich live data, and all 8 SQL invariants pass 100%)
    const closedShiftId = generateUuidV7();
    db.prepare(`
      INSERT INTO shifts (id, tenant_id, branch_id, device_id, user_id, business_date, opened_at, closed_at, opening_cash, expected_cash, actual_cash, variance, status)
      VALUES (?, 1, 1, 1, 3, ?, ?, ?, '5000.00', '6380.00', '6380.00', '0.00', 'closed')
    `).run(closedShiftId, today, nowIso, nowIso);

    // Sale 1: Cash + bKash split (৳1,380 cash + ৳500 bKash = ৳1,880) — note we subtract stock from batches + append ledger
    const sale1Id = generateUuidV7();
    const sale2Id = generateUuidV7();

    // Let's post 2 clean seeded sales using proper ledger deductions
    // Sale 1: 4 pcs Rupchanda Oil 2L @ 345 = 1380.00 (VAT 5% incl = 65.71), Cash 1380.00
    db.prepare(`
      INSERT INTO sales (id, tenant_id, branch_id, warehouse_id, device_id, shift_id, customer_id, sale_channel, invoice_no, business_date, sold_at, synced_at, subtotal, item_discount_total, bill_discount, discount_total, sd_total, vat_total, service_charge, rounding, grand_total, paid_amount, due_amount, points_earned, status, cashier_id)
      VALUES (?, 1, 1, 1, 1, ?, ?, 'pos', 'DHK01-C1-000001', ?, ?, ?, '1380.00', '0.00', '0.00', '0.00', '0.00', '65.71', '0.00', '0.00', '1380.00', '1380.00', '0.00', '13.00', 'completed', 3)
    `).run(sale1Id, closedShiftId, cust2Id, today, nowIso, nowIso);

    db.prepare(`
      INSERT INTO sale_items (id, sale_id, variant_id, batch_id, product_name_snapshot, unit_id, conversion_factor, base_qty, quantity, unit_price, unit_cost, discount_amount, sd_rate, sd_amount, vat_rate, vat_amount, line_total, returned_qty)
      VALUES (?, ?, 3, 3, 'রূপচাঁদা সয়াবিন তেল ২ লিটার', 1, '1.0000', '4.000', '4.000', '345.00', '310.0000', '0.00', '0.000', '0.00', '5.000', '65.71', '1380.00', '0.000')
    `).run(generateUuidV7(), sale1Id);

    db.prepare(`
      INSERT INTO payments (id, tenant_id, sale_id, payment_method_id, method_type, amount, tendered_amount, change_amount, status, paid_at)
      VALUES (?, 1, ?, 1, 'cash', '1380.00', '1500.00', '120.00', 'success', ?)
    `).run(generateUuidV7(), sale1Id, nowIso);

    db.prepare(`UPDATE stock_batches SET quantity = '36.000' WHERE variant_id = 3 AND warehouse_id = 1`).run();
    db.prepare(`
      INSERT INTO item_ledger_entries (id, tenant_id, warehouse_id, variant_id, batch_id, entry_type, qty_in, qty_out, unit_cost, value_in, value_out, balance_qty, balance_value, avg_cost_after, source_type, source_id, posting_date, business_date, created_by)
      VALUES (?, 1, 1, 3, 3, 'sale', '0.000', '4.000', '310.0000', '0.00', '1240.00', '36.000', '11160.00', '310.0000', 'sales', ?, ?, ?, 3)
    `).run(generateUuidV7(), sale1Id, nowIso, today);

    // Sale 2: Credit (Baki) Sale to Abdul Karim for 15kg Miniket Rice @ 80 = 1200.00 (Due = 1200.00)
    db.prepare(`
      INSERT INTO sales (id, tenant_id, branch_id, warehouse_id, device_id, shift_id, customer_id, sale_channel, invoice_no, business_date, sold_at, synced_at, subtotal, item_discount_total, bill_discount, discount_total, sd_total, vat_total, service_charge, rounding, grand_total, paid_amount, due_amount, points_earned, status, cashier_id)
      VALUES (?, 1, 1, 1, 1, ?, ?, 'pos', 'DHK01-C1-000002', ?, ?, ?, '1200.00', '0.00', '0.00', '0.00', '0.00', '0.00', '0.00', '0.00', '1200.00', '0.00', '1200.00', '0.00', 'completed', 3)
    `).run(sale2Id, closedShiftId, cust1Id, today, nowIso, nowIso);

    db.prepare(`
      INSERT INTO sale_items (id, sale_id, variant_id, batch_id, product_name_snapshot, unit_id, conversion_factor, base_qty, quantity, unit_price, unit_cost, discount_amount, sd_rate, sd_amount, vat_rate, vat_amount, line_total, returned_qty)
      VALUES (?, ?, 1, 1, 'মিনিকেট চাল (খোলা)', 2, '1.0000', '15.000', '15.000', '80.00', '68.0000', '0.00', '0.000', '0.00', '0.000', '0.00', '1200.00', '0.000')
    `).run(generateUuidV7(), sale2Id);

    db.prepare(`UPDATE stock_batches SET quantity = '105.000' WHERE variant_id = 1 AND warehouse_id = 1`).run();
    db.prepare(`
      INSERT INTO item_ledger_entries (id, tenant_id, warehouse_id, variant_id, batch_id, entry_type, qty_in, qty_out, unit_cost, value_in, value_out, balance_qty, balance_value, avg_cost_after, source_type, source_id, posting_date, business_date, created_by)
      VALUES (?, 1, 1, 1, 1, 'sale', '0.000', '15.000', '68.0000', '0.00', '1020.00', '105.000', '7140.00', '68.0000', 'sales', ?, ?, ?, 3)
    `).run(generateUuidV7(), sale2Id, nowIso, today);

    // Seed Urgent Alerts matching real state
    db.prepare(`
      INSERT INTO notifications (tenant_id, branch_id, severity, alert_type, title_bn, title_en, created_at)
      VALUES
        (1, 1, 'warning', 'low_stock', '৩টি পণ্যের স্টক ন্যূনতম সীমার নিচে (লবণ, হলুদ, নারিকেল তেল)', '3 products below minimum stock (Salt, Turmeric, Coconut Oil)', ?),
        (1, 1, 'critical', 'expiring_batch', '২টি ব্যাচের মেয়াদ ৩০ দিনের মধ্যে শেষ হচ্ছে', '2 batches expiring within 30 days', ?)
    `).run(nowIso, nowIso);
  })();
}
