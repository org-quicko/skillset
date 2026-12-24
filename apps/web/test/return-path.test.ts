import { describe, expect, it } from "bun:test";
import { loginPath, returnPath } from "../src/lib/return-path";

const ORIGIN = "https://registry.example";

/** The page the login screen opens after a visitor asked for `target`. */
function afterLogin(target: string): string {
  const address = new URL(loginPath(target), ORIGIN);
  return returnPath(address.searchParams, ORIGIN);
}

describe("returning to the requested page after login", () => {
  it.each([
    "/settings/login",
    "/skills/pdf?namespace=anthropics%2Fskills",
    "/mcp-servers/io.github.acme%2Fweather",
    "/?q=a+b*c&sort_by=updated_at",
  ])("opens %s again, query and all", (target) => {
    const opened = new URL(afterLogin(target), ORIGIN);
    const asked = new URL(target, ORIGIN);
    expect(opened.pathname).toBe(asked.pathname);
    expect([...opened.searchParams]).toEqual([...asked.searchParams]);
  });

  it("keeps the login address free of an encoded slash in its path, which a provider login refuses", () => {
    const address = new URL(loginPath("/mcp-servers/io.github.acme%2Fweather"), ORIGIN);
    expect(address.pathname).toBe("/login");
  });

  it.each([
    "https://evil.example/",
    "//evil.example",
    "/\\evil.example",
    "/.//evil.example",
    "/\t/evil.example",
    "//[",
    "//a b",
    "javascript:alert(1)",
    "skills/pdf",
    "/login",
  ])("goes home instead of following %j", (target) => {
    expect(returnPath(new URLSearchParams({ next: target }), ORIGIN)).toBe("/");
  });

  it("goes home when the login page names no target", () => {
    expect(returnPath(new URLSearchParams(), ORIGIN)).toBe("/");
  });
});
