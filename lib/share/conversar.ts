import { CONVERSAR_PUBLIC_COPY } from "@/lib/i18n/es-PY/conversar";
import { appOrigin } from "@/lib/share/links";
import { partnerWhatsAppUrl } from "@/lib/share/partner";

// Plan item 4.1 — "Para conversar" on the public site.
//
// The message a card sends to WhatsApp from the public page `/conversar`: the
// question, then the page's own address so whoever receives it can read the
// rest without an account. No `?src=`, no utm, nothing else in the link: the
// public page counts nothing, and the message carries nothing of the person
// who sent it (no week, no name, no id). `wa.me/?text=` carries no number, so
// WhatsApp opens its own contact picker; nothing is sent to our server.

/** The public, read-only page with every published card. */
export const PUBLIC_CONVERSAR_PATH = "/conversar";

/** `${origin}/conversar`, or null when there is no public http(s) origin. */
export function publicConversarLink(appUrl: string | undefined): string | null {
  const origin = appOrigin(appUrl);
  return origin ? `${origin}${PUBLIC_CONVERSAR_PATH}` : null;
}

/** The question, plus a line with the public page when there is an origin. */
export function conversarShareMessage(text: string, appUrl: string | undefined): string {
  const link = publicConversarLink(appUrl);
  return link ? `${text}\n\n${CONVERSAR_PUBLIC_COPY.shareTail} ${link}` : text;
}

/** The `wa.me` link for one card on the public page. */
export function conversarWhatsAppHref(text: string, appUrl: string | undefined): string {
  return partnerWhatsAppUrl(conversarShareMessage(text, appUrl));
}
