# Every Catalog Read Needs a Session or a Token

Listing, searching, reading a Resource, and downloading or previewing its Artifact need a
session or a Token, of any role. This includes Tags, the Claude Code marketplace at
`/.claude-plugin/marketplace.json`, and an MCP Server's `/mcp-servers/{name}/README.md`. A
signed-out visitor to the web interface is sent to the login page.

Health, first-run setup, signing in, the list of enabled Identity Providers, `/openapi.json`,
`/mcp`, `/mcp.mcpb`, and the web interface's static files stay public. No caller can sign in
without them, and none of them holds a Resource.

> **Supersedes ADR-0013.** That ADR made the operator's network the confidentiality boundary
> for reads. A Registry that people outside the team can reach has no such boundary, so the
> application holds it again, as ADR-0005 first described.

## Considered Options

**Keep reads public and restrict the network.** ADR-0013's answer: a VPN or an authenticating
reverse proxy. Rejected: a proxy in front of the whole Registry also stands in front of the CLI,
the MCP server, and Claude Code, which each already know how to send the Registry's own Token.

**A setting that turns the requirement on.** Rejected: it doubles the behaviour to test and to
document, and no deployment has asked to stay public.

**Leave the marketplace public.** Rejected: it lists every Claude Code Plugin with an address to
download it, which is the catalog by another route (ADR-0030 rejected this for the same reason).

## Consequences

- The `reader` role grants something again: reading the catalog.
- The CLI and the MCP server need a Token to search and install.
- Claude Code sends a Token to a URL marketplace only through `headers` or `headersHelper` on
  that marketplace's `extraKnownMarketplaces` entry in user settings. These headers also go to
  archive URLs on the same origin. `claude plugin marketplace add` has no header option.
- So `skillset plugins install` and `skillset plugins update` always download the Plugin with the
  Token into the local `skillset-local` marketplace, for every Registry. The Registry's own
  marketplace and its archives stay behind the same requirement, for a User who declares it in
  their settings.
- Artifact bytes are served with `Cache-Control: private, no-store`, so that a shared cache
  cannot hand them to a caller who never authenticated.
- A User whose generated password is still pending replacement cannot read the catalog until it
  is replaced.
