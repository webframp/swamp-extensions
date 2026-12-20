// deno-lint-ignore-file no-explicit-any
// GCP Access Audit Model Tests
// SPDX-License-Identifier: Apache-2.0

import {
  assert,
  assertEquals,
  assertMatch,
  assertRejects,
  assertStringIncludes,
} from "jsr:@std/assert@1.0.19";
import { createModelTestContext } from "@swamp-club/swamp-testing";
import { _internal, model } from "./access_audit.ts";

// =============================================================================
// Helpers
// =============================================================================

type Ctx = Parameters<typeof model.methods.resolve_principal.execute>[1];

/** The data name a method uses for one spec and principal. */
const dn = _internal.docName;

const SA = "workspace-admin-sdk@jw-cd-appsvc.iam.gserviceaccount.com";
const BASE_GLOBALS = {
  organizationId: "1074415585513",
  serviceAccount: SA,
  subject: "admin@example.org",
  accessToken: "user-token",
};

type Handler = (url: URL, init?: RequestInit) => Response | Promise<Response>;
type Route = [RegExp, Handler];

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function googleError(status: number, message: string): Response {
  return json({ error: { code: status, message } }, status);
}

const AUTH = "https://www.googleapis.com/auth/admin.directory.";

/**
 * The OAuth scopes the Admin SDK Directory reference accepts for each endpoint
 * this model calls ("Authorization scopes" on each method's page). Any one of
 * them is enough.
 */
const DIRECTORY_SCOPES: [string, RegExp, string[]][] = [
  ["GET", /\/users\/[^/]+$/, ["user", "user.readonly"]],
  ["GET", /\/groups$/, ["group", "group.readonly"]],
  ["GET", /\/groups\/[^/]+$/, ["group", "group.readonly"]],
  [
    "GET",
    /\/groups\/[^/]+\/members\/[^/]+$/,
    ["group", "group.readonly", "group.member", "group.member.readonly"],
  ],
  ["POST", /\/groups\/[^/]+\/members$/, ["group", "group.member"]],
  [
    "GET",
    /\/customer\/[^/]+\/roleassignments$/,
    ["rolemanagement", "rolemanagement.readonly"],
  ],
  ["POST", /\/customer\/[^/]+\/roleassignments$/, ["rolemanagement"]],
  [
    "GET",
    /\/customer\/[^/]+\/roles$/,
    ["rolemanagement", "rolemanagement.readonly"],
  ],
];

/**
 * A 403 like Google's when a delegated token (minted by AUTH_ROUTES as
 * "delegated:<scopes>") lacks every scope the endpoint accepts, or the
 * endpoint is not in DIRECTORY_SCOPES; undefined when the call is allowed.
 */
function scopeRefusal(url: URL, init?: RequestInit): Response | undefined {
  if (url.host !== "admin.googleapis.com") return undefined;
  const auth = new Headers(init?.headers).get("authorization") ?? "";
  const m = /^Bearer delegated:(.+)$/.exec(auth);
  if (!m) return undefined;
  const held = m[1].split(" ");
  const method = init?.method ?? "GET";
  const path = url.pathname.replace("/admin/directory/v1", "");
  const rule = DIRECTORY_SCOPES.find(([verb, re]) =>
    verb === method && re.test(path)
  );
  if (!rule) {
    return googleError(403, `test router: no scope rule for ${method} ${path}`);
  }
  return rule[2].some((s) => held.includes(AUTH + s))
    ? undefined
    : googleError(403, "Request had insufficient authentication scopes.");
}

/** Routes every request through the first pattern that matches its URL. */
function router(routes: Route[], calls: string[] = []): typeof fetch {
  return ((input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input.toString());
    calls.push(
      `${init?.method ?? "GET"} ${url.host}${url.pathname}${url.search}`,
    );
    const refused = scopeRefusal(url, init);
    if (refused) return Promise.resolve(refused);
    for (const [pattern, handler] of routes) {
      if (pattern.test(url.toString())) {
        return Promise.resolve(handler(url, init));
      }
    }
    return Promise.resolve(googleError(404, `no route for ${url}`));
  }) as typeof fetch;
}

/**
 * The two requests that turn the caller's token into a delegated token. The
 * token carries the scopes it was signed for ("delegated:<scopes>"), so the
 * router can refuse a Directory call the token's scopes do not cover.
 */
const AUTH_ROUTES: Route[] = [
  [/iamcredentials\.googleapis\.com/, (_url, init) => {
    const scope = JSON.parse(JSON.parse(String(init?.body)).payload).scope;
    return json({ signedJwt: `jwt.${btoa(scope)}` });
  }],
  [/oauth2\.googleapis\.com\/token$/, (_url, init) => {
    const assertion =
      new URLSearchParams(String(init?.body)).get("assertion") ?? "";
    const m = /^jwt\.(.+)$/.exec(assertion);
    return json({
      access_token: m ? `delegated:${atob(m[1])}` : "delegated",
    });
  }],
];

function makeCtx(
  options: {
    globals?: Record<string, unknown>;
    routes?: Route[];
    stored?: Record<string, Record<string, unknown>>;
    calls?: string[];
  } = {},
) {
  const globalArgs = model.globalArguments.parse({
    ...BASE_GLOBALS,
    ...options.globals,
  });
  const { context, getWrittenResources, getLogsByLevel } =
    createModelTestContext({
      globalArgs,
      definition: { id: "t", name: "gcp-access", version: 1, tags: {} },
      storedResources: options.stored ?? {},
    });
  const full = {
    ...context,
    fetchFn: router([...(options.routes ?? []), ...AUTH_ROUTES], options.calls),
    sleepFn: () => Promise.resolve(),
    nowFn: () => Date.UTC(2026, 10, 10, 12, 0, 0),
  } as unknown as Ctx;
  return { context: full, getWrittenResources, getLogsByLevel };
}

const SOURCE_OK = { status: "ok", error: null, truncated: false };

function dirUser(email: string, extra: Record<string, unknown> = {}) {
  return {
    id: `id-${email}`,
    primaryEmail: email,
    name: { fullName: "Test User" },
    isAdmin: false,
    isDelegatedAdmin: false,
    suspended: false,
    orgUnitPath: "/Staff",
    customerId: "C0test",
    ...extra,
  };
}

// =============================================================================
// Model structure
// =============================================================================

Deno.test("model has the published type and a CalVer version", () => {
  assertEquals(model.type, "@webframp/gcp/access-audit");
  assertMatch(model.version, /^\d{4}\.\d{2}\.\d{2}\.\d+$/);
});

Deno.test("globalArguments requires org, service account and subject", () => {
  assertEquals(model.globalArguments.safeParse({}).success, false);
  const ok = model.globalArguments.parse(BASE_GLOBALS);
  assertEquals(ok.customerId, "my_customer");
  assertEquals(ok.scopeVariant, "readonly");
  assertEquals(ok.maxGroupDepth, 5);
  assertEquals(ok.scopes, {});
});

Deno.test("globalArguments rejects a non-numeric org and a non-SA email", () => {
  assertEquals(
    model.globalArguments.safeParse({ ...BASE_GLOBALS, organizationId: "org" })
      .success,
    false,
  );
  assertEquals(
    model.globalArguments.safeParse({
      ...BASE_GLOBALS,
      serviceAccount: "someone@example.org",
    }).success,
    false,
  );
});

Deno.test("scopes follow scopeVariant and per-scope overrides win", () => {
  const readonly = _internal.workspaceScopes(
    model.globalArguments.parse(BASE_GLOBALS),
  );
  assertStringIncludes(readonly.users, "admin.directory.user.readonly");
  assertStringIncludes(readonly.roles, "rolemanagement.readonly");

  const full = _internal.workspaceScopes(
    model.globalArguments.parse({ ...BASE_GLOBALS, scopeVariant: "full" }),
  );
  assertEquals(full.groups.endsWith("admin.directory.group"), true);

  const mixed = _internal.workspaceScopes(
    model.globalArguments.parse({
      ...BASE_GLOBALS,
      scopes: { users: "https://www.googleapis.com/auth/admin.directory.user" },
    }),
  );
  assertEquals(
    mixed.users,
    "https://www.googleapis.com/auth/admin.directory.user",
  );
  assertStringIncludes(mixed.groups, "group.readonly");
});

Deno.test("every method and resource the workflows use is declared", () => {
  assertEquals(
    Object.keys(model.methods).sort(),
    [
      "apply_diff",
      "collect_bindings",
      "collect_groups",
      "collect_workspace_roles",
      "diff_principals",
      "resolve_principal",
    ],
  );
  assertEquals(Object.keys(model.resources).sort(), [
    "access_diff",
    "deny_policies",
    "gcp_bindings",
    "grant_preview",
    "grant_result",
    "groups",
    "principal",
    "role_definitions",
    "workspace_roles",
  ]);
});

// =============================================================================
// Pure helpers
// =============================================================================

Deno.test("parsePrincipal reads prefixes and infers service accounts", () => {
  assertEquals(_internal.parsePrincipal("User:a@b.org".replace("U", "u")), {
    type: "user",
    email: "a@b.org",
  });
  assertEquals(_internal.parsePrincipal("group:Team@B.org"), {
    type: "group",
    email: "team@b.org",
  });
  assertEquals(_internal.parsePrincipal(SA).type, "serviceAccount");
  assertEquals(_internal.parsePrincipal("Bare@B.org"), {
    type: undefined,
    email: "bare@b.org",
  });
});

Deno.test("docName prefixes the spec so specs never share a data name", () => {
  assertMatch(
    _internal.docName("groups", "A@B.org"),
    /^groups-a@b\.org-[0-9a-f]{8}$/,
  );
  assertMatch(
    _internal.docName("gcp_bindings", "a b@c.org"),
    /^gcp_bindings-a-b@c\.org-[0-9a-f]{8}$/,
  );
  // Case does not matter: the email is normalized first.
  assertEquals(
    _internal.docName("groups", "A@B.org"),
    _internal.docName("groups", "a@b.org"),
  );
  assertEquals(_internal.instanceName("a..b@c.org"), "a--b@c.org");
});

Deno.test("docName keeps emails apart that sanitize to the same text", () => {
  for (
    const [a, b] of [
      ["jo+ops@example.org", "jo-ops@example.org"],
      ["o'brien@example.org", "o-brien@example.org"],
    ]
  ) {
    assertEquals(_internal.instanceName(a), _internal.instanceName(b));
    assert(_internal.docName("groups", a) !== _internal.docName("groups", b));
  }
});

Deno.test("resourceTypeOf and attachmentPointOf classify resource names", () => {
  assertEquals(
    _internal.resourceTypeOf(
      "//cloudresourcemanager.googleapis.com/projects/1",
    ),
    "project",
  );
  assertEquals(
    _internal.resourceTypeOf(
      "//cloudresourcemanager.googleapis.com/organizations/9",
    ),
    "organization",
  );
  assertEquals(
    _internal.resourceTypeOf("//storage.googleapis.com/projects/_/buckets/b"),
    "storage.googleapis.com",
  );
  assertEquals(
    _internal.attachmentPointOf(
      "//cloudresourcemanager.googleapis.com/folders/42",
    ),
    "cloudresourcemanager.googleapis.com/folders/42",
  );
  assertEquals(
    _internal.attachmentPointOf("//storage.googleapis.com/b/x"),
    undefined,
  );
});

Deno.test("principalIdentifiers covers the principal, its groups and everyone", () => {
  const ids = _internal.principalIdentifiers("user", "a@b.org", ["g@b.org"]);
  assert(ids.has("principal://goog/subject/a@b.org"));
  assert(ids.has("principalset://goog/group/g@b.org"));
  assert(ids.has("principalset://goog/public:all"));
  assert(ids.has("principalset://goog/cloudidentity/domain/b.org"));
});

// =============================================================================
// Authentication
// =============================================================================

