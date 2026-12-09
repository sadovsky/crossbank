// One Crossbank deck: an NES emulator whose audio is pulled by the deck's
// AudioWorklet (so slowing the audio slows the game), plus a capture ring for
// loops, chops and registers, and an APU history for the visualizers.
import { NES } from "jsnes";
import { CaptureRing, estimateBpm } from "./audio/capture";
import { Emitter } from "./util";
import { saveState, loadState, apuNotes, MusicDetector, Autopilot, FoundTrack, ScanResult } from "./music-scan";

export const CHANNELS = ["PULSE 1", "PULSE 2", "TRIANGLE", "NOISE", "DMC"] as const;
const CPU_HZ = 1789773;
export const HISTORY = 512; // frames of APU history (~8.5 s)

export interface ChannelState {
  on: boolean;
  midi: number; // fractional MIDI note, or noise period index
  vol: number; // 0..1
}

export interface DeckSnapshot {
  romHash: string;
  romName: string;
  emu: object;
  rate: number;
  mutes: boolean[];
  bpm: number;
}

export type DeckId = "A" | "B";

export const CHOP_PATTERNS: Record<string, number[]> = {
  STRAIGHT: [0, 1, 2, 3, 4, 5, 6, 7],
  STUTTER: [0, 0, 2, 2, 4, 4, 6, 7],
  BOUNCE: [0, 1, 0, 1, 4, 5, 4, 7],
  BACKSPIN: [7, 6, 5, 4, 3, 2, 1, 0],
  HOUSE: [0, -1, 2, 0, -1, 2, 6, 7],
  ROLL: [0, 0, 0, 0, 4, 4, 6, 6],
};

export class Deck extends Emitter<{ loaded: void; state: void; frame: void; music: string }> {
  readonly id: DeckId;
  readonly node: AudioWorkletNode;
  readonly sampleRate: number;
  nes: NES;
  romData: Uint8Array | null = null;
  romName = "";
  romHash = "";
  readonly capture: CaptureRing;
  readonly frameBuffer = new Uint32Array(256 * 240);
  frameDirty = false;
  frameCount = 0;

  // Audio pacing.
  produced = 0;
  consumed = 0;
  written = 0;
  playMode: "live" | "loop" | "chop" = "live";
  loopPos = 0;
  liveRate = 1;
  starved = false;
  paused = false;

  // Performance state.
  speed = 1; // the fader
  screw = false;
  braking = false;
  bpm = 120;
  mutes = [false, false, false, false, false];
  loop: { from: number; to: number; beats: number } | null = null;
  loopBuf: { l: Float32Array; r: Float32Array; from: number } | null = null;
  heldPad: number | null = null;
  stutter: number | null = null;
  chopPattern: string | null = null;
  reverse = false;
  hotCues: (object | null)[] = [null, null, null, null];

  readonly history: ChannelState[][] = [];

  // Music finding.
  autoStart = true;
  autopilot: Autopilot | null = null;
  private detector = new MusicDetector();
  private heldButton = -1;
  private releaseAt = -1;
  private silentRun = 999;
  private soundStart = 0;
  private stateRing: { frame: number; state: object }[] = [];
  /** Save state from just before the music first started. */
  preMusic: object | null = null;
  musicFound = false;
  private musicFrame = 0;
  private bpmFromUser = false;
  tracks: FoundTrack[] = [];
  trackBase: object | null = null;
  currentTrack = -1;
  scanProgress: number | null = null;
  private bufL = new Float32Array(4096);
  private bufR = new Float32Array(4096);
  private bufN = 0;
  private tapTimes: number[] = [];

