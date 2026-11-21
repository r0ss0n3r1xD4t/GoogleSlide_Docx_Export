const BATCH_KEY = 'exportBatch';
const SETTINGS_KEY = 'exportSettings';
const TERMINAL_STATES = new Set(['done', 'error']);

const summaryEl = document.getElementById('summary');
const summaryLabelEl = document.getElementById('summaryLabel');
const summaryPercentEl = document.getElementById('summaryPercent');
const summaryStatusEl = document.getElementById('summaryStatus');
const overallBarEl = document.getElementById('overallBar');
const overallBarFillEl = document.getElementById('overallBarFill');
const filesHeadingEl = document.getElementById('filesHeading');
const fileListEl = document.getElementById('fileList');
const toggleAllBtn = document.getElementById('toggleAllBtn');
const concurrencySelect = document.getElementById('concurrencySelect');
const exportBtn = document.getElementById('exportBtn');
const resetBtn = document.getElementById('resetBtn');
const hintEl = document.getElementById('hint');

let availableFiles = [];
let currentBatch = null;

function fileInfoFromUrl(rawUrl) {
  try {
    const url = new URL(rawUrl);
    const slidesMatch = url.pathname.match(/\/presentation\/d\/([^/]+)/);
    if (slidesMatch) {
      return { kind: 'slides', fileId: slidesMatch[1], label: 'Slides', output: 'PPTX' };
    }

    const docsMatch = url.pathname.match(/\/document\/d\/([^/]+)/);
    if (docsMatch) {
      return { kind: 'docs', fileId: docsMatch[1], label: 'Docs', output: 'DOCX' };
    }
  } catch {
    // Ignore unavailable or malformed tab URLs.
  }
  return null;
}

function cleanTitle(title, kind, fileId) {
  const suffix = kind === 'slides' ? /\s*-\s*Google Slides\s*$/i : /\s*-\s*Google Docs\s*$/i;
  const cleaned = String(title || '').replace(suffix, '').trim();
  return cleaned || (kind === 'slides' ? `Google Slides ${fileId}` : `Google Docs ${fileId}`);
}

function clampPercent(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return 0;
  return Math.max(0, Math.min(100, Math.round(number)));
}

// Tabs on /htmlpresent or /mobilebasic keep their own URL, so the file id is still
// recoverable from the path; the popup treats them like any other document tab.

function setOverallProgress(percent, state = '') {
  const safePercent = clampPercent(percent);
  summaryEl.classList.toggle('done', state === 'done');
  summaryEl.classList.toggle('error', state === 'error');
  summaryPercentEl.textContent = `${safePercent}%`;
  overallBarFillEl.style.width = `${safePercent}%`;
  overallBarEl.setAttribute('aria-valuenow', String(safePercent));
}

function createEmptyState(message) {
  const empty = document.createElement('div');
  empty.className = 'empty-state';
  empty.textContent = message;
  return empty;
}

function createFileRow(file, options = {}) {
  const row = document.createElement('div');
  row.className = `file-row ${options.state || ''}`.trim();

  if (options.selectable) {
    const checkbox = document.createElement('input');
    checkbox.className = 'file-checkbox';
    checkbox.type = 'checkbox';
    checkbox.checked = true;
    checkbox.dataset.tabId = String(file.tabId);
    checkbox.setAttribute('aria-label', `Chọn ${file.title}`);
    checkbox.addEventListener('change', updateSelectionControls);
    row.appendChild(checkbox);
  }

  const icon = document.createElement('div');
  icon.className = 'file-icon';
  icon.setAttribute('aria-hidden', 'true');
  icon.textContent = file.kind === 'slides' ? 'S' : 'D';
  row.appendChild(icon);

  const main = document.createElement('div');
  main.className = 'file-main';

  const title = document.createElement('div');
  title.className = 'file-title';
  title.title = file.title;
  title.textContent = file.title;
  main.appendChild(title);

  const detail = document.createElement('div');
  detail.className = 'file-detail';
  const format = document.createElement('span');
  format.textContent = `${file.kind === 'slides' ? 'Slides' : 'Docs'} → ${file.output}`;
  detail.appendChild(format);

  if (options.status) {
    const separator = document.createElement('span');
    separator.textContent = '•';
    separator.setAttribute('aria-hidden', 'true');
    detail.appendChild(separator);

    const status = document.createElement('span');
    status.className = `state-text ${options.state || ''}`.trim();
    status.title = options.message || options.status;
    status.textContent = options.status;
    detail.appendChild(status);
  }

  main.appendChild(detail);

  if (options.showProgress) {
    const jobBar = document.createElement('div');
    jobBar.className = 'job-bar';
    jobBar.setAttribute('aria-hidden', 'true');
    const fill = document.createElement('div');
    fill.className = 'job-bar-fill';
    fill.style.width = `${clampPercent(options.percent)}%`;
    jobBar.appendChild(fill);
    main.appendChild(jobBar);
  }

  row.appendChild(main);
  return row;
}

