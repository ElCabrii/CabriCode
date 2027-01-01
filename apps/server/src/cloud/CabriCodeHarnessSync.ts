/**
 * Syncs `<baseDir>/harness` (`AGENTS.md`, `skills/`, `mcp.json`) natively across installed harnesses.
 * `state.json` records the links and MCP servers made here. Nothing else is replaced or removed.
 * The org's skills are linked by CabriCodeOrgSkillLinks.ts, with or without that folder.
 */
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { applyEdits, modify, parse as parseJsonc, type ParseError } from "jsonc-parser";
import { parse as parseToml, stringify as stringifyToml } from "smol-toml";

import * as ServerConfig from "../config.ts";

export const HARNESS_IDS = [
  "claude",
  "codex",
  "antigravity",
  "opencode",
  "cursor",
  "copilot",
  "kiro",
  "fx",
] as const;

export const HarnessId = Schema.Literals(HARNESS_IDS);
export type HarnessId = typeof HarnessId.Type;

export const SAFE_SLUG = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const SYNC_INTERVAL = Duration.seconds(60);
const BACKUP_SUFFIX = ".cabricode-backup";
const GIT_EXCLUDE_START = "# cabricode-harness-start";
const GIT_EXCLUDE_END = "# cabricode-harness-end";

const STARTER_AGENTS_MD = `# Global Agent Instructions

Shared instructions synced natively across your installed agent harnesses by CabriCode.
`;

const STARTER_MCP_JSON = `${JSON.stringify({ mcpServers: {} }, null, 2)}\n`;

const CanonicalMcpServerSchema = Schema.Struct({
  command: Schema.optional(Schema.String),
  args: Schema.optional(Schema.Array(Schema.String)),
  env: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  url: Schema.optional(Schema.String),
  headers: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  disabled: Schema.optional(Schema.Boolean),
});
export type CanonicalMcpServer = typeof CanonicalMcpServerSchema.Type;

const CanonicalMcpFileSchema = Schema.fromJsonString(
  Schema.Struct({
    mcpServers: Schema.Record(Schema.String, CanonicalMcpServerSchema),
  }),
);
const decodeCanonicalMcpFile = Schema.decodeUnknownOption(CanonicalMcpFileSchema);

const HarnessConfigSchema = Schema.fromJsonString(
  Schema.Struct({
    enabled: Schema.optional(Schema.Boolean),
    harnesses: Schema.optional(Schema.Array(HarnessId)),
    replaceExisting: Schema.optional(Schema.Boolean),
    /** Replaced by the `loadOrganizationSkills` setting; read only to say so. */
    syncOrgSkills: Schema.optional(Schema.Boolean),
  }),
);
const decodeHarnessConfig = Schema.decodeUnknownOption(HarnessConfigSchema);

const HarnessStateSchema = Schema.fromJsonString(
  Schema.Struct({
    version: Schema.Literal(1),
    instructionLinks: Schema.Array(Schema.String),
    skillLinks: Schema.Array(Schema.String),
    mcpServers: Schema.Record(Schema.String, Schema.Array(Schema.String)),
    /** Of the last run, for `status`. */
    warnings: Schema.optional(Schema.Array(Schema.String)),
  }),
);
const decodeHarnessState = Schema.decodeUnknownOption(HarnessStateSchema);

type HarnessState = typeof HarnessStateSchema.Type;

const EMPTY_STATE: HarnessState = {
  version: 1,
  instructionLinks: [],
  skillLinks: [],
  mcpServers: {},
};

export class HarnessSyncError extends Schema.TaggedError<HarnessSyncError>()("HarnessSyncError", {
  operation: Schema.String,
  path: Schema.String,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `Harness sync failed during ${this.operation} at ${this.path}.`;
  }
}

export interface HarnessSyncOptions {
  readonly baseDir: string;
  readonly stateDir?: string;
  readonly homeDir?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly harnesses?: ReadonlyArray<HarnessId>;
  readonly all?: boolean;
  readonly force?: boolean;
  readonly dryRun?: boolean;
}

export interface HarnessInitOptions {
  readonly baseDir: string;
  readonly harnesses?: ReadonlyArray<HarnessId>;
}

export interface HarnessInitReport {
  readonly harnessDir: string;
  readonly created: ReadonlyArray<string>;
}

export interface HarnessSyncReport {
  readonly harnessDir: string;
  readonly harnesses: ReadonlyArray<HarnessId>;
  readonly linked: ReadonlyArray<string>;
  readonly updated: ReadonlyArray<string>;
  readonly removed: ReadonlyArray<string>;
  readonly skipped: ReadonlyArray<string>;
  readonly warnings: ReadonlyArray<string>;
  readonly dryRun: boolean;
}

export interface HarnessProjectLinkOptions {
  readonly projectDir: string;
  readonly force?: boolean;
  readonly dryRun?: boolean;
  readonly gitExclude?: boolean;
}

export interface HarnessProjectLinkReport {
  readonly projectDir: string;
  readonly sourceAgentsPath: string | null;
  readonly linked: ReadonlyArray<string>;
  readonly skipped: ReadonlyArray<string>;
  readonly warnings: ReadonlyArray<string>;
  readonly gitExcludeUpdated: boolean;
  readonly dryRun: boolean;
}

export interface HarnessTargetStatus {
  readonly id: HarnessId;
  readonly detected: boolean;
  readonly instructionLinks: ReadonlyArray<{
    readonly path: string;
    readonly state: "linked" | "missing" | "conflict" | "broken";
  }>;
  readonly skillsDir: string | null;
  readonly managedSkillLinks: number;
  readonly mcpFiles: ReadonlyArray<{
    readonly path: string;
    readonly exists: boolean;
    readonly managedServers: ReadonlyArray<string>;
  }>;
}

export interface HarnessStatusReport {
  readonly harnessDir: string;
  readonly initialized: boolean;
  readonly hasAgentsMd: boolean;
  readonly hasMcpJson: boolean;
  readonly localSkillCount: number;
  readonly canonicalMcpCount: number;
  readonly harnesses: ReadonlyArray<HarnessTargetStatus>;
  /** What the last sync, by hand or in the background, could not do. */
  readonly warnings: ReadonlyArray<string>;
}

