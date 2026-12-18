const DEFAULT_CLICK_TTL_MS = 15 * 60 * 1_000; // 15 minutes
const MAX_TRACKED_KEYS = 2_000;

export type InvoiceActionAcquireResult =
  | { readonly ok: true; readonly release: () => void }
  | { readonly ok: false; readonly reason: 'IN_FLIGHT' | 'ALREADY_PROCESSED' };

export interface InvoiceCreationGuard {
  tryAcquire(userId: string, buttonFingerprint?: string | null): InvoiceActionAcquireResult;
  markButtonProcessed(userId: string, buttonFingerprint: string): void;
  isFlowConsumed(userId: string, flowId: string): boolean;
  markFlowConsumed(userId: string, flowId: string): void;
}

/**
 * Prevents repeated inline button clicks (both concurrent double-taps during Heleket API calls
 * and repeated taps on already-used purchase/confirmation buttons) from creating duplicate invoices.
 */
export function createInvoiceCreationGuard(options?: {
  readonly ttlMs?: number;
  readonly now?: () => number;
}): InvoiceCreationGuard {
  const ttlMs = options?.ttlMs ?? DEFAULT_CLICK_TTL_MS;
  const now = options?.now ?? (() => Date.now());

  const inFlightUsers = new Set<string>();
  const processedButtons = new Map<string, number>();
  const consumedFlows = new Map<string, number>();

  const pruneMap = (map: Map<string, number>, currentTime: number): void => {
    for (const [key, expiresAt] of map) {
      if (expiresAt <= currentTime) {
        map.delete(key);
      }
    }
    while (map.size > MAX_TRACKED_KEYS) {
      const oldestKey = map.keys().next().value;
      if (oldestKey === undefined) break;
      map.delete(oldestKey);
    }
  };

  return {
    tryAcquire(userId: string, buttonFingerprint?: string | null): InvoiceActionAcquireResult {
      const currentTime = now();
      if (buttonFingerprint) {
        const key = `${userId}:${buttonFingerprint}`;
        const expiresAt = processedButtons.get(key);
        if (expiresAt !== undefined) {
          if (expiresAt > currentTime) {
            return { ok: false, reason: 'ALREADY_PROCESSED' };
          }
          processedButtons.delete(key);
        }
      }

      if (inFlightUsers.has(userId)) {
        return { ok: false, reason: 'IN_FLIGHT' };
      }

      inFlightUsers.add(userId);
      let released = false;
      return {
        ok: true,
        release(): void {
          if (!released) {
            released = true;
            inFlightUsers.delete(userId);
          }
        },
      };
    },

    markButtonProcessed(userId: string, buttonFingerprint: string): void {
      const currentTime = now();
      pruneMap(processedButtons, currentTime);
      processedButtons.set(`${userId}:${buttonFingerprint}`, currentTime + ttlMs);
    },

    isFlowConsumed(userId: string, flowId: string): boolean {
      const key = `${userId}:${flowId}`;
      const expiresAt = consumedFlows.get(key);
      if (expiresAt === undefined) {
        return false;
      }
      if (expiresAt <= now()) {
        consumedFlows.delete(key);
        return false;
      }
      return true;
    },

    markFlowConsumed(userId: string, flowId: string): void {
      const currentTime = now();
      pruneMap(consumedFlows, currentTime);
      consumedFlows.set(`${userId}:${flowId}`, currentTime + ttlMs);
    },
  };
}
