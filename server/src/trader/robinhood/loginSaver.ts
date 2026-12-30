/**
 * Saves refreshed Robinhood logins in the background.
 *
 * Robinhood replaces the login on every refresh, and a refresh happens in the
 * middle of a broker call. Waiting there for the accounts row would hold up a
 * Max Loss sale for as long as anything else holds that row. So the call goes
 * on with the new login, and it is saved here: tried again until it is, because
 * Robinhood has already retired the one in the database.
 */
import { createLogger } from '../../shared/logger.js';
import type { BrokerTokenStore, PersistedState } from './types.js';

const log = createLogger('trader:rh:login');

/** Waits between tries; the last one repeats until the login is saved. */
const RETRY_DELAYS_MS: readonly number[] = [250, 1_000, 5_000, 15_000];

export interface LoginSaver {
  /** The login to use now: the refreshed one still being saved, else the stored one. */
  current(accountId: string): Promise<LoadedLogin>;
  /**
   * Save a refreshed login without being waited for. Dropped when the user has
   * completed a new login since `version` was read, or has disconnected.
   */
  saveSoon(accountId: string, state: PersistedState, version: number): void;
  /** Save a login the user has just completed, in place of any other. Returns its version. */
  saveNow(accountId: string, state: PersistedState): Promise<number>;
  /** Resolves once nothing is left to save; for a process about to end. */
  flush(): Promise<void>;
}

export interface LoadedLogin {
  readonly state: PersistedState;
  readonly version: number;
}

interface Account {
  /** Counts the logins the user completed in this process. */
  version: number;
  unsaved: PersistedState | null;
  /** The saves of one account run one after the other, so an older login never lands last. */
  queue: Promise<unknown>;
  saving: Promise<void> | null;
}

export function createLoginSaver(
  db: BrokerTokenStore,
  { retryDelaysMs = RETRY_DELAYS_MS }: { retryDelaysMs?: readonly number[] } = {}
): LoginSaver {
  const accounts = new Map<string, Account>();
  const accountOf = (accountId: string): Account => {
    const known = accounts.get(accountId);
    if (known) return known;
    const created: Account = { version: 0, unsaved: null, queue: Promise.resolve(), saving: null };
    accounts.set(accountId, created);
    return created;
  };

  const inTurn = <T>(account: Account, run: () => Promise<T>): Promise<T> => {
    const result = account.queue.then(run);
    account.queue = result.catch(() => undefined);
    return result;
  };

  /** One try. True when nothing is left to save. */
  async function trySave(accountId: string, account: Account): Promise<boolean> {
    const state = account.unsaved;
    if (state === null) return true;
    try {
      const isSaved = await db.saveRefreshedLogin(accountId, state);
      if (!isSaved) log.warn('refreshed login dropped: the account was disconnected', { accountId });
    } catch (err) {
      log.warn('could not save a refreshed login yet', { accountId, error: (err as Error).message });
      return false;
    }
    // A newer one may have arrived meanwhile, and is then still to be saved.
    if (account.unsaved === state) account.unsaved = null;
    return account.unsaved === null;
  }

  async function saveUntilDone(accountId: string, account: Account): Promise<void> {
    for (let attempt = 0; !(await inTurn(account, () => trySave(accountId, account))); attempt += 1) {
      const delayMs = retryDelaysMs[Math.min(attempt, retryDelaysMs.length - 1)] ?? 0;
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }

  function startSaving(accountId: string, account: Account): void {
    account.saving ??= saveUntilDone(accountId, account).then(() => {
      account.saving = null;
      // One that arrived just as the last save ended.
      if (account.unsaved !== null) startSaving(accountId, account);
    });
  }

  return {
    async current(accountId) {
      const account = accountOf(accountId);
      const { version } = account;
      const before = account.unsaved;
      const stored = await db.getBrokerTokens(accountId);
      // Nothing stored means disconnected, and that wins over a refresh in flight.
      const state = stored === null ? {} : (account.unsaved ?? before ?? stored);
      return { state: { ...state }, version };
    },

    saveSoon(accountId, state, version) {
      const account = accountOf(accountId);
      if (version !== account.version) return;
      account.unsaved = { ...state };
      startSaving(accountId, account);
    },

    async saveNow(accountId, state) {
      const account = accountOf(accountId);
      account.version += 1;
      account.unsaved = null;
      const { version } = account;
      await inTurn(account, () => db.saveBrokerTokens(accountId, { ...state }));
      return version;
    },

    async flush() {
      const saving = () => [...accounts.values()].flatMap((account) => account.saving ?? []);
      while (saving().length > 0) await Promise.all(saving());
    },
  };
}
