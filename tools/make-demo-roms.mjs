// Builds the two original Crossbank demo cartridges (public/demo/*.nes).
// Everything here (code, tiles, music) is original and MIT licensed, so the
// app has something to mix before you load your own ROM dumps.
//
//   node tools/make-demo-roms.mjs
import { writeFileSync, mkdirSync } from "node:fs";
import { Asm } from "./asm6502.mjs";

const CPU = 1789773;
const STEPS = 64;
const SKIP = 0xff;

const freq = (midi) => 440 * 2 ** ((midi - 69) / 12);
const pulsePeriod = (m) => Math.round(CPU / (16 * freq(m)) - 1);
const triPeriod = (m) => Math.round(CPU / (32 * freq(m)) - 1);

function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

// ---------------------------------------------------------------- music ---
function compose(def) {
  const rand = rng(def.seed);
  const p1 = new Array(STEPS).fill(null);
  const p2 = new Array(STEPS).fill(null);
  const tri = new Array(STEPS).fill(null);
  const nz = new Array(STEPS).fill(null); // { period, env, kick }
  const scale = def.scale; // semitone offsets from tonic
  const inScale = (m) => scale.includes((((m - def.tonic) % 12) + 12) % 12);

  let lead = def.leadStart;
  for (let bar = 0; bar < 4; bar++) {
    const chord = def.chords[bar]; // [root, third, fifth] as midi in octave 3
    const b0 = bar * 16;
    // Triangle bass.
    for (const [s, oct] of def.bassRhythm) tri[b0 + s] = chord[0] - 12 + oct * 12;
    // Pulse 2: offbeat chord stabs alternating third and fifth.
    for (const s of def.stabRhythm) p2[b0 + s] = chord[s % 4 === 2 ? 1 : 2] + 12;
    // Pulse 1: a stepwise lead that lands on chord tones on strong beats.
    for (let s = 0; s < 16; s++) {
      if (!def.leadRhythm[s]) continue;
      if (s % 4 === 0) {
        const tones = chord.map((n) => n + 24);
        lead = tones.reduce((a, b) => (Math.abs(b - lead) < Math.abs(a - lead) ? b : a));
      } else {
        let next = lead + (rand() < 0.5 ? -1 : 1) * (rand() < 0.3 ? 3 : 1);
        while (!inScale(next)) next += next > lead ? 1 : -1;
        if (next > def.leadMax) next -= 12;
        if (next < def.leadMin) next += 12;
        lead = next;
      }
      p1[b0 + s] = lead;
    }
    // Drums on the noise channel. env bit 7 = "kick" (flashes the screen).
    for (let s = 0; s < 16; s++) {
      if (def.kicks.includes(s) || (bar === 3 && s === 11)) nz[b0 + s] = { period: 0x0c, env: 0x83 };
      else if (s === 4 || s === 12) nz[b0 + s] = { period: 0x05, env: 0x03 };
      else if (s % 2 === 0) nz[b0 + s] = { period: 0x01, env: 0x01 };
      else if (rand() < def.ghosts) nz[b0 + s] = { period: 0x00, env: 0x00 };
    }
  }
  const lohi = (arr, conv) => {
    const lo = [], hi = [];
    for (const m of arr) {
      if (m === null) { lo.push(0); hi.push(SKIP); continue; }
      const p = conv(m);
      if (p < 8 || p > 0x7ff) throw new Error(`note ${m} out of range`);
      lo.push(p & 0xff);
      hi.push(p >> 8);
    }
    return { lo, hi };
  };
  return {
    p1: lohi(p1, pulsePeriod),
    p2: lohi(p2, pulsePeriod),
    tri: lohi(tri, triPeriod),
    nzp: nz.map((n) => (n ? n.period : SKIP)),
    nzv: nz.map((n) => (n ? n.env : 0)),
  };
}

// ---------------------------------------------------------------- tiles ---
function tile(fn) {
  const out = new Array(16).fill(0);
  for (let y = 0; y < 8; y++)
    for (let x = 0; x < 8; x++) {
      const c = fn(x, y) & 3;
      if (c & 1) out[y] |= 0x80 >> x;
      if (c & 2) out[8 + y] |= 0x80 >> x;
    }
  return out;
}

