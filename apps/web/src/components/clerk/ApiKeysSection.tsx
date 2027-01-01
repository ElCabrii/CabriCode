import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { API_DOCS_URL, API_KEY_LIFETIMES } from "@t3tools/client-runtime/state/cabricodeAccount";
import {
  CABRICODE_API_KEY_NAME_MAX_LENGTH,
  type CabriCodeApiKey,
} from "@t3tools/contracts/cabricodeCloud";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg, T, useGT, useMessages } from "gt-react";
import { CopyIcon, KeyRoundIcon } from "lucide-react";
import { useId, useState } from "react";

import { cabricodeAccount, runAccountCommand } from "../../cloud/cabricodeAccount";
import { requestConfirmDialog } from "../../confirmDialog";
import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { useClientSettings } from "../../hooks/useSettings";
import { formatDateTimeTimestamp } from "../../timestampFormat";
import { AuthError, AuthField, AuthForm, useAuthSubmit } from "../auth/CloudAuthForm";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { ClerkUserProfileRow } from "./ClerkUserProfilePage";

export function ApiKeysSection() {
  const result = useAtomValue(cabricodeAccount.apiKeysAtom);
  const refresh = useAtomRefresh(cabricodeAccount.apiKeysAtom);
  const keys = Option.getOrNull(AsyncResult.value(result));
  const [creating, setCreating] = useState(false);
  /** Lives here only, until the person is done with it. */
  const [created, setCreated] = useState<string | null>(null);

  return (
    <section className="border-t py-4">
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0">
          <h3 className="text-sm leading-4.5 font-medium">
            <T>API keys</T>
          </h3>
          <p className="mt-1 text-xs leading-4.5 text-muted-foreground">
            <T>
              For scripts and other tools. A key acts as you, in every organization you belong to.{" "}
              <a className="underline" href={API_DOCS_URL} target="_blank" rel="noreferrer">
                How to use the API
              </a>
            </T>
          </p>
        </div>
        {creating ? null : (
          <Button
            size="sm"
            variant="outline"
            onClick={() => {
              setCreated(null);
              setCreating(true);
            }}
          >
            <T>Create API key</T>
          </Button>
        )}
      </div>

      {creating ? (
        <ApiKeyForm
          onClose={(key) => {
            setCreated(key);
            setCreating(false);
          }}
        />
      ) : null}
      {created === null ? null : <CreatedKey value={created} onDone={() => setCreated(null)} />}

      {keys === null && result.waiting ? (
        <p className="mt-2 text-xs text-muted-foreground" role="status">
          <T>Loading…</T>
        </p>
      ) : null}
      {AsyncResult.isFailure(result) && !result.waiting ? (
        <div className="mt-2 flex items-center gap-2" role="alert">
          <p className="text-xs text-destructive">
            <T>Could not load your API keys.</T>
          </p>
          <Button size="sm" variant="outline" onClick={refresh}>
            <T>Try again</T>
          </Button>
        </div>
      ) : null}
      {keys?.length ? (
        <ul className="mt-2">
          {keys.map((apiKey) => (
            <ApiKeyRow key={apiKey.id} apiKey={apiKey} />
          ))}
        </ul>
      ) : null}
    </section>
  );
}

