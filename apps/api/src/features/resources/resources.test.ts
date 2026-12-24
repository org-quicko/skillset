import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import type { StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { ARTIFACT_MAX_UNCOMPRESSED_BYTES, extractSkillFiles, registryNamespace, type Role } from "@in-org-quicko/skillset-shared";
import {
  refreshInstallCounts,
  SIGN_IN_PATH,
  seedUserWithPassword,
  startTestContext,
  stopTestContext,
  type TestContext,
  SESSION_COOKIE_NAME,
  TEST_PUBLIC_URL,
} from "../../../test/context.js";

interface ApiPublisher {
  user_id: string | null;
  email: string;
  first_name: string | null;
  last_name: string | null;
}

interface ApiTag {
  id: string;
  name: string;
}

interface ApiSkill {
  id: string;
  namespace: string;
  name: string;
  description: string;
  body: string;
  license: string | null;
  compatibility: string | null;
  metadata: Record<string, string> | null;
  allowed_tools: string | null;
  source: string;
  tags: ApiTag[];
  published_by: ApiPublisher;
  published_at: string;
}

interface ApiUploadTarget {
  path: string;
  url: string;
  method: string;
  headers: Record<string, string>;
}

interface ApiPublished {
  skill: ApiSkill;
  upload: { files: ApiUploadTarget[]; expires_in_seconds: number };
}

/** `GET /resources/{id}/files`'s shape. */
interface ApiManifest {
  files: { path: string; size: number }[];
}

/** `GET /resources`'s row shape (ticket 23) — distinct from `ApiSkill`: `published_by_name` and `updated_at`, not the full Publisher and `published_at`. */
interface ApiDirectoryEntry {
  id: string;
  namespace: string;
  name: string;
  description: string;
  published_by_name: string;
  updated_at: string;
  source: string;
  allowed_tools: string | null;
  installs: number;
  tags: ApiTag[];
}

interface ApiPage {
  items: ApiDirectoryEntry[];
  page: number;
  page_size: number;
  total: number;
}

interface ApiError {
  error: { code: string; message: string; field?: string };
}

interface Session {
  cookie: string;
  email: string;
  id: string;
}

/** A Skill's `payload` (ADR-0026) with none of the four optional fields set — what a raw seed row not going through `publish` needs. */
const BLANK_SKILL_PAYLOAD = { kind: "skill", license: null, compatibility: null, metadata: null, allowed_tools: null };

/** What a Skill seeded straight into the table is named by — this test Registry itself (ADR-0042). */
const TEST_NAMESPACE = registryNamespace(TEST_PUBLIC_URL);

function sessionCookie(res: Response): string {
  const setCookie = res.headers.get("set-cookie");
  if (!setCookie) throw new Error("Response did not set a session cookie.");
  const match = new RegExp(`${SESSION_COOKIE_NAME}=([^;]*)`).exec(setCookie);
  if (!match) throw new Error(`Set-Cookie header missing "${SESSION_COOKIE_NAME}": ${setCookie}`);
  return `${SESSION_COOKIE_NAME}=${match[1]}`;
}

/**
 * Users other than the first are seeded through the database: creating one
 * is an Admin action that lands in ticket 11, and these tests need a reader
 * and a writer today. Logging in goes through the real route, so the session
 * under test is a genuine one.
 */
async function createUserAndLogIn(
  context: TestContext,
  body: { first_name: string; last_name: string; email: string; password: string; role: Role },
): Promise<Session> {
  const row = await seedUserWithPassword(context, body);

  const res = await context.app.request(SIGN_IN_PATH, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: body.email, password: body.password }),
  });
  if (res.status !== 200) throw new Error(`Login failed for ${body.email}: ${res.status}`);
  return { cookie: sessionCookie(res), email: body.email, id: row.id };
}

/**
 * Publishes a Skill. `files` defaults to a single `SKILL.md`, since a publish
 * needs a manifest (ADR-0032) and almost every test here is about something
 * else — a case that cares passes its own.
 */
async function publish(
  context: TestContext,
  session: Session,
  name: string,
  payload: Record<string, unknown>,
): Promise<Response> {
  return context.app.request(`/api/resources/skill/${name}`, {
    method: "PUT",
    headers: { cookie: session.cookie, "content-type": "application/json" },
    body: JSON.stringify({ files: [{ path: "SKILL.md", size: 6 }], ...payload }),
  });
}

/**
 * Writes an Artifact's files where the API reads them from, standing in for
 * the presigned uploads a real publisher would make (ADR-0001: they never go
 * through the API, so no request here can make them happen).
 */
async function putArtifact(context: TestContext, id: string, files: Record<string, string>): Promise<void> {
  for (const [path, contents] of Object.entries(files)) {
    await context.storage.put(`resources/${id}/${path}`, new TextEncoder().encode(contents));
  }
}

const PASSWORD = "correct-horse-battery";

/**
 * Seam 1 — the API request boundary (spec, "Testing Decisions"): no server
 * listens; `app.request(...)` calls the Hono app directly against a real
 * Postgres and a fake storage adapter. The validation rules themselves are
 * covered as table-driven cases in the shared module; what is covered here
 * is everything that needs a request and a database.
 */
