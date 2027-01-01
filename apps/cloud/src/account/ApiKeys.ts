// oxlint-disable effecttsgo/node-builtin-import -- makes the key that a transaction stores the hash of.
import * as NodeCrypto from "node:crypto";

import { defaultKeyHasher } from "@better-auth/api-key";
import {
  type CabriCodeApiKey,
  type CabriCodeApiKeyCreated,
  type CabriCodeApiKeyCreateInput,
  CabriCodeAuthError,
  type CabriCodeConflictError,
  CabriCodeForbiddenError,
  type CabriCodeNotFoundError,
} from "@t3tools/contracts/cabricodeCloud";
import { and, count, desc, eq, gt, isNull, or, sql } from "drizzle-orm";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";

import { conflict, makeTransaction, notFound } from "../admin/guards.ts";
import { recordAudit } from "../auth/audit.ts";
import { API_KEY_PREFIX, API_KEY_START_LENGTH, refusesApiKeysOf } from "../auth/auth.ts";
import { findRefusingOrgs, orgPolicyError, signInOf } from "../auth/orgAccessPolicy.ts";
import { API_KEYS_DISABLED } from "../auth/orgSettings.ts";
import * as CloudDb from "../db.ts";
import { apikey, session } from "../persistence/auth-schema.ts";
import type { AccountCaller } from "./AccountService.ts";

const MAX_PER_PERSON = 50;

/** People's own keys for scripts. Better Auth checks them, so its table and hash are used. */
export class ApiKeys extends Context.Service<
  ApiKeys,
  {
    readonly list: (
      caller: AccountCaller,
    ) => Effect.Effect<ReadonlyArray<CabriCodeApiKey>, CloudDb.CloudDbError>;
    readonly create: (
      caller: AccountCaller,
      input: CabriCodeApiKeyCreateInput,
    ) => Effect.Effect<
      CabriCodeApiKeyCreated,
      CabriCodeAuthError | CabriCodeForbiddenError | CabriCodeConflictError | CloudDb.CloudDbError
    >;
    /** Someone else's key is not found. */
    readonly revoke: (
      caller: AccountCaller,
      apiKeyId: string,
    ) => Effect.Effect<void, CabriCodeNotFoundError | CloudDb.CloudDbError>;
  }
>()("@cabricode/cloud/account/ApiKeys") {}

const isLive = and(
  eq(apikey.enabled, true),
  or(isNull(apikey.expiresAt), gt(apikey.expiresAt, CloudDb.utcNow)),
);

const toApiKey = (row: typeof apikey.$inferSelect): CabriCodeApiKey => ({
  id: row.id,
  name: row.name ?? "",
  start: row.start ?? "",
  createdAt: row.createdAt.toISOString(),
  lastUsedAt: row.lastRequest?.toISOString() ?? null,
  expiresAt: row.expiresAt?.toISOString() ?? null,
});

export const layer = Layer.effect(
  ApiKeys,
  Effect.gen(function* () {
    const db = yield* CloudDb.CloudDb;
    const transaction = makeTransaction(db);
    return ApiKeys.of({
      list: Effect.fn("ApiKeys.list")((caller) =>
        db
          .run("list-api-keys", (tx) =>
            tx
              .select()
              .from(apikey)
              .where(and(eq(apikey.referenceId, caller.userId), isLive))
              .orderBy(desc(apikey.createdAt), desc(apikey.id)),
          )
          .pipe(Effect.map((rows) => rows.map(toApiKey))),
      ),

      create: Effect.fn("ApiKeys.create")(function* (caller, { name, expiresInDays }) {
        const { userId, sessionId, headers } = caller;
        const key = `${API_KEY_PREFIX}${NodeCrypto.randomBytes(48).toString("base64url")}`;
        const hash = yield* Effect.promise(() => defaultKeyHasher(key));
        const stored = yield* transaction("create-api-key", async (tx) => {
          // Ending the session, as a new password does, waits for the key and then deletes it.
          const [held] = await tx
            .select()
            .from(session)
            .where(and(eq(session.id, sessionId), eq(session.userId, userId)))
            .for("share");
          if (!held) return new CabriCodeAuthError({ detail: "Sign in to continue." });
          // A key reaches every org of theirs, and nobody can tell how its owner had signed in.
          const [refusing] = await findRefusingOrgs(tx, userId, signInOf(held));
          if (refusing) return orgPolicyError(refusing.code);
          const orgId = held.activeOrganizationId;
          if (orgId !== null && (await refusesApiKeysOf(tx, userId, orgId))) {
            return new CabriCodeForbiddenError({ detail: API_KEYS_DISABLED });
          }
          const [existing] = await tx
            .select({ total: count() })
            .from(apikey)
            .where(and(eq(apikey.referenceId, userId), isLive));
          if (existing!.total >= MAX_PER_PERSON) {
            return conflict(`You have ${MAX_PER_PERSON} API keys. Revoke one that you do not use.`);
          }
          const [created] = await tx
            .insert(apikey)
            .values({
              id: NodeCrypto.randomUUID(),
              name,
              prefix: API_KEY_PREFIX,
              start: key.slice(0, API_KEY_START_LENGTH),
              referenceId: userId,
              key: hash,
              expiresAt:
                expiresInDays === undefined
                  ? null
                  : sql`${CloudDb.utcNow} + make_interval(days => ${expiresInDays}::int)`,
              createdAt: CloudDb.utcNow,
              updatedAt: CloudDb.utcNow,
            })
            .returning();
          await recordAudit(tx, {
            action: "api_key.created",
            actorUserId: userId,
            targetType: "api_key",
            targetId: created!.id,
            metadata: { name, expiresAt: created!.expiresAt?.toISOString() ?? null },
            headers,
          });
          return created!;
        });
        return { apiKey: toApiKey(stored), key: Redacted.make(key) };
      }),

      revoke: Effect.fn("ApiKeys.revoke")(({ userId, headers }, apiKeyId) =>
        transaction("revoke-api-key", async (tx) => {
          const [revoked] = await tx
            .delete(apikey)
            .where(and(eq(apikey.id, apiKeyId), eq(apikey.referenceId, userId)))
            .returning({ name: apikey.name });
          if (!revoked) return notFound("API key");
          await recordAudit(tx, {
            action: "api_key.revoked",
            actorUserId: userId,
            targetType: "api_key",
            targetId: apiKeyId,
            metadata: revoked,
            headers,
          });
          return undefined;
        }),
      ),
    });
  }),
);
