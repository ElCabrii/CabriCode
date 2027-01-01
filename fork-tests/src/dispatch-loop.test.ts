/**
 * What becomes of an issue that was handed to an agent: what its machine reports, how many run at
 * once, what starts on a schedule, what stops by itself, and who may delete what was written.
 */
// oxlint-disable-next-line effecttsgo/node-builtin-import -- signs commands as Slack does.
import * as NodeCrypto from "node:crypto";

import {
  type CloudUser,
  epochSeconds,
  isoTime,
  makeMachine,
} from "@cabricode/cloud/testkit/cloudServer";
import { startWebhookReceiver } from "@cabricode/cloud/testkit/webhookReceiver";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

import { failAbandonedDispatches } from "../../apps/cloud/src/issues/dispatchReports.ts";
import { runScheduledRules } from "../../apps/cloud/src/issues/scheduledRules.ts";
import { sendSlackReplies } from "../../apps/cloud/src/issues/slackReplies.ts";
import { done, type Instance, startInstance } from "./instance.ts";

const SLACK_SECRET = "8f742231b10e8888abcd99yyyzzz85a5";
const PUBLIC_ORIGIN = "http://127.0.0.1:8080";

let instance: Instance;
let owner: CloudUser;
let member: CloudUser;
let other: CloudUser;
let viewer: CloudUser;
let outsider: CloudUser;

const admin = (path: string) => `/v1/admin/orgs/${owner.orgId}/${path}`;
const issuePath = (key: string) => `/v1/issue-scopes/${key.split("-")[0]}/issues/${key}`;

const sweep = () => instance.cloud.db.transaction((tx) => failAbandonedDispatches(tx));

const linkMachine = async (
  who: CloudUser = owner,
  machine = makeMachine(undefined, PUBLIC_ORIGIN),
) => {
  const { environmentId } = machine;
  const { environmentCredential } = await instance.cloud.link(who, machine);
  const send = instance.cloud.client({ authorization: `Bearer ${environmentCredential}` });
  const environment = `/v1/environments/${environmentId}`;
  const at = `${environment}/dispatches`;
  return {
    environmentId,
    label: machine.descriptor.label,
    relink: () => linkMachine(who, machine),
    unlink: () => done(who.api("DELETE", `/v1/client/environment-links/${environmentId}`)),
    send,
    queued: async (): Promise<Array<string>> =>
      (await done(send("GET", at))).json.dispatches.map(({ id }: { id: string }) => id),
    claim: (id: string) => send("POST", `${at}/${id}/claim`),
    complete: (id: string, body: object) => send("POST", `${at}/${id}/complete`, body),
    report: (id: string, body: object) => send("POST", `${at}/${id}/report`, body),
    active: async (): Promise<Array<Record<string, any>>> =>
      (await done(send("GET", `${environment}/active-dispatches`))).json.dispatches,
    says: (acceptsDispatches?: boolean) =>
      done(
        send("POST", `${environment}/posture`, {
          serverVersion: "1.0.0",
          osPlatform: "linux",
          hostname: "host",
          policyFingerprint: null,
          policyOrganization: null,
          activeProviders: [],
          ...(acceptsDispatches !== undefined && { acceptsDispatches }),
        }),
      ),
    limit: (maxConcurrentDispatches: number) =>
      owner.api("PATCH", admin(`environments/${environmentId}/ownership`), {
        maxConcurrentDispatches,
      }),
  };
};
type Machine = Awaited<ReturnType<typeof linkMachine>>;

let scopes = 0;
const newScope = async () => {
  const key = `LOOP${++scopes}`;
  await done(owner.api("POST", `/v1/orgs/${owner.orgId}/issue-scopes`, { key, name: key }));
  return key;
};
const newRule = async (scopeKey: string, { environmentId }: Machine, change: object = {}) =>
  (
    await done(
      owner.api("POST", admin("dispatch-rules"), {
        scopeKey,
        name: "Fix it",
        triggerType: "manual",
        targetEnvironmentId: environmentId,
        promptTemplate: "Work on {{issue.key}}",
        ...change,
      }),
    )
  ).json;
const newIssue = async (scopeKey: string, by = owner) =>
  (
    await done(
      by.api("POST", `/v1/issue-scopes/${scopeKey}/issues`, {
        title: "Login fails",
        body: "On Safari.",
        labels: [],
        assignees: [],
      }),
    )
  ).json.key as string;
const start = (issueKey: string, body: object, by = owner) =>
  by.api("POST", `${issuePath(issueKey)}/dispatch`, body);
const startOn = async (issueKey: string, { environmentId }: Machine) =>
  (await done(start(issueKey, { targetEnvironmentId: environmentId }))).json.id as string;