const FONT = {
  A: ["01110", "10001", "10001", "11111", "10001", "10001", "10001"],
  B: ["11110", "10001", "10001", "11110", "10001", "10001", "11110"],
  C: ["01110", "10001", "10000", "10000", "10000", "10001", "01110"],
  D: ["11110", "10001", "10001", "10001", "10001", "10001", "11110"],
  E: ["11111", "10000", "10000", "11110", "10000", "10000", "11111"],
  G: ["01110", "10001", "10000", "10111", "10001", "10001", "01111"],
  H: ["10001", "10001", "10001", "11111", "10001", "10001", "10001"],
  I: ["01110", "00100", "00100", "00100", "00100", "00100", "01110"],
  K: ["10001", "10010", "10100", "11000", "10100", "10010", "10001"],
  M: ["10001", "11011", "10101", "10101", "10001", "10001", "10001"],
  N: ["10001", "11001", "10101", "10011", "10001", "10001", "10001"],
  O: ["01110", "10001", "10001", "10001", "10001", "10001", "01110"],
  R: ["11110", "10001", "10001", "11110", "10100", "10010", "10001"],
  S: ["01111", "10000", "10000", "01110", "00001", "00001", "11110"],
  T: ["11111", "00100", "00100", "00100", "00100", "00100", "00100"],
  X: ["10001", "10001", "01010", "00100", "01010", "10001", "10001"],
  1: ["00100", "01100", "00100", "00100", "00100", "00100", "01110"],
  2: ["01110", "10001", "00001", "00110", "01000", "10000", "11111"],
  "-": ["00000", "00000", "00000", "11111", "00000", "00000", "00000"],
};
const FONT_KEYS = Object.keys(FONT);
const FONT_BASE = 0x40;
const charTile = (ch) => {
  if (ch === " ") return 0;
  if (!(ch in FONT)) throw new Error(`no glyph for ${ch}`);
  return FONT_BASE + FONT_KEYS.indexOf(ch);
};

function buildChr(style) {
  const tiles = [];
  tiles.push(tile(() => 0)); // 0: blank
  const pats = [
    (x, y) => ((x + y) & 7) < 2 ? 1 : 0,
    (x, y) => ((x - y) & 7) < 2 ? 2 : 0,
    (x, y) => ((x >> 1) + (y >> 1)) & 1 ? 3 : 0,
    (x, y) => ((x - 3.5) ** 2 + (y - 3.5) ** 2 < 10 ? 2 : 0) | ((x - 3.5) ** 2 + (y - 3.5) ** 2 < 4 ? 1 : 0),
    (x, y) => (y === 0 || x === (y < 4 ? 0 : 4) ? 3 : 1),
    (x, y) => ((x & 1) === 0 && (y & 1) === 0 ? 3 : 0),
    (x, y) => (Math.abs(Math.sin((x + style) * 0.8) * 3.5 + 3.5 - y) < 1.2 ? 3 : 0),
    (x, y) => (x === 7 || y === 7 ? 2 : x === y ? 1 : 0),
    (x, y) => ((x * y + style) % 5 === 0 ? 2 : 0),
    (x, y) => (x < 4) !== (y < 4) ? 1 : 2,
    (x, y) => (y & 2 ? 3 : 0),
    (x, y) => (x & 2 ? 1 : 0),
    (x, y) => ((x ^ y) & 4 ? 2 : 1),
    (x, y) => (Math.abs(x - 3.5) + Math.abs(y - 3.5) < 4 ? 3 : 0),
    (x, y) => ((x + 2 * y) % 6 < 2 ? 3 : 1),
  ];
  for (const p of pats) tiles.push(tile(p));
  while (tiles.length < FONT_BASE) tiles.push(tile(() => 0));
  for (const k of FONT_KEYS) {
    const g = FONT[k];
    tiles.push(tile((x, y) => (y >= 1 && x >= 1 && x <= 5 && g[y - 1][x - 1] === "1" ? 3 : 0)));
  }
  const chr = new Uint8Array(8192);
  tiles.forEach((t, i) => chr.set(t, i * 16));
  return chr;
}

