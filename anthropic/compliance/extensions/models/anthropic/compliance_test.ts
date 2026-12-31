// Claude Enterprise Compliance Model Tests
// SPDX-License-Identifier: Apache-2.0

import {
  assertEquals,
  assertExists,
  assertRejects,
} from "jsr:@std/assert@1.0.19";
import { createModelTestContext } from "@swamp-club/swamp-testing";
import { model } from "./compliance.ts";

// ---------------------------------------------------------------------------
// Model Export Structure Tests
// ---------------------------------------------------------------------------

Deno.test("compliance model: has correct type", () => {
  assertEquals(model.type, "@webframp/anthropic/compliance");
});

Deno.test("compliance model: has valid version format", () => {
  const versionPattern = /^\d{4}\.\d{2}\.\d{2}\.\d+$/;
  assertEquals(versionPattern.test(model.version), true);
});

Deno.test("compliance model: has globalArguments with complianceKey", () => {
  assertExists(model.globalArguments);
  const shape = model.globalArguments.shape;
  assertExists(shape.complianceKey);
  assertExists(shape.orgId);
});

Deno.test("compliance model: has required resources", () => {
  assertExists(model.resources);
  assertExists(model.resources.activities);
  assertExists(model.resources.organizations);
  assertExists(model.resources.users);
  assertExists(model.resources.roles);
  assertExists(model.resources.groups);
  assertExists(model.resources.groupMembers);
  assertExists(model.resources.effectiveSettings);
  assertExists(model.resources.securityPosture);
  assertExists(model.resources.artifacts);
  assertExists(model.resources.artifactDownloads);
  assertExists(model.resources.chatArtifacts);
  assertExists(model.files.artifactContent);
});

Deno.test("compliance model: has required methods", () => {
  assertExists(model.methods);
  assertExists(model.methods.collect_activities);
  assertExists(model.methods.sync_organizations);
  assertExists(model.methods.sync_users);
  assertExists(model.methods.sync_roles);
  assertExists(model.methods.sync_groups);
  assertExists(model.methods.get_group_members);
  assertExists(model.methods.sync_effective_settings);
  assertExists(model.methods.sync_security_posture);
  assertExists(model.methods.sync_directory);
  assertExists(model.methods.list_artifacts);
  assertExists(model.methods.download_artifacts);
  assertExists(model.methods.list_chat_artifacts);
});

Deno.test("compliance model: all resources have lifetime and gc", () => {
  for (
    const [name, spec] of Object.entries(model.resources) as [
      string,
      { lifetime: string; garbageCollection: number },
    ][]
  ) {
    assertExists(spec.lifetime, `${name} missing lifetime`);
    assertExists(spec.garbageCollection, `${name} missing garbageCollection`);
  }
});

// ---------------------------------------------------------------------------
// Mock Anthropic Compliance API Server
// ---------------------------------------------------------------------------

const MOCK_ORG = {
  uuid: "a1b2c3d4-5678-9abc-def0-123456789abc",
  id: "org_abc123",
  name: "Test Org",
  type: "enterprise",
};

const MOCK_USERS = [
  {
    id: "user_1",
    email: "alice@example.com",
    name: "Alice",
    role: "primary_owner",
    created_at: "2025-01-01T00:00:00Z",
  },
  {
    id: "user_2",
    email: "bob@example.com",
    name: "Bob",
    role: "user",
    created_at: "2025-02-01T00:00:00Z",
  },
];

const MOCK_ROLES = [
  { id: "role_1", name: "admin", description: "Full access" },
  { id: "role_2", name: "user", description: "Standard access" },
];

const MOCK_GROUPS = [
  {
    id: "grp_1",
    name: "Engineering",
    description: "Eng team",
    member_count: 5,
  },
];

const MOCK_GROUP_MEMBERS = [
  {
    id: "user_1",
    email: "alice@example.com",
    name: "Alice",
    source_type: "scim",
  },
  {
    id: "user_3",
    email: "carol@example.com",
    name: "Carol",
    source_type: "direct",
  },
];

const MOCK_ACTIVITIES = [
  {
    id: "act_1",
    type: "user.login",
    created_at: "2026-07-01T10:00:00Z",
    actor: {
      type: "user",
      id: "user_1",
      email: "alice@example.com",
      name: "Alice",
    },
    organization_id: "org_abc123",
    details: null,
  },
  {
    id: "act_2",
    type: "conversation.create",
    created_at: "2026-07-01T11:00:00Z",
    actor: {
      type: "user",
      id: "user_2",
      email: "bob@example.com",
      name: "Bob",
    },
    organization_id: "org_abc123",
    details: { conversation_id: "conv_xyz" },
  },
];

const MOCK_SETTINGS = [
  { name: "data_retention_periods", value: { chat: 365, file: 365 } },
  { name: "content_redaction_enabled", value: false },
  { name: "ip_allowlist_enabled", value: true },
  { name: "sso_provisioning_mode", value: "jit" },
];

function startMockServer(
  overrides?: Record<string, unknown>,
): { url: string; server: Deno.HttpServer } {
  const server = Deno.serve({ port: 0, onListen() {} }, (req) => {
    const url = new URL(req.url);
    const path = url.pathname;

    if (path === "/v1/compliance/organizations") {
      return Response.json({ data: [MOCK_ORG], has_more: false });
    }
    if (path.endsWith("/users")) {
      return Response.json({ data: MOCK_USERS, has_more: false });
    }
    if (path.endsWith("/roles")) {
      return Response.json({ data: MOCK_ROLES, has_more: false });
    }
    if (path.match(/\/groups\/[^/]+\/members/)) {
      return Response.json({ data: MOCK_GROUP_MEMBERS, has_more: false });
    }
    // Groups listing is top-level (/v1/compliance/groups), not org-scoped
    if (path === "/v1/compliance/groups") {
      return Response.json({ data: MOCK_GROUPS, has_more: false });
    }
    if (path.endsWith("/settings")) {
      return Response.json({ data: MOCK_SETTINGS });
    }
    if (path === "/v1/compliance/activities") {
      return Response.json({
        data: overrides?.activities ?? MOCK_ACTIVITIES,
        has_more: false,
      });
    }

    return new Response(JSON.stringify({ error: "Not found" }), {
      status: 404,
    });
  });

  const addr = server.addr as Deno.NetAddr;
  return { url: `http://localhost:${addr.port}`, server };
}

function installFetchMock(mockUrl: string): () => void {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (input, init) => {
    const reqUrl = typeof input === "string"
      ? input
      : input instanceof Request
      ? input.url
      : input.toString();
    const newUrl = reqUrl.replace("https://api.anthropic.com", mockUrl);
    return originalFetch(newUrl, init);
  };
  return () => {
    globalThis.fetch = originalFetch;
  };
}

// ---------------------------------------------------------------------------
// Method Execution Tests
// ---------------------------------------------------------------------------

Deno.test({
  name: "compliance: sync_organizations discovers orgs",
  sanitizeResources: false,
  fn: async () => {
    const { url, server } = startMockServer();
    const uninstall = installFetchMock(url);
    try {
      const { context, getWrittenResources } = createModelTestContext({
        globalArgs: { complianceKey: "sk-ant-api01-test" },
        definition: {
          id: "test-id",
          name: "test-compliance",
          version: 1,
          tags: {},
        },
      });
      const result = await model.methods.sync_organizations.execute(
        {},
        context as unknown as Parameters<
          typeof model.methods.sync_organizations.execute
        >[1],
      );
      assertEquals(result.dataHandles.length, 1);
      const resources = getWrittenResources();
      assertEquals(resources.length, 1);
      assertEquals(resources[0].specName, "organizations");
      const data = resources[0].data as { organizations: typeof MOCK_ORG[] };
      assertEquals(data.organizations.length, 1);
      assertEquals(
        data.organizations[0].id,
        "a1b2c3d4-5678-9abc-def0-123456789abc",
      );
    } finally {
      uninstall();
      await server.shutdown();
    }
  },
});

Deno.test({
  name: "compliance: sync_users paginates and writes user list",
  sanitizeResources: false,
  fn: async () => {
    const { url, server } = startMockServer();
    const uninstall = installFetchMock(url);
    try {
      const { context, getWrittenResources } = createModelTestContext({
        globalArgs: {
          complianceKey: "sk-ant-api01-test",
          orgId: "org_abc123",
        },
        definition: {
          id: "test-id",
          name: "test-compliance",
          version: 1,
          tags: {},
        },
      });
      const result = await model.methods.sync_users.execute(
        {},
        context as unknown as Parameters<
          typeof model.methods.sync_users.execute
        >[1],
      );
      assertEquals(result.dataHandles.length, 1);
      const resources = getWrittenResources();
      assertEquals(resources[0].specName, "users");
      assertEquals(resources[0].name, "users");
      const data = resources[0].data as {
        users: typeof MOCK_USERS;
        count: number;
      };
      assertEquals(data.count, 2);
      assertEquals(data.users[0].email, "alice@example.com");
      assertEquals(data.users[1].role, "user");
    } finally {
      uninstall();
      await server.shutdown();
    }
  },
});

Deno.test({
  name: "compliance: sync_roles writes role list",
  sanitizeResources: false,
  fn: async () => {
    const { url, server } = startMockServer();
    const uninstall = installFetchMock(url);
    try {
      const { context, getWrittenResources } = createModelTestContext({
        globalArgs: {
          complianceKey: "sk-ant-api01-test",
          orgId: "org_abc123",
        },
        definition: {
          id: "test-id",
          name: "test-compliance",
          version: 1,
          tags: {},
        },
      });
      const result = await model.methods.sync_roles.execute(
        {},
        context as unknown as Parameters<
          typeof model.methods.sync_roles.execute
        >[1],
      );
      assertEquals(result.dataHandles.length, 1);
      const resources = getWrittenResources();
      assertEquals(resources[0].specName, "roles");
      assertEquals(resources[0].name, "roles");
      const data = resources[0].data as {
        roles: typeof MOCK_ROLES;
        count: number;
      };
      assertEquals(data.count, 2);
      assertEquals(data.roles[0].name, "admin");
    } finally {
      uninstall();
      await server.shutdown();
    }
  },
});

Deno.test({
  name: "compliance: sync_groups writes group list",
  sanitizeResources: false,
  fn: async () => {
    const { url, server } = startMockServer();
    const uninstall = installFetchMock(url);
    try {
      const { context, getWrittenResources } = createModelTestContext({
        globalArgs: {
          complianceKey: "sk-ant-api01-test",
          orgId: "org_abc123",
        },
        definition: {
          id: "test-id",
          name: "test-compliance",
          version: 1,
          tags: {},
        },
      });
      const result = await model.methods.sync_groups.execute(
        {},
        context as unknown as Parameters<
          typeof model.methods.sync_groups.execute
        >[1],
      );
      assertEquals(result.dataHandles.length, 1);
      const resources = getWrittenResources();
      assertEquals(resources[0].specName, "groups");
      assertEquals(resources[0].name, "groups");
      const data = resources[0].data as {
        groups: typeof MOCK_GROUPS;
        count: number;
      };
      assertEquals(data.count, 1);
      assertEquals(data.groups[0].name, "Engineering");
    } finally {
      uninstall();
      await server.shutdown();
    }
  },
});

