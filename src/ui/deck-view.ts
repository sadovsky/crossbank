import { Deck, CHANNELS, CHOP_PATTERNS } from "../deck";
import { btn, Fader } from "./controls";
import { drawPianoRoll, drawWaveform, noteName, ScreenView, WaveView, waveGeometry, CH_COLORS, fitCanvas } from "./viz";
import { h, toast } from "../util";

export const ACCENT = { A: "#36f2c4", B: "#ff5ea8" } as const;

export interface DeckViewHooks {
  onLoadFile: (deck: Deck, file: File) => void;
  onOpenCrate: (deck: Deck) => void;
  onFocusGame: (deck: Deck | null) => void;
  onScan: (deck: Deck) => void;
  other: () => Deck;
}

export const PAD_KEYS = {
  A: ["Digit1", "Digit2", "Digit3", "Digit4", "Digit5", "Digit6", "Digit7", "Digit8"],
  B: ["KeyQ", "KeyW", "KeyE", "KeyR", "KeyT", "KeyY", "KeyU", "KeyI"],
};

export class DeckView {
  readonly el: HTMLElement;
  readonly screen: ScreenView;
  private roll: HTMLCanvasElement;
  private wave: HTMLCanvasElement;
  private view: WaveView = { span: 10, sel: null };
  private title: HTMLElement;
  private bpmEl: HTMLElement;
  private speedFader: Fader;
  private chMeters: { bar: HTMLElement; note: HTMLElement; btn: HTMLElement }[] = [];
  private pads: HTMLElement[] = [];
  private stateEls: Record<string, HTMLElement> = {};
  private cueEls: HTMLElement[] = [];
  private chopEls: Record<string, HTMLElement> = {};
  private loopEls: Record<number, HTMLElement> = {};
  private statusEl: HTMLElement;
  private trackRow: HTMLElement;
  private scanBtn: HTMLElement;
  private trackSig = "";
  readonly accent: string;

