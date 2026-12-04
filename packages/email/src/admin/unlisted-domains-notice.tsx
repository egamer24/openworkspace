import { ShieldAlert } from "lucide-react";

/**
 * Addresses on domains that `domains` no longer lists keep working, but
 * no new address can go there; says so until they are moved or deleted.
 */
export function UnlistedDomainsNotice({
  domains,
}: {
  domains: readonly string[];
}) {
  if (domains.length === 0) return null;

  return (
    <div
      role="status"
      className="border-destructive/30 bg-destructive/5 flex gap-2 rounded-lg border px-3 py-2.5 text-xs leading-5"
    >
      <ShieldAlert className="text-destructive mt-0.5 size-4 shrink-0" />
      <p className="text-pretty">
        <span className="font-semibold">
          {domains.join(", ")} {domains.length === 1 ? "is" : "are"} no longer
          in domains.
        </span>{" "}
        Addresses there keep working, but no new ones can be created. Add{" "}
        {domains.length === 1 ? "it" : "them"} back in alchemy.run.ts, or delete
        those addresses.
      </p>
    </div>
  );
}
