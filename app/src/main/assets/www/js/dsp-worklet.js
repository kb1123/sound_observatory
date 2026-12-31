/* Audio-thread processors for Sound Observatory.
   - conditioner: counts input dropouts and conceals short gaps
   - shifter:     single-sideband (Hilbert) linear frequency shifter
   - tap:         streams samples to the main thread while recording
   Everything here runs once per 128-sample block, so it avoids allocation,
   object property chains and per-sample trig. */
'use strict';

/* ---------- input conditioner ----------
   When the device misses an audio deadline, the microphone stream arrives with
   stretches of exact digital zeros. A live mic never produces long runs of exact
   0.0, so a run of MIN_RUN or more zeros is treated as a dropout: those samples
   are replaced by the previous block (faded), which turns a hard click into a
   barely audible smear for noise-like signals. Long silences (muted mic) pass
   through after MAX_CONCEAL blocks. */
const MIN_RUN = 32, MAX_CONCEAL = 6, Q = 128;
class Conditioner extends AudioWorkletProcessor {
  constructor() {
    super();
    this.prev = new Float32Array(Q);   // last output block
    this.mask = new Uint8Array(Q);
    this.concealed = 0;                // consecutive blocks with concealment
    this.events = 0; this.lastPost = 0; this.inGap = false;
  }
  process(ins, outs) {
    const o = outs[0][0]; if (!o) return true;
    const x = ins[0] && ins[0][0];
    if (!x) { o.fill(0); return true; }
    const n = o.length, mask = this.mask, prev = this.prev;
    // find runs of exact zeros
    let any = false, run = 0;
    for (let i = 0; i < n; i++) {
      if (x[i] === 0) { run++; }
      else { if (run >= MIN_RUN) { for (let k = i - run; k < i; k++) mask[k] = 1; any = true; } run = 0; }
    }
    if (run >= MIN_RUN) { for (let k = n - run; k < n; k++) mask[k] = 1; any = true; }
    if (any && this.concealed < MAX_CONCEAL) {
      if (!this.inGap) { this.events++; this.inGap = true; }
      const g = Math.pow(0.85, this.concealed + 1);
      for (let i = 0; i < n; i++) o[i] = mask[i] ? prev[i] * g : x[i];
      this.concealed++;
    } else {
      o.set(x);
      if (!any) { this.concealed = 0; this.inGap = false; }
    }
    if (any) mask.fill(0);
    prev.set(o);
    if (currentTime - this.lastPost > 0.5) { this.lastPost = currentTime; this.port.postMessage(this.events); }
    return true;
  }
}

/* ---------- frequency shifter ----------
   Two cascades of 4 second-order allpass sections form a 90° phase-difference
   network (Olli Niemitalo's coefficients). The in-phase branch is delayed one
   sample to align it. Output = I·cos(φ) + Q·sin(φ) shifts every component by
   +shift Hz; the oscillator is a rotating phasor renormalised once per block. */
const KA = new Float64Array([0.6923878, 0.9360654322959, 0.9882295226860, 0.9987488452737].map(a => a * a));
const KB = new Float64Array([0.4021921162426, 0.8561710882420, 0.9722909545651, 0.9952884791278].map(a => a * a));
class Shifter extends AudioWorkletProcessor {
  static get parameterDescriptors() {
    return [{ name: 'shift', defaultValue: 0, minValue: -100000, maxValue: 100000, automationRate: 'k-rate' }];
  }
  constructor() {
    super();
    this.sa = new Float64Array(16); // per section: x1, x2, y1, y2
    this.sb = new Float64Array(16);
    this.ad = 0; this.re = 1; this.im = 0; this.mix = 0;
  }
  process(ins, outs, p) {
    const o = outs[0][0]; if (!o) return true;
    const x = ins[0] && ins[0][0];
    if (!x) { o.fill(0); return true; }
    const sh = p.shift[0], n = o.length, target = sh === 0 ? 0 : 1;
    // bypass entirely once the shift is off and the crossfade has finished
    if (target === 0 && this.mix < 1e-4) { this.mix = 0; o.set(x); return true; }
    const w = 2 * Math.PI * sh / sampleRate, cr = Math.cos(w), ci = Math.sin(w);
    const sa = this.sa, sb = this.sb;
    let re = this.re, im = this.im, ad = this.ad, mix = this.mix;
    for (let t = 0; t < n; t++) {
      const v = x[t];
      let a = v, b = v;
      for (let s = 0, j = 0; s < 4; s++, j += 4) {
        let y = KA[s] * (a + sa[j + 3]) - sa[j + 1];
        sa[j + 1] = sa[j]; sa[j] = a; sa[j + 3] = sa[j + 2]; sa[j + 2] = y; a = y;
        y = KB[s] * (b + sb[j + 3]) - sb[j + 1];
        sb[j + 1] = sb[j]; sb[j] = b; sb[j + 3] = sb[j + 2]; sb[j + 2] = y; b = y;
      }
      const I = ad; ad = a;
      const nr = re * cr - im * ci; im = re * ci + im * cr; re = nr;
      const y = I * re + b * im;
      mix += (target - mix) * 0.002;
      o[t] = v + (y - v) * mix;
    }
    const g = 1 / Math.sqrt(re * re + im * im);
    this.re = re * g; this.im = im * g; this.ad = ad; this.mix = mix;
    return true;
  }
}

/* ---------- recording tap ---------- */
class Tap extends AudioWorkletProcessor {
  constructor() {
    super(); this.on = false; this.buf = new Float32Array(16384); this.n = 0;
    this.port.onmessage = e => {
      if (e.data === 'start') { this.on = true; this.n = 0; }
      else if (e.data === 'stop') { this.flush(); this.on = false; this.port.postMessage('done'); }
    };
  }
  flush() { if (this.n) { this.port.postMessage(this.buf.slice(0, this.n)); this.n = 0; } }
  process(ins) {
    const x = ins[0] && ins[0][0];
    if (this.on && x) {
      const buf = this.buf;
      for (let i = 0; i < x.length; i++) { buf[this.n++] = x[i]; if (this.n === buf.length) this.flush(); }
    }
    return true;
  }
}

registerProcessor('conditioner', Conditioner);
registerProcessor('shifter', Shifter);
registerProcessor('tap', Tap);