  constructor(readonly deck: Deck, hooks: DeckViewHooks) {
    const id = deck.id;
    this.accent = ACCENT[id];
    const canvas = h("canvas.screen", { title: "Click to play this game with keyboard or gamepad (Esc to release)" });
    this.screen = new ScreenView(canvas);
    this.roll = h("canvas.roll");
    this.wave = h("canvas.wave", { title: "Drag to set a loop region. Scroll to zoom." });
    this.title = h("div.deck-title", {}, "NO CART");
    this.bpmEl = h("div.bpm", { title: "Deck tempo (BPM at 1.00x). Scroll to adjust, double-click to edit." }, "120.0");
    this.statusEl = h("div.deck-status");

    const fileInput = h("input", { type: "file", accept: ".nes,.NES", hidden: true }) as HTMLInputElement;
    fileInput.addEventListener("change", () => {
      const f = fileInput.files?.[0];
      if (f) hooks.onLoadFile(deck, f);
      fileInput.value = "";
    });

    const header = h(
      "div.deck-head",
      {},
      h("div.deck-letter", {}, id),
      h("div.deck-meta", {}, this.title, this.statusEl),
      btn("LOAD", { title: "Load a .nes ROM file (or drop one on the deck)", onClick: () => fileInput.click() }),
      btn("CRATE", { title: "Pick from your ROM crate", onClick: () => hooks.onOpenCrate(deck) }),
      (this.stateEls.pause = btn("PAUSE", { midi: `${id}.pause`, title: "Pause / resume emulation", onClick: () => deck.togglePause() })),
      btn("RESET", { midi: `${id}.reset`, title: "Power-cycle the console", onClick: () => deck.reset() }),
      fileInput,
    );

    // Channel strip: per-APU-channel meters with mute (click) / solo (right-click).
    const chStrip = h("div.channels");
    CHANNELS.forEach((name, i) => {
      const bar = h("div.ch-bar");
      bar.style.background = CH_COLORS[i];
      const note = h("span.ch-note", {}, "--");
      const b = h(
        "button.ch",
        {
          type: "button",
          title: `${name}: click to mute, right-click to solo (keys: Shift+${id === "A" ? "1-5" : "Q-T"})`,
          onclick: () => deck.setMute(i, !deck.mutes[i]),
          oncontextmenu: (e: Event) => {
            e.preventDefault();
            deck.solo(i);
          },
        },
        h("span.ch-name", {}, name.replace("PULSE ", "PLS").replace("TRIANGLE", "TRI").replace("NOISE", "NOI")),
        h("div.ch-meter", {}, bar),
        note,
      );
      b.style.setProperty("--ch", CH_COLORS[i]);
      this.chMeters.push({ bar, note, btn: b });
      chStrip.append(b);
    });

    const screenWrap = h("div.screen-wrap", {}, canvas, h("div.scanlines"), h("div.focus-badge", {}, "PLAYING  -  ESC TO RELEASE"));
    canvas.addEventListener("click", () => hooks.onFocusGame(deck));

    // Speed / screw.
    this.speedFader = new Fader(
      {
        label: "SPEED",
        min: 0.25,
        max: 2,
        value: 1,
        reset: 1,
        bipolar: false,
        color: this.accent,
        format: (v) => `${v.toFixed(2)}x`,
        onChange: (v) => deck.setSpeed(v),
        midi: `${id}.speed`,
        title: "Playback speed: pitch and tempo together, like a turntable. Double-click for 1.00x.",
      },
      "h",
    );

    const transport = h(
      "div.row.transport",
      {},
      this.speedFader.el,
      (this.stateEls.screw = btn("SCREW", { midi: `${id}.screw`, title: "Chopped & screwed: glide down to 0.70x (toggle)", onClick: () => deck.toggleScrew() })),
      (this.stateEls.brake = btn("BRAKE", { midi: `${id}.brake`, title: "Hold: turntable brake to a stop", onDown: () => deck.setBrake(true), onUp: () => deck.setBrake(false) })),
      btn("SPIN", { midi: `${id}.spin`, title: "Spinback: rewind the last 2 beats", onClick: () => deck.spinback() }),
      (this.stateEls.rev = btn("REV", { midi: `${id}.rev`, title: "Reverse (loops the last bar if no loop is set)", onClick: () => deck.toggleReverse() })),
    );

    const tempo = h(
      "div.row.tempo",
      {},
      h("div.bpm-box", {}, h("span.ctl-label", {}, "BPM"), this.bpmEl),
      btn("TAP", { midi: `${id}.tap`, title: "Tap along to set the tempo", onClick: () => deck.tap() }),
      btn("AUTO", {
        title: "Detect tempo from the last 8 seconds",
        onClick: () => {
          const b = deck.autoBpm();
          toast(b ? `Deck ${id}: ${b} BPM` : `Deck ${id}: couldn't find a beat`);
        },
      }),
      btn("SYNC", { midi: `${id}.sync`, title: "Match speed to the other deck's tempo", onClick: () => deck.syncTo(hooks.other()) }),
      h("span.sep"),
      ...this.cueButtons(),
    );
    this.bpmEl.addEventListener("wheel", (e) => {
      e.preventDefault();
      deck.setBpm(deck.bpm + (e.deltaY < 0 ? 1 : -1) * (e.shiftKey ? 0.1 : 1));
    }, { passive: false });
    this.bpmEl.addEventListener("dblclick", () => {
      const v = prompt(`Deck ${id} BPM`, String(deck.bpm));
      if (v && !isNaN(+v)) deck.setBpm(+v);
    });

    const loops = h("div.row.loops", {}, h("span.ctl-label", {}, "LOOP"));
    for (const beats of [1, 2, 4, 8, 16]) {
      const b = btn(String(beats), { midi: `${id}.loop${beats}`, title: `Loop the last ${beats} beat${beats > 1 ? "s" : ""}`, onClick: () => deck.setLoop(beats) });
      this.loopEls[beats] = b;
      loops.append(b);
    }
    loops.append(btn("EXIT", { midi: `${id}.exit`, title: "Back to the live game audio", cls: "exit", onClick: () => deck.exitLoop() }));
    loops.append(h("span.sep"), h("span.ctl-label", {}, "STUTTER"));
    for (const [label, frac] of [["1/2", 1 / 2], ["1/4", 1 / 4], ["1/8", 1 / 8], ["1/16", 1 / 16], ["1/32", 1 / 32]] as const) {
      loops.append(btn(label, { midi: `${id}.stutter${label.replace("/", "_")}`, title: `Hold: repeat the last ${label} note`, cls: "stut", onDown: () => deck.stutterDown(frac), onUp: () => deck.stutterUp() }));
    }

    const padRow = h("div.pads");
    for (let i = 0; i < 8; i++) {
      const key = PAD_KEYS[id][i].replace("Digit", "").replace("Key", "");
      const p = btn("", {
        cls: "pad",
        midi: `${id}.pad${i + 1}`,
        title: `Slice ${i + 1}: hold to play it (key ${key})`,
        onDown: () => deck.padDown(i),
        onUp: () => deck.padUp(i),
      });
      p.append(h("span.pad-n", {}, String(i + 1)), h("span.pad-k", {}, key));
      this.pads.push(p);
      padRow.append(p);
    }

    const chops = h("div.row.chops", {}, h("span.ctl-label", {}, "CHOP"));
    for (const name of Object.keys(CHOP_PATTERNS)) {
      const b = btn(name, {
        midi: `${id}.chop.${name}`,
        title: `Re-sequence the loop's 8 slices: ${CHOP_PATTERNS[name].map((x) => (x < 0 ? "-" : x + 1)).join(" ")}`,
        onClick: () => deck.setChop(deck.chopPattern === name ? null : name),
      });
      this.chopEls[name] = b;
      chops.append(b);
    }

    this.scanBtn = btn("FIND MUSIC", {
      midi: `${id}.scan`,
      title: "Search the cartridge for its songs (about 10 s, in the background; click again to cancel). Tip: play into the game first so the scan starts from where you are.",
      onClick: () => hooks.onScan(deck),
    });
    this.stateEls.auto = btn("AUTO-START", {
      title: "While the game is silent, tap Start, then A, until music plays. Stops as soon as you press a game button.",
      onClick: () => deck.setAutoStart(!deck.autoStart),
    });
    this.trackRow = h("div.tracks");
    const music = h("div.row.music", {}, h("span.ctl-label", {}, "MUSIC"), this.stateEls.auto, this.scanBtn, this.trackRow);

    this.el = h(
      "section.deck",
      { class: `deck-${id}` },
      header,
      h("div.deck-top", {}, screenWrap, h("div.deck-side", {}, chStrip, this.roll)),
      this.wave,
      transport,
      tempo,
      loops,
      padRow,
      chops,
      music,
    );
    this.el.style.setProperty("--accent", this.accent);

    // Drop a ROM anywhere on the deck.
    this.el.addEventListener("dragover", (e) => {
      e.preventDefault();
      this.el.classList.add("drop");
    });
    this.el.addEventListener("dragleave", () => this.el.classList.remove("drop"));
    this.el.addEventListener("drop", (e) => {
      e.preventDefault();
      this.el.classList.remove("drop");
      const f = e.dataTransfer?.files?.[0];
      if (f) hooks.onLoadFile(deck, f);
    });

    this.wireWaveform();
    deck.on("state", () => this.sync());
    deck.on("loaded", () => this.sync());
    this.sync();
  }

