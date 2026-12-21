// NOTE: no `import "server-only"` here, deliberately. drizzle-kit reads this
// file with plain Node to generate migrations, and the server-only shim throws
// outside a React Server Component. The guard lives in `./db.ts` instead —
// which is the file that actually holds credentials and runs queries, so it is
// the boundary that matters. This file is pure table definitions: no secrets,
// no runtime access. Importing it from a client component would only bloat the
// bundle, and `db()` would still be unreachable.

import {
  bigint,
  boolean,
  index,
  int,
  json,
  mysqlEnum,
  mysqlTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  varchar,
} from "drizzle-orm/mysql-core";

// BUILD-PLAN A1 — server-side schema (MySQL + Drizzle).
//
// Read ARCHITECTURE.md §4 (the data contract) before changing anything here.
// Two rules are structural, not stylistic:
//
//   1. `syncRecords.payload` is OPAQUE. The server stores it, returns it and
//      compares its `updatedAt`; it never queries into it, indexes it, or uses
//      it for targeting — and `/admin` never renders it. That is what keeps
//      client-side encryption of the payload a future option instead of a
//      rewrite, and it is what makes the admin panel defensible.
//   2. `contentStats` carries NO user identity. Not a user id, not a session,
//      not an IP. If a future counter needs to know "who", it does not belong
//      in this table. K15's `placementClicks` is the second counter and holds
//      to the same rule — the two of them are the complete list of tables the
//      app aggregates into, and neither can be joined to a person.
//
// `import "server-only"` at the top makes a client component importing this
// file a build error rather than a silent bundle leak.

// ---------------------------------------------------------------------------
// Auth.js core tables
//
// Shapes follow @auth/drizzle-adapter's MySQL schema so A2 can hand these
// straight to the adapter. Do not rename columns to match our conventions —
// the adapter looks them up by name (hence the snake_case OAuth token fields).
// ---------------------------------------------------------------------------

export const users = mysqlTable(
  "users",
  {
    id: varchar("id", { length: 255 }).primaryKey(),
    name: varchar("name", { length: 255 }),
    email: varchar("email", { length: 255 }).notNull(),
    emailVerified: timestamp("emailVerified", { mode: "date", fsp: 3 }),
    image: varchar("image", { length: 512 }),

    // A7: admin access. Seeded from the ADMIN_EMAILS allowlist so the first
    // admin can exist before anyone can grant the role.
    role: mysqlEnum("role", ["user", "admin"]).default("user").notNull(),

    // PR-20: email + password sign-in, alongside Google/Facebook. Null for
    // every account created through an OAuth provider — those never have a
    // password, and `authorize()` in lib/server/auth.ts treats a null hash
    // as "credentials sign-in is not possible for this email" rather than
    // ever comparing against it. Not part of the Auth.js adapter's own
    // column set, so it will never be touched by adapter-owned writes.
    passwordHash: varchar("passwordHash", { length: 255 }),

    // A2: the explicit health-data consent taken at sign-up (ARCHITECTURE.md
    // §8). Nullable because a row can exist without it — the sign-in callback
    // refuses those, and a null here is the evidence that it did. The version
    // records WHICH consent text was accepted, so re-consenting after a
    // material rewrite is a query, not an archaeology project.
    healthDataConsentAt: timestamp("healthDataConsentAt", {
      mode: "date",
      fsp: 3,
    }),
    healthDataConsentVersion: varchar("healthDataConsentVersion", {
      length: 64,
    }),

    // I1/U6 — "cerrar sesión en todos los dispositivos", for a lost or stolen
    // phone. Stamped into the JWT at sign-in and compared on every request
    // (lib/server/auth.ts): bumping it invalidates every token issued before
    // the bump, which is the only way to end a session in a JWT strategy
    // without giving up the cookie-only reads that strategy exists for.
    //
    // An INT rather than a timestamp, deliberately: the comparison is
    // equality, not ordering, so there is no clock skew to reason about and
    // no "was this token issued in the same millisecond" edge.
    sessionVersion: int("sessionVersion").default(0).notNull(),

    // I1/U6 — "forzar resincronización", for "perdí mis datos".
    //
    // Carried on every sync response. When a device sees a value different
    // from the one it stored, it resets its pull cursor to 0 and re-pulls
    // everything. Last-write-wins makes a full re-pull idempotent, so this is
    // safe to press twice and safe to press on a healthy account.
    syncEpoch: int("syncEpoch").default(0).notNull(),

    createdAt: timestamp("createdAt", { mode: "date", fsp: 3 })
      .defaultNow()
      .notNull(),
    // Set when the user asks for deletion; the purge job removes the rows. Kept
    // so an in-flight deletion is visible rather than looking like data loss.
    deletedAt: timestamp("deletedAt", { mode: "date", fsp: 3 }),
  },
  (table) => ({
    // One account per email address. Signing in with Google and then Facebook
    // on the same address links providers to this row rather than creating a
    // second account with a second copy of the pregnancy.
    emailUnique: uniqueIndex("users_email_unique").on(table.email),
  }),
);

