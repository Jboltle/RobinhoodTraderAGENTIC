import type postgres from 'postgres';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { errorFields } from '../../shared/logger.js';
import { OPERATION_TIMEOUT_MS, PostgresIngestStore, REFUSED_EVENT_CODE } from '../store.js';
import { StoreError } from '../storeError.js';
import type { IngestEvent } from '../types.js';
import { CALLER_NAME, NOW } from './activityItems.js';

const PRIVATE_TEXT = 'private text';
const DATE_OUT_OF_RANGE = '22008';
const CHECK_VIOLATION = '23514';

interface Statement {
  readonly text: string;
  readonly params: readonly unknown[];
}

type Answer = (statement: Statement) => Promise<unknown[]>;

/** Records what would be sent to Postgres. By default every query finds nothing. */
function fakeClient(statements: Statement[], answer: Answer = async () => []): postgres.Sql {
  const client = {
    options: { parsers: {}, serializers: {} },
    unsafe: (text: string, params: readonly unknown[]) => {
      const statement = { text, params };
      statements.push(statement);
      const rows = answer(statement);
      rows.catch(() => undefined);
      return Object.assign(rows, { values: () => rows });
    },
    begin: (run: (tx: unknown) => Promise<unknown>) => run(client),
    end: vi.fn(async () => undefined),
  };
  return client as unknown as postgres.Sql;
}

const databaseError = (message: string, code: string): Error => Object.assign(new Error(message), { code });

const eventFrom = (externalId: string): IngestEvent => ({
  externalId,
  occurredAt: NOW,
  signalId: 'signal-a',
  callerLabel: CALLER_NAME,
  raw: { id: externalId, signalId: 'signal-a', messagePreview: PRIVATE_TEXT },
});

let statements: Statement[];
let output: string;

const eventInserts = (): Statement[] => statements.filter(({ text }) => text.includes('insert into "ingest_events"'));

