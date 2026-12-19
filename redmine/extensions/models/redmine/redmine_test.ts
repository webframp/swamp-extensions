// Redmine Model Tests
// SPDX-License-Identifier: Apache-2.0

import {
  assertEquals,
  assertExists,
  assertMatch,
  assertRejects,
} from "jsr:@std/assert@1.0.19";
import { createModelTestContext } from "@swamp-club/swamp-testing";
import { RedmineApiError } from "./_lib/api.ts";
import {
  isIsoDate,
  model,
  projectSegment,
  searchDataName,
  servedHtmlInsteadOf,
  UPLOAD_TIMEOUT_MS,
} from "./redmine.ts";

// ---------------------------------------------------------------------------
// Mock Server Helpers
// ---------------------------------------------------------------------------

function startMockRedmine(
  handler: (req: Request) => Response | Promise<Response>,
): { url: string; server: Deno.HttpServer } {
  const server = Deno.serve({ port: 0, onListen() {} }, handler);
  const addr = server.addr as Deno.NetAddr;
  return { url: `http://localhost:${addr.port}`, server };
}

function installFetchMock(
  realHost: string,
  mockUrl: string,
): () => void {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (input, init) => {
    const reqUrl = typeof input === "string"
      ? input
      : input instanceof Request
      ? input.url
      : String(input);
    const newUrl = reqUrl.replace(realHost, mockUrl);
    return originalFetch(newUrl, init);
  };
  return () => {
    globalThis.fetch = originalFetch;
  };
}

// ---------------------------------------------------------------------------
// Structure Tests
// ---------------------------------------------------------------------------

Deno.test("redmine model: has correct type", () => {
  assertEquals(model.type, "@webframp/redmine");
});

Deno.test("redmine model: has valid CalVer version", () => {
  assertMatch(model.version, /^\d{4}\.\d{2}\.\d{2}\.\d+$/);
});

Deno.test("redmine model: globalArguments validates host, apiKey, project", () => {
  assertExists(model.globalArguments);
  const shape = model.globalArguments.shape;
  assertExists(shape.host);
  assertExists(shape.apiKey);
  assertExists(shape.project);

  // Valid parse with project
  const result = model.globalArguments.parse({
    host: "https://redmine.example.com",
    apiKey: "a".repeat(40),
    project: "my-project",
  });
  assertEquals(result.host, "https://redmine.example.com");
  assertEquals(result.project, "my-project");

  // Valid parse without project (cross-project mode)
  const crossProject = model.globalArguments.parse({
    host: "https://redmine.example.com",
    apiKey: "a".repeat(40),
  });
  assertEquals(crossProject.host, "https://redmine.example.com");
  assertEquals(crossProject.project, undefined);
});

Deno.test("redmine model: has all 13 resources", () => {
  assertExists(model.resources);
  const names = Object.keys(model.resources);
  assertEquals(names.length, 13);
  assertExists(model.resources.issues);
  assertExists(model.resources.issue_detail);
  assertExists(model.resources.projects);
  assertExists(model.resources.statuses);
  assertExists(model.resources.trackers);
  assertExists(model.resources.users);
  assertExists(model.resources.custom_fields);
});

Deno.test("redmine model: has all 28 methods", () => {
  assertExists(model.methods);
  const names = Object.keys(model.methods);
  assertEquals(names.length, 28);
  assertExists(model.methods.list_statuses);
  assertExists(model.methods.list_trackers);
  assertExists(model.methods.list_projects);
  assertExists(model.methods.list_users);
  assertExists(model.methods.list_custom_fields);
  assertExists(model.methods.list_issues);
  assertExists(model.methods.get_issue);
  assertExists(model.methods.create_issue);
  assertExists(model.methods.update_issue);
});

// ---------------------------------------------------------------------------
// Lookup Method Tests
// ---------------------------------------------------------------------------

const TEST_HOST = "https://redmine.example.com";
const TEST_API_KEY = "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2";
const TEST_PROJECT = "test-project";

function makeContext() {
  return createModelTestContext({
    globalArgs: {
      host: TEST_HOST,
      apiKey: TEST_API_KEY,
      project: TEST_PROJECT,
    },
    definition: { id: "test-id", name: "test-redmine", version: 1, tags: {} },
  });
}

function makeNoProjectContext() {
  return createModelTestContext({
    globalArgs: {
      host: TEST_HOST,
      apiKey: TEST_API_KEY,
    },
    definition: { id: "test-id", name: "test-redmine", version: 1, tags: {} },
  });
}

Deno.test({
  name: "redmine model: list_statuses fetches and writes statuses resource",
  sanitizeResources: false,
  fn: async () => {
    const { url, server } = startMockRedmine((req) => {
      const u = new URL(req.url);
      if (u.pathname === "/issue_statuses.json") {
        return Response.json({
          issue_statuses: [
            { id: 1, name: "New", is_closed: false },
            { id: 2, name: "In Progress", is_closed: false },
            { id: 5, name: "Closed", is_closed: true },
          ],
        });
      }
      return new Response("Not found", { status: 404 });
    });
    const uninstall = installFetchMock(TEST_HOST, url);

    try {
      const { context, getWrittenResources } = makeContext();
      const result = await model.methods.list_statuses.execute(
        {},
        context as unknown as Parameters<
          typeof model.methods.list_statuses.execute
        >[1],
      );

      assertEquals(result.dataHandles.length, 1);
      const resources = getWrittenResources();
      assertEquals(resources.length, 1);
      assertEquals(resources[0].specName, "statuses");
      assertEquals(resources[0].name, "statuses-all");

      const data = resources[0].data as {
        statuses: Array<{ id: number; name: string; isClosed: boolean }>;
      };
      assertEquals(data.statuses.length, 3);
      assertEquals(data.statuses[0].name, "New");
      assertEquals(data.statuses[0].isClosed, false);
      assertEquals(data.statuses[2].name, "Closed");
      assertEquals(data.statuses[2].isClosed, true);
    } finally {
      uninstall();
      await server.shutdown();
    }
  },
});

Deno.test({
  name: "redmine model: list_trackers fetches and writes trackers resource",
  sanitizeResources: false,
  fn: async () => {
    const { url, server } = startMockRedmine((req) => {
      const u = new URL(req.url);
      if (u.pathname === "/trackers.json") {
        return Response.json({
          trackers: [
            {
              id: 1,
              name: "Bug",
              default_status: { id: 1, name: "New" },
              description: "Bug reports",
            },
            {
              id: 2,
              name: "Feature",
              default_status: { id: 1, name: "New" },
              description: "Feature requests",
            },
          ],
        });
      }
      return new Response("Not found", { status: 404 });
    });
    const uninstall = installFetchMock(TEST_HOST, url);

    try {
      const { context, getWrittenResources } = makeContext();
      const result = await model.methods.list_trackers.execute(
        {},
        context as unknown as Parameters<
          typeof model.methods.list_trackers.execute
        >[1],
      );

      assertEquals(result.dataHandles.length, 1);
      const resources = getWrittenResources();
      assertEquals(resources.length, 1);
      assertEquals(resources[0].specName, "trackers");
      assertEquals(resources[0].name, "trackers-all");

      const data = resources[0].data as {
        trackers: Array<{
          id: number;
          name: string;
          defaultStatus: { id: number; name: string };
          description: string;
        }>;
      };
      assertEquals(data.trackers.length, 2);
      assertEquals(data.trackers[0].name, "Bug");
      assertEquals(data.trackers[0].defaultStatus.id, 1);
      assertEquals(data.trackers[1].description, "Feature requests");
    } finally {
      uninstall();
      await server.shutdown();
    }
  },
});

Deno.test({
  name: "redmine model: list_projects fetches and writes projects resource",
  sanitizeResources: false,
  fn: async () => {
    const { url, server } = startMockRedmine((req) => {
      const u = new URL(req.url);
      if (u.pathname === "/projects.json") {
        return Response.json({
          projects: [
            {
              id: 1,
              name: "Project Alpha",
              identifier: "alpha",
              description: "Alpha project",
              status: 1,
              is_public: true,
              created_on: "2024-01-01T00:00:00Z",
              updated_on: "2024-06-01T00:00:00Z",
            },
            {
              id: 2,
              name: "Project Beta",
              identifier: "beta",
              description: "Beta project",
              status: 1,
              is_public: false,
              created_on: "2024-03-01T00:00:00Z",
              updated_on: "2024-07-01T00:00:00Z",
            },
          ],
          total_count: 2,
          offset: 0,
          limit: 25,
        });
      }
      return new Response("Not found", { status: 404 });
    });
    const uninstall = installFetchMock(TEST_HOST, url);

    try {
      const { context, getWrittenResources } = makeContext();
      const result = await model.methods.list_projects.execute(
        {},
        context as unknown as Parameters<
          typeof model.methods.list_projects.execute
        >[1],
      );

      assertEquals(result.dataHandles.length, 1);
      const resources = getWrittenResources();
      assertEquals(resources.length, 1);
      assertEquals(resources[0].specName, "projects");
      assertEquals(resources[0].name, "projects-all");

      const data = resources[0].data as {
        projects: Array<{
          id: number;
          name: string;
          identifier: string;
          description: string;
          status: number;
          isPublic: boolean;
          createdOn: string;
          updatedOn: string;
        }>;
        fetchedAt: string;
      };
      assertEquals(data.projects.length, 2);
      assertEquals(data.projects[0].name, "Project Alpha");
      assertEquals(data.projects[0].identifier, "alpha");
      assertEquals(data.projects[0].isPublic, true);
      assertEquals(data.projects[1].isPublic, false);
    } finally {
      uninstall();
      await server.shutdown();
    }
  },
});

Deno.test({
  name: "redmine model: list_users fetches and writes users resource",
  sanitizeResources: false,
  fn: async () => {
    const { url, server } = startMockRedmine((req) => {
      const u = new URL(req.url);
      if (u.pathname === `/projects/${TEST_PROJECT}/memberships.json`) {
        return Response.json({
          memberships: [
            {
              id: 1,
              project: { id: 1, name: "Test Project" },
              user: { id: 10, name: "Alice Smith" },
              roles: [{ id: 3, name: "Manager" }],
            },
            {
              id: 2,
              project: { id: 1, name: "Test Project" },
              group: { id: 20, name: "Developers" },
              roles: [{ id: 4, name: "Developer" }],
            },
          ],
          total_count: 2,
          offset: 0,
          limit: 25,
        });
      }
      return new Response("Not found", { status: 404 });
    });
    const uninstall = installFetchMock(TEST_HOST, url);

    try {
      const { context, getWrittenResources } = makeContext();
      const result = await model.methods.list_users.execute(
        {},
        context as unknown as Parameters<
          typeof model.methods.list_users.execute
        >[1],
      );

      assertEquals(result.dataHandles.length, 1);
      const resources = getWrittenResources();
      assertEquals(resources.length, 1);
      assertEquals(resources[0].specName, "users");
      assertEquals(resources[0].name, `users-${TEST_PROJECT}`);

      const data = resources[0].data as {
        members: Array<{
          id: number;
          name: string;
          type: string;
          roles: Array<{ id: number; name: string }>;
        }>;
        project: string;
        fetchedAt: string;
      };
      assertEquals(data.members.length, 2);
      assertEquals(data.members[0].name, "Alice Smith");
      assertEquals(data.members[0].type, "user");
      assertEquals(data.members[1].name, "Developers");
      assertEquals(data.members[1].type, "group");
      assertEquals(data.project, TEST_PROJECT);
    } finally {
      uninstall();
      await server.shutdown();
    }
  },
});

