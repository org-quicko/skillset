import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LOCKFILE_NAME, LOCKFILE_VERSION } from "@in-org-quicko/skillset-installer";
import { zipSync } from "fflate";
import { runInfo } from "../src/commands/info.js";
import { runInstall } from "../src/commands/install.js";
import { runList } from "../src/commands/list.js";
import { runLogin } from "../src/commands/login.js";
import { runPluginInstall, runPluginUpdate } from "../src/commands/plugins.js";
import { runSearch } from "../src/commands/search.js";
import { runUpdate } from "../src/commands/update.js";
import { runWhoami } from "../src/commands/whoami.js";
import type { SessionDeps } from "../src/session.js";
import { downloadBinary } from "../src/http.js";
import { writeConfig } from "../src/config.js";
import { toJsonError } from "../src/json.js";
import { jsonResponse, stubFetch } from "./helpers.js";

const REGISTRY = "https://registry.example";
const TOKEN = "expired-secret";

function deps(fetchImpl: typeof fetch): SessionDeps {
  return {
    fetch: fetchImpl,
    configPath: "/unused/config.json",
    env: { SKILLSET_REGISTRY: REGISTRY, SKILLSET_TOKEN: TOKEN },
  };
}

const rejected = () =>
  jsonResponse(401, { error: { code: "unauthenticated", message: "No credential." } });

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "skillset-auth-"));
  // One installed Skill and one installed Plugin, so `list` and both updates have something to ask about.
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
          id: "plugin-1",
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

/** Everything any command asks for, logged in with `token` when one is given. */
function commandDeps(fetchImpl: typeof fetch, token?: string) {
  return {
    fetch: fetchImpl,
    configPath: join(dir, "config.json"),
    env: { SKILLSET_REGISTRY: REGISTRY, SKILLSET_TOKEN: token },
    cwd: dir,
    homeDir: dir,
    isTTY: false,
    promptChoice: async () => "project",
    promptAgent: async () => "codex",
    run: async () => ({ code: 0, output: "" }),
  };
}

type CommandDeps = ReturnType<typeof commandDeps>;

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
const zip = (path: string, text: string) => zipSync({ [path]: new TextEncoder().encode(text) });

/** A Registry that answers well enough for every read command to reach its last request. */
function answer(url: string): Response {
  const { pathname } = new URL(url);
  const skill = {
    ...RESOURCE,
    id: "skill-1",
    kind: "skill",
    name: "pdf",
    compatibility: null,
    metadata: null,
    allowed_tools: null,
  };
  const plugin = {
    ...RESOURCE,
    id: PLUGIN_ID,
    kind: "plugin",
    name: "review-suite",
    agents: ["cursor"],
    version: "1.0.0",
    homepage: null,
    components: null,
  };
  switch (pathname) {
    case "/api/tags":
      return jsonResponse(200, {
        items: [{ id: "018f4c1e-9b3a-7c2d-8e41-5f6a7b8c9d01", name: "quality" }],
      });
    case "/api/resources":
      return jsonResponse(200, { items: [], page: 1, page_size: 10, total: 0 });
    case "/api/resources/skill/by-name/pdf":
      return jsonResponse(200, skill);
    case "/api/resources/skill-1/files":
      return jsonResponse(200, { files: [] });
    case "/api/resources/skill-1/artifact":
      return new Response(
        zip("SKILL.md", "---\nname: pdf\ndescription: Reads PDFs.\n---\nBody.\n"),
      );
    case "/api/resources/plugin/by-name/review-suite":
      return jsonResponse(200, plugin);
    case `/api/resources/${PLUGIN_ID}/artifact`:
      return new Response(
        zip(".cursor-plugin/plugin.json", JSON.stringify({ name: "review-suite" })),
      );
    case "/api/resources/mcp/by-name/io.github.acme%2Fserver":
      return jsonResponse(200, {
        ...RESOURCE,
        id: "mcp-1",
        kind: "mcp",
        name: "io.github.acme/server",
        compatibility: null,
        metadata: null,
        allowed_tools: null,
        packages: [{ registry_name: "npm", name: "@acme/server" }],
      });
    default:
      return jsonResponse(404, {
        error: { code: "not_found", message: `Nothing at ${pathname}.` },
      });
  }
}

