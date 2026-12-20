"use client";

import { CONVERSAR_COPY } from "@/lib/i18n/es-PY/conversar";
import { conversarWhatsAppHref } from "@/lib/share/conversar";

/** Read at build time, like every other share link in the app. */
const APP_URL = process.env.NEXT_PUBLIC_APP_URL;

/**
 * One card's WhatsApp link on the public page. The `wa.me` URL is built here
 * from the card's fixed text; no request goes to our server, and nothing of
 * the visitor is read or added.
 */
export function ShareOnWhatsApp({ text, describedBy }: { text: string; describedBy: string }) {
  return (
    <a
      href={conversarWhatsAppHref(text, APP_URL)}
      target="_blank"
      rel="noopener noreferrer"
      aria-describedby={describedBy}
      className="mt-3 flex min-h-[44px] w-full items-center justify-center rounded-tile border border-line bg-white px-4 text-sm font-extrabold text-petrol transition active:scale-[0.99]"
    >
      {CONVERSAR_COPY.share}
    </a>
  );
}
