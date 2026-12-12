import { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, Pencil, Printer, ScanText, Trash2, X } from 'lucide-react';
import OcrModal from './OcrModal.jsx';
import { runBulkPrint } from '../utils/bulkPrint.js';
import { encodePrintPayload } from '../utils/epl2.js';
import {
  addAddresses, addressLineCount, addressesFromCsv, cleanAddress, entriesToCsv,
  entriesToPrint, findAddressLayer, isTooLong, layersWithAddress, makeMailingList,
  splitPastedAddresses,
} from '../utils/mailingList.js';
import { sendPrint } from '../utils/printApi.js';
import { ADDRESS_MAX_LINES } from '../utils/renderAddress.js';
import { renderLayersToCanvas } from '../utils/renderDesign.js';
import { deleteMailingList, loadMailingLists, saveMailingList } from '../utils/storage.js';

const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const firstLine = entry => entry.text.split('\n')[0];

/** Serial transfer time at 38400 baud plus the backend's 1 s drain wait. */
function estimateRunTime(count, labelW, labelH) {
  const seconds = count * ((Math.ceil(labelW / 8) * labelH * 10) / 38400 + 1);
  return seconds < 60 ? 'under a minute' : `about ${plural(Math.round(seconds / 60), 'minute')}`;
}

/**
 * Mailing lists: import / edit addresses, preview each one in the current
 * design, and print one label per ticked entry. The design itself is never
 * modified — every label is rendered from a copy of `layers`.
 */
