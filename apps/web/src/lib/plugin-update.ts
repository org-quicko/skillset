import {
  buildPluginBundle,
  parseSkillSourceUrl,
  type SkillFile,
  type SkillSourceLocation,
} from "@in-org-quicko/skillset-shared";

/**
 * Finds the folder in a repository that holds the Plugin named `name`, and reads it.
 *
 * @remarks
 * An Imported Plugin records only its repository (ADR-0041), not the folder
 * inside it, so the folder is found again by the name in its manifest.
 * Folders named after the Plugin, then the repository root, are read first,
 * so a repository laid out the usual way costs one read. A folder that fails
 * to read or is not a valid Plugin is skipped.
 *
 * @param locations - Every Plugin folder found in the repository, from `discoverSkillSources`.
 * @param read - Reads one folder's files, e.g. `fetchSkillFilesAt`.
 * @param name - The Plugin's name.
 * @returns The files of the folder whose manifest names `name`.
 * @throws Error when no folder's manifest names `name`.
 * @example
 * ```ts
 * const files = await findPluginFiles(await discoverSkillSources(source, "plugin"), fetchSkillFilesAt, "review-suite");
 * ```
 */
export async function findPluginFiles(
  locations: readonly SkillSourceLocation[],
  read: (location: SkillSourceLocation) => Promise<SkillFile[]>,
  name: string,
): Promise<SkillFile[]> {
  const rank = (location: SkillSourceLocation) =>
    location.path.split("/").at(-1) === name ? 0 : location.path === "" ? 1 : 2;
  for (const location of [...locations].sort((a, b) => rank(a) - rank(b))) {
    try {
      const files = await read(location);
      if (buildPluginBundle(files).name === name) return files;
    } catch {
      // Not this folder; try the next.
    }
  }
  throw new Error(`No plugin named "${name}" was found in the repository it was imported from.`);
}

/**
 * Picks the URL an update reads the Plugin from: a folder the writer pasted, or the whole repository.
 *
 * @remarks
 * An Imported Plugin records only its repository (ADR-0041), so for a
 * repository too large to search from its root the writer names the folder.
 * The folder must be in the Plugin's own repository, so an update cannot read
 * another project's files into this Plugin.
 *
 * @param repository - The repository URL the Plugin was Imported from.
 * @param folder - The folder URL as typed; blank means the whole repository.
 * @returns `repository` for a blank `folder`, otherwise `folder` with a scheme.
 * @throws Error when `folder` is not a repository URL, or names another repository.
 * @example
 * ```ts
 * updateSourceUrl("https://github.com/acme/plugins", "github.com/acme/plugins/tree/main/p");
 * // -> "https://github.com/acme/plugins/tree/main/p"
 * ```
 */
export function updateSourceUrl(repository: string, folder: string): string {
  const typed = folder.trim();
  if (!typed) return repository;

  const url = /^[a-z][a-z0-9+.-]*:\/\//i.test(typed) ? typed : `https://${typed}`;
  const own = parseSkillSourceUrl(repository);
  const named = parseSkillSourceUrl(url);
  if (named.provider !== own.provider || named.project.toLowerCase() !== own.project.toLowerCase()) {
    throw new Error(`That folder is not in ${own.project}. Paste a folder of the repository this plugin came from.`);
  }
  return url;
}
