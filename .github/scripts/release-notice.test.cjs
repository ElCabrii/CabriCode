const assert = require("node:assert/strict");
const test = require("node:test");
const { releaseNotice } = require("./release-notice.cjs");

test("the release notice names only the files that lack a signature", () => {
  const all = { channel: "stable", macSigned: true, windowsSigned: true, androidApk: true };
  assert.equal(releaseNotice(all), "");

  const mac = releaseNotice({ ...all, macSigned: false });
  assert.match(mac, /not signed or notarized by Apple/);
  assert.match(mac, /Open Anyway/);
  assert.match(mac, /cannot update itself/);
  assert.doesNotMatch(mac, /Windows|Android/);

  const windows = releaseNotice({ ...all, windowsSigned: false });
  assert.match(windows, /Run anyway/);
  assert.doesNotMatch(windows, /macOS|Android/);

  const android = releaseNotice({ ...all, androidApk: false });
  assert.match(android, /Android: this release has no app.*no signing key/);

  const nightly = releaseNotice({ ...all, channel: "nightly", androidApk: false });
  assert.match(nightly, /Android: this release has no app/);
  assert.doesNotMatch(nightly, /key/);
});
