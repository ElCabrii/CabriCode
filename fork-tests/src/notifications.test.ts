/**
 * Notifications through the real server: who may register what, what machines may say, and that an
 * event reaches its people and nobody of another org.
 */
import {
  type Cloud,
  type CloudUser,
  DPOP_TOKEN_PATH,
  epochSeconds,
  isoTime,
  type Machine,
  makeDpopKey,
  makeMachine,
} from "@cabricode/cloud/testkit/cloudServer";
import {
  makeBrowserSubscription,
  startPushService,
  startSmtpServer,
} from "@cabricode/cloud/testkit/notificationReceivers";
import { RELAY_ACTIVITY_PUBLISH_TYP } from "@t3tools/shared/relayJwt";
import * as Redacted from "effect/Redacted";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { done, type Instance, startInstance } from "./instance.ts";

/** So that the server may post to the services of this test. */
const publicOrigin = "http://127.0.0.1:8080";
const SETTINGS = "/v1/account/notifications";

let push: Awaited<ReturnType<typeof startPushService>>;
let mail: Awaited<ReturnType<typeof startSmtpServer>>;
let instance: Instance;
let cloud: Cloud;
let owner: CloudUser;
let mia: CloudUser;
let outsider: CloudUser;
let machine: Machine;
let credential: string;

beforeAll(async () => {
  [push, mail] = await Promise.all([startPushService(), startSmtpServer()]);
  instance = await startInstance({
    publicOrigin,
    smtp: { url: Redacted.make(mail.url), from: "code@acme.test" },
  });
  cloud = instance.cloud;
  owner = await cloud.signUp("Olive");
  mia = await cloud.signUpAlone("Mia");
  await cloud.join(owner, mia, "member");
  outsider = await cloud.signUp("Otto");
  machine = makeMachine(undefined, publicOrigin);
  credential = (await cloud.link(owner, machine)).environmentCredential;
});
afterAll(async () => {
  await cloud.stop();
  await Promise.all([push.stop(), mail.stop()]);
});
beforeEach(async () => {
  // The worker may still be at what an earlier test caused.
  await settled();
  push.received.length = 0;
  mail.received.length = 0;
});

const rows = (query: string) => instance.rows(query);
const settled = () =>
  vi.waitFor(
    async () =>
      expect(
        await rows("select 1 from cabricode_notifications where status = 'pending'"),
      ).toHaveLength(0),
    { timeout: 15_000, interval: 100 },
  );
const subscribe = async (by: CloudUser, name: string) => {
  const browser = makeBrowserSubscription(push.origin, name);
  await done(by.api("PUT", `${SETTINGS}/web-push`, browser.subscription));
  return browser;
};
const handoffTo = (user: CloudUser) =>
  done(
    owner.api("POST", `/v1/orgs/${owner.orgId}/handoffs`, {
      environmentId: machine.environmentId,
      threadId: "thread-1",
      title: "Flaky login test",
      note: "Only between us.",
      toUserId: user.id,
    }),
  );

const activity = (changes: object = {}) => ({
  environmentId: machine.environmentId,
  threadId: "thread-1",
  projectTitle: "Shop",
  threadTitle: "Fix the checkout",
  phase: "completed",
  headline: "Done",
  modelTitle: "Model",
  updatedAt: isoTime(epochSeconds()),
  deepLink: "/",
  ...changes,
});
const publish = (
  state: object | null,
  {
    signed = state,
    signer = machine,
    environmentId = machine.environmentId,
    claims = {},
  }: { signed?: object | null; signer?: Machine; environmentId?: string; claims?: object } = {},
) =>
  cloud.client({ authorization: `Bearer ${credential}` })(
    "POST",
    `/v1/environments/${environmentId}/threads/thread-1/agent-activity`,
    {
      state,
      proof: signer.sign(RELAY_ACTIVITY_PUBLISH_TYP, {
        environmentId: machine.environmentId,
        sub: machine.environmentId,
        iss: `t3-env:${machine.environmentId}`,
        threadId: "thread-1",
        state: signed,
        ...claims,
      }),
    },
  );

