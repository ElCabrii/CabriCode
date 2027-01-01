# Changelog

What changed in CabriCode, in words for the people who use it. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/). Changes that come from T3 Code are in [its release notes](https://github.com/pingdotgg/t3code/releases).

## Unreleased

This is everything since the fork began, compared with T3 Code. [What is different from T3 Code](docs/user/differences.md) has the links to each guide.

### Added

**Cloud**

- A cloud you host yourself with Docker Compose: accounts, the web app, and access to your machines from anywhere.
- An administration dashboard for people, organizations, machines, and settings.
- Organizations with teams and roles, and access to single machines that can end by itself.
- Ready-made container images for x64 and ARM servers. `CABRICODE_VERSION` chooses the release.
- `deploy/backup.sh`, which saves the database, deletes old backups, and tests that one can be restored.

**Working together**

- Issues, in every app and for agents, with webhooks for Slack and scripts.
- Rules that hand issues to agents: by hand from the issue, for new issues and labels, or on a schedule. The issue shows how each run ends, with its result and pull requests.
- Limits for how many agents work at once, per rule and per machine, and a reason whenever a rule starts none.
- Deleting issues and comments for good.
- Read-only copies of conversations, for your organization or by link.
- Names on messages, who else has a thread open, and handoffs to a teammate.
- Sandboxes: short-lived machines that members start from any app, and a Docker provisioner to run them on your own hardware. A ready image links itself to whoever started it, and brings the command line tools of the common agents.
- AI provider keys in your account, for your sandboxes. You see which keys go along before you start one, and can keep them back.
- Secrets that an organization or a team shares with its sandboxes, and a list of the domains that a sandbox may reach.

**Security and administration**

- Two-factor authentication, and rules for it in an organization.
- Single sign-on with OpenID Connect and SAML, roles by group, and accounts through SCIM.
- Signed policies and a list of MCP servers, published from the dashboard.
- Themes, starting models, skills, and prompts for a whole organization. Its skills load into the agents of every linked machine, and each person can turn that off.
- An audit log with export, webhooks, and read-only tokens.
- Usage per person and model, and budgets with warnings. Both are off by default. A budget can also stop rules from starting agents, and people from starting sandboxes, once it is used up.
- New server secrets without signing anyone out.

**On your machines**

- `cabricode harness`: one set of instructions, skills, and MCP servers for all your agents. It never replaces an MCP server that you added yourself.
- Webhook tasks show the machine's public address. Your cloud can hold their webhooks for up to 24 hours while the machine is offline.
- `cabricode connect` and `cabricode up` also work without a release to download: they link a new machine and print a command that runs the server.
- Releases on GitHub: desktop apps for macOS, Windows, and Linux, and the `cabricode` command.
- A homelab guide, and two ways to build an Android app for your cloud.

### Changed

- The product is called CabriCode, its command `cabricode`, and its data folder `~/.cabricode`. It runs next to T3 Code without touching its data.
- Sign-in uses accounts on your own cloud. On a phone it opens in the browser.
- Nothing is sent to a telemetry service unless whoever runs the server sets one up.
- Access through the cloud ends within an hour when the cloud is down.
- CabriCode has version numbers of its own, from `1.0.0`.
- The macOS and Windows apps are not signed yet. Your system warns you, and the macOS app can't update itself.

### Removed

- Everything that needs T3 Tools' services: T3 Connect, T3 Chat linking, push notifications and Live Activities, and crash reports from phones.
- Passkeys and Sign in with Apple.
- Installs from npm, Homebrew, winget, and the app stores.