export const accounts = mysqlTable(
  "accounts",
  {
    userId: varchar("userId", { length: 255 }).notNull(),
    type: varchar("type", { length: 255 }).notNull(),
    provider: varchar("provider", { length: 255 }).notNull(),
    providerAccountId: varchar("providerAccountId", { length: 255 }).notNull(),
    refresh_token: text("refresh_token"),
    access_token: text("access_token"),
    expires_at: int("expires_at"),
    token_type: varchar("token_type", { length: 255 }),
    scope: varchar("scope", { length: 255 }),
    id_token: text("id_token"),
    session_state: varchar("session_state", { length: 255 }),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.provider, table.providerAccountId] }),
    userIdx: index("accounts_user_idx").on(table.userId),
  }),
);

export const sessions = mysqlTable("sessions", {
  sessionToken: varchar("sessionToken", { length: 255 }).primaryKey(),
  userId: varchar("userId", { length: 255 }).notNull(),
  expires: timestamp("expires", { mode: "date", fsp: 3 }).notNull(),
});

export const verificationTokens = mysqlTable(
  "verificationTokens",
  {
    identifier: varchar("identifier", { length: 255 }).notNull(),
    token: varchar("token", { length: 255 }).notNull(),
    expires: timestamp("expires", { mode: "date", fsp: 3 }).notNull(),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.identifier, table.token] }),
  }),
);

// ---------------------------------------------------------------------------
// Pregnancies & membership (E1 family sharing)
// ---------------------------------------------------------------------------

/** Roles map to the onboarding roles in FEATURE-MAP #1. */
export const MEMBER_ROLES = ["owner", "partner", "family"] as const;
export type MemberRole = (typeof MEMBER_ROLES)[number];

export const pregnancies = mysqlTable(
  "pregnancies",
  {
    id: varchar("id", { length: 64 }).primaryKey(),
    ownerUserId: varchar("ownerUserId", { length: 255 }).notNull(),
    createdAt: timestamp("createdAt", { mode: "date", fsp: 3 })
      .defaultNow()
      .notNull(),
    updatedAt: bigint("updatedAt", { mode: "number" }).notNull(),
    deletedAt: bigint("deletedAt", { mode: "number" }),

    // Wave 0 item 0.7 — the AUTHORITY for the pareja's sharing levels, and
    // its revision. On the pregnancy, not on `companionSnapshots`: the
    // snapshot row is deleted when the last companion goes, and a revision
    // stored there would reset with it and let a stale write back in. The
    // snapshot's own share* columns stay as a projection the read path obeys,
    // written from these in the same transaction. A re-invitation starts from
    // the levels as she left them. All defaulted, so a row written by code
    // that predates the migration means "not shared, revision 0".
    sharingRevision: int("sharingRevision").default(0).notNull(),
    sharePeso: boolean("sharePeso").default(false).notNull(),
    sharePataditas: boolean("sharePataditas").default(false).notNull(),
    shareFotos: boolean("shareFotos").default(false).notNull(),

    // Wave 0 item 0.13 — "Pausar el seguimiento", held by the SERVER (PR 186
    // kept it on the phone and the server only inferred it). `pausedAt` is the
    // server's clock while paused, NULL otherwise; `pauseRevision` goes up on
    // every pause and resume (a resume must name the pause it lifts);
    // `lastPauseId` is the phone-generated id of the last pause applied, so a
    // replayed pause never re-pauses after she resumed. On the pregnancy, so
    // the last companion leaving cannot erase it. Nullable or defaulted: a row
    // written by older code means "not paused".
    pausedAt: bigint("pausedAt", { mode: "number" }),
    pauseRevision: int("pauseRevision").default(0).notNull(),
    lastPauseId: varchar("lastPauseId", { length: 36 }),
  },
  (table) => ({
    // K14 — UNIQUE, not a plain index.
    //
    // `ensurePregnancyForOwner` reads, finds nothing, and inserts. Two
    // requests from the same account arriving together (an app open racing a
    // sharing publish, or a double-tapped invite) both read nothing and both
    // insert, and the owner ends up with two pregnancies. The second one is
    // the one companions get invited to and the first is the one her device
    // keeps publishing into — a family that sees a permanently stale snapshot,
    // with no error anywhere to explain it.
    //
    // The database is the only place that race can be settled, so it settles
    // it: the losing insert gets a duplicate-key error instead of a row.
    ownerIdx: uniqueIndex("pregnancies_owner_idx").on(table.ownerUserId),
  }),
);

export const pregnancyMembers = mysqlTable(
  "pregnancyMembers",
  {
    id: varchar("id", { length: 64 }).primaryKey(),
    pregnancyId: varchar("pregnancyId", { length: 64 }).notNull(),
    userId: varchar("userId", { length: 255 }).notNull(),
    role: mysqlEnum("role", MEMBER_ROLES).notNull(),
    createdAt: timestamp("createdAt", { mode: "date", fsp: 3 })
      .defaultNow()
      .notNull(),
    revokedAt: timestamp("revokedAt", { mode: "date", fsp: 3 }),
    /**
     * K8 — "¿quién la acompaña?". The epoch ms of the control this member said
     * they would come to, or null.
     *
     * A **timestamp rather than a boolean**, deliberately: it is the only way
     * the marker can expire on its own. When the mamá moves the control, every
     * stored "yo la acompaño" stops matching it and she sees an empty list —
     * she asks again, instead of the app quietly telling her somebody is coming
     * to a date nobody agreed to. `isAccompanying` (lib/appointments.ts) is
     * that comparison, and it is the only thing that reads this column.
     *
     * It is an RSVP, not health data: the appointment it points at is already
     * in `companionSnapshots`, shared with this exact member, so K8 adds no
     * server-legible health field at all.
     */
    accompanyingAt: bigint("accompanyingAt", { mode: "number" }),
  },
  (table) => ({
    // One membership row per (pregnancy, user) — re-invites update in place.
    uniqueMember: uniqueIndex("pregnancy_members_unique").on(
      table.pregnancyId,
      table.userId,
    ),
    userIdx: index("pregnancy_members_user_idx").on(table.userId),
  }),
);

