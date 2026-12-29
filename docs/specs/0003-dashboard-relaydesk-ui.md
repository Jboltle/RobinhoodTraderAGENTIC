# Spec: RelayDesk-style dashboard, following Callers

Status: draft. The Activity and Callers pages are built on [PR #29](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/29), not merged. Exits and per-Caller settings are not built. All of it goes into a **new private repo, `callout-trader`**; see [Where this is built](#where-this-is-built).
Date: 2026-12-29
Glossary: [`CONTEXT.md`](../../CONTEXT.md). Following semantics: [`0001-caller-following.md`](0001-caller-following.md). Ingest is specified separately, in `0002-relaydesk-ingest.md` ([PR #18](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/18)); the tables it fills are in the `ingest_events` ADR ([PR #17](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/17)).

An earlier draft of this file is on [PR #16](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/16), and [PR #19](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/19) and [PR #27](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/27) carry a copy of it. All of them add this path, so only one version can land.

## Where this is built

The RelayDesk version is a new private repo, `callout-trader`, with an empty database. This repo stays as it is. The new one starts as a copy of the files on [PR #24](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/24)'s list, taken at commit `407a3bd`, and gets the tables from [PR #23](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/23).

- **"Today" in this file means the code at `407a3bd`**, which the copy starts from.
- **Paths are the same in both repos.** The copy keeps the `client/` and `server/` folders, `CONTEXT.md` and spec 0001, so the links here work there too. The RelayDesk worker is new, in `server/src/relaydesk/` ([PR #31](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/31)).
- **This file moves with it**, to the same path. PR #24's list does not name it yet.
- **[PR #34](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/34) is not in the copy.** It adds the settings for callouts with no price and stops using the Caller's share count, for the current trader. Either merge it before the copy is taken, or apply it to the copy.
- PR #24 renames `messageId` to `ingestEventId` and `authorId` to `callerId`. This file uses the new names.
- Nothing is carried over. Users sign in, connect their broker and choose their Callers again.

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
- **Brokers**: one login, several brokers, each with its own rules. "Copy settings" brings one in line with another.

The browser talks only to our API. It never calls RelayDesk, and nothing a user does here changes anything on RelayDesk's side.

## Decisions

Made by the owner on 2026-12-29, in our words.

| Decision | Note |
| --- | --- |
| Users follow people, not bots | |
| Activity is a table with a side drawer; follow changes apply on Save | Chosen over expanding cards and instant follow |
| Settings can differ per Caller, edited one at a time or as a group | Stop losses and entry amounts were named as examples |
| Users either copy exits, or use their own trim targets and close settings, as RelayDesk offers | |
| The exit choice is an account default that a Caller can override | Follows from the two rows above |
| An unfollowed Caller's exits still close what was copied from them, and never open anything | Applies when that Caller's exits are copied |
| Copy how RelayDesk does position sizing and stop loss | |
| Sizing and trading behavior do not depend on the broker | |
| Following filters the feed as well as the trades | |
| Risky or normal trades is a setting the user makes, never read from an alert | |
| UI and API first, broker wiring after | |
| The RelayDesk version goes in a new private repo named `callout-trader` | Settles PR #16's plan to change this repo in place |
| A callout with no price is skipped, unless the user chose to buy at the live price | A slippage percentage, 5% by default, limits how far above the live price that buy may go |
| Activity shows clearly when a callout was skipped for having no price | |
| Entry size comes only from the user's own settings | The Caller's share or contract count is never used, and never shown as if it were |
| A late exit waits for the user's approval | See [Late exits](#late-exits) |
| One login can connect several brokers, and each has its own full set of rules | See [Rules per broker](#rules-per-broker) |
| A user can copy settings from one broker to another, after comparing them | Like syncing variables between two environments on Railway. See [Copy settings](#copy-settings) |

Everything else in this file is this spec's proposal. What still needs the owner is under [Open Questions](#open-questions).

## Words on screen

| Say | Meaning | Never say |
| --- | --- | --- |
| Caller | The person whose callouts we copy | bot, signal, channel, provider |
| Follow, Following | This account opens trades from that Caller | subscribe, install, enable, add bot |
| Activity | The list of what Callers posted and what came of it | inbox, signals |
| Callout | A trade instruction from a Caller | signal, alert |
| The message | The original text, whether or not it was a Callout | raw event |
| Copy their exits, Use my own exits | The two exit choices | caller mode, ladder mode |
| Broker | One connected brokerage account, with its own rules, positions and trades | environment, workspace |
| Order, fill | What we sent; what the broker executed. Two different states | "traded" for an unfilled order |

"Alert" in this file means an **ingest event**. It is not shown to users. "Account" means one connected broker, a row in `accounts`. The person who signs in is the **login**.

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
12. As a trader with two brokers, I want to compare their settings and copy the ones I choose, so both can follow the same rules without setting everything up twice.
13. As a trader on a phone, I want to read Activity and approve a trade with one thumb.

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

Dashboard, Activity, Callers, Recaps, Settings. PR #29 also has Performance, which PR #24 leaves out of the new repo.

| Route | Screen | State |
| --- | --- | --- |
| `/` | Dashboard: KPIs, positions, trades, callout feed | layout unchanged; the feed reads `/api/activity` |
| `/activity` | Activity table and drawer | PR #29 |
| `/callers` | Following | PR #29 |
| `/callers`, settings drawer | Settings for one Caller or several | new |
| `/settings` | Broker connection and account defaults | keeps its Callers section until the settings route stops writing Following (see [API](#api)), then loses it |
| `/settings/copy?from=<id>&to=<id>` | [Copy settings](#copy-settings) | new |

"Whose activity" lives in the URL: `/activity?scope=all` or `?scope=caller:<id>`. With no `scope`, it is Following.

## Wireframes

Layout only. Colors and spacing come from the tokens in [`client/src/styles.css`](../../client/src/styles.css). No RelayDesk assets are copied. Callers, prices and times are invented. Items marked `*` are not on PR #29.

### Activity

```text
+--------------+---------------------------------------------------------------------------------------------------------+
| RH TRADER    |                                                                [Search]   Alpaca Paper v   (J)          |
|              |                                                                                                         |
|   Dashboard  | Activity                                                             Live *                             |
| > Activity   | Recent callouts and what this account did with each one.                                                |
|   Callers    |                                                                                                         |
|   Recaps     | Whose activity [Following v]   [Ticker, Caller or reason    ]                                           |
|   Settings   |                                                                                                         |
|              | [All 5]  [Trades 1]  [Needs attention 2]  [Did not trade 1]  [Other 1]                                  |
|              |                                                                                                         |
|              | Time   Caller      Side  Contract             Caller $  State           What happened                   |
|              | -----------------------------------------------------------------------------------------------         |
| +----------+ | 10:42  (o) Avery   BUY   NVDA $150 call 1/15  $2.40     needs approval  Buy 2, limit $2.45, $490        |
| | Alpaca   | | 10:31  (o) Jordan  SELL  SPY $600 put 12/30   $1.12     filled          Sold 3 @ $1.10                  |
| | PAPER    | | 10:12  (o) Riley   BUY   TSLA $480 call 1/8   no price  skipped         [No price] Riley gave no price. |
| | $25,310  | | 10:05  (o) Avery   -     -                    -         check this      You hold AMD $140 call: an exit?|
| | 3 open   | | 09:58  (o) Jordan  -     -                    -         not a callout   No trade in this message.       |
| +----------+ |                                                                                                         |
|              | Last 100 callouts. [Load older] *                                                                       |
+--------------+---------------------------------------------------------------------------------------------------------+
```

- A click anywhere on a row opens the drawer. The time is a button, so the keyboard reaches it too.
- There are no action buttons in the table. Approve and Reject live in the drawer, next to the message they act on.
- **Needs attention counts and lists everything waiting for this account**, whatever "Whose activity" or the age of the message, so nothing waiting can be hidden by a filter. The search box still narrows the list, not the number.
- The other tabs, their counts and the search box work on the rows already loaded, as on PR #29. "Load older" adds the next 100. My trades is the full history.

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
| | (o) Avery   #alerts                              10:42 | |
| | "NVDA 1/15 150C 2.40"                                  | |
| +--------------------------------------------------------+ |
|                                                            |
| Avery's settings > *                                       |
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
| | [x]*   (o)    Avery                 [Follow] |   | [x]*  ((o))v  Jordan             [Following] |   |
| |       Last seen 10:42                        |   |       Last seen 10:31                        |   |
| |       4 recent callouts                      |   |       2 recent callouts                      |   |
| |       Copies exits, stop 30%, custom > *     |   |       Account settings > *                   |   |
| +----------------------------------------------+   +----------------------------------------------+   |
| +----------------------------------------------+   +----------------------------------------------+   |
| | [ ]*   (o)    Riley                 [Follow] |   | [ ]*   (o)    Theo                  [Follow] |   |
| |       Last seen 10:12                        |   |       Last seen Dec 28                       |   |
| |       1 recent callout                       |   |       0 recent callouts                      |   |
| |       Still closing 1 position * · custom >  |   |       Account settings > *                   |   |
| +----------------------------------------------+   +----------------------------------------------+   |
|                                                                                                       |
| +--------------------------------------------------------------------------------------------------+  |
| | Not saved yet. Trades follow the new list from the next callout after you save.                  |  |
| | You hold 1 position from Avery. Their trims and sells keep            [Discard] [Save following] |  |
| | being copied until it closes. *                                                                  |  |
| +--------------------------------------------------------------------------------------------------+  |
+-------------------------------------------------------------------------------------------------------+
```

- The checkbox picks Callers for a group edit. It never changes Following. The Follow button never changes settings.
- The picture shows Avery just unfollowed and not saved yet. The bar at the bottom appears only while there are unsaved follow changes.
- `((o))v` is followed: full color, brand ring, check. `(o)` is not: gray.

### Caller settings drawer

New. It uses the same drawer as Activity and has its own Save.

```text
+-------------------------------------------------------------------------+
| Avery's settings                                                    [x] |
| Alpaca Paper. Anything not set here follows your account.               |
|                                                                         |
| ENTRY AMOUNT                                  Account                   |
|   Options, small      [ 0.25 ] %              0.5%           [Reset]    |
|   Options, medium     [ 0.5  ] %              1%             [Reset]    |
|   Options, full       2%   from account                      [Change]   |
|                                                                         |
| EXITS                                                                   |
|   (o) Copy Avery's exits                      My own exits   [Reset]    |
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

### Settings, callouts with no price

New, in the account's Settings.

```text
+-------------------------------------------------------------------------+
| CALLOUTS WITH NO PRICE                                                  |
|   (o) Skip them                                                         |
|   ( ) Buy at the live price                                             |
|       Slippage        [ 5    ] % above the live price at most           |
|                                                                         |
|   Applies only when the Caller gives no price.                          |
+-------------------------------------------------------------------------+
```

Skip is the default. Slippage starts at 5% and is greyed out while Skip is chosen. The rules are under [Callouts with no price](#callouts-with-no-price).

### Copy settings, compare

New. It opens from "Copy settings" in Settings, and is offered when a broker is first connected.

```text
+-------------------------------------------------------------------------------------------------------+
| Copy settings                                                                                         |
| From [Alpaca Paper    PAPER v]    to [Robinhood    LIVE v]    [Swap]                                  |
| Copies once. Later changes on one broker do not change the other.                                     |
|                                                                                                       |
| ! From paper to live. Changes marked RISK are not ticked for you.                                     |
|                                                                                                       |
|     Setting                Alpaca Paper        Robinhood now       Robinhood after                    |
| ----------------------------------------------------------------------------------------------------- |
| BUYING                                                                                                |
| [ ] Trades                 Immediate           Ask me first        Ask me first         RISK          |
| [ ] Options, full          5% = $1,265         2% = $120           2% = $120            RISK          |
| [x] Cooldown               600 s               300 s               600 s                              |
|                                                                                                       |
| EXITS                                                                                                 |
| [x] Exits and targets      My own exits        Copy exits          My own exits                       |
| [ ] Max loss               Off                 30%                 30%                  RISK          |
| [ ] Daily loss limit       $500 = 2.0%         $200 = 3.3%         $200 = 3.3%          RISK, $       |
|                                                                                                       |
| CALLERS                                                                                               |
| [ ] Follow Riley           Following           Not following       Not following        RISK          |
| [x] Avery, max loss        20%                 30% from broker     20%                                |
|                                                                                                       |
| 22 settings are the same.  [Show]                                                                     |
| Robinhood has 2 open positions. They keep the exit rules they have now.                               |
|                                                                                                       |
|                                              [Tick all]  [Cancel]  [Review 3 changes]                 |
+-------------------------------------------------------------------------------------------------------+
```

"Review" lists only the ticked changes, says what each does, and ends in a button that names the destination: "Apply 3 changes to Robinhood LIVE". The rules are under [Copy settings](#copy-settings). On a phone each setting is a card with the three values below each other.

### Dashboard, My trades

```text
| Caller      | Contract            | Side | Qty | Ours   | Theirs       | Live   | Time  | Outcome          |
|-------------|---------------------|------|-----|--------|--------------|--------|-------|------------------|
| (o) Avery   | NVDA $150 call 1/15 | BUY  | 2   | $2.45  | $2.40        | -      | 10:42 | Reject / Approve |
| (o) Jordan  | SPY $600 put 12/30  | SELL | 3   | $1.10  | $1.12  -1.8% | -      | 10:31 | filled @ $1.10   |
| (o) Avery   | AMD $140 call 1/8   | BUY  | 1   | $1.90  | $1.88  +1.1% | +12.4% | 09:51 | filled @ $1.90   |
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
| | 10:42  (o) Avery  BUY   NVD… | |   | The message                      |
| | 10:31  (o) Jordan SELL  SPY… | |   | (o) Avery                  10:42 |
| | 10:12  (o) Riley  BUY   TSL… | |   | "NVDA 1/15 150C 2.40"            |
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
| `ActivityDetailDrawer` | `components/activity/ActivityDetailDrawer.tsx` | PR #29. Gains the link to the Caller's settings, and "Mark as checked" on a notice |
| `ActivityStateBadge`, `ReasonBadge` | `components/activity/ActivityBadges.tsx` | PR #29. `ReasonBadge` gains the link to the setting |
| `activityModel` | `components/activity/activityModel.ts` | PR #29: group, state and explanation, as pure functions |
| `FeedStatus` | `components/activity/FeedStatus.tsx` | new |
| `CallerScopeSelect` | `components/callers/CallerScopeSelect.tsx` | PR #29: "Whose activity" |
| `CallerDirectory`, `CallerCard` | `components/callers/CallerDirectory.tsx` | PR #29: cards, draft, Save bar. Gains the checkbox and settings line |
| `FollowingSummary` | `components/callers/FollowingSummary.tsx` | PR #29: count, Select all, Clear all |
| `CallerAvatar` | `components/callers/CallerAvatar.tsx` | PR #29 |
| `CallerSettingsDrawer` | `components/callers/CallerSettingsDrawer.tsx` | new: one Caller or several |
| `BehaviorFields` | `components/settings/BehaviorFields.tsx` | new: the size, exit, stop and filter fields taken out of `SettingsForm`, so Settings and the drawer cannot drift apart |
| `CopySettings` | `components/settings/CopySettings.tsx` | new: compare, tick, review, apply |
| `AccountMenu` | `components/AccountMenu.tsx` | existing. Gains the number waiting on each broker |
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

Every alert is listed once it has been judged, and falls in exactly one group.

| What happened | Group | State | What happened, in words |
| --- | --- | --- | --- |
| `pending_approval` | Needs attention | needs approval | size, limit, cost |
| `pending_approval`, a [late exit](#late-exits) | Needs attention | needs approval | "Avery sold this 14 minutes ago. Sell your 2?" |
| Newest message of an open [notice](#possible-missed-exits) | Needs attention | check this | "You hold NVDA $150 call from Avery. This may be an exit: check the message." |
| `submitted`, no fill yet | Trades | the order's state | "Order sent, not filled" |
| `submitted`, part or fully filled | Trades | the order's state | "Filled 1 of 3 @ $1.10" |
| Order ended with nothing filled | Did not trade | the broker's state | "Order cancelled, nothing filled" |
| `execution_failed` | Did not trade | failed | the reason |
| Skipped: the callout gave no price and the account skips those (`no_stated_price`) | Did not trade | skipped | Badge "No price", then "Riley gave no price." |
| Skipped: no price, and no live price to buy at (`no_quote`) | Did not trade | skipped | Badge "No live price", then "Riley gave no price, and the broker has no live price." |
| `risk_rejected`, any other code | Did not trade | skipped | reason badge, then the reason |
| `rejected` | Did not trade | rejected by you | "You rejected this" |
| Callout, no outcome, Caller not followed | Did not trade | not traded | "You don't follow Theo" |
| Callout, no outcome, Caller followed, under 2 minutes old | All only | working | "Working on this callout." |
| The same, older | Did not trade | not traded | "Nothing was recorded for this account" |
| `missed`: a late Buy | Did not trade | missed | "Arrived too late to buy" |
| `failed`: an entry we cannot use (`unrecognized_entry`) | Did not trade | not traded | "Couldn't read this entry" |
| `failed`: a message about a position the Caller holds (`management_message`) | Other | update | "An update on Avery's own position." |
| `failed`: anything else | Did not trade | not read | "Couldn't read this message" |
| `not_callout` | Other | not a callout | "No trade in this message." |

The first three rows win over the rest. The codes are the mapper's, on [PR #21](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/21).

- When a callout gives no price, the "Caller $" column says "no price", never a dash or $0, whatever the account did with it.
- **Sizes shown are always this account's own.** A count such as "100 shares" appears only inside the original message. It is not in the table, the order box or the API.
- An order cancelled after a partial fill stays in Trades and shows the filled quantity.
- "You don't follow" is judged against Following *now*. Following is not stored per alert, so the row must not claim to know what it was at the time.
- **Following scope includes Callers whose positions are still open.** Otherwise, unfollowing somebody would hide the exits still being copied from them.
- Neither the scope nor the search affects trading. The trade gate is on the server.
- With nobody followed and nothing held: "This account follows nobody yet. Choose who to copy on the Callers page."

### Callouts with no price

- **Skip** (default): nothing is bought, and the row says "No price". The badge links to the setting.
- **Buy at the live price:** the trader reads the live price just before ordering and sends a limit order. The limit is never more than the slippage above that price, so it is rounded down to the broker's price step. If the price has moved further, the order can stay unfilled.
- No live price means no order: "No live price". The same goes for a limit that would round down to below the live price, as in PR #18; the row then says "No price step fits within your 5% slippage."
- The size is worked out at that limit, so it stays within the user's percentages.
- **Approving one later reads the live price again** and resets the limit. The number of contracts can go down, never up. If there is no live price then, nothing is sent and the trade keeps waiting, with the reason beside the buttons. It uses the settings of that moment: if buying without a price has been turned off since, approving ends the trade as "No price".
- The drawer shows how the limit came about: "No price from Riley. Live price $1.00, limit $1.05."
- A callout that has a price, and every exit, is unaffected.

The setting is per account, so the verdict cannot refuse these alerts for everyone. The mapper on PR #21 does that today with `missing_price`. It has to pass the entry on as a callout with no price, and each account then decides.

Names, as in PR #34:

| Name | Meaning |
| --- | --- |
| `buyUnpricedCallouts` | On or off, off by default. Off skips the callout |
| `slippagePct` | 0 to 10, 5 by default |
| `no_stated_price` | Skipped, because `buyUnpricedCallouts` is off |
| `no_quote` | `buyUnpricedCallouts` is on, but there is no usable live price, or no price step within the slippage |

### Late exits

An exit is late when it is more than two minutes old. It is never sold on its own, and never recorded as `missed`. These are the rules of [PR #17](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/17) and [PR #18](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/18):

- Each account that copies exits and still holds something bought from that Caller, followed or not, gets **a sale waiting for approval**, even if its trades are otherwise immediate.
- It is under Needs attention, and says how late it is.
- **Approving reads the position and the price again.** It sells no more than is still open and held from that Caller, and does not reuse the Caller's old limit.
- With the broker disconnected the sale still waits, and says "Reconnect your broker first."
- It waits until the user acts or the position closes. When the position closes first, the row moves to Did not trade: "You no longer hold this."
- With own exits, or nothing held from that Caller, nothing is sold, the same as for an exit on time.

### Possible missed exits

A message we could not act on may have been an exit. That matters only to accounts that hold something from that Caller and copy their exits, so only they get a **notice**.

- **What opens one:** a `management_message`, or any other unreadable message that is not labelled an entry, on time or late. A Trim or Sell we can read never does; when late, it is a [waiting sale](#late-exits). So an alert is mapped before its age is checked.
- **One open notice per account and Caller.** RelayDesk's `management` messages are often plain updates, and one notice for each would teach users to ignore them. A later message updates the open notice ("3 messages since 10:05") and is not announced again. It is per Caller, not per position, because a message may not say which position it means. The drawer lists all the positions held from them.
- **It closes** when nothing from that Caller is held any more, or when the user presses "Mark as checked" in the drawer. The next such message opens a new one.
- Notices are stored when the message is judged, never worked out while loading a page.

Until notices exist, PR #29's rule stays: every unreadable message is under Needs attention.

### Skip reasons that link to a setting

| Code | Links to |
| --- | --- |
| `cooldown_active`, `daily_cap_reached` | Limits and cooldowns |
| `daily_loss_limit` | Daily loss limit |
| `ticker_blocked`, `ticker_not_allowed` | Tickers |
| `lotto_blocked`, `outside_market_hours`, `low_confidence` | Filters |
| `no_stated_price`, `no_quote` | Callouts with no price |
| `insufficient_capital` | Position sizing |
| `own_targets` | Exits |
| `broker_unavailable` | Broker connection |

When the value came from a Caller's own settings, the link opens that Caller's drawer instead of Settings. Other codes show their reason with no link.

## Following rules

- Following is per broker. The page always names the account it is changing.
- **Edits are a draft until "Save following".** "Discard" drops them. Trades use the new list from the next callout after the save.
- A failed save shows the error in the bar and keeps the draft.
- Following somebody never trades their earlier callouts.
- "Select all" writes today's Callers by name, so a Caller added later still starts unfollowed.
- An empty list means nobody. The old `null`, "everyone, including Callers added later", does not exist in the new schema, so its handling in the client and `TradeSettingsSchema` goes.
- **Unfollowing means no new trades.** What happens to open positions depends on the exit choice, below. A Caller keeps their settings after an unfollow, and their card stays editable.

The bar says what will happen to open positions when an edit unfollows someone:

| When | Text |
| --- | --- |
| Copying their exits | "You hold 1 position from Avery. Their trims and sells keep being copied until it closes." |
| Using own exits | "You hold 1 position from Avery. Your own targets and max loss keep running on it." If neither is set: "Nothing will close it for you." |

PR #29 warns that their trims and sells will no longer be copied. That describes the old gate, so the text changes together with the gate.

## Exits

Each account has a default, and each Caller can override it:

- **Copy their exits** (`exitMode: 'caller'`, today's default). The Caller's trims and sells are copied.
- **Use my own exits** (`exitMode: 'ladder'`). The Caller's trims and sells are ignored, all of them. The user's trim targets and close settings decide.

Max Loss runs with either choice, as RelayDesk's stop loss does.

### What the Following gate must do

| Caller | They post | Copy their exits | Use my own exits |
| --- | --- | --- | --- |
| Followed | Buy | risk checks, then trade | same |
| Anyone | Average | nothing; an Average is never copied | nothing |
| Followed | Trim, Sell | sells from that Caller's positions | ignored, recorded as `own_targets` |
| Unfollowed, position still open | Buy | nothing | nothing |
| Unfollowed, position still open | Trim, Sell | **sells from that Caller's positions only** | ignored |
| Unfollowed, nothing open | anything | nothing, no record | nothing, no record |

Today the gate in `runForAccount` ([`server/src/trader/pipeline/index.ts`](../../server/src/trader/pipeline/index.ts)) returns before it looks at the Action, so every row for an unfollowed Caller is "nothing". [PR #23](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/23) has the same table for the new repo.

### What exists, compared with RelayDesk

RelayDesk's side comes from its public docs, in `TRADING-FLOWS.md` on [PR #12](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/12). It has not been checked against the signed-in app.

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
2. **No whole-position fallback for an unfollowed Caller.** When `lotsForExit` finds no recorded purchase in the contract, it sizes the exit from everything the account holds. For an unfollowed Caller that must sell nothing. PR #23 drops the fallback for everyone.
3. **Store what is still open, and check it with the broker before selling.** "Until those close" is asked on every exit, for every account, and today the answer means reading the account's whole trade history. See [Open purchases](#open-purchases). A Max Loss close, or a sale in the broker's app, does not mark the purchase as sold in our records, so the last word before a sale is the broker's position, as `heldByLot` does for own targets.
4. **Own exits must ignore everything the Caller posts.** Today only option trims are ignored. A full close still sells the rest, and an exit cancels an entry that has not filled (open question 5).
5. **Notices** for [possible missed exits](#possible-missed-exits).
6. **Positions the new trader did not buy.** Its database starts empty, so whatever an account already holds, stock or option, has no recorded purchase and no Caller. No Caller's exit may sell it, followed or not, and own targets do not reach it. It has only Max Loss. The Callers page counts recorded purchases only, so it does not show these.
7. **Per-Caller settings on the server.** There is no storage for them. One function must merge account and Caller settings, and the pipeline, the target sweep, Max Loss and the broker-stop code must all use it. It keeps applying to an unfollowed Caller until their positions close. Storage is one row per account and Caller (`caller_settings`), holding only the fields that are set. PR #23 leaves that table out until this is settled. A fan-out loads the settings of all its accounts in one query, not one per account.
8. **Max Loss per Caller.** It judges a whole broker position at one average price and sells all of it. If two Callers called the same contract, a stop for one would sell both. It has to work per purchase and record which ones it sold. Positions with no Caller keep the account's Max Loss.
9. **Entry rules must not block copied exits.** The ticker lists, minimum confidence and regular-hours filter also apply to sells today, so any of them can leave a position open. Whether they should is open question 8. Age also blocks them: today's code records an exit handled more than 120 s after it was posted as `missed`. It has to become a [waiting sale](#late-exits) instead.
10. **Two texts in Settings.** Exits says a Caller's full close still closes the rest, which change 4 makes false. Max loss says a stop rests at the broker, which is already false.
11. **Ingest has to deliver exits.** The mapper on PR #21 reads entries only. Until exits are mapped, "Copy their exits" copies nothing from RelayDesk, and the Callers page must say so.
12. **Entry size from the user's settings only.** Today a share or contract count in the message replaces the user's percentage, and a dollar amount lowers it. Neither may count for an entry. This is about buying; how much of a position a Caller's trim sells is a separate rule. PR #34 changes it for the current trader.
13. **Callouts with no price.** Today they go out as market orders. They need the [setting](#callouts-with-no-price), the slippage limit, and a mapper that passes them on.
14. **Rules per broker**, and [Copy settings](#copy-settings): see [What must change for this](#what-must-change-for-this). Exit rules are then looked up in this order: the purchase's own, the Caller's, the broker's.

## Rules per broker

Every connected broker has its own full set of rules: Following, per-Caller settings, sizing, exits, limits, and the no-price choice with its slippage. Nothing is shared between two brokers of one login.

### What the code does today

Most of this is already there:

- `accounts` holds one row per connected broker, and `accounts.user_id` ties several rows to one login. The settings and `followed_caller_ids` are columns on that row.
- `runForAccount`, the target sweep, Max Loss and the broker stops each read the settings of the account they work on. Daily limits and cooldowns count that account's trades only.
- `AccountMenu` chooses which broker the screens show. Every connected broker trades, shown or not.
- Disconnecting and reconnecting keeps the rules.

### What must change for this

1. **Users need their own Alpaca login.** Today a user can have one Robinhood account. Alpaca is reached with one key that belongs to the deployment, only a paper account can be added, and it can be limited to one owner's email. Each account must hold its own login, encrypted in `accounts.credentials` as Robinhood's is. Open question 12 asks which accounts to allow.
2. **Connecting a broker must not copy rules by itself.** `ensureAlpacaPaperAccount` copies every setting of the account on screen into the new one, Following and automatic buying included, and says nothing. A new broker must start with the defaults: ask before trading, follow nobody. The user is then offered "Copy settings".
3. **Per-Caller settings belong to a broker and a Caller**, never to a login and a Caller.
4. **Trades waiting on the other broker must be visible.** The live stream and Needs attention cover only the broker on screen, so a late exit on another could wait unseen. The account menu shows the number waiting on each broker, and its button shows a dot when another one has any.
5. **Say which broker.** Following, Settings, the review step and every Approve button name it, with PAPER or LIVE.

If two brokers follow the same Caller, both buy, each by its own rules. No limit spans the two.

## Copy settings

A one-time copy from one of the login's brokers to another. There is no link afterwards.

### What can be copied

| Copied, if ticked | Never copied |
| --- | --- |
| Following, one Caller at a time | Broker login, connection state, label |
| Per-Caller settings, one setting at a time | Paper or live |
| Sizing, limits, filters, tickers | Positions, trades, trades waiting for approval |
| Exit choice with its targets; Max Loss | Notices |
| Immediate or approval | What today's trades already used of the daily limits |
| `buyUnpricedCallouts` with `slippagePct` | |

- **Settings that only make sense together are one tick:** exit choice and targets, Max Loss % and $, daily loss % and $, `buyUnpricedCallouts` and `slippagePct`.
- **Per-Caller values are compared as they really apply.** "30% from broker" means the Caller has no value of their own. Copying from a Caller without one removes the destination's own value, so the destination's default applies. The "after" column always shows the result of the current ticks.
- Copying everything makes the rules the same, not the results. Buying power, prices and fills still differ.
- The destination may be disconnected. Its balance is then unknown, and the page says so.

### Warnings

**Changes that raise risk are marked RISK and start unticked.** All others start ticked. "Tick all" includes them. They are marked in every direction, and copying from paper to live adds the banner.

| Raises risk when the destination gets |
| --- |
| Immediate instead of approval |
| Max Loss or the daily loss limit off, or higher |
| A larger size, a higher single-contract limit, more trades a day or a shorter cooldown |
| A blocked ticker allowed, or a longer or empty list of allowed tickers |
| Lotto callouts on, trading outside regular hours, or a lower minimum confidence |
| `buyUnpricedCallouts` on, or a higher `slippagePct` |
| One more Caller followed |
| Own exits with no Max Loss, or with targets below 100% |

The last one is judged on the result, not on one setting: unticking Max Loss while ticking own exits can cause it.

- **Fixed dollar amounts** are marked "$" and shown as a share of each broker's buying power when the two differ: "$500 = 2.0%" beside "$200 = 3.3%". The amount is never converted. Percentages show their dollars, because 5% of a larger account is a larger trade. The same goes for the fixed-dollar and contract sizes still to come.
- **A setting the destination's broker cannot carry out** is shown but cannot be ticked, with the reason. Each adapter lists the settings it does not support, and Settings greys out the same ones. Robinhood and Alpaca support all of today's settings, so both lists start empty.

### Positions already open on the destination

**They keep the exit rules they had.** The copy applies to purchases made after it.

Today the opposite would happen. Own targets and Max Loss read the settings again on every sweep, so a copy would act on open positions within seconds: a new 20% Max Loss would sell a position that is down 25%, and a switch to own exits would sell one that is already up 50%. Copying "Max Loss off" would leave an open position unprotected.

- When a copy changes the exit choice, targets or Max Loss, each open purchase it would affect first stores the rules that apply to it now, in `trades.exit_rules`. That includes buys that are waiting for approval or not yet filled.
- `exit_rules` wins over the Caller's and the broker's settings. Empty, the normal case, means "use the current settings", as today.
- Such a position says "Keeps its earlier exit rules", with **"Use current settings"**. That warns first when it would sell at once.
- A Caller who is no longer followed after the copy is treated as after any unfollow: their exits still close what was bought from them, if that purchase copies exits.
- **A position with no recorded purchase cannot keep old rules**, because there is no row to store them on. Only Max Loss applies to it. If the copied Max Loss would sell one at once, that change is marked RISK, starts unticked and names the position.
- Trades waiting for approval keep their size and stay in the list. One thing still follows the copied settings: a waiting buy with no stated price reads `buyUnpricedCallouts` and `slippagePct` when it is approved, as after any edit. The review step says so when one is waiting.
- Limits count what the destination already did today, so a lower limit can stop its buying for the rest of the day.

### Applying

- **All ticked changes or none**, in one transaction, including those in `caller_settings` and `exit_rules`.
- **Refused if either side changed** since the comparison: "Settings changed since you compared them. Look again." Each account has a `settings_version` that goes up with every change to its rules, per-Caller ones included. `accounts.updated_at` cannot do this, because refreshing a broker login changes it too.
- The browser sends which settings were ticked, never their values. The server reads the values from the source.
- Both accounts must belong to the login. Another login's account answers like one that does not exist.
- The trader reads an account's settings and per-Caller settings together, so an alert handled during a copy uses all old or all new rules.
- **Every copy is recorded** in `settings_copies`: when, from, to, and each change with its old and new value. Settings shows "Copied from Alpaca Paper on Dec 29, 3 changes" with the list.

## Per-Caller settings

- Account settings are the default for every Caller. A Caller's settings are only the differences, merged on the server at trade time.
- Each field is either inherited or set. The form shows the account's value beside it, and Reset returns it to inherited.
- **Off is a value, not "inherit".** In account settings an empty Max Loss means off. In a Caller's settings empty means inherit, so off is stored as `0`.
- Trim targets are overridden as a whole list, never level by level.
- A group edit changes only the fields the user touched, for the selected Callers, all or none. It never changes Following.
- The rules live above the broker adapters, so a setting works the same on every broker. If a broker cannot carry one out, its adapter says so and the setting is greyed out there.

| Setting | Per Caller |
| --- | --- |
| Entry amount: small, medium, full, lotto and single-contract percentages, for options | Yes |
| Exit choice and trim targets | Yes |
| Max Loss, % and $ | Yes |
| Cooldown, lotto callouts | Yes |
| Risky or normal | Yes, once open question 9 says what it does |
| Trades per day, daily loss limit | No. They protect the whole account |
| Immediate or approval, tickers, minimum confidence, regular hours | No |
| Callouts with no price (`buyUnpricedCallouts`), slippage (`slippagePct`) | No |

The three "No" rows are this spec's proposal; the owner has not been asked about them.

### Entry amounts, compared with RelayDesk

| RelayDesk | Here today |
| --- | --- |
| Fixed dollars per trade | None |
| Number of contracts | None as a setting |
| % of equity | % of **buying power**. The user sets one for small, medium and full; the Caller's size word picks which |
| Ignores any size in the signal | Today a count or dollar amount in the message is used. That stops (change 12) |

Copying RelayDesk's sizing means adding fixed dollars and contracts. How they combine with the Caller's size words is open question 3. The mapper on PR #21 finds no size word in RelayDesk's alerts, so as it stands every option entry uses the "small" percentage.

## API

PR #29 works on today's routes. These replace them. The new repo has one client and no older version to keep working, so there is no `v2` in the paths.

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/api/activity?scope=&cursor=` | One `ActivityPage`: 100 alerts, newest first |
| GET | `/api/attention` | Everything waiting for this account: `AttentionList` |
| POST | `/api/notices/:id/checked` | "Mark as checked" |
| GET | `/api/callers` | Roster for this account: `CallerSummary[]`. Same path as today, new shape |
| PUT | `/api/following` | `{ callerIds }`: the whole list, as Save sends it |
| PATCH | `/api/callers/behavior` | `{ callerIds, patch }`: one Caller or a group, all or none |
| GET | `/api/settings/copy?from=&to=` | `SettingsComparison` |
| POST | `/api/settings/copy` | `SettingsCopyRequest`; 409 `settings_changed` when either version moved |
| POST | `/api/trades/:id/use-current-exits` | Clears `exit_rules` on one purchase |
| GET | `/api/trades?cursor=` | One page of `TradeItem`. Replaces `/api/decisions` |

`/api/callouts` goes once Activity and the Dashboard feed read `/api/activity`. Approve, reject, settings, book, portfolio and accounts keep their current routes; approve and reject take the ingest event id. As today, the session names the user, and a write carries the account it was rendered for so a stale tab is refused. A copy names both accounts itself, and works whichever is on screen. `/api/accounts` gains the number waiting on each account.

```ts
/** The same for every account, so it can be pushed to all of them at once. */
interface Alert {
  id: string
  /** RelayDesk's own time; null when it sent none we could read. */
  occurredAt: string | null
  /** occurredAt, or when we captured it. What the list is sorted by, and the time it shows. */
  listedAt: string
  caller: { id: string; displayName: string; avatarUrl: string | null } | null
  text: string | null
  disposition: 'callout' | 'not_callout' | 'failed' | 'missed'
  /** The mapper's code on a failed alert. */
  code: string | null
  /** Technical reason; shown in the drawer only. */
  reason: string | null
  /** Set only when disposition is 'callout'. The Caller's share or contract count is left out on purpose. */
  callout: {
    action: 'buy' | 'sell'
    ticker: string
    option: OptionContract | null
    /** Null when the Caller gave no price. */
    limitPrice: number | null
  } | null
}

interface ActivityItem extends Alert {
  /** This account's outcome; null when nothing was recorded for it. */
  decision: Decision | null
}

interface ActivityPage {
  items: ActivityItem[]
  nextCursor: string | null
  attentionCount: number
  ingest: IngestStatus
}

interface IngestStatus {
  lastCheckedAt: string | null
  isStale: boolean
}

interface MissedExitNotice {
  id: string
  latestAlert: Alert
  messageCount: number
  openedAt: string
  /** What the account still holds from that Caller. */
  held: { ticker: string; option: OptionContract | null }[]
}

interface AttentionList {
  count: number
  /** Newest 100 of each. */
  approvals: ActivityItem[]
  notices: MissedExitNotice[]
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
    | 'maxSingleContractPct' | 'exitMode' | 'trimLevels' | 'cooldownSeconds' | 'allowLottoTrades'
  > & { maxLossPct: number; maxLossUsd: number }
>

/** Null returns a field to inherited; an absent field is left alone. */
type CallerBehaviorPatch = { [K in keyof CallerBehavior]?: CallerBehavior[K] | null }

interface TradeItem {
  decision: Decision
  caller: Alert['caller']
  callerPrice: number | null
  /** Null for a Max Loss exit or an own-target sell. */
  activityId: string | null
}

interface SettingsComparison {
  from: ComparedAccount
  to: ComparedAccount
  differences: SettingDifference[]
  sameCount: number
}

interface ComparedAccount {
  id: string
  label: string
  isPaper: boolean
  settingsVersion: number
  /** Null when the broker could not be read. */
  buyingPowerUsd: number | null
  openPositionCount: number
}

interface SettingDifference {
  /** Stable name of the tick, such as 'maxLoss', 'follow:<callerId>' or 'caller:<callerId>:maxLoss'. */
  key: string
  callerId: string | null
  from: ComparedValue
  to: ComparedValue
  raisesRisk: boolean
  isFixedUsd: boolean
  /** Why the destination's broker cannot do this; null when it can. */
  unsupportedReason: string | null
  /** Positions without a recorded purchase that this change would sell at once. */
  sellsNow: { ticker: string; option: OptionContract | null }[]
}

interface ComparedValue {
  /** As it applies, inherited or not. */
  value: unknown
  isInherited: boolean
}

interface SettingsCopyRequest {
  from: { accountId: string; settingsVersion: number }
  to: { accountId: string; settingsVersion: number }
  keys: string[]
}
```

- These are **our** shapes. RelayDesk field names stop at the ingest worker, so a change on their side cannot break the UI.
- **Order is `listedAt` descending, then `id` descending**, and the cursor holds both. Two alerts in the same second are never skipped or repeated. An alert with no time of its own is listed by when we captured it, not at the very end where nobody would see it.
- `raw` is never read for a list.
- `TradeItem` carries its Caller. Today the client joins trades to the last 100 callouts, so an older trade loses its Caller and shows a dash.
- **Settings must stop owning Following.** `PUT /api/settings` replaces every field. A Settings form opened before a save on the Callers page writes the old list back, and a save that leaves the list out sets it to nobody. The route must leave Following untouched. That ships with `PUT /api/following`, and only then does Settings lose its Callers section.

## Live updates and scale

The rule: **an open dashboard costs nothing in the database when an alert arrives.** An alert is read once and pushed. Work for one account happens only when something changed for that account.

The alternative is a change notice that makes every dashboard refetch its page and counts. That costs dashboards × alerts × trade history. The `book` event works that way today, and Activity must not copy it.

### What is pushed

The existing stream ([`client/src/lib/stream.ts`](../../client/src/lib/stream.ts)) gains five events:

| Event | Sent to | Carries | Database work |
| --- | --- | --- | --- |
| `activity` | every open dashboard | the new `Alert`s, whole | one read per alert, per trader process |
| `outcome` | the account it belongs to | one `Decision` and `attentionCount`, on every change, fills included | one count, over an index |
| `notice` | the account it belongs to | one `MissedExitNotice`, opened, updated or closed, and `attentionCount` | the same |
| `attention` | every open dashboard of the same login | `{ accountId, attentionCount }`, when it changes on any of its brokers | none; it reuses the count above |
| `ingest` | every open dashboard | `IngestStatus`, only when `isStale` flips | one read of one row every 15 s, per trader process |

- `activity` holds nothing private, so the text is built once and the same bytes go to everybody. The browser applies "Whose activity" itself, from Following and the open position counts in the roster.
- Alerts that arrive together go out together, at most one `activity` event every 500 ms. After an outage it holds the newest 100, and the client replaces its list instead of merging, so no gap is left in the middle.
- The browser joins an outcome to its alert by id, whichever comes first. A pushed outcome beats a page that was requested before it arrived.
- An `outcome` that opens or closes a position also refreshes that account's roster. Nobody else's.
- A dashboard that reads too slowly is disconnected once 1 MB is waiting for it, and starts again. It must not use up the server's memory.

### What is loaded

- The client opens the stream first, then loads the first page, so nothing falls in between. After that it loads a page only for "Load older", a change of "Whose activity", or a reconnect.
- **Everyone** reads 100 rows from an index on `(listed_at, id)`. **Following** and one Caller read at most 100 rows per Caller in scope from an index on `(caller_id, listed_at, id)`, then keep the newest 100. Neither depends on how much history there is. `listed_at` is a stored column.
- The account's outcomes for those 100 alerts come from one lookup on the unique key `(account_id, ingest_event_id)`.
- **Only Needs attention is counted on the server**, from two partial indexes: approvals waiting, and open notices. The other tabs count the rows the browser holds.
- After a lost connection the client waits a random 1 to 10 s, doubling up to 60 s. Otherwise a deploy would bring every dashboard back in the same second. No data for 45 s, two missed heartbeats, counts as lost.
- While the stream is down the client polls the first page every 60 s, give or take 20%. While it is up, it does not poll. `@fastify/etag` keeps answering 304 when nothing changed. `feedVersion`, which hashes 100 rows on each poll, goes away with `/api/callouts`.

### Open purchases

Who still holds something from a Caller is needed by the gate, notices, the Following scope and the Callers page. Today `lotRows` in [`db.ts`](../../server/src/trader/db.ts) reads every trade the account ever made to answer it.

- Each buy stores its own **open quantity**: what filled, minus sells that are working or filled. It changes in the same transaction as the fill or the sell. A sell that dies gives its quantity back.
- A partial index on `(caller_id, account_id)` where the open quantity is above zero finds all holders of a Caller at once. One on `(account_id, caller_id)` gives an account's counts.
- An expired contract counts as closed.
- A sale in the broker's app is found by comparing with the broker's position: before any copied exit sells, whenever an open dashboard reads positions, and once a day after the close for the rest. A count on screen can be behind until then. A sale cannot, because the broker is always asked first.

Notices use the same index: one statement opens or updates the notice of every holder that copies the Caller's exits.

### More than one trader process

`TraderEvents` reaches only dashboards connected to its own process, and the ingest worker is a separate process. So:

- **The trader sends these events, not the worker**: `activity` once it has judged an alert, `outcome` once an account's result is recorded.
- With one trader process, as today, the in-process emitter is enough.
- With more, each change also goes out as a Postgres `NOTIFY` holding only an id, because a payload is limited to 8 kB. Every process reads that alert once and pushes it to its own dashboards. Cost is processes × alerts, never dashboards × alerts. `LISTEN` needs a session-mode connection, as the poller's does.

### Is ingest alive

Nothing stores when the worker last reached RelayDesk: [PR #31](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/31) only logs it, and [PR #30](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/30) sends it to an outside service. It needs a table with one row, `ingest_status (last_checked_at)`, in the new schema, which the worker updates after every successful read of RelayDesk's activity. A socket that is only connected does not count, because reads are what store events.

`isStale` means no successful read for 2 minutes: four missed 30 s polls, and the age at which a callout counts as late. It is not based on the last alert, because a quiet room is normal. PR #30's alert to the operator waits 5 minutes, which is a separate choice.

| `FeedStatus` | When | Text |
| --- | --- | --- |
| Live | stream open, ingest fresh | "Live" |
| Reconnecting | stream lost | "Reconnecting…" |
| Stale | `isStale` | "Callouts may be delayed. Last checked 10:02." as a banner |

### On screen

- At the top of the table, new rows appear directly. Scrolled down, they wait behind "2 new callouts", so a row does not move under a click.
- An open drawer keeps its item and shows its new state, whatever happens to the table behind it.

### Limits that remain

- `activity` goes to everybody, about 1 kB per alert. At 1,000 dashboards and 500 alerts a day that is about 500 MB a day. If it becomes too much, the server can filter by scope.
- Every open tab still makes its own broker calls every 10 s for positions, and the `book` event still makes every tab refetch. Both limit the number of dashboards before Activity does. They are in the scaling review on [PR #14](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/14), not solved here.
- One slow broker still delays the next callout for everyone. That is the trader's queue, also in PR #14.

None of this has been measured. The numbers in [Acceptance](#acceptance) are proposed targets for a load test.

## Loading, empty and error states

| State | Shows |
| --- | --- |
| First load | "Loading…" |
| Nothing yet | "No recent activity." |
| Filter matches nothing | "Nothing matches these filters." |
| Refetch failed | Last good table stays, with the error above it |
| Broker not connected | Table still loads; `ConnectBanner` stays on top |
| Needs attention empty | "Nothing is waiting for you." |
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

UI and API first, brokers after, as the owner asked. The copy contains the broker code from its first commit, so "after" means that **no account is connected before step 7**. Until then nothing can trade, and a setting on screen cannot promise something the server does not do yet.

1. **Copy.** PR #24's steps 1 and 2.
2. **Dashboard.** PR #29, with its review fixes. It is not in the copy, which is taken from `main`, but its `client/` changes apply to the copy without conflicts. Apply them before removing Performance (PR #24's step 3), because both change `__root.tsx`. It runs on the sample data of `devServer.ts` until step 4.
3. **Schema and ingest.** PR #24's steps 4 to 7: PR #23's tables with the [additions below](#what-the-schema-needs), the mapper (PR #21) and the worker (PR #31). The worker also writes `ingest_status`.
4. **API.** Activity, attention, callers, following and trades, the pushed events and `FeedStatus`. From here Settings no longer writes Following, and loses its Callers section.
5. **Per-Caller settings.** Storage and merge (change 7), then the settings drawer and group edit. Then Copy settings, with `settings_version`, `settings_copies` and `exit_rules`.
6. **Trading rules.** Changes 1 to 6, 8 to 10, 12 and 13, with the new unfollow text, the waiting late exits and the notices. The gate and open purchases are best written while step 3 ports the pipeline.
7. **Connect accounts.** Users' own Alpaca logins (change 14). Paper accounts first, with `TRADE_EXECUTION_MODE=paper_only`. Live accounts wait for "Before live trading" on PR #24, which asks for trim targets and Max Loss together until exits are mapped (change 11). Open question 6 is about the same rule.
8. **More exits and sizing.** Fixed-dollar and contract sizing, and the close settings chosen in open question 1.

**An account must never be connected to both traders.** Max Loss checks every position the broker reports, whoever bought it, so both would sell the same one. Disconnect the account in this repo's app first. Its open positions then have only Max Loss in the new one (change 6), so it is best to switch with nothing open.

### What the schema needs

The database starts empty, so these belong in the first migrations, not in later ones. PR #23 has none of them yet.

| Addition | For |
| --- | --- |
| `listed_at` on `ingest_events`, with indexes on `(listed_at, id)` and `(caller_id, listed_at, id)` | Paging Activity |
| Open quantity on each buy in `trades`, with its two partial indexes | [Open purchases](#open-purchases) |
| `ingest_status`, one row | [Is ingest alive](#is-ingest-alive) |
| A notices table, with at most one open row per account and Caller | [Possible missed exits](#possible-missed-exits) |
| `buy_unpriced_callouts` and `slippage_pct` on `accounts` | [Callouts with no price](#callouts-with-no-price) |
| `caller_settings`, one row per account and Caller | [Per-Caller settings](#per-caller-settings) |
| `settings_version` on `accounts` | [Copy settings](#applying) |
| `settings_copies`, one row per copy | [Copy settings](#applying) |
| `exit_rules` on `trades`, for buys, empty by default | [Open positions after a copy](#positions-already-open-on-the-destination) |

Names and columns, where another PR has not set them:

| Table | Columns |
| --- | --- |
| `accounts` | adds `settings_version integer not null default 1`, and from PR #34 `buy_unpriced_callouts boolean not null default false` and `slippage_pct numeric not null default 5`, checked to be 0 to 10. `credentials` also holds Alpaca logins |
| `caller_settings` | `account_id`, `caller_id` (together the primary key), `options_small_pct`, `options_medium_pct`, `options_full_pct`, `options_lotto_pct`, `max_single_contract_pct`, `exit_mode`, `trim_levels`, `max_loss_pct`, `max_loss_usd`, `cooldown_seconds`, `allow_lotto_trades`, `updated_at`. Every setting may be null, which means inherited |
| `settings_copies` | `id`, `user_id`, `source_account_id`, `destination_account_id`, `source_version`, `destination_version`, `changes jsonb`, `created_at` |
| `missed_exit_notices` | `id`, `account_id`, `caller_id`, `latest_event_id`, `message_count`, `opened_at`, `closed_at`; unique on `(account_id, caller_id)` while `closed_at` is null |
| `trades` | adds `open_quantity numeric` and `exit_rules jsonb`, both for buys only. `exit_rules` holds `exitMode`, `trimLevels`, `maxLossPct`, `maxLossUsd` |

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
11. Using own exits: a Caller's trim, sell and full close place no order.
12. A position the account held before it was connected is never sold by a Caller's exit.
13. Two Callers in the same contract with different stop losses: only the one past its limit is sold.
14. A Caller set to "Copy their exits" under an account set to "Use my own exits" is copied, and the reverse is ignored.
15. A group edit of Max Loss leaves every other setting of those Callers as it was.
16. A Caller whose position is held posts five `management` messages: Needs attention shows one row and counts 1, followed or not. An account with nothing from them, or using own exits, gets no notice.
17. A Buy that arrives too late is `missed`. A late Sell waits for approval for every account that holds something from that Caller and copies their exits, including one set to immediate and one that unfollowed. It opens no notice and is never sold without a click.
18. Approving a late sale after part of the position closed sells only what is left.
19. By default a callout with no price places no order, and its row shows the badge "No price" and "no price" in the Caller's price column.
20. Set to buy at the live price, with 5% slippage and a live price of $1.00, the limit is never above $1.05. With no live price, no order is placed.
21. A callout that says "100 contracts" buys the same number as one that says none, and "100" appears only in the original message.
22. A waiting approval from an unfollowed Caller is in Needs attention under every scope.
23. With 200 rows loaded, a new alert appears without any request and does not move the scroll position.
24. Paging through alerts that share a time, or have none, returns each exactly once, also when a new one arrives between pages.
25. Load test, 1,000 open dashboards and 20 alerts in 10 s: the dashboards send no requests, the number of database queries for `activity` is the same as with one dashboard, and 95% show an alert within 2 s of its verdict.
26. Load test, restart with 1,000 dashboards open: all are back within 60 s, and 95% of first pages take under 500 ms.
27. An account with 100,000 trades loads its first page and roster in at most twice the time of one with 100.
28. With two trader processes, a dashboard on either shows alerts and outcomes handled by the other.
29. Stopping the ingest worker shows the banner within 2.5 minutes. A quiet room does not.
30. Activity and Approve work at 390 px wide with no sideways page scroll.
31. One login with two brokers and different rules: one alert gives each broker its own outcome and size. Changing a setting on one leaves the other as it was.
32. Connecting a second broker gives it the defaults: approval, following nobody.
33. A trade waiting on the broker that is not on screen shows in the account menu within 2 s.
34. Copying with all changes ticked, then comparing again, shows no differences, apart from settings the destination's broker does not support.
35. A copy changes only the ticked settings. Logins, connection, paper or live, positions and waiting trades are the same before and after.
36. Changing one setting on either broker after the comparison, a per-Caller one included, makes Apply refuse and change nothing. Refreshing a broker login does not.
37. A failure halfway through a copy leaves every setting as it was, and no record.
38. Copying a 20% Max Loss to a broker with a position that is down 25% sells nothing. A purchase made after the copy is sold at 20%.
39. From paper to live, no change that raises risk is ticked when the page opens.
40. Another login's account can be neither the source nor the destination.

## Testing Decisions

- Grouping and wording are pure functions in `activityModel.ts`, tested as a table.
- The gate, the exit choice and the merge are tested through the pipeline with a fake broker, one test per row of the gate table. The Following tests in `pipeline.test.ts` are all buys, so they stay as they are; sells from an unfollowed Caller need new ones.
- Max Loss and own-target tests gain a case with two Callers in one contract.
- Route tests follow the existing trader HTTP tests: account scope, cursor paging, and a group edit that fails halfway.
- The open quantity is tested against today's `openOptionLots` on the same trades: both must agree.
- The comparison and its risk marks are one pure function, tested as a table with a row per setting and direction. A test fails when a setting is added to `TradeSettingsSchema` without a rule for copying it.
- The load tests run against a fake broker and a seeded database, never production.
- Component tests use the current Vitest and Testing Library setup.

## Out of Scope

- Bot builder, bot library, marketplace, or anything that changes state on RelayDesk.
- User-started entry orders, watchlists, charts and symbol pages.
- Inverse or fade trading per Caller.
- Merging several RelayDesk sources into one Caller from the UI.
- Notifications outside the browser.
- Changes to Recaps.
- Keeping two brokers in sync, copying to several at once, copying between logins, and undoing a copy.
- A limit that spans several brokers.
- Moving users, trades or Following from this repo's database.

## Not verified

- **RelayDesk's payloads.** The entry's shape comes from a capture described on [PR #26](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/26). This spec depends on no field name.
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
7. **Does changing the exit choice, targets or stop loss affect positions already open?** Today it does, within seconds. RelayDesk's manual changes touch the open trade only; what a settings change does there is not documented in our notes. This is about editing settings. A [copy](#positions-already-open-on-the-destination) leaves open positions alone, and `exit_rules` could do the same for edits.
8. **Should ticker lists, minimum confidence and regular hours stop applying to exits?** On an account set to approval, should copied exits wait for a click? Today they wait, while own targets and Max Loss do not.
9. **What does "risky or normal" change?** It is a user setting, but nothing says whether it skips trades, sizes them down, or only labels them.
10. **On an unfollow, what happens to an entry still waiting for approval or not yet filled?** Spec 0001 leaves it alone, so it can still open a position.

Wider:

11. **What identifies a Caller from RelayDesk?** People follow Caller profiles, and [PR #23](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/23) gives each one our own id. Which RelayDesk field maps to it is not known; the mapper on PR #21 uses the signal id. Following is stored by our id, so this has to be settled before anyone follows a Caller there.
12. **Which broker accounts may a user connect in the first version?** Today that is one Robinhood account, and Alpaca only as the deployment's own paper account. Users' own Alpaca accounts are needed for two brokers per login; the question is whether paper only, or live too.
