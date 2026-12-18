# Design hand-off for Astra: six mock-ups, Mi Bebé

Prepared by the manager session (Claude Fable 5.2), 18 December 2026, from `main` at `3dd635c`.
Write round. Work in your own folder, never in the repo. Nothing here is built until Anton chooses.

## Goal
Design ideas Anton can compare side by side, current screen versus your mock-up, on a phone-sized
screen (360x740 CSS px). The reader is a mother in Paraguay on a cheap Android phone with prepaid data.

## What to produce
For each of the six screens: ONE static HTML file (`1-hoy.html` … `6-onboarding.html`), self-contained
(inline CSS, no JavaScript needed to render, no network requests, no web fonts beyond a
`font-family: "Nunito Sans", system-ui, sans-serif` stack), laid out for a 360 px wide viewport, plus
a `NOTES.md` with exactly 5 lines per screen: what changed and why it helps her.

Screens and the current capture of each (`current/<name>.png` is the first 740 px, `-full.png` the whole page):
1. Hoy (`/`, week 24) — `current/1-hoy.png`
2. A week page (`/semana/24`) — `current/2-semana.png`
3. Herramientas (`/herramientas`) — `current/3-herramientas.png`
4. Contraction timer (`/herramientas/contracciones`) — `current/4-contracciones.png`
5. Familia (`/familia`) — `current/5-familia.png`
6. Onboarding step 1 (fresh phone, `/`) — `current/6-onboarding.png`

## Hard rules
- Use the app's own tokens, exactly as in `app/globals.css` (they win over the older values in
  `docs/ARCHITECTURE.md` section 7, which still lists cream `#FBF7F1` and terracotta `#C96342`):
  cream `#FCFBF9`, petrol `#2F5D50`, petrol-dark `#24463D`, terracotta `#B5553A`,
  terracotta-deep `#8E3B24`, rose `#E0A4A0`, sage `#6F8A66`, ink `#322E29`, muted `#655F56`,
  line `#EEEDE8`, sand-bg `#F8E2CB`, sand-text `#8A5A2E`, pastels rosa `#F3DAD4`, celeste `#D9E5EC`,
  salvia `#DFE8D8`, lavanda `#E6E0F0`, arena `#F8E2CB`, blush `#E9899D`, peach `#FCE7DA`,
  whatsapp `#0F7F43`; card radius 24 px, tile radius 20 px; Nunito Sans 600 to 900.
- Real Spanish copy taken from the current screenshots or the app's source (voseo). No new facts,
  no medical text, no new numbers, no invented features' medical claims. A new label of a few words
  is fine; mark every string you invented with `data-new-copy` so the manager can list them.
- Keep: the palette, the week hero (ring, realistic render, large "N semanas y N días", cm and g in
  one pill), Nunito Sans, the SOS button always in the header, the four-tab bar, the custom tool
  icons, local size comparisons (`docs/BABYJOURNEY-BENCHMARK-2026-11-25.md` section 8, "Keep").
- No competitor logo, illustration or copy. Near-white surfaces, readable spacing, a restrained
  ñandutí accent (`docs/DESIGN-IMAGERY-2026-10-16.md`).
- For pictures, use a flat placeholder box labelled with what the picture is (the week render, a tool
  icon); do not embed or fetch images.
- Touch targets at least 44 px. Text contrast at least 4.5:1 (3:1 for text of 24 px or 19 px bold).
- Smallest text 12 px. Nothing that needs a fast phone: no blur filters, no large shadows stacks,
  no animation.

## Findings to design against (each labelled with who found it)
- Hoy was shortened in November to 2,151 px at 360x740 (was 4,601). Astra's product review (P10):
  Hoy should answer "what do I need to do today": a control within two days goes above the hero;
  otherwise one next action chosen on the phone from her own records. [Astra, not built]
- Benchmark section 8 [Fable, from 90 screenshots]: use card colour for meaning, not variety (one
  tint each for bebé, vos, pareja, "para hacer"; neutral elsewhere); fewer small-caps eyebrows, one
  clear title per section; never an empty promise in a prime spot; a night reading mode is wanted
  but is NOT part of this round.
- Onboarding: the plan's item 2.1 wants sign-in, one date screen ("primer día de tu última regla"
  or "fecha probable de parto", with "no sé" opening the other methods), then Hoy; everything else
  becomes cards on Hoy she can dismiss. Step 1 today asks her to choose a situation first. [Fable plan]
- Contrast, recomputed by the manager on 18 December from the tokens: terracotta on rosa 3.65:1 and
  on arena 3.87:1, sage on cream 3.69:1 all fail 4.5:1 for normal text. Terracotta on cream is 4.69,
  terracotta-deep on rosa 5.64 and on arena 5.97, sand-text on sand 4.67, muted on cream 6.11,
  petrol on salvia 5.95. Use the passing pairs.
- Contraction timer: needs a stable label and a quiet live region; the start button must be the
  largest thing on the screen and usable with one thumb, in pain, at night. [Sonnet audit, plan 2.8]
- Ajustes has about 25 sections and the control that drives reminders is buried there; "Anotar
  control" belongs on Hoy. [plan 2.6]

## Claims
Every statement in `NOTES.md` about the CURRENT app must be something visible in the capture you were
given; the manager checks each one against the running app and strikes any that do not hold.
None of this has been tested with Paraguayan mothers; say so nowhere in the mock-ups, but do not
claim otherwise in the notes.

## Notes on the captures (manager, 18 December)
- Taken at 360x740, scale 2, from a production build of `main` plus the 0.5 branch (no screen changed),
  seeded as a pregnant Mamá in week 24 with no account (local preview mode).
- Page heights: Hoy 2,324 px, week 2,412, Herramientas 1,371, timer 795, Familia 766, onboarding 1,069.
  Only the first 740 px of each is in this folder; `shoot-current.mjs` also writes the full pages
  (run it from a checkout with a production build; change `REPO` at the top).
- **Familia is shown in its no-account state** ("Para esto necesitás una cuenta"), because the local
  preview has no sign-in. A signed-in mother sees the invitation and member list instead. Design the
  signed-in screen from `app/(app)/familia/` in the source, and say so in the notes.
- The tab bar is Hoy, Guías, Checklist, Herramientas. Familia is not a tab.
- On Hoy the hero fills the whole first screen: "Próximo control", the tip and the mood row start
  below 740 px.
