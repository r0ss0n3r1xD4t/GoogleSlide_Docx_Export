const BATCH_KEY = 'exportBatch';
const SETTINGS_KEY = 'exportSettings';
const DEFAULT_CONCURRENCY = 4;
const MAX_CONCURRENCY = 6;
const TERMINAL_STATES = new Set(['done', 'error']);

let mutationQueue = Promise.resolve();

function clampConcurrency(value) {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed)) return DEFAULT_CONCURRENCY;
  return Math.max(1, Math.min(MAX_CONCURRENCY, parsed));
}

function fileInfoFromUrl(rawUrl) {
  try {
    const url = new URL(rawUrl);
    const slidesMatch = url.pathname.match(/\/presentation\/d\/([^/]+)/);
    if (slidesMatch) return { kind: 'slides', fileId: slidesMatch[1], output: 'PPTX' };

    const docsMatch = url.pathname.match(/\/document\/d\/([^/]+)/);
    if (docsMatch) return { kind: 'docs', fileId: docsMatch[1], output: 'DOCX' };
  } catch {
    // Ignore malformed or unavailable tab URLs.
  }
  return null;
}

function normalizedExportUrl(rawUrl, kind) {
  const url = new URL(rawUrl);
  const base = kind === 'slides' ? 'presentation' : 'document';
  const suffix = kind === 'slides' ? 'htmlpresent' : 'mobilebasic';
  const match = url.pathname.match(new RegExp(`^(/${base}/d/[^/]+)(?:/.*)?$`));
  if (!match) return '';
  url.pathname = `${match[1]}/${suffix}`;
  url.search = '';
  url.hash = '';
  return url.toString();
}

function isExportUrl(rawUrl, kind) {
  try {
    const url = new URL(rawUrl);
    return kind === 'slides'
      ? url.pathname.includes('/presentation/d/') && url.pathname.endsWith('/htmlpresent')
      : url.pathname.includes('/document/d/') && url.pathname.endsWith('/mobilebasic');
  } catch {
    return false;
  }
}

function cleanTitle(title, kind, fileId) {
  const suffix = kind === 'slides' ? /\s*-\s*Google Slides\s*$/i : /\s*-\s*Google Docs\s*$/i;
  const cleaned = String(title || '').replace(suffix, '').trim();
  return cleaned || (kind === 'slides' ? `Google Slides ${fileId}` : `Google Docs ${fileId}`);
}

function deriveBatchState(batch) {
  const jobs = batch.jobs || [];
  const unfinished = jobs.some((job) => !TERMINAL_STATES.has(job.state));
  if (unfinished) return 'running';
  return jobs.some((job) => job.state === 'done') ? 'done' : 'error';
}

async function mutateBatch(mutator) {
  let result;
  mutationQueue = mutationQueue
    .catch(() => undefined)
    .then(async () => {
      const stored = await chrome.storage.local.get(BATCH_KEY);
      const batch = stored[BATCH_KEY] || null;
      const mutation = await mutator(batch);
      if (!mutation) return;

      if (Object.prototype.hasOwnProperty.call(mutation, 'batch')) {
        if (mutation.batch === null) {
          await chrome.storage.local.remove(BATCH_KEY);
        } else {
          mutation.batch.updatedAt = Date.now();
          mutation.batch.state = deriveBatchState(mutation.batch);
          await chrome.storage.local.set({ [BATCH_KEY]: mutation.batch });
        }
      }
      result = mutation.result;
    });

  await mutationQueue;
  return result;
}

async function updateJob(jobId, patch) {
  return mutateBatch((batch) => {
    if (!batch) return null;
    const job = batch.jobs.find((candidate) => candidate.id === jobId);
    if (!job || TERMINAL_STATES.has(job.state)) return null;
    Object.assign(job, patch, { updatedAt: Date.now() });
    return { batch, result: { ...job } };
  });
}

async function failJob(jobId, message) {
  await updateJob(jobId, {
    state: 'error',
    step: 'open',
    percent: 0,
    label: 'Không thể bắt đầu',
    message: message || 'Không thể gửi lệnh export vào tab.',
  });
  await pumpBatch();
}

function sendStartCommand(job) {
  const type = job.kind === 'slides' ? 'START_EXPORT_PPTX' : 'START_EXPORT_DOCX';
  chrome.tabs.sendMessage(job.tabId, { type, jobId: job.id }, (response) => {
    const runtimeError = chrome.runtime.lastError;
    if (runtimeError) {
      failJob(job.id, `Không kết nối được với trang: ${runtimeError.message}`);
      return;
    }
    if (response?.ok === false) {
      failJob(job.id, response.message || 'Trang trả về lỗi không xác định.');
    }
  });
}

