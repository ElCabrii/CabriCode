// What people must know before they install a release. It goes above the change list, because the
// system's own warning on a first open explains none of it.
function releaseNotice({ channel, macSigned, windowsSigned, androidApk }) {
  const notes = [];
  if (!macSigned) {
    notes.push(
      `**macOS: these files are not signed or notarized by Apple** (every \`.dmg\` and \`.zip\`, and \`t3-*-darwin-arm64.tar.gz\`).

- On first open, macOS says that Apple could not verify CabriCode. Choose **Done**, then open **System Settings → Privacy & Security** and choose **Open Anyway**.
- The app cannot update itself. It tells you about a new version and opens the download page: replace the app with the new one, and allow it again the same way.
- After each new version, macOS can ask again for permissions and for access to your keychain.`,
    );
  }
  if (!windowsSigned) {
    notes.push(
      `**Windows: these files are not signed** (every \`.exe\`, and \`t3-*-win32-*.zip\`).

- On first open, Windows says that it protected your PC from an unknown publisher. Choose **More info**, then **Run anyway**.
- If Smart App Control is on, Windows can block the app without offering that choice.
- The app updates itself.`,
    );
  }
  if (!androidApk) {
    // A stable release leaves it out only without a key. A nightly can leave it out with one.
    const reason = channel === "stable" ? " There is no signing key for it yet." : "";
    notes.push(`**Android: this release has no app.**${reason}`);
  }
  if (notes.length === 0) return "";
  return `## Before you install\n\n${notes.join("\n\n")}\n\n\`SHA256SUMS\` holds the checksums of the command-line archives (\`t3-*\`).\n\n`;
}

module.exports = { releaseNotice };
