import dotenv from 'dotenv';
import { createRuntimeApplication, type RuntimeApplication } from './app.js';
import type { ProcessRole } from './config/env.js';
import { AppError, ConfigValidationError } from './utils/errors.js';
import { redactSecrets, sanitizeErrorForLog } from './utils/redact.js';

const SHUTDOWN_SIGNALS: readonly NodeJS.Signals[] = ['SIGINT', 'SIGTERM'];
const SHUTDOWN_HARD_TIMEOUT_MS = 25_000;

function writeFatalFallback(message: string): void {
  process.stderr.write(`${redactSecrets(message)}\n`);
}

function formatFatalError(error: unknown): string {
  if (error instanceof ConfigValidationError) {
    const details = error.issues.map((issue) => `  - ${issue.field}: ${issue.message}`).join('\n');
    return `[FATAL] ${error.code}\n${details}`;
  }

  if (error instanceof AppError) {
    return `[FATAL] ${error.code}: ${redactSecrets(error.message)}`;
  }

  if (error instanceof Error) {
    return `[FATAL] ${error.name}: ${redactSecrets(error.message)}`;
  }

  return '[FATAL] Unknown startup error';
}

export interface StartRuntimeProcessOptions {
  readonly defaultRole?: ProcessRole;
}

export async function startRuntimeProcess(options: StartRuntimeProcessOptions = {}): Promise<void> {
  dotenv.config({ quiet: true });

  let shuttingDown = false;
  let app: RuntimeApplication | undefined;
  const signalHandlers = new Map<NodeJS.Signals, () => void>();

  const removeSignalHandlers = (): void => {
    for (const [signal, handler] of signalHandlers) {
      process.off(signal, handler);
    }
    signalHandlers.clear();
  };

  const shutdown = async (reason: string, exitCode: number): Promise<void> => {
    if (shuttingDown) {
      app?.logger.warn({ reason }, 'Shutdown already in progress; ignoring duplicate signal');
      return;
    }
    shuttingDown = true;

    const forceExitTimer = setTimeout(() => {
      writeFatalFallback(
        `Graceful shutdown exceeded ${SHUTDOWN_HARD_TIMEOUT_MS}ms (${reason}); forcing process exit`,
      );
      process.exit(1);
    }, SHUTDOWN_HARD_TIMEOUT_MS);
    forceExitTimer.unref();

    try {
      if (app) {
        await app.stop(reason);
      }
    } catch (error) {
      app?.logger.fatal(
        { err: sanitizeErrorForLog(error), reason },
        'Shutdown encountered an unexpected error',
      );
      exitCode = 1;
    } finally {
      clearTimeout(forceExitTimer);
      removeSignalHandlers();
      process.exitCode = exitCode;
    }
  };

  try {
    const envSource: NodeJS.ProcessEnv =
      options.defaultRole && !process.env['PROCESS_ROLE']
        ? { ...process.env, PROCESS_ROLE: options.defaultRole }
        : process.env;

    app = createRuntimeApplication({
      envSource,
      loadDotenv: false,
      onBotPollingError: (error) => {
        app?.logger.fatal(
          { err: sanitizeErrorForLog(error) },
          'Fatal Telegram polling error; initiating shutdown',
        );
        void shutdown('telegramPollingError', 1);
      },
    });
  } catch (error) {
    writeFatalFallback(formatFatalError(error));
    process.exitCode = 1;
    return;
  }

  const runtimeApp = app;

  for (const signal of SHUTDOWN_SIGNALS) {
    const handler = (): void => {
      void shutdown(signal, 0);
    };
    signalHandlers.set(signal, handler);
    process.on(signal, handler);
  }

  process.once('uncaughtException', (error: Error) => {
    runtimeApp.logger.fatal(
      { err: sanitizeErrorForLog(error) },
      'Uncaught exception; initiating shutdown',
    );
    void shutdown('uncaughtException', 1);
  });

  process.once('unhandledRejection', (reason: unknown) => {
    runtimeApp.logger.fatal(
      { err: sanitizeErrorForLog(reason) },
      'Unhandled promise rejection; initiating shutdown',
    );
    void shutdown('unhandledRejection', 1);
  });

  try {
    await runtimeApp.start();
  } catch (error) {
    runtimeApp.logger.fatal({ err: sanitizeErrorForLog(error) }, 'Failed to start application');
    await shutdown('startupFailure', 1);
  }
}
