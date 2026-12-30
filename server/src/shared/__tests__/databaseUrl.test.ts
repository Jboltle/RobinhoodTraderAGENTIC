import { afterEach, describe, expect, it, vi } from 'vitest';

describe('database URL from env', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it('prefers DATABASE_URL over legacy SUPABASE_DB_URL', async () => {
    vi.stubEnv('DATABASE_URL', 'postgresql://primary/db');
    vi.stubEnv('SUPABASE_DB_URL', 'postgresql://legacy/db');
    vi.stubEnv('LLM_MODEL', 'unused');
    vi.stubEnv('RH_TOKENS_VAULT_KEY', 'vault-key');
    const { config } = await import('../config.js');
    expect(config.supabaseDbUrl).toBe('postgresql://primary/db');
  });

  it('falls back to SUPABASE_DB_URL when DATABASE_URL is unset', async () => {
    vi.stubEnv('DATABASE_URL', '');
    vi.stubEnv('SUPABASE_DB_URL', 'postgresql://legacy/db');
    vi.stubEnv('LLM_MODEL', 'unused');
    vi.stubEnv('RH_TOKENS_VAULT_KEY', 'vault-key');
    const { config } = await import('../config.js');
    expect(config.supabaseDbUrl).toBe('postgresql://legacy/db');
  });

  it('reports DATABASE_URL in assertConfigValid when neither is set', async () => {
    vi.stubEnv('DATABASE_URL', '');
    vi.stubEnv('SUPABASE_DB_URL', '');
    vi.stubEnv('LLM_MODEL', 'unused');
    vi.stubEnv('RH_TOKENS_VAULT_KEY', 'vault-key');
    const { assertConfigValid } = await import('../config.js');
    expect(() => assertConfigValid()).toThrow(/DATABASE_URL/);
  });
});