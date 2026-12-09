// The mixer: two deck strips (trim, 3-band EQ, filter, fader), a crossfader,
// master FX (echo, crusher), a limiter, analysers for the visuals, a tap for
// grabbing register clips, and a recorder for the whole set.
import processorsUrl from "./processors.ts?worker&url";
import { Deck, DeckId } from "../deck";
import { clamp, Emitter } from "../util";

export type XfCurve = "smooth" | "linear" | "cut";

export class Strip {
  readonly trim: GainNode;
  readonly low: BiquadFilterNode;
  readonly mid: BiquadFilterNode;
  readonly high: BiquadFilterNode;
  readonly lp: BiquadFilterNode;
  readonly hp: BiquadFilterNode;
  readonly fader: GainNode;
  readonly xf: GainNode;
  readonly analyser: AnalyserNode;
  values = { trim: 1, low: 0, mid: 0, high: 0, filter: 0, fader: 0.8 };

  constructor(ctx: AudioContext, src: AudioNode, dest: AudioNode) {
    this.trim = ctx.createGain();
    this.low = Object.assign(ctx.createBiquadFilter(), { type: "lowshelf" });
    this.low.frequency.value = 220;
    this.mid = Object.assign(ctx.createBiquadFilter(), { type: "peaking" });
    this.mid.frequency.value = 1200;
    this.mid.Q.value = 0.8;
    this.high = Object.assign(ctx.createBiquadFilter(), { type: "highshelf" });
    this.high.frequency.value = 4200;
    this.lp = Object.assign(ctx.createBiquadFilter(), { type: "lowpass" });
    this.lp.frequency.value = 22000;
    this.lp.Q.value = 0.9;
    this.hp = Object.assign(ctx.createBiquadFilter(), { type: "highpass" });
    this.hp.frequency.value = 10;
    this.hp.Q.value = 0.9;
    this.fader = ctx.createGain();
    this.xf = ctx.createGain();
    this.analyser = ctx.createAnalyser();
    this.analyser.fftSize = 1024;
    src.connect(this.trim);
    this.trim.connect(this.low).connect(this.mid).connect(this.high).connect(this.lp).connect(this.hp);
    this.hp.connect(this.fader).connect(this.analyser);
    this.fader.connect(this.xf).connect(dest);
    this.apply(ctx);
  }

  set(ctx: AudioContext, k: keyof Strip["values"], v: number) {
    this.values[k] = v;
    this.apply(ctx);
  }

  private apply(ctx: AudioContext) {
    const t = ctx.currentTime, tc = 0.015;
    const v = this.values;
    this.trim.gain.setTargetAtTime(v.trim, t, tc);
    // EQ knobs are -1..1; full cut is a "kill" (-40 dB) like DJ isolators.
    const db = (x: number) => (x < 0 ? x * x * -40 : x * 9);
    this.low.gain.setTargetAtTime(db(v.low), t, tc);
    this.mid.gain.setTargetAtTime(db(v.mid), t, tc);
    this.high.gain.setTargetAtTime(db(v.high), t, tc);
    // One-knob filter: left = low-pass sweep down, right = high-pass sweep up.
    const f = v.filter;
    const lpHz = f < -0.02 ? 20000 * Math.pow(60 / 20000, -f) : 22000;
    const hpHz = f > 0.02 ? 15 * Math.pow(9000 / 15, f) : 10;
    this.lp.frequency.setTargetAtTime(lpHz, t, tc);
    this.hp.frequency.setTargetAtTime(hpHz, t, tc);
    const q = 0.9 + Math.abs(f) * 4;
    this.lp.Q.setTargetAtTime(f < 0 ? q : 0.7, t, tc);
    this.hp.Q.setTargetAtTime(f > 0 ? q : 0.7, t, tc);
    // Squared fader law feels natural.
    this.fader.gain.setTargetAtTime(v.fader * v.fader, t, tc);
  }
}

export interface MixState {
  strips: Record<DeckId, Strip["values"]>;
  xfader: number;
  curve: XfCurve;
  echo: number;
  echoTime: number;
  crush: number;
  master: number;
}

