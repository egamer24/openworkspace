import {
  adminPanelClass,
  AdminPanelBody,
  AdminPanelFooter,
  AdminPanelHeader,
  Button,
  DelayedFallback,
  Switch,
  responseJson,
} from "@open-workspace/core/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Bell, LoaderCircle } from "lucide-react";
import { Link } from "react-router";
import { toast } from "sonner";

import { mailApi } from "../lib/mail-api";
import { notificationPreferencesQuery } from "./settings-queries";

export function MailNotificationsSettings() {
  const client = useQueryClient();
  const preferences = useQuery(notificationPreferencesQuery);

  const updatePreference = useMutation({
    mutationFn: async ({
      mailboxId,
      enabled,
    }: {
      mailboxId: string;
      enabled: boolean;
    }) =>
      responseJson(
        await mailApi.api.notifications.preferences[":mailboxId"].$put({
          param: { mailboxId },
          json: { enabled },
        })
      ),
    onSuccess: async () => {
      await client.invalidateQueries({
        queryKey: ["notification-preferences"],
      });
    },
    onError: (error) => toast.error(error.message),
  });

  return (
    <div className={adminPanelClass}>
      <AdminPanelHeader
        Icon={Bell}
        title="Mail notifications"
        description="Which of your mailboxes alert you to new mail."
      />
      <AdminPanelBody className="py-2">
        <div className="divide-border/70 divide-y">
          <DelayedFallback
            pending={preferences.isLoading}
            fallback={
              <div className="text-muted-foreground flex items-center gap-2 py-4 text-xs">
                <LoaderCircle className="size-4 animate-spin" /> Loading
                mailboxes…
              </div>
            }
          >
            {preferences.isError ? (
              <div className="flex items-center justify-between gap-4 py-4">
                <p className="text-destructive text-xs">
                  Could not load mailbox preferences.
                </p>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={preferences.isFetching}
                  onClick={() => void preferences.refetch()}
                >
                  {preferences.isFetching && (
                    <LoaderCircle className="animate-spin" />
                  )}
                  Retry
                </Button>
              </div>
            ) : preferences.data?.preferences.length ? (
              preferences.data.preferences.map((preference) => (
                <label
                  key={preference.mailboxId}
                  className="flex items-center gap-4 py-3"
                >
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm font-medium">
                      {preference.displayName}
                    </span>
                    <span className="text-muted-foreground block truncate text-xs">
                      {preference.address}
                    </span>
                  </span>
                  <Switch
                    checked={preference.enabled}
                    disabled={updatePreference.isPending}
                    onCheckedChange={(enabled) =>
                      updatePreference.mutate({
                        mailboxId: preference.mailboxId,
                        enabled,
                      })
                    }
                  />
                </label>
              ))
            ) : (
              <p className="text-muted-foreground py-4 text-xs">
                No mailboxes are available for notifications.
              </p>
            )}
          </DelayedFallback>
        </div>
      </AdminPanelBody>
      <AdminPanelFooter className="text-muted-foreground block text-xs leading-relaxed">
        You won't be notified about a mailbox while it's open in a tab. Alerts
        reach the devices you turned them on for in{" "}
        <Link
          to="/settings/notifications"
          className="text-foreground font-medium underline-offset-4 hover:underline"
        >
          Account → Notifications
        </Link>
        .
      </AdminPanelFooter>
    </div>
  );
}
