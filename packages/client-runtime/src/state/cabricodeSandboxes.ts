/** The sandboxes a member launches in the CabriCode cloud from what their organization approved. */
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  type CabriCodeAccountProviderCredential,
  type CabriCodeOrgId,
  type CabriCodeSandbox,
  CabriCodeSandboxLaunchInput,
  type CabriCodeSandboxStatus,
  type CabriCodeSandboxTemplateSummary,
  CabriCodeValidationError,
} from "@t3tools/contracts/cabricodeCloud";
import * as Effect from "effect/Effect";
import type * as HttpClient from "effect/http/HttpClient";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as Schema from "effect/Schema";
import { type M, type Msg, msg } from "gt-i18n";

import { type ManagedRelaySession, managedRelaySessionAtom } from "../relay/managedRelayState.ts";
import { makeCloudClient, signedInTarget } from "./cabricodeCloudClient.ts";
import { createRuntimeCommand } from "./runtime.ts";

/** A provisioner takes from seconds to minutes. Only while someone looks at the list. */
const REFRESH_MS = 10_000;

interface SandboxTarget {
  readonly orgId: CabriCodeOrgId;
  readonly instanceId: string;
}

export function createSandboxAtoms<R, E>(
  runtime: Atom.AtomRuntime<HttpClient.HttpClient | R, E>,
  options: { readonly label: string; readonly relayUrl: () => string },
) {
  const { label, relayUrl } = options;
  const clientFor = Effect.fnUntraced(function* (session: ManagedRelaySession | null) {
    const target = yield* signedInTarget(relayUrl(), session);
    return (yield* makeCloudClient(target.relayUrl, target.sessionJwt)).sandboxesClient;
  });

  const templatesAtom = Atom.family((orgId: CabriCodeOrgId) =>
    runtime
      .atom((get) =>
        clientFor(get(managedRelaySessionAtom)).pipe(
          Effect.flatMap((client) => client.listTemplates({ params: { orgId } })),
          Effect.map(({ templates }) => templates),
        ),
      )
      .pipe(Atom.withLabel(`${label}:sandbox-templates:${orgId}`)),
  );

  /** The signed-in person's own, active ones first. */
  const sandboxesAtom = Atom.family((orgId: CabriCodeOrgId) =>
    runtime
      .atom((get) =>
        clientFor(get(managedRelaySessionAtom)).pipe(
          Effect.flatMap((client) => client.list({ params: { orgId }, query: {} })),
          Effect.map(({ sandboxes }) => sandboxes),
        ),
      )
      .pipe(Atom.withRefresh(REFRESH_MS), Atom.withLabel(`${label}:sandboxes:${orgId}`)),
  );

  /** Also after a refusal, which often means that the list on screen is out of date. */
  const refreshed =
    (registry: AtomRegistry.AtomRegistry, orgId: CabriCodeOrgId) =>
    <A, F, S>(effect: Effect.Effect<A, F, S>) =>
      Effect.ensuring(
        effect,
        Effect.sync(() => registry.refresh(sandboxesAtom(orgId))),
      );

  /** Answers once the provisioner has. What it refuses comes back as a sandbox that failed. */
  const launch = createRuntimeCommand(runtime, {
    label: `${label}:launch-sandbox`,
    execute: (
      input: { readonly orgId: CabriCodeOrgId; readonly sandbox: CabriCodeSandboxLaunchInput },
      registry,
    ) =>
      clientFor(registry.get(managedRelaySessionAtom)).pipe(
        Effect.flatMap((client) =>
          client.launch({ params: { orgId: input.orgId }, payload: input.sandbox }),
        ),
        refreshed(registry, input.orgId),
      ),
  });

  /** Starts the idle timeout over. */
  const extend = createRuntimeCommand(runtime, {
    label: `${label}:extend-sandbox`,
    execute: (params: SandboxTarget, registry) =>
      clientFor(registry.get(managedRelaySessionAtom)).pipe(
        Effect.flatMap((client) => client.heartbeat({ params })),
        refreshed(registry, params.orgId),
      ),
  });

  const stop = createRuntimeCommand(runtime, {
    label: `${label}:stop-sandbox`,
    execute: (params: SandboxTarget, registry) =>
      clientFor(registry.get(managedRelaySessionAtom)).pipe(
        Effect.flatMap((client) => client.stop({ params })),
        refreshed(registry, params.orgId),
      ),
  });

  return { templatesAtom, sandboxesAtom, launch, extend, stop };
}

