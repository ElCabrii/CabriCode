import type { CabriCodeSandboxEnrollInput } from "@t3tools/contracts/cabricodeCloud";
import { RelayHostRequestHostView, type RelayHostRequestReported } from "@t3tools/contracts/relay";
import { hostKeyThumbprint } from "@t3tools/shared/hostRequest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { CLOUD_LINK_REVOKED, CLOUD_LINKED_USER_ID } from "./config.ts";
import { EnvironmentSigningKey } from "./environmentKeys.ts";
import * as HostEnrollment from "./HostEnrollment.ts";

export class SandboxEnrollmentError extends Schema.TaggedError<SandboxEnrollmentError>()(
  "SandboxEnrollmentError",
  { refused: Schema.Boolean, message: Schema.String },
) {}

const unreachable = () =>
  new SandboxEnrollmentError({
    refused: false,
    message: "Could not reach CabriCode Cloud from this sandbox.",
  });

const post = Effect.fn("cloud.sandbox_enrollment.post")(
  function* (url: string, body: CabriCodeSandboxEnrollInput) {
    const http = yield* HttpClient.HttpClient;
    const response = yield* HttpClientRequest.post(url).pipe(
      HttpClientRequest.bodyJson(body),
      Effect.flatMap(http.execute),
      // The cause of a failed request holds its body, which has the token.
      Effect.mapError(unreachable),
    );
    if (response.status === 401) {
      return yield* new SandboxEnrollmentError({
        refused: true,
        message:
          "CabriCode Cloud did not accept this sandbox's token. It works for one machine, and only until it expires or the sandbox stops.",
      });
    }
    const view =
      response.status === 200
        ? yield* HttpClientResponse.schemaBodyJson(RelayHostRequestHostView)(response).pipe(
            Effect.option,
          )
        : Option.none();
    if (Option.isSome(view)) return view.value;
    return yield* new SandboxEnrollmentError({
      refused: false,
      message: `CabriCode Cloud gave an unexpected answer (HTTP ${response.status}).`,
    });
  },
  Effect.timeout("15 seconds"),
  Effect.catchTags({ TimeoutError: () => Effect.fail(unreachable()) }),
);

/**
 * Trades the token of a launch for a host request that is approved already, which the server of
 * this machine then finishes like any other.
 */
export const redeemSandboxToken = Effect.fn("cloud.sandbox_enrollment.redeem")(function* (input: {
  readonly relayUrl: string;
  readonly instanceId: string;
  readonly token: Redacted.Redacted<string>;
  readonly repoProblem?: string | undefined;
  readonly reported: RelayHostRequestReported;
}) {
  const { relayUrl, instanceId } = input;
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const thumbprint = hostKeyThumbprint((yield* EnvironmentSigningKey).publicKey);
  if (thumbprint === null) return yield* Effect.die("environment signing key is not SPKI PEM");
  return yield* HostEnrollment.withHostRequestLock(
    Effect.gen(function* () {
      const redeem = HostEnrollment.signHostProof(relayUrl, {
        action: "create",
        // The sandbox stands where the address of an account would.
        address: instanceId,
        managedTunnelsEnabled: true,
        reported: input.reported,
      }).pipe(
        Effect.flatMap((proof) =>
          post(`${relayUrl}/v1/sandboxes/${encodeURIComponent(instanceId)}/enroll`, {
            token: Redacted.value(input.token),
            proof,
            repoProblem: input.repoProblem,
          }),
        ),
      );
      const view = yield* redeem.pipe(
        Effect.retry({
          while: ({ refused }) => !refused,
          schedule: Schedule.exponential("1 second"),
          times: 5,
        }),
      );
      // Files kept from an earlier sandbox still hold its link, which ended with it. The server
      // would take it for a live one and turn this request down.
      if (Option.isSome(yield* secrets.get(CLOUD_LINKED_USER_ID))) {
        yield* secrets.set(CLOUD_LINK_REVOKED, new TextEncoder().encode("true"));
      }
      const record: HostEnrollment.LocalHostRequest = {
        requestId: view.requestId,
        relayUrl,
        hostKeyThumbprint: thumbprint,
        maskedAddress: "its sandbox",
        status: view.status,
        expiresAt: view.expiresAt,
        lastError: null,
      };
      yield* HostEnrollment.writeLocalHostRequest(record);
      return record;
    }),
  );
});
