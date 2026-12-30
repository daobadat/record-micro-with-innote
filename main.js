const { app, BrowserWindow, ipcMain, dialog, shell, session, desktopCapturer, net } = require('electron');
const path = require('path');
const fs = require('fs');
const {
  TARGET_SAMPLE_RATE,
  downsampleStereoTo16kMono,
  transcribeChunk,
  translateText,
} = require('./ai-service');
const { AudioSegmenter } = require('./audio-segmenter');
const {
  checkLocalAssets,
  stopLocalServers,
} = require('./local-ai-manager');

const DEFAULT_SAMPLE_RATE = 48000;
const NUM_CHANNELS = 2;
const BITS_PER_SAMPLE = 16;

let mainWindow = null;
let captionWindow = null;
let activeRecording = null;
const sttSegmenter = new AudioSegmenter();
let sttWorkerPromise = Promise.resolve();
let sttPreviousText = '';

function getConfigPath() {
  return path.join(app.getPath('userData'), 'config.json');
}

function getDefaultSaveFolder() {
  return path.join(app.getPath('documents'), 'MeetingRecordings');
}

function loadConfig() {
  const defaultConfig = {
    saveFolder: getDefaultSaveFolder(),
    includeSystemAudio: true,
    includeMic: true,
    micDeviceId: 'default',
    systemGain: 1.0,
    micGain: 1.0,
    aiEnabled: true,
    aiMode: 'auto',
    localAiDir: '',
    sttProvider: 'groq',
    sttApiKey: '',
    sttModel: 'whisper-large-v3-turbo',
    sttLanguage: 'vi',
    sttBaseUrl: '',
    llmProvider: 'gemini',
    llmApiKey: '',
    llmModel: 'gemini-2.5-flash',
    llmBaseUrl: '',
    translateEnabled: true,
    translateTargetLang: 'en',
    captionShowOriginal: true,
    captionBgOpacity: 0.88,
    captionTextColor: '#f8fafc',
    captionFontSize: 16,
    notebookUrl: 'https://notebooklm.google.com/',
    autoOpenNotebookOnStop: true,
    pendingNotebookQueue: [],
  };

  try {
    const configPath = getConfigPath();
    if (fs.existsSync(configPath)) {
      const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      return { ...defaultConfig, ...parsed };
    }
  } catch (err) {
    console.error('Failed to load config:', err);
  }
  return defaultConfig;
}

function saveConfig(partial) {
  const next = { ...loadConfig(), ...partial };
  try {
    fs.mkdirSync(path.dirname(getConfigPath()), { recursive: true });
    fs.writeFileSync(getConfigPath(), JSON.stringify(next, null, 2), 'utf8');
  } catch (err) {
    console.error('Failed to save config:', err);
  }
  return next;
}

function ensureFolderExists(folderPath) {
  fs.mkdirSync(folderPath, { recursive: true });
  return folderPath;
}

function sanitizeFilename(name) {
  return name
    .trim()
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
    .replace(/\s+/g, ' ')
    .slice(0, 100);
}

function formatTimestampForFilename(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  const y = date.getFullYear();
  const m = pad(date.getMonth() + 1);
  const d = pad(date.getDate());
  const hh = pad(date.getHours());
  const mm = pad(date.getMinutes());
  const ss = pad(date.getSeconds());
  return `${y}-${m}-${d}_${hh}-${mm}-${ss}`;
}

function buildWavHeader(dataBytes, sampleRate = DEFAULT_SAMPLE_RATE, channels = NUM_CHANNELS, bitsPerSample = BITS_PER_SAMPLE) {
  const buffer = Buffer.alloc(44);
  const byteRate = (sampleRate * channels * bitsPerSample) / 8;
  const blockAlign = (channels * bitsPerSample) / 8;

  buffer.write('RIFF', 0);
  buffer.writeUInt32LE(36 + dataBytes, 4);
  buffer.write('WAVE', 8);
  buffer.write('fmt ', 12);
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(channels, 22);
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(byteRate, 28);
  buffer.writeUInt16LE(blockAlign, 32);
  buffer.writeUInt16LE(bitsPerSample, 34);
  buffer.write('data', 36);
  buffer.writeUInt32LE(dataBytes, 40);
  return buffer;
}

