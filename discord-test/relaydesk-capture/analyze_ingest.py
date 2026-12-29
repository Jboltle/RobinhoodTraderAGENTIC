#!/usr/bin/env python3
"""Answer ingest questions from RelayDesk capture files: id stability, feed order and volume, cross-source copies.

Read-only, no network. Prints counts, field names and signal names; never message text or ids.
Signal names identify paid sources, so keep the output out of the public repository.

usage: analyze_ingest.py <any mix of *.jsonl captures and relaydesk-api-*.json sweeps>
"""
import bisect, collections, datetime, json, re, sys

C = collections.Counter
DAY, MINUTE = 86400, 60
SEPARATE_SIGHTING_SECONDS = 60
POLL_GAP_SECONDS = 5
SAME_CALL_SECONDS = 60
CHANCE_OFFSET_SECONDS = 3600
WINDOWS = (1, 5, 30, 60, 300, 900)
EXITISH = re.compile(r"exit|trim|sell|sold|clos|reduc|take_profit|stop", re.I)
EXIT_TEXT = re.compile(r"\b(trim\w*|sold|sell\w*|clos(e|ed|ing)|out of|scal\w+ out|stopped|runners?)\b", re.I)


def seconds(iso):
    try:
        return datetime.datetime.fromisoformat(iso.replace("Z", "+00:00")).timestamp()
    except (AttributeError, ValueError):
        return None


