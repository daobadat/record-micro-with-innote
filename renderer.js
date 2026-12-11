const btnRecord = document.getElementById('btnRecord');
const btnPause = document.getElementById('btnPause');
const btnStop = document.getElementById('btnStop');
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

const folderPathEl = document.getElementById('folderPath');
const btnSelectFolder = document.getElementById('btnSelectFolder');
const btnOpenFolder = document.getElementById('btnOpenFolder');
const btnRefreshList = document.getElementById('btnRefreshList');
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

let config = {};
let isRecording = false;
let isPaused = false;
let elapsedMs = 0;
let lastTickAt = 0;
let timerInterval = null;
let meterAnimId = null;
let autoSummarizeTimer = null;
let lastSummarizedLength = 0;
let lastSavedWavPath = '';
let lastMeetingTitle = '';

let audioCtx = null;
let workletNode = null;
let systemStream = null;
let micStream = null;
let systemGainNode = null;
let micGainNode = null;
let systemAnalyser = null;
let micAnalyser = null;
let currentFileName = '';
let recordedBytes = 0;

function formatDuration(ms) {
  const totalSec = Math.floor(ms / 1000);
  const h = String(Math.floor(totalSec / 3600)).padStart(2, '0');
  const m = String(Math.floor((totalSec % 3600) / 60)).padStart(2, '0');
  const s = String(totalSec % 60).padStart(2, '0');
  return `${h}:${m}:${s}`;
}

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function setBadge(state, text) {
  statusBadge.className = `badge badge-${state}`;
  statusBadge.textContent = text;
}

async function loadMicrophones() {
  try {
    // Request brief permission if labels are empty
    const devices = await navigator.mediaDevices.enumerateDevices();
    let audioInputs = devices.filter((d) => d.kind === 'audioinput');

    if (audioInputs.length > 0 && !audioInputs[0].label) {
      try {
        const tempStream = await navigator.mediaDevices.getUserMedia({ audio: true });
        tempStream.getTracks().forEach((t) => t.stop());
        const refreshed = await navigator.mediaDevices.enumerateDevices();
        audioInputs = refreshed.filter((d) => d.kind === 'audioinput');
      } catch {
        // User denied or no mic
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

    audioInputs.forEach((device, idx) => {
      const opt = document.createElement('option');
      opt.value = device.deviceId;
      opt.textContent = device.label || `Microphone ${idx + 1}`;
      micSelect.appendChild(opt);
    });

    if (config.micDeviceId && [...micSelect.options].some((o) => o.value === config.micDeviceId)) {
      micSelect.value = config.micDeviceId;
    }
  } catch (err) {
    console.error('Error loading microphones:', err);
  }
}

async function refreshRecordings() {
  const files = await window.recorderAPI.listRecordings();
  recordingsList.innerHTML = '';

  if (!files || files.length === 0) {
    recordingsList.innerHTML = '<div class="empty-state">Chưa có bản ghi nào trong thư mục.</div>';
    return;
  }

  files.forEach((file) => {
    const item = document.createElement('div');
    item.className = 'recording-item';

    const dateStr = new Date(file.mtimeMs).toLocaleString('vi-VN');
    item.innerHTML = `
      <div class="recording-info">
        <div class="recording-name" title="${file.name}">${file.name}</div>
        <div class="recording-sub">${formatBytes(file.size)} • ${dateStr}</div>
      </div>
      <button class="btn btn-small">Mở vị trí</button>
    `;

    item.querySelector('button').addEventListener('click', () => {
      window.recorderAPI.revealFile(file.path);
    });

    recordingsList.appendChild(item);
  });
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
  const rms = Math.sqrt(sum / data.length);
  return Math.min(100, Math.round(rms * 280));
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
  const stateLabel = isPaused ? 'Đang tạm dừng' : 'Đang ghi';
  liveMeta.textContent = `${stateLabel}: ${currentFileName} (${formatBytes(recordedBytes)})`;
}

function setSttPill(state, text) {
  sttStatusPill.className = `pill pill-${state}`;
  sttStatusPill.textContent = text;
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
    if (text && text.length > lastSummarizedLength + 20) {
      runSummarize(true);
    }
  }, mins * 60 * 1000);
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
    const summary = await window.recorderAPI.summarizeTranscript({ transcript, additional: '' });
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
    const polished = await window.recorderAPI.polishTranscript({ transcript });
    transcriptBox.value = polished;
    aiStatusText.textContent = 'Đã làm mịn lời thoại.';
  } catch (err) {
    aiStatusText.textContent = `Lỗi làm mịn: ${err.message}`;
  } finally {
    btnPolish.disabled = false;
  }
}

