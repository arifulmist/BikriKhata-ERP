/**
 * Offline Outbox Sync Packet Types & 72-Hour Lease Guard
 */

export type OutboxStatus = 'LOCAL_QUEUED' | 'IN_FLIGHT' | 'SYNCED' | 'FLAGGED_MGR' | 'RETRY_BACKOFF' | 'DEAD_LETTER';

export interface OutboxSalePacket {
  packetId: string;
  deviceId: number;
  deviceCode: string;
  branchId: number;
  warehouseId: number;
  createdAt: string;
  retryCount: number;
  status: OutboxStatus;
  lastError?: string;
  payload: {
    saleId: string;
    invoiceNo: string;
    shiftId: string;
    customerId: string | null;
    cashierId: number;
    businessDate: string;
    soldAt: string;
    billDiscount: string;
    serviceCharge: string;
    note?: string;
    items: Array<{
      id: string;
      variantId: number;
      productNameSnapshot: string;
      unitId: number;
      quantity: string;
      unitPrice: string;
      itemDiscount: string;
      vatRate: string;
      sdRate: string;
    }>;
    payments: Array<{
      id: string;
      paymentMethodId: number;
      methodType: string;
      amount: string;
      tenderedAmount: string;
      changeAmount: string;
      referenceNo?: string;
    }>;
  };
}

export const OFFLINE_LEASE_MAX_HOURS = 72;

export function isOfflineLeaseExpired(lastSyncedAtIso: string | null, nowMs = Date.now()): {
  expired: boolean;
  hoursElapsed: number;
} {
  if (!lastSyncedAtIso) return { expired: false, hoursElapsed: 0 };
  const elapsedMs = Math.max(0, nowMs - new Date(lastSyncedAtIso).getTime());
  const hoursElapsed = Number((elapsedMs / (1000 * 60 * 60)).toFixed(1));
  return {
    expired: hoursElapsed > OFFLINE_LEASE_MAX_HOURS,
    hoursElapsed,
  };
}
