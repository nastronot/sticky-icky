/**
 * Print entries one at a time, stopping at the first problem.
 *
 * Each entry is saved as 'unknown' BEFORE its label is sent and settled
 * after the reply. If the page dies mid-send, the entry comes back as "may
 * have printed" instead of silently printing twice.
 *
 *   render(entry) → request body for that label
 *   send(body)    → { outcome, error? }  (see printApi.js)
 *   mark(id, patch) → persists the patch; rejects if it can't be saved
 *
 * Resolves to { printed, stopped, failed: null | { entry, outcome, error } }.
 */
export async function runBulkPrint({ entries, render, send, mark, onProgress, shouldStop }) {
  let printed = 0;
  const fail = (entry, outcome, error) => ({ printed, stopped: false, failed: { entry, outcome, error } });

  for (const [index, entry] of entries.entries()) {
    if (shouldStop()) return { printed, stopped: true, failed: null };
    onProgress?.({ index, total: entries.length, entry });

    const before = { lastPrintStatus: entry.lastPrintStatus, lastPrintedAt: entry.lastPrintedAt };
    let body;
    try {
      body = await render(entry);
      await mark(entry.id, { lastPrintStatus: 'unknown' });
    } catch (err) {
      return fail(entry, 'notPrinted', err.message);
    }

    const { outcome, error } = await send(body);
    try {
      if (outcome === 'ok') {
        printed++;
        await mark(entry.id, { lastPrintStatus: 'ok', lastPrintedAt: Date.now() });
      } else if (outcome === 'notPrinted') {
        await mark(entry.id, before);
      }
    } catch (err) {
      return fail(entry, 'unknown', `Could not save the printed mark: ${err.message}`);
    }
    if (outcome !== 'ok') return fail(entry, outcome, error);
  }
  return { printed, stopped: false, failed: null };
}
