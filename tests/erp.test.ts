import { describe, it, expect, beforeEach } from 'vitest';
import { initDatabase } from '../src/server/db.ts';
import { PosService } from '../src/server/posService.ts';
import {
  calculateBill,
  calculatePartialReturnRefund,
  calculateWeightedAverageCost,
} from '../src/domain/vatPricingEngine.ts';
import { normalizeBdPhone } from '../src/domain/phone.ts';
import { buildScaleEan13, parseScaleBarcode } from '../src/domain/scaleBarcode.ts';
import { generateUuidV7, isValidUuidV7 } from '../src/domain/uuidv7.ts';

describe('Phase 0 Domain Engines & Bangladesh Market Rules', () => {
  it('generates valid monotonic UUIDv7 identifiers', () => {
    const a = generateUuidV7();
    const b = generateUuidV7();
    expect(isValidUuidV7(a)).toBe(true);
    expect(isValidUuidV7(b)).toBe(true);
    expect(a < b).toBe(true);
  });

  it('normalizes Bangladesh mobile numbers to E.164 (+8801XXXXXXXXX)', () => {
    expect(normalizeBdPhone('01712345678')).toBe('+8801712345678');
    expect(normalizeBdPhone('8801712345678')).toBe('+8801712345678');
    expect(normalizeBdPhone('+8801712-345678')).toBe('+8801712345678');
    expect(normalizeBdPhone('01212345678')).toBeNull();
  });

  it('parses supershop weight-scale EAN-13 barcodes (2xxxxx)', () => {
    const code = buildScaleEan13('00102', 1250);
    const parsed = parseScaleBarcode(code);
    expect(parsed).not.toBeNull();
    expect(parsed?.pluCode).toBe('00102');
    expect(parsed?.quantityKg).toBe(1.25);
  });

  it('calculates PDF Section 5.3.2 bill scenario accurately (VAT-exclusive + proportional bill discount + rounding)', () => {
    const result = calculateBill({
      lines: [
        { lineId: '1', variantId: 1, productName: 'Soap', quantity: 4, unitPrice: 125, unitCost: 95, vatRate: 15, vatMode: 'exclusive' },
        { lineId: '2', variantId: 2, productName: 'Rice', quantity: 2.5, unitPrice: 80, unitCost: 60, vatRate: 0, vatMode: 'exclusive' },
      ],
      billDiscount: 70, // 10% of 700
      roundingRule: 'nearest_1',
    });

    expect(result.subtotal).toBe('700.00');
    expect(result.discountTotal).toBe('70.00');
    expect(result.lines[0].billDiscountShare).toBe('50.00');
    expect(result.lines[1].billDiscountShare).toBe('20.00');
    expect(result.vatTotal).toBe('67.50');
    expect(result.rounding).toBe('0.50');
    expect(result.grandTotal).toBe('698.00');
    expect(result.cogsTotal).toBe('530.00');

    // Partial return of 2 soaps must refund exact discounted + VAT amount: 2 * (450 + 67.50) / 4 = 258.75
    const ret = calculatePartialReturnRefund({
      soldQty: 4,
      alreadyReturnedQty: 0,
      lineTotal: result.lines[0].lineTotal,
      returnQty: 2,
    });
    expect(ret.valid).toBe(true);
    expect(ret.refundAmount).toBe('258.75');
  });

  it('calculates VAT-Inclusive MRP & SD stacking correctly', () => {
    // MRP ৳125 with 15% VAT included -> VAT = 125 - (125 / 1.15) = 16.30
    const mrp = calculateBill({
      lines: [{ lineId: '1', variantId: 1, productName: 'MRP Item', quantity: 1, unitPrice: 125, unitCost: 90, vatRate: 15, vatMode: 'inclusive_mrp' }],
    });
    expect(mrp.grandTotal).toBe('125.00');
    expect(mrp.vatTotal).toBe('16.30');
    expect(mrp.taxableTotal).toBe('108.70');

    // Exclusive SD 10% + VAT 15% stacking on ৳100 -> SD = 10, VAT = 15% of 110 = 16.50, Total = 126.50
    const stacked = calculateBill({
      lines: [{ lineId: '1', variantId: 2, productName: 'Beverage', quantity: 1, unitPrice: 100, unitCost: 70, sdRate: 10, vatRate: 15, vatMode: 'exclusive' }],
    });
    expect(stacked.sdTotal).toBe('10.00');
    expect(stacked.vatTotal).toBe('16.50');
    expect(stacked.grandTotal).toBe('126.50');
  });

  it('computes Weighted Average Cost (PDF Section 4.5.2 scenario)', () => {
    // 100 pcs @ 50 + GRN 100 pcs @ 60 -> WAC = 55.0000
    const wac = calculateWeightedAverageCost({
      oldQty: '100.000',
      oldAvgCost: '50.0000',
      inQty: '100.000',
      inUnitCost: '60.0000',
    });
    expect(wac.newQty).toBe('200.000');
    expect(wac.newValue).toBe('11000.00');
    expect(wac.newAvgCost).toBe('55.0000');
  });
});

