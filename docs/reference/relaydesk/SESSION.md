# RelayDesk browser session: login handoff

How an agent gets an authenticated browser on `https://app.relaydesk.io` for the reference work in this folder, without ever handling the account's credentials. This file holds no secrets and none may be added to it.

## Rules

1. The account owner signs in by typing into the browser window. An agent never asks for, receives, types or stores a password, 2FA code or recovery code, in chat or anywhere else.
2. The signed-in session is persisted only by agent-browser, in its own directory `~/.agent-browser/` (saved state plus a dedicated Chrome profile). It is never copied into this repository, an agent store, a PR, a log or a chat message.
3. Raw captures (HAR files, saved browser state, unredacted screenshots or recordings) stay outside git. Only redacted findings are committed under `docs/reference/relaydesk/`.
4. Read-only use of the account: an agent observes and navigates. It places, changes or cancels nothing unless the account owner asks for that specific action.
5. Screen-only by default: an agent records what the screen shows (wording, states, timings, screenshots). No HAR, no request or WebSocket recording and no injected recorder until the account owner has chosen a capture mode that includes traffic. RelayDesk's Terms restrict reverse engineering, so that choice is the account owner's to make.

## Which browser

| Option | Status | Why |
| --- | --- | --- |
| Vercel Sandbox + agent-browser (`agent-browser skills get vercel-sandbox`) | Not used | The sandbox runs headless Chrome in a microVM, so there is no window for a person to sign in to, and it needs `VERCEL_TOKEN`, `VERCEL_TEAM_ID` and `VERCEL_PROJECT_ID` (or Vercel OIDC), which the agent environment does not have. |
| Headed agent-browser on the cloud agent's desktop | **In use** | The agent VM has a desktop (`DISPLAY=:1`) that the account owner reaches through the agent's Try Live link, so the login happens in a visible window. |
| `reverse-api-engineer` with `chrome-mcp` on the owner's machine | Fallback | For when the cloud window cannot complete a login. See [Fallback](#fallback-chrome-mcp-on-your-own-machine). |

## Start the session (agent)

One-time setup on the machine that will hold the session:

```bash
npm i -g --prefix ~/.local agent-browser
export PATH="$HOME/.local/bin:$PATH"
agent-browser install          # current Chrome for Testing, under ~/.agent-browser/browsers/
agent-browser doctor

umask 077
mkdir -p ~/.agent-browser/profiles
openssl rand -hex 32 > ~/.agent-browser/relaydesk-state.key
```

The key encrypts the saved cookie and localStorage state at rest, so a state file that leaks without it is unreadable. It is generated once per machine and never leaves `~/.agent-browser/`.

Every shell that drives the session starts with:

```bash
export PATH="$HOME/.local/bin:$PATH"
export AGENT_BROWSER_ENCRYPTION_KEY="$(cat ~/.agent-browser/relaydesk-state.key)"
cd /workspace    # the session id is derived from the git worktree root
SESSION="$(agent-browser session id --scope worktree --prefix relaydesk)"
```

Open the dashboard in a visible window, with persistence on:

```bash
DISPLAY=:1 agent-browser --session "$SESSION" --restore --headed \
  --profile ~/.agent-browser/profiles/relaydesk \
  --args "--start-maximized" open https://app.relaydesk.io/dashboard
```

Both persistence flags are needed. RelayDesk signs in with Firebase Auth, which keeps the login in IndexedDB (`firebaseLocalStorageDb`). `--restore` saves cookies and localStorage only, so on its own it would lose the login at the next browser restart. `--profile` keeps the whole Chrome profile, IndexedDB included, in the vault. The profile directory is not covered by the encryption key; it is owner-only (`0700`) and is deleted at teardown.

Pass the launch flags (`--headed`, `--profile`, `--args`) on the first command only. Changing one later relaunches the browser.

Signed out, the app redirects `/dashboard` to `/login` ("Welcome back": Continue with Google, Continue with Apple, or email and password).

## Handoff (account owner)

1. Open the Try Live link of the agent that holds the session. It must be that agent's desktop; a login in your own browser or on another agent's desktop does not carry over.
2. In the Chrome window there, on the RelayDesk tab, sign in. Email and password is the most reliable route. Google and Apple sign-in can refuse a browser that is under automation.
3. Complete any 2FA or device-trust prompt in the same window.
4. When the dashboard is on screen in that window, reply "logged in" in chat. Say nothing else about the credentials.

