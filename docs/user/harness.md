# Shared agent files (`cabricode harness`)

Each agent looks for instructions, skills and MCP servers in a place of its own. Keep one set of them, and let CabriCode pass it on to every coding agent on your machine, also when you start one outside CabriCode. It does nothing until you run `cabricode harness init`.

```bash
cabricode harness init
# Put your instructions in ~/.cabricode/harness/AGENTS.md, your skills in
# skills/ there, and your MCP servers in mcp.json. Then look first:
cabricode harness sync --dry-run
cabricode harness sync
```

While CabriCode runs, it syncs again every minute. `cabricode harness status` shows what is linked and the problems of the last run.

## What it writes

It covers the agents that it finds: Claude Code, Codex, Antigravity, OpenCode, Cursor, GitHub Copilot, Kiro and fx. It only writes to their default folders, or to the ones that `CLAUDE_CONFIG_DIR`, `CODEX_HOME`, `COPILOT_HOME`, `FX_HOME` or `XDG_CONFIG_HOME` name. A provider account with a folder of its own in CabriCode is left out.

To cover only some of them, start with `cabricode harness init --harnesses claude,codex`, or list them later under `"harnesses"` in `~/.cabricode/harness/config.json`. `cabricode harness sync --all` includes agents that aren't installed yet.

- **Instructions**: a link from the agent's global file, such as `~/.claude/CLAUDE.md`, to `AGENTS.md`.
- **Skills**: a link in the agent's skills folder for each folder in `skills/`.
- **MCP servers**: each server of `mcp.json`, added to the agent's own config file.

## Your own files are safe

- A file or link that you made stays, and a warning names it. `--force` renames your instruction and skill files to `*.cabricode-backup` and links anyway.
- An MCP server that you added to an agent yourself stays as it is, even with `--force`. Rename one of the two to have both.
- Before the first change to a config file, a copy goes to `<file>.cabricode-backup`. Later changes do not replace that copy.
- When `mcp.json` or an agent's config file has a syntax error, its servers stay as they are until you fix it.
- Comments in JSON files stay. Comments in Codex's `config.toml` are lost when a server changes. The backup still has them.

To stop, set `"enabled": false` in `~/.cabricode/harness/config.json`. What is linked stays until you delete it.

## In a repository

`cabricode harness link-project` links `./.cabricode/AGENTS.md` (or `./AGENTS.md`), skills and `mcp.json` to where each agent looks for them in that folder. It lists the links in `.git/info/exclude`, so that `git status` stays clean.

## Skills of your organization

On a machine linked to your company's CabriCode Cloud, the skills that an admin enabled load into your agents by themselves, also without `cabricode harness init`. They are instructions that your agents follow, so turn them off if you don't trust who writes them.

- **Turn them off or on**: **Settings → Sharing & access → Organization skills**, in any of the apps, or `cabricode harness org-skills off`. Off removes the links at once.
- **See them**: the same settings page and `cabricode harness org-skills` list each skill and the agents that load it. Looking changes nothing.
- When your organization's policy manages this, neither place can change it, and both say who does.
- If you had `"syncOrgSkills": false` in `config.json`, it stays off: CabriCode moves it to this setting and removes the line.
- A skill of yours with the same name stays, and your agent uses yours.
- A skill goes away within 5 minutes after an admin disables or deletes it, and after you unlink the machine.
- Prompts and agent profiles stay files in `~/.cabricode/userdata/org-skills/`. No agent loads them by itself.

An agent session that is already running may need a restart to see a change.
