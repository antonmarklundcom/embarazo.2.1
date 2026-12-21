import { adminDb, requireAdmin } from "@/lib/server/admin";
import {
  ERROR_STATS_SHOW_DAYS,
  errorRows,
  heartbeats,
  summariseErrors,
  type HeartbeatJob,
} from "@/lib/server/errorStats";
import { drizzlePushHealthStore, pushHealth } from "@/lib/server/pushHealth";

// Plan item 1.8 — "¿se rompió algo?" sin leer logs.
//
// Solo conteos: cuántas veces se mostró una pantalla de error, por día, grupo
// de rutas, tipo y versión de la app. No hay usuaria, dirección, mensaje,
// stack ni URL que mostrar, porque la tabla no los tiene. Debajo, cuándo
// corrieron por última vez el envío de avisos y el mantenimiento, y cuándo
// salió el último aviso.

export const dynamic = "force-dynamic";

const KIND_LABEL: Record<string, string> = {
  render: "Pantalla de error",
  root: "La app no pudo cargar",
  chunk: "No cargó un archivo de la app",
};

const JOB_LABEL: Record<HeartbeatJob, string> = {
  "push-dispatch": "Envío de avisos (cron) corrió por última vez",
  // Stamped on every authenticated call, even when a step failed; the cron's
  // own JSON says which step. This line answers "is the cron calling at all?".
  maintenance: "El cron de mantenimiento llamó por última vez",
};

function formatWhen(epochMs: number | null, never: string): string {
  if (epochMs === null) return never;
  return new Date(epochMs).toLocaleString("es-PY", {
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function Card({ children }: { children: React.ReactNode }) {
  return <section className="rounded-card border border-line bg-white p-4 shadow-soft">{children}</section>;
}

export default async function AdminErrorsPage() {
  await requireAdmin();
  const database = adminDb();
  const now = new Date();

  const [rows, beats, health] = database
    ? await Promise.all([
        errorRows(database, ERROR_STATS_SHOW_DAYS, now).catch(() => undefined),
        heartbeats(database).catch(() => undefined),
        pushHealth(drizzlePushHealthStore(database)).catch(() => undefined),
      ])
    : [undefined, undefined, undefined];
  const summary = rows ? summariseErrors(rows, ERROR_STATS_SHOW_DAYS, now) : null;

  return (
    <div className="space-y-6">
      <Card>
        <h1 className="text-lg font-black text-ink">Errores — últimos {ERROR_STATS_SHOW_DAYS} días</h1>
        <p className="mt-1 text-sm text-muted">
          Cuántas veces se mostró una pantalla de error. Solo cantidades por día, grupo de
          pantallas, tipo y versión: nunca una cuenta, un teléfono, un mensaje ni una dirección.
          La versión es la de este servidor, u «other» si el teléfono tenía otra.
        </p>
      </Card>

      {!database ? (
        <Card>
          <h2 className="text-base font-extrabold text-ink">Sin base de datos</h2>
          <p className="mt-1 text-sm text-muted">No hay conteos que mostrar.</p>
        </Card>
      ) : rows === null ? (
        <Card>
          <h2 className="text-base font-extrabold text-ink">Falta la migración 0021</h2>
          <p className="mt-1 text-sm text-muted">
            La tabla de conteos todavía no existe. La app funciona igual; los errores no se cuentan
            hasta que se aplique.
          </p>
        </Card>
      ) : !summary ? (
        <Card>
          <p className="text-sm text-muted">No se pudieron leer los conteos ahora.</p>
        </Card>
      ) : (
        <>
          <Card>
            <h2 className="text-base font-extrabold text-ink">
              Total: <span data-testid="error-total">{summary.total}</span>
            </h2>
            <ul className="mt-3 grid grid-cols-2 gap-2 text-sm sm:grid-cols-4">
              {summary.perDay.map((entry) => (
                <li key={entry.day} className="flex justify-between rounded-tile bg-cream px-2 py-1">
                  <span className="text-muted">{entry.day.slice(5)}</span>
                  <span className="font-black text-ink">{entry.count}</span>
                </li>
              ))}
            </ul>
          </Card>
          <Card>
            <h2 className="text-base font-extrabold text-ink">Por pantalla, tipo y versión</h2>
            {summary.perBucket.length === 0 ? (
              <p className="mt-2 text-sm text-muted">Ningún error en estos días.</p>
            ) : (
              <ul className="mt-3 space-y-2">
                {summary.perBucket.map((bucket) => (
                  <li
                    key={`${bucket.routeGroup}|${bucket.kind}|${bucket.version}`}
                    className="flex items-center justify-between gap-3 rounded-tile border border-black/10 bg-cream px-3 py-2 text-sm"
                  >
                    <span className="text-ink">
                      {bucket.routeGroup} · {KIND_LABEL[bucket.kind] ?? bucket.kind} · {bucket.version}
                    </span>
                    <span className="font-black text-ink">{bucket.count}</span>
                  </li>
                ))}
              </ul>
            )}
          </Card>
        </>
      )}

      {database && (
        <Card>
          <h2 className="text-base font-extrabold text-ink">Tareas programadas</h2>
          <dl className="mt-3 space-y-2 text-sm">
            {(Object.keys(JOB_LABEL) as HeartbeatJob[]).map((job) => (
              <div key={job} className="flex justify-between gap-3">
                <dt className="text-muted">{JOB_LABEL[job]}</dt>
                <dd className="font-black text-ink">
                  {beats === null
                    ? "Falta la migración 0021"
                    : beats === undefined
                      ? "No se pudo leer"
                      : formatWhen(beats[job], "Nunca desde la migración")}
                </dd>
              </div>
            ))}
            <div className="flex justify-between gap-3">
              <dt className="text-muted">Último aviso enviado</dt>
              <dd className="font-black text-ink">
                {health === undefined
                  ? "No se pudo leer"
                  : formatWhen(health.reminders.lastSentAt, "Todavía no se envió ninguno")}
              </dd>
            </div>
          </dl>
        </Card>
      )}
    </div>
  );
}
