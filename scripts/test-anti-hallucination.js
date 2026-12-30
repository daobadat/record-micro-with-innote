const test = require('node:test');
const assert = require('node:assert/strict');
const { AudioSegmenter } = require('../audio-segmenter');
const { isNoise, extractValidWhisperText } = require('../ai-service');

function makeTone(seconds, freqHz, amplitude = 0.25, sampleRate = 16000) {
  const len = Math.round(seconds * sampleRate);
  const out = new Int16Array(len);
  for (let i = 0; i < len; i++) {
    out[i] = Math.round(Math.sin((2 * Math.PI * freqHz * i) / sampleRate) * amplitude * 32767);
  }
  return out;
}

function makeSilence(seconds, amplitude = 0, sampleRate = 16000) {
  const len = Math.round(seconds * sampleRate);
  const out = new Int16Array(len);
  if (amplitude > 0) {
    for (let i = 0; i < len; i++) {
      out[i] = Math.round(((i % 2 === 0 ? 1 : -1) * amplitude) * 32767);
    }
  }
  return out;
}

test('isNoise filters Whisper hallucinations, fillers, repetitions, and fast bursts', () => {
  assert.equal(isNoise('Hmm.'), true);
  assert.equal(isNoise('Hmmm...'), true);
  assert.equal(isNoise('Uh huh hmm'), true);
  assert.equal(isNoise('À ừm ờ'), true);
  assert.equal(isNoise('Hãy subscribe cho kênh Ghiền Mì Gõ Để không bỏ lỡ những video hấp dẫn'), true);
  assert.equal(isNoise('Cảm ơn các bạn đã theo dõi và hẹn gặp lại'), true);
  assert.equal(isNoise('Thank you for watching! Please subscribe.'), true);
  assert.equal(isNoise('[Music] ♪'), true);
  assert.equal(isNoise('no audible speech'), true);
  assert.equal(isNoise('00:12'), true);
  assert.equal(isNoise('xin chào xin chào xin chào xin chào xin chào xin chào'), true);
  assert.equal(isNoise('one two three four five six seven eight nine ten eleven twelve thirteen', 0.5), true);

  assert.equal(isNoise('Hôm nay chúng ta họp về tiến độ dự án quý 4.'), false);
  assert.equal(isNoise('Vâng, tôi đồng ý với phương án này.', 2.0), false);
  assert.equal(isNoise('Please share the updated API spec.', 2.0), false);
});

test('extractValidWhisperText rejects low-confidence or hallucinated segments', () => {
  const badSeg = extractValidWhisperText(
    {
      segments: [
        { text: 'Hãy subscribe cho kênh Ghiền Mì Gõ', no_speech_prob: 0.1, avg_logprob: -0.2, start: 0, end: 3 },
        { text: 'Hmm.', no_speech_prob: 0.2, avg_logprob: -0.3, start: 3, end: 4 },
        { text: 'Chào mọi người nhé', no_speech_prob: 0.85, avg_logprob: -0.4, start: 4, end: 6 },
      ],
    },
    6
  );
  assert.equal(badSeg, '');

  const goodSeg = extractValidWhisperText(
    {
      segments: [
        { text: 'Hmm.', no_speech_prob: 0.2, avg_logprob: -0.3, start: 0, end: 1 },
        { text: 'Chúng ta bắt đầu cuộc họp nhé.', no_speech_prob: 0.05, avg_logprob: -0.25, start: 1, end: 3.5 },
      ],
    },
    3.5
  );
  assert.equal(goodSeg, 'Chúng ta bắt đầu cuộc họp nhé.');
});

test('AudioSegmenter ignores silence and steady background noise, emits modulated speech', () => {
  const seg = new AudioSegmenter();

  // 5 seconds of silence or low ambient noise below threshold
  const silent = makeSilence(5.0, 0.004);
  assert.equal(seg.feed(silent).length, 0);
  assert.equal(seg.flush(), null);

  // 3 seconds of steady constant fan-like hum above threshold (no dips)
  seg.reset();
  const steadyHum = makeTone(3.0, 500, 0.05);
  assert.equal(seg.feed(steadyHum).length, 0);
  assert.equal(seg.feed(makeSilence(1.0)).length, 0);

  // 2 seconds of low-frequency rumble (40Hz)
  seg.reset();
  const rumble = makeTone(1.5, 40, 0.15);
  seg.feed(rumble);
  assert.equal(seg.feed(makeSilence(1.0)).length, 0);

  // Modulated speech-like bursts (400Hz tone with natural syllable gaps) followed by pause
  seg.reset();
  const emitted = [];
  emitted.push(...seg.feed(makeSilence(0.3)));
  emitted.push(...seg.feed(makeTone(0.35, 400, 0.2)));
  emitted.push(...seg.feed(makeSilence(0.12)));
  emitted.push(...seg.feed(makeTone(0.45, 450, 0.25)));
  emitted.push(...seg.feed(makeSilence(0.8)));

  assert.equal(emitted.length, 1);
  assert.ok(emitted[0].samples.length > 0);
});
