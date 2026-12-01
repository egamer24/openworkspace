import {
  Button,
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  moduleExtensions,
} from "@open-workspace/core/ui";
import { HardDrive, Paperclip } from "lucide-react";
import { Suspense, useState } from "react";

import type { ComposerSource } from "../extensions";

/**
 * The composer's "Add attachments": files from this device, or, with other
 * modules' sources (`email.composerSources`), a menu of them too. A source
 * opens in a dialog, and the files it picks attach like the device's.
 */
export function ComposerAttachButton({
  disabled,
  onChooseFromDevice,
  onPick,
}: {
  disabled: boolean;
  onChooseFromDevice: () => void;
  onPick: (files: File[]) => void;
}) {
  const sources = moduleExtensions("email.composerSources");
  const [source, setSource] = useState<ComposerSource | null>(null);

  if (!sources.length) {
    return (
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        aria-label="Add attachments"
        disabled={disabled}
        onClick={onChooseFromDevice}
      >
        <Paperclip />
      </Button>
    );
  }

  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger
          render={
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label="Add attachments"
              disabled={disabled}
            />
          }
        >
          <Paperclip />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" side="top" className="w-56">
          <DropdownMenuItem onClick={onChooseFromDevice}>
            <HardDrive /> This device
          </DropdownMenuItem>
          {sources.map((entry) => (
            <DropdownMenuItem key={entry.id} onClick={() => setSource(entry)}>
              <entry.Icon /> {entry.label}
            </DropdownMenuItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
      <Dialog
        open={source !== null}
        onOpenChange={(open) => {
          if (!open) setSource(null);
        }}
      >
        {source ? (
          <DialogContent anchor="top" className="sm:max-w-md">
            <DialogHeader>
              <DialogTitle>{source.label}</DialogTitle>
            </DialogHeader>
            {/* The dialog is a portal, but React still bubbles its events
                to the composer's form: a source's own form mustn't send. */}
            <div onSubmit={(event) => event.stopPropagation()}>
              <Suspense fallback={null}>
                <source.Component
                  onPick={(files) => {
                    setSource(null);
                    onPick(files);
                  }}
                  onClose={() => setSource(null)}
                />
              </Suspense>
            </div>
          </DialogContent>
        ) : null}
      </Dialog>
    </>
  );
}
