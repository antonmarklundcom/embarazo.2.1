import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { isPublicAppPath } from "@/lib/auth/access";
import { MAX_WEEK, MIN_WEEK } from "@/lib/pregnancy";
import { INVITE_CODE_PARAM, INVITE_LANDING_PATH, familyInviteUrl } from "@/lib/sharing/inviteLink";
import { plainWeekLink } from "@/lib/share/links";

// Plan item 4.7 — the plain link to a public week page. It opens the week for
// anyone and is never a family invitation.

const APP = "https://app.embarazo.com.py";

describe("plain week link", () => {
  it("is the public week page with only the fixed share word", () => {
    for (let week = MIN_WEEK; week <= MAX_WEEK; week++) {
      const url = new URL(plainWeekLink(APP, week)!);
      expect(url.origin).toBe(APP);
      expect(url.pathname).toBe(`/semana/${week}`);
      expect(isPublicAppPath(url.pathname)).toBe(true);
      expect([...url.searchParams.entries()]).toEqual([["src", "semana"]]);
      expect(url.hash).toBe("");
    }
  });

  it("is never an invitation: no code, no invitation landing", () => {
    for (let week = MIN_WEEK; week <= MAX_WEEK; week++) {
      const link = plainWeekLink(APP, week)!;
      expect(link).not.toContain(INVITE_LANDING_PATH);
      expect(new URL(link).searchParams.has(INVITE_CODE_PARAM)).toBe(false);
      expect(link).not.toMatch(/codigo|invit|familia|cuenta/);
    }
    // While a real invitation link does carry the code (the check above can fail).
    expect(familyInviteUrl(APP, "ABCD234XYZ")).toContain(`${INVITE_CODE_PARAM}=ABCD234XYZ`);
  });

  it("refuses weeks that do not exist and origins that are not http(s)", () => {
    expect(plainWeekLink(APP, 0)).toBeNull();
    expect(plainWeekLink(APP, MAX_WEEK + 1)).toBeNull();
    expect(plainWeekLink(APP, 20.5)).toBeNull();
    expect(plainWeekLink("javascript:alert(1)", 20)).toBeNull();
    expect(plainWeekLink(undefined, 20)).toBeNull();
  });

  it("the button reads nothing of hers and never touches the invitation code", () => {
    const source = readFileSync(join(process.cwd(), "components", "WeekLinkShare.tsx"), "utf8");
    expect(source).not.toMatch(/@\/lib\/sharing|inviteLink|@\/lib\/db\b|useProfile|localStorage|fetch\(/);
    expect(source).toContain("plainWeekLink(");
    const page = readFileSync(join(process.cwd(), "app", "(app)", "semana", "[n]", "page.tsx"), "utf8");
    expect(page).toContain("<WeekLinkShare week={week} />");
  });
});
