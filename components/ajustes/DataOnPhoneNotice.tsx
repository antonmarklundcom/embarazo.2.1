"use client";

import { useEffect, useState } from "react";

import {
  DATA_NOTICE_DISMISSED_KEY,
  dataNoticeReason,
  isStoragePersisted,
  type DataNoticeReason,
} from "@/lib/backup/dataNotice";
import { DATA_NOTICE } from "@/lib/i18n/es-PY/datos";
import { isStandalone } from "@/lib/useInstallPrompt";

// Plan item 4.5 — one calm, dismissible card above the backup card in Ajustes.
// It points at the backup card right below it rather than starting a download.

function readDismissed(): boolean {
  try {
    return window.localStorage.getItem(DATA_NOTICE_DISMISSED_KEY) === "1";
  } catch {
    return false;
  }
}

export function DataOnPhoneNotice({ backupId }: { backupId: string }) {
  const [reason, setReason] = useState<DataNoticeReason | null>(null);

  useEffect(() => {
    let live = true;
    void isStoragePersisted().then((persisted) => {
      if (!live) return;
      setReason(dataNoticeReason({ standalone: isStandalone(), persisted, dismissed: readDismissed() }));
    });
    return () => { live = false; };
  }, []);

  if (!reason) return null;

  function dismiss() {
    try {
      window.localStorage.setItem(DATA_NOTICE_DISMISSED_KEY, "1");
    } catch {
      // Storage blocked: dismissed for this visit only.
    }
    setReason(null);
  }

  return (
    <section
      aria-labelledby="data-notice-title"
      data-testid="data-on-phone-notice"
      className="rounded-card border border-sage/30 bg-sage/5 p-4"
    >
      <h3 id="data-notice-title" className="text-base font-extrabold text-ink">{DATA_NOTICE.title}</h3>
      <p className="mt-1 text-sm text-muted">
        {reason === "notInstalled" ? DATA_NOTICE.notInstalled : DATA_NOTICE.notPersistent}
      </p>
      <div className="mt-3 flex flex-wrap gap-2">
        <a
          href={`#${backupId}`}
          className="inline-flex min-h-11 items-center rounded-tile bg-petrol px-4 text-sm font-bold text-white"
        >
          {DATA_NOTICE.backup}
        </a>
        <button
          type="button"
          onClick={dismiss}
          className="min-h-11 rounded-tile border border-line px-4 text-sm font-bold text-petrol"
        >
          {DATA_NOTICE.dismiss}
        </button>
      </div>
    </section>
  );
}
