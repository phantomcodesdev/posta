import { randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, readdir, stat, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Logger } from 'pino';
import type { Telegram } from 'telegraf';
import { sanitizeErrorForLog } from '../utils/redact.js';
import {
  TelegramInvalidContentError,
  TelegramMediaTooLargeError,
  TelegramTransientNetworkError,
} from './delivery-errors.js';

export const TELEGRAM_BOT_API_MAX_DOWNLOAD_BYTES = 20 * 1024 * 1024; // 20 MB standard Bot API limit
export const TELEGRAM_BOT_API_MAX_UPLOAD_BYTES = 50 * 1024 * 1024; // 50 MB standard Bot API limit
const DEFAULT_TEMP_TTL_MS = 10 * 60 * 1_000; // 10 minutes
const DEFAULT_DOWNLOAD_TIMEOUT_MS = 30_000;

export interface TempMediaFileHandle {
  readonly filePath: string;
  readonly fileName: string;
  readonly byteSize: number;
}

export interface DownloadTelegramFileParams {
  readonly telegram: Telegram;
  readonly fileId: string;
  readonly fileName?: string;
  readonly expectedFileSize?: number;
  readonly timeoutMs?: number;
}

export interface TempMediaManager {
  readonly rootDir: string;
  readonly maxDownloadBytes: number;
  readonly maxUploadBytes: number;
  withDownloadedTelegramFile<T>(
    params: DownloadTelegramFileParams,
    fn: (file: TempMediaFileHandle) => Promise<T>,
  ): Promise<T>;
  sweepStaleFiles(maxAgeMs?: number): Promise<number>;
}

export interface CreateTempMediaManagerOptions {
  readonly logger: Logger;
  readonly rootDir?: string;
  readonly maxDownloadBytes?: number;
  readonly maxUploadBytes?: number;
  readonly tempTtlMs?: number;
  readonly fetchImpl?: typeof fetch;
}

/**
 * Sanitizes an incoming Telegram filename so it can never escape the temporary directory
 * while still preserving the human-readable filename and extension when re-uploading.
 */
export function sanitizeMediaFileName(
  rawFileName: string | undefined,
  fallback = 'media.bin',
): string {
  if (!rawFileName || rawFileName.trim().length === 0) {
    return fallback;
  }

  const baseName = path.basename(rawFileName.replaceAll('\\', '/'));
  const cleaned = baseName
    .replace(/[^A-Za-z0-9._ -]/g, '_')
    .trim()
    .slice(0, 120);

  if (!cleaned || cleaned === '.' || cleaned === '..') {
    return fallback;
  }

  return cleaned;
}

/**
 * Safe, bounded temporary media storage for rare cases where Telegram `file_id` reuse is not
 * possible and a media file must be downloaded and re-uploaded.
 *
 * Guarantees:
 * - Enforces byte-size caps BEFORE and DURING streaming so oversized files never exhaust disk/RAM.
 * - Isolates temp files in a dedicated 0o700 directory with collision-free random prefixes.
 * - Unlinks every temporary file unconditionally inside `finally` blocks.
 * - Sweeps stale leftover files on startup/shutdown so no temporary media persists indefinitely.
 */
