/** Contract of what the CabriCode cloud tells people while they look elsewhere, and how. */
import * as Schema from "effect/Schema";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as HttpApiGroup from "effect/http-api/HttpApiGroup";
import * as HttpApiSchema from "effect/http-api/HttpApiSchema";

import { TrimmedNonEmptyString } from "./baseSchemas.ts";
import {
  CabriCodeRateLimitError,
  CabriCodeSessionAuth,
  CabriCodeValidationError,
} from "./cabricodeCloud.ts";

export const CabriCodeNotificationType = Schema.Literals([
  "agent_needs_you",
  "agent_failed",
  "agent_finished",
  "handoff",
  "issue_assigned",
  "issue_comment",
  "issue_run",
  "budget",
  "machine_access",
  "invitation",
]);
export type CabriCodeNotificationType = typeof CabriCodeNotificationType.Type;

export const CabriCodeNotificationChannel = Schema.Literals(["push", "email"]);
export type CabriCodeNotificationChannel = typeof CabriCodeNotificationChannel.Type;

/** Null where the channel does not carry it. */
export const CabriCodeNotificationPreference = Schema.Struct({
  /** A `CabriCodeNotificationType`, or one that only a newer cloud knows. */
  type: Schema.String,
  push: Schema.NullOr(Schema.Boolean),
  email: Schema.NullOr(Schema.Boolean),
});
export type CabriCodeNotificationPreference = typeof CabriCodeNotificationPreference.Type;

/** What this cloud can deliver, for clients to show no switch that does nothing. */
export const CabriCodeNotificationSettings = Schema.Struct({
  /** What browsers subscribe with: an uncompressed P-256 point in base64url. */
  webPushPublicKey: TrimmedNonEmptyString,
  /** Builds of the iPhone app that the configured Apple key reaches. Empty without one. */
  apnsBundleIds: Schema.Array(Schema.String),
  /** The same for Android and its Firebase project. */
  fcmPackageNames: Schema.Array(Schema.String),
  emailEnabled: Schema.Boolean,
  preferences: Schema.Array(CabriCodeNotificationPreference),
});
export type CabriCodeNotificationSettings = typeof CabriCodeNotificationSettings.Type;

export const CabriCodeNotificationPreferenceInput = Schema.Struct({
  type: CabriCodeNotificationType,
  channel: CabriCodeNotificationChannel,
  enabled: Schema.Boolean,
});
export type CabriCodeNotificationPreferenceInput = typeof CabriCodeNotificationPreferenceInput.Type;

const WebPushEndpoint = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(2_048));

/** What a browser's `PushSubscription` holds. */
export const CabriCodeWebPushSubscription = Schema.Struct({
  endpoint: WebPushEndpoint,
  /** The browser's public key: 65 bytes in base64url. */
  p256dh: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{87}=?$/)),
  /** Its authentication secret: 16 bytes. */
  auth: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{22}(?:==)?$/)),
});
export type CabriCodeWebPushSubscription = typeof CabriCodeWebPushSubscription.Type;

export const CabriCodeWebPushUnsubscribeInput = Schema.Struct({ endpoint: WebPushEndpoint });
export type CabriCodeWebPushUnsubscribeInput = typeof CabriCodeWebPushUnsubscribeInput.Type;

const NotificationsGroup = HttpApiGroup.make("notifications")
  .add(
    HttpApiEndpoint.get("settings", "/v1/account/notifications", {
      success: CabriCodeNotificationSettings,
    }),
    HttpApiEndpoint.put("setPreference", "/v1/account/notifications/preferences", {
      payload: CabriCodeNotificationPreferenceInput,
      success: CabriCodeNotificationSettings,
      error: CabriCodeValidationError,
    }),
    HttpApiEndpoint.put("subscribeWebPush", "/v1/account/notifications/web-push", {
      payload: CabriCodeWebPushSubscription,
      success: HttpApiSchema.NoContent,
      error: [CabriCodeValidationError, CabriCodeRateLimitError],
    }),
    // A post, because the endpoint is too long and too private for a path.
    HttpApiEndpoint.post("unsubscribeWebPush", "/v1/account/notifications/web-push/unsubscribe", {
      payload: CabriCodeWebPushUnsubscribeInput,
      success: HttpApiSchema.NoContent,
    }),
  )
  .middleware(CabriCodeSessionAuth);

export class CabriCodeNotificationsApi extends HttpApi.make("CabriCodeNotificationsApi").add(
  NotificationsGroup,
) {}
