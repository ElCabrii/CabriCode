/**
 * A sandbox's own server, in its own process, that links itself with the token of its launch:
 * from the request to the provisioner to a person who reaches it, through a proxy as the only way
 * out, and again from the files that an earlier sandbox left.
 */
// oxlint-disable effecttsgo/node-builtin-import -- plays the proxy between the sandbox and the cloud.
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";

import type { CloudUser } from "@cabricode/cloud/testkit/cloudServer";
import { startWebhookReceiver } from "@cabricode/cloud/testkit/webhookReceiver";
import { afterAll, beforeAll, expect, it, vi } from "vite-plus/test";

import {
  type Host,
  makeBrowser,
  type SecureCloud,
  startHost,
  startSecureCloud,
} from "../../apps/server/testkit/CabriCodeHost.ts";
import { done } from "./instance.ts";

const SLOW = 90_000;

let secure: SecureCloud;
let provisioner: Awaited<ReturnType<typeof startWebhookReceiver>>;
let owner: CloudUser;
let member: CloudUser;
let outsider: CloudUser;
let templateId: string;
let host: Host | undefined;

const tunnels = new Set<NodeNet.Socket>();
let letsOut = true;
const proxy = NodeHttp.createServer((_request, response) => response.writeHead(403).end());
proxy.on("connect", (request: NodeHttp.IncomingMessage, client: NodeNet.Socket) => {
  if (!letsOut) return client.destroy();
  const { hostname, port } = new URL(`http://${request.url}`);
  const upstream = NodeNet.connect(Number(port), hostname, () => {
    client.write("HTTP/1.1 200 OK\r\n\r\n");
    upstream.pipe(client);
    client.pipe(upstream);
  });
  tunnels.add(client);
  client.on("close", () => (tunnels.delete(client), upstream.destroy()));
  for (const socket of [client, upstream]) socket.on("error", () => client.destroy());
  upstream.on("close", () => client.destroy());
  return undefined;
});

beforeAll(async () => {
  [secure, provisioner] = await Promise.all([startSecureCloud(), startWebhookReceiver()]);
  const { cloud } = secure;
  [owner, member, outsider] = [
    await cloud.signUp("Olive"),
    await cloud.signUp("Mia"),
    await cloud.signUp("Oscar"),
  ];
  await cloud.join(owner, member, "member");
  provisioner.state.answer = {
    status: 200,
    body: JSON.stringify({ externalId: "box", status: "running" }),
  };
  const made = await done(
    owner.api("POST", `/v1/admin/orgs/${owner.orgId}/sandbox-templates`, {
      name: "Node",
      slug: "node",
      driver: "webhook",
      provisionerUrl: provisioner.url,
      config: {},
    }),
  );
  templateId = made.json.template.id;
  await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
}, SLOW);
afterAll(async () => {
  await host?.goOffline();
  proxy.close();
  for (const socket of tunnels) socket.destroy();
  await Promise.all([secure.stop(), provisioner.stop()]);
});

const sandboxes = () => `/v1/orgs/${owner.orgId}/sandboxes`;
const launch = async () => {
  const { json } = await done(member.api("POST", sandboxes(), { templateId, label: "Fix" }));
  const asked = provisioner.received.find((sent) => sent.json.instanceId === json.id)!;
  return {
    id: json.id as string,
    env: {
      CABRICODE_SANDBOX_INSTANCE_ID: json.id as string,
      CABRICODE_SANDBOX_ENROLLMENT_TOKEN: asked.json.enrollment.token as string,
      NODE_USE_ENV_PROXY: "1",
      HTTPS_PROXY: `http://127.0.0.1:${(proxy.address() as NodeNet.AddressInfo).port}`,
    },
  };
};
const connect = async (who: CloudUser) => {
  const { cloud, publicOrigin } = secure;
  const browser = makeBrowser(cloud, publicOrigin);
  const api = await cloud.dpopClient(who, browser.key);
  return api(`/v1/environments/${host!.environmentId}/connect`);
};
const isReachable = () =>
  vi.waitFor(async () => expect((await connect(member)).status).toBe(200), {
    timeout: 45_000,
    interval: 500,
  });
const find = async (id: string) =>
  (await done(member.api("GET", sandboxes()))).json.sandboxes.find(
    (sandbox: { id: string }) => sandbox.id === id,
  );

it(
  "is reached by whoever launched it, without a command on its host, until it is stopped",
  async () => {
    const first = await launch();
    host = await startHost(secure, { ...first.env, CABRICODE_SANDBOX_REPO_PROBLEM: "kept" });
    await isReachable();
    expect(await find(first.id)).toMatchObject({
      linked: true,
      environmentId: host.environmentId,
      repoProblem: "kept",
    });
    expect((await connect(outsider)).status).toBe(403);
    // The tunnel goes through the proxy too: without it, nothing reaches the sandbox.
    letsOut = false;
    for (const socket of tunnels) socket.destroy();
    await vi.waitFor(async () => expect((await connect(member)).status).toBeGreaterThan(200));
    letsOut = true;
    await isReachable();
    await done(member.api("POST", `${sandboxes()}/${first.id}/stop`));
    expect((await connect(member)).status).toBe(403);
    await expect(host.redeem(first.env)).rejects.toThrow("did not accept this sandbox's token");

    // The next sandbox of the same person starts from the same files, which say "linked".
    await host.goOffline();
    const second = await launch();
    await host.redeem(second.env);
    // As after an answer that got lost.
    await host.redeem(second.env);
    await host.start();
    await isReachable();
    expect(await find(second.id)).toMatchObject({ linked: true });
  },
  2 * SLOW,
);
