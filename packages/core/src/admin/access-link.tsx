import { Check, Copy } from "lucide-react";
import { useState } from "react";

import type { AccessLinkKind } from "../../shared/auth";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
  InputGroupText,
} from "../components/ui/input-group";

export function AccessLink({
  kind,
  url,
  recipient,
}: {
  kind: AccessLinkKind;
  url: string;
  recipient: string;
}) {
  const [copied, setCopied] = useState(false);

  return (
    <div className="border-primary/25 bg-primary/8 mt-6 rounded-lg border p-4">
      <p className="text-muted-foreground mb-2.5 text-[11px] font-semibold tracking-widest uppercase">
        One-time link for {recipient} — share it over a trusted channel
      </p>
      <InputGroup className="bg-surface h-10">
        <InputGroupAddon>
          <InputGroupText className="font-medium">
            {kind === "invitation" ? "Invitation" : "Recovery"}
          </InputGroupText>
        </InputGroupAddon>
        <InputGroupInput readOnly value={url} />
        <InputGroupAddon align="inline-end">
          <InputGroupButton
            size="icon-sm"
            variant="outline"
            onClick={() =>
              void navigator.clipboard.writeText(url).then(() => {
                setCopied(true);
                setTimeout(() => setCopied(false), 1500);
              })
            }
          >
            {copied ? <Check /> : <Copy />}
            <span className="sr-only">Copy {kind} link</span>
          </InputGroupButton>
        </InputGroupAddon>
      </InputGroup>
    </div>
  );
}
