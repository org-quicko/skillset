import {
  artifactMediaType,
  ArtifactManifestSchema,
  buildPluginBundle,
  buildSkillBundle,
  McpPublishedSchema,
  PluginPublishedSchema,
  ResourceDetailSchema,
  SkillDirectoryPageSchema,
  SkillDirectoryStatsSchema,
  SkillInstallTrendSchema,
  SkillPublishedSchema,
  UserSchema,
  type McpDetail,
  type McpPublish,
  type Plugin,
  type Skill,
  type SkillDirectorySortField,
  type SkillDirectorySortOrder,
  type SkillFile,
  type ArtifactFileUpload,
} from "@in-org-quicko/skillset-shared";
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { ApiError, apiErrorMessage, apiFetch, apiFetchText, apiUrl } from "@/lib/api";
import {
  resourceArtifactFileQueryKey,
  resourceArtifactFilesQueryKey,
  resourceDirectoryQueryKey,
  resourceInstallTrendQueryKey,
  resourceDetailPrefixKey,
  resourceQueryKey,
  resourcesListQueryKey,
  resourceKindStatsQueryKey,
  resourceStatsQueryKey,
} from "@/lib/query-keys";

export interface SkillDirectoryFilters {
  /** Trimmed before use; blank is treated as no search term. */
  q: string;
  tagIds: string[];
  sortBy: SkillDirectorySortField;
  sortOrder: SkillDirectorySortOrder;
}

/**
 * Fetches the Skill directory (ticket 23) as an infinite, scroll-loaded list,
 * optionally narrowed by a full-text search term and one or more Tags, and
 * sorted by install count or last-updated.
 *
 * @remarks
 * Every filter rides the query key (`resourceDirectoryQueryKey`), so changing
 * the search term, Tag filter, or sort choice starts a fresh accumulation of
 * pages from page 1 rather than appending to, or reusing, a previous
 * combination's pages — matching the requirement that changing any of them
 * resets the list. `page_size` is left to the API's own default; nothing
 * here exposes a control for it (out of scope, ticket 23).
 *
 * @param filters - The search term, selected Tag ids, and sort choice —
 * normally the URL's own query-string state (see `SkillsPanel`).
 * @param kind - The Kind to list, sent as `?kind=` — each catalog section
 * lists one Kind only.
 * @returns The TanStack Query infinite-query result. `data.pages` is one
 * `SkillDirectoryPage` per page fetched so far; call `fetchNextPage()` to
 * load another once `hasNextPage` is true.
 * @example
 * const skills = useSkillDirectory({ q: "", tagIds: [], sortBy: "installs", sortOrder: "desc" }, "skill");
 */
export function useSkillDirectory(filters: SkillDirectoryFilters, kind: string) {
  return useInfiniteQuery({
    queryKey: resourceDirectoryQueryKey(filters, kind),
    queryFn: ({ pageParam }) => {
      const params = new URLSearchParams({
        kind,
        page: String(pageParam),
        sort_by: filters.sortBy,
        sort_order: filters.sortOrder,
      });
      if (filters.q) params.set("q", filters.q);
      for (const tagId of filters.tagIds) params.append("tag_id", tagId);
      return apiFetch(`/resources?${params.toString()}`, SkillDirectoryPageSchema);
    },
    initialPageParam: 1,
    getNextPageParam: (lastPage) => {
      const loaded = lastPage.page * lastPage.page_size;
      return loaded < lastPage.total ? lastPage.page + 1 : undefined;
    },
  });
}

/**
 * Fetches one catalog section's hero stats: its Resource count, distinct
 * Publisher count, and total Install count.
 *
 * @remarks
 * Narrowed by Kind only — the same regardless of any search term or Tag
 * selection in `useSkillDirectory`, unlike its own `total`.
 *
 * @param kind - The section's Kind.
 * @returns The TanStack Query result for `GET /resources/stats?kind=`.
 * @example
 * const stats = useSkillStats("mcp");
 */
