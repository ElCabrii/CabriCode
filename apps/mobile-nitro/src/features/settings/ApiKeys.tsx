import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { API_DOCS_URL, API_KEY_LIFETIMES } from "@t3tools/client-runtime/state/cabricodeAccount";
import type { CabriCodeApiKey } from "@t3tools/contracts/cabricodeCloud";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg } from "gt-i18n";
import { Text, View } from "nitro-ui-renderer";

import { m as mNow, useFormattingLocale, useMessages } from "../../i18n/messages.ts";
import { copyText, openUrl } from "../../platform/native.ts";
import { cabricodeAccount, runAccountCommand } from "../../state/cloud.ts";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { chooseOption, confirmAlert, prompt, showAlert } from "../../ui/uikit.ts";
import { ProfileButtonRow, ProfileCell, ProfileRow, ProfileSectionHeader } from "./ProfileRows.tsx";
import { useAccountRequest } from "./useAccountRequest.ts";

async function createApiKey(): Promise<void> {
  const name = (
    await prompt({
      title: mNow(msg("Create API key")),
      message: mNow(
        msg("For scripts and other tools. A key acts as you, in every organization you belong to."),
      ),
      placeholder: mNow(msg("What you use it for")),
      initialValue: "",
      confirmText: mNow(msg("Continue")),
    })
  )?.trim();
  if (!name) return;
  const lifetime =
    API_KEY_LIFETIMES[
      await chooseOption(
        mNow(msg("Works for")),
        API_KEY_LIFETIMES.map(({ label }) => ({ title: mNow(label), selected: false })),
      )
    ];
  if (lifetime === undefined) return;
  const key = await runAccountCommand(cabricodeAccount.createApiKey, {
    name,
    ...(lifetime.days === null ? {} : { expiresInDays: lifetime.days }),
  });
  const choice = await showAlert(
    mNow(msg("New API key")),
    `${mNow(msg("Copy your new key now. It is not shown again."))}\n\n${key}`,
    [{ title: mNow(msg("Copy API key")) }, { title: mNow(msg("Done")), style: "cancel" }],
  );
  if (choice === 0) copyText(key);
}

export function ApiKeys() {
  const theme = useTheme();
  const m = useMessages();
  const { pending, run } = useAccountRequest();
  const result = useAtomValue(cabricodeAccount.apiKeysAtom);
  const refresh = useAtomRefresh(cabricodeAccount.apiKeysAtom);
  const keys = Option.getOrNull(AsyncResult.value(result));
  const failed = AsyncResult.isFailure(result) && !result.waiting;
  return (
    <View>
      <ProfileSectionHeader>{m(msg("API keys"))}</ProfileSectionHeader>
      {keys?.map((apiKey) => (
        <ApiKeyRow key={apiKey.id} apiKey={apiKey} />
      ))}
      {failed ? (
        <Pressable onPress={refresh}>
          <ProfileRow
            title={m(msg("Try again"))}
            subtitle={m(msg("Could not load your API keys."))}
          />
        </Pressable>
      ) : keys === null ? (
        <ProfileCell>
          <Text fontSize={16} color={theme.muted}>
            {m(msg("Loading…"))}
          </Text>
        </ProfileCell>
      ) : (
        <ProfileButtonRow
          label={m(msg("Create API key"))}
          disabled={pending}
          onPress={() => void run(mNow(msg("Could not create the API key")), createApiKey)}
        />
      )}
      <ProfileButtonRow
        label={m(msg("How to use the API"))}
        onPress={() => openUrl(API_DOCS_URL)}
      />
    </View>
  );
}

function ApiKeyRow({ apiKey }: { readonly apiKey: CabriCodeApiKey }) {
  const theme = useTheme();
  const m = useMessages();
  const locale = useFormattingLocale();
  const { pending, run } = useAccountRequest();
  const name = apiKey.name || m(msg("Unnamed key"));
  const date = (value: string) =>
    new Intl.DateTimeFormat(locale, { dateStyle: "medium" }).format(new Date(value));
  const revoke = async () => {
    const confirmed = await confirmAlert({
      title: mNow(msg`Revoke the key “${{ name }}”?`),
      message: mNow(msg("Whatever uses it stops working at once.")),
      confirmTitle: mNow(msg("Revoke")),
      destructive: true,
    });
    if (confirmed) await runAccountCommand(cabricodeAccount.revokeApiKey, apiKey.id);
  };
  return (
    <ProfileRow
      title={name}
      subtitle={[
        `${apiKey.start}…`,
        apiKey.lastUsedAt === null
          ? m(msg("Never used"))
          : m(msg`Last used ${{ date: date(apiKey.lastUsedAt) }}`),
        apiKey.expiresAt === null
          ? m(msg("Does not expire"))
          : m(msg`Expires ${{ date: date(apiKey.expiresAt) }}`),
      ].join(" · ")}
      accessory={
        <Pressable
          onPress={() => {
            if (!pending) void run(mNow(msg("Could not revoke the API key")), revoke);
          }}
          accessibilityTitle={m(msg`Revoke the key ${{ name }}`)}
          layout={{ minHeight: 44, minWidth: 44, justifyContent: "center", alignItems: "center" }}
          style={{ opacity: pending ? 0.5 : 1 }}
        >
          <Text fontSize={16} color={theme.danger}>
            {m(msg("Revoke"))}
          </Text>
        </Pressable>
      }
    />
  );
}