/** It can be extended and stopped. One that is `stopping` can be neither. */
export const isLiveSandbox = ({ status }: Pick<CabriCodeSandbox, "status">) =>
  status === "provisioning" || status === "running";
/** Not once its lifetime ends before it could be idle for too long. */
export const canExtendSandbox = (
  sandbox: Pick<CabriCodeSandbox, "status" | "idleExpiresAt" | "maxExpiresAt">,
) => isLiveSandbox(sandbox) && sandbox.idleExpiresAt !== sandbox.maxExpiresAt;
export const hasSandboxEnded = ({ status }: Pick<CabriCodeSandbox, "status">) =>
  status === "stopped" || status === "failed";

/** Enough to see why a launch failed. The dashboard has the rest. */
const ENDED_SHOWN = 3;

/** The ones that still run, then the last few that ended. */
export const listedSandboxes = (sandboxes: ReadonlyArray<CabriCodeSandbox>) => [
  ...sandboxes.filter((sandbox) => !hasSandboxEnded(sandbox)),
  ...sandboxes.filter(hasSandboxEnded).slice(0, ENDED_SHOWN),
];

export const SANDBOX_STATUS_LABELS: Record<CabriCodeSandboxStatus, string | Msg> = {
  provisioning: msg({ context: "state of a cloud sandbox" })`Starting`,
  running: msg({ context: "state of a cloud sandbox" })`Running`,
  stopping: msg({ context: "state of a cloud sandbox" })`Stopping`,
  stopped: msg({ context: "state of a cloud sandbox" })`Stopped`,
  failed: msg({ context: "state of a cloud sandbox" })`Failed`,
};

/** The names of the caller's saved keys that a launch would hand over, or null if unknown. */
export const sandboxProviderKeys = (
  template: Pick<CabriCodeSandboxTemplateSummary, "config">,
  credentials: ReadonlyArray<Pick<CabriCodeAccountProviderCredential, "envVarName">> | null,
): ReadonlyArray<string> | null =>
  template.config.injectRequesterCredentials === false
    ? []
    : (credentials?.map(({ envVarName }) => envVarName) ?? null);

/** Who gets which keys. Null when there are none, so that there is nothing to choose. */
export const sandboxProviderKeysNotice = (
  keys: ReadonlyArray<string> | null,
  m: M,
): string | null =>
  keys === null
    ? m(
        msg(
          "Any AI provider keys you saved go to the service of your organization that creates the sandbox, and into the sandbox.",
        ),
      )
    : keys.length === 0
      ? null
      : m(
          msg`${{ keys: keys.join(", ") }} from your account go to the service of your organization that creates the sandbox, and into the sandbox.`,
        );

/** Whether someone can keep their keys back. An older cloud would take the wish and send them. */
export const canWithholdSandboxKeys = (
  { canWithholdKeys }: Pick<CabriCodeSandboxTemplateSummary, "canWithholdKeys">,
  keys: ReadonlyArray<string> | null,
) => canWithholdKeys === true && keys?.length !== 0;

/** What else the template does to a sandbox that whoever launches one would want to know. */
export const sandboxTemplateNotices = (
  { config }: Pick<CabriCodeSandboxTemplateSummary, "config">,
  m: M,
): ReadonlyArray<string> => [
  ...(config.injectOrganizationSecrets === true
    ? [m(msg("It also gets the secrets that your organization shares with sandboxes."))]
    : []),
  ...(config.allowedDomains === undefined
    ? []
    : [
        m(
          msg`Your organization limits what it can reach to: ${{ domains: config.allowedDomains.join(", ") }}.`,
        ),
      ]),
];

