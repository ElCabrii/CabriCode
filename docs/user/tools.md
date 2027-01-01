# MCP servers and skills

In **Settings → Tools**, select the environment and **All projects**. Choose **Add server** for a new configuration or **Found in your agents → Add** to copy an existing one. Both apply to the whole environment. For [one project](#per-project), ask an agent to add the server there.

Mark credentials **Secret**. Supply keys and sign in again on each host. To connect another app to CabriCode see [Outside agents](./outside-agents.md).

Command servers normally start on demand. Enable **Start with every session** for file watchers or ports. Codex picks up changes on the next message after background work finishes. For stale tools or startup failures run **Restart agent session** in the command palette.

## MCP servers

To edit `~/.cabricode/userdata/settings.json` on the host, use lowercase names starting with a letter, up to 48 letters, digits, underscores or hyphens. Names `t3-code` and `t3-code-direct` are reserved. Use variable references for secrets. Invalid JSON can reset behavior to defaults until fixed.

```json
{
  "mcpServers": {
    "playwright": { "command": "npx", "args": ["@playwright/mcp@latest"] },
    "github": {
      "url": "https://api.githubcopilot.com/mcp/",
      "headers": { "Authorization": "Bearer ${GITHUB_TOKEN}" }
    }
  }
}
```

A missing host variable skips the server. Check the server log and [service environment](./background-service.md#configure-the-service-environment). Preserve `"valueRedacted": true` entries and set secrets again after renaming. To disable a server use `"enabled": false`.

For OAuth choose **Sign in** and finish in the browser. If registration is required, enter **OAuth client** in Settings. For sign-in managed by an individual agent, leave the server in that agent's own config.

These servers come on top of the ones each agent loads from its own config. CabriCode doesn't edit
that config, unless you use [one setup for all your agents](#one-setup-for-all-your-agents). Claude, Codex, Grok Build, OpenCode, GitHub Copilot and the ACP agents (such as Kiro and Antigravity) get
them. An ACP agent that doesn't support URL servers gets only the command ones, plus the servers
CabriCode signed in to through the MCP gateway. OpenCode 1.x gets
them only when CabriCode starts the OpenCode server, not on one set by URL. Muse Code and Pi aren't
supported yet.

## Skills

`"disabledSkills": ["grill-me"]` hides those skills from agents on the environment. Use each skill's
exact name. Only Claude, Codex, Grok Build, OpenCode and GitHub Copilot apply it; other agents
have no way to hide one skill, so they can still use it.

## Per project

Select a project in **Settings → Tools** to edit, remove or sign in to its existing servers. To add a server manually, use the project ID under `projectSettingsOverrides` in `settings.json`.

```json
{
  "projectSettingsOverrides": {
    "<project id>": {
      "mcpServers": {
        "linear": { "enabled": false },
        "tracker": { "command": "tracker-mcp" }
      },
      "disabledSkills": { "grill-me": false, "prepare-pr": true }
    }
  }
}
```

A server with a command or URL is added to the project, replacing an environment server of the same
name. One with only `"enabled"` switches an environment server off or on for the project. Under
`disabledSkills`, `true` hides a skill in the project and `false` brings back one the environment
hides.

## One setup for all your agents

Each agent looks for instructions, skills and MCP servers in a place of its own. Keep one copy of them,
and CabriCode gives it to Claude Code, Codex, Antigravity, OpenCode, Cursor, Copilot, Kiro and fx, also
when you start them outside CabriCode.

1. Run `cabricode harness init` on the machine with your agents. It creates `~/.cabricode/harness`.
2. Put your instructions in `AGENTS.md` there, your skills in `skills/`, and your MCP servers in
   `mcp.json`.
3. Run `cabricode harness sync --dry-run` to see what would change, and then `cabricode harness sync`.

After that, CabriCode repeats the sync every minute while its server runs. `cabricode harness status`
shows what each agent has.

- Instructions and skills become links to your copy. MCP servers are added to each agent's own config
  file, which keeps its other entries.
- A file that you already have is left alone. `--force` replaces it, and keeps the old one with
  `.cabricode-backup` at the end of its name.
- `--harnesses claude,codex` picks the agents, and `--all` includes those that aren't installed.
- To stop, set `"enabled": false` in `~/.cabricode/harness/config.json`.

To do the same for one repository, run `cabricode harness link-project` in it. It links the files in
`.cabricode/`, and keeps the links out of `git status`.
