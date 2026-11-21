# Google Docs / Slides Export

A Chrome extension (Manifest V3) that exports **open Google Slides decks to PPTX** and **open Google Docs files to DOCX** — one file or many at once, in parallel, straight from the browser. No command-line tools, no Google Cloud project, no API keys.

Runs entirely against your **existing logged-in Google session**. Nothing is uploaded anywhere: rendering happens locally in your browser and the finished `.pptx` / `.docx` lands in your normal Downloads folder.

<p align="center">
  <img src="maxresdefault.jpg" alt="Google Docs/Slides Export" width="640">
</p>

---

## Features

- **Slides → PPTX** — one full-bleed slide image per page, speaker notes carried over verbatim.
- **Docs → DOCX** — paragraph order, headings, bold/italic/underline, strikethrough, super/subscript, font size and colour, hyperlinks, and embedded images.
- **Batch export** — pick several open documents at once, from 1 to 6 jobs in parallel (default 4).
- **Live progress** — overall batch bar plus a per-file row, with readable phases: queued → opening → reading → fetching → building.
- **Keeps running** — the queue lives in the background service worker, so closing the popup does not interrupt anything.
- **Resilient** — one failing file never stops the rest; duplicate tabs pointing at the same Google file are exported only once.
- **Notes are never rewritten** — your speaker notes are copied exactly as written. The extension adds no `Slide N` headers, no numbering, no comments of its own.

---

## Install

The extension is not published on the Chrome Web Store. Load it unpacked:

1. Download or clone this repository.
2. Open `chrome://extensions` in Chrome (or any Chromium browser: Edge, Brave, Arc…).
3. Turn on **Developer mode** (top-right toggle).
4. Click **Load unpacked** and select the repository folder — the one containing `manifest.json`.
5. Pin the extension to the toolbar.

> The `vendor/` folder ships pre-built browser bundles of PptxGenJS and docx, so there is **no `npm install` step** to run before loading. `GoogleSlide_Docx_Export.zip` is a pre-packaged copy of the same files if you prefer to keep the repository root clean.

### Updating

Click the reload icon on the extension's card in `chrome://extensions`. If you changed permissions in `manifest.json`, Chrome disables the extension until you confirm the new permissions — remove and re-add it if the reload prompt does not appear.

---

## Usage

1. Open the Google Slides decks and/or Google Docs files you want, **in the same Chrome window**.
2. Click the extension icon. It lists every supported document found in the current window.
3. Tick the files you want, choose how many should run in parallel, then click **Xuất N file**.
4. Watch the progress, or close the popup — the export continues in the background.
5. Files land in your Chrome download folder.

Tabs are matched by file ID, so a tab already sitting on `/htmlpresent` or `/mobilebasic` is handled just like a normal document tab.

### Output names

| Source | Saved as |
| --- | --- |
| Google Slides deck | `<deck title>_from_htmlpresent.pptx` |
| Google Docs file | `<document title>_from_mobilebasic.docx` |

Subtitle suffixes such as ` - Google Slides` are stripped, and filesystem-illegal characters are removed. If a file with the same name already exists, Chrome saves a numbered copy (`… (1).pptx`) instead of overwriting.

---

## How it works

### Slides (`/htmlpresent`)

1. If the tab is not already on `/htmlpresent`, the background worker rewrites the URL to that view and waits for the content script to re-announce itself.
2. The content script finds each slide's element, reads its `background-image` URL, and collects the matching speaker-notes node.
   - Duplicate renders of the same slide are collapsed using the page ID parsed from the image URL — Google emits the same slide at several resolutions (`=w640`, `=w1920`).
   - Thumbnail strips, sprite sheets, SVG placeholders and `data:` URIs are rejected.
3. Slide images are fetched with `credentials: 'include'`, so the logged-in session is used.
4. Each image is drawn to a canvas, **downscaled to at most 1920 px on the long edge and encoded as JPEG (q=0.92)**. This typically shrinks the resulting deck by 60–90 % versus shipping the raw PNG renders.
5. Fetching is **parallel with a bounded pool of 6 in-flight requests**, instead of one round-trip per slide.
6. PptxGenJS builds a `LAYOUT_WIDE` (16:9) presentation: one full-slide image per slide, and the note text written **verbatim** into the notes pane. Slides without notes get an empty notes pane.

### Docs (`/mobilebasic`)

1. The tab is navigated to `/mobilebasic`, Google's lightweight plain-HTML rendering of the document.
2. A `TreeWalker` collects top-level blocks — `P`, `DIV`, `LI`, headings, `BLOCKQUOTE`, `PRE` — skipping wrappers that only contain other blocks, so nested content is not lost or duplicated.
3. Inline runs are built recursively, carrying a merged CSS style chain down the tree so nested `<span style="font-weight:bold">` inside a styled paragraph keeps both styles.
4. **All embedded images are prefetched in parallel** into a cache before paragraph assembly, so building the document never waits on a network round-trip per image.
5. `docx` serialises the result and the bytes are handed to `chrome.downloads`.

### Why downloads go through the service worker