/** The machine to connect to. Null until the sandbox has linked itself, and once it has ended. */
export const sandboxEnvironmentId = ({
  environmentId,
  linked,
  status,
}: Pick<CabriCodeSandbox, "environmentId" | "linked" | "status">): EnvironmentId | null =>
  linked && status === "running" && environmentId !== null
    ? EnvironmentId.make(environmentId)
    : null;

/** Why it failed, or how its repository is not as asked for. */
export function sandboxProblem(
  {
    branch,
    errorMessage,
    repoProblem,
    status,
  }: Pick<CabriCodeSandbox, "branch" | "errorMessage" | "repoProblem" | "status">,
  m: M,
): string | null {
  if (errorMessage !== null || status !== "running") return errorMessage;
  switch (repoProblem) {
    case null:
      return null;
    case "not_cloned":
      return m(
        msg(
          "The repository could not be cloned. If it is private, the sandbox needs a GIT_TOKEN: save one with your AI provider keys, or ask an administrator.",
        ),
      );
    case "branch_missing":
      return m(
        msg`The repository has no branch “${{ branch: branch ?? "" }}”, so the sandbox is on another one.`,
      );
    case "kept":
      return m(
        msg(
          "The repository is as your last sandbox left it, because it has uncommitted changes or could not be updated.",
        ),
      );
  }
}

/** What a list says about a sandbox under its name. */
export function sandboxFacts(
  sandbox: CabriCodeSandbox,
  formatDate: (date: string) => string,
  m: M,
): string {
  const { branch, idleExpiresAt, networkLimits, repoUrl, stoppedAt } = sandbox;
  const date = formatDate(stoppedAt ?? idleExpiresAt);
  const running = sandbox.status === "running";
  return [
    sandbox.templateName,
    repoUrl && repoUrl.replace("https://", "") + (branch ? `#${branch}` : ""),
    running && !sandbox.linked ? m(msg("Not linked to your account yet")) : null,
    running && networkLimits === "enforced" ? m(msg("Limited network")) : null,
    running && networkLimits === "requested" ? m(msg("Network limits not confirmed")) : null,
    stoppedAt !== null
      ? m(msg`Ended ${{ date }}`)
      : !isLiveSandbox(sandbox)
        ? null
        : canExtendSandbox(sandbox)
          ? m(msg`Stops ${{ date }} unless you extend it`)
          : m(msg`Stops ${{ date }}`),
  ]
    .filter(Boolean)
    .join(" · ");
}

export interface SandboxDraft {
  readonly templateId: string;
  readonly label: string;
  readonly repoUrl: string;
  readonly branch: string;
  readonly withProviderKeys: boolean;
}

const isSandboxBranch = Schema.is(CabriCodeSandboxLaunchInput.fields.branch);
const isSandboxName = Schema.is(CabriCodeSandboxLaunchInput.fields.label);

/** The draft as the cloud takes it. Throws what is wrong with it, in the person's language. */
export function readSandboxDraft(draft: SandboxDraft, m: M): CabriCodeSandboxLaunchInput {
  const label = draft.label.trim();
  const repoUrl = draft.repoUrl.trim();
  const branch = draft.branch.trim();
  const problem = !isSandboxName(label)
    ? msg("Enter a name of at most 120 characters.")
    : repoUrl !== "" && !/^https:\/\/[^\s/]+\/\S+$/.test(repoUrl)
      ? msg("Enter an https:// address, such as https://github.com/acme/web.")
      : branch !== "" && !isSandboxBranch(branch)
        ? msg("A branch name, without spaces or a leading dash")
        : null;
  if (problem !== null) throw new CabriCodeValidationError({ detail: m(problem) });
  return {
    templateId: draft.templateId,
    label,
    ...(repoUrl === "" ? {} : { repoUrl }),
    ...(branch === "" ? {} : { branch }),
    ...(draft.withProviderKeys ? {} : { withoutProviderKeys: true }),
  };
}
