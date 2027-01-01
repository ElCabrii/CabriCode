import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { notificationSwitches } from "@t3tools/client-runtime/state/cabricodeNotifications";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type {
  CabriCodeNotificationChannel,
  CabriCodeNotificationPreferenceInput,
} from "@t3tools/contracts/cabricodeNotifications";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg } from "gt-i18n";
import { useState } from "react";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { cabricodeNotifications } from "../../state/cabricodeNotifications.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { showAlert } from "../../ui/uikit.ts";
import { ActionRow, ToggleRow } from "./controls.tsx";

/** What the cloud tells the signed-in person, on all their devices and by mail. */
export function CabriCodeNotificationChoices() {
  const m = useMessages();
  const result = useAtomValue(cabricodeNotifications.settingsAtom);
  const reload = useAtomRefresh(cabricodeNotifications.settingsAtom);
  const [saving, setSaving] = useState(false);
  const settings = AsyncResult.getOrElse(result, () => null);

  if (settings === null) {
    return AsyncResult.isFailure(result) && !result.waiting ? (
      <GroupedSection title={m(msg("What to tell you about"))}>
        <ActionRow
          icon="arrow.clockwise"
          title={m(msg("Try again"))}
          problem={m(msg("Could not load your choices."))}
          onPress={reload}
        />
      </GroupedSection>
    ) : null;
  }
  const save = async (input: CabriCodeNotificationPreferenceInput) => {
    setSaving(true);
    const saved = await runAtomCommand(
      appAtomRegistry,
      cabricodeNotifications.setPreference,
      input,
      { reportFailure: false },
    );
    setSaving(false);
    if (saved._tag === "Failure") {
      void showAlert(mNow(msg("Could not save your choice. Try again.")), "");
    }
  };
  const switches = (channel: CabriCodeNotificationChannel) =>
    notificationSwitches(settings, channel).map(({ type, title, enabled }) => (
      <ToggleRow
        key={type}
        title={m(title)}
        value={enabled}
        disabled={saving}
        onChange={(next) => void save({ type, channel, enabled: next })}
      />
    ));
  return (
    <>
      <GroupedSection
        title={m(msg("Push, on all your devices"))}
        {...(settings.emailEnabled
          ? {}
          : { footer: m(msg("This CabriCode Cloud is not set up to send email.")) })}
      >
        {switches("push")}
      </GroupedSection>
      {settings.emailEnabled ? (
        <GroupedSection title={m(msg({ context: "notification channel" })`Email`)}>
          {switches("email")}
        </GroupedSection>
      ) : null}
    </>
  );
}
