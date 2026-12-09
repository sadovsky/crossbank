// Hardware-style controls: knobs, faders and buttons. Drag vertically (or
// horizontally on the crossfader), scroll to nudge, double-click to reset,
// hold Shift for fine moves.
import { clamp, h } from "../util";
import { midi } from "../midi";

interface RangeOpts {
  label: string;
  min: number;
  max: number;
  value: number;
  reset?: number;
  bipolar?: boolean;
  format?: (v: number) => string;
  onChange: (v: number) => void;
  color?: string;
  title?: string;
  /** MIDI-learn id, e.g. "A.speed". */
  midi?: string;
}

abstract class RangeControl {
  el!: HTMLElement;
  protected v: number;
  protected o: RangeOpts;
  constructor(o: RangeOpts) {
    this.o = o;
    this.v = o.value;
  }
  /** Subclasses call this at the end of their constructor, once their fields exist. */
  protected mount() {
    this.el = this.build();
    this.render();
    if (this.o.midi)
      midi.register(this.o.midi, {
        kind: "range",
        el: this.el,
        set: (n) => this.set(this.o.min + n * (this.o.max - this.o.min), true),
      });
  }
  protected abstract build(): HTMLElement;
  protected abstract render(): void;
  get value() {
    return this.v;
  }
  set(v: number, notify = false) {
    const nv = clamp(v, this.o.min, this.o.max);
    if (nv === this.v) return;
    this.v = nv;
    this.render();
    if (notify) this.o.onChange(this.v);
  }
  protected norm() {
    return (this.v - this.o.min) / (this.o.max - this.o.min);
  }
  protected attachDrag(target: HTMLElement, axis: "x" | "y", pixels: number | (() => number)) {
    target.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      target.setPointerCapture(e.pointerId);
      const px = typeof pixels === "function" ? pixels() : pixels;
      const start = axis === "y" ? e.clientY : e.clientX;
      const startV = this.v;
      const range = this.o.max - this.o.min;
      const move = (ev: PointerEvent) => {
        const pos = axis === "y" ? ev.clientY : ev.clientX;
        const d = axis === "y" ? start - pos : pos - start;
        const fine = ev.shiftKey ? 0.2 : 1;
        this.set(startV + (d / px) * range * fine, true);
      };
      const up = () => {
        target.removeEventListener("pointermove", move);
        target.removeEventListener("pointerup", up);
        target.removeEventListener("pointercancel", up);
      };
      target.addEventListener("pointermove", move);
      target.addEventListener("pointerup", up);
      target.addEventListener("pointercancel", up);
    });
    target.addEventListener(
      "wheel",
      (e) => {
        e.preventDefault();
        const step = (this.o.max - this.o.min) * (e.shiftKey ? 0.005 : 0.03);
        this.set(this.v + (e.deltaY < 0 ? step : -step) * (axis === "x" && e.deltaX ? -1 : 1), true);
      },
      { passive: false },
    );
    target.addEventListener("dblclick", () => this.set(this.o.reset ?? this.o.value, true));
  }
}

export class Knob extends RangeControl {
  private arc!: SVGPathElement;
  private dot!: SVGCircleElement;
  private readout!: HTMLElement;
  constructor(o: RangeOpts) {
    super(o);
    this.mount();
  }

  protected build() {
    const ns = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(ns, "svg");
    svg.setAttribute("viewBox", "0 0 48 48");
    const track = document.createElementNS(ns, "path");
    track.setAttribute("d", arcPath(-135, 135));
    track.setAttribute("class", "knob-track");
    this.arc = document.createElementNS(ns, "path");
    this.arc.setAttribute("class", "knob-arc");
    if (this.o.color) this.arc.style.stroke = this.o.color;
    const cap = document.createElementNS(ns, "circle");
    cap.setAttribute("cx", "24");
    cap.setAttribute("cy", "24");
    cap.setAttribute("r", "13");
    cap.setAttribute("class", "knob-cap");
    this.dot = document.createElementNS(ns, "circle");
    this.dot.setAttribute("r", "2.2");
    this.dot.setAttribute("class", "knob-dot");
    svg.append(track, this.arc, cap, this.dot);
    this.readout = h("span.ctl-readout");
    const el = h("div.knob", { title: this.o.title ?? `${this.o.label} (drag, scroll, double-click to reset)` }, svg as any, h("span.ctl-label", {}, this.o.label), this.readout);
    this.attachDrag(el, "y", 160);
    return el;
  }

