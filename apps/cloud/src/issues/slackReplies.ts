import type { CabriCodeDispatchStatus } from "@t3tools/contracts/cabricodeCloud";
import { and, asc, eq, inArray, isNotNull, lt, notInArray, or, sql } from "drizzle-orm";
import * as Effect from "effect/Effect";

import { type Reach, sendRequest, webhookUrlProblem } from "../admin/webhookRequest.ts";
import { decryptSecretWithFallback, type SecretUse } from "../auth/secretCrypto.ts";
import * as CloudConfig from "../config.ts";
import * as CloudDb from "../db.ts";
import { placeOf } from "../outboundAddress.ts";
import { issueDispatches, issues, issueScopes } from "../persistence/schema.ts";
import { ACTIVE } from "./dispatches.ts";

/** The only hosts that Slack hands out addresses for. */
const SLACK_HOSTS = new Set(["hooks.slack.com", "hooks.slack-gov.com"]);
const MAX_URL_LENGTH = 2_048;
const MAX_RESULT_LENGTH = 1_500;
const MAX_AT_ONCE = 20;

export const ephemeral = (text: string) => ({ response_type: "ephemeral", text });

/** An instance on this very machine may also answer to one, as its tests do. */
export const slackReach = ({
  publicOrigin,
}: Pick<CloudConfig.CloudConfig["Service"], "publicOrigin">): Reach => ({
  loopback: placeOf(new URL(publicOrigin)) === "loopback",
});

/** Whether a command's `response_url` is Slack's. Any other address could be anyone's. */
export const isSlackReplyUrl = (text: string, reach: Reach) => {
  if (text.length > MAX_URL_LENGTH || webhookUrlProblem(text, reach) !== undefined) return false;
  const url = new URL(text);
  return (
    (url.protocol === "https:" && url.port === "" && SLACK_HOSTS.has(url.hostname)) ||
    (reach.loopback && placeOf(url) === "loopback")
  );
};

/** The address lets whoever holds it write into the chat, so it is kept as a secret. */
export const slackReplyUse = (dispatchId: string): SecretUse => ({
  purpose: "cabricode-slack-reply-url",
  rowId: dispatchId,
});

const escapeSlack = (text: string) =>
  text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

const OUTCOMES: Partial<Record<CabriCodeDispatchStatus, string>> = {
  completed: "An agent started on it.",
  finished: "The agent finished.",
  failed: "The agent could not finish.",
  cancelled: "No agent started: the work was cancelled.",
  lost: "Nobody has heard from the agent's machine any more.",
  queued: "No machine has taken it yet. Later news is on the issue alone.",
};

const replyText = (
  row: typeof issueDispatches.$inferSelect,
  issueKey: string,
  issueUrl: string,
) => {
  const outcome =
    OUTCOMES[row.status] ?? "The agent is still at work. Later news is on the issue alone.";
  const result =
    row.resultText !== null && row.resultText.length > MAX_RESULT_LENGTH
      ? `${row.resultText.slice(0, MAX_RESULT_LENGTH)}…`
      : row.resultText;
  return [
    `${issueKey}: ${outcome}${row.errorMessage === null ? "" : ` ${escapeSlack(row.errorMessage)}`} ${issueUrl}`,
    ...(result === null ? [] : [escapeSlack(result)]),
    ...(row.pullRequestUrls.length === 0 ? [] : [escapeSlack(row.pullRequestUrls.join("\n"))]),
  ].join("\n\n");
};

/**
 * Answers the slash commands whose agent has ended, or whose address is about to stop working:
 * Slack takes an answer for 30 minutes. Each gets one. The address is forgotten before it is used,
 * so that no crash or second worker says anything twice.
 */
export const sendSlackReplies = Effect.gen(function* () {
  const db = yield* CloudDb.CloudDb;
  const config = yield* CloudConfig.CloudConfig;
  const taken = yield* db.transaction("take-slack-replies", async (tx) => {
    const rows = await tx
      .select({
        row: issueDispatches,
        scopeKey: issueScopes.key,
        number: issues.number,
        isTooLate: sql<boolean>`${issueDispatches.createdAt} < now() - interval '30 minutes'`,
      })
      .from(issueDispatches)
      .innerJoin(issues, eq(issues.id, issueDispatches.issueId))
      .innerJoin(issueScopes, eq(issueScopes.id, issues.scopeId))
      .where(
        and(
          isNotNull(issueDispatches.replyUrlEncrypted),
          or(
            notInArray(issueDispatches.status, [...ACTIVE]),
            lt(issueDispatches.createdAt, sql`now() - interval '25 minutes'`),
          ),
        ),
      )
      .orderBy(asc(issueDispatches.createdAt), asc(issueDispatches.id))
      .limit(MAX_AT_ONCE)
      .for("update", { of: issueDispatches, skipLocked: true });
    if (rows.length > 0) {
      await tx
        .update(issueDispatches)
        .set({ replyUrlEncrypted: null })
        .where(
          inArray(
            issueDispatches.id,
            rows.map(({ row }) => row.id),
          ),
        );
    }
    return rows.filter(({ isTooLate }) => !isTooLate);
  });
  yield* Effect.forEach(
    taken,
    Effect.fnUntraced(
      function* ({ row, scopeKey, number }) {
        const issueKey = `${scopeKey}-${number}`;
        const { plaintext: url } = decryptSecretWithFallback(
          config.authSecret,
          config.previousAuthSecrets,
          slackReplyUse(row.id),
          row.replyUrlEncrypted!,
        );
        const { error } = yield* sendRequest({
          url,
          headers: { "content-type": "application/json", "user-agent": "CabriCode-ChatOps" },
          body: Buffer.from(
            JSON.stringify(
              ephemeral(
                replyText(row, issueKey, `${config.publicOrigin}/cabricode/issue/${issueKey}`),
              ),
            ),
          ),
          reach: slackReach(config),
        });
        // Never the address, which is a secret, nor what Slack made of it.
        if (error !== null)
          yield* Effect.logWarning(`Slack did not take the answer for ${issueKey}`);
      },
      Effect.catchCause((cause) => Effect.logWarning("Answering Slack failed", cause)),
    ),
    { concurrency: 4, discard: true },
  );
});