  constructor(id: DeckId, ctx: AudioContext) {
    super();
    this.id = id;
    this.sampleRate = ctx.sampleRate;
    this.capture = new CaptureRing(ctx.sampleRate * 45);
    this.node = new AudioWorkletNode(ctx, "crossbank-deck", {
      numberOfInputs: 0,
      numberOfOutputs: 1,
      outputChannelCount: [2],
    });
    this.node.port.onmessage = (e) => {
      const m = e.data;
      if (m.type === "pos") {
        this.consumed = m.consumed;
        this.written = m.written;
        this.loopPos = m.loopPos;
        this.playMode = m.mode;
        this.liveRate = m.rate;
        this.starved = m.starved;
      }
    };
    this.nes = this.makeNes();
    for (let i = 0; i < HISTORY; i++) this.history.push(CHANNELS.map(() => ({ on: false, midi: 0, vol: 0 })));
  }

  private makeNes() {
    return new NES({
      sampleRate: this.sampleRate,
      emulateSound: true,
      onFrame: (buf: Uint32Array) => {
        this.frameBuffer.set(buf);
        this.frameDirty = true;
      },
      onAudioSample: (l: number, r: number) => {
        if (this.bufN < this.bufL.length) {
          this.bufL[this.bufN] = l;
          this.bufR[this.bufN] = r;
          this.bufN++;
        }
      },
    });
  }

  get loaded() {
    return this.romData !== null;
  }

  async load(data: Uint8Array, name: string, bpm?: number) {
    this.romData = data;
    this.romName = name;
    this.bpm = bpm ?? 120;
    this.romHash = await hashBytes(data);
    this.nes = this.makeNes();
    this.nes.loadROM(data);
    this.patchApu();
    this.hotCues = [null, null, null, null];
    this.bpmFromUser = !!bpm;
    this.resetMusicState();
    this.tracks = [];
    this.trackBase = null;
    this.exitLoop();
    this.flush();
    this.paused = false;
    this.emit("loaded", undefined);
    this.emit("state", undefined);
  }

  reset() {
    if (!this.loaded) return;
    this.nes.reset();
    this.patchApu();
    this.flush();
    this.resetMusicState();
    this.emit("state", undefined);
  }

  private resetMusicState() {
    this.detector.reset();
    this.autopilot = this.autoStart ? new Autopilot() : null;
    this.releaseButton();
    this.silentRun = 999;
    this.soundStart = 0;
    this.stateRing = [];
    this.preMusic = null;
    this.musicFound = false;
    this.currentTrack = -1;
  }

  setAutoStart(on: boolean) {
    this.autoStart = on;
    if (!on) {
      this.autopilot = null;
      this.releaseButton();
    } else if (!this.musicFound) this.autopilot = new Autopilot();
    this.emit("state", undefined);
  }

  private releaseButton() {
    if (this.heldButton >= 0) this.nes.buttonUp(1, this.heldButton as any);
    this.heldButton = -1;
  }

  /** Per-frame music bookkeeping: autopilot presses, onset, auto cue/BPM. */
  private watchMusic() {
    const f = this.frameCount;
    if (f === this.releaseAt) this.releaseButton();
    const notes = apuNotes(this.nes);
    this.detector.push(notes);
    if (notes.length === 0) this.silentRun++;
    else {
      if (this.silentRun >= 30) this.soundStart = f;
      this.silentRun = 0;
    }
    // A cheap rolling history of save states (one a second, last 5 s), so we
    // can cue to just before the music started.
    if (!this.musicFound && f % 60 === 0) {
      this.stateRing.push({ frame: f, state: saveState(this.nes) });
      if (this.stateRing.length > 5) this.stateRing.shift();
    }
    if (this.autopilot && !this.autopilot.done) {
      const b = this.autopilot.step(this.detector, notes.length > 0);
      if (b !== null) {
        this.releaseButton();
        this.nes.buttonDown(1, b as any);
        this.heldButton = b;
        this.releaseAt = f + 6;
        this.emit("state", undefined);
      }
    }
    if (!this.musicFound && this.detector.isMusic) {
      this.musicFound = true;
      this.musicFrame = f;
      const before = [...this.stateRing].reverse().find((r) => r.frame <= this.soundStart - 20) ?? this.stateRing[0];
      this.preMusic = before?.state ?? null;
      this.stateRing = [];
      if (this.preMusic && !this.hotCues[0]) this.hotCues[0] = this.preMusic;
      this.emit("music", "Music found: cue 1 set");
      this.emit("state", undefined);
    }
    // Once the music has run for 8 seconds, estimate its tempo.
    if (this.musicFound && !this.bpmFromUser && f === this.musicFrame + 8 * 60) {
      const b = this.autoBpm();
      if (b) this.emit("music", `${b} BPM`);
    }
  }

