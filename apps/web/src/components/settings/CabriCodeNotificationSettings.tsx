import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { managedRelaySessionAtom } from "@t3tools/client-runtime/relay";
import { notificationSwitches } from "@t3tools/client-runtime/state/cabricodeNotifications";
import type {
  CabriCodeNotificationPreferenceInput,
  CabriCodeNotificationSettings as NotificationSettingsAnswer,
} from "@t3tools/contracts/cabricodeNotifications";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { T, useGT, useMessages } from "gt-react";
import { useState } from "react";

import { cabricodeNotifications, offersWebPush, webPush } from "~/cloud/cabricodeNotifications";
import { supportsWebPush } from "~/cloud/cabricodeWebPush";
import { hasCloudPublicConfig } from "~/cloud/publicConfig";
import { useAtomCommand } from "~/state/use-atom-command";
import { Button } from "../ui/button";
import { Switch } from "../ui/switch";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting, useSettingsSubsection } from "./settingsSearch";

/** What the cloud tells the signed-in person while no app of theirs is open. */
export function CabriCodeNotificationSettings() {
  const subsection = useSettingsSubsection();
  const accountId = useAtomValue(managedRelaySessionAtom)?.accountId ?? null;
  if (!hasCloudPublicConfig()) return null;
  return (
    <SettingsSection {...subsection("cloud-notifications")}>
      {accountId !== null && offersWebPush() ? <WebPushRow accountId={accountId} /> : null}
      <EventsRow signedIn={accountId !== null} />
    </SettingsSection>
  );
}

function WebPushRow({ accountId }: { readonly accountId: string }) {
  const gt = useGT();
  const setting = useSearchableSetting();
  const enabled = useAtomValue(webPush.enabledAtom);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  const change = async (on: boolean) => {
    setBusy(true);
    setProblem(null);
    try {
      if (!on) await webPush.disable();
      else if ((await webPush.enable(accountId)) === "denied") {
        setProblem(gt`Allow notifications for this page in your browser, then turn this on again.`);
      }
    } catch {
      setProblem(gt`Could not reach the push service or CabriCode Cloud. Try again.`);
    }
    setBusy(false);
  };
  return (
    <SettingsRow
      {...setting("cloud-push")}
      description={
        supportsWebPush()
          ? gt`Alerts from CabriCode Cloud on this device, also while CabriCode is closed.`
          : gt`This browser cannot receive push notifications here. On an iPhone or iPad, add CabriCode to the Home Screen and open it from there.`
      }
      status={problem === null ? null : <p role="alert">{problem}</p>}
      control={
        supportsWebPush() ? (
          <Switch
            checked={enabled}
            disabled={busy}
            onCheckedChange={(on) => void change(on)}
            aria-label={gt`Push in this browser`}
          />
        ) : null
      }
    />
  );
}

function EventsRow({ signedIn }: { readonly signedIn: boolean }) {
  const gt = useGT();
  const setting = useSearchableSetting();
  const result = useAtomValue(cabricodeNotifications.settingsAtom);
  const reload = useAtomRefresh(cabricodeNotifications.settingsAtom);
  const settings = AsyncResult.getOrElse(result, () => null);
  const failed = AsyncResult.isFailure(result) && !result.waiting;
  return (
    <SettingsRow
      {...setting("cloud-notification-events")}
      description={
        !signedIn
          ? gt`Sign in to CabriCode Cloud to choose what it tells you about.`
          : settings === null
            ? failed
              ? gt`Could not load your choices.`
              : gt`Loading…`
            : settings.emailEnabled
              ? gt`Push goes to each of your phones and browsers that has it turned on. Your choices apply to all of them.`
              : gt`Push goes to each of your phones and browsers that has it turned on. This CabriCode Cloud is not set up to send email.`
      }
      control={
        signedIn && settings === null && failed ? (
          <Button size="xs" variant="outline" onClick={reload}>
            <T>Try again</T>
          </Button>
        ) : null
      }
    >
      {signedIn && settings !== null ? <EventsTable settings={settings} /> : null}
    </SettingsRow>
  );
}

function EventsTable({ settings }: { readonly settings: NotificationSettingsAnswer }) {
  const gt = useGT();
  const m = useMessages();
  const setPreference = useAtomCommand(cabricodeNotifications.setPreference, {
    reportFailure: false,
  });
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const push = notificationSwitches(settings, "push");
  const email = settings.emailEnabled ? notificationSwitches(settings, "email") : [];
  const titles = new Map([...push, ...email].map(({ type, title }) => [type, m(title)]));

  const save = async (input: CabriCodeNotificationPreferenceInput) => {
    setSaving(true);
    setFailed((await setPreference(input))._tag !== "Success");
    setSaving(false);
  };
  const columns = [
    {
      channel: "push" as const,
      label: gt({ context: "notification channel" })`Push`,
      switches: push,
    },
    ...(settings.emailEnabled
      ? [
          {
            channel: "email" as const,
            label: gt({ context: "notification channel" })`Email`,
            switches: email,
          },
        ]
      : []),
  ];
  return (
    <>
      <table className="mt-2 w-full text-left text-xs">
        <thead className="text-muted-foreground">
          <tr>
            <th scope="col" className="py-1.5 font-normal">
              <T>Event</T>
            </th>
            {columns.map(({ channel, label }) => (
              <th key={channel} scope="col" className="w-16 py-1.5 text-center font-normal">
                {label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {[...titles].map(([type, title]) => (
            <tr key={type} className="border-t border-border/60">
              <th scope="row" className="py-2 pe-3 font-normal text-foreground">
                {title}
              </th>
              {columns.map(({ channel, label, switches }) => {
                const current = switches.find((option) => option.type === type);
                return (
                  <td key={channel} className="py-2 text-center align-middle">
                    {current ? (
                      <Switch
                        size="sm"
                        checked={current.enabled}
                        disabled={saving}
                        onCheckedChange={(enabled) => void save({ type, channel, enabled })}
                        aria-label={`${title}: ${label}`}
                      />
                    ) : null}
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
      {failed ? (
        <p role="alert" className="py-2 text-destructive text-xs">
          <T>Could not save your choice. Try again.</T>
        </p>
      ) : null}
    </>
  );
}
