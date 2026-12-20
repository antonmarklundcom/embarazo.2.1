import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import {
  QR_MAX_VERSION,
  alignmentPatternPositions,
  encodeQr,
  formatBits,
  numDataCodewords,
  numRawDataModules,
  reedSolomonRemainder,
  type QrMatrix,
} from "./encode";

// Plan item 4.7 — the in-repo QR encoder for clinic cards, checked against
// things it did not produce itself.

/** Dark modules of `public/install-qr.svg` (another encoder's output). */
function installQr(): { size: number; dark: Set<string> } {
  const svg = readFileSync(join(process.cwd(), "public", "install-qr.svg"), "utf8");
  const viewBox = /viewBox="0 0 (\d+) (\d+)"/.exec(svg)!;
  const dark = new Set<string>();
  for (const m of svg.matchAll(/M(\d+) (\d+)h1v1h-1z/g)) dark.add(`${Number(m[1]) - 4},${Number(m[2]) - 4}`);
  return { size: Number(viewBox[1]) - 8, dark };
}

describe("QR encoder", () => {
  it("reproduces the repo's install QR module for module", () => {
    // Version 3, level M, mask 5, read from that file's own format bits.
    const reference = installQr();
    const qr = encodeQr("https://app.embarazo.com.py/", { mask: 5 });
    expect(qr.version).toBe(3);
    expect(qr.modules.length).toBe(reference.size);
    const differences: string[] = [];
    qr.modules.forEach((row, y) =>
      row.forEach((dark, x) => {
        if (dark !== reference.dark.has(`${x},${y}`)) differences.push(`${x},${y}`);
      }),
    );
    expect(differences).toEqual([]);
  });

  it("does not match the reference for a different text (the check has teeth)", () => {
    const reference = installQr();
    const qr = encodeQr("https://app.embarazo.com.py", { mask: 5 });
    let differences = 0;
    qr.modules.forEach((row, y) => row.forEach((dark, x) => { if (dark !== reference.dark.has(`${x},${y}`)) differences++; }));
    expect(differences).toBeGreaterThan(50);
  });

  it("writes the standard's format strings for level M", () => {
    // ISO/IEC 18004 table C.1, level M masks 0-7.
    const expected = [
      "101010000010010", "101000100100101", "101111001111100", "101101101001011",
      "100010111111001", "100000011001110", "100111110010111", "100101010100000",
    ];
    expect(expected.map((_, mask) => formatBits(mask).toString(2).padStart(15, "0"))).toEqual(expected);
  });

  it("computes the published Reed-Solomon example (HELLO WORLD, 1-M)", () => {
    const data = [32, 91, 11, 120, 209, 114, 220, 77, 67, 64, 236, 17, 236, 17, 236, 17];
    expect(reedSolomonRemainder(data, 10)).toEqual([196, 35, 39, 119, 235, 215, 231, 226, 93, 23]);
  });

  it("knows the standard's sizes and alignment positions for versions 1-6", () => {
    expect([1, 2, 3, 4, 5, 6].map((v) => numDataCodewords(v))).toEqual([16, 28, 44, 64, 86, 108]);
    expect([1, 2, 3, 4, 5, 6].map((v) => Math.floor(numRawDataModules(v) / 8))).toEqual([26, 44, 70, 100, 134, 172]);
    expect([1, 2, 3, 4, 5, 6].map(alignmentPatternPositions)).toEqual([
      [], [6, 18], [6, 22], [6, 26], [6, 30], [6, 34],
    ]);
  });

  it("round-trips every version it produces, with valid error correction per block", () => {
    // 10, 20, 30, 50, 70 and 100 bytes land on versions 1 to 6.
    const versions: number[] = [];
    for (const length of [10, 20, 30, 50, 70, 100]) {
      const text = `https://app.embarazo.com.py/?src=${"clinica-sur-".repeat(9)}`.slice(0, length);
      versions.push(encodeQr(text).version);
      for (let mask = 0; mask < 8; mask++) {
        const qr = encodeQr(text, { mask });
        expect(decodeForTest(qr.modules, qr.version, mask), `${text.length} bytes, mask ${mask}`).toBe(text);
      }
    }
    expect(versions).toEqual([1, 2, 3, 4, 5, 6]);
    expect(encodeQr("x".repeat(106)).version).toBe(QR_MAX_VERSION);
  });

  it("refuses text too long for a card instead of drawing a broken code", () => {
    expect(() => encodeQr("x".repeat(107))).toThrow();
    expect(() => encodeQr("hola", { mask: 8 })).toThrow();
  });

  it("picks the lowest-penalty mask by default and is deterministic", () => {
    const a = encodeQr("https://app.embarazo.com.py/?src=clinica-sur");
    const b = encodeQr("https://app.embarazo.com.py/?src=clinica-sur");
    expect(a).toEqual(b);
    expect(a.mask).toBeGreaterThanOrEqual(0);
    expect(a.mask).toBeLessThan(8);
  });
});

