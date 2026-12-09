// Stereo ring buffer of everything a deck's emulator has produced, with a
// min/max peak index for fast waveform drawing. Positions are absolute frame
// counts since the deck was last flushed.

export const PEAK_BLOCK = 256;

export class CaptureRing {
  readonly size: number;
  readonly l: Float32Array;
  readonly r: Float32Array;
  readonly peakMin: Float32Array;
  readonly peakMax: Float32Array;
  written = 0;

  constructor(frames: number) {
    // Round to a whole number of peak blocks.
    this.size = Math.ceil(frames / PEAK_BLOCK) * PEAK_BLOCK;
    this.l = new Float32Array(this.size);
    this.r = new Float32Array(this.size);
    const blocks = this.size / PEAK_BLOCK;
    this.peakMin = new Float32Array(blocks);
    this.peakMax = new Float32Array(blocks);
  }

  reset(at = 0) {
    this.written = at;
  }

  get oldest() {
    return Math.max(0, this.written - this.size);
  }

  write(l: ArrayLike<number>, r: ArrayLike<number>, n: number) {
    for (let i = 0; i < n; i++) {
      const abs = this.written + i;
      const k = abs % this.size;
      this.l[k] = l[i];
      this.r[k] = r[i];
      const b = Math.floor(k / PEAK_BLOCK);
      const v = (l[i] + r[i]) * 0.5;
      if (abs % PEAK_BLOCK === 0) {
        this.peakMin[b] = v;
        this.peakMax[b] = v;
      } else {
        if (v < this.peakMin[b]) this.peakMin[b] = v;
        if (v > this.peakMax[b]) this.peakMax[b] = v;
      }
    }
    this.written += n;
  }

  /** Copy absolute range [from, to) out of the ring; clamps to what is still held. */
  slice(from: number, to: number): { l: Float32Array; r: Float32Array; from: number } {
    from = Math.max(this.oldest, Math.floor(from));
    to = Math.min(this.written, Math.floor(to));
    const n = Math.max(0, to - from);
    const L = new Float32Array(n), R = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const k = (from + i) % this.size;
      L[i] = this.l[k];
      R[i] = this.r[k];
    }
    return { l: L, r: R, from };
  }

  /** Peak (min, max) over absolute block index. */
  peak(block: number): [number, number] {
    const b = ((block % (this.size / PEAK_BLOCK)) + this.size / PEAK_BLOCK) % (this.size / PEAK_BLOCK);
    return [this.peakMin[b], this.peakMax[b]];
  }
}

/** Rough tempo estimate from an onset envelope (autocorrelation, 70-180 BPM). */
export function estimateBpm(l: Float32Array, rate: number): number | null {
  const hop = Math.round(rate / 200); // 200 Hz envelope
  const n = Math.floor(l.length / hop);
  if (n < 400) return null;
  const env = new Float32Array(n);
  let prev = 0;
  for (let i = 0; i < n; i++) {
    let e = 0;
    for (let j = 0; j < hop; j++) {
      const v = l[i * hop + j];
      e += v * v;
    }
    e = Math.sqrt(e / hop);
    env[i] = Math.max(0, e - prev);
    prev = e;
  }
  let best = 0, bestLag = 0;
  const minLag = Math.round((200 * 60) / 180), maxLag = Math.round((200 * 60) / 70);
  for (let lag = minLag; lag <= maxLag; lag++) {
    let s = 0;
    for (let i = 0; i + lag < n; i++) s += env[i] * env[i + lag];
    // Mild preference for the 110-150 range DJs usually want.
    const bpm = (200 * 60) / lag;
    s *= 1 - Math.min(0.3, Math.abs(bpm - 130) / 400);
    if (s > best) {
      best = s;
      bestLag = lag;
    }
  }
  if (!bestLag) return null;
  // Parabolic refinement of the peak.
  const ac = (lag: number) => {
    let s = 0;
    for (let i = 0; i + lag < n; i++) s += env[i] * env[i + lag];
    return s;
  };
  const a = ac(bestLag - 1), b = ac(bestLag), c = ac(bestLag + 1);
  const d = a - 2 * b + c;
  const lag = d !== 0 ? bestLag + (0.5 * (a - c)) / d : bestLag;
  return Math.round(((200 * 60) / lag) * 10) / 10;
}