Deno.test({
  name: "compliance: get_group_members returns members with source type",
  sanitizeResources: false,
  fn: async () => {
    const { url, server } = startMockServer();
    const uninstall = installFetchMock(url);
    try {
      const { context, getWrittenResources } = createModelTestContext({
        globalArgs: {
          complianceKey: "sk-ant-api01-test",
          orgId: "org_abc123",
        },
        definition: {
          id: "test-id",
          name: "test-compliance",
          version: 1,
          tags: {},
        },
      });
      const result = await model.methods.get_group_members.execute(
        { groupId: "grp_1" },
        context as unknown as Parameters<
          typeof model.methods.get_group_members.execute
        >[1],
      );
      assertEquals(result.dataHandles.length, 1);
      const resources = getWrittenResources();
      assertEquals(resources[0].specName, "groupMembers");
      assertEquals(resources[0].name, "member:grp_1");
      const data = resources[0].data as {
        members: typeof MOCK_GROUP_MEMBERS;
        groupName: string;
      };
      assertEquals(data.members.length, 2);
      assertEquals(data.members[0].source_type, "scim");
      assertEquals(data.members[1].source_type, "direct");
      assertEquals(data.groupName, "Engineering");
    } finally {
      uninstall();
      await server.shutdown();
    }
  },
});

Deno.test({
  name:
    "compliance: get_group_members namespaces groupId so it can't collide with a fixed spec literal",
  sanitizeResources: false,
  fn: async () => {
    const { url, server } = startMockServer();
    const uninstall = installFetchMock(url);
    try {
      const { context, getWrittenResources } = createModelTestContext({
        globalArgs: {
          complianceKey: "sk-ant-api01-test",
          orgId: "org_abc123",
        },
        definition: {
          id: "test-id",
          name: "test-compliance",
          version: 1,
          tags: {},
        },
      });
      // "users" is also the fixed instance name sync_users writes to. If a
      // group happened to have this ID, get_group_members must not land on
      // the same data name.
      await model.methods.get_group_members.execute(
        { groupId: "users" },
        context as unknown as Parameters<
          typeof model.methods.get_group_members.execute
        >[1],
      );
      const resources = getWrittenResources();
      assertEquals(resources[0].specName, "groupMembers");
      assertEquals(resources[0].name, "member:users");
    } finally {
      uninstall();
      await server.shutdown();
    }
  },
});

Deno.test({
  name: "compliance: sync_effective_settings writes settings array",
  sanitizeResources: false,
  fn: async () => {
    const { url, server } = startMockServer();
    const uninstall = installFetchMock(url);
    try {
      const { context, getWrittenResources } = createModelTestContext({
        globalArgs: {
          complianceKey: "sk-ant-api01-test",
          orgId: "org_abc123",
        },
        definition: {
          id: "test-id",
          name: "test-compliance",
          version: 1,
          tags: {},
        },
      });
      const result = await model.methods.sync_effective_settings.execute(
        {},
        context as unknown as Parameters<
          typeof model.methods.sync_effective_settings.execute
        >[1],
      );
      assertEquals(result.dataHandles.length, 1);
      const resources = getWrittenResources();
      assertEquals(resources[0].specName, "effectiveSettings");
      assertEquals(resources[0].name, "effectiveSettings");
      const data = resources[0].data as {
        settings: { name: string; value: unknown }[];
        count: number;
      };
      assertEquals(data.count, 4);
      assertEquals(data.settings[0].name, "data_retention_periods");
      assertEquals(data.settings[2].name, "ip_allowlist_enabled");
    } finally {
      uninstall();
      await server.shutdown();
    }
  },
});

Deno.test({
  name: "compliance: collect_activities writes activity feed",
  sanitizeResources: false,
  fn: async () => {
    const { url, server } = startMockServer();
    const uninstall = installFetchMock(url);
    try {
      const { context, getWrittenResources } = createModelTestContext({
        globalArgs: { complianceKey: "sk-ant-api01-test" },
        definition: {
          id: "test-id",
          name: "test-compliance",
          version: 1,
          tags: {},
        },
      });
      const result = await model.methods.collect_activities.execute(
        {},
        context as unknown as Parameters<
          typeof model.methods.collect_activities.execute
        >[1],
      );
      assertEquals(result.dataHandles.length, 1);
      const resources = getWrittenResources();
      assertEquals(resources[0].specName, "activities");
      const data = resources[0].data as {
        activities: typeof MOCK_ACTIVITIES;
        count: number;
        has_more: boolean;
        newest_id: string;
        oldest_id: string;
      };
      assertEquals(data.count, 2);
      assertEquals(data.has_more, false);
      assertEquals(data.newest_id, "act_1");
      assertEquals(data.oldest_id, "act_2");
    } finally {
      uninstall();
      await server.shutdown();
    }
  },
});

Deno.test({
  name: "compliance: sync_directory writes users, roles, and groups",
  sanitizeResources: false,
  fn: async () => {
    const { url, server } = startMockServer();
    const uninstall = installFetchMock(url);
    try {
      const { context, getWrittenResources } = createModelTestContext({
        globalArgs: {
          complianceKey: "sk-ant-api01-test",
          orgId: "org_abc123",
        },
        definition: {
          id: "test-id",
          name: "test-compliance",
          version: 1,
          tags: {},
        },
      });
      const result = await model.methods.sync_directory.execute(
        {},
        context as unknown as Parameters<
          typeof model.methods.sync_directory.execute
        >[1],
      );
      assertEquals(result.dataHandles.length, 3);
      const resources = getWrittenResources();
      const specNames = resources.map((r) => r.specName).sort();
      assertEquals(specNames, ["groups", "roles", "users"]);
      // Each spec must write to a distinct instance name — a shared name
      // (e.g. orgId, or any other single literal reused across specs) causes
      // sync methods to overwrite each other's data, since swamp's storage
      // key is (modelId, name) and does not include specName.
      const names = resources.map((r) => r.name).sort();
      assertEquals(names, ["groups", "roles", "users"]);
    } finally {
      uninstall();
      await server.shutdown();
    }
  },
});

// ---------------------------------------------------------------------------
// Auto-Discovery & Pagination Tests
// ---------------------------------------------------------------------------

Deno.test({
  name: "compliance: resolveOrgId auto-discovers org when orgId omitted",
  sanitizeResources: false,
  fn: async () => {
    const { url, server } = startMockServer();
    const uninstall = installFetchMock(url);
    try {
      const { context, getWrittenResources } = createModelTestContext({
        globalArgs: { complianceKey: "sk-ant-api01-test" },
        definition: {
          id: "test-id",
          name: "test-compliance",
          version: 1,
          tags: {},
        },
      });
      await model.methods.sync_users.execute(
        {},
        context as unknown as Parameters<
          typeof model.methods.sync_users.execute
        >[1],
      );
      const resources = getWrittenResources();
      assertEquals(resources[0].specName, "users");
      assertEquals(resources[0].name, "users");
    } finally {
      uninstall();
      await server.shutdown();
    }
  },
});

Deno.test({
  name: "compliance: paginateAll handles multi-page responses",
  sanitizeResources: false,
  fn: async () => {
    let requestCount = 0;
    const server = Deno.serve({ port: 0, onListen() {} }, (req) => {
      const url = new URL(req.url);
      const path = url.pathname;

      if (path === "/v1/compliance/organizations") {
        return Response.json({ data: [MOCK_ORG], has_more: false });
      }
      if (path.endsWith("/users")) {
        requestCount++;
        // The real directory endpoints reject the activity feed's cursor.
        if (url.searchParams.has("after_id")) {
          return Response.json({
            type: "error",
            error: {
              type: "invalid_request_error",
              message: "Unknown query parameter: 'after_id'.",
            },
          }, { status: 400 });
        }
        const pageToken = url.searchParams.get("page");
        if (!pageToken) {
          return Response.json({
            data: [MOCK_USERS[0]],
            has_more: true,
            next_page: "page_tok_2",
          });
        }
        if (pageToken !== "page_tok_2") {
          return new Response("bad page token", { status: 400 });
        }
        return Response.json({
          data: [MOCK_USERS[1]],
          has_more: false,
          next_page: null,
        });
      }
      return new Response("Not found", { status: 404 });
    });
    const addr = server.addr as Deno.NetAddr;
    const mockUrl = `http://localhost:${addr.port}`;
    const uninstall = installFetchMock(mockUrl);
    try {
      const { context, getWrittenResources } = createModelTestContext({
        globalArgs: {
          complianceKey: "sk-ant-api01-test",
          orgId: "org_abc123",
        },
        definition: {
          id: "test-id",
          name: "test-compliance",
          version: 1,
          tags: {},
        },
      });
      await model.methods.sync_users.execute(
        {},
        context as unknown as Parameters<
          typeof model.methods.sync_users.execute
        >[1],
      );
      assertEquals(requestCount, 2);
      const resources = getWrittenResources();
      const data = resources[0].data as { users: unknown[]; count: number };
      assertEquals(data.count, 2);
    } finally {
      uninstall();
      await server.shutdown();
    }
  },
});

Deno.test({
  name: "compliance: collect_activities passes filter arguments",
  sanitizeResources: false,
  fn: async () => {
    const captured: Record<string, string> = {};
    let capturedTypes: string[] = [];
    let sawBareTypes = true;
    const server = Deno.serve({ port: 0, onListen() {} }, (req: Request) => {
      const url = new URL(req.url);
      if (url.pathname === "/v1/compliance/activities") {
        for (const [k, v] of url.searchParams) captured[k] = v;
        capturedTypes = url.searchParams.getAll("activity_types[]");
        sawBareTypes = url.searchParams.has("activity_types");
        return Response.json({ data: MOCK_ACTIVITIES, has_more: false });
      }
      return new Response("Not found", { status: 404 });
    });
    const addr = server.addr as Deno.NetAddr;
    const mockUrl = `http://localhost:${addr.port}`;
    const uninstall = installFetchMock(mockUrl);
    try {
      const { context } = createModelTestContext({
        globalArgs: { complianceKey: "sk-ant-api01-test" },
        definition: {
          id: "test-id",
          name: "test-compliance",
          version: 1,
          tags: {},
        },
      });
      await model.methods.collect_activities.execute(
        {
          activity_types: "claude_chat_created, github_integration_updated,,",
          since: "2026-07-01T00:00:00Z",
          limit: "500",
        },
        context as unknown as Parameters<
          typeof model.methods.collect_activities.execute
        >[1],
      );
      // Repeated `activity_types[]` keys, trimmed, with empties dropped; the
      // bare `activity_types` key is what the API rejects with HTTP 400.
      assertEquals(capturedTypes, [
        "claude_chat_created",
        "github_integration_updated",
      ]);
      assertEquals(sawBareTypes, false);
      assertEquals(captured["created_at.gte"], "2026-07-01T00:00:00.000Z");
      assertEquals(captured["limit"], "500");
    } finally {
      uninstall();
      await server.shutdown();
    }
  },
});

Deno.test({
  name:
    "compliance: collect_activities omits activity_types[] when unset or blank",
  sanitizeResources: false,
  fn: async () => {
    const seen: string[] = [];
    const server = Deno.serve({ port: 0, onListen() {} }, (req: Request) => {
      const url = new URL(req.url);
      if (url.pathname === "/v1/compliance/activities") {
        seen.push(url.search);
        return Response.json({ data: MOCK_ACTIVITIES, has_more: false });
      }
      return new Response("Not found", { status: 404 });
    });
    const addr = server.addr as Deno.NetAddr;
    const uninstall = installFetchMock(`http://localhost:${addr.port}`);
    try {
      const { context } = createModelTestContext({
        globalArgs: { complianceKey: "sk-ant-api01-test" },
        definition: {
          id: "test-id",
          name: "test-compliance",
          version: 1,
          tags: {},
        },
      });
      const ctx = context as unknown as Parameters<
        typeof model.methods.collect_activities.execute
      >[1];
      await model.methods.collect_activities.execute({}, ctx);
      await model.methods.collect_activities.execute(
        { activity_types: " , " },
        ctx,
      );
      assertEquals(seen.length, 2);
      for (const search of seen) {
        assertEquals(search.includes("activity_types"), false);
      }
    } finally {
      uninstall();
      await server.shutdown();
    }
  },
});

