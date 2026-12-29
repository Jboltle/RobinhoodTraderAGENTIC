/**
 * The auth gate.
 *
 * Every /api route in this list answered an anonymous request before the
 * multi-tenant refactor. Each one must now 401 without a live session token,
 * while /health and the sign-in route stay open.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { hashPassword } from '../credentials.js';
import { MAX_ATTEMPTS_PER_ADDRESS } from '../signInLimiter.js';
import { firstAccountId } from './fakeDb.js';
import { makeHarness, type Harness } from './harness.js';

const USER = { id: 'user-1', email: 'user@example.com' };
const TOKEN = 'a-valid-token';

/** Routes that answered an unauthenticated request before this refactor. */
const PREVIOUSLY_OPEN_ROUTES = [
  { method: 'GET' as const, url: '/api/decisions' },
  { method: 'GET' as const, url: '/api/callouts' },
  { method: 'GET' as const, url: '/api/settings' },
  { method: 'GET' as const, url: '/api/portfolio' },
  { method: 'GET' as const, url: '/api/trades/performance' },
  { method: 'GET' as const, url: '/api/stream' },
  { method: 'GET' as const, url: '/api/broker/status' },
];

let harness: Harness;

beforeEach(() => {
  harness = makeHarness();
  harness.db.addUser(USER, TOKEN);
});

describe('unauthenticated /api requests are rejected', () => {
  for (const route of PREVIOUSLY_OPEN_ROUTES) {
    it(`${route.method} ${route.url} 401s with no token`, async () => {
      const response = await harness.app.inject(route);
      expect(response.statusCode).toBe(401);
      expect(response.json()).toMatchObject({ error: 'missing bearer token' });
    });

    it(`${route.method} ${route.url} 401s with a forged token`, async () => {
      const response = await harness.as('not-a-real-token', route);
      expect(response.statusCode).toBe(401);
      expect(response.json()).toMatchObject({ error: 'invalid or expired token' });
    });
  }

  it('PUT /api/settings 401s and does not write', async () => {
    const response = await harness.app.inject({
      method: 'PUT',
      url: '/api/settings',
      headers: { 'content-type': 'application/json' },
      payload: JSON.stringify({ maxTradesPerDay: 99 }),
    });
    expect(response.statusCode).toBe(401);
    expect((await harness.db.getSettings(firstAccountId(USER.id))).maxTradesPerDay).toBe(10);
  });

  it('a valid token gets through to the same route', async () => {
    const response = await harness.as(TOKEN, { method: 'GET', url: '/api/settings' });
    expect(response.statusCode).toBe(200);
  });

  it('an Authorization header that is not a bearer token is rejected', async () => {
    const response = await harness.app.inject({
      method: 'GET',
      url: '/api/settings',
      headers: { authorization: TOKEN },
    });
    expect(response.statusCode).toBe(401);
  });
});

describe('routes that must stay open', () => {
  it('GET /health needs no token', async () => {
    const response = await harness.app.inject({ method: 'GET', url: '/health' });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ ok: true });
  });

});

const PASSWORD = 'correct horse battery';
const WRONG_PASSWORD = 'incorrect horse battery';
/** No scrypt check finishes this fast, and a reply that skipped it always does. */
const FASTEST_PASSWORD_CHECK_MS = 20;

let passwordHash: string;
beforeAll(async () => {
  passwordHash = await hashPassword(PASSWORD);
});

const signIn = (body: Record<string, unknown>, headers: Record<string, string> = {}) =>
  harness.app.inject({
    method: 'POST',
    url: '/api/auth/login',
    headers: { 'content-type': 'application/json', ...headers },
    payload: JSON.stringify(body),
  });

const settingsStatus = async (token: string): Promise<number> =>
  (await harness.as(token, { method: 'GET', url: '/api/settings' })).statusCode;

