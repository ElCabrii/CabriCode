import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { managedRelaySessionAtom } from "@t3tools/client-runtime/relay";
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
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  CabriCodeOrgId,
  CabriCodeSandbox,
  CabriCodeSandboxTemplateSummary,
} from "@t3tools/contracts/cabricodeCloud";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { ErrorBanner } from "../../components/ui/ErrorBanner";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListChoiceRow } from "../../components/ui/ListChoiceRow";
import { ListInputRow } from "../../components/ui/ListInputRow";
import { ListRowLayout } from "../../components/ui/ListRowLayout";
import { ListSection } from "../../components/ui/ListSection";
import { ListToggleRow } from "../../components/ui/ListToggleRow";
import { useFormattingLocale } from "../../i18n/formattingLocale";
import { useConnectionController } from "../connection/useConnectionController";
import { cabricodeAccount, runAccountCommand, useRequest } from "./cabricodeAccount";
import { cabricodeSandboxes } from "./cabricodeSandboxes";

interface SandboxesSectionProps {
  readonly onOpenEnvironment: (environmentId: EnvironmentId) => void;
}

/** The sandboxes of the active organization. Nothing while it offers none and none is listed. */
export function SandboxesSection(props: SandboxesSectionProps) {
  return useAtomValue(managedRelaySessionAtom) === null ? null : <ActiveOrgSandboxes {...props} />;
}

function ActiveOrgSandboxes(props: SandboxesSectionProps) {
  const state = Option.getOrNull(AsyncResult.value(useAtomValue(cabricodeAccount.activeOrgAtom)));
  const org = state?.organizations.find(({ id }) => id === state.activeOrganizationId);
  return org === undefined || org.suspendedAt !== null ? null : (
    <OrgSandboxes key={org.id} orgId={org.id} canLaunch={org.role !== "viewer"} {...props} />
  );
}

function OrgSandboxes({
  orgId,
  canLaunch,
  onOpenEnvironment,
}: SandboxesSectionProps & { readonly orgId: CabriCodeOrgId; readonly canLaunch: boolean }) {
  const gt = useGT();
  const templatesAtom = cabricodeSandboxes.templatesAtom(orgId);
  const sandboxesAtom = cabricodeSandboxes.sandboxesAtom(orgId);
  const templates = useAtomValue(templatesAtom);
  const sandboxes = useAtomValue(sandboxesAtom);
  const reloadTemplates = useAtomRefresh(templatesAtom);
  const reloadSandboxes = useAtomRefresh(sandboxesAtom);
  const [launching, setLaunching] = useState(false);
  const choices = Option.getOrNull(AsyncResult.value(templates)) ?? [];
  const rows = listedSandboxes(Option.getOrNull(AsyncResult.value(sandboxes)) ?? []);
  const failed =
    (AsyncResult.isFailure(templates) && !templates.waiting) ||
    (AsyncResult.isFailure(sandboxes) && !sandboxes.waiting);

  if (launching && choices.length > 0) {
    return <LaunchForm orgId={orgId} templates={choices} onClose={() => setLaunching(false)} />;
  }
  if (choices.length === 0 && rows.length === 0 && !failed) return null;
  return (
    <ListSection
      title={gt`Cloud sandboxes`}
      footer={gt`Short-lived machines from the templates your organization approved. They stop when they are idle for too long.`}
      separated
    >
      {rows.map((sandbox) => (
        <SandboxRow key={sandbox.id} sandbox={sandbox} onOpenEnvironment={onOpenEnvironment} />
      ))}
      {canLaunch && choices.length > 0 ? (
        <ListActionRow icon="plus" label={gt`New sandbox`} onPress={() => setLaunching(true)} />
      ) : null}
      {failed ? (
        <ListActionRow
          icon="arrow.clockwise"
          label={gt`Try again`}
          description={gt`Could not load cloud sandboxes`}
          onPress={() => {
            reloadTemplates();
            reloadSandboxes();
          }}
        />
      ) : null}
    </ListSection>
  );
}

