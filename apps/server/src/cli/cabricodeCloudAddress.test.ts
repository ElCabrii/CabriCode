import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import type { ManagedPolicyLimits } from "@t3tools/contracts/managedPolicy";
import * as NetService from "@t3tools/shared/Net";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as GlobalFlag from "effect/cli/GlobalFlag";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as TestConsole from "effect/testing/TestConsole";

import { hostedAppUrlConfig } from "../cloud/publicConfig.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import { chooseCloudAddress, currentCloudAddress } from "./cabricodeCloudAddress.ts";
import { runCloudCommand } from "./connect.ts";

const CLOUDS: Record<string, string> = {
  "https://code.example.com/health": "https://app.example.com",
  "https://other.example.com/health": "https://other.example.com",
};
const fetchCloud = ((input: string) => {
  const webOrigin = CLOUDS[input];
  return Promise.resolve(
    webOrigin === undefined
      ? new Response("<html></html>")
      : Response.json({ ok: true, service: "relay", cabricode: { webOrigin } }),
  );
}) as unknown as typeof fetch;

/** One `cabricode connect` on the machine whose state is in `baseDir`. */
const connect = Effect.fn("test.connect")(function* (
  baseDir: string,
  cloud?: string,
  options?: { readonly env?: Record<string, string>; readonly limits?: ManagedPolicyLimits },
) {
  const policy = yield* ManagedPolicy.fromDocument("/policy.json", {
    schemaVersion: 1,
    organization: "Example Corp",
    ...(options?.limits && { limits: options.limits }),
  });
  return yield* runCloudCommand(
    { baseDir: Option.some(baseDir) },
    Effect.gen(function* () {
      const chosen = yield* chooseCloudAddress({
        cloud: Option.fromUndefinedOr(cloud),
        interactive: false,
      }).pipe(Effect.provideService(ManagedPolicy.ManagedPolicy, policy), Effect.exit);
      return {
        refused: Exit.isFailure(chosen)
          ? String(Exit.findErrorOption(chosen).pipe(Option.getOrUndefined))
          : null,
        relayUrl: yield* currentCloudAddress,
        webApp: yield* hostedAppUrlConfig.pipe(Effect.option, Effect.map(Option.getOrUndefined)),
      };
    }),
  ).pipe(
    Effect.provideService(GlobalFlag.LogLevel, Option.none()),
    Effect.provide(
      Layer.mergeAll(
        ConfigProvider.layer(ConfigProvider.fromEnv({ env: options?.env ?? {} })),
        Layer.fresh(TestConsole.layer),
        FetchHttpClient.layer,
        Layer.succeed(FetchHttpClient.Fetch, fetchCloud),
      ),
    ),
  );
});

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NetService.layer))(
  "the cloud address of a build that carries none",
  (it) => {
    const home = Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      return yield* fs.makeTempDirectoryScoped({ prefix: "cabricode-cloud-address-" });
    });
    const writeSecret = Effect.fn("test.writeSecret")(function* (
      baseDir: string,
      name: string,
      value: string,
    ) {
      const fs = yield* FileSystem.FileSystem;
      yield* fs.makeDirectory(`${baseDir}/userdata/secrets`, { recursive: true });
      yield* fs.writeFileString(`${baseDir}/userdata/secrets/${name}.bin`, value);
    });

    it.effect("is asked for, checked, saved and then used by later commands", () =>
      Effect.gen(function* () {
        const baseDir = yield* home;
        expect((yield* connect(baseDir)).refused).toContain("--cloud");
        expect((yield* connect(baseDir, "http://code.example.com")).refused).toContain("https");
        const notCloud = yield* connect(baseDir, "www.example.com");
        expect(notCloud.refused).toContain("not a CabriCode Cloud");
        expect(notCloud.relayUrl).toBeUndefined();

        const known = {
          refused: null,
          relayUrl: "https://code.example.com",
          webApp: "https://app.example.com",
        };
        expect(yield* connect(baseDir, "code.example.com")).toEqual(known);
        expect(yield* connect(baseDir)).toEqual(known);
      }),
    );

    it.effect("changes only after this machine signed out of the old cloud", () =>
      Effect.gen(function* () {
        const baseDir = yield* home;
        yield* connect(baseDir, "code.example.com");
        yield* writeSecret(baseDir, "cloud-cli-oauth-token", "{}");
        const signedIn = yield* connect(baseDir, "other.example.com");
        expect(signedIn.refused).toContain("cabricode connect logout");
        expect(signedIn.relayUrl).toBe("https://code.example.com");

        const fs = yield* FileSystem.FileSystem;
        yield* fs.remove(`${baseDir}/userdata/secrets/cloud-cli-oauth-token.bin`);
        expect((yield* connect(baseDir, "other.example.com")).relayUrl).toBe(
          "https://other.example.com",
        );
      }),
    );

    it.effect("never gets a sign-in whose cloud is unknown, and keeps to the one it names", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const token = { accessToken: "a", refreshToken: "of-the-old-cloud", expiresAtEpochMs: 0 };
        // Signed in with the address in the environment or the build, then neither names it.
        const unknown = yield* home;
        yield* writeSecret(unknown, "cloud-cli-oauth-token", JSON.stringify(token));
        expect((yield* connect(unknown, "other.example.com")).relayUrl).toBe(
          "https://other.example.com",
        );
        expect(yield* fs.exists(`${unknown}/userdata/secrets/cloud-cli-oauth-token.bin`)).toBe(
          false,
        );

        const named = yield* home;
        yield* writeSecret(
          named,
          "cloud-cli-oauth-token",
          JSON.stringify({ ...token, relayUrl: "https://code.example.com" }),
        );
        expect((yield* connect(named)).relayUrl).toBe("https://code.example.com");
        expect((yield* connect(named, "other.example.com")).refused).toContain("connect logout");
      }),
    );

    it.effect("gives way to T3CODE_RELAY_URL, and never lends it the saved web app", () =>
      Effect.gen(function* () {
        const baseDir = yield* home;
        yield* connect(baseDir, "code.example.com");
        const env = { T3CODE_RELAY_URL: "https://env.example.com" };
        expect(yield* connect(baseDir, undefined, { env })).toEqual({
          refused: null,
          relayUrl: "https://env.example.com",
          webApp: "https://env.example.com",
        });
        expect((yield* connect(baseDir, "code.example.com", { env })).refused).toContain(
          "T3CODE_RELAY_URL",
        );
      }),
    );

    it.effect("is the linked cloud on a machine an older build linked", () =>
      Effect.gen(function* () {
        const baseDir = yield* home;
        yield* writeSecret(baseDir, "cloud-relay-url", "https://code.example.com");
        expect((yield* connect(baseDir)).relayUrl).toBe("https://code.example.com");
      }),
    );

    it.effect("is the policy's, whatever else is named", () =>
      Effect.gen(function* () {
        const baseDir = yield* home;
        const limits = { connectAddress: "https://code.example.com" };
        expect((yield* connect(baseDir, "other.example.com", { limits })).refused).toContain(
          "Example Corp's policy",
        );
        expect((yield* connect(baseDir, undefined, { limits })).relayUrl).toBe(
          "https://code.example.com",
        );
        const env = { T3CODE_RELAY_URL: "https://other.example.com" };
        expect((yield* connect(yield* home, undefined, { limits, env })).refused).toContain(
          "T3CODE_RELAY_URL",
        );
      }),
    );
  },
);