const dispatchesOf = async (scopeKey: string): Promise<Array<Record<string, any>>> =>
  (await done(owner.api("GET", admin(`dispatches?scopeKey=${scopeKey}`)))).json.items;
const commentsOf = async (issueKey: string): Promise<Array<Record<string, any>>> =>
  (await done(owner.api("GET", issuePath(issueKey)))).json.comments;
const automationOf = async (issueKey: string, by = owner) =>
  (await done(by.api("GET", `${issuePath(issueKey)}/automation`))).json;

beforeAll(async () => {
  instance = await startInstance({ publicOrigin: PUBLIC_ORIGIN });
  const { cloud } = instance;
  owner = await cloud.signUp("Olive");
  member = await cloud.signUp("Mia");
  other = await cloud.signUp("Otto");
  viewer = await cloud.signUp("Vic");
  outsider = await cloud.signUp("Oscar");
  await cloud.join(owner, member, "member");
  await cloud.join(owner, other, "member");
  await cloud.join(owner, viewer, "viewer");
});
afterAll(() => instance.cloud.stop());

describe("a run", () => {
  it("is followed to its end, in one comment that changes", async () => {
    const machine = await linkMachine();
    const scopeKey = await newScope();
    const { id: ruleId } = await newRule(scopeKey, machine);
    const issueKey = await newIssue(scopeKey);
    const { id } = (await done(start(issueKey, { ruleId }))).json;
    expect((await done(machine.claim(id))).json).toMatchObject({ takesReports: true });
    expect(await machine.active()).toMatchObject([{ id, issueKey, threadId: null }]);

    const running = { status: "running", threadId: "thread-1" };
    await done(machine.report(id, running));
    expect(await commentsOf(issueKey)).toMatchObject([
      { body: `An agent on ${machine.label} took up this issue.` },
    ]);
    const before = (await dispatchesOf(scopeKey))[0]!;
    expect(before).toMatchObject({ status: "running", threadId: "thread-1", completedAt: null });
    // The same again is no news.
    await done(machine.report(id, running));
    expect((await dispatchesOf(scopeKey))[0]).toEqual(before);

    await done(machine.report(id, { ...running, status: "waiting" }));
    expect((await commentsOf(issueKey))[0]!.body).toContain("waits for a person");
    // The run has not ended, so neither hand nor rule starts a second one.
    expect((await start(issueKey, { ruleId })).status).toBe(409);

    await done(
      machine.report(id, {
        ...running,
        status: "finished",
        resultText: "Fixed the cookie.",
        pullRequestUrls: ["https://github.com/acme/web/pull/7"],
      }),
    );
    const comments = await commentsOf(issueKey);
    expect(comments).toHaveLength(1);
    expect(comments[0]!.body).toBe(
      `An agent on ${machine.label} finished its work on this issue.\n\nFixed the cookie.\n\nPull requests:\n- https://github.com/acme/web/pull/7`,
    );
    const end = {
      status: "finished",
      resultText: "Fixed the cookie.",
      pullRequestUrls: ["https://github.com/acme/web/pull/7"],
    };
    expect(await dispatchesOf(scopeKey)).toMatchObject([
      { ...end, completedAt: expect.any(String) },
    ]);
    expect((await automationOf(issueKey, viewer)).runs).toMatchObject([
      { ...end, ruleName: "Fix it", environmentLabel: machine.label, threadId: "thread-1" },
    ]);
    const [entry] = await instance.audit("issue.dispatch_finished");
    expect(entry).toMatchObject({ targetId: issueKey, metadata: { dispatchId: id, ruleId } });
    expect(JSON.stringify(entry)).not.toContain("cookie");

    expect((await machine.report(id, running)).status).toBe(409);
    expect(await machine.active()).toEqual([]);
    await done(start(issueKey, { ruleId }));
  });

  it("is reported by its own machine alone, and only with what fits", async () => {
    const [machine, neighbour] = [await linkMachine(), await linkMachine()];
    const issueKey = await newIssue(await newScope());
    const id = await startOn(issueKey, machine);
    const path = `/v1/environments/${machine.environmentId}`;
    // Nobody has taken it yet.
    expect((await machine.report(id, { status: "finished" })).status).toBe(409);
    await done(machine.claim(id));
    for (const by of [neighbour.send, owner.api]) {
      expect((await by("GET", `${path}/active-dispatches`)).status).toBe(403);
      const report = by("POST", `${path}/dispatches/${id}/report`, { status: "finished" });
      expect((await report).status).toBe(403);
    }
    expect((await neighbour.report(id, { status: "finished" })).status).toBe(404);
    for (const bad of [
      { status: "completed" },
      { status: "finished", resultText: "r".repeat(2_001) },
      { status: "finished", pullRequestUrls: ["javascript:alert(1)"] },
      { status: "finished", pullRequestUrls: Array.from({ length: 11 }, () => "https://a.test") },
    ]) {
      expect((await machine.report(id, bad)).status, JSON.stringify(bad)).toBe(400);
    }
    expect(await machine.active()).toMatchObject([{ id, status: "running" }]);
  });

  it("is lost after a day of silence, and back with its machine", async () => {
    const machine = await linkMachine();
    const scopeKey = await newScope();
    const { id: ruleId } = await newRule(scopeKey, machine);
    const issueKey = await newIssue(scopeKey);
    const { id } = (await done(start(issueKey, { ruleId }))).json;
    await done(machine.claim(id));
    const running = { status: "running", threadId: "thread-2" };
    await done(machine.report(id, running));
    const silence = (hours: number) =>
      instance.rows(
        `update cabricode_issue_dispatches set last_reported_at = now() - interval '${hours} hours' where id = '${id}'`,
      );
    // Asking what it works on is a sign of life.
    await silence(23);
    await machine.active();
    await silence(1);
    await sweep();
    expect((await dispatchesOf(scopeKey))[0]!.status).toBe("running");

    await silence(25);
    await sweep();
    expect((await dispatchesOf(scopeKey))[0]).toMatchObject({ status: "lost" });
    expect((await instance.audit("issue.dispatch_lost"))[0]).toMatchObject({ targetId: issueKey });
    expect((await commentsOf(issueKey))[0]!.body).toContain("went silent");
    expect(await machine.active()).toMatchObject([{ id, status: "lost", threadId: "thread-2" }]);
    await done(machine.report(id, { ...running, status: "finished" }));
    expect((await dispatchesOf(scopeKey))[0]).toMatchObject({
      status: "finished",
      errorMessage: null,
    });
    expect(await commentsOf(issueKey)).toMatchObject([
      { body: `An agent on ${machine.label} finished its work on this issue.` },
    ]);
  });

  it("tells the people of its issue when it stops or waits, and its thread's owner only once", async () => {
    const machine = await linkMachine();
    const scopeKey = await newScope();
    const { id: ruleId } = await newRule(scopeKey, machine);
    for (const person of [owner, member, other]) {
      const choice = { type: "issue_run", channel: "email", enabled: true };
      await done(person.api("PUT", "/v1/account/notifications/preferences", choice));
    }
    const issueKey = await newIssue(scopeKey, member);
    const { id } = (await done(start(issueKey, { ruleId }))).json;
    const told = async () =>
      (
        await instance.rows(
          `select n.user_id from cabricode_notifications n join cabricode_issues i on i.id::text = n.subject_json->>'issueId'
           where n.type = 'issue_run' and i.title = 'Login fails' and i.scope_id = (select id from cabricode_issue_scopes where key = '${scopeKey}')
           order by n.created_at`,
        )
      ).map(({ user_id }) => user_id);
    await done(machine.claim(id));
    const running = { status: "running", threadId: "thread-told" };
    await done(machine.report(id, running));
    expect(await told()).toEqual([]);
    const waiting = { ...running, status: "waiting", publishesActivity: true };
    await done(machine.report(id, waiting));
    await done(machine.report(id, waiting));
    expect(await told()).toEqual([member.id]);

    await instance.rows(
      `update cabricode_issue_dispatches set last_reported_at = now() - interval '25 hours' where id = '${id}'`,
    );
    await sweep();
    // No thread says that a machine went silent, so its owner hears of it here.
    expect((await told()).slice(1).toSorted()).toEqual([member.id, owner.id].toSorted());

    // Nor does one whose activity stays on the machine, or that never began.
    await done(machine.report(id, { ...running, status: "finished" }));
    expect((await told()).slice(3).toSorted()).toEqual([member.id, owner.id].toSorted());
    const again = (await done(start(issueKey, { ruleId }))).json;
    await done(machine.claim(again.id));
    const failed = { status: "failed", errorMessage: "No project.", publishesActivity: true };
    await done(machine.report(again.id, failed));
    expect((await told()).slice(5).toSorted()).toEqual([member.id, owner.id].toSorted());
  });

  it("stays with its machine when that is unlinked and linked again, and with no other", async () => {
    const machine = await linkMachine();
    await done(machine.limit(1));
    const scopeKey = await newScope();
    const { id: ruleId } = await newRule(scopeKey, machine);
    const issueKey = await newIssue(scopeKey);
    const { id } = (await done(start(issueKey, { ruleId }))).json;
    await done(machine.claim(id));
    const running = { status: "running", threadId: "thread-3" };
    await done(machine.report(id, running));

    // Before anyone noticed: it still counts for the limit, which outlives the link too.
    await machine.unlink();
    const again = await machine.relink();
    await sweep();
    expect(await again.active()).toMatchObject([{ id, status: "running" }]);
    const waiting = await startOn(issueKey, again);
    expect(await again.queued()).toEqual([]);
    expect((await again.claim(waiting)).status).toBe(409);
    expect((await start(issueKey, { ruleId })).status).toBe(409);

    await again.unlink();
    await sweep();
    expect((await automationOf(issueKey)).runs).toMatchObject([
      { id: waiting, status: "failed" },
      { id, status: "lost" },
    ]);
    // Another computer under the same id, as a copied folder makes one.
    const copy = await linkMachine(owner, makeMachine(machine.environmentId, PUBLIC_ORIGIN));
    expect(await copy.active()).toEqual([]);
    expect((await copy.report(id, { status: "finished" })).status).toBe(404);
    await copy.unlink();

    const back = await machine.relink();
    expect(await back.active()).toMatchObject([{ id, status: "lost" }]);
    await done(back.report(id, running));
    expect((await start(issueKey, { ruleId })).status).toBe(409);
    await done(back.report(id, { ...running, status: "finished" }));
    await done(start(issueKey, { ruleId }));
  });

  it("is not hidden by the times that were skipped because of it", async () => {
    const machine = await linkMachine();
    const scopeKey = await newScope();
    const rule = { triggerType: "label_added", triggerLabel: "agent" };
    await newRule(scopeKey, machine, rule);
    const issueKey = await newIssue(scopeKey);
    for (let index = 0; index < 22; index++) {
      await done(owner.api("PATCH", issuePath(issueKey), { labels: ["agent"] }));
      await done(owner.api("PATCH", issuePath(issueKey), { labels: [] }));
    }
    const statuses = (await automationOf(issueKey)).runs.map(
      ({ status }: { status: string }) => status,
    );
    expect(statuses).toEqual([...Array.from({ length: 5 }, () => "skipped"), "queued"]);
  });
});