export function useSkillStats(kind: string) {
  return useQuery({
    queryKey: resourceKindStatsQueryKey(kind),
    queryFn: () => apiFetch(`/resources/stats?kind=${encodeURIComponent(kind)}`, SkillDirectoryStatsSchema),
  });
}

/**
 * Fetches a single Skill by name — the browser URL is always `/skills/<name>`
 * (ADR-0002's flat identity is still what a person types or bookmarks), and
 * `GET /resources/skill/by-name/<name>` returns the same full Skill shape
 * reading by `id` would (ticket 16), so there's no separate id lookup to do
 * first: an indexed lookup on the unique `(kind, name)` pair is exactly as
 * cheap as one on the `id` primary key. `id` itself is only needed once the
 * Skill is already in hand, for the Delete and Download actions (`skill.id`
 * off this query's result) — see `useDeleteSkill` and
 * `useDownloadSkillArtifact`.
 *
 * A Namespace narrows that lookup when the URL carries one (ADR-0042).
 * Without it the Registry resolves a bare name — the only Skill of that name,
 * or the one published here — and answers 409 `ambiguous_name` only when two
 * outside parties have published it and neither is this Registry.
 *
 * @param name - The Skill's name, from the `/skills/<name>` URL.
 * @param namespace - Which party named it, from that URL's `?namespace=`.
 * @returns The TanStack Query result for that Skill.
 * @throws ApiError with code `"not_found"` if no Skill exists by that name,
 * or `"ambiguous_name"` when the bare name matches more than one and none of
 * them is this Registry's own.
 */
export function useSkill(name: string, namespace?: string) {
  const query = namespace ? `?namespace=${encodeURIComponent(namespace)}` : "";
  return useQuery({
    queryKey: resourceQueryKey(name, namespace),
    queryFn: () => apiFetch(`/resources/by-name/${encodeURIComponent(name)}${query}`, ResourceDetailSchema),
    // A publish already writes this exact response into the cache
    // (usePublishSkill's onSuccess) — avoid an immediate, redundant refetch
    // of what was just returned when the reader lands straight on it.
    staleTime: 30_000,
  });
}

/**
 * Fetches a Skill's install trend: one point per day for a fixed trailing
 * window, oldest first, zero-filled for days with no recorded Install — the
 * Installs panel's chart.
 *
 * @param id - The Skill's id (`skill.id`, from `useSkill`) — the endpoint is
 * id-keyed, unlike `useSkill` itself. Pass `undefined` while the owning
 * Skill is still loading; the query stays disabled until it settles.
 * @returns The TanStack Query result for `GET /resources/{id}/installs/trend`.
 * @example
 * const trend = useSkillInstallTrend(skill.data?.id);
 */
export function useSkillInstallTrend(id: string | undefined) {
  return useQuery({
    queryKey: resourceInstallTrendQueryKey(id ?? ""),
    queryFn: () => apiFetch(`/resources/${encodeURIComponent(id ?? "")}/installs/trend`, SkillInstallTrendSchema),
    enabled: Boolean(id),
  });
}

/**
 * A failed upload's only recovery is retrying the publish — it replaces rather
 * than duplicates.
 *
 * @remarks
 * An Artifact is uploaded a file at a time (ADR-0032), so a partial failure
 * leaves the Skill's row published and its Artifact incomplete. That is the
 * same state as a publish interrupted before its single upload finished, and
 * it has the same fix: publish again. `path` names the file that failed, so
 * the message can say which one rather than only that one did.
 */
/**
 * What publishing takes: the files, and where they came from.
 *
 * `source` is the caller's to supply because only the caller knows — an Import
 * has a repository URL, and files dropped onto the page have nothing to say.
 * Omitted, the Registry records itself (ADR-0041).
 */
export interface PublishSkillInput {
  files: SkillFile[];
  source?: string;
}

