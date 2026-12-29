# Spec: RelayDesk-style dashboard, following Callers

Status: draft, not built
Date: 2026-12-29
Glossary: [`CONTEXT.md`](../../CONTEXT.md). Following semantics: [`0001-caller-following.md`](0001-caller-following.md). Ingest is specified separately, in `0002-relaydesk-ingest.md` ([PR #18](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/18)); the tables it fills are in the `ingest_events` ADR ([PR #17](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/17)).

An earlier draft of this file is on [PR #16](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/16). This version keeps the decisions that draft marks as locked and adds the wireframes, component map, feed rules and acceptance criteria. Both PRs add this path, so only one version can land.

## Problem Statement

The dashboard is one long page: the book, positions, trades, then a feed of raw Discord text at the bottom. Three questions are hard to answer from it:

- What did the people I follow just call?
- What did my account do about it, and if nothing, why?
- Whose calls am I copying, and with what size?

Callouts will now arrive from RelayDesk as structured alerts, so the feed no longer has to be built around message text. RelayDesk's own layout answers the first two questions well, but its unit is the bot: a configuration the user installs and tunes. Ours is the **Caller**, a person the user follows.

## Solution

Three screens carry the product, in a RelayDesk-like shell:

- **Activity** (home): one card per alert, each showing what this account did about it.
- **Callers**: a row of avatars to follow or unfollow, and how each followed Caller is traded.
- **Book**: positions and trades.

The browser talks only to our API. It never calls RelayDesk.

## Words on screen

| Say | Meaning | Never say |
| --- | --- | --- |
| Caller | The person whose alerts we copy | bot, signal, channel, provider |
| Follow, Following | This account copies that Caller | subscribe, install, enable, add bot |
| Activity | The feed of alerts | inbox, signals |
| Alert | One item in Activity, whatever became of it. UI word for an **ingest event** | message |
| Callout | An alert judged to be a trade instruction | signal |
| Order, fill | What we sent; what the broker executed. Two different states | "traded" for an unfilled order |

## User Stories

1. As a trader, I want Activity to open first and list alerts newest first, so I see what was just called.
2. As a trader, I want every alert to show my account's outcome in words, so a skip never looks like a bug.
3. As a trader, I want to approve or reject a waiting trade from its card, so I don't have to find it elsewhere.
4. As a trader, I want Activity to show only Callers I follow by default, with a way to see everyone, so the feed matches my money.
5. As a trader, I want to follow or unfollow a person by clicking their picture, so there is nothing to configure first.
6. As a trader, I want a warning before I unfollow someone whose position I hold, so I know their exits will stop being copied.
7. As a trader, I want different size and risk limits per Caller, with everything else inherited from my account.
8. As a trader, I want to apply one change to several Callers at once.
9. As a trader, I want each trade to name the Caller behind it and link to the alert, so I can check one against the other.
10. As a trader, I want to be told when the feed has stopped updating, so I never read silence as "no calls".
11. As a trader on a phone, I want to read Activity and approve a trade with one thumb.

## Parity with RelayDesk

| RelayDesk | Here | Verdict |
| --- | --- | --- |
| Activity ledger with outcome tabs | `/activity`, same four groups | Parity |
| Alert detail: what each bot did and why | Card expands to what *this account* did and why | Adapted |
| Skip reason with a link to the setting | Same, using our `RejectionCode` | Parity |
| Order and fill shown as separate states | Same, on `TradeRow` | Parity |
| Trades history table | `/book`, trades section | Parity |
| Left rail; bottom tab bar on phones | Same | Parity |
| Paper/Live global switch | Paper is a property of the selected account; `AccountMenu` stays | Ours |
| Community bots, library, install flow | Caller roster and Following | **Replaced** |
| Per-bot sizing and rules | Account defaults plus per-Caller overrides | Adapted |
| Bot builder, marketplace, billing, assistant, charts, watchlist, news | None | Not built |

## Navigation

| Route | Screen | Comes from |
| --- | --- | --- |
| `/` | Redirects to `/activity` | today's `routes/index.tsx` is split up |
| `/activity` | Activity | "Callout feed" and pending approvals |
| `/callers` | Following and per-Caller behavior | `CallersSection` in `routes/settings.tsx` |
| `/callers/$callerId` | One Caller: behavior form, their recent alerts | new |
| `/book` | KPIs, positions, trades, the tracked book | `Book`, `PositionsTable`, `TradesTable` |
| `/performance`, `/recaps` | Unchanged | existing |
| `/settings` | Broker connection and account defaults | existing, minus Callers |

Filters live in the URL (`/activity?view=attention&caller=…`), so a link or a reload restores the view.

## Wireframes

Layout only. Colors and spacing come from the tokens in [`client/src/styles.css`](../../client/src/styles.css). No RelayDesk assets are copied. Names, prices and times are invented.

### Activity, desktop

```text
+--------------+---------------------------------------------------------------+
| RH TRADER    | [Search ticker or Caller]                Paper [Alpaca v] (J) |
|              +---------------------------------------------------------------+
| > Activity 1 | Activity                               * Live, checked 4s ago |
|   Callers    |                                                               |
|   Book       |  (All)  (o) Demon  (o) Bishop  (o) Waxui   [+ Callers]        |
|   Performance|                                                               |
|   Recaps     | [All] [Trades] [Needs attention 1] [Did not trade] [Other]    |
|   Settings   |                                    Showing: [Following v]     |
|              |                                                               |
|              |                    ( 2 new alerts )                           |
| +----------+ | +-----------------------------------------------------------+ |
| | Alpaca   | | | (o) Demon   BUY                                  10:42:07 | |
| | PAPER    | | | NVDA $150 call 1/15                      Caller $2.40     | |
| | $25,310  | | | Waiting for you: 2 contracts, limit $2.45, $490           | |
| | 3 open   | | |                                    [Reject]  [Approve]    | |
| +----------+ | +-----------------------------------------------------------+ |
|              | +-----------------------------------------------------------+ |
|              | | (o) Bishop  SELL                                 10:31:55 | |
|              | | SPY $600 put 12/30                       Caller $1.12     | |
|              | | Filled 3 @ $1.10                             View trade > | |
|              | +-----------------------------------------------------------+ |
|              | +- - - - - - - - - - - - - - - - - - - - - - - - - - - - - -+ |
|              | | (o) Waxui   BUY                                  10:12:40 | |
|              | | TSLA $480 call 1/8                       Caller $5.10     | |
|              | | Skipped: TSLA traded 2 min ago.          Cooldown 300 s > | |
|              | +- - - - - - - - - - - - - - - - - - - - - - - - - - - - - -+ |
|              |                      [Load older]                             |
+--------------+---------------------------------------------------------------+
```

- The avatar row here **filters**. It never changes Following.
- The nav badge and the "Needs attention" count are the same number, sent by the server. Other tabs carry no count.
- Dashed border: no order was sent for this account.

### Activity card, expanded

The card expands in place on desktop and opens as a full-height sheet on a phone. One alert is open at a time.

```text
+-----------------------------------------------------------------+
| (o) Waxui   BUY                                        10:12:40 |
| TSLA $480 call 1/8                             Caller $5.10     |
| Skipped: TSLA traded 2 min ago.                Cooldown 300 s > |
|-----------------------------------------------------------------|
| What happened                                                   |
|   10:12:40  Waxui's alert                                       |
|   10:12:42  Received                                            |
|   10:12:42  Read as: Buy TSLA $480 call 1/8, limit $5.10        |
|   10:12:43  Skipped for Alpaca Paper  [cooldown_active]         |
|                                                                 |
| Original alert                                                  |
|   "TSLA 1/8 480C 5.10 small size"                               |
|                                                                 |
| Waxui's settings >                                              |
+-----------------------------------------------------------------+
```

### Callers

```text
+------------------------------------------------------------------------------+
| Callers                                    Following 3 of 7 for Alpaca Paper |
| Click a picture to follow or unfollow. Trades start with their next alert.   |
|                                                                              |
|   ((o))v    ((o))v    ((o))v     (o)       (o)       (o)       (o)           |
|   Demon     Bishop    Waxui     Stormzy   Mitro     Namrood   Kira           |
|                                           Unfollow all                       |
|                                                                              |
| How each one is traded                                    [Edit 2 selected]  |
| +--------------------------------------------------------------------------+ |
| | [x]  (o) Demon    High risk    Medium 0.5%    Max loss 30%    Custom   > | |
| | [x]  (o) Bishop   Standard     Medium 1%      Max loss off    Account  > | |
| | [ ]  (o) Waxui    Speculative  Medium 0.25%   Max loss 50%    Custom   > | |
| +--------------------------------------------------------------------------+ |
|                                                                              |
| ((o))v  following: color, brand ring, check      (o)  not following: gray    |
+------------------------------------------------------------------------------+
```

The avatars decide **who**. The table under them decides **how**, and lists followed Callers only. Nothing else on the page changes Following.

### Unfollowing someone whose position is open

```text
+--------------------------------------------------------+
| Unfollow Demon?                                        |
|                                                        |
| You hold 1 position from Demon:                        |
|   NVDA $150 call 1/15    2 contracts    +18%           |
|                                                        |
| If Demon trims or sells, this account will not copy    |
| it. You would have to close the position yourself.     |
| Max loss and your own targets keep running if set.     |
|                                                        |
|                    [Keep following]  [Unfollow]        |
+--------------------------------------------------------+
```

### One Caller

```text
+------------------------------------------------------------------------------+
| < Callers                                                                    |
| ((o))v  Demon      Following      Last alert 10:42 today                     |
|                                                                              |
| Behavior for Alpaca Paper                                                    |
|   Risk tier        [ High risk v ]   account default Standard     [Reset]    |
|   Options, medium  [ 0.5 ] %   account default 1%                 [Reset]    |
|   Max loss         [ 30  ] %   account default off                [Reset]    |
|   Lotto callouts   (inherit)   account default off                           |
|                                               [Reset all]  [Save behavior]   |
|                                                                              |
| Recent alerts                                                                |
|   ActivityCard, ActivityCard, …                       [See all in Activity]  |
+------------------------------------------------------------------------------+
```

### Book, trades section

```text
| Caller      | Contract            | Side | Qty | Ours   | Theirs       | Live   | Time  | Outcome          |
|-------------|---------------------|------|-----|--------|--------------|--------|-------|------------------|
| (o) Demon   | NVDA $150 call 1/15 | BUY  | 2   | $2.45  | $2.40        | -      | 10:42 | Reject / Approve |
| (o) Bishop  | SPY $600 put 12/30  | SELL | 3   | $1.10  | $1.12  -1.8% | -      | 10:31 | filled @ $1.10   |
| (o) Demon   | AMD $140 call 1/8   | BUY  | 1   | $1.90  | $1.88  +1.1% | +12.4% | 09:51 | filled @ $1.90   |
| (o) Waxui   | TSLA $480 call 1/8  Skipped: TSLA traded 2 min ago.               | 10:12 | skipped          |
```

Order: awaiting approval first, then newest. A skipped trade collapses to one line, as it does today.

### Phone

```text
+--------------------------+   +--------------------------+
| Activity        Paper (J)|   | Book            Paper (J)|
| (All) (o) (o) (o) (+)  > |   | (o) Demon  BUY     10:42 |
| [All][Trades][Needs 1] > |   | NVDA $150 call 1/15      |
| +----------------------+ |   | 2 @ $2.45  theirs $2.40  |
| | (o) Demon BUY  10:42 | |   | [Reject]      [Approve]  |
| | NVDA $150 call 1/15  | |   |--------------------------|
| | 2 contracts, $490    | |   | (o) Bishop SELL    10:31 |
| | [Reject]  [Approve]  | |   | SPY $600 put 12/30       |
| +----------------------+ |   | 3 @ $1.10  theirs $1.12  |
|--------------------------|   |--------------------------|
| Activity Callers Book ···|   | Activity Callers Book ···|
+--------------------------+   +--------------------------+
```

Below the `md` breakpoint the side nav becomes a bottom bar, and "···" opens Performance, Recaps and Settings. `TradeRow` becomes a two-line card.

## Component map

New components go in one folder per feature. Routes only compose them.

| Component | Path under `client/src/` | Used on | Built from |
| --- | --- | --- | --- |
| `ActivityCard` | `components/activity/ActivityCard.tsx` | Activity, one Caller | replaces `CalloutFeedCard` and `SharedOutcome`; keeps the text rendering from `CalloutCard` |
| `ActivityDetail` | `components/activity/ActivityDetail.tsx` | inside `ActivityCard` | new |
| `ActivityFilters` | `components/activity/ActivityFilters.tsx` | Activity | new |
| `FeedStatus` | `components/activity/FeedStatus.tsx` | Activity header | new |
| `CallerAvatarRow` | `components/callers/CallerAvatarRow.tsx` | Callers, Activity | `CallersSection` and `CallerTile` in `routes/settings.tsx` |
| `CallerAvatar` | `components/callers/CallerAvatar.tsx` | everywhere a Caller appears | merges `CallerTile`, `CallerCell`, `CallerChip` |
| `CallerBehaviorTable` | `components/callers/CallerBehaviorTable.tsx` | Callers | new |
| `CallerBehaviorForm` | `components/callers/CallerBehaviorForm.tsx` | one Caller, bulk edit dialog | fields from `SettingsForm` |
| `UnfollowDialog` | `components/callers/UnfollowDialog.tsx` | Callers | new |
| `TradeRow` | `components/trades/TradeRow.tsx` | Book | row, compact row and detail row from `TradesTable.tsx` |
| `TradesTable` | `components/trades/TradesTable.tsx` | Book | existing; keeps sorting and filter chips |
| `OutcomeLine` | `components/trades/OutcomeLine.tsx` | `ActivityCard`, `TradeRow` | `Outcome`, `orderStateLabel`, `ApprovalControls` |

`OutcomeLine` is the only place an outcome is put into words, so Activity and Book cannot disagree about the same trade.

### ActivityCard

```ts
interface ActivityCardProps {
  item: ActivityItem
  /** The account the card was rendered for; Approve and Reject name it. */
  accountId: string
  isFollowed: boolean
  isExpanded: boolean
  onToggle: () => void
}
```

- Line 1: `CallerAvatar`, Action chip, time. Line 2: contract and the Caller's price. Line 3: `OutcomeLine`.
- An alert that is not a Callout has no contract line. It shows its text, at most two lines.
- Times are the Caller's (`occurredAt`), not when we received the alert. The detail shows both.
- Approve and Reject are per card. There is no "approve all".

### CallerAvatarRow

```ts
type CallerAvatarRowProps = { callers: Caller[] } & (
  | {
      mode: 'follow'
      followedIds: ReadonlySet<string>
      savingId: string | null
      onToggleFollow: (callerId: string) => void
    }
  | {
      mode: 'filter'
      selectedId: string | null
      onSelect: (callerId: string | null) => void
    }
)
```

One row, two jobs, and the props make it impossible to mix them:

| | `follow` (Callers) | `filter` (Activity) |
| --- | --- | --- |
| Shows | whole roster, followed first, then by name | followed Callers; the whole roster when showing Everyone |
| Click | changes Following, on the server | changes the URL only |
| Selected look | color, brand ring, check | white underline |
| Unselected look | grayscale, dimmed | full color |
| Control | `role="switch"`, "Follow Demon" | `aria-pressed`, "Show only Demon" |

Order is fixed while the page is open, so a click never moves the avatar under the pointer. A Caller without a picture gets their initial. The client stops deriving Discord default avatars, because a RelayDesk Caller id may not be a Discord id.

### TradeRow

```ts
interface TradeRowProps {
  trade: TradeItem
  accountId: string
  isExpanded: boolean
  onToggle: () => void
}
```

- "Ours" is the average fill once there is one. Until then it is the limit we asked for, in muted text.
- "Theirs" is the Caller's price, with our gap to it once filled.
- The detail links to the alert in Activity.
- A Max Loss exit has no alert behind it: it appears here, never in Activity, and has no link.

## Activity rules

Every alert falls in exactly one group. The server decides which, because a paged list cannot be filtered in the browser without showing half-empty pages.

| What happened | Group | Card says |
| --- | --- | --- |
| Not judged yet | All only | "Reading…" |
| Callout, `pending_approval` | Needs attention | "Waiting for you:" size, limit, cost |
| Callout, `submitted`, no fill yet | Trades | "Order sent, not filled" |
| Callout, `submitted`, part filled | Trades | "Filled 1 of 3 @ $1.10" |
| Callout, `submitted`, filled | Trades | "Filled 3 @ $1.10" |
| Callout, order ended with no fill | Did not trade | "Order cancelled, nothing filled", or the broker's state |
| Callout, `execution_failed` | Did not trade | "Order failed:" reason |
| Callout, `risk_rejected` | Did not trade | "Skipped:" reason, link to the setting |
| Callout, `rejected` | Did not trade | "You rejected this" |
| Callout, no decision, Caller not followed | Did not trade | "Not copied: you don't follow Kira" |
| Callout, no decision, Caller followed | Did not trade | "Not copied by this account" |
| Disposition `missed` | Did not trade | "Arrived too late to trade" |
| Disposition `failed`, and this account holds a position from that Caller | Needs attention | "Couldn't read this alert. You hold NVDA $150 call from Demon: check if this was an exit." |
| Disposition `failed`, no such position | Did not trade | "Couldn't read this alert" |
| Disposition `not_callout` | Other | the alert text, no outcome line |

- **An unreadable alert can be a missed exit.** The mapper on [PR #21](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/21) reads entries only and records exits as `failed`. Filing those quietly would leave a user holding a position the Caller has left. The card leaves Needs attention when the position closes.
- The mapper's own reason is technical, so it appears only in the detail, never as the card's sentence.
- An order that was cancelled after a partial fill stays in Trades and shows the filled quantity.
- "Not followed" is judged against Following *now*. Following is not stored per alert, so the card must not claim to know what it was at the time.
- **Default is Following.** "Everyone" shows the whole roster's alerts. Neither setting affects trading; the trade gate is on the server.
- With nobody followed, the feed is empty and says: "You aren't following anyone, so nothing is traded. Pick Callers."

### Skip reasons that link to a setting

| Code | Links to |
| --- | --- |
| `cooldown_active`, `daily_cap_reached` | Limits and cooldowns |
| `daily_loss_limit` | Daily loss limit |
| `ticker_blocked`, `ticker_not_allowed` | Tickers |
| `lotto_blocked`, `outside_market_hours` | Filters |
| `insufficient_capital` | Position sizing |
| `own_targets` | Exits |
| `broker_unavailable` | Broker connection |

When the value came from a Caller override, the link goes to that Caller instead of Settings. Other codes show their reason with no link. An unknown code shows the server's reason text.

## Following rules

- Following is per account. The page always names the account it is changing.
- A click saves at once and has no Save button. This replaces story 11 of spec 0001. The avatar shows a saving state and changes only when the server confirms, because this controls real trades.
- If the save fails, the avatar keeps its old state and the error is shown under the row.
- Following somebody never trades their earlier alerts.
- There is no "follow all". Following is a decision per person, and new Callers always start unfollowed.
- "Unfollow all" asks first, and lists every position it would leave without copied exits.
- Accounts still holding the old `null` ("everyone, including future Callers") read "Following everyone, including new Callers". The first change turns that into an explicit list.

**Unfollowing stops exits too.** The Following gate in `runForAccount` ([`server/src/trader/pipeline/index.ts`](../../server/src/trader/pipeline/index.ts)) returns before it looks at the Action, so a Sell from an unfollowed Caller is dropped even while the account holds their position. That is today's behavior. `UnfollowDialog` makes it visible; open question 1 is whether to change it.

## Per-Caller behavior

Decided on PR #16 and kept here:

- Account defaults apply to every Caller. A Caller override is a partial patch on top, merged on the server at trade time.
- A field is either inherited or set. The form shows the account's value beside each one, and Reset returns it to inherited.
- Overridable: size percentages, Max Loss, cooldown, lotto, risk tier, exit mode and targets.
- Account-wide only: trades per day, daily loss limit, execution mode, tickers. A per-Caller copy of these would let several Callers together exceed the account's limit.
- Bulk edit applies only the fields the user touched, to the selected Callers. It never changes Following.
- Risk tier is Standard, High risk or Speculative. The user sets it; it is never guessed from an alert.

Until the merge exists on the server, the page ships without the behavior table. Showing a setting that does not affect trades is worse than not having it.

## API

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/api/v2/activity?view=&scope=&callerId=&cursor=` | One page of `ActivityItem`, newest first |
| GET | `/api/v2/activity/:id` | Detail: timeline and original text |
| GET | `/api/v2/callers` | Roster, with `isFollowed`, open position count and override summary for this account |
| PUT | `/api/v2/callers/:callerId/follow` | `{ followed: boolean }` for this account |
| DELETE | `/api/v2/callers/follows` | Unfollow all |
| GET, PATCH | `/api/v2/callers/:callerId/behavior` | One override; `null` on a field means inherit |
| POST | `/api/v2/callers/behavior/bulk` | One patch, several Callers |
| GET | `/api/v2/trades?cursor=` | One page of `TradeItem` |

Approve, reject, settings, book, portfolio and accounts keep their current routes. As today, the session names the user, and a write carries the account it was rendered for so a stale tab is refused.

```ts
type ActivityView = 'all' | 'trades' | 'attention' | 'did_not_trade' | 'other'

interface ActivityItem {
  id: string
  occurredAt: string
  capturedAt: string
  caller: { id: string; displayName: string; avatarUrl: string | null } | null
  text: string | null
  disposition: 'callout' | 'not_callout' | 'failed' | 'missed' | null
  /** Why it is not a Callout; shown in the detail only. */
  dispositionReason: string | null
  /** On a failed alert: positions this account holds from the same Caller. */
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
  attentionCount: number
  ingest: { lastCheckedAt: string | null; isStale: boolean }
}

interface TradeItem {
  decision: Decision
  caller: ActivityItem['caller']
  callerPrice: number | null
  /** Null for a Max Loss exit. */
  activityId: string | null
}
```

- These are **our** shapes. RelayDesk field names stop at the ingest worker, so a change on their side cannot break the UI.
- `TradeItem` carries its Caller. Today the client joins trades to the last 100 callouts, so an older trade loses its Caller and shows a dash.
- **Settings must stop owning Following.** `PUT /api/settings` replaces every field, and an omitted `followedCallerIds` becomes `[]`. If the Callers section leaves Settings and nothing else changes, the next settings save unfollows everyone. The route must leave Following untouched, and that ships with, or before, the Callers page.

## Live updates

- The existing SSE stream stays ([`client/src/lib/stream.ts`](../../client/src/lib/stream.ts)). It gains an `activity` event: a change notice with no data, like `book`.
- On a notice the client refetches the **first** page only and merges by `id`. Pages already loaded stay put.
- At the top of the list, new cards appear directly. Scrolled down or with a card open, they wait behind "2 new alerts", so nothing moves under a thumb that is about to press Approve.
- `decisions` frames update the outcome on cards already on screen.
- Polling every 60 s remains as the fallback.

| `FeedStatus` | When | Text |
| --- | --- | --- |
| Live | stream open, ingest fresh | "Live, checked 4s ago" |
| Reconnecting | stream dropped | "Reconnecting…" |
| Stale | server says `isStale` | "Alerts may be delayed. Last checked 10:02." as a banner |

`isStale` is based on the worker's last successful check of RelayDesk, not on the last alert. A quiet room is normal; a worker that stopped checking is not. The threshold is an open question in spec 0002.

## Loading, empty and error states

| State | Shows |
| --- | --- |
| First load | Three skeleton cards |
| No alerts yet | "No alerts yet. New ones appear here as they arrive." |
| Filter matches nothing | "Nothing here for this filter." and a Clear button |
| Refetch failed | Last good list stays, with the error above it |
| Broker not connected | Feed still loads; `ConnectBanner` stays on top |
| Approve refused | The server's reason on that card; the buttons come back only if the trade is still waiting |

## Accessibility

- Everything clickable is a button or a link, in reading order, with a visible focus ring. The whole card is not one button, because it contains Approve and Reject.
- State never depends on color alone: Following has the check, Buy and Sell have words, a skipped card says "Skipped".
- New alerts announce through one polite live region ("2 new alerts"), not card by card.
- Touch targets are at least 44 px on phones. Reject and Approve never touch each other.

## Build order

Each step ships on its own.

1. Move `TradeRow`, `OutcomeLine` and `CallerAvatar` out of today's files. No visible change.
2. `/api/v2/activity` and the Activity page, with the approval controls.
3. The follow route, the settings fix, then the Callers page and `UnfollowDialog`.
4. `/book`, the redirect from `/`, and the phone nav.
5. Per-Caller behavior: server merge first, then the table, form and bulk edit.

Steps 2 to 5 need `ingest_events` and `ingest_verdicts`. Step 1 does not. Paths are written against this repo's `client/`; if the greenfield repo goes ahead, they carry over with the client.

## Acceptance

1. No request from the browser goes to a RelayDesk host.
2. The word "bot" appears nowhere in the UI, except inside a Caller's own name or alert text.
3. Each row of the Activity rules table has a test that gives its group and its text.
4. The same trade reads the same on Activity and on Book.
5. Clicking an avatar on Activity sends no write request.
6. Saving Settings leaves Following unchanged.
7. Unfollowing a Caller with an open position shows the dialog first. With none, it does not.
8. A failed follow request leaves the avatar as it was.
9. An unreadable alert from a Caller whose position is held appears in Needs attention.
10. With 200 alerts loaded, a new alert refetches one page and does not move the scroll position.
11. Activity and Approve work at 390 px wide with no sideways page scroll.

## Testing Decisions

- Grouping and wording are pure functions over `ActivityItem`, tested as a table.
- Route tests follow the existing trader HTTP tests: account scope, `scope=following`, cursor paging with a new alert arriving between pages, and the follow route.
- Component tests use the current Vitest and Testing Library setup. `CallerAvatarRow` is tested in both modes.
- The Following gate tests in `pipeline.test.ts` stay as they are unless open question 1 changes the rule.

## Out of Scope

- Bot builder, bot library, marketplace, or anything that changes state on RelayDesk.
- User-started orders, watchlists, charts and symbol pages.
- Inverse or fade trading per Caller.
- Merging several RelayDesk sources into one Caller from the UI.
- Notifications outside the browser.
- Changes to Performance and Recaps.

## Not verified

- **RelayDesk's payloads.** No fixture is committed. The capture script on PR #16 reads `symbol`, `contract`, `title`, `summary`, `state` and `reasonCode` from activity items, but this spec depends on none of them.
- **Exits.** No capture shows what an exit looks like, and the mapper on [PR #21](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/21) handles entries only. Until that changes, Activity shows no Sell cards, no Caller exit is copied, and the Callers page must say so above the avatars. Spec 0002 holds the decision on whether to trade live before then.
- **RelayDesk's signed-in layout.** The parity table comes from public docs and bundle analysis (PRs [#12](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/12), [#15](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/15), [#16](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/16)), not from a signed-in session.

## Open Questions

1. **Should an unfollowed Caller's exits still be copied for positions already held?** Recommended: yes. Unfollowing would then mean "no new entries", and the dialog could go. It changes a rule from spec 0001, so it needs the owner's decision.
2. **What identifies a Caller from RelayDesk?** If alerts carry no Discord author id, existing Following lists will not match the new ids, and every account must pick its Callers again. The mapper on [PR #21](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/21) currently uses RelayDesk's signal id. Spec 0002 has the same question open; it has to be settled before step 3.
