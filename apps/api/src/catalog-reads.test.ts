import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import {
  seedUserWithPassword,
  signIn,
  startTestContext,
  stopTestContext,
  type TestContext,
} from "../test/context.js";

const PASSWORD = "correct-horse-battery";

/**
 * Seam 1 — every catalog read needs a session or Token, of any role
 * (ADR-0047), and the few routes a signed-out caller depends on do not.
 */
describe("who can read the catalog (ADR-0047)", () => {
  let container: StartedPostgreSqlContainer;
  let context: TestContext;
  let scratch: string;
  let skillId: string;
  let session: Record<string, string>;
  let token: Record<string, string>;

  beforeAll(async () => {
    scratch = await mkdtemp(join(tmpdir(), "skillset-web-"));
    await Bun.write(join(scratch, "index.html"), "<!doctype html><title>Skillset</title>");
    await Bun.write(join(scratch, "bundle.mcpb"), "bundle");
    const started = await startTestContext({
      webRoot: scratch,
      mcpbPath: join(scratch, "bundle.mcpb"),
    });
    container = started.container;
    context = started.context;

    for (const [email, role] of [
      ["writer@example.com", "writer"],
      ["reader@example.com", "reader"],
    ] as const) {
      await seedUserWithPassword(context, {
        first_name: "Ada",
        last_name: "Lovelace",
        email,
        password: PASSWORD,
        role,
      });
    }
    const writer = { cookie: await signIn(context, "writer@example.com", PASSWORD) };
    session = { cookie: await signIn(context, "reader@example.com", PASSWORD) };

    const minted = await context.app.request("/api/users/me/tokens", {
      method: "POST",
      headers: { ...session, "content-type": "application/json" },
      body: JSON.stringify({ name: "laptop" }),
    });
    token = { authorization: `Bearer ${((await minted.json()) as { secret: string }).secret}` };

    const skill = await context.app.request("/api/resources/skill/guarded", {
      method: "PUT",
      headers: { ...writer, "content-type": "application/json" },
      body: JSON.stringify({
        description: "Guarded.",
        body: "Body.\n",
        files: [{ path: "SKILL.md", size: 6 }],
      }),
    });
    skillId = ((await skill.json()) as { skill: { id: string } }).skill.id;
    await context.storage.put(`resources/${skillId}/SKILL.md`, new TextEncoder().encode("Body.\n"));

    await context.app.request("/api/resources/mcp/guarded-mcp", {
      method: "PUT",
      headers: { ...writer, "content-type": "application/json" },
      body: JSON.stringify({
        description: "Guarded.",
        body: "# Guarded\n",
        packages: [{ registry_name: "npm", name: "@acme/guarded" }],
      }),
    });
  }, 60_000);

  afterAll(async () => {
    await stopTestContext(context, container);
    await rm(scratch, { recursive: true, force: true });
  });

  /** Every catalog read the Registry has; `:id` is the seeded Skill. */
  const reads = [
    "/api/resources",
    "/api/resources?q=guarded",
    "/api/resources/stats",
    "/api/resources/by-name/guarded",
    "/api/resources/skill/by-name/guarded",
    "/api/resources/:id",
    "/api/resources/:id/installs/trend",
    "/api/resources/:id/artifact",
    "/api/resources/:id/files",
    "/api/resources/:id/files/SKILL.md",
    "/api/tags",
    "/.claude-plugin/marketplace.json",
    "/mcp-servers/guarded-mcp/README.md",
  ];

  describe.each(reads)("%s", (read) => {
    const get = (headers: Record<string, string> = {}) =>
      context.app.request(read.replace(":id", skillId), { headers });

    it("refuses a caller with no session or Token, or a Token that was never minted", async () => {
      const refused: Record<string, string>[] = [{}, { authorization: "Bearer not-a-token" }];
      for (const headers of refused) {
        const res = await get(headers);
        expect(res.status).toBe(401);
        expect(((await res.json()) as { error: { code: string } }).error.code).toBe(
          "unauthenticated",
        );
      }
    });

    it("answers a reader's session", async () => {
      expect((await get(session)).status).toBe(200);
    });

    it("answers a reader's Token", async () => {
      expect((await get(token)).status).toBe(200);
    });
  });

  it.each(["/api/resources/:id/artifact", "/api/resources/:id/files/SKILL.md"])(
    "lets no shared cache keep the bytes of %s",
    async (read) => {
      const res = await context.app.request(read.replace(":id", skillId), { headers: session });
      expect(res.headers.get("cache-control")).toContain("private");
    },
  );

  it.each([
    "/api/health",
    "/api/setup",
    "/api/auth/providers",
    "/openapi.json",
    "/mcp",
    "/mcp.mcpb",
    "/",
    "/index.html",
    "/login",
    "/skills/guarded",
    "/mcp-servers/guarded-mcp",
  ])("stays public: %s", async (path) => {
    expect((await context.app.request(path)).status).toBe(200);
  });
});
