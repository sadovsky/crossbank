// AudioWorklet processors for Crossbank. Loaded with audioWorklet.addModule().
//
// crossbank-deck: plays one deck. The emulator on the main thread pushes raw
// APU audio into a ring; this processor reads it at a variable rate (the
// "screw" control, pitch and tempo together like a turntable). It can also
// play a loop buffer: a looped region, a held slice (stutter), a reversed
// region (spinback), or a step pattern of slices (chop). While a loop plays
// the live stream keeps being consumed, so letting go drops you back where
// the track would have been ("slip").
//
// crossbank-crusher: bit depth + sample-rate reduction for the master bus.
// crossbank-tap: keeps the last N seconds of the master output for registers.

declare const sampleRate: number;
declare function registerProcessor(name: string, ctor: unknown): void;
declare class AudioWorkletProcessor {
  readonly port: MessagePort;
}

const RING = 1 << 16; // live queue, ~1.3 s at 48 kHz
const MASK = RING - 1;
const FADE = 96; // declick length in frames

type Mode = "live" | "loop" | "chop";

interface PlayMsg {
  type: "play";
  mode: Mode;
  start?: number;
  end?: number;
  reverse?: boolean;
  keepPos?: boolean;
  pattern?: number[];
  stepFrames?: number;
  slices?: number;
}

class DeckProcessor extends AudioWorkletProcessor {
  private l = new Float32Array(RING);
  private r = new Float32Array(RING);
  private w = 0; // frames written (absolute)
  private rp = 0; // read position (absolute, fractional)
  private rate = 1;
  private rateTarget = 1;
  private glide = 0; // per-frame coefficient
  private mode: Mode = "live";
  private loopL = new Float32Array(1);
  private loopR = new Float32Array(1);
  private start = 0;
  private end = 1;
  private pos = 0;
  private reverse = false;
  private pattern: number[] = [];
  private stepFrames = 1;
  private slices = 8;
  private stepPos = 0;
  private stepIdx = 0;
  private fade = 1;
  private fadeDir = 0; // -1 fading out before a switch, +1 fading in
  private pending: PlayMsg | null = null;
  private reportCounter = 0;
  private starved = false;

  constructor() {
    super();
    this.port.onmessage = (e: MessageEvent) => this.onMessage(e.data);
  }

  private onMessage(m: any) {
    switch (m.type) {
      case "push": {
        const l: Float32Array = m.l, r: Float32Array = m.r;
        // If the main thread ran far ahead (e.g. after a hiccup), drop the oldest audio.
        if (this.w + l.length - this.rp > RING - 1024) this.rp = this.w + l.length - (RING >> 1);
        for (let i = 0; i < l.length; i++) {
          const k = (this.w + i) & MASK;
          this.l[k] = l[i];
          this.r[k] = r[i];
        }
        this.w += l.length;
        break;
      }
      case "flush":
        this.w = m.at;
        this.rp = m.at;
        break;
      case "rate": {
        this.rateTarget = Math.max(0, m.value);
        const secs = Math.max(0.0005, m.glide ?? 0.02);
        this.glide = 1 - Math.exp(-1 / (secs * sampleRate * 0.25));
        break;
      }
      case "loopData":
        this.loopL = m.l;
        this.loopR = m.r;
        break;
      case "play":
        this.pending = m;
        this.fadeDir = -1;
        break;
    }
  }

  private applyPending() {
    const m = this.pending!;
    this.pending = null;
    const len = this.loopL.length;
    if (m.mode === "live") {
      this.mode = "live";
    } else {
      this.start = Math.max(0, Math.min(len - 1, m.start ?? 0));
      this.end = Math.max(this.start + 1, Math.min(len, m.end ?? len));
      this.reverse = !!m.reverse;
      if (m.mode === "chop") {
        this.pattern = m.pattern ?? [0];
        this.stepFrames = Math.max(64, m.stepFrames ?? 4096);
        this.slices = Math.max(1, m.slices ?? 8);
        this.stepPos = 0;
        this.stepIdx = 0;
        this.pos = this.sliceStart(this.pattern[0]);
      } else if (!m.keepPos || this.pos < this.start || this.pos >= this.end) {
        this.pos = this.reverse ? this.end - 1 : this.start;
      }
      this.mode = m.mode;
    }
    this.fadeDir = 1;
  }

  private sliceStart(i: number) {
    const sl = (this.end - this.start) / this.slices;
    return this.start + Math.max(0, i) * sl;
  }

  private readLoop(buf: Float32Array, p: number) {
    const i = Math.floor(p);
    const f = p - i;
    const a = buf[i] ?? 0;
    const b = buf[i + 1 < this.end ? i + 1 : this.start] ?? 0;
    return a + (b - a) * f;
  }

