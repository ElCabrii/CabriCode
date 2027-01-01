// oxlint-disable effecttsgo/node-builtin-import -- `node:crypto` makes the PKCE pair for the browser sign-in.
import * as NodeCrypto from "node:crypto";

import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { EnvironmentCloudLinkStateResult } from "@t3tools/contracts/environmentHttp";
import type {
  DesktopBridge,
  DesktopCloudAddressResult,
  DesktopConnectConfig,
} from "@t3tools/contracts/ipc";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import {
  checkCloudAddress,
  type CloudAddress,
  cloudAddressHost,
  parseCloudAddress,
} from "@t3tools/shared/cabricodeCloudAddress";
import { configureHostedAppUrl } from "@t3tools/shared/connectAuth";
import { normalizeSecureRelayUrl } from "@t3tools/shared/relayUrl";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { msg } from "gt-i18n";

import * as DesktopBackendPool from "../backend/DesktopBackendPool.ts";
import * as DesktopLocalEnvironmentAuth from "../backend/DesktopLocalEnvironmentAuth.ts";
import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronDialog from "../electron/ElectronDialog.ts";
import * as ElectronProtocol from "../electron/ElectronProtocol.ts";
import * as ElectronShell from "../electron/ElectronShell.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import { m } from "../i18n/messages.ts";
import { CLOUD_AUTH_SESSION_CHANGED_CHANNEL } from "../ipc/channels.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import * as DesktopManagedPolicy from "./DesktopManagedPolicy.ts";

declare const __T3CODE_BUILD_CONNECT_CONFIG__: DesktopBridge["connectConfig"];
declare const __T3CODE_BUILD_HOSTED_APP_URL__: string;

const KEYCHAIN_SERVICE = "CabriCode Cloud";
const REQUEST_TIMEOUT = "15 seconds";
const ADDRESS_FILE = "cabricode-cloud.json";

const SavedAddress = Schema.fromJsonString(
  Schema.Struct({ relayUrl: Schema.String, hostedAppUrl: Schema.String }),
);
const decodeSavedAddress = Schema.decodeUnknownOption(SavedAddress);
const encodeSavedAddress = Schema.encodeEffect(SavedAddress);

export const DesktopCloudSession = Schema.Struct({
  user: Schema.Struct({
    id: Schema.String,
    name: Schema.String,
    email: Schema.String,
    image: Schema.NullOr(Schema.String),
  }),
});
export type DesktopCloudSession = typeof DesktopCloudSession.Type;

const SessionResponse = Schema.NullOr(
  Schema.Struct({
    user: Schema.Struct({
      ...DesktopCloudSession.fields.user.fields,
      image: Schema.optional(Schema.NullOr(Schema.String)),
    }),
  }),
);
const EnvironmentDescriptor = Schema.Struct({ environmentId: EnvironmentId });
const JwtResponse = Schema.Struct({ token: Schema.NonEmptyString });
const CallbackToken = Schema.fromJsonString(
  Schema.Struct({ identifier: Schema.NonEmptyString, state: Schema.NonEmptyString }),
);
const decodeCallbackToken = Schema.decodeUnknownOption(CallbackToken);

export class DesktopCloudAuthError extends Schema.TaggedError<DesktopCloudAuthError>()(
  "DesktopCloudAuthError",
  {
    operation: Schema.Literals([
      "read-keychain",
      "get-session",
      "get-jwt",
      "open-browser",
      "exchange-code",
      "not-configured",
    ]),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `CabriCode Cloud sign-in failed (${this.operation}).`;
  }
}

const isDesktopCloudAuthError = Schema.is(DesktopCloudAuthError);

/** Handles `cabricode://` links. Runs before Electron is ready, so it must not yield. */
export const registerProtocolClient = Effect.fn("desktop.cloudAuth.registerProtocolClient")(
  function* () {
    const environment = yield* DesktopEnvironment.DesktopEnvironment;
    const electronApp = yield* ElectronApp.ElectronApp;
    yield* electronApp.setAsDefaultProtocolClient(
      ElectronProtocol.getDesktopScheme(environment.isDevelopment),
    );
  },
);

