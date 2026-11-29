import Decimal from 'decimal.js';

Decimal.set({ rounding: Decimal.ROUND_HALF_UP });

export type VatMode = 'inclusive_mrp' | 'exclusive';
export type RoundingRule = 'none' | 'nearest_1' | 'nearest_5';

export interface BillLineInput {
  lineId: string;
  variantId: number;
  productName: string;
  quantity: string | number;
  unitPrice: string | number;
  unitCost: string | number;
  itemDiscount?: string | number;
  vatRate: string | number; // e.g., 15 for 15%
  sdRate?: string | number; // e.g., 10 for 10% Supplementary Duty
  vatMode?: VatMode;
}

export interface ComputedLine {
  lineId: string;
  variantId: number;
  productName: string;
  quantity: string;
  unitPrice: string;
  unitCost: string;
  grossAmount: string;
  itemDiscount: string;
  billDiscountShare: string;
  discountAmount: string;
  taxableBase: string;
  sdRate: string;
  sdAmount: string;
  vatRate: string;
  vatAmount: string;
  lineTotal: string;
  cogsTotal: string;
}

export interface ComputedBill {
  subtotal: string;
  itemDiscountTotal: string;
  billDiscount: string;
  discountTotal: string;
  taxableTotal: string;
  sdTotal: string;
  vatTotal: string;
  serviceCharge: string;
  rounding: string;
  grandTotal: string;
  cogsTotal: string;
  estimatedProfit: string;
  lines: ComputedLine[];
}

const d = (v: string | number | undefined) => new Decimal(v ?? 0);
const r2 = (v: Decimal) => v.toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
const r3 = (v: Decimal) => v.toDecimalPlaces(3, Decimal.ROUND_HALF_UP);
const r4 = (v: Decimal) => v.toDecimalPlaces(4, Decimal.ROUND_HALF_UP);

