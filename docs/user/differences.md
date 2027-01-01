# What is different from T3 Code

CabriCode is an unofficial fork of [T3 Code](https://github.com/pingdotgg/t3code), which T3 Tools makes. It follows T3 Code closely: threads, agents, worktrees, diffs, the terminal, the browser, and the rest work the same. This page lists what doesn't.

The main difference is the cloud. T3 Code connects your devices through a service that T3 Tools runs. CabriCode has no such service. You [host your own](./self-hosting.md), and it does more for teams. You can also use CabriCode without any cloud.

## Added

### For everyone with a cloud

| What                      | In short                                                                                                                        | Read more                                                                    |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| Your own cloud            | Accounts, sign-in, and access to your machines run on your server, from one Docker Compose file and published images.           | [Host your own](./self-hosting.md)                                           |
| Access for other people   | Let a person, a role, or a team use one of your machines, with a level and an end date. You see who has access, and can end it. | [Give other people access](./remote-access.md#give-other-people-access)      |
| One app for every cloud   | Enter your organization's address in any app, and change it later. No build of your own.                                        | [Enter your address](./self-hosting.md#enter-your-address)                   |
| Issues                    | Your organization has its own issue tracker, in every app and for your agents.                                                  | [Issues](./issues.md)                                                        |
| Shared conversations      | Publish a read-only copy of a thread, for your organization or for anyone with the link.                                        | [Share a copy](./team.md#share-a-copy-of-a-conversation)                     |
| Names and presence        | See who sent each message, and who else has a thread open.                                                                      | [Who else is in a thread](./team.md#see-who-else-is-in-a-thread)             |
| Handoffs                  | Ask a teammate to take over a thread. It waits in their inbox.                                                                  | [Hand off a thread](./team.md#hand-off-a-thread)                             |
| Notifications             | Hear about agents, handoffs, issues, and budgets while CabriCode is closed: in the browser, by email, or on the phone.          | [Mobile notifications](./remote-access.md#mobile-notifications)              |
| Sandboxes                 | Start a short-lived machine when you need one. It links itself to your account, and stops when you leave it idle.               | [Sandboxes](./self-hosting.md#let-your-team-launch-sandboxes)                |
| Forgotten passwords       | Get a link by email to choose a new one, if your cloud sends email.                                                             | [Forgotten passwords](./self-hosting.md#when-someone-forgets-their-password) |
| API keys                  | Use the issue tracker from scripts and other tools.                                                                             | [Use the API](./api.md)                                                      |
| AI provider keys          | Save keys in your account, so that agents in your sandboxes can work.                                                           | [Save keys](./team.md#save-ai-provider-keys-for-sandboxes)                   |
| Two-factor authentication | Protect your password with an authenticator app and backup codes.                                                               | [Second factor](./self-hosting.md#ask-for-a-second-factor)                   |

### For everyone, also without a cloud

| What                          | In short                                                                        | Read more                                                                                 |
| ----------------------------- | ------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| One setup for all your agents | Keep one set of instructions, skills, and MCP servers, and every agent gets it. | [Shared agent files](./harness.md)                                                        |
| Homelab kit                   | A guide and scripts for a server, agent machines, and sandboxes at home.        | [Homelab guide](https://github.com/ElCabrii/CabriCode/blob/main/deploy/homelab/README.md) |
| Android app builder           | Build an APK yourself, with Docker or on GitHub.                                | [Mobile app](./install.md#mobile-app)                                                     |

### For administrators

| What                            | In short                                                                                                                                                                | Read more                                                                                                             |
| ------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| Administration dashboard        | A separate website to manage people, organizations, machines, and settings. English only.                                                                               | [First administrator](./self-hosting.md#4-create-the-first-administrator)                                             |
| Organizations, teams, and roles | People are viewers, members, admins, or owners. Only a superadmin creates organizations.                                                                                | [Invite your team](./self-hosting.md#5-invite-your-team)                                                              |
| Limits for an organization      | Limit public links, guest links, API keys, and how long access lasts, or allow sandboxes only.                                                                          | [Invite your team](./self-hosting.md#5-invite-your-team)                                                              |
| Single sign-on                  | Sign in with OpenID Connect or SAML, require it for a domain, and give roles by group.                                                                                  | [Identity provider](./self-hosting.md#sign-in-with-your-identity-provider)                                            |
| Automatic accounts              | Your identity provider adds and removes people through SCIM.                                                                                                            | [SCIM](./self-hosting.md#add-and-remove-people-automatically)                                                         |
| Sign-in rules                   | Require a second factor, or a new sign-in after some days.                                                                                                              | [Second factor](./self-hosting.md#ask-for-a-second-factor)                                                            |
| Machines of the organization    | Shared machines stay when people leave. See each one's version and whether it follows the policy.                                                                       | [Shared machines](./self-hosting.md#keep-shared-machines-when-people-leave)                                           |
| Policies from the dashboard     | Publish a signed policy, and the MCP servers your organization uses, to all machines.                                                                                   | [Policies](./self-hosting.md#manage-your-machines-with-a-policy)                                                      |
| Looks and models                | Give everyone your theme and starting models.                                                                                                                           | [Looks and models](./self-hosting.md#give-everyone-your-organizations-look-and-models)                                |
| Skills and prompts              | Keep skills, prompts, and agent profiles in one place, for everyone or for a team. Skills load into everyone's agents by themselves, and each person can turn that off. | [Share skills](./self-hosting.md#share-skills-and-prompts), [turn them off](./harness.md#skills-of-your-organization) |
| Agents on issues                | Rules give issues to agents, also on a schedule, and the issue shows how it went. Slack and scripts can file issues.                                                    | [Hand issues to agents](./self-hosting.md#hand-issues-to-agents)                                                      |
| Usage and budgets               | See usage per person and model, and get a warning before a budget is used up. A budget can pause rules. Off by default.                                                 | [Usage](./self-hosting.md#see-how-your-team-uses-its-agents)                                                          |
| Audit log                       | See who changed what. Export it, or send it to your own tools or a Slack channel.                                                                                       | [Audit events](./self-hosting.md#send-audit-events-to-your-own-tools)                                                 |
| New secrets without downtime    | Replace the server's secrets without signing anyone out.                                                                                                                | [Change the secrets](./self-hosting.md#change-the-secrets)                                                            |

## Changed

| What                    | T3 Code                                    | CabriCode                                                                                                                                                                                                               |
| ----------------------- | ------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Command                 | `t3`                                       | [`cabricode`](./cli.md)                                                                                                                                                                                                 |
| Data folder             | `~/.t3`                                    | `~/.cabricode`. Both can be on one computer: neither touches the other's data.                                                                                                                                          |
| Links that open the app | `t3code://`                                | `cabricode://`                                                                                                                                                                                                          |
| Accounts                | A T3 Connect account                       | An account on your organization's cloud. The two don't work with each other.                                                                                                                                            |
| Web app                 | A public one                               | Your [cloud's own address](./self-hosting.md#enter-your-address)                                                                                                                                                        |
| Sign-in on a phone      | In the app                                 | In the phone's browser, on your cloud's sign-in page                                                                                                                                                                    |
| Usage events            | Sent to T3 Tools, unless you turn them off | [Not sent to anyone](./telemetry.md), unless whoever runs the server sets an address                                                                                                                                    |
| If the cloud is down    | Devices can stay connected for up to a day | Access through the cloud ends within an hour. [Pair directly](./remote-access.md#reach-one-machine-several-ways) to avoid that.                                                                                         |
| Webhook tasks           | T3 Tools' service passes webhooks on       | They go to your [machine's own address](./project-settings.md#webhook-automations) on your cloud. If you turn it on, the cloud holds them for up to 24 hours while the machine is offline, but fewer than T3 Code does. |
| macOS and Windows apps  | Signed                                     | Not signed yet: [your system warns you](./install.md#open-an-unsigned-app), and the macOS app can't update itself                                                                                                       |
| Version numbers         | `0.1.x`                                    | Its own, from `1.0.0`                                                                                                                                                                                                   |
| Policy files            | T3 Code's folders and registry key         | [CabriCode's own](./managed-policy.md)                                                                                                                                                                                  |

Some names stay as they are in T3 Code, so that projects and scripts work in both: the [`t3.json`](./t3-json.md) file, settings that start with `T3CODE_`, and the names of the tools that agents use.

## Removed or not available

| What                                       | Instead                                                                                                                                                 |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| App Store and Google Play                  | [Build the mobile app](./install.md#mobile-app), or open your cloud in the phone's browser.                                                             |
| npm, Homebrew, winget, and others          | [Install it from GitHub](./install.md).                                                                                                                 |
| Live Activities                            | Your phone gets [notifications](./remote-access.md#mobile-notifications), but no card on the lock screen that follows an agent.                         |
| Push to the released mobile app            | It needs [an app that you build with your own keys](./self-hosting.md#push-to-the-mobile-app). Browsers get push without that.                          |
| Passkeys and Sign in with Apple            | Use a password with a second factor, or your identity provider.                                                                                         |
| T3 Chat                                    | Your T3 Chat account can't be linked.                                                                                                                   |
| Crash reports from the mobile app          | They [stay on your phone](./telemetry.md#diagnostics-that-stay-with-you) until you copy them.                                                           |
| Links to a thread that open the mobile app | They open in the browser, unless whoever builds the app [sets this up](https://github.com/ElCabrii/CabriCode#host-cabricode-cloud-with-docker-compose). |

## License

Nothing changed: the source code is under the MIT License. CabriCode isn't made, supported, or endorsed by T3 Tools. Report problems with CabriCode [here](https://github.com/ElCabrii/CabriCode/issues), not to T3 Code.
