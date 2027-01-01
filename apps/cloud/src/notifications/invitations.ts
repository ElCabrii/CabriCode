import { eq } from "drizzle-orm";

import type { CloudDatabase } from "../db.ts";
import { displayNameOf } from "../multiplayer/displayName.ts";
import { organization, user } from "../persistence/auth-schema.ts";
import { enqueueNotification } from "./enqueue.ts";

export const invitePathOf = (id: string) => `/accept-invitation?id=${id}`;

/** Mails the link that the inviter can also copy. */
export const enqueueInvitation = async (
  tx: CloudDatabase,
  invitation: {
    readonly id: string;
    readonly orgId: string;
    readonly email: string;
    readonly inviterId: string;
  },
): Promise<void> => {
  const { id, orgId, email, inviterId } = invitation;
  const [org] = await tx
    .select({ name: organization.name })
    .from(organization)
    .where(eq(organization.id, orgId));
  const [inviter] = await tx.select({ name: user.name }).from(user).where(eq(user.id, inviterId));
  if (!org || !inviter) return;
  await enqueueNotification(tx, {
    type: "invitation",
    orgId,
    key: `invitation:${id}`,
    userIds: [],
    email,
    title: `Join ${org.name} on CabriCode`,
    body: `${displayNameOf(inviter.name)} invited you to join ${org.name}.`,
    path: invitePathOf(id),
    subject: { kind: "invitation", invitationId: id },
  });
};
