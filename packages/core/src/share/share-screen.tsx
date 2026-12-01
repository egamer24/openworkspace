import { useMutation, useQuery } from "@tanstack/react-query";
import { LoaderCircle } from "lucide-react";
import { useEffect, useRef } from "react";
import { useNavigate } from "react-router";
import { toast } from "sonner";

import {
  AuthHeading,
  AuthLoading,
  AuthShell,
  AuthUnavailable,
  authAction,
} from "../auth/auth-shell";
import { Button } from "../components/ui/button";
import { clientModules } from "../modules";
import type { SharedContent, ShareTarget } from "../modules";
import { shareAccepted } from "./share-accepts";
import { forgetSharedContent, readSharedContent } from "./shared-content";

/** A line on what was shared: its files, else its title, text or link. */
function sharedSummary(shared: SharedContent) {
  if (shared.files.length === 1) return shared.files[0]?.name;

  if (shared.files.length) return `${shared.files.length} files`;

  return shared.title ?? shared.text ?? shared.url;
}

/**
 * /share: where the system's share sheet lands (the manifest's
 * share_target, through sw.js). Lists the modules' share targets that take
 * what was shared, or goes straight to the only one; the chosen target's
 * `open` takes over, and the shared content is dropped.
 */
export function ShareScreen() {
  const navigate = useNavigate();

  const shared = useQuery({
    queryKey: ["shared-content"],
    queryFn: readSharedContent,
    staleTime: Infinity,
    gcTime: 0,
    retry: false,
  });

  const content = shared.data ?? null;

  const targets = content
    ? clientModules()
        .flatMap((module) => module.shareTargets ?? [])
        .filter((target) =>
          shareAccepted(target.accepts, {
            fileTypes: content.files.map((file) => file.type),
            hasText: Boolean(content.title ?? content.text ?? content.url),
          })
        )
    : [];

  const handOver = useMutation({
    mutationFn: async (input: {
      target: ShareTarget;
      content: SharedContent;
    }) => {
      await input.target.open(input.content, {
        // In place of /share, so Back skips it.
        navigate: (to) => void navigate(to, { replace: true }),
      });
      // Kept until a target took it, so a failed one can be picked again.
      await forgetSharedContent();
    },
    onSuccess: () => {
      if (window.location.pathname === "/share") {
        void navigate("/", { replace: true });
      }
    },
    onError: (error, { target }) =>
      toast.error(error.message || `${target.label} didn't work`),
  });

  const [only] = targets;
  const straightTo = targets.length === 1 && content ? only : undefined;
  const { mutate, isIdle, isPending } = handOver;

  // The only target takes it at once, once (Strict Mode runs effects
  // twice); if that fails, it can be picked again.
  const started = useRef(false);

  useEffect(() => {
    if (!straightTo || !content || !isIdle || started.current) return;
    started.current = true;
    mutate({ target: straightTo, content });
  }, [straightTo, content, isIdle, mutate]);

  if (shared.isPending || (straightTo && (isIdle || isPending))) {
    return (
      <AuthShell>
        <AuthLoading />
      </AuthShell>
    );
  }

  if (!content) {
    return (
      <AuthShell>
        <AuthUnavailable
          title="Nothing to share"
          description="Share from another app to bring it here."
          action="Go to your workspace"
        />
      </AuthShell>
    );
  }

  if (!targets.length) {
    return (
      <AuthShell>
        <AuthUnavailable
          title="Nothing here takes this"
          description="None of your workspace's apps can take what was shared."
          action="Go to your workspace"
        />
      </AuthShell>
    );
  }

  return (
    <AuthShell>
      <AuthHeading title="Share to" description={sharedSummary(content)} />
      <ul className="mt-7 flex flex-col gap-2" aria-label="Share targets">
        {targets.map((target) => (
          <li key={target.id}>
            <Button
              variant="outline"
              size="lg"
              className={`${authAction} justify-start`}
              disabled={isPending}
              onClick={() => mutate({ target, content })}
            >
              {isPending && handOver.variables.target.id === target.id ? (
                <LoaderCircle className="animate-spin" />
              ) : (
                <target.Icon />
              )}
              {target.label}
            </Button>
          </li>
        ))}
      </ul>
    </AuthShell>
  );
}
