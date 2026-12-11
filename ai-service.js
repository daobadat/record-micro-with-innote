const TARGET_SAMPLE_RATE = 16000;
const SILENCE_RMS_THRESHOLD = 0.004;

// Prompts adapted from Innote (innote/src-tauri/src/llm.rs)
const POLISH_SYSTEM_PROMPT =
  'Bạn là bộ hiệu đính bản chép lời cuộc họp. Nhiệm vụ duy nhất là làm mịn câu chữ: sửa lỗi chính tả, dấu câu, viết hoa, tách câu và sửa những từ bị nhận dạng sai rõ ràng do âm thanh. Tuyệt đối KHÔNG thêm ý mới, không bỏ ý, không tóm tắt, không diễn giải, không đổi nghĩa, không đổi số liệu, tên riêng, mốc thời gian hay thứ tự nội dung. Không dịch sang ngôn ngữ khác. Giữ nguyên ngôn ngữ gốc của từng đoạn. Nếu không chắc một từ có bị sai hay không, giữ nguyên từ đó. Chỉ trả về văn bản đã làm mịn, không thêm lời giải thích, tiêu đề hay code fence.';

const SUMMARY_SYSTEM_PROMPT =
  'Bạn là trợ lý tóm tắt cuộc họp. Chỉ dùng thông tin có trong bản chép được cung cấp. Tuyệt đối không thêm ý ngoài, không suy đoán, không bịa nội dung. Nếu bản chép không đề cập điều gì thì ghi "Không đề cập". Giữ nguyên tên riêng, con số và mốc thời gian. Trả về bằng đúng ngôn ngữ gốc của bản chép, không dịch. Kết quả trình bày dạng Markdown với các đề mục.';

function buildSummaryPrompt(transcript, style = 'full', additional = '') {
  let focus = 'Cho bản tóm tắt ngắn gọn 3–6 gạch đầu dòng.';
  if (style === 'decisions') {
    focus =
      'Tập trung vào QUYẾT ĐỊNH và VIỆC CẦN LÀM. Khi có việc cần làm, chỉ ghi người phụ trách/thời hạn nếu bản chép nói rõ.';
  } else if (style === 'full') {
    focus = 'Cho bản tóm tắt đầy đủ hơn nhưng vẫn ngắn gọn và có cấu trúc.';
  }

  let prompt = `BẢN CHÉP CUỘC HỌP:\n${transcript}\n\nYÊU CẦU: ${focus}`;
  if (additional && additional.trim()) {
    prompt += `\n\nGhi chú thêm của người dùng:\n${additional.trim()}`;
  }
  prompt +=
    '\n\nTrả về Markdown:\n## Tóm tắt ngắn\n...\n## Quyết định\n...\n## Việc cần làm\n...\n## Rủi ro / câu hỏi mở\n...\nKhông thêm ghi chú ngoài bản chép.';
  return prompt;
}

/**
 * Downsample interleaved stereo Int16 PCM buffer to 16kHz mono Int16Array.
 */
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