describe("the limits", () => {
  it("let so many run per rule and per machine, and the rest wait in order", async () => {
    const machine = await linkMachine();
    const scopeKey = await newScope();
    const rule = await newRule(scopeKey, machine, {
      triggerType: "issue_created",
      maxConcurrent: 2,
    });
    expect(rule).toMatchObject({ maxConcurrent: 2, targetAcceptsDispatches: null });
    for (let index = 0; index < 4; index++) await newIssue(scopeKey);
    const ids = (await dispatchesOf(scopeKey)).map(({ id }) => id).toReversed();
    expect(await machine.queued()).toEqual(ids.slice(0, 2));
    // A full rule holds up nobody else.
    const direct = [
      await startOn(`${scopeKey}-1`, machine),
      await startOn(`${scopeKey}-1`, machine),
    ];
    await done(machine.claim(ids[0]));
    await done(machine.claim(ids[1]));
    expect((await machine.claim(ids[2])).status).toBe(409);
    expect(await machine.queued()).toEqual(direct);
    expect((await done(machine.limit(3))).json).toMatchObject({ maxConcurrentDispatches: 3 });
    expect(await machine.queued()).toEqual(direct.slice(0, 1));
    await done(machine.claim(direct[0]!));
    expect(await machine.queued()).toEqual([]);
    expect((await machine.claim(direct[1]!)).status).toBe(409);
    // One that waits for a person keeps its place.
    await done(machine.report(ids[0], { status: "waiting", threadId: "t" }));
    expect(await machine.queued()).toEqual([]);
    await done(machine.report(ids[0], { status: "finished", threadId: "t" }));
    expect(await machine.queued()).toEqual([ids[2]]);
    expect((await dispatchesOf(scopeKey)).find(({ id }) => id === ids[2])!.status).toBe("queued");
    for (const bad of [0, 51]) expect((await machine.limit(bad)).status).toBe(400);
    expect((await instance.audit("environment.dispatch_limit_updated"))[0]).toMatchObject({
      targetId: machine.environmentId,
      metadata: { from: 4, to: 3 },
    });
  });

  it("do not let two claims share the last place", async () => {
    const machine = await linkMachine();
    await done(machine.limit(1));
    const issueKey = await newIssue(await newScope());
    const ids = [await startOn(issueKey, machine), await startOn(issueKey, machine)];
    const claims = await Promise.all(ids.map((id) => machine.claim(id)));
    expect(claims.map(({ status }) => status).toSorted()).toEqual([200, 409]);
  });
});

