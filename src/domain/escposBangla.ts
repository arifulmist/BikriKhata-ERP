/**
 * Phase 0 Hardware Spike: Bangla Unicode ESC/POS Thermal Bitmap Printer Engine
 * Renders 58mm (384 dots wide) or 80mm (576 dots wide) receipts as crisp
 * 1-bit monochrome raster bitmaps using native HarfBuzz/browser shaping so
 * Bangla conjuncts (যুক্তাক্ষর: ক্ষ, ন্ত্র, স্ট, ত্ত) print accurately on any
 * Chinese/Epson ESC/POS thermal printer without internal Bangla ROM fonts.
 *
 * Emits standard ESC/POS `GS v 0` (1D 76 30) raster bit image packets.
 */

export interface ThermalReceiptData {
  shopNameBn: string;
  shopNameEn: string;
  branchAddress: string;
  binNumber: string;
  invoiceNo: string;
  dateTimeDisplay: string;
  cashierName: string;
  customerName: string;
  items: Array<{
    nameBn: string;
    nameEn: string;
    qty: string;
    unitPrice: string;
    lineTotal: string;
  }>;
  subtotal: string;
  discountTotal: string;
  vatTotal: string;
  grandTotal: string;
  paymentsSummary: Array<{ label: string; amount: string; ref?: string }>;
  tenderedAmount: string;
  changeAmount: string;
  isDuplicate?: boolean;
  paperWidthMm: 58 | 80;
}

export interface EscPosBitmapResult {
  widthDots: number;
  heightDots: number;
  rasterBytes: Uint8Array;
  renderTimeMs: number;
  estimatedBlePrintTimeMs: number;
  previewDataUrl: string;
  hexPreview: string;
}

