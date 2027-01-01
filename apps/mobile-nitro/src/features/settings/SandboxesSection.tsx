import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import {
  canExtendSandbox,
  canWithholdSandboxKeys,
  isLiveSandbox,
  listedSandboxes,
  readSandboxDraft,
  sandboxEnvironmentId,
  sandboxFacts,
  sandboxProblem,
  sandboxProviderKeys,
  sandboxProviderKeysNotice,
  SANDBOX_STATUS_LABELS,
  sandboxTemplateNotices,
} from "@t3tools/client-runtime/state/cabricodeSandboxes";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  type CabriCodeAccountProviderCredential,
  type CabriCodeOrgId,
  type CabriCodeSandbox,
  type CabriCodeSandboxTemplateSummary,
  CabriCodeValidationError,
} from "@t3tools/contracts/cabricodeCloud";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg } from "gt-i18n";

import { cabricodeSandboxes } from "../../cloud/cabricodeSandboxes.ts";
import { m as mNow, useMessages } from "../../i18n/messages.ts";
import {
  cabricodeAccount,
  cloudAccountAtom,
  connectRelayEnvironment,
  runAccountCommand,
} from "../../state/cloud.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { useTheme } from "../../ui/theme.ts";
import { chooseOption, confirmAlert, prompt, showAlert } from "../../ui/uikit.ts";
import { useAccountRequest } from "./useAccountRequest.ts";

interface SandboxesSectionProps {
  readonly onOpenEnvironment: (environmentId: EnvironmentId) => void;
}

/** The sandboxes of the active organization. Nothing while it offers none and none is listed. */
export function SandboxesSection(props: SandboxesSectionProps) {
  return useAtomValue(cloudAccountAtom) === null ? null : <ActiveOrgSandboxes {...props} />;
}

function ActiveOrgSandboxes(props: SandboxesSectionProps) {
  const state = Option.getOrNull(AsyncResult.value(useAtomValue(cabricodeAccount.activeOrgAtom)));
  const org = state?.organizations.find(({ id }) => id === state.activeOrganizationId);
  return org === undefined || org.suspendedAt !== null ? null : (
    <OrgSandboxes key={org.id} orgId={org.id} canLaunch={org.role !== "viewer"} {...props} />
  );
}

/** Asks for one thing after the other. Resolves without launching once one is cancelled. */
async function launch(
  orgId: CabriCodeOrgId,
  templates: ReadonlyArray<CabriCodeSandboxTemplateSummary>,
  credentials: ReadonlyArray<CabriCodeAccountProviderCredential> | null,
): Promise<void> {
  const title = mNow(msg("New sandbox"));
  const template =
    templates.length === 1
      ? templates[0]
      : templates[
          await chooseOption(
            mNow(msg("Template")),
            templates.map(({ name }) => ({ title: name, selected: false })),
          )
        ];
  if (template === undefined) return;
  const ask = (message: string, placeholder: string) =>
    prompt({
      title,
      message,
      placeholder,
      initialValue: "",
      confirmText: mNow(msg("Continue")),
    });
  const label = await ask(
    mNow(msg({ context: "what a sandbox is called" })`Name`),
    mNow(msg("What it is for")),
  );
  if (!label?.trim()) return;
  const repoUrl = await ask(mNow(msg("Repository URL (optional)")), "https://github.com/acme/web");
  if (repoUrl === undefined) return;
  const branch = repoUrl.trim() === "" ? "" : await ask(mNow(msg("Branch (optional)")), "main");
  if (branch === undefined) return;
  const draft = { templateId: template.id, label, repoUrl, branch, withProviderKeys: true };
  // Before the last question, which is about what it gets.
  readSandboxDraft(draft, mNow);

  const keys = sandboxProviderKeys(template, credentials);
  const keysNotice = sandboxProviderKeysNotice(keys, mNow);
  const canWithhold = canWithholdSandboxKeys(template, keys);
  const notices = [
    ...(keysNotice === null ? [] : [keysNotice]),
    ...sandboxTemplateNotices(template, mNow),
  ];
  let withProviderKeys = true;
  if (notices.length > 0) {
    const choice = await showAlert(title, notices.join("\n\n"), [
      { title: mNow(msg("Launch sandbox")) },
      ...(canWithhold ? [{ title: mNow(msg("Launch without my keys")) }] : []),
      { title: mNow(msg("Cancel")), style: "cancel" },
    ]);
    if (choice !== 0 && !(canWithhold && choice === 1)) return;
    withProviderKeys = choice === 0;
  }
  const launched = await runAccountCommand(cabricodeSandboxes.launch, {
    orgId,
    sandbox: readSandboxDraft({ ...draft, withProviderKeys }, mNow),
  });
  if (launched.status === "failed") {
    throw new CabriCodeValidationError({
      detail: launched.errorMessage ?? mNow(SANDBOX_STATUS_LABELS.failed),
    });
  }
}

