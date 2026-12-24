import { LOGIN_PATH } from "./routes";

/** The login page's query parameter naming the page to open after signing in. */
const RETURN_PARAMETER = "next";

/**
 * The login page's address for a visitor who asked for another page.
 *
 * @param target - The path, with its query string, to open after signing in.
 * @returns The login path, carrying `target` unless it is the home page.
 *
 * @remarks
 * The target travels in the query string, never in the path: Better Auth
 * refuses a callback URL with an encoded slash in its path, and an MCP
 * server's page has one. This address is therefore safe to hand a provider
 * login as its callback.
 *
 * @example
 * ```ts
 * loginPath("/skills/pdf?namespace=a%2Fb"); // "/login?next=%2Fskills%2Fpdf%3Fnamespace%3Da%252Fb"
 * ```
 */
export function loginPath(target: string): string {
  if (target === "/") return LOGIN_PATH;
  const query = new URLSearchParams({ [RETURN_PARAMETER]: target });
  return `${LOGIN_PATH}?${query}`;
}

/**
 * The page to open after signing in, as the login page's query string names it.
 *
 * @param search - The login page's query string.
 * @param origin - This interface's own origin.
 * @returns A path on `origin`, or `/` when the query names no page, another
 * origin, the login page itself, or something that does not parse as an address.
 *
 * @example
 * ```ts
 * returnPath(new URLSearchParams("next=%2Fsettings"), window.location.origin); // "/settings"
 * returnPath(new URLSearchParams("next=%2F%2Fevil.example"), window.location.origin); // "/"
 * ```
 */
export function returnPath(search: URLSearchParams, origin: string): string {
  const target = search.get(RETURN_PARAMETER);
  if (!target?.startsWith("/") || !URL.canParse(target, origin)) return "/";
  // Parsed the way the browser will: `/\host` and `//host` both leave this origin.
  const url = new URL(target, origin);
  // `/.//host` stays on this origin but leaves a path that reads as another one.
  if (url.origin !== origin || url.pathname.startsWith("//") || url.pathname === LOGIN_PATH)
    return "/";
  return `${url.pathname}${url.search}${url.hash}`;
}
