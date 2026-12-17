import { expect, it, vi } from "vitest";
import { decryptNote, isUnlocked } from "@/lib/crypto";
import { useJournalNote as renderNote } from "./useJournalNote";

vi.mock("@/lib/crypto", () => ({ decryptNote: vi.fn(), isUnlocked: vi.fn() }));

// Keep state and effect dependencies across renders of one mounted note.
let text: string | null = null;
let previous: unknown[] | undefined;
vi.mock("react", () => ({
  useState: () => [text, (next: string | null) => { text = next; }],
  useEffect(effect: () => void, deps: unknown[]) {
    if (previous && deps.every((value, i) => Object.is(value, previous?.[i]))) return;
    previous = deps;
    effect();
  },
}));

it("decrypts an unchanged mounted note on the first render after unlock", async () => {
  const entry = { week: 12, createdAt: 1, symptoms: [], note: "encoded", noteEncrypted: true };
  vi.mocked(decryptNote).mockResolvedValue("visible");
  vi.mocked(isUnlocked).mockReturnValue(false);
  expect(renderNote(entry)).toBeNull();
  expect(decryptNote).not.toHaveBeenCalled();
  vi.mocked(isUnlocked).mockReturnValue(true);
  renderNote(entry);
  await Promise.resolve();
  expect(renderNote(entry)).toBe("visible");
});