  private cueButtons() {
    const out: HTMLElement[] = [h("span.ctl-label", {}, "CUE")];
    for (let i = 0; i < 4; i++) {
      const b = btn(String(i + 1), {
        cls: "cue",
        midi: `${this.deck.id}.cue${i + 1}`,
        title: `Hot cue ${i + 1}: first press saves the game state here, later presses jump back. Shift-click clears.`,
        onClick: (e) => this.deck.hotCue(i, e.shiftKey),
      });
      this.cueEls.push(b);
      out.push(b);
    }
    return out;
  }

  private wireWaveform() {
    const c = this.wave;
    const frameAt = (e: PointerEvent) => {
      const r = c.getBoundingClientRect();
      const x = ((e.clientX - r.left) / r.width) * c.width;
      return waveGeometry(c, this.deck, this.view).fOf(x);
    };
    c.addEventListener("pointerdown", (e) => {
      if (!this.deck.loaded) return;
      c.setPointerCapture(e.pointerId);
      const a = frameAt(e);
      this.view.sel = [a, a];
      const move = (ev: PointerEvent) => {
        if (this.view.sel) this.view.sel[1] = Math.min(frameAt(ev), this.deck.audibleFrame);
      };
      const up = () => {
        c.removeEventListener("pointermove", move);
        c.removeEventListener("pointerup", up);
        const sel = this.view.sel;
        this.view.sel = null;
        if (!sel) return;
        const [x, y] = [Math.min(...sel), Math.max(...sel)];
        if (y - x > this.deck.sampleRate * 0.05) {
          // Snap the length to whole beats when close.
          const beats = (y - x) / this.deck.beatFrames;
          const snapped = Math.max(0.25, Math.round(beats * 4) / 4);
          const to = Math.abs(beats - snapped) < 0.15 ? x + snapped * this.deck.beatFrames : y;
          this.deck.setLoopRegion(x, to);
        }
      };
      c.addEventListener("pointermove", move);
      c.addEventListener("pointerup", up);
    });
    c.addEventListener("wheel", (e) => {
      e.preventDefault();
      this.view.span = Math.min(40, Math.max(1.5, this.view.span * (e.deltaY > 0 ? 1.15 : 0.87)));
    }, { passive: false });
  }

