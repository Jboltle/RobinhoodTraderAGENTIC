#!/usr/bin/env python3
"""Do RelayDesk entries say how big the trade is? Also counts redaction markers. Read-only, no network.

Prints field names, counts, matched size words and signal names; never message text, contracts or ids.
Signal names identify paid sources, so keep the output out of the public repository.

usage: check_sizes.py <any mix of *.jsonl captures and relaydesk-api-*.json sweeps>
"""
import bisect, collections, datetime, json, re, sys

C = collections.Counter
NEAR_SECONDS = (5, 120)
MARKER = re.compile(r"[<\[]?redacted[\w ]*[>\]]?", re.I)
CONTRACT_BESIDE_MARKER = re.compile(r"\b(bto|stc|buy|sell|calls?|puts?|exp|avg)\b", re.I)
SIZE_KEY = re.compile(r"size|quantity|qty|allocation|percent|pct|risk|lotto|weight|conviction|tier", re.I)
SKIPPED_TEXT_KEYS = {"id", "signalId", "sourceId", "alertId", "kind", "eventType", "occurredAt", "state", "recordScope", "reasonCode", "reasonCategory"}
# The first three mirror SIZE_FULL, SIZE_MEDIUM and SIZE_SMALL in parseCallout.ts, without the trim and close phrases.
WORDS = {
    "full": re.compile(r"\bfull(?:\s+(?:size|send))?\b|\bmax\b|\bheavy\b|\bload(?:ing)?\s+up\b|\ball\s+in\b", re.I),
    "medium": re.compile(r"\bmedium\b|\bhalf(?:\s+size)?\b|\bpartial\b", re.I),
    "small": re.compile(r"\bsmall\b|\blight\b|\bquick\b|\bscalp\b|\btiny\b|\bstarter\b|\brisky\b", re.I),
    "lotto": re.compile(r"\blottos?\b", re.I),
    "high_risk": re.compile(r"\bhigh[\s-]+risk\b", re.I),
    "explicit_size": re.compile(r"\b(?:full|half|quarter|small|light|normal|regular|medium|starter|tiny|1/2|1/4)[\s-]+(?:size|sized|position|pos)\b|\bsize\s*[:=]", re.I),
    "percent_of_account": re.compile(r"\d+(?:\.\d+)?\s*%\s*(?:of\s+)?(?:my\s+|your\s+|the\s+)?(?:port\w*|account|acct|size|position|risk|allocation)\b|\b(?:size|risk|allocation|allocate|port\w*)\b[^.\n]{0,12}?\d+(?:\.\d+)?\s*%", re.I),
    "contract_count": re.compile(r"\b\d+\s*(?:x|contracts?|cons)\b", re.I),
}
EXIT_TEXT = re.compile(r"\b(trim\w*|sold|sell\w*|clos(e|ed|ing)|out of|scal\w+ out|stopped|runners?|stc)\b", re.I)
OPTION_TEXT = re.compile(r"\b\d+(?:\.\d+)?\s*(?:c|p|calls?|puts?)\b|\b(?:calls?|puts?|strike|exp\w*|0dte)\b", re.I)


def seconds(iso):
    try:
        return datetime.datetime.fromisoformat(iso.replace("Z", "+00:00")).timestamp()
    except (AttributeError, ValueError):
        return None


def records(path):
    if not path.endswith(".jsonl"):
        body = json.load(open(path, encoding="utf-8")).get("rest", {}).get("endpoints", {}).get("/api/activity", {}).get("body")
        yield from (body.get("items") or []) if isinstance(body, dict) else []
        return
    for line in open(path, encoding="utf-8"):
        try:
            row = json.loads(line)
        except ValueError:
            continue
        if row.get("record") == "event" and row.get("source") == "rest":
            yield row.get("raw")
        elif row.get("kind") in ("signal_candidate", "activity_item"):
            yield row.get("item")
        elif row.get("kind") == "activity_snapshot" and isinstance(row.get("body"), dict):
            yield from row["body"].get("items") or []


def strings(value, path=""):
    if isinstance(value, dict):
        for key, child in value.items():
            if path or key not in SKIPPED_TEXT_KEYS:
                yield from strings(child, f"{path}.{key}" if path else key)
    elif isinstance(value, list):
        for child in value:
            yield from strings(child, f"{path}[]")
    elif isinstance(value, str):
        yield path, value


def keys(value, path=""):
    if isinstance(value, dict):
        for key, child in value.items():
            here = f"{path}.{key}" if path else key
            yield here, child
            yield from keys(child, here)
    elif isinstance(value, list):
        for child in value:
            yield from keys(child, f"{path}[]")


def size_words(text):
    return {name for name, pattern in WORDS.items() if pattern.search(text)}


