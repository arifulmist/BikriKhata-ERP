/**
 * Bangladesh E.164 Phone Number Normalizer
 * Standardizes local inputs (01712345678, 8801712345678, +8801712-345678)
 * to +8801XXXXXXXXX before uniqueness indexing & SMS dispatch.
 */

export function normalizeBdPhone(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const digits = raw.replace(/[^\d+]/g, '');

  // +8801XXXXXXXXX (14 chars)
  if (/^\+8801[3-9]\d{8}$/.test(digits)) {
    return digits;
  }
  // 8801XXXXXXXXX (13 digits)
  if (/^8801[3-9]\d{8}$/.test(digits)) {
    return `+${digits}`;
  }
  // 01XXXXXXXXX (11 digits)
  if (/^01[3-9]\d{8}$/.test(digits)) {
    return `+88${digits}`;
  }
  // 1XXXXXXXXX (10 digits, stripped leading 0)
  if (/^1[3-9]\d{8}$/.test(digits)) {
    return `+880${digits}`;
  }

  return null;
}

export function isValidBdPhone(raw: string): boolean {
  return normalizeBdPhone(raw) !== null;
}
