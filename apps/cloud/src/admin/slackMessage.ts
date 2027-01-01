import { and, eq } from "drizzle-orm";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type { CloudDatabase } from "../db.ts";
import { displayNameOf } from "../multiplayer/displayName.ts";
import { environmentLinks, teams } from "../persistence/schema.ts";
import { organization, user } from "../persistence/auth-schema.ts";

/** What a channel gets to read. The rest of the audit log would only bury it. */
export const SLACK_ACTIONS: ReadonlySet<string> = new Set([
  "analytics.budget_exceeded",
  "analytics.budget_warning",
  "handoff.created",
  "invitation.accepted",
  "invitation.created",
  "issue.dispatch_cancelled",
  "issue.dispatched",
  "member.added",
  "member.left",
  "member.removed",
  "member.role_changed",
]);

const Text = Schema.optional(Schema.NullOr(Schema.String));
const decodeEntry = Schema.decodeUnknownOption(
  Schema.Struct({
    action: Schema.String,
    orgId: Text,
    actorUserId: Text,
    targetId: Text,
    metadata: Schema.Struct({
      name: Text,
      scopeLabel: Text,
      percentUsed: Schema.optional(Schema.Number),
      toUserId: Text,
      toTeamId: Text,
      email: Text,
      role: Text,
      from: Text,
      to: Text,
      environmentId: Text,
    }),
  }),
);

/** As Slack asks for it, so that no name can mention a whole channel or hide a link. */
const escapeSlack = (text: string) =>
  text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
const strong = (text: string) => `*${escapeSlack(text.replaceAll("*", ""))}*`;

/** One line for a person, from the same audit log entry that other webhooks get as it is. */
export const slackTextOf = async (db: CloudDatabase, payload: unknown): Promise<string> => {
  const entry = Option.getOrUndefined(decodeEntry(payload));
  if (!entry) return "Something happened in CabriCode.";
  const { action, orgId, actorUserId, targetId, metadata } = entry;
  const person = async (id: string | null | undefined) => {
    const [found] = id
      ? await db.select({ name: user.name }).from(user).where(eq(user.id, id))
      : [];
    return found ? strong(displayNameOf(found.name)) : "Someone";
  };
  const actor = () => person(actorUserId);
  const as = metadata.role ? ` as ${escapeSlack(metadata.role)}` : "";

  const describe = async (): Promise<string> => {
    switch (action) {
      case "webhook.test":
        return `${await actor()} sent a test. This channel gets handoffs, budgets, invitations, dispatches and member changes.`;
      case "analytics.budget_warning":
      case "analytics.budget_exceeded":
        return `The budget ${strong(metadata.name ?? "")} for ${strong(metadata.scopeLabel ?? "")} is ${metadata.percentUsed ?? 0}% used this month.`;
      case "handoff.created": {
        const [team] = metadata.toTeamId
          ? await db.select({ name: teams.name }).from(teams).where(eq(teams.id, metadata.toTeamId))
          : [];
        const to = team ? `the team ${strong(team.name)}` : await person(metadata.toUserId);
        return `${await actor()} handed a conversation to ${to}.`;
      }
      case "invitation.created":
        return `${await actor()} invited ${strong(metadata.email ?? "someone")}${as}.`;
      case "invitation.accepted":
        return `${await actor()} accepted an invitation.`;
      case "issue.dispatched": {
        const [machine] = metadata.environmentId
          ? await db
              .select({ label: environmentLinks.environmentLabel })
              .from(environmentLinks)
              .where(
                and(
                  eq(environmentLinks.environmentId, metadata.environmentId),
                  // Another org may have a machine of the same id.
                  eq(environmentLinks.orgId, orgId ?? ""),
                ),
              )
              .limit(1)
          : [];
        const by = actorUserId ? ` by ${await actor()}` : "";
        return `${strong(targetId ?? "An issue")} was sent to an agent on ${strong(machine?.label ?? "a machine")}${by}.`;
      }
      case "issue.dispatch_cancelled":
        return `The agent's work on ${strong(targetId ?? "an issue")} was cancelled.`;
      case "member.added":
        return `${await person(targetId)} joined${as}.`;
      case "member.left":
        return `${await person(targetId)} left.`;
      case "member.removed":
        return `${await person(targetId)} was removed.`;
      case "member.role_changed":
        return `${await person(targetId)} is now ${escapeSlack(metadata.to ?? "")}, and was ${escapeSlack(metadata.from ?? "")} before.`;
      default:
        return `${await actor()}: ${escapeSlack(action)}`;
    }
  };
  const [org] = orgId
    ? await db
        .select({ name: organization.name })
        .from(organization)
        .where(eq(organization.id, orgId))
    : [];
  return `${org ? `${strong(org.name)}: ` : ""}${await describe()}`;
};
