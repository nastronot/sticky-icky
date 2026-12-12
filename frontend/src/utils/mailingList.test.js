import { describe, expect, it } from 'vitest';
import {
  addAddresses, addressesFromCsv, entriesToCsv, entriesToPrint, findAddressLayer,
  isTooLong, layersWithAddress, makeEntry, parseCsv, splitPastedAddresses,
} from './mailingList.js';

const HEAD = 'name,street,city,state,zip,country\n';

describe('parseCsv', () => {
  it('handles quotes, embedded commas and newlines, CRLF and a BOM', () => {
    expect(parseCsv('\uFEFFa,b\r\n"x, ""y""","1\n2"\r\n')).toEqual([['a', 'b'], ['x, "y"', '1\n2']]);
  });
  it('rejects an unclosed quote instead of swallowing the rest of the file', () => {
    expect(() => parseCsv('a\n"oops\nb\nc')).toThrow(/never closed/);
  });
});

describe('addressesFromCsv', () => {
  it('builds address blocks, with country on its own line only when given', () => {
    const { addresses, warnings } = addressesFromCsv(
      `${HEAD}A & B,1 Main St,Pearl,MS,39208,\nF,2 Rd,North Vancouver,BC,V7J 2H4,Canada\n`);
    expect(addresses).toEqual([
      'A & B\n1 Main St\nPearl, MS 39208',
      'F\n2 Rd\nNorth Vancouver, BC V7J 2H4\nCanada',
    ]);
    expect(warnings).toEqual([]);
  });
  it('finds columns by name in any order and ignores extras', () => {
    expect(addressesFromCsv('zip,notes,Name,State,city,street\n39208,hi,A,MS,Pearl,1 Main').addresses)
      .toEqual(['A\n1 Main\nPearl, MS 39208']);
  });
  it('restores a leading zero a spreadsheet dropped', () => {
    expect(addressesFromCsv(`${HEAD}A,1 Main,Epping,NH,3042,`).addresses[0]).toMatch(/NH 03042$/);
  });
  it('warns about blanks and stray commas', () => {
    const { warnings } = addressesFromCsv(`${HEAD}A,1 Main,,,,\nB,1 Main, Apt 2,Pearl,MS,39208,\n`);
    expect(warnings).toEqual(['A: no city, state, zip', 'B: too many columns (stray comma?)']);
  });
  it('rejects a file without a header row', () => {
    expect(() => addressesFromCsv('A,1 Main,Pearl,MS,39208,')).toThrow(/Missing: name/);
  });
});

describe('entriesToCsv', () => {
  it('round-trips every address shape', () => {
    const texts = [
      'A\n1 Main St\nPearl, MS 39208',
      'B, Jr.\nApt "2"\n1 Main St\nPearl, MS 39208-1234',
      'F\n2 Rd\nNorth Vancouver, BC V7J 2H4\nCanada',
      'Someone\nOdd Strasse 5\n10115 Berlin\nGermany',
      'Name only',
    ];
    expect(addressesFromCsv(entriesToCsv(texts.map(makeEntry))).addresses).toEqual(texts);
  });
});

describe('spreadsheet formulas', () => {
  it('are neutralised on export and restored on import', () => {
    const texts = ['=HYPERLINK("http://x")\n+1 Main St\nPearl, MS 39208', "'=x\n@home", "O'Brien\n-5 Rd"];
    const csv = entriesToCsv(texts.map(makeEntry));
    for (const cell of parseCsv(csv).flat()) expect(cell).not.toMatch(/^[=+\-@]/);
    expect(addressesFromCsv(csv).addresses).toEqual(texts);
  });
});

describe('lists', () => {
  it('splits pasted text on blank lines', () => {
    expect(splitPastedAddresses('\n A \n1 Main\n\n \n\nB\n2 Main\n')).toEqual(['A\n1 Main', 'B\n2 Main']);
  });
  it('re-importing adds nothing and keeps printed marks', () => {
    const first = addAddresses([], ['A\n1 Main', 'a\n1  main', 'B\n2 Main']);
    expect([first.added, first.skipped]).toEqual([2, 1]);
    first.entries[0].lastPrintStatus = 'ok';
    const again = addAddresses(first.entries, ['A\n1 Main', 'B\n2 Main', 'C']);
    expect([again.added, again.skipped]).toEqual([1, 2]);
    expect(again.entries[0].lastPrintStatus).toBe('ok');
  });
  it('never selects unknown entries, and skips printed ones unless asked', () => {
    const e = (id, include, lastPrintStatus) => ({ id, include, lastPrintStatus });
    const all = [e(1, true, null), e(2, false, null), e(3, true, 'ok'), e(4, true, 'unknown')];
    expect(entriesToPrint(all).map(x => x.id)).toEqual([1]);
    expect(entriesToPrint(all, false).map(x => x.id)).toEqual([1, 3]);
  });
  it('flags addresses longer than the layer can print', () => {
    expect(isTooLong(makeEntry('1\n2\n3\n4\n5\n6\n7'))).toBe(false);
    expect(isTooLong(makeEntry('1\n2\n3\n4\n5\n6\n7\n8'))).toBe(true);
  });
});

describe('layersWithAddress', () => {
  const layers = [
    { id: 1, type: 'address', visible: true, text: 'low' },
    { id: 2, type: 'address', visible: true, text: 'top', postcrossingId: 'US-1' },
    { id: 3, type: 'address', visible: false, text: 'hidden' },
  ];
  it('fills the topmost visible Address layer without touching the original', () => {
    expect(findAddressLayer(layers).id).toBe(2);
    const out = layersWithAddress(layers, 'NEW');
    expect(out[1]).toMatchObject({ text: 'NEW', postcrossingId: '' });
    expect([out[0], out[2]]).toEqual([layers[0], layers[2]]);
    expect(layers[1].text).toBe('top');
  });
  it('throws when there is nowhere to put the address', () => {
    expect(() => layersWithAddress([layers[2]], 'x')).toThrow(/no visible Address layer/);
  });
});
