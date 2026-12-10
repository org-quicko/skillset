import { afterEach, describe, expect, it } from "bun:test";
import { discoverSkillSources } from "@/lib/read-source-files";

const realFetch = globalThis.fetch;

/** A GitLab whose project tree holds more entries than a discovery search reads. */
function gitlabWithOversizedTree() {
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const body = url.includes("/repository/tree")
      ? Array.from({ length: 1001 }, (_, index) => ({ path: `docs/${index}.md`, type: "blob" }))
      : { default_branch: "main" };
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
}

describe("Discovering sources in a repository too large to search", () => {
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  it("tells the writer to paste the folder that contains the plugin", async () => {
    gitlabWithOversizedTree();

    await expect(discoverSkillSources("https://gitlab.com/acme/skills", "plugin")).rejects.toThrow(
      "This repository is too large to search from its root. Paste the URL of the folder that contains the plugin.",
    );
  });

  it("tells the writer to paste the folder that contains the Skill", async () => {
    gitlabWithOversizedTree();

    await expect(discoverSkillSources("https://gitlab.com/acme/skills")).rejects.toThrow(
      "This repository is too large to search from its root. Paste the URL of the folder that contains the Skill.",
    );
  });
});
