import {
  TARGET_SAMPLE_RATE,
  buildWavHeaderBytes,
  downsampleStereoTo16kMono,
  transcribeChunk,
  summarizeTranscript,
  polishTranscript,
  translateText,
} from './ai-browser.js';

const STORAGE_KEY = 'meeting_recorder_web_cfg_v1';
const STT_CHUNK_SECONDS = 5;
const STT_CHUNK_SAMPLES = TARGET_SAMPLE_RATE * STT_CHUNK_SECONDS;

const btnRecord = document.getElementById('btnRecord');
const btnPause = document.getElementById('btnPause');
const btnStop = document.getElementById('btnStop');
const btnLiveCaptionOnly = document.getElementById('btnLiveCaptionOnly');
const statusBadge = document.getElementById('statusBadge');
const timerDisplay = document.getElementById('timerDisplay');
const liveMeta = document.getElementById('liveMeta');
const meetingTitleInput = document.getElementById('meetingTitle');

const chkSystem = document.getElementById('chkSystem');
const chkMic = document.getElementById('chkMic');
const systemGainInput = document.getElementById('systemGain');
const micGainInput = document.getElementById('micGain');
const systemGainVal = document.getElementById('systemGainVal');
const micGainVal = document.getElementById('micGainVal');
const systemMeter = document.getElementById('systemMeter');
const micMeter = document.getElementById('micMeter');
const micSelect = document.getElementById('micSelect');
const recordingsList = document.getElementById('recordingsList');

const btnToggleSettings = document.getElementById('btnToggleSettings');
const btnCaptionWindow = document.getElementById('btnCaptionWindow');
const btnCloseSettings = document.getElementById('btnCloseSettings');
const aiSettingsCard = document.getElementById('aiSettingsCard');
const sttProvider = document.getElementById('sttProvider');
const sttApiKey = document.getElementById('sttApiKey');
const sttModel = document.getElementById('sttModel');
const sttLanguage = document.getElementById('sttLanguage');
const sttBaseUrl = document.getElementById('sttBaseUrl');
const llmProvider = document.getElementById('llmProvider');
const llmApiKey = document.getElementById('llmApiKey');
const llmModel = document.getElementById('llmModel');
const llmBaseUrl = document.getElementById('llmBaseUrl');
const autoSummarizeMinutes = document.getElementById('autoSummarizeMinutes');

const chkAiEnabled = document.getElementById('chkAiEnabled');
const chkTranslateEnabled = document.getElementById('chkTranslateEnabled');
const translateTargetLang = document.getElementById('translateTargetLang');
const chkCaptionShowOriginal = document.getElementById('chkCaptionShowOriginal');
const sttStatusPill = document.getElementById('sttStatusPill');
const transcriptBox = document.getElementById('transcriptBox');
const btnPolish = document.getElementById('btnPolish');
const btnCopyTranscript = document.getElementById('btnCopyTranscript');
const btnClearTranscript = document.getElementById('btnClearTranscript');

const summaryStyle = document.getElementById('summaryStyle');
const btnSummarize = document.getElementById('btnSummarize');
const summaryBox = document.getElementById('summaryBox');
const aiStatusText = document.getElementById('aiStatusText');
const btnCopySummary = document.getElementById('btnCopySummary');
const btnSaveMd = document.getElementById('btnSaveMd');

const DEFAULT_CONFIG = {
  includeSystemAudio: true,
  includeMic: true,
  micDeviceId: 'default',
  systemGain: 1.0,
  micGain: 1.0,
  aiEnabled: true,
  sttProvider: 'groq',
  sttApiKey: '',
  sttModel: 'whisper-large-v3-turbo',
  sttLanguage: 'vi',
  sttBaseUrl: '',
  llmProvider: 'gemini',
  llmApiKey: '',
  llmModel: 'gemini-2.5-flash',
  llmBaseUrl: '',
  summaryStyle: 'full',
  autoSummarizeMinutes: 0,
  translateEnabled: true,
  translateTargetLang: 'vi',
  captionShowOriginal: true,
  captionBgOpacity: 0.88,
  captionTextColor: '#f8fafc',
  captionFontSize: 16,
};

let config = loadConfig();
let isRecording = false;
let isCaptionOnlySession = false;
let isPaused = false;
let elapsedMs = 0;
let lastTickAt = 0;
let timerInterval = null;
let meterAnimId = null;
let autoSummarizeTimer = null;
let lastSummarizedLength = 0;

let audioCtx = null;
let workletNode = null;
let systemStream = null;
let micStream = null;
let systemGainNode = null;
let micGainNode = null;
let systemAnalyser = null;
let micAnalyser = null;

let recordedPcmChunks = [];
let recordedBytes = 0;
let activeSampleRate = 48000;
let currentBaseName = '';
const sessionDownloads = [];

let sttSampleQueue = [];
let sttSampleCount = 0;
let sttWorkerPromise = Promise.resolve();
let sttElapsedOffsetSec = 0;

let pipWindow = null;
const captionItems = [];
const MAX_CAPTION_ITEMS = 6;