  process(_inputs: Float32Array[][], outputs: Float32Array[][]) {
    const out = outputs[0];
    const oL = out[0], oR = out[1] ?? out[0];
    const n = oL.length;
    for (let i = 0; i < n; i++) {
      this.rate += (this.rateTarget - this.rate) * this.glide;
      const rate = this.rate;

      // Live stream: always consumed (slip), audible only in live mode.
      let lv = 0, rv = 0;
      const avail = this.w - this.rp;
      if (avail > 2) {
        this.starved = false;
        const ip = Math.floor(this.rp);
        const f = this.rp - ip;
        const k0 = ip & MASK, k1 = (ip + 1) & MASK;
        lv = this.l[k0] + (this.l[k1] - this.l[k0]) * f;
        rv = this.r[k0] + (this.r[k1] - this.r[k0]) * f;
        this.rp += rate;
      } else {
        this.starved = true;
      }

      let sl = lv, sr = rv;
      if (this.mode !== "live") {
        sl = this.readLoop(this.loopL, this.pos);
        sr = this.readLoop(this.loopR, this.pos);
        if (this.mode === "chop") {
          this.pos += rate;
          this.stepPos += rate;
          const slEnd = this.sliceStart(this.pattern[this.stepIdx]) + (this.end - this.start) / this.slices;
          if (this.pattern[this.stepIdx] < 0 || this.pos >= Math.min(slEnd, this.end)) {
            sl = 0; sr = 0; // rests and slice tails are silent
          }
          if (this.stepPos >= this.stepFrames) {
            this.stepPos -= this.stepFrames;
            this.stepIdx = (this.stepIdx + 1) % this.pattern.length;
            this.pos = this.sliceStart(this.pattern[this.stepIdx]);
            this.fade = 0;
            this.fadeDir = 1;
          }
        } else {
          this.pos += this.reverse ? -rate : rate;
          if (this.pos >= this.end) this.pos = this.start + (this.pos - this.end);
          if (this.pos < this.start) this.pos = this.end - 1 - (this.start - this.pos);
        }
      }

      if (this.fadeDir !== 0) {
        this.fade += this.fadeDir / FADE;
        if (this.fade <= 0) {
          this.fade = 0;
          if (this.pending) this.applyPending();
          else this.fadeDir = 1;
        } else if (this.fade >= 1) {
          this.fade = 1;
          this.fadeDir = 0;
        }
      }
      oL[i] = sl * this.fade;
      oR[i] = sr * this.fade;
    }

    this.reportCounter += n;
    if (this.reportCounter >= 512) {
      this.reportCounter = 0;
      this.port.postMessage({
        type: "pos",
        consumed: this.rp,
        written: this.w,
        loopPos: this.pos,
        mode: this.mode,
        rate: this.rate,
        starved: this.starved,
      });
    }
    return true;
  }
}

class CrusherProcessor extends AudioWorkletProcessor {
  static get parameterDescriptors() {
    return [
      { name: "amount", defaultValue: 0, minValue: 0, maxValue: 1, automationRate: "k-rate" },
    ];
  }
  private holdL = 0;
  private holdR = 0;
  private phase = 0;

  process(inputs: Float32Array[][], outputs: Float32Array[][], params: Record<string, Float32Array>) {
    const input = inputs[0];
    const out = outputs[0];
    const amt = params.amount[0];
    if (!input || input.length === 0) return true;
    const iL = input[0], iR = input[1] ?? input[0];
    const oL = out[0], oR = out[1] ?? out[0];
    if (amt <= 0.001) {
      oL.set(iL);
      oR.set(iR);
      return true;
    }
    const bits = 16 - amt * 13; // 16 -> 3 bits
    const steps = 2 ** bits;
    const hold = 1 + amt * amt * 24; // sample-and-hold factor
    for (let i = 0; i < iL.length; i++) {
      this.phase += 1;
      if (this.phase >= hold) {
        this.phase -= hold;
        this.holdL = Math.round(iL[i] * steps) / steps;
        this.holdR = Math.round(iR[i] * steps) / steps;
      }
      oL[i] = this.holdL;
      oR[i] = this.holdR;
    }
    return true;
  }
}

class TapProcessor extends AudioWorkletProcessor {
  private size = 0;
  private l = new Float32Array(0);
  private r = new Float32Array(0);
  private w = 0;
  private filled = 0;

  constructor() {
    super();
    this.size = Math.ceil(sampleRate * 40);
    this.l = new Float32Array(this.size);
    this.r = new Float32Array(this.size);
    this.port.onmessage = (e: MessageEvent) => {
      const m = e.data;
      if (m.type === "grab") {
        const n = Math.min(this.filled, Math.floor(m.seconds * sampleRate));
        const L = new Float32Array(n), R = new Float32Array(n);
        for (let i = 0; i < n; i++) {
          const k = (this.w - n + i + this.size) % this.size;
          L[i] = this.l[k];
          R[i] = this.r[k];
        }
        this.port.postMessage({ type: "grab", id: m.id, l: L, r: R }, [L.buffer, R.buffer]);
      }
    };
  }

  process(inputs: Float32Array[][], outputs: Float32Array[][]) {
    const input = inputs[0];
    if (input && input.length) {
      const iL = input[0], iR = input[1] ?? input[0];
      for (let i = 0; i < iL.length; i++) {
        this.l[this.w] = iL[i];
        this.r[this.w] = iR[i];
        this.w = (this.w + 1) % this.size;
      }
      this.filled = Math.min(this.size, this.filled + iL.length);
      const out = outputs[0];
      if (out && out.length) {
        out[0].set(iL);
        if (out[1]) out[1].set(iR);
      }
    }
    return true;
  }
}

registerProcessor("crossbank-deck", DeckProcessor);
registerProcessor("crossbank-crusher", CrusherProcessor);
registerProcessor("crossbank-tap", TapProcessor);
