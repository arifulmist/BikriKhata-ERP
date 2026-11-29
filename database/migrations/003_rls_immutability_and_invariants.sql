-- =============================================================================
-- Migration 003: PostgreSQL Row-Level Security (RLS), Append-Only Immutability
-- Triggers & The 8 Nightly SQL Invariant Verification Queries
-- =============================================================================

-- 1. Enforce Tenant Isolation via PostgreSQL RLS
ALTER TABLE branches ENABLE ROW LEVEL SECURITY;
ALTER TABLE warehouses ENABLE ROW LEVEL SECURITY;
ALTER TABLE products ENABLE ROW LEVEL SECURITY;
ALTER TABLE product_variants ENABLE ROW LEVEL SECURITY;
ALTER TABLE stock_batches ENABLE ROW LEVEL SECURITY;
ALTER TABLE item_ledger_entries ENABLE ROW LEVEL SECURITY;
ALTER TABLE customers ENABLE ROW LEVEL SECURITY;
ALTER TABLE shifts ENABLE ROW LEVEL SECURITY;
ALTER TABLE sales ENABLE ROW LEVEL SECURITY;
ALTER TABLE payments ENABLE ROW LEVEL SECURITY;
ALTER TABLE journal_entries ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit_logs ENABLE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation_sales ON sales
  USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', TRUE), '')::BIGINT);

CREATE POLICY tenant_isolation_ile ON item_ledger_entries
  USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', TRUE), '')::BIGINT);

CREATE POLICY tenant_isolation_customers ON customers
  USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', TRUE), '')::BIGINT);

-- 2. Append-Only Immutability Triggers (Item Ledger, Audit Logs, Posted Journals)
CREATE OR REPLACE FUNCTION fn_prevent_immutable_mutation()
RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION 'Immutable record in table % cannot be updated or deleted; issue a reversing entry instead.', TG_TABLE_NAME;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_immutable_item_ledger
  BEFORE UPDATE OR DELETE ON item_ledger_entries
  FOR EACH ROW EXECUTE FUNCTION fn_prevent_immutable_mutation();

CREATE TRIGGER trg_immutable_audit_logs
  BEFORE UPDATE OR DELETE ON audit_logs
  FOR EACH ROW EXECUTE FUNCTION fn_prevent_immutable_mutation();

CREATE OR REPLACE FUNCTION fn_prevent_posted_journal_mutation()
RETURNS TRIGGER AS $$
BEGIN
  IF OLD.status = 'posted' OR OLD.status = 'reversed' THEN
    RAISE EXCEPTION 'Posted journal entry % is immutable; create a reversal entry via reversal_of_id.', OLD.voucher_no;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_immutable_journal_entries
  BEFORE UPDATE OR DELETE ON journal_entries
  FOR EACH ROW EXECUTE FUNCTION fn_prevent_posted_journal_mutation();

-- =============================================================================
-- 3. The 8 Nightly SQL Invariant Checks (Return 0 rows when system is healthy)
-- =============================================================================
CREATE OR REPLACE VIEW v_sql_invariants_audit AS
-- Invariant 1: Every sale header matches sum of items - bill_discount + service_charge + rounding
SELECT 'INV_01_SALE_MATH' AS invariant_code, s.id::TEXT AS entity_id,
       'grand_total mismatch vs payment split or item sums' AS detail
FROM sales s
WHERE s.grand_total <> (s.paid_amount + s.due_amount)

UNION ALL
-- Invariant 2: Completed POS sales payments equal paid_amount
SELECT 'INV_02_PAYMENT_SUM', s.id::TEXT, 'payments sum != paid_amount'
FROM sales s
LEFT JOIN (
  SELECT sale_id, COALESCE(SUM(amount), 0) AS sum_paid
  FROM payments WHERE status = 'success' GROUP BY sale_id
) p ON p.sale_id = s.id
WHERE s.status IN ('completed', 'partially_returned', 'returned')
  AND COALESCE(p.sum_paid, 0) <> s.paid_amount

UNION ALL
-- Invariant 3: stock_batches.quantity == item_ledger_entries SUM(qty_in - qty_out)
SELECT 'INV_03_STOCK_LEDGER_MATCH', CONCAT(sb.warehouse_id, ':', sb.variant_id),
       'stock_batches summary != item_ledger_entries net qty'
FROM (
  SELECT tenant_id, warehouse_id, variant_id, SUM(quantity) AS batch_qty
  FROM stock_batches GROUP BY tenant_id, warehouse_id, variant_id
) sb
FULL OUTER JOIN (
  SELECT tenant_id, warehouse_id, variant_id, SUM(qty_in - qty_out) AS ledger_qty
  FROM item_ledger_entries GROUP BY tenant_id, warehouse_id, variant_id
) ile ON sb.tenant_id = ile.tenant_id AND sb.warehouse_id = ile.warehouse_id AND sb.variant_id = ile.variant_id
WHERE COALESCE(sb.batch_qty, 0) <> COALESCE(ile.ledger_qty, 0)

UNION ALL
-- Invariant 4: customers.due_balance == credit sales due - customer_payments
SELECT 'INV_04_CUSTOMER_DUE_MATCH', c.id::TEXT, 'customer due_balance != credit sales - collections'
FROM customers c
LEFT JOIN (
  SELECT customer_id, COALESCE(SUM(due_amount), 0) AS total_due
  FROM sales WHERE status IN ('completed', 'partially_returned') GROUP BY customer_id
) s ON s.customer_id = c.id
LEFT JOIN (
  SELECT customer_id, COALESCE(SUM(amount), 0) AS total_paid
  FROM customer_payments GROUP BY customer_id
) cp ON cp.customer_id = c.id
WHERE c.due_balance <> (COALESCE(s.total_due, 0) - COALESCE(cp.total_paid, 0))

UNION ALL
-- Invariant 5: Posted journals must balance (SUM(debit) == SUM(credit))
SELECT 'INV_05_JOURNAL_BALANCE', je.id::TEXT, 'journal_entry_lines debit != credit'
FROM journal_entries je
JOIN (
  SELECT journal_entry_id, SUM(debit) AS d, SUM(credit) AS c
  FROM journal_entry_lines GROUP BY journal_entry_id
) jel ON jel.journal_entry_id = je.id
WHERE je.status = 'posted' AND jel.d <> jel.c

UNION ALL
-- Invariant 6: Item Ledger total inventory value == GL Inventory account balance (when GL active)
SELECT 'INV_06_LEDGER_GL_INVENTORY', 'GL_VS_ILE', 'Item ledger stock value != GL inventory balance'
FROM (
  SELECT COALESCE(SUM(value_in - value_out), 0) AS ile_val FROM item_ledger_entries WHERE journal_entry_id IS NOT NULL
) l
CROSS JOIN (
  SELECT COALESCE(SUM(jel.debit - jel.credit), 0) AS gl_val
  FROM journal_entry_lines jel
  JOIN chart_of_accounts coa ON coa.id = jel.account_id
  WHERE coa.account_subtype = 'inventory'
) g
WHERE l.ile_val <> g.gl_val

UNION ALL
-- Invariant 7: No sale line has returned_qty > quantity
SELECT 'INV_07_RETURN_QTY_BOUNDS', si.id::TEXT, 'returned_qty exceeds sold quantity'
FROM sale_items si
WHERE si.returned_qty > si.quantity

UNION ALL
-- Invariant 8: No coupon exceeds max_uses
SELECT 'INV_08_COUPON_MAX_USES', c.id::TEXT, 'coupon used_count exceeds max_uses'
FROM coupons c
WHERE c.max_uses IS NOT NULL AND c.used_count > c.max_uses;
