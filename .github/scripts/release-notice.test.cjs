const assert = require("node:assert/strict");
const test = require("node:test");
const { releaseNotice } = require("./release-notice.cjs");

test("the release notice names only the files that lack a signature", () => {
  const all = { macSigned: true, windowsSigned: true, androidApk: true };
  assert.equal(releaseNotice(all), "");

  const mac = releaseNotice({ ...all, macSigned: false });
  assert.match(mac, /not signed or notarized by Apple/);
  assert.match(mac, /Open Anyway/);
  assert.match(mac, /cannot update itself/);
  assert.doesNotMatch(mac, /Windows|Android/);

  const windows = releaseNotice({ ...all, windowsSigned: false });
  assert.match(windows, /Run anyway/);
  assert.doesNotMatch(windows, /macOS|Android/);

  assert.match(releaseNotice({ ...all, androidApk: false }), /Android: this release has no app/);
});
