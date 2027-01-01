import {
  CabriCodeAdminInvitationCreated,
  type CabriCodeAdminInvitationCreateInput,
} from "@t3tools/contracts/cabricodeAdmin";
import {
  type CabriCodeBootstrapSetupInput,
  CabriCodeBootstrapStatus,
  CabriCodeInvitationPreview,
} from "@t3tools/contracts/cabricodeCloud";
import type { CabriCodePasswordResetCompleteInput } from "@t3tools/contracts/cabricodeSignIn";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { cabricodeAuthStore } from "./cabricodeAuth";
import { resolveCloudPublicConfig } from "./publicConfig";

const decodeErrorBody = Schema.decodeUnknownOption(Schema.Struct({ detail: Schema.String }));
const decodeStatus = Schema.decodeUnknownSync(CabriCodeBootstrapStatus);
const decodeInvitation = Schema.decodeUnknownSync(CabriCodeInvitationPreview);
const decodeCreatedInvitation = Schema.decodeUnknownSync(CabriCodeAdminInvitationCreated);

export class CabriCodeCloudError extends Schema.TaggedError<CabriCodeCloudError>()(
  "CabriCodeCloudError",
  { status: Schema.Number, detail: Schema.optional(Schema.String) },
) {
  override get message(): string {
    return this.detail || `The server answered ${this.status}.`;
  }
}

/** Never sends cookies: most of these run before a person has a session, the rest pass a token. */
async function request(path: string, init?: RequestInit): Promise<unknown> {
  const { relayUrl } = resolveCloudPublicConfig();
  const response = await fetch(new URL(path, relayUrl ?? undefined), {
    ...init,
    credentials: "omit",
    signal: AbortSignal.timeout(15_000),
  });
  const body: unknown = await response.json().catch(() => null);
  if (response.ok) return body;
  throw new CabriCodeCloudError({
    status: response.status,
    detail: Option.getOrUndefined(decodeErrorBody(body))?.detail,
  });
}

export const readBootstrapStatus = async () => decodeStatus(await request("/v1/bootstrap/status"));

export const readInvitation = async (id: string) =>
  decodeInvitation(await request(`/v1/invitations/${encodeURIComponent(id)}/preview`));

const decodeResetAvailability = Schema.decodeUnknownSync(Schema.Struct({ email: Schema.Boolean }));
const PASSWORD_RESET = "/v1/auth/password-reset";

/** Whether the server can mail a link to whoever forgot their password. */
export const readPasswordResetAvailability = async () =>
  decodeResetAvailability(await request(PASSWORD_RESET)).email;

const post = (path: string, body: object) =>
  request(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

export async function requestPasswordReset(email: string): Promise<void> {
  await post(PASSWORD_RESET, { email });
}

export async function completePasswordReset(
  input: typeof CabriCodePasswordResetCompleteInput.Encoded,
): Promise<void> {
  await post(`${PASSWORD_RESET}/complete`, input);
}

export async function setUpInstance(
  input: typeof CabriCodeBootstrapSetupInput.Encoded,
): Promise<void> {
  await post("/v1/bootstrap/setup", input);
}

export async function inviteMember(
  organizationId: string,
  input: typeof CabriCodeAdminInvitationCreateInput.Encoded,
) {
  const token = await cabricodeAuthStore.getJwt();
  if (token === null) throw new CabriCodeCloudError({ status: 401 });
  return decodeCreatedInvitation(
    await request(`/v1/admin/orgs/${encodeURIComponent(organizationId)}/invitations`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify(input),
    }),
  );
}
