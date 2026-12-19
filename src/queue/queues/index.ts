import { Queue, type Job, type JobsOptions, type QueueOptions } from 'bullmq';
import type { Logger } from 'pino';
import type { RedisConnectionManager } from '../connection.js';
import {
  JOB_NAMES,
  QUEUE_NAMES,
  buildDeliveryJobId,
  buildEditSyncJobId,
  buildIncomingPostJobId,
  buildTranslationJobId,
  buildUserDistributionJobId,
  deliveryJobDataSchema,
  incomingPostJobDataSchema,
  translationJobDataSchema,
  userDistributionJobDataSchema,
  type DeliveryJobData,
  type DeliveryJobResult,
  type IncomingPostJobData,
  type IncomingPostJobResult,
  type QueueName,
  type TranslationJobData,
  type TranslationJobResult,
  type UserDistributionJobData,
  type UserDistributionJobResult,
} from '../jobs/job-types.js';
import { MAX_QUEUE_EVENT_STREAM_LENGTH, QUEUE_POLICIES } from './queue-config.js';

export interface CreateQueueRegistryOptions {
  readonly prefix?: string;
}

export interface QueueDepthSnapshot {
  readonly waiting: number;
  readonly active: number;
  readonly delayed: number;
  readonly completed: number;
  readonly failed: number;
}

export interface QueueRegistry {
  readonly prefix: string | undefined;
  readonly incomingPosts: Queue<IncomingPostJobData, IncomingPostJobResult>;
  readonly userDistributions: Queue<UserDistributionJobData, UserDistributionJobResult>;
  readonly translations: Queue<TranslationJobData, TranslationJobResult>;
  readonly deliveries: Queue<DeliveryJobData, DeliveryJobResult>;
  enqueueIncomingPost(
    data: IncomingPostJobData,
    options?: JobsOptions,
  ): Promise<Job<IncomingPostJobData, IncomingPostJobResult>>;
  enqueueUserDistribution(
    data: UserDistributionJobData,
    options?: JobsOptions,
  ): Promise<Job<UserDistributionJobData, UserDistributionJobResult>>;
  enqueueTranslation(
    data: TranslationJobData,
    options?: JobsOptions,
  ): Promise<Job<TranslationJobData, TranslationJobResult>>;
  enqueueDelivery(
    data: DeliveryJobData,
    options?: JobsOptions,
  ): Promise<Job<DeliveryJobData, DeliveryJobResult>>;
  getQueueCounts(): Promise<Record<QueueName, QueueDepthSnapshot>>;
  close(): Promise<void>;
}

function createTypedQueue<TData, TResult>(
  name: QueueName,
  connectionManager: RedisConnectionManager,
  logger: Logger,
  prefix?: string,
): Queue<TData, TResult> {
  const policy = QUEUE_POLICIES[name];
  const queueOptions: QueueOptions = {
    connection: connectionManager.getQueueConnection(),
    defaultJobOptions: policy.defaultJobOptions,
    streams: {
      events: {
        maxLen: MAX_QUEUE_EVENT_STREAM_LENGTH,
      },
    },
  };

  if (prefix) {
    queueOptions.prefix = prefix;
  }

  const queue = new Queue<TData, TResult>(name, queueOptions);

  queue.on('error', (error: Error) => {
    logger.error({ component: 'bullmq-queue', queue: name, err: error }, 'Queue error event');
  });

  return queue;
}

async function readQueueDepth(queue: Queue<unknown, unknown>): Promise<QueueDepthSnapshot> {
  const counts = await queue.getJobCounts('waiting', 'active', 'delayed', 'completed', 'failed');
  return {
    waiting: counts['waiting'] ?? 0,
    active: counts['active'] ?? 0,
    delayed: counts['delayed'] ?? 0,
    completed: counts['completed'] ?? 0,
    failed: counts['failed'] ?? 0,
  };
}

