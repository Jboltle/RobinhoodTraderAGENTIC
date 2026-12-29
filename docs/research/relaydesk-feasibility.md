# RelayDesk feasibility: can its API replace the Discord Listener?

Phase 0 checklist. Prepared Dec 29, 2026. All times UTC.

| | |
| --- | --- |
| **Verdict** | **Provisional: not a go yet.** Entries are usable. Exits and ids fail the strict check, but each has a fallback, and the owner has chosen the one for exits. Full coverage, unattended sign-in and rate limits are still unknown. Stays provisional until the [Dec 30 listening test](#dec-30-listening-test). |
| Decided by / date | TBD |
| Evidence behind the verdict | The [Dec 29 live run](#live-run-dec-29) and the [capture analysis](#capture-analysis), both reported by the agents that ran them |

**Where it stands**

- **Entries work.** 1,102 of the 1,107 entries that name a contract have everything we need. Another 633 name no contract, so there is nothing to copy.
- **Exits come only as text.** 86% of trims and exits can be matched to one trade with certainty, and about 90% under the [rules the owner chose](#exits-from-text). The rest are flagged.
- **Ids alone don't stop double trades.** The same call sometimes arrives twice, seconds apart, with different ids. All 49 pairs less than 20 seconds apart included a test feed, and test feeds can't be followed, so that is what avoids them.
- **A signal is not a Caller.** One Caller can have up to three signals, so we need our own grouping. Following covers all of a Caller's signals except test feeds.
- **REST is fast enough and is the only full source.** The 15 live items arrived 3.8 to 30.5 seconds after RelayDesk's timestamp, against a limit of 120. WebSocket signal frames have no contract, price, Caller or alert id, so at most they can prompt a read.
- **Coverage is unproven.** Nobody has compared REST with everything the Callers posted.

## Evidence

| Source | What it supports |
| --- | --- |
| Live run, Dec 29, 20:25:27 to 21:05:07, REST and WebSocket together, by the agent behind [PR #27](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/27) | Delivery, delay and what each transport carries |
| Signed-in REST capture, Dec 29, 13:44 to 19:26 with gaps, by the agent behind [PR #16](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/16) | Fields, ids, exits and Callers |
| [`APP-ARCHITECTURE.md`](https://github.com/Jboltle/RobinhoodTraderAGENTIC/blob/17de169540f55ad7c9f0f1689fb6fc4e5367ba1f/docs/reference/relaydesk/APP-ARCHITECTURE.md) ([PR #15](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/15)) | What RelayDesk's web client is built to do, read from its public code. Not proof of what the server sends. |

The raw files and the full reports stay out of this repo because they name sources and hold Caller messages. I worked from the reports, not the raw files.

**The Dec 29 capture can't support any claim about coverage or delay.** The old script paged backward through history after its first read and missed new alerts. The item dates confirm it: they run from Nov 12 to Dec 29. It can answer questions about fields, ids and exits.

### Live run, Dec 29

| | |
| --- | --- |
| Length | 40 minutes, including the last 35 of the regular session |
| REST | 79 polls, 30 seconds apart, with no `429` or other HTTP error |
| Live items on REST | 15: 2 entries and 13 messages |
| REST delay after `occurredAt`, all 15 items | 3.8 s fastest, 14.5 s median, 30.5 s slowest. The two entries took 7.6 s and 26.8 s. |
| WebSocket | Connected for 39.7 minutes with no drops. 3 signal frames, none with an alert id. |

**Two entries is a small sample.** The run also can't show whether REST has every alert Callers posted, whether items change under one id, or how we recover from a disconnect or an expired token. The listener's own coverage totals are invalid for this run, so they are not used here.

### Capture analysis

It covers 7,790 distinct items dated Nov 12 to Dec 29, including the live run.

| | Count |
| --- | --- |
| Entries | 1,740 |
| Entries that name a contract, all of them options | 1,107 |
| Entries ready to trade: contract and price | 1,102 |
| Position messages (trims, exits, Averages, price updates), all text only | 3,870 |
| Position messages that announce a trim or exit | 1,925 |

### How items are marked

| Status | Meaning |
| --- | --- |
| **Met** | The evidence so far supports it |
| **Not met** | The evidence so far is against it. A fallback may still make it workable. |
| **Unknown** | Not enough evidence either way |

"Settled by" says what is still needed:

- **Listening test:** the full-day run on Dec 30 ([what it can show](#dec-30-listening-test))
- **REST session:** a full session reading REST regularly, compared with a list of what Callers posted
- **Worker:** a full session of the [PR #31](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/31) ingest worker

## 1. Coverage

Does every callout the Callers post appear on REST, WebSocket or both, within N seconds?

Proposed N: **120 seconds**, end to end. The trader already records anything older as `missed` instead of trading it (`STALENESS_WINDOW_MS` in [`poller.ts`](../../server/src/trader/poller.ts)).

| # | Question | Status | What we know | Settled by |
| --- | --- | --- | --- | --- |
| 1.1 | Every callout Callers post is in `GET /api/activity` | Unknown | Never compared with the posts | REST session |
| 1.2 | The WebSocket announces every callout | Not met | It probably announces only entries that reach one of the account's bots. Of two live entries, the one with bots got frames and the one without got none. 35% of captured entries had no bot. | Listening test |
| 1.3 | REST delay is within N | Met | 30.5 s at worst with a 30-second poll. Measured from `occurredAt`, so it leaves out any delay before RelayDesk sets that time (2.8). | REST session, for more entries |
| 1.4 | WebSocket announcements arrive within N | Unknown | Frames have no `occurredAt` or alert id. For the one entry that got frames, they came at almost the same moment as the callout. | Listening test |
| 1.5 | Exits and trims are delivered as structured events | Not met | None. All 3,870 position messages lack a ticker, contract and `alertId`, and nothing links them to a trade. | Settled. See [exits from text](#exits-from-text). |
| 1.6 | Nothing is lost after a disconnect or expired token | Unknown | Neither happened in the live run | Worker, with a forced disconnect |

**Read past the first page.** A page holds 25 items, and the busiest 30 seconds had 35.

## 2. Structure

Can we build a `Callout` ([`types.ts`](../../server/src/shared/types.ts)) without an LLM?

The field names and formats below are from the capture. **The example contract, price and signal name are invented**, because this repo is public.

| # | We need | RelayDesk field | Status | Still open | Settled by |
| --- | --- | --- | --- | --- | --- |
| 2.1 | Ticker | `symbol`: `"ACME"` | Met | Missing only on the 633 entries with no contract | Settled |
| 2.2 | Strike, expiry, call or put | `contract`: `"ACME 2030-01-18 125 CALL"`; `direction`: `"call"` | Met | 633 of 1,740 entries have no contract. They come from seven signals that never send one, so reject them. | Settled |
| 2.3 | Entry price | `alertPrice`: `"4.50"` (a string) | Met | Missing on 5 of the 1,107 entries with a contract. The values fit an option premium. What `alertPriceHigh` means is unknown. | Settled for `alertPrice` |
| 2.4 | Side: Buy | `eventType`: `"entry"` | Met | See 2.9 for Averages | Settled |
| 2.5 | Side: Trim or Sell, and how much | None: text messages only | Not met | **Decided:** every trim sells the user's fixed % of what is left, [whether it is the Caller's own or an automatic update](#how-much-a-trim-sells). "Sold X of Y" is a running total, so X and Y don't set the size. | Settled |
| 2.6 | Size | None | Not met | Not a blocker: size comes from our own settings. Some signals carry a risk label in their name, and that is the only risk marker on an entry. | Settled |
| 2.7 | Caller id | `signalId`, `signalName`: `"Example Alerts"` | Not met | One Caller can have up to three signals, with all of their messages under one of them. For 47% of matched exits, the entry was under a different `signalId`. **Decided:** Following covers the whole Caller, with every risk feed and no test feeds. | The signal grouping, which is being built separately |
| 2.8 | Time posted | `occurredAt` | Unknown | Whether it is the Discord post time or RelayDesk's processing time | REST session, compared with the Discord post time |
| 2.9 | Averages can be told apart from Buys | None | Unknown | 133 Averages came as messages. But Callers also entered the same contract again 103 times, and not all of those are explained. See [repeated entries](#repeated-entries) for the rule. | Checking the repeats against the Caller's posts |

### Repeated entries

These match the ingest spec in [PR #18](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/18). A feed is one `signalId`.

| The same contract again | What happens |
| --- | --- |
| From a different feed, even one of the same Caller | Bought from each. Together they can cost twice the usual amount. |
| From the same feed, while the account still holds the contract from it or has a buy that may still fill | Waits for the user's approval, because it may be an Average |
| From the same feed, with nothing held from it any more | Bought like any other entry |
| From a test feed | Never bought |

### Exits from text

The owner decided on Dec 29 to copy exits from message text. A message sells when it does one of these:

- names the contract, and the Caller has an entry in it
- names a ticker in which the Caller has exactly one open trade

Everything else is flagged and sells nothing.

| Match for the 1,925 trims and exits | Share |
| --- | --- |
| Certain: full contract, with an entry from that Caller | 86.4% |
| Likely: contract not fully named, one open trade fits | 4.4% |
| Ambiguous: several open trades fit | 2.4% |
| No captured entry fits | 6.4% |
| Repeat of a trade already closed | 0.4% |

It depends heavily on the Caller: automated cards almost always name the contract, and people writing in their own words rarely do.

#### How much a trim sells

The owner decided on Dec 29 that these all trim the user's fixed %, measured from what is left:

- **A Caller's own trim**, such as "Sold X of Y". X and Y don't set the size. X is a running total: of 929 cards that follow another for the same contract, 896 repeat Y with a higher X. Selling X/Y each time would sell too much.
- **An automatic "Close or trim" price update.**

At least one contract stays until the Caller is "fully out" or the user's own exit closes it, Max Loss included.

There are 1,707 "Close or trim" updates in the capture, up to 53 for one contract, so repeated trims can bring a position down to one contract quickly. This replaces the limit of one trim per position suggested under E7 in the [October forensics report](../reports/2026-10-13-trading-forensics.md).

Copying exits also needs these rules:

- **Match by Caller, not by `signalId`** (2.7).
- **Don't fall back to the Caller's newest trade.** It was the right one only 45% of the time.
- **Make a second close do nothing.** 231 closing messages came within two minutes of another for the same contract.
- **Don't filter on `reasonCode: management` alone.** Another 190 trims and exits have other codes.

## 3. Stability

Is there one permanent id per alert, so that nothing trades twice?

| # | Question | Status | What we know | Settled by |
| --- | --- | --- | --- | --- |
| 3.1 | Every item has an id | Unknown | Every saved item has one, but the old script skipped items without an id, so the capture can't show any that lack it | Any new run that counts them |
| 3.2 | The id stays the same between reads | Met | 350 ids were seen more than once, 325 of them about four hours apart | Settled |
| 3.3 | One callout has exactly one entry id | Not met | 49 calls came twice within 20 seconds, from two feeds of the same Caller, each with its own `id` and `alertId`. One feed in every pair is a test feed, which can't be followed. Two other repeats within 60 seconds each came from a single feed. | Settled. See [repeated entries](#repeated-entries). |
| 3.4 | An item's content is final once it appears | Unknown | No field changed on the 350 repeated ids. The live run's version did not record changes. | REST session |
| 3.5 | REST and WebSocket use the same id | Not met | Signal frames have no alert id, and nothing in them matches a REST id | Settled: match by reading REST after a frame |

## 4. Auth

Can a server stay signed in without a browser?

| # | Question | Status | What we know | Settled by |
| --- | --- | --- | --- | --- |
| 4.1 | A refresh token can be exchanged for a new ID token | Met | Worked at 17:29 through `securetoken.googleapis.com`, valid for 3,600 seconds. An earlier attempt failed with `INVALID_REFRESH_TOKEN`. | Settled |
| 4.2 | Refresh runs unattended | Unknown | One renewal is confirmed. Repeated renewals over a full day are not, and neither is whether an open socket accepts a renewed login. | Listening test, which renews its own login |
| 4.3 | How long the refresh token lasts, and what ends it | Unknown | Sign-out, password change and two-factor are untested | Worker, over several days |
| 4.4 | WebSocket sign-in works outside a browser | Met | Signed in within a second and stayed connected for 39.7 minutes | Nothing more needed |

## 5. Rate limits

| # | Question | Status | What we know | Settled by |
| --- | --- | --- | --- | --- |
| 5.1 | Limit for signed-in REST calls | Unknown | A signed-out request returned `ratelimit-policy: 1000;w=900`, or 1,000 requests per 15 minutes. If the same applies signed in, the [PR #31](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/31) worker's 5-second check uses 18% of it. | REST session or worker |
| 5.2 | A full session with no `429` | Unknown | None in 40 minutes at a 30-second poll. A 5-second check is untested. | Worker |
| 5.3 | WebSocket connection or message limits | Unknown | One connection held for 39.7 minutes | Listening test |

## 6. Go / no-go

From the Phase 0 plan: if any of checks 1 to 3 fails, the new build is blocked or needs a documented fallback.

| Check | Needed for a go | Today | If it fails |
| --- | --- | --- | --- |
| 1. Coverage | Every posted entry reaches us within N on at least one transport | **Unknown.** Delay is met on REST; completeness is untested. | No-go. There is no second source for these callouts. |
| 2. Structure, entries | Every entry either maps fully or is rejected with a reason | **Met.** 1,102 map. The other 638 are rejected: 633 have no contract, 5 have no price. | Not needed |
| 2. Structure, Averages | No Average is read as a Buy | **Unknown** | A second entry from the same feed waits for the user's approval while the contract is held |
| 2. Structure, exits | Trims and Sells arrive in a form we can map | **Not met** | **Chosen by the owner:** copy exits from text under the [rules above](#exits-from-text), which covers about 90%, and flag the rest |
| 3. Stability | One permanent id per callout | **Not met.** Ids are stable, but one call can arrive under two. | Test feeds can't be followed, and a repeat from the same feed waits for approval while the contract is held. The same call from two real feeds is bought from each, on purpose. |
| 4. Auth | Unattended refresh for a full session | **Unknown.** One renewal is confirmed. | Manual sign-in; not suitable for 24/5 |
| 5. Rate limits | A full session with no `429` | **Unknown.** None in 40 minutes. | Poll less often, still within N |
| Terms of Service | Permission covers automated trading, other users' accounts and the community's callouts | **Met**, partly on the account holder's word. RelayDesk gave written permission to use its API. The account holder confirmed the three uses on Dec 29, but the message does not spell them out. | No-go for whatever it does not cover |

**What a final verdict needs:**

1. The Dec 30 listening test.
2. A full REST session compared with the posted callouts. The listening test can't replace this.
3. A full worker session, for rate limits.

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

## Dec 30 listening test

A full-day run of `listen-only.mjs` from [PR #27](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/27). It reads REST only at the start, after a WebSocket signal, after a reconnect, and once through the whole day at the end.

| It can show | It can't show |
| --- | --- |
| What share of entries the socket announces, with and without a bot | Whether RelayDesk has every callout posted in Discord |
| Whether any exit or other message is announced | Whether regular polling stays under the rate limit |
| How soon after a callout the announcement and the details arrive | How another account would behave |
| Whether login renewal works all day | |

If it misses entries or exits, the socket is only a prompt to read REST early, and exits depend on regular polling.

## Closing this out

1. Run the listening test and update 1.2, 1.4, 4.2 and 5.3.
2. Finish the signal grouping and have someone check it, including which feeds are test feeds.
3. Run a full REST session (14:30 to 21:00) with a list of every posted callout and its time.
4. Run the worker for a full session, including a forced disconnect.
5. Make the verdict final.

Never commit the JSONL, a HAR or a token. They hold account data and other people's messages.