/** Each read command, with the path of the last request it makes. */
const READS: [string, string, (session: CommandDeps) => Promise<unknown>][] = [
  ["search", "/api/resources", (session) => runSearch(session, {})],
  ["search --tag", "/api/resources", (session) => runSearch(session, { tag: "quality" })],
  [
    "info --files",
    "/api/resources/skill-1/files",
    (session) => runInfo(session, { name: "pdf", files: true }),
  ],
  ["list", "/api/resources/skill/by-name/pdf", (session) => runList(session, {})],
  ["update", "/api/resources/skill-1/artifact", (session) => runUpdate(session, {})],
  [
    "install",
    "/api/resources/skill-1/artifact",
    (session) => runInstall(session, { name: "pdf", scope: "project" }),
  ],
  [
    "mcp install",
    "/api/resources/mcp/by-name/io.github.acme%2Fserver",
    (session) => runInstall(session, { name: "io.github.acme/server", kind: "mcp" }),
  ],
  [
    "plugins install",
    `/api/resources/${PLUGIN_ID}/artifact`,
    (session) => runPluginInstall(session, { name: "review-suite" }),
  ],
  [
    "plugins update",
    `/api/resources/${PLUGIN_ID}/artifact`,
    (session) => runPluginUpdate(session, {}),
  ],
];

describe.each(READS)("%s", (_command, lastPath, run) => {
  it("sends the Token on every request", async () => {
    const { fetch: fetchImpl, calls } = stubFetch(answer);

    await run(commandDeps(fetchImpl, TOKEN));

    expect(calls.map((call) => new URL(call.url).pathname)).toContain(lastPath);
    for (const call of calls) {
      expect(call.init?.headers).toMatchObject({ authorization: `Bearer ${TOKEN}` });
    }
  });

  it("stops before any request and says how to log in without one", async () => {
    const { fetch: fetchImpl, calls } = stubFetch(answer);

    await expect(run(commandDeps(fetchImpl))).rejects.toThrow(
      `skillset login --registry ${REGISTRY}`,
    );
    expect(calls).toEqual([]);
  });
});

describe("the login message", () => {
  const noRequest = () => jsonResponse(500, {});

  it("names the Registry now configured, not the one the stored login is for", async () => {
    await writeConfig(join(dir, "config.json"), { registry: REGISTRY, token: TOKEN });
    const session = {
      ...commandDeps(stubFetch(noRequest).fetch),
      env: { SKILLSET_REGISTRY: "https://other.example" },
    };

    await expect(runSearch(session, {})).rejects.toThrow(
      "skillset login --registry https://other.example",
    );
  });

  it("asks for the URL when no Registry is known", async () => {
    const session = { ...commandDeps(stubFetch(noRequest).fetch), env: {} };

    await expect(runSearch(session, {})).rejects.toThrow("skillset login --registry <url>");
  });
});

describe("list --offline", () => {
  it("needs neither a login nor a configured Registry", async () => {
    const { fetch: fetchImpl, calls } = stubFetch(() => jsonResponse(200, {}));

    const report = await runList({ ...commandDeps(fetchImpl), env: {} }, { offline: true });

    expect(report.skills.map((skill) => skill.name)).toEqual(["pdf"]);
    expect(calls).toEqual([]);
  });
});

describe("a Token the Registry rejects", () => {
  it.each([
    ["search", (session: SessionDeps) => runSearch(session, {})],
    ["whoami", (session: SessionDeps) => runWhoami(session)],
  ])("makes %s say to log in, naming the Registry and never the Token", async (_command, run) => {
    const { fetch: fetchImpl } = stubFetch(rejected);

    const error = await run(deps(fetchImpl)).then(
      () => null,
      (reason: unknown) => toJsonError(reason).error,
    );

    expect(error).toMatchObject({ status: 401, code: "unauthenticated" });
    expect(error?.message).toContain(`skillset login --registry ${REGISTRY}`);
    expect(error?.message).not.toContain(TOKEN);
  });
});