export const invites = mysqlTable(
  "invites",
  {
    // Before 0.7: the shareable code itself, and the primary key. Wave 0 item
    // 0.7 keeps it the primary key (no key change in this migration) but no
    // code reads it any more except to backfill a legacy row: rows created by
    // 0.7 store a unique, non-redeemable surrogate here (`#` + the public id,
    // which no valid code can match), and the code itself exists only in the
    // creating mother's response and link. Dropping this column's plain values
    // is a second, later migration.
    code: varchar("code", { length: 32 }).primaryKey(),
    /**
     * 0.7 — SHA-256 (hex) of the normalised (upper-case) code. Every lookup by
     * code goes through this. Nullable only for rows the pre-0.7 code inserts
     * during the rollout; the new code fills it when it meets one.
     */
    codeDigest: varchar("codeDigest", { length: 64 }),
    /** 0.7 — the public id support sees and acts on. Never the code. */
    publicId: varchar("publicId", { length: 32 }),
    pregnancyId: varchar("pregnancyId", { length: 64 }).notNull(),
    role: mysqlEnum("role", MEMBER_ROLES).notNull(),
    createdByUserId: varchar("createdByUserId", { length: 255 }).notNull(),
    createdAt: timestamp("createdAt", { mode: "date", fsp: 3 })
      .defaultNow()
      .notNull(),
    expiresAt: timestamp("expiresAt", { mode: "date", fsp: 3 }).notNull(),
    acceptedByUserId: varchar("acceptedByUserId", { length: 255 }),
    acceptedAt: timestamp("acceptedAt", { mode: "date", fsp: 3 }),
    revokedAt: timestamp("revokedAt", { mode: "date", fsp: 3 }),
  },
  (table) => ({
    pregnancyIdx: index("invites_pregnancy_idx").on(table.pregnancyId),
    codeDigestUnique: uniqueIndex("invites_code_digest_unique").on(table.codeDigest),
    publicIdUnique: uniqueIndex("invites_public_id_unique").on(table.publicId),
  }),
);

/**
 * E1 — the ONLY thing a non-owner can read.
 *
 * This table is a deliberate, narrow exception to §4.3, and it is worth being
 * explicit about. Everywhere else the server holds health data as an opaque
 * payload it cannot read. Family sharing cannot work that way: a partner
 * signing in on their own phone has to be served the week and the due date by
 * the server, so those specific fields are stored here in plain columns.
 *
 * What that buys is that the exception is *bounded and legible*. The alternative
 * — letting a companion pull the owner's `syncRecords` and filtering out notes
 * and photos — is a rule that fails open the first time somebody adds a field.
 * Here, a companion view can only ever show what is in this table, so widening
 * it is a schema change in a reviewed diff.
 *
 * The owner's device writes this; nothing else does. Journal notes, symptoms,
 * moods, weights, cycles, clinical data and photos have no column here and
 * never will (`FORBIDDEN_COMPANION_FIELDS`, asserted by test).
 */
export const companionSnapshots = mysqlTable("companionSnapshots", {
  pregnancyId: varchar("pregnancyId", { length: 64 }).primaryKey(),
  /** Friendly 1-based week (DECISIONS.md B3), not completed weeks. */
  week: int("week"),
  dueDate: bigint("dueDate", { mode: "number" }),
  nextAppointmentAt: bigint("nextAppointmentAt", { mode: "number" }),
  babyName: varchar("babyName", { length: 64 }),
  updatedAt: bigint("updatedAt", { mode: "number" }).notNull(),

  // -------------------------------------------------------------------------
  // K3 — sharing levels. The owner's per-field opt-in, for the pareja only.
  // -------------------------------------------------------------------------
  //
  // The flags are stored next to the data rather than only on the owner's
  // device, so "off" is enforced at READ time as well as at publish time. A
  // device that goes offline forever after switching a level off must not leave
  // the server serving that value; nulling it needs one write, and until that
  // write lands the flag is what the read obeys.
  //
  // Defaults are false in the column, not just in the client, because a row
  // written by an older client has to mean "not shared".
  sharePeso: boolean("sharePeso").notNull().default(false),
  sharePataditas: boolean("sharePataditas").notNull().default(false),
  /**
   * K3 records the preference; K4 is what will have anything to publish under
   * it (ARCHITECTURE.md §4.4 — photos do not leave the device until then).
   * There is deliberately no photo column here yet: guessing at K4's shape
   * would be worse than adding it when K4 knows.
   */
  shareFotos: boolean("shareFotos").notNull().default(false),

  /** Weight in GRAMS — an integer on the wire, no decimal/float rounding. */
  weightGrams: int("weightGrams"),
  weightAt: bigint("weightAt", { mode: "number" }),
  kickCount: int("kickCount"),
  kickAt: bigint("kickAt", { mode: "number" }),
});

