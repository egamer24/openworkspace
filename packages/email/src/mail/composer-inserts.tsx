import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  Tooltip,
  TooltipContent,
  TooltipTrigger,
  moduleExtensions,
  toggleVariants,
} from "@open-workspace/core/ui";
import type { Editor, JSONContent } from "@tiptap/react";
import { Plus } from "lucide-react";
import { Suspense, useEffect, useRef, useState } from "react";
import { toast } from "sonner";

import type { ComposerInsert, ComposerInsertContent } from "../extensions";

const LINK_PROTOCOLS = new Set(["http:", "https:", "mailto:"]);

/** Text as the editor's nodes: its line breaks kept. */
export function textNodes(text: string) {
  const nodes: JSONContent[] = text
    .split(/\r?\n/u)
    .flatMap((line, index) => [
      ...(index ? [{ type: "hardBreak" }] : []),
      ...(line ? [{ type: "text", text: line }] : []),
    ]);

  return nodes;
}

/**
 * A module's text or link as the editor's nodes. A link goes only to a web
 * or mail address.
 */
function insertedNodes(content: ComposerInsertContent) {
  if ("text" in content) return textNodes(content.text);

  const { url, text } = content.link;
  let href: URL;

  try {
    href = new URL(url);
  } catch {
    throw new Error("The link's address isn't valid");
  }

  if (!LINK_PROTOCOLS.has(href.protocol)) {
    throw new Error("Only web and mail addresses can be linked");
  }

  const nodes: JSONContent[] = [
    {
      type: "text",
      text: text.trim() || href.href,
      marks: [{ type: "link", attrs: { href: href.href } }],
    },
  ];

  return nodes;
}

/**
 * The composer toolbar's entries from other modules (`email.composerInserts`):
 * a button for one, a menu for more. Each opens in a dialog, and what it
 * inserts goes where the cursor was.
 */
export function ComposerInserts({
  editor,
  disabled,
}: {
  editor: Editor;
  disabled: boolean;
}) {
  const inserts = moduleExtensions("email.composerInserts");
  const [open, setOpen] = useState<ComposerInsert | null>(null);
  // What to insert once the dialog has closed, with the focus back in the
  // text and the cursor after what was inserted.
  const pending = useRef<JSONContent[] | null>(null);

  useEffect(() => {
    if (open || !pending.current) return;
    const nodes = pending.current;
    pending.current = null;
    // Typing after a link is plain text.
    editor.chain().focus().insertContent(nodes).unsetMark("link").run();
  }, [open, editor]);

  if (!inserts.length) return null;

  function show(entry: ComposerInsert) {
    pending.current = null;
    setOpen(entry);
  }

  const [single] = inserts;

  return (
    <>
      <span className="bg-border mx-1 h-4 w-px" />
      {inserts.length === 1 && single ? (
        <Tooltip>
          <TooltipTrigger
            render={
              <button
                type="button"
                className={toggleVariants({ size: "xs" })}
                aria-label={single.label}
                disabled={disabled}
                onClick={() => show(single)}
              />
            }
          >
            <single.Icon />
          </TooltipTrigger>
          <TooltipContent>{single.label}</TooltipContent>
        </Tooltip>
      ) : (
        <DropdownMenu>
          <DropdownMenuTrigger
            className={toggleVariants({ size: "xs" })}
            aria-label="Insert"
            disabled={disabled}
          >
            <Plus />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" side="top" className="w-56">
            {inserts.map((entry) => (
              <DropdownMenuItem key={entry.id} onClick={() => show(entry)}>
                <entry.Icon /> {entry.label}
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      )}
      <Dialog
        open={open !== null}
        onOpenChange={(next) => {
          if (!next) setOpen(null);
        }}
      >
        {open ? (
          <DialogContent
            anchor="top"
            className="sm:max-w-md"
            // Inserting returns to the text; any other close, to the trigger.
            finalFocus={() => pending.current === null}
          >
            <DialogHeader>
              <DialogTitle>{open.label}</DialogTitle>
            </DialogHeader>
            {/* The dialog is a portal, but React still bubbles its events
                to the composer's form: an insert's own form mustn't send. */}
            <div onSubmit={(event) => event.stopPropagation()}>
              <Suspense fallback={null}>
                <open.Component
                  insert={(content) => {
                    try {
                      pending.current = insertedNodes(content);
                    } catch (error) {
                      toast.error(
                        error instanceof Error
                          ? error.message
                          : "Could not insert it"
                      );

                      return;
                    }

                    setOpen(null);
                  }}
                  onClose={() => setOpen(null)}
                />
              </Suspense>
            </div>
          </DialogContent>
        ) : null}
      </Dialog>
    </>
  );
}