Deno.test({
  name:
    "redmine model: list_custom_fields fetches and writes custom_fields resource",
  sanitizeResources: false,
  fn: async () => {
    const { url, server } = startMockRedmine((req) => {
      const u = new URL(req.url);
      if (u.pathname === "/custom_fields.json") {
        return Response.json({
          custom_fields: [
            {
              id: 1,
              name: "Sprint",
              customized_type: "issue",
              field_format: "list",
              is_required: false,
              is_filter: true,
              multiple: false,
              default_value: "",
              possible_values: [{ value: "Sprint 1" }, { value: "Sprint 2" }],
              trackers: [{ id: 1, name: "Bug" }],
            },
            {
              id: 2,
              name: "Story Points",
              customized_type: "issue",
              field_format: "int",
              is_required: false,
              is_filter: true,
              multiple: false,
              default_value: "0",
              possible_values: [],
              trackers: [{ id: 2, name: "Feature" }],
            },
          ],
        });
      }
      return new Response("Not found", { status: 404 });
    });
    const uninstall = installFetchMock(TEST_HOST, url);

    try {
      const { context, getWrittenResources } = makeContext();
      const result = await model.methods.list_custom_fields.execute(
        {},
        context as unknown as Parameters<
          typeof model.methods.list_custom_fields.execute
        >[1],
      );

      assertEquals(result.dataHandles.length, 1);
      const resources = getWrittenResources();
      assertEquals(resources.length, 1);
      assertEquals(resources[0].specName, "custom_fields");
      assertEquals(resources[0].name, "custom-fields-all");

      const data = resources[0].data as {
        customFields: Array<{
          id: number;
          name: string;
          fieldFormat: string;
          possibleValues: Array<{ value: string }>;
        }>;
        fetchedAt: string;
      };
      assertEquals(data.customFields.length, 2);
      assertEquals(data.customFields[0].name, "Sprint");
      assertEquals(data.customFields[0].fieldFormat, "list");
      assertEquals(data.customFields[0].possibleValues.length, 2);
      assertEquals(data.customFields[1].name, "Story Points");
    } finally {
      uninstall();
      await server.shutdown();
    }
  },
});

// ---------------------------------------------------------------------------
// Mutation Method Tests
// ---------------------------------------------------------------------------

Deno.test({
  name:
    "redmine model: create_issue sends correct POST body and writes resource",
  sanitizeResources: false,
  fn: async () => {
    let capturedMethod: string | null = null;
    let capturedBody: Record<string, unknown> | null = null;

    const createdIssue = {
      ...mockIssue1,
      id: 200,
      subject: "New issue via API",
      parent: { id: 50 },
      custom_fields: [{ id: 7, name: "Sprint", value: "Sprint 3" }],
    };

    const { url, server } = startMockRedmine(async (req) => {
      const u = new URL(req.url);
      if (u.pathname === "/issues.json" && req.method === "POST") {
        capturedMethod = req.method;
        capturedBody = await req.json();
        return Response.json({ issue: createdIssue }, { status: 201 });
      }
      return new Response("Not found", { status: 404 });
    });
    const uninstall = installFetchMock(TEST_HOST, url);

    try {
      const { context, getWrittenResources } = makeContext();
      const result = await model.methods.create_issue.execute(
        {
          subject: "New issue via API",
          trackerId: 3,
          parentIssueId: 50,
          customFields: [{ id: 7, value: "Sprint 3" }],
        },
        context as unknown as Parameters<
          typeof model.methods.create_issue.execute
        >[1],
      );

      // Verify POST method was used
      assertEquals(capturedMethod, "POST");

      // Verify request body structure
      const body = capturedBody as unknown as {
        issue: Record<string, unknown>;
      };
      assertEquals(body.issue.subject, "New issue via API");
      assertEquals(body.issue.tracker_id, 3);
      assertEquals(body.issue.project_id, TEST_PROJECT);
      assertEquals(body.issue.parent_issue_id, 50);
      assertEquals(body.issue.custom_fields, [{ id: 7, value: "Sprint 3" }]);

      // Verify resource written
      assertEquals(result.dataHandles.length, 1);
      const resources = getWrittenResources();
      assertEquals(resources.length, 1);
      assertEquals(resources[0].specName, "issue_detail");
      assertEquals(resources[0].name, "issue-200");
    } finally {
      uninstall();
      await server.shutdown();
    }
  },
});

Deno.test({
  name: "redmine model: update_issue sends PUT and re-fetches issue detail",
  sanitizeResources: false,
  fn: async () => {
    let putCalled = false;
    let capturedPutBody: Record<string, unknown> | null = null;

    const updatedIssue = {
      ...mockIssue1,
      status: { id: 5, name: "Closed", is_closed: true },
      journals: [
        {
          id: 501,
          user: { id: 10, name: "Alice" },
          notes: "Closing this issue",
          created_on: "2026-04-14T10:00:00Z",
          details: [
            {
              property: "attr",
              name: "status_id",
              old_value: "2",
              new_value: "5",
            },
          ],
        },
      ],
      children: [],
    };

    const { url, server } = startMockRedmine(async (req) => {
      const u = new URL(req.url);
      if (
        u.pathname === `/issues/${mockIssue1.id}.json` &&
        req.method === "PUT"
      ) {
        putCalled = true;
        capturedPutBody = await req.json();
        return new Response(null, { status: 204 });
      }
      if (
        u.pathname === `/issues/${mockIssue1.id}.json` &&
        req.method === "GET"
      ) {
        return Response.json({ issue: updatedIssue });
      }
      return new Response("Not found", { status: 404 });
    });
    const uninstall = installFetchMock(TEST_HOST, url);

    try {
      const { context, getWrittenResources } = makeContext();
      const result = await model.methods.update_issue.execute(
        {
          issueId: mockIssue1.id,
          statusId: 5,
          notes: "Closing this issue",
        },
        context as unknown as Parameters<
          typeof model.methods.update_issue.execute
        >[1],
      );

      // Verify PUT was called
      assertEquals(putCalled, true);

      // Verify PUT body
      const body = capturedPutBody as unknown as {
        issue: Record<string, unknown>;
      };
      assertEquals(body.issue.status_id, 5);
      assertEquals(body.issue.notes, "Closing this issue");

      // Verify resource written from re-fetched data
      assertEquals(result.dataHandles.length, 1);
      const resources = getWrittenResources();
      assertEquals(resources.length, 1);
      assertEquals(resources[0].specName, "issue_detail");
      assertEquals(resources[0].name, `issue-${mockIssue1.id}`);

      // Verify the re-fetched data shows updated status
      const data = resources[0].data as {
        status: { id: number; name: string };
      };
      assertEquals(data.status.id, 5);
      assertEquals(data.status.name, "Closed");
    } finally {
      uninstall();
      await server.shutdown();
    }
  },
});

Deno.test({
  name:
    "redmine model: update_issue sends empty string to unassign when assignedToId is null",
  sanitizeResources: false,
  fn: async () => {
    let capturedPutBody: Record<string, unknown> | null = null;

    const unassignedIssue = {
      ...mockIssue1,
      assigned_to: undefined,
      journals: [],
      children: [],
    };

    const { url, server } = startMockRedmine(async (req) => {
      const u = new URL(req.url);
      if (
        u.pathname === `/issues/${mockIssue1.id}.json` &&
        req.method === "PUT"
      ) {
        capturedPutBody = await req.json();
        return new Response(null, { status: 204 });
      }
      if (
        u.pathname === `/issues/${mockIssue1.id}.json` &&
        req.method === "GET"
      ) {
        return Response.json({ issue: unassignedIssue });
      }
      return new Response("Not found", { status: 404 });
    });
    const uninstall = installFetchMock(TEST_HOST, url);

    try {
      const { context, getWrittenResources } = makeContext();
      const result = await model.methods.update_issue.execute(
        {
          issueId: mockIssue1.id,
          assignedToId: null,
          notes: "Unassigning from this issue",
        },
        context as unknown as Parameters<
          typeof model.methods.update_issue.execute
        >[1],
      );

      // Verify PUT body sends "" for assigned_to_id (Redmine API convention)
      const body = capturedPutBody as unknown as {
        issue: Record<string, unknown>;
      };
      assertEquals(body.issue.assigned_to_id, "");
      assertEquals(body.issue.notes, "Unassigning from this issue");

      // Verify resource written from re-fetched data shows null assignee
      assertEquals(result.dataHandles.length, 1);
      const resources = getWrittenResources();
      assertEquals(resources.length, 1);
      const data = resources[0].data as {
        assignedTo: null | { id: number; name: string };
      };
      assertEquals(data.assignedTo, null);
    } finally {
      uninstall();
      await server.shutdown();
    }
  },
});

// ---------------------------------------------------------------------------
// Issue Query Method Tests
// ---------------------------------------------------------------------------

const mockIssue1 = {
  id: 100,
  project: { id: 1, name: "App Services" },
  tracker: { id: 3, name: "Story" },
  status: { id: 2, name: "In Progress", is_closed: false },
  priority: { id: 2, name: "Normal" },
  author: { id: 1, name: "Admin" },
  assigned_to: { id: 10, name: "Alice" },
  category: null,
  subject: "ADDS | LDAP | Implement Geographic Redundancy",
  description: "Background: ...",
  start_date: "2026-04-01",
  due_date: "2026-04-14",
  done_ratio: 50,
  is_private: false,
  estimated_hours: null,
  created_on: "2026-04-01T08:00:00Z",
  updated_on: "2026-04-10T12:00:00Z",
  closed_on: null,
  custom_fields: [{ id: 1, name: "Category", value: "Project" }],
};

const mockIssue2 = {
  id: 101,
  project: { id: 1, name: "App Services" },
  tracker: { id: 4, name: "Task" },
  status: { id: 1, name: "New", is_closed: false },
  priority: { id: 2, name: "Normal" },
  author: { id: 10, name: "Alice" },
  assigned_to: null,
  category: null,
  subject: "Write unit tests for LDAP module",
  description: null,
  start_date: null,
  due_date: null,
  done_ratio: 0,
  is_private: false,
  estimated_hours: null,
  created_on: "2026-04-10T08:00:00Z",
  updated_on: "2026-04-10T08:00:00Z",
  closed_on: null,
  custom_fields: [],
};

