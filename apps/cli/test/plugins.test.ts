import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { zipSync } from "fflate";
import {
  runPluginInstall,
  runPluginUpdate,
  type PluginInstallDeps,
} from "../src/commands/plugins.js";
import type { CommandResult } from "@in-org-quicko/skillset-installer";
import { jsonResponse, stubFetch } from "./helpers.js";

const REGISTRY = "https://registry.example";
const encode = (text: string) => new TextEncoder().encode(text);

function plugin(agents: string[], options: { namespace?: string; updatedAt?: string } = {}) {
  const updated = options.updatedAt ?? "2026-11-01T00:00:00.000Z";
  return {
    id: "8c0d6c1e-8f4b-4d8e-9a43-1c1f0f6e2a10",
    kind: "plugin",
    namespace: options.namespace ?? "registry.example",
    name: "review-suite",
    description: "Reviews code.",
    body: null,
    agents,
    version: "1.0.0",
    license: null,
    homepage: null,
    components: null,
    source: "com.example.registry",
    published_at: updated,
    updated_at: updated,
    published_by: { user_id: "u1", email: "writer@example.com", first_name: "A", last_name: "B" },
    tags: [],
    installs: 0,
  };
}

const ZIP = zipSync({
  ".claude-plugin/plugin.json": encode(JSON.stringify({ name: "review-suite" })),
  ".cursor-plugin/plugin.json": encode(JSON.stringify({ name: "review-suite" })),
  "commands/review.md": encode("Review."),
});

let home: string;
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "skillset-plugins-"));
});
afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

/** `claude` holding `plugins` (id to enabled), answering in the words of Claude Code 2.1.358. */
function fakeClaude(plugins: Map<string, boolean>) {
  return (line: string): CommandResult => {
    const [, , verb, id = ""] = line.split(" ");
    // `install` enables a disabled plugin again; `update` leaves it as it is.
    if (verb === "install") plugins.set(id, true);
    if (verb === "update" && !plugins.has(id)) {
      const output = `✘ Failed to update plugin "${id}": Plugin "${id.split("@")[0]}" is not installed`;
      return { code: 1, output };
    }
    return { code: 0, output: "" };
  };
}

/**
 * Deps whose Registry serves whatever `serve()` returns now and the zip; agent CLIs answer from
 * `answer` and are recorded.
 */
function depsFor(
  serve: () => ReturnType<typeof plugin> | null,
  options: {
    answer?: (line: string) => CommandResult;
    overrides?: Partial<PluginInstallDeps>;
  } = {},
) {
  const ran: string[] = [];
  const answer = options.answer ?? fakeClaude(new Map());
  const { fetch, calls } = stubFetch((url) => {
    if (url.startsWith(`${REGISTRY}/api/resources/plugin/by-name/review-suite`)) {
      const served = serve();
      return served ? jsonResponse(200, served) : jsonResponse(404, { error: { code: "not_found", message: "No." } });
    }
    if (url.endsWith("/artifact?source=cli")) return new Response(ZIP);
    throw new Error(`Unexpected request to ${url}`);
  });
  const deps: PluginInstallDeps = {
    fetch,
    configPath: join(home, "config", "config.json"),
    env: { SKILLSET_REGISTRY: REGISTRY, SKILLSET_TOKEN: "secret" },
    homeDir: home,
    isTTY: false,
    promptChoice: async () => {
      throw new Error("no prompt expected");
    },
    run: async (command, args) => {
      const line = [command, ...args].join(" ");
      ran.push(line);
      return answer(line);
    },
    ...options.overrides,
  };
  return { deps, calls, ran };
}

const records = async () =>
  JSON.parse(await readFile(join(home, "config", "plugins.json"), "utf8")) as { plugins: Record<string, unknown>[] };