describe('Phase 1 Transactional DB, Concurrency, Chaos & 8 SQL Invariants', () => {
  let service: PosService;
  let db: ReturnType<typeof initDatabase>;

  beforeEach(() => {
    db = initDatabase(':memory:');
    service = new PosService(db);
  });

  it('passes all 8 SQL invariants on fresh seeded DB', () => {
    const invariants = service.runInvariants();
    expect(invariants).toHaveLength(8);
    expect(invariants.every((i) => i.passed)).toBe(true);
  });

  it('enforces idempotent sync, negative-stock policy on 2-device collision, and atomic coupon cap', () => {
    const saleId1 = generateUuidV7();
    const saleId2 = generateUuidV7();

    // Variant 10 starts with 1.000 pc. Both C1 and C2 sell 1.000 pc offline.
    const r1 = service.processSalePacket({
      saleId: saleId1,
      invoiceNo: 'DHK01-C1-9001',
      deviceId: 1,
      cashierId: 3,
      status: 'completed',
      items: [{ variantId: 10, quantity: '1.000', unitPrice: '140.00' }],
      payments: [{ paymentMethodId: 1, methodType: 'cash', amount: '140.00', tenderedAmount: '140.00', changeAmount: '0.00' }],
    });
    expect(r1.status).toBe('synced');

    // Duplicate retry of r1 must be idempotent
    const r1Dup = service.processSalePacket({
      saleId: saleId1,
      invoiceNo: 'DHK01-C1-9001',
      deviceId: 1,
      cashierId: 3,
      status: 'completed',
      items: [{ variantId: 10, quantity: '1.000', unitPrice: '140.00' }],
      payments: [{ paymentMethodId: 1, methodType: 'cash', amount: '140.00', tenderedAmount: '140.00', changeAmount: '0.00' }],
    });
    expect(r1Dup.status).toBe('already_synced');

    // Counter 2 syncs concurrent offline sale for last item -> accepted with negative stock alert
    const r2 = service.processSalePacket({
      saleId: saleId2,
      invoiceNo: 'DHK01-C2-9002',
      deviceId: 2,
      cashierId: 3,
      status: 'completed',
      items: [{ variantId: 10, quantity: '1.000', unitPrice: '140.00' }],
      payments: [{ paymentMethodId: 1, methodType: 'cash', amount: '140.00', tenderedAmount: '140.00', changeAmount: '0.00' }],
    });
    expect(r2.status).toBe('synced');
    expect(r2.negativeStockAlerts.length).toBeGreaterThan(0);

    // Atomic coupon exhaustion (VIP10 has max_uses=5, used_count=4)
    const c1 = service.processSalePacket({
      deviceId: 2,
      cashierId: 3,
      status: 'completed',
      couponCode: 'VIP10',
      items: [{ variantId: 2, quantity: '2.000', unitPrice: '60.00' }],
      payments: [{ paymentMethodId: 1, methodType: 'cash', amount: '108.00', tenderedAmount: '108.00', changeAmount: '0.00' }],
    });
    expect(c1.grandTotal).toBe('108.00');

    expect(() =>
      service.processSalePacket({
        deviceId: 2,
        cashierId: 3,
        status: 'completed',
        couponCode: 'VIP10',
        items: [{ variantId: 2, quantity: '2.000', unitPrice: '60.00' }],
        payments: [{ paymentMethodId: 1, methodType: 'cash', amount: '108.00', tenderedAmount: '108.00', changeAmount: '0.00' }],
      })
    ).toThrow();

    expect(service.runInvariants().every((i) => i.passed)).toBe(true);
  });

  it('prevents updating or deleting immutable item_ledger_entries', () => {
    service.verifyPin({ pin: '2026', minRole: 'manager', actionLabel: 'Immutability test check' });
    expect(() => db.prepare(`DELETE FROM item_ledger_entries`).run()).toThrow();
    expect(() => db.prepare(`UPDATE item_ledger_entries SET qty_in = '999.000'`).run()).toThrow();
    expect(() => db.prepare(`DELETE FROM audit_logs`).run()).toThrow();
    expect(() => db.prepare(`UPDATE audit_logs SET action = 'tampered'`).run()).toThrow();
  });

  it('handles shift open, blind close variance, GRN WAC update, and partial sales return', () => {
    const shift = service.openShift({ deviceId: 2, userId: 3, openingCash: '5000.00' }) as { id: string };
    expect(shift.id).toBeTruthy();

    const saleRes = service.processSalePacket({
      deviceId: 2,
      shiftId: shift.id,
      cashierId: 3,
      status: 'completed',
      items: [{ variantId: 2, quantity: '4.000', unitPrice: '60.00' }], // 240.00
      payments: [{ paymentMethodId: 1, methodType: 'cash', amount: '240.00', tenderedAmount: '500.00', changeAmount: '260.00' }],
    });
    expect(saleRes.grandTotal).toBe('240.00');

    service.addCashMovement({ shiftId: shift.id, type: 'out', amount: '40.00', reason: 'Tea & Snacks', userId: 3 });

    const closeRep = service.closeShiftBlind({
      shiftId: shift.id,
      actualCash: '5150.00',
      denominations: { '1000': 5, '100': 1, '50': 1 },
    });
    // Expected: 5000 + 240 - 40 = 5200.00 -> Variance: 5150 - 5200 = -50.00
    expect(closeRep.expectedCash).toBe('5200.00');
    expect(closeRep.variance).toBe('-50.00');

    // Direct GRN with landed cost recalculates WAC
    const grn = service.postDirectGrn({
      supplierName: 'Square Distribution',
      landedCostTotal: '100.00',
      createdBy: 2,
      items: [{ variantId: 2, acceptedQty: '15.000', unitCost: '50.0000' }],
    });
    expect(grn.grnNo).toMatch(/^GRN-/);

    // Partial return on saleRes (1 pc good, refund 60.00)
    const saleItems = db.prepare('SELECT id FROM sale_items WHERE sale_id = ?').all(saleRes.saleId) as Array<{ id: string }>;
    const ret = service.processReturn({
      saleId: saleRes.saleId,
      refundType: 'cash',
      reason: 'Customer changed mind',
      processedBy: 3,
      items: [{ saleItemId: saleItems[0].id, returnQty: '1.000', condition: 'good' }],
    });
    expect(ret.totalRefund).toBe('60.00');
    expect(ret.status).toBe('partially_returned');

    // Final invariant verification
    expect(service.runInvariants().every((i) => i.passed)).toBe(true);
  });
});

