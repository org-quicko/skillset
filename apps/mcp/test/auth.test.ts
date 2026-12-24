import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { LOCKFILE_NAME, LOCKFILE_VERSION } from "@in-org-quicko/skillset-installer";
import { zipSync } from "fflate";
import { createServer } from "../src/server.js";
import { jsonResponse, stubFetch } from "./helpers.js";

const REGISTRY = "https://registry.example";
const TOKEN = "secret-token";
const PUBLISHED = "2026-09-20T00:00:00.000Z";
const PLUGIN_ID = "8c0d6c1e-8f4b-4d8e-9a43-1c1f0f6e2a10";
const RESOURCE = {
  description: "Reviews code.",
  body: "Body.\n",
  published_by: { user_id: "u1", email: "writer@example.com", first_name: "A", last_name: "B" },
  published_at: PUBLISHED,
  updated_at: PUBLISHED,
  license: null,
  namespace: "registry.example",
  source: "com.example.registry",
  tags: [],
  installs: 0,
};
const UNSET = { compatibility: null, metadata: null, allowed_tools: null };
const zip = (path: string, text: string) => zipSync({ [path]: new TextEncoder().encode(text) });

/** A Registry that answers well enough for every tool to reach its last request. */
function answer(url: string): Response {
  const { pathname } = new URL(url);
  switch (pathname) {
    case "/api/tags":
      return jsonResponse(200, { items: [{ id: "t1", name: "quality" }] });
    case "/api/resources":
      return jsonResponse(200, { items: [], page: 1, page_size: 10, total: 0 });
    case "/api/resources/skill/by-name/pdf":
      return jsonResponse(200, {
        ...RESOURCE,
        ...UNSET,
        id: "skill-1",
        kind: "skill",
        name: "pdf",
      });
    case "/api/resources/skill-1/files":
      return jsonResponse(200, { files: [] });
    case "/api/resources/skill-1/artifact":
      return new Response(
        zip("SKILL.md", "---\nname: pdf\ndescription: Reads PDFs.\n---\nBody.\n"),
      );
    case "/api/resources/plugin/by-name/review-suite":
      return jsonResponse(200, {
        ...RESOURCE,
        id: PLUGIN_ID,
        kind: "plugin",
        name: "review-suite",
        agents: ["cursor"],
        version: "1.0.0",
        homepage: null,
        components: null,
      });
    case `/api/resources/${PLUGIN_ID}/artifact`:
      return new Response(
        zip(".cursor-plugin/plugin.json", JSON.stringify({ name: "review-suite" })),
      );
    case "/api/resources/mcp/by-name/io.github.acme%2Fserver":
      return jsonResponse(200, {
        ...RESOURCE,
        ...UNSET,
        id: "mcp-1",
        kind: "mcp",
        name: "io.github.acme/server",
        packages: [{ registry_name: "npm", name: "@acme/server" }],
      });
    default:
      return jsonResponse(404, {
        error: { code: "not_found", message: `Nothing at ${pathname}.` },
      });
  }
}

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "skillset-mcp-auth-"));
  // One installed Skill and one installed Plugin, so the inventory and update tools have something to ask about.
  const installedAt = "2026-09-01T00:00:00.000Z";
  await writeFile(
    join(dir, LOCKFILE_NAME),
    JSON.stringify({
      version: LOCKFILE_VERSION,
      registry: REGISTRY,
      skills: {
        pdf: {
          id: "skill-1",
          registry_updated_at: installedAt,
          content_hash: "sha256:0",
          installed_at: installedAt,
        },
      },
    }),
  );
  await writeFile(
    join(dir, "plugins.json"),
    JSON.stringify({
      plugins: [
        {
          registry: REGISTRY,
          id: PLUGIN_ID,
          name: "review-suite",
          namespace: "registry.example",
          agent: "cursor",
          revision: "1.0.0+0",
          via: null,
          installed_at: installedAt,
        },
      ],
    }),
  );
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

