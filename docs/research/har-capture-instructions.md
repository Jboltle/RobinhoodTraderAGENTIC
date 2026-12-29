# RelayDesk HAR capture: instructions for Jonathan

**Status:** waiting on a capture. No HAR, console dump or fixture is in this repo yet, so every RelayDesk field name in our docs is still unconfirmed.

**What we need:** the JSON RelayDesk sends your browser on **Bots** and **Activity**, saved as sanitized fixtures in [`server/src/relaydesk/__fixtures__/`](../../server/src/relaydesk/__fixtures__/README.md).

## Before you start

- **The HAR is a password.** Keep it on your machine. Do not paste it, a token, or the raw parser output into chat, a PR or an issue. Only the sanitized fixtures from step 4 leave your machine.
- **Chrome's "sanitized" export is not enough.** It removes cookies and `Authorization` headers. The tokens in the WebSocket's first message and in Firebase refresh responses stay in the file.
- **Recording traffic is your call.** RelayDesk's Terms (§7, §16.3) prohibit reverse engineering, and [PR #13](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/13) keeps agents to screen-only capture until you choose otherwise. [PR #12](https://github.com/Jboltle/RobinhoodTraderAGENTIC/pull/12) lists the lower-risk alternatives.
- **Look, don't change.** While recording, do not enable a bot, connect a broker or act on a trade.

## 1. Record

Best during market hours, so that at least one live callout arrives. History alone still gives us the REST shapes.

1. Sign in at [app.relaydesk.io](https://app.relaydesk.io) in Chrome.
2. Open DevTools → **Network**. Turn on **Preserve log**, set the filter to **All**, and check that the record button is red.
3. **Reload the page with DevTools open.** Chrome only records WebSocket messages for sockets opened while Network is recording.
4. Open **Bots** and wait for the list to load.
5. Open **Activity**. Scroll until older items load, so we see how paging works, then open one or two callouts.
6. Stay on Activity until a new callout appears. Note the time and what the screen showed (ticker, strike, expiry, side, caller).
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

The script always prints the full summary as well as writing the file. `> /dev/null` keeps tokens out of your terminal history and still shows the closing count:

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

This keeps received messages only, which leaves out the sign-in message holding your token. If it returns `[]`, look through the `ws` row's Messages tab for the callout you noted and tell us its `type` or `event` value.

## 4. Make the fixtures

Extract one response per endpoint, for example:

```bash
jq 'first(.http[] | select(.url | test("/api/activity(\\?|$)")) | .body)' \
  out/relaydesk-signals-summary.json > out/activity.json
```

Sanitize the copy in `out/`, then move it into `server/src/relaydesk/__fixtures__/`. The [fixtures README](../../server/src/relaydesk/__fixtures__/README.md) has the file names, the sanitizing rules and a check to run before you commit.

## 5. Hand off

Push the fixtures and reply "fixtures pushed", with the callout time and on-screen details from step 1.6. Then delete `out/bots-activity.har` and sign out of RelayDesk in that browser.

## If the HAR does not work

**Copy single responses (preferred).** In Network, click the `activity` request → **Response** → copy the JSON into `out/activity.json`. Repeat for `bots`. For a live callout, right-click its row in the `ws` **Messages** tab and copy it. Skip the first sent message; it holds your token.

**Console dump.** Paste [`browser-console-dump.js`](../../discord-test/relaydesk-capture/browser-console-dump.js) into the DevTools Console on app.relaydesk.io. Chrome may ask you to type `allow pasting` first. Know its limits:

- It sends cookies but no bearer token. If every endpoint shows `"status": 401`, RelayDesk rejected it; use one of the other methods.
- Its clipboard copy does not work in Chrome. Right-click the printed JSON and copy it from there.
- It never captures WebSocket messages.
- It also fetches your profile, Discord identity and broker connections. Delete those sections before using the output.
