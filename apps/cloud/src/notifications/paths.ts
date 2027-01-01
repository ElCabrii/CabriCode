/** Where a notification leads, in every app. All of them have to know these. */
export const HANDOFFS_PATH = "/cabricode/handoffs";
export const issuePath = (issueKey: string) => `/cabricode/issue/${issueKey}`;
export const threadPath = (environmentId: string, threadId: string) =>
  `/threads/${encodeURIComponent(environmentId)}/${encodeURIComponent(threadId)}`;
