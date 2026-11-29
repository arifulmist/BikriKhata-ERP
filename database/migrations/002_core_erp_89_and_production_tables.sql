-- =============================================================================
-- Migration 002: Unified 89-Table ERP Schema (M01-M16) + Production Extensions
-- Includes:
--   * All 12 recovered POS fields
--   * All 12+ missing production tables (branch_prices, product_barcodes,
--     gift_vouchers, store_credit_transactions, payment allocations,
--     challan_invoice_links, price_history, notification_reads, etc.)
--   * UUIDv7 PKs on all POS/offline-created operational tables
--   * NULLS NOT DISTINCT & Partial Unique Indexes
--   * Nullable journal_entry_id on Phase 1/2 tables for clean Phase 3 turn-on
-- =============================================================================

-- =============================================================================
-- M01: Users, Security, RBAC & Approvals (8 tables)
-- =============================================================================
CREATE TABLE roles (
  id                   BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id            BIGINT       NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  code                 VARCHAR(48)  NOT NULL,
  name_bn              VARCHAR(120) NOT NULL,
  name_en              VARCHAR(120) NOT NULL,
  max_discount_percent DECIMAL(5,2) NOT NULL DEFAULT 0.00,
  is_system            BOOLEAN      NOT NULL DEFAULT FALSE,
  created_at           TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at           TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  deleted_at           TIMESTAMPTZ
);
CREATE UNIQUE INDEX uq_role_code ON roles (tenant_id, code) WHERE deleted_at IS NULL;

CREATE TABLE permissions (
  id          BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  code        VARCHAR(80)  NOT NULL UNIQUE,
  module_code VARCHAR(16)  NOT NULL,
  name_bn     VARCHAR(150) NOT NULL,
  name_en     VARCHAR(150) NOT NULL
);

CREATE TABLE role_permissions (
  role_id       BIGINT NOT NULL REFERENCES roles(id) ON DELETE CASCADE,
  permission_id BIGINT NOT NULL REFERENCES permissions(id) ON DELETE CASCADE,
  PRIMARY KEY (role_id, permission_id)
);

CREATE TABLE users (
  id                 BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id          BIGINT       NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  branch_id          BIGINT       REFERENCES branches(id) ON DELETE RESTRICT, -- NULL = all branches (Owner/Admin)
  role_id            BIGINT       NOT NULL REFERENCES roles(id) ON DELETE RESTRICT,
  employee_id        BIGINT,      -- FK linked to M15 employees
  username           VARCHAR(80)  NOT NULL,
  full_name_bn       VARCHAR(150) NOT NULL,
  full_name_en       VARCHAR(150) NOT NULL,
  phone              VARCHAR(20), -- Recovered POS field (OTP/2FA)
  email              VARCHAR(150),
  password_hash      TEXT         NOT NULL,
  pin_hash           TEXT,        -- Allowed ONLY on registered POS devices
  failed_login_count INT          NOT NULL DEFAULT 0,
  failed_pin_count   INT          NOT NULL DEFAULT 0,
  locked_until       TIMESTAMPTZ,
  two_factor_enabled BOOLEAN      NOT NULL DEFAULT FALSE,
  sync_seq           BIGINT       NOT NULL DEFAULT nextval('global_sync_seq'),
  is_active          BOOLEAN      NOT NULL DEFAULT TRUE,
  created_at         TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at         TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  deleted_at         TIMESTAMPTZ
);
CREATE UNIQUE INDEX uq_user_username ON users (tenant_id, username) WHERE deleted_at IS NULL;

-- Append-only partitioned audit log (with recovered approved_by + device_id)
CREATE TABLE audit_logs (
  id          UUID         NOT NULL, -- UUIDv7
  tenant_id   BIGINT       NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  branch_id   BIGINT       REFERENCES branches(id) ON DELETE RESTRICT,
  device_id   BIGINT       REFERENCES devices(id) ON DELETE RESTRICT,
  user_id     BIGINT       REFERENCES users(id) ON DELETE RESTRICT,
  approved_by BIGINT       REFERENCES users(id) ON DELETE RESTRICT, -- Recovered POS field for Manager PIN overrides
  action      VARCHAR(80)  NOT NULL,
  table_name  VARCHAR(80)  NOT NULL,
  record_id   TEXT         NOT NULL,
  old_values  JSONB,
  new_values  JSONB,
  ip_address  INET,
  created_at  TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  PRIMARY KEY (id, created_at)
) PARTITION BY RANGE (created_at);

CREATE TABLE audit_logs_default PARTITION OF audit_logs DEFAULT;
CREATE INDEX idx_audit_record ON audit_logs (tenant_id, table_name, record_id);
CREATE INDEX idx_audit_created ON audit_logs (tenant_id, created_at DESC);

CREATE TABLE approval_workflows (
  id          BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id   BIGINT       NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  doc_type    VARCHAR(48)  NOT NULL,
  min_amount  DECIMAL(14,2) NOT NULL DEFAULT 0,
  level_no    INT          NOT NULL DEFAULT 1,
  approver_role_id BIGINT  NOT NULL REFERENCES roles(id) ON DELETE RESTRICT,
  is_active   BOOLEAN      NOT NULL DEFAULT TRUE,
  created_at  TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at  TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);

CREATE TABLE approval_requests (
  id              BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id       BIGINT       NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  workflow_id     BIGINT       REFERENCES approval_workflows(id) ON DELETE RESTRICT,
  doc_type        VARCHAR(48)  NOT NULL,
  doc_id          TEXT         NOT NULL,
  requested_by    BIGINT       NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  approver_id     BIGINT       REFERENCES users(id) ON DELETE RESTRICT,
  status          VARCHAR(24)  NOT NULL DEFAULT 'pending'
                  CHECK (status IN ('pending', 'approved', 'rejected', 'cancelled')),
  decision_note   TEXT,
  decided_at      TIMESTAMPTZ,
  created_at      TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at      TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);

CREATE TABLE attachments (
  id            BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id     BIGINT       NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  document_type VARCHAR(64)  NOT NULL,
  document_id   TEXT         NOT NULL,
  file_name     VARCHAR(255) NOT NULL,
  mime_type     VARCHAR(120) NOT NULL,
  file_size     BIGINT       NOT NULL,
  storage_key   TEXT         NOT NULL, -- S3/Object storage key; serve via signed URL
  uploaded_by   BIGINT       REFERENCES users(id) ON DELETE RESTRICT,
  created_at    TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);
CREATE INDEX idx_attachments_doc ON attachments (tenant_id, document_type, document_id);

-- =============================================================================
-- M12 Core Tax & COA Prerequisites (tax_rates & chart_of_accounts referenced by M03/M05)
-- =============================================================================
CREATE TABLE fiscal_years (
  id         BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id  BIGINT      NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  code       VARCHAR(32) NOT NULL, -- e.g. 'FY2026-27' (July-June)
  start_date DATE        NOT NULL,
  end_date   DATE        NOT NULL,
  status     VARCHAR(24) NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'closing', 'closed')),
  closed_by  BIGINT      REFERENCES users(id),
  closed_at  TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, code)
);

CREATE TABLE chart_of_accounts (
  id              BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id       BIGINT       NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  parent_id       BIGINT       REFERENCES chart_of_accounts(id) ON DELETE RESTRICT,
  code            VARCHAR(24)  NOT NULL,
  name_bn         VARCHAR(180) NOT NULL,
  name_en         VARCHAR(180) NOT NULL,
  account_type    VARCHAR(24)  NOT NULL CHECK (account_type IN ('asset', 'liability', 'equity', 'income', 'expense')),
  account_subtype VARCHAR(48), -- cash, bank, mfs, ar, ap, inventory, vat_payable, sd_payable, rounding, etc.
  normal_balance  VARCHAR(12)  NOT NULL CHECK (normal_balance IN ('debit', 'credit')),
  is_group        BOOLEAN      NOT NULL DEFAULT FALSE,
  is_system       BOOLEAN      NOT NULL DEFAULT FALSE,
  is_active       BOOLEAN      NOT NULL DEFAULT TRUE,
  created_at      TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at      TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  deleted_at      TIMESTAMPTZ
);
CREATE UNIQUE INDEX uq_coa_code ON chart_of_accounts (tenant_id, code) WHERE deleted_at IS NULL;

CREATE TABLE cost_centers (
  id         BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id  BIGINT       NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  code       VARCHAR(32)  NOT NULL,
  name_bn    VARCHAR(150) NOT NULL,
  name_en    VARCHAR(150) NOT NULL,
  is_active  BOOLEAN      NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  deleted_at TIMESTAMPTZ
);
CREATE UNIQUE INDEX uq_cost_center ON cost_centers (tenant_id, code) WHERE deleted_at IS NULL;
ALTER TABLE branches ADD CONSTRAINT fk_branch_cost_center FOREIGN KEY (cost_center_id) REFERENCES cost_centers(id) ON DELETE RESTRICT;

CREATE TABLE tax_rates (
  id                    BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id             BIGINT       NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  code                  VARCHAR(32)  NOT NULL,
  name_bn               VARCHAR(120) NOT NULL,
  name_en               VARCHAR(120) NOT NULL,
  tax_category          VARCHAR(24)  NOT NULL CHECK (tax_category IN ('vat', 'sd', 'ait', 'vds', 'exempt', 'zero_rated')),
  rate_percent          DECIMAL(6,3) NOT NULL DEFAULT 0.000,
  payable_account_id    BIGINT       REFERENCES chart_of_accounts(id),
  receivable_account_id BIGINT       REFERENCES chart_of_accounts(id),
  is_active             BOOLEAN      NOT NULL DEFAULT TRUE,
  created_at            TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at            TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  deleted_at            TIMESTAMPTZ
);
CREATE UNIQUE INDEX uq_tax_code ON tax_rates (tenant_id, code) WHERE deleted_at IS NULL;