  /** Jump to a track found by the scan. */
  playTrack(i: number) {
    const t = this.tracks[i];
    if (!t || !this.trackBase) return;
    this.restoreEmu(this.trackBase);
    if (t.addr >= 0) (this.nes as any).cpu.mem[t.addr] = t.value;
    this.currentTrack = i;
    this.autopilot = null;
    this.emit("state", undefined);
  }

  setScan(r: ScanResult | null) {
    this.tracks = r?.tracks ?? [];
    this.trackBase = r?.base ?? null;
    this.currentTrack = -1;
    this.emit("state", undefined);
  }

  /** Drop queued audio, e.g. after jumping to a save state. */
  private flush() {
    this.bufN = 0;
    this.produced = this.capture.written;
    this.consumed = this.produced;
    this.node.port.postMessage({ type: "flush", at: this.produced });
  }

  // Channel mutes: jsnes mixes channels with per-channel stereo weights, so we
  // wrap its weight calculation and zero the muted ones.
  private patchApu() {
    const papu = (this.nes as any).papu;
    if (!papu || papu.__crossbank) return;
    const orig = papu.updateStereoPos.bind(papu);
    const names = ["Square1", "Square2", "Triangle", "Noise", "DMC"];
    papu.updateStereoPos = () => {
      orig();
      names.forEach((n, i) => {
        if (this.mutes[i]) {
          papu[`stereoPosL${n}`] = 0;
          papu[`stereoPosR${n}`] = 0;
        }
      });
    };
    papu.__crossbank = true;
    papu.updateStereoPos();
  }

  setMute(i: number, muted: boolean) {
    this.mutes[i] = muted;
    (this.nes as any).papu?.updateStereoPos?.();
    this.emit("state", undefined);
  }

  solo(i: number) {
    const only = this.mutes.every((m, j) => (j === i ? !m : m));
    this.mutes = this.mutes.map((_, j) => (only ? false : j !== i));
    (this.nes as any).papu?.updateStereoPos?.();
    this.emit("state", undefined);
  }

  // ------------------------------------------------------------ pacing ---

  /** Run emulator frames until the worklet has enough audio queued. */
  pump() {
    if (!this.loaded || this.paused) return;
    const target = Math.max(2048, this.sampleRate * 0.06) + 512 * Math.max(1, this.liveRate);
    let frames = 0;
    while (this.produced - this.consumed < target && frames < 4) {
      this.stepFrame();
      frames++;
    }
  }

  private stepFrame() {
    this.bufN = 0;
    try {
      this.nes.frame();
    } catch (err) {
      console.warn(`deck ${this.id} crashed, resetting`, err);
      this.nes.reset();
      this.patchApu();
      return;
    }
    const n = this.bufN;
    if (n > 0) {
      const l = this.bufL.slice(0, n), r = this.bufR.slice(0, n);
      this.capture.write(l, r, n);
      this.node.port.postMessage({ type: "push", l, r }, [l.buffer, r.buffer]);
      this.produced += n;
    }
    this.frameCount++;
    this.watchMusic();
    this.recordApu();
    this.emit("frame", undefined);
  }