function ApiKeyForm({ onClose }: { readonly onClose: (key: string | null) => void }) {
  const gt = useGT();
  const m = useMessages();
  const expiryId = useId();
  const submit = useAuthSubmit();
  const [name, setName] = useState("");
  const [lifetime, setLifetime] = useState(1);
  const create = async () => {
    const { days } = API_KEY_LIFETIMES[lifetime]!;
    onClose(
      await runAccountCommand(cabricodeAccount.createApiKey, {
        name: name.trim(),
        ...(days === null ? {} : { expiresInDays: days }),
      }),
    );
  };
  return (
    <AuthForm
      submit={submit}
      submitLabel={submit.pending ? gt`Creating…` : gt`Create API key`}
      onSubmit={create}
      secondaryAction={
        <Button variant="outline" disabled={submit.pending} onClick={() => onClose(null)}>
          <T>Cancel</T>
        </Button>
      }
    >
      <AuthField
        label={gt`Name`}
        placeholder={gt`What you use it for`}
        autoComplete="off"
        autoFocus
        maxLength={CABRICODE_API_KEY_NAME_MAX_LENGTH}
        value={name}
        onChange={(event) => setName(event.currentTarget.value)}
      />
      <div className="space-y-2">
        <Label htmlFor={expiryId}>
          <T>Works for</T>
        </Label>
        <Select
          value={String(lifetime)}
          onValueChange={(value) => {
            if (value !== null) setLifetime(Number(value));
          }}
        >
          <SelectTrigger id={expiryId}>
            <SelectValue>{m(API_KEY_LIFETIMES[lifetime]!.label)}</SelectValue>
          </SelectTrigger>
          <SelectPopup alignItemWithTrigger={false}>
            {API_KEY_LIFETIMES.map(({ label }, index) => (
              <SelectItem key={label} value={String(index)}>
                {m(label)}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      </div>
    </AuthForm>
  );
}

function CreatedKey({ value, onDone }: { readonly value: string; readonly onDone: () => void }) {
  const gt = useGT();
  const { copyToClipboard, isCopied } = useCopyToClipboard({
    target: {
      target: "API key",
      unavailableMessage: msg("Clipboard API is unavailable while copying the API key."),
      failureMessage: msg("Failed to copy the API key to the clipboard."),
    },
  });
  return (
    <div className="mt-4 space-y-1.5" role="status">
      <p className="text-xs leading-4.5 text-muted-foreground">
        <T>Copy your new key now. It is not shown again.</T>
      </p>
      <div className="flex items-center gap-2">
        <Input
          readOnly
          aria-label={gt`New API key`}
          value={value}
          onFocus={(event) => event.currentTarget.select()}
        />
        <Button type="button" variant="outline" onClick={() => copyToClipboard(value, undefined)}>
          <CopyIcon />
          {isCopied ? gt`Copied` : gt`Copy`}
        </Button>
        <Button type="button" variant="ghost" onClick={onDone}>
          <T>Done</T>
        </Button>
      </div>
    </div>
  );
}

function ApiKeyRow({ apiKey }: { readonly apiKey: CabriCodeApiKey }) {
  const gt = useGT();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const submit = useAuthSubmit();
  const name = apiKey.name || gt`Unnamed key`;
  const revoke = async () => {
    const confirmed = await requestConfirmDialog(
      gt`Revoke the key “${{ name }}”? Whatever uses it stops working at once.`,
      { variant: "destructive" },
    );
    if (!confirmed) return;
    await submit.run(() => runAccountCommand(cabricodeAccount.revokeApiKey, apiKey.id));
  };
  const date = (value: string) => formatDateTimeTimestamp(value, timestampFormat);
  const facts = [
    apiKey.lastUsedAt === null
      ? gt`Never used`
      : gt`Last used ${{ date: date(apiKey.lastUsedAt) }}`,
    apiKey.expiresAt === null
      ? gt`Does not expire`
      : gt`Expires ${{ date: date(apiKey.expiresAt) }}`,
  ];
  return (
    <ClerkUserProfileRow icon={<KeyRoundIcon className="size-4" />}>
      <div className="flex items-start gap-4">
        <div className="min-w-0 flex-1">
          <h4 dir="auto" className="line-clamp-2 text-sm leading-4.5 font-medium break-words">
            {name}
          </h4>
          <p className="mt-1 text-xs leading-4.5 text-muted-foreground">
            <span className="font-mono">{apiKey.start}…</span> · {facts.join(" · ")}
          </p>
        </div>
        <Button
          size="sm"
          variant="destructive-outline"
          aria-label={gt`Revoke the key ${{ name }}`}
          disabled={submit.pending}
          onClick={() => void revoke()}
        >
          <T>Revoke</T>
        </Button>
      </div>
      <AuthError>{submit.error}</AuthError>
    </ClerkUserProfileRow>
  );
}
