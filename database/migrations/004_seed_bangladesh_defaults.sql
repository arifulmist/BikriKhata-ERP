-- =============================================================================
-- Migration 004: Bangladesh Market Seed Data (Units, VAT/SD, COA, RBAC)
-- =============================================================================

-- Default Pilot Tenant (Retail & Supershop)
INSERT INTO tenants (code, name_bn, name_en, vertical, default_vat_mode)
VALUES ('DHAKA_MART', 'ঢাকা সুপার মার্ট', 'Dhaka Super Mart', 'retail_supershop', 'inclusive_mrp');

-- Standard RBAC Permissions
INSERT INTO permissions (code, module_code, name_bn, name_en) VALUES
('sale.create',        'M05', 'বিক্রি ও বিল তৈরি',         'Create Sale & Bill'),
('sale.void',          'M05', 'বিল বাতিল (Void)',          'Void Completed Sale'),
('sale.discount_over', 'M05', 'সীমার বেশি ছাড় অনুমোদন',     'Approve Discount Override'),
('sale.return',        'M05', 'বিক্রয় ফেরত গ্রহণ',           'Process Sales Return'),
('shift.open_close',   'M11', 'শিফট শুরু ও বন্ধ',           'Open and Close Shift'),
('cash.movement',      'M11', 'জমা / খরচ এন্ট্রি',          'Cash In / Out Movement'),
('product.edit_price', 'M03', 'পণ্যের দাম পরিবর্তন',         'Edit Product Price'),
('inventory.grn',      'M08', 'মাল গ্রহণ (GRN)',           'Post Goods Receipt'),
('inventory.adjust',   'M04', 'স্টক সমন্বয় অনুমোদন',         'Approve Stock Adjustment'),
('report.profit',      'M17', 'লাভ-ক্ষতি ও COGS দেখা',      'View Profit & COGS'),
('accounting.post',    'M12', 'জার্নাল ও বছর বন্ধ',          'Accounting & Fiscal Close');

-- Complete Bangladesh Chart of Accounts (1000-5999 + Phase 3 required accounts)
-- Includes missing accounts identified in production review:
--   Rounding Adjustment, PF Payable, Production Overhead Absorbed,
--   Landed Cost Payable, Stock-in-Transit, Gift Voucher Liability, SD Payable
INSERT INTO chart_of_accounts (tenant_id, code, name_bn, name_en, account_type, account_subtype, normal_balance, is_system) VALUES
(1, '1110', 'হাতে নগদ',                    'Cash in Hand',                  'asset',     'cash',        'debit',  TRUE),
(1, '1120', 'ব্যাংক হিসাব',                  'Bank Accounts',                 'asset',     'bank',        'debit',  TRUE),
(1, '1130', 'বিকাশ / নগদ মার্চেন্ট',          'MFS Merchant (bKash/Nagad)',    'asset',     'mfs',         'debit',  TRUE),
(1, '1140', 'গ্রাহকের কাছে পাওনা (বাকি)',      'Accounts Receivable',           'asset',     'ar',          'debit',  TRUE),
(1, '1150', 'মজুদ পণ্য (ইনভেন্টরি)',          'Inventory — Finished Goods',    'asset',     'inventory',   'debit',  TRUE),
(1, '1151', 'কাঁচামাল মজুদ',                 'Inventory — Raw Materials',     'asset',     'inventory',   'debit',  TRUE),
(1, '1152', 'চলমান উৎপাদন (WIP)',            'Work in Progress (WIP)',        'asset',     'wip',         'debit',  TRUE),
(1, '1155', 'পথে থাকা স্টক (ট্রানজিট)',       'Stock-in-Transit',              'asset',     'transit',     'debit',  TRUE),
(1, '1160', 'রেয়াতযোগ্য ভ্যাট (Input VAT)',     'Input VAT Receivable',          'asset',     'vat_input',   'debit',  TRUE),
(1, '2110', 'সাপ্লায়ারকে দেনা',               'Accounts Payable — Suppliers',  'liability', 'ap',          'credit', TRUE),
(1, '2120', 'প্রদেয় ভ্যাট (Output VAT)',       'Output VAT Payable',            'liability', 'vat_payable', 'credit', TRUE),
(1, '2125', 'সম্পূরক শুল্ক প্রদেয় (SD)',        'Supplementary Duty (SD) Payable','liability','sd_payable',  'credit', TRUE),
(1, '2130', 'উৎসে কর্তিত কর ও ভ্যাট (TDS/VDS)','TDS & VDS Payable',             'liability', 'tax_withheld','credit', TRUE),
(1, '2140', 'প্রদেয় বেতন',                   'Salaries Payable',              'liability', 'payroll',     'credit', TRUE),
(1, '2145', 'ভবিষ্যৎ তহবিল (PF প্রদেয়)',       'Provident Fund (PF) Payable',   'liability', 'pf_payable',  'credit', TRUE),
(1, '2150', 'ল্যান্ডেড কস্ট / পরিবহন প্রদেয়',   'Landed Cost / Freight Payable', 'liability', 'landed_cost', 'credit', TRUE),
(1, '2160', 'গিফট ভাউচার ও স্টোর ক্রেডিট দায়', 'Gift Voucher & Store Credit Liability','liability','voucher','credit', TRUE),
(1, '3100', 'মালিকের মূলধন',                  'Owner Equity / Capital',        'equity',    'capital',     'credit', TRUE),
(1, '3200', 'সঞ্চিত মুনাফা',                  'Retained Earnings',             'equity',    'retained',    'credit', TRUE),
(1, '4100', 'বিক্রয় আয়',                    'Sales Revenue',                 'income',    'sales',       'credit', TRUE),
(1, '4110', 'বিক্রয় ফেরত (কন্ট্রা আয়)',        'Sales Returns',                 'income',    'sales_return','debit',  TRUE),
(1, '4200', 'রাউন্ডিং সমন্বয়',                 'Rounding Adjustment',           'income',    'rounding',    'credit', TRUE),
(1, '5100', 'বিক্রীত পণ্যের ব্যয় (COGS)',      'Cost of Goods Sold (COGS)',     'expense',   'cogs',        'debit',  TRUE),
(1, '5200', 'স্টক ক্ষতি ও অপচয়',              'Stock Shrinkage & Damage Loss', 'expense',   'shrinkage',   'debit',  TRUE),
(1, '5300', 'বেতন ও ভাতা ব্যয়',               'Salaries & Allowances Expense', 'expense',   'payroll',     'debit',  TRUE),
(1, '5400', 'দোকান পরিচালন খরচ',              'Operating & Petty Expenses',    'expense',   'opex',        'debit',  TRUE),
(1, '5500', 'অবচয় ব্যয়',                     'Depreciation Expense',          'expense',   'depreciation','debit',  TRUE),
(1, '5600', 'ব্যাংক ও MFS চার্জ/কমিশন',       'Card & MFS Settlement Fees',    'expense',   'bank_fee',    'debit',  TRUE),
(1, '5700', 'ক্যাশ ঘাটতি / উদ্বৃত্ত',           'Cash Short / Over',             'expense',   'cash_var',    'debit',  TRUE),
(1, '5800', 'উৎপাদন ওভারহেড শোষিত',           'Production Overhead Absorbed',  'expense',   'mfg_absorbed','credit', TRUE);