function selectedTabIds() {
  return Array.from(fileListEl.querySelectorAll('.file-checkbox:checked')).map((checkbox) =>
    Number(checkbox.dataset.tabId),
  );
}

function updateSelectionControls() {
  if (currentBatch) return;
  const checkboxes = Array.from(fileListEl.querySelectorAll('.file-checkbox'));
  const selected = checkboxes.filter((checkbox) => checkbox.checked).length;
  exportBtn.disabled = selected === 0;
  exportBtn.textContent = selected ? `Xuất ${selected} file` : 'Chọn file để xuất';
  toggleAllBtn.disabled = checkboxes.length === 0;
  toggleAllBtn.textContent = selected === checkboxes.length && checkboxes.length ? 'Bỏ chọn tất cả' : 'Chọn tất cả';
  summaryLabelEl.textContent = selected ? `Đã chọn ${selected}/${checkboxes.length} file` : 'Chưa chọn file';
  summaryStatusEl.textContent = checkboxes.length
    ? 'Chọn các tài liệu cần xuất rồi bắt đầu batch.'
    : 'Mở Google Slides hoặc Google Docs trong cửa sổ này rồi bấm Làm mới.';
}

function renderAvailableFiles() {
  currentBatch = null;
  filesHeadingEl.textContent = 'Tệp Google đang mở';
  fileListEl.replaceChildren();
  setOverallProgress(0);
  resetBtn.textContent = 'Làm mới';
  resetBtn.disabled = false;
  concurrencySelect.disabled = false;
  hintEl.textContent = 'Bạn có thể đóng popup; hàng đợi vẫn tiếp tục chạy nền.';

  if (!availableFiles.length) {
    fileListEl.appendChild(createEmptyState('Chưa tìm thấy Google Slides hoặc Google Docs nào trong cửa sổ hiện tại.'));
  } else {
    for (const file of availableFiles) {
      fileListEl.appendChild(createFileRow(file, { selectable: true }));
    }
  }
  updateSelectionControls();
}

function jobStatus(job) {
  if (job.state === 'queued') return 'Trong hàng đợi';
  if (job.state === 'done') return 'Hoàn tất';
  if (job.state === 'error') return 'Lỗi';
  return job.label || 'Đang xử lý';
}

function renderBatch(batch) {
  currentBatch = batch;
  const jobs = batch.jobs || [];
  const doneCount = jobs.filter((job) => job.state === 'done').length;
  const errorCount = jobs.filter((job) => job.state === 'error').length;
  const runningCount = jobs.filter((job) => job.state === 'running').length;
  const completedCount = doneCount + errorCount;
  const overall = jobs.length
    ? Math.round(jobs.reduce((sum, job) => sum + clampPercent(job.percent), 0) / jobs.length)
    : 0;

  fileListEl.replaceChildren();
  for (const job of jobs) {
    fileListEl.appendChild(
      createFileRow(job, {
        state: job.state,
        status: jobStatus(job),
        message: job.message,
        showProgress: true,
        percent: job.percent,
      }),
    );
  }

  filesHeadingEl.textContent = `Batch ${jobs.length} file`;
  toggleAllBtn.disabled = true;
  toggleAllBtn.textContent = 'Đang xử lý';
  concurrencySelect.value = String(batch.concurrency || 4);
  concurrencySelect.disabled = true;
  setOverallProgress(overall, batch.state);

  if (batch.state === 'running') {
    summaryLabelEl.textContent = `Đang chạy ${runningCount} file`;
    summaryStatusEl.textContent = `Đã xong ${completedCount}/${jobs.length} • tối đa ${batch.concurrency} luồng song song.`;
    exportBtn.disabled = true;
    exportBtn.textContent = 'Batch đang chạy';
    resetBtn.disabled = true;
    resetBtn.textContent = 'Chờ hoàn tất';
    hintEl.textContent = 'Có thể đóng popup; service worker vẫn quản lý hàng đợi.';
    return;
  }

  // A finished batch stays on screen until the user starts a new one, so the export
  // button is only re-enabled while no batch exists.
  summaryLabelEl.textContent = errorCount ? `Hoàn tất, ${errorCount} file lỗi` : 'Hoàn tất tất cả';
  summaryStatusEl.textContent = `Thành công ${doneCount}/${jobs.length}${errorCount ? ` • lỗi ${errorCount}` : ''}.`;
  exportBtn.disabled = true;
  exportBtn.textContent = errorCount ? 'Batch đã kết thúc' : 'Đã xuất xong';
  resetBtn.disabled = false;
  resetBtn.textContent = 'Batch mới';
  hintEl.textContent = errorCount
    ? 'Di chuột lên trạng thái Lỗi để xem chi tiết, sau đó tạo batch mới để thử lại.'
    : 'Các file đã được tải xuống thư mục mặc định của Chrome.';
}

