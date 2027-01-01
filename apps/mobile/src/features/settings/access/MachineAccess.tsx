import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { managedRelaySessionAtom } from "@t3tools/client-runtime/relay";
import { describeMachineGrant } from "@t3tools/client-runtime/state/cabricodeAccount";
import type {
  CabriCodeMachineAccess,
  CabriCodeMachineGrant,
} from "@t3tools/contracts/cabricodeCloud";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useGT, useMessages } from "gt-react-native";

import { Button } from "../../../components/ui/Button";
import * as Dialog from "../../../components/ui/Dialog";
import { ListActionRow } from "../../../components/ui/ListActionRow";
import { ListRowLayout } from "../../../components/ui/ListRowLayout";
import { useFormattingLocale } from "../../../i18n/formattingLocale";
import { cabricodeAccount, runAccountCommand, useRequest } from "../../cloud/cabricodeAccount";
import { SettingsSection } from "../components/SettingsSection";

/** Whom an organization's admins let use the person's own machines. */
export function MachineAccess() {
  return useAtomValue(managedRelaySessionAtom) === null ? null : <MachineAccessSection />;
}

function MachineAccessSection() {
  const gt = useGT();
  const result = useAtomValue(cabricodeAccount.machineAccessAtom);
  const reload = useAtomRefresh(cabricodeAccount.machineAccessAtom);
  const machines = Option.getOrNull(AsyncResult.value(result));
  if (machines?.length === 0) return null;
  const shared = machines?.filter(({ grants }) => grants.length > 0) ?? [];
  return (
    <SettingsSection
      separated
      title={gt`People with access to your machines`}
      footer={gt`Owners and admins of your organization can let its members use the machines you linked. You can end that access here.`}
    >
      {shared.flatMap((machine) =>
        machine.grants.map((grant) => <GrantRow key={grant.id} machine={machine} grant={grant} />),
      )}
      {AsyncResult.isFailure(result) && !result.waiting ? (
        <ListActionRow
          icon="arrow.clockwise"
          label={gt`Try again`}
          description={gt`Could not load who has access`}
          onPress={reload}
        />
      ) : machines === null ? (
        <ListRowLayout label={gt`Loading…`} disabled />
      ) : shared.length === 0 ? (
        <ListRowLayout label={gt`Nobody else has access`} disabled />
      ) : null}
    </SettingsSection>
  );
}

function GrantRow(props: {
  readonly machine: CabriCodeMachineAccess;
  readonly grant: CabriCodeMachineGrant;
}) {
  const gt = useGT();
  const m = useMessages();
  const locale = useFormattingLocale();
  const { pending, problem, run } = useRequest();
  const { machine, grant } = props;
  const { who, access } = describeMachineGrant(grant, m);
  const facts = [
    machine.label,
    access,
    grant.grantedByName === null ? null : gt`Given by ${{ name: grant.grantedByName }}`,
    grant.expiresAt === null
      ? gt`Does not expire`
      : gt`Expires ${{
          date: new Intl.DateTimeFormat(locale, {
            dateStyle: "medium",
            timeStyle: "short",
          }).format(new Date(grant.expiresAt)),
        }}`,
  ];
  const remove = () =>
    void Dialog.confirm({
      title: gt`Remove the access of ${{ who }} to ${{ machine: machine.label }}?`,
      message: gt`Their connections end at once. What they started keeps running.`,
      confirmText: gt`Remove`,
      destructive: true,
      onConfirm: () =>
        void run(() => runAccountCommand(cabricodeAccount.revokeMachineAccess, grant.id)),
    });
  return (
    <ListRowLayout
      label={who}
      description={facts.filter((fact) => fact !== null).join(" · ")}
      problem={problem ?? undefined}
      accessory={
        <Button
          label={gt`Remove`}
          accessibilityLabel={gt`Remove the access of ${{ who }} to ${{ machine: machine.label }}`}
          tone="danger"
          size="compact"
          loading={pending}
          onPress={remove}
        />
      }
    />
  );
}
