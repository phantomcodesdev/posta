import { monitorEventLoopDelay } from 'node:perf_hooks';
import type { QueueName } from '../queue/jobs/job-types.js';
import type { QueueDepthSnapshot } from '../queue/queues/index.js';
import type { TranslationMetricsSnapshot } from '../translation/types.js';

type EventLoopDelayMonitor = ReturnType<typeof monitorEventLoopDelay>;

export interface LatencyDistribution {
  readonly count: number;
  readonly avgMs: number;
  readonly minMs: number | null;
  readonly p50Ms: number | null;
  readonly p95Ms: number | null;
  readonly p99Ms: number | null;
  readonly maxMs: number | null;
}

export interface RuntimeResourceSnapshot {
  readonly eventLoopDelayMeanMs: number;
  readonly eventLoopDelayP95Ms: number;
  readonly eventLoopDelayMaxMs: number;
  readonly heapUsedMb: number;
  readonly heapTotalMb: number;
  readonly rssMb: number;
}

export interface PerformanceMetricsSnapshot {
  readonly capturedAt: string;
  readonly uptimeMs: number;
  readonly throughput: {
    readonly postsReceivedTotal: number;
    readonly postsReceivedPerMinute: number;
    readonly jobsProcessedTotal: number;
    readonly jobsProcessedPerMinute: number;
  };
  readonly latencies: {
    readonly reception: LatencyDistribution;
    readonly dbLookup: LatencyDistribution;
    readonly durableRecord: LatencyDistribution;
    readonly queueWait: LatencyDistribution;
    readonly workerProcessing: LatencyDistribution;
    readonly translation: LatencyDistribution;
    readonly delivery: LatencyDistribution;
    readonly endToEnd: LatencyDistribution;
  };
  readonly rates: {
    readonly totalDeliveryOutcomes: number;
    readonly successRate: number;
    readonly failureRate: number;
    readonly retryRate: number;
    readonly cacheHitRate: number;
  };
  readonly queueBacklog?: Readonly<Record<QueueName, QueueDepthSnapshot>>;
  readonly runtime: RuntimeResourceSnapshot;
}

export interface PerformanceMetricsCollector {
  recordPostReceived(timings: {
    readonly receptionMs: number;
    readonly dbLookupMs: number;
    readonly durableRecordMs: number;
  }): void;
  recordJobProcessed(params: {
    readonly queueWaitMs?: number | undefined;
    readonly workerProcessingMs: number;
    readonly retried?: boolean | undefined;
  }): void;
  recordTranslationDuration(durationMs: number, cached?: boolean): void;
  recordDeliveryOutcome(params: {
    readonly succeeded: boolean;
    readonly retried?: boolean | undefined;
    readonly deliveryDurationMs?: number | undefined;
    readonly endToEndDurationMs?: number | undefined;
  }): void;
  getSnapshot(extras?: {
    readonly queueBacklog?: Readonly<Record<QueueName, QueueDepthSnapshot>>;
    readonly translationMetrics?: TranslationMetricsSnapshot;
  }): PerformanceMetricsSnapshot;
  reset(): void;
  close(): void;
}

/**
 * Fixed-capacity ring buffer for O(1) memory latency sampling without leaks.
 */
class BoundedRingBuffer {
  private readonly buffer: Float64Array;
  private writeIndex = 0;
  private filled = 0;

  public constructor(capacity: number) {
    this.buffer = new Float64Array(Math.max(16, capacity));
  }

  public push(value: number): void {
    const safe = Number.isFinite(value) ? Math.max(0, value) : 0;
    this.buffer[this.writeIndex] = safe;
    this.writeIndex = (this.writeIndex + 1) % this.buffer.length;
    if (this.filled < this.buffer.length) {
      this.filled += 1;
    }
  }

  public summarize(): LatencyDistribution {
    if (this.filled === 0) {
      return {
        count: 0,
        avgMs: 0,
        minMs: null,
        p50Ms: null,
        p95Ms: null,
        p99Ms: null,
        maxMs: null,
      };
    }

    const sorted = Array.from(this.buffer.subarray(0, this.filled)).sort((a, b) => a - b);
    let sum = 0;
    for (const v of sorted) {
      sum += v;
    }

    return {
      count: sorted.length,
      avgMs: roundMs(sum / sorted.length),
      minMs: roundMs(sorted[0] ?? 0),
      p50Ms: roundMs(computeNearestRankPercentile(sorted, 0.5)),
      p95Ms: roundMs(computeNearestRankPercentile(sorted, 0.95)),
      p99Ms: roundMs(computeNearestRankPercentile(sorted, 0.99)),
      maxMs: roundMs(sorted[sorted.length - 1] ?? 0),
    };
  }

  public clear(): void {
    this.writeIndex = 0;
    this.filled = 0;
  }
}

