import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { RelayWebClientId } from "@t3tools/contracts/relay";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { mSource } from "gt-i18n";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as HttpClient from "effect/http/HttpClient";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { afterEach, vi } from "vite-plus/test";
import {
  AVAILABLE_CONNECTION_STATE,
  type PreparedConnection,
  BearerConnectionTarget,
  PrimaryConnectionTarget,
  EnvironmentSupervisor,
} from "./connection/index.ts";
import { type RpcSession } from "./rpc/index.ts";
import { EnvironmentRegistry } from "./connection/index.ts";
import { ManagedRelay } from "./relay/index.ts";
import { layerRemoteHttpClient } from "./rpc/index.ts";

import {
  createCloudLinkCommands,
  readCloudLinkState,
  unlinkEnvironmentFromCloud,
} from "./cloudLink.ts";

const TARGET = {
  environmentId: "environment-1",
  label: "Desktop",
  httpBaseUrl: "http://127.0.0.1:3000",
  wsBaseUrl: "ws://127.0.0.1:3000",
};

const SAVED_SERVICE_TARGET = {
  environmentId: "saved-service",
  label: "Service",
  httpBaseUrl: "http://127.0.0.1:3773",
  wsBaseUrl: "ws://127.0.0.1:3773",
};

const createProof = vi.fn(() => Effect.succeed("dpop-proof"));
const layerDpopSigner = Layer.succeed(
  ManagedRelay.ManagedRelayDpopSigner,
  ManagedRelay.ManagedRelayDpopSigner.of({
    thumbprint: Effect.succeed("thumbprint"),
    createProof,
  }),
);

function layerRelay() {
  const layerHttp = layerRemoteHttpClient(globalThis.fetch);
  return Layer.mergeAll(
    layerHttp,
    ManagedRelay.layer({
      relayUrl: "https://relay.example.test",
      clientId: RelayWebClientId,
    }).pipe(Layer.provideMerge(layerDpopSigner), Layer.provide(layerHttp)),
  );
}

function layerRegistry() {
  return Layer.effect(
    EnvironmentRegistry.EnvironmentRegistry,
    Effect.gen(function* () {
      const client = {} as unknown as RpcSession["client"];
      const session: RpcSession = {
        client,
        initialConfig: Effect.never,
        subscribeServerConfig: (input = {}) => client.subscribeServerConfig(input),
        ready: Effect.void,
        probe: Effect.void,
        socketOpened: Effect.void,
        inboundFrames: Effect.succeed(0),
        awaitingReply: Effect.succeed(false),
        closed: Effect.never,
      };
      const makeSupervisor = Effect.fn(function* (prepared: Option.Option<PreparedConnection>) {
        return EnvironmentSupervisor.EnvironmentSupervisor.of({
          target: new PrimaryConnectionTarget({
            environmentId: EnvironmentId.make(TARGET.environmentId),
            label: TARGET.label,
            httpBaseUrl: TARGET.httpBaseUrl,
            wsBaseUrl: TARGET.wsBaseUrl,
          }),
          state: yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE),
          session: yield* SubscriptionRef.make(Option.some(session)),
          prepared: yield* SubscriptionRef.make(prepared),
          connect: Effect.void,
          disconnect: Effect.void,
          retryNow: Effect.void,
        } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
      });
      const supervisors = new Map([
        [
          TARGET.environmentId,
          yield* makeSupervisor(
            Option.some({
              environmentId: EnvironmentId.make(TARGET.environmentId),
              label: TARGET.label,
              httpBaseUrl: TARGET.httpBaseUrl,
              socketUrl: `${TARGET.wsBaseUrl}/ws`,
              httpAuthorization: { _tag: "Bearer", token: "desktop-bearer-token" },
              target: new PrimaryConnectionTarget({
                environmentId: EnvironmentId.make(TARGET.environmentId),
                label: TARGET.label,
                httpBaseUrl: TARGET.httpBaseUrl,
                wsBaseUrl: TARGET.wsBaseUrl,
              }),
            }),
          ),
        ],
        [
          SAVED_SERVICE_TARGET.environmentId,
          yield* makeSupervisor(
            Option.some({
              environmentId: EnvironmentId.make(SAVED_SERVICE_TARGET.environmentId),
              label: SAVED_SERVICE_TARGET.label,
              httpBaseUrl: SAVED_SERVICE_TARGET.httpBaseUrl,
              socketUrl: `${SAVED_SERVICE_TARGET.wsBaseUrl}/ws`,
              httpAuthorization: { _tag: "Bearer", token: "saved-service-token" },
              target: new BearerConnectionTarget({
                environmentId: EnvironmentId.make(SAVED_SERVICE_TARGET.environmentId),
                label: SAVED_SERVICE_TARGET.label,
                connectionId: "saved-service-connection",
              }),
            }),
          ),
        ],
      ]);
      const supervisorFor = (environmentId: EnvironmentId) => supervisors.get(environmentId)!;
      const registry = {
        run: <A, E, R>(environmentId: EnvironmentId, effect: Effect.Effect<A, E, R>) =>
          Effect.provideService(
            effect,
            EnvironmentSupervisor.EnvironmentSupervisor,
            supervisorFor(environmentId),
          ),
        runStream: <A, E, R>(environmentId: EnvironmentId, stream: Stream.Stream<A, E, R>) =>
          Stream.provideService(
            stream,
            EnvironmentSupervisor.EnvironmentSupervisor,
            supervisorFor(environmentId),
          ),
      } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"];
      return EnvironmentRegistry.EnvironmentRegistry.of(registry);
    }),
  );
}

