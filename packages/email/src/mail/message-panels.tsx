import {
  Button,
  Sheet,
  SheetContent,
  SheetTitle,
  Toggle,
  moduleExtensions,
} from "@open-workspace/core/ui";
import { X } from "lucide-react";
import { Suspense, useEffect, useState, useSyncExternalStore } from "react";

import type { MessagePanel } from "../extensions";
import { ToolbarTooltip } from "./toolbar-tooltip";
import type { MessageDetail } from "./types";

/** A reading pane at least this wide shows a panel beside the conversation. */
const SIDE_PANEL_MIN_READER_WIDTH = 672;

/** Below Tailwind's `lg`, a panel's sheet rises from the bottom. */
const PHONE_QUERY = "(max-width: 1023.98px)";

/** The message panels are about: the latest incoming one, else the latest. */
export function panelMessage(messages: readonly MessageDetail[]) {
  return (
    messages.findLast((message) => message.direction === "incoming") ??
    messages.at(-1)
  );
}

/** Other modules' message panels (`email.messagePanels`), and which is open. */
export function useMessagePanels(conversationOpen: boolean) {
  const panels = moduleExtensions("email.messagePanels");
  const [openId, setOpenId] = useState<string | null>(null);

  // Closing the conversation closes its panel.
  if (!conversationOpen && openId !== null) setOpenId(null);

  return {
    panels,
    open: panels.find((panel) => panel.id === openId) ?? null,
    toggle: (id: string) =>
      setOpenId((current) => (current === id ? null : id)),
    close: () => setOpenId(null),
  };
}

export type MessagePanels = ReturnType<typeof useMessagePanels>;

/** A toggle per panel, in the conversation's toolbar. */
export function MessagePanelToggles({
  panels,
  disabled,
}: {
  panels: MessagePanels;
  disabled: boolean;
}) {
  if (!panels.panels.length) return null;

  return (
    <>
      {panels.panels.map((panel) => (
        <ToolbarTooltip key={panel.id} label={panel.label} side="bottom">
          <Toggle
            size="sm"
            aria-label={panel.label}
            disabled={disabled}
            pressed={panels.open?.id === panel.id}
            onPressedChange={() => panels.toggle(panel.id)}
            className="text-foreground/80 size-8 min-w-8 px-0"
          >
            <panel.Icon />
          </Toggle>
        </ToolbarTooltip>
      ))}
      <span aria-hidden="true" className="bg-border mx-1 h-4.5 w-px" />
    </>
  );
}

function usePhoneLayout() {
  return useSyncExternalStore(
    (onChange) => {
      const media = matchMedia(PHONE_QUERY);
      media.addEventListener("change", onChange);

      return () => media.removeEventListener("change", onChange);
    },
    () => matchMedia(PHONE_QUERY).matches,
    () => false
  );
}

/** Whether `element` is at least `min` pixels wide, as it resizes. */
function useWideEnough(element: HTMLElement | null, min: number) {
  const [wide, setWide] = useState(false);

  useEffect(() => {
    if (!element) return;

    const observer = new ResizeObserver(([entry]) => {
      setWide((entry?.contentRect.width ?? 0) >= min);
    });

    observer.observe(element);

    return () => observer.disconnect();
  }, [element, min]);

  return wide;
}

function PanelContent({
  panel,
  mailboxId,
  message,
}: {
  panel: MessagePanel;
  mailboxId: string;
  message: MessageDetail;
}) {
  return (
    <Suspense fallback={null}>
      <panel.Component
        // A panel starts afresh for each message.
        key={message.id}
        mailboxId={mailboxId}
        messageId={message.id}
        conversationId={message.conversationId}
        from={{ name: message.fromName, address: message.fromAddress }}
      />
    </Suspense>
  );
}

/**
 * The open panel: beside the conversation when the reading pane has room
 * (`reader` is the pane), else in a sheet, from the bottom on phones.
 */
export function OpenMessagePanel({
  panels,
  reader,
  mailboxId,
  message,
}: {
  panels: MessagePanels;
  reader: HTMLElement | null;
  mailboxId: string | undefined;
  message: MessageDetail | undefined;
}) {
  const wide = useWideEnough(reader, SIDE_PANEL_MIN_READER_WIDTH);
  const phone = usePhoneLayout();
  const panel = panels.open;

  if (!panel || !mailboxId || !message) return null;

  if (wide) {
    return (
      <aside
        aria-label={panel.label}
        className="border-border flex w-80 shrink-0 flex-col border-l"
      >
        <div className="flex h-11 shrink-0 items-center gap-2 pr-1.5 pl-4">
          <h2 className="min-w-0 flex-1 truncate text-[13px] font-semibold">
            {panel.label}
          </h2>
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label={`Close ${panel.label}`}
            onClick={panels.close}
          >
            <X />
          </Button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto px-4 pb-4">
          <PanelContent panel={panel} mailboxId={mailboxId} message={message} />
        </div>
      </aside>
    );
  }

  return (
    <Sheet
      open
      onOpenChange={(open) => {
        if (!open) panels.close();
      }}
    >
      <SheetContent
        side={phone ? "bottom" : "right"}
        className={
          phone
            ? "max-h-[min(85dvh,40rem)] gap-3 rounded-t-2xl px-4 pt-4 pb-[max(1rem,env(safe-area-inset-bottom))]"
            : "gap-3 p-4"
        }
      >
        <SheetTitle className="pr-10 text-[15px] font-semibold">
          {panel.label}
        </SheetTitle>
        <div className="min-h-0 flex-1 overflow-y-auto">
          <PanelContent panel={panel} mailboxId={mailboxId} message={message} />
        </div>
      </SheetContent>
    </Sheet>
  );
}
