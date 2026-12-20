// Plan item 4.7 — the printable clinic QR card (docs/QR-CLINICS.md).
//
// The card points at `https://app.embarazo.com.py/?src=<slug>`, the URL the
// doc says to print. The slug rule here is the funnel's (`QR_SOURCE_RE` and
// `qrSource` in lib/stats/funnel.ts; `clinicCard.test.ts` keeps them equal):
// a slug the app would drop is refused here, before anything is printed, and
// so are the three share words the funnel reserves.
//
// Relative `.ts` imports only: `scripts/gen-clinic-qr.mts` runs this under
// `node --experimental-strip-types`, which does not resolve the `@/` alias.

import { APP_NAME } from "../brand.ts";
import { QR_CARD_COPY } from "../i18n/es-PY/qrCard.ts";
import { encodeQr, type QrMatrix } from "./encode.ts";

/** docs/QR-CLINICS.md: the production origin the cards are printed with. */
export const CLINIC_QR_ORIGIN = "https://app.embarazo.com.py";

/** Same rule as `QR_SOURCE_RE` in lib/stats/funnel.ts. */
export const CLINIC_SLUG_RE = /^[a-z0-9-]{1,40}$/;

/** `?src=` words the funnel counts as an in-app share, never as a clinic. */
export const RESERVED_SLUGS = ["semana", "pareja", "invita"] as const;

/** The slug as the app will count it, or null when the app would drop it. */
export function clinicSlug(raw: string): string | null {
  const value = raw.trim().toLowerCase();
  if (!CLINIC_SLUG_RE.test(value)) return null;
  if ((RESERVED_SLUGS as readonly string[]).includes(value)) return null;
  return value;
}

/** The URL to print, or null for a slug the app would not count. */
export function clinicQrUrl(raw: string, origin: string = CLINIC_QR_ORIGIN): string | null {
  const slug = clinicSlug(raw);
  if (!slug || !/^https?:\/\/[^/?#\s]+$/.test(origin.replace(/\/+$/, ""))) return null;
  return `${origin.replace(/\/+$/, "")}/?src=${slug}`;
}

/** One `<path>` `d` for the dark modules, offset by the quiet zone. */
export function qrPathData(modules: QrMatrix, quiet = 4): string {
  const parts: string[] = [];
  modules.forEach((row, y) =>
    row.forEach((dark, x) => {
      if (dark) parts.push(`M${x + quiet} ${y + quiet}h1v1h-1z`);
    }),
  );
  return parts.join("");
}

const escapeXml = (text: string) =>
  text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/**
 * A printable A6 card (105 x 148 mm) as a standalone SVG: the app's name, one
 * line about it, the QR and the address to type. Nothing is loaded from
 * anywhere: no image, no font file, no script, no link.
 */
export function clinicCardSvg(raw: string, origin: string = CLINIC_QR_ORIGIN): string {
  const url = clinicQrUrl(raw, origin);
  if (!url) throw new Error(`Slug no válido para una tarjeta QR: ${JSON.stringify(raw)}`);
  const { modules } = encodeQr(url);
  const quiet = 4;
  const side = modules.length + quiet * 2;
  const host = new URL(url).host;
  const qrSize = 760;
  const qrX = (1050 - qrSize) / 2;
  const text = (y: number, size: number, weight: number, value: string, fill = "#322E29") =>
    `<text x="525" y="${y}" text-anchor="middle" font-family="Nunito Sans, Arial, sans-serif" font-size="${size}" font-weight="${weight}" fill="${fill}">${escapeXml(value)}</text>`;
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="105mm" height="148mm" viewBox="0 0 1050 1480" role="img" aria-label="${escapeXml(`${APP_NAME}: ${url}`)}">`,
    `<rect width="1050" height="1480" fill="#FCFBF9"/>`,
    text(150, 72, 900, APP_NAME, "#2F5D50"),
    text(240, 50, 800, QR_CARD_COPY.headline),
    text(310, 34, 600, QR_CARD_COPY.body),
    `<rect x="${qrX - 20}" y="370" width="${qrSize + 40}" height="${qrSize + 40}" rx="32" fill="#FFFFFF"/>`,
    `<svg x="${qrX}" y="390" width="${qrSize}" height="${qrSize}" viewBox="0 0 ${side} ${side}" shape-rendering="crispEdges">`,
    `<rect width="${side}" height="${side}" fill="#FFFFFF"/>`,
    `<path fill="#000000" d="${qrPathData(modules, quiet)}"/>`,
    `</svg>`,
    text(1270, 36, 700, QR_CARD_COPY.scan),
    text(1340, 34, 600, QR_CARD_COPY.typeIt(host), "#2F5D50"),
    `</svg>`,
    "",
  ].join("\n");
}