type McpConfigFormat = "mcpServersJson" | "antigravityJson" | "codexToml" | "opencodeJson";

interface McpTargetFile {
  readonly path: string;
  readonly format: McpConfigFormat;
  readonly onlyIfParentExists?: boolean;
}

interface HarnessTarget {
  readonly id: HarnessId;
  readonly name: string;
  readonly detectDir: string;
  readonly instructionLinks: ReadonlyArray<string>;
  readonly skillsDir: string | null;
  readonly mcpFiles: ReadonlyArray<McpTargetFile>;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const toJson = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;

const nonEmptyEnv = (env: Readonly<Record<string, string | undefined>>, key: string) => {
  const value = env[key]?.trim();
  return value && value.length > 0 ? value : undefined;
};

export const resolveHarnessTargets = (
  path: Path.Path,
  home: string,
  env: Readonly<Record<string, string | undefined>>,
): ReadonlyArray<HarnessTarget> => {
  const claudeConfigDir = nonEmptyEnv(env, "CLAUDE_CONFIG_DIR");
  const claudeDir = claudeConfigDir ?? path.join(home, ".claude");
  const claudeMcpFile = path.join(claudeConfigDir ?? home, ".claude.json");

  const codexHome = nonEmptyEnv(env, "CODEX_HOME") ?? path.join(home, ".codex");
  const geminiDir = path.join(home, ".gemini");
  const xdgConfigHome = nonEmptyEnv(env, "XDG_CONFIG_HOME") ?? path.join(home, ".config");
  const opencodeDir = path.join(xdgConfigHome, "opencode");
  const cursorDir = path.join(home, ".cursor");
  const copilotHome = nonEmptyEnv(env, "COPILOT_HOME") ?? path.join(home, ".copilot");
  const kiroDir = path.join(home, ".kiro");
  const fxHome = nonEmptyEnv(env, "FX_HOME") ?? path.join(home, ".fx");

  return [
    {
      id: "claude",
      name: "Claude Code",
      detectDir: claudeDir,
      instructionLinks: [path.join(claudeDir, "CLAUDE.md")],
      skillsDir: path.join(claudeDir, "skills"),
      mcpFiles: [{ path: claudeMcpFile, format: "mcpServersJson" }],
    },
    {
      id: "codex",
      name: "Codex",
      detectDir: codexHome,
      instructionLinks: [path.join(codexHome, "AGENTS.md")],
      skillsDir: path.join(codexHome, "skills"),
      mcpFiles: [{ path: path.join(codexHome, "config.toml"), format: "codexToml" }],
    },
    {
      id: "antigravity",
      name: "Antigravity",
      detectDir: geminiDir,
      instructionLinks: [
        path.join(geminiDir, "AGENTS.md"),
        path.join(geminiDir, "GEMINI.md"),
        path.join(geminiDir, "config", "AGENTS.md"),
      ],
      skillsDir: path.join(geminiDir, "config", "skills"),
      mcpFiles: [
        { path: path.join(geminiDir, "config", "mcp_config.json"), format: "antigravityJson" },
        {
          path: path.join(geminiDir, "antigravity", "mcp_config.json"),
          format: "antigravityJson",
          onlyIfParentExists: true,
        },
      ],
    },
    {
      id: "opencode",
      name: "OpenCode",
      detectDir: opencodeDir,
      instructionLinks: [path.join(opencodeDir, "AGENTS.md")],
      skillsDir: path.join(opencodeDir, "skills"),
      mcpFiles: [{ path: path.join(opencodeDir, "opencode.json"), format: "opencodeJson" }],
    },
    {
      id: "cursor",
      name: "Cursor",
      detectDir: cursorDir,
      instructionLinks: [],
      skillsDir: path.join(cursorDir, "skills"),
      mcpFiles: [{ path: path.join(cursorDir, "mcp.json"), format: "mcpServersJson" }],
    },
    {
      id: "copilot",
      name: "GitHub Copilot",
      detectDir: copilotHome,
      instructionLinks: [path.join(copilotHome, "copilot-instructions.md")],
      skillsDir: path.join(copilotHome, "skills"),
      mcpFiles: [{ path: path.join(copilotHome, "mcp-config.json"), format: "mcpServersJson" }],
    },
    {
      id: "kiro",
      name: "Kiro",
      detectDir: kiroDir,
      instructionLinks: [],
      skillsDir: path.join(kiroDir, "skills"),
      mcpFiles: [{ path: path.join(kiroDir, "settings", "mcp.json"), format: "mcpServersJson" }],
    },
    {
      id: "fx",
      name: "fx",
      detectDir: fxHome,
      instructionLinks: [],
      skillsDir: null,
      mcpFiles: [{ path: path.join(fxHome, "mcp.json"), format: "mcpServersJson" }],
    },
  ];
};

const toJsonMcpEntry = (server: CanonicalMcpServer, urlKey: "url" | "serverUrl") => {
  if (server.command !== undefined) {
    return {
      command: server.command,
      ...(server.args && server.args.length > 0 ? { args: [...server.args] } : {}),
      ...(server.env && Object.keys(server.env).length > 0 ? { env: { ...server.env } } : {}),
      ...(server.disabled ? { disabled: true } : {}),
    };
  }
  if (server.url !== undefined) {
    return {
      [urlKey]: server.url,
      ...(server.headers && Object.keys(server.headers).length > 0
        ? { headers: { ...server.headers } }
        : {}),
      ...(server.disabled ? { disabled: true } : {}),
    };
  }
  return undefined;
};

const toCodexTomlEntry = (server: CanonicalMcpServer) => {
  if (server.command !== undefined) {
    return {
      command: server.command,
      ...(server.args && server.args.length > 0 ? { args: [...server.args] } : {}),
      ...(server.env && Object.keys(server.env).length > 0 ? { env: { ...server.env } } : {}),
      ...(server.disabled ? { enabled: false } : {}),
    };
  }
  if (server.url !== undefined) {
    return {
      url: server.url,
      ...(server.headers && Object.keys(server.headers).length > 0
        ? { http_headers: { ...server.headers } }
        : {}),
      ...(server.disabled ? { enabled: false } : {}),
    };
  }
  return undefined;
};

const toOpenCodeEntry = (server: CanonicalMcpServer) => {
  if (server.command !== undefined) {
    return {
      type: "local",
      command: [server.command, ...(server.args ?? [])],
      ...(server.env && Object.keys(server.env).length > 0
        ? { environment: { ...server.env } }
        : {}),
      enabled: server.disabled !== true,
    };
  }
  if (server.url !== undefined) {
    return {
      type: "remote",
      url: server.url,
      ...(server.headers && Object.keys(server.headers).length > 0
        ? { headers: { ...server.headers } }
        : {}),
      enabled: server.disabled !== true,
    };
  }
  return undefined;
};

type McpMerge =
  | {
      readonly ok: true;
      /** The text it had when no server changed, so that nothing is reformatted for nothing. */
      readonly nextText: string;
      readonly managed: ReadonlyArray<string>;
      /** Servers with a shared name that someone else put there, and that differ. */
      readonly kept: ReadonlyArray<string>;
    }
  | { readonly ok: false; readonly reason: string };

/** What to set, or remove where undefined. A server that was not put there from here stays. */
const planServers = (input: {
  readonly existing: Readonly<Record<string, unknown>>;
  readonly desired: Readonly<Record<string, object>>;
  readonly previouslyManaged: ReadonlyArray<string>;
}) => {
  const { existing, desired, previouslyManaged } = input;
  const changes: Array<readonly [name: string, entry: object | undefined]> = [];
  const managed: Array<string> = [];
  const kept: Array<string> = [];
  for (const name of previouslyManaged) {
    if (!Object.hasOwn(desired, name) && Object.hasOwn(existing, name)) {
      changes.push([name, undefined]);
    }
  }
  for (const [name, entry] of Object.entries(desired)) {
    // Through JSON, because the parsers return objects of their own kinds.
    const same =
      Object.hasOwn(existing, name) &&
      Equal.equals(JSON.parse(JSON.stringify(existing[name])), JSON.parse(JSON.stringify(entry)));
    if (Object.hasOwn(existing, name) && !previouslyManaged.includes(name)) {
      if (!same) kept.push(name);
      continue;
    }
    managed.push(name);
    if (!same) changes.push([name, entry]);
  }
  return { changes, managed: managed.toSorted(), kept };
};

const renderServers = (
  servers: Readonly<Record<string, CanonicalMcpServer>>,
  render: (server: CanonicalMcpServer) => object | undefined,
): Readonly<Record<string, object>> =>
  Object.fromEntries(
    Object.entries(servers).flatMap(([name, server]) => {
      const entry = render(server);
      return entry === undefined ? [] : [[name, entry]];
    }),
  );

interface McpMergeInput {
  readonly existingText: string | null;
  readonly servers: Readonly<Record<string, CanonicalMcpServer>>;
  readonly previouslyManaged: ReadonlyArray<string>;
}

const mergeJsonMcpFile = (
  input: McpMergeInput & { readonly format: "mcpServersJson" | "antigravityJson" | "opencodeJson" },
): McpMerge => {
  const existingText = input.existingText ?? "";
  let text = existingText.trim().length === 0 ? "{}\n" : existingText;
  const errors: Array<ParseError> = [];
  const root: unknown = parseJsonc(text, errors, { allowTrailingComma: true });
  // It recovers from a syntax error by leaving things out, which must not be written back.
  if (errors.length > 0) return { ok: false, reason: "Could not parse existing JSON." };
  if (!isRecord(root)) return { ok: false, reason: "File is not a JSON object." };

  const containerKey = input.format === "opencodeJson" ? "mcp" : "mcpServers";
  const container = root[containerKey] ?? {};
  if (!isRecord(container)) {
    return { ok: false, reason: `Expected "${containerKey}" to be a JSON object.` };
  }
  const { changes, managed, kept } = planServers({
    existing: container,
    desired: renderServers(input.servers, (server) =>
      input.format === "opencodeJson"
        ? toOpenCodeEntry(server)
        : toJsonMcpEntry(server, input.format === "antigravityJson" ? "serverUrl" : "url"),
    ),
    previouslyManaged: input.previouslyManaged,
  });
  // Edits the text in place, which keeps comments and the order of everything else.
  for (const [name, entry] of changes) {
    text = applyEdits(
      text,
      modify(text, [containerKey, name], entry, {
        formattingOptions: { insertSpaces: !/^\t/mu.test(text), tabSize: 2, eol: "\n" },
      }),
    );
  }
  return { ok: true, nextText: changes.length === 0 ? existingText : text, managed, kept };
};

const mergeCodexTomlFile = (input: McpMergeInput): McpMerge => {
  const existingText = input.existingText ?? "";
  let root: Record<string, unknown>;
  try {
    root = { ...parseToml(existingText) };
  } catch {
    return { ok: false, reason: "Could not parse existing TOML." };
  }
  const existing = root.mcp_servers ?? {};
  if (!isRecord(existing)) {
    return { ok: false, reason: 'Expected "mcp_servers" to be a TOML table.' };
  }
  const { changes, managed, kept } = planServers({
    existing,
    desired: renderServers(input.servers, toCodexTomlEntry),
    previouslyManaged: input.previouslyManaged,
  });
  if (changes.length === 0) return { ok: true, nextText: existingText, managed, kept };
  const servers: Record<string, unknown> = { ...existing };
  for (const [name, entry] of changes) {
    if (entry === undefined) delete servers[name];
    else servers[name] = entry;
  }
  if (Object.keys(servers).length > 0) root.mcp_servers = servers;
  else delete root.mcp_servers;
  // shortcut: smol-toml drops comments, which stay in the backup; edit in place once a TOML
  // library that keeps them is a dependency.
  return { ok: true, nextText: `${stringifyToml(root).trimEnd()}\n`, managed, kept };
};

export class CabriCodeHarnessSync extends Context.Service<
  CabriCodeHarnessSync,
  {
    readonly init: (
      options: HarnessInitOptions,
    ) => Effect.Effect<HarnessInitReport, HarnessSyncError>;
    readonly sync: (
      options: HarnessSyncOptions,
    ) => Effect.Effect<HarnessSyncReport, HarnessSyncError>;
    readonly linkProject: (
      options: HarnessProjectLinkOptions,
    ) => Effect.Effect<HarnessProjectLinkReport, HarnessSyncError>;
    readonly status: (
      options: HarnessSyncOptions,
    ) => Effect.Effect<HarnessStatusReport, HarnessSyncError>;
  }
>()("t3/cloud/CabriCodeHarnessSync") {}

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const defaultHome = yield* HostProcess.HomeDirectory;
  const defaultEnv = yield* HostProcess.Environment;