Deno.test({
  name:
    "redmine model: list_issues returns filtered issues and writes resource",
  sanitizeResources: false,
  fn: async () => {
    let capturedProjectId: string | null = null;
    const { url, server } = startMockRedmine((req) => {
      const u = new URL(req.url);
      if (u.pathname === "/issues.json") {
        capturedProjectId = u.searchParams.get("project_id");
        return Response.json({
          issues: [mockIssue1, mockIssue2],
          total_count: 2,
          offset: 0,
          limit: 100,
        });
      }
      return new Response("Not found", { status: 404 });
    });
    const uninstall = installFetchMock(TEST_HOST, url);

    try {
      const { context, getWrittenResources } = makeContext();
      const result = await model.methods.list_issues.execute(
        {},
        context as unknown as Parameters<
          typeof model.methods.list_issues.execute
        >[1],
      );

      // Verify project_id filter was applied from global args
      assertEquals(capturedProjectId, TEST_PROJECT);

      assertEquals(result.dataHandles.length, 1);
      const resources = getWrittenResources();
      assertEquals(resources.length, 1);
      assertEquals(resources[0].specName, "issues");
      assertEquals(resources[0].name, `issues-p:${TEST_PROJECT}`);

      const data = resources[0].data as {
        issues: Array<Record<string, unknown>>;
        totalCount: number;
      };
      assertEquals(data.totalCount, 2);
      assertEquals(data.issues.length, 2);

      // Verify camelCase mapping
      assertEquals(data.issues[0].assignedTo, { id: 10, name: "Alice" });
      assertEquals(data.issues[0].customFields, [
        { id: 1, name: "Category", value: "Project" },
      ]);
      assertEquals(data.issues[1].assignedTo, null);
      assertEquals(data.issues[1].customFields, []);
    } finally {
      uninstall();
      await server.shutdown();
    }
  },
});

Deno.test({
  name: "redmine model: list_issues applies tracker and status filters",
  sanitizeResources: false,
  fn: async () => {
    let capturedTrackerId: string | null = null;
    let capturedStatusId: string | null = null;
    const { url, server } = startMockRedmine((req) => {
      const u = new URL(req.url);
      if (u.pathname === "/issues.json") {
        capturedTrackerId = u.searchParams.get("tracker_id");
        capturedStatusId = u.searchParams.get("status_id");
        return Response.json({
          issues: [mockIssue1],
          total_count: 1,
          offset: 0,
          limit: 100,
        });
      }
      return new Response("Not found", { status: 404 });
    });
    const uninstall = installFetchMock(TEST_HOST, url);

    try {
      const { context } = makeContext();
      await model.methods.list_issues.execute(
        { trackerId: 3, statusId: "open" as const },
        context as unknown as Parameters<
          typeof model.methods.list_issues.execute
        >[1],
      );

      assertEquals(capturedTrackerId, "3");
      assertEquals(capturedStatusId, "open");
    } finally {
      uninstall();
      await server.shutdown();
    }
  },
});

Deno.test({
  name:
    "redmine model: get_issue returns issue detail with journals and children",
  sanitizeResources: false,
  fn: async () => {
    let capturedInclude: string | null = null;
    const mockDetailIssue = {
      ...mockIssue1,
      journals: [
        {
          id: 501,
          user: { id: 10, name: "Alice" },
          notes: "Changed status",
          created_on: "2026-04-05T10:00:00Z",
          details: [
            {
              property: "attr",
              name: "status_id",
              old_value: "1",
              new_value: "2",
            },
          ],
        },
      ],
      children: [
        { id: 200, tracker: { id: 4, name: "Task" }, subject: "Sub-task 1" },
      ],
    };

    const { url, server } = startMockRedmine((req) => {
      const u = new URL(req.url);
      if (u.pathname === `/issues/${mockIssue1.id}.json`) {
        capturedInclude = u.searchParams.get("include");
        return Response.json({ issue: mockDetailIssue });
      }
      return new Response("Not found", { status: 404 });
    });
    const uninstall = installFetchMock(TEST_HOST, url);

    try {
      const { context, getWrittenResources } = makeContext();
      const result = await model.methods.get_issue.execute(
        { issueId: mockIssue1.id },
        context as unknown as Parameters<
          typeof model.methods.get_issue.execute
        >[1],
      );

      // Verify include param
      assertEquals(capturedInclude, "journals,children,relations,watchers");

      assertEquals(result.dataHandles.length, 1);
      const resources = getWrittenResources();
      assertEquals(resources.length, 1);
      assertEquals(resources[0].specName, "issue_detail");
      assertEquals(resources[0].name, `issue-${mockIssue1.id}`);

      const data = resources[0].data as {
        id: number;
        journals: Array<{
          id: number;
          user: { id: number; name: string };
          notes: string;
          createdOn: string;
          details: Array<{
            property: string;
            name: string;
            oldValue: string | null;
            newValue: string | null;
          }>;
        }>;
        children: Array<{
          id: number;
          tracker: { id: number; name: string };
          subject: string;
        }>;
      };

      // Verify journals mapped to camelCase
      assertEquals(data.journals.length, 1);
      assertEquals(data.journals[0].createdOn, "2026-04-05T10:00:00Z");
      assertEquals(data.journals[0].details[0].oldValue, "1");
      assertEquals(data.journals[0].details[0].newValue, "2");

      // Verify children mapped
      assertEquals(data.children.length, 1);
      assertEquals(data.children[0].id, 200);
      assertEquals(data.children[0].subject, "Sub-task 1");
    } finally {
      uninstall();
      await server.shutdown();
    }
  },
});

// ---------------------------------------------------------------------------
// Tier 1 Method Tests
// ---------------------------------------------------------------------------

Deno.test({
  name: "redmine model: delete_issue sends DELETE request",
  sanitizeResources: false,
  fn: async () => {
    let capturedMethod = "";
    const { url, server } = startMockRedmine((req) => {
      capturedMethod = req.method;
      return new Response(null, { status: 204 });
    });
    const uninstall = installFetchMock(TEST_HOST, url);
    try {
      const { context } = makeContext();
      const result = await model.methods.delete_issue.execute(
        { issueId: 123 },
        context as unknown as Parameters<
          typeof model.methods.delete_issue.execute
        >[1],
      );
      assertEquals(capturedMethod, "DELETE");
      assertEquals(result.dataHandles.length, 0);
    } finally {
      uninstall();
      await server.shutdown();
    }
  },
});

Deno.test({
  name: "redmine model: list_relations fetches and writes relations resource",
  sanitizeResources: false,
  fn: async () => {
    const { url, server } = startMockRedmine((req) => {
      const u = new URL(req.url);
      if (u.pathname.includes("/relations.json")) {
        return Response.json({
          relations: [
            {
              id: 1,
              issue_id: 100,
              issue_to_id: 200,
              relation_type: "blocks",
              delay: null,
            },
          ],
        });
      }
      return new Response("Not found", { status: 404 });
    });
    const uninstall = installFetchMock(TEST_HOST, url);
    try {
      const { context, getWrittenResources } = makeContext();
      await model.methods.list_relations.execute(
        { issueId: 100 },
        context as unknown as Parameters<
          typeof model.methods.list_relations.execute
        >[1],
      );
      const resources = getWrittenResources();
      assertEquals(resources[0].specName, "relations");
      assertEquals(resources[0].name, "relations-100");
      const data = resources[0].data as {
        relations: Array<{ relationType: string }>;
      };
      assertEquals(data.relations[0].relationType, "blocks");
    } finally {
      uninstall();
      await server.shutdown();
    }
  },
});

Deno.test({
  name: "redmine model: create_relation sends POST and returns empty handles",
  sanitizeResources: false,
  fn: async () => {
    let capturedBody = "";
    const { url, server } = startMockRedmine(async (req) => {
      if (req.method === "POST") {
        capturedBody = await req.text();
        return Response.json({
          relation: {
            id: 5,
            issue_id: 100,
            issue_to_id: 200,
            relation_type: "blocks",
            delay: null,
          },
        });
      }
      return new Response("Not found", { status: 404 });
    });
    const uninstall = installFetchMock(TEST_HOST, url);
    try {
      const { context } = makeContext();
      const result = await model.methods.create_relation.execute(
        { issueId: 100, issueToId: 200, relationType: "blocks" },
        context as unknown as Parameters<
          typeof model.methods.create_relation.execute
        >[1],
      );
      assertEquals(result.dataHandles.length, 0);
      const body = JSON.parse(capturedBody);
      assertEquals(body.relation.issue_to_id, 200);
      assertEquals(body.relation.relation_type, "blocks");
    } finally {
      uninstall();
      await server.shutdown();
    }
  },
});

Deno.test({
  name: "redmine model: delete_relation sends DELETE request",
  sanitizeResources: false,
  fn: async () => {
    let capturedPath = "";
    const { url, server } = startMockRedmine((req) => {
      capturedPath = new URL(req.url).pathname;
      return new Response(null, { status: 204 });
    });
    const uninstall = installFetchMock(TEST_HOST, url);
    try {
      const { context } = makeContext();
      await model.methods.delete_relation.execute(
        { relationId: 42 },
        context as unknown as Parameters<
          typeof model.methods.delete_relation.execute
        >[1],
      );
      assertEquals(capturedPath, "/relations/42.json");
    } finally {
      uninstall();
      await server.shutdown();
    }
  },
});

Deno.test({
  name: "redmine model: list_versions fetches and writes versions resource",
  sanitizeResources: false,
  fn: async () => {
    const { url, server } = startMockRedmine((req) => {
      const u = new URL(req.url);
      if (u.pathname.includes("/versions.json")) {
        return Response.json({
          versions: [
            {
              id: 10,
              project: { id: 1, name: "Test" },
              name: "Sprint 1",
              description: "",
              status: "open",
              due_date: "2026-05-01",
              sharing: "none",
              wiki_page_title: null,
              created_on: "2026-04-01T00:00:00Z",
              updated_on: "2026-04-01T00:00:00Z",
            },
          ],
        });
      }
      return new Response("Not found", { status: 404 });
    });
    const uninstall = installFetchMock(TEST_HOST, url);
    try {
      const { context, getWrittenResources } = makeContext();
      await model.methods.list_versions.execute(
        {},
        context as unknown as Parameters<
          typeof model.methods.list_versions.execute
        >[1],
      );
      const resources = getWrittenResources();
      assertEquals(resources[0].specName, "versions");
      assertEquals(resources[0].name, `versions-${TEST_PROJECT}`);
      const data = resources[0].data as {
        versions: Array<{ name: string }>;
      };
      assertEquals(data.versions[0].name, "Sprint 1");
    } finally {
      uninstall();
      await server.shutdown();
    }
  },
});

// ---------------------------------------------------------------------------
// Tier 2 Method Tests
// ---------------------------------------------------------------------------

Deno.test({
  name: "redmine model: list_time_entries fetches time entries",
  sanitizeResources: false,
  fn: async () => {
    const { url, server } = startMockRedmine((_req) => {
      return Response.json({
        time_entries: [
          {
            id: 1,
            project: { id: 1, name: "Test" },
            issue: { id: 100 },
            user: { id: 1, name: "User" },
            activity: { id: 9, name: "Dev" },
            hours: 2.0,
            comments: "",
            spent_on: "2026-04-30",
            created_on: "2026-04-30T00:00:00Z",
            updated_on: "2026-04-30T00:00:00Z",
          },
        ],
        total_count: 1,
        offset: 0,
        limit: 100,
      });
    });
    const uninstall = installFetchMock(TEST_HOST, url);
    try {
      const { context, getWrittenResources } = makeContext();
      await model.methods.list_time_entries.execute(
        { issueId: 100 },
        context as unknown as Parameters<
          typeof model.methods.list_time_entries.execute
        >[1],
      );
      const resources = getWrittenResources();
      assertEquals(resources[0].specName, "time_entries");
      assertEquals(resources[0].name, "time-entries-i:100");
    } finally {
      uninstall();
      await server.shutdown();
    }
  },
});