async function loadSupportedTabs() {
  const tabs = await chrome.tabs.query({ currentWindow: true });
  const seen = new Set();
  availableFiles = [];

  for (const tab of tabs) {
    const info = fileInfoFromUrl(tab.url || '');
    if (!tab.id || !info) continue;
    const key = `${info.kind}:${info.fileId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    availableFiles.push({
      ...info,
      tabId: tab.id,
      title: cleanTitle(tab.title, info.kind, info.fileId),
      url: tab.url,
    });
  }
}

async function refresh() {
  const stored = await chrome.storage.local.get([BATCH_KEY, SETTINGS_KEY]);
  const setting = Number(stored[SETTINGS_KEY]?.concurrency);
  if (Number.isInteger(setting) && setting >= 1 && setting <= 6) {
    concurrencySelect.value = String(setting);
  }

  if (stored[BATCH_KEY]) {
    renderBatch(stored[BATCH_KEY]);
    return;
  }

  summaryLabelEl.textContent = 'Đang tìm file';
  summaryStatusEl.textContent = 'Đang kiểm tra các tab trong cửa sổ hiện tại.';
  await loadSupportedTabs();
  renderAvailableFiles();
}

toggleAllBtn.addEventListener('click', () => {
  if (currentBatch) return;
  const checkboxes = Array.from(fileListEl.querySelectorAll('.file-checkbox'));
  const shouldSelect = checkboxes.some((checkbox) => !checkbox.checked);
  for (const checkbox of checkboxes) checkbox.checked = shouldSelect;
  updateSelectionControls();
});

exportBtn.addEventListener('click', async () => {
  const tabIds = selectedTabIds();
  if (!tabIds.length) return;

  exportBtn.disabled = true;
  exportBtn.textContent = 'Đang tạo batch...';
  summaryLabelEl.textContent = 'Đang khởi tạo';
  summaryStatusEl.textContent = 'Đang chuyển hàng đợi sang service worker.';

  try {
    const response = await chrome.runtime.sendMessage({
      type: 'START_EXPORT_BATCH',
      tabIds,
      concurrency: Number(concurrencySelect.value),
    });
    if (!response?.ok) throw new Error(response?.message || 'Không thể bắt đầu batch export.');
  } catch (error) {
    currentBatch = null;
    setOverallProgress(0, 'error');
    summaryLabelEl.textContent = 'Không thể bắt đầu';
    summaryStatusEl.textContent = error?.message || String(error);
    updateSelectionControls();
  }
});

resetBtn.addEventListener('click', async () => {
  if (currentBatch) {
    const response = await chrome.runtime.sendMessage({ type: 'RESET_EXPORT_BATCH' });
    if (!response?.ok) {
      summaryStatusEl.textContent = response?.message || 'Không thể xóa batch hiện tại.';
      return;
    }
  }
  await loadSupportedTabs();
  renderAvailableFiles();
});

chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName !== 'local' || !changes[BATCH_KEY]) return;
  const batch = changes[BATCH_KEY].newValue;
  if (batch) renderBatch(batch);
  else refresh().catch(() => undefined);
});

refresh().catch((error) => {
  setOverallProgress(0, 'error');
  summaryLabelEl.textContent = 'Không đọc được tab';
  summaryStatusEl.textContent = error?.message || String(error);
  fileListEl.replaceChildren(createEmptyState('Không thể truy cập danh sách tab. Hãy tải lại extension và thử lại.'));
});
