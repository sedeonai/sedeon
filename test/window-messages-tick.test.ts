import { test, expect, describe } from 'bun:test';
import { INBOX_GUIDE, INBOX_ORDER_TEXT, INBOX_MCP_DEFAULT_LIMIT, INBOX_MAX_LIMIT } from '../src/messages.ts';

describe('WT-1 INBOX_GUIDE', () => {
  test('order · cap · ack · what to do when some are not shown', () => {
    expect(INBOX_GUIDE).toContain(INBOX_ORDER_TEXT.oldest);
    expect(INBOX_GUIDE).toContain(`default ${INBOX_MCP_DEFAULT_LIMIT}, max ${INBOX_MAX_LIMIT}`);
    expect(INBOX_GUIDE).toContain('until you ack it (messages.ack {id})');
    expect(INBOX_GUIDE).toContain("order:'newest'");
    expect(INBOX_GUIDE).toContain('not shown');
    expect(INBOX_GUIDE).toContain("cc'd to you");
    expect([INBOX_MCP_DEFAULT_LIMIT, INBOX_MAX_LIMIT]).toEqual([20, 100]);
  });
});
