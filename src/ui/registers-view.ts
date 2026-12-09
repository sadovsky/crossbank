import { RegisterBank, REGISTER_COUNT, REGISTER_NAMES, Register } from "../registers";
import { btn } from "./controls";
import { download, h, toast, wavBlob } from "../util";

export const REG_KEYS = ["KeyA", "KeyS", "KeyD", "KeyF", "KeyG", "KeyH", "KeyJ", "KeyK"];

export class RegistersView {
  readonly el: HTMLElement;
  private slots: { root: HTMLElement; thumb: HTMLImageElement; wave: HTMLCanvasElement; info: HTMLElement; play: HTMLElement }[] = [];
  private drawn = new WeakSet<Register>();
  private beatEls: Record<number, HTMLElement> = {};
  private loopEl: HTMLElement;

  constructor(private bank: RegisterBank) {
    const grid = h("div.reg-grid");
    for (let i = 0; i < REGISTER_COUNT; i++) {
      const key = REG_KEYS[i].replace("Key", "");
      const thumb = h("img.reg-thumb", { alt: "" }) as HTMLImageElement;
      const wave = h("canvas.reg-wave");
      const info = h("div.reg-info");
      const play = btn("PLAY", { midi: `reg${i}.play`, title: "Play the stored clip over the mix (click again to stop)", onClick: () => bank.play(i) });
      const root = h(
        "div.reg",
        {},
        h("div.reg-head", {}, h("span.reg-name", {}, REGISTER_NAMES[i]), h("span.reg-key", {}, key)),
        h(
          "div.reg-body",
          {
            title: `Click to recall this moment (key ${key}). Empty: click to store (Shift+${key}).`,
            onclick: () => (bank.slots[i] ? this.recall(i) : bank.store(i)),
          },
          thumb,
          wave,
          info,
        ),
        h(
          "div.reg-btns",
          {},
          btn("RCL", { midi: `reg${i}.recall`, title: `Recall this moment (key ${key})`, onClick: () => bank.slots[i] && this.recall(i) }),
          btn("STO", { cls: "sto", midi: `reg${i}.store`, title: `Store the current moment: both games, the mixer, and the last beats of audio (Shift+${key})`, onClick: () => bank.store(i) }),
          play,
          btn(">A", { title: "Drop the clip into deck A as a loop to chop", onClick: () => bank.toDeck(i, "A") }),
          btn(">B", { title: "Drop the clip into deck B as a loop to chop", onClick: () => bank.toDeck(i, "B") }),
          btn("WAV", {
            title: "Download the clip as a WAV file",
            onClick: () => {
              const c = bank.slots[i]?.clip;
              if (c) download(wavBlob(c.l, c.r, c.rate), `crossbank-register-${REGISTER_NAMES[i].slice(1)}.wav`);
            },
          }),
          btn("X", { title: "Clear this register", cls: "clr", onClick: () => bank.clear(i) }),
        ),
      );
      this.slots.push({ root, thumb, wave, info, play });
      grid.append(root);
    }

    const opts = h("div.reg-opts", {}, h("span.ctl-label.section", {}, "REGISTERS"), h("span.ctl-label", {}, "CLIP"));
    for (const beats of [4, 8, 16, 32]) {
      const b = btn(String(beats), {
        title: `Store the last ${beats} beats of the master as each register's clip`,
        onClick: () => {
          bank.clipBeats = beats;
          this.sync();
        },
      });
      this.beatEls[beats] = b;
      opts.append(b);
    }
    this.loopEl = btn("LOOP", {
      title: "Loop register clips when played",
      onClick: () => {
        bank.loopClips = !bank.loopClips;
        this.sync();
      },
    });
    opts.append(this.loopEl);

    this.el = h("section.registers", {}, opts, grid);
    bank.on("change", () => this.sync());
    this.sync();
  }

  async recall(i: number) {
    const failed = await this.bank.recall(i);
    if (failed.length) toast(`Couldn't restore deck ${failed.join(", ")}: load that ROM first`, "warn");
  }

  sync() {
    const b = this.bank;
    this.slots.forEach((s, i) => {
      const r = b.slots[i];
      s.root.classList.toggle("full", !!r);
      s.root.classList.toggle("playing", b.playing === i);
      s.play.classList.toggle("on", b.playing === i);
      if (!r) {
        s.thumb.removeAttribute("src");
        s.info.textContent = "EMPTY";
        s.wave.getContext("2d")!.clearRect(0, 0, s.wave.width, s.wave.height);
        return;
      }
      if (r.thumb) s.thumb.src = r.thumb;
      const names = (["A", "B"] as const).map((id) => r.decks[id]?.romName.replace(/\.nes$/i, "").replace(/\s*[([].*$/, "").slice(0, 14) ?? "-");
      s.info.textContent = `${names.join(" x ")}${r.clip ? `  ${r.clip.beats}b ${r.clip.bpm.toFixed(0)}` : ""}`;
      if (!this.drawn.has(r)) {
        this.drawn.add(r);
        drawMiniWave(s.wave, r);
      }
    });
    for (const [beats, el] of Object.entries(this.beatEls)) el.classList.toggle("on", b.clipBeats === +beats);
    this.loopEl.classList.toggle("on", b.loopClips);
  }
}

function drawMiniWave(c: HTMLCanvasElement, r: Register) {
  c.width = 160;
  c.height = 28;
  const g = c.getContext("2d")!;
  g.clearRect(0, 0, c.width, c.height);
  if (!r.clip) return;
  const { l } = r.clip;
  const step = Math.max(1, Math.floor(l.length / c.width));
  g.fillStyle = "#ffc04d";
  for (let x = 0; x < c.width; x++) {
    let m = 0;
    for (let k = x * step; k < (x + 1) * step && k < l.length; k += 8) m = Math.max(m, Math.abs(l[k]));
    const hh = Math.min(1, m * 1.6) * c.height;
    g.fillRect(x, (c.height - hh) / 2, 1, Math.max(1, hh));
  }
}
