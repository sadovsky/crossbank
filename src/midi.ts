// MIDI learn: any knob, fader or button can be bound to a controller CC or
// note. Press MIDI, click a control, then move/press something on your
// controller. Right-click a control while learning to unbind it.
import { store } from "./store";
import { Emitter, toast } from "./util";

type Target =
  | { kind: "range"; el: HTMLElement; set: (norm: number) => void }
  | { kind: "button"; el: HTMLElement; press: (down: boolean) => void };

class Midi extends Emitter<{ change: void }> {
  private targets = new Map<string, Target>();
  private bindings = new Map<string, string>(); // midi key -> target id
  private access: MIDIAccess | null = null;
  learning = false;
  private armed: string | null = null;
  inputs: string[] = [];

  constructor() {
    super();
    store
      .getPref<[string, string][]>("midi")
      .then((b) => {
        if (b) this.bindings = new Map(b);
        this.decorate();
      })
      .catch(() => {});
    // Capture clicks on mappable controls while learning.
    document.addEventListener(
      "pointerdown",
      (e) => {
        if (!this.learning) return;
        const el = (e.target as HTMLElement).closest<HTMLElement>("[data-midi]");
        if (!el) return;
        e.preventDefault();
        e.stopPropagation();
        if (e.button === 2) {
          this.unbind(el.dataset.midi!);
          return;
        }
        this.arm(el.dataset.midi!);
      },
      true,
    );
    document.addEventListener(
      "contextmenu",
      (e) => {
        if (this.learning && (e.target as HTMLElement).closest("[data-midi]")) e.preventDefault();
      },
      true,
    );
    document.addEventListener("click", (e) => this.learning && (e.target as HTMLElement).closest("[data-midi]") && e.stopPropagation(), true);
  }

  register(id: string, t: Target) {
    this.targets.set(id, t);
    t.el.dataset.midi = id;
    this.decorateOne(id);
  }

  async enable() {
    if (this.access) return true;
    if (!navigator.requestMIDIAccess) {
      toast("Web MIDI isn't available in this browser (try Chrome or Edge)", "warn");
      return false;
    }
    try {
      this.access = await navigator.requestMIDIAccess();
    } catch {
      toast("MIDI access was blocked", "warn");
      return false;
    }
    const hook = () => {
      this.inputs = [];
      this.access!.inputs.forEach((inp) => {
        this.inputs.push(inp.name ?? "MIDI input");
        inp.onmidimessage = (m) => this.onMessage(m.data!);
      });
      this.emit("change", undefined);
    };
    this.access.onstatechange = hook;
    hook();
    return true;
  }

  async toggleLearn() {
    if (!(await this.enable())) return;
    this.learning = !this.learning;
    this.armed = null;
    document.body.classList.toggle("midi-learn", this.learning);
    document.querySelectorAll(".midi-armed").forEach((e) => e.classList.remove("midi-armed"));
    if (this.learning)
      toast(this.inputs.length ? `MIDI learn: click a control, then move a knob on ${this.inputs[0]}` : "MIDI learn: no controller found yet, plug one in");
    this.emit("change", undefined);
  }

  private arm(id: string) {
    this.armed = id;
    document.querySelectorAll(".midi-armed").forEach((e) => e.classList.remove("midi-armed"));
    this.targets.get(id)?.el.classList.add("midi-armed");
  }

  private unbind(id: string) {
    for (const [k, v] of this.bindings) if (v === id) this.bindings.delete(k);
    this.save();
    this.decorateOne(id);
  }

  private save() {
    store.setPref("midi", [...this.bindings]).catch(() => {});
  }

  private onMessage(d: Uint8Array) {
    const status = d[0] & 0xf0, ch = d[0] & 0x0f;
    let key: string, value: number, isNote = false;
    if (status === 0xb0) {
      key = `cc:${ch}:${d[1]}`;
      value = d[2] / 127;
    } else if (status === 0x90 || status === 0x80) {
      key = `note:${ch}:${d[1]}`;
      value = status === 0x90 && d[2] > 0 ? 1 : 0;
      isNote = true;
    } else return;

    if (this.learning && this.armed) {
      if (isNote && value === 0) return; // bind on note-on only
      for (const [k, v] of this.bindings) if (v === this.armed) this.bindings.delete(k);
      this.bindings.set(key, this.armed);
      this.save();
      const id = this.armed;
      this.targets.get(id)?.el.classList.remove("midi-armed");
      this.decorateOne(id);
      this.armed = null;
      toast(`Bound ${key.replace(/:/g, " ")} to ${id}`);
      return;
    }
    const id = this.bindings.get(key);
    const t = id && this.targets.get(id);
    if (!t) return;
    if (t.kind === "range") t.set(value);
    else t.press(value >= 0.5);
  }

  private decorate() {
    for (const id of this.targets.keys()) this.decorateOne(id);
  }

  private decorateOne(id: string) {
    const t = this.targets.get(id);
    if (!t) return;
    const bound = [...this.bindings.values()].includes(id);
    t.el.classList.toggle("midi-bound", bound);
  }
}

export const midi = new Midi();
