import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { managedRelaySessionAtom } from "../relay/managedRelayState.ts";
import {
  createNotificationAtoms,
  notificationSwitches,
  reachesPhoneBuild,
} from "./cabricodeNotifications.ts";

const settingsWith = (email: boolean) => ({
  webPushPublicKey: "key",
  apnsBundleIds: ["com.acme.code"],
  fcmPackageNames: [],
  emailEnabled: true,
  preferences: [
    { type: "from-a-newer-cloud", push: true, email: true },
    { type: "invitation", push: null, email: true },
    { type: "handoff", push: true, email },
  ],
});

it("offers what the channel carries and this app can name, in one order", () => {
  const shown = (channel: "push" | "email") =>
    notificationSwitches(settingsWith(false), channel).map(({ type, enabled }) => [type, enabled]);
  expect(shown("push")).toEqual([["handoff", true]]);
  expect(shown("email")).toEqual([
    ["handoff", false],
    ["invitation", true],
  ]);
});

it("offers push to the builds the cloud has a key for alone", () => {
  const settings = settingsWith(true);
  expect(reachesPhoneBuild(settings, { platform: "ios", id: "com.acme.code" })).toBe(true);
  expect(reachesPhoneBuild(settings, { platform: "ios", id: "com.acme.code.dev" })).toBe(false);
  expect(reachesPhoneBuild(settings, { platform: "android", id: "com.acme.code" })).toBe(false);
});

it.effect("shows a change at once, and reads nothing of another account from it", () =>
  Effect.gen(function* () {
    const asked: Array<string> = [];
    const client = HttpClient.make((request) =>
      Effect.sync(() => {
        asked.push(`${request.method} ${request.headers.authorization}`);
        return HttpClientResponse.fromWeb(
          request,
          Response.json(settingsWith(request.method === "PUT")),
        );
      }),
    );
    const atoms = createNotificationAtoms(
      Atom.runtime(Layer.succeed(HttpClient.HttpClient, client)),
      { label: "test", relayUrl: () => "https://cloud.example.com" },
    );
    const registry = AtomRegistry.make();
    yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
    const signIn = (name: string) =>
      registry.set(managedRelaySessionAtom, {
        accountId: name,
        readClerkToken: () => Effect.succeed(name),
        signIn: Effect.succeedNone,
      });
    const email = AtomRegistry.getResult(registry, atoms.settingsAtom, {
      suspendOnWaiting: true,
    }).pipe(Effect.map(({ preferences }) => preferences.at(-1)?.email));

    signIn("ada");
    registry.mount(atoms.settingsAtom);
    expect(yield* email).toBe(false);
    yield* atoms.setPreference.run(registry, { type: "handoff", channel: "email", enabled: true });
    expect(yield* email).toBe(true);
    signIn("ben");
    expect(yield* email).toBe(false);
    expect(asked).toEqual(["GET Bearer ada", "PUT Bearer ada", "GET Bearer ben"]);
  }),
);
