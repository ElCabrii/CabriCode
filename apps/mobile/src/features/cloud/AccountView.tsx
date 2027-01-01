import { useAtomValue } from "@effect/atom-react";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useGT } from "gt-react-native";
import { useEffect, useRef, useState } from "react";
import { View } from "react-native";

import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { ErrorBanner } from "../../components/ui/ErrorBanner";
import { ListChoiceRow } from "../../components/ui/ListChoiceRow";
import { ListSection } from "../../components/ui/ListSection";
import { AppText as Text } from "../../components/ui/AppText";
import { SheetFormScrollView } from "../../components/ui/SheetFormScrollView";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { appAtomRegistry } from "../../state/atom-registry";
import { AccountSecurityView, InviteMemberView } from "./AccountSettings";
import {
  cabricodeAccount,
  runAccountCommand,
  useFailureMessage,
  useRequest,
} from "./cabricodeAccount";
import { signInInBrowser, useAuth, useUser } from "./cabricodeAuth";
import { offeredCloudAddressAtom } from "./cabricodeCloudAddressLink";
import { changeOrganization, signOutOfCloud } from "./cloudAccountService";
import { CloudAddressForm, currentCloudHost } from "./CloudAddressForm";
import { resolveCloudPublicConfig } from "./publicConfig";
import { ProfileButtonRow, ProfileRow, ProfileSectionHeader } from "./ProfileRows";
import { T3ConnectProfilePage } from "./T3ConnectProfilePage";

/** Sign-in or the profile. Signing in or out finishes its job, so it closes. */
export function AccountView(props: { readonly onClose: () => void }) {
  const { isLoaded, isSignedIn } = useAuth();
  // Fixed once the session loads, so signing out closes the profile instead of flashing the
  // sign-in form, and signing in closes before onboarding presents its own sheet.
  const [shownSignedIn, setShownSignedIn] = useState<boolean | null>(null);
  if (isLoaded && shownSignedIn === null) setShownSignedIn(isSignedIn === true);
  const { onClose } = props;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- closes the sheet when the auth store reports a sign-in or sign-out, which can also happen elsewhere
  useEffect(() => {
    if (shownSignedIn !== null && isLoaded && (isSignedIn === true) !== shownSignedIn) onClose();
  }, [isLoaded, isSignedIn, onClose, shownSignedIn]);

  const offered = useAtomValue(offeredCloudAddressAtom);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- leaving the account view declines the address a link offered
  useEffect(() => () => appAtomRegistry.set(offeredCloudAddressAtom, null), []);
  if (shownSignedIn === null) return null;
  if (offered !== null && offered !== resolveCloudPublicConfig().relay.url) {
    return (
      <CloudAddressForm
        key={offered}
        offered={offered}
        onBack={() => appAtomRegistry.set(offeredCloudAddressAtom, null)}
      />
    );
  }
  return shownSignedIn ? <SignedInView /> : <SignedOutView />;
}

function useActiveOrganizations() {
  const state = Option.getOrNull(AsyncResult.value(useAtomValue(cabricodeAccount.activeOrgAtom)));
  return {
    organizations: state?.organizations ?? [],
    dashboardUrl: state?.dashboardUrl,
    active: state?.organizations.find(({ id }) => id === state.activeOrganizationId) ?? null,
  };
}

function SignedInView() {
  const [mode, setMode] = useState<"profile" | "invite" | "security" | "address">("profile");
  const { active } = useActiveOrganizations();
  const showProfile = () => setMode("profile");
  if (mode === "address") return <CloudAddressForm onBack={showProfile} />;
  if (mode === "security") return <AccountSecurityView onBack={showProfile} />;
  if (mode === "invite" && active) {
    return <InviteMemberView key={active.id} organization={active} onBack={showProfile} />;
  }
  return (
    <T3ConnectProfilePage
      header={
        <ProfileHeader
          onInvite={() => setMode("invite")}
          onSecurity={() => setMode("security")}
          onChangeAddress={() => setMode("address")}
        />
      }
    />
  );
}

