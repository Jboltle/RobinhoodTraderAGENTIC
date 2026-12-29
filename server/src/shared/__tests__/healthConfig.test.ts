/** The ingest health alert variables, which config.ts reads once at import. */
import { afterEach, describe, expect, it, vi } from 'vitest';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

async function loadConfig(env: Record<string, string>) {
  vi.resetModules();
  for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
  return (await import('../config.js')).config;
}

const minutes = (count: number): number => count * 60 * 1000;

describe('ingest health config', () => {
  it('treats blank values as unset', async () => {
    const config = await loadConfig({
      HEALTHCHECKS_INGEST_URL: '',
      HEALTHCHECKS_WORKER_URL: ' ',
      INGEST_STALE_AFTER_MINUTES: '',
    });
    expect(config.healthchecksIngestUrl).toBeNull();
    expect(config.healthchecksWorkerUrl).toBeNull();
    expect(config.ingestStaleAfterMs).toBe(minutes(60));
  });

  it('reads the values', async () => {
    const config = await loadConfig({
      HEALTHCHECKS_INGEST_URL: 'https://hc-ping.com/a',
      INGEST_STALE_AFTER_MINUTES: '90',
    });
    expect(config.healthchecksIngestUrl).toBe('https://hc-ping.com/a');
    expect(config.ingestStaleAfterMs).toBe(minutes(90));
  });

  it.each(['0', '-5', 'soon', '390'])('refuses a %s minute window, which could never alert usefully', async (value) => {
    await expect(loadConfig({ INGEST_STALE_AFTER_MINUTES: value })).rejects.toThrow(
      'INGEST_STALE_AFTER_MINUTES'
    );
  });

  it('refuses a malformed ping URL without repeating it', async () => {
    const error = await loadConfig({ HEALTHCHECKS_INGEST_URL: 'secret-uuid' }).catch((err: Error) => err);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain('HEALTHCHECKS_INGEST_URL');
    expect((error as Error).message).not.toContain('secret-uuid');
  });
});
