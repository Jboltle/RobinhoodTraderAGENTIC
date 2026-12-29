#!/usr/bin/env python3
"""How well do RelayDesk's text-only position messages identify the trade they are about?

Read-only, no network, writes nothing. Prints counts, matched action words and signal names; never
message text, contracts, tickers or ids. Signal names identify paid sources, so keep the output private.

A message is an exit, trim or Average only when its words say so. Anything conditional, negated,
offering a choice, or saying two things at once is counted as unclear.

usage: check_management.py <any mix of *.jsonl captures and relaydesk-api-*.json sweeps>
"""
import bisect, collections, datetime, json, re, sys

C, DD = collections.Counter, collections.defaultdict
DAY = 86400
WINDOWS = {"1d": DAY, "7d": 7 * DAY, "any_unexpired": 400 * DAY}
AVERAGE_NEAR_SECONDS = 300
I = re.I

# --- What the message does ---------------------------------------------------
AMOUNT = r"(?:half|1/2|1/3|2/3|1/4|3/4|a\s+third|a\s+quarter|third|quarter|some|most|part|partials?|a\s+few|a\s+couple|\d{1,2}\s?%)"
CHOICE = re.compile(r"\b(?:clos\w*|exit|sell)\s*(?:or|/|and/or)\s*trim\w*|\btrim\w*\s*(?:or|/|and/or)\s*(?:clos\w*|exit|sell)\b", I)
AVERAGE = re.compile(r"\b(?:averag(?:e|ed|ing)|avg(?:'?d|ed|ing)?)\s+(?:down|in|up)\b|\bnew\s+(?:avg|average)\b|\badd(?:ed|ing)\b(?!\s+(?:to\s+(?:the\s+)?(?:watch|list)|alerts?))|\badd\s+(?:more|here|another|to\s+(?:my|the|this|your)\s+position)\b|\bdoubl(?:e|ed|ing)\s+down\b|\bscal(?:e|ed|ing)\s+in(?:to)?\b|\bdca\b", I)
TRIM = re.compile(rf"\btrim(?:med|ming|s)?\b|\bpartials?\b|\bscal(?:e|ed|ing)\s+out\b|\b(?:sold|sell|selling|closed|closing|close|took|take|taking|out(?:\s+of)?|stc)\s+(?:of\s+)?(?:off\s+)?{AMOUNT}\b|\b(?:took|taking|take)\s+(?:some\s+)?(?:profits?\s+)?off\b|\b(?:leav\w+|left)\s+(?:a\s+|some\s+|the\s+|my\s+|\d+\s+)?runners?\b", I)
CLOSE_VERB = r"(?<!market )(?<!the )(?<!day )(?<!daily )(?<!candle )(?<!hourly )(?<!into )(?<!before )(?<!by )(?<!near )(?<!at )\bclos(?:e|ed|ing)\b(?!\s+(?:to|above|below|over|under|enough|price|at\s+(?:highs?|lows?)|half|some|most|part))"
EXIT = re.compile(rf"\b(?:all|fully|completely|flat)\s+out\b|\b(?:i'?m|we'?re|i\s+am|we\s+are)\s+(?:all\s+)?out\b|\bout\s+(?:of\s+(?:the\s+rest\b|the\b(?!\s+(?:money|way|gate|woods|question|blue))|my\b|this\b|these\b|here\b|(?-i:\$?[A-Z]{{1,6}})\b)|here\b|now\b)|\bexit(?:ed|ing)?\b|\bstopped\s+out\b|\b(?:stop(?:\s?loss)?|sl)\s+(?:was\s+)?hit\b|\bhit\s+(?:my\s+|our\s+|the\s+)?(?:stop|sl)\b|\bcut(?:ting)?\s+(?:it|this|these|the|here|for|loss\w*)\b|\b(?:sold|sell|selling|close|closed|closing|stc)\s+(?:the\s+)?(?:all|everything|rest|remaining|remainder|full)\b|{CLOSE_VERB}", I)
SALE = re.compile(r"\b(?:sold|selling|sell|stc|sell\s+to\s+close|(?:take|took|taking|secure[ds]?|securing|lock(?:ed|ing)?(?:\s+in)?)\s+(?:the\s+|your\s+|my\s+|some\s+)?(?:profits?|gains?))\b", I)
NEGATED = re.compile(r"\b(?:not|no|never|don'?t|didn'?t|haven'?t|hasn'?t|isn'?t|won'?t|without)\b[^,]{0,30}$", I)
CONDITIONAL = re.compile(r"\b(?:if|when|once|until|unless|will|would|should|might|may|could|can|consider|plan\w*|looking\s+to|want\s+to|going\s+to|gonna|ready\s+to|about\s+to|i'?ll|we'?ll|either)\b", I)
STOP_MOVE = re.compile(r"\b(?:stop(?:\s?loss)?|sl|stops)\b[^.\n]{0,40}\b(?:to|at)\b|\bbreak\s?even\b|\bmove\s+(?:your\s+)?(?:stop|sl)\b", I)
PROFIT_UPDATE = re.compile(r"[+-]?\d+(?:\.\d+)?\s?%|\d\s*(?:→|->|=>)\s*\$?\d", I)

