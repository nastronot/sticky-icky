# Bulk address printing — design

Date: 2026-12-03 · Status: approved and built 2026-12-11 (v3.7.0)

## Intent

Matt is sending Christmas cards. He wants to keep a list of addresses in Sticky Icky and print one address label per person in a single run, using a label design he has already made. The list doesn't exist yet. He will build it inside the app, so the app is where the list lives.

Success: Matt types or pastes the addresses once, presses one button, and gets one correct label per person. Next December he opens the same list and does it again.

**Decided 2026-12-04: the cards are 4×6 postcards with no envelope.** The thermal label sticks straight onto the back of the card. USPS expects the address in a particular place:

- on the **right half** of the back
- reading **parallel to the 6" side**, so the card is turned sideways
- with the **bottom ⅝"** left clear for the barcode the sorting machines print

So the label stock must fit in roughly the right half of a 4×6 back. This changes no code: it constrains which label preset Matt picks. Confirm the exact label stock when the cards arrive.

## Goals

- **Mailing lists** stored in the browser, by name (e.g. "Christmas 2026"). Each entry is one address of up to 7 lines.
- **Fast entry:**
  - Paste many addresses at once, with a blank line between addresses.
  - Add or edit single entries.
  - OCR into a new entry, reusing the existing OCR modal.
- **Print all:** render the current design once per selected entry, with that entry in the design's Address layer, and print each label in turn.
- **Resume safely:** each entry records when it was last printed. A run that stops partway can carry on without reprinting labels that already came out.
- **Import and backup:** load a list from a CSV file and save it back to one. The browser's storage (IndexedDB) can be wiped by clearing site data, and a family address list is worth keeping.

## Non-goals

- Importing from phone contacts or spreadsheet files other than CSV.
- Merging list data into layers other than Address (no "Dear {name}" in a Text layer).
- Automating the return address. That is just another design.
- Sorting, de-duplication or address validation.

## Anti-goals (would make this a failure even if it works)

- **Printing duplicates** after an error or a resume.
- **Losing address lines silently.** The Address layer keeps only the first 7 lines. An entry with more must be flagged before printing, not cut off quietly.
- **Feeding labels into a broken printer.** On the first failed print, the run stops. It must not keep trying the rest.
- **A bulk label that differs from a normal print** of the same design and address.

## Constraints found in the code

- **Printing is one request per label.** `handlePrint` in `App.jsx` reads the on-screen canvas, packs it with `encodePrintPayload`, and sends `POST /print`.
- **The backend blocks until the bytes are sent.** It sleeps for `len(payload) × 10 / 38400 + 1` seconds. So sending labels one after another, each waiting for the last reply, paces itself:
  - about 12 s per 4×2" label
  - about 5 s per 2.25×1.25" label (about 12 per minute)
- **`/print` is limited to 10 requests per minute per IP address.** Small labels would hit that limit.
- **Request bodies are capped at 1 MB** by nginx. This rules out sending a whole batch in one request: 60 labels at 4×2" is about 3.3 MB.
- **`renderDesignToCanvas(design)`** in `utils/renderDesign.js` already renders a saved design offscreen at full label resolution. The Gallery uses it.
- **IndexedDB is at `DB_VERSION = 3`.** A new store means a version 4 upgrade.

## Approaches considered

1. **Send labels one at a time from the browser, and raise the limit** *(picked)*.
   - The frontend loops over entries, renders each one offscreen, and sends it through the existing `/print`, waiting for each reply.
   - The backend limit goes from 10 to **30 per minute**.
   - Reuses the whole print path unchanged. The serial line already paces it below 30 per minute.
   - Stopping, resuming and progress all live in the browser, where the list lives.
2. **A batch endpoint (`POST /print/batch`)** taking many labels in one request.
   - Counts as one request against the limit.
   - But it collides with the 1 MB body cap. It would need splitting into chunks or a higher cap.
   - A failure halfway through is hard to report back per label.
   - Rejected.
3. **A limiter override for bulk runs** (a header or flag that skips the limit).
   - A bypass any client can send isn't a limit any more.
   - Rejected in favour of a plain higher number.

Matt left the build choices to the builder. These picks are the builder's call.

## Design

### Data

New IndexedDB store `mailingLists` (keyPath `id`), added in a v3→v4 upgrade. Every existing upgrade step stays intact.

```js
{
  id: 'list-<ts>-<n>',
  name: 'Christmas 2026',
  createdAt, updatedAt,          // ms epoch
  entries: [
    { id: 'entry-<ts>-<n>', text: 'The Smiths\n12 Holly Ln\n…', include: true, lastPrintedAt: null, lastPrintStatus: null }, // status: null | 'ok' | 'unknown'
  ],
}
```

- One record holds a whole list. Lists are small (hundreds of entries at most), so there's no need for one record per entry.
- `include` is the checkbox for "print this one". It defaults to true.
- `lastPrintedAt` is set **only after `/print` returns OK** for that entry.

### CSV format (import and export)

*(Changed 2026-12-11, on approval: CSV replaces the `.txt` import and export.)*

- Columns: `name,street,city,state,zip,country`, found by header name in any order. Extra columns are ignored. `country` is optional.
- A row becomes: name, street, `City, ST ZIP`, then country if there is one.
- Import adds to the open list and **skips addresses already in it**, so loading the same file twice is harmless and printed marks survive.
- A 4-digit US ZIP gets its leading zero back (spreadsheets drop it). Rows with blank fields or too many columns import with a warning.
- An address the columns can't describe keeps all its lines in `street`, so saving and loading loses nothing.

