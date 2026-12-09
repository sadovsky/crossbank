// A deliberately tiny two-pass 6502 assembler, just big enough to build the
// Crossbank demo cartridges. Operands may be numbers, label names, or
// { lo: "label" } / { hi: "label" } for immediate address bytes.

const OPS = {
  ADC: { imm: 0x69, zp: 0x65, abs: 0x6d },
  AND: { imm: 0x29, zp: 0x25 },
  ASL: { acc: 0x0a },
  BCC: { rel: 0x90 },
  BCS: { rel: 0xb0 },
  BEQ: { rel: 0xf0 },
  BIT: { abs: 0x2c, zp: 0x24 },
  BMI: { rel: 0x30 },
  BNE: { rel: 0xd0 },
  BPL: { rel: 0x10 },
  CLC: { imp: 0x18 },
  CLD: { imp: 0xd8 },
  CMP: { imm: 0xc9, zp: 0xc5 },
  CPX: { imm: 0xe0 },
  CPY: { imm: 0xc0 },
  DEC: { zp: 0xc6 },
  DEX: { imp: 0xca },
  DEY: { imp: 0x88 },
  EOR: { imm: 0x49, zp: 0x45 },
  INC: { zp: 0xe6, abs: 0xee },
  INX: { imp: 0xe8 },
  INY: { imp: 0xc8 },
  JMP: { abs: 0x4c },
  JSR: { abs: 0x20 },
  LDA: { imm: 0xa9, zp: 0xa5, abs: 0xad, absx: 0xbd, absy: 0xb9, indy: 0xb1, zpx: 0xb5 },
  LDX: { imm: 0xa2, zp: 0xa6, abs: 0xae },
  LDY: { imm: 0xa0, zp: 0xa4, abs: 0xac },
  LSR: { acc: 0x4a },
  ORA: { imm: 0x09, zp: 0x05 },
  PHA: { imp: 0x48 },
  PLA: { imp: 0x68 },
  RTI: { imp: 0x40 },
  RTS: { imp: 0x60 },
  SBC: { imm: 0xe9 },
  SEC: { imp: 0x38 },
  SEI: { imp: 0x78 },
  STA: { zp: 0x85, abs: 0x8d, absx: 0x9d, absy: 0x99, indy: 0x91, zpx: 0x95 },
  STX: { zp: 0x86, abs: 0x8e },
  STY: { zp: 0x84, abs: 0x8c },
  TAX: { imp: 0xaa },
  TAY: { imp: 0xa8 },
  TXA: { imp: 0x8a },
  TXS: { imp: 0x9a },
  TYA: { imp: 0x98 },
};

const SIZE = { imp: 1, acc: 1, imm: 2, zp: 2, zpx: 2, indy: 2, rel: 2, abs: 3, absx: 3, absy: 3 };

export class Asm {
  constructor(origin) {
    this.origin = origin;
    this.bytes = [];
    this.labels = new Map();
    this.fixups = [];
  }
  get pc() {
    return this.origin + this.bytes.length;
  }
  label(name) {
    if (this.labels.has(name)) throw new Error(`duplicate label ${name}`);
    this.labels.set(name, this.pc);
    return this;
  }
  op(mn, mode = "imp", operand) {
    const code = OPS[mn]?.[mode];
    if (code === undefined) throw new Error(`unsupported ${mn} ${mode}`);
    const at = this.bytes.length;
    this.bytes.push(code);
    const size = SIZE[mode];
    for (let i = 1; i < size; i++) this.bytes.push(0);
    if (size > 1) this.fixups.push({ at, mode, operand, pc: this.pc });
    return this;
  }
  data(arr) {
    for (const b of arr) this.bytes.push(b & 0xff);
    return this;
  }
  resolve(v) {
    if (typeof v === "number") return v;
    if (typeof v === "string") {
      if (!this.labels.has(v)) throw new Error(`unknown label ${v}`);
      return this.labels.get(v);
    }
    if (v && "lo" in v) return this.resolve(v.lo) & 0xff;
    if (v && "hi" in v) return (this.resolve(v.hi) >> 8) & 0xff;
    throw new Error(`bad operand ${JSON.stringify(v)}`);
  }
  link() {
    for (const f of this.fixups) {
      const v = this.resolve(f.operand);
      if (f.mode === "rel") {
        const d = v - f.pc;
        if (d < -128 || d > 127) throw new Error(`branch out of range at ${f.at}`);
        this.bytes[f.at + 1] = d & 0xff;
      } else if (SIZE[f.mode] === 2) {
        this.bytes[f.at + 1] = v & 0xff;
      } else {
        this.bytes[f.at + 1] = v & 0xff;
        this.bytes[f.at + 2] = (v >> 8) & 0xff;
      }
    }
    return Uint8Array.from(this.bytes);
  }
}