describe('Security Audit Checks (Hashing, RBAC, Authoritative Math, PII Scrub)', () => {
  let db: ReturnType<typeof initDatabase>;
  let service: PosService;

  beforeEach(() => {
    db = initDatabase(':memory:');
    service = new PosService(db);
  });

  it('stores PINs with salted scrypt and strips sensitive user fields from bootstrap', () => {
    const rawUser = db.prepare('SELECT pin_hash FROM users WHERE id = 3').get() as { pin_hash: string };
    expect(rawUser.pin_hash.startsWith('scrypt$')).toBe(true);

    const boot = service.getBootstrap(2) as { users: Array<Record<string, unknown>> };
    for (const u of boot.users) {
      expect(u).not.toHaveProperty('pin_hash');
      expect(u).not.toHaveProperty('username');
      expect(u).not.toHaveProperty('phone');
    }
  });

  it('ignores client-tampered unitPrice and flags syncDiscrepancyFlag', () => {
    const res = service.processSalePacket({
      deviceId: 2,
      cashierId: 3,
      status: 'completed',
      // Variant 2 retail_price in DB is 60.00; client attempts 1.00 tamper
      items: [{ variantId: 2, quantity: '2.000', unitPrice: '1.00' }],
      payments: [{ paymentMethodId: 1, methodType: 'cash', amount: '120.00', tenderedAmount: '120.00', changeAmount: '0.00' }],
    });
    expect(res.grandTotal).toBe('120.00');
    expect(res.syncDiscrepancyFlag).toBe(true);
  });

  it('rejects negative quantities, negative discounts, unapproved >5% cashier discounts, and unauthorized voids', () => {
    expect(() =>
      service.processSalePacket({
        deviceId: 2,
        cashierId: 3,
        status: 'completed',
        items: [{ variantId: 2, quantity: '-1.000', unitPrice: '60.00' }],
        payments: [{ paymentMethodId: 1, methodType: 'cash', amount: '60.00' }],
      })
    ).toThrow();

    expect(() =>
      service.processSalePacket({
        deviceId: 2,
        cashierId: 3,
        status: 'completed',
        billDiscount: '-10.00',
        items: [{ variantId: 2, quantity: '2.000', unitPrice: '60.00' }],
        payments: [{ paymentMethodId: 1, methodType: 'cash', amount: '120.00' }],
      })
    ).toThrow();

    // Cashier (user 3, max 5%) attempting 20% discount without manager approvedBy
    expect(() =>
      service.processSalePacket({
        deviceId: 2,
        cashierId: 3,
        status: 'completed',
        billDiscount: '24.00',
        items: [{ variantId: 2, quantity: '2.000', unitPrice: '60.00' }],
        payments: [{ paymentMethodId: 1, methodType: 'cash', amount: '96.00' }],
      })
    ).toThrow();

    // Completed sale cannot be voided by a cashier (user 3)
    const sale = service.processSalePacket({
      deviceId: 2,
      cashierId: 3,
      status: 'completed',
      items: [{ variantId: 2, quantity: '1.000', unitPrice: '60.00' }],
      payments: [{ paymentMethodId: 1, methodType: 'cash', amount: '60.00' }],
    });
    expect(() => service.voidSale({ saleId: sale.saleId, voidedBy: 3, reason: 'Unauthorized attempt' })).toThrow();
  });

  it('anonymizes customer PII while preserving financial due ledger and all 8 SQL invariants', () => {
    const customers = db.prepare('SELECT id, due_balance FROM customers').all() as Array<{ id: string; due_balance: string }>;
    const target = customers[0];
    const res = service.anonymizeCustomer(target.id, 1);
    expect(res.ok).toBe(true);

    const scrubbed = db.prepare('SELECT name, mobile, address, due_balance FROM customers WHERE id = ?').get(target.id) as {
      name: string; mobile: string | null; address: string | null; due_balance: string;
    };
    expect(scrubbed.name).toBe('Anonymized Customer');
    expect(scrubbed.mobile).toBeNull();
    expect(scrubbed.address).toBeNull();
    expect(scrubbed.due_balance).toBe(target.due_balance);
    expect(service.runInvariants().every((i) => i.passed)).toBe(true);
  });
});

