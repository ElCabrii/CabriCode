import { expect, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { mSource } from "gt-i18n";
import { vi } from "vite-plus/test";

import { managedRelaySessionAtom } from "../relay/managedRelayState.ts";
import {
  createIssueAutomationAtoms,
  issueRunView,
  mayDeleteFromIssue,
} from "./cabricodeIssueAutomation.ts";
import { runAtomCommand } from "./runtime.ts";

const AT = "2026-12-29T10:00:00.000Z";
const RUN = {
  id: "d-1",
  status: "failed",
  triggerSource: "manual",
  ruleName: "Bugs",
  environmentId: EnvironmentId.make("env-1"),
  environmentLabel: "builder",
  threadId: null,
  resultText: null,
  pullRequestUrls: [],
  errorMessage: "No project.",
  createdAt: AT,
  updatedAt: AT,
} as const;
const AUTOMATION = { runs: [RUN], rules: [], viewer: "ada", mayDelete: "own" } as const;

const start = (answer: (request: string) => Response) => {
  const requests: Array<string> = [];
  const runtime = Atom.runtime(
    Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make((request) =>
        Effect.sync(() => {
          const asked = `${request.method} ${new URL(request.url).pathname}`;
          requests.push(asked);
          return HttpClientResponse.fromWeb(request, answer(asked));
        }),
      ),
    ),
  );
  const registry = AtomRegistry.make();
  registry.set(managedRelaySessionAtom, {
    accountId: "ada",
    readClerkToken: () => Effect.succeed("jwt"),
  } as never);
  const atoms = createIssueAutomationAtoms(runtime, {
    label: "test",
    relayUrl: () => "https://cloud.test",
  });
  const read = async (issueUrl: string) => {
    const atom = atoms.automationAtom(issueUrl);
    registry.mount(atom);
    await vi.waitFor(() => expect(AsyncResult.isSuccess(registry.get(atom))).toBe(true));
    return AsyncResult.getOrThrow(registry.get(atom));
  };
  return { registry, requests, atoms, read };
};

it("only asks the cloud that the issue lives on", async () => {
  const cloud = start(() => Response.json(AUTOMATION));
  expect(await cloud.read("https://cloud.test/cabricode/issue/WEB-1")).toEqual(AUTOMATION);
  for (const elsewhere of [
    "https://other.test/cabricode/issue/WEB-1",
    "https://cloud.test/acme/web/issues/1",
    "not an address",
  ]) {
    expect(await cloud.read(elsewhere)).toBeNull();
  }
  expect(cloud.requests).toEqual(["GET /v1/issue-scopes/WEB/issues/WEB-1/automation"]);
});

it("has nothing to show on a cloud from before it", async () => {
  const cloud = start(() => new Response("Not Found", { status: 404 }));
  expect(await cloud.read("https://cloud.test/cabricode/issue/WEB-1")).toBeNull();
});

it("never deletes on a cloud that the issue does not live on", async () => {
  const cloud = start(() => new Response(null, { status: 204 }));
  const options = { reportFailure: false, reportDefect: false };
  const gone = await runAtomCommand(
    cloud.registry,
    cloud.atoms.deleteIssue,
    "https://cloud.test/cabricode/issue/WEB-1",
    options,
  );
  const elsewhere = await runAtomCommand(
    cloud.registry,
    cloud.atoms.deleteIssue,
    "https://other.test/cabricode/issue/WEB-1",
    options,
  );
  expect([gone._tag, elsewhere._tag]).toEqual(["Success", "Failure"]);
  expect(cloud.requests).toEqual(["DELETE /v1/issue-scopes/WEB/issues/WEB-1"]);
});

it("says what became of a run, and who may delete a comment", () => {
  expect(issueRunView(RUN, Date.parse(AT), mSource)).toMatchObject({
    title: "The agent failed",
    tone: "failed",
    facts: expect.stringMatching(/^builder · Bugs · /u),
    detail: "No project.",
  });
  const by = (login: string) => ({ author: { login } });
  expect(mayDeleteFromIssue(AUTOMATION, by("ada"))).toBe(true);
  expect(mayDeleteFromIssue(AUTOMATION, by("bob"))).toBe(false);
  expect(mayDeleteFromIssue(AUTOMATION, { author: null })).toBe(false);
  expect(mayDeleteFromIssue({ ...AUTOMATION, mayDelete: "all" }, by("bob"))).toBe(true);
  expect(mayDeleteFromIssue({ ...AUTOMATION, mayDelete: "none" }, by("ada"))).toBe(false);
});
