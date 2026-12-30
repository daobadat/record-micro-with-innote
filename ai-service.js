const { ensureLocalServersRunning, checkLocalAssets } = require('./local-ai-manager');

const TARGET_SAMPLE_RATE = 16000;
const SILENCE_RMS_THRESHOLD = 0.008;

const LANG_NAMES = {
  vi: 'Tiếng Việt',
  en: 'English',
  ko: 'tiếng Hàn (Korean)',
  zh: 'tiếng Trung (Chinese)',
  ja: 'tiếng Nhật (Japanese)',
};

const PUNCTUATION_ONLY_RE = /^[\s.,!?…\-–—'"()[\]]+$/;
const ANNOTATION_RE = /[(（\[【][^)）\]】]*[)）\]】]|♪/g;
const CLOCK_RE = /^\d{1,2}(:\d{2}){1,2}[.。]?$/;

const NO_SPEECH_MARKERS = [
  '没有说话', '无语音', '没有语音', '没有人声', '无人声', '没有人说话', '无人说话',
  'no speech', 'no spoken', 'no one is speaking', 'nobody is speaking', 'no audible speech', 'no dialogue',
  'không có tiếng nói', 'không có giọng nói', 'không có lời thoại',
  '音声がありません', '発話がありません', '話し声はありません', '음성이 없습니다', '말소리가 없습니다',
];

const HALLUCINATION_PHRASES = [
  'ghiền mì gõ',
  'subscribe cho kênh',
  'đăng ký kênh',
  'bỏ lỡ những video',
  'bỏ lỡ video',
  'cảm ơn các bạn đã theo dõi',
  'cảm ơn các bạn đã xem',
  'cảm ơn đã theo dõi',
  'cảm ơn đã xem video',
  'hẹn gặp lại các bạn',
  'hãy nhấn chuông',
  'like và subscribe',
  'like và share',
  'thank you for watching',
  'thanks for watching',
  'please subscribe',
  'like and subscribe',
  'subscribe to my channel',
  'don\'t forget to subscribe',
  'subtitles by',
  'amara.org',
  'captioned by',
  'translated by',
];

const FILLERS = [
  '嗯', '啊', '呃', '额', '哦', '噢', '喔', '唔', '哈', '诶', '欸', '哎', '喂', '嘿', '哼',
  'uh', 'uhm', 'um', 'umm', 'hmm', 'hm', 'mm', 'mhm', 'ah', 'oh', 'eh', 'er', 'erm', 'huh',
  'à', 'ừm', 'ờ', 'ơ', 'haizz',
  'え', 'えー', 'あ', 'あー', 'う', 'うー', 'うん', 'うーん', 'ん', 'えっと', 'ええと', 'あの',
  '음', '어', '아', '응', '흠', '으',
];

function isCjkChar(ch) {
  const code = ch.codePointAt(0) || 0;
  return (
    (code >= 0x3040 && code <= 0x30ff) ||
    (code >= 0x3400 && code <= 0x4dbf) ||
    (code >= 0x4e00 && code <= 0x9fff) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0xac00 && code <= 0xd7af)
  );
}

function isFillerWord(raw) {
  let w = '';
  for (const c of raw) {
    if (w.length < 2 || w[w.length - 1] !== c || w[w.length - 2] !== c) {
      w += c;
    }
  }
  if (!w) return true;
  const ok = new Array(w.length + 1).fill(false);
  ok[0] = true;
  for (let i = 1; i <= w.length; i++) {
    for (const f of FILLERS) {
      if (f.length <= i && ok[i - f.length] && w.slice(i - f.length, i) === f) {
        ok[i] = true;
        break;
      }
    }
  }
  return ok[w.length];
}