function loadConfig() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) return { ...DEFAULT_CONFIG, ...JSON.parse(raw) };
  } catch {
    // ignore
  }
  return { ...DEFAULT_CONFIG };
}

function saveConfig(partial) {
  config = { ...config, ...partial };
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(config));
  } catch {
    // ignore
  }
  return config;
}

function formatDuration(ms) {
  const totalSec = Math.floor(ms / 1000);
  const h = String(Math.floor(totalSec / 3600)).padStart(2, '0');
  const m = String(Math.floor((totalSec % 3600) / 60)).padStart(2, '0');
  const s = String(totalSec % 60).padStart(2, '0');
  return `${h}:${m}:${s}`;
}

function formatMmSs(totalSeconds) {
  const sec = Math.max(0, Math.floor(totalSeconds));
  const m = String(Math.floor(sec / 60)).padStart(2, '0');
  const s = String(sec % 60).padStart(2, '0');
  return `${m}:${s}`;
}

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function formatTimestampForFilename(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}_${pad(date.getHours())}-${pad(date.getMinutes())}-${pad(date.getSeconds())}`;
}

function sanitizeFilename(name) {
  return name.trim().replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/\s+/g, ' ').slice(0, 80);
}

function triggerDownload(blob, fileName) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

function escapeHtml(str) {
  return String(str).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function setBadge(state, text) {
  statusBadge.className = `badge badge-${state}`;
  statusBadge.textContent = text;
}

function setSttPill(state, text) {
  sttStatusPill.className = `pill pill-${state}`;
  sttStatusPill.textContent = text;
}

function renderSessionDownloads() {
  if (sessionDownloads.length === 0) {
    recordingsList.innerHTML =
      '<div class="empty-state">File .wav và .md sẽ tự động tải về thư mục Downloads khi dừng.</div>';
    return;
  }
  recordingsList.innerHTML = '';
  sessionDownloads.forEach((entry) => {
    const item = document.createElement('div');
    item.className = 'recording-item';
    item.innerHTML = `
      <div class="recording-info">
        <div class="recording-name" title="${escapeHtml(entry.name)}">${escapeHtml(entry.name)}</div>
        <div class="recording-sub">${formatBytes(entry.size)} • ${entry.time}</div>
      </div>
      <button class="btn btn-small">Tải lại</button>
    `;
    item.querySelector('button').addEventListener('click', () => {
      triggerDownload(entry.blob, entry.name);
    });
    recordingsList.appendChild(item);
  });
}

// --- Floating Caption Window (Document PiP on Chrome/ChromeOS, popup fallback) ---
function applyPipAppearance() {
  if (!pipWindow || pipWindow.closed) return;
  const doc = pipWindow.document;
  const root = doc.documentElement;
  root.style.setProperty('--base-size', `${config.captionFontSize}px`);
  root.style.setProperty('--bg-alpha', String(config.captionBgOpacity));
  root.style.setProperty('--bar-alpha', String(Math.max(0.15, config.captionBgOpacity * 0.85)));
  root.style.setProperty('--text-color', config.captionTextColor);

  const opacityVal = doc.getElementById('opacityVal');
  const fontSizeVal = doc.getElementById('fontSizeVal');
  if (opacityVal) opacityVal.textContent = `${Math.round(config.captionBgOpacity * 100)}%`;
  if (fontSizeVal) fontSizeVal.textContent = `${config.captionFontSize}px`;
}

function renderPipCaptions() {
  if (!pipWindow || pipWindow.closed) return;
  const doc = pipWindow.document;
  const body = doc.getElementById('captionBody');
  const langPill = doc.getElementById('langPill');
  if (!body) return;

  if (langPill) {
    langPill.textContent = config.translateEnabled
      ? `Dịch → ${(config.translateTargetLang || 'vi').toUpperCase()}`
      : 'Lời gốc';
  }

  if (captionItems.length === 0) {
    body.innerHTML = '<div class="caption-empty">Đang chờ lời thoại từ cuộc họp...</div>';
    return;
  }

  body.innerHTML = captionItems
    .map((item) => {
      const origHtml =
        item.showOriginal || (!item.translated && !item.translating)
          ? `<div class="line-original">[${escapeHtml(item.timestamp)}] ${escapeHtml(item.original)}</div>`
          : '';
      let transHtml = '';
      if (item.translating) {
        transHtml = '<div class="line-translating">Đang dịch...</div>';
      } else if (item.translated) {
        transHtml = `<div class="line-translated">${escapeHtml(item.translated)}</div>`;
      }
      return `<div class="caption-item">${origHtml}${transHtml}</div>`;
    })
    .join('');

  body.scrollTop = body.scrollHeight;
}

function pushCaptionUpdate(payload) {
  const { timestamp, original, translated, translating, showOriginal } = payload;
  const idx = captionItems.findIndex((x) => x.timestamp === timestamp && x.original === original);
  if (idx >= 0) {
    captionItems[idx] = { timestamp, original, translated, translating, showOriginal };
  } else {
    captionItems.push({ timestamp, original, translated, translating, showOriginal });
    if (captionItems.length > MAX_CAPTION_ITEMS) captionItems.shift();
  }
  renderPipCaptions();
}

function updateCaptionButtonState(visible) {
  btnCaptionWindow.classList.toggle('btn-caption-on', Boolean(visible));
  btnCaptionWindow.textContent = visible ? 'Đang bật phụ đề' : 'Phụ đề nổi';
}

async function openFloatingCaption() {
  if (pipWindow && !pipWindow.closed) {
    pipWindow.focus();
    return;
  }

  try {
    if ('documentPictureInPicture' in window) {
      pipWindow = await window.documentPictureInPicture.requestWindow({
        width: 680,
        height: 185,
      });
    } else {
      pipWindow = window.open('', 'meeting_caption_popup', 'popup=yes,width=680,height=185');
    }
  } catch (err) {
    aiStatusText.textContent = `Không mở được phụ đề nổi: ${err.message}`;
    return;
  }

  if (!pipWindow) {
    aiStatusText.textContent = 'Trình duyệt đã chặn cửa sổ phụ đề nổi.';
    return;
  }

  const doc = pipWindow.document;
  doc.open();
  doc.write(`<!DOCTYPE html>
  <html lang="vi">
  <head>
    <meta charset="UTF-8" />
    <title>Phụ đề trực tiếp</title>
    <style>
      * { box-sizing: border-box; margin: 0; padding: 0; }
      html, body {
        width: 100%; height: 100%;
        background: #0f172a;
        font-family: 'Segoe UI', system-ui, sans-serif;
        overflow: hidden;
      }
      .shell {
        width: 100%; height: 100%;
        display: flex; flex-direction: column;
        background: rgba(15, 23, 42, var(--bg-alpha, 0.88));
        color: var(--text-color, #f8fafc);
      }
      .bar {
        display: flex; align-items: center; justify-content: space-between;
        gap: 8px; padding: 6px 10px;
        background: rgba(30, 41, 59, var(--bar-alpha, 0.72));
        border-bottom: 1px solid rgba(148, 163, 184, 0.2);
      }
      .bar-left { display: flex; align-items: center; gap: 6px; font-size: 11.5px; font-weight: 600; color: #cbd5e1; }
      .lang-pill { padding: 1px 7px; border-radius: 999px; font-size: 10.5px; background: rgba(56, 189, 248, 0.2); color: #38bdf8; }
      .bar-actions { display: flex; align-items: center; gap: 5px; }
      .ctrl { display: inline-flex; align-items: center; gap: 4px; background: rgba(15, 23, 42, 0.55); border: 1px solid rgba(148, 163, 184, 0.2); border-radius: 6px; padding: 2px 6px; font-size: 11px; color: #cbd5e1; }
      .slider { width: 58px; accent-color: #38bdf8; cursor: pointer; }
      .picker { width: 20px; height: 18px; border: none; background: transparent; padding: 0; cursor: pointer; }
      .btn { background: rgba(51, 65, 85, 0.8); border: 1px solid rgba(148, 163, 184, 0.2); color: #e2e8f0; border-radius: 5px; padding: 2px 7px; font-size: 11px; font-weight: 600; cursor: pointer; }
      .btn:hover { background: rgba(71, 85, 105, 0.95); }
      .body { flex: 1; padding: 10px 14px; display: flex; flex-direction: column; justify-content: flex-end; gap: 8px; overflow-y: auto; }
      .caption-empty { margin: auto; color: var(--text-color, #94a3b8); opacity: 0.75; font-size: calc(var(--base-size, 16px) * 0.85); text-align: center; }
      .caption-item { display: flex; flex-direction: column; gap: 2px; }
      .line-original { color: #cbd5e1; font-size: calc(var(--base-size, 16px) * 0.8); line-height: 1.35; }
      .line-translated { color: var(--text-color, #f8fafc); font-size: var(--base-size, 16px); font-weight: 600; line-height: 1.4; }
      .line-translating { color: #38bdf8; font-size: calc(var(--base-size, 16px) * 0.88); font-style: italic; }
    </style>
  </head>
  <body>
    <div class="shell">
      <div class="bar">
        <div class="bar-left">
          <span>Phụ đề</span>
          <span id="langPill" class="lang-pill">Dịch → VI</span>
        </div>
        <div class="bar-actions">
          <label class="ctrl"><span>Nền</span><input id="opacityRange" class="slider" type="range" min="15" max="100" value="${Math.round(config.captionBgOpacity * 100)}" /><span id="opacityVal">${Math.round(config.captionBgOpacity * 100)}%</span></label>
          <label class="ctrl"><span>Màu</span><input id="colorPicker" class="picker" type="color" value="${config.captionTextColor}" /></label>
          <div class="ctrl">
            <button id="btnFontDown" class="btn">A-</button>
            <span id="fontSizeVal">${config.captionFontSize}px</span>
            <button id="btnFontUp" class="btn">A+</button>
          </div>
          <button id="btnClear" class="btn">Xóa</button>
          <button id="btnClose" class="btn">×</button>
        </div>
      </div>
      <div id="captionBody" class="body"></div>
    </div>
  </body>
  </html>`);
  doc.close();

  doc.getElementById('opacityRange').addEventListener('input', (e) => {
    saveConfig({ captionBgOpacity: Number(e.target.value) / 100 });
    applyPipAppearance();
  });
  doc.getElementById('colorPicker').addEventListener('input', (e) => {
    saveConfig({ captionTextColor: e.target.value });
    applyPipAppearance();
  });
  doc.getElementById('btnFontDown').addEventListener('click', () => {
    saveConfig({ captionFontSize: Math.max(12, config.captionFontSize - 2) });
    applyPipAppearance();
  });
  doc.getElementById('btnFontUp').addEventListener('click', () => {
    saveConfig({ captionFontSize: Math.min(34, config.captionFontSize + 2) });
    applyPipAppearance();
  });
  doc.getElementById('btnClear').addEventListener('click', () => {
    captionItems.length = 0;
    renderPipCaptions();
  });
  doc.getElementById('btnClose').addEventListener('click', () => {
    pipWindow.close();
  });

  pipWindow.addEventListener('pagehide', () => {
    pipWindow = null;
    updateCaptionButtonState(false);
  });

  updateCaptionButtonState(true);
  applyPipAppearance();
  renderPipCaptions();
}

// --- STT Queue ---
function drainSttSamples(maxSamples) {
  const take = maxSamples ? Math.min(maxSamples, sttSampleCount) : sttSampleCount;
  if (take <= 0) return new Int16Array(0);

  const out = new Int16Array(take);
  let offset = 0;
  while (offset < take && sttSampleQueue.length > 0) {
    const head = sttSampleQueue[0];
    const needed = take - offset;
    if (head.length <= needed) {
      out.set(head, offset);
      offset += head.length;
      sttSampleQueue.shift();
    } else {
      out.set(head.subarray(0, needed), offset);
      sttSampleQueue[0] = head.subarray(needed);
      offset += needed;
    }
  }
  sttSampleCount -= take;
  return out;
}

function enqueueSttTranscription(samples, startSec) {
  const snapshotCfg = { ...config };
  sttWorkerPromise = sttWorkerPromise
    .then(async () => {
      if (isRecording) setSttPill('active', 'Đang chép lời...');
      const text = await transcribeChunk(samples, snapshotCfg);
      if (text) {
        const timestamp = formatMmSs(startSec);
        const canTranslate = Boolean(
          snapshotCfg.translateEnabled && snapshotCfg.llmApiKey && snapshotCfg.llmApiKey.trim()
        );

        pushCaptionUpdate({
          timestamp,
          original: text,
          translated: '',
          translating: canTranslate,
          showOriginal: snapshotCfg.captionShowOriginal !== false,
        });

        let translated = '';
        if (canTranslate) {
          try {
            translated = await translateText(text, snapshotCfg);
          } catch (trErr) {
            setSttPill('error', 'Lỗi dịch');
            aiStatusText.textContent = `Lỗi dịch: ${trErr.message}`;
          }
        }

        pushCaptionUpdate({
          timestamp,
          original: text,
          translated,
          translating: false,
          showOriginal: snapshotCfg.captionShowOriginal !== false,
        });

        let block = `[${timestamp}] ${text}`;
        if (translated && translated.trim()) {
          block += `\n  ↳ Dịch: ${translated.trim()}`;
        }
        transcriptBox.value = transcriptBox.value
          ? `${transcriptBox.value.trimEnd()}\n${block}`
          : block;
        transcriptBox.scrollTop = transcriptBox.scrollHeight;
      }
      if (isRecording) setSttPill('active', 'Đang nghe...');
    })
    .catch((err) => {
      if (isRecording) setSttPill('error', 'Lỗi STT');
      aiStatusText.textContent = err.message;
    });
}

// --- Audio & Session ---
async function loadMicrophones() {
  try {
    const devices = await navigator.mediaDevices.enumerateDevices();
    let audioInputs = devices.filter((d) => d.kind === 'audioinput');
    if (audioInputs.length > 0 && !audioInputs[0].label) {
      try {
        const temp = await navigator.mediaDevices.getUserMedia({ audio: true });
        temp.getTracks().forEach((t) => t.stop());
        audioInputs = (await navigator.mediaDevices.enumerateDevices()).filter(
          (d) => d.kind === 'audioinput'
        );
      } catch {
        // denied
      }
    }

    micSelect.innerHTML = '';
    if (audioInputs.length === 0) {
      const opt = document.createElement('option');
      opt.value = '';
      opt.textContent = 'Không tìm thấy microphone';
      micSelect.appendChild(opt);
      return;
    }

    audioInputs.forEach((d, i) => {
      const opt = document.createElement('option');
      opt.value = d.deviceId;
      opt.textContent = d.label || `Microphone ${i + 1}`;
      micSelect.appendChild(opt);
    });

    if (config.micDeviceId && [...micSelect.options].some((o) => o.value === config.micDeviceId)) {
      micSelect.value = config.micDeviceId;
    }
  } catch (err) {
    console.error('Error loading mics:', err);
  }
}

function getAnalyserLevel(analyser) {
  if (!analyser) return 0;
  const data = new Uint8Array(analyser.fftSize);
  analyser.getByteTimeDomainData(data);
  let sum = 0;
  for (let i = 0; i < data.length; i++) {
    const v = (data[i] - 128) / 128;
    sum += v * v;
  }
  return Math.min(100, Math.round(Math.sqrt(sum / data.length) * 280));
}

function updateMeters() {
  if (!isRecording) {
    systemMeter.style.width = '0%';
    micMeter.style.width = '0%';
    return;
  }
  systemMeter.style.width = `${isPaused ? 0 : getAnalyserLevel(systemAnalyser)}%`;
  micMeter.style.width = `${isPaused ? 0 : getAnalyserLevel(micAnalyser)}%`;
  meterAnimId = requestAnimationFrame(updateMeters);
}

function updateLiveMeta() {
  if (!isRecording) return;
  if (isCaptionOnlySession) {
    liveMeta.textContent = isPaused
      ? 'Phụ đề Live đang tạm dừng'
      : 'Đang chạy Chỉ phụ đề Live (không lưu file .wav)';
    return;
  }
  const stateLabel = isPaused ? 'Đang tạm dừng' : 'Đang ghi';
  liveMeta.textContent = `${stateLabel}: ${currentBaseName}.wav (${formatBytes(recordedBytes + 44)})`;
}

function stopAutoSummarizeTimer() {
  if (autoSummarizeTimer) {
    clearInterval(autoSummarizeTimer);
    autoSummarizeTimer = null;
  }
}

function startAutoSummarizeTimer() {
  stopAutoSummarizeTimer();
  const mins = Number(config.autoSummarizeMinutes) || 0;
  if (mins <= 0) return;
  autoSummarizeTimer = setInterval(() => {
    if (!isRecording || isPaused) return;
    const text = transcriptBox.value.trim();
    if (text && text.length > lastSummarizedLength + 20) runSummarize(true);
  }, mins * 60 * 1000);
}

function cleanupStreams() {
  stopAutoSummarizeTimer();
  if (meterAnimId) {
    cancelAnimationFrame(meterAnimId);
    meterAnimId = null;
  }
  if (timerInterval) {
    clearInterval(timerInterval);
    timerInterval = null;
  }
  if (workletNode) {
    workletNode.disconnect();
    workletNode = null;
  }
  if (systemStream) {
    systemStream.getTracks().forEach((t) => t.stop());
    systemStream = null;
  }
  if (micStream) {
    micStream.getTracks().forEach((t) => t.stop());
    micStream = null;
  }
  if (audioCtx) {
    audioCtx.close().catch(() => {});
    audioCtx = null;
  }
  systemGainNode = null;
  micGainNode = null;
  systemAnalyser = null;
  micAnalyser = null;
  systemMeter.style.width = '0%';
  micMeter.style.width = '0%';
}

async function startSession({ captionOnly = false } = {}) {
  if (!chkSystem.checked && !chkMic.checked) {
    alert('Vui lòng bật ít nhất một nguồn âm thanh (Âm thanh Tab/Hệ thống hoặc Microphone).');
    return;
  }

  if (captionOnly && (!config.sttApiKey || !config.sttApiKey.trim())) {
    aiSettingsCard.classList.remove('hidden');
    aiStatusText.textContent = 'Vui lòng nhập API Key STT để dùng Chỉ phụ đề Live.';
    sttApiKey.focus();
    return;
  }

  isCaptionOnlySession = captionOnly;
  btnRecord.disabled = true;
  btnLiveCaptionOnly.disabled = true;
  liveMeta.textContent = 'Đang khởi tạo luồng âm thanh...';

  try {
    audioCtx = new AudioContext({ sampleRate: 48000 });
    await audioCtx.audioWorklet.addModule('recorder-worklet.js');
    activeSampleRate = audioCtx.sampleRate;

    const mixBus = audioCtx.createGain();
    mixBus.gain.value = 1.0;
    let hasAnySource = false;

    if (chkSystem.checked) {
      systemStream = await navigator.mediaDevices.getDisplayMedia({ audio: true, video: true });
      systemStream.getVideoTracks().forEach((t) => t.stop());
      if (systemStream.getAudioTracks().length > 0) {
        const sysSource = audioCtx.createMediaStreamSource(systemStream);
        systemGainNode = audioCtx.createGain();
        systemGainNode.gain.value = Number(systemGainInput.value) / 100;
        systemAnalyser = audioCtx.createAnalyser();
        systemAnalyser.fftSize = 512;
        sysSource.connect(systemGainNode);
        systemGainNode.connect(systemAnalyser);
        systemGainNode.connect(mixBus);
        hasAnySource = true;
      }
    }

    if (chkMic.checked) {
      const audioConstraints = micSelect.value ? { deviceId: { exact: micSelect.value } } : true;
      micStream = await navigator.mediaDevices.getUserMedia({ audio: audioConstraints });
      if (micStream.getAudioTracks().length > 0) {
        const micSource = audioCtx.createMediaStreamSource(micStream);
        micGainNode = audioCtx.createGain();
        micGainNode.gain.value = Number(micGainInput.value) / 100;
        micAnalyser = audioCtx.createAnalyser();
        micAnalyser.fftSize = 512;
        micSource.connect(micGainNode);
        micGainNode.connect(micAnalyser);
        micGainNode.connect(mixBus);
        hasAnySource = true;
      }
    }

    if (!hasAnySource) {
      throw new Error('Không lấy được luồng âm thanh nào (hãy nhớ tích Share tab audio).');
    }

    const rawTitle = meetingTitleInput.value ? sanitizeFilename(meetingTitleInput.value) : '';
    const ts = formatTimestampForFilename();
    currentBaseName = rawTitle ? `${rawTitle}_${ts}` : `CuocHop_${ts}`;
    recordedPcmChunks = [];
    recordedBytes = 0;
    lastSummarizedLength = 0;
    sttSampleQueue = [];
    sttSampleCount = 0;
    sttElapsedOffsetSec = 0;
    sttWorkerPromise = Promise.resolve();

    if (captionOnly) {
      await openFloatingCaption();
    }

    if (captionOnly || chkAiEnabled.checked) {
      if (config.sttApiKey && config.sttApiKey.trim()) {
        setSttPill('active', 'Đang nghe...');
      } else {
        setSttPill('error', 'Thiếu API Key STT');
      }
    } else {
      setSttPill('muted', 'Đã tắt');
    }

    workletNode = new AudioWorkletNode(audioCtx, 'pcm-recorder-processor');
    workletNode.port.onmessage = (event) => {
      if (!event.data || !event.data.pcm) return;
      const ab = event.data.pcm;
      if (!isCaptionOnlySession) {
        recordedPcmChunks.push(new Uint8Array(ab));
        recordedBytes += ab.byteLength;
      }

      if ((isCaptionOnlySession || config.aiEnabled) && config.sttApiKey?.trim()) {
        const mono16k = downsampleStereoTo16kMono(ab, activeSampleRate);
        if (mono16k.length > 0) {
          sttSampleQueue.push(mono16k);
          sttSampleCount += mono16k.length;
          while (sttSampleCount >= STT_CHUNK_SAMPLES) {
            const chunk = drainSttSamples(STT_CHUNK_SAMPLES);
            const startSec = sttElapsedOffsetSec;
            sttElapsedOffsetSec += chunk.length / TARGET_SAMPLE_RATE;
            enqueueSttTranscription(chunk, startSec);
          }
        }
      }
      updateLiveMeta();
    };

    const silentDest = audioCtx.createGain();
    silentDest.gain.value = 0;
    mixBus.connect(workletNode);
    workletNode.connect(silentDest);
    silentDest.connect(audioCtx.destination);

    isRecording = true;
    isPaused = false;
    elapsedMs = 0;
    lastTickAt = Date.now();

    timerDisplay.textContent = '00:00:00';
    setBadge('recording', captionOnly ? 'Phụ đề Live' : 'Đang ghi âm');
    updateLiveMeta();

    btnPause.disabled = false;
    btnPause.textContent = 'Tạm dừng';
    btnStop.disabled = false;
    btnStop.textContent = captionOnly ? 'Dừng phụ đề' : 'Dừng & Tải về';
    chkSystem.disabled = true;
    chkMic.disabled = true;
    micSelect.disabled = true;

    timerInterval = setInterval(() => {
      if (!isPaused) {
        const now = Date.now();
        elapsedMs += now - lastTickAt;
        lastTickAt = now;
        timerDisplay.textContent = formatDuration(elapsedMs);
      }
    }, 250);

    updateMeters();
    startAutoSummarizeTimer();
  } catch (err) {
    console.error('Failed to start session:', err);
    cleanupStreams();
    isRecording = false;
    isCaptionOnlySession = false;
    btnRecord.disabled = false;
    btnLiveCaptionOnly.disabled = false;
    btnStop.textContent = 'Dừng & Tải về';
    setBadge('idle', 'Sẵn sàng');
    liveMeta.textContent = `Lỗi: ${err.message}`;
  }
}

function togglePause() {
  if (!isRecording || !workletNode) return;
  isPaused = !isPaused;
  workletNode.port.postMessage({ paused: isPaused });
  if (isPaused) {
    setBadge('paused', 'Tạm dừng');
    btnPause.textContent = 'Tiếp tục';
  } else {
    lastTickAt = Date.now();
    setBadge('recording', isCaptionOnlySession ? 'Phụ đề Live' : 'Đang ghi âm');
    btnPause.textContent = 'Tạm dừng';
  }
  updateLiveMeta();
}

async function stopRecording() {
  if (!isRecording) return;

  const wasCaptionOnly = isCaptionOnlySession;
  btnPause.disabled = true;
  btnStop.disabled = true;
  isRecording = false;
  isCaptionOnlySession = false;
  isPaused = false;

  if (workletNode) {
    workletNode.port.postMessage({ flush: true });
    await new Promise((r) => setTimeout(r, 120));
  }

  cleanupStreams();

  if ((wasCaptionOnly || config.aiEnabled) && config.sttApiKey?.trim() && sttSampleCount > 0) {
    const remaining = drainSttSamples();
    const startSec = sttElapsedOffsetSec;
    sttElapsedOffsetSec += remaining.length / TARGET_SAMPLE_RATE;
    enqueueSttTranscription(remaining, startSec);
  }
  await sttWorkerPromise.catch(() => {});

  setBadge('idle', 'Sẵn sàng');
  setSttPill('muted', 'Tắt / Chờ');
  btnRecord.disabled = false;
  btnLiveCaptionOnly.disabled = false;
  btnStop.textContent = 'Dừng & Tải về';
  chkSystem.disabled = false;
  chkMic.disabled = false;
  micSelect.disabled = false;

  if (wasCaptionOnly) {
    liveMeta.textContent = 'Đã dừng phụ đề Live (không lưu file .wav)';
    return;
  }

  if (recordedBytes > 0) {
    const header = buildWavHeaderBytes(recordedBytes, activeSampleRate, 2, 16);
    const wavBlob = new Blob([header, ...recordedPcmChunks], { type: 'audio/wav' });
    const wavName = `${currentBaseName}.wav`;
    triggerDownload(wavBlob, wavName);
    sessionDownloads.unshift({
      name: wavName,
      size: wavBlob.size,
      time: new Date().toLocaleTimeString('vi-VN'),
      blob: wavBlob,
    });
    renderSessionDownloads();
    liveMeta.textContent = `Đã tải về: ${wavName} (${formatBytes(wavBlob.size)})`;

    if (transcriptBox.value.trim() || summaryBox.value.trim()) {
      downloadMarkdownFile(currentBaseName);
    }
  } else {
    liveMeta.textContent = 'Đã dừng ghi âm';
  }

  recordedPcmChunks = [];
  recordedBytes = 0;
  meetingTitleInput.value = '';
}

function downloadMarkdownFile(baseNameOverride = '') {
  const transcript = transcriptBox.value.trim();
  const summary = summaryBox.value.trim();
  if (!transcript && !summary) {
    aiStatusText.textContent = 'Chưa có lời thoại hoặc tóm tắt để tải.';
    return;
  }
  const title = meetingTitleInput.value.trim() || 'Ghi chú cuộc họp';
  const lines = [`# ${title}`, `- Ngày tạo: ${new Date().toLocaleString('vi-VN')}`, ''];
  if (summary) lines.push('## Tóm tắt AI', '', summary, '');
  if (transcript) lines.push('## Bản chép lời', '', transcript, '');
  const mdBlob = new Blob([lines.join('\n')], { type: 'text/markdown;charset=utf-8' });
  const mdName = `${baseNameOverride || currentBaseName || `CuocHop_${formatTimestampForFilename()}`}.md`;
  triggerDownload(mdBlob, mdName);
  aiStatusText.textContent = `Đã tải file: ${mdName}`;
}

async function runSummarize(isAuto = false) {
  const transcript = transcriptBox.value.trim();
  if (!transcript) {
    if (!isAuto) aiStatusText.textContent = 'Chưa có lời thoại để tóm tắt.';
    return;
  }
  btnSummarize.disabled = true;
  aiStatusText.textContent = isAuto ? 'Đang tự động tóm tắt...' : 'Đang tóm tắt AI...';
  try {
    const summary = await summarizeTranscript(transcript, config);
    summaryBox.value = summary;
    lastSummarizedLength = transcript.length;
    aiStatusText.textContent = `Đã cập nhật tóm tắt lúc ${new Date().toLocaleTimeString('vi-VN')}`;
  } catch (err) {
    aiStatusText.textContent = `Lỗi tóm tắt: ${err.message}`;
  } finally {
    btnSummarize.disabled = false;
  }
}

async function runPolish() {
  const transcript = transcriptBox.value.trim();
  if (!transcript) {
    aiStatusText.textContent = 'Chưa có lời thoại để làm mịn.';
    return;
  }
  btnPolish.disabled = true;
  aiStatusText.textContent = 'Đang làm mịn câu chữ...';
  try {
    transcriptBox.value = await polishTranscript(transcript, config);
    aiStatusText.textContent = 'Đã làm mịn lời thoại.';
  } catch (err) {
    aiStatusText.textContent = `Lỗi làm mịn: ${err.message}`;
  } finally {
    btnPolish.disabled = false;
  }
}

// --- Init ---
function init() {
  chkSystem.checked = config.includeSystemAudio !== false;
  chkMic.checked = config.includeMic !== false;
  const sysPct = Math.round((config.systemGain ?? 1) * 100);
  const micPct = Math.round((config.micGain ?? 1) * 100);
  systemGainInput.value = sysPct;
  micGainInput.value = micPct;
  systemGainVal.textContent = `${sysPct}%`;
  micGainVal.textContent = `${micPct}%`;

  chkAiEnabled.checked = config.aiEnabled !== false;
  sttProvider.value = config.sttProvider || 'groq';
  sttApiKey.value = config.sttApiKey || '';
  sttModel.value = config.sttModel || 'whisper-large-v3-turbo';
  sttLanguage.value = config.sttLanguage || 'vi';
  sttBaseUrl.value = config.sttBaseUrl || '';
  llmProvider.value = config.llmProvider || 'gemini';
  llmApiKey.value = config.llmApiKey || '';
  llmModel.value = config.llmModel || 'gemini-2.5-flash';
  llmBaseUrl.value = config.llmBaseUrl || '';
  summaryStyle.value = config.summaryStyle || 'full';
  autoSummarizeMinutes.value = String(config.autoSummarizeMinutes || 0);
  chkTranslateEnabled.checked = config.translateEnabled !== false;
  translateTargetLang.value = config.translateTargetLang || 'vi';
  chkCaptionShowOriginal.checked = config.captionShowOriginal !== false;

  loadMicrophones();
  renderSessionDownloads();

  btnRecord.addEventListener('click', () => startSession({ captionOnly: false }));
  btnLiveCaptionOnly.addEventListener('click', () => startSession({ captionOnly: true }));
  btnPause.addEventListener('click', togglePause);
  btnStop.addEventListener('click', stopRecording);

  chkSystem.addEventListener('change', () => saveConfig({ includeSystemAudio: chkSystem.checked }));
  chkMic.addEventListener('change', () => saveConfig({ includeMic: chkMic.checked }));
  micSelect.addEventListener('change', () => saveConfig({ micDeviceId: micSelect.value }));
  systemGainInput.addEventListener('input', () => {
    const pct = Number(systemGainInput.value);
    systemGainVal.textContent = `${pct}%`;
    if (systemGainNode) systemGainNode.gain.value = pct / 100;
    saveConfig({ systemGain: pct / 100 });
  });
  micGainInput.addEventListener('input', () => {
    const pct = Number(micGainInput.value);
    micGainVal.textContent = `${pct}%`;
    if (micGainNode) micGainNode.gain.value = pct / 100;
    saveConfig({ micGain: pct / 100 });
  });

  btnToggleSettings.addEventListener('click', () => aiSettingsCard.classList.toggle('hidden'));
  btnCloseSettings.addEventListener('click', () => aiSettingsCard.classList.add('hidden'));
  btnCaptionWindow.addEventListener('click', () => {
    if (pipWindow && !pipWindow.closed) pipWindow.close();
    else openFloatingCaption();
  });

  chkAiEnabled.addEventListener('change', () => saveConfig({ aiEnabled: chkAiEnabled.checked }));
  chkTranslateEnabled.addEventListener('change', () => {
    saveConfig({ translateEnabled: chkTranslateEnabled.checked });
    renderPipCaptions();
  });
  translateTargetLang.addEventListener('change', () => {
    saveConfig({ translateTargetLang: translateTargetLang.value });
    renderPipCaptions();
  });
  chkCaptionShowOriginal.addEventListener('change', () =>
    saveConfig({ captionShowOriginal: chkCaptionShowOriginal.checked })
  );

  sttProvider.addEventListener('change', () => {
    const m = sttProvider.value === 'openai' ? 'whisper-1' : 'whisper-large-v3-turbo';
    sttModel.value = m;
    saveConfig({ sttProvider: sttProvider.value, sttModel: m });
  });
  sttApiKey.addEventListener('input', () => saveConfig({ sttApiKey: sttApiKey.value }));
  sttModel.addEventListener('input', () => saveConfig({ sttModel: sttModel.value }));
  sttLanguage.addEventListener('change', () => saveConfig({ sttLanguage: sttLanguage.value }));
  sttBaseUrl.addEventListener('input', () => saveConfig({ sttBaseUrl: sttBaseUrl.value }));

  llmProvider.addEventListener('change', () => {
    const defaults = {
      gemini: 'gemini-2.5-flash',
      groq: 'llama-3.3-70b-versatile',
      openai: 'gpt-4o-mini',
      deepseek: 'deepseek-chat',
      'openai-compatible': '',
    };
    const m = defaults[llmProvider.value] ?? '';
    llmModel.value = m;
    saveConfig({ llmProvider: llmProvider.value, llmModel: m });
  });
  llmApiKey.addEventListener('input', () => saveConfig({ llmApiKey: llmApiKey.value }));
  llmModel.addEventListener('input', () => saveConfig({ llmModel: llmModel.value }));
  llmBaseUrl.addEventListener('input', () => saveConfig({ llmBaseUrl: llmBaseUrl.value }));
  summaryStyle.addEventListener('change', () => saveConfig({ summaryStyle: summaryStyle.value }));
  autoSummarizeMinutes.addEventListener('change', () => {
    saveConfig({ autoSummarizeMinutes: Number(autoSummarizeMinutes.value) || 0 });
    if (isRecording) startAutoSummarizeTimer();
  });

  btnSummarize.addEventListener('click', () => runSummarize(false));
  btnPolish.addEventListener('click', runPolish);
  btnSaveMd.addEventListener('click', () => downloadMarkdownFile());
  btnCopyTranscript.addEventListener('click', async () => {
    if (!transcriptBox.value) return;
    await navigator.clipboard.writeText(transcriptBox.value);
    aiStatusText.textContent = 'Đã sao chép lời thoại.';
  });
  btnCopySummary.addEventListener('click', async () => {
    if (!summaryBox.value) return;
    await navigator.clipboard.writeText(summaryBox.value);
    aiStatusText.textContent = 'Đã sao chép bản tóm tắt.';
  });
  btnClearTranscript.addEventListener('click', () => {
    transcriptBox.value = '';
    lastSummarizedLength = 0;
  });
}

init();