export function createQueueRegistry(
  connectionManager: RedisConnectionManager,
  logger: Logger,
  options: CreateQueueRegistryOptions = {},
): QueueRegistry {
  const incomingPosts = createTypedQueue<IncomingPostJobData, IncomingPostJobResult>(
    QUEUE_NAMES.INCOMING_POSTS,
    connectionManager,
    logger,
    options.prefix,
  );

  const userDistributions = createTypedQueue<UserDistributionJobData, UserDistributionJobResult>(
    QUEUE_NAMES.USER_DISTRIBUTION,
    connectionManager,
    logger,
    options.prefix,
  );

  const translations = createTypedQueue<TranslationJobData, TranslationJobResult>(
    QUEUE_NAMES.TRANSLATIONS,
    connectionManager,
    logger,
    options.prefix,
  );

  const deliveries = createTypedQueue<DeliveryJobData, DeliveryJobResult>(
    QUEUE_NAMES.DELIVERIES,
    connectionManager,
    logger,
    options.prefix,
  );

  return {
    prefix: options.prefix,
    incomingPosts,
    userDistributions,
    translations,
    deliveries,

    async enqueueIncomingPost(
      data: IncomingPostJobData,
      jobOptions: JobsOptions = {},
    ): Promise<Job<IncomingPostJobData, IncomingPostJobResult>> {
      const parsed = incomingPostJobDataSchema.parse(data);
      const validated: IncomingPostJobData = {
        incomingPostId: parsed.incomingPostId,
        telegramChatId: parsed.telegramChatId,
        telegramMessageId: parsed.telegramMessageId,
        isEdited: parsed.isEdited,
        receivedAt: parsed.receivedAt,
        enqueuedAt: parsed.enqueuedAt,
        ...(parsed.incomingMediaGroupId
          ? { incomingMediaGroupId: parsed.incomingMediaGroupId }
          : {}),
        ...(parsed.mediaGroupId ? { mediaGroupId: parsed.mediaGroupId } : {}),
        ...(parsed.userId ? { userId: parsed.userId } : {}),
        ...(parsed.sourceId ? { sourceId: parsed.sourceId } : {}),
        ...(parsed.telegramUpdateId ? { telegramUpdateId: parsed.telegramUpdateId } : {}),
        ...(parsed.editFingerprint ? { editFingerprint: parsed.editFingerprint } : {}),
        ...(parsed.editVersion !== undefined ? { editVersion: parsed.editVersion } : {}),
      };
      const editRev = parsed.isEdited
        ? (parsed.editFingerprint?.slice(0, 24) ?? parsed.telegramUpdateId)
        : undefined;
      const jobId = jobOptions.jobId ?? buildIncomingPostJobId(validated.incomingPostId, editRev);

      const job = await incomingPosts.add(JOB_NAMES.PROCESS_INCOMING_POST, validated, {
        ...jobOptions,
        jobId,
      });

      logger.debug(
        {
          component: 'bullmq-queue',
          queue: QUEUE_NAMES.INCOMING_POSTS,
          jobId: job.id,
          incomingPostId: validated.incomingPostId,
        },
        'Enqueued incoming post job',
      );

      return job;
    },

    async enqueueUserDistribution(
      data: UserDistributionJobData,
      jobOptions: JobsOptions = {},
    ): Promise<Job<UserDistributionJobData, UserDistributionJobResult>> {
      const parsed = userDistributionJobDataSchema.parse(data);
      const validated: UserDistributionJobData = {
        incomingPostId: parsed.incomingPostId,
        userId: parsed.userId,
        sourceId: parsed.sourceId,
        telegramChatId: parsed.telegramChatId,
        telegramMessageId: parsed.telegramMessageId,
        isEdited: parsed.isEdited,
        enqueuedAt: parsed.enqueuedAt,
        ...(parsed.incomingMediaGroupId
          ? { incomingMediaGroupId: parsed.incomingMediaGroupId }
          : {}),
        ...(parsed.mediaGroupId ? { mediaGroupId: parsed.mediaGroupId } : {}),
        ...(parsed.telegramUpdateId ? { telegramUpdateId: parsed.telegramUpdateId } : {}),
        ...(parsed.editFingerprint ? { editFingerprint: parsed.editFingerprint } : {}),
        ...(parsed.editVersion !== undefined ? { editVersion: parsed.editVersion } : {}),
      };
      const editRev = parsed.isEdited
        ? (parsed.editFingerprint?.slice(0, 24) ?? parsed.telegramUpdateId)
        : undefined;
      const jobId =
        jobOptions.jobId ??
        buildUserDistributionJobId(validated.userId, validated.incomingPostId, editRev);

      const job = await userDistributions.add(JOB_NAMES.PREPARE_USER_DISTRIBUTION, validated, {
        ...jobOptions,
        jobId,
      });

      logger.debug(
        {
          component: 'bullmq-queue',
          queue: QUEUE_NAMES.USER_DISTRIBUTION,
          jobId: job.id,
          userId: validated.userId,
          incomingPostId: validated.incomingPostId,
        },
        'Enqueued per-user distribution preparation job',
      );

      return job;
    },

    async enqueueTranslation(
      data: TranslationJobData,
      jobOptions: JobsOptions = {},
    ): Promise<Job<TranslationJobData, TranslationJobResult>> {
      const parsed = translationJobDataSchema.parse(data);
      const validated: TranslationJobData = {
        incomingPostId: parsed.incomingPostId,
        targetLanguage: parsed.targetLanguage,
        profileHash: parsed.profileHash,
        provider: parsed.provider,
        enqueuedAt: parsed.enqueuedAt,
        ...(parsed.translationId ? { translationId: parsed.translationId } : {}),
        ...(parsed.contentFingerprint ? { contentFingerprint: parsed.contentFingerprint } : {}),
      };
      const jobId =
        jobOptions.jobId ??
        buildTranslationJobId(
          parsed.translationId ?? parsed.incomingPostId,
          parsed.targetLanguage,
          parsed.profileHash,
          parsed.translationId ? undefined : parsed.provider,
        );

      const job = await translations.add(JOB_NAMES.TRANSLATE_POST, validated, {
        ...jobOptions,
        jobId,
      });

      logger.debug(
        {
          component: 'bullmq-queue',
          queue: QUEUE_NAMES.TRANSLATIONS,
          jobId: job.id,
          incomingPostId: validated.incomingPostId,
          targetLanguage: validated.targetLanguage,
        },
        'Enqueued translation job',
      );

      return job;
    },

    async enqueueDelivery(
      data: DeliveryJobData,
      jobOptions: JobsOptions = {},
    ): Promise<Job<DeliveryJobData, DeliveryJobResult>> {
      const parsed = deliveryJobDataSchema.parse(data);
      const validated: DeliveryJobData = {
        deliveryRecordId: parsed.deliveryRecordId,
        userId: parsed.userId,
        incomingPostId: parsed.incomingPostId,
        destinationChannelId: parsed.destinationChannelId,
        targetLanguage: parsed.targetLanguage,
        enqueuedAt: parsed.enqueuedAt,
        ...(parsed.editSyncRecordId ? { editSyncRecordId: parsed.editSyncRecordId } : {}),
        ...(parsed.incomingMediaGroupId
          ? { incomingMediaGroupId: parsed.incomingMediaGroupId }
          : {}),
        ...(parsed.translationId !== undefined ? { translationId: parsed.translationId } : {}),
      };
      const isEditSync = Boolean(validated.editSyncRecordId);
      const jobName = isEditSync ? JOB_NAMES.SYNC_EDITED_POST : JOB_NAMES.DELIVER_POST;
      const jobId =
        jobOptions.jobId ??
        (validated.editSyncRecordId
          ? buildEditSyncJobId(validated.editSyncRecordId)
          : buildDeliveryJobId(validated.deliveryRecordId));

      const job = await deliveries.add(jobName, validated, {
        ...jobOptions,
        jobId,
      });

      logger.debug(
        {
          component: 'bullmq-queue',
          queue: QUEUE_NAMES.DELIVERIES,
          jobName,
          jobId: job.id,
          deliveryRecordId: validated.deliveryRecordId,
          ...(validated.editSyncRecordId ? { editSyncRecordId: validated.editSyncRecordId } : {}),
          userId: validated.userId,
          destinationChannelId: validated.destinationChannelId,
        },
        isEditSync
          ? 'Enqueued edited post synchronization job'
          : 'Enqueued destination delivery job',
      );

      return job;
    },

    async getQueueCounts(): Promise<Record<QueueName, QueueDepthSnapshot>> {
      const [incomingDepth, distDepth, transDepth, delivDepth] = await Promise.all([
        readQueueDepth(incomingPosts as Queue<unknown, unknown>),
        readQueueDepth(userDistributions as Queue<unknown, unknown>),
        readQueueDepth(translations as Queue<unknown, unknown>),
        readQueueDepth(deliveries as Queue<unknown, unknown>),
      ]);

      return {
        [QUEUE_NAMES.INCOMING_POSTS]: incomingDepth,
        [QUEUE_NAMES.USER_DISTRIBUTION]: distDepth,
        [QUEUE_NAMES.TRANSLATIONS]: transDepth,
        [QUEUE_NAMES.DELIVERIES]: delivDepth,
      };
    },

    async close(): Promise<void> {
      await Promise.allSettled([
        incomingPosts.close(),
        userDistributions.close(),
        translations.close(),
        deliveries.close(),
      ]);
    },
  };
}
