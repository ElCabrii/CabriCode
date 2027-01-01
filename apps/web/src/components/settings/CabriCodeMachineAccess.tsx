import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { managedRelaySessionAtom } from "@t3tools/client-runtime/relay";
import { describeMachineGrant } from "@t3tools/client-runtime/state/cabricodeAccount";
import type {
  CabriCodeMachineAccess as MachineAccess,
  CabriCodeMachineGrant,
} from "@t3tools/contracts/cabricodeCloud";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { T, useGT, useMessages } from "gt-react";

import { cabricodeAccount, runAccountCommand } from "~/cloud/cabricodeAccount";
import { requestConfirmDialog } from "~/confirmDialog";
import { useClientSettings } from "~/hooks/useSettings";
import { formatDateTimeTimestamp } from "~/timestampFormat";
import { useAuthSubmit } from "../auth/CloudAuthForm";
import { Button } from "../ui/button";
import { SettingsRow, SettingsSection } from "./settingsLayout";

export const MACHINE_ACCESS_SECTION_ID = "machine-access";

/** Whom an organization's admins let use the person's own machines. */
export function CabriCodeMachineAccess() {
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
      id={MACHINE_ACCESS_SECTION_ID}
      title={gt`People with access to your machines`}
      description={gt`Owners and admins of your organization can let its members use the machines you linked. You can end that access here.`}
    >
      {shared.flatMap((machine) =>
        machine.grants.map((grant) => <GrantRow key={grant.id} machine={machine} grant={grant} />),
      )}
      {AsyncResult.isFailure(result) && !result.waiting ? (
        <SettingsRow
          title={gt`Could not load who has access`}
          description={gt`Could not reach the server. Check your connection, then try again.`}
          control={
            <Button size="xs" variant="outline" onClick={reload}>
              <T>Try again</T>
            </Button>
          }
        />
      ) : machines === null ? (
        <SettingsRow title={gt`Loading…`} />
      ) : shared.length === 0 ? (
        <SettingsRow title={gt`Nobody else has access`} />
      ) : null}
    </SettingsSection>
  );
}

function GrantRow({
  machine,
  grant,
}: {
  readonly machine: MachineAccess;
  readonly grant: CabriCodeMachineGrant;
}) {
  const gt = useGT();
  const m = useMessages();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const submit = useAuthSubmit();
  const { who, access } = describeMachineGrant(grant, m);

  const remove = async () => {
    const confirmed = await requestConfirmDialog(
      gt`Remove the access of ${{ who }} to ${{ machine: machine.label }}? Their connections end at once. What they started keeps running.`,
      { variant: "destructive" },
    );
    if (!confirmed) return;
    await submit.run(() => runAccountCommand(cabricodeAccount.revokeMachineAccess, grant.id));
  };

  const facts = [
    machine.label,
    access,
    grant.grantedByName === null ? null : gt`Given by ${{ name: grant.grantedByName }}`,
    grant.expiresAt === null
      ? gt`Does not expire`
      : gt`Expires ${{ date: formatDateTimeTimestamp(grant.expiresAt, timestampFormat) }}`,
  ];
  return (
    <SettingsRow
      title={who}
      description={facts.filter((fact) => fact !== null).join(" · ")}
      status={
        submit.error === null ? null : (
          <span role="alert" className="text-destructive">
            {submit.error}
          </span>
        )
      }
      control={
        <Button
          size="xs"
          variant="destructive-outline"
          aria-label={gt`Remove the access of ${{ who }} to ${{ machine: machine.label }}`}
          disabled={submit.pending}
          onClick={() => void remove()}
        >
          <T>Remove</T>
        </Button>
      }
    />
  );
}
