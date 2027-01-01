import type { EnvironmentCloudLinkStateResult } from "@t3tools/contracts/environmentHttp";
import {
  isManagedTunnelProviderKind,
  type RelayManagedEndpoint,
  type RelayManagedEndpointProviderKind,
} from "@t3tools/contracts/relay";
import { normalizeSecureRelayUrl } from "@t3tools/shared/relayUrl";
import { parseUrl } from "@t3tools/shared/url";

/** Whether the link belongs to another cloud than `relayUrl`. An unknown address proves nothing. */
export function linkedToOtherCloud(
  linkState: Pick<EnvironmentCloudLinkStateResult, "linked" | "relayUrl">,
  relayUrl: string | null,
): boolean {
  const linkedTo = normalizeSecureRelayUrl(linkState.relayUrl ?? "");
  const current = normalizeSecureRelayUrl(relayUrl ?? "");
  return linkState.linked && linkedTo !== null && current !== null && linkedTo !== current;
}

/** The link as a client of the cloud at `relayUrl` sees it: one to another cloud is none here. */
export function linkStateForCloud(
  linkState: EnvironmentCloudLinkStateResult,
  relayUrl: string | null,
): EnvironmentCloudLinkStateResult {
  if (!linkedToOtherCloud(linkState, relayUrl)) return linkState;
  const { linkableHere, orgSkills } = linkState;
  return {
    linked: false,
    cloudUserId: null,
    relayUrl: null,
    relayIssuer: null,
    managedTunnelActive: false,
    publishAgentActivity: false,
    ...(linkableHere === undefined ? {} : { linkableHere }),
    // Its agents still load them, and the switch for that is the environment's own.
    ...(orgSkills === undefined ? {} : { orgSkills }),
  };
}

// Require managed discovery: stale tunnel config after a publish-only switch causes endpoint_provider_not_managed.
export function isManagedTunnelActive(
  linkState: EnvironmentCloudLinkStateResult,
  relayProviderKind: RelayManagedEndpointProviderKind | undefined,
) {
  const localManagedTunnel = linkState.managedTunnelActive ?? linkState.linked;
  return (
    linkState.linkRevoked !== true &&
    localManagedTunnel &&
    (relayProviderKind === undefined || isManagedTunnelProviderKind(relayProviderKind))
  );
}

/**
 * Whether reaching `desired` links or relinks the environment, which needs `relay:configure`.
 * Unlinking and preference changes on the current link only need `relay:write`.
 */
export function cloudChangeReplacesLink(
  linkState: EnvironmentCloudLinkStateResult,
  relayProviderKind: RelayManagedEndpointProviderKind | undefined,
  desired: { readonly managedTunnel: boolean; readonly publish: boolean },
) {
  return (
    (desired.managedTunnel || desired.publish) &&
    (!linkState.linked ||
      linkState.linkRevoked === true ||
      isManagedTunnelActive(linkState, relayProviderKind) !== desired.managedTunnel)
  );
}

// The URL ends up in commands people paste into a shell, so only plain DNS names pass.
const TUNNEL_HOSTNAME = /^[a-z0-9-]+(\.[a-z0-9-]+)+$/i;

/**
 * An environment's MCP URL on its CabriCode Cloud tunnel, or null. This machine reports its own
 * tunnel hostname, whose port is the cloud's own; a saved machine's comes from CabriCode Cloud, and
 * only a tunnel counts there, since a publish-only link registers its local address as `manual`.
 */
export function t3ConnectMcpUrl(input: {
  readonly thisMachine: boolean;
  readonly tunnelHostname: string | undefined;
  readonly relayUrl: string | null | undefined;
  readonly relayEndpoint: RelayManagedEndpoint | undefined;
}): string | null {
  const url = input.thisMachine
    ? parseUrl(`https://${input.tunnelHostname ?? ""}`)
    : input.relayEndpoint && isManagedTunnelProviderKind(input.relayEndpoint.providerKind)
      ? parseUrl(input.relayEndpoint.httpBaseUrl)
      : null;
  if (url && input.thisMachine) url.port ||= parseUrl(input.relayUrl ?? "")?.port ?? "";
  return url?.protocol === "https:" && TUNNEL_HOSTNAME.test(url.hostname)
    ? `${url.origin}/mcp`
    : null;
}

/** Where CabriCode Cloud can be turned on for an environment: from here, only by policy, or on its host. */
export type T3ConnectTurnOn =
  | { readonly kind: "here" }
  | { readonly kind: "policy"; readonly reason: string }
  | { readonly kind: "on-host" };

/**
 * Settings and the MCP wizard share this, so a Turn on control shows only where linking works.
 * `linkableHere` is the environment's own answer for this session (its link state).
 */
export function resolveT3ConnectTurnOn(input: {
  readonly linkableHere: boolean;
  readonly cloudConfigured: boolean;
  readonly canReadRelay: boolean;
  readonly canWriteRelay: boolean;
  readonly connectDenial: string | undefined;
}): T3ConnectTurnOn {
  if (input.connectDenial !== undefined) return { kind: "policy", reason: input.connectDenial };
  return input.linkableHere && input.cloudConfigured && input.canReadRelay && input.canWriteRelay
    ? { kind: "here" }
    : { kind: "on-host" };
}
