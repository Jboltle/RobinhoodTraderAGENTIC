# Spec: RelayDesk-style dashboard, following Callers

Status: draft. The Activity and Callers pages are built on [PR #29](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/29), not merged. Exits and per-Caller settings are not built. All of it lands on the branch **`relaydesk`**; see [Where this is built](#where-this-is-built).
Date: 2026-12-29
Glossary: [`CONTEXT.md`](../../CONTEXT.md). Following semantics: [`0001-caller-following.md`](0001-caller-following.md). Ingest is specified separately, in `0002-relaydesk-ingest.md` ([PR #18](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/18)); the tables it fills are in the `ingest_events` ADR ([PR #17](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/17)).

An earlier draft of this file is on [PR #16](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/16), and [PR #19](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/19) and [PR #27](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/27) carry a copy of it. All of them add this path, so only one version can land.

## Where this is built

The RelayDesk version is built in this repo on the branch `relaydesk` and runs in the Railway environment `callout-trader`, with an empty database and the tables from [PR #23](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/23). **The live trader** is what runs from `main`. It stays as it is until the switch, apart from the sign-in change below.

- **"Today" in this file means the code at `407a3bd`**, the head of `main` on Dec 29.
- **Names:** `messageId` becomes `ingestEventId`, and `authorId` becomes `callerId`. This file uses the new names.
- **Nothing is carried over.** Users sign in, connect their broker and choose their Callers again.
- **Sign-in is by email and password**, no longer by email alone. That is a separate change, which also goes to the live trader.

## Problem Statement

The dashboard is one long page: the book, positions, trades, then a feed of raw Discord text at the bottom. Three questions are hard to answer from it:

- What did the people I follow just call?
- What did my account do about it, and if nothing, why?
- Whose calls am I copying, with what size, and how do those positions get closed?

Callouts will now arrive from RelayDesk as structured alerts, so the feed no longer has to be built around message text. RelayDesk's own layout answers the first two questions well, but its unit is the bot: a configuration the user installs and tunes. Ours is the **Caller**, a person the user follows.

## Solution

- **Activity**: a table with one row per alert, and a side drawer that says what this account did about it.
- **Callers**: one card per person, covering everything they post. Follow changes are a draft until Save. Each Caller can have their own size, stop loss and exit settings, edited one at a time or as a group.
- **Exits**: the user copies a Caller's exits, uses their own trim targets and close settings, or runs both, and whichever comes first sells. Exits we can't match to one trade wait under **Exits to check**.
- **Entry amount**: one per broker, with no starting value. A broker buys nothing until the user sets it.
- **Risky callouts** are skipped, unless the user allows them and sets the most one may cost.
- **Dashboard** keeps the user's own positions and trades, and shows their own [profit and loss](#profit-and-loss) per broker. Today's simulated results of callouts go, and so do Recaps and Performance. In their place come [Caller results](#caller-results), with the P&L from callouts, kept apart from the user's own.
- **Brokers**: Robinhood, Alpaca or both under one login, each with its own rules and its own on/off switch. "Copy settings" brings one in line with another.

The browser talks only to our API. It never calls RelayDesk, and nothing a user does here changes anything on RelayDesk's side.

## Decisions

Made by the owner on 2026-12-29, in our words.

| Decision | Note |
| --- | --- |
| Users follow people, not bots | |
| Activity is a table with a side drawer; follow changes apply on Save | Chosen over expanding cards and instant follow |
| Settings can differ per Caller, edited one at a time or as a group | Stop losses and entry amounts were named as examples |
| Users copy exits, use their own trim targets and close settings, or run both, where whichever comes first sells | As RelayDesk offers. See [Exits](#exits) |
| Every RelayDesk close setting is offered, and the user turns on the ones they want | Breakeven, progressive, trailing and time stops, end-of-day close, and buttons on an open trade. See [Close settings](#close-settings) |
| Own exits require a Max Loss | Applied to "both" as well |
| A live broker requires a Max Loss with every choice, also when it only copies exits | See [Before trading live](#before-trading-live) |
| The exit choice is an account default that a Caller can override | Follows from the two rows above |
| An unfollowed Caller's exits still close what was copied from them, and never open anything | Applies when that Caller's exits are copied |
| Copy how RelayDesk does position sizing and stop loss | |
| Sizing and trading behavior do not depend on the broker | |
| Following filters the feed as well as the trades | |
| Risky callouts are bought smaller, and only if the user allows them and says how much they are willing to lose, in % or $ | Replaces the earlier decision that an alert never says whether a trade is risky. See [Risky callouts](#risky-callouts) |
| RelayDesk's "High Risk" and "Speculative" labels both make a callout risky, as does a Caller the user marks | See [What counts as risky](#what-counts-as-risky) |
| One entry amount with no starting value, and nothing is bought until the user sets it | Setup and Settings must make that clear. See [Entry amount](#entry-amount) |
| The same call from two sources is bought from each | The user is told when they follow two. See [The same call from two feeds](#the-same-call-from-two-feeds) |
| Another entry from the same source, in a contract the user still holds from it, waits for approval | See [Another entry in a contract you hold](#another-entry-in-a-contract-you-hold) |
| A Caller's exit is copied by itself when its message names the contract, or a ticker in which that Caller has one open trade. Other exits are flagged for the user | See [Exits from messages](#exits-from-messages) and [Exits to check](#exits-to-check) |
| Each trim sells a fixed % that the user sets, **of what is left**. That covers a Caller's own trim, such as "Sold 2 of 10", and every "Close or trim" update. Repeats keep trimming. All buys of the same contract from one Caller on that broker count together, and one contract in total stays until "fully out" or one of the user's own exits | No starting value, and required before exits are copied. The setting says all of this, and that many can arrive for one trade. See [How much a trim sells](#how-much-a-trim-sells) |
| Following covers the whole Caller, with all their risk feeds and without test feeds | One entry per Caller on the Callers page. See [One Caller, several feeds](#one-caller-several-feeds) |
| For a callout, show only what RelayDesk provides. Today's simulated results go | The user's own positions, orders and account results stay. See [Callout metrics](#callout-metrics) |
| Show each Caller's results, calculated by us, because RelayDesk has none | Win rate and average return, from the prices the Caller posted. See [Caller results](#caller-results) |
| Contracts that a Caller never sold are valued at expiration, with the closing price from the viewer's own connected broker | Only that viewer sees results that use it. There is no paid price service |
| Only Callers who usually post their sales show a win rate | The others show the reason, such as "Rarely posts sales" |
| The P&L from callouts is shown on the Dashboard. The calculation is the same for every broker, with prices through an adapter | Kept apart from the user's own profit and loss. See [Caller results](#caller-results) |
| The Dashboard shows the profit and loss of the user's own trades for the day, the week and all time, separately for each broker, from real or paper fills. Totals count only trades made through this app | See [Profit and loss](#profit-and-loss) |
| UI and API first, broker wiring after | |
| The RelayDesk version is built in this repo on the branch `relaydesk`, with its own Railway environment and database | The live trader keeps running until the switch |
| A callout with no price is skipped, unless the user chose to buy at the live price | A slippage percentage, 5% by default, limits how far above the live price that buy may go |
| Activity shows clearly when a callout was skipped for having no price | |
| Entry size comes only from the user's own settings | The Caller's share or contract count is never used, and never shown as if it were |
| A late exit always asks first. An exit that needs the user's answer is also sent as a text message | See [Late exits](#late-exits). The message comes later, with the SMS work. Here: where the user [enters a phone number](#settings-phone-number), which is optional |
| A buy that seems never to have arrived is not sent again, and we keep looking for it. If it shows up, the user's exits and Max Loss apply, and if the Caller has already sold, the user is asked whether to sell | See [A buy that shows up late](#a-buy-that-shows-up-late) |
| Users connect their own Robinhood, their own Alpaca, or both, and switch between them | See [Rules per broker](#rules-per-broker) |
| Both brokers are connected from the same popup, Connect a broker. For Robinhood it opens Robinhood's own page in a window and keeps today's steps, including copying the address back. For Alpaca paper the user enters their paper keys in it | Robinhood's page doesn't load inside ours. "Open in a tab instead" is there for blocked windows. See [Connecting a broker](#connecting-a-broker) |
| Each connected broker has its own full set of rules | The same section |
| A user can copy settings from one broker to another, after comparing them | Like syncing variables between two environments on Railway. See [Copy settings](#copy-settings) |

Everything else in this file is this spec's proposal. No question is waiting for the owner. The defaults this spec chose are under [Open Questions](#open-questions).

## Words on screen

| Say | Meaning | Never say |
| --- | --- | --- |
| Caller | The person whose callouts we copy | bot, signal, channel, provider |
| Follow, Following | This account opens trades from that Caller | subscribe, install, enable, add bot |
| Activity | The list of what Callers posted and what came of it | inbox, signals |
| Callout | A trade instruction from a Caller | signal, alert |
| The message | The original text, whether or not it was a Callout | raw event |
| Copy their exits, Use my own exits, Both | The three exit choices | caller mode, ladder mode, merged |
| Trading on, Trading off | Whether this broker may buy | enabled, active, paused |
| Show | Pick the broker the screens are about. It changes nothing else | switch, activate |
| Risky | A callout labelled High Risk or Speculative, or from a Caller the user marked as risky | lotto, for the setting |
| Entry amount | How much of the buying power one trade uses | size, small, medium, full |
| Exits to check | Messages that look like an exit, which we could not match to one trade | missed exits, unmatched |
| Update | An automatic "Close or trim" message about a trade | signal, alert |
| Trim % | How much of what is left each copied trim sells: a Caller's own, or a "Close or trim" update | caller trim, portion |
| Broker | One connected brokerage account, with its own rules, positions and trades | environment, workspace |
| Order, fill | What we sent; what the broker executed. Two different states | "traded" for an unfilled order |
| Closed profit, Open profit | What the user's own sales brought in; what is still held is worth against what it cost. A loss is a minus | realized, unrealized, P&L of a Caller |

"Alert" in this file means an **ingest event**. It is not shown to users. "Account" means one connected broker, a row in `accounts`. The person who signs in is the **login**. A **feed** is one RelayDesk signal; a Caller can have several.

## User Stories

1. As a trader, I want Activity to list alerts newest first, so I see what was just called.
2. As a trader, I want every row to show my account's outcome in words, so a skip never looks like a bug.
3. As a trader, I want to open a row and approve or reject the waiting trade beside the original message.
4. As a trader, I want Activity to show only Callers I follow by default, with a way to see everyone, so the feed matches my money.
5. As a trader, I want to change whom I follow and check the list before I save it, so a stray click cannot change real trades.
6. As a trader, I want a Caller I unfollow to still close what I copied from them, so I am not left holding it.
7. As a trader, I want to copy exits, use my own targets and stops, or run both, for my account and for one Caller.
8. As a trader, I want different entry amounts and stop losses per Caller, with everything else inherited from my account.
9. As a trader, I want to apply one change to several Callers at once.
10. As a trader, I want each trade to name the Caller behind it, so I can check one against the other.
11. As a trader, I want to be told when the feed has stopped updating, so I never read silence as "no calls".
12. As a trader with two brokers, I want to compare their settings and copy the ones I choose, so both can follow the same rules without setting everything up twice.
13. As a trader on a phone, I want to read Activity and approve a trade with one thumb.
14. As a trader with two brokers, I want to see on every page which of them are trading, and turn one off, so none buys without my knowing.
15. As a trader, I want to close or trim an open trade here, so I don't need the broker's app.
16. As a trader, I want risky callouts skipped, or bought for no more than I said I can lose.
17. As a trader who just connected a broker, I want to be told that it buys nothing until I set an entry amount, so I don't wait for trades that can't come.
18. As a trader who follows two Callers, I want to know that a call they both post is bought twice.
19. As a trader who already holds a contract from a Caller, I want to be asked before more of it is bought.
20. As a trader who copies exits, I want one clear place for the exits the app could not match, with the buttons to act on them.
21. As a trader who copies exits, I want to choose how much each trim sells, knowing that many "Close or trim" updates can come for one trade.
22. As a trader, I want to follow a person once and get everything they post, whatever feed it came from.
23. As a trader who tightens a stop, I want to know which positions it does not reach, so I never think I am protected when I am not.
24. As a trader, I want to connect a broker by signing in on its own page, so I never give this app a password or a key.
25. As a trader, I want to see what my own trades made today, this week and in all, per broker, and be told when a figure is incomplete.
26. As a trader choosing whom to follow, I want to see how each Caller's callouts turned out, and be told when that can't be known, so a good-looking number doesn't mislead me.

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
| Exit modes, stops, ladder | Three exit choices and all close settings; see [Exits](#exits) | Partly built |
| Bot builder, marketplace, billing, assistant, charts, watchlist, news | None | Not built |

## Navigation

Dashboard, Activity, Callers, Settings. PR #29 also has Recaps and Performance. Both leave the navigation on `relaydesk`. What happens to their code is under [What must keep working without the book](#what-must-keep-working-without-the-book).

Before any of these comes the sign-in screen (`AuthScreen`), with an email and a password field. Today it asks only for the email. Its design belongs to the sign-in change, not to this spec.

| Route | Screen | State |
| --- | --- | --- |
| `/` | [Dashboard](#dashboard): what is waiting, the account, positions, trades, callout feed | loses the book; the feed reads `/api/activity` |
| `/activity` | Activity table and drawer | PR #29 |
| `/callers` | Following | PR #29 |
| `/callers`, settings drawer | Settings for one Caller or several | new |
| `/settings` | Broker connection and account defaults | keeps its Callers section until the settings route stops writing Following (see [API](#api)), then loses it |
| `/settings/copy?from=<id>&to=<id>` | [Copy settings](#copy-settings) | new |

"Whose activity" lives in the URL: `/activity?scope=all` or `?scope=caller:<id>`. With no `scope`, it is Following.

## Callout metrics

**For a callout itself we show only what RelayDesk provides** (owner's decision, 2026-12-29). That is the contract, the Caller's stated entry price and the time. The capture has a price on 1,102 of the 1,107 entries that name a contract, and no result of any kind for a callout or a Caller. [Caller results](#caller-results), with the P&L from callouts, are the one exception: we calculate those, and only they use the prices a Caller posts with a sale. They replace the figures below, which go because of how they were made.

| Goes from the screen | Where it is today |
| --- | --- |
| Simulated P&L for the day, the week and all time; winners, losers and win rate | Dashboard, the cards at the top |
| Open and closed callouts, with live P&L, peak %, targets filled, return and how each closed | Dashboard, below those cards, with "Whose book" and the period buttons |
| Results per trading day and per callout, and "Copy recap" | Recaps, the whole page |
| Win rates, averages, awards and charts per Caller | Performance, the whole page |

All but the last come from **the simulated book**. It follows every callout as if somebody had bought it, usually for about $5,000. Performance, and Recaps for older days, use the recap posts from Discord.

- **RelayDesk's own bots have results, but they are not a Caller's.** They depend on how this RelayDesk account set up its bots, so we don't show them.
- **Numbers typed in a message appear only in the original message**, such as "+25%, close or trim". We don't make a figure from them, except for [Caller results](#caller-results).
- "4 recent callouts" on a Caller's card stays. It counts what RelayDesk sent and is not a result.

### Figures that mix the two

The removed cards hold no figure of the user's own, so nothing in them had to be split. In their place comes the [profit and loss](#profit-and-loss) of the user's own trades, worked out from their fills and never from a callout.

| Figure | How it is split |
| --- | --- |
| My trades, "Ours" beside "Theirs" | Ours is the user's own fill. Theirs is RelayDesk's stated entry price. Both stay **for buys**, with the gap in %, which says how good the user's fill was |
| The same on a sell, and "Caller $" in Activity | Shows "-". RelayDesk gives no exit price; today it is read out of the message text. Only [Caller results](#caller-results) use that one |
| My trades, "Live" | Stays. It is the user's own position, from their broker |
| A callout's card, with this account's outcome on it | The card goes. The outcome is in Activity and My trades |

Portfolio value, open positions, and P/L in $ and % for each position also stay. All come from the user's broker, on paper too.

### What must keep working without the book

**No trade reads the book.** It is written beside the trading path, and [PR #23](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/23) has no tables for it or for recaps. But other code uses parts that sit in the same folders. It can be deleted once these are moved. Paths are under `server/src/trader/` and `client/src/`, as on `relaydesk` at `5603a7f` and on PR #29.

| Still needed by | What it uses | What to do |
| --- | --- | --- |
| Broker stops (`stops.ts`), to leave out expired contracts | `isoDateEt` from `book/ladder.ts` | Move it to a shared date file |
| Trailing and breakeven stops | The highest price since the user's fill | `trades.peak_price`, written by the check of own exits. The book's peak starts at the Caller's entry, so it is the wrong number |
| Matching an exit to a Caller's [one open trade](#exits-from-messages) | The Caller's entries and closes | Read the stored events. The book has a similar lookup (`findTrackedOpen`); don't build on it |
| Approve, reject | `decisionsByMessageId` in `db.ts` | Keep. The book's route used it too |
| `PositionsTable`, `ActivityLedger` | Formatting in `lib/book.ts` and `components/performance/format.ts`, `OPTION_MULTIPLIER` in `lib/sessions.ts` | Move to one formatting file |
| `CallerScopeSelect`, `/activity`, the Callers page | `CallerSelection` and its helpers in `lib/book.ts` | Move beside `CallerScopeSelect` |
| Targets in Settings | `TrimLadder` in `components/book/` | Move to `components/settings/` |
| [Caller results](#caller-results) | Percent helpers in `book/ladder.ts`; average, median and best in `recaps/analytics.ts`; the layout of `KpiGrid`, `PeriodToggle`, `ClosedRow` and `PositionCard` | Move, and give them the new figures |
| My positions, "Live", the account card | The `performance` event and `/api/trades/performance` | **Keep. Only the name is like the removed page:** these are the broker's positions |

**Then the rest can be deleted.** Caller results use neither the simulated ladder, the book's monitor, the recap parser nor `tracked_callouts`: `book/`, `recaps/`, the call to `trackCallout` in the pipeline, `startBookMonitor` and `reparseStaleRecaps` at startup, `/api/book`, `/api/recaps/performance`, the `book` event, and the recap branch of the poller with its setting. The mapper still has to recognize a recap message, so that it never trades one.

The live trader on `main` keeps all of it until the switch.

### Caller results

**What the Callers' callouts made, calculated by us** (owner's decision, 2026-12-29), because RelayDesk has no results: a win rate and an average return per Caller, and the **P&L from callouts on the Dashboard**.

1. **A result comes from the prices the Caller posted**: entry, trims, averages and exit. This part is the same for everyone.
2. **What was never sold is valued at expiration**, with the closing price that the viewer's own connected broker gives. Only that viewer sees results that use it.
3. **Unsold contracts always count.** Leaving them out would leave mostly the callouts that ended well, and flatter the Caller.
4. **Only Callers who usually post their sales get a win rate.**

**It is never mixed with the user's own [profit and loss](#profit-and-loss).** No figure adds the two, and neither is used to work out the other:

| | P&L from callouts | The user's own profit and loss |
| --- | --- | --- |
| Says | What the callouts made | What this user made |
| Made from | The prices the Caller posted, and closing prices from the viewer's broker | The fills at the user's broker, real or paper |
| Depends on the user's broker | Only for contracts that expired unsold, and for open callouts | Yes, one row per broker |
| Depends on the user's trades | No | Yes |
| On the Dashboard | [A block of its own](#dashboard-pl-from-callouts), which says that these are not the user's trades | [Profit and loss](#profit-and-loss) |

| The same for everyone | The viewer's own |
| --- | --- |
| Entry, sales, averages and exit of each callout | What unsold contracts were worth at expiration |
| Results of callouts the Caller closed at posted prices | Results of callouts that expired with contracts unsold |
| Which Callers get a rate, and the reason when they don't | Win rate, average, median, best, and the P&L from callouts |
| How many callouts were posted, unsold or not counted | Prices and results of open callouts |

**There is one win rate and one average per Caller**, and both include the viewer's own expired results. The page says how many callouts were valued, and with which broker. So two users can see slightly different figures.

#### How a result is worked out

**Return = average exit ÷ average entry − 1**, both weighted by contracts. **Percent is the main figure. Dollars always mean one contract**, (exit − entry) × 100, because we don't know how many a Caller bought. Results are before fees.

- **Closed by the Caller:** bought at $1.00, sold 2 at $1.25 and the other 8 at $1.50. Average exit $1.45, so **+45%**, or $45 for one contract.
- **Expired with contracts unsold:** a contract is worth closing price − strike for a call, strike − closing price for a put, and never less than zero. 5 bought at $1.00, 1 sold at $1.25, 4 never sold. If the stock closes $1.50 above the strike, the average exit is (1.25 + 4 × 1.50) ÷ 5 = $1.45, so **+45%**. Below the strike it is 1.25 ÷ 5 = $0.25, so **−75%**.
- **With an average after a trim:** 4 bought at $2.00, 2 sold at $3.00, 2 added at $1.00, which makes the average $1.50, then 4 sold at $1.80. Average entry $1.67, average exit $2.20, so **+32%**.
- **Won** counts gains out of all counted callouts. Break-even is not won.

| Case | Rule |
| --- | --- |
| "Sold X of Y" | X is a [running total](#sold-x-of-y-is-a-running-total). This sale is X less the highest X before it |
| A "sold all" card with entry and average exit | Settles the whole callout, and replaces what the trims gave |
| A closing message posted twice | Counts once |
| The same contract again while open | Part of the same callout. At another price it counts only once the Caller states the average |
| The same contract again after a close | A new callout |
| "Close or trim" updates | Ignored. They are automatic, not something the Caller did |
| An exit with only a percentage | Used only if it closes the whole position, nothing was trimmed before, and it has exactly one percentage and says whether it is a gain or a loss |
| Posted sales alone already beat the entry | Won, whatever the closing price |
| Expiration recaps | Never a result. Their percentage appears to be the highest gain, not what was made |
| Risk feeds | Count under the Caller, with their label |
| Test feeds, and entries that name no contract | Never callouts |

**Some callouts can't be counted**, for anyone. They are listed, with the reason, and are in no figure: no entry price; closed without a price; a trim whose size isn't known; an average the Caller didn't state; an exit that could belong to several callouts; a period we never read; and an index contract that expired on a monthly date (third Friday), which can settle on that morning's price instead of the close.

#### Which Callers get a win rate

All three must be true. The limits are ours, and the owner agreed to them:

- at least **10** finished callouts can be counted;
- at least **half** of the finished callouts can be counted;
- at least **half** of the finished callouts have a sale or close posted.

They look at everything we have of that Caller, not only the period on screen, and only at what the Caller posted, never at whether a viewer has a closing price. So the same Callers are rated for everybody. The period on screen needs 10 counted callouts of its own; with fewer it says "Too few callouts in this period".

**A Caller without a rate shows the first reason that fits:**

| Reason | When |
| --- | --- |
| "Too few callouts" | Fewer than 10 are finished |
| "Rarely posts sales" | Under half have a sale or close posted |
| "Sales posted without enough detail" | Under half can be counted |
| "Too few callouts" | Fewer than 10 can be counted |

They have no average, median or best either, and **don't count in the P&L from callouts**; the block says how many Callers that leaves out. Their callouts are still listed one by one, with a result where there is one.

#### Without a broker, or without some prices

A missing closing price is never replaced by the current price or by another user's.

| The viewer has | A rated Caller shows |
| --- | --- |
| **No broker** | "At least 33 of 96": unsold contracts count as worth nothing, so the true figure is the same or higher. No average, median, best or P&L. Marked **Incomplete**: "38 callouts expired unsold. Connect a broker to value them." |
| **Prices for under 90%** of that Caller's unsold callouts in the period | The same, with how many are missing: "12 of 38 have no closing price from your broker." |
| **Prices for 90% or more** | Everything. While any are missing, the rate still says "At least", the average, median, best and P&L leave those out, and the number missing stands beside them |

The 90% is our default. A callout the Caller closed is complete for everyone.

**Connecting a broker later fills in past closing prices once**, for every unsold callout we have. Until that is done the page says "At least".

#### Closing prices

- **The right price is the last regular trade of the day over all exchanges**, not adjusted for later splits, because the strike isn't.
- **Each stock and day has one saved price per user**, so two callouts on it always agree. It doesn't follow the broker shown on the Dashboard.
- **With two brokers, an official close beats a last trade.** If both have an official close, the broker connected first is used. If one has none, the other is asked. They are never averaged.
- **They are read after 20:00 New York time** on the day of expiration, and again before the next open. Until then the callout says "Expired, result tonight".
- **A saved price stays.** Only an official close replaces a last trade.
- **After a disconnect the saved prices stay**, so past results don't change. They go when the account row or the user is deleted. Contracts that expire later have none until a broker is connected again.

| | Tonight's close | Past closes | Index |
| --- | --- | --- | --- |
| **Alpaca** | Official | Official | Sold separately by Alpaca, so usually none |
| **Robinhood** | Official | The last trade, not the official close: marked "approximate" | Not an official close: marked "approximate". It can refuse an index |

**So somebody with only Alpaca may see incomplete results** when a Caller posts index callouts such as SPX. The page then says "Your broker gives no index prices", not that something failed.

**Each broker adapter supplies its closing prices through one interface.** The calculation gets a price and never learns which broker it came from, so another broker is one new class.

#### Keeping one user's prices from another

Both brokers' terms, as we read them, forbid passing their prices on to other people. So:

- **Only one private table holds closing prices, per user. A result that uses them is never saved**; it is worked out when the page is opened.
- The server takes the user from the session, never from the request.
- What is pushed to everybody carries posted results only. The viewer's part comes from their own request, sent as `private, no-store`, and the browser drops it on sign-out.
- Logs, alerts and AI prompts never contain these prices or results.
- **Prices of open callouts come only from the viewer's own brokers**: the one shown on the Dashboard first, then any other they have connected with a price under 2 minutes old. An older price is shown with its time and left out of the total. The shared prices in `broker/quotes.ts` are never used for this.

## Profit and loss

The Dashboard shows what the user's **own trades** made, from what the broker really filled, on paper or live. Nothing in it comes from a callout or from [Caller results](#caller-results).

- **One row per broker**, marked PAPER or LIVE. There is no total over brokers, so paper and real money are never added together.
- **Only purchases made through this app count**, with whatever sold them. Whatever else is in the account does not. So these figures can differ from [My positions](#dashboard) and from the broker's own.
- **Closed profit and open profit stand apart** and are never added up.

| | Counts | Shown for |
| --- | --- | --- |
| **Closed profit** | What was sold: sale price less purchase price | Today, this week, all time |
| **Open profit** | What is still held: price now less purchase price | Now only. We don't store what a position was worth at midnight, so there is no "open profit today" |

Both are before fees, and say so: the brokers' order data we read has no fees in it.

### Where the figures come from

| Needed | From PR #23's tables |
| --- | --- |
| What was bought, and for how much | Buy rows in `trades`: `filledQuantity` and `averageFillPrice` in `order_payload` |
| What was sold, for how much, and when | Sell rows: the same two, and `filledAt` |
| Which purchase a sale sold | `exit_lots`. A Max Loss sale saved without links counts against the purchase in its key |
| The price now | The same price as in My positions, from [the broker that holds the position](#whose-prices-are-used) |

For each purchase that a sale touched: **(sale price − purchase price) × contracts sold × 100**, or × 1 for stock.

- **Only a fill price counts.** Never the limit, the Caller's price or an estimate. The daily loss limit falls back to the limit price today; this must not.
- One query works out closed profit for all three periods. It hands out what a sale filled the same way as `sold_from_purchase` in PR #23, so the two can't disagree.
- **What is still held is what was bought less what sales really filled**, not `open_quantity`. That column also leaves out what a working sale has reserved, so those contracts would be in neither figure.

### Whose prices are used

**Only the account's own broker counts.** Open profit, My positions, Max Loss, own targets and close settings use the broker that holds the position. The check of a new entry uses the broker that would buy it. Another user's login is never asked, and the user's own second broker doesn't fill in either. This is our default, not the owner's decision. [Caller results](#keeping-one-users-prices-from-another) have their own rule, because nothing is traded on them.

- Users connect Alpaca or Robinhood, and both price options, so borrowing a price isn't needed. As we read both brokers' terms, it isn't allowed either.
- **If that broker gives no price, the page says so:** "no price" beside the position, and "1 position not counted" beside open profit.
- **Max Loss then can't judge the position, and tells the user** under [Needs attention](#activity-rules). It never uses another user's price, the Caller's price or an old one.
- **A new entry without a price from that broker:**

| The Caller's price | What happens |
| --- | --- |
| Stated | The buy goes out with the Caller's price as its limit, as always. The trade says "Not checked: your broker gave no price." On an account that asks first, it says so before the click |
| None either, and the account skips callouts with no price | No order, code `no_stated_price`, also on an account that asks first |
| None either, buying at the live price is on | An account that trades at once sends no order, code `no_quote`. An account that asks first still asks, and Approve stays off until there is a live price |

### How each case counts

| Case | Closed profit | Open profit |
| --- | --- | --- |
| **Part of a purchase was sold** | The contracts sold | The rest |
| **Several buys of one contract** | Each has its own fill price. The links say which were sold, for a trim the oldest first | The same |
| **A buy still filling, of which an update sold some** | The contracts sold, at the buy's average price so far. It can still change a little until the buy ends | What has filled and is still held, at the same average |
| **A sale filled in part**, still working or ended | What it filled, at its average price so far | The rest, which is still held |
| **A sale at the broker that hasn't filled** | Nothing | All of it |
| **A sale without an answer yet** (`sending`), also one [the broker has no trace of](#activity-rules) | Not counted, and named: "1 sale has no answer yet" | Not counted either, because the contracts may be gone |
| **A buy without an answer yet**, or not filled | Nothing | Not counted. Named only if it has no answer |
| **Bought here, sold in the broker's app** | Counts, at the price in the broker's order list. Without one: not counted, and named | Until that sale is found, the missing contracts are not counted, and named |
| **Bought elsewhere**, whoever sells it | Never counts | Never counts |
| **Expired worthless** | The whole cost is a loss, at 16:00 New York time on the day of expiration | Nothing |
| **Exercised, or expired with a value** | Not counted, and named. The result has moved into shares or cash that we don't follow | Nothing |
| **Expired, result not known yet** | Not counted, and named with its cost | Nothing |

An example with 4 contracts bought at $2.00 and later 4 at $3.00. A sale of 6 fills 5 at $2.50 and is cancelled:

- Closed: the 4 older ones made $200 and 1 newer one lost $50, so **+$150**.
- Open: 3 newer ones are left. At $2.80 they are down **$60**.

**An expired contract counts as a loss only when we know it was worthless.** Our records never see an expiration, so without this the largest losses would be missing. The trader checks after the close on the day of expiration, and again each day until it knows:

1. The broker says so.
2. If the broker has no record of expirations, all of these are true: it no longer holds the contract, its orders show no sale, and the stock's closing price that day leaves the contract out of the money.
3. Otherwise it stays "not known yet". That includes index options, unless we can read the closing value of the index.

**Which way applies is the adapter's answer**, not a list of broker names: each adapter either reads what happened to an expired contract or says that its broker doesn't report it. This is the one place where brokers differ here. Today Alpaca reports it, on paper only the next day, and the Robinhood tools we use don't.

What it finds is saved as a sale row that closes the purchase: `exit_reason` `'expired'` with price 0, or `'exercised'` with no price. Its key is `expired:<purchase id>`, so it is saved once, with 16:00 New York time on the day of expiration as its time. For a user in Tokyo that is the next morning, so it counts on that day.

**It is saved only once every other sale of that purchase has ended**, because there is one such row per purchase, and contracts that came free later would stay open. Until then those contracts are "Expired, result not known yet": not counted, and named. My trades shows "Expired, worth nothing" or "Exercised".

### Today and this week

- **In the user's time zone**, as the browser reports it with each request. Nothing is stored. The panel names it: "Days start at midnight, Los Angeles time."
- **Today** is from midnight to now. **This week** is from Monday at midnight to now, today included. It is not the last 7 days.
- **A sale counts on the day it filled**, whenever the contract was bought. One bought last week and sold today counts in full today. A sale that fills on both sides of midnight counts on the later day.
- **The time is the broker's**, of the last fill so far (`filledAt`). If it gives none, it is when we first saw that fill, as long as that is on the New York day the sale was sent. Otherwise the time stays empty.
- **A sale without a time counts in All time and in no day or week.** We don't guess its day. It can only have filled between being sent and the end of that New York day, because our orders end with the day. So only a Today or This week that includes part of that time says "1 trade not counted". Later ones are complete without it, and don't mention it.
- A trading day can fall on two days for a user far from New York. That is right for their calendar.
- At the user's midnight the page loads the figures again. A day has 23 or 25 hours when the clocks change.
- **The daily loss limit keeps its own day.** It is a trading rule and this section doesn't change it, so its loss for "today" can differ from the one shown.

### When something is missing

**A figure is never filled in with a guess.** Whatever can't be counted is left out, and the figure says so beside it.

| Missing | Shows |
| --- | --- |
| The fill price of a purchase or a sale | "+$96, 1 trade not counted". Its list says "Filled, price not known yet" |
| The time of a sale | All time counts it. Today and This week say "1 trade not counted" while the sale could belong to them, with "Sold, day not known" in the list |
| The price now of one position | "+$90, 1 position not counted", and "no price" in its row |
| Everything a figure needs | "Not known yet", never $0 |
| The broker can't be read, or is disconnected | Open profit says "Can't reach" and the broker's name. Closed profit stays, because it comes from our records |
| A price that is not live | The figure, with the time of its oldest price: "prices from 16:00" |

- **$0 means zero:** nothing was sold in that time, and nothing is missing. A broker that never traded here says "No trades yet".
- "1 trade not counted" opens a list with the contract, the quantity, the cost if known, and the reason.
- **A past figure can change**, when a late price or a sale made in the broker's app turns up. It is worked out again each time, never saved.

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
|   Settings   | Whose activity [Following v]   [Ticker, Caller or reason    ]                                           |
|              |                                                                                                         |
|              | [All 5]  [Trades 1]  [Needs attention 2]  [Did not trade 1]  [Other 1]                                  |
|              |                                                                                                         |
|              | Time   Caller      Side  Contract             Caller $  State           What happened                   |
|              | -----------------------------------------------------------------------------------------------         |
| +----------+ | 10:42  (o) Avery   BUY   NVDA $150 call 1/15  $2.45     needs approval  Buy 2, limit $2.45, $490        |
| | Alpaca   | | 10:31  (o) Jordan  SELL  SPY $600 put 12/30   -         filled          Sold 3 @ $1.10                  |
| | PAPER on | | 10:12  (o) Riley   BUY   TSLA $480 call 1/8   no price  skipped         [No price] Riley gave no price. |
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
| | "NVDA 1/15 150C 2.45"                                  | |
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
| |       Some High Risk, Speculative *          |   |                                              |   |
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
| | You hold 1 position from Avery. Avery's exits still close it.         [Discard] [Save following] |  |
| | Your max loss (30%) still runs too. *                                                            |  |
| +--------------------------------------------------------------------------------------------------+  |
+-------------------------------------------------------------------------------------------------------+
```

- **One card per Caller**, however many feeds they post in. The card names the risk labels they use, and what this account does with those: "Some High Risk, Speculative. You skip those."
- **Each card has the Caller's result over everything we have**, by the rules of [Caller results](#caller-results): "Won 41 of 96, average -8%", "Won at least 33 of 96, incomplete", or the reason there is none, such as "Rarely posts sales". It links to their callouts in the Dashboard block.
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
|   Per trade           [ 0.25 ] %              0.5%           [Reset]    |
|                                                                         |
| EXITS                                                                   |
|   (o) Copy Avery's exits                      My own exits   [Reset]    |
|   ( ) Use my own exits                                                  |
|   ( ) Both, whichever comes first                                       |
|       +25% sell 25%   +50% sell 25%   +75% sell 25%   +100% sell 25%    |
|                                                                         |
|   Each trim sells     [ 10   ] % of what's left    20%        [Reset]   |
|     Their own trims, and "Close or trim" messages.                      |
|                                                                         |
| MAX LOSS   (always runs. Required, unless you copy exits on paper)      |
|   Max loss            [ 30   ] %              40%            [Reset]    |
|     Every exit that closes a trade, max loss included, first cancels    |
|     this app's open buys in that contract, from any Caller.             |
|                                                                         |
| OTHER                                                                   |
|   Cooldown            300 s   from account                   [Change]   |
|   Risky callouts      Skip    from account                   [Change]   |
|   [ ] Treat every callout from Avery as risky                           |
|                                                                         |
|                               [Reset all]  [Discard]  [Save settings]   |
+-------------------------------------------------------------------------+
```

For a group the title reads "Settings for 2 Callers". A field on which they differ shows "Mixed", and only fields the user touched are saved.

### Settings, brokers

New, at the top of Settings. The same status shows on every page, in the header: `Trading: Alpaca PAPER on, Robinhood LIVE on`.

```text
+-------------------------------------------------------------------------+
| BROKERS                                                                 |
|                                                                         |
| Alpaca       PAPER    $25,310     Trading [ON ]    Showing now          |
|   Buys at once. Following 3. 2 waiting for you.                         |
|                                                                         |
| Robinhood    LIVE     $6,000      Trading [ON ]    [Show]               |
|   Asks you first. Following 1. 1 waiting for you.                       |
|                                                                         |
| Alpaca       LIVE     $12,400     Trading [OFF]    [Show]               |
|   Buys nothing. 1 open position still follows its exits.                |
|                                                                         |
| Alpaca       PAPER    $100,000    Trading [OFF]    [Show]               |
|   ! Buys nothing until you set an entry amount.  [Set entry amount]     |
|                                                                         |
| [Connect a broker]                                 [Copy settings]      |
+-------------------------------------------------------------------------+
```

- **"Show" and the switch never look alike.** Show changes what the screens are about. The switch changes what trades. Showing Alpaca does not stop Robinhood.
- The rules of the switch are under [Trading on and off](#trading-on-and-off).
- A connected broker's row also has Disconnect. One that lost its login says "Needs you to sign in again. Trading is stopped." with Reconnect. In both cases see [Connecting a broker](#connecting-a-broker).

### Connect a broker

The existing `ConnectDialog`, opened from Settings, the banner or the account menu. First the choice:

```text
+-------------------------------------------------------------------------+
| CONNECT A BROKER                                                    [x] |
|                                                                         |
|   Robinhood     LIVE                                       [Continue]   |
|   Alpaca        PAPER                                      [Continue]   |
|                                                                         |
| Robinhood: you sign in on its own page. We never see your password.     |
| Alpaca: you enter the keys of your paper account.                       |
+-------------------------------------------------------------------------+
```

Then, for Robinhood:

```text
+-------------------------------------------------------------------------+
| CONNECT ROBINHOOD                                                   [x] |
|                                                                         |
| 1. Sign in and approve in the Robinhood window.                         |
| 2. That window then says it can't reach the page. That is expected.     |
| 3. Copy its whole address, then click back here.                        |
|                                                                         |
|    Address  [                                               ]  [Finish] |
|                                                                         |
| Waiting for you in the Robinhood window.                                |
| [Open again]   Open in a tab instead                          [Cancel]  |
+-------------------------------------------------------------------------+
```

And for Alpaca paper:

```text
+-------------------------------------------------------------------------+
| CONNECT ALPACA PAPER                                                [x] |
|                                                                         |
| Create paper keys in your Alpaca paper dashboard, then enter them here. |
| [Open Alpaca paper dashboard]                                           |
|                                                                         |
|    API key ID  [                                            ]           |
|    Secret key  [                                            ]           |
|                                                                         |
| They are stored encrypted, for your account only.                       |
|                                               [Cancel]  [Connect paper] |
+-------------------------------------------------------------------------+
```

- After it, the panel says "Connected", the account's label, PAPER or LIVE, and "Trading is off." It then leads to the [entry amount](#settings-entry-amount) and offers "Copy settings".
- Today's warning that Robinhood gives the app its one agent slot stays, before "Continue".
- "Alpaca LIVE" is not listed yet, and no screen takes live keys. It comes later, through [Alpaca's own sign-in page](#connecting-a-broker).

### Settings, entry amount

New, first in the account's Settings, and the first step after connecting a broker. The rules are under [Entry amount](#entry-amount).

```text
+-------------------------------------------------------------------------+
| ENTRY AMOUNT                                               not set yet  |
|   Per trade           [      ] % of buying power                        |
|                                                                         |
|   ! Robinhood LIVE buys nothing until you set this. We don't suggest    |
|     a number: it is your choice.                                        |
|                                                                         |
|   Skip a trade if one contract costs more than  [ 5    ] %  = $300      |
+-------------------------------------------------------------------------+
```

With a number typed in, the note is replaced by what it means: "2% of $6,000 is $120 per trade. If one contract costs more than that, 1 is bought, up to $300."

### Settings, exits and close settings

New, in the account's Settings. The same fields are in the Caller drawer.

```text
+-------------------------------------------------------------------------+
| EXITS                                                                   |
|   ( ) Copy each Caller's exits                                          |
|   ( ) Use my own exits                                                  |
|   (o) Both, whichever comes first                                       |
|                                                                         |
|   Each trim sells     [      ] % of what's left             required    |
|     For a Caller's own trims, such as "Sold 2 of 10", and for automatic |
|     "Close or trim" messages. We use your %, not their number.          |
|     ! Many can arrive for one trade: up to 53 automatic ones were seen. |
|     Each one sells again, and less each time. All your buys of a        |
|     contract from one Caller count together. 1 in total always stays,   |
|     until "fully out" or one of your own exits. If you hold only 1,     |
|     trims sell nothing.                                                 |
|     While a buy is still filling, an automatic message trims only what  |
|     has filled, and the rest keeps waiting at its price. If nothing has |
|     filled, it does nothing. A Caller's own trim cancels the rest.      |
|                                                                         |
|   About 1 in 10 exits can't be matched to a trade. We don't sell on     |
|   those. They wait for you under Exits to check.                        |
|                                                                         |
|   Max loss            [ 30  ] %   or  $ [      ]     required           |
|                       $ counts all you hold of one contract from        |
|                       one Caller together, on this broker.              |
|                       ! Does not cover stock at Robinhood yet.          |
|   Targets             +25% sell 25%   +50% sell 25%   +75% sell 25%     |
|                       75% of what you bought. A stop sells the rest.    |
|                                                                         |
| CLOSE SETTINGS                                       all off at first   |
|   [x] Breakeven       after target [ 1 ]                                |
|   [ ] Progressive     each target moves the stop up to the one before   |
|   [x] Trailing        [ 20  ] % below the highest price                 |
|                       from (o) the start  ( ) the last target           |
|   [ ] Time            after [      ] min   or at [       ]              |
|   [x] End of day      [ 40  ] min before the close, if it expires today |
|                                                                         |
| Checked about every 15 seconds while the market is open. A stop         |
| sells at the market price, which can be lower than the stop.            |
| Every exit that closes a trade first cancels all buys this app still    |
| has open in that contract, whichever Caller they came from: max loss,   |
| stops, the time and end-of-day closes, a Caller's full exit and the     |
| Close button. It sells only its own trade. It never cancels a buy you   |
| placed at your broker yourself.                                         |
+-------------------------------------------------------------------------+
```

- **The trim %** shows with "Copy" and with "Both". The field starts empty and suggests no number. With a number typed in, an example follows: "At 25%, 10 contracts become 8, 6, 4, 3, 3, 2, then 1." The number is what the user holds of one contract from one Caller, however many buys it took. The rules are under [How much a trim sells](#how-much-a-trim-sells).
- **The note about exits we can't match** is also in the Caller drawer and in the list shown when trading is turned on. On paper, with "Copy their exits" and no Max Loss, that list adds: "If an exit can't be matched and you don't act on it, nothing closes the position."
- **The note about stock** shows on a Robinhood account, and again beside each stock position there: "Max loss does not cover this. Sell it in the Robinhood app." Close and Trim are greyed out for it until then. PR #18 lets the trader send no stock order at Robinhood until its tests have passed.
- **The notes about open buys** show with every exit choice, because Max Loss and the Close button always apply. In Settings the note stands below the close settings, also when those are hidden. The rules are under [Exits while a buy is still open](#exits-while-a-buy-is-still-open).
- **Two targets with the same gain are one target.** Saving adds their shares together, and the form says so: "Two targets at +50% are now one: sell 50%." Gains are compared as numbers, so 50 and 50.0 are the same. The server does it again when it reads the rules. Targets are counted after that, lowest gain first.

### Settings, risky callouts

```text
+-------------------------------------------------------------------------+
| RISKY CALLOUTS                                                          |
|   Labelled High Risk or Speculative, or from a Caller you marked.       |
|                                                                         |
|   (o) Skip them                                                         |
|   ( ) Buy them, smaller                                                 |
|       The most one may cost   [      ] % of the account  or  $ [      ] |
|       Required. An option can lose everything you paid, so this is      |
|       also the most you can lose on one.                                |
+-------------------------------------------------------------------------+
```

### Saving an exit change that some positions ignore

Shown on Save, in Settings and in the Caller drawer, when a position keeps earlier rules. See [Later edits](#later-edits).

```text
+-------------------------------------------------------------------------+
| Max loss: 30% -> 15%                                                    |
|                                                                         |
| 2 positions on Robinhood LIVE keep earlier exit rules. This change      |
| does not reach them unless you tick them.                               |
|                                                                         |
| [x] SPY $600 put 12/30     now: no max loss    down 4%                  |
| [ ] AMD $140 call 1/8      now: 30%            down 18%, sells now      |
|                                                                         |
|                       [Cancel]  [Save, and apply to 1 position]         |
+-------------------------------------------------------------------------+
```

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

### Settings, phone number

New, at the end of Settings. It belongs to the login, so there is one for all brokers, and it looks the same whichever broker is shown.

```text
+-------------------------------------------------------------------------+
| PHONE NUMBER                                               optional     |
|                                                                         |
| For a text message when an exit needs your answer.                      |
|                                                                         |
|   Phone number    [ +1 555 010 0123        ]     [Save]    [Remove]     |
|                                                                         |
+-------------------------------------------------------------------------+
```

- **It is optional.** Nothing else depends on it: connecting a broker, trading and every approval work without one. Setup doesn't ask for it, and nothing warns that it is missing.
- **Remove** deletes the number, and no more messages are sent. Saving another one replaces it.
- [Copy settings](#copy-settings) doesn't include it, because it belongs to no broker.
- The section appears together with the messages, not before. How a number is confirmed and what the messages say follow with the SMS work.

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
| [ ] Entry amount           5% = $1,265         2% = $120           2% = $120            RISK          |
| [ ] Risky callouts         Up to 1% = $253     Skip                Skip                 RISK          |
| [x] Cooldown               600 s               300 s               600 s                              |
|                                                                                                       |
| EXITS                                                                                                 |
| [x] Exits and targets      My own exits        Copy exits          My own exits                       |
| [x] Max loss               30%                 Off                 30%                                |
| [ ] Daily loss limit       $500 = 2.0%         $200 = 3.3%         $200 = 3.3%          RISK, $       |
|                                                                                                       |
| CALLERS                                                                                               |
| [ ] Follow Riley           Following           Not following       Not following        RISK          |
| [x] Avery, max loss        15%                 Off, from broker    15%                                |
|                                                                                                       |
| 31 settings are the same.  [Show]                                                                     |
|                                                                                                       |
| Robinhood has 2 open positions. They keep the exit rules they have now.                               |
| ! These will have NO MAX LOSS:                                                                        |
| [ ] SPY $600 put 12/30     down 4%             Add 30% max loss                                       |
| [ ] AMD $140 call 1/8      down 35%            Add 30% max loss: sells it now                         |
|                                                                                                       |
|                                              [Tick all]  [Cancel]  [Review 4 changes]                 |
+-------------------------------------------------------------------------------------------------------+
```

"Review" lists only the ticked changes, says what each does, and ends in a button that names the destination: "Apply 4 changes to Robinhood LIVE, and leave 2 positions with no max loss". The rules are under [Copy settings](#copy-settings). On a phone each setting is a card with the three values below each other.

### Dashboard

```text
+-----------------------------------------------------------------------------+
| 2 trades waiting for your approval                        [See in Activity] |
| EXITS TO CHECK  1                                               (see below) |
|                                                                             |
| Portfolio value  $25,310          Open positions  3                         |
|                                                                             |
| PROFIT AND LOSS                      your trades made here, before fees     |
|                         Closed                                  Open        |
|                         Today       This week    All time       now         |
| Robinhood    LIVE       +$48        -$112        +$1,204        +$90        |
| Alpaca       PAPER      $0          +$310        +$2,015 (!)    -$35        |
|                                                                             |
| (!) 1 trade not counted: expired, result not known yet          [See it]    |
| Days start at midnight, Los Angeles time. The week starts on Monday.        |
|                                                                             |
| P&L FROM CALLOUTS    what the Callers' callouts made            (see below) |
|                                                                             |
| MY POSITIONS     from your broker, with P/L in $ and %                      |
| MY TRADES        your orders and fills                                      |
| CALLOUT FEED     newest first, with what this account did                   |
+-----------------------------------------------------------------------------+
```

The order is today's, without the book, and with [Profit and loss](#profit-and-loss) in its place. That lists every broker, whichever one is shown; the rest of the page is about the one shown. On a phone each broker is a block of its own, with the four figures under each other. Waiting trades keep their buttons, as on PR #29.

### Dashboard, P&L from callouts

New. It stands below the user's own profit and loss, under its own heading. The rules are under [Caller results](#caller-results). With a broker:

```text
+---------------------------------------------------------------------------+
| P&L FROM CALLOUTS                      [Today] [7 days] [30 days] [All]   |
| From the prices Callers posted. Not your trades, and not checked.         |
|                                                                           |
| Caller    Won        Average  Median   Best    1 contract of each         |
| Avery     41 of 96   -8%      -22%     +140%   -$310 on $9,400            |
|           58 as posted, 38 valued with your Robinhood, 6 not counted      |
| Jordan    Rarely posts sales (2 of 30)                                    |
|                                                                           |
| All       One contract of each: -$310. 1 Caller without a rate left out.  |
|                                                                           |
| Avery     SPY $600 put 12/29   $1.00 -> $0.25   -75%   calculated         |
|           1 of 5 sold at $1.25, the rest expired worthless                |
|                                                                           |
| Open now (3)                            Prices from your Robinhood, 10:42 |
| Avery     NVDA $150 call 1/15   $2.40 -> $2.88   +20%   +$48 a contract   |
+---------------------------------------------------------------------------+
```

Without a broker:

```text
+---------------------------------------------------------------------------+
| P&L FROM CALLOUTS   INCOMPLETE         [Today] [7 days] [30 days] [All]   |
| 38 callouts expired unsold. Connect a broker to value them.               |
|                                                                           |
| Caller    Won                                                             |
| Avery     At least 33 of 96                                               |
| Jordan    Rarely posts sales (2 of 30)                                    |
|                                                                           |
| Avery     SPY $600 put 12/29   $1.00 -> ?     1 of 5 sold at $1.25        |
|           Expired with contracts unsold. Connect a broker to see it       |
+---------------------------------------------------------------------------+
```

- **Every Caller is listed**, followed or not, the followed ones first. A click on one lists all their callouts of that period, also when they have no rate.
- **A callout belongs to the New York day it closed or expired.** The user's own profit and loss uses the browser's time zone, so "Today" can differ between the two. The block says "New York trading days".
- **All** names the day it starts: the first day we have callouts for.
- **"Calculated"** marks a result that uses a closing price. **"Approximate"** marks one whose price was a last trade or an index value. Hovering or tapping it says which price, from which broker and day.
- Closed and open callouts stay apart and are never added up.
- On a phone each Caller is a card with the figures under each other.

### Dashboard, exits to check

New. It is the first thing on the Dashboard while there is any, and the same block opens in the drawer from Needs attention in Activity. The rules are under [Exits to check](#exits-to-check).

```text
+-----------------------------------------------------------------------------+
| EXITS TO CHECK  1                                              Alpaca PAPER |
|                                                                             |
| (o) Jordan   10:05   "out of half my SPY here"                              |
| Jordan has 2 open SPY trades, so we sold nothing. Which one is it?          |
|                                                                             |
|   SPY $600 put 12/30      3 held     $1.10     -4%     [Trim v]  [Close 3]  |
|   SPY $605 put 12/30      1 held     $2.05    +12%     [Trim v]  [Close 1]  |
|                                                                             |
|                                                          [Nothing to sell]  |
+-----------------------------------------------------------------------------+
```

- It names the reason, in words, and lists only the positions the message could be about.
- The header of every page shows "1 exit to check" and links here. For the other broker, that is in the account menu.

A [Close that could not finish](#a-close-that-could-not-finish) stands in the same block:

```text
+-----------------------------------------------------------------------------+
| EXITS TO CHECK  1                                            Robinhood LIVE |
|                                                                             |
| (o) Avery    NVDA $150 call 1/15      2 held      $2.90      +18%           |
| You pressed Close, but these are still held. A buy you placed at Robinhood  |
| yourself was in the way until the market closed. We stopped trying.         |
|                                                                             |
|                                                                  [Close 2]  |
+-----------------------------------------------------------------------------+
```

### Dashboard, open position

New. A row in Positions opens to its purchases, because two Callers can hold the same contract.

```text
+-----------------------------------------------------------------------------+
| NVDA $150 call 1/15      3 held      $2.45 -> $2.90      +18%               |
|                                                                             |
|   (o) Avery     2 of 2    Both. Max loss $1.72. Stop now $2.45, breakeven   |
|                                              [Trim v]  [Close 2]            |
|   (o) Jordan    1 of 1    Keeps its earlier exit rules: no max loss         |
|                 [Use current settings]       [Trim v]  [Close 1]            |
+-----------------------------------------------------------------------------+
```

When buys from one Caller that copy exits have a different trim %, the position says which one applies, before any trim comes: "Avery's trims sell 50% of all 8. Your buy from 10:02 was saved with 25%." The server works that out with the same function that sizes the trims.

**While a buy is still filling, the position says so:** "3 held. 6 more still waiting at $2.45." It counts only what has filled, and an update that sells changes only the first number. A buy with nothing filled is not a position yet. It is under My trades as "sent, not filled", and an update changes nothing there. After the Caller's own trim the line about the rest goes away, and My trades says "filled 4 of 10, rest cancelled". **Close says what else it does, before the click:** "Close 3. Also cancels the 6 still waiting." It names other Callers' buys too: "Close 2. Also cancels Jordan's 2 still waiting." What Jordan's buy has already filled stays. The same line stands under Close in [Exits to check](#dashboard-exits-to-check). The Trim button cancels nothing.

### Dashboard, My trades

```text
| Caller      | Contract            | Side | Qty | Ours   | Theirs       | Live   | Time  | Outcome          |
|-------------|---------------------|------|-----|--------|--------------|--------|-------|------------------|
| (o) Avery   | NVDA $150 call 1/15 | BUY  | 2   | $2.45  | $2.45        | -      | 10:42 | Reject / Approve |
| (o) Jordan  | SPY $600 put 12/30  | SELL | 3   | $1.10  | -            | -      | 10:31 | filled @ $1.10   |
| (o) Avery   | AMD $140 call 1/8   | BUY  | 1   | $1.90  | $1.88  +1.1% | +12.4% | 09:51 | filled @ $1.90   |
```

### Phone

```text
+----------------------------------+   +----------------------------------+
| Alpaca Paper v               (J) |   | What happened                [x] |
| Dashboard Activity Callers Se… > |   | NVDA $150 call 1/15              |
|                                  |   |                                  |
| Activity                         |   | (needs approval)                 |
| [Following v]  [Ticker, Caller…] |   | Buy 2, limit $2.45, about $490.  |
| [All 5] [Trades 1] [Needs 2] … > |   |                                  |
| +------------------------------+ |   | [ Approve ]          [ Reject ]  |
| | Time   Caller     Side  Co…> | |   |                                  |
| | 10:42  (o) Avery  BUY   NVD… | |   | The message                      |
| | 10:31  (o) Jordan SELL  SPY… | |   | (o) Avery                  10:42 |
| | 10:12  (o) Riley  BUY   TSL… | |   | "NVDA 1/15 150C 2.45"            |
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
| `ActivityDetailDrawer` | `components/activity/ActivityDetailDrawer.tsx` | PR #29. Gains the link to the Caller's settings, and the Exits to check block on a notice |
| `ActivityStateBadge`, `ReasonBadge` | `components/activity/ActivityBadges.tsx` | PR #29. `ReasonBadge` gains the link to the setting |
| `activityModel` | `components/activity/activityModel.ts` | PR #29: group, state and explanation, as pure functions |
| `FeedStatus` | `components/activity/FeedStatus.tsx` | new |
| `CallerScopeSelect` | `components/callers/CallerScopeSelect.tsx` | PR #29: "Whose activity" |
| `CallerDirectory`, `CallerCard` | `components/callers/CallerDirectory.tsx` | PR #29: cards, draft, Save bar. Gains the checkbox and settings line |
| `FollowingSummary` | `components/callers/FollowingSummary.tsx` | PR #29: count, Select all, Clear all |
| `CallerAvatar` | `components/callers/CallerAvatar.tsx` | PR #29 |
| `CallerSettingsDrawer` | `components/callers/CallerSettingsDrawer.tsx` | new: one Caller or several |
| `BehaviorFields` | `components/settings/BehaviorFields.tsx` | new: the entry amount, exit, close, risky and filter fields taken out of `SettingsForm`, so Settings and the drawer cannot drift apart |
| `CopySettings` | `components/settings/CopySettings.tsx` | new: compare, tick, review, apply |
| `AccountMenu` | `components/AccountMenu.tsx` | existing. Gains each broker's status and the number waiting on it |
| `BrokerStatusStrip` | `components/BrokerStatusStrip.tsx` | new: which brokers are trading, in the header of every page |
| `BrokersSection` | `components/settings/BrokersSection.tsx` | new: connect, disconnect, show, trading on or off |
| `PhoneNumberSection` | `components/settings/PhoneNumberSection.tsx` | new, with the SMS work: enter, replace or remove the number |
| `ConnectDialog` | `components/ConnectDialog.tsx` | existing. One panel for both brokers. Robinhood's page opens in a window in place of the new tab, and the form for Alpaca paper keys is already there |
| `BrokerCallback` | `components/BrokerCallback.tsx` | new, with live Alpaca: the page Alpaca returns to. It hands over the code and closes |
| `SavedRulesDialog` | `components/settings/SavedRulesDialog.tsx` | new: the positions an exit change does not reach |
| `ExitsToCheck` | `components/ExitsToCheck.tsx` | new: the flagged messages with their positions and buttons, on the Dashboard and in the drawer |
| `ProfitPanel` | `components/ProfitPanel.tsx` | new: closed and open profit per broker, and the list of what is not counted |
| `PositionActions` | `components/PositionActions.tsx` | new: Close and Trim, per purchase |
| `TradesTable`, `TradeRow` | `components/TradesTable.tsx` | existing. A row keeps its approval buttons and expands to its details. A sell shows no Caller price |
| `CalloutResultsPanel` | `components/CalloutResultsPanel.tsx` | new: the P&L from callouts, per Caller, with their callouts and the open ones. It takes the layout of `KpiGrid`, `PeriodToggle`, `PositionCard` and `ClosedRow` |
| All of `components/recaps/` and `components/performance/`, and the rest of `components/book/` | | deleted once the [parts still needed](#what-must-keep-working-without-the-book) have moved |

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
| `pending_approval`, [another entry](#another-entry-in-a-contract-you-hold) in a contract still held (`repeat_entry`) | Needs attention | needs approval | "You already hold 2 from Avery. Buy 1 more, limit $2.45, $245?" When the first buy is [not found](#a-buy-that-shows-up-late): "Your first buy hasn't shown up, but it may still go through. You could end up with both." |
| A sale the broker has no trace of, still `sending` (`not_found_at` is set, `resend_declined_at` is not) | Needs attention | needs approval | "This sale doesn't seem to have gone through. Send it again?" |
| A buy we are looking for, when the broker shows [an order that could be it](#a-buy-that-shows-up-late) | Needs attention | check this | "We found an order that could be this buy. Is this ours?" |
| Newest message of an open [notice](#exits-to-check) | Needs attention | check this | "Jordan has 2 open SPY trades. Which one is this exit for?" |
| An order the broker could not settle (`needs_review_at` is set), except a buy we are still looking for | Needs attention | check this | "We couldn't confirm this order with Robinhood. Look for it in the Robinhood app. It still counts as working." |
| `sending`: saved, the broker's answer not known yet | Trades | sending | "Sent to Robinhood, no answer yet" |
| A [buy the broker has no trace of](#a-buy-that-shows-up-late), still `sending` (`not_found_at` is set) | Trades | not found | "This buy doesn't seem to have gone through. We're still watching for it." |
| The same, found with something filled | Trades | the order's state | "Found at 10:04: this buy went through after all. Your exits now apply." The time is `foundLateAt`, when we found it on our clock, not when it filled |
| The same, found with nothing filled | Did not trade | the broker's state | "This buy reached the broker after all, but nothing was bought." |
| The same, never found before the contract expired | Did not trade | never arrived | "This buy never reached the broker." |
| A copied [trim](#how-much-a-trim-sells) | as for any sale | the order's state | The usual text, with "Avery trimmed. You sell 25% of the 6 you have left." or "Close or trim update 3 on this trade: 25% of the 6 you have left." |
| A trim whose share is under one contract | Other | update | "Too small to trim: half a contract is kept for the next one." |
| A trim when one contract is left | Other | update | "Not trimmed: this is the last one you hold from Avery. It stays until Avery is fully out or one of your own exits sells it." |
| An update that sold something while [the buy was still filling](#how-much-a-trim-sells) | as for any sale | the order's state | "Close or trim update 1 on this trade: 25% of the 4 filled so far." |
| An update when only one contract had filled | Other | update | "Not trimmed: you held 1 from Avery then, and a trim never sells the last one." |
| An update when nothing had filled | Other | update | "Nothing to trim: your buy hadn't filled yet. This update didn't change it." |
| An update whose sale the [broker refused](#how-much-a-trim-sells) | Did not trade | refused | "Robinhood refused this trim: " and the broker's reason, then "It won't be tried again. The next update trims as usual." |
| An update that [found no buyer](#exits-while-a-buy-is-still-open) at its lowest price within 10 seconds | Did not trade | not sold | "Not sold: your own buy at $2.45 is still open, so we asked at least $2.50, and nobody paid that. The next update trims as usual." With a part sold it stays under Trades: "Sold 1 of 2 at $2.50 or more. Nobody took the rest, so you still hold it." |
| The Caller's own trim, which cancelled the rest of a buy | as for any trim | as for any trim | "Avery trimmed, so the rest of your buy was cancelled. You sell 25% of the 4 that filled." With nothing filled: "Avery trimmed before your buy filled, so it was cancelled." The cancel doesn't wait, even if the sale waits for approval. If the broker refuses the sale because the buy is still open: "Robinhood refused this while your buy was open. We'll try again when the buy has ended." |
| A trim when [buys keep different exit rules](#when-buys-keep-different-exit-rules) | as for any trim | as for any trim | Own exits on some: "Sold 1 of 4 at 25%. Your other 4 follow your own exits." On the last one that copies: "Not trimmed: this is the last one that copies Avery's exits. Your other 4 follow your own exits." A different trim %: "Sold 4 of 8 at 50%, the trim % of your newest buy." |
| `not_callout`: a "Sold X of Y" card with the same X as before | Other | update | "Already counted: the Caller sold nothing new." |
| `submitted`, no fill yet | Trades | the order's state | "Order sent, not filled" |
| `submitted`, part or fully filled | Trades | the order's state | "Filled 1 of 3 @ $1.10". While the rest can still fill: "Filled 1 of 3 @ $1.10. 2 still waiting at $1.12." |
| Order ended with nothing filled | Did not trade | the broker's state | "Order cancelled, nothing filled" |
| A buy that we cancelled at the broker, for [an exit](#exits-while-a-buy-is-still-open) or another reason (`cancelledFor`), and that ended with something unfilled | Did not trade, or Trades with a part filled | cancelled, or the order's state | What filled, then why: "Cancelled because your max loss sold this contract.", "Cancelled because you pressed Close.", "Cancelled because your stop sold.", "Cancelled because Avery sold or trimmed.", "Cancelled because you unfollowed Avery.", "Cancelled because trading was turned off.", "Cancelled because it reached the broker too late." When the exit closed another Caller's purchase (`purchaseId`), it says so: "Cancelled because your stop sold your trade from Jordan in this contract." If everything filled after all, no reason is shown |
| What the Caller's Sell [has not sold after two minutes](#late-exits) | Needs attention | needs approval | "Avery sold this at 10:02, and 2 of yours are still unsold. Sell them?" One row for each purchase |
| `execution_failed` | Did not trade | failed | the reason |
| Skipped: the callout gave no price and the account skips those (`no_stated_price`) | Did not trade | skipped | Badge "No price", then "Riley gave no price." |
| `pending_approval`, a buy with [no price from the Caller or the broker](#callouts-with-no-price) | Needs attention | needs approval | "Riley gave no price, and the broker has no live price yet. You can approve once it has one." |
| Skipped: no price, and no live price to buy at (`no_quote`), on an account that trades at once | Did not trade | skipped | Badge "No live price", then "Riley gave no price, and the broker has no live price." |
| Skipped: a risky callout, and the account skips those (`risky_blocked`) | Did not trade | skipped | Badge "Risky", then "This call is labelled High Risk. You skip risky callouts." For a marked Caller: "You marked Riley as risky." |
| Skipped: this broker has no entry amount (`entry_size_required`) | Did not trade | skipped | Badge "No entry amount", then "Alpaca Paper buys nothing until you set an entry amount." It wins over "Trading off", because it has to be fixed first |
| Skipped: one contract costs more than the risky limit (`risky_over_limit`) | Did not trade | skipped | Badge "Risky", then "1 contract costs $300. Your risky limit is $253." |
| Skipped: trading is off on this broker (`trading_off`) | Did not trade | skipped | Badge "Trading off", then "Trading is off on Alpaca Paper." |
| A waiting buy ended by an unfollow, the Caller's own sell, or turning trading off (`rejected` with code `unfollowed`, `caller_exited` or `trading_off`) | Did not trade | cancelled | "You unfollowed Riley before this was bought." |
| `risk_rejected`, any other code | Did not trade | skipped | reason badge, then the reason |
| `rejected` with no code | Did not trade | rejected by you | "You rejected this" |
| `rejected` with code `replaced` | Did not trade | replaced | "Replaced by a newer trim." |
| Callout, no outcome, Caller not followed | Did not trade | not traded | "You don't follow Theo" |
| Callout, no outcome, Caller followed, under 2 minutes old | All only | working | "Working on this callout." |
| The same, older | Did not trade | not traded | "Nothing was recorded for this account" |
| `missed`: a late Buy | Did not trade | missed | "Arrived too late to buy" |
| `failed`: an entry we cannot use (`unrecognized_entry`) | Did not trade | not traded | "Couldn't read this entry" |
| `failed`: an entry that doesn't name its feed (`missing_caller`) | Did not trade | not traded | "We don't know who called this." It has no Caller, so it shows only under Everyone |
| `failed`: an entry from a feed that was [renamed to a test name](#one-caller-several-feeds) (`renamed_to_test`), also a waiting buy that the rename stopped | Did not trade | not traded | "RelayDesk renamed this Caller's feed to a test name, so new buys from it are blocked. Exits for open trades still go through." |
| `failed`: a possible exit from a [feed we don't know yet](#exits-to-check) (`exit_unmatched`, no Caller) | Did not trade | not traded | "This may be an exit, but we don't know yet whose. Nothing was sold." It has no Caller, so it shows only under Everyone |
| `failed`: any other possible exit (`exit_unmatched`), where this account has no notice for it | Did not trade | not traded | "This looks like an exit, but we couldn't match it to a trade. Nothing was sold." |
| `not_callout`: a message about a position the Caller holds that is not an exit, such as an Average | Other | update | "An update on Avery's own position." |
| `failed`: anything else | Did not trade | not read | "Couldn't read this message" |
| `not_callout` | Other | not a callout | "No trade in this message." |

The first seven rows win over the rest, and a buy that is or was not found wins over the other rows for an order. The codes are the mapper's, on [PR #21](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/21).

- **An alert nobody could trade has one record, its verdict**, and no row per account. That covers a late Buy and everything that is `failed`. Activity takes the state and the text from there.
- When an entry gives no price, the "Caller $" column says "no price", never a dash or $0, whatever the account did with it. A dash means the message is not an entry: RelayDesk gives no price for an exit.
- **Sizes shown are always this account's own.** A count such as "100 shares" appears only inside the original message. It is not in the table, the order box or the API.
- **An order to check stays until the trader finds out what happened to it.** It can't be dismissed, because the order may exist and still holds its contracts. An exit that waits for that order is shown with it.
- **A Max Loss sale that was not sent on purpose is not shown as failed.** It has the code `never_sent`, because the contracts were already being sold. If Max Loss is still due, the next check sends it under the same id, and it is still one line.
- **Sending a sale again is the same sale**, under the same order id, as in PR #18. Its contracts stay taken while it waits. Reject says before the click: "This sends nothing, but the first order may still arrive. Until we know, only max loss can sell these contracts from here."
- **Needs attention also lists what has no alert of its own**: a notice opened by a [gap](#exits-to-check), a sale by the user's own rules that needs checking, a sale that makes up for a Caller's Sell after [a late buy](#a-buy-that-shows-up-late), a closing sale that is blocked by the user's own buy at the broker, a [Close that could not finish](#a-close-that-could-not-finish) because of one, a contract that Max Loss has no price for, and a broker that needs a new login. Activity has no row for these.
- **A blocked closing sale says what to do**, whichever exit it is: "Your max loss can't get out of NVDA $150 call 1/15 yet. A buy you placed at Robinhood yourself is in the way, and we never cancel those. Cancel it in the Robinhood app to free the sale." If a limit sale is waiting beside that buy, it adds: "Until then a sale at $2.50 or more is waiting." There is one item for each purchase, or for each contract with no recorded purchase, however often we try. It is there while the latest try has the code `blocked_by_user_buy`. That ends when the buy has ended and the market sale for the rest is saved, when nothing is left to sell, when a refused exit is no longer due, or when the market closes. The user and the operator are alerted once per purchase and trading day. My trades shows all tries as one line.
- **A Max Loss without a price is listed too**, after 2 minutes without one in market hours: "Robinhood has given no price for NVDA $150 call 1/15 since 10:02, so your max loss can't watch it." There is one item per contract, with Close beside each position in it: "Avery, 2 held" and "Jordan, 1 held". Close sells at the market price and needs no price from us. The item goes when a price is back, nothing is held any more, or Max Loss no longer watches the contract. No text message is sent.
- **If the broker needs a new login, the list shows that instead**, as one item: "Robinhood needs you to sign in again. Trading is stopped." with Reconnect. The items for missing prices stay hidden until the login works.
- A call that two followed Callers post has a row for each, and each is bought.
- A risky callout that was bought says so in the order box: "Risky: 1 instead of 2, to stay under $253."
- A buy that could not be checked says so in the order box, while it waits and afterwards: "Not checked: your broker gave no price."
- An order cancelled after a partial fill stays in Trades and shows the filled quantity.
- **The row of an update says how things stood when it came**, and doesn't change when more fills. What is still waiting is on the buy's own row, which follows the order. Its State stays "partly filled" after an update.
- "You don't follow" is judged against Following *now*. Following is not stored per alert, so the row must not claim to know what it was at the time.
- **Following scope includes Callers whose positions are still open.** Otherwise, unfollowing somebody would hide the exits still being copied from them.
- Neither the scope nor the search affects trading. The trade gate is on the server.
- With nobody followed and nothing held: "This account follows nobody yet. Choose who to copy on the Callers page."

### Callouts with no price

- **Skip** (default): nothing is bought, and the row says "No price". The badge links to the setting.
- **Buy at the live price:** the trader reads the live price just before ordering and sends a limit order. The limit is never more than the slippage above that price, so it is rounded down to the broker's price step. If the price has moved further, the order can stay unfilled.
- No live price means no order on an account that trades at once: "No live price". The same goes for a limit that would round down to below the live price, as in PR #18; the row then says "No price step fits within your 5% slippage."
- The size is worked out at that limit, so it stays within the user's percentages.
- **An account that asks first still asks when there is no live price.** The trade waits under Needs attention without a size or a limit, because both need the price. Approve stays off, and Reject works. While the trade is on screen, the page asks for the price again every 15 s. Once there is one, it shows the size and limit, and Approve turns on: "Buy 2, limit about $1.05. The final limit may differ slightly."
- **Approving one later sends the size the screen showed, and the server reads the live price again.** The limit can move with the price, within the user's slippage. It never buys more contracts than the screen showed, nor for more than the trade's `budgetUsd`. An approval without a size is refused. If there is no live price then, nothing is sent and the trade keeps waiting, with the reason beside the buttons. It uses the settings of that moment: if buying without a price has been turned off since, approving ends the trade as "No price".
- The drawer shows how the limit came about: "No price from Riley. Live price $1.00, limit $1.05."
- A callout that has a price, and every exit, is unaffected.

The setting is per account, so the verdict cannot refuse these alerts for everyone. The mapper on PR #21 passes them on as callouts marked `unpriced`, and each account then decides.

Names, as in PR #34:

| Name | Meaning |
| --- | --- |
| `buyUnpricedCallouts` | On or off, off by default. Off skips the callout |
| `slippagePct` | 0 to 10, 5 by default |
| `no_stated_price` | Skipped, because `buyUnpricedCallouts` is off, also on an account that asks first |
| `no_quote` | `buyUnpricedCallouts` is on, but there is no usable live price on an account that trades at once, or no price step within the slippage |

### Late exits

An exit is late when it is more than two minutes old. **It always asks first** (owner's decision, 2026-12-29): it is never sold on its own, and never recorded as `missed`. These are the rules of [PR #17](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/17) and [PR #18](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/18):

- Each account that copies exits and still holds something bought from that Caller, followed or not, gets **a sale waiting for approval**, even if its trades are otherwise immediate.
- It is under Needs attention, and says how late it is.
- **Approving reads the position and the price again.** It sells no more than is still open and held from that Caller, and does not reuse the Caller's old limit.
- **Approving a Sell first cancels that purchase's unfilled limit sales**, such as a target that has not filled, and [our open buys in that contract](#exits-while-a-buy-is-still-open), and is sized after that, as a Sell on time is. So the row counts those contracts in what it offers to sell. If a target fills before its cancel, that much less is sold. Approving a trim cancels nothing.
- With the broker disconnected the sale still waits, and says "Reconnect your broker first."
- It waits until the user acts or the position closes. When the position closes first, the row moves to Did not trade: "You no longer hold this."
- **What a Sell on time has not sold after two minutes becomes a waiting sale too**, whatever the reason, such as a refusal or no buyer. There is one for each purchase. Contracts in a sale without an answer stay taken until that is settled.
- **Stock at Robinhood whose fill we can't read gets no waiting sale**, because the database refuses a sale from an unknown fill. A notice under [Exits to check](#exits-to-check) asks the user to use Close: "Avery sold. We can't tell how many of these shares came from that trade, so we sold nothing." Close sells what the account holds of the stock and our other purchases don't. The trader saves this notice itself, because the message was understood and its verdict is not `failed`. Until stock orders at Robinhood are allowed, Close is greyed out and the notice says "Sell it in the Robinhood app."
- With own exits, or nothing held from that Caller, nothing is sold, the same as for an exit on time.
- **An exit that needs the user's answer is also sent as a text message**, if the user has [entered a phone number](#settings-phone-number). As in PR #18, that is any sale for a Caller's exit that starts waiting, late or not, any sale that seems never to have reached the broker and waits for approval, the user's own exits included, and a new notice under [Exits to check](#exits-to-check). A notice opened only because of a [gap](#exits-to-check) sends none. It is built later with the SMS work, which also sets its text. Until then only the dashboard shows it.

### A buy that shows up late

Sometimes the broker has no trace of a buy we sent. It can still show up, minutes or days later. These are PR #18's rules (owner's decision, 2026-12-29):

- **It is never sent again**, and it can't be approved or dismissed. The trader keeps looking until the order turns up or the contract has expired. Until then the row says "not found".
- **It counts as held for [another entry](#another-entry-in-a-contract-you-hold)** in the same contract from the same feed. That entry waits for approval and warns that both could go through.
- **Usually the trader recognizes the order by our id.** When the broker doesn't return that id, the user is asked:

```text
+------------------------------------------------------------+
| What happened                                          [x] |
| NVDA $150 call 1/15                                        |
|                                                            |
| (check this)                                               |
| We found an order that could be this buy. Is this ours?    |
|                                                            |
|   10:04   Buy 2, limit $2.45     Filled 2 @ $2.41          |
|                                                            |
| [Yes, it's ours]   [No]                                    |
|                                                            |
| Until you answer, only your account's max loss covers it.  |
+------------------------------------------------------------+
```

- It shows the order's time, quantity and price. If several orders fit, each has its own Yes and No.
- **Yes** makes it an ordinary purchase from that Caller. **No** means this order isn't offered again, and the search goes on. The trader never cancels it, because it may be the user's own.
- On a paper account without a Max Loss, the last line says "Until you answer, nothing sells it."
- **Once it is found, its own exits and Max Loss apply.** What has not filled is cancelled if the callout is over two minutes old, the user has unfollowed the Caller, trading is off, or the Caller has sold since. A "Close or trim" update doesn't count as sold.
- **If the Caller sold in the meantime and the purchase copies exits, the user is asked:** "Riley has sold since. Sell yours?" That is a waiting sale of its own, handled like a [late exit](#late-exits). It comes only after the buy's order and the sales linked to it have ended, so that its size is right. A trim in the meantime is not made up for.

### Exits to check

An exit we can't match to one trade is never sold by itself and never dropped. It is **flagged** to every broker account that copies that Caller's exits and holds something the message could be about, whether or not the Caller is still followed. This is the one place to act on it: the block on the [Dashboard](#dashboard-exits-to-check), and the same block under Needs attention.

- **What flags one:** a message that looks like a trim or an exit, or an update, that [can't be matched](#exits-from-messages) (`exit_unmatched`); one that may be an exit but can't be read for sure, such as "might trim at 5"; and any other unreadable message that is not labelled an entry, except one about an open position in which the mapper finds no action (`management_message`), as in PR #18. On time or late makes no difference. An exit we can match never does; when late, it is a [waiting sale](#late-exits). So an alert is mapped before its age is checked.
- **A gap flags too.** When the worker could not read a period (`ingest_gaps`), exits in it were never seen. Such a notice may have no message, only the gap (`ingest_gap_id`): "We couldn't read RelayDesk from 10:02 to 10:31. Avery may have sold."
- **An exit from a feed we don't know yet has no Caller**, so nobody can be told at first. A feed gets its Caller from its first entry, and a message can come before that. The operator is alerted and nothing is sold. When the feed gets its Caller, a notice opens for each broker account that copies their exits and holds a purchase called before the exit, by the same rule for the ticker. The message is not judged again, so it never sells by itself.
- **Who gets the notice depends on the ticker.** If we can read one, only accounts that hold that ticker from that Caller and copy their exits. If we can't, every account that holds something from that Caller and copies their exits. Everyone else sees the message only in Activity.
- **It says why:** "Jordan has 2 open SPY trades", "The message names no ticker", or "This may be an exit."
- **When the message names a contract the Caller never called, the notice names both contracts:** "Riley sold XYZ $100 call 1/23. You hold XYZ $100 call 1/16." If the account holds several in that ticker, it lists them all. For a "Close or trim" update it doesn't say that the Caller sold, because the update is automatic: "An update names XYZ $100 call 1/23. You hold XYZ $100 call 1/16." We never pick the nearest contract ourselves. An entry posted after the message, or at the same moment, doesn't count as called.
- **It lists the positions it could be about**: those in the ticker the message names, or everything held from that Caller when no ticker could be read. Each has **Close** and **Trim**, with the rules of [Buttons on an open trade](#buttons-on-an-open-trade).
- **One open notice per account and Caller**, so a talkative Caller can't fill the page. It shows all messages since it opened, newest first. Only the first one is announced.
- **It closes** when the user sells from it, when the user presses "Nothing to sell", or when nothing it could be about is held any more. The next such message opens a new one.
- An ordinary update on a Caller's own position, and an Average, flag nothing.
- **It depends on the Caller.** Some name the contract nearly every time, others write in their own words. When more than half of a Caller's last 20 trims and exits were flagged, their card and drawer say so: "Most of Riley's exits can't be matched. You would have to act on them yourself."
- Notices are stored when the message is judged, never worked out while loading a page.

Until notices exist, PR #29's rule stays: every unreadable message is under Needs attention.

#### A Close that could not finish

When a buy the user placed at the broker [blocks a sale](#exits-while-a-buy-is-still-open), the Close button and a Sell the user approved stop trying when the market closes. The contracts are then still held, so an item stays under Exits to check. This is PR #18's rule.

- **It is read from `trades`, not from `missed_exit_notices`**, because a row there needs a Caller and a message or gap. The last sale has the code `close_not_finished`, and its `exit_reason` says which of the two it was:

| `exit_reason` | The item says |
| --- | --- |
| `manual` | "You pressed Close, but these are still held. A buy you placed at Robinhood yourself was in the way until the market closed. We stopped trying." |
| `caller` | "You approved Avery's Sell, but these are still held." The rest is the same |

- There is one item for each purchase, or for each contract with no recorded purchase, with **Close** beside it. It has no "Nothing to sell", because something is held.
- **It goes when the user presses Close again, or when nothing is held any more.** The code then becomes `was_blocked_by_user_buy`.
- **Nothing is sold by itself the next morning because of it.** A stop or Max Loss still sells when it is due.
- It counts under Needs attention and in the number in the header. It sends no text message, because the user was already alerted when the buy got in the way.

### Skip reasons that link to a setting

| Code | Links to |
| --- | --- |
| `cooldown_active`, `daily_cap_reached` | Limits and cooldowns |
| `daily_loss_limit` | Daily loss limit |
| `ticker_blocked`, `ticker_not_allowed` | Tickers |
| `risky_blocked`, `risky_over_limit` | Risky callouts |
| `trading_off` | Brokers |
| `max_loss_required`, `close_or_trim_required` | Exits |
| `outside_market_hours`, `low_confidence` | Filters |
| `no_stated_price`, `no_quote` | Callouts with no price |
| `insufficient_capital`, `entry_size_required` | Entry amount |
| `own_targets` | Exits |
| `broker_unavailable` | Broker connection |

When the value came from a Caller's own settings, the link opens that Caller's drawer instead of Settings. Other codes show their reason with no link.

## Following rules

### One Caller, several feeds

**Following somebody covers everything they post.** One person can post in up to three RelayDesk feeds: one with no label, one for High Risk and one for Speculative. Here they are one Caller, with one card, one Follow button and one set of settings.

- **Risk labels stay per callout.** A High Risk callout of a followed Caller is skipped unless the user [allows risky callouts](#risky-callouts), for everyone or for that Caller. So following the whole person does not turn on their risky calls.
- **Exits reach every feed.** All of a Caller's messages come through one of their feeds, whichever feed the entry was in. An exit therefore closes what was bought from that Caller in any of them.
- **Test feeds are left out.** A feed with "test" or "testing" as a word in its name when we first see it is one. Nothing from it is shown, bought or sold. It has no Caller, so it is never on the Callers page. The one in the capture repeats the real feed's calls seconds earlier.
- **A Caller's feed that RelayDesk later renames to a test name is the exception.** This is PR #18's default. The owner was told on 2026-12-29 and can still change it:
  - It keeps its Caller, so followers see its messages as before.
  - Its exits go on, also for what was bought from the Caller's other feeds.
  - Its new entries are not bought (`renamed_to_test`). A buy that waits can't be approved while the feed has that name, and says the same text. A buy already at the broker stays.
  - The Caller's other feeds buy as before. If the feed gets a normal name back, it buys again, but only new entries.
- **We assign feeds to Callers, not the user**, as PR #18 proposes. Feeds with the same name apart from the risk label are one Caller. Any other feed starts as a Caller of its own. The operator is told about each new feed, and can move it to another Caller or mark it as a test feed.
- **A new feed of a followed Caller is followed at once.** The [risky settings](#risky-callouts) still decide whether its risky calls are bought.

### Changing the list

- Following is per broker. The page always names the account it is changing.
- **Edits are a draft until "Save following".** "Discard" drops them. Trades use the new list from the next callout after the save.
- A failed save shows the error in the bar and keeps the draft.
- Following somebody never trades their earlier callouts.
- **When the list covers two feeds or more, the page says what a shared call does:** "If the same call is posted twice, by two Callers or by one Caller under two labels, you buy it twice." It is in the Save bar when a change takes the list from one feed to more, and stays under "Following 2 of 4 Callers" after that.
- "Select all" writes today's Callers by name, so a Caller added later still starts unfollowed.
- An empty list means nobody. The old `null`, "everyone, including Callers added later", does not exist in the new schema, so its handling in the client and `TradeSettingsSchema` goes.
- **Unfollowing means no new trades.** It also cancels that Caller's buys that wait for approval or have not filled; what already filled stays. Spec 0001 left them alone, which could still open a position after the unfollow. What happens to open positions depends on the exit choice, below. A Caller keeps their settings after an unfollow, and their card stays editable.

The bar says what will happen to open positions when an edit unfollows someone:

| When | Text |
| --- | --- |
| A buy is waiting or not filled | "1 waiting buy from Avery will be cancelled." |
| Copying their exits, or both | "You hold 1 position from Avery. Their trims and sells keep being copied until it closes." |
| Using own exits | "You hold 1 position from Avery. Your own targets, stops and max loss keep running on it." |

PR #29 warns that their trims and sells will no longer be copied. That describes the old gate, so the text changes together with the gate.

## Exits

Each account has a default, and each Caller can override it:

- **Copy their exits** (`exitMode: 'caller'`, today's default). The Caller's trims and sells are copied. The user's targets and close settings do not run.
- **Use my own exits** (`exitMode: 'ladder'`). The Caller's trims and sells are ignored, all of them. The user's trim targets and close settings decide.
- **Both, whichever comes first** (`exitMode: 'both'`). Everything in the two rows above runs.

**The first and the last need the [trim %](#how-much-a-trim-sells).**

**Max Loss runs with every choice, and is required for the last two.** Settings, a Caller's settings, a group edit and Copy settings all refuse to save own exits or both without one, and name the Caller concerned. That is checked on the merged result: an account's Max Loss cannot be turned off while a Caller with own exits relies on it. The trader checks again before buying (`max_loss_required`).

**On a live broker it is required for "Copy their exits" too.** Not every exit can be copied, and no trim sells the last contract, so without one nothing else might close the position. Trading can't be turned on without it, a save that removes it is refused while trading is on, and a buy that gets there anyway is refused as `max_loss_required`. On paper, copying exits works without one.

### Exits from messages

RelayDesk has no structured exit. A Caller's trims and exits are text messages, with no contract in any field, so the mapper reads them. Of 1,925 trim and exit messages in the capture, about 90% name one trade. **Fewer than that are copied**, because the mapper flags every message it doesn't fully understand: a wrong sale can't be undone. That hits Callers who write in their own words hardest. [PR #21](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/21) has the current counts.

**An exit is copied by itself in two cases:**

1. **It names the full contract**, and that Caller has called it: symbol, call or put, strike and expiration. In the capture, 86%.
2. **It names the ticker, and that Caller has one open trade in it.** Whatever else it names must fit that trade. In the capture, 4%.

- **"One open trade" counts the Caller's trades, not the user's**, in all their feeds. If Jordan has two open SPY trades and this account copied one, the message could be about the other, so it is flagged.
- A Caller's trade is open from their entry until the contract expires or a message closes it. If they never post the close, it keeps counting as open. That can flag an exit, never sell the wrong one.
- **Every other exit is [flagged](#exits-to-check)** and sells nothing. We never guess from the newest trade: in the capture that was the right one less than half of the time.
- **How much:** "sold all", "fully out" and "sold 10 of 10" close the position. Every other trim sells the user's [trim %](#how-much-a-trim-sells).
- **An exit never sells what was called after it.** It reaches only purchases whose entry was posted before it. So an update posted before its entry, or at the same moment, sells nothing from it, even if it is read later. Later updates trim as usual.
- **A ticker alone is also flagged when a trade could exist that we can't see**, for example after a gap, or after an entry in that ticker that we couldn't read, that didn't name its feed, or that was blocked because its feed was renamed to a test name. Those three count until the operator has checked them. PR #18 lists all cases.
- **A close posted twice sells once.** Automatic cards often post the last trim and the close seconds apart, and the second finds nothing left.
- A matched exit then follows every rule for a Trim or Sell in this file: [late ones](#late-exits) wait, and so do all of them on a broker that asks first.

### How much a trim sells

**Each trim sells the user's own percentage, `closeOrTrimPct`, of what is left.** It covers two kinds of messages:

- **A Caller's own trim**, such as "sold 2 of 10" or "trimming here". The number they state never sets how much the user sells. It only shows [whether they sold something new](#sold-x-of-y-is-a-running-total).
- **A "Close or trim" update**, such as "+25%, close or trim". It is automatic: the Caller has not sold anything. In the capture there are nearly as many of them as real trims and exits, 1,707 against 1,925, and one contract got 53. "Close" in this wording never closes the position.

**All buys of the same contract from one Caller, on one broker, count together.** That is the **position** in this section. Contracts bought from another Caller, on another broker, or in a purchase that uses own exits are not part of it.

**Every new trim sells again.** What is left is what the position still holds, without contracts another sale is already selling. So trims get smaller.

**One contract in total stays**, not one per buy, until "fully out" or "sold all", or until one of the user's own exits, Max Loss or Close sells it. A trim never sells the last one, whatever the %.

However many buys it took, at 25%:

| After this many trims | 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 10 held | 10 | 8 | 6 | 4 | 3 | 3 | 2 | 1 | 1 |
| 8 held, such as 4 and 4 | 8 | 6 | 5 | 4 | 3 | 2 | 1 | 1 | 1 |
| 4 held | 4 | 3 | 3 | 2 | 1 | 1 | 1 | 1 | 1 |
| 2 held | 2 | 2 | 1 | 1 | 1 | 1 | 1 | 1 | 1 |
| 1 held | 1 | 1 | 1 | 1 | 1 | 1 | 1 | 1 | 1 |

Two buys of one contract each, at 50%: the first trim sells the older one and keeps the newer. Later trims sell nothing.

**The oldest buy is sold first**, then the next, so the contract that stays is from the newest. With 4 and 4 at 25%, the first three trims sell only from the older 4, and the last contract is one of the newer 4. A trim is one sale, also when it takes from several buys. If it fills only partly, the oldest buy's contracts count as sold first.

- **The part of a contract that can't be sold is kept for the position's next trim**, as with targets. That is why 10 become 4 after three trims: 2.5, then 2 and the half kept, then 1.5 and the half kept. If it would take the last contract, it is dropped. There is one such part per position, and once nothing is left, a new buy starts without one.
- **A user who holds one contract in total gets nothing from trims.** The setting says so.
- **A buy called after the trim is not counted in it.** What fills after a trim gets no second sale for that message. It joins what is left, and the next trim counts it.
- **While a buy is still filling, the two kinds differ** (owner's decision, 2026-12-29):

| When it comes | A "Close or trim" update | The Caller's own trim |
| --- | --- | --- |
| Part of the buy has filled | Sells the % of what has filled. The rest keeps waiting at its price limit | Cancels the rest, then sells the % of what filled |
| None of it has filled | Nothing happens to it | Cancels it |

  Either way the % counts everything filled in the position, older buys included, and one filled contract stays. A buy that waits for approval is not touched by an update. "Fully out" always cancels the rest.
- **If the broker refuses the sale of an update, that update is over**, as in PR #18. It isn't tried again, because a later try could sell at a very different price. Its contracts count as left, so the next update counts them. Activity shows the refusal and the broker's reason. A refused sale of the Caller's own trim is over too, unless it was refused because our buy was still open: that one is tried again when the buy has ended.
- **The % has no starting value and is required before exits are copied**, for "Copy their exits" and "Both". Without it:
  - trading can't be turned on, and a save that would copy exits without one is refused while trading is on or a position is open;
  - a buy that gets there anyway is refused as `close_or_trim_required`;
  - a trim that comes anyway is flagged. "Fully out" needs no %, and still closes.
- **The setting says what it does, before it is saved:** that it covers both kinds, that the Caller's number is not used, that up to 53 updates were seen for one trade, that each trim sells again, that all buys of a contract from one Caller count together, that one contract in total stays, and what each kind does to a buy that is still filling.
- It is above 0 and at most 100. It belongs to the exit rules, so a Caller can have their own, a copy includes it, and a purchase can keep an earlier one. Then [the newest buy decides](#when-buys-keep-different-exit-rules).
- A trim is matched like any other exit. One we can't match is flagged.
- **The same message never trims twice.** Each trim saves one record per message and position (`caller_trims`), also when it sold nothing.
- **A position has at most one waiting sale from copied trims**, both kinds together, on a broker that asks first, when they are late, and while the market is closed. **A newer trim that also has to wait** replaces it and asks for both shares, worked out one after the other: at 25% of 10, first 2, then 4. One that can sell at once does so and leaves the waiting sale alone; on approval that one is cut to what is left. Otherwise one trade could put dozens of rows under Needs attention.
  - The old row moves to Did not trade: "Replaced by a newer trim." (`rejected`, code `replaced`).
  - Approving works it out again from what is left, with the % each trim was saved with (`share_pct`). It can become fewer, never more than the user saw. No trim in it counts contracts that filled after that trim came. If 4 of 8 had filled at the first update and all 8 at the second, 25% asks for 1 and then 1 of the 7 left, so 2.
  - An update that finds nothing filled starts no waiting sale and changes none. Approving a row that was just replaced is refused, and the drawer shows the new number.
  - Rejecting drops all of its trims, and the kept part stays as it was. A "fully out" ends it, and so does a position with one contract left.
- With own exits, trims are ignored, like all of the Caller's exits.

#### Exits while a buy is still open

A buy can be partly filled when an exit comes. These are PR #18's rules, and "our buy" means one this trader placed:

| What sells | What happens to our open buys |
| --- | --- |
| A "Close or trim" update, a target, the Trim button | Nothing. They stay open |
| The Caller's own trim | What is left of that purchase's buy is cancelled |
| **Any exit that closes the purchase**: the Caller's Sell, every stop, the time and end-of-day closes, the Close button, Max Loss | **Every buy of ours in that contract is cancelled first, from any Caller**, because any of them can block the sale |

That a Caller's Sell cancels their own buys is the owner's decision. The rest of the last row is a default. So the user is told where it matters: in [Settings](#settings-exits-and-close-settings), beside the Close button, and on the cancelled buy.

- **Only the cancelling covers every Caller.** The exit sells only the contracts of its own purchase. What another Caller's buy has filled stays, with its own exits.
- **With nothing to sell, other Callers' buys are left alone.** A Sell then cancels only that Caller's own buys.
- **If a buy of ours still works after the cancel**, the exit sells beside it with the limit sale below, keeps cancelling, and tries a market sale once both have ended.
- **A sale beside a buy that stays open is a limit sale**, one price step above the highest limit of our open buys in that contract. Alpaca refuses a market sale there; for Robinhood that is not known yet. The sale still gets the market's price when buyers pay more.
- **What it hasn't sold after 10 seconds is cancelled** and counts as left again. That update is then over, and the next one counts those contracts.

**A buy the user placed at the broker is never cancelled**, by any exit. One that [may be ours](#a-buy-that-shows-up-late) counts as the user's until they say it is. It can stay open all day, so an exit that closes a purchase doesn't give up:

- **It sells with a limit one price step above that buy.** This sale is not cancelled after 10 seconds. When the buy has ended, what is left goes out as a market sale.
- **If the broker refuses, it tries again at every check**, about every 15 seconds:

| The exit | It keeps trying |
| --- | --- |
| Max Loss | While the loss is over the limit |
| A stop, the time and end-of-day closes | While it is still due |
| The Close button, a Sell the user approved | Until the contracts are sold or the market closes that day. If any are left then, that is under [Exits to check](#a-close-that-could-not-finish) |
| A Caller's Sell | Until it is two minutes old. Then its limit sale is cancelled, and the rest becomes a [waiting sale](#late-exits) |

- **A limit sale that a stop or Max Loss has already placed stays when the price recovers.** The exit has triggered, so the user wants out. Only new tries after a refusal need it to be still due.
- **Closing exits leave each other's limit sale beside the user's buy alone**, Max Loss too. Otherwise a stop and a Sell would keep cancelling each other's.
- **The next session starts afresh.** Nothing is sold in it only because the exit was blocked the day before. An exit that is still due then sells as usual.
- A trim or a target sells beside the buy with the 10-second limit sale. A refused trim is over; a target fires again at the next check.
- [Needs attention](#activity-rules) lists the blocked sale and says what to do.

#### When buys keep different exit rules

Two buys of one contract can follow different rules, for example after [Copy settings](#positions-already-open-on-the-destination). These are PR #18's rules:

| The buys | What a trim does | Example |
| --- | --- | --- |
| One copies the Caller's exits, the other uses own exits | Only the buys that copy count toward the %, and only they are sold. The contract that stays is one of theirs | 4 and 4 at 25%: sells 1 of 4 |
| Both copy, with a different trim % | **The newest buy sets the %** for the whole position: the newest one the trim reaches, that copies exits and still has contracts or may still fill. A buy marked ["not found"](#a-buy-that-shows-up-late) sets nothing until it is found | 4 saved at 25% and a newer 4 at 50%: sells 4 of 8, all from the older buy |

- **Only the trim % is shared.** Targets, stops and Max Loss follow each buy's own rules, and a "fully out" closes every buy that copies exits.
- **So a new buy can change how an older one is trimmed**, although the older one keeps its earlier rules. The [open position](#dashboard-open-position) and the [copy review](#positions-already-open-on-the-destination) both say so.
- When the newest buy closes first, for example at its own target, the next newest sets the %.
- **A buy the trim doesn't reach sets nothing.** A trim handled late leaves out a buy called after it, so neither its contracts nor its % count.

#### "Sold X of Y" is a running total

X is everything the Caller has sold of that trade so far, not the latest sale. PR #18 found this in the capture and sets the rule. Each card is compared with the highest X and Y so far, for that Caller and contract, since the trade opened:

| The card | What happens |
| --- | --- |
| X equals Y, such as "sold 10 of 10" | The position is closed |
| X is higher | One trim, also when X rose by several sales at once |
| X is the same, also when Y grew | Nothing. Activity says "Already counted: the Caller sold nothing new." |
| X or Y went down, or X is above Y | [Flagged](#exits-to-check) |

A card posted before one that was already judged trims nothing. A trim without numbers, such as "trimming here", always trims, and so does each new update.

### Both, whichever comes first

Every exit runs, and each sells its own share of what is there when its turn comes. The first to act takes its contracts; the next one is sized from what is left.

Bought 10, own targets of 25% at +25, +50, +75 and +100%:

| What happens | We sell | Left |
| --- | --- | --- |
| Price reaches +25% | 2, a quarter of the 10 bought. The odd half is carried to the next target | 8 |
| The Caller trims, and the user's trim % is 50 | 4, half of the 8 left | 4 |
| Price reaches +50% | 3 | 1 |
| Price reaches +75% | 1. The target asks for 2, but 1 is left | 0 |

- A target's share is of what was bought, as today. A Caller's trim is of what is left in the position, and never takes its last contract. A target can.
- So when a target and a trim both react to one rise, both sell. That gets out sooner, never later.
- Any stop, Max Loss, the time or end-of-day close, or the Caller's Sell closes all that is left.

## Close settings

The user's own, all off at first. They run with own exits and with both, per purchase, like targets. "Entry" is the average price the purchase filled at. "Highest price" is the highest the trader saw since then.

| Setting | What it does | Field |
| --- | --- | --- |
| Breakeven stop | Once the chosen target is reached, sells all that is left if the price falls back to entry | `breakevenAfterTarget`: 1 to 8 |
| Progressive stop | Each target reached moves the stop up: to entry after the first, then to the target before the one just reached | `progressiveStop` |
| Trailing stop | Sells all that is left when the price falls this far below the highest price | `trailingStopPct`: above 0, below 100. `trailingStart`: `entry` or `last_target` |
| Time stop | Sells all that is left after so many minutes, or at a time of day, New York time. With both, the earlier one | `timeStopMinutes`; `timeStopAtMinute`, minutes after midnight |
| End-of-day close | Sells contracts that expire today, so many minutes before the market closes | `endOfDayCloseMinutes`: 5 to 390 |
| Close and Trim buttons | See [Buttons on an open trade](#buttons-on-an-open-trade) | none; always there |

- **A target is reached when the price gets there**, even if its share rounds to no contract. Otherwise one contract would never get a breakeven stop.
- "From the last target" needs targets under 100% in total. Otherwise nothing is left to trail, and the form says so.
- A time stop that falls while the market is closed sells at the next open. One at a time of day counts from the day of the buy, or the next trading day if bought later than that.
- End-of-day starts at 40 minutes when turned on, 3:20 PM on a normal day. RelayDesk's pages name times from 3:20 PM, for Robinhood, to 3:43 PM. It counts from the real close, so half days need a market calendar; today's code knows neither those nor holidays.
- RelayDesk can also tighten a trailing stop in steps. That is left for later.

### Several stops at once

**There is one stop per purchase: the highest of Max Loss, breakeven, progressive and trailing.** It moves up on its own, never down; only the user can lower it. If Max Loss is not the highest, it still watches its own lower level, and takes over if the other stop's sale gets stuck.

Bought at $2.00, Max Loss 30%, targets at +25, +50 and +75%, breakeven after target 1, progressive on, trailing 20% from the start:

| Highest price so far | Max Loss | Breakeven | Progressive | Trailing | The stop |
| --- | --- | --- | --- | --- | --- |
| $2.00 | $1.40 | - | - | $1.60 | $1.60 |
| $2.50, target 1 | $1.40 | $2.00 | $2.00 | $2.00 | $2.00 |
| $3.00, target 2 | $1.40 | $2.00 | $2.50 | $2.40 | $2.50 |
| $3.50, target 3 | $1.40 | $2.00 | $3.00 | $2.80 | $3.00 |

### Max Loss in dollars

**A dollar limit counts purchases together** when they are of the same contract, from the same Caller, under the same exit rules, on one broker account. Otherwise two purchases could lose twice the limit. When their open contracts are down by the limit together, all of them are sold, one sale per purchase. For the table above it is turned into the one price at which that happens.

- A percentage is judged per purchase, against its own entry.
- Purchases under different rules are counted apart. After a [copy](#positions-already-open-on-the-destination), what was already open and what is bought later can therefore each lose the limit.
- Two Callers in one contract are counted apart, and so are two brokers.
- The help text under the setting says: "In dollars, this counts everything you hold of one contract from one Caller together, on this broker."

### When several could sell at once

These are the rules of [PR #18](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/18), "When several exits fire at once", applied to each exit here:

1. **The first exit to reserve the contracts sells them.** The next is sized from what is left. With nothing left, it sends nothing, and a button says "Already being sold."
2. **One check sends at most one sale per purchase**, from one price. If several exits are due, the one that sells the most goes out, so closing beats trimming. Targets passed since the last check count as one exit and go out as one sale.
3. **One trigger gives one sale.** Each target is a trigger of its own, named after its gain, such as `target-50`.
4. **An exit that closes the purchase takes contracts back from an unfilled limit sale**, such as a target that has not filled. That covers every stop, the time and end-of-day closes, the Caller's Sell, on time or approved later, and the Close button. A target, a Caller's trim and the Trim button never cancel another sale. It leaves alone only another exit's limit sale beside a buy the user placed. An exit that closes the purchase also cancels [our open buys in that contract](#exits-while-a-buy-is-still-open).
5. **A market sale already working is left to finish.**
6. **Max Loss waits for none of this** and can take over from any other sale. It runs in a check of its own, so an error in the other exits can't stop it. It cancels [the same buys](#exits-while-a-buy-is-still-open) as any closing exit, but waits at most 5 seconds for them, not 10.
7. **Nothing rests at the broker as a stop order.** The trader watches the price.

When several exits would sell the same amount, one reason is recorded, the first that applies: the user's button, Max Loss, end of day, time, the stop, the Caller's Sell, a target. The stop is named after the setting that put it there.

Further:

- The user's own rules never wait for approval, even on an account that asks first, except to [send a sale again](#activity-rules) that the broker has no trace of. Copied exits on such an account do.
- They keep running with trading off, after an unfollow, and after the daily loss limit.
- Time and end-of-day closes need no price. The other stops do nothing while the broker has none.
- All stops sell at the market price, in regular hours only, checked about every 15 seconds. The price can jump past a stop, above all overnight. Targets keep their limit orders.
- The highest price is kept for every open purchase from its fill, whatever is turned on, and is saved before a stop is worked out from it. A restart can't loosen a stop, and a setting turned on later does not start from nothing.

### Buttons on an open trade

- **Close** sells all that is left of a purchase. **Trim** offers 25%, 50%, 75% or a number, rounded down but at least 1.
- One confirmation names the broker, PAPER or LIVE, the quantity and the price now. It does not wait for approval; the click is the approval.
- They work with every exit choice, with trading off, and after an unfollow. For a position with no recorded purchase, they sell only what is free of it: what the account holds, less what our purchases still hold, less what working sales could still sell, less our own saved sales that have no answer yet. Each sale is subtracted once. Without the last one, the button could sell another Caller's contracts.
- **For such a position, what is read first matters**, so the trader follows PR #18's fixed order. A buy that fills in between can only make the sale too small. The rest stays on screen, and the user can press again.
- If another sale of the same contracts turns up just before a button's sale goes out, such as Max Loss, the button sends nothing and says "Already being sold."
- They sell only while the market is open. Otherwise: "The market is closed."
- A second click, or the same click sent twice, sells once: each carries an id that is stored with the sale.
- A trade closed this way ignores the Caller's later exits, like any closed trade.

### Order to build them

Max Loss as a requirement and "both" come with the trading rules, before any account is connected. Then, each usable on its own:

1. **Close and Trim buttons.** A way out that depends on no rule. They need only PR #18's reservation.
2. **End-of-day close.** An option left to expire can lose everything. It needs no price, only the calendar.
3. **Time stop.** The same clock.
4. **Breakeven.** The first that needs the highest price and "target reached".
5. **Trailing.** The same highest price.
6. **Progressive.** Breakeven, once per target.

All their columns go into the first migration, and the highest price is recorded from the first trade. A setting is not shown before it works.

## Entry amount

**One amount per broker: `entryPct`, a percentage of buying power.** It replaces Small, Medium and Full, for options and for stock. No captured entry has a size word, so three sizes had no use, and RelayDesk's entries are all options.

**It has no starting value, and until the user sets it that broker buys nothing.**

- The field starts empty. The form suggests no number, not even as gray text.
- **Trading can't be turned on without it**, on paper or live. It can be changed while trading is on, but not emptied. The server and the database both refuse it.
- If a buy still finds no amount, the trader sends nothing and records `entry_size_required`. It never falls back to a number of its own.
- **A Caller's own amount does not replace it.** The broker's amount has to be set first; a Caller's then applies to that Caller.
- Exits never need it. Max Loss, own exits and the buttons work without one.

**The page says so everywhere a user could be waiting for trades:**

| Where | What it says |
| --- | --- |
| Right after connecting a broker | "Next: set an entry amount", before choosing Callers, exits and Max Loss, and turning trading on |
| Settings, the broker's row | "Buys nothing until you set an entry amount", with a button |
| Settings, the field | "not set yet", and the note in the [picture](#settings-entry-amount) |
| Header of every page | "needs entry amount" in place of on or off |
| Dashboard, Activity and Callers, while that broker is shown | A banner with the same button |
| The trading switch | Stays off and opens the field |
| Activity | The badge "No entry amount" on each callout it skipped |

**How many contracts:** the amount divided by the price limit of one contract, rounded down, but at least 1. A trade is skipped when a single contract costs more than `maxSingleContractPct` (5% of buying power at first). So one contract can cost more than the entry amount, and the form says so.

## Repeated callouts

These are the rules of PR #18, "The same contract again". They go by **feed**, not by Caller, because one Caller can have [several](#one-caller-several-feeds).

### The same call from two feeds

**Each one is bought**, whether the feeds belong to two Callers or to one. They are two purchases. Each Caller's exits close only what was bought from that Caller, so if both came from one Caller, an exit covers both.

- The user is told on the Callers page as soon as they follow two feeds, as under [Following rules](#following-rules), and in the list shown when trading is turned on.
- **The cooldown must not stop it.** Today it blocks a ticker for 5 minutes after any order, whoever called it, so by default the second buy would be skipped. It must leave out a contract that this broker still holds. It still applies to other contracts of the ticker, and to a contract no longer held.
- Nothing limits the two together, except a [dollar Max Loss](#max-loss-in-dollars) when they come from one Caller. The entry amount and the risky limit apply to each, and both count toward the trades per day.

### Another entry in a contract you hold

**A buy waits for approval when this broker still holds the same contract from the same feed**, even on a broker that otherwise buys at once. RelayDesk doesn't say whether such an entry is an Average, a repeat or a new trade, so the user decides.

- "The same contract" means the same symbol, call or put, strike and expiration.
- "Still holds" includes a buy that may still fill: being sent, not filled yet, with a fill we don't know, or [not found](#a-buy-that-shows-up-late), however many days ago. The same contract from another feed doesn't count.
- It goes to Needs attention with the code `repeat_entry`, and says how many are held. Nothing is bought without a click.
- The other checks for buys run first and can still skip it, except the cooldown, as above.
- It has the size of any other entry. Once approved it is a purchase of its own, with its own targets and stops. A [dollar limit](#max-loss-in-dollars) counts the two together.

## Risky callouts

**Off by default.** With `allowRiskyTrades` off, a risky callout is skipped and the row says why. It can't be turned on without a limit: the most one risky trade may cost, as % of the account (`riskyMaxPct`), in dollars (`riskyMaxUsd`), or both.

### What counts as risky

A callout is risky when either is true:

- **RelayDesk labels it "High Risk" or "Speculative".** The label is the end of the feed's name, matched as whole words, ignoring upper and lower case. No field on the entry says it. An entry whose feed has no name isn't risky but untradable (`missing_caller`): it belongs to no Caller, and nobody buys it, whatever they allow.
- **The user marked its Caller as risky** (`alwaysRisky`, per broker and Caller).

The mapper sets `isRisky` and keeps the label in `riskLabel`, once for everybody. Marking a Caller is per broker, so the trader adds that for each account.

**The labels are common.** Of the captured entries that name a contract, about 40% are High Risk and about 8% Speculative. With the switch off, nearly half of those entries are skipped. The setting therefore says what it covers, and every skipped row names the label. A user can allow risky callouts for one Caller only.

Not used: **a contract that expires the same day**, because that alone does not make a call risky. Nor **another message near the alert** that says "lotto", which may be about another trade.

### How much is bought

An option can lose all it cost, so the limit applies to the whole cost, not to a stop:

1. Work out the user's normal number of contracts, as for any callout.
2. Work out how many fit in the risky limit: the limit divided by the price limit of one contract, rounded down. With % and $ both set, the lower one counts.
3. Buy the smaller number. If not even one fits, nothing is bought (`risky_over_limit`). An ordinary buy rounds up to one contract; a risky one never does.

With $25,310 in the account and a 1% limit, the most one may cost is $253. A contract at $2.45 costs $245: an entry amount of 2% ($506) would buy 2, and this buys 1. At $3.00 it costs $300, and nothing is bought.

- **% of the account** means its total value. If the broker doesn't report one, buying power is used. The form shows the limit in dollars.
- The limit is per trade. Fees are not counted.
- On approval, the limit is checked again. The number can go down, never up.
- Everything else still applies: Max Loss, exits, the daily limits, and [callouts with no price](#callouts-with-no-price).
- Exits never look at risk. A trade that was bought can always be sold.

This replaces `allowLottoTrades`, `optionsLottoPct` and `lotto_blocked`. A lotto was the same idea with its own size and no limit on cost, and two switches for one thing would contradict each other.

## Which exits reach whom

### What the Following gate must do

| Caller | They post | Copy their exits, or both | Use my own exits |
| --- | --- | --- | --- |
| Followed | Buy | risk checks, then trade | same |
| Anyone | Average | nothing; an Average is never copied | nothing |
| Followed | Trim, Sell | sells from that Caller's positions | ignored, recorded as `own_targets` |
| Anyone | Sell, while our buy is waiting or not filled | the buy is cancelled | **the buy is cancelled**; nothing filled is sold |
| Followed | Trim, while our buy is not fully filled | [the rest is cancelled](#how-much-a-trim-sells), then the trim sells from what filled | ignored |
| Followed | "Close or trim" update | the same as their trim, but a buy that is still filling goes on | ignored |
| Unfollowed, position still open | Buy | nothing | nothing |
| Unfollowed, position still open | Trim, Sell, update | **sells from that Caller's positions only** | ignored |
| Unfollowed, nothing open | anything | nothing, no record | nothing, no record |

Today the gate in `runForAccount` ([`server/src/trader/pipeline/index.ts`](../../server/src/trader/pipeline/index.ts)) returns before it looks at the Action, so every row for an unfollowed Caller is "nothing". [PR #23](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/23) has the same table for the new version.

### What exists, compared with RelayDesk

RelayDesk's side comes from its public docs, in `TRADING-FLOWS.md` on [PR #12](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/12). It has not been checked against the signed-in app.

| RelayDesk | Here today | Gap |
| --- | --- | --- |
| Signal-managed: the signal's exits close the trade | `exitMode: 'caller'` | Stops when the Caller is unfollowed |
| Auto-managed: price targets close the trade | `exitMode: 'ladder'`, options only | A Caller's full close is still copied |
| Merged: whichever comes first | None | Missing; becomes "both" |
| Up to 4 targets, as % gain or $ per contract | Up to 8, % gain only | No $ targets |
| Close % of **what remains**, or a number of contracts; must total 100% | % of the **original** position; total not checked | Different meaning for the same numbers |
| Presets: Quick profits, Balanced, Let it run | One default: 25% at +25, +50, +75 and +100% | No presets |
| Stop loss, % or $ **per contract**, in every mode | Max Loss, % or $ **per position**, off by default, stocks and options | Different $ meaning; ours stays, see [Max Loss in dollars](#max-loss-in-dollars) |
| Stop to breakeven after the first target | None | Missing |
| Progressive stop | None | Missing |
| Trailing stop | None | Missing |
| Time stop | None | Missing |
| End-of-day close for expiring contracts | None | Missing |
| On an open trade: take next target, reduce, breakeven, close | None; positions are read-only | Missing |
| Exits run outside entry hours and after the daily loss cap | Run after the daily loss limit. Own targets and Max Loss run in regular hours only | Partly |
| Settings per bot | Per account only | Missing per Caller |

Two lines in PR #12's comparison are out of date. The daily loss limit exists (`maxDailyLossPct`, `maxDailyLossUsd`; blocks entries only). No resting broker stop is placed today, because `brokerStops.enabled` is `false`.

The missing rows are designed under [Close settings](#close-settings).

Already right, and must stay so: a copied exit sells only what was bought from that Caller, and own targets and Max Loss keep running after an unfollow.

### What must change

Needed for the decisions above:

1. **The gate reads the Action.** For an unfollowed Caller it stops buys, and lets a trim or sell through only when their exits are copied and an open position came from them.
2. **No whole-position fallback for an unfollowed Caller.** When `lotsForExit` finds no recorded purchase in the contract, it sizes the exit from everything the account holds. For an unfollowed Caller that must sell nothing. PR #23 drops the fallback for everyone.
3. **Store what is still open, and check it with the broker before selling.** "Until those close" is asked on every exit, for every account, and today the answer means reading the account's whole trade history. See [Open purchases](#open-purchases). A Max Loss close, or a sale in the broker's app, does not mark the purchase as sold in our records, so the last word before a sale is the broker's position, as `heldByLot` does for own targets.
4. **Own exits must ignore everything the Caller posts.** Today only option trims are ignored. A full close still sells the rest. One thing stays: their Sell cancels a buy that has not filled, because the Caller is already out.
5. **Notices** for [exits to check](#exits-to-check).
6. **Positions the new trader did not buy.** Its database starts empty, so whatever an account already holds, stock or option, has no recorded purchase and no Caller. No Caller's exit may sell it, followed or not, and own targets do not reach it. It has only Max Loss. The Callers page counts recorded purchases only, so it does not show these.
7. **Per-Caller settings on the server.** There is no storage for them. One function must merge account and Caller settings, and the pipeline, the target sweep, Max Loss and the broker-stop code must all use it. It keeps applying to an unfollowed Caller until their positions close. Storage is one row per account and Caller (`caller_settings`), holding only the fields that are set. A fan-out loads the settings of all its accounts in one query, not one per account.
8. **Max Loss per Caller.** It judges a whole broker position at one average price and sells all of it. If two Callers called the same contract, a stop for one would sell both. It has to work per purchase, with [a dollar limit shared](#max-loss-in-dollars) by purchases of the same contract and Caller, and record which ones it sold. Positions with no Caller keep the account's Max Loss.
9. **Entry rules must not block copied exits.** The ticker lists, minimum confidence and regular-hours filter also apply to sells today, so any of them can leave a position open. They must apply to buys only. An exit that arrives while the market is closed cannot be filled, so it becomes a waiting sale. Age also blocks them: today's code records an exit handled more than 120 s after it was posted as `missed`. It has to become a [waiting sale](#late-exits) instead.
10. **Two texts in Settings.** Exits says a Caller's full close still closes the rest, which change 4 makes false. Max loss says a stop rests at the broker, which is already false.
11. **Exits have to be read from messages.** The mapper on PR #21 tells a trim, an exit, an update and an ordinary message apart. What is missing is matching the first three to one of the Caller's open trades, as under [Exits from messages](#exits-from-messages). Today's parser reads "close or trim" as a plain sell.
12. **Entry size from the user's settings only.** Today a share or contract count in the message replaces the user's percentage, and a dollar amount lowers it. Neither may count for an entry. This is about buying; how much [a Caller's trim](#how-much-a-trim-sells) sells is a separate rule. [PR #35](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/35) does this.
13. **Callouts with no price.** Today they go out as market orders. They need the [setting](#callouts-with-no-price) and the slippage limit. The code on `relaydesk` skips one without a live price also on an account that asks first; it has to wait there instead, saved with `quantity` and `limitPrice` null, `limitFromQuote` true and `budgetUsd` set. `requoteHeldBuy` in `unpricedBuy.ts` caps by the saved quantity, which is then null, so it has to cap by the size sent with the approval. The test in `unpricedBuy.test.ts` that expects a skip changes with them. The mapper on PR #21 passes them on.
14. **Rules per broker**, and [Copy settings](#copy-settings): see [What must change for this](#what-must-change-for-this). Exit rules are then looked up in this order: the purchase's own, the Caller's, the broker's.
15. **"Both" and the [close settings](#close-settings)**: the user's own exits are judged together, once per purchase, plus the highest price and a market calendar. **Max Loss keeps a check of its own**, as today, so that a failure in the others can't stop it.
16. **[Risky callouts](#risky-callouts)** in place of the lotto settings, sized by their whole cost. Today a trade whose budget is under one contract still buys one; a risky one must not.
17. **The [trading switch](#trading-on-and-off)**, checked before every buy.
18. **A fill time for a buy that filled in part and then ended.** The time stop counts from `order_payload.filledAt`. The fill monitor (`fills.ts`) sets it only once a buy has filled completely, so such a position would never get its time stop. It has to be set when the order ends with anything filled.
19. **One [entry amount](#entry-amount)** in place of Small, Medium and Full, with no default, and no buy without it.
20. **[Another entry](#another-entry-in-a-contract-you-hold) in a contract still held** from the same feed waits for approval. Today an account set to immediate buys it.
21. **The cooldown leaves out a contract still held**, so that [the same call from two feeds](#the-same-call-from-two-feeds) is bought from each.
22. **[Following a whole Caller](#one-caller-several-feeds).** Feeds are grouped into Callers by name, each with its risk label and whether it is a test feed. The operator can correct the grouping.
23. **The [trim %](#how-much-a-trim-sells)** for every copied trim, with no default, no copied exits without it, and one contract per position that no trim sells. Today a trim sells the share the Caller states, or half.
24. **The simulated book and recaps go.** Today the pipeline and startup call both, and their tables don't exist in the new database. Switch them off first, move the [parts still needed](#what-must-keep-working-without-the-book), then delete the rest.
25. **An entry whose feed has no name goes to no Caller.** It is `failed` with the code `missing_caller`, nobody buys it, and the operator is alerted. The mapper on PR #21 does this; the trader has to save the verdict and send the alert.
26. **Expirations are recorded.** Nothing does that today: an expired contract is only left out of the checks. The broker adapter needs a new read for it, which can answer "this broker doesn't report it". See [How each case counts](#how-each-case-counts).
27. **A sale's fill is saved with its real price and time.** `filledAt` is set today only when an order filled completely, and to the time we noticed. A sale that filled in part needs it too, with the broker's time where it gives one. Every adapter gives only a real fill price, or none. The Robinhood reader takes the order's `price` when there is none, which must stop.
28. **A buy that was found late stays recognizable.** `not_found_at` is cleared once it is found, so the trader also saves `foundLateAt` in `order_payload`: the time on our clock when we found it, not when it filled. Without it, "This buy went through after all" can't be shown after a reload. The orders that could be a buy are kept in memory from the trader's last check, about 15 seconds apart, and pushed to the account when they change.
29. **Exits deal with buys that are still open**, by the [rules above](#exits-while-a-buy-is-still-open): what each exit cancels, a limit sale beside a buy that stays open, and how long a blocked exit keeps trying. The trader never cancels an order it didn't place. What a Sell has not sold after two minutes becomes a waiting sale for each purchase.
30. **A buy that we cancelled at the broker keeps the reason**, as `cancelledFor` in its `order_payload`, saved before the cancel is sent: `{ reason, purchaseId }`. `reason` is an `exit_reason` such as `max_loss` or `manual`, or `caller_exited`, `unfollowed`, `trading_off` or `found_late`. `purchaseId` is the purchase that is being closed, empty if there is none. The first reason stays. Max Loss never waits to save it. Without it the row can only say "Order cancelled". It is shown only if the buy ended with something unfilled. Later broker answers are added to `order_payload` and must not remove it. They never overwrite `quantity` or `limitPrice` either, and both stay on an `execution_failed` buy, or the fill of a buy that is found later can't be saved. A closing sale blocked by the user's own buy has the code `blocked_by_user_buy`, so that Needs attention can list and count it, and `close_not_finished` when Close or an approved Sell [stops at the close](#a-close-that-could-not-finish).
31. **Callouts and their steps are saved** for [Caller results](#caller-results), in the same transaction as the verdict, unclear exits included. They must never delay or decide a trade. If saving them fails, the verdict is kept with `results_failed_at` set, and they are tried again later from the raw message, which is not deleted before that. The mapper also has to return the prices it skips today: the price of each sale, the average of everything sold, the entry on a "sold all" card, and a new average. A price it can't read leaves that field empty and never changes the verdict.
32. **Closing prices are read per user**, every evening and once after a broker is connected. Prices of open callouts are read with the viewer's own login only.
33. **The saved capture fills in the past**, into the callout tables only, never into the trader's queue: an old exit there could sell something a user holds. It goes straight into the private database, never into this repository.
34. **Prices come from the account's own broker only**, by [Whose prices are used](#whose-prices-are-used). Today the check of a new entry asks the first connected login that answers, whoever it belongs to, and uses that answer for everyone. Own targets would do the same on a broker that doesn't price options. A buy that could not be checked keeps a mark, `isUnchecked: true` in its `order_payload`, absent on every other trade, or the row can't say so after a reload. A contract that Max Loss has no price for is saved in `missing_prices`. All of this changes together with connecting your own Alpaca or Robinhood.

## Rules per broker

Every connected broker has its own full set of rules: Following, per-Caller settings, entry amount, exits and close settings, limits, risky callouts, and the no-price choice with its slippage. Nothing is shared between two brokers of one login.

### What the code does today

Most of this is already there:

- `accounts` holds one row per connected broker, and `accounts.user_id` ties several rows to one login. The settings and `followed_caller_ids` are columns on that row.
- `runForAccount`, the target sweep, Max Loss and the broker stops each read the settings of the account they work on. Daily limits and cooldowns count that account's trades only.
- `AccountMenu` chooses which broker the screens show. Every connected broker trades, shown or not.
- Disconnecting and reconnecting keeps the rules.

### What must change for this

1. **Users connect their own Alpaca, paper or live.** Today Alpaca is reached with one key that belongs to the deployment, only a paper account can be added, it can be limited to one owner's email, and a live key is refused. Each account gets its own login and its own client: on paper the [keys the user enters](#connecting-a-broker), later on live a sign-in at Alpaca. An account without usable keys of its own shows as not connected, and never falls back to the deployment's key, which goes. On `relaydesk` the form for paper keys and its route exist.
2. **Connecting a broker must not copy rules by itself.** `ensureAlpacaPaperAccount` copies every setting of the account on screen into the new one, Following and automatic buying included, and says nothing. A new broker must start with the defaults: trading off, no entry amount, ask before trading, follow nobody. The user is then offered "Copy settings".
3. **Per-Caller settings belong to a broker and a Caller**, never to a login and a Caller.
4. **Trades waiting on the other broker must be visible.** The live stream and Needs attention cover only the broker on screen, so a late exit on another could wait unseen. The account menu shows each broker's status and the number waiting on it, and its button shows a dot when another one has any.
5. **Say which broker.** Following, Settings, the review step and every Approve button name it, with PAPER or LIVE.

If two brokers follow the same Caller, both buy, each by its own rules. No limit spans the two.

A user can have one Robinhood account, as today, and any number of Alpaca accounts, for example one paper and one live.

### Connecting a broker

**Everything happens in one popup of ours, [Connect a broker](#connect-a-broker).** Alpaca paper is connected with keys entered there. Robinhood's own page opens in a window beside it, because it can't be shown inside our page: it sends `X-Frame-Options: SAMEORIGIN`, and Chrome refused to show it in a frame.

| | Robinhood | Alpaca paper | Alpaca live, later |
| --- | --- | --- | --- |
| How | Robinhood's page, as today | The user enters the API key ID and the secret key of their paper account | Alpaca's page (Alpaca Connect, OAuth). It blocks framing too, so it opens in a window |
| Finishing | As today: the window ends on an address that doesn't load. The user copies it and clicks back on the dashboard, which reads it from the clipboard, or they paste it | The server reads the account with the keys, and answers at once | The window returns to our own page, which finishes and closes it |
| What we store | Its login, encrypted | Both keys, encrypted | A token, encrypted |
| Paper or live | Live | Paper. The keys are only ever sent to Alpaca's paper address, so live keys are refused | Live, confirmed by Alpaca |
| Asked for | As today | Nothing more: the keys cover trading and market data | Trading, and market data (`data`), which Alpaca lists as a permission of its own. [Closing prices](#closing-prices) need it |

**Alpaca paper keys:**

- Both fields hide what is typed, and the browser is told not to remember it. They are emptied after connecting and when the popup closes.
- **The keys never come back out**: no route returns them, no screen shows them again, and no log or error message contains them.
- **The account the keys belong to decides what is connected.** If the user has already connected that paper account, its keys are replaced and its settings stay. Otherwise it becomes a new broker, with the defaults.
- Keys that Alpaca refuses change nothing. The form stays open and says "Alpaca refused these keys. Use the keys of your paper account."
- If saved keys stop working, the broker needs a new login, like any other, and the user enters new ones.

**What the panel shows:**

| State | Panel |
| --- | --- |
| Waiting, with a broker's window open | "Waiting for you in the Robinhood window." Open again, Open in a tab instead, Cancel |
| Popup blocked | "Your browser blocked the window." with "Open in a tab instead" as the main button |
| Finishing | "Finishing the connection." |
| Connected | The label and PAPER or LIVE. For a new broker also "Trading is off." A reconnect leaves the switch as it was |
| Failed | The reason and "Try again": you declined, it took too long, the broker is not available, this is a different account, or the login check failed |
| Needs reconnect | "Robinhood needs you to sign in again. Trading is stopped." For Alpaca paper: "Your Alpaca paper keys no longer work. Enter new ones. Trading is stopped." |
| Robinhood on a paper-only deployment | "Robinhood can't be connected here yet." |

- **"Open in a tab instead" is always there** while waiting, as a normal link. The steps are the same in a tab.
- A closed broker window is a hint, not a failure. The panel keeps waiting and offers "Open again".
- The dashboard can't read the clipboard while Robinhood's window is in front. So the text says "Copy its whole address, then click back here."
- **Nothing is connected until the server has checked the login.** An abandoned first login leaves no broker behind. A failed or abandoned reconnect leaves a working connection as it was.
- **The broker says which account it is, and whether it is paper or live.** The user's choice is never enough, because `paper_only` lets a paper account trade. A reconnect of Robinhood to a different account is refused.
- **Disconnect** asks first and names the open positions, because nothing can sell them afterwards. It deletes the login and cancels logins in progress. Settings, trades and saved [closing prices](#closing-prices) stay. If we can't end the access at the broker, the panel says how to do it there. For Alpaca paper that means deleting the keys in the Alpaca dashboard.

**Security.** All but the last point are about a broker's own page:

- `state` is random, stored only as a hash, valid for 10 minutes and used once. It is tied to the login, the session, the broker, the account and the environment.
- **The session that started a login has to finish it.** Otherwise somebody could send a user a link that attaches that user's broker to another login.
- PKCE stays for Robinhood, and is used for live Alpaca if it accepts it. The client secret stays on the server.
- The return address is fixed in the server's settings, never taken from a request. A returned `iss` is checked.
- The broker's window is opened by the click itself, and loses its link to our page (`opener = null`) before it goes to the broker.
- Our return page sends the panel only `{ attemptId, status }`, over a channel that only our own origin can use. That makes the panel ask the server, which decides. The panel also asks every 2 s, so a lost message does no harm.
- The return page removes the code from the address bar at once. It is sent with `Cache-Control: no-store`, `Referrer-Policy: no-referrer` and `frame-ancestors 'none'`, and loads nothing from elsewhere.
- Codes, `state`, tokens, keys and full return addresses are never logged.

**Alpaca paper needs nothing from the owner first.** Before live Alpaca, he has to register the app with Alpaca, with the exact public address of the dashboard, and put its client id and secret in Railway. **Live for other people waits until Alpaca approves the app.**

### Trading on and off

Each broker has its own switch, `trading_enabled`, off when first connected. It works at once, without Save.

| | Trading on | Trading off |
| --- | --- | --- |
| New buys | by the broker's rules | none; the row says "Trading off" |
| Buys waiting for approval or not filled | as usual | cancelled. The confirmation lists them first |
| Copied exits, own exits, Max Loss | run | **run** |
| Waiting sales, Close and Trim | work | work |

- **Off stops buying, never selling.** A switch that also stopped the exits would leave positions with no protection.
- It is not the same as disconnecting. Without a login nothing can be sold either, so Disconnect warns when positions are open.
- **Which broker is shown never matters for trading.** The header of every page names each broker with PAPER or LIVE, and on, off, "needs login" or "needs entry amount". The word is always there, not only a color. On a phone it reads "2 trading" and opens the list.
- **It can't be turned on without an [entry amount](#entry-amount)**, or without the [trim %](#how-much-a-trim-sells) where exits are copied, for the broker or for any followed Caller. That holds on paper and live.
- Turning on shows the rules that will apply: who is followed, at once or after asking, the entry amount, exits and Max Loss. With two Callers or more it adds that a call they share is bought twice.

### Before trading live

**Live Alpaca and live Robinhood pass the same checks.** They run when trading is turned on, and again on every save, copy and approved buy while it is on. They never stop a sale:

1. The deployment allows live orders. Under `paper_only` and `read_only`, neither can.
2. The rules are complete: **every exit choice has a Max Loss**, "Copy their exits" included, for the broker and for every Caller with their own settings.
3. Exits read from messages have passed the test in PR #18's go-live gate. Until then own exits or both are required, with targets of 100% in total.
4. **Every open purchase has a Max Loss by the rules that apply to it**, its saved rules included. The account's settings alone do not prove that. The ones without are named, each with "Add max loss".
5. The user confirms that this broker account is not connected to the live trader, and that every position it had from there is closed. We can't check either.
6. That broker has passed the order tests in PR #18, for options.

A failed check is named with a link to what fixes it, and trading stays off. While trading is on, a save that would break a check is refused.

## Copy settings

A one-time copy from one of the login's brokers to another. There is no link afterwards.

### What can be copied

| Copied, if ticked | Never copied |
| --- | --- |
| Following, one Caller at a time | Broker login, connection state, label |
| Per-Caller settings, one setting at a time | Paper or live |
| Entry amount, limits, filters, tickers | Trading on or off |
| Exit choice with its targets and the trim %; Max Loss | Positions, trades, trades waiting for approval |
| Each close setting | Notices |
| Immediate or approval | What today's trades already used of the daily limits |
| `buyUnpricedCallouts` with `slippagePct` | |
| `allowRiskyTrades` with its limits; `alwaysRisky`, one Caller at a time | |

- **Settings that only make sense together are one tick:** exit choice with targets and the trim %, Max Loss % and $, daily loss % and $, `buyUnpricedCallouts` and `slippagePct`, `allowRiskyTrades` and its limits, the trailing % and where it starts, the two time stops.
- **A result that Settings would refuse can't be applied.** If the ticks would leave own exits or both without a Max Loss, on the broker or for one Caller, Review is blocked: "Own exits need a max loss. Tick Max loss too." The same goes for a live broker with trading on, whatever the exit choice: "A live broker needs a max loss." The server refuses it as well.
- **Per-Caller values are compared as they really apply.** "30% from broker" means the Caller has no value of their own. Copying from a Caller without one removes the destination's own value, so the destination's default applies. The "after" column always shows the result of the current ticks.
- **An entry amount that is not set can't be copied.** It is shown as "Not set", with no tick.
- Copying everything makes the rules the same, not the results. Buying power, prices and fills still differ.
- The destination may be disconnected. Its balance is then unknown, and the page says so.

### Warnings

**Changes that raise risk are marked RISK and start unticked.** All others start ticked. "Tick all" includes them. They are marked in every direction, and copying from paper to live adds the banner.

| Raises risk when the destination gets |
| --- |
| Immediate instead of approval |
| Max Loss or the daily loss limit off, or higher |
| A larger entry amount, or one where there was none, a higher single-contract limit, more trades a day or a shorter cooldown |
| A blocked ticker allowed, or a longer or empty list of allowed tickers |
| Trading outside regular hours, or a lower minimum confidence |
| `allowRiskyTrades` on, a higher risky limit, or a Caller no longer marked as risky |
| `buyUnpricedCallouts` on, or a higher `slippagePct` |
| One more Caller followed |
| A close setting off, a wider trailing stop, or one that acts later |
| One way out instead of both |
| A lower trim % |
| Own exits with targets below 100% and no close setting for the rest |

The last one is judged on the result of all ticks, not on one setting.

- **Fixed dollar amounts** are marked "$" and shown as a share of each broker's buying power when the two differ: "$500 = 2.0%" beside "$200 = 3.3%". The amount is never converted. Percentages show their dollars, because 5% of a larger account is a larger trade. The same goes for the fixed-dollar and contract sizes still to come.
- **A setting the destination's broker cannot carry out** is shown but cannot be ticked, with the reason. Each adapter lists the settings it does not support, and Settings greys out the same ones. Robinhood and Alpaca support all of today's settings, so both lists start empty.

### Positions already open on the destination

**They keep the exit rules they had.** The copy applies to purchases made after it.

Today the opposite would happen. Own targets and Max Loss read the settings again on every sweep, so a copy would act on open positions within seconds: a new 20% Max Loss would sell a position that is down 25%, a switch to own exits would sell one that is already up 50%, and a trailing stop one that has fallen from its high. Copying "Max Loss off" would leave an open position unprotected.

- When a copy changes the exit choice, targets, Max Loss or a close setting, each open purchase it would affect first stores the rules that apply to it now, in `trades.exit_rules`. That includes buys that are waiting for approval, being sent or not yet filled. Rules saved by an earlier copy stay as they are.
- **`exit_rules` is a complete set**: the exit choice, the trim %, targets, Max Loss and all close settings. Off is always written as `0`, or `false` for a switch, never null. Purchases share a [dollar limit](#max-loss-in-dollars) only when their saved rules are identical, so off must not be written in two ways.
- `exit_rules` wins over the Caller's and the broker's settings. When it is null, the normal case, it means "use the current settings", as today.
- Such a position says "Keeps its earlier exit rules", with **"Use current settings"**. That warns first when it would sell at once.
- **The trim % is the exception: a later buy can change it.** Trims follow [the newest buy](#when-buys-keep-different-exit-rules) of a contract from that Caller. When a new buy would copy exits with another trim % than an open purchase keeps, the review says so: "If you buy this again from Riley, the new trim % also applies to these 4."
- A Caller who is no longer followed after the copy is treated as after any unfollow: their waiting buys are cancelled, and their exits still close what was bought from them, if that purchase copies exits.
- **A position with no recorded purchase cannot keep old rules**, because there is no row to store them on. Only Max Loss applies to it. If the copied Max Loss would sell one at once, that change is marked RISK, starts unticked and names the position.
- Other trades waiting for approval keep their size and stay in the list. One thing still follows the copied settings: a waiting buy with no stated price reads `buyUnpricedCallouts` and `slippagePct` when it is approved, as after any edit. The review step says so when one is waiting.
- Limits count what the destination already did today, so a lower limit can stop its buying for the rest of the day.

### Positions left without a Max Loss

Keeping the old rules has a price: **if the destination had Max Loss off, "off" is what its open purchases keep.** They would stay unprotected after a 30% Max Loss is copied, while the settings page says 30%.

- **The review names every open position and waiting buy that will have no Max Loss after the copy**, whether or not Max Loss is ticked, and offers to add it to each.
- Adding writes the Max Loss that a new purchase from the same Caller would get, and changes nothing else in that purchase's saved rules. If the destination ends up with none, there is nothing to add, and the page says to tick Max loss first.
- The offers start unticked, because adding one can sell: "down 35%: sells it now." The button counts what is left: "Apply 4 changes, and leave 2 positions with no max loss."
- A position with no recorded purchase follows the broker's Max Loss. It is named only if that is off.
- On a live broker with trading on, leaving one without is refused, as in the [live check](#before-trading-live).
- The request lists each one as added or left. If another has appeared since, the server refuses and the page reloads.

### Later edits

**Saved rules ignore later edits, so an edit has to say so.** A user who tightens Max Loss while prices fall would otherwise believe those positions are covered.

- When a save changes Max Loss, targets, the trim %, a close setting or the exit choice, in Settings, for one Caller or for a group, it names every open purchase that keeps earlier rules and would not get the change. It offers to apply it to each, **in the same save**.
- Applying writes only the changed fields into that purchase's saved rules.
- A trim % applied to an older purchase does nothing while a newer buy in that position sets it. The offer says so.
- An offer starts ticked when the change is stricter and would not sell at once. Otherwise it starts unticked and says why: "sells now".
- The request lists each one as applied or left. The server answers 409 (`positions_keep_earlier_rules`) if one is missing from both lists, so a stale page can't skip the question.
- For all other open purchases an edit applies at once, as today. The save names any that it would sell at once.
- While any position keeps earlier rules, the Exits section says "2 positions keep earlier rules" with a link, and each one shows its own Max Loss, "none" included.

### Applying

- **All ticked changes or none**, in one transaction, including those in `caller_settings` and `exit_rules`.
- **Refused if either side changed** since the comparison: "Settings changed since you compared them. Look again." Each account has a `settings_version` that goes up with every change to its rules, per-Caller ones included. `accounts.updated_at` cannot do this, because refreshing a broker login changes it too. Turning trading on or off does not raise the version: it is a switch, not a rule, and is never copied.
- The browser sends which settings were ticked, never their values. The server reads the values from the source.
- Both accounts must belong to the login. Another login's account answers like one that does not exist.
- The trader reads `accounts`, `caller_settings` and the purchases with their `exit_rules` in one database snapshot, as PR #18 requires. An alert or a stop handled during a copy then uses all old or all new rules. Read separately, a new Max Loss could meet a purchase whose old rules were not saved yet, and sell it.
- **Locks, as in PR #18:** a copy, and every save of settings, locks the `accounts` row with `for no key update`, never `for update`, which would also hold up the record of a Max Loss sale. Every buy locks the same row with `for share` when it is saved. A copy locks both `accounts` rows, in id order, and then the destination's open, waiting and unfilled buys, in id order. It then either sees a new buy or finishes before it. Max Loss never takes that lock.
- **Every copy is recorded** in `settings_copies`: when, from, to, and each change with its old and new value. Settings shows "Copied from Alpaca Paper on Dec 29, 3 changes" with the list.

## Per-Caller settings

- Account settings are the default for every Caller. A Caller's settings are only the differences, merged on the server at trade time.
- Each field is either inherited or set. The form shows the account's value beside it, and Reset returns it to inherited.
- **Off is a value, not "inherit".** In account settings an empty Max Loss means off. In a Caller's settings empty means inherit, so off is stored as `0`. The close settings and the risky limits work the same way.
- Trim targets are overridden as a whole list, never level by level.
- A group edit changes only the fields the user touched, for the selected Callers, all or none. It never changes Following.
- The rules live above the broker adapters, so a setting works the same on every broker. If a broker cannot carry one out, its adapter says so and the setting is greyed out there.

| Setting | Per Caller |
| --- | --- |
| Entry amount, and the single-contract limit | Yes |
| Exit choice, trim targets, trim % (`closeOrTrimPct`), and close settings | Yes |
| Max Loss, % and $ | Yes |
| Cooldown | Yes |
| Risky callouts: allowed or not, and the limits | Yes |
| Treat every callout as risky (`alwaysRisky`) | Only per Caller |
| Trading on or off | No. It is the broker's switch |
| Trades per day, daily loss limit | No. They protect the whole account |
| Immediate or approval, tickers, minimum confidence, regular hours | No |
| Callouts with no price (`buyUnpricedCallouts`), slippage (`slippagePct`) | No |

The "No" rows are this spec's choice.

### Entry amounts, compared with RelayDesk

| RelayDesk | Here today |
| --- | --- |
| Fixed dollars per trade | None |
| Number of contracts | None as a setting |
| % of equity | % of **buying power**. Today one each for small, medium and full, picked by the Caller's size word. That becomes [one amount](#entry-amount) |
| Ignores any size in the signal | Today a count or dollar amount in the message is used. That stops (change 12) |

Copying RelayDesk's sizing means adding fixed dollars and contracts. The user then picks one way to size. The single-contract limit still applies.

## API

PR #29 works on today's routes. These replace them. The new version has one client and no older one to keep working, so there is no `v2` in the paths.

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/api/activity?scope=&cursor=` | One `ActivityPage`: 100 alerts, newest first |
| GET | `/api/attention` | Everything waiting for this account: `AttentionList` |
| POST | `/api/notices/:id/checked` | "Nothing to sell" |
| POST | `/api/trades/:id/order-match` | `{ brokerOrderId, isOurs }`: the answer to "Is this ours?". 409 when the buy was found in the meantime |
| GET | `/api/callers` | Roster for this account: `CallerSummary[]`. Same path as today, new shape |
| PUT | `/api/following` | `{ callerIds }`: the whole list, as Save sends it |
| PATCH | `/api/callers/behavior` | `{ callerIds, patch, settingsVersion, savedRules }`: one Caller or a group, all or none |
| PUT | `/api/settings` | Existing. Gains `settingsVersion` and `savedRules` |
| POST | `/api/broker-connections/:broker/start` | `{ environment, accountId }`, with an account for a reconnect. Returns a `ConnectAttempt` |
| POST | `/api/broker-connections/:broker/callback` | The address copied from Robinhood, or later the code and `state` from live Alpaca |
| POST | `/api/alpaca/connect` | Existing on `relaydesk`. `{ apiKey, apiSecret }` of a paper account. 403 when Alpaca refuses them |
| GET | `/api/broker-connections/attempts/:id` | The `ConnectAttempt`, asked every 2 s while the panel waits |
| POST | `/api/accounts/:id/disconnect` | Deletes the login and cancels logins in progress |
| PUT | `/api/accounts/:id/trading` | `{ isOn, isNotOnLiveTrader }`; 409 with `TradingBlocker[]` when the entry amount or the trim % is missing, or a [live check](#before-trading-live) fails |
| POST | `/api/positions/sell` | `SellRequest`: Close and Trim |
| GET | `/api/settings/copy?from=&to=` | `SettingsComparison` |
| POST | `/api/settings/copy` | `SettingsCopyRequest`; 409 `settings_changed` when either version moved |
| GET | `/api/trades/:id/live-limit` | For a waiting buy with no stated price: `{ quantity, limitPrice }` from the account's own broker, or null while there is no live price |
| POST | `/api/trades/:id/use-current-exits` | Clears `exit_rules` on one purchase |
| GET | `/api/trades?cursor=` | One page of `TradeItem`. Replaces `/api/decisions` |
| GET | `/api/profit?timeZone=` | `ProfitReport`: closed profit of every broker of the login. `timeZone` is a name such as `America/Los_Angeles`; 400 when it is not one |
| GET | `/api/profit/open?accountId=` | `Profit`: open profit of one broker, read from it now |
| GET | `/api/caller-results?period=` | `CallerResults`. `period` is `today`, `7d`, `30d` or `all`. Worked out for the signed-in user, and never cached between users |
| GET | `/api/caller-results/:callerId/callouts?period=&cursor=` | One page of `CalloutItem`, newest first |
| GET | `/api/caller-results/open?accountId=` | Open callouts with a price from the user's own brokers, at most every 15 s while the block is on screen |

The three `/api/broker-connections` routes replace `/api/broker/connect` and `/api/broker/callback`, and `/api/alpaca/connect` replaces `/api/alpaca/paper`, which adds the deployment's own account. All four belong to the login, not to the account on screen.

`/api/callouts` goes once Activity and the Dashboard feed read `/api/activity`. No page calls `/api/book` and `/api/recaps/performance` any more, and both are deleted with the book. Approve, reject, settings, portfolio and accounts keep their current routes; approve and reject take the id of the trade, because a waiting sale can have no alert of its own. Approving a buy with no stated price also sends `{ quantity }`, the size the screen showed. As today, the session names the user, and a write carries the account it was rendered for so a stale tab is refused. A copy names both accounts itself, and works whichever is on screen. `/api/accounts` gains `isTradingOn`, `needsEntryAmount` and the number waiting on each account.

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
    /** RelayDesk's own label. A Caller the user marked is not shown here, because that differs per account. */
    riskLabel: 'High Risk' | 'Speculative' | null
    /** True for an automatic "Close or trim" message. */
    isCloseOrTrim: boolean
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
  /** Every flagged message since it opened, newest first, at most 20. Empty when only a gap opened it. */
  alerts: Alert[]
  /** Why the newest one could not be matched, in words. */
  reason: string
  /** The contract the newest one names, when its Caller never called it. */
  namedContract: { ticker: string; option: OptionContract } | null
  gap: { startedAt: string; endedAt: string } | null
  messageCount: number
  openedAt: string
  /** The positions it could be about, held or maybe held, for Close and Trim. */
  held: {
    tradeId: string
    ticker: string
    option: OptionContract | null
    /** Null while the fill is not known. */
    quantity: number | null
  }[]
}

interface AttentionList {
  count: number
  /** Newest 100 of each. */
  approvals: ActivityItem[]
  notices: MissedExitNotice[]
  /** Waiting sales with no alert of their own, such as one that makes up for a Caller's Sell. */
  approvalsWithoutAlert: TradeItem[]
  /** Orders the broker could not settle. Some have no alert, such as a Max Loss sale. */
  ordersToCheck: TradeItem[]
  /** "Is this ours?": buys we are looking for, each with the orders that could be it. */
  buysToMatch: { trade: TradeItem; orders: PossibleOrder[] }[]
  /** Closing sales that a buy the user placed at the broker is blocking: the latest try for each purchase, or for each contract with no recorded purchase. */
  blockedSales: TradeItem[]
  /** Under Exits to check, beside `notices`: sales with the code `close_not_finished`. */
  unfinishedCloses: UnfinishedClose[]
  /** Contracts Max Loss can't watch, because the broker gives no price. Empty while needsSignIn is true. */
  missingPrices: MissingPrice[]
  /** The broker needs a new login. Counts as one. */
  needsSignIn: boolean
}

interface UnfinishedClose {
  /** The last sale of that purchase, or of the contract with no recorded purchase. */
  sale: TradeItem
  /** `manual`: the user pressed Close. `caller`: a Caller's Sell that the user approved. */
  exitReason: 'manual' | 'caller'
  /** What is still held. */
  quantity: number
}

interface MissingPrice {
  ticker: string
  option: OptionContract | null
  since: string
  /** Each position in this contract, for Close. The Caller is null when no purchase is recorded. */
  held: { tradeId: string | null; caller: Alert['caller'] | null; quantity: number }[]
}

interface PossibleOrder {
  brokerOrderId: string
  createdAt: string
  quantity: number
  filledQuantity: number
  limitPrice: number | null
  averageFillPrice: number | null
}

interface CallerSummary {
  id: string
  displayName: string
  avatarUrl: string | null
  lastSeenAt: string
  /** The risk labels among this Caller's feeds. Test feeds are left out. */
  riskLabels: ('High Risk' | 'Speculative')[]
  /** More than half of their last 20 trims and exits could not be matched. */
  areMostExitsFlagged: boolean
  isFollowed: boolean
  /** Positions copied from this Caller that are still open, followed or not. */
  openPositionCount: number
  /** Only what differs from the account; an absent field is inherited. */
  behavior: CallerBehavior
}

/** What one purchase is closed by. Also the shape of trades.exit_rules. 0 = off. */
interface ExitRules {
  exitMode: 'caller' | 'ladder' | 'both'
  trimLevels: { gainPct: number; portionPct: number }[]
  /** What each copied trim sells, in % of what is left: a Caller's own, or a "Close or trim" update. 0 only with exitMode 'ladder'. */
  closeOrTrimPct: number
  maxLossPct: number
  maxLossUsd: number
  breakevenAfterTarget: number
  progressiveStop: boolean
  trailingStopPct: number
  trailingStart: 'entry' | 'last_target'
  timeStopMinutes: number
  /** Minutes after midnight in New York. */
  timeStopAtMinute: number
  endOfDayCloseMinutes: number
}

type CallerBehavior = Partial<
  Pick<
    TradeSettings,
    'entryPct' | 'maxSingleContractPct' | 'cooldownSeconds' | 'allowRiskyTrades'
  > & ExitRules & { riskyMaxPct: number; riskyMaxUsd: number; alwaysRisky: boolean }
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

interface ProfitReport {
  /** Every broker with a trade made here, disconnected ones included. */
  accounts: {
    accountId: string
    isPaper: boolean
    closed: { today: Profit; thisWeek: Profit; allTime: Profit }
  }[]
  /** When "today" ends in the user's time zone, and the page loads this again. */
  nextDayAt: string
}

/** Before fees. */
interface Profit {
  /** What is known. Null when nothing is; 0 only when it really is zero. */
  usd: number | null
  /** The newest 20 trades left out of usd. */
  notCounted: NotCountedTrade[]
  notCountedCount: number
  /** For open profit: the time of the oldest price used, when one is not live. */
  pricesFrom: string | null
}

interface NotCountedTrade {
  tradeId: string
  ticker: string
  option: OptionContract | null
  quantity: number | null
  costUsd: number | null
  reason: 'no_buy_price' | 'no_sale_price' | 'no_sale_time' | 'no_answer' | 'no_live_price' | 'not_at_broker' | 'expired_not_known' | 'exercised'
}

interface CallerResults {
  /** The first New York day of the period that we have callouts for. */
  startsOn: string
  callers: CallerResult[]
  /** Rated Callers with a P&L only. Null when there is none. */
  total: { usdPerContract: number; costUsdPerContract: number } | null
  callersLeftOut: number
}

interface CallerResult {
  caller: { id: string; displayName: string; avatarUrl: string | null }
  /** The same for every user. Null for a rated Caller. */
  noRateReason: 'too_few_callouts' | 'rarely_posts_sales' | 'not_enough_detail' | null
  finishedCount: number
  withSalePostedCount: number
  notCountedCount: number
  /** Null without a rate, or with fewer than 10 counted callouts in the period. */
  won: { count: number; of: number; isAtLeast: boolean } | null
  asPostedCount: number
  expiredUnsoldCount: number
  /** Of those, how many this user has a closing price for, and from which brokers. */
  valuedCount: number
  valuedWith: string[]
  /** Null until 90% of the unsold callouts have a price. */
  figures: {
    averagePct: number
    medianPct: number
    bestPct: number
    /** One contract of each callout. */
    usdPerContract: number
    costUsdPerContract: number
  } | null
}

interface CalloutItem {
  id: string
  callerId: string
  ticker: string
  option: OptionContract
  riskLabel: 'High Risk' | 'Speculative' | null
  openedAt: string
  /** The New York day it closed or expired. */
  finishedOn: string | null
  entry: number | null
  exit: number | null
  returnPct: number | null
  /** The part of the position that was never sold, 0 to 1. */
  unsoldShare: number | null
  state: 'open' | 'posted' | 'calculated' | 'approximate' | 'result_tonight' | 'no_closing_price' | 'not_counted'
  notCountedReason: 'no_entry_price' | 'exit_without_price' | 'trim_amount_unknown' | 'average_unknown' | 'exit_unclear' | 'settlement_unclear' | 'gap_in_our_data' | null
  /** The closing price or live price behind it, for this user only. */
  price: { value: number; broker: string; at: string } | null
}

interface SettingsComparison {
  from: ComparedAccount
  to: ComparedAccount
  differences: SettingDifference[]
  sameCount: number
  /** Every open purchase and waiting buy on the destination. */
  purchases: PurchaseRules[]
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
  /** Purchases without a Max Loss after the copy. Each must be in one of the two lists. */
  addMaxLossTo: string[]
  leaveWithoutMaxLoss: string[]
}

interface PurchaseRules {
  tradeId: string
  caller: Alert['caller']
  ticker: string
  option: OptionContract | null
  quantity: number
  gainPct: number | null
  rules: ExitRules
  /** True when the rules are its own, saved by a copy. */
  keepsEarlierRules: boolean
}

/** Sent with an edit that changes exits. Each purchase that keeps earlier rules must be in one list. */
interface SavedRulesChoice {
  apply: string[]
  leave: string[]
}

interface ConnectAttempt {
  id: string
  broker: 'robinhood' | 'alpaca'
  environment: 'paper' | 'live'
  status: 'waiting' | 'finishing' | 'connected' | 'failed' | 'cancelled'
  /** The broker's page, for the window or the tab. */
  authUrl: string | null
  error: 'denied' | 'timed_out' | 'broker_unavailable' | 'wrong_account' | 'check_failed' | null
  /** Set once connected. */
  accountId: string | null
}

interface TradingBlocker {
  code: 'entry_size_required' | 'close_or_trim_required' | 'deployment' | 'max_loss_required' | 'exits_not_mapped' | 'live_trader' | 'broker_not_tested' | 'needs_login'
  callerId: string | null
  /** The open purchases without a Max Loss. */
  tradeIds: string[]
}

interface SellRequest {
  /** Made by the browser once per click, so a repeat sells nothing more. */
  requestId: string
  accountId: string
  /** A purchase, or a position with no recorded purchase. */
  target: { tradeId: string } | { ticker: string; option: OptionContract | null }
  quantity: number | 'all'
}
```

- These are **our** shapes. RelayDesk field names stop at the ingest worker, so a change on their side cannot break the UI.
- **Order is `listedAt` descending, then `id` descending**, and the cursor holds both. Two alerts in the same second are never skipped or repeated. An alert with no time of its own is listed by when we captured it, not at the very end where nobody would see it.
- `Decision` gains the kind `sending` and `needsReviewAt`.
- `raw` is never read for a list.
- `TradeItem` carries its Caller. Today the client joins trades to the last 100 callouts, so an older trade loses its Caller and shows a dash.
- **Settings must stop owning Following.** `PUT /api/settings` replaces every field. A Settings form opened before a save on the Callers page writes the old list back, and a save that leaves the list out sets it to nobody. The route must leave Following untouched. That ships with `PUT /api/following`, and only then does Settings lose its Callers section.

## Live updates and scale

The rule: **an open dashboard costs nothing in the database when an alert arrives.** An alert is read once and pushed. Work for one account happens only when something changed for that account.

The alternative is a change notice that makes every dashboard refetch its page and counts. That costs dashboards × alerts × trade history. The `book` event works that way today. It is switched off with the book, and Activity must not copy it.

### What is pushed

The existing stream ([`client/src/lib/stream.ts`](../../client/src/lib/stream.ts)) gains six events:

| Event | Sent to | Carries | Database work |
| --- | --- | --- | --- |
| `activity` | every open dashboard | the new `Alert`s, whole | one read per alert, per trader process |
| `outcome` | the account it belongs to | one `Decision` and `attentionCount`, on every change, fills included | one count, over an index |
| `notice` | the account it belongs to | one `MissedExitNotice`, opened, updated or closed, and `attentionCount` | the same |
| `broker` | every open dashboard of the same login | `{ accountId, attentionCount, isTradingOn, needsReconnect, needsEntryAmount }`, when one changes on any of its brokers | none; it reuses the count above |
| `ingest` | every open dashboard | `IngestStatus`, only when `isStale` flips | one read of one row every 15 s, per trader process |
| `callout_result` | every open dashboard | the Caller's id, when a callout of theirs closed or changed. No price and no result | none; it is sent with the verdict |

- `activity` holds nothing private, so the text is built once and the same bytes go to everybody. The browser applies "Whose activity" itself, from Following and the open position counts in the roster.
- Alerts that arrive together go out together, at most one `activity` event every 500 ms. After an outage it holds the newest 100, and the client replaces its list instead of merging, so no gap is left in the middle.
- The browser joins an outcome to its alert by id, whichever comes first. A pushed outcome beats a page that was requested before it arrived.
- An `outcome` that opens or closes a position also refreshes that account's roster. Nobody else's.
- **Profit and loss** loads closed profit once, and again after an `outcome` with a new fill and at `nextDayAt`, plus a random 0 to 10 s so that midnight doesn't bring every dashboard at once. Open profit of the broker on screen comes with the `performance` event, which already reads its positions and prices. For the user's other brokers it is read when the page opens and then once a minute.
- **The P&L from callouts** loads when its block comes on screen. After a `callout_result` it loads again, at most once a minute and after a random 0 to 10 s. It takes one indexed query over the callouts and the user's closing prices, then arithmetic.
- A dashboard that reads too slowly is disconnected once 1 MB is waiting for it, and starts again. It must not use up the server's memory.

### What is loaded

- The client opens the stream first, then loads the first page, so nothing falls in between. After that it loads a page only for "Load older", a change of "Whose activity", or a reconnect.
- **Everyone** reads 100 rows from an index on `(listed_at, id)`. **Following** and one Caller read at most 100 rows per Caller in scope from an index on `(caller_id, listed_at, id)`, then keep the newest 100. Neither depends on how much history there is. `listed_at` is a stored column.
- The account's outcomes for those 100 alerts come from one lookup on the unique key `(account_id, ingest_event_id)`.
- **Only Needs attention is counted on the server**, from six partial indexes: approvals waiting, open notices, sales with the code `close_not_finished`, orders still `sending`, of which it counts those that need checking, sales with the code `blocked_by_user_buy`, once per purchase, and rows of `missing_prices` with `told_at` set. While the broker needs a new login, that login counts as one in place of the missing prices. The other tabs count the rows the browser holds.
- After a lost connection the client waits a random 1 to 10 s, doubling up to 60 s. Otherwise a deploy would bring every dashboard back in the same second. No data for 45 s, two missed heartbeats, counts as lost.
- While the stream is down the client polls the first page every 60 s, give or take 20%. While it is up, it does not poll. `@fastify/etag` keeps answering 304 when nothing changed. `feedVersion`, which hashes 100 rows on each poll, goes away with `/api/callouts`.

### Open purchases

Who still holds something from a Caller is needed by the gate, notices, the Following scope and the Callers page. Today `lotRows` in [`db.ts`](../../server/src/trader/db.ts) reads every trade the account ever made to answer it.

- Each buy stores its own **open quantity**: what filled, minus sells that are being sent, working or filled. A sell being sent counts even without a broker order id. One waiting for approval does not. It changes in the same transaction as the fill or the sell.
- **A sell that ends early gives back only what it did not sell.** Of 3 with 1 filled, 2 come back. Giving back all 3 would sell that one again.
- **While a buy's fill is not known, its open quantity is null, not zero.** It may be held.
- A partial index on `(caller_id, account_id)` where the open quantity is above zero finds all holders of a Caller at once. One on `(account_id, caller_id)` gives an account's counts. **A third, on buys whose open quantity is null, finds accounts that may hold something.** An exit has to reach them too, and the broker is asked before concluding that nothing is held.
- An expired contract counts as closed.
- A sale in the broker's app is found by comparing with the broker's position: before any copied exit sells, whenever an open dashboard reads positions, and once a day after the close for the rest. A count on screen can be behind until then. A sale cannot, because the broker is always asked first.

Notices use the same indexes: one statement opens or updates the notice of every account that holds, or may hold, something and copies the Caller's exits.

### More than one trader process

`TraderEvents` reaches only dashboards connected to its own process, and the ingest worker is a separate process. So:

- **The trader sends these events, not the worker**: `activity` once it has judged an alert, `outcome` once an account's result is recorded.
- With one trader process, as today, the in-process emitter is enough.
- With more, each change also goes out as a Postgres `NOTIFY` holding only an id, because a payload is limited to 8 kB. Every process reads that alert once and pushes it to its own dashboards. Cost is processes × alerts, never dashboards × alerts. `LISTEN` needs a session-mode connection, as the poller's does.

### Is ingest alive

Nothing stores when the worker last reached RelayDesk: [PR #31](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/31) only logs it, and [PR #30](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/30) sends it to an outside service. It needs a table with one row, `ingest_status (last_checked_at)`, in the new schema, which the worker updates after every successful read of RelayDesk's activity. A socket that is only connected does not count, because reads are what store events.

The worker reads every 5 seconds in market hours, 9:30 to 16:00 New York time on trading days, and every 4 minutes outside them. So `isStale` has two limits:

| When | Stale after | Why |
| --- | --- | --- |
| Market hours | 1 minute without a successful read | About 12 missed checks. One slow or failed read doesn't show the banner, and there is still a minute before a callout counts as late |
| Outside them | 10 minutes | Two missed checks, with room for a slow one |

- **For the first minute after the open, the 10-minute limit still applies.** The last read can be 4 minutes old by then, and that is normal.
- Holidays and half days come from the same market calendar as the worker's.
- It is not based on the last alert, because a quiet room is normal.
- PR #30's alert to the operator has a limit of its own.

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
- Every open tab still makes its own broker calls every 10 s for positions. That limits the number of dashboards before Activity does. It is in the scaling review on [PR #14](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/14), not solved here.
- Open profit adds one read of positions and prices a minute for each other broker of the login, while the Dashboard is open.
- **Closed profit for all time reads the account's whole history.** On a local Postgres with PR #23's tables, the query took 0.25 s for an account with 20,000 trades and 1.3 s for one with 100,000. It runs when the Dashboard opens and after the account's own fills, not per alert. If that becomes too slow, the next step is to store the result with each sale.

None of this has been measured. The numbers in [Acceptance](#acceptance) are proposed targets for a load test.

## Loading, empty and error states

| State | Shows |
| --- | --- |
| First load | "Loading…" |
| Nothing yet | "No recent activity." |
| Filter matches nothing | "Nothing matches these filters." |
| Refetch failed | Last good table stays, with the error above it |
| Broker not connected | Table still loads; `ConnectBanner` stays on top |
| Profit and loss | See [When something is missing](#when-something-is-missing) |
| P&L from callouts | See [Without a broker, or without some prices](#without-a-broker-or-without-some-prices). With no finished callout in the period: "No callouts finished in this period." |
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

UI and API first, brokers after, as the owner asked. The branch contains the broker code from its first commit, so "after" means that **no account is connected before step 7**. Until then nothing can trade, and a setting on screen cannot promise something the server does not do yet.

1. **Branch.** Land the open PRs on `relaydesk`.
2. **Dashboard.** PR #29, after PR #34. Merge it before taking Performance, Recaps and the book off the screen, because all of them change `__root.tsx` or the Dashboard. Delete their code once the [parts still needed](#what-must-keep-working-without-the-book) have moved. It runs on the sample data of `devServer.ts` until step 4.
3. **Schema and ingest.** Then PR #23's tables with the [additions below](#what-the-schema-needs), the mapper (PR #21) and the worker (PR #31). The worker also writes `ingest_status`.
4. **API.** Activity, attention, callers, following, trades and closed profit, the pushed events and `FeedStatus`. From here Settings no longer writes Following, and loses its Callers section.
5. **Per-Caller settings.** Storage and merge (change 7), then the settings drawer and group edit. Then Copy settings, with `settings_version`, `settings_copies`, `exit_rules` and the offers for [later edits](#later-edits).
6. **Trading rules.** Changes 1 to 6, 8 to 10, 11 to 13 and 16 to 30, "both", and Max Loss required with own exits and on live brokers, with the new unfollow text, the waiting late exits and the notices. The gate and open purchases are best written while step 3 ports the pipeline.
7. **Connect accounts.** [Connecting](#connecting-a-broker) and the trading switch (change 14), and prices from the account's own broker only (change 34). Alpaca paper first, with the user's own paper keys. Then Robinhood in the same panel. While `TRADE_EXECUTION_MODE=paper_only`, Robinhood can't be connected. Live accounts of either broker wait for [Before trading live](#before-trading-live).
8. **Close settings**, one at a time, in [this order](#order-to-build-them) (change 15). The Close button can come with step 6.
9. **Fixed-dollar and contract sizing.**
10. **Caller results.** Callouts and steps are saved from step 3 on (change 31), because raw messages are deleted after 90 days. The block with posted results can follow step 4, and says "At least". Closing prices and open callouts need connected brokers, so they come after step 7 (change 32).

**An account must never be connected to both traders.** Max Loss checks every position the broker reports, whoever bought it, so both would sell the same one. **Moving an account requires its positions from the live trader to be closed first.** Then disconnect it there, and only then connect it here. The new version has no record of what the live trader bought, so it can't copy an exit or run own exits for it.

### What the schema needs

The database starts empty, so these belong in the first migrations, not in later ones. [PR #23](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/23) has all of them except the ones for [Caller results](#caller-results), which are in [PR #54](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/54), and one index, marked below as missing. Both PRs are merged into `relaydesk`. `callouts` and `callout_steps` are needed first, when step 3 of the [build order](#build-order) starts saving callouts (change 31). PR #23 has no tables for the simulated book or for recaps, and needs none.

| Addition | For |
| --- | --- |
| `listed_at` on `ingest_events`, with indexes on `(listed_at, id)` and `(caller_id, listed_at, id)` | Paging Activity |
| Open quantity on each buy in `trades`, with its three partial indexes | [Open purchases](#open-purchases) |
| The `sending` kind and `needs_review_at` on `trades` | [Activity rules](#activity-rules) |
| `ingest_status`, one row | [Is ingest alive](#is-ingest-alive) |
| A notices table, with at most one open row per account and Caller, and `ingest_gaps` | [Exits to check](#exits-to-check) |
| `buy_unpriced_callouts` and `slippage_pct` on `accounts` | [Callouts with no price](#callouts-with-no-price) |
| `caller_settings`, one row per account and Caller | [Per-Caller settings](#per-caller-settings) |
| `settings_version` on `accounts` | [Copy settings](#applying) |
| `settings_copies`, one row per copy | [Copy settings](#applying) |
| `trading_enabled` on `accounts` | [Trading on and off](#trading-on-and-off) |
| `caller_signals`, one row per feed, and `signal_id` on `ingest_events` | [One Caller, several feeds](#one-caller-several-feeds) |
| `sold_count` and `position_count` on `ingest_events`, the X and Y of a "Sold X of Y" card | ["Sold X of Y"](#sold-x-of-y-is-a-running-total) |
| `close_or_trim_pct` on `accounts` and `caller_settings`, `closeOrTrimPct` in `exit_rules`, `caller_positions` and `caller_trims` | [How much a trim sells](#how-much-a-trim-sells) |
| `not_found_at`, `resent_at` and `resend_declined_at` on `trades` | [A sale the broker has no trace of](#activity-rules) |
| `not_found_at` on buys, `orders_not_ours` and `missed_sell_event_id` on `trades` | [A buy that shows up late](#a-buy-that-shows-up-late) |
| `exit_contract` on `ingest_verdicts` | The contract a notice names, in [Exits to check](#exits-to-check) |
| `callouts`, `callout_steps`, `viewer_closing_prices`, and `results_failed_at` on `ingest_verdicts` | [Caller results](#caller-results) |
| `broker_connect_attempts`, one row per login in progress | [Connecting a broker](#connecting-a-broker) |
| `entry_pct` on `accounts` and `caller_settings`, in place of the small, medium and full columns | [Entry amount](#entry-amount) |
| Close settings on `accounts` and `caller_settings`; `peak_price` and `exit_reason` on `trades` | [Close settings](#close-settings) |
| `'expired'` and `'exercised'` as values of `exit_reason` | [Profit and loss](#how-each-case-counts). It needs no other column and no index |
| Risky settings in place of the two lotto columns | [Risky callouts](#risky-callouts) |
| `exit_rules` on `trades`, for buys, empty by default | [Open positions after a copy](#positions-already-open-on-the-destination) |

Names and columns, the same as on `relaydesk`:

| Table | Columns |
| --- | --- |
| `accounts` | adds `trading_enabled boolean not null default false`, `settings_version integer not null default 1`, and from PR #34 `buy_unpriced_callouts boolean not null default false` and `slippage_pct numeric not null default 5`, checked to be 0 to 10. `credentials` also holds Alpaca's paper keys, and later its live token, encrypted together with the account id and the broker so that a value copied to another row can't be read |
| `accounts`, entry | drops the six `equity_` and `options_` columns for small, medium and full. Adds `entry_pct numeric` (above 0, up to 100), **null by default, which means not set** |
| `accounts`, entry, check | `accounts_trading_needs_entry`: `not trading_enabled or entry_pct is not null` |
| `accounts`, trims | adds `close_or_trim_pct numeric` (above 0, up to 100), **null by default, which means not set** |
| `accounts`, trims, check | `accounts_trading_needs_close_or_trim`: `not trading_enabled or exit_mode = 'ladder' or close_or_trim_pct is not null` |
| `accounts`, exits | `exit_mode` also allows `'both'`. Adds `breakeven_after_target smallint` (0 to 8), `progressive_stop boolean not null default false`, `trailing_stop_pct numeric` (0 to below 100), `trailing_start text not null default 'entry'` (`'entry'`, `'last_target'`), `time_stop_minutes integer` (0 or more), `time_stop_at_minute smallint` (0, or 570 to 959), `end_of_day_close_minutes smallint` (0, or 5 to 390). Null or 0 = off, as for Max Loss |
| `accounts`, exits, check | `accounts_own_exits_need_max_loss`: `exit_mode = 'caller' or coalesce(max_loss_pct, 0) > 0 or coalesce(max_loss_usd, 0) > 0` |
| `accounts`, live, check | `accounts_live_needs_max_loss`: `not trading_enabled or is_paper or coalesce(max_loss_pct, 0) > 0 or coalesce(max_loss_usd, 0) > 0` |
| `accounts`, risky | drops `allow_lotto_trades` and `options_lotto_pct`. Adds `allow_risky_trades boolean not null default false`, `risky_max_pct numeric` (above 0, up to 100), `risky_max_usd numeric` (above 0) |
| `accounts`, risky, check | `accounts_risky_needs_limit`: `not allow_risky_trades or num_nonnulls(risky_max_pct, risky_max_usd) > 0` |
| `caller_settings` | `account_id`, `caller_id` (together the primary key), `updated_at`, and `always_risky boolean not null default false`. All others may be null, which means inherited, and 0 means off: `entry_pct` (never 0), `max_single_contract_pct`, `cooldown_seconds`, `exit_mode`, `trim_levels`, `close_or_trim_pct` (never 0), `max_loss_pct`, `max_loss_usd`, `breakeven_after_target`, `progressive_stop`, `trailing_stop_pct`, `trailing_start`, `time_stop_minutes`, `time_stop_at_minute`, `end_of_day_close_minutes`, `allow_risky_trades`, `risky_max_pct`, `risky_max_usd` |
| `settings_copies` | `id`, `user_id`, `source_account_id`, `destination_account_id`, `source_version`, `destination_version`, `changes jsonb`, `created_at` |
| `caller_signals` | `signal_id` (the primary key), `signal_name`, `risk_label` (`High Risk`, `Speculative`, or null for none), `is_test`, `caller_id` (null only when `is_test` is true; a feed renamed to a test name has both), `last_seen_at` |
| `caller_positions` | `id`, `account_id`, `caller_id`, `symbol`, `option`, unique together, and `trim_fraction`: the part of a contract kept for the next trim |
| `caller_trims` | one row per event and account (`ingest_event_id`, `account_id`): `position_id`, `share_pct`, `quantity`, `fraction_kept`, `held_before`, `sale_id`. A waiting trim's row is saved when the message arrives, with `held_before`, and gets `quantity` and `fraction_kept` on approval. `held_before` is required on every row: what was open when the trim was worked out. If the trim has to wait, it is that less what the waiting trims before it ask for. One that sells at once subtracts nothing for them. 0 means nothing was held, 1 that only the last contract was left. Working it out again can lower it, never raise it. Without it a trim that sold nothing looks the same whether nothing had filled or one contract was left, and "25% of the 4" can't be shown after a reload |
| `callouts` | Shared by all users: Caller, the feed of its first entry, risk label, contract, `underlying` and `underlying_kind` (`stock`, `index`), which say what the contract settles on, such as SPX for SPXW, opened and closed times, state, the reason it isn't counted, entry, posted exit and return, what the posted sales add to the exit, and the share never sold. No broker's price, and no result made with one |
| `callout_steps` | Shared: one row per message and callout, with its kind, amounts and stated prices. It has to outlive the event it came from |
| `viewer_closing_prices` | Private: `user_id`, `account_id`, `symbol` and `kind`, which match `underlying` and `underlying_kind` on `callouts`, `trading_day`, `price`, `basis` (`official_close`, `last_regular_trade`, `index_value`), `source_id`, `read_at`. One row per user, kind, symbol and day, and the account must belong to that user. A price read before 16:00 New York time on its day is refused |
| `ingest_verdicts` | adds `results_failed_at timestamptz`, set when saving a callout's steps failed, with a partial index. The trade goes on, and saving is tried again later. The event and its raw message are kept until that works |
| `missing_prices` | One row per account and contract that Max Loss has no price for: `id`, `account_id`, `symbol`, `option`, `since`, `told_at`. `since` is the first check without a price, moved to today's open if it is older. `told_at` is set 2 minutes after it. Only rows that have it are listed and counted, and none while the broker needs a new login; they are kept meanwhile. The row goes when a price is back, nothing is held, or Max Loss no longer watches the contract |
| `trades`, copied buys, checks | `trades_copied_buy_has_limit`: a limit above 0, except that [a buy waiting for a live price](#callouts-with-no-price) may have a null `limitPrice` while it is `pending_approval` with `limitFromQuote` true. `trades_copied_buy_has_size`: `sending` and `submitted` need a `quantity` above 0 |
| `trades`, code | `blocked_by_user_buy` on the latest try of a closing sale, Max Loss included, that a buy the user placed at the broker is blocking. Once that is over it becomes `was_blocked_by_user_buy`. If the market closes on a Close, or on a Sell the user approved, it becomes `close_not_finished` on the last sale instead, until the user presses Close again or nothing is held. `exit_reason` tells the two apart: `manual` or `caller`. None of these says whether anything was sold. `never_sent` is on an `execution_failed` Max Loss sale that was saved but on purpose not sent, because the contracts were already being sold |
| `trades`, index | **Still missing:** a partial index on `(account_id, "timestamp" desc)` where `code = 'close_not_finished'`, like the one for `blocked_by_user_buy` |
| `broker_connect_attempts` | `id`, `user_id`, `session_hash`, `account_id` (null for a new one until it is connected), `broker`, `environment`, `state_hash`, `secrets` (encrypted: the PKCE verifier and client details), `status`, `error_code`, `created_at`, `expires_at`, `used_at` |
| `missed_exit_notices` | `id`, `account_id`, `caller_id`, `latest_event_id`, `ingest_gap_id`, `message_count`, `opened_at`, `closed_at`; an open one has an event, a gap or both; unique on `(account_id, caller_id)` while `closed_at` is null |
| `trades`, buys only | adds `open_quantity numeric`, `peak_price numeric` (the highest price seen since the fill), and `exit_rules jsonb`, null by default, holding a complete `ExitRules` with off written as 0 |
| `trades`, sells only | adds `exit_reason text`: `'caller'`, `'target'`, `'max_loss'`, `'breakeven'`, `'progressive'`, `'trailing'`, `'time'`, `'end_of_day'`, `'manual'`, `'expired'`, `'exercised'` |

A table check sees one row, so the five checks above cover the account's own settings only. A Caller's settings merged with the account's, and `exit_rules`, are checked by the server in the same transaction, on every save and copy.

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
16. A Caller whose position is held posts five exits that can't be matched: Needs attention shows one row and counts 1, followed or not, and its block shows all five. An account with nothing they could be about, or using own exits, gets no notice. Five ordinary updates on their position flag nothing.
17. A Buy that arrives too late is `missed`. A late Sell waits for approval for every account that holds something from that Caller and copies their exits, including one set to immediate and one that unfollowed. It opens no notice and is never sold without a click.
18. Approving a late sale after part of the position closed sells only what is left.
19. By default a callout with no price places no order, and its row shows the badge "No price" and "no price" in the Caller's price column.
20. Set to buy at the live price, with 5% slippage and a live price of $1.00, the limit is never above $1.05. With no live price, no order is placed. An account that asks first gets the question instead, with Approve off.
21. A callout that says "100 contracts" buys the same number as one that says none, and "100" appears only in the original message.
22. A waiting approval from an unfollowed Caller is in Needs attention under every scope.
23. With 200 rows loaded, a new alert appears without any request and does not move the scroll position.
24. Paging through alerts that share a time, or have none, returns each exactly once, also when a new one arrives between pages.
25. Load test, 1,000 open dashboards and 20 alerts in 10 s: the dashboards send no requests, the number of database queries for `activity` is the same as with one dashboard, and 95% show an alert within 2 s of its verdict.
26. Load test, restart with 1,000 dashboards open: all are back within 60 s, and 95% of first pages take under 500 ms.
27. An account with 100,000 trades loads its first page and roster in at most twice the time of one with 100.
28. With two trader processes, a dashboard on either shows alerts and outcomes handled by the other.
29. Stopping the ingest worker shows the banner within 1.5 minutes in market hours and within 10.5 minutes outside them. A quiet room, a night with a read every 4 minutes, and the open after it do not.
30. Activity and Approve work at 390 px wide with no sideways page scroll.
31. One login with two brokers and different rules: one alert gives each broker its own outcome and size. Changing a setting on one leaves the other as it was.
32. Connecting a second broker gives it the defaults: trading off, no entry amount, approval, following nobody.
33. A trade waiting on the broker that is not on screen shows in the account menu within 2 s.
34. Copying with all changes ticked, then comparing again, shows no differences, apart from settings the destination's broker does not support and an entry amount the source has not set.
35. A copy changes only the ticked settings. Logins, connection, paper or live, positions and waiting trades are the same before and after.
36. Changing one setting on either broker after the comparison, a per-Caller one included, makes Apply refuse and change nothing. Refreshing a broker login does not.
37. A failure halfway through a copy leaves every setting as it was, and no record.
38. The review of that copy names every position and waiting buy left without a Max Loss. Copying a 20% Max Loss to a broker with a position that is down 25% sells nothing. A purchase made after the copy is sold at 20%.
39. From paper to live, no change that raises risk is ticked when the page opens.
40. Another login's account can be neither the source nor the destination.
41. Turning trading off on one broker stops its buys and cancels its waiting ones, and leaves its exits and the other broker as they were. Changing which broker is shown changes no trade.
42. Live Alpaca keys entered in the form for paper keys are refused. Nothing is stored, and they are never sent to Alpaca's live address.
43. Trading can't be turned on for a live broker, Alpaca or Robinhood, while its settings have no Max Loss, for any exit choice, or while one open purchase has none, even if the settings have one. On paper, "Copy their exits" works without one.
44. Own exits or both can't be saved without a Max Loss: not in Settings, for a Caller, for a group, or by a copy. Turning off the account's Max Loss is refused while a Caller with own exits inherits it.
45. The table under [Both, whichever comes first](#both-whichever-comes-first) and the one under [Several stops at once](#several-stops-at-once) are tests, line by line.
46. With a stop and two targets due in one check, one sale goes out, for all that is left.
47. A Close, a trailing stop and a Caller's sell at the same moment sell the contracts once.
48. Two purchases of one contract from one Caller, with a $200 Max Loss: both are sold when they are down $200 together. From two Callers, each has its own $200.
49. Restarting the trader after a price peak leaves the trailing and breakeven stops where they were.
50. A time stop and an end-of-day close sell while the broker gives no price. On a half day, the end-of-day close counts from the early close.
51. Pressing Close twice, or sending the same request twice, sells once.
52. With risky callouts off, a callout labelled High Risk or Speculative is skipped with "Risky", and so is any from a Caller marked as risky. One with no label is bought, also when it expires the same day. They can't be turned on without a limit.
53. A risky buy never costs more than its limit, nor is larger than the normal size. When one contract costs more, nothing is bought.
54. Tightening Max Loss while a position keeps earlier rules names that position on Save. Ticked, it gets the new Max Loss in the same save. A request that doesn't mention it is refused.
55. A sell of 3 that is cancelled after 1 filled leaves 2 more open, not 3. A sell being sent, with no order id, already counts, so a second one can't take the same contracts.
56. A Caller's Sell reaches an account whose buy has an unknown fill. It sells what the broker says is held, and is not dropped as "nothing held".
57. With the check of own exits made to fail on every run, Max Loss still sells.
58. Turning trading on or off between comparing and applying does not refuse a copy.
59. An order the broker can't settle is in Needs attention, a Max Loss sale included, and leaves when its outcome is known. A gap with no message opens a notice for every holder that copies exits.
60. A buy that filled 1 of 3 and was then cancelled is sold by the time stop.
61. Two targets at +50% with 25% each are saved as one that sells 50%, and sell once.
62. A buy saved during a copy either keeps the earlier exit rules or was made after the copy. A Max Loss sale does not wait for the copy.
63. On Robinhood, each stock position says that Max Loss does not cover it.
64. A broker with no entry amount buys nothing, on paper or live. Its switch refuses to turn on, and the header, Settings and Activity say why. A Caller's own amount doesn't change that. Its exits and Max Loss still run.
65. The entry amount can't be emptied while trading is on, and no code path fills in a number.
66. Two followed feeds, of two Callers or of one, post the same contract 10 seconds apart, with the default cooldown: both are bought, as two purchases. A callout for another contract of that ticker is still stopped by the cooldown.
67. Following a second feed, also by following one Caller who has two, shows that a shared call is bought twice, before Save and after it.
68. On a broker that buys at once, another entry from Avery in a contract still held from the same feed waits for approval, also within the cooldown. The same contract from Jordan is bought. Once Avery's is closed and the cooldown has passed, the next one is bought.
69. A sale the broker has no trace of can be sent again or rejected. After either, a target, a stop and the Close button get none of its contracts until the first order is settled.
70. An exit message that names the full contract sells from that Caller's purchases of it, from any of their feeds, and from nobody else's. One that names only a ticker does so when the Caller has one open trade in it. With two, nothing is sold and it is under Exits to check, also for an account that copied only one of them.
71. From Exits to check, Close and Trim sell the position they stand beside, and the notice closes. "Nothing to sell" closes it and sells nothing. The header shows the number on every page.
72. A Caller's own trim and a "Close or trim" update both sell the user's % of what is left. "Sold 2 of 10" and "trimming here" sell the same. At 25%, 10 contracts become 8, 6, 4, 3, 3, 2, 1 and stay at 1; at 100% they become 1. Two buys of one contract from Avery, at 50%, become one, and stay at one. The same contract from Jordan is not counted. No trim sells the last contract. "Fully out" and "sold 10 of 10" do, and so do a target, a stop, Max Loss and Close. The same message read twice trims once. "Sold 3 of 15", "6 of 15", "6 of 15" and "15 of 15" give two trims, nothing for the repeat, and a close.
73. Trading can't be turned on while exits are copied and the trim % is not set, for the broker or for one followed Caller. With own exits it isn't asked for. The setting names both kinds of trims, "what's left", the up to 53 messages, and the contract that stays.
74. On a broker that asks first, ten trims on one position, updates and the Caller's own mixed, leave one waiting sale. At 25% of 10, the second asks for 4. A "fully out" ends it, and approving a replaced row sells nothing.
75. Following a Caller with three feeds shows one card and buys from all three, except risky callouts the account skips. Nothing from a test feed is shown or traded, except as in 98.
76. Robinhood's page opens in a window. With popups blocked, "Open in a tab instead" connects it too.
77. Robinhood connects with the address copied back, read from the clipboard or pasted. Alpaca paper connects with the two keys entered in Connect a broker. They are stored encrypted, and no screen, route, log or error shows them again. Refused keys change nothing. Entering new keys for an account that is already connected keeps its settings.
78. An abandoned first login shows no broker as connected. A failed, abandoned or cancelled reconnect leaves the old login working. After a server restart in the middle, the login can be finished or started again.
79. A `state` that is wrong, used or older than 10 minutes is refused, as is one finished by another login or session, and a message from another origin does nothing.
80. PAPER or LIVE comes from the broker, a reconnect to a different account is refused, and no code, `state` or token is in a log.
81. With 4 and a newer 4 from Avery at 25%, the first trim sells 2 of the older buy, and the contract that stays at the end is from the newer one. If the older buy uses own exits, the trim sells 1 of the newer 4 and nothing of the older.
82. With 4 saved at 25% and a newer 4 at 50%, a trim sells 4 of 8, and the open position said 50% before it came. Once the newer buy has closed, trims sell 25%.
83. After a buy fills further, the trim that came before sells nothing more. After a position has closed, a new buy starts with no part kept.
84. A callout or a Caller shows a result only as [Caller results](#caller-results) describe, on the Dashboard block and the Callers cards. Activity and My trades show none. There is no Recaps or Performance page.
85. A callout shows its contract, stated entry price and time. A sell shows no Caller price, also when the message names one.
86. My positions, portfolio value and My trades show the same figures before and after the book is switched off.
87. With the book switched off, Max Loss, targets and trailing stops still sell, and a new entry is still checked against the market, each with prices from the account's own broker.
88. An entry that doesn't name its feed is bought for nobody, also where risky callouts are allowed. It shows "We don't know who called this."
89. 4 bought at $2.00 and 4 at $3.00, with a sale of 6 that fills 5 at $2.50 and is cancelled: closed profit is +$150, and at $2.80 open profit is -$60. While the rest of that sale is still working, both are the same.
90. A paper and a live broker each have their own figures, and no figure on the page adds two brokers or closed and open profit.
91. Something bought in the broker's app changes none of the figures, whoever sells it. Something bought here and sold there counts once the broker's order shows its price.
92. While a sale has no answer, its contracts are in neither figure, and the panel says so. After the answer they are in one of them.
93. A contract that cost $245 and expired worthless is -$245 at 16:00 New York time on the day of expiration, which is the next day for a user in Tokyo. While another sale of that purchase has not ended, it is named as not known yet. One whose result isn't known, and one that was exercised, change no figure and are named.
94. With a fill price missing, the figure leaves that trade out and says "1 trade not counted". The limit price and the Caller's price are never used in its place. With no price at all the figure is "Not known yet", not $0.
95. A sale at 23:59 in the user's time zone is in today's figure until midnight, and only in the week's after it. On Monday the week starts again. Two users in different time zones see their own days.
96. A trim that can sell at once leaves a waiting sale in place, and approving that one then sells no more than is left. A late trim uses neither the contracts nor the % of a buy called after it.
97. Close on a position with no recorded purchase sells none of another Caller's contracts, also while a sale of theirs has no answer.
98. After a followed Caller's feed is renamed to a test name, its next entry is not bought and shows the `renamed_to_test` text under Following. A waiting buy from it can't be approved. Its next exit still sells what is open from that Caller, from any of their feeds. After it is renamed back, the next entry is bought and the blocked one is not.
99. An exit from a feed we don't know yet sells nothing and shows only under Everyone. When the feed gets its Caller, each holder who copies their exits gets one notice, except for a purchase called after the exit, and still nothing is sold.
100. With 4 contracts open and 2 of them in an unfilled target, a late Sell offers 4. Approving it cancels the target and sells 4. If 1 fills before the cancel, it sells 3.
101. The P&L from callouts is in a block of its own and changes no figure in the user's own profit and loss. A user's own trades never change it. Two users with different brokers see the same posted results and the same rated Callers, and can differ only where contracts expired unsold or are still open.
102. The user's own profit and loss gives the same figures for the same fills, whichever broker they came from.
103. A sale whose fill time isn't known is in All time, and in no Today or This week. The ones it could belong to say "1 trade not counted". The next day's Today, and the next week's This week, don't mention it.
104. A buy the broker has no trace of says "We're still watching for it", and is never sent again. When it shows up, the row says so, also after a reload, and its exits and Max Loss apply.
105. When an order without our id could be that buy, "Is this ours?" shows its time, quantity and price. Yes makes it a purchase from that Caller, once, also after a double click. No never offers that order again and cancels nothing.
106. A Caller sells while a buy is not found. After it is found and its order has ended, one waiting sale asks "Riley has sold since. Sell yours?", under Needs attention. Nothing is sold without a click. After a trim in the meantime there is none.
107. Riley's exit names XYZ $100 call 1/23, which they never called. An account that holds Riley's XYZ $100 call 1/16 gets a notice that names both. One that holds only Riley's ABC, or XYZ from another Caller, gets none and sees the message in Activity. The same goes for any flagged exit with a ticker we can read. With none, every account that holds something from Riley and copies their exits gets the notice. For a "Close or trim" update the notice doesn't say that Riley sold.
108. A user can enter, replace and remove a phone number in Settings. Without one, everything else works, and nothing asks for it.
109. With 4 of 10 filled at 25%, a "Close or trim" update sells 1, and the other 6 keep waiting at the same limit under the same order. Activity says "25% of the 4 filled so far", also after a reload and after more has filled. When the 6 fill, the position holds 9, and the next update counts all 9.
110. With nothing filled, an update sells nothing, cancels nothing and opens no notice. With 1 of 10 filled it sells nothing either. Each has its own text under Other, and the buy's row stays as it was. A buy that waits for approval still waits.
111. In the same case the Caller's own Trim cancels the 6 and sells 1 of the 4, and with nothing filled it cancels the buy. A Sell cancels the rest and sells everything that filled. With own exits, an update and a Trim do nothing, and a Sell only cancels the rest.
112. The broker refuses the sale of an update. Activity shows it as refused, with the broker's reason, and it isn't sent again, also after a restart or once the buy has ended. The next update counts those contracts again.
113. A broker that refuses market sales beside an open buy still trims: with our buy open at $2.45 and a price step of $0.05, an update sells with a limit of $2.50. If nobody pays that within 10 seconds, the sale is cancelled, Activity says "Not sold" with the reason, the buy stays open, and the next update counts those contracts again.
114. With 4 of 10 filled, a stop, the time and end-of-day closes, the Close button and Max Loss each cancel the other 6 before selling the 4. Close says so before the click, and the buy's row says why it was cancelled, also after a reload.
115. Each exit that closes Avery's purchase, Max Loss and Avery's Sell included, first cancels our open buy of the same contract from Jordan. It sells only Avery's contracts, and what Jordan's buy had filled stays. Jordan's row says which exit did it. A trim, a target, and a Sell with nothing to sell leave Jordan's buy open. If Jordan's buy fills completely during the cancel, no reason is shown.
116. A buy the user placed at the broker is never cancelled. When it blocks a closing sale, of any exit, Needs attention says so and what to do, once per purchase however often we try, also after a reload, and it counts in the number. The user and the operator are alerted once that day. Once the buy has ended and the market sale for the rest is saved, the item goes. A restart between the two still sells the rest.
117. Settings and a Caller's settings say, before anything is saved, that every exit that closes a trade cancels this app's open buys in the contract, from any Caller. Settings adds that it never cancels a buy the user placed at the broker.
118. The examples under [How a result is worked out](#how-a-result-is-worked-out) give +45%, +45%, −75% and +32%.
119. Without a broker, a rated Caller with 96 counted callouts, 38 of them unsold, shows "At least 33 of 96" and "Incomplete", with no average, median, best or P&L. With closing prices for all 38, the same Caller shows "41 of 96" and every figure, and says "38 valued with your Robinhood".
120. With closing prices for 34 of 38 the averages stay hidden, because that is under 90%. With 35 they appear, the rate still says "At least", and "3 without a price" stands beside them.
121. A Caller with sales posted on 2 of 30 finished callouts shows "Rarely posts sales", also without a broker. They have no figure, are left out of the total, and their callouts can still be opened.
122. Two users with different closing prices for the same stock and day each see results from their own. Neither price nor result reaches the other, on any route, pushed event or log. A user without a broker never sees one.
123. A Robinhood past price and an index value are marked "approximate". Once an official close is saved for that day, the mark goes. With only Alpaca, an index callout says that the broker gives no index prices, and counts as missing.
124. After a disconnect, past results stay as they were. After connecting a first broker, past closing prices are filled in once, and "At least" goes when none is missing.
125. A contract that expired today says "Expired, result tonight" until its closing price is saved. The current price is never used for it.
126. A Caller posts "sold 10 of 10" twice, and "Close or trim" updates in between: one callout, one result, and the updates change nothing.
127. Two users hold the same contract, and only one user's broker gives a price. The other's position says "no price", its open profit says "1 position not counted", and their Max Loss sells nothing. After 2 minutes in market hours that user, and nobody else, sees it under Needs attention, and gets no text message. No request goes out with the first user's login. The same holds for one user with two brokers: the second doesn't fill in for the first.
128. A new entry is checked separately for each account, with its own broker. No text that one user sees holds a price read with another user's login.
129. The broker gives no price and the Caller stated $2.45: the buy goes out with a limit of $2.45, and the trade says "Not checked: your broker gave no price.", also after a reload. With no price from the Caller either, and buying at the live price on, an account that trades at once sends nothing and the code is `no_quote`. An account that asks first has it waiting with Approve off, and the server refuses an approval too. Once there is a live price, the size and limit show and Approve works. If the price rises before the click arrives, the limit rises within the slippage, and it buys no more contracts than shown and spends no more than `budgetUsd`. An approval without a size is refused.
130. Two Callers' positions in one contract without a price make one item, with a Close for each. It goes when a price is back or both are closed. While the broker needs a new login, only the sign-in item shows and counts. The rows are still there when the login works again.
131. While the user's own buy blocks it, a stop that is no longer due and a Max Loss back under its limit send no new sale. A limit sale they had already placed stays. Close, and a Sell the user approved, stop trying when the market closes. The next morning nothing is sold only because of the day before.
132. A Sell sells 1 of 3 from one purchase and none of 2 from another. Two minutes after it was posted there are two waiting sales, for 2 and for 2, and nothing more is sold without a click.
133. A Sell for Robinhood stock whose fill can't be read sells nothing and makes no waiting sale. A notice under Exits to check asks the user to use Close, or to sell in the Robinhood app while Close is greyed out for stock.
134. The user's own buy blocks Close until the market closes. Exits to check then says that the contracts are still held and why, also after a reload, and it counts in the header. It goes when the user presses Close again or sells in the broker's app. After an approved Sell of Avery's it says "You approved Avery's Sell" instead. No `missed_exit_notices` row is made in either case.
135. Saving a callout's steps fails: the trade goes on, and the callout appears after a later try. Its message is not deleted before that, also after 90 days.

## Testing Decisions

- Grouping and wording are pure functions in `activityModel.ts`, tested as a table.
- The gate, the exit choice and the merge are tested through the pipeline with a fake broker, one test per row of the gate table. The Following tests in `pipeline.test.ts` are all buys, so they stay as they are; sells from an unfollowed Caller need new ones.
- Max Loss and own-target tests gain a case with two Callers in one contract.
- Route tests follow the existing trader HTTP tests: account scope, cursor paging, and a group edit that fails halfway.
- The open quantity is tested against today's `openOptionLots` on the same trades. Both must agree, with one exception: `openOptionLots` ignores every sell without an order id. Ours counts one that is being sent, as PR #18 and the schema do, so that case has a test of its own.
- The comparison and its risk marks are one pure function, tested as a table with a row per setting and direction. A test fails when a setting is added to `TradeSettingsSchema` without a rule for copying it.
- Closed profit is tested on a database with PR #23's tables, one test per row of [How each case counts](#how-each-case-counts). The start of the day and the week is a pure function: an instant and a time zone in. It is tested on both days the clocks change, and in Tokyo and Auckland.
- **Caller results are one pure function**: a callout's steps in, a result or a reason out. A second one adds a closing price. Neither imports anything from a broker or RelayDesk. One test per row of the rules, with invented callouts. One shared test suite runs against every adapter's closing prices.
- The stop, the choice between exits and the risky size are pure functions: rules, purchase and price in, one sale or none out.
- Trim sizes are one pure function: the contracts left, the part kept and the % in; contracts to sell and the part kept out. The table in this spec is its test. A second one picks the buys that count, the % and the buys to sell from, oldest first.
- Connecting is tested against a fake Robinhood, with the window, the tab, and a window closed early, and against a fake Alpaca, with good, refused and live keys.
- The load tests run against a fake broker and a seeded database, never production.
- Component tests use the current Vitest and Testing Library setup.

## Out of Scope

- Bot builder, bot library, marketplace, or anything that changes state on RelayDesk.
- User-started entry orders, watchlists, charts and symbol pages.
- Inverse or fade trading per Caller.
- A screen for moving feeds between Callers. The operator does it in the database.
- Notifications outside the browser, except the [text message for an exit that needs an answer](#late-exits), which comes with the SMS work.
- A profit total over several brokers, profit in %, profit per Caller, charts, fees and taxes.
- Keeping two brokers in sync, copying to several at once, copying between logins, and undoing a copy.
- A limit that spans several brokers.
- Tightening a trailing stop in steps, taking the next target early, and moving one trade's stop by hand, which RelayDesk offers.
- More than one Robinhood account per login.
- Moving users, trades or Following from the live trader's database.

## Not verified

- **RelayDesk's payloads.** The entry's shape comes from a capture described on [PR #26](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/26). This spec depends on no field name.
- **Whether a risk label can be trusted.** It is part of a feed's name, so it can change or go when RelayDesk renames the feed, and says nothing about one trade.
- **Which feeds belong to one Caller.** Feeds of one person share the start of their name, and no field links them. [PR #23](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/23) gives each Caller our own id, and Following is stored by it. The list of feeds has to be checked by hand before anyone follows a Caller.
- **What a real exit looks like for each Caller.** The matching was tested on captured messages. A Caller who changes how they write can be flagged more often.
- **What Alpaca's documents leave open, for live:** how long a token lasts and whether it can be renewed, whether PKCE is accepted, and whether we can end access from our side. To check on paper with the registered app.
- **Whether Alpaca accepts an app that holds other people's paper keys.** It points apps to its own sign-in page. We haven't asked.
- **Robinhood's window in Safari, Firefox and on phones.** Copying Robinhood's address from it was tried in Chrome on Linux only, with an invented address.
- **What Robinhood reports about a fill.** Our reader takes the order's `price` when there is no average price, and on a limit order that is normally the limit. Whether its orders carry the time of a fill has not been checked, nor whether they show a sale that Robinhood itself makes just before a contract expires.
- **How often "Is this ours?" is asked.** Alpaca can look up an order by our id. Whether Robinhood's order list returns that id has not been tested. If it doesn't, every late buy there needs the question.
- **Whether the brokers allow showing and storing their prices this way.** Showing users prices from their own login fits both terms far better than sharing them, but neither clearly allows it for an app like this one. Both have to be asked before launch, also about what must happen on a disconnect.
- **How far Robinhood's past closes are from its official ones.** To compare for a few stocks with a connected login. If they match, "approximate" can go.
- **What a structured exit would look like.** None of the 7,790 captured items is one. If RelayDesk ever sends one under the entry's own id, the ingest worker (PR #31) stores it as an event of its own.
- **RelayDesk's signed-in layout and exit settings.** Both come from public docs and bundle analysis (PRs [#12](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/12), [#15](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/15), [#16](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/16)).

## Open Questions

None is waiting for the owner.

### Settled here with safe defaults

The owner did not decide these. Each can be changed without redoing other work.

| Question | What this spec does |
| --- | --- |
| Can trading be on with only a Caller's own entry amount? | No, the broker needs one too |
| Does the cooldown stop another entry in a held contract? | No. It waits for approval, so nothing is bought without a click |
| Does a buy that was sent but has not filled count as held, for that rule? | Yes |
| Do targets sell a share of what was bought or of what is left, and must they total 100%? | Of what was bought, as today, and the form says so. Over 100% is refused, under is allowed because Max Loss is required. Live needs 100% until exits read from messages have passed their test |
| Can the trim % be 0, to ignore trims? | No. It is above 0 |
| How are trims shown on a broker that asks first? | As one waiting sale per position |
| Can the trim % be 100? | Yes. It then sells all but one |
| Is anything from a test feed shown? | No, except from a Caller's feed that was renamed to a test name |
| In "both", if a target and a Caller's trim react to the same rise? | Both sell, each its own share |
| With own exits, does the Caller's sell cancel a buy that has not filled? | Yes. It sells nothing that has filled |
| Which buys does an exit that closes a purchase cancel? | Every open one our trader placed in that contract, from any Caller, first. It sells only its own purchase. Any of those buys can block the sale, and the user could buy more just after getting out |
| What if a buy the user placed at the broker blocks the sale? | It is never cancelled. The exit keeps trying while its reason holds, and the user is alerted once. If Close is still blocked when the market closes, that is under Exits to check |
| Whose prices do open profit, exits and the check of a new entry use? | Only the account's own broker's, never another user's or the user's other broker's |
| Is an entry bought when that broker gives no price? | Yes, with the Caller's price as the limit, and marked "Not checked". Without a price from either, no; an account that asks first can approve it once there is a live price |
| What does Max Loss do without a price? | It tells the user under Needs attention after 2 minutes in market hours, without a text message |
| When do a Caller's average and P&L appear? | Once the viewer has a closing price for 90% of the unsold callouts in the period |
| Which Callers does the P&L from callouts list? | All of them, the followed ones first |
| Which day does a callout belong to? | The New York day it closed or expired |
| Do edits to exit settings affect open positions? | Yes, as today, except those that keep earlier rules, which are named and offered the change |
| Do ticker lists, minimum confidence and regular hours apply to exits? | No, to buys only |
| Do copied exits wait for a click on an account that asks first? | Yes, as today. The user's own rules don't |
| What happens to waiting buys on an unfollow, or with trading off? | They are cancelled |
| Is the risky limit per trade or per day? | Per trade |
| When does "this week" start? | On Monday at midnight |
| Does a contract bought here and sold in the broker's app count in the profit? | Yes, at the broker's fill price. The purchase was made through this app |
| When does an expired contract count as a total loss if the broker keeps no record of it? | When the contract is gone, no sale shows, and the stock closed out of the money. Otherwise it is named as not counted |
| Where does the user's time zone come from? | From the browser, each time. A user who travels sees the days of where they are |
