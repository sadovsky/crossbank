import "./style.css";
import { Engine } from "./audio/engine";
import { Deck, DeckId, hashBytes } from "./deck";
import { RegisterBank } from "./registers";
import { store, RomEntry } from "./store";
import { DeckView, PAD_KEYS } from "./ui/deck-view";
import { MixerView } from "./ui/mixer-view";
import { RegistersView, REG_KEYS } from "./ui/registers-view";
import { VjStage } from "./ui/vj";
import { btn } from "./ui/controls";
import { clamp, h, toast } from "./util";
import { midi } from "./midi";

const DEMOS: { file: string; name: string; bpm: number }[] = [
  { file: "neon-bank.nes", name: "Neon Bank (demo cart A).nes", bpm: 150 },
  { file: "hex-garden.nes", name: "Hex Garden (demo cart B).nes", bpm: 128.6 },
];

const app = document.getElementById("app")!;

function bootScreen() {
  const go = h(
    "button.power",
    { type: "button", autofocus: true },
    h("span.power-icon"),
    h("span", {}, "POWER ON"),
  );
  const screen = h(
    "div.boot",
    {},
    h("div.logo.big", {}, h("span.logo-cross", {}, "CROSS"), h("span.logo-bank", {}, "BANK")),
    h("p.tagline", {}, "Two NES decks. One crossfader. Chop, screw and bank the 8-bit."),
    go,
    h(
      "p.fine",
      {},
      "Bring your own ROM dumps (.nes, mapper support via jsnes). Two original demo carts are loaded to start. Everything runs locally in your browser.",
    ),
  );
  app.replaceChildren(screen);
  go.addEventListener("click", () => {
    go.disabled = true;
    start().catch((err) => {
      console.error(err);
      screen.append(h("p.error", {}, `Could not start audio: ${err?.message ?? err}`));
      go.disabled = false;
    });
  });
}