function OrgSandboxes({
  orgId,
  canLaunch,
  onOpenEnvironment,
}: SandboxesSectionProps & { readonly orgId: CabriCodeOrgId; readonly canLaunch: boolean }) {
  const m = useMessages();
  const { pending, run } = useAccountRequest();
  const templatesAtom = cabricodeSandboxes.templatesAtom(orgId);
  const sandboxesAtom = cabricodeSandboxes.sandboxesAtom(orgId);
  const templates = useAtomValue(templatesAtom);
  const sandboxes = useAtomValue(sandboxesAtom);
  const credentials = useAtomValue(cabricodeAccount.providerCredentialsAtom);
  const reloadTemplates = useAtomRefresh(templatesAtom);
  const reloadSandboxes = useAtomRefresh(sandboxesAtom);
  const choices = Option.getOrNull(AsyncResult.value(templates)) ?? [];
  const rows = listedSandboxes(Option.getOrNull(AsyncResult.value(sandboxes)) ?? []);
  const failed =
    (AsyncResult.isFailure(templates) && !templates.waiting) ||
    (AsyncResult.isFailure(sandboxes) && !sandboxes.waiting);
  if (choices.length === 0 && rows.length === 0 && !failed) return null;
  return (
    <GroupedSection
      separated
      title={m(msg("Cloud sandboxes"))}
      footer={m(
        msg(
          "Short-lived machines from the templates your organization approved. They stop when they are idle for too long.",
        ),
      )}
    >
      {rows.map((sandbox) => (
        <SandboxRow key={sandbox.id} sandbox={sandbox} onOpenEnvironment={onOpenEnvironment} />
      ))}
      {canLaunch && choices.length > 0 ? (
        <GroupedRow
          key="new"
          icon="plus"
          title={pending ? m(msg("Launching…")) : m(msg("New sandbox"))}
          disabled={pending}
          onPress={() =>
            void run(mNow(msg("Could not launch the sandbox")), () =>
              launch(orgId, choices, Option.getOrNull(AsyncResult.value(credentials))),
            )
          }
        />
      ) : null}
      {failed ? (
        <GroupedRow
          key="failed"
          title={m(msg("Try again"))}
          subtitle={m(msg("Could not load cloud sandboxes"))}
          onPress={() => {
            reloadTemplates();
            reloadSandboxes();
          }}
        />
      ) : null}
    </GroupedSection>
  );
}

const sandboxTime = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });

function SandboxRow({
  sandbox,
  onOpenEnvironment,
}: SandboxesSectionProps & { readonly sandbox: CabriCodeSandbox }) {
  const theme = useTheme();
  const m = useMessages();
  const { pending, run } = useAccountRequest();
  const { label, orgId, status } = sandbox;
  const target = { orgId, instanceId: sandbox.id };
  const live = isLiveSandbox(sandbox);

  const actions = [
    {
      title: m(msg({ context: "verb, connect to a cloud sandbox" })`Open`),
      offered: () => sandboxEnvironmentId(sandbox) !== null,
      perform: () =>
        run(mNow(msg("Could not connect")), async () => {
          const environmentId = sandboxEnvironmentId(sandbox);
          if (environmentId === null) return;
          await connectRelayEnvironment(environmentId, label);
          onOpenEnvironment(environmentId);
        }),
    },
    {
      title: m(msg({ context: "verb, let a cloud sandbox run for longer" })`Extend`),
      offered: () => canExtendSandbox(sandbox),
      perform: () =>
        run(mNow(msg("Could not extend the sandbox")), () =>
          runAccountCommand(cabricodeSandboxes.extend, target),
        ),
    },
    {
      title: m(msg({ context: "verb, end a cloud sandbox" })`Stop`),
      offered: () => true,
      perform: () =>
        run(mNow(msg("Could not stop the sandbox")), async () => {
          const confirmed = await confirmAlert({
            title: mNow(msg`Stop “${{ label }}”?`),
            message: mNow(msg("Whatever was not pushed from it is lost.")),
            confirmTitle: mNow(msg({ context: "verb, end a cloud sandbox" })`Stop`),
            destructive: true,
          });
          if (confirmed) await runAccountCommand(cabricodeSandboxes.stop, target);
        }),
    },
  ].filter(({ offered }) => offered());
  const choose = async () => {
    const choice = await chooseOption(
      label,
      actions.map(({ title }) => ({ title, selected: false })),
    );
    await actions[choice]?.perform();
  };

  return (
    <GroupedRow
      title={label}
      subtitle={[
        sandboxProblem(sandbox, m),
        sandboxFacts(sandbox, (date) => sandboxTime.format(new Date(date)), m),
      ]
        .filter(Boolean)
        .join("\n")}
      subtitleLines={0}
      detail={m(SANDBOX_STATUS_LABELS[status])}
      detailColor={
        status === "running" ? theme.done : status === "failed" ? theme.danger : theme.muted
      }
      {...(live ? { chevron: true, disabled: pending, onPress: () => void choose() } : {})}
    />
  );
}