Deno.test({
  name: "compliance: collect_activities rejects a malformed since timestamp",
  sanitizeResources: false,
  fn: async () => {
    const { context } = createModelTestContext({
      globalArgs: { complianceKey: "sk-ant-api01-test" },
      definition: {
        id: "test-id",
        name: "test-compliance",
        version: 1,
        tags: {},
      },
    });
    await assertRejects(
      () =>
        model.methods.collect_activities.execute(
          { since: "not-a-timestamp" },
          context as unknown as Parameters<
            typeof model.methods.collect_activities.execute
          >[1],
        ),
      Error,
      "not a valid ISO-8601 timestamp",
    );
  },
});

Deno.test({
  name: "compliance: sync_effective_settings handles object-style response",
  sanitizeResources: false,
  fn: async () => {
    const server = Deno.serve({ port: 0, onListen() {} }, (req) => {
      const url = new URL(req.url);
      const path = url.pathname;
      if (path === "/v1/compliance/organizations") {
        return Response.json({ data: [MOCK_ORG], has_more: false });
      }
      if (path.endsWith("/settings")) {
        return Response.json({
          data_retention_days: 365,
          sso_mode: "jit",
          ip_allowlist_enabled: true,
        });
      }
      return new Response("Not found", { status: 404 });
    });
    const addr = server.addr as Deno.NetAddr;
    const mockUrl = `http://localhost:${addr.port}`;
    const uninstall = installFetchMock(mockUrl);
    try {
      const { context, getWrittenResources } = createModelTestContext({
        globalArgs: {
          complianceKey: "sk-ant-api01-test",
          orgId: "org_abc123",
        },
        definition: {
          id: "test-id",
          name: "test-compliance",
          version: 1,
          tags: {},
        },
      });
      await model.methods.sync_effective_settings.execute(
        {},
        context as unknown as Parameters<
          typeof model.methods.sync_effective_settings.execute
        >[1],
      );
      const resources = getWrittenResources();
      const data = resources[0].data as {
        settings: { name: string; value: unknown }[];
        count: number;
      };
      assertEquals(data.count, 3);
      const names = data.settings.map((s) => s.name).sort();
      assertEquals(names, [
        "data_retention_days",
        "ip_allowlist_enabled",
        "sso_mode",
      ]);
    } finally {
      uninstall();
      await server.shutdown();
    }
  },
});

// ---------------------------------------------------------------------------
// Error Handling Tests
// ---------------------------------------------------------------------------

Deno.test({
  name: "compliance: API error throws with status and body",
  sanitizeResources: false,
  fn: async () => {
    const server = Deno.serve({ port: 0, onListen() {} }, () => {
      return new Response(
        JSON.stringify({ error: { message: "Invalid API key" } }),
        { status: 401 },
      );
    });
    const addr = server.addr as Deno.NetAddr;
    const mockUrl = `http://localhost:${addr.port}`;
    const uninstall = installFetchMock(mockUrl);
    try {
      const { context } = createModelTestContext({
        globalArgs: { complianceKey: "sk-ant-api01-bad" },
        definition: {
          id: "test-id",
          name: "test-compliance",
          version: 1,
          tags: {},
        },
      });
      await assertRejects(
        () =>
          model.methods.sync_organizations.execute(
            {},
            context as unknown as Parameters<
              typeof model.methods.sync_organizations.execute
            >[1],
          ),
        Error,
        "401",
      );
    } finally {
      uninstall();
      await server.shutdown();
    }
  },
});

Deno.test({
  name:
    "compliance: org ID auto-discovery fails with descriptive error on empty response",
  sanitizeResources: false,
  fn: async () => {
    const server = Deno.serve({ port: 0, onListen() {} }, (req) => {
      const url = new URL(req.url);
      if (url.pathname === "/v1/compliance/organizations") {
        return Response.json({ data: [], has_more: false });
      }
      return new Response("Not found", { status: 404 });
    });
    const addr = server.addr as Deno.NetAddr;
    const mockUrl = `http://localhost:${addr.port}`;
    const uninstall = installFetchMock(mockUrl);
    try {
      const { context } = createModelTestContext({
        globalArgs: { complianceKey: "sk-ant-api01-test" },
        definition: {
          id: "test-id",
          name: "test-compliance",
          version: 1,
          tags: {},
        },
      });
      await assertRejects(
        () =>
          model.methods.sync_users.execute(
            {},
            context as unknown as Parameters<
              typeof model.methods.sync_users.execute
            >[1],
          ),
        Error,
        "Could not discover org ID",
      );
    } finally {
      uninstall();
      await server.shutdown();
    }
  },
});

Deno.test({
  name: "compliance: sync_users maps full_name and organization_role",
  sanitizeResources: false,
  fn: async () => {
    const server = Deno.serve({ port: 0, onListen() {} }, (req) => {
      const path = new URL(req.url).pathname;
      if (path.endsWith("/users")) {
        return Response.json({
          data: [{
            id: "user_01XyDMpzjS89pFZXqSFUBDr6",
            full_name: "Priya Sharma",
            email: "priya@example.com",
            organization_role: "admin",
            created_at: "2025-06-01T10:00:00Z",
          }],
          has_more: false,
          next_page: null,
        });
      }
      return new Response("Not found", { status: 404 });
    });
    const addr = server.addr as Deno.NetAddr;
    const uninstall = installFetchMock(`http://localhost:${addr.port}`);
    try {
      const { context, getWrittenResources } = createModelTestContext({
        globalArgs: { complianceKey: "sk-ant-api01-test", orgId: "org_abc123" },
        definition: {
          id: "test-id",
          name: "test-compliance",
          version: 1,
          tags: {},
        },
      });
      await model.methods.sync_users.execute(
        {},
        context as unknown as Parameters<
          typeof model.methods.sync_users.execute
        >[1],
      );
      const data = getWrittenResources()[0].data as {
        users: { name: string | null; role: string }[];
      };
      assertEquals(data.users[0].name, "Priya Sharma");
      assertEquals(data.users[0].role, "admin");
    } finally {
      uninstall();
      await server.shutdown();
    }
  },
});

Deno.test({
  name: "compliance: sync_roles follows next_page",
  sanitizeResources: false,
  fn: async () => {
    const server = Deno.serve({ port: 0, onListen() {} }, (req) => {
      const url = new URL(req.url);
      if (url.pathname.endsWith("/roles")) {
        return url.searchParams.get("page") === "r2"
          ? Response.json({
            data: [MOCK_ROLES[0]],
            has_more: false,
            next_page: null,
          })
          : Response.json({
            data: [MOCK_ROLES[0]],
            has_more: true,
            next_page: "r2",
          });
      }
      return new Response("Not found", { status: 404 });
    });
    const addr = server.addr as Deno.NetAddr;
    const uninstall = installFetchMock(`http://localhost:${addr.port}`);
    try {
      const { context, getWrittenResources } = createModelTestContext({
        globalArgs: { complianceKey: "sk-ant-api01-test", orgId: "org_abc123" },
        definition: {
          id: "test-id",
          name: "test-compliance",
          version: 1,
          tags: {},
        },
      });
      await model.methods.sync_roles.execute(
        {},
        context as unknown as Parameters<
          typeof model.methods.sync_roles.execute
        >[1],
      );
      const data = getWrittenResources()[0].data as {
        count: number;
        has_more: boolean;
      };
      assertEquals(data.count, 2);
      assertEquals(data.has_more, false);
    } finally {
      uninstall();
      await server.shutdown();
    }
  },
});

Deno.test({
  name: "compliance: collect_activities sends actor_ids[] and until",
  sanitizeResources: false,
  fn: async () => {
    let actorIds: string[] = [];
    let sawBare = true;
    let until: string | null = null;
    const server = Deno.serve({ port: 0, onListen() {} }, (req: Request) => {
      const url = new URL(req.url);
      actorIds = url.searchParams.getAll("actor_ids[]");
      sawBare = url.searchParams.has("actor_ids");
      until = url.searchParams.get("created_at.lte");
      return Response.json({ data: MOCK_ACTIVITIES, has_more: false });
    });
    const addr = server.addr as Deno.NetAddr;
    const uninstall = installFetchMock(`http://localhost:${addr.port}`);
    try {
      const { context } = createModelTestContext({
        globalArgs: { complianceKey: "sk-ant-api01-test" },
        definition: { id: "t", name: "t", version: 1, tags: {} },
      });
      await model.methods.collect_activities.execute(
        {
          actor_ids: " user_01a, user_01b,,",
          until: "2026-09-30T00:00:00Z",
        },
        context as unknown as Parameters<
          typeof model.methods.collect_activities.execute
        >[1],
      );
      assertEquals(actorIds, ["user_01a", "user_01b"]);
      assertEquals(sawBare, false);
      assertEquals(until, "2026-09-30T00:00:00.000Z");
    } finally {
      uninstall();
      await server.shutdown();
    }
  },
});

Deno.test({
  name: "compliance: collect_activities follows last_id via after_id",
  sanitizeResources: false,
  fn: async () => {
    const cursors: (string | null)[] = [];
    const server = Deno.serve({ port: 0, onListen() {} }, (req: Request) => {
      const url = new URL(req.url);
      const after = url.searchParams.get("after_id");
      cursors.push(after);
      if (!after) {
        return Response.json({
          data: [MOCK_ACTIVITIES[0]],
          has_more: true,
          first_id: "act_1",
          last_id: "act_1",
        });
      }
      return Response.json({
        data: [MOCK_ACTIVITIES[1]],
        has_more: false,
        first_id: "act_2",
        last_id: "act_2",
      });
    });
    const addr = server.addr as Deno.NetAddr;
    const uninstall = installFetchMock(`http://localhost:${addr.port}`);
    try {
      const { context, getWrittenResources } = createModelTestContext({
        globalArgs: { complianceKey: "sk-ant-api01-test" },
        definition: { id: "t", name: "t", version: 1, tags: {} },
      });
      const run = (args: Record<string, string>) =>
        model.methods.collect_activities.execute(
          args,
          context as unknown as Parameters<
            typeof model.methods.collect_activities.execute
          >[1],
        );

      // Default: one page, with a cursor to resume from.
      await run({});
      let data = getWrittenResources().at(-1)!.data as {
        count: number;
        has_more: boolean;
        next_cursor: string | null;
      };
      assertEquals(cursors, [null]);
      assertEquals(data.count, 1);
      assertEquals(data.has_more, true);
      assertEquals(data.next_cursor, "act_1");

      // max_pages follows last_id as after_id until has_more is false.
      cursors.length = 0;
      await run({ max_pages: "5" });
      data = getWrittenResources().at(-1)!.data as typeof data;
      assertEquals(cursors, [null, "act_1"]);
      assertEquals(data.count, 2);
      assertEquals(data.has_more, false);
      assertEquals(data.next_cursor, null);

      // Resume from a stored cursor.
      cursors.length = 0;
      await run({ after_id: "act_1" });
      assertEquals(cursors, ["act_1"]);
    } finally {
      uninstall();
      await server.shutdown();
    }
  },
});

// ---------------------------------------------------------------------------
// Review hardening: pagination edge cases and argument validation
// ---------------------------------------------------------------------------

type Handler = (req: Request, url: URL) => Response;

async function withMock(
  handler: Handler,
  fn: (
    run: <T extends keyof typeof model.methods>(
      method: T,
      args: Record<string, unknown>,
    ) => Promise<void>,
    written: () => { specName: string; name: string; data: any }[],
  ) => Promise<void>,
): Promise<void> {
  const server = Deno.serve({ port: 0, onListen() {} }, (req) => {
    return handler(req, new URL(req.url));
  });
  const addr = server.addr as Deno.NetAddr;
  const uninstall = installFetchMock(`http://localhost:${addr.port}`);
  try {
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs: { complianceKey: "sk-ant-api01-test", orgId: "org_abc123" },
      definition: { id: "t", name: "t", version: 1, tags: {} },
    });
    await fn(
      async (method, args) => {
        // deno-lint-ignore no-explicit-any
        await (model.methods[method] as any).execute(args, context);
      },
      // deno-lint-ignore no-explicit-any
      () => getWrittenResources() as any,
    );
  } finally {
    uninstall();
    await server.shutdown();
  }
}