Deno.test("delegated token request signs the right claims", async () => {
  const bodies: string[] = [];
  const { context } = makeCtx({
    routes: [
      [/iamcredentials/, (_u, init) => {
        bodies.push(String(init?.body));
        return json({ signedJwt: "signed.jwt" });
      }],
      [/\/users\//, () => json(dirUser("a@example.org"))],
    ],
  });
  await model.methods.resolve_principal.execute(
    { principal: "a@example.org" },
    context,
  );
  const payload = JSON.parse(JSON.parse(bodies[0]).payload);
  assertEquals(payload.iss, SA);
  assertEquals(payload.sub, "admin@example.org");
  assertStringIncludes(payload.scope, "admin.directory.user.readonly");
  assertStringIncludes(payload.scope, "admin.directory.group.readonly");
  assertEquals(payload.aud, "https://oauth2.googleapis.com/token");
  assertEquals(payload.exp - payload.iat, 3600);
});

Deno.test("signJwt is billed to the service account's project by default", async () => {
  let quota: string | null = null;
  const { context } = makeCtx({
    routes: [
      [/iamcredentials/, (_u, init) => {
        quota = new Headers(init?.headers).get("x-goog-user-project");
        return json({ signedJwt: "signed.jwt" });
      }],
      [/\/users\//, () => json(dirUser("a@example.org"))],
    ],
  });
  await model.methods.resolve_principal.execute(
    { principal: "a@example.org" },
    context,
  );
  assertEquals(quota, "jw-cd-appsvc");
});

Deno.test("an unauthorized_client exchange names the scopes to delegate", async () => {
  const { context } = makeCtx({
    routes: [[/oauth2\.googleapis\.com\/token$/, () =>
      json({
        error: "unauthorized_client",
        error_description: "Client is unauthorized",
      }, 401)]],
  });
  const err = await assertRejects(() =>
    model.methods.resolve_principal.execute(
      { principal: "a@example.org" },
      context,
    )
  );
  assertStringIncludes(String(err), "Domain-wide delegation");
  assertStringIncludes(String(err), "admin.directory.user.readonly");
});

Deno.test("a 403 from signJwt explains the Token Creator requirement", async () => {
  const { context } = makeCtx({
    routes: [[/iamcredentials/, () => googleError(403, "Permission denied")]],
  });
  const err = await assertRejects(() =>
    model.methods.resolve_principal.execute(
      { principal: "a@example.org" },
      context,
    )
  );
  assertStringIncludes(String(err), "serviceAccountTokenCreator");
});

Deno.test("caller token comes from gcloud, then application-default", async () => {
  const tried: string[] = [];
  const { context } = makeCtx({
    globals: { accessToken: undefined },
    routes: [[/\/users\//, () => json(dirUser("a@example.org"))]],
  });
  const withGcloud = {
    ...context,
    commandFn: (_cmd: string, args: string[]) => {
      tried.push(args.join(" "));
      return Promise.resolve(
        args[1] === "application-default"
          ? { code: 0, stdout: "adc-token\n", stderr: "" }
          : { code: 1, stdout: "", stderr: "Reauthentication failed" },
      );
    },
  } as unknown as Ctx;
  const original = Deno.env.get("GCP_ACCESS_TOKEN");
  Deno.env.delete("GCP_ACCESS_TOKEN");
  try {
    await model.methods.resolve_principal.execute(
      { principal: "a@example.org" },
      withGcloud,
    );
  } finally {
    if (original !== undefined) Deno.env.set("GCP_ACCESS_TOKEN", original);
  }
  assertEquals(tried, [
    "auth print-access-token",
    "auth application-default print-access-token",
  ]);
});

Deno.test("no caller credentials fails with every attempt listed", async () => {
  const { context } = makeCtx({ globals: { accessToken: undefined } });
  const none = {
    ...context,
    commandFn: () => Promise.resolve({ code: 1, stdout: "", stderr: "nope" }),
  } as unknown as Ctx;
  const original = Deno.env.get("GCP_ACCESS_TOKEN");
  Deno.env.delete("GCP_ACCESS_TOKEN");
  try {
    const err = await assertRejects(() =>
      model.methods.resolve_principal.execute(
        { principal: "a@example.org" },
        none,
      )
    );
    assertStringIncludes(String(err), "No caller credentials");
    assertStringIncludes(String(err), "application-default");
  } finally {
    if (original !== undefined) Deno.env.set("GCP_ACCESS_TOKEN", original);
  }
});

// =============================================================================
// resolve_principal
// =============================================================================

Deno.test("resolve_principal records a user's admin flags", async () => {
  const { context, getWrittenResources } = makeCtx({
    routes: [[
      /\/users\/a%40example\.org/,
      () => json(dirUser("a@example.org", { isAdmin: true })),
    ]],
  });
  await model.methods.resolve_principal.execute(
    { principal: "A@example.org" },
    context,
  );
  const [written] = getWrittenResources();
  assertEquals(written.specName, "principal");
  assertEquals(written.name, dn("principal", "a@example.org"));
  assertEquals(written.data.type, "user");
  assertEquals(written.data.identity, "user:a@example.org");
  assertEquals(written.data.isSuperAdmin, true);
  assertEquals(written.data.directoryId, "id-a@example.org");
});

Deno.test("resolve_principal falls back to a group when no user matches", async () => {
  const { context, getWrittenResources } = makeCtx({
    routes: [
      [/\/users\//, () => googleError(404, "Resource Not Found: userKey")],
      [
        /\/groups\/team%40example\.org/,
        () => json({ id: "g1", email: "team@example.org", name: "Team" }),
      ],
    ],
  });
  await model.methods.resolve_principal.execute(
    { principal: "team@example.org" },
    context,
  );
  const [written] = getWrittenResources();
  assertEquals(written.data.type, "group");
  assertEquals(written.data.identity, "group:team@example.org");
  assertEquals(written.data.displayName, "Team");
});

Deno.test("resolve_principal rejects a principal Workspace does not know", async () => {
  const { context } = makeCtx({
    routes: [[/directory/, () => googleError(404, "Resource Not Found")]],
  });
  const err = await assertRejects(() =>
    model.methods.resolve_principal.execute(
      { principal: "ghost@example.org" },
      context,
    )
  );
  assertStringIncludes(String(err), "not a Workspace user or group");
});

Deno.test("resolve_principal makes no Workspace call for a service account", async () => {
  const calls: string[] = [];
  const { context, getWrittenResources } = makeCtx({ calls });
  await model.methods.resolve_principal.execute({ principal: SA }, context);
  assertEquals(calls.length, 0);
  const [written] = getWrittenResources();
  assertEquals(written.data.type, "serviceAccount");
  assertEquals((written.data.source as { status: string }).status, "skipped");
});

// =============================================================================
// collect_groups
// =============================================================================

function groupsRoute(
  graph: Record<string, { email: string; id: string; name: string }[]>,
  calls?: string[],
): Route {
  return [/\/admin\/directory\/v1\/groups\?/, (url) => {
    const member = url.searchParams.get("userKey") ?? "";
    calls?.push(member);
    return json({ groups: graph[member] ?? [] });
  }];
}

Deno.test("collect_groups follows nested membership and records depth", async () => {
  const { context, getWrittenResources } = makeCtx({
    routes: [groupsRoute({
      "a@example.org": [{ email: "dev@example.org", id: "g1", name: "Dev" }],
      "dev@example.org": [{ email: "all@example.org", id: "g2", name: "All" }],
    })],
  });
  await model.methods.collect_groups.execute(
    { principal: "a@example.org" },
    context,
  );
  const [written] = getWrittenResources();
  assertEquals(written.name, dn("groups", "a@example.org"));
  const groups = written.data.groups as {
    email: string;
    depth: number;
    memberOf: string;
  }[];
  assertEquals(
    groups.map((g) => [g.email, g.depth, g.memberOf]),
    [["dev@example.org", 1, "a@example.org"], [
      "all@example.org",
      2,
      "dev@example.org",
    ]],
  );
  assertEquals(written.data.source, SOURCE_OK);
});

Deno.test("collect_groups survives a membership cycle", async () => {
  const { context, getWrittenResources } = makeCtx({
    routes: [groupsRoute({
      "a@example.org": [{ email: "x@example.org", id: "1", name: "X" }],
      "x@example.org": [{ email: "y@example.org", id: "2", name: "Y" }],
      "y@example.org": [
        { email: "x@example.org", id: "1", name: "X" },
        { email: "a@example.org", id: "0", name: "A" },
      ],
    })],
  });
  await model.methods.collect_groups.execute(
    { principal: "a@example.org" },
    context,
  );
  const groups = getWrittenResources()[0].data.groups as { email: string }[];
  assertEquals(groups.map((g) => g.email), ["x@example.org", "y@example.org"]);
});

Deno.test("collect_groups reports truncation at the depth limit", async () => {
  const { context, getWrittenResources } = makeCtx({
    globals: { maxGroupDepth: 1 },
    routes: [groupsRoute({
      "a@example.org": [{ email: "dev@example.org", id: "g1", name: "Dev" }],
      "dev@example.org": [{ email: "all@example.org", id: "g2", name: "All" }],
    })],
  });
  await model.methods.collect_groups.execute(
    { principal: "a@example.org" },
    context,
  );
  const data = getWrittenResources()[0].data;
  assertEquals((data.groups as unknown[]).length, 1);
  assertEquals(
    (data.source as { status: string; truncated: boolean }).status,
    "partial",
  );
  assertEquals((data.source as { truncated: boolean }).truncated, true);
});

Deno.test("collect_groups follows pages and flags the page cap", async () => {
  let calls = 0;
  const { context, getWrittenResources } = makeCtx({
    globals: { maxPages: 2 },
    routes: [[/\/groups\?/, (url) => {
      if (url.searchParams.get("userKey") !== "a@example.org") return json({});
      calls++;
      return json({
        groups: [{ email: `g${calls}@example.org`, id: `${calls}`, name: "G" }],
        nextPageToken: "more",
      });
    }]],
  });
  await model.methods.collect_groups.execute(
    { principal: "a@example.org" },
    context,
  );
  const data = getWrittenResources()[0].data;
  assertEquals((data.groups as unknown[]).length, 2);
  assertEquals((data.source as { truncated: boolean }).truncated, true);
});

Deno.test("collect_groups writes a denied status, then fails", async () => {
  const { context, getWrittenResources } = makeCtx({
    routes: [[
      /\/groups\?/,
      () => googleError(403, "Not Authorized to access this resource/api"),
    ]],
  });
  await assertRejects(
    () =>
      model.methods.collect_groups.execute(
        { principal: "a@example.org" },
        context,
      ),
    Error,
    "Group collection failed",
  );
  const data = getWrittenResources()[0].data;
  assertEquals((data.source as { status: string }).status, "denied");
  assertEquals(data.groups, []);
});

Deno.test("collect_groups collects a service account's groups like a user's", async () => {
  const members: string[] = [];
  const { context, getWrittenResources } = makeCtx({
    routes: [groupsRoute({
      [SA]: [{ email: "deployers@example.org", id: "g9", name: "Deployers" }],
    }, members)],
  });
  await model.methods.collect_groups.execute({ principal: SA }, context);
  assertEquals(members[0], SA);
  const data = getWrittenResources()[0].data;
  assertEquals((data.groups as { email: string }[]).map((g) => g.email), [
    "deployers@example.org",
  ]);
  assertEquals(data.source, SOURCE_OK);
});

Deno.test("collect_groups is partial, never skipped, when the Directory refuses a service account", async () => {
  const { context, getWrittenResources } = makeCtx({
    routes: [[/\/groups\?/, () => googleError(400, "Invalid Input: userKey")]],
  });
  await model.methods.collect_groups.execute({ principal: SA }, context);
  const source = getWrittenResources()[0].data.source as {
    status: string;
    error: string;
  };
  assertEquals(source.status, "partial");
  assertStringIncludes(source.error, "group memberships are unknown");
});

// =============================================================================
// collect_workspace_roles
// =============================================================================

const ROLE_ROUTES: Route[] = [
  [/\/users\/a%40example\.org/, () => json(dirUser("a@example.org"))],
  [/\/customer\/my_customer\/roles\?/, () =>
    json({
      items: [
        {
          roleId: "r1",
          roleName: "_GROUPS_ADMIN_ROLE",
          isSuperAdminRole: false,
          isSystemRole: true,
          rolePrivileges: [{ serviceId: "svc", privilegeName: "GROUPS_ALL" }],
        },
        { roleId: "r2", roleName: "Help Desk", rolePrivileges: [] },
      ],
    })],
  [/\/customer\/my_customer\/roleassignments\?/, (url) => {
    assertEquals(url.searchParams.get("userKey"), "id-a@example.org");
    assertEquals(
      url.searchParams.get("includeIndirectRoleAssignments"),
      "true",
    );
    return json({
      items: [
        {
          roleAssignmentId: "ra1",
          roleId: "r1",
          assignedTo: "id-a@example.org",
          scopeType: "CUSTOMER",
        },
        {
          roleAssignmentId: "ra2",
          roleId: "r2",
          assignedTo: "g-help",
          scopeType: "ORG_UNIT",
          orgUnitId: "ou1",
        },
        {
          roleAssignmentId: "ra3",
          roleId: "r2",
          assignedTo: "g-unknown",
          scopeType: "CUSTOMER",
        },
      ],
    });
  }],
];

Deno.test("collect_workspace_roles names roles and tells direct from group grants", async () => {
  const { context, getWrittenResources } = makeCtx({
    routes: ROLE_ROUTES,
    stored: {
      [dn("groups", "a@example.org")]: {
        principal: "a@example.org",
        fetchedAt: "2026-11-10T00:00:00.000Z",
        groups: [{
          email: "helpdesk@example.org",
          id: "g-help",
          name: "Help",
          depth: 1,
          memberOf: "a@example.org",
        }],
        maxDepth: 5,
        source: SOURCE_OK,
      },
    },
  });
  await model.methods.collect_workspace_roles.execute({
    principal: "a@example.org",
  }, context);
  const [written] = getWrittenResources();
  assertEquals(written.name, dn("workspace_roles", "a@example.org"));
  const roles = written.data.roles as {
    roleName: string;
    via: string;
    assignedToGroup: string | null;
    privileges: string[];
    orgUnitId: string | null;
  }[];
  assertEquals(roles.map((r) => [r.roleName, r.via, r.assignedToGroup]), [
    ["_GROUPS_ADMIN_ROLE", "direct", null],
    ["Help Desk", "group", "helpdesk@example.org"],
    ["Help Desk", "unknown", null],
  ]);
  assertEquals(roles[0].privileges, ["svc:GROUPS_ALL"]);
  assertEquals(roles[1].orgUnitId, "ou1");
});

Deno.test("collect_workspace_roles requests only the role-management scope", async () => {
  const scopes: string[] = [];
  const { context } = makeCtx({
    routes: [
      [/iamcredentials/, (_u, init) => {
        scopes.push(JSON.parse(JSON.parse(String(init?.body)).payload).scope);
        return json({ signedJwt: "signed.jwt" });
      }],
      ...ROLE_ROUTES,
    ],
  });
  await model.methods.collect_workspace_roles.execute({
    principal: "a@example.org",
  }, context);
  // resolvePrincipal needs users+groups, the role calls need role management.
  assertEquals(scopes.length, 2);
  assert(
    scopes.some((s) =>
      s.includes("rolemanagement.readonly") && !s.includes("user")
    ),
  );
});

Deno.test("collect_workspace_roles writes a denied status on a scope failure", async () => {
  const { context, getWrittenResources } = makeCtx({
    routes: [
      [/\/users\//, () => json(dirUser("a@example.org"))],
      [
        /\/customer\//,
        () =>
          googleError(403, "Request had insufficient authentication scopes."),
      ],
    ],
  });
  await assertRejects(
    () =>
      model.methods.collect_workspace_roles.execute({
        principal: "a@example.org",
      }, context),
    Error,
    "Workspace role collection failed",
  );
  assertEquals(
    (getWrittenResources()[0].data.source as { status: string }).status,
    "denied",
  );
});

// =============================================================================
// collect_bindings
// =============================================================================

const ANALYSIS = {
  mainAnalysis: {
    fullyExplored: true,
    analysisResults: [
      {
        attachedResourceFullName:
          "//cloudresourcemanager.googleapis.com/projects/111",
        iamBinding: { role: "roles/editor", members: ["user:a@example.org"] },
        identityList: { groupEdges: [] },
        accessControlLists: [{
          conditionEvaluation: { evaluationValue: "TRUE" },
        }],
        fullyExplored: true,
      },
      {
        attachedResourceFullName:
          "//cloudresourcemanager.googleapis.com/organizations/1074415585513",
        iamBinding: {
          role: "roles/viewer",
          members: ["group:dev@example.org", "user:other@example.org"],
        },
        identityList: {
          groupEdges: [{
            sourceNode: "user:a@example.org",
            targetNode: "group:dev@example.org",
          }],
        },
        fullyExplored: true,
      },
      {
        attachedResourceFullName:
          "//storage.googleapis.com/projects/_/buckets/b",
        iamBinding: {
          role: "organizations/1074415585513/roles/custom",
          members: ["user:a@example.org"],
          condition: {
            expression: "request.time < timestamp('2027-01-01T00:00:00Z')",
            title: "temp",
          },
        },
        accessControlLists: [{
          conditionEvaluation: { evaluationValue: "CONDITIONAL" },
        }],
      },
      // Duplicate of the first result, which the analyzer can repeat.
      {
        attachedResourceFullName:
          "//cloudresourcemanager.googleapis.com/projects/111",
        iamBinding: { role: "roles/editor", members: ["user:a@example.org"] },
      },
    ],
  },
};

/**
 * Resource Manager parents (every project and folder sits directly under the
 * organization) and a Cloud Asset search that places the test bucket in
 * project 111.
 */
/** Answers a directory user lookup for whichever email it asks about. */
const USER_ROUTE: Route = [
  /\/admin\/directory\/v1\/users\//,
  (url) => json(dirUser(decodeURIComponent(url.pathname.split("/").pop()!))),
];

const ANCESTRY_ROUTES: Route[] = [
  [
    /cloudresourcemanager\.googleapis\.com\/v3\/(projects|folders)\/[^/:]+$/,
    () => json({ parent: "organizations/1074415585513" }),
  ],
  [/:searchAllResources/, () =>
    json({
      results: [{
        name: "//storage.googleapis.com/projects/_/buckets/b",
        project: "projects/111",
        folders: [],
      }],
    })],
];

function bindingRoutes(
  overrides: { analysis?: unknown; calls?: string[] } = {},
): Route[] {
  return [
    ...ANCESTRY_ROUTES,
    USER_ROUTE,
    [/cloudasset\.googleapis\.com/, (url) => {
      overrides.calls?.push(url.search);
      return json(overrides.analysis ?? ANALYSIS);
    }],
    [
      /iam\.googleapis\.com\/v1\/roles\/editor/,
      () =>
        json({
          name: "roles/editor",
          title: "Editor",
          stage: "GA",
          includedPermissions: ["b.get", "a.get"],
        }),
    ],
    [
      /iam\.googleapis\.com\/v1\/roles\/viewer/,
      () =>
        json({
          name: "roles/viewer",
          title: "Viewer",
          stage: "GA",
          includedPermissions: ["a.get"],
        }),
    ],
    [
      /iam\.googleapis\.com\/v1\/organizations\/.*\/roles\/custom/,
      () => googleError(403, "no"),
    ],
    [/denypolicies/, (url) => {
      if (url.pathname.includes("projects%2F111")) {
        return json({
          policies: [{
            name: "policies/x/denypolicies/block-delete",
            displayName: "Block delete",
            rules: [{
              denyRule: {
                deniedPrincipals: ["principal://goog/subject/a@example.org"],
                exceptionPrincipals: [],
                deniedPermissions: ["compute.googleapis.com/instances.delete"],
              },
            }],
          }, {
            name: "policies/x/denypolicies/not-me",
            rules: [{
              denyRule: {
                deniedPrincipals: [
                  "principal://goog/subject/other@example.org",
                ],
                deniedPermissions: ["x.y.z"],
              },
            }],
          }],
        });
      }
      return json({});
    }],
  ];
}

Deno.test("collect_bindings parses direct and group-derived bindings", async () => {
  const calls: string[] = [];
  const { context, getWrittenResources } = makeCtx({
    routes: bindingRoutes({ calls }),
  });
  await model.methods.collect_bindings.execute(
    { principal: "a@example.org" },
    context,
  );

  const bindings = getWrittenResources().find((w) =>
    w.specName === "gcp_bindings"
  )!;
  assertEquals(bindings.name, dn("gcp_bindings", "a@example.org"));
  const rows = bindings.data.bindings as {
    role: string;
    via: string[];
    resourceType: string;
    condition: { expression: string } | null;
    conditionEvaluation: string | null;
  }[];
  // The repeated editor binding is dropped.
  assertEquals(rows.length, 3);
  assertEquals(rows.map((r) => [r.role, r.via, r.resourceType]), [
    ["roles/editor", ["direct"], "project"],
    ["roles/viewer", ["group:dev@example.org"], "organization"],
    [
      "organizations/1074415585513/roles/custom",
      ["direct"],
      "storage.googleapis.com",
    ],
  ]);
  assertEquals(rows[0].conditionEvaluation, "TRUE");
  assertEquals(
    rows[2].condition?.expression,
    "request.time < timestamp('2027-01-01T00:00:00Z')",
  );
  assertEquals((bindings.data.source as { status: string }).status, "ok");

  const query = new URLSearchParams(calls[0]);
  assertEquals(
    query.get("analysisQuery.identitySelector.identity"),
    "user:a@example.org",
  );
  assertEquals(query.get("analysisQuery.options.expandGroups"), "true");
  assertEquals(query.get("analysisQuery.options.outputGroupEdges"), "true");
});

Deno.test("collect_bindings writes sorted role permissions and lists the ones it could not read", async () => {
  const { context, getWrittenResources } = makeCtx({ routes: bindingRoutes() });
  await model.methods.collect_bindings.execute(
    { principal: "a@example.org" },
    context,
  );
  const defs = getWrittenResources().find((w) =>
    w.specName === "role_definitions"
  )!;
  const roles = defs.data.roles as {
    name: string;
    includedPermissions: string[];
    permissionCount: number;
  }[];
  assertEquals(roles.map((r) => r.name), ["roles/editor", "roles/viewer"]);
  assertEquals(roles[0].includedPermissions, ["a.get", "b.get"]);
  assertEquals(roles[0].permissionCount, 2);
  const failed = defs.data.failed as { role: string }[];
  assertEquals(failed.map((f) => f.role), [
    "organizations/1074415585513/roles/custom",
  ]);
  assertEquals((defs.data.source as { status: string }).status, "partial");
});

Deno.test("collect_bindings flags the deny policies that apply to the principal", async () => {
  const { context, getWrittenResources } = makeCtx({ routes: bindingRoutes() });
  await model.methods.collect_bindings.execute(
    { principal: "a@example.org" },
    context,
  );
  const denies = getWrittenResources().find((w) =>
    w.specName === "deny_policies"
  )!;
  assertEquals(denies.data.attachmentPoints, [
    "cloudresourcemanager.googleapis.com/organizations/1074415585513",
    "cloudresourcemanager.googleapis.com/projects/111",
  ]);
  const policies = denies.data.policies as {
    name: string;
    appliesToPrincipal: boolean;
  }[];
  assertEquals(
    policies.map((p) => [p.name.split("/").pop(), p.appliesToPrincipal]),
    [["block-delete", true], ["not-me", false]],
  );
});

Deno.test("a deny policy applies through a group the principal belongs to, unless excepted", async () => {
  const policy = (exception: string[]) => ({
    policies: [{
      name: "policies/x/denypolicies/p",
      rules: [{
        denyRule: {
          deniedPrincipals: ["principalSet://goog/group/dev@example.org"],
          exceptionPrincipals: exception,
          deniedPermissions: ["x.y.z"],
        },
      }],
    }],
  });
  const stored = {
    [dn("groups", "a@example.org")]: {
      principal: "a@example.org",
      fetchedAt: "2026-11-10T00:00:00.000Z",
      groups: [{
        email: "dev@example.org",
        id: "g1",
        name: "Dev",
        depth: 1,
        memberOf: "a@example.org",
      }],
      maxDepth: 5,
      source: SOURCE_OK,
    },
  };
  for (
    const [exception, expected] of [
      [[], true],
      [["principal://goog/subject/a@example.org"], false],
    ] as const
  ) {
    const { context, getWrittenResources } = makeCtx({
      stored,
      routes: [
        USER_ROUTE,
        [
          /cloudasset/,
          () =>
            json({
              mainAnalysis: { fullyExplored: true, analysisResults: [] },
            }),
        ],
        [/denypolicies/, () => json(policy([...exception]))],
      ],
    });
    await model.methods.collect_bindings.execute(
      { principal: "a@example.org" },
      context,
    );
    const denies = getWrittenResources().find((w) =>
      w.specName === "deny_policies"
    )!;
    assertEquals(
      (denies.data.policies as { appliesToPrincipal: boolean }[])[0]
        .appliesToPrincipal,
      expected,
    );
  }
});

Deno.test("collect_bindings marks an unexplored analysis partial and truncated", async () => {
  const { context, getWrittenResources } = makeCtx({
    routes: bindingRoutes({
      analysis: {
        mainAnalysis: {
          fullyExplored: false,
          analysisResults: [],
          nonCriticalErrors: [{ cause: "Permission denied on folders/9" }],
        },
      },
    }),
  });
  await model.methods.collect_bindings.execute(
    { principal: "a@example.org" },
    context,
  );
  const source = getWrittenResources().find((w) =>
    w.specName === "gcp_bindings"
  )!.data
    .source as { status: string; truncated: boolean; error: string };
  assertEquals(source.status, "partial");
  assertEquals(source.truncated, true);
  assertStringIncludes(source.error, "Permission denied on folders/9");
});

Deno.test("collect_bindings records a disabled Cloud Asset API, then fails", async () => {
  const { context, getWrittenResources } = makeCtx({
    routes: [USER_ROUTE, [
      /cloudasset/,
      () =>
        googleError(
          403,
          "Cloud Asset API has not been used in project jw-cd-appsvc before or it is disabled.",
        ),
    ]],
  });
  await assertRejects(
    () =>
      model.methods.collect_bindings.execute(
        { principal: "a@example.org" },
        context,
      ),
    Error,
    "Cloud Asset API has not been used",
  );
  const written = getWrittenResources();
  assertEquals(written.length, 1);
  assertEquals((written[0].data.source as { status: string }).status, "denied");
});

Deno.test("collect_bindings analyzes a group and a service account by prefix", async () => {
  const identities: string[] = [];
  for (const principal of ["group:dev@example.org", SA]) {
    const { context } = makeCtx({
      routes: [
        [/cloudasset/, (url) => {
          identities.push(
            url.searchParams.get("analysisQuery.identitySelector.identity") ??
              "",
          );
          return json({
            mainAnalysis: { fullyExplored: true, analysisResults: [] },
          });
        }],
        [/denypolicies/, () => json({})],
      ],
    });
    await model.methods.collect_bindings.execute({ principal }, context);
  }
  assertEquals(identities, ["group:dev@example.org", `serviceAccount:${SA}`]);
});

// =============================================================================
// diff_principals
// =============================================================================

function snapshot(
  who: string,
  parts: {
    groups?: { email: string; id: string }[];
    roles?: Record<string, unknown>[];
    bindings?: Record<string, unknown>[];
    denies?: Record<string, unknown>[];
    source?: Record<string, unknown>;
  },
): Record<string, Record<string, unknown>> {
  const meta = { principal: who, fetchedAt: "2026-11-10T00:00:00.000Z" };
  const source = parts.source ?? SOURCE_OK;
  return {
    [dn("groups", who)]: {
      ...meta,
      groups: (parts.groups ?? []).map((g) => ({
        ...g,
        name: g.email,
        depth: 1,
        memberOf: who,
      })),
      maxDepth: 5,
      source,
    },
    [dn("workspace_roles", who)]: { ...meta, roles: parts.roles ?? [], source },
    [dn("gcp_bindings", who)]: {
      ...meta,
      organizationId: "1074415585513",
      bindings: parts.bindings ?? [],
      source,
    },
    [dn("deny_policies", who)]: {
      ...meta,
      attachmentPoints: [],
      policies: parts.denies ?? [],
      source,
    },
  };
}

function wsRole(id: string, extra: Record<string, unknown> = {}) {
  return {
    roleAssignmentId: `ra-${id}`,
    roleId: id,
    roleName: `Role ${id}`,
    isSuperAdminRole: false,
    isSystemRole: false,
    privileges: [],
    scopeType: "CUSTOMER",
    orgUnitId: null,
    assignedTo: "x",
    assignedToGroup: null,
    via: "direct",
    ...extra,
  };
}

function binding(
  role: string,
  resource: string,
  via: string[],
  condition: string | null = null,
) {
  return {
    role,
    resource,
    resourceType: _internal.resourceTypeOf(resource),
    via,
    condition: condition ? { expression: condition, title: null } : null,
    conditionEvaluation: null,
  };
}

const ORG = "//cloudresourcemanager.googleapis.com/organizations/1074415585513";
const PROJECT = "//cloudresourcemanager.googleapis.com/projects/111";
const BUCKET = "//storage.googleapis.com/projects/_/buckets/b";

Deno.test("diff_principals sorts what is missing by how to fix it", async () => {
  const { context, getWrittenResources } = makeCtx({
    stored: {
      ...snapshot("ref@example.org", {
        groups: [{ email: "dev@example.org", id: "g1" }, {
          email: "ops@example.org",
          id: "g2",
        }],
        roles: [
          wsRole("r1", { assignedToGroup: "ops@example.org", via: "group" }),
          wsRole("r2"),
        ],
        bindings: [
          binding("roles/viewer", ORG, ["group:dev@example.org"]),
          binding("roles/editor", PROJECT, ["direct"]),
          binding("roles/storage.admin", BUCKET, ["direct"]),
        ],
      }),
      ...snapshot("new@example.org", {
        groups: [{ email: "all@example.org", id: "g3" }],
        bindings: [binding("roles/browser", PROJECT, ["direct"])],
      }),
    },
  });
  await model.methods.diff_principals.execute(
    { reference: "ref@example.org", candidate: "new@example.org" },
    context,
  );
  const [written] = getWrittenResources();
  assertEquals(written.specName, "access_diff");
  assertMatch(
    written.name,
    /^access_diff-ref@example\.org--vs--new@example\.org-[0-9a-f]{8}$/,
  );
  const diff = written.data as Record<string, any>;

  assertEquals(diff.complete, true);
  assertEquals(diff.groups.missing.map((g: { email: string }) => g.email), [
    "dev@example.org",
    "ops@example.org",
  ]);
  assertEquals(diff.groups.extra.map((g: { email: string }) => g.email), [
    "all@example.org",
  ]);

  // r1 comes through ops@, which the candidate would join; r2 needs a grant.
  assertEquals(diff.workspaceRoles.missing.length, 2);
  assertEquals(
    diff.workspaceRoles.missingNotCoveredByGroups.map((r: { roleId: string }) =>
      r.roleId
    ),
    ["r2"],
  );

  assertEquals(diff.gcpBindings.missing.length, 3);
  assertEquals(
    diff.gcpBindings.missing.map((
      b: { role: string; resolvedBy: string },
    ) => [b.role, b.resolvedBy]),
    [
      ["roles/viewer", "group:dev@example.org"],
      ["roles/editor", "direct-binding"],
      ["roles/storage.admin", "direct-binding"],
    ],
  );
  assertEquals(diff.gcpBindings.extra.map((b: { role: string }) => b.role), [
    "roles/browser",
  ]);

  const actions = diff.remediation.map((
    r: { action: string; target: string },
  ) => [r.action, r.target]);
  assertEquals(actions, [
    ["add-to-group", "dev@example.org"],
    ["add-to-group", "ops@example.org"],
    ["assign-workspace-role", "Role r2"],
    ["add-iam-binding", PROJECT],
    ["review", BUCKET],
  ]);
  const projectStep = diff.remediation.find((r: { target: string }) =>
    r.target === PROJECT
  );
  assertEquals(
    projectStep.swampType,
    "@swamp/gcp/cloudresourcemanager/projects",
  );
  assertEquals(projectStep.swampMethod, "add_iam_binding");
  assertEquals(diff.remediation[0].swampType, "@swamp/gcp/admin/members");
});

Deno.test("diff_principals treats a conditional binding as distinct from an unconditional one", async () => {
  const { context, getWrittenResources } = makeCtx({
    stored: {
      ...snapshot("ref@example.org", {
        bindings: [
          binding(
            "roles/editor",
            PROJECT,
            ["direct"],
            "request.time < timestamp('2030-01-01T00:00:00Z')",
          ),
        ],
      }),
      ...snapshot("new@example.org", {
        bindings: [binding("roles/editor", PROJECT, ["direct"])],
      }),
    },
  });
  await model.methods.diff_principals.execute(
    { reference: "ref@example.org", candidate: "new@example.org" },
    context,
  );
  const diff = getWrittenResources()[0].data as Record<string, any>;
  assertEquals(diff.gcpBindings.missing.length, 1);
  assertEquals(diff.gcpBindings.extra.length, 1);
});

Deno.test("diff_principals finds nothing missing for identical access", async () => {
  const same = {
    groups: [{ email: "dev@example.org", id: "g1" }],
    roles: [wsRole("r1")],
    bindings: [binding("roles/editor", PROJECT, ["direct"])],
  };
  const { context, getWrittenResources } = makeCtx({
    stored: {
      ...snapshot("ref@example.org", same),
      ...snapshot("new@example.org", same),
    },
  });
  await model.methods.diff_principals.execute(
    { reference: "ref@example.org", candidate: "new@example.org" },
    context,
  );
  const diff = getWrittenResources()[0].data as Record<string, any>;
  assertEquals(diff.remediation, []);
  assertEquals(diff.groups.missing, []);
  assertEquals(diff.complete, true);
});

Deno.test("diff_principals and the collect methods log their outcome", async () => {
  const ref = {
    groups: [{ email: "dev@example.org", id: "g1" }],
    roles: [wsRole("r1")],
    bindings: [binding("roles/editor", PROJECT, ["direct"])],
  };
  const { context, getLogsByLevel } = makeCtx({
    stored: {
      ...snapshot("ref@example.org", ref),
      ...snapshot("new@example.org", { groups: [], roles: [], bindings: [] }),
    },
  });
  await model.methods.diff_principals.execute(
    { reference: "ref@example.org", candidate: "new@example.org" },
    context,
  );
  const line = getLogsByLevel("info").find((l: { message: string }) =>
    l.message.startsWith("{candidate} lacks")
  ) as
    | { message: string; args?: unknown[]; props?: Record<string, unknown> }
    | undefined;
  assertEquals(line !== undefined, true);
  const fields = JSON.stringify(line);
  for (
    const want of ['"groups":1', '"roles":1', '"bindings":1', "new@example.org"]
  ) {
    assertStringIncludes(fields, want);
  }
  const { context: c2, getLogsByLevel: logs2 } = makeCtx({
    routes: [USER_ROUTE],
  });
  await model.methods.resolve_principal.execute(
    { principal: "a@example.org" },
    c2,
  );
  assertEquals(
    logs2("info").some((l: { message: string }) =>
      l.message === "{what}: {status}" && JSON.stringify(l).includes('"ok"')
    ),
    true,
  );
});

Deno.test("diff_principals reports deny policies that apply to only one side", async () => {
  const deny = (name: string, applies: boolean) => ({
    name,
    displayName: null,
    attachmentPoint: "cloudresourcemanager.googleapis.com/projects/111",
    appliesToPrincipal: applies,
    rules: [],
  });
  const { context, getWrittenResources } = makeCtx({
    stored: {
      ...snapshot("ref@example.org", {
        denies: [deny("p/a", true), deny("p/b", false)],
      }),
      ...snapshot("new@example.org", { denies: [deny("p/c", true)] }),
    },
  });
  await model.methods.diff_principals.execute(
    { reference: "ref@example.org", candidate: "new@example.org" },
    context,
  );
  const diff = getWrittenResources()[0].data as Record<string, any>;
  assertEquals(diff.denyPolicies, {
    referenceOnly: ["p/a"],
    candidateOnly: ["p/c"],
  });
  assertEquals(diff.remediation.map((r: { action: string }) => r.action), [
    "review",
  ]);
});

Deno.test("diff_principals says so when a source is partial", async () => {
  const { context, getWrittenResources } = makeCtx({
    stored: {
      ...snapshot("ref@example.org", {}),
      ...snapshot("new@example.org", {
        source: { status: "partial", error: "cut short", truncated: true },
      }),
    },
  });
  await model.methods.diff_principals.execute(
    { reference: "ref@example.org", candidate: "new@example.org" },
    context,
  );
  const diff = getWrittenResources()[0].data as Record<string, any>;
  assertEquals(diff.complete, false);
  assert(
    diff.warnings.some((w: string) =>
      w.startsWith("new@example.org: groups is partial (cut short)")
    ),
  );
});

Deno.test("diff_principals warns about collections that were never run", async () => {
  const stored = snapshot("ref@example.org", {});
  const { context, getWrittenResources } = makeCtx({ stored });
  await model.methods.diff_principals.execute(
    { reference: "ref@example.org", candidate: "new@example.org" },
    context,
  );
  const diff = getWrittenResources()[0].data as Record<string, any>;
  assertEquals(diff.complete, false);
  assertEquals(
    diff.warnings.filter((w: string) => w.includes("has not been collected"))
      .length,
    4,
  );
});

Deno.test("diff_principals rejects comparing a principal with itself", async () => {
  const { context } = makeCtx();
  await assertRejects(
    () =>
      model.methods.diff_principals.execute(
        { reference: "a@example.org", candidate: "A@example.org" },
        context,
      ),
    Error,
    "same principal",
  );
});

// =============================================================================
// Pre-flight checks
// =============================================================================

type CheckContext = Parameters<
  typeof model.checks["delegation-token"]["execute"]
>[0];

function checkCtx(
  fetchFn: typeof fetch,
  methodName: string,
  globals: Record<string, unknown> = {},
): CheckContext {
  return {
    globalArgs: model.globalArguments.parse({ ...BASE_GLOBALS, ...globals }),
    logger: { info: () => {}, warn: () => {} },
    methodName,
    fetchFn,
    sleepFn: () => Promise.resolve(),
  } as unknown as CheckContext;
}

Deno.test("delegation-token passes when the token carries the requested scopes", async () => {
  const fetchFn = router([
    ...AUTH_ROUTES,
    [/tokeninfo/, () =>
      json({
        scope:
          "https://www.googleapis.com/auth/admin.directory.user.readonly https://www.googleapis.com/auth/admin.directory.group.readonly",
      })],
  ]);
  const result = await model.checks["delegation-token"].execute(
    checkCtx(fetchFn, "collect_groups"),
  );
  assertEquals(result, { pass: true });
});

Deno.test("delegation-token fails with the delegation hint when scopes are not authorized", async () => {
  const fetchFn = router([
    [/iamcredentials/, () => json({ signedJwt: "signed.jwt" })],
    [
      /oauth2\.googleapis\.com\/token$/,
      () => json({ error: "unauthorized_client" }, 401),
    ],
  ]);
  const result = await model.checks["delegation-token"].execute(
    checkCtx(fetchFn, "collect_workspace_roles"),
  );
  assertEquals(result.pass, false);
  assertStringIncludes(result.errors![0], "rolemanagement.readonly");
  assertStringIncludes(result.errors![0], "Domain-wide delegation");
});

Deno.test("delegation-token fails when the token lacks a requested scope", async () => {
  const fetchFn = router([
    ...AUTH_ROUTES,
    [/tokeninfo/, () => json({ scope: "email" })],
  ]);
  const result = await model.checks["delegation-token"].execute(
    checkCtx(fetchFn, "collect_groups"),
  );
  assertEquals(result.pass, false);
  assertStringIncludes(result.errors![0], "missing scopes");
});

Deno.test("caller-credentials passes with a token and fails without one", async () => {
  const ok = await model.checks["caller-credentials"].execute(
    checkCtx(router([]), "collect_bindings"),
  );
  assertEquals(ok, { pass: true });

  const original = Deno.env.get("GCP_ACCESS_TOKEN");
  Deno.env.delete("GCP_ACCESS_TOKEN");
  try {
    const ctx = {
      ...checkCtx(router([]), "collect_bindings", { accessToken: undefined }),
      commandFn: () => Promise.resolve({ code: 1, stdout: "", stderr: "x" }),
    } as unknown as CheckContext;
    const failed = await model.checks["caller-credentials"].execute(ctx);
    assertEquals(failed.pass, false);
  } finally {
    if (original !== undefined) Deno.env.set("GCP_ACCESS_TOKEN", original);
  }
});

Deno.test("checks apply to the methods that need them and not to diff_principals", () => {
  assertEquals(model.checks["delegation-token"].appliesTo, [
    "resolve_principal",
    "collect_groups",
    "collect_workspace_roles",
  ]);
  assertEquals(model.checks["caller-credentials"].appliesTo, [
    "collect_bindings",
  ]);
});

// =============================================================================
// HTTP retry
// =============================================================================

Deno.test("transient 503 responses are retried with backoff", async () => {
  let attempts = 0;
  const sleeps: number[] = [];
  const { context, getWrittenResources } = makeCtx({
    routes: [[/\/users\//, () => {
      attempts++;
      return attempts < 3
        ? googleError(503, "try later")
        : json(dirUser("a@example.org"));
    }]],
  });
  await model.methods.resolve_principal.execute(
    { principal: "a@example.org" },
    {
      ...context,
      sleepFn: (ms: number) => {
        sleeps.push(ms);
        return Promise.resolve();
      },
    } as unknown as Ctx,
  );
  assertEquals(attempts, 3);
  assertEquals(sleeps, [500, 1000]);
  assertEquals(getWrittenResources().length, 1);
});

// =============================================================================
// Rate limiting
// =============================================================================

Deno.test("deny-policy reads stay under policyReadsPerMinute", async () => {
  let clock = Date.UTC(2026, 10, 10, 12, 0, 0);
  const start = clock;
  const sleeps: number[] = [];
  const stamps: number[] = [];
  const analysis = {
    mainAnalysis: {
      fullyExplored: true,
      analysisResults: [1, 2, 3, 4].map((n) => ({
        attachedResourceFullName:
          `//cloudresourcemanager.googleapis.com/projects/${n}`,
        iamBinding: { role: "roles/viewer", members: ["user:a@example.org"] },
      })),
    },
  };
  const { context, getWrittenResources } = makeCtx({
    globals: { policyReadsPerMinute: 2 },
    stored: {
      [dn("groups", "a@example.org")]: {
        principal: "a@example.org",
        fetchedAt: "2026-11-10T00:00:00.000Z",
        groups: [],
        maxDepth: 5,
        source: SOURCE_OK,
      },
    },
    routes: [
      USER_ROUTE,
      ...ANCESTRY_ROUTES,
      [/cloudasset/, () => json(analysis)],
      [
        /iam\.googleapis\.com\/v1\/roles\/viewer/,
        () => json({ name: "roles/viewer", includedPermissions: [] }),
      ],
      [/denypolicies/, () => {
        stamps.push(clock);
        return json({});
      }],
    ],
  });
  await model.methods.collect_bindings.execute({ principal: "a@example.org" }, {
    ...context,
    nowFn: () => clock,
    sleepFn: (ms: number) => {
      sleeps.push(ms);
      clock += ms;
      return Promise.resolve();
    },
  } as unknown as Ctx);

  // The organization plus four projects: five reads at two per minute need
  // two full-minute waits, and every read still happens.
  assertEquals(stamps.length, 5);
  assertEquals(sleeps, [60_000, 60_000]);
  assert(clock - start >= 120_000);
  const denies = getWrittenResources().find((w) =>
    w.specName === "deny_policies"
  )!;
  assertEquals((denies.data.source as { status: string }).status, "ok");
});

Deno.test("a 429 backs off for seconds, not milliseconds", async () => {
  let attempts = 0;
  const sleeps: number[] = [];
  const { context } = makeCtx({
    routes: [[/\/users\//, () => {
      attempts++;
      return attempts < 2
        ? googleError(429, "Quota exceeded")
        : json(dirUser("a@example.org"));
    }]],
  });
  await model.methods.resolve_principal.execute(
    { principal: "a@example.org" },
    {
      ...context,
      sleepFn: (ms: number) => {
        sleeps.push(ms);
        return Promise.resolve();
      },
    } as unknown as Ctx,
  );
  assertEquals(sleeps, [5000]);
});

// =============================================================================
// diff_principals: nested groups
// =============================================================================

Deno.test("diff_principals asks to join only the groups the reference is in directly", async () => {
  const refSnapshot = snapshot("ref@example.org", {
    groups: [{ email: "dev@example.org", id: "g1" }],
  });
  const groupsKey = dn("groups", "ref@example.org");
  (refSnapshot[groupsKey].groups as Record<string, unknown>[]).push({
    email: "all@example.org",
    id: "g2",
    name: "All",
    depth: 2,
    memberOf: "dev@example.org",
  });
  const { context, getWrittenResources } = makeCtx({
    stored: { ...refSnapshot, ...snapshot("new@example.org", {}) },
  });
  await model.methods.diff_principals.execute(
    { reference: "ref@example.org", candidate: "new@example.org" },
    context,
  );
  const diff = getWrittenResources()[0].data as Record<string, any>;
  assertEquals(diff.groups.missing.length, 2);
  assertEquals(
    diff.remediation.map((r: { target: string }) => r.target),
    ["dev@example.org"],
  );
});

// =============================================================================
// apply_diff
// =============================================================================

const GRANT_DIFF = {
  reference: "ref@example.org",
  candidate: "new@example.org",
  generatedAt: "2026-11-10T12:00:00.000Z",
  complete: true,
  warnings: [] as string[],
  groups: {
    missing: [
      {
        email: "dev@example.org",
        id: "g1",
        name: "Dev",
        depth: 1,
        memberOf: "ref@example.org",
      },
      {
        email: "all@example.org",
        id: "g2",
        name: "All",
        depth: 2,
        memberOf: "dev@example.org",
      },
    ],
    extra: [],
  },
  workspaceRoles: {
    missing: [wsRole("r2", { scopeType: "ORG_UNIT", orgUnitId: "ou1" })],
    missingNotCoveredByGroups: [
      wsRole("r2", { scopeType: "ORG_UNIT", orgUnitId: "ou1" }),
    ],
    extra: [],
  },
  gcpBindings: {
    missing: [] as Record<string, unknown>[],
    missingNotCoveredByGroups: [
      {
        role: "roles/editor",
        resource: PROJECT,
        resourceType: "project",
        condition: null,
        conditionTitle: null,
        via: ["direct"],
        resolvedBy: "direct-binding",
      },
      {
        role: "roles/viewer",
        resource: PROJECT,
        resourceType: "project",
        condition: "request.time < timestamp('2030-01-01T00:00:00Z')",
        conditionTitle: "until 2030",
        via: ["direct"],
        resolvedBy: "direct-binding",
      },
      {
        role: "roles/storage.admin",
        resource: BUCKET,
        resourceType: "storage.googleapis.com",
        condition: null,
        conditionTitle: null,
        via: ["direct"],
        resolvedBy: "direct-binding",
      },
    ],
    extra: [],
  },
  denyPolicies: { referenceOnly: [], candidateOnly: [] },
  remediation: [],
};

async function storedGrantDiff(overrides: Record<string, unknown> = {}) {
  const name = await _internal.pairName(
    "access_diff",
    "ref@example.org",
    "new@example.org",
  );
  return { [name]: { ...GRANT_DIFF, ...overrides } };
}

const APPLY_ARGS = {
  reference: "ref@example.org",
  candidate: "new@example.org",
};

type Call = { method: string; url: string; body: unknown };

/** Routes for an apply run, recording every write-capable request. */
function applyRoutes(
  calls: Call[],
  options: {
    memberStatus?: number;
    existingRoles?: Record<string, unknown>[];
    policy?: Record<string, unknown>;
    setStatuses?: number[];
  } = {},
): Route[] {
  const setStatuses = [...(options.setStatuses ?? [])];
  const record = (url: URL, init?: RequestInit) =>
    calls.push({
      method: init?.method ?? "GET",
      url: `${url.host}${url.pathname}`,
      body: init?.body ? JSON.parse(String(init.body)) : null,
    });
  return [
    [/\/groups\/[^/]+\/members$/, (url, init) => {
      record(url, init);
      return options.memberStatus === 409
        ? googleError(409, "Member already exists.")
        : options.memberStatus === 403
        ? googleError(403, "Not Authorized")
        : json({ email: "new@example.org", role: "MEMBER" });
    }],
    [/\/users\/new%40example\.org/, () => json(dirUser("new@example.org"))],
    [/\/roleassignments\?/, () => json({ items: options.existingRoles ?? [] })],
    [/\/roleassignments$/, (url, init) => {
      record(url, init);
      return json({ roleAssignmentId: "new" });
    }],
    [/:getIamPolicy$/, (url, init) => {
      record(url, init);
      return json(options.policy ?? { version: 3, etag: "e1", bindings: [] });
    }],
    [/:setIamPolicy$/, (url, init) => {
      record(url, init);
      const status = setStatuses.shift() ?? 200;
      return status === 200 ? json({}) : googleError(status, "etag mismatch");
    }],
  ];
}

Deno.test("apply_diff is a dry run unless told otherwise", async () => {
  const calls: Call[] = [];
  const { context, getWrittenResources } = makeCtx({
    stored: await storedGrantDiff(),
    routes: applyRoutes(calls),
  });
  await model.methods.apply_diff.execute(
    {
      ...APPLY_ARGS,
      dryRun: true,
      include: ["groups", "workspaceRoles", "iamBindings"],
      allowIncomplete: false,
    },
    context,
  );
  const writes = calls.filter((c) =>
    c.method === "POST" && !c.url.endsWith(":getIamPolicy")
  );
  assertEquals(writes, []);
  const result = getWrittenResources()[0];
  assertEquals(result.specName, "grant_result");
  assertMatch(
    result.name,
    /^grant_result-ref@example\.org--vs--new@example\.org-[0-9a-f]{8}$/,
  );
  const data = result.data as Record<string, any>;
  assertEquals(data.dryRun, true);
  assertEquals(
    data.items.map((
      i: { kind: string; outcome: string },
    ) => [i.kind, i.outcome]),
    [
      ["group", "would-grant"],
      ["workspace-role", "would-grant"],
      ["iam-binding", "would-grant"],
      ["iam-binding", "would-grant"],
      ["iam-binding", "skipped"],
    ],
  );
  assertEquals(data.summary.wouldGrant, 4);
  assertEquals(data.summary.skipped, 1);
});

Deno.test("apply_diff joins only direct groups, assigns roles and writes one policy per resource", async () => {
  const calls: Call[] = [];
  const { context, getWrittenResources } = makeCtx({
    stored: await storedGrantDiff(),
    routes: applyRoutes(calls),
  });
  await model.methods.apply_diff.execute(
    {
      ...APPLY_ARGS,
      dryRun: false,
      include: ["groups", "workspaceRoles", "iamBindings"],
      allowIncomplete: false,
    },
    context,
  );

  const member = calls.find((c) =>
    c.url.endsWith("/groups/dev%40example.org/members")
  )!;
  assertEquals(member.body, {
    email: "new@example.org",
    role: "MEMBER",
    type: "USER",
  });
  assertEquals(calls.some((c) => c.url.includes("all%40example.org")), false);

  const role = calls.find((c) =>
    c.url.endsWith("/roleassignments") && c.method === "POST"
  )!;
  assertEquals(role.body, {
    roleId: "r2",
    assignedTo: "id-new@example.org",
    scopeType: "ORG_UNIT",
    orgUnitId: "ou1",
  });

  const sets = calls.filter((c) => c.url.endsWith(":setIamPolicy"));
  assertEquals(sets.length, 1);
  const policy = (sets[0].body as {
    policy: { version: number; etag: string; bindings: any[] };
  }).policy;
  assertEquals(policy.version, 3);
  assertEquals(policy.etag, "e1");
  assertEquals(policy.bindings, [
    { role: "roles/editor", members: ["user:new@example.org"] },
    {
      role: "roles/viewer",
      members: ["user:new@example.org"],
      condition: {
        title: "until 2030",
        expression: "request.time < timestamp('2030-01-01T00:00:00Z')",
      },
    },
  ]);

  const data = getWrittenResources()[0].data as Record<string, any>;
  assertEquals(data.summary.granted, 4);
  assertEquals(data.summary.skipped, 1);
  assertEquals(data.dryRun, false);
});

Deno.test("apply_diff leaves existing grants alone", async () => {
  const calls: Call[] = [];
  const { context, getWrittenResources } = makeCtx({
    stored: await storedGrantDiff(),
    routes: applyRoutes(calls, {
      memberStatus: 409,
      existingRoles: [{
        roleId: "r2",
        scopeType: "ORG_UNIT",
        orgUnitId: "ou1",
      }],
      policy: {
        version: 3,
        etag: "e1",
        bindings: [
          {
            role: "roles/editor",
            members: ["user:new@example.org", "user:x@example.org"],
          },
          {
            role: "roles/viewer",
            members: ["user:new@example.org"],
            condition: {
              title: "t",
              expression: "request.time < timestamp('2030-01-01T00:00:00Z')",
            },
          },
        ],
      },
    }),
  });
  await model.methods.apply_diff.execute(
    {
      ...APPLY_ARGS,
      dryRun: false,
      include: ["groups", "workspaceRoles", "iamBindings"],
      allowIncomplete: false,
    },
    context,
  );
  assertEquals(calls.filter((c) => c.url.endsWith(":setIamPolicy")), []);
  assertEquals(
    calls.filter((c) =>
      c.url.endsWith("/roleassignments") && c.method === "POST"
    ),
    [],
  );
  const data = getWrittenResources()[0].data as Record<string, any>;
  assertEquals(data.summary.alreadyPresent, 4);
  assertEquals(data.summary.granted, 0);
});

Deno.test("apply_diff adds the member to an existing binding instead of duplicating it", async () => {
  const calls: Call[] = [];
  const { context } = makeCtx({
    stored: await storedGrantDiff(),
    routes: applyRoutes(calls, {
      policy: {
        version: 3,
        etag: "e9",
        bindings: [{ role: "roles/editor", members: ["user:x@example.org"] }],
      },
    }),
  });
  await model.methods.apply_diff.execute(
    {
      ...APPLY_ARGS,
      dryRun: false,
      include: ["iamBindings"],
      allowIncomplete: false,
    },
    context,
  );
  const set = calls.find((c) => c.url.endsWith(":setIamPolicy"))!;
  const bindings =
    (set.body as { policy: { bindings: any[] } }).policy.bindings;
  assertEquals(bindings[0], {
    role: "roles/editor",
    members: ["user:x@example.org", "user:new@example.org"],
  });
  assertEquals(bindings.length, 2);
});

Deno.test("apply_diff rereads and retries once when the policy etag is stale", async () => {
  const calls: Call[] = [];
  const { context, getWrittenResources } = makeCtx({
    stored: await storedGrantDiff(),
    routes: applyRoutes(calls, { setStatuses: [409, 200] }),
  });
  await model.methods.apply_diff.execute(
    {
      ...APPLY_ARGS,
      dryRun: false,
      include: ["iamBindings"],
      allowIncomplete: false,
    },
    context,
  );
  assertEquals(calls.filter((c) => c.url.endsWith(":getIamPolicy")).length, 2);
  assertEquals(calls.filter((c) => c.url.endsWith(":setIamPolicy")).length, 2);
  assertEquals(
    (getWrittenResources()[0].data as Record<string, any>).summary.granted,
    2,
  );
});

Deno.test("apply_diff records a denied grant, writes the result, then fails", async () => {
  const calls: Call[] = [];
  const { context, getWrittenResources } = makeCtx({
    stored: await storedGrantDiff(),
    routes: applyRoutes(calls, { memberStatus: 403 }),
  });
  await assertRejects(
    () =>
      model.methods.apply_diff.execute(
        {
          ...APPLY_ARGS,
          dryRun: false,
          include: ["groups"],
          allowIncomplete: false,
        },
        context,
      ),
    Error,
    "1 of 1 grants did not apply",
  );
  const items = (getWrittenResources()[0].data as Record<string, any>).items;
  assertEquals(items[0].outcome, "denied");
  assertStringIncludes(items[0].error, "Not Authorized");
});

Deno.test("apply_diff reports a delegation failure per grant, not a crash", async () => {
  const { context, getWrittenResources } = makeCtx({
    stored: await storedGrantDiff(),
    routes: [
      [
        /oauth2\.googleapis\.com\/token$/,
        () => json({ error: "unauthorized_client" }, 401),
      ],
    ],
  });
  await assertRejects(
    () =>
      model.methods.apply_diff.execute(
        {
          ...APPLY_ARGS,
          dryRun: false,
          include: ["groups", "workspaceRoles"],
          allowIncomplete: false,
        },
        context,
      ),
    Error,
    "did not apply",
  );
  const items = (getWrittenResources()[0].data as Record<string, any>).items;
  assertEquals(items.map((i: { outcome: string }) => i.outcome), [
    "denied",
    "denied",
  ]);
  // The bare candidate email is looked up first, so the lookup scopes fail.
  assertStringIncludes(items[1].error, "Domain-wide delegation");
});

Deno.test("apply_diff include limits which kinds are applied", async () => {
  const calls: Call[] = [];
  const { context, getWrittenResources } = makeCtx({
    stored: await storedGrantDiff(),
    routes: applyRoutes(calls),
  });
  await model.methods.apply_diff.execute(
    {
      ...APPLY_ARGS,
      dryRun: false,
      include: ["groups"],
      allowIncomplete: false,
    },
    context,
  );
  assertEquals(calls.length, 1);
  const items = (getWrittenResources()[0].data as Record<string, any>).items;
  assertEquals(items.length, 1);
});

Deno.test("apply_diff refuses an incomplete diff unless allowed", async () => {
  const stored = await storedGrantDiff({
    complete: false,
    warnings: ["new@example.org: groups is denied (scope)"],
  });
  const { context } = makeCtx({ stored, routes: applyRoutes([]) });
  await assertRejects(
    () =>
      model.methods.apply_diff.execute(
        {
          ...APPLY_ARGS,
          dryRun: true,
          include: ["groups"],
          allowIncomplete: false,
        },
        context,
      ),
    Error,
    "The diff is incomplete",
  );
  const { context: allowed, getWrittenResources } = makeCtx({
    stored,
    routes: applyRoutes([]),
  });
  await model.methods.apply_diff.execute(
    { ...APPLY_ARGS, dryRun: true, include: ["groups"], allowIncomplete: true },
    allowed,
  );
  assertEquals(getWrittenResources().length, 1);
});

Deno.test("apply_diff needs a stored diff and two different principals", async () => {
  const { context } = makeCtx();
  await assertRejects(
    () =>
      model.methods.apply_diff.execute(
        {
          ...APPLY_ARGS,
          dryRun: true,
          include: ["groups"],
          allowIncomplete: false,
        },
        context,
      ),
    Error,
    "Run diff_principals first",
  );
  await assertRejects(
    () =>
      model.methods.apply_diff.execute(
        {
          reference: "a@example.org",
          candidate: "A@example.org",
          dryRun: true,
          include: ["groups"],
          allowIncomplete: false,
        },
        context,
      ),
    Error,
    "same principal",
  );
});

Deno.test("apply_diff defaults to a dry run of every kind", () => {
  const parsed = model.methods.apply_diff.arguments.parse(APPLY_ARGS);
  assertEquals(parsed.dryRun, true);
  assertEquals(parsed.include, ["groups", "workspaceRoles", "iamBindings"]);
  assertEquals(parsed.allowIncomplete, false);
});

Deno.test("write scopes are never readonly variants", () => {
  const scopes = _internal.workspaceScopes(
    model.globalArguments.parse(BASE_GLOBALS),
  );
  assertEquals(
    scopes.groupMembers.endsWith("admin.directory.group.member"),
    true,
  );
  assertEquals(
    scopes.rolesWrite.endsWith("admin.directory.rolemanagement"),
    true,
  );
});

/** IAM serviceAccounts.get for SA, returning its numeric uniqueId. */
const SA_IAM_ROUTE: Route = [
  /iam\.googleapis\.com\/v1\/projects\/-\/serviceAccounts\//,
  () => json({ email: SA, uniqueId: "1234567890" }),
];

Deno.test("apply_diff assigns Workspace roles to a service account by its IAM uniqueId", async () => {
  const name = await _internal.pairName("access_diff", "ref@example.org", SA);
  const listed: URLSearchParams[] = [];
  const posted: unknown[] = [];
  const { context, getWrittenResources } = makeCtx({
    stored: { [name]: { ...GRANT_DIFF, candidate: SA } },
    routes: [
      SA_IAM_ROUTE,
      [/\/roleassignments\?/, (url) => {
        listed.push(url.searchParams);
        // The customer's assignments: someone else holds r2 in ou1.
        return json({
          items: [{
            roleId: "r2",
            assignedTo: "999",
            scopeType: "ORG_UNIT",
            orgUnitId: "ou1",
          }],
        });
      }],
      [/\/roleassignments$/, (_url, init) => {
        posted.push(JSON.parse(String(init?.body)));
        return json({ roleAssignmentId: "new" });
      }],
    ],
  });
  await model.methods.apply_diff.execute(
    {
      reference: "ref@example.org",
      candidate: SA,
      dryRun: false,
      include: ["workspaceRoles"],
    },
    context,
  );
  // roleAssignments.list takes userKey only for users and groups.
  assertEquals(listed[0].get("userKey"), null);
  assertEquals(posted, [{
    roleId: "r2",
    assignedTo: "1234567890",
    scopeType: "ORG_UNIT",
    orgUnitId: "ou1",
  }]);
  const items = (getWrittenResources()[0].data as Record<string, any>).items;
  assertEquals(items.map((i: { outcome: string }) => i.outcome), ["granted"]);
});

Deno.test("apply_diff finds a role a service account already holds", async () => {
  const name = await _internal.pairName("access_diff", "ref@example.org", SA);
  const posted: unknown[] = [];
  const { context, getWrittenResources } = makeCtx({
    stored: { [name]: { ...GRANT_DIFF, candidate: SA } },
    routes: [
      SA_IAM_ROUTE,
      [/\/roleassignments\?/, () =>
        json({
          items: [{
            roleId: "r2",
            assignedTo: "1234567890",
            scopeType: "ORG_UNIT",
            orgUnitId: "ou1",
          }],
        })],
      [/\/roleassignments$/, (_url, init) => {
        posted.push(JSON.parse(String(init?.body)));
        return json({});
      }],
    ],
  });
  await model.methods.apply_diff.execute(
    {
      reference: "ref@example.org",
      candidate: SA,
      dryRun: false,
      include: ["workspaceRoles"],
    },
    context,
  );
  assertEquals(posted, []);
  const items = (getWrittenResources()[0].data as Record<string, any>).items;
  assertEquals(items.map((i: { outcome: string }) => i.outcome), [
    "already-present",
  ]);
});

Deno.test("collect_workspace_roles reads a service account's direct and group role assignments", async () => {
  const listed: URLSearchParams[] = [];
  const { context, getWrittenResources } = makeCtx({
    stored: {
      [dn("groups", SA)]: {
        principal: SA,
        fetchedAt: "2026-11-10T00:00:00.000Z",
        groups: [{
          email: "deployers@example.org",
          id: "g-deploy",
          name: "Deployers",
          depth: 1,
          memberOf: SA,
        }],
        maxDepth: 5,
        source: SOURCE_OK,
      },
    },
    routes: [
      SA_IAM_ROUTE,
      [/\/customer\/my_customer\/roles\?/, () =>
        json({
          items: [
            { roleId: "r1", roleName: "User Management", rolePrivileges: [] },
            { roleId: "r2", roleName: "Help Desk", rolePrivileges: [] },
          ],
        })],
      [/\/roleassignments\?/, (url) => {
        listed.push(url.searchParams);
        return json({
          items: [
            {
              roleAssignmentId: "a1",
              roleId: "r1",
              assignedTo: "1234567890",
              scopeType: "CUSTOMER",
            },
            {
              roleAssignmentId: "a2",
              roleId: "r2",
              assignedTo: "g-deploy",
              scopeType: "CUSTOMER",
            },
            {
              roleAssignmentId: "a3",
              roleId: "r2",
              assignedTo: "someone-else",
              scopeType: "CUSTOMER",
            },
          ],
        });
      }],
    ],
  });
  await model.methods.collect_workspace_roles.execute(
    { principal: SA },
    context,
  );
  assertEquals(listed[0].get("userKey"), null);
  const written = getWrittenResources()[0];
  const roles = written.data.roles as {
    roleName: string;
    via: string;
    assignedToGroup: string | null;
  }[];
  assertEquals(roles.map((r) => [r.roleName, r.via, r.assignedToGroup]), [
    ["User Management", "direct", null],
    ["Help Desk", "group", "deployers@example.org"],
  ]);
  assertEquals(written.data.source, SOURCE_OK);
});

Deno.test("collect_workspace_roles records an error, not skipped, when a service account's uniqueId cannot be read", async () => {
  const { context, getWrittenResources } = makeCtx({
    routes: [[
      /iam\.googleapis\.com\/v1\/projects\/-\/serviceAccounts\//,
      () => googleError(403, "iam.serviceAccounts.get denied"),
    ]],
  });
  await assertRejects(
    () =>
      model.methods.collect_workspace_roles.execute(
        { principal: SA },
        context,
      ),
    Error,
    "Workspace role collection failed",
  );
  assertEquals(
    (getWrittenResources()[0].data.source as { status: string }).status,
    "denied",
  );
});

// =============================================================================
// Review fixes
// =============================================================================

function principalDoc(
  email: string,
  type: "user" | "group" | "serviceAccount",
  extra: Record<string, unknown> = {},
) {
  return {
    principal: email,
    fetchedAt: "2026-11-10T00:00:00.000Z",
    type,
    identity: `${type}:${email}`,
    directoryId: `id-${email}`,
    customerId: type === "user" ? "C0test" : null,
    displayName: null,
    isSuperAdmin: null,
    isDelegatedAdmin: null,
    suspended: null,
    orgUnitPath: null,
    source: SOURCE_OK,
    ...extra,
  };
}

function groupsDoc(email: string, groups: string[] = []) {
  return {
    principal: email,
    fetchedAt: "2026-11-10T00:00:00.000Z",
    groups: groups.map((g, i) => ({
      email: g,
      id: `g${i}`,
      name: g,
      depth: 1,
      memberOf: email,
    })),
    maxDepth: 5,
    source: SOURCE_OK,
  };
}

const EMPTY_ANALYSIS: Route = [
  /:analyzeIamPolicy/,
  () => json({ mainAnalysis: { fullyExplored: true, analysisResults: [] } }),
];

function denyDoc(written: { specName: string; data: any }[]) {
  return written.find((w) => w.specName === "deny_policies")!.data as {
    attachmentPoints: string[];
    policies: { name: string; appliesToPrincipal: boolean }[];
    source: { status: string; error: string | null };
  };
}

Deno.test("collect_bindings analyzes a bare group email as the group resolve_principal found", async () => {
  const identities: string[] = [];
  const calls: string[] = [];
  const { context, getWrittenResources } = makeCtx({
    calls,
    stored: {
      [dn("principal", "team@example.org")]: principalDoc(
        "team@example.org",
        "group",
      ),
      [dn("groups", "team@example.org")]: groupsDoc("team@example.org"),
    },
    routes: [
      [/:analyzeIamPolicy/, (url) => {
        identities.push(
          url.searchParams.get("analysisQuery.identitySelector.identity") ?? "",
        );
        return json({
          mainAnalysis: { fullyExplored: true, analysisResults: [] },
        });
      }],
      [/denypolicies/, () =>
        json({
          policies: [{
            name: "policies/x/denypolicies/team",
            rules: [{
              denyRule: {
                deniedPrincipals: [
                  "principalSet://goog/group/team@example.org",
                ],
                deniedPermissions: ["x.y.z"],
              },
            }],
          }],
        })],
    ],
  });
  await model.methods.collect_bindings.execute(
    { principal: "team@example.org" },
    context,
  );
  assertEquals(identities, ["group:team@example.org"]);
  assertEquals(calls.some((c) => c.includes("/users/")), false);
  const denies = denyDoc(getWrittenResources());
  assertEquals(denies.policies[0].appliesToPrincipal, true);
  assertEquals(denies.source.status, "ok");
});

Deno.test("collect_bindings looks up a bare email it has no principal document for", async () => {
  const identities: string[] = [];
  const { context } = makeCtx({
    routes: [
      [/\/users\//, () => googleError(404, "Resource Not Found: userKey")],
      [
        /\/groups\/team%40example\.org$/,
        () => json({ id: "g1", email: "team@example.org" }),
      ],
      [/:analyzeIamPolicy/, (url) => {
        identities.push(
          url.searchParams.get("analysisQuery.identitySelector.identity") ?? "",
        );
        return json({
          mainAnalysis: { fullyExplored: true, analysisResults: [] },
        });
      }],
      [/denypolicies/, () => json({})],
    ],
  });
  await model.methods.collect_bindings.execute(
    { principal: "team@example.org" },
    context,
  );
  assertEquals(identities, ["group:team@example.org"]);
});

Deno.test("apply_diff grants a bare group candidate as a group, never as a user", async () => {
  const name = await _internal.pairName(
    "access_diff",
    "ref@example.org",
    "team@example.org",
  );
  const calls: Call[] = [];
  const { context } = makeCtx({
    stored: {
      [name]: { ...GRANT_DIFF, candidate: "team@example.org" },
      [dn("principal", "team@example.org")]: principalDoc(
        "team@example.org",
        "group",
      ),
    },
    routes: applyRoutes(calls),
  });
  await model.methods.apply_diff.execute(
    {
      reference: "ref@example.org",
      candidate: "team@example.org",
      dryRun: false,
      include: ["groups", "iamBindings"],
      allowIncomplete: false,
    },
    context,
  );
  const member = calls.find((c) => c.url.endsWith("/members"))!;
  assertEquals((member.body as { type: string }).type, "GROUP");
  const set = calls.find((c) => c.url.endsWith(":setIamPolicy"))!;
  const bindings = (set.body as { policy: { bindings: any[] } }).policy
    .bindings;
  assertEquals(bindings.map((b) => b.members), [
    ["group:team@example.org"],
    ["group:team@example.org"],
  ]);
});

Deno.test("diff_principals refuses a stored document written for another principal", async () => {
  const stored = {
    ...snapshot("ref@example.org", {}),
    ...snapshot("new@example.org", {}),
  };
  (stored[dn("groups", "ref@example.org")] as Record<string, unknown>)
    .principal = "other@example.org";
  const { context } = makeCtx({ stored });
  await assertRejects(
    () =>
      model.methods.diff_principals.execute(
        { reference: "ref@example.org", candidate: "new@example.org" },
        context,
      ),
    Error,
    "holds data for other@example.org, not ref@example.org",
  );
});

Deno.test("a deny rule on the whole Workspace customer applies to its users", async () => {
  const { context, getWrittenResources } = makeCtx({
    stored: {
      [dn("principal", "a@example.org")]: principalDoc("a@example.org", "user"),
      [dn("groups", "a@example.org")]: groupsDoc("a@example.org"),
    },
    routes: [
      EMPTY_ANALYSIS,
      [/denypolicies/, () =>
        json({
          policies: [{
            name: "policies/x/denypolicies/customer",
            rules: [{
              denyRule: {
                deniedPrincipals: [
                  "principalSet://goog/cloudIdentityCustomerId/C0test",
                ],
                deniedPermissions: ["x.y.z"],
              },
            }],
          }],
        })],
    ],
  });
  await model.methods.collect_bindings.execute(
    { principal: "a@example.org" },
    context,
  );
  const denies = denyDoc(getWrittenResources());
  assertEquals(denies.policies[0].appliesToPrincipal, true);
  assertEquals(denies.source.status, "ok");
});

Deno.test("deny policies are read on every folder and project above where access is attached", async () => {
  const parents: Record<string, string> = {
    "projects/111": "folders/456",
    "folders/456": "organizations/1074415585513",
    "projects/222": "folders/789",
    "folders/789": "organizations/1074415585513",
  };
  const read: string[] = [];
  const { context, getWrittenResources } = makeCtx({
    stored: {
      [dn("principal", "a@example.org")]: principalDoc("a@example.org", "user"),
      [dn("groups", "a@example.org")]: groupsDoc("a@example.org"),
    },
    routes: [
      [/cloudresourcemanager\.googleapis\.com\/v3\/(projects|folders)\/\d+$/, (
        url,
      ) => json({ parent: parents[url.pathname.replace("/v3/", "")] })],
      [/:searchAllResources/, (url) => {
        assertStringIncludes(
          url.searchParams.get("query") ?? "",
          '"//storage.googleapis.com/projects/_/buckets/b"',
        );
        return json({
          results: [{
            name: "//storage.googleapis.com/projects/_/buckets/b",
            project: "projects/222",
            folders: ["folders/789"],
          }],
        });
      }],
      [/:analyzeIamPolicy/, () =>
        json({
          mainAnalysis: {
            fullyExplored: true,
            analysisResults: [
              {
                attachedResourceFullName:
                  "//cloudresourcemanager.googleapis.com/projects/111",
                iamBinding: {
                  role: "roles/viewer",
                  members: ["user:a@example.org"],
                },
              },
              {
                attachedResourceFullName:
                  "//storage.googleapis.com/projects/_/buckets/b",
                iamBinding: {
                  role: "roles/storage.admin",
                  members: ["user:a@example.org"],
                },
              },
            ],
          },
        })],
      [/iam\.googleapis\.com\/v1\/roles\//, () => json({ name: "r" })],
      [/denypolicies/, (url) => {
        read.push(decodeURIComponent(url.pathname));
        return url.pathname.includes("folders%2F456")
          ? json({
            policies: [{
              name: "policies/x/denypolicies/folder",
              rules: [{
                denyRule: {
                  deniedPrincipals: ["principal://goog/subject/a@example.org"],
                  deniedPermissions: ["x.y.z"],
                },
              }],
            }],
          })
          : json({});
      }],
    ],
  });
  await model.methods.collect_bindings.execute(
    { principal: "a@example.org" },
    context,
  );
  const denies = denyDoc(getWrittenResources());
  assertEquals(denies.attachmentPoints, [
    "cloudresourcemanager.googleapis.com/folders/456",
    "cloudresourcemanager.googleapis.com/folders/789",
    "cloudresourcemanager.googleapis.com/organizations/1074415585513",
    "cloudresourcemanager.googleapis.com/projects/111",
    "cloudresourcemanager.googleapis.com/projects/222",
  ]);
  assertEquals(read.length, 5);
  assertEquals(
    denies.policies.map((p) => [p.name, p.appliesToPrincipal]),
    [["policies/x/denypolicies/folder", true]],
  );
  assertEquals(denies.source.status, "ok");
});

Deno.test("deny_policies is partial when groups are missing or an ancestor cannot be read", async () => {
  const run = async (stored: Record<string, Record<string, unknown>>) => {
    const { context, getWrittenResources } = makeCtx({
      stored: {
        [dn("principal", "a@example.org")]: principalDoc(
          "a@example.org",
          "user",
        ),
        ...stored,
      },
      routes: [
        [
          /cloudresourcemanager\.googleapis\.com\/v3\/projects\/111$/,
          () => googleError(403, "resourcemanager.projects.get denied"),
        ],
        [/:analyzeIamPolicy/, () =>
          json({
            mainAnalysis: {
              fullyExplored: true,
              analysisResults: [{
                attachedResourceFullName:
                  "//cloudresourcemanager.googleapis.com/projects/111",
                iamBinding: {
                  role: "roles/viewer",
                  members: ["user:a@example.org"],
                },
              }],
            },
          })],
        [/iam\.googleapis\.com\/v1\/roles\//, () => json({ name: "r" })],
        [/denypolicies/, () => json({})],
      ],
    });
    await model.methods.collect_bindings.execute(
      { principal: "a@example.org" },
      context,
    );
    return denyDoc(getWrittenResources()).source;
  };
  const noGroups = await run({});
  assertEquals(noGroups.status, "partial");
  assertStringIncludes(noGroups.error!, "groups not collected");
  assertStringIncludes(noGroups.error!, "ancestors of");
  assertStringIncludes(noGroups.error!, "projects.get denied");
  const partialGroups = await run({
    [dn("groups", "a@example.org")]: {
      ...groupsDoc("a@example.org"),
      source: { status: "partial", error: "depth", truncated: true },
    },
  });
  assertStringIncludes(partialGroups.error!, "groups are partial");
});

Deno.test("apply_diff treats a 409 on a role assignment as already present and inserts each role once", async () => {
  const roleRow = wsRole("r2", { scopeType: "ORG_UNIT", orgUnitId: "ou1" });
  const calls: Call[] = [];
  const routes = applyRoutes(calls);
  routes.splice(3, 1, [/\/roleassignments$/, (url, init) => {
    calls.push({
      method: init?.method ?? "GET",
      url: `${url.host}${url.pathname}`,
      body: JSON.parse(String(init?.body)),
    });
    return googleError(409, "Duplicate role assignment");
  }]);
  const { context, getWrittenResources } = makeCtx({
    stored: await storedGrantDiff({
      workspaceRoles: {
        missing: [roleRow],
        // The same role, scope and org unit listed twice.
        missingNotCoveredByGroups: [
          roleRow,
          { ...roleRow, roleAssignmentId: "ra-other", via: "unknown" },
        ],
        extra: [],
      },
    }),
    routes,
  });
  await model.methods.apply_diff.execute(
    {
      ...APPLY_ARGS,
      dryRun: false,
      include: ["workspaceRoles"],
      allowIncomplete: false,
    },
    context,
  );
  assertEquals(
    calls.filter((c) => c.url.endsWith("/roleassignments")).length,
    1,
  );
  const data = getWrittenResources()[0].data as Record<string, any>;
  assertEquals(data.items.map((i: { outcome: string }) => i.outcome), [
    "already-present",
  ]);
});

Deno.test("group and role inserts are not resent after a 5xx", async () => {
  let memberPosts = 0;
  let rolePosts = 0;
  const calls: Call[] = [];
  const routes = applyRoutes(calls);
  routes.unshift(
    [/\/groups\/[^/]+\/members$/, () => {
      memberPosts++;
      return googleError(503, "backend error");
    }],
    [/\/roleassignments$/, () => {
      rolePosts++;
      return googleError(503, "backend error");
    }],
  );
  const { context, getWrittenResources } = makeCtx({
    stored: await storedGrantDiff(),
    routes,
  });
  await assertRejects(
    () =>
      model.methods.apply_diff.execute(
        {
          ...APPLY_ARGS,
          dryRun: false,
          include: ["groups", "workspaceRoles"],
          allowIncomplete: false,
        },
        context,
      ),
    Error,
    "2 of 2 grants did not apply",
  );
  assertEquals([memberPosts, rolePosts], [1, 1]);
  const items = (getWrittenResources()[0].data as Record<string, any>).items;
  assertEquals(items.map((i: { outcome: string }) => i.outcome), [
    "failed",
    "failed",
  ]);
});

Deno.test("a request that gets no response fails at its deadline", async () => {
  const hang: Handler = (_url, init) =>
    new Promise<Response>((_resolve, reject) =>
      init?.signal?.addEventListener(
        "abort",
        () => reject(new DOMException("aborted", "AbortError")),
      )
    );
  let attempts = 0;
  const { context, getWrittenResources } = makeCtx({
    routes: [[/\/users\//, (url, init) => {
      attempts++;
      return hang(url, init);
    }]],
  });
  await assertRejects(
    () =>
      model.methods.resolve_principal.execute(
        { principal: "a@example.org" },
        { ...context, requestTimeoutMs: 10 } as unknown as Ctx,
      ),
    Error,
    "got no response within 0.01s",
  );
  // A GET is safe to resend, so it was tried once plus MAX_RETRIES times.
  assertEquals(attempts, 5);
  assertEquals(
    (getWrittenResources()[0].data.source as { status: string }).status,
    "error",
  );
});

Deno.test("a response whose body stalls fails at the same deadline", async () => {
  // Headers arrive at once; the body sends one chunk, then nothing until the
  // request's signal aborts it, as a stalled connection would.
  const stall: Handler = (_url, init) => {
    let sent = false;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (!sent) {
          sent = true;
          controller.enqueue(new TextEncoder().encode('{"primaryEmail":'));
          return;
        }
        return new Promise<void>((resolve) => {
          init?.signal?.addEventListener("abort", () => {
            controller.error(new DOMException("aborted", "AbortError"));
            resolve();
          });
        });
      },
    });
    return Promise.resolve(new Response(body, { status: 200 }));
  };
  let attempts = 0;
  const { context } = makeCtx({
    routes: [[/\/users\//, (url, init) => {
      attempts++;
      return stall(url, init);
    }]],
  });
  await assertRejects(
    () =>
      model.methods.resolve_principal.execute(
        { principal: "a@example.org" },
        { ...context, requestTimeoutMs: 10 } as unknown as Ctx,
      ),
    Error,
    "got no response within 0.01s",
  );
  assertEquals(attempts, 5);
});

Deno.test("analyzeIamPolicy is not resent after a 504 or a timeout", async () => {
  for (const mode of ["504", "timeout"] as const) {
    let attempts = 0;
    const { context } = makeCtx({
      routes: [
        USER_ROUTE,
        [/:analyzeIamPolicy/, (_url, init) => {
          attempts++;
          if (mode === "504") return googleError(504, "Deadline exceeded");
          return new Promise<Response>((_resolve, reject) =>
            init?.signal?.addEventListener(
              "abort",
              () => reject(new DOMException("aborted", "AbortError")),
            )
          );
        }],
      ],
    });
    await assertRejects(() =>
      model.methods.collect_bindings.execute(
        { principal: "a@example.org" },
        { ...context, requestTimeoutMs: 10 } as unknown as Ctx,
      )
    );
    assertEquals(attempts, 1, mode);
  }
});

Deno.test("a gcloud call that hangs is stopped at its deadline", async () => {
  // A scoped --allow-run refuses to spawn while LD_LIBRARY_PATH is set.
  const ld = Deno.env.get("LD_LIBRARY_PATH");
  Deno.env.delete("LD_LIBRARY_PATH");
  try {
    const started = Date.now();
    const result = await _internal.defaultCommand("sleep", ["5"], 50);
    assertEquals(result.code, -1);
    assertStringIncludes(result.stderr, "timed out");
    assert(Date.now() - started < 4000);
  } finally {
    if (ld !== undefined) Deno.env.set("LD_LIBRARY_PATH", ld);
  }
});

Deno.test("delegation-token sends the token in the body and never names it in an error", async () => {
  const seen: { url: string; body: string }[] = [];
  const fetchFn = router([
    ...AUTH_ROUTES,
    [/tokeninfo/, (url, init) => {
      seen.push({ url: url.toString(), body: String(init?.body) });
      return new Response("<html>proxy page</html>", { status: 200 });
    }],
  ]);
  const result = await model.checks["delegation-token"].execute(
    checkCtx(fetchFn, "collect_groups"),
  );
  assertEquals(seen[0].url, "https://oauth2.googleapis.com/tokeninfo");
  const token = new URLSearchParams(seen[0].body).get("access_token")!;
  assertStringIncludes(token, "delegated:");
  assertEquals(result.pass, false);
  assertStringIncludes(result.errors![0], "Malformed JSON");
  assertEquals(result.errors![0].includes(token), false);
  assertEquals(result.errors![0].includes("delegated"), false);
});

Deno.test("redactQuery strips query strings from URLs in messages", () => {
  assertEquals(
    _internal.redactQuery(
      "error sending request for url (https://oauth2.googleapis.com/tokeninfo?access_token=ya29.SECRET): dns",
    ),
    "error sending request for url (https://oauth2.googleapis.com/tokeninfo): dns",
  );
});

Deno.test("delegation-token checks every scope the method uses", async () => {
  const wanted: Record<string, string> = {};
  for (
    const method of [
      "resolve_principal",
      "collect_groups",
      "collect_workspace_roles",
    ]
  ) {
    const fetchFn = router([
      [/iamcredentials/, (_u, init) => {
        wanted[method] = JSON.parse(JSON.parse(String(init?.body)).payload)
          .scope;
        return json({ signedJwt: "signed.jwt" });
      }],
      ...AUTH_ROUTES,
      [/tokeninfo/, () => json({ scope: wanted[method] })],
    ]);
    const result = await model.checks["delegation-token"].execute(
      checkCtx(fetchFn, method),
    );
    assertEquals(result, { pass: true }, method);
  }
  const has = (method: string, part: string) =>
    wanted[method].split(" ").some((s) => s.includes(part));
  assert(has("collect_workspace_roles", "rolemanagement"));
  assert(has("collect_workspace_roles", "directory.user"));
  assert(has("collect_workspace_roles", "directory.group"));
  assert(has("collect_groups", "directory.group"));
  assertEquals(has("collect_groups", "directory.user"), false);
  assert(has("resolve_principal", "directory.user"));
});

Deno.test("apply_diff ties the real run to the diff its dry run previewed", async () => {
  const stored = await storedGrantDiff();
  const calls: Call[] = [];
  const { context, getWrittenResources } = makeCtx({
    stored,
    routes: applyRoutes(calls),
  });
  await model.methods.apply_diff.execute(
    { ...APPLY_ARGS, dryRun: true, approvalKey: "run-1" },
    context,
  );
  const written = getWrittenResources();
  const preview = written.find((w) => w.specName === "grant_preview")!;
  const result = written.find((w) => w.specName === "grant_result")!;
  assertEquals(
    (preview.data as { diffHash: string }).diffHash,
    (result.data as { diffHash: string }).diffHash,
  );
  assertMatch((result.data as { diffHash: string }).diffHash, /^[0-9a-f]{64}$/);

  // The same key and an unchanged diff: the grants go ahead.
  const ok = makeCtx({
    stored: { ...stored, [preview.name]: preview.data as any },
    routes: applyRoutes(calls),
  });
  await model.methods.apply_diff.execute(
    { ...APPLY_ARGS, dryRun: false, approvalKey: "run-1" },
    ok.context,
  );
  assert(calls.some((c) => c.url.endsWith(":setIamPolicy")));

  // The diff was rewritten while waiting for approval: nothing is granted.
  const diffName = Object.keys(stored)[0];
  const changedCalls: Call[] = [];
  const changed = makeCtx({
    stored: {
      [diffName]: {
        ...stored[diffName],
        generatedAt: "2026-11-11T00:00:00.000Z",
      },
      [preview.name]: preview.data as any,
    },
    routes: applyRoutes(changedCalls),
  });
  await assertRejects(
    () =>
      model.methods.apply_diff.execute(
        { ...APPLY_ARGS, dryRun: false, approvalKey: "run-1" },
        changed.context,
      ),
    Error,
    "The diff changed after the dry run that was approved",
  );
  assertEquals(changedCalls, []);
  assertEquals(changed.getWrittenResources(), []);

  // No dry run under this key at all.
  const none = makeCtx({ stored, routes: applyRoutes([]) });
  await assertRejects(
    () =>
      model.methods.apply_diff.execute(
        { ...APPLY_ARGS, dryRun: false, approvalKey: "run-2" },
        none.context,
      ),
    Error,
    "No dry run was recorded under approvalKey run-2",
  );

  // expectedDiffHash that no longer matches.
  await assertRejects(
    () =>
      model.methods.apply_diff.execute(
        { ...APPLY_ARGS, dryRun: false, expectedDiffHash: "0".repeat(64) },
        none.context,
      ),
    Error,
    "not the one expectedDiffHash names",
  );
});

Deno.test("the grant workflow ties preview and apply with the run id", async () => {
  const yaml = await Deno.readTextFile(
    new URL("../../../workflows/gcp-access-grant.yaml", import.meta.url),
  );
  const keys = yaml.match(/approvalKey: \$\{\{ run\.id \}\}/g) ?? [];
  assertEquals(keys.length, 2);
});

Deno.test("a delegated token is minted again when it nears its expiry", async () => {
  let clock = Date.UTC(2026, 10, 10, 12, 0, 0);
  let exchanges = 0;
  const { context } = makeCtx({
    routes: [
      [/oauth2\.googleapis\.com\/token$/, () => {
        exchanges++;
        return json({ access_token: `d${exchanges}`, expires_in: 600 });
      }],
      groupsRoute({
        "a@example.org": [{ email: "dev@example.org", id: "g1", name: "Dev" }],
        "dev@example.org": [{ email: "all@example.org", id: "g2", name: "A" }],
      }),
    ],
  });
  const advancing = {
    ...context,
    nowFn: () => clock,
    fetchFn: ((input: string | URL | Request, init?: RequestInit) => {
      // Each Directory call takes six minutes on this clock.
      if (String(input).includes("/groups?")) clock += 6 * 60_000;
      return (context as any).fetchFn(input, init);
    }) as typeof fetch,
  } as unknown as Ctx;
  await model.methods.collect_groups.execute(
    { principal: "a@example.org" },
    advancing,
  );
  // A 600s token is reused for 300s, so every six-minute call needs a new one.
  assert(exchanges >= 3, `only ${exchanges} exchanges`);
});

Deno.test("a 401 drops the cached token and retries once with a new one", async () => {
  let exchanges = 0;
  let lookups = 0;
  const { context, getWrittenResources } = makeCtx({
    routes: [
      [/oauth2\.googleapis\.com\/token$/, () => {
        exchanges++;
        return json({ access_token: `d${exchanges}` });
      }],
      [/\/users\//, (_url, init) => {
        lookups++;
        const auth = new Headers(init?.headers).get("authorization");
        return auth === "Bearer d1"
          ? googleError(401, "Invalid Credentials")
          : json(dirUser("a@example.org"));
      }],
    ],
  });
  await model.methods.resolve_principal.execute(
    { principal: "a@example.org" },
    context,
  );
  assertEquals([exchanges, lookups], [2, 2]);
  assertEquals(
    (getWrittenResources()[0].data.source as { status: string }).status,
    "ok",
  );
});

Deno.test("a printed gcloud token is renewed after ten minutes", async () => {
  let clock = Date.UTC(2026, 10, 10, 12, 0, 0);
  let printed = 0;
  const { context } = makeCtx({
    globals: { accessToken: undefined },
    stored: {
      [dn("principal", "a@example.org")]: principalDoc("a@example.org", "user"),
      [dn("groups", "a@example.org")]: groupsDoc("a@example.org"),
    },
    routes: [
      ...ANCESTRY_ROUTES,
      [/:analyzeIamPolicy/, () => {
        clock += 11 * 60_000;
        return json({
          mainAnalysis: {
            fullyExplored: true,
            analysisResults: [{
              attachedResourceFullName:
                "//cloudresourcemanager.googleapis.com/projects/111",
              iamBinding: {
                role: "roles/viewer",
                members: ["user:a@example.org"],
              },
            }],
          },
        });
      }],
      [/iam\.googleapis\.com\/v1\/roles\//, () => json({ name: "r" })],
      [/denypolicies/, () => json({})],
    ],
  });
  const original = Deno.env.get("GCP_ACCESS_TOKEN");
  Deno.env.delete("GCP_ACCESS_TOKEN");
  try {
    await model.methods.collect_bindings.execute(
      { principal: "a@example.org" },
      {
        ...context,
        nowFn: () => clock,
        commandFn: () => {
          printed++;
          return Promise.resolve({
            code: 0,
            stdout: `t${printed}`,
            stderr: "",
          });
        },
      } as unknown as Ctx,
    );
  } finally {
    if (original !== undefined) Deno.env.set("GCP_ACCESS_TOKEN", original);
  }
  assertEquals(printed, 2);
});

Deno.test("a groups dry run checks membership the way a real run would", async () => {
  const calls: Call[] = [];
  const routes = applyRoutes(calls);
  routes.unshift([
    /\/groups\/dev%40example\.org\/members\/new%40example\.org$/,
    () => json({ email: "new@example.org", role: "MEMBER" }),
  ]);
  const { context, getWrittenResources } = makeCtx({
    stored: await storedGrantDiff(),
    routes,
  });
  await model.methods.apply_diff.execute(
    { ...APPLY_ARGS, dryRun: true, include: ["groups"] },
    context,
  );
  const items = (getWrittenResources()[0].data as Record<string, any>).items;
  assertEquals(items.map((i: { outcome: string }) => i.outcome), [
    "already-present",
  ]);
  // Not a member: the 404 from members.get previews a grant.
  const fresh = makeCtx({
    stored: await storedGrantDiff(),
    routes: applyRoutes([]),
  });
  await model.methods.apply_diff.execute(
    { ...APPLY_ARGS, dryRun: true, include: ["groups"] },
    fresh.context,
  );
  assertEquals(
    (fresh.getWrittenResources()[0].data as Record<string, any>).items[0]
      .outcome,
    "would-grant",
  );
});

Deno.test("a role preview says so when the candidate's assignments ran past the page cap", async () => {
  const calls: Call[] = [];
  const routes = applyRoutes(calls);
  routes.unshift([
    /\/roleassignments\?/,
    () => json({ items: [], nextPageToken: "more" }),
  ]);
  const { context, getWrittenResources } = makeCtx({
    globals: { maxPages: 1 },
    stored: await storedGrantDiff(),
    routes,
  });
  await model.methods.apply_diff.execute(
    { ...APPLY_ARGS, dryRun: true, include: ["workspaceRoles"] },
    context,
  );
  const item = (getWrittenResources()[0].data as Record<string, any>).items[0];
  assertEquals(item.outcome, "would-grant");
  assertStringIncludes(item.error, "may already be held");
});

Deno.test("collect_groups is complete at the depth limit when no group goes deeper", async () => {
  const { context, getWrittenResources } = makeCtx({
    globals: { maxGroupDepth: 1 },
    routes: [groupsRoute({
      "a@example.org": [{ email: "dev@example.org", id: "g1", name: "Dev" }],
      // dev@ belongs to nothing except a group already seen.
      "dev@example.org": [{ email: "dev@example.org", id: "g1", name: "Dev" }],
    })],
  });
  await model.methods.collect_groups.execute(
    { principal: "a@example.org" },
    context,
  );
  assertEquals(getWrittenResources()[0].data.source, SOURCE_OK);
});

Deno.test("apply_diff without dryRun grants nothing, even past the schema", async () => {
  const calls: Call[] = [];
  const { context, getWrittenResources } = makeCtx({
    stored: await storedGrantDiff(),
    routes: applyRoutes(calls),
  });
  await model.methods.apply_diff.execute(
    { reference: "ref@example.org", candidate: "new@example.org" },
    context,
  );
  const writes = calls.filter((c) =>
    c.method === "POST" && !c.url.endsWith(":getIamPolicy")
  );
  assertEquals(writes, []);
  assertEquals(
    (getWrittenResources()[0].data as { dryRun: boolean }).dryRun,
    true,
  );
});

Deno.test("a token exchange body that is not JSON is an auth error, not a crash", async () => {
  const { context } = makeCtx({
    routes: [[
      /oauth2\.googleapis\.com\/token$/,
      () => new Response("<html>captive portal</html>", { status: 200 }),
    ]],
  });
  const err = await assertRejects(() =>
    model.methods.resolve_principal.execute(
      { principal: "a@example.org" },
      context,
    )
  );
  assertStringIncludes(String(err), "not JSON");
});

Deno.test("resolve_principal writes a status document when the lookup fails", async () => {
  const { context, getWrittenResources } = makeCtx({
    routes: [[/directory/, () => googleError(404, "Resource Not Found")]],
  });
  await assertRejects(
    () =>
      model.methods.resolve_principal.execute(
        { principal: "ghost@example.org" },
        context,
      ),
    Error,
    "Principal lookup failed",
  );
  const [written] = getWrittenResources();
  assertEquals(written.name, dn("principal", "ghost@example.org"));
  assertEquals(written.data.type, null);
  assertEquals((written.data.source as { status: string }).status, "error");
});

Deno.test("a user: principal is analyzed even when the directory cannot be asked for its customer", async () => {
  const identities: string[] = [];
  const { context, getWrittenResources } = makeCtx({
    stored: { [dn("groups", "a@example.org")]: groupsDoc("a@example.org") },
    routes: [
      [/\/users\//, () => googleError(403, "Not Authorized")],
      [/:analyzeIamPolicy/, (url) => {
        identities.push(
          url.searchParams.get("analysisQuery.identitySelector.identity") ?? "",
        );
        return json({
          mainAnalysis: { fullyExplored: true, analysisResults: [] },
        });
      }],
      [/denypolicies/, () => json({})],
    ],
  });
  await model.methods.collect_bindings.execute(
    { principal: "user:a@example.org" },
    context,
  );
  assertEquals(identities, ["user:a@example.org"]);
  const source = denyDoc(getWrittenResources()).source;
  assertEquals(source.status, "partial");
  assertStringIncludes(source.error!, "customer ID unknown");
});

// =============================================================================
// Round 2: descendant deny scan and review fixes
// =============================================================================

const ORG_NAME = "organizations/1074415585513";

/** An analysis with one viewer binding per full resource name. */
function analysisOn(...resources: string[]): Route {
  return [/:analyzeIamPolicy/, () =>
    json({
      mainAnalysis: {
        fullyExplored: true,
        analysisResults: resources.map((r) => ({
          attachedResourceFullName: r,
          iamBinding: { role: "roles/viewer", members: ["user:a@example.org"] },
        })),
      },
    })];
}

const USER_A_STORED = {
  [dn("principal", "a@example.org")]: principalDoc("a@example.org", "user"),
  [dn("groups", "a@example.org")]: groupsDoc("a@example.org"),
};

/** folders.list and projects.list over a parent -> children map. */
function childrenRoutes(
  tree: Record<string, { folders?: string[]; projects?: string[] }>,
): Route[] {
  return [
    [/cloudresourcemanager\.googleapis\.com\/v3\/folders\?/, (url) =>
      json({
        folders: (tree[url.searchParams.get("parent") ?? ""]?.folders ?? [])
          .map((name) => ({ name })),
      })],
    [/cloudresourcemanager\.googleapis\.com\/v3\/projects\?/, (url) =>
      json({
        projects: (tree[url.searchParams.get("parent") ?? ""]?.projects ?? [])
          .map((name) => ({ name })),
      })],
  ];
}

const DENY_ON_30: Route = [
  /denypolicies/,
  (url) =>
    url.pathname.includes("projects%2F30")
      ? json({
        policies: [{
          name: "policies/x/denypolicies/p30",
          rules: [{
            denyRule: {
              deniedPrincipals: ["principal://goog/subject/a@example.org"],
              deniedPermissions: ["x.y.z"],
            },
          }],
        }],
      })
      : json({}),
];

const ORG_TREE = {
  [ORG_NAME]: { folders: ["folders/10"], projects: ["projects/20"] },
  "folders/10": { projects: ["projects/30"] },
};

Deno.test("an org-level binding without scanDescendantDenies leaves deny_policies partial", async () => {
  const { context, getWrittenResources } = makeCtx({
    stored: USER_A_STORED,
    routes: [
      analysisOn(`//cloudresourcemanager.googleapis.com/${ORG_NAME}`),
      [/iam\.googleapis\.com\/v1\/roles\//, () => json({ name: "r" })],
      [/denypolicies/, () => json({})],
    ],
  });
  await model.methods.collect_bindings.execute(
    { principal: "a@example.org" },
    context,
  );
  const source = denyDoc(getWrittenResources()).source;
  assertEquals(source.status, "partial");
  assertStringIncludes(
    source.error!,
    "deny policies below organization- or folder-level bindings were not read",
  );
  assertStringIncludes(source.error!, "set scanDescendantDenies");
});

Deno.test("scanDescendantDenies reads deny policies on every folder and project below the binding", async () => {
  const { context, getWrittenResources } = makeCtx({
    stored: USER_A_STORED,
    routes: [
      ...childrenRoutes(ORG_TREE),
      analysisOn(`//cloudresourcemanager.googleapis.com/${ORG_NAME}`),
      [/iam\.googleapis\.com\/v1\/roles\//, () => json({ name: "r" })],
      DENY_ON_30,
    ],
  });
  await model.methods.collect_bindings.execute(
    { principal: "a@example.org", scanDescendantDenies: true },
    context,
  );
  const denies = denyDoc(getWrittenResources());
  assertEquals(denies.attachmentPoints, [
    "cloudresourcemanager.googleapis.com/folders/10",
    `cloudresourcemanager.googleapis.com/${ORG_NAME}`,
    "cloudresourcemanager.googleapis.com/projects/20",
    "cloudresourcemanager.googleapis.com/projects/30",
  ]);
  assertEquals(
    denies.policies.map((p) => [p.name, p.appliesToPrincipal]),
    [["policies/x/denypolicies/p30", true]],
  );
  assertEquals(denies.source.status, "ok");
});

Deno.test("maxDescendants caps the scan and says how many were skipped", async () => {
  const { context, getWrittenResources } = makeCtx({
    stored: USER_A_STORED,
    routes: [
      ...childrenRoutes(ORG_TREE),
      analysisOn(`//cloudresourcemanager.googleapis.com/${ORG_NAME}`),
      [/iam\.googleapis\.com\/v1\/roles\//, () => json({ name: "r" })],
      DENY_ON_30,
    ],
  });
  await model.methods.collect_bindings.execute(
    {
      principal: "a@example.org",
      scanDescendantDenies: true,
      maxDescendants: 1,
    },
    context,
  );
  const denies = denyDoc(getWrittenResources());
  assertEquals(denies.source.status, "partial");
  assertStringIncludes(
    denies.source.error!,
    "maxDescendants 1 reached: deny policies on at least 1 more folders and projects",
  );
  assertStringIncludes(denies.source.error!, "more may exist");
  assertEquals(denies.attachmentPoints.length, 2);
});

Deno.test("collect_bindings defaults to no descendant scan, capped at 2000", () => {
  const parsed = model.methods.collect_bindings.arguments.parse({
    principal: "a@example.org",
  });
  assertEquals(parsed.scanDescendantDenies, false);
  assertEquals(parsed.maxDescendants, 2000);
});

Deno.test("the grant workflow scans descendants by default, audit and compare do not", async () => {
  for (
    const [file, steps, scanByDefault] of [
      ["gcp-access-audit.yaml", 1, false],
      ["gcp-access-compare.yaml", 2, false],
      ["gcp-access-grant.yaml", 3, true],
    ] as const
  ) {
    const yaml = await Deno.readTextFile(
      new URL(`../../../workflows/${file}`, import.meta.url),
    );
    assertMatch(
      yaml,
      new RegExp(
        `scanDescendantDenies:\\n\\s+type: boolean\\n\\s+default: ${scanByDefault}\\n`,
      ),
      file,
    );
    assertEquals(
      (yaml.match(
        /methodName: collect_bindings\n\s+inputs:\n\s+principal: [^\n]+\n\s+scanDescendantDenies: \$\{\{ inputs\.scanDescendantDenies \}\}/g,
      ) ?? []).length,
      steps,
      file,
    );
  }
});

Deno.test("a service account without collected groups leaves deny_policies partial", async () => {
  const { context, getWrittenResources } = makeCtx({
    routes: [EMPTY_ANALYSIS, [/denypolicies/, () => json({})]],
  });
  await model.methods.collect_bindings.execute({ principal: SA }, context);
  const source = denyDoc(getWrittenResources()).source;
  assertEquals(source.status, "partial");
  assertStringIncludes(source.error!, "groups not collected");
});

Deno.test("a setIamPolicy that landed before an error is recorded as granted", async () => {
  let landed = false;
  let sets = 0;
  const { context, getWrittenResources } = makeCtx({
    stored: await storedGrantDiff(),
    routes: [
      USER_ROUTE,
      [/:getIamPolicy$/, () =>
        json({
          version: 3,
          etag: landed ? "e2" : "e1",
          bindings: landed
            ? [
              { role: "roles/editor", members: ["user:new@example.org"] },
              {
                role: "roles/viewer",
                members: ["user:new@example.org"],
                condition: {
                  title: "until 2030",
                  expression:
                    "request.time < timestamp('2030-01-01T00:00:00Z')",
                },
              },
            ]
            : [],
        })],
      [/:setIamPolicy$/, () => {
        sets++;
        // The first write commits but its response is a 503; the retry
        // carries the old etag and is refused.
        if (sets === 1) {
          landed = true;
          return googleError(503, "backend error");
        }
        return googleError(409, "etag mismatch");
      }],
    ],
  });
  await model.methods.apply_diff.execute(
    { ...APPLY_ARGS, dryRun: false, include: ["iamBindings"] },
    context,
  );
  const items = (getWrittenResources()[0].data as Record<string, any>).items;
  assertEquals(
    items.filter((i: { kind: string; outcome: string }) =>
      i.outcome !== "skipped"
    ).map((i: { outcome: string }) => i.outcome),
    ["granted", "granted"],
  );
  assertEquals(sets, 2);
});

Deno.test("an approved run refuses include or allowIncomplete that differ from its dry run", async () => {
  const stored = await storedGrantDiff();
  const dry = makeCtx({ stored, routes: applyRoutes([]) });
  await model.methods.apply_diff.execute(
    { ...APPLY_ARGS, dryRun: true, include: ["groups"], approvalKey: "k" },
    dry.context,
  );
  const preview = dry.getWrittenResources().find((w) =>
    w.specName === "grant_preview"
  )!;
  assertEquals((preview.data as { include: string[] }).include, ["groups"]);
  for (
    const change of [
      { include: ["groups", "iamBindings"] as const },
      { include: ["groups"] as const, allowIncomplete: true },
    ]
  ) {
    const calls: Call[] = [];
    const run = makeCtx({
      stored: { ...stored, [preview.name]: preview.data as any },
      routes: applyRoutes(calls),
    });
    await assertRejects(
      () =>
        model.methods.apply_diff.execute(
          {
            ...APPLY_ARGS,
            dryRun: false,
            approvalKey: "k",
            ...change,
            include: [...change.include],
          },
          run.context,
        ),
      Error,
      "include or allowIncomplete differs from the dry run",
    );
    assertEquals(calls, []);
  }
  // The same options go ahead.
  const calls: Call[] = [];
  const same = makeCtx({
    stored: { ...stored, [preview.name]: preview.data as any },
    routes: applyRoutes(calls),
  });
  await model.methods.apply_diff.execute(
    { ...APPLY_ARGS, dryRun: false, include: ["groups"], approvalKey: "k" },
    same.context,
  );
  assert(calls.some((c) => c.url.endsWith("/members")));
});

Deno.test("a configured customerId applies only to a user the directory confirmed", async () => {
  const customerDeny: Route = [/denypolicies/, () =>
    json({
      policies: [{
        name: "policies/x/denypolicies/customer",
        rules: [{
          denyRule: {
            deniedPrincipals: [
              "principalSet://goog/cloudIdentityCustomerId/C0cfg",
            ],
            deniedPermissions: ["x.y.z"],
          },
        }],
      }],
    })];
  // An external user: principal the directory cannot confirm.
  const external = makeCtx({
    globals: { customerId: "C0cfg" },
    stored: { [dn("groups", "x@other.org")]: groupsDoc("x@other.org") },
    routes: [
      [/\/users\//, () => googleError(404, "Resource Not Found: userKey")],
      EMPTY_ANALYSIS,
      customerDeny,
    ],
  });
  await model.methods.collect_bindings.execute(
    { principal: "user:x@other.org" },
    external.context,
  );
  const outside = denyDoc(external.getWrittenResources());
  assertEquals(outside.policies[0].appliesToPrincipal, false);
  assertStringIncludes(outside.source.error!, "customer ID unknown");
  // A user resolve_principal confirmed, with no customerId of its own.
  const inside = makeCtx({
    globals: { customerId: "C0cfg" },
    stored: {
      [dn("principal", "a@example.org")]: principalDoc(
        "a@example.org",
        "user",
        {
          customerId: null,
        },
      ),
      [dn("groups", "a@example.org")]: groupsDoc("a@example.org"),
    },
    routes: [EMPTY_ANALYSIS, customerDeny],
  });
  await model.methods.collect_bindings.execute(
    { principal: "user:a@example.org" },
    inside.context,
  );
  assertEquals(
    denyDoc(inside.getWrittenResources()).policies[0].appliesToPrincipal,
    true,
  );
});

Deno.test("the ancestry search pages until it finds the exact name and narrows by asset type", async () => {
  const queries: URLSearchParams[] = [];
  const { context, getWrittenResources } = makeCtx({
    stored: USER_A_STORED,
    routes: [
      ...ANCESTRY_ROUTES.slice(0, 1),
      [/:searchAllResources/, (url) => {
        queries.push(url.searchParams);
        return url.searchParams.get("pageToken")
          ? json({
            results: [{
              name: "//storage.googleapis.com/projects/_/buckets/b",
              project: "projects/111",
            }],
          })
          : json({
            results: [{
              name: "//storage.googleapis.com/projects/_/buckets/b-logs",
              project: "projects/999",
            }],
            nextPageToken: "p2",
          });
      }],
      analysisOn("//storage.googleapis.com/projects/_/buckets/b"),
      [/iam\.googleapis\.com\/v1\/roles\//, () => json({ name: "r" })],
      [/denypolicies/, () => json({})],
    ],
  });
  await model.methods.collect_bindings.execute(
    { principal: "a@example.org" },
    context,
  );
  assertEquals(queries.length, 2);
  assertEquals(queries[0].get("assetTypes"), "storage.googleapis.com/Bucket");
  const denies = denyDoc(getWrittenResources());
  assert(
    denies.attachmentPoints.includes(
      "cloudresourcemanager.googleapis.com/projects/111",
    ),
  );
  assertEquals(
    denies.attachmentPoints.includes(
      "cloudresourcemanager.googleapis.com/projects/999",
    ),
    false,
  );
  assertEquals(denies.source.status, "ok");
});

Deno.test("ancestry lookups stay under lookupsPerMinute", async () => {
  let clock = Date.UTC(2026, 10, 10, 12, 0, 0);
  const sleeps: number[] = [];
  const { context } = makeCtx({
    globals: { lookupsPerMinute: 1 },
    stored: USER_A_STORED,
    routes: [
      ...ANCESTRY_ROUTES,
      analysisOn(
        "//cloudresourcemanager.googleapis.com/projects/1",
        "//cloudresourcemanager.googleapis.com/projects/2",
        "//storage.googleapis.com/projects/_/buckets/b",
      ),
      [/iam\.googleapis\.com\/v1\/roles\//, () => json({ name: "r" })],
      [/denypolicies/, () => json({})],
    ],
  });
  await model.methods.collect_bindings.execute(
    { principal: "a@example.org" },
    {
      ...context,
      nowFn: () => clock,
      sleepFn: (ms: number) => {
        sleeps.push(ms);
        clock += ms;
        return Promise.resolve();
      },
    } as unknown as Ctx,
  );
  // projects/1, projects/2, the bucket search and projects/111: four lookups
  // at one a minute need three waits.
  assertEquals(sleeps.filter((ms) => ms === 60_000).length, 3);
});

Deno.test("a partial IAM analysis leaves deny_policies partial too", async () => {
  const { context, getWrittenResources } = makeCtx({
    stored: USER_A_STORED,
    routes: [
      [/:analyzeIamPolicy/, () =>
        json({
          mainAnalysis: {
            fullyExplored: false,
            analysisResults: [],
            nonCriticalErrors: [{ cause: "Permission denied on folders/9" }],
          },
        })],
      [/denypolicies/, () => json({})],
    ],
  });
  await model.methods.collect_bindings.execute(
    { principal: "a@example.org" },
    context,
  );
  const source = denyDoc(getWrittenResources()).source;
  assertEquals(source.status, "partial");
  assertStringIncludes(source.error!, "IAM analysis is partial");
});

Deno.test("dryRun that is not the boolean false is rejected by the schema and is a dry run in execute", async () => {
  for (const bad of [null, "false", 0, "no"]) {
    assertEquals(
      model.methods.apply_diff.arguments.safeParse({
        ...APPLY_ARGS,
        dryRun: bad,
      }).success,
      false,
      `schema accepted dryRun ${JSON.stringify(bad)}`,
    );
    const calls: Call[] = [];
    const { context, getWrittenResources } = makeCtx({
      stored: await storedGrantDiff(),
      routes: applyRoutes(calls),
    });
    await model.methods.apply_diff.execute(
      { ...APPLY_ARGS, dryRun: bad as unknown as boolean },
      context,
    );
    const writes = calls.filter((c) =>
      c.method === "POST" && !c.url.endsWith(":getIamPolicy")
    );
    assertEquals(writes, [], `dryRun ${JSON.stringify(bad)} granted`);
    assertEquals(
      (getWrittenResources()[0].data as { dryRun: boolean }).dryRun,
      true,
    );
  }
});

// =============================================================================
// Round 3
// =============================================================================

/** Runs collect_bindings for a@example.org with an org-level binding. */
async function scanOrg(
  options: {
    routes: Route[];
    args?: Record<string, unknown>;
    globals?: Record<string, unknown>;
    ctx?: Record<string, unknown>;
  },
) {
  const { context, getWrittenResources } = makeCtx({
    globals: options.globals,
    stored: USER_A_STORED,
    routes: [
      ...options.routes,
      analysisOn(`//cloudresourcemanager.googleapis.com/${ORG_NAME}`),
      [/iam\.googleapis\.com\/v1\/roles\//, () => json({ name: "r" })],
      [/denypolicies/, () => json({})],
    ],
  });
  await model.methods.collect_bindings.execute(
    {
      principal: "a@example.org",
      scanDescendantDenies: true,
      ...options.args,
    },
    { ...context, ...options.ctx } as unknown as Ctx,
  );
  return denyDoc(getWrittenResources());
}

Deno.test("the descendant scan stops listing once maxDescendants is reached", async () => {
  // 50 folders of 50 projects each: walking it all would take 102 list calls.
  const tree: Record<string, { folders?: string[]; projects?: string[] }> = {
    [ORG_NAME]: {
      folders: Array.from({ length: 50 }, (_, i) => `folders/${100 + i}`),
    },
  };
  for (let i = 0; i < 50; i++) {
    tree[`folders/${100 + i}`] = {
      projects: Array.from({ length: 50 }, (_, j) => `projects/${i * 100 + j}`),
    };
  }
  let lists = 0;
  const routes = childrenRoutes(tree).map(([re, handler]): Route => [
    re,
    (url, init) => {
      lists++;
      return handler(url, init);
    },
  ]);
  const denies = await scanOrg({ routes, args: { maxDescendants: 3 } });
  // The organization's folders and projects, then the cap stops the walk.
  assertEquals(lists, 2);
  assertEquals(denies.attachmentPoints.length, 4);
  assertEquals(denies.source.status, "partial");
  assertStringIncludes(denies.source.error!, "at least 47 more");
  assertStringIncludes(denies.source.error!, "more may exist");
});

Deno.test("collect_bindings logs its outcome and warns when deny policies are partial", async () => {
  // scanOrg with the scan off and an org-level binding: deny_policies partial.
  const { context, getLogsByLevel } = makeCtx({
    stored: USER_A_STORED,
    routes: [
      analysisOn(`//cloudresourcemanager.googleapis.com/${ORG_NAME}`),
      [/iam\.googleapis\.com\/v1\/roles\//, () => json({ name: "r" })],
      [/denypolicies/, () => json({})],
    ],
  });
  await model.methods.collect_bindings.execute(
    { principal: "a@example.org" },
    context,
  );
  const warn = getLogsByLevel("warning").map((l: { message: string }) =>
    l.message
  );
  assertEquals(warn.includes("Deny policies are partial: {error}"), true);
  const info = getLogsByLevel("info").find((l: { message: string }) =>
    l.message.startsWith("IAM bindings:")
  );
  assertStringIncludes(JSON.stringify(info), '"deny":"partial"');
});

Deno.test("a cap reached exactly says further folders may exist, not 'at least 0'", async () => {
  // The organization holds exactly three folders, each with one project.
  const tree: Record<string, { folders?: string[]; projects?: string[] }> = {
    [ORG_NAME]: { folders: ["folders/1", "folders/2", "folders/3"] },
    "folders/1": { projects: ["projects/11"] },
    "folders/2": { projects: ["projects/12"] },
    "folders/3": { projects: ["projects/13"] },
  };
  const denies = await scanOrg({
    routes: childrenRoutes(tree),
    args: { maxDescendants: 3 },
  });
  assertEquals(denies.source.status, "partial");
  assertEquals(denies.source.error!.includes("at least 0"), false);
  assertStringIncludes(denies.source.error!, "may exist and were not read");
});

Deno.test("a descendant listing that is refused leaves deny_policies partial", async () => {
  const denies = await scanOrg({
    routes: [
      [
        /cloudresourcemanager\.googleapis\.com\/v3\/folders\?/,
        () => googleError(403, "resourcemanager.folders.list denied"),
      ],
      [/cloudresourcemanager\.googleapis\.com\/v3\/projects\?/, () => json({})],
    ],
  });
  assertEquals(denies.source.status, "partial");
  assertStringIncludes(denies.source.error!, `children of ${ORG_NAME}`);
  assertStringIncludes(denies.source.error!, "folders.list denied");
});

Deno.test("a descendant listing that hits the page cap is flagged", async () => {
  let page = 0;
  const denies = await scanOrg({
    globals: { maxPages: 1 },
    routes: [
      [
        /cloudresourcemanager\.googleapis\.com\/v3\/folders\?/,
        (url) =>
          // Only the organization has a (paged) folder; that folder is empty,
          // so the tree ends.
          url.searchParams.get("parent") === ORG_NAME
            ? json({
              folders: [{ name: `folders/${++page}` }],
              nextPageToken: "more",
            })
            : json({}),
      ],
      [/cloudresourcemanager\.googleapis\.com\/v3\/projects\?/, () => json({})],
    ],
  });
  assertEquals(denies.source.status, "partial");
  assertStringIncludes(
    denies.source.error!,
    "listing folders and projects stopped at 1 pages",
  );
});

Deno.test("descendant listings stay under lookupsPerMinute", async () => {
  let clock = Date.UTC(2026, 10, 10, 12, 0, 0);
  const sleeps: number[] = [];
  const denies = await scanOrg({
    globals: { lookupsPerMinute: 1 },
    routes: childrenRoutes(ORG_TREE),
    ctx: {
      nowFn: () => clock,
      sleepFn: (ms: number) => {
        sleeps.push(ms);
        clock += ms;
        return Promise.resolve();
      },
    },
  });
  // Four list calls (organization and folders/10, each for folders and
  // projects) at one a minute need three waits.
  assertEquals(sleeps.filter((ms) => ms === 60_000).length, 3);
  assertEquals(denies.attachmentPoints.length, 4);
});

Deno.test("a service account's workspace_roles is partial without complete groups", async () => {
  const routes: Route[] = [
    SA_IAM_ROUTE,
    [/\/customer\/my_customer\/roles\?/, () => json({ items: [] })],
    [/\/roleassignments\?/, () => json({ items: [] })],
  ];
  const missing = makeCtx({ routes });
  await model.methods.collect_workspace_roles.execute(
    { principal: SA },
    missing.context,
  );
  const a = missing.getWrittenResources()[0].data.source as {
    status: string;
    error: string;
  };
  assertEquals(a.status, "partial");
  assertStringIncludes(a.error, "groups not collected");

  const partial = makeCtx({
    routes,
    stored: {
      [dn("groups", SA)]: {
        ...groupsDoc(SA),
        source: { status: "partial", error: "depth", truncated: true },
      },
    },
  });
  await model.methods.collect_workspace_roles.execute(
    { principal: SA },
    partial.context,
  );
  const b = partial.getWrittenResources()[0].data.source as {
    status: string;
    error: string;
  };
  assertEquals(b.status, "partial");
  assertStringIncludes(b.error, "groups are partial and truncated");

  const complete = makeCtx({
    routes,
    stored: { [dn("groups", SA)]: groupsDoc(SA) },
  });
  await model.methods.collect_workspace_roles.execute(
    { principal: SA },
    complete.context,
  );
  assertEquals(complete.getWrittenResources()[0].data.source, SOURCE_OK);
});

/** apply_diff on the project bindings with scripted setIamPolicy statuses. */
async function writeSequence(
  statuses: number[],
  landsOn: number | null,
) {
  let sets = 0;
  let landed = false;
  const { context, getWrittenResources } = makeCtx({
    stored: await storedGrantDiff(),
    routes: [
      USER_ROUTE,
      [/:getIamPolicy$/, () =>
        json({
          version: 3,
          etag: `e${sets}`,
          bindings: landed
            ? [
              { role: "roles/editor", members: ["user:new@example.org"] },
              {
                role: "roles/viewer",
                members: ["user:new@example.org"],
                condition: {
                  title: "until 2030",
                  expression:
                    "request.time < timestamp('2030-01-01T00:00:00Z')",
                },
              },
            ]
            : [],
        })],
      [/:setIamPolicy$/, () => {
        sets++;
        if (sets === landsOn) landed = true;
        const status = statuses[sets - 1] ?? 503;
        return status === 200 ? json({}) : googleError(status, `s${status}`);
      }],
    ],
  });
  await model.methods.apply_diff.execute(
    { ...APPLY_ARGS, dryRun: false, include: ["iamBindings"] },
    context,
  ).catch(() => {});
  const items = (getWrittenResources()[0].data as Record<string, any>).items
    .filter((i: { outcome: string }) => i.outcome !== "skipped")
    .map((i: { outcome: string }) => i.outcome);
  return { items, sets };
}

Deno.test("a write that lands on the retry pass is recorded as granted (409, 503, 409)", async () => {
  // First write: stale etag, nothing lands. Second write: commits, answers
  // 503. Its resend carries the old etag and gets 409.
  const result = await writeSequence([409, 503, 409], 2);
  assertEquals(result.sets, 3);
  assertEquals(result.items, ["granted", "granted"]);
});

Deno.test("a write whose retries end in 5xx is granted if it landed, failed if not", async () => {
  const landed = await writeSequence([503, 503, 503, 503, 503], 1);
  assertEquals(landed.items, ["granted", "granted"]);
  const lost = await writeSequence([503, 503, 503, 503, 503], null);
  assertEquals(lost.items, ["failed", "failed"]);
});

Deno.test("the workflows pass maxDescendants, and the grant workflow allowIncomplete, through", async () => {
  for (
    const [file, steps] of [
      ["gcp-access-audit.yaml", 1],
      ["gcp-access-compare.yaml", 2],
      ["gcp-access-grant.yaml", 3],
    ] as const
  ) {
    const yaml = await Deno.readTextFile(
      new URL(`../../../workflows/${file}`, import.meta.url),
    );
    assertMatch(yaml, /maxDescendants:\n\s+type: integer\n\s+default: 2000\n/);
    assertEquals(
      (yaml.match(/\n\s+maxDescendants: \$\{\{ inputs\.maxDescendants \}\}/g) ??
        []).length,
      steps,
      file,
    );
  }
  const grant = await Deno.readTextFile(
    new URL("../../../workflows/gcp-access-grant.yaml", import.meta.url),
  );
  assertMatch(grant, /allowIncomplete:\n\s+type: boolean\n\s+default: false\n/);
  // Both the preview and the apply step, so the approval hash matches.
  assertEquals(
    (grant.match(
      /methodName: apply_diff\n\s+inputs:\n(?:\s+\w+: [^\n]+\n)*?\s+allowIncomplete: \$\{\{ inputs\.allowIncomplete \}\}/g,
    ) ?? []).length,
    2,
  );
});

// =============================================================================
// PR review fixes
// =============================================================================

Deno.test("the test router refuses a Directory call the token's scopes do not cover", async () => {
  // groups.readonly does not cover users.get.
  const { context } = makeCtx({
    globals: {
      scopes: {
        users: "https://www.googleapis.com/auth/admin.directory.group.readonly",
      },
    },
    routes: [[/\/users\//, () => json(dirUser("a@example.org"))]],
  });
  await assertRejects(
    () =>
      model.methods.resolve_principal.execute(
        { principal: "a@example.org" },
        context,
      ),
    Error,
    "insufficient authentication scopes",
  );
});

Deno.test("a groups dry run checks membership with the default read-only group scope", async () => {
  // members.get accepts admin.directory.group.readonly (and group,
  // group.member, group.member.readonly); the router enforces that list.
  const seen: string[] = [];
  const routes = applyRoutes([]);
  routes.unshift([
    /\/groups\/dev%40example\.org\/members\/new%40example\.org$/,
    (_url, init) => {
      seen.push(new Headers(init?.headers).get("authorization") ?? "");
      return json({ email: "new@example.org", role: "MEMBER" });
    },
  ]);
  const { context, getWrittenResources } = makeCtx({
    stored: await storedGrantDiff(),
    routes,
  });
  await model.methods.apply_diff.execute(
    { ...APPLY_ARGS, dryRun: true, include: ["groups"] },
    context,
  );
  assertStringIncludes(seen[0], "admin.directory.group.readonly");
  const items = (getWrittenResources()[0].data as Record<string, any>).items;
  assertEquals(items.map((i: { outcome: string }) => i.outcome), [
    "already-present",
  ]);
  // A token without any accepted scope is refused by members.get.
  const refused = makeCtx({
    globals: {
      scopes: {
        groups: "https://www.googleapis.com/auth/admin.directory.user.readonly",
      },
    },
    stored: await storedGrantDiff(),
    routes: applyRoutes([]),
  });
  await assertRejects(() =>
    model.methods.apply_diff.execute(
      { ...APPLY_ARGS, dryRun: true, include: ["groups"] },
      refused.context,
    )
  );
  const item = (refused.getWrittenResources()[0].data as Record<string, any>)
    .items[0];
  assertEquals(item.outcome, "denied");
  assertStringIncludes(item.error, "insufficient authentication scopes");
});

Deno.test("a role grant is never sent with assignedTo null", async () => {
  const posted: unknown[] = [];
  const routes = applyRoutes([]);
  routes.unshift(
    [/\/users\/new%40example\.org/, () => {
      const { id: _id, ...noId } = dirUser("new@example.org");
      return json(noId);
    }],
    [/\/roleassignments$/, (_url, init) => {
      posted.push(JSON.parse(String(init?.body)));
      return json({});
    }],
  );
  const { context, getWrittenResources } = makeCtx({
    stored: await storedGrantDiff(),
    routes,
  });
  await assertRejects(
    () =>
      model.methods.apply_diff.execute(
        { ...APPLY_ARGS, dryRun: false, include: ["workspaceRoles"] },
        context,
      ),
    Error,
    "did not apply",
  );
  assertEquals(posted, []);
  const item = (getWrittenResources()[0].data as Record<string, any>).items[0];
  assertEquals(item.outcome, "failed");
  assertStringIncludes(item.error, "returned no id for new@example.org");
});

Deno.test("resourceTypeOf names folders and projects too", () => {
  assertEquals(
    _internal.resourceTypeOf("//cloudresourcemanager.googleapis.com/folders/5"),
    "folder",
  );
});

Deno.test("the rate limiter survives a clock that steps backward while it waits", async () => {
  // Window full at t=1000; the first sleep sees the clock step back 5s (an
  // NTP resync), the next sleep moves it past the window.
  let now = 1000;
  const sleeps: number[] = [];
  const limit = _internal.makeRateLimiter(1, {
    nowFn: () => now,
    sleepFn: (ms: number) => {
      sleeps.push(ms);
      now = sleeps.length === 1 ? now - 5000 : now + ms;
      return Promise.resolve();
    },
  });
  await limit();
  await limit();
  assertEquals(sleeps.length, 2);
});

Deno.test("the rate limiter fails loudly instead of hanging on a frozen clock", async () => {
  const limit = _internal.makeRateLimiter(1, {
    nowFn: () => 0,
    sleepFn: () => Promise.resolve(),
  });
  await limit();
  await assertRejects(
    () => limit(),
    Error,
    "rate limiter clock did not advance",
  );
  // A clock that moves with the sleep lets the second call through.
  let clock = 0;
  const moving = _internal.makeRateLimiter(1, {
    nowFn: () => clock,
    sleepFn: (ms) => {
      clock += ms;
      return Promise.resolve();
    },
  });
  await moving();
  await moving();
  assertEquals(clock, 60_000);
});
