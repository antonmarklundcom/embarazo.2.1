import "server-only";

import { gte, inArray, lt, sql } from "drizzle-orm";

import type { Database } from "./db";
import { isMissingTableError } from "./photos";
import { errorStats, jobHeartbeats } from "./schema";
import { dayKey } from "@/lib/stats/contentStats";
import { storedVersion, type ErrorReport } from "@/lib/stats/errorReport";

// Plan item 1.8, server side. Like `recordFunnel`, `recordError` has no
// parameter for an id, a session, an address or a message: adding one means
// changing this signature, which is the moment somebody has to argue for it.

/** Days kept. The admin page shows 14; the rest is margin for a slow week. */
export const ERROR_STATS_KEEP_DAYS = 30;
/** Days shown on `/admin/errores`. */
export const ERROR_STATS_SHOW_DAYS = 14;

/** The only job names a heartbeat row can have. */
export const HEARTBEAT_JOBS = ["push-dispatch", "maintenance"] as const;
export type HeartbeatJob = (typeof HEARTBEAT_JOBS)[number];

const DAY_MS = 86_400_000;

/** Count one shown error screen today. Upsert, for the reason `recordView` gives. */
export async function recordError(
  database: Database,
  report: ErrorReport,
  serverRevision: string,
  now: Date = new Date(),
): Promise<void> {
  await database
    .insert(errorStats)
    .values({
      day: dayKey(now),
      routeGroup: report.group,
      kind: report.kind,
      version: storedVersion(report.version, serverRevision),
      count: 1,
    })
    .onDuplicateKeyUpdate({ set: { count: sql`${errorStats.count} + 1` } });
}

export interface ErrorStatRow {
  day: string;
  routeGroup: string;
  kind: string;
  version: string;
  count: number;
}

/**
 * The last `days` days of counts. `null` when the table does not exist yet
 * (code deployed before the migration), so the page can say so.
 */
export async function errorRows(
  database: Database,
  days: number = ERROR_STATS_SHOW_DAYS,
  now: Date = new Date(),
): Promise<ErrorStatRow[] | null> {
  const since = dayKey(new Date(now.getTime() - (days - 1) * DAY_MS));
  try {
    const rows = await database
      .select({
        day: errorStats.day,
        routeGroup: errorStats.routeGroup,
        kind: errorStats.kind,
        version: errorStats.version,
        count: errorStats.count,
      })
      .from(errorStats)
      .where(gte(errorStats.day, since));
    return rows.map((row) => ({ ...row, count: Number(row.count) }));
  } catch (error) {
    if (isMissingTableError(error)) return null;
    throw error;
  }
}

/** Maintenance: forget days older than the keep window. 0 before the migration. */
export async function pruneErrorStats(database: Database, now: number): Promise<number> {
  const cutoff = dayKey(new Date(now - ERROR_STATS_KEEP_DAYS * DAY_MS));
  try {
    const result = await database.delete(errorStats).where(lt(errorStats.day, cutoff));
    const header = Array.isArray(result) ? result[0] : result;
    const rows = (header as { affectedRows?: number } | undefined)?.affectedRows;
    return typeof rows === "number" ? rows : 0;
  } catch (error) {
    if (isMissingTableError(error)) return 0;
    throw error;
  }
}

/** Stamp a job's last run. Never throws: a heartbeat must not fail the job. */
export async function recordHeartbeat(
  database: Database,
  job: HeartbeatJob,
  now: number = Date.now(),
  timeoutMs = 2_000,
): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    // Bounded: the cron's response must not wait on a stuck lock for this.
    // A timed-out statement may still finish (or wait out the server's lock
    // timeout) on its pool connection; one tiny upsert per run, accepted.
    await Promise.race([
      database
        .insert(jobHeartbeats)
        .values({ job, lastRunAt: now })
        .onDuplicateKeyUpdate({ set: { lastRunAt: sql`greatest(${jobHeartbeats.lastRunAt}, ${now})` } }),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("timeout")), timeoutMs); }),
    ]);
    return true;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/** Last run per job; `null` when the table does not exist yet. */
export async function heartbeats(
  database: Database,
): Promise<Record<HeartbeatJob, number | null> | null> {
  try {
    const rows = await database
      .select({ job: jobHeartbeats.job, lastRunAt: jobHeartbeats.lastRunAt })
      .from(jobHeartbeats)
      .where(inArray(jobHeartbeats.job, [...HEARTBEAT_JOBS]));
    const result = Object.fromEntries(HEARTBEAT_JOBS.map((job) => [job, null])) as Record<
      HeartbeatJob,
      number | null
    >;
    for (const row of rows) {
      if ((HEARTBEAT_JOBS as readonly string[]).includes(row.job)) {
        result[row.job as HeartbeatJob] = Number(row.lastRunAt);
      }
    }
    return result;
  } catch (error) {
    if (isMissingTableError(error)) return null;
    throw error;
  }
}

/** Pure: totals per day (newest first) and per group/kind for the page. */
export function summariseErrors(rows: readonly ErrorStatRow[], days: number, now: Date) {
  const dayList = Array.from({ length: days }, (_, i) => dayKey(new Date(now.getTime() - i * DAY_MS)));
  const perDay = new Map(dayList.map((day) => [day, 0]));
  const perBucket = new Map<string, { routeGroup: string; kind: string; version: string; count: number }>();
  let total = 0;
  for (const row of rows) {
    if (!perDay.has(row.day)) continue;
    perDay.set(row.day, (perDay.get(row.day) ?? 0) + row.count);
    total += row.count;
    const key = `${row.routeGroup}|${row.kind}|${row.version}`;
    const bucket = perBucket.get(key) ?? { routeGroup: row.routeGroup, kind: row.kind, version: row.version, count: 0 };
    bucket.count += row.count;
    perBucket.set(key, bucket);
  }
  return {
    total,
    perDay: dayList.map((day) => ({ day, count: perDay.get(day) ?? 0 })),
    perBucket: [...perBucket.values()].sort(
      (a, b) => b.count - a.count || `${a.routeGroup}${a.kind}${a.version}`.localeCompare(`${b.routeGroup}${b.kind}${b.version}`),
    ),
  };
}
