import { describe, it, expect } from "vitest";
import { NextRequest } from "next/server";
import {
  CLIENT_FLAG_KEYS,
  FLAG_DEFINITIONS,
  FLAG_KEYS,
} from "@/lib/flags/keys";
import { GET as placementsGET } from "./placements/route";
import { GET as directoryGET } from "./directory/route";
import { GET as goGET } from "./go/[id]/route";
import { GET as statsGET } from "./stats/route";
import { GET as flagsGET } from "./flags/route";

function req(path: string): NextRequest {
  return new NextRequest(`http://localhost${path}`);
}

// BUILD-PLAN J3 rewrote these. The whitelist used to be "these params and no
// others"; it is now "no params at all", so that the app can keep answering
// **"No data collected"** on the Play Data safety form
// (`docs/ANDROID-LAUNCH.md` §3.1). Every parameter these routes used to accept
// was either location-derived (`department`) or health-derived (`trimester`,
// `week`), and a health app that declares collection gets a heavier review.

/** Everything these routes used to take. None of it may be accepted now. */
const RETIRED_PARAMS = [
  "department=capital",
  "trimester=2",
  "week=24",
  "category=sanatorio",
  "q=sanatorio",
];

describe("/api/v1/placements takes no parameters (J3)", () => {
  it("rejects every parameter it used to accept", async () => {
    for (const param of RETIRED_PARAMS) {
      const res = await placementsGET(req(`/api/v1/placements?${param}`));
      expect(res.status, `${param} must be rejected`).toBe(400);
    }
  });

  it("rejects anything else too", async () => {
    const res = await placementsGET(req("/api/v1/placements?email=foo@bar.com"));
    expect(res.status).toBe(400);
  });

  it("returns every placement when asked for nothing", async () => {
    const res = await placementsGET(req("/api/v1/placements"));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(Array.isArray(body.placements)).toBe(true);
  });

  it("sets a cacheable, cookie-free response", async () => {
    const res = await placementsGET(req("/api/v1/placements"));
    expect(res.headers.get("Cache-Control")).toContain("max-age=3600");
    expect(res.headers.get("Set-Cookie")).toBeNull();
  });
});

describe("/api/v1/directory takes no parameters (J3)", () => {
  it("rejects every parameter it used to accept", async () => {
    for (const param of RETIRED_PARAMS) {
      const res = await directoryGET(req(`/api/v1/directory?${param}`));
      expect(res.status, `${param} must be rejected`).toBe(400);
    }
  });

  it("rejects anything else too", async () => {
    const res = await directoryGET(req("/api/v1/directory?phone=0981"));
    expect(res.status).toBe(400);
  });

  it("returns the full list, sponsored pinned on top", async () => {
    const res = await directoryGET(req("/api/v1/directory"));
    expect(res.status).toBe(200);
    const body = await res.json();

    let seenUnsponsored = false;
    for (const listing of body.listings as { isSponsored: boolean }[]) {
      if (!listing.isSponsored) seenUnsponsored = true;
      else expect(seenUnsponsored).toBe(false);
    }
  });
});

describe("/api/v1/go/[id] attribution is the id and nothing else (J3)", () => {
  const params = (id: string) => ({ params: Promise.resolve({ id }) });

  it("rejects the attribution parameters it used to accept", async () => {
    // These are the ones that made the Data safety answer a lie: trimester and
    // week are derived from the due date, department is a coarse location.
    for (const param of ["trimester=2", "department=capital", "week=24"]) {
      const res = await goGET(
        req(`/api/v1/go/anything?${param}`),
        params("anything"),
      );
      expect(res.status, `${param} must be rejected`).toBe(400);
    }
  });

  it("404s an unknown id rather than redirecting anywhere", async () => {
    const res = await goGET(
      req("/api/v1/go/no-such-listing"),
      params("no-such-listing"),
    );
    expect(res.status).toBe(404);
  });
});

// C7 added a route after J3 shipped, so it is held to the same rule here
// rather than only in its own test file: the promise is about every route, not
// about the three that existed when the promise was made.
describe("/api/v1/stats takes no parameters either (J3, extended by C7)", () => {
  it("rejects a week, a department and anything else", async () => {
    for (const param of ["week=24", "department=capital", "userId=u1"]) {
      const res = await statsGET(req(`/api/v1/stats?${param}`));
      expect(res.status, `${param} must be rejected`).toBe(400);
    }
  });

  it("answers an empty list when no database is configured", async () => {
    // Local-only mode is a supported configuration, not a broken one.
    const res = await statsGET(req("/api/v1/stats"));
    expect(res.status).toBe(200);
    expect((await res.json()).popular).toEqual([]);
  });
});

