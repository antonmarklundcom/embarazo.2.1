import Link from "next/link";
import type { Metadata } from "next";

import { APP_NAME } from "@/lib/brand";
import type { ConversationTheme } from "@/lib/content/schemas";
import {
  CONVERSAR_COPY,
  CONVERSAR_PUBLIC_COPY as COPY,
  CONVERSAR_THEME_LABELS,
} from "@/lib/i18n/es-PY/conversar";
import { CONVERSATION_THEMES_IN_USE, conversationCards } from "@/lib/seed/shared/conversationCards";
import { pageSocialMetadata } from "@/lib/seo/openGraph";
import { PUBLIC_CONVERSAR_PATH } from "@/lib/share/conversar";

import { ShareOnWhatsApp } from "./ShareOnWhatsApp";

// Plan item 4.1 — "Para conversar" on the public site, read-only.
//
// The same published cards as `/herramientas/conversar` (the `PUBLISHED_*`
// export, through `publishedOnly()`), all on one page, each with a WhatsApp
// link. Nothing else: no "Ya lo hablamos" marks (those live on her phone and
// belong to the private tool), no profile, no session, no cookie, no fetch.
//
// It lives outside `(app)` for the same reason as `/borrar-cuenta` and
// `/conoce`: the account gate (`AccountEntryGate`) wraps only the `(app)`
// group, so a page here is public without touching `lib/auth/access.ts`, and
// carries no bottom nav. The service worker's PRIVATE_NAVIGATION list does not
// match it, so it gets the default page caching, which is safe because the
// page is one static document for everybody.

export const metadata: Metadata = {
  title: COPY.metaTitle,
  description: COPY.metaDescription,
  alternates: { canonical: PUBLIC_CONVERSAR_PATH },
  ...pageSocialMetadata({
    title: `${COPY.metaTitle} · ${APP_NAME}`,
    description: COPY.metaDescription,
    url: PUBLIC_CONVERSAR_PATH,
  }),
};

const THEME_TONE: Record<ConversationTheme, string> = {
  casa: "bg-pastel-salvia",
  reparto: "bg-pastel-celeste",
  plata: "bg-pastel-arena",
  visitas: "bg-pastel-lavanda",
  ilusiones: "bg-pastel-rosa",
  criar: "bg-pastel-salvia",
};

export default function PublicConversarPage() {
  const total = conversationCards(null).length;

  return (
    <main id="main-content" className="mx-auto min-h-dvh max-w-2xl bg-cream px-5 py-10 text-ink">
      <p className="text-xs font-extrabold uppercase tracking-[1.6px] text-petrol">{APP_NAME}</p>
      <h1 className="mt-2 text-3xl font-black tracking-tight">{CONVERSAR_COPY.title}</h1>
      <p className="mt-3 text-[15px] leading-relaxed text-ink/90">{CONVERSAR_COPY.subtitle}</p>
      <p className="mt-2 text-sm text-muted">
        {COPY.count(total)} · {COPY.intro}
      </p>

      {CONVERSATION_THEMES_IN_USE.map((theme) => (
        <section key={theme} aria-labelledby={`tema-${theme}`} className="mt-8">
          <h2 id={`tema-${theme}`} className="text-lg font-extrabold">
            {CONVERSAR_THEME_LABELS[theme]}
          </h2>
          <ol className="mt-3 space-y-3">
            {conversationCards(theme).map((card) => (
              <li
                key={card.id}
                data-card-id={card.id}
                className={`rounded-card p-5 shadow-soft ${THEME_TONE[card.theme]}`}
              >
                <p id={`pregunta-${card.id}`} className="text-[17px] font-black leading-snug text-ink">
                  {card.text}
                </p>
                <ShareOnWhatsApp text={card.text} describedBy={`pregunta-${card.id}`} />
              </li>
            ))}
          </ol>
        </section>
      ))}

      <section className="mt-10 rounded-card bg-white p-5 shadow-soft">
        <h2 className="text-lg font-extrabold">{COPY.appTitle}</h2>
        <p className="mt-1 text-sm leading-relaxed text-ink/90">{COPY.appBody}</p>
        <Link
          href="/"
          className="mt-4 flex min-h-[48px] items-center justify-center rounded-tile bg-petrol px-4 text-sm font-extrabold text-white transition active:scale-[0.98]"
        >
          {COPY.appCta(APP_NAME)}
        </Link>
      </section>
    </main>
  );
}