Both `pptx.writeFile()` and a plain `<a download>` click are **silently ignored on `docs.google.com`** — the page's own handlers and Content Security Policy swallow them, so the file never appears. Every export is therefore serialised to base64 in the content script, sent to the service worker, and written with `chrome.downloads.download()`, which is not subject to the page's CSP.

---

## Permissions

| Permission | Why it is needed |
| --- | --- |
| `activeTab` | Act on the document in the tab you invoked the extension from. |
| `tabs` | List supported documents in the current window and navigate a tab to `/htmlpresent` or `/mobilebasic`. |
| `storage` | Persist the export queue so progress survives a popup close and a service-worker restart. |
| `downloads` | Save the generated `.pptx` / `.docx` — page-level downloads are blocked on `docs.google.com`. |
| `docs.google.com/presentation/*`, `docs.google.com/document/*` | Read the export views of the documents you opened. |
| `*.googleusercontent.com`, `lh3.googleusercontent.com` | Fetch the slide images and embedded document images. |

No remote code is loaded. No data leaves your machine.

---

## Project layout

```
.
├── manifest.json              # Manifest V3 definition
├── background.js              # Service worker: batch queue, tab navigation, file downloads
├── content.js                 # Slides + Docs parsing, image fetching, PPTX/DOCX assembly
├── popup.html / popup.js      # Selection UI, batch progress, per-file status
├── vendor/
│   ├── pptxgen.bundle.js      # PptxGenJS 4.0.1 (browser bundle, loaded as a content script)
│   └── docx.mjs               # docx 3.10.1 (ES module, imported on demand)
├── icon16.png · icon48.png · icon128.png
└── maxresdefault.jpg
```

Files are split by execution context: `background.js` is the only file with `chrome.downloads` and tab-navigation access; `content.js` is the only file that touches the Google DOM.

---

## Limitations

- **Depends on Google's DOM.** Both pipelines read the `/htmlpresent` and `/mobilebasic` markup. Google can change either view at any time; when that happens, the relevant parser needs updating.
- **Text in slides is not editable.** A PPTX slide is a single flattened image, not native PowerPoint shapes. This is a faithful visual copy, not a round-trip editable export.
- **Docs formatting is approximate.** Fonts, line spacing, tables, page breaks, footnotes and track-changes are not reproduced — only the formatting listed under *Features*.
- **Requires an active Google session.** Images are fetched with your cookies; a document you cannot open in the browser cannot be exported.
- **Heavy decks use memory.** Each job holds decoded images plus a ZIP in memory. The concurrency cap exists for that reason; raise it cautiously on low-RAM machines.
- **Chrome may prompt for multiple downloads** the first time a batch saves several files. Allow it.
- **Not on the Chrome Web Store.** Loaded unpacked, so Chrome shows the usual developer-mode warning.

---

## Troubleshooting

| Symptom | Likely cause / fix |
| --- | --- |
| `No slide image URLs found on this page.` | You are not on `/htmlpresent`, or the deck uses newer markup this parser does not recognise. Open the deck's *Present → Presenter view* URL manually and retry. |
| `PptxGenJS is not loaded.` | `vendor/pptxgen.bundle.js` is missing or failed to parse. Re-copy the `vendor/` folder and reload the extension. |
| `Could not download <file>.` | The `downloads` permission was not granted after an update. Remove and re-add the extension. |
| Progress row stuck on *Đang mở htmlpresent* | The tab did not finish loading that view. Check for a Google sign-in or “You need access” page in that tab. |
| Batch stays *Đang chạy* forever | A content script died mid-job (page reloaded, extension updated). Click **Batch mới** to reset the queue. |
| Wrong slide order | Report it with the deck's share link pattern — ordering is derived from the DOM, and an unusual markup shape can break it. |

Diagnostics are logged to the page console with the `[Google Export]` prefix; open DevTools on the Google tab to see them.

---

## Development notes

- All three scripts are plain browser JavaScript with no build step. Edit, then reload the extension.
- `content.js` runs in the page's context with `pptxgen.bundle.js` loaded before it, which is why PptxGenJS is reached through `globalThis.PptxGenJS` rather than an import.
- `vendor/docx.mjs` is an ES module loaded on demand via a dynamic `import()` of `chrome.runtime.getURL(...)`. It is listed in `web_accessible_resources` for that reason.
- The two exporters were verified against a linkedom-based DOM harness exercising `parseSlidesFromHtml()`, `collectDocBlocks()`, the CSS-length/colour helpers, and the concurrency pool — including duplicate-render collapsing, notes verbatim-ness, and the no-notes fallback path.

### Rebuilding the vendor bundles

Only needed if you want to upgrade PptxGenJS or docx:

```bash
npm install pptxgenjs docx
cp node_modules/pptxgenjs/dist/pptxgen.bundle.js vendor/pptxgen.bundle.js
cp node_modules/docx/dist/index.mjs           vendor/docx.mjs
```

---

## Disclaimer

Unofficial project, not affiliated with or endorsed by Google. It automates the same export that Google's own *File → Download* menu performs, using your own authenticated session. Respect the terms of service of any document you export and the rights of its authors.

---

## License

MIT — see [LICENSE](LICENSE).

<p align="center">made with ♥ by Baby Ovaltine :3</p>