// --- A small decoder, for the round trip only ------------------------------------

const BLOCKS: Record<number, { blocks: number; ecc: number }> = {
  1: { blocks: 1, ecc: 10 }, 2: { blocks: 1, ecc: 16 }, 3: { blocks: 1, ecc: 26 },
  4: { blocks: 2, ecc: 18 }, 5: { blocks: 2, ecc: 24 }, 6: { blocks: 4, ecc: 16 },
};

function gfMul(x: number, y: number): number {
  let z = 0;
  for (let i = 7; i >= 0; i--) {
    z = (z << 1) ^ ((z >>> 7) * 0x11d);
    z ^= ((y >>> i) & 1) * x;
  }
  return z;
}

/** All syndromes of a received block are zero when it is a valid codeword. */
function syndromesZero(block: readonly number[], ecc: number): boolean {
  let alpha = 1;
  for (let i = 0; i < ecc; i++) {
    let s = 0;
    for (const c of block) s = gfMul(s, alpha) ^ c;
    if (s !== 0) return false;
    alpha = gfMul(alpha, 2);
  }
  return true;
}

function decodeForTest(modules: QrMatrix, version: number, mask: number): string {
  const size = modules.length;
  // Function modules: finders + separators + format areas, timing, alignment.
  const fn = Array.from({ length: size }, () => new Array<boolean>(size).fill(false));
  const mark = (x0: number, y0: number, w: number, h: number) => {
    for (let y = y0; y < y0 + h; y++) for (let x = x0; x < x0 + w; x++) if (x >= 0 && y >= 0 && x < size && y < size) fn[y]![x] = true;
  };
  mark(0, 0, 9, 9); mark(size - 8, 0, 8, 9); mark(0, size - 8, 9, 8);
  mark(6, 0, 1, size); mark(0, 6, size, 1);
  const align = alignmentPatternPositions(version);
  for (const ax of align) for (const ay of align) {
    if ((ax === 6 && ay === 6) || (ax === 6 && ay === size - 7) || (ax === size - 7 && ay === 6)) continue;
    mark(ax - 2, ay - 2, 5, 5);
  }
  const inverts = [
    (x: number, y: number) => (x + y) % 2 === 0, (_x: number, y: number) => y % 2 === 0,
    (x: number) => x % 3 === 0, (x: number, y: number) => (x + y) % 3 === 0,
    (x: number, y: number) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0,
    (x: number, y: number) => ((x * y) % 2) + ((x * y) % 3) === 0,
    (x: number, y: number) => (((x * y) % 2) + ((x * y) % 3)) % 2 === 0,
    (x: number, y: number) => (((x + y) % 2) + ((x * y) % 3)) % 2 === 0,
  ][mask]!;
  const bits: number[] = [];
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < size; vert++) {
      for (let j = 0; j < 2; j++) {
        const x = right - j;
        const y = ((right + 1) & 2) === 0 ? size - 1 - vert : vert;
        if (fn[y]![x]) continue;
        bits.push((modules[y]![x]! !== inverts(x, y)) ? 1 : 0);
      }
    }
  }
  const total = Math.floor(numRawDataModules(version) / 8);
  const codewords: number[] = [];
  for (let i = 0; i < total; i++) {
    let b = 0;
    for (let j = 0; j < 8; j++) b = (b << 1) | bits[i * 8 + j]!;
    codewords.push(b);
  }
  // De-interleave: all blocks are the same length in versions 1-6 at level M.
  const { blocks, ecc } = BLOCKS[version]!;
  const per = total / blocks;
  expect(Number.isInteger(per)).toBe(true);
  const split = Array.from({ length: blocks }, (_, b) => Array.from({ length: per }, (_, i) => codewords[i * blocks + b]!));
  for (const block of split) expect(syndromesZero(block, ecc)).toBe(true);
  const data = split.flatMap((block) => block.slice(0, per - ecc));
  // Byte mode header.
  const read = (offset: number, length: number) => {
    let v = 0;
    for (let i = 0; i < length; i++) v = (v << 1) | ((data[(offset + i) >> 3]! >> (7 - ((offset + i) & 7))) & 1);
    return v;
  };
  expect(read(0, 4)).toBe(0b0100);
  const count = read(4, 8);
  const bytes = Array.from({ length: count }, (_, i) => read(12 + i * 8, 8));
  return new TextDecoder().decode(new Uint8Array(bytes));
}
