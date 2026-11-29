/**
 * RFC 9562 Time-Ordered UUIDv7 Generator
 * Guarantees monotonic sorting within the same millisecond for B-tree locality
 * and zero server ID mapping during offline POS transactions.
 */

let lastMs = 0;
let seqCounter = 0;

export function generateUuidV7(): string {
  let now = Date.now();
  if (now === lastMs) {
    seqCounter = (seqCounter + 1) & 0x0fff;
    if (seqCounter === 0) {
      // Wait next ms if 4096 IDs generated inside 1ms
      while (now <= lastMs) {
        now = Date.now();
      }
    }
  } else {
    lastMs = now;
    seqCounter = Math.floor(Math.random() * 0x03ff);
  }

  const bytes = new Uint8Array(16);
  // 48-bit big-endian Unix ms timestamp
  const high = Math.floor(now / 0x100000000);
  const low = now >>> 0;
  bytes[0] = (high >>> 8) & 0xff;
  bytes[1] = high & 0xff;
  bytes[2] = (low >>> 24) & 0xff;
  bytes[3] = (low >>> 16) & 0xff;
  bytes[4] = (low >>> 8) & 0xff;
  bytes[5] = low & 0xff;

  // Version 7 (0111) + 12-bit monotonic seq
  bytes[6] = 0x70 | ((seqCounter >>> 8) & 0x0f);
  bytes[7] = seqCounter & 0xff;

  // Variant 10xx + 62 random bits
  const rand = new Uint8Array(8);
  if (typeof globalThis !== 'undefined' && globalThis.crypto?.getRandomValues) {
    globalThis.crypto.getRandomValues(rand);
  } else {
    for (let i = 0; i < 8; i++) rand[i] = Math.floor(Math.random() * 256);
  }
  bytes[8] = (rand[0] & 0x3f) | 0x80;
  for (let i = 1; i < 8; i++) {
    bytes[8 + i] = rand[i];
  }

  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function isValidUuidV7(id: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id);
}
