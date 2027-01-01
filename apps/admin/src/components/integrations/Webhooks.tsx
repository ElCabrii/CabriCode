import {
  CABRICODE_BUDGET_EVENTS,
  CABRICODE_ISSUE_EVENTS,
  type CabriCodeWebhook,
  type CabriCodeWebhookFormat,
} from "@t3tools/contracts/cabricodeAdmin";
import { useMutation, useQuery } from "@tanstack/react-query";
import { PlusIcon } from "lucide-react";
import { useState } from "react";

import { useOrgFilter } from "../../lib/admin";
import { callAdmin, errorMessage } from "../../lib/adminApi";
import { list, text } from "../../lib/formFields";
import { webhooksQuery } from "../../lib/queries";
import { ConfirmButton } from "../ConfirmButton";
import { FormDialog } from "../FormDialog";
import { QueryState } from "../QueryState";
import { Timestamp } from "../Timestamp";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Checkbox, Field, Input, NameField } from "../ui/field";
import { Select, type SelectOption } from "../ui/select";
import { Cell, EmptyRow, Table } from "../ui/table";
import { toast } from "../ui/toast";
import { HolderName, holderOf, HolderSelect } from "./Holder";
import { type NewSecret, SecretNotice } from "./SecretNotice";
import { DeliveriesDialog } from "./WebhookDeliveries";

const COLUMNS = ["Webhook", "Scope", "Events", "Status", "Failures", "Last delivered", ""];
const EVENT = String.raw`(\*|[a-z0-9_]+(\.[a-z0-9_]+)*(\.\*)?)`;

const PRESETS = [
  { label: "All events", events: ["*"] },
  { label: "Budget alerts", events: CABRICODE_BUDGET_EVENTS },
  {
    label: "Issues and agents",
    events: [
      ...CABRICODE_ISSUE_EVENTS,
      "issue.dispatch_finished",
      "issue.dispatch_failed",
      "issue.dispatch_lost",
    ],
  },
];

const FORMATS: ReadonlyArray<SelectOption<CabriCodeWebhookFormat>> = [
  { value: "json", label: "Signed JSON" },
  { value: "slack", label: "Slack message" },
];

/** Adds to what was typed, except that `*` stands alone. */
export const withPreset = (typed: string, events: ReadonlyArray<string>) =>
  events.includes("*")
    ? "*"
    : [
        ...new Set([
          ...typed.split(/[\s,]+/u).filter((event) => event && event !== "*"),
          ...events,
        ]),
      ].join(", ");

const webhookFields = (fields: FormData) => ({
  name: text(fields, "name"),
  url: text(fields, "url"),
  events: list(fields, "events"),
  enabled: fields.has("enabled"),
});

export const createWebhook = (fields: FormData) =>
  callAdmin((client) =>
    client.webhooks.create({
      payload: {
        orgId: holderOf(fields),
        ...webhookFields(fields),
        format: text(fields, "format") === "slack" ? "slack" : "json",
      },
    }),
  );
export const updateWebhook = (webhookId: string, fields: FormData) =>
  callAdmin((client) =>
    client.webhooks.update({ params: { webhookId }, payload: webhookFields(fields) }),
  );
export const deleteWebhook = (webhookId: string) =>
  callAdmin((client) => client.webhooks.delete({ params: { webhookId } }));
export const testWebhook = (webhookId: string) =>
  callAdmin((client) => client.webhooks.test({ params: { webhookId } }));

export function WebhookFields({ webhook }: { readonly webhook?: CabriCodeWebhook }) {
  const [events, setEvents] = useState(webhook?.events.join(", ") ?? "*");
  const [format, setFormat] = useState(webhook?.format ?? "json");
  return (
    <>
      <NameField defaultValue={webhook?.name} />
      <div className="flex flex-col gap-1.5">
        {!webhook && (
          <Select
            label="Format"
            name="format"
            options={FORMATS}
            value={format}
            onChange={setFormat}
          />
        )}
        {format === "slack" && (
          <p className="text-xs text-muted-foreground">
            For the incoming webhook of a Slack channel, or of any chat that reads the same. It gets
            a short message for handoffs, budgets, invitations, dispatches and member changes, and
            nothing else. Who knows the URL can post there, and administrators see it here.
          </p>
        )}
      </div>
      <Field label="URL">
        <Input
          name="url"
          type="url"
          className="font-mono"
          defaultValue={webhook?.url}
          required
          maxLength={2048}
          placeholder={
            format === "slack"
              ? "https://hooks.slack.com/services/…"
              : "https://siem.example.com/ingest"
          }
          autoComplete="off"
        />
      </Field>
      <div className="flex flex-col gap-1.5">
        <Field label="Events, separated by commas">
          <Input
            name="events"
            className="font-mono"
            value={events}
            onValueChange={setEvents}
            required
            pattern={String.raw`[\s,]*${EVENT}([\s,]+${EVENT})*[\s,]*`}
            title="For example *, or member.*, session.created"
            autoComplete="off"
          />
        </Field>
        <div role="group" aria-label="Event presets" className="flex flex-wrap gap-1.5">
          {PRESETS.map((preset) => (
            <Button
              key={preset.label}
              type="button"
              size="sm"
              onClick={() => setEvents(withPreset(events, preset.events))}
            >
              {preset.label}
            </Button>
          ))}
        </div>
        <p className="text-xs text-muted-foreground">
          The actions of the audit log: <code>*</code> is all of them, <code>member.*</code> all
          that start with “member.”. Budgets send <code>analytics.budget_warning</code> and{" "}
          <code>analytics.budget_exceeded</code>. What happens to issues is not in the audit log, so{" "}
          <code>*</code> leaves it out: name <code>issue.created</code>,{" "}
          <code>issue.state_changed</code>, <code>issue.commented</code> or{" "}
          <code>issue.dispatch_waiting</code>, or <code>issue.*</code> for all.
        </p>
      </div>
      <Checkbox
        name="enabled"
        defaultChecked={webhook?.enabled ?? true}
        label="Enabled: send events as they happen"
      />
    </>
  );
}

