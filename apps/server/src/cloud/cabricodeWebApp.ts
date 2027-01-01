/**
 * Keeps `hostedAppUrl()` on the web app of the cloud this machine is linked to, which thread links
 * and the approval of outside agents name. A link can change while the server runs, and the address
 * in the environment is only the one the desktop app knew when it started this server.
 *
 * @module cabricodeWebApp
 */
import { checkCloudAddress, type CloudAddress } from "@t3tools/shared/cabricodeCloudAddress";
import { configureHostedAppUrl } from "@t3tools/shared/connectAuth";
import { normalizeSecureRelayUrl } from "@t3tools/shared/relayUrl";
import * as Config from "effect/Config";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { RELAY_URL_SECRET } from "./config.ts";
import { hostedAppUrlConfig } from "./publicConfig.ts";

const LINKED_WEB_APP_SECRET = "cabricode-linked-web-app";
const LinkedWebApp = Schema.fromJsonString(
  Schema.Struct({ relayUrl: Schema.String, hostedAppUrl: Schema.String }),
);
const decodeLinkedWebApp = Schema.decodeUnknownOption(LinkedWebApp);
const encodeLinkedWebApp = Schema.encodeEffect(LinkedWebApp);

export class CabriCodeWebApp extends Context.Service<
  CabriCodeWebApp,
  {
    /** Run after the link changed. It never waits for the cloud. */
    readonly refresh: Effect.Effect<void>;
  }
>()("t3/cloud/cabricodeWebApp") {}

const make = Effect.gen(function* () {
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const fetchImpl = yield* FetchHttpClient.Fetch;
  const scope = yield* Effect.scope;
  const configured = hostedAppUrlConfig.pipe(
    Config.option,
    Effect.map(Option.getOrUndefined),
    Effect.orElseSucceed(() => undefined),
    Effect.provideService(ConfigProvider.ConfigProvider, yield* ConfigProvider.ConfigProvider),
  );
  const text = (name: string) =>
    secrets
      .get(name)
      .pipe(
        Effect.map((value) =>
          Option.isSome(value) ? new TextDecoder().decode(value.value) : undefined,
        ),
      );
  const linkedCloud = Effect.map(text(RELAY_URL_SECRET), (url) =>
    normalizeSecureRelayUrl(url ?? ""),
  );

  const save = Effect.fn("cabricodeWebApp.save")(function* (address: CloudAddress) {
    const encoded = yield* encodeLinkedWebApp(address).pipe(Effect.orDie);
    yield* secrets.set(LINKED_WEB_APP_SECRET, new TextEncoder().encode(encoded));
  });

  const ask = Effect.fn("cabricodeWebApp.ask")(
    function* (relayUrl: string) {
      const found = yield* Effect.promise(() => checkCloudAddress(relayUrl, fetchImpl)).pipe(
        Effect.repeat({
          while: ({ status }) => status === "unreachable",
          schedule: Schedule.exponential("2 seconds"),
          times: 6,
        }),
      );
      // The link changed meanwhile, and its own refresh asks the new cloud.
      if ((yield* linkedCloud) !== relayUrl) return;
      if (found.status === "ok") {
        configureHostedAppUrl(found.hostedAppUrl);
        yield* save({ relayUrl, hostedAppUrl: found.hostedAppUrl });
      } else if (found.status === "not-cloud") {
        // Too old to say, or a development cloud whose web app has no https address.
        configureHostedAppUrl((yield* configured) ?? relayUrl);
      }
    },
    Effect.catch((cause) => Effect.logWarning("Could not save the cloud's web app", { cause })),
  );

  const refresh = Effect.gen(function* () {
    const relayUrl = yield* linkedCloud;
    if (relayUrl === null) return configureHostedAppUrl(yield* configured);
    const known = Option.getOrUndefined(decodeLinkedWebApp(yield* text(LINKED_WEB_APP_SECRET)));
    // A cloud without a web app address of its own serves it from the same origin.
    configureHostedAppUrl(known?.relayUrl === relayUrl ? known.hostedAppUrl : relayUrl);
    yield* ask(relayUrl).pipe(Effect.forkIn(scope));
  }).pipe(
    Effect.catch((cause) => Effect.logWarning("Could not read the cloud's web app", { cause })),
    Effect.withSpan("cabricodeWebApp.refresh"),
  );

  yield* refresh;
  return CabriCodeWebApp.of({ refresh });
});

export const layer = Layer.effect(CabriCodeWebApp, make);