Deno.test({
  name: "redmine model: log_time sends POST and returns empty handles",
  sanitizeResources: false,
  fn: async () => {
    let capturedBody = "";
    const { url, server } = startMockRedmine(async (req) => {
      capturedBody = await req.text();
      return Response.json({
        time_entry: {
          id: 99,
          project: { id: 1, name: "Test" },
          issue: { id: 100 },
          user: { id: 1, name: "User" },
          activity: { id: 9, name: "Dev" },
          hours: 1.5,
          comments: "test",
          spent_on: "2026-04-30",
          created_on: "2026-04-30T00:00:00Z",
          updated_on: "2026-04-30T00:00:00Z",
        },
      });
    });
    const uninstall = installFetchMock(TEST_HOST, url);
    try {
      const { context } = makeContext();
      const result = await model.methods.log_time.execute(
        { issueId: 100, hours: 1.5, comments: "test" },
        context as unknown as Parameters<
          typeof model.methods.log_time.execute
        >[1],
      );
      assertEquals(result.dataHandles.length, 0);
      const body = JSON.parse(capturedBody);
      assertEquals(body.time_entry.hours, 1.5);
      assertEquals(body.time_entry.issue_id, 100);
    } finally {
      uninstall();
      await server.shutdown();
    }
  },
});

Deno.test({
  name: "redmine model: add_watcher sends POST with user_id",
  sanitizeResources: false,
  fn: async () => {
    let capturedBody = "";
    const { url, server } = startMockRedmine(async (req) => {
      capturedBody = await req.text();
      return new Response(null, { status: 204 });
    });
    const uninstall = installFetchMock(TEST_HOST, url);
    try {
      const { context } = makeContext();
      const result = await model.methods.add_watcher.execute(
        { issueId: 100, userId: 42 },
        context as unknown as Parameters<
          typeof model.methods.add_watcher.execute
        >[1],
      );
      assertEquals(result.dataHandles.length, 0);
      const body = JSON.parse(capturedBody);
      assertEquals(body.user_id, 42);
    } finally {
      uninstall();
      await server.shutdown();
    }
  },
});

Deno.test({
  name: "redmine model: remove_watcher sends DELETE to correct path",
  sanitizeResources: false,
  fn: async () => {
    let capturedPath = "";
    const { url, server } = startMockRedmine((req) => {
      capturedPath = new URL(req.url).pathname;
      return new Response(null, { status: 204 });
    });
    const uninstall = installFetchMock(TEST_HOST, url);
    try {
      const { context } = makeContext();
      await model.methods.remove_watcher.execute(
        { issueId: 100, userId: 42 },
        context as unknown as Parameters<
          typeof model.methods.remove_watcher.execute
        >[1],
      );
      assertEquals(capturedPath, "/issues/100/watchers/42.json");
    } finally {
      uninstall();
      await server.shutdown();
    }
  },
});

Deno.test("redmine model: search rejects an empty query", () => {
  const result = model.methods.search.arguments.safeParse({ query: "" });
  assertEquals(result.success, false);
});

Deno.test({
  name: "redmine model: search returns results and encodes project in URL",
  sanitizeResources: false,
  fn: async () => {
    let capturedPath = "";
    const { url, server } = startMockRedmine((req) => {
      capturedPath = new URL(req.url).pathname;
      return Response.json({
        results: [
          {
            id: 1,
            title: "Test issue",
            type: "issue",
            url: "https://example.com/issues/1",
            description: "desc",
            datetime: "2026-04-30T00:00:00Z",
          },
        ],
        total_count: 1,
      });
    });
    const uninstall = installFetchMock(TEST_HOST, url);
    try {
      const { context, getWrittenResources } = makeContext();
      await model.methods.search.execute(
        { query: "test", project: "my project" },
        context as unknown as Parameters<
          typeof model.methods.search.execute
        >[1],
      );
      assertEquals(capturedPath, "/projects/my%20project/search.json");
      const resources = getWrittenResources();
      assertEquals(resources[0].specName, "search_results");
      assertEquals(
        resources[0].name,
        await searchDataName("test", "my project"),
      );
    } finally {
      uninstall();
      await server.shutdown();
    }
  },
});

function searchPage(total: number, offset: number, limit: number) {
  const n = Math.max(0, Math.min(limit, total - offset));
  return {
    results: Array.from({ length: n }, (_, i) => ({
      id: offset + i + 1,
      title: `Issue ${offset + i + 1}`,
      type: "issue",
      url: `https://example.com/issues/${offset + i + 1}`,
      description: "",
      datetime: "2026-04-30T00:00:00Z",
    })),
    total_count: total,
  };
}

Deno.test({
  name: "redmine model: search pages past 100 results with offset",
  sanitizeResources: false,
  fn: async () => {
    const requests: Array<{ offset: string | null; limit: string | null }> = [];
    const { url, server } = startMockRedmine((req) => {
      const u = new URL(req.url);
      const offset = Number(u.searchParams.get("offset") ?? "0");
      const limit = Number(u.searchParams.get("limit") ?? "25");
      requests.push({
        offset: u.searchParams.get("offset"),
        limit: u.searchParams.get("limit"),
      });
      return Response.json(searchPage(250, offset, Math.min(limit, 100)));
    });
    const uninstall = installFetchMock(TEST_HOST, url);
    try {
      const { context, getWrittenResources } = makeContext();
      await model.methods.search.execute(
        { query: "cdk", limit: 1000 },
        context as unknown as Parameters<
          typeof model.methods.search.execute
        >[1],
      );
      assertEquals(requests, [
        { offset: "0", limit: "100" },
        { offset: "100", limit: "100" },
        { offset: "200", limit: "100" },
      ]);
      const data = getWrittenResources()[0].data as {
        results: Array<{ id: number }>;
        totalCount: number;
        truncated: boolean;
        offset: number;
      };
      assertEquals(data.results.length, 250);
      assertEquals(data.results[249].id, 250);
      assertEquals(data.totalCount, 250);
      assertEquals(data.truncated, false);
      assertEquals(data.offset, 0);
    } finally {
      uninstall();
      await server.shutdown();
    }
  },
});

Deno.test({
  name: "redmine model: search stops at limit and reports truncation",
  sanitizeResources: false,
  fn: async () => {
    const offsets: string[] = [];
    const { url, server } = startMockRedmine((req) => {
      const u = new URL(req.url);
      offsets.push(
        `${u.searchParams.get("offset")}:${u.searchParams.get("limit")}`,
      );
      return Response.json(
        searchPage(
          457,
          Number(u.searchParams.get("offset")),
          Number(u.searchParams.get("limit")),
        ),
      );
    });
    const uninstall = installFetchMock(TEST_HOST, url);
    try {
      const { context, getWrittenResources } = makeContext();
      await model.methods.search.execute(
        { query: "aws cdk", limit: 150, offset: 300 },
        context as unknown as Parameters<
          typeof model.methods.search.execute
        >[1],
      );
      // Full pages are always requested and trimmed to limit locally.
      assertEquals(offsets, ["300:100", "400:100"]);
      const data = getWrittenResources()[0].data as {
        results: Array<{ id: number }>;
        truncated: boolean;
        offset: number;
      };
      assertEquals(data.results.length, 150);
      assertEquals(data.results[0].id, 301);
      assertEquals(data.offset, 300);
      assertEquals(data.truncated, true);
      assertEquals(
        (data as unknown as { nextOffset?: number }).nextOffset,
        450,
      );
    } finally {
      uninstall();
      await server.shutdown();
    }
  },
});

Deno.test({
  name: "redmine model: search keeps fetched pages when a later page fails",
  sanitizeResources: false,
  fn: async () => {
    const { url, server } = startMockRedmine((req) => {
      const u = new URL(req.url);
      const offset = Number(u.searchParams.get("offset"));
      if (offset === 200) {
        return new Response("boom", { status: 500 });
      }
      return Response.json(
        searchPage(500, offset, Number(u.searchParams.get("limit"))),
      );
    });
    const uninstall = installFetchMock(TEST_HOST, url);
    try {
      const { context, getWrittenResources } = makeContext();
      await model.methods.search.execute(
        { query: "cdk", limit: 500 },
        context as unknown as Parameters<
          typeof model.methods.search.execute
        >[1],
      );
      const data = getWrittenResources()[0].data as {
        results: unknown[];
        truncated: boolean;
        nextOffset?: number;
        error?: string;
      };
      assertEquals(data.results.length, 200);
      assertEquals(data.truncated, true);
      assertEquals(data.nextOffset, 200);
      assertEquals(data.error?.includes("500"), true);
    } finally {
      uninstall();
      await server.shutdown();
    }
  },
});

Deno.test({
  name: "redmine model: search fails when the first page fails",
  sanitizeResources: false,
  fn: async () => {
    const { url, server } = startMockRedmine(() =>
      new Response("boom", { status: 500 })
    );
    const uninstall = installFetchMock(TEST_HOST, url);
    try {
      const { context, getWrittenResources } = makeContext();
      let threw = false;
      try {
        await model.methods.search.execute(
          { query: "cdk", limit: 500 },
          context as unknown as Parameters<
            typeof model.methods.search.execute
          >[1],
        );
      } catch {
        threw = true;
      }
      assertEquals(threw, true);
      assertEquals(getWrittenResources().length, 0);
    } finally {
      uninstall();
      await server.shutdown();
    }
  },
});

function searchExec(args: Record<string, unknown>) {
  const ctx = makeContext();
  const run = model.methods.search.execute(
    args as unknown as Parameters<typeof model.methods.search.execute>[0],
    ctx.context as unknown as Parameters<
      typeof model.methods.search.execute
    >[1],
  );
  return { run, ctx };
}

Deno.test({
  name:
    "redmine model: search leaves false titlesOnly and openIssuesOnly unsent",
  sanitizeResources: false,
  fn: async () => {
    let captured: URLSearchParams | undefined;
    const { url, server } = startMockRedmine((req) => {
      captured = new URL(req.url).searchParams;
      return Response.json(searchPage(0, 0, 0));
    });
    const uninstall = installFetchMock(TEST_HOST, url);
    try {
      const { run } = searchExec({
        query: "cdk",
        titlesOnly: false,
        openIssuesOnly: false,
        allWords: true,
      });
      await run;
      assertEquals(captured?.has("titles_only"), false);
      assertEquals(captured?.has("open_issues"), false);
      assertEquals(captured?.get("all_words"), "1");
    } finally {
      uninstall();
      await server.shutdown();
    }
  },
});

Deno.test({
  name: "redmine model: search fails on a client error after the first page",
  sanitizeResources: false,
  fn: async () => {
    const { url, server } = startMockRedmine((req) => {
      const u = new URL(req.url);
      const offset = Number(u.searchParams.get("offset"));
      if (offset === 100) {
        return Response.json({ errors: ["Forbidden"] }, { status: 403 });
      }
      return Response.json(
        searchPage(300, offset, Number(u.searchParams.get("limit"))),
      );
    });
    const uninstall = installFetchMock(TEST_HOST, url);
    try {
      const { run, ctx } = searchExec({ query: "cdk", limit: 300 });
      const err = await assertRejects(() => run, RedmineApiError);
      assertEquals(err.status, 403);
      assertEquals(ctx.getWrittenResources().length, 0);
    } finally {
      uninstall();
      await server.shutdown();
    }
  },
});

