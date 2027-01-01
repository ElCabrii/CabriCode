// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date, t3code/no-wall-clock-in-tests -- makes the keys an operator would, and machines say when a result came.
import * as NodeCrypto from "node:crypto";

import { eq, sql } from "drizzle-orm";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import { decodeJwt, decodeProtectedHeader, jwtVerify } from "jose";
import { hashTelemetryId } from "@t3tools/shared/telemetryId";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vite-plus/test";

import type * as CloudDb from "../db.ts";
import { member, organization, session, user } from "../persistence/auth-schema.ts";
import {
  environmentLinks,
  issueAssignees,
  issues,
  issueScopes,
  notificationDevices,
  notificationPreferences,
  notifications,
  orgSettings,
  rateLimits,
} from "../persistence/schema.ts";
import {
  makeBrowserSubscription,
  type NotificationService,
  startApns,
  startNotifications,
  startPushService,
  startSmtpServer,
} from "../testkit/notificationReceivers.ts";
import { enqueueNotification, type NotificationEvent } from "./enqueue.ts";
import type * as Notifications from "./Notifications.ts";
import { encryptWebPush } from "./webPush.ts";

it("encrypts as RFC 8291 shows in its section 5", () => {
  const body = encryptWebPush(
    Buffer.from("When I grow up, I want to be a watermelon"),
    {
      p256dh:
        "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
      auth: "BTBZMqHH6r4Tts7J_aSIgg",
    },
    Buffer.from("DGv6ra1nlYgDCS1FRnbzlw", "base64url"),
    Buffer.from("yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw", "base64url"),
  );
  expect(body.toString("base64url")).toBe(
    "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN",
  );
});

const pem = (key: NodeCrypto.KeyObject) => key.export({ format: "pem", type: "pkcs8" }).toString();
const appleKeys = NodeCrypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
const googleKeys = NodeCrypto.generateKeyPairSync("rsa", { modulusLength: 2_048 });

const ORG = "org-acme";
let services: Awaited<ReturnType<typeof startServices>>;
let running: NotificationService;
let db: CloudDb.CloudDatabase;

const startServices = async () => ({
  browser: await startPushService(),
  google: await startPushService(),
  apple: await startApns(),
  mail: await startSmtpServer(),
});

beforeAll(async () => {
  services = await startServices();
  running = await startNotifications(services, {
    smtp: { url: Redacted.make(services.mail.url), from: "CabriCode <code@acme.test>" },
    apns: {
      teamId: "TEAM",
      keyId: "KEY",
      privateKey: Redacted.make(pem(appleKeys.privateKey)),
      bundleIds: ["com.acme.code"],
    },
    fcm: {
      projectId: "acme",
      clientEmail: "push@acme.test",
      privateKey: Redacted.make(pem(googleKeys.privateKey)),
      packageNames: ["com.acme.code"],
    },
  });
  db = running.db;
});
afterAll(async () => {
  await running.stop();
  await Promise.all(Object.values(services).map((service) => service.stop()));
});

const ownerOf = (userId: string) => ({ userId, sessionId: `session-${userId}` });
beforeEach(async () => {
  await db.delete(notifications);
  await db.delete(notificationPreferences);
  await db.delete(rateLimits);
  await db.delete(environmentLinks);
  await db.delete(issues);
  await db.delete(issueScopes);
  await db.delete(organization);
  await db.delete(user);
  const at = new Date();
  await db.insert(user).values(
    ["ada", "ben"].map((id) => ({
      id,
      name: id,
      email: `${id}@example.com`,
      createdAt: at,
      updatedAt: at,
    })),
  );
  await db.insert(organization).values({ id: ORG, name: "Acme", slug: "acme", createdAt: at });
  await db.insert(member).values(
    ["ada", "ben"].map((userId) => ({
      id: userId,
      userId,
      organizationId: ORG,
      role: userId === "ada" ? "owner" : "member",
      createdAt: at,
    })),
  );
  await db.insert(session).values(
    ["ada", "ben"].map((userId) => ({
      id: `session-${userId}`,
      token: userId,
      userId,
      expiresAt: new Date(at.getTime() + 86_400_000),
      createdAt: at,
      updatedAt: at,
    })),
  );
  for (const service of [services.browser, services.google, services.apple, services.mail]) {
    service.received.length = 0;
  }
  services.browser.state.answer = () => ({ status: 201 });
  services.google.state.answer = ({ path }) =>
    path === "/token" ? { status: 200, body: '{"access_token":"google-token"}' } : { status: 200 };
  services.apple.state.answer = { status: 200 };
  services.mail.state.recipientCode = 250;
  services.mail.state.hang = null;
});

