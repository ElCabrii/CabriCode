# Release runbook

How CabriCode is released. `.github/workflows/release.yml` does the work on GitHub's own runners. A stable release needs no secret. This page replaces upstream's runbook.

## Publish a stable release

1. **Set the version in a pull request**, and merge it once CI is green:

   ```sh
   node .github/scripts/set-release-version.cjs 1.0.1
   ```

   For the first release the manifests already say `1.0.0`. In [CHANGELOG.md](../../CHANGELOG.md), put the version and the date in place of **Unreleased**.

   In `deploy/homelab/sandbox-provisioner/sandbox/Dockerfile`, raise the versions of the agents to the latest ones that are at least a week old.

2. **Tag the merged commit.** The tag must equal that version, and the commit must be on `main`. Otherwise the run stops before it builds anything.

   ```sh
   git fetch origin
   git tag v1.0.1 origin/main
   git push origin v1.0.1
   ```

3. **Watch the Release run** in Actions. If a job fails for a passing reason, choose **Re-run failed jobs**. Nothing is public until every file is uploaded. Only the sandbox image does not hold up a release: if its job failed, the run still succeeds, so look at it, and rerun it to push the image afterwards.
4. **After the first release only**, make the four images public, or nobody else can pull them. On GitHub, open your profile, then **Packages**, and for `cabricode-cloud`, `cabricode-web`, `cabricode-admin`, and `cabricode-sandbox` choose **Package settings → Change visibility → Public**.
5. **Try it:** install the app on a system you have, run `scripts/install.sh` and `cabricode --version`, and run `docker compose pull` in `deploy/`.
6. **Freeze the policy settings of the release**, in the next pull request. Older machines must keep reading them, so never edit a frozen file.

   ```sh
   git show v1.0.1:apps/server/src/policy/fixtures/current.json > apps/server/src/policy/fixtures/v1.0.1.json
   ```

   Also add new Windows Group Policy names to `apps/server/src/policy/policyTemplates.test.ts`.

To rehearse, run **Release** by hand with the channel `preview`, from any branch. It builds and checks the desktop and command-line files and leaves them on a draft release. It pushes no images and builds no Android app. Delete the draft afterwards and never publish it.

## What it publishes

| Files                                   | For                                                                     | Without secrets                       |
| --------------------------------------- | ----------------------------------------------------------------------- | ------------------------------------- |
| `.dmg`, `.zip`                          | macOS, Apple and Intel processors                                       | Unsigned. Can't update itself         |
| `.exe`                                  | Windows, x64 and ARM                                                    | Unsigned. Updates itself              |
| `.AppImage`, `.deb`                     | Linux, x64 and ARM                                                      | The same. Linux has no such signature |
| `t3-*.tar.gz`, `t3-*.zip`, `SHA256SUMS` | The `cabricode` command and the service updates                         | Unsigned on macOS and Windows         |
| `cabricode-android-*.apk`               | Android phones with a 64-bit ARM processor                              | Left out                              |
| `ghcr.io/elcabrii/cabricode-*`          | `deploy/docker-compose.yml`, x64 and ARM. The sandbox image is x64 only | The same                              |

`.github/scripts/release-notice.cjs` writes what is unsigned or missing at the top of the release notes.

## Version numbers

CabriCode has its own numbers, from `1.0.0`. Upstream's `0.1.x` are not ours. Raise the last number for fixes, the middle one for features and upstream syncs, and the first one when people have to do something before they upgrade.

The manifests, the tag, the images, and the Android version are always the same number. Apps and servers compare it with the newest GitHub release to find updates, so never publish a lower one.

## Fix a bad release

Publish a higher version. A public release is never changed: a new run for the same tag leaves its files and images alone. Whoever installed the bad one gets the fix as an update.

To withdraw one until then:

1. Delete the release and its tag on GitHub, so that no app or server is offered it.
2. Point the `latest` images back at the release before it, here `1.0.0`. Otherwise `docker compose pull` still installs the bad ones. Leave out `sandbox` if that release has no such image.

   ```sh
   gh auth refresh -s write:packages
   gh auth token | docker login ghcr.io -u ElCabrii --password-stdin
   for image in cloud web admin sandbox; do
     docker buildx imagetools create --tag "ghcr.io/elcabrii/cabricode-$image:latest" "ghcr.io/elcabrii/cabricode-$image:1.0.0"
   done
   ```