async function transcribeChunk(int16Samples, cfg) {
  if (!cfg.sttApiKey || !cfg.sttApiKey.trim()) {
    throw new Error('Chưa nhập API key cho Speech-to-Text');
  }
  if (!int16Samples || int16Samples.length < TARGET_SAMPLE_RATE * 0.4) {
    return '';
  }
  if (computeRms(int16Samples) < SILENCE_RMS_THRESHOLD) {
    return '';
  }

  const wavBuffer = buildMono16kWavBuffer(int16Samples);
  const endpoint = resolveSttEndpoint(cfg.sttProvider, cfg.sttBaseUrl);
  const model =
    (cfg.sttModel || '').trim() ||
    (cfg.sttProvider === 'openai' ? 'whisper-1' : 'whisper-large-v3-turbo');

  const form = new FormData();
  form.append('file', new Blob([wavBuffer], { type: 'audio/wav' }), 'chunk.wav');
  form.append('model', model);
  form.append('response_format', 'json');
  form.append('temperature', '0');

  const lang = (cfg.sttLanguage || '').trim();
  if (lang && lang !== 'auto' && lang !== 'multi') {
    form.append('language', lang);
  }

  const res = await fetch(endpoint, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${cfg.sttApiKey.trim()}`,
    },
    body: form,
  });

  const rawText = await res.text();
  if (!res.ok) {
    throw new Error(formatHttpError(res.status, rawText));
  }

  const data = JSON.parse(rawText);
  return (data.text || '').trim();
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

async function callLlm(systemPrompt, userPrompt, cfg) {
  const provider = (cfg.llmProvider || 'gemini').trim().toLowerCase();
  const apiKey = (cfg.llmApiKey || '').trim();
  if (!apiKey) {
    throw new Error('Chưa nhập API key cho AI Tóm tắt');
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

    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        system_instruction: { parts: [{ text: systemPrompt }] },
        contents: [{ role: 'user', parts: [{ text: userPrompt }] }],
        generationConfig: { temperature: 0.2, maxOutputTokens: 2048 },
      }),
    });

    const rawText = await res.text();
    if (!res.ok) {
      throw new Error(formatHttpError(res.status, rawText));
    }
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
  const body = {
    model,
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPrompt },
    ],
    temperature: 0.2,
    max_tokens: 2048,
  };

  const res = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify(body),
  });

  const rawText = await res.text();
  if (!res.ok) {
    throw new Error(formatHttpError(res.status, rawText));
  }
  const data = JSON.parse(rawText);
  const text = (data?.choices?.[0]?.message?.content || '').trim();
  if (!text) throw new Error('AI trả về kết quả rỗng');
  return text;
}

async function summarizeTranscript(transcript, cfg, additional = '') {
  if (!transcript || !transcript.trim()) {
    throw new Error('Chưa có lời thoại để tóm tắt');
  }
  const prompt = buildSummaryPrompt(transcript, cfg.summaryStyle || 'full', additional);
  return callLlm(SUMMARY_SYSTEM_PROMPT, prompt, cfg);
}

async function polishTranscript(transcript, cfg) {
  if (!transcript || !transcript.trim()) {
    throw new Error('Chưa có lời thoại để làm mịn');
  }
  const prompt = `BẢN CHÉP GỐC:\n${transcript}\n\nHãy trả lại toàn bộ bản đã làm mịn. Không thêm bình luận, không tóm tắt, không bỏ đoạn nào.`;
  return callLlm(POLISH_SYSTEM_PROMPT, prompt, cfg);
}

const LANG_NAMES = {
  vi: 'Tiếng Việt',
  en: 'English',
  ko: 'tiếng Hàn (Korean)',
  zh: 'tiếng Trung (Chinese)',
  ja: 'tiếng Nhật (Japanese)',
};

async function translateText(text, cfg) {
  if (!text || !text.trim()) return '';
  const targetCode = (cfg.translateTargetLang || 'vi').trim();
  const targetName = LANG_NAMES[targetCode] || 'Tiếng Việt';
  const systemPrompt = `Bạn là trình dịch phụ đề cuộc họp thời gian thực. Chỉ dịch đoạn văn bản được cung cấp sang ${targetName}. Giữ nguyên tên riêng, số liệu, thuật ngữ kỹ thuật phổ biến. Nếu văn bản đã ở ngôn ngữ đích, chỉ làm gọn nhẹ tự nhiên. Chỉ trả về câu đã dịch, không giải thích, không ngoặc kép, không tiền tố.`;
  return callLlm(systemPrompt, text.trim(), cfg);
}

module.exports = {
  TARGET_SAMPLE_RATE,
  downsampleStereoTo16kMono,
  transcribeChunk,
  summarizeTranscript,
  polishTranscript,
  translateText,
};
