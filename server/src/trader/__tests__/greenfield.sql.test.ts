/**
 * Opt-in: sign-in, accounts, settings, Following, connecting a broker and Max
 * Loss on a database made from sql/greenfield/ alone, against a real Postgres.
 *
 *   GREENFIELD_TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:54877/greenfield_test \
 *     npx vitest run src/trader/__tests__/greenfield.sql.test.ts
 *
 * Set the database up as accountOwnership.sql.test.ts describes. Give it one of
 * its own: the boot step changes it.
 */
import { randomUUID } from 'node:crypto';

import type { FastifyInstance } from 'fastify';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Callout, Decision, SubmittedOrder, TradeSettings } from '../../shared/types.js';
import { VIEWED_ACCOUNT_HEADER } from '../auth.js';
import { createQuoteSource } from '../broker/quotes.js';
import type { Broker, BrokerOrder, OptionInstrument } from '../broker/types.js';
import { hashPassword } from '../credentials.js';
import { createTraderDb, ensureTraderSchema, type TraderDb } from '../db.js';
import { TraderEvents } from '../events.js';
import { sweepMaxLoss } from '../maxLoss.js';
import { runForAccount } from '../pipeline/index.js';
import type { RobinhoodMcpClient } from '../robinhood/mcpClient.js';
import { buildServer } from '../server.js';
import { SETTINGS_RULES } from '../settingsRules.js';
import { equityPosition, makeFakeBroker, makeFakeRegistry, optionPosition } from './harness.js';

const DATABASE_URL = process.env.GREENFIELD_TEST_DATABASE_URL?.trim() ?? '';
const RUN = DATABASE_URL !== '';

const THIS_MACHINE = new Set(['localhost', '127.0.0.1']);
if (RUN && !THIS_MACHINE.has(new URL(DATABASE_URL).hostname)) {
  throw new Error('GREENFIELD_TEST_DATABASE_URL must point at a throwaway database on this machine');
}

vi.mock('../../shared/config.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../shared/config.js')>();
  return {
    ...actual,
    config: {
      ...actual.config,
      supabaseDbUrl: process.env.GREENFIELD_TEST_DATABASE_URL?.trim() ?? '',
      rhTokensVaultKey: '01234567890123456789012345678901',
    },
  };
});

const PASSWORD = 'correct horse battery';
const REGULAR_HOURS = new Date('2026-09-08T14:30:00.000Z');
const NOT_FOR_THE_PAGE = /select |insert |update |\$1|credentials/i;

const QQQ_CALL: OptionInstrument = {
  kind: 'option', symbol: 'QQQ', optionType: 'call', strike: 710, expiration: '2026-10-16',
};
const QQQ_BUY: BrokerOrder = {
  orderId: 'buy-1', instrument: QQQ_CALL, side: 'buy', quantity: 3, status: 'filled',
  fillPrice: 2, fillPricePerShare: true, createdAt: '2026-09-07T14:30:00.000Z',
};
const HELD_BUY: SubmittedOrder = {
  symbol: 'XYZ', side: 'buy', assetType: 'equity', quantity: 2, orderType: 'limit',
  limitPrice: 20, option: null, orderId: null, status: null,
};

