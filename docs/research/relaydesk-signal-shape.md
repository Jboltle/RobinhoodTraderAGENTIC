# RelayDesk signal shape: activity items and `signalEvents`

Prepared 2026-12-29. Field reference for the RelayDesk ingest worker and its mapper to a **Callout** ([`CONTEXT.md`](../../CONTEXT.md)). It describes what we know, how we know it, and what is still TBD.

## 1. Bottom line

1. **Entries are structured enough to map.** An activity item with `eventType: "entry"` carries `symbol`, `contract`, `direction`, `alertPrice` and a stable `id`.
2. **Exits are not proven.** No exit or trim `eventType` has been seen. The one message about an existing position that we can inspect has `symbol: null`, `contract: null` and only a truncated text preview. A mapper built on this evidence can open positions but not close them.
3. **`signalEvents` is not a frame or a field to look for in received data.** It is a flag the client sends when it authenticates the WebSocket. The frames it turns on are named `signal_received` and `signal_rejected`.
4. **No WebSocket frame has been captured.** The payload of those two events is entirely TBD.

## 2. Evidence

| Tag | Meaning |
| --- | --- |
| **live** | In an authenticated `GET /api/activity` response (HTTP 200) on 2026-12-29 |
| **bundle** | Read from RelayDesk's public JavaScript; shows what the client expects, not what the server sends |
| **inferred** | Our reading; no payload confirms it |
| **TBD** | Unknown until the capture in section 7 |

Sources:

- Capture tooling and its README, on [PR #16](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/16): [`discord-test/relaydesk-capture/`](https://github.com/Jboltle/RobinhoodTraderAGENTIC/tree/fadc14228db895a72d2c60156659ba9b3aeaddf4/discord-test/relaydesk-capture).
- The session that ran that tooling on 2026-12-29. Its output files are gitignored and exist only on the machine that ran it. The **live** rows here come from the items and counts printed during the session, not from the full files. Only a few items were printed in full.
- The real-time section of the [app architecture reference](https://github.com/Jboltle/RobinhoodTraderAGENTIC/blob/17de169540f55ad7c9f0f1689fb6fc4e5367ba1f/docs/reference/relaydesk/APP-ARCHITECTURE.md#6-real-time-layer) ([PR #15](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/15)).

The capture log held 5,300 activity rows. The listener was restarted several times and only de-duplicates within one run, so these are rows, not distinct events.

| Rows with | Count |
| --- | --- |
| `alertId` | 1,307 |
| `symbol` or `contract` | 857 |
| `contract` | 846 |
| `counts.orderPlaced > 0` | 0 |

About 450 rows have an `alertId` but no `symbol` or `contract`. What they are is TBD.

Example values below are invented. Real rows contain paid-room content and must not be committed; this repository is public.

## 3. `GET /api/activity`

### 3.1 Envelope

| Field | Type | Evidence | Notes |
| --- | --- | --- | --- |
| `activityEnabled` | boolean | live | `true` |
| `items` | array | live | Two item kinds, below |
| `nextCursor` | string | live | Opaque token of roughly 200 characters. Sent back as `?cursor=`. The end-of-list value and lifetime are TBD |

### 3.2 Fields on both kinds

| Field | Type | Evidence | Notes |
| --- | --- | --- | --- |
| `id` | string | live | `signal:<uuid>` or `source:production:source-message:<hash>`. The same ids came back on later polls. Use as `external_id` |
| `kind` | string | live | `signal` or `source_observation`. Discriminates the two shapes |
| `eventType` | string | live | `entry`, `source_message`, `unknown`. Which `kind` carries `unknown` is TBD |
| `occurredAt` | string | live | ISO 8601, UTC, milliseconds. Whether it is the Discord post time or RelayDesk's receive time is TBD |
| `signalId` | string | live | UUID of the RelayDesk signal, our nearest thing to a Caller id. No Discord author id was seen |
| `signalName` | string | live | Display name |
| `sourceId` | string or null | live | UUID on `source_observation`, `null` on `signal` |
| `symbol` | string or null | live | Underlying ticker |
| `contract` | string or null | live | See 3.5 |
| `alertId` | string or null | live | `strat-…` on `signal`, `null` on `source_observation` |
| `state` | string | live | See 3.6 |
| `title` | string | live | UI copy. Equals `signalName` on the entry inspected |
| `summary` | string | live | UI copy, not the Caller's words |
| `reasonCode` | string or null | live | `no_entry_recognized`, `management`, `null` |
| `reasonCategory` | string or null | live | `parser`, `null` |
| `counts` | object | live | See 3.6 |
| `bots` | array | live | Always empty in the items inspected. Element shape TBD |
| `signalHasHistoryPage` | boolean | live | `true` |

### 3.3 Only on `kind: "signal"`

| Field | Type | Evidence | Notes |
| --- | --- | --- | --- |
| `recordScope` | string | live | `versioned` |
| `direction` | string | live | `call`. `put` is inferred. The value for a non-option alert is TBD |
| `alertPrice` | string | live | Decimal as a **string**, such as `"1.25"`. Read as the option premium (inferred) |
| `alertPriceSource` | string | live | `stated_entry`. Other values TBD |
| `alertPriceHigh` | TBD | live (`null` only) | Probably the top of a stated price range (inferred) |
| `alertPriceMissingReason` | TBD | live (`null` only) | Probably set when `alertPrice` is absent (inferred) |

These keys are absent, not `null`, on the `source_observation` items inspected.

### 3.4 Only on `kind: "source_observation"`

| Field | Type | Evidence | Notes |
| --- | --- | --- | --- |
| `suggestedAction` | TBD | live (`null` only) | |
| `messagePreview` | string | live | **The Caller's message text.** Never log it or commit it |
| `messagePreviewTruncated` | boolean | live | Both values seen. The length limit is TBD |

These keys are absent on the `signal` items inspected, so an entry does not carry the original message.

### 3.5 `contract`

The one form seen is `<SYMBOL> <YYYY-MM-DD> <strike> CALL`, for example `XYZ 2027-01-15 100 CALL`. `PUT`, fractional strikes, multi-leg contracts and index symbols are TBD. Parse it strictly and mark the event `failed` on a mismatch rather than guessing.

### 3.6 `state` and `counts`

`state` values seen (from a listing capped at 15 that returned six): `source_message`, `no_bots_connected`, `decisions_complete`, `needs_attention`, `outcome_unavailable`, `needs_correction`.

`state` and `counts` describe what the account's **RelayDesk bots** did with the alert. They say nothing about whether the alert is valid, so the mapper must not gate on them. `no_bots_connected` is the normal state for an account that only reads.

`counts` holds integers `expected`, `orderPlaced`, `queued`, `didNotTrade`, `couldNotPlace` and `outcomeUnavailable`, plus `byState` with these integer keys: `checking`, `did_not_trade`, `take_profit_skipped`, `could_not_place`, `confirming`, `order_placed`, `waiting_for_fill`, `partially_filled`, `filled`, `not_filled`, `order_rejected`, `trade_closed`, `outcome_unavailable`.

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

Everything here is **bundle** evidence. No frame has been received.

1. The client opens one socket to `/ws` on `app.relaydesk.io`.
2. It sends `{ "type": "auth", "token": "<Firebase ID token>", "signalEvents": true }`. Without the flag, the signal feed is not requested.
3. The server answers `authenticated`, `auth_error` or `auth_required`.
4. The client sends `{ "type": "ping" }` every 25 seconds and ignores `pong`.

Signal events use the engine envelope, which also carries fills and exits for the account's own RelayDesk trades:

| Field | Type | Notes |
| --- | --- | --- |
| `v` | `1` | The client refetches everything on any other version |
| `event` | string | `signal_received` and `signal_rejected` are the signal feed |
| `trade_id` | TBD | Whether it is null or absent on signal events is TBD |
| `ts` | TBD | Type and unit are TBD |
| `data` | TBD | Whether it matches an activity item, or carries `id`, `alertId`, `contract` or `alertPrice`, is TBD |

Until `data` is known, treat a signal frame as a prompt to fetch `/api/activity`, not as a trade. That also keeps one idempotency key, the activity `id`, for both transports.

## 5. Mapping to a Callout

Target: `CalloutSchema` in [`server/src/shared/types.ts`](../../server/src/shared/types.ts).

| Callout | From | Status |
| --- | --- | --- |
| `action: "buy"` | `eventType === "entry"` | Ready |
| `ticker` | `symbol`, which must equal the symbol in `contract` | Ready |
| `option` | `contract`; the type must agree with `direction` | Ready for calls; `PUT` is inferred |
| `limitPrice` | `alertPrice` as a number; `null` if absent | Ready, if the premium reading holds |
| Caller | `signalId` | Ready. Existing Following settings hold Discord author ids, so they need a mapping |
| Staleness check | `occurredAt` | Ready, subject to its meaning (3.2) |
| `isAddition` | No field seen | **Risk.** An Average must never be copied, and nothing seen separates one from a new entry |
| `isLotto`, `positionSize`, `sizeHint` | No field seen | TBD. `allowLottoTrades` cannot be enforced without the label |
| `action: "sell"`, `exitPortion` | No structured source seen | **Gap.** See section 1, point 2 |

## 6. Zod sketch

For Zod 4, the version `server/` uses. `tbd` marks a field whose type has not been observed; replace each one when a fixture proves it. Three choices are deliberate:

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
  bots: z.array(z.unknown()), // TBD: element shape
  signalHasHistoryPage: z.boolean(),
};

export const SignalItemSchema = z.looseObject({
  ...activityItemBase,
  kind: z.literal('signal'),
  recordScope: z.string().optional(),
  direction: z.string().nullish(), // TBD: 'put', and the non-option value
  alertPrice: decimalString.nullish(),
  alertPriceSource: z.string().nullish(), // TBD: values other than 'stated_entry'
  alertPriceHigh: tbd,
  alertPriceMissingReason: tbd,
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

const CONTRACT_PATTERN = /^([A-Z][A-Z0-9]{0,5}) (\d{4}-\d{2}-\d{2}) (\d+(?:\.\d+)?) (CALL|PUT)$/;

export const ContractTextSchema = z.string().transform((text, ctx) => {
  const match = CONTRACT_PATTERN.exec(text);
  if (!match) {
    ctx.addIssue({ code: 'custom', message: 'unrecognized contract text' });
    return z.NEVER;
  }
  const [, symbol, expiration, strike, optionType] = match;
  return {
    symbol,
    expiration,
    strike: Number(strike),
    optionType: optionType === 'CALL' ? ('call' as const) : ('put' as const),
  };
});

/** What the mapper accepts. Anything else is stored and not traded. */
export const RelayDeskAlertSchema = SignalItemSchema.extend({
  eventType: z.literal('entry'),
  symbol: z.string().min(1),
  contract: ContractTextSchema,
  direction: z.enum(['call', 'put']),
}).refine(
  (alert) =>
    alert.contract.symbol === alert.symbol && alert.contract.optionType === alert.direction,
  { error: 'contract disagrees with symbol or direction' }
);
export type RelayDeskAlert = z.infer<typeof RelayDeskAlertSchema>;

export const SignalFrameSchema = z.looseObject({
  v: z.literal(1),
  event: z.enum(['signal_received', 'signal_rejected']),
  trade_id: tbd,
  ts: tbd,
  data: tbd, // TBD: the whole signal payload
});
```

## 7. Closing the TBDs

### Fix the capture tooling first

As written, the tooling on PR #16 cannot answer the open questions:

| File | Problem | Effect |
| --- | --- | --- |
| `capture-api-endpoints.mjs` | The WebSocket client sends the token only as a header, never the `auth` message with `signalEvents: true` | The signal feed is never requested |
| `capture-api-endpoints.mjs` | `listenActivity` keeps `nextCursor` and sends it on the next poll | After the first poll it pages through the list instead of re-reading the newest page. New alerts are missed, and `at` minus `occurredAt` is not latency |
| `capture-api-endpoints.mjs` | `isTradeRelevantActivityItem` matches words such as "order" and "entry" in `summary` | "No new entry order was sent" counts as a `signal_candidate`, so that count (4,716) is not a count of trades |
| `parse-har.mjs` | WebSocket samples keep sent frames unredacted, and its suggested output name, `relaydesk-signals-summary.json`, is not gitignored | A Firebase ID token could be committed |
| `parse-har.mjs` | Keeps the first 20 frames of each socket, cut to 2,000 characters | Signal frames are likely to be missed |
| `README.md` | Says to look for `signalEvents` in `websocket_in` | Look for `"event":"signal_received"` |

### Then capture

`intercept.mjs` records the app's own socket, so it needs none of those fixes for WebSocket frames. The app only sends `signalEvents: true` when a page wants the signal feed, so keep Signals or Activity open; which of them turns it on is TBD. One regular-hours session that includes an entry and a trim or exit should answer, in this order:

1. How does an exit or trim appear: an `eventType`, a `management` observation, or only on the socket?
2. How does an Average appear, and can it be told apart from an entry?
3. What is in `data` on `signal_received`, and does it share an id with the activity item?
4. What do `eventType: "unknown"` and the rows with an `alertId` but no contract represent?
5. What do puts, fractional strikes, price ranges, lottos and missing prices look like?
6. What does `nextCursor` hold at the end of the list, and how long does a cursor stay valid?
7. What do `/api/activity/summary`, `/api/trades` and `/api/signals/{id}/history` return? No body from any of them has been recorded, and the history path itself is inferred.

Commit only fixtures with invented ids, names, prices and message text. Before any further capture, read the [Terms of Service note](https://github.com/Jboltle/RobinhoodTraderAGENTIC/blob/d2ef457c9ce184b8ecac626e182127a2e3c633d3/docs/reference/relaydesk/TRADING-FLOWS.md#13-terms-of-service-constraint) on [PR #12](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/12): RelayDesk's terms restrict reverse engineering and competing use.
