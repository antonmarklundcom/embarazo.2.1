"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { useLiveQuery } from "dexie-react-hooks";

import { db, notDeleted } from "@/lib/db";
import { isPinSet, isUnlocked, unlock } from "@/lib/crypto";
import { STORY_COPY } from "@/lib/i18n/es-PY/historia";
import { useJournalNote } from "@/lib/journal/useJournalNote";
import {
  PinLockedError, STORY_MAX_LENGTH, currentStory, deleteStory, isBirthStory, isWithheld, saveStory, shareText, whatsAppHref,
  type StoryEntry,
} from "@/lib/journal/birthStory";
import { storyCardPng } from "@/lib/journal/storyCard";
import { getCurrentWeek } from "@/lib/pregnancy";
import { SyncConflicts } from "@/components/SyncConflicts";

// Plan item 4.3 — "La historia del nacimiento": her own words, kept like a
// diary note (lib/journal/birthStory.ts). Opens only once a birth date is
// recorded. Nothing is asked, nothing is required, nothing is celebrated.

const BUTTON = "min-h-[48px] rounded-tile px-4 py-3 text-sm font-extrabold focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-petrol";

export default function HistoriaPage() {
  const pregnancy = useLiveQuery(async () => notDeleted(await db().pregnancy.toArray())[0] ?? null, []);
  const stories = useLiveQuery(async () => (await db().journalEntries.toArray()).filter(isBirthStory) as StoryEntry[], []);
  const [pinNeeded, setPinNeeded] = useState(false);
  useEffect(() => { if (isPinSet() && !isUnlocked()) setPinNeeded(true); }, []);

  if (pregnancy === undefined || stories === undefined) return null;
  if (!pregnancy?.birthDate) {
    return (
      <div className="space-y-3">
        <h1 className="text-2xl font-black tracking-tight text-ink">{STORY_COPY.title}</h1>
        <p className="text-sm text-muted">{STORY_COPY.notYet}</p>
        <Link href="/" className="inline-flex min-h-11 items-center font-bold text-petrol underline">{STORY_COPY.goHome}</Link>
      </div>
    );
  }
  const week = getCurrentWeek(pregnancy.lmpDate, pregnancy.birthDate);
  const story = currentStory(stories);

  return (
    <div className="space-y-5">
      <header className="space-y-2">
        <h1 className="text-2xl font-black tracking-tight text-ink">{STORY_COPY.title}</h1>
        <p className="text-sm text-muted">{STORY_COPY.intro}</p>
        <p className="text-xs text-muted">{STORY_COPY.privacy}</p>
      </header>
      <SyncConflicts birthStory />
      {isWithheld(story)
        ? <section className="rounded-card border border-line bg-white p-4"><p className="text-sm text-ink">{STORY_COPY.withheld}</p></section>
        : pinNeeded
          ? <PinPrompt onUnlocked={() => setPinNeeded(false)} />
          : <StoryEditor story={story} week={week} onLocked={() => setPinNeeded(true)} />}
    </div>
  );
}

function PinPrompt({ onUnlocked }: { onUnlocked: () => void }) {
  const [pin, setPin] = useState("");
  const [error, setError] = useState("");
  return (
    <section className="rounded-card border border-line bg-white p-4">
      <h2 className="text-base font-extrabold text-ink">{STORY_COPY.pinTitle}</h2>
      <p className="mt-1 text-sm text-muted">{STORY_COPY.pinBody}</p>
      <label htmlFor="historia-pin" className="mt-3 block text-sm font-bold text-ink">{STORY_COPY.pinLabel}</label>
      <input id="historia-pin" type="password" inputMode="numeric" value={pin} onChange={(e) => setPin(e.target.value)}
        className="mt-1 min-h-[48px] w-full rounded-tile border border-line px-4 text-sm" />
      {error && <p role="alert" className="mt-1 text-sm text-terracotta">{error}</p>}
      <button type="button" className={`${BUTTON} mt-3 w-full bg-petrol text-white`}
        onClick={async () => { if (await unlock(pin)) onUnlocked(); else setError(STORY_COPY.pinWrong); }}>
        {STORY_COPY.unlock}
      </button>
    </section>
  );
}

