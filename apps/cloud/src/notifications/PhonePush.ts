// oxlint-disable effecttsgo/node-builtin-import -- Apple's service speaks HTTP/2 alone, which `fetch` does not.
import * as NodeCrypto from "node:crypto";
import * as NodeHttp2 from "node:http2";

import { androidNotificationPath } from "@t3tools/shared/cabricodeNotificationPaths";
import { hashTelemetryId } from "@t3tools/shared/telemetryId";
import { SignJWT } from "jose";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import { type Reach, sendRequest } from "../admin/webhookRequest.ts";
import * as CloudConfig from "../config.ts";
import { placeOf } from "../outboundAddress.ts";
import type { notificationDevices } from "../persistence/schema.ts";

const TIMEOUT_MS = 10_000;
/** Apple takes a token for 20 to 60 minutes, and Google's lasts for 60. */
const TOKEN_TTL = "50 minutes";
const EXPIRES_IN_SECONDS = 3_600;

export interface PushMessage {
  /** The same when it is sent again. */
  readonly id: string;
  readonly title: string;
  readonly body: string;
  readonly path: string;
  /** The same for everything about one thread, issue, handoff or budget: a newer one replaces it. */
  readonly group: string;
  readonly thread: { readonly environmentId: string; readonly threadId: string } | null;
}

/** What came of one attempt. `gone` is a device that takes no more, `refused` ends the same again. */
export type PushResult =
  | { readonly kind: "delivered" }
  | { readonly kind: "gone" | "refused" | "retry"; readonly error: string };

/** Where Apple's and Google's services are, for tests to play them. */
export class PushServices extends Context.Reference<{
  readonly apnsProduction: string;
  readonly apnsSandbox: string;
  readonly fcm: string;
  readonly googleToken: string;
}>("@cabricode/cloud/notifications/PhonePush/PushServices", {
  defaultValue: () => ({
    apnsProduction: "https://api.push.apple.com",
    apnsSandbox: "https://api.sandbox.push.apple.com",
    fcm: "https://fcm.googleapis.com",
    googleToken: "https://oauth2.googleapis.com/token",
  }),
}) {}

type Device = typeof notificationDevices.$inferSelect;

/** Pushes to the phone apps, for the builds the operator's keys belong to. */
export class PhonePush extends Context.Service<
  PhonePush,
  /** Only for a phone whose build the configuration names. */
  { readonly send: (device: Device, message: PushMessage) => Effect.Effect<PushResult> }
>()("@cabricode/cloud/notifications/PhonePush") {}

class TokenError extends Schema.TaggedError<TokenError>()("TokenError", {
  detail: Schema.String,
}) {
  override get message(): string {
    return this.detail;
  }
}

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const delivered: PushResult = { kind: "delivered" };

const decodeApnsReason = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ reason: Schema.String })),
);
const decodeAccessToken = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ access_token: Schema.NonEmptyString })),
);
/** The token is of another build or no longer one. The phone sends a new one when it next opens. */
const GONE_REASONS = new Set(["BadDeviceToken", "DeviceTokenNotForTopic", "Unregistered"]);

const makeApns = Effect.fnUntraced(function* (
  apns: NonNullable<CloudConfig.CloudConfig["Service"]["apns"]>,
) {
  const services = yield* PushServices;
  const sessions = new Map<string, NodeHttp2.ClientHttp2Session>();
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      for (const session of sessions.values()) session.destroy();
    }),
  );
  /** One that stays open: Apple takes many short ones for an attack. */
  const sessionTo = (origin: string) => {
    const open = sessions.get(origin);
    if (open && !open.closed && !open.destroyed) return open;
    const session = NodeHttp2.connect(origin);
    const forget = () => {
      if (sessions.get(origin) === session) sessions.delete(origin);
    };
    // Each request learns of it by itself. Without a listener, the process would end.
    session.on("error", forget).on("goaway", forget).on("close", forget);
    session.unref();
    sessions.set(origin, session);
    return session;
  };

  const post = (origin: string, headers: NodeHttp2.OutgoingHttpHeaders, body: string) =>
    new Promise<{ readonly status: number; readonly text: string }>((resolve, reject) => {
      const session = sessionTo(origin);
      const request = session.request({ ":method": "POST", ...headers });
      let status = 0;
      let text = "";
      request
        .setEncoding("utf8")
        .on("response", (answer) => (status = answer[":status"] ?? 0))
        .on("data", (chunk: string) => (text = (text + chunk).slice(0, 2_048)))
        .on("end", () => resolve({ status, text }))
        .on("error", reject)
        .on("close", () => reject(new Error("The connection closed")));
      request.setTimeout(TIMEOUT_MS, () => {
        // It may have died unnoticed, so the next one gets another.
        session.destroy();
        reject(new Error("Timed out"));
      });
      request.end(body);
    });

  const [token, invalidateToken] = yield* Effect.cachedInvalidateWithTTL(
    Effect.gen(function* () {
      const issuedAt = Math.floor((yield* Clock.currentTimeMillis) / 1_000);
      return yield* Effect.tryPromise({
        try: () =>
          new SignJWT({ iss: apns.teamId, iat: issuedAt })
            .setProtectedHeader({ alg: "ES256", kid: apns.keyId })
            .sign(NodeCrypto.createPrivateKey(Redacted.value(apns.privateKey))),
        catch: () => new TokenError({ detail: "CABRICODE_APNS_PRIVATE_KEY signs nothing." }),
      });
    }),
    TOKEN_TTL,
  );

  return Effect.fn("PhonePush.apns")(function* (
    { address, registration }: Device,
    message: PushMessage,
  ) {
    const now = Math.floor((yield* Clock.currentTimeMillis) / 1_000);
    const bearer = yield* token;
    const { status, text } = yield* Effect.tryPromise({
      try: () =>
        post(
          registration?.apsEnvironment === "sandbox"
            ? services.apnsSandbox
            : services.apnsProduction,
          {
            ":path": `/3/device/${encodeURIComponent(address!)}`,
            authorization: `bearer ${bearer}`,
            "apns-id": message.id,
            "apns-topic": registration?.bundleId,
            "apns-push-type": "alert",
            "apns-priority": "10",
            "apns-expiration": String(now + EXPIRES_IN_SECONDS),
          },
          encodeJson({
            aps: {
              alert: { title: message.title, body: message.body },
              sound: "default",
              "thread-id": message.path,
            },
            // Expo's notification module hands the apps what is under this key.
            body: { ...message.thread, deepLink: message.path },
          }),
        ),
      catch: () => new TokenError({ detail: "Apple's push service could not be reached." }),
    });
    if (status === 200) return delivered;
    const reason = Option.match(decodeApnsReason(text), {
      onNone: () => "",
      onSome: (answer) => answer.reason,
    });
    const error = `Apple's push service answered ${status} ${reason}`.trim();
    if (status === 410 || GONE_REASONS.has(reason)) return { kind: "gone", error } as const;
    if (status === 403) yield* invalidateToken;
    return { kind: status === 400 || status === 413 ? "refused" : "retry", error } as const;
  });
});

