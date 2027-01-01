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

interface SavedCloudAddress extends CloudAddress {
  /** Chosen to sign in, so sign-in opens after the restart that applies it. */
  readonly signInNext?: boolean;
}

const secureOrigin = (value: unknown) =>
  typeof value === "string" ? normalizeSecureRelayUrl(value) : null;

function parseObject(json: string | null | undefined): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(json ?? "null");
    return typeof value === "object" ? (value as Record<string, unknown> | null) : null;
  } catch {
    return null;
  }
}

/** The address a phone app keeps. Storage that is still locked reads as none, and is read again. */
export function createCloudAddressStore(storage: {
  readonly read: () => string | null | undefined;
  readonly write: (json: string) => void;
  /**
   * The relay tokens or the session of a build that had its address built in, as it stored them.
   * They name their cloud, which keeps the person signed in on a build without an address.
   */
  readonly readOlderTokens?: () => string | null | undefined;
}) {
  let saved: SavedCloudAddress | null | undefined;
  let recovered = false;
  const current = (): SavedCloudAddress | null => {
    if (saved !== undefined) return saved;
    let json: string | null | undefined;
    try {
      json = storage.read();
    } catch {
      return null;
    }
    const stored = parseObject(json);
    const relayUrl = secureOrigin(stored?.relayUrl);
    saved =
      relayUrl === null
        ? null
        : {
            relayUrl,
            hostedAppUrl: secureOrigin(stored?.hostedAppUrl) ?? relayUrl,
            signInNext: stored?.signInNext === true,
          };
    return saved;
  };
  const save = (address: SavedCloudAddress) => {
    storage.write(JSON.stringify(address));
    saved = address;
  };
  return {
    current: (): CloudAddress | null => current(),
    save: ({ relayUrl, hostedAppUrl, signInNext = false }: SavedCloudAddress) =>
      save({ relayUrl, hostedAppUrl, signInNext }),
    /** For a build without an address: the one an older build used, which is kept from then on. */
    recover: (): CloudAddress | null => {
      if (recovered || current() !== null) return current();
      try {
        const older = parseObject(storage.readOlderTokens?.());
        const relayUrl = secureOrigin(
          Array.isArray(older?.entries) ? older.entries.at(-1)?.relayUrl : older?.relayUrl,
        );
        if (relayUrl !== null) save({ relayUrl, hostedAppUrl: relayUrl });
        recovered = true;
      } catch {
        // Locked, so the app asks for the address.
      }
      return current();
    },
    /** True once after the restart that follows `signInNext`. */
    takeSignInNext: (): boolean => {
      const address = current();
      if (address?.signInNext !== true) return false;
      save({ relayUrl: address.relayUrl, hostedAppUrl: address.hostedAppUrl });
      return true;
    },
  };
}
