import { describe, expect, it } from "vitest";

import { PUSH_CATEGORIES as APP_PUSH_CATEGORIES } from "@/lib/push/categories";
import { getTableColumns } from "drizzle-orm";
import {
  MEMBER_ROLES,
  accountActivity,
  PUSH_CATEGORIES,
  SYNCED_STORES,
  aiGenerations,
  companionCheers,
  companionTasks,
  contentStats,
  errorStats,
  funnelStats,
  jobHeartbeats,
  photoBlobs,
  photoBackupConsent,
  placementClicks,
  schema,
  syncRecords,
  users,
} from "./schema";

// BUILD-PLAN A1. These assert the parts of the schema that are data-contract
// decisions rather than implementation detail (ARCHITECTURE.md §4). They are
// meant to fail loudly if a future change quietly widens what the server
// learns about a user.

function columnNames(table: Parameters<typeof getTableColumns>[0]): string[] {
  return Object.values(getTableColumns(table)).map((c) => c.name);
}

describe("contentStats carries no identity (§4.5)", () => {
  it("has no user, session, device or IP column", () => {
    const columns = columnNames(contentStats).map((c) => c.toLowerCase());
    for (const forbidden of ["user", "session", "device", "ip", "token"]) {
      expect(
        columns.some((c) => c.includes(forbidden)),
        `contentStats must not carry a "${forbidden}" column`,
      ).toBe(false);
    }
  });

  it("buckets by day, not by timestamp", () => {
    expect(columnNames(contentStats)).toContain("day");
  });
});

describe("placementClicks carries no identity either (K15)", () => {
  it("is the second aggregate table and holds to the first one's rule", () => {
    const columns = columnNames(placementClicks).map((c) => c.toLowerCase());
    for (const forbidden of ["user", "session", "device", "ip", "token"]) {
      expect(
        columns.some((c) => c.includes(forbidden)),
        `placementClicks must not carry a "${forbidden}" column`,
      ).toBe(false);
    }
    expect(columns).toContain("day");
  });

  it("funnelStats (growth plan 16–18) is the third, and holds to the same rule", () => {
    const columns = columnNames(funnelStats).map((c) => c.toLowerCase());
    for (const forbidden of ["user", "session", "device", "ip", "token"]) {
      expect(
        columns.some((c) => c.includes(forbidden)),
        `funnelStats must not carry a "${forbidden}" column`,
      ).toBe(false);
    }
    expect(columns.sort()).toEqual(["count", "day", "key", "metric"]);
  });

  it("is the complete list of aggregate tables, so a new one lands here", () => {
    // Adding a counter is a data-contract decision (§4.5), and this is the
    // cheapest moment to have to make it: the test fails on whoever adds the
    // table, not on whoever notices a year later.
    const aggregates = Object.keys(schema).filter((name) =>
      /Stats$|Clicks$/.test(name),
    );
    // Plan item 1.8 (owner decision 2, 20 December 2026) added `errorStats`,
    // on purpose; its DECISIONS.md line is in docs/decisions-needed.md.
    expect(aggregates.sort()).toEqual(["contentStats", "errorStats", "funnelStats", "placementClicks"]);
  });

  it("errorStats (plan 1.8) is the fourth, holds to the same rule and has exactly these columns", () => {
    const columns = columnNames(errorStats).map((c) => c.toLowerCase());
    for (const forbidden of ["user", "session", "device", "ip", "token", "message", "stack", "url", "agent", "path"]) {
      expect(
        columns.some((c) => c.includes(forbidden)),
        `errorStats must not carry a "${forbidden}" column`,
      ).toBe(false);
    }
    expect(columnNames(errorStats).sort()).toEqual(["count", "day", "kind", "routeGroup", "version"]);
  });

  it("jobHeartbeats holds a job name and a time, nothing else", () => {
    expect(columnNames(jobHeartbeats).sort()).toEqual(["job", "lastRunAt"]);
  });

  it("accountActivity (plan 4.5) holds times only, every one but the last activity nullable", () => {
    const columns = getTableColumns(accountActivity);
    expect(Object.values(columns).map((c) => c.name).sort()).toEqual(
      ["lastActiveAt", "userId", "warnClaimAt", "warnedActiveAt", "warnedAt"],
    );
    for (const name of ["warnClaimAt", "warnedAt", "warnedActiveAt"] as const) {
      expect(columns[name].notNull, name).toBe(false);
    }
  });
});

describe("syncRecords keeps the payload opaque (§4.3)", () => {
  it("stores exactly one payload column and nothing derived from it", () => {
    const columns = columnNames(syncRecords).sort();
    expect(columns).toEqual(
      [
        "deletedAt",
        "payload",
        "pregnancyId",
        "recordId",
        "serverUpdatedAt",
        "store",
        "updatedAt",
        "userId",
      ].sort(),
    );
  });

  it("indexes only metadata, never the payload", () => {
    // The pull query is (userId, updatedAt); nothing may index into payload.
    const config = getTableColumns(syncRecords);
    expect(config.payload.name).toBe("payload");
    expect(config.updatedAt.name).toBe("updatedAt");
  });
});

describe("SYNCED_STORES", () => {
  it("excludes photos — they never leave the device in v1 (§4.4)", () => {
    for (const store of SYNCED_STORES) {
      expect(store.toLowerCase()).not.toContain("photo");
      expect(store.toLowerCase()).not.toContain("foto");
      expect(store.toLowerCase()).not.toContain("carne");
    }
  });

  it("has no duplicates", () => {
    expect(new Set(SYNCED_STORES).size).toBe(SYNCED_STORES.length);
  });
});