  const mapFsError = (operation: string, targetPath: string) => (cause: unknown) =>
    new HarnessSyncError({ operation, path: targetPath, cause });

  const writeAtomically = (filePath: string, contents: string) =>
    writeFileStringAtomically({ filePath, contents }).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
    );

  // Untraced internal helpers share the enclosing service operation's span.
  const lstatType = Effect.fnUntraced(function* (target: string) {
    return yield* fs.lstat(target).pipe(
      Effect.map((info) => info.type),
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.succeed(null),
      ),
    );
  });

  const statType = Effect.fnUntraced(function* (target: string) {
    return yield* fs.stat(target).pipe(
      Effect.map((info) => info.type),
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.succeed(null),
      ),
    );
  });

  const readFileIfExists = Effect.fnUntraced(function* (filePath: string) {
    return yield* fs.readFileString(filePath).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.succeed(null),
      ),
    );
  });

  const readLinkIfSymlink = Effect.fnUntraced(function* (linkPath: string) {
    const type = yield* lstatType(linkPath);
    if (type !== "SymbolicLink") return null;
    return yield* fs.readLink(linkPath).pipe(Effect.orElseSucceed(() => null));
  });

  const isInside = (linkPath: string, target: string, roots: ReadonlyArray<string>) => {
    const resolved = path.resolve(path.dirname(linkPath), target);
    return roots.some((root) => {
      const resolvedRoot = path.resolve(root);
      return resolved === resolvedRoot || resolved.startsWith(`${resolvedRoot}${path.sep}`);
    });
  };

  const collectSkillDirs = Effect.fnUntraced(function* (
    harnessDir: string,
    orgSkillsRoot: string | null,
  ) {
    const skills = new Map<string, string>();
    const localRoot = path.join(harnessDir, "skills");
    if ((yield* statType(localRoot)) === "Directory") {
      const entries = yield* fs.readDirectory(localRoot).pipe(Effect.orElseSucceed(() => []));
      for (const slug of entries.toSorted()) {
        if (!SAFE_SLUG.test(slug)) continue;
        const skillPath = path.join(localRoot, slug);
        const type = yield* lstatType(skillPath);
        if (type !== "Directory" && type !== "SymbolicLink") continue;
        // An agent's skills folder can be this one. The links to the org's skills in it are not ours.
        const linkTarget = yield* readLinkIfSymlink(skillPath);
        if (
          linkTarget !== null &&
          orgSkillsRoot !== null &&
          isInside(skillPath, linkTarget, [orgSkillsRoot])
        ) {
          continue;
        }
        skills.set(slug, skillPath);
      }
    }
    return skills;
  });

  const ensureSymlink = Effect.fnUntraced(function* (input: {
    readonly target: string;
    readonly linkPath: string;
    /** A link into one of these was made here, and may be pointed elsewhere. */
    readonly ownedRoots: ReadonlyArray<string>;
    readonly force: boolean;
    readonly dryRun: boolean;
  }) {
    const existingType = yield* lstatType(input.linkPath);
    const replace = Effect.suspend(() => fs.symlink(input.target, input.linkPath));
    if (existingType === null) {
      if (!input.dryRun) {
        yield* fs.makeDirectory(path.dirname(input.linkPath), { recursive: true });
        yield* replace;
      }
      return { outcome: "linked" as const };
    }
    if (existingType === "SymbolicLink") {
      const currentTarget = yield* fs.readLink(input.linkPath).pipe(Effect.orElseSucceed(() => ""));
      const directory = path.dirname(input.linkPath);
      if (path.resolve(directory, currentTarget) === path.resolve(directory, input.target)) {
        return { outcome: "unchanged" as const };
      }
      if (isInside(input.linkPath, currentTarget, input.ownedRoots)) {
        if (!input.dryRun) yield* fs.remove(input.linkPath).pipe(Effect.andThen(replace));
        return { outcome: "linked" as const };
      }
    }
    if (!input.force) {
      const what = existingType === "SymbolicLink" ? "link" : existingType.toLowerCase();
      return {
        outcome: "skipped" as const,
        warning: `Existing ${what} at ${input.linkPath} was not replaced (pass --force to back it up and link).`,
      };
    }
    const backupPath = `${input.linkPath}${BACKUP_SUFFIX}`;
    if ((yield* lstatType(backupPath)) !== null) {
      return {
        outcome: "skipped" as const,
        warning: `Backup already exists at ${backupPath}; refusing to overwrite ${input.linkPath}.`,
      };
    }
    if (!input.dryRun) yield* fs.rename(input.linkPath, backupPath).pipe(Effect.andThen(replace));
    return { outcome: "linked" as const };
  });

  const init = Effect.fn("CabriCodeHarnessSync.init")(function* (options: HarnessInitOptions) {
    const harnessDir = path.join(options.baseDir, "harness");
    const created: Array<string> = [];

    const skillsPath = path.join(harnessDir, "skills");
    if (
      (yield* statType(skillsPath).pipe(Effect.mapError(mapFsError("init", skillsPath)))) !==
      "Directory"
    ) {
      yield* fs
        .makeDirectory(skillsPath, { recursive: true })
        .pipe(Effect.mapError(mapFsError("init", harnessDir)));
    }

    const agentsPath = path.join(harnessDir, "AGENTS.md");
    if (
      (yield* lstatType(agentsPath).pipe(Effect.mapError(mapFsError("init", agentsPath)))) === null
    ) {
      yield* writeAtomically(agentsPath, STARTER_AGENTS_MD).pipe(
        Effect.mapError(mapFsError("init", agentsPath)),
      );
      created.push(agentsPath);
    }

    const mcpPath = path.join(harnessDir, "mcp.json");
    if ((yield* lstatType(mcpPath).pipe(Effect.mapError(mapFsError("init", mcpPath)))) === null) {
      yield* writeAtomically(mcpPath, STARTER_MCP_JSON).pipe(
        Effect.mapError(mapFsError("init", mcpPath)),
      );
      created.push(mcpPath);
    }

    const configPath = path.join(harnessDir, "config.json");
    if (
      (yield* lstatType(configPath).pipe(Effect.mapError(mapFsError("init", configPath)))) === null
    ) {
      const config = {
        enabled: true,
        ...(options.harnesses && options.harnesses.length > 0
          ? { harnesses: [...options.harnesses] }
          : {}),
        replaceExisting: false,
      };
      yield* writeAtomically(configPath, toJson(config)).pipe(
        Effect.mapError(mapFsError("init", configPath)),
      );
      created.push(configPath);
    }

    return { harnessDir, created };
  });

  const sync = Effect.fn("CabriCodeHarnessSync.sync")(function* (options: HarnessSyncOptions) {
    const harnessDir = path.join(options.baseDir, "harness");
    const home = options.homeDir ?? defaultHome;
    const env = options.env ?? defaultEnv;
    const dryRun = options.dryRun === true;
    const linked: Array<string> = [];
    const updated: Array<string> = [];
    const removed: Array<string> = [];
    const skipped: Array<string> = [];
    const warnings: Array<string> = [];

    const configPath = path.join(harnessDir, "config.json");
    const configText = yield* readFileIfExists(configPath).pipe(
      Effect.mapError(mapFsError("readConfig", harnessDir)),
    );
    const parsedConfig =
      configText !== null ? Option.getOrUndefined(decodeHarnessConfig(configText)) : undefined;
    if (parsedConfig?.syncOrgSkills === false) {
      warnings.push(
        `"syncOrgSkills" in ${configPath} no longer does anything. Run \`cabricode harness org-skills off\` instead.`,
      );
    }

    const statePath = path.join(harnessDir, "state.json");
    const stateText = yield* readFileIfExists(statePath).pipe(
      Effect.mapError(mapFsError("readState", statePath)),
    );
    const previousState =
      stateText !== null
        ? (Option.getOrUndefined(decodeHarnessState(stateText)) ?? EMPTY_STATE)
        : EMPTY_STATE;

    /** Keeps the rest of the state, and records what went wrong for `status`. */
    const writeState = Effect.fnUntraced(
      function* (state: HarnessState) {
        const text = toJson({ ...state, warnings });
        if (dryRun || text === stateText) return;
        const inPlace = yield* statType(harnessDir);
        if (inPlace === "Directory") yield* writeAtomically(statePath, text);
      },
      Effect.mapError(mapFsError("writeState", statePath)),
    );

    // It may say which agents to leave alone, so without it nothing is touched.
    if (configText !== null && parsedConfig === undefined) {
      warnings.push(`Nothing was synced: could not read ${configPath}.`);
      yield* writeState(previousState);
      return { harnessDir, harnesses: [], linked, updated, removed, skipped, warnings, dryRun };
    }

    const force = options.force ?? parsedConfig?.replaceExisting ?? false;
    const allTargets = resolveHarnessTargets(path, home, env);

    const requestedIds = options.harnesses ?? parsedConfig?.harnesses;
    const selectedTargets: Array<HarnessTarget> = [];
    for (const target of allTargets) {
      if (requestedIds !== undefined) {
        if (requestedIds.includes(target.id)) selectedTargets.push(target);
        continue;
      }
      if (options.all) {
        selectedTargets.push(target);
        continue;
      }
      const exists =
        (yield* statType(target.detectDir).pipe(
          Effect.mapError(mapFsError("detectHarness", target.detectDir)),
        )) === "Directory";
      if (exists) selectedTargets.push(target);
    }

    const agentsSource = path.join(harnessDir, "AGENTS.md");
    const hasAgentsMd =
      (yield* statType(agentsSource).pipe(
        Effect.mapError(mapFsError("statAgents", agentsSource)),
      )) === "File";

    const mcpSource = path.join(harnessDir, "mcp.json");
    const mcpText = yield* readFileIfExists(mcpSource).pipe(
      Effect.mapError(mapFsError("readMcp", mcpSource)),
    );
    /** Null when it cannot be read: a typo must not remove every server. */
    const canonicalServers =
      mcpText === null
        ? {}
        : (Option.getOrUndefined(decodeCanonicalMcpFile(mcpText))?.mcpServers ?? null);
    if (canonicalServers === null) {
      warnings.push(
        `MCP servers were left as they are: could not read ${mcpSource}. Expected { "mcpServers": { ... } }.`,
      );
    }

    const orgSkillsRoot =
      options.stateDir === undefined ? null : path.join(options.stateDir, "org-skills");
    const skills = yield* collectSkillDirs(harnessDir, orgSkillsRoot).pipe(
      Effect.mapError(mapFsError("collectSkills", harnessDir)),
    );
    // A skill of one's own takes the place of the org's with that name.
    const ownedRoots = [harnessDir, ...(orgSkillsRoot === null ? [] : [orgSkillsRoot])];

    const nextInstructionLinks = new Set<string>();
    const nextSkillLinks = new Set<string>();
    const nextMcpServers: Record<string, ReadonlyArray<string>> = {};

    const syncTarget = Effect.fnUntraced(function* (target: HarnessTarget) {
      for (const linkPath of hasAgentsMd ? target.instructionLinks : []) {
        const result = yield* ensureSymlink({
          target: agentsSource,
          linkPath,
          ownedRoots,
          force,
          dryRun,
        }).pipe(Effect.mapError(mapFsError("linkInstruction", linkPath)));
        if (result.outcome === "skipped") {
          skipped.push(linkPath);
          warnings.push(result.warning);
          continue;
        }
        if (result.outcome === "linked") linked.push(linkPath);
        nextInstructionLinks.add(linkPath);
      }

      if (target.skillsDir !== null) {
        const skillsDirType = yield* lstatType(target.skillsDir).pipe(
          Effect.mapError(mapFsError("statSkillsDir", target.skillsDir)),
        );
        let canLinkSkills = true;
        if (skillsDirType === "SymbolicLink") {
          if (!force) {
            canLinkSkills = false;
            skipped.push(target.skillsDir);
            warnings.push(
              `Existing symlinked skills directory at ${target.skillsDir} was not replaced (pass --force to replace it with per-skill links).`,
            );
          } else if (!dryRun) {
            yield* fs
              .remove(target.skillsDir)
              .pipe(Effect.mapError(mapFsError("replaceSkillsDirSymlink", target.skillsDir)));
            yield* fs
              .makeDirectory(target.skillsDir, { recursive: true })
              .pipe(Effect.mapError(mapFsError("replaceSkillsDirSymlink", target.skillsDir)));
          }
        }
        for (const [slug, skillTarget] of canLinkSkills ? skills : []) {
          const linkPath = path.join(target.skillsDir, slug);
          const result = yield* ensureSymlink({
            target: skillTarget,
            linkPath,
            ownedRoots,
            force,
            dryRun,
          }).pipe(Effect.mapError(mapFsError("linkSkill", linkPath)));
          if (result.outcome === "skipped") {
            skipped.push(linkPath);
            warnings.push(result.warning);
            continue;
          }
          if (result.outcome === "linked") linked.push(linkPath);
          nextSkillLinks.add(linkPath);
        }
      }

      for (const mcpTarget of target.mcpFiles) {
        const previouslyManaged = previousState.mcpServers[mcpTarget.path] ?? [];
        // Until this file is done, what was managed in it still is.
        if (previouslyManaged.length > 0) nextMcpServers[mcpTarget.path] = previouslyManaged;
        if (canonicalServers === null) continue;
        if (Object.keys(canonicalServers).length === 0 && previouslyManaged.length === 0) continue;

        if (mcpTarget.onlyIfParentExists) {
          const parentExists =
            (yield* statType(path.dirname(mcpTarget.path)).pipe(
              Effect.mapError(mapFsError("statMcpParent", mcpTarget.path)),
            )) === "Directory";
          if (!parentExists) continue;
        }

        const existingText = yield* readFileIfExists(mcpTarget.path).pipe(
          Effect.mapError(mapFsError("readNativeMcp", mcpTarget.path)),
        );
        const input = { existingText, servers: canonicalServers, previouslyManaged };
        const merged =
          mcpTarget.format === "codexToml"
            ? mergeCodexTomlFile(input)
            : mergeJsonMcpFile({ ...input, format: mcpTarget.format });
        if (!merged.ok) {
          skipped.push(mcpTarget.path);
          warnings.push(`Skipped ${mcpTarget.path}: ${merged.reason}`);
          continue;
        }
        for (const name of merged.kept) {
          warnings.push(
            `Your own MCP server "${name}" in ${mcpTarget.path} was kept. Rename one of the two to use both.`,
          );
        }

        if (merged.nextText !== (existingText ?? "")) {
          if (!dryRun) {
            const backupPath = `${mcpTarget.path}${BACKUP_SUFFIX}`;
            // Once: later ones would hold what was written here.
            if (existingText !== null && (yield* lstatType(backupPath)) === null) {
              yield* fs.copyFile(mcpTarget.path, backupPath);
            }
            yield* writeAtomically(mcpTarget.path, merged.nextText);
          }
          updated.push(mcpTarget.path);
        }
        if (merged.managed.length > 0) nextMcpServers[mcpTarget.path] = merged.managed;
        else delete nextMcpServers[mcpTarget.path];
      }
    });

    for (const target of selectedTargets) {
      // One agent's unreadable folder must not hold up the others, nor lose track of its links.
      yield* syncTarget(target).pipe(
        Effect.catch((error) =>
          Effect.sync(() => {
            const cause = error._tag === "HarnessSyncError" ? error.cause : error;
            warnings.push(
              `Could not finish ${target.name}: ${cause instanceof Error ? cause.message : String(cause)}`,
            );
            const { instructionLinks, skillLinks } = previousState;
            for (const link of instructionLinks) {
              if (target.instructionLinks.includes(link)) nextInstructionLinks.add(link);
            }
            for (const link of skillLinks) {
              if (path.dirname(link) === target.skillsDir) nextSkillLinks.add(link);
            }
          }),
        ),
      );
    }

    // Only links that still point here. Those to the org's skills are for CabriCodeOrgSkillLinks.
    for (const stale of previousState.instructionLinks) {
      if (nextInstructionLinks.has(stale)) continue;
      const target = yield* readLinkIfSymlink(stale).pipe(
        Effect.mapError(mapFsError("pruneInstruction", stale)),
      );
      if (target !== null && isInside(stale, target, [harnessDir])) {
        if (!dryRun) {
          yield* fs.remove(stale).pipe(Effect.mapError(mapFsError("pruneInstruction", stale)));
        }
        removed.push(stale);
      }
    }
    for (const stale of previousState.skillLinks) {
      if (nextSkillLinks.has(stale)) continue;
      const target = yield* readLinkIfSymlink(stale).pipe(
        Effect.mapError(mapFsError("pruneSkill", stale)),
      );
      if (target !== null && isInside(stale, target, [harnessDir])) {
        if (!dryRun) {
          yield* fs.remove(stale).pipe(Effect.mapError(mapFsError("pruneSkill", stale)));
        }
        removed.push(stale);
      }
    }

    // Prune MCP entries from previously managed files belonging to deselected harnesses.
    const touchedMcpPaths = new Set(
      selectedTargets.flatMap((target) => target.mcpFiles.map((file) => file.path)),
    );
    for (const [prevPath, prevNames] of Object.entries(previousState.mcpServers)) {
      if (touchedMcpPaths.has(prevPath) || prevNames.length === 0) continue;
      nextMcpServers[prevPath] = prevNames;
    }

    yield* writeState({
      version: 1,
      instructionLinks: [...nextInstructionLinks].toSorted(),
      skillLinks: [...nextSkillLinks].toSorted(),
      mcpServers: nextMcpServers,
    });

    return {
      harnessDir,
      harnesses: selectedTargets.map((target) => target.id),
      linked: linked.toSorted(),
      updated: updated.toSorted(),
      removed: removed.toSorted(),
      skipped: skipped.toSorted(),
      warnings,
      dryRun,
    };
  });

  const linkProject = Effect.fn("CabriCodeHarnessSync.linkProject")(function* (
    options: HarnessProjectLinkOptions,
  ) {
    const projectDir = path.resolve(options.projectDir);
    const dryRun = options.dryRun === true;
    const force = options.force === true;
    const linked: Array<string> = [];
    const skipped: Array<string> = [];
    const warnings: Array<string> = [];
    const managedRelPaths: Array<string> = [];

    const cabriDir = path.join(projectDir, ".cabricode");
    const cabriAgents = path.join(cabriDir, "AGENTS.md");
    const rootAgents = path.join(projectDir, "AGENTS.md");

    const sourceAgentsPath =
      (yield* statType(cabriAgents).pipe(
        Effect.mapError(mapFsError("linkProject", cabriAgents)),
      )) === "File"
        ? cabriAgents
        : (yield* statType(rootAgents).pipe(
              Effect.mapError(mapFsError("linkProject", rootAgents)),
            )) === "File"
          ? rootAgents
          : null;

    if (sourceAgentsPath !== null) {
      const targetNames =
        sourceAgentsPath === cabriAgents
          ? ["AGENTS.md", "CLAUDE.md", "GEMINI.md"]
          : ["CLAUDE.md", "GEMINI.md"];
      for (const name of targetNames) {
        const linkPath = path.join(projectDir, name);
        const relTarget = path.relative(path.dirname(linkPath), sourceAgentsPath);
        const result = yield* ensureSymlink({
          target: relTarget,
          linkPath,
          ownedRoots: [cabriDir],
          force,
          dryRun,
        }).pipe(Effect.mapError(mapFsError("linkProject", linkPath)));
        if (result.outcome === "linked") {
          linked.push(linkPath);
          managedRelPaths.push(name);
        } else if (result.outcome === "unchanged") {
          managedRelPaths.push(name);
        } else {
          skipped.push(linkPath);
          warnings.push(result.warning);
        }
      }
    } else {
      warnings.push(
        `No .cabricode/AGENTS.md or AGENTS.md found in ${projectDir}; skipping instruction links.`,
      );
    }

    const cabriMcp = path.join(cabriDir, "mcp.json");
    if (
      (yield* statType(cabriMcp).pipe(Effect.mapError(mapFsError("linkProject", cabriMcp)))) ===
      "File"
    ) {
      const linkPath = path.join(projectDir, ".mcp.json");
      const result = yield* ensureSymlink({
        target: path.relative(projectDir, cabriMcp),
        linkPath,
        ownedRoots: [cabriDir],
        force,
        dryRun,
      }).pipe(Effect.mapError(mapFsError("linkProject", linkPath)));
      if (result.outcome === "linked") {
        linked.push(linkPath);
        managedRelPaths.push(".mcp.json");
      } else if (result.outcome === "unchanged") {
        managedRelPaths.push(".mcp.json");
      } else {
        skipped.push(linkPath);
        warnings.push(result.warning);
      }
    }

    const cabriSkillsDir = path.join(cabriDir, "skills");
    if (
      (yield* statType(cabriSkillsDir).pipe(
        Effect.mapError(mapFsError("linkProject", cabriSkillsDir)),
      )) === "Directory"
    ) {
      const entries = yield* fs
        .readDirectory(cabriSkillsDir)
        .pipe(Effect.mapError(mapFsError("linkProject", cabriSkillsDir)));
      const skillTargets = [
        path.join(".claude", "skills"),
        path.join(".codex", "skills"),
        path.join(".gemini", "skills"),
        path.join(".agents", "skills"),
      ];
      for (const slug of entries.toSorted()) {
        if (!SAFE_SLUG.test(slug)) continue;
        const skillPath = path.join(cabriSkillsDir, slug);
        if (
          (yield* lstatType(skillPath).pipe(
            Effect.mapError(mapFsError("linkProject", skillPath)),
          )) !== "Directory"
        ) {
          continue;
        }
        for (const relDir of skillTargets) {
          const linkPath = path.join(projectDir, relDir, slug);
          const relTarget = path.relative(path.dirname(linkPath), skillPath);
          const result = yield* ensureSymlink({
            target: relTarget,
            linkPath,
            ownedRoots: [cabriDir],
            force,
            dryRun,
          }).pipe(Effect.mapError(mapFsError("linkProject", linkPath)));
          const relLink = path.join(relDir, slug).replaceAll("\\", "/");
          if (result.outcome === "linked") {
            linked.push(linkPath);
            managedRelPaths.push(relLink);
          } else if (result.outcome === "unchanged") {
            managedRelPaths.push(relLink);
          } else {
            skipped.push(linkPath);
            warnings.push(result.warning);
          }
        }
      }
    }

    let gitExcludeUpdated = false;
    const gitExcludePath = path.join(projectDir, ".git", "info", "exclude");
    if (
      options.gitExclude !== false &&
      managedRelPaths.length > 0 &&
      (yield* statType(path.dirname(gitExcludePath)).pipe(
        Effect.mapError(mapFsError("linkProject", gitExcludePath)),
      )) === "Directory"
    ) {
      const existing =
        (yield* readFileIfExists(gitExcludePath).pipe(
          Effect.mapError(mapFsError("linkProject", gitExcludePath)),
        )) ?? "";
      const block = [
        GIT_EXCLUDE_START,
        ...[...new Set(managedRelPaths)].toSorted(),
        GIT_EXCLUDE_END,
      ].join("\n");
      const blockPattern = new RegExp(`${GIT_EXCLUDE_START}[\\s\\S]*?${GIT_EXCLUDE_END}`, "u");
      const nextContent = blockPattern.test(existing)
        ? existing.replace(blockPattern, block)
        : `${existing.trimEnd()}${existing.trimEnd().length > 0 ? "\n\n" : ""}${block}\n`;
      if (nextContent !== existing) {
        if (!dryRun) {
          yield* writeAtomically(gitExcludePath, nextContent).pipe(
            Effect.mapError(mapFsError("linkProject", gitExcludePath)),
          );
        }
        gitExcludeUpdated = true;
      }
    }

    return {
      projectDir,
      sourceAgentsPath,
      linked: linked.toSorted(),
      skipped: skipped.toSorted(),
      warnings,
      gitExcludeUpdated,
      dryRun,
    };
  });

  const status = Effect.fn("CabriCodeHarnessSync.status")(function* (options: HarnessSyncOptions) {
    const harnessDir = path.join(options.baseDir, "harness");
    const home = options.homeDir ?? defaultHome;
    const env = options.env ?? defaultEnv;
    const initialized =
      (yield* statType(harnessDir).pipe(Effect.mapError(mapFsError("status", harnessDir)))) ===
      "Directory";
    const agentsSource = path.join(harnessDir, "AGENTS.md");
    const hasAgentsMd =
      (yield* statType(agentsSource).pipe(Effect.mapError(mapFsError("status", agentsSource)))) ===
      "File";
    const mcpSource = path.join(harnessDir, "mcp.json");
    const mcpText = yield* readFileIfExists(mcpSource).pipe(
      Effect.mapError(mapFsError("status", mcpSource)),
    );
    const decodedMcp = mcpText !== null ? decodeCanonicalMcpFile(mcpText) : Option.none();
    const canonicalMcpCount = Option.isSome(decodedMcp)
      ? Object.keys(decodedMcp.value.mcpServers).length
      : 0;

    const skills = yield* collectSkillDirs(
      harnessDir,
      options.stateDir === undefined ? null : path.join(options.stateDir, "org-skills"),
    ).pipe(Effect.mapError(mapFsError("status", harnessDir)));

    const stateText = yield* readFileIfExists(path.join(harnessDir, "state.json")).pipe(
      Effect.mapError(mapFsError("status", harnessDir)),
    );
    const state =
      stateText !== null
        ? (Option.getOrUndefined(decodeHarnessState(stateText)) ?? EMPTY_STATE)
        : EMPTY_STATE;
    const managedSkillSet = new Set(state.skillLinks);

    const allTargets = resolveHarnessTargets(path, home, env);
    const harnesses: Array<HarnessTargetStatus> = [];

    for (const target of allTargets) {
      const detected =
        (yield* statType(target.detectDir).pipe(
          Effect.mapError(mapFsError("status", target.detectDir)),
        )) === "Directory";
      const instructionLinks: Array<HarnessTargetStatus["instructionLinks"][number]> = [];
      for (const linkPath of target.instructionLinks) {
        const type = yield* lstatType(linkPath).pipe(
          Effect.mapError(mapFsError("status", linkPath)),
        );
        if (type === null) {
          instructionLinks.push({ path: linkPath, state: "missing" });
        } else if (type !== "SymbolicLink") {
          instructionLinks.push({ path: linkPath, state: "conflict" });
        } else {
          const linkTarget = yield* fs.readLink(linkPath).pipe(Effect.orElseSucceed(() => ""));
          const resolved = path.resolve(path.dirname(linkPath), linkTarget);
          const targetExists =
            (yield* statType(linkPath).pipe(Effect.orElseSucceed(() => null))) !== null;
          instructionLinks.push({
            path: linkPath,
            state: !targetExists
              ? "broken"
              : resolved === path.resolve(agentsSource)
                ? "linked"
                : "conflict",
          });
        }
      }

      const managedSkillLinks =
        target.skillsDir === null
          ? 0
          : [...managedSkillSet].filter((entry) =>
              entry.startsWith(`${target.skillsDir}${path.sep}`),
            ).length;

      const mcpFiles: Array<HarnessTargetStatus["mcpFiles"][number]> = [];
      for (const mcpTarget of target.mcpFiles) {
        const exists =
          (yield* statType(mcpTarget.path).pipe(
            Effect.mapError(mapFsError("status", mcpTarget.path)),
          )) === "File";
        if (mcpTarget.onlyIfParentExists && !exists) continue;
        mcpFiles.push({
          path: mcpTarget.path,
          exists,
          managedServers: state.mcpServers[mcpTarget.path] ?? [],
        });
      }

      harnesses.push({
        id: target.id,
        detected,
        instructionLinks,
        skillsDir: target.skillsDir,
        managedSkillLinks,
        mcpFiles,
      });
    }

    return {
      harnessDir,
      initialized,
      hasAgentsMd,
      hasMcpJson: mcpText !== null,
      localSkillCount: skills.size,
      canonicalMcpCount,
      harnesses,
      warnings: state.warnings ?? [],
    };
  });

  return CabriCodeHarnessSync.of({ init, sync, linkProject, status });
});

