/**
 * Links what CabriCodeSkillSync keeps in `<stateDir>/org-skills` into the agents' skills folders.
 * The links are their own record: one is ours when it points to the folder of the same name there.
 */
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Effect's symlink has no type argument, and Windows links a folder without Developer Mode only as a junction.
import * as NodeFSP from "node:fs/promises";

import type { CabriCodeEnvironmentOrgSkills } from "@t3tools/contracts/cabricodeEnvironment";
import { isManagedSettingPath } from "@t3tools/contracts/managedPolicy";
import type { ServerSettingsError } from "@t3tools/contracts/settings";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveSymlinkTarget } from "@t3tools/shared/symlink";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import { applyEdits, modify, parse as parseJsonc } from "jsonc-parser";

import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import { resolveHarnessTargets, SAFE_SLUG } from "./CabriCodeHarnessSync.ts";

/** Finds agents that were installed meanwhile. Everything else asks by itself. */
const INTERVAL = Duration.seconds(60);

class OrgSkillLinkError extends Schema.TaggedError<OrgSkillLinkError>()("OrgSkillLinkError", {
  path: Schema.String,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `Could not link a skill of the organization at ${this.path}.`;
  }
}

const notFoundAs =
  <B>(fallback: B) =>
  <A, R>(effect: Effect.Effect<A, PlatformError.PlatformError, R>) =>
    effect.pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.succeed(fallback),
      ),
    );

/**
 * `"syncOrgSkills": false` in the harness's config.json was the off switch before the setting.
 * Null without it, or else what removes it, once the setting is off in its place.
 */
export const findOldOptOut = Effect.fn("CabriCodeOrgSkillLinks.findOldOptOut")(function* (
  baseDir: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const configPath = path.join(baseDir, "harness", "config.json");
  const text = yield* fs.readFileString(configPath).pipe(notFoundAs(""));
  if (parseJsonc(text)?.syncOrgSkills !== false) return null;
  return Effect.gen(function* () {
    yield* writeFileStringAtomically({
      filePath: yield* resolveSymlinkTarget(configPath),
      contents: applyEdits(text, modify(text, ["syncOrgSkills"], undefined, {})),
    });
  });
});

/**
 * Makes the links what `enabled` and the synced files say, and reports what is there now.
 * `readOnly` only reports.
 */