const deliver = () =>
  running.use(({ deliverPending }) =>
    Effect.all([deliverPending("push"), deliverPending("email")], { discard: true }),
  );
/** As if every wait between two attempts was over. */
const hurry = () => db.update(notifications).set({ nextAttemptAt: sql`now()` });
const subscribe = async (userId: string, name = userId) => {
  const browser = makeBrowserSubscription(services.browser.origin, name);
  await running.use((all) => all.subscribeWebPush(ownerOf(userId), browser.subscription));
  return browser;
};
const phoneOf = (
  platform: "ios" | "android",
  overrides: Partial<Parameters<Notifications.Notifications["Service"]["registerPhone"]>[1]> = {},
) => ({
  deviceId: `${platform}-1`,
  label: "Ada's phone",
  platform,
  ...(platform === "ios"
    ? { iosMajorVersion: 26, apsEnvironment: "production" as const }
    : { androidApiLevel: 35 }),
  bundleId: "com.acme.code",
  pushToken: `${platform}-token`,
  preferences: {
    liveActivitiesEnabled: true,
    notificationsEnabled: true,
    notifyOnApproval: true,
    notifyOnInput: true,
    notifyOnCompletion: true,
    notifyOnFailure: true,
  },
  ...overrides,
});

const insertIssue = async (assigneeIds: ReadonlyArray<string>, number = 1) => {
  const [scope] = await db
    .insert(issueScopes)
    .values({ orgId: ORG, key: `ACME${number}` as never, name: "Acme" })
    .returning();
  const [issue] = await db
    .insert(issues)
    .values({
      orgId: ORG,
      scopeId: scope!.id,
      number,
      title: "It breaks",
      body: "A secret of ours",
      stateName: "Open",
      stateCategory: "open",
    })
    .returning();
  if (assigneeIds.length > 0) {
    await db
      .insert(issueAssignees)
      .values(assigneeIds.map((userId) => ({ issueId: issue!.id, userId })));
  }
  return issue!.id;
};
const assigned = (issueId: string, overrides: Partial<NotificationEvent> = {}) =>
  enqueueNotification(db, {
    type: "issue_assigned",
    orgId: ORG,
    key: "event-1",
    userIds: ["ben"],
    actorUserId: "ada",
    title: "ACME-1 was assigned to you",
    body: "It breaks",
    path: "/cabricode/issue/ACME-1",
    subject: { kind: "issue", issueId },
    ...overrides,
  });
const states = async () =>
  (await db.select().from(notifications).orderBy(notifications.channel)).map(
    ({ channel, status, title }) => ({ channel, status, title }),
  );

const MACHINE = { environmentId: "env-1", environmentPublicKey: "key-1" };
const linkMachine = (ownerUserId: string) =>
  db.insert(environmentLinks).values({
    orgId: ORG,
    ownerUserId,
    environmentId: MACHINE.environmentId,
    environmentLabel: "Box",
    environmentPublicKey: MACHINE.environmentPublicKey,
    endpointKey: "endpoint",
    providerKind: "manual",
    httpBaseUrl: "http://127.0.0.1:1/",
    wsBaseUrl: "ws://127.0.0.1:1/ws",
    managedTunnelsEnabled: false,
  });
const publish = (phase: string | null, updatedAt = new Date(), machine = MACHINE) =>
  running.use((all) =>
    all.publishActivity({
      ...machine,
      threadId: "thread-1",
      state:
        phase === null
          ? null
          : ({
              environmentId: MACHINE.environmentId,
              threadId: "thread-1",
              projectTitle: "Shop",
              threadTitle: "Fix the checkout",
              phase,
              headline: "x",
              detail: "What the agent wrote",
              modelTitle: "m",
              updatedAt: updatedAt.toISOString(),
              deepLink: "https://elsewhere.test",
            } as never),
    }),
  );

