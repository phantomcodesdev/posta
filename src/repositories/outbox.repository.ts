import { isPrismaUniqueConstraintError } from '../database/prisma.js';
import {
  OutboxStatus,
  type OutboxEvent,
  type OutboxQueue,
  type Prisma,
  type PrismaClient,
} from '../generated/prisma/client.js';

export type PrismaDbClient = PrismaClient | Prisma.TransactionClient;

export interface EnqueueOutboxEventInput {
  readonly queue: OutboxQueue;
  readonly jobName: string;
  readonly jobId: string;
  readonly dedupeKey: string;
  readonly aggregateType: string;
  readonly aggregateId: string;
  readonly userId?: string | null;
  readonly payloadJson: Prisma.InputJsonValue;
  readonly maxAttempts?: number;
  readonly nextAttemptAt?: Date;
}

export interface EnqueueOutboxEventResult {
  readonly event: OutboxEvent;
  readonly created: boolean;
}

export interface ClaimOutboxBatchInput {
  readonly workerId: string;
  readonly batchSize: number;
  readonly leaseDurationMs: number;
  readonly now?: Date;
}

export interface MarkOutboxAttemptFailedInput {
  readonly eventId: string;
  readonly errorMessage: string;
  readonly nextAttemptAt: Date;
  readonly forceDeadLetter?: boolean;
}

export interface OutboxMetricsSnapshot {
  readonly pending: number;
  readonly dispatching: number;
  readonly dispatched: number;
  readonly deadLetter: number;
  readonly oldestPendingCreatedAt: Date | null;
}

export interface OutboxRepository {
  enqueue(input: EnqueueOutboxEventInput, db?: PrismaDbClient): Promise<EnqueueOutboxEventResult>;
  enqueueMany(inputs: readonly EnqueueOutboxEventInput[], db?: PrismaDbClient): Promise<number>;
  claimBatch(input: ClaimOutboxBatchInput): Promise<OutboxEvent[]>;
  markDispatched(eventId: string, dispatchedAt?: Date): Promise<OutboxEvent | null>;
  markDispatchedBatch(eventIds: readonly string[], dispatchedAt?: Date): Promise<number>;
  markAttemptFailed(
    input: MarkOutboxAttemptFailedInput,
  ): Promise<{ readonly event: OutboxEvent | null; readonly deadLettered: boolean }>;
  findByDedupeKey(dedupeKey: string): Promise<OutboxEvent | null>;
  listByAggregate(aggregateType: string, aggregateId: string): Promise<OutboxEvent[]>;
  getMetrics(): Promise<OutboxMetricsSnapshot>;
}

const DEFAULT_MAX_OUTBOX_ATTEMPTS = 10;