describe("Publishing and reading Skills (ticket 03)", () => {
  let container: StartedPostgreSqlContainer;
  let context: TestContext;
  let admin: Session;
  let writer: Session;
  let reader: Session;

  beforeAll(async () => {
    const started = await startTestContext();
    container = started.container;
    context = started.context;

    const signUp = await context.app.request("/api/setup", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        first_name: "Ada",
        last_name: "Lovelace",
        email: "ada@example.com",
        password: PASSWORD,
      }),
    });
    admin = {
      cookie: sessionCookie(signUp),
      email: "ada@example.com",
      id: ((await signUp.json()) as { id: string }).id,
    };

    writer = await createUserAndLogIn(context, {
      first_name: "Grace",
      last_name: "Hopper",
      email: "grace@example.com",
      password: PASSWORD,
      role: "writer",
    });
    reader = await createUserAndLogIn(context, {
      first_name: "Margaret",
      last_name: "Hamilton",
      email: "margaret@example.com",
      password: PASSWORD,
      role: "reader",
    });
  }, 60_000);

  afterAll(async () => {
    await stopTestContext(context, container);
  });

  it("creates the Skill's row and returns where to write its Artifact", async () => {
    const res = await publish(context, writer, "code-review", {
      description: "Reviews code.",
      body: "# Review\n\nSteps here.\n",
    });
    expect(res.status).toBe(200);

    const published = (await res.json()) as ApiPublished;
    expect(published.skill.name).toBe("code-review");
    expect(published.skill.description).toBe("Reviews code.");
    expect(published.skill.published_by.email).toBe(writer.email);
    expect(published.upload.expires_in_seconds).toBeGreaterThan(0);
    expect(published.upload.files).toHaveLength(1);
    const [target] = published.upload.files;
    expect(target?.path).toBe("SKILL.md");
    expect(target?.method).toBe("PUT");
    expect(target?.headers["content-type"]).toBe("application/octet-stream");
    // One object per file, under a prefix keyed by the Resource's id
    // (ADR-0026, ADR-0032).
    expect(decodeURIComponent(target?.url ?? "")).toContain(`resources/${published.skill.id}/SKILL.md`);

    const [row] = await context.db.selectFrom("resources").selectAll().where("name", "=", "code-review").execute();
    expect(row?.id).toBe(published.skill.id);
    expect(row?.body).toBe("# Review\n\nSteps here.\n");
    expect(row?.published_by_email).toBe(writer.email);
  });

  it("returns the same Skill a read of it returns", async () => {
    // The publish response used to be assembled by hand, column by column,
    // separately from every read path. Nothing failed if a new column reached
    // the insert and not that literal — the Skill would simply be missing a
    // field until the next GET. Both now come from one place, and this is what
    // says so: an exhaustive comparison, not a field-by-field spot check.
    const res = await publish(context, writer, "echoed-skill", {
      description: "Published and read back.",
      body: "# Echo\n",
      license: "MIT",
      compatibility: "Claude Code",
      allowed_tools: "Read, Grep",
      metadata: { team: "platform" },
    });
    expect(res.status).toBe(200);
    const published = (await res.json()) as ApiPublished;

    const read = await context.app.request(`/api/resources/${published.skill.id}`, { headers: { cookie: reader.cookie } });
    expect(read.status).toBe(200);

    expect(published.skill).toEqual((await read.json()) as ApiSkill);
  });

  // `allowed-tools` is a permission grant, and the decision it informs — adopt
  // this Skill or not — is made while browsing the list, before any detail read.
  // So the directory carries it out of `payload`, rather than leaving a caller
  // to read every row to find out.
  it("carries allowed-tools on the directory list, null for a Skill that declares none", async () => {
    await publish(context, writer, "claims-tools", {
      description: "Declares what it reaches.",
      body: "Body.\n",
      allowed_tools: "Read, Grep",
    });
    await publish(context, writer, "claims-nothing", {
      description: "Declares nothing.",
      body: "Body.\n",
    });

    const res = await context.app.request("/api/resources?q=claims", { headers: { cookie: reader.cookie } });
    expect(res.status).toBe(200);

    const page = (await res.json()) as ApiPage;
    const byName = new Map(page.items.map((item) => [item.name, item.allowed_tools]));
    expect(byName.get("claims-tools")).toBe("Read, Grep");
    expect(byName.get("claims-nothing")).toBeNull();
  });

  // Where a Resource came from, on both reads. The two cases are stored
  // differently on purpose (ADR-0041): an Import's origin is data, and the
  // Registry's own identity is configuration, resolved on the way out.
  it("records an Import's repository URL as its source, on the detail and the list alike", async () => {
    const res = await publish(context, writer, "imported-skill", {
      description: "Came out of a repository.",
      body: "Body.\n",
      source: "https://github.com/org-quicko/skillset",
    });
    expect(res.status).toBe(200);
    expect(((await res.json()) as ApiPublished).skill.source).toBe("https://github.com/org-quicko/skillset");

    const read = await context.app.request("/api/resources/skill/by-name/imported-skill", { headers: { cookie: reader.cookie } });
    expect(((await read.json()) as ApiSkill).source).toBe("https://github.com/org-quicko/skillset");

    const list = await context.app.request("/api/resources?q=imported-skill", { headers: { cookie: reader.cookie } });
    expect(((await list.json()) as ApiPage).items[0]?.source).toBe("https://github.com/org-quicko/skillset");
  });

  it("reads a Skill published straight to the Registry as the Registry's own domain, reversed", async () => {
    await publish(context, writer, "uploaded-skill", { description: "Came off a disk.", body: "Body.\n" });

    const read = await context.app.request("/api/resources/skill/by-name/uploaded-skill", { headers: { cookie: reader.cookie } });
    // TEST_PUBLIC_URL is http://localhost, whose single label reverses to itself.
    expect(((await read.json()) as ApiSkill).source).toBe("localhost");

    const list = await context.app.request("/api/resources?q=uploaded-skill", { headers: { cookie: reader.cookie } });
    expect(((await list.json()) as ApiPage).items[0]?.source).toBe("localhost");
  });

  // A republish fully replaces what was recorded (ADR-0002). Re-uploading from
  // disk a Skill that was first Imported must stop it claiming a repository
  // these bytes did not come from.
  it("clears a recorded source when a republish declares none", async () => {
    await publish(context, writer, "moved-skill", {
      description: "First from a repository.",
      body: "Body.\n",
      source: "https://github.com/org-quicko/skillset",
    });
    await publish(context, writer, "moved-skill", { description: "Then from a disk.", body: "Body.\n" });

    const read = await context.app.request("/api/resources/skill/by-name/moved-skill", { headers: { cookie: reader.cookie } });
    expect(((await read.json()) as ApiSkill).source).toBe("localhost");
  });

  it("refuses publishing to a reader and allows it to writers and Admins", async () => {
    const refused = await publish(context, reader, "reader-attempt", {
      description: "Should not land.",
      body: "Nope.\n",
    });
    expect(refused.status).toBe(403);

    const byAdmin = await publish(context, admin, "admin-published", {
      description: "Admins publish too.",
      body: "Body.\n",
    });
    expect(byAdmin.status).toBe(200);

    const anonymous = await context.app.request("/api/resources/skill/anonymous-attempt", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ description: "No session.", body: "Body.\n" }),
    });
    expect(anonymous.status).toBe(401);
  });

  it("replaces an existing Skill whoever published it first, and attributes it to whoever published it last", async () => {
    const first = await publish(context, writer, "shared-skill", {
      description: "First version.",
      body: "First body.\n",
    });
    const firstPublished = (await first.json()) as ApiPublished;

    const second = await publish(context, admin, "shared-skill", {
      description: "Second version.",
      body: "Second body.\n",
    });
    expect(second.status).toBe(200);
    const secondPublished = (await second.json()) as ApiPublished;

    expect(secondPublished.skill.published_by.email).toBe(admin.email);
    expect(new Date(secondPublished.skill.published_at).getTime()).toBeGreaterThanOrEqual(
      new Date(firstPublished.skill.published_at).getTime(),
    );
    // Generated once, on first insert, and never changes across republishes
    // of the same name (ticket 16).
    expect(secondPublished.skill.id).toBe(firstPublished.skill.id);

    const rows = await context.db.selectFrom("resources").selectAll().where("name", "=", "shared-skill").execute();
    expect(rows.length).toBe(1);
    expect(rows[0]?.description).toBe("Second version.");
    expect(rows[0]?.body).toBe("Second body.\n");
  });

  const rejections: Array<{ label: string; name: string; payload: Record<string, unknown>; code: string; field?: string }> = [
    {
      label: "a name that is not lowercase alphanumerics and hyphens",
      name: "Code_Review",
      payload: { description: "Reviews code.", body: "Body.\n" },
      code: "name_invalid",
      field: "name",
    },
    {
      label: "a missing description",
      name: "no-description",
      payload: { body: "Body.\n" },
      code: "description_required",
      field: "description",
    },
    {
      label: "a description over 1024 characters",
      name: "long-description",
      payload: { description: "d".repeat(1025), body: "Body.\n" },
      code: "description_too_long",
      field: "description",
    },
    {
      label: "an empty body",
      name: "no-body",
      payload: { description: "Reviews code.", body: "" },
      code: "body_required",
      field: "body",
    },
    {
      label: "an empty license",
      name: "bad-license",
      payload: { description: "Reviews code.", body: "Body.\n", license: "" },
      code: "license_invalid",
      field: "license",
    },
    {
      label: "a compatibility note that is not a string",
      name: "bad-compatibility-type",
      payload: { description: "Reviews code.", body: "Body.\n", compatibility: 42 },
      code: "compatibility_invalid",
      field: "compatibility",
    },
    {
      label: "a compatibility note over 500 characters",
      name: "bad-compatibility",
      payload: { description: "Reviews code.", body: "Body.\n", compatibility: "c".repeat(501) },
      code: "compatibility_too_long",
      field: "compatibility",
    },
    {
      label: "metadata with a non-string value",
      name: "bad-metadata",
      payload: { description: "Reviews code.", body: "Body.\n", metadata: { version: 1 } },
      code: "metadata_invalid",
      field: "metadata",
    },
    {
      label: "allowed-tools that is not a string",
      name: "bad-allowed-tools",
      payload: { description: "Reviews code.", body: "Body.\n", allowed_tools: ["Read"] },
      code: "allowed_tools_invalid",
      field: "allowed_tools",
    },
    {
      // The scheme check is what keeps a `javascript:` URL out of a field the
      // interface renders as a link.
      label: "a source that is not an absolute http(s) URL",
      name: "bad-source-scheme",
      payload: { description: "Reviews code.", body: "Body.\n", source: "javascript:alert(1)" },
      code: "source_invalid",
      field: "source",
    },
    {
      // Nobody may *declare* the reverse-DNS form: that case is what omitting
      // `source` means, and the Registry fills it in itself (ADR-0041).
      label: "a source that is a reverse-DNS domain rather than a URL",
      name: "bad-source-domain",
      payload: { description: "Reviews code.", body: "Body.\n", source: "com.quicko.skills" },
      code: "source_invalid",
      field: "source",
    },
  ];

  for (const { label, name, payload, code, field } of rejections) {
    it(`rejects ${label}, naming the rule that failed`, async () => {
      const res = await publish(context, writer, name, payload);
      expect(res.status).toBe(400);
      const body = (await res.json()) as ApiError;
      expect(body.error.code).toBe(code);
      expect(body.error.field).toBe(field);

      const rows = await context.db.selectFrom("resources").selectAll().where("name", "=", name).execute();
      expect(rows.length).toBe(0);
    });
  }

  it("rejects publishing an unregistered kind, naming the field rather than 404ing", async () => {
    const res = await context.app.request("/api/resources/mcp-server/unregistered-kind-attempt", {
      method: "PUT",
      headers: { cookie: writer.cookie, "content-type": "application/json" },
      body: JSON.stringify({ description: "Reviews code.", body: "Body.\n" }),
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as ApiError;
    expect(body.error.code).toBe("validation_failed");
    expect(body.error.field).toBe("kind");
  });

  it("reads a Skill by id, returning its description, body, publisher, and published-at", async () => {
    const published = await publish(context, writer, "readable-skill", {
      description: "Readable.",
      body: "# Readable\n",
    });
    const { skill: publishedSkill } = (await published.json()) as ApiPublished;

    const res = await context.app.request(`/api/resources/${publishedSkill.id}`, {
      headers: { cookie: reader.cookie },
    });
    expect(res.status).toBe(200);

    const skill = (await res.json()) as ApiSkill;
    expect(skill.id).toBe(publishedSkill.id);
    expect(skill.name).toBe("readable-skill");
    expect(skill.description).toBe("Readable.");
    expect(skill.body).toBe("# Readable\n");
    expect(skill.published_by).toEqual({
      user_id: writer.id,
      email: writer.email,
      first_name: "Grace",
      last_name: "Hopper",
    });
    expect(Number.isNaN(new Date(skill.published_at).getTime())).toBe(false);
  });

  it("leaves license, compatibility, metadata, and allowed-tools null, and tags empty, when a publish never sets them", async () => {
    const published = await publish(context, writer, "bare-skill", { description: "No extras.", body: "Body.\n" });
    const { skill: publishedSkill } = (await published.json()) as ApiPublished;

    const res = await context.app.request(`/api/resources/${publishedSkill.id}`, { headers: { cookie: reader.cookie } });
    const skill = (await res.json()) as ApiSkill;
    expect(skill.license).toBeNull();
    expect(skill.compatibility).toBeNull();
    expect(skill.metadata).toBeNull();
    expect(skill.allowed_tools).toBeNull();
    expect(skill.tags).toEqual([]);
  });

  it("round-trips license, compatibility, metadata, and allowed-tools when a publish sets all four", async () => {
    const published = await publish(context, writer, "full-frontmatter-skill", {
      description: "Has every optional field.",
      body: "Body.\n",
      license: "Apache-2.0",
      compatibility: "Requires git and jq.",
      metadata: { author: "quicko", version: "1.0" },
      allowed_tools: "Bash(git:*) Read",
    });
    const { skill: publishedSkill } = (await published.json()) as ApiPublished;

    const res = await context.app.request(`/api/resources/${publishedSkill.id}`, { headers: { cookie: reader.cookie } });
    const skill = (await res.json()) as ApiSkill;
    expect(skill.license).toBe("Apache-2.0");
    expect(skill.compatibility).toBe("Requires git and jq.");
    expect(skill.metadata).toEqual({ author: "quicko", version: "1.0" });
    expect(skill.allowed_tools).toBe("Bash(git:*) Read");

    const [row] = await context.db.selectFrom("resources").selectAll().where("name", "=", "full-frontmatter-skill").execute();
    const payload = row?.payload as { license: string | null; metadata: Record<string, string> | null } | undefined;
    expect(payload?.license).toBe("Apache-2.0");
    expect(payload?.metadata).toEqual({ author: "quicko", version: "1.0" });
  });

  it("clears an optional field on republish when the new payload no longer sets it", async () => {
    await publish(context, writer, "shrinking-skill", {
      description: "Had a license once.",
      body: "Body.\n",
      license: "MIT",
    });

    const second = await publish(context, writer, "shrinking-skill", {
      description: "Lost its license.",
      body: "Body.\n",
    });
    const { skill: publishedSkill } = (await second.json()) as ApiPublished;

    const res = await context.app.request(`/api/resources/${publishedSkill.id}`, { headers: { cookie: reader.cookie } });
    expect(((await res.json()) as ApiSkill).license).toBeNull();
  });

  it("leaves tags untouched when republishing, since no publish path ever writes them", async () => {
    const published = await publish(context, writer, "tagged-skill", { description: "Has tags already.", body: "Body.\n" });
    const { skill: publishedSkill } = (await published.json()) as ApiPublished;

    await context.app.request(`/api/resources/${publishedSkill.id}/tags`, {
      method: "PUT",
      headers: { cookie: writer.cookie, "content-type": "application/json" },
      body: JSON.stringify({ tags: ["testing", "example"] }),
    });

    const republished = await publish(context, admin, "tagged-skill", {
      description: "Republished by someone else.",
      body: "New body.\n",
    });
    const { skill: republishedSkill } = (await republished.json()) as ApiPublished;

    const res = await context.app.request(`/api/resources/${republishedSkill.id}`, { headers: { cookie: reader.cookie } });
    const skill = (await res.json()) as ApiSkill;
    expect(skill.description).toBe("Republished by someone else.");
    expect(skill.tags.map((tag) => tag.name).sort()).toEqual(["example", "testing"]);
  });

  it("returns 404 for a Skill that does not exist", async () => {
    const missing = await context.app.request(`/api/resources/${crypto.randomUUID()}`, {
      headers: { cookie: reader.cookie },
    });
    expect(missing.status).toBe(404);
  });

  it("returns 404 for a malformed id", async () => {
    const res = await context.app.request("/api/resources/not-a-uuid", { headers: { cookie: reader.cookie } });
    expect(res.status).toBe(404);
  });

  it("reads a Skill by its exact name, not through search", async () => {
    const published = await publish(context, writer, "by-name-skill", {
      description: "Reachable by exact name.",
      body: "# By name\n",
    });
    const { skill: publishedSkill } = (await published.json()) as ApiPublished;

    const res = await context.app.request("/api/resources/skill/by-name/by-name-skill", {
      headers: { cookie: reader.cookie },
    });
    expect(res.status).toBe(200);

    const skill = (await res.json()) as ApiSkill;
    expect(skill.id).toBe(publishedSkill.id);
    expect(skill.name).toBe("by-name-skill");
    expect(skill.body).toBe("# By name\n");
  });

  it("finds a Skill by name even when its name is an English stopword — a case full-text search cannot match", async () => {
    await publish(context, writer, "in", { description: "A one-word, stopword-only name.", body: "Body.\n" });

    const res = await context.app.request("/api/resources/skill/by-name/in", { headers: { cookie: reader.cookie } });
    expect(res.status).toBe(200);
    expect(((await res.json()) as ApiSkill).name).toBe("in");
  });

  it("returns 404 for a name that does not exist", async () => {
    const missing = await context.app.request("/api/resources/skill/by-name/no-such-skill", {
      headers: { cookie: reader.cookie },
    });
    expect(missing.status).toBe(404);
  });

  it("keeps attribution after the publishing User is removed", async () => {
    const departing = await createUserAndLogIn(context, {
      first_name: "Katherine",
      last_name: "Johnson",
      email: "katherine@example.com",
      password: PASSWORD,
      role: "writer",
    });
    const published = await publish(context, departing, "orphaned-skill", {
      description: "Published by someone since removed.",
      body: "Body.\n",
    });
    const { skill: publishedSkill } = (await published.json()) as ApiPublished;

    await context.db.deleteFrom("users").where("id", "=", departing.id).execute();

    const res = await context.app.request(`/api/resources/${publishedSkill.id}`, {
      headers: { cookie: reader.cookie },
    });
    const skill = (await res.json()) as ApiSkill;
    expect(skill.published_by).toEqual({
      user_id: null,
      email: "katherine@example.com",
      first_name: null,
      last_name: null,
    });
  });
});