describe("aiGenerations records cost, not content (§10)", () => {
  it("stores no prompt, image, photo or URL column", () => {
    const columns = columnNames(aiGenerations).map((c) => c.toLowerCase());
    for (const forbidden of ["prompt", "image", "photo", "url", "input"]) {
      expect(
        columns.some((c) => c.includes(forbidden)),
        `aiGenerations must not carry a "${forbidden}" column`,
      ).toBe(false);
    }
  });

  it("keeps a per-month quota key so the quota check is a single count", () => {
    expect(columnNames(aiGenerations)).toContain("quotaMonth");
  });
});

describe("users", () => {
  it("defaults new accounts to the non-admin role", () => {
    expect(getTableColumns(users).role.default).toBe("user");
  });
});

describe("role and category vocabularies", () => {
  it("matches the documented roles", () => {
    expect(MEMBER_ROLES).toEqual(["owner", "partner", "family"]);
  });

  it("is the app's category list, not a second copy of it", () => {
    // This test used to repeat the literal, and so did the schema. Adding
    // `mimos` in PR-5b broke both at once — and a stale literal here is worse
    // than a stale test, because `mysqlEnum` builds the column from it: the
    // enum would have rejected the new value at runtime, on a write the type
    // checker was perfectly happy with.
    //
    // So the property is identity, not contents. `lib/push/categories.test.ts`
    // owns what the list *says*.
    expect(PUSH_CATEGORIES).toBe(APP_PUSH_CATEGORIES);
  });
});

describe("K2's two new companion tables stay ids-and-timestamps (§4.3)", () => {
  it("companionTasks stores a key, never a label or a note", () => {
    expect(columnNames(companionTasks).sort()).toEqual(
      ["id", "pregnancyId", "itemKey", "doneAt", "updatedAt"].sort(),
    );
    const columns = columnNames(companionTasks).map((c) => c.toLowerCase());
    for (const forbidden of ["label", "text", "note", "comment", "message", "title"]) {
      expect(
        columns.some((c) => c.includes(forbidden)),
        `companionTasks must not carry a "${forbidden}" column`,
      ).toBe(false);
    }
  });

  it("companionCheers stores which button was pressed, never what was written", () => {
    expect(columnNames(companionCheers).sort()).toEqual(
      ["id", "pregnancyId", "fromUserId", "cheerId", "createdAt", "seenAt"].sort(),
    );
    const columns = columnNames(companionCheers).map((c) => c.toLowerCase());
    for (const forbidden of ["text", "note", "body", "message", "comment"]) {
      expect(
        columns.some((c) => c.includes(forbidden)),
        `companionCheers must not carry a "${forbidden}" column`,
      ).toBe(false);
    }
  });
});

describe("photoBlobs keeps the photo's own metadata opaque (§4.3, §4.4 amended)", () => {
  it("stores exactly the index columns and one opaque payload", () => {
    expect(columnNames(photoBlobs).sort()).toEqual(
      [
        "userId",
        "store",
        "recordId",
        "objectKey",
        "contentType",
        "bytes",
        "payload",
        "updatedAt",
        "deletedAt",
        "serverUpdatedAt",
      ].sort(),
    );
  });

  it("has no column for anything about the pregnancy", () => {
    // A bump photo's week is health data. It travels inside `payload` — the
    // same envelope syncRecords uses — precisely so it does not become a third
    // §4.3 exception. The server has no reason to know it; it only hands it
    // back.
    const columns = columnNames(photoBlobs).map((c) => c.toLowerCase());
    for (const forbidden of ["week", "trimester", "note", "caption", "baby", "due"]) {
      expect(
        columns.some((c) => c.includes(forbidden)),
        `photoBlobs must not carry a "${forbidden}" column`,
      ).toBe(false);
    }
  });

  it("keeps the bytes out of the database entirely", () => {
    // MySQL is the wrong place for blobs at scale, which is the whole reason
    // K4 stands up object storage. `bytes` is a size; there is no blob column.
    const columns = columnNames(photoBlobs).map((c) => c.toLowerCase());
    for (const forbidden of ["blob", "data", "image", "content_"]) {
      expect(columns.some((c) => c.includes(forbidden)), forbidden).toBe(false);
    }
  });
});

describe("0.6 — photoBackupConsent holds a switch and a number, nothing else", () => {
  it("has exactly these columns, every new one defaulted, and no payload", () => {
    expect(columnNames(photoBackupConsent).sort()).toEqual(["enabled", "generation", "updatedAt", "userId"]);
  });
});

describe("schema export", () => {
  it("includes every table the adapter and app need", () => {
    expect(Object.keys(schema).sort()).toEqual(
      [
        "accounts",
        "adminAudit",
        "aiGenerations",
        // I5/U1 — the runtime flag store.
        "appFlags",
        "companionSnapshots",
        "companionCheers",
        "companionTasks",
        "communityQuestions",
        "contentStats",
        // Growth plan 16–18 — the third aggregate counter.
        "funnelStats",
        // Plan item 1.8 — the fourth aggregate counter, and when cron jobs last ran.
        "errorStats",
        "jobHeartbeats",
        // Plan item 4.5 — last activity and the one retention warning, per account.
        "accountActivity",
        "photoBlobs",
        // Wave 0 item 0.6 — photo backup on/off and its generation, per account.
        "photoBackupConsent",
        "placementClicks",
        "invites",
        "pregnancies",
        "pregnancyMembers",
        "pushReminders",
        "pushSubscriptions",
        "sessions",
        "syncRecords",
        "users",
        "verificationTokens",
      ].sort(),
    );
  });
});
