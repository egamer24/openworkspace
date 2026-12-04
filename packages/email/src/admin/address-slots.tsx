import { DelayedFallback } from "@open-workspace/core/ui";
import { useQuery } from "@tanstack/react-query";
import { LoaderCircle } from "lucide-react";

import { adminMailboxesQuery } from "./address-types";
import type { AdminTeam, AdminUser } from "./address-types";
import { TeamAddresses } from "./team-addresses";
import { UserMailboxes } from "./user-mailboxes";

function Loading() {
  return (
    <DelayedFallback
      fallback={
        <div className="text-muted-foreground flex items-center gap-2 py-3 text-sm">
          <LoaderCircle className="size-4 animate-spin" /> Loading addresses…
        </div>
      }
    />
  );
}

/** A person's addresses, a panel below their card under Administration → People (`ClientModule.person`). */
export function PersonAddresses({ user }: { user: AdminUser }) {
  const addresses = useQuery(adminMailboxesQuery);

  if (!addresses.data) return addresses.isError ? null : <Loading />;
  const { mailboxes, domains, unlistedDomains } = addresses.data;

  return (
    <UserMailboxes
      user={user}
      mailboxes={mailboxes.filter((mailbox) => mailbox.ownerUserId === user.id)}
      domains={domains}
      unlistedDomains={unlistedDomains}
    />
  );
}

/** A team's addresses, a panel below its card under Administration → Teams (`ClientModule.team`). */
export function TeamAddressSection({ team }: { team: AdminTeam }) {
  const addresses = useQuery(adminMailboxesQuery);

  if (!addresses.data) return addresses.isError ? null : <Loading />;
  const { mailboxes, domains, unlistedDomains } = addresses.data;

  return (
    <TeamAddresses
      team={team}
      mailboxes={mailboxes.filter((mailbox) => mailbox.teamId === team.id)}
      domains={domains}
      unlistedDomains={unlistedDomains}
    />
  );
}