Deno.test({
  name:
    "redmine model: search drops a result a new match pushes onto the next page",
  sanitizeResources: false,
  fn: async () => {
    // Redmine lists newest first. After the first page is served a new match
    // (id 0) arrives at the front, so every later match moves forward one
    // place and the second page starts with id 100, already collected.
    let served = 0;
    const { url, server } = startMockRedmine((req) => {
      const u = new URL(req.url);
      const offset = Number(u.searchParams.get("offset"));
      const limit = Number(u.searchParams.get("limit"));
      const all = served === 0 ? searchPage(300, 0, 300).results : [
        { ...searchPage(1, 0, 1).results[0], id: 0, url: "new" },
        ...searchPage(300, 0, 300).results,
      ];
      served++;
      return Response.json({
        results: all.slice(offset, offset + limit),
        total_count: all.length,
      });
    });
    const uninstall = installFetchMock(TEST_HOST, url);
    try {
      const { run, ctx } = searchExec({ query: "cdk", limit: 150 });
      await run;
      const data = ctx.getWrittenResources()[0].data as {
        results: Array<{ id: number }>;
        truncated: boolean;
        nextOffset?: number;
      };
      assertEquals(
        data.results.map((r) => r.id),
        Array.from({ length: 150 }, (_, i) => i + 1),
      );
      assertEquals(data.truncated, true);
      // 150 new results plus the repeat consumed: resume at position 151.
      assertEquals(data.nextOffset, 151);
    } finally {
      uninstall();
      await server.shutdown();
    }
  },
});

Deno.test({
  name: "redmine model: search stops when a server ignores offset",
  sanitizeResources: false,
  fn: async () => {
    let requests = 0;
    const { url, server } = startMockRedmine(() => {
      requests++;
      return Response.json(searchPage(1000, 0, 100));
    });
    const uninstall = installFetchMock(TEST_HOST, url);
    try {
      const { run, ctx } = searchExec({ query: "cdk", limit: 1000 });
      await run;
      assertEquals(requests, 2);
      const data = ctx.getWrittenResources()[0].data as {
        results: unknown[];
        truncated: boolean;
        nextOffset?: number;
        error?: string;
      };
      assertEquals(data.results.length, 100);
      assertEquals(data.truncated, true);
      // Resuming would get the same page again, so no resume point is given.
      assertEquals(data.nextOffset, undefined);
      assertEquals(data.error?.includes("no new results at offset 100"), true);
    } finally {
      uninstall();
      await server.shutdown();
    }
  },
});

Deno.test({
  name: "redmine model: search gives no resume point when pages run dry early",
  sanitizeResources: false,
  fn: async () => {
    const { url, server } = startMockRedmine((req) => {
      const u = new URL(req.url);
      const offset = Number(u.searchParams.get("offset"));
      return Response.json(
        offset >= 100
          ? { results: [], total_count: 457 }
          : searchPage(457, offset, Number(u.searchParams.get("limit"))),
      );
    });
    const uninstall = installFetchMock(TEST_HOST, url);
    try {
      const { run, ctx } = searchExec({ query: "cdk", limit: 500 });
      await run;
      const data = ctx.getWrittenResources()[0].data as {
        results: unknown[];
        truncated: boolean;
        nextOffset?: number;
        error?: string;
      };
      assertEquals(data.results.length, 100);
      assertEquals(data.truncated, true);
      assertEquals(data.nextOffset, undefined);
      assertEquals(typeof data.error, "string");
    } finally {
      uninstall();
      await server.shutdown();
    }
  },
});

Deno.test({
  name:
    "redmine model: search resumes past a page filled with repeats by new matches",
  sanitizeResources: false,
  fn: async () => {
    // 100 new matches arrive after the first page, so the second page holds
    // only results already collected. That is not a stall: resume past it.
    let served = 0;
    const { url, server } = startMockRedmine((req) => {
      const u = new URL(req.url);
      const offset = Number(u.searchParams.get("offset"));
      const limit = Number(u.searchParams.get("limit"));
      const base = searchPage(300, 0, 300).results;
      const fresh = Array.from({ length: 100 }, (_, i) => ({
        ...base[0],
        id: 1000 + i,
        url: `new-${i}`,
      }));
      const all = served === 0 ? base : [...fresh, ...base];
      served++;
      return Response.json({
        results: all.slice(offset, offset + limit),
        total_count: all.length,
      });
    });
    const uninstall = installFetchMock(TEST_HOST, url);
    try {
      const { run, ctx } = searchExec({ query: "cdk", limit: 300 });
      await run;
      const data = ctx.getWrittenResources()[0].data as {
        results: unknown[];
        truncated: boolean;
        nextOffset?: number;
        error?: string;
      };
      assertEquals(data.results.length, 100);
      assertEquals(data.truncated, true);
      assertEquals(data.error, undefined);
      assertEquals(data.nextOffset, 200);
    } finally {
      uninstall();
      await server.shutdown();
    }
  },
});

Deno.test({
  name: "redmine model: search keeps paging when total_count is missing",
  sanitizeResources: false,
  fn: async () => {
    const { url, server } = startMockRedmine((req) => {
      const u = new URL(req.url);
      const page = searchPage(
        250,
        Number(u.searchParams.get("offset")),
        Number(u.searchParams.get("limit")),
      );
      return Response.json({ results: page.results });
    });
    const uninstall = installFetchMock(TEST_HOST, url);
    try {
      const { run, ctx } = searchExec({ query: "cdk", limit: 1000 });
      await run;
      const data = ctx.getWrittenResources()[0].data as {
        results: unknown[];
        truncated: boolean;
        totalCount: number;
      };
      assertEquals(data.results.length, 250);
      assertEquals(data.totalCount, 250);
      assertEquals(data.truncated, false);
    } finally {
      uninstall();
      await server.shutdown();
    }
  },
});

Deno.test({
  name:
    "redmine model: search detects ignored offset when total_count is missing",
  sanitizeResources: false,
  fn: async () => {
    const { url, server } = startMockRedmine(() =>
      Response.json({ results: searchPage(1000, 0, 100).results })
    );
    const uninstall = installFetchMock(TEST_HOST, url);
    try {
      const { run, ctx } = searchExec({ query: "cdk", limit: 1000 });
      await run;
      const data = ctx.getWrittenResources()[0].data as {
        results: unknown[];
        truncated: boolean;
        nextOffset?: number;
        error?: string;
      };
      assertEquals(data.results.length, 100);
      assertEquals(data.truncated, true);
      assertEquals(data.nextOffset, undefined);
      assertEquals(typeof data.error, "string");
    } finally {
      uninstall();
      await server.shutdown();
    }
  },
});

Deno.test({
  name:
    "redmine model: search keeps fetched pages when a later page has no body",
  sanitizeResources: false,
  fn: async () => {
    const { url, server } = startMockRedmine((req) => {
      const u = new URL(req.url);
      const offset = Number(u.searchParams.get("offset"));
      if (offset === 100) return new Response(null, { status: 204 });
      return Response.json(searchPage(300, offset, 100));
    });
    const uninstall = installFetchMock(TEST_HOST, url);
    try {
      const { run, ctx } = searchExec({ query: "cdk", limit: 300 });
      await run;
      const data = ctx.getWrittenResources()[0].data as {
        results: unknown[];
        truncated: boolean;
        error?: string;
      };
      assertEquals(data.results.length, 100);
      assertEquals(data.truncated, true);
      assertEquals(typeof data.error, "string");
    } finally {
      uninstall();
      await server.shutdown();
    }
  },
});

Deno.test({
  name:
    "redmine model: search keeps fetched pages when a later page's results are not a list",
  sanitizeResources: false,
  fn: async () => {
    const { url, server } = startMockRedmine((req) => {
      const offset = Number(new URL(req.url).searchParams.get("offset"));
      if (offset === 100) {
        return Response.json({ results: {}, total_count: 500 });
      }
      return Response.json(searchPage(500, offset, 100));
    });
    const uninstall = installFetchMock(TEST_HOST, url);
    try {
      const { run, ctx } = searchExec({ query: "cdk", limit: 500 });
      await run;
      const data = ctx.getWrittenResources()[0].data as {
        results: unknown[];
        truncated: boolean;
        nextOffset?: number;
        error?: string;
      };
      assertEquals(data.results.length, 100);
      assertEquals(data.truncated, true);
      assertEquals(data.nextOffset, 100);
      assertEquals(data.error?.includes("not a list"), true);
    } finally {
      uninstall();
      await server.shutdown();
    }
  },
});

Deno.test({
  name:
    "redmine model: search keeps fetched pages when a later page holds a null result",
  sanitizeResources: false,
  fn: async () => {
    const { url, server } = startMockRedmine((req) => {
      const offset = Number(new URL(req.url).searchParams.get("offset"));
      if (offset === 100) {
        return Response.json({ results: [null], total_count: 500 });
      }
      return Response.json(searchPage(500, offset, 100));
    });
    const uninstall = installFetchMock(TEST_HOST, url);
    try {
      const { run, ctx } = searchExec({ query: "cdk", limit: 500 });
      await run;
      const data = ctx.getWrittenResources()[0].data as {
        results: unknown[];
        truncated: boolean;
        nextOffset?: number;
        error?: string;
      };
      assertEquals(data.results.length, 100);
      assertEquals(data.truncated, true);
      assertEquals(data.nextOffset, 100);
      assertEquals(data.error?.includes("not a list of results"), true);
    } finally {
      uninstall();
      await server.shutdown();
    }
  },
});

Deno.test("redmine model: projectSegment rejects dot segments", () => {
  assertEquals(projectSegment("my project"), "my%20project");
  assertEquals(projectSegment("a/b"), "a%2Fb");
  for (const bad of [".", ".."]) {
    let threw = false;
    try {
      projectSegment(bad);
    } catch {
      threw = true;
    }
    assertEquals(threw, true);
  }
});

Deno.test({
  name: "redmine model: search sends filter parameters",
  sanitizeResources: false,
  fn: async () => {
    let captured: URLSearchParams | undefined;
    const { url, server } = startMockRedmine((req) => {
      captured = new URL(req.url).searchParams;
      return Response.json(searchPage(0, 0, 0));
    });
    const uninstall = installFetchMock(TEST_HOST, url);
    try {
      const { context, getWrittenResources } = makeContext();
      await model.methods.search.execute(
        {
          query: "cdk",
          titlesOnly: true,
          allWords: false,
          openIssuesOnly: true,
          types: ["issues", "wiki_pages"],
        },
        context as unknown as Parameters<
          typeof model.methods.search.execute
        >[1],
      );
      assertEquals(captured?.get("titles_only"), "1");
      // Redmine reads any non-blank value as true; off is an empty value.
      assertEquals(captured?.get("all_words"), "");
      assertEquals(captured?.get("open_issues"), "1");
      assertEquals(captured?.get("issues"), "1");
      assertEquals(captured?.get("wiki_pages"), "1");
      assertEquals(captured?.get("projects"), null);
      const data = getWrittenResources()[0].data as {
        results: unknown[];
        truncated: boolean;
      };
      assertEquals(data.results.length, 0);
      assertEquals(data.truncated, false);
    } finally {
      uninstall();
      await server.shutdown();
    }
  },
});

Deno.test("redmine model: search rejects a limit above 5000 and an empty types list", () => {
  const args = model.methods.search.arguments;
  assertEquals(args.safeParse({ query: "x", limit: 5001 }).success, false);
  assertEquals(args.safeParse({ query: "x", types: [] }).success, false);
  assertEquals(args.safeParse({ query: "x", types: ["bogus"] }).success, false);
  assertEquals(args.safeParse({ query: "x", limit: 5000 }).success, true);
});

