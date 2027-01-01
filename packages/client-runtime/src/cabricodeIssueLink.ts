/** Opens an issue of the CabriCode cloud by its key alone, which is all that a notification has. */
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { IssueListEntry, IssueListInput, IssueListResult } from "@t3tools/contracts/issue";

const CABRICODE = "cabricode";

/** Asks the cloud alone, and no other tracker that an environment has. */
export const issueLinkListInput = (issueKey: string): IssueListInput => ({
  state: "all",
  involvement: "all",
  host: CABRICODE,
  query: issueKey,
  limit: 50,
});

/** The issue in the first environment whose projects include its team. */
export const findLinkedIssue = (
  answers: ReadonlyArray<readonly [EnvironmentId, IssueListResult]>,
  issueKey: string,
): { readonly environmentId: EnvironmentId; readonly entry: IssueListEntry } | null => {
  for (const [environmentId, { entries }] of answers) {
    const entry = entries.find(({ tracker, key }) => tracker === CABRICODE && key === issueKey);
    if (entry) return { environmentId, entry };
  }
  return null;
};
