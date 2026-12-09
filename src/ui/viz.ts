// Canvas visualizers: game screen, APU piano roll, capture waveform, scope.
import { Deck, HISTORY } from "../deck";
import { PEAK_BLOCK } from "../audio/capture";

const NOTE_NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];
export const noteName = (midi: number) => {
  const m = Math.round(midi);
  return `${NOTE_NAMES[((m % 12) + 12) % 12]}${Math.floor(m / 12) - 1}`;
};

export function fitCanvas(c: HTMLCanvasElement) {
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const w = Math.max(1, Math.round(c.clientWidth * dpr));
  const hgt = Math.max(1, Math.round(c.clientHeight * dpr));
  if (c.width !== w || c.height !== hgt) {
    c.width = w;
    c.height = hgt;
  }
  return { w, h: hgt, dpr };
}

export class ScreenView {
  private ctx: CanvasRenderingContext2D;
  private img: ImageData;
  private px: Uint32Array;
  constructor(readonly canvas: HTMLCanvasElement) {
    canvas.width = 256;
    canvas.height = 240;
    this.ctx = canvas.getContext("2d")!;
    this.img = this.ctx.createImageData(256, 240);
    this.px = new Uint32Array(this.img.data.buffer);
  }
  draw(deck: Deck) {
    if (!deck.frameDirty) return;
    deck.frameDirty = false;
    const src = deck.frameBuffer;
    for (let i = 0; i < src.length; i++) this.px[i] = 0xff000000 | src[i];
    this.ctx.putImageData(this.img, 0, 0);
  }
}

export const CH_COLORS = ["#5ef2ff", "#ff6bd5", "#ffd34d", "#e8e8f0", "#8a7dff"];

export function drawPianoRoll(c: HTMLCanvasElement, deck: Deck, accent: string) {
  const { w, h } = fitCanvas(c);
  const g = c.getContext("2d")!;
  g.fillStyle = "#08090c";
  g.fillRect(0, 0, w, h);
  const lo = 33, hi = 93; // A1..A6
  const drumH = Math.round(h * 0.16);
  const rollH = h - drumH - 2;
  // Octave guides.
  g.strokeStyle = "rgba(255,255,255,0.05)";
  g.lineWidth = 1;
  for (let m = 36; m <= hi; m += 12) {
    const y = rollH - ((m - lo) / (hi - lo)) * rollH;
    g.beginPath();
    g.moveTo(0, y + 0.5);
    g.lineTo(w, y + 0.5);
    g.stroke();
  }
  const frames = 240;
  const hist = deck.history;
  const colW = w / frames;
  const noteH = Math.max(2, rollH / (hi - lo));
  for (let i = 0; i < frames; i++) {
    const row = hist[HISTORY - frames + i];
    if (!row) continue;
    const x = i * colW;
    for (let ch = 0; ch < 3; ch++) {
      const s = row[ch];
      if (!s.on || deck.mutes[ch]) continue;
      const y = rollH - ((s.midi - lo) / (hi - lo)) * rollH;
      g.globalAlpha = 0.35 + s.vol * 0.65;
      g.fillStyle = CH_COLORS[ch];
      g.fillRect(x, y - noteH / 2, colW + 0.6, noteH);
    }
    const nz = row[3];
    if (nz.on && !deck.mutes[3]) {
      g.globalAlpha = nz.vol;
      g.fillStyle = CH_COLORS[3];
      const bh = drumH * (0.3 + 0.7 * (1 - Math.min(1, nz.midi / 4068)));
      g.fillRect(x, h - bh, colW + 0.6, bh);
    }
    const dm = row[4];
    if (dm.on && !deck.mutes[4]) {
      g.globalAlpha = 0.8;
      g.fillStyle = CH_COLORS[4];
      g.fillRect(x, h - drumH - 2 - (dm.midi / 127) * 6, colW + 0.6, 2);
    }
  }
  g.globalAlpha = 1;
  g.fillStyle = accent;
  g.fillRect(w - 2, 0, 2, h);
}

export interface WaveView {
  /** Visible window in seconds. */
  span: number;
  /** Drag-selection in absolute frames while dragging. */
  sel: [number, number] | null;
}

export function waveGeometry(c: HTMLCanvasElement, deck: Deck, view: WaveView) {
  const w = c.width;
  const rate = deck.sampleRate;
  const end = deck.audibleFrame + rate * view.span * 0.06;
  const start = end - rate * view.span;
  const xOf = (f: number) => ((f - start) / (end - start)) * w;
  const fOf = (x: number) => start + (x / w) * (end - start);
  return { start, end, xOf, fOf };
}

