# RelayDesk ingest migration + API layer + TanStack UI overhaul

**Status:** Draft for implementation  
**Last updated:** 2026-12-29  
**Audience:** Implementers replacing Discord `messages` ingest and rebuilding the dashboard toward a RelayDesk-style experience with **Following callers**, not bot configuration.

---

## 1. Goals

| # | Goal |
|---|------|
| G1 | **Ingest:** Pull normalized option entries from RelayDesk into our DB without Discord Listener or LLM on the hot path. |
| G2 | **Safety:** Only **read** RelayDesk HTTP APIs—no mutating calls that enable bots, brokers, or trades on their platform. |
| G3 | **API:** Our Fastify trader server exposes activity/signals from **our** `ingest_events` + verdicts (+ existing trades/settings). |
| G4 | **UI:** Overhaul the [`client/`](../../client/) app (already **TanStack Router, Start, Query, Table**) into an Activity-first layout modeled on RelayDesk, centered on **Following people**, not managing RelayDesk bots. |
| G5 | **Cutover:** RelayDesk-only source of truth (no `messages` dual-write per product decision). |

---

## 2. RelayDesk access policy (baked into ingest)

This section is **normative** for workers, capture scripts, and code review.

### 2.1 What we allow

| Call | Purpose |
|------|---------|
| `POST https://securetoken.googleapis.com/v1/token` | Refresh Firebase ID token (Google; required for any RelayDesk API). |
| `GET /api/activity` and `GET /api/activity?cursor=…` | Primary signal stream (same as Activity tab). |
| `GET /api/activity/summary` | Optional aggregates for dashboard KPIs. |
| `GET /api/trades?limit=N` | Optional corroboration / fill display (read-only). |
| `GET /api/profile`, `GET /api/bots`, `GET /api/signals/{id}/history` | Research or UI parity only; **not** required for trading ingest. |
| **WebSocket** (when URL known) | Subscribe and **read** `signalEvents` frames only—same role as open tab. |

**Cadence:** Poll `GET /api/activity` at **≥ 30s** unless WebSocket is primary (match normal UI behavior; avoid aggressive probing).

**Storage:** Always persist full `raw` JSONB on insert; map with Zod; alert on schema drift.

### 2.2 What we forbid in production ingest

| Call / behavior | Why |
|-----------------|-----|
| Any `POST` / `PATCH` / `DELETE` under `/api/bots`, broker connections, partner access, community-bot install, trade actions | Changes RelayDesk-side automation or account state. |
| Client navigation that clicks “enable bot”, “connect broker”, “install community bot” | Same as above. |
| `/ingest/*` (product analytics) | Telemetry only; omit from workers ([`intercept.mjs`](../../discord-test/relaydesk-capture/intercept.mjs) already filters). |
| Re-streaming partner signals to third parties | ToS / licensing risk. |

### 2.3 What we cannot avoid

- Authenticated reads are **visible to RelayDesk** as your account (like leaving Activity open).
- Research may use **one-time HAR** or short [`capture-api-endpoints.mjs`](../../discord-test/relaydesk-capture/capture-api-endpoints.mjs) runs; ongoing prod uses a single worker + your API for the UI.

### 2.4 Worker checklist (PR template)

```text
[ ] Only GET + Firebase refresh
[ ] Poll interval ≥ 30s (or WS read-only)
[ ] No /ingest/* requests
[ ] Upsert idempotent on external_id
[ ] Secrets from env only (refresh token, optional API key override)
```

---

## 3. Architecture (target)

```mermaid
flowchart TB
  subgraph rd [RelayDesk read-only]
    FB[Firebase refresh]
    W[relaydesk worker]
    FB --> W
    W -->|GET activity| RDAPI[RelayDesk API]
  end
  subgraph data [Postgres]
    IE[ingest_events]
    IV[ingest_verdicts]
    C[callers]
    T[trades]
  end
  subgraph process [Trader process]
    IP[ingest poller]
    MAP[mapToCallout]
    PIPE[pipeline fan-out]
    W --> IE
    IE --> IP --> MAP --> PIPE
    IP --> IV
    PIPE --> T
  end
  subgraph api [Fastify API]
    V2[GET /api/v2/activity]
    LEG[GET /api/callouts adapter]
    SSE[SSE events]
  end
  subgraph ui [TanStack client]
    RQ[React Query]
    ACT[Activity route]
    FOL[Following / Callers]
    SET[Settings broker max-loss]
  end
  IV --> LEG
  IE --> V2
  V2 --> RQ
  LEG --> RQ
  SSE --> RQ
  RQ --> ACT
```

**Center of gravity:** `ingest_events` replaces `messages` as the queue; verdict on `ingest_verdicts`; dashboard never calls `app.relaydesk.io`.

---

