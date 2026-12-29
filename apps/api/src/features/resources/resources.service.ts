import {
  ARTIFACT_MAX_UNCOMPRESSED_BYTES,
  artifactMediaType,
  buildArtifact,
  claudeMarketplaceEntryName,
  validateArtifactPath,
  normalizeSkillPath,
  registryNamespace,
  reverseDomain,
  kindConfig,
  type ArtifactFile,
  type ArtifactFileUpload,
  type McpPackage,
  type McpPayload,
  type MarketplaceSettings,
  type McpRemote,
  type Page,
  type PluginAgent,
  type PluginComponents,
  type PluginPayload,
  type SkillFile,
  type SkillPayload,
} from "@in-org-quicko/skillset-shared";
import { sql, type Expression, type ExpressionBuilder, type RawBuilder, type SqlBool } from "kysely";
import type { Database } from "../../db/client.js";
import type { DB } from "../../db/database.js";
import type { UserRow } from "../../db/tables.js";
import {
  AmbiguousResourceNameError,
  ArtifactFileNotFoundError,
  ArtifactMissingError,
  ArtifactTooLargeError,
  NotAnMcpServerError,
  ResourceDeleteFailedError,
  ResourceNotFoundError,
} from "./resources.errors.js";
import type { ResourceDirectoryQuery } from "./resource-directory-query.js";
import type { PublishBody, PublishMcpBody, PublishPluginBody } from "./resources.schemas.js";
import type { Logger } from "../../lib/logger.js";
import type { AnalyticsService, InstallSource, InstallTrendPoint } from "../analytics/analytics.service.js";
import type { TagsService, TagSummary } from "../tags/tags.service.js";
import {
  ARTIFACT_UPLOAD_CONTENT_TYPE,
  ARTIFACT_UPLOAD_EXPIRY_SECONDS,
  artifactFileKey,
  artifactPathFromKey,
  artifactPrefix,
} from "../../storage/keys.js";
import type { StorageAdapter } from "../../storage/types.js";

/** What an MCP publish or edit stores in `payload` — an empty list is stored as none. */
function mcpPayloadFrom(input: PublishMcpBody): McpPayload {
  return {
    kind: "mcp",
    packages: input.packages && input.packages.length > 0 ? input.packages : null,
    remotes: input.remotes && input.remotes.length > 0 ? input.remotes : null,
  };
}

/**
 * The Namespace a Resource is named by, from the `source` it declared.
 *
 * @param source - The declared repository URL, or null for a publish
 * straight to this Registry.
 * @param publicUrl - This Registry's `PUBLIC_URL`, whose host names anything
 * published straight here.
 * @returns `owner/repo` for a repository URL, and this deployment's own host
 * otherwise.
 * @throws Error if `publicUrl` has no host usable as a Namespace.
 *
 * @remarks
 * Derived from `source` rather than declared on its own, so the two cannot
 * disagree — a Skill copied out of `github.com/a/b` has no way to claim it
 * was named by `c/d`. A publisher still chooses it, by choosing what to
 * declare as the Source (ADR-0041, ADR-0042). Shared by publishing and by
 * Submissions (ADR-0044), so an approved Submission lands in exactly the
 * Namespace a publish of the same Source would have.
 *
 * Unlike a Source, this is written into the row: a Namespace is half of a
 * Resource's identity and is never resolved on read.
 *
 * @example
 * ```ts
 * namespaceForSource("https://github.com/anthropics/skills", publicUrl); // -> "anthropics/skills"
 * namespaceForSource(null, "https://skills.quicko.com");                  // -> "skills.quicko.com"
 * ```
 */