Deno.test("redmine model: searchDataName separates filters and resume offsets, not limit", async () => {
  const plain = await searchDataName("cdk", undefined);
  assertEquals(plain, await searchDataName("cdk", undefined, {}));
  const titles = await searchDataName("cdk", undefined, { titlesOnly: true });
  assertEquals(plain === titles, false);
  assertEquals(
    await searchDataName("cdk", undefined, { types: ["wiki_pages", "issues"] }),
    await searchDataName("cdk", undefined, { types: ["issues", "wiki_pages"] }),
  );
  assertEquals(
    plain,
    await searchDataName(
      "cdk",
      undefined,
      { limit: 500 } as unknown as Parameters<typeof searchDataName>[2],
      0,
    ),
  );
  // A resumed chunk does not replace the one before it.
  assertEquals(
    plain === await searchDataName("cdk", undefined, {}, 2100),
    false,
  );
});

// ---------------------------------------------------------------------------
// Tier 3 Method Tests
// ---------------------------------------------------------------------------

Deno.test({
  name: "redmine model: get_version fetches and writes version resource",
  sanitizeResources: false,
  fn: async () => {
    const { url, server } = startMockRedmine((_req) => {
      return Response.json({
        version: {
          id: 10,
          project: { id: 1, name: "Test" },
          name: "Sprint 1",
          description: "",
          status: "open",
          due_date: null,
          sharing: "none",
          wiki_page_title: null,
          created_on: "2026-04-01T00:00:00Z",
          updated_on: "2026-04-01T00:00:00Z",
        },
      });
    });
    const uninstall = installFetchMock(TEST_HOST, url);
    try {
      const { context, getWrittenResources } = makeContext();
      await model.methods.get_version.execute(
        { versionId: 10 },
        context as unknown as Parameters<
          typeof model.methods.get_version.execute
        >[1],
      );
      const resources = getWrittenResources();
      assertEquals(resources[0].specName, "versions");
      assertEquals(resources[0].name, "version-10");
    } finally {
      uninstall();
      await server.shutdown();
    }
  },
});

Deno.test({
  name: "redmine model: create_version sends POST and writes resource",
  sanitizeResources: false,
  fn: async () => {
    let capturedBody = "";
    const { url, server } = startMockRedmine(async (req) => {
      capturedBody = await req.text();
      return Response.json({
        version: {
          id: 99,
          project: { id: 1, name: "Test" },
          name: "New Sprint",
          description: "",
          status: "open",
          due_date: null,
          sharing: "none",
          wiki_page_title: null,
          created_on: "2026-04-30T00:00:00Z",
          updated_on: "2026-04-30T00:00:00Z",
        },
      });
    });
    const uninstall = installFetchMock(TEST_HOST, url);
    try {
      const { context, getWrittenResources } = makeContext();
      await model.methods.create_version.execute(
        { name: "New Sprint" },
        context as unknown as Parameters<
          typeof model.methods.create_version.execute
        >[1],
      );
      const body = JSON.parse(capturedBody);
      assertEquals(body.version.name, "New Sprint");
      const resources = getWrittenResources();
      assertEquals(resources[0].specName, "versions");
      assertEquals(resources[0].name, "version-99");
    } finally {
      uninstall();
      await server.shutdown();
    }
  },
});

Deno.test({
  name: "redmine model: update_version sends PUT",
  sanitizeResources: false,
  fn: async () => {
    let capturedMethod = "";
    const { url, server } = startMockRedmine((req) => {
      capturedMethod = req.method;
      return new Response(null, { status: 204 });
    });
    const uninstall = installFetchMock(TEST_HOST, url);
    try {
      const { context } = makeContext();
      const result = await model.methods.update_version.execute(
        { versionId: 10, status: "locked" },
        context as unknown as Parameters<
          typeof model.methods.update_version.execute
        >[1],
      );
      assertEquals(capturedMethod, "PUT");
      assertEquals(result.dataHandles.length, 0);
    } finally {
      uninstall();
      await server.shutdown();
    }
  },
});

Deno.test({
  name: "redmine model: delete_version sends DELETE",
  sanitizeResources: false,
  fn: async () => {
    let capturedPath = "";
    const { url, server } = startMockRedmine((req) => {
      capturedPath = new URL(req.url).pathname;
      return new Response(null, { status: 204 });
    });
    const uninstall = installFetchMock(TEST_HOST, url);
    try {
      const { context } = makeContext();
      await model.methods.delete_version.execute(
        { versionId: 10 },
        context as unknown as Parameters<
          typeof model.methods.delete_version.execute
        >[1],
      );
      assertEquals(capturedPath, "/versions/10.json");
    } finally {
      uninstall();
      await server.shutdown();
    }
  },
});

Deno.test({
  name: "redmine model: update_journal sends PUT with notes",
  sanitizeResources: false,
  fn: async () => {
    let capturedBody = "";
    const { url, server } = startMockRedmine(async (req) => {
      capturedBody = await req.text();
      return new Response(null, { status: 204 });
    });
    const uninstall = installFetchMock(TEST_HOST, url);
    try {
      const { context } = makeContext();
      const result = await model.methods.update_journal.execute(
        { journalId: 55, notes: "updated note" },
        context as unknown as Parameters<
          typeof model.methods.update_journal.execute
        >[1],
      );
      assertEquals(result.dataHandles.length, 0);
      const body = JSON.parse(capturedBody);
      assertEquals(body.journal.notes, "updated note");
    } finally {
      uninstall();
      await server.shutdown();
    }
  },
});

Deno.test({
  name:
    "redmine model: list_issue_categories fetches and writes categories resource",
  sanitizeResources: false,
  fn: async () => {
    const { url, server } = startMockRedmine((_req) => {
      return Response.json({
        issue_categories: [
          { id: 1, project: { id: 1, name: "Test" }, name: "Fires" },
        ],
      });
    });
    const uninstall = installFetchMock(TEST_HOST, url);
    try {
      const { context, getWrittenResources } = makeContext();
      await model.methods.list_issue_categories.execute(
        {},
        context as unknown as Parameters<
          typeof model.methods.list_issue_categories.execute
        >[1],
      );
      const resources = getWrittenResources();
      assertEquals(resources[0].specName, "issue_categories");
      assertEquals(resources[0].name, `issue-categories-${TEST_PROJECT}`);
      const data = resources[0].data as {
        categories: Array<{ name: string }>;
      };
      assertEquals(data.categories[0].name, "Fires");
    } finally {
      uninstall();
      await server.shutdown();
    }
  },
});

// ---------------------------------------------------------------------------
// Cross-Project Guard Tests
// ---------------------------------------------------------------------------

Deno.test("redmine model: list_users throws without project", async () => {
  const { context } = makeNoProjectContext();
  await assertRejects(
    () =>
      model.methods.list_users.execute(
        {},
        context as unknown as Parameters<
          typeof model.methods.list_users.execute
        >[1],
      ),
    Error,
    "list_users requires a project identifier",
  );
});

Deno.test("redmine model: create_issue throws without project", async () => {
  const { context } = makeNoProjectContext();
  await assertRejects(
    () =>
      model.methods.create_issue.execute(
        { subject: "test" },
        context as unknown as Parameters<
          typeof model.methods.create_issue.execute
        >[1],
      ),
    Error,
    "create_issue requires a project identifier",
  );
});

Deno.test("redmine model: list_versions throws without project", async () => {
  const { context } = makeNoProjectContext();
  await assertRejects(
    () =>
      model.methods.list_versions.execute(
        {},
        context as unknown as Parameters<
          typeof model.methods.list_versions.execute
        >[1],
      ),
    Error,
    "list_versions requires a project identifier",
  );
});

Deno.test("redmine model: create_version throws without project", async () => {
  const { context } = makeNoProjectContext();
  await assertRejects(
    () =>
      model.methods.create_version.execute(
        { name: "v1" },
        context as unknown as Parameters<
          typeof model.methods.create_version.execute
        >[1],
      ),
    Error,
    "create_version requires a project identifier",
  );
});

Deno.test("redmine model: list_issue_categories throws without project", async () => {
  const { context } = makeNoProjectContext();
  await assertRejects(
    () =>
      model.methods.list_issue_categories.execute(
        {},
        context as unknown as Parameters<
          typeof model.methods.list_issue_categories.execute
        >[1],
      ),
    Error,
    "list_issue_categories requires a project identifier",
  );
});

Deno.test("redmine model: upload_file names the path and issue when the file can't be read", async () => {
  const { context } = makeContext();
  await assertRejects(
    () =>
      model.methods.upload_file.execute(
        { issueId: 100, filePath: "/nonexistent/path/does-not-exist.txt" },
        context as unknown as Parameters<
          typeof model.methods.upload_file.execute
        >[1],
      ),
    Error,
    "/nonexistent/path/does-not-exist.txt",
  );
});

// ---------------------------------------------------------------------------
// Attachment Tests
// ---------------------------------------------------------------------------

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);

function attachmentServer(seen: string[]) {
  return startMockRedmine((req) => {
    const u = new URL(req.url);
    seen.push(
      `${u.pathname}${u.search}|${req.headers.get("X-Redmine-Username") ?? ""}`,
    );
    if (u.pathname === "/issues/42.json") {
      return Response.json({
        issue: {
          id: 42,
          attachments: [
            {
              id: 7,
              filename: "screen.png",
              filesize: PNG_BYTES.length,
              content_type: "image/png",
              description: "",
              author: { id: 3, name: "Tester" },
              created_on: "2026-10-19T06:23:17Z",
            },
            {
              id: 8,
              filename: "big.pdf",
              filesize: 5_000_000,
              content_type: "application/pdf",
              created_on: "2026-10-19T07:00:00Z",
            },
            {
              id: 9,
              filename: "notes",
              filesize: 3,
              content_type: null,
              created_on: "2026-10-19T08:00:00Z",
            },
          ],
        },
      });
    }
    if (u.pathname === "/attachments/download/7") {
      return new Response(PNG_BYTES, {
        headers: { "Content-Type": "image/png" },
      });
    }
    if (u.pathname === "/attachments/download/9") {
      return new Response("abc");
    }
    return new Response("Not found", { status: 404 });
  });
}

function makeUsernameContext() {
  return createModelTestContext({
    globalArgs: {
      host: TEST_HOST,
      apiKey: TEST_API_KEY,
      username: "user@example.com",
    },
    definition: { id: "test-id", name: "test-redmine", version: 1, tags: {} },
  });
}

Deno.test({
  name:
    "redmine model: list_attachments maps attachments and sends the username header",
  sanitizeResources: false,
  fn: async () => {
    const seen: string[] = [];
    const { url, server } = attachmentServer(seen);
    const uninstall = installFetchMock(TEST_HOST, url);
    try {
      const { context, getWrittenResources } = makeUsernameContext();
      await model.methods.list_attachments.execute(
        { issueId: 42 },
        context as unknown as Parameters<
          typeof model.methods.list_attachments.execute
        >[1],
      );
      const [written] = getWrittenResources();
      assertEquals(written.specName, "attachments");
      assertEquals(written.name, "attachments-42");
      const data = written.data as {
        attachments: Array<
          {
            id: number;
            contentType: string;
            dataName: string;
            status: string;
            author: unknown;
          }
        >;
      };
      assertEquals(data.attachments.map((a) => a.id), [7, 8, 9]);
      assertEquals(
        data.attachments.map((a) => a.dataName as string | null),
        [null, null, null],
      );
      assertEquals(data.attachments[2].contentType, "application/octet-stream");
      assertEquals(data.attachments[1].author, null);
      assertEquals(data.attachments.every((a) => a.status === "listed"), true);
      assertEquals(seen, [
        "/issues/42.json?include=attachments|user@example.com",
      ]);
    } finally {
      uninstall();
      await server.shutdown();
    }
  },
});

