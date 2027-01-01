/**
 * What people manage about their own access without an administrator: a forgotten password, their
 * name, their API keys, and who may use their machines. Most of it is about who may not.
 */
import type { Cloud, CloudUser } from "@cabricode/cloud/testkit/cloudServer";
import { startSmtpServer } from "@cabricode/cloud/testkit/notificationReceivers";
import { startOidcProvider } from "@cabricode/cloud/testkit/oidcProvider";
import * as Redacted from "effect/Redacted";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { saveProfile } from "../../apps/cloud/src/auth/credentials.ts";
import { createSuperadminResetLink } from "../../apps/cloud/src/auth/PasswordResets.ts";
import { createDatabase } from "../../apps/cloud/src/testkit/realPostgres.ts";
import { done, type Instance, PASSWORD, startInstance } from "./instance.ts";

const NEW_PASSWORD = "another horse battery";
const RESET = "/v1/auth/password-reset";
const DASHBOARD = "http://admin.test";

let mail: Awaited<ReturnType<typeof startSmtpServer>>;
let idp: Awaited<ReturnType<typeof startOidcProvider>>;
let instance: Instance;
let cloud: Cloud;
let root: CloudUser;
beforeAll(async () => {
  [mail, idp] = await Promise.all([startSmtpServer(), startOidcProvider()]);
  instance = await startInstance({
    smtp: { url: Redacted.make(mail.url), from: "code@acme.test" },
    adminOrigin: DASHBOARD,
  });
  ({ cloud, root } = instance);
});
afterAll(async () => {
  await cloud.stop();
  await Promise.all([mail.stop(), idp.stop()]);
});
beforeEach(() => {
  mail.received.length = 0;
});

const bearer = (credential: string) => cloud.client({ authorization: `Bearer ${credential}` });
const requestReset = (email: string, from = cloud.client()) => from("POST", RESET, { email });
const completeReset = (token: string, newPassword = NEW_PASSWORD) =>
  cloud.client()("POST", `${RESET}/complete`, { token, newPassword });
const tokenIn = (text: string) => /\/reset-password#token=([\w-]+)/.exec(text)?.[1] ?? "";
const mailTo = (email: string) => mail.received.filter(({ to }) => to === email);
const mailedToken = async (email: string) => {
  const before = mailTo(email).length;
  await done(requestReset(email));
  await vi.waitFor(() => expect(mailTo(email).length).toBe(before + 1), { timeout: 5_000 });
  return tokenIn(mailTo(email).at(-1)!.source);
};
const resetsOf = (who: { readonly id: string }) =>
  instance.rows(`select * from cabricode_password_resets where user_id = '${who.id}'`);

