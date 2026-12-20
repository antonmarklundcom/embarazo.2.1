import { describe, expect, it } from "vitest";

import { SHARE_SOURCES } from "@/lib/share/links";
import { QR_SOURCE_RE, channelOf, landingFromSearch, qrSource } from "@/lib/stats/funnel";

import {
  CLINIC_QR_ORIGIN,
  CLINIC_SLUG_RE,
  RESERVED_SLUGS,
  clinicCardSvg,
  clinicQrUrl,
  clinicSlug,
  qrPathData,
} from "./clinicCard";
import { encodeQr } from "./encode";

// Plan item 4.7 — the printable clinic QR card (docs/QR-CLINICS.md).

describe("clinic QR URL", () => {
  it("is the URL the doc says to print", () => {
    expect(CLINIC_QR_ORIGIN).toBe("https://app.embarazo.com.py");
    expect(clinicQrUrl("hospital-materno-lambare")).toBe("https://app.embarazo.com.py/?src=hospital-materno-lambare");
    expect(clinicQrUrl("Clinica-Sur")).toBe("https://app.embarazo.com.py/?src=clinica-sur");
  });

  it("follows the funnel's slug rule exactly, so a printed card is always counted", () => {
    expect(CLINIC_SLUG_RE.source).toBe(QR_SOURCE_RE.source);
    expect([...RESERVED_SLUGS].sort()).toEqual([...SHARE_SOURCES].sort());
    for (const raw of ["clinica-sur", "Clinica-Sur", "farmacia-centro-cde-2026", "a".repeat(40)]) {
      const url = new URL(clinicQrUrl(raw)!);
      const landing = landingFromSearch(url.search);
      expect(channelOf(landing)).toBe("qr");
      expect(landing.src).toBe(qrSource(raw));
    }
  });

  it("refuses a slug the app would drop or count as something else", () => {
    for (const raw of ["", "clínica", "niño", "con espacio", "a".repeat(41), "semana", "pareja", "invita", "x?y=1", "a/b"]) {
      expect(clinicSlug(raw), raw).toBeNull();
      expect(clinicQrUrl(raw), raw).toBeNull();
      expect(() => clinicCardSvg(raw), raw).toThrow();
    }
  });

  it("carries only the slug: no other parameter, no invitation, no id", () => {
    const url = new URL(clinicQrUrl("clinica-sur")!);
    expect(url.pathname).toBe("/");
    expect([...url.searchParams.keys()]).toEqual(["src"]);
    expect(url.href).not.toMatch(/codigo|invitacion|utm_/);
  });

  it("accepts only an http(s) origin as an override", () => {
    expect(clinicQrUrl("clinica-sur", "https://staging.example.test/")).toBe("https://staging.example.test/?src=clinica-sur");
    expect(clinicQrUrl("clinica-sur", "javascript:alert(1)")).toBeNull();
    expect(clinicQrUrl("clinica-sur", "https://example.test/path")).toBeNull();
  });
});

describe("clinic QR card", () => {
  it("draws the QR of exactly that URL", () => {
    const svg = clinicCardSvg("clinica-sur");
    expect(svg).toContain(qrPathData(encodeQr("https://app.embarazo.com.py/?src=clinica-sur").modules));
    expect(svg).toContain("o entrá a app.embarazo.com.py");
    expect(svg).toMatch(/^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" width="105mm" height="148mm"/);
  });

  it("loads nothing from anywhere: no image, script, link or external font", () => {
    const svg = clinicCardSvg("a".repeat(40));
    expect(svg).not.toMatch(/<image|<script|<a[\s>]|href=|@import|url\(/i);
    // The only URLs are the SVG namespace and the label naming the card's own address.
    const urls = svg.match(/https?:\/\/[^\s"<]+/g) ?? [];
    expect(new Set(urls)).toEqual(new Set(["http://www.w3.org/2000/svg", `https://app.embarazo.com.py/?src=${"a".repeat(40)}`]));
  });

  it("fits the longest slug the doc allows", () => {
    expect(encodeQr(clinicQrUrl("a".repeat(40))!).version).toBeLessThanOrEqual(6);
  });
});