async function startJobInReadyTab(job) {
  const claimed = await mutateBatch((batch) => {
    if (!batch) return null;
    const current = batch.jobs.find((candidate) => candidate.id === job.id);
    if (!current || current.state !== 'running' || current.commandSent) return null;
    current.commandSent = true;
    current.step = 'read';
    current.percent = Math.max(12, current.percent || 0);
    current.label = 'Đang bắt đầu';
    current.message = 'Đã mở chế độ export và đang đọc nội dung.';
    current.updatedAt = Date.now();
    return { batch, result: { ...current } };
  });

  if (claimed) sendStartCommand(claimed);
}

async function launchJob(job) {
  try {
    const tab = await chrome.tabs.get(job.tabId);
    if (!tab?.url) throw new Error('Tab không còn tồn tại hoặc URL không thể đọc.');

    const currentInfo = fileInfoFromUrl(tab.url);
    if (!currentInfo || currentInfo.fileId !== job.fileId || currentInfo.kind !== job.kind) {
      throw new Error('Tab đã chuyển sang một tài liệu khác.');
    }

    if (isExportUrl(tab.url, job.kind)) {
      await startJobInReadyTab(job);
      return;
    }

    const targetUrl = normalizedExportUrl(tab.url, job.kind);
    if (!targetUrl) throw new Error('Không tạo được URL export cho tài liệu này.');

    await updateJob(job.id, {
      step: 'open',
      percent: 8,
      label: job.kind === 'slides' ? 'Đang mở htmlpresent' : 'Đang mở mobilebasic',
      message: 'Tab đang chuyển sang chế độ export. Bạn có thể đóng popup trong lúc chờ.',
    });
    await chrome.tabs.update(job.tabId, { url: targetUrl });
  } catch (error) {
    await failJob(job.id, error?.message || String(error));
  }
}

async function pumpBatch() {
  const jobsToLaunch = await mutateBatch((batch) => {
    if (!batch || batch.state !== 'running') return null;
    const runningCount = batch.jobs.filter((job) => job.state === 'running').length;
    const available = Math.max(0, batch.concurrency - runningCount);
    const queued = batch.jobs.filter((job) => job.state === 'queued').slice(0, available);

    for (const job of queued) {
      job.state = 'running';
      job.step = 'open';
      job.percent = 4;
      job.label = 'Đang chờ mở';
      job.message = 'Đã lấy job khỏi hàng đợi.';
      job.updatedAt = Date.now();
    }

    return { batch, result: queued.map((job) => ({ ...job })) };
  });

  for (const job of jobsToLaunch || []) launchJob(job);
}

