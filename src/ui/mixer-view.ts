import { Engine, XfCurve } from "../audio/engine";
import { DeckId } from "../deck";
import { btn, Fader, Knob } from "./controls";
import { ACCENT } from "./deck-view";
import { drawScope, levelOf } from "./viz";
import { download, h, toast } from "../util";

const pct = (v: number) => `${Math.round(v * 100)}`;
const eqFmt = (v: number) => (v <= -0.99 ? "KILL" : v < 0 ? `${(v * v * -40).toFixed(0)}dB` : `+${(v * 9).toFixed(1)}`);
const filterFmt = (v: number) => (Math.abs(v) < 0.02 ? "OFF" : v < 0 ? `LP${Math.round(-v * 100)}` : `HP${Math.round(v * 100)}`);

export class MixerView {
  readonly el: HTMLElement;
  private scope: HTMLCanvasElement;
  private meters: Record<DeckId, HTMLElement> = {} as any;
  private xf: Fader;
  private knobs: Record<string, Knob | Fader> = {};
  private recBtn: HTMLElement;
  private curveEls: Record<string, HTMLElement> = {};
  private scopeData = { t: new Float32Array(2048), f: new Uint8Array(1024) };
  private meterBuf = new Float32Array(1024);
  private bpmEl: HTMLElement;
  private recStart = 0;

  constructor(private engine: Engine) {
    const e = engine;
    this.scope = h("canvas.scope");
    this.bpmEl = h("span.master-bpm");

    const strip = (id: DeckId) => {
      const s = e.strips[id];
      const set = (k: keyof typeof s.values) => (v: number) => s.set(e.ctx, k, v);
      const color = ACCENT[id];
      const mk = (k: keyof typeof s.values, label: string, min: number, max: number, reset: number, bipolar: boolean, format: (v: number) => string, title?: string) =>
        (this.knobs[`${id}.${k}`] = new Knob({ label, min, max, value: s.values[k], reset, bipolar, format, onChange: set(k), color, title, midi: `${id}.${k}` }));
      const meter = h("div.meter", {}, h("div.meter-fill"));
      this.meters[id] = meter;
      const fader = new Fader({ label: "VOL", min: 0, max: 1, value: s.values.fader, reset: 0.8, format: pct, onChange: set("fader"), color, title: `Deck ${id} channel fader`, midi: `${id}.fader` });
      this.knobs[`${id}.fader`] = fader;
      const el = h(
        "div.strip",
        { class: `strip-${id}` },
        h("div.strip-id", {}, id),
        h(
          "div.knob-row",
          {},
          mk("high", "HI", -1, 1, 0, true, eqFmt, "High EQ (full left kills it)").el,
          mk("mid", "MID", -1, 1, 0, true, eqFmt, "Mid EQ (full left kills it)").el,
          mk("low", "LOW", -1, 1, 0, true, eqFmt, "Low EQ (full left kills it)").el,
        ),
        h(
          "div.knob-row",
          {},
          mk("trim", "TRIM", 0, 2, 1, false, (v) => `${(20 * Math.log10(Math.max(v, 0.001))).toFixed(0)}dB`).el,
          mk("filter", "FILTER", -1, 1, 0, true, filterFmt, "Left: low-pass sweep. Right: high-pass sweep.").el,
        ),
        h("div.fader-meter", {}, fader.el, meter),
      );
      el.style.setProperty("--accent", color);
      return el;
    };

    this.xf = new Fader(
      {
        label: "CROSSFADE",
        min: -1,
        max: 1,
        value: e.xfader,
        reset: 0,
        bipolar: true,
        format: (v) => (Math.abs(v) < 0.02 ? "A = B" : v < 0 ? `A ${Math.round(-v * 100)}` : `B ${Math.round(v * 100)}`),
        onChange: (v) => e.setXfader(v),
        midi: "xfader",
        color: "#ffc04d",
        title: "Crossfader (keys: Left/Right arrows, Shift to slam, Down to center)",
      },
      "h",
    );

    const curves = h("div.curves", {}, h("span.ctl-label", {}, "CURVE"));
    for (const c of ["smooth", "linear", "cut"] as XfCurve[]) {
      const b = btn(c.toUpperCase(), {
        midi: `curve.${c}`,
        title: { smooth: "Equal-power blend", linear: "Linear blend", cut: "Scratch cut: both decks full until the edges" }[c],
        onClick: () => {
          e.curve = c;
          e.applyMix();
        },
      });
      this.curveEls[c] = b;
      curves.append(b);
    }

    const fx = h(
      "div.fx",
      {},
      (this.knobs.echo = new Knob({ label: "ECHO", min: 0, max: 0.9, value: e.echo, reset: 0, format: pct, onChange: (v) => { e.echo = v; e.applyMix(); }, color: "#ffc04d", title: "Tempo-synced echo send", midi: "echo" })).el,
      (this.knobs.echoTime = new Knob({
        label: "TIME",
        min: 0,
        max: 4,
        value: 2,
        reset: 2,
        format: (v) => ["1/8", "3/16", "1/4", "3/8", "1/2"][Math.round(v)],
        onChange: (v) => { e.echoTime = [0.5, 0.75, 1, 1.5, 2][Math.round(v)]; e.applyMix(); },
        color: "#ffc04d",
        midi: "echoTime",
        title: "Echo time in beats of the master tempo",
      })).el,
      (this.knobs.crush = new Knob({ label: "CRUSH", min: 0, max: 1, value: e.crush, reset: 0, format: pct, onChange: (v) => { e.crush = v; e.applyMix(); }, color: "#ffc04d", title: "Bit-crush and downsample the master", midi: "crush" })).el,
      (this.knobs.master = new Knob({ label: "MASTER", min: 0, max: 1.2, value: e.masterVol, reset: 0.85, format: pct, onChange: (v) => { e.masterVol = v; e.applyMix(); }, color: "#ffffff", midi: "master" })).el,
    );

    this.recBtn = btn("REC", {
      cls: "rec",
      midi: "rec",
      title: "Record your set to an audio file",
      onClick: async () => {
        if (!e.recording) this.recStart = performance.now();
        const blob = await e.toggleRecording();
        if (blob) {
          const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-");
          download(blob, `crossbank-set-${stamp}.${blob.type.includes("ogg") ? "ogg" : blob.type.includes("mp4") ? "m4a" : "webm"}`);
          toast("Set saved to your downloads");
        }
        this.sync();
      },
    });

    this.el = h(
      "section.mixer",
      {},
      h("div.master-viz", {}, this.scope, h("div.master-readout", {}, h("span.ctl-label", {}, "MASTER"), this.bpmEl)),
      h("div.strips", {}, strip("A"), strip("B")),
      h("div.xf-wrap", {}, this.xf.el, curves),
      h("div.fx-wrap", {}, h("span.ctl-label.section", {}, "MASTER FX"), fx, this.recBtn),
    );
    e.on("mix", () => this.sync());
    this.sync();
  }

