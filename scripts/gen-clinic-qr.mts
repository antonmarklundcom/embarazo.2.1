// Plan item 4.7 — printable clinic QR cards (docs/QR-CLINICS.md).
//
//   npm run gen:clinic-qr -- hospital-materno-lambare farmacia-centro-cde-2026
//
// Writes one A6 SVG card per slug, `qr-<slug>.svg`, into the folder given with
// `--out <folder>` (default: a `mibebe-qr` folder in the system temp folder).
// Everything happens on this machine: the QR is drawn by `lib/qr/encode.ts`,
// no QR service is called and nothing is sent anywhere. Do not commit the
// cards; keep the list of printed slugs as the doc says.
//
// The URL is `https://app.embarazo.com.py/?src=<slug>`. Set NEXT_PUBLIC_APP_URL
// to print for another origin (a staging check, for example).

import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { CLINIC_QR_ORIGIN, clinicCardSvg, clinicQrUrl, clinicSlug } from "../lib/qr/clinicCard.ts";

const args = process.argv.slice(2);
let out = join(tmpdir(), "mibebe-qr");
const slugs: string[] = [];
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--out") out = resolve(args[++i] ?? out);
  else slugs.push(args[i]!);
}

if (slugs.length === 0) {
  console.error("Uso: npm run gen:clinic-qr -- <slug> [<slug> ...] [--out <carpeta>]");
  process.exit(1);
}

const origin = process.env.NEXT_PUBLIC_APP_URL?.trim() || CLINIC_QR_ORIGIN;
const bad = slugs.filter((raw) => clinicQrUrl(raw, origin) === null);
if (bad.length > 0) {
  console.error(
    `No se generó nada. Slugs no válidos (minúsculas, dígitos y guiones, 1 a 40; no "semana", "pareja" ni "invita"), o el origen ${JSON.stringify(origin)} no es http(s):`,
  );
  for (const raw of bad) console.error(`  ${JSON.stringify(raw)}`);
  process.exit(1);
}

mkdirSync(out, { recursive: true });
for (const raw of slugs) {
  const slug = clinicSlug(raw)!;
  const file = join(out, `qr-${slug}.svg`);
  writeFileSync(file, clinicCardSvg(slug, origin));
  console.log(`${clinicQrUrl(slug, origin)}  ->  ${file}`);
}