export class Engine extends Emitter<{ mix: void }> {
  ctx!: AudioContext;
  decks!: Record<DeckId, Deck>;
  strips!: Record<DeckId, Strip>;
  bus!: GainNode;
  crusher!: AudioWorkletNode;
  echoSend!: GainNode;
  delay!: DelayNode;
  feedback!: GainNode;
  master!: GainNode;
  limiter!: DynamicsCompressorNode;
  analyser!: AnalyserNode;
  tap!: AudioWorkletNode;
  regBus!: GainNode;
  recordDest!: MediaStreamAudioDestinationNode;
  xfader = 0; // -1 (A) .. 1 (B)
  curve: XfCurve = "smooth";
  echo = 0;
  echoTime = 0.75; // in beats
  crush = 0;
  masterVol = 0.85;
  private grabId = 0;
  private grabs = new Map<number, (v: { l: Float32Array; r: Float32Array }) => void>();
  private recorder: MediaRecorder | null = null;
  private recChunks: Blob[] = [];
  private regSource: AudioBufferSourceNode | null = null;

  async start() {
    this.ctx = new AudioContext({ latencyHint: "interactive" });
    await this.ctx.audioWorklet.addModule(processorsUrl);
    const ctx = this.ctx;

    this.bus = ctx.createGain();
    this.decks = { A: new Deck("A", ctx), B: new Deck("B", ctx) };
    this.strips = {
      A: new Strip(ctx, this.decks.A.node, this.bus),
      B: new Strip(ctx, this.decks.B.node, this.bus),
    };
    this.regBus = ctx.createGain();
    this.regBus.connect(this.bus);

    this.crusher = new AudioWorkletNode(ctx, "crossbank-crusher", { outputChannelCount: [2] });
    this.bus.connect(this.crusher);

    // Echo: a filtered feedback delay, sent from post-crusher.
    this.echoSend = ctx.createGain();
    this.delay = ctx.createDelay(4);
    this.feedback = ctx.createGain();
    const tone = Object.assign(ctx.createBiquadFilter(), { type: "bandpass" });
    tone.frequency.value = 1800;
    tone.Q.value = 0.5;
    this.crusher.connect(this.echoSend).connect(this.delay).connect(tone).connect(this.feedback).connect(this.delay);

    this.master = ctx.createGain();
    this.crusher.connect(this.master);
    tone.connect(this.master);
    this.limiter = Object.assign(ctx.createDynamicsCompressor(), {});
    this.limiter.threshold.value = -3;
    this.limiter.knee.value = 0;
    this.limiter.ratio.value = 20;
    this.limiter.attack.value = 0.002;
    this.limiter.release.value = 0.12;
    this.tap = new AudioWorkletNode(ctx, "crossbank-tap", { outputChannelCount: [2] });
    this.analyser = ctx.createAnalyser();
    this.analyser.fftSize = 2048;
    this.analyser.smoothingTimeConstant = 0.75;
    this.master.connect(this.limiter).connect(this.tap).connect(this.analyser).connect(ctx.destination);
    this.recordDest = ctx.createMediaStreamDestination();
    this.tap.connect(this.recordDest);
    this.tap.port.onmessage = (e) => {
      const cb = this.grabs.get(e.data.id);
      this.grabs.delete(e.data.id);
      cb?.(e.data);
    };
    this.applyMix();
  }

  get rate() {
    return this.ctx.sampleRate;
  }

  /** Tempo the master clock follows: whichever deck the crossfader favours. */
  get masterBpm() {
    const d = this.xfader <= 0 ? this.decks.A : this.decks.B;
    return d.loaded ? d.effectiveBpm : (this.decks.A.loaded ? this.decks.A : this.decks.B).effectiveBpm;
  }

  xfGains(): [number, number] {
    const x = (this.xfader + 1) / 2; // 0..1
    switch (this.curve) {
      case "linear":
        return [1 - x, x];
      case "cut": {
        // Scratch curve: both full except at the very edges.
        const a = x > 0.95 ? (1 - x) / 0.05 : 1;
        const b = x < 0.05 ? x / 0.05 : 1;
        return [a, b];
      }
      default:
        return [Math.cos((x * Math.PI) / 2), Math.sin((x * Math.PI) / 2)];
    }
  }