export class SkillUploadError extends Error {
  readonly path: string;

  constructor(path: string) {
    super(`Uploading "${path}" failed. Retrying the publish will replace it, not duplicate it.`);
    this.name = "SkillUploadError";
    this.path = path;
  }
}

/**
 * Validates the files locally (`buildSkillBundle`, the same pipeline the CLI
 * and the API's own checks use), publishes the metadata and the Artifact's
 * manifest, then uploads each file straight to storage (ADR-0001, ADR-0032).
 * The Skill list is only invalidated once every upload has finished — never
 * while one is in flight.
 */
/**
 * Uploads each file of an Artifact to the presigned destination the publish
 * response returned for it.
 *
 * @remarks
 * One destination per declared file, in the order the manifest declared them
 * (ADR-0032), so the two lists line up index for index.
 *
 * @throws SkillUploadError naming the first file whose upload failed or did
 * not line up with its destination.
 */
async function uploadArtifactFiles(files: SkillFile[], targets: ArtifactFileUpload[]): Promise<void> {
  await Promise.all(
    targets.map(async (target, index) => {
      const file = files[index];
      if (!file || file.path !== target.path) throw new SkillUploadError(target.path);
      const upload = await fetch(target.url, {
        method: target.method,
        headers: target.headers,
        // A `Uint8Array` read off a file is typed as backed by
        // `ArrayBufferLike`, which `BlobPart` doesn't accept directly —
        // re-wrapping narrows it to a concrete `ArrayBuffer`-backed view.
        body: new Blob([new Uint8Array(file.bytes)]),
      });
      if (!upload.ok) throw new SkillUploadError(target.path);
    }),
  );
}

export function usePublishSkill() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ files, source }: PublishSkillInput): Promise<Skill> => {
      const bundle = buildSkillBundle(files, { source });

      const published = await apiFetch(`/resources/skill/${encodeURIComponent(bundle.name)}`, SkillPublishedSchema, {
        method: "PUT",
        body: JSON.stringify(bundle.request),
      });

      await uploadArtifactFiles(bundle.files, published.upload.files);
      return published.skill;
    },
    onSuccess: (skill) => {
      queryClient.invalidateQueries({ queryKey: resourcesListQueryKey });
      queryClient.invalidateQueries({ queryKey: resourceStatsQueryKey });
      queryClient.setQueryData(resourceQueryKey(skill.name, skill.namespace), skill);
    },
  });
}

/**
 * What publishing or editing an MCP server takes: its name, then the body the
 * API reads. `id` is set only for an edit.
 */
export interface PublishMcpInput extends McpPublish {
  name: string;
  id?: string;
}

/**
 * Publishes a new MCP server, or edits an existing one when `id` is given —
 * one request either way, since it has no Artifact to upload (ADR-0027).
 *
 * @remarks
 * A publish is `PUT /resources/mcp/{name}`; the name's slashes stay path
 * separators, because the route reads the rest of the path as the name. An
 * edit is `PATCH /resources/{id}`, which keeps the name and Namespace even
 * when the repository link changes.
 *
 * @throws ApiError when the API refuses the name or body, for example with
 * no package and no remote.
 * @example
 * publishMcp.mutate({ name: "weather", description: "Forecasts.", remotes: [{ transport_type: "http", url }] })
 * publishMcp.mutate({ id: mcp.id, name: mcp.name, description: "New text.", packages: mcp.packages ?? [] })
 */