/** The one-time code from `cabricode://auth/callback#token=…`, or null for any other link. */
export function readAuthCallback(
  value: string | undefined,
  isDevelopment: boolean,
): { readonly token: string } | null {
  const url = URL.parse(value ?? "");
  if (
    url?.protocol !== `${ElectronProtocol.getDesktopScheme(isDevelopment)}:` ||
    url.host !== "auth" ||
    url.pathname !== "/callback"
  ) {
    return null;
  }
  return { token: new URLSearchParams(url.hash.slice(1)).get("token") ?? "" };
}

export class DesktopCabriCodeAuth extends Context.Service<
  DesktopCabriCodeAuth,
  {
    /** Null only when there is no session; fails when the cloud could not answer. */
    readonly getSession: Effect.Effect<DesktopCloudSession | null, DesktopCloudAuthError>;
    readonly getJwt: Effect.Effect<string | null, DesktopCloudAuthError>;
    readonly signIn: Effect.Effect<void, DesktopCloudAuthError>;
    readonly signOut: Effect.Effect<void>;
    readonly receiveCallback: (callback: { readonly token: string }) => Effect.Effect<void>;
    /** The cloud in use, or null until someone enters its address. Never waits. */
    readonly connectConfig: Effect.Effect<DesktopConnectConfig | null>;
    /** See `DesktopCloudAuth.setAddress`. */
    readonly setAddress: (address: string) => Effect.Effect<DesktopCloudAddressResult>;
    /** An address from a link. A link can name a hostile cloud, so the person has to confirm. */
    readonly offerAddress: (relayUrl: string) => Effect.Effect<void>;
  }
>()("@t3tools/desktop/app/DesktopCabriCodeAuth") {}

interface CloudAuthConfig {
  readonly relayUrl: string;
  /** The web app that serves `/sign-in`. Undefined until a cloud that someone else named was asked. */
  readonly appUrl: string | undefined;
}

interface CloudAuthSetup {
  readonly config: CloudAuthConfig | null;
  /** The managed policy that fixes the address, or that allows no CabriCode Cloud at all. */
  readonly policy?: { readonly organization: string; readonly allowsCloud: boolean };
}

type KeychainEntry = Pick<
  import("@napi-rs/keyring").AsyncEntry,
  "getPassword" | "setPassword" | "deleteCredential"
>;

// Loading the native binding at startup can prevent the app from opening.
const openSystemKeychain = async (account: string): Promise<KeychainEntry> =>
  new (await import("@napi-rs/keyring")).AsyncEntry(KEYCHAIN_SERVICE, account);

const listSystemKeychain = async (): Promise<readonly string[]> =>
  (await (await import("@napi-rs/keyring")).findCredentialsAsync(KEYCHAIN_SERVICE)).map(
    ({ account }) => account,
  );

interface PendingSignIn {
  readonly state: string;
  readonly verifier: string;
}

