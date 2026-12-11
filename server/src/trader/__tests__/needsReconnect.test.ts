/**
 * A broker that refuses an account's login takes that account out of
 * trading until it reconnects, by one rule whatever adapter is plugged in.
 */
import { describe, expect, it } from 'vitest';

import { BrokerAuthRefusedError, BrokerUnavailableError } from '../broker/errors.js';
import { createMcpRegistry, supportedAccounts } from '../broker/registry.js';
import type { AccountRow } from '../broker/types.js';
import type { RobinhoodMcpClient } from '../robinhood/mcpClient.js';
import { createFakeDb, fakeAccount, fakeAlpacaPaperAccount, fakeTokens } from './fakeDb.js';
import { makeFakeBroker } from './harness.js';

const USER = 'user-1';
const SESSION = {} as unknown as RobinhoodMcpClient;

const ADAPTERS: ReadonlyArray<readonly [string, AccountRow]> = [
  ['robinhood', fakeAccount('acct-rh', USER)],
  ['alpaca', fakeAlpacaPaperAccount('acct-alpaca', USER)],
];

describe.each(ADAPTERS)('a %s account whose login is refused', (_name, row) => {
  function setup(failure: Error) {
    const db = createFakeDb();
    db.addAccount(row);
    db.seedBrokerTokens(row.id, fakeTokens('token'));
    const behind = makeFakeBroker();
    behind.getAccount.mockRejectedValue(failure);
    const brokers = createMcpRegistry(
      [{ id: row.adapter, quotesOptions: true, open: () => ({ session: SESSION, broker: behind }) }],
      'immediate',
      (account) => db.markNeedsReconnect(account.id)
    );
    return { db, brokers };
  }

  it('is marked needing reconnect and stops being traded', async () => {
    const { db, brokers } = setup(new BrokerAuthRefusedError('login refused'));

    await expect(brokers.for(db.account(row.id)).broker.getAccount()).rejects.toBeInstanceOf(BrokerUnavailableError);
    await new Promise((resolve) => setImmediate(resolve));

    expect(db.account(row.id).needsReconnect).toBe(true);
    expect(await supportedAccounts(db, brokers)).toEqual([]);
  });

  it('trades again once its credentials are saved', async () => {
    const { db, brokers } = setup(new BrokerAuthRefusedError('login refused'));
    await brokers.for(db.account(row.id)).broker.getAccount().catch(() => {});
    await new Promise((resolve) => setImmediate(resolve));

    await db.saveBrokerTokens(row.id, fakeTokens('fresh'));

    expect((await supportedAccounts(db, brokers)).map((account) => account.id)).toEqual([row.id]);
  });

  it('is left trading after an outage that is not a refusal', async () => {
    const { db, brokers } = setup(new BrokerUnavailableError('connection timed out'));

    await brokers.for(db.account(row.id)).broker.getAccount().catch(() => {});
    await new Promise((resolve) => setImmediate(resolve));

    expect(db.account(row.id).needsReconnect).toBe(false);
    expect((await supportedAccounts(db, brokers)).map((account) => account.id)).toEqual([row.id]);
  });
});
