import { afterEach, describe, expect, it, vi } from 'vitest';
import { runBulkPrint } from './bulkPrint.js';
import { sendPrint } from './printApi.js';

function harness(outcomes, overrides = {}) {
  const entries = ['a', 'b', 'c'].map(id => ({ id, lastPrintStatus: null, lastPrintedAt: null }));
  const state = new Map(entries.map(e => [e.id, { ...e }]));
  const sent = [];
  const opts = {
    entries,
    render: async e => e.id,
    send: async (body) => {
      // The entry must already be saved as 'unknown' when its bytes go out.
      expect(state.get(body).lastPrintStatus).toBe('unknown');
      sent.push(body);
      return outcomes[sent.length - 1] ?? { outcome: 'ok' };
    },
    mark: async (id, patch) => { Object.assign(state.get(id), patch); },
    shouldStop: () => false,
    ...overrides,
  };
  const statuses = () => [...state.values()].map(e => e.lastPrintStatus);
  return { run: () => runBulkPrint(opts), sent, statuses };
}

describe('runBulkPrint', () => {
  it('prints each entry once, in order', async () => {
    const h = harness([]);
    expect(await h.run()).toEqual({ printed: 3, stopped: false, failed: null });
    expect(h.sent).toEqual(['a', 'b', 'c']);
    expect(h.statuses()).toEqual(['ok', 'ok', 'ok']);
  });
  it('a rejected label stops the run and stays unprinted', async () => {
    const h = harness([{ outcome: 'ok' }, { outcome: 'notPrinted', error: '429' }]);
    const r = await h.run();
    expect(r).toMatchObject({ printed: 1, failed: { outcome: 'notPrinted', error: '429' } });
    expect(h.sent).toEqual(['a', 'b']);
    expect(h.statuses()).toEqual(['ok', null, null]);
  });
  it('an unclear result stops the run and stays unknown', async () => {
    const h = harness([{ outcome: 'unknown', error: 'timeout' }]);
    expect((await h.run()).failed.outcome).toBe('unknown');
    expect(h.sent).toEqual(['a']);
    expect(h.statuses()).toEqual(['unknown', null, null]);
  });
  it('stops between labels', async () => {
    let calls = 0;
    const h = harness([], { shouldStop: () => ++calls > 1 });
    expect(await h.run()).toEqual({ printed: 1, stopped: true, failed: null });
    expect(h.sent).toEqual(['a']);
  });
  it('sends nothing when the mark cannot be saved first', async () => {
    const h = harness([], { mark: async () => { throw new Error('quota'); } });
    expect((await h.run()).failed).toMatchObject({ outcome: 'notPrinted', error: 'quota' });
    expect(h.sent).toEqual([]);
  });
});

describe('sendPrint', () => {
  afterEach(() => vi.unstubAllGlobals());
  const reply = (status, body) => vi.stubGlobal('fetch', async () => new Response(body, { status }));
  it.each([
    [200, '{"status":"ok"}', 'ok'],
    [200, '<html>login</html>', 'unknown'],
    [429, '{"detail":"Rate limit exceeded"}', 'notPrinted'],
    [422, '{"detail":[{"msg":"bad"}]}', 'notPrinted'],
    [500, '{"detail":"serial"}', 'unknown'],
    [504, '<html>', 'unknown'],
  ])('HTTP %i %s → %s', async (status, body, outcome) => {
    reply(status, body);
    expect((await sendPrint({})).outcome).toBe(outcome);
  });
  it('a dropped connection is unknown', async () => {
    vi.stubGlobal('fetch', async () => { throw new Error('gone'); });
    expect(await sendPrint({})).toEqual({ outcome: 'unknown', error: 'gone' });
  });
});