Deno.test({
  name:
    "compliance: get_group_members pages members, resolves name from a later groups page, encodes the id",
  sanitizeResources: false,
  fn: async () => {
    const paths: string[] = [];
    await withMock((_req, url) => {
      paths.push(url.pathname + url.search);
      if (url.pathname === "/v1/compliance/groups") {
        return url.searchParams.get("page") === "g2"
          ? Response.json({
            data: [{ id: "grp/2", name: "Second page group" }],
            has_more: false,
            next_page: null,
          })
          : Response.json({
            data: [{ id: "grp_1", name: "First" }],
            has_more: true,
            next_page: "g2",
          });
      }
      if (url.pathname.endsWith("/members")) {
        return url.searchParams.get("page") === "m2"
          ? Response.json({
            data: [{ user_id: "user_2", email: "b@example.com" }],
            has_more: false,
            next_page: null,
          })
          : Response.json({
            data: [{ user_id: "user_1", email: "a@example.com" }],
            has_more: true,
            next_page: "m2",
          });
      }
      return new Response("Not found", { status: 404 });
    }, async (run, written) => {
      await run("get_group_members", { groupId: "grp/2" });
      const data = written()[0].data;
      assertEquals(data.count, 2);
      assertEquals(data.has_more, false);
      assertEquals(data.groupName, "Second page group");
      assertEquals(data.members.map((m: any) => m.id), ["user_1", "user_2"]);
      // The slash in the ID must not change the request path.
      assertEquals(
        paths.some((p) =>
          p.startsWith("/v1/compliance/groups/grp%2F2/members")
        ),
        true,
      );
    });
  },
});

Deno.test({
  name:
    "compliance: sync_directory follows next_page for users, roles and groups",
  sanitizeResources: false,
  fn: async () => {
    const two = (items: [unknown, unknown], page: string | null) =>
      page === "p2"
        ? Response.json({ data: [items[1]], has_more: false, next_page: null })
        : Response.json({ data: [items[0]], has_more: true, next_page: "p2" });
    await withMock((_req, url) => {
      const page = url.searchParams.get("page");
      if (url.pathname.endsWith("/users")) {
        return two([MOCK_USERS[0], MOCK_USERS[1]], page);
      }
      if (url.pathname.endsWith("/roles")) {
        return two(
          [{ id: "role_a", name: "A" }, { id: "role_b", name: "B" }],
          page,
        );
      }
      if (url.pathname === "/v1/compliance/groups") {
        return two(
          [{ id: "grp_a", name: "A" }, { id: "grp_b", name: "B" }],
          page,
        );
      }
      return new Response("Not found", { status: 404 });
    }, async (run, written) => {
      await run("sync_directory", {});
      const byName = Object.fromEntries(
        written().map((r) => [r.specName, r.data]),
      );
      assertEquals(byName.users.count, 2);
      assertEquals(byName.roles.roles.map((r: any) => r.id), [
        "role_a",
        "role_b",
      ]);
      assertEquals(byName.groups.groups.map((g: any) => g.id), [
        "grp_a",
        "grp_b",
      ]);
      for (const k of ["users", "roles", "groups"]) {
        assertEquals(byName[k].has_more, false);
      }
    });
  },
});

Deno.test({
  name:
    "compliance: directory pagination reports truncation at the 20-page cap",
  sanitizeResources: false,
  fn: async () => {
    let requests = 0;
    await withMock((_req, url) => {
      requests++;
      return Response.json({
        data: [MOCK_USERS[0]],
        has_more: true,
        next_page: `tok_${url.searchParams.get("page") ?? "0"}_${requests}`,
      });
    }, async (run, written) => {
      await run("sync_users", {});
      assertEquals(requests, 20);
      assertEquals(written()[0].data.has_more, true);
      assertEquals(written()[0].data.count, 20);
    });
  },
});

Deno.test({
  name:
    "compliance: directory pagination reports has_more when next_page is missing",
  sanitizeResources: false,
  fn: async () => {
    let requests = 0;
    await withMock(() => {
      requests++;
      return Response.json({
        data: MOCK_USERS,
        has_more: true,
        next_page: null,
      });
    }, async (run, written) => {
      await run("sync_users", {});
      assertEquals(requests, 1);
      assertEquals(written()[0].data.has_more, true);
    });
  },
});

Deno.test({
  name:
    "compliance: directory pagination follows next_page when has_more is absent",
  sanitizeResources: false,
  fn: async () => {
    let requests = 0;
    await withMock((_req, url) => {
      requests++;
      return url.searchParams.get("page") === "p2"
        ? Response.json({ data: [MOCK_USERS[1]], next_page: null })
        : Response.json({ data: [MOCK_USERS[0]], next_page: "p2" });
    }, async (run, written) => {
      await run("sync_users", {});
      assertEquals(requests, 2);
      assertEquals(written()[0].data.count, 2);
      assertEquals(written()[0].data.has_more, false);
    });
  },
});

Deno.test({
  name: "compliance: directory pagination stops when the page token repeats",
  sanitizeResources: false,
  fn: async () => {
    let requests = 0;
    await withMock(() => {
      requests++;
      return Response.json({
        data: [MOCK_USERS[0]],
        has_more: true,
        next_page: "same",
      });
    }, async (run, written) => {
      await run("sync_users", {});
      // Page 1 yields "same"; page 2 yields "same" again, which is a repeat.
      assertEquals(requests, 2);
      assertEquals(written()[0].data.has_more, true);
    });
  },
});

Deno.test({
  name:
    "compliance: collect_activities stops on a cursor that does not advance",
  sanitizeResources: false,
  fn: async () => {
    let requests = 0;
    await withMock(() => {
      requests++;
      return Response.json({ data: [], has_more: true, last_id: "act_1" });
    }, async (run, written) => {
      await run("collect_activities", { after_id: " act_1 ", max_pages: "50" });
      assertEquals(requests, 1);
      const data = written()[0].data;
      // The API claimed more data, so the output must not say "complete".
      assertEquals(data.has_more, true);
      assertEquals(data.stalled, true);
      assertEquals(data.next_cursor, null);
      assertEquals(data.filters.after_id, "act_1");
    });
  },
});

Deno.test({
  name: "compliance: collect_activities treats a blank after_id as no cursor",
  sanitizeResources: false,
  fn: async () => {
    let sawAfter: boolean | null = null;
    await withMock((_req, url) => {
      sawAfter = url.searchParams.has("after_id");
      return Response.json({ data: [], has_more: false });
    }, async (run) => {
      await run("collect_activities", { after_id: "   " });
      assertEquals(sawAfter, false);
    });
  },
});

Deno.test({
  name: "compliance: collect_activities rejects bad numeric and time arguments",
  sanitizeResources: false,
  fn: async () => {
    let requests = 0;
    await withMock(() => {
      requests++;
      return Response.json({ data: [], has_more: false });
    }, async (run) => {
      const bad: [Record<string, string>, string][] = [
        [{ limit: "-5" }, "limit"],
        [{ limit: "0" }, "limit"],
        [{ limit: "abc" }, "limit"],
        [{ max_pages: "0" }, "max_pages"],
        [{ max_pages: "abc" }, "max_pages"],
        [{ since: "foo 1" }, "since"],
        [{ since: "2026-10-01T10:00:00" }, "no timezone"],
        [{ since: "2026-10-01 10:00" }, "no timezone"],
        [{ since: "2026-02-31" }, "real calendar date"],
        [{ until: "2026-13-45" }, "real calendar date"],
        [{ until: "2026" }, "not a valid ISO-8601 timestamp"],
        [{ since: "0050-01-01" }, "year must be between"],
        [{ until: "2026-10-01T24:00:00Z" }, "not a valid ISO-8601 timestamp"],
        [{ until: "2026-10-01T10:60:00Z" }, "not a valid ISO-8601 timestamp"],
        [{ until: "9999-12-31T23:59:59-05:00" }, "year must be between"],
        [
          { since: "2026-10-01T00:00:00Z", until: "2026-09-01T00:00:00Z" },
          "earlier than since",
        ],
      ];
      for (const [args, text] of bad) {
        await assertRejects(() => run("collect_activities", args), Error, text);
      }
      assertEquals(requests, 0);
    });
  },
});

Deno.test({
  name: "compliance: collect_activities normalizes since/until to UTC ISO",
  sanitizeResources: false,
  fn: async () => {
    let gte: string | null = null;
    let lte: string | null = null;
    await withMock((_req, url) => {
      gte = url.searchParams.get("created_at.gte");
      lte = url.searchParams.get("created_at.lte");
      return Response.json({ data: [], has_more: false });
    }, async (run) => {
      await run("collect_activities", {
        since: "2026-10-01T02:00:00+02:00",
        until: "2026-10-02",
      });
      assertEquals(gte, "2026-10-01T00:00:00.000Z");
      assertEquals(lte, "2026-10-02T00:00:00.000Z");
    });
  },
});

Deno.test({
  name:
    "compliance: collect_activities reports has_more when the API gives no cursor",
  sanitizeResources: false,
  fn: async () => {
    await withMock(() => {
      return Response.json({
        data: [MOCK_ACTIVITIES[0]],
        has_more: true,
        last_id: null,
      });
    }, async (run, written) => {
      // Falls back to the last item's id, which advances from no cursor...
      await run("collect_activities", { max_pages: "1" });
      assertEquals(written()[0].data.has_more, true);
      assertEquals(written()[0].data.next_cursor, "act_1");
    });
    await withMock(() => {
      return Response.json({ data: [], has_more: true });
    }, async (run, written) => {
      // ...but an empty page with has_more and no cursor is a stall.
      await run("collect_activities", {});
      const data = written()[0].data;
      assertEquals(data.has_more, true);
      assertEquals(data.stalled, true);
      assertEquals(data.next_cursor, null);
    });
  },
});

Deno.test({
  name: "compliance: collect_activities ignores a non-string last_id",
  sanitizeResources: false,
  fn: async () => {
    let requests = 0;
    await withMock(() => {
      requests++;
      return Response.json({ data: [], has_more: true, last_id: 123 });
    }, async (run, written) => {
      await run("collect_activities", { max_pages: "5" });
      assertEquals(requests, 1);
      assertEquals(written()[0].data.stalled, true);
      assertEquals(written()[0].data.next_cursor, null);
    });
  },
});

Deno.test({
  name:
    "compliance: directory pagination is complete when the 20th page ends it",
  sanitizeResources: false,
  fn: async () => {
    let requests = 0;
    await withMock(() => {
      requests++;
      return requests < 20
        ? Response.json({
          data: [MOCK_USERS[0]],
          has_more: true,
          next_page: `tok_${requests}`,
        })
        : Response.json({
          data: [MOCK_USERS[1]],
          has_more: false,
          next_page: null,
        });
    }, async (run, written) => {
      await run("sync_users", {});
      assertEquals(requests, 20);
      assertEquals(written()[0].data.count, 20);
      assertEquals(written()[0].data.has_more, false);
    });
  },
});

Deno.test({
  name: "compliance: sync_directory writes nothing when a later fetch fails",
  sanitizeResources: false,
  fn: async () => {
    await withMock((_req, url) => {
      if (url.pathname.endsWith("/users")) {
        return Response.json({ data: MOCK_USERS, has_more: false });
      }
      return new Response("rate limited", {
        status: 429,
        headers: { "retry-after": "0" },
      });
    }, async (run, written) => {
      await assertRejects(() => run("sync_directory", {}), Error, "429");
      assertEquals(written().length, 0);
    });
  },
});

