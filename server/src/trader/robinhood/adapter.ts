import type { BrokerAdapter } from '../broker/types.js';
import { RobinhoodBroker } from './broker.js';
import type { LoginSaver } from './loginSaver.js';
import { RobinhoodMcpClient } from './mcpClient.js';
import { RobinhoodTools } from './tools.js';
import type { BrokerTokenStore } from './types.js';

export function createRobinhoodAdapter(db: BrokerTokenStore, logins: LoginSaver): BrokerAdapter {
  return {
    id: 'robinhood',
    open(account) {
      const mcp = new RobinhoodMcpClient({ accountId: account.id, db, logins });
      return { session: mcp, broker: new RobinhoodBroker(new RobinhoodTools(mcp)) };
    },
  };
}