3. On GitHub, open each of the four packages and delete the bad version. If it was the first release, delete it and skip step 2: Compose then builds from source.

This doesn't reach machines that already run it. A cloud that updated its database can't go back without its [backup](../user/self-hosting.md#upgrade): it waits for the higher version.

## Sign the files

Each group is all or nothing. With some of its values missing, the release fails and names them. Add them with `gh secret set <name> -R ElCabrii/CabriCode`.

**Once you have shipped signed files, never go back to unsigned ones:** signed apps refuse an unsigned update. Renew certificates before they expire, under the same publisher name.

### Android

Every release must have the same key, or phones refuse the update. Create it once:

```sh
keytool -genkeypair -v -keystore cabricode-android.jks -alias cabricode -keyalg RSA -keysize 4096 -validity 10000
base64 -w0 cabricode-android.jks | gh secret set ANDROID_KEYSTORE_BASE64 -R ElCabrii/CabriCode
```

Then set `ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS` (`cabricode`), and `ANDROID_KEY_PASSWORD` (the same password, unless you chose another). Keep the file and its password in a safe place outside GitHub. If you lose them, everyone has to uninstall the app to get a new one.

### Apple signing and notarization (macOS)

- **Secrets:** `CSC_LINK` (the Developer ID certificate as base64 `.p12`), `CSC_KEY_PASSWORD`, `APPLE_API_KEY` (the `.p8` as it is), `APPLE_API_KEY_ID`, `APPLE_API_ISSUER`, and `MACOS_PROVISIONING_PROFILE` (base64, for `com.cabricode.desktop` with Associated Domains).
- **Variable:** `APPLE_TEAM_ID`, with `gh variable set`.

People on an unsigned version download the first signed one themselves. From then on the app updates itself.

### Azure Trusted Signing (Windows)

Set the secrets `AZURE_TENANT_ID`, `AZURE_CLIENT_ID`, `AZURE_CLIENT_SECRET`, `AZURE_TRUSTED_SIGNING_ENDPOINT`, `AZURE_TRUSTED_SIGNING_ACCOUNT_NAME`, `AZURE_TRUSTED_SIGNING_CERTIFICATE_PROFILE_NAME`, and `AZURE_TRUSTED_SIGNING_PUBLISHER_NAME`, for an Entra service principal that may use Trusted Signing. Unsigned installs update to signed versions by themselves.

## Nightly builds

They are off. To start them, every 6 hours when `main` changed, run `gh variable set PAUSE_NIGHTLY -b false -R ElCabrii/CabriCode`. Any other value, or none, keeps them off.

- A nightly has desktop and command-line files only: no images, and no Android app.
- With nightlies on, you can also release by hand: run **Release** on `main` with the channel `stable`. It ships the commit of the newest nightly. Afterwards it pushes the version to `main` if the secrets `RELEASE_APP_ID` and `RELEASE_APP_PRIVATE_KEY` of a GitHub App exist, and otherwise tells you which version to set in a pull request.

### Update feed

Nightly apps read the `update-feed` release to find the newest nightly. Never delete it. To pull a bad nightly, delete its release and its tag, then run `gh release delete-asset update-feed nightly.json -R ElCabrii/CabriCode`. The next scheduled run writes it again. If the run warns about `releases.atom`, look for stray tags in its log.

## Rules for changing the workflow

- **Files before clients.** Servers update themselves to the version of the app that connects, from the release's archive. So a release is public only once it is complete, and `latest` images move after it.
- **Exact Node version.** `engines.node` in the root `package.json` stays exact, or the command-line archives don't build. There is none for Intel Macs, because Node doesn't support it there.
- **Old database.** `scripts/fixtures/desktop-launch` is an old snapshot on purpose: packaged apps have to migrate it. Never make it again.
- **Upstream's jobs** that deploy its relay, websites, npm and AUR packages, and Discord notices are skipped here. Keep them: `.github/scripts` tests their steps.

### Windows payload topology and update validation

Windows packages the bundled server in `resources/server.asar`, with native modules and large web assets in `server.asar.unpacked` (updates reuse the assets when they did not change), and embeds the matching-architecture Linux CLI archive as `resources/wsl-runtime.tar.gz` + SHA-256 sidecar (passed via `--wsl-runtime`). Avoid whole-package smart unpacking (keeps unpacked file counts and NSIS differential blockmaps bounded). `scripts/build-desktop-artifact.ts` enforces all structural, native-load, and WSL archive checks at build time.