export function calculateBill(params: {
  lines: BillLineInput[];
  billDiscount?: string | number;
  serviceCharge?: string | number;
  defaultVatMode?: VatMode;
  roundingRule?: RoundingRule;
}): ComputedBill {
  const {
    lines,
    billDiscount = 0,
    serviceCharge = 0,
    defaultVatMode = 'inclusive_mrp',
    roundingRule = 'none',
  } = params;

  const billDiscDec = r2(d(billDiscount));
  const svcDec = r2(d(serviceCharge));

  if (lines.length === 0) {
    return {
      subtotal: '0.00',
      itemDiscountTotal: '0.00',
      billDiscount: '0.00',
      discountTotal: '0.00',
      taxableTotal: '0.00',
      sdTotal: '0.00',
      vatTotal: '0.00',
      serviceCharge: svcDec.toFixed(2),
      rounding: '0.00',
      grandTotal: svcDec.toFixed(2),
      cogsTotal: '0.00',
      estimatedProfit: '0.00',
      lines: [],
    };
  }

  // Step 1: Compute gross & after-item-discount per line
  const preAlloc = lines.map((line) => {
    const qty = r3(d(line.quantity));
    const price = r2(d(line.unitPrice));
    const cost = r4(d(line.unitCost));
    const gross = r2(qty.mul(price));
    const itemDisc = Decimal.min(gross, r2(d(line.itemDiscount)));
    const netAfterItemDisc = gross.sub(itemDisc);
    return { line, qty, price, cost, gross, itemDisc, netAfterItemDisc };
  });

  const subtotal = preAlloc.reduce((acc, x) => acc.add(x.gross), new Decimal(0));
  const itemDiscountTotal = preAlloc.reduce((acc, x) => acc.add(x.itemDisc), new Decimal(0));
  const totalNetAfterItem = preAlloc.reduce((acc, x) => acc.add(x.netAfterItemDisc), new Decimal(0));

  // Cap bill discount to remaining net total
  const effectiveBillDisc = Decimal.min(billDiscDec, totalNetAfterItem);

  // Step 2: Proportional bill discount allocation with largest-line penny residual
  const shares = preAlloc.map((x) => {
    if (totalNetAfterItem.isZero() || effectiveBillDisc.isZero()) return new Decimal(0);
    return r2(effectiveBillDisc.mul(x.netAfterItemDisc).div(totalNetAfterItem));
  });

  const allocatedSum = shares.reduce((a, b) => a.add(b), new Decimal(0));
  const pennyDiff = effectiveBillDisc.sub(allocatedSum);
  if (!pennyDiff.isZero() && preAlloc.length > 0) {
    let maxIdx = 0;
    for (let i = 1; i < preAlloc.length; i++) {
      if (preAlloc[i].netAfterItemDisc.gt(preAlloc[maxIdx].netAfterItemDisc)) maxIdx = i;
    }
    shares[maxIdx] = shares[maxIdx].add(pennyDiff);
  }

  // Step 3: Compute SD -> VAT stacking (inclusive_mrp vs exclusive)
  let sdTotal = new Decimal(0);
  let vatTotal = new Decimal(0);
  let taxableTotal = new Decimal(0);
  let linesGrandSum = new Decimal(0);
  let cogsTotal = new Decimal(0);

  const computedLines: ComputedLine[] = preAlloc.map((entry, idx) => {
    const billShare = shares[idx];
    const netLineAmount = entry.netAfterItemDisc.sub(billShare);
    const totalLineDisc = entry.itemDisc.add(billShare);
    const sdRate = d(entry.line.sdRate);
    const vatRate = d(entry.line.vatRate);
    const mode = entry.line.vatMode ?? defaultVatMode;

    let taxableBase: Decimal;
    let sdAmount: Decimal;
    let vatAmount: Decimal;
    let lineTotal: Decimal;

    if (mode === 'inclusive_mrp') {
      // MRP includes SD (applied first) and VAT (applied on base + SD)
      const sdFactor = new Decimal(1).add(sdRate.div(100));
      const vatFactor = new Decimal(1).add(vatRate.div(100));
      const beforeVat = netLineAmount.div(vatFactor);
      vatAmount = r2(netLineAmount.sub(beforeVat));
      const rawBase = beforeVat.div(sdFactor);
      sdAmount = r2(beforeVat.sub(rawBase));
      taxableBase = r2(netLineAmount.sub(vatAmount).sub(sdAmount));
      lineTotal = netLineAmount;
    } else {
      // Exclusive: Base -> +SD -> +VAT on (Base + SD)
      taxableBase = netLineAmount;
      sdAmount = r2(taxableBase.mul(sdRate).div(100));
      const vatBase = taxableBase.add(sdAmount);
      vatAmount = r2(vatBase.mul(vatRate).div(100));
      lineTotal = taxableBase.add(sdAmount).add(vatAmount);
    }

    const lineCogs = r2(entry.qty.mul(entry.cost));

    sdTotal = sdTotal.add(sdAmount);
    vatTotal = vatTotal.add(vatAmount);
    taxableTotal = taxableTotal.add(taxableBase);
    linesGrandSum = linesGrandSum.add(lineTotal);
    cogsTotal = cogsTotal.add(lineCogs);

    return {
      lineId: entry.line.lineId,
      variantId: entry.line.variantId,
      productName: entry.line.productName,
      quantity: entry.qty.toFixed(3),
      unitPrice: entry.price.toFixed(2),
      unitCost: entry.cost.toFixed(4),
      grossAmount: entry.gross.toFixed(2),
      itemDiscount: entry.itemDisc.toFixed(2),
      billDiscountShare: billShare.toFixed(2),
      discountAmount: totalLineDisc.toFixed(2),
      taxableBase: taxableBase.toFixed(2),
      sdRate: sdRate.toFixed(3),
      sdAmount: sdAmount.toFixed(2),
      vatRate: vatRate.toFixed(3),
      vatAmount: vatAmount.toFixed(2),
      lineTotal: lineTotal.toFixed(2),
      cogsTotal: lineCogs.toFixed(2),
    };
  });

  const rawGrand = linesGrandSum.add(svcDec);
  let roundedGrand = rawGrand;
  if (roundingRule === 'nearest_1') {
    roundedGrand = rawGrand.toDecimalPlaces(0, Decimal.ROUND_HALF_UP);
  } else if (roundingRule === 'nearest_5') {
    roundedGrand = rawGrand.div(5).toDecimalPlaces(0, Decimal.ROUND_HALF_UP).mul(5);
  }
  const rounding = r2(roundedGrand.sub(rawGrand));
  const discountTotal = itemDiscountTotal.add(effectiveBillDisc);
  const netSalesExclTax = taxableTotal.add(svcDec).add(rounding);
  const estimatedProfit = r2(netSalesExclTax.sub(cogsTotal));

  return {
    subtotal: subtotal.toFixed(2),
    itemDiscountTotal: itemDiscountTotal.toFixed(2),
    billDiscount: effectiveBillDisc.toFixed(2),
    discountTotal: discountTotal.toFixed(2),
    taxableTotal: taxableTotal.toFixed(2),
    sdTotal: sdTotal.toFixed(2),
    vatTotal: vatTotal.toFixed(2),
    serviceCharge: svcDec.toFixed(2),
    rounding: rounding.toFixed(2),
    grandTotal: roundedGrand.toFixed(2),
    cogsTotal: cogsTotal.toFixed(2),
    estimatedProfit: estimatedProfit.toFixed(2),
    lines: computedLines,
  };
}

