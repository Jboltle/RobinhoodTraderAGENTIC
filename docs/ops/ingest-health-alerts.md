# Ingest health alerts

Ingest can stop without anything looking broken: the dashboard loads, `/health` answers `{"ok":true}`, and no callouts arrive. Four [Healthchecks.io](https://healthchecks.io) checks cover that.

| Check | Question it answers | Reported by | Alerts when |
| --- | --- | --- | --- |
| `worker-contact` | Is the ingest worker alive, reading its upstream and storing? | The ingest worker | No completed fetch for 5 minutes, at any hour, or the worker stops reporting |
| `ingest-freshness` | Are rows landing in our database? | The trader | No new row for 60 minutes of market hours, or the trader stops reporting |
| `worker-notices` | Is ingest missing a period, could it not store an event, or does a RelayDesk feed need a look? | The ingest worker | Each time a gap is found, and at every start until it is acknowledged. Also when a catch-up makes no progress for 10 minutes, for each event the database refuses, and for a [new, renamed or unknown feed](relaydesk-feeds.md) |
| `trader-notices` | Is an outage still going on? | The trader | Each time ingest is still stale after another 60 market minutes |

**Where they run.** Only in `callout-trader`, the Railway environment for the RelayDesk version, which deploys the `relaydesk` branch. Never set them on `production`: the live trader no longer gets callouts, so its alerts would fire constantly.

**Status.** Nothing is switched on yet. The RelayDesk worker's alerts are ready for when it is deployed. The trader's must wait, because it still reads `messages`. See [Moving to the RelayDesk version](#moving-to-the-relaydesk-version).

## Design

**Why Healthchecks and not log alerts.** A crashed process logs nothing. Healthchecks alerts when we send a failure and also when we stop sending, so it covers a crash, a failed deploy and a Railway outage. Changes of state are also logged, under scope `ops:health`.

**Why Railway's healthcheck is not enough.** Railway requests `/health` and restarts a replica that stops answering. The trader still answers `ok` when its database is unreachable or ingest has died.

**Why both a worker and a database check.** A quiet room and a dead worker look the same in the database. `worker-contact` tells them apart, and it alerts within minutes at any hour. `ingest-freshness` is slower, but it catches a worker that looks healthy and stores nothing.

| Failure | `worker-contact` | `ingest-freshness` |
| --- | --- | --- |
| Worker crashed, crash-looping or not deployed | Alerts | Alerts |
| RelayDesk login expired | Alerts | Alerts |
| Database locked or refusing the worker's writes | Alerts | Alerts |
| Worker connected, but events are dropped or their shape changed | Quiet | Alerts |
| Trader crashed, or its database is down | Quiet | Alerts, because pings stop |
| Quiet room | Quiet | Alerts if it outlasts the threshold |

How the checks decide:

- **Booting proves nothing.** The worker sends no ping until its first completed fetch, and every process waits 3 minutes before its first ping. One that keeps crashing sooner than that goes silent and alerts. One that runs longer between crashes can stay green, but it is storing events in between.
- **Contact means stored.** The worker counts a fetch only when the database has taken everything new in it. Reads and socket traffic carry on while the database is locked, so they do not count.
- **Freshness depends only on the newest row and the clock.** It counts the market-open time since that row. A restart, the closing bell or a second trader cannot turn an outage green; only a new row can.
- **Silence carries over the close.** With the default threshold, ingest that dies before 15:00 ET alerts by the close. If it dies at 15:05 the alert comes at about 09:35 the next session, and if it dies at 15:59, at about 10:30. Rows cannot show an outage before the open, because none are expected then. Only `worker-contact` can.
- **A long outage alerts more than once.** Healthchecks notifies when a check changes state and is then quiet while it stays down. A false alarm on a quiet afternoon would hide an outage the next morning, so the trader also sends a notice for each further 60 market minutes of silence. A restart can repeat one, but does not skip it.
- **Notices are retried for a day.** If Healthchecks is unreachable, the process retries every minute for 10 minutes and then every 5 minutes. A late notice says when it was raised. Unsent notices are held in memory, so a restart loses them. The worker sends its gaps again at the next start; the trader sends its next reminder when it is due.
- **An unreadable database sends nothing.** A short blip stays inside the grace time, and a longer one alerts.
- **The calendar ends in 2029.** [`marketCalendar.ts`](../../server/src/ops/marketCalendar.ts) lists NYSE holidays and early closes for 2027 to 2029. A missing date causes a false alert.

## Environment variables

| Variable | Set on | Default | Meaning |
| --- | --- | --- | --- |
| `HEALTHCHECKS_INGEST_URL` | Trader in `callout-trader`, **only once it reads `ingest_events`** | Unset: alert off | Ping URL of `ingest-freshness` |
| `HEALTHCHECKS_WORKER_URL` | Ingest worker in `callout-trader` | Unset: alert off | Ping URL of `worker-contact` |
| `HEALTHCHECKS_NOTICE_URL` | Both in `callout-trader`, **a different URL on each** | Unset: one-off alerts off | Ping URL of `worker-notices` on the worker and `trader-notices` on the trader |
| `INGEST_STALE_AFTER_MINUTES` | Trader in `callout-trader` | `60` | Market-hours silence that counts as stale, 5 to 390 |

A malformed URL turns that one alert off and logs `ALERT IS OFF`. A threshold that is not a number from 5 to 390 logs an error and uses 60. Neither stops the process.

Treat the URLs as secrets: anyone who has one can keep the check green. For the same reason, never put a real one in a local `.env`, on `Staging` or on `production`.

## Setup

1. In Healthchecks, create the four checks with a Simple schedule:

| Check | Period | Grace | When paused |
| --- | --- | --- | --- |
| `worker-contact`, `ingest-freshness` | 1 minute | 5 minutes | Ignore pings (under **Filtering Rules**), or the next ping un-pauses it during maintenance |
| `worker-notices`, `trader-notices` | 1 minute | 1 minute | Accept pings, which is the default, or a paused check drops the next notice |

2. Add a notification channel to all four. Do not share one notices check: two alerts sent at the same moment can merge into one. SMS and phone calls need a paid Healthchecks plan. Each notice re-arms its check first, so turn off "up" notifications for the notices checks if the channel allows it.
3. List the variables in [`.railway/railway.ts`](../../.railway/railway.ts), for `callout-trader` only. Do this first: `railway config apply` deletes a variable that was set by hand and is not in the file. That includes `INGEST_STALE_AFTER_MINUTES`, if you set it. `RelayDeskWorker` and `isCalloutTrader` come from [#40](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/40).

```ts
// RelayDeskWorker, which exists only in callout-trader
HEALTHCHECKS_WORKER_URL: preserve(),
HEALTHCHECKS_NOTICE_URL: preserve(),

// RobinhoodTradingServer. Add this once the trader reads ingest_events.
...(isCalloutTrader ? { HEALTHCHECKS_INGEST_URL: preserve(), HEALTHCHECKS_NOTICE_URL: preserve() } : {}),
```

4. In Railway, open the `callout-trader` environment and set the values. A service has to exist before it can hold variables.
   - **Worker:** set both as soon as the service exists.
   - **Trader:** leave both unset until it reads `ingest_events` and the first event is stored. Until then `ingest-freshness` would alert constantly.

   Then check that `railway config plan --environment callout-trader` does not plan to delete them. It gives no warning about a `preserve()` variable that was never set.
5. Deploy, and **confirm that `worker-contact` receives pings**, and `ingest-freshness` once the trader's URL is set. A check that has never been pinged never alerts. `Healthchecks did not accept the ping: 200 OK (not found)` in the log means the URL is wrong.
6. Test the notifications with `curl -X POST "<ping URL>/fail"`. The next healthy ping clears `worker-contact` and `ingest-freshness`.

A notices check stays down after a notice. That is normal, and pausing it in Healthchecks acknowledges it. The next notice still gets through.

## Choosing the threshold

The default comes from Discord data: from 1 to 13 October 2026, the longest market-hours silence was 43 minutes across 14 channels ([report](../reports/2026-10-13-trading-forensics.md)). That counted every message. RelayDesk sends only trade alerts, so expect longer gaps and some false alarms at first. After about a week of RelayDesk data, run this and set the threshold above the longest normal gap:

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

A day with no rows at all does not appear in the result. The check also adds the end of one session to the start of the next, which this query does not.

## Moving to the RelayDesk version

The RelayDesk version is built in this repo on the `relaydesk` branch and runs in the Railway environment `callout-trader`, with its own database. The live trader on `main` does not change.

**1. The worker's alerts need no code change.** `relaydesk/index.ts` already reports its own health and its gaps:

```ts
const health = startWorkerHealth(isDryRun ? null : workerPingUrl());
const alerts = createOneOffAlerts(isDryRun ? null : noticePingUrl());

health.markContact(); // when a fetch has finished and its events are stored
void alerts.send(summary); // for each gap; it never rejects, so there is nothing to await
```

Never call `markContact` for a read alone or for socket traffic. The check would stay green while the database is locked and nothing is stored.

**2. The trader has to read the newest row from `ingest_events`.** `startIngestMonitor` takes a function that returns the time, so only that function changes:

```ts
startIngestMonitor({
  ...ingestAlertSettings(),
  latestRowAt: () => db.latestIngestAt(), // newest ingest_events.captured_at
  oneOffAlerts: createOneOffAlerts(noticePingUrl()),
});
```

The query is `select captured_at from ingest_events order by captured_at desc limit 1`, which the index on `captured_at` in [#23](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/23) serves. Do not use `occurred_at`: it is RelayDesk's time, and it can be null.

**3. Only then set the trader's variables.** Set `HEALTHCHECKS_INGEST_URL` and the trader's `HEALTHCHECKS_NOTICE_URL` after that change is deployed and the first event is stored. An empty table counts as stale.

## When an alert fires

| Alert | Look at |
| --- | --- |
| `worker-contact` reported a failure | Worker logs for `INGEST STOPPED` (login expired: replace the refresh token), 429s, connection errors or database errors. Check that RelayDesk itself loads. |
| `worker-contact` stopped pinging | Whether the worker's Railway deployment is running or crash-looping, and its last log lines. |
| `ingest-freshness` reported a failure | `worker-contact` first. If that is healthy, compare RelayDesk's Activity page with our newest rows. New items there and none here means the worker is dropping them. Nothing new there means a quiet room. |
| `ingest-freshness` stopped pinging | Whether the trader is running, and its log for `health ping not delivered`, which gives the cause. |
| `worker-notices`: `CATCH-UP STALLED` | RelayDesk's Activity page since the time named, for exits. Then the worker's log: 429s, failed fetches, or `an event breaks a database rule`. The worker tries again, but not forever: an `INGEST GAP` alert says when it gives up. With a broken rule that can be minutes after this alert, so fix the rule first. |
| `worker-notices`: `INGEST GAP` | RelayDesk's Activity page for the period named, for calls and exits we never read. Then set `acknowledged_at` on its `ingest_gaps` row, or the next start repeats it. |
| `worker-notices`: `EVENT REFUSED` | After the first alert, later refusals come together every 5 minutes. The Caller's recent messages in RelayDesk. We stored the event without its content, so nothing trades on it. If it is an exit, check who holds that trade. Then look up the error code in the PostgreSQL docs: a refusal repeats for every event with the same problem. Last, [clear it](#clearing-a-refused-event). |
| `worker-notices`: `FEED ADDED`, `FEED RENAMED`, `UNKNOWN FEED` | [RelayDesk feeds](relaydesk-feeds.md#when-an-alert-names-a-feed) |
| `trader-notices`: `Still stale` | As for `ingest-freshness`. The outage or quiet spell has not ended. |

While ingest is down, new callouts and exits do not arrive. Check open positions by hand.

### Clearing a refused event

It may have been an entry in any ticker. Until it is cleared, every exit of that Caller that names only a ticker is flagged instead of copied, and the 90-day cleanup keeps the event. Clear it once no later exit can mean it, because it was no trade or that trade is closed:

```sql
update ingest_verdicts set acknowledged_at = now()
where code = 'refused_by_database'
  and ingest_event_id = (select id from ingest_events where external_id = 'the-event-id');
```