/**
 * K2 — checklist items the owner assigned to her pareja.
 *
 * The **second** bounded exception to §4.3, and it is bounded the same way the
 * snapshot is: `itemKey` is a key from `SHARED_TASK_KEYS` (every item in
 * `lib/checklists.ts`), validated at the API boundary, and the *label* is
 * rendered from the seed on the reading device. No prose an owner types can
 * land here, because there is no column for prose and the boundary would reject
 * a key it does not recognise.
 *
 * What the server therefore learns is "this pregnancy asked its partner to pack
 * the carné" — a coarse, non-clinical fact about a shared to-do list. That is
 * the price of the feature; a companion on their own phone has to be served the
 * list by somebody. It buys the same property as `companionSnapshots`: the
 * exception is finite and reviewable, rather than "a companion can read the
 * owner's records with a filter applied".
 *
 * `family` members never see this table (`canSeeSharedTasks`).
 */
export const companionTasks = mysqlTable(
  "companionTasks",
  {
    id: varchar("id", { length: 64 }).primaryKey(),
    pregnancyId: varchar("pregnancyId", { length: 64 }).notNull(),
    /** A key from lib/checklists.ts. Never a label, never free text. */
    itemKey: varchar("itemKey", { length: 64 }).notNull(),
    /** Epoch ms when the pareja ticked it, or null. */
    doneAt: bigint("doneAt", { mode: "number" }),
    updatedAt: bigint("updatedAt", { mode: "number" }).notNull(),
  },
  (table) => ({
    // One assignment per item per pregnancy: assigning twice is the same
    // assignment, not a second row that the partner sees twice.
    pregnancyItem: uniqueIndex("companionTasks_pregnancy_item").on(
      table.pregnancyId,
      table.itemKey,
    ),
  }),
);

/**
 * K2 — "mandale ánimo": a one-tap reaction from a companion to the owner.
 *
 * `cheerId` is an id from `lib/sharing/cheers.ts` and nothing else. There is no
 * text column here and there will not be one: a free-text channel from a
 * partner or a family member into a pregnant user's home screen is a moderation
 * surface this app has no way to staff. The words live in the client seed; the
 * server stores which of five buttons somebody pressed.
 *
 * `fromUserId` is kept so the owner can be told *who* cheered — and so a
 * revoked member's cheers can be dropped with their membership.
 */
export const companionCheers = mysqlTable(
  "companionCheers",
  {
    id: varchar("id", { length: 64 }).primaryKey(),
    pregnancyId: varchar("pregnancyId", { length: 64 }).notNull(),
    fromUserId: varchar("fromUserId", { length: 255 }).notNull(),
    /** An id from CHEERS. Validated at the boundary; never prose. */
    cheerId: varchar("cheerId", { length: 32 }).notNull(),
    createdAt: bigint("createdAt", { mode: "number" }).notNull(),
    /** Epoch ms when the owner's device acknowledged it, or null. */
    seenAt: bigint("seenAt", { mode: "number" }),
  },
  (table) => ({
    byPregnancy: index("companionCheers_pregnancy").on(table.pregnancyId),
  }),
);

/**
 * K4 — the index of a user's backed-up photos (ARCHITECTURE.md §4.4, amended).
 *
 * §4.4 used to say photos never leave the device. K4 turns that into an
 * **explicit opt-in**, and this is the row that exists for a photo that has
 * been uploaded. The bytes are not here — they are in object storage under
 * `fotos/{userId}/{store}/{recordId}` — and neither is anything about the
 * pregnancy.
 *
 * `payload` is the SAME opaque envelope as `syncRecords.payload` (§4.3): the
 * photo's own metadata (which week the bump photo is from, when it was taken)
 * as JSON the server never queries into, never indexes and never uses for
 * anything. A bump photo's week is health data; putting it in a column would
 * have been a third §4.3 exception, and this one is not needed — the server
 * has no reason to know it, it only has to hand it back.
 *
 * So what the server learns from this table is: *this account has N objects,
 * of these sizes, of these types, changed at these times.* That is the honest
 * cost of "sign in and your photos are back", and the consent copy says it.
 *
 * `objectKey` is stored rather than recomputed so deletion is a fact about a
 * row rather than a re-derivation that could drift from what was written.
 */
export const photoBlobs = mysqlTable(
  "photoBlobs",
  {
    userId: varchar("userId", { length: 255 }).notNull(),
    /** "photoEntries" | "carnePhotos" — see lib/photos/keys.ts. */
    store: varchar("store", { length: 32 }).notNull(),
    recordId: varchar("recordId", { length: 64 }).notNull(),
    objectKey: varchar("objectKey", { length: 512 }).notNull(),
    contentType: varchar("contentType", { length: 64 }).notNull(),
    bytes: int("bytes").notNull(),
    /** Opaque to the server, exactly like syncRecords.payload (§4.3). */
    payload: json("payload"),
    updatedAt: bigint("updatedAt", { mode: "number" }).notNull(),
    /** Soft delete, so a second device learns the photo is gone. */
    deletedAt: bigint("deletedAt", { mode: "number" }),
    serverUpdatedAt: bigint("serverUpdatedAt", { mode: "number" }).notNull(),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.userId, table.store, table.recordId] }),
    byUser: index("photoBlobs_user_idx").on(table.userId, table.serverUpdatedAt),
  }),
);

