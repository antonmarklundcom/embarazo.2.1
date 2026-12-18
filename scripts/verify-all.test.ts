import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { main } from "./verify-main.mjs";

const fake = vi.hoisted(() => ({
  output: [] as string[],
  commands: [] as string[],
  fail: "",
}));
vi.mock("node:fs", () => ({
  mkdirSync: vi.fn(),
  createWriteStream: () => ({
    write: (line: string) => fake.output.push(line),
    end: (done: () => void) => done(),
  }),
}));
vi.mock("node:child_process", () => ({
  spawn(command: string, options: { env: NodeJS.ProcessEnv; stdio: unknown }) {
    fake.commands.push(command);
    const mysql = command === "npm run test:mysql";
    expect(options.env.TEST_DATABASE_URL === (mysql ? process.env.TEST_DATABASE_URL?.trim() : undefined)).toBe(true);
    const pipe = options.stdio !== "ignore";
    const child = Object.assign(new EventEmitter(), {
      stdout: pipe ? new EventEmitter() : null,
      stderr: pipe ? new EventEmitter() : null,
    });
    queueMicrotask(() => {
      if (mysql) child.stderr?.emit("data", options.env.TEST_DATABASE_URL);
      child.emit("close", command === fake.fail ? 1 : 0);
    });
    return child;
  },
}));

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fake.output.length = fake.commands.length = 0;
  fake.fail = "";
});

async function run(value?: string, args: string[] = []) {
  vi.stubEnv("TEST_DATABASE_URL", value);
  const record = (...parts: unknown[]) => { fake.output.push(parts.join(" ")); };
  vi.spyOn(console, "log").mockImplementation(record);
  vi.spyOn(console, "error").mockImplementation(record);
  const code = await main(args);
  const output = fake.output.join("\n");
  expect(output).not.toMatch(/mysql:\/\/|sentinel|all gates passed/i);
  return { code, output, summary: output.slice(output.lastIndexOf("verify: passed:")) };
}

const url = (target: string) => `mysql://sentinel@${target}`;
const mysql = "npm run test:mysql";

describe("verify MySQL gate", () => {
  it("runs the entry point even when argv uses a different checkout path", async () => {
    const { argv, exitCode } = process;
    vi.stubEnv("TEST_DATABASE_URL", undefined);
    vi.spyOn(console, "log").mockImplementation(() => {});
    fake.fail = "npm run lint";
    try {
      process.argv = [process.execPath, "X:/junction/scripts/verify-all.mjs"];
      process.exitCode = 0;
      await import("./verify-all.mjs");
      expect(fake.commands.at(-1)).toBe(fake.fail);
      expect(process.exitCode).toBe(1);
    } finally {
      process.argv = argv;
      process.exitCode = exitCode;
    }
  });

  it.each([undefined, "   "])("reports an unconfigured gate once (%s)", async value => {
    const { code, summary, output } = await run(value);
    expect(code).toBe(0);
    expect(fake.commands).not.toContain(mysql);
    expect(output.match(/^MySQL tests .*$/gm)).toEqual(["MySQL tests NOT RUN (no TEST_DATABASE_URL)"]);
    expect(summary).toContain("test-db, validate-content, build");
    expect(summary).not.toContain("test-mysql");
  });

  it.each(["localhost", "127.0.0.1"])("runs after test-db on %s", async host => {
    const { code, summary } = await run(` ${url(host + ":3306/app_test")} `, ["--skip-build"]);
    expect(code).toBe(0);
    expect(fake.commands.slice(-3)).toEqual(["npm run test:db", mysql, "npm run validate:content"]);
    expect(summary).toContain("test-db, test-mysql, validate-content\nbuild NOT RUN");
  });

  it.each([
    ["localhost/latest", "ending in _test"],
    ["remote.invalid/app_test", "host must be local"],
    ["[::1]/app_test", "host must be local"],
    ["localhost/app_test?database=latest", "without options"],
    ["localhost/app_test?host=remote.invalid", "without options"],
    ["localhost/a/../app_test", "single database"],
    ["[invalid", "invalid MySQL URL"],
  ])("refuses %s before spawning", async (target, reason) => {
    const { code, summary, output } = await run(url(target));
    expect(code).toBe(1);
    expect(fake.commands).toEqual([]);
    expect(output.match(/^MySQL tests REFUSED .*$/gm)).toHaveLength(1);
    expect(output).toContain(reason);
    expect(summary).toBe("verify: passed: none\nNOT RUN: typescript, lint, vitest, test-db, test-mysql, validate-content, build");
  });

  it("separates a skipped build from gates blocked by refusal", async () => {
    const { code, summary } = await run(url("localhost/latest"), ["--skip-build"]);
    expect(code).toBe(1);
    expect(fake.commands).toEqual([]);
    expect(summary).toBe("verify: passed: none\nNOT RUN: typescript, lint, vitest, test-db, test-mysql, validate-content\nbuild NOT RUN (--skip-build)");
  });

  it("stops on suite failure without leaking driver output", async () => {
    fake.fail = mysql;
    const { code, output, summary } = await run(url("localhost/app_test"));
    expect(code).toBe(1);
    expect(fake.commands.at(-1)).toBe(mysql);
    expect(output).toContain("FAIL test-mysql");
    expect(summary).not.toContain("test-mysql");
    expect(summary).toContain("NOT RUN: validate-content, build");
  });
  it("never reaches MySQL when test-db fails", async () => {
    fake.fail = "npm run test:db";
    const { code, summary } = await run(url("localhost/app_test"));
    expect(code).toBe(1);
    expect(fake.commands.at(-1)).toBe(fake.fail);
    expect(summary).toContain("NOT RUN: test-mysql, validate-content, build");
  });
});
