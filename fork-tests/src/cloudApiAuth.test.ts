import { expect, it } from "@effect/vitest";
import {
  CabriCodeCloudApi,
  CabriCodeCloudAuth,
  CabriCodeSessionAuth,
} from "@t3tools/contracts/cabricodeCloud";
import * as HttpApi from "effect/http-api/HttpApi";

it("requires a credential on every cloud endpoint except setup, invitation previews, sign-in providers, shared links, signed sandbox callbacks and sandboxes with their own token", () => {
  const open: Array<string> = [];
  const guarded: Array<string> = [];
  const sessionOnly: Array<string> = [];
  HttpApi.reflect(CabriCodeCloudApi, {
    onGroup: () => undefined,
    onEndpoint: ({ endpoint, middleware }) => {
      const keys = [...middleware].map(({ key }) => key);
      const list = keys.includes(CabriCodeCloudAuth.key)
        ? guarded
        : keys.includes(CabriCodeSessionAuth.key)
          ? sessionOnly
          : open;
      list.push(`${endpoint.method} ${endpoint.path}`);
    },
  });
  expect(open).toEqual([
    "GET /v1/bootstrap/status",
    "POST /v1/bootstrap/setup",
    "GET /v1/invitations/:id/preview",
    "GET /v1/auth/sso-providers",
    "GET /v1/shared-threads/:snapshotId",
    "POST /v1/sandboxes/:instanceId/callback",
    "POST /v1/sandboxes/:instanceId/enroll",
  ]);
  // An agent holds API keys and machine credentials, and must not be able to publish with them,
  // speak for the person, nor take over the account.
  expect(sessionOnly).toEqual([
    "GET /v1/account/active-org",
    "PUT /v1/account/active-org",
    "POST /v1/orgs/:orgId/leave",
    "POST /v1/account/password",
    "GET /v1/account/sessions",
    "DELETE /v1/account/sessions/:sessionId",
    "GET /v1/account/provider-credentials",
    "PUT /v1/account/provider-credentials",
    "DELETE /v1/account/provider-credentials/:credentialId",
    "GET /v1/account/profile",
    "PUT /v1/account/profile",
    "GET /v1/account/api-keys",
    "POST /v1/account/api-keys",
    "DELETE /v1/account/api-keys/:apiKeyId",
    "GET /v1/environment-grants",
    "DELETE /v1/environment-grants/:grantId",
    "GET /v1/issue-scopes/:scopeKey/issues/:issueKey/automation",
    "DELETE /v1/issue-scopes/:scopeKey/issues/:issueKey",
    "DELETE /v1/issue-scopes/:scopeKey/issues/:issueKey/comments/:commentId",
    "POST /v1/issue-scopes/:scopeKey/issues/:issueKey/dispatch",
    "GET /v1/orgs/:orgId/budget-status",
    "POST /v1/orgs/:orgId/shared-threads",
    "GET /v1/orgs/:orgId/shared-threads",
    "DELETE /v1/orgs/:orgId/shared-threads/:snapshotId",
    "POST /v1/orgs/:orgId/handoffs",
    "GET /v1/orgs/:orgId/handoffs",
    "GET /v1/orgs/:orgId/handoff-recipients",
    "PATCH /v1/orgs/:orgId/handoffs/:handoffId",
    "DELETE /v1/orgs/:orgId/handoffs/:handoffId",
    "GET /v1/environments/:environmentId/org",
    "POST /v1/orgs/:orgId/presence",
    "GET /v1/orgs/:orgId/presence",
    "DELETE /v1/orgs/:orgId/presence",
    "GET /v1/orgs/:orgId/sandbox-templates",
    "GET /v1/orgs/:orgId/sandboxes",
    "POST /v1/orgs/:orgId/sandboxes",
    "POST /v1/orgs/:orgId/sandboxes/:instanceId/heartbeat",
    "POST /v1/orgs/:orgId/sandboxes/:instanceId/stop",
  ]);
  expect(guarded).toContain("GET /v1/orgs/:orgId/issues/stream");
  expect(guarded).toContain("GET /v1/orgs/:orgId/skills");
  expect(guarded).toContain("GET /v1/orgs/:orgId/guest-policy");
});