def asset(item):
    if item.get("contract"):
        return "option"
    return f"no contract (symbol={bool(item.get('symbol'))} direction={item.get('direction')})"


def top(counter, n=40):
    return {str(k): v for k, v in counter.most_common(n)}


def main():
    items, redaction = {}, {}
    for path in sys.argv[1:]:
        found = C()
        for item in records(path):
            if not isinstance(item, dict) or not item.get("id"):
                continue
            items[item["id"]] = {**items.get(item["id"], {}), **item}
            found["records"] += 1
            preview = item.get("messagePreview")
            if isinstance(preview, str) and MARKER.search(preview):
                found["message text has a marker"] += 1
                found["of those, beside trade words"] += bool(CONTRACT_BESIDE_MARKER.search(preview))
            if any(MARKER.search(text) for field, text in strings(item) if field != "messagePreview"):
                found["another field has a marker"] += 1
        redaction[path.rsplit("/", 1)[-1]] = dict(found)

    name = lambda i: str(i.get("signalName") or i.get("title"))
    entries = [i for i in items.values() if i.get("eventType") == "entry"]
    posts = [i for i in items.values() if i.get("kind") == "source_observation"]
    has_marker = lambda i: any(MARKER.search(text) for _, text in strings(i))

    size_keys, in_entries, by_caller = C(), C(), collections.defaultdict(C)
    for e in entries:
        for path, value in keys(e):
            if SIZE_KEY.search(path):
                size_keys[f"{path} ({type(value).__name__})"] += 1
        fields = [(p, w) for p, text in strings(e) for w in size_words(text)]
        in_entries.update(f"{p}: {w}" for p, w in set(fields))
        row = by_caller[(name(e), asset(e))]
        row["entries"] += 1
        row["size word in the entry, name excluded"] += any(p not in ("signalName", "title") for p, _ in fields)
        row["entry has a redaction marker"] += has_marker(e)

    times = collections.defaultdict(list)
    for p in posts:
        if seconds(p.get("occurredAt")):
            times[p.get("signalId")].append((seconds(p["occurredAt"]), p["id"]))
    for rows in times.values():
        rows.sort()
    nearby = {}
    for window in NEAR_SECONDS:
        found = C()
        for e in entries:
            t = seconds(e.get("occurredAt"))
            rows = times[e.get("signalId")]
            near = [items[i] for _, i in rows[bisect.bisect_left(rows, (t - window, "")):bisect.bisect_right(rows, (t + window, "~"))]] if t else []
            text = " ".join(str(p.get("messagePreview") or "") for p in near)
            found["entries"] += 1
            found["with a post from the same source"] += bool(near)
            found["with a post naming the same symbol"] += any(re.search(rf"\b{re.escape(str(e.get('symbol')))}\b", str(p.get("messagePreview"))) for p in near)
            for word in size_words(text):
                found[f"post says: {word}"] += 1
        nearby[f"within_{window}s"] = dict(found)

    post_rows, post_words, matched = collections.defaultdict(C), C(), C()
    for p in posts:
        text = str(p.get("messagePreview") or "")
        kind = "exit-like" if EXIT_TEXT.search(text) else "other"
        what = "option words" if OPTION_TEXT.search(text) else "no option words"
        row = post_rows[name(p)]
        row["posts"] += 1
        row["cut short"] += bool(p.get("messagePreviewTruncated"))
        row["has a redaction marker"] += has_marker(p)
        words = size_words(text)
        row["with a size word"] += bool(words)
        row["with a size word, not exit-like, option words"] += bool(words) and kind == "other" and what == "option words"
        for word in words:
            post_words[f"{word} | {kind} | {what}"] += 1
            matched[re.sub(r"\d+(\.\d+)?", "N", re.sub(r"\s+", " ", WORDS[word].search(text).group(0).lower()))] += 1

    print(json.dumps({
        "redaction_by_file": redaction,
        "distinct_records_with_marker_in_message_text": sum(bool(MARKER.search(str(i.get("messagePreview") or ""))) for i in items.values()),
        "entries": len(entries),
        "entries_by_asset": top(C(asset(e) for e in entries)),
        "entries_with_message_text": sum(bool(e.get("messagePreview")) for e in entries),
        "size_like_field_names_on_entries": top(size_keys),
        "size_words_in_entry_text_fields": top(in_entries),
        "entries_by_caller_and_asset": {" | ".join(k): dict(v) for k, v in sorted(by_caller.items(), key=lambda p: -p[1]["entries"])},
        "same_source_posts_near_an_entry": nearby,
        "posts_by_caller": {k: dict(v) for k, v in sorted(post_rows.items(), key=lambda p: -p[1]["posts"])[:40]},
        "post_size_words": top(post_words),
        "matched_phrases_in_posts": top(matched),
    }, indent=1, default=str))


main()
