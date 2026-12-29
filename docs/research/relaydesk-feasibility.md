# RelayDesk feasibility: can its API replace the Discord Listener?

Phase 0 checklist. Prepared Dec 29, 2026. All times UTC.

| | |
| --- | --- |
| **Decision** | **TBD.** No go until checks 1 to 3 pass. That now waits only on the capture and live-run results. RelayDesk has given [written permission](#terms-of-service) to use its API. |
| Decided by / date | TBD |
| Capture file (JSONL or HAR) behind the decision | TBD |

**Where it stands**

- **Entries look usable.** RelayDesk's activity feed returns option entries with ticker, expiry, strike, call or put, and price in separate fields or one fixed-format string.
- **Exits are the biggest known risk.** No exit or trim event has been seen. Without them we could copy a Caller in but not out.
- **Live delivery is unproven.** Nothing yet shows a callout arriving while we were listening, and the WebSocket has never been connected.

## Evidence

| Source | What it supports |
| --- | --- |
| Signed-in REST capture, Dec 29, 13:44 to 19:26 with gaps, by the agent behind [PR #16](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/16) | Everything marked **Seen** |
| [`APP-ARCHITECTURE.md`](https://github.com/Jboltle/RobinhoodTraderAGENTIC/blob/17de169540f55ad7c9f0f1689fb6fc4e5367ba1f/docs/reference/relaydesk/APP-ARCHITECTURE.md) ([PR #15](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/15)) | What RelayDesk's web client is built to do, read from its public code. Not proof of what the server sends. |

The capture's JSONL is gitignored and was last seen on that agent's machine. This document was written from the agent's printed output, not from the file, so **Seen** findings are second-hand until someone reruns them on the file. There is no HAR.

| Status | Meaning |
| --- | --- |
| **Seen** | Appeared in the capture. Not a pass. |
| **Partial** | Some evidence, not enough to answer |
| **TBD** | No evidence yet |

"Settled by" says what is still needed: **JSONL** means the existing file should answer it, **new run** means a corrected capture during market hours ([fixes first](#fix-the-capture-script-before-the-next-run)).

## 1. Coverage

Does every callout visible in RelayDesk appear on REST, WebSocket or both, within N seconds?

Proposed N: **120 seconds**, end to end. The trader already records anything older as `missed` instead of trading it (`STALENESS_WINDOW_MS` in [`poller.ts`](../../server/src/trader/poller.ts)).

| # | Question | Status | What we know | Settled by |
| --- | --- | --- | --- | --- |
| 1.1 | Every callout on screen is in `GET /api/activity` | TBD | 846 captured rows carry a contract (rows, not distinct callouts). Never compared with the screen. | New run, with a list of on-screen callouts and times |
| 1.2 | Every callout on screen is on the WebSocket | TBD | Never connected | New run or HAR |
| 1.3 | REST delay is within N | TBD | Compare `at` (when we read it) with `occurredAt`, only for callouts posted during the run | JSONL if it holds any, otherwise new run |
| 1.4 | WebSocket delay is within N | TBD | | New run |
| 1.5 | Exits and trims are delivered as events | Partial, looks like a gap | Event types seen: `entry`, `source_message`, `unknown`. Some source messages are titled "Existing position message", which may be where exits land. | JSONL: read those rows and the `unknown` ones |

## 2. Structure

Can we build a `Callout` ([`types.ts`](../../server/src/shared/types.ts)) without an LLM?

The field names and formats below are from the capture. **The example contract, price and signal name are invented**, because this repo is public.

| # | We need | RelayDesk field | Status | Still open | Settled by |
| --- | --- | --- | --- | --- | --- |
| 2.1 | Ticker | `symbol`: `"ACME"` | Seen | How often it is null on an entry | JSONL |
| 2.2 | Strike, expiry, call or put | `contract`: `"ACME 2030-01-18 125 CALL"`; `direction`: `"call"` | Seen | Share of entries that parse; puts, decimal strikes, multi-leg | JSONL |
| 2.3 | Entry price | `alertPrice`: `"4.50"` (a string) | Seen | How often it is missing (`alertPriceMissingReason` exists); what `alertPriceHigh` means | JSONL |
| 2.4 | Side: Buy | `eventType`: `"entry"` | Seen | Whether an **Average** also arrives as `entry`. We never copy an Average, so one read as a Buy opens a position we should not have. | JSONL, checked against the Caller's posts |
| 2.5 | Side: Trim or Sell, and how much | None seen | TBD | Same gap as 1.5 | JSONL, then new run |
| 2.6 | Size | None seen | Partial | Not a blocker: `Callout` allows no size, and an option with none is sized as `small` | JSONL |
| 2.7 | Caller id | `signalId`, `signalName`: `"Example Alerts"` | Partial | No Discord author id seen, and Following matches on that id. Needs a `signalId` to Caller mapping, and proof that one signal is one Caller. | JSONL |
| 2.8 | Time posted | `occurredAt` | Seen | Whether it is the Discord post time or RelayDesk's processing time | New run |

## 3. Stability

Is there one permanent id per alert, so that nothing trades twice?

| # | Question | Status | What we know | Settled by |
| --- | --- | --- | --- | --- |
| 3.1 | Every item has an id | Seen | `signal:<uuid>` on entries, `source:production:source-message:<hash>` on messages | JSONL: count missing ids |
| 3.2 | The id stays the same between reads | Partial | Ids recur in the capture logs, but nobody has compared the two runs | JSONL: the file holds both |
| 3.3 | One callout has exactly one entry id | TBD | An edited or repeated post could produce a second one | JSONL: look for repeats of Caller, contract and time |
| 3.4 | An item's content is final once it appears | TBD | `state` and `counts` look like they change. The script stores only the first sighting. | New run |
| 3.5 | REST and WebSocket use the same id | TBD | Required if REST is to fill WebSocket gaps | New run |

## 4. Auth

Can a server stay signed in without a browser?

| # | Question | Status | What we know | Settled by |
| --- | --- | --- | --- | --- |
| 4.1 | A refresh token can be exchanged for a new ID token | Seen | Worked at 17:29 through `securetoken.googleapis.com`, valid for 3,600 seconds. An earlier attempt failed with `INVALID_REFRESH_TOKEN`. | Done once; repeat in new run |
| 4.2 | Refresh runs unattended | Partial | The capture was still writing at 19:26, almost an hour after that token expired, so it probably refreshed itself. No log line confirms it. | `rth-listen.log` beside the JSONL |
| 4.3 | How long the refresh token lasts, and what ends it | TBD | Sign-out, password change and two-factor are untested | Multi-day run |
| 4.4 | WebSocket sign-in works from a server | TBD | The web client sends `{type: "auth", token, signalEvents: true}` as its first message | New run |

## 5. Rate limits

| # | Question | Status | What we know | Settled by |
| --- | --- | --- | --- | --- |
| 5.1 | Limit for signed-in REST calls | Partial | A signed-out request returned `ratelimit-policy: 1000;w=900`, or 1,000 requests per 15 minutes. If the same applies signed in, our 30-second poll uses about 36 of them. | New run |
| 5.2 | Any `429` or `Retry-After` | TBD | None seen, but the script does not log a `429` while listening, so this proves nothing | New run |
| 5.3 | WebSocket connection or message limits | TBD | | New run |

## 6. Go / no-go

From the Phase 0 plan: if any of checks 1 to 3 fails, the new build is blocked or needs a documented fallback.

| Check | Needed for a go | Today | If it fails |
| --- | --- | --- | --- |
| 1. Coverage | Every on-screen entry reaches us within N on at least one transport | TBD | No-go. There is no second source for these callouts. |
| 2. Structure, entries | Every entry either maps fully or is rejected with a reason; no Average is read as a Buy | TBD, promising | Read the message text (`messagePreview`, which RelayDesk can truncate), or skip those callouts |
| 2. Structure, exits | Trims and Sells arrive in a form we can map | TBD, looks like a gap | Own exits only: `exitMode: 'ladder'` plus Max Loss. This changes the product, so the owner decides. |
| 3. Stability | One permanent id per callout | TBD, promising | Build a key from `signalId`, `contract` and `occurredAt`, if those prove stable |
| 4. Auth | Unattended refresh for a full session | TBD, promising | Manual sign-in; not suitable for 24/5 |
| 5. Rate limits | A full session with no `429` | TBD | Poll less often, still within N |
| Terms of Service | Permission covers automated trading, other users' accounts and the community's callouts | RelayDesk gave written permission to use its API. The account holder confirmed all three on Dec 29, but the message does not spell them out. | No-go for whatever it does not cover |

### Terms of Service

RelayDesk has given written permission to build on its existing API and to use it now. Official access is expected within about a month. The account holder shared the message on Dec 29, 2026; it is kept out of this public repo.

The message does not mention these three things. The account holder confirmed on Dec 29 that RelayDesk agreed to them:

- placing trades automatically from the alerts
- copying those trades into other users' accounts
- using the callouts of the community that posts them

Permission matters because [RelayDesk's Terms](https://www.relaydesk.io/terms) (updated Dec 3, 2026) prohibit:

- attempts to "reverse engineer, hack, or compromise our systems" (§7)
- using the platform "to develop competing services" (§16.3)
- to "access, ingest, redistribute, or commercially exploit publisher content, communities, channels, or messages without the necessary permissions" (§16.3)

This section is not legal advice.

### Risk: official access may change the API

Official access may come with different endpoints or a different sign-in from the ones described here. Keep the RelayDesk client easy to swap: hold its URLs, sign-in and response parsing in one module, so the code that builds a `Callout` does not depend on them.

## Fix the capture script before the next run

These are problems in [`capture-api-endpoints.mjs`](https://github.com/Jboltle/RobinhoodTraderAGENTIC/blob/fadc14228db895a72d2c60156659ba9b3aeaddf4/discord-test/relaydesk-capture/capture-api-endpoints.mjs). Without these fixes, another session leaves the same rows TBD.

| Problem | Effect | Fix |
| --- | --- | --- |
| Each poll follows `nextCursor` from the one before | It probably walks back through history and misses new callouts. The second run logged about 5,000 rows in two hours, far more than live traffic would explain. | Read the first page on every poll; use the cursor only for backfill |
| Listening ignores any status except 200 and 401 | A `429` leaves no trace | Log every status, with `ratelimit-*` and `retry-after`. The script looks for `x-ratelimit-*`, which is not what the server sent. |
| Only the first sighting of an id is stored | Changes to an item are invisible (3.4) | Store a new row when the content changes |
| The WebSocket sends its token as a header only | It will probably never be authenticated | Send the auth message from 4.4, then a ping every 25 seconds as the web client does |

## Closing this out

1. Run the **JSONL** rows against the existing file. No new RelayDesk traffic is needed.
2. Fix the script and record one full regular session (14:30 to 21:00), noting each on-screen callout and its time.
3. Replace each status here with the result and the file it came from, then fill in the decision at the top.

Never commit the JSONL, a HAR or a token. They hold account data and other people's messages.