-- =============================================================================
-- M03: Products, Variants, Multi-Barcodes, Units & Branch Pricing (7 + 4 prod tables)
-- =============================================================================
CREATE TABLE categories (
  id                   BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id            BIGINT       NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  parent_id            BIGINT       REFERENCES categories(id) ON DELETE RESTRICT,
  name_bn              VARCHAR(150) NOT NULL,
  name_en              VARCHAR(150) NOT NULL,
  inventory_account_id BIGINT       REFERENCES chart_of_accounts(id),
  sales_account_id     BIGINT       REFERENCES chart_of_accounts(id),
  cogs_account_id      BIGINT       REFERENCES chart_of_accounts(id),
  sync_seq             BIGINT       NOT NULL DEFAULT nextval('global_sync_seq'),
  is_active            BOOLEAN      NOT NULL DEFAULT TRUE,
  created_at           TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at           TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  deleted_at           TIMESTAMPTZ
);

CREATE TABLE brands (
  id         BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id  BIGINT       NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  name_bn    VARCHAR(150) NOT NULL,
  name_en    VARCHAR(150) NOT NULL,
  is_active  BOOLEAN      NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  deleted_at TIMESTAMPTZ
);

CREATE TABLE units (
  id            BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id     BIGINT      NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  code          VARCHAR(16) NOT NULL,
  name_bn       VARCHAR(64) NOT NULL,
  name_en       VARCHAR(64) NOT NULL,
  allow_decimal BOOLEAN     NOT NULL DEFAULT FALSE,
  is_active     BOOLEAN     NOT NULL DEFAULT TRUE,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  deleted_at    TIMESTAMPTZ
);
CREATE UNIQUE INDEX uq_unit_code ON units (tenant_id, code) WHERE deleted_at IS NULL;

CREATE TABLE products (
  id                  BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id           BIGINT       NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  category_id         BIGINT       REFERENCES categories(id) ON DELETE RESTRICT,
  brand_id            BIGINT       REFERENCES brands(id) ON DELETE RESTRICT,
  base_unit_id        BIGINT       NOT NULL REFERENCES units(id) ON DELETE RESTRICT,
  tax_rate_id         BIGINT       REFERENCES tax_rates(id) ON DELETE RESTRICT,
  sd_rate_id          BIGINT       REFERENCES tax_rates(id) ON DELETE RESTRICT,
  price_includes_vat  BOOLEAN      NOT NULL DEFAULT TRUE,
  product_type        VARCHAR(24)  NOT NULL DEFAULT 'finished'
                      CHECK (product_type IN ('finished', 'raw_material', 'semi_finished', 'combo', 'service')),
  name_bn             VARCHAR(220) NOT NULL,
  name_en             VARCHAR(220) NOT NULL,
  description         TEXT,        -- Recovered POS field
  image_url           TEXT,        -- Recovered POS field
  is_sellable         BOOLEAN      NOT NULL DEFAULT TRUE,
  is_purchasable      BOOLEAN      NOT NULL DEFAULT TRUE,
  track_stock         BOOLEAN      NOT NULL DEFAULT TRUE,
  track_batch_expiry  BOOLEAN      NOT NULL DEFAULT FALSE,
  valuation_method    VARCHAR(24)  NOT NULL DEFAULT 'weighted_avg' CHECK (valuation_method IN ('weighted_avg')),
  standard_cost       DECIMAL(12,4) NOT NULL DEFAULT 0.0000,
  reorder_qty         DECIMAL(12,3) NOT NULL DEFAULT 0.000,
  sync_seq            BIGINT       NOT NULL DEFAULT nextval('global_sync_seq'),
  is_active           BOOLEAN      NOT NULL DEFAULT TRUE,
  created_by          BIGINT       REFERENCES users(id),
  created_at          TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at          TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  deleted_at          TIMESTAMPTZ
);
CREATE INDEX idx_products_name_bn_trgm ON products USING GIN (name_bn gin_trgm_ops);
CREATE INDEX idx_products_name_en_trgm ON products USING GIN (name_en gin_trgm_ops);

CREATE TABLE product_variants (
  id              BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id       BIGINT        NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  product_id      BIGINT        NOT NULL REFERENCES products(id) ON DELETE RESTRICT,
  sku             VARCHAR(64)   NOT NULL,
  variant_name_bn VARCHAR(180),
  variant_name_en VARCHAR(180),
  retail_price    DECIMAL(14,2) NOT NULL DEFAULT 0.00,
  wholesale_price DECIMAL(14,2) NOT NULL DEFAULT 0.00,
  min_stock       DECIMAL(12,3) NOT NULL DEFAULT 0.000,
  is_scale_item   BOOLEAN       NOT NULL DEFAULT FALSE,
  scale_plu_code  VARCHAR(16),
  sync_seq        BIGINT        NOT NULL DEFAULT nextval('global_sync_seq'),
  is_active       BOOLEAN       NOT NULL DEFAULT TRUE,
  created_at      TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  updated_at      TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  deleted_at      TIMESTAMPTZ
);
CREATE UNIQUE INDEX uq_variant_sku ON product_variants (tenant_id, sku) WHERE deleted_at IS NULL;

CREATE TABLE unit_conversions (
  id                BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id         BIGINT        NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  product_id        BIGINT        NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  from_unit_id      BIGINT        NOT NULL REFERENCES units(id) ON DELETE RESTRICT,
  to_unit_id        BIGINT        NOT NULL REFERENCES units(id) ON DELETE RESTRICT,
  conversion_factor DECIMAL(12,4) NOT NULL CHECK (conversion_factor > 0),
  UNIQUE (tenant_id, product_id, from_unit_id, to_unit_id)
);

CREATE TABLE combo_items (
  id         BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id  BIGINT        NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  combo_product_id BIGINT  NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  variant_id BIGINT        NOT NULL REFERENCES product_variants(id) ON DELETE RESTRICT,
  quantity   DECIMAL(12,3) NOT NULL CHECK (quantity > 0)
);

-- Production Additions for M03
CREATE TABLE product_barcodes (
  id         BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id  BIGINT        NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  variant_id BIGINT        NOT NULL REFERENCES product_variants(id) ON DELETE CASCADE,
  barcode    VARCHAR(64)   NOT NULL,
  unit_id    BIGINT        NOT NULL REFERENCES units(id) ON DELETE RESTRICT,
  qty        DECIMAL(12,3) NOT NULL DEFAULT 1.000 CHECK (qty > 0),
  is_primary BOOLEAN       NOT NULL DEFAULT FALSE,
  sync_seq   BIGINT        NOT NULL DEFAULT nextval('global_sync_seq'),
  created_at TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  deleted_at TIMESTAMPTZ
);
CREATE UNIQUE INDEX uq_product_barcode ON product_barcodes (tenant_id, barcode) WHERE deleted_at IS NULL;

CREATE TABLE branch_prices (
  id              BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id       BIGINT        NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  branch_id       BIGINT        NOT NULL REFERENCES branches(id) ON DELETE CASCADE,
  variant_id      BIGINT        NOT NULL REFERENCES product_variants(id) ON DELETE CASCADE,
  retail_price    DECIMAL(14,2) NOT NULL,
  wholesale_price DECIMAL(14,2),
  valid_from      TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  sync_seq        BIGINT        NOT NULL DEFAULT nextval('global_sync_seq'),
  created_at      TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, branch_id, variant_id, valid_from)
);

CREATE TABLE price_history (
  id          BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id   BIGINT        NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  branch_id   BIGINT        REFERENCES branches(id) ON DELETE RESTRICT,
  variant_id  BIGINT        NOT NULL REFERENCES product_variants(id) ON DELETE RESTRICT,
  old_price   DECIMAL(14,2) NOT NULL,
  new_price   DECIMAL(14,2) NOT NULL,
  changed_by  BIGINT        NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  reason      TEXT,
  changed_at  TIMESTAMPTZ   NOT NULL DEFAULT NOW()
);

CREATE TABLE product_taxes (
  id          BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id   BIGINT NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  product_id  BIGINT NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  tax_rate_id BIGINT NOT NULL REFERENCES tax_rates(id) ON DELETE RESTRICT,
  apply_order INT    NOT NULL DEFAULT 1, -- 1 = SD on base, 2 = VAT on (base + SD)
  UNIQUE (tenant_id, product_id, tax_rate_id)
);

-- =============================================================================
-- M04: Inventory, Batches & Append-Only Item Ledger (6 tables)
-- =============================================================================
CREATE TABLE stock_batches (
  id           BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id    BIGINT        NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  warehouse_id BIGINT        NOT NULL REFERENCES warehouses(id) ON DELETE RESTRICT,
  variant_id   BIGINT        NOT NULL REFERENCES product_variants(id) ON DELETE RESTRICT,
  batch_no     VARCHAR(64),
  expiry_date  DATE,
  quantity     DECIMAL(12,3) NOT NULL DEFAULT 0.000,
  unit_cost    DECIMAL(12,4) NOT NULL DEFAULT 0.0000,
  created_at   TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  updated_at   TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_stock_batch UNIQUE NULLS NOT DISTINCT (tenant_id, warehouse_id, variant_id, batch_no)
);
CREATE INDEX idx_stock_batch_expiry ON stock_batches (tenant_id, variant_id, expiry_date);