Deno.test({
  name: "redmine model: download_attachments stores files and skips large ones",
  sanitizeResources: false,
  fn: async () => {
    const seen: string[] = [];
    const { url, server } = attachmentServer(seen);
    const uninstall = installFetchMock(TEST_HOST, url);
    try {
      const { context, getWrittenResources, getWrittenFiles } =
        makeUsernameContext();
      const result = await model.methods.download_attachments.execute(
        { issueId: 42, maxBytes: 1_000_000 },
        context as unknown as Parameters<
          typeof model.methods.download_attachments.execute
        >[1],
      );
      const files = getWrittenFiles();
      assertEquals(files.map((f) => [f.specName, f.name]), [
        ["attachment", "attachment-42-7"],
        ["attachment", "attachment-42-9"],
      ]);
      assertEquals([...(files[0].content as Uint8Array)], [...PNG_BYTES]);
      const data = getWrittenResources()[0].data as {
        attachments: Array<{ id: number; status: string }>;
      };
      assertEquals(data.attachments.map((a) => [a.id, a.status]), [
        [7, "downloaded"],
        [8, "skipped-too-large"],
        [9, "downloaded"],
      ]);
      assertEquals(result.dataHandles.length, 3);
      assertEquals(
        seen.includes("/attachments/download/8|user@example.com"),
        false,
      );
      assertEquals(
        seen.includes("/attachments/download/7|user@example.com"),
        true,
      );
    } finally {
      uninstall();
      await server.shutdown();
    }
  },
});

Deno.test({
  name:
    "redmine model: download_attachments filters by content type and rejects unknown IDs",
  sanitizeResources: false,
  fn: async () => {
    const { url, server } = attachmentServer([]);
    const uninstall = installFetchMock(TEST_HOST, url);
    try {
      const { context, getWrittenFiles } = makeContext();
      const ctx = context as unknown as Parameters<
        typeof model.methods.download_attachments.execute
      >[1];
      await model.methods.download_attachments.execute(
        { issueId: 42, contentTypePrefix: "image/" },
        ctx,
      );
      assertEquals(getWrittenFiles().map((f) => f.name), ["attachment-42-7"]);
      await assertRejects(
        () =>
          model.methods.download_attachments.execute(
            { issueId: 42, attachmentIds: [7, 99] },
            ctx,
          ),
        Error,
        "Attachment(s) 99 are not on this issue",
      );
    } finally {
      uninstall();
      await server.shutdown();
    }
  },
});

Deno.test({
  name:
    "redmine model: download_attachments skips a body larger than its recorded filesize",
  sanitizeResources: false,
  fn: async () => {
    const { url, server } = startMockRedmine((req) => {
      const u = new URL(req.url);
      if (u.pathname === "/issues/5.json") {
        return Response.json({
          issue: {
            id: 5,
            attachments: [{
              id: 1,
              filename: "liar.bin",
              filesize: 2,
              content_type: "application/octet-stream",
              created_on: "2026-10-19T06:23:17Z",
            }],
          },
        });
      }
      if (u.pathname === "/attachments/download/1") {
        return new Response(new Uint8Array(50));
      }
      return new Response("Not found", { status: 404 });
    });
    const uninstall = installFetchMock(TEST_HOST, url);
    try {
      const { context, getWrittenFiles, getWrittenResources } = makeContext();
      await model.methods.download_attachments.execute(
        { issueId: 5, maxBytes: 10 },
        context as unknown as Parameters<
          typeof model.methods.download_attachments.execute
        >[1],
      );
      assertEquals(getWrittenFiles().length, 0);
      const data = getWrittenResources()[0].data as {
        attachments: Array<{ id: number; status: string }>;
      };
      assertEquals(data.attachments.map((a) => [a.id, a.status]), [
        [1, "skipped-too-large"],
      ]);
    } finally {
      uninstall();
      await server.shutdown();
    }
  },
});

function rawAttachment(
  id: number,
  filename: string,
  contentType: string | null,
  filesize = 3,
) {
  return {
    id,
    filename,
    filesize,
    content_type: contentType,
    created_on: "2026-10-19T06:23:17Z",
  };
}

type DownloadCtx = Parameters<
  typeof model.methods.download_attachments.execute
>[1];

Deno.test({
  name:
    "redmine model: download_attachments records a failed download, keeps the others, then fails",
  sanitizeResources: false,
  fn: async () => {
    const { url, server } = startMockRedmine((req) => {
      const u = new URL(req.url);
      if (u.pathname === "/issues/5.json") {
        return Response.json({
          issue: {
            id: 5,
            attachments: [
              rawAttachment(3, "gone.png", "image/png"),
              rawAttachment(4, "ok.png", "image/png"),
            ],
          },
        });
      }
      if (u.pathname === "/attachments/download/4") {
        return new Response("png");
      }
      return new Response("Not found", { status: 404 });
    });
    const uninstall = installFetchMock(TEST_HOST, url);
    try {
      const { context, getWrittenResources, getWrittenFiles } = makeContext();
      await assertRejects(
        () =>
          model.methods.download_attachments.execute(
            { issueId: 5 },
            context as unknown as DownloadCtx,
          ),
        Error,
        "Failed to download 1 attachment(s) of issue 5: 3 (gone.png): Redmine API GET /attachments/download/3 failed (404)",
      );
      assertEquals(getWrittenFiles().map((f) => f.name), ["attachment-5-4"]);
      const data = getWrittenResources()[0].data as {
        attachments: Array<
          { id: number; status: string; error: string | null }
        >;
      };
      assertEquals(data.attachments.map((a) => [a.id, a.status]), [
        [3, "failed"],
        [4, "downloaded"],
      ]);
      assertEquals(
        data.attachments[0].error,
        "Redmine API GET /attachments/download/3 failed (404)",
      );
      assertEquals(data.attachments[1].error, null);
    } finally {
      uninstall();
      await server.shutdown();
    }
  },
});

Deno.test({
  name:
    "redmine model: a filtered download_attachments run keeps every attachment in the resource",
  sanitizeResources: false,
  fn: async () => {
    const seen: string[] = [];
    const { url, server } = attachmentServer(seen);
    const uninstall = installFetchMock(TEST_HOST, url);
    try {
      const { context, getWrittenResources } = makeContext();
      await model.methods.download_attachments.execute(
        { issueId: 42, contentTypePrefix: "IMAGE/" },
        context as unknown as DownloadCtx,
      );
      const data = getWrittenResources()[0].data as {
        attachments: Array<
          { id: number; status: string; dataName: string | null }
        >;
        filter: unknown;
      };
      assertEquals(
        data.attachments.map((a) => [a.id, a.status, a.dataName]),
        [
          [7, "downloaded", "attachment-42-7"],
          [8, "not-selected", null],
          [9, "not-selected", null],
        ],
      );
      assertEquals(data.filter, {
        attachmentIds: null,
        contentTypePrefix: "IMAGE/",
        maxBytes: 20_971_520,
      });
      assertEquals(
        model.resources.attachments.schema.safeParse(data).success,
        true,
      );
    } finally {
      uninstall();
      await server.shutdown();
    }
  },
});

Deno.test({
  name:
    "redmine model: download_attachments stores the file with the attachment's content type",
  sanitizeResources: false,
  fn: async () => {
    const { url, server } = attachmentServer([]);
    const uninstall = installFetchMock(TEST_HOST, url);
    try {
      const { context } = makeContext();
      const overrides: Array<[string, string, unknown]> = [];
      const original = context.createFileWriter;
      const spying = {
        ...context,
        createFileWriter: (spec: string, name: string, o?: unknown) => {
          overrides.push([spec, name, o]);
          return original(spec, name);
        },
      };
      await model.methods.download_attachments.execute(
        { issueId: 42, attachmentIds: [7, 9] },
        spying as unknown as DownloadCtx,
      );
      assertEquals(overrides, [
        ["attachment", "attachment-42-7", { contentType: "image/png" }],
        [
          "attachment",
          "attachment-42-9",
          { contentType: "application/octet-stream" },
        ],
      ]);
    } finally {
      uninstall();
      await server.shutdown();
    }
  },
});

Deno.test({
  name:
    "redmine model: download_attachments skips a chunked body that passes maxBytes",
  sanitizeResources: false,
  fn: async () => {
    const { url, server } = startMockRedmine((req) => {
      const u = new URL(req.url);
      if (u.pathname === "/issues/5.json") {
        return Response.json({
          issue: { id: 5, attachments: [rawAttachment(1, "a.bin", null, 2)] },
        });
      }
      // No Content-Length: an endless stream of 4-byte chunks.
      return new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            controller.enqueue(new Uint8Array(4));
          },
        }),
      );
    });
    const uninstall = installFetchMock(TEST_HOST, url);
    try {
      const { context, getWrittenFiles, getWrittenResources } = makeContext();
      await model.methods.download_attachments.execute(
        { issueId: 5, maxBytes: 10 },
        context as unknown as DownloadCtx,
      );
      assertEquals(getWrittenFiles().length, 0);
      const data = getWrittenResources()[0].data as {
        attachments: Array<{ status: string }>;
      };
      assertEquals(data.attachments[0].status, "skipped-too-large");
    } finally {
      uninstall();
      await server.shutdown();
    }
  },
});

Deno.test({
  name:
    "redmine model: download_attachments fails an attachment served as an HTML page",
  sanitizeResources: false,
  fn: async () => {
    const { url, server } = startMockRedmine((req) => {
      const u = new URL(req.url);
      if (u.pathname === "/issues/5.json") {
        return Response.json({
          issue: {
            id: 5,
            attachments: [rawAttachment(2, "shot.png", "image/png")],
          },
        });
      }
      return new Response("<html>login</html>", {
        headers: { "Content-Type": "text/html; charset=utf-8" },
      });
    });
    const uninstall = installFetchMock(TEST_HOST, url);
    try {
      const { context, getWrittenFiles, getWrittenResources } = makeContext();
      await assertRejects(
        () =>
          model.methods.download_attachments.execute(
            { issueId: 5 },
            context as unknown as DownloadCtx,
          ),
        Error,
        "server returned text/html instead of image/png",
      );
      assertEquals(getWrittenFiles().length, 0);
      const data = getWrittenResources()[0].data as {
        attachments: Array<{ status: string }>;
      };
      assertEquals(data.attachments[0].status, "failed");
    } finally {
      uninstall();
      await server.shutdown();
    }
  },
});

