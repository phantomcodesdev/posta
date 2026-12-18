import { DeliveryStatus } from '../generated/prisma/client.js';
import { AppError } from '../utils/errors.js';

export type CanonicalDeliveryState =
  | 'pending'
  | 'queued'
  | 'processing'
  | 'sent'
  | 'retrying'
  | 'failed'
  | 'cancelled'
  | 'skipped'
  | 'uncertain';

/**
 * Valid delivery state machine transitions.
 * Terminal states (DELIVERED, FAILED, SKIPPED, CANCELLED) cannot transition further,
 * preventing accidental re-delivery or state corruption after finalization.
 */
const ALLOWED_TRANSITIONS: Readonly<Record<DeliveryStatus, ReadonlySet<DeliveryStatus>>> = {
  [DeliveryStatus.PENDING]: new Set<DeliveryStatus>([
    DeliveryStatus.QUEUED,
    DeliveryStatus.DELIVERING,
    DeliveryStatus.RETRYING,
    DeliveryStatus.SKIPPED,
    DeliveryStatus.CANCELLED,
    DeliveryStatus.FAILED,
  ]),
  [DeliveryStatus.QUEUED]: new Set<DeliveryStatus>([
    DeliveryStatus.DELIVERING,
    DeliveryStatus.RETRYING,
    DeliveryStatus.SKIPPED,
    DeliveryStatus.CANCELLED,
    DeliveryStatus.FAILED,
  ]),
  [DeliveryStatus.DELIVERING]: new Set<DeliveryStatus>([
    DeliveryStatus.DELIVERED,
    DeliveryStatus.RETRYING,
    DeliveryStatus.FAILED,
    DeliveryStatus.SKIPPED,
    DeliveryStatus.CANCELLED,
    DeliveryStatus.UNCERTAIN,
  ]),
  [DeliveryStatus.RETRYING]: new Set<DeliveryStatus>([
    DeliveryStatus.QUEUED,
    DeliveryStatus.DELIVERING,
    DeliveryStatus.FAILED,
    DeliveryStatus.SKIPPED,
    DeliveryStatus.CANCELLED,
  ]),
  [DeliveryStatus.UNCERTAIN]: new Set<DeliveryStatus>([
    DeliveryStatus.DELIVERED,
    DeliveryStatus.FAILED,
    DeliveryStatus.CANCELLED,
  ]),
  [DeliveryStatus.DELIVERED]: new Set<DeliveryStatus>(),
  [DeliveryStatus.FAILED]: new Set<DeliveryStatus>(),
  [DeliveryStatus.SKIPPED]: new Set<DeliveryStatus>(),
  [DeliveryStatus.CANCELLED]: new Set<DeliveryStatus>(),
};

const TERMINAL_STATES: ReadonlySet<DeliveryStatus> = new Set<DeliveryStatus>([
  DeliveryStatus.DELIVERED,
  DeliveryStatus.FAILED,
  DeliveryStatus.SKIPPED,
  DeliveryStatus.CANCELLED,
]);

const CANONICAL_LABELS: Readonly<Record<DeliveryStatus, CanonicalDeliveryState>> = {
  [DeliveryStatus.PENDING]: 'pending',
  [DeliveryStatus.QUEUED]: 'queued',
  [DeliveryStatus.DELIVERING]: 'processing',
  [DeliveryStatus.DELIVERED]: 'sent',
  [DeliveryStatus.RETRYING]: 'retrying',
  [DeliveryStatus.FAILED]: 'failed',
  [DeliveryStatus.SKIPPED]: 'skipped',
  [DeliveryStatus.CANCELLED]: 'cancelled',
  [DeliveryStatus.UNCERTAIN]: 'uncertain',
};

export class InvalidDeliveryStateTransitionError extends AppError {
  public readonly from: DeliveryStatus;
  public readonly to: DeliveryStatus;

  public constructor(from: DeliveryStatus, to: DeliveryStatus) {
    super(
      `Invalid delivery state transition from ${from} (${CANONICAL_LABELS[from]}) to ${to} (${CANONICAL_LABELS[to]})`,
      'INVALID_DELIVERY_STATE_TRANSITION',
    );
    this.from = from;
    this.to = to;
  }
}

export function isValidDeliveryTransition(from: DeliveryStatus, to: DeliveryStatus): boolean {
  return ALLOWED_TRANSITIONS[from].has(to);
}

export function assertValidDeliveryTransition(from: DeliveryStatus, to: DeliveryStatus): void {
  if (!isValidDeliveryTransition(from, to)) {
    throw new InvalidDeliveryStateTransitionError(from, to);
  }
}

export function isTerminalDeliveryStatus(status: DeliveryStatus): boolean {
  return TERMINAL_STATES.has(status);
}

export function toCanonicalDeliveryState(status: DeliveryStatus): CanonicalDeliveryState {
  return CANONICAL_LABELS[status];
}