# --- How much is sold ----------------------------------------------------------
HOW_MUCH = {
    "all": re.compile(r"\ball\s+out\b|\bfully\s+out\b|\b(?:sold|sell|selling|clos\w+|exit\w*|stc|out\s+of)\s+(?:the\s+|my\s+)?(?:all|everything|rest|remaining|remainder|full|entire)\b|\bfull\s+exit\b", I),
    "fraction": re.compile(r"\b(?:half|1/2|1/3|2/3|1/4|3/4|third|quarter)\b", I),
    "percent_to_sell": re.compile(r"\b(?:trim\w*|sold|sell\w*|clos\w+|took|take|taking|scal\w+\s+out)\s+(?:off\s+|out\s+|about\s+|another\s+|~)?\d{1,3}\s?%(?!\s*(?:gain|profit|loss|up|down))|(?<![+\d.])\d{1,3}\s?%\s+(?:off|of\s+(?:my\s+|the\s+|your\s+)?(?:position|contracts|cons))\b", I),
    "contract_count": re.compile(r"\b\d{1,3}\s*(?:contracts?|cons)\b", I),
    "vague": re.compile(r"\b(?:some|most|partials?|runners?|a\s+few|a\s+couple|a\s+bit|a\s+little)\b", I),
}

# --- Which trade ----------------------------------------------------------------
MONTHS = {m: n for n, m in enumerate("jan feb mar apr may jun jul aug sep oct nov dec".split(), 1)}
STRIKE = re.compile(r"(?<![\d.$%+/])\$?(\d{1,5}(?:\.\d{1,2})?)\s?(c|p|calls?|puts?)\b", I)
MONTH_DATE = re.compile(rf"\b({'|'.join(MONTHS)})[a-z]*\.?\s+(\d{{1,2}})(?:st|nd|rd|th)?\b", I)
SLASH_DATE = re.compile(r"(?<![\d/.$])(\d{1,2})/(\d{1,2})(?:/\d{2,4})?(?![\d/])")
ISO_DATE = re.compile(r"\b20\d\d-(\d\d)-(\d\d)\b")
SAME_DAY = re.compile(r"\b0\s?dte\b", I)
FRACTIONS = {(1, 2), (1, 3), (1, 4), (2, 3), (3, 4)}
ANY_CASE = {"SPY", "SPX", "SPXW", "QQQ", "IWM", "NVDA", "TSLA", "AAPL", "AMZN", "META", "MSFT", "GOOGL", "AMD"}
NOT_TICKERS = set("A I ALL IT ON OR BE SL TP PT OUT IN UP GO NOW FOR ARE AT SO TO EOD ATH DTE USA CEO CPI FED ITM OTM ATM PNL PL ANY CAN NEW ONE OPEN REAL RUN LOW HIGH NEXT CALL CALLS PUT PUTS BIG GOOD WELL FAST PLAY SEE BTO STC BTC STO HOLD TRIM SELL SOLD CLOSE EXIT STOP HALF FULL AVG ADD EXP DAY LOVE NICE FREE LIVE SAFE CASH RIDE MOVE HAS TWO CUT AI AM PM ET EST".split())
LINK_KEY = re.compile(r"repl|thread|parent|reference|message|channel|discord|related|position|trade", I)
GENERIC = {"the", "alerts", "alert", "app", "bot", "testing", "high", "risk", "speculative", "options", "trades"}


def seconds(iso):
    try:
        return datetime.datetime.fromisoformat(iso.replace("Z", "+00:00")).timestamp()
    except (AttributeError, ValueError):
        return None


