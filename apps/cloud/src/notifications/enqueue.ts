// oxlint-disable effecttsgo/node-builtin-import -- hashes inside database transactions, which run outside Effect.
import * as NodeCrypto from "node:crypto";

import type {
  CabriCodeNotificationChannel,
  CabriCodeNotificationType,
} from "@t3tools/contracts/cabricodeNotifications";
import type { RelayAgentAwarenessPreferences } from "@t3tools/contracts/relay";
import { and, eq, inArray, isNotNull, sql } from "drizzle-orm";

import type { CloudDatabase } from "../db.ts";
import { user } from "../persistence/auth-schema.ts";
import {
  notificationDevices,
  notificationPreferences,
  notifications,
  type NotificationSubject,
} from "../persistence/schema.ts";
import { NOTIFICATION_DEFAULTS } from "./preferences.ts";

const MAX_TEXT_LENGTH = 120;
/** PostgreSQL takes 65,535 parameters in a statement. */
const ROWS_AT_ONCE = 1_000;

/** One line of title length: what services of others get to see of anything. */
const toLine = (text: string) => {
  const characters = Array.from(text.replace(/\s+/g, " ").trim().toWellFormed());
  return characters.length <= MAX_TEXT_LENGTH
    ? characters.join("")
    : `${characters
        .slice(0, MAX_TEXT_LENGTH - 1)
        .join("")
        .trimEnd()}…`;
};

export interface NotificationEvent {
  readonly type: CabriCodeNotificationType;
  readonly orgId: string;
  /** Names the event. The same one is never queued twice for anyone. */
  readonly key: string;
  readonly userIds: ReadonlyArray<string>;
  /** Did it, so needs no telling. */
  readonly actorUserId?: string | null;
  /** Someone to mail who may have no account. */
  readonly email?: string;
  /** Titles and names only. What people wrote stays in the cloud, as services of others see this. */
  readonly title: string;
  readonly body: string;
  /** Where it leads, in every app. */
  readonly path: string;
  readonly subject: NotificationSubject;
  /** The switch of a phone's own that has to be on. */
  readonly phoneSwitch?: Exclude<
    keyof RelayAgentAwarenessPreferences,
    "liveActivitiesEnabled" | "liveActivityEnvironmentId" | "notificationsEnabled"
  >;
}

/**
 * Queues an event for the devices and mailboxes of its people, in the transaction that records it.
 * Call it last there. Whoever lost access before it goes out gets nothing.
 */
export const enqueueNotification = async (
  tx: CloudDatabase,
  event: NotificationEvent,
): Promise<void> => {
  const { type, orgId, key, email, path, subject, phoneSwitch } = event;
  const invitee =
    email === undefined
      ? undefined
      : (
          await tx
            .select({ id: user.id })
            .from(user)
            .where(eq(sql`lower(${user.email})`, email.toLowerCase()))
        )[0]?.id;
  const userIds = [...new Set(event.userIds)].filter((id) => id !== event.actorUserId);
  const people = invitee === undefined ? userIds : [invitee];
  const chosen =
    people.length === 0
      ? []
      : await tx
          .select()
          .from(notificationPreferences)
          .where(
            and(
              inArray(notificationPreferences.userId, people),
              eq(notificationPreferences.type, type),
            ),
          );
  const wants = (channel: CabriCodeNotificationChannel, userId: string | undefined) => {
    const byDefault = NOTIFICATION_DEFAULTS[type][channel];
    const choice = chosen.find((row) => row.userId === userId && row.channel === channel);
    return byDefault !== null && (choice?.enabled ?? byDefault);
  };

  const pushed = userIds.filter((id) => wants("push", id));
  const devices =
    pushed.length === 0
      ? []
      : await tx
          .select({
            id: notificationDevices.id,
            userId: notificationDevices.userId,
            registration: notificationDevices.registration,
          })
          .from(notificationDevices)
          .where(
            and(
              inArray(notificationDevices.userId, pushed),
              isNotNull(notificationDevices.address),
            ),
          );

  const row = (
    channel: CabriCodeNotificationChannel,
    target: Pick<typeof notifications.$inferInsert, "userId" | "deviceId" | "email">,
  ) => ({
    type,
    channel,
    ...target,
    orgId,
    dedupeKey: NodeCrypto.createHash("sha256")
      .update(JSON.stringify([key, channel, target.deviceId ?? target.userId ?? target.email]))
      .digest("base64url"),
    title: toLine(event.title),
    body: toLine(event.body),
    path,
    subject,
  });
  const rows = [
    ...devices
      .filter(
        ({ registration }) =>
          registration === null ||
          (registration.preferences.notificationsEnabled &&
            (phoneSwitch === undefined || registration.preferences[phoneSwitch])),
      )
      .map(({ id, userId }) => row("push", { userId, deviceId: id })),
    ...userIds.filter((id) => wants("email", id)).map((userId) => row("email", { userId })),
    ...(email !== undefined && wants("email", invitee) ? [row("email", { email })] : []),
  ]
    // In one order for everyone, or two that queue the same could wait for each other.
    .toSorted((a, b) => (a.dedupeKey < b.dedupeKey ? -1 : 1));
  for (let start = 0; start < rows.length; start += ROWS_AT_ONCE) {
    await tx
      .insert(notifications)
      .values(rows.slice(start, start + ROWS_AT_ONCE))
      .onConflictDoNothing({ target: notifications.dedupeKey });
  }
};