describe("a browser", () => {
  it("gets an encrypted push signed with the cloud's own key, and mail beside it", async () => {
    const browser = await subscribe("ben");
    await subscribe("ada");
    await assigned(await insertIssue(["ben"]));
    await deliver();
    expect(services.browser.received).toHaveLength(1);
    const [{ path, headers, body }] = services.browser.received as [
      (typeof services.browser.received)[0],
    ];
    expect(path).toBe("/push/ben");
    expect(headers).toMatchObject({ "content-encoding": "aes128gcm", ttl: "3600" });
    expect(browser.read(body)).toMatchObject({
      title: "ACME-1 was assigned to you",
      body: "It breaks",
      path: "/cabricode/issue/ACME-1",
    });

    const { webPushPublicKey } = await running.use((all) => all.settings("ben"));
    const [, token, key] = /^vapid t=(.+), k=(.+)$/.exec(String(headers.authorization))!;
    expect(key).toBe(webPushPublicKey);
    const point = Buffer.from(webPushPublicKey, "base64url");
    const verified = await jwtVerify(
      token!,
      NodeCrypto.createPublicKey({
        format: "jwk",
        key: {
          kty: "EC",
          crv: "P-256",
          x: point.subarray(1, 33).toString("base64url"),
          y: point.subarray(33).toString("base64url"),
        },
      }),
    );
    expect(verified.payload).toMatchObject({
      aud: services.browser.origin,
      sub: "http://127.0.0.1:8080",
    });

    expect(services.mail.received.map(({ to }) => to)).toEqual(["ben@example.com"]);
    const { source } = services.mail.received[0]!;
    expect(source).toContain("http://app.test/cabricode/issue/ACME-1");
    expect(source).toContain("text/html");
    expect(source).not.toContain("A secret of ours");
    expect(source).not.toMatch(/<img|https?:\/\/(?!app\.test|127\.0\.0\.1)/);
    // Its text is gone once it is out.
    expect(await states()).toEqual([
      { channel: "email", status: "delivered", title: "" },
      { channel: "push", status: "delivered", title: "" },
    ]);
  });

  it("is forgotten when its push service says it is gone, and tried again when that one fails", async () => {
    await subscribe("ben");
    const issueId = await insertIssue(["ben"]);
    services.browser.state.answer = () => ({ status: 500 });
    await assigned(issueId);
    await deliver();
    await deliver();
    expect(services.browser.received).toHaveLength(1);
    await hurry();
    services.browser.state.answer = () => ({ status: 410 });
    await deliver();
    expect(services.browser.received).toHaveLength(2);
    expect(await db.select().from(notificationDevices)).toEqual([]);
    await assigned(issueId, { key: "event-2" });
    await deliver();
    expect(services.browser.received).toHaveLength(2);
  });

  it("waits for no mail server that hangs", async () => {
    const connected = new Promise<void>((resolve) => (services.mail.state.hang = resolve));
    const pushed = new Promise<void>((resolve) => {
      services.browser.state.answer = () => {
        resolve();
        return { status: 201 };
      };
    });
    const issueId = await insertIssue(["ben"]);
    await assigned(issueId);
    const stopWorking = running.work();
    try {
      await connected;
      await subscribe("ben");
      await assigned(issueId, { key: "event-2" });
      await pushed;
      // The mail is still at its first attempt.
      const mails = await db.select().from(notifications).where(eq(notifications.channel, "email"));
      expect(mails.every(({ status, lastError }) => status === "pending" && !lastError)).toBe(true);
    } finally {
      await stopWorking();
    }
  });

  it("gets the last one about each thing, and both of two things behind one path", async () => {
    await subscribe("ben");
    await running.use((all) => all.registerPhone(ownerOf("ben"), phoneOf("android")));
    const [first, second] = [await insertIssue(["ben"]), await insertIssue(["ben"], 2)];
    for (const issueId of [first, second, first]) {
      await assigned(issueId, { key: NodeCrypto.randomUUID(), path: "/cabricode/handoffs" });
      await deliver();
    }
    const topics = services.browser.received.map(({ headers }) => String(headers.topic));
    expect(topics[0]).toMatch(/^[\w-]{32}$/);
    expect(topics[2]).toBe(topics[0]);
    expect(topics[1]).not.toBe(topics[0]);
    const groups = services.google.received
      .filter(({ path }) => path !== "/token")
      .map(({ body }) => JSON.parse(body.toString()).message.data.alert_group);
    expect(groups[2]).toBe(groups[0]);
    expect(groups[1]).not.toBe(groups[0]);
  });

  it("cannot make the cloud post into its own network", async () => {
    const secured = await startNotifications(services, { publicOrigin: "https://cloud.acme.test" });
    try {
      const at = new Date();
      await secured.db
        .insert(user)
        .values({ id: "ada", name: "a", email: "a@b.c", createdAt: at, updatedAt: at });
      for (const origin of [
        "http://push.example",
        "https://127.0.0.1",
        "https://10.0.0.8",
        "https://169.254.169.254",
        "https://[::1]",
        "https://localhost",
        "https://u:p@push.example",
      ]) {
        const { subscription } = makeBrowserSubscription(origin, "x");
        await expect(
          secured.use((all) => all.subscribeWebPush(ownerOf("ada"), subscription)),
          origin,
        ).rejects.toMatchObject({ _tag: "CabriCodeValidationError" });
      }
    } finally {
      await secured.stop();
    }
  });

  it("refuses a key that is no point of the curve", async () => {
    const { subscription } = makeBrowserSubscription(services.browser.origin, "x");
    const p256dh = Buffer.concat([Buffer.from([4]), Buffer.alloc(64, 1)]).toString("base64url");
    await expect(
      running.use((all) => all.subscribeWebPush(ownerOf("ada"), { ...subscription, p256dh })),
    ).rejects.toMatchObject({ _tag: "CabriCodeValidationError" });
  });

  it("belongs to whoever used it last, and nobody else can unsubscribe it", async () => {
    const { subscription } = await subscribe("ada", "shared");
    await running.use((all) => all.unsubscribeWebPush("ben", subscription.endpoint));
    expect(await db.select().from(notificationDevices)).toHaveLength(1);
    await running.use((all) => all.subscribeWebPush(ownerOf("ben"), subscription));
    const devices = await db.select().from(notificationDevices);
    expect(devices.map(({ userId }) => userId)).toEqual(["ben"]);
    await running.use((all) => all.unsubscribeWebPush("ben", subscription.endpoint));
    expect(await db.select().from(notificationDevices)).toEqual([]);
  });
});

