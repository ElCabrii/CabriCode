/** What an upstream sync could bring back without failing a build. */
// oxlint-disable effecttsgo/node-builtin-import -- reads the checkout itself through git.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { describe, expect, it } from "vite-plus/test";

import { CABRICODE_TRIAGE_PLAYBOOK } from "../../apps/server/src/triage/triagePrompt.ts";
import { parseInvitationId } from "../../packages/client-runtime/src/relay/cabricodeInvitation.ts";

const ROOT = NodePath.resolve(import.meta.dirname, "../..");

/** Runs git here, and fails on any status but the allowed ones. */
const git = (args: ReadonlyArray<string>, allowed: ReadonlyArray<number> = [0]) => {
  const { status, stdout, stderr } = NodeChildProcess.spawnSync("git", args, {
    cwd: ROOT,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  if (!allowed.includes(status ?? -1)) throw new Error(`git ${args.join(" ")}: ${stderr}`);
  return { status, lines: stdout.split("\n").filter(Boolean) };
};

const APPS = ["web", "desktop", "mobile", "mobile-nitro", "cloud", "server"];
const CONFIG = [".env.example", "deploy", "package.json", "pnpm-workspace.yaml"];
const SOURCES = [...CONFIG, ...APPS.map((app) => `apps/${app}`), "packages"];

/** `path: line` of every match in `paths`, new files included. git exits 1 without one. */
const grepIn = (paths: ReadonlyArray<string>, pattern: string, exclude: ReadonlyArray<string>) =>
  git(
    [
      "grep",
      "--untracked",
      "-IE",
      pattern,
      "--",
      ...paths,
      ...exclude.map((glob) => `:(exclude,glob)${glob}`),
    ],
    [0, 1],
  ).lines.map((line) => {
    const [path, ...text] = line.split(":");
    return `${path}: ${text.join(":").trim()}`;
  });

const grep = (pattern: string, ...exclude: ReadonlyArray<string>) =>
  grepIn(SOURCES, pattern, exclude);

const read = (path: string) => NodeFS.readFileSync(NodePath.join(ROOT, path), "utf8");

/** The last synced commit of upstream's: its newer work is not our change. */
const BASELINE = /\*\*Current synced upstream baseline:\*\* `([0-9a-f]{7,40})`/.exec(
  read("FORK.md"),
)?.[1];

describe("upstream services", () => {
  it("are searched for where the code is", () => {
    // Guards the two tests below: a renamed directory would make them pass on nothing.
    for (const path of SOURCES) expect(git(["ls-files", "--", path]).lines, path).not.toEqual([]);
    expect(grep("cabricode_tunnel")).not.toEqual([]);
  });

  it("have no Clerk package left", () => {
    expect(grep("@clerk/")).toEqual([]);
  });

  it("are no default of any client, server or build", () => {
    // Any host under t3.codes. Test files name them as sample input.
    expect(grep("[a-z]\\.t3\\.codes|pk_live_", "**/*.test.*")).toEqual([
      // Kept verbatim from upstream; the playbook we send is rewritten, as asserted below.
      "apps/server/src/triage/triagePrompt.ts: - Which surface is the user connecting from: the website (app.t3.codes), the",
      'apps/server/src/triage/triagePrompt.ts: .replaceAll("the website (app.t3.codes)", "the hosted website")',
      // Recognizes a key's prefix; there is no key.
      'packages/shared/src/relayAuth.ts: : publishableKey.startsWith("pk_live_")',
      // Redacts secrets from telemetry.
      expect.stringMatching(/^packages\/shared\/src\/telemetryScrub\.ts: .*\|pk_live_\|/),
    ]);
    expect(CABRICODE_TRIAGE_PLAYBOOK).not.toMatch(/t3\.codes|T3 Code|pingdotgg/);
  });
});

it("credits the source code it is based on", () => {
  expect(read("LICENSE")).toContain("MIT License");
  expect(read("TRADEMARK.md")).toContain("T3 Code");
  expect(read("README.md")).toContain(
    "CabriCode is an unofficial fork based on the MIT-licensed T3 Code source code, not affiliated with or endorsed by T3 Tools, Inc.",
  );
});

describe("upstream's names", () => {
  // Shared by every client, sent to other servers, or built into what we release.
  const PUBLISHED = [
    "packages/client-runtime/src",
    // Built by hand with scripts/generate-mobile-wrapped.ts, so it goes stale on its own.
    "apps/mobile/src/features/wrapped/wrappedWebBundle.generated.json",
    "apps/server/src/mcp/McpClientOAuth.ts",
    ".github/workflows/release*.yml",
    ".github/scripts/release-version.cjs",
    "scripts/build-desktop-artifact.ts",
  ];
  const COMMENT = /^[^:]+: (\/\/|\/\*|\*|#)/;
  const NAMES = "pingdotgg/t3code|com\\.t3tools|t3\\.codes|\\.t3/|T3 Code|T3 Connect";
  /** Runs a job in upstream's repository only, so never in ours. */
  const UPSTREAM_ONLY = "github.repository == 'pingdotgg/t3code'";

  it("are searched for where the code is", () => {
    for (const path of PUBLISHED) expect(git(["ls-files", "--", path]).lines, path).not.toEqual([]);
  });

  it("are in nothing that users see or that a release is made with", () => {
    const found = grepIn(PUBLISHED, NAMES, ["**/*.test.*"]).filter(
      (line) => !COMMENT.test(line) && new RegExp(NAMES).test(line.replaceAll(UPSTREAM_ONLY, "")),
    );
    expect(found).toEqual([
      // Counts stars for upstream's website, in a job with the guard above.
      expect.stringMatching(/^\.github\/workflows\/release\.yml: "https:\/\/api\.github\.com\//),
      // Parsed off the labels of linked machines, whose servers all write it.
      'packages/client-runtime/src/accessMatrix.ts: const LINKED_MACHINE_PREFIX = "T3 Code · ";',
      // Recognizes documentation links in the errors of servers.
      'packages/client-runtime/src/state/server.ts: const T3_DOCS_PATH_PREFIX = "/pingdotgg/t3code/blob/main/docs/";',
      // Sample threads for previews of the thread list.
      ...Array(4).fill(
        expect.stringMatching(/^packages\/client-runtime\/src\/threadRowPreviewThreads\.ts: /),
      ),
    ]);
  });
});

it("keeps upstream's translations of the messages that it still has", () => {
  // A catalog that conflicts in a merge comes back with English for what was new upstream.
  const catalog = (json: string) => JSON.parse(json) as Record<string, unknown>;
  const lost: Array<string> = [];
  for (const app of ["web", "mobile"]) {
    const folder = `apps/${app}/src/i18n/translations`;
    const upstream = (locale: string) =>
      catalog(git(["show", `${BASELINE}:${folder}/${locale}.json`]).lines.join("\n"));
    const english = upstream("en");
    const locales = git(["ls-files", "--", folder]).lines.map((path) =>
      NodePath.basename(path, ".json"),
    );
    expect(locales.length, folder).toBeGreaterThan(5);
    for (const locale of locales.filter((name) => name !== "en")) {
      const theirs = upstream(locale);
      const ours = catalog(read(`${folder}/${locale}.json`));
      for (const [key, message] of Object.entries(ours)) {
        const source = JSON.stringify(english[key]);
        if (source === undefined || JSON.stringify(theirs[key]) === source) continue;
        if (JSON.stringify(message) === source) lost.push(`${folder}/${locale}.json: ${key}`);
      }
    }
  }
  expect(lost).toEqual([]);
});

it("sends nobody in the user guides to T3 Code's command, folder or addresses", () => {
  const guides = ["docs/user", "README.md"];
  for (const path of guides) expect(git(["ls-files", "--", path]).lines, path).not.toEqual([]);
  // The command as a word of its own (`npx t3@latest`, `t3 up`, `bin/t3`), its data folder under
  // any parent, and every t3.codes and t3.tools address. Not `t3.json`, `t3-chat` or `@t3tools`.
  const pattern =
    "(^|[^[:alnum:]._@-])t3([^[:alnum:]._-]|\\.?$|\\.[^[:alnum:]])|(^|[^[:alnum:]])\\.t3([^[:alnum:]_-]|$)|t3\\.(codes|tools)";
  // The only lines that may name them. Keep this list short.
  const allowed = [
    // The project file has T3 Code's format, and so its schema.
    /^docs\/user\/t3-json\.md:.*"https:\/\/t3\.codes\/schema\/t3\.json"/,
    // The table that compares the two.
    /^docs\/user\/differences\.md: \| Command +\| `t3` +\| \[`cabricode`\]/,
    /^docs\/user\/differences\.md: \| Data folder +\| `~\/\.t3`/,
    // Warns of the packages that install T3 Code.
    /^docs\/user\/install\.md: .*packages named `t3`, `t3-code`, or `t3code` install T3 Code instead/,
    // A path inside a project, which is part of that format.
    /^docs\/user\/t3-json\.md: "worktreeSparsePatternsPath": "\.t3\/sparse-checkout",/,
  ];
  const found = grepIn(guides, pattern, []);
  expect(found.filter((line) => !allowed.some((entry) => entry.test(line)))).toEqual([]);
  for (const entry of allowed)
    expect(
      found.some((line) => entry.test(line)),
      String(entry),
    ).toBe(true);
});

it("invites with links that every client can read", () => {
  // The cloud makes the link's path, which nothing on the way to the person may rebuild.
  const path = /invitePathOf = \(id: string\) => `(\/accept-invitation\?id=)\$\{id\}`/.exec(
    read("apps/cloud/src/notifications/invitations.ts"),
  );
  expect(path, "the path that the cloud answers an invitation with").not.toBeNull();
  // Ids are case-sensitive.
  expect(parseInvitationId(`https://cloud.example.com${path![1]}AbC123xyz`)).toBe("AbC123xyz");
  expect(read("apps/web/src/components/clerk/InviteMember.tsx")).toContain(
    "new URL(created.invitePath, configuredHostedAppUrl() ?? window.location.origin)",
  );
  for (const client of [
    "apps/mobile/src/features/cloud/AccountView.tsx",
    "apps/mobile-nitro/src/features/settings/AccountSignInForm.tsx",
  ]) {
    expect(read(client), client).toMatch(
      /import \{[^}]*\bparseInvitationId\b[^}]*\} from "@t3tools\/client-runtime\/relay"/,
    );
  }
});

describe("the Red Zone", () => {
  it("is compared with the baseline that FORK.md and CI name", () => {
    expect(BASELINE, "FORK.md names no baseline commit").toBeDefined();
    // Never skipped: without the commit nothing below would be checked.
    const { status } = git(["merge-base", "--is-ancestor", BASELINE!, "HEAD"], [0, 1, 128]);
    expect(
      status,
      `HEAD does not contain the baseline ${BASELINE}. A shallow clone lacks it: git fetch --unshallow`,
    ).toBe(0);
    const inCi = /UPSTREAM_BASELINE: ([0-9a-f]{40})\n/.exec(read(".github/workflows/ci.yml"))?.[1];
    expect(git(["rev-parse", `${BASELINE}^{commit}`]).lines).toEqual([inCi]);
  });

  it("holds nothing of ours but the one documented exception", () => {
    const zone = [
      "infra/relay",
      "apps/server/src/orchestration-v2",
      "apps/server/src/persistence/Migrations",
      ":(glob)packages/provider-*/**",
      ":(glob)packages/source-control-*/**",
    ];
    for (const path of zone) expect(git(["ls-files", "--", path]).lines, path).not.toEqual([]);
    const changed = git(["diff", "--name-only", "--no-renames", BASELINE!, "--", ...zone]).lines;
    const added = git(["ls-files", "--others", "--exclude-standard", "--", ...zone]).lines;
    expect([...changed, ...added]).toEqual(["infra/relay/testkit/story/Runner.ts"]);
  });
});
