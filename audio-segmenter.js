const TARGET_SAMPLE_RATE = 16000;
const FRAME_SAMPLES = 480; // 30ms at 16kHz
const STEP_10MS = 160; // 10ms at 16kHz
const ONSET_STEPS = 3; // 30ms sustained above threshold
const DEFAULT_THRESHOLD = 0.01;
const PAUSE_SEC = 0.6;
const MAX_LENGTH_SEC = 8.0;
const MIN_SPEECH_SEC = 0.25;
const MIN_WORD_SEC = 0.2;
const STEADY_RATIO = 2.0;
const DIPS_RATIO = 2.5;
const SHORT_WORD_SEC = 2.0;
const SWELL_RATIO = Math.pow(10, 10 / 20);
const FADE_RATIO = Math.pow(10, 30 / 20);
const VOICED_ZCR_LIMIT = 0.15;
const RUMBLE_HIGH_RATIO = 0.25;
const PRE_ROLL_SEC = 0.15;
const TAIL_SEC = 0.15;
const CUT_WINDOW_SEC = 2.0;
const HIGH_PASS_ALPHA = 1.0 / (1.0 + (2.0 * Math.PI * 100.0) / TARGET_SAMPLE_RATE);

function computeFrameRms(samples, start = 0, end = samples.length) {
  const len = end - start;
  if (len <= 0) return 0;
  let sum = 0;
  for (let i = start; i < end; i++) {
    const s = samples[i];
    sum += s * s;
  }
  return Math.sqrt(sum / len) / 32768;
}

function sortedCopy(arr) {
  return [...arr].sort((a, b) => a - b);
}

/**
 * Port of Cicada's Segmenter: buffers only when real speech is detected,
 * rejects steady background noise (fans/hum), low-frequency rumble, and clicks,
 * and cuts long utterances at the quietest point within a tail window.
 */
class AudioSegmenter {
  constructor({ threshold = DEFAULT_THRESHOLD, onSegment = null } = {}) {
    this.threshold = threshold;
    this.onSegment = onSegment;
    this.reset();
  }

  reset() {
    this.pending = [];
    this.current = [];
    this.levels = [];
    this.highs = [];
    this.speech = [];
    this.hx = 0;
    this.hy = 0;
    this.before = [];
    this.idle = [];
    this.lead = null;
    this.consumed = 0;
    this.currentStart = 0;
    this.quietFrames = 0;
    this.loudFrames = 0;
    this.index = 0;
    this.sounding = 0;
    this.carried = false;
  }

  /**
   * Feed mono 16kHz Int16Array samples into the segmenter.
   * Returns an array of emitted segments: { index, startSec, samples: Int16Array }.
   */
  feed(int16Samples) {
    const emitted = [];
    if (!int16Samples || int16Samples.length === 0) return emitted;

    for (let i = 0; i < int16Samples.length; i++) {
      this.pending.push(int16Samples[i]);
    }

    const whole = Math.floor(this.pending.length / FRAME_SAMPLES) * FRAME_SAMPLES;
    for (let i = 0; i < whole; i += FRAME_SAMPLES) {
      const frame = Int16Array.from(this.pending.slice(i, i + FRAME_SAMPLES));
      const seg = this._step(frame);
      if (seg) emitted.push(seg);
    }
    this.pending = this.pending.slice(whole);
    return emitted;
  }

  /**
   * Flush any remaining buffered speech when recording stops.
   */
  flush() {
    if (this.current.length === 0) return null;
    const tailSamples = Math.round(TAIL_SEC * TARGET_SAMPLE_RATE);
    const end = this.current.length - this.quietFrames * FRAME_SAMPLES + tailSamples;
    return this._close(end);
  }

  _isSpeechFrame(frame) {
    let said = false;
    let early = this.sounding > 0;
    for (let i = 0; i < frame.length; i += STEP_10MS) {
      const end = Math.min(frame.length, i + STEP_10MS);
      const rms = computeFrameRms(frame, i, end);
      if (rms >= this.threshold) {
        this.sounding += 1;
        if (this.sounding >= ONSET_STEPS && !said) {
          said = true;
          this.carried = early;
        }
      } else {
        this.sounding = 0;
        early = false;
      }
    }
    return said;
  }

  _highPassRms(frame) {
    let x0 = this.hx;
    let y = this.hy;
    let total = 0;
    for (let i = 0; i < frame.length; i++) {
      const x = frame[i];
      y = HIGH_PASS_ALPHA * (y + x - x0);
      x0 = x;
      total += y * y;
    }
    this.hx = x0;
    this.hy = y;
    return frame.length === 0 ? 0 : Math.sqrt(total / frame.length) / 32768;
  }