export function namespaceForSource(source: string | null, publicUrl: string): string {
  if (!source) return registryNamespace(publicUrl);
  // A Plugin's Source may name its folder (`.../tree/<ref>/<folder>`); the Namespace is the repository's.
  const project = source.replace(/\/(-\/)?tree\/.*$/, "").replace(/(\.git)?\/*$/, "").match(/([^/]+\/[^/]+)$/)?.[1];
  return project ? project.toLowerCase() : registryNamespace(publicUrl);
}

/**
 * The columns a Skill is read from. `payload` carries the Kind's own fields
 * (ADR-0026); `readSkill` below unpacks a Skill's into the flat shape the
 * wire has always had — the only shape assembled today, since `skill` is the
 * only registered Kind (ticket 3 generalises this once a second one exists).
 *
 * The wire's `published_by` is the Publisher object, not the column: the
 * email snapshot on the Resource row is always present, while the id and
 * names come from the User row and are null once that User has been removed
 * (docs/data-model.md). `readSkill` assembles it from the `publisher_*`
 * columns here.
 */
const skillSelection = [
  "resources.id",
  "resources.kind",
  "resources.namespace",
  "resources.name",
  "resources.description",
  "resources.body",
  "resources.payload",
  "resources.source",
  "resources.published_at",
  "resources.updated_at",
  "resources.published_by_email",
  "users.id as publisher_user_id",
  "users.first_name as publisher_first_name",
  "users.last_name as publisher_last_name",
] as const;

/** Narrows `resources` (joined to `users`) to the one Resource a read is after. */
type ResourceIdentity = (eb: ExpressionBuilder<DB, "resources" | "users">) => Expression<SqlBool>;

// The Publisher is null-per-field, not null-as-a-whole: `leftJoin` nulls out
// only the columns that come from `users`, while `email` — snapshotted onto
// the Resource row itself — is always present (see skillSelection above).
interface SkillPublisher {
  user_id: string | null;
  email: string;
  first_name: string | null;
  last_name: string | null;
}

interface SkillSummary {
  id: string;
  kind: "skill";
  /** Which party named it — stored, never resolved, never absent (ADR-0042). */
  namespace: string;
  name: string;
  description: string;
  license: string | null;
  compatibility: string | null;
  metadata: Record<string, string> | null;
  allowed_tools: string | null;
  /** Always resolved — never the column's null (ADR-0041). */
  source: string;
  tags: TagSummary[];
  published_at: Date;
  // What a republish moves and `published_at` does not, so it — not
  // `published_at` — is the signal a client compares its installed copy
  // against to decide whether that copy is stale.
  updated_at: Date;
  published_by: SkillPublisher;
  // Never null: 0 until an Install is recorded and a refresh has picked it
  // up (ADR-0012) — `resource_analytics` has no row for a Resource until then.
  installs: number;
}

export interface SkillDetail extends SkillSummary {
  body: string;
}

export interface McpServiceDetail {
  id: string;
  kind: "mcp";
  namespace: string;
  name: string;
  description: string;
  body: string | null;
  packages: McpPackage[] | null;
  remotes: McpRemote[] | null;
  source: string;
  published_at: Date;
  updated_at: Date;
  published_by: SkillPublisher;
  tags: TagSummary[];
  installs: number;
}

export interface PluginServiceDetail {
  id: string;
  kind: "plugin";
  namespace: string;
  name: string;
  description: string;
  body: string | null;
  agents: PluginAgent[];
  version: string | null;
  license: string | null;
  homepage: string | null;
  components: PluginComponents | null;
  source: string;
  published_at: Date;
  updated_at: Date;
  published_by: SkillPublisher;
  tags: TagSummary[];
  installs: number;
}

export type ResourceDetailResult = SkillDetail | McpServiceDetail | PluginServiceDetail;

/** One plugin in Claude Code's marketplace file (code.claude.com/docs/en/plugin-marketplaces). */
interface ClaudeMarketplaceEntry {
  name: string;
  description: string;
  version: string;
  source: { source: "archive"; url: string };
}

/** Claude Code's marketplace file, as the Registry serves it. */
interface ClaudeMarketplace {
  name: string;
  owner: { name: string; email?: string };
  metadata?: { description: string };
  plugins: ClaudeMarketplaceEntry[];
}

/** `PUT /resources/{kind}/{name}`'s `upload`: one presigned destination per declared file. */
interface SkillUpload {
  files: ArtifactFileUpload[];
  expires_in_seconds: number;
}

/** `GET /resources/{id}/artifact`: the zip the API assembled, and the name to offer it under. */
interface ArtifactArchive {
  name: string;
  bytes: Uint8Array;
}

/**
 * `GET /resources/{id}/files/{path}`: one file of an Artifact, ready to serve.
 *
 * Bytes are a stream rather than a buffer: this route is unauthenticated
 * (ADR-0013), so buffering an object of a size nothing bounds would put the
 * API's memory in a publisher's hands (ISSUE-5).
 */
interface ArtifactFileContent {
  path: string;
  size: number;
  stream: ReadableStream<Uint8Array>;
  contentType: string;
}

/** `GET /resources/stats`'s shape — see `ResourcesService.getStats`. */
interface ResourceDirectoryStats {
  skills: number;
  publishers: number;
  installs: number;
}

/**
 * One row of `GET /resources` (ticket 23, ADR-0026) — deliberately not
 * `SkillSummary` above: sourced from `resource_directory`, which trades the
 * full Publisher object for a `published_by_name` snapshot and
 * `published_at` for `updated_at` (docs/data-model.md).
 */
interface ResourceDirectoryEntry {
  id: string;
  kind: string;
  name: string;
  description: string;
  published_by_name: string;
  updated_at: Date;
  /** Resolved the same way `SkillSummary.source` is — never the column's null (ADR-0041). */
  source: string;
  /** The Skill's `allowed-tools`, read out of `payload` by the view; null when it set none. */
  allowed_tools: string | null;
  installs: number;
  tags: TagSummary[];
}

/**
 * Turns a term's last token into a `tsquery` prefix-match flag, unless
 * that token is a quoted phrase or a `-exclusion`.
 *
 * @remarks
 * Stripped to letters, digits, underscores, and hyphens first — `to_tsquery`
 * syntax breaks on a stray quote, `&`, or `:`. The hyphen is kept because
 * Postgres decomposes a compound token itself and carries `:*` across every
 * lexeme: `to_tsquery('async-await:*')` becomes `async:* & await:*`.
 *
 * @param lastToken - The term's final whitespace-delimited token, or
 * `undefined` if the term was empty.
 * @returns The token with a trailing `:*`, or `undefined` if it was a
 * phrase, an exclusion, or sanitised down to nothing.
 */
function prefixToken(lastToken: string | undefined): string | undefined {
  if (!lastToken || lastToken.startsWith("-") || lastToken.startsWith('"')) return undefined;
  const cleaned = lastToken.replace(/[^a-zA-Z0-9_-]/g, "");
  return cleaned ? `${cleaned}:*` : undefined;
}

/**
 * Builds the `tsquery` a search term matches and ranks against.
 *
 * @remarks
 * Finished words, `"quoted phrases"`, and `-exclusions` are parsed exactly as
 * `websearch_to_tsquery` parses them. Only the last token differs: it doubles
 * as the word a reader is still typing, so it is prefix-matched
 * (`prefixToken`) to give type-ahead, which `websearch_to_tsquery` has no mode
 * for (docs/adr/0004-postgres-over-sqlite.md). A term ending in a phrase or
 * exclusion falls back to the unmodified call.
 *
 * Returned as the query on its own rather than as a finished `search @@ …`
 * condition, because the same expression is needed twice — once to filter and
 * once to rank — and building it twice would let the two drift.
 *
 * @param query - A trimmed, non-empty search term.
 * @returns A `tsquery`-valued SQL expression.
 * @example
 * buildTsQuery("postgre") // matches "postgresql-migrations"
 */
function buildTsQuery(query: string): RawBuilder<unknown> {
  const tokens = query.match(/-?"[^"]*"|-?\S+/g) ?? [];
  const prefix = prefixToken(tokens[tokens.length - 1]);
  if (!prefix) return sql`websearch_to_tsquery('english', ${query})`;

  const headTerm = tokens.slice(0, -1).join(" ");
  // Parenthesised so the `&&` binds as tsquery intersection. `@@` and `&&`
  // sit at the same precedence tier and associate left-to-right, so an
  // unparenthesised `search @@ a && b` parses as `(search @@ a) && b` — a
  // boolean `&&` tsquery, which Postgres rejects.
  return headTerm
    ? sql`(websearch_to_tsquery('english', ${headTerm}) && to_tsquery('english', ${prefix}))`
    : sql`to_tsquery('english', ${prefix})`;
}

/**
 * One way of matching a search term: which rows it selects, and how well
 * each one matches.
 *
 * @remarks
 * Two implementations, tried in that order — `buildExactMatcher` first, and
 * `buildFuzzyMatcher` only when it found nothing. Both are expressed the
 * same way so `runDirectoryPage` does not know which it was handed.
 */
interface SearchMatcher {
  /** Narrows to the rows this matcher considers a match. */
  condition: RawBuilder<SqlBool>;
  /** How well each row matches, for `sort_by=relevance`. */
  rank: RawBuilder<number>;
}

/**
 * The full-text matcher: the ordinary path, and the only one for a term
 * that finds anything.
 *
 * @remarks
 * `ts_rank_cd` rather than `ts_rank`: cover density counts how close the
 * matched lexemes are to each other, which is what separates a Skill about
 * "code review" from one mentioning code in one paragraph and review in
 * another.
 *
 * No weight array is passed, so Postgres's default `{0.1, 0.2, 0.4, 1.0}`
 * for `{D, C, B, A}` applies — and `resources.search` is built with exactly
 * that ordering in mind: name A, description B, body C, publisher D. Which of
 * those a Resource's vector holds depends on its Kind: a Plugin's holds only
 * its name, and an MCP Server's leaves out the publisher (migration 0003).
 */
function buildExactMatcher(query: string): SearchMatcher {
  const tsQuery = buildTsQuery(query);
  return {
    condition: sql<SqlBool>`${sql.ref("resource_directory.search")} @@ ${tsQuery}`,
    rank: sql<number>`ts_rank_cd(${sql.ref("resource_directory.search")}, ${tsQuery})`,
  };
}

/**
 * How close a trigram match has to be to count. Tuned against real misspellings
 * rather than derived: `angulr` scores about 0.57 against
 * `building-angular-applications`, so pg_trgm's own 0.6 default would miss the
 * single-dropped-letter typo this exists for, while going much below 0.4 starts
 * matching words that merely share a stem.
 */
const FUZZY_MATCH_THRESHOLD = 0.4;

/**
 * The trigram matcher: the fallback for a term full-text search could not
 * match at all (ADR-0040).
 *
 * @remarks
 * `word_similarity` rather than plain `similarity`, because the two strings
 * are never the same length. `similarity('angulr', 'building-angular-applications')`
 * compares whole strings and scores near zero; `word_similarity` compares the
 * term against the best-matching extent *within* the target, which is the
 * question actually being asked.
 *
 * Name and description only, and a Plugin's name alone, matching what its
 * full-text vector holds. The body is in the full-text vector but not here:
 * trigram-scanning 14 KB of prose per row is expensive, and a typo's nearest
 * match is overwhelmingly a Skill's name.
 *
 * The threshold is compared explicitly rather than through pg_trgm's `<%`
 * operator, which would need `pg_trgm.word_similarity_threshold` set per
 * session to be this lenient. The cost is that no trigram index applies and
 * this is a sequential scan — accepted deliberately: it runs only when the
 * indexed search already returned nothing, over a catalog one team publishes.
 * A Registry where this shows up in practice wants the `<%` operator, the GUC,
 * and a `gin_trgm_ops` index, together.
 */
function buildFuzzyMatcher(query: string): SearchMatcher {
  const name = sql<number>`word_similarity(${query}, ${sql.ref("resource_directory.name")})`;
  const description = sql<number>`word_similarity(${query}, ${sql.ref("resource_directory.description")})`;
  const best = sql<number>`CASE WHEN ${sql.ref("resource_directory.kind")} = 'plugin' THEN ${name} ELSE GREATEST(${name}, ${description}) END`;
  return { condition: sql<SqlBool>`${best} >= ${FUZZY_MATCH_THRESHOLD}`, rank: best };
}

/** The install trend chart's fixed window — see `ResourcesService.getInstallTrend`. */
const INSTALL_TREND_DAYS = 30;

/**
 * Resources: the catalog listing, reads, publishing, deletion, and Artifact
 * access (ADR-0026).
 *
 * @remarks
 * `list`, `getStats`, and `get` are genuinely Kind-agnostic — they narrow to
 * one Kind only when a caller's `?kind=` or `{kind}` path segment asks them
 * to. Publishing, Artifact assembly, and the shape a Resource is read back
 * as are still Skill-only: `skill` is the only registered Kind, and
 * generalising those is ticket 3's job once a second one exists.
 */
export class ResourcesService {
  constructor(
    private readonly db: Database,
    private readonly storage: StorageAdapter,
    private readonly logger: Logger,
    private readonly tags: TagsService,
    private readonly analytics: AnalyticsService,
    /** This Registry's public URL, which a Resource with no Import reads as its source. */
    private readonly publicUrl: string,
  ) {}

  /**
   * Lists Resources from `resource_directory` (ticket 23), one page at a
   * time, optionally narrowed by Kind, a full-text search term, and one or
   * more Tags, and sorted by relevance, install count, or last-updated.
   *
   * @remarks
   * A search term is matched twice at most. `buildExactMatcher` runs first:
   * full-text, which stems rather than substring-matches, so `postgre` finds
   * "postgresql" as a prefix but `sql` does not, and an unquoted hyphenated
   * term matches any Resource carrying all of its words. Only when that
   * matches *nothing* does `buildFuzzyMatcher` run, matching trigrams against
   * name and description so a typo still finds its Skill (ADR-0040).
   *
   * The fallback is all-or-nothing on purpose: it never reorders or pads a
   * search that already found something, so a precise term keeps a precise
   * answer and the second query is skipped entirely. A blank or missing term
   * is no search at all, and takes neither path.
   *
   * `query.kind`, when set, narrows to that one Kind; omitted, every Kind is
   * listed together (ADR-0026) — with `skill` the only one registered, the
   * filter is exercisable but not yet load-bearing.
   *
   * `query.tagIds`, when non-empty, narrows to Resources carrying at least
   * one of those Tags — checked against `resource_tags` directly, not
   * against `resource_directory.tags` (docs/data-model.md). Ordering is
   * governed by `sortBy`/`sortOrder`, which the query schema defaults to
   * `relevance` when there is a search term and `updated_at` when there is
   * not.
   *
   * Every member arrives already coerced, defaulted, and within range —
   * `ResourceDirectoryQuerySchema` is what produces one, validated at the
   * route before this is called.
   *
   * @param query - The validated query: page, page size, search term, Kind,
   * Tag ids, and sort choice.
   * @returns The matching page of Resources, alongside the page number, page
   * size, and the total count of matches (not the unfiltered table).
   * @example
   * ```ts
   * // GET /resources?q=%22code%20review%22&kind=skill&tag_id=<id>&sort_by=updated_at&page=2
   * await resourcesService.list(c.req.valid("query"));
   * ```
   */
  async list(query: ResourceDirectoryQuery): Promise<Page<ResourceDirectoryEntry>> {
    const exact = await this.runDirectoryPage(query, query.q ? buildExactMatcher(query.q) : null);
    // The fallback rescues a search that matched nothing at all; it never
    // reorders or pads one that matched something (ADR-0040).
    if (!query.q || exact.total > 0) return exact;
    return this.runDirectoryPage(query, buildFuzzyMatcher(query.q));
  }

  /**
   * Reads one page of the directory under a given way of matching.
   *
   * @param query - The validated query, for its paging, Kind, Tag and sort
   * members. Its `q` is not read here — `matcher` already encodes it.
   * @param matcher - How to match and rank the search term, or `null` when
   * there is no search term at all.
   * @returns One page, and how many rows matched in total.
   */
  private async runDirectoryPage(
    query: ResourceDirectoryQuery,
    matcher: SearchMatcher | null,
  ): Promise<Page<ResourceDirectoryEntry>> {
    const { page, pageSize, tagIds, sortBy, sortOrder, kind } = query;

    const where = (eb: ExpressionBuilder<DB, "resource_directory">): Expression<SqlBool> => {
      const filters: Expression<SqlBool>[] = [];
      if (kind) filters.push(eb("kind", "=", kind));
      if (matcher) filters.push(matcher.condition);
      if (tagIds.length > 0) {
        filters.push(
          eb("id", "in", eb.selectFrom("resource_tags").select("resource_tags.resource_id").where("tag_id", "in", tagIds)),
        );
      }
      return eb.and(filters);
    };

    // `relevance` without a term never reaches here — the query schema
    // rewrites it to `updated_at` — but the rank comes from `matcher`, so
    // requiring one here keeps that guarantee local to this line rather than
    // an assumption about a module two files away.
    const sortExpression =
      sortBy === "relevance" && matcher
        ? matcher.rank
        : sortBy === "installs"
          ? sql.ref<number>("resource_directory.install_count")
          : sql.ref<Date>("resource_directory.updated_at");

    const rows = await this.db
      .selectFrom("resource_directory")
      .select([
        "id",
        "kind",
        "namespace",
        "name",
        "description",
        "published_by_name",
        "updated_at",
        "source",
        "allowed_tools",
        "install_count as installs",
        "tags",
      ])
      .where(where)
      .orderBy(sortExpression, sortOrder)
      // Rank ties are common — every Resource matching on the same single
      // low-weight lexeme scores alike — so recency breaks them before `id`
      // does, which is insertion order and reads as arbitrary to a reader.
      .$if(sortBy === "relevance", (qb) => qb.orderBy("updated_at", "desc"))
      // Tiebreak on id (uuidv7, so insertion-ordered). Without one, rows
      // sharing every preceding sort value have no stable order across
      // requests, and infinite scroll repeats or skips rows.
      .orderBy("id", "asc")
      .limit(pageSize)
      .offset((page - 1) * pageSize)
      .execute();

    const { total } = await this.db
      .selectFrom("resource_directory")
      .select((eb) => eb.fn.countAll<number>().as("total"))
      .where(where)
      .executeTakeFirstOrThrow();

    const items = rows.map((row) => ({ ...row, source: this.resolveSource(row.source) }));
    return { items, page, page_size: pageSize, total };
  }

  /**
   * Registry-wide counts for the catalog's hero stats: how many Resources
   * exist, how many distinct Publishers have published one, and how many
   * Installs have been recorded in total.
   *
   * @remarks
   * Unauthenticated, like every other read (ADR-0013), and unfiltered —
   * unlike `list`'s `total`, nothing here is narrowed by Kind, a search term,
   * or a Tag selection. `publishers` counts distinct `published_by_email`
   * values on `resources` — the snapshot that survives a Publisher's User
   * row being removed (docs/data-model.md) — rather than `published_by`,
   * which goes null in that case and would undercount.
   *
   * @param kind - When set, counts only Resources of this Kind — what each
   * catalog section's hero shows.
   * @returns The total Resource count, the distinct Publisher count, and the
   * total Install count across every Resource, or every Resource of `kind`.
   * @example
   * ```ts
   * const stats = await resourcesService.getStats("mcp");
   * ```
   */
  async getStats(kind?: string): Promise<ResourceDirectoryStats> {
    let counts = this.db
      .selectFrom("resources")
      .select((eb) => [
        eb.fn.countAll<number>().as("skills"),
        eb.fn.count<number>("published_by_email").distinct().as("publishers"),
      ]);
    if (kind) counts = counts.where("kind", "=", kind);
    const [row, installs] = await Promise.all([
      counts.executeTakeFirstOrThrow(),
      this.analytics.getTotalInstallCount(kind),
    ]);

    return { ...row, installs };
  }

  /**
   * Reads a single Resource by its id.
   *
   * @remarks
   * An exact-id read against the primary key, whatever Kind it is. Full-text
   * search is a different route's job — a lookup by id never goes through
   * it.
   *
   * @param id - The Resource's id.
   * @returns `SkillDetail`
   * @throws ResourceNotFoundError if no Resource exists by `id`.
   * @example
   * ```ts
   * const resource = await resourcesService.get(id);
   * ```
   */
  async get(id: string): Promise<ResourceDetailResult> {
    const row = await this.db.selectFrom("resources").select("kind").where("id", "=", id).executeTakeFirst();
    if (!row) throw new ResourceNotFoundError();
    return this.readByKind(row.kind, (eb) => eb("resources.id", "=", id));
  }

  /** Reads the Resource matching `identity` in its own Kind's shape. A Kind with no reader of its own reads as a Skill. */
  private readByKind(kind: string, identity: ResourceIdentity): Promise<ResourceDetailResult> {
    switch (kind) {
      case "mcp":
        return this.readMcp(identity);
      case "plugin":
        return this.readPlugin(identity);
      default:
        return this.readSkill(identity);
    }
  }

  /**
   * Reads a single Resource by its exact `(kind, name)`.
   *
   * @remarks
   * The web keeps `/skills/<name>` as a browser URL, so a reader arriving from
   * a bookmark or shared link needs an authoritative name → id resolution.
   *
   * An indexed equality match on the unique `(kind, namespace, name)` triple,
   * not search: `GET /resources?q=` ranks by recency and caps at one page, and
   * Postgres's `english` config drops stopwords — which would 404 a real Resource
   * whose name happens to be one (docs/data-model.md allows single-word names).
   *
   * A bare name still reads, which is the point: Namespaces exist to let two
   * parties publish `pdf`, not to make either one harder to look up (ADR-0042).
   * Unqualified, the lookup takes the only candidate when there is one, and
   * otherwise the one published here — so a name that resolved before still
   * resolves, and to the same Resource. Only a genuine tie between outside
   * parties has no answer, and that refuses rather than guesses.
   *
   * Qualification is what *installing* needs, not what reading needs: an
   * install writes a directory and can hold only one Skill of a name
   * (ADR-0022), so the CLI resolves the tie with the caller. Reading has no
   * such constraint.
   *
   * Resolved here rather than at the route, so every caller — the web, the
   * CLI, the MCP server — agrees on what an unqualified name means.
   *
   * @param kind - The Kind path segment, not yet known to be registered.
   * @param name - The Resource's name.
   * @param namespace - Which party named it. Omitted, the rule above applies.
   * @returns `ResourceDetail`
   * @throws ResourceNotFoundError if no Resource exists by that name.
   * @throws AmbiguousResourceNameError if the bare name matches several
   * Namespaces and none of them is this Registry's own.
   * @example
   * ```ts
   * await resourcesService.getByName("skill", "code-review");
   * await resourcesService.getByName("mcp", "com.example/server");
   * ```
   */
  async getByName(kind: string, name: string, namespace?: string): Promise<ResourceDetailResult> {
    if (kind === "any") {
      return this.getByNameAnyKind(name, namespace);
    }
    try {
      const named = namespace ?? (await this.resolveNamespace(kind, name));
      const identity: ResourceIdentity = (eb) =>
        eb.and({ "resources.kind": kind, "resources.namespace": named, "resources.name": name });
      return await this.readByKind(kind, identity);
    } catch (err) {
      if (err instanceof ResourceNotFoundError && kind === "skill") {
        return await this.getByNameAnyKind(name, namespace);
      }
      throw err;
    }
  }

  /**
   * Reads a single Resource by its name across all registered Kinds.
   */
  async getByNameAnyKind(name: string, namespace?: string): Promise<ResourceDetailResult> {
    let candidateQuery = this.db
      .selectFrom("resources")
      .select(["kind", "namespace"])
      .where("name", "=", name);
    if (namespace) {
      candidateQuery = candidateQuery.where("namespace", "=", namespace);
    }
    const candidates = await candidateQuery.execute();

    const [only] = candidates;
    if (!only) throw new ResourceNotFoundError();

    let chosen = only;
    if (candidates.length > 1) {
      const own = registryNamespace(this.publicUrl);
      const matchOwn = candidates.find((c) => c.namespace === own);
      if (matchOwn) {
        chosen = matchOwn;
      } else {
        throw new AmbiguousResourceNameError(name, candidates.map((c) => c.namespace).sort());
      }
    }

    const identity: ResourceIdentity = (eb) =>
      eb.and({ "resources.kind": chosen.kind, "resources.namespace": chosen.namespace, "resources.name": name });
    return this.readByKind(chosen.kind, identity);
  }

  /**
   * Which Namespace an unqualified name means.
   *
   * @remarks
   * One extra query, and only on the unqualified path — the qualified one hits
   * the unique index directly. Worth it: the alternative is a `LIMIT 1` over an
   * ordering nobody chose, which would answer a tie differently depending on
   * how the rows happened to be laid out.
   */
  private async resolveNamespace(kind: string, name: string): Promise<string> {
    const candidates = await this.db
      .selectFrom("resources")
      .select("namespace")
      .where("kind", "=", kind)
      .where("name", "=", name)
      .execute();

    const [only] = candidates;
    if (!only) throw new ResourceNotFoundError();
    if (candidates.length === 1) return only.namespace;

    const own = registryNamespace(this.publicUrl);
    if (candidates.some((candidate) => candidate.namespace === own)) return own;
    throw new AmbiguousResourceNameError(name, candidates.map((candidate) => candidate.namespace).sort());
  }

  /**
   * Resolves a Resource's stored `source` into the one every read returns.
   *
   * @param stored - The column's value: a repository URL for an Import, and
   * null for a Resource published straight to this Registry.
   * @returns `stored` when there is one, and otherwise this Registry's own
   * domain in reverse-DNS notation.
   *
   * @remarks
   * Resolved here rather than written into the row on publish, because the
   * fallback is this Registry's identity — configuration, not a fact about the
   * Resource. Storing it would duplicate `PUBLIC_URL` into every row, go stale
   * the day the deployment moves, and leave every Resource published before
   * this column existed needing a backfill the migration cannot perform
   * (ADR-0041).
   *
   * Every read goes through here — the detail, the publish response, and each
   * row of the directory — so no caller ever sees the column's null.
   */
  private resolveSource(stored: string | null): string {
    return stored ?? reverseDomain(this.publicUrl);
  }

  /**
   * Reads the one Skill matching `identity`, whole.
   *
   * @remarks
   * The single place a Skill is assembled. Every read path goes through it —
   * by id, by `(kind, name)`, and the response to a publish — so a column
   * added to `skillSelection` reaches all three at once. It used to be
   * assembled three times, twice as this select and once as a hand-written
   * literal, and nothing failed if a new column reached only some of them.
   *
   * Tags and install count are not columns on `resources`: Tags are a join
   * through `resource_tags` (ADR-0011) and the count comes off the
   * `resource_analytics` view (ADR-0012), so both are fetched alongside — and
   * concurrently, since neither depends on the other. `license`,
   * `compatibility`, `metadata`, and `allowed_tools` come out of `payload`
   * (ADR-0026), unpacked back into the flat shape the wire has always had —
   * a Skill-only assembly, since that's the only Kind a row here can be.
   *
   * @param identity - The condition identifying the Resource, over
   * `resources` — by id alone, or by `(kind, namespace, name)`.
   * @returns `SkillDetail`
   * @throws ResourceNotFoundError if nothing matches.
   * @example
   * ```ts
   * const skill = await this.readSkill((eb) => eb("resources.id", "=", id));
   * ```
   */
  private async readSkill(identity: ResourceIdentity): Promise<SkillDetail> {
    const skill = await this.db
      .selectFrom("resources")
      .leftJoin("users", "users.id", "resources.published_by")
      .select(skillSelection)
      .where(identity)
      .executeTakeFirst();
    if (!skill) throw new ResourceNotFoundError();

    const [tags, installs] = await Promise.all([
      this.tags.getSkillTags(skill.id),
      this.analytics.getInstallCount(skill.id),
    ]);
    const payload = skill.payload as SkillPayload;
    return {
      id: skill.id,
      kind: "skill",
      namespace: skill.namespace,
      name: skill.name,
      description: skill.description,
      // Written by `validateSkillBody` on every publish; only null in
      // principle for a Kind that doesn't require one (ADR-0026), which a
      // Skill row never is.
      body: skill.body ?? "",
      license: payload.license,
      compatibility: payload.compatibility,
      metadata: payload.metadata,
      allowed_tools: payload.allowed_tools,
      source: this.resolveSource(skill.source),
      published_at: skill.published_at,
      updated_at: skill.updated_at,
      published_by: {
        user_id: skill.publisher_user_id,
        email: skill.published_by_email,
        first_name: skill.publisher_first_name,
        last_name: skill.publisher_last_name,
      },
      tags,
      installs,
    };
  }

  /**
   * Reads the one MCP Server matching `identity`.
   */
  private async readMcp(identity: ResourceIdentity): Promise<McpServiceDetail> {
    const resource = await this.db
      .selectFrom("resources")
      .leftJoin("users", "users.id", "resources.published_by")
      .select(skillSelection)
      .where(identity)
      .executeTakeFirst();
    if (!resource) throw new ResourceNotFoundError();

    const [tags, installs] = await Promise.all([
      this.tags.getSkillTags(resource.id),
      this.analytics.getInstallCount(resource.id),
    ]);
    const payload = resource.payload as McpPayload;
    return {
      id: resource.id,
      kind: "mcp",
      namespace: resource.namespace,
      name: resource.name,
      description: resource.description,
      body: resource.body,
      packages: payload.packages ?? null,
      remotes: payload.remotes ?? null,
      source: this.resolveSource(resource.source),
      published_at: resource.published_at,
      updated_at: resource.updated_at,
      published_by: {
        user_id: resource.publisher_user_id,
        email: resource.published_by_email,
        first_name: resource.publisher_first_name,
        last_name: resource.publisher_last_name,
      },
      tags,
      installs,
    };
  }

  /** Reads the one Plugin matching `identity`. */
  private async readPlugin(identity: ResourceIdentity): Promise<PluginServiceDetail> {
    const resource = await this.db
      .selectFrom("resources")
      .leftJoin("users", "users.id", "resources.published_by")
      .select(skillSelection)
      .where(identity)
      .executeTakeFirst();
    if (!resource) throw new ResourceNotFoundError();

    const [tags, installs] = await Promise.all([
      this.tags.getSkillTags(resource.id),
      this.analytics.getInstallCount(resource.id),
    ]);
    const payload = resource.payload as PluginPayload;
    return {
      id: resource.id,
      kind: "plugin",
      namespace: resource.namespace,
      name: resource.name,
      description: resource.description,
      body: resource.body,
      agents: payload.agents,
      version: payload.version,
      license: payload.license,
      homepage: payload.homepage,
      // `mods` is absent from a payload stored before the Registry read mods.
      components: payload.components ? { ...payload.components, mods: payload.components.mods ?? [] } : null,
      source: this.resolveSource(resource.source),
      published_at: resource.published_at,
      updated_at: resource.updated_at,
      published_by: {
        user_id: resource.publisher_user_id,
        email: resource.published_by_email,
        first_name: resource.publisher_first_name,
        last_name: resource.publisher_last_name,
      },
      tags,
      installs,
    };
  }

  /**
   * Deletes the files a new manifest no longer names, then signs one upload URL per file it does.
   *
   * @remarks
   * Shared by every Kind with an Artifact (ADR-0032). Pruning comes first, so
   * a republish that drops a file never leaves it behind to be served.
   */
  private async replaceArtifactUploads(id: string, manifest: ArtifactFile[]): Promise<SkillUpload> {
    await this.pruneArtifactFiles(id, manifest);
    const files = await Promise.all(
      manifest.map(async (file): Promise<ArtifactFileUpload> => ({
        path: file.path,
        url: await this.storage.presignUpload(artifactFileKey(id, file.path), {
          expiresInSeconds: ARTIFACT_UPLOAD_EXPIRY_SECONDS,
          contentType: ARTIFACT_UPLOAD_CONTENT_TYPE,
        }),
        method: "PUT",
        headers: { "content-type": ARTIFACT_UPLOAD_CONTENT_TYPE },
      })),
    );
    return { files, expires_in_seconds: ARTIFACT_UPLOAD_EXPIRY_SECONDS };
  }

  /**
   * Publishes a Skill, then returns a presigned URL per declared file to upload
   * its Artifact to.
   *
   * @remarks
   * Idempotent by `(kind, name)`: publishing an existing Skill replaces its
   * description, body, and Artifact, and the publisher and published-at
   * become whoever published it last (ADR-0002, amended by ADR-0026). The row
   * is written before the Artifact is uploaded, so between the two the Skill
   * lists and reads but its Artifact cannot yet be retrieved.
   *
   * Replacing the Artifact means the files the new manifest does not name are
   * deleted *before* the upload URLs are handed back (ADR-0032) — a republish
   * that drops a file must not leave it behind to be served or zipped. That
   * puts the window the other way round from the row: for the length of the
   * upload the Artifact is incomplete rather than stale.
   *
   * `skill` is the only registered Kind, so this is Skill's publish
   * unconditionally; the route has already refused any other Kind.
   *
   * @param publisher - The authenticated User publishing the Skill.
   * @param name - The Skill's name, already held to `validateSkillName`. The
   * caller parsed it out of the SKILL.md frontmatter; the API does not read the
   * Artifact to confirm the two agree (ADR-0001).
   * @param input - The description, body, optional frontmatter fields, and
   * manifest, already held to the shared Skill rules (`PublishBodySchema`).
   * @returns `{ skill: SkillDetail; upload: SkillUpload }`
   * @example
   * ```ts
   * const { skill, upload } = await resourcesService.publish(publisher, "my-skill", {
   *   description: "Does a thing.",
   *   body: "# my-skill\n...",
   *   files: [{ path: "SKILL.md", size: 42 }],
   * });
   * ```
   */
  async publish(publisher: UserRow, name: string, input: PublishBody): Promise<{ skill: SkillDetail; upload: SkillUpload }> {
    const kind = "skill";
    const { description, body, files: manifest } = input;
    // `null`, not left `undefined`: a republish fully replaces the frontmatter
    // (ADR-0002), so a field the payload no longer sets must clear what an
    // earlier publish stored.
    // `null`, not left `undefined`, for the same reason the payload fields are:
    // a republish fully replaces what was recorded (ADR-0002), so re-uploading
    // from disk a Skill that was first Imported must clear the old origin
    // rather than leave it claiming a repository these bytes did not come from.
    const source = input.source ?? null;
    // Follows `source`, so a republish that clears an Import's origin also
    // moves the Skill into this Registry's own Namespace rather than leaving
    // it filed under a repository these bytes no longer come from.
    const namespace = namespaceForSource(source, this.publicUrl);
    const skillPayload: SkillPayload = {
      kind,
      license: input.license ?? null,
      compatibility: input.compatibility ?? null,
      metadata: input.metadata ?? null,
      allowed_tools: input.allowed_tools ?? null,
    };

    // `tags` appears in neither the insert nor the conflict update: it is not a
    // column on `resources`, and no publish path writes it (ADR-0008, ADR-0011),
    // so a republish leaves a Skill's Tags as they were.
    const published_at = new Date();
    // Snapshotted like published_by_email: a display name the Resource list
    // and search can use without joining `users`, surviving a rename or
    // removal.
    const published_by_name = `${publisher.first_name} ${publisher.last_name}`;
    const row = await this.db
      .insertInto("resources")
      .values({
        kind,
        namespace,
        name,
        description,
        body,
        payload: skillPayload,
        published_by: publisher.id,
        published_by_email: publisher.email,
        published_by_name,
        published_at,
        source,
      })
      // Matches resources_kind_namespace_name_unique, which is NULLS NOT
      // DISTINCT (ADR-0042) — so a republish of a Skill published here, whose
      // namespace is null, still conflicts with the row already there and
      // updates it rather than inserting a second one.
      .onConflict((oc) =>
        oc.columns(["kind", "namespace", "name"]).doUpdateSet({
          description,
          body,
          payload: skillPayload,
          published_by: publisher.id,
          published_by_email: publisher.email,
          published_by_name,
          published_at,
          source,
          updated_at: new Date(),
        }),
      )
      .returning("id")
      .executeTakeFirstOrThrow();

    const upload = await this.replaceArtifactUploads(row.id, manifest);

    this.logger.info({ skill_name: name, user_id: publisher.id, files: manifest.length }, "skill published");

    return {
      // Read back rather than assembled from `row` and `publisher`: one place
      // shapes a Skill, so a column added to `skillSelection` appears here
      // without this method being touched. A republish's Tags and install
      // count both survive untouched — publishing never writes `resource_tags`
      // or `resource_install_events`, and nothing but `refreshInstallCounts`
      // ever writes `resource_analytics` (ADR-0012); a brand new Skill simply
      // has neither yet.
      skill: await this.readSkill((eb) => eb("resources.id", "=", row.id)),
      upload,
    };
  }

  /**
   * Publishes a Plugin, then returns a presigned URL per declared file to upload its Artifact to.
   *
   * @remarks
   * The same two-phase, idempotent publish as a Skill's: the row is upserted
   * on `(kind, namespace, name)` and the Artifact replaced (ADR-0002,
   * ADR-0032). `agents` is the publisher's declaration, already held to the
   * manifest paths it declared (`PublishPluginBodySchema`).
   *
   * @param publisher - The authenticated User publishing the Plugin.
   * @param name - The Plugin's name, already held to `validatePluginName`.
   * @param input - The description, README, agents, manifest scalars, and file manifest.
   * @returns The Plugin as stored, and where to upload each declared file.
   * @example
   * ```ts
   * const { plugin, upload } = await resourcesService.publishPlugin(user, "review-suite", {
   *   description: "Reviews code.", body: null, agents: ["claude-code"],
   *   files: [{ path: ".claude-plugin/plugin.json", size: 80 }],
   * });
   * ```
   */
  async publishPlugin(
    publisher: UserRow,
    name: string,
    input: PublishPluginBody,
  ): Promise<{ plugin: PluginServiceDetail; upload: SkillUpload }> {
    const kind = "plugin";
    const { description, files: manifest } = input;
    const body = input.body ?? null;
    const source = input.source ?? null;
    const namespace = namespaceForSource(source, this.publicUrl);
    const payload: PluginPayload = {
      kind,
      agents: input.agents,
      version: input.version ?? null,
      license: input.license ?? null,
      homepage: input.homepage ?? null,
      components: input.components,
    };
    const published_at = new Date();
    const published_by_name = `${publisher.first_name} ${publisher.last_name}`;

    const row = await this.db
      .insertInto("resources")
      .values({
        kind,
        namespace,
        name,
        description,
        body,
        payload,
        published_by: publisher.id,
        published_by_email: publisher.email,
        published_by_name,
        published_at,
        source,
      })
      .onConflict((oc) =>
        oc.columns(["kind", "namespace", "name"]).doUpdateSet({
          description,
          body,
          payload,
          published_by: publisher.id,
          published_by_email: publisher.email,
          published_by_name,
          published_at,
          source,
          updated_at: new Date(),
        }),
      )
      .returning("id")
      .executeTakeFirstOrThrow();

    const upload = await this.replaceArtifactUploads(row.id, manifest);
    this.logger.info({ plugin_name: name, user_id: publisher.id, files: manifest.length }, "plugin published");
    return { plugin: await this.readPlugin((eb) => eb("resources.id", "=", row.id)), upload };
  }

  /**
   * Claude Code's marketplace: every Plugin that supports `claude-code`, each
   * downloadable as a zip from this Registry, under the details an Admin set.
   *
   * @remarks
   * Public, like every read (ADR-0013). Each entry's version adds the last
   * update time to the manifest's own version, because Claude Code keeps a
   * cached archive until the version changes and a republish overwrites in
   * place (ADR-0002). Entry names follow `claudeMarketplaceEntryName`, which
   * the web's install commands use too.
   *
   * @param settings - The marketplace's name, owner, and description, from `MarketplaceService.getSettings`.
   * @returns The marketplace file's contents.
   * @example
   * ```ts
   * const marketplace = await resourcesService.getClaudeMarketplace(await marketplaceService.getSettings());
   * ```
   */
  async getClaudeMarketplace(settings: MarketplaceSettings): Promise<ClaudeMarketplace> {
    const rows = await this.db
      .selectFrom("resources")
      .select(["id", "namespace", "name", "description", "payload", "updated_at"])
      .where("kind", "=", "plugin")
      .where(sql<boolean>`${sql.ref("payload")}->'agents' ? 'claude-code'`)
      .orderBy("name")
      .execute();
    const own = registryNamespace(this.publicUrl);
    const base = this.publicUrl.replace(/\/+$/, "");
    return {
      name: settings.name,
      owner: settings.owner_email ? { name: settings.owner_name, email: settings.owner_email } : { name: settings.owner_name },
      ...(settings.description ? { metadata: { description: settings.description } } : {}),
      plugins: rows.map((row) => {
        const payload = row.payload as PluginPayload;
        return {
          name: claudeMarketplaceEntryName(row.name, row.namespace, row.namespace === own),
          description: row.description,
          version: `${payload.version ?? "0.0.0"}+${Math.floor(row.updated_at.getTime() / 1000)}`,
          source: { source: "archive", url: `${base}/api/resources/${row.id}/artifact?source=marketplace` },
        };
      }),
    };
  }

  /**
   * Publishes an MCP Server (ADR-0026, ADR-0027).
   *
   * @remarks
   * MCP servers store pure metadata — no Artifact bytes are uploaded or stored.
   * Publishing is single-phase, returning the created/updated resource immediately.
   */
  async publishMcp(
    publisher: UserRow,
    name: string,
    input: PublishMcpBody,
  ): Promise<{ resource: McpServiceDetail }> {
    const kind = "mcp";
    const { description, body } = input;
    const source = input.source ?? null;
    const namespace = namespaceForSource(source, this.publicUrl);
    const mcpPayload = mcpPayloadFrom(input);

    const published_at = new Date();
    const published_by_name = `${publisher.first_name} ${publisher.last_name}`;

    const row = await this.db
      .insertInto("resources")
      .values({
        kind,
        namespace,
        name,
        description,
        body: body ?? null,
        payload: mcpPayload,
        published_by: publisher.id,
        published_by_email: publisher.email,
        published_by_name,
        published_at,
        source,
        updated_at: published_at,
      })
      .onConflict((oc) =>
        oc.columns(["kind", "namespace", "name"]).doUpdateSet({
          description,
          body: body ?? null,
          payload: mcpPayload,
          published_by: publisher.id,
          published_by_email: publisher.email,
          published_by_name,
          published_at,
          source,
          updated_at: new Date(),
        }),
      )
      .returning("id")
      .executeTakeFirstOrThrow();

    this.logger.info({ mcp_name: name, user_id: publisher.id }, "mcp server published");

    const resource = await this.readMcp((eb) => eb("resources.id", "=", row.id));
    return { resource };
  }

  /**
   * Replaces an existing MCP server's description, documentation, packages,
   * remotes, and Source, keeping its name and Namespace.
   *
   * @remarks
   * By id, not by name like `publishMcp`: publishing derives the Namespace
   * from the Source, so adding or changing a repository link there would
   * create a second server instead of editing this one. Identity is fixed at
   * first publish; everything else is editable.
   *
   * @param publisher - The User making the edit; recorded as the publisher.
   * @param id - The MCP server's id.
   * @param input - The full new content, held to the same rules as a publish.
   * @returns The MCP server as stored after the edit.
   * @throws ResourceNotFoundError if no Resource exists by `id`.
   * @throws NotAnMcpServerError if the Resource is of another Kind.
   * @example
   * ```ts
   * await resourcesService.updateMcp(user, id, { description: "Forecasts.", remotes, source: repoUrl });
   * ```
   */
  async updateMcp(publisher: UserRow, id: string, input: PublishMcpBody): Promise<{ resource: McpServiceDetail }> {
    const existing = await this.db.selectFrom("resources").select("kind").where("id", "=", id).executeTakeFirst();
    if (!existing) throw new ResourceNotFoundError();
    if (existing.kind !== "mcp") throw new NotAnMcpServerError();

    await this.db
      .updateTable("resources")
      .set({
        description: input.description,
        body: input.body ?? null,
        payload: mcpPayloadFrom(input),
        source: input.source ?? null,
        published_by: publisher.id,
        published_by_email: publisher.email,
        published_by_name: `${publisher.first_name} ${publisher.last_name}`,
        updated_at: new Date(),
      })
      .where("id", "=", id)
      .execute();

    this.logger.info({ resource_id: id, user_id: publisher.id }, "mcp server updated");
    return { resource: await this.readMcp((eb) => eb("resources.id", "=", id)) };
  }

  /**
   * Permanently deletes a Resource and its Artifact.
   *
   * @remarks
   * Irreversible: no version history, no soft delete (ADR-0002). Existence is
   * checked up front so a missing Resource 404s before either delete runs.
   * The storage delete goes first because the API already tolerates a row
   * with no Artifact, but not an Artifact with no row.
   *
   * An Artifact is a prefix rather than a single object (ADR-0032), so this
   * lists it and deletes every key under it — including any left by an
   * earlier publish whose manifest a later one no longer named.
   *
   * @param id - The Resource's id.
   * @throws ResourceNotFoundError if no Resource exists by `id`.
   * @throws ResourceDeleteFailedError if the storage or database delete
   * fails.
   */
  async remove(id: string): Promise<void> {
    await this.getNameOrThrow(id);

    try {
      const objects = await this.storage.list(artifactPrefix(id));
      await Promise.all(objects.map((object) => this.storage.delete(object.key)));
      await this.db.deleteFrom("resources").where("id", "=", id).execute();
    } catch (cause) {
      throw new ResourceDeleteFailedError(cause);
    }

    this.logger.info({ resource_id: id }, "resource deleted");
  }

  /**
   * Deletes whatever of a Resource's Artifact the given manifest does not
   * name — the files an earlier publish left behind.
   *
   * @remarks
   * A file present in both manifests is left alone: the publisher's upload
   * overwrites it. Only the ones being dropped are deleted, so a republish
   * that changes nothing touches nothing.
   */
  private async pruneArtifactFiles(id: string, manifest: readonly ArtifactFile[]): Promise<void> {
    const keep = new Set(manifest.map((file) => artifactFileKey(id, file.path)));
    const objects = await this.storage.list(artifactPrefix(id));
    await Promise.all(
      objects.filter((object) => !keep.has(object.key)).map((object) => this.storage.delete(object.key)),
    );
  }

  /**
   * Every file a Resource's Artifact holds, sorted by path.
   *
   * @remarks
   * Read from storage rather than from the manifest the publisher declared,
   * because storage is what a reader will actually get (ADR-0032). The two
   * agree once an upload has finished and disagree while one is in flight,
   * and this reports the second state honestly instead of promising files
   * that are not there yet.
   *
   * Unauthenticated, like every other read (ADR-0013), and not an Install:
   * listing what a Skill contains is not obtaining it (ADR-0028).
   *
   * @param id - The Resource's id.
   * @returns One entry per stored file, with its path and byte size.
   * @throws ResourceNotFoundError if no Resource exists by `id`.
   * @throws ArtifactMissingError if the Resource's Artifact holds no files —
   * either it was never uploaded, or the Kind has none (ADR-0027).
   * @example
   * ```ts
   * const files = await resourcesService.listArtifactFiles(id);
   * // -> [{ path: "SKILL.md", size: 812 }, { path: "references/java.md", size: 4096 }]
   * ```
   */
  async listArtifactFiles(id: string): Promise<ArtifactFile[]> {
    const resource = await this.getResourceMetaOrThrow(id);
    if (!kindConfig(resource.kind).hasArtifact) throw new ArtifactMissingError();
    return this.readManifest(id);
  }

  /**
   * One file of a Resource's Artifact, with the `content-type` to serve it
   * under.
   *
   * @remarks
   * The read path the interface's file preview is built on. `rawPath` is
   * normalised and then held to `validateArtifactPath` before it becomes a
   * storage key, so a caller cannot walk out of the Resource's own prefix
   * (ADR-0032) — the same rule publishing applies to a declared manifest.
   *
   * The `content-type` comes from the path, since the API has never read
   * these bytes and has no sniffed type to prefer (ADR-0001). Unauthenticated
   * (ADR-0013), and not an Install: previewing a file is not obtaining the
   * Resource (ADR-0028).
   *
   * The bytes are streamed, and the size storage reports is checked against
   * what an Artifact may hold before any of them are read: the route is
   * unauthenticated, and an uploaded file can be larger than its publisher
   * declared (ADR-0001, ISSUE-5).
   *
   * @param id - The Resource's id.
   * @param rawPath - The file's path within the Artifact, as the caller gave
   * it and not yet known to be safe.
   * @returns The file's normalised path, its byte length, its bytes as a
   * stream, and its `content-type`.
   * @throws ResourceNotFoundError if no Resource exists by `id`.
   * @throws SkillValidationError if `rawPath` would address an object outside
   * the Resource's prefix.
   * @throws ArtifactFileNotFoundError if the Artifact holds no file there.
   * @throws ArtifactTooLargeError if the stored file is larger than an
   * Artifact may be.
   * @example
   * ```ts
   * const file = await resourcesService.readArtifactFile(id, "references/java.md");
   * ```
   */
  async readArtifactFile(id: string, rawPath: string): Promise<ArtifactFileContent> {
    const resource = await this.getResourceMetaOrThrow(id);
    if (!kindConfig(resource.kind).hasArtifact) throw new ArtifactMissingError();

    const path = normalizeSkillPath(rawPath);
    validateArtifactPath(path);

    const object = await this.storage.open(artifactFileKey(id, path));
    if (!object) throw new ArtifactFileNotFoundError(path);
    if (object.size > ARTIFACT_MAX_UNCOMPRESSED_BYTES) throw new ArtifactTooLargeError(object.size);

    return { path, size: object.size, stream: object.stream(), contentType: artifactMediaType(path).contentType };
  }

  /**
   * Assembles a Resource's Artifact into a zip and records the Install.
   *
   * @remarks
   * An Artifact is stored as its files (ADR-0032); a zip is the
   * representation `skillset install`, the web Download control, and a
   * marketplace `archive` source all want, so the API builds one on demand.
   * This is the read path where Artifact bytes do pass through the API, which
   * is what ADR-0032 amends ADR-0001 to allow — uploading still bypasses it
   * entirely.
   *
   * Nothing is cached: the zip is rebuilt per request, which is the price of
   * having exactly one stored representation to keep correct. Bounded by the
   * same 25 MiB of files a publish may declare.
   *
   * Unauthenticated, like every other read (ADR-0013). Counts as exactly one
   * Install (ADR-0012, ADR-0028), recorded only once every file is in hand so
   * a failure never inflates the count.
   *
   * @param id - The Resource's id.
   * @param source - Where this download was requested from — recorded as
   * the Install's `source` (ADR-0012).
   * @param clientFingerprint - Identifies the client, so this Install is
   * counted at most once per day (ISSUE-23). See `installFingerprint`.
   * @returns The Resource's name, for the download filename, and the zip.
   * @throws ResourceNotFoundError if no Resource exists by `id`.
   * @throws ArtifactMissingError if the Resource's Artifact holds no files,
   * or a file the listing named has since gone.
   * @throws ArtifactTooLargeError if the stored files exceed what an Artifact
   * may hold — reachable only for an Artifact whose uploaded bytes overran
   * the sizes its publisher declared, which is the drift ADR-0001 accepts.
   * Refused from the listing's sizes, before anything is read.
   * @example
   * ```ts
   * const { name, bytes } = await resourcesService.buildArtifactArchive(id, "web");
   * ```
   */
  async buildArtifactArchive(
    id: string,
    source: InstallSource,
    clientFingerprint?: string,
  ): Promise<ArtifactArchive> {
    const resource = await this.getResourceMetaOrThrow(id);
    if (!kindConfig(resource.kind).hasArtifact) throw new ArtifactMissingError();
    const name = resource.name;
    const manifest = await this.readManifest(id);

    // Checked against the sizes *storage* reports, before a single object is
    // read, because that is what this is about to hold in memory — the
    // publisher's declared sizes were checked at publish time and nothing
    // guarantees the bytes that arrived match them (ADR-0001, ISSUE-5).
    const stored = manifest.reduce((total, file) => total + file.size, 0);
    if (stored > ARTIFACT_MAX_UNCOMPRESSED_BYTES) throw new ArtifactTooLargeError(stored);

    const files = await Promise.all(
      manifest.map(async (file): Promise<SkillFile> => {
        const bytes = await this.storage.get(artifactFileKey(id, file.path));
        // Between the listing and the read — a delete, or a republish that
        // dropped this file. Refusing beats serving a zip missing a file the
        // caller was told to expect.
        if (!bytes) throw new ArtifactMissingError();
        return { path: file.path, bytes };
      }),
    );

    const bytes = buildArtifact(files);
    await this.analytics.recordInstall(id, source, clientFingerprint);

    return { name, bytes };
  }

  /**
   * The Artifact's files as storage holds them, sorted by path.
   *
   * @throws ArtifactMissingError if the prefix is empty — the shared answer
   * for "this Resource has no Artifact yet", whether it was never uploaded or
   * the upload is still in flight.
   */
  private async readManifest(id: string): Promise<ArtifactFile[]> {
    const objects = await this.storage.list(artifactPrefix(id));

    const files = objects
      .flatMap((object) => {
        const path = artifactPathFromKey(id, object.key);
        return path ? [{ path, size: object.size }] : [];
      })
      // Code-unit order, not `localeCompare`: a listing has to be the same
      // everywhere, and locale collation both varies by runtime and folds
      // case — which sorts `SKILL.md` into the middle of the lowercase
      // directory names instead of at the top, where the file that defines
      // the Skill belongs.
      .sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));

    if (files.length === 0) throw new ArtifactMissingError();
    return files;
  }

  /**
   * A Resource's daily Install counts for the last `INSTALL_TREND_DAYS` days
   * — the Skill detail page's install trend chart.
   *
   * @param id - The Resource's id.
   * @returns One point per day, oldest first.
   * @throws ResourceNotFoundError if no Resource exists by `id`.
   * @example
   * ```ts
   * const trend = await resourcesService.getInstallTrend(id);
   * ```
   */
  async getInstallTrend(id: string): Promise<InstallTrendPoint[]> {
    await this.getNameOrThrow(id);
    return this.analytics.getInstallTimeseries(id, INSTALL_TREND_DAYS);
  }

  /**
   * Confirms a Resource exists by id, returning its name and kind.
   *
   * @param id - The Resource's id.
   * @throws ResourceNotFoundError if no Resource exists by `id`.
   */
  private async getResourceMetaOrThrow(id: string): Promise<{ name: string; kind: string }> {
    const row = await this.db.selectFrom("resources").select(["name", "kind"]).where("id", "=", id).executeTakeFirst();
    if (!row) throw new ResourceNotFoundError();
    return row;
  }

  /**
   * Confirms a Resource exists by id, returning its name.
   *
   * @param id - The Resource's id.
   * @throws ResourceNotFoundError if no Resource exists by `id`.
   */
  private async getNameOrThrow(id: string): Promise<string> {
    const row = await this.db.selectFrom("resources").select("name").where("id", "=", id).executeTakeFirst();
    if (!row) throw new ResourceNotFoundError();
    return row.name;
  }
}
