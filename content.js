(() => {
  const SLIDE_W = 13.333333;
  const SLIDE_H = 7.5;
  const FETCH_CONCURRENCY = 6;
  const SLIDE_MAX_PX = 1920;
  const SLIDE_JPEG_QUALITY = 0.92;
  let activeJobId = '';

  function decodeHtml(text) {
    return String(text || '')
      .replace(/&quot;/g, '"')
      .replace(/&#0?39;|&apos;/g, "'")
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&nbsp;/g, ' ')
      .replace(/&amp;/g, '&');
  }

  function cleanHtmlText(fragment) {
    const wrapper = document.createElement('div');
    wrapper.innerHTML = fragment || '';
    wrapper.querySelectorAll('br').forEach((br) => br.replaceWith('\n'));
    wrapper.querySelectorAll('p, li, div').forEach((block) => block.append('\n'));
    return (wrapper.textContent || '')
      .replace(/\u200b/g, '')
      .replace(/\u00a0/g, ' ')
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  function deckIdFromLocation() {
    const match = location.pathname.match(/\/presentation\/d\/([^/]+)/);
    return match ? match[1] : '';
  }

  function deckTitle() {
    const raw = document.title
      .replace(/\s*-\s*Google Slides\s*$/i, '')
      .replace(/[\\/:*?"<>|]+/g, '')
      .trim();
    return raw || `google_slides_${deckIdFromLocation() || 'deck'}`;
  }

  function docIdFromLocation() {
    const match = location.pathname.match(/\/document\/d\/([^/]+)/);
    return match ? match[1] : '';
  }

  function documentTitle() {
    const raw = document.title
      .replace(/\s*-\s*Google Docs\s*$/i, '')
      .replace(/[\\/:*?"<>|]+/g, '')
      .trim();
    return raw || `google_doc_${docIdFromLocation() || 'document'}`;
  }

  // Slide image URLs take several shapes across Google builds:
  //   ?pageid=p3                       (classic /presentation/ render endpoint)
  //   .../p/p3=w1600                   (lh3.googleusercontent-style path)
  //   .../p3.png or .../p3=w1600-h1200 (suffix variants)
  // Any of them must yield a stable per-slide key for dedupe and ordering.
  function pageIdFromUrl(rawUrl) {
    if (!rawUrl) return '';
    try {
      const url = new URL(rawUrl, location.href);
      const fromQuery = url.searchParams.get('pageid');
      if (fromQuery) return fromQuery;

      // Last path segment, minus sizing suffix (=w1600, -h1200) and extension.
      const segments = url.pathname.split('/').filter(Boolean);
      const last = segments[segments.length - 1] || '';
      const cleaned = last
        .replace(/=[a-z0-9,\-_.]*/gi, '')
        .replace(/\.(?:png|jpe?g|gif|webp|svg)$/i, '');
      return cleaned || '';
    } catch {
      return '';
    }
  }

  // /htmlpresent renders each slide as an element carrying a background-image that
  // points at a Google image host (lh3.googleusercontent.com, docs.google.com, ...).
  // The URL does NOT contain "/presentation/" in current builds, so accept any
  // absolute image URL and only reject SVG placeholders and thumbnail sprites.
  const SLIDE_IMAGE_URL_RE = /^https?:\/\//i;
  const NON_SLIDE_IMAGE_RE = /\/presentation\/thumbnail|\bsprite\b|\.svg(?:\?|$)|\/static\//i;

  function isSlideImageUrl(url) {
    if (!url || !SLIDE_IMAGE_URL_RE.test(url)) return false;
    if (/^data:/i.test(url)) return false;
    return !NON_SLIDE_IMAGE_RE.test(url);
  }

  // Google's render endpoint embeds each slide with showText=0, which drops every live
  // text box from the image: a title-only slide comes back as a bare background, and
  // any deck that keeps its copy in HTML overlays loses all of its words. showText is
  // not covered by the hmac signature, so it can be flipped to 1 to bake the text back
  // in; w/h are unsigned too, so the same URL can ask for the full 1920px render.
  function slideImageUrlWithText(rawUrl) {
    if (!rawUrl) return '';
    try {
      const url = new URL(rawUrl, location.href);
      if (!url.searchParams.has('showText')) return rawUrl;
      url.searchParams.set('showText', '1');

      const width = Number(url.searchParams.get('w'));
      const height = Number(url.searchParams.get('h'));
      if (width > 0 && height > 0) {
        url.searchParams.set('w', String(SLIDE_MAX_PX));
        url.searchParams.set('h', String(Math.max(1, Math.round((SLIDE_MAX_PX * height) / width))));
      }
      return url.toString();
    } catch {
      return rawUrl;
    }
  }

  // Climb from a notes element to the SMALLEST ancestor that owns exactly one slide
  // image. Using closest('[class*="slide"]') was wrong: a wrapper like ".deck" or
  // ".slide-list" matches the substring too and collapsed several slides into one.
  function slideHostFor(node, bgRe) {
    let cur = node.parentElement;
    for (let depth = 0; depth < 8 && cur; depth += 1) {
      const images = Array.from(cur.querySelectorAll('[style*="background-image"]'));
      const own = cur.matches('[style*="background-image"]')
        ? [cur, ...images]
        : images;
      const urls = own.map((el) => extractBgUrl(el, bgRe)).filter(isSlideImageUrl);
      const unique = new Set(urls.map((u) => pageIdFromUrl(u) || u));

      // Smallest ancestor holding exactly one distinct slide image is the slide box.
      if (unique.size === 1) return cur;
      if (unique.size > 1) return null;
      cur = cur.parentElement;
    }
    return null;
  }

  // Google marks every slide in /htmlpresent with a .slide group that owns exactly one
  // render image, so those elements are the authority for slide count and order. The
  // notes heuristic below only supplements them when the markup does not expose them.
  function slideElements() {
    const nodes = Array.from(document.querySelectorAll('.slide'));
    return nodes.filter((node) => !nodes.some((other) => other !== node && other.contains(node)));
  }

  function parseSlidesFromHtml() {
    const bgRe = /background-image\s*:\s*url\(\s*(["']?)([^"')]+)\1\s*\)/gi;

    const noteNodes = Array.from(document.querySelectorAll('[class*="slide-notes"]'));

    const hosts = slideElements();
    for (const node of noteNodes) {
      const host = slideHostFor(node, bgRe);
      if (host && !hosts.some((existing) => existing.contains(host) || host.contains(existing))) {
        hosts.push(host);
      }
    }

    // Deck markup without per-slide notes: fall back to elements that own a slide image.
    const candidates = hosts.length
      ? Array.from(new Set(hosts))
      : Array.from(document.querySelectorAll('div, section, article')).filter(
          (node) =>
            node.matches('[style*="background-image"]') &&
            isSlideImageUrl(extractBgUrl(node, bgRe)) &&
            node.querySelectorAll('[style*="background-image"]').length <= 2,
        );


    const slides = [];
    const seen = new Set();

    for (const host of candidates) {
      const styled = host.matches('[style*="background-image"]')
        ? [host, ...Array.from(host.querySelectorAll('[style*="background-image"]'))]
        : Array.from(host.querySelectorAll('[style*="background-image"]'));

      let imageUrl = '';
      for (const node of styled) {
        const url = extractBgUrl(node, bgRe);
        if (!isSlideImageUrl(url)) continue;
        imageUrl = url;
        break;
      }

      if (!imageUrl) continue;

      const pageId = pageIdFromUrl(imageUrl);
      const key = pageId || imageUrl;
      if (seen.has(key)) continue;
      seen.add(key);

      // The notes element must belong to THIS host, not to a nested slide.
      const notesNode = noteNodes.find((node) => host.contains(node) && node !== host);

      slides.push({
        slideNo: slides.length + 1,
        pageId,
        imageUrl,
        renderUrl: slideImageUrlWithText(imageUrl),
        notes: notesNode ? cleanHtmlText(notesNode.innerHTML) : '',
      });
    }

    return slides;
  }

  function extractBgUrl(node, bgRe) {
    if (!node || typeof node.getAttribute !== 'function') return '';
    const style = String(node.getAttribute('style') || '');
    bgRe.lastIndex = 0;
    const match = bgRe.exec(style);
    if (!match) return '';
    return decodeHtml(match[2]);
  }

  function blobToDataUrl(blob) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(blob);
    });
  }

  // Runs async work over items with a bounded in-flight pool instead of one at a time.
  async function mapWithConcurrency(items, limit, worker) {
    const results = new Array(items.length);
    let cursor = 0;

    const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (cursor < items.length) {
        const index = cursor;
        cursor += 1;
        results[index] = await worker(items[index], index);
      }
    });

    await Promise.all(runners);
    return results;
  }

  async function fetchImageData(slide) {
    // The text-baked render is preferred; the raw URL stays as a fallback in case a
    // future build drops showText or rejects the larger render dimensions.
    const candidates = [slide.renderUrl, slide.imageUrl].filter(
      (url, index, all) => url && all.indexOf(url) === index,
    );

    let lastError;
    for (const url of candidates) {
      try {
        const response = await fetch(url, { credentials: 'include' });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);

        const blob = await response.blob();
        if (!blob.size) throw new Error('empty image response');

        // PptxGenJS only accepts png/jpg/gif data URLs, so re-encode anything else (e.g. WebP).
        return await blobToPptxDataUrl(blob);
      } catch (error) {
        lastError = error;
      }
    }

    throw new Error(`Slide ${slide.slideNo}: image fetch failed (${lastError?.message || 'no URL'})`);
  }

  // Encode to JPEG at no more than SLIDE_MAX_PX wide. Slides are photographic
  // renders, so this cuts PPTX size by roughly 60-90% versus raw PNG with no
  // visible loss at projector resolution, and keeps the download payload small.
  async function blobToPptxDataUrl(blob) {
    const dataUrl = await blobToDataUrl(blob);

    return new Promise((resolve, reject) => {
      const image = new Image();
      image.onload = () => {
        try {
          const naturalW = image.naturalWidth || 1920;
          const naturalH = image.naturalHeight || 1080;
          const scale = Math.min(1, SLIDE_MAX_PX / naturalW);
          const width = Math.max(1, Math.round(naturalW * scale));
          const height = Math.max(1, Math.round(naturalH * scale));

          const canvas = document.createElement('canvas');
          canvas.width = width;
          canvas.height = height;
          const context = canvas.getContext('2d');
          context.fillStyle = '#ffffff';
          context.fillRect(0, 0, width, height);
          context.imageSmoothingEnabled = true;
          context.imageSmoothingQuality = 'high';
          context.drawImage(image, 0, 0, width, height);
          resolve(canvas.toDataURL('image/jpeg', SLIDE_JPEG_QUALITY));
        } catch (error) {
          reject(error);
        }
      };
      // If the canvas path fails (tainted/unsupported), fall back to the original bytes.
      image.onerror = () => resolve(dataUrl);
      image.src = dataUrl;
    });
  }

  function ensurePptxLib() {
    const lib = globalThis.PptxGenJS || globalThis.pptxgenjs;
    if (!lib) {
      throw new Error('PptxGenJS is not loaded. Check vendor/pptxgen.bundle.js.');
    }
    return lib;
  }

  async function ensureDocxLib() {
    if (!globalThis.__googleExportDocxLib) {
      globalThis.__googleExportDocxLib = await import(chrome.runtime.getURL('vendor/docx.mjs'));
    }
    return globalThis.__googleExportDocxLib;
  }

  function notify(message) {
    console.log(`[Google Export] ${message}`);
  }

  async function setExportProgress(progress) {
    const payload = {
      updatedAt: Date.now(),
      ...progress,
    };

    if (payload.state !== 'done' && payload.state !== 'error') payload.state = 'running';

    if (activeJobId) {
      try {
        await chrome.runtime.sendMessage({
          type: 'EXPORT_PROGRESS',
          jobId: activeJobId,
          progress: payload,
        });
        return;
      } catch {
        // Extension context was reloaded; fall back to storage below.
      }
    }

    await chrome.storage.local.set({ exportProgress: payload });
  }

  async function exportCurrentHtmlPresent() {
    if (!location.href.includes('/htmlpresent')) {
      throw new Error('Open the /htmlpresent version of this Google Slides deck first.');
    }

    await setExportProgress({
      kind: 'slides',
      step: 'read',
      percent: 18,
      label: 'Đang đọc Slides',
      message: 'Đang đọc HTML từ /htmlpresent và tìm ảnh từng slide.',
    });

    const PptxGen = ensurePptxLib();
    const slides = parseSlidesFromHtml();
    if (!slides.length) {
      throw new Error('No slide image URLs found on this page.');
    }

    await setExportProgress({
      kind: 'slides',
      step: 'fetch',
      percent: 28,
      label: `Tìm thấy ${slides.length} slide`,
      message: 'Đang tải ảnh slide bằng tài khoản Google hiện tại.',
    });

    notify(`Found ${slides.length} slides. Downloading slide images...`);

    // Serial fetching was the main bottleneck (one round-trip + 100ms sleep per slide).
    // Fetch a bounded pool in parallel, and downscale to LAYOUT_WIDE pixels so the
    // base64 payload handed to chrome.downloads stays small.
    const imageDataBySlide = new Map();
    let fetchedCount = 0;
    const bump = async () => {
      fetchedCount += 1;
      const percent = 30 + Math.round((fetchedCount / Math.max(1, slides.length)) * 44);
      await setExportProgress({
        kind: 'slides',
        step: 'fetch',
        percent,
        label: `Đang tải slide ${fetchedCount}/${slides.length}`,
        message: 'Đang tải song song nhiều slide cùng lúc.',
      });
    };

    await mapWithConcurrency(slides, FETCH_CONCURRENCY, async (slide) => {
      try {
        const data = await fetchImageData(slide);
        imageDataBySlide.set(slide.slideNo, data);
      } finally {
        await bump();
      }
    });

    const missing = slides.filter((slide) => !imageDataBySlide.has(slide.slideNo));
    if (missing.length === slides.length) {
      throw new Error('Could not download any slide image.');
    }

    await setExportProgress({
      kind: 'slides',
      step: 'build',
      percent: 82,
      label: 'Đang tạo PPTX',
      message: 'Đang ghép ảnh slide và speaker notes vào file PowerPoint.',
    });

    notify('Building PPTX...');
    const pptx = new PptxGen();
    pptx.layout = 'LAYOUT_WIDE';
    pptx.author = 'Google Slides HTMLPresent to PPTX extension';
    pptx.subject = deckTitle();
    pptx.title = deckTitle();
    pptx.company = '';
    pptx.lang = 'vi-VN';

    for (const slide of slides) {
      const pptSlide = pptx.addSlide();
      pptSlide.background = { color: 'FFFFFF' };
      pptSlide.addImage({
        data: imageDataBySlide.get(slide.slideNo),
        x: 0,
        y: 0,
        w: SLIDE_W,
        h: SLIDE_H,
      });
      // Speaker notes: the deck's own text, verbatim. No "Slide N" header is injected.
      if (slide.notes) pptSlide.addNotes(slide.notes);
    }

    const fileName = `${deckTitle()}_from_htmlpresent.pptx`;
    await downloadSlidesFile(pptx, fileName);
    const notesCount = slides.filter((slide) => slide.notes).length;
    await setExportProgress({
      kind: 'slides',
      state: 'done',
      step: 'build',
      percent: 100,
      label: 'Hoàn tất',
      message: `Đã export ${slides.length} slide (${notesCount} slide có notes): ${fileName}`,
    });
    notify(`Done: ${fileName}`);
    return { slides: slides.length, notes: notesCount, fileName };
  }

  function parseInlineStyle(styleText) {
    const result = {};
    for (const part of (styleText || '').split(';')) {
      const index = part.indexOf(':');
      if (index === -1) continue;
      result[part.slice(0, index).trim().toLowerCase()] = part.slice(index + 1).trim();
    }
    return result;
  }

  // Reads a single CSS length plus its unit. Bare numbers are treated as px (CSS default).
  function cssLength(value, treatBareAsPt = false) {
    const match = String(value || '').match(/(-?\d+(?:\.\d+)?)\s*(pt|px|rem|em)?/i);
    if (!match) return { value: undefined, unit: '' };
    const number = Number(match[1]);
    const unit = (match[2] || (treatBareAsPt ? 'pt' : 'px')).toLowerCase();
    return { value: number, unit };
  }

  // Element geometry for a <length> token; px/em/rem are DXa (twentieths of a point) friendly.
  function cssPx(value) {
    const parsed = cssLength(value);
    if (parsed.value === undefined) return undefined;
    if (parsed.unit === 'pt') return parsed.value / 0.75;
    if (parsed.unit === 'rem') return parsed.value * 16;
    if (parsed.unit === 'em') return parsed.value * 16;
    return parsed.value;
  }

  // Text sizes for textRun.size, which expects half-points. Google Docs prints pt here.
  function cssPt(value) {
    const match = String(value || '').match(/(-?\d+(?:\.\d+)?)\s*(pt|px)?/i);
    if (!match) return undefined;
    const number = Number(match[1]);
    return (match[2] || 'pt').toLowerCase() === 'px' ? number * 0.75 : number;
  }

  function cssColor(value) {
    const raw = String(value || '').trim();
    if (/^#[0-9a-f]{3}$/i.test(raw)) {
      return raw
        .slice(1)
        .split('')
        .map((ch) => ch + ch)
        .join('')
        .toUpperCase();
    }
    if (/^#[0-9a-f]{6}$/i.test(raw)) return raw.slice(1).toUpperCase();
    const rgb = raw.match(/^rgba?\(\s*(\d+)[,\s]+(\d+)[,\s]+(\d+)/i);
    if (!rgb) return undefined;
    return [rgb[1], rgb[2], rgb[3]]
      .map((n) => Math.max(0, Math.min(255, Number(n))).toString(16).padStart(2, '0'))
      .join('')
      .toUpperCase();
  }

  function mergeStyleChain(styleChain) {
    return Object.assign({}, ...styleChain);
  }

  function textRunOptions(text, styleChain) {
    const style = mergeStyleChain(styleChain);
    const weight = String(style['font-weight'] || '').trim();
    const sizePt = cssPt(style['font-size']);
    const color = cssColor(style.color);
    const family = style['font-family']
      ? decodeHtml(style['font-family']).split(',')[0].replace(/["']/g, '').trim()
      : undefined;
    const decoration = style['text-decoration'] || '';
    const verticalAlign = String(style['vertical-align'] || '').toLowerCase();

    return {
      text: String(text || '').replace(/\u200b/g, '').replace(/\u00a0/g, ' '),
      bold: weight === 'bold' || weight === 'bolder' || (/^\d+$/.test(weight) && Number(weight) >= 600),
      italics: style['font-style'] === 'italic',
      underline: /underline/i.test(decoration) ? {} : undefined,
      strike: /line-through/i.test(decoration) ? true : undefined,
      superScript: verticalAlign === 'super' ? true : undefined,
      subScript: verticalAlign === 'sub' ? true : undefined,
      size: sizePt ? Math.round(Math.max(7, Math.min(sizePt, 72)) * 2) : undefined,
      color,
      font: family || undefined,
    };
  }

  function imageDimensions(blob) {
    return blobToDataUrl(blob).then(
      (dataUrl) =>
        new Promise((resolve) => {
          const image = new Image();
          image.onload = () => resolve({ width: image.naturalWidth || 600, height: image.naturalHeight || 338 });
          image.onerror = () => resolve({ width: 600, height: 338 });
          image.src = dataUrl;
        }),
    );
  }

  async function fetchDocImage(src) {
    const url = new URL(src, location.href).toString();
    const response = await fetch(url, { credentials: 'include' });
    if (!response.ok) throw new Error(`image HTTP ${response.status}`);
    const blob = await response.blob();
    const dimensions = await imageDimensions(blob);
    const width = Math.min(600, dimensions.width || 600);
    const height = Math.round(((dimensions.height || 338) / (dimensions.width || 600)) * width) || 338;
    return { data: await blob.arrayBuffer(), width, height };
  }

  async function buildInlineRuns(node, docx, styleChain = [], imageCache = null) {
    const runs = [];

    if (node.nodeType === Node.TEXT_NODE) {
      const text = node.textContent || '';
      if (text) runs.push(new docx.TextRun(textRunOptions(text, styleChain)));
      return runs;
    }

    if (node.nodeType !== Node.ELEMENT_NODE) return runs;

    const element = node;
    const tag = element.tagName;

    if (tag === 'BR') {
      runs.push(new docx.TextRun({ text: '', break: 1 }));
      return runs;
    }

    if (tag === 'IMG') {
      const src = element.getAttribute('src') || element.getAttribute('data-src') || '';
      if (!src) return runs;
      try {
        const cached = imageCache?.get(src);
        const image = cached || (await fetchDocImage(src));
        if (imageCache && !cached) imageCache.set(src, image);
        runs.push(
          new docx.ImageRun({
            data: image.data,
            transformation: { width: image.width, height: image.height },
          }),
        );
      } catch {
        runs.push(new docx.TextRun(`[Image: ${src}]`));
      }
      return runs;
    }

    if (tag === 'SCRIPT' || tag === 'STYLE') return runs;

    const nextStyleChain = styleChain.concat(parseInlineStyle(element.getAttribute('style')));

    if (tag === 'A') {
      const href = element.getAttribute('href');
      const text = element.textContent || '';
      if (href && text.trim()) {
        runs.push(
          new docx.ExternalHyperlink({
            link: new URL(href, location.href).toString(),
            children: [
              new docx.TextRun({
                ...textRunOptions(text, nextStyleChain),
                style: 'Hyperlink',
              }),
            ],
          }),
        );
        return runs;
      }
    }

    if (tag === 'B' || tag === 'STRONG') nextStyleChain.push({ 'font-weight': 'bold' });
    if (tag === 'I' || tag === 'EM') nextStyleChain.push({ 'font-style': 'italic' });
    if (tag === 'U') nextStyleChain.push({ 'text-decoration': 'underline' });

    for (const child of element.childNodes) {
      runs.push(...(await buildInlineRuns(child, docx, nextStyleChain, imageCache)));
    }
    return runs;
  }

  function paragraphHeading(block) {
    const text = (block.textContent || '').trim();
    const style = parseInlineStyle(block.getAttribute('style'));
    const tag = block.tagName;
    const spanSizes = Array.from(block.querySelectorAll('span'))
      .map((span) => cssPt(parseInlineStyle(span.getAttribute('style'))['font-size']) || 0);
    const maxSize = Math.max(cssPt(style['font-size']) || 0, ...spanSizes);

    if (tag === 'H1' || tag === 'H2' || tag === 'H3') return `HEADING_${tag.slice(1)}`;
    if ((block.className || '').toString().includes('title') || maxSize >= 18) return 'HEADING_1';
    if (/^\d+(?:\.\d+)+\./.test(text)) return 'HEADING_2';
    return '';
  }

  function paragraphSpacing(block) {
    const style = parseInlineStyle(block.getAttribute('style'));
    const raw = style['margin-bottom'] || style['margin'];
    const px = cssPx(raw);
    if (px === undefined) return { after: 120 };
    return { after: Math.max(0, Math.round(px * 15)) };
  }

  function collectDocBlocks(content) {
    const blocks = [];
    const walker = document.createTreeWalker(content, NodeFilter.SHOW_ELEMENT);
    let node = walker.currentNode;
    while (node) {
      const tag = node.tagName;
      if (['P', 'DIV', 'LI', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'BLOCKQUOTE', 'PRE'].includes(tag)) {
        const hasNestedBlock = Array.from(node.children || []).some((child) =>
          ['P', 'DIV', 'LI', 'BLOCKQUOTE', 'PRE'].includes(child.tagName),
        );
        const hasOwnContent =
          (node.textContent || '').trim().length > 0 || Boolean(node.querySelector('img'));
        if (hasOwnContent && !hasNestedBlock) blocks.push(node);
      }
      node = walker.nextNode();
    }
    return blocks;
  }

  async function exportCurrentMobileBasic() {
    if (!location.href.includes('/mobilebasic')) {
      throw new Error('Open the /mobilebasic version of this Google Docs file first.');
    }

    await setExportProgress({
      kind: 'docs',
      step: 'read',
      percent: 18,
      label: 'Đang đọc Docs',
      message: 'Đang đọc HTML từ /mobilebasic và chuẩn bị nội dung DOCX.',
    });

    const docx = await ensureDocxLib();
    const content = document.querySelector('.doc-content') || document.body;

    notify('Parsing Google Docs mobilebasic HTML...');
    const blocks = collectDocBlocks(content);
    if (!blocks.length) {
      throw new Error('No paragraphs found in mobilebasic HTML.');
    }

    await setExportProgress({
      kind: 'docs',
      step: 'read',
      percent: 28,
      label: `Tìm thấy ${blocks.length} đoạn`,
      message: 'Đang chuyển paragraph, heading, link và ảnh sang cấu trúc DOCX.',
    });

    // Prefetch every embedded image in parallel so buildInlineRuns reads from cache
    // instead of awaiting one HTTP round-trip per <img> while building paragraphs.
    const docImageCache = new Map();
    const imageSources = Array.from(new Set(
      blocks.flatMap((block) =>
        Array.from(block.querySelectorAll('img')).map(
          (img) => img.getAttribute('src') || img.getAttribute('data-src') || '',
        ),
      ).filter(Boolean),
    ));

    if (imageSources.length) {
      await setExportProgress({
        kind: 'docs',
        step: 'fetch',
        percent: 32,
        label: `Đang tải ${imageSources.length} ảnh`,
        message: 'Đang tải song song các ảnh nhúng trong tài liệu.',
      });

      await mapWithConcurrency(imageSources, FETCH_CONCURRENCY, async (src) => {
        try {
          docImageCache.set(src, await fetchDocImage(src));
        } catch {
          // Left uncached; buildInlineRuns falls back to a text placeholder.
        }
      });
    }

    const children = [];
    for (const [index, block] of blocks.entries()) {
      if (index % 5 === 0 || index === blocks.length - 1) {
        const percent = 36 + Math.round((index / Math.max(1, blocks.length)) * 39);
        await setExportProgress({
          kind: 'docs',
          step: index < blocks.length * 0.85 ? 'read' : 'fetch',
          percent,
          label: `Đang xử lý ${index + 1}/${blocks.length}`,
          message: 'Đang giữ định dạng cơ bản và ghép nội dung.',
        });
      }

      const hasImage = Boolean(block.querySelector('img'));
      const text = (block.textContent || '').replace(/\u200b/g, '').trim();
      if (!text && !hasImage) {
        children.push(new docx.Paragraph({ text: '' }));
        continue;
      }

      const heading = paragraphHeading(block);
      const paragraphOptions = {
        children: await buildInlineRuns(block, docx, [parseInlineStyle(block.getAttribute('style'))], docImageCache),
        spacing: paragraphSpacing(block),
      };

      const alignment = paragraphAlignment(block, docx);
      if (alignment) paragraphOptions.alignment = alignment;

      if (heading && docx.HeadingLevel?.[heading]) {
        paragraphOptions.heading = docx.HeadingLevel[heading];
      }

      children.push(new docx.Paragraph(paragraphOptions));
    }

    notify('Building DOCX...');
    await setExportProgress({
      kind: 'docs',
      step: 'build',
      percent: 86,
      label: 'Đang tạo DOCX',
      message: 'Đang đóng gói nội dung thành file Word.',
    });
    const doc = new docx.Document({
      creator: 'Google Docs mobilebasic to DOCX extension',
      title: documentTitle(),
      sections: [{ properties: {}, children }],
    });

    const blob = await docx.Packer.toBlob(doc);
    const fileName = `${documentTitle()}_from_mobilebasic.docx`;
    await downloadBlob(blob, fileName);

    await setExportProgress({
      kind: 'docs',
      state: 'done',
      step: 'build',
      percent: 100,
      label: 'Hoàn tất',
      message: `Đã export ${children.length} paragraph: ${fileName}`,
    });
    notify(`Done: ${fileName}`);
    return { paragraphs: children.length, fileName };
  }

  function paragraphAlignment(block, docx) {
    const align = parseInlineStyle(block.getAttribute('style'))['text-align'];
    if (align === 'center') return docx.AlignmentType.CENTER;
    if (align === 'right') return docx.AlignmentType.RIGHT;
    if (align === 'justify') return docx.AlignmentType.JUSTIFIED;
    if (align === 'left' || align === 'start') return undefined;
    return undefined;
  }

  // Content-script <a download> is ignored on docs.google.com, so the download is
  // triggered from the extension page through the service worker.
  async function downloadBlob(blob, fileName) {
    const base64 = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result).replace(/^data:[^,]*,/, ''));
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(blob);
    });
    const response = await chrome.runtime.sendMessage({
      type: 'DOWNLOAD_FILE',
      fileName,
      base64,
    });
    if (!response?.ok) {
      throw new Error(response?.message || `Could not download ${fileName}.`);
    }
    return response;
  }

  function downloadSlidesFile(pptx, fileName) {
    // PptxGenJS writeFile() clicks a DOM <a download>, which docs.google.com ignores.
    // Build the binary and hand it to the extension download API instead.
    return pptx
      .write({ outputType: 'base64' })
      .then((base64) => downloadBlobBase64(String(base64), fileName, 'presentation'));
  }

  async function downloadBlobBase64(base64, fileName, kind) {
    const response = await chrome.runtime.sendMessage({
      type: 'DOWNLOAD_FILE',
      fileName,
      base64,
      mimeType:
        kind === 'presentation'
          ? 'application/vnd.openxmlformats-officedocument.presentationml.presentation'
          : 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    });
    if (!response?.ok) {
      throw new Error(response?.message || `Could not download ${fileName}.`);
    }
    return response;
  }

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (!message || !['START_EXPORT_PPTX', 'START_EXPORT_DOCX'].includes(message.type)) return false;

    activeJobId = message.jobId || '';
    const isSlides = message.type === 'START_EXPORT_PPTX';

    Promise.resolve()
      .then(() => (isSlides ? exportCurrentHtmlPresent() : exportCurrentMobileBasic()))
      .then((result) => {
        sendResponse({
          ok: true,
          message: isSlides
            ? `Exported ${result.slides} slides (${result.notes} with notes): ${result.fileName}`
            : `Exported ${result.paragraphs} paragraphs: ${result.fileName}`,
        });
      })
      .catch((error) => {
        console.error('[Google Export]', error);
        setExportProgress({
          kind: isSlides ? 'slides' : 'docs',
          state: 'error',
          step: 'build',
          percent: 0,
          label: 'Export lỗi',
          message: error?.message || String(error),
        }).catch(() => undefined);
        sendResponse({ ok: false, message: error?.message || String(error) });
      });

    return true;
  });

  async function maybeRunPendingExport() {
    if (location.href.includes('/htmlpresent')) {
      const deckId = deckIdFromLocation();
      const { pendingExportDeckId } = await chrome.storage.local.get('pendingExportDeckId');
      if (pendingExportDeckId && pendingExportDeckId === deckId) {
        await chrome.storage.local.remove('pendingExportDeckId');
        try {
          await exportCurrentHtmlPresent();
        } catch (error) {
          console.error('[Slides Export] Pending export failed:', error);
          await setExportProgress({
            kind: 'slides',
            state: 'error',
            step: 'build',
            percent: 0,
            label: 'Export lỗi',
            message: error?.message || String(error),
          });
        }
      }
    }

    if (location.href.includes('/mobilebasic')) {
      const docId = docIdFromLocation();
      const { pendingExportDocId } = await chrome.storage.local.get('pendingExportDocId');
      if (pendingExportDocId && pendingExportDocId === docId) {
        await chrome.storage.local.remove('pendingExportDocId');
        try {
          await exportCurrentMobileBasic();
        } catch (error) {
          console.error('[Docs Export] Pending export failed:', error);
          await setExportProgress({
            kind: 'docs',
            state: 'error',
            step: 'build',
            percent: 0,
            label: 'Export lỗi',
            message: error?.message || String(error),
          });
        }
      }
    }
  }

  async function announceReady() {
    const isSlides = location.pathname.includes('/presentation/d/');
    const kind = isSlides ? 'slides' : 'docs';
    const fileId = isSlides ? deckIdFromLocation() : docIdFromLocation();
    if (!fileId) return;
    await chrome.runtime.sendMessage({
      type: 'EXPORT_CONTENT_READY',
      kind,
      fileId,
      url: location.href,
    });
  }

  announceReady().catch(() => undefined);
  maybeRunPendingExport().catch(() => undefined);
})();