/**
 * Wave 0 item 0.6 — "off means off" for photo backup, held by the SERVER.
 *
 * One row per account, created lazily under the account write lock the first
 * time a photo action needs it (lib/server/photos.ts `ensurePhotoConsent`).
 * `enabled` is whether uploads are accepted at all; `generation` goes up by one
 * every time backup is switched off, and every signed upload and confirm must
 * name the current one. An upload that started before a switch-off, or a phone
 * that still believes an older setting, therefore names an old generation and
 * is refused.
 *
 * A table of its own rather than columns on `users`, deliberately: password
 * sign-in selects every `users` column, so code deployed before the migration
 * would have broken login. A missing table here only disables signing and
 * confirming uploads. No payload, no health data: two numbers and a flag.
 */
export const photoBackupConsent = mysqlTable("photoBackupConsent", {
  userId: varchar("userId", { length: 255 }).primaryKey(),
  enabled: boolean("enabled").default(false).notNull(),
  generation: int("generation").default(0).notNull(),
  updatedAt: bigint("updatedAt", { mode: "number" }).notNull(),
});

// ---------------------------------------------------------------------------
// Sync (A3)
// ---------------------------------------------------------------------------

// A3 moved the canonical list to `lib/sync/stores.ts` and corrected it: the
// names here were provisional and did not match a single actual Dexie table
// (`symptomEntries` vs `journalEntries`, an `appointments` store that does not
// exist, no `pregnancy`). Both ends of the wire now read one list. The
// relative import is deliberate — drizzle-kit reads this file outside Next.js,
// where the `@/` alias does not resolve.
export {
  SYNCED_STORES,
  type SyncedStore,
} from "../sync/stores";
import { SYNCED_STORES } from "../sync/stores";

export const syncRecords = mysqlTable(
  "syncRecords",
  {
    userId: varchar("userId", { length: 255 }).notNull(),
    store: mysqlEnum("store", SYNCED_STORES).notNull(),
    recordId: varchar("recordId", { length: 128 }).notNull(),

    // Which pregnancy the record belongs to, for family sharing. Null for
    // records that are not pregnancy-scoped (e.g. cycle data).
    pregnancyId: varchar("pregnancyId", { length: 64 }),

    // Epoch milliseconds, CLIENT-authored. Last-write-wins compares these and
    // nothing else — it is the only ordering two offline devices share.
    updatedAt: bigint("updatedAt", { mode: "number" }).notNull(),
    // Soft delete so a deletion propagates to the user's other devices.
    deletedAt: bigint("deletedAt", { mode: "number" }),

    // Epoch milliseconds, SERVER-authored: when this row was last written here.
    //
    // The pull cursor uses this, never `updatedAt`. Mixing the two clocks is a
    // silent data-loss bug: a record stamped 10:00 by a phone that was offline
    // until 11:00 arrives after a device has already pulled "everything up to
    // 10:30", and would never be delivered. Ordering the pull by the server's
    // own write clock has no such gap, and A3's convergence tests fail without
    // this column.
    serverUpdatedAt: bigint("serverUpdatedAt", { mode: "number" }).notNull(),

    // OPAQUE. See the header note: never queried into, never indexed.
    payload: json("payload"),
  },
  (table) => ({
    pk: primaryKey({
      columns: [table.userId, table.store, table.recordId],
    }),
    // Drives the `GET /api/v1/sync?since=` pull, in server-clock order.
    sinceIdx: index("sync_records_since_idx").on(
      table.userId,
      table.serverUpdatedAt,
    ),
    pregnancyIdx: index("sync_records_pregnancy_idx").on(table.pregnancyId),
  }),
);

// ---------------------------------------------------------------------------
// Push (B5)
// ---------------------------------------------------------------------------

// PR-5b — re-exported from `lib/push/categories.ts`, not redeclared.
//
// This file used to carry its own copy of the list, and the copies drifted the
// moment `mimos` was added: the enum column still described three categories
// while the app offered four, so the *type* of a subscription row stopped
// matching the type of the value being written into it. A `mysqlEnum` built
// from a stale literal is worse than a type error, because the column it
// generates silently rejects the new value at runtime.
//
// The import direction is safe: `lib/push/categories.ts` is pure and
// dependency-free (it is imported by the service worker), so nothing
// server-only travels with it.
import { PUSH_CATEGORIES, type PushCategory } from "@/lib/push/categories";

export { PUSH_CATEGORIES, type PushCategory };

