# RelayDesk fixtures

Sanitized RelayDesk payloads for the `RelayDeskAlert` schema and mapper tests. **None are captured yet.** Do not fill the gaps with invented JSON: a made-up shape would let the mapper tests pass against something RelayDesk never sends.

To capture them, follow [`docs/research/har-capture-instructions.md`](../../../../docs/research/har-capture-instructions.md).

## Expected files

| File | Source | Status |
| --- | --- | --- |
| `activity.json` | `GET /api/activity`, first page | Needed |
| `activity-next-page.json` | `GET /api/activity?cursor=…` | Needed |
| `signal-frames.json` | WebSocket messages for a live callout | Needed |
| `bots.json` | `GET /api/bots` | Needed |
| `activity-summary.json` | `GET /api/activity/summary` | Optional |
| `trades.json` | `GET /api/trades` | Optional |
| `signal-history.json` | `GET /api/signals/{id}/history` | Optional |

Each file holds the response body as RelayDesk sent it, without the parser's `url` / `status` wrapper. `signal-frames.json` is an array of messages.

## Sanitizing rules

- **Remove:** tokens, cookies, email addresses, webhook URLs, and broker account names and numbers.
- **Replace consistently:** give each user, caller, bot, signal and trade id a fake value of the same type and length, and use the same fake everywhere it appears. Replace names too.
- **Leave alone:** field names, `null`s, status and reason codes, timestamps, and the trade itself (ticker, strike, expiry, side, price). The mapper depends on them.

## Check before committing

From the repo root. It must print nothing:

```bash
grep -rnEi --include='*.json' \
  'eyJ|bearer|refresh_?token|access_?token|https?://[^"]*webhook|[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}' \
  server/src/relaydesk/__fixtures__
```

The check catches tokens, emails and webhook URLs. It cannot spot names or account numbers, so read the file through as well.

HAR files and raw parser output never go in this folder. They stay in `discord-test/relaydesk-capture/out/`, which is gitignored.