describe("a machine that does not take up issues", () => {
  it("says so, and rules leave a trace instead of work that waits for ever", async () => {
    const machine = await linkMachine();
    const scopeKey = await newScope();
    const { id: ruleId } = await newRule(scopeKey, machine, { triggerType: "issue_created" });
    const ruleNow = async () =>
      (await done(owner.api("GET", admin(`dispatch-rules?scopeKey=${scopeKey}`)))).json.rules[0];
    // An older machine reports without a word about it.
    await machine.says();
    expect((await ruleNow()).targetAcceptsDispatches).toBeNull();
    await machine.says(false);
    expect((await ruleNow()).targetAcceptsDispatches).toBe(false);
    const issueKey = await newIssue(scopeKey);
    expect(await dispatchesOf(scopeKey)).toMatchObject([
      { status: "skipped", errorMessage: expect.stringContaining("does not take up issues") },
    ]);
    expect((await start(issueKey, { ruleId })).status).toBe(409);
    expect((await automationOf(issueKey)).rules).toMatchObject([
      { id: ruleId, acceptsDispatches: false },
    ]);
    // Looking for work shows that it does.
    await machine.queued();
    expect((await ruleNow()).targetAcceptsDispatches).toBe(true);
    await done(start(issueKey, { ruleId }));
  });
});

