import { Check, Clipboard } from "lucide-react";
import { useState } from "react";
import type { ReactNode } from "react";
import { toast } from "sonner";

import { Button } from "../components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../components/ui/dialog";

/**
 * The one way a secret shown only once is handed over (a webhook's signing
 * secret, an app's client secret): a dialog that stays until it is
 * closed, whatever page the admin goes to meanwhile.
 */
export function OneTimeSecretDialog({
  secret,
  what,
  where,
  onClose,
  children,
}: {
  /** The secret; none closes the dialog. */
  secret: string | undefined;
  /** What it is, e.g. "signing secret". */
  what: string;
  /** Where it goes, e.g. "the receiving service". */
  where: string;
  onClose: () => void;
  children?: ReactNode;
}) {
  const [copied, setCopied] = useState<string>();
  const label = what.charAt(0).toUpperCase() + what.slice(1);

  return (
    <Dialog
      open={Boolean(secret)}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent className="sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>Copy the {what}</DialogTitle>
          <DialogDescription>
            This secret will not be shown again. Store it in {where} before
            closing this window.
          </DialogDescription>
        </DialogHeader>
        <div className="bg-surface-sunken ring-border p-4 font-mono text-xs leading-relaxed break-all ring-1">
          {secret}
        </div>
        {children}
        <DialogFooter>
          <Button
            type="button"
            onClick={() => {
              if (!secret) return;
              void navigator.clipboard
                .writeText(secret)
                .then(() => {
                  setCopied(secret);
                  toast.success(`${label} copied`);
                })
                .catch(() => toast.error(`${label} could not be copied`));
            }}
          >
            {copied === secret ? <Check /> : <Clipboard />}
            {copied === secret ? "Copied" : "Copy secret"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
