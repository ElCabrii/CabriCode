/**
 * The address of a webhook task on a linked machine, called from outside: what reaches the real
 * server through its tunnel, what does not, and what the cloud keeps while the machine is offline.
 */
// oxlint-disable effecttsgo/node-builtin-import -- plays the services that call webhooks.
import * as NodeCrypto from "node:crypto";

import { epochSeconds, makeMachine, startCloud } from "@cabricode/cloud/testkit/cloudServer";
import { CommandId, ProjectId, ScheduledTaskId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { afterAll, beforeAll, describe, expect, it, vi } from "vite-plus/test";

import { reencryptSecrets } from "../../apps/cloud/src/reencryptSecrets.ts";
import { createDatabase } from "../../apps/cloud/src/testkit/realPostgres.ts";
import { pruneHeldWebhooks } from "../../apps/cloud/src/tunnel/HeldWebhooks.ts";
import {
  type Host,
  type Rpc,
  type SecureCloud,
  startHost,
  startSecureCloud,
} from "../../apps/server/testkit/CabriCodeHost.ts";

type Cloud = SecureCloud["cloud"];
/** Starting a server takes a few seconds, and the tunnel a few more. */
const SLOW = 60_000;
const SERVER = process.env.CABRICODE_TEST_POSTGRES_URL ?? "";

const rowsOf = async (cloud: Cloud, query: string) =>
  ((await cloud.db.execute(query)) as unknown as { rows: Array<Record<string, unknown>> }).rows;
const heldRows = (cloud: Cloud) =>
  rowsOf(cloud, "select * from cabricode_held_webhooks order by sequence");

describe("a webhook task on a linked machine", () => {
  let secure: SecureCloud;
  let cloud: Cloud;
  let owner: Awaited<ReturnType<Cloud["signUp"]>>;
  let host: Host;
  let rpc: Rpc;
  let taskId: ScheduledTaskId;
  let url: URL;

  const call = (method: string, path: string, options: Parameters<Cloud["send"]>[2] = {}) =>
    cloud.send(method, path, { host: url.host, ...options });
  const deliveries = async () => {
    const { deliveries } = await cloud.run(
      rpc.client["scheduledTasks.listWebhookDeliveries"]({ id: taskId, acceptAnyOutcome: true }),
    );
    return deliveries.toReversed();
  };
  const deliveryOf = async (deliveryId: Awaited<ReturnType<typeof deliveries>>[number]["id"]) => {
    const { delivery } = await cloud.run(
      rpc.client["scheduledTasks.getWebhookDelivery"]({
        id: taskId,
        deliveryId,
        acceptAnyOutcome: true,
      }),
    );
    return delivery;
  };
  const hold = (holdWebhooksWhileOffline: boolean) =>
    host.asLocalUser("POST", "/api/connect/preferences", {
      publishAgentActivity: false,
      holdWebhooksWhileOffline,
    });

  beforeAll(async () => {
    secure = await startSecureCloud();
    ({ cloud } = secure);
    owner = await cloud.signUp("Olive");
    host = await startHost(secure);
    await host.link(owner);
    rpc = await host.openLocalRpc();
    const projectId = ProjectId.make(NodeCrypto.randomUUID());
    await cloud.run(
      rpc.client["projects.mutate"]({
        type: "project.create",
        commandId: CommandId.make(NodeCrypto.randomUUID()),
        projectId,
        title: "Hooks",
        workspaceRoot: host.workspace,
      }),
    );
    const upsert = (id?: ScheduledTaskId) =>
      cloud.run(
        rpc.client["scheduledTasks.upsert"]({
          ...(id && { id }),
          title: "On a push",
          prompt: "Look at {{body.n}}",
          enabled: true,
          schedule: { type: "webhook" },
          projectId,
          workspaceStrategy: { type: "root" },
          modelSelection: { instanceId: ProviderInstanceId.make("devReplay"), model: "multi-turn" },
          runtimeMode: "full-access",
          interactionMode: "default",
        }),
      );
    taskId = (await upsert()).task.id;
    // The machine learns its hostname once its tunnel is up.
    const address = await vi.waitFor(
      async () => {
        const { task } = await upsert(taskId);
        if (!task.webhook?.url) throw new Error("no public address yet");
        return task.webhook.url;
      },
      { timeout: SLOW, interval: 200 },
    );
    url = new URL(address);
  }, 2 * SLOW);
  afterAll(async () => {
    await rpc?.close();
    await host?.goOffline();
    await secure?.stop();
  }, SLOW);

  it("is called at the machine's own public address, and nothing else there opens", async () => {
    expect(url.protocol).toBe("https:");
    expect(url.port).toBe(new URL(secure.publicOrigin).port);
    expect(url.host).not.toBe(new URL(secure.publicOrigin).host);
    expect(url.pathname).toMatch(/^\/api\/hooks\/[^/]+\/[^/]+$/);

    const taken = await call("POST", url.pathname, { body: { n: 1 } });
    expect(taken.status, taken.text).toBe(202);
    const before = await deliveries();
    expect(before).toHaveLength(1);

    const wrongToken = url.pathname.replace(/[^/]+$/, "not-the-token");
    expect((await call("POST", wrongToken, { body: { n: 1 } })).status).toBe(404);
    expect((await call("POST", "/api/hooks/other/token", { body: {} })).status).toBe(404);

    // The token opens the hook and no other route, wherever it is put.
    const token = url.pathname.split("/").at(-1)!;
    const authorization = `Bearer ${token}`;
    const session = await call("GET", "/api/auth/session", { headers: { authorization } });
    expect(session.json).toMatchObject({ authenticated: false });
    for (const [method, path] of [
      ["POST", "/api/auth/websocket-ticket/rpc"],
      ["GET", "/api/connect/link-state"],
      ["POST", "/api/connect/unlink"],
      ["POST", "/api/cabricode/cloud/revoke-actor"],
      ["GET", `${url.pathname}/../../../connect/link-state`],
    ] as const) {
      const refused = await call(method, path, { headers: { authorization }, body: {} });
      expect(refused.status, `${method} ${path}`).toBeGreaterThanOrEqual(400);
      expect(refused.status, `${method} ${path}`).toBeLessThan(500);
    }

    // A caller who poses as the cloud does not choose which delivery this is, or when it came.
    const posing = {
      "x-t3-relay-delivery": "forged.proof.here",
      "x-t3-relay-delivery-id": "the-same",
      "x-t3-relay-received-at": "2020-01-01T00:00:00.000Z",
    };
    for (let n = 0; n < 2; n += 1) {
      const posed = await call("POST", url.pathname, { headers: posing, body: { n } });
      expect(posed.status, posed.text).toBe(202);
    }
    const posed = (await deliveries()).slice(1);
    expect(posed.map(({ outcome }) => outcome)).toEqual(["accepted", "accepted"]);
    for (const { receivedAt } of posed) expect(String(receivedAt)).not.toContain("2020");
  });

  it(
    "fails while the machine is offline, or waits for it and arrives in order",
    async () => {
      let seen = (await deliveries()).length;
      await hold(true);
      // A caller's own trace must not pass for the cloud's, which the machine trusts and reports.
      const trace = {
        traceparent: `00-${"a".repeat(32)}-${"b".repeat(16)}-01`,
        "x-b3-traceid": "a",
      };
      expect((await call("POST", url.pathname, { headers: trace, body: {} })).status).toBe(202);
      const { headers } = await deliveryOf((await deliveries()).at(-1)!.id);
      expect(headers).toHaveProperty("content-type");
      expect(Object.keys(headers).filter((name) => /trace|b3/.test(name))).toEqual([]);
      seen += 1;
      // Holding changes nothing while it is there.
      expect((await call("POST", url.pathname, { body: { n: "live" } })).status).toBe(202);
      expect(await heldRows(cloud)).toEqual([]);
      const [entry] = await rowsOf(
        cloud,
        "select metadata_json from cabricode_audit_logs where action = 'environment.webhook_holding_changed'",
      );
      expect(entry!.metadata_json).toEqual({ enabled: true });

      await rpc.close();
      await host.goOffline();
      await expect.poll(async () => (await call("GET", "/")).status, { timeout: SLOW }).toBe(530);

      const startedAt = epochSeconds();
      for (const n of ["first", "second", "third"]) {
        const kept = await call("POST", `${url.pathname}?from=test`, {
          headers: { "x-t3-relay-delivery-id": "the-same" },
          body: { n, secret: "do-not-store-me" },
        });
        expect(kept.status, kept.text).toBe(202);
        expect(kept.json).toEqual({ queued: true });
      }
      // Nothing else waits, and nothing too large does.
      expect((await call("GET", "/api/auth/session")).status).toBe(530);
      expect((await call("DELETE", url.pathname)).status).toBe(530);
      const large = await call("POST", url.pathname, { body: "x".repeat(1024 * 1024 + 1) });
      expect(large.status).toBe(413);

      const stored = await heldRows(cloud);
      expect(stored).toHaveLength(3);
      const text = JSON.stringify(stored);
      const [hookId, token] = url.pathname.split("/").slice(-2);
      for (const secret of [hookId!, decodeURIComponent(hookId!), token!, "do-not-store-me"]) {
        expect(text).not.toContain(secret);
      }

      const backAt = epochSeconds();
      await host.start();
      rpc = await host.openLocalRpc();
      await expect
        .poll(async () => (await deliveries()).length, { timeout: SLOW, interval: 200 })
        .toBe(seen + 4);
      const late = (await deliveries()).slice(-3);
      const arrived = await Promise.all(late.map(({ id }) => deliveryOf(id)));
      expect(arrived.map(({ body }) => JSON.parse(body).n)).toEqual(["first", "second", "third"]);
      // The machine trusts the time that the cloud signed, which is before it came back.
      for (const { receivedAt, outcome } of late) {
        expect(outcome).toBe("accepted");
        expect(Date.parse(String(receivedAt)) / 1000).toBeGreaterThanOrEqual(startedAt);
        expect(Date.parse(String(receivedAt)) / 1000).toBeLessThan(backAt + 1);
      }
      await expect.poll(() => heldRows(cloud), { timeout: SLOW }).toEqual([]);

      // Removed in Account and linked again: the new link holds them too, as Settings still says.
      const removed = await owner.api(
        "DELETE",
        `/v1/client/environment-links/${host.environmentId}`,
      );
      expect(removed.status, removed.text).toBe(200);
      await host.link(owner);
      const state = await host.asLocalUser("POST", "/api/connect/preferences", {
        publishAgentActivity: false,
      });
      expect(state.holdWebhooksWhileOffline).toBe(true);
      const held = await rowsOf(
        cloud,
        "select hold_webhooks_while_offline as held from cabricode_environment_links where revoked_at is null",
      );
      expect(held).toEqual([{ held: true }]);

      await hold(false);
      await rpc.close();
      await host.goOffline();
      await expect
        .poll(async () => (await call("POST", url.pathname, { body: {} })).status, {
          timeout: SLOW,
        })
        .toBe(530);
      expect(await heldRows(cloud)).toEqual([]);
    },
    4 * SLOW,
  );
});

/** A linked machine that has never been online. */
const offline = async (cloud: Cloud, name: string) => {
  const owner = await cloud.signUp(name);
  const machine = makeMachine();
  const linked = await cloud.link(owner, machine);
  const api = cloud.client({ authorization: `Bearer ${linked.environmentCredential}` });
  return {
    owner,
    machine,
    hold: (enabled: boolean, environmentId = machine.environmentId) =>
      api("POST", `/v1/environments/${environmentId}/link-preferences`, {
        holdWebhooksWhileOffline: enabled,
      }),
    isPending: async () =>
      (await api("POST", `/v1/environments/${machine.environmentId}/hooks/wake`)).json.pending,
    call: async (hook: string) =>
      (
        await cloud.send("POST", `/api/hooks/${hook}/token`, {
          host: new URL(linked.endpoint.httpBaseUrl).host,
          body: {},
        })
      ).status,
  };
};

describe("holding webhooks", () => {
  let cloud: Cloud;
  beforeAll(async () => {
    cloud = await startCloud({ allowPublicSignup: true });
  });
  afterAll(() => cloud.stop());

  it("is for the machine that asked, and for none that anyone else names", async () => {
    const [mine, theirs] = [await offline(cloud, "Ada"), await offline(cloud, "Eve")];
    expect(await mine.call("a")).toBe(530);
    expect((await theirs.hold(true, mine.machine.environmentId)).status).toBe(401);
    expect(await mine.call("a")).toBe(530);

    expect((await mine.hold(true)).status).toBe(200);
    expect(await mine.isPending()).toBe(false);
    expect(await mine.call("a")).toBe(202);
    expect(await mine.isPending()).toBe(true);
    expect(await theirs.call("a")).toBe(530);
    expect(await theirs.isPending()).toBe(false);

    await cloud.db.execute(
      `update organization set suspended_at = now() where id = '${mine.owner.orgId}'`,
    );
    expect(await mine.call("a")).toBe(530);
  });

  it("has room for so many of one hook, of one machine, and of one day", async () => {
    const machine = await offline(cloud, "Grace");
    await machine.hold(true);
    for (let sent = 0; sent < 100; sent += 1) expect(await machine.call("noisy")).toBe(202);
    expect(await machine.call("noisy")).toBe(503);
    expect(await machine.call("other")).toBe(202);

    const mine = `link_id = (select id from cabricode_environment_links where environment_id = '${machine.machine.environmentId}')`;
    // Almost full by size.
    await cloud.db.execute(
      `update cabricode_held_webhooks set size_bytes = ${16 * 1024 * 1024} where ${mine} and sequence = (select max(sequence) from cabricode_held_webhooks where ${mine})`,
    );
    expect(await machine.call("another")).toBe(503);

    // What is older than a day takes no place, and is not waited for.
    await cloud.db.execute(
      `update cabricode_held_webhooks set received_at = now() - interval '25 hours' where ${mine}`,
    );
    expect(await machine.isPending()).toBe(false);
    expect(await machine.call("noisy")).toBe(202);
  });
});

describe.skipIf(SERVER === "")("on a real PostgreSQL", () => {
  it(
    "takes no more than there is room for, however many come at once, without a deadlock",
    async () => {
      const database = await createDatabase(SERVER);
      await database.upgrade();
      const cloud = await startCloud({ allowPublicSignup: true }, database.db);
      const machine = await offline(cloud, "Ada");
      await machine.hold(true);
      const answers: Array<number> = [];
      for (let wave = 0; wave < 2; wave += 1) {
        await Promise.all([
          ...Array.from({ length: 60 }, async () => answers.push(await machine.call("noisy"))),
          ...Array.from({ length: 10 }, () => cloud.run(reencryptSecrets)),
          ...Array.from({ length: 10 }, () => pruneHeldWebhooks(database.db)),
          ...Array.from({ length: 10 }, () => machine.hold(true)),
        ]);
      }
      expect(answers.filter((status) => status === 202)).toHaveLength(100);
      expect(answers.filter((status) => status === 503)).toHaveLength(20);
      expect(await heldRows(cloud)).toHaveLength(100);
      await cloud.stop();
      expect(await database.drop()).toBe(0);
    },
    SLOW,
  );
});