Deno.test({
  name: "compliance: get_group_members reads full_name for member names",
  sanitizeResources: false,
  fn: async () => {
    await withMock((_req, url) => {
      if (url.pathname.endsWith("/members")) {
        return Response.json({
          data: [{
            user_id: "user_1",
            email: "a@example.com",
            full_name: "Ann",
          }],
          has_more: false,
        });
      }
      return Response.json({ data: [], has_more: false });
    }, async (run, written) => {
      await run("get_group_members", { groupId: "grp_x" });
      assertEquals(written()[0].data.members[0].name, "Ann");
      assertEquals(written()[0].data.groupName, "grp_x");
    });
  },
});

Deno.test({
  name: "compliance: collect_activities completes when has_more is absent",
  sanitizeResources: false,
  fn: async () => {
    await withMock(() => {
      return Response.json({ data: [MOCK_ACTIVITIES[0]], last_id: "act_1" });
    }, async (run, written) => {
      await run("collect_activities", { max_pages: "5" });
      const data = written()[0].data;
      assertEquals(data.has_more, false);
      assertEquals(data.stalled, false);
      assertEquals(data.next_cursor, null);
      assertEquals(data.pages, 1);
    });
  },
});

Deno.test({
  name:
    "compliance: collect_activities stalls on a last_id equal to the cursor even with data",
  sanitizeResources: false,
  fn: async () => {
    let requests = 0;
    await withMock(() => {
      requests++;
      return Response.json({
        data: [MOCK_ACTIVITIES[0]],
        has_more: true,
        last_id: "act_1",
      });
    }, async (run, written) => {
      await run("collect_activities", { after_id: "act_1", max_pages: "9" });
      assertEquals(requests, 1);
      const data = written()[0].data;
      assertEquals(data.count, 1);
      assertEquals(data.has_more, true);
      assertEquals(data.stalled, true);
    });
  },
});

Deno.test({
  name:
    "compliance: get_group_members logs when the group list is truncated and the name is not found",
  sanitizeResources: false,
  fn: async () => {
    const server = Deno.serve({ port: 0, onListen() {} }, (req) => {
      const url = new URL(req.url);
      if (url.pathname.endsWith("/members")) {
        return Response.json({ data: [], has_more: false });
      }
      // Group list claims more data but gives no usable token.
      return Response.json({
        data: [{ id: "grp_other", name: "Other" }],
        has_more: true,
        next_page: null,
      });
    });
    const addr = server.addr as Deno.NetAddr;
    const uninstall = installFetchMock(`http://localhost:${addr.port}`);
    try {
      const messages: string[] = [];
      const { context } = createModelTestContext({
        globalArgs: { complianceKey: "sk-ant-api01-test", orgId: "org_abc123" },
        definition: { id: "t", name: "t", version: 1, tags: {} },
      });
      // deno-lint-ignore no-explicit-any
      const logger = (context as any).logger;
      const original = logger.info?.bind(logger);
      logger.info = (msg: string, ...rest: unknown[]) => {
        messages.push(String(msg));
        return original?.(msg, ...rest);
      };
      await model.methods.get_group_members.execute(
        { groupId: "grp_missing" },
        context as unknown as Parameters<
          typeof model.methods.get_group_members.execute
        >[1],
      );
      assertEquals(
        messages.some((m) => m.includes("truncated group list")),
        true,
      );
    } finally {
      uninstall();
      await server.shutdown();
    }
  },
});

// ---------------------------------------------------------------------------
// Security Posture Tests
// ---------------------------------------------------------------------------

const MOCK_POSTURE = {
  type: "security_posture",
  organization_id: "a1b2c3d4-5678-9abc-def0-123456789abc",
  evaluated_at: "2026-12-17T09:00:02.417305Z",
  comments_status: "not_enabled",
  controls: [
    {
      id: "sso_enabled",
      display_name: "Single sign-on (SSO)",
      section: "identity_access",
      setting_name: "sso_enabled",
      status: "passed",
      rating: "passed",
      current_value: "On",
      desired_state: "On",
      attestation: null,
    },
    {
      id: "directory_sync_enabled",
      display_name: "Directory sync (SCIM)",
      section: "identity_access",
      setting_name: "directory_sync_enabled",
      status: "failed_check_accepted_risk",
      rating: "passed",
      current_value: "Off",
      desired_state: "On",
      attestation: {
        state: "in_force",
        attested_at: "2026-10-20T15:04:00.220114Z",
        comment: null,
        attested_by: { type: "user_actor", user_id: "user_01Wx" },
      },
    },
    {
      id: "oauth_conditional_access",
      display_name: "OAuth conditional access on connected SaaS",
      section: "connectors_integrations",
      setting_name: null,
      status: "some_future_status",
      rating: "not_attested",
      current_value: null,
      desired_state: "Completed",
      attestation: {
        state: "review_due",
        attested_at: "2026-11-02T09:30:00.008771Z",
        comment: null,
        attested_by: null,
      },
    },
  ],
};

interface PostureRequest {
  path: string;
  search: string;
  version: string | null;
}

function startPostureServer(
  respond: (req: Request) => Response,
): { url: string; server: Deno.HttpServer; requests: PostureRequest[] } {
  const requests: PostureRequest[] = [];
  const server = Deno.serve({ port: 0, onListen() {} }, (req) => {
    const u = new URL(req.url);
    requests.push({
      path: u.pathname,
      search: u.search,
      version: req.headers.get("anthropic-version"),
    });
    if (u.pathname === "/v1/compliance/organizations") {
      return Response.json({ data: [MOCK_ORG], has_more: false });
    }
    return respond(req);
  });
  const addr = server.addr as Deno.NetAddr;
  return { url: `http://localhost:${addr.port}`, server, requests };
}

function postureContext(orgId?: string) {
  return createModelTestContext({
    globalArgs: orgId
      ? { complianceKey: "sk-ant-api01-test", orgId }
      : { complianceKey: "sk-ant-api01-test" },
    definition: {
      id: "test-id",
      name: "test-compliance",
      version: 1,
      tags: {},
    },
  });
}

type PostureCtx = Parameters<
  typeof model.methods.sync_security_posture.execute
>[1];

Deno.test({
  name:
    "compliance: sync_security_posture writes controls with recommended values",
  sanitizeResources: false,
  fn: async () => {
    const { url, server, requests } = startPostureServer(() =>
      Response.json(MOCK_POSTURE)
    );
    const uninstall = installFetchMock(url);
    try {
      const { context, getWrittenResources } = postureContext(MOCK_ORG.uuid);
      const result = await model.methods.sync_security_posture.execute(
        {},
        context as unknown as PostureCtx,
      );
      assertEquals(result.dataHandles.length, 1);
      const resources = getWrittenResources();
      assertEquals(resources[0].specName, "securityPosture");
      assertEquals(resources[0].name, "securityPosture");
      const data = resources[0].data as {
        orgId: string;
        evaluatedAt: string;
        commentsStatus: string;
        count: number;
        controls: {
          id: string;
          section: string;
          setting_name: string | null;
          status: string;
          rating: string;
          current_value: string | null;
          desired_state: string | null;
          attestation: {
            state: string | null;
            attested_at: string | null;
            attested_by: { type: string; user_id: string } | null;
          } | null;
        }[];
      };
      assertEquals(data.orgId, MOCK_ORG.uuid);
      assertEquals(data.evaluatedAt, "2026-12-17T09:00:02.417305Z");
      assertEquals(data.commentsStatus, "not_enabled");
      assertEquals(data.count, 3);
      assertEquals(data.controls[0].desired_state, "On");
      assertEquals(data.controls[1].attestation?.state, "in_force");
      assertEquals(
        data.controls[1].attestation?.attested_by?.user_id,
        "user_01Wx",
      );
      // Unknown enum values pass through untouched (the API may add more).
      assertEquals(data.controls[2].status, "some_future_status");
      assertEquals(data.controls[2].setting_name, null);
      assertEquals(data.controls[2].attestation?.attested_by, null);
      // The written data must satisfy the declared resource schema (the test
      // context does not validate writes).
      model.resources.securityPosture.schema.parse(resources[0].data);

      const postureReq = requests.find((r) =>
        r.path.endsWith("/security_posture")
      );
      assertExists(postureReq);
      assertEquals(
        postureReq.path,
        `/v1/compliance/organizations/${MOCK_ORG.uuid}/security_posture`,
      );
      // The endpoint rejects any query parameter and needs the newer version.
      assertEquals(postureReq.search, "");
      assertEquals(postureReq.version, "2026-10-21");
    } finally {
      uninstall();
      await server.shutdown();
    }
  },
});

Deno.test({
  name: "compliance: sync_security_posture resolves org uuid when orgId unset",
  sanitizeResources: false,
  fn: async () => {
    const { url, server, requests } = startPostureServer(() =>
      Response.json(MOCK_POSTURE)
    );
    const uninstall = installFetchMock(url);
    try {
      const { context } = postureContext();
      await model.methods.sync_security_posture.execute(
        {},
        context as unknown as PostureCtx,
      );
      const postureReq = requests.find((r) =>
        r.path.endsWith("/security_posture")
      );
      assertEquals(
        postureReq?.path,
        `/v1/compliance/organizations/${MOCK_ORG.uuid}/security_posture`,
      );
    } finally {
      uninstall();
      await server.shutdown();
    }
  },
});

Deno.test({
  name: "compliance: sync_security_posture rejects a response with no controls",
  sanitizeResources: false,
  fn: async () => {
    const { url, server } = startPostureServer(() =>
      Response.json({ type: "security_posture", evaluated_at: null })
    );
    const uninstall = installFetchMock(url);
    try {
      const { context, getWrittenResources } = postureContext(MOCK_ORG.uuid);
      await assertRejects(
        () =>
          model.methods.sync_security_posture.execute(
            {},
            context as unknown as PostureCtx,
          ),
        Error,
        "controls",
      );
      assertEquals(getWrittenResources().length, 0);
    } finally {
      uninstall();
      await server.shutdown();
    }
  },
});

Deno.test({
  name: "compliance: sync_security_posture explains a 404",
  sanitizeResources: false,
  fn: async () => {
    const { url, server } = startPostureServer(() =>
      Response.json(
        { type: "error", error: { type: "not_found_error", message: "nf" } },
        { status: 404 },
      )
    );
    const uninstall = installFetchMock(url);
    try {
      const { context, getWrittenResources } = postureContext(MOCK_ORG.uuid);
      await assertRejects(
        () =>
          model.methods.sync_security_posture.execute(
            {},
            context as unknown as PostureCtx,
          ),
        Error,
        "Security posture page",
      );
      assertEquals(getWrittenResources().length, 0);
    } finally {
      uninstall();
      await server.shutdown();
    }
  },
});

function postureErrorTest(
  name: string,
  respond: () => Response,
  expected: string,
) {
  Deno.test({
    name,
    sanitizeResources: false,
    fn: async () => {
      const { url, server } = startPostureServer(respond);
      const uninstall = installFetchMock(url);
      try {
        const { context, getWrittenResources } = postureContext(MOCK_ORG.uuid);
        await assertRejects(
          () =>
            model.methods.sync_security_posture.execute(
              {},
              context as unknown as PostureCtx,
            ),
          Error,
          expected,
        );
        assertEquals(getWrittenResources().length, 0);
      } finally {
        uninstall();
        await server.shutdown();
      }
    },
  });
}

postureErrorTest(
  "compliance: sync_security_posture rejects an empty controls array",
  () => Response.json({ ...MOCK_POSTURE, controls: [] }),
  "no controls",
);

postureErrorTest(
  "compliance: sync_security_posture rejects a control without a rating",
  () =>
    Response.json({
      ...MOCK_POSTURE,
      controls: [{ ...MOCK_POSTURE.controls[0], rating: undefined }],
    }),
  "no id or rating",
);

postureErrorTest(
  "compliance: sync_security_posture rejects a response for another org",
  () =>
    Response.json({
      ...MOCK_POSTURE,
      organization_id: "ffffffff-0000-0000-0000-000000000000",
    }),
  "not a1b2c3d4",
);