describe("a schedule", () => {
  const daily = {
    triggerType: "schedule",
    schedule: { timeOfDay: "07:30", weekdays: [0, 1, 2, 3, 4, 5, 6], timeZone: "Europe/Paris" },
  };
  const makeDue = (ruleId: string) =>
    instance.rows(
      `update cabricode_issue_dispatch_rules set next_run_at = now() - interval '3 days' where id = '${ruleId}'`,
    );
  const nextRun = async (ruleId: string) =>
    (
      await instance.rows(
        `select next_run_at > now() as ahead from cabricode_issue_dispatch_rules where id = '${ruleId}'`,
      )
    )[0]!.ahead;
  const tick = () => instance.cloud.run(runScheduledRules);

  it("runs once when it is due, on one issue for as long as that is open", async () => {
    const machine = await linkMachine();
    const scopeKey = await newScope();
    const rule = await newRule(scopeKey, machine, { ...daily, name: "Nightly triage" });
    expect(rule).toMatchObject({ ...daily, nextRunAt: expect.any(String) });
    await tick();
    expect(await dispatchesOf(scopeKey)).toEqual([]);

    await makeDue(rule.id);
    // Two workers at once, and three days late: one run.
    await Promise.all([tick(), tick()]);
    await tick();
    const [first, ...rest] = (await dispatchesOf(scopeKey)) as [Record<string, any>];
    expect(rest).toEqual([]);
    expect(first).toMatchObject({
      status: "queued",
      triggerSource: "schedule",
      issueKey: `${scopeKey}-1`,
      requestedByUserId: owner.id,
    });
    expect(await nextRun(rule.id)).toBe(true);
    // A machine from before schedules reads it as a rule's work.
    const listed = await done(
      machine.send("GET", `/v1/environments/${machine.environmentId}/dispatches`),
    );
    expect(listed.json.dispatches).toMatchObject([{ id: first.id, triggerSource: "auto_rule" }]);
    expect((await done(machine.claim(first.id))).json.triggerSource).toBe("auto_rule");

    await makeDue(rule.id);
    await tick();
    expect((await dispatchesOf(scopeKey))[0]).toMatchObject({
      status: "skipped",
      errorMessage: "The rule already has an agent on this issue.",
    });
    await done(machine.report(first.id, { status: "finished", threadId: "t-s" }));
    await makeDue(rule.id);
    await tick();
    expect((await dispatchesOf(scopeKey))[0]).toMatchObject({
      status: "queued",
      issueKey: `${scopeKey}-1`,
    });
    const { states } = (await done(owner.api("GET", issuePath(`${scopeKey}-1`)))).json;
    const closed = states.find(({ category }: { category: string }) => category === "closed").name;
    await done(owner.api("POST", `${issuePath(`${scopeKey}-1`)}/state`, { state: closed }));
    await makeDue(rule.id);
    await tick();
    expect((await dispatchesOf(scopeKey))[0]).toMatchObject({ issueKey: `${scopeKey}-2` });
  });

  it("stands still while its rule is off or its scope is archived", async () => {
    const machine = await linkMachine();
    const scopeKey = await newScope();
    const rule = await newRule(scopeKey, machine, { ...daily, enabled: false });
    expect(rule.nextRunAt).toBeNull();
    const on = await newRule(scopeKey, machine, daily);
    await makeDue(on.id);
    await done(owner.api("PATCH", admin(`issue-scopes/${scopeKey}`), { archived: true }));
    await tick();
    expect(await dispatchesOf(scopeKey)).toEqual([]);
    expect(await nextRun(on.id)).toBe(false);
  });

  it("needs a time, a day and a zone that exist, and a rule that runs by it", async () => {
    const machine = await linkMachine();
    const scopeKey = await newScope();
    for (const change of [
      { triggerType: "schedule" },
      { schedule: daily.schedule },
      { ...daily, schedule: { ...daily.schedule, timeZone: "Mars/Olympus" } },
      { ...daily, schedule: { ...daily.schedule, timeOfDay: "24:00" } },
      { ...daily, schedule: { ...daily.schedule, weekdays: [] } },
      { ...daily, schedule: { ...daily.schedule, weekdays: [7] } },
    ]) {
      await expect(newRule(scopeKey, machine, change), JSON.stringify(change)).rejects.toThrow(
        /^400/,
      );
    }
  });
});

