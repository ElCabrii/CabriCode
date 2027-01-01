/** The relay client of an app that can change its cloud without restarting. */
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import {
  make as makeManagedRelayClient,
  ManagedRelayClient,
  type ManagedRelayClientLayerOptions,
} from "./managedRelay.ts";

interface MovableRelayOptions extends Omit<ManagedRelayClientLayerOptions, "relayUrl"> {
  /** Read for every request. */
  readonly relayUrl: () => string;
}

/**
 * Each address gets a client of its own, so tokens and requests that started against one cloud
 * never reach the next.
 */
const make = Effect.fn("MovableRelayClient.make")(function* (options: MovableRelayOptions) {
  const { relayUrl, ...rest } = options;
  const build = (url: string) => makeManagedRelayClient({ ...rest, relayUrl: url });
  const context = yield* Effect.context<Effect.Services<ReturnType<typeof build>>>();
  const firstUrl = relayUrl();
  let current = { url: firstUrl, client: yield* build(firstUrl) };

  const client = Effect.suspend(() => {
    const url = relayUrl();
    if (url === current.url) return Effect.succeed(current.client);
    return build(url).pipe(
      Effect.provideContext(context),
      Effect.map((next) => {
        // Another request may have built it meanwhile.
        if (current.url !== url) current = { url, client: next };
        return current.client;
      }),
    );
  });
  type Client = Context.Service.Shape<typeof ManagedRelayClient>;
  const call =
    <Input, A, E>(method: (client: Client) => (input: Input) => Effect.Effect<A, E>) =>
    (input: Input) =>
      Effect.flatMap(client, (target) => method(target)(input));

  return ManagedRelayClient.of({
    get relayUrl() {
      return relayUrl();
    },
    listEnvironments: call((target) => target.listEnvironments),
    listDevices: call((target) => target.listDevices),
    createEnvironmentLinkChallenge: call((target) => target.createEnvironmentLinkChallenge),
    linkEnvironment: call((target) => target.linkEnvironment),
    unlinkEnvironment: call((target) => target.unlinkEnvironment),
    getT3ChatLink: call((target) => target.getT3ChatLink),
    listHostRequests: call((target) => target.listHostRequests),
    approveHostRequest: call((target) => target.approveHostRequest),
    rejectHostRequest: call((target) => target.rejectHostRequest),
    createT3ChatLinkRequest: call((target) => target.createT3ChatLinkRequest),
    unlinkT3Chat: call((target) => target.unlinkT3Chat),
    getEnvironmentStatus: call((target) => target.getEnvironmentStatus),
    connectEnvironment: call((target) => target.connectEnvironment),
    registerDevice: call((target) => target.registerDevice),
    unregisterDevice: call((target) => target.unregisterDevice),
    registerLiveActivity: call((target) => target.registerLiveActivity),
    getAgentActivitySnapshot: call((target) => target.getAgentActivitySnapshot),
    resetTokenCache: Effect.flatMap(client, (target) => target.resetTokenCache),
  });
});

export const layer = (options: MovableRelayOptions) =>
  Layer.effect(ManagedRelayClient, make(options));
