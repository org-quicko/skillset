import { describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runLogin } from "../src/commands/login.js";
import { runSearch } from "../src/commands/search.js";
import { runWhoami } from "../src/commands/whoami.js";
import type { SessionDeps } from "../src/session.js";
import { sendToRegistry } from "../src/http.js";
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
        if (pathname === "/echo") return new Response(req.headers.get("authorization") ?? "none");
        return Response.redirect(pathname === "/stays" ? "/echo" : elsewhere.url.href, 302);
      },
    });

    try {
      const client = { fetch, registry: registry.url.href, token: TOKEN };
      expect(await (await sendToRegistry(client, "/stays")).text()).toBe(`Bearer ${TOKEN}`);
      expect(await (await sendToRegistry(client, "/leaves")).text()).toBe("none");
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