describe("a budget that pauses automation", () => {
  it("stops what starts by itself, and nothing that a person starts", async () => {
    const boss = owner;
    const machine = await linkMachine(member);
    await done(
      boss.api("PATCH", admin(`environments/${machine.environmentId}/ownership`), {
        ownershipMode: "org",
      }),
    );
    await done(boss.api("PATCH", admin("settings"), { usageReportingEnabled: true }));
    const scopeKey = await newScope();
    const { id: ruleId } = await newRule(scopeKey, machine, { triggerType: "issue_created" });
    await newIssue(scopeKey);
    const [waiting] = (await dispatchesOf(scopeKey)) as [Record<string, any>];

    const budgets = admin("budgets");
    const input = { name: "Mia", scopeType: "user", scopeId: member.id, monthlyTokenLimit: 100 };
    const budget = (await done(boss.api("POST", budgets, input))).json;
    expect(budget).toMatchObject({ pauseAutomation: false });
    await done(
      member.api("POST", "/v1/usage/report", {
        orgId: boss.orgId,
        environmentId: "laptop",
        buckets: [
          {
            bucketDate: isoTime(epochSeconds()).slice(0, 10),
            provider: "claude",
            model: "claude-opus-5-6",
            turnCount: 1,
            inputTokens: 100,
            outputTokens: 0,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            estimatedCostUsdMicros: 0,
          },
        ],
      }),
    );
    // Exceeded, but nobody asked it to stop anything.
    expect(await machine.queued()).toEqual([waiting.id]);
    await done(boss.api("PATCH", `${budgets}/${budget.id}`, { pauseAutomation: true }));
    expect((await instance.audit("budget.updated"))[0]).toMatchObject({
      metadata: { pauseAutomation: { from: false, to: true } },
    });

    expect(await machine.queued()).toEqual([]);
    expect((await machine.claim(waiting.id)).status).toBe(409);
    const issueKey = await newIssue(scopeKey);
    expect((await dispatchesOf(scopeKey))[0]).toMatchObject({
      status: "skipped",
      errorMessage: expect.stringContaining("budget is used up"),
    });
    const { id } = (await done(start(issueKey, { ruleId }))).json;
    expect(await machine.queued()).toEqual([id]);
    await done(machine.claim(id));
    // It covers Mia alone, whose machine this is.
    const ownMachine = await linkMachine();
    await newRule(scopeKey, ownMachine, { triggerType: "issue_created", name: "Elsewhere" });
    await newIssue(scopeKey);
    expect(await ownMachine.queued()).toHaveLength(1);

    await done(boss.api("PATCH", `${budgets}/${budget.id}`, { pauseAutomation: false }));
    expect(await machine.queued()).toContain(waiting.id);
  });
});

describe("the webhooks", () => {
  it("hear of issues when they ask for them, without an entry in the audit log", async () => {
    const receiver = await startWebhookReceiver();
    const newHook = (name: string, events: ReadonlyArray<string>) =>
      done(
        owner.api("POST", "/v1/admin/webhooks", {
          orgId: owner.orgId,
          name,
          url: `${receiver.url}?${name}`,
          events,
        }),
      );
    const hooks = [
      (await newHook("issues", ["issue.*"])).json.webhook.id,
      (await newHook("everything", ["*"])).json.webhook.id,
      (await newHook("comments", ["issue.commented"])).json.webhook.id,
    ];
    const machine = await linkMachine();
    const scopeKey = await newScope();
    const issueKey = await newIssue(scopeKey);
    await done(owner.api("POST", `${issuePath(issueKey)}/comments`, { body: "hunter2" }));
    const { states } = (await done(owner.api("GET", issuePath(issueKey)))).json;
    const state = states.find(({ category }: { category: string }) => category === "closed").name;
    await done(owner.api("POST", `${issuePath(issueKey)}/state`, { state }));
    const id = await startOn(issueKey, machine);
    await done(machine.claim(id));
    await done(machine.report(id, { status: "waiting", threadId: "t-w" }));
    await done(machine.report(id, { status: "failed", threadId: "t-w", errorMessage: "No." }));
    const sentTo = async (hook: string) =>
      (
        await instance.rows(
          `select event_action, audit_log_id, payload_json from cabricode_webhook_deliveries where webhook_id = '${hook}' order by created_at, id`,
        )
      ).map(({ event_action, audit_log_id, payload_json }) => {
        expect(JSON.stringify(payload_json)).not.toMatch(/hunter2|Login fails/u);
        expect(payload_json).toMatchObject({
          action: event_action,
          targetId: issueKey,
          actorEmail: owner.email,
          createdAt: expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/u),
        });
        return [event_action, audit_log_id !== null];
      });
    const audited = [
      ["issue.dispatched", true],
      ["issue.dispatch_failed", true],
    ];
    expect((await sentTo(hooks[0])).toSorted()).toEqual(
      [
        ["issue.created", false],
        ["issue.commented", false],
        ["issue.state_changed", false],
        ["issue.dispatch_waiting", false],
        ...audited,
      ].toSorted(),
    );
    expect((await sentTo(hooks[2])).toSorted()).toEqual([["issue.commented", false]]);
    const everything = await instance.rows(
      `select event_action from cabricode_webhook_deliveries where webhook_id = '${hooks[1]}' and event_action like 'issue.%'`,
    );
    expect(everything.map(({ event_action }) => event_action).toSorted()).toEqual(
      audited.map(([action]) => action).toSorted(),
    );
    expect(await instance.audit("issue.commented")).toEqual([]);
    for (const hook of hooks) await done(owner.api("DELETE", `/v1/admin/webhooks/${hook}`));
    await receiver.stop();
  });
});

