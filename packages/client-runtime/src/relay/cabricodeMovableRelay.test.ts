import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { RelayEnvironmentStatusScope } from "@t3tools/contracts/relay";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as RpcHttp from "../rpc/http.ts";
import * as MovableRelay from "./cabricodeMovableRelay.ts";
import * as ManagedRelay from "./managedRelay.ts";

const unsigned = (value: unknown) => btoa(JSON.stringify(value)).replaceAll("=", "");
const clerkToken = `${unsigned({ alg: "RS256" })}.${unsigned({ sub: "user-1" })}.c2ln`;

it.effect("follows the address, and never gives one cloud the other's tokens", () => {
  let relayUrl = "";
  const requests: Array<string> = [];
  const fetchFn = (async (input, init) => {
    const url = new URL(String(input));
    requests.push(
      `${url.host} ${url.pathname.split("/").at(-1)} ${new Headers(init?.headers).get("authorization") ?? "-"}`,
    );
    return url.pathname.endsWith("/v1/client/dpop-token")
      ? Response.json({
          access_token: `token-of-${url.host}`,
          issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
          token_type: "DPoP",
          expires_in: 1_800,
          scope: RelayEnvironmentStatusScope,
        })
      : Response.json({
          environmentId: "env-1",
          endpoint: {
            httpBaseUrl: "https://desktop.example.test/",
            wsBaseUrl: "wss://desktop.example.test/ws",
            providerKind: "cloudflare_tunnel",
          },
          status: "online",
          checkedAt: "2026-09-04T00:00:00.000Z",
        });
  }) satisfies typeof globalThis.fetch;
  const layerSigner = Layer.succeed(
    ManagedRelay.ManagedRelayDpopSigner,
    ManagedRelay.ManagedRelayDpopSigner.of({
      thumbprint: Effect.succeed("client-thumbprint"),
      createProof: (input) => Effect.succeed(`proof:${input.url}`),
    }),
  );

  return Effect.gen(function* () {
    const client = yield* ManagedRelay.ManagedRelayClient;
    const status = client.getEnvironmentStatus({
      clerkToken,
      scopes: [RelayEnvironmentStatusScope],
      environmentId: EnvironmentId.make("env-1"),
    });
    expect((yield* Effect.flip(status))._tag).toBe("ManagedRelayUrlInvalidError");
    expect(requests).toEqual([]);

    relayUrl = "https://one.example";
    yield* status;
    yield* status;
    relayUrl = "https://two.example";
    yield* status;

    expect(client.relayUrl).toBe("https://two.example");
    expect(requests).toEqual([
      "one.example dpop-token -",
      "one.example status DPoP token-of-one.example",
      "one.example status DPoP token-of-one.example",
      "two.example dpop-token -",
      "two.example status DPoP token-of-two.example",
    ]);
  }).pipe(
    Effect.provide(
      MovableRelay.layer({ relayUrl: () => relayUrl, clientId: "t3-mobile" }).pipe(
        Layer.provide(layerSigner),
        Layer.provide(RpcHttp.layerRemoteHttpClient(fetchFn)),
      ),
    ),
  );
});
