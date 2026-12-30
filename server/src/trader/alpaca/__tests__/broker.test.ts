import { describe, expect, it, vi } from 'vitest';

import { BrokerAuthRefusedError, BrokerBusyError, BrokerUnavailableError } from '../../broker/errors.js';
import { AlpacaBroker } from '../broker.js';
import { AlpacaHttpError, type AlpacaAccount, type AlpacaHttpClient } from '../client.js';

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
  return new AlpacaBroker(async () => client);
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

describe('AlpacaBroker login failures', () => {
  const failingWith = (status: number): AlpacaBroker => {
    const client: AlpacaHttpClient = {
      paper: true,
      getAccount: vi.fn(async () => {
        throw new AlpacaHttpError(status, 'denied');
      }),
      tradingGet: vi.fn(),
      tradingPost: vi.fn(),
      tradingDelete: vi.fn(),
      dataGet: vi.fn(),
    };
    return new AlpacaBroker(async () => client);
  };

  it('reads a 401 as the key being refused', async () => {
    await expect(failingWith(401).getAccount()).rejects.toBeInstanceOf(BrokerAuthRefusedError);
  });

  it('reads a 429 as the broker being busy, not as a refused login', async () => {
    const err = await failingWith(429).getAccount().catch((error: unknown) => error);
    expect(err).toBeInstanceOf(BrokerBusyError);
    expect(err).not.toBeInstanceOf(BrokerUnavailableError);
    expect((err as Error).message).toBe('the broker is busy');
  });

  it('does not read a 403 as a refused login: Alpaca also answers it for buying power', async () => {
    const err = await failingWith(403).getAccount().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BrokerUnavailableError);
    expect(err).not.toBeInstanceOf(BrokerAuthRefusedError);
  });
});
