// oxlint-disable effecttsgo/node-builtin-import -- makes ids inside database transactions, which run outside Effect.
import * as NodeCrypto from "node:crypto";

import type {
  CabriCodeOrgSecret,
  CabriCodeOrgSecretSaveInput,
} from "@t3tools/contracts/cabricodeAdmin";
import {
  type CabriCodeConflictError,
  type CabriCodeForbiddenError,
  type CabriCodeNotFoundError,
  type CabriCodeOrgId,
  type CabriCodeValidationError,
  RESERVED_PROVIDER_ENV_VAR,
} from "@t3tools/contracts/cabricodeCloud";
import { and, asc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";

import {
  type AdminCaller,
  conflict,
  invalid,
  isRefusal,
  lockActiveHolder,
  lockActiveOrg,
  lockMemberships,
  lockManager,
  lockTeam,
  makeRequireOrg,
  makeTransaction,
  notFound,
} from "../admin/guards.ts";
import { recordAudit } from "../auth/audit.ts";
import { decryptSecretWithFallback, encryptSecret } from "../auth/secretCrypto.ts";
import * as CloudConfig from "../config.ts";
import * as CloudDb from "../db.ts";
import { orgSecrets, teamMembers, teams } from "../persistence/schema.ts";

const MAX_SECRETS = 100;

/** Bound to its row: a secret copied to another org's or team's row does not decrypt. */
export const orgSecretUse = (id: string) => ({ purpose: "cabricode-org-secret", rowId: id });

type ReadError = CabriCodeForbiddenError | CabriCodeNotFoundError | CloudDb.CloudDbError;
type WriteError = ReadError | CabriCodeConflictError;

/** Secrets of an org and of its teams, for their sandboxes. No answer ever holds one. */
export class OrgSecrets extends Context.Service<
  OrgSecrets,
  {
    readonly list: (
      caller: AdminCaller,
      orgId: CabriCodeOrgId,
    ) => Effect.Effect<ReadonlyArray<CabriCodeOrgSecret>, ReadError>;
    /** Replaces the secret of the same name. */
    readonly save: (
      caller: AdminCaller,
      orgId: CabriCodeOrgId,
      input: CabriCodeOrgSecretSaveInput,
    ) => Effect.Effect<CabriCodeOrgSecret, WriteError | CabriCodeValidationError>;
    readonly delete: (
      caller: AdminCaller,
      target: { readonly orgId: CabriCodeOrgId; readonly secretId: string },
    ) => Effect.Effect<void, WriteError>;
  }
>()("@cabricode/cloud/sandboxes/OrgSecrets") {}

type Row = typeof orgSecrets.$inferSelect;

const toSecret = (row: Row, teamName: string | null): CabriCodeOrgSecret => ({
  id: row.id,
  teamId: row.teamId,
  teamName,
  envVarName: row.envVarName,
  createdAt: row.createdAt.toISOString(),
  updatedAt: row.updatedAt.toISOString(),
});

/**
 * In plain text, by environment variable, for the provisioner of a sandbox that this member
 * launches: the org's, and those of the member's teams, which win over the org's. Of two teams, the
 * first by name wins, so that it is the same one each time.
 */
export const readOrgEnv = async (
  tx: CloudDb.CloudDatabase,
  { authSecret, previousAuthSecrets }: CloudConfig.AuthSecrets,
  { orgId, userId }: { readonly orgId: string; readonly userId: string },
) => {
  const rows = await tx
    .select({ secret: orgSecrets })
    .from(orgSecrets)
    .leftJoin(teams, eq(teams.id, orgSecrets.teamId))
    .where(
      and(
        eq(orgSecrets.orgId, orgId),
        or(
          isNull(orgSecrets.teamId),
          inArray(
            orgSecrets.teamId,
            tx
              .select({ teamId: teamMembers.teamId })
              .from(teamMembers)
              .where(eq(teamMembers.userId, userId)),
          ),
        ),
      ),
    )
    .orderBy(sql`${teams.name} nulls last`, asc(orgSecrets.teamId));
  const env: Record<string, string> = {};
  for (const { secret } of rows) {
    if (Object.hasOwn(env, secret.envVarName)) continue;
    try {
      env[secret.envVarName] = decryptSecretWithFallback(
        authSecret,
        previousAuthSecrets,
        orgSecretUse(secret.id),
        secret.secretEncrypted,
      ).plaintext;
    } catch {
      return conflict(
        `The organization's secret ${secret.envVarName} cannot be read. An administrator has to save it again.`,
      );
    }
  }
  return env;
};

export const layer = Layer.effect(
  OrgSecrets,
  Effect.gen(function* () {
    const db = yield* CloudDb.CloudDb;
    const { authSecret } = yield* CloudConfig.CloudConfig;
    const requireOrg = makeRequireOrg(db);
    const transaction = makeTransaction(db);

    const audit = (
      tx: CloudDb.CloudDatabase,
      caller: AdminCaller,
      action: "saved" | "deleted",
      row: Row,
    ) =>
      recordAudit(tx, {
        action: `org_secret.${action}`,
        orgId: row.orgId,
        actorUserId: caller.principal.userId,
        targetType: "org_secret",
        targetId: row.id,
        metadata: { envVarName: row.envVarName, teamId: row.teamId },
        headers: caller.headers,
      });

    return OrgSecrets.of({
      list: Effect.fn("OrgSecrets.list")(function* (caller, orgId) {
        yield* requireOrg(caller, orgId);
        const rows = yield* db.run("list-org-secrets", (tx) =>
          tx
            .select({ secret: orgSecrets, teamName: teams.name })
            .from(orgSecrets)
            .leftJoin(teams, eq(teams.id, orgSecrets.teamId))
            .where(eq(orgSecrets.orgId, orgId))
            .orderBy(asc(orgSecrets.envVarName), sql`${teams.name} nulls first`),
        );
        return rows.map(({ secret, teamName }) => toSecret(secret, teamName));
      }),

      save: Effect.fn("OrgSecrets.save")(function* (caller, orgId, input) {
        yield* requireOrg(caller, orgId);
        const { envVarName, secret, teamId = null } = input;
        if (RESERVED_PROVIDER_ENV_VAR.test(envVarName)) {
          return yield* invalid(`${envVarName} is reserved and cannot be used for a secret.`);
        }
        if (/[\r\n\0]/.test(Redacted.value(secret))) {
          return yield* invalid("A secret has to be a single line.");
        }
        return yield* transaction("admin-save-org-secret", async (tx) => {
          // One at a time in an org, or two could both take the last free place.
          const suspended = await lockActiveOrg(tx, orgId, "no key update");
          if (suspended) return suspended;
          await lockMemberships(tx, orgId, [caller.principal.userId]);
          const team = teamId === null ? null : await lockTeam(tx, { orgId, teamId }, "share");
          if (team === undefined) return notFound("Team");
          const current = await lockManager(tx, caller, orgId);
          if (isRefusal(current)) return current;
          const held = await tx
            .select({
              id: orgSecrets.id,
              teamId: orgSecrets.teamId,
              envVarName: orgSecrets.envVarName,
            })
            .from(orgSecrets)
            .where(eq(orgSecrets.orgId, orgId));
          const existing = held.find(
            (each) => each.envVarName === envVarName && each.teamId === teamId,
          );
          if (!existing && held.length >= MAX_SECRETS) {
            return conflict(`An organization holds at most ${MAX_SECRETS} secrets.`);
          }
          const id = existing?.id ?? NodeCrypto.randomUUID();
          const secretEncrypted = encryptSecret(authSecret, orgSecretUse(id), secret);
          const [row] = await tx
            .insert(orgSecrets)
            .values({ id, orgId, teamId, envVarName, secretEncrypted })
            .onConflictDoUpdate({
              target: orgSecrets.id,
              set: { secretEncrypted, updatedAt: sql`now()` },
            })
            .returning();
          await audit(tx, caller, "saved", row!);
          return toSecret(row!, team?.name ?? null);
        });
      }),

      delete: Effect.fn("OrgSecrets.delete")(function* (caller, { orgId, secretId }) {
        yield* requireOrg(caller, orgId);
        yield* transaction("admin-delete-org-secret", async (tx) => {
          const current = await lockActiveHolder(tx, caller, orgId);
          if (isRefusal(current)) return current;
          const [row] = await tx
            .delete(orgSecrets)
            .where(and(eq(orgSecrets.id, secretId), eq(orgSecrets.orgId, orgId)))
            .returning();
          if (!row) return notFound("Secret");
          await audit(tx, caller, "deleted", row);
          return undefined;
        });
      }),
    });
  }),
);