function layerServices() {
  return Layer.mergeAll(layerRelay(), layerRegistry());
}

function withServices<A, E>(
  effect: Effect.Effect<
    A,
    E,
    | HttpClient.HttpClient
    | ManagedRelay.ManagedRelayClient
    | EnvironmentRegistry.EnvironmentRegistry
  >,
) {
  return effect.pipe(Effect.provide(layerServices()));
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("readCloudLinkState", () => {
  it.effect("reads link state from the chosen environment with its own credentials", () =>
    Effect.gen(function* () {
      const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) =>
        Response.json({
          linked: true,
          cloudUserId: "user-1",
          relayUrl: "https://relay.example.test",
          relayIssuer: "https://relay.example.test",
          managedTunnelActive: true,
          publishAgentActivity: false,
        }),
      );
      vi.stubGlobal("fetch", fetchMock);

      for (const [target, token] of [
        [TARGET, "desktop-bearer-token"],
        [SAVED_SERVICE_TARGET, "saved-service-token"],
      ] as const) {
        fetchMock.mockClear();
        yield* withServices(
          readCloudLinkState({
            target: { environmentId: EnvironmentId.make(target.environmentId) },
          }),
        );

        const [input, init] = fetchMock.mock.calls[0]!;
        const request = new Request(input, init);
        expect(new URL(request.url).origin).toBe(target.httpBaseUrl);
        expect(request.credentials).not.toBe("include");
        expect(request.headers.get("authorization")).toBe(`Bearer ${token}`);
      }
    }),
  );
});

