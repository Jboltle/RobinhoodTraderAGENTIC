#!/usr/bin/env python3
"""How far apart do different sources send the same contract, and does the socket announce entries?

Read-only, no network, writes nothing. Prints counts, times, file names, frame names and signal names; never
contracts, symbols, prices, ids or message text. Signal names identify paid sources, so keep the output private.

usage: check_copies_and_socket.py <any capture .json and .jsonl files>
"""
import collections, datetime, json, re, sys

C, DD = collections.Counter, collections.defaultdict
SIGNAL_FRAMES = {"signal_received", "signal_rejected"}
BUCKETS = (("under 20s", 0, 20), ("20s to 60s", 20, 60), ("1 to 5 min", 60, 300))
SHIFT = 3600
MATCH_SECONDS = (5, 15, 60)


def seconds(iso):
    try:
        return datetime.datetime.fromisoformat(re.sub(r"(\.\d{6})\d+", r"\1", str(iso)).replace("Z", "+00:00")).timestamp()
    except ValueError:
        return None


def clock(t):
    return datetime.datetime.fromtimestamp(t, datetime.timezone.utc).strftime("%Y-%m-%d %H:%M:%S") if t else None


def rows(path):
    with open(path, encoding="utf-8") as handle:
        if not path.endswith(".jsonl"):
            yield json.load(handle)
            return
        for line in handle:
            try:
                yield json.loads(line)
            except ValueError:
                continue


def walk(value):
    """Every object in a row, including JSON kept as text, such as saved socket payloads."""
    if isinstance(value, str) and value[:1] in "{[" and len(value) > 2:
        try:
            value = json.loads(value)
        except ValueError:
            return
    if isinstance(value, dict):
        yield value
        for child in value.values():
            yield from walk(child)
    elif isinstance(value, list):
        for child in value:
            yield from walk(child)


def is_socket_row(row):
    return isinstance(row, dict) and (row.get("source") == "ws" or str(row.get("kind", "")).startswith("websocket"))


def bucket(gap):
    return next((name for name, low, high in BUCKETS if low <= gap < high or (high == 60 and gap == 60) or gap == high == 300), None)


def base(name):
    return re.sub(r"\s*(?:\u2014\s*(?:High Risk|Speculative)|\(Testing\))", "", name).replace(" Bot", " Alerts").strip()


def copies(entries):
    by_contract = DD(list)
    for e in entries:
        if e.get("contract"):
            by_contract[e["contract"]].append(e)
    pairs, chance, prices, sources, touched, own = C(), C(), DD(C), DD(C), DD(set), C()
    unrelated = C()
    for group in by_contract.values():
        group.sort(key=lambda e: e["at"])
        for i, a in enumerate(group):
            for b in group[i + 1:]:
                gap = b["at"] - a["at"]
                if gap > SHIFT + 300:
                    break
                same_signal = a["signalId"] == b["signalId"]
                if bucket(gap):
                    if same_signal:
                        own[bucket(gap)] += 1
                        continue
                    pairs[bucket(gap)] += 1
                    pa, pb = a.get("alertPrice"), b.get("alertPrice")
                    prices[bucket(gap)]["a price is missing" if not (pa and pb) else "same price" if float(pa) == float(pb) else "within 10%" if abs(float(pa) - float(pb)) <= .1 * max(float(pa), float(pb)) else "over 10% apart"] += 1
                    sources[bucket(gap)][f"{a['signalName']} then {b['signalName']}"] += 1
                    touched[bucket(gap)].update((a["id"], b["id"]))
                    unrelated[bucket(gap)] += base(a["signalName"]) != base(b["signalName"])
                elif not same_signal and bucket(abs(gap - SHIFT)):
                    chance[bucket(abs(gap - SHIFT))] += .5  # Both sides of the shifted window, so halve.
    merged, sizes = 0, C()
    for group in by_contract.values():
        run = [group[0]]
        for e in group[1:] + [None]:
            if e and e["at"] - run[0]["at"] <= 60:
                run.append(e)
                continue
            if len(run) > 1:
                sizes[len(run)] += 1
                merged += len(run) - 1
            run = [e]
    show = lambda t: {k: dict(v.most_common()) for k, v in t.items()}
    return {"entries_with_a_contract": sum(map(len, by_contract.values())), "pairs_from_different_signals": {b[0]: pairs[b[0]] for b in BUCKETS},
            "expected_by_chance_one_hour_apart": {b[0]: chance[b[0]] for b in BUCKETS}, "entries_involved": {k: len(v) for k, v in touched.items()},
            "pairs_whose_base_source_differs": dict(unrelated), "prices": show(prices), "source_pairs": show(sources), "pairs_from_the_same_signal": dict(own),
            "a_60s_rule_would_drop": merged, "size_of_groups_it_would_merge": dict(sizes)}


