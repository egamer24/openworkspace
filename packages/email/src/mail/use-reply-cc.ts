import { useState } from "react";

import { recipientField } from "./composer-recipients";
import type {
  ComposerRecipient,
  RecipientFieldValue,
} from "./composer-recipients";

// A manually added address stays in Cc. A removed one stays out, even after switching back to Reply all.
function recordCcEdits(
  before: ComposerRecipient[],
  after: ComposerRecipient[],
  edits = new Map<string, ComposerRecipient | null>()
) {
  const previous = new Set(before.map(({ address }) => address));
  const current = new Set(after.map(({ address }) => address));
  const updated = new Map(edits);

  for (const address of previous) {
    if (!current.has(address)) updated.set(address, null);
  }

  for (const recipient of after) {
    if (!previous.has(recipient.address)) {
      updated.set(recipient.address, recipient);
    }
  }

  return updated;
}

export function useReplyCc(defaultAddresses: string[], saved?: string[]) {
  const defaults = recipientField(defaultAddresses);

  const [edits, setEdits] = useState(() => {
    const restored = saved ? recipientField(saved) : defaults;

    return recordCcEdits(defaults.recipients, restored.recipients);
  });

  const [typed, setTyped] = useState(() =>
    saved ? recipientField(saved).input : null
  );

  const input = typed ?? defaults.input;

  const recipients = [
    ...defaults.recipients.filter(({ address }) => !edits.has(address)),
    ...Array.from(edits.values()).filter((recipient) => recipient !== null),
  ];

  function onChange(next: RecipientFieldValue) {
    if (next.recipients !== recipients) {
      setEdits(recordCcEdits(recipients, next.recipients, edits));
    }

    if (next.input !== input) setTyped(next.input);
  }

  return { value: { recipients, input }, onChange };
}