describe("runPluginInstall", () => {
  it("installs for Claude Code through a local marketplace, from an Artifact downloaded with the Token", async () => {
    const { deps, calls, ran } = depsFor(() => plugin(["claude-code"]));
    const result = await runPluginInstall(deps, { name: "review-suite" });

    const root = join(home, ".claude", "plugins", "local", "skillset");
    expect(result).toMatchObject({ name: "review-suite", agent: "claude-code", path: join(root, "review-suite") });
    expect(await readFile(join(root, "review-suite", "commands", "review.md"), "utf8")).toBe("Review.");
    expect(ran.at(0)).toBe(`claude plugin marketplace add ${root}`);
    expect(ran.at(-1)).toBe("claude plugin install review-suite@skillset-local");
    const download = calls.find((call) => call.url.includes("/artifact"));
    expect(download?.init?.headers).toMatchObject({ authorization: "Bearer secret" });
  });

  it("downloads and copies the Plugin for Cursor, and remembers the install", async () => {
    const { deps, ran } = depsFor(() => plugin(["claude-code", "cursor"]));
    const result = await runPluginInstall(deps, { name: "review-suite", agent: "cursor" });

    expect(result.path).toBe(join(home, ".cursor", "plugins", "local", "review-suite"));
    expect(ran).toEqual([]);
    expect((await records()).plugins).toEqual([
      expect.objectContaining({
        registry: REGISTRY,
        name: "review-suite",
        agent: "cursor",
        revision: `1.0.0+${Date.parse("2026-11-01T00:00:00.000Z") / 1000}`,
        via: null,
      }),
    ]);
  });

  it("updates rather than reinstalls a Plugin it already installed", async () => {
    const { deps, ran } = depsFor(() => plugin(["claude-code"]));
    await runPluginInstall(deps, { name: "review-suite" });
    ran.length = 0;
    await runPluginInstall(deps, { name: "review-suite" });

    expect(ran.at(-1)).toBe("claude plugin update review-suite@skillset-local");
    expect((await records()).plugins).toHaveLength(1);
  });

  it("refuses an agent the Plugin has no manifest for, naming the ones it has", async () => {
    const { deps } = depsFor(() => plugin(["claude-code", "cursor"]));
    await expect(runPluginInstall(deps, { name: "review-suite", agent: "codex" })).rejects.toThrow(
      /no Codex manifest\. It supports: claude-code \(Claude Code\), cursor \(Cursor\)/,
    );
  });

  it("refuses an unknown agent", async () => {
    const { deps } = depsFor(() => plugin(["claude-code"]));
    await expect(runPluginInstall(deps, { name: "review-suite", agent: "vim" })).rejects.toThrow(/Unknown agent "vim"/);
  });

  it("needs --agent without a terminal when the Plugin supports several", async () => {
    const { deps } = depsFor(() => plugin(["claude-code", "cursor"]));
    await expect(runPluginInstall(deps, { name: "review-suite" })).rejects.toThrow(/Pass --agent/);
  });

  it("asks which agent at a terminal, offering only the ones the Plugin supports", async () => {
    let offered: readonly string[] = [];
    const { deps } = depsFor(() => plugin(["claude-code", "cursor"]), {
      overrides: {
        isTTY: true,
        promptChoice: async (_question, choices) => {
          offered = choices;
          return "cursor";
        },
      },
    });
    const result = await runPluginInstall(deps, { name: "review-suite" });
    expect(offered).toEqual(["claude-code", "cursor"]);
    expect(result.agent).toBe("cursor");
  });
});

describe("runPluginUpdate", () => {
  it("leaves a Plugin the Registry has not republished alone", async () => {
    const { deps, ran } = depsFor(() => plugin(["cursor"]));
    await runPluginInstall(deps, { name: "review-suite" });
    const outcomes = await runPluginUpdate(deps, {});

    expect(outcomes).toEqual([
      expect.objectContaining({ name: "review-suite", agent: "cursor", status: "current" }),
    ]);
    expect(ran).toEqual([]);
  });

  it("reinstalls a Plugin republished since, and records the new revision", async () => {
    let updatedAt = "2026-11-01T00:00:00.000Z";
    const { deps, ran } = depsFor(() => plugin(["claude-code"], { updatedAt }));
    await runPluginInstall(deps, { name: "review-suite" });
    updatedAt = "2026-11-02T00:00:00.000Z";
    ran.length = 0;

    const outcomes = await runPluginUpdate(deps, { name: "review-suite" });

    const to = `1.0.0+${Date.parse(updatedAt) / 1000}`;
    expect(outcomes).toEqual([expect.objectContaining({ status: "updated", to })]);
    expect(ran.at(-1)).toBe("claude plugin update review-suite@skillset-local");
    expect((await records()).plugins[0]).toMatchObject({ revision: to });
  });

  it("reinstalls with --force even when nothing changed", async () => {
    const { deps } = depsFor(() => plugin(["cursor"]));
    await runPluginInstall(deps, { name: "review-suite" });
    const [outcome] = await runPluginUpdate(deps, { force: true });
    expect(outcome?.status).toBe("updated");
  });

  it("reports a Plugin it cannot update and carries on", async () => {
    let served: ReturnType<typeof plugin> | null = plugin(["cursor"]);
    const { deps } = depsFor(() => served);
    await runPluginInstall(deps, { name: "review-suite" });
    served = null;

    const outcomes = await runPluginUpdate(deps, {});
    expect(outcomes).toEqual([expect.objectContaining({ status: "failed" })]);
  });

  it("refuses to update a Plugin the CLI never installed", async () => {
    const { deps } = depsFor(() => plugin(["cursor"]));
    await expect(runPluginUpdate(deps, { name: "review-suite" })).rejects.toThrow(/was not installed with/);
  });
});

