/** A refreshed login is saved without holding up the broker call that refreshed it, and is never lost. */
import { describe, expect, it, vi } from 'vitest';

import { createLoginSaver } from '../loginSaver.js';
import { SupabaseOAuthProvider } from '../oauthProvider.js';
import type { BrokerTokenStore, PersistedState } from '../types.js';

const ACCOUNT = 'account-1';
const tokens = (name: string) => ({ access_token: name, refresh_token: `${name}-refresh`, token_type: 'Bearer' });
const AUTHORIZE_URL = new URL('https://broker.example.test/authorize');

/** One row, as the accounts table keeps it: `null` is disconnected. */
function store(initial: string | null = 'old') {
  const row = { login: (initial === null ? null : { tokens: tokens(initial) }) as PersistedState | null };
  const db = {
    getBrokerTokens: vi.fn(async () => row.login),
    saveBrokerTokens: vi.fn(async (_id: string, state: PersistedState) => {
      row.login = state;
    }),
    saveRefreshedLogin: vi.fn(async (_id: string, state: PersistedState) => {
      if (row.login === null) return false;
      row.login = state;
      return true;
    }),
  } satisfies BrokerTokenStore;
  const logins = createLoginSaver(db, { retryDelaysMs: [0] });
  const open = () =>
    new SupabaseOAuthProvider({
      accountId: ACCOUNT, logins, clientName: 'test', redirectUri: 'http://127.0.0.1/callback', onAuthorizationUrl: () => {},
    });
  return { row, db, logins, open, savedToken: () => row.login?.tokens?.access_token };
}

/** The row stays locked until `release`. */
function lockRow(db: ReturnType<typeof store>['db'], method: 'saveRefreshedLogin' | 'saveBrokerTokens') {
  let release = (): void => undefined;
  const locked = new Promise<void>((resolve) => {
    release = resolve;
  });
  const save = db[method].getMockImplementation()! as (id: string, state: PersistedState) => Promise<never>;
  db[method].mockImplementationOnce(async (id: string, state: PersistedState) => {
    await locked;
    return save(id, state);
  });
  return { release };
}

describe('a refreshed login', () => {
  it('is used at once, and by a session opened meanwhile, while the row is locked', async () => {
    const { db, logins, open, savedToken } = store();
    const { release } = lockRow(db, 'saveRefreshedLogin');
    const provider = open();

    await provider.saveTokens(tokens('new'));

    expect(await provider.tokens()).toEqual(tokens('new'));
    expect(await open().tokens()).toEqual(tokens('new'));
    expect(savedToken()).toBe('old');

    release();
    await logins.flush();
    expect(savedToken()).toBe('new');
  });

  it('is tried again until it is saved', async () => {
    const { db, logins, open, savedToken } = store();
    db.saveRefreshedLogin.mockRejectedValueOnce(new Error('connection lost')).mockRejectedValueOnce(new Error('locked'));

    await open().saveTokens(tokens('new'));
    await logins.flush();

    expect(db.saveRefreshedLogin).toHaveBeenCalledTimes(3);
    expect(savedToken()).toBe('new');
  });

  it('that is replaced while it is being saved: the newest one ends up stored', async () => {
    const { db, logins, open, savedToken } = store();
    const { release } = lockRow(db, 'saveRefreshedLogin');
    const provider = open();

    await provider.saveTokens(tokens('second'));
    await provider.saveTokens(tokens('third'));
    release();
    await logins.flush();

    expect(savedToken()).toBe('third');
  });

  it('is saved when it arrives right as the last save ends', async () => {
    const { db, logins, open, savedToken } = store();
    const provider = open();
    const saved = db.saveRefreshedLogin.getMockImplementation()!;
    let steps = 0;
    for (let gap = 0; gap < 12; gap += 1) {
      db.saveRefreshedLogin.mockImplementation(async (id, state) => {
        const result = await saved(id, state);
        const waitThenSave = async (): Promise<void> => {
          for (let i = 0; i < gap; i += 1) await Promise.resolve();
          await provider.saveTokens(tokens(`late-${gap}`));
        };
        if (state.tokens?.access_token === `first-${gap}`) void waitThenSave();
        return result;
      });
      await provider.saveTokens(tokens(`first-${gap}`));
      await new Promise((resolve) => setTimeout(resolve, 5));
      await logins.flush();
      expect(savedToken()).toBe(`late-${gap}`);
      steps += 1;
    }
    expect(steps).toBe(12);
  });

  it('does not connect an account the user disconnected meanwhile', async () => {
    const { row, logins, open } = store();
    const provider = open();
    await provider.tokens();
    row.login = null;

    await provider.saveTokens(tokens('new'));
    expect(await open().tokens()).toBeUndefined();
    await logins.flush();

    expect(row.login).toBeNull();
  });

  it('of one account does not wait for another one that is stuck', async () => {
    const { db, logins, open } = store();
    lockRow(db, 'saveRefreshedLogin');
    await open().saveTokens(tokens('stuck'));

    logins.saveSoon('account-2', { tokens: tokens('other') }, 0);

    await vi.waitFor(() => expect(db.saveRefreshedLogin).toHaveBeenCalledWith('account-2', { tokens: tokens('other') }));
  });
});

