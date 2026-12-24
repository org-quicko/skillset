import { isSendableToken } from "@in-org-quicko/skillset-installer";

/** What every tool says, without making a request, when this server has no Token. */
export const NO_TOKEN_MESSAGE =
  "This server has no Token, and the Registry needs one. Tell the User to set the SKILLSET_TOKEN environment " +
  "variable and restart this MCP server — that is not something a tool call can do on its own.";

/** The Token is missing, unusable, or refused: the same for every Resource, so no tool retries past it. */
export class RegistryAuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RegistryAuthError";
  }
}

/**
 * Wraps `fetch` so that every Registry request this server makes carries the Token.
 *
 * @remarks
 * Only a request under `/api/` on the Registry's own origin gets it. Anything else, such as an
 * upload to a presigned storage URL, passes through untouched. `fetch` itself drops
 * `authorization` when a redirect leaves the origin.
 *
 * @param fetchImpl - The `fetch` that sends the request.
 * @param access - The Registry's URL, and the Token when one is configured.
 * @returns A `fetch` whose Registry requests reject with {@link RegistryAuthError}: before any
 * request when there is no Token or it cannot be sent, and afterwards when the Registry answers
 * 401. No message holds the Token.
 * @example
 * ```ts
 * const registryFetch = authenticatedFetch(fetch, { registry: "https://registry.example", token });
 * await searchSkills(registryFetch, "https://registry.example", {});
 * ```
 */
export function authenticatedFetch(
  fetchImpl: typeof fetch,
  access: { registry: string; token: string | undefined },
): typeof fetch {
  const request = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : input);
    const registry = new URL(access.registry);
    if (url.origin !== registry.origin || !url.pathname.startsWith("/api/"))
      return fetchImpl(input, init);

    if (!access.token) throw new RegistryAuthError(NO_TOKEN_MESSAGE);
    if (!isSendableToken(access.token)) {
      throw new RegistryAuthError(
        "The Token holds a line break or another character that cannot be sent. Tell the User to correct " +
          "SKILLSET_TOKEN and restart this MCP server.",
      );
    }
    const headers = new Headers(init?.headers);
    headers.set("authorization", `Bearer ${access.token}`);
    const res = await fetchImpl(input, { ...init, headers });
    if (res.status !== 401) return res;

    // A response no request produced, such as a test's, has no URL.
    const answered = res.url ? new URL(res.url).origin : registry.origin;
    throw new RegistryAuthError(
      answered === registry.origin
        ? `The Registry at ${access.registry} rejected the Token (expired or revoked). Tell the User to set a ` +
            "current SKILLSET_TOKEN and restart this MCP server."
        : `The Registry at ${access.registry} redirected to ${answered}, and the Token is not sent to a ` +
            "different origin. If that is the Registry, tell the User to configure it as the Registry URL.",
    );
  };
  return request as typeof fetch;
}