async function start() {
  const engine = new Engine();
  await engine.start();
  const decks = engine.decks;

  // ------------------------------------------------------------ crate ---
  const demoEntries: RomEntry[] = [];
  const base = import.meta.env.BASE_URL;
  await Promise.all(
    DEMOS.map(async (d) => {
      const res = await fetch(`${base}demo/${d.file}`);
      const data = new Uint8Array(await res.arrayBuffer());
      demoEntries.push({ hash: await hashBytes(data), name: d.name, data, added: 0, bpm: d.bpm });
    }),
  );
  demoEntries.sort((a, b) => a.name.localeCompare(b.name)).reverse();

  async function allRoms(): Promise<RomEntry[]> {
    let saved: RomEntry[] = [];
    try {
      saved = await store.allRoms();
    } catch {
      /* private mode etc. */
    }
    return [...demoEntries.sort((a, b) => (a.name < b.name ? 1 : -1)), ...saved.sort((a, b) => b.added - a.added)];
  }

  async function loadEntry(deck: Deck, e: RomEntry) {
    try {
      await deck.load(e.data, e.name, e.bpm);
    } catch (err) {
      console.error(err);
      toast(`Couldn't run ${e.name}: ${(err as Error).message}`, "warn");
    }
  }

  async function loadFile(deck: Deck, f: File) {
    const data = new Uint8Array(await f.arrayBuffer());
    if (data[0] !== 0x4e || data[1] !== 0x45 || data[2] !== 0x53 || data[3] !== 0x1a) {
      toast(`${f.name} isn't an iNES (.nes) ROM`, "warn");
      return;
    }
    const entry: RomEntry = { hash: await hashBytes(data), name: f.name, data, added: Date.now() };
    const known = (await allRoms()).find((r) => r.hash === entry.hash);
    if (known?.bpm) entry.bpm = known.bpm;
    if (!demoEntries.some((d) => d.hash === entry.hash)) store.putRom(entry).catch(() => {});
    await loadEntry(deck, known ?? entry);
    toast(`Deck ${deck.id}: ${f.name}`);
  }

  async function ensureRom(id: DeckId, hash: string) {
    const e = (await allRoms()).find((r) => r.hash === hash);
    if (!e) return false;
    await loadEntry(decks[id], e);
    return true;
  }

  // Remember each ROM's tempo.
  for (const d of Object.values(decks)) {
    let last = 0;
    d.on("state", () => {
      if (!d.loaded || d.bpm === last) return;
      last = d.bpm;
      const demo = demoEntries.find((x) => x.hash === d.romHash);
      if (demo) demo.bpm = d.bpm;
      else
        store
          .allRoms()
          .then((all) => {
            const e = all.find((x) => x.hash === d.romHash);
            if (e && e.bpm !== d.bpm) store.putRom({ ...e, bpm: d.bpm });
          })
          .catch(() => {});
    });
  }

  const crate = h("div.modal", { hidden: true });
  async function openCrate(deck: Deck | null) {
    const roms = await allRoms();
    const input = h("input", { type: "file", accept: ".nes,.NES", multiple: true, hidden: true }) as HTMLInputElement;
    input.addEventListener("change", async () => {
      for (const f of Array.from(input.files ?? [])) {
        const data = new Uint8Array(await f.arrayBuffer());
        if (data[0] !== 0x4e || data[1] !== 0x45) continue;
        await store.putRom({ hash: await hashBytes(data), name: f.name, data, added: Date.now() }).catch(() => {});
      }
      openCrate(deck);
    });
    const list = h(
      "div.crate-list",
      {},
      ...roms.map((r) =>
        h(
          "div.crate-row",
          {},
          h("span.crate-name", {}, r.name.replace(/\.nes$/i, "")),
          h("span.crate-bpm", {}, r.bpm ? `${r.bpm} BPM` : ""),
          btn("A", { cls: "load-a", title: "Load into deck A", onClick: () => { loadEntry(decks.A, r); close(); } }),
          btn("B", { cls: "load-b", title: "Load into deck B", onClick: () => { loadEntry(decks.B, r); close(); } }),
          r.added
            ? btn("X", {
                cls: "clr",
                title: "Remove from crate",
                onClick: async () => {
                  await store.deleteRom(r.hash);
                  openCrate(deck);
                },
              })
            : h("span.crate-tag", {}, "DEMO"),
        ),
      ),
    );
    const close = () => (crate.hidden = true);
    crate.replaceChildren(
      h(
        "div.modal-card",
        {},
        h("div.modal-head", {}, h("h2", {}, "CRATE"), h("span.fine", {}, deck ? `loading into deck ${deck.id}` : "ROMs stored in this browser"), btn("CLOSE", { onClick: close })),
        list,
        h("div.modal-foot", {}, btn("ADD ROMS...", { onClick: () => input.click() }), input, h("span.fine", {}, "Only load ROMs you own. Files stay on this computer.")),
      ),
    );
    crate.hidden = false;
    crate.onclick = (e) => e.target === crate && close();
  }

  // ------------------------------------------------------------ views ---
  let focused: Deck | null = null;
  const views: Record<DeckId, DeckView> = {} as any;
  const setFocus = (d: Deck | null) => {
    focused = d;
    for (const v of Object.values(views)) v.setFocused(v.deck === d);
  };
  // Music scan: runs in a worker, results cached per ROM.
  const scanning = new Map<Deck, Worker>();
  function scan(deck: Deck) {
    if (!deck.romData) return;
    const running = scanning.get(deck);
    if (running) {
      running.terminate();
      scanning.delete(deck);
      deck.scanProgress = null;
      deck.emit("state", undefined);
      return;
    }
    const w = new Worker(new URL("./scan-worker.ts", import.meta.url), { type: "module" });
    scanning.set(deck, w);
    const hash = deck.romHash;
    deck.scanProgress = 0;
    deck.emit("state", undefined);
    const finish = () => {
      w.terminate();
      scanning.delete(deck);
      deck.scanProgress = null;
      deck.emit("state", undefined);
    };
    w.onmessage = (e) => {
      const m = e.data;
      if (m.type === "progress") {
        deck.scanProgress = m.p;
        deck.emit("state", undefined);
      } else if (m.type === "done") {
        finish();
        if (deck.romHash !== hash) return;
        if (!m.result) {
          toast(`Deck ${deck.id}: no music found. Play into the game until music plays, then FIND MUSIC again.`, "warn");
          return;
        }
        deck.setScan(m.result);
        store.setPref(`tracks:${hash}`, m.result).catch(() => {});
        const n = m.result.tracks.length;
        toast(`Deck ${deck.id}: found ${n} track${n === 1 ? "" : "s"}`);
      } else {
        finish();
        toast(`Deck ${deck.id}: scan failed (${m.message})`, "warn");
      }
    };
    w.onerror = (e) => {
      finish();
      toast(`Deck ${deck.id}: scan failed (${e.message})`, "warn");
    };
    w.postMessage({ rom: deck.romData, startState: deck.preMusic ?? undefined });
  }
  for (const d of Object.values(decks)) {
    d.on("music", (msg) => toast(`Deck ${d.id}: ${msg}`));
    d.on("loaded", () => {
      const hash = d.romHash;
      store
        .getPref<any>(`tracks:${hash}`)
        .then((r) => r && d.romHash === hash && d.setScan(r))
        .catch(() => {});
    });
  }

  const hooks = { onLoadFile: loadFile, onOpenCrate: openCrate, onFocusGame: setFocus, onScan: scan };
  views.A = new DeckView(decks.A, { ...hooks, other: () => decks.B });
  views.B = new DeckView(decks.B, { ...hooks, other: () => decks.A });
  const mixer = new MixerView(engine);

  const thumb = document.createElement("canvas");
  thumb.width = 128;
  thumb.height = 120;
  const makeThumb = () => {
    const g = thumb.getContext("2d")!;
    g.fillStyle = "#000";
    g.fillRect(0, 0, 128, 120);
    const [a, b] = engine.xfGains();
    g.imageSmoothingEnabled = false;
    if (decks.A.loaded) {
      g.globalAlpha = a;
      g.drawImage(views.A.screen.canvas, 0, 0, 128, 120);
    }
    if (decks.B.loaded) {
      g.globalAlpha = decks.A.loaded ? b : 1;
      g.drawImage(views.B.screen.canvas, 0, 0, 128, 120);
    }
    g.globalAlpha = 1;
    return thumb.toDataURL("image/png");
  };
  const bank = new RegisterBank(engine, ensureRom, makeThumb);
  const regView = new RegistersView(bank);
  const vj = new VjStage(engine, [views.A.screen.canvas, views.B.screen.canvas]);

  const help = buildHelp();
  const header = h(
    "header.top",
    {},
    h("div.logo", {}, h("span.logo-cross", {}, "CROSS"), h("span.logo-bank", {}, "BANK")),
    h("div.top-mid", {}, h("span.fine", {}, "NES ROM DJ  -  drop .nes files on a deck")),
    btn("CRATE", { title: "Your ROM library", onClick: () => openCrate(null) }),
    btn("MIDI", { cls: "midi-btn", title: "MIDI learn: click a control, then move a knob or hit a pad on your controller. Right-click unbinds.", onClick: () => midi.toggleLearn() }),
    btn("VJ", { title: "Open the VJ stage: both games blended by the crossfader (V)", onClick: () => vj.toggle() }),
    btn("?", { title: "Keys and how it works (?)", onClick: () => (help.hidden = !help.hidden) }),
  );
  app.replaceChildren(
    header,
    h("main.desk", {}, views.A.el, mixer.el, views.B.el),
    regView.el,
    crate,
    help,
    vj.el,
  );

  await Promise.all([loadEntry(decks.A, demoEntries.find((d) => d.name.startsWith("Neon"))!), loadEntry(decks.B, demoEntries.find((d) => d.name.startsWith("Hex"))!)]);
  engine.setXfader(-1);
  await bank.init();

  // ------------------------------------------------------------ loops ---
  setInterval(() => {
    decks.A.pump();
    decks.B.pump();
  }, 4);
  const frame = (t: number) => {
    decks.A.pump();
    decks.B.pump();
    views.A.draw();
    views.B.draw();
    mixer.draw();
    vj.draw(t);
    pollGamepads();
    requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden && engine.ctx.state !== "running") engine.ctx.resume();
  });

  // ------------------------------------------------------------- keys ---
  const NES_KEYS: Record<string, number> = {
    KeyX: 0, KeyZ: 1, ShiftRight: 2, Enter: 3, ArrowUp: 4, ArrowDown: 5, ArrowLeft: 6, ArrowRight: 7,
  };
  const held = new Set<string>();
  window.addEventListener("keydown", (e) => {
    const t = e.target as HTMLElement;
    if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA")) return;
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (midi.learning && e.code === "Escape") {
      midi.toggleLearn();
      return;
    }
    if (focused) {
      if (e.code === "Escape") {
        setFocus(null);
        return;
      }
      const b = NES_KEYS[e.code];
      if (b !== undefined) {
        e.preventDefault();
        if (!e.repeat) focused.button(b, true);
      }
      return;
    }
    if (e.repeat) {
      if (e.code.startsWith("Arrow")) e.preventDefault();
      else return;
    }
    const c = e.code;
    for (const id of ["A", "B"] as const) {
      const i = PAD_KEYS[id].indexOf(c);
      if (i >= 0) {
        e.preventDefault();
        if (e.shiftKey && i < 5) decks[id].setMute(i, !decks[id].mutes[i]);
        else if (!held.has(c)) {
          held.add(c);
          decks[id].padDown(i);
        }
        return;
      }
    }
    const r = REG_KEYS.indexOf(c);
    if (r >= 0) {
      e.preventDefault();
      if (e.shiftKey) bank.store(r);
      else regView.recall(r);
      return;
    }
    switch (c) {
      case "ArrowLeft":
        e.preventDefault();
        engine.setXfader(e.shiftKey ? -1 : engine.xfader - 0.08);
        break;
      case "ArrowRight":
        e.preventDefault();
        engine.setXfader(e.shiftKey ? 1 : engine.xfader + 0.08);
        break;
      case "ArrowDown":
        e.preventDefault();
        engine.setXfader(0);
        break;
      case "KeyZ":
        decks.A.toggleScrew();
        break;
      case "KeyX":
        decks.B.toggleScrew();
        break;
      case "KeyC":
        decks.A.spinback();
        break;
      case "KeyN":
        decks.B.spinback();
        break;
      case "Backspace":
        e.preventDefault();
        decks.A.exitLoop();
        decks.B.exitLoop();
        break;
      case "KeyV":
        if (e.shiftKey) vj.fullscreen();
        else vj.toggle();
        break;
      case "KeyM":
        vj.cycleMode();
        break;
      case "Escape":
        help.hidden = true;
        crate.hidden = true;
        vj.toggle(false);
        break;
      case "Slash":
        help.hidden = !help.hidden;
        break;
    }
  });
  window.addEventListener("keyup", (e) => {
    if (focused) {
      const b = NES_KEYS[e.code];
      if (b !== undefined) focused.button(b, false);
      return;
    }
    for (const id of ["A", "B"] as const) {
      const i = PAD_KEYS[id].indexOf(e.code);
      if (i >= 0 && held.has(e.code)) {
        held.delete(e.code);
        decks[id].padUp(i);
      }
    }
  });
  window.addEventListener("blur", () => {
    for (const d of Object.values(decks)) for (let b = 0; b < 8; b++) d.button(b, false);
  });

  // ---------------------------------------------------------- gamepad ---
  const padState = new Map<string, boolean>();
  function pollGamepads() {
    const pads = navigator.getGamepads?.() ?? [];
    let n = 0;
    for (const gp of pads) {
      if (!gp) continue;
      const deck = focused ?? (n === 0 ? decks.A : decks.B);
      n++;
      const pressed = (i: number) => !!gp.buttons[i]?.pressed;
      const ax = gp.axes[0] ?? 0, ay = gp.axes[1] ?? 0;
      const map: [number, boolean][] = [
        [0, pressed(1)], // A <- right face button
        [1, pressed(0) || pressed(2)], // B <- bottom/left face
        [2, pressed(8)],
        [3, pressed(9)],
        [4, pressed(12) || ay < -0.5],
        [5, pressed(13) || ay > 0.5],
        [6, pressed(14) || ax < -0.5],
        [7, pressed(15) || ax > 0.5],
      ];
      for (const [b, on] of map) {
        const k = `${gp.index}:${deck.id}:${b}`;
        if ((padState.get(k) ?? false) !== on) {
          padState.set(k, on);
          deck.button(b, on);
        }
      }
    }
  }

  window.addEventListener("resize", () => {
    views.A.resize();
    views.B.resize();
  });

  // For debugging and tests.
  (window as any).crossbank = { engine, decks, bank, vj, clamp };
}

