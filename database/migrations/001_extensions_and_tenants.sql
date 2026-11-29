-- =============================================================================
-- Migration 001: PostgreSQL 15+ Extensions, Multi-Tenant SaaS Root & Sync Core
-- Target Engine: PostgreSQL 15+ (NULLS NOT DISTINCT, RLS, pg_trgm, pgcrypto)
-- =============================================================================

CREATE EXTENSION IF NOT EXISTS pg_trgm;
CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- -----------------------------------------------------------------------------
-- Tenants (SaaS Multi-Tenancy Root)
-- -----------------------------------------------------------------------------
CREATE TABLE tenants (
  id              BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  code            VARCHAR(32)  NOT NULL UNIQUE,
  name_bn         VARCHAR(200) NOT NULL,
  name_en         VARCHAR(200) NOT NULL,
  vertical        VARCHAR(32)  NOT NULL DEFAULT 'retail_supershop'
                  CHECK (vertical IN ('retail_supershop', 'pharmacy', 'restaurant', 'wholesale', 'manufacturing')),
  default_vat_mode VARCHAR(24) NOT NULL DEFAULT 'inclusive_mrp'
                  CHECK (default_vat_mode IN ('inclusive_mrp', 'exclusive')),
  valuation_method VARCHAR(24) NOT NULL DEFAULT 'weighted_avg'
                  CHECK (valuation_method IN ('weighted_avg')),
  timezone        VARCHAR(64)  NOT NULL DEFAULT 'Asia/Dhaka',
  currency_code   CHAR(3)      NOT NULL DEFAULT 'BDT',
  is_active       BOOLEAN      NOT NULL DEFAULT TRUE,
  created_at      TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at      TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  deleted_at      TIMESTAMPTZ
);

-- Monotonic global sync sequence for server -> device pull cursors
CREATE SEQUENCE global_sync_seq START 1;

-- -----------------------------------------------------------------------------
-- M02 Core Organization & Settings (Needed Early for FKs)
-- -----------------------------------------------------------------------------
CREATE TABLE branches (
  id              BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id       BIGINT       NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  code            VARCHAR(32)  NOT NULL,
  name_bn         VARCHAR(200) NOT NULL,
  name_en         VARCHAR(200) NOT NULL,
  address_bn      TEXT,
  address_en      TEXT,
  phone           VARCHAR(20),
  bin_number      VARCHAR(32),
  is_head_office  BOOLEAN      NOT NULL DEFAULT FALSE,
  cost_center_id  BIGINT,      -- FK attached after M12 cost_centers
  is_active       BOOLEAN      NOT NULL DEFAULT TRUE,
  created_by      BIGINT,
  created_at      TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at      TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  deleted_at      TIMESTAMPTZ
);
CREATE UNIQUE INDEX uq_branch_code ON branches (tenant_id, code) WHERE deleted_at IS NULL;

CREATE TABLE warehouses (
  id              BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id       BIGINT       NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  branch_id       BIGINT       NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  code            VARCHAR(32)  NOT NULL,
  name_bn         VARCHAR(150) NOT NULL,
  name_en         VARCHAR(150) NOT NULL,
  warehouse_type  VARCHAR(32)  NOT NULL DEFAULT 'sales_floor'
                  CHECK (warehouse_type IN ('sales_floor', 'store', 'raw_material', 'finished_goods', 'damaged', 'in_transit')),
  is_default      BOOLEAN      NOT NULL DEFAULT FALSE,
  is_active       BOOLEAN      NOT NULL DEFAULT TRUE,
  created_at      TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at      TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  deleted_at      TIMESTAMPTZ
);
-- Enforce exactly one hidden default warehouse per branch
CREATE UNIQUE INDEX uq_default_wh ON warehouses (tenant_id, branch_id) WHERE is_default = TRUE AND deleted_at IS NULL;
CREATE UNIQUE INDEX uq_warehouse_code ON warehouses (tenant_id, branch_id, code) WHERE deleted_at IS NULL;

CREATE TABLE settings (
  id              BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id       BIGINT       NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  branch_id       BIGINT       REFERENCES branches(id) ON DELETE CASCADE,
  setting_key     VARCHAR(100) NOT NULL,
  setting_value   TEXT         NOT NULL,
  value_type      VARCHAR(24)  NOT NULL DEFAULT 'string'
                  CHECK (value_type IN ('string', 'number', 'boolean', 'json')),
  updated_by      BIGINT,
  created_at      TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at      TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_setting UNIQUE NULLS NOT DISTINCT (tenant_id, branch_id, setting_key)
);

CREATE TABLE devices (
  id              BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id       BIGINT       NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  branch_id       BIGINT       NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  warehouse_id    BIGINT       NOT NULL REFERENCES warehouses(id) ON DELETE RESTRICT,
  device_code     VARCHAR(32)  NOT NULL,
  device_name     VARCHAR(120) NOT NULL,
  device_token_hash VARCHAR(128) NOT NULL,
  invoice_prefix  VARCHAR(32)  NOT NULL,
  last_invoice_seq BIGINT      NOT NULL DEFAULT 0,
  last_synced_at  TIMESTAMPTZ,
  offline_lease_hours INT      NOT NULL DEFAULT 72,
  is_active       BOOLEAN      NOT NULL DEFAULT TRUE,
  revoked_at      TIMESTAMPTZ,
  created_at      TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at      TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  deleted_at      TIMESTAMPTZ
);
CREATE UNIQUE INDEX uq_device_code ON devices (tenant_id, branch_id, device_code) WHERE deleted_at IS NULL;
CREATE UNIQUE INDEX uq_device_prefix ON devices (tenant_id, invoice_prefix) WHERE deleted_at IS NULL;

-- -----------------------------------------------------------------------------
-- Production Tables: Sync State & Gapless Document Number Sequences
-- -----------------------------------------------------------------------------
CREATE TABLE sync_state (
  id              BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id       BIGINT       NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  device_id       BIGINT       NOT NULL UNIQUE REFERENCES devices(id) ON DELETE CASCADE,
  last_pull_seq   BIGINT       NOT NULL DEFAULT 0,
  last_push_at    TIMESTAMPTZ,
  last_pull_at    TIMESTAMPTZ,
  app_version     VARCHAR(32),
  revoked_at      TIMESTAMPTZ,
  created_at      TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at      TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);

CREATE TABLE number_sequences (
  id              BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id       BIGINT       NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  doc_type        VARCHAR(40)  NOT NULL,
  branch_id       BIGINT       REFERENCES branches(id) ON DELETE RESTRICT,
  fiscal_year_id  BIGINT,
  prefix          VARCHAR(24)  NOT NULL,
  next_no         BIGINT       NOT NULL DEFAULT 1,
  updated_at      TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_number_seq UNIQUE NULLS NOT DISTINCT (tenant_id, doc_type, branch_id, fiscal_year_id)
);