const makeFcm = Effect.fnUntraced(function* (
  fcm: NonNullable<CloudConfig.CloudConfig["Service"]["fcm"]>,
  reach: Reach,
) {
  const services = yield* PushServices;
  const [token, invalidateToken] = yield* Effect.cachedInvalidateWithTTL(
    Effect.gen(function* () {
      const issuedAt = Math.floor((yield* Clock.currentTimeMillis) / 1_000);
      const assertion = yield* Effect.tryPromise({
        try: () =>
          new SignJWT({ scope: "https://www.googleapis.com/auth/firebase.messaging" })
            .setProtectedHeader({ alg: "RS256", typ: "JWT" })
            .setIssuer(fcm.clientEmail)
            .setAudience("https://oauth2.googleapis.com/token")
            .setIssuedAt(issuedAt)
            .setExpirationTime(issuedAt + 3_600)
            .sign(NodeCrypto.createPrivateKey(Redacted.value(fcm.privateKey))),
        catch: () => new TokenError({ detail: "CABRICODE_FCM_SERVICE_ACCOUNT signs nothing." }),
      });
      const answer = yield* sendRequest({
        url: services.googleToken,
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: Buffer.from(
          new URLSearchParams({
            grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
            assertion,
          }).toString(),
        ),
        reach,
        maxAnswerBytes: 16_384,
      });
      const issued = decodeAccessToken(answer.text);
      if (answer.error !== null || Option.isNone(issued)) {
        const detail = `Google refused the service account (${answer.status ?? "no answer"}).`;
        return yield* new TokenError({ detail });
      }
      return issued.value.access_token;
    }),
    TOKEN_TTL,
  );

  return Effect.fn("PhonePush.fcm")(function* (
    { address, registration, userId, deviceId }: Device,
    message: PushMessage,
  ) {
    const now = yield* Clock.currentTimeMillis;
    const bearer = yield* token.pipe(Effect.tapError(() => invalidateToken));
    const { status, error } = yield* sendRequest({
      url: `${services.fcm}/v1/projects/${encodeURIComponent(fcm.projectId)}/messages:send`,
      headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" },
      body: Buffer.from(
        encodeJson({
          message: {
            token: address,
            // Data alone: the app shows it itself, and only for the account it is signed in with.
            data: {
              t3_kind: "agent_activity",
              device_id: deviceId,
              user_hash: hashTelemetryId(`${userId}:${deviceId}`),
              updated_at: String(now),
              active: "false",
              alert_id: message.id,
              alert_group: message.group,
              alert_title: message.title,
              alert_body: message.body,
              alert_path: androidNotificationPath(message.path),
            },
            android: {
              priority: "HIGH",
              // The app drops what is older than ten minutes.
              ttl: "600s",
              restricted_package_name: registration?.bundleId,
            },
          },
        }),
      ),
      reach,
    });
    if (error === null) return delivered;
    const answered = `Google's push service answered ${status ?? "nothing"}`;
    if (error.includes("UNREGISTERED") || error.includes("SENDER_ID_MISMATCH")) {
      return { kind: "gone", error: answered } as const;
    }
    if (status === 401) yield* invalidateToken;
    return { kind: status === 400 ? "refused" : "retry", error: answered } as const;
  });
});

export const layer = Layer.effect(
  PhonePush,
  Effect.gen(function* () {
    const { apns, fcm, publicOrigin } = yield* CloudConfig.CloudConfig;
    const reach = { loopback: placeOf(new URL(publicOrigin)) === "loopback" };
    const sendApns = apns && (yield* makeApns(apns));
    const sendFcm = fcm && (yield* makeFcm(fcm, reach));
    return PhonePush.of({
      send: Effect.fn("PhonePush.send")(function* (device, message) {
        const send = device.kind === "ios" ? sendApns : sendFcm;
        if (!send) return { kind: "refused", error: "Phone push is not set up." } as const;
        return yield* send(device, message).pipe(
          Effect.catchTags({
            TokenError: ({ detail }) => Effect.succeed({ kind: "retry", error: detail } as const),
          }),
        );
      }),
    });
  }),
);
