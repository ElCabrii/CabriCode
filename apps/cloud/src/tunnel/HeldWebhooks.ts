// oxlint-disable effecttsgo/node-builtin-import -- hashes inside database transactions, which run outside Effect.
/**
 * Keeps webhook requests for a machine that is offline, when its owner asked for that, and sends
 * them in order once its tunnel is back. Never logs a request: its path carries the hook's token.
 */
import * as NodeCrypto from "node:crypto";

import {
  normalizeRelayIssuer,
  RELAY_HOOK_DELIVERY_HEADER,
  RELAY_HOOK_DELIVERY_TYP,
} from "@t3tools/shared/relayJwt";
import {
  and,
  asc,
  count,
  eq,
  gt,
  inArray,
  isNotNull,
  isNull,
  lte,
  notInArray,
  or,
  sql,
  sum,
} from "drizzle-orm";
import * as Context from "effect/Context";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FiberSet from "effect/FiberSet";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import { type AuditHeaders, recordAudit } from "../auth/audit.ts";
import * as CloudMintSigner from "../auth/CloudMintSigner.ts";
import { decryptSecretWithFallback, encryptSecret, type SecretUse } from "../auth/secretCrypto.ts";
import * as CloudConfig from "../config.ts";
import * as CloudDb from "../db.ts";
import * as EnvironmentLinks from "../environments/EnvironmentLinks.ts";
import { environmentLinks, heldWebhooks } from "../persistence/schema.ts";
import { type Tunnel, TunnelStreamError } from "./Tunnel.ts";
import * as TunnelRegistry from "./TunnelRegistry.ts";

/** What the hook route of a machine takes. */
export const MAX_WEBHOOK_BYTES = 1024 * 1024;
const MAX_HELD_BYTES = 16 * MAX_WEBHOOK_BYTES;
const MAX_HELD = 1_000;
/** The cloud cannot check a hook's token, so junk for one hook must not take the others' places. */
const MAX_HELD_PER_HOOK = 100;
const ADMISSION_TIMEOUT = "5 seconds";
const ATTEMPT_TIMEOUT = "8 seconds";
const MAX_REPLY_BYTES = 64 * 1024;
/** Outlives the hold, so a machine with a fast clock still accepts the proof of a fresh attempt. */
const PROOF_SECONDS = 25 * 60 * 60;
/** The machine cannot check a proof yet, or something in front of its server answered instead. */
const UNREACHABLE: ReadonlySet<number> = new Set([502, 503, 504]);
const KEPT_REPLY_HEADERS = new Set(["content-type", "retry-after"]);

const RELAY_HEADER_PREFIX = "x-t3-relay-";
const DROPPED_HEADERS = new Set([
  "host",
  "content-length",
  "cookie",
  // The machine trusts the trace of a request that carries the cloud's proof.
  "traceparent",
  "tracestate",
  "b3",
]);
const DROPPED_HEADER_PREFIXES = [RELAY_HEADER_PREFIX, "x-b3-"];
const METHODS = ["GET", "POST", "PUT", "PATCH"] as const;

const Held = Schema.Struct({
  method: Schema.Literals(METHODS),
  path: Schema.String,
  hookId: Schema.String,
  headers: Schema.Record(Schema.String, Schema.String),
  bodyBase64: Schema.String,
  receivedAt: Schema.String,
});
type Held = typeof Held.Type;
const HeldJson = Schema.fromJsonString(Held);
const encodeHeld = Schema.encodeEffect(HeldJson);
const decodeHeld = Schema.decodeUnknownEffect(HeldJson);

/** Bound to its row: a request copied to another machine's row does not decrypt. */
export const heldWebhookUse = (rowId: string): SecretUse => ({
  purpose: "cabricode:held-webhook:v1",
  rowId,
});

const isTunnelStreamError = Schema.is(TunnelStreamError);
const isMethod = Schema.is(Schema.Literals(METHODS));

