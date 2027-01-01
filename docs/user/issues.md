# CabriCode issues

Your [CabriCode Cloud](./self-hosting.md) has its own issue tracker. Everyone in your organization sees the same issues on every device, and agents can work with them too. It is separate from GitHub, Linear, and Jira: nothing is copied between them. To use those, see [Git, diffs and pull requests](./source-control.md#issues).

## What a scope is

Each issue belongs to a **scope**, for example one for each product or team. A scope has a short key such as `WEB`, so its issues are called `WEB-1`, `WEB-2`, and so on. It also has its own states, labels, and templates. A new organization starts with one scope.

Owners and admins manage scopes in the [dashboard](./self-hosting.md#4-create-the-first-administrator) under **Issues**:

- **Create scope** makes one. Its key can never change.
- **Workflow** sets the states. A new scope has Backlog, Todo, In Progress, In Review, Done, and Canceled.
- **Labels** and **Templates** set what people can pick when they file an issue.
- **Automation** [hands issues to agents](./self-hosting.md#hand-issues-to-agents), and files issues from Slack or a script.
- **Archive** makes a scope read-only.

## Connect a project

1. [Link the machine](./self-hosting.md#6-link-your-machines) to your cloud. It then reads issues without another sign-in.
2. Open **Settings → Source control & issues** and pick the machine.
3. Under **CabriCode**, pick one or more scopes for the project.

Once someone has done this for a repository, other linked machines of the organization that have the same repository pick the scope by themselves. That works only for projects with a Git remote.

If you pick several scopes, agents file new issues in the first one unless you ask for another.

## File an issue

Choose **New issue** in the command palette or on the **Issues** page. Choose where it goes, start from a template if there is one, and write a title. Add a description in Markdown and labels if you like.

The app needs a connection to a machine that has a project connected to the scope, because it reads and writes issues through that machine. Viewers can read issues but not change them.

## Work on an issue

- Open the **Issues** page with **Open issues** in the command palette. Open an issue to read it, comment, and change its state, labels, and who it is assigned to.
- Choose **Link to this thread** to keep an issue with the thread that works on it. The issue then shows its threads on every linked machine, not only yours.
- People hear of it when you assign them an issue or comment on theirs, if they [turned notifications on](./remote-access.md#mobile-notifications).
- Issues and comments can't be deleted, and comments can't be edited. You can edit an issue's title and description, or close it. Don't put secrets in them.

## What agents can do

An agent in a connected project can list, read, and create issues, comment on them, change their state, and link them to its thread. Ask for it in your own words, such as "file an issue for the flaky test" or "take WEB-12".

Everything written through a machine, by an agent or by someone who uses it, appears under the name of whoever the machine belongs to.

To use issues from a script, see [Use the cloud's API](./api.md).