export default function MailingListModal({ layers, labelW, labelH, gammaCorrect, printSettings, onClose }) {
  const [lists, setLists] = useState(null); // null while loading
  const [listId, setListId] = useState(null);
  const [previewId, setPreviewId] = useState(null);
  const [skipPrinted, setSkipPrinted] = useState(true);
  const [editor, setEditor] = useState(null); // null | { id: entryId | null, text }
  const [ocrOpen, setOcrOpen] = useState(false);
  const [notice, setNotice] = useState(null); // null | { kind: 'ok' | 'error', text, details? }
  const [progress, setProgress] = useState(null); // non-null while a run is active
  const [stopping, setStopping] = useState(false);

  // Async work (a print run, a file read) outlives the render it started in,
  // so changes are always applied to the latest lists, never a stale copy.
  const listsRef = useRef([]);
  const stopRef = useRef(false);
  const panelRef = useRef(null);
  const fileRef = useRef(null);
  const canvasRef = useRef(null);

  const running = progress !== null;
  const list = lists?.find(l => l.id === listId) ?? null;
  const entries = useMemo(() => list?.entries ?? [], [list]);
  const queue = entriesToPrint(entries, skipPrinted);
  const included = entries.filter(e => e.include);
  const addressLayers = layers.filter(l => l.type === 'address' && l.visible);
  const targetLayer = findAddressLayer(layers);

  const applyLists = (next) => {
    listsRef.current = next;
    setLists(next);
  };

  useEffect(() => {
    panelRef.current?.focus();
    let cancelled = false;
    loadMailingLists().then((loaded) => {
      if (cancelled) return;
      loaded.sort((a, b) => b.updatedAt - a.updatedAt);
      applyLists(loaded);
      setListId(loaded[0]?.id ?? null);
    }).catch((err) => {
      if (cancelled) return;
      applyLists([]);
      setNotice({ kind: 'error', text: `Could not load mailing lists: ${err.message}` });
    });
    return () => { cancelled = true; };
  }, []);

  // Leaving mid-run would strand the rest of the list.
  useEffect(() => {
    if (!running) return;
    const warn = e => e.preventDefault();
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [running]);

  // ── Saving ────────────────────────────────────────────────────────────────

  /** Apply `change` to a list and save it. Rejects if the save fails. */
  const commit = async (id, change) => {
    const current = listsRef.current.find(l => l.id === id);
    const next = { ...current, ...change(current) };
    applyLists(listsRef.current.map(l => (l.id === id ? next : l)));
    await saveMailingList(next);
  };

  const edit = change => commit(listId, change).catch(err =>
    setNotice({ kind: 'error', text: `Could not save: ${err.message}` }));

  const patchEntries = (patch, match = () => true) =>
    edit(l => ({ entries: l.entries.map(e => (match(e) ? { ...e, ...patch } : e)) }));
  const patchEntry = (id, patch) => patchEntries(patch, e => e.id === id);

  const createList = async (name) => {
    const created = makeMailingList(name);
    applyLists([...listsRef.current, created]);
    setListId(created.id);
    await saveMailingList(created);
    return created.id;
  };

  const handleNewList = () => {
    setNotice(null);
    createList('New list').catch(err =>
      setNotice({ kind: 'error', text: `Could not save: ${err.message}` }));
  };

  const handleDeleteList = async () => {
    if (!window.confirm(`Delete "${list.name}" and its ${plural(entries.length, 'address', 'addresses')}?`)) return;
    try {
      await deleteMailingList(list.id);
      const rest = listsRef.current.filter(l => l.id !== list.id);
      applyLists(rest);
      setListId(rest[0]?.id ?? null);
      setNotice(null);
    } catch (err) {
      setNotice({ kind: 'error', text: `Could not delete: ${err.message}` });
    }
  };

  // ── Adding addresses ──────────────────────────────────────────────────────

  const append = async (addresses, warnings = [], newListName = 'Mailing list') => {
    const id = listId ?? await createList(newListName);
    let result;
    await commit(id, (l) => {
      result = addAddresses(l.entries, addresses);
      return { entries: result.entries };
    });
    const skipped = result.skipped > 0 ? ` Skipped ${result.skipped} already in the list.` : '';
    setNotice({
      kind: warnings.length > 0 ? 'error' : 'ok',
      text: `Added ${plural(result.added, 'address', 'addresses')}.${skipped}${warnings.length > 0 ? ' Check these:' : ''}`,
      details: warnings,
    });
  };

  const handleCsvFile = async (e) => {
    const file = e.target.files?.[0];
    e.target.value = ''; // so picking the same file again still fires
    if (!file) return;
    try {
      const { addresses, warnings } = addressesFromCsv(await file.text());
      await append(addresses, warnings, file.name.replace(/\.[^.]+$/, ''));
    } catch (err) {
      setNotice({ kind: 'error', text: `Import failed: ${err.message}` });
    }
  };

  const handleEditorSave = async () => {
    try {
      if (editor.id === null) {
        await append(splitPastedAddresses(editor.text));
      } else {
        const text = cleanAddress(editor.text);
        const before = entries.find(e => e.id === editor.id);
        // A corrected address needs a new label, so drop its printed mark.
        if (text !== before.text) {
          await patchEntry(editor.id, { text, lastPrintStatus: null, lastPrintedAt: null });
        }
      }
      setEditor(null);
    } catch (err) {
      setNotice({ kind: 'error', text: `Could not save: ${err.message}` });
    }
  };

  const handleExport = () => {
    const url = URL.createObjectURL(new Blob([entriesToCsv(entries)], { type: 'text/csv' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = `${list.name.replace(/[^\w.-]+/g, '_') || 'mailing-list'}.csv`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  // ── Preview ───────────────────────────────────────────────────────────────

  const previewable = included.length > 0 ? included : entries;
  const previewEntry = entries.find(e => e.id === previewId) ?? previewable[0] ?? null;
  const previewPos = previewable.findIndex(e => e.id === previewEntry?.id);
  const previewText = previewEntry?.text ?? null;

  const stepPreview = (delta) => {
    const n = previewable.length;
    setPreviewId(previewable[(previewPos + delta + n) % n].id);
  };

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || previewText === null || !targetLayer) return;
    let cancelled = false;
    renderLayersToCanvas(layersWithAddress(layers, previewText), labelW, labelH, gammaCorrect)
      .then((rendered) => {
        if (cancelled) return;
        canvas.width = labelW;
        canvas.height = labelH;
        canvas.getContext('2d').drawImage(rendered, 0, 0);
      })
      .catch(err => !cancelled && setNotice({ kind: 'error', text: `Preview failed: ${err.message}` }));
    return () => { cancelled = true; };
  }, [layers, targetLayer, previewText, labelW, labelH, gammaCorrect]);

  // ── Printing ──────────────────────────────────────────────────────────────

  const handlePrint = async () => {
    const tooLong = queue.filter(isTooLong);
    if (tooLong.length > 0 && !window.confirm(
      `These have more than ${ADDRESS_MAX_LINES} lines, and the extra lines won't print:\n\n`
      + `${tooLong.map(firstLine).join('\n')}\n\nPrint anyway?`)) return;

    const { darkness, speed, xOffset, yOffset } = printSettings;
    stopRef.current = false;
    setStopping(false);
    setNotice(null);
    setEditor(null);
    setProgress({ index: 0, total: queue.length, entry: queue[0] });

    const { printed, stopped, failed } = await runBulkPrint({
      entries: queue,
      render: async (entry) => {
        const canvas = await renderLayersToCanvas(
          layersWithAddress(layers, entry.text), labelW, labelH, gammaCorrect);
        const { data } = canvas.getContext('2d').getImageData(0, 0, labelW, labelH);
        return encodePrintPayload(data, labelW, labelH, labelW, labelH, darkness, speed, 1, xOffset, yOffset);
      },
      send: sendPrint,
      mark: (id, patch) => commit(listId, l => ({
        entries: l.entries.map(e => (e.id === id ? { ...e, ...patch } : e)),
      })),
      onProgress: (p) => {
        setProgress(p);
        setPreviewId(p.entry.id);
      },
      shouldStop: () => stopRef.current,
    });

    setProgress(null);
    const sent = `Sent ${printed} of ${plural(queue.length, 'label')}.`;
    if (failed) {
      const hint = failed.outcome === 'unknown'
        ? 'That label may have printed. Check the printer, then choose "It printed" or "Print again" on its row.'
        : 'That label did not print. Press Print to carry on from it.';
      setNotice({ kind: 'error', text: `${sent} Stopped at ${firstLine(failed.entry)}: ${failed.error}. ${hint}` });
    } else {
      setNotice({ kind: 'ok', text: stopped ? `${sent} Press Print to carry on.` : sent });
    }
  };

  // ── Keyboard / closing ────────────────────────────────────────────────────

  const close = () => { if (!running) onClose(); };

  const onKeyDown = (e) => {
    // Keep the studio's document-level shortcuts (Delete removes a layer,
    // ctrl+z undoes) away from the design while this modal is open.
    e.stopPropagation();
    if (e.key === 'Escape') {
      if (editor) setEditor(null); else close();
    }
  };

  const printedCount = entries.filter(e => e.lastPrintStatus !== null).length;
  const unknownCount = included.filter(e => e.lastPrintStatus === 'unknown').length;
  const allPrinted = included.length > 0 && queue.length === 0 && unknownCount === 0;

  return (
    <>
      <div className="cal-backdrop" onKeyDown={onKeyDown} onClick={e => e.target === e.currentTarget && close()}>
        <div className="cal-panel ml-panel" ref={panelRef} tabIndex={-1} role="dialog" aria-label="Mailing list">
          <div className="cal-header">
            <h2>Mailing list</h2>
            <button type="button" className="cal-close" onClick={close} disabled={running} aria-label="Close">
              <X size={16} />
            </button>
          </div>

          <div className="ml-toolbar">
            {list && (
              <>
                <select
                  value={listId}
                  onChange={e => { setListId(e.target.value); setNotice(null); setEditor(null); }}
                  disabled={running}
                  aria-label="Choose a list"
                >
                  {lists.map(l => <option key={l.id} value={l.id}>{l.name}</option>)}
                </select>
                <input
                  key={list.id}
                  type="text"
                  defaultValue={list.name}
                  onBlur={(e) => {
                    const name = e.target.value.trim();
                    if (!name) e.target.value = list.name;
                    else if (name !== list.name) edit(() => ({ name }));
                  }}
                  disabled={running}
                  aria-label="List name"
                  title="Rename this list"
                />
                <button type="button" className="cal-btn" onClick={handleDeleteList} disabled={running}>Delete list</button>
              </>
            )}
            <button type="button" className="cal-btn" onClick={handleNewList} disabled={running || !lists}>New list</button>
          </div>

          <div className="ml-toolbar">
            <button type="button" className="cal-btn primary" onClick={() => fileRef.current.click()} disabled={running || !lists}>Load CSV…</button>
            <input ref={fileRef} type="file" accept=".csv,text/csv" onChange={handleCsvFile} hidden />
            <button type="button" className="cal-btn" onClick={() => setEditor({ id: null, text: '' })} disabled={running || !lists}>Add addresses…</button>
            <button type="button" className="cal-btn" onClick={handleExport} disabled={entries.length === 0}>Save CSV</button>
          </div>

          {notice && (
            <div className={`ml-notice ${notice.kind}`} role="status">
              {notice.text}
              {notice.details?.length > 0 && <ul>{notice.details.map(d => <li key={d}>{d}</li>)}</ul>}
            </div>
          )}

          {editor && (
            <div className="ml-editor">
              <label htmlFor="ml-editor-text">
                {editor.id === null ? 'Type or paste addresses. Leave a blank line between them.' : 'Edit address'}
              </label>
              <textarea
                id="ml-editor-text"
                rows={6}
                autoFocus
                value={editor.text}
                onChange={e => setEditor({ ...editor, text: e.target.value })}
              />
              <div className="ml-toolbar">
                {editor.id === null && (
                  <button type="button" className="cal-btn" onClick={() => setOcrOpen(true)}>
                    <ScanText size={14} /> OCR from image…
                  </button>
                )}
                <span className="ml-spacer" />
                <button type="button" className="cal-btn" onClick={() => setEditor(null)}>Cancel</button>
                <button type="button" className="cal-btn primary" onClick={handleEditorSave} disabled={!editor.text.trim()}>
                  {editor.id === null ? 'Add' : 'Save'}
                </button>
              </div>
            </div>
          )}

          <div className="ml-body">
            <div className="ml-list">
              {entries.length > 0 ? (
                <>
                  <div className="ml-toolbar ml-list-tools">
                    <button type="button" className="cal-btn" onClick={() => patchEntries({ include: true })} disabled={running}>All</button>
                    <button type="button" className="cal-btn" onClick={() => patchEntries({ include: false })} disabled={running}>None</button>
                    <span className="ml-spacer" />
                    <span>{included.length} of {entries.length} ticked</span>
                  </div>
                  <ul className="ml-entries">
                    {entries.map(entry => (
                      <li key={entry.id} className={entry.id === previewEntry?.id ? 'active' : ''}>
                        <input
                          type="checkbox"
                          checked={entry.include}
                          onChange={e => patchEntry(entry.id, { include: e.target.checked })}
                          disabled={running}
                          aria-label={`Print ${firstLine(entry)}`}
                        />
                        <div className="ml-entry-main">
                          <button type="button" className="ml-entry-text" onClick={() => setPreviewId(entry.id)} disabled={running}>
                            <strong>{firstLine(entry)}</strong>
                            <span>{entry.text.split('\n').slice(1).join(' · ')}</span>
                          </button>
                          {isTooLong(entry) && (
                            <span className="ml-badge warn">{addressLineCount(entry.text)} lines, only {ADDRESS_MAX_LINES} print</span>
                          )}
                          {entry.lastPrintStatus === 'ok' && (
                            <span className="ml-badge">
                              Printed {new Date(entry.lastPrintedAt).toLocaleDateString()}
                              <button type="button" onClick={() => patchEntry(entry.id, { lastPrintStatus: null, lastPrintedAt: null })} disabled={running}>Mark not printed</button>
                            </span>
                          )}
                          {entry.lastPrintStatus === 'unknown' && !(running && progress.entry.id === entry.id) && (
                            <span className="ml-badge warn">
                              May have printed
                              <button type="button" onClick={() => patchEntry(entry.id, { lastPrintStatus: 'ok', lastPrintedAt: Date.now() })} disabled={running}>It printed</button>
                              <button type="button" onClick={() => patchEntry(entry.id, { lastPrintStatus: null, lastPrintedAt: null })} disabled={running}>Print again</button>
                            </span>
                          )}
                        </div>
                        <button type="button" className="ml-icon" onClick={() => setEditor({ id: entry.id, text: entry.text })} disabled={running} aria-label={`Edit ${firstLine(entry)}`}><Pencil size={14} /></button>
                        <button
                          type="button"
                          className="ml-icon"
                          onClick={() => window.confirm(`Remove ${firstLine(entry)}?`)
                            && edit(l => ({ entries: l.entries.filter(e => e.id !== entry.id) }))}
                          disabled={running}
                          aria-label={`Remove ${firstLine(entry)}`}
                        ><Trash2 size={14} /></button>
                      </li>
                    ))}
                  </ul>
                </>
              ) : (
                <p className="ml-empty">
                  {lists ? 'No addresses yet. Load a CSV with the columns name, street, city, state, zip and country.' : 'Loading…'}
                </p>
              )}
            </div>

            <div className="ml-preview">
              {!targetLayer && (
                <p className="ml-notice error">This design has no visible Address layer. Close this window and add one, or load a label design that has one.</p>
              )}
              {addressLayers.length > 1 && (
                <p className="ml-notice">This design has {addressLayers.length} Address layers. Addresses go in the top one, "{targetLayer.name}".</p>
              )}
              {targetLayer && previewEntry && (
                <>
                  <canvas ref={canvasRef} aria-label={`Label preview for ${firstLine(previewEntry)}`} />
                  <div className="ml-toolbar ml-preview-nav">
                    <button type="button" className="cal-btn" onClick={() => stepPreview(-1)} disabled={running} aria-label="Previous label"><ChevronLeft size={16} /></button>
                    <span>{previewPos >= 0 ? `${previewPos + 1} of ${previewable.length}` : 'Not ticked'}</span>
                    <button type="button" className="cal-btn" onClick={() => stepPreview(1)} disabled={running} aria-label="Next label"><ChevronRight size={16} /></button>
                  </div>
                </>
              )}
            </div>
          </div>

          <div className="cal-actions ml-actions">
            {running ? (
              <>
                <span role="status">{progress.index + 1} / {progress.total} — {firstLine(progress.entry)}</span>
                <span className="ml-spacer" />
                <button type="button" className="cal-btn" onClick={() => { stopRef.current = true; setStopping(true); }} disabled={stopping}>
                  {stopping ? 'Stopping after this label…' : 'Stop'}
                </button>
              </>
            ) : (
              <>
                <label className="save-dialog-checkbox">
                  <input type="checkbox" checked={skipPrinted} onChange={e => setSkipPrinted(e.target.checked)} />
                  <span>Skip already printed</span>
                </label>
                {printedCount > 0 && (
                  <button
                    type="button"
                    className="cal-btn"
                    onClick={() => window.confirm(`Clear the printed marks on ${plural(printedCount, 'address', 'addresses')}? They will all print again.`)
                      && patchEntries({ lastPrintStatus: null, lastPrintedAt: null })}
                  >Clear printed marks</button>
                )}
                <span className="ml-spacer" />
                {queue.length > 0 && <span>{estimateRunTime(queue.length, labelW, labelH)}</span>}
                <button type="button" className="cal-btn primary" onClick={handlePrint} disabled={queue.length === 0 || !targetLayer}>
                  <Printer size={14} /> Print selected ({queue.length}){allPrinted ? ' — all printed' : ''}
                </button>
              </>
            )}
          </div>
        </div>
      </div>

      {ocrOpen && (
        <OcrModal
          onCancel={() => setOcrOpen(false)}
          onResult={(text) => {
            setEditor(ed => ({ id: null, text: [ed?.text.trim(), text].filter(Boolean).join('\n\n') }));
            setOcrOpen(false);
          }}
        />
      )}
    </>
  );
}
