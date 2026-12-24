import { defineConfig, devices } from "@playwright/test";
import { existsSync } from "node:fs";

// P1.7 (BUILD-PLAN.md): E2E smoke tests against a production build, since
// the service worker (offline test) is disabled in `next dev`
// (next.config.ts). CI/local flow: `npm run build && npm run test:e2e`.
export default defineConfig({
  testDir: "./e2e",
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 2 : 0,
  workers: process.env.CI ? 2 : undefined,
  reporter: "list",
  use: {
    baseURL: "http://127.0.0.1:3000",
    // Each worker is its own "phone" for the server's per-address rate limit
    // (lib/rateLimit.ts, keyed on the rightmost X-Forwarded-For). Without this
    // every worker shares 127.0.0.1 and one bucket of 300 auth-status reads a
    // minute; under load the suite crossed it, the entry gate got a 429 and
    // showed "No pudimos comprobar tu cuenta" (measured: 390 page reads in the
    // 60 s before the first 429, slowest answer 327 ms — never the 10 s
    // timeout). Addresses are from TEST-NET-2 (RFC 5737). The worker index is
    // set in each worker process before this file is loaded there; a spec
    // that needs its own bucket still sets its own header (install-funnel).
    extraHTTPHeaders: { "x-forwarded-for": `198.51.100.${(Number(process.env.TEST_WORKER_INDEX ?? 0) % 250) + 1}` },
    trace: "on-first-retry",
  },
  projects: [
    {
      name: "chromium",
      use: {
        ...devices["Desktop Chrome"],
        // The app's audience is in Paraguay: date inputs and "today" are read
        // in this zone. e2e/helpers/dates.ts computes the same calendar dates
        // explicitly, so the specs do not depend on the machine's own zone.
        timezoneId: "America/Asuncion",
        // The dev container ships a pre-installed Chromium pinned to a
        // different revision than this @playwright/test version expects
        // (browser downloads are disabled there). Point at it explicitly
        // when present; falls back to Playwright's own resolution
        // (e.g. a normal CI runner with `npx playwright install`) otherwise.
        launchOptions: existsSync("/opt/pw-browsers/chromium")
          ? { executablePath: "/opt/pw-browsers/chromium" }
          : undefined,
      },
    },
  ],
  webServer: {
    // Assumes `npm run build` already ran (see package.json test:e2e).
    command: "npm run start -- -p 3000",
    url: "http://127.0.0.1:3000",
    reuseExistingServer: !process.env.CI,
    timeout: 60_000,
    env: {
      // Existing local-data suites run in an explicitly non-deployment preview.
      // account-entry.spec.ts overrides the status response to test the new gate.
      AUTH_REQUIRE_ACCOUNT: "false",
      // V1 — the enforced CSP names the object-storage origin in `connect-src`,
      // read from this variable (next.config.ts). `photo-backup.spec.ts` and
      // `csp.spec.ts` both stub a presigned PUT to this host, and a browser
      // enforces the policy before Playwright's router ever sees the request:
      // without this the stubbed bucket would be blocked rather than routed.
      //
      // This is the endpoint ONLY. The access key, secret, region and bucket
      // stay unset, so `isPhotoStorageConfigured()` is still false and the
      // unconfigured half of `photo-backup.spec.ts` tests what it always did.
      PHOTO_STORAGE_ENDPOINT: "https://bucket.example.test",
    },
  },
});
