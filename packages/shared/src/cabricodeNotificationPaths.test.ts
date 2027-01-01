import { expect, it } from "vite-plus/test";

import {
  androidNotificationPath,
  HANDOFFS_PATH,
  isCabriCodePath,
  issuePath,
  MACHINE_ACCESS_PATH,
  readNotificationPath,
  threadPath,
} from "./cabricodeNotificationPaths.ts";

it("reaches the Android app as the path of a thread, and is read back from it", () => {
  for (const path of [
    HANDOFFS_PATH,
    MACHINE_ACCESS_PATH,
    issuePath("OPS_2-12"),
    threadPath("env:1", "t/1"),
  ]) {
    const sent = androidNotificationPath(path);
    // What the app's native code and its launch link accept.
    expect(sent).toMatch(/^\/threads\/[^/?#]+\/[^/?#]+$/);
    expect(readNotificationPath(sent)).toBe(path);
    expect(readNotificationPath(path)).toBe(path);
  }
  expect(readNotificationPath("threads/cabricode/handoffs")).toBe(HANDOFFS_PATH);
});

it("follows no other path of ours", () => {
  for (const path of ["/cabricode/", "/cabricode/issue/../x-1", "/cabricode/handoffs?a", "//x/"]) {
    expect(isCabriCodePath(path), path).toBe(false);
  }
  expect(readNotificationPath("/threads/cabricode/other")).toBe("/threads/cabricode/other");
});