/**
 * Fixed-capacity timestamp ring buffer for computing accurate sliding 1-minute rates
 * without ever growing unboundedly under high throughput.
 */
class SlidingRateWindow {
  private readonly timestamps: Float64Array;
  private writeIndex = 0;
  private filled = 0;

  public constructor(capacity: number) {
    this.timestamps = new Float64Array(Math.max(64, capacity));
  }

  public record(nowMs = Date.now()): void {
    this.timestamps[this.writeIndex] = nowMs;
    this.writeIndex = (this.writeIndex + 1) % this.timestamps.length;
    if (this.filled < this.timestamps.length) {
      this.filled += 1;
    }
  }

  public countWithin(windowMs: number, nowMs = Date.now()): number {
    const cutoff = nowMs - windowMs;
    let count = 0;
    for (let i = 0; i < this.filled; i += 1) {
      const ts = this.timestamps[i];
      if (ts !== undefined && ts >= cutoff) {
        count += 1;
      }
    }
    return count;
  }

  public clear(): void {
    this.writeIndex = 0;
    this.filled = 0;
  }
}

export function computeNearestRankPercentile(
  sortedAsc: readonly number[],
  quantile: number,
): number {
  if (sortedAsc.length === 0) {
    return 0;
  }
  const clamped = Math.min(Math.max(quantile, 0), 1);
  const rank = Math.max(1, Math.ceil(clamped * sortedAsc.length));
  return sortedAsc[Math.min(rank - 1, sortedAsc.length - 1)] ?? 0;
}

function roundMs(value: number): number {
  return Math.round(value * 100) / 100;
}