describe("a redirect", () => {
  // Real servers: whether the header follows a redirect is `fetch`'s own behaviour, which a stub cannot show.
  it("keeps the Token on the Registry's origin and drops it anywhere else", async () => {
    const elsewhere = Bun.serve({
      port: 0,
      fetch: (req) => new Response(req.headers.get("authorization") ?? "none"),
    });
    const registry = Bun.serve({
      port: 0,
      fetch: (req) => {
        const { pathname } = new URL(req.url);
        if (pathname === "/api/echo") return new Response(req.headers.get("authorization") ?? "none");
        return Response.redirect(pathname === "/api/stays" ? "/api/echo" : elsewhere.url.href, 302);
      },
    });

    try {
      const client = { fetch, registry: registry.url.href, token: TOKEN };
      expect(new TextDecoder().decode(await downloadBinary(client, "/stays"))).toBe(`Bearer ${TOKEN}`);
      expect(new TextDecoder().decode(await downloadBinary(client, "/leaves"))).toBe("none");
    } finally {
      await registry.stop(true);
      await elsewhere.stop(true);
    }
  });
});

describe("a Registry that redirects to another origin", () => {
  // Real servers: the redirect has to drop the Token and report where it ended.
  it.each([
    [
      "login",
      (registry: string) =>
        runLogin({ fetch, configPath: "/unused/config.json" }, { registry, token: TOKEN }),
    ],
    [
      "whoami",
      (registry: string) =>
        runWhoami({
          fetch,
          configPath: "/unused/config.json",
          env: { SKILLSET_REGISTRY: registry, SKILLSET_TOKEN: TOKEN },
        }),
    ],
  ])("makes %s name that origin instead of blaming the Token", async (_command, run) => {
    const elsewhere = Bun.serve({ port: 0, fetch: rejected });
    const registry = Bun.serve({
      port: 0,
      fetch: () => Response.redirect(elsewhere.url.href, 302),
    });

    try {
      await expect(run(registry.url.origin)).rejects.toThrow(
        `skillset login --registry ${elsewhere.url.origin}`,
      );
    } finally {
      await registry.stop(true);
      await elsewhere.stop(true);
    }
  });
});

describe.each([
  ["in the middle", "secret-part\nrest"],
  ["at the start", "\nsecret-part"],
])("a Token with a line break %s", (_where, broken) => {
  async function refusal(run: (configPath: string, fetchImpl: typeof fetch) => Promise<unknown>) {
    const dir = await mkdtemp(join(tmpdir(), "skillset-token-"));
    const { fetch: fetchImpl, calls } = stubFetch(rejected);
    try {
      const error = await run(join(dir, "config.json"), fetchImpl).then(
        () => null,
        (reason: unknown) => toJsonError(reason).error,
      );
      return { message: error?.message, calls };
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  it.each([
    [
      "the environment",
      (configPath: string, fetchImpl: typeof fetch) =>
        runWhoami({
          fetch: fetchImpl,
          configPath,
          env: { SKILLSET_REGISTRY: REGISTRY, SKILLSET_TOKEN: broken },
        }),
    ],
    [
      "the config file",
      async (configPath: string, fetchImpl: typeof fetch) => {
        await writeConfig(configPath, { registry: REGISTRY, token: broken });
        return runSearch({ fetch: fetchImpl, configPath, env: {} }, {});
      },
    ],
    [
      "login",
      (configPath: string, fetchImpl: typeof fetch) =>
        runLogin({ fetch: fetchImpl, configPath }, { registry: REGISTRY, token: broken }),
    ],
  ])("from %s is refused before any request, without being printed", async (_source, run) => {
    const { message, calls } = await refusal(run);

    expect(message).toContain("cannot be sent");
    expect(message).not.toContain("secret-part");
    expect(calls).toEqual([]);
  });
});
