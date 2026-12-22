"use client";

import { useState } from "react";
import Link from "next/link";

import {
  CARD_HEIGHT,
  CARD_WIDTH,
  bumpFrameContent,
  canShareFiles,
  shareFileName,
  shareText,
  weekCardContent,
} from "@/lib/share/card";
import { drawBumpFrame, drawWeekCard } from "@/lib/share/draw";
import { useChosenHeroTheme } from "@/lib/hero/preferences";
import { hasWeekArt, weekArtSrc } from "@/lib/hero/weekArt";
import { partnerShareText, partnerWhatsAppUrl } from "@/lib/share/partner";
import { familyShareText } from "@/lib/share/family";
import { FAMILY_LINE_COPY } from "@/lib/i18n/es-PY/family";
import { partnerPrompt } from "@/lib/roleCopy";

/** Read at build time, like `InviteFriend`'s; absent in dev and previews. */
const APP_URL = process.env.NEXT_PUBLIC_APP_URL;

// BUILD-PLAN E2 — the share button (feature map #30).
//
// Everything happens on the device: the canvas is drawn here, `toBlob` produces
// a file here, and `navigator.share` hands that file to whatever the user picks.
// A bump photo never touches our server — there is no request in this path at
// all, which is a property `share.test.ts` asserts against the source rather
// than trusting a comment.
//
// The fallback matters as much as the happy path. Several browsers expose
// `navigator.share` but refuse files, and a share that silently does nothing is
// worse than a download: when files cannot be shared, the image is offered as a
// normal download instead.

async function toFile(
  draw: (ctx: CanvasRenderingContext2D) => void,
  name: string,
): Promise<File | null> {
  const canvas = document.createElement("canvas");
  canvas.width = CARD_WIDTH;
  canvas.height = CARD_HEIGHT;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;

  draw(ctx);

  const blob = await new Promise<Blob | null>((resolve) =>
    canvas.toBlob((result) => resolve(result), "image/png"),
  );
  return blob ? new File([blob], name, { type: "image/png" }) : null;
}

/**
 * Growth plan item 11 — the week's illustration for the card, from the app's
 * own origin (the same file the week hero shows). `null` when there is none or
 * it fails to load: the card then draws its own baby, as it always did.
 */
async function loadWeekArt(week: number): Promise<HTMLImageElement | null> {
  if (!hasWeekArt(week)) return null;
  const image = new Image();
  image.src = weekArtSrc(week);
  try {
    await image.decode();
    return image;
  } catch {
    return null;
  }
}