### Text format (paste only)

- Addresses are separated by one or more blank lines.
- Lines inside an address are kept as typed, with spaces trimmed from each end.

### UI

- A **"Mailing list…" button** opens a modal. The button sits next to the existing Print button, or wherever print controls live.
- The modal contains:
  - **List picker:** choose, create, rename or delete a list.
  - **Entry table:** one row per entry, showing:
    - an include checkbox
    - the first line of the address
    - a line count, with a **warning badge when it is over 7**
    - a "printed <date>" marker
    - edit and delete
  - **Paste box:** "Add addresses". It splits the pasted text on blank lines and appends the results.
  - **Add / edit entry,** plus **"OCR from image…"**, which reuses `OcrModal` and adds the result as a new entry.
  - **Preview:** previous/next buttons step through the included entries. The main canvas shows the design with that address in place. This change is temporary and is undone when the modal closes, so the design is never altered.
  - **Bulk controls:**
    - "Select all / none"
    - "Clear printed marks"
    - **Print selected (N)**
    - "Skip already printed" (on by default)
  - **Load CSV / Save CSV**

### Print run

1. **Check before starting.**
   - The design must have at least one visible Address layer. If it has more than one, use the topmost visible one and say so in the modal.
   - List any included entries with more than 7 lines and require "print anyway" before going on.
2. **For each included entry** (skipping printed ones when that toggle is on):
   1. Copy the current design's layers and set the target Address layer's `text` to the entry text.
   2. Render offscreen.
   3. Pack with `encodePrintPayload`, using the current darkness, speed, xOffset and yOffset settings, with `copies = 1`.
   4. Send `POST /print` and **wait for the reply** before starting the next entry.
   5. On OK, set `lastPrintedAt` and save the list straight away, so a page reload mid-run loses nothing.
   Just before step 4 the entry is saved as `'unknown'` *(added in the build)*, so a page that dies mid-send can't cause a duplicate.
3. **Progress:** shows "12 / 48 — The Smiths". A **Stop** button finishes the label in flight and then stops.
4. **On any error,** stop the run and show which entry failed and why. What happens to that entry depends on whether its label could have printed:
   - **Certainly not printed** (a 4xx reply, such as validation or 429): leave the entry unmarked. Pressing Print again resumes from it.
   - **Might have printed** (a 500 reply, or a network failure or timeout after the request was sent): the bytes may already have reached the printer. Mark the entry **`lastPrintStatus: 'unknown'`** and show it in the table as "check — may have printed". Resume **skips** it until Matt either confirms it printed or clears it. This serves the no-duplicates anti-goal. *(Builder's call.)*
5. **Out of labels or head open is not detected.** `/print` returns OK once the bytes are sent, not once a label comes out. Asking the printer for its status over EPL2 is not planned here. Matt is at the printer during a run, so the safeguards are:
   - the Stop button
   - selecting entries in the table and choosing **"Mark as not printed"**

   *(Builder's call. Printer status checks are a possible follow-up.)*

### Which design is used

The run uses **the design currently on the canvas**, so the preview matches the print exactly. The list does not remember a design. Next year Matt loads the label design from the Gallery, then opens the list. *(Builder's call.)*

### The Postcrossing ID during a bulk run

The Address layer's Postcrossing ID banner is **blanked** for bulk renders and previews (`postcrossingId: ''` in the per-entry copy). Christmas labels shouldn't all carry one Postcrossing ID. Entries have no ID field of their own. *(Builder's call.)*

### "Already printed" across years

The table shows printed marks with their date. When every included entry is already marked, the button reads **"Print selected (0) — all printed"** and a **"Clear printed marks"** button sits beside it. That makes the yearly reset one obvious click. There is no per-run id. *(Builder's call.)*

### Render fidelity

The bulk label must be **pixel-identical** to what the normal Print button sends for the same design and address.

- **Fix `renderDesignToCanvas` for real.** Today it ignores the global `gammaCorrect` setting, which the on-screen canvas uses. *(Corrected in the build: custom fill patterns already worked, because both paths read the same pattern registry.)* Both now draw through one shared `renderLayer`, so they can't drift apart. The on-screen canvas is the correct reference.
- **Gallery thumbnails and PNG exports will change** to match what actually prints. That is intended. Do **not** add a flag, a fallback or a compatibility path that keeps the old output.
- *(Not added to the repo: the unit tests have no browser canvas. Checked by hand in headless Chromium on 2026-12-11, where the bulk and normal payloads were identical.)* **Add a test** comparing `renderDesignToCanvas` against the preview's output on a design that has an Address layer, a custom pattern, and `gammaCorrect` turned on.

### Backend

- `backend/main.py`: change `@limiter.limit("10/minute")` to `"30/minute"`.
- Update the 10 req/min figure in `CLAUDE.md` (Security section).

### Docs and version

- README: add a "Mailing lists / bulk print" paragraph under the Address layer section.
- `frontend/package.json`: **minor** version bump (new feature).

## Left to the builder

- Modal layout and styling, in keeping with the existing modals.
- Whether preview uses a temporary layer override in `App` state or an offscreen render shown inside the modal.
- Test structure, following the existing `*.test.js` conventions.