/** @public */
export const make = Effect.fn("DesktopCabriCodeAuth.make")(function* (
  { config: initialConfig, policy }: CloudAuthSetup,
  openKeychain = openSystemKeychain,
  listKeychain: () => Promise<readonly string[]> = listSystemKeychain,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const fetchImpl = yield* FetchHttpClient.Fetch;
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const electronApp = yield* ElectronApp.ElectronApp;
  const electronDialog = yield* ElectronDialog.ElectronDialog;
  const electronWindow = yield* ElectronWindow.ElectronWindow;
  const shell = yield* ElectronShell.ElectronShell;
  const httpClient = yield* HttpClient.HttpClient;
  const backendPool = yield* DesktopBackendPool.DesktopBackendPool;
  const localAuth = yield* DesktopLocalEnvironmentAuth.DesktopLocalEnvironmentAuth;

  const scheme = ElectronProtocol.getDesktopScheme(environment.isDevelopment);
  let config = initialConfig;
  const useConfig = (next: CloudAuthConfig | null) => {
    config = next;
    // DesktopClerk reads incoming prompt and thread links against it.
    configureHostedAppUrl(next === null ? undefined : (next.appUrl ?? next.relayUrl));
  };
  useConfig(initialConfig);
  const addressLock = yield* Semaphore.make(1);
  // None until the keychain has been read once.
  const sessionToken = yield* Ref.make(Option.none<string | null>());
  const pendingSignIn = yield* Ref.make<PendingSignIn | null>(null);
  const keychainLock = yield* Semaphore.make(1);

  const keychain = <A>(
    use: (entry: KeychainEntry) => Promise<A>,
  ): Effect.Effect<A, DesktopCloudAuthError> =>
    Effect.tryPromise({
      try: async () => await use(await openKeychain(`${scheme}:${config?.relayUrl ?? ""}`)),
      catch: (cause) => new DesktopCloudAuthError({ operation: "read-keychain", cause }),
    });

  const readToken = keychainLock.withPermits(1)(
    Effect.gen(function* () {
      const known = yield* Ref.get(sessionToken);
      if (Option.isSome(known)) return known.value;
      const stored = yield* keychain((entry) => entry.getPassword()).pipe(
        Effect.map((token) => token ?? null),
        Effect.catch((error) =>
          // Linux may have no Secret Service at all, and then nothing was ever saved. Elsewhere a
          // failed read is not a sign-out, which would drop the account's saved environments.
          environment.platform === "linux"
            ? Effect.logWarning("No system keychain; cloud sign-in lasts until quit", error).pipe(
                Effect.as(null),
              )
            : Effect.fail(error),
        ),
      );
      yield* Ref.set(sessionToken, Option.some(stored));
      return stored;
    }),
  );

  const saveToken = (token: string | null) =>
    keychainLock.withPermits(1)(
      Effect.gen(function* () {
        yield* Ref.set(sessionToken, Option.some(token));
        yield* keychain((entry): Promise<unknown> =>
          token === null ? entry.deleteCredential() : entry.setPassword(token),
        ).pipe(
          Effect.catch((error) =>
            Effect.logWarning("Could not update the cloud sign-in in the system keychain", error),
          ),
        );
      }),
    );

  const notifySessionChanged = electronWindow.sendAll(CLOUD_AUTH_SESSION_CHANGED_CHANNEL);

  const send = (request: HttpClientRequest.HttpClientRequest) =>
    httpClient
      .execute(request.pipe(HttpClientRequest.acceptJson))
      .pipe(Effect.timeout(REQUEST_TIMEOUT));

  /** An authenticated read: null without a session or when the cloud refuses the stored one. */
  const read = Effect.fn("DesktopCabriCodeAuth.read")(
    function* <A, I>(
      _operation: "get-session" | "get-jwt",
      path: string,
      schema: Schema.Codec<A, I>,
    ) {
      const cloud = config;
      if (cloud === null) return null;
      const token = yield* readToken;
      if (token === null) return null;
      // The address changed meanwhile: one cloud must never get the other's token.
      if (config !== cloud)
        return yield* new DesktopCloudAuthError({ operation: "not-configured" });
      const response = yield* send(
        HttpClientRequest.get(new URL(`/api/auth${path}`, cloud.relayUrl)).pipe(
          HttpClientRequest.bearerToken(token),
        ),
      );
      if (response.status === 401) return null;
      return yield* HttpClientResponse.filterStatusOk(response).pipe(
        Effect.flatMap(HttpClientResponse.schemaBodyJson(schema)),
      );
    },
    (effect, operation) =>
      Effect.mapError(effect, (cause) =>
        isDesktopCloudAuthError(cause) ? cause : new DesktopCloudAuthError({ operation, cause }),
      ),
  );

  const exchange = Effect.fn("DesktopCabriCodeAuth.exchange")(function* (callback: {
    readonly token: string;
  }) {
    const cloud = config;
    const code = decodeCallbackToken(Buffer.from(callback.token, "base64url").toString("utf8"));
    const pending = yield* Ref.get(pendingSignIn);
    if (
      cloud === null ||
      Option.isNone(code) ||
      pending === null ||
      pending.state !== code.value.state
    ) {
      return yield* new DesktopCloudAuthError({ operation: "exchange-code" });
    }
    yield* Ref.set(pendingSignIn, null);
    const response = yield* send(
      HttpClientRequest.post(new URL("/api/auth/electron/token", cloud.relayUrl)).pipe(
        HttpClientRequest.bodyJsonUnsafe({
          token: code.value.identifier,
          state: pending.state,
          code_verifier: pending.verifier,
        }),
      ),
    ).pipe(Effect.flatMap(HttpClientResponse.filterStatusOk));
    const body = yield* HttpClientResponse.schemaBodyJson(JwtResponse)(response);
    if (config !== cloud) return yield* new DesktopCloudAuthError({ operation: "exchange-code" });
    // The bearer plugin's signed form of the same token, accepted under `requireSignature` too.
    yield* saveToken(response.headers["set-auth-token"] ?? body.token);
  });

  const check = (address: string) =>
    Effect.promise(() => checkCloudAddress(address, (url, init) => fetchImpl(url, init)));

  const saveAddress = Effect.fn("DesktopCabriCodeAuth.saveAddress")(
    function* (address: CloudAddress) {
      const contents = yield* encodeSavedAddress({
        relayUrl: address.relayUrl,
        hostedAppUrl: address.hostedAppUrl,
      });
      yield* writeFileStringAtomically({
        filePath: path.join(environment.stateDir, ADDRESS_FILE),
        contents: `${contents}\n`,
      });
    },
    Effect.provideService(FileSystem.FileSystem, fileSystem),
    Effect.provideService(Path.Path, path),
    Effect.catch((cause) =>
      Effect.logWarning("Could not save the cloud address; it lasts until quit", cause),
    ),
  );

  const signIn = Effect.gen(function* () {
    if (config === null) {
      return yield* new DesktopCloudAuthError({ operation: "not-configured" });
    }
    if (config.appUrl === undefined) {
      const found = yield* check(config.relayUrl);
      if (found.status !== "ok") {
        return yield* new DesktopCloudAuthError({ operation: "not-configured" });
      }
      useConfig({ ...config, appUrl: found.hostedAppUrl });
      yield* saveAddress(found);
    }
    // A second click opens another tab for the same attempt, so either tab can finish it.
    const pending: PendingSignIn = (yield* Ref.get(pendingSignIn)) ?? {
      state: NodeCrypto.randomBytes(16).toString("base64url"),
      verifier: NodeCrypto.randomBytes(32).toString("base64url"),
    };
    yield* Ref.set(pendingSignIn, pending);
    const url = new URL("/sign-in", config.appUrl);
    url.search = new URLSearchParams({
      client_id: "electron",
      scheme,
      state: pending.state,
      code_challenge: NodeCrypto.createHash("sha256").update(pending.verifier).digest("base64url"),
      code_challenge_method: "S256",
    }).toString();
    if (!(yield* shell.openExternal(url.href))) {
      return yield* new DesktopCloudAuthError({ operation: "open-browser" });
    }
  }).pipe(Effect.withSpan("DesktopCabriCodeAuth.signIn"));

  const sendAuthorized = (request: HttpClientRequest.HttpClientRequest, token: string) =>
    send(HttpClientRequest.bearerToken(request, token)).pipe(
      Effect.flatMap(HttpClientResponse.filterStatusOk),
    );

  /**
   * Unlinks this computer from `cloud`, so that it stops answering there, and returns the
   * environment to remove in that cloud. Null when there is no such link or nothing could tell.
   */
  const unlinkThisComputer = Effect.fn("DesktopCabriCodeAuth.unlinkThisComputer")(function* (
    cloud: CloudAuthConfig,
  ) {
    const backend = yield* backendPool.primary;
    const started = yield* backend.currentConfig;
    // Signing in to a server that isn't running waits for it.
    if (Option.isNone(started) || !(yield* backend.snapshot).ready) return null;
    const server = started.value.httpBaseUrl;
    const linked = yield* Effect.gen(function* () {
      const token = yield* localAuth.getBearerToken;
      const link = yield* sendAuthorized(
        HttpClientRequest.get(new URL("/api/connect/link-state", server)),
        token,
      ).pipe(Effect.flatMap(HttpClientResponse.schemaBodyJson(EnvironmentCloudLinkStateResult)));
      if (
        !link.linked ||
        link.relayUrl === null ||
        normalizeSecureRelayUrl(link.relayUrl) !== normalizeSecureRelayUrl(cloud.relayUrl)
      ) {
        return null;
      }
      const { environmentId } = yield* sendAuthorized(
        HttpClientRequest.get(new URL("/.well-known/t3/environment", server)),
        token,
      ).pipe(Effect.flatMap(HttpClientResponse.schemaBodyJson(EnvironmentDescriptor)));
      return { token, environmentId };
    }).pipe(
      Effect.timeout("5 seconds"),
      Effect.catch((error) =>
        Effect.logWarning("Could not read this computer's cloud link", error).pipe(Effect.as(null)),
      ),
    );
    if (linked === null) return null;
    yield* sendAuthorized(
      HttpClientRequest.post(new URL("/api/connect/unlink", server)),
      linked.token,
    ).pipe(
      Effect.catch((error) =>
        Effect.logWarning("Could not unlink this computer from its old cloud", error),
      ),
    );
    return linked.environmentId;
  });

  /**
   * Forgets the session here and returns the requests that end it in the cloud, after they removed
   * `unlinked`, this computer, there.
   */
  const dropSession = Effect.fnUntraced(function* (unlinked: EnvironmentId | null) {
    const cloud = config;
    const token = yield* readToken.pipe(Effect.orElseSucceed(() => null));
    yield* saveToken(null);
    yield* notifySessionChanged;
    if (token === null || cloud === null) return Effect.void;
    const removeUnlinked =
      unlinked === null
        ? Effect.void
        : sendAuthorized(
            HttpClientRequest.get(new URL("/api/auth/token", cloud.relayUrl)),
            token,
          ).pipe(
            Effect.flatMap(HttpClientResponse.schemaBodyJson(JwtResponse)),
            Effect.flatMap((jwt) =>
              sendAuthorized(
                HttpClientRequest.delete(
                  new URL(
                    `/v1/client/environment-links/${encodeURIComponent(unlinked)}`,
                    cloud.relayUrl,
                  ),
                ),
                jwt.token,
              ),
            ),
            Effect.catch((error) =>
              Effect.logWarning("The old cloud still lists this computer", error),
            ),
          );
    const endSession = sendAuthorized(
      HttpClientRequest.post(new URL("/api/auth/sign-out", cloud.relayUrl)).pipe(
        HttpClientRequest.bodyJsonUnsafe({}),
      ),
      token,
    ).pipe(Effect.catch((error) => Effect.logWarning("Could not end the cloud session", error)));
    return removeUnlinked.pipe(Effect.andThen(endSession), Effect.asVoid);
  });

  const reloadWindow = electronWindow.main.pipe(
    Effect.map(
      Option.map((window) => {
        if (!window.isDestroyed()) window.webContents.reload();
      }),
    ),
  );

  const setAddress = Effect.fn("DesktopCabriCodeAuth.setAddress")(function* (
    address: string,
  ): Effect.fn.Return<DesktopCloudAddressResult> {
    const wanted = parseCloudAddress(address);
    if (wanted === null) return "invalid";
    if (policy !== undefined && wanted !== config?.relayUrl) return "managed";
    const found = yield* check(wanted);
    if (found.status !== "ok") return found.status;
    if (found.relayUrl !== config?.relayUrl) {
      const unlinked = config === null ? null : yield* unlinkThisComputer(config);
      const endOldSession = yield* dropSession(unlinked);
      // The old cloud may be gone for good, so nothing waits for its answer.
      yield* Effect.forkDetach(endOldSession);
      yield* Ref.set(pendingSignIn, null);
      useConfig({ relayUrl: found.relayUrl, appUrl: found.hostedAppUrl });
      // The keychain holds one session per address; this one was not read yet.
      yield* Ref.set(sessionToken, Option.none());
      yield* saveAddress(found);
    }
    // The page reads the address once, and its relay clients keep what they were built with.
    yield* reloadWindow;
    const signedIn = yield* readToken.pipe(Effect.orElseSucceed(() => null));
    if (signedIn === null) {
      yield* signIn.pipe(
        Effect.catch((error) => Effect.logWarning("Could not open the cloud sign-in", error)),
      );
    }
    return "ok";
  }, addressLock.withPermits(1));

  /**
   * An update from a build that had its address built in leaves only the keychain to tell which
   * cloud this computer is signed in to.
   */
  const recoverAddress = Effect.gen(function* () {
    const accounts = yield* Effect.tryPromise({
      try: () => listKeychain(),
      catch: (cause) => new DesktopCloudAuthError({ operation: "read-keychain", cause }),
    });
    const [relayUrl, ...others] = accounts.flatMap((account) =>
      account.startsWith(`${scheme}:`)
        ? (normalizeSecureRelayUrl(account.slice(scheme.length + 1)) ?? [])
        : [],
    );
    // With two sessions, only the person can tell which cloud they use.
    if (relayUrl === undefined || others.length > 0) return;
    const found = yield* check(relayUrl);
    yield* addressLock.withPermits(1)(
      Effect.gen(function* () {
        if (config !== null) return;
        if (found.status === "ok") {
          useConfig({ relayUrl, appUrl: found.hostedAppUrl });
          yield* saveAddress(found);
        } else {
          // Offline, or a cloud too old to say: the session still works, and sign-in asks again.
          useConfig({ relayUrl, appUrl: undefined });
        }
        yield* reloadWindow;
      }),
    );
  }).pipe(
    Effect.catch((error) => Effect.logWarning("Could not look for an earlier sign-in", error)),
  );
  let lookedForAddress = false;

  return DesktopCabriCodeAuth.of({
    connectConfig: Effect.suspend(() => {
      const managedBy = policy === undefined ? {} : { managedBy: policy.organization };
      if (config !== null) {
        return Effect.succeed({
          relayUrl: config.relayUrl,
          hostedAppUrl: config.appUrl ?? config.relayUrl,
          ...managedBy,
        });
      }
      if (policy !== undefined) return Effect.succeed(managedBy);
      if (lookedForAddress) return Effect.succeed(null);
      lookedForAddress = true;
      // The page asks for this, so the window is open and the keychain can't hold it back.
      return Effect.as(Effect.forkDetach(recoverAddress), null);
    }),
    setAddress,
    offerAddress: Effect.fn("DesktopCabriCodeAuth.offerAddress")(
      function* (relayUrl) {
        yield* electronApp.whenReady.pipe(Effect.ignore);
        const mainWindow = yield* electronWindow.currentMainOrFirst;
        if (Option.isSome(mainWindow)) yield* electronWindow.reveal(mainWindow.value);
        if (config?.relayUrl === relayUrl) return;
        const host = cloudAddressHost(relayUrl);
        if (policy !== undefined) {
          const { organization } = policy;
          return yield* electronDialog.showErrorBox(
            m(msg("Can't change the CabriCode address")),
            policy.allowsCloud
              ? m(msg`${{ organization }} sets it for this computer.`)
              : m(msg`${{ organization }}'s policy does not allow CabriCode Cloud.`),
          );
        }
        const current = config === null ? undefined : cloudAddressHost(config.relayUrl);
        const { response } = yield* electronDialog.showMessageBox(
          {
            type: "question",
            message: m(msg`Connect CabriCode to ${{ host }}?`),
            detail:
              current === undefined
                ? m(
                    msg(
                      "A link asked for this. Continue only if it is your organization's address.",
                    ),
                  )
                : m(
                    msg`A link asked for this. Continue only if it is your organization's address. You will be signed out of ${{ current }}.`,
                  ),
            buttons: [m(msg("Continue")), m(msg("Cancel"))],
            defaultId: 1,
            cancelId: 1,
          },
          Option.getOrUndefined(mainWindow),
        );
        if (response !== 0) return;
        const result = yield* setAddress(relayUrl);
        if (result === "ok") return;
        yield* electronDialog.showErrorBox(
          m(msg`Can't connect to ${{ host }}`),
          result === "unreachable"
            ? m(msg("It didn't answer. Check the address and your connection."))
            : m(msg("It isn't a CabriCode Cloud, or its version is too old for this app.")),
        );
      },
      Effect.catch((error) => Effect.logWarning("Could not ask about a cloud link", error)),
    ),
    getSession: read("get-session", "/get-session", SessionResponse).pipe(
      Effect.map((session) =>
        session === null
          ? null
          : {
              user: {
                id: session.user.id,
                name: session.user.name,
                email: session.user.email,
                image: session.user.image ?? null,
              },
            },
      ),
      Effect.withSpan("DesktopCabriCodeAuth.getSession"),
    ),
    getJwt: read("get-jwt", "/token", JwtResponse).pipe(
      Effect.map((body) => body?.token ?? null),
      Effect.withSpan("DesktopCabriCodeAuth.getJwt"),
    ),
    signIn,
    signOut: dropSession(null).pipe(
      Effect.flatten,
      Effect.withSpan("DesktopCabriCodeAuth.signOut"),
    ),
    receiveCallback: Effect.fn("DesktopCabriCodeAuth.receiveCallback")(function* (callback) {
      yield* electronApp.whenReady.pipe(Effect.ignore);
      yield* exchange(callback).pipe(
        Effect.andThen(notifySessionChanged),
        Effect.catch((error) =>
          Effect.logWarning("Could not complete the cloud sign-in", error).pipe(
            Effect.andThen(
              electronDialog.showErrorBox(
                m(msg("Couldn't sign in to CabriCode")),
                m(msg("The sign-in expired or the server didn't answer. Start again in the app.")),
              ),
            ),
          ),
        ),
      );
      const mainWindow = yield* electronWindow.currentMainOrFirst;
      if (Option.isSome(mainWindow)) yield* electronWindow.reveal(mainWindow.value);
    }),
  });
});