/** A client of this server, and every request the server sent. */
async function connect(
  token: string | undefined,
  handler: (url: string) => Response = answer,
  registry: string = REGISTRY,
) {
  const { fetch, calls } = stubFetch(handler);
  const server = createServer(
    {
      registry,
      scope: "project",
      agentId: "codex",
      logLevel: "error",
      token,
      tokenSource: token ? "environment" : "none",
    },
    fetch,
    { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
    { cwd: dir, env: { SKILLSET_CONFIG_PATH: join(dir, "config.json") }, homeDir: dir },
    async () => ({ code: 0, output: "" }),
  );
  const client = new Client({ name: "test-client", version: "0.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return { client, calls };
}

/** What a caller reads back, whether the request came back as a result or as a protocol error. */
async function reply(request: Promise<unknown>): Promise<string> {
  return request.then(
    (result) => JSON.stringify(result),
    (error: unknown) => (error instanceof Error ? error.message : String(error)),
  );
}

const tool = (name: string, args: Record<string, unknown>) => (client: Client) =>
  client.callTool({ name, arguments: args });

const READS: [string, (client: Client) => Promise<unknown>][] = [
  ["search_skills", tool("search_skills", {})],
  ["search_plugins", tool("search_plugins", { tag: "quality" })],
  ["search_mcp_servers", tool("search_mcp_servers", {})],
  ["read_skill", tool("read_skill", { name: "pdf" })],
  ["install_skills", tool("install_skills", { names: ["pdf"] })],
  ["installed_skills", tool("installed_skills", {})],
  ["update_skills", tool("update_skills", {})],
  ["install_plugin", tool("install_plugin", { name: "review-suite", agent: "cursor" })],
  ["update_plugins", tool("update_plugins", {})],
  ["install_mcp_server", tool("install_mcp_server", { name: "io.github.acme/server" })],
  ["resources/list", (client) => client.listResources()],
  ["the skill resource", (client) => client.readResource({ uri: "skillset://skills/pdf" })],
  ["the tag resource", (client) => client.readResource({ uri: "skillset://tags/quality" })],
  [
    "skill name completion",
    (client) =>
      client.complete({
        ref: { type: "ref/resource", uri: "skillset://skills/{name}" },
        argument: { name: "name", value: "p" },
      }),
  ],
  [
    "tag completion",
    (client) =>
      client.complete({
        ref: { type: "ref/resource", uri: "skillset://tags/{tag}" },
        argument: { name: "tag", value: "q" },
      }),
  ],
];

describe.each(READS)("%s", (_name, run) => {
  it("sends the Token on every request", async () => {
    const { client, calls } = await connect(TOKEN);

    await run(client);

    expect(calls.length).toBeGreaterThan(0);
    for (const call of calls) {
      expect(new Headers(call.init?.headers).get("authorization")).toBe(`Bearer ${TOKEN}`);
    }
  });

  it("makes no request without a Token, and says to set SKILLSET_TOKEN", async () => {
    const { client, calls } = await connect(undefined);

    expect(await reply(run(client))).toContain("set the SKILLSET_TOKEN environment variable");
    expect(calls).toEqual([]);
  });

  it("says the Registry rejected the Token on a 401, without printing it", async () => {
    const { client } = await connect(TOKEN, () =>
      jsonResponse(401, { error: { code: "unauthorized", message: "No." } }),
    );

    const text = await reply(run(client));

    expect(text).toContain(`${REGISTRY} rejected the Token`);
    expect(text).not.toContain(TOKEN);
  });
});

describe("a Token with a line break", () => {
  it.each([
    ["in the middle", "secret-part\nrest"],
    ["at the start", "\nsecret-part"],
  ])("%s is refused before any request, without being printed", async (_where, token) => {
    const { client, calls } = await connect(token);

    const text = await reply(tool("search_skills", {})(client));

    expect(text).toContain("cannot be sent");
    expect(text).not.toContain("secret-part");
    expect(calls).toEqual([]);
  });
});

// Tools ask for `/api/...` from the Registry's origin, whatever path the configured URL has.
describe("a Registry URL with a path", () => {
  const registry = `${REGISTRY}/skillset`;

  it("still has the Token sent", async () => {
    const { client, calls } = await connect(TOKEN, answer, registry);

    await tool("search_skills", {})(client);

    expect(calls.length).toBeGreaterThan(0);
    for (const call of calls) {
      expect(new Headers(call.init?.headers).get("authorization")).toBe(`Bearer ${TOKEN}`);
    }
  });

  it("still has a missing Token reported, without a request", async () => {
    const { client, calls } = await connect(undefined, answer, registry);

    expect(await reply(tool("search_skills", {})(client))).toContain("set the SKILLSET_TOKEN environment variable");
    expect(calls).toEqual([]);
  });
});

describe("without a Token", () => {
  it("still lists every tool and removes an installed Skill", async () => {
    const { client, calls } = await connect(undefined);

    const { tools } = await client.listTools();
    const removed = await client.callTool({ name: "remove_skills", arguments: { names: ["pdf"] } });

    expect(tools.map((listed) => listed.name)).toContain("search_skills");
    expect(removed.structuredContent).toMatchObject({
      outcomes: [{ name: "pdf", status: "removed" }],
    });
    expect(calls).toEqual([]);
  });
});