function buildNametable(def, variant) {
  const nt = new Array(1024).fill(0);
  for (let y = 0; y < 30; y++)
    for (let x = 0; x < 32; x++) {
      const v = ((x * def.fx + y * def.fy + variant * 7) ^ ((x * y) >> def.shift)) % 15;
      nt[y * 32 + x] = 1 + ((v + 15) % 15);
    }
  // Text band, rows 11..17.
  for (let y = 11; y <= 17; y++) for (let x = 0; x < 32; x++) nt[y * 32 + x] = 0;
  const put = (row, s) => {
    const x0 = Math.floor((32 - s.length) / 2);
    [...s].forEach((ch, i) => (nt[row * 32 + x0 + i] = charTile(ch)));
  };
  put(12, variant ? def.text[1] : "CROSSBANK");
  put(14, variant ? def.text[2] : def.text[0]);
  put(16, variant ? "" : def.text[1]);
  // Attribute table: band uses palette 0, the field cycles palettes 1..3.
  for (let ay = 0; ay < 8; ay++)
    for (let ax = 0; ax < 8; ax++) {
      const pal = (ay2) => (ay2 >= 5 && ay2 <= 8 ? 0 : 1 + ((ax + ay + variant) % 3));
      const top = pal(ay * 2), bot = pal(ay * 2 + 1);
      nt[960 + ay * 8 + ax] = top | (top << 2) | (bot << 4) | (bot << 6);
    }
  return nt;
}