export const pushSubscriptions = mysqlTable(
  "pushSubscriptions",
  {
    id: varchar("id", { length: 64 }).primaryKey(),

    // B5: NULLABLE. A push endpoint is anonymous by nature — it needs no user
    // id, no email and no OAuth — and the standing rule is that the app keeps
    // working with no account. Requiring a user here would have made the
    // single most valuable engagement feature depend on the account system for
    // no technical reason. Note the consequence, handled in A5's deletion
    // plan: an anonymous subscription has no account to be deleted with, so
    // the only way to remove one is the settings toggle (which deletes by
    // endpoint) or the endpoint going stale.
    userId: varchar("userId", { length: 255 }),

    endpoint: varchar("endpoint", { length: 512 }).notNull(),
    p256dh: varchar("p256dh", { length: 255 }).notNull(),
    auth: varchar("auth", { length: 255 }).notNull(),
    // Per-category opt-ins (FEATURE-MAP #7) — each toggles independently.
    categories: json("categories").$type<PushCategory[]>().notNull(),
    createdAt: timestamp("createdAt", { mode: "date", fsp: 3 })
      .defaultNow()
      .notNull(),
    lastSeenAt: timestamp("lastSeenAt", { mode: "date", fsp: 3 }),
  },
  (table) => ({
    endpointUnique: uniqueIndex("push_subscriptions_endpoint_unique").on(
      table.endpoint,
    ),
    userIdx: index("push_subscriptions_user_idx").on(table.userId),
  }),
);

/**
 * B5 — when to poke a device, and about what kind of thing.
 *
 * This table is the whole reason server-scheduled reminders are possible at
 * all without breaking §4.3. The server cannot know when anybody's prenatal
 * control is: appointments live inside `syncRecords.payload`, which it never
 * reads. So the DEVICE schedules: it says "poke this endpoint at 09:00
 * tomorrow, category recordatorios", and the service worker composes the
 * actual sentence locally from IndexedDB when the poke arrives.
 *
 * What the server therefore learns is a timestamp and a category — never what
 * the notification says, never which appointment it is about, never the week
 * the user is in.
 */
export const pushReminders = mysqlTable(
  "pushReminders",
  {
    id: varchar("id", { length: 64 }).primaryKey(),
    // Keyed by endpoint, not by user: an anonymous subscription schedules
    // reminders exactly like a signed-in one.
    endpoint: varchar("endpoint", { length: 512 }).notNull(),
    category: mysqlEnum("category", PUSH_CATEGORIES).notNull(),
    /** Epoch ms, device-chosen. The only thing the server knows about it. */
    fireAt: bigint("fireAt", { mode: "number" }).notNull(),
    sentAt: bigint("sentAt", { mode: "number" }),
    createdAt: timestamp("createdAt", { mode: "date", fsp: 3 })
      .defaultNow()
      .notNull(),
  },
  (table) => ({
    // The dispatch query: everything due and not yet sent.
    dueIdx: index("push_reminders_due_idx").on(table.fireAt, table.sentAt),
    endpointIdx: index("push_reminders_endpoint_idx").on(table.endpoint),
  }),
);

// ---------------------------------------------------------------------------
// AI baby image (F1/F2) — the one feature with a per-use cash cost
// ---------------------------------------------------------------------------

export const aiGenerations = mysqlTable(
  "aiGenerations",
  {
    id: varchar("id", { length: 64 }).primaryKey(),
    userId: varchar("userId", { length: 255 }).notNull(),
    // "YYYY-MM" — the quota window. Denormalised so the quota check is one
    // indexed count instead of a date range scan on every request.
    quotaMonth: varchar("quotaMonth", { length: 7 }).notNull(),
    model: varchar("model", { length: 128 }).notNull(),
    status: mysqlEnum("status", ["pending", "succeeded", "failed"]).notNull(),
    // Cost in USD micros (1_000_000 = $1) so spend sums stay exact.
    costUsdMicros: int("costUsdMicros"),
    createdAt: timestamp("createdAt", { mode: "date", fsp: 3 })
      .defaultNow()
      .notNull(),
    // NOTE: input photos are never stored (ARCHITECTURE.md §10). This table
    // records that a generation happened and what it cost, nothing more.
  },
  (table) => ({
    quotaIdx: index("ai_generations_quota_idx").on(
      table.userId,
      table.quotaMonth,
    ),
    spendIdx: index("ai_generations_spend_idx").on(table.quotaMonth),
  }),
);

// ---------------------------------------------------------------------------
// Anonymous aggregate stats (C7 / I2)
// ---------------------------------------------------------------------------

export const contentStats = mysqlTable(
  "contentStats",
  {
    // Pregnancy week the reader was in, 0 = not applicable.
    week: int("week").notNull(),
    contentId: varchar("contentId", { length: 128 }).notNull(),
    // "YYYY-MM-DD" — daily buckets, so nothing resembles a session trail.
    day: varchar("day", { length: 10 }).notNull(),
    views: int("views").default(0).notNull(),
  },
  (table) => ({
    pk: primaryKey({
      columns: [table.week, table.contentId, table.day],
    }),
    // NO user column here, by design. See the header note.
  }),
);

// ---------------------------------------------------------------------------
// Sponsor click reporting (K15)
// ---------------------------------------------------------------------------