describe("the settings of an account", () => {
  it("are for a signed-in person, not for a machine, an API key or nobody", async () => {
    const calls = [
      ["GET", SETTINGS, undefined],
      ["PUT", `${SETTINGS}/preferences`, { type: "handoff", channel: "push", enabled: false }],
      ["PUT", `${SETTINGS}/web-push`, makeBrowserSubscription(push.origin, "x").subscription],
      ["POST", `${SETTINGS}/web-push/unsubscribe`, { endpoint: `${push.origin}/push/x` }],
    ] as const;
    for (const [method, path, body] of calls) {
      expect((await cloud.client()(method, path, body)).status, path).toBe(401);
      const asMachine = cloud.client({ authorization: `Bearer ${credential}` });
      expect((await asMachine(method, path, body)).status, path).toBe(401);
    }
  });

  it("say what the cloud delivers, and hold one person's choices", async () => {
    const choice = { type: "issue_comment", channel: "email", enabled: true };
    await done(mia.api("PUT", `${SETTINGS}/preferences`, choice));
    const read = async (by: CloudUser) => (await done(by.api("GET", SETTINGS))).json;
    const mine = await read(mia);
    expect(mine).toMatchObject({ emailEnabled: true, apnsBundleIds: [], fcmPackageNames: [] });
    const comment = { type: "issue_comment", push: true };
    expect(mine.preferences).toContainEqual({ ...comment, email: true });
    expect((await read(owner)).preferences).toContainEqual({ ...comment, email: false });
  });
});

describe("an event", () => {
  it("reaches its person by push and mail, without what was written, and nobody else", async () => {
    const browser = await subscribe(mia, "mia");
    await subscribe(owner, "olive");
    await subscribe(outsider, "otto");
    await handoffTo(mia);
    await settled();
    expect(push.received.map(({ path }) => path)).toEqual(["/push/mia"]);
    const shown = browser.read(push.received[0]!.body);
    expect(shown).toMatchObject({
      title: "Olive handed you a conversation",
      body: "Flaky login test",
      path: "/cabricode/handoffs",
    });
    expect(mail.received.map(({ to }) => to)).toEqual(["mia@example.com"]);
    expect(mail.received[0]!.source).not.toContain("Only between us.");
  });

  it("stops reaching a browser when its session ends, also without its help", async () => {
    const again = await instance.signIn("mia@example.com", "correct horse battery");
    await subscribe(again, "second");
    await done(again.auth("POST", "/api/auth/sign-out", {}));
    await handoffTo(mia);
    await settled();
    expect(push.received.map(({ path }) => path)).not.toContain("/push/second");
  });
});

describe("an invitation", () => {
  it("is mailed with the link that is also shown, and nothing is sent once it is cancelled", async () => {
    const path = `/v1/admin/orgs/${owner.orgId}/invitations`;
    const { json } = await done(
      owner.api("POST", path, { email: "New@Example.com", role: "member" }),
    );
    await settled();
    expect(mail.received.map(({ to }) => to)).toEqual(["new@example.com"]);
    expect(mail.received[0]!.source).toContain(`http://app.test${json.invitePath}`);
    expect(mail.received[0]!.source).toContain("Olive invited you to join Olive.");
    // At most this many to one address in a day.
    for (let index = 0; index < 6; index += 1) {
      await done(owner.api("POST", path, { email: "new@example.com", role: "member" }));
      await settled();
    }
    expect(mail.received).toHaveLength(5);
  });
});

