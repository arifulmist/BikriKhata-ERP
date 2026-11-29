# Offline Sync Protocol Specification (Phase 0 Lock)

## 1. Local-First Guarantees
- **Primary Keys:** All offline-creatable entities (`shifts`, `cash_movements`, `customers`, `sales`, `sale_items`, `payments`, `sales_returns`, `sales_return_items`, `customer_payments`, `audit_logs`) use client-generated **UUIDv7** (RFC 9562 time-ordered UUID).
- **Zero Server ID Mapping:** Child rows (`sale_items.sale_id`, `payments.sale_id`) bind to parent UUIDv7 offline without waiting for server `BIGINT` IDs.
- **Local Storage:** Encrypted SQLite (`SQLCipher`) + FTS5 Unicode index on desktop/mobile; IndexedDB outbox + cached catalog on browser fallback.
- **72-Hour Offline Cap:** Devices receive a signed offline lease (`last_synced_at + 72 hours`). Once expired, new sales are paused until sync restores revoked-user/PIN and price consistency.

## 2. Outbox Packet Structure (`POST /api/v1/sync/push`)
Every local transaction writes both domain rows and an `outbox_packets` row atomically:
```json
{
  "packet_id": "01932a10-...",
  "device_id": 2,
  "branch_id": 1,
  "warehouse_id": 1,
  "packet_type": "sale_bundle",
  "client_created_at": "2026-11-13T10:14:22.104Z",
  "payload": {
    "shift": { "id": "...", "opening_cash": "5000.00" },
    "customer": null,
    "sale": { "id": "...", "invoice_no": "DHK01-C2-000154", "sold_at": "...", "business_date": "2026-11-13" },
    "items": [ ... ],
    "payments": [ ... ]
  }
}
```

## 3. Server Processing & Conflict Rules
1. **Idempotency:** `INSERT ... ON CONFLICT (id) DO NOTHING`. Duplicate retries return `200 OK { status: "already_synced" }`.
2. **Lock Ordering:** Multi-item stock updates sort `variant_id ASC` before acquiring `SELECT ... FOR UPDATE` to prevent deadlocks.
3. **Negative Stock Policy:** Offline sales are **never rejected** for zero stock (cash & goods already left). Server decrements `stock_batches.quantity`, flags `sales.negative_stock_flag = TRUE`, and creates a `notifications` alert.
4. **WAC & Late Arrivals:** `item_ledger_entries` records post in **server `posting_date` sequence** using current WAC (or last known `unit_cost` if `balance_qty <= 0`). `sold_at` remains preserved for operations/Z-Reports.
5. **Client Total Verification:** Server recomputes subtotal, proportional discount, SD, VAT, rounding, and `grand_total`. On mismatch, bill is accepted (`sync_discrepancy_flag = TRUE`) and logged in `audit_logs`.
6. **Customer Mobile Merge:** E.164 normalization (`+8801XXXXXXXXX`) detects duplicate offline registrations, merges into earliest UUIDv7 customer, and repoints child FKs.
7. **Online-Only Operations:** Single-use / limited coupons (`WHERE used_count < max_uses`) and master price updates execute online-only.
8. **Pull Stream (`GET /api/v1/sync/pull?cursor=<sync_seq>`):** Returns master mutations, PIN hash updates, and soft-delete tombstones (`deleted_at IS NOT NULL`) ordered by `sync_seq ASC`.
