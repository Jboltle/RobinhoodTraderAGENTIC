/** One tool call over a live session: its time limit, and what a refused login does to it. */
import { UnauthorizedError } from '@modelcontextprotocol/sdk/client/auth.js';
import { describe, expect, it, vi } from 'vitest';

import { createFakeDb } from '../../__tests__/fakeDb.js';
import { OrderNotSentError } from '../../broker/errors.js';
import { BROKER_CALL_TIMEOUT_MS, BROKER_REQUEST_TIMEOUT_MS } from '../../broker/orderSafety.js';
import { createLoginSaver } from '../loginSaver.js';
import { RobinhoodMcpClient } from '../mcpClient.js';

/** A connected session; `callTool` is the MCP SDK's own. Reconnecting gives the same one back. */
function connected(callTool: ReturnType<typeof vi.fn>): RobinhoodMcpClient {
  const db = createFakeDb();
  const mcp = new RobinhoodMcpClient({ accountId: 'account-1', db, logins: createLoginSaver(db) });
  const session = { client: { callTool } };
  Object.assign(mcp, session);
  vi.spyOn(mcp, 'ensureReady').mockImplementation(async () => void Object.assign(mcp, session));
  return mcp;
}

const ANSWER = { content: [] };

describe('RobinhoodMcpClient.callTool', () => {
  it('gives each request its own limit, well inside that of the whole call', async () => {
    const callTool = vi.fn(async () => ANSWER);
    await connected(callTool).callTool('get_accounts', {});

    expect(callTool).toHaveBeenCalledWith({ name: 'get_accounts', arguments: {} }, undefined, {
      timeout: BROKER_REQUEST_TIMEOUT_MS,
    });
    expect(BROKER_REQUEST_TIMEOUT_MS).toBeLessThan(BROKER_CALL_TIMEOUT_MS);
  });

  it('repeats a read after a refused login was renewed', async () => {
    const callTool = vi.fn().mockRejectedValueOnce(new UnauthorizedError()).mockResolvedValue(ANSWER);

    await expect(connected(callTool).callTool('get_accounts', {})).resolves.toEqual(ANSWER);
    expect(callTool).toHaveBeenCalledTimes(2);
  });

  it('never repeats an order, and says it was not sent', async () => {
    const callTool = vi.fn().mockRejectedValueOnce(new UnauthorizedError()).mockResolvedValue(ANSWER);

    await expect(connected(callTool).callTool('place_equity_order', {}, { once: true })).rejects.toBeInstanceOf(OrderNotSentError);
    expect(callTool).toHaveBeenCalledOnce();
  });
});