beforeEach(() => {
  statements = [];
  output = '';
  vi.spyOn(process.stderr, 'write').mockImplementation((line) => {
    output += String(line);
    return true;
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('PostgresIngestStore', () => {
  it('writes events in a fixed order, so overlapping workers cannot deadlock', async () => {
    const keys = ['event-1', 'event-2', 'event-3'];
    const store = new PostgresIngestStore(() => fakeClient(statements));
    await store.insertNew([eventFrom('event-3'), eventFrom('event-1'), eventFrom('event-2')]);

    expect(eventInserts()[0]?.params.filter((param) => keys.includes(String(param)))).toEqual(keys);
  });

  it('stores the signal with the event, after its Caller, and leaves caller_id to the database', async () => {
    const answer: Answer = async ({ text }) =>
      text.includes('from "caller_signals"') ? [['signal-a', CALLER_NAME, null, false, 'caller-1']] : [];
    await new PostgresIngestStore(() => fakeClient(statements, answer)).insertNew([eventFrom('a')]);

    expect(eventInserts()[0]?.params).toEqual(expect.arrayContaining(['a', CALLER_NAME, 'signal-a']));
    expect(eventInserts()[0]?.text).not.toContain('caller_id');
    expect(statements.at(-1)).toBe(eventInserts()[0]);
  });

  it('never writes the Caller of a signal that has a row, where a person may have just corrected it', async () => {
    const event = eventFrom('a');
    const entry = { ...event, raw: { ...event.raw, eventType: 'entry' } };
    const answer: Answer = async ({ text }) =>
      text.includes('from "caller_signals"') ? [['signal-a', 'Former Name', null, false, 'caller-1']] : [];
    const onFeedChanges = vi.fn();
    await new PostgresIngestStore(() => fakeClient(statements, answer), onFeedChanges).insertNew([entry]);

    const save = statements.find(({ text }) => text.includes('"signal_name" = excluded'));
    expect(save?.text.split('do update set')[1]).not.toContain('caller_id');
    expect(onFeedChanges).toHaveBeenCalledExactlyOnceWith([expect.objectContaining({ kind: 'renamed', newName: CALLER_NAME })]);
  });

  it('writes a new Caller on the renamed roster, not the Discord callers table', async () => {
    const event = eventFrom('a');
    const entry = { ...event, raw: { ...event.raw, eventType: 'entry' } };
    const answer: Answer = async ({ text }) => {
      if (text.includes('callers_has_name_key')) {
        return [{ callers_has_name_key: false, renamed_roster_exists: true }];
      }
      return [];
    };
    await new PostgresIngestStore(() => fakeClient(statements, answer)).insertNew([entry]);

    expect(statements.some(({ text }) => text.includes('insert into "relaydesk_callers"'))).toBe(true);
    expect(statements.some(({ text }) => text.includes('insert into "callers"'))).toBe(false);
  });

  it('reports a message from an unknown signal once, and an entry not at all', async () => {
    const onFeedChanges = vi.fn();
    const store = new PostgresIngestStore(() => fakeClient(statements), onFeedChanges);
    const unnamedEntry = { ...eventFrom('c'), signalId: 'signal-c', callerLabel: null, raw: { eventType: 'entry' } };
    await store.insertNew([eventFrom('a'), eventFrom('b'), unnamedEntry]);
    await store.insertNew([eventFrom('d')]);

    expect(onFeedChanges).toHaveBeenCalledExactlyOnceWith([{ kind: 'message_from_unknown', signalId: 'signal-a' }]);
  });

  it('stores an event without a Caller when the database refuses its signal', async () => {
    const store = new PostgresIngestStore(() =>
      fakeClient(statements, async ({ text }) => {
        if (text.includes('"caller_signals"')) throw databaseError(PRIVATE_TEXT, DATE_OUT_OF_RANGE);
        return text.includes('insert into "ingest_events"') ? [['a']] : [];
      })
    );

    await expect(store.insertNew([eventFrom('a')])).resolves.toEqual(['a']);
    expect(output).toContain("refused an event's signal");
    expect(output).not.toContain(PRIVATE_TEXT);
  });

  it('saves events and gaps without a transaction, where a lost connection would end the process', async () => {
    const client = fakeClient(statements);
    const begin = vi.spyOn(client, 'begin');
    const store = new PostgresIngestStore(() => client);
    await store.insertNew([eventFrom('a')]);
    await store.closeCatchUp(NOW, { from: NOW, to: NOW, reason: 'limit_reached' });

    expect(begin).not.toHaveBeenCalled();
    expect(eventInserts()[0]?.text).toContain('pg_notify');
    expect(statements.at(-1)?.text).toMatch(/insert into "ingest_gaps".*update "ingest_status"/s);
  });

  it('saves a gap again without failing, and reopens it only if it grew', async () => {
    await new PostgresIngestStore(() => fakeClient(statements)).closeCatchUp(NOW, { from: NOW, to: NOW, reason: 'limit_reached' });

    expect(statements[0]?.text).toMatch(/on conflict \("started_at"\) do update set.*greatest\(.*case when excluded\.ended_at <=/s);
  });

  it('stores the good events beside one Postgres refuses, and the bad one without its content', async () => {
    const refusePoison: Answer = async ({ text, params }) => {
      const isPoison = params.includes('bad') && params.some((param) => String(param).includes(PRIVATE_TEXT));
      if (isPoison) throw databaseError(`out of range: ${PRIVATE_TEXT}`, DATE_OUT_OF_RANGE);
      return text.includes('insert into "ingest_events"') ? [['stored']] : [];
    };
    const store = new PostgresIngestStore(() => fakeClient(statements, refusePoison));
    await expect(store.insertNew([eventFrom('good-1'), eventFrom('bad'), eventFrom('good-2')])).resolves.toHaveLength(3);

    const placeholder = eventInserts().find(({ params }) => params.some((param) => String(param).includes(REFUSED_EVENT_CODE)));
    expect(placeholder?.params).toContain('bad');
    expect(JSON.stringify(placeholder)).toContain('signal-a');
    expect(JSON.stringify(placeholder)).not.toContain(PRIVATE_TEXT);
    expect(statements.some(({ text }) => text.includes("disposition = 'failed'"))).toBe(true);
    expect(output).toContain('"externalId":"bad"');
    expect(output).not.toContain(PRIVATE_TEXT);
  });

  it('reports refused events together, once each, also when the database goes down after them', async () => {
    let isDown = false;
    const refuse: Answer = async ({ text, params }) => {
      if (text.includes('left join "callers"')) return [['Example Alerts — High Risk', 'Example Alerts']];
      if (!text.includes('insert into "ingest_events"')) return [];
      const isWhole = params.some((param) => String(param).includes(PRIVATE_TEXT));
      if (isDown && params.includes('later') && !params.includes('before')) throw databaseError('connect refused', 'ECONNREFUSED');
      if (isWhole) throw databaseError(PRIVATE_TEXT, DATE_OUT_OF_RANGE);
      return params.includes('taken') ? [] : [['stored']];
    };
    const onRefused = vi.fn();
    const store = new PostgresIngestStore(() => fakeClient(statements, refuse), undefined, onRefused);
    const entry = { ...eventFrom('entry'), raw: { eventType: 'entry', messagePreview: PRIVATE_TEXT } };
    await store.insertNew([eventFrom('exit'), entry, eventFrom('taken')]);

    const feed = { signalId: 'signal-a', signalName: 'Example Alerts — High Risk', callerName: 'Example Alerts' };
    const refused = { ...feed, code: DATE_OUT_OF_RANGE };
    expect(onRefused).toHaveBeenCalledExactlyOnceWith([
      { ...refused, externalId: 'exit', isEntry: false },
      { ...refused, externalId: 'entry', isEntry: true },
    ]);

    isDown = true;
    await expect(store.insertNew([eventFrom('before'), eventFrom('later')])).rejects.toThrow();
    expect(onRefused).toHaveBeenLastCalledWith([{ ...refused, externalId: 'before', isEntry: false }]);
  });

  it.each([
    ['a database that is down', 'connect refused', 'ECONNREFUSED'],
    ['a rule of the schema', 'violates check constraint "some_rule"', CHECK_VIOLATION],
  ])('does not take %s for a bad event', async (_label, message, code) => {
    const store = new PostgresIngestStore(() =>
      fakeClient(statements, async ({ text }) => {
        if (!text.includes('insert into "ingest_events"')) return [];
        throw databaseError(message, code);
      })
    );

    await expect(store.insertNew([eventFrom('a'), eventFrom('b')])).rejects.toThrow(`${message} (${code})`);
    expect(eventInserts()).toHaveLength(1);
  });

  it('never puts the statement or its values in an error', async () => {
    const store = new PostgresIngestStore(() =>
      fakeClient(statements, async ({ text }) => {
        if (text.includes('insert into "ingest_events"')) throw databaseError('lock timeout', '55P03');
        return [];
      })
    );
    const failure = await store.insertNew([eventFrom('a')]).catch((err: unknown) => err);

    expect(failure).toBeInstanceOf(StoreError);
    expect(JSON.stringify(errorFields(failure))).toContain('lock timeout (55P03)');
    expect(JSON.stringify(errorFields(failure))).not.toContain(PRIVATE_TEXT);
  });

  it('gives up on a database that does not answer, and connects again', async () => {
    vi.useFakeTimers();
    const stuckClient = fakeClient(statements, () => new Promise(() => undefined));
    const connect = vi.fn(() => fakeClient(statements)).mockReturnValueOnce(stuckClient);
    const store = new PostgresIngestStore(connect);
    const failure = store.markChecked().catch((err: unknown) => err);
    await vi.advanceTimersByTimeAsync(OPERATION_TIMEOUT_MS);

    expect(await failure).toMatchObject({ message: expect.stringContaining('did not answer') });
    expect(stuckClient.end).toHaveBeenCalled();
    await expect(store.markChecked()).resolves.toBeUndefined();
    expect(connect).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['a missing table', databaseError('no such relation', '42P01'), 'lacks the greenfield ingest tables'],
    ['a database that is down', databaseError('connect refused', 'ECONNREFUSED'), 'connect refused'],
  ])('says at startup which it is: %s', async (_label, error, message) => {
    const store = new PostgresIngestStore(() =>
      fakeClient(statements, async () => {
        throw error;
      })
    );
    await expect(store.assertReady()).rejects.toThrow(message);
  });
});