describe("a phone", () => {
  it("gets Apple's push over one connection, for the build the key belongs to alone", async () => {
    await linkMachine("ada");
    await running.use((all) => all.registerPhone(ownerOf("ada"), phoneOf("ios")));
    await running.use((all) =>
      all.registerPhone(
        ownerOf("ada"),
        phoneOf("ios", { deviceId: "other", bundleId: "com.else", pushToken: "other" }),
      ),
    );
    await publish("waiting_for_approval");
    await deliver();
    await publish("completed");
    await deliver();
    expect(services.apple.received.map(({ path }) => path)).toEqual([
      "/3/device/ios-token",
      "/3/device/ios-token",
    ]);
    expect(services.apple.connections()).toBe(1);
    const [{ headers, body }] = services.apple.received as [(typeof services.apple.received)[0]];
    expect(headers).toMatchObject({ "apns-topic": "com.acme.code", "apns-push-type": "alert" });
    const token = String(headers.authorization).replace("bearer ", "");
    expect(decodeProtectedHeader(token)).toMatchObject({ alg: "ES256", kid: "KEY" });
    expect((await jwtVerify(token, appleKeys.publicKey)).payload.iss).toBe("TEAM");
    expect(JSON.parse(body.toString())).toMatchObject({
      aps: {
        alert: { title: "Fix the checkout", body: "Waiting for your approval: Shop" },
        sound: "default",
      },
      body: {
        environmentId: "env-1",
        threadId: "thread-1",
        // Never the address the machine sent.
        deepLink: "/threads/env-1/thread-1",
      },
    });
    expect(body.toString()).not.toContain("What the agent wrote");
  });

  it("gets Google's with what the Android app checks, and loses a dead token", async () => {
    await linkMachine("ada");
    await running.use((all) => all.registerPhone(ownerOf("ada"), phoneOf("android")));
    await publish("failed");
    await deliver();
    const sent = services.google.received.find(({ path }) => path !== "/token")!;
    expect(sent.path).toBe("/v1/projects/acme/messages:send");
    expect(sent.headers.authorization).toBe("Bearer google-token");
    const { message } = JSON.parse(sent.body.toString());
    expect(message).toMatchObject({
      token: "android-token",
      data: {
        t3_kind: "agent_activity",
        device_id: "android-1",
        user_hash: hashTelemetryId("ada:android-1"),
        active: "false",
        alert_title: "Fix the checkout",
        alert_body: "Failed: Shop",
        alert_path: "/threads/env-1/thread-1",
      },
      android: { restricted_package_name: "com.acme.code" },
    });
    expect(JSON.stringify(message)).not.toContain('"ada"');
    const assertion = services.google.received.find(({ path }) => path === "/token");
    if (assertion) {
      const signed = new URLSearchParams(assertion.body.toString()).get("assertion")!;
      expect(decodeJwt(signed).iss).toBe("push@acme.test");
    }

    services.google.state.answer = () => ({
      status: 404,
      body: '{"error":{"details":[{"errorCode":"UNREGISTERED"}]}}',
    });
    await publish("completed");
    await deliver();
    const [phone] = await running.use((all) => all.listPhones("ada"));
    expect(phone).toMatchObject({ deviceId: "android-1", notifications: { enabled: false } });
  });

  it("keeps the switches it was registered with", async () => {
    await linkMachine("ada");
    const { preferences } = phoneOf("ios");
    await running.use((all) =>
      all.registerPhone(
        ownerOf("ada"),
        phoneOf("ios", { preferences: { ...preferences, notifyOnCompletion: false } }),
      ),
    );
    await publish("completed");
    expect(await states()).toEqual([]);
    await publish("waiting_for_input");
    expect(await states()).toHaveLength(1);
  });
});

