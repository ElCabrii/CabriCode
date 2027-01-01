import { createCloudAddressStore } from "@t3tools/shared/cabricodeCloudAddress";
import * as Atom from "effect/reactivity/Atom";
import * as SecureStore from "expo-secure-store";

export const MANAGED_RELAY_TOKEN_CACHE_KEY = "t3code.cloud.relay-access-tokens";
const ADDRESS_KEY = "cabricode.cloud.address";
// A push can start the app on a locked phone, which must still know its cloud.
const options = (): SecureStore.SecureStoreOptions => ({
  keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK,
});

/**
 * The address entered in this app. Changing it restarts the app.
 * shortcut: a push between a reboot and the first unlock starts the app without its cloud until it
 * is closed. Wait for the unlock in `cabricodeAuth.ts` if anyone meets that.
 */
export const cloudAddress = createCloudAddressStore({
  read: () => SecureStore.getItem(ADDRESS_KEY, options()),
  write: (json) => SecureStore.setItem(ADDRESS_KEY, json, options()),
  readOlderTokens: () => SecureStore.getItem(MANAGED_RELAY_TOKEN_CACHE_KEY),
});

/** The cloud a link named. The account view asks the person about it; nothing connects before. */
export const offeredCloudAddressAtom = Atom.make<string | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("mobile:offered-cloud-address"),
);

/** Drops a session whose cloud may be unknown, so the next cloud never receives it. */
export const clearStoredSession = () =>
  Promise.all(
    ["cabricode_cookie", "cabricode_session_data"].map((key) => SecureStore.deleteItemAsync(key)),
  );
