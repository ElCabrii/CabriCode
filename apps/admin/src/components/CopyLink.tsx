import { CopyButton } from "./CopyButton";
import { Field, Input } from "./ui/field";

const INVITATION_HINT =
  "Send it to them. It opens in the CabriCode web app and is not shown again.";

export function CopyLink({
  label,
  url,
  hint = INVITATION_HINT,
}: {
  readonly label: string;
  readonly url: string;
  readonly hint?: string;
}) {
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-end gap-2">
        <Field label={label} className="flex-1">
          <Input
            readOnly
            value={url}
            className="font-mono text-xs"
            onFocus={(event) => event.currentTarget.select()}
          />
        </Field>
        <CopyButton text={url} successMessage="Link copied to clipboard" />
      </div>
      <p className="text-xs text-muted-foreground">{hint}</p>
    </div>
  );
}
