/**
 * Paste into DevTools Console on https://app.relaydesk.io while logged in
 * (Cursor browser tab). Copies JSON to clipboard when possible.
 *
 * Requests only the reads in ACCESS-POLICY.md, with the ID token this page already
 * holds: the app sends it on every request, so cookies alone may only get 401s.
 * The token is removed from the output. Nothing else is redacted.
 */
(async () => {
  const base = location.origin;
  const paths = [
    "/api/profile",
    "/api/bots",
    "/api/activity",
    "/api/activity/summary",
    "/api/trades?limit=30",
  ];

  const REQUEST_TIMEOUT_MS = 15_000;

  const readStoredUsers = () =>
    new Promise((resolve, reject) => {
      const opening = indexedDB.open("firebaseLocalStorageDb");
      // Without this, opening a missing database would create an empty one and break sign-in.
      opening.onupgradeneeded = () => opening.transaction.abort();
      opening.onerror = () => reject(new Error("No Firebase session in this browser. Sign in first."));
      opening.onsuccess = () => {
        const db = opening.result;
        const reading = db.transaction("firebaseLocalStorage").objectStore("firebaseLocalStorage").getAll();
        reading.onerror = () => reject(reading.error);
        reading.onsuccess = () => {
          db.close();
          resolve(reading.result);
        };
      };
    });

  const users = await readStoredUsers();
  const token = users.map(({ value }) => value?.stsTokenManager?.accessToken).find(Boolean);
  if (!token) throw new Error("No ID token in this browser. Sign in first.");

  const out = { capturedAt: new Date().toISOString(), base, endpoints: {} };

  for (const path of paths) {
    try {
      const res = await fetch(base + path, {
        credentials: "include",
        headers: { accept: "application/json", authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      const text = await res.text();
      let body;
      try {
        body = JSON.parse(text);
      } catch {
        body = text.slice(0, 2000);
      }
      out.endpoints[path] = { status: res.status, body };
    } catch (err) {
      out.endpoints[path] = { error: String(err) };
    }
  }

  const json = JSON.stringify(out, null, 2).replaceAll(token, "REDACTED");
  console.log(json);
  if (typeof copy === "function") {
    copy(json);
    console.log("Copied to clipboard.");
  } else {
    console.log("No clipboard API — copy from console output above.");
  }
  return JSON.parse(json);
})();
