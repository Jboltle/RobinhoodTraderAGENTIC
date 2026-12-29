/**
 * Paste into DevTools Console on https://app.relaydesk.io while logged in
 * (Cursor browser tab). Copies JSON to clipboard when possible.
 *
 * Requests only the reads in ACCESS-POLICY.md. The output is not redacted.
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

  const out = { capturedAt: new Date().toISOString(), base, endpoints: {} };

  for (const path of paths) {
    try {
      const res = await fetch(base + path, {
        credentials: "include",
        headers: { accept: "application/json" },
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

  const json = JSON.stringify(out, null, 2);
  console.log(json);
  if (typeof copy === "function") {
    copy(json);
    console.log("Copied to clipboard.");
  } else {
    console.log("No clipboard API — copy from console output above.");
  }
  return out;
})();
