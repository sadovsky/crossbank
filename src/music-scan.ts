// Music finding for real cartridges.
//
// 1. Autopilot: most games are silent on the title screen. While a deck is
//    silent we tap Start, then A, a few seconds apart, and stop as soon as
//    music plays (another Start would usually pause the game).
// 2. Scan: once music is playing, find the game's "play song N" variable
//    the way NSF rippers do by hand. We log RAM writes in the frames before
//    the music started, then, from a save state, poke candidate values into
//    those addresses and listen (headless, faster than real time). Every
//    distinct tune that comes out becomes a track you can jump to.
//
// Pure emulator code with no DOM, so it runs in a Web Worker and in Node.
import { NES } from "jsnes";

const CPU_HZ = 1789773;
const TRIAL = 110; // frames listened to per poke

export interface FoundTrack {
  addr: number; // -1 for "the music that was already playing"
  value: number;
  notes: number; // distinct notes heard, a rough richness score
  preview: number[]; // a few MIDI notes for the label
}

export interface ScanResult {
  base: object; // save state the pokes apply to
  tracks: FoundTrack[];
  candidates: number;
}

/**
 * jsnes save states hold plain arrays by reference, so a saved state would
 * drift as the emulator keeps running. Always clone on save and on load.
 */
export const saveState = (nes: NES): object => structuredClone(nes.toJSON());
export function loadState(nes: NES, s: object) {
  // States carry the APU's output rate; keep this emulator's own (a state
  // from the 22.05 kHz scanner would otherwise make a deck play too fast).
  const rate = (nes as any).opts.sampleRate;
  nes.fromJSON(structuredClone(s) as any);
  const p = (nes as any).papu;
  if (p.sampleRate !== rate) {
    p.sampleRate = rate;
    p.sampleTimerMax = Math.floor((1024.0 * 1789772.5) / rate);
    p.sampleTimer = 0;
  }
}

/** Notes the melodic channels are playing right now (MIDI, rounded). */
export function apuNotes(nes: NES): number[] {
  const p = (nes as any).papu;
  const out: number[] = [];
  for (const c of [p.square1, p.square2]) {
    if (c.isEnabled && c.lengthCounter > 0 && c.progTimerMax > 7 && c.masterVolume > 0)
      out.push(Math.round(69 + 12 * Math.log2(CPU_HZ / (16 * (c.progTimerMax + 1)) / 440)));
  }
  const t = p.triangle;
  if (t.isEnabled && t.lengthCounter > 0 && t.linearCounter > 0 && t.progTimerMax > 1)
    out.push(Math.round(69 + 12 * Math.log2(CPU_HZ / (32 * (t.progTimerMax + 1)) / 440)));
  return out;
}

/**
 * Tracks whether a deck is playing music: several different notes over the
 * last ~2 seconds, not just a sound effect.
 */
export class MusicDetector {
  private recent: number[][] = [];
  push(notes: number[]) {
    this.recent.push(notes);
    if (this.recent.length > 120) this.recent.shift();
  }
  get distinct() {
    const s = new Set<number>();
    for (const r of this.recent) for (const n of r) s.add(n);
    return s.size;
  }
  get activeFrames() {
    return this.recent.filter((r) => r.length > 0).length;
  }
  get isMusic() {
    return this.recent.length >= 60 && this.distinct >= 4 && this.activeFrames >= 45;
  }
  get isSilent() {
    return this.recent.slice(-60).every((r) => r.length === 0);
  }
  reset() {
    this.recent = [];
  }
}

export const START = 3;
export const BUTTON_A = 0;

/**
 * Silence-gated button presses: after 5 s of silence tap Start, then A every
 * 2 s alternating with Start, up to ~30 s. Call once per emulated frame;
 * returns the button to tap this frame, or null.
 */
export class Autopilot {
  private silentFrames = 0;
  private presses = 0;
  done = false;
  step(det: MusicDetector, frameHasSound: boolean): number | null {
    if (this.done) return null;
    if (det.isMusic || this.presses >= 12) {
      this.done = true;
      return null;
    }
    this.silentFrames = frameHasSound ? Math.max(0, this.silentFrames - 2) : this.silentFrames + 1;
    const wait = this.presses === 0 ? 300 : 120;
    if (this.silentFrames >= wait) {
      this.silentFrames = 0;
      const b = this.presses % 2 === 0 ? START : BUTTON_A;
      this.presses++;
      return b;
    }
    return null;
  }
}

/** Run frames, tapping a button for 6 frames. */
function runFrames(nes: NES, n: number, onFrame?: (i: number) => void) {
  for (let i = 0; i < n; i++) {
    nes.frame();
    onFrame?.(i);
  }
}

function fingerprint(nes: NES, frames: number, skip: number) {
  const parts: string[] = [];
  const distinct = new Set<number>();
  let active = 0;
  runFrames(nes, frames, (i) => {
    const n = apuNotes(nes);
    if (i < skip) return;
    if (n.length) active++;
    n.forEach((x) => distinct.add(x));
    if (i % 3 === 0) parts.push(n.join("."));
  });
  return { fp: parts.join("|"), distinct, active };
}

/**
 * Boot a ROM headless, autopilot into the first music, then search for the
 * song-select variable. `progress` gets 0..1.
 */