/** Policy first, then what the person entered, then the address built in. */
export const resolveConfig = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const saved = yield* fileSystem
    .readFileString(path.join(environment.stateDir, ADDRESS_FILE))
    .pipe(
      Effect.map((text) => Option.getOrUndefined(decodeSavedAddress(text))),
      Effect.orElseSucceed(() => undefined),
    );
  const policy = yield* (yield* DesktopManagedPolicy.DesktopManagedPolicy).read.pipe(
    Effect.orElseSucceed(() => undefined),
  );
  const limits = policy?.document.limits;
  const fixed = normalizeSecureRelayUrl(limits?.connectAddress ?? "");
  // The server's `allowsConnect`: a policy without remote clients turns the cloud off too.
  const allowsCloud =
    limits?.connect !== false &&
    (limits?.clients === undefined || limits.clients.includes("remote"));
  const builtInUrl =
    typeof __T3CODE_BUILD_CONNECT_CONFIG__ === "undefined"
      ? undefined
      : __T3CODE_BUILD_CONNECT_CONFIG__?.relayUrl;
  const builtIn = builtInUrl
    ? { relayUrl: builtInUrl, appUrl: __T3CODE_BUILD_HOSTED_APP_URL__ || builtInUrl }
    : null;
  const entered = saved ? { relayUrl: saved.relayUrl, appUrl: saved.hostedAppUrl } : null;
  if (policy !== undefined && fixed !== null) {
    const known = [entered, builtIn].find((config) => config?.relayUrl === fixed);
    return {
      config: { relayUrl: fixed, appUrl: known?.appUrl },
      policy: { organization: policy.document.organization, allowsCloud },
    };
  }
  return {
    config: entered ?? builtIn,
    ...(policy !== undefined && !allowsCloud
      ? { policy: { organization: policy.document.organization, allowsCloud } }
      : {}),
  };
});

export const layer = Layer.effect(
  DesktopCabriCodeAuth,
  Effect.flatMap(resolveConfig, (config) => make(config)),
);