describe("an environment linked to another cloud", () => {
  const target = { environmentId: EnvironmentId.make(TARGET.environmentId) };
  const endpoint = {
    httpBaseUrl: "https://mac.relay.example.test",
    wsBaseUrl: "wss://mac.relay.example.test",
    providerKind: "cabricode_tunnel",
  };
  /** The environment and this client's cloud, with what they were asked to change. */
  const serve = () => {
    const world = {
      linkedTo: "https://old.example.test" as string | null,
      requested: [] as string[],
    };
    const answer = (pathname: string) =>
      ({
        "/api/connect/link-state": {
          linked: true,
          cloudUserId: "user-1",
          relayUrl: world.linkedTo,
          relayIssuer: world.linkedTo,
          managedTunnelActive: true,
          publishAgentActivity: true,
          tunnelHostname: "mac.old.example.test",
          linkableHere: true,
        },
        "/api/connect/link-proof": "proof",
        "/v1/client/environment-link-challenges": { challenge: "once", expiresAt: "later" },
        "/v1/client/environment-links": {
          ok: true,
          cloudUserId: "user-2",
          environmentId: TARGET.environmentId,
          endpoint,
          endpointRuntime: null,
          relayIssuer: "https://relay.example.test",
          environmentCredential: "credential",
          cloudMintPublicKey: "key",
        },
      })[pathname];
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      const { pathname } = new URL(request.url);
      if (request.method !== "GET") world.requested.push(`${request.method} ${pathname}`);
      return Response.json(
        answer(pathname) ?? { ok: true, endpointRuntimeStatus: { status: "disabled" } },
      );
    });
    return world;
  };

  it.effect("is not linked for a client of this one", () =>
    Effect.gen(function* () {
      const world = serve();
      expect(yield* withServices(readCloudLinkState({ target }))).toEqual({
        linked: false,
        cloudUserId: null,
        relayUrl: null,
        relayIssuer: null,
        managedTunnelActive: false,
        publishAgentActivity: false,
        linkableHere: true,
      });
      // The same cloud, and an older server that doesn't say which one it is.
      for (const linkedTo of ["https://relay.example.test/", null]) {
        world.linkedTo = linkedTo;
        expect(yield* withServices(readCloudLinkState({ target }))).toMatchObject({
          linked: true,
          managedTunnelActive: true,
        });
      }
    }),
  );

  it.effect("drops that link, and only that one, before it takes the new one", () =>
    Effect.gen(function* () {
      const registry = AtomRegistry.make();
      yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
      const world = serve();
      const { link: command } = createCloudLinkCommands(
        Atom.runtime(layerServices()),
        "test",
        Effect.succeed({
          relayUrl: "https://relay.example.test",
          m: mSource,
          prepareTunnel: () => Effect.void,
        }),
      );
      const link = Effect.fn(function* (linkedTo: string | null) {
        Object.assign(world, { linkedTo, requested: [] });
        yield* command.run(registry, { target, clerkToken: "clerk-token" });
        return world.requested;
      });
      const linking = [
        "POST /v1/client/environment-link-challenges",
        "POST /api/connect/link-proof",
        "POST /v1/client/environment-links",
      ];
      // No request asks this cloud to remove the environment it just took in.
      expect(yield* link("https://old.example.test")).toEqual([
        ...linking,
        "POST /api/connect/unlink",
        "POST /api/connect/relay-config",
      ]);
      for (const linkedTo of ["https://relay.example.test", null]) {
        expect(yield* link(linkedTo)).toEqual([...linking, "POST /api/connect/relay-config"]);
      }
    }),
  );
});

describe("unlinkEnvironmentFromCloud", () => {
  const unlink = (input: { readonly throughTunnel?: boolean }) =>
    withServices(
      unlinkEnvironmentFromCloud(
        { relayUrl: "https://relay.example.test", m: mSource, prepareTunnel: () => Effect.void },
        {
          target: { environmentId: EnvironmentId.make(TARGET.environmentId) },
          clerkToken: "clerk-token",
          ...input,
        },
      ),
    );

  it.effect(
    "removes the link from CabriCode Cloud when the tunnel closes before it can answer",
    () =>
      Effect.gen(function* () {
        const requested: string[] = [];
        vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
          const { origin } = new URL(new Request(input, init).url);
          requested.push(origin);
          return origin === TARGET.httpBaseUrl
            ? new Response("The tunnel is gone", { status: 530 })
            : Response.json({ ok: true });
        });

        yield* unlink({ throughTunnel: true });
        expect(requested).toEqual([TARGET.httpBaseUrl, "https://relay.example.test"]);

        requested.length = 0;
        yield* Effect.flip(unlink({}));
        expect(requested).toEqual([TARGET.httpBaseUrl]);
      }),
  );
});
