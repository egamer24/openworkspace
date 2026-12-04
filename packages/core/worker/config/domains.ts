import { required } from "../../shared/invariant";
import { workspaceDomainRefusal } from "../../shared/workspace-domains";
import { emailDomain } from "../lib/ids";
import { workspaceConfig } from "./index";

/**
 * The workspace's domains listed in alchemy.run.ts (`domains`), primary
 * first; there is always at least one. The config is the only list: nothing
 * copies it into D1.
 */
export function workspaceDomains() {
  return workspaceConfig().domains;
}

/** The primary domain: the first one listed in `domains`. */
export function primaryDomain() {
  return required(
    workspaceDomains()[0],
    "The config schema lists at least one domain"
  );
}

/**
 * Whether a new or changed address may use this address's domain. Every
 * place that creates a person or an address asks this first, so none lands
 * on a domain the config does not list.
 */
export function domainAllowed(address: string) {
  return workspaceDomains().includes(emailDomain(address));
}

/** Why an address was refused, naming the domains it may use. */
export function domainRefusal() {
  return workspaceDomainRefusal(workspaceDomains());
}
