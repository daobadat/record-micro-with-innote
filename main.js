const { app, BrowserWindow, ipcMain, dialog, shell, session, desktopCapturer } = require('electron');
const path = require('path');
const fs = require('fs');
const {
  TARGET_SAMPLE_RATE,
  downsampleStereoTo16kMono,
  transcribeChunk,
  summarizeTranscript,
  polishTranscript,
  translateText,
} = require('./ai-service');

const DEFAULT_SAMPLE_RATE = 48000;
const NUM_CHANNELS = 2;
const BITS_PER_SAMPLE = 16;
const STT_CHUNK_SECONDS = 5;
const STT_CHUNK_SAMPLES = TARGET_SAMPLE_RATE * STT_CHUNK_SECONDS;

let mainWindow = null;
let captionWindow = null;
let activeRecording = null;
let sttSampleQueue = [];
let sttSampleCount = 0;
let sttWorkerPromise = Promise.resolve();
let sttElapsedOffsetSec = 0;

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
  buffer.writeUInt32LE(16, 16); // PCM chunk size
  buffer.writeUInt16LE(1, 20); // AudioFormat = 1 (PCM)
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

  const { fd, filePath, dataBytes, sampleRate, startedAt } = activeRecording;
  activeRecording = null;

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
    title: 'Meeting Audio Recorder + Innote AI',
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
    captionWindow.show();
    sendToRenderer('caption:visibility', true);
    return true;
  }

  captionWindow = new BrowserWindow({
    width: 680,
    height: 170,
    minWidth: 340,
    minHeight: 110,
    alwaysOnTop: true,
    frame: false,
    transparent: true,
    resizable: true,
    hasShadow: false,
    skipTaskbar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  captionWindow.setAlwaysOnTop(true, 'floating');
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
  // Enable system audio loopback capture via getDisplayMedia without picker UI
  session.defaultSession.setDisplayMediaRequestHandler(async (request, callback) => {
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
  if (process.platform !== 'darwin') {
    app.quit();
  }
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

ipcMain.handle('recordings:list', () => {
  const { saveFolder } = loadConfig();
  try {
    ensureFolderExists(saveFolder);
    const entries = fs.readdirSync(saveFolder, { withFileTypes: true });
    const files = entries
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

    return files;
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

function enqueueSttTranscription(samples, startSec, cfg) {
  sttWorkerPromise = sttWorkerPromise
    .then(async () => {
      sendToRenderer('ai:stt-status', { state: 'transcribing' });
      const text = await transcribeChunk(samples, cfg);
      if (text) {
        const timestamp = formatMmSs(startSec);
        const canTranslate = Boolean(
          cfg.translateEnabled && cfg.llmApiKey && cfg.llmApiKey.trim()
        );

        // Show original immediately in floating caption window while translating
        sendToCaption('caption:update', {
          timestamp,
          original: text,
          translated: '',
          translating: canTranslate,
          showOriginal: cfg.captionShowOriginal !== false,
          targetLang: cfg.translateTargetLang || 'vi',
        });

        let translated = '';
        if (canTranslate) {
          try {
            translated = await translateText(text, cfg);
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
          targetLang: cfg.translateTargetLang || 'vi',
        });

        sendToRenderer('ai:transcript-segment', {
          timestamp,
          startSec,
          text,
          translated,
        });
      }
      sendToRenderer('ai:stt-status', { state: 'idle' });
    })
    .catch((err) => {
      sendToRenderer('ai:stt-status', { state: 'error', message: err.message });
    });
}

ipcMain.handle('recorder:start', (_event, options = {}) => {
  if (activeRecording) {
    finalizeActiveRecording();
  }

  sttSampleQueue = [];
  sttSampleCount = 0;
  sttElapsedOffsetSec = 0;
  sttWorkerPromise = Promise.resolve();

  const cfg = loadConfig();
  const folder = ensureFolderExists(cfg.saveFolder);
  const sampleRate = Number(options.sampleRate) || DEFAULT_SAMPLE_RATE;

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
  };

  return { filePath, fileName: path.basename(filePath) };
});

ipcMain.handle('recorder:chunk', (_event, arrayBuffer) => {
  if (!activeRecording || !arrayBuffer) return { dataBytes: 0 };

  const buf = Buffer.from(arrayBuffer);
  fs.writeSync(activeRecording.fd, buf, 0, buf.length, null);
  activeRecording.dataBytes += buf.length;

  const cfg = loadConfig();
  if (cfg.aiEnabled && cfg.sttApiKey && cfg.sttApiKey.trim()) {
    const mono16k = downsampleStereoTo16kMono(buf, activeRecording.sampleRate);
    if (mono16k.length > 0) {
      sttSampleQueue.push(mono16k);
      sttSampleCount += mono16k.length;

      while (sttSampleCount >= STT_CHUNK_SAMPLES) {
        const chunk = drainSttSamples(STT_CHUNK_SAMPLES);
        const startSec = sttElapsedOffsetSec;
        sttElapsedOffsetSec += chunk.length / TARGET_SAMPLE_RATE;
        enqueueSttTranscription(chunk, startSec, cfg);
      }
    }
  }

  return { dataBytes: activeRecording.dataBytes };
});

ipcMain.handle('recorder:stop', async () => {
  const saved = finalizeActiveRecording();
  const cfg = loadConfig();

  if (cfg.aiEnabled && cfg.sttApiKey && cfg.sttApiKey.trim() && sttSampleCount > 0) {
    const remaining = drainSttSamples();
    const startSec = sttElapsedOffsetSec;
    sttElapsedOffsetSec += remaining.length / TARGET_SAMPLE_RATE;
    enqueueSttTranscription(remaining, startSec, cfg);
  }

  await sttWorkerPromise.catch(() => {});
  sttSampleQueue = [];
  sttSampleCount = 0;
  return saved;
});

ipcMain.handle('ai:summarize', async (_event, { transcript, additional }) => {
  const cfg = loadConfig();
  return summarizeTranscript(transcript, cfg, additional);
});

ipcMain.handle('ai:polish', async (_event, { transcript }) => {
  const cfg = loadConfig();
  return polishTranscript(transcript, cfg);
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

ipcMain.handle('ai:save-markdown', async (_event, { wavPath, title, transcript, summary }) => {
  const cfg = loadConfig();
  const folder = ensureFolderExists(cfg.saveFolder);
  let mdPath;
  if (wavPath) {
    const parsed = path.parse(wavPath);
    mdPath = path.join(parsed.dir, `${parsed.name}.md`);
  } else {
    const base = title ? sanitizeFilename(title) : `CuocHop_${formatTimestampForFilename()}`;
    mdPath = path.join(folder, `${base}.md`);
  }

  const lines = [];
  lines.push(`# ${title && title.trim() ? title.trim() : 'Ghi chú cuộc họp'}`);
  lines.push(`- Ngày tạo: ${new Date().toLocaleString('vi-VN')}`);
  if (wavPath) lines.push(`- File ghi âm: ${path.basename(wavPath)}`);
  lines.push('');

  if (summary && summary.trim()) {
    lines.push('## Tóm tắt AI');
    lines.push('');
    lines.push(summary.trim());
    lines.push('');
  }

  if (transcript && transcript.trim()) {
    lines.push('## Bản chép lời');
    lines.push('');
    lines.push(transcript.trim());
    lines.push('');
  }

  fs.writeFileSync(mdPath, lines.join('\n'), 'utf8');
  return { filePath: mdPath, fileName: path.basename(mdPath) };
});
