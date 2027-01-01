import { mSource } from "gt-i18n";
import { describe, expect, it } from "vite-plus/test";

import {
  readSandboxDraft,
  sandboxEnvironmentId,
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