export const linkOrgSkills = Effect.fn("CabriCodeOrgSkillLinks.link")(function* (input: {
  readonly stateDir: string;
  readonly enabled: boolean;
  readonly readOnly?: boolean;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* HostProcess.HomeDirectory;
  const env = yield* HostProcess.Environment;
  const root = path.resolve(input.stateDir, "org-skills");

  const typeOf = (target: string) =>
    fs.lstat(target).pipe(
      Effect.map((info) => info.type),
      notFoundAs(null),
    );
  const list = (directory: string) => fs.readDirectory(directory).pipe(notFoundAs<string[]>([]));

  const skills = new Map<string, string>();
  for (const org of (yield* typeOf(root)) === "Directory" ? yield* list(root) : []) {
    if (!SAFE_SLUG.test(org) || (yield* typeOf(path.join(root, org))) !== "Directory") continue;
    for (const slug of (yield* list(path.join(root, org))).toSorted()) {
      const folder = path.join(root, org, slug);
      // The sync's own manifest is a file beside them.
      if (!SAFE_SLUG.test(slug) || (yield* typeOf(folder)) !== "Directory") continue;
      // Prompts and agent profiles have another file, and no agent loads those.
      if ((yield* typeOf(path.join(folder, "SKILL.md"))) === "File") {
        skills.set(slug, folder);
      }
    }
  }
  const warnings: Array<string> = [];
  const loaded = new Map([...skills.keys()].map((slug) => [slug, [] as Array<string>]));
  const kept = new Map([...skills.keys()].map((slug) => [slug, [] as Array<string>]));

  /** Where a link made here points, or null for anything else of that name. */
  const ownTarget = Effect.fnUntraced(function* (linkPath: string) {
    if ((yield* typeOf(linkPath)) !== "SymbolicLink") return null;
    const target = path.resolve(path.dirname(linkPath), yield* fs.readLink(linkPath));
    const isOurs =
      path.basename(target) === path.basename(linkPath) &&
      path.dirname(path.dirname(target)) === root;
    return isOurs ? target : null;
  });

  const linkInto = Effect.fnUntraced(function* (skillsDir: string, agent: string) {
    for (const name of input.readOnly ? [] : yield* list(skillsDir)) {
      const linkPath = path.join(skillsDir, name);
      const target = yield* ownTarget(linkPath);
      if (target !== null && (!input.enabled || skills.get(name) !== target)) {
        yield* fs.remove(linkPath).pipe(notFoundAs(undefined));
      }
    }
    if (!input.enabled && !input.readOnly) return;
    for (const [slug, folder] of skills) {
      const linkPath = path.join(skillsDir, slug);
      if ((yield* typeOf(linkPath)) === null) {
        if (input.readOnly) continue;
        yield* fs.makeDirectory(skillsDir, { recursive: true });
        yield* Effect.tryPromise({
          try: () => NodeFSP.symlink(folder, linkPath, "junction"),
          catch: (cause) => new OrgSkillLinkError({ path: linkPath, cause }),
        });
      }
      const into = (yield* ownTarget(linkPath)) === null ? kept : loaded;
      into.get(slug)!.push(agent);
    }
  });

  for (const { name, detectDir, skillsDir } of resolveHarnessTargets(path, home, env)) {
    if (skillsDir === null) continue;
    yield* fs.exists(detectDir).pipe(
      Effect.flatMap((installed) => (installed ? linkInto(skillsDir, name) : Effect.void)),
      // One agent's folder that cannot be written must not keep the others from theirs.
      Effect.catch((error) =>
        Effect.sync(() => void warnings.push(`Could not finish ${name}: ${error.message}`)),
      ),
    );
  }
  return {
    warnings,
    skills: [...skills.keys()].map((slug) => ({
      slug,
      loadedBy: loaded.get(slug)!,
      keptOwnIn: kept.get(slug)!,
    })),
  } satisfies OrgSkillLinks;
});

export interface OrgSkillLinks extends CabriCodeEnvironmentOrgSkills {
  readonly warnings: ReadonlyArray<string>;
}

export class CabriCodeOrgSkillLinks extends Context.Service<
  CabriCodeOrgSkillLinks,
  {
    /** Applies the setting and the synced files now, and says what is loaded. */
    readonly reconcile: Effect.Effect<
      OrgSkillLinks,
      PlatformError.PlatformError | ServerSettingsError
    >;
  }
>()("t3/cloud/CabriCodeOrgSkillLinks") {}

/** Follows the setting as it changes, until the server stops. */
export const layer = Layer.effect(
  CabriCodeOrgSkillLinks,
  Effect.gen(function* () {
    const { baseDir, stateDir } = yield* ServerConfig.ServerConfig;
    const settings = yield* ServerSettings.ServerSettingsService;
    const context = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
    const lock = yield* Semaphore.make(1);
    const moveOldOptOut = Effect.gen(function* () {
      if (isManagedSettingPath(settings.managedPolicy, "loadOrganizationSkills")) return;
      const forget = yield* findOldOptOut(baseDir);
      if (forget === null) return;
      yield* settings.updateSettings({ loadOrganizationSkills: false });
      yield* forget;
    });
    const reconcile = Effect.gen(function* () {
      // Until the old switch has moved, it counts: nothing loads that someone had refused.
      const unmoved = yield* moveOldOptOut.pipe(
        Effect.as([]),
        Effect.catch((error) =>
          Effect.succeed([
            `Could not take over "syncOrgSkills" from harness/config.json: ${error}`,
          ]),
        ),
      );
      const { loadOrganizationSkills } = yield* settings.getSettings;
      const enabled = loadOrganizationSkills && unmoved.length === 0;
      const links = yield* linkOrgSkills({ stateDir, enabled });
      return { ...links, warnings: [...unmoved, ...links.warnings] };
    }).pipe(Effect.provideContext(context), lock.withPermits(1));
    const changes = (yield* settings.subscribeChanges).pipe(
      Stream.map(({ loadOrganizationSkills }) => loadOrganizationSkills),
      Stream.changes,
    );
    let logged = "";
    yield* Stream.merge(Stream.tick(INTERVAL), changes).pipe(
      Stream.runForEach(() =>
        reconcile.pipe(
          Effect.map(({ warnings }) => warnings),
          Effect.catch((error) => Effect.succeed([error.message])),
          Effect.flatMap((warnings) => {
            // The same ones come back every minute.
            const found = warnings.join("\n");
            const isNews = found !== "" && found !== logged;
            logged = found;
            return isNews
              ? Effect.logWarning("Some skills of the organization were not linked", { warnings })
              : Effect.void;
          }),
        ),
      ),
      Effect.forkScoped,
    );
    return CabriCodeOrgSkillLinks.of({ reconcile });
  }),
);