export function calculatePartialReturnRefund(params: {
  soldQty: string | number;
  alreadyReturnedQty: string | number;
  lineTotal: string | number;
  returnQty: string | number;
}): { valid: boolean; error?: string; refundAmount: string } {
  const sold = r3(d(params.soldQty));
  const prevRet = r3(d(params.alreadyReturnedQty));
  const reqRet = r3(d(params.returnQty));
  const lineTot = r2(d(params.lineTotal));

  if (reqRet.lte(0)) {
    return { valid: false, error: 'Return quantity must be positive', refundAmount: '0.00' };
  }
  if (prevRet.add(reqRet).gt(sold)) {
    return { valid: false, error: 'Return quantity exceeds remaining sold quantity', refundAmount: '0.00' };
  }
  const refund = r2(lineTot.mul(reqRet).div(sold));
  return { valid: true, refundAmount: refund.toFixed(2) };
}

export function calculateWeightedAverageCost(params: {
  oldQty: string | number;
  oldAvgCost: string | number;
  inQty: string | number;
  inUnitCost: string | number;
  landedCostAllocated?: string | number;
}): { newQty: string; newValue: string; newAvgCost: string } {
  const oQty = r3(d(params.oldQty));
  const oCost = r4(d(params.oldAvgCost));
  const iQty = r3(d(params.inQty));
  const iCost = r4(d(params.inUnitCost));
  const landed = r2(d(params.landedCostAllocated));

  const inValue = r2(iQty.mul(iCost).add(landed));
  const newQty = r3(oQty.add(iQty));

  if (oQty.lte(0)) {
    // Negative or zero prior stock: new WAC resets cleanly to incoming effective cost
    const newAvg = iQty.gt(0) ? r4(inValue.div(iQty)) : oCost;
    const newVal = r2(newQty.mul(newAvg));
    return {
      newQty: newQty.toFixed(3),
      newValue: newVal.toFixed(2),
      newAvgCost: newAvg.toFixed(4),
    };
  }

  const oldValue = r2(oQty.mul(oCost));
  const newValue = r2(oldValue.add(inValue));
  const newAvgCost = newQty.gt(0) ? r4(newValue.div(newQty)) : oCost;

  return {
    newQty: newQty.toFixed(3),
    newValue: newValue.toFixed(2),
    newAvgCost: newAvgCost.toFixed(4),
  };
}
