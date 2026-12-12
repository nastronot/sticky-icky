// Mailing lists: pure data helpers (no DOM, no IndexedDB) for the bulk
// address-printing feature. An entry's `text` is the address exactly as the
// Address layer prints it, one line per row. CSV is only the import/export
// format; nothing column-shaped is stored.

import { ADDRESS_MAX_LINES } from './renderAddress.js';

export const CSV_COLUMNS = ['name', 'street', 'city', 'state', 'zip', 'country'];

let seq = 0;
function makeId(prefix) {
  return `${prefix}-${Date.now()}-${++seq}-${Math.random().toString(36).slice(2, 6)}`;
}

export function makeMailingList(name) {
  const now = Date.now();
  return { id: makeId('list'), name, createdAt: now, updatedAt: now, entries: [] };
}

/** lastPrintStatus: null (not printed) | 'ok' | 'unknown' (may have printed). */
export function makeEntry(text) {
  return { id: makeId('entry'), text, include: true, lastPrintedAt: null, lastPrintStatus: null };
}

/** Trim every line and drop blank lines at either end. */
export function cleanAddress(text) {
  return String(text ?? '')
    .split(/\r\n|\r|\n/)
    .map(l => l.trim())
    .join('\n')
    .replace(/^\n+|\n+$/g, '');
}

export function addressLineCount(text) {
  return text ? text.split('\n').length : 0;
}

/** The Address layer prints only the first ADDRESS_MAX_LINES lines. */
export function isTooLong(entry) {
  return addressLineCount(entry.text) > ADDRESS_MAX_LINES;
}

/** Split pasted text into addresses: blank lines separate them. */
export function splitPastedAddresses(text) {
  return cleanAddress(text).split(/\n{2,}/).map(cleanAddress).filter(Boolean);
}

// ── CSV ───────────────────────────────────────────────────────────────────────

/** RFC 4180 parser: quoted fields may hold commas, quotes ("") and newlines. */
export function parseCsv(input) {
  const text = String(input ?? '').replace(/^\uFEFF/, '');
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  const endRow = () => {
    row.push(field);
    rows.push(row);
    row = [];
    field = '';
  };
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c !== '"') field += c;
      else if (text[i + 1] === '"') { field += '"'; i++; }
      else quoted = false;
    } else if (c === '"' && field === '') quoted = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\n') endRow();
    else if (c === '\r') { if (text[i + 1] !== '\n') endRow(); }
    else field += c;
  }
  if (quoted) throw new Error('The CSV has a quote (") that is never closed.');
  if (field !== '' || row.length > 0) endRow();
  return rows.filter(r => r.some(f => f.trim() !== ''));
}

/**
 * CSV text → addresses. Columns are found by header name, in any order;
 * extra columns are ignored. Returns `{ addresses, warnings }`. Throws when
 * the file isn't a usable address list.
 */
export function addressesFromCsv(csv) {
  const [header, ...rows] = parseCsv(csv);
  if (!header) throw new Error('The CSV is empty.');
  const index = new Map(header.map((h, i) => [h.trim().toLowerCase(), i]));
  const missing = ['name', 'street', 'city', 'state', 'zip'].filter(c => !index.has(c));
  if (missing.length > 0) {
    throw new Error(`The CSV's first row must name its columns. Missing: ${missing.join(', ')}.`);
  }

  const addresses = [];
  const warnings = [];
  rows.forEach((row, i) => {
    const get = col => cleanAddress(row[index.get(col)] ?? '').replace(/^'(?='*[=+\-@])/, '');
    const [name, street, city, state, country] =
      ['name', 'street', 'city', 'state', 'country'].map(get);
    let zip = get('zip');
    // Spreadsheets drop the leading zero from ZIPs such as 03042.
    if (!country && /^\d{4}$/.test(zip)) zip = `0${zip}`;

    const cityState = [city, state].filter(Boolean).join(', ');
    const text = cleanAddress(
      [name, street, [cityState, zip].filter(Boolean).join(' '), country].filter(Boolean).join('\n'),
    );
    if (!text) return;
    addresses.push(text);

    const blank = Object.entries({ name, street, city, state, zip })
      .filter(([, v]) => !v).map(([k]) => k);
    if (blank.length > 0) warnings.push(`${name || `Row ${i + 2}`}: no ${blank.join(', ')}`);
    // An unquoted comma shifts every later column along by one.
    if (row.length > header.length) warnings.push(`${name || `Row ${i + 2}`}: too many columns (stray comma?)`);
  });
  return { addresses, warnings };
}

// "City, ST 12345", "City, ST 12345-6789" or "City, BC V7J 2H4".
const CITY_LINE = /^(.+), ([A-Z]{2}) (\d{5}(?:-\d{4})?|[A-Z]\d[A-Z] ?\d[A-Z]\d)$/;

/** Inverse of addressesFromCsv. An address with no recognisable city line
 *  keeps all its lines in `street`, so nothing is lost on a round trip. */
function addressToRow(text) {
  const [name, ...rest] = text.split('\n');
  for (const tail of [1, 2]) {
    const at = rest.length - tail;
    const m = at >= 0 ? CITY_LINE.exec(rest[at]) : null;
    if (m) return [name, rest.slice(0, at).join('\n'), m[1], m[2], m[3], rest[at + 1] ?? ''];
  }
  return [name, rest.join('\n'), '', '', '', ''];
}

/** Quote a field as needed. A leading = + - @ would run as a formula when the
 *  file is opened in a spreadsheet, so it gets a ' guard; addressesFromCsv
 *  removes exactly one, keeping the round trip lossless. */
function csvField(value) {
  const v = /^'*[=+\-@]/.test(value) ? `'${value}` : value;
  return /[",\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v;
}

export function entriesToCsv(entries) {
  return [CSV_COLUMNS, ...entries.map(e => addressToRow(e.text))]
    .map(r => r.map(csvField).join(','))
    .join('\n') + '\n';
}

// ── Merging and selecting ─────────────────────────────────────────────────────

function sameKey(text) {
  return text.toLowerCase().replace(/\s+/g, ' ').trim();
}

/** Append addresses, skipping any already present, so importing the same file
 *  twice is harmless and printed marks survive. */
export function addAddresses(entries, addresses) {
  const seen = new Set(entries.map(e => sameKey(e.text)));
  const added = [];
  for (const raw of addresses) {
    const text = cleanAddress(raw);
    const key = sameKey(text);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    added.push(makeEntry(text));
  }
  return { entries: [...entries, ...added], added: added.length, skipped: addresses.length - added.length };
}

/** Entries a run would print. 'unknown' entries are always held back until
 *  the user says whether the label came out — reprinting could duplicate. */
export function entriesToPrint(entries, skipPrinted = true) {
  return entries.filter(e =>
    e.include
    && e.lastPrintStatus !== 'unknown'
    && !(skipPrinted && e.lastPrintStatus === 'ok'));
}

// ── Design ────────────────────────────────────────────────────────────────────

/** The topmost visible Address layer (later in the array = on top). */
export function findAddressLayer(layers) {
  return layers.findLast(l => l.type === 'address' && l.visible) ?? null;
}

/** Copy of `layers` with `text` in the target Address layer. The Postcrossing
 *  ID is blanked: it belongs to one postcard, not to a mailing list. */
export function layersWithAddress(layers, text) {
  const target = findAddressLayer(layers);
  if (!target) throw new Error('This design has no visible Address layer.');
  return layers.map(l => (l === target ? { ...l, text, postcrossingId: '' } : l));
}