function finalizeActiveRecording() {
  if (!activeRecording) return null;

  const { fd, filePath, dataBytes, sampleRate, startedAt, captionOnly } = activeRecording;
  activeRecording = null;

  if (captionOnly || fd === null) {
    return null;
  }

  try {
    const header = buildWavHeader(dataBytes, sampleRate, NUM_CHANNELS, BITS_PER_SAMPLE);
    fs.writeSync(fd, header, 0, 44, 0);
  } finally {
    fs.closeSync(fd);
  }

  return {
    filePath,
    fileName: path.basename(filePath),
    dataBytes,
    totalBytes: dataBytes + 44,
    startedAt,
    endedAt: Date.now(),
  };
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 980,
    height: 780,
    minWidth: 740,
    minHeight: 620,
    backgroundColor: '#0f172a',
    title: 'Meeting Audio Recorder',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  mainWindow.loadFile('index.html');

  mainWindow.on('close', () => {
    if (activeRecording) {
      try {
        finalizeActiveRecording();
      } catch (err) {
        console.error('Error finalizing recording on close:', err);
      }
    }
    if (captionWindow && !captionWindow.isDestroyed()) {
      captionWindow.close();
      captionWindow = null;
    }
  });
}

function showCaptionWindow() {
  if (captionWindow && !captionWindow.isDestroyed()) {
    captionWindow.setAlwaysOnTop(true, 'screen-saver');
    captionWindow.show();
    captionWindow.moveTop();
    sendToRenderer('caption:visibility', true);
    return true;
  }

  const winWidth = 700;
  const winHeight = 175;
  let x;
  let y;
  if (mainWindow && !mainWindow.isDestroyed()) {
    const bounds = mainWindow.getBounds();
    x = Math.round(bounds.x + (bounds.width - winWidth) / 2);
    y = Math.round(bounds.y + bounds.height - winHeight - 24);
  }

  captionWindow = new BrowserWindow({
    width: winWidth,
    height: winHeight,
    x,
    y,
    minWidth: 360,
    minHeight: 110,
    show: false,
    alwaysOnTop: true,
    frame: false,
    transparent: true,
    resizable: true,
    hasShadow: false,
    skipTaskbar: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  captionWindow.once('ready-to-show', () => {
    if (captionWindow && !captionWindow.isDestroyed()) {
      captionWindow.setAlwaysOnTop(true, 'screen-saver');
      captionWindow.show();
      captionWindow.moveTop();
    }
  });

  captionWindow.loadFile('caption.html');
  captionWindow.on('closed', () => {
    captionWindow = null;
    sendToRenderer('caption:visibility', false);
  });
  sendToRenderer('caption:visibility', true);
  return true;
}

function hideCaptionWindow() {
  if (captionWindow && !captionWindow.isDestroyed()) {
    captionWindow.close();
    captionWindow = null;
  }
  sendToRenderer('caption:visibility', false);
  return false;
}

app.whenReady().then(() => {
  session.defaultSession.setDisplayMediaRequestHandler(async (_request, callback) => {
    try {
      const sources = await desktopCapturer.getSources({ types: ['screen'] });
      if (sources.length > 0) {
        callback({ video: sources[0], audio: 'loopback' });
      } else {
        callback({ audio: 'loopback' });
      }
    } catch (err) {
      console.error('Display media handler error:', err);
      callback({});
    }
  });

  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    }
  });
});

