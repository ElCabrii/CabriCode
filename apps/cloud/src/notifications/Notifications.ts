// oxlint-disable effecttsgo/node-builtin-import -- hashes inside database transactions, which run outside Effect.
import * as NodeCrypto from "node:crypto";

import {
  CabriCodeValidationError,
  type CabriCodeRateLimitError,
} from "@t3tools/contracts/cabricodeCloud";
import type {
  CabriCodeNotificationChannel,
  CabriCodeNotificationPreferenceInput,
  CabriCodeNotificationSettings,
  CabriCodeWebPushSubscription,
} from "@t3tools/contracts/cabricodeNotifications";
import type {
  RelayAgentActivityState,
  RelayClientDeviceRecord,
  RelayDeviceRegistrationRequest,
} from "@t3tools/contracts/relay";
import { threadPath } from "@t3tools/shared/cabricodeNotificationPaths";
import { and, asc, desc, eq, inArray, isNull, lt, lte, ne, or, sql } from "drizzle-orm";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";

import { type Reach, sendRequest, webhookUrlProblem } from "../admin/webhookRequest.ts";
import { findPendingInvitation } from "../auth/auth.ts";
import { isGrantOnOwnMachine } from "./machineAccess.ts";
import { findRefusingOrgs, signInOf } from "../auth/orgAccessPolicy.ts";
import { highestOrgRole, isActiveUser } from "../auth/organizations.ts";
import { decryptSecretWithFallback, encryptSecret, type SecretUse } from "../auth/secretCrypto.ts";
import * as CloudConfig from "../config.ts";
import * as CloudDb from "../db.ts";
import { findOrgEnvironmentAccess } from "../environments/EnvironmentGrants.ts";
import { selectActiveLinks } from "../environments/EnvironmentLinks.ts";
import { sentTo } from "../multiplayer/Handoffs.ts";
import { placeOf } from "../outboundAddress.ts";
import { member, organization, session, user } from "../persistence/auth-schema.ts";
import {
  environmentLinks,
  issueAssignees,
  issues,
  notificationDevices,
  notificationPreferences,
  notifications,
  orgBudgets,
  threadHandoffs,
  vapidKeys,
} from "../persistence/schema.ts";
import { consumeRateLimit, enforceRateLimit, hashSubject } from "../rateLimits.ts";
import { enqueueNotification } from "./enqueue.ts";
import * as Mailer from "./Mailer.ts";
import * as PhonePush from "./PhonePush.ts";
import { NOTIFICATION_DEFAULTS, notificationTypes } from "./preferences.ts";
import { encryptWebPush, generateVapidKeys, signVapid } from "./webPush.ts";

/** The wait after each failed attempt. The one after the last of these is the final one. */
const RETRY_SECONDS = [10, 30, 120, 600];
/** Longer than any attempt takes. One that a restart cut short is made again after it. */
const LEASE = sql`now() + interval '60 seconds'`;
/** Mail servers take few connections from one sender. */
const AT_ONCE: Record<CabriCodeNotificationChannel, number> = { push: 50, email: 5 };
/** After that it is no news, for example once the cloud was down. */
const MAX_AGE_HOURS: Record<CabriCodeNotificationChannel, number> = { push: 1, email: 24 };
/** What one person gets in an hour at most, whatever happens. */
const MAX_PER_HOUR: Record<CabriCodeNotificationChannel, number> = { push: 120, email: 30 };
const MAX_INVITATIONS_PER_DAY = 5;
const MAX_DEVICES = 20;
const RETENTION_DAYS = 7;
/** An older result is a repeat, such as one that a machine sends after it was linked again. */
const RESULT_FRESH_MS = 2 * 60 * 1_000;
const WEB_PUSH_TTL_SECONDS = 3_600;
const VAPID_KEY_ID = "web-push";

