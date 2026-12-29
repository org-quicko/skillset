import { describe, expect, it } from "bun:test";
import type { SkillFile, SkillSourceLocation } from "@in-org-quicko/skillset-shared";
import { findPluginFiles, updateSourceUrl } from "../src/lib/plugin-update";

const at = (path: string): SkillSourceLocation => ({
  provider: "github",
  project: "acme/plugins",
  ref: null,
  path,
});
const pluginNamed = (name: string): SkillFile[] => [
  {
    path: ".claude-plugin/plugin.json",
    bytes: new TextEncoder().encode(JSON.stringify({ name, description: "Does things." })),
  },
];

describe("findPluginFiles", () => {
  it("reads the folder named after the Plugin first", async () => {
    const read: string[] = [];
    const files = await findPluginFiles(
      [at("plugins/lint-kit"), at(""), at("plugins/review-suite")],
      async (location) => {
        read.push(location.path);
        return pluginNamed(location.path.split("/").at(-1) || "root");
      },
      "review-suite",
    );
    expect(read).toEqual(["plugins/review-suite"]);
    expect(files).toEqual(pluginNamed("review-suite"));
  });

  it("finds the Plugin by its manifest name when its folder is named otherwise", async () => {
    const files = await findPluginFiles(
      [at("a"), at("b")],
      async (location) => pluginNamed(location.path === "b" ? "review-suite" : "other"),
      "review-suite",
    );
    expect(files).toEqual(pluginNamed("review-suite"));
  });

  it("skips folders that fail to read", async () => {
    const files = await findPluginFiles(
      [at("broken"), at("ok")],
      async (location) => {
        if (location.path === "broken") throw new Error("404");
        return pluginNamed("review-suite");
      },
      "review-suite",
    );
    expect(files).toEqual(pluginNamed("review-suite"));
  });

  it("says so when no folder holds the Plugin", async () => {
    await expect(
      findPluginFiles([at("")], async () => pluginNamed("other"), "review-suite"),
    ).rejects.toThrow(/No plugin named "review-suite"/);
  });
});

describe("updateSourceUrl", () => {
  const repository = "https://github.com/acme/plugins";

  it("reads the whole repository when no folder is given", () => {
    expect(updateSourceUrl(repository, "  ")).toBe(repository);
  });

  it("reads the folder a writer pastes, when it is in the same repository", () => {
    const folder = "https://github.com/acme/plugins/tree/main/resources/plugins";
    expect(updateSourceUrl(repository, folder)).toBe(folder);
  });

  it("accepts a folder typed without the scheme", () => {
    expect(updateSourceUrl(repository, "github.com/acme/plugins/tree/main/p")).toBe(
      "https://github.com/acme/plugins/tree/main/p",
    );
  });

  it("refuses a folder of another repository", () => {
    expect(() => updateSourceUrl(repository, "https://github.com/acme/other/tree/main/p")).toThrow(
      "acme/plugins",
    );
  });
});
