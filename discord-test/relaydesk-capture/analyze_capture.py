#!/usr/bin/env python3
"""Aggregate RelayDesk capture files. Read-only; prints counts, never message text, names or ids.

usage: analyze_capture.py <relaydesk-signals.jsonl> [<relaydesk-api.json>]
"""
import collections, datetime, json, re, statistics, sys

C = collections.Counter
WORDS = {
    "average": re.compile(r"\b(averag\w*|avg|add(ed|ing)?|doubl\w+ down)\b", re.I),
    "exit_or_trim": re.compile(r"\b(trim\w*|sold|sell\w*|clos(e|ed|ing)|out of|scal\w+ out|stopped|runners?)\b", re.I),
}
EXITISH = re.compile(r"exit|trim|sell|sold|clos|reduc|take_profit|stop", re.I)
NEAR_SECONDS = 120


def seconds(iso):
    return datetime.datetime.fromisoformat(iso.replace("Z", "+00:00")).timestamp()


def top(counter, n=25):
    return {str(k): v for k, v in counter.most_common(n)}


def quantiles(values):
    if len(values) < 2:
        return values
    v = sorted(values)
    return {q: round(v[min(len(v) - 1, int(len(v) * q / 100))], 4) for q in (0, 5, 25, 50, 75, 95, 100)}