export function renderBanglaThermalBitmap(data: ThermalReceiptData): EscPosBitmapResult {
  const t0 = performance.now();
  const widthDots = data.paperWidthMm === 58 ? 384 : 576;
  const padX = 12;
  const lineH = data.paperWidthMm === 58 ? 22 : 26;
  const fontSize = data.paperWidthMm === 58 ? 16 : 19;

  // Calculate dynamic canvas height based on line count
  const headerLines = 6;
  const itemLines = data.items.length * 2 + 2;
  const totalsLines = 8 + data.paymentsSummary.length;
  const footerLines = 4;
  const estimatedHeight = (headerLines + itemLines + totalsLines + footerLines) * lineH + 40;

  const canvas = document.createElement('canvas');
  canvas.width = widthDots;
  canvas.height = estimatedHeight;
  const ctx = canvas.getContext('2d')!;

  // Pure white thermal paper background
  ctx.fillStyle = '#FFFFFF';
  ctx.fillRect(0, 0, widthDots, estimatedHeight);
  ctx.fillStyle = '#000000';
  ctx.textBaseline = 'top';

  let y = 12;

  const drawCentered = (text: string, size: number, bold = false) => {
    ctx.font = `${bold ? '700' : '500'} ${size}px "Noto Sans Bengali", "Plus Jakarta Sans", sans-serif`;
    ctx.textAlign = 'center';
    ctx.fillText(text, widthDots / 2, y);
    y += size + 7;
  };

  const drawLR = (left: string, right: string, size = fontSize, bold = false) => {
    ctx.font = `${bold ? '700' : '500'} ${size}px "Noto Sans Bengali", "Plus Jakarta Sans", sans-serif`;
    ctx.textAlign = 'left';
    ctx.fillText(left, padX, y, widthDots - padX * 2 - 90);
    ctx.textAlign = 'right';
    ctx.fillText(right, widthDots - padX, y);
    y += lineH;
  };

  const drawDashed = () => {
    ctx.strokeStyle = '#000000';
    ctx.lineWidth = 1.5;
    ctx.setLineDash([5, 4]);
    ctx.beginPath();
    ctx.moveTo(padX, y + 6);
    ctx.lineTo(widthDots - padX, y + 6);
    ctx.stroke();
    ctx.setLineDash([]);
    y += 14;
  };

  // Header
  if (data.isDuplicate) {
    drawCentered('*** ডুপ্লিকেট কপি / DUPLICATE ***', fontSize - 1, true);
  }
  drawCentered(data.shopNameBn, fontSize + 5, true);
  drawCentered(data.shopNameEn, fontSize - 2, false);
  drawCentered(data.branchAddress, fontSize - 3, false);
  drawCentered(`মূসক নিবন্ধন (BIN): ${data.binNumber}`, fontSize - 2, true);
  drawDashed();

  drawLR(`বিল নং: ${data.invoiceNo}`, data.dateTimeDisplay, fontSize - 2);
  drawLR(`ক্যাশিয়ার: ${data.cashierName}`, `ক্রেতা: ${data.customerName}`, fontSize - 2);
  drawDashed();

  drawLR('পণ্য (বিবরণ)', 'পরিমাণ × দর = মোট', fontSize - 2, true);
  for (const item of data.items) {
    ctx.font = `600 ${fontSize - 1}px "Noto Sans Bengali", "Plus Jakarta Sans", sans-serif`;
    ctx.textAlign = 'left';
    ctx.fillText(item.nameBn, padX, y, widthDots - padX * 2);
    y += lineH - 2;
    drawLR(`  ${item.qty} × ৳${item.unitPrice}`, `৳${item.lineTotal}`, fontSize - 2);
  }
  drawDashed();

  drawLR('মোট মূল্য (Subtotal)', `৳${data.subtotal}`, fontSize - 1);
  if (Number(data.discountTotal) > 0) {
    drawLR('মোট ছাড় (Discount)', `-৳${data.discountTotal}`, fontSize - 1);
  }
  drawLR('অন্তর্ভুক্ত ভ্যাট (VAT)', `৳${data.vatTotal}`, fontSize - 2);
  drawDashed();
  drawLR('সর্বমোট (GRAND TOTAL)', `৳${data.grandTotal}`, fontSize + 4, true);
  y += 4;

  for (const p of data.paymentsSummary) {
    drawLR(p.ref ? `${p.label} (${p.ref})` : p.label, `৳${p.amount}`, fontSize - 2);
  }
  if (Number(data.tenderedAmount) > 0) {
    drawLR('গৃহীত নগদ / ফেরত', `৳${data.tenderedAmount} / ৳${data.changeAmount}`, fontSize - 2);
  }
  drawDashed();

  drawCentered('ভ্যাট চালান — মূসক ৬.৩ অনুযায়ী', fontSize - 2, true);
  drawCentered('ধন্যবাদ! আবার আসবেন।', fontSize - 1, false);
  y += 14;

  // Crop canvas to exact content height
  const finalHeight = Math.min(estimatedHeight, Math.ceil(y));
  const imgData = ctx.getImageData(0, 0, widthDots, finalHeight);
  const croppedCanvas = document.createElement('canvas');
  croppedCanvas.width = widthDots;
  croppedCanvas.height = finalHeight;
  croppedCanvas.getContext('2d')!.putImageData(imgData, 0, 0);

  // Convert RGBA to 1-bit packed ESC/POS GS v 0 raster command
  const bytesPerRow = widthDots / 8;
  const bitmapBytes = new Uint8Array(bytesPerRow * finalHeight);
  const pixels = imgData.data;

  for (let row = 0; row < finalHeight; row++) {
    for (let colByte = 0; colByte < bytesPerRow; colByte++) {
      let byteVal = 0;
      for (let bit = 0; bit < 8; bit++) {
        const x = colByte * 8 + bit;
        const idx = (row * widthDots + x) * 4;
        const luma = 0.299 * pixels[idx] + 0.587 * pixels[idx + 1] + 0.114 * pixels[idx + 2];
        if (luma < 170) {
          byteVal |= 1 << (7 - bit);
        }
      }
      bitmapBytes[row * bytesPerRow + colByte] = byteVal;
    }
  }

  // ESC @ (init) + GS v 0 m xL xH yL yH + bitmap + ESC d 3 (feed) + GS V 66 0 (cut)
  const header = new Uint8Array([
    0x1b, 0x40,
    0x1d, 0x76, 0x30, 0x00,
    bytesPerRow & 0xff, (bytesPerRow >> 8) & 0xff,
    finalHeight & 0xff, (finalHeight >> 8) & 0xff,
  ]);
  const footer = new Uint8Array([0x1b, 0x64, 0x03, 0x1d, 0x56, 0x42, 0x00]);
  const rasterBytes = new Uint8Array(header.length + bitmapBytes.length + footer.length);
  rasterBytes.set(header, 0);
  rasterBytes.set(bitmapBytes, header.length);
  rasterBytes.set(footer, header.length + bitmapBytes.length);

  const renderTimeMs = Number((performance.now() - t0).toFixed(2));
  // Estimate 115200 baud / BLE 5.0 thermal stream time (~18 KB/sec conservative BLE)
  const estimatedBlePrintTimeMs = Math.round((rasterBytes.length / 18000) * 1000 + renderTimeMs);

  const hexPreview = Array.from(rasterBytes.slice(0, 32), (b) => b.toString(16).padStart(2, '0').toUpperCase()).join(' ');

  return {
    widthDots,
    heightDots: finalHeight,
    rasterBytes,
    renderTimeMs,
    estimatedBlePrintTimeMs,
    previewDataUrl: croppedCanvas.toDataURL('image/png'),
    hexPreview,
  };
}
