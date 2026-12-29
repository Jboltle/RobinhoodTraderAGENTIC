import { config as loadDotenv } from 'dotenv';
import { defineConfig } from 'vitest/config';

// src/shared/config.ts fails fast at import when its required vars are unset,
// which breaks the whole suite on machines without a populated .env (fresh
// clone / CI). Load .env first so real values always win, then supply
// obviously-fake dummies ONLY for vars that are still missing.
loadDotenv({ path: new URL('../.env', import.meta.url) });

const dummyEnvForMissingRequiredVars: Record<string, string> = {
  LLM_MODEL: 'test-dummy-model',
};

export default defineConfig({
  test: {
    // The build compiles tests into dist/; Vitest 4 no longer skips it by default.
    exclude: ['**/node_modules/**', 'dist/**'],
    env: Object.fromEntries(
      Object.entries(dummyEnvForMissingRequiredVars).filter(
        ([name]) => !process.env[name]?.trim()
      )
    ),
  },
});
