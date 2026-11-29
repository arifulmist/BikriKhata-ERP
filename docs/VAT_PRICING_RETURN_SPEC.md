# VAT, SD, Pricing & Return Calculation Specification (Phase 0 Lock)

All monetary math uses `Decimal.js` (`ROUND_HALF_UP`, 2 decimal places for BDT amounts, 4 decimal places for WAC unit costs, 3 decimal places for quantities). Never use IEEE-754 floating-point arithmetic.

## 1. Discount Priority & Proportional Bill Discount Allocation
1. **Customer Group / Promotion / Line Manual Discount** reduces the line gross amount first (`item_discount`).
2. **Bill-Level Discount** (`bill_discount`) is distributed **proportionally** across all lines by their post-line-discount net weight:
   - `line_bill_discount_i = round2(bill_discount * (line_after_item_disc_i / sum_after_item_disc))`
   - Rounding penny remainder (`bill_discount - sum(line_bill_discount_i)`) is absorbed into the **largest-value line** so `SUM(line.discount_amount) === item_discount_total + bill_discount`.
3. Why proportional allocation is mandatory: Partial returns (`sales_return_items`) must refund the exact net amount paid after bill discount and VAT, preventing shop loss on partial returns.

## 2. Tax Stacking Order (Bangladesh VAT & Supplementary Duty Act 2012)
For a line with post-discount amount `L`:

### Mode A: `exclusive` (Price Excludes Tax)
1. `sd_amount = round2(L * sd_rate / 100)`
2. `vat_base = L + sd_amount`
3. `vat_amount = round2(vat_base * vat_rate / 100)`
4. `line_total = L + sd_amount + vat_amount`

### Mode B: `inclusive_mrp` (Default Retail MRP Includes SD & VAT)
Working backward from MRP gross `L`:
1. Combined multiplier: `M = (1 + sd_rate/100) * (1 + vat_rate/100)`
2. Taxable Base: `base = L / M`
3. `vat_amount = round2(L - (L / (1 + vat_rate/100)))`
4. `sd_amount = round2((L / (1 + vat_rate/100)) - base)`
5. `line_total = L` (customer pays exact MRP).

## 3. Bill Totals & Rounding Invariant
- `subtotal = SUM(qty * unit_price)` (pre-discount display sum)
- `grand_total_raw = SUM(line_total) + service_charge`
- `rounding = roundToNearestBDT(grand_total_raw) - grand_total_raw` (configurable: `none`, `nearest_1`, `nearest_5`)
- `grand_total = grand_total_raw + rounding`
- **SQL Invariant:** `grand_total === paid_amount + due_amount`

## 4. Partial & Full Sales Return Rules
- Every return line references `sales_return_items.sale_item_id`.
- `return_qty` must satisfy `returned_qty + return_qty <= sale_item.quantity` inside a DB transaction.
- `refund_amount = round2((sale_item.line_total / sale_item.quantity) * return_qty)` (exact proportional net + VAT).
- `condition = 'good'` restores stock to sellable `sales_floor` warehouse and appends `sale_return` to `item_ledger_entries`.
- `condition = 'damaged'` moves stock to `damaged` warehouse / write-off without polluting sellable count.
- **Loyalty & BOGO Policy:** Points earned on returned proportion are reversed (`loyalty_transactions.txn_type = 'reverse'`); BOGO/threshold returns recompute bundle eligibility against remaining bill total.

## 5. Weighted Average Cost (WAC) Engine
- On inward stock (`opening`, `purchase` GRN with `landed_cost_allocated`):
  - `in_value = accepted_base_qty * unit_cost + landed_cost_allocated`
  - If `old_qty <= 0`: `new_avg_cost = in_value / accepted_base_qty` (resets negative-stock cost anomaly).
  - Else: `new_avg_cost = round4((old_value + in_value) / (old_qty + accepted_base_qty))`
- On outward stock (`sale`):
  - `cogs_unit_cost = current_avg_cost` (or `products.standard_cost` if never received).
  - `value_out = round2(base_qty * cogs_unit_cost)`.