CREATE TABLE item_ledger_entries (
  id               UUID          PRIMARY KEY, -- UUIDv7
  tenant_id        BIGINT        NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  warehouse_id     BIGINT        NOT NULL REFERENCES warehouses(id) ON DELETE RESTRICT,
  variant_id       BIGINT        NOT NULL REFERENCES product_variants(id) ON DELETE RESTRICT,
  batch_id         BIGINT        REFERENCES stock_batches(id) ON DELETE RESTRICT,
  entry_type       VARCHAR(32)   NOT NULL CHECK (entry_type IN (
                     'opening', 'purchase', 'purchase_return', 'sale', 'sale_return',
                     'transfer_out', 'transfer_in', 'adjustment_in', 'adjustment_out',
                     'production_consume', 'production_output', 'damaged_writeoff'
                   )),
  qty_in           DECIMAL(12,3) NOT NULL DEFAULT 0.000 CHECK (qty_in >= 0),
  qty_out          DECIMAL(12,3) NOT NULL DEFAULT 0.000 CHECK (qty_out >= 0),
  unit_cost        DECIMAL(12,4) NOT NULL DEFAULT 0.0000,
  value_in         DECIMAL(14,2) NOT NULL DEFAULT 0.00,
  value_out        DECIMAL(14,2) NOT NULL DEFAULT 0.00,
  balance_qty      DECIMAL(12,3) NOT NULL,
  balance_value    DECIMAL(14,2) NOT NULL,
  avg_cost_after   DECIMAL(12,4) NOT NULL,
  source_type      VARCHAR(48)   NOT NULL,
  source_id        TEXT          NOT NULL,
  journal_entry_id BIGINT,       -- Nullable in Phase 1/2, populated in Phase 3
  posting_date     TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  business_date    DATE          NOT NULL,
  created_by       BIGINT        REFERENCES users(id),
  created_at       TIMESTAMPTZ   NOT NULL DEFAULT NOW()
);
CREATE INDEX idx_ile_wh_var_post ON item_ledger_entries (tenant_id, warehouse_id, variant_id, posting_date, id);
CREATE INDEX idx_ile_source ON item_ledger_entries (tenant_id, source_type, source_id);

CREATE TABLE stock_adjustments (
  id           BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id    BIGINT      NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  branch_id    BIGINT      NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  warehouse_id BIGINT      NOT NULL REFERENCES warehouses(id) ON DELETE RESTRICT,
  adj_no       VARCHAR(48) NOT NULL,
  adj_date     DATE        NOT NULL,
  status       VARCHAR(24) NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'approved', 'cancelled')),
  reason       TEXT,
  created_by   BIGINT      NOT NULL REFERENCES users(id),
  approved_by  BIGINT      REFERENCES users(id),
  journal_entry_id BIGINT,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, adj_no)
);

CREATE TABLE stock_adjustment_items (
  id             BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  adjustment_id  BIGINT        NOT NULL REFERENCES stock_adjustments(id) ON DELETE CASCADE,
  variant_id     BIGINT        NOT NULL REFERENCES product_variants(id) ON DELETE RESTRICT,
  batch_id       BIGINT        REFERENCES stock_batches(id) ON DELETE RESTRICT,
  system_qty     DECIMAL(12,3) NOT NULL,
  counted_qty    DECIMAL(12,3) NOT NULL,
  difference_qty DECIMAL(12,3) NOT NULL,
  unit_cost      DECIMAL(12,4) NOT NULL,
  reason         TEXT          -- Recovered POS field (line-level reason)
);

CREATE TABLE stock_transfers (
  id                BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id         BIGINT      NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  from_warehouse_id BIGINT      NOT NULL REFERENCES warehouses(id) ON DELETE RESTRICT,
  to_warehouse_id   BIGINT      NOT NULL REFERENCES warehouses(id) ON DELETE RESTRICT,
  transit_warehouse_id BIGINT   REFERENCES warehouses(id) ON DELETE RESTRICT,
  transfer_no       VARCHAR(48) NOT NULL,
  status            VARCHAR(24) NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'in_transit', 'received', 'cancelled')),
  sent_by           BIGINT      REFERENCES users(id),
  received_by       BIGINT      REFERENCES users(id),
  sent_at           TIMESTAMPTZ,
  received_at       TIMESTAMPTZ,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, transfer_no)
);

CREATE TABLE stock_transfer_items (
  id                BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  transfer_id       BIGINT        NOT NULL REFERENCES stock_transfers(id) ON DELETE CASCADE,
  variant_id        BIGINT        NOT NULL REFERENCES product_variants(id) ON DELETE RESTRICT,
  batch_id          BIGINT        REFERENCES stock_batches(id) ON DELETE RESTRICT,
  quantity_sent     DECIMAL(12,3) NOT NULL CHECK (quantity_sent > 0),
  quantity_received DECIMAL(12,3) NOT NULL DEFAULT 0.000,
  unit_cost         DECIMAL(12,4) NOT NULL
);

-- =============================================================================
-- M07: Customers, Loyalty & Store Credit (4 + 2 prod tables)
-- =============================================================================
CREATE TABLE customer_groups (
  id               BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id        BIGINT       NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  name_bn          VARCHAR(120) NOT NULL,
  name_en          VARCHAR(120) NOT NULL,
  discount_percent DECIMAL(5,2) NOT NULL DEFAULT 0.00,
  price_type       VARCHAR(16)  NOT NULL DEFAULT 'retail' CHECK (price_type IN ('retail', 'wholesale')),
  is_active        BOOLEAN      NOT NULL DEFAULT TRUE,
  created_at       TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at       TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  deleted_at       TIMESTAMPTZ
);

CREATE TABLE customers (
  id             UUID          PRIMARY KEY, -- UUIDv7 (offline-creatable)
  tenant_id      BIGINT        NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  group_id       BIGINT        REFERENCES customer_groups(id) ON DELETE RESTRICT,
  customer_code  VARCHAR(40),
  name           VARCHAR(180)  NOT NULL,
  mobile         VARCHAR(20),  -- Normalized E.164 (+8801XXXXXXXXX)
  address        TEXT,
  bin_number     VARCHAR(32),
  birth_date     DATE,         -- Recovered POS field
  credit_limit   DECIMAL(14,2) NOT NULL DEFAULT 0.00,
  credit_days    INT           NOT NULL DEFAULT 0,
  due_balance    DECIMAL(14,2) NOT NULL DEFAULT 0.00,
  loyalty_points DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  store_credit   DECIMAL(14,2) NOT NULL DEFAULT 0.00,
  sms_opt_in     BOOLEAN       NOT NULL DEFAULT FALSE,
  sms_opt_in_at  TIMESTAMPTZ,
  sync_seq       BIGINT        NOT NULL DEFAULT nextval('global_sync_seq'),
  is_active      BOOLEAN       NOT NULL DEFAULT TRUE,
  created_at     TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  updated_at     TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  deleted_at     TIMESTAMPTZ
);
CREATE UNIQUE INDEX uq_customer_mobile ON customers (tenant_id, mobile) WHERE deleted_at IS NULL AND mobile IS NOT NULL;
CREATE INDEX idx_customers_name_trgm ON customers USING GIN (name gin_trgm_ops);

CREATE TABLE loyalty_transactions (
  id            UUID          PRIMARY KEY, -- UUIDv7
  tenant_id     BIGINT        NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  customer_id   UUID          NOT NULL REFERENCES customers(id) ON DELETE RESTRICT,
  txn_type      VARCHAR(24)   NOT NULL CHECK (txn_type IN ('earn', 'redeem', 'expire', 'adjust', 'reverse')),
  points        DECIMAL(12,2) NOT NULL,
  balance_after DECIMAL(12,2) NOT NULL,
  source_type   VARCHAR(48)   NOT NULL,
  source_id     TEXT          NOT NULL,
  created_at    TIMESTAMPTZ   NOT NULL DEFAULT NOW()
);

CREATE TABLE store_credit_transactions (
  id            UUID          PRIMARY KEY, -- UUIDv7 (Production addition)
  tenant_id     BIGINT        NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  customer_id   UUID          NOT NULL REFERENCES customers(id) ON DELETE RESTRICT,
  txn_type      VARCHAR(24)   NOT NULL CHECK (txn_type IN ('credit', 'debit', 'adjust')),
  amount        DECIMAL(14,2) NOT NULL,
  balance_after DECIMAL(14,2) NOT NULL,
  source_type   VARCHAR(48)   NOT NULL,
  source_id     TEXT          NOT NULL,
  created_at    TIMESTAMPTZ   NOT NULL DEFAULT NOW()
);