Deno.test({
  name:
    "redmine model: list_attachments rejects an attachment id that is not a positive integer",
  sanitizeResources: false,
  fn: async () => {
    const { url, server } = startMockRedmine(() =>
      Response.json({
        issue: { id: 5, attachments: [rawAttachment(-1, "x", null)] },
      })
    );
    const uninstall = installFetchMock(TEST_HOST, url);
    try {
      const { context, getWrittenResources } = makeContext();
      await assertRejects(
        () =>
          model.methods.list_attachments.execute(
            { issueId: 5 },
            context as unknown as Parameters<
              typeof model.methods.list_attachments.execute
            >[1],
          ),
        Error,
        "invalid attachment id -1 on issue 5",
      );
      assertEquals(getWrittenResources().length, 0);
    } finally {
      uninstall();
      await server.shutdown();
    }
  },
});

Deno.test("redmine model: attachment argument schemas reject bad input", () => {
  const download = model.methods.download_attachments.arguments;
  const list = model.methods.list_attachments.arguments;
  assertEquals(download.safeParse({ issueId: 1 }).success, true);
  assertEquals(
    download.parse({ issueId: 1 }).maxBytes,
    20_971_520,
  );
  for (
    const bad of [
      { issueId: 1, attachmentIds: [] },
      {
        issueId: 1,
        attachmentIds: Array.from({ length: 101 }, (_, i) => i + 1),
      },
      { issueId: 1, attachmentIds: [1.5] },
      { issueId: 1, maxBytes: 524_288_001 },
      { issueId: 1, maxBytes: 0 },
      { issueId: 1, contentTypePrefix: "" },
      { issueId: 1.5 },
      { issueId: -1 },
    ]
  ) {
    assertEquals(download.safeParse(bad).success, false, JSON.stringify(bad));
  }
  assertEquals(list.safeParse({ issueId: 0 }).success, false);
  assertExists(model.files.attachment);
  assertEquals(model.files.attachment.contentType, "application/octet-stream");
});

Deno.test("redmine model: servedHtmlInsteadOf allows HTML attachments only", () => {
  const png = { filename: "shot.png", contentType: "image/png" };
  const htmlUnknown = {
    filename: "report.HTML",
    contentType: "application/octet-stream",
  };
  const htmlKnown = { filename: "page", contentType: "text/html" };
  assertEquals(servedHtmlInsteadOf(png, "text/html; charset=utf-8"), true);
  assertEquals(servedHtmlInsteadOf(png, "image/png"), false);
  assertEquals(servedHtmlInsteadOf(png, null), false);
  assertEquals(servedHtmlInsteadOf(htmlUnknown, "text/html"), false);
  assertEquals(servedHtmlInsteadOf(htmlKnown, "TEXT/HTML"), false);
});

Deno.test({
  name:
    "redmine model: download_attachments stores an .html attachment recorded without a type",
  sanitizeResources: false,
  fn: async () => {
    const { url, server } = startMockRedmine((req) => {
      const u = new URL(req.url);
      if (u.pathname === "/issues/5.json") {
        return Response.json({
          issue: {
            id: 5,
            attachments: [rawAttachment(6, "report.html", null, 13)],
          },
        });
      }
      return new Response("<html></html>", {
        headers: { "Content-Type": "text/html" },
      });
    });
    const uninstall = installFetchMock(TEST_HOST, url);
    try {
      const { context, getWrittenFiles } = makeContext();
      await model.methods.download_attachments.execute(
        { issueId: 5 },
        context as unknown as DownloadCtx,
      );
      assertEquals(getWrittenFiles().map((f) => f.name), ["attachment-5-6"]);
    } finally {
      uninstall();
      await server.shutdown();
    }
  },
});

Deno.test({
  name:
    "redmine model: download_attachments records a file that cannot be stored as failed",
  sanitizeResources: false,
  fn: async () => {
    const { url, server } = attachmentServer([]);
    const uninstall = installFetchMock(TEST_HOST, url);
    try {
      const { context, getWrittenResources } = makeContext();
      const original = context.createFileWriter;
      const failing = {
        ...context,
        createFileWriter: (spec: string, name: string) => {
          const writer = original(spec, name);
          if (name !== "attachment-42-9") return writer;
          return {
            ...writer,
            writeAll: () => Promise.reject(new Error("disk full")),
          };
        },
      };
      await assertRejects(
        () =>
          model.methods.download_attachments.execute(
            { issueId: 42, attachmentIds: [7, 9] },
            failing as unknown as DownloadCtx,
          ),
        Error,
        "9 (notes): storing the file failed: disk full",
      );
      const data = getWrittenResources()[0].data as {
        attachments: Array<
          { id: number; status: string; dataName: string | null }
        >;
      };
      assertEquals(
        data.attachments.map((a) => [a.id, a.status, a.dataName]),
        [
          [7, "downloaded", "attachment-42-7"],
          [8, "not-selected", null],
          [9, "failed", null],
        ],
      );
    } finally {
      uninstall();
      await server.shutdown();
    }
  },
});

Deno.test("redmine model: searchDataName keeps distinct queries and scopes apart", async () => {
  const names = await Promise.all([
    searchDataName("foo bar", undefined),
    searchDataName("foo-bar", undefined),
    searchDataName("foo_bar", undefined),
    searchDataName("foo bar", "web"),
  ]);
  assertEquals(new Set(names).size, 4);
  assertEquals(names[0].startsWith("search-foo_bar-"), true);
  assertEquals(names[0], await searchDataName("foo bar", undefined));
  const long = await searchDataName("x".repeat(500), undefined);
  assertEquals(long.length, "search-".length + 40 + 1 + 8);
});

Deno.test({
  name: "redmine model: list_time_entries names data by every filter",
  sanitizeResources: false,
  fn: async () => {
    const { url, server } = startMockRedmine(() =>
      Response.json({ time_entries: [], total_count: 0 })
    );
    const uninstall = installFetchMock(TEST_HOST, url);
    try {
      const { context, getWrittenResources } = makeContext();
      const ctx = context as unknown as Parameters<
        typeof model.methods.list_time_entries.execute
      >[1];
      await model.methods.list_time_entries.execute({}, ctx);
      await model.methods.list_time_entries.execute({ project: "5" }, ctx);
      await model.methods.list_time_entries.execute({ issueId: 5 }, ctx);
      await model.methods.list_time_entries.execute(
        { project: "web", userId: 3, from: "2026-01-01", to: "2026-02-01" },
        ctx,
      );
      assertEquals(getWrittenResources().map((r) => r.name), [
        "time-entries-all",
        "time-entries-p:5",
        "time-entries-i:5",
        "time-entries-p:web-u:3-from:2026-01-01-to:2026-02-01",
      ]);
    } finally {
      uninstall();
      await server.shutdown();
    }
  },
});

async function withUploadFile(fn: (path: string) => Promise<void>) {
  const path = await Deno.makeTempFile({ suffix: ".txt" });
  try {
    await Deno.writeTextFile(path, "hello");
    await fn(path);
  } finally {
    await Deno.remove(path);
  }
}

type UploadCtx = Parameters<typeof model.methods.upload_file.execute>[1];

Deno.test({
  name:
    "redmine model: upload_file rejects a cross-origin redirect without sending the key",
  sanitizeResources: false,
  fn: async () => {
    const seenOther: string[] = [];
    const otherWrapped = Deno.serve({ port: 0, onListen() {} }, (req) => {
      seenOther.push(req.headers.get("X-Redmine-API-Key") ?? "");
      return Response.json({ upload: { id: 1, token: "t" } });
    });
    const { url, server } = startMockRedmine(() =>
      new Response(null, {
        status: 307,
        headers: {
          Location: `http://localhost:${otherWrapped.addr.port}/uploads.json`,
        },
      })
    );
    const uninstall = installFetchMock(TEST_HOST, url);
    try {
      await withUploadFile(async (path) => {
        const { context } = makeContext();
        await assertRejects(
          () =>
            model.methods.upload_file.execute(
              { issueId: 1, filePath: path },
              context as unknown as UploadCtx,
            ),
          Error,
          "redirected from",
        );
      });
      assertEquals(seenOther, []);
    } finally {
      uninstall();
      await server.shutdown();
      await otherWrapped.shutdown();
    }
  },
});

Deno.test({
  name:
    "redmine model: upload_file does not retry the upload after a 502 but retries a 429",
  sanitizeResources: false,
  fn: async () => {
    let status = 502;
    let uploads = 0;
    const { url, server } = startMockRedmine((req) => {
      const u = new URL(req.url);
      if (u.pathname === "/uploads.json") {
        uploads++;
        if (uploads === 1) {
          return new Response(null, {
            status,
            headers: { "Retry-After": "0" },
          });
        }
        return Response.json({ upload: { id: 1, token: "tok" } });
      }
      return new Response(null, { status: 204 });
    });
    const uninstall = installFetchMock(TEST_HOST, url);
    try {
      await withUploadFile(async (path) => {
        const { context } = makeContext();
        const ctx = context as unknown as UploadCtx;
        await assertRejects(
          () =>
            model.methods.upload_file.execute(
              { issueId: 1, filePath: path },
              ctx,
            ),
          Error,
          "(502)",
        );
        assertEquals(uploads, 1);

        uploads = 0;
        status = 429;
        await model.methods.upload_file.execute(
          { issueId: 1, filePath: path },
          ctx,
        );
        assertEquals(uploads, 2);
      });
    } finally {
      uninstall();
      await server.shutdown();
    }
  },
});

Deno.test("redmine model: list_time_entries rejects dates that are not YYYY-MM-DD", () => {
  const schema = model.methods.list_time_entries.arguments;
  assertEquals(schema.safeParse({ from: "2026-01-01" }).success, true);
  for (
    const bad of [
      { from: "01/01/2026" },
      { to: "2026-01-01-to:2026-02-01" },
      { from: "yesterday" },
      { from: "2026-02-31" },
      { to: "2026-13-01" },
    ]
  ) {
    assertEquals(schema.safeParse(bad).success, false, JSON.stringify(bad));
  }
});

Deno.test({
  name: "redmine model: upload_file gives the upload a 10-minute deadline",
  sanitizeResources: false,
  fn: async () => {
    assertEquals(UPLOAD_TIMEOUT_MS, 600_000);
    const { url, server } = startMockRedmine((req) =>
      new URL(req.url).pathname === "/uploads.json"
        ? Response.json({ upload: { id: 1, token: "tok" } })
        : new Response(null, { status: 204 })
    );
    const uninstall = installFetchMock(TEST_HOST, url);
    const timeouts: number[] = [];
    const originalTimeout = AbortSignal.timeout;
    AbortSignal.timeout = (ms: number) => {
      timeouts.push(ms);
      return originalTimeout.call(AbortSignal, ms);
    };
    try {
      await withUploadFile(async (path) => {
        const { context } = makeContext();
        await model.methods.upload_file.execute(
          { issueId: 1, filePath: path },
          context as unknown as UploadCtx,
        );
      });
      // The upload POST, then the attach PUT with the JSON default.
      assertEquals(timeouts, [UPLOAD_TIMEOUT_MS, 120_000]);
    } finally {
      AbortSignal.timeout = originalTimeout;
      uninstall();
      await server.shutdown();
    }
  },
});

Deno.test("redmine model: isIsoDate accepts only real calendar dates", () => {
  assertEquals(isIsoDate("2026-02-28"), true);
  assertEquals(isIsoDate("2028-02-29"), true);
  assertEquals(isIsoDate("2026-02-29"), false);
  assertEquals(isIsoDate("2026-00-10"), false);
  assertEquals(isIsoDate("2026-1-01"), false);
});
