import type { Logger } from 'pino';
import type { LifecycleService } from '../types/index.js';
import type { ManagedWorker, WorkerOperationalStats } from './worker-factory.js';

export interface WorkerRegistry extends LifecycleService {
  register<TData, TResult>(worker: ManagedWorker<TData, TResult>): void;
  list(): readonly string[];
  getStats(): readonly WorkerOperationalStats[];
}

export function createWorkerRegistry(logger: Logger): WorkerRegistry {
  const workers: ManagedWorker<unknown, unknown>[] = [];

  return {
    name: 'worker-registry',

    register<TData, TResult>(worker: ManagedWorker<TData, TResult>): void {
      workers.push(worker as ManagedWorker<unknown, unknown>);
    },

    list(): readonly string[] {
      return workers.map((worker) => worker.name);
    },

    getStats(): readonly WorkerOperationalStats[] {
      return workers.map((worker) => worker.getStats());
    },

    async start(): Promise<void> {
      await Promise.all(workers.map((worker) => worker.start()));
      logger.info(
        { component: 'worker-registry', workers: workers.map((worker) => worker.name) },
        'All registered workers started',
      );
    },

    async stop(): Promise<void> {
      logger.info(
        { component: 'worker-registry', workerCount: workers.length },
        'Stopping all registered workers gracefully',
      );
      const results = await Promise.allSettled(workers.map((worker) => worker.stop()));
      for (const result of results) {
        if (result.status === 'rejected') {
          logger.error(
            { component: 'worker-registry', err: result.reason },
            'Error encountered while stopping a worker',
          );
        }
      }
    },
  };
}

export {
  createManagedWorker,
  type CreateManagedWorkerOptions,
  type ManagedJobProcessor,
  type ManagedWorker,
  type TerminalJobFailureInfo,
  type WorkerOperationalStats,
} from './worker-factory.js';
