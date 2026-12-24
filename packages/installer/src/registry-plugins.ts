import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  claudeMarketplaceEntryName,
  extractArtifactFiles,
  formatSkillValidationError,
  PLUGIN_AGENT_IDS,
  PLUGIN_AGENTS,
  registryNamespace,
  SkillValidationError,
  type Plugin,
  type PluginAgent,
} from "@in-org-quicko/skillset-shared";
import { z } from "zod";
import {
  installClaudeCodePluginLocally,
  installCodexPlugin,
  installCursorPlugin,
  type PluginInstallContext,
  type PluginInstallMode,
  type PluginInstallReport,
} from "./plugin-install.js";

/** How a Registry Plugin reaches the installer: the CLI and the MCP server each supply their own HTTP. */
export interface PluginRegistry {
  /** The Registry's URL. */
  registry: string;
  /** Resolves a Plugin by name, and by Namespace when a bare name matches more than one (ADR-0042). */
  fetchPlugin(name: string, namespace: string | undefined): Promise<Plugin>;
  /** Downloads the Plugin's Artifact as zip bytes. */
  downloadArtifact(plugin: Plugin): Promise<Uint8Array>;
}

/** Where a Plugin install runs, plus the file that remembers every install for `update`. */
export interface RegistryPluginContext extends PluginInstallContext {
  recordsPath: string;
}

/** Where a Claude Code install came from; `null` for agents that only ever install from a local copy. */
export type PluginVia = "hosted" | "local" | null;

/** What installing one Registry Plugin for one agent did. */
export interface RegistryPluginInstallReport extends PluginInstallReport {
  via: PluginVia;
}

/** What updating one installed Plugin did. */
export type PluginUpdateOutcome =
  | { name: string; namespace: string; agent: PluginAgent; status: "current"; revision: string }
  | { name: string; namespace: string; agent: PluginAgent; status: "updated"; from: string; to: string; next?: string }
  | { name: string; namespace: string; agent: PluginAgent; status: "failed"; message: string };

/** Which installed Plugins {@link updateRegistryPlugins} considers; omitted fields match all. */
export interface PluginUpdateFilter {
  name?: string;
  namespace?: string;
  agent?: PluginAgent;
  /** Reinstall even when the Registry has nothing newer. */
  force?: boolean;
}

/** The file beside Skillset's config that remembers Plugin installs. */
export const PLUGIN_RECORDS_FILE = "plugins.json";

const PluginInstallRecordSchema = z.object({
  registry: z.string(),
  id: z.string(),
  name: z.string(),
  namespace: z.string(),
  agent: z.enum(PLUGIN_AGENT_IDS),
  /** The Plugin's version as the Registry had it, e.g. `1.2.0+1717000000`. */
  revision: z.string(),
  /** `hosted` marks a Claude Code install from the Registry's hosted marketplace, by an older Skillset. */
  via: z.enum(["hosted", "local"]).nullable(),
  installed_at: z.string(),
});
type PluginInstallRecord = z.infer<typeof PluginInstallRecordSchema>;

const PluginRecordsSchema = z.object({ plugins: z.array(PluginInstallRecordSchema) });

/**
 * Decides where Skillset's config file lives, which the CLI and the MCP server share.
 *
 * @param env - The process environment; `SKILLSET_CONFIG_PATH` wins, then the conventional
 * per-OS location (`%APPDATA%\\skillset\\config.json` on Windows,
 * `$XDG_CONFIG_HOME/skillset/config.json` or `~/.config/skillset/config.json` elsewhere).
 * @returns An absolute path, which need not exist yet.
 *
 * @example
 * ```ts
 * resolveConfigPath({ XDG_CONFIG_HOME: "/home/dev/.config" });
 * // -> "/home/dev/.config/skillset/config.json"
 * ```
 */
export function resolveConfigPath(env: Record<string, string | undefined>): string {
  if (env.SKILLSET_CONFIG_PATH) return env.SKILLSET_CONFIG_PATH;
  if (env.APPDATA) return join(env.APPDATA, "skillset", "config.json");

  const configDir = env.XDG_CONFIG_HOME || join(env.HOME ?? env.USERPROFILE ?? "", ".config");
  return join(configDir, "skillset", "config.json");
}

async function readRecords(path: string): Promise<PluginInstallRecord[]> {
  try {
    return PluginRecordsSchema.parse(JSON.parse(await readFile(path, "utf8"))).plugins;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw new Error(`${path} is not a valid Skillset plugins file.`);
  }
}

