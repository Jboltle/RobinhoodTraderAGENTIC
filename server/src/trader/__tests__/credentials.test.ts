import { describe, expect, it } from 'vitest';

import {
  MIN_PASSWORD_LENGTH,
  hashPassword,
  hashSessionToken,
  newSessionToken,
  passwordProblem,
  verifyPassword,
} from '../credentials.js';

describe('session tokens', () => {
  it('are unique, and stored as a stable hash that is not the token', () => {
    const token = newSessionToken();
    expect(newSessionToken()).not.toBe(token);
    expect(hashSessionToken(token)).toBe(hashSessionToken(token));
    expect(hashSessionToken(token)).not.toBe(token);
  });
});

describe('passwords', () => {
  it('are stored salted, never as typed, and verify only themselves', async () => {
    const [first, second] = await Promise.all([hashPassword('correct horse battery'), hashPassword('correct horse battery')]);
    expect(first).not.toBe(second);
    expect(first).not.toContain('correct');
    expect(await verifyPassword('correct horse battery', first)).toBe(true);
    expect(await verifyPassword('correct horse battery', second)).toBe(true);
    expect(await verifyPassword('correct horse batterY', first)).toBe(false);
  });

  it('match however the keyboard composed an accent', async () => {
    const hash = await hashPassword('caf\u00e9 au lait, please');
    expect(await verifyPassword('cafe\u0301 au lait, please', hash)).toBe(true);
  });

  it('nothing verifies when the user has none', async () => {
    expect(await verifyPassword('', null)).toBe(false);
    expect(await verifyPassword('correct horse battery', null)).toBe(false);
  });

  it('too many waiting checks are refused rather than queued without end', async () => {
    const checks = await Promise.allSettled(Array.from({ length: 40 }, () => verifyPassword('x', null)));
    expect(checks.some((check) => check.status === 'rejected')).toBe(true);
    expect(await verifyPassword('x', null)).toBe(false);
  }, 20_000);

  it('must be long enough', () => {
    expect(passwordProblem('x'.repeat(MIN_PASSWORD_LENGTH - 1))).toMatch(/at least/);
    expect(passwordProblem('x'.repeat(MIN_PASSWORD_LENGTH))).toBeNull();
    expect(passwordProblem('x'.repeat(10_000))).toMatch(/at most/);
  });
});
