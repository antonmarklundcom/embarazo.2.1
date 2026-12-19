import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { PUBLISHED_CONVERSATION_CARDS } from "@/lib/seed/shared/conversationCards";
import {
  PUBLIC_CONVERSAR_PATH,
  conversarShareMessage,
  conversarWhatsAppHref,
  publicConversarLink,
} from "@/lib/share/conversar";

// Plan item 4.1 — the public "Para conversar" page and its WhatsApp links.

const APP = "https://app.embarazo.com.py";
const source = (...parts: string[]) => readFileSync(join(process.cwd(), ...parts), "utf8");

describe("public conversar share link", () => {
  it("is the public page on the app origin, with no query at all", () => {
    expect(publicConversarLink(APP)).toBe(`${APP}/conversar`);
    expect(publicConversarLink(`${APP}/`)).toBe(`${APP}/conversar`);
    expect(publicConversarLink(undefined)).toBeNull();
    expect(publicConversarLink("javascript:alert(1)")).toBeNull();
  });

  it("sends the question plus the page link, and no tracking parameter", () => {
    const card = PUBLISHED_CONVERSATION_CARDS[0]!;
    const href = conversarWhatsAppHref(card.text, APP);
    expect(href.startsWith("https://wa.me/?text=")).toBe(true);
    const url = new URL(href);
    // Only `text`: no phone number in the path, no utm/src/fbclid.
    expect(url.pathname).toBe("/");
    expect([...url.searchParams.keys()]).toEqual(["text"]);
    const message = url.searchParams.get("text")!;
    expect(message).toBe(conversarShareMessage(card.text, APP));
    expect(message.startsWith(card.text)).toBe(true);
    expect(message).toContain(`${APP}/conversar`);
    expect(message).not.toMatch(/[?&](src|utm_[a-z]+|fbclid|gclid|ref)=/);
  });

  it("still sends the question when no public origin is configured", () => {
    const card = PUBLISHED_CONVERSATION_CARDS[1]!;
    expect(conversarShareMessage(card.text, undefined)).toBe(card.text);
  });

  it("carries nothing of the sender for any card", () => {
    for (const card of PUBLISHED_CONVERSATION_CARDS) {
      const message = conversarShareMessage(card.text, APP);
      // Exactly the fixed card text and the fixed page link.
      expect(message.replace(card.text, "").replace(`${APP}${PUBLIC_CONVERSAR_PATH}`, "")).toBe(
        "\n\nMás preguntas para conversar: ",
      );
    }
  });
});

describe("public conversar page reads nothing personal", () => {
  const files = [
    source("app", "conversar", "page.tsx"),
    source("app", "conversar", "ShareOnWhatsApp.tsx"),
    source("lib", "share", "conversar.ts"),
  ];

  it("lives outside the account gate's route group", () => {
    expect(() => source("app", "conversar", "page.tsx")).not.toThrow();
    // The private tool stays where it is.
    expect(() => source("app", "(app)", "herramientas", "conversar", "page.tsx")).not.toThrow();
  });

  it("imports no storage, session, cookie or request API and makes no request", () => {
    for (const text of files) {
      expect(text).not.toMatch(/@\/lib\/db\b|dexie|@\/lib\/conversar"|@\/lib\/auth|next-auth|useProfile/);
      expect(text).not.toMatch(/next\/headers|cookies\(|headers\(\)|localStorage|sessionStorage|indexedDB/);
      expect(text).not.toMatch(/\bfetch\(|sendBeacon|XMLHttpRequest/);
    }
  });

  it("renders only the published cards", () => {
    expect(files[0]).toContain("conversationCards(");
    expect(files[0]).not.toMatch(/conversationCards\.json/);
  });
});