describe("a Slack command", () => {
  const command = async (endpointId: string, fields: Record<string, string>) => {
    const text = new URLSearchParams({
      user_name: "ada",
      channel_name: "ops",
      ...fields,
    }).toString();
    const at = String(epochSeconds());
    const signature = NodeCrypto.createHmac("sha256", SLACK_SECRET)
      .update(`v0:${at}:${text}`)
      .digest("hex");
    return instance.cloud.client({
      "content-type": "application/x-www-form-urlencoded",
      "x-slack-request-timestamp": at,
      "x-slack-signature": `v0=${signature}`,
    })("POST", `/v1/integrations/chatops/${endpointId}`, text);
  };
  const newEndpoint = async (scopeKey: string, defaultRuleId: string) =>
    (
      await done(
        owner.api("POST", admin("chatops-endpoints"), {
          scopeKey,
          provider: "slack",
          name: "Slack",
          secret: SLACK_SECRET,
          defaultRuleId,
        }),
      )
    ).json.endpoint.id as string;
  const answer = () => instance.cloud.run(sendSlackReplies);

  it("gets the result once, at the address that Slack gave", async () => {
    const receiver = await startWebhookReceiver();
    const machine = await linkMachine();
    const scopeKey = await newScope();
    const { id: ruleId } = await newRule(scopeKey, machine);
    const endpoint = await newEndpoint(scopeKey, ruleId);
    const filed = await done(
      command(endpoint, { text: "Login fails", response_url: receiver.url }),
    );
    expect(filed.json.text).toContain("You get its answer here.");
    const [{ id }] = (await dispatchesOf(scopeKey)) as [Record<string, any>];
    const stored = () =>
      instance.rows(
        `select reply_url_encrypted from cabricode_issue_dispatches where id = '${id}'`,
      );
    expect((await stored())[0]!.reply_url_encrypted).toMatch(/^v1\./u);
    await answer();
    expect(receiver.received).toEqual([]);
    await done(machine.claim(id));
    await done(
      machine.report(id, {
        status: "finished",
        threadId: "t-c",
        resultText: "Done <!channel> & ok",
      }),
    );
    await answer();
    // The server's own worker may have taken it first, and still be sending.
    await expect.poll(() => receiver.received.length).toBe(1);
    await answer();
    expect(receiver.received).toHaveLength(1);
    expect(receiver.received[0]!.json.response_type).toBe("ephemeral");
    expect(receiver.received[0]!.json.text).toContain(`${scopeKey}-1: The agent finished.`);
    expect(receiver.received[0]!.json.text).toContain("Done &lt;!channel&gt; &amp; ok");
    expect(await stored()).toEqual([{ reply_url_encrypted: null }]);

    // Before Slack stops taking answers, whoever asked hears that it takes longer.
    await done(command(endpoint, { text: "Slow one", response_url: receiver.url }));
    await instance.rows(
      `update cabricode_issue_dispatches set created_at = now() - interval '26 minutes' where status = 'queued' and reply_url_encrypted is not null`,
    );
    await answer();
    await expect.poll(() => receiver.received.length).toBe(2);
    expect(receiver.received.at(-1)!.json.text).toContain("No machine has taken it yet");
    await receiver.stop();
  });

  it("is answered nowhere else, and says at once when no agent starts", async () => {
    const machine = await linkMachine();
    const scopeKey = await newScope();
    const { id: ruleId } = await newRule(scopeKey, machine);
    const endpoint = await newEndpoint(scopeKey, ruleId);
    for (const response_url of [
      "https://example.com/hook",
      "https://hooks.slack.com.example.com/x",
      "http://hooks.slack.com/x",
      "https://hooks.slack.com:8443/x",
      "http://169.254.169.254/latest",
      "nonsense",
    ]) {
      const filed = await done(command(endpoint, { text: "Login fails", response_url }));
      expect(filed.json.text, response_url).not.toContain("You get its answer here.");
    }
    expect(
      await instance.rows(
        "select id from cabricode_issue_dispatches where reply_url_encrypted is not null",
      ),
    ).toEqual([]);
    await machine.says(false);
    const refused = await done(
      command(endpoint, { text: "More", response_url: "https://hooks.slack.com/commands/T/1/x" }),
    );
    expect(refused.json.text).toContain("No agent starts on it: The machine does not take up");
  });
});

