import { LoaderCircle, RotateCw } from "lucide-react";
import { useState } from "react";

import { Button } from "../components/ui/button";
import { cn } from "../lib/utils";
import { AuthHeading, AuthShell, authAction } from "./auth-shell";

export function AuthCheckError({
  onRetry,
  title = "Could not check session",
  description = "OpenWorkspace didn't respond. Check your connection, then try again.",
}: {
  onRetry: () => Promise<void>;
  title?: string;
  description?: string;
}) {
  const [pending, setPending] = useState(false);

  return (
    <AuthShell>
      <AuthHeading title={title} description={description} />
      <Button
        className={cn(authAction, "mt-7")}
        size="lg"
        variant="outline"
        disabled={pending}
        onClick={() => {
          setPending(true);
          void onRetry().finally(() => setPending(false));
        }}
      >
        {pending ? <LoaderCircle className="animate-spin" /> : <RotateCw />}
        Retry
      </Button>
    </AuthShell>
  );
}
