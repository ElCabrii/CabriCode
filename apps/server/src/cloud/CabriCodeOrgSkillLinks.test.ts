// oxlint-disable effecttsgo/node-builtin-import -- looks at the disk without the code under test.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestConsole from "effect/testing/TestConsole";
import * as Command from "effect/cli/Command";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { harnessCommand } from "../cli/cabricodeHarness.ts";
import * as ServerConfig from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as CabriCodeOrgSkillLinks from "./CabriCodeOrgSkillLinks.ts";

/** A machine with Claude Code and Codex installed, and the org's skills synced to `stateDir`. */
const makeMachine = Effect.gen(function* () {
  const root = yield* Effect.acquireRelease(
    Effect.sync(() => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cabricode-links-"))),
    (directory) => Effect.sync(() => NodeFS.rmSync(directory, { recursive: true })),
  );
  const home = NodePath.join(root, "home");
  const baseDir = NodePath.join(root, "data");
  const stateDir = NodePath.join(baseDir, "userdata");
  const harnessConfig = NodePath.join(baseDir, "harness", "config.json");
  const claude = NodePath.join(home, ".claude", "skills");
  const codex = NodePath.join(home, ".codex", "skills");
  for (const directory of [stateDir, harnessConfig, claude, codex]) {
    NodeFS.mkdirSync(directory === stateDir ? directory : NodePath.dirname(directory), {
      recursive: true,
    });
  }
  const at = (slug: string, org = "acme") => NodePath.join(stateDir, "org-skills", org, slug);
  return {
    home,
    baseDir,
    harnessConfig,
    claude,
    codex,
    at,
    publish: (slug: string, { file = "SKILL.md", org = "acme" } = {}) => {
      NodeFS.mkdirSync(at(slug, org), { recursive: true });
      NodeFS.writeFileSync(NodePath.join(at(slug, org), file), slug);
      // The sync keeps its own record beside the skills.
      NodeFS.writeFileSync(at("manifest.json", org), "{}");
    },
    names: (directory: string) =>
      NodeFS.existsSync(directory) ? NodeFS.readdirSync(directory).toSorted() : null,
    host: <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(
        Effect.provideService(HostProcess.HomeDirectory, home),
        Effect.provideService(HostProcess.Environment, {}),
      ),
    link: (enabled: boolean) =>
      CabriCodeOrgSkillLinks.linkOrgSkills({ stateDir, enabled }).pipe(
        Effect.provideService(HostProcess.HomeDirectory, home),
        Effect.provideService(HostProcess.Environment, {}),
      ),
  };
});

it.layer(NodeServices.layer)("the org's skills in the agents of a machine", (it) => {
  it.effect("load into every installed agent without `harness init`, and only those", () =>
    Effect.gen(function* () {
      const machine = yield* makeMachine;
      machine.publish("review");
      machine.publish("notes", { file: "PROMPT.md" });
      const { skills, warnings } = yield* machine.link(true);
      expect(warnings).toEqual([]);
      expect(skills).toEqual([
        { slug: "review", loadedBy: ["Claude Code", "Codex"], keptOwnIn: [] },
      ]);
      expect(NodeFS.readFileSync(NodePath.join(machine.claude, "review", "SKILL.md"), "utf8")).toBe(
        "review",
      );
      expect(machine.names(machine.codex)).toEqual(["review"]);
      expect(machine.names(machine.home)).toEqual([".claude", ".codex"]);
    }),
  );

  it.effect("go when turned off, unpublished, or replaced by those of another org", () =>
    Effect.gen(function* () {
      const machine = yield* makeMachine;
      machine.publish("review");
      machine.publish("deploy");
      yield* machine.link(true);
      NodeFS.rmSync(machine.at("deploy"), { recursive: true });
      yield* machine.link(true);
      expect(machine.names(machine.claude)).toEqual(["review"]);

      const off = yield* machine.link(false);
      expect(off.skills).toEqual([{ slug: "review", loadedBy: [], keptOwnIn: [] }]);
      expect(machine.names(machine.claude)).toEqual([]);
      expect(machine.names(machine.at("review"))).toEqual(["SKILL.md"]);

      yield* machine.link(true);
      NodeFS.rmSync(NodePath.join(machine.baseDir, "userdata", "org-skills", "acme"), {
        recursive: true,
      });
      machine.publish("review", { org: "globex" });
      yield* machine.link(true);
      expect(NodeFS.readlinkSync(NodePath.join(machine.claude, "review"))).toBe(
        machine.at("review", "globex"),
      );
      NodeFS.rmSync(NodePath.join(machine.baseDir, "userdata", "org-skills"), { recursive: true });
      yield* machine.link(true);
      expect([machine.names(machine.claude), machine.names(machine.codex)]).toEqual([[], []]);
    }),
  );

  it.effect("never touch a skill or link of the person's own", () =>
    Effect.gen(function* () {
      const machine = yield* makeMachine;
      const own = NodePath.join(machine.claude, "review");
      NodeFS.mkdirSync(own, { recursive: true });
      NodeFS.writeFileSync(NodePath.join(own, "SKILL.md"), "mine");
      NodeFS.mkdirSync(machine.codex);
      const elsewhere = NodePath.join(machine.home, "dotfiles");
      NodeFS.symlinkSync(elsewhere, NodePath.join(machine.codex, "review"));
      // Under a name of their own, as the guide once told people to.
      NodeFS.symlinkSync(machine.at("review"), NodePath.join(machine.codex, "acme-review"));
      machine.publish("review");
      const { skills } = yield* machine.link(true);
      expect(skills).toEqual([
        { slug: "review", loadedBy: [], keptOwnIn: ["Claude Code", "Codex"] },
      ]);
      yield* machine.link(false);
      expect(NodeFS.readFileSync(NodePath.join(own, "SKILL.md"), "utf8")).toBe("mine");
      expect(NodeFS.readlinkSync(NodePath.join(machine.codex, "review"))).toBe(elsewhere);
      expect(machine.names(machine.codex)).toEqual(["acme-review", "review"]);
    }),
  );

  it.effect("reach the other agents when one folder cannot be used", () =>
    Effect.gen(function* () {
      const machine = yield* makeMachine;
      machine.publish("review");
      NodeFS.symlinkSync(NodePath.join(machine.home, "gone"), machine.claude);
      const { skills, warnings } = yield* machine.link(true);
      expect(skills[0]!.loadedBy).toEqual(["Codex"]);
      expect(warnings).toEqual([expect.stringContaining("Could not finish Claude Code")]);
    }),
  );

  /** As the server runs it, until `effect` is done. */
  const serving = <A, E, R>(
    machine: Effect.Success<typeof makeMachine>,
    effect: Effect.Effect<A, E, R>,
  ) =>
    effect.pipe(
      Effect.provide(
        CabriCodeOrgSkillLinks.layer.pipe(
          Layer.provideMerge(ServerSettings.layer),
          Layer.provideMerge(
            Layer.mergeAll(
              ServerSecretStore.layer,
              SqlitePersistence.layerMemory,
              ManagedPolicy.layerTest(),
            ),
          ),
          Layer.provideMerge(ServerConfig.layerTest(process.cwd(), machine.baseDir)),
          Layer.provideMerge(NodeCrypto.layer),
        ),
      ),
      machine.host,
      Effect.scoped,
    );

  it.effect("follow the setting, which is on by default", () =>
    Effect.gen(function* () {
      const machine = yield* makeMachine;
      machine.publish("review");
      yield* serving(
        machine,
        Effect.gen(function* () {
          const settings = yield* ServerSettings.ServerSettingsService;
          const links = yield* CabriCodeOrgSkillLinks.CabriCodeOrgSkillLinks;
          expect((yield* links.reconcile).skills[0]!.loadedBy).toEqual(["Claude Code", "Codex"]);
          yield* settings.updateSettings({ loadOrganizationSkills: false });
          // Without asking: the layer hears of the change itself.
          yield* Effect.promise(() => expect.poll(() => machine.names(machine.claude)).toEqual([]));
        }),
      );
    }),
  );

  it.effect("stay off after an upgrade for who had turned them off, until turned on", () =>
    Effect.gen(function* () {
      const machine = yield* makeMachine;
      machine.publish("review");
      NodeFS.writeFileSync(machine.harnessConfig, '{ "enabled": true, "syncOrgSkills": false }');
      const start = (turnOn: boolean) =>
        serving(
          machine,
          Effect.gen(function* () {
            const settings = yield* ServerSettings.ServerSettingsService;
            const { reconcile } = yield* CabriCodeOrgSkillLinks.CabriCodeOrgSkillLinks;
            yield* reconcile;
            if (turnOn) yield* settings.updateSettings({ loadOrganizationSkills: true });
            const { skills, warnings } = yield* reconcile;
            expect(warnings).toEqual([]);
            return [
              (yield* settings.getSettings).loadOrganizationSkills,
              skills[0]!.loadedBy.length > 0,
            ];
          }),
        );
      expect(yield* start(false)).toEqual([false, false]);
      expect(JSON.parse(NodeFS.readFileSync(machine.harnessConfig, "utf8"))).toEqual({
        enabled: true,
      });
      expect(yield* start(true)).toEqual([true, true]);
      // The old switch is gone, so it does not turn them off again.
      expect(yield* start(false)).toEqual([true, true]);
    }),
  );

  it.effect("`cabricode harness org-skills` only looks, and keeps to the managed policy", () =>
    Effect.gen(function* () {
      const machine = yield* makeMachine;
      machine.publish("review");
      const policyPath = NodePath.join(machine.baseDir, "policy.json");
      const lock = (value: boolean) =>
        NodeFS.writeFileSync(
          policyPath,
          JSON.stringify({
            schemaVersion: 1,
            organization: "Example Corp",
            settings: { loadOrganizationSkills: { value, locked: true } },
          }),
        );
      let read = 0;
      const run = (...args: ReadonlyArray<string>) =>
        Command.runWith(harnessCommand, { version: "0.0.0" })([
          "org-skills",
          ...args,
          "--base-dir",
          machine.baseDir,
        ]).pipe(
          Effect.provide(
            ConfigProvider.layer(
              ConfigProvider.fromEnv({ env: { T3CODE_DEV_MANAGED_POLICY_PATH: policyPath } }),
            ),
          ),
          Effect.andThen(TestConsole.logLines),
          Effect.map((lines) => {
            const printed = lines.slice(read);
            read = lines.length;
            return printed;
          }),
          Effect.provide(Layer.mergeAll(NodeCrypto.layer, NetService.layer, TestConsole.layer)),
          machine.host,
        );

      // Nobody asked for a change, so none is made.
      expect(yield* run()).toContain("  review: not loaded");
      expect(machine.names(machine.claude)).toBeNull();
      expect(yield* run("on")).toContain("  review: loaded by Claude Code, Codex");
      expect(yield* run()).toContain("  review: loaded by Claude Code, Codex");
      expect(yield* run("off")).toContain("  review: not loaded");
      expect(machine.names(machine.claude)).toEqual([]);

      for (const locked of [true, false]) {
        lock(locked);
        const before = NodeFS.readFileSync(
          NodePath.join(machine.baseDir, "userdata", "settings.json"),
          "utf8",
        );
        const refused = yield* run(locked ? "off" : "on").pipe(Effect.flip);
        expect(String(refused)).toContain("managed by Example Corp");
        expect(machine.names(machine.claude)).toEqual([]);
        expect(
          NodeFS.readFileSync(NodePath.join(machine.baseDir, "userdata", "settings.json"), "utf8"),
        ).toBe(before);
        const shown = yield* run();
        expect(shown[0]).toContain(locked ? "skills load" : "skills do not load");
        expect(shown).toContain("Managed by Example Corp.");
      }
    }),
  );
});