describe("Listing Skills (ticket 03)", () => {
  let container: StartedPostgreSqlContainer;
  let context: TestContext;
  let reader: Session;

  beforeAll(async () => {
    const started = await startTestContext();
    container = started.container;
    context = started.context;

    await context.app.request("/api/setup", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        first_name: "Ada",
        last_name: "Lovelace",
        email: "ada@example.com",
        password: PASSWORD,
      }),
    });
    reader = await createUserAndLogIn(context, {
      first_name: "Margaret",
      last_name: "Hamilton",
      email: "margaret@example.com",
      password: PASSWORD,
      role: "reader",
    });

    // 51 Skills, one default page and one over, all with equal (zero)
    // installs — every ordering assertion below pins sort_by=updated_at
    // explicitly instead of relying on the installs-first default, so ties
    // don't make the test's own expectations flaky.
    const base = Date.UTC(2026, 0, 1);
    await context.db.insertInto("resources").values(
      Array.from({ length: 51 }, (_, index) => ({
        kind: "skill",
        namespace: TEST_NAMESPACE,
        name: `skill-${String(index).padStart(3, "0")}`,
        description: `Skill number ${index}.`,
        body: "Body.\n",
        payload: BLANK_SKILL_PAYLOAD,
        published_by: null,
        published_by_email: "ada@example.com",
        published_by_name: "Ada Lovelace",
        published_at: new Date(base + index * 60_000),
        updated_at: new Date(base + index * 60_000),
      })),
    ).execute();
  }, 60_000);

  afterAll(async () => {
    await stopTestContext(context, container);
  });

  it("defaults to page_size 10, sorted by installs descending", async () => {
    const res = await context.app.request("/api/resources", { headers: { cookie: reader.cookie } });
    expect(res.status).toBe(200);

    const page = (await res.json()) as ApiPage;
    expect(page.page).toBe(1);
    expect(page.page_size).toBe(10);
    expect(page.total).toBe(51);
    expect(page.items.length).toBe(10);
  });

  it("sorts by updated_at, most recent first by default order within that sort", async () => {
    const res = await context.app.request("/api/resources?sort_by=updated_at&page_size=100", {
      headers: { cookie: reader.cookie },
    });
    const page = (await res.json()) as ApiPage;
    expect(page.items[0]?.name).toBe("skill-050");
    expect(page.items[50]?.name).toBe("skill-000");
  });

  it("sorts ascending when sort_order=asc", async () => {
    const res = await context.app.request("/api/resources?sort_by=updated_at&sort_order=asc&page_size=100", {
      headers: { cookie: reader.cookie },
    });
    const page = (await res.json()) as ApiPage;
    expect(page.items[0]?.name).toBe("skill-000");
    expect(page.items[50]?.name).toBe("skill-050");
  });

  it("serves the rest on the next page", async () => {
    const res = await context.app.request("/api/resources?sort_by=updated_at&page=6", {
      headers: { cookie: reader.cookie },
    });
    const page = (await res.json()) as ApiPage;
    expect(page.page).toBe(6);
    expect(page.items.length).toBe(1);
    expect(page.items[0]?.name).toBe("skill-000");
  });

  it("treats a page beyond the end as empty rather than an error", async () => {
    const res = await context.app.request("/api/resources?page=99", { headers: { cookie: reader.cookie } });
    expect(res.status).toBe(200);
    expect(((await res.json()) as ApiPage).items).toEqual([]);
  });

  it("accepts a client-supplied page_size and clamps it to [1, 100] rather than rejecting it", async () => {
    const tooSmall = await context.app.request("/api/resources?page_size=0", { headers: { cookie: reader.cookie } });
    expect(((await tooSmall.json()) as ApiPage).page_size).toBe(1);

    const tooLarge = await context.app.request("/api/resources?page_size=1000", { headers: { cookie: reader.cookie } });
    expect(((await tooLarge.json()) as ApiPage).page_size).toBe(100);

    const withinBounds = await context.app.request("/api/resources?page_size=25", { headers: { cookie: reader.cookie } });
    const page = (await withinBounds.json()) as ApiPage;
    expect(page.page_size).toBe(25);
    expect(page.items.length).toBe(25);
  });

  it("rejects an invalid sort_by or sort_order, naming the field that failed", async () => {
    const badSortBy = await context.app.request("/api/resources?sort_by=name", { headers: { cookie: reader.cookie } });
    expect(badSortBy.status).toBe(400);
    expect(((await badSortBy.json()) as ApiError).error.field).toBe("sort_by");

    const badSortOrder = await context.app.request("/api/resources?sort_order=up", { headers: { cookie: reader.cookie } });
    expect(badSortOrder.status).toBe(400);
    expect(((await badSortOrder.json()) as ApiError).error.field).toBe("sort_order");
  });
});

describe("Reading the Skill directory's hero stats (GET /resources/stats)", () => {
  let container: StartedPostgreSqlContainer;
  let context: TestContext;
  let reader: Session;

  beforeAll(async () => {
    const started = await startTestContext();
    container = started.container;
    context = started.context;

    await context.app.request("/api/setup", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        first_name: "Ada",
        last_name: "Lovelace",
        email: "ada@example.com",
        password: PASSWORD,
      }),
    });
    reader = await createUserAndLogIn(context, {
      first_name: "Margaret",
      last_name: "Hamilton",
      email: "margaret@example.com",
      password: PASSWORD,
      role: "reader",
    });
  }, 60_000);

  afterAll(async () => {
    await stopTestContext(context, container);
  });

  it("counts Skills, distinct Publishers by their email snapshot, and total Installs", async () => {
    const [one] = await context.db
      .insertInto("resources")
      .values({
        kind: "skill",
        namespace: TEST_NAMESPACE,
        name: "stats-skill-one",
        description: "First.",
        body: "Body.\n",
        payload: BLANK_SKILL_PAYLOAD,
        published_by: null,
        published_by_email: "grace@example.com",
        published_by_name: "Grace Hopper",
      })
      .returningAll()
      .execute();
    const [two] = await context.db
      .insertInto("resources")
      .values({
        kind: "skill",
        namespace: TEST_NAMESPACE,
        name: "stats-skill-two",
        description: "Second, same Publisher as the first.",
        body: "Body.\n",
        payload: BLANK_SKILL_PAYLOAD,
        published_by: null,
        published_by_email: "grace@example.com",
        published_by_name: "Grace Hopper",
      })
      .returningAll()
      .execute();
    if (!one || !two) throw new Error("Insert did not return the created Skills.");

    await context.db
      .insertInto("resource_install_events")
      .values([
        { resource_id: one.id, source: "web" },
        { resource_id: one.id, source: "cli" },
        { resource_id: two.id, source: "web" },
      ]).execute();
    await refreshInstallCounts(context);

    const res = await context.app.request("/api/resources/stats", { headers: { cookie: reader.cookie } });
    expect(res.status).toBe(200);
    const stats = (await res.json()) as { skills: number; publishers: number; installs: number };
    expect(stats.skills).toBe(2);
    expect(stats.publishers).toBe(1);
    expect(stats.installs).toBe(3);
  });

  it("counts only Resources of the Kind that `?kind=` names", async () => {
    const before = (await (await context.app.request("/api/resources/stats?kind=mcp", { headers: { cookie: reader.cookie } })).json()) as {
      skills: number;
    };
    await context.db
      .insertInto("resources")
      .values({
        kind: "mcp",
        namespace: TEST_NAMESPACE,
        name: "io.example/stats-mcp",
        description: "An MCP server.",
        body: null,
        payload: { kind: "mcp", remotes: [{ transport_type: "http", url: "https://mcp.example.com" }] },
        published_by: null,
        published_by_email: "linus@example.com",
        published_by_name: "Linus",
      })
      .execute();

    const mcp = (await (await context.app.request("/api/resources/stats?kind=mcp", { headers: { cookie: reader.cookie } })).json()) as {
      skills: number;
      publishers: number;
    };
    const skills = (await (await context.app.request("/api/resources/stats?kind=skill", { headers: { cookie: reader.cookie } })).json()) as {
      skills: number;
    };
    const all = (await (await context.app.request("/api/resources/stats", { headers: { cookie: reader.cookie } })).json()) as { skills: number };
    expect(mcp.skills).toBe(before.skills + 1);
    expect(all.skills).toBe(skills.skills + mcp.skills);
  });
});

/**
 * Seam 1 again: `tag_id` is repeatable and any-match, and rides the same
 * `/skills` route the unfiltered list and search do (ticket 23).
 */
describe("Filtering the Skill list by Tag (ticket 23)", () => {
  let container: StartedPostgreSqlContainer;
  let context: TestContext;
  let writer: Session;
  let reader: Session;

  beforeAll(async () => {
    const started = await startTestContext();
    container = started.container;
    context = started.context;

    await context.app.request("/api/setup", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ first_name: "Ada", last_name: "Lovelace", email: "ada@example.com", password: PASSWORD }),
    });
    writer = await createUserAndLogIn(context, {
      first_name: "Grace",
      last_name: "Hopper",
      email: "grace@example.com",
      password: PASSWORD,
      role: "writer",
    });
    reader = await createUserAndLogIn(context, {
      first_name: "Margaret",
      last_name: "Hamilton",
      email: "margaret@example.com",
      password: PASSWORD,
      role: "reader",
    });
  }, 60_000);

  afterAll(async () => {
    await stopTestContext(context, container);
  });

  async function tag(id: string, tags: string[]): Promise<void> {
    await context.app.request(`/api/resources/${id}/tags`, {
      method: "PUT",
      headers: { cookie: writer.cookie, "content-type": "application/json" },
      body: JSON.stringify({ tags }),
    });
  }

  async function listByTags(...tagIds: string[]): Promise<ApiPage> {
    const params = new URLSearchParams();
    for (const id of tagIds) params.append("tag_id", id);
    const res = await context.app.request(`/api/resources?${params.toString()}`, { headers: { cookie: reader.cookie } });
    expect(res.status).toBe(200);
    return (await res.json()) as ApiPage;
  }

  async function tagIdOf(skillId: string, name: string): Promise<string> {
    const res = await context.app.request(`/api/resources/${skillId}`, { headers: { cookie: reader.cookie } });
    const skill = (await res.json()) as ApiSkill & { tags: ApiTag[] };
    const found = skill.tags.find((t) => t.name === name);
    if (!found) throw new Error(`Expected Tag "${name}" on Skill ${skillId}.`);
    return found.id;
  }

  it("narrows to Skills carrying the given Tag", async () => {
    const python = await publish(context, writer, "python-linter", { description: "Lints Python.", body: "Body.\n" });
    const rust = await publish(context, writer, "rust-formatter", { description: "Formats Rust.", body: "Body.\n" });
    await publish(context, writer, "untagged-skill", { description: "No Tags.", body: "Body.\n" });
    const { skill: pythonSkill } = (await python.json()) as ApiPublished;
    const { skill: rustSkill } = (await rust.json()) as ApiPublished;

    await tag(pythonSkill.id, ["linter", "python"]);
    await tag(rustSkill.id, ["formatter", "rust"]);

    const pythonTagId = await tagIdOf(pythonSkill.id, "python");
    const filtered = await listByTags(pythonTagId);
    expect(filtered.items.map((item) => item.name)).toEqual(["python-linter"]);
  });

  it("matches a Skill carrying any one of several selected Tags, not all of them", async () => {
    const backend = await publish(context, writer, "backend-skill", { description: "Backend.", body: "Body.\n" });
    const frontend = await publish(context, writer, "frontend-skill", { description: "Frontend.", body: "Body.\n" });
    await publish(context, writer, "neither-skill", { description: "Neither.", body: "Body.\n" });
    const { skill: backendSkill } = (await backend.json()) as ApiPublished;
    const { skill: frontendSkill } = (await frontend.json()) as ApiPublished;

    await tag(backendSkill.id, ["backend"]);
    await tag(frontendSkill.id, ["frontend"]);

    const backendTagId = await tagIdOf(backendSkill.id, "backend");
    const frontendTagId = await tagIdOf(frontendSkill.id, "frontend");

    const page = await listByTags(backendTagId, frontendTagId);
    expect(page.items.map((item) => item.name).sort()).toEqual(["backend-skill", "frontend-skill"]);
  });

  it("returns every Skill when no tag_id is given", async () => {
    const page = await listByTags();
    expect(page.total).toBeGreaterThanOrEqual(5);
  });
});