  private recordApu() {
    const p = (this.nes as any).papu;
    if (!p) return;
    const sq = (c: any): ChannelState => {
      const on = c.isEnabled && c.lengthCounter > 0 && c.progTimerMax > 7 && c.masterVolume > 0;
      const f = CPU_HZ / (16 * (c.progTimerMax + 1));
      return { on, midi: on ? 69 + 12 * Math.log2(f / 440) : 0, vol: c.masterVolume / 15 };
    };
    const t = p.triangle;
    const tOn = t.isEnabled && t.lengthCounter > 0 && t.linearCounter > 0 && t.progTimerMax > 1;
    const tf = CPU_HZ / (32 * (t.progTimerMax + 1));
    const nz = p.noise;
    const nOn = nz.isEnabled && nz.lengthCounter > 0 && nz.masterVolume > 0;
    const dmc = p.dmc;
    const dOn = dmc.isEnabled && (dmc.bytesRemaining > 0 || !dmc.silence);
    const row: ChannelState[] = [
      sq(p.square1),
      sq(p.square2),
      { on: tOn, midi: tOn ? 69 + 12 * Math.log2(tf / 440) : 0, vol: tOn ? 0.8 : 0 },
      { on: nOn, midi: nz.progTimerMax, vol: nz.masterVolume / 15 },
      { on: dOn, midi: dmc.outputLevel, vol: dOn ? 0.7 : 0 },
    ];
    this.history.push(row);
    if (this.history.length > HISTORY) this.history.shift();
  }

  // ------------------------------------------------------------- speed ---

  get effectiveSpeed() {
    if (this.braking) return 0;
    return this.speed * (this.screw ? 0.7 : 1);
  }

  get effectiveBpm() {
    return this.bpm * this.effectiveSpeed;
  }

  private sendRate(glide = 0.03) {
    this.node.port.postMessage({ type: "rate", value: this.effectiveSpeed, glide });
  }

  setSpeed(v: number) {
    this.speed = v;
    this.sendRate(0.05);
    this.emit("state", undefined);
  }

  toggleScrew() {
    this.screw = !this.screw;
    this.sendRate(this.screw ? 1.6 : 0.6);
    this.emit("state", undefined);
  }

  setBrake(on: boolean) {
    this.braking = on;
    this.sendRate(on ? 0.9 : 0.35);
    this.emit("state", undefined);
  }

  /** Spinback: the last 2 beats, reversed, spun up then wound down. */
  spinback() {
    const beats = 2;
    const len = (this.sampleRate * 60 * beats) / this.bpm;
    const now = this.audibleFrame;
    const buf = this.capture.slice(now - len, now);
    if (buf.l.length < 1024) return;
    this.node.port.postMessage({ type: "loopData", l: buf.l, r: buf.r });
    this.loopBuf = null;
    this.node.port.postMessage({ type: "play", mode: "loop", start: 0, end: buf.l.length, reverse: true });
    this.node.port.postMessage({ type: "rate", value: 2.6, glide: 0.005 });
    setTimeout(() => this.node.port.postMessage({ type: "rate", value: 0, glide: 0.45 }), 60);
    setTimeout(() => {
      this.loop = null;
      this.node.port.postMessage({ type: "play", mode: "live" });
      this.sendRate(0.01);
    }, 1300);
  }

  setBpm(v: number, fromUser = true) {
    if (fromUser) this.bpmFromUser = true;
    this.bpm = Math.max(40, Math.min(300, Math.round(v * 10) / 10));
    this.emit("state", undefined);
  }

  tap() {
    const t = performance.now();
    this.tapTimes = this.tapTimes.filter((x) => t - x < 3000);
    this.tapTimes.push(t);
    if (this.tapTimes.length >= 3) {
      const d = (this.tapTimes[this.tapTimes.length - 1] - this.tapTimes[0]) / (this.tapTimes.length - 1);
      // Taps follow what you hear, which is already sped up or slowed down.
      this.setBpm(60000 / d / Math.max(0.05, this.effectiveSpeed));
    }
  }

  autoBpm() {
    const secs = 8;
    const now = this.capture.written;
    const buf = this.capture.slice(now - this.sampleRate * secs, now);
    const bpm = estimateBpm(buf.l, this.sampleRate);
    if (bpm) this.setBpm(bpm, false);
    return bpm;
  }

