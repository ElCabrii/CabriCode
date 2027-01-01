// oxlint-disable effecttsgo/node-builtin-import -- hashes inside database transactions, which run outside Effect.
import * as NodeCrypto from "node:crypto";

import type {
  CabriCodeConflictError,
  CabriCodeRateLimitError,
  CabriCodeValidationError,
} from "@t3tools/contracts/cabricodeCloud";
import {
  CABRICODE_PASSWORD_RESET_PATH,
  type CabriCodePasswordResetCompleteInput,
} from "@t3tools/contracts/cabricodeSignIn";
import { hashPassword } from "better-auth/crypto";
import { and, eq, gt, isNotNull, lte, sql } from "drizzle-orm";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";

import { conflict, invalid, makeTransaction } from "../admin/guards.ts";
import * as CloudConfig from "../config.ts";
import * as CloudDb from "../db.ts";
import * as EnvironmentSessions from "../environments/EnvironmentSessions.ts";
import * as IssueStream from "../issues/IssueStream.ts";
import * as Mailer from "../notifications/Mailer.ts";
import { account, user } from "../persistence/auth-schema.ts";
import { passwordResets } from "../persistence/schema.ts";
import { enforceRateLimit, hashSubject, networkSubject } from "../rateLimits.ts";
import { type AuditHeaders, CLIENT_IP_HEADER, recordAudit } from "./audit.ts";
import { deleteCredentials, PASSWORD_PROVIDER, setPassword } from "./credentials.ts";
import { holdsRole, isActiveUser } from "./organizations.ts";
import { requiresSso } from "./sso.ts";

const LIFETIME_MINUTES = 30;
const WINDOW_SECONDS = 15 * 60;
const TOO_MANY = "Too many attempts. Try again later.";

/** Lets people who forgot their password set a new one through a link that works once. */
export class PasswordResets extends Context.Service<
  PasswordResets,
  {
    /** Whether this server can mail a link. */
    readonly enabled: boolean;
    /** Ends the same whether the address has an account or not. The mail goes out afterwards. */
    readonly request: (
      headers: AuditHeaders,
      email: string,
    ) => Effect.Effect<
      void,
      CabriCodeConflictError | CabriCodeRateLimitError | CloudDb.CloudDbError
    >;
    /** Ends everything the person is signed in with. Signs nobody in. */
    readonly complete: (
      headers: AuditHeaders,
      input: CabriCodePasswordResetCompleteInput,
    ) => Effect.Effect<
      void,
      CabriCodeValidationError | CabriCodeRateLimitError | CloudDb.CloudDbError
    >;
  }
>()("@cabricode/cloud/auth/PasswordResets") {}

const hashToken = (token: string) =>
  NodeCrypto.createHash("sha256").update(token).digest("base64url");

const storeLink = async (
  tx: CloudDb.CloudDatabase,
  {
    webOrigins,
    publicOrigin,
  }: Pick<CloudConfig.CloudConfig["Service"], "webOrigins" | "publicOrigin">,
  userId: string,
) => {
  const token = NodeCrypto.randomBytes(32).toString("base64url");
  await tx.insert(passwordResets).values({
    id: hashToken(token),
    userId,
    expiresAt: sql`now() + make_interval(mins => ${LIFETIME_MINUTES}::int)`,
  });
  // In the fragment, which browsers send to no server and in no referrer.
  return `${webOrigins[0] ?? publicOrigin}${CABRICODE_PASSWORD_RESET_PATH}#token=${token}`;
};

/** For whoever can run commands on the server, when no superadmin gets in any more. */
export const createSuperadminResetLink = Effect.fn("PasswordResets.createSuperadminLink")(
  function* (email: string) {
    const db = yield* CloudDb.CloudDb;
    const config = yield* CloudConfig.CloudConfig;
    return yield* makeTransaction(db)("create-superadmin-reset-link", async (tx) => {
      const [superadmin] = await tx
        .select({ id: user.id })
        .from(user)
        .where(
          and(
            eq(user.email, email.trim().toLowerCase()),
            holdsRole(user.role, "superadmin"),
            isActiveUser,
          ),
        )
        .for("no key update");
      if (!superadmin) return invalid("No active superadmin has this address.");
      const link = await storeLink(tx, config, superadmin.id);
      await recordAudit(tx, {
        action: "user.password_reset_link_created",
        targetType: "user",
        targetId: superadmin.id,
        metadata: { via: "command" },
      });
      return link;
    });
  },
);

export const prunePasswordResets = async (db: CloudDb.CloudDatabase): Promise<void> => {
  await db.delete(passwordResets).where(lte(passwordResets.expiresAt, sql`now()`));
};

