import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { API_DOCS_URL, API_KEY_LIFETIMES } from "@t3tools/client-runtime/state/cabricodeAccount";
import {
  CABRICODE_API_KEY_NAME_MAX_LENGTH,
  type CabriCodeApiKey,
} from "@t3tools/contracts/cabricodeCloud";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { ErrorBanner } from "../../components/ui/ErrorBanner";
import { FormField } from "../../components/ui/FormSection";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListChoiceRow } from "../../components/ui/ListChoiceRow";
import { ListRowLayout } from "../../components/ui/ListRowLayout";
import { ListSection } from "../../components/ui/ListSection";
import { useFormattingLocale } from "../../i18n/formattingLocale";
import { copyTextWithHaptic } from "../../lib/copyTextWithHaptic";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { cabricodeAccount, runAccountCommand, useRequest } from "./cabricodeAccount";

export function ApiKeySettings() {
  const gt = useGT();
  const result = useAtomValue(cabricodeAccount.apiKeysAtom);
  const refresh = useAtomRefresh(cabricodeAccount.apiKeysAtom);
  const keys = Option.getOrNull(AsyncResult.value(result));
  const failed = AsyncResult.isFailure(result) && !result.waiting;
  const [creating, setCreating] = useState(false);
  /** Lives here only, until the screen closes. */
  const [created, setCreated] = useState<string | null>(null);

  if (creating) {
    return (
      <ApiKeyForm
        onClose={(key) => {
          setCreated(key);
          setCreating(false);
        }}
      />
    );
  }
  return (
    <>
      {created === null ? null : (
        <ListSection
          title={gt`New API key`}
          footer={gt`Copy your new key now. It is not shown again.`}
        >
          <ListActionRow
            icon="doc.on.doc"
            label={gt`Copy API key`}
            description={created}
            onPress={() => copyTextWithHaptic(created, { target: "API key" })}
          />
        </ListSection>
      )}
      <ListSection
        title={gt`API keys`}
        footer={gt`For scripts and other tools. A key acts as you, in every organization you belong to.`}
        separated
      >
        {keys?.map((apiKey) => (
          <ApiKeyRow key={apiKey.id} apiKey={apiKey} />
        ))}
        {failed ? (
          <ListActionRow
            icon="arrow.clockwise"
            label={gt`Try again`}
            description={gt`Could not load your API keys.`}
            onPress={refresh}
          />
        ) : keys === null ? (
          <ListRowLayout label={gt`Loading…`} disabled />
        ) : (
          <ListActionRow
            icon="plus"
            label={gt`Create API key`}
            onPress={() => {
              setCreated(null);
              setCreating(true);
            }}
          />
        )}
        <ListActionRow
          icon="safari"
          label={gt`How to use the API`}
          onPress={() => void tryOpenExternalUrl(API_DOCS_URL)}
        />
      </ListSection>
    </>
  );
}

function ApiKeyForm(props: { readonly onClose: (key: string | null) => void }) {
  const gt = useGT();
  const m = useMessages();
  const { pending, problem, run } = useRequest();
  const [name, setName] = useState("");
  const [days, setDays] = useState<number | null>(90);
  const submit = () => {
    if (name.trim() === "") return;
    void run(async () =>
      props.onClose(
        await runAccountCommand(cabricodeAccount.createApiKey, {
          name: name.trim(),
          ...(days === null ? {} : { expiresInDays: days }),
        }),
      ),
    );
  };
  return (
    <View className="gap-3">
      <FormField
        label={gt`Name`}
        accessibilityLabel={gt`Name of the API key`}
        placeholder={gt`What you use it for`}
        value={name}
        onChangeText={setName}
        editable={!pending}
        maxLength={CABRICODE_API_KEY_NAME_MAX_LENGTH}
        autoComplete="off"
        returnKeyType="done"
        onSubmitEditing={submit}
      />
      <ListSection title={gt`Works for`} separated>
        {API_KEY_LIFETIMES.map((lifetime) => (
          <ListChoiceRow
            key={lifetime.label}
            label={m(lifetime.label)}
            selected={lifetime.days === days}
            disabled={pending}
            onPress={() => setDays(lifetime.days)}
          />
        ))}
      </ListSection>
      {problem ? <ErrorBanner message={problem} /> : null}
      <Button
        label={gt`Create API key`}
        tone="primary"
        fullWidth
        disabled={name.trim() === ""}
        loading={pending}
        onPress={submit}
      />
      <Button
        label={gt`Cancel`}
        tone="text"
        fullWidth
        disabled={pending}
        onPress={() => props.onClose(null)}
      />
    </View>
  );
}

function ApiKeyRow({ apiKey }: { readonly apiKey: CabriCodeApiKey }) {
  const gt = useGT();
  const locale = useFormattingLocale();
  const { pending, problem, run } = useRequest();
  const name = apiKey.name || gt`Unnamed key`;
  const date = (value: string) =>
    new Intl.DateTimeFormat(locale, { dateStyle: "medium" }).format(new Date(value));
  const revoke = () =>
    void Dialog.confirm({
      title: gt`Revoke the key “${{ name }}”?`,
      message: gt`Whatever uses it stops working at once.`,
      confirmText: gt`Revoke`,
      destructive: true,
      onConfirm: () => void run(() => runAccountCommand(cabricodeAccount.revokeApiKey, apiKey.id)),
    });
  return (
    <ListRowLayout
      label={name}
      description={[
        `${apiKey.start}…`,
        apiKey.lastUsedAt === null
          ? gt`Never used`
          : gt`Last used ${{ date: date(apiKey.lastUsedAt) }}`,
        apiKey.expiresAt === null
          ? gt`Does not expire`
          : gt`Expires ${{ date: date(apiKey.expiresAt) }}`,
      ].join(" · ")}
      problem={problem ?? undefined}
      accessory={
        <Button
          label={gt`Revoke`}
          accessibilityLabel={gt`Revoke the key ${{ name }}`}
          tone="danger"
          size="compact"
          loading={pending}
          onPress={revoke}
        />
      }
    />
  );
}
