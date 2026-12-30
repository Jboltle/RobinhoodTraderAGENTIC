import { describe, expect, it, vi } from 'vitest';

import type { AlpacaHttpClient } from '../alpaca/client.js';
import { VIEWED_ACCOUNT_HEADER } from '../auth.js';
import { isPaperAccount } from '../broker/paperAccount.js';
import { fakeAccount } from './fakeDb.js';
import { makeHarness } from './harness.js';

const OWNER = { id: 'user-owner', email: 'owner@example.com' };
const TOKEN = 'token-for-owner';
const ROBINHOOD = fakeAccount('account-robinhood', OWNER.id);

const DEPLOYMENT_KEYS = { apiKey: 'PKSHARED', apiSecret: 'shared-secret' };

function connect(paper: boolean) {
  const client: AlpacaHttpClient = {
    paper,
    getAccount: vi.fn(async () => ({
      id: 'alpaca-acct-1',
      account_number: 'PA1234',
      buying_power: '1000',
      portfolio_value: '1000',
      cash: '1000',
    })),
    tradingGet: vi.fn(),
    tradingPost: vi.fn(),
    tradingDelete: vi.fn(),
    dataGet: vi.fn(),
  };
  const harness = makeHarness({ executionMode: 'paper_only', alpaca: { client, keys: { ...DEPLOYMENT_KEYS, paper }, ownerEmail: null } });
  harness.db.addUser(OWNER, TOKEN, ROBINHOOD.id);
  const response = harness.as(TOKEN, {
    method: 'POST',
    url: '/api/alpaca/paper',
    headers: { 'content-type': 'application/json', [VIEWED_ACCOUNT_HEADER]: ROBINHOOD.id },
    payload: '{}',
  });
  return { harness, client, response };
}

describe('POST /api/alpaca/paper', () => {
  it('adds the paper account, which paper_only lets trade', async () => {
    const { harness, response } = connect(true);
    expect((await response).statusCode).toBe(200);
    const added = (await harness.db.listAccounts(OWNER.id)).accounts.find(({ account }) => account.adapter === 'alpaca');
    expect(added && isPaperAccount(added.account)).toBe(true);
    expect(added?.connected).toBe(true);
    expect(await harness.db.getAlpacaCredentials(added!.account.id)).toEqual({ ...DEPLOYMENT_KEYS, paper: true });
  });

  it('refuses a live key: the account it would add is stored as paper', async () => {
    const { harness, client, response } = connect(false);
    expect((await response).statusCode).toBe(403);
    expect(client.getAccount).not.toHaveBeenCalled();
    const adapters = (await harness.db.listAccounts(OWNER.id)).accounts.map(({ account }) => account.adapter);
    expect(adapters).not.toContain('alpaca');
  });
});
