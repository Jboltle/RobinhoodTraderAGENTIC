import { afterEach, describe, expect, it, vi } from 'vitest';

import { VIEWED_ACCOUNT_HEADER } from '../auth.js';
import { isPaperAccount } from '../broker/paperAccount.js';
import { fakeAccount } from './fakeDb.js';
import { makeHarness } from './harness.js';

const USER = { id: 'user-keys', email: 'keys@example.com' };
const TOKEN = 'token-keys';
const ROBINHOOD = fakeAccount('account-robinhood', USER.id);

const ALPACA_ACCOUNT = {
  id: 'alpaca-byok-1',
  account_number: 'PA9999',
  buying_power: '1000',
  portfolio_value: '1000',
  cash: '1000',
};

function postKeys(body: { apiKey: string; apiSecret: string }) {
  const harness = makeHarness({ executionMode: 'approval' });
  harness.db.addUser(USER, TOKEN, ROBINHOOD.id);
  const response = harness.as(TOKEN, {
    method: 'POST',
    url: '/api/alpaca/connect',
    headers: { 'content-type': 'application/json', [VIEWED_ACCOUNT_HEADER]: ROBINHOOD.id },
    payload: JSON.stringify(body),
  });
  return { harness, response };
}

describe('POST /api/alpaca/connect', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('does not echo credential text when saving keys fails', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json(ALPACA_ACCOUNT, { status: 200 }))
    );
    const harness = makeHarness({ executionMode: 'approval' });
    harness.db.addUser(USER, TOKEN, ROBINHOOD.id);
    const leak = 'alpaca-secret-must-not-appear-in-response';
    vi.spyOn(harness.db, 'ensureAlpacaPaperAccount').mockRejectedValueOnce(new Error(`simulated save failed: ${leak}`));
    const response = await harness.as(TOKEN, {
      method: 'POST',
      url: '/api/alpaca/connect',
      headers: { 'content-type': 'application/json', [VIEWED_ACCOUNT_HEADER]: ROBINHOOD.id },
      payload: JSON.stringify({ apiKey: 'PKTEST', apiSecret: 'secret' }),
    });
    expect(response.statusCode).toBe(500);
    expect(response.body).not.toContain(leak);
    expect(response.json()).toEqual({ error: 'That did not work. Reload the page to see what was saved, then try again.' });
  });

  it('stores paper keys and adds a connected Alpaca account without deployment keys', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json(ALPACA_ACCOUNT, { status: 200 }))
    );
    const { harness, response } = postKeys({ apiKey: 'PKTEST', apiSecret: 'secret' });
    expect((await response).statusCode).toBe(200);
    const added = (await harness.db.listAccounts(USER.id)).accounts.find(({ account }) => account.adapter === 'alpaca');
    expect(added?.connected).toBe(true);
    expect(added && isPaperAccount(added.account)).toBe(true);
    expect(await harness.db.getAlpacaCredentials(added!.account.id)).toEqual({
      apiKey: 'PKTEST',
      apiSecret: 'secret',
      paper: true,
    });
  });
});