# Spec: RelayDesk-style dashboard, following Callers

Status: draft. The Activity and Callers pages are built on [PR #29](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/29), not merged. Exits and per-Caller settings are not built.
Date: 2026-12-29
Glossary: [`CONTEXT.md`](../../CONTEXT.md). Following semantics: [`0001-caller-following.md`](0001-caller-following.md). Ingest is specified separately, in `0002-relaydesk-ingest.md` ([PR #18](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/18)); the tables it fills are in the `ingest_events` ADR ([PR #17](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/17)).

An earlier draft of this file is on [PR #16](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/16). Both PRs add this path, so only one version can land.

## Problem Statement

The dashboard is one long page: the book, positions, trades, then a feed of raw Discord text at the bottom. Three questions are hard to answer from it:

- What did the people I follow just call?
- What did my account do about it, and if nothing, why?
- Whose calls am I copying, with what size, and how do those positions get closed?

Callouts will now arrive from RelayDesk as structured alerts, so the feed no longer has to be built around message text. RelayDesk's own layout answers the first two questions well, but its unit is the bot: a configuration the user installs and tunes. Ours is the **Caller**, a person the user follows.

## Solution

- **Activity**: a table with one row per alert, and a side drawer that says what this account did about it.
- **Callers**: one card per person. Follow changes are a draft until Save. Each Caller can have their own size, stop loss and exit settings, edited one at a time or as a group.
- **Exits**: the user either copies a Caller's exits or uses their own trim targets and close settings.
- **Dashboard** keeps the book, positions and trades.

The browser talks only to our API. It never calls RelayDesk, and nothing a user does here changes anything on RelayDesk's side.

## Decisions

All from Jonathan, 2026-12-29.

| Decision | In his words, where quoted |
| --- | --- |
| People, not bots | "Instead of bots, I want to just be able to follow peopel to make callouts." |
| Activity is a table with a side drawer; follow changes apply on Save | Chosen over expanding cards and instant follow |
| Settings per Caller, one at a time or in a group | "for each caller, they can edit the settings individually, or do a group edit of some sort. some people may want demons trades to have specific settings and stop losses and entry amounts" |
| Two ways to exit | "users should be able to either copy exits or use their own trim targets and close settings, like RelayDesk does" |
| The exit choice is an account default that a Caller can override | Follows from the two rows above |
| An unfollowed Caller's exits still close what was copied from them, and never open anything | Applies when that Caller's exits are copied |
| Copy RelayDesk's sizing and stop loss | "I also want to copy how they have their position sizing, stop loss, etc" |
| Trading behavior does not depend on the broker | "all of the sizing and stuff like trading behavior should be agnostic to the platform your using" |
| Following filters the feed as well as the trades | Selected from options |
| Risky or normal trades is a setting the user makes, never read from an alert | Selected from options |
| UI and API first, broker wiring after | "ship the ui and the api layer first, then we will wire the alpaca and robinhood stuff in there" |

Everything else in this file is this spec's proposal. What still needs him is under [Open Questions](#open-questions).

## Words on screen

| Say | Meaning | Never say |
| --- | --- | --- |
| Caller | The person whose callouts we copy | bot, signal, channel, provider |
| Follow, Following | This account opens trades from that Caller | subscribe, install, enable, add bot |
| Activity | The list of what Callers posted and what came of it | inbox, signals |
| Callout | A trade instruction from a Caller | signal, alert |
| The message | The original text, whether or not it was a Callout | raw event |
| Copy their exits, Use my own exits | The two exit choices | caller mode, ladder mode |
| Order, fill | What we sent; what the broker executed. Two different states | "traded" for an unfilled order |

"Alert" in this file means an **ingest event**. It is not shown to users.

## User Stories

1. As a trader, I want Activity to list alerts newest first, so I see what was just called.
2. As a trader, I want every row to show my account's outcome in words, so a skip never looks like a bug.
3. As a trader, I want to open a row and approve or reject the waiting trade beside the original message.
4. As a trader, I want Activity to show only Callers I follow by default, with a way to see everyone, so the feed matches my money.
5. As a trader, I want to change whom I follow and check the list before I save it, so a stray click cannot change real trades.
6. As a trader, I want a Caller I unfollow to still close what I copied from them, so I am not left holding it.
7. As a trader, I want to choose between copying exits and using my own targets and stop loss, for my account and for one Caller.
8. As a trader, I want different entry amounts and stop losses per Caller, with everything else inherited from my account.
9. As a trader, I want to apply one change to several Callers at once.
10. As a trader, I want each trade to name the Caller behind it, so I can check one against the other.
11. As a trader, I want to be told when the feed has stopped updating, so I never read silence as "no calls".
12. As a trader on a phone, I want to read Activity and approve a trade with one thumb.

## Parity with RelayDesk

| RelayDesk | Here | Verdict |
| --- | --- | --- |
| Activity ledger with outcome tabs | `/activity`, same four groups | Parity |
| Alert detail: what each bot did and why | Side drawer: what *this account* did and why | Adapted |
| Skip reason with a link to the setting | Same, using our `RejectionCode` | Parity |
| Order and fill shown as separate states | Same | Parity |
| Trades history table | Dashboard, "My trades" | Parity |
| Paper/Live global switch | Paper is a property of the selected account; `AccountMenu` stays | Ours |
| Community bots, library, install flow | Caller roster and Following | **Replaced** |
| Per-bot sizing and exits | Account defaults plus per-Caller overrides | Adapted |
| Exit modes, stops, ladder | Two exit choices; see [Exits](#exits) | Partly built |
| Bot builder, marketplace, billing, assistant, charts, watchlist, news | None | Not built |

## Navigation

As on PR #29: Dashboard, Activity, Callers, Recaps, Performance, Settings.

| Route | Screen | State |
| --- | --- | --- |
| `/` | Dashboard: KPIs, positions, trades, callout feed | unchanged |
| `/activity` | Activity table and drawer | PR #29 |
| `/callers` | Following | PR #29 |
| `/callers`, settings drawer | Settings for one Caller or several | new |
| `/settings` | Broker connection and account defaults | keeps its Callers section until the settings route stops writing Following (see [API](#api)), then loses it |

"Whose activity" lives in the URL: `/activity?scope=all` or `?scope=caller:<id>`. With no `scope`, it is Following.

## Wireframes

Layout only. Colors and spacing come from the tokens in [`client/src/styles.css`](../../client/src/styles.css). No RelayDesk assets are copied. Names, prices and times are invented. Items marked `*` are not on PR #29.

### Activity

```text
+--------------+---------------------------------------------------------------------------------------------------------+
| RH TRADER    |                                                                [Search]   Alpaca Paper v   (J)          |
|              |                                                                                                         |
|   Dashboard  | Activity                                                             Live, checked 4s ago *             |
| > Activity   | Recent callouts and what this account did with each one.                                                |
|   Callers    |                                                                                                         |
|   Recaps     | Whose activity [Following v]   [Ticker, Caller or reason    ]                                           |
|   Performance|                                                                                                         |
|   Settings   | [All 5]  [Trades 1]  [Needs attention 2]  [Did not trade 1]  [Other 1]                                  |
|              |                                                                                                         |
|              | Time   Caller      Side  Contract             Caller $  State           What happened                   |
|              | -----------------------------------------------------------------------------------------------         |
| +----------+ | 10:42  (o) Demon   BUY   NVDA $150 call 1/15  $2.40     needs approval  Buy 2, limit $2.45, $490        |
| | Alpaca   | | 10:31  (o) Bishop  SELL  SPY $600 put 12/30   $1.12     filled          Sold 3 @ $1.10                  |
| | PAPER    | | 10:12  (o) Waxui   BUY   TSLA $480 call 1/8   $5.10     skipped         [Cooldown] TSLA traded 2 min…   |
| | $25,310  | | 10:05  (o) Demon   -     -                    -         not read        You hold NVDA $150 call: check… |
| | 3 open   | | 09:58  (o) Bishop  -     -                    -         not a callout   No trade in this message.       |
| +----------+ |                                                                                                         |
+--------------+---------------------------------------------------------------------------------------------------------+
```

- A click anywhere on a row opens the drawer. The time is a button, so the keyboard reaches it too.
- There are no action buttons in the table. Approve and Reject live in the drawer, next to the message they act on.
- Tab counts follow "Whose activity" and the search box.

### Activity drawer

```text
+------------------------------------------------------------+
| What happened                                          [x] |
| NVDA $150 call 1/15                                        |
|                                                            |
| (needs approval)                                           |
| Buy 2 NVDA $150 call 1/15, limit $2.45, about $490.        |
| [Approve]  [Reject]                                        |
|                                                            |
| +--------------------------------------------------------+ |
| | Order         Buy 2, limit     Limit          $2.45    | |
| | Filled        0 of 2           Average fill   -        | |
| +--------------------------------------------------------+ |
|                                                            |
| The message                                                |
| +--------------------------------------------------------+ |
| | (o) Demon   #alerts                              10:42 | |
| | "NVDA 1/15 150C 2.40"                                  | |
| +--------------------------------------------------------+ |
|                                                            |
| Demon's settings > *                                       |
+------------------------------------------------------------+
```

It slides over the right side of the page and closes with X, Esc or a click outside. Approving can move the row to another tab; the drawer stays open and shows the new state.

### Callers

```text
+-------------------------------------------------------------------------------------------------------+
| Callers                                                                                               |
| Choose whose callouts this account copies. Nobody else's are traded.                                  |
|                                                                                                       |
| Following 1 of 4 Callers   Select all   Clear all                             [Edit settings for 2] * |
|                                                                                                       |
| +----------------------------------------------+   +----------------------------------------------+   |
| | [x]*   (o)    Demon                 [Follow] |   | [x]*  ((o))v  Bishop             [Following] |   |
| |       Last seen 10:42                        |   |       Last seen 10:31                        |   |
| |       4 recent callouts                      |   |       2 recent callouts                      |   |
| |       Copies exits, stop 30%, custom > *     |   |       Account settings > *                   |   |
| +----------------------------------------------+   +----------------------------------------------+   |
| +----------------------------------------------+   +----------------------------------------------+   |
| | [ ]*   (o)    Waxui                 [Follow] |   | [ ]*   (o)    Kira                  [Follow] |   |
| |       Last seen 10:12                        |   |       Last seen Dec 28                       |   |
| |       1 recent callout                       |   |       0 recent callouts                      |   |
| |       Still closing 1 position * · custom >  |   |       Account settings > *                   |   |
| +----------------------------------------------+   +----------------------------------------------+   |
|                                                                                                       |
| +--------------------------------------------------------------------------------------------------+  |
| | Not saved yet. Trades follow the new list from the next callout after you save.                  |  |
| | You hold 1 position from Demon. Their trims and sells keep            [Discard] [Save following] |  |
| | being copied until it closes. *                                                                  |  |
| +--------------------------------------------------------------------------------------------------+  |
+-------------------------------------------------------------------------------------------------------+
```

- The checkbox picks Callers for a group edit. It never changes Following. The Follow button never changes settings.
- The picture shows Demon just unfollowed and not saved yet. The bar at the bottom appears only while there are unsaved follow changes.
- `((o))v` is followed: full color, brand ring, check. `(o)` is not: gray.

### Caller settings drawer

New. It uses the same drawer as Activity and has its own Save.

```text
+-------------------------------------------------------------------------+
| Demon's settings                                                    [x] |
| Alpaca Paper. Anything not set here follows your account.               |
|                                                                         |
| ENTRY AMOUNT                                  Account                   |
|   Options, small      [ 0.25 ] %              0.5%           [Reset]    |
|   Options, medium     [ 0.5  ] %              1%             [Reset]    |
|   Options, full       2%   from account                      [Change]   |
|                                                                         |
| EXITS                                                                   |
|   (o) Copy Demon's exits                      My own exits   [Reset]    |
|   ( ) Use my own exits                                                  |
|       +25% sell 25%   +50% sell 25%   +75% sell 25%   +100% sell 25%    |
|                                                                         |
| STOP LOSS   (runs with either choice)                                   |
|   Max loss            [ 30   ] %              Off            [Reset]    |
|                                                                         |
| OTHER                                                                   |
|   Cooldown            300 s   from account                   [Change]   |
|   Lotto callouts      Off     from account                   [Change]   |
|                                                                         |
|                               [Reset all]  [Discard]  [Save settings]   |
+-------------------------------------------------------------------------+
```

For a group the title reads "Settings for 2 Callers". A field on which they differ shows "Mixed", and only fields the user touched are saved.

### Dashboard, My trades

```text
| Caller      | Contract            | Side | Qty | Ours   | Theirs       | Live   | Time  | Outcome          |
|-------------|---------------------|------|-----|--------|--------------|--------|-------|------------------|
| (o) Demon   | NVDA $150 call 1/15 | BUY  | 2   | $2.45  | $2.40        | -      | 10:42 | Reject / Approve |
| (o) Bishop  | SPY $600 put 12/30  | SELL | 3   | $1.10  | $1.12  -1.8% | -      | 10:31 | filled @ $1.10   |
| (o) Demon   | AMD $140 call 1/8   | BUY  | 1   | $1.90  | $1.88  +1.1% | +12.4% | 09:51 | filled @ $1.90   |
```

### Phone

```text
+----------------------------------+   +----------------------------------+
| Alpaca Paper v               (J) |   | What happened                [x] |
| Dashboard Activity Callers Re… > |   | NVDA $150 call 1/15              |
|                                  |   |                                  |
| Activity                         |   | (needs approval)                 |
| [Following v]  [Ticker, Caller…] |   | Buy 2, limit $2.45, about $490.  |
| [All 5] [Trades 1] [Needs 2] … > |   |                                  |
| +------------------------------+ |   | [ Approve ]          [ Reject ]  |
| | Time   Caller     Side  Co…> | |   |                                  |
| | 10:42  (o) Demon  BUY   NVD… | |   | The message                      |
| | 10:31  (o) Bishop SELL  SPY… | |   | (o) Demon                  10:42 |
| | 10:12  (o) Waxui  BUY   TSL… | |   | "NVDA 1/15 150C 2.40"            |
| +------------------------------+ |   |                                  |
+----------------------------------+   +----------------------------------+
```

The table and the nav scroll sideways inside their own boxes; the page does not. The drawer covers the whole screen.

## Component map

These replace the `ActivityCard` and `CallerAvatarRow` of the first draft.

| Component | Path under `client/src/` | State |
| --- | --- | --- |
| `ActivityInbox` | `components/activity/ActivityInbox.tsx` | PR #29: scope, search, tabs, table, drawer |
| `ActivityLedger` | `components/activity/ActivityLedger.tsx` | PR #29: the table and its rows |
| `ActivityDetailDrawer` | `components/activity/ActivityDetailDrawer.tsx` | PR #29. Gains the link to the Caller's settings |
| `ActivityStateBadge`, `ReasonBadge` | `components/activity/ActivityBadges.tsx` | PR #29. `ReasonBadge` gains the link to the setting |
| `activityModel` | `components/activity/activityModel.ts` | PR #29: group, state and explanation, as pure functions |
| `FeedStatus` | `components/activity/FeedStatus.tsx` | new |
| `CallerScopeSelect` | `components/callers/CallerScopeSelect.tsx` | PR #29: "Whose activity" |
| `CallerDirectory`, `CallerCard` | `components/callers/CallerDirectory.tsx` | PR #29: cards, draft, Save bar. Gains the checkbox and settings line |
| `FollowingSummary` | `components/callers/FollowingSummary.tsx` | PR #29: count, Select all, Clear all |
| `CallerAvatar` | `components/callers/CallerAvatar.tsx` | PR #29 |
| `CallerSettingsDrawer` | `components/callers/CallerSettingsDrawer.tsx` | new: one Caller or several |
| `BehaviorFields` | `components/settings/BehaviorFields.tsx` | new: the size, exit, stop and filter fields taken out of `SettingsForm`, so Settings and the drawer cannot drift apart |
| `TradesTable`, `TradeRow` | `components/TradesTable.tsx` | existing. A row keeps its approval buttons and expands to its details |

```ts
interface CallerSettingsDrawerProps {
  /** One Caller, or the selected group. Never empty. */
  callers: readonly CallerSummary[]
  accountDefaults: TradeSettings
  /** The account the drawer was opened for; Save names it. */
  accountId: string
  onClose: () => void
}
```

The client should stop deriving Discord default avatars once Callers come from RelayDesk, because their ids may not be Discord ids. A Caller without a picture gets their initial.

A Max Loss exit or an own-target sell has no alert behind it. It appears in My trades, never in Activity.

## Activity rules

Every alert falls in exactly one group.

| What happened | Group | State | What happened, in words |
| --- | --- | --- | --- |
| Not judged yet | All only | reading | "Reading this message." |
| `pending_approval` | Needs attention | needs approval | size, limit, cost |
| `submitted`, no fill yet | Trades | the order's state | "Order sent, not filled" |
| `submitted`, part or fully filled | Trades | the order's state | "Filled 1 of 3 @ $1.10" |
| Order ended with nothing filled | Did not trade | the broker's state | "Order cancelled, nothing filled" |
| `execution_failed` | Did not trade | failed | the reason |
| `risk_rejected` | Did not trade | skipped | reason badge, then the reason |
| `rejected` | Did not trade | rejected by you | "You rejected this" |
| Callout, no decision, Caller not followed | Did not trade | not traded | "You don't follow Kira" |
| Callout, no decision, Caller followed | Did not trade | not traded | "Nothing was recorded for this account" |
| Unreadable or too late, and this account holds a position from that Caller | Needs attention | not read, or missed | "You hold NVDA $150 call from Demon: check if this was an exit." |
| Unreadable or too late, no such position | Did not trade | not read, or missed | "Couldn't read this message", or "Arrived too late to trade" |
| `not_callout` | Other | not a callout | "No trade in this message." |

- **An unreadable or late alert can be a missed exit**, so it needs attention while the position is open. Today's API cannot say whether the account holds one, so PR #29 puts every unreadable message in Needs attention and every late one in Did not trade. That stays until the server sends `heldFromCaller`.
- An order cancelled after a partial fill stays in Trades and shows the filled quantity.
- "You don't follow" is judged against Following *now*. Following is not stored per alert, so the row must not claim to know what it was at the time.
- **Following scope includes Callers whose positions are still open.** Otherwise, unfollowing somebody would hide the exits still being copied from them.
- Neither the scope nor the search affects trading. The trade gate is on the server.
- With nobody followed and nothing held: "This account follows nobody yet. Choose who to copy on the Callers page."

### Skip reasons that link to a setting

| Code | Links to |
| --- | --- |
| `cooldown_active`, `daily_cap_reached` | Limits and cooldowns |
| `daily_loss_limit` | Daily loss limit |
| `ticker_blocked`, `ticker_not_allowed` | Tickers |
| `lotto_blocked`, `outside_market_hours`, `low_confidence` | Filters |
| `insufficient_capital` | Position sizing |
| `own_targets` | Exits |
| `broker_unavailable` | Broker connection |

When the value came from a Caller's own settings, the link opens that Caller's drawer instead of Settings. Other codes show their reason with no link.

## Following rules

- Following is per account. The page always names the account it is changing.
- **Edits are a draft until "Save following".** "Discard" drops them. Trades use the new list from the next callout after the save.
- A failed save shows the error in the bar and keeps the draft.
- Following somebody never trades their earlier callouts.
- "Select all" writes today's Callers by name, so a Caller added later still starts unfollowed.
- Accounts still holding the old `null` read "Following everyone, including Callers added later". The first save turns that into an explicit list.
- **Unfollowing means no new trades.** What happens to open positions depends on the exit choice, below. A Caller keeps their settings after an unfollow, and their card stays editable.

The bar says what will happen to open positions when an edit unfollows someone:

| When | Text |
| --- | --- |
| Until the Following gate changes | PR #29's warning: their trims and sells will no longer be copied, so you would have to close it yourself |
| After, copying their exits | "You hold 1 position from Demon. Their trims and sells keep being copied until it closes." |
| After, using own exits | "You hold 1 position from Demon. Your own targets and max loss keep running on it." If neither is set: "Nothing will close it for you." |

The new text must ship with the gate change, never before it.

## Exits

Each account has a default, and each Caller can override it:

- **Copy their exits** (`exitMode: 'caller'`, today's default). The Caller's trims and sells are copied.
- **Use my own exits** (`exitMode: 'ladder'`). The Caller's trims and sells are ignored, all of them. The user's trim targets and close settings decide.

Max Loss runs with either choice, as RelayDesk's stop loss does.

### What the Following gate must do

| Caller | They post | Copy their exits | Use my own exits |
| --- | --- | --- | --- |
| Followed | Buy, Average | risk checks, then trade | same |
| Followed | Trim, Sell | sells from that Caller's positions | ignored, recorded as `own_targets` |
| Unfollowed, position still open | Buy, Average | nothing | nothing |
| Unfollowed, position still open | Trim, Sell | **sells from that Caller's positions only** | ignored |
| Unfollowed, nothing open | anything | nothing, no record | nothing, no record |

Today the gate in `runForAccount` ([`server/src/trader/pipeline/index.ts`](../../server/src/trader/pipeline/index.ts)) returns before it looks at the Action, so every row for an unfollowed Caller is "nothing".

### What exists, compared with RelayDesk

RelayDesk's side comes from its public docs, in `TRADING-FLOWS.md` on [PR #12](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/12). Nobody has seen it signed in.

| RelayDesk | Here today | Gap |
| --- | --- | --- |
| Signal-managed: the signal's exits close the trade | `exitMode: 'caller'` | Stops when the Caller is unfollowed |
| Auto-managed: price targets close the trade | `exitMode: 'ladder'`, options only | A Caller's full close is still copied |
| Merged: whichever comes first | None | Missing |
| Up to 4 targets, as % gain or $ per contract | Up to 8, % gain only | No $ targets |
| Close % of **what remains**, or a number of contracts; must total 100% | % of the **original** position; total not checked | Different meaning for the same numbers |
| Presets: Quick profits, Balanced, Let it run | One default: 25% at +25, +50, +75 and +100% | No presets |
| Stop loss, % or $ **per contract**, in every mode | Max Loss, % or $ **per position**, off by default, stocks and options | Different $ meaning |
| Stop to breakeven after the first target | None | Missing |
| Progressive stop | None | Missing |
| Trailing stop | None | Missing |
| Time stop | None | Missing |
| End-of-day close for expiring contracts | None | Missing |
| On an open trade: take next target, reduce, breakeven, close | None; positions are read-only | Missing |
| Exits run outside entry hours and after the daily loss cap | Run after the daily loss limit. Own targets and Max Loss run in regular hours only | Partly |
| Settings per bot | Per account only | Missing per Caller |

Two lines in PR #12's comparison are out of date. The daily loss limit exists (`maxDailyLossPct`, `maxDailyLossUsd`; blocks entries only). No resting broker stop is placed today, because `brokerStops.enabled` is `false`.

Already right, and must stay so: a copied exit sells only what was bought from that Caller, and own targets and Max Loss keep running after an unfollow.

### What must change

Needed for the decisions above, whatever the open questions decide:

1. **The gate reads the Action.** For an unfollowed Caller it stops buys, and lets a trim or sell through only when their exits are copied and an open position came from them.
2. **No whole-position fallback for an unfollowed Caller.** When `lotsForExit` finds no recorded purchase in the contract, it sizes the exit from everything the account holds. For an unfollowed Caller that must sell nothing.
3. **"Until those close" needs the broker's word.** A Max Loss close, or a sale in the broker's app, does not mark the purchase as sold in our records. The gate has to compare with what the broker holds, as `heldByLot` does for own targets, or a closed position keeps the Caller half-followed.
4. **Stocks have no record of whose purchase they were.** The ledger covers options only, so a stock exit always sizes from the whole position. An unfollowed Caller's stock exit cannot be copied safely until stock purchases are recorded per Caller.
5. **Own exits must ignore everything the Caller posts.** Today only option trims are ignored. A full close still sells the rest, a stock exit is still copied, and an exit cancels an entry that has not filled (open question 5).
6. **Own exits for stocks.** Trim targets run on options only. With their Caller's exits ignored, stocks would have only Max Loss.
7. **Per-Caller settings on the server.** There is no storage for them. One function must merge account and Caller settings, and the pipeline, the target sweep, Max Loss and the broker-stop code must all use it. It keeps applying to an unfollowed Caller until their positions close.
8. **Max Loss per Caller.** It judges a whole broker position at one average price and sells all of it. If two Callers called the same contract, a stop for one would sell both. It has to work per purchase and record which ones it sold. Positions with no Caller keep the account's Max Loss.
9. **Entry rules must not block copied exits.** The ticker lists, minimum confidence and regular-hours filter also apply to sells today, so any of them can leave a position open (open question 8).
10. **Two texts in Settings.** Exits says a Caller's full close still closes the rest, which change 5 makes false. Max loss says a stop rests at the broker, which is already false.
11. **Ingest has to deliver exits.** The mapper on [PR #21](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/21) reads entries only. The greenfield plan on [PR #23](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/23) writes trades for *following* accounts; it must also reach accounts that still hold a position from the Caller. Until both are done, "Copy their exits" copies nothing from RelayDesk, and the Callers page must say so.

## Per-Caller settings

- Account settings are the default for every Caller. A Caller's settings are only the differences, merged on the server at trade time.
- Each field is either inherited or set. The form shows the account's value beside it, and Reset returns it to inherited.
- **Off is a value, not "inherit".** In account settings an empty Max Loss means off. In a Caller's settings empty means inherit, so off is stored as `0`.
- Trim targets are overridden as a whole list, never level by level.
- A group edit changes only the fields the user touched, for the selected Callers, all or none. It never changes Following.
- The rules live above the broker adapters. No setting may work on one broker and not another.

| Setting | Per Caller |
| --- | --- |
| Entry amount: small, medium, full, lotto and single-contract percentages, options and stocks | Yes |
| Exit choice and trim targets | Yes |
| Max Loss, % and $ | Yes |
| Cooldown, lotto callouts | Yes |
| Risky or normal | Yes, once open question 9 says what it does |
| Trades per day, daily loss limit | No. They protect the whole account |
| Immediate or approval, tickers, minimum confidence, regular hours | No |

The two "No" rows are this spec's proposal; Jonathan has not been asked about them.

### Entry amounts, compared with RelayDesk

| RelayDesk | Here today |
| --- | --- |
| Fixed dollars per trade | None |
| Number of contracts | None as a setting. A count in the Caller's message is used |
| % of equity | % of **buying power**, picked by the Caller's size word: small, medium or full |
| Ignores any size in the signal | A size or dollar amount in the message is used; "full" caps a dollar amount |

Copying RelayDesk's sizing means adding fixed dollars and contracts. How they combine with the Caller's size words is open question 3.

## API

PR #29 works on today's routes. These are what the rest needs.

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/api/v2/activity?view=&scope=&q=&cursor=` | One page of `ActivityItem`, newest first, with tab counts |
| GET | `/api/v2/callers` | Roster for this account: `CallerSummary[]` |
| PUT | `/api/v2/following` | `{ callerIds }`: the whole list, as Save sends it |
| PATCH | `/api/v2/callers/behavior` | `{ callerIds, patch }`: one Caller or a group, all or none |
| GET | `/api/v2/trades?cursor=` | One page of `TradeItem` |

Approve, reject, settings, book, portfolio and accounts keep their current routes. As today, the session names the user, and a write carries the account it was rendered for so a stale tab is refused.

```ts
type ActivityView = 'all' | 'trades' | 'attention' | 'not_traded' | 'other'

interface ActivityItem {
  id: string
  occurredAt: string
  capturedAt: string
  caller: { id: string; displayName: string; avatarUrl: string | null } | null
  text: string | null
  disposition: 'callout' | 'not_callout' | 'failed' | 'missed' | null
  /** Technical reason; shown in the drawer only. */
  dispositionReason: string | null
  /** On an unreadable or late alert: positions this account holds from the same Caller. */
  heldFromCaller: { ticker: string; option: OptionContract | null }[]
  /** Set only when disposition is 'callout'. */
  callout: {
    action: 'buy' | 'sell'
    ticker: string
    option: OptionContract | null
    limitPrice: number | null
  } | null
  /** This account's outcome; null when nothing was recorded for it. */
  decision: Decision | null
}

interface ActivityPage {
  items: ActivityItem[]
  nextCursor: string | null
  counts: Record<ActivityView, number>
  ingest: { lastCheckedAt: string | null; isStale: boolean }
}

interface CallerSummary {
  id: string
  displayName: string
  avatarUrl: string | null
  lastSeenAt: string
  isFollowed: boolean
  /** Positions copied from this Caller that are still open, followed or not. */
  openPositionCount: number
  /** Only what differs from the account; an absent field is inherited. */
  behavior: CallerBehavior
}

type CallerBehavior = Partial<
  Pick<
    TradeSettings,
    | 'optionsSmallPct' | 'optionsMediumPct' | 'optionsFullPct' | 'optionsLottoPct'
    | 'equitySmallPct' | 'equityMediumPct' | 'equityFullPct' | 'maxSingleContractPct'
    | 'exitMode' | 'trimLevels' | 'cooldownSeconds' | 'allowLottoTrades'
  > & { maxLossPct: number; maxLossUsd: number }
>

/** Null returns a field to inherited; an absent field is left alone. */
type CallerBehaviorPatch = { [K in keyof CallerBehavior]?: CallerBehavior[K] | null }

interface TradeItem {
  decision: Decision
  caller: ActivityItem['caller']
  callerPrice: number | null
  /** Null for a Max Loss exit or an own-target sell. */
  activityId: string | null
}
```

- These are **our** shapes. RelayDesk field names stop at the ingest worker, so a change on their side cannot break the UI.
- `TradeItem` carries its Caller. Today the client joins trades to the last 100 callouts, so an older trade loses its Caller and shows a dash.
- **Settings must stop owning Following.** `PUT /api/settings` replaces every field. A Settings form opened before a save on the Callers page writes the old list back, and a save that leaves the list out sets it to nobody. The route must leave Following untouched. That ships with `PUT /api/v2/following`, and only then does Settings lose its Callers section.

## Live updates

- The existing SSE stream stays ([`client/src/lib/stream.ts`](../../client/src/lib/stream.ts)). It gains an `activity` event: a change notice with no data, like `book`.
- On a notice the client refetches the **first** page only and merges by `id`. Pages already loaded stay put.
- At the top of the table, new rows appear directly. Scrolled down, they wait behind "2 new callouts", so a row does not move under a click.
- An open drawer keeps its item and shows its new state, whatever happens to the table behind it.
- Polling every 60 s remains as the fallback.

| `FeedStatus` | When | Text |
| --- | --- | --- |
| Live | stream open, ingest fresh | "Live, checked 4s ago" |
| Reconnecting | stream dropped | "Reconnecting…" |
| Stale | server says `isStale` | "Callouts may be delayed. Last checked 10:02." as a banner |

`isStale` is based on the worker's last successful check of RelayDesk, not on the last alert. A quiet room is normal; a worker that stopped checking is not. The threshold is an open question in spec 0002.

## Loading, empty and error states

| State | Shows |
| --- | --- |
| First load | "Loading…" |
| Nothing yet | "No recent activity." |
| Filter matches nothing | "Nothing matches these filters." |
| Refetch failed | Last good table stays, with the error above it |
| Broker not connected | Table still loads; `ConnectBanner` stays on top |
| Approve refused | The server's reason in the drawer; the buttons come back only if the trade is still waiting |
| Save following or Save settings failed | The server's reason beside the button; the draft stays |

## Accessibility

- The row's click is for the mouse. The time cell holds a real button with a name, for the keyboard and screen readers.
- The drawers are modal `<dialog>`s: focus moves in, Esc closes, focus returns to the row or card.
- Follow is a button with `aria-pressed`. Its label names the Caller.
- State never depends on color alone: Following has the check and the word, Buy and Sell have words, a skipped row says "skipped".
- New rows announce through one polite live region ("2 new callouts"), not row by row.
- Touch targets are at least 44 px on phones. Reject and Approve never touch each other.

## Build order

Jonathan's order is UI and API first, brokers after. In a new repo that holds as written, because nothing can trade until a broker is wired. In this repo brokers already trade, so a setting must not appear before the server obeys it. The order below is for this repo.

1. PR #29: Activity table and drawer, Callers page with Save. Built, on today's data.
2. The Following gate and "own exits ignore the Caller" (changes 1 to 6, 9 and 10), with the new unfollow text.
3. `PUT /api/v2/following`, and Settings stops writing Following.
4. Per-Caller settings: storage and merge, Max Loss per purchase (changes 7 and 8), then the settings drawer and group edit.
5. `/api/v2/activity` with paging, `heldFromCaller` and `FeedStatus`. Needs `ingest_events` and `ingest_verdicts`.
6. Fixed-dollar and contract sizing, and the close settings chosen in open question 1.

## Acceptance

1. No request from the browser goes to a RelayDesk host.
2. The word "bot" appears nowhere in the UI, except inside a Caller's own name or message.
3. Each row of the Activity rules table has a test that gives its group, state and text.
4. Clicking a row, or pressing Enter on its time, opens the drawer. Esc closes it and returns focus.
5. Approving from the drawer keeps it open and shows the new state, even when the row leaves the current tab.
6. Clicking Follow sends no request. "Save following" sends one, with the whole list. "Discard" sends none.
7. A failed save keeps the draft and shows the error.
8. Saving Settings leaves Following unchanged.
9. Unfollowed Caller, position open, copying exits: their sell closes only what was bought from them, and their next buy does nothing.
10. The same Caller after that position closes, including by Max Loss or in the broker's app: their sell does nothing.
11. Using own exits: a Caller's trim, sell and full close place no order, for options and stocks.
12. Two Callers in the same contract with different stop losses: only the one past its limit is sold.
13. A Caller set to "Copy their exits" under an account set to "Use my own exits" is copied, and the reverse is ignored.
14. A group edit of Max Loss leaves every other setting of those Callers as it was.
15. An unreadable alert from a Caller whose position is held appears in Needs attention under the Following scope, followed or not.
16. With 200 rows loaded, a new alert refetches one page and does not move the scroll position.
17. Activity and Approve work at 390 px wide with no sideways page scroll.

## Testing Decisions

- Grouping and wording are pure functions in `activityModel.ts`, tested as a table.
- The gate, the exit choice and the merge are tested through the pipeline with a fake broker, one test per row of the gate table. The Following tests in `pipeline.test.ts` are all buys, so they stay as they are; sells from an unfollowed Caller need new ones.
- Max Loss and own-target tests gain a case with two Callers in one contract.
- Route tests follow the existing trader HTTP tests: account scope, cursor paging with a new alert arriving between pages, and a group edit that fails halfway.
- Component tests use the current Vitest and Testing Library setup.

## Out of Scope

- Bot builder, bot library, marketplace, or anything that changes state on RelayDesk.
- User-started entry orders, watchlists, charts and symbol pages.
- Inverse or fade trading per Caller.
- Merging several RelayDesk sources into one Caller from the UI.
- Notifications outside the browser.
- Changes to Performance and Recaps.

## Not verified

- **RelayDesk's payloads.** No fixture is committed, and this spec depends on no field name.
- **What an exit looks like.** No capture shows one, including whether it says how much to trim. If RelayDesk reuses one alert id for an entry and its exits, the ingest worker would drop the exits as duplicates.
- **RelayDesk's signed-in layout and exit settings.** Both come from public docs and bundle analysis (PRs [#12](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/12), [#15](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/15), [#16](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/16)).

## Open Questions

Exits and sizing:

1. **Which close settings come first?** RelayDesk has breakeven, progressive, trailing and time stops, an end-of-day close, and buttons on an open trade. We have none of them.
2. **Is a third choice wanted, "both, whichever comes first"?** That is RelayDesk's Merged mode. The decision names two.
3. **With a fixed dollar amount or contract count, does the Caller's "small" or "full" still change the size?** RelayDesk ignores the signal's size.
4. **Do trim targets sell a share of the original position or of what remains, and must they total 100%?** We use the original and don't check. RelayDesk uses what remains and requires 100%.
5. **With own exits, should a Caller's exit still cancel an entry that has not filled?** If not, the entry can fill after the Caller is already out.
6. **With own exits, must the user have a stop loss or targets totalling 100%?** Without them nothing closes a losing position.
7. **Does changing the exit choice, targets or stop loss affect positions already open?** Today it does, within seconds. RelayDesk's manual changes touch the open trade only; what a settings change does there is not documented in our notes.
8. **Should ticker lists, minimum confidence and regular hours stop applying to exits?** And on an account set to approval, should copied exits wait for a click? Today they wait, while own targets and Max Loss do not.
9. **What does "risky or normal" change?** It is a user setting, but nothing says whether it skips trades, sizes them down, or only labels them.
10. **On an unfollow, what happens to an entry still waiting for approval or not yet filled?** Spec 0001 leaves it alone, so it can still open a position.

Wider:

11. **What identifies a Caller from RelayDesk?** People follow Caller profiles, and [PR #23](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/23) gives each one our own id. Which RelayDesk field maps to it is not known; the mapper on PR #21 uses the signal id. If no Discord id arrives, every account has to pick its Callers again.
12. **New repo or this one?** Jonathan has said both. Paths and build order here are for this repo.
