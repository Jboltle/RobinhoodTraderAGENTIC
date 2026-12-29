import { spawnSync } from 'node:child_process';

import { describe, expect, it } from 'vitest';

const SCRIPT = new URL('../setPassword.ts', import.meta.url).pathname;

/** Runs the command with `input` piped in, against an address nothing listens on. */
const run = (args: string[], input = '') =>
  spawnSync(process.execPath, ['--import', 'tsx', SCRIPT, ...args], {
    input,
    encoding: 'utf8',
    env: { ...process.env, LLM_MODEL: 'unused', SUPABASE_DB_URL: 'postgresql://nobody@127.0.0.1:1/none' },
  });

describe('password:set', () => {
  it('takes one email and nothing after it, so a password never reaches shell history', () => {
    for (const args of [[], ['not-an-email'], ['user@example.com', 'hunter2-hunter2']]) {
      const { status, stdout, stderr } = run(args);
      expect(status).toBe(1);
      expect(stderr).toMatch(/usage/i);
      expect(stdout + stderr).not.toContain('hunter2');
    }
  });

  it('refuses a piped password, which would have been typed into a command line', () => {
    const { status, stdout, stderr } = run(['user@example.com'], 'hunter2-hunter2\nhunter2-hunter2\n');
    expect(status).toBe(1);
    expect(stderr).toMatch(/terminal/i);
    expect(stdout + stderr).not.toContain('hunter2');
  });
});
