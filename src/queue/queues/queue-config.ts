import type { DefaultJobOptions } from 'bullmq';
import { QUEUE_NAMES, type QueueName } from '../jobs/job-types.js';

const ONE_HOUR_SECONDS = 3_600;
const TWENTY_FOUR_HOURS_SECONDS = 86_400;

export interface QueuePolicyConfig {
  readonly defaultJobOptions: DefaultJobOptions;
  readonly defaultWorkerConcurrency: number;
  readonly lockDurationMs: number;
  readonly stalledIntervalMs: number;
  readonly maxStalledCount: number;
}

/**
 * Bounded retry, exponential backoff with jitter (natively supported in BullMQ v6),
 * and retention policies per queue. Unlimited retries are intentionally prohibited.
 */
export const QUEUE_POLICIES: Readonly<Record<QueueName, QueuePolicyConfig>> = {
  [QUEUE_NAMES.INCOMING_POSTS]: {
    defaultJobOptions: {
      attempts: 5,
      backoff: {
        type: 'exponential',
        delay: 1_000,
        jitter: 0.25,
      },
      removeOnComplete: {
        age: ONE_HOUR_SECONDS,
        count: 1_000,
      },
      removeOnFail: {
        age: TWENTY_FOUR_HOURS_SECONDS,
        count: 5_000,
      },
    },
    defaultWorkerConcurrency: 5,
    lockDurationMs: 30_000,
    stalledIntervalMs: 30_000,
    maxStalledCount: 2,
  },

  [QUEUE_NAMES.USER_DISTRIBUTION]: {
    defaultJobOptions: {
      attempts: 5,
      backoff: {
        type: 'exponential',
        delay: 1_000,
        jitter: 0.25,
      },
      removeOnComplete: {
        age: ONE_HOUR_SECONDS,
        count: 2_000,
      },
      removeOnFail: {
        age: TWENTY_FOUR_HOURS_SECONDS,
        count: 5_000,
      },
    },
    defaultWorkerConcurrency: 6,
    lockDurationMs: 30_000,
    stalledIntervalMs: 30_000,
    maxStalledCount: 2,
  },

  [QUEUE_NAMES.TRANSLATIONS]: {
    defaultJobOptions: {
      attempts: 5,
      backoff: {
        type: 'exponential',
        delay: 1_500,
        jitter: 0.3,
      },
      removeOnComplete: {
        age: ONE_HOUR_SECONDS,
        count: 2_000,
      },
      removeOnFail: {
        age: TWENTY_FOUR_HOURS_SECONDS,
        count: 5_000,
      },
    },
    defaultWorkerConcurrency: 6,
    lockDurationMs: 45_000,
    stalledIntervalMs: 30_000,
    maxStalledCount: 2,
  },

  [QUEUE_NAMES.DELIVERIES]: {
    defaultJobOptions: {
      attempts: 6,
      backoff: {
        type: 'exponential',
        delay: 1_500,
        jitter: 0.3,
      },
      removeOnComplete: {
        age: ONE_HOUR_SECONDS,
        count: 5_000,
      },
      removeOnFail: {
        age: TWENTY_FOUR_HOURS_SECONDS,
        count: 10_000,
      },
    },
    defaultWorkerConcurrency: 10,
    lockDurationMs: 30_000,
    stalledIntervalMs: 30_000,
    maxStalledCount: 2,
  },
};