describe('a login the user has just completed', () => {
  it('is waited for, so "connected" means it is stored', async () => {
    const { db, open, savedToken } = store(null);
    const { release } = lockRow(db, 'saveBrokerTokens');
    const provider = open();
    await provider.redirectToAuthorization(AUTHORIZE_URL);

    let isDone = false;
    const saving = provider.saveTokens(tokens('new')).then(() => {
      isDone = true;
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(isDone).toBe(false);

    release();
    await saving;
    expect(savedToken()).toBe('new');
  });

  it('that cannot be saved is an error', async () => {
    const { db, open } = store(null);
    db.saveBrokerTokens.mockRejectedValueOnce(new Error('The database did not answer.'));
    const provider = open();
    await provider.redirectToAuthorization(AUTHORIZE_URL);

    await expect(provider.saveTokens(tokens('new'))).rejects.toThrow('The database did not answer.');
  });

  it('is never overwritten by a refresh of the login it replaced', async () => {
    const { db, logins, open, savedToken } = store();
    const old = open();
    const { release } = lockRow(db, 'saveRefreshedLogin');
    await old.saveTokens(tokens('old-refreshed'));

    const next = open();
    await next.redirectToAuthorization(AUTHORIZE_URL);
    const saving = next.saveTokens(tokens('new'));
    release();
    await saving;
    await old.saveTokens(tokens('old-refreshed-again'));
    await logins.flush();

    expect(savedToken()).toBe('new');
    expect(await open().tokens()).toEqual(tokens('new'));
  });

  it('is not overwritten by an older refresh that was waiting to be tried again', async () => {
    const { db, logins, open, savedToken } = store();
    const old = open();
    db.saveRefreshedLogin.mockRejectedValueOnce(new Error('connection lost'));
    await old.saveTokens(tokens('old-refreshed'));
    await vi.waitFor(() => expect(db.saveRefreshedLogin).toHaveBeenCalledOnce());

    const next = open();
    await next.redirectToAuthorization(AUTHORIZE_URL);
    await next.saveTokens(tokens('new'));
    await logins.flush();

    expect(savedToken()).toBe('new');
  });

  it('is refreshed in the background from then on', async () => {
    const { db, logins, open, savedToken } = store();
    const provider = open();
    await provider.redirectToAuthorization(AUTHORIZE_URL);
    await provider.saveTokens(tokens('new'));

    await provider.saveTokens(tokens('refreshed'));
    await logins.flush();

    expect(db.saveBrokerTokens).toHaveBeenCalledOnce();
    expect(savedToken()).toBe('refreshed');
  });
});