/**
 * Seam 1 again: full-text search rides the same `/skills` route as the
 * unfiltered list, so what's under test is the `q` parameter's behaviour —
 * plain phrases, quoted phrases, exclusions, pagination, the empty-query
 * fallback, and the term's last word being prefix-matched for type-ahead
 * (docs/adr/0004-postgres-over-sqlite.md) — plus the limitation that remains
 * once a word is finished and prefix-matching moves on to the next one:
 * stemming still isn't substring matching, so an earlier, already-typed word
 * has to be whole to match.
 */
describe("Searching Skills (ticket 10)", () => {
  let container: StartedPostgreSqlContainer;
  let context: TestContext;
  let reader: Session;

  beforeAll(async () => {
    const started = await startTestContext();
    container = started.container;
    context = started.context;

    await context.app.request("/api/setup", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        first_name: "Ada",
        last_name: "Lovelace",
        email: "ada@example.com",
        password: PASSWORD,
      }),
    });
    reader = await createUserAndLogIn(context, {
      first_name: "Margaret",
      last_name: "Hamilton",
      email: "margaret@example.com",
      password: PASSWORD,
      role: "reader",
    });

    // 51 near-identical "widget" Skills prove search paginates the same way
    // the unfiltered list does; four distinct Skills carry the vocabulary the
    // other tests search for, so neither set interferes with the other. All
    // share one publisher except "solo-effort", searched for by publisher
    // name alone (ticket 23).
    const base = Date.UTC(2026, 1, 1);
    await context.db.insertInto("resources").values([
      ...Array.from({ length: 51 }, (_, index) => ({
        kind: "skill",
        namespace: TEST_NAMESPACE,
        name: `widget-${String(index).padStart(3, "0")}`,
        description: "A generic widget Skill for demoing pagination.",
        body: "Body.\n",
        payload: BLANK_SKILL_PAYLOAD,
        published_by: null,
        published_by_email: "ada@example.com",
        published_by_name: "Ada Lovelace",
        published_at: new Date(base + index * 60_000),
        updated_at: new Date(base + index * 60_000),
      })),
      {
        kind: "skill",
        namespace: TEST_NAMESPACE,
        name: "postgresql-migrations",
        description: "Runs schema migrations against a Postgresql database.",
        body: "Body.\n",
        payload: BLANK_SKILL_PAYLOAD,
        published_by: null,
        published_by_email: "ada@example.com",
        published_by_name: "Ada Lovelace",
        published_at: new Date(base + 51 * 60_000),
        updated_at: new Date(base + 51 * 60_000),
      },
      {
        kind: "skill",
        namespace: TEST_NAMESPACE,
        name: "code-review-bot",
        description: "Comments on pull requests during code review.",
        body: "Body.\n",
        payload: BLANK_SKILL_PAYLOAD,
        published_by: null,
        published_by_email: "ada@example.com",
        published_by_name: "Ada Lovelace",
        published_at: new Date(base + 52 * 60_000),
        updated_at: new Date(base + 52 * 60_000),
      },
      {
        kind: "skill",
        namespace: TEST_NAMESPACE,
        name: "quality-metrics-tracker",
        description: "Tracks code quality and review turnaround over time.",
        body: "Body.\n",
        payload: BLANK_SKILL_PAYLOAD,
        published_by: null,
        published_by_email: "ada@example.com",
        published_by_name: "Ada Lovelace",
        published_at: new Date(base + 53 * 60_000),
        updated_at: new Date(base + 53 * 60_000),
      },
      {
        kind: "skill",
        namespace: TEST_NAMESPACE,
        name: "changelog-writer",
        description: "Drafts a changelog entry from recent commits.",
        body: "Body.\n",
        payload: BLANK_SKILL_PAYLOAD,
        published_by: null,
        published_by_email: "ada@example.com",
        published_by_name: "Ada Lovelace",
        published_at: new Date(base + 54 * 60_000),
        updated_at: new Date(base + 54 * 60_000),
      },
      {
        kind: "skill",
        namespace: TEST_NAMESPACE,
        name: "async-await",
        description: "A minimal concurrency helper.",
        body: "Body.\n",
        payload: BLANK_SKILL_PAYLOAD,
        published_by: null,
        published_by_email: "ada@example.com",
        published_by_name: "Ada Lovelace",
        published_at: new Date(base + 55 * 60_000),
        updated_at: new Date(base + 55 * 60_000),
      },
      {
        kind: "skill",
        namespace: TEST_NAMESPACE,
        name: "async-await-helper",
        description: "Handles retries for workflows that need to pause on network calls.",
        body: "Body.\n",
        payload: BLANK_SKILL_PAYLOAD,
        published_by: null,
        published_by_email: "ada@example.com",
        published_by_name: "Ada Lovelace",
        published_at: new Date(base + 56 * 60_000),
        updated_at: new Date(base + 56 * 60_000),
      },
      {
        kind: "skill",
        namespace: TEST_NAMESPACE,
        name: "solo-effort",
        description: "Nothing in this description names its own author.",
        body: "Body.\n",
        payload: BLANK_SKILL_PAYLOAD,
        published_by: null,
        published_by_email: "priya@example.com",
        published_by_name: "Priya Nair",
        published_at: new Date(base + 57 * 60_000),
        updated_at: new Date(base + 57 * 60_000),
      },
    ]).execute();
  }, 60_000);

  afterAll(async () => {
    await stopTestContext(context, container);
  });

  // Every seeded Skill has 0 installs — pinning sort_by=updated_at (instead
  // of the installs-first default) is what makes these order assertions
  // meaningful rather than an artifact of the tie-break.
  async function search(q: string, extraParams: Record<string, string> = {}): Promise<ApiPage> {
    const params = new URLSearchParams({ q, sort_by: "updated_at", sort_order: "desc", ...extraParams });
    const res = await context.app.request(`/api/resources?${params.toString()}`, {
      headers: { cookie: reader.cookie },
    });
    expect(res.status).toBe(200);
    return (await res.json()) as ApiPage;
  }

  it("matches a plain phrase against name or description", async () => {
    const page = await search("changelog");
    expect(page.items.map((s) => s.name)).toEqual(["changelog-writer"]);
  });

  it("matches a still-partial last word, so results appear before it's fully typed", async () => {
    const page = await search("chang");
    expect(page.items.map((s) => s.name)).toEqual(["changelog-writer"]);
  });

  it("prefix-matches only the last word of a multi-word term, treating earlier ones as finished", async () => {
    // Both Skills carry "code" and a word starting with "revi": "code review"
    // itself, and "quality-metrics-tracker"'s description ("Tracks code
    // quality and review turnaround over time.").
    const page = await search("code revi");
    expect(page.items.map((s) => s.name)).toEqual(["quality-metrics-tracker", "code-review-bot"]);
  });

  it("matches a quoted phrase only where the words are adjacent", async () => {
    const page = await search('"code review"');
    expect(page.items.map((s) => s.name)).toEqual(["code-review-bot"]);
  });

  it("excludes results carrying a `-excluded` term", async () => {
    const page = await search("review -bot");
    expect(page.items.map((s) => s.name)).toEqual(["quality-metrics-tracker"]);
  });

  it("returns the ordinary most-recent-first list for an empty search", async () => {
    const page = await search("");
    expect(page.page).toBe(1);
    expect(page.total).toBe(58);
    expect(page.items.length).toBe(10);
    expect(page.items[0]?.name).toBe("solo-effort");
  });

  it("paginates search results the same way the unfiltered list is", async () => {
    const page1 = await search("widget", { page_size: "50" });
    expect(page1.page).toBe(1);
    expect(page1.page_size).toBe(50);
    expect(page1.total).toBe(51);
    expect(page1.items.length).toBe(50);
    expect(page1.items[0]?.name).toBe("widget-050");

    const page2 = await search("widget", { page_size: "50", page: "2" });
    expect(page2.page).toBe(2);
    expect(page2.items.length).toBe(1);
    expect(page2.items[0]?.name).toBe("widget-000");
  });

  it("matches a search term against only a Skill's publisher (ticket 23)", async () => {
    const page = await search("priya");
    expect(page.items.map((s) => s.name)).toEqual(["solo-effort"]);
    expect(page.items[0]?.published_by_name).toBe("Priya Nair");
  });

  it("prefix-matches the term's last word, so a partial word finds it before it's fully typed", async () => {
    // "postgres" is a prefix of "postgresql", not a whole word by itself —
    // exact stemming alone would miss it, but the last token is
    // prefix-matched, so it's found while still mid-word.
    const page = await search("postgres");
    expect(page.items.map((s) => s.name)).toEqual(["postgresql-migrations"]);
  });

  it("prefix-matching the last word also broadens an already-whole word to what it's a prefix of", async () => {
    // "async-await" decomposes into "async" and "await", each prefix-matched
    // — so it now also finds "async-await-helper", which contains both as a
    // prefix, alongside the exact "async-await" it used to match alone.
    const page = await search("async-await");
    expect(page.items.map((s) => s.name)).toEqual(["async-await-helper", "async-await"]);
  });

  it("reads a Skill by id without going through search", async () => {
    const [row] = await context.db.selectFrom("resources").select("id").where("name", "=", "postgresql-migrations").execute();
    if (!row) throw new Error("Seed Skill was not inserted.");

    const res = await context.app.request(`/api/resources/${row.id}`, { headers: { cookie: reader.cookie } });
    expect(res.status).toBe(200);
    expect(((await res.json()) as ApiSkill).name).toBe("postgresql-migrations");
  });
});