export function drawWaveform(c: HTMLCanvasElement, deck: Deck, view: WaveView, accent: string) {
  const { w, h } = fitCanvas(c);
  const g = c.getContext("2d")!;
  g.fillStyle = "#08090c";
  g.fillRect(0, 0, w, h);
  if (!deck.loaded) return;
  const { start, end, xOf } = waveGeometry(c, deck, view);
  const cap = deck.capture;
  const mid = h / 2;

  // Loop region and slices.
  const loop = deck.loop;
  if (loop && loop.from >= 0) {
    const x0 = xOf(loop.from), x1 = xOf(loop.to);
    g.fillStyle = hexA(accent, 0.13);
    g.fillRect(x0, 0, x1 - x0, h);
    g.strokeStyle = hexA(accent, 0.5);
    for (let i = 1; i < 8; i++) {
      const x = x0 + ((x1 - x0) * i) / 8;
      g.beginPath();
      g.setLineDash([2, 3]);
      g.moveTo(x + 0.5, 0);
      g.lineTo(x + 0.5, h);
      g.stroke();
    }
    g.setLineDash([]);
    g.fillStyle = accent;
    g.fillRect(x0, 0, 2, h);
    g.fillRect(x1 - 2, 0, 2, h);
  }

  // Beat grid anchored to the loop start when there is one.
  const beat = deck.beatFrames;
  const anchor = loop && loop.from >= 0 ? loop.from : 0;
  g.fillStyle = "rgba(255,255,255,0.07)";
  for (let k = Math.ceil((start - anchor) / beat); anchor + k * beat < end; k++) {
    const x = xOf(anchor + k * beat);
    g.fillRect(x, 0, k % 4 === 0 ? 2 : 1, h);
  }

  // Waveform from the peak index.
  const framesPerPx = (end - start) / w;
  g.fillStyle = hexA(accent, 0.9);
  for (let x = 0; x < w; x++) {
    const f0 = start + x * framesPerPx;
    const f1 = f0 + framesPerPx;
    if (f1 < cap.oldest || f0 > cap.written) continue;
    let mn = 0, mx = 0;
    const b0 = Math.floor(f0 / PEAK_BLOCK), b1 = Math.max(b0, Math.floor(f1 / PEAK_BLOCK));
    for (let b = b0; b <= b1; b++) {
      if (b * PEAK_BLOCK + PEAK_BLOCK > cap.written) break;
      const [a, z] = cap.peak(b);
      if (a < mn) mn = a;
      if (z > mx) mx = z;
    }
    const y0 = mid - mx * mid * 1.6, y1 = mid - mn * mid * 1.6;
    g.fillRect(x, y0, 1, Math.max(1, y1 - y0));
  }

  // Selection being dragged.
  if (view.sel) {
    const [a, b] = view.sel;
    g.fillStyle = "rgba(255,255,255,0.16)";
    g.fillRect(xOf(Math.min(a, b)), 0, Math.abs(xOf(b) - xOf(a)), h);
  }

  // Playheads: live position, and loop position when looping.
  const live = xOf(deck.audibleFrame);
  g.fillStyle = "#fff";
  g.fillRect(live - 1, 0, 2, h);
  if (deck.playMode !== "live" && loop && loop.from >= 0) {
    const lx = xOf(loop.from + deck.loopPos);
    g.fillStyle = "#ffef5e";
    g.fillRect(lx - 1, 0, 3, h);
  }
}

export function drawScope(c: HTMLCanvasElement, an: AnalyserNode, accent: string, data: { t: Float32Array<ArrayBuffer>; f: Uint8Array<ArrayBuffer> }) {
  const { w, h } = fitCanvas(c);
  const g = c.getContext("2d")!;
  g.fillStyle = "rgba(8,9,12,0.55)";
  g.fillRect(0, 0, w, h);
  an.getByteFrequencyData(data.f);
  // Log-spaced spectrum bars.
  const bars = 64;
  const bw = w / bars;
  for (let i = 0; i < bars; i++) {
    const lo = Math.floor(Math.pow(data.f.length, i / bars));
    const hi = Math.max(lo + 1, Math.floor(Math.pow(data.f.length, (i + 1) / bars)));
    let m = 0;
    for (let k = lo; k < hi && k < data.f.length; k++) m = Math.max(m, data.f[k]);
    const v = m / 255;
    const bh = v * h * 0.9;
    const hue = 160 + (i / bars) * 170;
    g.fillStyle = `hsla(${hue},90%,60%,${0.25 + v * 0.6})`;
    g.fillRect(i * bw + 1, h - bh, bw - 2, bh);
  }
  // Oscilloscope.
  an.getFloatTimeDomainData(data.t);
  // Trigger on a rising zero crossing for a stable picture.
  let s = 0;
  for (let i = 1; i < data.t.length / 2; i++)
    if (data.t[i - 1] < 0 && data.t[i] >= 0) {
      s = i;
      break;
    }
  const n = Math.min(data.t.length - s, 1024);
  g.strokeStyle = accent;
  g.lineWidth = 2;
  g.shadowColor = accent;
  g.shadowBlur = 8;
  g.beginPath();
  for (let i = 0; i < n; i++) {
    const x = (i / n) * w;
    const y = h / 2 - data.t[s + i] * h * 0.42;
    if (i === 0) g.moveTo(x, y);
    else g.lineTo(x, y);
  }
  g.stroke();
  g.shadowBlur = 0;
}

export function levelOf(an: AnalyserNode, buf: Float32Array<ArrayBuffer>) {
  an.getFloatTimeDomainData(buf);
  let p = 0;
  for (let i = 0; i < buf.length; i++) p = Math.max(p, Math.abs(buf[i]));
  return p;
}

export function hexA(hex: string, a: number) {
  const n = parseInt(hex.slice(1), 16);
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
}