  _step(frame) {
    const level = computeFrameRms(frame);
    const high = this._highPassRms(frame);
    const loud = this._isSpeechFrame(frame);
    const now = this.consumed / TARGET_SAMPLE_RATE;
    this.consumed += frame.length;

    const maxIdleFrames = Math.floor((PAUSE_SEC * TARGET_SAMPLE_RATE) / FRAME_SAMPLES);
    const maxPreRollFrames = Math.floor((PRE_ROLL_SEC * TARGET_SAMPLE_RATE) / FRAME_SAMPLES);

    if (this.current.length === 0) {
      if (!loud) {
        this.idle.push(level);
        while (this.idle.length > maxIdleFrames) this.idle.shift();
        this.before.push({ frame, level, high });
        while (this.before.length > maxPreRollFrames + 1) this.before.shift();
        return null;
      }

      const keepPreRoll = maxPreRollFrames + (this.carried ? 1 : 0);
      while (this.before.length > keepPreRoll) this.before.shift();
      this.currentStart = now - (this.before.length * FRAME_SAMPLES) / TARGET_SAMPLE_RATE;
      this.lead = this.idle.length > 0 ? Math.min(...this.idle) : null;
      this.idle = [];

      for (const item of this.before) {
        for (let i = 0; i < item.frame.length; i++) this.current.push(item.frame[i]);
        this.levels.push(item.level);
        this.highs.push(item.high);
        this.speech.push(false);
      }
      this.before = [];
      this.quietFrames = 0;
      this.loudFrames = 0;
    }

    for (let i = 0; i < frame.length; i++) this.current.push(frame[i]);
    this.levels.push(level);
    this.highs.push(high);
    this.speech.push(loud);
    if (loud) {
      this.quietFrames = 0;
      this.loudFrames += 1;
    } else {
      this.quietFrames += 1;
    }

    if (this.quietFrames * FRAME_SAMPLES >= PAUSE_SEC * TARGET_SAMPLE_RATE) {
      const end =
        this.current.length -
        this.quietFrames * FRAME_SAMPLES +
        Math.round(TAIL_SEC * TARGET_SAMPLE_RATE);
      return this._close(end);
    }

    if (this.current.length >= MAX_LENGTH_SEC * TARGET_SAMPLE_RATE) {
      const cutFrames = Math.floor((CUT_WINDOW_SEC * TARGET_SAMPLE_RATE) / FRAME_SAMPLES);
      const from = Math.max(1, this.levels.length - cutFrames);
      let cut = from;
      for (let i = from; i < this.levels.length; i++) {
        if (this.levels[i] < this.levels[cut]) cut = i;
      }
      return this._close(cut * FRAME_SAMPLES);
    }

    return null;
  }

  _isSteady(frameLevels) {
    const first = frameLevels.findIndex((l) => l >= this.threshold);
    let last = -1;
    for (let i = frameLevels.length - 1; i >= 0; i--) {
      if (frameLevels[i] >= this.threshold) {
        last = i;
        break;
      }
    }
    if (first < 0 || last <= first) return false;

    const body = frameLevels.slice(first, last + 1);
    const top = sortedCopy(body.map((l) => Math.max(l, this.threshold)));
    const p90 = top[Math.floor(0.9 * (top.length - 1))];
    const p10 = top[Math.floor(0.1 * (top.length - 1))];
    if (p90 >= STEADY_RATIO * p10) return false;

    const low = sortedCopy(body.map((l) => Math.max(l, this.threshold / 8)));
    const p50Low = low[Math.floor(0.5 * (low.length - 1))];
    const p10Low = low[Math.floor(0.1 * (low.length - 1))];
    return p50Low < DIPS_RATIO * p10Low;
  }

  _isVoiced(frameLevels) {
    const sorted = sortedCopy(frameLevels);
    const full = sorted[Math.floor(0.9 * (sorted.length - 1))] / Math.SQRT2;
    let slow = 0;
    for (let i = 0; i < frameLevels.length; i++) {
      if (frameLevels[i] < full) continue;
      const start = i * FRAME_SAMPLES;
      const end = Math.min(this.current.length, start + FRAME_SAMPLES);
      let crossings = 0;
      for (let k = start + 1; k < end; k++) {
        if (this.current[k] >= 0 !== this.current[k - 1] >= 0) crossings += 1;
      }
      if (crossings < VOICED_ZCR_LIMIT * (end - start - 1)) slow += 1;
    }
    return slow >= 2;
  }

