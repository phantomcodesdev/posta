import { Writable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { createLogger } from '../../src/config/logger.js';

describe('createLogger', () => {
  it('writes structured JSON logs and redacts sensitive fields', () => {
    const chunks: string[] = [];
    const destination = new Writable({
      write(chunk, _encoding, callback) {
        chunks.push(String(chunk));
        callback();
      },
    });

    const logger = createLogger({
      nodeEnv: 'production',
      level: 'info',
      service: 'posta-test',
      destination,
    });

    logger.info(
      {
        botToken: '123456789:SECRET_BOT_TOKEN_VALUE',
        DATABASE_URL: 'postgresql://user:secret@host/db',
        nested: {
          apiKey: 'secret-api-key',
          password: 'secret-password',
        },
        safeField: 'visible-value',
      },
      'Logger redaction check',
    );

    expect(chunks.length).toBeGreaterThan(0);
    const output = chunks.join('');
    const parsed = JSON.parse(output) as Record<string, unknown>;

    expect(parsed['msg']).toBe('Logger redaction check');
    expect(parsed['service']).toBe('posta-test');
    expect(parsed['safeField']).toBe('visible-value');
    expect(parsed['botToken']).toBe('[REDACTED]');
    expect(parsed['DATABASE_URL']).toBe('[REDACTED]');
    expect(output).not.toContain('SECRET_BOT_TOKEN_VALUE');
    expect(output).not.toContain('secret-api-key');
    expect(output).not.toContain('secret-password');
  });
});