describe("Ranking search results by relevance", () => {
  let container: StartedPostgreSqlContainer;
  let context: TestContext;
  let reader: Session;

  // One term, planted in a different field of each Skill, with `updated_at`
  // running the opposite way to the weighting. Ordering by date alone gives
  // the exact reverse of the expected answer, so these assertions cannot
  // pass by accident on the old behaviour.
  const TERM = "orchestration";
  const base = Date.UTC(2026, 3, 1);

  beforeAll(async () => {
    const started = await startTestContext();
    container = started.container;
    context = started.context;

    await context.db.insertInto("resources").values([
      {
        kind: "skill",
        namespace: TEST_NAMESPACE,
        name: "orchestration-toolkit",
        description: "Coordinates long-running jobs.",
        body: "Body.\n",
        payload: BLANK_SKILL_PAYLOAD,
        published_by: null,
        published_by_email: "ada@example.com",
        published_by_name: "Ada Lovelace",
        published_at: new Date(base),
        updated_at: new Date(base),
      },
      {
        kind: "skill",
        namespace: TEST_NAMESPACE,
        name: "pipeline-runner",
        description: "Handles orchestration across a build pipeline.",
        body: "Body.\n",
        payload: BLANK_SKILL_PAYLOAD,
        published_by: null,
        published_by_email: "ada@example.com",
        published_by_name: "Ada Lovelace",
        published_at: new Date(base + 60_000),
        updated_at: new Date(base + 60_000),
      },
      {
        kind: "skill",
        namespace: TEST_NAMESPACE,
        name: "deploy-helper",
        description: "Ships a build to an environment.",
        body: "## Notes\n\nStep four hands off to the orchestration layer.\n",
        payload: BLANK_SKILL_PAYLOAD,
        published_by: null,
        published_by_email: "ada@example.com",
        published_by_name: "Ada Lovelace",
        published_at: new Date(base + 120_000),
        updated_at: new Date(base + 120_000),
      },
    ]).execute();
    reader = await createUserAndLogIn(context, {
      first_name: "Margaret",
      last_name: "Hamilton",
      email: "margaret@example.com",
      password: PASSWORD,
      role: "reader",
    });
  }, 60_000);

  afterAll(async () => {
    await stopTestContext(context, container);
  });

  async function search(params: Record<string, string>): Promise<ApiPage> {
    const res = await context.app.request(`/api/resources?${new URLSearchParams(params).toString()}`, { headers: { cookie: reader.cookie } });
    expect(res.status).toBe(200);
    return (await res.json()) as ApiPage;
  }

  // The gap this closes: a Skill used to be searchable only by how it was
  // summarised, never by what it actually says.
  it("finds a Skill on a term that appears only in its body", async () => {
    const page = await search({ q: TERM, sort_by: "updated_at" });
    expect(page.items.map((s) => s.name)).toContain("deploy-helper");
  });

  it("ranks a name match above a description match above a body match", async () => {
    const page = await search({ q: TERM });
    expect(page.items.map((s) => s.name)).toEqual([
      "orchestration-toolkit",
      "pipeline-runner",
      "deploy-helper",
    ]);
  });

  // Same three rows, same request but for the sort: proves the ordering
  // above comes from the ranking and not from the seed order.
  it("gives the reverse order when asked for updated_at instead", async () => {
    const page = await search({ q: TERM, sort_by: "updated_at" });
    expect(page.items.map((s) => s.name)).toEqual([
      "deploy-helper",
      "pipeline-runner",
      "orchestration-toolkit",
    ]);
  });

  it("ranks without being asked to, because a search term makes relevance the default", async () => {
    const withoutSort = await search({ q: TERM });
    const explicit = await search({ q: TERM, sort_by: "relevance" });
    expect(withoutSort.items.map((s) => s.name)).toEqual(explicit.items.map((s) => s.name));
  });
});

describe("Falling back to fuzzy matching (ADR-0040)", () => {
  let container: StartedPostgreSqlContainer;
  let context: TestContext;
  let reader: Session;

  const base = Date.UTC(2026, 4, 1);

  function seed(name: string, description: string, offsetMinutes: number) {
    return {
      kind: "skill",
      namespace: TEST_NAMESPACE,
      name,
      description,
      body: "Body.\n",
      payload: BLANK_SKILL_PAYLOAD,
      published_by: null,
      published_by_email: "ada@example.com",
      published_by_name: "Ada Lovelace",
      published_at: new Date(base + offsetMinutes * 60_000),
      updated_at: new Date(base + offsetMinutes * 60_000),
    };
  }

  beforeAll(async () => {
    const started = await startTestContext();
    container = started.container;
    context = started.context;

    await context.db.insertInto("resources").values([
      seed("building-angular-applications", "Builds Angular applications.", 0),
      seed("kubernetes-operator", "Writes a Kubernetes operator.", 1),
      seed("changelog-writer", "Drafts a changelog entry.", 2),
    ]).execute();
    reader = await createUserAndLogIn(context, {
      first_name: "Margaret",
      last_name: "Hamilton",
      email: "margaret@example.com",
      password: PASSWORD,
      role: "reader",
    });
  }, 60_000);

  afterAll(async () => {
    await stopTestContext(context, container);
  });

  async function search(params: Record<string, string>): Promise<ApiPage> {
    const res = await context.app.request(`/api/resources?${new URLSearchParams(params).toString()}`, { headers: { cookie: reader.cookie } });
    expect(res.status).toBe(200);
    return (await res.json()) as ApiPage;
  }

  // The case this exists for: one dropped letter used to return nothing,
  // because full-text search stems but does not forgive.
  it.each([
    ["a dropped letter", "angulr", "building-angular-applications"],
    ["a transposition", "kubernets", "kubernetes-operator"],
    ["a doubled letter", "changellog", "changelog-writer"],
  ])("finds the Skill despite %s", async (_case, typo, expected) => {
    const page = await search({ q: typo });
    expect(page.items.map((s) => s.name)).toContain(expected);
  });

  it("still finds nothing for a term that resembles nothing", async () => {
    expect(await search({ q: "zzzzqqqqxxxx" })).toMatchObject({ total: 0 });
  });

  // All-or-nothing: a term that matched exactly must keep its exact answer,
  // never padded with near-misses.
  it("does not widen a search that already matched", async () => {
    const page = await search({ q: "changelog" });
    expect(page.items.map((s) => s.name)).toEqual(["changelog-writer"]);
  });

  it("ranks fuzzy matches by how close they are", async () => {
    const page = await search({ q: "kubernets" });
    expect(page.items[0]?.name).toBe("kubernetes-operator");
  });

  // The fallback needs a term; an unfiltered listing must not run it.
  it("lists everything, not nothing, when there is no term at all", async () => {
    expect((await search({})).total).toBe(3);
  });

  it("honours an explicit sort over the fuzzy ranking", async () => {
    const page = await search({ q: "angulr", sort_by: "updated_at" });
    expect(page.items.map((s) => s.name)).toContain("building-angular-applications");
  });
});

describe("Searching by Kind: what each Kind's search matches", () => {
  let container: StartedPostgreSqlContainer;
  let context: TestContext;
  let reader: Session;

  function seed(kind: string, name: string, description: string, body: string) {
    const at = new Date(Date.UTC(2026, 5, 1));
    return {
      kind,
      namespace: TEST_NAMESPACE,
      name,
      description,
      body,
      payload: kind === "skill" ? BLANK_SKILL_PAYLOAD : { kind },
      published_by: null,
      published_by_email: "grace@example.com",
      published_by_name: "Grace Hopper",
      published_at: at,
      updated_at: at,
    };
  }

  beforeAll(async () => {
    const started = await startTestContext();
    container = started.container;
    context = started.context;

    await context.db.insertInto("resources").values([
      seed("mcp", "weather-server", "Forecasts for any city.", "Reads barometer pressure from a station."),
      seed("plugin", "review-suite", "Lints terraform modules.", "Covers kubernetes manifests."),
    ]).execute();
    reader = await createUserAndLogIn(context, {
      first_name: "Margaret",
      last_name: "Hamilton",
      email: "margaret@example.com",
      password: PASSWORD,
      role: "reader",
    });
  }, 60_000);

  afterAll(async () => {
    await stopTestContext(context, container);
  });

  async function names(params: Record<string, string>): Promise<string[]> {
    const res = await context.app.request(`/api/resources?${new URLSearchParams(params).toString()}`, { headers: { cookie: reader.cookie } });
    expect(res.status).toBe(200);
    return ((await res.json()) as ApiPage).items.map((item) => item.name);
  }

  it("matches an MCP Server on its name, description, and README", async () => {
    for (const q of ["weather", "forecasts", "barometer"]) {
      expect(await names({ q, kind: "mcp" })).toEqual(["weather-server"]);
    }
  });

  it("does not match an MCP Server on its publisher", async () => {
    expect(await names({ q: "hopper", kind: "mcp" })).toEqual([]);
  });

  it("matches a Plugin on its name only", async () => {
    expect(await names({ q: "review", kind: "plugin" })).toEqual(["review-suite"]);
    for (const q of ["terraform", "kubernetes", "hopper"]) {
      expect(await names({ q, kind: "plugin" })).toEqual([]);
    }
  });

  it("falls back to fuzzy matching on a Plugin's name, but not its description", async () => {
    expect(await names({ q: "reviw", kind: "plugin" })).toEqual(["review-suite"]);
    expect(await names({ q: "terrafom", kind: "plugin" })).toEqual([]);
  });
});

/**
 * Seam 1 again: the redirect target itself is a presigned URL from the fake
 * storage adapter, not something a request test asserts the shape of — what
 * is under test is who gets redirected at all, and what happens when the
 * Artifact behind the row was never written.
 */
