// oxlint-disable effecttsgo/global-fetch, effecttsgo/global-timers -- The phone apps call it from plain screens, without an Effect runtime.
import { normalizeSecureRelayUrl } from "./relayUrl.ts";
import { parseUrl } from "./url.ts";

/** A CabriCode Cloud that answered: where its API is, and the web app that serves `/sign-in`. */
export interface CloudAddress {
  readonly relayUrl: string;
  readonly hostedAppUrl: string;
}

export type CloudAddressCheck =
  | ({ readonly status: "ok" } & CloudAddress)
  /** `not-cloud`: something answered, but not a CabriCode Cloud (or one too old to say so). */
  | { readonly status: "invalid" | "unreachable" | "not-cloud" };

export type CloudAddressProblem = Exclude<CloudAddressCheck["status"], "ok">;

const CHECK_TIMEOUT_MS = 15_000;
const APP_LINK_PROTOCOL = /^cabricode(?:-[a-z]+)?:$/;
const CLOUD_LINK_PARAM = "cloud";

/**
 * The origin a person meant by "your organization's CabriCode address": a bare host, or any link
 * of that cloud, such as an invitation. Null unless it is https.
 */
export function parseCloudAddress(value: string): string | null {
  const text = value.trim();
  if (text === "" || /\s/.test(text)) return null;
  const url = parseUrl(/^[a-z][a-z\d+.-]*:\/\//i.test(text) ? text : `https://${text}`);
  if (!url || url.username !== "" || url.password !== "") return null;
  return url.protocol === "https:" && url.hostname !== ""
    ? normalizeSecureRelayUrl(url.origin)
    : null;
}

/** The host a person recognizes, for confirmations and settings. */
export const cloudAddressHost = (relayUrl: string): string => parseUrl(relayUrl)?.host ?? relayUrl;

/** Asks the address itself whether it is a CabriCode Cloud. Sends no credentials. */
export async function checkCloudAddress(
  value: string,
  fetchImpl: (url: string, init: RequestInit) => Promise<Response> = (url, init) =>
    globalThis.fetch(url, init),
): Promise<CloudAddressCheck> {
  const relayUrl = parseCloudAddress(value);
  if (relayUrl === null) return { status: "invalid" };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), CHECK_TIMEOUT_MS);
  try {
    const response = await fetchImpl(`${relayUrl}/health`, {
      credentials: "omit",
      redirect: "error",
      headers: { accept: "application/json" },
      signal: controller.signal,
    });
    // React Native follows redirects whatever `redirect` says.
    if (response.url && parseUrl(response.url)?.origin !== relayUrl) return { status: "not-cloud" };
    // A gateway in front of a stopped cloud, or the cloud without its database.
    if (response.status >= 500) return { status: "unreachable" };
    if (!response.ok) return { status: "not-cloud" };
    const text = await response.text();
    const webOrigin = readWebOrigin(text);
    if (webOrigin === null) return { status: "not-cloud" };
    return { status: "ok", relayUrl, hostedAppUrl: webOrigin };
  } catch {
    return { status: "unreachable" };
  } finally {
    clearTimeout(timer);
  }
}

function readWebOrigin(body: string): string | null {
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch {
    return null;
  }
  const webOrigin = (value as { cabricode?: { webOrigin?: unknown } } | null)?.cabricode?.webOrigin;
  return typeof webOrigin === "string" ? normalizeSecureRelayUrl(webOrigin) : null;
}

/** `cabricode://connect?cloud=…`: fills the address in. The app asks before it uses it. */
export const buildCloudAddressLink = (relayUrl: string, scheme = "cabricode"): string =>
  `${scheme}://connect?${new URLSearchParams([[CLOUD_LINK_PARAM, cloudAddressHost(relayUrl)]])}`;

/** Reads the cloud's origin from that link, on any app channel's scheme. */
export const readCloudAddressLink = (value: string): string | null => {
  const url = parseUrl(value);
  if (!url || !APP_LINK_PROTOCOL.test(url.protocol) || url.host !== "connect") return null;
  if (url.pathname !== "" && url.pathname !== "/") return null;
  return parseCloudAddress(url.searchParams.get(CLOUD_LINK_PARAM) ?? "");
};
