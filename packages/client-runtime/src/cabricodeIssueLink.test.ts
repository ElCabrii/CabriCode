import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { IssueListResult } from "@t3tools/contracts/issue";
import { expect, it } from "vite-plus/test";

import { findLinkedIssue, issueLinkListInput } from "./cabricodeIssueLink.ts";

const answer = (...entries: ReadonlyArray<{ tracker: string; key: string }>) =>
  ({ entries }) as unknown as IssueListResult;
const first = EnvironmentId.make("env-1");
const second = EnvironmentId.make("env-2");

it("finds the cloud's issue with exactly this key, in whichever environment has it", () => {
  const answers = [
    [first, answer({ tracker: "github", key: "OPS-1" }, { tracker: "cabricode", key: "OPS-12" })],
    [second, answer({ tracker: "cabricode", key: "OPS-1" })],
  ] as const;
  expect(findLinkedIssue(answers, "OPS-1")).toMatchObject({
    environmentId: second,
    entry: { tracker: "cabricode", key: "OPS-1" },
  });
  expect(findLinkedIssue(answers, "OPS-2")).toBeNull();
});

it("reads only the cloud's tracker, closed issues included", () => {
  expect(issueLinkListInput("OPS-1")).toMatchObject({
    host: "cabricode",
    query: "OPS-1",
    state: "all",
  });
});
