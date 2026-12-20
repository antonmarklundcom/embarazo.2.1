import { spawn } from "node:child_process";
import { createWriteStream, mkdirSync } from "node:fs";
import { resolve, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const BUILD_ENV = {
  PHOTO_STORAGE_ENDPOINT: "https://bucket.example.test",
  NEXT_PUBLIC_SUPPORT_EMAIL: "hola@mibebe.example.py",
};

const GATES = [
  {
    name: "typescript",
    command: "node node_modules/typescript/bin/tsc --noEmit --incremental false",
  },
  { name: "lint", command: "npm run lint" },
  { name: "vitest", command: "npx vitest run --maxWorkers=2" },
  { name: "test-db", command: "npm run test:db" },
  { name: "test-mysql", command: "npm run test:mysql" },
  { name: "validate-content", command: "npm run validate:content" },
  { name: "build", command: "npm run build", env: BUILD_ENV, skippable: true },
  // Plan item 1.10: checks that read the build output, so they run right after
  // it (a plain `npm test` skips them; a stale .next would mislead them). The
  // install precache budget and per-page revisions, and the first-load script
  // budget for Hoy. Skipped with the build.
  {
    name: "build-budgets",
    command: "npx vitest run lib/sw/precacheBudget.test.ts lib/invariants/firstLoadBudget.test.ts",
    env: { MIBEBE_CHECK_BUILD: "1" },
    skippable: true,
  },
];

// Optional e2e gate, run after the build because `playwright test` serves the
// production build. `--e2e all` runs every spec; otherwise the value is a list
// of spec paths. Each path is checked against a plain pattern before it reaches
// the shell.
function e2eGate(specs) {
  const target = specs === "all" ? "" : `${specs.join(" ")} `;
  return {
    name: "e2e",
    command: `node node_modules/@playwright/test/cli.js test ${target}--workers=2 --reporter=line`,
  };
}

function parseArgs(argv) {
  const options = { logs: join(ROOT, "verify-logs"), skipBuild: false, e2e: null };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--skip-build") {
      options.skipBuild = true;
    } else if (arg === "--logs") {
      const value = argv[++i];
      if (!value || value.startsWith("--")) {
        throw new Error("--logs needs a directory argument");
      }
      options.logs = resolve(process.cwd(), value);
    } else if (arg === "--e2e") {
      const value = argv[++i];
      if (!value || value.startsWith("--")) {
        throw new Error('--e2e needs spec paths or "all"');
      }
      const specs = value.trim();
      if (specs === "all") {
        options.e2e = "all";
      } else {
        options.e2e = specs.split(/\s+/);
        for (const spec of options.e2e) {
          if (!/^[\w./\\-]+\.spec\.ts$/.test(spec)) {
            throw new Error(`--e2e: not a spec path: ${spec}`);
          }
        }
      }
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  if (options.e2e && options.skipBuild) {
    throw new Error("--e2e runs against the production build; drop --skip-build");
  }
  return options;
}

// mysql2 can take connection overrides (including the database) from query
// parameters. Accept only a plain local URL with one unambiguous database.
function mysqlRefusal(raw) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    return "invalid MySQL URL";
  }
  if (url.protocol !== "mysql:" || /[?#\\\s]/.test(raw)) {
    return "expected a plain MySQL URL without options";
  }
  if (!["127.0.0.1", "localhost"].includes(url.hostname)) {
    return "host must be local (127.0.0.1 or localhost)";
  }
  if (!/^\/[\w-]*_test$/.test(url.pathname) || raw.split("/").length !== 4) {
    return "expected a single database name ending in _test";
  }
}

function runGate(gate, index, logDir, mysqlUrl) {
  const logPath = join(logDir, `${index + 1}-${gate.name}.log`);
  const started = Date.now();

  return new Promise((done) => {
    const log = createWriteStream(logPath);
    log.write(`$ ${gate.command}\n\n`);

    const env = { ...process.env, ...gate.env };
    for (const key of Object.keys(env)) {
      if (key.toUpperCase() === "TEST_DATABASE_URL") delete env[key];
    }
    if (mysqlUrl) env.TEST_DATABASE_URL = mysqlUrl;
    const child = spawn(gate.command, {
      cwd: ROOT,
      shell: true,
      env,
      // Driver diagnostics can include credentials, even across chunks.
      stdio: mysqlUrl ? "ignore" : ["ignore", "pipe", "pipe"],
    });

    child.stdout?.on("data", (chunk) => log.write(chunk));
    child.stderr?.on("data", (chunk) => log.write(chunk));

    let settled = false;
    const finish = (ok, detail) => {
      if (settled) return;
      settled = true;
      const seconds = ((Date.now() - started) / 1000).toFixed(1);
      log.end(() => done({ ok, seconds, logPath, detail }));
    };

    child.on("error", (error) => {
      log.write(mysqlUrl ? "MySQL spawn error\n" : `\nspawn error: ${error.message}\n`);
      finish(false, "spawn error");
    });
    child.on("close", (code, signal) => {
      if (mysqlUrl) log.write(`MySQL output withheld. Result: ${signal ?? code}\n`);
      if (code === 0) {
        finish(true);
      } else {
        finish(false, signal ? `signal ${signal}` : `exit ${code}`);
      }
    });
  });
}

export async function main(argv = process.argv.slice(2)) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    console.error(`verify-all: ${error.message}`);
    console.error(
      'usage: node scripts/verify-all.mjs [--skip-build] [--logs <dir>] [--e2e "<spec paths>" | --e2e all]',
    );
    return 2;
  }

  const gates = GATES.filter(gate => !(gate.skippable && options.skipBuild));
  if (options.e2e) gates.push(e2eGate(options.e2e));
  const mysqlUrl = process.env.TEST_DATABASE_URL?.trim();
  const refusal = mysqlUrl && mysqlRefusal(mysqlUrl);
  if (refusal) {
    console.log(`MySQL tests REFUSED (${refusal})`);
    console.log(`verify: passed: none`);
    console.log(`NOT RUN: ${gates.map(gate => gate.name).join(", ")}`);
    if (options.skipBuild) console.log("build NOT RUN (--skip-build)");
    return 1;
  }

  mkdirSync(options.logs, { recursive: true });
  const passed = [];
  const skipped = [];
  function summary() {
    console.log(`verify: passed: ${passed.join(", ") || "none"}`);
    for (const line of skipped) console.log(line);
    if (options.skipBuild) console.log("build NOT RUN (--skip-build)");
  }

  for (let index = 0; index < gates.length; index++) {
    const gate = gates[index];
    const mysql = gate.name === "test-mysql";
    if (mysql && !mysqlUrl) {
      skipped.push("MySQL tests NOT RUN (no TEST_DATABASE_URL)");
      continue;
    }

    const result = await runGate(gate, index, options.logs, mysql ? mysqlUrl : undefined);
    const status = result.ok ? "PASS" : "FAIL";
    console.log(`${status} ${gate.name} ${result.seconds}s ${result.logPath}`);

    if (!result.ok) {
      console.log(`verify: stopped at ${gate.name} (${result.detail})`);
      const later = gates.slice(index + 1).map(g => g.name);
      if (later.length) skipped.push(`NOT RUN: ${later.join(", ")}`);
      summary();
      return 1;
    }
    passed.push(gate.name);
  }

  summary();
  return 0;
}