postureErrorTest(
  "compliance: sync_security_posture passes non-404 errors through",
  () => new Response("bad version", { status: 400 }),
  "400 bad version",
);

Deno.test({
  name: "compliance: sync_security_posture stringifies non-string values",
  sanitizeResources: false,
  fn: async () => {
    const { url, server } = startPostureServer(() =>
      Response.json({
        ...MOCK_POSTURE,
        controls: [{ ...MOCK_POSTURE.controls[0], current_value: 10 }],
      })
    );
    const uninstall = installFetchMock(url);
    try {
      const { context, getWrittenResources } = postureContext(MOCK_ORG.uuid);
      await model.methods.sync_security_posture.execute(
        {},
        context as unknown as PostureCtx,
      );
      const data = getWrittenResources()[0].data as {
        controls: { current_value: string | null }[];
      };
      assertEquals(data.controls[0].current_value, "10");
      model.resources.securityPosture.schema.parse(
        getWrittenResources()[0].data,
      );
    } finally {
      uninstall();
      await server.shutdown();
    }
  },
});

Deno.test({
  name: "compliance: requests retry a 429 then succeed",
  sanitizeResources: false,
  fn: async () => {
    let postureCalls = 0;
    const { url, server } = startPostureServer(() => {
      postureCalls++;
      return postureCalls === 1
        ? new Response("slow down", {
          status: 429,
          headers: { "retry-after": "0" },
        })
        : Response.json(MOCK_POSTURE);
    });
    const uninstall = installFetchMock(url);
    try {
      const { context, getWrittenResources } = postureContext(MOCK_ORG.uuid);
      await model.methods.sync_security_posture.execute(
        {},
        context as unknown as PostureCtx,
      );
      assertEquals(postureCalls, 2);
      assertEquals(getWrittenResources().length, 1);
    } finally {
      uninstall();
      await server.shutdown();
    }
  },
});

/** Count posture requests while the server answers with `respond(n)`. */
async function runPostureRetry(
  respond: (n: number) => Response,
): Promise<{ calls: number; error: unknown; written: number }> {
  let calls = 0;
  const { url, server } = startPostureServer(() => respond(++calls));
  const uninstall = installFetchMock(url);
  try {
    const { context, getWrittenResources } = postureContext(MOCK_ORG.uuid);
    let error: unknown = null;
    try {
      await model.methods.sync_security_posture.execute(
        {},
        context as unknown as PostureCtx,
      );
    } catch (e) {
      error = e;
    }
    return { calls, error, written: getWrittenResources().length };
  } finally {
    uninstall();
    await server.shutdown();
  }
}

Deno.test({
  name: "compliance: requests give up after 3 retries (4 attempts) on 503",
  sanitizeResources: false,
  fn: async () => {
    const r = await runPostureRetry(() =>
      new Response("overloaded", {
        status: 503,
        headers: { "retry-after": "0" },
      })
    );
    assertEquals(r.calls, 4);
    assertEquals(r.written, 0);
    assertEquals(
      String(r.error).includes("503 overloaded (transient; gave up after 3"),
      true,
    );
  },
});

Deno.test({
  name: "compliance: requests retry a 504 with an HTTP-date retry-after",
  sanitizeResources: false,
  fn: async () => {
    const past = new Date(Date.now() - 60_000).toUTCString();
    const r = await runPostureRetry((n) =>
      n === 1
        ? new Response("timeout", {
          status: 504,
          headers: { "retry-after": past },
        })
        : Response.json(MOCK_POSTURE)
    );
    assertEquals(r.calls, 2);
    assertEquals(r.error, null);
    assertEquals(r.written, 1);
  },
});

Deno.test({
  name: "compliance: requests back off when retry-after is absent or malformed",
  sanitizeResources: false,
  fn: async () => {
    const start = Date.now();
    const r = await runPostureRetry((n) =>
      n === 1
        ? new Response("slow down", {
          status: 429,
          headers: { "retry-after": "-1" },
        })
        : Response.json(MOCK_POSTURE)
    );
    assertEquals(r.calls, 2);
    assertEquals(r.error, null);
    // A malformed header falls back to the 1s first backoff, not 0s.
    assertEquals(Date.now() - start >= 900, true);
  },
});

Deno.test({
  name: "compliance: sync_security_posture matches org ids case-insensitively",
  sanitizeResources: false,
  fn: async () => {
    const { url, server } = startPostureServer(() =>
      Response.json(MOCK_POSTURE)
    );
    const uninstall = installFetchMock(url);
    try {
      const { context, getWrittenResources } = postureContext(
        MOCK_ORG.uuid.toUpperCase(),
      );
      await model.methods.sync_security_posture.execute(
        {},
        context as unknown as PostureCtx,
      );
      assertEquals(getWrittenResources().length, 1);
    } finally {
      uninstall();
      await server.shutdown();
    }
  },
});

// ---------------------------------------------------------------------------
// Artifacts
// ---------------------------------------------------------------------------

type ArtHandler = (req: Request) => Response | Promise<Response>;

async function withServer(
  handler: ArtHandler,
  fn: () => Promise<void>,
): Promise<void> {
  const server = Deno.serve({ port: 0, onListen() {} }, handler);
  const addr = server.addr as Deno.NetAddr;
  const uninstall = installFetchMock(`http://localhost:${addr.port}`);
  try {
    await fn();
  } finally {
    uninstall();
    await server.shutdown();
  }
}

function artifactCtx(globalArgs: Record<string, unknown> = {}) {
  return createModelTestContext({
    globalArgs: { complianceKey: "sk-ant-api01-test", ...globalArgs },
    definition: {
      id: "test-id",
      name: "test-compliance",
      version: 1,
      tags: {},
    },
  });
}

type ListCtx = Parameters<typeof model.methods.list_artifacts.execute>[1];
type DlCtx = Parameters<typeof model.methods.download_artifacts.execute>[1];

const ART = (
  id: string,
  readMode: string,
  extra: Record<string, unknown> = {},
) => ({
  id,
  name: `Design ${id}`,
  artifact_type: "design",
  organization_uuid: MOCK_ORG.uuid,
  owner_user_id: "user_01designer",
  user: { id: "user_01designer", email_address: "designer@example.com" },
  read_mode: readMode,
  published_version_id: "1741803761-9f3a",
  updated_at: "2026-12-01T00:00:00Z",
  versions: [{
    id: "1741803761-9f3a",
    created_at: "2026-12-01T00:00:00Z",
    name: "v1",
  }],
  ...extra,
});

Deno.test({
  name:
    "list_artifacts: resolves an email, follows next_page across empty pages, flags sharing",
  sanitizeResources: false,
  fn: async () => {
    const seen: URL[] = [];
    await withServer((req) => {
      const url = new URL(req.url);
      if (url.pathname === "/v1/compliance/organizations") {
        return Response.json({ data: [MOCK_ORG], has_more: false });
      }
      if (url.pathname.endsWith("/users")) {
        return Response.json({
          data: [{ id: "user_01designer", email: "Designer@Example.com" }],
          has_more: false,
        });
      }
      if (url.pathname === "/v1/compliance/apps/code/artifacts") {
        seen.push(url);
        const page = url.searchParams.get("page");
        if (!page) {
          return Response.json({
            data: [ART("cart_01a", "owner")],
            has_more: true,
            next_page: "p2",
          });
        }
        if (page === "p2") {
          // An empty page with a token: keep going.
          return Response.json({ data: [], has_more: true, next_page: "p3" });
        }
        return Response.json({
          data: [
            ART("cart_01b", "users"),
            ART("cart_01a", "owner"),
            ART("cart_01c", "mystery"),
          ],
          has_more: false,
          next_page: null,
        });
      }
      return new Response("nf", { status: 404 });
    }, async () => {
      const { context, getWrittenResources } = artifactCtx();
      await model.methods.list_artifacts.execute(
        { users: "designer@example.com" },
        context as unknown as ListCtx,
      );
      assertEquals(seen.length, 3);
      assertEquals(seen[0].searchParams.getAll("user_ids[]"), [
        "user_01designer",
      ]);
      assertEquals(seen[0].searchParams.get("limit"), "100");
      const [r] = getWrittenResources();
      assertEquals(r.specName, "artifacts");
      assertEquals(r.name, "artifacts-user_01designer");
      const d = r.data as {
        artifacts: {
          id: string;
          shared: boolean;
          owner_email: string | null;
        }[];
        count: number;
        shared_count: number;
        has_more: boolean;
      };
      assertEquals(d.artifacts.map((a) => a.id), [
        "cart_01a",
        "cart_01b",
        "cart_01c",
      ]);
      assertEquals(d.artifacts.map((a) => a.shared), [false, true, false]);
      assertEquals(d.artifacts[0].owner_email, "designer@example.com");
      assertEquals(d.count, 3);
      assertEquals(d.shared_count, 1);
      assertEquals(d.has_more, false);
    });
  },
});

Deno.test({
  name: "list_artifacts: unknown email throws instead of listing everyone",
  sanitizeResources: false,
  fn: async () => {
    let listed = false;
    await withServer((req) => {
      const url = new URL(req.url);
      if (url.pathname === "/v1/compliance/organizations") {
        return Response.json({ data: [MOCK_ORG], has_more: false });
      }
      if (url.pathname.endsWith("/users")) {
        return Response.json({
          data: [{ id: "user_01x", email: "x@example.com" }],
          has_more: false,
        });
      }
      listed = true;
      return Response.json({ data: [], has_more: false });
    }, async () => {
      const { context, getWrittenResources } = artifactCtx();
      await assertRejects(
        () =>
          model.methods.list_artifacts.execute(
            { users: "nobody@example.com" },
            context as unknown as ListCtx,
          ),
        Error,
        "No directory user has email nobody@example.com",
      );
      assertEquals(listed, false);
      assertEquals(getWrittenResources().length, 0);
    });
  },
});

Deno.test("list_artifacts: rejects a value that is neither ID nor email", async () => {
  const { context } = artifactCtx();
  await assertRejects(
    () =>
      model.methods.list_artifacts.execute(
        { users: "fanaya" },
        context as unknown as ListCtx,
      ),
    Error,
    "neither a user_... ID nor an email",
  );
});

Deno.test({
  name: "list_artifacts: page cap reports has_more and passes updated_at range",
  sanitizeResources: false,
  fn: async () => {
    const seen: URL[] = [];
    await withServer((req) => {
      const url = new URL(req.url);
      seen.push(url);
      return Response.json({
        data: [ART(`cart_0${seen.length}`, "org")],
        has_more: true,
        next_page: `p${seen.length + 1}`,
      });
    }, async () => {
      const { context, getWrittenResources } = artifactCtx({
        orgId: MOCK_ORG.uuid,
      });
      await model.methods.list_artifacts.execute(
        {
          users: "user_01designer",
          max_pages: "2",
          updated_since: "2026-01-01",
        },
        context as unknown as ListCtx,
      );
      assertEquals(seen.length, 2);
      assertEquals(
        seen[0].searchParams.get("updated_at.gte"),
        "2026-01-01T00:00:00.000Z",
      );
      assertEquals(seen[0].searchParams.getAll("organization_ids[]"), [
        MOCK_ORG.uuid,
      ]);
      const d = getWrittenResources()[0].data as {
        has_more: boolean;
        count: number;
      };
      assertEquals(d.has_more, true);
      assertEquals(d.count, 2);
    });
  },
});

async function md5b64(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const { crypto } = await import("jsr:@std/crypto@1.0.5");
  const d = new Uint8Array(await crypto.subtle.digest("MD5", bytes));
  return btoa(String.fromCharCode(...d));
}

