// Registers: eight slots that each hold a whole moment of the mix.
//   STO  stores both emulator save states, the mixer, a thumbnail of the
//        games, and the last N beats of the master output as a clip.
//   RCL  jumps both games back to that moment and restores the mixer.
//   PLAY plays the stored clip over the mix (one-shot or looped).
//   >A / >B drops the clip into a deck as a loop, ready to chop and screw.
import type { DeckSnapshot, DeckId } from "./deck";
import type { Engine, MixState } from "./audio/engine";
import { store } from "./store";
import { Emitter } from "./util";

export const REGISTER_COUNT = 8;
export const REGISTER_NAMES = ["$00", "$01", "$02", "$03", "$04", "$05", "$06", "$07"];

export interface Register {
  slot: number;
  created: number;
  mix: MixState;
  decks: Record<DeckId, DeckSnapshot | null>;
  clip: { l: Float32Array; r: Float32Array; rate: number; bpm: number; beats: number } | null;
  thumb: string | null;
}

export class RegisterBank extends Emitter<{ change: void }> {
  slots: (Register | null)[] = new Array(REGISTER_COUNT).fill(null);
  playing: number | null = null;
  clipBeats = 8;
  loopClips = true;

  constructor(
    private engine: Engine,
    private ensureRom: (id: DeckId, hash: string) => Promise<boolean>,
    private thumbnail: () => string | null,
  ) {
    super();
  }

  async init() {
    try {
      const saved = await store.allRegisters<Register>();
      for (const r of saved) if (r.slot >= 0 && r.slot < REGISTER_COUNT) this.slots[r.slot] = r;
    } catch (err) {
      console.warn("could not load registers", err);
    }
    this.emit("change", undefined);
  }

  async store(slot: number) {
    const e = this.engine;
    const bpm = e.masterBpm || 120;
    const seconds = Math.min(38, (60 / bpm) * this.clipBeats);
    const clip = await e.grab(seconds);
    const reg: Register = {
      slot,
      created: Date.now(),
      mix: e.mixState(),
      decks: { A: e.decks.A.snapshot(), B: e.decks.B.snapshot() },
      clip: clip.l.length ? { ...clip, rate: e.rate, bpm, beats: this.clipBeats } : null,
      thumb: this.thumbnail(),
    };
    this.slots[slot] = reg;
    this.emit("change", undefined);
    store.putRegister(reg).catch((err) => console.warn("register not saved", err));
  }

  /** Restore the scene. Returns names of decks that could not be restored. */
  async recall(slot: number): Promise<string[]> {
    const reg = this.slots[slot];
    if (!reg) return [];
    const failed: string[] = [];
    for (const id of ["A", "B"] as const) {
      const snap = reg.decks[id];
      if (!snap) continue;
      const deck = this.engine.decks[id];
      if (deck.romHash !== snap.romHash && !(await this.ensureRom(id, snap.romHash))) {
        failed.push(`${id} (${snap.romName})`);
        continue;
      }
      if (!deck.restore(snap)) failed.push(id);
    }
    this.engine.restoreMix(reg.mix);
    this.emit("change", undefined);
    return failed;
  }

  play(slot: number) {
    const reg = this.slots[slot];
    if (!reg?.clip) return;
    if (this.playing === slot) {
      this.engine.stopClip();
      this.playing = null;
    } else {
      this.playing = slot;
      this.engine.playClip(reg.clip.l, reg.clip.r, this.loopClips, () => {
        if (this.playing === slot) {
          this.playing = null;
          this.emit("change", undefined);
        }
      });
    }
    this.emit("change", undefined);
  }

  toDeck(slot: number, id: DeckId) {
    const reg = this.slots[slot];
    if (!reg?.clip) return;
    this.engine.decks[id].loadLoopAudio(reg.clip.l, reg.clip.r, reg.clip.bpm);
  }

  clear(slot: number) {
    if (this.playing === slot) {
      this.engine.stopClip();
      this.playing = null;
    }
    this.slots[slot] = null;
    store.deleteRegister(slot).catch(() => {});
    this.emit("change", undefined);
  }
}
