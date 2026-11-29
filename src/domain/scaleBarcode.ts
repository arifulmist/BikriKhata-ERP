/**
 * Weight-Scale EAN-13 Barcode Parser for Bangladesh Supershops
 * Format: [Prefix 2 digits: 20-29][PLU Code: 5 digits][Weight in grams OR Price: 5 digits][Check digit: 1]
 * Example: 2000101012508 -> Prefix=20, PLU=00101 (Miniket Rice), Weight=01250g (1.250 kg)
 */

export interface ScaleBarcodeConfig {
  prefixStart: string;     // Default "2"
  pluStartIdx: number;     // Default 2
  pluLength: number;       // Default 5
  valueStartIdx: number;   // Default 7
  valueLength: number;     // Default 5
  mode: 'weight_grams' | 'price_paisa';
}

export const DEFAULT_SCALE_CONFIG: ScaleBarcodeConfig = {
  prefixStart: '2',
  pluStartIdx: 2,
  pluLength: 5,
  valueStartIdx: 7,
  valueLength: 5,
  mode: 'weight_grams',
};

export interface ParsedScaleBarcode {
  isScaleBarcode: true;
  pluCode: string;
  quantityKg?: number;
  embeddedPriceBdt?: number;
}

export function verifyEan13CheckDigit(barcode: string): boolean {
  if (!/^\d{13}$/.test(barcode)) return false;
  let sum = 0;
  for (let i = 0; i < 12; i++) {
    const digit = Number(barcode[i]);
    sum += i % 2 === 0 ? digit : digit * 3;
  }
  const check = (10 - (sum % 10)) % 10;
  return check === Number(barcode[12]);
}

export function buildScaleEan13(pluCode5: string, weightGrams: number, prefix2 = '20'): string {
  const plu = pluCode5.padStart(5, '0').slice(0, 5);
  const val = Math.round(weightGrams).toString().padStart(5, '0').slice(0, 5);
  const body = `${prefix2}${plu}${val}`;
  let sum = 0;
  for (let i = 0; i < 12; i++) {
    sum += Number(body[i]) * (i % 2 === 0 ? 1 : 3);
  }
  const check = (10 - (sum % 10)) % 10;
  return `${body}${check}`;
}

export function parseScaleBarcode(
  barcode: string,
  config: ScaleBarcodeConfig = DEFAULT_SCALE_CONFIG,
  requireChecksum = false
): ParsedScaleBarcode | null {
  if (!/^\d{13}$/.test(barcode)) return null;
  if (!barcode.startsWith(config.prefixStart)) return null;
  if (requireChecksum && !verifyEan13CheckDigit(barcode)) return null;

  const pluCode = barcode.slice(config.pluStartIdx, config.pluStartIdx + config.pluLength);
  const rawVal = Number(barcode.slice(config.valueStartIdx, config.valueStartIdx + config.valueLength));
  if (Number.isNaN(rawVal) || rawVal <= 0) return null;

  if (config.mode === 'weight_grams') {
    return {
      isScaleBarcode: true,
      pluCode,
      quantityKg: Number((rawVal / 1000).toFixed(3)),
    };
  }
  return {
    isScaleBarcode: true,
    pluCode,
    embeddedPriceBdt: Number((rawVal / 100).toFixed(2)),
  };
}