-- =============================================================================
-- M11: Shifts, Cash Movements & Daily Expenses (4 tables)
-- =============================================================================
CREATE TABLE shifts (
  id                      UUID          PRIMARY KEY, -- UUIDv7 (offline-creatable)
  tenant_id               BIGINT        NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  branch_id               BIGINT        NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  device_id               BIGINT        NOT NULL REFERENCES devices(id) ON DELETE RESTRICT,
  user_id                 BIGINT        NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  business_date           DATE          NOT NULL,
  opened_at               TIMESTAMPTZ   NOT NULL,
  closed_at               TIMESTAMPTZ,
  opening_cash            DECIMAL(14,2) NOT NULL DEFAULT 0.00,
  expected_cash           DECIMAL(14,2), -- Locked at close; late offline bills tracked separately
  actual_cash             DECIMAL(14,2),
  variance                DECIMAL(14,2),
  late_sync_adjustment    DECIMAL(14,2) NOT NULL DEFAULT 0.00,
  note_denominations_json JSONB,
  status                  VARCHAR(16)   NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'closed')),
  approved_by             BIGINT        REFERENCES users(id),
  note                    TEXT,
  synced_at               TIMESTAMPTZ,
  created_at              TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  updated_at              TIMESTAMPTZ   NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX uq_open_shift ON shifts (tenant_id, device_id) WHERE status = 'open';

CREATE TABLE cash_movements (
  id            UUID          PRIMARY KEY, -- UUIDv7
  tenant_id     BIGINT        NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  shift_id      UUID          NOT NULL REFERENCES shifts(id) ON DELETE RESTRICT,
  movement_type VARCHAR(16)   NOT NULL CHECK (movement_type IN ('in', 'out')),
  amount        DECIMAL(14,2) NOT NULL CHECK (amount > 0),
  reason        TEXT          NOT NULL,
  user_id       BIGINT        NOT NULL REFERENCES users(id),
  synced_at     TIMESTAMPTZ,
  created_at    TIMESTAMPTZ   NOT NULL DEFAULT NOW()
);

CREATE TABLE expense_categories (
  id         BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id  BIGINT       NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  name_bn    VARCHAR(150) NOT NULL,
  name_en    VARCHAR(150) NOT NULL,
  account_id BIGINT       REFERENCES chart_of_accounts(id),
  is_active  BOOLEAN      NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  deleted_at TIMESTAMPTZ
);

CREATE TABLE expenses (
  id                  BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id           BIGINT        NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  branch_id           BIGINT        NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  shift_id            UUID          REFERENCES shifts(id) ON DELETE RESTRICT,
  expense_category_id BIGINT        NOT NULL REFERENCES expense_categories(id) ON DELETE RESTRICT,
  expense_date        DATE          NOT NULL,
  amount              DECIMAL(14,2) NOT NULL CHECK (amount > 0),
  note                TEXT,
  journal_entry_id    BIGINT,
  created_by          BIGINT        NOT NULL REFERENCES users(id),
  created_at          TIMESTAMPTZ   NOT NULL DEFAULT NOW()
);

-- =============================================================================
-- M10: Promotions & Online-Only Atomic Coupons (3 tables)
-- =============================================================================
CREATE TABLE promotions (
  id           BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id    BIGINT        NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  branch_id    BIGINT        REFERENCES branches(id) ON DELETE CASCADE,
  name_bn      VARCHAR(180)  NOT NULL,
  name_en      VARCHAR(180)  NOT NULL,
  promo_type   VARCHAR(24)   NOT NULL CHECK (promo_type IN ('percent', 'fixed', 'bogo', 'min_purchase')),
  discount_val DECIMAL(14,2) NOT NULL DEFAULT 0.00,
  buy_qty      INT,
  free_qty     INT,
  min_purchase DECIMAL(14,2) NOT NULL DEFAULT 0.00,
  priority     INT           NOT NULL DEFAULT 10,
  is_stackable BOOLEAN       NOT NULL DEFAULT FALSE,
  starts_at    TIMESTAMPTZ   NOT NULL,
  ends_at      TIMESTAMPTZ   NOT NULL,
  is_active    BOOLEAN       NOT NULL DEFAULT TRUE,
  created_at   TIMESTAMPTZ   NOT NULL DEFAULT NOW()
);

CREATE TABLE promotion_items (
  id           BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  promotion_id BIGINT NOT NULL REFERENCES promotions(id) ON DELETE CASCADE,
  variant_id   BIGINT REFERENCES product_variants(id) ON DELETE CASCADE,
  category_id  BIGINT REFERENCES categories(id) ON DELETE CASCADE,
  CHECK ((variant_id IS NULL) <> (category_id IS NULL))
);

CREATE TABLE coupons (
  id           BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id    BIGINT        NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  code         VARCHAR(40)   NOT NULL,
  discount_type VARCHAR(16)  NOT NULL CHECK (discount_type IN ('percent', 'fixed')),
  discount_val DECIMAL(14,2) NOT NULL,
  max_uses     INT,
  used_count   INT           NOT NULL DEFAULT 0 CHECK (max_uses IS NULL OR used_count <= max_uses),
  starts_at    TIMESTAMPTZ   NOT NULL,
  ends_at      TIMESTAMPTZ   NOT NULL,
  is_active    BOOLEAN       NOT NULL DEFAULT TRUE,
  UNIQUE (tenant_id, code)
);

-- =============================================================================
-- M05: POS Sales, Payments, Returns & Gift Vouchers (6 + 2 prod tables)
-- =============================================================================
CREATE TABLE payment_methods (
  id            BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id     BIGINT       NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  code          VARCHAR(32)  NOT NULL,
  name_bn       VARCHAR(100) NOT NULL,
  name_en       VARCHAR(100) NOT NULL,
  method_type   VARCHAR(24)  NOT NULL CHECK (method_type IN ('cash', 'card', 'mfs', 'bank', 'credit', 'voucher', 'points')),
  gl_account_id BIGINT       REFERENCES chart_of_accounts(id),
  requires_ref  BOOLEAN      NOT NULL DEFAULT FALSE,
  is_active     BOOLEAN      NOT NULL DEFAULT TRUE,
  UNIQUE (tenant_id, code)
);

CREATE TABLE gift_vouchers (
  id             BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id      BIGINT        NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  code           VARCHAR(48)   NOT NULL,
  initial_amount DECIMAL(14,2) NOT NULL CHECK (initial_amount > 0),
  balance        DECIMAL(14,2) NOT NULL CHECK (balance >= 0),
  expiry_date    DATE,
  status         VARCHAR(24)   NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'redeemed', 'expired', 'void')),
  created_at     TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, code)
);

CREATE TABLE sales (
  id                  UUID          PRIMARY KEY, -- UUIDv7
  tenant_id           BIGINT        NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  branch_id           BIGINT        NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  warehouse_id        BIGINT        NOT NULL REFERENCES warehouses(id) ON DELETE RESTRICT,
  device_id           BIGINT        REFERENCES devices(id) ON DELETE RESTRICT,
  shift_id            UUID          REFERENCES shifts(id) ON DELETE RESTRICT,
  customer_id         UUID          REFERENCES customers(id) ON DELETE RESTRICT,
  coupon_id           BIGINT        REFERENCES coupons(id) ON DELETE RESTRICT,
  sale_channel        VARCHAR(16)   NOT NULL DEFAULT 'pos' CHECK (sale_channel IN ('pos', 'b2b', 'online')),
  invoice_no          VARCHAR(64)   NOT NULL,
  business_date       DATE          NOT NULL,
  sold_at             TIMESTAMPTZ   NOT NULL,
  synced_at           TIMESTAMPTZ,  -- Recovered POS field
  subtotal            DECIMAL(14,2) NOT NULL,
  item_discount_total DECIMAL(14,2) NOT NULL DEFAULT 0.00, -- Recovered POS field
  bill_discount       DECIMAL(14,2) NOT NULL DEFAULT 0.00, -- Recovered POS field
  discount_total      DECIMAL(14,2) NOT NULL DEFAULT 0.00,
  sd_total            DECIMAL(14,2) NOT NULL DEFAULT 0.00,
  vat_total           DECIMAL(14,2) NOT NULL DEFAULT 0.00,
  service_charge      DECIMAL(14,2) NOT NULL DEFAULT 0.00, -- Recovered POS field
  rounding            DECIMAL(14,2) NOT NULL DEFAULT 0.00,
  grand_total         DECIMAL(14,2) NOT NULL,
  paid_amount         DECIMAL(14,2) NOT NULL DEFAULT 0.00,
  due_amount          DECIMAL(14,2) NOT NULL DEFAULT 0.00,
  points_earned       DECIMAL(12,2) NOT NULL DEFAULT 0.00, -- Recovered POS field
  due_date            DATE,
  status              VARCHAR(24)   NOT NULL DEFAULT 'completed'
                      CHECK (status IN ('held', 'completed', 'voided', 'returned', 'partially_returned')),
  cashier_id          BIGINT        NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  voided_by           BIGINT        REFERENCES users(id) ON DELETE RESTRICT, -- Recovered POS field
  note                TEXT,         -- Recovered POS field
  negative_stock_flag BOOLEAN       NOT NULL DEFAULT FALSE,
  sync_discrepancy_flag BOOLEAN     NOT NULL DEFAULT FALSE,
  journal_entry_id    BIGINT,
  created_at          TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  updated_at          TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, invoice_no),
  CHECK (grand_total = paid_amount + due_amount)
);
CREATE INDEX idx_sales_branch_date ON sales (tenant_id, branch_id, business_date, status);
CREATE INDEX idx_sales_customer ON sales (tenant_id, customer_id);
CREATE INDEX idx_sales_shift ON sales (tenant_id, shift_id);