/**
 * How many people tapped a sponsored placement or a directory listing, per day.
 *
 * The shape is `contentStats`'s, deliberately and for the same reason: the
 * founder needs to be able to answer a sponsor's "what did we get last month?"
 * without leaving the app, and answering it needs a count, not a log.
 *
 * §5 D3 scopes K15 to **reporting only** — no sponsor role, no portal — and
 * this table is the whole of it. What it does not have is the point:
 *
 *   * **No user column, no session, no device, no IP.** J3 removed `week` and
 *     `department` from `/api/v1/go` precisely so a click could not be tied to
 *     a pregnancy, and K15 does not put them back through the side door. A
 *     sponsor asking for clicks by department is answered from the directory
 *     itself — every listing already has one — without the *user's* department
 *     ever travelling.
 *   * **No timestamp finer than a day.** A minute-resolution click trail on a
 *     handful of sponsors is a session reconstruction; a day bucket is a count.
 *
 * `placementId` holds the id the `/go` route resolved, which is a placement id
 * (`lib/seed/placements.json`) *or* a directory listing id
 * (`lib/seed/directory.json`) — one route serves both, both are sponsor-facing,
 * and splitting them into two tables would only mean writing the same insert
 * twice. `/admin/patrocinios` resolves each id back to its name against the
 * seed at read time, so an id that has since left the content shows as exactly
 * that instead of a number nobody can attribute.
 */
export const placementClicks = mysqlTable(
  "placementClicks",
  {
    // Long enough for our slug ids; deliberately not a foreign key — the
    // content lives in git (§5 D4), not in a table to point at.
    placementId: varchar("placementId", { length: 128 }).notNull(),
    // "YYYY-MM-DD", same daily bucket as `contentStats`.
    day: varchar("day", { length: 10 }).notNull(),
    clicks: int("clicks").default(0).notNull(),
  },
  (table) => ({
    pk: primaryKey({
      columns: [table.placementId, table.day],
    }),
    // NO user column here either. See the note above, and §4.5.
  }),
);

// ---------------------------------------------------------------------------
// Install funnel (growth plan items 16–18)
// ---------------------------------------------------------------------------

/**
 * Where installs come from and whether they stay: arrivals from the site by
 * page type, clinic QR sources, onboarding finished, first tool opened, and
 * opened again a week later — one bare increment each, per day.
 *
 * The third aggregate table, and it holds to the first two's rule: **no user,
 * session, device or IP column.** "Once per install" is decided on the device
 * (`lib/stats/funnel.client.ts`), so the server never needs to know which
 * install sent a count. `key` is a closed set or a bounded slug, validated by
 * `FunnelEventSchema` before it gets here.
 */
export const funnelStats = mysqlTable(
  "funnelStats",
  {
    metric: varchar("metric", { length: 16 }).notNull(),
    key: varchar("key", { length: 48 }).notNull(),
    // "YYYY-MM-DD", same daily bucket as `contentStats`.
    day: varchar("day", { length: 10 }).notNull(),
    count: int("count").default(0).notNull(),
  },
  (table) => ({
    pk: primaryKey({
      columns: [table.metric, table.key, table.day],
    }),
    // NO user column here either. See the note above, and §4.5.
  }),
);

// ---------------------------------------------------------------------------
// Error counts (plan item 1.8, owner decision 2)
// ---------------------------------------------------------------------------

/**
 * How many times the app's error screens were shown, per day, route group,
 * error kind and app version: one bare increment each.
 *
 * The fourth aggregate table, and it holds to the first three's rule: **no
 * user, session, device or IP column**, and nothing finer than a day. Every
 * column but `count` is a closed vocabulary (`lib/stats/errorReport.ts`): the
 * route group and kind come from short allowlists, and `version` is either the
 * server's own build revision or the constant "other", so a caller can never
 * choose what is written into it. No message, stack, URL or user agent is
 * received, let alone stored.
 */
export const errorStats = mysqlTable(
  "errorStats",
  {
    // "YYYY-MM-DD", same daily bucket as `contentStats`.
    day: varchar("day", { length: 10 }).notNull(),
    routeGroup: varchar("routeGroup", { length: 16 }).notNull(),
    kind: varchar("kind", { length: 16 }).notNull(),
    version: varchar("version", { length: 16 }).notNull(),
    count: int("count").default(0).notNull(),
  },
  (table) => ({
    pk: primaryKey({
      columns: [table.day, table.routeGroup, table.kind, table.version],
    }),
    // NO user column here either. See the note above, and §4.5.
  }),
);

/**
 * When each scheduled job last ran (plan item 1.8): one row per job name from
 * a fixed list (`lib/server/errorStats.ts`), overwritten on every run.
 * Deployment state, like `appFlags`: no user, no content, no history.
 */
export const jobHeartbeats = mysqlTable("jobHeartbeats", {
  job: varchar("job", { length: 32 }).primaryKey(),
  // Epoch ms of the last run that reached the database.
  lastRunAt: bigint("lastRunAt", { mode: "number" }).notNull(),
});

// ---------------------------------------------------------------------------
// Inactive-account retention (plan item 4.5, owner decision 6)
// ---------------------------------------------------------------------------

/**
 * When an account was last used, and where its one retention warning stands.
 *
 * A table of its own, not columns on `users`: password sign-in selects every
 * `users` column (lib/server/auth.ts), so a new column there would break login
 * for code deployed before the migration (the rule 0.6 wrote down).
 *
 * `lastActiveAt` is stamped by an authenticated sync request or app open
 * (`/api/v1/sync`, `/api/v1/auth-status`). The migration backfills every
 * existing account with the migration time, so nobody starts out "old"; an
 * account with no row is never a retention candidate at all.
 *
 * The warning: `warnClaimAt` is taken by one maintenance run before it sends
 * (so two overlapping runs send one e-mail), `warnedAt` is written only after
 * the provider accepted the message, and `warnedActiveAt` is the
 * `lastActiveAt` the warning was decided on. Deletion requires `lastActiveAt`
 * to still equal it, so any activity after the decision cancels the deletion;
 * a stamp also clears all three.
 */
