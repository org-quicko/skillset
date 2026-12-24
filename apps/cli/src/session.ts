import { notLoggedInMessage, readConfig, resolveCredentials, resolveRegistryAccess } from "./config.js";
import type { RegistryClient } from "./http.js";

/** What every command past `login` needs to work out where it is talking and as whom. */
export interface SessionDeps {
  fetch: typeof fetch;
  configPath: string;
  env: NodeJS.ProcessEnv;
}

/**
 * Builds the client for the logged-in User, when there is one.
 *
 * @remarks
 * Only for a command that can do its work without the Registry. One that cannot
 * uses {@link openAuthenticatedClient}.
 *
 * @param deps - The fetch implementation, config-file path, and environment to resolve from.
 * @returns A client carrying the resolved Registry location and Token, or `null` when the
 * config file and the environment do not supply both.
 * @throws Error when the config file is malformed, see {@link readConfig}; or when the Token
 * cannot be sent.
 *
 * @example
 * ```ts
 * const client = await findAuthenticatedClient({ fetch, configPath, env: process.env });
 * ```
 */
export async function findAuthenticatedClient(deps: SessionDeps): Promise<RegistryClient | null> {
  const credentials = resolveCredentials(deps.env, await readConfig(deps.configPath));
  return credentials ? { fetch: deps.fetch, registry: credentials.registry, token: credentials.token } : null;
}

/** How to log in, naming the Registry the environment or the config file already points at. */
export async function notLoggedIn(deps: SessionDeps): Promise<string> {
  return notLoggedInMessage(resolveRegistryAccess(deps.env, await readConfig(deps.configPath))?.registry);
}

/**
 * Builds the client every Registry request needs, refusing to go any further without a Token.
 *
 * @param deps - The fetch implementation, config-file path, and environment to resolve from.
 * @returns A client carrying the resolved Registry location and Token.
 * @throws Error explaining how to authenticate when neither the config file nor the
 * environment supplies both halves; or whatever {@link readConfig} throws for a malformed
 * config file.
 *
 * @example
 * ```ts
 * const client = await openAuthenticatedClient({ fetch, configPath, env: process.env });
 * ```
 */
export async function openAuthenticatedClient(deps: SessionDeps): Promise<RegistryClient> {
  const client = await findAuthenticatedClient(deps);
  if (!client) throw new Error(await notLoggedIn(deps));
  return client;
}
