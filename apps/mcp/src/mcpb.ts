import type { McpbManifestAny } from "@anthropic-ai/mcpb";
import pkg from "../package.json" with { type: "json" };
import type { DiscoveryDocument } from "./discovery.js";

/**
 * The bundle's name.
 *
 * @remarks
 * Three constraints, each held by a test:
 *
 * - No `skillset` substring: Claude Code and Cowork refuse to start a bundle
 *   whose name contains it, as a reserved internal server name (ADR-0037).
 * - Short: a host shows each tool to the model as `mcp__<name>__<tool>`, and
 *   the Claude API rejects a tool name over 64 characters.
 * - Stable: a host keys the installed extension off this name, so a change to
 *   it makes a new extension and loses the settings entered under the old name.
 */
export const MCPB_NAME = "ai-registry-by-labs-at-quicko";

/** What a host shows people; never part of a tool name, so it can be longer than {@link MCPB_NAME}. */
export const MCPB_DISPLAY_NAME = "AI Resource Registry by Labs@Quicko";

/**
 * Builds the MCPB `manifest.json` the `.mcpb` bundle is packed with.
 *
 * @param discovery - The server as it reports itself, from
 * `buildDiscoveryDocument` — the source of every tool the manifest lists.
 * @returns A manifest in MCPB format 0.3.
 *
 * @remarks
 * Generated at pack time rather than kept in the repository, so the bundle's
 * version, description, license, and tools cannot drift from `package.json`
 * and the server the way a hand-kept copy did. What is written here is only
 * what nothing else knows: the display name, how a host runs the server, and
 * the two settings it asks for on install (ADR-0037), both required — `registry`,
 * and a `token` marked `sensitive` so a host keeps it out of plain config.
 *
 * The server runs with `--scope user`: a bundle is installed once per host,
 * not per project, so its Skills go to the home directory.
 *
 * Tools carry their full descriptions, the same ones an Agent sees, so a host
 * showing them before install shows what the server actually does.
 *
 * @example
 * ```ts
 * const manifest = buildMcpbManifest(await buildDiscoveryDocument());
 * ```
 */
export function buildMcpbManifest(discovery: DiscoveryDocument): McpbManifestAny {
  return {
    manifest_version: "0.3",
    name: MCPB_NAME,
    display_name: MCPB_DISPLAY_NAME,
    version: pkg.version,
    description: pkg.description,
    long_description:
      "Search a team's self-hosted Skillset Registry, install Skills for the detected Agent, and publish a Skill " +
      "to the Registry, from this project or from a repository you can clone. Install the Registry's Plugins for " +
      "Claude Code, Cursor, or Codex and keep them up to date, and add its MCP Servers to a project's .mcp.json. " +
      "It needs a Token from the Registry; publishing needs one with the writer role.",
    author: { name: "Quicko" },
    repository: { type: "git", url: "https://github.com/org-quicko/skillset" },
    license: pkg.license,
    server: {
      type: "node",
      entry_point: "dist/cli.js",
      mcp_config: {
        command: "node",
        args: ["${__dirname}/dist/cli.js", "--registry", "${user_config.registry}", "--scope", "user"],
        env: { SKILLSET_TOKEN: "${user_config.token}" },
      },
    },
    tools: discovery.tools.map((tool) => ({ name: tool.name, description: tool.description ?? "" })),
    tools_generated: false,
    user_config: {
      registry: {
        type: "string",
        title: "Registry URL",
        description: "The self-hosted Skillset Registry to talk to.",
        required: true,
      },
      token: {
        type: "string",
        title: "Token",
        description:
          "A Token from the Registry (your profile → Tokens). Searching, reading, and installing need it; " +
          "publishing needs the writer role.",
        sensitive: true,
        required: true,
      },
    },
    compatibility: { runtimes: { node: ">=18" } },
  };
}