  syncTo(other: Deck) {
    const target = other.effectiveBpm;
    if (!target) return;
    const s = target / this.bpm / (this.screw ? 0.7 : 1);
    this.setSpeed(Math.max(0.25, Math.min(2, s)));
  }

  // -------------------------------------------------------- loops/chops ---

  /** Absolute capture frame currently coming out of the speakers. */
  get audibleFrame() {
    return Math.floor(this.consumed);
  }

  get beatFrames() {
    return (this.sampleRate * 60) / this.bpm;
  }

  setLoop(beats: number) {
    const len = this.beatFrames * beats;
    const to = this.audibleFrame;
    const from = to - len;
    if (from < this.capture.oldest || len < 256) return;
    this.loop = { from, to, beats };
    this.sendLoopBuffer(from, to);
    this.chopPattern = null;
    this.resumeLoopOrLive();
    this.emit("state", undefined);
  }

  /** Use an arbitrary region (from the waveform, in absolute frames). */
  setLoopRegion(from: number, to: number) {
    from = Math.max(this.capture.oldest, Math.floor(from));
    to = Math.min(this.capture.written, Math.floor(to));
    if (to - from < 512) return;
    this.loop = { from, to, beats: (to - from) / this.beatFrames };
    this.sendLoopBuffer(from, to);
    this.chopPattern = null;
    this.resumeLoopOrLive();
    this.emit("state", undefined);
  }

  /** Load an external buffer (e.g. a register clip) as this deck's loop. */
  loadLoopAudio(l: Float32Array, r: Float32Array, bpm?: number) {
    if (bpm) this.bpm = bpm;
    this.loop = { from: -1, to: -1 + l.length, beats: l.length / this.beatFrames };
    this.loopBuf = { l: l.slice(), r: r.slice(), from: -1 };
    this.node.port.postMessage({ type: "loopData", l: this.loopBuf.l, r: this.loopBuf.r });
    this.chopPattern = null;
    this.resumeLoopOrLive();
    this.emit("state", undefined);
  }

  private sendLoopBuffer(from: number, to: number) {
    const b = this.capture.slice(from, to);
    this.loopBuf = b;
    this.node.port.postMessage({ type: "loopData", l: b.l.slice(), r: b.r.slice() });
  }

  exitLoop() {
    this.loop = null;
    this.chopPattern = null;
    this.heldPad = null;
    this.stutter = null;
    this.node.port.postMessage({ type: "play", mode: "live" });
    this.emit("state", undefined);
  }

  toggleReverse() {
    this.reverse = !this.reverse;
    this.resumeLoopOrLive(true);
    this.emit("state", undefined);
  }

  private resumeLoopOrLive(keepPos = false) {
    if (this.heldPad !== null || this.stutter !== null) return;
    if (!this.loop || !this.loopBuf) {
      if (this.reverse) {
        // Reverse with no loop: reverse the last bar.
        this.setLoop(4);
        return;
      }
      this.node.port.postMessage({ type: "play", mode: "live" });
      return;
    }
    if (this.chopPattern) {
      this.node.port.postMessage({
        type: "play",
        mode: "chop",
        start: 0,
        end: this.loopBuf.l.length,
        pattern: CHOP_PATTERNS[this.chopPattern],
        slices: 8,
        stepFrames: this.loopBuf.l.length / 8,
      });
      return;
    }
    this.node.port.postMessage({
      type: "play",
      mode: "loop",
      start: 0,
      end: this.loopBuf.l.length,
      reverse: this.reverse,
      keepPos,
    });
  }

  private ensureLoopForPads() {
    if (!this.loop) this.setLoop(8);
    return !!this.loopBuf;
  }

  padDown(i: number) {
    if (!this.loaded || !this.ensureLoopForPads()) return;
    this.heldPad = i;
    const len = this.loopBuf!.l.length;
    const sl = len / 8;
    this.node.port.postMessage({
      type: "play",
      mode: "loop",
      start: Math.floor(i * sl),
      end: Math.floor((i + 1) * sl),
      reverse: this.reverse,
    });
    this.emit("state", undefined);
  }