## 4. Schema migration

### 4.1 New tables

- **`ingest_sources`** — `kind: relaydesk`, poll/WS config.
- **`ingest_events`** — `external_id` UNIQUE, `occurred_at`, `event_type`, `signal_id`, `signal_name`, `symbol`, `contract_text`, `direction`, `alert_price`, `raw`, `captured_at`.
- **`ingest_verdicts`** — `ingest_event_id`, `disposition`, `parse` (`Callout`), `processed_at`, claim columns (mirror [`messages`](../../server/src/trader/db/schema.ts)).

### 4.2 Callers

- Upsert from `signalName` / `signalId`; optional `relaydesk_signal_id` on [`callers`](../../server/src/trader/db/schema.ts).
- **Following** ([`docs/specs/0001-caller-following.md`](../specs/0001-caller-following.md)) unchanged semantically—gate fan-out on mapped caller id.

### 4.3 Deprecate

- Stop writes to `messages`; retire [`server/listener/`](../../server/listener/).
- Hot path: no `parseCallout` / Jester (keep scripts for offline eval).

### 4.4 Mapper (v1)

- Ingest filter: `eventType === 'entry'` (extend when exit/trim shapes confirmed in JSONL).
- Parse `contract` e.g. `"CRWV 2027-01-15 60 CALL"` → `OptionContract`; `direction` → call/put; `alertPrice` → reference price.

---

## 5. API layer (server)

| Route | Auth | Role |
|-------|------|------|
| `GET /api/v2/activity?cursor=&limit=` | Session | Paginated ingest + verdict + optional trade link |
| `GET /api/v2/signals/:external_id` | Session | Detail drawer |
| `GET /api/v2/callers` | Session | Caller directory (RelayDesk signals → Following UI) |
| `GET /api/callouts` | Session | **Adapter** projecting v2 data into existing [`StoredCallout`](../../server/src/trader/server.ts) shape during UI migration |
| `GET /api/callers` | Session | Extend payload with signal metadata if needed |
| SSE (existing) | Session | Invalidate on new `ingest_events` (NOTIFY or coalesced poll) |

**Optional later:** API keys for external consumers; outbound webhooks when **we** insert events (our boundary, not RelayDesk’s).

Implement in [`server/src/trader/server.ts`](../../server/src/trader/server.ts) + `db.ts` list methods; Zod request/response types beside existing patterns.

---

## 6. TanStack UI overhaul

The client already runs **Vite + TanStack Start/Router + React Query + Table** ([`client/package.json`](../../client/package.json)). Overhaul = **information architecture, visual design, and data hooks**—not a framework swap.

### 6.1 Design direction (RelayDesk-inspired, product-owned)

Grilling spec: [`docs/specs/0003-dashboard-relaydesk-ui.md`](../specs/0003-dashboard-relaydesk-ui.md).

| RelayDesk idea | Our product |
|----------------|-------------|
| Activity inbox | **Activity** — ledger, filters, reason badges, detail drawer; **followed-only** default (server + UI) |
| Bots / signals list | **Caller profiles** — follow/unfollow; map `signalId` → caller; **no bots** |
| Bot trade settings | **Per-caller behavior overrides** + account defaults + **group edit**; risk tiers Standard / High / Speculative (`settings_only` v1) |
| Positions / risk KPIs | **Book** — open positions, estimated risk, concentration (when broker connected) |
| Trades table | **Decisions** — RelayDesk-style status badges where applicable |
| Broker connection | **Connect** — UI in this phase; Alpaca/Robinhood execution wired after API/UI ship |

**Differentiator:** Follow **people** with **per-caller sizing/stops** on a **platform-agnostic behavior layer**; brokers are adapters only.

**RelayDesk gaps worth adopting** (bundle/UI inventory): activity detail drawer, reason-code copy, parse classification chips, trade state badges, signal history on caller profile, daily loss budget panel—see spec § inventory.

### 6.2 Route map (proposed)

| Path | Route file | Primary queries |
|------|------------|-----------------|
| `/` | `index.tsx` → split or redirect | → `/activity` default |
| `/activity` | `activity.tsx` **new** | `v2/activity`, SSE invalidation |
| `/callers` | `callers.tsx` **new** | `v2/callers`, `settings` following |
| `/book` | `book.tsx` **new** (extract from index) | `book`, `portfolio` |
| `/performance` | `performance.tsx` | keep + restyle |
| `/recaps` | `recaps.tsx` | keep until recap ingest retired |
| `/settings` | `settings.tsx` | keep + tighten layout |

Use **file-based routes** ([`src/routes/`](../../client/src/routes/)), `createFileRoute`, loaders where beneficial (Start).

### 6.3 Data layer (`client/src/lib`)

