import {
  OutboxQueue,
  type DeadLetterJob,
  type Prisma,
  type PrismaClient,
} from '../generated/prisma/client.js';

export interface RecordDeadLetterJobInput {
  readonly queue: OutboxQueue;
  readonly jobName: string;
  readonly jobId: string;
  readonly userId?: string | null;
  readonly aggregateType?: string | null;
  readonly aggregateId?: string | null;
  readonly payloadJson: Prisma.InputJsonValue;
  readonly errorMessage: string;
  readonly errorCode?: string | null;
  readonly attemptsMade: number;
  readonly maxAttempts: number;
}

export interface DeadLetterRepository {
  recordExhaustedJob(input: RecordDeadLetterJobInput): Promise<DeadLetterJob>;
  listUnresolved(queue?: OutboxQueue, limit?: number): Promise<DeadLetterJob[]>;
  resolve(id: string, resolutionNote: string): Promise<DeadLetterJob>;
  countUnresolvedByQueue(): Promise<Record<OutboxQueue, number>>;
}

export function createDeadLetterRepository(prisma: PrismaClient): DeadLetterRepository {
  return {
    recordExhaustedJob(input: RecordDeadLetterJobInput): Promise<DeadLetterJob> {
      const errorMessage = input.errorMessage.slice(0, 2_000);
      return prisma.deadLetterJob.upsert({
        where: {
          queue_jobId: {
            queue: input.queue,
            jobId: input.jobId,
          },
        },
        create: {
          queue: input.queue,
          jobName: input.jobName,
          jobId: input.jobId,
          userId: input.userId ?? null,
          aggregateType: input.aggregateType ?? null,
          aggregateId: input.aggregateId ?? null,
          payloadJson: input.payloadJson,
          errorMessage,
          errorCode: input.errorCode ?? null,
          attemptsMade: input.attemptsMade,
          maxAttempts: input.maxAttempts,
        },
        update: {
          errorMessage,
          errorCode: input.errorCode ?? null,
          attemptsMade: input.attemptsMade,
          maxAttempts: input.maxAttempts,
          failedAt: new Date(),
        },
      });
    },

    listUnresolved(queue?: OutboxQueue, limit = 50): Promise<DeadLetterJob[]> {
      return prisma.deadLetterJob.findMany({
        where: {
          resolvedAt: null,
          ...(queue ? { queue } : {}),
        },
        orderBy: { failedAt: 'desc' },
        take: limit,
      });
    },

    resolve(id: string, resolutionNote: string): Promise<DeadLetterJob> {
      return prisma.deadLetterJob.update({
        where: { id },
        data: {
          resolvedAt: new Date(),
          resolutionNote: resolutionNote.slice(0, 1_000),
        },
      });
    },

    async countUnresolvedByQueue(): Promise<Record<OutboxQueue, number>> {
      const grouped = await prisma.deadLetterJob.groupBy({
        by: ['queue'],
        where: { resolvedAt: null },
        _count: { _all: true },
      });

      const counts: Record<OutboxQueue, number> = {
        [OutboxQueue.INCOMING_POSTS]: 0,
        [OutboxQueue.USER_DISTRIBUTION]: 0,
        [OutboxQueue.TRANSLATIONS]: 0,
        [OutboxQueue.DELIVERIES]: 0,
      };

      for (const row of grouped) {
        counts[row.queue] = row._count._all;
      }

      return counts;
    },
  };
}
