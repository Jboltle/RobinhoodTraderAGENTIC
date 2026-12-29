# Ingest health alerts

Ingest can stop without anything looking broken: the dashboard loads, `/health` answers `{"ok":true}`, and no callouts arrive. Two [Healthchecks.io](https://healthchecks.io) checks cover that.

| Check | Question it answers | Reported by | Fails when |
| --- | --- | --- | --- |
| `worker-contact` | Is the ingest worker alive and reaching its upstream? | The ingest worker | No successful upstream response for 5 minutes, at any hour |
| `ingest-freshness` | Are rows landing in our database? | The trader | No new row for 60 minutes of market hours |

**Status.** `ingest-freshness` runs today and reads `messages`. `worker-contact` is written and tested, but nothing calls it until the RelayDesk worker lands ([below](#connecting-the-relaydesk-worker)).

## Design

**Why Healthchecks and not log alerts.** A crashed process logs nothing. Healthchecks alerts when we send a failure and also when we stop sending, so it covers a crash, a failed deploy and a Railway outage. Each change of state is also logged, under scope `ops:health`.

**Why Railway's healthcheck is not enough.** Railway keeps requesting `/health` and restarts a replica that stops answering. The trader still answers `ok` when its database is unreachable or ingest has died.

**Why two checks.** A quiet room and a dead worker look the same in the database. `worker-contact` tells them apart, and it alerts within minutes at any hour. `ingest-freshness` is slower, but it catches a worker that looks healthy and stores nothing.

| Failure | `worker-contact` | `ingest-freshness` |
| --- | --- | --- |
| Worker crashed or not deployed | Alerts | Alerts |
| RelayDesk login expired (401s) | Alerts | Alerts |
| Worker connected, but events are dropped or their shape changed | Quiet | Alerts |
| Trader crashed, or its database is down | Quiet | Alerts, because pings stop |
| Quiet room | Quiet | Alerts if it outlasts the threshold |

How `ingest-freshness` decides:

- It judges only when the market has been open for the whole window, so the first possible alert is at 10:30 ET with the default threshold.
- Weekends and the 2027 NYSE holidays are skipped. Add later years to `MARKET_HOLIDAYS` in [`ingestHealth.ts`](../../server/src/ops/ingestHealth.ts); a missing date causes a false alert. Early closes are not modelled, so 26 November 2027 can alert falsely after 13:00 ET.
- Once failing, it stays failing until a row arrives. The market closing does not count as a recovery. A trader restart outside market hours does clear it, until the next session.
- If the database cannot be read, it sends nothing. A short blip stays inside the grace time, and a longer one alerts.

## Environment variables

| Variable | Set on | Default | Meaning |
| --- | --- | --- | --- |
| `HEALTHCHECKS_INGEST_URL` | Trader, production only | Unset: alert off | Ping URL of the `ingest-freshness` check |
| `HEALTHCHECKS_WORKER_URL` | Ingest worker, production only | Unset: alert off | Ping URL of the `worker-contact` check |
| `INGEST_STALE_AFTER_MINUTES` | Trader | `60` | Market-hours silence that counts as stale. Above 0, below 390 |

Treat the URLs as secrets: anyone who has one can keep the check green. For the same reason, never put a production URL in a local `.env` or on staging. A malformed URL or threshold stops the process at boot.

## Setup

1. In Healthchecks, create the two checks, each with a Simple schedule: **Period 1 minute, Grace 5 minutes**.
2. Under **Filtering Rules**, set a paused check to ignore pings. By default the next ping un-pauses it, which defeats pausing for maintenance.
3. Add a notification channel. SMS and phone calls need a paid Healthchecks plan.
4. In Railway, open production's `RobinhoodTradingServer` and add `HEALTHCHECKS_INGEST_URL`. Do not add it on Staging, which ingests nothing and sleeps when idle.
5. Deploy, then look for `stale-ingest alert is on` in the boot log and for pings on the check's page. `Healthchecks did not accept the ping: 200 OK (not found)` in the log means the URL is wrong.
6. Test the notification from the check's page, or with `curl -X POST "<ping URL>/fail"`. The next healthy ping clears it.

[`.railway/railway.ts`](../../.railway/railway.ts) already lists `HEALTHCHECKS_INGEST_URL` for production as `preserve()`. Set the value in Railway first, then confirm `railway config plan --environment production` reports no changes. If you also set `INGEST_STALE_AFTER_MINUTES`, add it to that file the same way.

## Choosing the threshold

The default comes from Discord data: from 1 to 13 October 2026, the longest market-hours silence was 43 minutes across 14 channels ([report](../reports/2026-10-13-trading-forensics.md)). That counted every message. RelayDesk sends only trade alerts, so expect longer gaps. After about a week of RelayDesk data, run this and set the threshold above the longest normal gap:

```sql
with session as (
  select captured_at at time zone 'America/New_York' as at from ingest_events
), marks as (
  select at from session where at::time between '09:30' and '16:00' and extract(isodow from at) < 6
  union all
  select distinct at::date + time '16:00' from session where extract(isodow from at) < 6
), gaps as (
  select at::date as day,
         at - lag(at, 1, at::date + time '09:30') over (partition by at::date order by at) as silence
    from marks
)
select day, max(silence) as longest_silence from gaps group by day order by longest_silence desc;
```

A day with no rows at all does not appear in the result.

## Connecting the RelayDesk worker

**In the worker**, start the reporter at boot and mark each successful contact:

```ts
const health = startWorkerHealth(config.healthchecksWorkerUrl);

// After every 2xx from GET /api/activity, even an empty page, and every WebSocket frame:
health.markContact();
```

Do not mark contact on an error, a 401 or a Firebase token refresh alone. An expired login has to go stale. Then set `HEALTHCHECKS_WORKER_URL` on the worker's Railway service, and list it in `railway.ts` when that service is added.

**In the trader**, change `latestIngestAt()` in [`db.ts`](../../server/src/trader/db.ts) to read the newest `ingest_events.captured_at`, and add an index on that column, because the query runs once a minute. Do not sort by `occurred_at` as the `messages` version does with `sent_at`: it can be null, and an event without a time would not count as ingest.

## When an alert fires

| Alert | Look at |
| --- | --- |
| `worker-contact` reported a failure | Worker logs for 401s (login expired: replace the refresh token), 429s or connection errors. Check that RelayDesk itself loads. |
| `worker-contact` stopped pinging | Whether the worker's Railway deployment is running, and its last log lines. |
| `ingest-freshness` reported a failure | `worker-contact` first. If that is healthy, compare RelayDesk's Activity page with our newest rows. New items there and none here means the worker is dropping them. Nothing new there means a quiet room. |
| `ingest-freshness` stopped pinging | Whether the trader is running, and its log for `health ping not delivered`, which gives the cause. |

While ingest is down, new callouts and exits do not arrive. Check open positions by hand.
