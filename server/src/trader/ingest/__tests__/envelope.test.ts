import { describe, expect, it } from 'vitest';

import management from '../../../relaydesk/__fixtures__/management.placeholder.json' with { type: 'json' };
import { ingestParsedVerdict, mapIngestEvent, relayDeskVerdictToCallout } from '../envelope.js';

describe('RelayDesk ingest envelope', () => {
  it('turns a trim card into a sell callout the pipeline can run', () => {
    const mapped = mapIngestEvent(management);
    const parsed = ingestParsedVerdict(mapped);
    expect(parsed.status).toBe('callout');
    expect(relayDeskVerdictToCallout(mapped)?.action).toBe('sell');
  });
});