  sync() {
    const e = this.engine;
    this.xf.set(e.xfader);
    for (const id of ["A", "B"] as const) {
      const v = e.strips[id].values;
      for (const k of Object.keys(v) as (keyof typeof v)[]) this.knobs[`${id}.${k}`]?.set(v[k]);
    }
    this.knobs.echo.set(e.echo);
    this.knobs.crush.set(e.crush);
    this.knobs.master.set(e.masterVol);
    this.knobs.echoTime.set([0.5, 0.75, 1, 1.5, 2].indexOf(e.echoTime));
    for (const [c, b] of Object.entries(this.curveEls)) b.classList.toggle("on", e.curve === c);
    this.recBtn.classList.toggle("on", e.recording);
  }

  draw() {
    const e = this.engine;
    drawScope(this.scope, e.analyser, "#ffc04d", this.scopeData);
    for (const id of ["A", "B"] as const) {
      const lvl = levelOf(e.strips[id].analyser, this.meterBuf);
      const fill = this.meters[id].firstElementChild as HTMLElement;
      fill.style.transform = `scaleY(${Math.min(1, lvl * 1.4)})`;
      fill.classList.toggle("hot", lvl > 0.68);
    }
    const bpm = e.masterBpm;
    let txt = bpm ? `${bpm.toFixed(1)} BPM` : "";
    if (e.recording) {
      const s = Math.floor((performance.now() - this.recStart) / 1000);
      txt += `  REC ${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
    }
    this.bpmEl.textContent = txt;
  }
}
