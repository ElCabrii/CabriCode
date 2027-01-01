// oxlint-disable effecttsgo/node-builtin-import -- looks at the disk without the code under test.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as CabriCodeOrgSkillLinks from "./CabriCodeOrgSkillLinks.ts";

/** A machine with Claude Code and Codex installed, and the org's skills synced to `stateDir`. */
const makeMachine = Effect.gen(function* () {
  const root = yield* Effect.acquireRelease(
    Effect.sync(() => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cabricode-links-"))),
    (directory) => Effect.sync(() => NodeFS.rmSync(directory, { recursive: true })),
  );
  const home = NodePath.join(root, "home");
  const stateDir = NodePath.join(root, "state");
  const claude = NodePath.join(home, ".claude", "skills");
  const codex = NodePath.join(home, ".codex", "skills");
  for (const directory of [stateDir, NodePath.dirname(claude), NodePath.dirname(codex)]) {
    NodeFS.mkdirSync(directory, { recursive: true });
  }
  const at = (slug: string, org = "acme") => NodePath.join(stateDir, "org-skills", org, slug);
  return {
    home,
    stateDir,
    claude,
    codex,
    at,
    publish: (slug: string, { file = "SKILL.md", org = "acme" } = {}) => {
      NodeFS.mkdirSync(at(slug, org), { recursive: true });
      NodeFS.writeFileSync(NodePath.join(at(slug, org), file), slug);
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
      NodeFS.rmSync(NodePath.join(machine.stateDir, "org-skills", "acme"), { recursive: true });
      machine.publish("review", { org: "globex" });
      yield* machine.link(true);
      expect(NodeFS.readlinkSync(NodePath.join(machine.claude, "review"))).toBe(
        machine.at("review", "globex"),
      );
      NodeFS.rmSync(NodePath.join(machine.stateDir, "org-skills"), { recursive: true });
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

  it.effect("follow the setting, which is on by default", () =>
    Effect.gen(function* () {
      const machine = yield* makeMachine;
      machine.publish("review");
      const layer = CabriCodeOrgSkillLinks.layer.pipe(
        Layer.provideMerge(ServerSettings.ServerSettingsService.layerTest()),
        Layer.provideMerge(
          ServerConfig.layerTest(process.cwd(), NodePath.dirname(machine.stateDir)),
        ),
      );
      yield* Effect.gen(function* () {
        const settings = yield* ServerSettings.ServerSettingsService;
        const links = yield* CabriCodeOrgSkillLinks.CabriCodeOrgSkillLinks;
        const { stateDir } = yield* ServerConfig.ServerConfig;
        NodeFS.cpSync(machine.stateDir, stateDir, { recursive: true });
        expect((yield* links.reconcile).skills[0]!.loadedBy).toEqual(["Claude Code", "Codex"]);
        yield* settings.updateSettings({ loadOrganizationSkills: false });
        // Without asking: the layer hears of the change itself.
        yield* Effect.promise(() => expect.poll(() => machine.names(machine.claude)).toEqual([]));
      }).pipe(Effect.provide(layer), machine.host);
    }),
  );
});
