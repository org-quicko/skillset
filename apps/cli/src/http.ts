import { ApiError, apiErrorFrom, parseApiResponse } from "@in-org-quicko/skillset-shared";
import type { z } from "zod";

// Re-exported so the commands keep importing the error they catch from the
// module they call — the class itself is shared with the web interface
// (api-client.ts).
export { ApiError };

/** The registry couldn't be reached at all — a wrong URL or a dead network, not a rejected credential. */
export class RegistryUnreachableError extends Error {
  /**
   * @param registry - The URL that could not be reached, named in the message so a typo
   * is visible without re-running with a flag.
   * @param cause - Whatever `fetch` threw; its message is folded into this one.
   */
  constructor(registry: string, cause: unknown) {
    super(`Could not reach ${registry}: ${cause instanceof Error ? cause.message : String(cause)}`);
    this.name = "RegistryUnreachableError";
  }
}

/** A 401 that followed a redirect off the Registry's origin, where `fetch` does not send the Token. */
export class RegistryRedirectedError extends ApiError {
  /**
   * @param registry - The configured Registry.
   * @param origin - Where the redirect ended.
   * @param code - The API's own error code from that response.
   */
  constructor(registry: string, origin: string, code: string) {
    super(
      401,
      code,
      `The Registry at ${registry} redirected to ${origin}, and the Token is not sent to a different origin. ` +
        `If that is your Registry, run \`skillset login --registry ${origin}\`.`,
    );
  }
}

export interface RegistryClient {
  fetch: typeof fetch;
  registry: string;
  /** Absent for reads made without a Token (ADR-0013) and for the one call login makes before a Token is confirmed to work. */
  token?: string;
}

function authHeaders(client: RegistryClient): Record<string, string> {
  return client.token ? { authorization: `Bearer ${client.token}` } : {};
}

/**
 * The one place a request to the Registry leaves the CLI: URL building, the Token, transport
 * failure, and the non-2xx decode.
 *
 * @remarks
 * The URL is always on the Registry's own origin, so the Token goes nowhere else: `fetch`
 * itself drops `authorization` when a redirect leaves that origin.
 *
 * @param client - Where to send the request and, when there is one, the Token to authenticate with.
 * @param path - Absolute path on the Registry, e.g. `/api/users/me`.
 * @param init - Extra `fetch` options; its headers are merged over the Token's.
 * @returns The 2xx response.
 * @throws RegistryUnreachableError when the request never got an answer.
 * @throws ApiError when the Registry answered with a non-2xx status; for a 401, its message
 * says to run `skillset login`.
 * @example
 * ```ts
 * const res = await sendToRegistry(client, "/.claude-plugin/marketplace.json");
 * ```
 */
export async function sendToRegistry(client: RegistryClient, path: string, init: RequestInit = {}): Promise<Response> {
  let res: Response;
  try {
    res = await client.fetch(new URL(path, client.registry), {
      ...init,
      headers: { ...authHeaders(client), ...init.headers },
    });
  } catch (error) {
    throw new RegistryUnreachableError(client.registry, error);
  }

  if (res.status === 401) {
    // The Registry's own code survives, so `--json` callers can still branch on it.
    const { code } = await apiErrorFrom(res);
    // A response no request produced, such as a test's, has no URL.
    const origin = res.url ? new URL(res.url).origin : null;
    if (origin && origin !== new URL(client.registry).origin) {
      throw new RegistryRedirectedError(client.registry, origin, code);
    }
    throw new ApiError(
      401,
      code,
      `The Registry at ${client.registry} rejected your Token (expired or revoked). ` +
        `Run \`skillset login --registry ${client.registry}\` with a new one, or update SKILLSET_TOKEN.`,
    );
  }
  if (!res.ok) throw await apiErrorFrom(res);
  return res;
}

/**
 * Sends one JSON request to the Registry — the single path every CLI call takes.
 *
 * @param client - Where to send the request and, when there is one, the Token to authenticate with.
 * @param path - Path under the API, e.g. `/users/me` — the `/api` mount prefix is added here.
 * @param schema - Parses the success response; pass `null` for a body-less response (e.g. 204).
 * @param init - Extra `fetch` options; its headers are merged over the defaults.
 * @returns The parsed response body, or `undefined` when `schema` is `null`.
 * @throws RegistryUnreachableError when the request never got an answer — a wrong URL or a
 * dead network.
 * @throws ApiError when the Registry answered with a non-2xx status, carrying that status
 * and the API's own error code so callers can tell a rejected credential from a refusal.
 * A 401's message names the Registry and says to run `skillset login`.
 * @throws RegistryRedirectedError when that 401 came from a different origin, naming it.
 * @throws ZodError when a 2xx body does not match `schema`.
 *
 * @remarks
 * Mirrors apps/web's `apiFetch`: a schema shapes the success response, and every failure
 * comes back as one of two typed errors (story 44). Decoding a refusal and parsing a
 * success body are both `shared`'s, so the two clients cannot make different sense of the
 * same response — what is left here is the Bearer Token and the transport failure, which
 * is all a CLI does differently.
 *
 * @example
 * ```ts
 * const user = await registryFetch(client, "/users/me", UserSchema);
 * ```
 */
