import { mSource } from "gt-i18n";
import { describe, expect, it } from "vite-plus/test";

import {
  canWithholdSandboxKeys,
  readSandboxDraft,
  sandboxEnvironmentId,
  sandboxProblem,
  sandboxProviderKeys,
  sandboxProviderKeysNotice,
} from "./cabricodeSandboxes.ts";

const limits = { idleTimeoutMinutes: 60, maxLifetimeMinutes: 480 };
const saved = [{ envVarName: "ANTHROPIC_API_KEY" }, { envVarName: "OPENAI_API_KEY" }];
const m = mSource;

describe("the keys a sandbox gets", () => {
  it("names every saved key that leaves the account, unless the template takes none", () => {
    const keys = sandboxProviderKeys({ config: limits }, saved);
    expect(sandboxProviderKeysNotice(keys, m)).toContain("ANTHROPIC_API_KEY, OPENAI_API_KEY");
    expect(
      sandboxProviderKeys({ config: { ...limits, injectRequesterCredentials: false } }, saved),
    ).toEqual([]);
    expect(sandboxProviderKeysNotice([], m)).toBeNull();
  });

  it("offers to keep them back only where the cloud obeys that", () => {
    const keys = ["ANTHROPIC_API_KEY"];
    expect(canWithholdSandboxKeys({ canWithholdKeys: true }, keys)).toBe(true);
    expect(canWithholdSandboxKeys({ canWithholdKeys: true }, null)).toBe(true);
    expect(canWithholdSandboxKeys({ canWithholdKeys: true }, [])).toBe(false);
    expect(canWithholdSandboxKeys({}, keys)).toBe(false);
  });

  it("still says that keys may go along while the saved ones are unknown", () => {
    expect(sandboxProviderKeysNotice(sandboxProviderKeys({ config: limits }, null), m)).toContain(
      "Any AI provider keys",
    );
  });
});

it("keeps the saved keys back only when asked to, and refuses what is not a repository", () => {
  const draft = {
    templateId: "t",
    label: " Fix ",
    repoUrl: "",
    branch: "",
    withProviderKeys: true,
  };
  expect(readSandboxDraft(draft, m)).toEqual({ templateId: "t", label: "Fix" });
  expect(readSandboxDraft({ ...draft, withProviderKeys: false }, m)).toMatchObject({
    withoutProviderKeys: true,
  });
  expect(() => readSandboxDraft({ ...draft, repoUrl: "git@github.com:acme/web" }, m)).toThrow(
    "https://",
  );
});

it("opens a sandbox only while it runs as the person's own machine", () => {
  const sandbox = { environmentId: "env-1", linked: true, status: "running" } as const;
  expect(sandboxEnvironmentId(sandbox)).toBe("env-1");
  // What a provisioner calls it is not a machine of this person.
  expect(sandboxEnvironmentId({ ...sandbox, linked: false })).toBeNull();
  expect(sandboxEnvironmentId({ ...sandbox, status: "stopped" })).toBeNull();
});

it("says why a repository is not as it was asked for, while the sandbox runs", () => {
  const sandbox = {
    branch: "release",
    errorMessage: null,
    repoProblem: "branch_missing",
    status: "running",
  } as const;
  expect(sandboxProblem(sandbox, m)).toContain("release");
  expect(sandboxProblem({ ...sandbox, repoProblem: "not_cloned" }, m)).toContain("GIT_TOKEN");
  expect(sandboxProblem({ ...sandbox, repoProblem: null }, m)).toBeNull();
  expect(sandboxProblem({ ...sandbox, status: "stopped" }, m)).toBeNull();
  expect(sandboxProblem({ ...sandbox, status: "failed", errorMessage: "No room" }, m)).toBe(
    "No room",
  );
});
