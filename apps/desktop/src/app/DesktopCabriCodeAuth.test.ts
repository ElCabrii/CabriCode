// oxlint-disable effecttsgo/node-builtin-import -- Checks the PKCE challenge the way the cloud does.
import * as NodeCrypto from "node:crypto";

import * as NodeServices from "@effect/platform-node/NodeServices";
import type { ManagedPolicyDocument } from "@t3tools/contracts/managedPolicy";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import type * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as DesktopBackendPool from "../backend/DesktopBackendPool.ts";
import * as DesktopLocalEnvironmentAuth from "../backend/DesktopLocalEnvironmentAuth.ts";
import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronDialog from "../electron/ElectronDialog.ts";
import * as ElectronShell from "../electron/ElectronShell.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as DesktopCabriCodeAuth from "./DesktopCabriCodeAuth.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import * as DesktopManagedPolicy from "./DesktopManagedPolicy.ts";

const user = { id: "user-1", name: "Ada", email: "ada@example.com" };
const mainWindow = { id: 1 };

/** Two clouds, one of which serves its web app elsewhere. */
const answerHealth = (url: string) => {
  const webOrigin = {
    "https://cloud.example.com/health": "https://app.example.com",
    "https://new.example.com/health": "https://web.new.example.com",
  }[url];
  return webOrigin === undefined
    ? new Response("<html></html>")
    : Response.json({ ok: true, service: "relay", cabricode: { webOrigin } });
};

const memoryKeychain = (value?: string, failure?: Error) => {
  const store = { value };
  const run = async <A>(use: () => A) => {
    if (failure) throw failure;
    return use();
  };
  return {
    store,
    list: async (): Promise<readonly string[]> => [],
    open: async (_account: string) => ({
      getPassword: () => run(() => store.value),
      setPassword: (next: string) => run(() => void (store.value = next)),
      deleteCredential: () =>
        run(() => {
          store.value = undefined;
          return true;
        }),
    }),
  };
};

const setup = (
  respond: (request: HttpClientRequest.HttpClientRequest) => Response,
  keychain = memoryKeychain(),
  platform: NodeJS.Platform = "darwin",
  options: {
    /** Starts from what this folder holds, as the app does. */
    readonly stateDir?: string;
    readonly policy?: ManagedPolicyDocument;
    readonly confirm?: boolean;
    readonly onReload?: () => void;
    /** Runs the local server, which answers through `respond` too. */
    readonly serverRuns?: boolean;
  } = {},
) => {
  const requests: HttpClientRequest.HttpClientRequest[] = [];
  const opened: URL[] = [];
  const dialogs: string[] = [];
  const sent: string[] = [];
  const auth = (
    options.stateDir === undefined
      ? DesktopCabriCodeAuth.make(
          { config: { relayUrl: "https://cloud.example.com", appUrl: "https://app.example.com" } },
          keychain.open,
        )
      : Effect.flatMap(DesktopCabriCodeAuth.resolveConfig, (config) =>
          DesktopCabriCodeAuth.make(config, keychain.open, keychain.list),
        )
  ).pipe(
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        DesktopManagedPolicy.layerTest(options.policy),
        Layer.succeed(FetchHttpClient.Fetch, ((url: string) =>
          Promise.resolve(answerHealth(url))) as unknown as typeof fetch),
        Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
          isDevelopment: false,
          platform,
          stateDir: options.stateDir ?? "/nonexistent",
        } as DesktopEnvironment.DesktopEnvironment["Service"]),
        Layer.succeed(ElectronApp.ElectronApp, {
          whenReady: Effect.void,
        } as unknown as ElectronApp.ElectronApp["Service"]),
        Layer.succeed(ElectronDialog.ElectronDialog, {
          showErrorBox: (title: string) => Effect.sync(() => void dialogs.push(title)),
          showMessageBox: ({ message }: { message: string }) =>
            Effect.sync(() => {
              dialogs.push(message);
              return { response: options.confirm ? 0 : 1, checkboxChecked: false };
            }),
        } as unknown as ElectronDialog.ElectronDialog["Service"]),
        Layer.succeed(ElectronShell.ElectronShell, {
          openExternal: (url: unknown) =>
            Effect.sync(() => {
              opened.push(new URL(String(url)));
              return true;
            }),
        } as ElectronShell.ElectronShell["Service"]),
        Layer.succeed(ElectronWindow.ElectronWindow, {
          currentMainOrFirst: Effect.succeedSome(mainWindow),
          main: Effect.succeedSome({
            isDestroyed: () => false,
            webContents: {
              reload: () => {
                sent.push("reload");
                options.onReload?.();
              },
            },
          }),
          reveal: () => Effect.sync(() => void sent.push("reveal")),
          sendAll: (channel: string) => Effect.sync(() => void sent.push(channel)),
        } as unknown as ElectronWindow.ElectronWindow["Service"]),
        Layer.succeed(DesktopBackendPool.DesktopBackendPool, {
          primary: Effect.succeed({
            currentConfig: Effect.succeedSome({ httpBaseUrl: new URL("http://127.0.0.1:3773") }),
            snapshot: Effect.succeed({ ready: options.serverRuns === true }),
          }),
        } as unknown as DesktopBackendPool.DesktopBackendPool["Service"]),
        Layer.succeed(DesktopLocalEnvironmentAuth.DesktopLocalEnvironmentAuth, {
          getBearerToken: Effect.succeed("local-token"),
          forgetBearerToken: () => Effect.void,
        }),
        Layer.succeed(
          HttpClient.HttpClient,
          HttpClient.make((request) => {
            requests.push(request);
            return Effect.succeed(HttpClientResponse.fromWeb(request, respond(request)));
          }),
        ),
      ),
    ),
  );
  return { auth, requests, opened, dialogs, sent, stored: keychain.store };
};