def main():
    entries, per_file, frames, not_connected = {}, {}, {}, C()
    for path in sys.argv[1:]:
        seen, names, times, unreadable = C(), C(), [], 0
        file_frames = {}
        try:
            for row in rows(path):
                if isinstance(row, dict) and row.get("kind") == "trades_poll":
                    continue
                socket = is_socket_row(row)
                stamp = seconds(row.get("at")) if socket else None
                if stamp:
                    times.append(stamp)
                    seen[f"{row.get('record') or ''} {row.get('kind') or ''}".strip()] += 1
                saved = row.get("websocket") if isinstance(row, dict) and not socket else None
                if isinstance(saved, dict):
                    if saved.get("skipped"):
                        not_connected[str(saved.get("reason") or "skipped")[:60]] += 1
                    for frame in saved.get("frames") or []:
                        if isinstance(frame, dict) and seconds(frame.get("at")):
                            times.append(seconds(frame["at"]))
                            seen[f"sweep {frame.get('kind')}"] += 1
                            names.update(o["type"] for o in walk(frame.get("payload")) if isinstance(o.get("type"), str))
                for obj in walk(row):
                    if obj.get("eventType") == "entry" and obj.get("id") and seconds(obj.get("occurredAt")):
                        entries[obj["id"]] = {**obj, "at": seconds(obj["occurredAt"]), "signalName": str(obj.get("signalName"))}
                    event = obj.get("event")
                    if isinstance(event, str) and "data" in obj:
                        names[event] += 1
                        if event in SIGNAL_FRAMES and isinstance(obj["data"], dict):
                            at = seconds(obj.get("ts")) or stamp
                            file_frames[(event, str(obj.get("ts")), str(obj.get("trace_id")), str(obj["data"].get("symbol")))] = {"event": event, "at": at, "symbol": obj["data"].get("symbol")}
                    elif socket and isinstance(obj.get("type"), str):
                        names[obj["type"]] += 1
        except (ValueError, OSError) as error:
            unreadable = type(error).__name__
        frames[path] = list(file_frames.values())
        per_file[path] = {"unreadable": unreadable, "times": times, "socket_rows": dict(seen), "frames": dict(names.most_common(20))}

    entries = list(entries.values())
    coverage = {}
    for path, info in per_file.items():
        found = frames[path]
        times = info["times"] + [f["at"] for f in found if f["at"]]
        result = {"socket_rows": info["socket_rows"], "frames_by_name": info["frames"], "signed_in": "authenticated" in info["frames"] or any("authenticated" in k for k in info["socket_rows"]),
                  "distinct_signal_frames": dict(C(f["event"] for f in found))}
        if info["unreadable"]:
            result["unreadable"] = info["unreadable"]
        if times:
            low, high = min(times), max(times)
            window = [e for e in entries if low <= e["at"] <= high]
            received = [f for f in found if f["event"] == "signal_received" and f["at"]]
            result.update({"first_socket_row": clock(low), "last_socket_row": clock(high), "entries_in_that_period": len(window), "of_those_with_a_symbol": sum(bool(e.get("symbol")) for e in window)})
            for limit in MATCH_SECONDS:
                near = lambda e, f: abs(f["at"] - e["at"]) <= limit
                result[f"within_{limit}s"] = {
                    "entries with a signal_received for the same symbol": sum(any(near(e, f) and f["symbol"] == e.get("symbol") for f in received) for e in window if e.get("symbol")),
                    "entries with any signal_received": sum(any(near(e, f) for f in received) for e in window),
                    "signal_received frames with an entry for the same symbol": sum(any(near(e, f) and f["symbol"] == e.get("symbol") for e in entries) for f in received)}
        if times or found or info["unreadable"]:
            coverage[path.split("/workspace/")[-1]] = result
    print(json.dumps({"files_read": len(per_file), "distinct_entries": len(entries), "copies": copies(entries),
                      "files_with_no_socket_rows": len(per_file) - len(coverage), "sweeps_that_skipped_the_socket": dict(not_connected), "socket": coverage}, indent=1, ensure_ascii=False))


if __name__ == "__main__":
    main()