describe("Downloading a Skill's Artifact (ticket 08)", () => {
  let container: StartedPostgreSqlContainer;
  let context: TestContext;
  let writer: Session;
  let reader: Session;

  beforeAll(async () => {
    const started = await startTestContext();
    container = started.container;
    context = started.context;

    await context.app.request("/api/setup", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        first_name: "Ada",
        last_name: "Lovelace",
        email: "ada@example.com",
        password: PASSWORD,
      }),
    });
    writer = await createUserAndLogIn(context, {
      first_name: "Grace",
      last_name: "Hopper",
      email: "grace@example.com",
      password: PASSWORD,
      role: "writer",
    });
    reader = await createUserAndLogIn(context, {
      first_name: "Margaret",
      last_name: "Hamilton",
      email: "margaret@example.com",
      password: PASSWORD,
      role: "reader",
    });
  }, 60_000);

  afterAll(async () => {
    await stopTestContext(context, container);
  });

  it("serves a zip it assembles from the Artifact's stored files, named after the Skill", async () => {
    const published = await publish(context, writer, "downloadable-skill", {
      description: "Has an Artifact.",
      body: "Body.\n",
      files: [
        { path: "SKILL.md", size: 6 },
        { path: "references/style.md", size: 5 },
      ],
    });
    const { skill: publishedSkill } = (await published.json()) as ApiPublished;
    await putArtifact(context, publishedSkill.id, { "SKILL.md": "Body.\n", "references/style.md": "Style" });

    const res = await context.app.request(`/api/resources/${publishedSkill.id}/artifact`, {
      headers: { cookie: reader.cookie },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/zip");
    // The storage prefix is the id, not the Skill's name — without a
    // Content-Disposition naming the download, a browser's save dialog would
    // default to `<uuid>.zip`.
    expect(res.headers.get("content-disposition")).toBe('attachment; filename="downloadable-skill.zip"');

    // The whole point of the new storage model is that the zip is derived,
    // not stored — so what matters is that it round-trips every file. Read
    // back through the shared extractor rather than a raw unzip, which also
    // asserts the archive is one `skillset install` accepts.
    const files = extractSkillFiles(new Uint8Array(await res.arrayBuffer()));
    expect(files.map((file) => file.path).sort()).toEqual(["SKILL.md", "references/style.md"]);
    const style = files.find((file) => file.path === "references/style.md");
    expect(new TextDecoder().decode(style?.bytes)).toBe("Style");
  });

  it("records exactly one Install per download", async () => {
    const published = await publish(context, writer, "counted-skill", {
      description: "Has an Artifact.",
      body: "Body.\n",
    });
    const { skill: publishedSkill } = (await published.json()) as ApiPublished;
    await putArtifact(context, publishedSkill.id, { "SKILL.md": "Body.\n" });

    for (let i = 0; i < 2; i++) {
      const res = await context.app.request(`/api/resources/${publishedSkill.id}/artifact`, {
        headers: { cookie: reader.cookie },
      });
      expect(res.status).toBe(200);
    }

    const events = await context.db
      .selectFrom("resource_install_events")
      .selectAll()
      .where("resource_id", "=", publishedSkill.id)
      .execute();
    expect(events.length).toBe(2);
  });

  it("records the Install's source from `?source=`, defaulting to 'web' when absent or unrecognised (ticket 48)", async () => {
    const published = await publish(context, writer, "sourced-skill", {
      description: "Has an Artifact.",
      body: "Body.\n",
    });
    const { skill: publishedSkill } = (await published.json()) as ApiPublished;
    await putArtifact(context, publishedSkill.id, { "SKILL.md": "Body.\n" });

    const cases: { query: string; expected: "web" | "cli" | "mcp" }[] = [
      { query: "", expected: "web" },
      { query: "?source=web", expected: "web" },
      { query: "?source=cli", expected: "cli" },
      { query: "?source=mcp", expected: "mcp" },
      { query: "?source=carrier-pigeon", expected: "web" },
    ];

    for (const { query } of cases) {
      const res = await context.app.request(`/api/resources/${publishedSkill.id}/artifact${query}`, {
        headers: { cookie: reader.cookie },
      });
      expect(res.status).toBe(200);
    }

    const events = await context.db
      .selectFrom("resource_install_events")
      .selectAll()
      .where("resource_id", "=", publishedSkill.id)
      // uuidv7 ids sort in insertion order, unlike `created_at`, which can
      // tie at this resolution for requests issued back-to-back.
      .orderBy("id", "asc")
      .execute();
    expect(events.map((event) => event.source)).toEqual(cases.map((c) => c.expected));
  });

  it("returns 404 for a Skill that does not exist", async () => {
    const res = await context.app.request(`/api/resources/${crypto.randomUUID()}/artifact`, {
      headers: { cookie: reader.cookie },
    });
    expect(res.status).toBe(404);
    const body = (await res.json()) as ApiError;
    expect(body.error.code).toBe("not_found");
  });

  it("fails comprehensibly when the Skill's row exists but its Artifact was never uploaded", async () => {
    const published = await publish(context, writer, "abandoned-skill", {
      description: "The upload after this never happened.",
      body: "Body.\n",
    });
    const { skill: publishedSkill } = (await published.json()) as ApiPublished;

    const res = await context.app.request(`/api/resources/${publishedSkill.id}/artifact`, {
      headers: { cookie: reader.cookie },
    });
    expect(res.status).toBe(404);
    const body = (await res.json()) as ApiError;
    expect(body.error.code).toBe("artifact_missing");
  });
});

/**
 * Seam 1 — browsing an Artifact file by file, which is what the interface's
 * preview is built on (ADR-0032). The listing is read back from storage
 * rather than from the manifest a publisher declared, so these seed storage
 * directly the way a presigned upload would.
 */
describe("Browsing an Artifact's files (ADR-0032)", () => {
  let container: StartedPostgreSqlContainer;
  let context: TestContext;
  let writer: Session;

  beforeAll(async () => {
    const started = await startTestContext();
    container = started.container;
    context = started.context;
    await context.app.request("/api/setup", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        first_name: "Ada",
        last_name: "Lovelace",
        email: "ada@example.com",
        password: PASSWORD,
      }),
    });
    writer = await createUserAndLogIn(context, {
      first_name: "Grace",
      last_name: "Hopper",
      email: "grace@example.com",
      password: PASSWORD,
      role: "writer",
    });
  }, 60_000);

  afterAll(async () => {
    await stopTestContext(context, container);
  });

  async function publishWithFiles(name: string, files: Record<string, string>): Promise<string> {
    const res = await publish(context, writer, name, {
      description: "Has an Artifact.",
      body: "Body.\n",
      files: Object.entries(files).map(([path, contents]) => ({ path, size: contents.length })),
    });
    if (res.status !== 200) throw new Error(`Publishing ${name} failed: ${res.status} ${await res.text()}`);
    const { skill } = (await res.json()) as ApiPublished;
    await putArtifact(context, skill.id, files);
    return skill.id;
  }

  it("lists every stored file with its size, SKILL.md first", async () => {
    const id = await publishWithFiles("listable-skill", {
      "SKILL.md": "Body.\n",
      "references/style.md": "Style",
      "scripts/run.sh": "echo hi",
    });

    const res = await context.app.request(`/api/resources/${id}/files`, { headers: { cookie: writer.cookie } });
    expect(res.status).toBe(200);

    const body = (await res.json()) as ApiManifest;
    expect(body.files).toEqual([
      { path: "SKILL.md", size: 6 },
      { path: "references/style.md", size: 5 },
      { path: "scripts/run.sh", size: 7 },
    ]);
  });

  it("lists what storage holds, not what the manifest claimed", async () => {
    // A publish whose upload only partly finished: the row and the declared
    // manifest name two files, storage holds one. The listing is the honest
    // one (ADR-0032).
    const res = await publish(context, writer, "half-uploaded-skill", {
      description: "Has an Artifact.",
      body: "Body.\n",
      files: [
        { path: "SKILL.md", size: 6 },
        { path: "references/style.md", size: 5 },
      ],
    });
    const { skill } = (await res.json()) as ApiPublished;
    await putArtifact(context, skill.id, { "SKILL.md": "Body.\n" });

    const listed = await context.app.request(`/api/resources/${skill.id}/files`, { headers: { cookie: writer.cookie } });
    const body = (await listed.json()) as ApiManifest;
    expect(body.files.map((file) => file.path)).toEqual(["SKILL.md"]);
  });

  it("404s the listing for a Skill whose Artifact was never uploaded", async () => {
    const res = await publish(context, writer, "unlisted-skill", { description: "No bytes.", body: "Body.\n" });
    const { skill } = (await res.json()) as ApiPublished;

    const listed = await context.app.request(`/api/resources/${skill.id}/files`, { headers: { cookie: writer.cookie } });
    expect(listed.status).toBe(404);
    expect(((await listed.json()) as ApiError).error.code).toBe("artifact_missing");
  });

  it("serves one file's bytes with a content type read off its path", async () => {
    const id = await publishWithFiles("readable-skill", {
      "SKILL.md": "Body.\n",
      "references/style.md": "# Style\n",
      "scripts/run.sh": "echo hi",
    });

    const markdown = await context.app.request(`/api/resources/${id}/files/references/style.md`, { headers: { cookie: writer.cookie } });
    expect(markdown.status).toBe(200);
    expect(markdown.headers.get("content-type")).toBe("text/markdown; charset=utf-8");
    expect(markdown.headers.get("x-content-type-options")).toBe("nosniff");
    expect(await markdown.text()).toBe("# Style\n");

    // The nested path is one file, not two path segments — the route has to
    // let the parameter swallow the slash.
    const script = await context.app.request(`/api/resources/${id}/files/scripts/run.sh`, { headers: { cookie: writer.cookie } });
    expect(script.status).toBe(200);
    expect(script.headers.get("content-type")).toBe("text/x-shellscript; charset=utf-8");
  });

  it("404s a path the Artifact does not hold", async () => {
    const id = await publishWithFiles("sparse-skill", { "SKILL.md": "Body.\n" });

    const res = await context.app.request(`/api/resources/${id}/files/references/missing.md`, { headers: { cookie: writer.cookie } });
    expect(res.status).toBe(404);
    expect(((await res.json()) as ApiError).error.code).toBe("not_found");
  });

  it("refuses a path that would read outside the Resource's own prefix", async () => {
    const id = await publishWithFiles("guarded-skill", { "SKILL.md": "Body.\n" });

    // Sent pre-encoded so the traversal survives the router and reaches the
    // service's own check rather than being normalised away in transit.
    const res = await context.app.request(`/api/resources/${id}/files/..%2F..%2Fresources`, { headers: { cookie: writer.cookie } });
    expect(res.status).toBe(400);
    expect(((await res.json()) as ApiError).error.code).toBe("entry_path_traversal");
  });

  it("republishing drops the files the new manifest no longer names", async () => {
    const id = await publishWithFiles("shrinking-skill", {
      "SKILL.md": "Body.\n",
      "references/gone.md": "Bye",
    });

    const republished = await publish(context, writer, "shrinking-skill", {
      description: "Fewer files now.",
      body: "Body.\n",
      files: [{ path: "SKILL.md", size: 6 }],
    });
    expect(republished.status).toBe(200);

    // Deleted when the upload URLs were issued, not after the upload — a
    // republish that drops a file must not leave it servable in between.
    const listed = await context.app.request(`/api/resources/${id}/files`, { headers: { cookie: writer.cookie } });
    const body = (await listed.json()) as ApiManifest;
    expect(body.files.map((file) => file.path)).toEqual(["SKILL.md"]);
    expect(await context.storage.exists(`resources/${id}/references/gone.md`)).toBe(false);
  });

  const badManifests: Array<{ name: string; label: string; files: unknown; code: string }> = [
    { name: "rejected-not-a-list", label: "not a list", files: { "SKILL.md": 6 }, code: "manifest_invalid" },
    { name: "rejected-no-size", label: "an entry with no size", files: [{ path: "SKILL.md" }], code: "manifest_invalid" },
    { name: "rejected-no-skill-md", label: "no SKILL.md", files: [{ path: "readme.md", size: 4 }], code: "skill_md_missing" },
    {
      name: "rejected-traversal",
      label: "a parent-directory segment",
      files: [
        { path: "SKILL.md", size: 6 },
        { path: "../escape.md", size: 4 },
      ],
      code: "entry_path_traversal",
    },
    {
      name: "rejected-absolute",
      label: "an absolute path",
      files: [
        { path: "SKILL.md", size: 6 },
        { path: "/etc/passwd", size: 4 },
      ],
      code: "entry_absolute_path",
    },
    {
      name: "rejected-duplicate",
      label: "the same path twice",
      files: [
        { path: "SKILL.md", size: 6 },
        { path: "SKILL.md", size: 7 },
      ],
      code: "entry_duplicate",
    },
  ];

  for (const { name, label, files, code } of badManifests) {
    it(`refuses a manifest with ${label}, without writing a row`, async () => {
      const res = await context.app.request(`/api/resources/skill/${name}`, {
        method: "PUT",
        headers: { cookie: writer.cookie, "content-type": "application/json" },
        body: JSON.stringify({ description: "A Skill.", body: "Body.\n", files }),
      });
      expect(res.status).toBe(400);
      expect(((await res.json()) as ApiError).error.code).toBe(code);

      // A failing manifest rejects the publish exactly like a failing
      // required field does (ADR-0009) — nothing about the Skill changes.
      const rows = await context.db.selectFrom("resources").selectAll().where("name", "=", name).execute();
      expect(rows.length).toBe(0);
    });
  }

  // ISSUE-1: `.xml` was served as `application/xml` with no policy at all, and
  // a browser runs `<script>` in an XHTML document — so a publisher's `x.xml`
  // ran on this Registry's own origin, against an unauthenticated read, with
  // a session cookie attached to every fetch it made. The allowlist that
  // caused it is gone: the policy is now sent for every extension, so a
  // script-capable type added to `MEDIA_TYPES` later cannot be forgotten here.
  const SANDBOX_CSP = "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; sandbox";

  it("sandboxes every Artifact file it serves, whatever the extension", async () => {
    const files = {
      "SKILL.md": "Body.\n",
      "payload.xml": '<html xmlns="http://www.w3.org/1999/xhtml"><script>alert(1)</script></html>',
      "payload.xhtml": "<html/>",
      "payload.xsl": "<xsl:stylesheet/>",
      "page.html": "<script>alert(1)</script>",
      "icon.svg": "<svg xmlns='http://www.w3.org/2000/svg'/>",
      "notes.txt": "plain",
      "bin/tool": "\u0000binary",
    };
    const id = await publishWithFiles("sandboxed-skill", files);

    for (const path of Object.keys(files)) {
      const res = await context.app.request(`/api/resources/${id}/files/${path}`, { headers: { cookie: writer.cookie } });
      expect(res.status).toBe(200);
      expect(res.headers.get("content-security-policy")).toBe(SANDBOX_CSP);
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    }
  });

  it("serves an XML document as text, so a browser reads it instead of running it", async () => {
    const id = await publishWithFiles("xml-skill", {
      "SKILL.md": "Body.\n",
      "payload.xml": "<html xmlns=\"http://www.w3.org/1999/xhtml\"/>",
    });

    const res = await context.app.request(`/api/resources/${id}/files/payload.xml`, { headers: { cookie: writer.cookie } });
    expect(res.headers.get("content-type")).toBe("text/plain; charset=utf-8");
  });

  it("exempts only PDF, which the browser's own sandboxed viewer renders", async () => {
    const id = await publishWithFiles("pdf-skill", { "SKILL.md": "Body.\n", "guide.pdf": "%PDF-1.4\n" });

    const res = await context.app.request(`/api/resources/${id}/files/guide.pdf`, { headers: { cookie: writer.cookie } });
    expect(res.headers.get("content-type")).toBe("application/pdf");
    expect(res.headers.get("content-security-policy")).toBeNull();
  });

  // ISSUE-5: a presigned PUT cannot be signed for a maximum length, so the
  // bytes that arrive can be larger than the manifest declared — and both
  // read paths are unauthenticated. Refusing from the size storage reports,
  // before anything is read, is what keeps that from becoming the API's
  // memory.
  it("refuses to serve a stored file larger than an Artifact may be, before reading it", async () => {
    const id = await publishWithFiles("oversized-skill", { "SKILL.md": "Body.\n" });
    await context.storage.put(
      `resources/${id}/huge.bin`,
      new Uint8Array(ARTIFACT_MAX_UNCOMPRESSED_BYTES + 1),
    );

    const res = await context.app.request(`/api/resources/${id}/files/huge.bin`, { headers: { cookie: writer.cookie } });
    expect(res.status).toBe(413);
    expect(((await res.json()) as ApiError).error.code).toBe("artifact_too_large");
  });

  it("refuses to assemble a zip from stored files larger than an Artifact may be", async () => {
    const id = await publishWithFiles("oversized-zip-skill", { "SKILL.md": "Body.\n" });
    await context.storage.put(
      `resources/${id}/huge.bin`,
      new Uint8Array(ARTIFACT_MAX_UNCOMPRESSED_BYTES + 1),
    );

    const res = await context.app.request(`/api/resources/${id}/artifact`, { headers: { cookie: writer.cookie } });
    expect(res.status).toBe(413);
    expect(((await res.json()) as ApiError).error.code).toBe("artifact_too_large");

    // Refused before a byte was read, so nothing counted as an Install.
    const events = await context.db
      .selectFrom("resource_install_events")
      .selectAll()
      .where("resource_id", "=", id)
      .execute();
    expect(events.length).toBe(0);
  });

  it("reads a file without recording an Install", async () => {
    const id = await publishWithFiles("previewed-skill", { "SKILL.md": "Body.\n" });

    await context.app.request(`/api/resources/${id}/files`, { headers: { cookie: writer.cookie } });
    await context.app.request(`/api/resources/${id}/files/SKILL.md`, { headers: { cookie: writer.cookie } });

    // Previewing is not obtaining (ADR-0028) — only the zip download counts.
    const events = await context.db
      .selectFrom("resource_install_events")
      .selectAll()
      .where("resource_id", "=", id)
      .execute();
    expect(events.length).toBe(0);
  });
});

