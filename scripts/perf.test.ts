import { describe, expect, it } from "vitest";

import { redirectProblem } from "./perf.mjs";

// Plan item 1.9 — `npm run perf` must measure the page it asked for.

describe("redirectProblem", () => {
  it("accepts a run that ended on the requested page", () => {
    expect(redirectProblem("http://127.0.0.1:3101/", "http://127.0.0.1:3101/")).toBeNull();
    expect(redirectProblem("http://127.0.0.1:3101/semana/20", "http://127.0.0.1:3101/semana/20?x=1")).toBeNull();
  });

  // What the old script silently counted: Hoy redirected by the account gate.
  it("fails a run that was redirected, naming where it went", () => {
    const problem = redirectProblem("http://127.0.0.1:3101/", "http://127.0.0.1:3101/cuenta?returnTo=%2F");
    expect(problem).toMatch(/\/ was redirected to \/cuenta\?returnTo=%2F/);
    expect(problem).toMatch(/AUTH_REQUIRE_ACCOUNT=false/);
  });

  it("fails a report that does not say which page it measured", () => {
    expect(redirectProblem("http://127.0.0.1:3101/", undefined)).toMatch(/does not say/);
  });
});