export function createTempMediaManager(options: CreateTempMediaManagerOptions): TempMediaManager {
  const { logger } = options;
  const rootDir = options.rootDir ?? path.join(tmpdir(), 'posta-media-tmp');
  const maxDownloadBytes = Math.max(
    1_024,
    options.maxDownloadBytes ?? TELEGRAM_BOT_API_MAX_DOWNLOAD_BYTES,
  );
  const maxUploadBytes = Math.max(
    1_024,
    options.maxUploadBytes ?? TELEGRAM_BOT_API_MAX_UPLOAD_BYTES,
  );
  const defaultTempTtlMs = Math.max(10_000, options.tempTtlMs ?? DEFAULT_TEMP_TTL_MS);
  const fetchImpl = options.fetchImpl ?? fetch;

  const ensureRootDir = async (): Promise<void> => {
    await mkdir(rootDir, { recursive: true, mode: 0o700 });
  };

  const safeUnlink = async (filePath: string): Promise<void> => {
    try {
      await unlink(filePath);
    } catch (error) {
      const code =
        error && typeof error === 'object' && 'code' in error ? String(error.code) : undefined;
      if (code !== 'ENOENT') {
        logger.warn(
          { component: 'temp-media-manager', err: sanitizeErrorForLog(error) },
          'Failed to unlink temporary media file',
        );
      }
    }
  };

  return {
    rootDir,
    maxDownloadBytes,
    maxUploadBytes,

    async withDownloadedTelegramFile<T>(
      params: DownloadTelegramFileParams,
      fn: (file: TempMediaFileHandle) => Promise<T>,
    ): Promise<T> {
      const effectiveLimit = Math.min(maxDownloadBytes, maxUploadBytes);
      if (params.expectedFileSize !== undefined && params.expectedFileSize > effectiveLimit) {
        throw new TelegramMediaTooLargeError(
          `File size ${params.expectedFileSize} bytes exceeds Bot API re-upload limit (${effectiveLimit} bytes)`,
        );
      }

      const fileInfo = await params.telegram.getFile(params.fileId);
      if (fileInfo.file_size !== undefined && fileInfo.file_size > effectiveLimit) {
        throw new TelegramMediaTooLargeError(
          `Telegram file size ${fileInfo.file_size} bytes exceeds Bot API re-upload limit (${effectiveLimit} bytes)`,
        );
      }

      if (!fileInfo.file_path) {
        throw new TelegramInvalidContentError(
          'Telegram getFile did not return a downloadable file_path',
        );
      }

      const fileLink = await params.telegram.getFileLink(fileInfo);
      if (fileLink.protocol !== 'https:' && fileLink.protocol !== 'http:') {
        throw new TelegramInvalidContentError(
          `Refused non-HTTP(S) media download protocol "${fileLink.protocol}"`,
        );
      }

      const safeName = sanitizeMediaFileName(params.fileName ?? path.basename(fileInfo.file_path));
      await ensureRootDir();
      const resolvedRoot = path.resolve(rootDir);
      const tempPath = path.resolve(resolvedRoot, `${randomUUID()}-${safeName}`);
      if (!tempPath.startsWith(`${resolvedRoot}${path.sep}`)) {
        throw new TelegramInvalidContentError('Resolved temporary media path escaped sandbox root');
      }

      const controller = new AbortController();
      const timeoutMs = Math.max(1_000, params.timeoutMs ?? DEFAULT_DOWNLOAD_TIMEOUT_MS);
      const timer = setTimeout(() => {
        controller.abort();
      }, timeoutMs);
      timer.unref();

      let byteSize = 0;

      try {
        const response = await fetchImpl(fileLink.toString(), { signal: controller.signal });
        if (!response.ok || !response.body) {
          throw new TelegramTransientNetworkError(
            `Failed to download Telegram media file (HTTP ${response.status})`,
          );
        }

        const contentLengthHeader = response.headers.get('content-length');
        if (contentLengthHeader) {
          const parsedLength = Number(contentLengthHeader);
          if (Number.isFinite(parsedLength) && parsedLength > effectiveLimit) {
            throw new TelegramMediaTooLargeError(
              `Remote media Content-Length ${parsedLength} bytes exceeds limit (${effectiveLimit} bytes)`,
            );
          }
        }

        const writer = createWriteStream(tempPath, { flags: 'wx', mode: 0o600 });
        const reader = response.body.getReader();

        try {
          for (;;) {
            const chunk = (await reader.read()) as {
              readonly done: boolean;
              readonly value?: Uint8Array;
            };
            if (chunk.done) {
              break;
            }
            if (chunk.value) {
              const value = chunk.value;
              byteSize += value.byteLength;
              if (byteSize > effectiveLimit) {
                controller.abort();
                throw new TelegramMediaTooLargeError(
                  `Streamed media exceeded limit (${effectiveLimit} bytes)`,
                );
              }
              await new Promise<void>((resolve, reject) => {
                writer.write(value, (err) => {
                  if (err) {
                    reject(err);
                  } else {
                    resolve();
                  }
                });
              });
            }
          }

          await new Promise<void>((resolve, reject) => {
            writer.end((err?: Error | null) => {
              if (err) {
                reject(err);
              } else {
                resolve();
              }
            });
          });
        } catch (streamError) {
          writer.destroy();
          throw streamError;
        } finally {
          reader.releaseLock();
        }

        clearTimeout(timer);
        return await fn({
          filePath: tempPath,
          fileName: safeName,
          byteSize,
        });
      } finally {
        clearTimeout(timer);
        await safeUnlink(tempPath);
      }
    },

    async sweepStaleFiles(maxAgeMs = defaultTempTtlMs): Promise<number> {
      let entries: string[];
      try {
        entries = await readdir(rootDir);
      } catch (error) {
        const code =
          error && typeof error === 'object' && 'code' in error ? String(error.code) : undefined;
        if (code === 'ENOENT') {
          return 0;
        }
        throw error;
      }

      const cutoff = Date.now() - Math.max(0, maxAgeMs);
      let removed = 0;

      for (const entry of entries) {
        const fullPath = path.join(rootDir, entry);
        try {
          const info = await stat(fullPath);
          if (info.isFile() && info.mtimeMs <= cutoff) {
            await safeUnlink(fullPath);
            removed += 1;
          }
        } catch {
          // Entry may have been removed concurrently by an active worker.
        }
      }

      if (removed > 0) {
        logger.info(
          { component: 'temp-media-manager', removed },
          'Swept stale temporary media files',
        );
      }

      return removed;
    },
  };
}
