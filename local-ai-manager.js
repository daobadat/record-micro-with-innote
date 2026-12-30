const path = require('path');
const fs = require('fs');
const { spawn, execFileSync } = require('child_process');

const WHISPER_PORT = 8178;
const LLAMA_PORT = 8179;

let whisperProc = null;
let llamaProc = null;
let serverStartPromise = null;
let activeDir = '';
let whisperSupportsVadCache = null;

function getDefaultLocalAiDir() {
  return path.join(__dirname, 'local-ai');
}

function findFirstFile(dir, predicate) {
  if (!dir || !fs.existsSync(dir)) return '';
  try {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isFile() && predicate(entry.name)) {
        return path.join(dir, entry.name);
      }
    }
  } catch {
    // ignore
  }
  return '';
}

function checkLocalAssets(customDir) {
  const baseDir = (customDir || '').trim() || getDefaultLocalAiDir();
  const binDir = path.join(baseDir, 'bin');
  const modelsDir = path.join(baseDir, 'models');

  const whisperServer = fs.existsSync(path.join(binDir, 'whisper-server.exe'))
    ? path.join(binDir, 'whisper-server.exe')
    : '';
  const llamaServer = fs.existsSync(path.join(binDir, 'llama-server.exe'))
    ? path.join(binDir, 'llama-server.exe')
    : '';

  const whisperModel = findFirstFile(
    modelsDir,
    (name) => /\.bin$/i.test(name) && !/silero/i.test(name)
  );
  const llmModel = findFirstFile(modelsDir, (name) => /\.gguf$/i.test(name));

  let vadModel = findFirstFile(modelsDir, (name) => /silero.*\.bin$/i.test(name));
  if (!vadModel) {
    const bundledVad = path.join(
      __dirname,
      'innote',
      'src-tauri',
      'resources',
      'ggml-silero-v5.1.2.bin'
    );
    if (fs.existsSync(bundledVad)) vadModel = bundledVad;
  }

  const missing = [];
  if (!whisperServer) missing.push('bin/whisper-server.exe');
  if (!llamaServer) missing.push('bin/llama-server.exe');
  if (!whisperModel) missing.push('models/ggml-*.bin (Whisper model)');
  if (!llmModel) missing.push('models/*.gguf (Model dịch)');
  if (!vadModel) missing.push('models/ggml-silero-v5.1.2.bin (VAD model)');

  return {
    ready: missing.length === 0,
    dir: baseDir,
    missing,
    found: {
      whisperServer,
      llamaServer,
      whisperModel,
      llmModel,
      vadModel,
    },
  };
}

function checkWhisperSupportsVad(whisperExe) {
  if (whisperSupportsVadCache !== null) return whisperSupportsVadCache;
  try {
    const help = execFileSync(whisperExe, ['--help'], {
      encoding: 'utf8',
      timeout: 3000,
      windowsHide: true,
    });
    whisperSupportsVadCache = /--vad-model|-vm\b/.test(help);
  } catch (err) {
    const out = `${err?.stdout || ''}${err?.stderr || ''}`;
    whisperSupportsVadCache = /--vad-model|-vm\b/.test(out);
  }
  return whisperSupportsVadCache;
}

async function waitForHttpReady(url, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const controller = new AbortController();
      const t = setTimeout(() => controller.abort(), 800);
      const res = await fetch(url, { signal: controller.signal });
      clearTimeout(t);
      if (res.status < 500) return true;
    } catch {
      // still starting
    }
    await new Promise((r) => setTimeout(r, 350));
  }
  return false;
}

async function ensureLocalServersRunning(customDir) {
  const assets = checkLocalAssets(customDir);
  if (!assets.ready) {
    throw new Error(`Thiếu file AI Offline: ${assets.missing.join(', ')}`);
  }

  if (
    activeDir === assets.dir &&
    whisperProc &&
    !whisperProc.killed &&
    llamaProc &&
    !llamaProc.killed
  ) {
    return {
      whisperUrl: `http://127.0.0.1:${WHISPER_PORT}/inference`,
      llamaUrl: `http://127.0.0.1:${LLAMA_PORT}/v1/chat/completions`,
    };
  }

  if (serverStartPromise) {
    return serverStartPromise;
  }

  serverStartPromise = (async () => {
    stopLocalServers();
    activeDir = assets.dir;

    const whisperArgs = [
      '-m',
      assets.found.whisperModel,
      '--host',
      '127.0.0.1',
      '--port',
      String(WHISPER_PORT),
    ];
    if (assets.found.vadModel && checkWhisperSupportsVad(assets.found.whisperServer)) {
      whisperArgs.push('--vad', '--vad-model', assets.found.vadModel);
    }

    whisperProc = spawn(assets.found.whisperServer, whisperArgs, {
      cwd: path.dirname(assets.found.whisperServer),
      windowsHide: true,
      stdio: 'ignore',
    });
    whisperProc.on('exit', () => {
      whisperProc = null;
    });

    const llamaArgs = [
      '-m',
      assets.found.llmModel,
      '--host',
      '127.0.0.1',
      '--port',
      String(LLAMA_PORT),
      '-c',
      '2048',
      '-ngl',
      '99',
    ];
    llamaProc = spawn(assets.found.llamaServer, llamaArgs, {
      cwd: path.dirname(assets.found.llamaServer),
      windowsHide: true,
      stdio: 'ignore',
    });
    llamaProc.on('exit', () => {
      llamaProc = null;
    });

    const [wOk, lOk] = await Promise.all([
      waitForHttpReady(`http://127.0.0.1:${WHISPER_PORT}/`),
      waitForHttpReady(`http://127.0.0.1:${LLAMA_PORT}/health`),
    ]);

    if (!wOk) throw new Error('whisper-server.exe không phản hồi trên cổng 8178');
    if (!lOk) throw new Error('llama-server.exe không phản hồi trên cổng 8179');

    return {
      whisperUrl: `http://127.0.0.1:${WHISPER_PORT}/inference`,
      llamaUrl: `http://127.0.0.1:${LLAMA_PORT}/v1/chat/completions`,
    };
  })();

  try {
    return await serverStartPromise;
  } finally {
    serverStartPromise = null;
  }
}

function stopLocalServers() {
  if (whisperProc && !whisperProc.killed) {
    try {
      whisperProc.kill();
    } catch {
      // ignore
    }
  }
  whisperProc = null;

  if (llamaProc && !llamaProc.killed) {
    try {
      llamaProc.kill();
    } catch {
      // ignore
    }
  }
  llamaProc = null;
  activeDir = '';
}

module.exports = {
  WHISPER_PORT,
  LLAMA_PORT,
  getDefaultLocalAiDir,
  checkLocalAssets,
  ensureLocalServersRunning,
  stopLocalServers,
};
