/**
 * Paste into DevTools Console on https://app.relaydesk.io while logged in
 * (Cursor browser tab). Copies JSON to clipboard when possible.
 *
 * Requests only the reads in ACCESS-POLICY.md, with the ID token this page already
 * holds: the app sends it on every request, so cookies alone may only get 401s.
 * The token is removed from the output. Nothing else is redacted.
 */
(async () => {
  const RELAYDESK_ORIGIN = "https://app.relaydesk.io";
  const PATHS = [
    "/api/profile",
    "/api/bots",
    "/api/activity",
    "/api/activity/summary",
    "/api/trades?limit=30",
  ];
  const REQUEST_TIMEOUT_MS = 15_000;
  const MAX_TEXT_BODY_CHARS = 2000;
  const SHORTEST_SECRET_PIECE = 16;
  const FIREBASE_DB = "firebaseLocalStorageDb";
  const FIREBASE_STORE = "firebaseLocalStorage";
  const NOT_SIGNED_IN = "No Firebase session in this browser. Sign in first.";

  // DevTools offers `copy` only until the first `await`.
  const copyToClipboard = typeof copy === "function" ? copy : null;

  if (location.origin !== RELAYDESK_ORIGIN) throw new Error(`Run this on ${RELAYDESK_ORIGIN} only.`);

  const readStoredUsers = () =>
    new Promise((resolve, reject) => {
      const opening = indexedDB.open(FIREBASE_DB);
      // Without this, opening a missing database would create an empty one and break sign-in.
      opening.onupgradeneeded = () => opening.transaction.abort();
      opening.onerror = () => reject(new Error(NOT_SIGNED_IN));
      opening.onsuccess = () => {
        const db = opening.result;
        if (!db.objectStoreNames.contains(FIREBASE_STORE)) {
          db.close();
          reject(new Error(NOT_SIGNED_IN));
          return;
        }
        const reading = db.transaction(FIREBASE_STORE).objectStore(FIREBASE_STORE).getAll();
        reading.onerror = () => reject(reading.error);
        reading.onsuccess = () => {
          db.close();
          resolve(reading.result);
        };
      };
    });

  /** The same as `removeSecret` in redact.mjs, which a pasted script cannot import. */
  const removeSecret = (text, secret) => {
    const size = Math.min(SHORTEST_SECRET_PIECE, secret.length);
    const pieces = new Set(Array.from({ length: secret.length - size + 1 }, (_, i) => secret.slice(i, i + size)));
    let result = "";
    let keptFrom = 0;
    let i = 0;
    while (i + size <= text.length) {
      if (!pieces.has(text.slice(i, i + size))) {
        i += 1;
        continue;
      }
      let end = i + size;
      while (pieces.has(text.slice(end - size + 1, end + 1))) end += 1;
      result += `${text.slice(keptFrom, i)}REDACTED`;
      keptFrom = end;
      i = end;
    }
    return result + text.slice(keptFrom);
  };

  const readBody = (text) => {
    try {
      return JSON.parse(text);
    } catch {
      return text.slice(0, MAX_TEXT_BODY_CHARS);
    }
  };

  const users = await readStoredUsers();
  const token = users.map(({ value }) => value?.stsTokenManager?.accessToken).find(Boolean);
  if (!token) throw new Error(NOT_SIGNED_IN);

  const out = { capturedAt: new Date().toISOString(), base: RELAYDESK_ORIGIN, endpoints: {} };

  for (const path of PATHS) {
    try {
      const res = await fetch(RELAYDESK_ORIGIN + path, {
        credentials: "include",
        headers: { accept: "application/json", authorization: `Bearer ${token}` },
        // A redirect could lead off the allowed paths with the token attached.
        redirect: "manual",
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (res.type === "opaqueredirect") throw new Error("Redirect not followed");
      // Removed before the text is cut, because a piece of the token is harder to recognize.
      out.endpoints[path] = { status: res.status, body: readBody(removeSecret(await res.text(), token)) };
    } catch (err) {
      out.endpoints[path] = { error: String(err) };
    }
  }

  // Parsing can undo an encoding that hid the token, so every value is checked again.
  const hideToken = (_key, value) => (typeof value === "string" ? removeSecret(value, token) : value);
  const json = JSON.stringify(out, hideToken, 2);
  console.log(json);
  if (copyToClipboard) {
    copyToClipboard(json);
    console.log("Copied to clipboard.");
  } else {
    console.log("No clipboard API — copy from console output above.");
  }
  return JSON.parse(json);
})();