export function ShareCard({
  week,
  photo,
  /**
   * K7 — the invite prompt that belongs at this exact moment.
   *
   * Somebody who has just shared their week with a person is, by definition,
   * a person that share was *for*. The plan asks for the invite action at the
   * E2 share-card moment ("¿querés que siga tu embarazo? invitala"), and the
   * moment is right after the share sheet closes, not before it opens: an
   * upsell in front of the button is a tax on the thing she came to do.
   *
   * Off by default so the bump-frame instance on /herramientas/fotos does not
   * grow one too. Hoy's card is where the family story lives.
   */
  offerInvite = false,
  /**
   * Share card v2 — "Contale a tu pareja": this week's partner perspective as
   * a WhatsApp message (`lib/share/partner.ts`). Text only, fixed content
   * keyed on the week, so it carries nothing personal.
   *
   * Off by default and turned on by Hoy for the mamá only: a papá or a
   * companion reading the home screen *is* the pareja, and a button telling
   * them to message themselves is noise. The bump-frame instance leaves it off.
   *
   * Plan 2.12: the same prop also offers the family's message (the band and
   * the week's line for la abuela, la tía, la madrina).
   */
  offerPartner = false,
  /**
   * Growth plan item 11 — the baby's nickname from her profile, offered as a
   * ticked "Con el apodo" box. Only Hoy passes it; the card carries it only
   * while the box is ticked.
   */
  nickname,
  label = "Compartir",
  className = "",
}: {
  week: number;
  /** A bump photo to composite. Without one, the plain week card is shared. */
  photo?: Blob;
  offerInvite?: boolean;
  offerPartner?: boolean;
  nickname?: string | null;
  label?: string;
  className?: string;
}) {
  // KNOWN-ISSUES item 12: the card follows the hero theme she chose, if any.
  const chosenTheme = useChosenHeroTheme();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [shared, setShared] = useState(false);
  const [withNickname, setWithNickname] = useState(true);
  const cardNickname = nickname?.trim() ? nickname.trim() : null;

  const partnerText = offerPartner ? partnerShareText(week, APP_URL) : null;
  const familyText = offerPartner ? familyShareText(week, APP_URL) : null;

  async function share() {
    setBusy(true);
    setError("");
    try {
      const kind = photo ? "panza" : "semana";
      const name = shareFileName(week, kind);

      let file: File | null;
      if (photo) {
        const bitmap = await createImageBitmap(photo);
        file = await toFile(
          (ctx) => drawBumpFrame(ctx, bumpFrameContent(week), bitmap, chosenTheme),
          name,
        );
        bitmap.close();
      } else {
        const art = await loadWeekArt(week);
        file = await toFile(
          (ctx) =>
            drawWeekCard(
              ctx,
              weekCardContent(week, withNickname ? cardNickname : null),
              art ?? undefined,
              chosenTheme,
            ),
          name,
        );
      }

      if (!file) {
        setError("No pudimos armar la imagen. Probá de nuevo.");
        return;
      }

      if (canShareFiles(navigator, file)) {
        await navigator.share({ files: [file], text: shareText(week) });
        setShared(true);
        return;
      }

      // No file sharing here: hand it over as a download rather than pretend.
      const url = URL.createObjectURL(file);
      const link = document.createElement("a");
      link.href = url;
      link.download = name;
      link.click();
      URL.revokeObjectURL(url);
    } catch (cause) {
      // A user who dismisses the share sheet is not an error worth showing.
      if ((cause as { name?: string })?.name !== "AbortError") {
        setError("No pudimos compartir la imagen.");
      }
    } finally {
      setBusy(false);
    }
  }

  const offerNickname = cardNickname !== null && !photo;

  return (
    <div className={className}>
      {offerNickname && (
        <label className="mb-2 flex min-h-[44px] items-center gap-2 text-sm font-bold text-ink">
          <input
            type="checkbox"
            checked={withNickname}
            onChange={(event) => setWithNickname(event.target.checked)}
            className="h-5 w-5 accent-petrol"
          />
          Con el apodo «{cardNickname}»
        </label>
      )}
      <button
        type="button"
        onClick={() => void share()}
        disabled={busy}
        className="min-h-[44px] w-full rounded-tile bg-pastel-lavanda px-4 text-sm font-extrabold text-ink transition active:scale-[0.99] disabled:opacity-60"
      >
        {busy ? "Preparando…" : label}
      </button>
      {error && <p className="mt-1 text-sm text-terracotta">{error}</p>}

      {/* v2 — the partner's paragraph for this week, straight to WhatsApp.
          A plain link rather than a script: `wa.me/?text=` opens WhatsApp's
          contact picker, and nothing is sent from this page. */}
      {partnerText && (
        <a
          href={partnerWhatsAppUrl(partnerText)}
          target="_blank"
          rel="noopener noreferrer"
          className="mt-2 flex min-h-[44px] w-full items-center justify-center rounded-tile border border-line bg-white px-4 text-sm font-extrabold text-petrol transition active:scale-[0.99]"
        >
          {partnerPrompt("shareCta")}
        </a>
      )}
      {familyText && (
        <a
          href={partnerWhatsAppUrl(familyText)}
          target="_blank"
          rel="noopener noreferrer"
          className="mt-2 flex min-h-[44px] w-full items-center justify-center rounded-tile border border-line bg-white px-4 text-sm font-extrabold text-petrol transition active:scale-[0.99]"
        >
          {FAMILY_LINE_COPY.shareCta}
        </a>
      )}

      {/* K7 — the invite, after the share and only after it. */}
      {offerInvite && shared && (
        <div className="mt-2 rounded-tile bg-pastel-salvia p-3">
          <p className="text-sm font-extrabold text-ink">
            ¿Querés que siga tu embarazo?
          </p>
          <p className="mt-0.5 text-[13px] leading-relaxed text-ink/70">
            Invitala y va a ver tu semana cada vez que abra la app, sin que le
            mandes nada.
          </p>
          <Link
            href="/familia"
            className="mt-2 inline-flex min-h-[40px] items-center rounded-full bg-white px-4 text-[13px] font-extrabold text-petrol shadow-soft"
          >
            Invitar
          </Link>
        </div>
      )}

      <p className="mt-1 text-xs leading-relaxed text-muted">
        La imagen se arma en tu teléfono y solo lleva la semana
        {offerNickname && withNickname ? " y el apodo" : ""}. La foto no sale
        de acá hasta que vos elegís con quién compartirla.
      </p>
    </div>
  );
}