CREATE TABLE sale_items (
  id                    UUID          PRIMARY KEY, -- UUIDv7
  sale_id               UUID          NOT NULL REFERENCES sales(id) ON DELETE CASCADE,
  variant_id            BIGINT        NOT NULL REFERENCES product_variants(id) ON DELETE RESTRICT,
  batch_id              BIGINT        REFERENCES stock_batches(id) ON DELETE RESTRICT,
  promotion_id          BIGINT        REFERENCES promotions(id) ON DELETE RESTRICT,
  product_name_snapshot VARCHAR(220)  NOT NULL,
  unit_id               BIGINT        NOT NULL REFERENCES units(id) ON DELETE RESTRICT,
  conversion_factor     DECIMAL(12,4) NOT NULL DEFAULT 1.0000,
  base_qty              DECIMAL(12,3) NOT NULL,
  quantity              DECIMAL(12,3) NOT NULL CHECK (quantity > 0),
  unit_price            DECIMAL(14,2) NOT NULL,
  unit_cost             DECIMAL(12,4) NOT NULL DEFAULT 0.0000,
  discount_amount       DECIMAL(14,2) NOT NULL DEFAULT 0.00,
  sd_rate               DECIMAL(6,3)  NOT NULL DEFAULT 0.000,
  sd_amount             DECIMAL(14,2) NOT NULL DEFAULT 0.00,
  vat_rate              DECIMAL(6,3)  NOT NULL DEFAULT 0.000,
  vat_amount            DECIMAL(14,2) NOT NULL DEFAULT 0.00,
  line_total            DECIMAL(14,2) NOT NULL,
  returned_qty          DECIMAL(12,3) NOT NULL DEFAULT 0.000 CHECK (returned_qty >= 0 AND returned_qty <= quantity)
);
CREATE INDEX idx_sale_items_sale ON sale_items (sale_id);
CREATE INDEX idx_sale_items_variant ON sale_items (variant_id);

CREATE TABLE payments (
  id                UUID          PRIMARY KEY, -- UUIDv7
  tenant_id         BIGINT        NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  sale_id           UUID          NOT NULL REFERENCES sales(id) ON DELETE CASCADE,
  payment_method_id BIGINT        NOT NULL REFERENCES payment_methods(id) ON DELETE RESTRICT,
  method_type       VARCHAR(24)   NOT NULL,
  amount            DECIMAL(14,2) NOT NULL CHECK (amount >= 0),
  tendered_amount   DECIMAL(14,2) NOT NULL DEFAULT 0.00,
  change_amount     DECIMAL(14,2) NOT NULL DEFAULT 0.00,
  reference_no      VARCHAR(100),
  status            VARCHAR(24)   NOT NULL DEFAULT 'success' CHECK (status IN ('success', 'pending', 'failed', 'refunded')),
  paid_at           TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  CHECK (method_type <> 'cash' OR amount = tendered_amount - change_amount)
);
CREATE INDEX idx_payments_sale ON payments (sale_id);

CREATE TABLE gift_voucher_transactions (
  id           BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  voucher_id   BIGINT        NOT NULL REFERENCES gift_vouchers(id) ON DELETE RESTRICT,
  sale_id      UUID          REFERENCES sales(id) ON DELETE RESTRICT,
  txn_type     VARCHAR(24)   NOT NULL CHECK (txn_type IN ('issue', 'redeem', 'refund', 'expire')),
  amount       DECIMAL(14,2) NOT NULL,
  balance_after DECIMAL(14,2) NOT NULL,
  created_at   TIMESTAMPTZ   NOT NULL DEFAULT NOW()
);

CREATE TABLE sales_returns (
  id               UUID          PRIMARY KEY, -- UUIDv7
  tenant_id        BIGINT        NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  branch_id        BIGINT        NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  warehouse_id     BIGINT        NOT NULL REFERENCES warehouses(id) ON DELETE RESTRICT,
  sale_id          UUID          NOT NULL REFERENCES sales(id) ON DELETE RESTRICT,
  shift_id         UUID          REFERENCES shifts(id) ON DELETE RESTRICT,
  return_no        VARCHAR(64)   NOT NULL,
  refund_type      VARCHAR(24)   NOT NULL CHECK (refund_type IN ('cash', 'store_credit', 'exchange', 'credit_note')),
  total_refund     DECIMAL(14,2) NOT NULL CHECK (total_refund >= 0),
  reason           TEXT,         -- Recovered POS field
  processed_by     BIGINT        NOT NULL REFERENCES users(id),
  approved_by      BIGINT        REFERENCES users(id),
  journal_entry_id BIGINT,
  returned_at      TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, return_no)
);

CREATE TABLE sales_return_items (
  id              UUID          PRIMARY KEY, -- UUIDv7
  sales_return_id UUID          NOT NULL REFERENCES sales_returns(id) ON DELETE CASCADE,
  sale_item_id    UUID          NOT NULL REFERENCES sale_items(id) ON DELETE RESTRICT,
  variant_id      BIGINT        NOT NULL REFERENCES product_variants(id) ON DELETE RESTRICT,
  condition       VARCHAR(16)   NOT NULL CHECK (condition IN ('good', 'damaged')),
  quantity        DECIMAL(12,3) NOT NULL CHECK (quantity > 0),
  refund_amount   DECIMAL(14,2) NOT NULL
);

-- Customer Payments & Allocations (M07 + Production Table)
CREATE TABLE customer_payments (
  id                UUID          PRIMARY KEY, -- UUIDv7
  tenant_id         BIGINT        NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  branch_id         BIGINT        NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  customer_id       UUID          NOT NULL REFERENCES customers(id) ON DELETE RESTRICT,
  shift_id          UUID          REFERENCES shifts(id) ON DELETE RESTRICT,
  receipt_no        VARCHAR(64)   NOT NULL,
  payment_method_id BIGINT        NOT NULL REFERENCES payment_methods(id) ON DELETE RESTRICT,
  amount            DECIMAL(14,2) NOT NULL CHECK (amount > 0),
  reference_no      VARCHAR(100),
  cheque_id         BIGINT,
  received_by       BIGINT        NOT NULL REFERENCES users(id),
  journal_entry_id  BIGINT,
  paid_at           TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, receipt_no)
);

CREATE TABLE customer_payment_allocations (
  id                  UUID          PRIMARY KEY, -- UUIDv7
  customer_payment_id UUID          NOT NULL REFERENCES customer_payments(id) ON DELETE CASCADE,
  sale_id             UUID          NOT NULL REFERENCES sales(id) ON DELETE RESTRICT,
  amount              DECIMAL(14,2) NOT NULL CHECK (amount > 0),
  UNIQUE (customer_payment_id, sale_id)
);

-- =============================================================================
-- M08: Suppliers, Requisitions, PO, GRN, Purchase Returns & Payments (10 + 1 prod)
-- =============================================================================
CREATE TABLE suppliers (
  id            BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id     BIGINT        NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  supplier_code VARCHAR(40)   NOT NULL,
  name_bn       VARCHAR(180)  NOT NULL,
  name_en       VARCHAR(180)  NOT NULL,
  mobile        VARCHAR(20),
  address       TEXT,
  bin_number    VARCHAR(32),
  due_balance   DECIMAL(14,2) NOT NULL DEFAULT 0.00,
  is_active     BOOLEAN       NOT NULL DEFAULT TRUE,
  created_at    TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  updated_at    TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  deleted_at    TIMESTAMPTZ
);
CREATE UNIQUE INDEX uq_supplier_code ON suppliers (tenant_id, supplier_code) WHERE deleted_at IS NULL;

CREATE TABLE purchase_requisitions (
  id         BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id  BIGINT      NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  branch_id  BIGINT      NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  req_no     VARCHAR(48) NOT NULL,
  status     VARCHAR(24) NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'submitted', 'approved', 'converted', 'cancelled')),
  created_by BIGINT      NOT NULL REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, req_no)
);

CREATE TABLE purchase_requisition_items (
  id             BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  requisition_id BIGINT        NOT NULL REFERENCES purchase_requisitions(id) ON DELETE CASCADE,
  variant_id     BIGINT        NOT NULL REFERENCES product_variants(id) ON DELETE RESTRICT,
  unit_id        BIGINT        NOT NULL REFERENCES units(id) ON DELETE RESTRICT,
  requested_qty  DECIMAL(12,3) NOT NULL CHECK (requested_qty > 0)
);

CREATE TABLE purchase_orders (
  id             BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id      BIGINT        NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  branch_id      BIGINT        NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  warehouse_id   BIGINT        NOT NULL REFERENCES warehouses(id) ON DELETE RESTRICT,
  supplier_id    BIGINT        NOT NULL REFERENCES suppliers(id) ON DELETE RESTRICT,
  requisition_id BIGINT        REFERENCES purchase_requisitions(id),
  po_no          VARCHAR(48)   NOT NULL,
  order_date     DATE          NOT NULL,
  status         VARCHAR(24)   NOT NULL DEFAULT 'draft'
                 CHECK (status IN ('draft', 'approved', 'partially_received', 'received', 'cancelled')),
  grand_total    DECIMAL(14,2) NOT NULL DEFAULT 0.00,
  created_by     BIGINT        NOT NULL REFERENCES users(id),
  approved_by    BIGINT        REFERENCES users(id),
  created_at     TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  updated_at     TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, po_no)
);

CREATE TABLE purchase_order_items (
  id           BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  po_id        BIGINT        NOT NULL REFERENCES purchase_orders(id) ON DELETE CASCADE,
  variant_id   BIGINT        NOT NULL REFERENCES product_variants(id) ON DELETE RESTRICT,
  unit_id      BIGINT        NOT NULL REFERENCES units(id) ON DELETE RESTRICT,
  ordered_qty  DECIMAL(12,3) NOT NULL CHECK (ordered_qty > 0),
  received_qty DECIMAL(12,3) NOT NULL DEFAULT 0.000,
  unit_price   DECIMAL(12,4) NOT NULL,
  vat_rate     DECIMAL(6,3)  NOT NULL DEFAULT 0.000
);