function SandboxRow({
  sandbox,
  onOpenEnvironment,
}: SandboxesSectionProps & { readonly sandbox: CabriCodeSandbox }) {
  const gt = useGT();
  const m = useMessages();
  const locale = useFormattingLocale();
  const { connectRelayEnvironment } = useConnectionController();
  const { pending, problem, run } = useRequest();
  const { label, orgId, status } = sandbox;
  const target = { orgId, instanceId: sandbox.id };
  const environmentId = sandboxEnvironmentId(sandbox);
  const format = new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" });
  const content = {
    label,
    detail: m(SANDBOX_STATUS_LABELS[status]),
    detailTone:
      status === "running"
        ? ("good" as const)
        : status === "failed"
          ? ("danger" as const)
          : ("muted" as const),
    description: sandboxFacts(sandbox, (date) => format.format(new Date(date)), m),
    problem: problem ?? sandboxProblem(sandbox, m) ?? undefined,
  };
  if (!isLiveSandbox(sandbox)) return <ListRowLayout {...content} />;

  const open = (id: EnvironmentId) =>
    run(async () => {
      const result = await connectRelayEnvironment({ environmentId: id, label });
      if (result._tag !== "Success") throw squashAtomCommandFailure(result);
      onOpenEnvironment(id);
    });
  const confirmStop = () =>
    void Dialog.confirm({
      title: gt`Stop “${{ label }}”?`,
      message: gt`Whatever was not pushed from it is lost.`,
      confirmText: gt({ context: "verb, end a cloud sandbox" })`Stop`,
      destructive: true,
      onConfirm: () => void run(() => runAccountCommand(cabricodeSandboxes.stop, target)),
    });
  const choose = () =>
    void Dialog.choose(label, [
      ...(environmentId === null
        ? []
        : [
            {
              text: gt({ context: "verb, connect to a cloud sandbox" })`Open`,
              onPress: () => void open(environmentId),
            },
          ]),
      ...(canExtendSandbox(sandbox)
        ? [
            {
              text: gt({ context: "verb, let a cloud sandbox run for longer" })`Extend`,
              onPress: () => void run(() => runAccountCommand(cabricodeSandboxes.extend, target)),
            },
          ]
        : []),
      {
        text: gt({ context: "verb, end a cloud sandbox" })`Stop`,
        style: "destructive",
        onPress: confirmStop,
      },
    ]);
  return <ListActionRow {...content} loading={pending} onPress={choose} />;
}

function LaunchForm(props: {
  readonly orgId: CabriCodeOrgId;
  readonly templates: ReadonlyArray<CabriCodeSandboxTemplateSummary>;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { orgId, templates, onClose } = props;
  const { pending, problem, run } = useRequest();
  const credentials = useAtomValue(cabricodeAccount.providerCredentialsAtom);
  const [templateId, setTemplateId] = useState<string | null>(null);
  const [draft, setDraft] = useState({
    label: "",
    repoUrl: "",
    branch: "",
    withProviderKeys: true,
  });
  const [refused, setRefused] = useState<string | null>(null);
  const template = templates.find(({ id }) => id === templateId) ?? templates[0];
  if (template === undefined) return null;
  const change = (part: Partial<typeof draft>) => setDraft((current) => ({ ...current, ...part }));
  const keys = sandboxProviderKeys(template, Option.getOrNull(AsyncResult.value(credentials)));
  const keysNotice = sandboxProviderKeysNotice(keys, m);
  const canWithhold = canWithholdSandboxKeys(template, keys);
  const notices = [
    ...(keysNotice === null || canWithhold ? [] : [keysNotice]),
    ...sandboxTemplateNotices(template, m),
  ];
  const launch = () => {
    setRefused(null);
    void run(async () => {
      const launched = await runAccountCommand(cabricodeSandboxes.launch, {
        orgId,
        sandbox: readSandboxDraft({ ...draft, templateId: template.id }, m),
      });
      // One that failed stays in the form, to try again.
      if (launched.status === "failed") {
        setRefused(launched.errorMessage ?? m(SANDBOX_STATUS_LABELS.failed));
      } else {
        onClose();
      }
    });
  };
  const wrong = problem ?? refused;

  return (
    <View className="gap-3">
      <ListSection title={gt`Template`} separated>
        {templates.map(({ id, name, description }) => (
          <ListChoiceRow
            key={id}
            label={name}
            description={description}
            selected={id === template.id}
            disabled={pending}
            onPress={() => setTemplateId(id)}
          />
        ))}
      </ListSection>
      <ListSection title={gt`New sandbox`} separated>
        <ListInputRow
          label={gt({ context: "what a sandbox is called" })`Name`}
          placeholder={gt`What it is for`}
          value={draft.label}
          onChangeText={(label) => change({ label })}
          disabled={pending}
          returnKeyType="done"
        />
        <ListInputRow
          accessibilityLabel={gt`Repository URL (optional)`}
          placeholder={gt`Repository URL (optional)`}
          keyboard="url"
          value={draft.repoUrl}
          onChangeText={(repoUrl) => change({ repoUrl })}
          disabled={pending}
          returnKeyType="done"
        />
        <ListInputRow
          accessibilityLabel={gt`Branch (optional)`}
          placeholder={gt`Branch (optional)`}
          keyboard="verbatim"
          value={draft.branch}
          onChangeText={(branch) => change({ branch })}
          disabled={pending}
          returnKeyType="done"
        />
        {keysNotice === null || !canWithhold ? null : (
          <ListToggleRow
            label={gt`Send my AI provider keys`}
            description={keysNotice}
            value={draft.withProviderKeys}
            disabled={pending}
            onValueChange={(withProviderKeys) => change({ withProviderKeys })}
          />
        )}
      </ListSection>
      {notices.map((notice) => (
        <Text key={notice} className="px-4 text-sm text-foreground-muted">
          {notice}
        </Text>
      ))}
      {wrong === null ? null : <ErrorBanner message={wrong} />}
      <Button
        label={gt`Launch sandbox`}
        tone="primary"
        fullWidth
        disabled={draft.label.trim() === ""}
        loading={pending}
        onPress={launch}
      />
      <Button label={gt`Cancel`} tone="text" fullWidth disabled={pending} onPress={onClose} />
    </View>
  );
}