Deno.test({
  name:
    "download_artifacts: stores verified content, records a mismatch as failed, keeps going",
  sanitizeResources: false,
  fn: async () => {
    const good = new TextEncoder().encode("PK-zip-bytes");
    const goodMd5 = await md5b64(good);
    const seen: URL[] = [];
    await withServer((req) => {
      const url = new URL(req.url);
      seen.push(url);
      if (
        url.pathname ===
          "/v1/compliance/apps/code/artifacts/cart_01good/content"
      ) {
        return new Response(good, {
          headers: {
            "content-type": "application/zip",
            "content-md5": goodMd5,
            "content-disposition": `attachment; filename="Landing page.zip"`,
          },
        });
      }
      if (
        url.pathname === "/v1/compliance/apps/code/artifacts/cart_01bad/content"
      ) {
        return new Response(good, {
          headers: { "content-md5": "AAAAAAAAAAAAAAAAAAAAAA==" },
        });
      }
      return Response.json({ error: { type: "not_found_error" } }, {
        status: 404,
      });
    }, async () => {
      const { context, getWrittenResources, getWrittenFiles } = artifactCtx();
      await model.methods.download_artifacts.execute(
        { artifact_ids: "cart_01good, cart_01bad,cart_01gone,cart_01good" },
        context as unknown as DlCtx,
      );
      assertEquals(seen.length, 3); // duplicates collapse
      assertEquals(seen[0].searchParams.get("multi_file_format"), "zip");
      const files = getWrittenFiles();
      assertEquals(files.length, 1);
      assertEquals(files[0].name, "content-cart_01good");
      assertEquals(new TextDecoder().decode(files[0].content), "PK-zip-bytes");
      const r = getWrittenResources().find((x) =>
        x.specName === "artifactDownloads"
      )!;
      const d = r.data as {
        downloads: {
          artifact_id: string;
          status: string;
          filename: string | null;
          md5_verified: boolean | null;
          error: string | null;
        }[];
        downloaded: number;
        failed: number;
      };
      assertEquals(d.downloaded, 1);
      assertEquals(d.failed, 2);
      assertEquals(d.downloads[0].filename, "Landing page.zip");
      assertEquals(d.downloads[0].md5_verified, true);
      assertEquals(d.downloads[1].status, "failed");
      assertEquals(
        d.downloads[1].error,
        "Content-MD5 does not match the bytes received",
      );
      assertEquals(d.downloads[2].error?.includes("404"), true);
    });
  },
});

Deno.test({
  name:
    "download_artifacts: throws when nothing downloads, after recording why",
  sanitizeResources: false,
  fn: async () => {
    await withServer(
      () =>
        Response.json({ error: { type: "multi_file_unavailable" } }, {
          status: 422,
        }),
      async () => {
        const { context, getWrittenResources, getWrittenFiles } = artifactCtx();
        await assertRejects(
          () =>
            model.methods.download_artifacts.execute(
              { artifact_ids: "cart_01a", format: "raw" },
              context as unknown as DlCtx,
            ),
          Error,
          "No artifact downloaded",
        );
        assertEquals(getWrittenFiles().length, 0);
        const d = getWrittenResources()[0].data as {
          failed: number;
          format: string;
        };
        assertEquals(d.failed, 1);
        assertEquals(d.format, "raw");
      },
    );
  },
});

Deno.test({
  name:
    "download_artifacts: a version_id hits the versions path without zip for raw",
  sanitizeResources: false,
  fn: async () => {
    const seen: URL[] = [];
    await withServer((req) => {
      seen.push(new URL(req.url));
      return new Response("<html></html>", {
        headers: { "content-type": "text/html" },
      });
    }, async () => {
      const { context, getWrittenResources } = artifactCtx();
      await model.methods.download_artifacts.execute(
        {
          artifact_ids: "cart_01a",
          version_id: "1741803761-9f3a",
          format: "raw",
        },
        context as unknown as DlCtx,
      );
      assertEquals(
        seen[0].pathname,
        "/v1/compliance/apps/code/artifacts/cart_01a/versions/1741803761-9f3a",
      );
      assertEquals(seen[0].searchParams.has("multi_file_format"), false);
      const d = getWrittenResources()[0].data as {
        downloads: { md5_verified: boolean | null; content_type: string }[];
      };
      assertEquals(d.downloads[0].md5_verified, null);
      assertEquals(d.downloads[0].content_type, "text/html");
    });
  },
});

Deno.test("download_artifacts: argument guards", async () => {
  const { context } = artifactCtx();
  const run = (args: Record<string, string>) =>
    model.methods.download_artifacts.execute(
      args as { artifact_ids: string },
      context as unknown as DlCtx,
    );
  await assertRejects(
    () => run({ artifact_ids: " , " }),
    Error,
    "artifact_ids is empty",
  );
  await assertRejects(
    () => run({ artifact_ids: "../etc" }),
    Error,
    "must be cart_",
  );
  await assertRejects(
    () => run({ artifact_ids: "cart_01a,cart_01b", version_id: "v1" }),
    Error,
    "exactly one cart_... artifact_id",
  );
  await assertRejects(
    () => run({ artifact_ids: "cart_01a", version_id: "../x" }),
    Error,
    "unexpected characters",
  );
  const many = Array.from({ length: 51 }, (_, i) => `cart_0${i}`).join(",");
  await assertRejects(() => run({ artifact_ids: many }), Error, "at most 50");
});

type ChatCtx = Parameters<typeof model.methods.list_chat_artifacts.execute>[1];

Deno.test({
  name:
    "list_chat_artifacts: pages chats and messages, keeps every version once, notes deleted chats",
  sanitizeResources: false,
  fn: async () => {
    const seen: URL[] = [];
    await withServer((req) => {
      const url = new URL(req.url);
      seen.push(url);
      if (url.pathname === "/v1/compliance/apps/chats") {
        if (!url.searchParams.get("after_id")) {
          return Response.json({
            data: [{
              id: "claude_chat_01a",
              name: "Landing ideas",
              deleted_at: null,
              user: { id: "user_01designer" },
            }],
            has_more: true,
            last_id: "claude_chat_01a",
          });
        }
        return Response.json({
          data: [
            {
              id: "claude_chat_01b",
              name: "",
              deleted_at: "2026-11-01T00:00:00Z",
              user: { id: "user_01designer" },
            },
            {
              id: "claude_chat_01c",
              name: "No artifacts",
              deleted_at: null,
              user: null,
            },
          ],
          has_more: false,
          last_id: "claude_chat_01c",
        });
      }
      if (
        url.pathname === "/v1/compliance/apps/chats/claude_chat_01a/messages"
      ) {
        if (!url.searchParams.get("after_id")) {
          return Response.json({
            chat_messages: [
              {
                id: "msg_1",
                created_at: "2026-10-01T00:00:00Z",
                artifacts: [{
                  id: "claude_artifact_01x",
                  version_id: "claude_artifact_version_01v1",
                  title: "Hero",
                  artifact_type: "text/html",
                }],
              },
              {
                id: "msg_2",
                created_at: "2026-10-02T00:00:00Z",
                artifacts: null,
              },
            ],
            has_more: true,
            last_id: "msg_2",
          });
        }
        return Response.json({
          chat_messages: [
            {
              id: "msg_3",
              created_at: "2026-10-03T00:00:00Z",
              artifacts: [
                {
                  id: "claude_artifact_01x",
                  version_id: "claude_artifact_version_01v2",
                  title: "Hero v2",
                  artifact_type: "text/html",
                },
                {
                  id: "claude_artifact_01x",
                  version_id: "claude_artifact_version_01v2",
                  title: "Hero v2",
                  artifact_type: "text/html",
                },
                { id: "", version_id: "bad" },
              ],
            },
          ],
          has_more: false,
          last_id: "msg_3",
        });
      }
      if (
        url.pathname === "/v1/compliance/apps/chats/claude_chat_01b/messages"
      ) {
        return Response.json({
          chat_messages: [{
            id: "msg_9",
            created_at: "2026-10-05T00:00:00Z",
            artifacts: [{
              id: "claude_artifact_01y",
              version_id: "claude_artifact_version_01w",
              title: null,
              artifact_type: "text/markdown",
            }],
          }],
          has_more: false,
        });
      }
      return Response.json({ chat_messages: [], has_more: false });
    }, async () => {
      const { context, getWrittenResources } = artifactCtx();
      await model.methods.list_chat_artifacts.execute(
        { users: "user_01designer", created_since: "2026-07-01" },
        context as unknown as ChatCtx,
      );
      const first = seen.find((u) =>
        u.pathname === "/v1/compliance/apps/chats"
      )!;
      assertEquals(first.searchParams.getAll("user_ids[]"), [
        "user_01designer",
      ]);
      assertEquals(
        first.searchParams.get("created_at.gte"),
        "2026-07-01T00:00:00.000Z",
      );
      const [r] = getWrittenResources();
      assertEquals(r.specName, "chatArtifacts");
      // A time filter keys the instance so it never replaces the full list.
      assertEquals(
        r.name.startsWith("chat-artifacts-user_01designer-filtered-"),
        true,
      );
      const d = r.data as {
        artifacts: {
          id: string;
          title: string | null;
          latest_version_id: string;
          chat_deleted_at: string | null;
          versions: { version_id: string; message_id: string }[];
        }[];
        count: number;
        chats_scanned: number;
        chats_with_artifacts: number;
        has_more: boolean;
      };
      assertEquals(d.chats_scanned, 3);
      assertEquals(d.chats_with_artifacts, 2);
      assertEquals(d.count, 2);
      assertEquals(d.has_more, false);
      // Newest first.
      assertEquals(d.artifacts.map((a) => a.id), [
        "claude_artifact_01y",
        "claude_artifact_01x",
      ]);
      assertEquals(d.artifacts[0].chat_deleted_at, "2026-11-01T00:00:00Z");
      const x = d.artifacts[1];
      assertEquals(x.title, "Hero v2");
      assertEquals(x.latest_version_id, "claude_artifact_version_01v2");
      assertEquals(x.versions.map((v) => v.message_id), ["msg_1", "msg_3"]);
    });
  },
});

Deno.test("list_chat_artifacts: more than 10 users is refused", async () => {
  const { context } = artifactCtx();
  const users = Array.from({ length: 11 }, (_, i) => `user_0${i}`).join(",");
  await assertRejects(
    () =>
      model.methods.list_chat_artifacts.execute(
        { users },
        context as unknown as ChatCtx,
      ),
    Error,
    "at most 10",
  );
});

Deno.test({
  name: "list_chat_artifacts: a max_chats cap reports has_more",
  sanitizeResources: false,
  fn: async () => {
    await withServer((req) => {
      const url = new URL(req.url);
      if (url.pathname === "/v1/compliance/apps/chats") {
        return Response.json({
          data: [{ id: "claude_chat_01a" }, { id: "claude_chat_01b" }],
          has_more: true,
          last_id: "claude_chat_01b",
        });
      }
      return Response.json({ chat_messages: [], has_more: false });
    }, async () => {
      const { context, getWrittenResources } = artifactCtx();
      await model.methods.list_chat_artifacts.execute(
        { users: "user_01designer", max_chats: "1" },
        context as unknown as ChatCtx,
      );
      const d = getWrittenResources()[0].data as {
        chats_scanned: number;
        has_more: boolean;
      };
      assertEquals(d.chats_scanned, 1);
      assertEquals(d.has_more, true);
    });
  },
});

Deno.test({
  name:
    "download_artifacts: a chat artifact version reads the apps artifacts content path without zip",
  sanitizeResources: false,
  fn: async () => {
    const seen: URL[] = [];
    await withServer((req) => {
      seen.push(new URL(req.url));
      return Response.json({
        id: "claude_artifact_version_01v",
        title: "Hero",
        artifact_type: "text/html",
        content: "<p>hi</p>",
      });
    }, async () => {
      const { context, getWrittenFiles } = artifactCtx();
      await model.methods.download_artifacts.execute(
        { artifact_ids: "claude_artifact_version_01v" },
        context as unknown as DlCtx,
      );
      assertEquals(
        seen[0].pathname,
        "/v1/compliance/apps/artifacts/claude_artifact_version_01v/content",
      );
      assertEquals(seen[0].searchParams.has("multi_file_format"), false);
      assertEquals(
        getWrittenFiles()[0].name,
        "content-claude_artifact_version_01v",
      );
    });
  },
});

