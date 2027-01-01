import { CabriCodePrincipal } from "@t3tools/contracts/cabricodeCloud";
import { CabriCodeNotificationsApi } from "@t3tools/contracts/cabricodeNotifications";
import * as Effect from "effect/Effect";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as Layer from "effect/Layer";

import * as CloudDb from "../db.ts";
import * as Notifications from "../notifications/Notifications.ts";
import { answerRateLimit, layerSessionAuth, SessionId } from "./cloudApi.ts";
import { neverCache } from "./relayApi.ts";

const layerNotifications = HttpApiBuilder.group(
  CabriCodeNotificationsApi,
  "notifications",
  Effect.fnUntraced(function* (handlers) {
    const notifications = yield* Notifications.Notifications;
    /** For the caller alone, whichever org they have open. */
    const asOwner = Effect.fnUntraced(function* <A, E, R>(
      use: (owner: Notifications.DeviceOwner) => Effect.Effect<A, E, R>,
    ) {
      yield* neverCache;
      const { userId } = yield* CabriCodePrincipal;
      return yield* use({ userId, sessionId: yield* SessionId });
    }, CloudDb.dieOnDatabaseError);
    return handlers
      .handle("settings", () => asOwner(({ userId }) => notifications.settings(userId)))
      .handle("setPreference", ({ payload }) =>
        asOwner(({ userId }) => notifications.setPreference(userId, payload)),
      )
      .handle("subscribeWebPush", ({ payload }) =>
        asOwner((owner) => notifications.subscribeWebPush(owner, payload)).pipe(answerRateLimit),
      )
      .handle("unsubscribeWebPush", ({ payload }) =>
        asOwner(({ userId }) => notifications.unsubscribeWebPush(userId, payload.endpoint)),
      );
  }),
);

export const layer = HttpApiBuilder.layer(CabriCodeNotificationsApi).pipe(
  Layer.provide(layerNotifications),
  Layer.provide(layerSessionAuth),
);
