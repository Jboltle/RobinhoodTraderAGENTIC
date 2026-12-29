# RelayDesk signal shape: activity items and `signalEvents`

Prepared 2026-12-29. Field reference for the RelayDesk ingest worker and its mapper to a **Callout** ([`CONTEXT.md`](../../CONTEXT.md)). It describes what we know, how we know it, and what is still TBD.

## 1. Bottom line

1. **Most entries can be mapped, but not all.** Of 1,740 entries, 1,102 (63%) carry `symbol`, `contract`, `direction` and `alertPrice`. Of the other 638, 633 come from seven signals that never send a contract. Among signals that do name contracts, 1,102 of 1,107 entries can be mapped.
2. **There are no structured exits.** No exit or trim `eventType` exists in the data. Messages about an existing position arrive as `source_message` items with `symbol`, `contract` and `alertId` all `null`, so the only trade detail is in the message text. A mapper built on the structured fields can open positions but not close them. The text is usable: 86% of trim and exit messages name a contract the Caller had entered (section 5).
3. **Nothing marks an Average.** They seem to arrive as messages rather than entries, but that is not proven (section 5).
4. **One Caller can have several `signalId`s.** RelayDesk splits a Caller by risk label, and their messages arrive under only one of the ids. Match exits by Caller, not by `signalId`.
5. **The WebSocket can't replace `/api/activity`.** Its signal frames have no contract, price, Caller or alert id.
6. **`signalEvents` is a flag the client sends** when it authenticates the WebSocket. The frames it turns on are named `signal_received` and `signal_rejected`.

## 2. Evidence

| Tag | Meaning |
| --- | --- |
| **live** | Received from RelayDesk on 2026-12-29: an authenticated `GET /api/activity` response (HTTP 200), or a WebSocket frame |
| **bundle** | Read from RelayDesk's public JavaScript; shows what the client expects, not what the server sends |
| **inferred** | Our reading; no payload confirms it |
| **TBD** | Unknown |

The counts come from scripts run over the original capture files. Those files hold paid-room content, so they are not in this repository.