// I5/U1's /api/v1/flags is held to the same rule, and to one more that is
// specific to it: the response must never carry a server-scope key. The route
// derives that from each key's declared scope in `lib/flags/keys.ts` rather
// than from a list it keeps, so this asserts the property the derivation is
// for — `ai_baby_paused` says something about what the founder is spending,
// and it is not the device's business.
describe("/api/v1/flags takes no parameters and publishes client flags only", () => {
  it("rejects every parameter the other routes used to accept", async () => {
    for (const param of RETIRED_PARAMS) {
      const res = await flagsGET(req(`/api/v1/flags?${param}`));
      expect(res.status, `${param} must be rejected`).toBe(400);
    }
  });

  it("rejects anything else too, rather than ignoring it", async () => {
    for (const param of ["x=1", "key=recomendados", "ai_baby_paused=false"]) {
      const res = await flagsGET(req(`/api/v1/flags?${param}`));
      expect(res.status, param).toBe(400);
    }
  });

  it("answers the defaults when no database is configured", async () => {
    // Local-only mode is a supported configuration (ARCHITECTURE.md §4.2), and
    // the safe default of a flag store that cannot be read is "off".
    const res = await flagsGET(req("/api/v1/flags"));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      guarani: false,
      inactive_account_retention: false,
      nombres_link: false,
      pregunta_del_dia: false,
      recomendados: false,
    });
  });

  it("never returns a server-scope key", async () => {
    const res = await flagsGET(req("/api/v1/flags"));
    const body = (await res.json()) as Record<string, unknown>;
    for (const key of FLAG_KEYS) {
      if (FLAG_DEFINITIONS[key].scope === "server") {
        expect(Object.keys(body), `${key} is server-scope`).not.toContain(key);
      }
    }
    expect(Object.keys(body)).toEqual([...CLIENT_FLAG_KEYS]);
  });

  it("sets a cacheable, cookie-free response", async () => {
    const res = await flagsGET(req("/api/v1/flags"));
    expect(res.headers.get("Cache-Control")).toContain("max-age=60");
    expect(res.headers.get("Set-Cookie")).toBeNull();
  });
});

// K1's /api/v1/auth-status is held to the same rule, but its handler imports
// `lib/server/auth.ts` (and therefore next-auth), which does not load under
// vitest's node environment. Its boundary behaviour — the parameter rejection,
// the response shape and the no-store header — is asserted against a real build
// in `e2e/onboarding.spec.ts` instead, and its client-side parser is unit-tested
// in `lib/auth/status.test.ts`. The source scan below still covers it.

describe("no route transmits a location- or health-derived parameter (J3)", () => {
  it("is asserted against the source of every caller", async () => {
    // The routes rejecting a parameter is only half of it: a client that keeps
    // appending one would then just break. This checks the other half — that
    // nothing in the app still builds such a URL.
    const { readFileSync, readdirSync, statSync } = await import("node:fs");
    const { join } = await import("node:path");

    function filesUnder(dir: string): string[] {
      return readdirSync(dir).flatMap((entry) => {
        const full = join(dir, entry);
        return statSync(full).isDirectory() ? filesUnder(full) : [full];
      });
    }

    const sources = [
      ...filesUnder(join(process.cwd(), "app")),
      ...filesUnder(join(process.cwd(), "components")),
      // K1 put a route's path in a lib module (`lib/auth/status.ts`), so the
      // scan follows it there — a whitelist enforced only over the directories
      // that happened to hold call sites is a whitelist with a way around it.
      ...filesUnder(join(process.cwd(), "lib")),
    ].filter((f) => f.endsWith(".tsx") || f.endsWith(".ts"));

    const offenders: string[] = [];
    for (const file of sources) {
      if (file.endsWith("api.test.ts")) continue;
      const source = readFileSync(file, "utf8");
      // `stats` added by C7, `auth-status` by K1 — the scan grows with the
      // routes it protects.
      for (const match of source.matchAll(/\/api\/v1\/(go\/[^"`'\s]*|directory[^"`'\s]*|placements[^"`'\s]*|stats[^"`'\s]*|auth-status[^"`'\s]*)/g)) {
        if (match[0].includes("?")) offenders.push(`${file}: ${match[0]}`);
      }
    }

    expect(offenders, offenders.join("\n")).toEqual([]);
  });
});
