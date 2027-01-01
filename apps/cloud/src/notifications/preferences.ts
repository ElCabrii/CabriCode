import type {
  CabriCodeNotificationChannel,
  CabriCodeNotificationType,
} from "@t3tools/contracts/cabricodeNotifications";

/** Whether someone hears of it who never chose. Null where the channel does not carry it. */
export const NOTIFICATION_DEFAULTS = {
  agent_needs_you: { push: true, email: false },
  agent_failed: { push: true, email: false },
  agent_finished: { push: true, email: false },
  handoff: { push: true, email: true },
  issue_assigned: { push: true, email: true },
  issue_comment: { push: true, email: false },
  issue_run: { push: true, email: false },
  budget: { push: true, email: true },
  machine_access: { push: true, email: true },
  // Most of these people have no account yet.
  invitation: { push: null, email: true },
} as const satisfies Record<
  CabriCodeNotificationType,
  Record<CabriCodeNotificationChannel, boolean | null>
>;

export const notificationTypes = Object.keys(
  NOTIFICATION_DEFAULTS,
) as ReadonlyArray<CabriCodeNotificationType>;
