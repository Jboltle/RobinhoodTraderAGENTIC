#!/usr/bin/env python3
"""Can RelayDesk feeds be grouped into Callers by name?

Read-only, no network, writes nothing. Prints counts and separator characters only; never names, ids, contracts,
prices or message text. Needs check_management.py in the same folder.

A feed is one signalId. "Label" means a trailing High Risk or Speculative.

usage: check_feed_names.py <any mix of *.jsonl captures and relaydesk-api-*.json sweeps>
"""
import collections, json, re, sys

sys.dont_write_bytecode = True
from check_management import load

C, DD = collections.Counter, collections.defaultdict
LABEL = re.compile(r"^(?P<base>.*?)(?P<separator>[^\w()]*)(?P<label>high[\s_-]*risk|speculative)\s*$", re.I)
LABEL_WORDS = re.compile(r"high[\s_-]*risk|speculative", re.I)
TEST_WORD = re.compile(r"\btest(?:ing)?\b", re.I)
EXACT_LABELS = ("High Risk", "Speculative")
EXACT_TEST = "(Testing)"


def split(name):
    found = LABEL.match(name)
    return (found["base"], found["separator"], found["label"]) if found else (name, None, None)


def group_key(name):
    """The base name, ignoring case, spaces and dashes."""
    return re.sub(r"[\s\-\u2010-\u2015]+", "", split(name)[0].lower())


def letters_only(name):
    return re.sub(r"[^a-z0-9]+", "", name.lower())


def spell(text):
    return " ".join(f"U+{ord(c):04X}" for c in text) or "nothing"


def spread(sets):
    return {str(size): n for size, n in sorted(C(map(len, sets)).items())}


def main():
    items, _ = load(sys.argv[1:])
    items = [i for i in items if i.get("signalId")]
    names, missing, titles = DD(lambda: DD(set)), C(), C()
    ids_of = DD(lambda: DD(set))
    for i in items:
        kind, name = str(i.get("kind")), i.get("signalName")
        titles[f"{kind}/{i.get('eventType')}: title {'equals' if i.get('title') == name else 'differs from'} signalName"] += 1
        if not name:
            missing[kind] += 1
            continue
        names[kind][i["signalId"]].add(name)
        ids_of[kind][name].add(i["signalId"])
    entry_names = DD(set)
    for i in items:
        if i.get("eventType") == "entry" and i.get("signalName"):
            entry_names[i["signalId"]].add(i["signalName"])
    posts = {i["signalId"] for i in items if i.get("kind") == "source_observation"}
    post_names = names["source_observation"]
    groups = {s: {group_key(n) for n in found} for s, found in entry_names.items()}
    exact_groups = {s: {split(n)[0] for n in found} for s, found in entry_names.items()}
    members, posting_members = DD(set), DD(set)
    for s, keys in groups.items():
        for key in keys:
            members[key].add(s)
            if s in posts:
                posting_members[key].add(s)

    compared = C()
    for s in posts:
        ours, theirs = post_names.get(s, set()), entry_names.get(s, set())
        if not theirs:
            compared["no entries to compare with"] += 1
        elif ours == theirs:
            compared["same name"] += 1
        elif {letters_only(n) for n in ours} == {letters_only(n) for n in theirs}:
            compared["differs only in case, spaces, punctuation or symbols"] += 1
        else:
            compared["differs in letters or digits"] += 1
        if theirs and {group_key(n) for n in ours} != groups[s]:
            compared["the message name would put it in another group"] += 1

    def label_of(s):
        return " and ".join(sorted({str(split(n)[2] or "no label") for n in entry_names[s]}))

    everyone = {n for by_id in names.values() for found in by_id.values() for n in found}
    all_entry_names = {n for found in entry_names.values() for n in found}
    form = DD(C)
    for where, found in (("entry names", all_entry_names), ("message names", {n for v in post_names.values() for n in v})):
        for n in found:
            base, separator, label = split(n)
            form[where]["names"] += 1
            if label:
                form[where][f"label after separator {spell(separator)}"] += 1
                form[where]["label spelled exactly" if label in EXACT_LABELS and n.endswith(label) else "label spelled another way"] += 1
            elif LABEL_WORDS.search(n):
                form[where]["label words somewhere else in the name"] += 1
            if TEST_WORD.search(n):
                form[where]["test word, exactly (Testing) at the end of the base name" if base.rstrip().endswith(EXACT_TEST) else "test word in another form"] += 1
            elif "test" in n.lower():
                form[where]["'test' inside another word"] += 1
            elif "(" in n:
                form[where]["other text in brackets"] += 1
            if n != n.strip() or "  " in n:
                form[where]["stray spaces"] += 1

    test_ids = {s for s, found in entry_names.items() if any(TEST_WORD.search(n) for n in found)}
    message_test_ids = {s for s, found in post_names.items() if any(TEST_WORD.search(n) for n in found)}
    print(json.dumps({
        "feeds": {"in total": len({i["signalId"] for i in items}), "with entries": len(entry_names), "that post messages": len(posts), "that post messages and have entries": len(posts & set(entry_names)), "that post messages and have no entries": len(posts - set(entry_names)),
                  "test feeds with entries": len(test_ids), "test feeds that post messages": len(posts & (test_ids | message_test_ids))},
        "messages_from_feeds_with_no_entries": sum(i.get("kind") == "source_observation" and i["signalId"] not in entry_names for i in items),
        "management_messages_from_feeds_with_no_entries": sum(i.get("reasonCode") == "management" and i["signalId"] not in entry_names for i in items),
        "q1_message_name_against_entry_name": dict(compared),
        "q2_names_per_feed_within_a_kind": {kind: spread(v.values()) for kind, v in names.items()},
        "q2_feeds_per_name_within_a_kind": {kind: spread(v.values()) for kind, v in ids_of.items()},
        "items_with_no_name": dict(missing), "title_against_name": dict(titles),
        "q3_groups_per_feed_that_posts_messages": spread(groups.get(s, set()) for s in posts),
        "q3_same_with_exact_base_names": spread(exact_groups.get(s, set()) for s in posts),
        "q3_all_groups": {"groups": len(members), "feeds per group": spread(members.values()), "posting feeds per group": spread(posting_members.get(k, set()) for k in members),
                          "groups with several feeds and no posting feed": sum(len(v) > 1 and not posting_members.get(k) for k, v in members.items()),
                          "groups with no unlabelled feed": sum(all(split(n)[2] for s in v for n in entry_names[s]) for v in members.values())},
        "q3_label_of_the_feed_that_posts": dict(C(label_of(s) for s in posts if s in entry_names)),
        "q4_form_of_names": {k: dict(v) for k, v in form.items()},
        "distinct_names_across_both_kinds": len(everyone),
    }, indent=1))


if __name__ == "__main__":
    main()
