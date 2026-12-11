class PCMRecorderProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.bufferFrames = 4096;
    this.leftBuffer = new Float32Array(this.bufferFrames);
    this.rightBuffer = new Float32Array(this.bufferFrames);
    this.writeIndex = 0;
    this.paused = false;

    this.port.onmessage = (event) => {
      if (event.data && typeof event.data.paused === 'boolean') {
        this.paused = event.data.paused;
      } else if (event.data && event.data.flush) {
        this.flush();
      }
    };
  }

  flush() {
    if (this.writeIndex === 0) return;
    const pcm = new Int16Array(this.writeIndex * 2);
    for (let i = 0; i < this.writeIndex; i++) {
      const l = Math.max(-1, Math.min(1, this.leftBuffer[i]));
      const r = Math.max(-1, Math.min(1, this.rightBuffer[i]));
      pcm[i * 2] = l < 0 ? l * 0x8000 : l * 0x7fff;
      pcm[i * 2 + 1] = r < 0 ? r * 0x8000 : r * 0x7fff;
    }
    this.writeIndex = 0;
    this.port.postMessage({ pcm: pcm.buffer }, [pcm.buffer]);
  }

  process(inputs) {
    if (this.paused) return true;
    const input = inputs[0];
    if (!input || input.length === 0) return true;

    const left = input[0];
    const right = input.length > 1 ? input[1] : input[0];
    const frames = left.length;

    for (let i = 0; i < frames; i++) {
      this.leftBuffer[this.writeIndex] = left[i];
      this.rightBuffer[this.writeIndex] = right[i];
      this.writeIndex++;

      if (this.writeIndex >= this.bufferFrames) {
        this.flush();
      }
    }

    return true;
  }
}

registerProcessor('pcm-recorder-processor', PCMRecorderProcessor);
