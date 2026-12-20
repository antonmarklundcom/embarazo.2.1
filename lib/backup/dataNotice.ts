// Plan item 4.5 — when to show "tus datos viven en este teléfono".
//
// Pure, so the rule is a table (dataNotice.test.ts). Shown when the app is
// not installed, or when the browser says storage is not persistent. Unknown
// (`null`: the API is missing or threw) is not "not persistent": a notice on
// a guess would be noise. Dismissed once on this phone, it stays dismissed.
//
// Placement: Ajustes, above the backup card. Hoy's "one optional card at a
// time" rule (`lib/home/optionalCard.ts`) is not on main yet (open PR 222);
// when it is, this reason becomes one more source in its order.

export type DataNoticeReason = "notInstalled" | "notPersistent";

export const DATA_NOTICE_DISMISSED_KEY = "mibebe.dataNotice.dismissed";

export function dataNoticeReason(input: {
  standalone: boolean | null;
  persisted: boolean | null;
  dismissed: boolean;
}): DataNoticeReason | null {
  if (input.dismissed) return null;
  if (input.standalone === false) return "notInstalled";
  if (input.persisted === false) return "notPersistent";
  return null;
}

/** Read-only: asks whether storage is persistent, never requests it. */
export async function isStoragePersisted(): Promise<boolean | null> {
  try {
    if (typeof navigator === "undefined") return null;
    const storage = navigator.storage;
    if (!storage || typeof storage.persisted !== "function") return null;
    return Boolean(await storage.persisted());
  } catch {
    return null;
  }
}