  sync() {
    const d = this.deck;
    this.title.textContent = d.loaded ? d.romName.replace(/\.nes$/i, "") : "NO CART - drop a .nes here";
    this.bpmEl.textContent = d.bpm.toFixed(1);
    this.speedFader.set(d.speed);
    this.stateEls.screw.classList.toggle("on", d.screw);
    this.stateEls.rev.classList.toggle("on", d.reverse);
    this.stateEls.pause.classList.toggle("on", d.paused);
    this.chMeters.forEach((m, i) => m.btn.classList.toggle("muted", d.mutes[i]));
    this.cueEls.forEach((b, i) => b.classList.toggle("set", !!d.hotCues[i]));
    for (const [name, b] of Object.entries(this.chopEls)) b.classList.toggle("on", d.chopPattern === name);
    for (const [beats, b] of Object.entries(this.loopEls)) b.classList.toggle("on", !!d.loop && Math.abs(d.loop.beats - +beats) < 0.01);
    this.pads.forEach((p, i) => p.classList.toggle("on", d.heldPad === i));
    this.el.classList.toggle("empty", !d.loaded);
    this.stateEls.auto.classList.toggle("on", d.autoStart);
    this.syncTracks();
  }

  private syncTracks() {
    const d = this.deck;
    const sig = `${d.tracks.length}:${d.currentTrack}`;
    this.scanBtn.textContent = d.scanProgress !== null ? `SCANNING ${Math.round(d.scanProgress * 100)}%` : d.tracks.length ? "RESCAN" : "FIND MUSIC";
    this.scanBtn.classList.toggle("on", d.scanProgress !== null);
    if (sig === this.trackSig) return;
    this.trackSig = sig;
    this.trackRow.replaceChildren(
      ...d.tracks.map((t, i) => {
        const what = i === 0 ? "The music the scan first heard" : `Song request $${t.addr.toString(16).toUpperCase().padStart(4, "0")} = ${t.value}`;
        const b = btn(String(i + 1), {
          cls: "track",
          midi: `${d.id}.track${i + 1}`,
          title: `${what}: ${t.preview.map(noteName).join(" ")}...`,
          onClick: () => d.playTrack(i),
        });
        b.classList.toggle("on", d.currentTrack === i);
        return b;
      }),
    );
  }

  setFocused(on: boolean) {
    this.el.classList.toggle("focused", on);
  }

  /** Called every animation frame. */
  draw() {
    const d = this.deck;
    this.screen.draw(d);
    drawPianoRoll(this.roll, d, this.accent);
    drawWaveform(this.wave, d, this.view, this.accent);
    const row = d.history[d.history.length - 1];
    this.chMeters.forEach((m, i) => {
      const s = row[i];
      m.bar.style.transform = `scaleX(${s.on && !d.mutes[i] ? 0.15 + s.vol * 0.85 : 0})`;
      m.note.textContent = s.on ? (i < 3 ? noteName(s.midi) : i === 3 ? "HIT" : "PCM") : "--";
    });
    const eff = d.effectiveSpeed;
    const mode = d.paused ? "PAUSED" : d.playMode === "live" ? "LIVE" : d.playMode === "chop" ? `CHOP ${d.chopPattern ?? ""}` : d.heldPad !== null ? `SLICE ${d.heldPad + 1}` : d.stutter ? "STUTTER" : "LOOP";
    const pilot = d.autopilot && !d.autopilot.done && !d.musicFound ? "  AUTO-START (waiting for music)" : "";
    this.statusEl.textContent = d.loaded ? `${mode}  ${eff.toFixed(2)}x  ${(d.bpm * eff).toFixed(1)} BPM${d.starved && !d.paused ? "  (buffering)" : ""}${pilot}` : "";
    // Pad slice activity.
    if (d.playMode === "loop" && d.loopBuf && d.heldPad === null && d.stutter === null) {
      const slice = Math.floor((d.loopPos / d.loopBuf.l.length) * 8);
      this.pads.forEach((p, i) => p.classList.toggle("lit", i === slice));
    } else if (d.playMode === "chop" && d.loopBuf) {
      const slice = Math.floor((d.loopPos / d.loopBuf.l.length) * 8);
      this.pads.forEach((p, i) => p.classList.toggle("lit", i === slice));
    } else this.pads.forEach((p) => p.classList.remove("lit"));
  }

  resize() {
    fitCanvas(this.roll);
    fitCanvas(this.wave);
  }
}
