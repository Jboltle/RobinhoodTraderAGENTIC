/** An Alpaca account trades on its own keys or not at all. */
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createFakeDb, fakeAccount, fakeAlpacaPaperAccount } from '../../__tests__/fakeDb.js';
import { createAlpacaAdapter } from '../adapter.js';
import { adoptDeploymentKeys, createDeploymentAlpaca, type DeploymentAlpaca } from '../deploymentKeys.js';

const ACCOUNT = fakeAlpacaPaperAccount('account-paper', 'user-1');
const DEPLOYMENT = { apiKey: 'PKDEPLOYMENT', apiSecret: 'deployment-secret', paper: true };

afterEach(() => vi.unstubAllGlobals());

/** Answers as the Alpaca account `id`, and records the key of every request. */
function answerAs(id: string) {
  const usedKeys: (string | null)[] = [];
  const fetched = vi.fn(async (_url: string | URL, init?: RequestInit) => {
    usedKeys.push(new Headers(init?.headers).get('APCA-API-KEY-ID'));
    return Response.json({ id, account_number: 'PA1', buying_power: '100', portfolio_value: '100', cash: '100' });
  });
  vi.stubGlobal('fetch', fetched);
  return { usedKeys, fetched };
}

describe('the Alpaca adapter', () => {
  it('uses the keys of the account it was opened for', async () => {
    const { usedKeys } = answerAs('alpaca-1');
    const adapter = createAlpacaAdapter(async (id) => ({ apiKey: `PK-${id}`, apiSecret: 'secret', paper: true }));

    await adapter.open(ACCOUNT).broker.getAccount();

    expect(new Set(usedKeys)).toEqual(new Set([`PK-${ACCOUNT.id}`]));
  });

  it.each([
    ['none', null],
    ['blank ones', { apiKey: ' ', apiSecret: '', paper: true }],
  ])('sends nothing for an account with %s, and says what to do', async (_name, stored) => {
    const { fetched } = answerAs('alpaca-1');
    const { broker } = createAlpacaAdapter(async () => stored).open(ACCOUNT);

    await expect(broker.getAccount()).rejects.toThrow('This account has no usable Alpaca keys. Connect Alpaca again.');
    expect(fetched).not.toHaveBeenCalled();
  });

  it('opens no other broker\'s account', () => {
    expect(() => createAlpacaAdapter(async () => null).open(fakeAccount('account-1', 'user-1'))).toThrow('not an Alpaca account');
  });
});

describe('accounts connected before they kept their own keys', () => {
  const deployment = (keys = DEPLOYMENT): DeploymentAlpaca | null => createDeploymentAlpaca(keys);
  const withAccounts = () => {
    const db = createFakeDb();
    db.addAccount(ACCOUNT);
    db.addAccount({ ...ACCOUNT, id: 'account-other', userId: 'user-2', externalAccountId: 'someone-elses' });
    return db;
  };

  it('get the deployment\'s keys only where those reach the same Alpaca account', async () => {
    answerAs(ACCOUNT.externalAccountId!);
    const db = withAccounts();

    await adoptDeploymentKeys(db, deployment());

    expect(await db.getAlpacaCredentials(ACCOUNT.id)).toEqual(DEPLOYMENT);
    expect(await db.getAlpacaCredentials('account-other')).toBeNull();
    expect((await db.listConnectedAccounts()).map(({ id }) => id)).toEqual([ACCOUNT.id]);
  });

  it('get them after Alpaca or the database failed at first', async () => {
    const { fetched } = answerAs(ACCOUNT.externalAccountId!);
    fetched.mockRejectedValueOnce(new Error('fetch failed'));
    const db = withAccounts();
    vi.spyOn(db, 'countAlpacaAccountsWithoutKeys').mockRejectedValueOnce(new Error('connection lost'));

    await adoptDeploymentKeys(db, deployment(), 0);

    expect(await db.getAlpacaCredentials(ACCOUNT.id)).toEqual(DEPLOYMENT);
  });

  it.each([
    ['the deployment has no keys', null],
    ['its keys are live ones', { ...DEPLOYMENT, paper: false }],
  ])('get nothing when %s', async (_name, keys) => {
    const { fetched } = answerAs(ACCOUNT.externalAccountId!);
    const db = withAccounts();

    await adoptDeploymentKeys(db, keys && deployment(keys));

    expect(fetched).not.toHaveBeenCalled();
    expect(await db.getAlpacaCredentials(ACCOUNT.id)).toBeNull();
  });

  it('cost Alpaca no request when there are none', async () => {
    const { fetched } = answerAs(ACCOUNT.externalAccountId!);
    const db = createFakeDb();
    db.addAccount(ACCOUNT);
    db.seedAlpacaKeys(ACCOUNT.id);

    await adoptDeploymentKeys(db, deployment());

    expect(fetched).not.toHaveBeenCalled();
  });
});
