// oxlint-disable effecttsgo/node-builtin-import, t3code/no-global-process-runtime -- runs without packages, like the server beside it.
import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";

const REPO_URL = "https://github.com/acme/web";
const TOKEN = "sbxenr_test";
const here = import.meta.dirname;

/** A person's home, the repository that they launch with, and a `cabricode` that only takes notes. */
const setup = (t: NodeTest.TestContext) => {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cabricode-entrypoint-"));
  t.after(() => NodeFS.rmSync(root, { recursive: true, force: true }));
  const at = (...path: ReadonlyArray<string>) => NodePath.join(root, ...path);
  for (const folder of ["home", "bin"]) NodeFS.mkdirSync(at(folder));
  const note =
    '"$* in=$PWD problem=${CABRICODE_SANDBOX_REPO_PROBLEM:-} token=${CABRICODE_SANDBOX_ENROLLMENT_TOKEN:-}"';
  NodeFS.writeFileSync(at("bin/cabricode"), `#!/bin/bash\necho ${note} >> ${at("notes")}\n`, {
    mode: 0o755,
  });
  NodeFS.writeFileSync(
    at("gitconfig"),
    `[user]\nname = Mia\nemail = mia@example.com\n[init]\ndefaultBranch = main\n[url "file://${root}/"]\ninsteadOf = https://github.com/\n`,
  );
  const env = {
    PATH: `${at("bin")}:${process.env["PATH"]}`,
    HOME: at("home"),
    GIT_CONFIG_SYSTEM: "/dev/null",
    GIT_CONFIG_GLOBAL: at("gitconfig"),
  };
  const git = (folder: string, ...args: ReadonlyArray<string>) =>
    NodeChildProcess.execFileSync("git", ["-C", folder, ...args], {
      env,
      encoding: "utf8",
      stdio: "pipe",
    }).trim();
  const origin = at("acme/web");
  const commit = (branch: string, name: string) => {
    const known = git(origin, "branch", "--list", branch) !== "";
    if (git(origin, "branch", "--show-current") !== branch) {
      git(origin, "switch", ...(known ? [] : ["--create"]), branch);
    }
    NodeFS.writeFileSync(NodePath.join(origin, name), name);
    git(origin, "add", "--all");
    git(origin, "commit", "--message", name);
  };
  NodeFS.mkdirSync(origin, { recursive: true });
  git(origin, "init");
  commit("main", "one");
  commit("release", "two");
  git(origin, "switch", "main");

  const clone = at("home/projects/github.com/acme/web");
  const launch = (branch?: string, repoUrl = REPO_URL) => {
    NodeFS.rmSync(at("notes"), { force: true });
    NodeChildProcess.execFileSync("bash", [NodePath.join(here, "entrypoint.sh")], {
      env: {
        ...env,
        CABRICODE_SANDBOX_ENROLLMENT_TOKEN: TOKEN,
        CABRICODE_SANDBOX_REPO_URL: repoUrl,
        ...(branch && { CABRICODE_SANDBOX_BRANCH: branch }),
      },
      stdio: "pipe",
    });
    const notes = NodeFS.readFileSync(at("notes"), "utf8").trim().split("\n");
    const noteOf = (command: string) => notes.find((line) => line.startsWith(command));
    return {
      problem: /problem=(\S*)/.exec(noteOf("connect redeem")!)![1],
      token: /token=(\S*)/.exec(noteOf("connect redeem")!)![1],
      servedIn: /in=(\S*)/.exec(noteOf("serve")!)![1],
      servedWith: /token=(\S*)/.exec(noteOf("serve")!)![1],
      added: noteOf("project add"),
    };
  };
  const state = () => ({
    branch: git(clone, "branch", "--show-current"),
    files: NodeFS.readdirSync(clone)
      .filter((name) => name !== ".git")
      .sort(),
  });
  return { at, clone, commit, git, launch, origin, state };
};

const options = { skip: NodeOS.platform() !== "linux" && "runs in a Linux image" };

NodeTest.test("clones the branch, and hands the token to one command", options, (t) => {
  const { clone, launch, state } = setup(t);
  const launched = launch("release");
  NodeAssert.deepEqual(state(), { branch: "release", files: ["one", "two"] });
  NodeAssert.equal(launched.problem, "");
  NodeAssert.equal(launched.servedIn, clone);
  NodeAssert.deepEqual([launched.token, launched.servedWith], [TOKEN, ""]);
});