CREATE TABLE goods_receipts (
  id                  BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id           BIGINT        NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  branch_id           BIGINT        NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  warehouse_id        BIGINT        NOT NULL REFERENCES warehouses(id) ON DELETE RESTRICT,
  supplier_id         BIGINT        REFERENCES suppliers(id) ON DELETE RESTRICT,
  purchase_order_id   BIGINT        REFERENCES purchase_orders(id) ON DELETE RESTRICT, -- Nullable for direct cash purchase
  grn_no              VARCHAR(48)   NOT NULL,
  supplier_invoice_no VARCHAR(64),
  received_date       DATE          NOT NULL,
  landed_cost_total   DECIMAL(14,2) NOT NULL DEFAULT 0.00,
  subtotal            DECIMAL(14,2) NOT NULL DEFAULT 0.00,
  vat_total           DECIMAL(14,2) NOT NULL DEFAULT 0.00,
  grand_total         DECIMAL(14,2) NOT NULL DEFAULT 0.00,
  status              VARCHAR(24)   NOT NULL DEFAULT 'posted' CHECK (status IN ('draft', 'posted', 'cancelled')),
  journal_entry_id    BIGINT,
  created_by          BIGINT        NOT NULL REFERENCES users(id),
  created_at          TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, grn_no)
);

CREATE TABLE goods_receipt_items (
  id                    BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  grn_id                BIGINT        NOT NULL REFERENCES goods_receipts(id) ON DELETE CASCADE,
  po_item_id            BIGINT        REFERENCES purchase_order_items(id) ON DELETE RESTRICT,
  variant_id            BIGINT        NOT NULL REFERENCES product_variants(id) ON DELETE RESTRICT,
  unit_id               BIGINT        NOT NULL REFERENCES units(id) ON DELETE RESTRICT,
  conversion_factor     DECIMAL(12,4) NOT NULL DEFAULT 1.0000,
  received_qty          DECIMAL(12,3) NOT NULL CHECK (received_qty > 0),
  accepted_qty          DECIMAL(12,3) NOT NULL CHECK (accepted_qty >= 0),
  rejected_qty          DECIMAL(12,3) NOT NULL DEFAULT 0.000 CHECK (rejected_qty >= 0),
  base_qty              DECIMAL(12,3) NOT NULL,
  batch_no              VARCHAR(64),
  expiry_date           DATE,
  unit_cost             DECIMAL(12,4) NOT NULL,
  landed_cost_allocated DECIMAL(14,2) NOT NULL DEFAULT 0.00,
  vat_amount            DECIMAL(14,2) NOT NULL DEFAULT 0.00
);

CREATE TABLE purchase_returns (
  id               BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id        BIGINT        NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  grn_id           BIGINT        NOT NULL REFERENCES goods_receipts(id) ON DELETE RESTRICT,
  supplier_id      BIGINT        NOT NULL REFERENCES suppliers(id) ON DELETE RESTRICT,
  return_no        VARCHAR(48)   NOT NULL,
  total_amount     DECIMAL(14,2) NOT NULL,
  journal_entry_id BIGINT,
  created_by       BIGINT        NOT NULL REFERENCES users(id),
  created_at       TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, return_no)
);

CREATE TABLE purchase_return_items (
  id                 BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  purchase_return_id BIGINT        NOT NULL REFERENCES purchase_returns(id) ON DELETE CASCADE,
  grn_item_id        BIGINT        NOT NULL REFERENCES goods_receipt_items(id) ON DELETE RESTRICT,
  variant_id         BIGINT        NOT NULL REFERENCES product_variants(id) ON DELETE RESTRICT,
  quantity           DECIMAL(12,3) NOT NULL CHECK (quantity > 0),
  unit_cost          DECIMAL(12,4) NOT NULL
);

CREATE TABLE supplier_payments (
  id               BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id        BIGINT        NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  branch_id        BIGINT        NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  supplier_id      BIGINT        NOT NULL REFERENCES suppliers(id) ON DELETE RESTRICT,
  payment_no       VARCHAR(48)   NOT NULL,
  payment_method_id BIGINT       NOT NULL REFERENCES payment_methods(id) ON DELETE RESTRICT,
  gross_amount     DECIMAL(14,2) NOT NULL CHECK (gross_amount > 0),
  tds_amount       DECIMAL(14,2) NOT NULL DEFAULT 0.00,
  vds_amount       DECIMAL(14,2) NOT NULL DEFAULT 0.00,
  net_paid         DECIMAL(14,2) NOT NULL,
  cheque_id        BIGINT,
  journal_entry_id BIGINT,
  paid_by          BIGINT        NOT NULL REFERENCES users(id),
  paid_at          TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, payment_no)
);

CREATE TABLE supplier_payment_allocations (
  id                  BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  supplier_payment_id BIGINT        NOT NULL REFERENCES supplier_payments(id) ON DELETE CASCADE,
  grn_id              BIGINT        NOT NULL REFERENCES goods_receipts(id) ON DELETE RESTRICT,
  amount              DECIMAL(14,2) NOT NULL CHECK (amount > 0),
  UNIQUE (supplier_payment_id, grn_id)
);

-- =============================================================================
-- M06: B2B Wholesale (6 + 1 prod tables)
-- =============================================================================
CREATE TABLE quotations (
  id          BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id   BIGINT        NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  branch_id   BIGINT        NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  customer_id UUID          NOT NULL REFERENCES customers(id) ON DELETE RESTRICT,
  quote_no    VARCHAR(48)   NOT NULL,
  valid_until DATE,
  grand_total DECIMAL(14,2) NOT NULL DEFAULT 0.00,
  status      VARCHAR(24)   NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'sent', 'accepted', 'expired')),
  created_by  BIGINT        NOT NULL REFERENCES users(id),
  created_at  TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, quote_no)
);

CREATE TABLE quotation_items (
  id           BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  quotation_id BIGINT        NOT NULL REFERENCES quotations(id) ON DELETE CASCADE,
  variant_id   BIGINT        NOT NULL REFERENCES product_variants(id) ON DELETE RESTRICT,
  unit_id      BIGINT        NOT NULL REFERENCES units(id) ON DELETE RESTRICT,
  quantity     DECIMAL(12,3) NOT NULL,
  unit_price   DECIMAL(14,2) NOT NULL,
  line_total   DECIMAL(14,2) NOT NULL
);

CREATE TABLE sales_orders (
  id           BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id    BIGINT        NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  branch_id    BIGINT        NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  customer_id  UUID          NOT NULL REFERENCES customers(id) ON DELETE RESTRICT,
  quotation_id BIGINT        REFERENCES quotations(id),
  so_no        VARCHAR(48)   NOT NULL,
  grand_total  DECIMAL(14,2) NOT NULL DEFAULT 0.00,
  status       VARCHAR(24)   NOT NULL DEFAULT 'confirmed' CHECK (status IN ('draft', 'confirmed', 'partial_delivered', 'delivered', 'cancelled')),
  created_by   BIGINT        NOT NULL REFERENCES users(id),
  created_at   TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, so_no)
);

CREATE TABLE sales_order_items (
  id             BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  sales_order_id BIGINT        NOT NULL REFERENCES sales_orders(id) ON DELETE CASCADE,
  variant_id     BIGINT        NOT NULL REFERENCES product_variants(id) ON DELETE RESTRICT,
  unit_id        BIGINT        NOT NULL REFERENCES units(id) ON DELETE RESTRICT,
  ordered_qty    DECIMAL(12,3) NOT NULL,
  delivered_qty  DECIMAL(12,3) NOT NULL DEFAULT 0.000,
  unit_price     DECIMAL(14,2) NOT NULL
);

CREATE TABLE delivery_challans (
  id               BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id        BIGINT      NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  branch_id        BIGINT      NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  warehouse_id     BIGINT      NOT NULL REFERENCES warehouses(id) ON DELETE RESTRICT,
  sales_order_id   BIGINT      NOT NULL REFERENCES sales_orders(id) ON DELETE RESTRICT,
  challan_no       VARCHAR(48) NOT NULL,
  vehicle_no       VARCHAR(64),
  delivery_address TEXT,
  dispatched_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  journal_entry_id BIGINT,
  created_by       BIGINT      NOT NULL REFERENCES users(id),
  UNIQUE (tenant_id, challan_no)
);

CREATE TABLE delivery_challan_items (
  id            BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  challan_id    BIGINT        NOT NULL REFERENCES delivery_challans(id) ON DELETE CASCADE,
  so_item_id    BIGINT        NOT NULL REFERENCES sales_order_items(id) ON DELETE RESTRICT,
  variant_id    BIGINT        NOT NULL REFERENCES product_variants(id) ON DELETE RESTRICT,
  batch_id      BIGINT        REFERENCES stock_batches(id),
  delivered_qty DECIMAL(12,3) NOT NULL CHECK (delivered_qty > 0)
);

-- Production junction preventing double billing & double stock deduction
CREATE TABLE challan_invoice_links (
  id         BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  challan_id BIGINT NOT NULL UNIQUE REFERENCES delivery_challans(id) ON DELETE RESTRICT,
  sale_id    UUID   NOT NULL REFERENCES sales(id) ON DELETE RESTRICT
);

