import { afterEach, describe, expect, it, vi } from 'vitest';

import { DatabaseError } from '../../db/errors.js';
import type { Judgement, StoredEvent } from '../judge.js';
import { PLAN_BATCH_SIZE, createPlanner, startPlanner, type PlannerQueue } from '../planner.js';
import type { PlanOutcome } from '../queue.js';
import { NOW, entryEvent, secondsAgo } from './events.js';

const PLANNED: PlanOutcome = { kind: 'planned' };
const CONNECTION_LOST = new DatabaseError('The database did not answer. Try again in a moment.', true, null);
const REFUSED = new DatabaseError('The database could not do that. The reason is in the server log.', false, null);

interface FakeQueue extends PlannerQueue {
  readonly events: Map<string, StoredEvent>;
  readonly saved: Map<string, Judgement>;
}

/** Holds events in memory; `plan` can be made to fail or to answer something else per event. */
function fakeQueue(ids: readonly string[], onPlan: (id: string) => PlanOutcome = () => PLANNED): FakeQueue {
  const events = new Map(ids.map((id) => [id, entryEvent({}, { id })]));
  const saved = new Map<string, Judgement>();
  return {
    events,
    saved,
    listPending: async (skip, limit) =>
      [...events.keys()].filter((id) => !saved.has(id) && !skip.includes(id)).slice(0, limit),
    claim: async (id) => events.get(id) ?? null,
    plan: async (event, judgement) => {
      const outcome = onPlan(event.id);
      if (outcome.kind === 'planned') saved.set(event.id, judgement);
      return outcome;
    },
    listen: async () => false,
  };
}

const failing = (badId: string, err: Error) => (id: string) => {
  if (id === badId) throw err;
  return PLANNED;
};

describe('createPlanner', () => {
  afterEach(() => vi.useRealTimers());

  it('plans every pending event, more than one batch of them', async () => {
    const queue = fakeQueue(Array.from({ length: PLAN_BATCH_SIZE * 2 + 1 }, (_, index) => `event-${index}`));
    expect(await createPlanner({ queue, now: () => NOW }).drain()).toBe(PLAN_BATCH_SIZE * 2 + 1);
    expect(queue.saved.size).toBe(PLAN_BATCH_SIZE * 2 + 1);
  });

  it('does not let an event that keeps failing stop the ones after it', async () => {
    const queue = fakeQueue(['bad', 'good'], failing('bad', REFUSED));
    expect(await createPlanner({ queue, now: () => NOW }).drain()).toBe(1);
    expect([...queue.saved.keys()]).toEqual(['good']);
  });

  it('tries a failed event again, ever later', async () => {
    let now = NOW;
    const onPlan = vi.fn(failing('bad', REFUSED));
    const planner = createPlanner({ queue: fakeQueue(['bad'], onPlan), now: () => now });
    const triesAfter = async (seconds: number) => {
      now = secondsAgo(-seconds);
      await planner.drain();
      return onPlan.mock.calls.length;
    };
    expect([await triesAfter(0), await triesAfter(0.5), await triesAfter(1), await triesAfter(2.5), await triesAfter(3)]).toEqual([
      1, 1, 2, 2, 3,
    ]);
  });

  it('stops the round when the connection is gone, and goes on after it with the next event', async () => {
    const queue = fakeQueue(['first', 'second'], failing('first', CONNECTION_LOST));
    const planner = createPlanner({ queue, now: () => NOW });
    expect(await planner.drain()).toBe(0);
    expect(await planner.drain()).toBe(1);
    expect([...queue.saved.keys()]).toEqual(['second']);
  });

  it('judges again, on a fresh read, when the feed moved to another Caller', async () => {
    let answers = 0;
    const queue = fakeQueue(['moved'], () => (answers++ === 0 ? { kind: 'caller_changed' } : PLANNED));
    const claim = vi.spyOn(queue, 'claim');
    expect(await createPlanner({ queue, now: () => NOW }).drain()).toBe(1);
    expect(claim).toHaveBeenCalledTimes(2);
  });

  it('gives up for now on an event whose Caller never settles', async () => {
    const onPlan = vi.fn((): PlanOutcome => ({ kind: 'caller_changed' }));
    expect(await createPlanner({ queue: fakeQueue(['moving'], onPlan), now: () => NOW }).drain()).toBe(0);
    expect(onPlan).toHaveBeenCalledTimes(3);
  });

  it('leaves an event that another trader took', async () => {
    const queue = fakeQueue(['theirs']);
    queue.claim = async () => null;
    expect(await createPlanner({ queue, now: () => NOW }).drain()).toBe(0);
    expect(queue.saved.size).toBe(0);
  });

  it('judges by the time of the attempt: an entry that waited too long is missed', async () => {
    let now = NOW;
    let isDown = true;
    const queue = fakeQueue(['waited'], () => {
      if (isDown) throw REFUSED;
      return PLANNED;
    });
    const planner = createPlanner({ queue, now: () => now });
    await planner.drain();
    now = secondsAgo(-600);
    isDown = false;
    await planner.drain();
    expect(queue.saved.get('waited')?.verdict.disposition).toBe('missed');
  });
});

describe('startPlanner', () => {
  afterEach(() => vi.useRealTimers());

  it('keeps running when the queue cannot be read, and plans once it can', async () => {
    vi.useFakeTimers();
    const queue = fakeQueue(['event']);
    const readable = queue.listPending;
    queue.listPending = async () => {
      throw CONNECTION_LOST;
    };
    const { stop } = startPlanner({ queue, now: () => NOW });
    await vi.advanceTimersByTimeAsync(0);
    expect(queue.saved.size).toBe(0);

    queue.listPending = readable;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(queue.saved.size).toBe(1);
    stop();
  });

  it('plans at once when the worker says an event was stored', async () => {
    vi.useFakeTimers();
    const queue = fakeQueue([]);
    let wake = (): void => {};
    queue.listen = async (onWake) => {
      wake = onWake;
      return true;
    };
    const { stop } = startPlanner({ queue, now: () => NOW });
    await vi.advanceTimersByTimeAsync(0);
    queue.events.set('new', entryEvent({}, { id: 'new' }));
    wake();
    await vi.advanceTimersByTimeAsync(0);
    expect(queue.saved.size).toBe(1);
    stop();
  });
});
