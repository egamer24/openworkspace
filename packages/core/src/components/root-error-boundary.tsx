import { RotateCw } from "lucide-react";
import { Component } from "react";
import type { ReactNode } from "react";
import { useRouteError } from "react-router";

import { isStaleCodeError } from "../pwa/stale-code";
import { BrandMark } from "./brand-mark";
import { Button } from "./ui/button";

/**
 * What the app shows instead of a blank page when rendering fails: code
 * removed by a deploy (a lazily loaded screen's chunk), or any other error
 * no screen handled. A reload is the way out of both.
 */
function RootErrorScreen({ staleCode }: { staleCode: boolean }) {
  return (
    <main className="bg-background bg-dot-grid grid min-h-dvh place-items-center px-5 py-12">
      <div role="alert" className="w-full max-w-[22.5rem] text-center">
        <BrandMark className="mx-auto mb-5.5 size-12" />
        <h1 className="text-[1.625rem] leading-[1.15] font-semibold tracking-[-0.025em] text-balance">
          {staleCode ? "A new version is available" : "Something went wrong"}
        </h1>
        <p className="text-muted-foreground mt-2 text-[0.90625rem] leading-[1.55] text-pretty">
          {staleCode
            ? "OpenWorkspace was updated while this page was open. Reload to continue with the new version."
            : "This page ran into an error. Reload to try again."}
        </p>
        <Button
          className="mt-7 h-11 w-full rounded-lg text-[0.9375rem]"
          size="lg"
          onClick={() => window.location.reload()}
        >
          <RotateCw />
          Reload
        </Button>
      </div>
    </main>
  );
}

/** Route rendering failures use the same reload screen as errors outside the router. */
export function RootRouteError() {
  const error = useRouteError();

  return (
    <RootErrorScreen
      staleCode={error instanceof Error && isStaleCodeError(error)}
    />
  );
}

/** Catches what the app's screens throw while rendering, so the page isn't left blank. */
export class RootErrorBoundary extends Component<
  { children: ReactNode },
  { failure: { staleCode: boolean } | null }
> {
  constructor(props: { children: ReactNode }) {
    super(props);
    this.state = { failure: null };
  }

  // React passes what was thrown; lazily loaded code that failed throws an Error.
  static getDerivedStateFromError(error: Error) {
    return { failure: { staleCode: isStaleCodeError(error) } };
  }

  override render() {
    if (this.state.failure) {
      return <RootErrorScreen staleCode={this.state.failure.staleCode} />;
    }

    return this.props.children;
  }
}
