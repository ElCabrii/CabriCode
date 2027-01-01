import { CLOUD_ADDRESS_PROBLEMS } from "@t3tools/client-runtime/state/cabricodeAccount";
import { buildCloudAddressLink, cloudAddressHost } from "@t3tools/shared/cabricodeCloudAddress";
import { T, useGT, useMessages, Var } from "gt-react";
import { type SubmitEvent, useId, useState } from "react";

import { hasCloudPublicConfig, resolveCloudPublicConfig } from "../../cloud/publicConfig";
import { isElectron } from "../../env";
import { AuthError } from "../auth/CloudAuthForm";
import { SettingsRow } from "../settings/settingsLayout";
import { useSearchableSetting } from "../settings/settingsSearch";
import { Button, InlineButton } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Label } from "../ui/label";

const managedBy = () => window.desktopBridge?.connectConfig?.managedBy;

/** The desktop app asks for its cloud's address, unless a managed policy fixes it or allows none. */
export const canEnterCloudAddress = (): boolean =>
  window.desktopBridge?.cloudAuth?.setAddress !== undefined && managedBy() === undefined;

const currentHost = (): string | null => {
  const { relayUrl } = resolveCloudPublicConfig();
  return relayUrl === null ? null : cloudAddressHost(relayUrl);
};

/** On success the desktop app reloads this window and opens the sign-in page. */
function useCloudAddressForm() {
  const gt = useGT();
  const m = useMessages();
  const [address, setAddress] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submit = async (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    const save = window.desktopBridge?.cloudAuth?.setAddress;
    if (pending || !save) return;
    setPending(true);
    setError(null);
    try {
      const result = await save(address);
      if (result === "ok") return;
      setError(
        result === "managed"
          ? gt`Your organization sets this address.`
          : m(CLOUD_ADDRESS_PROBLEMS[result]),
      );
    } catch {
      setError(gt`Could not save the address. Try again.`);
    }
    setPending(false);
  };
  return { address, setAddress, pending, error, submit };
}

function CloudAddressField({ form }: { readonly form: ReturnType<typeof useCloudAddressForm> }) {
  const gt = useGT();
  const id = useId();
  return (
    <div className="space-y-2">
      <Label htmlFor={id}>{gt`Your organization's CabriCode address`}</Label>
      <Input
        id={id}
        nativeInput
        required
        autoFocus
        autoCapitalize="none"
        autoComplete="url"
        inputMode="url"
        spellCheck={false}
        placeholder="code.example.com"
        disabled={form.pending}
        value={form.address}
        onChange={(event) => form.setAddress(event.currentTarget.value)}
      />
      <AuthError>{form.error}</AuthError>
    </div>
  );
}

/** The address as a step of a page, such as the desktop app's first one. */
export function CloudAddressForm() {
  const gt = useGT();
  const form = useCloudAddressForm();
  return (
    <form className="grid gap-4" onSubmit={(event) => void form.submit(event)}>
      <CloudAddressField form={form} />
      <Button type="submit" size="lg" disabled={form.pending}>
        {form.pending ? gt`Checking…` : gt`Continue`}
      </Button>
    </form>
  );
}

export function CloudAddressDialog({
  open,
  onOpenChange,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPopup>
        <CloudAddressDialogForm onCancel={() => onOpenChange(false)} />
      </DialogPopup>
    </Dialog>
  );
}

function CloudAddressDialogForm({ onCancel }: { readonly onCancel: () => void }) {
  const gt = useGT();
  const form = useCloudAddressForm();
  const host = currentHost();
  return (
    <form className="contents" onSubmit={(event) => void form.submit(event)}>
      <DialogHeader>
        <DialogTitle>
          {host === null ? gt`Sign in to CabriCode Cloud` : gt`Change the address`}
        </DialogTitle>
        <DialogDescription>
          {host === null
            ? gt`Ask the person who invited you if you don't know the address.`
            : gt`You will be signed out of ${{ host }}, and its environments leave this app.`}
        </DialogDescription>
      </DialogHeader>
      <DialogPanel>
        <CloudAddressField form={form} />
      </DialogPanel>
      <DialogFooter>
        <Button variant="outline" disabled={form.pending} onClick={onCancel}>
          <T>Cancel</T>
        </Button>
        <Button type="submit" disabled={form.pending}>
          {form.pending ? gt`Checking…` : gt`Continue`}
        </Button>
      </DialogFooter>
    </form>
  );
}

/** Which cloud the account belongs to, in the account dialog. */
export function CloudAddressLine() {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const host = currentHost();
  if (host === null) return null;
  return (
    <p className="mr-auto flex min-w-0 items-center gap-2 text-xs text-muted-foreground">
      <span className="truncate">{host}</span>
      {canEnterCloudAddress() ? (
        <InlineButton aria-label={gt`Change the address`} onClick={() => setOpen(true)}>
          <T>Change</T>
        </InlineButton>
      ) : null}
      <CloudAddressDialog open={open} onOpenChange={setOpen} />
    </p>
  );
}

/** Settings row of the desktop app, signed in or not. */
export function CloudAddressRow() {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const [open, setOpen] = useState(false);
  const organization = managedBy();
  if (window.desktopBridge?.cloudAuth?.setAddress === undefined) return null;
  const host = currentHost();
  const enterAddress = gt`Enter your organization's address to sign in.`;
  return (
    <SettingsRow
      {...searchableSetting("cloud-address")}
      description={host ?? (organization === undefined ? enterAddress : undefined)}
      managed={
        organization === undefined
          ? undefined
          : host === null
            ? gt`${{ organization }}'s policy does not allow CabriCode Cloud.`
            : gt`${{ organization }} sets this address.`
      }
      control={
        organization === undefined ? (
          <>
            <Button size="xs" variant="outline" onClick={() => setOpen(true)}>
              {host === null ? <T>Enter address</T> : <T>Change</T>}
            </Button>
            <CloudAddressDialog open={open} onOpenChange={setOpen} />
          </>
        ) : null
      }
    />
  );
}

/** On the hosted web app: what to enter in the desktop and phone apps. */
export function AppAddressHint() {
  const { relayUrl } = resolveCloudPublicConfig();
  if (isElectron || relayUrl === null || !hasCloudPublicConfig()) return null;
  return (
    <p className="text-xs text-muted-foreground">
      <T>
        The desktop and phone apps ask for your organization's address. Enter{" "}
        <Var>
          <strong className="font-medium text-foreground select-all">
            {cloudAddressHost(relayUrl)}
          </strong>
        </Var>
        .
      </T>{" "}
      <a
        className="underline underline-offset-2 hover:text-foreground"
        href={buildCloudAddressLink(relayUrl)}
      >
        <T>Open the app with this address</T>
      </a>
    </p>
  );
}
