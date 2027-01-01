import { expect, it } from "@effect/vitest";
import { configureHostedAppUrl, hostedAppUrl } from "@t3tools/shared/connectAuth";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import { afterEach } from "vite-plus/test";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as CabriCodeWebApp from "./cabricodeWebApp.ts";

afterEach(() => configureHostedAppUrl(undefined));

const WEB_APPS: Record<string, string> = {
  "https://first.example.com/health": "https://app.first.example.com",
  "https://second.example.com/health": "https://app.second.example.com",
};

it.live("follows the link while the server runs, whatever the environment named", () =>
  Effect.gen(function* () {
    const secrets = new Map<string, Uint8Array>();
    const link = (url: string) => secrets.set("cloud-relay-url", new TextEncoder().encode(url));
    const learned = yield* Queue.unbounded<string>();
    const start = Layer.build(CabriCodeWebApp.layer).pipe(
      Effect.flatMap((context) =>
        CabriCodeWebApp.CabriCodeWebApp.pipe(Effect.provideContext(context)),
      ),
      Effect.provide(
        Layer.mergeAll(
          ConfigProvider.layer(
            ConfigProvider.fromEnv({ env: { T3CODE_HOSTED_APP_URL: "https://at-launch.example" } }),
          ),
          Layer.succeed(ServerSecretStore.ServerSecretStore, {
            get: (name: string) => Effect.sync(() => Option.fromUndefinedOr(secrets.get(name))),
            set: (name: string, value: Uint8Array) =>
              Effect.suspend(() => {
                secrets.set(name, value);
                return Queue.offer(learned, name);
              }).pipe(Effect.asVoid),
          } as unknown as ServerSecretStore.ServerSecretStore["Service"]),
          Layer.succeed(FetchHttpClient.Fetch, ((url: string) =>
            Promise.resolve(
              Response.json({ cabricode: { webOrigin: WEB_APPS[url] } }),
            )) as unknown as typeof fetch),
        ),
      ),
    );

    const server = yield* start;
    expect(hostedAppUrl()).toBe("https://at-launch.example");

    for (const cloud of ["first", "second"]) {
      link(`https://${cloud}.example.com`);
      yield* server.refresh;
      // Before the cloud answers, the other cloud's web app is already gone.
      expect(hostedAppUrl()).toBe(`https://${cloud}.example.com`);
      yield* Queue.take(learned);
      expect(hostedAppUrl()).toBe(`https://app.${cloud}.example.com`);
    }

    // The next start knows it without an answer.
    configureHostedAppUrl(undefined);
    const restarted = yield* start;
    expect(hostedAppUrl()).toBe("https://app.second.example.com");

    secrets.delete("cloud-relay-url");
    yield* restarted.refresh;
    expect(hostedAppUrl()).toBe("https://at-launch.example");
  }).pipe(Effect.scoped),
);