def main():
    items, versions, sightings = {}, collections.defaultdict(set), C()
    changed, row_kinds, first_lag, trades_shape = C(), C(), [], C()
    ws_shapes = C()

    def add(item, at):
        if not isinstance(item, dict) or not item.get("id"):
            return
        iid = item["id"]
        sightings[iid] += 1
        old = items.get(iid)
        if old:
            for k in set(old) | set(item):
                if old.get(k) != item.get(k):
                    changed[k] += 1
        elif at and item.get("occurredAt"):
            first_lag.append(seconds(at) - seconds(item["occurredAt"]))
        items[iid] = item
        versions[iid].add(tuple(str(item.get(k)) for k in ("eventType", "occurredAt", "signalId", "contract", "alertPrice", "alertId")))

    with open(sys.argv[1], encoding="utf-8") as f:
        for line in f:
            try:
                row = json.loads(line)
            except ValueError:
                row_kinds["<unparseable>"] += 1
                continue
            if row.get("record"):  # listen-signals.mjs rows (PR #27)
                row_kinds[f"{row['record']} {row.get('source')} {row.get('kind') or row.get('status')}"] += 1
                raw = row.get("raw")
                if row.get("source") == "ws" and isinstance(raw, dict):
                    data = raw.get("data")
                    ws_shapes[f"event={raw.get('event') or raw.get('type')} keys={sorted(raw)} data={sorted(data) if isinstance(data, dict) else type(data).__name__}"] += 1
                elif row["record"] == "event":
                    add(raw, None if row.get("backlog") else row.get("at"))
                continue
            row_kinds[row.get("kind")] += 1
            add(row.get("item"), row.get("at"))
            body = row.get("body")
            if row.get("kind") == "trades_poll":
                rows = body if isinstance(body, list) else next((v for v in body.values() if isinstance(v, list)), []) if isinstance(body, dict) else []
                trades_shape[f"rows={len(rows)} top={sorted(body) if isinstance(body, dict) else type(body).__name__}"] += 1
                for t in rows[:1]:
                    trades_shape["row keys: " + ",".join(sorted(t)) if isinstance(t, dict) else "row"] += 1
            elif isinstance(body, dict):
                for item in body.get("items") or []:
                    add(item, row.get("at"))

    api = {}
    if len(sys.argv) > 2:
        rest = json.load(open(sys.argv[2], encoding="utf-8")).get("rest", {})
        for path, r in rest.get("endpoints", {}).items():
            body = r.get("body")
            api[path] = {"status": r.get("status"), "keys": sorted(body) if isinstance(body, dict) else f"{type(body).__name__}[{len(body) if body else 0}]"}
            if isinstance(body, list) and body and isinstance(body[0], dict):
                api[path]["row_keys"] = sorted(body[0])
            if path == "/api/activity" and isinstance(body, dict):
                for item in body.get("items") or []:
                    add(item, rest.get("capturedAt"))

    all_items = list(items.values())
    entries = [i for i in all_items if i.get("eventType") == "entry"]
    sources = [i for i in all_items if i.get("kind") == "source_observation"]
    unknown = [i for i in all_items if i.get("eventType") == "unknown"]

    out = {"rows_by_kind": top(row_kinds), "distinct_items": len(items)}
    out["occurredAt_range"] = [f(i["occurredAt"] for i in all_items if i.get("occurredAt")) for f in (min, max)] if items else []
    out["kind_x_eventType"] = top(C(f"{i.get('kind')} / {i.get('eventType')}" for i in all_items))
    out["state"] = top(C(i.get("state") for i in all_items))
    out["reasonCode_x_eventType"] = top(C(f"{i.get('reasonCode')} / {i.get('eventType')}" for i in all_items), 60)
    out["reasonCategory"] = top(C(i.get("reasonCategory") for i in all_items))
    out["source_titles"] = top(C(i.get("title") for i in sources))
    out["keys_by_kind"] = {k: top(C(key for i in all_items if i.get("kind") == k for key in i), 60) for k in {str(i.get("kind")) for i in all_items}}

    out["Q1_exits"] = {
        "values_that_look_like_exits": top(C(f"{k}={i.get(k)}" for i in all_items for k in ("eventType", "kind", "state", "reasonCode", "reasonCategory", "alertPriceSource", "recordScope", "suggestedAction", "direction") if EXITISH.search(str(i.get(k))))),
        "source_text_mentions_exit_or_trim_by_reason": top(C(i.get("reasonCode") for i in sources if WORDS["exit_or_trim"].search(i.get("messagePreview") or ""))),
        "source_items_with_symbol_or_contract": top(C(f"{i.get('reasonCode')} symbol={bool(i.get('symbol'))} contract={bool(i.get('contract'))}" for i in sources)),
        "source_preview_truncated": top(C(i.get("messagePreviewTruncated") for i in sources)),
        "unknown_items": top(C(f"kind={i.get('kind')} state={i.get('state')} reason={i.get('reasonCode')} symbol={bool(i.get('symbol'))} contract={bool(i.get('contract'))} direction={i.get('direction')} price={bool(i.get('alertPrice'))} alertId={bool(i.get('alertId'))}" for i in unknown)),
    }

    by_signal = collections.defaultdict(list)
    by_position = collections.defaultdict(list)
    for e in entries:
        if e.get("occurredAt"):
            by_signal[e.get("signalId")].append(seconds(e["occurredAt"]))
            if e.get("contract"):
                by_position[(e.get("signalId"), e["contract"])].append(seconds(e["occurredAt"]))

    def near(i):
        t = seconds(i["occurredAt"])
        return any(abs(t - s) <= NEAR_SECONDS for s in by_signal[i.get("signalId")])

    repeats = [sorted(v) for v in by_position.values() if len(v) > 1]
    gaps = [b - a for v in repeats for a, b in zip(v, v[1:])]
    out["Q2_averages"] = {
        "entries": len(entries),
        "distinct_caller_and_contract": len(by_position),
        "caller_and_contract_with_repeat_entries": len(repeats),
        "repeat_entry_gap_seconds": quantiles(gaps),
        "repeat_gaps_under_60s": sum(g < 60 for g in gaps),
        "source_text_mentions_average_by_reason": top(C(i.get("reasonCode") for i in sources if WORDS["average"].search(i.get("messagePreview") or ""))),
        f"those_with_an_entry_within_{NEAR_SECONDS}s": top(C(near(i) for i in sources if WORDS["average"].search(i.get("messagePreview") or ""))),
        f"exit_or_trim_text_with_an_entry_within_{NEAR_SECONDS}s": top(C(near(i) for i in sources if WORDS["exit_or_trim"].search(i.get("messagePreview") or ""))),
        "entry_fields_naming_an_average": [k for k in {k for e in entries for k in e} if re.search(r"average|addition|scale", k, re.I)],
    }

    ids_by_alert = collections.defaultdict(set)
    for i in all_items:
        if i.get("alertId"):
            ids_by_alert[i["alertId"]].add(i["id"])
    out["Q3_ids"] = {
        "ids_seen_more_than_once": sum(n > 1 for n in sightings.values()),
        "ids_whose_identity_fields_differ": sum(len(v) > 1 for v in versions.values()),
        "fields_that_changed_between_sightings": top(changed),
        "alertIds": len(ids_by_alert),
        "alertIds_shared_by_several_ids": sum(len(v) > 1 for v in ids_by_alert.values()),
        "id_prefixes": top(C(re.sub(r"[^:]+$", "*", i["id"]) for i in all_items)),
    }

    prices, ratios, equal_strike, shapes = [], [], 0, C()
    for e in entries:
        text = e.get("contract")
        shapes[re.sub(r"\d", "9", re.sub(r"^[A-Z.]+", "SYM", str(text)))] += 1
        m = re.match(r"^\S+ \d{4}-\d\d-\d\d (\d+(?:\.\d+)?) (?:CALL|PUT)$", str(text))
        try:
            price = float(e.get("alertPrice"))
        except (TypeError, ValueError):
            continue
        prices.append(price)
        if m:
            strike = float(m.group(1))
            ratios.append(price / strike)
            equal_strike += price == strike
    out["Q4_alertPrice"] = {
        "entries_with_price": len(prices),
        "price_quantiles": quantiles(prices),
        "price_over_strike_quantiles": quantiles(ratios),
        "price_over_strike_above_half": sum(r > 0.5 for r in ratios),
        "price_equals_strike": equal_strike,
        "price_type": top(C(type(e.get("alertPrice")).__name__ for e in entries)),
        "alertPriceSource": top(C(e.get("alertPriceSource") for e in entries)),
        "alertPriceMissingReason": top(C(e.get("alertPriceMissingReason") for e in entries)),
        "alertPriceHigh_type": top(C(type(e.get("alertPriceHigh")).__name__ for e in entries)),
        "contract_shapes": top(shapes),
        "contract_vs_direction": top(C(f"{str(e.get('contract')).split(' ')[-1] if e.get('contract') else None} / {e.get('direction')}" for e in entries)),
        "entries_missing": {k: sum(not e.get(k) for e in entries) for k in ("symbol", "contract", "direction", "alertPrice", "alertId")},
    }
    out["seconds_from_occurredAt_to_first_seen"] = quantiles(first_lag)
    out["ws_frames"] = top(ws_shapes)
    out["trades_poll"] = top(trades_shape)
    out["api_endpoints"] = api
    print(json.dumps(out, indent=1, default=str))


main()
