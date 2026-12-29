# RelayDesk fixtures

Test payloads for the RelayDesk alert schema and mapper. **Every value here is invented.**

This repository is public, and real RelayDesk responses contain paid-room content. Never commit one, whole or in part, even with the tokens removed. Real captures stay in `discord-test/relaydesk-capture/out/` (gitignored) or outside the checkout.

## Rules

1. **Copy the shape, not the data.** Field names, nesting, value types, `null`s and RelayDesk's own status words (such as `eventType` and `reasonCode`) must match an observed response.
2. **Invent everything else:** ids, caller and signal names, tickers, contracts, prices, timestamps, titles, summaries and message text. Write the values from scratch; do not edit a real response until it looks different.
3. **Only add shapes we have observed.** A guessed shape lets the mapper tests pass against something RelayDesk may never send. If a test needs one, for example to prove that an unknown event is never traded, build it inside that test and label it a guess.

## Which shapes can be added

Based on the signed-in REST capture from Dec 29, 2026.

| Shape | Add a fixture? |
| --- | --- |
| Activity entry (`eventType: "entry"`) | Yes, observed. `alertPrice` is a string. |
| Activity commentary (`eventType: "source_message"`) | Yes, observed. `symbol` and `contract` are `null`. |
| Activity page: `activityEnabled`, `items`, `nextCursor` | Yes, except that the type of `nextCursor` still has to be checked |
| Exit or trim | Not yet, unconfirmed |
| WebSocket message | Not yet, unconfirmed |
| `/api/activity/summary`, `/api/trades`, `/api/signals/{id}/history` | Not yet, fields unconfirmed |

Name files after the shape, with `.placeholder.json` at the end, for example `entry.placeholder.json`.

## Check before committing

If you have a capture in `out/`, run this from the repo root. It lists every fixture string that also appears in the capture:

```bash
jq -r '.. | strings | select(. != "")' server/src/relaydesk/__fixtures__/*.json | sort -u |
  while IFS= read -r value; do
    grep -rqF -- "$value" discord-test/relaydesk-capture/out && printf '%s\n' "$value"
  done
```

Only RelayDesk's own status words, such as `entry` or `call`, should be listed. Anything else was copied from a real response: replace it.

The check compares whole strings only. Look over numbers, and longer strings that could contain a copied phrase, yourself.

If the shapes need a new capture, see [`docs/research/har-capture-instructions.md`](../../../../docs/research/har-capture-instructions.md). None is needed right now.
