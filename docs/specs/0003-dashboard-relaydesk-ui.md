# Spec: Dashboard UI overhaul (RelayDesk-inspired, caller-centric)

Status: **Draft** — produced by grilling session, 2026-12-29  
Related: [`docs/plans/relaydesk-migration-and-ui.md`](../plans/relaydesk-migration-and-ui.md), [`docs/specs/0001-caller-following.md`](0001-caller-following.md)

## Problem statement

The dashboard was built around Discord `messages`, a single global **Trade settings** blob, and bot-less Following toggles. The product is moving to RelayDesk-shaped **activity ingest**, a **RelayDesk-like** inbox and positions experience, and **Following caller profiles**—not RelayDesk “bots.” Users need **different sizing, stops, and risk posture per caller** (e.g. Demon vs Bishop), optional **bulk edit**, and **risky vs normal** trade policies that do not depend on RelayDesk mutating APIs. Broker execution (Alpaca, Robinhood, …) must stay behind a **platform-agnostic behavior layer** with per-broker adapters.

## Solution (product)

1. **TanStack client** (existing Router / Query / Table / Start): new shell, Activity-first IA, RelayDesk-parity surfaces where listed below—**our API only**, never `app.relaydesk.io` from the browser.
2. **Caller profiles**: roster of people/signals users follow; **per-caller behavior overrides** merged over account defaults at trade time (server-enforced).
3. **Risk posture (v1)**: user-controlled **risk tier** (normal / risky / speculative), not inferred from ingest until RelayDesk fields are proven (`settings_only` grilling decision).
4. **Phased delivery**: ship **read API + UI** first; wire Alpaca/Robinhood adapters to the behavior layer in a later phase.

## RelayDesk parity (v1 — explicit)

| Surface | Our route | Notes |
|---------|-----------|-------|
| Activity inbox | `/activity` | Filters, reason/state badges, contract column, detail drawer |
| Trade behavior | `/settings` + caller drawer | Sizing %, lotto, max loss, daily limits, exit ladder — **agnostic schema** |
| Positions book | `/book` | Open/closed, KPIs, optional position quick actions (phase 2) |
| Follow directory | `/callers` | Profile cards, follow toggle — **no bot install** |

## Grilling decisions (locked)

| Topic | Decision |
|-------|----------|
| Following unit | **Caller profile** (our `callers` row). One or more RelayDesk `signalId`s map to a caller (1:1 default at ingest). |
| Per-caller settings | **Yes.** Overrides for sizing, stops, risk tier, cooldowns, etc. **Group edit**: multi-select callers → apply same patch. |
| Risky vs normal | **Settings-only v1.** Map to tiers: **Standard**, **High risk**, **Speculative** (RelayDesk uses `creator_risk_feed_mismatch` when bot feed ≠ alert feed—we use user tier vs caller-declared tier when ingest exposes it; until then tier is user-only). |
| Feed + trades | **Both filtered:** Activity UI and **server trade gate** only for followed callers. |
| Brokers | **UI + API first**; execution adapters second. UI shows “connect broker” but may show dry-run / paper placeholders until wired. |

## User stories

1. As a user, I want an **Activity** inbox like RelayDesk’s ledger, so I can scan entries with symbol, contract, price, state, and reason text.
2. As a user, I want to **follow caller profiles** (not configure bots), so copy-trading is people-centric.
3. As a user, I want **per-caller trade behavior** (size %, max loss, stops, allow lotto, risk tier), so Demon and Bishop can differ without separate accounts.
4. As a user, I want **group edit** on multiple callers, so I can apply one template to a set.
5. As a user, I want **account defaults** plus per-caller overrides (clear “inherits” vs “custom”), so most callers stay on defaults.
6. As a user, I want **normal vs risky** policy in settings (and per caller), so speculative entries can be skipped unless I opt in.
7. As a user, I want Activity and trades to respect **Following**, so unfollowed callers never place orders and don’t clutter my feed.
8. As a user, I want a **positions book** with open risk KPIs when broker is connected, so I see concentration and daily budget use.
9. As a user, I want an **activity detail drawer** (“what happened”) with structured reason codes, so skips are understandable without support.
10. As an operator, I want trading behavior defined in **one domain schema**, so Alpaca and Robinhood adapters only translate orders.

## Platform-agnostic behavior layer

```
Ingest event → Callout (domain)
              → resolveBehavior(accountId, callerId) → ResolvedBehavior
              → sizeOrder(behavior, buyingPower, callout) → SizedIntent
              → BrokerAdapter.place(SizedIntent) → broker-specific API
```

**`TradeBehavior`** (account defaults, Zod): today’s `TradeSettingsSchema` fields relevant to sizing, limits, exits, `riskTier`, `allowLottoTrades`, etc.

**`CallerBehaviorOverride`** (optional per `callerId` + `accountId`): partial patch; `null` = inherit account.

**`ResolvedBehavior`**: deep merge(defaults, override); used only on server.