describe("agent activity", () => {
  it("says each wait and result once, no old result, and nothing that was answered by then", async () => {
    await linkMachine("ada");
    await subscribe("ada");
    const at = new Date();
    await publish("running");
    await publish("completed", new Date(at.getTime() - 10 * 60_000));
    expect(await states()).toEqual([]);
    await publish("waiting_for_approval", at);
    await publish("waiting_for_approval", at);
    expect(await states()).toHaveLength(1);
    await publish("running");
    await deliver();
    expect(services.browser.received).toEqual([]);
    await publish("completed");
    // Machines clear a thread a moment after its result.
    await publish(null);
    await deliver();
    expect(services.browser.received).toHaveLength(1);
  });

  it("is not withdrawn by another machine under the same id", async () => {
    await linkMachine("ada");
    await subscribe("ada");
    await publish("waiting_for_approval");
    await publish(null, undefined, { ...MACHINE, environmentPublicKey: "another" });
    await deliver();
    expect(services.browser.received).toHaveLength(1);
  });

  it("goes to nobody once the machine is unlinked or has another key", async () => {
    await linkMachine("ada");
    await subscribe("ada");
    await db.update(environmentLinks).set({ environmentPublicKey: "key-2" });
    await publish("completed");
    expect(await states()).toEqual([]);
    await db.update(environmentLinks).set({ environmentPublicKey: "key-1" });
    await publish("failed");
    await db.update(environmentLinks).set({ revokedAt: sql`now()` });
    await deliver();
    expect(services.browser.received).toEqual([]);
    expect(await states()).toMatchObject([{ status: "dropped", title: "" }]);
  });
});