async function writeRecords(path: string, records: readonly PluginInstallRecord[]): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify({ plugins: records }, null, 2)}\n`);
}

function sameInstall(a: Pick<PluginInstallRecord, "registry" | "namespace" | "name" | "agent">) {
  return (b: PluginInstallRecord) =>
    b.registry === a.registry && b.namespace === a.namespace && b.name === a.name && b.agent === a.agent;
}

/**
 * A Plugin's revision: its manifest version plus when it was last published, the same
 * version the Registry's Claude Code marketplace gives it, so a republish of an unchanged
 * manifest version still reads as new (ADR-0002).
 */
function revisionOf(plugin: Plugin): string {
  return `${plugin.version ?? "0.0.0"}+${Math.floor(new Date(plugin.updated_at).getTime() / 1000)}`;
}

/** Downloads and inspects a Plugin's Artifact; a failed inspection throws naming the rule it broke. */
async function downloadPluginFiles(source: PluginRegistry, plugin: Plugin) {
  const bytes = await source.downloadArtifact(plugin);
  try {
    return extractArtifactFiles(bytes);
  } catch (error) {
    if (error instanceof SkillValidationError) throw new Error(formatSkillValidationError(error));
    throw error;
  }
}

/** A Plugin's name in Claude Code: its own for the Registry's Namespace, else qualified by the Namespace. */
function claudeEntryName(plugin: Pick<PluginInstallRecord, "registry" | "name" | "namespace">): string {
  const isOwn = plugin.namespace === registryNamespace(plugin.registry);
  return claudeMarketplaceEntryName(plugin.name, plugin.namespace, isOwn);
}

async function installForAgent(
  ctx: RegistryPluginContext,
  source: PluginRegistry,
  plugin: Plugin,
  agent: PluginAgent,
  mode: PluginInstallMode,
): Promise<RegistryPluginInstallReport> {
  const files = await downloadPluginFiles(source, plugin);
  if (agent === "claude-code") {
    const name = claudeEntryName({ ...plugin, registry: source.registry });
    const report = await installClaudeCodePluginLocally(ctx, name, files, revisionOf(plugin), mode);
    return { ...report, via: "local" };
  }
  const report =
    agent === "cursor"
      ? await installCursorPlugin(ctx, plugin.name, files)
      : await installCodexPlugin(ctx, plugin.name, files);
  return { ...report, via: null };
}

/**
 * Installs a Registry Plugin for one agent and remembers the install, so
 * {@link updateRegistryPlugins} can bring it up to date later.
 *
 * @remarks
 * Each agent installs its own way: Claude Code through a local Skillset marketplace, Cursor by
 * copying the files to `~/.cursor/plugins/local/<name>/`, and Codex through a local Skillset
 * marketplace and `codex plugin add`. Installing one already installed updates it, and a
 * disabled one stays disabled. Claude Code knows a Plugin from another Namespace by a Namespaced
 * name, so two of one name stay apart. A copy Claude Code got from the Registry's hosted
 * marketplace is not touched: `next` tells the User how to remove it. The caller decides
 * `agent`; this does not check the Plugin has a manifest for it.
 *
 * @param ctx - The home directory, how to run an agent's CLI, and where install records live.
 * @param source - How to reach the Registry.
 * @param plugin - The Plugin, as the Registry reported it.
 * @param agent - The agent to install for.
 * @returns What the install did.
 * @throws Error when the agent's CLI is missing or fails, when the records file is malformed,
 * or, naming the rule, when the downloaded Artifact fails inspection.
 * @example
 * ```ts
 * const report = await installRegistryPlugin(ctx, source, plugin, "cursor");
 * report.path; // -> "/Users/me/.cursor/plugins/local/review-suite"
 * ```
 */
export async function installRegistryPlugin(
  ctx: RegistryPluginContext,
  source: PluginRegistry,
  plugin: Plugin,
  agent: PluginAgent,
): Promise<RegistryPluginInstallReport> {
  const records = await readRecords(ctx.recordsPath);
  const key = { registry: source.registry, namespace: plugin.namespace, name: plugin.name, agent };
  const hosted = records.find(sameInstall(key))?.via === "hosted";
  const report = await installAndRecord(ctx, source, plugin, agent, "install");
  if (!hosted) return report;

  const entry = claudeEntryName({ ...plugin, registry: source.registry });
  const removeOld =
    "If Claude Code still has the copy from the Registry's hosted marketplace, it loads the Plugin twice. " +
    `To remove that copy, ${removeHostedCopy(entry)}. Its saved data and settings are not carried over.`;
  return { ...report, next: [report.next, removeOld].filter(Boolean).join(" ") };
}

async function installAndRecord(
  ctx: RegistryPluginContext,
  source: PluginRegistry,
  plugin: Plugin,
  agent: PluginAgent,
  mode: PluginInstallMode,
): Promise<RegistryPluginInstallReport> {
  const report = await installForAgent(ctx, source, plugin, agent, mode);
  const records = await readRecords(ctx.recordsPath);
  const key = { registry: source.registry, namespace: plugin.namespace, name: plugin.name, agent };
  const record: PluginInstallRecord = {
    ...key,
    id: plugin.id,
    revision: revisionOf(plugin),
    via: report.via,
    installed_at: new Date().toISOString(),
  };
  await writeRecords(ctx.recordsPath, [...records.filter((r) => !sameInstall(key)(r)), record]);
  return report;
}

/**
 * How to remove the copy Claude Code got from the hosted marketplace. It names the marketplace,
 * which only Claude Code knows: the bare name can remove another marketplace's Plugin.
 */
function removeHostedCopy(entry: string): string {
  return (
    "find its marketplace name with `claude plugin list`, then run " +
    `\`claude plugin uninstall ${entry}@<marketplace> --keep-data\` (skip this if Claude Code no longer has that copy)`
  );
}

