"use client";

import { useEffect, useState } from "react";

import { AJUSTES_GROUPS } from "@/lib/i18n/es-PY/ajustes";

// Plan 2.6 — four links at the top of Ajustes, one per group, so the screen
// reads as four things instead of twenty-five. Plain `#id` links: every
// existing anchor and deep link (`#avisos`, `?avisos=prueba`) keeps working,
// and nothing is hidden behind a tap.
//
// A link is shown only while its target is on the page. "Avisos" is rendered
// by PushSettings, which renders nothing in a deployment without push keys
// (and only after its async read), so the list is re-checked as the page
// fills in rather than promising a section that is not there.

export function SettingsIndex() {
  const [present, setPresent] = useState<string[]>([]);

  useEffect(() => {
    // Arriving at /ajustes#<group> (from the email-verification screen, for
    // one): the page renders after its first on-device read, so the browser's
    // own jump finds nothing. Jump once, when the target appears.
    // The test notification's `/ajustes?avisos=prueba` (PUSH_TEST_URL) had the
    // same problem: PushSettings asked to scroll before its section existed.
    let pendingHash = AJUSTES_GROUPS.some((group) => `#${group.id}` === window.location.hash)
      ? window.location.hash.slice(1)
      : new URLSearchParams(window.location.search).get("avisos") === "prueba"
        ? "avisos"
        : null;
    const check = () => {
      const next = AJUSTES_GROUPS.filter((group) => document.getElementById(group.id)).map((group) => group.id);
      setPresent((current) => (current.join() === next.join() ? current : next));
      if (pendingHash && next.includes(pendingHash as (typeof next)[number])) {
        document.getElementById(pendingHash)?.scrollIntoView({ block: "start" });
        pendingHash = null;
      }
    };
    check();
    const observer = new MutationObserver(check);
    observer.observe(document.body, { childList: true, subtree: true });
    return () => observer.disconnect();
  }, []);

  const links = AJUSTES_GROUPS.filter((group) => present.includes(group.id));
  if (links.length === 0) return null;

  return (
    <nav aria-label="Secciones de Ajustes">
      <ul className="flex flex-wrap gap-2">
        {links.map((group) => (
          <li key={group.id}>
            <a
              href={`#${group.id}`}
              className="inline-flex min-h-[44px] items-center rounded-full bg-white px-4 text-sm font-extrabold text-petrol shadow-soft"
            >
              {group.title}
            </a>
          </li>
        ))}
      </ul>
    </nav>
  );
}
