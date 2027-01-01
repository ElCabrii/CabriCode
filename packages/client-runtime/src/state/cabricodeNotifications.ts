/** What the signed-in person hears about while they look elsewhere, and what the cloud can deliver. */
import type {
  CabriCodeNotificationChannel,
  CabriCodeNotificationPreferenceInput,
  CabriCodeNotificationSettings,
  CabriCodeNotificationType,
  CabriCodeWebPushSubscription,
} from "@t3tools/contracts/cabricodeNotifications";
import * as Effect from "effect/Effect";
import type * as HttpClient from "effect/http/HttpClient";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { msg } from "gt-i18n";

import { type ManagedRelaySession, managedRelaySessionAtom } from "../relay/managedRelayState.ts";
import { makeNotificationsClient, signedInTarget } from "./cabricodeCloudClient.ts";
import { createAtomCommandScheduler, createRuntimeCommand } from "./runtime.ts";

/**
 * The cloud sends alerts, and nothing that would update a card on the lock screen, so the apps must
 * neither offer one nor start one that then never ends.
 */
export const CLOUD_SENDS_LIVE_ACTIVITIES: boolean = false;

/** In the order to show them. */
export const NOTIFICATION_TITLES: Readonly<Record<CabriCodeNotificationType, string>> = {
  agent_needs_you: msg("An agent needs an approval or an answer"),
  agent_failed: msg("An agent failed"),
  agent_finished: msg("An agent finished"),
  handoff: msg("A teammate hands you a thread"),
  issue_assigned: msg("An issue is assigned to you"),
  issue_comment: msg("Someone comments on your issue"),
  issue_run: msg("An agent stops or needs someone on your issue"),
  budget: msg("A budget is nearly or fully used"),
  machine_access: msg("Someone gets access to your machine"),
  invitation: msg("An organization invites you"),
};

/** The switches of one channel. An event that only a newer cloud knows has no title here yet. */
export const notificationSwitches = (
  { preferences }: Pick<CabriCodeNotificationSettings, "preferences">,
  channel: CabriCodeNotificationChannel,
): ReadonlyArray<{
  readonly type: CabriCodeNotificationType;
  readonly title: string;
  readonly enabled: boolean;
}> =>
  (Object.keys(NOTIFICATION_TITLES) as ReadonlyArray<CabriCodeNotificationType>).flatMap((type) => {
    const enabled = preferences.find((preference) => preference.type === type)?.[channel];
    return typeof enabled === "boolean"
      ? [{ type, title: NOTIFICATION_TITLES[type], enabled }]
      : [];
  });

/** Whether the cloud holds the push key that this very build of the app needs. */
export const reachesPhoneBuild = (
  settings: Pick<CabriCodeNotificationSettings, "apnsBundleIds" | "fcmPackageNames">,
  app: { readonly platform: "ios" | "android"; readonly id: string },
) => (app.platform === "ios" ? settings.apnsBundleIds : settings.fcmPackageNames).includes(app.id);

export function createNotificationAtoms<R, E>(
  runtime: Atom.AtomRuntime<HttpClient.HttpClient | R, E>,
  options: { readonly label: string; readonly relayUrl: () => string },
) {
  const { label, relayUrl } = options;
  const clientOf = (session: ManagedRelaySession | null) =>
    signedInTarget(relayUrl(), session).pipe(
      Effect.flatMap((target) => makeNotificationsClient(target.relayUrl, target.sessionJwt)),
      Effect.map(({ notifications }) => notifications),
    );

  /** What the last change answered, so that its switch does not jump back while it is read again. */
  const changedAtom = Atom.make<{
    readonly session: ManagedRelaySession | null;
    readonly settings: CabriCodeNotificationSettings;
  } | null>(null).pipe(Atom.withLabel(`${label}:changed-notification-settings`));
  const settingsAtom = runtime
    .atom((get) => {
      const session = get(managedRelaySessionAtom);
      const changed = get(changedAtom);
      return changed !== null && changed.session === session
        ? Effect.succeed(changed.settings)
        : clientOf(session).pipe(Effect.flatMap((client) => client.settings()));
    })
    .pipe(Atom.withLabel(`${label}:notification-settings`));

  const scheduler = createAtomCommandScheduler();
  const concurrency = { mode: "serial", key: () => "notifications" } as const;
  return {
    settingsAtom,
    setPreference: createRuntimeCommand(runtime, {
      label: `${label}:set-notification-preference`,
      scheduler,
      concurrency,
      execute: (
        payload: CabriCodeNotificationPreferenceInput,
        registry: AtomRegistry.AtomRegistry,
      ) => {
        const session = registry.get(managedRelaySessionAtom);
        return clientOf(session).pipe(
          Effect.flatMap((client) => client.setPreference({ payload })),
          Effect.tap((settings) =>
            Effect.sync(() => registry.set(changedAtom, { session, settings })),
          ),
        );
      },
    }),
    subscribeWebPush: createRuntimeCommand(runtime, {
      label: `${label}:subscribe-web-push`,
      scheduler,
      concurrency,
      execute: (payload: CabriCodeWebPushSubscription, registry: AtomRegistry.AtomRegistry) =>
        clientOf(registry.get(managedRelaySessionAtom)).pipe(
          Effect.flatMap((client) => client.subscribeWebPush({ payload })),
        ),
    }),
    unsubscribeWebPush: createRuntimeCommand(runtime, {
      label: `${label}:unsubscribe-web-push`,
      scheduler,
      concurrency,
      execute: (endpoint: string, registry: AtomRegistry.AtomRegistry) =>
        clientOf(registry.get(managedRelaySessionAtom)).pipe(
          Effect.flatMap((client) => client.unsubscribeWebPush({ payload: { endpoint } })),
        ),
    }),
  };
}
