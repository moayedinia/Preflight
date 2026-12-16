import { describe, it } from 'node:test';
import assert from 'node:assert';
import { releasePanelResolver } from '../index';

describe('Webhook address for the Jira page', () => {
  it('returns the address Forge gives for the pipe intake trigger', async () => {
    const g = globalThis as any;
    const previous = g.api;
    const requested: string[] = [];
    g.api = {
      webTrigger: {
        getUrl: async (key: string) => {
          requested.push(key);
          return 'https://example.test/x1/abc';
        },
      },
    };
    try {
      const result = await (releasePanelResolver as any)({ call: { functionKey: 'getWebhookUrl' }, context: {} }, {});
      assert.deepStrictEqual(result, { url: 'https://example.test/x1/abc' });
      assert.deepStrictEqual(requested, ['preflight-pipe-intake']);
    } finally {
      g.api = previous;
    }
  });
});