def load(paths):
    items, trades = {}, {}
    for path in paths:
        if not path.endswith(".jsonl"):
            body = json.load(open(path, encoding="utf-8")).get("rest", {}).get("endpoints", {}).get("/api/activity", {}).get("body")
            found = (body.get("items") or []) if isinstance(body, dict) else []
            items.update({i["id"]: i for i in found if isinstance(i, dict) and i.get("id")})
            continue
        for line in open(path, encoding="utf-8"):
            try:
                row = json.loads(line)
            except ValueError:
                continue
            found = []
            if row.get("record") == "event" and row.get("source") == "rest":
                found = [row.get("raw")]
            elif row.get("kind") in ("signal_candidate", "activity_item"):
                found = [row.get("item")]
            elif row.get("kind") == "activity_snapshot" and isinstance(row.get("body"), dict):
                found = row["body"].get("items") or []
            elif row.get("kind") == "trades_poll" and isinstance(row.get("body"), list):
                trades.update({t["id"]: t for t in row["body"] if isinstance(t, dict) and t.get("id")})
            items.update({i["id"]: i for i in found if isinstance(i, dict) and i.get("id")})
    return list(items.values()), list(trades.values())


def clean(text):
    lines = [l for l in str(text or "").replace("\r", "").split("\n") if not l.lstrip().startswith(">")]
    text = re.sub(r"\]\([^)]*\)", "]", "\n".join(lines))
    text = re.sub(r"https?://\S+", " ", text)
    return re.sub(r"[*_`~]+", "", text).replace("\u2019", "'")


def phrase(matched):
    matched = re.sub(r"(?<=out of )\$?[A-Z]{1,6}$", "<ticker>", re.sub(r"\s+", " ", matched))
    return re.sub(r"[0-9.]+", "N", matched.lower())[:28]


def asserted(pattern, text, words, label):
    """'yes' when a match is a plain statement, 'hedged' when every match is negated or conditional."""
    result = None
    for sentence in re.split(r"[.!?;\n]+(?=\s|$)|\n", text):
        for match in pattern.finditer(sentence):
            before = sentence[:match.start()]
            hedged = bool(NEGATED.search(before) or CONDITIONAL.search(before))
            words[f"{label}: {phrase(match.group(0))}"] += 1
            if not hedged:
                return "yes"
            result = "hedged"
    return result


def classify(text, words):
    if CHOICE.search(text):
        words["choice: close or trim"] += 1
        return "unclear: close or trim, reader chooses"
    hits = {n: asserted(p, text, words, n) for n, p in (("average", AVERAGE), ("trim", TRIM), ("exit", EXIT), ("sale", SALE))}
    sure = [n for n in ("average", "trim", "exit") if hits[n] == "yes"]
    if len(sure) > 1:
        return "unclear: says " + " and ".join(sure)
    if sure:
        return sure[0]
    if hits["sale"] == "yes":
        return "unclear: a sale, exit or trim not said"
    if any(hits.values()):
        return "unclear: conditional or negated"
    if STOP_MOVE.search(text):
        return "other: stop or breakeven"
    if PROFIT_UPDATE.search(text):
        return "other: price or profit update"
    return "other: none of these words"


def read_trade(text, known, when):
    letters = [c for c in text if c.isalpha()]
    shouting = len(letters) >= 20 and sum(c.isupper() for c in letters) > 0.7 * len(letters)
    tickers, strike, kind = set(), None, None
    match = STRIKE.search(text)
    if match:
        strike, kind = float(match.group(1)), "CALL" if match.group(2)[0].lower() == "c" else "PUT"
        beside = re.search(r"\$?([A-Za-z]{1,6})\s+(?:\S{1,10}\s+)?\$?$", text[:match.start()])
        if beside and beside.group(1).upper() in known:
            tickers.add(beside.group(1).upper())
    for dollar, word in re.findall(r"(\$?)\b([A-Za-z]{1,6})\b", text):
        upper = word.upper()
        if dollar and word.isupper():
            tickers.add(upper)
        elif upper in ANY_CASE and upper in known:
            tickers.add(upper)
        elif word.isupper() and len(word) > 1 and upper in known and upper not in NOT_TICKERS and not shouting:
            tickers.add(upper)
    if kind is None:
        word = re.search(r"\b(calls?|puts?)\b", text, I)
        kind = word and ("CALL" if word.group(1)[0].lower() == "c" else "PUT")
    date = None
    if SAME_DAY.search(text):
        day = datetime.datetime.fromtimestamp(when, datetime.timezone.utc)
        date = (day.month, day.day)
    for pattern in (ISO_DATE, MONTH_DATE, SLASH_DATE):
        for found in pattern.finditer(text) if date is None else ():
            month = MONTHS.get(found.group(1)[:3].lower()) or int(found.group(1)) if pattern is MONTH_DATE else int(found.group(1))
            pair = (month, int(found.group(2)))
            if 1 <= pair[0] <= 12 and 1 <= pair[1] <= 31 and not (pattern is SLASH_DATE and pair in FRACTIONS and strike is None):
                date = pair
                break
    return tickers, strike, kind, date


