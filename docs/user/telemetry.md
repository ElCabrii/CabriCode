# Privacy and telemetry

CabriCode sends no usage events, error reports, or traces to anyone by default. Nobody runs a CabriCode telemetry service, and nothing goes to T3 Code's.

## What leaves your machine

- **Your prompts and code** go to the AI provider you chose, under its terms.
- **What you do from another device** passes through the CabriCode Cloud you connected to, where its encryption ends. Whoever runs that server could read it. Over your local network or Tailscale it does not pass there.
- **Downloads and update checks.** CabriCode looks for its own updates on [its GitHub releases](https://github.com/ElCabrii/CabriCode/releases). It reads the list of models from T3 Code's public GitHub repository, and downloads a local voice from T3 Code's GitHub when you install one. None of these requests says who you are, but GitHub sees your address on the internet.
- **Notifications**, only on devices where you turned on push. Your cloud hands each one to the service that reaches the device:
  - For a browser, a service of its maker, such as Google, Mozilla, or Apple. The text is encrypted for your browser, so the service sees only when your cloud sends something to it, and how much.
  - For the mobile app, Apple or Google. They can read the text, and the address inside CabriCode that it opens.
- **The text of a notification** is at most two short lines: names, and the title of a thread, project, issue, handoff, or budget. Messages, notes, and comments are never in it, but a thread's title often comes from your first message. An agent's thread causes one only while **Publish agent activity** is on for its machine. An agent that works on an issue causes one for the issue's people in any case. Email carries the same text through your cloud's mail server, and a Slack channel that an administrator connects gets names and titles too.
- **Usage events**, only if whoever runs the server [turned them on](#turn-usage-events-on).

## What your CabriCode Cloud stores

A cloud belongs to whoever hosts it: you or your organization. Its database holds:

- Your name, email address, password hash, sessions with their device and network address, and two-factor setup.
- Your organizations, teams, roles, and machines, with each machine's name, system, version, and active agents.
- Issues and comments, the repositories they belong to, handoffs, and the conversations you [chose to share](./team.md#share-a-copy-of-a-conversation).
- [AI provider keys](./team.md#save-ai-provider-keys-for-sandboxes) that you saved in your account. They are encrypted, but the server can decrypt them to start a sandbox.
- Sandboxes that you launched, with their name, repository address, and branch.
- The devices on which you turned on push, and what you chose to be told about. Notifications are kept for up to 7 days, without their text once they are sent.
- Webhook requests for a machine that is offline, for up to 24 hours, only if you turned on [**Hold webhooks while offline**](./project-settings.md#webhook-automations). They are encrypted, but the server can decrypt them to deliver them.
- The prompt of every issue that was [handed to an agent](./self-hosting.md#hand-issues-to-agents), which includes the issue's text, and what came of it: the agent's last message, cut to 2,000 characters, which may quote code, and the addresses of its pull requests. Whoever filed the issue with a Slack command gets that message in Slack too.
- Secrets that your organization or a team shares with its sandboxes. They are encrypted, but the server can decrypt them to start a sandbox.
- What administrators set up: skills, prompts, agent profiles, themes, policies, MCP servers, budgets, dispatch rules, sandbox templates, webhooks, and single sign-on.
- Token counts and cost per day and model, only if an administrator turned on [usage analytics](./self-hosting.md#see-how-your-team-uses-its-agents).
- An audit log of sign-ins and administrative changes, by default for 365 days.

It stores no other conversations and no code. To see, correct, or delete your data, ask whoever runs the cloud: a superadmin can delete an account under **Users** in the dashboard.

## Turn usage events on

Someone who wants usage events can run a service that receives them, and set `T3CODE_TELEMETRY_HOST` to its address in the environment of a CabriCode server. Without it, **Settings → General → Privacy & telemetry** is locked and shows `T3CODE_TELEMETRY_HOST`.

With it, choose a level there on web or desktop. Usage events never include prompts, replies, file contents, or repository names.

- **Minimal** (then the default) sends individual events with device and app details, provider, catalog model, permissions, tool names, outcomes, timings, and token counts. Custom model names become a general label.
- **Full** adds filtered custom model names, sign-in type, enabled providers, changed setting names, tool counts, performance, and automatic error reports. **Assume a custom name can identify your company or deployment.**
- **Off** stops usage events, automatic error reports, and agent feedback delivery. Queued events are dropped. Requests that are on their way can finish.

Settings lists computers that differ from this device. Changes apply to connected, writable, unlocked hosts, so check which hosts accepted the change. Raising a host from Off needs confirmation.

Events carry a random ID of the installation and hashed IDs of your account and devices. Ask whoever runs the receiving service how long it keeps them.

## Keep usage events off

You need this only where `T3CODE_TELEMETRY_HOST` is set. Set `T3CODE_TELEMETRY_ENABLED=false` before starting a server. For a service put it in [`service.env`](./background-service.md#configure-the-service-environment) and run `cabricode service restart`. For desktop set it in your login shell or PowerShell profile and restart. For WSL set it in Windows user environment variables. Check that Settings shows a locked level.

Once a host is set, the first of these that applies decides:

1. [Managed policy](./managed-policy.md#other-capabilities) disabling telemetry
2. `DO_NOT_TRACK=1`
3. `T3CODE_TELEMETRY_ENABLED=false`
4. `T3CODE_TELEMETRY_TIER` (`off`, `minimal` or `full`, invalid values mean Off)
5. `T3CODE_TELEMETRY_ENABLED=true` (can override saved Off)
6. CI detection (Off), then saved choice

## Diagnostics that stay with you

- The mobile app records crashes under **Settings → Diagnostics**. They stay on the phone unless you copy them into a report, so read them first: they can include messages and IDs.
- The switches **Send crash reports** and **Send connection traces** under **Settings → About CabriCode → Diagnostics** have an effect only in a mobile app that someone built with a receiver of their own. CabriCode Cloud takes neither.
- **Publish agent activity** under **Settings → Sharing & access** sends the titles, models, and status of threads to your CabriCode Cloud, which may [notify you](#what-leaves-your-machine) about them. Turn it off separately on each host.

## Agent feedback

An agent can write a report about a problem with CabriCode. In **Settings → Maintenance → Agent feedback**, choose **Off**, **When I ask** (default) or **Automatic**. Review redactions before approving. **Include the conversation** adds up to 16 KB of text. Automatic reports omit conversation and free-form text but can include tool names, error codes, provider and model. Reports stay on your machine while telemetry is off, which it is by default. Inspect them with `cabricode feedback list`.

## Export diagnostics to your own OpenTelemetry receiver

This sends traces, metrics, and logs to a receiver that you run. It is off until you enter an address. It is separate from the usage events above, and **Off** does not stop it.

Open **Settings → Maintenance → Diagnostics** (per environment), enter OTLP HTTP endpoints (for example `http://localhost:4318/v1/traces`), save, and restart the server. Use **Test** to check the connection.

`T3CODE_OTLP_*_URL` and the standard `OTEL_EXPORTER_OTLP_*` variables override saved settings. For auth and protobuf, use `T3CODE_OTLP_HEADERS` / `T3CODE_OTLP_PROTOCOL=http/protobuf` or the standard `OTEL_EXPORTER_OTLP_*` equivalents.

Saved endpoints are sent without headers. For a receiver that needs auth headers, set its endpoint with `T3CODE_OTLP_*_URL` plus `T3CODE_OTLP_HEADERS`, or with `OTEL_EXPORTER_OTLP_ENDPOINT` / `OTEL_EXPORTER_OTLP_<SIGNAL>_ENDPOINT` plus the matching `OTEL_EXPORTER_OTLP_[<SIGNAL>_]HEADERS`.