describe("a forgotten password", () => {
  it("is set through a mailed link once, which ends everything else", async () => {
    const ada = await cloud.signUp("Ada");
    const cliToken = await instance.cliTokenOf(ada);
    const { key } = (await done(ada.api("POST", "/v1/account/api-keys", { name: "ci" }))).json;
    expect((await bearer(key)("GET", "/v1/orgs")).status).toBe(200);

    const other = await mailedToken(ada.email);
    const token = await mailedToken("ADA@example.com ".trim().toLowerCase());
    // Only the hash is kept.
    const stored = await resetsOf(ada);
    expect(stored).toHaveLength(2);
    expect(JSON.stringify(stored)).not.toContain(token);

    expect((await completeReset(token, "short")).status).toBe(400);
    await done(completeReset(token));
    for (const used of [token, other]) expect((await completeReset(used)).status).toBe(400);
    expect((await instance.trySignIn(ada.email)).status).toBe(401);
    expect((await instance.trySignIn(ada.email, NEW_PASSWORD)).status).toBe(200);
    for (const ended of [ada.jwt, cliToken, key]) {
      expect((await bearer(ended)("GET", "/v1/orgs")).status).toBe(401);
    }
    expect(await instance.audit("account.password_reset")).toMatchObject([
      { actorUserId: ada.id, targetId: ada.id, metadata: { revokedApiKeys: 1 } },
    ]);
  });

  it("answers the same for an address without an account, a ban or single sign-on", async () => {
    const ban = await cloud.signUp("Banned");
    await done(root.api("POST", `/v1/admin/users/${ban.id}/ban`, {}));
    const eve = await cloud.signUp("Eve");
    await done(
      root.api("POST", "/v1/admin/sso-providers", {
        providerId: "corp",
        issuer: idp.issuer,
        clientId: "cabricode",
        clientSecret: "the-client-secret",
        displayName: "Corp",
        domains: ["corp.test"],
        enabled: true,
        enforceSso: true,
      }),
    );
    const corporate = { email: "cora@corp.test", name: "Cora", password: PASSWORD };
    const { id } = (await done(root.api("POST", "/v1/admin/users", corporate))).json;

    const answers = [];
    for (const email of [eve.email, "nobody@example.com", ban.email, corporate.email]) {
      const { status, text } = await requestReset(email);
      answers.push([status, text]);
    }
    expect(answers).toEqual(answers.map(() => [204, ""]));
    // Hers is the only mail, and the last link asked for was for somebody else.
    await vi.waitFor(() => expect(mailTo(eve.email)).toHaveLength(1), { timeout: 5_000 });
    expect(mail.received).toHaveLength(1);
    expect([...(await resetsOf(ban)), ...(await resetsOf({ id }))]).toEqual([]);
  });

  it("refuses an old link, and one from before a new address or a ban", async () => {
    const old = await cloud.signUp("Olga");
    const token = await mailedToken(old.email);
    await instance.rows(
      `update cabricode_password_resets set expires_at = now() where user_id = '${old.id}'`,
    );
    expect((await completeReset(token)).status).toBe(400);

    const moved = await cloud.signUp("Mona");
    const stale = await mailedToken(moved.email);
    await done(root.api("PATCH", `/v1/admin/users/${moved.id}`, { email: "mona.new@example.com" }));
    expect((await completeReset(stale)).status).toBe(400);

    const bad = await cloud.signUp("Brutus");
    const banned = await mailedToken(bad.email);
    await done(root.api("POST", `/v1/admin/users/${bad.id}/ban`, {}));
    expect((await completeReset(banned)).status).toBe(400);
  });

  it("keeps the second factor", async () => {
    const mfa = await cloud.signUp("Mfa");
    await instance.rows(
      `insert into cabricode_user_mfa (user_id, secret_encrypted, enabled, verified_at)
       values ('${mfa.id}', 'x', true, now())`,
    );
    await done(completeReset(await mailedToken(mfa.email)));
    expect((await done(instance.trySignIn(mfa.email, NEW_PASSWORD))).json).toMatchObject({
      mfaRequired: true,
    });
  });

  it("limits how often an address and a network may ask", async () => {
    const statuses = [];
    for (let i = 0; i < 4; i++) statuses.push((await requestReset("flood@example.com")).status);
    expect(statuses).toEqual([204, 204, 204, 429]);
    const network = cloud.client();
    const many = [];
    for (let i = 0; i < 11; i++)
      many.push((await requestReset(`p${i}@example.com`, network)).status);
    expect(many.at(-1)).toBe(429);
    expect(many.slice(0, 10)).toEqual(Array.from({ length: 10 }, () => 204));
  });

  it("is an administrator's matter on a server without email, except for superadmins", async () => {
    const quiet = await startInstance();
    try {
      expect((await quiet.cloud.client()("GET", RESET)).json).toEqual({ email: false });
      expect((await cloud.client()("GET", RESET)).json).toEqual({ email: true });
      const asked = await quiet.cloud.client()("POST", RESET, { email: quiet.root.email });
      expect(asked.status).toBe(409);

      const user = await quiet.cloud.signUp("Una");
      const linkFor = (email: string) => quiet.cloud.run(createSuperadminResetLink(email));
      await expect(linkFor(user.email)).rejects.toThrow("No active superadmin");
      const link = await linkFor("Root@example.com");
      expect(link).toMatch(/^http:\/\/app\.test\/reset-password#token=/);
      const reset = await quiet.cloud.client()("POST", `${RESET}/complete`, {
        token: tokenIn(link),
        newPassword: NEW_PASSWORD,
      });
      expect(reset.status).toBe(204);
      expect((await quiet.trySignIn(quiet.root.email, NEW_PASSWORD)).status).toBe(200);
    } finally {
      await quiet.cloud.stop();
    }
  });

  it("leaves Better Auth's own endpoints closed", async () => {
    const ned = await cloud.signUp("Ned");
    for (const [path, body] of [
      ["update-user", { name: "X" }],
      ["change-email", { newEmail: "x@example.com" }],
      ["request-password-reset", { email: ned.email }],
      ["reset-password", { newPassword: NEW_PASSWORD, token: "x" }],
    ] as const) {
      expect((await ned.auth("POST", `/api/auth/${path}`, body)).status, path).toBe(404);
    }
  });
});

describe("names and addresses", () => {
  it("lets people change their own name, and nobody else's", async () => {
    const pia = await cloud.signUp("Pia");
    await done(pia.api("PUT", "/v1/account/profile", { name: " Pia Park " }));
    expect((await done(pia.api("GET", "/v1/account/profile"))).json).toEqual({
      name: "Pia Park",
      email: pia.email,
    });
    expect((await pia.api("PUT", "/v1/account/profile", { name: " " })).status).toBe(400);
    const { key } = (await done(pia.api("POST", "/v1/account/api-keys", { name: "ci" }))).json;
    const byKey = await bearer(key)("PUT", "/v1/account/profile", { name: "Bot" });
    expect(byKey.status).toBe(401);
  });

  it("lets a superadmin move an account to another address, which signs it out", async () => {
    const sam = await cloud.signUp("Sam");
    const tom = await cloud.signUp("Tom");
    const change = (by: CloudUser, body: object) =>
      by.api("PATCH", `/v1/admin/users/${sam.id}`, body);
    // Owners of orgs are administrators too.
    expect((await change(tom, { name: "Mallory" })).status).toBe(403);
    expect((await change(sam, { email: "x@example.com" })).status).toBe(403);
    expect((await change(root, { email: "TOM@example.com" })).status).toBe(409);
    expect((await change(root, { email: "nonsense" })).status).toBe(400);

    await done(change(root, { name: "Samuel" }));
    expect((await bearer(sam.jwt)("GET", "/v1/orgs")).status).toBe(200);
    const { json } = await done(change(root, { email: "Samuel@example.com" }));
    expect(json).toMatchObject({ name: "Samuel", email: "samuel@example.com" });
    expect((await bearer(sam.jwt)("GET", "/v1/orgs")).status).toBe(401);
    expect((await instance.trySignIn(sam.email)).status).toBe(401);
    expect((await instance.trySignIn("samuel@example.com")).status).toBe(200);
    expect((await instance.audit("user.updated"))[0]).toMatchObject({
      actorUserId: root.id,
      metadata: { changed: ["email"], from: sam.email, to: "samuel@example.com" },
    });
  });
});

describe("personal API keys", () => {
  const KEYS = "/v1/account/api-keys";

  it("are shown once, listed without the key, and stop when revoked", async () => {
    const kim = await cloud.signUp("Kim");
    const lee = await cloud.signUp("Lee");
    const created = await done(kim.api("POST", KEYS, { name: "deploys", expiresInDays: 30 }));
    const { key, apiKey } = created.json;
    expect(created.headers["cache-control"]).toContain("no-store");
    expect(key.startsWith(apiKey.start)).toBe(true);
    const daysLeft = (Date.parse(apiKey.expiresAt) - Date.parse(apiKey.createdAt)) / 86_400_000;
    expect(daysLeft).toBe(30);
    expect((await bearer(key)("GET", "/v1/orgs")).json.orgs).toHaveLength(1);

    const listed = await done(kim.api("GET", KEYS));
    expect(listed.json.apiKeys).toMatchObject([{ id: apiKey.id, name: "deploys" }]);
    expect(listed.text).not.toContain(key);
    expect((await done(lee.api("GET", KEYS))).json).toEqual({ apiKeys: [] });
    // A key cannot make or see keys.
    expect((await bearer(key)("GET", KEYS)).status).toBe(401);
    expect((await bearer(key)("POST", KEYS, { name: "more" })).status).toBe(401);

    expect((await lee.api("DELETE", `${KEYS}/${apiKey.id}`)).status).toBe(404);
    await done(kim.api("DELETE", `${KEYS}/${apiKey.id}`));
    expect((await bearer(key)("GET", "/v1/orgs")).status).toBe(401);
    expect((await instance.audit("api_key.created"))[0]!.metadata).not.toHaveProperty("key");
  });

  it("work on an API whose description is public", async () => {
    const { status, json } = await cloud.client()("GET", "/v1/openapi.json");
    expect(status).toBe(200);
    expect(json.openapi).toMatch(/^3\./);
    expect(Object.keys(json.paths)).toContain("/v1/issue-scopes/{scopeKey}/issues");
  });

  it("are refused to members of an org that turned them off", async () => {
    const own = await cloud.signUp("Orla");
    const max = await cloud.signUpAlone("Max");
    await cloud.join(own, max, "member");
    await done(max.api("PUT", "/v1/account/active-org", { organizationId: own.orgId }));
    await done(
      own.api("PATCH", `/v1/admin/orgs/${own.orgId}/settings`, { allowMemberApiKeys: false }),
    );
    expect((await max.api("POST", KEYS, { name: "ci" })).status).toBe(403);
    await done(own.api("POST", KEYS, { name: "ci" }));
  });

  it("are refused to a sign-in that one of the person's orgs does not accept", async () => {
    const own = await cloud.signUp("Petra");
    const quin = await cloud.signUpAlone("Quin");
    await cloud.join(own, quin, "member");
    const refusedUnder = async (policy: object) => {
      await done(own.api("PATCH", `/v1/admin/orgs/${own.orgId}/settings`, policy));
      const { status, json } = await quin.api("POST", KEYS, { name: "ci" });
      return [status, json.code];
    };
    await instance.rows(
      `update session set created_at = created_at - interval '2 days' where user_id = '${quin.id}'`,
    );
    expect(await refusedUnder({ sessionMaxAgeDays: 1 })).toEqual([
      401,
      "SESSION_EXPIRED_BY_ORG_POLICY",
    ]);
    expect(
      await refusedUnder({ sessionMaxAgeDays: null, requireMfaForPasswordUsers: true }),
    ).toEqual([403, "MFA_REQUIRED"]);
    expect((await done(quin.api("GET", KEYS))).json.apiKeys).toEqual([]);
  });

  it("are at most 50 per person", async () => {
    const kay = await cloud.signUp("Kay");
    await instance.rows(
      `insert into apikey (id, name, reference_id, key, created_at, updated_at)
       select 'kay-' || n, 'k' || n, '${kay.id}', 'hash-' || n, now(), now()
       from generate_series(1, 49) n`,
    );
    await done(kay.api("POST", KEYS, { name: "fiftieth" }));
    expect((await kay.api("POST", KEYS, { name: "one more" })).status).toBe(409);
  });
});

describe("who may use a machine", () => {
  const ACCESS = "/v1/environment-grants";

  it("is for its owner to see and to end, and told to them by mail", async () => {
    const boss = await cloud.signUp("Boss");
    const [mia, nia] = [await cloud.signUpAlone("Mia"), await cloud.signUpAlone("Nia")];
    await cloud.join(boss, mia, "member");
    await cloud.join(boss, nia, "member");
    await done(mia.api("PUT", "/v1/account/active-org", { organizationId: boss.orgId }));
    const { machine, host } = await cloud.onlineMachine(mia);
    const grants = `/v1/admin/orgs/${boss.orgId}/environments/${machine.environmentId}/grants`;
    const grant = async (subject: object) =>
      (await done(boss.api("POST", grants, { accessLevel: "operate", ...subject }))).json.id;
    const toNia = await grant({ subjectType: "user", subjectId: nia.id, expiresInHours: 8 });
    await grant({ subjectType: "role", subjectId: "viewer" });

    await vi.waitFor(() => expect(mailTo(mia.email)).toHaveLength(2), { timeout: 15_000 });
    const mails = mailTo(mia.email).map(({ source }) => source);
    expect(mails.join()).toContain("Nia can now use");
    expect(mails.join()).toContain("http://app.test/cabricode/access");

    const mine = (await done(mia.api("GET", ACCESS))).json.machines;
    expect(mine).toMatchObject([
      {
        environmentId: machine.environmentId,
        organizationId: boss.orgId,
        grants: [
          { id: toNia, subjectLabel: "Nia", accessLevel: "operate", grantedByName: "Boss" },
          { subjectType: "role", subjectLabel: "viewer", expiresAt: null },
        ],
      },
    ]);
    // Neither who holds the grant nor who gave it owns the machine.
    for (const who of [nia, boss]) {
      expect((await done(who.api("GET", ACCESS))).json).toEqual({ machines: [] });
      expect((await who.api("DELETE", `${ACCESS}/${toNia}`)).status).toBe(404);
    }
    const { key } = (await done(mia.api("POST", "/v1/account/api-keys", { name: "ci" }))).json;
    expect((await bearer(key)("DELETE", `${ACCESS}/${toNia}`)).status).toBe(401);

    const told = host.revocations.length;
    await done(mia.api("DELETE", `${ACCESS}/${toNia}`));
    expect(host.revocations.length).toBe(told + 1);
    expect(host.revocations.at(-1)).toMatchObject({ actorUserId: nia.id });
    expect((await mia.api("DELETE", `${ACCESS}/${toNia}`)).status).toBe(404);
    expect((await mia.api("DELETE", `${ACCESS}/not-a-uuid`)).status).toBe(404);
    expect((await done(mia.api("GET", ACCESS))).json.machines[0].grants).toHaveLength(1);
    expect((await instance.audit("grant.revoked"))[0]).toMatchObject({ actorUserId: mia.id });
  });

  it("tells an owner nothing about what they did themselves", async () => {
    const own = await cloud.signUp("Otis");
    const pal = await cloud.signUpAlone("Pal");
    await cloud.join(own, pal, "member");
    const { machine } = await cloud.onlineMachine(own);
    await done(
      own.api("POST", `/v1/admin/orgs/${own.orgId}/environments/${machine.environmentId}/grants`, {
        subjectType: "user",
        subjectId: pal.id,
        accessLevel: "connect",
      }),
    );
    expect(
      await instance.rows(`select id from cabricode_notifications where user_id = '${own.id}'`),
    ).toEqual([]);
  });
});

describe("an invitation", () => {
  it("says whether it lets in someone without an account", async () => {
    const closed = await startInstance({ allowPublicSignup: false });
    try {
      const invite = async (by: CloudUser, orgId: string) => {
        const path = `/v1/admin/orgs/${orgId}/invitations`;
        const email = `${by.id.slice(0, 8).toLowerCase()}@new.test`;
        const { invitation } = (await done(by.api("POST", path, { email, role: "member" }))).json;
        const preview = `/v1/invitations/${invitation.id}/preview`;
        return (await done(closed.cloud.client()("GET", preview))).json.canCreateAccount;
      };
      const person = { email: "ann@example.com", name: "Ann", password: PASSWORD };
      const org = { orgId: closed.root.orgId, role: "admin" };
      await done(closed.root.api("POST", "/v1/admin/users", { ...person, ...org }));
      const ann = await closed.signIn(person.email);
      expect(await invite(closed.root, closed.root.orgId)).toBe(true);
      expect(await invite(ann, closed.root.orgId)).toBe(false);
    } finally {
      await closed.cloud.stop();
    }
  });
});

describe("an invitation to an address that has to use single sign-on", () => {
  it("says so, and that it lets in whoever the provider or a superadmin lets in", async () => {
    const closed = await startInstance({ allowPublicSignup: false });
    const { root: admin } = closed;
    try {
      const person = { email: "ann@example.com", name: "Ann", password: PASSWORD };
      const joins = { orgId: admin.orgId, role: "admin" };
      await done(admin.api("POST", "/v1/admin/users", { ...person, ...joins }));
      const ann = await closed.signIn(person.email);
      const { id: staff } = (await done(admin.api("POST", "/v1/admin/orgs", { name: "Staff" })))
        .json;
      await done(
        admin.api("POST", "/v1/admin/sso-providers", {
          providerId: "corp",
          issuer: idp.issuer,
          clientId: "cabricode",
          clientSecret: "the-client-secret",
          displayName: "Corp",
          domains: ["corp.test"],
          enabled: true,
          enforceSso: true,
        }),
      );
      const configure = (input: object) =>
        done(admin.api("PATCH", "/v1/admin/sso-providers/corp", input));
      const invite = async (by: CloudUser, name: string) => {
        const path = `/v1/admin/orgs/${admin.orgId}/invitations`;
        const email = `${name}@Corp.test`;
        const { invitation } = (await done(by.api("POST", path, { email, role: "member" }))).json;
        return `/v1/invitations/${invitation.id}/preview`;
      };
      const read = async (preview: string) => {
        const { canCreateAccount, requiresSso } = (
          await done(closed.cloud.client()("GET", preview))
        ).json;
        return { canCreateAccount, requiresSso };
      };
      const [byRoot, byAnn] = [await invite(admin, "new"), await invite(ann, "other")];
      expect(await read(byRoot)).toEqual({ canCreateAccount: true, requiresSso: true });
      expect(await read(byAnn)).toEqual({ canCreateAccount: false, requiresSso: true });

      // Into whichever org: the invitation is for the one it names.
      await configure({ autoProvisionOrgId: staff });
      expect(await read(byAnn)).toEqual({ canCreateAccount: true, requiresSso: true });
      await done(admin.api("POST", `/v1/admin/orgs/${staff}/suspend`, {}));
      expect(await read(byAnn)).toEqual({ canCreateAccount: false, requiresSso: true });
      await done(admin.api("POST", `/v1/admin/orgs/${staff}/unsuspend`));

      // Nobody has to use the provider now, and a password opens no account for Ann's guest.
      await configure({ enforceSso: false });
      expect(await read(byAnn)).toEqual({ canCreateAccount: false, requiresSso: false });
      expect(await read(byRoot)).toEqual({ canCreateAccount: true, requiresSso: false });
    } finally {
      await closed.cloud.stop();
    }
  });
});

describe("the link to the dashboard", () => {
  it("is for whoever may use it", async () => {
    const own = await cloud.signUp("Dora");
    const mem = await cloud.signUpAlone("Dan");
    await cloud.join(own, mem, "member");
    const urlFor = async (who: CloudUser) =>
      (await done(who.api("GET", "/v1/account/active-org"))).json.dashboardUrl;
    expect([await urlFor(own), await urlFor(root), await urlFor(mem)]).toEqual([
      DASHBOARD,
      DASHBOARD,
      undefined,
    ]);
  });
});

const SERVER = process.env.CABRICODE_TEST_POSTGRES_URL ?? "";

// PGlite has one connection, so nothing ever happens at once there.
describe.skipIf(SERVER === "")("on a real PostgreSQL", () => {
  it("mails no link to an address that the account leaves at that moment", async () => {
    const database = await createDatabase(SERVER);
    await database.upgrade();
    const smtp = { url: Redacted.make(mail.url), from: "code@acme.test" };
    const own = await startInstance({ smtp }, database.db);
    try {
      const [mover, other] = [await own.cloud.signUp("Mover"), await own.cloud.signUp("Other")];
      const ask = (email: string) => done(own.cloud.client()("POST", RESET, { email }));
      const waiting = () =>
        own.rows(
          `select pid from pg_stat_activity
           where datname = current_database() and wait_event_type = 'Lock'`,
        );
      await database.db.transaction(async (tx) => {
        await saveProfile(
          tx,
          mover.id,
          { name: "Mover", email: "elsewhere@example.com" },
          { moved: true },
        );
        await ask(mover.email);
        await vi.waitFor(async () => expect(await waiting()).toHaveLength(1), { timeout: 5_000 });
      });
      await vi.waitFor(async () => expect(await waiting()).toEqual([]), { timeout: 5_000 });
      await ask(other.email);
      await vi.waitFor(() => expect(mailTo(other.email)).toHaveLength(1), { timeout: 5_000 });
      expect(mailTo(mover.email)).toEqual([]);
      expect(
        await own.rows(`select id from cabricode_password_resets where user_id = '${mover.id}'`),
      ).toEqual([]);
    } finally {
      await own.cloud.stop();
      expect(await database.drop()).toBe(0);
    }
  });

  it("takes a reset link once, and never deadlocks with other changes of the account", async () => {
    const database = await createDatabase(SERVER);
    await database.upgrade();
    const own = await startInstance({}, database.db);
    try {
      for (let round = 0; round < 5; round++) {
        const who = await own.cloud.signUp(`Racer${round}`);
        await done(own.root.api("PATCH", `/v1/admin/users/${who.id}/role`, { role: "superadmin" }));
        const link = await own.cloud.run(createSuperadminResetLink(who.email));
        const complete = () =>
          own.cloud.client()("POST", `${RESET}/complete`, {
            token: tokenIn(link),
            newPassword: NEW_PASSWORD,
          });
        const [profile, renamed, ...resets] = await Promise.all([
          who.api("PUT", "/v1/account/profile", { name: "Renamed" }),
          own.root.api("PATCH", `/v1/admin/users/${who.id}`, { name: "By an admin" }),
          complete(),
          complete(),
          complete(),
        ]);
        expect(resets.map(({ status }) => status).sort()).toEqual([204, 400, 400]);
        expect(renamed.status).toBe(200);
        // Their session may have ended first.
        expect([200, 204, 401]).toContain(profile.status);
        expect((await own.trySignIn(who.email, NEW_PASSWORD)).status).toBe(200);
      }
    } finally {
      await own.cloud.stop();
      expect(await database.drop()).toBe(0);
    }
  });
});