export function usePublishMcp() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ id, name, ...body }: PublishMcpInput): Promise<McpDetail> => {
      const path = id
        ? `/resources/${encodeURIComponent(id)}`
        : `/resources/mcp/${name.split("/").map(encodeURIComponent).join("/")}`;
      const published = await apiFetch(path, McpPublishedSchema, {
        method: id ? "PATCH" : "PUT",
        body: JSON.stringify(body),
      });
      return published.resource;
    },
    onSuccess: (mcp) => {
      queryClient.invalidateQueries({ queryKey: resourcesListQueryKey });
      queryClient.invalidateQueries({ queryKey: resourceStatsQueryKey });
      // Every cached copy of this name, however its page's URL named it.
      queryClient.invalidateQueries({ queryKey: resourceDetailPrefixKey(mcp.name) });
      queryClient.setQueryData(resourceQueryKey(mcp.name, mcp.namespace), mcp);
    },
  });
}

/**
 * Publishes a Plugin from its folder: reads its agent manifests, declares its
 * files, then uploads each one (ADR-0032).
 *
 * @remarks
 * The same two-phase publish as `usePublishSkill`; only the bundle and the
 * route differ. Which agents the Plugin supports is detected from its
 * manifests by `buildPluginBundle`.
 *
 * @throws PluginValidationError when the folder has no agent manifest or a
 * manifest breaks a rule; ApiError when the API refuses the publish;
 * SkillUploadError when a file fails to upload.
 * @example
 * publishPlugin.mutate({ files }, { onSuccess: (plugin) => navigate(skillPath(plugin.name, plugin.namespace, "plugin")) })
 */
export function usePublishPlugin() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ files, source }: PublishSkillInput): Promise<Plugin> => {
      const bundle = buildPluginBundle(files, { source });
      const published = await apiFetch(`/resources/plugin/${encodeURIComponent(bundle.name)}`, PluginPublishedSchema, {
        method: "PUT",
        body: JSON.stringify(bundle.request),
      });
      await uploadArtifactFiles(bundle.files, published.upload.files);
      return published.plugin;
    },
    onSuccess: (plugin) => {
      queryClient.invalidateQueries({ queryKey: resourcesListQueryKey });
      queryClient.invalidateQueries({ queryKey: resourceStatsQueryKey });
      queryClient.invalidateQueries({ queryKey: resourceDetailPrefixKey(plugin.name) });
      queryClient.setQueryData(resourceQueryKey(plugin.name, plugin.namespace), plugin);
    },
  });
}

/**
 * Deletes a Skill by id. Irreversible (spec, ticket 12) — Admin-only, and
 * the API refuses everyone else.
 *
 * @remarks
 * The mutation argument carries both `id` (what the API deletes by) and
 * `name` (what the query cache is keyed by, so the right entries can be
 * evicted afterwards) — the caller already has both from the Skill it's
 * looking at.
 * @example
 * deleteSkill.mutate({ id: skill.id, name: skill.name })
 */
export function useDeleteSkill() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ id }: { id: string; name: string }) =>
      apiFetch(`/resources/${encodeURIComponent(id)}`, null, { method: "DELETE" }),
    onSuccess: (_data, { name }) => {
      queryClient.invalidateQueries({ queryKey: resourcesListQueryKey });
      queryClient.invalidateQueries({ queryKey: resourceStatsQueryKey });
      queryClient.removeQueries({ queryKey: resourceDetailPrefixKey(name) });
    },
  });
}

/**
 * Every file a Skill's Artifact holds — what the detail page's file browser
 * lists.
 *
 * @remarks
 * Read from storage rather than from anything the publisher declared, so a
 * Skill whose upload never finished reports what is actually there
 * (ADR-0032). A 404 is the ordinary answer for a Skill with no Artifact yet,
 * not an exception worth retrying — hence `retry: false`.
 *
 * `id` may be undefined while the Skill itself is still loading; the query
 * simply stays disabled until it is not.
 *
 * @param id - The Skill's id, or `undefined` while it is unknown.
 * @returns The TanStack Query result; `data.files` is one entry per file.
 * @example
 * const files = useArtifactFiles(skill.data?.id);
 */