describe("what a machine publishes", () => {
  it("reaches its owner alone", async () => {
    const browser = await subscribe(owner, "olive");
    const reply = await done(publish(activity()));
    expect(reply.json).toEqual({ ok: true, deliveries: [] });
    await settled();
    expect(push.received).toHaveLength(1);
    expect(browser.read(push.received[0]!.body)).toMatchObject({
      title: "Fix the checkout",
      body: "Finished: Shop",
      path: `/threads/${machine.environmentId}/thread-1`,
    });
  });

  it("is refused unless its own key covers that very state", async () => {
    const state = activity({ phase: "failed" });
    const other = makeMachine(undefined, publicOrigin);
    const now = epochSeconds();
    const refused = {
      "another state": publish(state, { signed: activity() }),
      "another key": publish(state, { signer: other }),
      "another machine": publish(state, { environmentId: other.environmentId }),
      "another thread": publish(state, { claims: { threadId: "thread-2" } }),
      "another cloud": publish(state, { claims: { aud: "https://elsewhere.test" } }),
      "an old proof": publish(state, { claims: { iat: now - 900, exp: now - 600 } }),
      "a state of another machine": publish(activity({ environmentId: other.environmentId })),
    };
    for (const [what, reply] of Object.entries(refused)) {
      expect((await reply).status, what).toBe(401);
    }
    expect(
      await rows("select 1 from cabricode_notifications where type = 'agent_failed'"),
    ).toHaveLength(0);
  });

  it("is limited, and says when to go on", async () => {
    let reply = await publish(null);
    for (let sent = 0; reply.status === 200 && sent < 130; sent += 1) reply = await publish(null);
    expect(reply.status).toBe(429);
    expect(Number(reply.headers["retry-after"])).toBeGreaterThan(0);
    expect(reply.json.retryAfterSeconds).toBeGreaterThan(0);
  });
});

describe("a phone", () => {
  const key = makeDpopKey(publicOrigin);
  const phone = {
    deviceId: "phone-1",
    label: "Mia's phone",
    platform: "android",
    androidApiLevel: 35,
    bundleId: "com.acme.code",
    pushToken: "token-1",
    preferences: {
      liveActivitiesEnabled: false,
      notificationsEnabled: true,
      notifyOnApproval: true,
      notifyOnInput: true,
      notifyOnCompletion: true,
      notifyOnFailure: true,
    },
  };
  const tokenFor = async (by: CloudUser, scope: string) => {
    const form = new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
      subject_token: by.jwt,
      subject_token_type: "urn:ietf:params:oauth:token-type:jwt",
      requested_token_type: "urn:ietf:params:oauth:token-type:access_token",
      resource: publicOrigin,
      scope,
      client_id: "t3-mobile",
    });
    const headers = {
      dpop: key.proof("POST", DPOP_TOKEN_PATH),
      "content-type": "application/x-www-form-urlencoded",
    };
    const reply = await done(cloud.client(headers)("POST", DPOP_TOKEN_PATH, form.toString()));
    return reply.json.access_token as string;
  };
  const call = (token: string, method: string, path: string, body?: object) =>
    cloud.client({ authorization: `DPoP ${token}`, dpop: key.proof(method, path, token) })(
      method,
      path,
      body,
    );

  it("is registered, listed and removed by its owner, with the scope for it", async () => {
    const token = await tokenFor(mia, "mobile:registration");
    await done(call(token, "POST", "/v1/mobile/devices", phone));
    const devices = async (by: CloudUser) =>
      (await done(by.api("GET", "/v2/client/devices"))).json.devices;
    expect(await devices(mia)).toMatchObject([
      { deviceId: "phone-1", platform: "android", liveActivities: { enabled: false } },
    ]);
    expect(await devices(outsider)).toEqual([]);
    // Apps of before Android could not read it.
    expect((await done(mia.api("GET", "/v1/client/devices"))).json.devices).toEqual([]);

    const narrow = await tokenFor(mia, "environment:status");
    expect((await call(narrow, "POST", "/v1/mobile/devices", phone)).status).toBe(401);
    const theirs = await tokenFor(outsider, "mobile:registration");
    await call(theirs, "DELETE", "/v1/mobile/devices/phone-1");
    expect(await devices(mia)).toHaveLength(1);
    await done(call(token, "DELETE", "/v1/mobile/devices/phone-1"));
    expect(await devices(mia)).toEqual([]);
  });
});