/**
 * Seam 1 again: an Admin-only, irreversible action (spec, ticket 12).
 */
describe("Deleting a Skill (ticket 12)", () => {
  let container: StartedPostgreSqlContainer;
  let context: TestContext;
  let admin: Session;
  let writer: Session;
  let reader: Session;

  beforeAll(async () => {
    const started = await startTestContext();
    container = started.container;
    context = started.context;

    const signUp = await context.app.request("/api/setup", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        first_name: "Ada",
        last_name: "Lovelace",
        email: "ada@example.com",
        password: PASSWORD,
      }),
    });
    admin = { cookie: sessionCookie(signUp), email: "ada@example.com", id: ((await signUp.json()) as { id: string }).id };

    writer = await createUserAndLogIn(context, {
      first_name: "Grace",
      last_name: "Hopper",
      email: "grace@example.com",
      password: PASSWORD,
      role: "writer",
    });
    reader = await createUserAndLogIn(context, {
      first_name: "Margaret",
      last_name: "Hamilton",
      email: "margaret@example.com",
      password: PASSWORD,
      role: "reader",
    });
  }, 60_000);

  afterAll(async () => {
    await stopTestContext(context, container);
  });

  it("removes the row and the Artifact, and frees the name for publishing again", async () => {
    const published = await publish(context, writer, "doomed-skill", {
      description: "About to go.",
      body: "Body.\n",
    });
    const { skill: publishedSkill } = (await published.json()) as ApiPublished;
    await putArtifact(context, publishedSkill.id, { "SKILL.md": "Body.\n", "references/style.md": "Style" });

    const res = await context.app.request(`/api/resources/${publishedSkill.id}`, {
      method: "DELETE",
      headers: { cookie: admin.cookie },
    });
    expect(res.status).toBe(204);

    const rows = await context.db.selectFrom("resources").selectAll().where("name", "=", "doomed-skill").execute();
    expect(rows.length).toBe(0);
    // Every file, not just the one at the root — an Artifact is a prefix now
    // (ADR-0032).
    expect(await context.storage.list(`resources/${publishedSkill.id}/`)).toEqual([]);

    const missing = await context.app.request(`/api/resources/${publishedSkill.id}`, { headers: { cookie: reader.cookie } });
    expect(missing.status).toBe(404);

    const republished = await publish(context, writer, "doomed-skill", {
      description: "Back again.",
      body: "New body.\n",
    });
    expect(republished.status).toBe(200);
    // No version history: the name is free, but the row — and its id — is new.
    const { skill: republishedSkill } = (await republished.json()) as ApiPublished;
    expect(republishedSkill.id).not.toBe(publishedSkill.id);
  });

  it("succeeds even when the Artifact behind the row was never uploaded", async () => {
    const published = await publish(context, writer, "never-uploaded-skill", {
      description: "The upload never happened.",
      body: "Body.\n",
    });
    const { skill: publishedSkill } = (await published.json()) as ApiPublished;

    const res = await context.app.request(`/api/resources/${publishedSkill.id}`, {
      method: "DELETE",
      headers: { cookie: admin.cookie },
    });
    expect(res.status).toBe(204);

    const rows = await context.db.selectFrom("resources").selectAll().where("name", "=", "never-uploaded-skill").execute();
    expect(rows.length).toBe(0);
  });

  it("refuses readers and writers, allowing only Admins", async () => {
    const published = await publish(context, writer, "protected-skill", {
      description: "Not going anywhere yet.",
      body: "Body.\n",
    });
    const { skill: publishedSkill } = (await published.json()) as ApiPublished;

    const byReader = await context.app.request(`/api/resources/${publishedSkill.id}`, {
      method: "DELETE",
      headers: { cookie: reader.cookie },
    });
    expect(byReader.status).toBe(403);

    const byWriter = await context.app.request(`/api/resources/${publishedSkill.id}`, {
      method: "DELETE",
      headers: { cookie: writer.cookie },
    });
    expect(byWriter.status).toBe(403);

    const anonymous = await context.app.request(`/api/resources/${publishedSkill.id}`, { method: "DELETE" });
    expect(anonymous.status).toBe(401);

    const rows = await context.db.selectFrom("resources").selectAll().where("name", "=", "protected-skill").execute();
    expect(rows.length).toBe(1);
  });

  it("returns 404 for a Skill that does not exist", async () => {
    const res = await context.app.request(`/api/resources/${crypto.randomUUID()}`, {
      method: "DELETE",
      headers: { cookie: admin.cookie },
    });
    expect(res.status).toBe(404);
    const body = (await res.json()) as ApiError;
    expect(body.error.code).toBe("not_found");
  });
});

// Two parties may publish the same name; one project may install only one of
// them (ADR-0042). These cover the reading half — the half that has to keep
// working unqualified, because Namespaces exist to let a second `pdf` in, not
// to make the first one harder to find.
describe("Namespaces (ADR-0042)", () => {
  let context: TestContext;
  let container: StartedPostgreSqlContainer;
  let writer: Session;

  const ANTHROPIC = "https://github.com/anthropics/skills";
  const OBRA = "https://github.com/obra/superpowers";

  beforeAll(async () => {
    const started = await startTestContext();
    container = started.container;
    context = started.context;

    writer = await createUserAndLogIn(context, {
      first_name: "Grace",
      last_name: "Hopper",
      email: "grace@example.com",
      password: PASSWORD,
      role: "writer",
    });
  }, 60_000);

  afterAll(async () => {
    await stopTestContext(context, container);
  });

  it("names a Skill published here after this Registry, on the detail and the list alike", async () => {
    await publish(context, writer, "house-style", { description: "Ours.", body: "Body." });

    const read = await context.app.request("/api/resources/skill/by-name/house-style", { headers: { cookie: writer.cookie } });
    expect(((await read.json()) as ApiSkill).namespace).toBe(TEST_NAMESPACE);

    const list = await context.app.request("/api/resources?q=house-style", { headers: { cookie: writer.cookie } });
    expect(((await list.json()) as ApiPage).items[0]?.namespace).toBe(TEST_NAMESPACE);
  });

  it("names an Imported Skill after the repository it was copied out of", async () => {
    const res = await publish(context, writer, "imported-one", {
      description: "Theirs.",
      body: "Body.",
      source: ANTHROPIC,
    });
    expect(res.status).toBe(200);
    expect(((await res.json()) as ApiPublished).skill.namespace).toBe("anthropics/skills");
  });

  it("reads an Imported Skill by its bare name while nothing else shares it", async () => {
    await publish(context, writer, "solo", { description: "Theirs.", body: "Body.", source: ANTHROPIC });

    const read = await context.app.request("/api/resources/skill/by-name/solo", { headers: { cookie: writer.cookie } });
    expect(read.status).toBe(200);
    expect(((await read.json()) as ApiSkill).namespace).toBe("anthropics/skills");
  });

  it("lets two parties publish one name, and tells them apart when asked", async () => {
    await publish(context, writer, "pdf", { description: "A.", body: "Body.", source: ANTHROPIC });
    await publish(context, writer, "pdf", { description: "B.", body: "Body.", source: OBRA });

    const rows = await context.db.selectFrom("resources").selectAll().where("name", "=", "pdf").execute();
    expect(rows.length).toBe(2);

    const theirs = await context.app.request("/api/resources/skill/by-name/pdf?namespace=obra/superpowers", { headers: { cookie: writer.cookie } });
    expect(theirs.status).toBe(200);
    expect(((await theirs.json()) as ApiSkill).description).toBe("B.");
  });

  it("prefers the Skill published here when a bare name matches more than one", async () => {
    await publish(context, writer, "review", { description: "Ours.", body: "Body." });
    await publish(context, writer, "review", { description: "Theirs.", body: "Body.", source: ANTHROPIC });

    const read = await context.app.request("/api/resources/skill/by-name/review", { headers: { cookie: writer.cookie } });
    expect(read.status).toBe(200);
    const skill = (await read.json()) as ApiSkill;
    expect(skill.namespace).toBe(TEST_NAMESPACE);
    expect(skill.description).toBe("Ours.");
  });

  it("refuses a bare name that ties between outside parties, naming both", async () => {
    await publish(context, writer, "tied", { description: "A.", body: "Body.", source: ANTHROPIC });
    await publish(context, writer, "tied", { description: "B.", body: "Body.", source: OBRA });

    const read = await context.app.request("/api/resources/skill/by-name/tied", { headers: { cookie: writer.cookie } });
    expect(read.status).toBe(409);
    const body = (await read.json()) as ApiError;
    expect(body.error.code).toBe("ambiguous_name");
    expect(body.error.message).toContain("anthropics/skills");
    expect(body.error.message).toContain("obra/superpowers");
  });

  it("moves a Skill into this Registry's Namespace when a republish clears its Source", async () => {
    await publish(context, writer, "moved", { description: "Imported.", body: "Body.", source: ANTHROPIC });
    await publish(context, writer, "moved", { description: "From disk.", body: "Body." });

    // An insert, not an update: the Imported row keeps its own Namespace and
    // stays where it is, which is why a bare read now prefers ours.
    const rows = await context.db.selectFrom("resources").selectAll().where("name", "=", "moved").execute();
    expect(rows.map((row) => row.namespace).sort()).toEqual(["anthropics/skills", TEST_NAMESPACE].sort());
  });
});