async function saveMarkdownFile(wavPathOverride = '') {
  const transcript = transcriptBox.value.trim();
  const summary = summaryBox.value.trim();
  if (!transcript && !summary) {
    aiStatusText.textContent = 'Chưa có lời thoại hoặc tóm tắt để lưu.';
    return null;
  }
  const res = await window.recorderAPI.saveMarkdown({
    wavPath: wavPathOverride || lastSavedWavPath,
    title: meetingTitleInput.value.trim() || lastMeetingTitle,
    transcript,
    summary,
  });
  aiStatusText.textContent = `Đã lưu file: ${res.fileName}`;
  return res;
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

async function startRecording() {
  if (!chkSystem.checked && !chkMic.checked) {
    alert('Vui lòng bật ít nhất một nguồn âm thanh (Âm thanh hệ thống hoặc Microphone).');
    return;
  }

  btnRecord.disabled = true;
  liveMeta.textContent = 'Đang khởi tạo luồng âm thanh...';

  try {
    audioCtx = new AudioContext({ sampleRate: 48000 });
    await audioCtx.audioWorklet.addModule('recorder-worklet.js');

    const mixBus = audioCtx.createGain();
    mixBus.gain.value = 1.0;

    let hasAnySource = false;

    if (chkSystem.checked) {
      systemStream = await navigator.mediaDevices.getDisplayMedia({
        audio: true,
        video: true,
      });

      // Stop video track immediately since we only need system audio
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
      const audioConstraints = micSelect.value
        ? { deviceId: { exact: micSelect.value } }
        : true;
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
      throw new Error('Không lấy được luồng âm thanh nào.');
    }

    const started = await window.recorderAPI.startRecording({
      title: meetingTitleInput.value,
      sampleRate: audioCtx.sampleRate,
    });
    currentFileName = started.fileName;
    lastSavedWavPath = started.filePath;
    lastMeetingTitle = meetingTitleInput.value.trim();
    recordedBytes = 44;
    lastSummarizedLength = 0;

    if (chkAiEnabled.checked) {
      if (config.sttApiKey && config.sttApiKey.trim()) {
        setSttPill('active', 'Đang nghe...');
      } else {
        setSttPill('error', 'Thiếu API Key STT');
      }
    } else {
      setSttPill('muted', 'Đã tắt');
    }

    workletNode = new AudioWorkletNode(audioCtx, 'pcm-recorder-processor');
    workletNode.port.onmessage = async (event) => {
      if (event.data && event.data.pcm) {
        const res = await window.recorderAPI.sendChunk(event.data.pcm);
        recordedBytes = (res?.dataBytes || 0) + 44;
        updateLiveMeta();
      }
    };

    // Connect mix -> worklet (do not connect to destination to avoid echo)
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
    setBadge('recording', 'Đang ghi âm');
    updateLiveMeta();

    btnPause.disabled = false;
    btnPause.textContent = 'Tạm dừng';
    btnStop.disabled = false;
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
    console.error('Failed to start recording:', err);
    cleanupStreams();
    isRecording = false;
    btnRecord.disabled = false;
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
    setBadge('recording', 'Đang ghi âm');
    btnPause.textContent = 'Tạm dừng';
  }
  updateLiveMeta();
}

async function stopRecording() {
  if (!isRecording) return;

  btnPause.disabled = true;
  btnStop.disabled = true;
  isRecording = false;
  isPaused = false;

  if (workletNode) {
    workletNode.port.postMessage({ flush: true });
    await new Promise((r) => setTimeout(r, 120));
  }

  cleanupStreams();
  const saved = await window.recorderAPI.stopRecording();

  setBadge('idle', 'Sẵn sàng');
  setSttPill('muted', 'Tắt / Chờ');
  btnRecord.disabled = false;
  chkSystem.disabled = false;
  chkMic.disabled = false;
  micSelect.disabled = false;
  meetingTitleInput.value = '';

  if (saved) {
    lastSavedWavPath = saved.filePath;
    liveMeta.textContent = `Đã lưu: ${saved.fileName} (${formatBytes(saved.totalBytes)})`;
    if (transcriptBox.value.trim() || summaryBox.value.trim()) {
      await saveMarkdownFile(saved.filePath);
    }
  } else {
    liveMeta.textContent = 'Đã dừng ghi âm';
  }

  await refreshRecordings();
}

async function init() {
  config = await window.recorderAPI.getConfig();
  folderPathEl.textContent = config.saveFolder;
  folderPathEl.title = config.saveFolder;

  chkSystem.checked = config.includeSystemAudio !== false;
  chkMic.checked = config.includeMic !== false;

  const sysPercent = Math.round((config.systemGain ?? 1) * 100);
  const micPercent = Math.round((config.micGain ?? 1) * 100);
  systemGainInput.value = sysPercent;
  micGainInput.value = micPercent;
  systemGainVal.textContent = `${sysPercent}%`;
  micGainVal.textContent = `${micPercent}%`;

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

  await loadMicrophones();
  await refreshRecordings();

  btnRecord.addEventListener('click', startRecording);
  btnPause.addEventListener('click', togglePause);
  btnStop.addEventListener('click', stopRecording);

  btnSelectFolder.addEventListener('click', async () => {
    const selected = await window.recorderAPI.selectFolder();
    if (selected) {
      folderPathEl.textContent = selected;
      folderPathEl.title = selected;
      await refreshRecordings();
    }
  });

  btnOpenFolder.addEventListener('click', () => {
    window.recorderAPI.openFolder(folderPathEl.textContent);
  });

  btnRefreshList.addEventListener('click', refreshRecordings);

  chkSystem.addEventListener('change', () => {
    window.recorderAPI.setConfig({ includeSystemAudio: chkSystem.checked });
  });

  chkMic.addEventListener('change', () => {
    window.recorderAPI.setConfig({ includeMic: chkMic.checked });
  });

  micSelect.addEventListener('change', () => {
    window.recorderAPI.setConfig({ micDeviceId: micSelect.value });
  });

  systemGainInput.addEventListener('input', () => {
    const pct = Number(systemGainInput.value);
    systemGainVal.textContent = `${pct}%`;
    if (systemGainNode) systemGainNode.gain.value = pct / 100;
    window.recorderAPI.setConfig({ systemGain: pct / 100 });
  });

  micGainInput.addEventListener('input', () => {
    const pct = Number(micGainInput.value);
    micGainVal.textContent = `${pct}%`;
    if (micGainNode) micGainNode.gain.value = pct / 100;
    window.recorderAPI.setConfig({ micGain: pct / 100 });
  });

  // AI & Settings handlers
  btnToggleSettings.addEventListener('click', () => {
    aiSettingsCard.classList.toggle('hidden');
  });
  btnCaptionWindow.addEventListener('click', async () => {
    await window.recorderAPI.toggleCaptionWindow();
  });
  window.recorderAPI.onCaptionVisibility((visible) => {
    btnCaptionWindow.classList.toggle('btn-caption-on', Boolean(visible));
    btnCaptionWindow.textContent = visible ? 'Đang bật phụ đề' : 'Phụ đề nổi';
  });
  btnCloseSettings.addEventListener('click', () => {
    aiSettingsCard.classList.add('hidden');
  });

  const updateAiConfig = async (partial) => {
    config = await window.recorderAPI.setConfig(partial);
  };

  chkAiEnabled.addEventListener('change', () => updateAiConfig({ aiEnabled: chkAiEnabled.checked }));
  chkTranslateEnabled.addEventListener('change', () =>
    updateAiConfig({ translateEnabled: chkTranslateEnabled.checked })
  );
  translateTargetLang.addEventListener('change', () =>
    updateAiConfig({ translateTargetLang: translateTargetLang.value })
  );
  chkCaptionShowOriginal.addEventListener('change', () =>
    updateAiConfig({ captionShowOriginal: chkCaptionShowOriginal.checked })
  );
  sttProvider.addEventListener('change', () => {
    const defaultStt = sttProvider.value === 'openai' ? 'whisper-1' : 'whisper-large-v3-turbo';
    sttModel.value = defaultStt;
    updateAiConfig({ sttProvider: sttProvider.value, sttModel: defaultStt });
  });
  sttApiKey.addEventListener('input', () => updateAiConfig({ sttApiKey: sttApiKey.value }));
  sttModel.addEventListener('input', () => updateAiConfig({ sttModel: sttModel.value }));
  sttLanguage.addEventListener('change', () => updateAiConfig({ sttLanguage: sttLanguage.value }));
  sttBaseUrl.addEventListener('input', () => updateAiConfig({ sttBaseUrl: sttBaseUrl.value }));

  llmProvider.addEventListener('change', () => {
    const defaults = {
      gemini: 'gemini-2.5-flash',
      groq: 'llama-3.3-70b-versatile',
      openai: 'gpt-4o-mini',
      deepseek: 'deepseek-chat',
      'openai-compatible': '',
    };
    const nextModel = defaults[llmProvider.value] ?? '';
    llmModel.value = nextModel;
    updateAiConfig({ llmProvider: llmProvider.value, llmModel: nextModel });
  });
  llmApiKey.addEventListener('input', () => updateAiConfig({ llmApiKey: llmApiKey.value }));
  llmModel.addEventListener('input', () => updateAiConfig({ llmModel: llmModel.value }));
  llmBaseUrl.addEventListener('input', () => updateAiConfig({ llmBaseUrl: llmBaseUrl.value }));
  summaryStyle.addEventListener('change', () => updateAiConfig({ summaryStyle: summaryStyle.value }));
  autoSummarizeMinutes.addEventListener('change', async () => {
    await updateAiConfig({ autoSummarizeMinutes: Number(autoSummarizeMinutes.value) || 0 });
    if (isRecording) startAutoSummarizeTimer();
  });

  btnSummarize.addEventListener('click', () => runSummarize(false));
  btnPolish.addEventListener('click', runPolish);
  btnSaveMd.addEventListener('click', () => saveMarkdownFile());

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

  window.recorderAPI.onTranscriptSegment(({ timestamp, text, translated }) => {
    let block = `[${timestamp}] ${text}`;
    if (translated && translated.trim()) {
      block += `\n  ↳ Dịch: ${translated.trim()}`;
    }
    transcriptBox.value = transcriptBox.value
      ? `${transcriptBox.value.trimEnd()}\n${block}`
      : block;
    transcriptBox.scrollTop = transcriptBox.scrollHeight;
  });

  window.recorderAPI.onSttStatus(({ state, message }) => {
    if (!isRecording) return;
    if (state === 'transcribing') {
      setSttPill('active', 'Đang chép lời...');
    } else if (state === 'error') {
      setSttPill('error', 'Lỗi STT');
      aiStatusText.textContent = message || 'Lỗi chép lời';
    } else {
      setSttPill('active', 'Đang nghe...');
    }
  });
}

init();
