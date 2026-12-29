# RelayDesk HAR capture: instructions for Jonathan

**Status: you do not need to record anything now.** A signed-in REST capture ran on Dec 29, 2026. We are recovering those files first. Use the steps below only if we ask for a new capture, most likely for the [unconfirmed shapes](#what-the-dec-29-capture-settled).

## Real captures never go in git

This repository is public, and RelayDesk captures contain paid-room content. Removing tokens does not make a capture safe to commit.

- **Never commit** a HAR, console dump, API response, `.jsonl` log, parser summary or WebSocket message, whole or in part, redacted or not. That includes pasting one into a doc, test, PR, issue or commit message.
- **Keep them** in `discord-test/relaydesk-capture/out/`, which is gitignored, or outside the checkout.
- **Commit only** fixtures whose values are all invented and whose field shapes match what was observed. See the [fixtures README](../../server/src/relaydesk/__fixtures__/README.md).

## What the Dec 29 capture settled

| Shape | Status |
| --- | --- |
| `GET /api/activity` envelope: `activityEnabled`, `items`, `nextCursor` | Observed. Reading a second page with the cursor is not confirmed. |
| Entry items (`eventType: "entry"`): `id`, `alertId`, `signalId`, `signalName`, `symbol`, `contract`, `direction`, `alertPrice`, `occurredAt`, `state`, `reasonCode`, `counts` and others | Observed |
| Commentary items (`eventType: "source_message"`) | Observed |
| Exits and trims | **Unconfirmed.** The event types seen were `entry`, `source_message` and `unknown`. |
| WebSocket messages | **Unconfirmed.** The capture never connected to the socket. |
| Response fields of `/api/activity/summary`, `/api/trades` and `/api/signals/{id}/history` | **Unconfirmed** |

No author id or position size field appeared in the activity items.

## Before you start

- **The HAR is a password as well as paid content.** Do not paste it, a token, or the raw parser output into chat.
- **Chrome's "sanitized" export is not enough.** It removes cookies and `Authorization` headers. The tokens in the WebSocket's first message and in Firebase refresh responses stay in the file, and so does all the room content.
- **Recording browser traffic is your call.** The Terms of Service section in [PR #25](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/25) says what RelayDesk has permitted. It does not mention recording the web app's traffic, and [PR #13](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/13) keeps agents to screen-only capture until you choose otherwise.
- **Look, don't change.** While recording, do not enable a bot, connect a broker or act on a trade.

## 1. Record

Best during market hours, and long enough to catch an exit or trim as well as an entry. Those and the WebSocket messages are what we are missing.

1. Sign in at [app.relaydesk.io](https://app.relaydesk.io) in Chrome.
2. Open DevTools → **Network**. Turn on **Preserve log**, set the filter to **All**, and check that the record button is red.
3. **Reload the page with DevTools open.** Chrome only records WebSocket messages for sockets opened while Network is recording.
4. Open **Bots** and wait for the list to load.
5. Open **Activity**. Scroll until older items load, so we see how paging works, then open one or two callouts.
6. Stay on Activity until a new callout appears, ideally an exit or trim. Note the time so you can find it in the file later.
7. Check that the Network list has `activity`, `bots` and a `ws` row with entries under **Messages**.

## 2. Export

Click the download icon in the Network toolbar (**Export HAR (sanitized)**) and save the file into the gitignored `out/` folder:

```bash
cd discord-test/relaydesk-capture
mkdir -p out
mv ~/Downloads/app.relaydesk.io.har out/bots-activity.har
```

## 3. Parse

`parse-har.mjs` needs Node only; there is nothing to install. Put the HAR path first:

```bash
node parse-har.mjs out/bots-activity.har --out out/relaydesk-signals-summary.json > /dev/null
```

The script always prints the full summary as well as writing the file. `> /dev/null` keeps tokens out of your terminal scrollback and still shows the closing count:

```text
Summary: 12 API responses, 1 WebSocket streams. ...
```

| Result | Meaning |
| --- | --- |
| `0 API responses` | Wrong tab, or recording was off. Repeat step 1. |
| `0 WebSocket streams` | The page was not reloaded with DevTools open. Repeat from step 1.3. |
| `body` is `null` | The export has no body for that response. Use the [fallback](#if-the-har-does-not-work) for that endpoint. |
| `body` is a long unreadable string | The HAR stored that body as base64, which the parser does not decode. Use the fallback. |

The summary **is not redacted**. It also keeps only the first 20 messages per WebSocket and the first 2,000 characters of each, so a callout that arrived later is missing from it. Pull those from the HAR instead:

```bash
jq '[.log.entries[] | select(._resourceType == "websocket") | ._webSocketMessages[]?
     | select(.type == "receive" and (.data | test("signal"; "i")))]' \
  out/bots-activity.har > out/signal-frames.json
```

This keeps received messages only, which leaves out the sign-in message holding your token. If it returns `[]`, look through the `ws` row's Messages tab for the callout you noted and tell us its `type` or `event` value, not its contents.

## 4. Extract the shape

List the field names and types without any values:

```bash
cat > out/shape.jq <<'JQ'
def is_container: type == "object" or type == "array";
def shape: [paths((is_container | not) or length == 0) as $p
  | {path: ($p | map(if type == "number" then "[]" else . end) | join(".")),
     type: (getpath($p) | if is_container then "empty \(type)" else type end)}]
  | group_by(.path)[] | "\(.[0].path): \(map(.type) | unique | join(" | "))";
JQ

# Activity response
jq -r -L out 'include "shape"; first(.http[] | select(.url | test("/api/activity(\\?|$)")) | .body) | shape' \
  out/relaydesk-signals-summary.json > out/activity-shape.txt

# WebSocket messages
jq -r -L out 'include "shape"; [.[].data | fromjson? // empty] | shape' \
  out/signal-frames.json > out/signal-frames-shape.txt
```

Each line looks like `items.[].contract: null | string`. A list or object with nothing in it shows as `empty array` or `empty object`. Read both files through before sharing: if RelayDesk uses an id or a name as a field name, it shows up here, so replace it with `<id>`.

## 5. Hand off

Send the two shape files in chat, and nothing else from `out/`. We write the fixtures from them with invented values. Then sign out of RelayDesk in that browser, and delete `out/bots-activity.har` once we confirm the shapes are usable.

## If the HAR does not work

**Copy single responses (preferred).** In Network, click the `activity` request → **Response** → copy the JSON into `out/activity.json`. With `out/shape.jq` from step 4 in place, run `jq -r -L out 'include "shape"; shape' out/activity.json`. For a live callout, right-click its row in the `ws` **Messages** tab and copy it. Skip the first sent message; it holds your token. Everything copied this way stays in `out/` too.

**Console dump.** Paste [`browser-console-dump.js`](../../discord-test/relaydesk-capture/browser-console-dump.js) into the DevTools Console on app.relaydesk.io. Chrome may ask you to type `allow pasting` first. Know its limits:

- It sends cookies but no bearer token. If every endpoint shows `"status": 401`, RelayDesk rejected it; use one of the other methods.
- Its clipboard copy does not work in Chrome. Right-click the printed JSON and copy it from there.
- It never captures WebSocket messages.
- It also fetches your profile, Discord identity and broker connections. Save the output in `out/` like any other capture.