app.on('window-all-closed', () => {
  stopLocalServers();
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

app.on('will-quit', () => {
  stopLocalServers();
});

// IPC Handlers
ipcMain.handle('config:get', () => {
  const cfg = loadConfig();
  ensureFolderExists(cfg.saveFolder);
  return cfg;
});

ipcMain.handle('config:set', (_event, partial) => {
  const updated = saveConfig(partial);
  if (updated.saveFolder) {
    ensureFolderExists(updated.saveFolder);
  }
  return updated;
});

ipcMain.handle('folder:select', async () => {
  const current = loadConfig();
  const result = await dialog.showOpenDialog(mainWindow, {
    title: 'Chọn thư mục lưu file ghi âm cuộc họp',
    defaultPath: current.saveFolder,
    properties: ['openDirectory', 'createDirectory'],
  });

  if (result.canceled || result.filePaths.length === 0) {
    return null;
  }

  const selected = result.filePaths[0];
  ensureFolderExists(selected);
  saveConfig({ saveFolder: selected });
  return selected;
});

ipcMain.handle('folder:open', async (_event, folderPath) => {
  const target = folderPath || loadConfig().saveFolder;
  ensureFolderExists(target);
  return shell.openPath(target);
});

ipcMain.handle('file:reveal', (_event, filePath) => {
  if (filePath && fs.existsSync(filePath)) {
    shell.showItemInFolder(filePath);
    return true;
  }
  return false;
});

ipcMain.handle('local-ai:status', () => {
  const cfg = loadConfig();
  return {
    ...checkLocalAssets(cfg.localAiDir),
    online: net.isOnline(),
  };
});

ipcMain.handle('local-ai:select-dir', async () => {
  const cfg = loadConfig();
  const result = await dialog.showOpenDialog(mainWindow, {
    title: 'Chọn thư mục chứa bộ AI Offline (bin + models, có thể từ USB)',
    defaultPath: cfg.localAiDir || path.join(__dirname, 'local-ai'),
    properties: ['openDirectory'],
  });
  if (result.canceled || result.filePaths.length === 0) return null;
  const selected = result.filePaths[0];
  saveConfig({ localAiDir: selected });
  return {
    ...checkLocalAssets(selected),
    online: net.isOnline(),
  };
});

ipcMain.handle('notebook:open', async (_event, { url, filePath } = {}) => {
  const cfg = loadConfig();
  const targetUrl = (url || cfg.notebookUrl || 'https://notebooklm.google.com/').trim();
  if (!/^https?:\/\//i.test(targetUrl)) {
    throw new Error('Link NotebookLM phải bắt đầu bằng http:// hoặc https://');
  }

  if (!net.isOnline()) {
    const queue = Array.isArray(cfg.pendingNotebookQueue) ? [...cfg.pendingNotebookQueue] : [];
    if (filePath && fs.existsSync(filePath) && !queue.some((q) => q.filePath === filePath)) {
      queue.push({
        filePath,
        fileName: path.basename(filePath),
        savedAt: Date.now(),
      });
      saveConfig({ pendingNotebookQueue: queue });
    }
    return { queuedOffline: true, queueLength: queue.length };
  }

  await shell.openExternal(targetUrl);
  if (filePath && fs.existsSync(filePath)) {
    shell.showItemInFolder(filePath);
  }
  return { queuedOffline: false, queueLength: (cfg.pendingNotebookQueue || []).length };
});

ipcMain.handle('notebook:queue-get', () => {
  const cfg = loadConfig();
  const queue = (cfg.pendingNotebookQueue || []).filter((q) => q.filePath && fs.existsSync(q.filePath));
  if (queue.length !== (cfg.pendingNotebookQueue || []).length) {
    saveConfig({ pendingNotebookQueue: queue });
  }
  return { queue, online: net.isOnline() };
});

ipcMain.handle('notebook:queue-sync', async () => {
  const cfg = loadConfig();
  if (!net.isOnline()) {
    return { online: false, synced: 0, queue: cfg.pendingNotebookQueue || [] };
  }
  const queue = (cfg.pendingNotebookQueue || []).filter((q) => q.filePath && fs.existsSync(q.filePath));
  if (queue.length === 0) {
    return { online: true, synced: 0, queue: [] };
  }
  const targetUrl = (cfg.notebookUrl || 'https://notebooklm.google.com/').trim();
  await shell.openExternal(targetUrl);
  shell.showItemInFolder(queue[queue.length - 1].filePath);
  saveConfig({ pendingNotebookQueue: [] });
  return { online: true, synced: queue.length, queue: [] };
});

ipcMain.handle('recordings:list', () => {
  const { saveFolder } = loadConfig();
  try {
    ensureFolderExists(saveFolder);
    const entries = fs.readdirSync(saveFolder, { withFileTypes: true });
    return entries
      .filter((e) => e.isFile() && /\.(wav|mp3|m4a|webm)$/i.test(e.name))
      .map((e) => {
        const fullPath = path.join(saveFolder, e.name);
        const stat = fs.statSync(fullPath);
        return {
          name: e.name,
          path: fullPath,
          size: stat.size,
          mtimeMs: stat.mtimeMs,
        };
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs)
      .slice(0, 20);
  } catch (err) {
    console.error('Failed to list recordings:', err);
    return [];
  }
});

function formatMmSs(totalSeconds) {
  const sec = Math.max(0, Math.floor(totalSeconds));
  const m = String(Math.floor(sec / 60)).padStart(2, '0');
  const s = String(sec % 60).padStart(2, '0');
  return `${m}:${s}`;
}

function sendToRenderer(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(channel, payload);
  }
}

function sendToCaption(channel, payload) {
  if (captionWindow && !captionWindow.isDestroyed()) {
    captionWindow.webContents.send(channel, payload);
  }
}

function enqueueSttTranscription(samples, startSec, cfg) {
  sttWorkerPromise = sttWorkerPromise
    .then(async () => {
      const online = net.isOnline();
      sendToRenderer('ai:stt-status', { state: 'transcribing', online });
      const prevContext = sttPreviousText;
      const { text, detectedLang, engine: sttEngine } = await transcribeChunk(
        samples,
        cfg,
        prevContext,
        online
      );
      if (text) {
        sttPreviousText = text;
        const timestamp = formatMmSs(startSec);
        const sourceLang = (detectedLang || cfg.sttLanguage || 'vi').trim().toLowerCase();
        const targetLang = (cfg.translateTargetLang || 'en').trim().toLowerCase();
        const sameLanguage =
          sourceLang === targetLang ||
          sourceLang.startsWith(`${targetLang}-`) ||
          targetLang.startsWith(`${sourceLang}-`);

        const canTranslate = Boolean(
          cfg.translateEnabled &&
            !sameLanguage &&
            (cfg.aiMode === 'offline' ||
              (cfg.aiMode === 'auto' && (!online || !cfg.llmApiKey?.trim())) ||
              (cfg.llmApiKey && cfg.llmApiKey.trim()))
        );

        sendToCaption('caption:update', {
          timestamp,
          original: text,
          translated: '',
          translating: canTranslate,
          showOriginal: cfg.captionShowOriginal !== false,
          sourceLang: detectedLang || cfg.sttLanguage || 'vi',
          targetLang: cfg.translateTargetLang || 'en',
        });

        let translated = '';
        if (canTranslate) {
          try {
            const trRes = await translateText(text, cfg, prevContext, online);
            translated = trRes.text;
          } catch (trErr) {
            sendToRenderer('ai:stt-status', {
              state: 'error',
              message: `Lỗi dịch: ${trErr.message}`,
            });
          }
        }

        sendToCaption('caption:update', {
          timestamp,
          original: text,
          translated,
          translating: false,
          showOriginal: cfg.captionShowOriginal !== false,
          sourceLang: detectedLang || cfg.sttLanguage || 'vi',
          targetLang: cfg.translateTargetLang || 'en',
        });

        sendToRenderer('ai:transcript-segment', {
          timestamp,
          startSec,
          text,
          translated,
          detectedLang,
          engine: sttEngine,
        });
      }
      sendToRenderer('ai:stt-status', { state: 'idle', online: net.isOnline() });
    })
    .catch((err) => {
      sendToRenderer('ai:stt-status', { state: 'error', message: err.message });
    });
}

ipcMain.handle('recorder:start', (_event, options = {}) => {
  if (activeRecording) {
    finalizeActiveRecording();
  }

  sttSegmenter.reset();
  sttPreviousText = '';
  sttWorkerPromise = Promise.resolve();

  const cfg = loadConfig();
  const sampleRate = Number(options.sampleRate) || DEFAULT_SAMPLE_RATE;
  const captionOnly = Boolean(options.captionOnly);

  if (captionOnly) {
    activeRecording = {
      fd: null,
      filePath: '',
      dataBytes: 0,
      sampleRate,
      startedAt: Date.now(),
      captionOnly: true,
    };
    showCaptionWindow();
    return { filePath: '', fileName: '', captionOnly: true };
  }

  const folder = ensureFolderExists(cfg.saveFolder);
  const rawTitle = options.title ? sanitizeFilename(options.title) : '';
  const timestamp = formatTimestampForFilename();
  const baseName = rawTitle ? `${rawTitle}_${timestamp}` : `CuocHop_${timestamp}`;
  let filePath = path.join(folder, `${baseName}.wav`);

  let counter = 1;
  while (fs.existsSync(filePath)) {
    filePath = path.join(folder, `${baseName}_${counter}.wav`);
    counter += 1;
  }

  const fd = fs.openSync(filePath, 'w');
  const initialHeader = buildWavHeader(0, sampleRate, NUM_CHANNELS, BITS_PER_SAMPLE);
  fs.writeSync(fd, initialHeader, 0, 44, 0);

  activeRecording = {
    fd,
    filePath,
    dataBytes: 0,
    sampleRate,
    startedAt: Date.now(),
    captionOnly: false,
  };

  return { filePath, fileName: path.basename(filePath), captionOnly: false };
});

ipcMain.handle('recorder:chunk', (_event, arrayBuffer) => {
  if (!activeRecording || !arrayBuffer) return { dataBytes: 0 };

  const buf = Buffer.from(arrayBuffer);
  if (!activeRecording.captionOnly && activeRecording.fd !== null) {
    fs.writeSync(activeRecording.fd, buf, 0, buf.length, null);
    activeRecording.dataBytes += buf.length;
  }

  const cfg = loadConfig();
  const shouldTranscribe = activeRecording.captionOnly || cfg.aiEnabled;
  const hasCloudOrLocal =
    cfg.aiMode === 'offline' ||
    cfg.aiMode === 'auto' ||
    (cfg.sttApiKey && cfg.sttApiKey.trim());

  if (shouldTranscribe && hasCloudOrLocal) {
    const mono16k = downsampleStereoTo16kMono(buf, activeRecording.sampleRate);
    if (mono16k.length > 0) {
      const segments = sttSegmenter.feed(mono16k);
      for (const seg of segments) {
        enqueueSttTranscription(seg.samples, seg.startSec, cfg);
      }
    }
  }

  return { dataBytes: activeRecording.dataBytes };
});

ipcMain.handle('recorder:stop', async () => {
  const wasCaptionOnly = Boolean(activeRecording?.captionOnly);
  const saved = finalizeActiveRecording();
  const cfg = loadConfig();

  if (wasCaptionOnly || cfg.aiEnabled) {
    const remaining = sttSegmenter.flush();
    if (remaining) {
      enqueueSttTranscription(remaining.samples, remaining.startSec, cfg);
    }
  }

  await sttWorkerPromise.catch(() => {});
  sttSegmenter.reset();
  return saved;
});

ipcMain.handle('caption:toggle', () => {
  if (captionWindow && !captionWindow.isDestroyed()) {
    return hideCaptionWindow();
  }
  return showCaptionWindow();
});

ipcMain.handle('caption:hide', () => {
  return hideCaptionWindow();
});