export async function registryFetch<T>(
  client: RegistryClient,
  path: string,
  schema: z.ZodType<T> | null,
  init: RequestInit = {},
): Promise<T> {
  const res = await sendToRegistry(client, `/api${path}`, {
    ...init,
    headers: { "content-type": "application/json", ...init.headers },
  });

  return parseApiResponse(res, schema);
}

/**
 * Downloads a binary response — in practice, a Skill's Artifact.
 *
 * @param client - Where to send the request and, when there is one, the Token to authenticate with.
 * @param path - Path under the API, e.g. `/resources/{id}/artifact`.
 * @returns The response body as bytes.
 * @throws RegistryUnreachableError when the request never got an answer.
 * @throws ApiError when the Registry answered with a non-2xx status; for a 401, its message
 * says to run `skillset login`.
 *
 * @remarks
 * The Registry serves the bytes itself — for an Artifact, a zip it assembles from the
 * files it stores (ADR-0032) — so this is one request to one origin, authenticated with
 * our own Bearer Token.
 *
 * @example
 * ```ts
 * const bytes = await downloadBinary(client, `/resources/${skill.id}/artifact`);
 * ```
 */
export async function downloadBinary(client: RegistryClient, path: string): Promise<Uint8Array> {
  const res = await sendToRegistry(client, `/api${path}`);
  return new Uint8Array(await res.arrayBuffer());
}

/**
 * Uploads one file of an Artifact straight to storage, bypassing the API entirely
 * (ADR-0001) — hence no `/api` prefix and no auth header, since the URL is already
 * presigned.
 *
 * @param fetchImpl - The fetch implementation to use.
 * @param target - The presigned destination for this file, as the publish response
 * returned it.
 * @param bytes - The file's bytes.
 * @throws RegistryUnreachableError when storage never got an answer.
 * @throws Error naming the file when storage answered with a non-2xx status.
 *
 * @example
 * ```ts
 * await uploadArtifactFile(fetch, published.upload.files[0], bundle.files[0].bytes);
 * ```
 */
export async function uploadArtifactFile(
  fetchImpl: typeof fetch,
  target: { path: string; url: string; method: "PUT"; headers: Record<string, string> },
  bytes: Uint8Array,
): Promise<void> {
  let res: Response;
  try {
    res = await fetchImpl(target.url, { method: target.method, headers: target.headers, body: bytes });
  } catch (error) {
    throw new RegistryUnreachableError(target.url, error);
  }
  if (!res.ok) {
    throw new Error(`Uploading "${target.path}" failed with status ${res.status}.`);
  }
}

/**
 * Uploads every file of a manifest to the presigned destinations the Registry
 * returned for it, one per file in the order the manifest declared them
 * (ADR-0032).
 *
 * @param fetchImpl - The fetch implementation to use.
 * @param targets - The presigned destinations, as a publish or a Submission returned them.
 * @param files - The files, in the same order as the manifest that was sent.
 * @throws Error when the two lists do not line up path for path, which means
 * the Registry answered for a different manifest than the one it was sent.
 * @throws Whatever {@link uploadArtifactFile} throws for any one file.
 * @example
 * ```ts
 * await uploadArtifactFiles(fetch, published.upload.files, bundle.files);
 * ```
 */
export async function uploadArtifactFiles(
  fetchImpl: typeof fetch,
  targets: readonly { path: string; url: string; method: "PUT"; headers: Record<string, string> }[],
  files: readonly { path: string; bytes: Uint8Array }[],
): Promise<void> {
  await Promise.all(
    targets.map((target, index) => {
      const file = files[index];
      if (!file || file.path !== target.path) {
        throw new Error("The Registry returned upload targets that do not match the files it was told about.");
      }
      return uploadArtifactFile(fetchImpl, target, file.bytes);
    }),
  );
}
