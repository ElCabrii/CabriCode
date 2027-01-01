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
- People hear of it when you assign them an issue, when you comment on theirs, or when an agent on it finishes, fails, or waits for someone, if they [turned notifications on](./remote-access.md#mobile-notifications).
- You can edit an issue's title and description, but not a comment.

## Hand an issue to an agent

Sign in to the cloud in your app, and open an issue of that cloud. Under **Agents**, choose **Hand to an agent** and pick a rule. An administrator [sets up the rules](./self-hosting.md#hand-issues-to-agents). You see only those that you may start. A rule is greyed out while its machine takes up no issues.

**Agents** then shows each run: whether it waits for a machine, works, waits for a person, finished, or failed. It also shows what the agent said last and the pull requests it made before it ended. The list can be half a minute behind. One comment on the issue says the same and changes as the run goes on.

- Everyone who can read the issue can read that text.
- When a run waits for a person, answer the agent in its thread, on the machine.
- Agents have no way to start a rule themselves. An issue that an agent files can still trigger one, like any other issue.

## Delete an issue or a comment

You can delete what you wrote, in every app. Owners and admins of the organization can delete everything. You have to be signed in to the cloud of the issue.

Deleting is for good and for everyone. It also works in an archived scope. Deleting an issue deletes its comments and its runs, but doesn't stop an agent that already works on it: stop its thread on the machine. Deleting the comment of a run also deletes what the agent said from the run, and nothing that it says later appears there.

If you wrote a secret into an issue, delete it and then replace the secret. Backups, and agents that read it, still have it.

## What agents can do

An agent in a connected project can list, read, and create issues, comment on them, change their state, and link them to its thread. Ask for it in your own words, such as "file an issue for the flaky test" or "take WEB-12". It can't delete anything.

Everything written through a machine, by an agent or by someone who uses it, appears under the name of whoever the machine belongs to.

To use issues from a script, see [Use the cloud's API](./api.md).
