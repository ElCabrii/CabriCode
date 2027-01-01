import { translatableMessage } from "@t3tools/client-runtime/errors";
import { CLOUD_ADDRESS_PROBLEMS } from "@t3tools/client-runtime/state/cabricodeAccount";
import { cloudAddressHost } from "@t3tools/shared/cabricodeCloudAddress";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { ErrorBanner } from "../../components/ui/ErrorBanner";
import { FormField } from "../../components/ui/FormSection";
import { SheetFormScrollView } from "../../components/ui/SheetFormScrollView";
import { useRequest } from "./cabricodeAccount";
import { CloudAuthError, useAuth } from "./cabricodeAuth";
import { changeCloudAddress } from "./cloudAccountService";
import { resolveCloudPublicConfig } from "./publicConfig";

export const currentCloudHost = (): string | null => {
  const relayUrl = resolveCloudPublicConfig().relay.url;
  return relayUrl === null ? null : cloudAddressHost(relayUrl);
};

/** Asks which cloud to use. Continuing restarts the app, which then opens sign-in. */
export function CloudAddressForm(props: {
  /** The cloud a link named, for the person to confirm. */
  readonly offered?: string;
  readonly onBack?: () => void;
}) {
  const gt = useGT();
  const { isSignedIn } = useAuth();
  const { pending, problem, run } = useRequest();
  const { offered } = props;
  const [address, setAddress] = useState(offered === undefined ? "" : cloudAddressHost(offered));
  const host = currentCloudHost();
  const ready = address.trim() !== "";
  const submit = () => {
    if (!ready) return;
    void run(async () => {
      const refused = await changeCloudAddress(address);
      if (refused === null) return;
      throw new CloudAuthError({
        ...translatableMessage(CLOUD_ADDRESS_PROBLEMS[refused]),
        status: 0,
      });
    });
  };

  return (
    <SheetFormScrollView>
      <View className="gap-3">
        <Text accessibilityRole="header" className="text-lg font-t3-bold">
          {gt`Your organization's CabriCode address`}
        </Text>
        <Text className="text-sm text-foreground-muted">
          {offered === undefined
            ? gt`Ask the person who invited you if you don't know the address.`
            : gt`A link asked for this. Continue only if it is your organization's address.`}
        </Text>
        {isSignedIn && host !== null ? (
          <Text className="text-sm text-foreground-muted">
            {gt`You will be signed out of ${{ host }}, and its environments leave this app.`}
          </Text>
        ) : null}
        <FormField
          label={gt`Address`}
          accessibilityLabel={gt`Your organization's CabriCode address`}
          placeholder="code.example.com"
          value={address}
          onChangeText={setAddress}
          editable={!pending}
          keyboardType="url"
          autoCapitalize="none"
          autoComplete="off"
          autoCorrect={false}
          returnKeyType="go"
          onSubmitEditing={submit}
        />
        {problem ? <ErrorBanner message={problem} /> : null}
        <Button
          label={gt`Continue`}
          tone="primary"
          fullWidth
          disabled={!ready}
          loading={pending}
          onPress={submit}
        />
        {props.onBack ? (
          <Button
            label={gt`Back`}
            tone="text"
            fullWidth
            disabled={pending}
            onPress={props.onBack}
          />
        ) : null}
      </View>
    </SheetFormScrollView>
  );
}