const AGENT_EVENTS = {
  waiting_for_approval: {
    type: "agent_needs_you",
    status: "Waiting for your approval",
    phoneSwitch: "notifyOnApproval",
  },
  waiting_for_input: {
    type: "agent_needs_you",
    status: "Waiting for your answer",
    phoneSwitch: "notifyOnInput",
  },
  completed: { type: "agent_finished", status: "Finished", phoneSwitch: "notifyOnCompletion" },
  failed: { type: "agent_failed", status: "Failed", phoneSwitch: "notifyOnFailure" },
} as const;
const agentEventOf = (phase: RelayAgentActivityState["phase"]) =>
  Object.hasOwn(AGENT_EVENTS, phase) ? AGENT_EVENTS[phase as keyof typeof AGENT_EVENTS] : undefined;

/** Someone with the session that a device hangs on: the device goes when the session does. */
export interface DeviceOwner {
  readonly userId: string;
  readonly sessionId: string;
}

/** Tells people what happened while they look elsewhere. `enqueueNotification` is what queues it. */
export class Notifications extends Context.Service<
  Notifications,
  {
    readonly settings: (
      userId: string,
    ) => Effect.Effect<CabriCodeNotificationSettings, CloudDb.CloudDbError>;
    readonly setPreference: (
      userId: string,
      input: CabriCodeNotificationPreferenceInput,
    ) => Effect.Effect<
      CabriCodeNotificationSettings,
      CabriCodeValidationError | CloudDb.CloudDbError
    >;
    readonly subscribeWebPush: (
      owner: DeviceOwner,
      subscription: CabriCodeWebPushSubscription,
    ) => Effect.Effect<
      void,
      CabriCodeValidationError | CabriCodeRateLimitError | CloudDb.CloudDbError
    >;
    readonly unsubscribeWebPush: (
      userId: string,
      endpoint: string,
    ) => Effect.Effect<void, CloudDb.CloudDbError>;
    readonly registerPhone: (
      owner: DeviceOwner,
      request: RelayDeviceRegistrationRequest,
    ) => Effect.Effect<void, CloudDb.CloudDbError>;
    readonly unregisterPhone: (
      userId: string,
      deviceId: string,
    ) => Effect.Effect<void, CloudDb.CloudDbError>;
    readonly listPhones: (
      userId: string,
    ) => Effect.Effect<ReadonlyArray<RelayClientDeviceRecord>, CloudDb.CloudDbError>;
    /** Null is what a machine sends for a thread that has nothing to say any more. */
    readonly publishActivity: (input: {
      readonly environmentId: string;
      readonly environmentPublicKey: string;
      readonly threadId: string;
      readonly state: RelayAgentActivityState | null;
    }) => Effect.Effect<void, CloudDb.CloudDbError>;
    /** Attempts what is due now in one channel, until nothing is. */
    readonly deliverPending: (
      channel: CabriCodeNotificationChannel,
    ) => Effect.Effect<void, CloudDb.CloudDbError>;
  }
>()("@cabricode/cloud/notifications/Notifications") {}

/** Never ends. Each channel has rounds of its own, so a mail server that hangs holds up no push. */
export const deliverNotifications = Effect.flatMap(Notifications, ({ deliverPending }) =>
  Effect.forEach(
    ["push", "email"] as const,
    (channel) =>
      deliverPending(channel).pipe(
        Effect.catchCause((cause) => Effect.logWarning("Delivering notifications failed", cause)),
        Effect.repeat(Schedule.spaced("3 seconds")),
      ),
    { concurrency: "unbounded", discard: true },
  ),
);

export const pruneNotifications = async (db: CloudDb.CloudDatabase): Promise<void> => {
  await db
    .delete(notifications)
    .where(lt(notifications.createdAt, sql`now() - make_interval(days => ${RETENTION_DAYS}::int)`));
};

export const vapidKeyUse = (rowId: string): SecretUse => ({
  purpose: "cabricode:vapid-key:v1",
  rowId,
});

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const hash = (text: string) => NodeCrypto.createHash("sha256").update(text).digest("base64url");
const webDeviceId = hash;