function StoryEditor({ story, week, onLocked }: { story?: StoryEntry; week: number; onLocked: () => void }) {
  const saved = useJournalNote(story ?? { week, symptoms: [], note: "", createdAt: 0 });
  const [text, setText] = useState<string | null>(null);
  const [status, setStatus] = useState("");
  const [confirming, setConfirming] = useState(false);
  const [saving, setSaving] = useState(false);
  const value = text ?? saved ?? "";

  async function save() {
    // One save at a time: a second tap while encrypting would add a second row.
    setSaving(true);
    try {
      await saveStory(value, week, story);
      setText(null);
      setStatus(STORY_COPY.saved);
    } catch (error) {
      if (error instanceof PinLockedError) onLocked();
      else throw error;
    } finally {
      setSaving(false);
    }
  }

  return (
    <>
      <section className="rounded-card border border-line bg-white p-4">
        <label htmlFor="historia" className="text-base font-extrabold text-ink">{STORY_COPY.label}</label>
        <textarea id="historia" value={value} maxLength={STORY_MAX_LENGTH} rows={12}
          onChange={(e) => { setText(e.target.value); setStatus(""); }}
          className="mt-2 w-full rounded-tile border border-line px-4 py-3 text-[16px] leading-relaxed text-ink" />
        <button type="button" onClick={() => void save()} disabled={saving || text === null || (!story && value.trim() === "")}
          className={`${BUTTON} mt-3 w-full bg-terracotta text-white disabled:opacity-50`}>
          {STORY_COPY.save}
        </button>
        <p role="status" className="mt-2 min-h-5 text-sm text-sage">{status}</p>
        {story && !confirming && (
          <button type="button" onClick={() => setConfirming(true)} className="mt-1 min-h-11 text-sm font-bold text-terracotta underline">
            {STORY_COPY.delete}
          </button>
        )}
        {story && confirming && (
          <div className="mt-2 rounded-tile border border-line p-3">
            <p className="text-sm font-bold text-ink">{STORY_COPY.deleteConfirm}</p>
            <div className="mt-2 flex flex-wrap gap-x-4">
              <button type="button" className="min-h-11 font-bold text-petrol" onClick={() => setConfirming(false)}>{STORY_COPY.cancel}</button>
              <button type="button" className="min-h-11 font-bold text-terracotta underline"
                onClick={async () => { await deleteStory(); setConfirming(false); setText(null); setStatus(STORY_COPY.deleted); }}>
                {STORY_COPY.deleteYes}
              </button>
            </div>
          </div>
        )}
      </section>
      <ShareCard />
    </>
  );
}

function ShareCard() {
  const [title, setTitle] = useState<string>(STORY_COPY.shareTitleDefault);
  const [excerpt, setExcerpt] = useState("");
  const [imageUrl, setImageUrl] = useState<string | null>(null);
  const message = shareText(title, excerpt);
  const canShare = typeof navigator !== "undefined" && typeof navigator.share === "function";
  useEffect(() => () => { if (imageUrl) URL.revokeObjectURL(imageUrl); }, [imageUrl]);

  async function shareImage() {
    const blob = await storyCardPng(title, excerpt);
    if (!blob) return;
    const file = new File([blob], "historia.png", { type: "image/png" });
    if (navigator.canShare?.({ files: [file] })) {
      try { await navigator.share({ files: [file] }); } catch { /* She closed the sheet. */ }
      return;
    }
    setImageUrl(URL.createObjectURL(blob));
  }

  return (
    <section aria-labelledby="historia-compartir" className="rounded-card border border-line bg-white p-4">
      <h2 id="historia-compartir" className="text-base font-extrabold text-ink">{STORY_COPY.shareTitle}</h2>
      <p className="mt-1 text-sm text-muted">{STORY_COPY.shareIntro}</p>
      <label htmlFor="historia-titulo" className="mt-3 block text-sm font-bold text-ink">{STORY_COPY.shareTitleLabel}</label>
      <input id="historia-titulo" value={title} maxLength={80} onChange={(e) => setTitle(e.target.value)}
        className="mt-1 min-h-[48px] w-full rounded-tile border border-line px-4 text-[16px]" />
      <label htmlFor="historia-extracto" className="mt-3 block text-sm font-bold text-ink">{STORY_COPY.shareExcerptLabel}</label>
      <textarea id="historia-extracto" value={excerpt} maxLength={600} rows={4} onChange={(e) => setExcerpt(e.target.value)}
        className="mt-1 w-full rounded-tile border border-line px-4 py-3 text-[16px]" />
      <div className="mt-3 grid gap-2 sm:grid-cols-2">
        {message === ""
          ? <span aria-disabled="true" className={`${BUTTON} flex items-center justify-center bg-petrol text-white opacity-50`}>{STORY_COPY.shareWhatsApp}</span>
          : <a href={whatsAppHref(message)} target="_blank" rel="noopener noreferrer"
              className={`${BUTTON} flex items-center justify-center bg-petrol text-white`}>
              {STORY_COPY.shareWhatsApp}
            </a>}
        {canShare && (
          <button type="button" className={`${BUTTON} border border-line text-petrol`} disabled={message === ""}
            onClick={async () => { try { await navigator.share({ text: message }); } catch { /* Closed. */ } }}>
            {STORY_COPY.shareNative}
          </button>
        )}
        <button type="button" className={`${BUTTON} border border-line text-petrol`} disabled={message === ""} onClick={() => void shareImage()}>
          {STORY_COPY.shareImage}
        </button>
      </div>
      {imageUrl && (
        <a href={imageUrl} download="historia.png" className="mt-3 inline-flex min-h-11 items-center font-bold text-petrol underline">
          {STORY_COPY.downloadImage}
        </a>
      )}
    </section>
  );
}
