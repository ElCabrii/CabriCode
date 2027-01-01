/**
 * Where outside services call this machine's webhook tasks: its own hostname on the cloud, which
 * the tunnel names after it. Tunnel hostnames share the scheme and port of the cloud itself. The
 * tunnel passes every path on, and the hook route checks the token and signature.
 */
export const cabriCodeHookBaseUrl = (input: {
  readonly relayUrl: string;
  readonly tunnelName: string | undefined;
}): string | null => {
  if (!input.tunnelName || !URL.canParse(input.relayUrl)) return null;
  const url = new URL("/api/hooks", input.relayUrl);
  url.hostname = input.tunnelName;
  return url.href;
};