type QueuedRow = typeof notifications.$inferSelect;
type Recipient =
  | { readonly kind: "device"; readonly device: typeof notificationDevices.$inferSelect }
  | { readonly kind: "mailbox"; readonly address: string };

/** A reason not to send it at all, in a few words for whoever reads the table. */
class Dropped {
  readonly reason: string;
  constructor(reason: string) {
    this.reason = reason;
  }
}

/** Whether what it is about is still there for them, read at the moment it goes out. */
const mayStillSee = async (
  tx: CloudDb.CloudDatabase,
  { type, subject, orgId }: QueuedRow,
  { userId, role }: { readonly userId: string; readonly role: string },
): Promise<boolean> => {
  switch (subject.kind) {
    case "thread": {
      const { environmentId } = subject;
      return (await findOrgEnvironmentAccess(tx, { userId, orgId, environmentId })) !== null;
    }
    case "handoff": {
      const rows = await tx
        .select({ id: threadHandoffs.id })
        .from(threadHandoffs)
        .where(
          and(
            eq(threadHandoffs.id, subject.handoffId),
            eq(threadHandoffs.orgId, orgId),
            eq(threadHandoffs.status, "open"),
            sentTo(tx, userId),
          ),
        );
      return rows.length > 0;
    }
    case "issue": {
      const [issue] = await tx
        .select({ assigneeId: issueAssignees.userId })
        .from(issues)
        .leftJoin(
          issueAssignees,
          and(eq(issueAssignees.issueId, issues.id), eq(issueAssignees.userId, userId)),
        )
        .where(and(eq(issues.id, subject.issueId), eq(issues.orgId, orgId)));
      return issue !== undefined && (type !== "issue_assigned" || issue.assigneeId !== null);
    }
    case "budget": {
      const held = highestOrgRole(role);
      if (held !== "owner" && held !== "admin") return false;
      const rows = await tx
        .select({ id: orgBudgets.id })
        .from(orgBudgets)
        .where(and(eq(orgBudgets.id, subject.budgetId), eq(orgBudgets.orgId, orgId)));
      return rows.length > 0;
    }
    case "grant":
      return isGrantOnOwnMachine(tx, userId, subject.grantId);
    case "invitation":
      return false;
  }
};

const findRecipient = async (
  tx: CloudDb.CloudDatabase,
  row: QueuedRow,
): Promise<Recipient | Dropped> => {
  if (row.userId === null) {
    const invitation =
      row.subject.kind === "invitation"
        ? await findPendingInvitation(tx, row.subject.invitationId)
        : undefined;
    return invitation && row.email !== null && invitation.email === row.email
      ? { kind: "mailbox", address: row.email }
      : new Dropped("The invitation no longer stands.");
  }
  const { userId, orgId } = row;
  const [person] = await tx
    .select({ email: user.email, role: member.role })
    .from(user)
    .innerJoin(member, and(eq(member.userId, user.id), eq(member.organizationId, orgId)))
    .innerJoin(organization, eq(organization.id, member.organizationId))
    .where(and(eq(user.id, userId), isActiveUser, isNull(organization.suspendedAt)));
  if (!person) return new Dropped("They are no longer in the organization.");
  if (!(await mayStillSee(tx, row, { userId, role: person.role }))) {
    return new Dropped("They may no longer see it.");
  }
  if (row.channel === "email") return { kind: "mailbox", address: person.email };
  const [found] = await tx
    .select({
      device: notificationDevices,
      createdAt: session.createdAt,
      authMethod: session.authMethod,
    })
    .from(notificationDevices)
    .innerJoin(session, eq(session.id, notificationDevices.sessionId))
    .where(
      and(
        eq(notificationDevices.id, row.deviceId!),
        eq(notificationDevices.userId, userId),
        sql`${session.expiresAt} > ${CloudDb.utcNow}`,
      ),
    );
  if (!found || found.device.address === null) return new Dropped("The device is signed out.");
  const refusing = await findRefusingOrgs(tx, userId, signInOf(found), eq(organization.id, orgId));
  return refusing.length === 0
    ? { kind: "device", device: found.device }
    : new Dropped("The organization asks for a newer sign-in.");
};