| Source | What it gave |
| --- | --- |
| Activity capture, 2026-12-29 | 7,750 distinct items dated 2026-11-12 to 2026-12-29. The tool paged back through history, so this says nothing about delay |
| Live run with the [PR #27](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/27) listener, 20:25 to 21:05 UTC the same day | 40 activity items, 15 of them new, and 3 signal frames |
| [App architecture reference](https://github.com/Jboltle/RobinhoodTraderAGENTIC/blob/17de169540f55ad7c9f0f1689fb6fc4e5367ba1f/docs/reference/relaydesk/APP-ARCHITECTURE.md#6-real-time-layer) ([PR #15](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/15)) | The bundle evidence |

Together the captures hold 7,790 distinct items:

| `kind` | `eventType` | Items |
| --- | --- | --- |
| `signal` | `entry` | 1,740 |
| `signal` | `unknown` | 11 |
| `source_observation` | `source_message` | 6,039, of which 3,870 have `reasonCode: management` |

Counts marked "first capture" below cover its 7,750 items only.

Example values are invented. Real rows must not be committed; this repository is public.

## 3. `GET /api/activity`

### 3.1 Envelope

| Field | Type | Evidence | Notes |
| --- | --- | --- | --- |
| `activityEnabled` | boolean | live | `true` |
| `items` | array | live | Two item kinds, below |
| `nextCursor` | string | live | Opaque token of about 200 characters. Sent back as `?cursor=`. The end-of-list value and lifetime are TBD |

Items come newest first, 25 to a page. A typical full weekday has about 236 items. The busiest 24 hours had 453 and the busiest 30 seconds had 35, so a poller must be ready to read more than one page.

### 3.2 Fields on both kinds

| Field | Type | Evidence | Notes |
| --- | --- | --- | --- |
| `id` | string | live | `signal:<uuid>` or `source:production:source-message:<hash>`. Stable: 350 ids were seen more than once in the first capture, with no field changed. Use as `external_id` |
| `kind` | string | live | `signal` or `source_observation`. Discriminates the two shapes |
| `eventType` | string | live | `entry`, `source_message`, `unknown` (see 3.3) |
| `occurredAt` | string | live | ISO 8601, UTC, milliseconds. Whether it is the Discord post time or RelayDesk's receive time is TBD |
| `signalId` | string | live | UUID of the RelayDesk signal. One Caller can have up to three, one per risk label, so it is not a Caller id. No Discord author id was seen |
| `signalName` | string | live | Display name. Some end in `— High Risk` (441 entries) or `— Speculative` (85). It is the only risk label on an entry. **Take it from `kind: signal` items only:** the messages of the same `signalId` usually carry a different name. See section 5 |
| `sourceId` | string or null | live | UUID on `source_observation`, `null` on `signal` |
| `symbol` | string or null | live | Underlying ticker. `null` on 633 entries and every `source_observation` |
| `contract` | string or null | live | `null` on the same items as `symbol`. See 3.5 |
| `alertId` | string or null | live | `strat-…` on `signal`, `null` on `source_observation`. Unique per alert, not per strategy: no two items share one |
| `state` | string | live | See 3.6 |
| `title` | string | live | UI copy. Equals `signalName` on the entry inspected |
| `summary` | string | live | UI copy, not the Caller's words |
| `reasonCode` | string or null | live | `null` on every entry, `wrong_shape` on `unknown`. Values on `source_message` are in 3.4 |
| `reasonCategory` | string or null | live | `null` on entries, `input` on `unknown`, `parser` on `source_message` |
| `counts` | object | live | See 3.6 |
| `bots` | array | live | One element per bot attached to the alert. See 3.6 |
| `signalHasHistoryPage` | boolean | live | `true` |

### 3.3 Only on `kind: "signal"`

| Field | Type | Evidence | Notes |
| --- | --- | --- | --- |
| `recordScope` | string | live | `versioned`. Absent on `unknown` items |
| `direction` | string or null | live | `call` or `put`, always matching `contract`. `null` when there is no contract |
| `alertPrice` | string or null | live | Decimal as a **string**, such as `"1.25"`. Fits the option premium: across 1,095 prices in the first capture, none equals the strike and none is above a quarter of it |
| `alertPriceSource` | string or null | live | `stated_entry`, or `null` when there is no price |
| `alertPriceHigh` | string or null | live | A string on 5 entries. Probably the top of a stated price range (inferred) |
| `alertPriceMissingReason` | string or null | live | `not_in_alert` on all 638 entries without a price |

These keys are absent, not `null`, on `source_observation` items.

**Entries without a contract.** On 633 entries `symbol`, `contract`, `direction` and `alertPrice` are all `null`. All of them come from seven signals that never send a contract; no other signal sends a single one. RelayDesk bots have their own symbol and strike settings, so these signals probably say only when to trade and leave the contract to the bot (inferred). Another 5 entries have a contract but no price.

**`unknown` items.** All 11 have a symbol, a contract and an `alertId`, but no direction or price, with `state: "needs_correction"`. Don't trade them.

### 3.4 Only on `kind: "source_observation"`

| Field | Type | Evidence | Notes |
| --- | --- | --- | --- |
| `suggestedAction` | TBD | live (`null` only) | |
| `messagePreview` | string | live | **The Caller's message text.** Never log it or commit it |
| `messagePreviewTruncated` | boolean | live | Both values seen. `true` on 152 of 6,006 in the first capture. Cut messages were about 500 characters long |

These keys are absent on `signal` items, so an entry does not carry the original message.

`reasonCode` on these items, first capture:

| Value | Items |
| --- | --- |
| `management` | 3,844 |
| `no_entry_recognized` | 821 |
| `market_commentary` | 630 |
| `expiration_recap` | 391 |
| `parser_unrecognized` | 299 |
| `no_entry_pattern` | 17 |
| `ambiguous`, `invalid_contract` | 2 each |

Exit wording is not limited to `management`. A loose word search also found it in 285 items with other codes, 106 of them `parser_unrecognized`.

### 3.5 `contract`

The form seen is `<SYMBOL> <YYYY-MM-DD> <strike> <CALL or PUT>`, for example `XYZ 2027-01-15 100 CALL`. All 1,107 contracts on entries have this form, including index symbols and strikes with one or two decimals. No multi-leg contract was seen. Parse it strictly and mark the event `failed` on a mismatch rather than guessing.

### 3.6 `state`, `counts` and `bots`

| `state` | Seen on |
| --- | --- |
| `decisions_complete`, `no_bots_connected`, `outcome_unavailable` | Entries |
| `needs_correction` | `unknown` items |
| `source_message`, `needs_attention` | `source_message` items |

On entries, `state` and `counts` appear to describe what the account's **RelayDesk bots** did with the alert, not whether the alert is valid (inferred), so the mapper should not gate on them. `no_bots_connected` means no bot was connected when the alert arrived.

`counts` holds integers `expected`, `orderPlaced`, `queued`, `didNotTrade`, `couldNotPlace` and `outcomeUnavailable`, plus `byState` with these integer keys: `checking`, `did_not_trade`, `take_profit_skipped`, `could_not_place`, `confirming`, `order_placed`, `waiting_for_fill`, `partially_filled`, `filled`, `not_filled`, `order_rejected`, `trade_closed`, `outcome_unavailable`.

Each element of `bots` says what one of the account's bots did: strings `botId`, `botType`, `botName`, `state` and `reason`; string or null `reasonCode`, `reasonCategory`, `mode`, `symbol` and `tradeId`; and `contract`, `evidence` and `action`, only ever `null`. A bot that traded also has a `linkedTrade` object with its fill and exit. This is the account's private trading data, and a mapper needs none of it.

### 3.7 Examples (invented values, observed shape)

An entry:

```json
{
  "id": "signal:00000000-0000-4000-8000-000000000001",
  "kind": "signal",
  "recordScope": "versioned",
  "eventType": "entry",
  "occurredAt": "2026-01-05T15:30:00.000Z",
  "signalId": "00000000-0000-4000-8000-000000000002",
  "signalName": "Example Caller",
  "sourceId": null,
  "symbol": "XYZ",
  "contract": "XYZ 2027-01-15 100 CALL",
  "direction": "call",
  "alertPrice": "1.25",
  "alertPriceSource": "stated_entry",
  "alertPriceHigh": null,
  "alertPriceMissingReason": null,
  "alertId": "strat-example",
  "state": "no_bots_connected",
  "title": "Example Caller",
  "summary": "No bots were connected for your account when this alert arrived.",
  "reasonCode": null,
  "reasonCategory": null,
  "counts": {
    "expected": 0,
    "byState": { "checking": 0, "order_placed": 0, "filled": 0 },
    "orderPlaced": 0,
    "queued": 0,
    "didNotTrade": 0,
    "couldNotPlace": 0,
    "outcomeUnavailable": 0
  },
  "bots": [],
  "signalHasHistoryPage": true
}
```

A message about a position the Caller already holds (`byState` is shortened in both examples):

```json
{
  "id": "source:production:source-message:examplehash",
  "kind": "source_observation",
  "eventType": "source_message",
  "occurredAt": "2026-01-05T16:00:00.000Z",
  "signalId": "00000000-0000-4000-8000-000000000002",
  "signalName": "Example Caller",
  "sourceId": "00000000-0000-4000-8000-000000000003",
  "symbol": null,
  "contract": null,
  "alertId": null,
  "state": "source_message",
  "title": "Existing position message",
  "summary": "This message concerned an existing position. No new entry order was sent.",
  "reasonCode": "management",
  "reasonCategory": "parser",
  "suggestedAction": null,
  "messagePreview": "<caller message text>",
  "messagePreviewTruncated": true,
  "counts": {
    "byState": { "checking": 0, "order_placed": 0, "filled": 0 },
    "expected": 0,
    "orderPlaced": 0,
    "queued": 0,
    "didNotTrade": 0,
    "couldNotPlace": 0,
    "outcomeUnavailable": 0
  },
  "bots": [],
  "signalHasHistoryPage": true
}
```

## 4. WebSocket and `signalEvents`

Steps 1 to 3 and the signal frames below are **live**. Step 4 is **bundle** evidence.

1. The client opens one socket to `/ws` on `app.relaydesk.io`.
2. It sends `{ "type": "auth", "token": "<Firebase ID token>", "signalEvents": true }`. Without the flag, the signal feed is not requested.
3. The server answers `authenticated`, `auth_error` or `auth_required`.
4. The client sends `{ "type": "ping" }` every 25 seconds and ignores `pong`.

Signal frames, from 2 `signal_received` and 1 `signal_rejected`:

| Field | Type | Notes |
| --- | --- | --- |
| `v` | `1` | The client refetches everything on any other version (bundle) |
| `event` | string | `signal_received` or `signal_rejected` |
| `ts` | string | ISO 8601 with nanoseconds. The send time, not the alert time |
| `trace_id`, `user_id`, `bot_id`, `broker_connection_id` | string | Identify the account and its bot |
| `data` on `signal_received` | object | `action`, `direction`, `symbol` |
| `data` on `signal_rejected` | object | `reason`, `rule` |

**A signal frame can't be traded or matched.** It has no contract, price, Caller or alert id, and no value in it equals an id from `/api/activity`. It appears to report an alert reaching one of the account's own bots, with one frame per bot (inferred). In the live run, the entry with bots attached had a frame for two of them, within 0.1 seconds of its `occurredAt`. The other bots on it, which had been ruled out by their settings or were inactive, had none. The entry with no bot attached had no frame, and neither did any text message.

So ingest from `/api/activity`. At most, use a signal frame as a prompt to poll early.

The socket also sent `connected`, `market_indices`, `position_updates_batch` and `news_article`, plus `entry_filled`, `partial_exit`, `sl_triggered`, `exit_requested` and `closed`. Those last five carry `user_id` and `trade_id`, so they look like the account's own RelayDesk trades (inferred). Don't treat them as Caller exits.

## 5. Mapping to a Callout

Target: `CalloutSchema` in [`server/src/shared/types.ts`](../../server/src/shared/types.ts).

| Callout | From | Status |
| --- | --- | --- |
| `action: "buy"` | `eventType === "entry"`, with kind `signal` and a `null` `reasonCode`, as on all 1,740 entries | Ready |
| `ticker` | `symbol`, which must equal the symbol in `contract` | Ready |
| `option` | `contract`; the type must agree with `direction` | Ready |
| `limitPrice` | `alertPrice` as a number | Ready. An entry without a usable price is stored and not traded: a `null` limit would become a market order |
| Caller | `signalId`, through a table that groups the ids of one Caller | **Partial.** One Caller can have up to three ids, so following one id does not follow the whole Caller. They can be grouped by name; see below. Existing Following settings hold Discord author ids, so they need a mapping too |
| Staleness check | `occurredAt` | Ready, subject to its meaning (3.2) |
| `isAddition` | No such field | **Risk.** An Average must never be copied, and nothing separates one from a new entry. A Caller entered the same contract again 103 times. About half were copies seconds apart, and none came within 5 minutes of a message announcing an Average. The safe rule is to skip a second entry while the Caller's trade in that contract is open |
| `isLotto`, `positionSize`, `sizeHint` | No such field, and entries carry no Caller text to read them from | **Gap.** The only hint is the risk suffix on `signalName` (3.2). Both suffixes line up with lottos: a "lotto" note appeared on about half of the messages matched to trades with a suffix, and on none for trades without one. Treating both as lottos is the cautious reading |
| `action: "sell"`, `exitPortion` | No structured source | **Gap.** Only `messagePreview` can supply them. See below |

**Grouping `signalId`s into Callers.** No field says which ids belong together, but the names on `kind: signal` items do so cleanly. Each of the 35 ids with entries has one name, and no two share one. All 15 names with a risk label end in exactly ` — High Risk` or ` — Speculative`, with an em dash between spaces. Without the label, the 35 names form 20 groups: 8 with one id, 9 with two and 3 with three. Two ids, both in one group, are marked `(Testing)`.

- **Never name a `signalId` from a message.** 12 ids post messages. For 10 of the 11 that also have entries, the message name would put the id in the wrong group. The twelfth has no entries, so it can't be grouped.
- **Attach messages by `signalId`.** At most one id in each group posts messages, and it is always the one without a risk label.
- **Some Callers never post a message.** Apart from the test ids and the seven signals without contracts, one group has entries but no messages, so its exits can't be copied from this feed.

**Exits from message text.** Of the 3,870 `management` items, 1,925 announce a trim or an exit. Matched to the same Caller's earlier entries:

| Result | Share |
| --- | --- |
| Names the full contract, and the Caller has an entry in it | 86.4% |
| Same, but the Caller had already closed it | 0.4% |
| Contract not fully named, one open trade fits | 4.4% |
| Several open trades fit | 2.4% |
| No captured entry fits | 6.4% |

- **Bot cards match far better than free text.** Two Callers' bots post most of these messages, and 96% of theirs match. Of the rest, 37% do.
- **Match by Caller.** For 47% of the messages that match on the full contract, the entry exists only under another of the Caller's `signalId`s.
- **Don't fall back to the newest entry.** It was the right one only 45% of the time.
- **"Close or trim" alerts are not exits.** Another 1,707 items are automatic price updates that say "Close or trim & set SL to breakeven", up to 53 for one contract. Most name a contract that matches, so they need their own rule.
- **Closes can be posted twice,** as two cards seconds apart. The second must do nothing.
- **Don't filter on `management` alone.** Another 190 trims and exits have other reason codes.

**"Sold X of Y" is a running total.** X is everything the Caller has sold so far, not the size of the latest sale:

- All 1,136 trim cards that say how many contracts are still running give exactly Y minus X.
- Of 929 cards that follow another card for the same contract, 896 repeat Y with a higher X. None restarts from what was left.

**Don't size a User's trim from X and Y.** A Caller's own trim sells the User's fixed percentage of what is left (owner's decision, 2026-12-29). Selling X/Y of what is still held on every card would sell too much from the second card on.

The numbers still matter for one check. On 15 of the 929 cards X had not changed, so the Caller had sold nothing new and the card should not trigger another trim. On 12, Y had grown, probably because the Caller bought more (inferred). On 6, X or Y had dropped, with no known reason.

**The same call can arrive twice.** Some signals are near copies of another. Within 60 seconds, 50 pairs of entries from different signals had the same contract, usually at the same price and 7 to 20 seconds apart. Each copy has its own `id` and `alertId`, so de-duplicating by id does not catch them. Following both signals would trade the call twice.

## 6. Zod sketch

For Zod 4, the version `server/` uses. `tbd` marks a field whose type has not been observed; replace each one when a fixture proves it.

This sketch describes what RelayDesk sends. It does not decide what is safe to trade: that is `RelayDeskAlertSchema` in `server/src/relaydesk/alert.ts` ([PR #21](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/21)), which is stricter on prices, dates and contract text.

Three choices are deliberate:

- **Loose objects**, so new RelayDesk fields survive into the stored `raw` JSON.
- **Open strings for enums**, so a new `state` or `reasonCode` does not drop an entry.
- **Items parsed one at a time**, so one bad row does not lose the page.

```ts
import { z } from 'zod';

const tbd = z.unknown().optional();

const decimalString = z.string().regex(/^\d+(\.\d+)?$/);
const count = z.number().int().nonnegative();

export const ActivityPageSchema = z.looseObject({
  activityEnabled: z.boolean(),
  items: z.array(z.unknown()),
  nextCursor: z.string().nullish(), // TBD: end-of-list value
});

const ActivityCountsSchema = z.looseObject({
  byState: z.record(z.string(), count),
  expected: count,
  orderPlaced: count,
  queued: count,
  didNotTrade: count,
  couldNotPlace: count,
  outcomeUnavailable: count,
});

const activityItemBase = {
  id: z.string().min(1),
  eventType: z.string(),
  occurredAt: z.iso.datetime(),
  signalId: z.string().min(1),
  signalName: z.string(),
  sourceId: z.string().nullable(),
  symbol: z.string().nullable(),
  contract: z.string().nullable(),
  alertId: z.string().nullable(),
  state: z.string(),
  title: z.string(),
  summary: z.string(),
  reasonCode: z.string().nullable(),
  reasonCategory: z.string().nullable(),
  counts: ActivityCountsSchema,
  bots: z.array(z.unknown()), // described in 3.6; not needed for mapping
  signalHasHistoryPage: z.boolean(),
};

export const SignalItemSchema = z.looseObject({
  ...activityItemBase,
  kind: z.literal('signal'),
  recordScope: z.string().optional(),
  direction: z.string().nullish(), // 'call' | 'put'
  alertPrice: decimalString.nullish(), // zero passes here; the mapper rejects it
  alertPriceSource: z.string().nullish(),
  alertPriceHigh: z.string().nullish(),
  alertPriceMissingReason: z.string().nullish(),
});

export const SourceObservationItemSchema = z.looseObject({
  ...activityItemBase,
  kind: z.literal('source_observation'),
  suggestedAction: tbd,
  messagePreview: z.string(),
  messagePreviewTruncated: z.boolean(),
});

export const ActivityItemSchema = z.discriminatedUnion('kind', [
  SignalItemSchema,
  SourceObservationItemSchema,
]);
export type ActivityItem = z.infer<typeof ActivityItemSchema>;

const signalFrameBase = {
  v: z.literal(1),
  ts: z.string(), // nanosecond precision
  trace_id: z.string().optional(),
  user_id: z.string().optional(),
  bot_id: z.string().optional(),
  broker_connection_id: z.string().optional(),
};

export const SignalFrameSchema = z.discriminatedUnion('event', [
  z.looseObject({
    ...signalFrameBase,
    event: z.literal('signal_received'),
    data: z.looseObject({ action: z.string(), direction: z.string(), symbol: z.string() }),
  }),
  z.looseObject({
    ...signalFrameBase,
    event: z.literal('signal_rejected'),
    data: z.looseObject({ reason: z.string(), rule: z.string() }),
  }),
]);
```

## 7. Closing the TBDs

### Capture with the PR #27 listener

Use `listen-signals.mjs` from [PR #27](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/27). It re-reads the newest activity page on every poll, sends the sign-in message that turns on signal events, and records an item again when its contents change.

Do not use the tooling on PR #16 for this:

| File | Problem | Effect |
| --- | --- | --- |
| `capture-api-endpoints.mjs` | `listenActivity` keeps `nextCursor` and sends it on the next poll | After the first poll it pages back through history. New alerts are missed, and `at` minus `occurredAt` is not latency |
| `capture-api-endpoints.mjs` | Never sends the `auth` message with `signalEvents: true` | The signal feed is never requested |
| `capture-api-endpoints.mjs` | `isTradeRelevantActivityItem` matches words such as "order" and "entry" in `summary` | "No new entry order was sent" counts as a `signal_candidate`, so that count is not a count of trades |
| `parse-har.mjs` | WebSocket samples keep sent frames unredacted, and only the first 20 frames of each socket | A Firebase ID token could be committed, and signal frames are likely to be missed |

### Open questions

1. Does an Average ever arrive as an entry? Nothing seen so far shows one, but some repeat entries are unexplained.
2. What do the seven signals without contracts represent, and does any RelayDesk response say which contract to use?
3. Do names keep grouping `signalId`s correctly? They did for the whole capture, but no field confirms it, and a rename would break it.
4. What does `nextCursor` hold at the end of the list, and how long does a cursor stay valid?
5. Does every entry that reaches a running bot get a socket frame? The live run had one example.
6. What does `/api/signals/{id}/history` return? The path itself is inferred, and no body has been recorded.

Commit only fixtures with invented ids, names, prices and message text. For what RelayDesk permits, see the Terms of Service section of the feasibility note in [PR #25](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/25).