NodeTest.test("brings a clone that is there to the branch and its latest commit", options, (t) => {
  const { clone, commit, git, launch, state } = setup(t);
  launch();
  NodeAssert.deepEqual(state(), { branch: "main", files: ["one"] });
  commit("release", "three");
  NodeAssert.equal(launch("release").problem, "");
  NodeAssert.deepEqual(state(), { branch: "release", files: ["one", "three", "two"] });
  commit("main", "four");
  NodeAssert.equal(launch("main").problem, "");
  NodeAssert.deepEqual(state(), { branch: "main", files: ["four", "one"] });
  // Commits that were never pushed stay on their branch.
  NodeFS.writeFileSync(NodePath.join(clone, "mine"), "");
  git(clone, "add", "--all");
  git(clone, "commit", "--message", "mine");
  NodeAssert.equal(launch("main").problem, "");
  NodeAssert.equal(launch("release").problem, "");
  NodeAssert.equal(launch("main").problem, "");
  NodeAssert.deepEqual(state(), { branch: "main", files: ["four", "mine", "one"] });
});

NodeTest.test("leaves work that is not committed alone, and says so", options, (t) => {
  const { clone, git, launch, origin, state } = setup(t);
  launch();
  NodeFS.writeFileSync(NodePath.join(clone, "one"), "changed");
  const launched = launch("release");
  NodeAssert.deepEqual([launched.problem, launched.servedIn], ["kept", clone]);
  NodeAssert.equal(state().branch, "main");
  NodeAssert.equal(NodeFS.readFileSync(NodePath.join(clone, "one"), "utf8"), "changed");
  // It is on that branch already, so there is nothing to tell.
  NodeAssert.equal(launch("main").problem, "");
  git(clone, "checkout", "--", "one");
  NodeFS.renameSync(origin, `${origin}-gone`);
  NodeAssert.equal(launch("release").problem, "kept");
});

NodeTest.test("says that a branch does not exist, on a new clone and an old one", options, (t) => {
  const { launch, state } = setup(t);
  for (const _ of ["new", "old"]) {
    NodeAssert.equal(launch("nope").problem, "branch_missing");
    NodeAssert.deepEqual(state(), { branch: "main", files: ["one"] });
  }
});

NodeTest.test("offers no project when nothing could be cloned, and tries again", options, (t) => {
  const { at, clone, launch, origin, state } = setup(t);
  NodeFS.renameSync(origin, `${origin}-gone`);
  const failed = launch("release");
  NodeAssert.equal(failed.problem, "not_cloned");
  NodeAssert.equal(failed.servedIn, at("home/projects"));
  NodeAssert.equal(failed.added, undefined);
  NodeAssert.equal(NodeFS.existsSync(clone), false);
  NodeFS.renameSync(`${origin}-gone`, origin);
  // As a sandbox that was stopped in the middle of a clone leaves it.
  NodeFS.mkdirSync(`${clone}.partial/.git`, { recursive: true });
  NodeAssert.equal(launch("release").problem, "");
  NodeAssert.equal(state().branch, "release");
});

NodeTest.test("git gets a token for the host that it is meant for alone", options, () => {
  const ask = (host: string, tokens: object, repoUrl = REPO_URL, protocol = "https") =>
    /^password=(.*)$/m.exec(
      NodeChildProcess.execFileSync(NodePath.join(here, "git-credential-cabricode"), ["get"], {
        env: { PATH: process.env["PATH"], CABRICODE_SANDBOX_REPO_URL: repoUrl, ...tokens },
        input: `capability[]=authtype\nprotocol=${protocol}\nhost=${host}\n\n`,
        encoding: "utf8",
      }),
    )?.[1];
  const both = { GITHUB_TOKEN: "hub", GIT_TOKEN: "git" };
  const own = "https://git.example.com:8443/acme/web";
  NodeAssert.equal(ask("github.com", { GITHUB_TOKEN: "hub" }), "hub");
  NodeAssert.equal(ask("github.com", both), "git");
  NodeAssert.equal(ask("github.com", both, own), "hub");
  NodeAssert.equal(ask("git.example.com:8443", both, own), "git");
  NodeAssert.equal(ask("git.example.com:8443", { GITHUB_TOKEN: "hub" }, own), undefined);
  for (const host of ["evil.example", "github.com.evil.example", "git.example.com"]) {
    NodeAssert.equal(ask(host, both, own), undefined, host);
  }
  NodeAssert.equal(ask("github.com", both, REPO_URL, "http"), undefined);
});
