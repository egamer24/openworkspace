import {
  skipToken,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { Bell, BellOff, LoaderCircle, Smartphone } from "lucide-react";
import { Suspense } from "react";
import { toast } from "sonner";

import {
  adminPanelClass,
  AdminPanelBody,
  AdminPanelHeader,
} from "../admin/admin-panel";
import { useAuth } from "../auth/auth-context";
import { Button } from "../components/ui/button";
import { useDelayedPending } from "../hooks/use-delayed-pending";
import { clientModules } from "../modules";
import {
  currentPushRegistrationStatus,
  disableCurrentPushSubscription,
  enableCurrentPushSubscription,
} from "../pwa/push-subscription";
import { pushConfigQuery } from "./settings-queries";

type DeviceStatus =
  | "loading"
  | "error"
  | "unsupported"
  | "prompt"
  | "denied"
  | "enabled";

function deviceStatusCopy(
  status: DeviceStatus,
  configured: boolean,
  configurationError: string | null
) {
  if (status === "error") return "Could not check this device. Try again.";

  if (configurationError) return configurationError;

  if (!configured) return "Web Push is not configured on this server.";

  if (status === "unsupported") {
    return "Push is unavailable in this browser. On iPhone or iPad, add the app to the Home Screen first.";
  }

  if (status === "denied") {
    return "Notifications are blocked in this browser's site settings.";
  }

  if (status === "enabled") {
    return "This device can notify you when OpenWorkspace is closed.";
  }

  if (status === "prompt") {
    return "Enable notifications for this browser and device.";
  }

  return "Checking this device…";
}

/**
 * Turns this browser's notifications on or off. A browser has one push
 * subscription for the app, so every app's notifications share this switch;
 * below it, each module's blocks choose what it notifies about.
 */
export function NotificationsSettings() {
  const client = useQueryClient();
  const userId = useAuth().user?.id;

  const config = useQuery(pushConfigQuery);

  const publicKey = config.data?.publicKey ?? null;
  const deviceStatusKey = ["push-device-status", userId, publicKey] as const;

  const device = useQuery({
    queryKey: deviceStatusKey,
    enabled: Boolean(config.data?.enabled && publicKey && userId),
    queryFn: publicKey
      ? () => currentPushRegistrationStatus(publicKey)
      : skipToken,
  });

  const enable = useMutation({
    mutationFn: async () => {
      if (!publicKey) throw new Error("Web Push is not configured");

      if (!userId) throw new Error("Sign in is required");
      await enableCurrentPushSubscription(publicKey);
    },
    onSuccess: () => {
      client.setQueryData(deviceStatusKey, "enabled" satisfies DeviceStatus);
      toast.success("Notifications enabled on this device");
    },
    onError: (error) => {
      void client.invalidateQueries({ queryKey: deviceStatusKey });
      toast.error(error.message);
    },
  });

  const disable = useMutation({
    mutationFn: disableCurrentPushSubscription,
    onSuccess: (removal) => {
      client.setQueryData(deviceStatusKey, "prompt" satisfies DeviceStatus);

      if (removal.browserUnsubscribed) {
        toast.success("Notifications disabled on this device");
      } else {
        toast.warning(
          "Notifications are disabled; this browser kept an unused subscription."
        );
      }
    },
    onError: (error) => toast.error(error.message),
  });

  const configured = config.data?.enabled ?? false;

  const deviceStatus: DeviceStatus =
    config.isError || device.isError
      ? "error"
      : config.isLoading || (configured && device.isLoading)
        ? "loading"
        : configured
          ? (device.data ?? "loading")
          : "unsupported";

  // Checking the device is mostly quick: its spinner only shows if it isn't.
  const deviceChecking = useDelayedPending(
    config.isLoading || device.isFetching
  );

  const devicePending =
    config.isLoading ||
    device.isFetching ||
    enable.isPending ||
    disable.isPending;

  const deviceSpinner = deviceChecking || enable.isPending || disable.isPending;

  function handleDeviceAction() {
    if (deviceStatus === "error") {
      void (config.isError ? config.refetch() : device.refetch());

      return;
    }

    enable.mutate();
  }

  return (
    <div className="space-y-6">
      <div className={adminPanelClass}>
        <AdminPanelHeader
          Icon={Bell}
          title="Notifications"
          description="Alerts from your workspace on this device, even when it's closed."
        />
        <AdminPanelBody>
          <div className="flex flex-col gap-4 sm:flex-row sm:items-center">
            <span className="bg-primary/12 text-primary grid size-11 shrink-0 place-items-center rounded-lg">
              <Smartphone className="size-5" />
            </span>
            <div className="min-w-0 flex-1">
              <p className="text-sm font-semibold">This device</p>
              <p className="text-muted-foreground mt-1 text-xs leading-relaxed">
                {deviceStatusCopy(
                  deviceStatus,
                  configured,
                  config.data?.error ?? null
                )}
              </p>
            </div>
            {deviceStatus === "enabled" ? (
              <Button
                variant="outline"
                disabled={devicePending}
                onClick={() => disable.mutate()}
              >
                {disable.isPending ? (
                  <LoaderCircle className="animate-spin" />
                ) : (
                  <BellOff />
                )}
                Disable
              </Button>
            ) : (
              <Button
                disabled={
                  (deviceStatus !== "error" && !configured) ||
                  deviceStatus === "unsupported" ||
                  deviceStatus === "denied" ||
                  deviceStatus === "loading" ||
                  devicePending
                }
                onClick={handleDeviceAction}
              >
                {deviceSpinner ? (
                  <LoaderCircle className="animate-spin" />
                ) : (
                  <Bell />
                )}
                {deviceStatus === "error" ? "Retry" : "Enable"}
              </Button>
            )}
          </div>
        </AdminPanelBody>
      </div>
      {clientModules().flatMap((module) =>
        (module.notifications ?? []).map(({ id, Component }) => (
          <Suspense key={id} fallback={null}>
            <Component />
          </Suspense>
        ))
      )}
    </div>
  );
}
