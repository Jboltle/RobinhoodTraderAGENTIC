/** A local stand-in for RelayDesk and Google's login service, for tests only. */
import assert from "node:assert/strict";
import { createServer } from "node:http";

import { WebSocketServer } from "ws";

const WAIT_LIMIT_MS = 3_000;

export const fakeToken = (name, expSeconds) =>
  `${name}.${Buffer.from(JSON.stringify({ exp: expSeconds })).toString("base64url")}.sig`;

export async function waitFor(condition, description, limitMs = WAIT_LIMIT_MS) {
  const deadline = Date.now() + limitMs;
  while (!condition()) {
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${description}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

const readBody = async (req) => {
  let text = "";
  for await (const chunk of req) text += chunk;
  return text;
};

/** Handlers may be swapped mid-test. `onRenew` answers a login renewal. */
export async function startFakeRelayDesk({ onActivity, onAuth, onUpgrade, onRenew, answersPing = true }) {
  const fake = { requests: [], renewals: [], authFrames: [], sockets: [], onActivity, onAuth, onRenew, acceptsSockets: true, upgrades: 0 };

  const http = createServer(async (req, res) => {
    const url = new URL(req.url, "http://localhost");
    const reply = ({ status = 200, headers = {}, body }) => {
      res.writeHead(status, { "content-type": "application/json", ...headers });
      res.end(typeof body === "string" ? body : JSON.stringify(body ?? {}));
    };
    if (url.pathname === "/v1/token") {
      const refreshToken = new URLSearchParams(await readBody(req)).get("refresh_token");
      fake.renewals.push({ refreshToken, key: url.searchParams.get("key") });
      return reply(fake.onRenew({ refreshToken }));
    }
    const token = req.headers.authorization?.replace("Bearer ", "");
    // Editors and cloud VMs probe newly opened local ports; those are not the listener.
    if (!token) return res.writeHead(401).end();
    const request = { at: Date.now(), method: req.method, path: url.pathname, cursor: url.searchParams.get("cursor"), token };
    fake.requests.push(request);
    return reply(fake.onActivity(request));
  });
  await new Promise((resolve) => http.listen(0, "127.0.0.1", resolve));

  const wss = new WebSocketServer({ noServer: true });
  http.on("upgrade", (req, socket, head) => {
    fake.upgrades += 1;
    if (onUpgrade?.(socket) || !fake.acceptsSockets) return socket.destroy();
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws));
  });
  wss.on("connection", (socket) => {
    fake.sockets.push(socket);
    socket.on("message", (data) => {
      const frame = JSON.parse(data.toString());
      if (frame.type === "ping" && answersPing) socket.send(JSON.stringify({ type: "pong" }));
      if (frame.type !== "auth") return;
      fake.authFrames.push(frame);
      const reply = fake.onAuth ? fake.onAuth(frame) : { type: "authenticated" };
      if (reply) socket.send(JSON.stringify(reply));
    });
  });

  const { port } = http.address();
  fake.baseUrl = `http://127.0.0.1:${port}`;
  fake.wsUrl = `ws://127.0.0.1:${port}/ws`;
  fake.tokenUrl = `${fake.baseUrl}/v1/token`;
  fake.push = (frame) => fake.sockets.at(-1).send(JSON.stringify(frame));
  fake.close = async () => {
    for (const socket of wss.clients) socket.terminate();
    http.closeAllConnections();
    await new Promise((resolve) => http.close(resolve));
  };
  return fake;
}
