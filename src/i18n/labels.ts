import { Lang } from '../types/erp';

export const t = (lang: Lang, bn: string, en: string) => (lang === 'bn' ? bn : en);

export const NAV_LABELS = {
  pos: { bn: 'বিক্রি কাউন্টার', en: 'POS Counter' },
  cockpit: { bn: 'মালিকের ককপিট', en: 'Owner Cockpit' },
  inventory: { bn: 'স্টক ও মাল গ্রহণ', en: 'Stock & GRN' },
  returns: { bn: 'ফেরত ও রিপোর্ট', en: 'Returns & Z-Report' },
  phase0: { bn: 'ফেজ ০ ল্যাব', en: 'Phase 0 Lab' },
};

export const SHOP_TERMS = {
  sale: { bn: 'বিক্রি', en: 'Sale' },
  due: { bn: 'বাকি', en: 'Due / Baki' },
  collection: { bn: 'বাকি আদায়', en: 'Due Collection' },
  cashInOut: { bn: 'জমা / খরচ', en: 'Cash In / Out' },
  hold: { bn: 'হোল্ড', en: 'Hold Bill' },
  resume: { bn: 'রিজিউম', en: 'Resume' },
  grandTotal: { bn: 'সর্বমোট', en: 'Grand Total' },
  subtotal: { bn: 'মোট মূল্য', en: 'Subtotal' },
  discount: { bn: 'ছাড়', en: 'Discount' },
  vatIncl: { bn: 'অন্তর্ভুক্ত ভ্যাট', en: 'VAT Included' },
  tendered: { bn: 'গৃহীত টাকা', en: 'Tendered' },
  change: { bn: 'ফেরত টাকা', en: 'Change' },
  payAndPrint: { bn: 'বিক্রি ও প্রিন্ট', en: 'Pay & Print' },
};