describe.skipIf(!RUN)('the trader on the RelayDesk tables', () => {
  const email = `greenfield-${randomUUID()}@schema.test`;
  let sql: postgres.Sql;
  let db: TraderDb;
  let app: FastifyInstance;
  let overrides: Partial<Broker>;
  let broker: ReturnType<typeof makeFakeBroker>;
  let brokers: ReturnType<typeof makeFakeRegistry>;
  let userId: string;
  let accountId: string;
  let token: string;

  const send = (method: 'GET' | 'PUT' | 'POST', url: string, body?: object, viewed = accountId) =>
    app.inject({
      method,
      url,
      headers: { authorization: `Bearer ${token}`, [VIEWED_ACCOUNT_HEADER]: viewed },
      ...(body ? { payload: body } : {}),
    });

  const tradesOf = (id: string) => sql<{ kind: string; system_key: string | null; code: string | null }[]>`
    select kind, system_key, code from public.trades where account_id = ${id} order by system_key`;

  const setColumns = (values: Record<string, unknown>) =>
    sql`update public.accounts set ${sql(values as Record<string, string>)} where id = ${accountId}`;

  beforeAll(async () => {
    sql = postgres(DATABASE_URL, { max: 1, onnotice: () => {} });
    db = createTraderDb();
    await ensureTraderSchema();
    await sql`insert into public.allowed_emails (email) values (${email})`;
    userId = (await db.userForSignIn(email))!.id;
    await db.setPassword(userId, await hashPassword(PASSWORD));
  });

  beforeEach(async () => {
    overrides = {};
    broker = makeFakeBroker({
      positions: [equityPosition('XYZ', 10, 100), optionPosition('QQQ', 'call', 710, '2026-10-16', 3)],
      equityMark: 40,
      optionMark: 0.5,
      orders: [QQQ_BUY],
      overrides: { placeOrder: vi.fn((order) => (overrides.placeOrder ?? (async () => ({ orderId: randomUUID(), status: 'queued' })))(order)) },
    });
    brokers = makeFakeRegistry(
      () => ({ session: { ensureReady: async () => undefined } as unknown as RobinhoodMcpClient, broker }),
      'immediate',
      ['alpaca', 'robinhood']
    );
    app = buildServer({ db, events: new TraderEvents(), brokers, executionMode: 'immediate', alpaca: null });
    const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email, password: PASSWORD } });
    token = (login.json() as { token: string }).token;
    accountId = (await db.getSelectedAccount(userId))!.id;
  });

  afterAll(async () => {
    await sql`delete from public.users where id = ${userId}`;
    await sql`delete from public.allowed_emails where email = ${email}`;
    await app.close();
    await sql.end();
  });

  it('signs in, lists the account and starts it with trading off, nothing to spend and nobody followed', async () => {
    const list = await send('GET', '/api/accounts');
    expect(list.statusCode).toBe(200);
    expect(list.json()).toMatchObject({ selectedAccountId: accountId });

    expect((await send('GET', '/api/settings')).json()).toMatchObject({
      settings: { tradingEnabled: false, entryPct: null, executionMode: 'approval', followedCallerIds: [] },
    });
  });

  it('saves settings and Following, and trading goes on only once its rules are met', async () => {
    await setColumns({ max_loss_pct: 20, close_or_trim_pct: 25 });
    const refused = await send('POST', '/api/settings/trading', { enabled: true });
    expect(refused.statusCode).toBe(400);
    expect(refused.json()).toEqual({ error: expect.stringMatching(/entry amount/) });

    const callerId = await db.upsertCaller({
      authorId: `author-${randomUUID()}`, displayName: 'Caller A', avatarUrl: null, lastSeenAt: REGULAR_HOURS.toISOString(),
    });
    expect((await send('PUT', '/api/settings/following', { followedCallerIds: [callerId] })).statusCode).toBe(200);
    const saved = await send('PUT', '/api/settings', { entryPct: 2, closeOrTrimPct: 25, maxLossPct: 20 });
    expect(saved.statusCode).toBe(200);

    expect((await send('POST', '/api/settings/trading', { enabled: true })).json()).toMatchObject({
      settings: { tradingEnabled: true, entryPct: 2, closeOrTrimPct: 25, followedCallerIds: [callerId] },
    });
    expect((await send('POST', '/api/settings/trading', { enabled: false })).statusCode).toBe(200);
  });

  // The rule's text is found by the constraint's name: a renamed one would reach the user as a plain failure.
  const BREAKS: Record<string, { readonly columns: Record<string, unknown>; readonly save: TradeSettings }> = {
    accounts_trading_needs_entry: {
      columns: { trading_enabled: true, entry_pct: 2, close_or_trim_pct: 25, max_loss_pct: 20 },
      save: { entryPct: null, closeOrTrimPct: 25, maxLossPct: 20 },
    },
    accounts_trading_needs_close_or_trim: {
      columns: { trading_enabled: true, entry_pct: 2, close_or_trim_pct: 25, max_loss_pct: 20 },
      save: { entryPct: 2, closeOrTrimPct: null, maxLossPct: 20 },
    },
    accounts_live_needs_max_loss: {
      columns: { trading_enabled: true, entry_pct: 2, close_or_trim_pct: 25, max_loss_pct: 20 },
      save: { entryPct: 2, closeOrTrimPct: 25, maxLossPct: null },
    },
    accounts_own_exits_need_max_loss: {
      columns: { trading_enabled: false, max_loss_pct: null },
      save: { exitMode: 'ladder' },
    },
    accounts_risky_needs_limit: {
      columns: { trading_enabled: false },
      save: { allowRiskyTrades: true },
    },
  };

  it.each(SETTINGS_RULES.map(({ constraint, message }) => ({ constraint, message })))(
    '$constraint is told to the user in our words',
    async ({ constraint, message }) => {
      const { columns, save } = BREAKS[constraint]!;
      await setColumns(columns);
      const response = await send('PUT', '/api/settings', save);
      expect(response.json()).toEqual({ error: message });
      expect(response.statusCode).toBe(400);
      await setColumns({ trading_enabled: false, max_loss_pct: 20 });
    }
  );

  it('connects Alpaca paper to an account of its own that copies no setting', async () => {
    vi.stubGlobal('fetch', vi.fn(async () =>
      Response.json({ id: `alpaca-${randomUUID()}`, account_number: 'PA1', buying_power: '1', portfolio_value: '1', cash: '1' })
    ));
    try {
      await setColumns({ trading_enabled: true, entry_pct: 2, close_or_trim_pct: 25, max_loss_pct: 20 });

      const response = await send('POST', '/api/alpaca/connect', { apiKey: 'PKTEST', apiSecret: 'secret-test' });

      expect(response.statusCode).toBe(200);
      const [paper] = await sql<{ id: string }[]>`
        select id from public.accounts where user_id = ${userId} and adapter = 'alpaca'`;
      expect(await db.getSettings(paper!.id)).toMatchObject({
        tradingEnabled: false, entryPct: null, maxLossPct: null, executionMode: 'approval', followedCallerIds: [],
      });
      await db.selectAccount(userId, accountId);
      await sql`delete from public.accounts where id = ${paper!.id}`;
    } finally {
      vi.unstubAllGlobals();
    }
  });

  describe('Max Loss', () => {
    const sweep = () =>
      sweepMaxLoss(
        {
          db,
          brokers,
          quotes: createQuoteSource({ db, brokers }),
          events: new TraderEvents(),
          enqueue: (_accountId, scan) => scan(),
          now: () => REGULAR_HOURS,
        },
        new Map()
      );

    beforeEach(async () => {
      await sql`delete from public.trades where account_id = ${accountId}`;
      await db.saveBrokerTokens(accountId, { tokens: { access_token: 'access', token_type: 'Bearer' } });
      await setColumns({ trading_enabled: false, max_loss_pct: 20 });
    });

    it('sells every open position, stock and options, with trading off, and each sale is saved', async () => {
      await sweep();

      expect(broker.placeOrder.mock.calls.map(([{ instrument, quantity }]) => [instrument.symbol, quantity])).toEqual([
        ['XYZ', 10],
        ['QQQ', 3],
      ]);
      const rows = await tradesOf(accountId);
      expect(rows.map(({ kind }) => kind)).toEqual(['max_loss_exit', 'max_loss_exit']);
      expect(rows.every(({ system_key }) => system_key?.startsWith('max-loss:'))).toBe(true);
    });

    it('saves a sale the broker refused, so the page shows it', async () => {
      overrides.placeOrder = async () => Promise.reject(new Error('market closed'));
      await sweep();

      const decisions = await db.listDecisions(accountId, 10);
      expect(decisions).toHaveLength(2);
      expect(decisions[0]).toMatchObject({ kind: 'execution_failed', reason: expect.stringContaining('market closed') });
    });

    it('outlives a dropped connection between the sale and its save, and sells once', async () => {
      overrides.placeOrder = async () => {
        await sql`
          select pg_terminate_backend(pid) from pg_stat_activity
          where datname = current_database() and pid <> pg_backend_pid()`;
        return { orderId: randomUUID(), status: 'queued' };
      };
      await sweep();

      expect(broker.placeOrder).toHaveBeenCalledTimes(2);
      await vi.waitFor(async () => expect(await tradesOf(accountId)).toHaveLength(2), { timeout: 20_000 });
    }, 30_000);
  });

  describe('a buy waiting for approval', () => {
    const waiting = (messageId: string): Decision => ({
      at: REGULAR_HOURS.toISOString(), messageId, kind: 'pending_approval', code: null, reason: 'held', ticker: 'XYZ', action: 'buy', order: HELD_BUY,
    });

    beforeEach(async () => {
      await sql`delete from public.trades where account_id = ${accountId}`;
      await db.saveBrokerTokens(accountId, { tokens: { access_token: 'access', token_type: 'Bearer' } });
    });

    it('is saved, stays put while the account may not buy, and is sent once it may', async () => {
      await setColumns({ trading_enabled: false, entry_pct: null, max_loss_pct: 20 });
      await db.recordDecision(accountId, waiting('message-1'));

      const early = await send('POST', '/api/trades/message-1/approve', {});
      expect(early.statusCode).toBe(409);
      expect(early.body).not.toMatch(NOT_FOR_THE_PAGE);
      expect(broker.placeOrder).not.toHaveBeenCalled();

      await setColumns({ trading_enabled: true, entry_pct: 2, close_or_trim_pct: 25, max_loss_pct: 20 });
      const approved = await send('POST', '/api/trades/message-1/approve', {});
      expect(approved.json()).toMatchObject({ decision: { kind: 'submitted' } });
      expect(broker.placeOrder).toHaveBeenCalledOnce();
      expect((await tradesOf(accountId)).map(({ kind }) => kind)).toEqual(['submitted']);
    });
  });

  describe('an exit copied from a Caller, with trading off and no entry amount', () => {
    const CALLER = { authorId: 'author-exit', authorName: 'Caller A' };
    const QQQ = { optionType: 'call', strike: 710, expiration: '2026-10-16' } as const;
    const EXIT: Callout = {
      isCallout: true, assetType: 'option', action: 'sell', isAddition: false, ticker: 'QQQ', orderType: 'market',
      limitPrice: null, sizeHint: null, positionSize: null, option: QQQ, confidence: 0.95, rationale: 'test',
    };
    const STOCK_EXIT: Callout = { ...EXIT, assetType: 'equity', ticker: 'XYZ', option: null };
    let callerId: string;
    let shown: Decision[];

    const bought = async (): Promise<string> => {
      await db.recordDecision(accountId, {
        at: REGULAR_HOURS.toISOString(), messageId: 'bought', kind: 'submitted', code: null, reason: 'bought', ticker: 'QQQ', action: 'buy',
        order: {
          symbol: 'QQQ', side: 'buy', assetType: 'option', quantity: 4, orderType: 'limit', limitPrice: 2, option: QQQ,
          orderId: 'buy-1', status: 'filled', filledQuantity: 4, averageFillPrice: 2,
        },
      });
      return (await row('bought')).id as string;
    };
    /** The Discord tables name a purchase's Caller; plain greenfield tables have none. */
    const hasMessages = async (): Promise<boolean> =>
      (await sql<{ exists: boolean }[]>`select to_regclass('public.messages') is not null as exists`)[0]!.exists;
    const nameTheBuyer = async (): Promise<void> => {
      if (!(await hasMessages())) return;
      await sql`
        insert into public.messages (id, channel_id, author_id, author_name, sent_at)
        values ('bought', 'channel', ${CALLER.authorId}, ${CALLER.authorName}, now()) on conflict do nothing`;
    };
    const row = async (messageId: string) =>
      (await sql`select * from public.trades where account_id = ${accountId} and system_key = ${messageId}`)[0]!;
    const linksOf = (messageId: string) => sql`
      select link.entry_trade_id, link.quantity::int from public.exit_lots link
        join public.trades sale on sale.id = link.exit_trade_id
       where sale.account_id = ${accountId} and sale.system_key = ${messageId}`;

    const exitAs = async (executionMode: 'approval' | 'immediate', callout = EXIT, messageId = 'exit') => {
      await setColumns({ execution_mode: executionMode });
      const account = (await db.listConnectedAccounts()).find(({ id }) => id === accountId)!;
      const events = new TraderEvents();
      vi.spyOn(events, 'emitDecision').mockImplementation((_id, decision) => void shown.push(decision));
      return runForAccount(
        account,
        { messageId, channelId: 'channel', guildId: null, ...CALLER, authorAvatarUrl: null, content: 'out', timestamp: new Date().toISOString() },
        callerId,
        { status: 'callout', callout, parseError: null },
        { parser: { parse: vi.fn() }, db, events, brokers, quotes: createQuoteSource({ db, brokers }), executionMode: 'immediate' }
      );
    };

    beforeEach(async () => {
      shown = [];
      await sql`delete from public.trades where account_id = ${accountId}`;
      await db.saveBrokerTokens(accountId, { tokens: { access_token: 'access', token_type: 'Bearer' } });
      await setColumns({ trading_enabled: false, entry_pct: null, max_loss_pct: 20, close_or_trim_pct: 50, regular_hours_only: false });
      callerId = await db.upsertCaller({ ...CALLER, displayName: CALLER.authorName, avatarUrl: null, lastSeenAt: REGULAR_HOURS.toISOString() });
      await db.saveFollowing(accountId, [callerId]);
      broker.getPositions.mockResolvedValue([equityPosition('XYZ', 10, 40), optionPosition('QQQ', 'call', 710, '2026-10-16', 4)]);
    });

    describe.each([
      { whose: 'a purchase of this Caller', prepare: nameTheBuyer },
      { whose: 'a purchase whose Caller is not known', prepare: async () => undefined },
    ])('of $whose', ({ prepare }) => {
      let lotId: string;
      beforeEach(async () => {
        if (await hasMessages()) await sql`delete from public.messages where id = 'bought'`;
        await prepare();
        lotId = await bought();
      });

      it('waits for approval when the account asks first, and is sent once when approved', async () => {
        await exitAs('approval');

        expect(broker.placeOrder).not.toHaveBeenCalled();
        expect(await row('exit')).toMatchObject({ kind: 'pending_approval', order_payload: { side: 'sell', quantity: 2 } });
        expect(await linksOf('exit')).toEqual([{ entry_trade_id: lotId, quantity: 2 }]);
        expect(await row('bought')).toMatchObject({ open_quantity: '4' });

        const answers = await Promise.all([1, 2].map(() => send('POST', '/api/trades/exit/approve', {})));

        expect(answers.map(({ statusCode }) => statusCode).sort()).toEqual([200, 409]);
        expect(broker.placeOrder.mock.calls.map(([{ side, quantity }]) => [side, quantity])).toEqual([['sell', 2]]);
        expect(await row('exit')).toMatchObject({ kind: 'submitted', order_payload: { quantity: 2 } });
        expect(await linksOf('exit')).toEqual([{ entry_trade_id: lotId, quantity: 2 }]);
        expect(await row('bought')).toMatchObject({ open_quantity: '2' });
      });

      it('is sent once and saved with its purchase when the account does not ask', async () => {
        await exitAs('immediate');

        expect(broker.placeOrder.mock.calls.map(([{ side, quantity }]) => [side, quantity])).toEqual([['sell', 2]]);
        expect(await row('exit')).toMatchObject({ kind: 'submitted', order_payload: { side: 'sell', quantity: 2, orderId: expect.any(String) } });
        expect(await linksOf('exit')).toEqual([{ entry_trade_id: lotId, quantity: 2 }]);
        expect(await row('bought')).toMatchObject({ open_quantity: '2' });
      });

      it('is cut on approval to what other sales left, and its links with it', async () => {
        await setColumns({ close_or_trim_pct: 75 });
        await exitAs('approval');
        await setColumns({ close_or_trim_pct: 50 });
        await exitAs('immediate', EXIT, 'exit-2');
        broker.placeOrder.mockClear();

        expect((await send('POST', '/api/trades/exit/approve', {})).json()).toMatchObject({ decision: { kind: 'submitted' } });

        expect(broker.placeOrder.mock.calls.map(([{ quantity }]) => quantity)).toEqual([2]);
        expect(await linksOf('exit')).toEqual([{ entry_trade_id: lotId, quantity: 2 }]);
        expect(await row('bought')).toMatchObject({ open_quantity: '0' });
      });

      it('rejected, it sells nothing and gives the contracts back', async () => {
        await exitAs('approval');
        expect((await send('POST', '/api/trades/exit/reject', {})).statusCode).toBe(200);

        expect(broker.placeOrder).not.toHaveBeenCalled();
        expect(await row('exit')).toMatchObject({ kind: 'rejected' });
        expect(await row('bought')).toMatchObject({ open_quantity: '4' });
      });
    });

    describe.each([
      { what: 'contracts', callout: EXIT },
      { what: 'stock', callout: STOCK_EXIT },
    ])('of $what with no recorded purchase', ({ callout }) => {
      it('is shown and saved with the reason when the account asks first, never as something to approve', async () => {
        await exitAs('approval', callout);

        expect(broker.placeOrder).not.toHaveBeenCalled();
        const saved = await row('exit');
        expect(saved).toMatchObject({ kind: 'execution_failed', reason: expect.stringMatching(/doesn't match a purchase.*No order was sent\./) });
        expect(saved.reason).not.toMatch(NOT_FOR_THE_PAGE);
        expect(shown.map(({ kind, reason }) => [kind, reason])).toEqual([[saved.kind, saved.reason]]);
      });

      it('keeps the record of the order when the account does not ask', async () => {
        await exitAs('immediate', callout);

        expect(broker.placeOrder).toHaveBeenCalledOnce();
        expect(await row('exit')).toMatchObject({ kind: 'submitted', code: null, order_payload: { side: 'sell', orderId: expect.any(String) } });
        // The save can run again when the connection dropped: still one row, still sent.
        await db.recordDecision(accountId, shown.at(-1)!);
        expect(await tradesOf(accountId)).toEqual([{ kind: 'submitted', system_key: 'exit', code: null }]);
      });
    });

    it('a sale at an own target is saved with its purchase and its target', async () => {
      const lotId = await bought();
      await db.recordDecision(accountId, {
        at: REGULAR_HOURS.toISOString(), messageId: 'ladder:1', kind: 'submitted', code: null, reason: 'target', ticker: 'QQQ', action: 'sell',
        order: {
          symbol: 'QQQ', side: 'sell', assetType: 'option', quantity: 1, orderType: 'market', limitPrice: null, option: QQQ,
          orderId: 'sell-1', status: 'queued', lots: [{ lotId, quantity: 1, gainPct: 50 }],
        },
      });
      expect(await sql`select entry_trade_id, gain_pcts from public.exit_lots where exit_trade_id = ${(await row('ladder:1')).id}`)
        .toEqual([{ entry_trade_id: lotId, gain_pcts: ['50'] }]);
    });
  });
});
