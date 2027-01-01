/** Where a notification leads: written by the cloud, opened by every app. */
export const HANDOFFS_PATH = "/cabricode/handoffs";
/** Who may use the person's own machines. */
export const MACHINE_ACCESS_PATH = "/cabricode/access";
export const issuePath = (issueKey: string) => `/cabricode/issue/${issueKey}`;
export const threadPath = (environmentId: string, threadId: string) =>
  `/threads/${encodeURIComponent(environmentId)}/${encodeURIComponent(threadId)}`;

const OWN_PATH = /^\/cabricode\/(?:handoffs|access|issue\/[A-Z][A-Z0-9_]*-[1-9][0-9]*)$/;
/** Whether it is one of those above that are not threads. */
export const isCabriCodePath = (path: string) => OWN_PATH.test(path);

/**
 * The same path for the Android app. Its native code opens only paths of threads, and changing that
 * would keep updates from installed apps, so others travel as the thread of an environment that
 * cannot exist.
 */
export const androidNotificationPath = (path: string) =>
  isCabriCodePath(path)
    ? path.replace("/cabricode/", "/threads/cabricode/").replace("issue/", "issue%2F")
    : path;

/** The path that `androidNotificationPath` was given, or any other path as it is. */
export const readNotificationPath = (path: string) => {
  const own = /^\/?threads(\/cabricode\/.+)$/.exec(path)?.[1]?.replace("%2F", "/");
  return own !== undefined && isCabriCodePath(own) ? own : path;
};