describe("a Claude Code Plugin that Claude Code does not have from the local marketplace", () => {
  const REVISION = `1.0.0+${Date.parse("2026-11-01T00:00:00.000Z") / 1000}`;
  const OUTDATED = "1.0.0+1";

  async function installed(...records: { name?: string; namespace?: string; via?: string; revision?: string }[]) {
    await mkdir(join(home, "config"), { recursive: true });
    const plugins = records.map(
      ({ name = "review-suite", namespace = "registry.example", via = "local", revision = REVISION }) => ({
        registry: REGISTRY,
        id: "8c0d6c1e-8f4b-4d8e-9a43-1c1f0f6e2a10",
        name,
        namespace,
        agent: "claude-code",
        revision,
        via,
        installed_at: "2026-11-01T00:00:00.000Z",
      }),
    );
    await writeFile(join(home, "config", "plugins.json"), JSON.stringify({ plugins }));
  }

  const ID = "review-suite@skillset-local";
  /** An uninstall command whose plugin name has no `@<marketplace>`. */
  const BARE_UNINSTALL = /claude plugin uninstall [^\s@`]+[\s`]/;

  const vias = async () => (await records()).plugins.map((record) => record.via);

  it.each([
    ["registry.example", "review-suite"],
    ["acme/plugins", "review-suite--acme-plugins"],
  ])("is not reinstalled by update when hosted (%s), which says how to move it", async (namespace, entry) => {
    await installed({ namespace, via: "hosted" });
    const { deps, ran, calls } = depsFor(() => plugin(["claude-code"], { namespace }), { answer: fakeClaude(new Map()) });

    const [outcome] = await runPluginUpdate(deps, {});

    expect(outcome).toMatchObject({ status: "failed" });
    const message = outcome?.status === "failed" ? outcome.message : "";
    expect(message).toContain("Token");
    expect(message).toContain("`claude plugin list`");
    expect(message).toContain(`\`claude plugin uninstall ${entry}@<marketplace> --keep-data\``);
    // A bare name can remove another marketplace's Plugin of the same name.
    expect(message).not.toMatch(BARE_UNINSTALL);
    expect(message).toContain(`\`skillset plugins install review-suite --namespace ${namespace} --agent claude-code\``);
    expect(ran).toEqual([]);
    expect(calls).toEqual([]);
    expect(await vias()).toEqual(["hosted"]);
  });

  it("does not stop the other Plugins from updating", async () => {
    await installed({ name: "old-one", via: "hosted" }, { revision: OUTDATED });
    const { deps } = depsFor(() => plugin(["claude-code"]), { answer: fakeClaude(new Map([[ID, true]])) });

    const outcomes = await runPluginUpdate(deps, {});

    expect(outcomes.map((outcome) => outcome.status)).toEqual(["failed", "updated"]);
  });

  it("is installed by install when hosted, with the old copy left for the User to remove", async () => {
    await installed({ via: "hosted" });
    const plugins = new Map([["review-suite@acme-plugins", true]]);
    const { deps, ran } = depsFor(() => plugin(["claude-code"]), { answer: fakeClaude(plugins) });

    const result = await runPluginInstall(deps, { name: "review-suite" });

    expect(plugins.get(ID)).toBe(true);
    expect(ran.some((line) => line.includes("uninstall") || line.includes("plugin list"))).toBe(false);
    expect(result.next).toContain("`claude plugin uninstall review-suite@<marketplace> --keep-data`");
    expect(result.next).not.toMatch(BARE_UNINSTALL);
    expect(await vias()).toEqual(["local"]);
  });

  it("is not brought back by update after the User uninstalled it, and install brings it back", async () => {
    await installed({ revision: OUTDATED });
    const plugins = new Map<string, boolean>();
    const { deps } = depsFor(() => plugin(["claude-code"]), { answer: fakeClaude(plugins) });

    const [outcome] = await runPluginUpdate(deps, {});

    expect(outcome).toMatchObject({ status: "failed" });
    expect(outcome?.status === "failed" && outcome.message).toContain("`skillset plugins install review-suite ");
    expect(plugins.size).toBe(0);

    await runPluginInstall(deps, { name: "review-suite" });

    expect(plugins.has(ID)).toBe(true);
  });

  it.each([
    ["update", (deps: PluginInstallDeps) => runPluginUpdate(deps, { force: true })],
    ["install", (deps: PluginInstallDeps) => runPluginInstall(deps, { name: "review-suite" })],
  ])("stays disabled on %s when the User had disabled it", async (_how, run) => {
    await installed({});
    const plugins = new Map([[ID, false]]);
    const { deps } = depsFor(() => plugin(["claude-code"]), { answer: fakeClaude(plugins) });

    await run(deps);

    expect(plugins.get(ID)).toBe(false);
  });

  it("keeps two Plugins of one name from different Namespaces apart", async () => {
    const plugins = new Map<string, boolean>();
    let namespace = "registry.example";
    const { deps } = depsFor(() => plugin(["claude-code"], { namespace }), { answer: fakeClaude(plugins) });

    const own = await runPluginInstall(deps, { name: "review-suite" });
    namespace = "acme/plugins";
    const foreign = await runPluginInstall(deps, { name: "review-suite" });

    expect([...plugins.keys()]).toEqual([ID, "review-suite--acme-plugins@skillset-local"]);
    expect(foreign.path).not.toBe(own.path);
  });
});
