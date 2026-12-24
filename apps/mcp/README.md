# @in-org-quicko/skillset-mcp

MCP server for searching, installing, and publishing Skills on a [Skillset](https://github.com/org-quicko/skillset) Registry, over stdio.

## Usage

Run directly with `npx` — no install step needed:

```sh
SKILLSET_TOKEN=<token> npx @in-org-quicko/skillset-mcp --registry <url>
```

Every Registry request needs a Token, minted in the Registry's web interface (your profile → **Tokens**).

Or configure it in an MCP client's config, e.g.:

```json
{
  "mcpServers": {
    "skill-registry": {
      "command": "npx",
      "args": ["-y", "@in-org-quicko/skillset-mcp", "--registry", "<url>"],
      "env": { "SKILLSET_TOKEN": "<token>" }
    }
  }
}
```

The server key is yours to pick, but avoid any name containing `skillset` — some hosts (observed on
Claude Code / Cowork) reserve it internally and refuse to start a server registered under it, with
"Its name collides with a reserved internal server name". Not just the bare word: `skillset-registry`
collided too. The MCPB bundle's own `manifest.json` uses the name `ai-registry-by-labs-at-quicko` and the display
name "AI Resource Registry by Labs@Quicko", with no `skillset` substring in either (#65). The name is kept short
because hosts prefix every tool with it (`mcp__<name>__<tool>`), and the result must fit in 64 characters.

### Installing as an MCPB extension

For a host that only accepts a bundle (e.g. Claude Desktop's Extensions UI) rather than running an
arbitrary command, build and install `skillset-mcp.mcpb` instead:

```sh
bun run package:mcpb
```

This builds `dist/cli.js` — the whole server, with every dependency already inlined — and packs it
into one `.mcpb` file with no `node_modules` inside it. The bundle's `manifest.json` is generated
at pack time (`src/mcpb.ts`): its version and description come from `package.json`, and its tools
from the server itself, so there is no manifest in the repository to keep in step. Open the
resulting file with the host's extension installer, which will prompt for the two settings the
manifest declares: the Registry URL and a Token (with the writer role to use `publish_skill`). The
bundle runs the server with `--scope user`, so `install_skills` installs to the home directory.

Unlike `npx`, an installed bundle does **not** update itself — reinstall it to pick up a new
version (see `docs/adr/0037-mcpb-packaging-is-an-additional-pinned-channel.md`).

**The extension won't do anything until you fill in the Registry URL.** A host that requires
configuration (Claude Desktop, at least) installs the extension but leaves it disabled until its
required settings are filled in — check its logs for "has missing required configuration, not
enabling automatically" if the model never seems to see the tools at all. Open the extension's own
settings (not the chat) and set the Registry URL there; a disabled extension isn't offered to the
model, so no phrasing in a chat message will make it get called. This also means changing
the bundle's `name` (`MCPB_NAME` in `src/mcpb.ts`) (as ADR-0037's Consequences describes doing twice, chasing a naming
collision) creates a new extension identity to that host and loses whatever was configured under
the old name — expect to redo this after a rename.

### Options

| Flag / env var | Default | Description |
| --- | --- | --- |
| `--registry <url>` / `SKILLSET_REGISTRY` | *(required)* | The Registry to talk to |
| `--token <secret>` / `SKILLSET_TOKEN` | *(none)* | Needed by every tool that contacts the Registry; `publish_skill` needs the writer role. Without one the server still starts |
| `--scope <project\|user>` | `project` | Where `install_skills` installs to |
| `--agent <id>` | *(auto-detected)* | Overrides Agent detection |
| `--log-level <debug\|info\|warn\|error>` | `warn` | Diagnostics verbosity (stderr only) |

### Tools

Two sets, because the Registry's catalog and this project's installed copies are different
things and an Agent needs to tell them apart.

The Registry:

- `search_skills` — search the catalog, or list all of it when given no query. Each result
  carries `allowed_tools`, so what a Skill claims the right to reach is visible before the
  install that grants it — not only on the `read_skill` a caller may skip
- `read_skill` — read one Skill's `SKILL.md` and file list **without installing it**. Both it and
  `search_skills` report `source`: the repository URL a Skill was imported from, or the
  Registry's own domain in reverse-DNS notation when it was published straight to it
- `install_skills` — download and install one or more Skills for the detected (or given) Agent.
  A Skill already installed comes back `refused` with an `installed` field — `current`,
  `outdated`, `modified`, or `untracked` — saying what overwriting it would cost
- `publish_skill` — publish a Skill to the Registry (requires a Token): the one at a directory in this project (`path`), or one from a GitHub or GitLab repository (`url` with `name`), cloned with your own git credentials

The Registry describes this server at `GET /mcp` using `resources/mcp.json`, generated from the server
itself. After changing a tool, regenerate it with `bun run --filter @in-org-quicko/skillset-mcp discovery`;
a test fails while it is stale.

This project:

- `installed_skills` — what is installed here, each as `current`, `outdated`, `modified`, or `missing`
- `update_skills` — re-download whatever the Registry has moved on from
- `remove_skills` — uninstall Skills from this project

Plugins and MCP Servers:

- `search_plugins` — search the Registry's Plugins by name, or list them all
- `search_mcp_servers` — search the Registry's MCP Servers by name, description, or README, or list them all
- `install_plugin` — install a Plugin for Claude Code, Cursor, or Codex; for the detected Agent
  unless `agent` names another. Plugins install per User, through the agent's own CLI
- `update_plugins` — update Plugins installed with `install_plugin` or `skillset plugins install`;
  both record installs in the same `plugins.json` beside the CLI's config
- `install_mcp_server` — add an MCP Server to this project's `.mcp.json` (project scope only)

`install_skills` and `update_skills` record what they wrote in a `skillset-lock.json` at the
project root (or the home directory, under `--scope user`). That is what `installed_skills`
reads to tell a stale copy from one someone has edited, and why `update_skills` refuses an
edited Skill unless asked to `force` it — see
[ADR-0038](../../docs/adr/0038-a-lockfile-records-what-was-installed.md).

### Resources

Two MCP `resources` templates expose the same catalog outside a tool call, for a host that
lists and reads resources directly:

- `skillset://skills/{name}` — one Skill's `SKILL.md` body; `name` completes against the catalog
- `skillset://tags/{tag}` — the Skills carrying one Tag; `tag` completes against the Tag catalog

`search_skills` also accepts a `cursor` (from a previous call's `next_cursor`) to page past its
own `limit`, and every tool declares an `outputSchema` matching its `structuredContent`.

## License

AGPL-3.0-only
