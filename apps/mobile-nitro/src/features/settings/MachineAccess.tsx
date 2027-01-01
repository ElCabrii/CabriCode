import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { managedRelaySessionAtom } from "@t3tools/client-runtime/relay";
import { describeMachineGrant } from "@t3tools/client-runtime/state/cabricodeAccount";
import type {
  CabriCodeMachineAccess,
  CabriCodeMachineGrant,
} from "@t3tools/contracts/cabricodeCloud";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg } from "gt-i18n";

import { m as mNow, useFormattingLocale, useMessages } from "../../i18n/messages.ts";
import { cabricodeAccount, runAccountCommand } from "../../state/cloud.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { confirmAlert } from "../../ui/uikit.ts";
import { ActionRow } from "./controls.tsx";
import { MatrixListRow } from "./EnvironmentMatrix.tsx";
import { useAccountRequest } from "./useAccountRequest.ts";

/** Whom an organization's admins let use the person's own machines. */
export function MachineAccess() {
  return useAtomValue(managedRelaySessionAtom) === null ? null : <MachineAccessSection />;
}

function MachineAccessSection() {
  const m = useMessages();
  const result = useAtomValue(cabricodeAccount.machineAccessAtom);
  const reload = useAtomRefresh(cabricodeAccount.machineAccessAtom);
  const machines = Option.getOrNull(AsyncResult.value(result));
  if (machines?.length === 0) return null;
  const shared = machines?.filter(({ grants }) => grants.length > 0) ?? [];
  return (
    <GroupedSection
      separated
      title={m(msg("People with access to your machines"))}
      footer={m(
        msg(
          "Owners and admins of your organization can let its members use the machines you linked. You can end that access here.",
        ),
      )}
    >
      {shared.flatMap((machine) =>
        machine.grants.map((grant) => <GrantRow key={grant.id} machine={machine} grant={grant} />),
      )}
      {AsyncResult.isFailure(result) && !result.waiting ? (
        <ActionRow
          key="failed"
          icon="arrow.clockwise"
          title={m(msg("Try again"))}
          problem={m(msg("Could not load who has access"))}
          onPress={reload}
        />
      ) : machines === null ? (
        <MatrixListRow key="loading" dimmed title={m(msg("Loading…"))} />
      ) : shared.length === 0 ? (
        <MatrixListRow key="empty" dimmed title={m(msg("Nobody else has access"))} />
      ) : null}
    </GroupedSection>
  );
}

function GrantRow(props: {
  readonly machine: CabriCodeMachineAccess;
  readonly grant: CabriCodeMachineGrant;
}) {
  const m = useMessages();
  const locale = useFormattingLocale();
  const { pending, run } = useAccountRequest();
  const { machine, grant } = props;
  const { who, access } = describeMachineGrant(grant, m);
  const facts = [
    machine.label,
    access,
    grant.grantedByName === null ? null : m(msg`Given by ${{ name: grant.grantedByName }}`),
    grant.expiresAt === null
      ? m(msg("Does not expire"))
      : m(
          msg`Expires ${{
            date: new Intl.DateTimeFormat(locale, {
              dateStyle: "medium",
              timeStyle: "short",
            }).format(new Date(grant.expiresAt)),
          }}`,
        ),
  ];
  const remove = async () => {
    const confirmed = await confirmAlert({
      title: mNow(msg`Remove the access of ${{ who }} to ${{ machine: machine.label }}?`),
      message: mNow(msg("Their connections end at once. What they started keeps running.")),
      confirmTitle: mNow(msg("Remove")),
      destructive: true,
    });
    if (confirmed) await runAccountCommand(cabricodeAccount.revokeMachineAccess, grant.id);
  };
  return (
    <MatrixListRow
      title={who}
      note={{ tone: "muted", text: facts.filter((fact) => fact !== null).join(" · ") }}
      action={m(msg("Remove"))}
      actionTone="danger"
      disabled={pending}
      onPress={() => void run(mNow(msg("Could not remove the access")), remove)}
    />
  );
}