  applyMix() {
    const t = this.ctx.currentTime;
    const [a, b] = this.xfGains();
    this.strips.A.xf.gain.setTargetAtTime(a, t, 0.008);
    this.strips.B.xf.gain.setTargetAtTime(b, t, 0.008);
    this.echoSend.gain.setTargetAtTime(this.echo, t, 0.02);
    this.feedback.gain.setTargetAtTime(0.25 + this.echo * 0.5, t, 0.02);
    const beat = 60 / Math.max(40, this.masterBpm || 120);
    this.delay.delayTime.setTargetAtTime(clamp(beat * this.echoTime, 0.01, 3.9), t, 0.05);
    this.crusher.parameters.get("amount")!.setTargetAtTime(this.crush, t, 0.02);
    this.master.gain.setTargetAtTime(this.masterVol, t, 0.02);
    this.emit("mix", undefined);
  }

  setXfader(v: number) {
    this.xfader = clamp(v, -1, 1);
    this.applyMix();
  }

  mixState(): MixState {
    return {
      strips: { A: { ...this.strips.A.values }, B: { ...this.strips.B.values } },
      xfader: this.xfader,
      curve: this.curve,
      echo: this.echo,
      echoTime: this.echoTime,
      crush: this.crush,
      master: this.masterVol,
    };
  }

  restoreMix(m: MixState) {
    for (const id of ["A", "B"] as const) {
      Object.assign(this.strips[id].values, m.strips[id]);
      this.strips[id].set(this.ctx, "trim", m.strips[id].trim);
    }
    this.xfader = m.xfader;
    this.curve = m.curve;
    this.echo = m.echo;
    this.echoTime = m.echoTime;
    this.crush = m.crush;
    this.masterVol = m.master;
    this.applyMix();
  }

  /** The last `seconds` of the master output. */
  grab(seconds: number): Promise<{ l: Float32Array; r: Float32Array }> {
    const id = ++this.grabId;
    return new Promise((res) => {
      this.grabs.set(id, res);
      this.tap.port.postMessage({ type: "grab", id, seconds });
    });
  }

  playClip(l: Float32Array, r: Float32Array, loop: boolean, onEnd?: () => void) {
    this.stopClip();
    const buf = this.ctx.createBuffer(2, l.length, this.rate);
    buf.copyToChannel(l as Float32Array<ArrayBuffer>, 0);
    buf.copyToChannel(r as Float32Array<ArrayBuffer>, 1);
    const src = this.ctx.createBufferSource();
    src.buffer = buf;
    src.loop = loop;
    src.connect(this.regBus);
    src.onended = () => {
      if (this.regSource === src) this.regSource = null;
      onEnd?.();
    };
    src.start();
    this.regSource = src;
  }

  stopClip() {
    if (this.regSource) {
      const s = this.regSource;
      this.regSource = null;
      try {
        s.stop();
      } catch {
        /* already stopped */
      }
    }
  }

  get recording() {
    return this.recorder?.state === "recording";
  }

  toggleRecording(): Promise<Blob | null> {
    if (this.recorder && this.recorder.state === "recording") {
      return new Promise((res) => {
        this.recorder!.onstop = () => {
          const blob = new Blob(this.recChunks, { type: this.recorder!.mimeType });
          this.recorder = null;
          res(blob);
        };
        this.recorder!.stop();
      });
    }
    const mime = ["audio/webm;codecs=opus", "audio/ogg;codecs=opus", "audio/webm", "audio/mp4"].find((m) =>
      MediaRecorder.isTypeSupported(m),
    );
    this.recorder = new MediaRecorder(this.recordDest.stream, mime ? { mimeType: mime, audioBitsPerSecond: 256000 } : {});
    this.recChunks = [];
    this.recorder.ondataavailable = (e) => e.data.size && this.recChunks.push(e.data);
    this.recorder.start(1000);
    return Promise.resolve(null);
  }
}
