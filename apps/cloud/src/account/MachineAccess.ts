import type {
  CabriCodeMachineAccess,
  CabriCodeNotFoundError,
  CabriCodeOrgId,
  CabriCodeSignInFacts,
} from "@t3tools/contracts/cabricodeCloud";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { and, asc, eq, inArray, isNull, ne, notExists, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { loadAdminPrincipal } from "../admin/AdminAuth.ts";
import * as AdminService from "../admin/AdminService.ts";
import { notFound } from "../admin/guards.ts";
import type { AuditHeaders } from "../auth/audit.ts";
import * as CloudDb from "../db.ts";
import { isActiveGrant } from "../environments/EnvironmentGrants.ts";
import { displayNameOf } from "../multiplayer/displayName.ts";
import { organization, user } from "../persistence/auth-schema.ts";
import { environmentGrants, environmentLinks, teams } from "../persistence/schema.ts";

export interface MachineOwner {
  readonly userId: string;
  readonly signIn: CabriCodeSignInFacts | null;
  readonly headers: AuditHeaders;
}

/** Who else may use the caller's own machines. The dashboard is only for administrators. */
export class MachineAccess extends Context.Service<
  MachineAccess,
  {
    readonly list: (
      owner: MachineOwner,
    ) => Effect.Effect<ReadonlyArray<CabriCodeMachineAccess>, CloudDb.CloudDbError>;
    /** A grant on anyone else's machine is not found, even for an administrator. */
    readonly revoke: (
      owner: MachineOwner,
      grantId: string,
    ) => Effect.Effect<void, CabriCodeNotFoundError | CloudDb.CloudDbError>;
  }
>()("@cabricode/cloud/account/MachineAccess") {}

/**
 * The machines that the person alone has linked under their id, in orgs that accept the person's
 * sign-in. A grant names the id, so with two links it would not be theirs to show.
 */
const selectOwnMachines = (
  tx: CloudDb.CloudDatabase,
  userId: string,
  orgIds: ReadonlyArray<string>,
) => {
  const other = alias(environmentLinks, "other_link");
  return tx
    .select({
      environmentId: environmentLinks.environmentId,
      label: environmentLinks.environmentLabel,
      organizationId: environmentLinks.orgId,
      organizationName: organization.name,
    })
    .from(environmentLinks)
    .innerJoin(organization, eq(organization.id, environmentLinks.orgId))
    .where(
      and(
        eq(environmentLinks.ownerUserId, userId),
        isNull(environmentLinks.revokedAt),
        inArray(environmentLinks.orgId, [...orgIds]),
        notExists(
          tx
            .select({ id: other.id })
            .from(other)
            .where(
              and(
                eq(other.orgId, environmentLinks.orgId),
                eq(other.environmentId, environmentLinks.environmentId),
                ne(other.ownerUserId, userId),
                isNull(other.revokedAt),
              ),
            ),
        ),
      ),
    )
    .orderBy(asc(environmentLinks.environmentLabel), asc(environmentLinks.id));
};

export const layer = Layer.effect(
  MachineAccess,
  Effect.gen(function* () {
    const db = yield* CloudDb.CloudDb;
    const admin = yield* AdminService.AdminService;

    const load = (owner: MachineOwner) =>
      db.run("list-machine-access", async (tx) => {
        const principal = await loadAdminPrincipal(tx, owner.userId, owner.signIn);
        const orgIds = principal?.orgMemberships.map(({ orgId }) => orgId) ?? [];
        const machines = await selectOwnMachines(tx, owner.userId, orgIds);
        const grantor = alias(user, "grantor");
        const grants =
          machines.length === 0
            ? []
            : await tx
                .select({
                  grant: environmentGrants,
                  userName: user.name,
                  teamName: teams.name,
                  grantedByName: grantor.name,
                })
                .from(environmentGrants)
                .leftJoin(
                  user,
                  and(
                    eq(environmentGrants.subjectType, "user"),
                    eq(user.id, environmentGrants.subjectId),
                  ),
                )
                .leftJoin(
                  teams,
                  and(
                    eq(environmentGrants.subjectType, "team"),
                    sql`${teams.id}::text = ${environmentGrants.subjectId}`,
                  ),
                )
                .leftJoin(grantor, eq(grantor.id, environmentGrants.grantedByUserId))
                .where(
                  and(
                    isActiveGrant,
                    inArray(environmentGrants.orgId, orgIds),
                    inArray(
                      environmentGrants.environmentId,
                      machines.map(({ environmentId }) => environmentId),
                    ),
                  ),
                )
                .orderBy(asc(environmentGrants.createdAt), asc(environmentGrants.id));
        return {
          principal,
          machines: machines.map((machine): CabriCodeMachineAccess => ({
            ...machine,
            environmentId: EnvironmentId.make(machine.environmentId),
            organizationId: machine.organizationId as CabriCodeOrgId,
            grants: grants
              .filter(
                ({ grant }) =>
                  grant.orgId === machine.organizationId &&
                  grant.environmentId === machine.environmentId,
              )
              .map(({ grant, userName, teamName, grantedByName }) => ({
                id: grant.id,
                subjectType: grant.subjectType,
                subjectLabel:
                  grant.subjectType === "user"
                    ? displayNameOf(userName ?? "")
                    : (teamName ?? grant.subjectId),
                accessLevel: grant.accessLevel,
                createdAt: grant.createdAt.toISOString(),
                expiresAt: grant.expiresAt?.toISOString() ?? null,
                grantedByName: grantedByName === null ? null : displayNameOf(grantedByName),
              })),
          })),
        };
      });

    return MachineAccess.of({
      list: Effect.fn("MachineAccess.list")((owner) =>
        load(owner).pipe(Effect.map(({ machines }) => machines)),
      ),
      revoke: Effect.fn("MachineAccess.revoke")(function* (owner, grantId) {
        const { principal, machines } = yield* load(owner);
        const machine = machines.find(({ grants }) => grants.some(({ id }) => id === grantId));
        if (principal === null || !machine) return yield* notFound("Grant");
        yield* admin
          .revokeGrant(
            { principal, headers: owner.headers },
            { orgId: machine.organizationId, environmentId: machine.environmentId, grantId },
          )
          .pipe(
            // The machine or their access went away meanwhile.
            Effect.catchTags({
              CabriCodeForbiddenError: () => Effect.fail(notFound("Grant")),
            }),
          );
      }),
    });
  }),
);
