// oxlint-disable effecttsgo/node-builtin-import -- names rows for callers inside database transactions, which run outside Effect.
import * as NodeCrypto from "node:crypto";

import { and, asc, eq, inArray, type SQL } from "drizzle-orm";

import { type CloudDatabase, utcNow } from "../db.ts";
import {
  account,
  apikey,
  deviceCode,
  oauthAccessToken,
  oauthRefreshToken,
  session,
  user,
} from "../persistence/auth-schema.ts";
import { mfaChallenges, passwordResets } from "../persistence/schema.ts";

/** How Better Auth names an account that signs in with a password. */
export const PASSWORD_PROVIDER = "credential";

export const passwordAccount = (userId: string, password: string) => ({
  id: NodeCrypto.randomUUID(),
  accountId: userId,
  providerId: PASSWORD_PROVIDER,
  userId,
  password,
  updatedAt: utcNow,
});

/** Takes a hash. Whoever has no password yet gets one. Lock the account first. */
export const setPassword = async (tx: CloudDatabase, userId: string, password: string) => {
  const replaced = await tx
    .update(account)
    .set({ password, updatedAt: utcNow })
    .where(and(eq(account.userId, userId), eq(account.providerId, PASSWORD_PROVIDER)))
    .returning({ id: account.id });
  if (replaced.length === 0) await tx.insert(account).values(passwordAccount(userId, password));
};

/** In one order for everyone, so two that change several sessions cannot wait for each other. */
export const lockSessions = (tx: CloudDatabase, match: SQL | undefined) =>
  tx.select({ id: session.id }).from(session).where(match).orderBy(asc(session.id)).for("update");

/**
 * Ends one session and the CLI sign-ins it approved, which would outlive it: deleting a session
 * only clears its id from their tokens. Null when no session matches.
 */
export const deleteSession = async (tx: CloudDatabase, match: SQL | undefined) => {
  // Locked first: a token that is being refreshed names the session, and must not slip through.
  const [held] = await lockSessions(tx, match);
  if (!held) return null;
  await tx.delete(oauthAccessToken).where(eq(oauthAccessToken.sessionId, held.id));
  const cliSignIns = await tx
    .delete(oauthRefreshToken)
    .where(eq(oauthRefreshToken.sessionId, held.id))
    .returning({ id: oauthRefreshToken.id });
  await tx.delete(session).where(eq(session.id, held.id));
  return { revokedCliTokens: cliSignIns.length };
};

/**
 * Ends the sessions, and with them the JWTs and relay tokens that name them, and what outlives a
 * session: the CLI's tokens, device codes approved but not used yet, links that reset the password,
 * and API keys.
 */
export const deleteCredentials = async (
  tx: CloudDatabase,
  userId: string,
  { exceptSessionId }: { readonly exceptSessionId?: string } = {},
) => {
  const ended = (await lockSessions(tx, eq(session.userId, userId))).filter(
    ({ id }) => id !== exceptSessionId,
  );
  await tx.delete(session).where(
    inArray(
      session.id,
      ended.map(({ id }) => id),
    ),
  );
  await tx.delete(oauthAccessToken).where(eq(oauthAccessToken.userId, userId));
  const cliSignIns = await tx
    .delete(oauthRefreshToken)
    .where(eq(oauthRefreshToken.userId, userId))
    .returning({ id: oauthRefreshToken.id });
  await tx.delete(deviceCode).where(eq(deviceCode.userId, userId));
  // A password that was right just before must not let anyone finish signing in.
  await tx.delete(mfaChallenges).where(eq(mfaChallenges.userId, userId));
  await tx.delete(passwordResets).where(eq(passwordResets.userId, userId));
  const apiKeys = await tx
    .delete(apikey)
    .where(eq(apikey.referenceId, userId))
    .returning({ id: apikey.id });
  return {
    revokedSessions: ended.length,
    revokedCliTokens: cliSignIns.length,
    revokedApiKeys: apiKeys.length,
  };
};

/**
 * Saves who someone is, for whoever vouches for it: a superadmin or their directory. `moved` says
 * that the address is a new one. What they signed in with stood for the old one, so it ends.
 */
export const saveProfile = async (
  tx: CloudDatabase,
  userId: string,
  { name, email }: { readonly name: string; readonly email: string },
  { moved }: { readonly moved: boolean },
) => {
  await tx
    .update(user)
    .set({ name, email, updatedAt: utcNow, ...(moved && { emailVerified: true }) })
    .where(eq(user.id, userId));
  return moved ? await deleteCredentials(tx, userId) : {};
};