export const layer = Layer.effect(CabriCodeHarnessSync, make);

/** Background sync while the server is running, active whenever `<baseDir>/harness` exists. */
export const backgroundLayer = Layer.effectDiscard(
  Effect.gen(function* () {
    const { baseDir, stateDir } = yield* ServerConfig.ServerConfig;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const harnessSync = yield* CabriCodeHarnessSync;
    const harnessDir = path.join(baseDir, "harness");
    const configPath = path.join(harnessDir, "config.json");

    let logged = "";
    const tick = Effect.fnUntraced(function* () {
      const exists = yield* fs.exists(harnessDir).pipe(Effect.orElseSucceed(() => false));
      if (!exists) return;
      const configText = yield* fs
        .readFileString(configPath)
        .pipe(Effect.orElseSucceed(() => null));
      const parsed =
        configText !== null ? Option.getOrUndefined(decodeHarnessConfig(configText)) : undefined;
      if (parsed?.enabled === false) return;
      const { warnings } = yield* harnessSync.sync({ baseDir, stateDir });
      // The same ones come back every minute.
      const found = warnings.join("\n");
      if (found !== logged && found !== "") {
        yield* Effect.logWarning("The harness sync left something out", { warnings });
      }
      logged = found;
    });

    yield* Effect.forkScoped(
      Effect.gen(function* () {
        while (true) {
          yield* tick().pipe(
            Effect.catch((cause) =>
              Effect.logWarning("Could not sync unified harness configuration", { cause }),
            ),
          );
          yield* Effect.sleep(SYNC_INTERVAL);
        }
      }),
    );
  }),
).pipe(Layer.provide(layer));
