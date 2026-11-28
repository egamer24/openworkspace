import { useQuery } from "@tanstack/react-query";
import { ArrowUpCircle } from "lucide-react";
import { useState } from "react";

import { sectionItemClass } from "../components/section-shell";
import { Button } from "../components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "../components/ui/dialog";
import { cn } from "../lib/utils";
import { adminUpdatesQuery } from "./admin-queries";
import { ReleaseNotes } from "./release-notes";

const DISMISSED_KEY = "openworkspace-dismissed-update";
const UPDATE_DOCS_URL = "https://openworkspace.dev/docs/deploy#update";

function readDismissed() {
  try {
    return localStorage.getItem(DISMISSED_KEY);
  } catch {
    return null;
  }
}

/** The desktop sidebar and the phone menu share the dismissal for this version. */
export function useDismissedUpdate() {
  const [dismissed, setDismissed] = useState(readDismissed);

  function dismiss(version: string) {
    setDismissed(version);

    try {
      localStorage.setItem(DISMISSED_KEY, version);
    } catch {
      // Without storage the notice comes back on the next visit.
    }
  }

  return { dismissed, dismiss };
}

function formatDate(value: string) {
  const date = new Date(value);

  return Number.isNaN(date.getTime())
    ? null
    : new Intl.DateTimeFormat("en", { dateStyle: "medium" }).format(date);
}

/**
 * Administration's "Version X is available": administrators only, checked
 * in the background (the Worker asks GitHub a few times a day). Dismissing
 * it hides it until a newer version is out.
 */
export function UpdateNotice({
  dismissed,
  dismiss,
}: ReturnType<typeof useDismissedUpdate>) {
  const { data } = useQuery(adminUpdatesQuery);

  if (!data?.releases.length || dismissed === data.latest) return null;

  return (
    <Dialog>
      <DialogTrigger
        className={cn(
          sectionItemClass(false),
          "bg-primary/10 text-primary hover:bg-primary/15 hover:text-primary mb-2"
        )}
      >
        <ArrowUpCircle />
        Update available
      </DialogTrigger>
      <DialogContent
        showCloseButton={false}
        className="max-h-[85dvh] grid-rows-[auto_minmax(0,1fr)_auto] sm:max-w-xl"
      >
        <DialogHeader>
          <DialogTitle>Version {data.latest} is available</DialogTitle>
          <DialogDescription>
            This workspace runs {data.current}. After reviewing the upgrade
            notes, set your installed <code>@open-workspace</code> packages to{" "}
            {data.latest} and run{" "}
            <code className="font-mono text-xs">bun run deploy</code>.{" "}
            <a href={UPDATE_DOCS_URL} target="_blank" rel="noreferrer">
              How to update
            </a>
          </DialogDescription>
        </DialogHeader>
        <div className="-mx-5 min-h-0 space-y-6 overflow-y-auto border-t px-5 pt-4">
          {data.releases.map((release) => (
            <section key={release.version} className="space-y-2">
              <h3 className="text-sm font-semibold">
                {release.version}
                {formatDate(release.date) ? (
                  <span className="text-muted-foreground ml-2 font-normal">
                    {formatDate(release.date)}
                  </span>
                ) : null}
              </h3>
              <ReleaseNotes markdown={release.notes} />
            </section>
          ))}
        </div>
        <DialogFooter showCloseButton>
          <Button variant="ghost" onClick={() => dismiss(data.latest)}>
            Dismiss
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
