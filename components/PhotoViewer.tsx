"use client";

import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";

// Plan 2.8 — one full-screen picture viewer for the carné and Fotos.
//
// The two screens each had their own copy, and neither moved focus: a
// keyboard or screen-reader user opened a picture and stayed on the
// thumbnail behind the dimmed layer. Here, opening moves focus to "Cerrar",
// Tab stays inside the viewer, Escape closes it, and closing returns focus to
// whatever opened it. A tap on the dark area still closes, as before.

const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

function useBlobUrl(blob: Blob): string {
  const [url, setUrl] = useState("");
  useEffect(() => {
    const u = URL.createObjectURL(blob);
    setUrl(u);
    return () => URL.revokeObjectURL(u);
  }, [blob]);
  return url;
}

export function PhotoViewer({
  blob,
  alt,
  label,
  title,
  onClose,
  children,
}: {
  blob: Blob;
  /** Describes the picture itself. */
  alt: string;
  /** The dialog's accessible name, e.g. "Foto de la semana 24". */
  label: string;
  /** Short text in the top bar, e.g. "Semana 24". */
  title?: string;
  onClose: () => void;
  /** Actions under the picture (share, delete). Taps on them do not close. */
  children?: ReactNode;
}) {
  const url = useBlobUrl(blob);
  const dialogRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    closeRef.current?.focus();
    return () => {
      // After "Borrar esta foto" the thumbnail is gone; then there is nothing to return to.
      if (opener?.isConnected) opener.focus();
    };
  }, []);

  function onKeyDown(e: KeyboardEvent<HTMLDivElement>) {
    if (e.key === "Escape") {
      e.stopPropagation();
      onClose();
      return;
    }
    if (e.key !== "Tab" || !dialogRef.current) return;
    const items = Array.from(dialogRef.current.querySelectorAll<HTMLElement>(FOCUSABLE));
    if (items.length === 0) return;
    const first = items[0]!;
    const last = items[items.length - 1]!;
    const inside = dialogRef.current.contains(document.activeElement);
    if (e.shiftKey && (document.activeElement === first || !inside)) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && (document.activeElement === last || !inside)) {
      e.preventDefault();
      first.focus();
    }
  }

  return (
    <div
      ref={dialogRef}
      className="fixed inset-0 z-50 flex flex-col bg-black/80 p-4"
      role="dialog"
      aria-modal="true"
      aria-label={label}
      onClick={onClose}
      onKeyDown={onKeyDown}
    >
      <div className="flex items-center justify-between text-white">
        <span className="text-sm">{title}</span>
        <button
          ref={closeRef}
          type="button"
          onClick={onClose}
          className="min-h-[44px] px-3 text-sm"
        >
          Cerrar
        </button>
      </div>
      <div className="flex min-h-0 flex-1 items-center justify-center">
        {url && (
          // eslint-disable-next-line @next/next/no-img-element -- blob: URL from IndexedDB, next/image can't optimize it.
          <img src={url} alt={alt} className="max-h-full max-w-full rounded-card object-contain" />
        )}
      </div>
      {children && (
        <div className="mt-3 flex flex-col gap-2" onClick={(e) => e.stopPropagation()}>
          {children}
        </div>
      )}
    </div>
  );
}