function buildHelp() {
  const rows: [string, string][] = [
    ["1-8 / Q-I", "Hold a slice pad on deck A / B (slices the loop, or the last 8 beats)"],
    ["Shift + 1-5 / Q-T", "Mute an APU channel: pulse 1, pulse 2, triangle, noise, DMC"],
    ["A S D F G H J K", "Recall register $00-$07 (games, mixer and all)"],
    ["Shift + A ... K", "Store the current moment in a register"],
    ["Left / Right", "Nudge the crossfader (Shift slams, Down centers)"],
    ["Z / X", "Screw deck A / B (glide to 0.70x)"],
    ["C / N", "Spinback deck A / B"],
    ["Backspace", "Exit loops and chops on both decks"],
    ["V / Shift+V / M", "VJ stage / fullscreen / blend mode"],
    ["MIDI", "Press MIDI, click any knob/fader/button, then move or hit a control on your controller. Right-click unbinds. Esc ends learn mode."],
    ["Click a game", "Play it: arrows, X = A, Z = B, Enter = Start, Right Shift = Select. Esc releases. Gamepads work too."],
  ];
  const tips = [
    "Slowing a deck slows the game itself: the emulator only runs as fast as the audio is consumed.",
    "Loops keep the game running underneath (slip), so EXIT drops back in time.",
    "Hot cues and registers are emulator save states: jumping back restarts the music from that exact frame.",
    "Right-click a channel to solo it: take the drums from one cart and the lead from the other.",
    "Registers and your crate are saved in this browser.",
  ];
  const el = h(
    "div.modal.help",
    { hidden: true },
    h(
      "div.modal-card",
      {},
      h("div.modal-head", {}, h("h2", {}, "HOW TO PLAY")),
      h("table.keys", {}, ...rows.map(([k, v]) => h("tr", {}, h("td.k", {}, k), h("td", {}, v)))),
      h("ul.tips", {}, ...tips.map((t) => h("li", {}, t))),
    ),
  );
  el.addEventListener("click", () => (el.hidden = true));
  return el;
}

bootScreen();

// Offline support once built: a gig shouldn't depend on venue wifi.
if (import.meta.env.PROD && "serviceWorker" in navigator) {
  navigator.serviceWorker.register("./sw.js").catch(() => {});
}
