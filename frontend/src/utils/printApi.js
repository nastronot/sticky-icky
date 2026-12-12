/**
 * Send one encoded label to the backend.
 *
 * Never throws. Returns `{ outcome, error? }`:
 *   'ok'         — the backend wrote every byte to the printer
 *   'notPrinted' — rejected before the printer was touched (4xx)
 *   'unknown'    — the label may or may not have printed: a 5xx, a dropped
 *                  connection, or a reply that isn't from our backend
 */
export async function sendPrint(body) {
  const apiBase = import.meta.env.VITE_API_URL || 'http://localhost:8765';
  let res;
  try {
    res = await fetch(`${apiBase}/print`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  } catch (err) {
    return { outcome: 'unknown', error: err.message };
  }
  const json = await res.json().catch(() => null);
  if (res.ok && json?.status === 'ok') return { outcome: 'ok' };
  const detail = typeof json?.detail === 'string' ? json.detail : `Unexpected reply (HTTP ${res.status})`;
  const rejected = res.status >= 400 && res.status < 500;
  return { outcome: rejected ? 'notPrinted' : 'unknown', error: detail };
}