function roundRate(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

export interface CreatePerformanceMetricsCollectorOptions {
  readonly maxSamplesPerMetric?: number;
  readonly rateWindowCapacity?: number;
  readonly enableEventLoopMonitor?: boolean;
}

const DEFAULT_MAX_SAMPLES = 2_000;
const DEFAULT_RATE_WINDOW_CAPACITY = 10_000;
const ONE_MINUTE_MS = 60_000;

export function createPerformanceMetricsCollector(
  options: CreatePerformanceMetricsCollectorOptions = {},
): PerformanceMetricsCollector {
  const maxSamples = Math.max(64, options.maxSamplesPerMetric ?? DEFAULT_MAX_SAMPLES);
  const rateCapacity = Math.max(256, options.rateWindowCapacity ?? DEFAULT_RATE_WINDOW_CAPACITY);

  let startedAtMs = Date.now();
  let postsReceivedTotal = 0;
  let jobsProcessedTotal = 0;
  let jobsRetriedTotal = 0;
  let deliverySucceededTotal = 0;
  let deliveryFailedTotal = 0;
  let deliveryRetriedTotal = 0;
  let translationCacheHits = 0;
  let translationTotal = 0;

  const postRateWindow = new SlidingRateWindow(rateCapacity);
  const jobRateWindow = new SlidingRateWindow(rateCapacity);

  const receptionBuf = new BoundedRingBuffer(maxSamples);
  const dbLookupBuf = new BoundedRingBuffer(maxSamples);
  const durableRecordBuf = new BoundedRingBuffer(maxSamples);
  const queueWaitBuf = new BoundedRingBuffer(maxSamples);
  const workerProcessingBuf = new BoundedRingBuffer(maxSamples);
  const translationBuf = new BoundedRingBuffer(maxSamples);
  const deliveryBuf = new BoundedRingBuffer(maxSamples);
  const endToEndBuf = new BoundedRingBuffer(maxSamples);

  let eldMonitor: EventLoopDelayMonitor | null = null;
  if (options.enableEventLoopMonitor !== false) {
    try {
      eldMonitor = monitorEventLoopDelay({ resolution: 20 });
      eldMonitor.enable();
    } catch {
      eldMonitor = null;
    }
  }

  return {
    recordPostReceived(timings): void {
      postsReceivedTotal += 1;
      postRateWindow.record();
      receptionBuf.push(timings.receptionMs);
      dbLookupBuf.push(timings.dbLookupMs);
      durableRecordBuf.push(timings.durableRecordMs);
    },

    recordJobProcessed(params): void {
      jobsProcessedTotal += 1;
      jobRateWindow.record();
      if (params.retried) {
        jobsRetriedTotal += 1;
      }
      if (params.queueWaitMs !== undefined) {
        queueWaitBuf.push(params.queueWaitMs);
      }
      workerProcessingBuf.push(params.workerProcessingMs);
    },

    recordTranslationDuration(durationMs: number, cached = false): void {
      translationTotal += 1;
      if (cached) {
        translationCacheHits += 1;
      }
      translationBuf.push(durationMs);
    },

    recordDeliveryOutcome(params): void {
      if (params.retried) {
        deliveryRetriedTotal += 1;
      }
      if (params.succeeded) {
        deliverySucceededTotal += 1;
      } else if (!params.retried) {
        deliveryFailedTotal += 1;
      }
      if (params.deliveryDurationMs !== undefined) {
        deliveryBuf.push(params.deliveryDurationMs);
      }
      if (params.endToEndDurationMs !== undefined) {
        endToEndBuf.push(params.endToEndDurationMs);
      }
    },

    getSnapshot(extras): PerformanceMetricsSnapshot {
      const nowMs = Date.now();
      const uptimeMs = Math.max(1, nowMs - startedAtMs);
      const effectiveMinutes = Math.min(uptimeMs, ONE_MINUTE_MS) / ONE_MINUTE_MS;

      const recentPosts = postRateWindow.countWithin(ONE_MINUTE_MS, nowMs);
      const recentJobs = jobRateWindow.countWithin(ONE_MINUTE_MS, nowMs);

      const totalDeliveryOutcomes = deliverySucceededTotal + deliveryFailedTotal;
      const totalRetryDenominator = Math.max(1, totalDeliveryOutcomes + deliveryRetriedTotal);
      const effectiveCacheHitRate =
        extras?.translationMetrics !== undefined
          ? extras.translationMetrics.cacheHitRate
          : translationTotal > 0
            ? roundRate(translationCacheHits / translationTotal)
            : 0;

      const mem = process.memoryUsage();
      const nsToMs = (ns: number): number =>
        Number.isFinite(ns) && ns >= 0 ? roundMs(ns / 1_000_000) : 0;

      return {
        capturedAt: new Date(nowMs).toISOString(),
        uptimeMs,
        throughput: {
          postsReceivedTotal,
          postsReceivedPerMinute:
            effectiveMinutes > 0 ? Math.round((recentPosts / effectiveMinutes) * 100) / 100 : 0,
          jobsProcessedTotal,
          jobsProcessedPerMinute:
            effectiveMinutes > 0 ? Math.round((recentJobs / effectiveMinutes) * 100) / 100 : 0,
        },
        latencies: {
          reception: receptionBuf.summarize(),
          dbLookup: dbLookupBuf.summarize(),
          durableRecord: durableRecordBuf.summarize(),
          queueWait: queueWaitBuf.summarize(),
          workerProcessing: workerProcessingBuf.summarize(),
          translation: translationBuf.summarize(),
          delivery: deliveryBuf.summarize(),
          endToEnd: endToEndBuf.summarize(),
        },
        rates: {
          totalDeliveryOutcomes,
          successRate:
            totalDeliveryOutcomes > 0
              ? roundRate(deliverySucceededTotal / totalDeliveryOutcomes)
              : 0,
          failureRate:
            totalDeliveryOutcomes > 0 ? roundRate(deliveryFailedTotal / totalDeliveryOutcomes) : 0,
          retryRate:
            jobsProcessedTotal > 0 || deliveryRetriedTotal > 0
              ? roundRate(
                  (deliveryRetriedTotal + jobsRetriedTotal) /
                    Math.max(totalRetryDenominator, jobsProcessedTotal),
                )
              : 0,
          cacheHitRate: effectiveCacheHitRate,
        },
        ...(extras?.queueBacklog ? { queueBacklog: extras.queueBacklog } : {}),
        runtime: {
          eventLoopDelayMeanMs: eldMonitor ? nsToMs(eldMonitor.mean) : 0,
          eventLoopDelayP95Ms: eldMonitor ? nsToMs(eldMonitor.percentile(95)) : 0,
          eventLoopDelayMaxMs: eldMonitor ? nsToMs(eldMonitor.max) : 0,
          heapUsedMb: roundMs(mem.heapUsed / (1024 * 1024)),
          heapTotalMb: roundMs(mem.heapTotal / (1024 * 1024)),
          rssMb: roundMs(mem.rss / (1024 * 1024)),
        },
      };
    },

    reset(): void {
      startedAtMs = Date.now();
      postsReceivedTotal = 0;
      jobsProcessedTotal = 0;
      jobsRetriedTotal = 0;
      deliverySucceededTotal = 0;
      deliveryFailedTotal = 0;
      deliveryRetriedTotal = 0;
      translationCacheHits = 0;
      translationTotal = 0;
      postRateWindow.clear();
      jobRateWindow.clear();
      receptionBuf.clear();
      dbLookupBuf.clear();
      durableRecordBuf.clear();
      queueWaitBuf.clear();
      workerProcessingBuf.clear();
      translationBuf.clear();
      deliveryBuf.clear();
      endToEndBuf.clear();
      eldMonitor?.reset();
    },

    close(): void {
      if (eldMonitor) {
        eldMonitor.disable();
        eldMonitor = null;
      }
    },
  };
}
