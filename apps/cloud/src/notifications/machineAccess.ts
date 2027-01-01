import { MACHINE_ACCESS_PATH } from "@t3tools/shared/cabricodeNotificationPaths";
import { and, eq, isNull } from "drizzle-orm";

import type { CloudDatabase } from "../db.ts";
import { isActiveGrant } from "../environments/EnvironmentGrants.ts";
import { displayNameOf } from "../multiplayer/displayName.ts";
import { user } from "../persistence/auth-schema.ts";
import { environmentGrants, environmentLinks } from "../persistence/schema.ts";
import { enqueueNotification } from "./enqueue.ts";

/** Tells a machine's owner that somebody else let people use it. Call it last. */
export const enqueueMachineAccess = async (
  tx: CloudDatabase,
  input: {
    readonly grant: typeof environmentGrants.$inferSelect;
    readonly ownerUserId: string;
    readonly actorUserId: string;
    readonly teamName: string | undefined;
  },
): Promise<void> => {
  const { grant, ownerUserId, actorUserId, teamName } = input;
  if (ownerUserId === actorUserId) return;
  const nameOf = async (id: string) => {
    const [found] = await tx.select({ name: user.name }).from(user).where(eq(user.id, id));
    return displayNameOf(found?.name ?? "");
  };
  const [machine] = await tx
    .select({ label: environmentLinks.environmentLabel })
    .from(environmentLinks)
    .where(
      and(
        eq(environmentLinks.orgId, grant.orgId),
        eq(environmentLinks.environmentId, grant.environmentId),
        isNull(environmentLinks.revokedAt),
      ),
    );
  const who =
    grant.subjectType === "user"
      ? await nameOf(grant.subjectId)
      : grant.subjectType === "team"
        ? `The team ${teamName ?? ""}`.trim()
        : `Everyone with the role ${grant.subjectId}`;
  await enqueueNotification(tx, {
    type: "machine_access",
    orgId: grant.orgId,
    key: `grant:${grant.id}`,
    userIds: [ownerUserId],
    actorUserId,
    title: `${await nameOf(actorUserId)} shared your machine`,
    body: `${who} can now use ${machine?.label ?? "it"} (${grant.accessLevel}).`,
    path: MACHINE_ACCESS_PATH,
    subject: { kind: "grant", grantId: grant.id },
  });
};

/** Whether the grant still holds on a machine of theirs. */
export const isGrantOnOwnMachine = async (tx: CloudDatabase, userId: string, grantId: string) => {
  const rows = await tx
    .select({ id: environmentGrants.id })
    .from(environmentGrants)
    .innerJoin(
      environmentLinks,
      and(
        eq(environmentLinks.orgId, environmentGrants.orgId),
        eq(environmentLinks.environmentId, environmentGrants.environmentId),
        eq(environmentLinks.ownerUserId, userId),
        isNull(environmentLinks.revokedAt),
      ),
    )
    .where(and(eq(environmentGrants.id, grantId), isActiveGrant));
  return rows.length > 0;
};