export const accountActivity = mysqlTable("accountActivity", {
  userId: varchar("userId", { length: 255 }).primaryKey(),
  lastActiveAt: bigint("lastActiveAt", { mode: "number" }).notNull(),
  warnClaimAt: bigint("warnClaimAt", { mode: "number" }),
  warnedAt: bigint("warnedAt", { mode: "number" }),
  warnedActiveAt: bigint("warnedActiveAt", { mode: "number" }),
});

// ---------------------------------------------------------------------------
// Curated Q&A (K20)
// ---------------------------------------------------------------------------

/**
 * Questions submitted by signed-in users, and the answers an admin writes.
 *
 * The privacy shape is the point (§5 D5). This table holds **text a user
 * wrote**, which makes it unlike anything else the server stores: `syncRecords`
 * is opaque payload the server cannot read, and `contentStats` carries no
 * identity at all. Here the server can read the words, and a woman may well
 * describe her own pregnancy in them.
 *
 * Three consequences, all structural rather than procedural:
 *
 *   - `askedByUserId` exists **only** so she can be shown her own question's
 *     status and so account deletion can find the row. It is never selected
 *     alongside `question` for any public read, and `publicQuestions.test.ts`
 *     asserts that against the source.
 *   - Publication is opt-in *by an administrator*, never by the asker: `status`
 *     defaults to "pending" and nothing but an admin action moves it.
 *   - The published Q&A carries no author. There is no display name column to
 *     forget to omit, because there is no display name.
 */
export const communityQuestions = mysqlTable(
  "communityQuestions",
  {
    id: varchar("id", { length: 64 }).primaryKey(),
    // Who asked. For her status view and for deletion — never for display.
    askedByUserId: varchar("askedByUserId", { length: 255 }).notNull(),
    question: text("question").notNull(),
    status: mysqlEnum("status", ["pending", "approved", "rejected"])
      .default("pending")
      .notNull(),
    // Written by an admin. Null until answered; an approved row without one is
    // not publishable (see lib/community/questions.ts).
    answer: text("answer"),
    answeredByUserId: varchar("answeredByUserId", { length: 255 }),
    createdAt: timestamp("createdAt", { mode: "date", fsp: 3 })
      .defaultNow()
      .notNull(),
    decidedAt: timestamp("decidedAt", { mode: "date", fsp: 3 }),
  },
  (table) => ({
    // The public read is "approved, newest first"; the admin read is
    // "pending, oldest first". Both are this index.
    statusIdx: index("community_questions_status_idx").on(
      table.status,
      table.createdAt,
    ),
    askedByIdx: index("community_questions_asked_by_idx").on(table.askedByUserId),
  }),
);

// ---------------------------------------------------------------------------
// Admin audit (A7)
// ---------------------------------------------------------------------------

export const adminAudit = mysqlTable(
  "adminAudit",
  {
    id: varchar("id", { length: 64 }).primaryKey(),
    actorUserId: varchar("actorUserId", { length: 255 }).notNull(),
    action: varchar("action", { length: 128 }).notNull(),
    targetUserId: varchar("targetUserId", { length: 255 }),
    // Context for the action (never health content).
    meta: json("meta"),
    createdAt: timestamp("createdAt", { mode: "date", fsp: 3 })
      .defaultNow()
      .notNull(),
  },
  (table) => ({
    actorIdx: index("admin_audit_actor_idx").on(table.actorUserId),
    targetIdx: index("admin_audit_target_idx").on(table.targetUserId),
  }),
);

// ---------------------------------------------------------------------------
// Runtime feature flags (I5 / U1)
// ---------------------------------------------------------------------------
//
// One row per key in `lib/flags/keys.ts`'s `FLAG_KEYS`, written only through
// `setFlag` so that no flag can change without an `adminAudit` row next to it.
//
// The key is the primary key rather than a surrogate id: there is exactly one
// current value per flag, and an autoincrement id would invite a second row
// for the same key and a "whichever we read first" bug in production
// behaviour. `updatedBy` is an admin user id and is deliberately not a foreign
// key — A5's deletion removes users and must not be blocked by, or cascade
// into, the record of what was switched on. It resolves to nobody afterwards,
// exactly like `adminAudit.actorUserId`.
export const appFlags = mysqlTable("appFlags", {
  key: varchar("key", { length: 64 }).primaryKey(),
  value: boolean("value").default(false).notNull(),
  updatedAt: timestamp("updatedAt", { mode: "date", fsp: 3 })
    .defaultNow()
    .notNull(),
  updatedBy: varchar("updatedBy", { length: 255 }),
});

export const schema = {
  users,
  accounts,
  sessions,
  verificationTokens,
  pregnancies,
  pregnancyMembers,
  invites,
  companionSnapshots,
  companionTasks,
  companionCheers,
  photoBlobs,
  photoBackupConsent,
  syncRecords,
  pushSubscriptions,
  pushReminders,
  aiGenerations,
  contentStats,
  placementClicks,
  funnelStats,
  errorStats,
  jobHeartbeats,
  accountActivity,
  communityQuestions,
  adminAudit,
  appFlags,
};