export const layer = Layer.effect(
  PasswordResets,
  Effect.gen(function* () {
    const db = yield* CloudDb.CloudDb;
    const config = yield* CloudConfig.CloudConfig;
    const mailer = yield* Mailer.Mailer;
    const sessions = yield* EnvironmentSessions.EnvironmentSessions;
    const streams = yield* IssueStream.IssueStream;
    const scope = yield* Effect.scope;
    const transaction = makeTransaction(db);

    const mailLink = Effect.fn("PasswordResets.mailLink")(function* (address: string) {
      const link = yield* db.transaction("request-password-reset", async (tx) => {
        const [found] = await tx
          .select({ id: user.id })
          .from(user)
          .innerJoin(
            account,
            and(
              eq(account.userId, user.id),
              eq(account.providerId, PASSWORD_PROVIDER),
              isNotNull(account.password),
            ),
          )
          .where(and(eq(user.email, address), isActiveUser))
          // A new address ends the links to the old one, so it must see this link or come first.
          .for("share", { of: user });
        if (!found || (await requiresSso(tx, address, { exceptSuperadmins: true }))) return null;
        return storeLink(tx, config, found.id);
      });
      if (link === null) return;
      yield* mailer.send({
        to: address,
        subject: "Reset your CabriCode password",
        lines: [
          "Someone asked to reset the password of your CabriCode account.",
          `The link works once, for ${LIFETIME_MINUTES} minutes. A new password signs you out everywhere and deletes your API keys.`,
        ],
        action: { label: "Choose a new password", url: link },
        footer: "If it was not you, ignore this mail. Your password stays as it is.",
      });
    });

    return PasswordResets.of({
      enabled: mailer.enabled,

      request: Effect.fn("PasswordResets.request")(function* (headers, email) {
        if (!mailer.enabled) {
          return yield* conflict("This server sends no email. Ask an administrator.");
        }
        const address = email.trim().toLowerCase();
        yield* enforceRateLimit(
          db,
          {
            bucket: "password-reset",
            subject: networkSubject(config, headers?.get(CLIENT_IP_HEADER)),
            max: 10,
            windowSeconds: WINDOW_SECONDS,
          },
          TOO_MANY,
        );
        // Counts unknown addresses too, or the refusal would tell them apart.
        yield* enforceRateLimit(
          db,
          {
            bucket: "password-reset-address",
            subject: hashSubject(config, address),
            max: 3,
            windowSeconds: WINDOW_SECONDS,
          },
          TOO_MANY,
        );
        // Not waited for: how long it takes would tell who has an account.
        yield* mailLink(address).pipe(
          Effect.catch((error) => Effect.logWarning("Mailing a password reset failed", error)),
          Effect.forkIn(scope),
        );
      }),

      complete: Effect.fn("PasswordResets.complete")(function* (headers, input) {
        yield* enforceRateLimit(
          db,
          {
            bucket: "password-reset-complete",
            subject: networkSubject(config, headers?.get(CLIENT_IP_HEADER)),
            max: 20,
            windowSeconds: WINDOW_SECONDS,
          },
          TOO_MANY,
        );
        const stands = and(
          eq(passwordResets.id, hashToken(Redacted.value(input.token))),
          gt(passwordResets.expiresAt, sql`now()`),
        );
        const expired = () =>
          invalid("This link was used already or is too old. Ask for a new one.");
        const [link] = yield* db.run("find-password-reset", (tx) =>
          tx.select({ userId: passwordResets.userId }).from(passwordResets).where(stands),
        );
        if (!link) return yield* expired();
        const { userId } = link;
        const password = yield* Effect.promise(() =>
          hashPassword(Redacted.value(input.newPassword)),
        );
        const queued = yield* transaction("complete-password-reset", async (tx) => {
          // Both, so that neither a ban nor another new password slips in between.
          const [person] = await tx
            .select({ email: user.email })
            .from(user)
            .where(and(eq(user.id, userId), isActiveUser))
            .for("no key update");
          await tx
            .select({ id: account.id })
            .from(account)
            .where(and(eq(account.userId, userId), eq(account.providerId, PASSWORD_PROVIDER)))
            .for("update");
          const [unused] = await tx
            .select({ id: passwordResets.id })
            .from(passwordResets)
            .where(stands);
          if (!person || !unused) return expired();
          if (await requiresSso(tx, person.email, { exceptSuperadmins: true })) {
            return invalid("Your organization asks you to sign in with single sign-on.");
          }
          await setPassword(tx, userId, password);
          const ended = await deleteCredentials(tx, userId);
          await recordAudit(tx, {
            action: "account.password_reset",
            actorUserId: userId,
            targetType: "user",
            targetId: userId,
            metadata: ended,
            headers,
          });
          return EnvironmentSessions.queueRevocationsEverywhere(tx, {
            actorUserId: userId,
            ownMachines: true,
            reason: "account.password_reset",
          });
        });
        yield* streams.closeStreamsOf(userId);
        yield* sessions.deliver({ queued, endedByUserId: userId, headers });
      }, EnvironmentSessions.finishAfterHangup),
    });
  }),
);
