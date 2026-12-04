// Turns the microphone into 20 ms frames of 24 kHz, mono, 16-bit PCM: exactly what
// the voice app expects from a microphone. Runs on the browser's audio thread.
class Mic24k extends AudioWorkletProcessor {
  constructor() {
    super();
    this.ratio = sampleRate / 24000; // input samples per output sample
    this.t = 0;                      // where the next output sample falls (input index)
    this.prev = 0;                   // last input sample of the previous block
    this.out = new Int16Array(480);
    this.n = 0;
  }

  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (!ch || ch.length === 0) return true;
    const len = ch.length;
    let t = this.t;
    // Linear interpolation; index -1 is the previous block's last sample.
    while (t < len - 1) {
      const i = Math.floor(t);
      const frac = t - i;
      const a = i < 0 ? this.prev : ch[i];
      const b = ch[i + 1];
      let v = a + (b - a) * frac;
      if (v > 1) v = 1; else if (v < -1) v = -1;
      this.out[this.n++] = v < 0 ? v * 0x8000 : v * 0x7fff;
      if (this.n === 480) {
        this.port.postMessage(this.out.buffer, [this.out.buffer]);
        this.out = new Int16Array(480);
        this.n = 0;
      }
      t += this.ratio;
    }
    this.t = t - len;
    this.prev = ch[len - 1];
    return true;
  }
}

registerProcessor('mic-24k', Mic24k);
