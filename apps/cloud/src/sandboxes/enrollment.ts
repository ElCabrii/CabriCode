// oxlint-disable effecttsgo/node-builtin-import -- makes and hashes tokens inside database transactions, which run outside Effect.
import * as NodeCrypto from "node:crypto";

/** Until the sandbox has to have started. Long enough to pull a large image. */
export const ENROLLMENT_MINUTES = 30;

/** What a sandbox links itself with, once. Only its hash is stored. */
export const newEnrollmentToken = () =>
  `sbxenr_${NodeCrypto.randomBytes(32).toString("base64url")}`;

export const hashEnrollmentToken = (token: string): string =>
  NodeCrypto.createHash("sha256").update(token).digest("base64url");
