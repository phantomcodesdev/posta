import { describe, expect, it, vi } from 'vitest';
import { createApplication } from '../src/app.js';
import type { LifecycleService } from '../src/types/index.js';
import { ConfigValidationError } from '../src/utils/errors.js';

const TEST_ENV: NodeJS.ProcessEnv = {
  NODE_ENV: 'test',
  PORT: '3000',
  DATABASE_URL: 'postgresql://user:pass@localhost:5432/posta',
  REDIS_URL: 'redis://localhost:6379',
  BOT_TOKEN: '123456789:ABCdefGHIjklMNOpqrSTUvwxYZ_012345',
};

describe('createApplication', () => {
  it('starts and stops cleanly with zero unfinished services registered', async () => {
    const app = createApplication({ envSource: TEST_ENV });

    expect(app.isRunning()).toBe(false);
    await app.start();
    expect(app.isRunning()).toBe(true);

    // Calling start again is a safe no-op.
    await app.start();
    expect(app.isRunning()).toBe(true);

    await app.stop('test-complete');
    expect(app.isRunning()).toBe(false);
  });

  it('starts services in registration order and stops them in reverse order', async () => {
    const events: string[] = [];

    const firstService: LifecycleService = {
      name: 'first',
      start: vi.fn(() => {
        events.push('start:first');
        return Promise.resolve();
      }),
      stop: vi.fn(() => {
        events.push('stop:first');
        return Promise.resolve();
      }),
    };

    const secondService: LifecycleService = {
      name: 'second',
      start: vi.fn(() => {
        events.push('start:second');
        return Promise.resolve();
      }),
      stop: vi.fn(() => {
        events.push('stop:second');
        return Promise.resolve();
      }),
    };

    const app = createApplication({
      envSource: TEST_ENV,
      services: [firstService, secondService],
    });

    await app.start();
    await app.stop('shutdown');

    expect(events).toEqual(['start:first', 'start:second', 'stop:second', 'stop:first']);
  });

  it('rolls back already started services if a subsequent service fails to start', async () => {
    const stopFirst = vi.fn(() => Promise.resolve());

    const firstService: LifecycleService = {
      name: 'first',
      start: vi.fn(() => Promise.resolve()),
      stop: stopFirst,
    };

    const failingService: LifecycleService = {
      name: 'failing',
      start: vi.fn(() => Promise.reject(new Error('connection refused'))),
      stop: vi.fn(() => Promise.resolve()),
    };

    const app = createApplication({
      envSource: TEST_ENV,
      services: [firstService, failingService],
    });

    await expect(app.start()).rejects.toThrow('connection refused');
    expect(app.isRunning()).toBe(false);
    expect(stopFirst).toHaveBeenCalledTimes(1);
  });

  it('throws ConfigValidationError immediately when environment is invalid', () => {
    expect(() =>
      createApplication({
        envSource: {
          NODE_ENV: 'development',
        },
      }),
    ).toThrow(ConfigValidationError);
  });
});
