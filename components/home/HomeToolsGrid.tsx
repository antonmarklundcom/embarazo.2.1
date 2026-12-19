// W4: the "Herramientas" section of "Hoy", moved verbatim out of
// `app/(app)/page.tsx` with the tile it is the only caller of.

import Link from "next/link";

// D1: one icon set, shared with the herramientas grid so the two cannot drift.
import { ToolIcon, type ToolIconName } from "@/components/ToolIcon";
import { PUBLISHED_FOOD } from "@/lib/seed/food";

/**
 * `baby`: the birth is recorded, so the two pregnancy-only tools (kicks and
 * contractions) are not offered; the routes stay reachable by URL.
 */
export function HomeToolsGrid({ baby = false }: { baby?: boolean }) {
  return (
    <section aria-labelledby="herramientas" className="space-y-2.5 pt-1">
      <h2
        id="herramientas"
        className="text-[11px] font-extrabold uppercase tracking-[1.6px] text-petrol"
      >
        Herramientas
      </h2>
      <div className="grid grid-cols-2 gap-3">
        {!baby && (
          <>
            <ToolCard href="/herramientas/pataditas" title="Pataditas" subtitle="Contá movimientos" icon="feet" />
            <ToolCard href="/herramientas/contracciones" title="Contracciones" subtitle="Cronometrá" icon="timer" />
          </>
        )}
        <ToolCard href="/herramientas/peso" title="Peso" subtitle="Seguí tu progreso" icon="scale" />
        <ToolCard
          href="/herramientas/fotos"
          title="Fotos"
          subtitle={baby ? "Recuerdos de tu bebé" : "Diario de tu panza"}
          icon="camera"
        />
        {/* The food list is gated on a medical reviewer and ships empty until
            one signs it. Featuring it on Hoy sent her from the first screen
            to "todavía no fue revisada"; the toolbox still lists it. */}
        {PUBLISHED_FOOD.length > 0 ? (
          <ToolCard href="/herramientas/comer" title="¿Puedo comer...?" subtitle="Buscá un alimento" icon="food" />
        ) : (
          <ToolCard href="/herramientas/sintomas" title="Síntomas" subtitle="Anotá cómo te sentís" icon="symptoms" />
        )}
      </div>
    </section>
  );
}

function ToolCard({
  href,
  title,
  subtitle,
  icon,
}: {
  href: string;
  title: string;
  subtitle: string;
  icon: ToolIconName;
}) {
  return (
    <Link
      href={href}
      className="flex items-center gap-3 rounded-card border border-line bg-white p-3.5 transition active:scale-[0.98]"
    >
      <ToolIcon name={icon} />
      <div className="min-w-0">
        <p className="text-[15px] font-extrabold text-ink">{title}</p>
        <p className="truncate text-xs font-semibold text-muted">{subtitle}</p>
      </div>
    </Link>
  );
}