export function useArtifactFiles(id: string | undefined) {
  return useQuery({
    queryKey: resourceArtifactFilesQueryKey(id ?? ""),
    queryFn: () => apiFetch(`/resources/${encodeURIComponent(id ?? "")}/files`, ArtifactManifestSchema),
    enabled: id !== undefined,
    retry: false,
  });
}

/**
 * The path of one file within an Artifact, encoded for a URL.
 *
 * Each segment is encoded on its own so the slashes between them survive —
 * the route matches the whole remainder as one parameter (`:path{.+}`), and a
 * wholly-encoded path would arrive as a single segment with `%2F` in it.
 */
function encodeArtifactPath(path: string): string {
  return path.split("/").map(encodeURIComponent).join("/");
}

/** The browser-facing URL of one file of an Artifact — for an `<img src>` or an `<iframe>`. */
export function artifactFileUrl(id: string, path: string): string {
  return apiUrl(`/resources/${encodeURIComponent(id)}/files/${encodeArtifactPath(path)}`);
}

/**
 * The text of one file of an Artifact, for the preview's editor.
 *
 * @remarks
 * Only fetched for a file `artifactMediaType` calls text — an image or a PDF
 * is shown from its URL instead (`artifactFileUrl`), and there is nothing to
 * read for a binary. Cached per path, so clicking back and forth between two
 * files reads each one once.
 *
 * @param id - The Skill's id, or `undefined` while it is unknown.
 * @param path - The file's path within the Artifact, or `undefined` when none
 * is selected.
 * @returns The TanStack Query result; `data` is the file's text.
 * @example
 * const source = useArtifactFile(skill.id, "references/java.md");
 */
export function useArtifactFile(id: string | undefined, path: string | undefined) {
  const isText = path !== undefined && artifactMediaType(path).kind === "text";

  return useQuery({
    queryKey: resourceArtifactFileQueryKey(id ?? "", path ?? ""),
    queryFn: () => apiFetchText(`/resources/${encodeURIComponent(id ?? "")}/files/${encodeArtifactPath(path ?? "")}`),
    enabled: id !== undefined && isText,
    retry: false,
    // A file only changes when the Skill is republished, which invalidates
    // this key anyway — so nothing is gained by refetching one on remount.
    staleTime: Infinity,
  });
}

/**
 * Downloads a Skill's Artifact as a zip and records the Install.
 *
 * @remarks
 * A navigation cannot report a refusal, so the session is checked first: an
 * ended one leads to sign-in rather than to the API's error body.
 *
 * A plain top-level navigation to `GET /resources/{id}/artifact`, which
 * assembles the zip from the Artifact's stored files and serves it as an
 * attachment (ADR-0032). There is no `fetch` and no presigned URL to
 * negotiate any more — the response never leaves this origin.
 *
 * Which means the request itself is no longer something this app can await,
 * so the Install it records is picked up by invalidating the Skill rather
 * than being read back from the response. That count carries
 * `refreshInstallCounts` lag regardless (ADR-0012), so there was never a
 * moment where it was guaranteed fresh.
 *
 * @param id - The Skill's id.
 * @param name - The Skill's name, which the detail query is keyed by.
 * @returns A function that starts the download. A failed session check
 * starts no download and never rejects.
 * @example
 * downloadArtifact(skill.id, skill.name)
 */
export function useDownloadSkillArtifact() {
  const queryClient = useQueryClient();

  return async (id: string, name: string) => {
    try {
      await apiFetch("/users/me", UserSchema);
    } catch (error) {
      // A 401 has already sent the app to sign-in, which says it better than a toast.
      if (!(error instanceof ApiError) || error.status !== 401) toast.error(apiErrorMessage(error));
      return;
    }
    window.location.href = apiUrl(`/resources/${encodeURIComponent(id)}/artifact`);
    queryClient.invalidateQueries({ queryKey: resourceDetailPrefixKey(name) });
    queryClient.invalidateQueries({ queryKey: resourceInstallTrendQueryKey(id) });
  };
}