describe("Publishing and editing MCP servers", () => {
  let container: StartedPostgreSqlContainer;
  let context: TestContext;
  let writer: Session;
  let reader: Session;

  interface ApiMcp {
    id: string;
    namespace: string;
    name: string;
    description: string;
    source: string;
    packages: unknown[] | null;
  }

  async function publishMcp(session: Session, name: string, body: Record<string, unknown>): Promise<Response> {
    return context.app.request(`/api/resources/mcp/${name.split("/").map(encodeURIComponent).join("/")}`, {
      method: "PUT",
      headers: { cookie: session.cookie, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  }

  async function editMcp(session: Session, id: string, body: Record<string, unknown>): Promise<Response> {
    return context.app.request(`/api/resources/${id}`, {
      method: "PATCH",
      headers: { cookie: session.cookie, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  }

  const PACKAGE = { packages: [{ registry_name: "npm", name: "@acme/weather-mcp" }] };

  beforeAll(async () => {
    const started = await startTestContext();
    container = started.container;
    context = started.context;
    await context.app.request("/api/setup", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ first_name: "Ada", last_name: "Lovelace", email: "ada@example.com", password: PASSWORD }),
    });
    writer = await createUserAndLogIn(context, {
      first_name: "Grace",
      last_name: "Hopper",
      email: "grace@example.com",
      password: PASSWORD,
      role: "writer",
    });
    reader = await createUserAndLogIn(context, {
      first_name: "Margaret",
      last_name: "Hamilton",
      email: "margaret@example.com",
      password: PASSWORD,
      role: "reader",
    });
  }, 60_000);

  afterAll(async () => {
    await stopTestContext(context, container);
  });

  it("accepts any non-blank name, reverse-DNS or not", async () => {
    for (const name of ["weather", "Acme Weather", "com.acme/weather/v2"]) {
      const res = await publishMcp(writer, name, { description: "Forecasts.", ...PACKAGE });
      expect(res.status).toBe(200);
      expect(((await res.json()) as { resource: ApiMcp }).resource.name).toBe(name);
    }
  });

  it("stores a package server's repository link as its Source", async () => {
    const res = await publishMcp(writer, "linked-weather", {
      description: "Forecasts.",
      source: "https://github.com/acme/weather-mcp",
      ...PACKAGE,
    });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { resource: ApiMcp }).resource.source).toBe("https://github.com/acme/weather-mcp");
  });

  it("edits a server in place: new content, same id, name, and Namespace, even when a repository link is added", async () => {
    const created = ((await (await publishMcp(writer, "editable", { description: "First.", ...PACKAGE })).json()) as {
      resource: ApiMcp;
    }).resource;

    const res = await editMcp(writer, created.id, {
      description: "Second.",
      source: "https://github.com/acme/editable",
      remotes: [{ transport_type: "http", url: "https://mcp.acme.com/mcp" }],
    });
    expect(res.status).toBe(200);
    const edited = ((await res.json()) as { resource: ApiMcp }).resource;
    expect(edited).toMatchObject({
      id: created.id,
      name: "editable",
      namespace: created.namespace,
      description: "Second.",
      source: "https://github.com/acme/editable",
      packages: null,
    });

    const rows = await context.db.selectFrom("resources").select("id").where("name", "=", "editable").execute();
    expect(rows.length).toBe(1);
  });

  it("serves a server's README as markdown at its page's URL plus /README.md", async () => {
    const created = ((await (await publishMcp(writer, "acme/readme-weather", {
      description: "Forecasts.",
      body: "# Weather\n",
      ...PACKAGE,
    })).json()) as { resource: ApiMcp }).resource;

    const res = await context.app.request(`/mcp-servers/${encodeURIComponent("acme/readme-weather")}/README.md?namespace=${encodeURIComponent(created.namespace)}`, { headers: { cookie: reader.cookie } });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toStartWith("text/markdown");
    expect(await res.text()).toBe("# Weather\n");
  });

  it("answers 404 for a server with no README, and for no such server", async () => {
    await publishMcp(writer, "no-readme", { description: "Forecasts.", ...PACKAGE });
    expect((await context.app.request("/mcp-servers/no-readme/README.md", { headers: { cookie: reader.cookie } })).status).toBe(404);
    expect((await context.app.request("/mcp-servers/never-published/README.md", { headers: { cookie: reader.cookie } })).status).toBe(404);
  });

  it("refuses an edit from a reader", async () => {
    const created = ((await (await publishMcp(writer, "reader-cannot-edit", { description: "First.", ...PACKAGE })).json()) as {
      resource: ApiMcp;
    }).resource;
    const res = await editMcp(reader, created.id, { description: "Second.", ...PACKAGE });
    expect(res.status).toBe(403);
  });

  it("refuses to edit a Skill as an MCP server", async () => {
    const skill = await publish(context, writer, "not-an-mcp", { description: "A Skill.", body: "Body.\n" });
    const { skill: published } = (await skill.json()) as ApiPublished;
    const res = await editMcp(writer, published.id, { description: "Second.", ...PACKAGE });
    expect(res.status).toBe(409);
    expect(((await res.json()) as ApiError).error.code).toBe("kind_mismatch");
  });
});

describe("Publishing and reading Plugins", () => {
  let container: StartedPostgreSqlContainer;
  let context: TestContext;
  let writer: Session;

  const MANIFEST_PATH = ".claude-plugin/plugin.json";

  interface ApiPlugin {
    id: string;
    kind: string;
    name: string;
    namespace: string;
    description: string;
    body: string | null;
    agents: string[];
    version: string | null;
  }

  async function publishPlugin(name: string, body: Record<string, unknown>): Promise<Response> {
    return context.app.request(`/api/resources/plugin/${name}`, {
      method: "PUT",
      headers: { cookie: writer.cookie, "content-type": "application/json" },
      body: JSON.stringify({
        description: "Reviews code.",
        body: "# Review suite",
        agents: ["claude-code"],
        components: {
          skills: [],
          commands: [{ name: "review", description: "Review a diff.", path: "commands/review.md" }],
          agents: [],
          hooks: [],
          mcp_servers: [],
        },
        files: [
          { path: MANIFEST_PATH, size: 60 },
          { path: "commands/review.md", size: 7 },
        ],
        ...body,
      }),
    });
  }

  beforeAll(async () => {
    const started = await startTestContext();
    container = started.container;
    context = started.context;
    await context.app.request("/api/setup", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ first_name: "Ada", last_name: "Lovelace", email: "ada@example.com", password: PASSWORD }),
    });
    writer = await createUserAndLogIn(context, {
      first_name: "Grace",
      last_name: "Hopper",
      email: "grace@example.com",
      password: PASSWORD,
      role: "writer",
    });
  }, 60_000);

  afterAll(async () => {
    await stopTestContext(context, container);
  });

  it("publishes a Plugin, hands back an upload per file, and reads it back by name, id, and in the list", async () => {
    const res = await publishPlugin("review-suite", { version: "1.2.0" });
    expect(res.status).toBe(200);
    const published = (await res.json()) as { plugin: ApiPlugin; upload: { files: ApiUploadTarget[] } };
    expect(published.plugin).toMatchObject({
      kind: "plugin",
      name: "review-suite",
      agents: ["claude-code"],
      version: "1.2.0",
      body: "# Review suite",
    });
    expect((published.plugin as ApiPlugin & { components: { commands: unknown[] } }).components.commands).toEqual([
      { name: "review", description: "Review a diff.", path: "commands/review.md" },
    ]);
    expect(published.upload.files.map((f) => f.path)).toEqual([MANIFEST_PATH, "commands/review.md"]);

    const byName = (await (await context.app.request("/api/resources/plugin/by-name/review-suite", { headers: { cookie: writer.cookie } })).json()) as ApiPlugin;
    const byId = (await (await context.app.request(`/api/resources/${published.plugin.id}`, { headers: { cookie: writer.cookie } })).json()) as ApiPlugin;
    expect(byName.id).toBe(published.plugin.id);
    expect(byId.kind).toBe("plugin");

    const list = (await (await context.app.request("/api/resources?kind=plugin", { headers: { cookie: writer.cookie } })).json()) as ApiPage;
    expect(list.items.map((item) => item.name)).toContain("review-suite");
  });

  it("refuses a Plugin with no agent manifest or agents that do not match it, and accepts a claude- name", async () => {
    const noManifest = await publishPlugin("no-manifest", { files: [{ path: "README.md", size: 3 }] });
    expect(noManifest.status).toBe(400);
    expect(((await noManifest.json()) as ApiError).error.code).toBe("manifest_missing");

    const wrongAgents = await publishPlugin("wrong-agents", { agents: [] });
    expect(wrongAgents.status).toBe(400);
    expect(((await wrongAgents.json()) as ApiError).error.code).toBe("agents_invalid");

    const claudeNamed = await publishPlugin("claude-md-management", {});
    expect(claudeNamed.status).toBe(200);
  });

  it("lists Claude Code Plugins in the marketplace, each as a zip from this Registry with a version that moves on republish", async () => {
    await publishPlugin("market-suite", { version: "2.0.0" });
    const res = await context.app.request("/.claude-plugin/marketplace.json", { headers: { cookie: writer.cookie } });
    expect(res.status).toBe(200);
    const marketplace = (await res.json()) as {
      name: string;
      plugins: { name: string; version: string; source: { source: string; url: string } }[];
    };
    expect(marketplace.name).toBe("skillset");
    const entry = marketplace.plugins.find((p) => p.name === "market-suite");
    expect(entry?.version).toMatch(/^2\.0\.0\+\d+$/);
    expect(entry?.source.source).toBe("archive");
    expect(entry?.source.url).toStartWith(`${TEST_PUBLIC_URL.replace(/\/+$/, "")}/api/resources/`);
    expect(entry?.source.url).toEndWith("/artifact?source=marketplace");
  });
});
