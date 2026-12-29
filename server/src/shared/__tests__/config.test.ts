import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const REQUIRED_BY_TRADER = { SUPABASE_DB_URL: 'postgres://example', RH_TOKENS_VAULT_KEY: 'key', JEV_API_KEY: 'key' };

describe('LLM_MODEL', () => {
  beforeEach(() => {
    vi.resetModules();
    for (const [name, value] of Object.entries(REQUIRED_BY_TRADER)) vi.stubEnv(name, value);
    vi.stubEnv('LLM_MODEL', '');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('is not needed to load the config, which the RelayDesk worker also does', async () => {
    await expect(import('../config.js')).resolves.toBeDefined();
  });

  it('is still needed to start the trader and to use the model', async () => {
    const { assertConfigValid, config } = await import('../config.js');

    expect(assertConfigValid).toThrow('LLM_MODEL');
    expect(() => config.llmModel).toThrow('LLM_MODEL is required');
  });

  it('is all the trader still lacked here', async () => {
    vi.stubEnv('LLM_MODEL', 'test-model');
    const { assertConfigValid, config } = await import('../config.js');

    expect(assertConfigValid).not.toThrow();
    expect(config.llmModel).toBe('test-model');
  });
});