-- =============================================================================
-- M09: Manufacturing & Multi-Level BOM (5 tables)
-- =============================================================================
CREATE TABLE boms (
  id            BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id     BIGINT        NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  product_id    BIGINT        NOT NULL REFERENCES products(id) ON DELETE RESTRICT,
  version_no    INT           NOT NULL DEFAULT 1,
  output_qty    DECIMAL(12,3) NOT NULL DEFAULT 1.000,
  labor_cost    DECIMAL(14,2) NOT NULL DEFAULT 0.00,
  overhead_cost DECIMAL(14,2) NOT NULL DEFAULT 0.00,
  is_default    BOOLEAN       NOT NULL DEFAULT TRUE,
  is_active     BOOLEAN       NOT NULL DEFAULT TRUE,
  created_at    TIMESTAMPTZ   NOT NULL DEFAULT NOW()
);

CREATE TABLE bom_items (
  id               BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  bom_id           BIGINT        NOT NULL REFERENCES boms(id) ON DELETE CASCADE,
  variant_id       BIGINT        NOT NULL REFERENCES product_variants(id) ON DELETE RESTRICT,
  unit_id          BIGINT        NOT NULL REFERENCES units(id) ON DELETE RESTRICT,
  quantity         DECIMAL(12,4) NOT NULL CHECK (quantity > 0),
  wastage_percent  DECIMAL(5,2)  NOT NULL DEFAULT 0.00
);

CREATE TABLE production_orders (
  id                   BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id            BIGINT        NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  branch_id            BIGINT        NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  bom_id               BIGINT        NOT NULL REFERENCES boms(id) ON DELETE RESTRICT,
  raw_warehouse_id     BIGINT        NOT NULL REFERENCES warehouses(id) ON DELETE RESTRICT,
  fg_warehouse_id      BIGINT        NOT NULL REFERENCES warehouses(id) ON DELETE RESTRICT,
  prod_no              VARCHAR(48)   NOT NULL,
  planned_qty          DECIMAL(12,3) NOT NULL,
  produced_qty         DECIMAL(12,3) NOT NULL DEFAULT 0.000,
  status               VARCHAR(24)   NOT NULL DEFAULT 'planned' CHECK (status IN ('planned', 'in_progress', 'completed', 'cancelled')),
  journal_entry_id     BIGINT,
  created_by           BIGINT        NOT NULL REFERENCES users(id),
  created_at           TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, prod_no)
);

CREATE TABLE production_order_materials (
  id                  BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  production_order_id BIGINT        NOT NULL REFERENCES production_orders(id) ON DELETE CASCADE,
  variant_id          BIGINT        NOT NULL REFERENCES product_variants(id) ON DELETE RESTRICT,
  required_qty        DECIMAL(12,3) NOT NULL,
  issued_qty          DECIMAL(12,3) NOT NULL DEFAULT 0.000,
  consumed_qty        DECIMAL(12,3) NOT NULL DEFAULT 0.000,
  wastage_qty         DECIMAL(12,3) NOT NULL DEFAULT 0.000
);

CREATE TABLE production_outputs (
  id                  BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  production_order_id BIGINT        NOT NULL REFERENCES production_orders(id) ON DELETE CASCADE,
  good_qty            DECIMAL(12,3) NOT NULL DEFAULT 0.000,
  rejected_qty        DECIMAL(12,3) NOT NULL DEFAULT 0.000,
  unit_cost           DECIMAL(12,4) NOT NULL,
  batch_no            VARCHAR(64),
  expiry_date         DATE,
  recorded_at         TIMESTAMPTZ   NOT NULL DEFAULT NOW()
);

-- =============================================================================
-- M12 Remaining GL Tables + M13 Banking/PDC (3+4 tables)
-- =============================================================================
CREATE TABLE journal_entries (
  id             BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id      BIGINT        NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  branch_id      BIGINT        NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  fiscal_year_id BIGINT        NOT NULL REFERENCES fiscal_years(id) ON DELETE RESTRICT,
  voucher_no     VARCHAR(48)   NOT NULL,
  entry_type     VARCHAR(24)   NOT NULL CHECK (entry_type IN ('journal', 'receipt', 'payment', 'contra', 'sales', 'purchase', 'payroll', 'depreciation')),
  entry_date     DATE          NOT NULL,
  source_type    VARCHAR(48),
  source_id      TEXT,
  narration      TEXT,
  total_debit    DECIMAL(16,2) NOT NULL CHECK (total_debit >= 0),
  total_credit   DECIMAL(16,2) NOT NULL CHECK (total_credit >= 0),
  status         VARCHAR(16)   NOT NULL DEFAULT 'posted' CHECK (status IN ('draft', 'posted', 'reversed')),
  reversal_of_id BIGINT        REFERENCES journal_entries(id),
  created_by     BIGINT        NOT NULL REFERENCES users(id),
  created_at     TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, voucher_no),
  CHECK (status <> 'posted' OR total_debit = total_credit)
);
CREATE INDEX idx_je_date_branch ON journal_entries (tenant_id, entry_date, branch_id);
CREATE INDEX idx_je_source ON journal_entries (tenant_id, source_type, source_id);

CREATE TABLE journal_entry_lines (
  id                 BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  journal_entry_id   BIGINT        NOT NULL REFERENCES journal_entries(id) ON DELETE CASCADE,
  account_id         BIGINT        NOT NULL REFERENCES chart_of_accounts(id) ON DELETE RESTRICT,
  cost_center_id     BIGINT        REFERENCES cost_centers(id) ON DELETE RESTRICT,
  party_type         VARCHAR(24)   CHECK (party_type IN ('customer', 'supplier', 'employee')),
  party_id           TEXT,
  cash_flow_category VARCHAR(16)   CHECK (cash_flow_category IN ('operating', 'investing', 'financing')),
  debit              DECIMAL(16,2) NOT NULL DEFAULT 0.00 CHECK (debit >= 0),
  credit             DECIMAL(16,2) NOT NULL DEFAULT 0.00 CHECK (credit >= 0),
  narration          TEXT,
  CHECK ((debit > 0 AND credit = 0) OR (credit > 0 AND debit = 0))
);
CREATE INDEX idx_jel_account ON journal_entry_lines (account_id, journal_entry_id);
CREATE INDEX idx_jel_party ON journal_entry_lines (party_type, party_id);

CREATE TABLE posting_rules (
  id         BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id  BIGINT      NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  event_code VARCHAR(48) NOT NULL,
  line_role  VARCHAR(48) NOT NULL,
  side       VARCHAR(8)  NOT NULL CHECK (side IN ('debit', 'credit')),
  account_id BIGINT      NOT NULL REFERENCES chart_of_accounts(id) ON DELETE RESTRICT,
  UNIQUE (tenant_id, event_code, line_role)
);

CREATE TABLE bank_accounts (
  id             BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id      BIGINT       NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  branch_id      BIGINT       REFERENCES branches(id) ON DELETE RESTRICT,
  gl_account_id  BIGINT       NOT NULL REFERENCES chart_of_accounts(id) ON DELETE RESTRICT,
  account_kind   VARCHAR(16)  NOT NULL CHECK (account_kind IN ('bank', 'mfs')),
  bank_name      VARCHAR(120) NOT NULL,
  account_no     VARCHAR(64)  NOT NULL,
  routing_no     VARCHAR(32),
  is_active      BOOLEAN      NOT NULL DEFAULT TRUE,
  created_at     TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);

CREATE TABLE cheques (
  id               BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id        BIGINT        NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  bank_account_id  BIGINT        NOT NULL REFERENCES bank_accounts(id) ON DELETE RESTRICT,
  direction        VARCHAR(16)   NOT NULL CHECK (direction IN ('received', 'issued')),
  party_type       VARCHAR(24)   NOT NULL CHECK (party_type IN ('customer', 'supplier')),
  party_id         TEXT          NOT NULL,
  cheque_no        VARCHAR(48)   NOT NULL,
  cheque_date      DATE          NOT NULL, -- PDC maturity date
  amount           DECIMAL(14,2) NOT NULL CHECK (amount > 0),
  status           VARCHAR(16)   NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'deposited', 'cleared', 'bounced')),
  journal_entry_id BIGINT,
  created_at       TIMESTAMPTZ   NOT NULL DEFAULT NOW()
);

CREATE TABLE bank_reconciliations (
  id                BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id         BIGINT        NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  bank_account_id   BIGINT        NOT NULL REFERENCES bank_accounts(id) ON DELETE RESTRICT,
  statement_date    DATE          NOT NULL,
  statement_ref     VARCHAR(80),
  statement_amount  DECIMAL(14,2) NOT NULL,
  fee_amount        DECIMAL(14,2) NOT NULL DEFAULT 0.00,
  status            VARCHAR(24)   NOT NULL DEFAULT 'matched' CHECK (status IN ('unmatched', 'matched')),
  reconciled_by     BIGINT        REFERENCES users(id),
  created_at        TIMESTAMPTZ   NOT NULL DEFAULT NOW()
);

CREATE TABLE bank_reconciliation_lines (
  id                BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  reconciliation_id BIGINT NOT NULL REFERENCES bank_reconciliations(id) ON DELETE CASCADE,
  journal_line_id   BIGINT NOT NULL REFERENCES journal_entry_lines(id) ON DELETE RESTRICT,
  matched_amount    DECIMAL(14,2) NOT NULL
);

