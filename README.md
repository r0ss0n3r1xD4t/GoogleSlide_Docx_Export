# Google Docs/Slides Export extension

Chrome extension prototype for converting:

- Google Slides to PPTX through `/htmlpresent`.
- Google Docs to DOCX through `/mobilebasic`.
- Multiple open Google files in one batch, with 1-4 concurrent export jobs.

## Batch export flow

1. Open the Google Slides and Google Docs files to export in the same Chrome window.
2. Open the extension popup and select one or more detected files.
3. Choose a concurrency limit from 1 to 4 (default: 3).
4. Click **Xuất N file**.
5. The background service worker keeps the queue running even when the popup closes.

The popup shows both aggregate progress and a separate status for every file. A failed file does not stop the remaining queue. Duplicate tabs that point to the same Google file are exported once.

## Slides flow

1. Open a Google Slides deck.
2. Click the extension button.
3. If the tab is not already on `/htmlpresent`, the extension navigates there.
4. The content script extracts slide background images and speaker notes from the rendered DOM.
5. It fetches slide PNGs using the current browser Google session and re-encodes anything that is not PNG/JPEG/GIF.
6. It creates a PPTX with one full-slide image per slide.
7. Speaker notes are written to the notes pane exactly as they appear in the deck: no `Slide N` header is added, and slides without notes get an empty notes pane.

> Notes are the deck's own text, copied verbatim. The extension never prefixes, numbers, or rewrites comment/notes content.

## Docs flow

1. Open a Google Docs file.
2. Click the extension button.
3. If the tab is not already on `/mobilebasic`, the extension navigates there.
4. The content script parses the mobilebasic HTML.
5. It creates a DOCX directly in the browser.

The DOCX converter keeps practical basics: paragraph order, simple heading detection, bold/italic/underline, font size/color, hyperlinks, and images when they can be fetched from the current browser session.

## Progress UI

The popup shows:

- All supported files detected in the current Chrome window.
- Multi-select controls and a 1-4 job concurrency limit.
- Aggregate batch progress and per-file progress.
- Export phase: queued, open, read, fetch, build.
- Plain-language done and error states for each file.

Batch state is stored in `chrome.storage.local`, so reopening the popup shows the latest queue state. Queue scheduling runs in the MV3 background service worker instead of the popup.

## Install during development

1. Install/copy the browser bundles:

   ```powershell
   npm install
   New-Item -ItemType Directory -Force .\chrome-extension\vendor
   Copy-Item .\node_modules\pptxgenjs\dist\pptxgen.bundle.js .\chrome-extension\vendor\pptxgen.bundle.js
   Copy-Item .\node_modules\docx\dist\index.mjs .\chrome-extension\vendor\docx.mjs
   ```

2. Open Chrome:

   ```text
   chrome://extensions
   ```

3. Enable **Developer mode**.
4. Click **Load unpacked**.
5. Select this folder:

   ```text
   D:\FPT\Tools_Download_Source\chrome-extension
   ```

## Current constraints

- Depends on Google Slides `/htmlpresent` and Google Docs `/mobilebasic` DOM structures.
- Fetches protected assets through the logged-in browser session.
- Creates PPTX/DOCX directly in the browser.
- Does not save an intermediate HTML file, because Chrome extensions cannot reliably automate the native Save Page dialog.
- Each job can use significant memory while building Office files, so the UI caps concurrency at 4 and defaults to 3.
- Chrome may ask the user to allow multiple automatic downloads from `docs.google.com` the first time a batch creates several files.
