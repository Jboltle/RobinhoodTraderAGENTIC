import { describe, expect, it, vi } from 'vitest';

import { AlpacaBroker } from '../broker.js';
import type { AlpacaAccount, AlpacaHttpClient } from '../client.js';

function brokerWith(account: Partial<AlpacaAccount>): AlpacaBroker {
  const client: AlpacaHttpClient = {
    paper: true,
    getAccount: vi.fn(async () => ({
      id: 'acct',
      account_number: 'PA1',
      buying_power: '0',
      portfolio_value: '50000',
      cash: '0',
      ...account,
    })),
    tradingGet: vi.fn(),
    tradingPost: vi.fn(),
    tradingDelete: vi.fn(),
    dataGet: vi.fn(),
  };
  return new AlpacaBroker(client);
}

describe('AlpacaBroker.getAccount', () => {
  it('sizes from cash, not the 4x intraday margin buying power', async () => {
    const broker = brokerWith({ cash: '47929.76', buying_power: '191719.04', options_buying_power: '47929.76' });
    expect((await broker.getAccount()).buyingPowerUsd).toBe(47929.76);
  });

  it('takes options buying power when it is below cash', async () => {
    const broker = brokerWith({ cash: '50000', buying_power: '200000', options_buying_power: '12000' });
    expect((await broker.getAccount()).buyingPowerUsd).toBe(12000);
  });

  it('reports zero, not an error, when the account is on margin from shares bought elsewhere', async () => {
    const broker = brokerWith({ cash: '-17648.24', buying_power: '120000' });
    expect((await broker.getAccount()).buyingPowerUsd).toBe(0);
  });
});