const callbackToken = (state: string) =>
  Buffer.from(JSON.stringify({ identifier: "one-time-code", state })).toString("base64url");

const jsonBody = (request: HttpClientRequest.HttpClientRequest): Record<string, string> =>
  request.body._tag === "Uint8Array" ? JSON.parse(new TextDecoder().decode(request.body.body)) : {};

describe("DesktopCabriCodeAuth", () => {
  it.effect("signs in through the browser and keeps the session token in the keychain", () => {
    const { auth, requests, opened, sent, stored } = setup((request) =>
      request.url.endsWith("/electron/token")
        ? Response.json({ token: "session-token", user })
        : request.url.endsWith("/token")
          ? Response.json({ token: "short-lived-jwt" })
          : Response.json({ session: { token: "session-token" }, user }),
    );
    return Effect.gen(function* () {
      const cloudAuth = yield* auth;
      yield* cloudAuth.signIn;
      const page = opened[0]!;
      assert.strictEqual(page.origin + page.pathname, "https://app.example.com/sign-in");
      assert.strictEqual(page.searchParams.get("scheme"), "cabricode");

      yield* cloudAuth.receiveCallback({ token: callbackToken(page.searchParams.get("state")!) });
      const exchange = jsonBody(requests[0]!);
      assert.strictEqual(exchange.token, "one-time-code");
      assert.strictEqual(
        NodeCrypto.createHash("sha256").update(exchange.code_verifier!).digest("base64url"),
        page.searchParams.get("code_challenge"),
      );
      assert.strictEqual(stored.value, "session-token");
      assert.deepStrictEqual(sent, ["desktop:cloud-auth-session-changed", "reveal"]);

      // The renderer gets the profile and a JWT, never the session token.
      assert.deepStrictEqual(yield* cloudAuth.getSession, { user: { ...user, image: null } });
      assert.strictEqual(requests[1]!.headers.authorization, "Bearer session-token");
      assert.strictEqual(yield* cloudAuth.getJwt, "short-lived-jwt");

      yield* cloudAuth.signOut;
      assert.isUndefined(stored.value);
      assert.isNull(yield* cloudAuth.getSession);
    });
  });

  it.effect("rejects a callback this app did not start", () => {
    const { auth, requests, dialogs, stored } = setup(() => Response.json({ token: "attacker" }));
    return Effect.gen(function* () {
      const cloudAuth = yield* auth;
      yield* cloudAuth.receiveCallback({ token: callbackToken("unknown") });
      yield* cloudAuth.signIn;
      yield* cloudAuth.receiveCallback({ token: callbackToken("unknown") });
      yield* cloudAuth.receiveCallback({ token: "not a token" });
      assert.strictEqual(dialogs.length, 3);
      assert.strictEqual(requests.length, 0);
      assert.isUndefined(stored.value);
    });
  });

  it.effect("tells an unanswered read apart from a signed-out one", () => {
    let response = () => new Response(null, { status: 503 });
    const { auth } = setup(() => response(), memoryKeychain("session-token"));
    return Effect.gen(function* () {
      const cloudAuth = yield* auth;
      assert.strictEqual((yield* Effect.flip(cloudAuth.getSession)).operation, "get-session");
      assert.strictEqual((yield* Effect.flip(cloudAuth.getJwt)).operation, "get-jwt");
      response = () => new Response(null, { status: 401 });
      assert.isNull(yield* cloudAuth.getJwt);
      response = () => Response.json(null);
      assert.isNull(yield* cloudAuth.getSession);
    });
  });

  it.effect("signs in without a Linux keychain, but reports a keychain macOS cannot read", () => {
    const unavailable = memoryKeychain(undefined, new Error("No Secret Service provider found"));
    const respond = () => Response.json({ token: "session-token", session: {}, user });
    const linux = setup(respond, unavailable, "linux");
    const mac = setup(respond, unavailable, "darwin");
    return Effect.gen(function* () {
      const cloudAuth = yield* linux.auth;
      assert.isNull(yield* cloudAuth.getSession);
      yield* cloudAuth.signIn;
      yield* cloudAuth.receiveCallback({
        token: callbackToken(linux.opened[0]!.searchParams.get("state")!),
      });
      assert.strictEqual((yield* cloudAuth.getSession)?.user.id, "user-1");

      assert.strictEqual(
        (yield* Effect.flip((yield* mac.auth).getSession)).operation,
        "read-keychain",
      );
    });
  });

  const perAddressKeychain = (sessions: Map<string, string>) => ({
    store: { value: undefined },
    list: async () => [...sessions.keys()],
    open: async (account: string) => ({
      getPassword: async () => sessions.get(account),
      setPassword: async (next: string) => void sessions.set(account, next),
      deleteCredential: async () => sessions.delete(account),
    }),
  });
  const OLD = "cabricode:https://cloud.example.com";

  it.effect("signs out of the old cloud before it uses an entered address", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const stateDir = yield* fs.makeTempDirectoryScoped();
      const address = {
        relayUrl: "https://cloud.example.com",
        hostedAppUrl: "https://app.example.com",
      };
      yield* fs.writeFileString(`${stateDir}/cabricode-cloud.json`, JSON.stringify(address));
      const sessions = new Map([[OLD, "old-token"]]);
      const keychain = perAddressKeychain(sessions);
      const { auth, requests, opened, sent } = setup(
        () => Response.json({ session: {}, user }),
        keychain,
        "darwin",
        { stateDir },
      );
      const cloudAuth = yield* auth;
      assert.deepStrictEqual(yield* cloudAuth.connectConfig, address);

      // Nothing changes until the address answers as a CabriCode Cloud.
      assert.strictEqual(yield* cloudAuth.setAddress("http://new.example.com"), "invalid");
      assert.strictEqual(yield* cloudAuth.setAddress("www.example.com"), "not-cloud");
      assert.strictEqual(sessions.get(OLD), "old-token");
      assert.deepStrictEqual(sent, []);

      assert.strictEqual(yield* cloudAuth.setAddress("new.example.com"), "ok");
      yield* Effect.yieldNow;
      assert.strictEqual(sessions.size, 0);
      assert.deepStrictEqual(sent, ["desktop:cloud-auth-session-changed", "reload"]);
      assert.strictEqual(opened[0]!.origin, "https://web.new.example.com");
      assert.isNull(yield* cloudAuth.getSession);
      assert.deepStrictEqual(
        requests.map((request) => [request.url, request.headers.authorization]),
        [["https://cloud.example.com/api/auth/sign-out", "Bearer old-token"]],
      );

      const restarted = yield* setup(() => Response.json(null), keychain, "darwin", { stateDir })
        .auth;
      assert.strictEqual((yield* restarted.connectConfig)?.relayUrl, "https://new.example.com");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  const linkState = (relayUrl: string | null) =>
    Response.json({
      linked: true,
      cloudUserId: "user-1",
      relayUrl,
      relayIssuer: relayUrl,
      publishAgentActivity: true,
    });
  /** Everything the local server and the old cloud are asked when the address changes. */
  const move = Effect.fn(function* (
    linkedTo: string | null,
    respond: (path: string) => Response | undefined = () => undefined,
  ) {
    // Nothing waits for the old cloud, and signing out of it comes last.
    const signedOut = Promise.withResolvers<void>();
    const { auth, requests } = setup(
      ({ url }) => {
        const { pathname } = new URL(url);
        if (pathname === "/api/auth/sign-out") signedOut.resolve();
        return (
          respond(pathname) ??
          (pathname === "/api/connect/link-state"
            ? linkState(linkedTo)
            : Response.json({ environmentId: "this-mac", token: "jwt" }))
        );
      },
      perAddressKeychain(new Map([[OLD, "old-token"]])),
      "darwin",
      { serverRuns: true },
    );
    assert.strictEqual(yield* (yield* auth).setAddress("new.example.com"), "ok");
    yield* Effect.promise(() => signedOut.promise);
    return requests.map(
      ({ method, url, headers }) =>
        `${method} ${new URL(url).host}${new URL(url).pathname} ${headers.authorization}`,
    );
  });
  const readLink = "GET 127.0.0.1:3773/api/connect/link-state Bearer local-token";
  const unlink = [
    "GET 127.0.0.1:3773/.well-known/t3/environment Bearer local-token",
    "POST 127.0.0.1:3773/api/connect/unlink Bearer local-token",
  ];
  const signOut = "POST cloud.example.com/api/auth/sign-out Bearer old-token";

  it.effect("unlinks this computer from the old cloud, here and there, before it signs out", () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(yield* move("https://cloud.example.com"), [
        readLink,
        ...unlink,
        "GET cloud.example.com/api/auth/token Bearer old-token",
        "DELETE cloud.example.com/v1/client/environment-links/this-mac Bearer jwt",
        signOut,
      ]);
    }),
  );

  it.effect("moves on when the old cloud or the local server can't unlink this computer", () =>
    Effect.gen(function* () {
      const gone = () => new Response(null, { status: 503 });
      assert.deepStrictEqual(
        yield* move("https://cloud.example.com", (path) =>
          path.startsWith("/api/auth/") ? gone() : undefined,
        ),
        [readLink, ...unlink, "GET cloud.example.com/api/auth/token Bearer old-token", signOut],
      );
      assert.deepStrictEqual(yield* move("https://cloud.example.com", gone), [readLink, signOut]);
    }),
  );

  it.effect.each(["https://third.example.com", null])(
    "keeps a link that isn't known to be to the old cloud: %s",
    (linkedTo) =>
      Effect.gen(function* () {
        assert.deepStrictEqual(yield* move(linkedTo), [readLink, signOut]);
      }),
  );

  it.effect("keeps the session of a build that had its address built in", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const stateDir = yield* fs.makeTempDirectoryScoped();
      const keychain = perAddressKeychain(
        new Map([
          [OLD, "old-token"],
          ["cabricode-dev:https://new.example.com", "of-another-app"],
        ]),
      );
      const reloaded = Promise.withResolvers<void>();
      const { auth, requests } = setup(
        () => Response.json({ session: {}, user }),
        keychain,
        "darwin",
        { stateDir, onReload: reloaded.resolve },
      );
      const cloudAuth = yield* auth;
      // The window opens without waiting for the keychain.
      assert.isNull(yield* cloudAuth.connectConfig);
      yield* Effect.promise(() => reloaded.promise);
      assert.deepStrictEqual(yield* cloudAuth.connectConfig, {
        relayUrl: "https://cloud.example.com",
        hostedAppUrl: "https://app.example.com",
      });
      assert.strictEqual((yield* cloudAuth.getSession)?.user.id, "user-1");
      assert.strictEqual(requests[0]!.headers.authorization, "Bearer old-token");

      const restarted = yield* setup(() => Response.json(null), keychain, "darwin", { stateDir })
        .auth;
      assert.strictEqual((yield* restarted.connectConfig)?.relayUrl, "https://cloud.example.com");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect.each([{ connect: false }, { clients: ["desktop"] as const }])(
    "asks for no address where a managed policy allows no cloud: %j",
    (limits) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const stateDir = yield* fs.makeTempDirectoryScoped();
        const { auth, opened, dialogs, sent } = setup(
          () => Response.json(null),
          perAddressKeychain(new Map([[OLD, "old-token"]])),
          "darwin",
          {
            stateDir,
            confirm: true,
            policy: { schemaVersion: 1, organization: "Example Corp", limits },
          },
        );
        const cloudAuth = yield* auth;
        assert.deepStrictEqual(yield* cloudAuth.connectConfig, { managedBy: "Example Corp" });
        assert.strictEqual(yield* cloudAuth.setAddress("new.example.com"), "managed");
        yield* cloudAuth.offerAddress("https://new.example.com");
        assert.deepStrictEqual(dialogs, ["Can't change the CabriCode address"]);
        assert.deepStrictEqual(yield* cloudAuth.connectConfig, { managedBy: "Example Corp" });
        assert.deepStrictEqual([opened, sent], [[], ["reveal"]]);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("asks before it uses an address from a link", () => {
    const sessions = new Map([[OLD, "old-token"]]);
    const respond = () => Response.json(null);
    const keychain = perAddressKeychain(sessions);
    const declined = setup(respond, keychain);
    const accepted = setup(respond, keychain, "darwin", { confirm: true });
    return Effect.gen(function* () {
      const cloudAuth = yield* declined.auth;
      yield* cloudAuth.offerAddress("https://new.example.com");
      assert.deepStrictEqual(declined.dialogs, ["Connect CabriCode to new.example.com?"]);
      assert.strictEqual((yield* cloudAuth.connectConfig)?.relayUrl, "https://cloud.example.com");
      assert.strictEqual(sessions.get(OLD), "old-token");

      const other = yield* accepted.auth;
      yield* other.offerAddress("https://new.example.com");
      assert.strictEqual((yield* other.connectConfig)?.relayUrl, "https://new.example.com");
      assert.strictEqual(sessions.size, 0);
    });
  });

  it.effect("keeps to the address a managed policy fixes", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const stateDir = yield* fs.makeTempDirectoryScoped();
      yield* fs.writeFileString(
        `${stateDir}/cabricode-cloud.json`,
        '{"relayUrl":"https://cloud.example.com","hostedAppUrl":"https://app.example.com"}',
      );
      const { auth, opened, dialogs } = setup(
        () => Response.json(null),
        perAddressKeychain(new Map()),
        "darwin",
        {
          stateDir,
          confirm: true,
          policy: {
            schemaVersion: 1,
            organization: "Example Corp",
            limits: { connectAddress: "https://new.example.com" },
          },
        },
      );
      const cloudAuth = yield* auth;
      assert.deepStrictEqual(yield* cloudAuth.connectConfig, {
        relayUrl: "https://new.example.com",
        hostedAppUrl: "https://new.example.com",
        managedBy: "Example Corp",
      });
      assert.strictEqual(yield* cloudAuth.setAddress("cloud.example.com"), "managed");
      yield* cloudAuth.offerAddress("https://cloud.example.com");
      assert.deepStrictEqual(dialogs, ["Can't change the CabriCode address"]);
      // The policy names the cloud only; its web app is asked for when someone signs in.
      yield* cloudAuth.signIn;
      assert.strictEqual(opened[0]!.origin, "https://web.new.example.com");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
