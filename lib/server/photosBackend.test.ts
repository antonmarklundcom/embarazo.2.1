import { describe, expect, it } from "vitest";
import { drizzle } from "drizzle-orm/mysql2";
import type { Connection } from "mysql2/promise";

import { schema } from "./schema";
import { drizzlePhotosBackend } from "./photosBackend";

// Fix round 1 (review of PR 198), finding 4: the delete-all route forgets a
// row outside the account lock, after its object is gone. A deletion made
// meanwhile turns that row into a tombstone with the SAME object key; the
// tombstone must survive, or a late confirm of a photo she deleted is
// accepted again. The statement is asserted on the SQL the real backend
// emits; the MySQL suite (not run here) covers the row itself.

function captured() {
  const statements: string[] = [];
  const client = {
    async query({ sql }: { sql: string }) {
      statements.push(sql);
      return [{ affectedRows: 0 }, []];
    },
  };
  const database = drizzle(client as unknown as Connection, { schema, mode: "default" });
  return { backend: drizzlePhotosBackend(database as never), statements };
}

describe("drizzlePhotosBackend.deleteRow", () => {
  it("removes only a LIVE row that still points at the object just deleted", async () => {
    const { backend, statements } = captured();
    await backend.deleteRow("u1", "photoEntries", "r1", "fotos/u1/photoEntries/r1");
    expect(statements).toHaveLength(1);
    expect(statements[0]).toMatch(/^delete from `photoBlobs`/);
    expect(statements[0]).toContain("`photoBlobs`.`objectKey` = ?");
    expect(statements[0]).toContain("`photoBlobs`.`deletedAt` is null");
  });
});