  _isWord(frameLevels) {
    const first = frameLevels.findIndex((l) => l >= this.threshold);
    let last = -1;
    for (let i = frameLevels.length - 1; i >= 0; i--) {
      if (frameLevels[i] >= this.threshold) {
        last = i;
        break;
      }
    }
    if (first < 0 || (last - first + 1) * FRAME_SAMPLES > SHORT_WORD_SEC * TARGET_SAMPLE_RATE) {
      return false;
    }
    const quiet = this.threshold / 4;
    if (this.lead === null || this.lead > quiet || last + 1 >= frameLevels.length) {
      return false;
    }
    let minAfter = Infinity;
    for (let i = last + 1; i < frameLevels.length; i++) {
      if (frameLevels[i] < minAfter) minAfter = frameLevels[i];
    }
    if (minAfter > quiet) return false;

    const steps = [];
    for (let i = 0; i + STEP_10MS <= this.current.length; i += STEP_10MS) {
      steps.push(computeFrameRms(this.current, i, i + STEP_10MS));
    }
    if (steps.length === 0) return false;
    const maxStep = Math.max(...steps);
    const rise = Math.min(quiet, maxStep / FADE_RATIO);
    const from = steps.findIndex((l) => l >= rise);
    let to = -1;
    for (let i = steps.length - 1; i >= 0; i--) {
      if (steps[i] >= rise) {
        to = i;
        break;
      }
    }
    if (from < 0 || to < from) return false;

    const body = sortedCopy(steps.slice(from, to + 1).map((l) => Math.max(l, this.threshold / 8)));
    const lowIdx = Math.max(2, Math.floor(0.05 * (body.length - 1)));
    if (lowIdx >= body.length) return false;
    const highVal = body[Math.floor(0.9 * (body.length - 1))];
    return highVal >= SWELL_RATIO * body[lowIdx] && this._isVoiced(frameLevels);
  }

  _isRumble(frameLevels, frameHighs) {
    let full = 0;
    let above = 0;
    for (let i = 0; i < frameLevels.length && i < frameHighs.length; i++) {
      if (frameLevels[i] < this.threshold) continue;
      full += frameLevels[i] * frameLevels[i];
      above += frameHighs[i] * frameHighs[i];
    }
    if (full === 0) return false;
    return above < RUMBLE_HIGH_RATIO * full;
  }

  _close(rawEnd) {
    const end = Math.max(0, Math.min(rawEnd, this.current.length));
    const samples = Int16Array.from(this.current.slice(0, end));
    const frameCut = Math.floor(end / FRAME_SAMPLES);
    const rest = this.current.slice(end);
    const restLevels = this.levels.slice(frameCut);
    const restHighs = this.highs.slice(frameCut);
    const restSpeech = this.speech.slice(frameCut);

    const start = this.currentStart;
    const sentCount = Math.min(this.levels.length, frameCut);
    const sent = this.levels.slice(0, sentCount);

    let said = false;
    if (sent.length > 0) {
      if (this._isWord(this.levels)) {
        const activeFrames = sent.filter((l) => l >= this.threshold / 4).length;
        said = activeFrames * FRAME_SAMPLES >= MIN_WORD_SEC * TARGET_SAMPLE_RATE;
      } else {
        said =
          this.loudFrames * FRAME_SAMPLES >= MIN_SPEECH_SEC * TARGET_SAMPLE_RATE &&
          !this._isSteady(sent);
      }
      said = said && !this._isRumble(sent, this.highs.slice(0, sent.length));
    }

    this.current = [];
    this.levels = [];
    this.highs = [];
    this.speech = [];
    this.quietFrames = 0;
    this.loudFrames = 0;

    let emitted = null;
    if (said && samples.length > 0) {
      this.index += 1;
      emitted = {
        index: this.index,
        startSec: Math.round(start * 1000) / 1000,
        samples,
      };
      if (this.onSegment) this.onSegment(emitted);
    }

    if (restSpeech.some(Boolean)) {
      this.currentStart = start + end / TARGET_SAMPLE_RATE;
      this.lead = null;
      this.current = rest;
      this.levels = restLevels;
      this.highs = restHighs;
      this.speech = restSpeech;
      let trailing = 0;
      for (let i = restSpeech.length - 1; i >= 0 && !restSpeech[i]; i--) trailing += 1;
      this.quietFrames = trailing;
      this.loudFrames = restSpeech.filter(Boolean).length;
    }

    return emitted;
  }
}

module.exports = {
  AudioSegmenter,
  DEFAULT_THRESHOLD,
};
