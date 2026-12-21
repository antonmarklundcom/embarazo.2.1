"use client";

import { useFlag } from "@/lib/flags/useFlag";
import { RETENTION_SENTENCE } from "@/lib/i18n/es-PY/datos";

// Plan item 4.5: the privacy page states the retention period exactly while it
// is enforced (`inactive_account_retention` on), and says nothing about it
// otherwise. With the flag store unreachable the flag reads false: silence.
export function RetentionSentence() {
  const enforced = useFlag("inactive_account_retention");
  if (!enforced) return null;
  return (
    <p className="text-sm leading-relaxed text-muted" data-testid="retention-sentence">
      {RETENTION_SENTENCE}
    </p>
  );
}
