import { describe, expect, it } from "bun:test";
import { runLogin } from "../src/commands/login.js";
import { runSearch } from "../src/commands/search.js";
import { runWhoami } from "../src/commands/whoami.js";
import type { SessionDeps } from "../src/session.js";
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
