# QR cards for clinics — the URL to print

Growth plan item 18. One card design per clinic, hospital or pharmacy, each with
its own `src`, so `/admin/metricas` → **Códigos QR de clínicas** shows which
cards bring people in.

## The URL

```
https://app.embarazo.com.py/?src=<slug>
```

- `<slug>`: lowercase letters, digits and hyphens, 1–40 characters
  (`[a-z0-9-]{1,40}`). Examples: `hospital-materno-lambare`,
  `farmacia-centro-cde-2026`.
- Uppercase is lower-cased on arrival (`Clinica-Sur` counts as `clinica-sur`).
  Anything else (spaces, accents, `ñ`, more than 40 characters) is **dropped**,
  and the visit counts as "directo". Check the slug before printing.
- Put a print run or date in the slug when you want to compare two batches of
  the same clinic (`clinica-sur-2026-10`).
- Keep a list of the slugs you printed and where each card went. The app only
  ever sees the slug.

The link opens the app's home screen, which starts onboarding. Nothing else in
the URL is needed, and no other parameter is read from a QR card.

## Making the printable card

```
npm run gen:clinic-qr -- hospital-materno-lambare farmacia-centro-cde-2026 --out ./tarjetas
```

- One A6 card (105 × 148 mm) per slug, `qr-<slug>.svg`, written to `--out`
  (default: a `mibebe-qr` folder in the system temp folder). Open it in a
  browser and print at 100 %, or hand the SVG to the print shop.
- The QR is drawn on this computer by `lib/qr/encode.ts`. No QR website or
  service is used, and the slug is not sent anywhere.
- A slug the app would drop (accents, spaces, more than 40 characters) or one
  of the share words `semana`, `pareja`, `invita` is refused and nothing is
  written.
- The card says only the app's name, "Tu embarazo, semana a semana", "Hecha
  para Paraguay. Funciona sin internet.", how to scan, and the address to
  type. Nothing about the clinic, prices or medicine.
- Do not commit the cards. Scan one with a phone before every print run
  (the check below).

## What is counted, and what is not

- Once per phone: the first time a phone opens the app, if that first visit
  came from a QR card, one `+1` is sent for that slug on that day. A second
  scan on the same phone is not counted again.
- The phone's "channel" becomes `qr`, so the **Terminó el onboarding, por
  canal** table shows how many QR arrivals finished onboarding.
- No name, account, phone number, IP or location is sent or stored with the
  count: the stored row is `(qr, <slug>, <day>, <count>)`
  (`lib/stats/funnel.ts`, `lib/server/schema.ts` `funnelStats`).

## Checking a card before a print run

1. Open the URL on a phone that has never opened the app (or in a private
   window), and finish onboarding.
2. The next day, `/admin/metricas` shows the slug with 1 under **Códigos QR**.
