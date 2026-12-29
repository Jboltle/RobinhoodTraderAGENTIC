# RelayDesk feasibility: can its API replace the Discord Listener?

Phase 0 checklist. Prepared Dec 29, 2026. All times UTC.

| | |
| --- | --- |
| **Verdict** | **Provisional: not a go yet.** REST works as the source for entries, on a small sample. Exits are not met, and full coverage is unknown. The larger capture analysis is still to come. |
| Decided by / date | TBD |
| Evidence behind the verdict | The [Dec 29 live run](#live-run-dec-29) and the Dec 29 capture, both reported by the agents that ran them |

**Where it stands**

- **REST delivers in time.** The 15 live items arrived 3.8 to 30.5 seconds after RelayDesk's timestamp, against a limit of 120.
- **The WebSocket can't be the alert source.** Its signal frames have no contract, price, Caller or alert id. Build ingest on REST polling.
- **Exits are the biggest problem.** Trims, Sells and Averages came only as text messages with no contract. Without structured exits we could copy a Caller in but not out.
- **Coverage is unproven.** Nobody has compared REST with everything the Callers posted.

## Evidence

| Source | What it supports |
| --- | --- |
| Live run, Dec 29, 20:25:27 to 21:05:07, REST and WebSocket together, by the agent behind [PR #27](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/27) | Delivery, delay and what each transport carries |
| Signed-in REST capture, Dec 29, 13:44 to 19:26 with gaps, by the agent behind [PR #16](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/16) | Fields and ids |
| [`APP-ARCHITECTURE.md`](https://github.com/Jboltle/RobinhoodTraderAGENTIC/blob/17de169540f55ad7c9f0f1689fb6fc4e5367ba1f/docs/reference/relaydesk/APP-ARCHITECTURE.md) ([PR #15](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/15)) | What RelayDesk's web client is built to do, read from its public code. Not proof of what the server sends. |

Both raw files stay out of this repo and were not available here, so these findings are second-hand. There is no HAR.

**The Dec 29 JSONL can't support any claim about coverage or delay.** The old capture script followed `nextCursor` on every poll, so after the first page of each run it paged backward through history and missed new alerts. The time it saved a row is when it reached that page, not when the alert arrived. The file can still answer questions about fields and ids. Only a PR #27 listener run can answer coverage and delay. This comes from reading the script; the file itself has not been checked for it yet.

### Live run, Dec 29

| | |
| --- | --- |
| Length | 40 minutes, including the last 35 of the regular session |
| REST | 79 polls, 30 seconds apart, with no `429` or other HTTP error |
| Live items on REST | 15: 2 entries and 13 messages |
| REST delay after `occurredAt`, all 15 items | 3.8 s fastest, 14.5 s median, 30.5 s slowest. The two entries took 7.6 s and 26.8 s. |
| WebSocket | Connected for 39.7 minutes with no drops. 3 signal frames, none with an alert id. |

**Two entries is a small sample.** The run also can't show whether REST has every alert Callers posted, whether items change under one id, or how we recover from a disconnect or an expired token. The listener's own coverage totals are invalid for this run, so they are not used here.

### How items are marked

| Status | Meaning |
| --- | --- |
| **Met** | The evidence so far supports it. It can still change with the capture analysis or a longer run. |
| **Not met** | The evidence so far is against it |
| **Unknown** | Not enough evidence either way |

"Settled by" says what is still needed:

- **JSONL:** the analysis of the Dec 29 capture file
- **Longer run:** a full session with the PR #27 listener ([which version](#the-next-run))
- **Worker:** a full session of the [PR #31](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/31) ingest worker

## 1. Coverage

Does every callout the Callers post appear on REST, WebSocket or both, within N seconds?

Proposed N: **120 seconds**, end to end. The trader already records anything older as `missed` instead of trading it (`STALENESS_WINDOW_MS` in [`poller.ts`](../../server/src/trader/poller.ts)).

| # | Question | Status | What we know | Settled by |
| --- | --- | --- | --- | --- |
| 1.1 | Every callout Callers post is in `GET /api/activity` | Unknown | Never compared with the posts | Longer run, with a list of posted callouts and times |
| 1.2 | Every callout is on the WebSocket | Not met | The socket was up for 13 of the 15 live items, and at least 10 of them got no signal frame. The frames probably report bot activity, not alerts. | Nothing more needed: use REST |
| 1.3 | REST delay is within N | Met | 30.5 s at worst with a 30-second poll. Measured from `occurredAt`, so it leaves out any delay before RelayDesk sets that time (2.8). | Longer run, for more entries |
| 1.4 | WebSocket delay is within N | Not met | Can't be measured: the frames have no `occurredAt` and match no alert | Nothing more needed |
| 1.5 | Exits and trims are delivered as events | Not met | None on REST. A loose word search found them only in `source_message` items marked `management`, with no ticker or contract. | JSONL: look for any structured exit |
| 1.6 | Nothing is lost after a disconnect or expired token | Unknown | Neither happened in the live run | Worker, with a forced disconnect |

## 2. Structure

Can we build a `Callout` ([`types.ts`](../../server/src/shared/types.ts)) without an LLM?

The field names and formats below are from the capture. **The example contract, price and signal name are invented**, because this repo is public.

| # | We need | RelayDesk field | Status | Still open | Settled by |
| --- | --- | --- | --- | --- | --- |
| 2.1 | Ticker | `symbol`: `"ACME"` | Met | How often it is null on an entry | JSONL |
| 2.2 | Strike, expiry, call or put | `contract`: `"ACME 2030-01-18 125 CALL"`; `direction`: `"call"` | Met | Share of entries that parse; puts, decimal strikes, multi-leg | JSONL |
| 2.3 | Entry price | `alertPrice`: `"4.50"` (a string) | Met | How often it is missing (`alertPriceMissingReason` exists); what `alertPriceHigh` means | JSONL |
| 2.4 | Side: Buy | `eventType`: `"entry"` | Met | In the live run, **Averages** came as messages, not as `entry`. If one ever arrives as `entry`, we would open a position we should not have. | JSONL, checked against the Caller's posts |
| 2.5 | Side: Trim or Sell, and how much | None: text messages only | Not met | Same gap as 1.5 | JSONL |
| 2.6 | Size | None seen | Unknown | Not a blocker: `Callout` allows no size, and an option with none is sized as `small` | JSONL |
| 2.7 | Caller id | `signalId`, `signalName`: `"Example Alerts"` | Unknown | No Discord author id seen, and Following matches on that id. Needs a `signalId` to Caller mapping, and proof that one signal is one Caller. | JSONL |
| 2.8 | Time posted | `occurredAt` | Unknown | Whether it is the Discord post time or RelayDesk's processing time | Longer run, compared with the Discord post time |

## 3. Stability

Is there one permanent id per alert, so that nothing trades twice?

| # | Question | Status | What we know | Settled by |
| --- | --- | --- | --- | --- |
| 3.1 | Every item has an id | Unknown | Every item checked so far has one: `signal:<uuid>` on entries, `source:production:source-message:<hash>` on messages | JSONL: count missing ids |
| 3.2 | The id stays the same between reads | Met | The same items kept their ids across 79 polls | JSONL, for longer gaps |
| 3.3 | One callout has exactly one entry id | Unknown | No two items shared an `alertId`: 7 checked in the live run, 1,744 in the capture. An edited or repeated post could still produce a second one. | JSONL: look for repeats of Caller, contract and time |
| 3.4 | An item's content is final once it appears | Unknown | The live run's version did not record changes. In the capture, 350 ids came up more than once with no field changed, but those were mostly old items. | Longer run |
| 3.5 | REST and WebSocket use the same id | Not met | Signal frames have no alert id, and nothing in them matches a REST id | Nothing more needed: not required if REST is the only source |

## 4. Auth

Can a server stay signed in without a browser?

| # | Question | Status | What we know | Settled by |
| --- | --- | --- | --- | --- |
| 4.1 | A refresh token can be exchanged for a new ID token | Met | Worked at 17:29 through `securetoken.googleapis.com`, valid for 3,600 seconds. An earlier attempt failed with `INVALID_REFRESH_TOKEN`. | Done once; repeat with the worker |
| 4.2 | Refresh runs unattended | Unknown | The capture was still writing at 19:26, almost an hour after that token expired, so it probably refreshed itself. No log line confirms it. | `rth-listen.log` beside the JSONL, then the worker. The PR #27 listener can't show this: its token is pasted in by hand. |
| 4.3 | How long the refresh token lasts, and what ends it | Unknown | Sign-out, password change and two-factor are untested | Worker, over several days |
| 4.4 | WebSocket sign-in works outside a browser | Met | Signed in within a second and stayed connected for 39.7 minutes | Nothing more needed |

## 5. Rate limits

| # | Question | Status | What we know | Settled by |
| --- | --- | --- | --- | --- |
| 5.1 | Limit for signed-in REST calls | Unknown | A signed-out request returned `ratelimit-policy: 1000;w=900`, or 1,000 requests per 15 minutes. If the same applies signed in, a 30-second poll uses about 30 of them, plus any extra pages. The live run did not save these headers. | Longer run |
| 5.2 | A full session with no `429` | Unknown | None in 40 minutes at a 30-second poll | Longer run |
| 5.3 | WebSocket connection or message limits | Unknown | One connection held for 39.7 minutes | Only matters if we use the socket |

## 6. Go / no-go

From the Phase 0 plan: if any of checks 1 to 3 fails, the new build is blocked or needs a documented fallback.

| Check | Needed for a go | Today | If it fails |
| --- | --- | --- | --- |
| 1. Coverage | Every posted entry reaches us within N on at least one transport | **Unknown.** Delay is met on REST; completeness is untested. | No-go. There is no second source for these callouts. |
| 2. Structure, entries | Every entry either maps fully or is rejected with a reason; no Average is read as a Buy | **Unknown.** Both live entries were complete, but two is too few. | Read the message text (`messagePreview`, which RelayDesk can truncate), or skip those callouts |
| 2. Structure, exits | Trims and Sells arrive in a form we can map | **Not met** | Own exits only: `exitMode: 'ladder'` plus Max Loss. This changes the product, so the owner decides. |
| 3. Stability | One permanent id per callout | **Unknown.** Ids hold between reads; one id per callout is untested. | Build a key from `signalId`, `contract` and `occurredAt`, if those prove stable |
| 4. Auth | Unattended refresh for a full session | **Unknown** | Manual sign-in; not suitable for 24/5 |
| 5. Rate limits | A full session with no `429` | **Unknown.** None in 40 minutes. | Poll less often, still within N |
| Terms of Service | Permission covers automated trading, other users' accounts and the community's callouts | **Met**, partly on the account holder's word. RelayDesk gave written permission to use its API. The account holder confirmed the three uses on Dec 29, but the message does not spell them out. | No-go for whatever it does not cover |

**What a final verdict needs:** the capture analysis, a full session on REST compared with the posted callouts, a full worker session, and the owner's decision on exits if no structured ones turn up.

### Terms of Service

RelayDesk has given written permission to build on its existing API and to use it now. Official access is expected within a month. The account holder shared the message on Dec 29, 2026; it is kept out of this public repo.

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

Official access may come with different endpoints or a different sign-in from the ones described here. Keep the RelayDesk client easy to swap: hold its URLs, sign-in and response parsing apart from the code that builds a `Callout`. [PR #31](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/31) keeps them in `activityClient.ts`, `auth.ts`, `signalSocket.ts` and `types.ts`.

## The next run

Use `listen-signals.mjs` from [PR #27](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/27) at commit `3659285` or later, not the old [`capture-api-endpoints.mjs`](https://github.com/Jboltle/RobinhoodTraderAGENTIC/blob/fadc14228db895a72d2c60156659ba9b3aeaddf4/discord-test/relaydesk-capture/capture-api-endpoints.mjs).

The Dec 29 run used the listener's first commit, `894d6df`. Later commits record changed items and rate-limit headers, retry gaps in REST history, and fix the coverage totals and WebSocket delay. They have only run against a fake server so far.

## Closing this out

1. Finish the **JSONL** analysis. No new RelayDesk traffic is needed.
2. Get the owner's decision on exits if the analysis finds no structured ones.
3. Record one full regular session (14:30 to 21:00) with the listener, noting each posted callout and its time.
4. Run the worker for a full session, including a forced disconnect and a token refresh.
5. Replace each status here with the result, then make the verdict final.

Never commit the JSONL, a HAR or a token. They hold account data and other people's messages.
