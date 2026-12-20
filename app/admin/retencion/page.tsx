import { adminDb, requireAdmin } from "@/lib/server/admin";
import {
  RETENTION_DAYS,
  WARNING_LEAD_DAYS,
  retentionDryRun,
  type RetentionDryRun,
} from "@/lib/server/accountActivity";
import { isEmailConfigured } from "@/lib/server/email";
import { getFlag } from "@/lib/server/flags";

// Plan item 4.5 / owner decision 6 — "¿qué pasaría hoy si encendiera la
// retención?" Funciona con el interruptor apagado: solo cuenta, no manda ni
// borra nada. Solo números: ni correos ni ids de cuentas.

export const dynamic = "force-dynamic";

function Card({ children }: { children: React.ReactNode }) {
  return <section className="rounded-card border border-line bg-white p-4 shadow-soft">{children}</section>;
}

function Row({ label, value, testId }: { label: string; value: number | string; testId?: string }) {
  return (
    <div className="flex justify-between gap-3">
      <dt className="text-muted">{label}</dt>
      <dd className="font-black text-ink" data-testid={testId}>{value}</dd>
    </div>
  );
}

export default async function AdminRetentionPage() {
  await requireAdmin();
  const database = adminDb();
  const enabled = await getFlag("inactive_account_retention");
  let dry: RetentionDryRun | null | undefined;
  if (database) {
    try {
      dry = await retentionDryRun(database);
    } catch {
      dry = undefined;
    }
  }

  return (
    <div className="space-y-6">
      <Card>
        <h1 className="text-lg font-black text-ink">Retención de cuentas sin uso</h1>
        <p className="mt-1 text-sm text-muted">
          Una cuenta sin uso durante {RETENTION_DAYS / 365 * 12} meses recibe un único correo{" "}
          {WARNING_LEAD_DAYS} días antes y, si nadie entra ni sincroniza en ese tiempo, se borra con
          el mismo borrado de cuenta de siempre. Las cuentas sin correo verificado, las
          administradoras y los envíos fallidos nunca se borran por esta vía.
        </p>
        <p className="mt-2 text-sm font-extrabold text-ink">
          Interruptor «inactive_account_retention»:{" "}
          <span data-testid="retention-flag">{enabled ? "ENCENDIDO" : "apagado"}</span>
          {enabled ? "" : " — no se manda ni se borra nada."}
        </p>
        <p className="mt-1 text-xs text-muted">
          Falta la confirmación de un abogado sobre el plazo antes de encenderlo.
          {isEmailConfigured() ? "" : " El correo no está configurado: sin correo no se avisa, y sin aviso no se borra."}
        </p>
      </Card>

      <Card>
        <h2 className="text-base font-extrabold text-ink">Si estuviera encendido, hoy…</h2>
        {!database ? (
          <p className="mt-2 text-sm text-muted">Sin base de datos.</p>
        ) : dry === null ? (
          <p className="mt-2 text-sm text-muted">Falta la migración 0022.</p>
        ) : dry === undefined ? (
          <p className="mt-2 text-sm text-muted">No se pudieron leer los números ahora.</p>
        ) : (
          <dl className="mt-3 space-y-2 text-sm">
            <Row label="Recibirían el correo de aviso" value={dry.wouldWarn} testId="retention-warn" />
            <Row label="Se borrarían" value={dry.wouldDelete} testId="retention-delete" />
            <Row
              label="Sin uso hace 23 meses o más, pero sin correo verificado (o administradoras): nunca se tocan"
              value={dry.neverWithoutAddress}
            />
          </dl>
        )}
      </Card>
    </div>
  );
}