async function startBatch(tabIds, requestedConcurrency) {
  const uniqueTabIds = [...new Set((tabIds || []).map(Number).filter(Number.isInteger))];
  if (!uniqueTabIds.length) throw new Error('Chưa chọn file Google nào để export.');

  const existing = (await chrome.storage.local.get(BATCH_KEY))[BATCH_KEY];
  if (existing?.state === 'running') throw new Error('Một batch export khác đang chạy.');

  const tabs = await Promise.all(uniqueTabIds.map((tabId) => chrome.tabs.get(tabId).catch(() => null)));
  const seenFiles = new Set();
  const batchId = `batch-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const jobs = [];

  for (const tab of tabs) {
    const info = fileInfoFromUrl(tab?.url || '');
    if (!tab?.id || !info) continue;
    const fileKey = `${info.kind}:${info.fileId}`;
    if (seenFiles.has(fileKey)) continue;
    seenFiles.add(fileKey);
    jobs.push({
      id: `${batchId}-${tab.id}`,
      tabId: tab.id,
      kind: info.kind,
      fileId: info.fileId,
      output: info.output,
      title: cleanTitle(tab.title, info.kind, info.fileId),
      sourceUrl: tab.url,
      state: 'queued',
      step: '',
      percent: 0,
      label: 'Trong hàng đợi',
      message: 'Đang chờ đến lượt export.',
      commandSent: false,
      updatedAt: Date.now(),
    });
  }

  if (!jobs.length) throw new Error('Các tab đã chọn không còn là Google Slides hoặc Google Docs hợp lệ.');

  const concurrency = clampConcurrency(requestedConcurrency);
  const batch = {
    id: batchId,
    state: 'running',
    concurrency,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    jobs,
  };
  await chrome.storage.local.set({
    [BATCH_KEY]: batch,
    [SETTINGS_KEY]: { concurrency },
  });
  await pumpBatch();
  return { batchId, jobs: jobs.length, concurrency };
}

// Saves a base64 Office payload sent by the content script. docs.google.com ignores
// <a download> clicks, so every file is written through chrome.downloads instead.
async function saveExportFile({ fileName, base64, mimeType }) {
  const binary = atob(String(base64));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);

  const lower = String(fileName).toLowerCase();
  const type =
    mimeType ||
    (lower.endsWith('.pptx')
      ? 'application/vnd.openxmlformats-officedocument.presentationml.presentation'
      : 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');

  const downloadId = await chrome.downloads.download({
    url: `data:${type};base64,${base64}`,
    filename: String(fileName).replace(/^\/+/, ''),
    saveAs: false,
    conflictAction: 'uniquify',
  });

  return { downloadId, bytes: bytes.length, fileName };
}

async function applyJobProgress(jobId, progress) {
  const next = {
    ...progress,
    percent: Math.max(0, Math.min(100, Math.round(Number(progress?.percent) || 0))),
  };
  await updateJob(jobId, next);
  if (TERMINAL_STATES.has(next.state)) await pumpBatch();
}

async function maybeStartJobForTab(tabId, rawUrl) {
  const stored = await chrome.storage.local.get(BATCH_KEY);
  const batch = stored[BATCH_KEY];
  if (!batch || batch.state !== 'running') return;
  const job = batch.jobs.find(
    (candidate) => candidate.tabId === tabId && candidate.state === 'running' && !candidate.commandSent,
  );
  if (!job || !isExportUrl(rawUrl, job.kind)) return;
  await startJobInReadyTab(job);
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type === 'START_EXPORT_BATCH') {
    startBatch(message.tabIds, message.concurrency)
      .then((result) => sendResponse({ ok: true, ...result }))
      .catch((error) => sendResponse({ ok: false, message: error?.message || String(error) }));
    return true;
  }

  if (message?.type === 'DOWNLOAD_FILE' && message.fileName && message.base64) {
    saveExportFile(message)
      .then((result) => sendResponse({ ok: true, ...result }))
      .catch((error) => sendResponse({ ok: false, message: error?.message || String(error) }));
    return true;
  }

  if (message?.type === 'EXPORT_PROGRESS' && message.jobId) {
    applyJobProgress(message.jobId, message.progress || {})
      .then(() => sendResponse({ ok: true }))
      .catch((error) => sendResponse({ ok: false, message: error?.message || String(error) }));
    return true;
  }

  if (message?.type === 'EXPORT_CONTENT_READY' && sender.tab?.id) {
    maybeStartJobForTab(sender.tab.id, sender.tab.url || message.url || '')
      .then(() => sendResponse({ ok: true }))
      .catch((error) => sendResponse({ ok: false, message: error?.message || String(error) }));
    return true;
  }

  if (message?.type === 'RESET_EXPORT_BATCH') {
    mutateBatch((batch) => {
      if (batch?.state === 'running') {
        return { result: { ok: false, message: 'Batch đang chạy nên chưa thể xóa.' } };
      }
      return { batch: null, result: { ok: true } };
    })
      .then((result) => sendResponse(result || { ok: true }))
      .catch((error) => sendResponse({ ok: false, message: error?.message || String(error) }));
    return true;
  }

  return false;
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.status !== 'complete') return;
  maybeStartJobForTab(tabId, tab.url || '').catch(() => undefined);
});

chrome.tabs.onRemoved.addListener((tabId) => {
  mutateBatch((batch) => {
    if (!batch || batch.state !== 'running') return null;
    const job = batch.jobs.find(
      (candidate) => candidate.tabId === tabId && !TERMINAL_STATES.has(candidate.state),
    );
    if (!job) return null;
    job.state = 'error';
    job.percent = 0;
    job.label = 'Tab đã đóng';
    job.message = 'Tab nguồn bị đóng trước khi export hoàn tất.';
    job.updatedAt = Date.now();
    return { batch, result: true };
  }).then((changed) => {
    if (changed) pumpBatch();
  });
});

chrome.runtime.onStartup.addListener(() => {
  pumpBatch().catch(() => undefined);
});

chrome.runtime.onInstalled.addListener(() => {
  pumpBatch().catch(() => undefined);
});

// MV3 service workers are terminated while idle; the queue resumes from storage
// whenever the worker is spun back up by a message, alarm, or navigation.
chrome.storage.local
  .get(BATCH_KEY)
  .then((stored) => {
    if (stored[BATCH_KEY]?.state === 'running') return pumpBatch();
    return undefined;
  })
  .catch(() => undefined);
