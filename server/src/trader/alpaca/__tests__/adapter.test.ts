import { describe, expect, it, vi } from 'vitest';

import { fakeAlpacaPaperAccount } from '../../__tests__/fakeDb.js';
import { createAlpacaAdapter } from '../adapter.js';
import type { AlpacaHttpClient } from '../client.js';

const deploymentAccountId = 'alpaca-deployment-owned';

function deploymentClient(paper: boolean): AlpacaHttpClient {
  return {
    paper,
    getAccount: vi.fn(async () => ({
      id: deploymentAccountId,
      account_number: 'PA0',
      buying_power: '1000',
      portfolio_value: '1000',
      cash: '1000',
    })),
    tradingGet: vi.fn(),
    tradingPost: vi.fn(),
    tradingDelete: vi.fn(),
    dataGet: vi.fn(),
  };
}

describe('createAlpacaAdapter', () => {
  it('refuses an account with no keys when deployment keys belong to another Alpaca account', async () => {
    const adapter = createAlpacaAdapter({
      deploymentClient: deploymentClient(true),
      credentialsFor: async () => null,
    });
    const account = {
      ...fakeAlpacaPaperAccount('alpaca-other', 'user-1'),
      externalAccountId: 'some-other-alpaca-id',
    };
    const { broker } = adapter.open(account);
    await expect(broker.getAccount()).rejects.toThrow(/no usable Alpaca keys/);
  });

  it('refuses a paper account when the deployment keys are live, even for the same Alpaca id', async () => {
    const shared = deploymentClient(false);
    const adapter = createAlpacaAdapter({ deploymentClient: shared, credentialsFor: async () => null });
    const { broker } = adapter.open({
      ...fakeAlpacaPaperAccount('alpaca-owned', 'user-1'),
      externalAccountId: deploymentAccountId,
    });
    await expect(broker.getAccount()).rejects.toThrow(/no usable Alpaca keys/);
    expect(shared.getAccount).not.toHaveBeenCalled();
  });

  it('uses deployment keys only when they match this account', async () => {
    const shared = deploymentClient(true);
    const adapter = createAlpacaAdapter({
      deploymentClient: shared,
      credentialsFor: async () => null,
    });
    const account = {
      ...fakeAlpacaPaperAccount('alpaca-owned', 'user-1'),
      externalAccountId: deploymentAccountId,
    };
    const { broker } = adapter.open(account);
    await broker.getAccount();
    expect(shared.getAccount).toHaveBeenCalled();
  });
});