/** The webhook that a request to a tunnel hostname calls, or null for anything else. */
export const parseWebhook = (method: string | undefined, path: string | undefined) => {
  const rawHookId = /^\/api\/hooks\/([^/?#;]+)\/[^/?#;]+(?:\?|$)/.exec(path ?? "")?.[1];
  if (rawHookId === undefined || !isMethod(method)) return null;
  // Dot segments would name another route once the address is put together.
  if (new URL(path!, "http://machine").pathname !== path!.split("?")[0]) return null;
  try {
    return { method, path: path!, hookId: decodeURIComponent(rawHookId) };
  } catch {
    return null;
  }
};

/** Whether the owner asked for it, and the machine has an address of ours at all. */
export const holdsWebhooks = (link: EnvironmentLinks.ActiveLink) =>
  link.holdWebhooksWhileOffline && link.allocation !== null && link.allocation.releasedAt === null;

export interface WebhookReply {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Uint8Array;
}

const reply = (status: number, body: object): WebhookReply => ({
  status,
  headers: { "content-type": "application/json", "cache-control": "no-store" },
  body: Buffer.from(JSON.stringify(body)),
});
export const TOO_LARGE = reply(413, { error: "payload_too_large" });

/** As a visitor, because they ask for it: the cloud's own requests keep the streams left for them. */
const send = (tunnel: Tunnel, request: Parameters<Tunnel["openHttp"]>[0], body: Uint8Array) =>
  Effect.tryPromise({
    try: async (signal): Promise<WebhookReply> => {
      const stream = tunnel.openHttp(request);
      signal.addEventListener("abort", () => stream.destroy(), { once: true });
      stream.end(body);
      const { status, headers } = await stream.response;
      const chunks: Array<Uint8Array> = [];
      let size = 0;
      try {
        for await (const chunk of stream) {
          size += chunk.byteLength;
          if (size > MAX_REPLY_BYTES) break;
          chunks.push(chunk);
        }
      } catch {
        // It has the request by now, whatever became of the rest of its answer.
      }
      const kept = headers.filter(([name]) => KEPT_REPLY_HEADERS.has(name.toLowerCase()));
      return { status, headers: Object.fromEntries(kept), body: Buffer.concat(chunks) };
    },
    catch: (cause) =>
      isTunnelStreamError(cause) ? cause : new TunnelStreamError({ code: "internal_error" }),
  });

// Not past the age that the machine accepts, whenever the row is pruned.
const unexpired = gt(heldWebhooks.receivedAt, sql`now() - interval '24 hours'`);

/** Too old to deliver, or for a machine that is no longer linked. */
export const pruneHeldWebhooks = async (db: CloudDb.CloudDatabase): Promise<void> => {
  const done = db
    .select({ id: heldWebhooks.id })
    .from(heldWebhooks)
    .innerJoin(environmentLinks, eq(environmentLinks.id, heldWebhooks.linkId))
    .where(
      or(
        lte(heldWebhooks.receivedAt, sql`now() - interval '24 hours'`),
        isNotNull(environmentLinks.revokedAt),
      ),
    )
    // Whoever re-encrypts them locks them in another order.
    .for("update", { of: heldWebhooks, skipLocked: true });
  await db.delete(heldWebhooks).where(inArray(heldWebhooks.id, done));
};

export class HeldWebhooks extends Context.Service<
  HeldWebhooks,
  {
    /** By the machine itself, which proved the key that it is linked with. */
    readonly setHolding: (input: {
      readonly environmentId: string;
      readonly publicKey: string;
      readonly enabled: boolean;
      readonly headers: AuditHeaders;
    }) => Effect.Effect<void, CloudDb.CloudDbError>;
    readonly isPending: (input: {
      readonly environmentId: string;
      readonly publicKey: string;
    }) => Effect.Effect<boolean, CloudDb.CloudDbError>;
    /** Passes it on, or keeps it when the machine is away or has earlier ones to come. */
    readonly receive: (
      link: EnvironmentLinks.ActiveLink,
      request: NonNullable<ReturnType<typeof parseWebhook>> & {
        readonly headers: ReadonlyArray<readonly [string, string]>;
        readonly body: Uint8Array;
      },
    ) => Effect.Effect<WebhookReply, CloudDb.CloudDbError>;
    /** Starts on every connected machine that has some. Does not wait for them. */
    readonly deliverPending: Effect.Effect<void, CloudDb.CloudDbError>;
  }
>()("@cabricode/cloud/tunnel/HeldWebhooks") {}

export const layer = Layer.effect(
  HeldWebhooks,
  Effect.gen(function* () {
    const db = yield* CloudDb.CloudDb;
    const config = yield* CloudConfig.CloudConfig;
    const links = yield* EnvironmentLinks.EnvironmentLinks;
    const registry = yield* TunnelRegistry.TunnelRegistry;
    const mint = yield* CloudMintSigner.CloudMintSigner;
    const runFork = yield* FiberSet.makeRuntime();

    /** Null when the machine did not take it. The same id lets it drop one that it did take. */
    const attempt = Effect.fnUntraced(
      function* (link: EnvironmentLinks.ActiveLink, deliveryId: string, held: Held) {
        const tunnel = registry.get(link.endpointKey);
        if (tunnel === undefined) return null;
        const admitted = yield* Effect.promise(() => tunnel.visitorsAdmitted).pipe(
          Effect.timeoutOption(ADMISSION_TIMEOUT),
        );
        if (Option.isNone(admitted)) return null;
        const now = Math.floor((yield* Clock.currentTimeMillis) / 1000);
        const proof = yield* mint.sign({
          typ: RELAY_HOOK_DELIVERY_TYP,
          payload: {
            iss: normalizeRelayIssuer(config.publicOrigin),
            aud: `t3-env:${link.environmentId}`,
            sub: link.environmentId,
            jti: NodeCrypto.randomUUID(),
            iat: now,
            exp: now + PROOF_SECONDS,
            environmentId: link.environmentId,
            deliveryId,
            receivedAt: held.receivedAt,
            hookId: held.hookId,
          },
        });
        const body = Buffer.from(held.bodyBase64, "base64");
        const answer = yield* send(
          tunnel,
          {
            method: held.method,
            path: held.path,
            headers: Object.entries({
              ...held.headers,
              host: new URL(link.endpoint.httpBaseUrl).host,
              "content-length": String(body.byteLength),
              [RELAY_HOOK_DELIVERY_HEADER]: proof,
              [`${RELAY_HEADER_PREFIX}delivery-id`]: deliveryId,
              [`${RELAY_HEADER_PREFIX}received-at`]: held.receivedAt,
            }),
          },
          body,
        );
        return UNREACHABLE.has(answer.status) ? null : answer;
      },
      Effect.timeoutOption(ATTEMPT_TIMEOUT),
      Effect.map(Option.getOrNull),
      Effect.catch((error) =>
        Effect.logWarning("Could not pass a webhook on", { reason: error._tag }).pipe(
          Effect.as(null),
        ),
      ),
    );

    const hasPending = (linkId: string) =>
      db
        .run("find-held-webhook", (tx) =>
          tx
            .select({ id: heldWebhooks.id })
            .from(heldWebhooks)
            .where(and(eq(heldWebhooks.linkId, linkId), unexpired))
            .limit(1),
        )
        .pipe(Effect.map((rows) => rows.length > 0));

    /** False when there is no room, or holding was turned off or the machine unlinked meanwhile. */
    const store = Effect.fnUntraced(function* (linkId: string, id: string, held: Held) {
      const hookKey = NodeCrypto.createHash("sha256").update(held.hookId).digest("base64url");
      const json = yield* Effect.orDie(encodeHeld(held));
      const requestEncrypted = encryptSecret(
        config.authSecret,
        heldWebhookUse(id),
        Redacted.make(json),
      );
      const sizeBytes = Buffer.byteLength(json);
      return yield* db.transaction("hold-webhook", async (tx) => {
        // One at a time for a machine, so that several cannot take the last place.
        const [link] = await tx
          .select({ id: environmentLinks.id })
          .from(environmentLinks)
          .where(
            and(
              eq(environmentLinks.id, linkId),
              environmentLinks.holdWebhooksWhileOffline,
              isNull(environmentLinks.revokedAt),
            ),
          )
          .for("no key update");
        if (!link) return false;
        const [held] = await tx
          .select({
            requests: count(),
            ofHook: count(sql`case when ${heldWebhooks.hookKey} = ${hookKey} then 1 end`),
            bytes: sum(heldWebhooks.sizeBytes).mapWith(Number),
          })
          .from(heldWebhooks)
          .where(and(eq(heldWebhooks.linkId, linkId), unexpired));
        if (
          held!.requests >= MAX_HELD ||
          held!.ofHook >= MAX_HELD_PER_HOOK ||
          (held!.bytes ?? 0) + sizeBytes > MAX_HELD_BYTES
        ) {
          return false;
        }
        await tx.insert(heldWebhooks).values({ id, linkId, hookKey, requestEncrypted, sizeBytes });
        return true;
      });
    });

    const remove = (id: string) =>
      db.run("remove-held-webhook", (tx) => tx.delete(heldWebhooks).where(eq(heldWebhooks.id, id)));

    const deliverTo = Effect.fnUntraced(function* (endpointKey: string) {
      const link = yield* links.getByEndpointKey(endpointKey);
      if (link === null) return;
      /** Hooks that the machine has no time for. The next run asks again, and the others go on. */
      const busy: Array<string> = [];
      for (;;) {
        const [row] = yield* db.run("next-held-webhook", (tx) =>
          tx
            .select()
            .from(heldWebhooks)
            .where(
              and(
                eq(heldWebhooks.linkId, link.id),
                unexpired,
                busy.length > 0 ? notInArray(heldWebhooks.hookKey, busy) : undefined,
              ),
            )
            .orderBy(asc(heldWebhooks.sequence))
            .limit(1),
        );
        if (!row) return;
        const held = yield* Effect.try({
          try: () =>
            decryptSecretWithFallback(
              config.authSecret,
              config.previousAuthSecrets,
              heldWebhookUse(row.id),
              row.requestEncrypted,
            ).plaintext,
          catch: () => "unreadable" as const,
        }).pipe(Effect.flatMap(decodeHeld), Effect.option);
        if (Option.isNone(held)) {
          yield* Effect.logWarning("Dropped a held webhook that cannot be read", { id: row.id });
          yield* remove(row.id);
          continue;
        }
        const answer = yield* attempt(link, row.id, held.value);
        if (answer === null) return;
        if (answer.status === 429 || answer.status >= 500) busy.push(row.hookKey);
        else yield* remove(row.id);
      }
    });

    const delivering = new Set<string>();
    const ofMachine = (input: { readonly environmentId: string; readonly publicKey: string }) =>
      and(
        eq(environmentLinks.environmentId, input.environmentId),
        eq(environmentLinks.environmentPublicKey, input.publicKey),
        isNull(environmentLinks.revokedAt),
      );

    return HeldWebhooks.of({
      setHolding: Effect.fn("HeldWebhooks.setHolding")((input) =>
        db.transaction("set-webhook-holding", async (tx) => {
          const changed = await tx
            .update(environmentLinks)
            .set({ holdWebhooksWhileOffline: input.enabled, updatedAt: sql`now()` })
            .where(
              and(
                ofMachine(input),
                sql`${environmentLinks.holdWebhooksWhileOffline} <> ${input.enabled}`,
              ),
            )
            .returning();
          for (const link of changed) {
            await recordAudit(tx, {
              action: "environment.webhook_holding_changed",
              orgId: link.orgId,
              // The machine asks by itself, as its owner.
              actorUserId: link.ownerUserId,
              targetType: "environment",
              targetId: link.environmentId,
              metadata: { enabled: input.enabled },
              headers: input.headers,
            });
          }
        }),
      ),
      isPending: Effect.fn("HeldWebhooks.isPending")((input) =>
        db
          .run("find-held-webhooks-of-machine", (tx) =>
            tx
              .select({ id: heldWebhooks.id })
              .from(heldWebhooks)
              .innerJoin(environmentLinks, eq(environmentLinks.id, heldWebhooks.linkId))
              .where(and(ofMachine(input), unexpired))
              .limit(1),
          )
          .pipe(Effect.map((rows) => rows.length > 0)),
      ),
      receive: Effect.fn("HeldWebhooks.receive")(function* (link, { headers, body, ...request }) {
        const id = NodeCrypto.randomUUID();
        const kept: Record<string, string> = {};
        for (const [name, value] of headers) {
          const lower = name.toLowerCase();
          // Only the cloud may say when a webhook arrived, or which delivery it is.
          if (
            DROPPED_HEADERS.has(lower) ||
            DROPPED_HEADER_PREFIXES.some((prefix) => lower.startsWith(prefix))
          ) {
            continue;
          }
          kept[lower] = lower in kept ? `${kept[lower]}, ${value}` : value;
        }
        const held: Held = {
          ...request,
          headers: kept,
          bodyBase64: Buffer.from(body).toString("base64"),
          receivedAt: DateTime.formatIso(yield* DateTime.now),
        };
        if (!(yield* hasPending(link.id))) {
          const answer = yield* attempt(link, id, held);
          if (answer !== null) return answer;
        }
        return (yield* store(link.id, id, held))
          ? reply(202, { queued: true })
          : reply(503, { error: "inbox_full" });
      }),
      deliverPending: Effect.gen(function* () {
        const waiting = yield* db.run("list-held-webhooks", (tx) =>
          tx
            .selectDistinct({ endpointKey: environmentLinks.endpointKey })
            .from(heldWebhooks)
            .innerJoin(environmentLinks, eq(environmentLinks.id, heldWebhooks.linkId))
            .where(and(isNull(environmentLinks.revokedAt), unexpired)),
        );
        for (const { endpointKey } of waiting) {
          if (delivering.has(endpointKey) || registry.get(endpointKey) === undefined) continue;
          delivering.add(endpointKey);
          // Apart from the others, so that one slow machine delays nobody else's.
          runFork(
            deliverTo(endpointKey).pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("Delivering held webhooks failed", cause),
              ),
              Effect.ensuring(Effect.sync(() => delivering.delete(endpointKey))),
            ),
          );
        }
      }).pipe(Effect.withSpan("HeldWebhooks.deliverPending")),
    });
  }),
);
