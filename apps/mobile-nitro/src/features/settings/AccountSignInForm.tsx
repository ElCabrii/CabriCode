import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage, translatableError } from "@t3tools/client-runtime/errors";
import { CLOUD_ADDRESS_PROBLEMS } from "@t3tools/client-runtime/state/cabricodeAccount";
import { cloudAddressHost } from "@t3tools/shared/cabricodeCloudAddress";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg } from "gt-i18n";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { Text, TextInput, View } from "nitro-ui-renderer";

import { relayUrl } from "../../cloud/config.ts";
import { useMessages } from "../../i18n/messages.ts";
import {
  cabricodeAccount,
  changeCloudAddress,
  cloudAccountAtom,
  startBrowserSignIn,
} from "../../state/cloud.ts";
import { Button } from "../../ui/Button.tsx";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";

/** Runs one request at a time and keeps what went wrong for the form to show. */
function useRequest() {
  const m = useMessages();
  const [pending, setPending] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const run = async (request: () => Promise<void>) => {
    if (pending) return;
    setPending(true);
    setProblem(null);
    try {
      await request();
    } catch (error) {
      setProblem(errorDisplayMessage(error, m) ?? m(msg("Something went wrong. Try again.")));
    } finally {
      setPending(false);
    }
  };
  return { pending, problem, run };
}

function FormPage(props: { readonly children: ReactNode }) {
  const theme = useTheme();
  return (
    <ScrollPage
      gap={20}
      paddingTop={16}
      paddingBottom={24}
      paddingHorizontal={20}
      background={theme.sheet}
    >
      {props.children}
    </ScrollPage>
  );
}

/** Which cloud to use, asked before the first sign-in and when someone changes it. */
export function CloudAddressPage(props: {
  /** The cloud a link named, for the person to confirm. */
  readonly offered: string | null;
  readonly onSaved: () => void;
  readonly onBack?: () => void;
}) {
  const theme = useTheme();
  const m = useMessages();
  const { pending, problem, run } = useRequest();
  const signedIn = useAtomValue(cloudAccountAtom) !== null;
  const { offered, onBack, onSaved } = props;
  const initial = offered === null ? "" : cloudAddressHost(offered);
  const [address, setAddress] = useState(initial);
  const host = cloudAddressHost(relayUrl());
  const ready = address.trim() !== "" && !pending;

  return (
    <FormPage>
      <View key="about" layout={{ gap: 6 }}>
        <Text fontSize={20} fontWeight="bold" color={theme.foreground} numberOfLines={0}>
          {m(msg("Your organization's CabriCode address"))}
        </Text>
        <Text fontSize={14} color={theme.muted} numberOfLines={0}>
          {offered === null
            ? m(msg("Ask the person who invited you if you don't know the address."))
            : m(msg("A link asked for this. Continue only if it is your organization's address."))}
        </Text>
        {signedIn ? (
          <Text fontSize={14} color={theme.muted} numberOfLines={0}>
            {m(msg`You will be signed out of ${{ host }}, and its environments leave this app.`)}
          </Text>
        ) : null}
      </View>
      <GroupedSection key="fields" {...(problem === null ? {} : { problem })}>
        <View key="address" layout={{ paddingHorizontal: 12 }}>
          <TextInput
            layout={{ height: 44 }}
            verbatim
            defaultValue={initial}
            placeholder="code.example.com"
            onTextChanged={({ text }) => setAddress(text)}
          />
        </View>
      </GroupedSection>
      <Button
        key="submit"
        label={pending ? m(msg("Checking…")) : m(msg("Continue"))}
        tone="primary"
        fullWidth
        disabled={!ready}
        onPress={() => {
          void run(async () => {
            const refused = await changeCloudAddress(address);
            if (refused !== null) throw translatableError(CLOUD_ADDRESS_PROBLEMS[refused]);
            onSaved();
          });
        }}
      />
      {onBack ? (
        <Button
          key="back"
          label={m(msg("Back"))}
          tone="text"
          fullWidth
          disabled={pending}
          onPress={onBack}
        />
      ) : null}
    </FormPage>
  );
}

/** Sign-in happens on the web app in the browser, which opens by itself. */
export function AccountSignInForm(props: { readonly onChangeAddress: () => void }) {
  const theme = useTheme();
  const m = useMessages();
  const opened = useRef(false);
  // The browser sign-in page still works when this read fails, so there is nothing to report.
  const providers = AsyncResult.getOrElse(
    useAtomValue(cabricodeAccount.ssoProvidersAtom),
    () => [],
  );

  useEffect(() => {
    if (opened.current) return;
    opened.current = true;
    startBrowserSignIn();
  }, []);

  return (
    <FormPage>
      <Text key="about" fontSize={14} color={theme.muted} numberOfLines={0}>
        {m(msg("Sign in once to connect to all your computers."))}
      </Text>
      <Button
        key="submit"
        label={m(msg("Sign in"))}
        tone="primary"
        fullWidth
        onPress={() => startBrowserSignIn()}
      />
      {providers.map(({ providerId, displayName }) => (
        <Button
          key={`provider:${providerId}`}
          label={m(msg`Continue with ${{ provider: displayName }}`)}
          fullWidth
          onPress={() => startBrowserSignIn(providerId)}
        />
      ))}
      <Button
        key="address"
        label={m(msg`Change the address (${{ host: cloudAddressHost(relayUrl()) }})`)}
        tone="text"
        fullWidth
        onPress={props.onChangeAddress}
      />
    </FormPage>
  );
}