function isNoise(original, seconds = 0) {
  const raw = (original || '').trim();
  if (!raw) return true;

  const text = raw.toLowerCase().replace(ANNOTATION_RE, ' ');
  if (NO_SPEECH_MARKERS.some((m) => text.includes(m))) return true;
  if (HALLUCINATION_PHRASES.some((p) => text.includes(p))) return true;
  if (CLOCK_RE.test(text.trim())) return true;

  const words = [];
  let word = '';
  for (const c of text) {
    if (/[\p{L}\p{N}]/u.test(c)) {
      word += c;
    } else if (word) {
      words.push(word);
      word = '';
    }
  }
  if (word) words.push(word);

  if (words.length === 0 || words.every(isFillerWord)) return true;

  const units = [];
  for (const w of words) {
    if ([...w].some(isCjkChar)) {
      for (const ch of w) units.push(ch);
    } else {
      units.push(w);
    }
  }

  const n = units.length;
  for (let p = 1; p <= 4; p++) {
    if (n >= 6 * p) {
      let repeated = true;
      for (let i = p; i < n; i++) {
        if (units[i] !== units[i - p]) {
          repeated = false;
          break;
        }
      }
      if (repeated) return true;
    }
  }

  if (seconds > 0 && n > Math.max(12, 12 * seconds)) return true;
  return false;
}

function isEmptyOrNoise(text) {
  const clean = (text || '').trim();
  return !clean || clean.length < 2 || PUNCTUATION_ONLY_RE.test(clean);
}

function detectTextLanguage(text) {
  const s = (text || '').trim();
  if (!s) return 'unknown';
  if (/[\uAC00-\uD7AF\u1100-\u11FF]/.test(s)) return 'ko';
  if (/[\u3040-\u30FF]/.test(s)) return 'ja';
  if (/[\u4E00-\u9FFF]/.test(s)) return 'zh';
  if (/[àáảãạăằắẳẵặâầấẩẫậđèéẻẽẹêềếểễệìíỉĩịòóỏõọôồốổỗộơờớởỡợùúủũụưừứửữựỳýỷỹỵ]/i.test(s)) {
    return 'vi';
  }
  return 'en';
}

function downsampleStereoTo16kMono(pcmBuffer, inputSampleRate = 48000) {
  const view = new Int16Array(
    pcmBuffer.buffer,
    pcmBuffer.byteOffset,
    Math.floor(pcmBuffer.byteLength / 2)
  );
  const totalFrames = Math.floor(view.length / 2);
  if (totalFrames === 0) return new Int16Array(0);

  const step = Math.max(1, inputSampleRate / TARGET_SAMPLE_RATE);
  const outLength = Math.floor(totalFrames / step);
  const out = new Int16Array(outLength);

  for (let i = 0; i < outLength; i++) {
    const srcIdx = Math.floor(i * step) * 2;
    const l = view[srcIdx] || 0;
    const r = view[srcIdx + 1] || 0;
    out[i] = Math.round((l + r) / 2);
  }
  return out;
}

function computeRms(int16Samples) {
  if (!int16Samples || int16Samples.length === 0) return 0;
  let sum = 0;
  for (let i = 0; i < int16Samples.length; i++) {
    const norm = int16Samples[i] / 32768;
    sum += norm * norm;
  }
  return Math.sqrt(sum / int16Samples.length);
}