export function scanRom(
  rom: Uint8Array,
  progress: (p: number, msg: string) => void = () => {},
  opts: { startState?: object; maxBoot?: number } = {},
): ScanResult | null {
  const nes = new NES({ sampleRate: 22050, emulateSound: true, onFrame() {}, onAudioSample() {} });
  nes.loadROM(rom);

  // Log RAM writes per frame (internal RAM, minus the stack and OAM page).
  // Restoring a state rebuilds the CPU, so restore first, then hook.
  if (opts.startState) loadState(nes, opts.startState);
  const cpu = (nes as any).cpu;
  const origWrite = cpu.write.bind(cpu);
  let frameWrites = new Map<number, number>();
  cpu.write = (addr: number, value: number) => {
    if (addr < 0x2000) {
      const a = addr & 0x7ff;
      if (a < 0x100 || a >= 0x300) {
        // Keep the first non-zero write of the frame, and note clears.
        const prev = frameWrites.get(a);
        if (prev === undefined || prev === 0) frameWrites.set(a, value);
      }
    }
    origWrite(addr, value);
  };
  const history: { f: number; w: Map<number, number> }[] = [];
  const det = new MusicDetector();
  const pilot = new Autopilot();
  let release = -1;
  let onset = -1;
  let soundStart = 0;
  let silentRun = 999;
  const maxBoot = opts.maxBoot ?? 60 * 40;

  progress(0, "booting");
  for (let f = 0; f < maxBoot; f++) {
    frameWrites = new Map();
    if (f === release) nes.buttonUp(1, START as any), nes.buttonUp(1, BUTTON_A as any);
    try {
      nes.frame();
    } catch {
      return null; // the emulator can't run this game
    }
    history.push({ f, w: frameWrites });
    if (history.length > 400) history.shift();
    const notes = apuNotes(nes);
    det.push(notes);
    if (notes.length === 0) silentRun++;
    else {
      if (silentRun >= 30) soundStart = f;
      silentRun = 0;
    }
    const b = pilot.step(det, notes.length > 0);
    if (b !== null) {
      nes.buttonDown(1, b as any);
      release = f + 6;
    }
    if (det.isMusic) {
      onset = soundStart;
      break;
    }
  }
  if (onset < 0) return null;
  // Rank the RAM written around the moment the music began. A song request
  // is usually a queue: written non-zero, then cleared to 0 by the sound
  // engine within a frame or two. Those come first, zero page before the
  // rest; then other rarely written zero-page bytes.
  const score = new Map<number, number>();
  const writesOf = (a: number) => history.filter((h) => h.w.has(a));
  for (const { f, w } of history) {
    if (f < onset - 20 || f > onset + 3) continue;
    for (const [a, v] of w) {
      if (v === 0 || score.has(a)) continue;
      const later = writesOf(a).filter((h) => h.f > f && h.f <= f + 8);
      const cleared = later.some((h) => h.w.get(a) === 0);
      const rare = history.filter((h) => (h.w.get(a) ?? 0) !== 0).length <= 4;
      let sc = 0;
      if (cleared) sc += 4;
      if (a < 0x100) sc += 2;
      if (rare) sc += 1;
      if (sc >= 3) score.set(a, sc);
    }
  }
  const cand = [...score.keys()].sort((a, b) => score.get(b)! - score.get(a)! || a - b).slice(0, 24);
  // Keep running a little so the base state is mid-song.
  runFrames(nes, 30);
  const base = saveState(nes);
  const baseline = fingerprint(nes, TRIAL, 20);
  const trial = (addr: number, value: number) => {
    loadState(nes, base);
    // fromJSON resets the console, which builds a new CPU object.
    (nes as any).cpu.mem[addr] = value;
    try {
      return fingerprint(nes, TRIAL, 20);
    } catch {
      // That poke crashed the game: treat it as silence.
      (nes as any).crashed = false;
      return { fp: "", distinct: new Set<number>(), active: 0 };
    }
  };

  // Phase A: which addresses change the music at all?
  const promising: number[] = [];
  cand.forEach((addr, i) => {
    progress((0.4 * i) / cand.length, "probing");
    for (const v of [1, 4, 0x10, 0x40]) {
      const r = trial(addr, v);
      if (r.fp !== baseline.fp && r.distinct.size >= 4 && r.active > 25) {
        promising.push(addr);
        return;
      }
    }
  });

  // Phase B: sweep values on the promising addresses.
  const seen = new Set<string>([baseline.fp]);
  const tracks: FoundTrack[] = [
    { addr: -1, value: 0, notes: baseline.distinct.size, preview: [...baseline.distinct].slice(0, 4) },
  ];
  const sweepVals = [...Array.from({ length: 63 }, (_, i) => i + 1), 0x40, 0x80];
  promising.slice(0, 4).forEach((addr, i) => {
    const uniqVals = [...new Set(sweepVals)];
    uniqVals.forEach((v, j) => {
      progress(0.4 + (0.6 * (i + j / uniqVals.length)) / Math.min(4, promising.length), "sweeping");
      const r = trial(addr, v);
      if (r.distinct.size < 4 || r.active < 25) return;
      // Same tune heard from a different starting point still differs; compare
      // by the set of notes plus the opening as a cheap but decent key.
      const key = [...r.distinct].sort((a, b) => a - b).join(",");
      if (seen.has(r.fp) || seen.has(key)) return;
      seen.add(r.fp);
      seen.add(key);
      tracks.push({ addr, value: v, notes: r.distinct.size, preview: [...r.distinct].slice(0, 4) });
    });
  });
  progress(1, "done");
  return { base, tracks, candidates: cand.length };
}
