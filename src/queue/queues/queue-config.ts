import type { DefaultJobOptions } from 'bullmq';
import { QUEUE_NAMES, type QueueName } from '../jobs/job-types.js';

export const ONE_HOUR_SECONDS = 3_600;
export const TWENTY_FOUR_HOURS_SECONDS = 86_400;
export const MAX_QUEUE_EVENT_STREAM_LENGTH = 1_000;

export interface QueueRetentionPolicy {
  readonly age: number;
  readonly count: number;
}

export interface QueuePolicyConfig {
  readonly defaultJobOptions: DefaultJobOptions;
  readonly removeOnCompletePolicy: QueueRetentionPolicy;
  readonly removeOnFailPolicy: QueueRetentionPolicy;
  readonly defaultWorkerConcurrency: number;
  readonly lockDurationMs: number;
  readonly stalledIntervalMs: number;
  readonly maxStalledCount: number;
}

/**
 * Bounded retry, exponential backoff with jitter (natively supported in BullMQ v6),
 * and strict <= 24-hour retention policies per queue. Unlimited retries and unbounded
 * Redis completed/failed job storage are intentionally prohibited.
 */
export const QUEUE_POLICIES: Readonly<Record<QueueName, QueuePolicyConfig>> = {
  [QUEUE_NAMES.INCOMING_POSTS]: {
    removeOnCompletePolicy: {
      age: ONE_HOUR_SECONDS,
      count: 1_000,
    },
    removeOnFailPolicy: {
      age: TWENTY_FOUR_HOURS_SECONDS,
      count: 5_000,
    },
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
    removeOnCompletePolicy: {
      age: ONE_HOUR_SECONDS,
      count: 2_000,
    },
    removeOnFailPolicy: {
      age: TWENTY_FOUR_HOURS_SECONDS,
      count: 5_000,
    },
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
    removeOnCompletePolicy: {
      age: ONE_HOUR_SECONDS,
      count: 2_000,
    },
    removeOnFailPolicy: {
      age: TWENTY_FOUR_HOURS_SECONDS,
      count: 5_000,
    },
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
    removeOnCompletePolicy: {
      age: ONE_HOUR_SECONDS,
      count: 5_000,
    },
    removeOnFailPolicy: {
      age: TWENTY_FOUR_HOURS_SECONDS,
      count: 10_000,
    },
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

export function resolveQueueRetentionMs(queueName: QueueName): {
  readonly completedRetentionMs: number;
  readonly failedRetentionMs: number;
} {
  const policy = QUEUE_POLICIES[queueName];
  const maxRetentionMs = TWENTY_FOUR_HOURS_SECONDS * 1_000;
  const completedSeconds = policy.removeOnCompletePolicy.age;
  const failedSeconds = policy.removeOnFailPolicy.age;
  return {
    completedRetentionMs: Math.min(maxRetentionMs, Math.max(1_000, completedSeconds * 1_000)),
    failedRetentionMs: Math.min(maxRetentionMs, Math.max(1_000, failedSeconds * 1_000)),
  };
}