def iso(ts):
    return datetime.datetime.fromtimestamp(ts, datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def top(counter, n=25):
    return {str(k): v for k, v in counter.most_common(n)}


def quantiles(values):
    v = sorted(values)
    return {q: round(v[min(len(v) - 1, int(len(v) * q / 100))], 2) for q in (0, 25, 50, 75, 95, 100)} if v else {}


def load(paths):
    """Returns sightings [(seen_at, item)] in file order, full pages [(label, seen_at, items, has_cursor)], and notes."""
    sightings, pages, live, notes = [], [], [], C()
    for path in paths:
        name = path.rsplit("/", 1)[-1]
        if not path.endswith(".jsonl"):
            rest = json.load(open(path, encoding="utf-8")).get("rest", {})
            endpoint = rest.get("endpoints", {}).get("/api/activity", {})
            body = endpoint.get("body")
            if isinstance(body, dict) and isinstance(body.get("items"), list):
                pages.append((name, seconds(rest.get("capturedAt")), body["items"], bool(body.get("nextCursor"))))
                sightings += [(name, seconds(rest.get("capturedAt")), i) for i in body["items"]]
            else:
                notes[f"{name}: activity status {endpoint.get('status')}, no items"] += 1
            continue
        for line in open(path, encoding="utf-8"):
            try:
                row = json.loads(line)
            except ValueError:
                notes["unparseable rows"] += 1
                continue
            at = seconds(row.get("at"))
            if row.get("record") == "event" and row.get("source") == "rest":
                sightings.append((name, at, row.get("raw")))
                live.append((at, bool(row.get("backlog")), row.get("raw")))
            elif row.get("kind") in ("signal_candidate", "activity_item"):
                sightings.append((name, at, row.get("item")))
            elif row.get("kind") == "activity_snapshot" and isinstance(row.get("body"), dict):
                items = row["body"].get("items") or []
                pages.append((f"{name} run start", at, items, bool(row["body"].get("nextCursor"))))
                sightings += [(name, at, i) for i in items]
    sightings = [s for s in sightings if s[1] and isinstance(s[2], dict) and s[2].get("id")]
    return sightings, pages, live, notes


def id_stability(sightings):
    by_id = collections.defaultdict(list)
    for _, at, item in sightings:
        by_id[item["id"]].append((at, item))
    spans, changed, transitions, changed_ids = [], C(), C(), C()
    for seen in by_id.values():
        seen.sort(key=lambda s: s[0])
        span = seen[-1][0] - seen[0][0]
        if span < SEPARATE_SIGHTING_SECONDS:
            continue
        spans.append(span)
        kind = f"{seen[0][1].get('kind')}/{seen[0][1].get('eventType')}"
        changed_ids[f"{kind} re-seen"] += 1
        fields = set()
        for (_, a), (_, b) in zip(seen, seen[1:]):
            for key in set(a) | set(b):
                if a.get(key) != b.get(key):
                    fields.add(key)
                    if key in ("eventType", "state", "reasonCode", "kind"):
                        transitions[f"{key}: {a.get(key)} -> {b.get(key)}"] += 1
        changed.update(fields)
        if fields:
            changed_ids[f"{kind} changed"] += 1
    first_seen_age = [min(s[0] for s in seen) - (seconds(seen[0][1].get("occurredAt")) or 0) for seen in by_id.values() if seconds(seen[0][1].get("occurredAt"))]
    return {
        "distinct_ids": len(by_id),
        "ids_seen_again_over_a_minute_apart": len(spans),
        "minutes_between_first_and_last_sighting": quantiles([s / MINUTE for s in spans]),
        "by_type": top(changed_ids),
        "ids_changed_by_field": top(changed),
        "transitions": top(transitions),
        "age_at_first_sighting": {
            "under_2_min": sum(a < 2 * MINUTE for a in first_seen_age),
            "2_min_to_1_h": sum(2 * MINUTE <= a < 60 * MINUTE for a in first_seen_age),
            "over_1_h": sum(a >= 60 * MINUTE for a in first_seen_age),
        },
    }


def exits(items):
    structured = [i for i in items if any(EXITISH.search(str(i.get(k))) for k in ("eventType", "reasonCode", "reasonCategory", "suggestedAction", "recordScope"))]
    text = [i for i in items if i.get("kind") == "source_observation" and EXIT_TEXT.search(str(i.get("messagePreview") or ""))]
    alert_ids = collections.defaultdict(set)
    for i in items:
        if i.get("alertId"):
            alert_ids[i["alertId"]].add(str(i.get("eventType")))
    return {
        "items_with_an_exit_like_field": top(C(f"{i.get('kind')}/{i.get('eventType')}/{i.get('reasonCode')} contract={bool(i.get('contract'))}" for i in structured)),
        "management_items": top(C(f"{i.get('kind')}/{i.get('eventType')} contract={bool(i.get('contract'))} symbol={bool(i.get('symbol'))} alertId={bool(i.get('alertId'))}" for i in items if i.get("reasonCode") == "management")),
        "text_only_messages_with_exit_words": top(C(str(i.get("reasonCode")) for i in text)),
        "alertIds_with_more_than_one_event_type": top(C(" + ".join(sorted(v)) for v in alert_ids.values() if len(v) > 1)),
    }


def feed(sightings, pages, live, items):
    page_rows = []
    for label, at, page, has_cursor in pages:
        times = [t for t in (seconds(i.get("occurredAt")) for i in page) if t]
        steps = list(zip(times, times[1:]))
        page_rows.append({
            "source": label, "seen_at": iso(at) if at else None, "items": len(page), "has_nextCursor": has_cursor,
            "steps_newer_to_older": sum(a > b for a, b in steps), "equal": sum(a == b for a, b in steps), "steps_older_to_newer": sum(a < b for a, b in steps),
            "hours_covered": round((max(times) - min(times)) / 3600, 2) if times else None,
        })
    polls = []
    for name, at, item in (s for s in sightings if "research" not in s[0] and s[0].endswith(".jsonl")):
        if not polls or polls[-1][0] != name or at - polls[-1][1] > POLL_GAP_SECONDS:
            polls.append([name, at, {}])
        polls[-1][1] = at
        occurred = seconds(item.get("occurredAt"))
        if occurred:
            polls[-1][2][item["id"]] = occurred
    polls = [(name, at, list(times.values())) for name, at, times in polls if times]
    direction = C()
    for a, b in zip(polls, polls[1:]):
        direction["next poll older" if max(b[2]) <= min(a[2]) else "next poll newer" if min(b[2]) >= max(a[2]) else "overlaps"] += 1

    times = sorted(t for t in (seconds(i.get("occurredAt")) for i in items) if t)
    per_day = collections.defaultdict(C)
    for i in items:
        t = seconds(i.get("occurredAt"))
        if t:
            day = datetime.datetime.fromtimestamp(t, datetime.timezone.utc).strftime("%Y-%m-%d %a")
            per_day[day]["all"] += 1
            per_day[day][str(i.get("eventType"))] += 1
    busiest = lambda window: max((bisect.bisect_right(times, t + window) - n for n, t in enumerate(times)), default=0)
    arrived = [(at, i) for at, backlog, i in live if not backlog and isinstance(i, dict)]
    return {
        "pages": page_rows[:30],
        "new_items_per_poll_old_tool": top(C(len(p[2]) for p in polls), 10),
        "old_tool_poll_direction": dict(direction),
        "range": [iso(times[0]), iso(times[-1])] if times else [],
        "longest_gaps_hours": sorted((round((b - a) / 3600, 1) for a, b in zip(times, times[1:])), reverse=True)[:8],
        "items_per_utc_day": {d: dict(c) for d, c in sorted(per_day.items())},
        "busiest": {"30_s": busiest(30), "5_min": busiest(300), "24_h": busiest(DAY)},
        "live_listener": {
            "backlog_rows": sum(b for _, b, _ in live), "arrived_while_listening": len(arrived),
            "arrival_types": top(C(str(i.get("eventType")) for _, i in arrived)),
            "delay_seconds": quantiles([at - seconds(i["occurredAt"]) for at, i in arrived if at and seconds(i.get("occurredAt"))]),
        },
    }


def copies(items):
    entries = [(seconds(i.get("occurredAt")), i) for i in items if i.get("eventType") == "entry" and i.get("contract") and seconds(i.get("occurredAt"))]
    by_contract = collections.defaultdict(list)
    for t, i in sorted(entries, key=lambda e: e[0]):
        by_contract[i["contract"]].append((t, i))
    label = lambda i: str(i.get("signalName") or i.get("title"))
    nearest, chance, pairs, pair_rows, msft = [], 0, collections.defaultdict(list), C(), []
    grouped, multi_source = 0, 0
    for group in by_contract.values():
        for t, i in group:
            others = [(abs(t - u), j) for u, j in group if j.get("signalId") != i.get("signalId")]
            if others:
                gap, j = min(others, key=lambda o: o[0])
                nearest.append((gap, str(i.get("alertPrice")) == str(j.get("alertPrice"))))
            chance += any(CHANCE_OFFSET_SECONDS <= gap <= CHANCE_OFFSET_SECONDS + SAME_CALL_SECONDS for gap, _ in others)
        for n, (t, i) in enumerate(group):
            for u, j in group[n + 1:]:
                if u - t > SAME_CALL_SECONDS:
                    break
                if i.get("signalId") == j.get("signalId"):
                    pair_rows["same source, same contract"] += 1
                    continue
                same_price = str(i.get("alertPrice")) == str(j.get("alertPrice"))
                pairs[" | ".join(sorted((label(i), label(j))))].append((u - t, same_price))
                pair_rows["different source, same contract"] += 1
                for key in set(i) | set(j):
                    if i.get(key) != j.get(key):
                        pair_rows[f"differs: {key}"] += 1
                if i["contract"].startswith("MSFT "):
                    msft.append({"at": iso(t), "contract": i["contract"], "gap_seconds": round(u - t, 3), "same_price": same_price, "same_alertId": i.get("alertId") == j.get("alertId"), "first": label(i), "second": label(j)})
        start, sources = None, set()
        for t, i in group + [(float("inf"), {})]:
            if start is None or t - start > SAME_CALL_SECONDS:
                grouped += bool(sources)
                multi_source += len(sources) > 1
                start, sources = t, set()
            sources.add(i.get("signalId"))
    return {
        "entries": len(entries),
        "distinct_contracts": len(by_contract),
        f"calls_after_grouping_same_contract_within_{SAME_CALL_SECONDS}s": grouped,
        "of_those_from_more_than_one_source": multi_source,
        "entries_with_a_copy_from_another_source": {f"within_{w}s": {"any_price": sum(g <= w for g, _ in nearest), "same_price": sum(g <= w and p for g, p in nearest)} for w in WINDOWS},
        "chance_baseline_same_width_window_one_hour_away": chance,
        "pair_details": top(pair_rows, 60),
        "source_pairs": {k: {"copies": len(v), "same_price": sum(p for _, p in v), "gap_seconds": quantiles([g for g, _ in v])} for k, v in sorted(pairs.items(), key=lambda p: -len(p[1]))[:12]},
        "entries_per_source": top(C(label(i) for _, i in entries), 20),
        "msft_pairs": msft[:20],
    }


def main():
    sightings, pages, live, notes = load(sys.argv[1:])
    latest = {}
    for _, _, item in sorted(sightings, key=lambda s: s[1]):
        latest[item["id"]] = item
    items = list(latest.values())
    print(json.dumps({
        "input_notes": top(notes), "id_stability": id_stability(sightings), "exits": exits(items),
        "feed": feed(sightings, pages, live, items), "copies": copies(items),
    }, indent=1, default=str))


main()