  padUp(i: number) {
    if (this.heldPad !== i) return;
    this.heldPad = null;
    this.resumeLoopOrLive(true);
    this.emit("state", undefined);
  }

  stutterDown(fraction: number) {
    if (!this.loaded) return;
    this.stutter = fraction;
    // fraction is a note value (1/4 = one beat).
    const frames = Math.max(256, this.beatFrames * 4 * fraction);
    const now = this.audibleFrame;
    const b = this.capture.slice(now - frames, now);
    if (b.l.length < 128) return;
    this.node.port.postMessage({ type: "loopData", l: b.l, r: b.r });
    this.node.port.postMessage({ type: "play", mode: "loop", start: 0, end: b.l.length });
    this.emit("state", undefined);
  }

  stutterUp() {
    if (this.stutter === null) return;
    this.stutter = null;
    // Restore the deck's loop buffer if it had one.
    if (this.loopBuf) this.node.port.postMessage({ type: "loopData", l: this.loopBuf.l.slice(), r: this.loopBuf.r.slice() });
    this.resumeLoopOrLive(false);
    this.emit("state", undefined);
  }

  setChop(name: string | null) {
    if (name && !this.ensureLoopForPads()) return;
    this.chopPattern = name;
    this.resumeLoopOrLive();
    this.emit("state", undefined);
  }

  // ------------------------------------------------------------ states ---

  hotCue(i: number, clear = false) {
    if (!this.loaded) return;
    if (clear) this.hotCues[i] = null;
    else if (!this.hotCues[i]) this.hotCues[i] = saveState(this.nes);
    else this.restoreEmu(this.hotCues[i]!);
    this.emit("state", undefined);
  }

  restoreEmu(state: object) {
    loadState(this.nes, state);
    this.patchApu();
    (this.nes as any).papu.updateStereoPos();
    this.flush();
  }

  snapshot(): DeckSnapshot | null {
    if (!this.loaded) return null;
    return {
      romHash: this.romHash,
      romName: this.romName,
      emu: saveState(this.nes),
      rate: this.speed,
      mutes: [...this.mutes],
      bpm: this.bpm,
    };
  }

  /** Returns false if the snapshot is for a different ROM than the one loaded. */
  restore(s: DeckSnapshot): boolean {
    if (!this.loaded || s.romHash !== this.romHash) return false;
    this.mutes = [...s.mutes];
    this.restoreEmu(s.emu);
    this.bpm = s.bpm;
    this.setSpeed(s.rate);
    this.emit("state", undefined);
    return true;
  }

  // ------------------------------------------------------------- input ---

  button(btn: number, down: boolean) {
    if (!this.loaded) return;
    // The player has taken over: stop auto-pressing.
    if (down && this.autopilot) {
      this.autopilot = null;
      this.releaseButton();
    }
    if (down) this.nes.buttonDown(1, btn as any);
    else this.nes.buttonUp(1, btn as any);
  }

  togglePause() {
    this.paused = !this.paused;
    this.node.port.postMessage({ type: "rate", value: this.paused ? 0 : this.effectiveSpeed, glide: 0.08 });
    this.emit("state", undefined);
  }
}

/** FNV-1a (two lanes): a stable ROM id that also works outside secure contexts. */
export async function hashBytes(data: Uint8Array): Promise<string> {
  let h1 = 0x811c9dc5, h2 = 0x01000193 ^ data.length;
  for (let i = 0; i < data.length; i++) {
    h1 = Math.imul(h1 ^ data[i], 0x01000193);
    h2 = Math.imul(h2 ^ data[i], 0x5bd1e995);
  }
  return (h1 >>> 0).toString(16).padStart(8, "0") + (h2 >>> 0).toString(16).padStart(8, "0");
}