export const layer = Layer.effect(
  Notifications,
  Effect.gen(function* () {
    const db = yield* CloudDb.CloudDb;
    const config = yield* CloudConfig.CloudConfig;
    const mailer = yield* Mailer.Mailer;
    const phones = yield* PhonePush.PhonePush;
    const { authSecret, previousAuthSecrets, publicOrigin } = config;
    const webOrigin = config.webOrigins[0] ?? publicOrigin;
    const reach: Reach = { loopback: placeOf(new URL(publicOrigin)) === "loopback" };

    /** The cloud's own pair, made the first time somebody asks. Two that do get the same. */
    const loadVapidKey = db.run("load-vapid-key", async (tx) => {
      const find = () => tx.select().from(vapidKeys).where(eq(vapidKeys.id, VAPID_KEY_ID));
      const [existing] = await find();
      if (existing) return existing;
      const { publicKey, privateKeyPem } = generateVapidKeys();
      await tx
        .insert(vapidKeys)
        .values({
          id: VAPID_KEY_ID,
          publicKey,
          privateKeyEncrypted: encryptSecret(
            authSecret,
            vapidKeyUse(VAPID_KEY_ID),
            Redacted.make(privateKeyPem),
          ),
        })
        .onConflictDoNothing();
      return (await find())[0]!;
    });

    const settings = Effect.fn("Notifications.settings")(function* (userId: string) {
      const { publicKey } = yield* loadVapidKey;
      const chosen = yield* db.run("list-notification-preferences", (tx) =>
        tx.select().from(notificationPreferences).where(eq(notificationPreferences.userId, userId)),
      );
      return {
        webPushPublicKey: publicKey,
        apnsBundleIds: config.apns?.bundleIds ?? [],
        fcmPackageNames: config.fcm?.packageNames ?? [],
        emailEnabled: mailer.enabled,
        preferences: notificationTypes.map((type) => {
          const valueOf = (channel: CabriCodeNotificationChannel) => {
            const byDefault = NOTIFICATION_DEFAULTS[type][channel];
            const choice = chosen.find((row) => row.type === type && row.channel === channel);
            return byDefault === null ? null : (choice?.enabled ?? byDefault);
          };
          return { type, push: valueOf("push"), email: valueOf("email") };
        }),
      };
    });

    /** A token or endpoint is one device, whoever used it before. */
    const storeDevice = async (
      tx: CloudDb.CloudDatabase,
      device: Omit<typeof notificationDevices.$inferInsert, "id" | "createdAt" | "updatedAt">,
    ) => {
      const { userId, sessionId, deviceId, address } = device;
      // In the order in which deleting an account or ending a session takes them.
      const [owner] = await tx
        .select({ id: user.id })
        .from(user)
        .where(eq(user.id, userId))
        .for("key share");
      const [current] = await tx
        .select({ id: session.id })
        .from(session)
        .where(and(eq(session.id, sessionId), eq(session.userId, userId)))
        .for("key share");
      // Signed out meanwhile, so there is nothing to keep.
      if (!owner || !current) return;
      if (address) {
        await tx
          .delete(notificationDevices)
          .where(
            and(
              eq(notificationDevices.address, address),
              sql`(${notificationDevices.userId}, ${notificationDevices.deviceId}) <> (${userId}, ${deviceId})`,
            ),
          );
      }
      await tx
        .insert(notificationDevices)
        .values(device)
        .onConflictDoUpdate({
          target: [notificationDevices.userId, notificationDevices.deviceId],
          set: { ...device, updatedAt: sql`now()` },
        });
      const kept = tx
        .select({ id: notificationDevices.id })
        .from(notificationDevices)
        .where(eq(notificationDevices.userId, userId))
        .orderBy(desc(notificationDevices.updatedAt))
        .limit(MAX_DEVICES);
      await tx
        .delete(notificationDevices)
        .where(
          and(
            eq(notificationDevices.userId, userId),
            sql`${notificationDevices.id} not in (${kept})`,
          ),
        );
    };

    const removeDevice = (userId: string, deviceId: string) =>
      db.run("remove-notification-device", (tx) =>
        tx
          .delete(notificationDevices)
          .where(
            and(eq(notificationDevices.userId, userId), eq(notificationDevices.deviceId, deviceId)),
          ),
      );

    /** Takes what is due, which nobody else gets until its lease ends. */
    const claim = (channel: CabriCodeNotificationChannel) =>
      db.run("claim-notifications", (tx) =>
        tx
          .update(notifications)
          .set({ attemptCount: sql`${notifications.attemptCount} + 1`, nextAttemptAt: LEASE })
          .where(
            inArray(
              notifications.id,
              tx
                .select({ id: notifications.id })
                .from(notifications)
                .where(
                  and(
                    eq(notifications.status, "pending"),
                    eq(notifications.channel, channel),
                    lte(notifications.nextAttemptAt, sql`now()`),
                  ),
                )
                .orderBy(asc(notifications.nextAttemptAt))
                .limit(AT_ONCE[channel])
                .for("update", { skipLocked: true }),
            ),
          )
          .returning({
            row: notifications,
            isLate: sql<boolean>`${notifications.createdAt} < now() - make_interval(hours => ${MAX_AGE_HOURS[channel]}::int)`,
          }),
      );

    const settle = (
      row: QueuedRow,
      result: PhonePush.PushResult | { readonly kind: "dropped"; readonly error: string },
    ) => {
      const retrySeconds =
        result.kind === "retry" ? RETRY_SECONDS[row.attemptCount - 1] : undefined;
      const error = result.kind === "delivered" ? null : result.error.slice(0, 500);
      const hasFailed =
        result.kind === "refused" || (result.kind === "retry" && retrySeconds === undefined);
      const store = db.run("settle-notification", (tx) =>
        tx
          .update(notifications)
          .set(
            retrySeconds === undefined
              ? {
                  status:
                    result.kind === "delivered" || result.kind === "dropped"
                      ? result.kind
                      : "failed",
                  lastError: error,
                  // Nobody needs its text any more.
                  title: "",
                  body: "",
                  path: "",
                }
              : {
                  lastError: error,
                  nextAttemptAt: sql`now() + make_interval(secs => ${retrySeconds})`,
                },
          )
          .where(
            and(
              eq(notifications.id, row.id),
              eq(notifications.status, "pending"),
              eq(notifications.attemptCount, row.attemptCount),
            ),
          ),
      );
      return hasFailed
        ? Effect.andThen(store, Effect.logWarning(`A notification by ${row.channel} failed`, error))
        : store;
    };

    const sendToBrowser = Effect.fn("Notifications.sendToBrowser")(function* (
      { address, webKeys }: typeof notificationDevices.$inferSelect,
      message: PhonePush.PushMessage,
    ) {
      const key = yield* loadVapidKey;
      const nowSeconds = Math.floor((yield* Clock.currentTimeMillis) / 1_000);
      const prepared = yield* Effect.tryPromise({
        try: async () => ({
          body: encryptWebPush(Buffer.from(encodeJson(message)), webKeys!),
          authorization: await signVapid({
            endpoint: address!,
            contact: publicOrigin,
            publicKey: key.publicKey,
            privateKeyPem: decryptSecretWithFallback(
              authSecret,
              previousAuthSecrets,
              vapidKeyUse(key.id),
              key.privateKeyEncrypted,
            ).plaintext,
            nowSeconds,
          }),
        }),
        catch: () => "The push could not be encrypted or signed.",
      }).pipe(Effect.catch((error) => Effect.succeed({ error })));
      if ("error" in prepared) return { kind: "refused", error: prepared.error } as const;
      const { status, error } = yield* sendRequest({
        url: address!,
        headers: {
          authorization: prepared.authorization,
          "content-type": "application/octet-stream",
          "content-encoding": "aes128gcm",
          ttl: String(WEB_PUSH_TTL_SECONDS),
          urgency: "high",
          // A browser that was off gets the last one about each thing.
          topic: message.group.slice(0, 32),
        },
        body: prepared.body,
        reach,
        whose: "browser",
      });
      if (error === null) return { kind: "delivered" } as const;
      const answered = status === null ? error : `The push service answered ${status}.`;
      if (status === 404 || status === 410) return { kind: "gone", error: answered } as const;
      const isFinal = status !== null && status >= 400 && status < 500 && status !== 429;
      return { kind: isFinal ? "refused" : "retry", error: answered } as const;
    });

    const sendMail = (row: QueuedRow, to: string): Effect.Effect<PhonePush.PushResult> => {
      const isInvitation = row.type === "invitation";
      return mailer
        .send({
          to,
          subject: row.title,
          lines: isInvitation
            ? [
                row.body,
                "The link works once, for this address. If you expected no invitation, ignore this mail.",
              ]
            : [row.title, row.body],
          action: {
            label: isInvitation ? "Accept the invitation" : "Open in CabriCode",
            url: `${webOrigin}${row.path}`,
          },
          footer: isInvitation
            ? `Sent by the CabriCode server at ${publicOrigin}.`
            : `Sent by the CabriCode server at ${publicOrigin}. Choose what it mails you in Settings, Notifications.`,
        })
        .pipe(
          Effect.as({ kind: "delivered" } as const),
          Effect.catch(({ detail, permanent }) =>
            Effect.succeed({ kind: permanent ? "refused" : "retry", error: detail } as const),
          ),
        );
    };

    /** Counts it once, however often it is tried. */
    const isOverLimit = (row: QueuedRow) =>
      row.attemptCount > 1
        ? Effect.succeed(false)
        : db
            .run("limit-notifications", (tx) =>
              consumeRateLimit(
                tx,
                row.userId === null
                  ? {
                      bucket: "invitation-mail",
                      subject: hashSubject(config, row.email!.toLowerCase()),
                      max: MAX_INVITATIONS_PER_DAY,
                      windowSeconds: 24 * 60 * 60,
                    }
                  : {
                      bucket: `notify-${row.channel}`,
                      subject: row.userId,
                      max: MAX_PER_HOUR[row.channel],
                      windowSeconds: 60 * 60,
                    },
              ),
            )
            .pipe(Effect.map(({ allowed }) => !allowed));

    const deliver = Effect.fn("Notifications.deliver")(function* (row: QueuedRow, isLate: boolean) {
      if (isLate) return { kind: "dropped", error: "It is too late for it." } as const;
      if (row.channel === "email" && !mailer.enabled) {
        return { kind: "dropped", error: "No mail server is set up." } as const;
      }
      const recipient = yield* db.run("find-notification-recipient", (tx) =>
        findRecipient(tx, row),
      );
      if (recipient instanceof Dropped) {
        return { kind: "dropped", error: recipient.reason } as const;
      }
      if (yield* isOverLimit(row)) {
        return { kind: "dropped", error: "They got too many at once." } as const;
      }
      if (recipient.kind === "mailbox") return yield* sendMail(row, recipient.address);
      const { device } = recipient;
      const builds = device.kind === "ios" ? config.apns?.bundleIds : config.fcm?.packageNames;
      if (device.kind !== "web" && !builds?.includes(device.registration?.bundleId ?? "")) {
        return { kind: "dropped", error: "No push key is set up for their app." } as const;
      }
      const { subject } = row;
      const message = {
        id: row.id,
        title: row.title,
        body: row.body,
        path: row.path,
        // Not the path, which all handoffs share.
        group: hash(encodeJson(subject)),
        thread:
          subject.kind === "thread"
            ? { environmentId: subject.environmentId, threadId: subject.threadId }
            : null,
      };
      const result = yield* device.kind === "web"
        ? sendToBrowser(device, message)
        : phones.send(device, message);
      if (result.kind === "gone") {
        // Not one that registered anew meanwhile. A phone stays listed, and sends its next token.
        const same = and(
          eq(notificationDevices.id, device.id),
          eq(notificationDevices.address, device.address!),
        );
        yield* db.run("drop-notification-device", (tx) =>
          device.kind === "web"
            ? tx.delete(notificationDevices).where(same)
            : tx.update(notificationDevices).set({ address: null }).where(same),
        );
      }
      return result;
    });

    // shortcut: a batch lasts as long as its slowest receiver, 12 s for a push. Give each receiver
    // a lane, as webhooks have, once an instance queues more than four pushes a second for long.
    const deliverPending = Effect.fn("Notifications.deliverPending")(function* (
      channel: CabriCodeNotificationChannel,
    ) {
      while (true) {
        const claimed = yield* claim(channel);
        yield* Effect.forEach(
          claimed,
          ({ row, isLate }) =>
            deliver(row, isLate).pipe(
              Effect.flatMap((result) => settle(row, result)),
              // Its lease ends by itself, and the others still go out.
              Effect.catchCause((cause) => Effect.logWarning("A notification got stuck", cause)),
            ),
          { concurrency: "unbounded", discard: true },
        );
        if (claimed.length < AT_ONCE[channel]) return;
      }
    });

    return Notifications.of({
      settings,

      setPreference: Effect.fn("Notifications.setPreference")(function* (userId, input) {
        const { type, channel, enabled } = input;
        if (NOTIFICATION_DEFAULTS[type][channel] === null) {
          return yield* new CabriCodeValidationError({ detail: "This is never sent that way." });
        }
        yield* db.run("set-notification-preference", (tx) =>
          tx
            .insert(notificationPreferences)
            .values({ userId, type, channel, enabled })
            .onConflictDoUpdate({
              target: [
                notificationPreferences.userId,
                notificationPreferences.type,
                notificationPreferences.channel,
              ],
              set: { enabled, updatedAt: sql`now()` },
            }),
        );
        return yield* settings(userId);
      }),

      subscribeWebPush: Effect.fn("Notifications.subscribeWebPush")(
        function* (owner, subscription) {
          const { endpoint, p256dh, auth } = subscription;
          yield* enforceRateLimit(
            db,
            { bucket: "web-push", subject: owner.userId, max: 60, windowSeconds: 3_600 },
            "This browser registers too often. Try again later.",
          );
          // The cloud will post there, so it may not lead into the operator's network.
          const problem = webhookUrlProblem(endpoint, reach, "browser");
          if (problem !== undefined)
            return yield* new CabriCodeValidationError({ detail: problem });
          yield* Effect.try({
            try: () => encryptWebPush(Buffer.alloc(1), { p256dh, auth }),
            catch: () =>
              new CabriCodeValidationError({ detail: "The browser's key is not valid." }),
          });
          yield* db.transaction("subscribe-web-push", (tx) =>
            storeDevice(tx, {
              ...owner,
              deviceId: webDeviceId(endpoint),
              kind: "web",
              address: endpoint,
              webKeys: { p256dh, auth },
            }),
          );
        },
      ),

      unsubscribeWebPush: Effect.fn("Notifications.unsubscribeWebPush")(
        function* (userId, endpoint) {
          yield* removeDevice(userId, webDeviceId(endpoint));
        },
      ),

      registerPhone: Effect.fn("Notifications.registerPhone")(function* (owner, request) {
        const { pushToken, pushToStartToken: _unused, ...registration } = request;
        yield* db.transaction("register-phone", (tx) =>
          storeDevice(tx, {
            ...owner,
            deviceId: request.deviceId,
            kind: request.platform,
            address: pushToken ?? null,
            registration,
          }),
        );
      }),

      unregisterPhone: Effect.fn("Notifications.unregisterPhone")(function* (userId, deviceId) {
        yield* removeDevice(userId, deviceId);
      }),

      listPhones: Effect.fn("Notifications.listPhones")(function* (userId) {
        const rows = yield* db.run("list-phones", (tx) =>
          tx
            .select()
            .from(notificationDevices)
            .where(and(eq(notificationDevices.userId, userId), ne(notificationDevices.kind, "web")))
            .orderBy(desc(notificationDevices.updatedAt)),
        );
        return rows.flatMap(({ registration, address, updatedAt }) => {
          if (registration === null) return [];
          const { preferences } = registration;
          return [
            {
              deviceId: registration.deviceId,
              label: registration.label,
              platform: registration.platform,
              iosMajorVersion: registration.iosMajorVersion ?? null,
              androidApiLevel: registration.androidApiLevel ?? null,
              appVersion: registration.appVersion ?? null,
              notifications: {
                enabled: address !== null && preferences.notificationsEnabled,
                notifyOnApproval: preferences.notifyOnApproval,
                notifyOnInput: preferences.notifyOnInput,
                notifyOnCompletion: preferences.notifyOnCompletion,
                notifyOnFailure: preferences.notifyOnFailure,
              },
              liveActivities: { enabled: false },
              updatedAt: updatedAt.toISOString(),
            },
          ];
        });
      }),

      publishActivity: Effect.fn("Notifications.publishActivity")(function* (input) {
        const { environmentId, environmentPublicKey, threadId, state } = input;
        const now = yield* Clock.currentTimeMillis;
        yield* db.transaction("publish-agent-activity", async (tx) => {
          const event = state && agentEventOf(state.phase);
          const links = await selectActiveLinks(
            tx,
            and(
              eq(environmentLinks.environmentId, environmentId),
              eq(environmentLinks.environmentPublicKey, environmentPublicKey),
            )!,
          );
          // Answered before anybody was told. A result stays: machines clear a thread after it.
          if (event?.type !== "agent_needs_you" && links.length > 0) {
            await tx
              .update(notifications)
              .set({ status: "dropped", title: "", body: "", path: "" })
              .where(
                and(
                  eq(notifications.status, "pending"),
                  eq(notifications.type, "agent_needs_you"),
                  sql`${notifications.subject} @> ${JSON.stringify({ kind: "thread", environmentId, threadId })}::jsonb`,
                  // Someone else may have linked another machine under the same id.
                  or(
                    ...links.map(({ orgId, ownerUserId }) =>
                      and(eq(notifications.orgId, orgId), eq(notifications.userId, ownerUserId)),
                    ),
                  ),
                ),
              );
          }
          if (!state || !event) return;
          const updatedAt = DateTime.make(state.updatedAt).pipe(
            Option.map((at) => at.epochMilliseconds),
            Option.getOrElse(() => 0),
          );
          if (event.type !== "agent_needs_you" && now - updatedAt > RESULT_FRESH_MS) return;
          for (const { orgId, ownerUserId } of links) {
            await enqueueNotification(tx, {
              type: event.type,
              orgId,
              // Machines say each wait and each result once, with a time of its own.
              key: JSON.stringify(["agent", environmentId, threadId, state.phase, updatedAt]),
              userIds: [ownerUserId],
              title: state.threadTitle,
              body: `${event.status}: ${state.projectTitle}`,
              path: threadPath(environmentId, threadId),
              subject: { kind: "thread", environmentId, threadId },
              phoneSwitch: event.phoneSwitch,
            });
          }
        });
      }),

      deliverPending,
    });
  }),
);