  protected render() {
    const n = this.norm();
    const ang = -135 + n * 270;
    const from = this.o.bipolar ? 0 : -135;
    this.arc.setAttribute("d", Math.abs(ang - from) < 0.5 ? "" : arcPath(Math.min(from, ang), Math.max(from, ang)));
    const r = (ang - 90) * (Math.PI / 180);
    this.dot.setAttribute("cx", String(24 + Math.cos(r) * 9));
    this.dot.setAttribute("cy", String(24 + Math.sin(r) * 9));
    this.readout.textContent = this.o.format ? this.o.format(this.v) : this.v.toFixed(2);
  }
}

function arcPath(a0: number, a1: number) {
  const p = (a: number) => {
    const r = ((a - 90) * Math.PI) / 180;
    return `${(24 + Math.cos(r) * 19).toFixed(2)} ${(24 + Math.sin(r) * 19).toFixed(2)}`;
  };
  const large = a1 - a0 > 180 ? 1 : 0;
  return `M ${p(a0)} A 19 19 0 ${large} 1 ${p(a1)}`;
}

export class Fader extends RangeControl {
  private thumb!: HTMLElement;
  private fill!: HTMLElement;
  private readout!: HTMLElement;
  private orient: "v" | "h";
  constructor(o: RangeOpts, orient: "v" | "h" = "v") {
    super(o);
    this.orient = orient;
    this.mount();
  }
  protected build() {
    this.thumb = h("div.fader-thumb");
    this.fill = h("div.fader-fill");
    if (this.o.color) this.fill.style.background = this.o.color;
    const track = h("div.fader-track", {}, this.fill, this.thumb);
    this.readout = h("span.ctl-readout");
    const el = h(
      "div.fader",
      { class: this.orient === "h" ? "horizontal" : "vertical", title: this.o.title ?? `${this.o.label} (drag, scroll, double-click to reset)` },
      h("span.ctl-label", {}, this.o.label),
      track,
      this.readout,
    );
    const len = () => ((this.orient === "v" ? track.clientHeight : track.clientWidth) || 120) - 14;
    // Click on the track jumps there; drag from anywhere moves relatively.
    track.addEventListener("pointerdown", (e) => {
      if (e.target === this.thumb) return;
      const rect = track.getBoundingClientRect();
      const n = this.orient === "v" ? 1 - (e.clientY - rect.top) / rect.height : (e.clientX - rect.left) / rect.width;
      this.set(this.o.min + n * (this.o.max - this.o.min), true);
    });
    this.attachDrag(track, this.orient === "v" ? "y" : "x", len);
    return el;
  }
  protected render() {
    const n = this.norm();
    if (this.orient === "v") {
      this.thumb.style.bottom = `calc(${n * 100}% - ${n * 14}px)`;
      const c = this.o.bipolar ? 0.5 : 0;
      this.fill.style.bottom = `${Math.min(c, n) * 100}%`;
      this.fill.style.height = `${Math.abs(n - c) * 100}%`;
    } else {
      this.thumb.style.left = `calc(${n * 100}% - ${n * 28}px)`;
      const c = this.o.bipolar ? 0.5 : 0;
      this.fill.style.left = `${Math.min(c, n) * 100}%`;
      this.fill.style.width = `${Math.abs(n - c) * 100}%`;
    }
    this.readout.textContent = this.o.format ? this.o.format(this.v) : this.v.toFixed(2);
  }
}

/** A button that can be momentary (down/up), a toggle, or a plain click. */
export function btn(
  label: string,
  opts: {
    title?: string;
    cls?: string;
    onClick?: (e: MouseEvent) => void;
    onDown?: (e: PointerEvent) => void;
    onUp?: (e: PointerEvent) => void;
    midi?: string;
  } = {},
) {
  const b = h("button.btn", { class: opts.cls, title: opts.title, type: "button" }, label);
  if (opts.onClick) b.addEventListener("click", opts.onClick);
  if (opts.onDown || opts.onUp) {
    let held = false;
    b.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      held = true;
      b.setPointerCapture(e.pointerId);
      b.classList.add("held");
      opts.onDown?.(e);
    });
    const release = (e: PointerEvent) => {
      if (!held) return;
      held = false;
      b.classList.remove("held");
      opts.onUp?.(e);
    };
    b.addEventListener("pointerup", release);
    b.addEventListener("pointercancel", release);
  }
  if (opts.midi) {
    const fake = {} as any;
    midi.register(opts.midi, {
      kind: "button",
      el: b,
      press: (down) => {
        if (opts.onDown || opts.onUp) {
          b.classList.toggle("held", down);
          if (down) opts.onDown?.(fake);
          else opts.onUp?.(fake);
        } else if (down) opts.onClick?.(fake);
      },
    });
  }
  return b;
}