If the window cannot complete the login, say what it shows and switch to the fallback.

## Confirm and persist (agent)

A "logged in" reply is a prompt to check, not proof. Confirm in the session itself:

```bash
agent-browser --session "$SESSION" open https://app.relaydesk.io/dashboard
agent-browser --session "$SESSION" wait --url "**/dashboard"
agent-browser --session "$SESSION" get url        # must still be /dashboard, not /login
agent-browser --session "$SESSION" snapshot -i -c # must show the app shell, not the sign-in form
```

When printing or logging a URL during the sign-in flow, drop the query string and fragment: OAuth redirects carry codes there.

Persistence needs no extra command. The profile holds the login as Chrome writes it; `--restore` also saves cookies and localStorage periodically and on `close`, to `~/.agent-browser/sessions/` as a `.json.enc` file. Check that a save happened after the login:

```bash
agent-browser --session "$SESSION" session info --json   # restoreKey set, saveStatus "saved"
```

## Resume later

Same machine, same checkout path, same key:

```bash
DISPLAY=:1 agent-browser --session "$SESSION" --restore --headed \
  --profile ~/.agent-browser/profiles/relaydesk \
  open https://app.relaydesk.io/dashboard
agent-browser --session "$SESSION" get url
```

If that lands on `/login`, the RelayDesk session expired: repeat the handoff. The saved session exists only on the machine where the login happened. A different agent VM has no copy, so follow-up capture runs on the same agent, or the owner signs in again there.

## Artifacts

- Raw captures go in `.relaydesk/` at the repo root (gitignored) or outside the repo. `.gitignore` also excludes `*.har`, `*auth-state*.json`, `.agent-browser/` and `.reverse-api/`.
- Do not use `agent-browser state save <path>` into the repo or an agent store; the profile and `--restore` already persist the session in the vault.
- Before anything derived from a capture is committed: remove cookies, `Authorization` headers, tokens, account numbers, email addresses and other personal data.

## Fallback: chrome-mcp on your own machine

Use this when the cloud window cannot get through sign-in (Google/Apple refusing an automated browser, 2FA tied to a trusted device, a CAPTCHA loop). It runs on the account owner's machine, not on the cloud agent.

1. Install: `uv tool install reverse-api-engineer` (Node.js 20.19 or later for `chrome-mcp`).
2. Sign in to RelayDesk in a dedicated Chrome profile, not your everyday one: a visible run can reach every account signed in to the profile it attaches to.
3. Run `reverse-api-engineer agent` with the default `chrome-mcp` browser and accept Chrome's connection prompt. The agent then observes traffic in your already signed-in Chrome.
4. Recordings stay under `~/.reverse-api/` (`runs/har/<run_id>/recording.har`); `RAE_HOME` moves that directory. Keep it outside the repo and use `reverse-api-engineer purge` when finished.

Reference: [rae browser providers](https://reverseapi.dev/docs/configuration/agent/), [output and storage](https://reverseapi.dev/docs/configuration/output/).

A local headed agent-browser (`agent-browser --session "$SESSION" --restore --headed open https://app.relaydesk.io/dashboard` on your own machine) is the other option the plan allows; the steps above apply unchanged, minus `DISPLAY=:1`.

## Teardown

```bash
agent-browser --session "$SESSION" close                # saves state, closes the window
agent-browser state clear "$SESSION"                    # deletes the saved state
rm -rf ~/.agent-browser/profiles/relaydesk              # deletes the signed-in Chrome profile
rm -f ~/.agent-browser/relaydesk-state.key
```

Then sign out of that session from RelayDesk's own device or session list if it offers one.

## Status

| When (UTC) | State |
| --- | --- |
| 2026-12-28 13:34 | Headed session open on the cloud agent desktop at the RelayDesk sign-in page. agent-browser 0.45.1, Chrome for Testing 159. |
| 2026-12-28 13:36 | "logged in" reported in chat; not confirmed. `/dashboard` still redirected to `/login` in the session, with the form empty. Awaiting a login in the agent's own window. |
| 2026-12-28 13:40 | Relaunched with `--profile` while still signed out, after finding the login is kept in IndexedDB. Window back on the sign-in page. |