export function createOutboxRepository(prisma: PrismaClient): OutboxRepository {
  return {
    async enqueue(
      input: EnqueueOutboxEventInput,
      db: PrismaDbClient = prisma,
    ): Promise<EnqueueOutboxEventResult> {
      // Check first when inside an interactive transaction so a duplicate does not abort the Postgres TX block.
      const existingBefore = await db.outboxEvent.findUnique({
        where: { dedupeKey: input.dedupeKey },
      });
      if (existingBefore) {
        return { event: existingBefore, created: false };
      }

      try {
        const event = await db.outboxEvent.create({
          data: {
            queue: input.queue,
            jobName: input.jobName,
            jobId: input.jobId,
            dedupeKey: input.dedupeKey,
            aggregateType: input.aggregateType,
            aggregateId: input.aggregateId,
            userId: input.userId ?? null,
            payloadJson: input.payloadJson,
            status: OutboxStatus.PENDING,
            maxAttempts: input.maxAttempts ?? DEFAULT_MAX_OUTBOX_ATTEMPTS,
            nextAttemptAt: input.nextAttemptAt ?? new Date(),
          },
        });
        return { event, created: true };
      } catch (error) {
        if (isPrismaUniqueConstraintError(error) && db === prisma) {
          const existing = await prisma.outboxEvent.findUnique({
            where: { dedupeKey: input.dedupeKey },
          });
          if (existing) {
            return { event: existing, created: false };
          }
        }
        throw error;
      }
    },

    async enqueueMany(
      inputs: readonly EnqueueOutboxEventInput[],
      db: PrismaDbClient = prisma,
    ): Promise<number> {
      if (inputs.length === 0) {
        return 0;
      }

      const now = new Date();
      const result = await db.outboxEvent.createMany({
        data: inputs.map((input) => ({
          queue: input.queue,
          jobName: input.jobName,
          jobId: input.jobId,
          dedupeKey: input.dedupeKey,
          aggregateType: input.aggregateType,
          aggregateId: input.aggregateId,
          userId: input.userId ?? null,
          payloadJson: input.payloadJson,
          status: OutboxStatus.PENDING,
          maxAttempts: input.maxAttempts ?? DEFAULT_MAX_OUTBOX_ATTEMPTS,
          nextAttemptAt: input.nextAttemptAt ?? now,
        })),
        skipDuplicates: true,
      });

      return result.count;
    },

    async claimBatch(input: ClaimOutboxBatchInput): Promise<OutboxEvent[]> {
      const now = input.now ?? new Date();
      const staleBefore = new Date(now.getTime() - input.leaseDurationMs);
      const limit = Math.max(1, input.batchSize);

      // Single atomic SQL statement (1 DB round trip) using FOR UPDATE SKIP LOCKED.
      const claimed = await prisma.$queryRaw<OutboxEvent[]>`
        WITH candidates AS (
          SELECT id
          FROM outbox_events
          WHERE (status = 'PENDING'::"OutboxStatus" AND next_attempt_at <= ${now})
             OR (status = 'DISPATCHING'::"OutboxStatus" AND locked_at IS NOT NULL AND locked_at <= ${staleBefore})
          ORDER BY next_attempt_at ASC, created_at ASC
          LIMIT ${limit}
          FOR UPDATE SKIP LOCKED
        )
        UPDATE outbox_events AS o
        SET status = 'DISPATCHING'::"OutboxStatus",
            locked_at = ${now},
            locked_by = ${input.workerId},
            attempts = o.attempts + 1,
            updated_at = ${now}
        FROM candidates
        WHERE o.id = candidates.id
        RETURNING
          o.id,
          o.queue,
          o.job_name AS "jobName",
          o.job_id AS "jobId",
          o.dedupe_key AS "dedupeKey",
          o.aggregate_type AS "aggregateType",
          o.aggregate_id AS "aggregateId",
          o.user_id AS "userId",
          o.payload_json AS "payloadJson",
          o.status,
          o.attempts,
          o.max_attempts AS "maxAttempts",
          o.next_attempt_at AS "nextAttemptAt",
          o.locked_at AS "lockedAt",
          o.locked_by AS "lockedBy",
          o.dispatched_at AS "dispatchedAt",
          o.last_error AS "lastError",
          o.created_at AS "createdAt",
          o.updated_at AS "updatedAt"
      `;

      return claimed.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
    },

    async markDispatched(eventId: string, dispatchedAt = new Date()): Promise<OutboxEvent | null> {
      const updated = await prisma.outboxEvent.updateMany({
        where: {
          id: eventId,
          status: { in: [OutboxStatus.PENDING, OutboxStatus.DISPATCHING] },
        },
        data: {
          status: OutboxStatus.DISPATCHED,
          dispatchedAt,
          lockedAt: null,
          lockedBy: null,
          lastError: null,
        },
      });

      if (updated.count === 0) {
        return prisma.outboxEvent.findUnique({ where: { id: eventId } });
      }

      return prisma.outboxEvent.findUnique({ where: { id: eventId } });
    },

    async markDispatchedBatch(
      eventIds: readonly string[],
      dispatchedAt = new Date(),
    ): Promise<number> {
      if (eventIds.length === 0) {
        return 0;
      }

      const result = await prisma.outboxEvent.updateMany({
        where: {
          id: { in: [...eventIds] },
          status: { in: [OutboxStatus.PENDING, OutboxStatus.DISPATCHING] },
        },
        data: {
          status: OutboxStatus.DISPATCHED,
          dispatchedAt,
          lockedAt: null,
          lockedBy: null,
          lastError: null,
        },
      });

      return result.count;
    },

    async markAttemptFailed(
      input: MarkOutboxAttemptFailedInput,
    ): Promise<{ readonly event: OutboxEvent | null; readonly deadLettered: boolean }> {
      const existing = await prisma.outboxEvent.findUnique({
        where: { id: input.eventId },
      });

      if (!existing || existing.status === OutboxStatus.DISPATCHED) {
        return { event: existing, deadLettered: false };
      }

      const shouldDeadLetter =
        Boolean(input.forceDeadLetter) || existing.attempts >= existing.maxAttempts;

      const updated = await prisma.outboxEvent.update({
        where: { id: input.eventId },
        data: {
          status: shouldDeadLetter ? OutboxStatus.DEAD_LETTER : OutboxStatus.PENDING,
          lockedAt: null,
          lockedBy: null,
          nextAttemptAt: shouldDeadLetter ? existing.nextAttemptAt : input.nextAttemptAt,
          lastError: input.errorMessage.slice(0, 1_000),
        },
      });

      return { event: updated, deadLettered: shouldDeadLetter };
    },

    findByDedupeKey(dedupeKey: string): Promise<OutboxEvent | null> {
      return prisma.outboxEvent.findUnique({
        where: { dedupeKey },
      });
    },

    listByAggregate(aggregateType: string, aggregateId: string): Promise<OutboxEvent[]> {
      return prisma.outboxEvent.findMany({
        where: { aggregateType, aggregateId },
        orderBy: { createdAt: 'asc' },
      });
    },

    async getMetrics(): Promise<OutboxMetricsSnapshot> {
      const [grouped, oldestPending] = await Promise.all([
        prisma.outboxEvent.groupBy({
          by: ['status'],
          _count: { _all: true },
        }),
        prisma.outboxEvent.findFirst({
          where: { status: OutboxStatus.PENDING },
          orderBy: { createdAt: 'asc' },
          select: { createdAt: true },
        }),
      ]);

      const counts: Record<OutboxStatus, number> = {
        [OutboxStatus.PENDING]: 0,
        [OutboxStatus.DISPATCHING]: 0,
        [OutboxStatus.DISPATCHED]: 0,
        [OutboxStatus.DEAD_LETTER]: 0,
      };

      for (const row of grouped) {
        counts[row.status] = row._count._all;
      }

      return {
        pending: counts[OutboxStatus.PENDING],
        dispatching: counts[OutboxStatus.DISPATCHING],
        dispatched: counts[OutboxStatus.DISPATCHED],
        deadLetter: counts[OutboxStatus.DEAD_LETTER],
        oldestPendingCreatedAt: oldestPending?.createdAt ?? null,
      };
    },
  };
}