/** Why `update` leaves a hosted install alone, and the two steps that move it by hand. */
function moveByHandMessage(record: PluginInstallRecord): string {
  return (
    "Claude Code has it from the Registry's hosted marketplace, which now needs a Token. To move it, " +
    `${removeHostedCopy(claudeEntryName(record))}. Then run \`${installCommand(record)}\`. ` +
    "Its saved data and settings are not carried over."
  );
}

/** The `plugins install` that installs exactly this record again. */
function installCommand(record: PluginInstallRecord): string {
  return `skillset plugins install ${record.name} --namespace ${record.namespace} --agent ${record.agent}`;
}

/**
 * Brings remembered Plugin installs up to date with the Registry.
 *
 * @remarks
 * Only installs {@link installRegistryPlugin} recorded from `source.registry` are known; a
 * Plugin installed some other way is left alone. One whose revision (manifest version plus
 * publish time) is unchanged is reported current and not touched. An update never installs:
 * one the User uninstalled from Claude Code fails, naming the command that installs it again. So
 * does one Claude Code got from the hosted marketplace, without any request, with the commands
 * that move it. One that failed does not stop the rest.
 *
 * @param ctx - As for {@link installRegistryPlugin}.
 * @param source - How to reach the Registry.
 * @param filter - Which Plugin, Namespace and agent to update, and whether to force it.
 * @returns One outcome per installed Plugin and agent considered.
 * @throws Error when `filter.name` is set and no matching install was recorded, or when the
 * records file is malformed.
 * @example
 * ```ts
 * const outcomes = await updateRegistryPlugins(ctx, source, {});
 * ```
 */
export async function updateRegistryPlugins(
  ctx: RegistryPluginContext,
  source: PluginRegistry,
  filter: PluginUpdateFilter,
): Promise<PluginUpdateOutcome[]> {
  const installed = (await readRecords(ctx.recordsPath)).filter(
    (record) =>
      record.registry === source.registry &&
      (filter.name === undefined || record.name === filter.name) &&
      (filter.namespace === undefined || record.namespace === filter.namespace) &&
      (filter.agent === undefined || record.agent === filter.agent),
  );
  if (filter.name !== undefined && installed.length === 0) {
    throw new Error(`"${filter.name}" was not installed with Skillset from ${source.registry}.`);
  }

  const outcomes: PluginUpdateOutcome[] = [];
  for (const record of installed) {
    const base = { name: record.name, namespace: record.namespace, agent: record.agent };
    if (record.via === "hosted") {
      outcomes.push({ ...base, status: "failed", message: moveByHandMessage(record) });
      continue;
    }
    try {
      const plugin = await source.fetchPlugin(record.name, record.namespace);
      if (!plugin.agents.includes(record.agent)) {
        throw new Error(`It no longer has a ${PLUGIN_AGENTS[record.agent].label} manifest.`);
      }
      const revision = revisionOf(plugin);
      if (revision === record.revision && !filter.force) {
        outcomes.push({ ...base, status: "current", revision });
        continue;
      }
      const report = await installAndRecord(ctx, source, plugin, record.agent, "update");
      outcomes.push({ ...base, status: "updated", from: record.revision, to: revision, next: report.next });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      // What `claude plugin update` says of a plugin it does not have.
      const gone = record.agent === "claude-code" && message.includes("is not installed");
      const hinted = `${message.replace(/[.\s]*$/, "")}. To install it, run \`${installCommand(record)}\`.`;
      outcomes.push({ ...base, status: "failed", message: gone ? hinted : message });
    }
  }
  return outcomes;
}
