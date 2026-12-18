import { describe, expect, it } from 'vitest';
import { createLogger } from '../../src/config/logger.js';
import { createTelegramRateLimiter } from '../../src/distribution/rate-limiter.js';
import {
  computeNearestRankPercentile,
  createPerformanceMetricsCollector,
  interleaveByKey,
  mapWithConcurrency,
} from '../../src/performance/index.js';
import { createOperationalAlertMonitor } from '../../src/reliability/alert-monitor.js';

describe('Phase 16 — Performance & Concurrency Engineering (Unit)', () => {
  describe('mapWithConcurrency', () => {
    it('enforces a strict concurrency upper bound and preserves output order', async () => {
      const items = Array.from({ length: 40 }, (_, i) => i);
      const limit = 4;
      let inFlight = 0;
      let maxObserved = 0;

      const results = await mapWithConcurrency(items, limit, async (item) => {
        inFlight += 1;
        if (inFlight > maxObserved) {
          maxObserved = inFlight;
        }
        // Varying delays verify output order stays identical to input order.
        await new Promise((resolve) => setTimeout(resolve, (item % 5) * 3));
        inFlight -= 1;
        return item * 10;
      });

      expect(maxObserved).toBeGreaterThan(1);
      expect(maxObserved).toBeLessThanOrEqual(limit);
      expect(results).toEqual(items.map((n) => n * 10));
    });

    it('handles empty arrays and concurrency greater than item count cleanly', async () => {
      const empty = await mapWithConcurrency([], 8, (x: number) => Promise.resolve(x));
      expect(empty).toEqual([]);

      const small = await mapWithConcurrency([1, 2], 16, (x) => Promise.resolve(x + 1));
      expect(small).toEqual([2, 3]);
    });
  });

  describe('interleaveByKey (multi-user fairness)', () => {
    it('prevents a heavy user with many items from starving light users while preserving per-user FIFO', () => {
      const batch = [
        ...Array.from({ length: 10 }, (_, i) => ({ userId: 'heavy', seq: i })),
        { userId: 'light-1', seq: 0 },
        { userId: 'light-2', seq: 0 },
        { userId: 'light-3', seq: 0 },
      ];

      const ordered = interleaveByKey(batch, (item) => item.userId);

      // First 4 slots must serve 1 item from each of the 4 tenants (round-robin fairness).
      expect(ordered.slice(0, 4).map((x) => x.userId)).toEqual([
        'heavy',
        'light-1',
        'light-2',
        'light-3',
      ]);

      // Heavy user's own FIFO sequence remains strictly ordered 0..9.
      const heavySeqs = ordered.filter((x) => x.userId === 'heavy').map((x) => x.seq);
      expect(heavySeqs).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    });

    it('keeps null/empty tenant keys distinct instead of grouping unrelated shared jobs together', () => {
      const batch = [
        { userId: null, id: 't1' },
        { userId: 'u1', id: 'd1' },
        { userId: 'u1', id: 'd2' },
        { userId: null, id: 't2' },
      ];
      const ordered = interleaveByKey(batch, (item) => item.userId);
      expect(ordered).toHaveLength(4);
      expect(ordered.slice(0, 3).map((x) => x.id)).toEqual(['t1', 'd1', 't2']);
    });
  });

  describe('PerformanceMetricsCollector', () => {
    it('computes accurate p50/p95/p99 percentiles, throughput, rates, and runtime stats', () => {
      const collector = createPerformanceMetricsCollector({
        maxSamplesPerMetric: 200,
        enableEventLoopMonitor: true,
      });

      for (let i = 1; i <= 100; i += 1) {
        collector.recordPostReceived({
          receptionMs: i * 2,
          dbLookupMs: i,
          durableRecordMs: i,
        });
        collector.recordJobProcessed({
          queueWaitMs: i,
          workerProcessingMs: i * 3,
          retried: i <= 5,
        });
        collector.recordTranslationDuration(i * 4, i % 4 === 0);
        collector.recordDeliveryOutcome({
          succeeded: i <= 95,
          retried: false,
          deliveryDurationMs: i,
          endToEndDurationMs: i * 10,
        });
      }

      const snap = collector.getSnapshot();
      expect(snap.throughput.postsReceivedTotal).toBe(100);
      expect(snap.throughput.jobsProcessedTotal).toBe(100);
      expect(snap.throughput.postsReceivedPerMinute).toBeGreaterThan(0);

      expect(snap.latencies.dbLookup.count).toBe(100);
      expect(snap.latencies.dbLookup.minMs).toBe(1);
      expect(snap.latencies.dbLookup.p50Ms).toBe(50);
      expect(snap.latencies.dbLookup.p95Ms).toBe(95);
      expect(snap.latencies.dbLookup.p99Ms).toBe(99);
      expect(snap.latencies.dbLookup.maxMs).toBe(100);

      expect(snap.latencies.endToEnd.p95Ms).toBe(950);
      expect(snap.rates.totalDeliveryOutcomes).toBe(100);
      expect(snap.rates.successRate).toBe(0.95);
      expect(snap.rates.failureRate).toBe(0.05);
      expect(snap.rates.cacheHitRate).toBe(0.25);

      expect(snap.runtime.heapUsedMb).toBeGreaterThan(0);
      expect(snap.runtime.rssMb).toBeGreaterThan(0);

      collector.reset();
      const afterReset = collector.getSnapshot();
      expect(afterReset.throughput.postsReceivedTotal).toBe(0);
      expect(afterReset.latencies.endToEnd.count).toBe(0);

      collector.close();
    });

    it('enforces O(1) bounded memory via fixed-capacity ring buffers under high sample volume', () => {
      const collector = createPerformanceMetricsCollector({
        maxSamplesPerMetric: 64,
        rateWindowCapacity: 256,
        enableEventLoopMonitor: false,
      });

      for (let i = 0; i < 5_000; i += 1) {
        collector.recordDeliveryOutcome({
          succeeded: true,
          deliveryDurationMs: 50,
          endToEndDurationMs: 1_200,
        });
      }

      const snap = collector.getSnapshot();
      expect(snap.latencies.delivery.count).toBe(64);
      expect(snap.latencies.endToEnd.count).toBe(64);
      expect(snap.rates.totalDeliveryOutcomes).toBe(5_000);
      collector.close();
    });

    it('handles computeNearestRankPercentile edge cases cleanly', () => {
      expect(computeNearestRankPercentile([], 0.95)).toBe(0);
      expect(computeNearestRankPercentile([42], 0.99)).toBe(42);
      expect(computeNearestRankPercentile([10, 20, 30, 40], 0.5)).toBe(20);
      expect(computeNearestRankPercentile([10, 20, 30, 40], 0.95)).toBe(40);
    });
  });

  describe('Bounded in-memory structures (leak prevention)', () => {
    it('bounds TelegramRateLimiter local fallback maps under > 5,000 distinct channels', async () => {
      const logger = createLogger({ nodeEnv: 'test', level: 'silent' });
      const limiter = createTelegramRateLimiter({
        logger,
        perChatMinIntervalMs: 500,
      });

      for (let i = 0; i < 5_200; i += 1) {
        const res = await limiter.acquireChatSlot(String(-100_000_000 - i));
        expect(res.allowed).toBe(true);
      }

      // Most recent channel is still actively paced while older entries were pruned cleanly.
      const recentAgain = await limiter.acquireChatSlot(String(-100_000_000 - 5_199));
      expect(recentAgain.allowed).toBe(false);
      expect(recentAgain.reason).toBe('per_chat_pace');
    });

    it('bounds AlertMonitor in-memory delivery outcomes cleanly under 12,000 rapid events', async () => {
      const logger = createLogger({ nodeEnv: 'test', level: 'silent' });
      const monitor = createOperationalAlertMonitor({
        logger,
        checkDatabaseHealth: () => Promise.resolve(true),
        checkRedisHealth: () => Promise.resolve(true),
        getWorkerStats: () => [],
        getFailedJobBacklogCounts: () =>
          Promise.resolve({ unresolvedDeadLetters: 0, deadLetterOutboxEvents: 0 }),
      });

      for (let i = 0; i < 12_000; i += 1) {
        monitor.recordDeliveryOutcome(true);
      }

      const health = await monitor.evaluateOnce();
      expect(health.recentDeliveryTotal).toBe(10_000);
      expect(health.recentDeliveryFailureRate).toBe(0);
      await monitor.stop();
    });
  });
});
