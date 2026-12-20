import type { Metadata } from "next";

import { DueDateCalculator } from "@/components/calculator/DueDateCalculator";
import { APP_NAME } from "@/lib/brand";
import { CALCULATOR_COPY } from "@/lib/i18n/es-PY/calculadora";
import { DEFAULT_OG_IMAGE, pageSocialMetadata } from "@/lib/seo/openGraph";

// Plan item 4.2 — a public due-date calculator that ends on her week.
//
// Under /semana, so it is public by the existing rule (`isPublicAppPath`,
// lib/auth/access.ts) with no change to the account contract. A static
// segment, so it takes precedence over /semana/[n]. The date never leaves the
// tab (components/calculator/DueDateCalculator.tsx).

const canonical = "/semana/calculadora";

export const metadata: Metadata = {
  title: CALCULATOR_COPY.metaTitle,
  description: CALCULATOR_COPY.metaDescription,
  alternates: { canonical },
  ...pageSocialMetadata({
    title: `${CALCULATOR_COPY.metaTitle} · ${APP_NAME}`,
    description: CALCULATOR_COPY.metaDescription,
    url: canonical,
    // This block replaces the root's, so the default card is named again.
    images: [DEFAULT_OG_IMAGE],
  }),
};

export default function CalculadoraPage() {
  return (
    <div className="space-y-6">
      <header className="space-y-2">
        <h1 className="text-[28px] font-black leading-tight tracking-tight text-ink sm:text-4xl">
          {CALCULATOR_COPY.title}
        </h1>
        <p className="max-w-lg text-[15px] leading-relaxed text-muted">{CALCULATOR_COPY.intro}</p>
      </header>
      <DueDateCalculator />
    </div>
  );
}
