// One local command that runs the repo gates in order and stops at the first
// failure. Each gate's output (except MySQL diagnostics) goes to its own log file.
//
//   npm run verify                     # all gates, logs in verify-logs/
//   npm run verify -- --skip-build     # everything except `next build`
//   npm run verify -- --logs <dir>     # write logs somewhere else
//   npm run verify -- --e2e "e2e/ya-nacio.spec.ts e2e/onboarding.spec.ts"
//   npm run verify -- --e2e all        # after the build, run Playwright specs too
//
// Plain Node ESM, no dependencies. `shell: true` so the npm/npx/node commands
// resolve on Windows as well as POSIX.

import { main } from "./verify-main.mjs";

process.exitCode = await main();