function ProfileHeader(props: {
  readonly onInvite: () => void;
  readonly onSecurity: () => void;
  readonly onChangeAddress: () => void;
}) {
  const gt = useGT();
  const failureMessage = useFailureMessage();
  const { user } = useUser();
  const { organizations, active, dashboardUrl } = useActiveOrganizations();
  const profile = Option.getOrNull(AsyncResult.value(useAtomValue(cabricodeAccount.profileAtom)));
  const [pending, setPending] = useState(false);

  const run = (title: string, request: () => Promise<unknown>) => {
    setPending(true);
    void request()
      .catch((error: unknown) => Dialog.alert(title, failureMessage(error)))
      .finally(() => setPending(false));
  };

  return (
    <>
      <ProfileSectionHeader>{gt`Account`}</ProfileSectionHeader>
      {user ? <ProfileRow title={user.email} subtitle={profile?.name ?? user.name} /> : null}
      <ProfileButtonRow
        label={gt`Name, password and keys`}
        disabled={pending}
        onPress={props.onSecurity}
      />
      <ProfileRow
        title={currentCloudHost() ?? ""}
        subtitle={gt`Your organization's CabriCode address`}
      />
      <ProfileButtonRow
        label={gt`Change the address`}
        disabled={pending}
        onPress={props.onChangeAddress}
      />
      {dashboardUrl === undefined ? null : (
        <ProfileButtonRow
          label={gt`Open dashboard`}
          disabled={pending}
          onPress={() => void tryOpenExternalUrl(dashboardUrl)}
        />
      )}
      <ProfileButtonRow
        label={gt`Sign out`}
        destructive
        disabled={pending}
        onPress={() =>
          void Dialog.confirm({
            title: gt`Sign out?`,
            message: gt`Servers reached through this account are removed from this device.`,
            confirmText: gt`Sign out`,
            destructive: true,
            onConfirm: () => run(gt`Could not sign out`, signOutOfCloud),
          })
        }
      />
      {organizations.length ? (
        <>
          <ProfileSectionHeader>{gt`Organizations`}</ProfileSectionHeader>
          <View className="px-2 pt-2">
            <ListSection separated>
              {organizations.map(({ id, name, suspendedAt }) => (
                <ListChoiceRow
                  key={id}
                  label={name}
                  {...(suspendedAt === null ? {} : { description: gt`Suspended` })}
                  selected={id === active?.id}
                  disabled={pending || suspendedAt !== null}
                  onPress={() => {
                    if (id === active?.id) return;
                    run(gt`Could not switch organization`, () =>
                      changeOrganization(() =>
                        runAccountCommand(cabricodeAccount.setActiveOrg, id),
                      ),
                    );
                  }}
                />
              ))}
            </ListSection>
          </View>
          {/* The server decides for itself; this only hides a form it would refuse. */}
          {active?.role === "owner" || active?.role === "admin" ? (
            <ProfileButtonRow
              label={gt`Invite member`}
              disabled={pending}
              onPress={props.onInvite}
            />
          ) : null}
          {active ? (
            <ProfileButtonRow
              label={gt`Leave ${{ organization: active.name }}`}
              destructive
              disabled={pending}
              onPress={() =>
                void Dialog.confirm({
                  title: gt`Leave ${{ organization: active.name }}?`,
                  message: gt`Machines you linked in this organization go offline in ${{ product: "CabriCode Cloud" }} until you link them again. You need a new invitation to come back.`,
                  confirmText: gt`Leave organization`,
                  destructive: true,
                  onConfirm: () =>
                    run(gt`Could not leave the organization`, () =>
                      changeOrganization(() =>
                        runAccountCommand(cabricodeAccount.leaveOrg, active.id),
                      ),
                    ),
                })
              }
            />
          ) : null}
        </>
      ) : null}
    </>
  );
}

function SignedOutView() {
  const host = currentCloudHost();
  const [changing, setChanging] = useState(false);
  if (host === null) return <CloudAddressForm />;
  if (changing) return <CloudAddressForm onBack={() => setChanging(false)} />;
  return (
    <SheetFormScrollView>
      <SignInForm host={host} onChangeAddress={() => setChanging(true)} />
    </SheetFormScrollView>
  );
}

function SignInForm(props: { readonly host: string; readonly onChangeAddress: () => void }) {
  const gt = useGT();
  const { pending, problem, run } = useRequest();
  const opened = useRef(false);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- opens the web app sign-in page once when the sign-in sheet presents
  useEffect(() => {
    if (opened.current) return;
    opened.current = true;
    void run(() => signInInBrowser());
  }, [run]);

  return (
    <View className="gap-3">
      <Text className="text-sm text-foreground-muted">
        {gt`Sign in once to connect to all your computers.`}
      </Text>
      {problem ? <ErrorBanner message={problem} /> : null}
      <Button
        label={gt`Sign in`}
        tone="primary"
        fullWidth
        loading={pending}
        onPress={() => void run(() => signInInBrowser())}
      />
      <ProviderSignInButtons request={{ pending, run }} />
      <Button
        label={gt`Change the address (${{ host: props.host }})`}
        tone="text"
        fullWidth
        disabled={pending}
        onPress={props.onChangeAddress}
      />
    </View>
  );
}

function ProviderSignInButtons(props: {
  readonly request: Pick<ReturnType<typeof useRequest>, "pending" | "run">;
}) {
  const gt = useGT();
  // The password still works when this read fails, so there is nothing to report.
  const providers = AsyncResult.getOrElse(
    useAtomValue(cabricodeAccount.ssoProvidersAtom),
    () => [],
  );
  const { pending, run } = props.request;
  return providers.map(({ providerId, displayName }) => (
    <Button
      key={providerId}
      label={gt`Continue with ${{ provider: displayName }}`}
      fullWidth
      disabled={pending}
      onPress={() => void run(() => signInInBrowser(providerId))}
    />
  ));
}