describe('POST /api/auth/login', () => {
  beforeEach(() => harness.db.setPassword(USER.id, passwordHash));

  it('trades an email and its password for a working token', async () => {
    const response = await signIn({ email: 'User@Example.com', password: PASSWORD });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ email: USER.email });
    expect(await settingsStatus(response.json().token)).toBe(200);
  });

  it('answers a wrong password, no password set, an invite and a stranger alike, after the same work', async () => {
    harness.db.addUser({ id: 'user-2', email: 'no-password@example.com' }, 'another-token');
    harness.db.allowEmail('invited@example.com');
    const createSession = vi.spyOn(harness.db, 'createSession');

    const replies = [];
    for (const email of [USER.email, 'no-password@example.com', 'invited@example.com', 'stranger@example.com']) {
      const startedAt = performance.now();
      const response = await signIn({ email, password: WRONG_PASSWORD });
      expect(performance.now() - startedAt).toBeGreaterThan(FASTEST_PASSWORD_CHECK_MS);
      replies.push({ status: response.statusCode, body: response.body });
    }

    expect(replies[0]).toMatchObject({ status: 401 });
    expect(new Set(replies.map((reply) => JSON.stringify(reply))).size).toBe(1);
    expect(createSession).not.toHaveBeenCalled();
    // Typing an invited email neither creates its user nor chooses its password.
    expect(await harness.db.findUserByEmail('invited@example.com')).toBeNull();
  });

  it('refuses the email alone, and tells a page from before the change to reload', async () => {
    const response = await signIn({ email: USER.email });
    expect(response.statusCode).toBe(400);
    expect(response.json().error).toMatch(/reload/i);
  });

  it('rejects a body without a valid email', async () => {
    expect((await signIn({ password: PASSWORD })).statusCode).toBe(400);
    expect((await signIn({ email: 'not-an-email', password: PASSWORD })).statusCode).toBe(400);
  });

  it('setting a new password ends every session and retires the old password', async () => {
    const first = (await signIn({ email: USER.email, password: PASSWORD })).json().token;
    const second = (await signIn({ email: USER.email, password: PASSWORD })).json().token;

    await harness.db.setPassword(USER.id, await hashPassword('a different password'));

    expect(await settingsStatus(first)).toBe(401);
    expect(await settingsStatus(second)).toBe(401);
    expect((await signIn({ email: USER.email, password: PASSWORD })).statusCode).toBe(401);
    expect((await signIn({ email: USER.email, password: 'a different password' })).statusCode).toBe(200);
  });

  it('a password reset while the old one is being checked leaves no session behind', async () => {
    const newHash = await hashPassword('a different password');
    const createSession = harness.db.createSession.bind(harness.db);
    vi.spyOn(harness.db, 'createSession').mockImplementation(async (...args) => {
      await harness.db.setPassword(USER.id, newHash);
      return createSession(...args);
    });

    const response = await signIn({ email: USER.email, password: PASSWORD });
    expect(response.statusCode).toBe(503);
    expect(response.json()).not.toHaveProperty('token');
  });

  it('says nothing about the database when it cannot be read', async () => {
    vi.spyOn(harness.db, 'findPassword').mockRejectedValue(new Error('Failed query: select secret'));
    const response = await signIn({ email: USER.email, password: PASSWORD });
    expect(response.statusCode).toBe(503);
    expect(response.body).not.toContain('select');
  });

  it("stops one address guessing, by the proxy's header, without stopping the user elsewhere", async () => {
    const guess = (index: number) =>
      signIn(
        { email: USER.email, password: WRONG_PASSWORD },
        // The forwarded list is not what is counted, so varying it gains nothing.
        { 'x-real-ip': '203.0.113.7', 'x-forwarded-for': `198.51.100.${index}` }
      );
    for (let index = 0; index < MAX_ATTEMPTS_PER_ADDRESS; index++) {
      expect((await guess(index)).statusCode).toBe(401);
    }
    const limited = await signIn({ email: USER.email, password: PASSWORD }, { 'x-real-ip': '203.0.113.7' });
    expect(limited.statusCode).toBe(429);
    expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);

    const elsewhere = await signIn({ email: USER.email, password: PASSWORD }, { 'x-real-ip': '203.0.113.8' });
    expect(elsewhere.statusCode).toBe(200);
  }, 20_000);
});

describe('POST /api/auth/logout', () => {
  it('makes that token stop working', async () => {
    await harness.db.setPassword(USER.id, passwordHash);
    const token = (await signIn({ email: USER.email, password: PASSWORD })).json().token;
    const loggedOut = await harness.as(token, { method: 'POST', url: '/api/auth/logout' });
    expect(loggedOut.statusCode).toBe(200);
    expect(await settingsStatus(token)).toBe(401);
  });
});