describe("who still gets it", () => {
  const lose: Record<string, (issueId: string) => Promise<unknown>> = {
    "left the org": () => db.delete(member).where(eq(member.userId, "ben")),
    "was banned": () => db.update(user).set({ banned: true }).where(eq(user.id, "ben")),
    "deleted their account": () => db.delete(user).where(eq(user.id, "ben")),
    "is no longer assigned": () => db.delete(issueAssignees),
    "is in a suspended org": () => db.update(organization).set({ suspendedAt: new Date() }),
  };
  it.each(Object.entries(lose))("not someone who %s", async (_, change) => {
    await subscribe("ben");
    const issueId = await insertIssue(["ben"]);
    await assigned(issueId);
    await change(issueId);
    await deliver();
    expect(services.browser.received).toEqual([]);
    expect(services.mail.received).toEqual([]);
    expect((await states()).every(({ status }) => status === "dropped")).toBe(true);
  });

  it("not a browser that was signed out, or whose sign-in the org no longer takes", async () => {
    await subscribe("ben");
    const issueId = await insertIssue(["ben"]);
    await db.insert(orgSettings).values({ orgId: ORG, sessionMaxAgeDays: 1 });
    await db.update(session).set({ createdAt: new Date(Date.now() - 3 * 86_400_000) });
    await assigned(issueId);
    await deliver();
    expect(services.browser.received).toEqual([]);
    await db.delete(orgSettings);
    await assigned(issueId, { key: "event-2" });
    await db.delete(session).where(eq(session.userId, "ben"));
    await deliver();
    expect(services.browser.received).toEqual([]);
    expect(await db.select().from(notificationDevices)).toEqual([]);
  });

  it("nobody for what they did themselves, twice, or turned off", async () => {
    await subscribe("ben");
    const issueId = await insertIssue(["ben"]);
    await assigned(issueId, { actorUserId: "ben" });
    expect(await states()).toEqual([]);
    await running.use((all) =>
      all.setPreference("ben", { type: "issue_assigned", channel: "email", enabled: false }),
    );
    await assigned(issueId);
    await assigned(issueId);
    expect(await states()).toMatchObject([{ channel: "push" }]);
    await expect(
      running.use((all) =>
        all.setPreference("ben", { type: "invitation", channel: "push", enabled: true }),
      ),
    ).rejects.toMatchObject({ _tag: "CabriCodeValidationError" });
  });

  it("nothing that is hours old, and no more than a person can read", async () => {
    await subscribe("ben");
    const issueId = await insertIssue(["ben"]);
    await assigned(issueId);
    await db.update(notifications).set({ createdAt: sql`now() - interval '2 hours'` });
    await deliver();
    expect(services.browser.received).toEqual([]);
    expect(services.mail.received).toHaveLength(1);
    for (let index = 0; index < 40; index += 1) await assigned(issueId, { key: `many-${index}` });
    await deliver();
    expect(services.mail.received).toHaveLength(30);
  });
});

describe("mail", () => {
  it("is tried again after a passing failure and not after a final one", async () => {
    const issueId = await insertIssue(["ben"]);
    services.mail.state.recipientCode = 451;
    await assigned(issueId);
    await deliver();
    expect(await states()).toMatchObject([{ status: "pending" }]);
    services.mail.state.recipientCode = 550;
    await hurry();
    await deliver();
    expect(await states()).toMatchObject([{ status: "failed" }]);
    expect(services.mail.received).toEqual([]);
  });

  it("holds no markup or second recipient that someone put into a name", async () => {
    const issueId = await insertIssue(["ben"]);
    await assigned(issueId, { title: "a\r\nBcc: eve@evil.test", body: "<b onclick=x>hi</b>" });
    await deliver();
    const [{ source }] = services.mail.received as [(typeof services.mail.received)[0]];
    expect(source).not.toMatch(/^Bcc:/m);
    expect(source).toContain("&lt;b onclick=x&gt;");
  });
});

it("says what it cannot deliver where nothing is set up", async () => {
  const bare = await startNotifications(services, {});
  try {
    const settings = await bare.use((all) => all.settings("nobody"));
    expect(settings).toMatchObject({ apnsBundleIds: [], fcmPackageNames: [], emailEnabled: false });
    expect(settings.webPushPublicKey).toHaveLength(87);
    expect((await bare.use((all) => all.settings("nobody"))).webPushPublicKey).toBe(
      settings.webPushPublicKey,
    );
  } finally {
    await bare.stop();
  }
});
