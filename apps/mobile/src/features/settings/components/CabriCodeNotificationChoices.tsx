import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { notificationSwitches } from "@t3tools/client-runtime/state/cabricodeNotifications";
import type {
  CabriCodeNotificationChannel,
  CabriCodeNotificationPreferenceInput,
} from "@t3tools/contracts/cabricodeNotifications";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";

import { useAtomCommand } from "../../../state/use-atom-command";
import { cabricodeNotifications } from "../../cloud/cabricodeNotifications";
import { SettingsRow } from "./SettingsRow";
import { SettingsSection } from "./SettingsSection";
import { SettingsSwitchRow } from "./SettingsSwitchRow";

/** What the cloud tells the signed-in person, on all their devices and by mail. */
export function CabriCodeNotificationChoices() {
  const gt = useGT();
  const m = useMessages();
  const result = useAtomValue(cabricodeNotifications.settingsAtom);
  const reload = useAtomRefresh(cabricodeNotifications.settingsAtom);
  const setPreference = useAtomCommand(cabricodeNotifications.setPreference, {
    reportFailure: false,
  });
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState<CabriCodeNotificationChannel | null>(null);
  const settings = AsyncResult.getOrElse(result, () => null);

  if (settings === null) {
    return AsyncResult.isFailure(result) && !result.waiting ? (
      <SettingsSection title={gt`What to tell you about`}>
        <SettingsRow
          icon="arrow.clockwise"
          label={gt`Could not load your choices.`}
          value={gt`Try again`}
          onPress={reload}
        />
      </SettingsSection>
    ) : null;
  }
  const save = async (input: CabriCodeNotificationPreferenceInput) => {
    setSaving(true);
    setFailed((await setPreference(input))._tag === "Success" ? null : input.channel);
    setSaving(false);
  };
  const section = (channel: CabriCodeNotificationChannel, title: string, footer?: string) => (
    <SettingsSection
      title={title}
      problem={failed === channel ? gt`Could not save your choice. Try again.` : undefined}
      {...(footer === undefined ? {} : { footer })}
    >
      {notificationSwitches(settings, channel).map(({ type, title: label, enabled }) => (
        <SettingsSwitchRow
          key={type}
          label={m(label)}
          value={enabled}
          disabled={saving}
          onValueChange={(next) => void save({ type, channel, enabled: next })}
        />
      ))}
    </SettingsSection>
  );
  return (
    <>
      {section(
        "push",
        gt`Push, on all your devices`,
        settings.emailEnabled ? undefined : gt`This CabriCode Cloud is not set up to send email.`,
      )}
      {settings.emailEnabled
        ? section("email", gt({ context: "notification channel" })`Email`)
        : null}
    </>
  );
}