Deno.test({
  name: "list_artifacts: a time-filtered run uses its own instance name",
  sanitizeResources: false,
  fn: async () => {
    await withServer(
      () => Response.json({ data: [], has_more: false }),
      async () => {
        const { context, getWrittenResources } = artifactCtx();
        await model.methods.list_artifacts.execute(
          { users: "user_01designer" },
          context as unknown as ListCtx,
        );
        await model.methods.list_artifacts.execute(
          { users: "user_01designer", updated_since: "2026-12-30" },
          context as unknown as ListCtx,
        );
        const names = getWrittenResources().map((r) => r.name);
        assertEquals(names[0], "artifacts-user_01designer");
        assertEquals(
          names[1].startsWith("artifacts-user_01designer-filtered-"),
          true,
        );
      },
    );
  },
});

Deno.test({
  name:
    "download_artifacts: asks for identity encoding and tolerates an encoded response",
  sanitizeResources: false,
  fn: async () => {
    const body = new TextEncoder().encode("x".repeat(6000));
    const gz = new Uint8Array(
      await new Response(
        new Blob([body]).stream().pipeThrough(new CompressionStream("gzip")),
      ).arrayBuffer(),
    );
    const gzMd5 = await md5b64(gz);
    let acceptEncoding: string | null = null;
    await withServer((req) => {
      acceptEncoding = req.headers.get("accept-encoding");
      // A server that compresses anyway, with the encoded length and an MD5
      // of the encoded bytes, as RFC 1864 defines it.
      return new Response(gz, {
        headers: {
          "content-encoding": "gzip",
          "content-length": String(gz.byteLength),
          "content-md5": gzMd5,
          "content-type": "text/html",
        },
      });
    }, async () => {
      const { context, getWrittenResources, getWrittenFiles } = artifactCtx();
      await model.methods.download_artifacts.execute(
        { artifact_ids: "cart_01a" },
        context as unknown as DlCtx,
      );
      assertEquals(acceptEncoding, "identity");
      assertEquals(getWrittenFiles()[0].content.byteLength, 6000);
      const d = getWrittenResources()[0].data as {
        downloads: {
          status: string;
          md5_verified: boolean | null;
          size_bytes: number;
        }[];
      };
      assertEquals(d.downloads[0].status, "downloaded");
      assertEquals(d.downloads[0].md5_verified, true);
      assertEquals(d.downloads[0].size_bytes, 6000);
    });
  },
});

Deno.test({
  name:
    "download_artifacts: a short body against Content-Length is recorded as failed",
  sanitizeResources: false,
  fn: async () => {
    const origFetch = globalThis.fetch;
    globalThis.fetch = () =>
      Promise.resolve(
        new Response("abc", { headers: { "content-length": "10" } }),
      );
    try {
      const { context, getWrittenResources } = artifactCtx();
      await assertRejects(
        () =>
          model.methods.download_artifacts.execute(
            { artifact_ids: "cart_01a" },
            context as unknown as DlCtx,
          ),
        Error,
        "No artifact downloaded",
      );
      const d = getWrittenResources()[0].data as {
        downloads: { error: string }[];
      };
      assertEquals(
        d.downloads[0].error,
        "received 3 bytes, Content-Length said 10",
      );
    } finally {
      globalThis.fetch = origFetch;
    }
  },
});

Deno.test({
  name: "download_artifacts: a version download gets its own data name",
  sanitizeResources: false,
  fn: async () => {
    await withServer(() => new Response("v"), async () => {
      const { context, getWrittenFiles } = artifactCtx();
      await model.methods.download_artifacts.execute(
        { artifact_ids: "cart_01a", version_id: "1741803761-9f3a" },
        context as unknown as DlCtx,
      );
      assertEquals(
        getWrittenFiles()[0].name,
        "content-cart_01a-v-1741803761-9f3a",
      );
    });
  },
});

Deno.test({
  name:
    "list_chat_artifacts: an unreadable chat is recorded and the rest still written",
  sanitizeResources: false,
  fn: async () => {
    await withServer((req) => {
      const url = new URL(req.url);
      if (url.pathname === "/v1/compliance/apps/chats") {
        return Response.json({
          data: [{ id: "claude_chat_01bad" }, { id: "claude_chat_01ok" }],
          has_more: false,
        });
      }
      if (url.pathname.includes("claude_chat_01bad")) {
        return new Response("upstream", { status: 502 });
      }
      // No last_id: paging falls back to the last message's id.
      if (!url.searchParams.get("after_id")) {
        return Response.json({
          chat_messages: [{
            id: "msg_1",
            artifacts: [{
              id: "claude_artifact_01a",
              version_id: "claude_artifact_version_01a",
            }],
          }],
          has_more: true,
        });
      }
      assertEquals(url.searchParams.get("after_id"), "msg_1");
      return Response.json({
        chat_messages: [{
          id: "msg_2",
          artifacts: [{
            id: "claude_artifact_01b",
            version_id: "claude_artifact_version_01b",
          }],
        }],
        has_more: false,
      });
    }, async () => {
      const { context, getWrittenResources } = artifactCtx();
      await model.methods.list_chat_artifacts.execute(
        { users: "user_01designer" },
        context as unknown as ChatCtx,
      );
      const d = getWrittenResources()[0].data as {
        count: number;
        has_more: boolean;
        chats_failed: { chat_id: string; error: string }[];
      };
      assertEquals(d.count, 2);
      assertEquals(d.has_more, true);
      assertEquals(d.chats_failed.map((f) => f.chat_id), ["claude_chat_01bad"]);
      assertEquals(d.chats_failed[0].error.includes("502"), true);
    });
  },
});

Deno.test({
  name:
    "list_chat_artifacts: throws when no chat can be read, and an exact page is not has_more",
  sanitizeResources: false,
  fn: async () => {
    await withServer((req) => {
      const url = new URL(req.url);
      if (url.pathname === "/v1/compliance/apps/chats") {
        return Response.json({
          data: [{ id: "claude_chat_01a" }],
          has_more: false,
        });
      }
      return new Response("boom", { status: 500 });
    }, async () => {
      const { context, getWrittenResources } = artifactCtx();
      await assertRejects(
        () =>
          model.methods.list_chat_artifacts.execute(
            { users: "user_01designer", max_chats: "1" },
            context as unknown as ChatCtx,
          ),
        Error,
        "Could not read any of 1 chat(s)",
      );
      assertEquals(getWrittenResources().length, 0);
    });
    await withServer((req) => {
      const url = new URL(req.url);
      if (url.pathname === "/v1/compliance/apps/chats") {
        return Response.json({
          data: [{ id: "claude_chat_01a" }],
          has_more: false,
        });
      }
      return Response.json({ chat_messages: [], has_more: false });
    }, async () => {
      const { context, getWrittenResources } = artifactCtx();
      await model.methods.list_chat_artifacts.execute(
        { users: "user_01designer", max_chats: "1" },
        context as unknown as ChatCtx,
      );
      const d = getWrittenResources()[0].data as { has_more: boolean };
      assertEquals(d.has_more, false);
    });
  },
});

Deno.test({
  name:
    "list_artifacts: unknown email error points departed users to their user ID",
  sanitizeResources: false,
  fn: async () => {
    await withServer((req) => {
      const url = new URL(req.url);
      if (url.pathname === "/v1/compliance/organizations") {
        return Response.json({ data: [MOCK_ORG], has_more: false });
      }
      return Response.json({ data: [], has_more: false });
    }, async () => {
      const { context } = artifactCtx();
      await assertRejects(
        () =>
          model.methods.list_artifacts.execute(
            { users: "gone@example.com" },
            context as unknown as ListCtx,
          ),
        Error,
        "pass their user_... ID instead",
      );
    });
  },
});

Deno.test({
  name:
    "download_artifacts: an unsupported Content-Encoding is recorded as failed",
  sanitizeResources: false,
  fn: async () => {
    await withServer(
      () => new Response("x", { headers: { "content-encoding": "br" } }),
      async () => {
        const { context, getWrittenResources } = artifactCtx();
        await assertRejects(
          () =>
            model.methods.download_artifacts.execute(
              { artifact_ids: "cart_01a" },
              context as unknown as DlCtx,
            ),
          Error,
          "No artifact downloaded",
        );
        const d = getWrittenResources()[0].data as {
          downloads: { error: string }[];
        };
        assertEquals(d.downloads[0].error, "unsupported Content-Encoding br");
      },
    );
  },
});

Deno.test({
  name:
    "list_chat_artifacts: a cycling chat cursor stops and is flagged; repeated chats are read once",
  sanitizeResources: false,
  fn: async () => {
    let chatPages = 0;
    const messageReads: string[] = [];
    await withServer((req) => {
      const url = new URL(req.url);
      if (url.pathname === "/v1/compliance/apps/chats") {
        chatPages++;
        const n = chatPages;
        return Response.json({
          data: n <= 2 ? [{ id: "claude_chat_01same" }] : [],
          has_more: true,
          last_id: n % 2 === 0 ? "claude_chat_A" : "claude_chat_B",
        });
      }
      messageReads.push(url.pathname);
      return Response.json({ chat_messages: [], has_more: false });
    }, async () => {
      const { context, getWrittenResources } = artifactCtx();
      await model.methods.list_chat_artifacts.execute(
        { users: "user_01designer" },
        context as unknown as ChatCtx,
      );
      assertEquals(chatPages <= 4, true);
      assertEquals(messageReads.length, 1);
      const d = getWrittenResources()[0].data as {
        has_more: boolean;
        chats_scanned: number;
      };
      assertEquals(d.has_more, true);
      assertEquals(d.chats_scanned, 1);
    });
  },
});

Deno.test({
  name:
    "list_chat_artifacts: versions are ordered by time even when messages arrive newest first",
  sanitizeResources: false,
  fn: async () => {
    await withServer((req) => {
      const url = new URL(req.url);
      if (url.pathname === "/v1/compliance/apps/chats") {
        return Response.json({
          data: [{ id: "claude_chat_01a", user_id: "user_01top" }],
          has_more: false,
        });
      }
      return Response.json({
        chat_messages: [
          {
            id: "m2",
            created_at: "2026-10-02T00:00:00Z",
            artifacts: [{
              id: "claude_artifact_01x",
              version_id: "claude_artifact_version_01new",
              title: "New",
            }],
          },
          {
            id: "m1",
            created_at: "2026-10-01T00:00:00Z",
            artifacts: [{
              id: "claude_artifact_01x",
              version_id: "claude_artifact_version_01old",
              title: "Old",
            }],
          },
        ],
        has_more: false,
      });
    }, async () => {
      const { context, getWrittenResources } = artifactCtx();
      await model.methods.list_chat_artifacts.execute(
        { users: "user_01designer" },
        context as unknown as ChatCtx,
      );
      const a = (getWrittenResources()[0].data as {
        artifacts: {
          latest_version_id: string;
          title: string;
          owner_user_id: string;
          first_seen_at: string;
          versions: { version_id: string }[];
        }[];
      }).artifacts[0];
      assertEquals(a.versions.map((v) => v.version_id), [
        "claude_artifact_version_01old",
        "claude_artifact_version_01new",
      ]);
      assertEquals(a.latest_version_id, "claude_artifact_version_01new");
      assertEquals(a.title, "New");
      assertEquals(a.first_seen_at, "2026-10-01T00:00:00Z");
      assertEquals(a.owner_user_id, "user_01top");
    });
  },
});