function Status({ webhook: { enabled, failureCount } }: { readonly webhook: CabriCodeWebhook }) {
  if (!enabled) return <Badge dot>Disabled</Badge>;
  return failureCount > 0 ? (
    <Badge tone="danger" dot>
      Failing
    </Badge>
  ) : (
    <Badge tone="success" dot>
      Active
    </Badge>
  );
}

function Actions({ webhook }: { readonly webhook: CabriCodeWebhook }) {
  const { id, name } = webhook;
  const test = useMutation({
    mutationFn: () => testWebhook(id),
    onSuccess: ({ ok, statusCode, error }) =>
      ok
        ? toast.success(`${name} answered the test with HTTP ${statusCode}`)
        : toast.error(`The test of ${name} failed: ${error}`),
    onError: (error) => toast.error(errorMessage(error)),
  });
  return (
    <div className="flex justify-end gap-2">
      <Button
        size="sm"
        aria-label={`Test ${name}`}
        disabled={test.isPending}
        onClick={() => test.mutate()}
      >
        {test.isPending ? "Testing…" : "Test"}
      </Button>
      <DeliveriesDialog webhook={webhook} />
      <FormDialog
        label="Edit"
        accessibleLabel={`Edit ${name}`}
        size="sm"
        title={`Edit ${name}`}
        description="Its format, scope and signing secret stay as they are. Add another webhook for a different format."
        submitLabel="Save"
        successMessage="Webhook updated"
        onSubmit={(fields) => updateWebhook(id, fields)}
      >
        <WebhookFields webhook={webhook} />
      </FormDialog>
      <ConfirmButton
        label="Delete"
        accessibleLabel={`Delete ${name}`}
        variant="danger"
        title={`Delete ${name}?`}
        description="Events still waiting are not sent, and its delivery history goes with it. To pause it instead, disable it."
        successMessage="Webhook deleted"
        onConfirm={() => deleteWebhook(id)}
      />
    </div>
  );
}

export function Webhooks() {
  const [orgId] = useOrgFilter();
  const webhooks = useQuery(webhooksQuery(orgId));
  const [created, setCreated] = useState<NewSecret>();
  return (
    <section aria-label="Webhooks" className="flex flex-col gap-3">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <p className="max-w-prose text-muted-foreground">
          Each event of the audit log is sent as signed JSON to the address you choose, such as your
          SIEM. A Slack channel gets the few that people act on, as short messages.
        </p>
        <FormDialog
          label="Add webhook"
          icon={<PlusIcon aria-hidden />}
          variant="primary"
          title="Add a webhook"
          description="One that gets signed JSON shows its signing secret once it is added."
          successMessage="Webhook added"
          onSubmit={createWebhook}
          onSaved={({ webhook, secret }) =>
            // Slack checks no signature.
            setCreated(
              webhook.format === "json"
                ? { label: `Signing secret of ${webhook.name}`, secret }
                : undefined,
            )
          }
        >
          <HolderSelect />
          <WebhookFields />
        </FormDialog>
      </div>
      {created && (
        <SecretNotice
          shown={created}
          hint="The receiver needs it to check the X-CabriCode-Signature-256 header."
          onDismiss={() => setCreated(undefined)}
        />
      )}
      <QueryState query={webhooks}>
        {(rows) => (
          <Table label="Webhooks" columns={COLUMNS}>
            {rows.length === 0 && (
              <EmptyRow columns={COLUMNS.length}>No webhook yet. Events stay here.</EmptyRow>
            )}
            {rows.map((webhook) => (
              <tr key={webhook.id}>
                <Cell className="min-w-56">
                  <div className="flex items-center gap-1.5 font-medium">
                    {webhook.name}
                    {webhook.format === "slack" && <Badge>Slack</Badge>}
                  </div>
                  <div className="font-mono text-xs break-all text-muted-foreground">
                    {webhook.url}
                  </div>
                </Cell>
                <Cell>
                  <HolderName orgId={webhook.orgId} />
                </Cell>
                <Cell>
                  <div className="flex flex-wrap gap-1">
                    {webhook.events.map((event) => (
                      <Badge key={event} mono>
                        {event}
                      </Badge>
                    ))}
                  </div>
                </Cell>
                <Cell>
                  <Status webhook={webhook} />
                </Cell>
                <Cell className="tabular-nums">{webhook.failureCount}</Cell>
                <Cell className="text-muted-foreground">
                  {webhook.lastDeliveredAt === null ? (
                    "Never"
                  ) : (
                    <Timestamp value={webhook.lastDeliveredAt} />
                  )}
                </Cell>
                <Cell>
                  <Actions webhook={webhook} />
                </Cell>
              </tr>
            ))}
          </Table>
        )}
      </QueryState>
    </section>
  );
}