**Adapters** (existing `BrokerAdapter`): accept `OrderRequest` built from `SizedIntent`; no sizing logic inside Robinhood/Alpaca modules.

## API (UI-first phase)

| Method | Path | Purpose |
|--------|------|---------|
| GET | `/api/v2/activity` | Paginated ingest + verdict; filter `followedOnly` |
| GET | `/api/v2/callers` | Profiles + `signalIds[]` + follow state |
| GET/PATCH | `/api/v2/callers/:id/behavior` | Read/update per-caller override |
| POST | `/api/v2/callers/behavior/bulk` | Group edit |
| GET/PATCH | `/api/v2/behavior/defaults` | Account trade behavior (replaces flat settings shape over time) |
| GET | `/api/v2/positions` | Read model for book (stub until broker wired) |

SSE: invalidate `activity`, `callers`, `positions` keys.

## UI routes (TanStack)

| Path | Purpose |
|------|---------|
| `/activity` | Inbox table, filters (followed, event type, needs attention), detail drawer |
| `/callers` | Grid of caller profiles, follow toggle, “Edit behavior”, multi-select → group edit modal |
| `/callers/$callerId` | Profile + behavior form + signal history list (from ingest) |
| `/book` | Positions + closed + KPI chips |
| `/settings` | Account defaults, risk tier, broker connect (existing flows behind gate) |

Components to add (see inventory below): `ActivityLedger`, `ActivityDetailDrawer`, `ReasonCodeBadge`, `TradeStateBadge`, `CallerBehaviorForm`, `BehaviorBulkEditModal`, `RiskTierSelect`, `PositionRail` (phase 2).

## RelayDesk component inventory — beneficial gaps

*Sources: public login UI + JS bundle string/chunk analysis (2026-12-29); authenticated layout not screenshot-verified.*

### High value (align with your ask + grilling)

| RelayDesk pattern | Benefit for us |
|-------------------|----------------|
| Activity ledger tabs (Trades / Needs attention / Did not trade / Other) | Same inbox mental model; map `reasonCategory` from ingest |
| Search + record-type filter | Find symbol/caller/reason quickly |
| Selected-alert **detail drawer** + per-outcome list | Explain skips without Discord raw text |
| **~60 reason codes** with human text | Adopt code → copy map for our `ingest_verdicts` |
| **Risk feed tiers** (Standard / High / Speculative) | Matches your risky/normal via settings |
| **Daily loss limit** (+ optional profit target) | Account panel in trade behavior |
| **Estimated open risk**, concentration, expiring today KPIs | Book header |
| **Trade status badges** (submitting → live → closed + exit_failed tooltip) | Decisions/trades column |
| **Signal history** per caller (`/signals/$id/history`) | Caller profile timeline from our ingest |
| Parse classification chips (Entry vs Management vs Commentary) | Filter noise like RelayDesk `source_message` |
| Position rail actions (sell half, move stop BE, take TP) | Phase 2 after adapter wiring |

### Medium value (later)

| Pattern | Notes |
|---------|--------|
| Saved views / column resize persistence | Power users on Activity table |
| Share trade card / CSV export | Social/sharing; optional |
| Major-win email / wrap-up emails | Out of scope until notifications product |
| Guided tours | Nice onboarding once UI stable |
| Phone layout + filter sheet | Responsive pass |

### Do not copy

Bot library, community marketplace, billing/plan gates, AI assistant/MCP, Discord bridge, bot import/export, “add to my bots.”

## Implementation decisions

- **Caller ≠ signal:** Ingest upserts `callers`; initial mapping `signalName` → caller row; multiple `signalId` under one caller is operator merge UI later.
- **Group edit:** PATCH bulk applies same partial `CallerBehaviorOverride` to selected IDs; does not change follow state.
- **Risk tier v1:** Stored on behavior; gate entries (e.g. speculative requires `allowSpeculativeTrades`). No RelayDesk `GET /api/bots` dependency.
- **Activity filter followed:** Server accepts `followedOnly=true` on v2 activity; client default on for feed, optional “show all” for audit.
- **Broker phase:** UI uses real API shapes; `placeOrder` returns `not_connected` until adapter phase.

## Testing decisions

- Schema: merge unit tests for `resolveBehavior(account, caller, override)`.
- Routes: v2 activity `followedOnly`, bulk behavior PATCH auth + account scope.
- Processor: followed caller + override sizing → `SizedIntent` quantity (fake broker).

## Out of scope (this spec)

- RelayDesk bot configuration or community install flows.
- Ingest-side LLM parse.
- Robinhood/Alpaca live order placement in the same milestone as Activity UI.
- Inverse/fade trading per caller.

## Open questions

1. Confirm RelayDesk **risk tier on activity rows** via authenticated capture (optional v2 auto-tag).
2. Caller avatar: Discord CDN vs generated initial until Discord IDs exist.
3. Which position-rail actions are MVP vs phase 2.