-- =============================================================================
-- M14: Fixed Assets (3 tables) & M15: HR/Payroll (11 tables)
-- =============================================================================
CREATE TABLE asset_categories (
  id                       BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id                BIGINT       NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  name_bn                  VARCHAR(150) NOT NULL,
  name_en                  VARCHAR(150) NOT NULL,
  depreciation_method      VARCHAR(24)  NOT NULL CHECK (depreciation_method IN ('straight_line', 'declining_balance')),
  annual_rate_percent      DECIMAL(5,2) NOT NULL,
  asset_account_id         BIGINT       NOT NULL REFERENCES chart_of_accounts(id),
  accum_depr_account_id    BIGINT       NOT NULL REFERENCES chart_of_accounts(id),
  depr_expense_account_id  BIGINT       NOT NULL REFERENCES chart_of_accounts(id)
);

CREATE TABLE fixed_assets (
  id                       BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id                BIGINT        NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  branch_id                BIGINT        NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  category_id              BIGINT        NOT NULL REFERENCES asset_categories(id) ON DELETE RESTRICT,
  asset_code               VARCHAR(40)   NOT NULL,
  name_en                  VARCHAR(180)  NOT NULL,
  purchase_date            DATE          NOT NULL,
  purchase_cost            DECIMAL(14,2) NOT NULL,
  salvage_value            DECIMAL(14,2) NOT NULL DEFAULT 0.00,
  useful_life_months       INT           NOT NULL,
  accumulated_depreciation DECIMAL(14,2) NOT NULL DEFAULT 0.00,
  book_value               DECIMAL(14,2) NOT NULL,
  UNIQUE (tenant_id, asset_code)
);

CREATE TABLE asset_depreciations (
  id               BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  fixed_asset_id   BIGINT        NOT NULL REFERENCES fixed_assets(id) ON DELETE RESTRICT,
  period_date      DATE          NOT NULL,
  amount           DECIMAL(14,2) NOT NULL,
  journal_entry_id BIGINT,
  UNIQUE (fixed_asset_id, period_date)
);

CREATE TABLE departments (
  id        BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id BIGINT       NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  name_bn   VARCHAR(120) NOT NULL,
  name_en   VARCHAR(120) NOT NULL
);

CREATE TABLE designations (
  id        BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id BIGINT       NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  name_bn   VARCHAR(120) NOT NULL,
  name_en   VARCHAR(120) NOT NULL
);

CREATE TABLE employees (
  id                      BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id               BIGINT       NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  branch_id               BIGINT       NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  department_id           BIGINT       REFERENCES departments(id),
  designation_id          BIGINT       REFERENCES designations(id),
  emp_code                VARCHAR(32)  NOT NULL,
  full_name_bn            VARCHAR(180) NOT NULL,
  full_name_en            VARCHAR(180) NOT NULL,
  mobile                  VARCHAR(20)  NOT NULL,
  nid_encrypted           BYTEA,       -- Field-level encrypted PII
  bank_account_encrypted  BYTEA,       -- Field-level encrypted PII
  join_date               DATE         NOT NULL,
  is_active               BOOLEAN      NOT NULL DEFAULT TRUE,
  deleted_at              TIMESTAMPTZ,
  UNIQUE (tenant_id, emp_code)
);
ALTER TABLE users ADD CONSTRAINT fk_users_employee FOREIGN KEY (employee_id) REFERENCES employees(id) ON DELETE SET NULL;

CREATE TABLE attendances (
  id          BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id   BIGINT      NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  employee_id BIGINT      NOT NULL REFERENCES employees(id) ON DELETE RESTRICT,
  work_date   DATE        NOT NULL,
  check_in    TIMESTAMPTZ,
  check_out   TIMESTAMPTZ,
  status      VARCHAR(16) NOT NULL CHECK (status IN ('present', 'absent', 'late', 'leave', 'holiday')),
  UNIQUE (employee_id, work_date)
);

CREATE TABLE leave_types (
  id           BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id    BIGINT      NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  name_en      VARCHAR(80) NOT NULL,
  annual_quota INT         NOT NULL
);

CREATE TABLE leave_requests (
  id            BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  employee_id   BIGINT      NOT NULL REFERENCES employees(id) ON DELETE RESTRICT,
  leave_type_id BIGINT      NOT NULL REFERENCES leave_types(id) ON DELETE RESTRICT,
  from_date     DATE        NOT NULL,
  to_date       DATE        NOT NULL,
  status        VARCHAR(16) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
  approved_by   BIGINT      REFERENCES users(id)
);

CREATE TABLE salary_components (
  id             BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id      BIGINT      NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  code           VARCHAR(32) NOT NULL,
  name_en        VARCHAR(120) NOT NULL,
  component_type VARCHAR(16) NOT NULL CHECK (component_type IN ('earning', 'deduction')),
  gl_account_id  BIGINT      REFERENCES chart_of_accounts(id)
);

CREATE TABLE employee_salary_structures (
  id             BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  employee_id    BIGINT        NOT NULL REFERENCES employees(id) ON DELETE RESTRICT,
  component_id   BIGINT        NOT NULL REFERENCES salary_components(id) ON DELETE RESTRICT,
  amount         DECIMAL(14,2) NOT NULL,
  effective_from DATE          NOT NULL,
  UNIQUE (employee_id, component_id, effective_from)
);

CREATE TABLE payroll_runs (
  id               BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id        BIGINT        NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  branch_id        BIGINT        REFERENCES branches(id),
  period_month     DATE          NOT NULL,
  total_gross      DECIMAL(14,2) NOT NULL DEFAULT 0.00,
  total_net        DECIMAL(14,2) NOT NULL DEFAULT 0.00,
  status           VARCHAR(16)   NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'approved', 'paid')),
  journal_entry_id BIGINT,
  created_at       TIMESTAMPTZ   NOT NULL DEFAULT NOW()
);

CREATE TABLE payslips (
  id             BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  payroll_run_id BIGINT        NOT NULL REFERENCES payroll_runs(id) ON DELETE CASCADE,
  employee_id    BIGINT        NOT NULL REFERENCES employees(id) ON DELETE RESTRICT,
  gross_pay      DECIMAL(14,2) NOT NULL,
  total_deduct   DECIMAL(14,2) NOT NULL,
  net_pay        DECIMAL(14,2) NOT NULL,
  UNIQUE (payroll_run_id, employee_id)
);

CREATE TABLE payslip_items (
  id           BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  payslip_id   BIGINT        NOT NULL REFERENCES payslips(id) ON DELETE CASCADE,
  component_id BIGINT        NOT NULL REFERENCES salary_components(id) ON DELETE RESTRICT,
  amount       DECIMAL(14,2) NOT NULL
);

-- =============================================================================
-- M16: Notifications & Queued SMS (2 + 1 prod tables) & M17 Materialized Summary
-- =============================================================================
CREATE TABLE sms_logs (
  id            BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id     BIGINT      NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  customer_id   UUID        REFERENCES customers(id) ON DELETE SET NULL,
  sale_id       UUID        REFERENCES sales(id) ON DELETE SET NULL, -- Recovered POS field
  sms_type      VARCHAR(24) NOT NULL CHECK (sms_type IN ('receipt', 'due_reminder', 'promo', 'otp')),
  mobile        VARCHAR(20) NOT NULL,
  message_text  TEXT        NOT NULL,
  status        VARCHAR(16) NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'sent', 'failed')),
  provider_ref  VARCHAR(80),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  sent_at       TIMESTAMPTZ
);

CREATE TABLE notifications (
  id           BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id    BIGINT       NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  branch_id    BIGINT       REFERENCES branches(id) ON DELETE CASCADE,
  user_id      BIGINT       REFERENCES users(id) ON DELETE CASCADE,
  severity     VARCHAR(16)  NOT NULL DEFAULT 'info' CHECK (severity IN ('info', 'warning', 'critical')),
  alert_type   VARCHAR(48)  NOT NULL,
  title_bn     VARCHAR(200) NOT NULL,
  title_en     VARCHAR(200) NOT NULL,
  payload      JSONB,
  created_at   TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);

-- Per-user read receipt so branch-wide alerts stay unread for other staff
CREATE TABLE notification_reads (
  notification_id BIGINT      NOT NULL REFERENCES notifications(id) ON DELETE CASCADE,
  user_id         BIGINT      NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  read_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (notification_id, user_id)
);

-- M17 Nightly/Incremental Recalculable Summary Table
CREATE TABLE daily_sales_summary (
  id            BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id     BIGINT        NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  branch_id     BIGINT        NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  business_date DATE          NOT NULL,
  bill_count    INT           NOT NULL DEFAULT 0,
  gross_sales   DECIMAL(14,2) NOT NULL DEFAULT 0.00,
  discount_total DECIMAL(14,2) NOT NULL DEFAULT 0.00,
  vat_total     DECIMAL(14,2) NOT NULL DEFAULT 0.00,
  net_sales     DECIMAL(14,2) NOT NULL DEFAULT 0.00,
  cogs_total    DECIMAL(14,2) NOT NULL DEFAULT 0.00,
  cash_sales    DECIMAL(14,2) NOT NULL DEFAULT 0.00,
  mfs_card_sales DECIMAL(14,2) NOT NULL DEFAULT 0.00,
  due_sales     DECIMAL(14,2) NOT NULL DEFAULT 0.00,
  rebuilt_at    TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, branch_id, business_date)
);