// ----------------------------------------------------------------- code ---
function buildRom(def) {
  const song = compose(def);
  const a = new Asm(0xc000);
  const ZP = { ptr: 0x00, ptrHi: 0x01, frame: 0x02, tick: 0x03, step: 0x04, tmp: 0x05, scroll: 0x06, flash: 0x08 };

  a.label("reset")
    .op("SEI").op("CLD")
    .op("LDX", "imm", 0x40).op("STX", "abs", 0x4017)
    .op("LDX", "imm", 0xff).op("TXS").op("INX")
    .op("STX", "abs", 0x2000).op("STX", "abs", 0x2001).op("STX", "abs", 0x4010);
  a.label("vw1").op("BIT", "abs", 0x2002).op("BPL", "rel", "vw1");
  a.op("LDA", "imm", 0).op("TAX");
  a.label("clr").op("STA", "zpx", 0x00).op("STA", "absx", 0x0200).op("INX").op("BNE", "rel", "clr");
  a.label("vw2").op("BIT", "abs", 0x2002).op("BPL", "rel", "vw2");
  // Palette.
  a.op("LDA", "abs", 0x2002).op("LDA", "imm", 0x3f).op("STA", "abs", 0x2006).op("LDA", "imm", 0).op("STA", "abs", 0x2006);
  a.op("LDX", "imm", 0);
  a.label("pal").op("LDA", "absx", "palette").op("STA", "abs", 0x2007).op("INX").op("CPX", "imm", 32).op("BNE", "rel", "pal");
  // Two nametables (vertical mirroring -> they sit side by side for x scroll).
  for (const [ntLabel, addrHi] of [["nt0", 0x20], ["nt1", 0x24]]) {
    a.op("LDA", "abs", 0x2002).op("LDA", "imm", addrHi).op("STA", "abs", 0x2006).op("LDA", "imm", 0).op("STA", "abs", 0x2006);
    a.op("LDA", "imm", { lo: ntLabel }).op("STA", "zp", ZP.ptr).op("LDA", "imm", { hi: ntLabel }).op("STA", "zp", ZP.ptrHi);
    a.op("LDX", "imm", 4).op("LDY", "imm", 0);
    a.label(`${ntLabel}l`).op("LDA", "indy", ZP.ptr).op("STA", "abs", 0x2007).op("INY").op("BNE", "rel", `${ntLabel}l`)
      .op("INC", "zp", ZP.ptrHi).op("DEX").op("BNE", "rel", `${ntLabel}l`);
  }
  // APU on, sweeps off.
  a.op("LDA", "imm", 0x0f).op("STA", "abs", 0x4015)
    .op("LDA", "imm", 0x08).op("STA", "abs", 0x4001).op("STA", "abs", 0x4005)
    .op("LDA", "imm", 1).op("STA", "zp", ZP.tick)
    .op("LDA", "imm", 0x80).op("STA", "abs", 0x2000)
    .op("LDA", "imm", 0x0a).op("STA", "abs", 0x2001);
  a.label("forever").op("JMP", "abs", "forever");

  // NMI: flash universal background colour, scroll, tick the music.
  a.label("nmi").op("PHA").op("TXA").op("PHA").op("TYA").op("PHA");
  a.op("INC", "zp", ZP.frame);
  a.op("LDA", "abs", 0x2002).op("LDA", "imm", 0x3f).op("STA", "abs", 0x2006).op("LDA", "imm", 0).op("STA", "abs", 0x2006);
  a.op("LDA", "zp", ZP.flash).op("BEQ", "rel", "base").op("DEC", "zp", ZP.flash)
    .op("LDA", "imm", def.flashColor).op("JMP", "abs", "wrcol");
  a.label("base").op("LDA", "imm", def.palette[0]);
  a.label("wrcol").op("STA", "abs", 0x2007);
  a.op("LDA", "zp", ZP.frame).op("AND", "imm", def.scrollMask).op("BNE", "rel", "noscr").op("INC", "zp", ZP.scroll);
  a.label("noscr");
  a.op("LDA", "imm", 0x80).op("STA", "abs", 0x2000)
    .op("LDA", "zp", ZP.scroll).op("STA", "abs", 0x2005).op("LDA", "imm", 0).op("STA", "abs", 0x2005);
  a.op("DEC", "zp", ZP.tick).op("BNE", "rel", "done")
    .op("LDA", "imm", def.speed).op("STA", "zp", ZP.tick)
    .op("JSR", "abs", "step")
    .op("INC", "zp", ZP.step).op("LDA", "zp", ZP.step).op("AND", "imm", STEPS - 1).op("STA", "zp", ZP.step);
  a.label("done").op("PLA").op("TAY").op("PLA").op("TAX").op("PLA").op("RTI");

  a.label("step").op("LDX", "zp", ZP.step);
  const pulse = (ch, base, dutyVol) => {
    a.op("LDA", "absx", `${ch}hi`).op("CMP", "imm", SKIP).op("BEQ", "rel", `${ch}skip`)
      .op("ORA", "imm", 0x08).op("STA", "zp", ZP.tmp)
      .op("LDA", "imm", dutyVol).op("STA", "abs", base)
      .op("LDA", "absx", `${ch}lo`).op("STA", "abs", base + 2)
      .op("LDA", "zp", ZP.tmp).op("STA", "abs", base + 3);
    a.label(`${ch}skip`);
  };
  pulse("p1", 0x4000, def.duty1);
  pulse("p2", 0x4004, def.duty2);
  pulse("tri", 0x4008, def.triCtl);
  a.op("LDA", "absx", "nzp").op("CMP", "imm", SKIP).op("BEQ", "rel", "nzskip")
    .op("STA", "abs", 0x400e)
    .op("LDA", "absx", "nzv").op("STA", "abs", 0x400c).op("BPL", "rel", "nokick")
    .op("LDA", "imm", 5).op("STA", "zp", ZP.flash);
  a.label("nokick").op("LDA", "imm", 0x08).op("STA", "abs", 0x400f);
  a.label("nzskip").op("RTS");
  a.label("irq").op("RTI");

  // Data.
  a.label("palette").data(def.palette);
  for (const [name, t] of [["p1", song.p1], ["p2", song.p2], ["tri", song.tri]]) {
    a.label(`${name}lo`).data(t.lo);
    a.label(`${name}hi`).data(t.hi);
  }
  a.label("nzp").data(song.nzp);
  a.label("nzv").data(song.nzv);
  a.label("nt0").data(buildNametable(def, 0));
  a.label("nt1").data(buildNametable(def, 1));

  const code = a.link();
  if (code.length > 0x4000 - 6) throw new Error("PRG overflow");
  const prg = new Uint8Array(0x4000);
  prg.set(code);
  const vec = (off, label) => {
    const v = a.labels.get(label);
    prg[off] = v & 0xff;
    prg[off + 1] = v >> 8;
  };
  vec(0x3ffa, "nmi");
  vec(0x3ffc, "reset");
  vec(0x3ffe, "irq");

  const header = new Uint8Array([0x4e, 0x45, 0x53, 0x1a, 1, 1, 0x01, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
  const rom = new Uint8Array(16 + 0x4000 + 0x2000);
  rom.set(header, 0);
  rom.set(prg, 16);
  rom.set(buildChr(def.seed % 7), 16 + 0x4000);
  return rom;
}

const MINOR = [0, 2, 3, 5, 7, 8, 10];
const DORIAN = [0, 2, 3, 5, 7, 9, 10];

const CARTS = [
  {
    file: "neon-bank.nes",
    text: ["NEON BANK", "DEMO CART A", "A-MINOR"],
    seed: 1985,
    speed: 6, // frames per 16th: 150 BPM
    tonic: 57,
    scale: MINOR,
    chords: [[57, 60, 64], [53, 57, 60], [48, 52, 55], [55, 59, 62]],
    bassRhythm: [[0, 0], [3, 0], [6, 1], [8, 0], [10, 0], [12, 1], [14, 0]],
    stabRhythm: [2, 6, 10, 14],
    leadRhythm: [1, 0, 1, 0, 1, 1, 0, 1, 0, 1, 0, 1, 1, 0, 1, 0],
    leadStart: 76, leadMin: 69, leadMax: 88,
    kicks: [0, 8, 10],
    ghosts: 0.25,
    duty1: 0x84, duty2: 0x02, triCtl: 0x30,
    palette: [0x0f, 0x2c, 0x1c, 0x30, 0x0f, 0x14, 0x24, 0x34, 0x0f, 0x11, 0x21, 0x31, 0x0f, 0x1b, 0x2b, 0x3b,
      0x0f, 0x2c, 0x1c, 0x30, 0x0f, 0x14, 0x24, 0x34, 0x0f, 0x11, 0x21, 0x31, 0x0f, 0x1b, 0x2b, 0x3b],
    flashColor: 0x04,
    scrollMask: 0x00,
    fx: 3, fy: 5, shift: 3,
  },
  {
    file: "hex-garden.nes",
    text: ["HEX GARDEN", "DEMO CART B", "D-DORIAN"],
    seed: 6502,
    speed: 7, // ~128.6 BPM
    tonic: 50,
    scale: DORIAN,
    chords: [[50, 53, 57], [55, 59, 62], [57, 60, 64], [48, 52, 55]],
    bassRhythm: [[0, 0], [4, 1], [6, 0], [8, 0], [11, 1], [12, 0], [14, 1]],
    stabRhythm: [2, 7, 10, 15],
    leadRhythm: [1, 1, 0, 1, 1, 0, 1, 0, 1, 1, 0, 1, 0, 1, 1, 0],
    leadStart: 74, leadMin: 67, leadMax: 86,
    kicks: [0, 6, 8],
    ghosts: 0.4,
    duty1: 0x45, duty2: 0x83, triCtl: 0x40,
    palette: [0x0f, 0x2a, 0x1a, 0x38, 0x0f, 0x26, 0x16, 0x36, 0x0f, 0x2a, 0x29, 0x39, 0x0f, 0x23, 0x13, 0x33,
      0x0f, 0x2a, 0x1a, 0x38, 0x0f, 0x26, 0x16, 0x36, 0x0f, 0x2a, 0x29, 0x39, 0x0f, 0x23, 0x13, 0x33],
    flashColor: 0x07,
    scrollMask: 0x01,
    fx: 7, fy: 2, shift: 2,
  },
];

mkdirSync(new URL("../public/demo/", import.meta.url), { recursive: true });
for (const c of CARTS) {
  const rom = buildRom(c);
  writeFileSync(new URL(`../public/demo/${c.file}`, import.meta.url), rom);
  console.log(`built public/demo/${c.file} (${rom.length} bytes)`);
}