| Module | Change |
|--------|--------|
| [`api.ts`](../../client/src/lib/api.ts) | Add `fetchActivityV2`, `fetchCallerDirectory`, types for ingest rows |
| [`stream.ts`](../../client/src/lib/stream.ts) | SSE events: `activity` / `ingest` invalidate `['activity']` |
| [`following.ts`](../../client/src/lib/following.ts) | UI for caller toggles; map `signalName` labels |
| Query keys | `['activity', cursor]`, `['callers']`, keep `['callouts']` during adapter period |

**React Query:** `keepPreviousData` on activity pagination; staleTime aligned with SSE (same as today’s feed).

**TanStack Table:** Activity and trades as dense tables with optional card view (toggle); column defs in `src/components/activity/`.

### 6.4 UI system

| Area | Approach |
|------|----------|
| Styling | Continue **Tailwind v4** ([`styles.css`](../../client/src/styles.css)); introduce tokens (surface, border, accent) for RelayDesk-like density without copying assets |
| Layout | App shell: sidebar (Activity, Callers, Book, Performance, Settings) + account menu ([`AccountMenu`](../../client/src/components/AccountMenu.tsx)) |
| Components | New `src/components/activity/` (`ActivityRow`, `ActivityFilters`, `SignalBadge`); refactor [`CalloutCard`](../../client/src/components/CalloutCard.tsx) to consume v2 shape |
| Empty / loading | Query `isPending` / `isError` per route; skeleton rows for Activity |
| a11y | Table headers, keyboard nav on Following toggles |

### 6.5 UI migration phases (parallel to backend)

1. **API adapter** — `GET /api/callouts` backed by ingest; **no visual change** (smoke test).
2. **Activity route** — new page on v2; home redirects to Activity.
3. **Callers route** — Following-first; deprecate any “channel” language in UI copy.
4. **Shell + tokens** — sidebar, typography, spacing pass on all routes.
5. **Remove legacy** — drop dual types when v1 feed unused.

### 6.6 Out of scope (UI)

- Embedding RelayDesk iframe or calling their API from the browser.
- Community bot marketplace clone.
- Mobile-native app (responsive web only).

---

## 7. Implementation phases (end-to-end)

| Phase | Backend | Frontend | Ops |
|-------|---------|----------|-----|
| **0** | Spec + ADR + fixtures from JSONL | — | Capture policy in this doc |
| **1** | Migrations `ingest_*`; worker (read-only policy) | — | Deploy worker only |
| **2** | `mapToCallout` + ingest poller + pipeline entry | — | Stale-ingest alert |
| **3** | `GET /api/v2/activity` + `/api/callouts` adapter | `api.ts` + types | — |
| **4** | SSE ingest notifications | `/activity` route + shell | — |
| **5** | Caller upsert + `CallerBehaviorOverride` API | `/callers` + group edit + per-caller forms | — |
| **6** | `resolveBehavior` → `SizedIntent` (no live broker yet) | Book + KPI stubs | — |
| **7** | Decommission listener + `messages` | Polish; wire Alpaca/RH adapters to `SizedIntent` | Remove Discord secrets |

---

## 8. Success criteria

1. Worker runs **only** allowlisted RelayDesk calls (§2) for 24h RTH without mutating endpoints.
2. New RelayDesk **entry** → `ingest_events` → verdict → trade fan-out for Following accounts.
3. Dashboard **Activity** loads from `GET /api/v2/activity`; no client requests to `relaydesk.io`.
4. User can **follow/unfollow Callers** without any RelayDesk bot UI.
5. `messages` and Listener unused in production.

---

## 9. Related docs to add/update

| Doc | Action |
|-----|--------|
| [`docs/specs/0002-relaydesk-ingest.md`](../specs/0002-relaydesk-ingest.md) | Create — domain + stories |
| [`docs/specs/0003-dashboard-relaydesk-ui.md`](../specs/0003-dashboard-relaydesk-ui.md) | Create — routes, components, acceptance |
| [`docs/adr/0003-ingest-events-boundary.md`](../adr/0003-ingest-events-boundary.md) | Create — `ingest_events` vs `messages` |
| [`CONTEXT.md`](../../CONTEXT.md) | Later — glossary: Message → Ingest event where needed |
| [`discord-test/relaydesk-capture/README.md`](../../discord-test/relaydesk-capture/README.md) | Link §2 allowlist |

---

## 10. First PR slice (suggested)

1. `docs/plans/relaydesk-migration-and-ui.md` (this file) + ADR stub.
2. Migration + `relaydesk/worker.ts` with §2 checklist in module header comment.
3. `mapRelayDeskEntryToCallout` + fixture test.
4. `GET /api/v2/activity` (read-only DB).
5. Client: `fetchActivityV2` + minimal `/activity` route behind feature flag env.