def detail_level(tickers, strike, kind, date):
    if len(tickers) > 1:
        return "several tickers"
    if tickers:
        return "full contract" if strike and kind and date else "ticker, strike and type" if strike and kind else "ticker only"
    return "strike or type, no ticker" if strike or kind else "neither"


def parse_contract(entry):
    match = re.match(r"^(\S+) (\d{4})-(\d\d)-(\d\d) (\d+(?:\.\d+)?) (CALL|PUT)$", str(entry.get("contract") or ""))
    if not match:
        return None
    ticker, year, month, day, strike, kind = match.groups()
    return {"ticker": ticker, "strike": float(strike), "kind": kind, "date": (int(month), int(day)), "expires": seconds(f"{year}-{month}-{day}T23:59:59Z")}


def family_word(name):
    return next((w for w in re.findall(r"[a-z]+", name.lower()) if len(w) > 2 and w not in GENERIC), name.lower())


def bucket(n):
    return "none" if n == 0 else "exactly one" if n == 1 else "two or three" if n < 4 else "four or more"


def main():
    items, trades = load(sys.argv[1:])
    name = lambda i: str(i.get("signalName") or i.get("title"))
    entries = [i for i in items if i.get("eventType") == "entry" and seconds(i.get("occurredAt"))]
    posts = [i for i in items if i.get("kind") == "source_observation" and seconds(i.get("occurredAt"))]
    known = {str(i.get("symbol")).upper() for i in entries + trades if i.get("symbol")}

    family_of_signal = {e.get("signalId"): family_word(name(e)) for e in entries}
    families = sorted(set(family_of_signal.values()), key=len, reverse=True)
    by_family = DD(list)
    for e in entries:
        parsed = parse_contract(e)
        by_family[family_of_signal[e.get("signalId")]].append((seconds(e["occurredAt"]), e["contract"] if parsed else e["id"], parsed))
    for rows in by_family.values():
        rows.sort(key=lambda r: r[0])

    def family(post):
        if post.get("signalId") in family_of_signal:
            return family_of_signal[post["signalId"]], "same signalId"
        found = next((f for f in families if f in name(post).lower()), None)
        return (found, "name only") if found else (None, "no entries")

    def candidates(fam, when, window):
        rows = by_family.get(fam, [])
        start = bisect.bisect_left(rows, when - window, key=lambda r: r[0])
        end = bisect.bisect_right(rows, when, key=lambda r: r[0])
        return [r for r in rows[start:end] if r[2] is None or r[2]["expires"] >= when]

    words, class_by_reason = C(), DD(C)
    per_caller, levels, how_much = DD(C), DD(C), DD(C)
    cut, lengths, unlinked, narrowed, rule_check, links = DD(C), [], DD(C), DD(C), DD(C), DD(C)
    averages = C()
    for post in posts:
        reason, when = post.get("reasonCode"), seconds(post["occurredAt"])
        text = clean(post.get("messagePreview"))
        kind = classify(text, words if reason == "management" else C())
        class_by_reason[str(reason)][kind] += 1
        if reason != "management":
            continue
        caller, short = name(post), kind.split(":")[0]
        fam, how_linked = family(post)
        details = read_trade(text, known, when)
        level = detail_level(*details)
        row = per_caller[caller]
        row["messages"] += 1
        row[short] += 1
        links[caller][f"{how_linked}: {fam}"] += 1
        truncated = bool(post.get("messagePreviewTruncated"))
        cut[kind]["cut short" if truncated else "complete"] += 1
        row["cut short"] += truncated
        if truncated:
            lengths.append(len(str(post.get("messagePreview") or "")))
        if kind == "average":
            averages["messages"] += 1
            averages[f"level: {level}"] += 1
            near = [r for r in by_family.get(fam, []) if abs(r[0] - when) <= AVERAGE_NEAR_SECONDS]
            averages["with an entry from the Caller within 5 min"] += bool(near)
            averages["with an entry for the stated ticker within 5 min"] += any(r[2] and r[2]["ticker"] in details[0] for r in near)
        is_sale = kind in ("exit", "trim") or kind.startswith(("unclear: a sale", "unclear: close or trim", "unclear: says"))
        if not is_sale:
            continue
        levels[kind][level] += 1
        amount = next((n for n, p in HOW_MUCH.items() if p.search(text)), "not stated")
        how_much[kind][amount] += 1
        if kind in ("exit", "trim"):
            row[f"sale: {level}"] += 1
            row["sale: amount stated"] += amount != "not stated"
        tickers, strike, option, date = details
        for label, window in WINDOWS.items():
            rows = candidates(fam, when, window)
            distinct = {r[1] for r in rows}
            if level in ("neither", "strike or type, no ticker"):
                unlinked[f"{short} | {label}"][bucket(len(distinct))] += 1
                unlinked[f"{short} | {label}"]["with a contractless entry in the window"] += any(r[2] is None for r in rows)
                if kind in ("exit", "trim") and label == "7d":
                    row["sale, no ticker: one candidate in 7d"] += len(distinct) == 1
            elif len(tickers) == 1:
                ticker = next(iter(tickers))
                match = {r[1] for r in rows if r[2] and r[2]["ticker"] == ticker and (strike is None or r[2]["strike"] == strike) and (not option or r[2]["kind"] == option) and (date is None or r[2]["date"] == date)}
                narrowed[f"{level} | {label}"][bucket(len(match))] += 1
                check = rule_check[label]
                check["messages stating one ticker"] += 1
                if len(distinct) == 1 and rows[0][2]:
                    check["only one candidate"] += 1
                    check["only one candidate, ticker agrees"] += rows[0][2]["ticker"] == ticker
                if rows and rows[-1][2]:
                    check["has a latest entry"] += 1
                    check["latest entry, ticker agrees"] += rows[-1][2]["ticker"] == ticker

    values = DD(set)
    for e in entries:
        for key, value in e.items():
            if isinstance(value, str) and len(value) >= 16 and key not in ("summary", "title", "occurredAt", "contract"):
                values[key].add(value)
    shared = C()
    management = [p for p in posts if p.get("reasonCode") == "management"]
    for p in management:
        for key, value in p.items():
            for entry_key, seen in values.items():
                if isinstance(value, str) and value in seen:
                    shared[f"message.{key} = entry.{entry_key}"] += 1

    trade_by_alert = {t["alertId"]: t for t in trades if t.get("alertId")}
    bare = [e for e in entries if not e.get("contract")]
    bare_months, bare_callers, bare_trades = DD(C), DD(C), C()
    for e in entries:
        state = "no contract" if not e.get("contract") else "contract"
        week = datetime.datetime.fromtimestamp(seconds(e["occurredAt"]), datetime.timezone.utc).strftime("%G-W%V")
        bare_months[week][state] += 1
        bare_callers[name(e)][state] += 1
    for e in bare:
        trade = trade_by_alert.get(e.get("alertId"))
        bare_trades[f"trade assetType={trade.get('assetType')} option={bool(trade.get('optionSymbol'))}" if trade else "no trade in this account"] += 1

    show = lambda table: {k: dict(v.most_common()) for k, v in sorted(table.items(), key=lambda p: -sum(p[1].values()))}
    sections = {
        "management_messages": len(management),
        "classes": dict(sum((class_by_reason["management"],), C()).most_common()),
        "classes_under_other_reason_codes": {k: v for k, v in show(class_by_reason).items() if k != "management"},
        "matched_words": dict(words.most_common(60)),
        "by_caller": show(per_caller),
        "detail_stated": show(levels),
        "amount_stated": show(how_much),
        "cut_short": show(cut),
        "cut_short_lengths": [min(lengths), max(lengths)] if lengths else [],
        "no_ticker_candidates": dict(sorted(show(unlinked).items())),
        "ticker_stated_candidates": dict(sorted(show(narrowed).items())),
        "would_a_guess_be_right": show(rule_check),
        "caller_to_entries": show(links),
        "message_field_names": sorted({k for p in management for k in p}),
        "link_like_field_names": sorted({k for p in management for k in p if LINK_KEY.search(k)}),
        "values_shared_with_entries": dict(shared),
        "messages_with_a_discord_link": sum("discord.com/channels/" in str(p.get("messagePreview")) for p in management),
        "averages": dict(averages),
        "entries_without_contract": {"total": len(bare), "matching_trade": dict(bare_trades), "by_week": {k: dict(v) for k, v in sorted(bare_months.items())}, "by_caller": show(bare_callers)},
    }
    print("{")
    for n, (key, value) in enumerate(sections.items()):
        if isinstance(value, dict) and value and all(isinstance(v, dict) for v in value.values()):
            print(f' "{key}": {{')
            print(",\n".join(f"  {json.dumps(k)}: {json.dumps(v)}" for k, v in value.items()))
            print(" }" + ("," if n < len(sections) - 1 else ""))
        else:
            print(f" {json.dumps(key)}: {json.dumps(value)}" + ("," if n < len(sections) - 1 else ""))
    print("}")


if __name__ == "__main__":
    main()
