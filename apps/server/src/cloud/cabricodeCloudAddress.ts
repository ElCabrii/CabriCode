/**
 * The cloud address a person entered on this machine, for builds that carry none. It answers the
 * `T3CODE_RELAY_URL` lookups every cloud module already makes, after the environment and before
 * the address built in.
 *
 * @module cabricodeCloudAddress
 */
import type { CloudAddress } from "@t3tools/shared/cabricodeCloudAddress";
import { normalizeSecureRelayUrl } from "@t3tools/shared/relayUrl";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { CLOUD_CLI_OAUTH_TOKEN_SECRET, RELAY_URL_SECRET } from "./config.ts";

export const CLOUD_ADDRESS_SECRET = "cabricode-cloud-address";

const SavedAddress = Schema.fromJsonString(
  Schema.Struct({ relayUrl: Schema.String, hostedAppUrl: Schema.String }),
);
const decodeSavedAddress = Schema.decodeUnknownOption(SavedAddress);
const encodeSavedAddress = Schema.encodeEffect(SavedAddress);
const decodeSignInCloud = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ relayUrl: Schema.String })),
);

export class CabriCodeCloudAddress extends Context.Service<
  CabriCodeCloudAddress,
  {
    /** `T3CODE_RELAY_URL` names the cloud, so a saved address would change nothing. */
    readonly fixedByEnvironment: boolean;
    readonly save: (
      address: CloudAddress,
    ) => Effect.Effect<void, ServerSecretStore.SecretStoreError>;
  }
>()("t3/cloud/cabricodeCloudAddress") {}

const readSaved = Effect.fn("cabricodeCloudAddress.read")(
  function* (secrets: ServerSecretStore.ServerSecretStore["Service"]) {
    const text = (name: string) =>
      secrets
        .get(name)
        .pipe(
          Effect.map((value) =>
            Option.isSome(value) ? new TextDecoder().decode(value.value) : undefined,
          ),
        );
    const saved = Option.getOrUndefined(decodeSavedAddress(yield* text(CLOUD_ADDRESS_SECRET)));
    if (saved !== undefined) return saved;
    // A machine linked by an app, or by a build that had the address in it. Without a link, the cloud
    // its `cabricode` command is signed in to.
    const signedIn = decodeSignInCloud(yield* text(CLOUD_CLI_OAUTH_TOKEN_SECRET));
    const known =
      normalizeSecureRelayUrl((yield* text(RELAY_URL_SECRET)) ?? "") ??
      normalizeSecureRelayUrl(Option.getOrUndefined(signedIn)?.relayUrl ?? "");
    return known === null ? undefined : { relayUrl: known, hostedAppUrl: known };
  },
  Effect.catch((cause) =>
    Effect.logWarning("Could not read the saved CabriCode Cloud address", { cause }).pipe(
      Effect.as(undefined),
    ),
  ),
);

export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const secrets = yield* ServerSecretStore.ServerSecretStore;
    const environment = yield* ConfigProvider.ConfigProvider;
    const fixedByEnvironment = (yield* environment.load(["T3CODE_RELAY_URL"])) !== undefined;
    const entered = ConfigProvider.make((path) =>
      Effect.gen(function* () {
        const key = path.join(".");
        if (key !== "T3CODE_RELAY_URL" && key !== "T3CODE_HOSTED_APP_URL") return undefined;
        // The saved web app belongs to the saved cloud, not to one the environment names. Read each
        // time, because a link or a command changes it while a server runs.
        const address = fixedByEnvironment ? undefined : yield* readSaved(secrets);
        if (!address) return undefined;
        return ConfigProvider.makeValue(
          key === "T3CODE_RELAY_URL" ? address.relayUrl : address.hostedAppUrl,
        );
      }),
    );
    return Layer.merge(
      ConfigProvider.layer(ConfigProvider.orElse(environment, entered)),
      Layer.succeed(CabriCodeCloudAddress, {
        fixedByEnvironment,
        save: Effect.fn("cabricodeCloudAddress.save")(function* (address) {
          const encoded = yield* encodeSavedAddress(address).pipe(Effect.orDie);
          yield* secrets.set(CLOUD_ADDRESS_SECRET, new TextEncoder().encode(encoded));
        }),
      }),
    );
  }),
);
