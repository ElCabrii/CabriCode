import { createCloudAddressStore } from "@t3tools/shared/cabricodeCloudAddress";
import { normalizeSecureRelayUrl } from "@t3tools/shared/relayUrl";

import { t3Platform } from "../platform/native.ts";
import { SESSION_STORAGE_KEY } from "./cabricodeAuth.ts";

// `bundler/defineCloudConfig.ts` puts the build's T3CODE_RELAY_URL and T3CODE_HOSTED_APP_URL here.
declare const __T3CODE_RELAY_URL__: string | undefined;
declare const __T3CODE_HOSTED_APP_URL__: string | undefined;

const BUILT_IN_RELAY_URL =
  normalizeSecureRelayUrl(typeof __T3CODE_RELAY_URL__ === "string" ? __T3CODE_RELAY_URL__ : "") ??
  "";
const BUILT_IN_HOSTED_APP_URL =
  (typeof __T3CODE_HOSTED_APP_URL__ === "string" ? __T3CODE_HOSTED_APP_URL__.trim() : "") ||
  BUILT_IN_RELAY_URL;

const ADDRESS_KEY = "cabricode.cloud.address";

/** The address entered in this app. It replaces a built-in one. */
export const cloudAddress = createCloudAddressStore({
  read: () => t3Platform().getSecureItem(ADDRESS_KEY),
  write: (json) => t3Platform().setSecureItem(ADDRESS_KEY, json),
  readOlderTokens: () => t3Platform().getSecureItem(SESSION_STORAGE_KEY),
});

const entered = () => (BUILT_IN_RELAY_URL === "" ? cloudAddress.recover() : cloudAddress.current());

/**
 * The CabriCode cloud's origin, or empty while the app knows none. It can change while the app
 * runs, so read it where it is used.
 */
export const relayUrl = (): string => entered()?.relayUrl ?? BUILT_IN_RELAY_URL;

/** Where the web app runs. Without its own setting it shares the cloud's origin. */
export const hostedAppUrl = (): string => entered()?.hostedAppUrl ?? BUILT_IN_HOSTED_APP_URL;