function buildMono16kWavBuffer(int16Samples) {
  const dataBytes = int16Samples.length * 2;
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + dataBytes, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(TARGET_SAMPLE_RATE, 24);
  header.writeUInt32LE(TARGET_SAMPLE_RATE * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(dataBytes, 40);

  const pcmBuf = Buffer.from(
    int16Samples.buffer,
    int16Samples.byteOffset,
    int16Samples.byteLength
  );
  return Buffer.concat([header, pcmBuf]);
}

function formatHttpError(code, rawText) {
  let hint = 'nhà cung cấp chưa xử lý được yêu cầu';
  if (code === 401) hint = 'API key không đúng hoặc đã hết hạn';
  else if (code === 403) hint = 'API key không có quyền dùng model này';
  else if (code === 402 || code === 429) hint = 'hết hạn mức hoặc vượt tốc độ gọi API';
  else if (code === 404) hint = 'model hoặc endpoint không tồn tại';
  else if (code === 400) hint = 'cấu hình hoặc dữ liệu gửi lên không hợp lệ';

  let detail = '';
  try {
    const parsed = JSON.parse(rawText);
    detail = parsed?.error?.message || '';
  } catch {
    // ignore non-json error body
  }
  return detail ? `AI ${code}: ${hint} (${detail})` : `AI ${code}: ${hint}`;
}

function resolveSttEndpoint(provider, baseUrl) {
  const cleanBase = (baseUrl || '').trim().replace(/\/+$/, '');
  if (cleanBase) {
    return cleanBase.endsWith('/audio/transcriptions')
      ? cleanBase
      : `${cleanBase}/audio/transcriptions`;
  }
  if (provider === 'openai') {
    return 'https://api.openai.com/v1/audio/transcriptions';
  }
  return 'https://api.groq.com/openai/v1/audio/transcriptions';
}

function extractValidWhisperText(data, seconds = 0) {
  if (Array.isArray(data?.segments) && data.segments.length > 0) {
    const kept = data.segments
      .filter((seg) => {
        const noSpeech = typeof seg.no_speech_prob === 'number' ? seg.no_speech_prob : 0;
        const avgLog = typeof seg.avg_logprob === 'number' ? seg.avg_logprob : 0;
        const compRatio = typeof seg.compression_ratio === 'number' ? seg.compression_ratio : 1;
        const segDur =
          typeof seg.start === 'number' && typeof seg.end === 'number' && seg.end > seg.start
            ? seg.end - seg.start
            : seconds;
        return (
          noSpeech < 0.6 &&
          avgLog > -1.0 &&
          compRatio < 2.4 &&
          !isEmptyOrNoise(seg.text) &&
          !isNoise(seg.text, segDur)
        );
      })
      .map((seg) => seg.text.trim());
    const joined = kept.join(' ').trim();
    return isEmptyOrNoise(joined) || isNoise(joined, seconds) ? '' : joined;
  }
  const text = (data?.text || '').trim();
  return isEmptyOrNoise(text) || isNoise(text, seconds) ? '' : text;
}

async function fetchWithTimeout(url, options, timeoutMs = 8000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function transcribeCloud(wavBuffer, cfg, previousPrompt = '', seconds = 0) {
  if (!cfg.sttApiKey || !cfg.sttApiKey.trim()) {
    throw new Error('Chưa nhập API key cho Speech-to-Text');
  }
  const endpoint = resolveSttEndpoint(cfg.sttProvider, cfg.sttBaseUrl);
  const model =
    (cfg.sttModel || '').trim() ||
    (cfg.sttProvider === 'openai' ? 'whisper-1' : 'whisper-large-v3-turbo');

  const form = new FormData();
  form.append('file', new Blob([wavBuffer], { type: 'audio/wav' }), 'chunk.wav');
  form.append('model', model);
  form.append('response_format', 'verbose_json');
  form.append('temperature', '0');

  if (previousPrompt && previousPrompt.trim() && !isNoise(previousPrompt)) {
    form.append('prompt', previousPrompt.trim().slice(-140));
  }

  const lang = (cfg.sttLanguage || 'vi').trim();
  if (lang && lang !== 'auto' && lang !== 'multi') {
    form.append('language', lang);
  }

  const res = await fetchWithTimeout(
    endpoint,
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${cfg.sttApiKey.trim()}` },
      body: form,
    },
    10000
  );

  const rawText = await res.text();
  if (!res.ok) {
    throw new Error(formatHttpError(res.status, rawText));
  }
  const data = JSON.parse(rawText);
  const text = extractValidWhisperText(data, seconds);
  const detectedLang = text ? data?.language || detectTextLanguage(text) : '';
  return { text, detectedLang, engine: 'cloud' };
}

async function transcribeLocal(wavBuffer, cfg, previousPrompt = '', seconds = 0) {
  const { whisperUrl } = await ensureLocalServersRunning(cfg.localAiDir);
  const form = new FormData();
  form.append('file', new Blob([wavBuffer], { type: 'audio/wav' }), 'chunk.wav');
  form.append('response_format', 'verbose_json');
  form.append('temperature', '0.0');

  const lang = (cfg.sttLanguage || 'vi').trim();
  if (lang && lang !== 'auto' && lang !== 'multi') {
    form.append('language', lang);
  } else {
    form.append('language', 'auto');
  }
  if (previousPrompt && previousPrompt.trim() && !isNoise(previousPrompt)) {
    form.append('prompt', previousPrompt.trim().slice(-140));
  }

  const res = await fetch(whisperUrl, { method: 'POST', body: form });
  const rawText = await res.text();
  if (!res.ok) {
    throw new Error(`Whisper Local ${res.status}: ${rawText.slice(0, 120)}`);
  }
  const data = JSON.parse(rawText);
  const text = extractValidWhisperText(data, seconds);
  const detectedLang = text ? data?.language || detectTextLanguage(text) : '';
  return { text, detectedLang, engine: 'local' };
}

async function transcribeChunk(int16Samples, cfg, previousPrompt = '', isOnline = true) {
  if (!int16Samples || int16Samples.length < TARGET_SAMPLE_RATE * 0.2) {
    return { text: '', detectedLang: '', engine: '' };
  }
  if (computeRms(int16Samples) < SILENCE_RMS_THRESHOLD) {
    return { text: '', detectedLang: '', engine: '' };
  }

  const seconds = int16Samples.length / TARGET_SAMPLE_RATE;
  const wavBuffer = buildMono16kWavBuffer(int16Samples);
  const mode = cfg.aiMode || 'auto';

  if (mode === 'offline') {
    return transcribeLocal(wavBuffer, cfg, previousPrompt, seconds);
  }
  if (mode === 'cloud') {
    return transcribeCloud(wavBuffer, cfg, previousPrompt, seconds);
  }

  // mode === 'auto': if offline or no cloud key, switch straight to local with zero timeout wait
  const hasCloudKey = Boolean(cfg.sttApiKey && cfg.sttApiKey.trim());
  if (!isOnline || !hasCloudKey) {
    return transcribeLocal(wavBuffer, cfg, previousPrompt, seconds);
  }

  try {
    return await transcribeCloud(wavBuffer, cfg, previousPrompt, seconds);
  } catch (cloudErr) {
    if (checkLocalAssets(cfg.localAiDir).ready) {
      return transcribeLocal(wavBuffer, cfg, previousPrompt, seconds);
    }
    throw cloudErr;
  }
}

function defaultLlmModel(provider) {
  switch (provider) {
    case 'gemini':
      return 'gemini-2.5-flash';
    case 'openai':
      return 'gpt-4o-mini';
    case 'deepseek':
      return 'deepseek-chat';
    case 'groq':
      return 'llama-3.3-70b-versatile';
    default:
      return '';
  }
}

function resolveChatEndpoint(provider, baseUrl) {
  const clean = (baseUrl || '').trim().replace(/\/+$/, '');
  if (clean) {
    return clean.endsWith('/chat/completions') ? clean : `${clean}/chat/completions`;
  }
  switch (provider) {
    case 'openai':
      return 'https://api.openai.com/v1/chat/completions';
    case 'deepseek':
      return 'https://api.deepseek.com/chat/completions';
    case 'groq':
      return 'https://api.groq.com/openai/v1/chat/completions';
    default:
      throw new Error('Cần nhập Base URL cho OpenAI-compatible');
  }
}

async function callCloudLlm(systemPrompt, userPrompt, cfg) {
  const provider = (cfg.llmProvider || 'gemini').trim().toLowerCase();
  const apiKey = (cfg.llmApiKey || '').trim();
  if (!apiKey) {
    throw new Error('Chưa nhập API key cho AI Dịch');
  }
  const model = (cfg.llmModel || '').trim() || defaultLlmModel(provider);
  if (!model) {
    throw new Error('Chưa nhập tên model AI');
  }

  if (provider === 'gemini') {
    const cleanModel = model.replace(/^models\//, '');
    const base =
      (cfg.llmBaseUrl || '').trim().replace(/\/+$/, '') ||
      'https://generativelanguage.googleapis.com/v1beta';
    const url = `${base}/models/${encodeURIComponent(cleanModel)}:generateContent?key=${encodeURIComponent(apiKey)}`;

    const res = await fetchWithTimeout(
      url,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          system_instruction: { parts: [{ text: systemPrompt }] },
          contents: [{ role: 'user', parts: [{ text: userPrompt }] }],
          generationConfig: { temperature: 0.1, maxOutputTokens: 1024 },
        }),
      },
      10000
    );

    const rawText = await res.text();
    if (!res.ok) throw new Error(formatHttpError(res.status, rawText));
    const data = JSON.parse(rawText);
    const text =
      data?.candidates?.[0]?.content?.parts
        ?.map((p) => p.text || '')
        .join('')
        .trim() || '';
    if (!text) throw new Error('Gemini trả về kết quả rỗng');
    return text;
  }

  const endpoint = resolveChatEndpoint(provider, cfg.llmBaseUrl);
  const res = await fetchWithTimeout(
    endpoint,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userPrompt },
        ],
        temperature: 0.1,
        max_tokens: 1024,
      }),
    },
    10000
  );

  const rawText = await res.text();
  if (!res.ok) throw new Error(formatHttpError(res.status, rawText));
  const data = JSON.parse(rawText);
  const text = (data?.choices?.[0]?.message?.content || '').trim();
  if (!text) throw new Error('AI trả về kết quả rỗng');
  return text;
}

async function callLocalLlm(systemPrompt, userPrompt, cfg) {
  const { llamaUrl } = await ensureLocalServersRunning(cfg.localAiDir);
  const res = await fetch(llamaUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
      ],
      temperature: 0.1,
      max_tokens: 512,
    }),
  });
  const rawText = await res.text();
  if (!res.ok) {
    throw new Error(`Llama Local ${res.status}: ${rawText.slice(0, 120)}`);
  }
  const data = JSON.parse(rawText);
  const text = (data?.choices?.[0]?.message?.content || '').trim();
  if (!text) throw new Error('Llama Local trả về kết quả rỗng');
  return text;
}

async function translateText(text, cfg, previousContext = '', isOnline = true) {
  if (!text || !text.trim()) return { text: '', engine: '' };
  const targetCode = (cfg.translateTargetLang || 'en').trim();
  const targetName = LANG_NAMES[targetCode] || 'English';
  const systemPrompt = `Bạn là trình dịch phụ đề cuộc họp thời gian thực. Dịch câu nói hiện tại sang ${targetName} tự nhiên, súc tích. Nếu người nói ngập ngừng, lặp từ ("à", "ừm") hoặc có lỗi nhẹ do nhận dạng giọng nói (ASR), hãy lược bỏ từ thừa và hiểu đúng nghĩa theo ngữ cảnh trước khi dịch. Giữ nguyên tên riêng, số liệu, thuật ngữ kỹ thuật. Chỉ trả về câu đã dịch, không giải thích, không ngoặc kép.`;

  const userPrompt =
    previousContext && previousContext.trim()
      ? `Ngữ cảnh câu trước (chỉ để hiểu nghĩa, KHÔNG dịch lại): "${previousContext.trim().slice(-150)}"\n\nCâu cần dịch: ${text.trim()}`
      : text.trim();

  const mode = cfg.aiMode || 'auto';
  if (mode === 'offline') {
    const out = await callLocalLlm(systemPrompt, userPrompt, cfg);
    return { text: out, engine: 'local' };
  }
  if (mode === 'cloud') {
    const out = await callCloudLlm(systemPrompt, userPrompt, cfg);
    return { text: out, engine: 'cloud' };
  }

  const hasCloudKey = Boolean(cfg.llmApiKey && cfg.llmApiKey.trim());
  if (!isOnline || !hasCloudKey) {
    const out = await callLocalLlm(systemPrompt, userPrompt, cfg);
    return { text: out, engine: 'local' };
  }

  try {
    const out = await callCloudLlm(systemPrompt, userPrompt, cfg);
    return { text: out, engine: 'cloud' };
  } catch (cloudErr) {
    if (checkLocalAssets(cfg.localAiDir).ready) {
      const out = await callLocalLlm(systemPrompt, userPrompt, cfg);
      return { text: out, engine: 'local' };
    }
    throw cloudErr;
  }
}

module.exports = {
  TARGET_SAMPLE_RATE,
  computeRms,
  detectTextLanguage,
  downsampleStereoTo16kMono,
  extractValidWhisperText,
  isNoise,
  transcribeChunk,
  translateText,
};
