import type { CabriCodeOrgSecret } from "@t3tools/contracts/cabricodeAdmin";
import type { CabriCodeOrgId } from "@t3tools/contracts/cabricodeCloud";
import { useQuery } from "@tanstack/react-query";
import { PlusIcon } from "lucide-react";
import * as Redacted from "effect/Redacted";

import { callAdmin } from "../../lib/adminApi";
import { rawText, text } from "../../lib/formFields";
import { orgSecretsQuery, teamsQuery } from "../../lib/queries";
import { ConfirmButton } from "../ConfirmButton";
import { FormDialog } from "../FormDialog";
import { QueryState } from "../QueryState";
import { Timestamp } from "../Timestamp";
import { Field, Input } from "../ui/field";
import { Select } from "../ui/select";
import { Cell, EmptyRow, Table } from "../ui/table";

const COLUMNS = ["Name", "For", "Saved", ""];

/** Replaces the one of the same name of the organization, or of the team. */
export const saveOrgSecret = (orgId: CabriCodeOrgId, fields: FormData) =>
  callAdmin((client) =>
    client.sandboxesAdmin.saveSecret({
      params: { orgId },
      payload: {
        teamId: text(fields, "teamId") || null,
        envVarName: text(fields, "envVarName").toUpperCase(),
        secret: Redacted.make(rawText(fields, "secret")),
      },
    }),
  );
export const deleteOrgSecret = (orgId: CabriCodeOrgId, secretId: string) =>
  callAdmin((client) => client.sandboxesAdmin.deleteSecret({ params: { orgId, secretId } }));

function SecretFields({
  orgId,
  secret,
}: {
  readonly orgId: CabriCodeOrgId;
  readonly secret?: CabriCodeOrgSecret;
}) {
  const teams = useQuery({ ...teamsQuery(orgId), enabled: secret === undefined });
  return (
    <>
      {secret === undefined ? (
        <>
          <Field label="Environment variable">
            <Input
              name="envVarName"
              required
              maxLength={64}
              pattern="[A-Za-z][A-Za-z0-9_]+"
              title="2 to 64 letters, digits and _, starting with a letter"
              placeholder="NPM_TOKEN"
              className="font-mono"
              autoComplete="off"
              spellCheck={false}
            />
          </Field>
          <Select
            label="For"
            name="teamId"
            options={[
              { value: "", label: "Everyone in the organization" },
              ...(teams.data ?? []).map(({ id, name }) => ({ value: id, label: name })),
            ]}
            defaultValue=""
          />
          {teams.isError && (
            <p className="text-xs text-muted-foreground">Could not load the teams.</p>
          )}
        </>
      ) : (
        <>
          <input type="hidden" name="envVarName" value={secret.envVarName} />
          <input type="hidden" name="teamId" value={secret.teamId ?? ""} />
        </>
      )}
      <Field label="Value">
        <Input name="secret" type="password" required maxLength={4096} autoComplete="off" />
      </Field>
    </>
  );
}

export function SandboxSecrets({
  orgId,
  readOnly,
}: {
  readonly orgId: CabriCodeOrgId;
  readonly readOnly: boolean;
}) {
  const secrets = useQuery(orgSecretsQuery(orgId));
  return (
    <section aria-label="Sandbox secrets" className="flex flex-col gap-3">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <p className="max-w-prose text-muted-foreground">
          Environment variables for the sandboxes of templates that take them. They are encrypted
          and never shown again. A person's own key of the same name wins, then the secret of their
          team, then the one of the organization.
        </p>
        {!readOnly && (
          <FormDialog
            label="Add secret"
            icon={<PlusIcon aria-hidden />}
            variant="primary"
            title="Add a secret"
            description="Whoever works in a sandbox that gets it can read it. Give it no more rights than they need."
            successMessage="Secret saved"
            onSubmit={(fields) => saveOrgSecret(orgId, fields)}
          >
            <SecretFields orgId={orgId} />
          </FormDialog>
        )}
      </div>
      <QueryState query={secrets}>
        {(rows) => (
          <Table label="Sandbox secrets" columns={COLUMNS}>
            {rows.length === 0 && <EmptyRow columns={COLUMNS.length}>No secret yet.</EmptyRow>}
            {rows.map((secret) => (
              <tr key={secret.id}>
                <Cell className="font-mono text-xs wrap-anywhere">{secret.envVarName}</Cell>
                <Cell>{secret.teamName ?? "Everyone"}</Cell>
                <Cell>
                  <Timestamp value={secret.updatedAt} />
                </Cell>
                <Cell>
                  {!readOnly && (
                    <div className="flex justify-end gap-2">
                      <FormDialog
                        label="Replace"
                        accessibleLabel={`Replace ${secret.envVarName}`}
                        size="sm"
                        title={`Replace ${secret.envVarName}`}
                        description="Sandboxes that run already keep the old value."
                        submitLabel="Save"
                        successMessage="Secret replaced"
                        onSubmit={(fields) => saveOrgSecret(orgId, fields)}
                      >
                        <SecretFields orgId={orgId} secret={secret} />
                      </FormDialog>
                      <ConfirmButton
                        label="Delete"
                        accessibleLabel={`Delete ${secret.envVarName}`}
                        variant="danger"
                        title={`Delete ${secret.envVarName}?`}
                        description="Sandboxes launched from now on no longer get it. Those that run keep it, so replace a leaked one where it was issued."
                        successMessage="Secret deleted"
                        onConfirm={() => deleteOrgSecret(orgId, secret.id)}
                      />
                    </div>
                  )}
                </Cell>
              </tr>
            ))}
          </Table>
        )}
      </QueryState>
    </section>
  );
}