describe("what was written", () => {
  const remove = (by: CloudUser, path: string) => by.api("DELETE", path);

  it("is deleted by its author or whoever manages the org, for good", async () => {
    const scopeKey = await newScope();
    const issueKey = await newIssue(scopeKey, member);
    const comment = async (by: CloudUser, body: string) => {
      await done(by.api("POST", `${issuePath(issueKey)}/comments`, { body }));
      return `${issuePath(issueKey)}/comments/${(await commentsOf(issueKey)).at(-1)!.id}`;
    };
    const mine = await comment(member, "password: hunter4");
    const theirs = await comment(owner, "Noted.");
    expect(await automationOf(issueKey, viewer)).toMatchObject({ mayDelete: "none", rules: [] });
    expect(await automationOf(issueKey, member)).toMatchObject({
      mayDelete: "own",
      viewer: member.email,
    });
    expect((await automationOf(issueKey)).mayDelete).toBe("all");
    expect((await outsider.api("GET", `${issuePath(issueKey)}/automation`)).status).toBe(404);

    for (const [by, path, status] of [
      [other, mine, 403],
      [viewer, mine, 403],
      [outsider, mine, 404],
      [member, theirs, 403],
      [other, issuePath(issueKey), 403],
      [viewer, issuePath(issueKey), 403],
      [outsider, issuePath(issueKey), 404],
    ] as const) {
      expect((await remove(by, path)).status, path).toBe(status);
    }
    const elsewhere = mine.replace(issueKey, await newIssue(scopeKey, member));
    expect((await remove(member, elsewhere)).status).toBe(404);
    await done(remove(member, mine));
    expect((await remove(member, mine)).status).toBe(404);
    expect(await commentsOf(issueKey)).toHaveLength(1);
    expect(
      await instance.rows("select id from cabricode_issue_comments where body like '%hunter4%'"),
    ).toEqual([]);
    const [entry] = await instance.audit("issue.comment_deleted");
    expect(entry).toMatchObject({ actorUserId: member.id, targetId: issueKey });
    expect(JSON.stringify(entry)).not.toContain("hunter4");

    await done(remove(member, issuePath(issueKey)));
    expect((await owner.api("GET", issuePath(issueKey))).status).toBe(404);
    expect((await instance.audit("issue.deleted"))[0]).toMatchObject({ targetId: issueKey });
    // No later issue takes over what links to this one.
    expect(await newIssue(scopeKey)).toBe(`${scopeKey}-3`);
  });

  it("is no agent's to delete, and takes what an agent said along", async () => {
    const machine = await linkMachine(member);
    const scopeKey = await newScope();
    const issueKey = await newIssue(scopeKey, member);
    expect((await machine.send("DELETE", issuePath(issueKey))).status).toBe(401);
    const { id } = (
      await done(start(issueKey, { targetEnvironmentId: machine.environmentId }, member))
    ).json;
    await done(machine.claim(id));
    await done(machine.report(id, { status: "waiting", threadId: "t-d", resultText: "hunter3" }));
    const [told] = await commentsOf(issueKey);
    await done(remove(owner, `${issuePath(issueKey)}/comments/${told!.id}`));
    expect((await automationOf(issueKey)).runs[0].resultText).toBeNull();
    const saidSecret = () =>
      instance.rows(`select id from cabricode_issue_dispatches where result_text like '%hunter3%'`);
    expect(await saidSecret()).toEqual([]);
    // Nobody gets back a comment they deleted.
    await done(
      machine.report(id, { status: "finished", threadId: "t-d", resultText: "Still hunter3" }),
    );
    expect(await commentsOf(issueKey)).toEqual([]);
    expect((await automationOf(issueKey)).runs).toMatchObject([
      { status: "finished", resultText: null },
    ]);
    expect(await saidSecret()).toEqual([]);
    await done(remove(owner, issuePath(issueKey)));
    expect((await machine.report(id, { status: "finished" })).status).toBe(404);
    expect(await machine.active()).toEqual([]);
  });
});
