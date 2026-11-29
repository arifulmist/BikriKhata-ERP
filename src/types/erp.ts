export type Lang = 'bn' | 'en';
export type ActiveTab = 'pos' | 'cockpit' | 'inventory' | 'returns' | 'phase0';

export interface AuthUser {
  id: number;
  role_id: number;
  full_name_bn: string;
  full_name_en: string;
  role_code: 'cashier' | 'manager' | 'owner';
  max_discount_percent: string;
}

export interface ProductItem {
  variant_id: number;
  product_id: number;
  category_id: number;
  category_bn: string;
  category_en: string;
  name_bn: string;
  name_en: string;
  sku: string;
  retail_price: string;
  wholesale_price: string;
  min_stock: string;
  is_scale_item: number;
  scale_plu_code: string | null;
  unit_id: number;
  unit_code: string;
  unit_bn: string;
  allow_decimal: number;
  vat_rate: string;
  sd_rate: string;
  price_includes_vat: number;
  stock_qty: string;
  unit_cost: string;
  nearest_expiry: string | null;
  barcodes: string[];
}

export interface CustomerRecord {
  id: string;
  customer_code: string;
  name: string;
  mobile: string | null;
  address: string | null;
  credit_limit: string;
  due_balance: string;
  loyalty_points: string;
  store_credit: string;
}

export interface ShiftRecord {
  id: string;
  device_id: number;
  user_id: number;
  business_date: string;
  opened_at: string;
  closed_at: string | null;
  opening_cash: string;
  expected_cash: string | null;
  actual_cash: string | null;
  variance: string | null;
  status: 'open' | 'closed';
  cashier_name_bn?: string;
  cashier_name_en?: string;
  device_code?: string;
}

export interface PaymentMethodRecord {
  id: number;
  code: string;
  name_bn: string;
  name_en: string;
  method_type: 'cash' | 'mfs' | 'card' | 'credit';
  requires_ref: number;
}

export interface SaleRecord {
  id: string;
  invoice_no: string;
  business_date: string;
  sold_at: string;
  synced_at: string | null;
  subtotal: string;
  discount_total: string;
  vat_total: string;
  sd_total: string;
  rounding: string;
  grand_total: string;
  paid_amount: string;
  due_amount: string;
  status: string;
  customer_id: string | null;
  customer_name?: string | null;
  customer_mobile?: string | null;
  cashier_name_bn?: string;
  negative_stock_flag: number;
  sync_discrepancy_flag: number;
  items: Array<{
    id: string;
    variant_id: number;
    product_name_snapshot: string;
    quantity: string;
    unit_price: string;
    vat_amount: string;
    line_total: string;
    returned_qty: string;
  }>;
  payments: Array<{
    id: string;
    method_type: string;
    amount: string;
    tendered_amount: string;
    change_amount: string;
    reference_no: string | null;
  }>;
}

export interface CockpitData {
  businessDate: string;
  billCount: number;
  todaySales: string;
  cashBalance: string;
  mfsBankBalance: string;
  estimatedProfit: string;
  profitMarginPct: string;
  totalCustomerDue: string;
  todayCollections: string;
  alerts: {
    lowStock: Array<{ name_bn: string; name_en: string; min_stock: string; qty: number }>;
    expiringSoon: Array<{ name_bn: string; name_en: string; batch_no: string; expiry_date: string; quantity: string }>;
    offlineDevices: Array<{ device_code: string; device_name: string; last_synced_at: string }>;
    negativeStockSales: Array<{ invoice_no: string; sold_at: string }>;
  };
}

export interface InvariantCheck {
  code: string;
  nameBn: string;
  nameEn: string;
  passed: boolean;
  violationCount: number;
  details: string[];
}

export interface BootstrapPayload {
  tenant: { name_bn: string; name_en: string; default_vat_mode: string };
  branch: { id: number; code: string; name_bn: string; name_en: string; address_bn: string; address_en: string; bin_number: string };
  warehouses: Array<{ id: number; code: string; name_bn: string; name_en: string; warehouse_type: string; is_default: number }>;
  devices: Array<{ id: number; device_code: string; device_name: string; invoice_prefix: string; last_invoice_seq: number; last_synced_at: string }>;
  settings: Record<string, string>;
  users: Array<{ id: number; role_id: number; full_name_bn: string; full_name_en: string }>;
  paymentMethods: PaymentMethodRecord[];
  categories: Array<{ id: number; name_bn: string; name_en: string }>;
  products: ProductItem[];
  customers: CustomerRecord[];
  activeShift: ShiftRecord | null;
  heldSales: SaleRecord[];
  recentSales: SaleRecord[];
  shiftHistory: ShiftRecord[];
  ledgerEntries: Array<Record<string, string | number | null>>;
  auditLogs: Array<Record<string, string | number | null>>;
}
