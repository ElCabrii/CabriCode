# Changelog

What changed in CabriCode, in words for the people who use it. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/). Changes that come from T3 Code are in [its release notes](https://github.com/pingdotgg/t3code/releases).

## Unreleased

There is no release yet. This is everything since the fork began, compared with T3 Code. [What is different from T3 Code](docs/user/differences.md) has the links to each guide.

### Added

**Cloud**

- A cloud you host yourself with Docker Compose: accounts, the web app, and access to your machines from anywhere.
- An administration dashboard for people, organizations, machines, and settings.
- Organizations with teams and roles, and access to single machines that can end by itself.
- `deploy/backup.sh`, which saves the database, deletes old backups, and tests that one can be restored.

**Working together**

- Issues, in every app and for agents, with rules that hand them to agents and webhooks for Slack and scripts.
- Read-only copies of conversations, for your organization or by link.
- Names on messages, who else has a thread open, and handoffs to a teammate.
- Sandboxes: short-lived machines that members start, and a Docker provisioner to run them on your own hardware.
- AI provider keys in your account, for your sandboxes.

**Security and administration**

- Two-factor authentication, and rules for it in an organization.
- Single sign-on with OpenID Connect and SAML, roles by group, and accounts through SCIM.
- Signed policies and a list of MCP servers, published from the dashboard.
- Themes, starting models, skills, and prompts for a whole organization.
- An audit log with export, webhooks, and read-only tokens.
- Usage per person and model, and budgets with warnings. Both are off by default.
- New server secrets without signing anyone out.

**On your machines**

- `cabricode harness`: one set of instructions, skills, and MCP servers for all your agents.
- A homelab guide, and two ways to build an Android app for your cloud.

### Changed

- The product is called CabriCode, its command `cabricode`, and its data folder `~/.cabricode`. It runs next to T3 Code without touching its data.
- Sign-in uses accounts on your own cloud. On a phone it opens in the browser.
- Nothing is sent to a telemetry service unless whoever runs the server sets one up.
- Access through the cloud ends within an hour when the cloud is down.

### Removed

- Everything that needs T3 Tools' services: T3 Connect, T3 Chat linking, push notifications and Live Activities, webhooks kept for machines that are offline, and crash reports from phones.
- Passkeys and Sign in with Apple.
- Installs from npm, Homebrew, winget, and the app stores.
