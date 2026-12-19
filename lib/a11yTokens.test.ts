import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// Plan 2.8 — two rules that are easy to undo by accident, checked on the
// source: text colours reach WCAG AA 4.5:1 on the tinted cards they sit on,
// and no screen sets text smaller than 0.75rem.

const css = readFileSync(join(process.cwd(), "app", "globals.css"), "utf8");

function token(name: string): string {
  const match = css.match(new RegExp(`--${name}:\\s*(#[0-9A-Fa-f]{6})`));
  if (!match) throw new Error(`token --${name} not found in app/globals.css`);
  return match[1]!;
}

function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}

/** WCAG 2.x contrast ratio. */
export function contrast(a: string, b: string): number {
  const [x, y] = [luminance(a), luminance(b)];
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}

const SURFACES = ["white", "cream", "pastel-rosa", "pastel-arena", "pastel-celeste", "pastel-salvia", "pastel-lavanda", "peach"];
const surface = (name: string) => (name === "white" ? "#FFFFFF" : token(`color-${name}`));

describe("text colours on tinted cards", () => {
  it("computes the WCAG ratio the way the plan's numbers were checked", () => {
    expect(contrast("#000000", "#FFFFFF")).toBeCloseTo(21, 5);
    // The plan's three failures, recomputed on the old values.
    expect(contrast("#B5553A", "#F3DAD4")).toBeCloseTo(3.65, 2);
    expect(contrast("#B5553A", "#F8E2CB")).toBeCloseTo(3.87, 2);
    expect(contrast("#6F8A66", "#FCFBF9")).toBeCloseTo(3.69, 2);
  });

  it("terracotta text reaches 4.5:1 on every card surface", () => {
    for (const name of SURFACES) {
      expect(contrast(token("text-color-terracotta"), surface(name)), name).toBeGreaterThanOrEqual(4.5);
    }
  });

  it("sage text reaches 4.5:1 on white and cream, where its messages sit", () => {
    for (const name of ["white", "cream"]) {
      expect(contrast(token("text-color-sage"), surface(name)), name).toBeGreaterThanOrEqual(4.5);
    }
  });

  it("keeps the fills: the brand terracotta and sage themselves do not change", () => {
    expect(token("color-terracotta")).toBe("#B5553A");
    expect(token("color-sage")).toBe("#6F8A66");
  });
});

// ---------------------------------------------------------------------------

const TOO_SMALL = /\btext-\[(\d+(?:\.\d+)?)(px|rem)\]/g;

/** Arbitrary font sizes below 12px / 0.75rem in a piece of source. */
export function tooSmallSizes(source: string): string[] {
  const found: string[] = [];
  for (const match of source.matchAll(TOO_SMALL)) {
    const px = match[2] === "rem" ? Number(match[1]) * 16 : Number(match[1]);
    if (px < 12) found.push(match[0]);
  }
  return found;
}

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) return entry === "admin" ? [] : sources(path);
    return /\.tsx?$/.test(entry) && !/\.test\.tsx?$/.test(entry) ? [path] : [];
  });
}

describe("smallest text", () => {
  it("flags sizes under 0.75rem and lets 0.75rem and up through", () => {
    expect(tooSmallSizes('className="text-[11px] text-[10px] text-[0.7rem]"')).toEqual([
      "text-[11px]",
      "text-[10px]",
      "text-[0.7rem]",
    ]);
    expect(tooSmallSizes('className="text-xs text-[12px] text-[0.75rem] text-[15px]"')).toEqual([]);
  });

  it("no screen sets text below 0.75rem (the owner's admin pages aside)", () => {
    const offenders = ["app", "components"]
      .flatMap((dir) => sources(join(process.cwd(), dir)))
      .flatMap((file) => tooSmallSizes(readFileSync(file, "utf8")).map((size) => `${file}: ${size}`));
    expect(offenders).toEqual([]);
  });
});
