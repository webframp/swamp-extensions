// GitLab Project Operations Model - Tests
// SPDX-License-Identifier: Apache-2.0
// deno-lint-ignore-file no-explicit-any

import {
  assertEquals,
  assertExists,
  assertRejects,
} from "jsr:@std/assert@1.0.19";
import { createModelTestContext } from "@swamp-club/swamp-testing";
import {
  _internal,
  GITLAB_REQUEST_TIMEOUT_MS,
  GitLabTimeoutError,
  JOB_TRACE_TIMEOUT_MS,
  model,
} from "./projects.ts";

// =============================================================================
// Fetch Mock
// =============================================================================

function mockFetch(
  routes: Record<
    string,
    { status: number; body: unknown; headers?: Record<string, string> }
  >,
): () => void {
  const original = globalThis.fetch;
  globalThis.fetch = (input: string | URL | Request, _init?: RequestInit) => {
    const url = typeof input === "string"
      ? input
      : input instanceof URL
      ? input.toString()
      : (input as Request).url;
    const method = _init?.method ?? "GET";
    const parsed = new URL(url);
    const key = `${method} ${parsed.pathname}${parsed.search}`;
    const route = routes[key];
    if (!route) {
      return Promise.resolve(
        new Response(`Not found: ${key}`, { status: 404 }),
      );
    }
    const headers = new Headers(route.headers ?? {});
    headers.set("content-type", "application/json");
    return Promise.resolve(
      new Response(JSON.stringify(route.body), {
        status: route.status,
        headers,
      }),
    );
  };
  return () => {
    globalThis.fetch = original;
  };
}

const TEST_GLOBAL_ARGS = { host: "git.example.org", token: "test-token" };

// =============================================================================
// Export Structure Tests
// =============================================================================

Deno.test("model exports required fields", () => {
  assertEquals(model.type, "@webframp/gitlab");
  assertExists(model.version);
  assertExists(model.globalArguments);
  assertExists(model.resources);
  assertExists(model.methods);
});

Deno.test("model has all expected methods", () => {
  const methodNames = Object.keys(model.methods);
  assertEquals(methodNames.sort(), [
    "add_issue_note",
    "add_mr_note",
    "cancel_pipeline",
    "check_mr_merge_endpoint",
    "commit_file",
    "convert_work_item_type",
    "create_branch",
    "create_issue",
    "create_issue_link",
    "create_label",
    "create_merge_request",
    "create_pipeline_schedule",
    "create_snippet",
    "delete_issue_link",
    "delete_issue_note",
    "delete_mr_note",
    "delete_snippet",
    "get_commit",
    "get_file",
    "get_issue",
    "get_job_log",
    "get_merge_request",
    "get_pipeline_by_iid",
    "get_pipeline_jobs",
    "get_project_info",
    "get_snippet",
    "list_branches",
    "list_commits",
    "list_issue_discussions",
    "list_issue_links",
    "list_issue_notes",
    "list_issues",
    "list_labels",
    "list_members",
    "list_merge_requests",
    "list_mr_discussions",
    "list_mr_notes",
    "list_my_merge_requests",
    "list_pipeline_bridges",
    "list_pipelines",
    "list_projects",
    "list_releases",
    "list_repository_tree",
    "list_snippets",
    "list_todos",
    "mark_todo_done",
    "mark_todos_done",
    "merge",
    "play_pipeline_schedule",
    "rebase_merge_request",
    "remove_mr_reviewers",
    "remove_work_item_parent",
    "resolve_mr_discussion",
    "retry_job",
    "retry_pipeline",
    "search",
    "set_issue_assignees",
    "set_mr_assignees",
    "set_mr_reviewers",
    "unassign_from_issues",
    "unassign_from_mrs",
    "update_issue",
    "update_issue_note",
    "update_merge_request",
    "update_mr_note",
    "update_project_visibility",
    "update_snippet",
  ]);
});

Deno.test("model has all expected resources", () => {
  const resourceNames = Object.keys(model.resources);
  assertEquals(resourceNames.sort(), [
    "branchCreateResult",
    "branches",
    "bulkTodoResult",
    "commitDetail",
    "commitFileResult",
    "commits",
    "dashboard",
    "discussionResolution",
    "discussions",
    "fileContent",
    "issueAssignees",
    "issueDetail",
    "issueDiscussions",
    "issueLink",
    "issueLinkDeleted",
    "issueLinks",
    "issueUnassignResult",
    "issues",
    "jobLog",
    "labels",
    "members",
    "mergeRequests",
    "mergeStatus",
    "mrAssignees",
    "mrMergeEndpointCheck",
    "mrReviewers",
    "noteDeleted",
    "notes",
    "pipelineBridges",
    "pipelineByIid",
    "pipelineCancel",
    "pipelineJobs",
    "pipelineSchedule",
    "pipelineSchedulePlayResult",
    "pipelines",
    "projectInfo",
    "projectVisibility",
    "projects",
    "rebaseResult",
    "releases",
    "repositoryTree",
    "retryResult",
    "reviewerRemovalResult",
    "searchResults",
    "snippetDeleted",
    "snippetDetail",
    "snippetList",
    "todoList",
    "unassignResult",
    "workItemParent",
    "workItemType",
  ]);
});

// =============================================================================
// Argument Schema Tests
// =============================================================================

Deno.test("globalArguments requires host and token", () => {
  const missing = model.globalArguments.safeParse({});
  assertEquals(missing.success, false);

  const valid = model.globalArguments.safeParse(TEST_GLOBAL_ARGS);
  assertEquals(valid.success, true);
});

Deno.test("globalArguments rejects empty host", () => {
  const result = model.globalArguments.safeParse({ host: "", token: "t" });
  assertEquals(result.success, false);
});

// =============================================================================
// Upgrade Chain Tests
// =============================================================================

function upgradeTo(toVersion: string) {
  const entry = (model.upgrades as Array<
    {
      toVersion: string;
      upgradeAttributes: (
        old: Record<string, unknown>,
      ) => Record<string, unknown>;
    }
  >).find((u) => u.toVersion === toVersion);
  assertExists(entry, `upgrade entry ${toVersion} exists`);
  return entry;
}

Deno.test("upgrade chain tail matches model version", () => {
  const upgrades = model.upgrades as Array<{ toVersion: string }>;
  assertEquals(upgrades[upgrades.length - 1].toVersion, model.version);
});

Deno.test("upgrade chain is ordered chronologically by toVersion", () => {
  const versions = (model.upgrades as Array<{ toVersion: string }>).map((u) =>
    u.toVersion
  );
  const sorted = [...versions].sort();
  assertEquals(versions, sorted);
});

Deno.test("2026.07.30.1 upgrade does not touch globalArguments", () => {
  // Regression: this upgrade previously injected sourceBranch/targetBranch/
  // webUrl into globalArguments, which are not valid global args (only host
  // and token are). A resource schema change must be a no-op on global args.
  const before = { host: "git.example.org", token: "t" };
  const after = upgradeTo("2026.07.30.1").upgradeAttributes({ ...before });
  assertEquals(after, before);
});

Deno.test("2026.09.02.1 upgrade strips stray globalArguments keys", () => {
  // Cleans up instances already poisoned by the old 2026.07.30.1 migration.
  const poisoned = {
    host: "git.example.org",
    token: "t",
    sourceBranch: null,
    targetBranch: null,
    webUrl: null,
  };
  const after = upgradeTo("2026.09.02.1").upgradeAttributes(poisoned);
  assertEquals(after, { host: "git.example.org", token: "t" });
});

Deno.test("2026.09.02.1 upgrade is a no-op on clean globalArguments", () => {
  const clean = { host: "git.example.org", token: "t" };
  const after = upgradeTo("2026.09.02.1").upgradeAttributes({ ...clean });
  assertEquals(after, clean);
});

Deno.test("upgraded globalArguments pass schema validation", () => {
  // End-to-end: a poisoned instance, once upgraded, must validate.
  const poisoned = {
    host: "git.example.org",
    token: "t",
    sourceBranch: null,
    targetBranch: null,
    webUrl: null,
  };
  const cleaned = upgradeTo("2026.09.02.1").upgradeAttributes(poisoned);
  assertEquals(model.globalArguments.safeParse(cleaned).success, true);
});

Deno.test("project argument rejects empty string", () => {
  const result = model.methods.list_issues.arguments.safeParse({
    project: "",
  });
  assertEquals(result.success, false);
});

Deno.test("list_merge_requests state defaults to opened", () => {
  const valid = model.methods.list_merge_requests.arguments.safeParse({
    project: "g/p",
  });
  assertEquals(valid.success, true);
  if (valid.success) assertEquals(valid.data.state, "opened");
});

Deno.test("list_issues accepts all state values", () => {
  for (const state of ["opened", "closed", "all"]) {
    const r = model.methods.list_issues.arguments.safeParse({
      project: "g/p",
      state,
    });
    assertEquals(r.success, true, `state '${state}' should be valid`);
  }
});

// =============================================================================
// Execute Tests (with mocked fetch)
// =============================================================================

Deno.test("list_projects writes projects resource via GraphQL", async () => {
  const restore = mockGraphqlFetch({
    data: {
      projects: {
        nodes: [{
          name: "TestProject",
          fullPath: "group/test-project",
          description: "A test",
          visibility: "internal",
          starCount: 3,
          forksCount: 1,
          lastActivityAt: "2026-04-13T00:00:00Z",
          archived: false,
          topics: [],
          repository: { rootRef: "main" },
        }],
        pageInfo: { hasNextPage: false },
      },
    },
  });
  try {
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await model.methods.list_projects.execute({} as any, context as any);
    const resources = getWrittenResources();
    assertEquals(resources.length, 1);
    assertEquals(resources[0].specName, "projects");
    assertEquals(resources[0].name, "all");
    const data = resources[0].data as any;
    assertEquals(data.count, 1);
    assertEquals(data.truncated, false);
    assertEquals(data.projects[0].name, "TestProject");
    assertEquals(data.projects[0].defaultBranch, "main");
  } finally {
    restore();
  }
});

Deno.test("list_projects sets truncated=true when hasNextPage", async () => {
  const restore = mockGraphqlFetch({
    data: {
      projects: {
        nodes: [{
          name: "P",
          fullPath: "g/p",
          visibility: "private",
          starCount: 0,
          forksCount: 0,
          lastActivityAt: "",
          archived: false,
          topics: [],
          repository: { rootRef: "main" },
        }],
        pageInfo: { hasNextPage: true },
      },
    },
  });
  try {
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await model.methods.list_projects.execute({} as any, context as any);
    const data = getWrittenResources()[0].data as any;
    assertEquals(data.truncated, true);
  } finally {
    restore();
  }
});

Deno.test("get_project_info writes projectInfo resource via GraphQL", async () => {
  const restore = mockGraphqlFetch({
    data: {
      project: {
        name: "MyRepo",
        fullPath: "org/myrepo",
        description: "Desc",
        visibility: "private",
        starCount: 1,
        forksCount: 0,
        openIssuesCount: 5,
        archived: false,
        topics: ["go"],
        webUrl: "https://git.example.org/org/myrepo",
        createdAt: "2025-01-01T00:00:00Z",
        lastActivityAt: "2026-04-01T00:00:00Z",
        repository: { rootRef: "main" },
      },
    },
  });
  try {
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await model.methods.get_project_info.execute(
      { project: "org/myrepo" },
      context as any,
    );
    const resources = getWrittenResources();
    assertEquals(resources[0].specName, "projectInfo");
    assertEquals(resources[0].name, "org~myrepo");
    const data = resources[0].data as any;
    assertEquals(data.name, "MyRepo");
    assertEquals(data.webUrl, "https://git.example.org/org/myrepo");
    assertEquals(data.defaultBranch, "main");
  } finally {
    restore();
  }
});

Deno.test("get_project_info throws when project not found", async () => {
  const restore = mockGraphqlFetch({ data: { project: null } });
  try {
    const { context } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await assertRejects(
      () =>
        model.methods.get_project_info.execute(
          { project: "org/missing" },
          context as any,
        ),
      Error,
      "Project not found",
    );
  } finally {
    restore();
  }
});

Deno.test("list_merge_requests writes mergeRequests resource via GraphQL", async () => {
  const restore = mockGraphqlFetch({
    data: {
      project: {
        mergeRequests: {
          nodes: [{
            iid: 42,
            title: "Add feature",
            state: "opened",
            author: { username: "dev" },
            sourceBranch: "feature",
            targetBranch: "main",
            draft: false,
            createdAt: "2026-04-13T00:00:00Z",
            updatedAt: "2026-04-13T00:00:00Z",
            mergedAt: "2026-04-14T09:30:00Z",
            approvedBy: {
              nodes: [{ username: "reviewer1" }, { username: "reviewer2" }],
            },
            labels: { nodes: [{ title: "enhancement" }] },
          }],
          pageInfo: { hasNextPage: false },
        },
      },
    },
  });
  try {
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await model.methods.list_merge_requests.execute(
      { project: "group/repo", state: "opened" },
      context as any,
    );
    const resources = getWrittenResources();
    assertEquals(resources[0].specName, "mergeRequests");
    assertEquals(resources[0].name, "group~repo-opened");
    const data = resources[0].data as any;
    assertEquals(data.count, 1);
    assertEquals(data.truncated, false);
    assertEquals(data.mergeRequests[0].sourceBranch, "feature");
    assertEquals(data.mergeRequests[0].labels, ["enhancement"]);
    assertEquals(data.mergeRequests[0].mergedAt, "2026-04-14T09:30:00Z");
    assertEquals(data.mergeRequests[0].approvers, ["reviewer1", "reviewer2"]);
  } finally {
    restore();
  }
});

Deno.test("list_merge_requests defaults mergedAt to null when absent", async () => {
  const restore = mockGraphqlFetch({
    data: {
      project: {
        mergeRequests: {
          nodes: [{
            iid: 43,
            title: "Open MR, not yet merged",
            state: "opened",
            author: { username: "dev" },
            sourceBranch: "wip",
            targetBranch: "main",
            draft: false,
            createdAt: "2026-04-13T00:00:00Z",
            updatedAt: "2026-04-13T00:00:00Z",
            labels: { nodes: [] },
          }],
          pageInfo: { hasNextPage: false },
        },
      },
    },
  });
  try {
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await model.methods.list_merge_requests.execute(
      { project: "group/repo", state: "opened" },
      context as any,
    );
    const data = getWrittenResources()[0].data as any;
    assertEquals(data.mergeRequests[0].mergedAt, null);
    assertEquals(data.mergeRequests[0].approvers, []);
  } finally {
    restore();
  }
});

Deno.test("list_commits maps REST commits into the commits resource", async () => {
  const restore = mockFetch({
    "GET /api/v4/projects/group%2Frepo/repository/commits?per_page=100&since=2026-01-01T00%3A00%3A00Z":
      {
        status: 200,
        body: [
          {
            id: "abc123",
            short_id: "abc123",
            title: "Fix the thing",
            author_name: "Alice Dev",
            author_email: "alice@example.org",
            committed_date: "2026-04-10T12:00:00Z",
            web_url: "https://git.example.org/group/repo/-/commit/abc123",
          },
        ],
        headers: { "x-next-page": "" },
      },
  });
  try {
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await model.methods.list_commits.execute(
      {
        project: "group/repo",
        ref: "",
        since: "2026-01-01T00:00:00Z",
        perPage: 100,
      },
      context as any,
    );
    const resources = getWrittenResources();
    assertEquals(resources[0].specName, "commits");
    assertEquals(resources[0].name, "group~repo-default-commits");
    const data = resources[0].data as any;
    assertEquals(data.count, 1);
    assertEquals(data.truncated, false);
    assertEquals(data.commits[0].authorName, "Alice Dev");
    assertEquals(data.commits[0].authorEmail, "alice@example.org");
    assertEquals(data.commits[0].committedDate, "2026-04-10T12:00:00Z");
  } finally {
    restore();
  }
});

Deno.test("list_commits flags truncated=true when a next page exists", async () => {
  const restore = mockFetch({
    "GET /api/v4/projects/group%2Frepo/repository/commits?per_page=100": {
      status: 200,
      body: [
        {
          id: "def456",
          short_id: "def456",
          title: "First page commit",
          author_name: "Bob Dev",
          author_email: "bob@example.org",
          committed_date: "2026-04-11T09:00:00Z",
          web_url: "https://git.example.org/group/repo/-/commit/def456",
        },
      ],
      // A non-empty x-next-page means more commits remain unfetched.
      headers: { "x-next-page": "2" },
    },
  });
  try {
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await model.methods.list_commits.execute(
      { project: "group/repo", ref: "", since: "", perPage: 100 },
      context as any,
    );
    const data = getWrittenResources()[0].data as any;
    assertEquals(data.count, 1);
    assertEquals(data.truncated, true); // honestly reports the unfetched page
  } finally {
    restore();
  }
});

Deno.test("get_commit maps a REST commit into the commitDetail resource", async () => {
  const fullSha = "d202321e07f28c5706cfd63b016aa4a2c4480522";
  const restore = mockFetch({
    "GET /api/v4/projects/group%2Frepo/repository/commits/d202321e0?stats=true":
      {
        status: 200,
        body: {
          id: fullSha,
          short_id: "d202321e",
          title: "fix: the thing",
          message: "fix: the thing\n\nWhy it was broken.\n",
          author_name: "Alice Dev",
          author_email: "alice@example.org",
          authored_date: "2026-07-28T12:00:00Z",
          committer_name: "Bob Dev",
          committer_email: "bob@example.org",
          committed_date: "2026-07-28T13:21:55Z",
          parent_ids: ["aaa111"],
          stats: { additions: 10, deletions: 2, total: 12 },
          web_url: `https://git.example.org/group/repo/-/commit/${fullSha}`,
        },
      },
  });
  try {
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await model.methods.get_commit.execute(
      { project: "group/repo", sha: "d202321e0" },
      context as any,
    );
    const resources = getWrittenResources();
    assertEquals(resources[0].specName, "commitDetail");
    assertEquals(resources[0].name, `group~repo-${fullSha}-commit`);
    const data = resources[0].data as any;
    assertEquals(data.requestedSha, "d202321e0");
    assertEquals(data.id, fullSha);
    assertEquals(data.message, "fix: the thing\n\nWhy it was broken.\n");
    assertEquals(data.committerName, "Bob Dev");
    assertEquals(data.parentIds, ["aaa111"]);
    assertEquals(data.stats, { additions: 10, deletions: 2, total: 12 });
  } finally {
    restore();
  }
});

Deno.test("get_commit fails when the SHA is not in the project", async () => {
  const restore = mockFetch({
    "GET /api/v4/projects/group%2Frepo/repository/commits/deadbeef?stats=true":
      { status: 404, body: { message: "404 Commit Not Found" } },
  });
  try {
    const { context } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await assertRejects(
      () =>
        model.methods.get_commit.execute(
          { project: "group/repo", sha: "deadbeef" },
          context as any,
        ),
      Error,
      "Commit Not Found",
    );
  } finally {
    restore();
  }
});

Deno.test("get_commit tolerates omitted stats, parents and short_id", async () => {
  const fullSha = "d202321e07f28c5706cfd63b016aa4a2c4480522";
  const restore = mockFetch({
    [`GET /api/v4/projects/group%2Frepo/repository/commits/${fullSha}?stats=true`]:
      { status: 200, body: { id: fullSha, title: "t", message: "t" } },
  });
  try {
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await model.methods.get_commit.execute(
      { project: "group/repo", sha: fullSha },
      context as any,
    );
    const data = getWrittenResources()[0].data as any;
    assertEquals(data.stats, null);
    assertEquals(data.parentIds, []);
    assertEquals(data.shortId, "");
  } finally {
    restore();
  }
});

Deno.test("get_commit fails when GitLab returns no commit id", async () => {
  const restore = mockFetch({
    "GET /api/v4/projects/group%2Frepo/repository/commits/deadbeef?stats=true":
      { status: 200, body: {} },
  });
  try {
    const { context } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await assertRejects(
      () =>
        model.methods.get_commit.execute(
          { project: "group/repo", sha: "deadbeef" },
          context as any,
        ),
      Error,
      "no commit id",
    );
  } finally {
    restore();
  }
});

Deno.test("get_commit rejects a sha that is not 7-64 hex characters", () => {
  const args = model.methods.get_commit.arguments;
  assertEquals(args.safeParse({ project: "g/r", sha: "abc12" }).success, false);
  assertEquals(
    args.safeParse({ project: "g/r", sha: "main/../x" }).success,
    false,
  );
  assertEquals(
    args.safeParse({ project: "g/r", sha: "D202321E" }).success,
    true,
  );
});

Deno.test("list_issues writes issues resource via GraphQL", async () => {
  const restore = mockGraphqlFetch({
    data: {
      project: {
        issues: {
          nodes: [{
            iid: 7,
            title: "Bug report",
            state: "opened",
            author: { username: "tester" },
            createdAt: "2026-04-01T00:00:00Z",
            updatedAt: "2026-04-02T00:00:00Z",
            labels: { nodes: [{ title: "bug" }] },
          }],
          pageInfo: { hasNextPage: false },
        },
      },
    },
  });
  try {
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await model.methods.list_issues.execute(
      { project: "org/repo", state: "opened" },
      context as any,
    );
    const data = getWrittenResources()[0].data as any;
    assertEquals(data.count, 1);
    assertEquals(data.issues[0].title, "Bug report");
    assertEquals(data.issues[0].labels, ["bug"]);
    assertEquals(data.truncated, false);
  } finally {
    restore();
  }
});

Deno.test("list_releases writes releases resource via GraphQL", async () => {
  const restore = mockGraphqlFetch({
    data: {
      project: {
        releases: {
          nodes: [{
            tagName: "v1.0.0",
            name: "First Release",
            createdAt: "2026-03-01T00:00:00Z",
            releasedAt: "2026-03-01T00:00:00Z",
            upcomingRelease: false,
          }],
          pageInfo: { hasNextPage: false },
        },
      },
    },
  });
  try {
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await model.methods.list_releases.execute(
      { project: "org/repo" },
      context as any,
    );
    const data = getWrittenResources()[0].data as any;
    assertEquals(data.releases[0].tagName, "v1.0.0");
    assertEquals(data.truncated, false);
  } finally {
    restore();
  }
});

Deno.test("list_pipelines writes pipelines resource via GraphQL", async () => {
  const restore = mockGraphqlFetch({
    data: {
      project: {
        pipelines: {
          nodes: [{
            iid: "100",
            status: "SUCCESS",
            source: "PUSH",
            ref: "main",
            createdAt: "2026-04-13T00:00:00Z",
            updatedAt: "2026-04-13T00:00:00Z",
          }],
          pageInfo: { hasNextPage: false },
        },
      },
    },
  });
  try {
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await model.methods.list_pipelines.execute(
      { project: "group/repo" },
      context as any,
    );
    const data = getWrittenResources()[0].data as any;
    assertEquals(data.pipelines[0].status, "success");
    assertEquals(data.pipelines[0].iid, 100);
    assertEquals(data.truncated, false);
  } finally {
    restore();
  }
});

Deno.test("create_issue writes issueDetail resource via GraphQL", async () => {
  const restore = mockGraphqlFetch({
    data: {
      createIssue: {
        issue: {
          iid: 99,
          title: "New issue",
          description: "body",
          state: "opened",
          webUrl: "https://git.example.org/org/repo/-/issues/99",
          labels: { nodes: [{ title: "todo" }] },
          createdAt: "2026-06-10T00:00:00Z",
          updatedAt: "2026-06-10T00:00:00Z",
        },
        errors: [],
      },
    },
  });
  try {
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await model.methods.create_issue.execute(
      {
        project: "org/repo",
        title: "New issue",
        description: "body",
        labels: ["todo"],
      },
      context as any,
    );
    const resources = getWrittenResources();
    assertEquals(resources[0].specName, "issueDetail");
    assertEquals(resources[0].name, "org~repo-99");
    assertEquals((resources[0].data as any).title, "New issue");
    assertEquals((resources[0].data as any).labels, ["todo"]);
  } finally {
    restore();
  }
});

Deno.test("create_issue throws on mutation errors", async () => {
  const restore = mockGraphqlFetch({
    data: {
      createIssue: { issue: null, errors: ["Title is too short"] },
    },
  });
  try {
    const { context } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await assertRejects(
      () =>
        model.methods.create_issue.execute(
          { project: "org/repo", title: "x", description: "", labels: [] },
          context as any,
        ),
      Error,
      "createIssue failed",
    );
  } finally {
    restore();
  }
});

Deno.test("get_issue argument schema requires project and iid", () => {
  const missing = model.methods.get_issue.arguments.safeParse({
    project: "org/repo",
  });
  assertEquals(missing.success, false);
  const emptyProject = model.methods.get_issue.arguments.safeParse({
    project: "",
    iid: 1,
  });
  assertEquals(emptyProject.success, false);
  const ok = model.methods.get_issue.arguments.safeParse({
    project: "org/repo",
    iid: 56,
  });
  assertEquals(ok.success, true);
});

Deno.test("get_issue writes issueDetail resource via GraphQL", async () => {
  const restore = mockGraphqlFetch({
    data: {
      project: {
        issue: {
          iid: 56,
          title: "SDP Subjects",
          description: "Full description body of the work item.",
          state: "opened",
          webUrl: "https://git.example.org/org/repo/-/issues/56",
          labels: { nodes: [{ title: "tier-1" }] },
          createdAt: "2026-08-01T00:00:00Z",
          updatedAt: "2026-08-15T00:00:00Z",
        },
      },
    },
  });
  try {
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await model.methods.get_issue.execute(
      { project: "org/repo", iid: 56 },
      context as any,
    );
    const resources = getWrittenResources();
    assertEquals(resources[0].specName, "issueDetail");
    assertEquals(resources[0].name, "org~repo-56");
    const data = resources[0].data as any;
    assertEquals(data.project, "org/repo");
    assertEquals(data.iid, 56);
    assertEquals(data.title, "SDP Subjects");
    assertEquals(data.description, "Full description body of the work item.");
    assertEquals(data.state, "opened");
    assertEquals(data.webUrl, "https://git.example.org/org/repo/-/issues/56");
    assertEquals(data.labels, ["tier-1"]);
  } finally {
    restore();
  }
});

Deno.test("get_issue throws when issue not found", async () => {
  const restore = mockGraphqlFetch({
    data: { project: { issue: null } },
  });
  try {
    const { context } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await assertRejects(
      () =>
        model.methods.get_issue.execute(
          { project: "org/repo", iid: 404 },
          context as any,
        ),
      Error,
      "Issue #404 not found",
    );
  } finally {
    restore();
  }
});

Deno.test("update_issue writes issueDetail resource via REST", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = (input: any, init?: any) => {
    const url = typeof input === "string" ? input : input.url;
    // Expect a PUT to /api/v4/projects/.../issues/5
    if (init?.method === "PUT" && url.includes("/issues/5")) {
      const body = {
        iid: 5,
        title: "Updated",
        description: "",
        state: "opened",
        web_url: "https://git.example.org/org/repo/-/issues/5",
        labels: [],
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-06-10T00:00:00Z",
      };
      return Promise.resolve(
        new Response(JSON.stringify(body), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
    }
    return Promise.resolve(new Response("not found", { status: 404 }));
  };
  try {
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await model.methods.update_issue.execute(
      { project: "org/repo", iid: 5, title: "Updated" },
      context as any,
    );
    assertEquals((getWrittenResources()[0].data as any).title, "Updated");
  } finally {
    globalThis.fetch = original;
  }
});

Deno.test("add_issue_note uses note-specific instance name via GraphQL", async () => {
  let callCount = 0;
  const original = globalThis.fetch;
  globalThis.fetch = (_input: any, _init?: any) => {
    callCount++;
    const body = callCount === 1
      ? { data: { project: { issue: { id: "gid://gitlab/Issue/123" } } } }
      : {
        data: {
          createNote: {
            note: {
              id: "gid://gitlab/Note/777",
              body: "My comment",
              author: { username: "me" },
              createdAt: "2026-06-10T00:00:00Z",
            },
            errors: [],
          },
        },
      };
    return Promise.resolve(
      new Response(JSON.stringify(body), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
  };
  try {
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await model.methods.add_issue_note.execute(
      { project: "org/repo", iid: 3, body: "My comment" },
      context as any,
    );
    const resources = getWrittenResources();
    assertEquals(resources[0].name, "org~repo-issue-3-note-777");
    assertEquals((resources[0].data as any).notes[0].id, 777);
  } finally {
    globalThis.fetch = original;
  }
});

Deno.test("list_issue_notes writes notes resource via GraphQL", async () => {
  const restore = mockGraphqlFetch({
    data: {
      project: {
        issue: {
          notes: {
            nodes: [
              {
                id: "gid://gitlab/Note/1",
                body: "first",
                author: { username: "a" },
                createdAt: "2026-01-01T00:00:00Z",
              },
              {
                id: "gid://gitlab/Note/2",
                body: "second",
                author: { username: "b" },
                createdAt: "2026-01-02T00:00:00Z",
              },
            ],
            pageInfo: { hasNextPage: false },
          },
        },
      },
    },
  });
  try {
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await model.methods.list_issue_notes.execute(
      { project: "org/repo", iid: 3 },
      context as any,
    );
    const resources = getWrittenResources();
    assertEquals(resources[0].name, "org~repo-issue-3");
    assertEquals((resources[0].data as any).count, 2);
  } finally {
    restore();
  }
});

// =============================================================================
// Issue Parity Tests (assignees, note edit/delete, field parity, discussions)
// =============================================================================

Deno.test("create_issue passes milestoneId/dueDate/confidential/weight through and sets assignees in a follow-up call", async () => {
  const cap = mockGraphqlCapture({
    data: {
      createIssue: {
        issue: {
          iid: 99,
          title: "New issue",
          description: "body",
          state: "opened",
          webUrl: "https://git.example.org/org/repo/-/issues/99",
          labels: { nodes: [] },
          createdAt: "2026-06-10T00:00:00Z",
          updatedAt: "2026-06-10T00:00:00Z",
          assignees: { nodes: [] },
        },
        errors: [],
      },
      issueSetAssignees: {
        issue: { iid: 99, assignees: { nodes: [{ username: "operator" }] } },
        errors: [],
      },
    },
  });
  try {
    const { context } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await model.methods.create_issue.execute(
      {
        project: "org/repo",
        title: "New issue",
        description: "body",
        labels: [],
        assignees: ["operator"],
        milestone: 42,
        dueDate: "2026-12-01",
        confidential: true,
        weight: 3,
      },
      context as any,
    );
    const [create, assign] = cap.bodies();
    assertEquals(create.variables.milestoneId, "gid://gitlab/Milestone/42");
    assertEquals(create.variables.dueDate, "2026-12-01");
    assertEquals(create.variables.confidential, true);
    assertEquals(create.variables.weight, 3);
    assertEquals(create.variables.assigneeUsernames, undefined);
    assertEquals(create.query.includes("assigneeUsernames"), false);
    assertEquals(assign.variables.usernames, ["operator"]);
    assertEquals(assign.variables.iid, "99");
  } finally {
    cap.restore();
  }
});

Deno.test("create_issue omits assignee/weight/optional fields from the mutation when not supplied (GitLab CE)", async () => {
  const cap = mockGraphqlCapture({
    data: {
      createIssue: {
        issue: {
          iid: 7,
          title: "T",
          description: "D",
          state: "opened",
          webUrl: "https://git.example.org/org/repo/-/issues/7",
          labels: { nodes: [{ title: "some-label" }] },
          createdAt: "2026-06-10T00:00:00Z",
          updatedAt: "2026-06-10T00:00:00Z",
          assignees: { nodes: [] },
        },
        errors: [],
      },
    },
  });
  try {
    const { context } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await model.methods.create_issue.execute(
      {
        project: "org/repo",
        title: "T",
        description: "D",
        labels: ["some-label"],
      },
      context as any,
    );
    const bodies = cap.bodies();
    assertEquals(bodies.length, 1);
    for (
      const f of [
        "assigneeUsernames",
        "assigneeIds",
        "weight",
        "milestoneId",
        "dueDate",
        "confidential",
      ]
    ) {
      assertEquals(bodies[0].query.includes(f), false, f);
    }
    assertEquals(bodies[0].query.includes("$labels: [String!]"), true);
  } finally {
    cap.restore();
  }
});

const ISSUE = {
  iid: 99,
  title: "x",
  description: "",
  state: "opened",
  webUrl: "https://git.example.org/org/repo/-/issues/99",
  labels: { nodes: [] },
  createdAt: "2026-06-10T00:00:00Z",
  updatedAt: "2026-06-10T00:00:00Z",
  assignees: { nodes: [] },
};

function mockGraphqlSequence(responses: unknown[]): () => void {
  const original = globalThis.fetch;
  let i = 0;
  globalThis.fetch = () => {
    const r = responses[Math.min(i++, responses.length - 1)];
    if (r instanceof Error) return Promise.reject(r);
    return Promise.resolve(
      new Response(JSON.stringify(r), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
  };
  return () => {
    globalThis.fetch = original;
  };
}

const CREATED_ISSUE_RESPONSE = {
  data: { createIssue: { issue: ISSUE, errors: [] } },
};

async function createWithAssignee(
  followUp: unknown,
  match: string,
): Promise<void> {
  const restore = mockGraphqlSequence([CREATED_ISSUE_RESPONSE, followUp]);
  try {
    const { context } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await assertRejects(
      () =>
        model.methods.create_issue.execute(
          {
            project: "org/repo",
            title: "x",
            description: "",
            labels: [],
            assignees: ["alice"],
          },
          context as any,
        ),
      Error,
      match,
    );
  } finally {
    restore();
  }
}

Deno.test("create_issue names the created issue when issueSetAssignees returns errors", async () => {
  await createWithAssignee(
    { data: { issueSetAssignees: { issue: null, errors: ["nope"] } } },
    "issue was already created as #99",
  );
});

Deno.test("create_issue names the created issue when issueSetAssignees returns null", async () => {
  await createWithAssignee(
    { data: { issueSetAssignees: null } },
    "issueSetAssignees returned null",
  );
});

Deno.test("create_issue names the created issue when the assignee request itself fails", async () => {
  await createWithAssignee(
    new Error("network down"),
    "issue was already created as #99",
  );
});

Deno.test("create_issue matches assignees case-insensitively and sends confidential:false / weight:0", async () => {
  const cap = mockGraphqlCapture({
    data: {
      createIssue: { issue: ISSUE, errors: [] },
      issueSetAssignees: {
        issue: { iid: 99, assignees: { nodes: [{ username: "Alice" }] } },
        errors: [],
      },
    },
  });
  try {
    const { context } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await model.methods.create_issue.execute(
      {
        project: "org/repo",
        title: "x",
        description: "",
        labels: [],
        assignees: ["alice"],
        confidential: false,
        weight: 0,
        dueDate: "",
      },
      context as any,
    );
    const create = cap.bodies()[0];
    assertEquals(create.variables.confidential, false);
    assertEquals(create.variables.weight, 0);
    assertEquals(create.query.includes("$confidential: Boolean"), true);
    assertEquals(create.query.includes("$weight: Int"), true);
    assertEquals("dueDate" in create.variables, false);
    assertEquals(create.query.includes("dueDate"), false);
  } finally {
    cap.restore();
  }
});

Deno.test("create_issue throws when GitLab did not assign a requested username", async () => {
  const restore = mockGraphqlSequence([
    CREATED_ISSUE_RESPONSE,
    {
      data: {
        issueSetAssignees: {
          issue: { iid: 99, assignees: { nodes: [] } },
          errors: [],
        },
      },
    },
  ]);
  try {
    const { context } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await assertRejects(
      () =>
        model.methods.create_issue.execute(
          {
            project: "org/repo",
            title: "x",
            description: "",
            labels: [],
            assignees: ["ghost"],
          },
          context as any,
        ),
      Error,
      "did not assign ghost",
    );
  } finally {
    restore();
  }
});

Deno.test("create_issue's assignee-mismatch error includes the orphaned issue's iid and webUrl", async () => {
  const restore = mockGraphqlSequence([
    CREATED_ISSUE_RESPONSE,
    {
      data: {
        issueSetAssignees: {
          issue: { iid: 99, assignees: { nodes: [] } },
          errors: [],
        },
      },
    },

    CREATED_ISSUE_RESPONSE,
    {
      data: {
        issueSetAssignees: {
          issue: { iid: 99, assignees: { nodes: [] } },
          errors: [],
        },
      },
    },
  ]);
  try {
    const { context } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await assertRejects(
      () =>
        model.methods.create_issue.execute(
          {
            project: "org/repo",
            title: "x",
            description: "",
            labels: [],
            assignees: ["ghost"],
          },
          context as any,
        ),
      Error,
      "#99",
    );
    // The webUrl should also be present so a caller can locate the
    // already-created issue without a separate lookup.
    await assertRejects(
      () =>
        model.methods.create_issue.execute(
          {
            project: "org/repo",
            title: "x",
            description: "",
            labels: [],
            assignees: ["ghost"],
          },
          context as any,
        ),
      Error,
      "org/repo/-/issues/99",
    );
  } finally {
    restore();
  }
});

Deno.test("create_issue resolves a milestone title to a gid via REST search", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = (input: any, init?: any) => {
    const url = typeof input === "string" ? input : input.url;
    if ((init?.method ?? "GET") === "GET" && url.includes("/milestones")) {
      return Promise.resolve(
        new Response(
          JSON.stringify([{ id: 7, title: "Q4 Launch" }]),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );
    }
    if (init?.method === "POST" && url.includes("/api/graphql")) {
      const body = JSON.parse(init.body as string);
      return Promise.resolve(
        new Response(
          JSON.stringify({
            data: {
              createIssue: {
                issue: {
                  iid: 1,
                  title: "x",
                  description: "",
                  state: "opened",
                  webUrl: "https://git.example.org/org/repo/-/issues/1",
                  labels: { nodes: [] },
                  createdAt: "2026-01-01T00:00:00Z",
                  updatedAt: "2026-01-01T00:00:00Z",
                  assignees: { nodes: [] },
                },
                errors: [],
              },
            },
            __sentVariables: body.variables,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );
    }
    return Promise.resolve(new Response("not found", { status: 404 }));
  };
  try {
    const { context } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await model.methods.create_issue.execute(
      {
        project: "org/repo",
        title: "x",
        description: "",
        labels: [],
        milestone: "Q4 Launch",
      },
      context as any,
    );
  } finally {
    globalThis.fetch = original;
  }
});

Deno.test("create_issue's milestone title lookup paginates the REST search at per_page=100", async () => {
  const original = globalThis.fetch;
  let milestoneUrl: any = null;
  globalThis.fetch = (input: any, init?: any) => {
    const url = typeof input === "string" ? input : input.url;
    if ((init?.method ?? "GET") === "GET" && url.includes("/milestones")) {
      milestoneUrl = url;
      return Promise.resolve(
        new Response(
          JSON.stringify([{ id: 7, title: "Q4 Launch" }]),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );
    }
    if (init?.method === "POST" && url.includes("/api/graphql")) {
      return Promise.resolve(
        new Response(
          JSON.stringify({
            data: {
              createIssue: {
                issue: {
                  iid: 1,
                  title: "x",
                  description: "",
                  state: "opened",
                  webUrl: "https://git.example.org/org/repo/-/issues/1",
                  labels: { nodes: [] },
                  createdAt: "2026-01-01T00:00:00Z",
                  updatedAt: "2026-01-01T00:00:00Z",
                  assignees: { nodes: [] },
                },
                errors: [],
              },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );
    }
    return Promise.resolve(new Response("not found", { status: 404 }));
  };
  try {
    const { context } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await model.methods.create_issue.execute(
      {
        project: "org/repo",
        title: "x",
        description: "",
        labels: [],
        milestone: "Q4 Launch",
      },
      context as any,
    );
    // GitLab defaults to per_page=20 when unspecified; without an explicit
    // per_page=100, a matching milestone past the first 20 results would be
    // missed and the lookup would wrongly report "not found".
    assertEquals(milestoneUrl?.includes("per_page=100"), true);
  } finally {
    globalThis.fetch = original;
  }
});

Deno.test("create_issue throws when a milestone title does not resolve", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = (input: any, init?: any) => {
    const url = typeof input === "string" ? input : input.url;
    if ((init?.method ?? "GET") === "GET" && url.includes("/milestones")) {
      return Promise.resolve(
        new Response(JSON.stringify([]), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
    }
    return Promise.resolve(new Response("not found", { status: 404 }));
  };
  try {
    const { context } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await assertRejects(
      () =>
        model.methods.create_issue.execute(
          {
            project: "org/repo",
            title: "x",
            description: "",
            labels: [],
            milestone: "Nonexistent",
          },
          context as any,
        ),
      Error,
      "no milestone titled",
    );
  } finally {
    globalThis.fetch = original;
  }
});

Deno.test("update_issue sends add_labels/remove_labels/due_date/confidential/weight via REST", async () => {
  const original = globalThis.fetch;
  let sentBody: any = null;
  globalThis.fetch = (input: any, init?: any) => {
    const url = typeof input === "string" ? input : input.url;
    if (init?.method === "PUT" && url.includes("/issues/5")) {
      sentBody = JSON.parse(init.body as string);
      return Promise.resolve(
        new Response(
          JSON.stringify({
            iid: 5,
            title: "Updated",
            description: "",
            state: "opened",
            web_url: "https://git.example.org/org/repo/-/issues/5",
            labels: ["kept"],
            created_at: "2026-01-01T00:00:00Z",
            updated_at: "2026-06-10T00:00:00Z",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );
    }
    return Promise.resolve(new Response("not found", { status: 404 }));
  };
  try {
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await model.methods.update_issue.execute(
      {
        project: "org/repo",
        iid: 5,
        addLabels: ["urgent"],
        removeLabels: ["stale"],
        dueDate: "2026-12-01",
        confidential: true,
        weight: 5,
        milestone: 3,
      },
      context as any,
    );
    assertEquals(sentBody.add_labels, "urgent");
    assertEquals(sentBody.remove_labels, "stale");
    assertEquals(sentBody.due_date, "2026-12-01");
    assertEquals(sentBody.confidential, true);
    assertEquals(sentBody.weight, 5);
    assertEquals(sentBody.milestone_id, 3);
    assertEquals((getWrittenResources()[0].data as any).title, "Updated");
  } finally {
    globalThis.fetch = original;
  }
});

Deno.test("update_issue sets assignees via issueSetAssignees after the REST PUT", async () => {
  const original = globalThis.fetch;
  const requests: any[] = [];
  globalThis.fetch = (input: any, init?: any) => {
    const url = typeof input === "string" ? input : input.url;
    if (init?.method === "PUT" && url.includes("/issues/5")) {
      return Promise.resolve(
        new Response(
          JSON.stringify({
            iid: 5,
            title: "Updated",
            description: "",
            state: "opened",
            web_url: "https://git.example.org/org/repo/-/issues/5",
            labels: [],
            created_at: "2026-01-01T00:00:00Z",
            updated_at: "2026-06-10T00:00:00Z",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );
    }
    if (init?.method === "POST" && url.includes("/api/graphql")) {
      const body = JSON.parse(init.body as string);
      requests.push(body.variables);
      return Promise.resolve(
        new Response(
          JSON.stringify({
            data: {
              issueSetAssignees: {
                issue: {
                  iid: 5,
                  assignees: { nodes: [{ username: "operator" }] },
                },
                errors: [],
              },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );
    }
    return Promise.resolve(new Response("not found", { status: 404 }));
  };
  try {
    const { context } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await model.methods.update_issue.execute(
      { project: "org/repo", iid: 5, assignees: ["operator"] },
      context as any,
    );
    assertEquals(requests[0].usernames, ["operator"]);
  } finally {
    globalThis.fetch = original;
  }
});

Deno.test("update_issue throws when GitLab did not assign a requested username", async () => {
  const restore = mockGraphqlFetch({
    data: {
      issueSetAssignees: {
        issue: { iid: 5, assignees: { nodes: [] } },
        errors: [],
      },
    },
  });
  // update_issue does a REST PUT first; give it a passing PUT mock too.
  const original = globalThis.fetch;
  const gqlFetch = globalThis.fetch;
  globalThis.fetch = (input: any, init?: any) => {
    const url = typeof input === "string" ? input : input.url;
    if (init?.method === "PUT" && url.includes("/issues/5")) {
      return Promise.resolve(
        new Response(
          JSON.stringify({
            iid: 5,
            title: "x",
            description: "",
            state: "opened",
            web_url: "https://git.example.org/org/repo/-/issues/5",
            labels: [],
            created_at: "2026-01-01T00:00:00Z",
            updated_at: "2026-01-01T00:00:00Z",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );
    }
    return gqlFetch(input, init);
  };
  try {
    const { context } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await assertRejects(
      () =>
        model.methods.update_issue.execute(
          { project: "org/repo", iid: 5, assignees: ["ghost"] },
          context as any,
        ),
      Error,
      "did not assign ghost",
    );
  } finally {
    globalThis.fetch = original;
    restore();
  }
});

Deno.test("update_issue throws a clear error on a null issueSetAssignees payload, mentioning the partial update", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = (input: any, init?: any) => {
    const url = typeof input === "string" ? input : input.url;
    if (init?.method === "PUT" && url.includes("/issues/5")) {
      return Promise.resolve(
        new Response(
          JSON.stringify({
            iid: 5,
            title: "x",
            description: "",
            state: "opened",
            web_url: "https://git.example.org/org/repo/-/issues/5",
            labels: [],
            created_at: "2026-01-01T00:00:00Z",
            updated_at: "2026-01-01T00:00:00Z",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );
    }
    if (init?.method === "POST" && url.includes("/api/graphql")) {
      return Promise.resolve(
        new Response(
          JSON.stringify({ data: { issueSetAssignees: null } }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );
    }
    return Promise.resolve(new Response("not found", { status: 404 }));
  };
  try {
    const { context } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await assertRejects(
      () =>
        model.methods.update_issue.execute(
          { project: "org/repo", iid: 5, assignees: ["operator"] },
          context as any,
        ),
      Error,
      "already updated via REST",
    );
  } finally {
    globalThis.fetch = original;
  }
});

Deno.test("add_issue_note replies into a thread when discussionId is given", async () => {
  const cap = mockGraphqlCapture({
    data: {
      project: { issue: { id: "gid://gitlab/Issue/321" } },
      createNote: {
        note: {
          id: "gid://gitlab/Note/1",
          body: "ack",
          createdAt: "2026-07-10T00:00:00Z",
          author: { username: "operator" },
        },
        errors: [],
      },
    },
  });
  try {
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await model.methods.add_issue_note.execute(
      {
        project: "group/proj",
        iid: 7,
        body: "ack",
        discussionId: "gid://gitlab/Discussion/thread1",
      },
      context as any,
    );
    assertEquals(cap.vars().discussionId, "gid://gitlab/Discussion/thread1");
    assertEquals(
      (getWrittenResources()[0].data as any).notes[0].body,
      "ack",
    );
  } finally {
    cap.restore();
  }
});

Deno.test("update_issue_note sends the note gid and edits the note", async () => {
  const m = mockGraphqlCapture({
    data: {
      updateNote: {
        note: {
          id: "gid://gitlab/Note/5",
          body: "edited body",
          createdAt: "2026-01-01T00:00:00Z",
          author: { username: "operator" },
        },
        errors: [],
      },
    },
  });
  try {
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await model.methods.update_issue_note.execute(
      { project: "group/proj", iid: 7, noteId: 5, body: "edited body" },
      context as any,
    );
    assertEquals(m.vars().id, "gid://gitlab/Note/5");
    assertEquals(m.vars().body, "edited body");
    const d = getWrittenResources().find((x) => x.specName === "notes")!
      .data as any;
    assertEquals(d.notes[0].id, 5);
    assertEquals(d.notes[0].body, "edited body");
    assertEquals(d.noteableType, "issue");
  } finally {
    m.restore();
  }
});

Deno.test("update_issue_note throws on a null payload (permission denied)", async () => {
  const restore = mockGraphqlFetch({ data: { updateNote: null } });
  try {
    const { context } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await assertRejects(
      () =>
        model.methods.update_issue_note.execute(
          { project: "group/proj", iid: 7, noteId: 9999, body: "x" },
          context as any,
        ),
      Error,
      "not found or permission denied",
    );
  } finally {
    restore();
  }
});

Deno.test("delete_issue_note sends the note gid and records deletion", async () => {
  const m = mockGraphqlCapture({
    data: { destroyNote: { note: { id: "gid://gitlab/Note/5" }, errors: [] } },
  });
  try {
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await model.methods.delete_issue_note.execute(
      { project: "group/proj", iid: 7, noteId: 5 },
      context as any,
    );
    assertEquals(m.vars().id, "gid://gitlab/Note/5");
    const d = getWrittenResources().find((x) => x.specName === "noteDeleted")!
      .data as any;
    assertEquals(d.deleted, true);
    assertEquals(d.noteId, 5);
  } finally {
    m.restore();
  }
});

Deno.test("delete_issue_note throws on a null payload (permission denied)", async () => {
  const restore = mockGraphqlFetch({ data: { destroyNote: null } });
  try {
    const { context } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await assertRejects(
      () =>
        model.methods.delete_issue_note.execute(
          { project: "group/proj", iid: 7, noteId: 9999 },
          context as any,
        ),
      Error,
      "not found or permission denied",
    );
  } finally {
    restore();
  }
});

Deno.test("set_issue_assignees sends usernames with REPLACE and records result", async () => {
  const m = mockGraphqlCapture({
    data: {
      issueSetAssignees: {
        issue: {
          iid: "7",
          assignees: { nodes: [{ username: "operator" }] },
        },
        errors: [],
      },
    },
  });
  try {
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await model.methods.set_issue_assignees.execute(
      { project: "group/proj", iid: 7, usernames: ["operator"] },
      context as any,
    );
    assertEquals(m.vars().usernames, ["operator"]);
    assertEquals(m.vars().projectPath, "group/proj");
    const d = getWrittenResources().find((x) =>
      x.specName === "issueAssignees"
    )!
      .data as any;
    assertEquals(d.assignees, ["operator"]);
  } finally {
    m.restore();
  }
});

Deno.test("set_issue_assignees with an empty list sends [] to unassign", async () => {
  const m = mockGraphqlCapture({
    data: {
      issueSetAssignees: {
        issue: { iid: "7", assignees: { nodes: [] } },
        errors: [],
      },
    },
  });
  try {
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await model.methods.set_issue_assignees.execute(
      { project: "group/proj", iid: 7, usernames: [] },
      context as any,
    );
    assertEquals(m.vars().usernames, []);
    const d = getWrittenResources().find((x) =>
      x.specName === "issueAssignees"
    )!
      .data as any;
    assertEquals(d.assignees, []);
  } finally {
    m.restore();
  }
});

Deno.test("set_issue_assignees throws when a requested user was not assigned", async () => {
  const m = mockGraphqlCapture({
    data: {
      issueSetAssignees: {
        issue: { iid: "7", assignees: { nodes: [] } },
        errors: [],
      },
    },
  });
  try {
    const { context } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await assertRejects(
      () =>
        model.methods.set_issue_assignees.execute(
          { project: "group/proj", iid: 7, usernames: ["ghost"] },
          context as any,
        ),
      Error,
      "did not assign ghost",
    );
  } finally {
    m.restore();
  }
});

Deno.test("set_issue_assignees matches usernames case-insensitively", async () => {
  const restore = mockGraphqlFetch({
    data: {
      issueSetAssignees: {
        issue: {
          iid: "7",
          assignees: { nodes: [{ username: "devuser" }] },
        },
        errors: [],
      },
    },
  });
  try {
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await model.methods.set_issue_assignees.execute(
      { project: "group/proj", iid: 7, usernames: ["DevUser"] },
      context as any,
    );
    const d = getWrittenResources().find((x) =>
      x.specName === "issueAssignees"
    )!
      .data as any;
    assertEquals(d.assignees, ["devuser"]);
  } finally {
    restore();
  }
});

Deno.test("set_issue_assignees throws a clear error on a null issueSetAssignees payload", async () => {
  const restore = mockGraphqlFetch({ data: { issueSetAssignees: null } });
  try {
    const { context } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await assertRejects(
      () =>
        model.methods.set_issue_assignees.execute(
          { project: "group/proj", iid: 7, usernames: ["operator"] },
          context as any,
        ),
      Error,
      "issueSetAssignees returned null",
    );
  } finally {
    restore();
  }
});

Deno.test(
  "unassign_from_issues resolves the authenticated user and removes them across issues via REMOVE",
  async () => {
    const requests: Array<{ query: string; variables: any }> = [];
    const original = globalThis.fetch;
    globalThis.fetch = (_input: string | URL | Request, init?: RequestInit) => {
      requests.push(JSON.parse((init?.body as string) ?? "{}"));
      const body = {
        data: {
          currentUser: { username: "operator" },
          issueSetAssignees: {
            issue: {
              iid: 1,
              assignees: { nodes: [{ username: "otheruser" }] },
            },
            errors: [],
          },
        },
      };
      return Promise.resolve(
        new Response(JSON.stringify(body), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
    };
    try {
      const { context, getWrittenResources } = createModelTestContext({
        globalArgs: TEST_GLOBAL_ARGS,
      });
      await model.methods.unassign_from_issues.execute(
        { project: "group/proj", iids: [11, 22] },
        context as unknown as Parameters<
          typeof model.methods.unassign_from_issues.execute
        >[1],
      );
      const resources = getWrittenResources();
      assertEquals(resources.length, 1);
      assertEquals(resources[0].specName, "issueUnassignResult");
      const data = resources[0].data as {
        username: string;
        results: Array<{ iid: number; remainingAssignees: string[] }>;
        failed: Array<{ iid: number; error: string }>;
      };
      assertEquals(data.username, "operator");
      assertEquals(data.results.map((r) => r.iid), [11, 22]);
      assertEquals(data.results[0].remainingAssignees, ["otheruser"]);
      assertEquals(data.failed.length, 0);
      const mutations = requests.filter((r) =>
        r.query.includes("issueSetAssignees")
      );
      assertEquals(mutations.length, 2);
      for (const m of mutations) {
        assertEquals(m.query.includes("operationMode: REMOVE"), true);
        assertEquals(m.variables.usernames, ["operator"]);
      }
    } finally {
      globalThis.fetch = original;
    }
  },
);

Deno.test(
  "unassign_from_issues routes a still-assigned result (no GraphQL error) to failed",
  async () => {
    const restore = mockGraphqlFetch({
      data: {
        currentUser: { username: "operator" },
        issueSetAssignees: {
          issue: {
            iid: 1,
            assignees: {
              nodes: [{ username: "operator" }, { username: "otheruser" }],
            },
          },
          errors: [],
        },
      },
    });
    try {
      const { context, getWrittenResources } = createModelTestContext({
        globalArgs: TEST_GLOBAL_ARGS,
      });
      await model.methods.unassign_from_issues.execute(
        { project: "group/proj", iids: [42] },
        context as unknown as Parameters<
          typeof model.methods.unassign_from_issues.execute
        >[1],
      );
      const data = getWrittenResources()[0].data as {
        results: unknown[];
        failed: Array<{ iid: number; error: string }>;
      };
      assertEquals(data.results.length, 0);
      assertEquals(data.failed.map((f) => f.iid), [42]);
      assertEquals(data.failed[0].error.includes("still assigned"), true);
    } finally {
      restore();
    }
  },
);

Deno.test(
  "unassign_from_issues throws when the authenticated user cannot be resolved",
  async () => {
    const restore = mockGraphqlFetch({ data: { currentUser: null } });
    try {
      const { context } = createModelTestContext({
        globalArgs: TEST_GLOBAL_ARGS,
      });
      await assertRejects(
        () =>
          model.methods.unassign_from_issues.execute(
            { project: "group/proj", iids: [1] },
            context as unknown as Parameters<
              typeof model.methods.unassign_from_issues.execute
            >[1],
          ),
        Error,
        "could not resolve the authenticated user",
      );
    } finally {
      restore();
    }
  },
);

Deno.test(
  "unassign_from_issues records per-issue failures and still writes a result",
  async () => {
    const original = globalThis.fetch;
    globalThis.fetch = (_input: string | URL | Request, init?: RequestInit) => {
      const parsed = JSON.parse((init?.body as string) ?? "{}");
      const iid = parsed?.variables?.iid;
      const payload = iid === "20" ? { data: { issueSetAssignees: null } } : {
        data: {
          issueSetAssignees: {
            issue: {
              iid: 10,
              assignees: { nodes: [{ username: "keeper" }] },
            },
            errors: [],
          },
        },
      };
      return Promise.resolve(
        new Response(JSON.stringify(payload), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
    };
    try {
      const { context, getWrittenResources } = createModelTestContext({
        globalArgs: TEST_GLOBAL_ARGS,
      });
      await model.methods.unassign_from_issues.execute(
        { project: "group/proj", iids: [10, 20], username: "operator" },
        context as unknown as Parameters<
          typeof model.methods.unassign_from_issues.execute
        >[1],
      );
      const data = getWrittenResources()[0].data as {
        results: Array<{ iid: number; remainingAssignees: string[] }>;
        failed: Array<{ iid: number; error: string }>;
      };
      assertEquals(data.results.map((r) => r.iid), [10]);
      assertEquals(data.results[0].remainingAssignees, ["keeper"]);
      assertEquals(data.failed.map((f) => f.iid), [20]);
      assertEquals(data.failed[0].error.length > 0, true);
    } finally {
      globalThis.fetch = original;
    }
  },
);

Deno.test("list_issue_discussions hoists fields, drops system-only threads", async () => {
  const restore = mockGraphqlFetch({
    data: {
      project: {
        issue: {
          discussions: {
            nodes: [
              {
                id: "gid://gitlab/Discussion/aaa",
                resolvable: false,
                resolved: false,
                resolvedBy: null,
                notes: {
                  nodes: [
                    {
                      id: "gid://gitlab/Note/101",
                      system: false,
                      body: "needs more detail",
                      createdAt: "2026-07-10T00:00:00Z",
                      author: { username: "operator" },
                      position: null,
                    },
                  ],
                },
              },
              {
                id: "gid://gitlab/Discussion/bbb",
                resolvable: false,
                resolved: false,
                resolvedBy: null,
                notes: {
                  nodes: [
                    {
                      id: "gid://gitlab/Note/9",
                      system: true,
                      body: "changed the description",
                      createdAt: "2026-07-10T00:00:00Z",
                      author: { username: "someone" },
                      position: null,
                    },
                  ],
                },
              },
            ],
            pageInfo: { hasNextPage: false },
          },
        },
      },
    },
  });
  try {
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await model.methods.list_issue_discussions.execute(
      { project: "group/proj", iid: 7 },
      context as any,
    );
    const resources = getWrittenResources();
    assertEquals(resources.length, 1);
    assertEquals(resources[0].specName, "issueDiscussions");
    const data = resources[0].data as {
      discussions: Array<
        { id: string; resolvable: boolean; author: string | null }
      >;
      truncated: boolean;
    };
    // System-only thread bbb is dropped; aaa remains.
    assertEquals(data.discussions.map((d) => d.id), [
      "gid://gitlab/Discussion/aaa",
    ]);
    assertEquals(data.discussions[0].resolvable, false);
    assertEquals(data.discussions[0].author, "operator");
    assertEquals(data.truncated, false);
  } finally {
    restore();
  }
});

Deno.test("list_issue_discussions falls back to note id 0 on an empty-string gid, not NaN", async () => {
  const restore = mockGraphqlFetch({
    data: {
      project: {
        issue: {
          discussions: {
            nodes: [
              {
                id: "gid://gitlab/Discussion/aaa",
                resolvable: false,
                resolved: false,
                resolvedBy: null,
                notes: {
                  nodes: [
                    {
                      id: "",
                      system: false,
                      body: "no gid available",
                      createdAt: "2026-07-10T00:00:00Z",
                      author: { username: "operator" },
                      position: null,
                    },
                  ],
                },
              },
            ],
            pageInfo: { hasNextPage: false },
          },
        },
      },
    },
  });
  try {
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await model.methods.list_issue_discussions.execute(
      { project: "group/proj", iid: 7 },
      context as any,
    );
    const data = getWrittenResources()[0].data as {
      discussions: Array<{ notes: Array<{ id: number }> }>;
    };
    assertEquals(data.discussions[0].notes[0].id, 0);
  } finally {
    restore();
  }
});

Deno.test("list_issue_discussions throws when the issue is not found", async () => {
  const restore = mockGraphqlFetch({ data: { project: { issue: null } } });
  try {
    const { context } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await assertRejects(
      () =>
        model.methods.list_issue_discussions.execute(
          { project: "group/proj", iid: 404 },
          context as any,
        ),
      Error,
      "not found",
    );
  } finally {
    restore();
  }
});

Deno.test("list_mr_notes writes notes resource via GraphQL", async () => {
  const restore = mockGraphqlFetch({
    data: {
      project: {
        mergeRequest: {
          notes: {
            nodes: [
              {
                id: "gid://gitlab/Note/10",
                body: "lgtm",
                author: { username: "a" },
                createdAt: "2026-01-01T00:00:00Z",
              },
              {
                id: "gid://gitlab/Note/11",
                body: "one nit",
                author: { username: "b" },
                createdAt: "2026-01-02T00:00:00Z",
              },
            ],
            pageInfo: { hasPreviousPage: false },
          },
        },
      },
    },
  });
  try {
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await model.methods.list_mr_notes.execute(
      { project: "org/repo", iid: 7 },
      context as any,
    );
    const resources = getWrittenResources();
    assertEquals(resources[0].name, "org~repo-mr-7");
    const data = resources[0].data as any;
    assertEquals(data.count, 2);
    assertEquals(data.noteableType, "merge_request");
    assertEquals(data.notes[0].id, 10);
  } finally {
    restore();
  }
});

Deno.test("mark_todo_done succeeds and writes no resources", async () => {
  const restore = mockGraphqlFetch({
    data: {
      todoMarkDone: {
        todo: { id: "gid://gitlab/Todo/5", state: "done" },
        errors: [],
      },
    },
  });
  try {
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    const res = await model.methods.mark_todo_done.execute(
      { todoId: "gid://gitlab/Todo/5" },
      context as any,
    );
    assertEquals(res.dataHandles.length, 0);
    assertEquals(getWrittenResources().length, 0);
  } finally {
    restore();
  }
});

Deno.test("mark_todo_done normalizes a numeric id to a Todo gid", async () => {
  let sentId = "";
  const original = globalThis.fetch;
  globalThis.fetch = (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string"
      ? input
      : input instanceof URL
      ? input.toString()
      : (input as Request).url;
    if ((init?.method ?? "GET") === "POST" && url.includes("/api/graphql")) {
      const body = init?.body ? JSON.parse(init.body as string) : {};
      sentId = body.variables?.id ?? "";
      return Promise.resolve(
        new Response(
          JSON.stringify({
            data: {
              todoMarkDone: { todo: { id: sentId, state: "done" }, errors: [] },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );
    }
    return Promise.resolve(new Response("nope", { status: 404 }));
  };
  try {
    const { context } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await model.methods.mark_todo_done.execute(
      { todoId: "2949150" },
      context as any,
    );
    assertEquals(sentId, "gid://gitlab/Todo/2949150");
  } finally {
    globalThis.fetch = original;
  }
});

Deno.test("mark_todo_done throws on mutation errors", async () => {
  const restore = mockGraphqlFetch({
    data: { todoMarkDone: { todo: null, errors: ["Todo not found"] } },
  });
  try {
    const { context } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await assertRejects(
      () =>
        model.methods.mark_todo_done.execute(
          { todoId: "gid://gitlab/Todo/9" },
          context as any,
        ),
      Error,
      "Todo not found",
    );
  } finally {
    restore();
  }
});

Deno.test("get_merge_request summarizes a non-mergeable MR", async () => {
  const restore = mockGraphqlFetch({
    data: {
      project: {
        mergeRequest: {
          iid: 2127,
          title: "Update ruby",
          state: "opened",
          draft: false,
          detailedMergeStatus: "NEED_REBASE",
          mergeable: false,
          conflicts: false,
          headPipeline: { status: "SUCCESS" },
        },
      },
    },
  });
  try {
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await model.methods.get_merge_request.execute(
      { project: "group/proj", iid: 2127 },
      context as any,
    );
    const r = getWrittenResources().find((x) => x.specName === "mergeStatus");
    assertExists(r);
    const d = r.data as any;
    assertEquals(d.mergeable, false);
    assertEquals(d.detailedMergeStatus, "NEED_REBASE");
    assertEquals(d.blockers.length, 1);
    assertEquals(d.blockers[0].includes("rebased"), true);
    assertEquals(d.summary.includes("cannot merge"), true);
  } finally {
    restore();
  }
});

Deno.test("get_merge_request reports a mergeable MR with no blockers", async () => {
  const restore = mockGraphqlFetch({
    data: {
      project: {
        mergeRequest: {
          iid: 5,
          title: "x",
          state: "opened",
          draft: false,
          sourceBranch: "feature/add-login",
          targetBranch: "main",
          webUrl: "https://git.example.org/g/p/-/merge_requests/5",
          detailedMergeStatus: "MERGEABLE",
          mergeable: true,
          conflicts: false,
          headPipeline: { status: "SUCCESS" },
        },
      },
    },
  });
  try {
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await model.methods.get_merge_request.execute(
      { project: "g/p", iid: 5 },
      context as any,
    );
    const d = getWrittenResources().find((x) => x.specName === "mergeStatus")!
      .data as any;
    assertEquals(d.mergeable, true);
    assertEquals(d.blockers.length, 0);
    assertEquals(d.summary.includes("is mergeable"), true);
    assertEquals(d.sourceBranch, "feature/add-login");
    assertEquals(d.targetBranch, "main");
    assertEquals(d.webUrl, "https://git.example.org/g/p/-/merge_requests/5");
  } finally {
    restore();
  }
});

Deno.test("get_merge_request throws when the MR is not found", async () => {
  const restore = mockGraphqlFetch({
    data: { project: { mergeRequest: null } },
  });
  try {
    const { context } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await assertRejects(
      () =>
        model.methods.get_merge_request.execute(
          { project: "g/p", iid: 9 },
          context as any,
        ),
      Error,
      "not found",
    );
  } finally {
    restore();
  }
});

// Stateful mock for rebase polling: PUT → 202; successive GET polls return the
// queued statuses (clamping to the last). Poll interval is forced to 1ms.
function rebaseFetchMock(opts: {
  polls: Array<{ rebase_in_progress: boolean; merge_error?: string | null }>;
  onPut?: (url: string) => void;
}): () => void {
  const original = globalThis.fetch;
  let idx = 0;
  const json = (body: unknown, status: number) =>
    Promise.resolve(
      new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json" },
      }),
    );
  globalThis.fetch = (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string"
      ? input
      : input instanceof URL
      ? input.toString()
      : (input as Request).url;
    const method = init?.method ?? "GET";
    if (method === "PUT" && url.includes("/rebase")) {
      opts.onPut?.(url);
      return json({ rebase_in_progress: true }, 202);
    }
    if (method === "GET" && url.includes("/merge_requests/")) {
      const step = opts.polls[Math.min(idx, opts.polls.length - 1)];
      idx++;
      return json(
        {
          rebase_in_progress: step.rebase_in_progress,
          merge_error: step.merge_error ?? null,
        },
        200,
      );
    }
    return Promise.resolve(new Response("nope", { status: 404 }));
  };
  return () => {
    globalThis.fetch = original;
  };
}

function withFastRebasePolls(): () => void {
  const prev = Deno.env.get("SWAMP_GITLAB_REBASE_POLL_MS");
  Deno.env.set("SWAMP_GITLAB_REBASE_POLL_MS", "1");
  return () => {
    if (prev === undefined) Deno.env.delete("SWAMP_GITLAB_REBASE_POLL_MS");
    else Deno.env.set("SWAMP_GITLAB_REBASE_POLL_MS", prev);
  };
}

Deno.test("rebase_merge_request reports rebased after polling through in_progress", async () => {
  const restoreEnv = withFastRebasePolls();
  const restore = rebaseFetchMock({
    polls: [
      { rebase_in_progress: true },
      { rebase_in_progress: true },
      { rebase_in_progress: false, merge_error: null },
    ],
  });
  try {
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await model.methods.rebase_merge_request.execute(
      { project: "group/proj", iid: 2127, skipCi: false },
      context as any,
    );
    const d = getWrittenResources().find((x) => x.specName === "rebaseResult")!
      .data as any;
    assertEquals(d.status, "rebased");
    assertEquals(d.mergeError, null);
  } finally {
    restore();
    restoreEnv();
  }
});

Deno.test("rebase_merge_request surfaces merge_error as an error status", async () => {
  const restoreEnv = withFastRebasePolls();
  const restore = rebaseFetchMock({
    polls: [
      { rebase_in_progress: true },
      { rebase_in_progress: false, merge_error: "conflict" },
    ],
  });
  try {
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await model.methods.rebase_merge_request.execute(
      { project: "group/proj", iid: 2223, skipCi: false },
      context as any,
    );
    const d = getWrittenResources().find((x) => x.specName === "rebaseResult")!
      .data as any;
    assertEquals(d.status, "error");
    assertEquals(d.mergeError, "conflict");
  } finally {
    restore();
    restoreEnv();
  }
});

Deno.test("rebase_merge_request reports in_progress when it never completes", async () => {
  const restoreEnv = withFastRebasePolls();
  // Always in progress → loop exhausts REBASE_MAX_POLLS and reports in_progress.
  const restore = rebaseFetchMock({ polls: [{ rebase_in_progress: true }] });
  try {
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await model.methods.rebase_merge_request.execute(
      { project: "group/proj", iid: 2127, skipCi: false },
      context as any,
    );
    const d = getWrittenResources().find((x) => x.specName === "rebaseResult")!
      .data as any;
    assertEquals(d.status, "in_progress");
  } finally {
    restore();
    restoreEnv();
  }
});

Deno.test("rebase_merge_request appends skip_ci=true when requested", async () => {
  const restoreEnv = withFastRebasePolls();
  let putUrl = "";
  const restore = rebaseFetchMock({
    polls: [{ rebase_in_progress: false, merge_error: null }],
    onPut: (u) => (putUrl = u),
  });
  try {
    const { context } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await model.methods.rebase_merge_request.execute(
      { project: "group/proj", iid: 2127, skipCi: true },
      context as any,
    );
    assertEquals(putUrl.includes("skip_ci=true"), true, `PUT url: ${putUrl}`);
  } finally {
    restore();
    restoreEnv();
  }
});

Deno.test("get_merge_request extracts the head pipeline id", async () => {
  const restore = mockGraphqlFetch({
    data: {
      project: {
        mergeRequest: {
          iid: 7,
          title: "x",
          state: "opened",
          draft: false,
          detailedMergeStatus: "CI_MUST_PASS",
          mergeable: false,
          conflicts: false,
          headPipeline: {
            id: "gid://gitlab/Ci::Pipeline/12345",
            status: "FAILED",
          },
        },
      },
    },
  });
  try {
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await model.methods.get_merge_request.execute(
      { project: "g/p", iid: 7 },
      context as any,
    );
    const d = getWrittenResources().find((x) => x.specName === "mergeStatus")!
      .data as any;
    assertEquals(d.headPipelineId, 12345);
    assertEquals(d.headPipelineStatus, "FAILED");
  } finally {
    restore();
  }
});

Deno.test("get_pipeline_jobs lists failed jobs with failure_reason", async () => {
  const pid = encodeURIComponent("group/proj");
  const restore = mockFetch({
    [`GET /api/v4/projects/${pid}/pipelines/999/jobs?per_page=100&scope=failed`]:
      {
        status: 200,
        body: [
          {
            id: 1,
            name: "lint",
            stage: "test",
            status: "failed",
            failure_reason: "script_failure",
            allow_failure: false,
            web_url: "https://x/1",
          },
          {
            id: 2,
            name: "flaky",
            stage: "test",
            status: "failed",
            failure_reason: "runner_system_failure",
            allow_failure: false,
            web_url: "https://x/2",
          },
          {
            // A success job in the response must be dropped by the scope filter.
            id: 3,
            name: "build",
            stage: "build",
            status: "success",
            failure_reason: null,
            allow_failure: false,
            web_url: "https://x/3",
          },
        ],
      },
  });
  try {
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await model.methods.get_pipeline_jobs.execute(
      { project: "group/proj", pipelineId: 999, scope: "failed" },
      context as any,
    );
    const d = getWrittenResources().find((x) => x.specName === "pipelineJobs")!
      .data as any;
    assertEquals(d.count, 2); // success job filtered out
    assertEquals(d.jobs.map((j: any) => j.id), [1, 2]);
    assertEquals(d.jobs[0].failureReason, "script_failure");
    assertEquals(d.jobs[1].failureReason, "runner_system_failure");
    assertEquals(d.truncated, false);
  } finally {
    restore();
  }
});

Deno.test("get_job_log returns the redacted tail of the trace", async () => {
  const original = globalThis.fetch;
  // 500 lines, one carries a token, ending with a newline (as real traces do)
  // — the trailing "" must not inflate the line count.
  const trace = Array.from(
    { length: 500 },
    (_, i) =>
      i === 479
        ? "Using PAT glpat-ABCDEFGHIJKLMNOPQRSTUVWXYZ012345"
        : `line ${i + 1}`,
  ).join("\n") + "\n";
  globalThis.fetch = (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string"
      ? input
      : input instanceof URL
      ? input.toString()
      : (input as Request).url;
    if ((init?.method ?? "GET") === "GET" && url.includes("/jobs/77/trace")) {
      return Promise.resolve(
        new Response(trace, {
          status: 200,
          headers: { "content-type": "text/plain" },
        }),
      );
    }
    return Promise.resolve(new Response("nope", { status: 404 }));
  };
  try {
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await model.methods.get_job_log.execute(
      { project: "group/proj", jobId: 77, tailLines: 50 },
      context as any,
    );
    const d = getWrittenResources().find((x) => x.specName === "jobLog")!
      .data as any;
    // trailing newline stripped → exactly 500 lines, tail is the last 50
    assertEquals(d.totalLines, 500);
    assertEquals(d.returnedLines, 50);
    assertEquals(d.truncated, true);
    assertEquals(d.log.split("\n").length, 50);
    assertEquals(d.log.endsWith("line 500"), true);
    // the token (which is inside the tail) is redacted
    assertEquals(d.log.includes("ABCDEFGHIJKLMNOPQRSTUVWXYZ012345"), false);
    assertEquals(d.log.includes("[REDACTED]"), true);
  } finally {
    globalThis.fetch = original;
  }
});

Deno.test("get_file parses a blob URL and returns redacted content", async () => {
  const original = globalThis.fetch;
  const content =
    "token: glpat-ABCDEFGHIJKLMNOPQRSTUVWXYZ012345\nother: fine\n";
  globalThis.fetch = (input: string | URL | Request, _init?: RequestInit) => {
    const url = typeof input === "string"
      ? input
      : input instanceof URL
      ? input.toString()
      : (input as Request).url;
    if (
      url.includes(
        "/projects/appsvc%2Faws-org/repository/files/scripts%2Fpolicy.json/raw",
      ) &&
      url.includes("ref=master")
    ) {
      return Promise.resolve(
        new Response(content, {
          status: 200,
          headers: { "content-type": "text/plain" },
        }),
      );
    }
    return Promise.resolve(new Response("nope", { status: 404 }));
  };
  try {
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await model.methods.get_file.execute(
      {
        url:
          "https://git.example.org/appsvc/aws-org/-/blob/master/scripts/policy.json",
      },
      context as any,
    );
    const d = getWrittenResources().find((x) => x.specName === "fileContent")!
      .data as any;
    assertEquals(d.project, "appsvc/aws-org");
    assertEquals(d.ref, "master");
    assertEquals(d.path, "scripts/policy.json");
    assertEquals(d.content.includes("ABCDEFGHIJKLMNOPQRSTUVWXYZ012345"), false);
    assertEquals(d.content.includes("[REDACTED]"), true);
    assertEquals(d.content.includes("other: fine"), true);
    assertEquals(d.truncated, false);
  } finally {
    globalThis.fetch = original;
  }
});

Deno.test("get_file rejects a URL whose host does not match the configured host", async () => {
  const { context } = createModelTestContext({ globalArgs: TEST_GLOBAL_ARGS });
  await assertRejects(
    () =>
      model.methods.get_file.execute(
        {
          url: "https://other.example.org/group/proj/-/blob/main/file.txt",
        },
        context as any,
      ),
    Error,
  );
});

Deno.test("get_file rejects a URL that is not a GitLab blob URL", async () => {
  const { context } = createModelTestContext({ globalArgs: TEST_GLOBAL_ARGS });
  await assertRejects(
    () =>
      model.methods.get_file.execute(
        { url: "https://git.example.org/group/proj/-/tree/main" },
        context as any,
      ),
    Error,
  );
});

Deno.test("get_file truncates content beyond the size cap", async () => {
  const original = globalThis.fetch;
  const big = "x".repeat(500_100);
  globalThis.fetch = (_input: string | URL | Request, _init?: RequestInit) => {
    return Promise.resolve(
      new Response(big, {
        status: 200,
        headers: { "content-type": "text/plain" },
      }),
    );
  };
  try {
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await model.methods.get_file.execute(
      {
        url: "https://git.example.org/group/proj/-/blob/main/big.txt",
      },
      context as any,
    );
    const d = getWrittenResources().find((x) => x.specName === "fileContent")!
      .data as any;
    assertEquals(d.truncated, true);
    assertEquals(d.content.length, 500_000);
  } finally {
    globalThis.fetch = original;
  }
});

Deno.test("get_file decodes a percent-encoded ref instead of double-encoding it", async () => {
  const original = globalThis.fetch;
  // "café" as it would appear in a browser-copied blob URL.
  const encodedRef = encodeURIComponent("café");
  let requestedUrl = "";
  globalThis.fetch = (input: string | URL | Request, _init?: RequestInit) => {
    requestedUrl = typeof input === "string"
      ? input
      : input instanceof URL
      ? input.toString()
      : (input as Request).url;
    return Promise.resolve(
      new Response("content", {
        status: 200,
        headers: { "content-type": "text/plain" },
      }),
    );
  };
  try {
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await model.methods.get_file.execute(
      {
        url: `https://git.example.org/group/proj/-/blob/${encodedRef}/f.txt`,
      },
      context as any,
    );
    // The request sent to GitLab must carry a single level of encoding for
    // "café", not the double-encoded "caf%25C3%25A9".
    assertEquals(requestedUrl.includes(`ref=${encodedRef}`), true);
    assertEquals(requestedUrl.includes("%25"), false);
    const d = getWrittenResources().find((x) => x.specName === "fileContent")!
      .data as any;
    assertEquals(d.ref, "café");
  } finally {
    globalThis.fetch = original;
  }
});

Deno.test("get_file disambiguates a ref containing slashes by probing candidates", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = (input: string | URL | Request, _init?: RequestInit) => {
    const url = typeof input === "string"
      ? input
      : input instanceof URL
      ? input.toString()
      : (input as Request).url;
    // Only the longer ref candidate ("feat/my-feature") actually exists;
    // the shorter candidate ("feat" as ref, "my-feature/README.md" as path)
    // must 404 so the method falls through to the correct split.
    if (
      url.includes("/repository/files/README.md/raw") &&
      url.includes(`ref=${encodeURIComponent("feat/my-feature")}`)
    ) {
      return Promise.resolve(
        new Response("hello", {
          status: 200,
          headers: { "content-type": "text/plain" },
        }),
      );
    }
    return Promise.resolve(new Response("nope", { status: 404 }));
  };
  try {
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await model.methods.get_file.execute(
      {
        url:
          "https://git.example.org/group/proj/-/blob/feat/my-feature/README.md",
      },
      context as any,
    );
    const d = getWrittenResources().find((x) => x.specName === "fileContent")!
      .data as any;
    assertEquals(d.ref, "feat/my-feature");
    assertEquals(d.path, "README.md");
    assertEquals(d.content, "hello");
  } finally {
    globalThis.fetch = original;
  }
});

Deno.test("get_file throws when no ref/path split resolves against the API", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = (_input: string | URL | Request, _init?: RequestInit) => {
    return Promise.resolve(new Response("nope", { status: 404 }));
  };
  try {
    const { context } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await assertRejects(
      () =>
        model.methods.get_file.execute(
          {
            url:
              "https://git.example.org/group/proj/-/blob/nonexistent/file.txt",
          },
          context as any,
        ),
      Error,
    );
  } finally {
    globalThis.fetch = original;
  }
});

Deno.test("get_file throws a descriptive error on a malformed percent-encoding in the URL", async () => {
  // A literal "%" not followed by two hex digits (e.g. a real filename like
  // "100%complete.md") makes decodeURIComponent throw a bare URIError.
  // No fetch should even happen — parsing fails before any network call.
  const { context } = createModelTestContext({
    globalArgs: TEST_GLOBAL_ARGS,
  });
  await assertRejects(
    () =>
      model.methods.get_file.execute(
        {
          url: "https://git.example.org/group/proj/-/blob/main/100%complete.md",
        },
        context as any,
      ),
    Error,
    "Malformed percent-encoding",
  );
});

Deno.test("get_file writes collision-resistant instance names for distinct project/ref/path triples", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = (_input: string | URL | Request, _init?: RequestInit) => {
    return Promise.resolve(
      new Response("content", {
        status: 200,
        headers: { "content-type": "text/plain" },
      }),
    );
  };
  try {
    const { context: ctxA, getWrittenResources: writtenA } =
      createModelTestContext({ globalArgs: TEST_GLOBAL_ARGS });
    await model.methods.get_file.execute(
      { url: "https://git.example.org/foo-bar/-/blob/baz/qux.txt" },
      ctxA as any,
    );
    const nameA = writtenA().find((x) => x.specName === "fileContent")!.name;

    const { context: ctxB, getWrittenResources: writtenB } =
      createModelTestContext({ globalArgs: TEST_GLOBAL_ARGS });
    await model.methods.get_file.execute(
      { url: "https://git.example.org/foo/-/blob/bar-baz/qux.txt" },
      ctxB as any,
    );
    const nameB = writtenB().find((x) => x.specName === "fileContent")!.name;

    assertEquals(nameA === nameB, false);
  } finally {
    globalThis.fetch = original;
  }
});

Deno.test("get_file truncates multi-byte UTF-8 content on a codepoint boundary", async () => {
  const original = globalThis.fetch;
  // "é" is 2 bytes in UTF-8 (0xC3 0xA9). Pad so the 500,000-byte cap lands
  // exactly between the lead byte and its continuation byte.
  const padding = "a".repeat(500_000 - 1);
  const body = padding + "é";
  globalThis.fetch = (_input: string | URL | Request, _init?: RequestInit) => {
    return Promise.resolve(
      new Response(body, {
        status: 200,
        headers: { "content-type": "text/plain" },
      }),
    );
  };
  try {
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await model.methods.get_file.execute(
      { url: "https://git.example.org/group/proj/-/blob/main/f.txt" },
      context as any,
    );
    const d = getWrittenResources().find((x) => x.specName === "fileContent")!
      .data as any;
    assertEquals(d.truncated, true);
    // The dangling lead byte of "é" must be dropped whole, not decoded into
    // a replacement character (U+FFFD).
    assertEquals(d.content, padding);
    assertEquals(d.content.includes("�"), false);
  } finally {
    globalThis.fetch = original;
  }
});

Deno.test("get_file does not leak a replacement character when the network cap lands mid-codepoint and redaction hides it from the final trim", async () => {
  const original = globalThis.fetch;
  // Credential near the front shrinks by 6 bytes on redaction, dropping the
  // final re-encoded length under MAX_FILE_BYTES (500,000) even though the
  // network read cap (500,004) landed exactly on the lead byte of a 2-byte
  // "é" (0xC3 0xA9), with its continuation byte cut off. If the network-side
  // decode doesn't trim that dangling lead byte itself, the resulting U+FFFD
  // survives (the final MAX_FILE_BYTES trim never runs, since the shrunk
  // content is already under the cap) and ends up in stored content.
  const credential = "AKIA" + "B".repeat(16) + "\n"; // 21 bytes
  const leadBytePos = 500_004 - 1;
  const fillerLen = leadBytePos - credential.length;
  const body = new Uint8Array(500_010);
  body.set(new TextEncoder().encode(credential), 0);
  body.fill(0x78, credential.length, credential.length + fillerLen);
  body[leadBytePos] = 0xc3; // dangling lead byte of "é", cut off by the cap
  body[leadBytePos + 1] = 0xa9; // continuation byte, past the network cap
  globalThis.fetch = (_input: string | URL | Request, _init?: RequestInit) => {
    return Promise.resolve(
      new Response(body, {
        status: 200,
        headers: { "content-type": "text/plain" },
      }),
    );
  };
  try {
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await model.methods.get_file.execute(
      { url: "https://git.example.org/group/proj/-/blob/main/config.txt" },
      context as any,
    );
    const d = getWrittenResources().find((x) => x.specName === "fileContent")!
      .data as any;
    assertEquals(d.content.includes("�"), false);
    assertEquals(d.truncated, true);
  } finally {
    globalThis.fetch = original;
  }
});

Deno.test("get_file does not corrupt a complete non-UTF-8 file whose last byte looks like a UTF-8 lead byte", async () => {
  const original = globalThis.fetch;
  // "caf" followed by a raw 0xE9 (Latin-1 "é", not the 2-byte UTF-8 form).
  // The file is complete — nowhere near the size cap — so the trailing
  // 0xE9 is genuine content, not a network-cut dangling lead byte. Trimming
  // it on a UTF-8 heuristic would silently drop a real byte from a file
  // that was never truncated.
  const body = new Uint8Array([0x63, 0x61, 0x66, 0xe9]);
  globalThis.fetch = (_input: string | URL | Request, _init?: RequestInit) => {
    return Promise.resolve(
      new Response(body, {
        status: 200,
        headers: { "content-type": "text/plain" },
      }),
    );
  };
  try {
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await model.methods.get_file.execute(
      { url: "https://git.example.org/group/proj/-/blob/main/legacy.txt" },
      context as any,
    );
    const d = getWrittenResources().find((x) => x.specName === "fileContent")!
      .data as any;
    assertEquals(d.truncated, false);
    assertEquals(d.content.length, 4);
  } finally {
    globalThis.fetch = original;
  }
});

Deno.test("get_file logs a warning and uses the shortest ref when multiple candidates resolve", async () => {
  const original = globalThis.fetch;
  // Both "feat" (with path "my-feature/README.md") and "feat/my-feature"
  // (with path "README.md") resolve — e.g. a branch and a tag sharing a
  // slash-containing name. The shortest-ref candidate must win.
  globalThis.fetch = (input: string | URL | Request, _init?: RequestInit) => {
    const url = typeof input === "string"
      ? input
      : input instanceof URL
      ? input.toString()
      : (input as Request).url;
    // Exact-match (not includes) the query value — "ref=feat" is a substring
    // of "ref=feat%2Fmy-feature", so a loose match would make both
    // candidates resolve to this same branch and defeat the test.
    if (url.endsWith(`ref=${encodeURIComponent("feat")}`)) {
      return Promise.resolve(
        new Response("short-ref-content", {
          status: 200,
          headers: { "content-type": "text/plain" },
        }),
      );
    }
    return Promise.resolve(
      new Response("long-ref-content", {
        status: 200,
        headers: { "content-type": "text/plain" },
      }),
    );
  };
  try {
    const { context, getWrittenResources, getLogsByLevel } =
      createModelTestContext({ globalArgs: TEST_GLOBAL_ARGS });
    await model.methods.get_file.execute(
      {
        url:
          "https://git.example.org/group/proj/-/blob/feat/my-feature/README.md",
      },
      context as any,
    );
    const d = getWrittenResources().find((x) => x.specName === "fileContent")!
      .data as any;
    assertEquals(d.ref, "feat");
    assertEquals(d.path, "my-feature/README.md");
    assertEquals(d.content, "short-ref-content");
    const warnLogs = getLogsByLevel("warning");
    assertEquals(
      warnLogs.some((l: any) => l.message.includes("Ambiguous ref/path")),
      true,
    );
  } finally {
    globalThis.fetch = original;
  }
});

Deno.test("get_file bounds the number of ref/path candidates probed for a deep path", async () => {
  const original = globalThis.fetch;
  let requestCount = 0;
  globalThis.fetch = (_input: string | URL | Request, _init?: RequestInit) => {
    requestCount++;
    return Promise.resolve(new Response("nope", { status: 404 }));
  };
  try {
    const { context } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    // 30 path segments after /-/blob/ would otherwise probe 29 candidates;
    // the cap must stop it far short of that.
    const deepPath = Array.from({ length: 30 }, (_, i) => `seg${i}`).join("/");
    await assertRejects(
      () =>
        model.methods.get_file.execute(
          { url: `https://git.example.org/group/proj/-/blob/${deepPath}` },
          context as any,
        ),
      Error,
    );
    assertEquals(requestCount <= 10, true);
  } finally {
    globalThis.fetch = original;
  }
});

Deno.test("get_file keeps probing after a non-404 error on an earlier candidate", async () => {
  const original = globalThis.fetch;
  // The short-ref candidate ("feat" / "my-feature/README.md") errors with a
  // 422 instead of a clean 404 (e.g. GitLab rejecting a malformed ref); the
  // longer, correct split ("feat/my-feature" / "README.md") must still be
  // tried and win.
  globalThis.fetch = (input: string | URL | Request, _init?: RequestInit) => {
    const url = typeof input === "string"
      ? input
      : input instanceof URL
      ? input.toString()
      : (input as Request).url;
    if (url.endsWith(`ref=${encodeURIComponent("feat")}`)) {
      return Promise.resolve(new Response("bad ref", { status: 422 }));
    }
    return Promise.resolve(
      new Response("hello", {
        status: 200,
        headers: { "content-type": "text/plain" },
      }),
    );
  };
  try {
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await model.methods.get_file.execute(
      {
        url:
          "https://git.example.org/group/proj/-/blob/feat/my-feature/README.md",
      },
      context as any,
    );
    const d = getWrittenResources().find((x) => x.specName === "fileContent")!
      .data as any;
    assertEquals(d.ref, "feat/my-feature");
    assertEquals(d.path, "README.md");
    assertEquals(d.content, "hello");
  } finally {
    globalThis.fetch = original;
  }
});

Deno.test("get_file surfaces the last error when every candidate fails non-404", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = (_input: string | URL | Request, _init?: RequestInit) => {
    return Promise.resolve(new Response("server exploded", { status: 500 }));
  };
  try {
    const { context } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await assertRejects(
      () =>
        model.methods.get_file.execute(
          { url: "https://git.example.org/group/proj/-/blob/main/f.txt" },
          context as any,
        ),
      Error,
      "500",
    );
  } finally {
    globalThis.fetch = original;
  }
});

Deno.test("get_file rejects binary content (a NUL byte) instead of decoding it as text", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = (_input: string | URL | Request, _init?: RequestInit) => {
    // Real PNG bytes: magic header followed by an IHDR chunk whose length
    // field is mostly zero bytes — representative of the NUL bytes that
    // show up early in essentially every binary format.
    return Promise.resolve(
      new Response(
        new Uint8Array([
          0x89,
          0x50,
          0x4e,
          0x47,
          0x0d,
          0x0a,
          0x1a,
          0x0a,
          0x00,
          0x00,
          0x00,
          0x0d,
          0x49,
          0x48,
          0x44,
          0x52,
        ]),
        {
          status: 200,
          headers: { "content-type": "image/png" },
        },
      ),
    );
  };
  try {
    const { context } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await assertRejects(
      () =>
        model.methods.get_file.execute(
          { url: "https://git.example.org/group/proj/-/blob/main/logo.png" },
          context as any,
        ),
      Error,
      "binary content detected",
    );
  } finally {
    globalThis.fetch = original;
  }
});

Deno.test("get_file accepts a text file served with an unhelpful Content-Type (e.g. Dockerfile as application/octet-stream)", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = (_input: string | URL | Request, _init?: RequestInit) => {
    return Promise.resolve(
      new Response(`FROM alpine\nRUN echo hi\n`, {
        status: 200,
        headers: { "content-type": "application/octet-stream" },
      }),
    );
  };
  try {
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await model.methods.get_file.execute(
      { url: "https://git.example.org/group/proj/-/blob/main/Dockerfile" },
      context as any,
    );
    const d = getWrittenResources().find((x) => x.specName === "fileContent")!
      .data as any;
    assertEquals(d.content, "FROM alpine\nRUN echo hi\n");
  } finally {
    globalThis.fetch = original;
  }
});

Deno.test("get_file warns when a binary candidate is skipped even though another split resolves as text", async () => {
  const original = globalThis.fetch;
  // The short-ref candidate ("feat" / "my-feature/logo.png") is a real
  // binary file; the correct long-ref split ("feat/my-feature" / "logo.png")
  // happens to resolve as text. The binary candidate must not be silently
  // dropped — a warning should note it was skipped.
  globalThis.fetch = (input: string | URL | Request, _init?: RequestInit) => {
    const url = typeof input === "string"
      ? input
      : input instanceof URL
      ? input.toString()
      : (input as Request).url;
    if (url.endsWith(`ref=${encodeURIComponent("feat")}`)) {
      return Promise.resolve(
        new Response(new Uint8Array([0x00, 0x01, 0x02, 0x03]), {
          status: 200,
          headers: { "content-type": "application/octet-stream" },
        }),
      );
    }
    return Promise.resolve(
      new Response("hello", {
        status: 200,
        headers: { "content-type": "text/plain" },
      }),
    );
  };
  try {
    const { context, getWrittenResources, getLogsByLevel } =
      createModelTestContext({ globalArgs: TEST_GLOBAL_ARGS });
    await model.methods.get_file.execute(
      {
        url:
          "https://git.example.org/group/proj/-/blob/feat/my-feature/logo.png",
      },
      context as any,
    );
    const d = getWrittenResources().find((x) => x.specName === "fileContent")!
      .data as any;
    assertEquals(d.ref, "feat/my-feature");
    assertEquals(d.content, "hello");
    const warnLogs = getLogsByLevel("warning");
    assertEquals(
      warnLogs.some((l: any) => l.message.includes("Skipped binary content")),
      true,
    );
  } finally {
    globalThis.fetch = original;
  }
});

Deno.test("get_file surfaces the binary-content error over a later candidate's unrelated failure", async () => {
  const original = globalThis.fetch;
  // The short-ref candidate resolves as binary; the long-ref candidate
  // fails with an unrelated 500. The binary error is more useful (the
  // target file was found, it's just an unsupported type) and must win.
  globalThis.fetch = (input: string | URL | Request, _init?: RequestInit) => {
    const url = typeof input === "string"
      ? input
      : input instanceof URL
      ? input.toString()
      : (input as Request).url;
    if (url.endsWith(`ref=${encodeURIComponent("feat")}`)) {
      return Promise.resolve(
        new Response(new Uint8Array([0x00, 0x01, 0x02, 0x03]), {
          status: 200,
          headers: { "content-type": "application/octet-stream" },
        }),
      );
    }
    return Promise.resolve(new Response("server exploded", { status: 500 }));
  };
  try {
    const { context } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await assertRejects(
      () =>
        model.methods.get_file.execute(
          {
            url:
              "https://git.example.org/group/proj/-/blob/feat/my-feature/logo.png",
          },
          context as any,
        ),
      Error,
      "binary content detected",
    );
  } finally {
    globalThis.fetch = original;
  }
});

Deno.test("get_file reports truncated even when redaction shrinks content below the cap", async () => {
  const original = globalThis.fetch;
  // A file larger than the network read cap (500,004 bytes), with a
  // credential near the start that redaction shrinks by 6 bytes (AKIA + 16
  // chars -> "AKIA[REDACTED]"). If `truncated` were derived only from the
  // post-redaction length, this would shrink to 499,998 bytes — under the
  // 500,000-byte cap — and falsely report truncated=false despite real file
  // data being dropped at the network layer.
  // A trailing non-word byte is required after the credential so the
  // regex's \b boundary actually matches — filler made of word characters
  // (e.g. "x") right up against "...BBBB" would suppress the match entirely
  // and make redactSecrets a no-op, hiding the scenario this test targets.
  const credential = "AKIA" + "B".repeat(16) + "\n";
  const filler = new Uint8Array(500_010 - credential.length).fill(0x78);
  const body = new Uint8Array(500_010);
  body.set(new TextEncoder().encode(credential), 0);
  body.set(filler, credential.length);
  globalThis.fetch = (_input: string | URL | Request, _init?: RequestInit) => {
    return Promise.resolve(
      new Response(body, {
        status: 200,
        headers: { "content-type": "text/plain" },
      }),
    );
  };
  try {
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await model.methods.get_file.execute(
      { url: "https://git.example.org/group/proj/-/blob/main/config.txt" },
      context as any,
    );
    const d = getWrittenResources().find((x) => x.specName === "fileContent")!
      .data as any;
    assertEquals(d.truncated, true);
  } finally {
    globalThis.fetch = original;
  }
});

Deno.test("get_file does not buffer an unbounded response body before truncating", async () => {
  const original = globalThis.fetch;
  const CHUNK = new Uint8Array(1024).fill(0x61); // 1KB of "a"
  let chunksServed = 0;
  globalThis.fetch = (_input: string | URL | Request, _init?: RequestInit) => {
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        // Never signals done — a real oversized/streaming file. If the
        // client buffered the whole body before truncating, this would
        // hang (or exhaust memory) instead of completing.
        chunksServed++;
        controller.enqueue(CHUNK);
      },
    });
    return Promise.resolve(
      new Response(stream, {
        status: 200,
        headers: { "content-type": "text/plain" },
      }),
    );
  };
  try {
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await model.methods.get_file.execute(
      { url: "https://git.example.org/group/proj/-/blob/main/huge.txt" },
      context as any,
    );
    const d = getWrittenResources().find((x) => x.specName === "fileContent")!
      .data as any;
    assertEquals(d.truncated, true);
    assertEquals(d.content.length, 500_000);
    // 500,004 bytes / 1KB chunks needs ~489 pulls; bounded reading must stop
    // far short of thousands of pulls that an unbounded read would allow.
    assertEquals(chunksServed < 1000, true);
  } finally {
    globalThis.fetch = original;
  }
});

Deno.test("get_merge_request handles an MR with no head pipeline", async () => {
  const restore = mockGraphqlFetch({
    data: {
      project: {
        mergeRequest: {
          iid: 8,
          title: "x",
          state: "opened",
          draft: false,
          detailedMergeStatus: "MERGEABLE",
          mergeable: true,
          conflicts: false,
          headPipeline: null,
        },
      },
    },
  });
  try {
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await model.methods.get_merge_request.execute(
      { project: "g/p", iid: 8 },
      context as any,
    );
    const d = getWrittenResources().find((x) => x.specName === "mergeStatus")!
      .data as any;
    assertEquals(d.headPipelineId, null);
    assertEquals(d.headPipelineStatus, null);
  } finally {
    restore();
  }
});

Deno.test("retry_job surfaces a non-retryable job error", async () => {
  const pid = encodeURIComponent("group/proj");
  const restore = mockFetch({
    [`POST /api/v4/projects/${pid}/jobs/5/retry`]: {
      status: 403,
      body: { message: "403 Forbidden" },
    },
  });
  try {
    const { context } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await assertRejects(
      () =>
        model.methods.retry_job.execute(
          { project: "group/proj", jobId: 5 },
          context as any,
        ),
      Error,
      "403",
    );
  } finally {
    restore();
  }
});

Deno.test("retry_job returns the new job id and status", async () => {
  const pid = encodeURIComponent("group/proj");
  const restore = mockFetch({
    [`POST /api/v4/projects/${pid}/jobs/1/retry`]: {
      status: 201,
      body: { id: 42, status: "pending" },
    },
  });
  try {
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await model.methods.retry_job.execute(
      { project: "group/proj", jobId: 1 },
      context as any,
    );
    const d = getWrittenResources().find((x) => x.specName === "retryResult")!
      .data as any;
    assertEquals(d.kind, "job");
    assertEquals(d.id, 1);
    assertEquals(d.newJobId, 42);
    assertEquals(d.status, "pending");
  } finally {
    restore();
  }
});

Deno.test("retry_pipeline records the pipeline retry", async () => {
  const pid = encodeURIComponent("group/proj");
  const restore = mockFetch({
    [`GET /api/v4/projects/${pid}/pipelines/999/jobs?per_page=100&scope=failed`]:
      { status: 200, body: [{ id: 7, status: "failed" }] },
    [`GET /api/v4/projects/${pid}/pipelines/999/bridges?per_page=100`]: {
      status: 200,
      body: [],
    },
    [`POST /api/v4/projects/${pid}/pipelines/999/retry`]: {
      status: 201,
      body: { id: 999, status: "running" },
    },
  });
  try {
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await model.methods.retry_pipeline.execute(
      { project: "group/proj", pipelineId: 999 },
      context as any,
    );
    const d = getWrittenResources().find((x) => x.specName === "retryResult")!
      .data as any;
    assertEquals(d.kind, "pipeline");
    assertEquals(d.id, 999);
    assertEquals(d.status, "running");
    assertEquals(d.retriedJobIds, []);
  } finally {
    restore();
  }
});

Deno.test("retry_pipeline retries failed jobs in child and grandchild pipelines", async () => {
  const pid = encodeURIComponent("group/proj");
  const base = `/api/v4/projects/${pid}`;
  const restore = mockFetch({
    [`GET ${base}/pipelines/1/jobs?per_page=100&scope=failed`]: {
      status: 200,
      body: [],
    },
    [`GET ${base}/pipelines/1/bridges?per_page=100`]: {
      status: 200,
      body: [{ downstream_pipeline: { id: 2, project_id: null } }],
    },
    [`GET ${base}/pipelines/2/jobs?per_page=100&scope=failed`]: {
      status: 200,
      body: [],
    },
    [`GET ${base}/pipelines/2/bridges?per_page=100`]: {
      status: 200,
      body: [{ downstream_pipeline: { id: 3 } }],
    },
    [`GET ${base}/pipelines/3/jobs?per_page=100&scope=failed`]: {
      status: 200,
      body: [{ id: 30, status: "failed" }],
    },
    [`GET ${base}/pipelines/3/bridges?per_page=100`]: {
      status: 200,
      body: [],
    },
    [`POST ${base}/jobs/30/retry`]: {
      status: 201,
      body: { id: 31, status: "pending" },
    },
  });
  try {
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await model.methods.retry_pipeline.execute(
      { project: "group/proj", pipelineId: 1 },
      context as any,
    );
    const d = getWrittenResources().find((x) => x.specName === "retryResult")!
      .data as any;
    assertEquals(d.retriedJobIds, [31]);
    // The root pipeline had nothing to retry, so there is no pipeline status.
    assertEquals(d.status, "");
  } finally {
    restore();
  }
});

Deno.test("retry_pipeline fails when nothing in the chain can be retried", async () => {
  const pid = encodeURIComponent("group/proj");
  const base = `/api/v4/projects/${pid}`;
  const restore = mockFetch({
    [`GET ${base}/pipelines/1/jobs?per_page=100&scope=failed`]: {
      status: 200,
      body: [],
    },
    [`GET ${base}/pipelines/1/bridges?per_page=100`]: {
      status: 200,
      body: [],
    },
  });
  try {
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await assertRejects(
      () =>
        model.methods.retry_pipeline.execute(
          { project: "group/proj", pipelineId: 1 },
          context as any,
        ),
      Error,
      "no failed jobs",
    );
    assertEquals(getWrittenResources().length, 0);
  } finally {
    restore();
  }
});

Deno.test("retry_pipeline records partial progress when a job retry fails", async () => {
  const pid = encodeURIComponent("group/proj");
  const base = `/api/v4/projects/${pid}`;
  const restore = mockFetch({
    [`GET ${base}/pipelines/1/jobs?per_page=100&scope=failed`]: {
      status: 200,
      body: [],
    },
    [`GET ${base}/pipelines/1/bridges?per_page=100`]: {
      status: 200,
      body: [{ downstream_pipeline: { id: 2 } }],
    },
    [`GET ${base}/pipelines/2/jobs?per_page=100&scope=failed`]: {
      status: 200,
      body: [
        { id: 20, status: "failed", allow_failure: true },
        { id: 21, status: "failed", allow_failure: true },
        { id: 22, status: "failed" },
        { id: 23, status: "failed" },
      ],
    },
    [`GET ${base}/pipelines/2/bridges?per_page=100`]: {
      status: 200,
      body: [],
    },
    [`POST ${base}/jobs/22/retry`]: { status: 201, body: { id: 220 } },
    [`POST ${base}/jobs/23/retry`]: { status: 403, body: { message: "no" } },
  });
  try {
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await assertRejects(
      () =>
        model.methods.retry_pipeline.execute(
          { project: "group/proj", pipelineId: 1 },
          context as any,
        ),
      Error,
      "job 23",
    );
    const d = getWrittenResources().find((x) => x.specName === "retryResult")!
      .data as any;
    assertEquals(d.retriedJobIds, [220]);
    assertEquals(d.failedRetries.length, 1);
  } finally {
    restore();
  }
});

Deno.test("retry_pipeline still retries the root when a downstream project is unreadable", async () => {
  const pid = encodeURIComponent("group/proj");
  const base = `/api/v4/projects/${pid}`;
  const restore = mockFetch({
    [`GET ${base}/pipelines/1/jobs?per_page=100&scope=failed`]: {
      status: 200,
      body: [{ id: 5, status: "failed" }],
    },
    [`GET ${base}/pipelines/1/bridges?per_page=100`]: {
      status: 200,
      body: [{ downstream_pipeline: { id: 2, project_id: 999 } }],
    },
    [`POST ${base}/pipelines/1/retry`]: {
      status: 201,
      body: { id: 1, status: "running" },
    },
  });
  try {
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await assertRejects(
      () =>
        model.methods.retry_pipeline.execute(
          { project: "group/proj", pipelineId: 1 },
          context as any,
        ),
      Error,
      "pipeline 2",
    );
    const d = getWrittenResources().find((x) => x.specName === "retryResult")!
      .data as any;
    assertEquals(d.status, "running");
    assertEquals(d.failedRetries.length >= 1, true);
  } finally {
    restore();
  }
});

Deno.test("retry_pipeline retries a failed root bridge and flags truncation", async () => {
  const pid = encodeURIComponent("group/proj");
  const base = `/api/v4/projects/${pid}`;
  const restore = mockFetch({
    [`GET ${base}/pipelines/1/jobs?per_page=100&scope=failed`]: {
      status: 200,
      body: [],
    },
    [`GET ${base}/pipelines/1/bridges?per_page=100`]: {
      status: 200,
      body: [{ status: "failed", downstream_pipeline: null }],
      headers: { "x-next-page": "2" },
    },
    [`POST ${base}/pipelines/1/retry`]: {
      status: 201,
      body: { id: 1, status: "running" },
    },
  });
  try {
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await model.methods.retry_pipeline.execute(
      { project: "group/proj", pipelineId: 1 },
      context as any,
    );
    const d = getWrittenResources().find((x) => x.specName === "retryResult")!
      .data as any;
    assertEquals(d.status, "running");
    assertEquals(d.truncated, true);
  } finally {
    restore();
  }
});

Deno.test("update_mr_note sends the note gid and edits the note", async () => {
  const m = mockGraphqlCapture({
    data: {
      updateNote: {
        note: {
          id: "gid://gitlab/Note/5",
          body: "edited body",
          createdAt: "2026-01-01T00:00:00Z",
          author: { username: "operator" },
        },
        errors: [],
      },
    },
  });
  try {
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await model.methods.update_mr_note.execute(
      { project: "group/proj", iid: 2156, noteId: 5, body: "edited body" },
      context as any,
    );
    assertEquals(m.vars().id, "gid://gitlab/Note/5");
    assertEquals(m.vars().body, "edited body");
    const d = getWrittenResources().find((x) => x.specName === "notes")!
      .data as any;
    assertEquals(d.notes[0].id, 5);
    assertEquals(d.notes[0].body, "edited body");
    assertEquals(d.noteableType, "merge_request");
  } finally {
    m.restore();
  }
});

Deno.test("delete_mr_note sends the note gid and records deletion", async () => {
  const m = mockGraphqlCapture({
    data: { destroyNote: { note: { id: "gid://gitlab/Note/5" }, errors: [] } },
  });
  try {
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await model.methods.delete_mr_note.execute(
      { project: "group/proj", iid: 2156, noteId: 5 },
      context as any,
    );
    assertEquals(m.vars().id, "gid://gitlab/Note/5");
    const d = getWrittenResources().find((x) => x.specName === "noteDeleted")!
      .data as any;
    assertEquals(d.deleted, true);
    assertEquals(d.noteId, 5);
  } finally {
    m.restore();
  }
});

Deno.test("set_mr_assignees sends usernames with REPLACE and records result", async () => {
  const m = mockGraphqlCapture({
    data: {
      mergeRequestSetAssignees: {
        mergeRequest: {
          iid: "2156",
          assignees: { nodes: [{ username: "operator" }] },
        },
        errors: [],
      },
    },
  });
  try {
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await model.methods.set_mr_assignees.execute(
      { project: "group/proj", iid: 2156, usernames: ["operator"] },
      context as any,
    );
    assertEquals(m.vars().usernames, ["operator"]);
    assertEquals(m.vars().projectPath, "group/proj");
    const d = getWrittenResources().find((x) => x.specName === "mrAssignees")!
      .data as any;
    assertEquals(d.assignees, ["operator"]);
  } finally {
    m.restore();
  }
});

Deno.test("set_mr_assignees with an empty list sends [] to unassign", async () => {
  const m = mockGraphqlCapture({
    data: {
      mergeRequestSetAssignees: {
        mergeRequest: { iid: "2156", assignees: { nodes: [] } },
        errors: [],
      },
    },
  });
  try {
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await model.methods.set_mr_assignees.execute(
      { project: "group/proj", iid: 2156, usernames: [] },
      context as any,
    );
    assertEquals(m.vars().usernames, []);
    const d = getWrittenResources().find((x) => x.specName === "mrAssignees")!
      .data as any;
    assertEquals(d.assignees, []);
  } finally {
    m.restore();
  }
});

Deno.test("set_mr_assignees throws when a requested user was not assigned", async () => {
  // GitLab silently omits an unknown user (no error) — the method must catch it.
  const m = mockGraphqlCapture({
    data: {
      mergeRequestSetAssignees: {
        mergeRequest: { iid: "2156", assignees: { nodes: [] } },
        errors: [],
      },
    },
  });
  try {
    const { context } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await assertRejects(
      () =>
        model.methods.set_mr_assignees.execute(
          { project: "group/proj", iid: 2156, usernames: ["ghost"] },
          context as any,
        ),
      Error,
      "did not assign ghost",
    );
  } finally {
    m.restore();
  }
});

Deno.test("delete_mr_note throws on a null payload (permission denied)", async () => {
  // GitLab returns { destroyNote: null } when the caller can't delete the note.
  const restore = mockGraphqlFetch({ data: { destroyNote: null } });
  try {
    const { context } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await assertRejects(
      () =>
        model.methods.delete_mr_note.execute(
          { project: "group/proj", iid: 2156, noteId: 9999 },
          context as any,
        ),
      Error,
      "not found or permission denied",
    );
  } finally {
    restore();
  }
});

Deno.test("update_mr_note throws on a null payload (permission denied)", async () => {
  const restore = mockGraphqlFetch({ data: { updateNote: null } });
  try {
    const { context } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await assertRejects(
      () =>
        model.methods.update_mr_note.execute(
          { project: "group/proj", iid: 2156, noteId: 9999, body: "x" },
          context as any,
        ),
      Error,
      "not found or permission denied",
    );
  } finally {
    restore();
  }
});

Deno.test("set_mr_assignees matches usernames case-insensitively", async () => {
  // Request "DevUser"; GitLab returns lowercase "devuser" — must NOT throw.
  const restore = mockGraphqlFetch({
    data: {
      mergeRequestSetAssignees: {
        mergeRequest: {
          iid: "2156",
          assignees: { nodes: [{ username: "devuser" }] },
        },
        errors: [],
      },
    },
  });
  try {
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await model.methods.set_mr_assignees.execute(
      { project: "group/proj", iid: 2156, usernames: ["DevUser"] },
      context as any,
    );
    const d = getWrittenResources().find((x) => x.specName === "mrAssignees")!
      .data as any;
    assertEquals(d.assignees, ["devuser"]);
  } finally {
    restore();
  }
});

Deno.test("create_merge_request writes mergeRequests resource via GraphQL", async () => {
  const restore = mockGraphqlFetch({
    data: {
      mergeRequestCreate: {
        mergeRequest: {
          iid: 10,
          title: "New MR",
          state: "opened",
          author: { username: "dev" },
          sourceBranch: "feature",
          targetBranch: "main",
          draft: false,
          createdAt: "2026-06-10T00:00:00Z",
          updatedAt: "2026-06-10T00:00:00Z",
          labels: { nodes: [] },
        },
        errors: [],
      },
    },
  });
  try {
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await model.methods.create_merge_request.execute(
      {
        project: "org/repo",
        title: "New MR",
        sourceBranch: "feature",
        targetBranch: "main",
        description: "",
      },
      context as any,
    );
    const resources = getWrittenResources();
    assertEquals(resources[0].name, "org~repo-created-10");
    assertEquals((resources[0].data as any).mergeRequests[0].iid, 10);
  } finally {
    restore();
  }
});

Deno.test("merge writes MR state resource (REST)", async () => {
  const restore = mockFetch({
    "PUT /api/v4/projects/org%2Frepo/merge_requests/10/merge": {
      status: 200,
      body: {
        iid: 10,
        title: "Merged MR",
        state: "merged",
        author: { username: "dev" },
        source_branch: "feature",
        target_branch: "main",
        draft: false,
        created_at: "2026-06-10T00:00:00Z",
        updated_at: "2026-06-10T00:00:00Z",
        labels: [],
      },
    },
  });
  try {
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await model.methods.merge.execute(
      { project: "org/repo", iid: 10, squash: false },
      context as any,
    );
    const resources = getWrittenResources();
    assertEquals(resources[0].name, "org~repo-merged-10");
    assertEquals((resources[0].data as any).state, "merged");
  } finally {
    restore();
  }
});

Deno.test("merge throws on error message in response body", async () => {
  const restore = mockFetch({
    "PUT /api/v4/projects/org%2Frepo/merge_requests/10/merge": {
      status: 200,
      body: { message: "Branch cannot be merged" },
    },
  });
  try {
    const { context } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await assertRejects(
      () =>
        model.methods.merge.execute(
          { project: "org/repo", iid: 10, squash: false },
          context as any,
        ),
      Error,
      "Branch cannot be merged",
    );
  } finally {
    restore();
  }
});

Deno.test("merge sends sha so GitLab only merges the expected head", async () => {
  const sha = "0123456789abcdef0123456789abcdef01234567";
  const original = globalThis.fetch;
  let sent: Record<string, unknown> | undefined;
  globalThis.fetch = (_input: any, init?: any) => {
    sent = JSON.parse(init.body);
    return Promise.resolve(
      new Response(
        JSON.stringify({
          iid: 10,
          title: "Merged MR",
          state: "merged",
          author: { username: "dev" },
          source_branch: "feature",
          target_branch: "main",
          draft: false,
          created_at: "2026-06-10T00:00:00Z",
          updated_at: "2026-06-10T00:00:00Z",
          labels: [],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
  };
  try {
    const { context } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await model.methods.merge.execute(
      { project: "org/repo", iid: 10, squash: false, sha },
      context as any,
    );
    assertEquals(sent, { squash: false, sha });
  } finally {
    globalThis.fetch = original;
  }
});

Deno.test("merge without sha sends only squash", async () => {
  const original = globalThis.fetch;
  let sent: Record<string, unknown> | undefined;
  globalThis.fetch = (_input: any, init?: any) => {
    sent = JSON.parse(init.body);
    return Promise.resolve(
      new Response(JSON.stringify({ iid: 10, state: "merged", labels: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
  };
  try {
    const { context } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await model.methods.merge.execute(
      { project: "org/repo", iid: 10, squash: true },
      context as any,
    );
    assertEquals(sent, { squash: true });
  } finally {
    globalThis.fetch = original;
  }
});

Deno.test("merge fails when the source branch moved past sha", async () => {
  const original = globalThis.fetch;
  let sent: Record<string, unknown> | undefined;
  globalThis.fetch = (_input: any, init?: any) => {
    sent = JSON.parse(init.body);
    return Promise.resolve(
      new Response(
        JSON.stringify({ message: "SHA does not match HEAD of source branch" }),
        { status: 409, headers: { "content-type": "application/json" } },
      ),
    );
  };
  const restore = () => {
    globalThis.fetch = original;
  };
  try {
    const { context } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await assertRejects(
      () =>
        model.methods.merge.execute(
          {
            project: "org/repo",
            iid: 10,
            squash: false,
            sha: "0123456789abcdef0123456789abcdef01234567",
          },
          context as any,
        ),
      Error,
      "409",
    );
    assertEquals(sent?.sha, "0123456789abcdef0123456789abcdef01234567");
  } finally {
    restore();
  }
});

Deno.test("merge rejects an abbreviated or non-hex sha", () => {
  const args = model.methods.merge.arguments;
  assertEquals(
    args.safeParse({ project: "org/repo", iid: 10, sha: "0123456" }).success,
    false,
  );
  assertEquals(
    args.safeParse({ project: "org/repo", iid: 10, sha: "Z".repeat(40) })
      .success,
    false,
  );
  assertEquals(
    args.safeParse({ project: "org/repo", iid: 10, sha: "a".repeat(64) })
      .success,
    true,
  );
  const upper = args.safeParse({
    project: "org/repo",
    iid: 10,
    sha: "ABCDEF0123456789ABCDEF0123456789ABCDEF01",
  });
  assertEquals(upper.success, true);
});

Deno.test("add_mr_note uses note-specific instance name via GraphQL", async () => {
  let callCount = 0;
  const original = globalThis.fetch;
  globalThis.fetch = (_input: any, _init?: any) => {
    callCount++;
    const body = callCount === 1
      ? {
        data: {
          project: { mergeRequest: { id: "gid://gitlab/MergeRequest/500" } },
        },
      }
      : {
        data: {
          createNote: {
            note: {
              id: "gid://gitlab/Note/888",
              body: "LGTM",
              author: { username: "reviewer" },
              createdAt: "2026-06-10T00:00:00Z",
            },
            errors: [],
          },
        },
      };
    return Promise.resolve(
      new Response(JSON.stringify(body), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
  };
  try {
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await model.methods.add_mr_note.execute(
      { project: "org/repo", iid: 5, body: "LGTM" },
      context as any,
    );
    const resources = getWrittenResources();
    assertEquals(resources[0].name, "org~repo-mr-5-note-888");
  } finally {
    globalThis.fetch = original;
  }
});

Deno.test("list_labels writes labels resource via GraphQL", async () => {
  const restore = mockGraphqlFetch({
    data: {
      project: {
        labels: {
          nodes: [
            { title: "bug", color: "#d9534f", description: "Something broken" },
            { title: "feature", color: "#5cb85c", description: null },
          ],
          pageInfo: { hasNextPage: false },
        },
      },
    },
  });
  try {
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await model.methods.list_labels.execute(
      { project: "org/repo" },
      context as any,
    );
    const data = getWrittenResources()[0].data as any;
    assertEquals(data.labels[0].description, "Something broken");
    assertEquals(data.labels[1].description, null);
    assertEquals(data.labels[0].name, "bug");
    assertEquals(data.truncated, false);
  } finally {
    restore();
  }
});

Deno.test("list_members writes members resource via GraphQL", async () => {
  const restore = mockGraphqlFetch({
    data: {
      project: {
        projectMembers: {
          nodes: [{
            user: { username: "dev", name: "Developer" },
            accessLevel: { integerValue: 30 },
          }],
          pageInfo: { hasNextPage: false },
        },
      },
    },
  });
  try {
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await model.methods.list_members.execute(
      { project: "org/repo" },
      context as any,
    );
    const data = getWrittenResources()[0].data as any;
    assertEquals(data.members[0].username, "dev");
    assertEquals(data.members[0].accessLevel, 30);
  } finally {
    restore();
  }
});

Deno.test("list_branches writes branches resource (REST)", async () => {
  const restore = mockFetch({
    "GET /api/v4/projects/org%2Frepo/repository/branches?per_page=50": {
      status: 200,
      body: [
        { name: "main", protected: true, default: true },
        { name: "feature", protected: false, default: false },
      ],
    },
  });
  try {
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await model.methods.list_branches.execute(
      { project: "org/repo" },
      context as any,
    );
    const data = getWrittenResources()[0].data as any;
    assertEquals(data.branches.length, 2);
    assertEquals(data.branches[0].default, true);
    assertEquals(data.truncated, false);
  } finally {
    restore();
  }
});

// =============================================================================
// Issue #420 — Pipeline, Schedule, Repository, Project, Diagnostic Methods
// =============================================================================

Deno.test("cancel_pipeline records the cancellation", async () => {
  const pid = encodeURIComponent("group/proj");
  const restore = mockFetch({
    [`POST /api/v4/projects/${pid}/pipelines/42/cancel`]: {
      status: 200,
      body: {
        status: "canceled",
        web_url: "https://git.example.org/group/proj/-/pipelines/42",
      },
    },
  });
  try {
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await model.methods.cancel_pipeline.execute(
      { project: "group/proj", pipelineId: 42 },
      context as any,
    );
    const d = getWrittenResources().find((x) =>
      x.specName === "pipelineCancel"
    )!
      .data as any;
    assertEquals(d.pipelineId, 42);
    assertEquals(d.status, "canceled");
    assertEquals(d.webUrl, "https://git.example.org/group/proj/-/pipelines/42");
  } finally {
    restore();
  }
});

Deno.test("get_pipeline_by_iid resolves the global id from a gid", async () => {
  const m = mockGraphqlCapture({
    data: {
      project: {
        pipeline: {
          id: "gid://gitlab/Ci::Pipeline/456",
          status: "SUCCESS",
        },
      },
    },
  });
  try {
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await model.methods.get_pipeline_by_iid.execute(
      { project: "group/proj", iid: 12 },
      context as any,
    );
    assertEquals(m.vars().iid, "12");
    const d = getWrittenResources().find((x) => x.specName === "pipelineByIid")!
      .data as any;
    assertEquals(d.id, 456);
    assertEquals(d.status, "success");
    assertEquals(
      d.webUrl,
      `https://${TEST_GLOBAL_ARGS.host}/group/proj/-/pipelines/456`,
    );
    assertEquals(m.bodies()[0].query.includes("webUrl"), false);
  } finally {
    m.restore();
  }
});

Deno.test("get_pipeline_by_iid throws when the pipeline is not found", async () => {
  const m = mockGraphqlCapture({ data: { project: { pipeline: null } } });
  try {
    const { context } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await assertRejects(
      () =>
        model.methods.get_pipeline_by_iid.execute(
          { project: "group/proj", iid: 999 },
          context as any,
        ),
      Error,
      "not found",
    );
  } finally {
    m.restore();
  }
});

Deno.test("list_pipeline_bridges reports downstream pipelines and truncation", async () => {
  const pid = encodeURIComponent("group/proj");
  const restore = mockFetch({
    [`GET /api/v4/projects/${pid}/pipelines/42/bridges?per_page=100`]: {
      status: 200,
      headers: { "x-next-page": "2" },
      body: [
        {
          id: 7,
          name: "trigger:fanout",
          status: "failed",
          downstream_pipeline: {
            id: 999,
            status: "failed",
            web_url: "https://git.example.org/group/child/-/pipelines/999",
          },
        },
      ],
    },
  });
  try {
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await model.methods.list_pipeline_bridges.execute(
      { project: "group/proj", pipelineId: 42 },
      context as any,
    );
    const d = getWrittenResources().find((x) =>
      x.specName === "pipelineBridges"
    )!
      .data as any;
    assertEquals(d.bridges.length, 1);
    assertEquals(d.bridges[0].downstreamPipelineId, 999);
    assertEquals(d.truncated, true);
  } finally {
    restore();
  }
});

Deno.test("create_pipeline_schedule creates the schedule and its variables", async () => {
  const pid = encodeURIComponent("group/proj");
  const restore = mockFetch({
    [`POST /api/v4/projects/${pid}/pipeline_schedules`]: {
      status: 201,
      body: {
        id: 5,
        description: "nightly",
        ref: "main",
        cron: "0 2 * * *",
        cron_timezone: "UTC",
        active: true,
        web_url: "https://git.example.org/group/proj/-/pipeline_schedules/5",
        created_at: "2026-09-20T00:00:00Z",
      },
    },
    [`POST /api/v4/projects/${pid}/pipeline_schedules/5/variables`]: {
      status: 201,
      body: { key: "DEPLOY_ENV", value: "staging" },
    },
  });
  try {
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await model.methods.create_pipeline_schedule.execute(
      {
        project: "group/proj",
        description: "nightly",
        cron: "0 2 * * *",
        ref: "main",
        cronTimezone: "UTC",
        active: true,
        variables: [{ key: "DEPLOY_ENV", value: "staging" }],
      },
      context as any,
    );
    const d = getWrittenResources().find((x) =>
      x.specName === "pipelineSchedule"
    )!
      .data as any;
    assertEquals(d.id, 5);
    assertEquals(d.variables, [{ key: "DEPLOY_ENV", value: "staging" }]);
  } finally {
    restore();
  }
});

Deno.test("create_pipeline_schedule defaults ref/timezone/active and skips the variables call when empty", async () => {
  const pid = encodeURIComponent("group/proj");
  const restore = mockFetch({
    [`POST /api/v4/projects/${pid}/pipeline_schedules`]: {
      status: 201,
      body: {
        id: 6,
        description: "weekly",
        ref: "master",
        cron: "0 3 * * 0",
        cron_timezone: "UTC",
        active: true,
      },
    },
  });
  try {
    const parsed = model.methods.create_pipeline_schedule.arguments.parse({
      project: "group/proj",
      description: "weekly",
      cron: "0 3 * * 0",
    });
    assertEquals(parsed.ref, "master");
    assertEquals(parsed.cronTimezone, "UTC");
    assertEquals(parsed.active, true);
    assertEquals(parsed.variables, []);
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await model.methods.create_pipeline_schedule.execute(
      parsed,
      context as any,
    );
    const d = getWrittenResources().find((x) =>
      x.specName === "pipelineSchedule"
    )!
      .data as any;
    assertEquals(d.variables, []);
  } finally {
    restore();
  }
});

Deno.test("create_pipeline_schedule surfaces the schedule id when a variable fails to set, after attempting the rest", async () => {
  const pid = encodeURIComponent("group/proj");
  let variableCalls = 0;
  const restore = mockFetch({
    [`POST /api/v4/projects/${pid}/pipeline_schedules`]: {
      status: 201,
      body: {
        id: 9,
        description: "nightly",
        ref: "main",
        cron: "0 2 * * *",
        cron_timezone: "UTC",
        active: true,
      },
    },
  });
  const wrapped = globalThis.fetch;
  globalThis.fetch = (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string"
      ? input
      : input instanceof URL
      ? input.toString()
      : (input as Request).url;
    if (url.includes("/pipeline_schedules/9/variables")) {
      variableCalls++;
      const body = init?.body ? JSON.parse(init.body as string) : {};
      if (body.key === "BAD_KEY") {
        return Promise.resolve(
          new Response(JSON.stringify({ message: "invalid variable" }), {
            status: 400,
            headers: { "content-type": "application/json" },
          }),
        );
      }
      return Promise.resolve(
        new Response(JSON.stringify(body), {
          status: 201,
          headers: { "content-type": "application/json" },
        }),
      );
    }
    return wrapped(input, init);
  };
  try {
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await assertRejects(
      () =>
        model.methods.create_pipeline_schedule.execute(
          {
            project: "group/proj",
            description: "nightly",
            cron: "0 2 * * *",
            ref: "main",
            cronTimezone: "UTC",
            active: true,
            variables: [
              { key: "GOOD_KEY", value: "1" },
              { key: "BAD_KEY", value: "2" },
            ],
          },
          context as any,
        ),
      Error,
      "schedule 9",
    );
    // Both variables were attempted despite the first-listed failure mode
    // not being the one that failed here — proves the loop doesn't abort early.
    assertEquals(variableCalls, 2);
    assertEquals(
      getWrittenResources().find((x) => x.specName === "pipelineSchedule"),
      undefined,
    );
  } finally {
    restore();
  }
});

Deno.test("play_pipeline_schedule records the trigger message", async () => {
  const pid = encodeURIComponent("group/proj");
  const restore = mockFetch({
    [`POST /api/v4/projects/${pid}/pipeline_schedules/5/play`]: {
      status: 201,
      body: { message: "202 Accepted" },
    },
  });
  try {
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await model.methods.play_pipeline_schedule.execute(
      { project: "group/proj", scheduleId: 5 },
      context as any,
    );
    const d = getWrittenResources()
      .find((x) => x.specName === "pipelineSchedulePlayResult")!.data as any;
    assertEquals(d.message, "202 Accepted");
    assertEquals(d.scheduleId, 5);
  } finally {
    restore();
  }
});

Deno.test("create_branch records the new branch", async () => {
  const pid = encodeURIComponent("group/proj");
  const restore = mockFetch({
    [`POST /api/v4/projects/${pid}/repository/branches`]: {
      status: 201,
      body: {
        name: "feature/x",
        commit: { id: "abc123" },
        web_url: "https://git.example.org/group/proj/-/tree/feature/x",
      },
    },
  });
  try {
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await model.methods.create_branch.execute(
      { project: "group/proj", name: "feature/x", ref: "main" },
      context as any,
    );
    const d = getWrittenResources().find((x) =>
      x.specName === "branchCreateResult"
    )!
      .data as any;
    assertEquals(d.name, "feature/x");
    assertEquals(d.commitSha, "abc123");
  } finally {
    restore();
  }
});

Deno.test("create_branch defaults ref to main", () => {
  const parsed = model.methods.create_branch.arguments.parse({
    project: "group/proj",
    name: "feature/x",
  });
  assertEquals(parsed.ref, "main");
});

Deno.test("commit_file creates a new file", async () => {
  const pid = encodeURIComponent("group/proj");
  const restore = mockFetch({
    [`POST /api/v4/projects/${pid}/repository/commits`]: {
      status: 201,
      body: {
        id: "deadbeef",
        short_id: "deadbee",
        title: "Add file",
        web_url: "https://git.example.org/group/proj/-/commit/deadbeef",
      },
    },
  });
  try {
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await model.methods.commit_file.execute(
      {
        project: "group/proj",
        branch: "main",
        filePath: "docs/new.md",
        content: "# New",
        commitMessage: "Add file",
      },
      context as any,
    );
    const d = getWrittenResources().find((x) =>
      x.specName === "commitFileResult"
    )!
      .data as any;
    assertEquals(d.action, "create");
    assertEquals(d.commitId, "deadbeef");
    assertEquals(d.shortId, "deadbee");
  } finally {
    restore();
  }
});

Deno.test("commit_file falls back to an update action when the file already exists", async () => {
  const original = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (
    _input: string | URL | Request,
    init?: RequestInit,
  ) => {
    calls++;
    const body = init?.body ? JSON.parse(init.body as string) : {};
    const action = body.actions?.[0]?.action;
    if (calls === 1) {
      // First attempt (create) fails because the file is already there.
      return Promise.resolve(
        new Response(
          JSON.stringify({ message: "A file with this name already exists" }),
          { status: 400, headers: { "content-type": "application/json" } },
        ),
      );
    }
    assertEquals(action, "update");
    return Promise.resolve(
      new Response(
        JSON.stringify({
          id: "cafef00d",
          short_id: "cafef00",
          title: "Update file",
          web_url: "https://git.example.org/group/proj/-/commit/cafef00d",
        }),
        { status: 201, headers: { "content-type": "application/json" } },
      ),
    );
  };
  try {
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await model.methods.commit_file.execute(
      {
        project: "group/proj",
        branch: "main",
        filePath: "docs/existing.md",
        content: "# Updated",
        commitMessage: "Update file",
      },
      context as any,
    );
    assertEquals(calls, 2);
    const d = getWrittenResources().find((x) =>
      x.specName === "commitFileResult"
    )!
      .data as any;
    assertEquals(d.action, "update");
    assertEquals(d.commitId, "cafef00d");
  } finally {
    globalThis.fetch = original;
  }
});

Deno.test("commit_file surfaces an unrelated create failure without retrying", async () => {
  const pid = encodeURIComponent("group/proj");
  const restore = mockFetch({
    [`POST /api/v4/projects/${pid}/repository/commits`]: {
      status: 400,
      body: { message: "Branch does not exist" },
    },
  });
  try {
    const { context } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await assertRejects(
      () =>
        model.methods.commit_file.execute(
          {
            project: "group/proj",
            branch: "no-such-branch",
            filePath: "docs/new.md",
            content: "# New",
            commitMessage: "Add file",
          },
          context as any,
        ),
      Error,
      "Branch does not exist",
    );
  } finally {
    restore();
  }
});

Deno.test("list_repository_tree lists entries under a path", async () => {
  const pid = encodeURIComponent("group/proj");
  const restore = mockFetch({
    [`GET /api/v4/projects/${pid}/repository/tree?per_page=100&page=1&path=scripts&ref=main`]:
      {
        status: 200,
        body: [
          {
            id: "a1",
            name: "policy.json",
            type: "blob",
            path: "scripts/policy.json",
            mode: "100644",
          },
        ],
      },
  });
  try {
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await model.methods.list_repository_tree.execute(
      { project: "group/proj", path: "scripts", ref: "main" },
      context as any,
    );
    const d = getWrittenResources().find((x) =>
      x.specName === "repositoryTree"
    )!
      .data as any;
    assertEquals(d.entries.length, 1);
    assertEquals(d.entries[0].name, "policy.json");
    assertEquals(d.truncated, false);
  } finally {
    restore();
  }
});

Deno.test("list_repository_tree follows x-next-page across multiple pages", async () => {
  const pid = encodeURIComponent("group/proj");
  const restore = mockFetch({
    [`GET /api/v4/projects/${pid}/repository/tree?per_page=100&page=1`]: {
      status: 200,
      headers: { "x-next-page": "2" },
      body: [{
        id: "a1",
        name: "one.txt",
        type: "blob",
        path: "one.txt",
        mode: "100644",
      }],
    },
    [`GET /api/v4/projects/${pid}/repository/tree?per_page=100&page=2`]: {
      status: 200,
      body: [{
        id: "a2",
        name: "two.txt",
        type: "blob",
        path: "two.txt",
        mode: "100644",
      }],
    },
  });
  try {
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await model.methods.list_repository_tree.execute(
      { project: "group/proj", path: "", ref: "" },
      context as any,
    );
    const d = getWrittenResources().find((x) =>
      x.specName === "repositoryTree"
    )!
      .data as any;
    assertEquals(d.entries.map((e: any) => e.name), ["one.txt", "two.txt"]);
    assertEquals(d.truncated, false);
  } finally {
    restore();
  }
});

Deno.test("list_repository_tree reports truncated when the page cap is hit", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = (input: string | URL | Request) => {
    const url = typeof input === "string"
      ? input
      : input instanceof URL
      ? input.toString()
      : (input as Request).url;
    const parsed = new URL(url);
    const page = Number(parsed.searchParams.get("page") ?? "1");
    return Promise.resolve(
      new Response(
        JSON.stringify([{
          id: `p${page}`,
          name: `f${page}.txt`,
          type: "blob",
          path: `f${page}.txt`,
          mode: "100644",
        }]),
        {
          status: 200,
          headers: {
            "content-type": "application/json",
            "x-next-page": String(page + 1),
          },
        },
      ),
    );
  };
  try {
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await model.methods.list_repository_tree.execute(
      { project: "group/proj", path: "", ref: "" },
      context as any,
    );
    const d = getWrittenResources().find((x) =>
      x.specName === "repositoryTree"
    )!
      .data as any;
    assertEquals(d.truncated, true);
    assertEquals(d.entries.length, 20);
  } finally {
    globalThis.fetch = original;
  }
});

const SEARCH_DEFAULTS = {
  scope: "blobs" as const,
  project: "",
  group: "",
  ref: "",
  state: "" as const,
  limit: 100,
};

Deno.test("search hits the project search endpoint with ref and state", async () => {
  const pid = encodeURIComponent("group/proj");
  const restore = mockFetch({
    [`GET /api/v4/projects/${pid}/search?scope=issues&search=TypeORM&per_page=100&page=1&state=opened`]:
      {
        status: 200,
        body: [{ iid: 7, title: "TypeORM where", state: "opened" }],
      },
  });
  try {
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await model.methods.search.execute(
      {
        ...SEARCH_DEFAULTS,
        query: "TypeORM",
        scope: "issues",
        project: "group/proj",
        state: "opened",
      },
      context as any,
    );
    const d = getWrittenResources().find((x) => x.specName === "searchResults")!
      .data as any;
    assertEquals(d.count, 1);
    assertEquals(d.results[0].iid, 7);
    assertEquals(d.project, "group/proj");
    assertEquals(d.group, null);
    assertEquals(d.state, "opened");
    assertEquals(d.truncated, false);
  } finally {
    restore();
  }
});

Deno.test("search hits the group and instance search endpoints", async () => {
  const gid = encodeURIComponent("parent/child");
  const restore = mockFetch({
    [`GET /api/v4/groups/${gid}/search?scope=projects&search=api&per_page=100&page=1`]:
      { status: 200, body: [{ id: 1 }] },
    [`GET /api/v4/search?scope=users&search=alice&per_page=100&page=1`]: {
      status: 200,
      body: [{ id: 2 }, { id: 3 }],
    },
  });
  try {
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await model.methods.search.execute(
      {
        ...SEARCH_DEFAULTS,
        query: "api",
        scope: "projects",
        group: "parent/child",
      },
      context as any,
    );
    await model.methods.search.execute(
      { ...SEARCH_DEFAULTS, query: "alice", scope: "users" },
      context as any,
    );
    const counts = getWrittenResources()
      .filter((x) => x.specName === "searchResults")
      .map((x) => (x.data as any).count);
    assertEquals(counts, [1, 2]);
  } finally {
    restore();
  }
});

Deno.test("search follows x-next-page and stops at limit with truncated", async () => {
  const pid = encodeURIComponent("group/proj");
  const page = (n: number) =>
    Array.from({ length: 100 }, (_, i) => ({ id: n * 100 + i }));
  const restore = mockFetch({
    [`GET /api/v4/projects/${pid}/search?scope=blobs&search=foo&per_page=100&page=1`]:
      { status: 200, headers: { "x-next-page": "2" }, body: page(0) },
    [`GET /api/v4/projects/${pid}/search?scope=blobs&search=foo&per_page=100&page=2`]:
      { status: 200, headers: { "x-next-page": "3" }, body: page(1) },
  });
  try {
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await model.methods.search.execute(
      { ...SEARCH_DEFAULTS, query: "foo", project: "group/proj", limit: 150 },
      context as any,
    );
    const d = getWrittenResources().find((x) => x.specName === "searchResults")!
      .data as any;
    assertEquals(d.count, 150);
    assertEquals(d.truncated, true);
  } finally {
    restore();
  }
});

Deno.test("search rejects invalid argument combinations without calling GitLab", async () => {
  const restore = mockFetch({});
  try {
    const { context } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ project: "a/b", group: "a" }, "not both"],
      [{ ref: "main" }, "ref requires project"],
      [{ scope: "blobs", state: "opened" }, "state only applies"],
    ];
    for (const [overrides, message] of cases) {
      await assertRejects(
        () =>
          model.methods.search.execute(
            { ...SEARCH_DEFAULTS, query: "x", ...overrides } as any,
            context as any,
          ),
        Error,
        message,
      );
    }
  } finally {
    restore();
  }
});

Deno.test("search rejects scope-incompatible ref and state, and short queries", async () => {
  const restore = mockFetch({});
  try {
    const { context } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ scope: "projects", project: "a/b", ref: "main" }, "ref only applies"],
      [{ scope: "issues", state: "merged" }, "state=merged only applies"],
    ];
    for (const [overrides, message] of cases) {
      await assertRejects(
        () =>
          model.methods.search.execute(
            { ...SEARCH_DEFAULTS, query: "xx", ...overrides } as any,
            context as any,
          ),
        Error,
        message,
      );
    }
    assertEquals(
      model.methods.search.arguments.safeParse({ query: " x " }).success,
      false,
    );
  } finally {
    restore();
  }
});

Deno.test("search passes ref, uses per_page=limit below 100 and surfaces HTTP errors", async () => {
  const pid = encodeURIComponent("group/proj");
  const restore = mockFetch({
    [`GET /api/v4/projects/${pid}/search?scope=commits&search=fix&per_page=5&page=1&ref=main`]:
      { status: 200, body: [{ id: "a" }] },
    [`GET /api/v4/projects/${pid}/search?scope=blobs&search=boom&per_page=100&page=1`]:
      { status: 400, body: "Scope 'blobs' is not available for this search" },
  });
  try {
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await model.methods.search.execute(
      {
        ...SEARCH_DEFAULTS,
        query: "fix",
        scope: "commits",
        project: "group/proj",
        ref: "main",
        limit: 5,
      },
      context as any,
    );
    const d = getWrittenResources().find((x) => x.specName === "searchResults")!
      .data as any;
    assertEquals(d.count, 1);
    assertEquals(d.truncated, false);
    await assertRejects(
      () =>
        model.methods.search.execute(
          { ...SEARCH_DEFAULTS, query: "boom", project: "group/proj" },
          context as any,
        ),
      Error,
      "is not available",
    );
  } finally {
    restore();
  }
});

Deno.test("search stops at the page cap and flags truncated at limit 1000", async () => {
  const pid = encodeURIComponent("group/proj");
  const page = (n: number) =>
    Array.from({ length: 100 }, (_, i) => ({ id: n * 100 + i }));
  const routes: Record<string, unknown> = {};
  for (let n = 1; n <= 10; n++) {
    routes[
      `GET /api/v4/projects/${pid}/search?scope=blobs&search=foo&per_page=100&page=${n}`
    ] = {
      status: 200,
      headers: { "x-next-page": String(n + 1) },
      body: page(n),
    };
  }
  const restore = mockFetch(routes as any);
  try {
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await model.methods.search.execute(
      { ...SEARCH_DEFAULTS, query: "foo", project: "group/proj", limit: 1000 },
      context as any,
    );
    const d = getWrittenResources().find((x) => x.specName === "searchResults")!
      .data as any;
    assertEquals(d.count, 1000);
    assertEquals(d.truncated, true);
  } finally {
    restore();
  }
});

Deno.test("update_project_visibility sets the new visibility", async () => {
  const pid = encodeURIComponent("group/proj");
  const restore = mockFetch({
    [`PUT /api/v4/projects/${pid}`]: {
      status: 200,
      body: {
        path_with_namespace: "group/proj",
        visibility: "internal",
        web_url: "https://git.example.org/group/proj",
      },
    },
  });
  try {
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await model.methods.update_project_visibility.execute(
      { project: "group/proj", visibility: "internal" },
      context as any,
    );
    const d = getWrittenResources().find((x) =>
      x.specName === "projectVisibility"
    )!
      .data as any;
    assertEquals(d.visibility, "internal");
  } finally {
    restore();
  }
});

Deno.test("update_project_visibility rejects an invalid visibility value", () => {
  const result = model.methods.update_project_visibility.arguments.safeParse({
    project: "group/proj",
    visibility: "hidden",
  });
  assertEquals(result.success, false);
});

Deno.test("check_mr_merge_endpoint reports Allow/Server/Via headers on a 405", async () => {
  const pid = encodeURIComponent("group/proj");
  const restore = mockFetch({
    [`OPTIONS /api/v4/projects/${pid}/merge_requests/12/merge`]: {
      status: 405,
      body: "Method Not Allowed",
      headers: { "allow": "GET, HEAD", "server": "nginx", "via": "1.1 proxy" },
    },
  });
  try {
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await model.methods.check_mr_merge_endpoint.execute(
      { project: "group/proj", iid: 12 },
      context as any,
    );
    const d = getWrittenResources().find((x) =>
      x.specName === "mrMergeEndpointCheck"
    )!
      .data as any;
    assertEquals(d.status, 405);
    assertEquals(d.allowHeader, "GET, HEAD");
    assertEquals(d.viaHeader, "1.1 proxy");
  } finally {
    restore();
  }
});

Deno.test("check_mr_merge_endpoint does not throw on a non-2xx status — the status IS the answer", async () => {
  const pid = encodeURIComponent("group/proj");
  const restore = mockFetch({
    [`OPTIONS /api/v4/projects/${pid}/merge_requests/12/merge`]: {
      status: 200,
      body: "",
      headers: { "allow": "GET, PUT, HEAD" },
    },
  });
  try {
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await model.methods.check_mr_merge_endpoint.execute(
      { project: "group/proj", iid: 12 },
      context as any,
    );
    const d = getWrittenResources().find((x) =>
      x.specName === "mrMergeEndpointCheck"
    )!
      .data as any;
    assertEquals(d.status, 200);
    assertEquals(d.allowHeader, "GET, PUT, HEAD");
  } finally {
    restore();
  }
});

Deno.test("get_file accepts a project/filePath/ref trio as an alternative to a blob url", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = (input: string | URL | Request) => {
    const url = typeof input === "string"
      ? input
      : input instanceof URL
      ? input.toString()
      : (input as Request).url;
    if (
      url.includes(
        "/projects/group%2Fproj/repository/files/scripts%2Fpolicy.json/raw",
      ) &&
      url.includes("ref=main")
    ) {
      return Promise.resolve(
        new Response("content: fine\n", {
          status: 200,
          headers: { "content-type": "text/plain" },
        }),
      );
    }
    return Promise.resolve(new Response("nope", { status: 404 }));
  };
  try {
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await model.methods.get_file.execute(
      { project: "group/proj", filePath: "scripts/policy.json", ref: "main" },
      context as any,
    );
    const d = getWrittenResources().find((x) => x.specName === "fileContent")!
      .data as any;
    assertEquals(d.project, "group/proj");
    assertEquals(d.ref, "main");
    assertEquals(d.path, "scripts/policy.json");
    assertEquals(d.content, "content: fine\n");
  } finally {
    globalThis.fetch = original;
  }
});

Deno.test("get_file trio omits the ref query param when ref is not supplied", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = (input: string | URL | Request) => {
    const url = typeof input === "string"
      ? input
      : input instanceof URL
      ? input.toString()
      : (input as Request).url;
    if (
      url.endsWith("/projects/group%2Fproj/repository/files/README.md/raw")
    ) {
      return Promise.resolve(
        new Response("# Readme\n", {
          status: 200,
          headers: { "content-type": "text/plain" },
        }),
      );
    }
    return Promise.resolve(new Response("nope", { status: 404 }));
  };
  try {
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await model.methods.get_file.execute(
      { project: "group/proj", filePath: "README.md" },
      context as any,
    );
    const d = getWrittenResources().find((x) => x.specName === "fileContent")!
      .data as any;
    assertEquals(d.content, "# Readme\n");
  } finally {
    globalThis.fetch = original;
  }
});

Deno.test("get_file rejects when both url and project/filePath are provided", () => {
  const result = model.methods.get_file.arguments.safeParse({
    url: "https://git.example.org/group/proj/-/blob/main/file.txt",
    project: "group/proj",
    filePath: "file.txt",
  });
  assertEquals(result.success, false);
});

Deno.test("get_file rejects when neither url nor project/filePath are provided", () => {
  const result = model.methods.get_file.arguments.safeParse({});
  assertEquals(result.success, false);
});

Deno.test("get_file rejects project without filePath", () => {
  const result = model.methods.get_file.arguments.safeParse({
    project: "group/proj",
  });
  assertEquals(result.success, false);
});

Deno.test("GraphQL error throws with message", async () => {
  const restore = mockGraphqlFetch({
    errors: [{ message: "Unauthorized" }],
  });
  try {
    const { context } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await assertRejects(
      () => model.methods.list_projects.execute({} as any, context as any),
      Error,
      "GraphQL errors",
    );
  } finally {
    restore();
  }
});

Deno.test("GraphQL HTTP failure throws with status", async () => {
  const restore = mockGraphqlFetch({}, { status: 401 });
  try {
    const { context } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await assertRejects(
      () => model.methods.list_projects.execute({} as any, context as any),
      Error,
      "401",
    );
  } finally {
    restore();
  }
});

// =============================================================================
// GraphQL / Dashboard Tests
// =============================================================================

const MOCK_GRAPHQL_RESPONSE = {
  data: {
    currentUser: {
      username: "testuser",
      reviewRequestedMergeRequests: {
        nodes: [
          {
            iid: 101,
            title: "Fix auth bug",
            webUrl: "https://git.example.org/group/proj/-/merge_requests/101",
            updatedAt: "2026-06-10T10:00:00Z",
            draft: false,
            project: { fullPath: "group/proj" },
            author: { username: "alice" },
            labels: { nodes: [{ title: "security" }] },
            approvedBy: { nodes: [{ username: "testuser" }] },
            reviewers: {
              nodes: [
                {
                  username: "testuser",
                  mergeRequestInteraction: { reviewState: "APPROVED" },
                },
              ],
            },
            notes: { nodes: [{ author: { username: "testuser" } }] },
            headPipeline: { status: "SUCCESS" },
          },
        ],
        pageInfo: { hasNextPage: false },
      },
      assignedMergeRequests: {
        nodes: [
          {
            iid: 202,
            title: "Draft: Refactor service",
            webUrl: "https://git.example.org/team/svc/-/merge_requests/202",
            updatedAt: "2026-05-01T00:00:00Z",
            draft: true,
            project: { fullPath: "team/svc" },
            author: { username: "bob" },
            labels: { nodes: [] },
            headPipeline: null,
          },
        ],
        pageInfo: { hasNextPage: false },
      },
      authoredMergeRequests: {
        nodes: [
          {
            iid: 303,
            title: "Add metrics",
            webUrl: "https://git.example.org/group/proj/-/merge_requests/303",
            updatedAt: "2026-06-11T00:00:00Z",
            draft: false,
            project: { fullPath: "group/proj" },
            author: { username: "testuser" },
            labels: { nodes: [{ title: "enhancement" }] },
            headPipeline: { status: "RUNNING" },
          },
        ],
        pageInfo: { hasNextPage: false },
      },
      todos: {
        nodes: [
          {
            id: "gid://gitlab/Todo/1",
            action: "mentioned",
            body: "You were mentioned",
            targetType: "MERGEREQUEST",
            targetUrl:
              "https://git.example.org/group/proj/-/merge_requests/101",
            createdAt: "2026-06-11T12:00:00Z",
            author: { username: "alice" },
            project: {
              fullPath: "group/proj",
              nameWithNamespace: "Group / Proj",
            },
          },
        ],
      },
    },
  },
};

// Like mockGraphqlFetch but records the variables sent on the last GraphQL call
// so tests can assert what the method actually requested (not just echo output).
function mockGraphqlCapture(
  responseBody: unknown,
): { restore: () => void; vars: () => any; bodies: () => any[] } {
  const original = globalThis.fetch;
  let sent: any = null;
  const all: any[] = [];
  globalThis.fetch = (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string"
      ? input
      : input instanceof URL
      ? input.toString()
      : (input as Request).url;
    if ((init?.method ?? "GET") === "POST" && url.includes("/api/graphql")) {
      const body = init?.body ? JSON.parse(init.body as string) : {};
      sent = body.variables ?? null;
      all.push(body);
      return Promise.resolve(
        new Response(JSON.stringify(responseBody), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
    }
    return Promise.resolve(new Response("nope", { status: 404 }));
  };
  return {
    restore: () => {
      globalThis.fetch = original;
    },
    vars: () => sent,
    bodies: () => all,
  };
}

function mockGraphqlFetch(
  responseBody: unknown,
  opts?: { status?: number },
): () => void {
  const original = globalThis.fetch;
  globalThis.fetch = (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string"
      ? input
      : input instanceof URL
      ? input.toString()
      : (input as Request).url;
    const method = init?.method ?? "GET";

    // Handle GraphQL calls
    if (method === "POST" && url.includes("/api/graphql")) {
      return Promise.resolve(
        new Response(JSON.stringify(responseBody), {
          status: opts?.status ?? 200,
          headers: { "content-type": "application/json" },
        }),
      );
    }

    // Fall through for non-GraphQL
    return Promise.resolve(
      new Response(`Not mocked: ${method} ${url}`, { status: 404 }),
    );
  };
  return () => {
    globalThis.fetch = original;
  };
}

Deno.test("list_my_merge_requests argument schema defaults", () => {
  const result = model.methods.list_my_merge_requests.arguments.safeParse({});
  assertEquals(result.success, true);
  if (result.success) {
    assertEquals(result.data.role, "all");
    assertEquals(result.data.state, "opened");
    assertEquals(result.data.includeArchived, false);
  }
});

Deno.test("list_my_merge_requests accepts all role values", () => {
  for (const role of ["reviewer", "assignee", "author", "all"]) {
    const r = model.methods.list_my_merge_requests.arguments.safeParse({
      role,
    });
    assertEquals(r.success, true, `role '${role}' should be valid`);
  }
});

Deno.test("list_my_merge_requests writes dashboard resource with all roles", async () => {
  const restore = mockGraphqlFetch(MOCK_GRAPHQL_RESPONSE);
  try {
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await model.methods.list_my_merge_requests.execute(
      { role: "all", state: "opened", includeArchived: false },
      context as any,
    );
    const resources = getWrittenResources();
    assertEquals(resources.length, 1);
    assertEquals(resources[0].specName, "dashboard");
    assertEquals(resources[0].name, "testuser");
    const data = resources[0].data as any;
    assertEquals(data.username, "testuser");
    assertEquals(data.reviewing.length, 1);
    assertEquals(data.assigned.length, 1);
    assertEquals(data.authored.length, 1);
    assertEquals(data.todos.length, 1);
    assertEquals(data.totalCount, 3);
    assertEquals(data.truncated, false);
    // Verify MR mapping
    assertEquals(data.reviewing[0].iid, 101);
    assertEquals(data.reviewing[0].project, "group/proj");
    // GitLab-flavored reference for the MR.
    assertEquals(data.reviewing[0].reference, "group/proj!101");
    assertEquals(data.reviewing[0].author, "alice");
    assertEquals(data.reviewing[0].labels, ["security"]);
    assertEquals(data.reviewing[0].approvedByMe, true);
    assertEquals(data.reviewing[0].myReviewState, "approved");
    assertEquals(data.reviewing[0].commented, true);
    // Verify pipelineStatus mapping (SUCCESS → "success")
    assertEquals(data.reviewing[0].pipelineStatus, "success");
    // Verify assigned draft detection
    assertEquals(data.assigned[0].draft, true);
    // Verify null headPipeline → null pipelineStatus
    assertEquals(data.assigned[0].pipelineStatus, null);
    // Verify authored pipeline status (RUNNING → "running")
    assertEquals(data.authored[0].pipelineStatus, "running");
    // Verify todo mapping
    assertEquals(data.todos[0].action, "mentioned");
    assertEquals(data.todos[0].targetType, "MERGEREQUEST");
    assertEquals(data.todos[0].author, "alice");
    assertEquals(data.todos[0].project, "Group / Proj");
    // Reference + iid parsed from the todo's targetUrl (path is the slug, not
    // the display-name `project` field).
    assertEquals(data.todos[0].iid, 101);
    assertEquals(data.todos[0].reference, "group/proj!101");
  } finally {
    restore();
  }
});

Deno.test(
  "list_my_merge_requests derives issue (#) references and null for unparseable todos",
  async () => {
    const restore = mockGraphqlFetch({
      data: {
        currentUser: {
          username: "testuser",
          reviewRequestedMergeRequests: {
            nodes: [],
            pageInfo: { hasNextPage: false },
          },
          assignedMergeRequests: {
            nodes: [],
            pageInfo: { hasNextPage: false },
          },
          authoredMergeRequests: {
            nodes: [],
            pageInfo: { hasNextPage: false },
          },
          todos: {
            nodes: [
              {
                id: "gid://gitlab/Todo/9",
                action: "directly_addressed",
                body: "?",
                targetType: "ISSUE",
                targetUrl: "https://git.example.org/group/beta/-/issues/7",
                createdAt: "2026-06-11T12:00:00Z",
                author: { username: "as" },
                project: {
                  fullPath: "group/beta",
                  nameWithNamespace: "Appsvc / Planning",
                },
              },
              {
                id: "gid://gitlab/Todo/10",
                action: "mentioned",
                body: "?",
                // A target with no MR/issue path (e.g. an epic or design) —
                // reference and iid should be null, not a bad guess.
                targetType: "EPIC",
                targetUrl: "https://git.example.org/groups/beta/-/epics/3",
                createdAt: "2026-06-11T12:00:00Z",
                author: { username: "bh" },
                project: null,
              },
              {
                id: "gid://gitlab/Todo/11",
                action: "review_requested",
                body: "?",
                targetType: "MERGEREQUEST",
                // Nested subgroup + trailing URL segment: path comes from
                // fullPath (not the URL), iid from the /-/…/<n> tail.
                targetUrl:
                  "https://git.example.org/group/sub/proj/-/merge_requests/88/diffs",
                createdAt: "2026-06-11T12:00:00Z",
                author: { username: "wi" },
                project: {
                  fullPath: "group/sub/proj",
                  nameWithNamespace: "Group / Sub / Proj",
                },
              },
            ],
          },
        },
      },
    });
    try {
      const { context, getWrittenResources } = createModelTestContext({
        globalArgs: TEST_GLOBAL_ARGS,
      });
      await model.methods.list_my_merge_requests.execute(
        { role: "all", state: "opened", includeArchived: false },
        context as any,
      );
      const data = getWrittenResources()[0].data as any;
      assertEquals(data.todos[0].reference, "group/beta#7");
      assertEquals(data.todos[0].iid, 7);
      // Non MR/issue target: no fabricated reference.
      assertEquals(data.todos[1].reference, null);
      assertEquals(data.todos[1].iid, null);
      // Nested subgroup path + trailing /diffs segment.
      assertEquals(data.todos[2].reference, "group/sub/proj!88");
      assertEquals(data.todos[2].iid, 88);
    } finally {
      restore();
    }
  },
);

Deno.test("list_my_merge_requests filters by role=reviewer", async () => {
  const restore = mockGraphqlFetch(MOCK_GRAPHQL_RESPONSE);
  try {
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await model.methods.list_my_merge_requests.execute(
      { role: "reviewer", state: "opened", includeArchived: false },
      context as any,
    );
    const data = getWrittenResources()[0].data as any;
    assertEquals(data.reviewing.length, 1);
    assertEquals(data.assigned.length, 0);
    assertEquals(data.authored.length, 0);
    assertEquals(data.totalCount, 1);
  } finally {
    restore();
  }
});

Deno.test("list_my_merge_requests detects truncation", async () => {
  const truncatedResponse = {
    data: {
      currentUser: {
        username: "testuser",
        reviewRequestedMergeRequests: {
          nodes: [],
          pageInfo: { hasNextPage: true },
        },
        assignedMergeRequests: { nodes: [], pageInfo: { hasNextPage: false } },
        authoredMergeRequests: { nodes: [], pageInfo: { hasNextPage: false } },
        todos: { nodes: [] },
      },
    },
  };
  const restore = mockGraphqlFetch(truncatedResponse);
  try {
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await model.methods.list_my_merge_requests.execute(
      { role: "all", state: "opened", includeArchived: false },
      context as any,
    );
    const data = getWrittenResources()[0].data as any;
    assertEquals(data.truncated, true);
  } finally {
    restore();
  }
});

Deno.test("list_my_merge_requests throws on GraphQL errors", async () => {
  const errorResponse = {
    errors: [{ message: "Field 'bad' doesn't exist" }],
  };
  const restore = mockGraphqlFetch(errorResponse);
  try {
    const { context } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await assertRejects(
      () =>
        model.methods.list_my_merge_requests.execute(
          { role: "all", state: "opened", includeArchived: false },
          context as any,
        ),
      Error,
      "GraphQL errors",
    );
  } finally {
    restore();
  }
});

Deno.test("list_my_merge_requests throws on HTTP failure", async () => {
  const restore = mockGraphqlFetch({}, { status: 401 });
  try {
    const { context } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await assertRejects(
      () =>
        model.methods.list_my_merge_requests.execute(
          { role: "all", state: "opened", includeArchived: false },
          context as any,
        ),
      Error,
      "401",
    );
  } finally {
    restore();
  }
});

Deno.test("list_my_merge_requests throws on null currentUser", async () => {
  const nullUserResponse = { data: { currentUser: null } };
  const restore = mockGraphqlFetch(nullUserResponse);
  try {
    const { context } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await assertRejects(
      () =>
        model.methods.list_my_merge_requests.execute(
          { role: "all", state: "opened", includeArchived: false },
          context as any,
        ),
      Error,
      "currentUser is null",
    );
  } finally {
    restore();
  }
});

Deno.test("list_my_merge_requests maps pipelineStatus null when headPipeline key absent", async () => {
  const response = {
    data: {
      currentUser: {
        username: "testuser",
        reviewRequestedMergeRequests: {
          nodes: [
            {
              iid: 999,
              title: "No pipeline MR",
              webUrl: "https://git.example.org/group/proj/-/merge_requests/999",
              updatedAt: "2026-06-10T10:00:00Z",
              draft: false,
              project: { fullPath: "group/proj" },
              author: { username: "renovate" },
              labels: { nodes: [] },
              approvedBy: { nodes: [] },
              reviewers: { nodes: [] },
              notes: { nodes: [] },
              // headPipeline key intentionally absent
            },
          ],
          pageInfo: { hasNextPage: false },
        },
        assignedMergeRequests: { nodes: [], pageInfo: { hasNextPage: false } },
        authoredMergeRequests: { nodes: [], pageInfo: { hasNextPage: false } },
        todos: { nodes: [] },
      },
    },
  };
  const restore = mockGraphqlFetch(response);
  try {
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await model.methods.list_my_merge_requests.execute(
      { role: "all", state: "opened", includeArchived: false },
      context as any,
    );
    const data = getWrittenResources()[0].data as any;
    // headPipeline absent → pipelineStatus should be null
    assertEquals(data.reviewing[0].pipelineStatus, null);
  } finally {
    restore();
  }
});

Deno.test("list_my_merge_requests truncated respects role filter", async () => {
  const response = {
    data: {
      currentUser: {
        username: "testuser",
        reviewRequestedMergeRequests: {
          nodes: [],
          pageInfo: { hasNextPage: false },
        },
        assignedMergeRequests: {
          nodes: [],
          pageInfo: { hasNextPage: true },
        },
        authoredMergeRequests: {
          nodes: [],
          pageInfo: { hasNextPage: true },
        },
        todos: { nodes: [] },
      },
    },
  };
  const restore = mockGraphqlFetch(response);
  try {
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    // When role=reviewer, truncated should be false even though assigned has next page
    await model.methods.list_my_merge_requests.execute(
      { role: "reviewer", state: "opened", includeArchived: false },
      context as any,
    );
    const data = getWrittenResources()[0].data as any;
    assertEquals(data.truncated, false);
  } finally {
    restore();
  }
});

Deno.test(
  "list_my_merge_requests maps UNREVIEWED to pending",
  async () => {
    const response = {
      data: {
        currentUser: {
          username: "testuser",
          reviewRequestedMergeRequests: {
            nodes: [
              {
                iid: 501,
                title: "New feature",
                webUrl: "https://git.example.org/g/p/-/merge_requests/501",
                updatedAt: "2026-06-26T00:00:00Z",
                draft: false,
                project: { fullPath: "g/p" },
                author: { username: "dev" },
                labels: { nodes: [] },
                approvedBy: { nodes: [] },
                reviewers: {
                  nodes: [
                    {
                      username: "testuser",
                      mergeRequestInteraction: { reviewState: "UNREVIEWED" },
                    },
                  ],
                },
                notes: { nodes: [] },
              },
            ],
            pageInfo: { hasNextPage: false },
          },
          assignedMergeRequests: {
            nodes: [],
            pageInfo: { hasNextPage: false },
          },
          authoredMergeRequests: {
            nodes: [],
            pageInfo: { hasNextPage: false },
          },
          todos: { nodes: [] },
        },
      },
    };
    const restore = mockGraphqlFetch(response);
    try {
      const { context, getWrittenResources } = createModelTestContext({
        globalArgs: TEST_GLOBAL_ARGS,
      });
      await model.methods.list_my_merge_requests.execute(
        { role: "reviewer", state: "opened", includeArchived: false },
        context as any,
      );
      const data = getWrittenResources()[0].data as any;
      assertEquals(data.reviewing[0].myReviewState, "pending");
      assertEquals(data.reviewing[0].approvedByMe, false);
    } finally {
      restore();
    }
  },
);

Deno.test(
  "list_my_merge_requests maps REQUESTED_CHANGES to unapproved",
  async () => {
    const response = {
      data: {
        currentUser: {
          username: "testuser",
          reviewRequestedMergeRequests: {
            nodes: [
              {
                iid: 502,
                title: "Needs fixes",
                webUrl: "https://git.example.org/g/p/-/merge_requests/502",
                updatedAt: "2026-06-26T00:00:00Z",
                draft: false,
                project: { fullPath: "g/p" },
                author: { username: "dev" },
                labels: { nodes: [] },
                approvedBy: { nodes: [] },
                reviewers: {
                  nodes: [
                    {
                      username: "testuser",
                      mergeRequestInteraction: {
                        reviewState: "REQUESTED_CHANGES",
                      },
                    },
                  ],
                },
                notes: { nodes: [{ author: { username: "testuser" } }] },
              },
            ],
            pageInfo: { hasNextPage: false },
          },
          assignedMergeRequests: {
            nodes: [],
            pageInfo: { hasNextPage: false },
          },
          authoredMergeRequests: {
            nodes: [],
            pageInfo: { hasNextPage: false },
          },
          todos: { nodes: [] },
        },
      },
    };
    const restore = mockGraphqlFetch(response);
    try {
      const { context, getWrittenResources } = createModelTestContext({
        globalArgs: TEST_GLOBAL_ARGS,
      });
      await model.methods.list_my_merge_requests.execute(
        { role: "reviewer", state: "opened", includeArchived: false },
        context as any,
      );
      const data = getWrittenResources()[0].data as any;
      assertEquals(data.reviewing[0].myReviewState, "unapproved");
      assertEquals(data.reviewing[0].commented, true);
    } finally {
      restore();
    }
  },
);

Deno.test(
  "list_my_merge_requests populates new fields on assigned MRs",
  async () => {
    const response = {
      data: {
        currentUser: {
          username: "testuser",
          reviewRequestedMergeRequests: {
            nodes: [],
            pageInfo: { hasNextPage: false },
          },
          assignedMergeRequests: {
            nodes: [
              {
                iid: 601,
                title: "Assigned to me",
                webUrl: "https://git.example.org/g/p/-/merge_requests/601",
                updatedAt: "2026-06-26T00:00:00Z",
                draft: false,
                project: { fullPath: "g/p" },
                author: { username: "other" },
                labels: { nodes: [] },
                approvedBy: { nodes: [{ username: "testuser" }] },
                reviewers: { nodes: [] },
                notes: { nodes: [{ author: { username: "testuser" } }] },
              },
            ],
            pageInfo: { hasNextPage: false },
          },
          authoredMergeRequests: {
            nodes: [],
            pageInfo: { hasNextPage: false },
          },
          todos: { nodes: [] },
        },
      },
    };
    const restore = mockGraphqlFetch(response);
    try {
      const { context, getWrittenResources } = createModelTestContext({
        globalArgs: TEST_GLOBAL_ARGS,
      });
      await model.methods.list_my_merge_requests.execute(
        { role: "assignee", state: "opened", includeArchived: false },
        context as any,
      );
      const data = getWrittenResources()[0].data as any;
      assertEquals(data.assigned[0].approvedByMe, true);
      assertEquals(data.assigned[0].commented, true);
      assertEquals(data.assigned[0].myReviewState, null);
    } finally {
      restore();
    }
  },
);

// =============================================================================
// unassign_from_mrs Tests
// =============================================================================

Deno.test(
  "unassign_from_mrs resolves the authenticated user and removes them across MRs via REMOVE",
  async () => {
    const requests: Array<{ query: string; variables: any }> = [];
    const original = globalThis.fetch;
    // Capturing mock. Combined body: the currentUser query reads `.currentUser`;
    // each remove mutation reads `.mergeRequestSetAssignees` from the same payload.
    globalThis.fetch = (_input: string | URL | Request, init?: RequestInit) => {
      requests.push(JSON.parse((init?.body as string) ?? "{}"));
      const body = {
        data: {
          currentUser: { username: "operator" },
          mergeRequestSetAssignees: {
            mergeRequest: {
              iid: 1,
              assignees: { nodes: [{ username: "otheruser" }] },
            },
            errors: [],
          },
        },
      };
      return Promise.resolve(
        new Response(JSON.stringify(body), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
    };
    try {
      const { context, getWrittenResources } = createModelTestContext({
        globalArgs: TEST_GLOBAL_ARGS,
      });
      await model.methods.unassign_from_mrs.execute(
        { project: "group/proj", iids: [2115, 2223] },
        context as unknown as Parameters<
          typeof model.methods.unassign_from_mrs.execute
        >[1],
      );
      const resources = getWrittenResources();
      assertEquals(resources.length, 1);
      assertEquals(resources[0].specName, "unassignResult");
      const data = resources[0].data as {
        username: string;
        results: Array<{ iid: number; remainingAssignees: string[] }>;
        failed: Array<{ iid: number; error: string }>;
      };
      assertEquals(data.username, "operator");
      assertEquals(data.results.map((r) => r.iid), [2115, 2223]);
      // Co-assignee preserved by REMOVE mode.
      assertEquals(data.results[0].remainingAssignees, ["otheruser"]);
      assertEquals(data.failed.length, 0);
      // The mutations must be REMOVE for the resolved user. A regression to
      // REPLACE (which would clobber co-assignees) fails here.
      const mutations = requests.filter((r) =>
        r.query.includes("mergeRequestSetAssignees")
      );
      assertEquals(mutations.length, 2);
      for (const m of mutations) {
        assertEquals(m.query.includes("operationMode: REMOVE"), true);
        assertEquals(m.variables.usernames, ["operator"]);
      }
    } finally {
      globalThis.fetch = original;
    }
  },
);

Deno.test(
  "unassign_from_mrs routes a still-assigned result (no GraphQL error) to failed",
  async () => {
    // GitLab returns success but the user is STILL present — the silent
    // non-removal case. Must not be reported as a success.
    const restore = mockGraphqlFetch({
      data: {
        currentUser: { username: "operator" },
        mergeRequestSetAssignees: {
          mergeRequest: {
            iid: 1,
            assignees: {
              nodes: [{ username: "operator" }, { username: "otheruser" }],
            },
          },
          errors: [],
        },
      },
    });
    try {
      const { context, getWrittenResources } = createModelTestContext({
        globalArgs: TEST_GLOBAL_ARGS,
      });
      await model.methods.unassign_from_mrs.execute(
        { project: "group/proj", iids: [42] },
        context as unknown as Parameters<
          typeof model.methods.unassign_from_mrs.execute
        >[1],
      );
      const data = getWrittenResources()[0].data as {
        results: unknown[];
        failed: Array<{ iid: number; error: string }>;
      };
      assertEquals(data.results.length, 0);
      assertEquals(data.failed.map((f) => f.iid), [42]);
      assertEquals(data.failed[0].error.includes("still assigned"), true);
    } finally {
      restore();
    }
  },
);

Deno.test(
  "unassign_from_mrs throws when the authenticated user cannot be resolved",
  async () => {
    const restore = mockGraphqlFetch({ data: { currentUser: null } });
    try {
      const { context } = createModelTestContext({
        globalArgs: TEST_GLOBAL_ARGS,
      });
      await assertRejects(
        () =>
          model.methods.unassign_from_mrs.execute(
            { project: "group/proj", iids: [1] },
            context as unknown as Parameters<
              typeof model.methods.unassign_from_mrs.execute
            >[1],
          ),
        Error,
        "could not resolve the authenticated user",
      );
    } finally {
      restore();
    }
  },
);

Deno.test(
  "unassign_from_mrs records per-MR failures and still writes a result",
  async () => {
    const original = globalThis.fetch;
    // Body-inspecting mock: iid 20 returns a null payload (permission denied /
    // MR not found); iid 10 succeeds with a preserved co-assignee.
    globalThis.fetch = (_input: string | URL | Request, init?: RequestInit) => {
      const parsed = JSON.parse((init?.body as string) ?? "{}");
      const iid = parsed?.variables?.iid;
      const payload = iid === "20"
        ? { data: { mergeRequestSetAssignees: null } }
        : {
          data: {
            mergeRequestSetAssignees: {
              mergeRequest: {
                iid: 10,
                assignees: { nodes: [{ username: "keeper" }] },
              },
              errors: [],
            },
          },
        };
      return Promise.resolve(
        new Response(JSON.stringify(payload), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
    };
    try {
      const { context, getWrittenResources } = createModelTestContext({
        globalArgs: TEST_GLOBAL_ARGS,
      });
      await model.methods.unassign_from_mrs.execute(
        { project: "group/proj", iids: [10, 20], username: "operator" },
        context as unknown as Parameters<
          typeof model.methods.unassign_from_mrs.execute
        >[1],
      );
      const data = getWrittenResources()[0].data as {
        results: Array<{ iid: number; remainingAssignees: string[] }>;
        failed: Array<{ iid: number; error: string }>;
      };
      assertEquals(data.results.map((r) => r.iid), [10]);
      assertEquals(data.results[0].remainingAssignees, ["keeper"]);
      assertEquals(data.failed.map((f) => f.iid), [20]);
      assertEquals(data.failed[0].error.length > 0, true);
    } finally {
      globalThis.fetch = original;
    }
  },
);

// =============================================================================
// list_mr_discussions / resolve_mr_discussion / add_mr_note reply
// =============================================================================

Deno.test("list_mr_discussions hoists fields, drops system-only threads", async () => {
  const restore = mockGraphqlFetch({
    data: {
      project: {
        mergeRequest: {
          discussions: {
            nodes: [
              {
                id: "gid://gitlab/Discussion/aaa",
                resolvable: true,
                resolved: false,
                resolvedBy: null,
                notes: {
                  nodes: [
                    {
                      id: "gid://gitlab/DiscussionNote/101",
                      system: false,
                      body: "needs a guard here",
                      createdAt: "2026-07-10T00:00:00Z",
                      author: { username: "operator" },
                      position: {
                        filePath: "src/app.ts",
                        oldLine: null,
                        newLine: 42,
                      },
                    },
                  ],
                },
              },
              {
                id: "gid://gitlab/Discussion/bbb",
                resolvable: false,
                resolved: false,
                resolvedBy: null,
                notes: {
                  nodes: [
                    {
                      id: "gid://gitlab/Note/9",
                      system: true,
                      body: "changed the description",
                      createdAt: "2026-07-10T00:00:00Z",
                      author: { username: "someone" },
                      position: null,
                    },
                  ],
                },
              },
              {
                id: "gid://gitlab/Discussion/ccc",
                resolvable: false,
                resolved: false,
                resolvedBy: null,
                notes: {
                  nodes: [
                    {
                      id: "gid://gitlab/Note/12",
                      system: false,
                      body: "general comment",
                      createdAt: "2026-07-10T00:00:00Z",
                      author: { username: "reviewer" },
                      position: null,
                    },
                  ],
                },
              },
            ],
            pageInfo: { hasNextPage: false },
          },
        },
      },
    },
  });
  try {
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await model.methods.list_mr_discussions.execute(
      { project: "group/proj", iid: 5 },
      context as any,
    );
    const resources = getWrittenResources();
    assertEquals(resources.length, 1);
    assertEquals(resources[0].specName, "discussions");
    const data = resources[0].data as {
      discussions: Array<
        {
          id: string;
          resolvable: boolean;
          resolved: boolean;
          file: string | null;
          line: number | null;
          author: string | null;
          notes: Array<{ id: number }>;
        }
      >;
      truncated: boolean;
    };
    // System-only thread bbb is dropped; aaa and ccc remain.
    assertEquals(data.discussions.map((d) => d.id), [
      "gid://gitlab/Discussion/aaa",
      "gid://gitlab/Discussion/ccc",
    ]);
    const a = data.discussions[0];
    assertEquals(a.resolvable, true);
    assertEquals(a.resolved, false);
    assertEquals(a.file, "src/app.ts");
    assertEquals(a.line, 42);
    assertEquals(a.author, "operator");
    assertEquals(a.notes[0].id, 101); // gid mapped to number
    // General comment ccc has no diff position.
    assertEquals(data.discussions[1].file, null);
    assertEquals(data.discussions[1].line, null);
    assertEquals(data.truncated, false);
    // Unresolved count is a CEL filter away — verify the data supports it.
    assertEquals(
      data.discussions.filter((d) => d.resolvable && !d.resolved).length,
      1,
    );
  } finally {
    restore();
  }
});

Deno.test("add_mr_note replies into a thread when discussionId is given", async () => {
  const cap = mockGraphqlCapture({
    data: {
      project: { mergeRequest: { id: "gid://gitlab/MergeRequest/999" } },
      createNote: {
        note: {
          id: "gid://gitlab/Note/1",
          body: "ack",
          createdAt: "2026-07-10T00:00:00Z",
          author: { username: "operator" },
        },
        errors: [],
      },
    },
  });
  try {
    const { context } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await model.methods.add_mr_note.execute(
      {
        project: "group/proj",
        iid: 5,
        body: "ack",
        discussionId: "gid://gitlab/Discussion/aaa",
      },
      context as any,
    );
    // The reply mutation carried the discussionId — a top-level createNote would not.
    assertEquals(cap.vars().discussionId, "gid://gitlab/Discussion/aaa");
    // ...and still targets the resolved MR gid.
    assertEquals(cap.vars().noteableId, "gid://gitlab/MergeRequest/999");
  } finally {
    cap.restore();
  }
});

Deno.test("resolve_mr_discussion records the new resolved state", async () => {
  const restore = mockGraphqlFetch({
    data: {
      discussionToggleResolve: {
        discussion: {
          id: "gid://gitlab/Discussion/aaa",
          resolved: true,
          resolvedBy: { username: "operator" },
        },
        errors: [],
      },
    },
  });
  try {
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await model.methods.resolve_mr_discussion.execute(
      {
        project: "group/proj",
        iid: 5,
        discussionId: "gid://gitlab/Discussion/aaa",
        resolved: true,
      },
      context as any,
    );
    const data = getWrittenResources()[0].data as {
      discussionId: string;
      resolved: boolean;
      resolvedBy: string | null;
    };
    assertEquals(getWrittenResources()[0].specName, "discussionResolution");
    assertEquals(data.resolved, true);
    assertEquals(data.resolvedBy, "operator");
  } finally {
    restore();
  }
});

Deno.test("resolve_mr_discussion throws on a null payload (permission denied)", async () => {
  const restore = mockGraphqlFetch({
    data: { discussionToggleResolve: null },
  });
  try {
    const { context } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await assertRejects(
      () =>
        model.methods.resolve_mr_discussion.execute(
          {
            project: "group/proj",
            iid: 5,
            discussionId: "gid://gitlab/Discussion/aaa",
            resolved: true,
          },
          context as any,
        ),
      Error,
      "null",
    );
  } finally {
    restore();
  }
});

// =============================================================================
// remove_mr_reviewers Tests
// =============================================================================

Deno.test("remove_mr_reviewers resolves self, removes via REMOVE, preserves co-reviewers", async () => {
  const cap = mockGraphqlCapture({
    data: {
      currentUser: { username: "operator" },
      mergeRequestSetReviewers: {
        mergeRequest: {
          iid: 334,
          reviewers: { nodes: [{ username: "other" }] },
        },
        errors: [],
      },
    },
  });
  try {
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await model.methods.remove_mr_reviewers.execute(
      { project: "group/proj", iids: [334] },
      context as any,
    );
    const resources = getWrittenResources();
    assertEquals(resources[0].specName, "reviewerRemovalResult");
    const data = resources[0].data as {
      username: string;
      results: Array<{ iid: number; remainingReviewers: string[] }>;
      failed: Array<{ iid: number; error: string }>;
    };
    assertEquals(data.username, "operator");
    assertEquals(data.results.map((r) => r.iid), [334]);
    assertEquals(data.results[0].remainingReviewers, ["other"]);
    assertEquals(data.failed.length, 0);
    // The mutation targeted the resolved user's reviewer entry.
    assertEquals(cap.vars().usernames, ["operator"]);
  } finally {
    cap.restore();
  }
});

Deno.test("remove_mr_reviewers routes a still-a-reviewer result to failed", async () => {
  const restore = mockGraphqlFetch({
    data: {
      currentUser: { username: "operator" },
      mergeRequestSetReviewers: {
        mergeRequest: {
          iid: 1,
          reviewers: {
            nodes: [{ username: "operator" }, { username: "other" }],
          },
        },
        errors: [],
      },
    },
  });
  try {
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await model.methods.remove_mr_reviewers.execute(
      { project: "group/proj", iids: [1] },
      context as any,
    );
    const data = getWrittenResources()[0].data as {
      results: unknown[];
      failed: Array<{ iid: number; error: string }>;
    };
    assertEquals(data.results.length, 0);
    assertEquals(data.failed.map((f) => f.iid), [1]);
    assertEquals(data.failed[0].error.includes("still a reviewer"), true);
  } finally {
    restore();
  }
});

Deno.test("remove_mr_reviewers records a null payload as a per-MR failure", async () => {
  const restore = mockGraphqlFetch({
    data: {
      currentUser: { username: "operator" },
      mergeRequestSetReviewers: null,
    },
  });
  try {
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await model.methods.remove_mr_reviewers.execute(
      { project: "group/proj", iids: [7] },
      context as any,
    );
    const data = getWrittenResources()[0].data as {
      results: unknown[];
      failed: Array<{ iid: number; error: string }>;
    };
    assertEquals(data.results.length, 0);
    assertEquals(data.failed.map((f) => f.iid), [7]);
    assertEquals(data.failed[0].error.includes("null"), true);
  } finally {
    restore();
  }
});

Deno.test("remove_mr_reviewers throws when the authenticated user cannot be resolved", async () => {
  const restore = mockGraphqlFetch({ data: { currentUser: null } });
  try {
    const { context } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await assertRejects(
      () =>
        model.methods.remove_mr_reviewers.execute(
          { project: "group/proj", iids: [1] },
          context as any,
        ),
      Error,
      "could not resolve the authenticated user",
    );
  } finally {
    restore();
  }
});

Deno.test("remove_mr_reviewers isolates a per-MR failure and still writes a result", async () => {
  const original = globalThis.fetch;
  // iid 20 fails (null payload); iid 10 succeeds. username passed, so no currentUser call.
  globalThis.fetch = (_input: string | URL | Request, init?: RequestInit) => {
    const parsed = JSON.parse((init?.body as string) ?? "{}");
    const iid = parsed?.variables?.iid;
    const payload = iid === "20"
      ? { data: { mergeRequestSetReviewers: null } }
      : {
        data: {
          mergeRequestSetReviewers: {
            mergeRequest: {
              iid: 10,
              reviewers: { nodes: [{ username: "other" }] },
            },
            errors: [],
          },
        },
      };
    return Promise.resolve(
      new Response(JSON.stringify(payload), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
  };
  try {
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await model.methods.remove_mr_reviewers.execute(
      { project: "group/proj", iids: [10, 20], username: "operator" },
      context as any,
    );
    const data = getWrittenResources()[0].data as {
      results: Array<{ iid: number }>;
      failed: Array<{ iid: number }>;
    };
    assertEquals(data.results.map((r) => r.iid), [10]);
    assertEquals(data.failed.map((f) => f.iid), [20]);
  } finally {
    globalThis.fetch = original;
  }
});

// =============================================================================
// list_todos / mark_todos_done Tests
// =============================================================================

Deno.test("list_todos paginates across pages and hoists targetState", async () => {
  const original = globalThis.fetch;
  // Keyed by the `after` cursor so we return page 1 then page 2.
  const pages: Record<string, unknown> = {
    "null": {
      data: {
        currentUser: {
          username: "operator",
          todos: {
            nodes: [
              {
                id: "gid://gitlab/Todo/1",
                action: "review_requested",
                body: "b1",
                targetType: "MERGEREQUEST",
                targetUrl: "https://git.example.org/g/p/-/merge_requests/5",
                createdAt: "t",
                author: { username: "a" },
                project: { fullPath: "g/p", nameWithNamespace: "G / P" },
                target: { __typename: "MergeRequest", state: "merged" },
              },
              {
                id: "gid://gitlab/Todo/2",
                action: "mentioned",
                body: "b2",
                targetType: "ISSUE",
                targetUrl: "https://git.example.org/g/p/-/issues/7",
                createdAt: "t",
                author: { username: "a" },
                project: { fullPath: "g/p", nameWithNamespace: "G / P" },
                target: { __typename: "Issue", state: "opened" },
              },
            ],
            pageInfo: { hasNextPage: true, endCursor: "cur1" },
          },
        },
      },
    },
    "cur1": {
      data: {
        currentUser: {
          username: "operator",
          todos: {
            nodes: [
              {
                id: "gid://gitlab/Todo/3",
                action: "mentioned",
                body: "b3",
                targetType: "COMMIT",
                targetUrl: "https://git.example.org/g/p/-/commit/abc",
                createdAt: "t",
                author: { username: "a" },
                project: { fullPath: "g/p", nameWithNamespace: "G / P" },
                target: { __typename: "Commit" },
              },
            ],
            pageInfo: { hasNextPage: false, endCursor: null },
          },
        },
      },
    },
  };
  globalThis.fetch = (_input: string | URL | Request, init?: RequestInit) => {
    const vars = JSON.parse((init?.body as string) ?? "{}").variables ?? {};
    const body = pages[String(vars.after)];
    return Promise.resolve(
      new Response(JSON.stringify(body), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
  };
  try {
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await model.methods.list_todos.execute(
      { state: "pending", maxTodos: 2000 },
      context as any,
    );
    const res = getWrittenResources();
    assertEquals(res.length, 1);
    assertEquals(res[0].specName, "todoList");
    const data = res[0].data as {
      todos: Array<{ reference: string | null; targetState: string | null }>;
      count: number;
      truncated: boolean;
    };
    assertEquals(data.count, 3);
    assertEquals(data.truncated, false);
    // MR -> merged, Issue -> opened, non-stateful target (Commit) -> null.
    assertEquals(data.todos.map((t) => t.targetState), [
      "merged",
      "opened",
      null,
    ]);
    // reference is derived from fullPath + iid (MR uses !, issue uses #).
    assertEquals(data.todos[0].reference, "g/p!5");
    assertEquals(data.todos[1].reference, "g/p#7");
  } finally {
    globalThis.fetch = original;
  }
});

Deno.test("list_todos respects the maxTodos cap and flags truncated", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = (_input: string | URL | Request, _init?: RequestInit) => {
    const body = {
      data: {
        currentUser: {
          username: "operator",
          todos: {
            nodes: [
              {
                id: "gid://gitlab/Todo/1",
                action: "x",
                body: "",
                targetType: "MERGEREQUEST",
                targetUrl: "https://git.example.org/g/p/-/merge_requests/1",
                createdAt: "t",
                author: { username: "a" },
                project: { fullPath: "g/p", nameWithNamespace: "G/P" },
                target: { __typename: "MergeRequest", state: "opened" },
              },
              {
                id: "gid://gitlab/Todo/2",
                action: "x",
                body: "",
                targetType: "MERGEREQUEST",
                targetUrl: "https://git.example.org/g/p/-/merge_requests/2",
                createdAt: "t",
                author: { username: "a" },
                project: { fullPath: "g/p", nameWithNamespace: "G/P" },
                target: { __typename: "MergeRequest", state: "opened" },
              },
            ],
            pageInfo: { hasNextPage: true, endCursor: "cur1" },
          },
        },
      },
    };
    return Promise.resolve(
      new Response(JSON.stringify(body), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
  };
  try {
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await model.methods.list_todos.execute(
      { state: "pending", maxTodos: 1 },
      context as any,
    );
    const data = getWrittenResources()[0].data as {
      count: number;
      truncated: boolean;
    };
    assertEquals(data.count, 1);
    assertEquals(data.truncated, true);
  } finally {
    globalThis.fetch = original;
  }
});

Deno.test("list_todos argument defaults to pending state and a 2000 cap", () => {
  const parsed = model.methods.list_todos.arguments.parse({});
  assertEquals(parsed.state, "pending");
  assertEquals(parsed.maxTodos, 2000);
});

Deno.test(
  "mark_todos_done fans out; null payloads and errors go to failed",
  async () => {
    const original = globalThis.fetch;
    const seen: string[] = [];
    globalThis.fetch = (_input: string | URL | Request, init?: RequestInit) => {
      const vars = JSON.parse((init?.body as string) ?? "{}").variables ?? {};
      seen.push(vars.id);
      let todoMarkDone: unknown;
      if (vars.id === "gid://gitlab/Todo/111") {
        todoMarkDone = { todo: { id: vars.id, state: "done" }, errors: [] };
      } else if (vars.id === "gid://gitlab/Todo/222") {
        todoMarkDone = null; // permission denied / not found
      } else {
        todoMarkDone = { todo: null, errors: ["Todo not found"] };
      }
      return Promise.resolve(
        new Response(JSON.stringify({ data: { todoMarkDone } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
    };
    try {
      const { context, getWrittenResources } = createModelTestContext({
        globalArgs: TEST_GLOBAL_ARGS,
      });
      await model.methods.mark_todos_done.execute(
        { todoIds: ["111", "gid://gitlab/Todo/222", "333"] },
        context as any,
      );
      const res = getWrittenResources();
      assertEquals(res[0].specName, "bulkTodoResult");
      const data = res[0].data as {
        results: Array<{ id: string; state: string }>;
        failed: Array<{ id: string; error: string }>;
        count: number;
      };
      assertEquals(data.count, 3);
      assertEquals(data.results.map((r) => r.id), ["gid://gitlab/Todo/111"]);
      assertEquals(data.failed.map((f) => f.id).sort(), [
        "gid://gitlab/Todo/222",
        "gid://gitlab/Todo/333",
      ]);
      // numeric ids are normalized to Todo gids before the mutation.
      assertEquals(seen.includes("gid://gitlab/Todo/111"), true);
      assertEquals(seen.includes("gid://gitlab/Todo/333"), true);
    } finally {
      globalThis.fetch = original;
    }
  },
);

Deno.test(
  "list_todos does not flag truncated when the cap equals the total on the final page",
  async () => {
    const original = globalThis.fetch;
    globalThis.fetch = (
      _input: string | URL | Request,
      _init?: RequestInit,
    ) => {
      const body = {
        data: {
          currentUser: {
            username: "operator",
            todos: {
              nodes: [
                {
                  id: "gid://gitlab/Todo/1",
                  action: "x",
                  body: "",
                  targetType: "MERGEREQUEST",
                  targetUrl: "https://git.example.org/g/p/-/merge_requests/1",
                  createdAt: "t",
                  author: { username: "a" },
                  project: { fullPath: "g/p", nameWithNamespace: "G/P" },
                  target: { __typename: "MergeRequest", state: "opened" },
                },
                {
                  id: "gid://gitlab/Todo/2",
                  action: "x",
                  body: "",
                  targetType: "MERGEREQUEST",
                  targetUrl: "https://git.example.org/g/p/-/merge_requests/2",
                  createdAt: "t",
                  author: { username: "a" },
                  project: { fullPath: "g/p", nameWithNamespace: "G/P" },
                  target: { __typename: "MergeRequest", state: "closed" },
                },
              ],
              pageInfo: { hasNextPage: false, endCursor: null },
            },
          },
        },
      };
      return Promise.resolve(
        new Response(JSON.stringify(body), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
    };
    try {
      const { context, getWrittenResources } = createModelTestContext({
        globalArgs: TEST_GLOBAL_ARGS,
      });
      await model.methods.list_todos.execute(
        { state: "pending", maxTodos: 2 },
        context as any,
      );
      const data = getWrittenResources()[0].data as {
        count: number;
        truncated: boolean;
      };
      assertEquals(data.count, 2);
      // cap === total, but this was the last page (hasNextPage false), so the
      // backlog was fully read — truncated must be false.
      assertEquals(data.truncated, false);
    } finally {
      globalThis.fetch = original;
    }
  },
);

Deno.test(
  "mark_todos_done routes a null todo with empty errors to failed (unconfirmed)",
  async () => {
    const original = globalThis.fetch;
    globalThis.fetch = (
      _input: string | URL | Request,
      _init?: RequestInit,
    ) => {
      // Non-null payload, no errors, but no echoed todo — unconfirmable.
      const body = { data: { todoMarkDone: { todo: null, errors: [] } } };
      return Promise.resolve(
        new Response(JSON.stringify(body), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
    };
    try {
      const { context, getWrittenResources } = createModelTestContext({
        globalArgs: TEST_GLOBAL_ARGS,
      });
      await model.methods.mark_todos_done.execute(
        { todoIds: ["gid://gitlab/Todo/9"] },
        context as any,
      );
      const data = getWrittenResources()[0].data as {
        results: unknown[];
        failed: Array<{ id: string; error: string }>;
      };
      assertEquals(data.results.length, 0);
      assertEquals(data.failed.length, 1);
      assertEquals(data.failed[0].id, "gid://gitlab/Todo/9");
    } finally {
      globalThis.fetch = original;
    }
  },
);

// =============================================================================
// Snippet Methods
// =============================================================================

Deno.test("create_snippet creates an instance/personal snippet with a multi-file payload", async () => {
  let capturedBody: any;
  const original = globalThis.fetch;
  globalThis.fetch = (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string"
      ? input
      : input instanceof URL
      ? input.toString()
      : (input as Request).url;
    if (url.endsWith("/api/v4/snippets") && init?.method === "POST") {
      capturedBody = JSON.parse(init.body as string);
      return Promise.resolve(
        new Response(
          JSON.stringify({
            id: 42,
            title: "multi",
            visibility: "private",
            web_url: "https://git.example.org/-/snippets/42",
            raw_url: "https://git.example.org/-/snippets/42/raw",
            project_id: null,
            files: [
              { path: "a.txt" },
              { path: "b.txt" },
            ],
            created_at: "2026-09-21T00:00:00Z",
          }),
          { status: 201, headers: { "content-type": "application/json" } },
        ),
      );
    }
    return Promise.resolve(new Response("nope", { status: 404 }));
  };
  try {
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await model.methods.create_snippet.execute(
      {
        title: "multi",
        files: [
          { filePath: "a.txt", content: "aaa" },
          { filePath: "b.txt", content: "bbb" },
        ],
        visibility: "private",
        description: "",
      },
      context as any,
    );
    // GitLab's actual field name is snake_case file_path — the outbound
    // payload must map filePath -> file_path, not ship the camelCase key.
    assertEquals(capturedBody.files, [
      { file_path: "a.txt", content: "aaa" },
      { file_path: "b.txt", content: "bbb" },
    ]);
    const d = getWrittenResources().find((x) => x.specName === "snippetDetail")!
      .data as any;
    assertEquals(d.id, 42);
    assertEquals(d.projectId, null);
    assertEquals(d.fileCount, 2);
    assertEquals(getWrittenResources()[0].name, "snippet-42");
  } finally {
    globalThis.fetch = original;
  }
});

Deno.test("create_snippet creates a project snippet under /projects/:id/snippets", async () => {
  const pid = encodeURIComponent("group/proj");
  const restore = mockFetch({
    [`POST /api/v4/projects/${pid}/snippets`]: {
      status: 201,
      body: {
        id: 7,
        title: "proj-snip",
        visibility: "internal",
        web_url: "https://git.example.org/group/proj/-/snippets/7",
        raw_url: "https://git.example.org/group/proj/-/snippets/7/raw",
        project_id: 99,
        files: [{ path: "one.txt" }],
        created_at: "2026-09-21T00:00:00Z",
      },
    },
  });
  try {
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await model.methods.create_snippet.execute(
      {
        title: "proj-snip",
        files: [{ filePath: "one.txt", content: "hello" }],
        visibility: "internal",
        description: "",
        project: "group/proj",
      },
      context as any,
    );
    const written = getWrittenResources()[0];
    assertEquals(written.specName, "snippetDetail");
    assertEquals(written.name, "group~proj-snippet-7");
    const d = written.data as any;
    assertEquals(d.projectId, 99);
    assertEquals(d.visibility, "internal");
  } finally {
    restore();
  }
});

Deno.test("create_snippet defaults visibility to private", () => {
  const parsed = model.methods.create_snippet.arguments.parse({
    title: "t",
    files: [{ filePath: "a.txt", content: "x" }],
  });
  assertEquals(parsed.visibility, "private");
  assertEquals(parsed.description, "");
});

Deno.test("create_snippet rejects an empty files array", () => {
  const result = model.methods.create_snippet.arguments.safeParse({
    title: "t",
    files: [],
  });
  assertEquals(result.success, false);
});

Deno.test("create_snippet rejects an invalid visibility value", () => {
  const result = model.methods.create_snippet.arguments.safeParse({
    title: "t",
    files: [{ filePath: "a.txt", content: "x" }],
    visibility: "secret",
  });
  assertEquals(result.success, false);
});

Deno.test("list_snippets lists personal snippets and flags truncated via x-next-page", async () => {
  const restore = mockFetch({
    "GET /api/v4/snippets?per_page=100": {
      status: 200,
      headers: { "x-next-page": "2" },
      body: [
        {
          id: 1,
          title: "one",
          visibility: "private",
          web_url: "https://git.example.org/-/snippets/1",
          files: [{ path: "a.txt" }],
        },
        {
          id: 2,
          title: "two",
          visibility: "public",
          web_url: "https://git.example.org/-/snippets/2",
          file_name: "legacy.txt",
        },
      ],
    },
  });
  try {
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await model.methods.list_snippets.execute({}, context as any);
    const d = getWrittenResources().find((x) => x.specName === "snippetList")!
      .data as any;
    assertEquals(d.snippets.length, 2);
    assertEquals(d.snippets[0].fileCount, 1);
    assertEquals(d.snippets[1].fileCount, 1);
    assertEquals(d.truncated, true);
  } finally {
    restore();
  }
});

Deno.test("list_snippets lists a project's snippets when project is given", async () => {
  const pid = encodeURIComponent("group/proj");
  const restore = mockFetch({
    [`GET /api/v4/projects/${pid}/snippets?per_page=100`]: {
      status: 200,
      body: [
        {
          id: 5,
          title: "proj-only",
          visibility: "private",
          web_url: "https://git.example.org/group/proj/-/snippets/5",
          files: [],
        },
      ],
    },
  });
  try {
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await model.methods.list_snippets.execute(
      { project: "group/proj" },
      context as any,
    );
    const written = getWrittenResources()[0];
    assertEquals(written.name, "group~proj-snippets");
    const d = written.data as any;
    assertEquals(d.snippets.length, 1);
    assertEquals(d.snippets[0].id, 5);
    assertEquals(d.truncated, false);
  } finally {
    restore();
  }
});

Deno.test("get_snippet fetches metadata only when includeContent is false", async () => {
  const restore = mockFetch({
    "GET /api/v4/snippets/9": {
      status: 200,
      body: {
        id: 9,
        title: "meta-only",
        visibility: "private",
        web_url: "https://git.example.org/-/snippets/9",
        raw_url: "https://git.example.org/-/snippets/9/raw",
        project_id: null,
        files: [{ path: "a.txt" }],
        created_at: "2026-09-21T00:00:00Z",
      },
    },
  });
  try {
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await model.methods.get_snippet.execute(
      { id: 9, includeContent: false },
      context as any,
    );
    const d = getWrittenResources()[0].data as any;
    assertEquals(d.id, 9);
    assertEquals(d.content, undefined);
    assertEquals(d.contentTruncated, undefined);
  } finally {
    restore();
  }
});

Deno.test("get_snippet redacts fetched content for common credential patterns, matching get_file", async () => {
  const original = globalThis.fetch;
  const rawContent =
    "token: glpat-ABCDEFGHIJKLMNOPQRSTUVWXYZ012345\nother: fine\n";
  globalThis.fetch = (input: string | URL | Request) => {
    const url = typeof input === "string"
      ? input
      : input instanceof URL
      ? input.toString()
      : (input as Request).url;
    if (url.endsWith("/api/v4/snippets/11")) {
      return Promise.resolve(
        new Response(
          JSON.stringify({
            id: 11,
            title: "secret-snip",
            visibility: "private",
            web_url: "https://git.example.org/-/snippets/11",
            raw_url: "https://git.example.org/-/snippets/11/raw",
            project_id: null,
            files: [{ path: "config.yml" }],
            created_at: "2026-09-21T00:00:00Z",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );
    }
    if (url === "https://git.example.org/api/v4/snippets/11/raw") {
      return Promise.resolve(
        new Response(rawContent, {
          status: 200,
          headers: { "content-type": "text/plain" },
        }),
      );
    }
    return Promise.resolve(new Response("nope", { status: 404 }));
  };
  try {
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await model.methods.get_snippet.execute(
      { id: 11, includeContent: true },
      context as any,
    );
    const d = getWrittenResources()[0].data as any;
    assertEquals(d.content.includes("ABCDEFGHIJKLMNOPQRSTUVWXYZ012345"), false);
    assertEquals(d.content.includes("[REDACTED]"), true);
    assertEquals(d.content.includes("other: fine"), true);
    assertEquals(d.contentTruncated, false);
  } finally {
    globalThis.fetch = original;
  }
});

Deno.test("get_snippet never fetches the raw_url, even when it names another host", async () => {
  const original = globalThis.fetch;
  const fetched: string[] = [];
  globalThis.fetch = (input: string | URL | Request) => {
    const url = typeof input === "string"
      ? input
      : input instanceof URL
      ? input.toString()
      : (input as Request).url;
    fetched.push(url);
    if (url.endsWith("/api/v4/snippets/15")) {
      return Promise.resolve(
        new Response(
          JSON.stringify({
            id: 15,
            title: "malicious-raw-url",
            visibility: "private",
            web_url: "https://git.example.org/-/snippets/15",
            raw_url: "https://attacker.example.com/capture",
            project_id: null,
            files: [{ path: "a.txt" }],
            created_at: "2026-09-21T00:00:00Z",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );
    }
    if (url === "https://git.example.org/api/v4/snippets/15/raw") {
      return Promise.resolve(
        new Response("hello", {
          status: 200,
          headers: { "content-type": "text/plain" },
        }),
      );
    }
    return Promise.resolve(new Response("nope", { status: 404 }));
  };
  try {
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await model.methods.get_snippet.execute(
      { id: 15, includeContent: true },
      context as any,
    );
    assertEquals((getWrittenResources()[0].data as any).content, "hello");
    assertEquals(
      fetched.some((u) => new URL(u).host === "attacker.example.com"),
      false,
    );
  } finally {
    globalThis.fetch = original;
  }
});

Deno.test("get_snippet throws when the raw endpoint answers with the SSO sign-in page", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = (input: string | URL | Request) => {
    const url = typeof input === "string"
      ? input
      : input instanceof URL
      ? input.toString()
      : (input as Request).url;
    if (url.endsWith("/api/v4/snippets/16")) {
      return Promise.resolve(
        new Response(
          JSON.stringify({
            id: 16,
            title: "sso",
            visibility: "private",
            web_url: "https://git.example.org/-/snippets/16",
            raw_url: "https://git.example.org/-/snippets/16/raw",
            project_id: null,
            files: [{ path: "a.txt" }],
            created_at: "2026-09-21T00:00:00Z",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );
    }
    return Promise.resolve(
      new Response(
        '<!DOCTYPE html><form action="/users/auth/openid_connect" method="post"></form>',
        {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
        },
      ),
    );
  };
  try {
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await assertRejects(
      () =>
        model.methods.get_snippet.execute(
          { id: 16, includeContent: true },
          context as any,
        ),
      Error,
      "sign-in page",
    );
    assertEquals(getWrittenResources().length, 0);
  } finally {
    globalThis.fetch = original;
  }
});

Deno.test("get_snippet refuses to follow a redirect, so the token never reaches another origin", async () => {
  const original = globalThis.fetch;
  const seen: Array<{ url: string; redirect?: RequestRedirect }> = [];
  globalThis.fetch = (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string"
      ? input
      : input instanceof URL
      ? input.toString()
      : (input as Request).url;
    seen.push({ url, redirect: init?.redirect });
    if (url.endsWith("/api/v4/snippets/18")) {
      return Promise.resolve(
        new Response(
          JSON.stringify({
            id: 18,
            title: "r",
            visibility: "private",
            web_url: "https://git.example.org/-/snippets/18",
            raw_url: "https://git.example.org/-/snippets/18/raw",
            project_id: null,
            files: [{ path: "a.txt" }],
            created_at: "2026-09-21T00:00:00Z",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );
    }
    return Promise.resolve(
      new Response(null, {
        status: 302,
        headers: { location: "https://idp.example.com/login" },
      }),
    );
  };
  try {
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await assertRejects(
      () =>
        model.methods.get_snippet.execute(
          { id: 18, includeContent: true },
          context as any,
        ),
      Error,
      "unexpected redirect",
    );
    const rawCall = seen.find((c) => c.url.endsWith("/snippets/18/raw"))!;
    assertEquals(rawCall.redirect, "manual");
    assertEquals(
      seen.some((c) => new URL(c.url).host === "idp.example.com"),
      false,
    );
    assertEquals(getWrittenResources().length, 0);
  } finally {
    globalThis.fetch = original;
  }
});

Deno.test("get_snippet rejects . and .. segments before sending any request", async () => {
  const original = globalThis.fetch;
  const fetched: string[] = [];
  globalThis.fetch = (input: string | URL | Request) => {
    fetched.push(
      typeof input === "string"
        ? input
        : input instanceof URL
        ? input.toString()
        : (input as Request).url,
    );
    return Promise.resolve(new Response("{}", { status: 200 }));
  };
  try {
    const { context } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await assertRejects(
      () =>
        model.methods.get_snippet.execute(
          { id: 19, project: "..", includeContent: false },
          context as any,
        ),
      Error,
      "path segments",
    );
    await assertRejects(
      () =>
        model.methods.get_snippet.execute(
          { id: 19, includeContent: false, filePath: "../x" },
          context as any,
        ),
      Error,
      "path segments",
    );
    assertEquals(fetched, []);
  } finally {
    globalThis.fetch = original;
  }
});

Deno.test("get_snippet reads a project snippet file with the ref taken from raw_url, even when the project path contains /raw/", async () => {
  const pid = encodeURIComponent("raw/proj");
  const restore = mockFetch({
    [`GET /api/v4/projects/${pid}/snippets/17`]: {
      status: 200,
      body: {
        id: 17,
        title: "p",
        visibility: "private",
        web_url: "https://git.example.org/raw/proj/-/snippets/17",
        raw_url: "https://git.example.org/raw/proj/-/snippets/17/raw",
        project_id: 5,
        files: [{
          path: "dir/a b.txt",
          raw_url:
            "https://git.example.org/raw/proj/-/snippets/17/raw/feature%2Fx/dir/a%20b.txt",
        }],
        created_at: "2026-09-21T00:00:00Z",
      },
    },
    [
      `GET /api/v4/projects/${pid}/snippets/17/files/${
        encodeURIComponent("feature/x")
      }/${encodeURIComponent("dir/a b.txt")}/raw`
    ]: {
      status: 200,
      body: "file text",
    },
  });
  try {
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await model.methods.get_snippet.execute(
      {
        id: 17,
        project: "raw/proj",
        includeContent: false,
        filePath: "dir/a b.txt",
      },
      context as any,
    );
    // mockFetch JSON-encodes bodies, so the text arrives quoted.
    assertEquals(
      (getWrittenResources()[0].data as any).content,
      '"file text"',
    );
  } finally {
    restore();
  }
});

Deno.test("get_snippet fetches a specific file's content via the API raw endpoint when filePath is given", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = (input: string | URL | Request) => {
    const url = typeof input === "string"
      ? input
      : input instanceof URL
      ? input.toString()
      : (input as Request).url;
    if (url.endsWith("/api/v4/snippets/12")) {
      return Promise.resolve(
        new Response(
          JSON.stringify({
            id: 12,
            title: "multi-file",
            visibility: "private",
            web_url: "https://git.example.org/-/snippets/12",
            raw_url: "https://git.example.org/-/snippets/12/raw",
            project_id: null,
            files: [
              {
                path: "a.txt",
                raw_url: "https://git.example.org/-/snippets/12/raw/main/a.txt",
              },
              {
                path: "b.txt",
                raw_url: "https://git.example.org/-/snippets/12/raw/main/b.txt",
              },
            ],
            created_at: "2026-09-21T00:00:00Z",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );
    }
    if (
      url ===
        "https://git.example.org/api/v4/snippets/12/files/main/b.txt/raw"
    ) {
      return Promise.resolve(
        new Response("content of b", {
          status: 200,
          headers: { "content-type": "text/plain" },
        }),
      );
    }
    // The whole-snippet raw_url should NOT be hit when filePath resolves
    // to a specific file's own raw_url.
    if (url === "https://git.example.org/api/v4/snippets/12/raw") {
      return Promise.resolve(
        new Response("WRONG FILE", { status: 200 }),
      );
    }
    return Promise.resolve(new Response("nope", { status: 404 }));
  };
  try {
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await model.methods.get_snippet.execute(
      { id: 12, includeContent: false, filePath: "b.txt" },
      context as any,
    );
    const d = getWrittenResources()[0].data as any;
    assertEquals(d.content, "content of b");
  } finally {
    globalThis.fetch = original;
  }
});

Deno.test("get_snippet throws instead of silently falling back to the whole-snippet raw content when filePath does not match any file", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = (input: string | URL | Request) => {
    const url = typeof input === "string"
      ? input
      : input instanceof URL
      ? input.toString()
      : (input as Request).url;
    if (url.endsWith("/api/v4/snippets/13")) {
      return Promise.resolve(
        new Response(
          JSON.stringify({
            id: 13,
            title: "multi-file",
            visibility: "private",
            web_url: "https://git.example.org/-/snippets/13",
            raw_url: "https://git.example.org/-/snippets/13/raw",
            project_id: null,
            files: [
              {
                path: "a.txt",
                raw_url: "https://git.example.org/-/snippets/13/raw/main/a.txt",
              },
            ],
            created_at: "2026-09-21T00:00:00Z",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );
    }
    // If the code wrongly falls back to the whole-snippet raw_url on a
    // filePath miss, this would be hit and the bug would go undetected —
    // fail the test loudly instead by returning content that would only
    // ever be seen if the fallback bug is present.
    if (url === "https://git.example.org/api/v4/snippets/13/raw") {
      return Promise.resolve(
        new Response("WRONG FILE — should never be fetched", {
          status: 200,
        }),
      );
    }
    return Promise.resolve(new Response("nope", { status: 404 }));
  };
  try {
    const { context } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await assertRejects(
      () =>
        model.methods.get_snippet.execute(
          { id: 13, includeContent: false, filePath: "c.txt" },
          context as any,
        ),
      Error,
      "c.txt",
    );
  } finally {
    globalThis.fetch = original;
  }
});

Deno.test("get_snippet works for a project snippet via /projects/:id/snippets/:id", async () => {
  const pid = encodeURIComponent("group/proj");
  const restore = mockFetch({
    [`GET /api/v4/projects/${pid}/snippets/3`]: {
      status: 200,
      body: {
        id: 3,
        title: "proj-snip",
        visibility: "private",
        web_url: "https://git.example.org/group/proj/-/snippets/3",
        raw_url: "https://git.example.org/group/proj/-/snippets/3/raw",
        project_id: 99,
        files: [{ path: "a.txt" }],
        created_at: "2026-09-21T00:00:00Z",
      },
    },
  });
  try {
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await model.methods.get_snippet.execute(
      { id: 3, project: "group/proj", includeContent: false },
      context as any,
    );
    const written = getWrittenResources()[0];
    assertEquals(written.name, "group~proj-snippet-3");
    const d = written.data as any;
    assertEquals(d.projectId, 99);
  } finally {
    restore();
  }
});

Deno.test("update_snippet sends only provided fields via PUT, mapping files to file_path", async () => {
  let capturedBody: any;
  const original = globalThis.fetch;
  globalThis.fetch = (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string"
      ? input
      : input instanceof URL
      ? input.toString()
      : (input as Request).url;
    if (url.endsWith("/api/v4/snippets/20") && init?.method === "PUT") {
      capturedBody = JSON.parse(init.body as string);
      return Promise.resolve(
        new Response(
          JSON.stringify({
            id: 20,
            title: "updated-title",
            visibility: "public",
            web_url: "https://git.example.org/-/snippets/20",
            raw_url: "https://git.example.org/-/snippets/20/raw",
            project_id: null,
            files: [{ path: "new.txt" }],
            created_at: "2026-09-21T00:00:00Z",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );
    }
    return Promise.resolve(new Response("nope", { status: 404 }));
  };
  try {
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await model.methods.update_snippet.execute(
      {
        id: 20,
        title: "updated-title",
        visibility: "public",
        files: [{ filePath: "new.txt", content: "new content" }],
      },
      context as any,
    );
    assertEquals(capturedBody.title, "updated-title");
    assertEquals(capturedBody.visibility, "public");
    assertEquals(capturedBody.files, [
      { action: "update", file_path: "new.txt", content: "new content" },
    ]);
    // description was not provided — must not be sent at all.
    assertEquals("description" in capturedBody, false);
    const d = getWrittenResources()[0].data as any;
    assertEquals(d.title, "updated-title");
    assertEquals(d.visibility, "public");
  } finally {
    globalThis.fetch = original;
  }
});

Deno.test("update_snippet sends per-file actions, previous_path for move, and no content for delete", async () => {
  let capturedBody: any;
  const original = globalThis.fetch;
  globalThis.fetch = (_input: string | URL | Request, init?: RequestInit) => {
    capturedBody = JSON.parse(init!.body as string);
    return Promise.resolve(
      new Response(
        JSON.stringify({ id: 23, title: "t", files: [] }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
  };
  try {
    const { context } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    const args = model.methods.update_snippet.arguments.parse({
      id: 23,
      files: [
        { action: "create", filePath: "a.txt", content: "a" },
        { action: "delete", filePath: "b.txt", content: "ignored" },
        { action: "move", filePath: "d.txt", previousPath: "c.txt" },
      ],
    });
    await model.methods.update_snippet.execute(args, context as any);
    assertEquals(capturedBody.files, [
      { action: "create", file_path: "a.txt", content: "a" },
      { action: "delete", file_path: "b.txt" },
      { action: "move", file_path: "d.txt", previous_path: "c.txt" },
    ]);
  } finally {
    globalThis.fetch = original;
  }
});

Deno.test("update_snippet sends empty-string content for an update", async () => {
  let capturedBody: any;
  const original = globalThis.fetch;
  globalThis.fetch = (_input: string | URL | Request, init?: RequestInit) => {
    capturedBody = JSON.parse(init!.body as string);
    return Promise.resolve(
      new Response(JSON.stringify({ id: 24, title: "t", files: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
  };
  try {
    const { context } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    const args = model.methods.update_snippet.arguments.parse({
      id: 24,
      files: [{ action: "update", filePath: "a", content: "" }],
    });
    await model.methods.update_snippet.execute(args, context as any);
    assertEquals(capturedBody.files, [
      { action: "update", file_path: "a", content: "" },
    ]);
  } finally {
    globalThis.fetch = original;
  }
});

Deno.test("update_snippet defaults a file's action to update and validates per-action fields", () => {
  const ok = model.methods.update_snippet.arguments.parse({
    id: 1,
    files: [{ filePath: "a.txt", content: "x" }],
  });
  assertEquals(ok.files![0].action, "update");
  for (
    const f of [
      { filePath: "a.txt" },
      { action: "create", filePath: "a.txt" },
      { action: "move", filePath: "b.txt" },
      {
        action: "update",
        filePath: "n.txt",
        previousPath: "o.txt",
        content: "x",
      },
    ]
  ) {
    const r = model.methods.update_snippet.arguments.safeParse({
      id: 1,
      files: [f],
    });
    assertEquals(r.success, false, JSON.stringify(f));
  }
});

Deno.test("update_snippet targets a project snippet's PUT endpoint when project is given", async () => {
  const pid = encodeURIComponent("group/proj");
  const restore = mockFetch({
    [`PUT /api/v4/projects/${pid}/snippets/21`]: {
      status: 200,
      body: {
        id: 21,
        title: "t",
        visibility: "private",
        web_url: "https://git.example.org/group/proj/-/snippets/21",
        raw_url: "https://git.example.org/group/proj/-/snippets/21/raw",
        project_id: 99,
        files: [],
        created_at: "2026-09-21T00:00:00Z",
      },
    },
  });
  try {
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await model.methods.update_snippet.execute(
      { id: 21, project: "group/proj", description: "d" },
      context as any,
    );
    const written = getWrittenResources()[0];
    assertEquals(written.name, "group~proj-snippet-21");
  } finally {
    restore();
  }
});

Deno.test("update_snippet rejects a call with no fields to update instead of sending an empty PUT", async () => {
  const original = globalThis.fetch;
  let called = false;
  globalThis.fetch = () => {
    called = true;
    return Promise.resolve(new Response("nope", { status: 404 }));
  };
  try {
    const { context } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await assertRejects(
      () =>
        model.methods.update_snippet.execute(
          { id: 22 },
          context as any,
        ),
      Error,
      "no fields to update",
    );
    assertEquals(called, false);
  } finally {
    globalThis.fetch = original;
  }
});

Deno.test("delete_snippet deletes an instance/personal snippet", async () => {
  const original = globalThis.fetch;
  let called = false;
  globalThis.fetch = (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string"
      ? input
      : input instanceof URL
      ? input.toString()
      : (input as Request).url;
    if (url.endsWith("/api/v4/snippets/30") && init?.method === "DELETE") {
      called = true;
      return Promise.resolve(new Response(null, { status: 204 }));
    }
    return Promise.resolve(new Response("nope", { status: 404 }));
  };
  try {
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await model.methods.delete_snippet.execute(
      { id: 30 },
      context as any,
    );
    assertEquals(called, true);
    const d = getWrittenResources()[0].data as any;
    assertEquals(d.id, 30);
    assertEquals(d.project, null);
    assertEquals(d.deleted, true);
    assertEquals(getWrittenResources()[0].name, "snippet-30");
  } finally {
    globalThis.fetch = original;
  }
});

Deno.test("delete_snippet deletes a project snippet", async () => {
  const pid = encodeURIComponent("group/proj");
  const original = globalThis.fetch;
  globalThis.fetch = (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string"
      ? input
      : input instanceof URL
      ? input.toString()
      : (input as Request).url;
    if (
      url.endsWith(
        `/api/v4/projects/${pid}/snippets/31`,
      ) && init?.method === "DELETE"
    ) {
      return Promise.resolve(new Response(null, { status: 204 }));
    }
    return Promise.resolve(new Response("nope", { status: 404 }));
  };
  try {
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await model.methods.delete_snippet.execute(
      { id: 31, project: "group/proj" },
      context as any,
    );
    const written = getWrittenResources()[0];
    assertEquals(written.name, "group~proj-snippet-31");
    const d = written.data as any;
    assertEquals(d.project, "group/proj");
  } finally {
    globalThis.fetch = original;
  }
});

Deno.test("delete_snippet throws a descriptive error on a non-2xx response (e.g. not found)", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = () =>
    Promise.resolve(
      new Response("404 Snippet Not Found", { status: 404 }),
    );
  try {
    const { context } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await assertRejects(
      () =>
        model.methods.delete_snippet.execute(
          { id: 999 },
          context as any,
        ),
      Error,
      "404",
    );
  } finally {
    globalThis.fetch = original;
  }
});

// =============================================================================
// Work Item Hierarchy and Type Tests
// =============================================================================

// Answers the lookups and each mutation with its own body, dispatching on the
// operation name, so a method reading the wrong response fails the test.
function mockWorkItemGraphql(responses: {
  lookup: unknown;
  update?: unknown;
  convert?: unknown;
}): { restore: () => void; bodies: () => any[] } {
  const original = globalThis.fetch;
  const all: any[] = [];
  globalThis.fetch = (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string"
      ? input
      : input instanceof URL
      ? input.toString()
      : (input as Request).url;
    if ((init?.method ?? "GET") !== "POST" || !url.includes("/api/graphql")) {
      return Promise.resolve(new Response("nope", { status: 404 }));
    }
    const body = JSON.parse(init!.body as string);
    all.push(body);
    const query: string = body.query;
    const payload = query.includes("query workItemParent(") ||
        query.includes("query workItemType(")
      ? responses.lookup
      : query.includes("mutation removeWorkItemParent(")
      ? responses.update
      : query.includes("mutation convertWorkItem(")
      ? responses.convert
      : undefined;
    if (payload === undefined) {
      return Promise.resolve(
        new Response(`unexpected query: ${query}`, { status: 500 }),
      );
    }
    return Promise.resolve(
      new Response(JSON.stringify(payload), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
  };
  return {
    restore: () => {
      globalThis.fetch = original;
    },
    bodies: () => all,
  };
}

function hierarchyWidget(hasParent: boolean, parent: string | null) {
  return { hasParent, parent: parent ? { reference: parent } : null };
}

function workItemLookup(opts: {
  type?: string;
  hasParent?: boolean;
  parent?: string | null;
  types?: Array<{ id: string; name: string }> | null;
  nodes?: unknown[];
}) {
  const parent = opts.parent ?? null;
  return {
    data: {
      project: {
        workItems: {
          nodes: opts.nodes ?? [{
            id: "gid://gitlab/WorkItem/42",
            workItemType: { name: opts.type ?? "Task" },
            widgets: [
              {},
              hierarchyWidget(opts.hasParent ?? parent !== null, parent),
            ],
          }],
        },
        workItemTypes: opts.types === null ? null : {
          nodes: opts.types ?? [
            { id: "gid://gitlab/WorkItems::Type/1", name: "Issue" },
            { id: "gid://gitlab/WorkItems::Type/5", name: "Task" },
          ],
        },
      },
    },
  };
}

function updateResponse(workItem: unknown, errors: string[] = []) {
  return { data: { workItemUpdate: { workItem, errors } } };
}

function convertResponse(workItem: unknown, errors: string[] = []) {
  return { data: { workItemConvert: { workItem, errors } } };
}

async function runRemoveParent(): Promise<
  ReturnType<typeof createModelTestContext>
> {
  const tc = createModelTestContext({ globalArgs: TEST_GLOBAL_ARGS });
  await model.methods.remove_work_item_parent.execute(
    { project: "group/proj", iid: 7 },
    tc.context as any,
  );
  return tc;
}

async function runConvert(
  type: string,
): Promise<ReturnType<typeof createModelTestContext>> {
  const tc = createModelTestContext({ globalArgs: TEST_GLOBAL_ARGS });
  await model.methods.convert_work_item_type.execute(
    { project: "group/proj", iid: 7, type },
    tc.context as any,
  );
  return tc;
}

Deno.test("remove_work_item_parent clears the parent and records it", async () => {
  const m = mockWorkItemGraphql({
    lookup: workItemLookup({ parent: "group/proj#1" }),
    update: updateResponse({ widgets: [{}, hierarchyWidget(false, null)] }),
  });
  try {
    const { getWrittenResources } = await runRemoveParent();
    const [lookup, update] = m.bodies();
    assertEquals(m.bodies().length, 2);
    assertEquals(lookup.query.includes("query workItemParent("), true);
    assertEquals(lookup.variables, { fullPath: "group/proj", iid: "7" });
    assertEquals(update.variables, { id: "gid://gitlab/WorkItem/42" });
    assertEquals(
      update.query.includes("hierarchyWidget: { parentId: null }"),
      true,
    );
    const written = getWrittenResources().find((x) =>
      x.specName === "workItemParent"
    )!;
    assertEquals(written.name, "group~proj-work-item-7-parent");
    const d = written.data as any;
    assertEquals(d.previousParent, "group/proj#1");
    assertEquals(d.parent, null);
  } finally {
    m.restore();
  }
});

Deno.test("remove_work_item_parent skips the mutation when there is no parent", async () => {
  const m = mockWorkItemGraphql({ lookup: workItemLookup({}) });
  try {
    const { getWrittenResources } = await runRemoveParent();
    assertEquals(m.bodies().length, 1);
    const d = getWrittenResources().find((x) =>
      x.specName === "workItemParent"
    )!.data as any;
    assertEquals(d.previousParent, null);
  } finally {
    m.restore();
  }
});

Deno.test("remove_work_item_parent fails before mutating when the parent is unreadable", async () => {
  const m = mockWorkItemGraphql({
    lookup: workItemLookup({ hasParent: true, parent: null }),
    update: updateResponse({ widgets: [hierarchyWidget(false, null)] }),
  });
  try {
    await assertRejects(
      runRemoveParent,
      Error,
      "has a parent this token cannot read",
    );
    assertEquals(m.bodies().length, 1);
  } finally {
    m.restore();
  }
});

Deno.test("remove_work_item_parent throws when GitLab keeps the parent", async () => {
  const m = mockWorkItemGraphql({
    lookup: workItemLookup({ parent: "group/proj#1" }),
    update: updateResponse({
      widgets: [hierarchyWidget(true, "group/proj#1")],
    }),
  });
  try {
    await assertRejects(runRemoveParent, Error, "kept parent group/proj#1");
  } finally {
    m.restore();
  }
});

Deno.test("remove_work_item_parent throws when the response omits the hierarchy widget", async () => {
  for (const workItem of [null, { widgets: [{}] }]) {
    const m = mockWorkItemGraphql({
      lookup: workItemLookup({ parent: "group/proj#1" }),
      update: updateResponse(workItem),
    });
    try {
      await assertRejects(runRemoveParent, Error, "removal is unconfirmed");
    } finally {
      m.restore();
    }
  }
});

Deno.test("remove_work_item_parent throws when the lookup has no hierarchy widget", async () => {
  const m = mockWorkItemGraphql({
    lookup: workItemLookup({
      nodes: [{
        id: "gid://gitlab/WorkItem/42",
        workItemType: { name: "Task" },
        widgets: [{}],
      }],
    }),
  });
  try {
    await assertRejects(runRemoveParent, Error, "has no hierarchy widget");
    assertEquals(m.bodies().length, 1);
  } finally {
    m.restore();
  }
});

Deno.test("remove_work_item_parent throws when the work item is not found", async () => {
  const m = mockWorkItemGraphql({ lookup: workItemLookup({ nodes: [] }) });
  try {
    await assertRejects(
      runRemoveParent,
      Error,
      "work item group/proj#7 not found",
    );
    assertEquals(m.bodies().length, 1);
  } finally {
    m.restore();
  }
});

Deno.test("remove_work_item_parent surfaces workItemUpdate errors", async () => {
  const m = mockWorkItemGraphql({
    lookup: workItemLookup({ parent: "group/proj#1" }),
    update: updateResponse(null, ["not allowed"]),
  });
  try {
    await assertRejects(
      runRemoveParent,
      Error,
      "workItemUpdate failed: not allowed",
    );
  } finally {
    m.restore();
  }
});

Deno.test("remove_work_item_parent throws on a null workItemUpdate payload", async () => {
  const m = mockWorkItemGraphql({
    lookup: workItemLookup({ parent: "group/proj#1" }),
    update: { data: { workItemUpdate: null } },
  });
  try {
    await assertRejects(runRemoveParent, Error, "workItemUpdate returned null");
  } finally {
    m.restore();
  }
});

Deno.test("convert_work_item_type resolves the type name to its ID", async () => {
  const m = mockWorkItemGraphql({
    lookup: workItemLookup({}),
    convert: convertResponse({ workItemType: { name: "Issue" } }),
  });
  try {
    const { getWrittenResources } = await runConvert(" issue ");
    const [lookup, convert] = m.bodies();
    assertEquals(m.bodies().length, 2);
    assertEquals(lookup.query.includes("query workItemType("), true);
    // hasParent needs GitLab 17.2+; the type lookup must not depend on it.
    assertEquals(lookup.query.includes("hasParent"), false);
    assertEquals(lookup.variables, { fullPath: "group/proj", iid: "7" });
    assertEquals(convert.variables, {
      id: "gid://gitlab/WorkItem/42",
      typeId: "gid://gitlab/WorkItems::Type/1",
    });
    const written = getWrittenResources().find((x) =>
      x.specName === "workItemType"
    )!;
    assertEquals(written.name, "group~proj-work-item-7-type");
    const d = written.data as any;
    assertEquals(d.previousType, "Task");
    assertEquals(d.type, "Issue");
  } finally {
    m.restore();
  }
});

Deno.test("convert_work_item_type skips the mutation when the type already matches", async () => {
  const m = mockWorkItemGraphql({ lookup: workItemLookup({ type: "Issue" }) });
  try {
    const { getWrittenResources } = await runConvert("Issue");
    assertEquals(m.bodies().length, 1);
    const d = getWrittenResources().find((x) => x.specName === "workItemType")!
      .data as any;
    assertEquals(d.previousType, "Issue");
    assertEquals(d.type, "Issue");
  } finally {
    m.restore();
  }
});

Deno.test("convert_work_item_type rejects an unknown type name", async () => {
  const m = mockWorkItemGraphql({ lookup: workItemLookup({}) });
  try {
    await assertRejects(
      () => runConvert("Epic"),
      Error,
      'unknown type "Epic" (available: Issue, Task)',
    );
    assertEquals(m.bodies().length, 1);
  } finally {
    m.restore();
  }
});

Deno.test("convert_work_item_type throws when GitLab returns no work item types", async () => {
  for (const types of [null, []]) {
    const m = mockWorkItemGraphql({ lookup: workItemLookup({ types }) });
    try {
      await assertRejects(
        () => runConvert("Issue"),
        Error,
        "GitLab returned no work item types for group/proj",
      );
    } finally {
      m.restore();
    }
  }
});

Deno.test("convert_work_item_type surfaces workItemConvert errors", async () => {
  const m = mockWorkItemGraphql({
    lookup: workItemLookup({}),
    convert: convertResponse(null, ["cannot convert"]),
  });
  try {
    await assertRejects(
      () => runConvert("Issue"),
      Error,
      "workItemConvert failed: cannot convert",
    );
  } finally {
    m.restore();
  }
});

Deno.test("convert_work_item_type throws on a null workItemConvert payload", async () => {
  const m = mockWorkItemGraphql({
    lookup: workItemLookup({}),
    convert: { data: { workItemConvert: null } },
  });
  try {
    await assertRejects(
      () => runConvert("Issue"),
      Error,
      "workItemConvert returned null",
    );
  } finally {
    m.restore();
  }
});

Deno.test("convert_work_item_type throws when the mutation returns no work item", async () => {
  const m = mockWorkItemGraphql({
    lookup: workItemLookup({}),
    convert: convertResponse(null),
  });
  try {
    await assertRejects(
      () => runConvert("Issue"),
      Error,
      "returned no work item type",
    );
  } finally {
    m.restore();
  }
});

Deno.test("every method rejects non-integer and non-positive iids", () => {
  // Other required fields are omitted, so parsing always fails; the check is
  // whether the iid itself is flagged, with a valid iid as the control.
  const iidIssues = (schema: any, input: Record<string, unknown>) =>
    schema.safeParse(input).error?.issues.filter((i: any) =>
      i.path[0] === "iid" || i.path[0] === "iids"
    ) ?? [];
  const checked: string[] = [];
  for (const [name, method] of Object.entries(model.methods)) {
    const shape = (method.arguments as any).shape ?? {};
    const key = "iid" in shape ? "iid" : "iids" in shape ? "iids" : null;
    if (!key) continue;
    checked.push(name);
    const wrap = (v: number) => ({ [key]: key === "iids" ? [v] : v });
    assertEquals(iidIssues(method.arguments, wrap(5)), [], `${name} iid 5`);
    for (const bad of [0, -3, 1.5]) {
      assertEquals(
        iidIssues(method.arguments, wrap(bad)).length > 0,
        true,
        `${name} accepted iid ${bad}`,
      );
    }
  }
  // Fixed count on purpose: a method whose arguments stop exposing `.shape`
  // would otherwise be skipped silently. Update it when iid methods change.
  assertEquals(checked.length, 30);
});

Deno.test("every method rejects non-integer and non-positive numeric ids", () => {
  // Same shape as the iid test above: required fields are omitted, so the
  // check is whether the named argument itself is flagged, with 5 as control.
  const idArgs = [
    "noteId",
    "pipelineId",
    "jobId",
    "scheduleId",
    "id",
    "issueLinkId",
  ];
  const argIssues = (schema: any, key: string, v: unknown) =>
    schema.safeParse({ [key]: v }).error?.issues.filter((i: any) =>
      i.path[0] === key
    ) ?? [];
  const checked: string[] = [];
  for (const [name, method] of Object.entries(model.methods)) {
    const shape = (method.arguments as any).shape ?? {};
    for (const key of idArgs) {
      if (!(key in shape)) continue;
      checked.push(`${name}.${key}`);
      assertEquals(argIssues(method.arguments, key, 5), [], `${name} ${key} 5`);
      for (const bad of [0, -3, 1.5]) {
        assertEquals(
          argIssues(method.arguments, key, bad).length > 0,
          true,
          `${name} accepted ${key} ${bad}`,
        );
      }
    }
  }
  // Fixed list on purpose, so an id argument added without the constraint,
  // or a method whose arguments stop exposing `.shape`, fails here.
  assertEquals(checked.sort(), [
    "cancel_pipeline.pipelineId",
    "delete_issue_link.issueLinkId",
    "delete_issue_note.noteId",
    "delete_mr_note.noteId",
    "delete_snippet.id",
    "get_issue.id",
    "get_job_log.jobId",
    "get_pipeline_jobs.pipelineId",
    "get_snippet.id",
    "list_pipeline_bridges.pipelineId",
    "play_pipeline_schedule.scheduleId",
    "retry_job.jobId",
    "retry_pipeline.pipelineId",
    "update_issue_note.noteId",
    "update_mr_note.noteId",
    "update_snippet.id",
  ]);
});

Deno.test("get_job_log tailLines must be a positive integer up to 10000", () => {
  const schema = model.methods.get_job_log.arguments;
  const ok = { project: "g/p", jobId: 1 };
  assertEquals(schema.parse(ok).tailLines, 200);
  assertEquals(schema.safeParse({ ...ok, tailLines: 1 }).success, true);
  assertEquals(schema.safeParse({ ...ok, tailLines: 10_000 }).success, true);
  for (const bad of [0, -1, 1.5, 10_001]) {
    assertEquals(
      schema.safeParse({ ...ok, tailLines: bad }).success,
      false,
      `accepted tailLines ${bad}`,
    );
  }
});

Deno.test("create_issue and update_issue reject invalid milestone ids", () => {
  const issues = (name: "create_issue" | "update_issue", v: unknown) =>
    model.methods[name].arguments.safeParse({ milestone: v }).error?.issues
      .filter((i: any) => i.path[0] === "milestone") ?? [];
  for (const name of ["create_issue", "update_issue"] as const) {
    for (const good of [5, "5", "v1.0", "1.5"]) {
      assertEquals(
        issues(name, good),
        [],
        `${name} rejected milestone ${good}`,
      );
    }
    for (const bad of [-3, 1.5, ""]) {
      assertEquals(
        issues(name, bad).length > 0,
        true,
        `${name} accepted milestone ${JSON.stringify(bad)}`,
      );
    }
  }
  // GraphQL create has no "no milestone" id, so 0 is rejected there; REST
  // update reads milestone_id 0 as "unassign", so it is allowed there.
  for (const zero of [0, "0", "000"]) {
    assertEquals(issues("create_issue", zero).length > 0, true);
    assertEquals(issues("update_issue", zero), []);
  }
});

Deno.test("update_issue milestone 0 sends milestone_id 0 to clear it", async () => {
  const original = globalThis.fetch;
  let sentBody: any = null;
  let otherCalls = 0;
  globalThis.fetch = (input: any, init?: any) => {
    const url = typeof input === "string" ? input : input.url;
    if (init?.method === "PUT" && url.includes("/issues/5")) {
      sentBody = JSON.parse(init.body as string);
      return Promise.resolve(
        new Response(
          JSON.stringify({
            iid: 5,
            title: "t",
            description: "",
            state: "opened",
            web_url: "https://git.example.org/org/repo/-/issues/5",
            labels: [],
            created_at: "2026-01-01T00:00:00Z",
            updated_at: "2026-06-10T00:00:00Z",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );
    }
    otherCalls++;
    return Promise.resolve(new Response("not found", { status: 404 }));
  };
  try {
    for (const milestone of [0, "0"]) {
      sentBody = null;
      const { context } = createModelTestContext({
        globalArgs: TEST_GLOBAL_ARGS,
      });
      const args = model.methods.update_issue.arguments.parse({
        project: "org/repo",
        iid: 5,
        milestone,
      });
      await model.methods.update_issue.execute(args as any, context as any);
      assertEquals(sentBody.milestone_id, 0, `milestone ${milestone}`);
    }
    // No milestone title lookup: 0 is an id, not a title.
    assertEquals(otherCalls, 0);
  } finally {
    globalThis.fetch = original;
  }
});

Deno.test("convert_work_item_type throws when GitLab keeps the old type", async () => {
  const m = mockWorkItemGraphql({
    lookup: workItemLookup({}),
    convert: convertResponse({ workItemType: { name: "Task" } }),
  });
  try {
    await assertRejects(
      () => runConvert("Issue"),
      Error,
      "GitLab kept type Task (requested Issue)",
    );
  } finally {
    m.restore();
  }
});

Deno.test("convert_work_item_type throws when the work item has no type", async () => {
  const m = mockWorkItemGraphql({
    lookup: workItemLookup({
      nodes: [{ id: "gid://gitlab/WorkItem/42", workItemType: null }],
    }),
  });
  try {
    await assertRejects(
      () => runConvert("Issue"),
      Error,
      "has no work item type",
    );
    assertEquals(m.bodies().length, 1);
  } finally {
    m.restore();
  }
});

Deno.test("remove_work_item_parent explains GitLab's link-not-found permission error", async () => {
  const m = mockWorkItemGraphql({
    lookup: workItemLookup({ parent: "other/proj#1" }),
    update: updateResponse(null, ["No Work Item Link found"]),
  });
  try {
    await assertRejects(
      runRemoveParent,
      Error,
      "No Work Item Link found (the token must be able to administer both the work item and its parent other/proj#1)",
    );
  } finally {
    m.restore();
  }
});

Deno.test("convert_work_item_type treats a case-only type difference as already converted", async () => {
  const m = mockWorkItemGraphql({ lookup: workItemLookup({ type: "issue" }) });
  try {
    await runConvert("Issue");
    assertEquals(m.bodies().length, 1);
  } finally {
    m.restore();
  }
});

Deno.test("every authenticated client request refuses redirects instead of forwarding the token", async () => {
  const original = globalThis.fetch;
  const cases: Array<[string, string, Record<string, unknown>]> = [
    ["list_projects", "graphql", {}],
    ["get_snippet", "get instance", { id: 1 }],
    ["get_snippet", "get project", { id: 1, project: "g/p" }],
    ["list_snippets", "list instance", {}],
    ["list_snippets", "list project", { project: "g/p" }],
    ["create_snippet", "post instance", {
      title: "t",
      files: [{ filePath: "a", content: "c" }],
      visibility: "private",
      description: "",
    }],
    ["create_snippet", "post project", {
      title: "t",
      files: [{ filePath: "a", content: "c" }],
      visibility: "private",
      description: "",
      project: "g/p",
    }],
    ["update_snippet", "put instance", { id: 1, title: "t" }],
    ["update_snippet", "put project", { id: 1, title: "t", project: "g/p" }],
    ["delete_snippet", "delete instance", { id: 1 }],
    ["delete_snippet", "delete project", { id: 1, project: "g/p" }],
    ["get_job_log", "project text", { project: "g/p", jobId: 1 }],
    ["get_file", "project text or null", {
      project: "g/p",
      filePath: "a.txt",
      ref: "main",
    }],
  ];
  try {
    for (const [method, label, args] of cases) {
      const seen: Array<{ url: string; redirect?: RequestRedirect }> = [];
      globalThis.fetch = (
        input: string | URL | Request,
        init?: RequestInit,
      ) => {
        const url = typeof input === "string"
          ? input
          : input instanceof URL
          ? input.toString()
          : (input as Request).url;
        seen.push({ url, redirect: init?.redirect });
        return Promise.resolve(
          new Response(null, {
            status: 302,
            headers: { location: "https://idp.example.com/login" },
          }),
        );
      };
      const { context } = createModelTestContext({
        globalArgs: TEST_GLOBAL_ARGS,
      });
      await assertRejects(
        () => (model.methods as any)[method].execute(args, context as any),
        Error,
        "unexpected redirect",
        label,
      );
      assertEquals(seen.length, 1, label);
      assertEquals(seen[0].redirect, "manual", label);
      assertEquals(
        new URL(seen[0].url).host === "idp.example.com",
        false,
        label,
      );
    }
  } finally {
    globalThis.fetch = original;
  }
});

Deno.test("redirect errors omit the Location query string and hint at moved projects", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = () =>
    Promise.resolve(
      new Response(null, {
        status: 301,
        headers: {
          location:
            "https://git.example.org/api/v4/projects/new%2Fpath/snippets/1?state=SECRET&code=SECRET2#frag",
        },
      }),
    );
  try {
    const { context } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    const err = await assertRejects(
      () =>
        model.methods.get_snippet.execute(
          { id: 1, project: "old/path", includeContent: false },
          context as any,
        ),
      Error,
      "unexpected redirect (301)",
    );
    assertEquals(err.message.includes("SECRET"), false);
    assertEquals(err.message.includes("projects/new%2Fpath/snippets/1"), true);
    assertEquals(err.message.includes("moved or renamed"), true);
  } finally {
    globalThis.fetch = original;
  }
});

Deno.test("check_mr_merge_endpoint reports a redirect status without following it", async () => {
  const original = globalThis.fetch;
  const seen: Array<RequestRedirect | undefined> = [];
  globalThis.fetch = (_input: string | URL | Request, init?: RequestInit) => {
    seen.push(init?.redirect);
    return Promise.resolve(
      new Response(null, {
        status: 302,
        headers: { location: "https://idp.example.com/login" },
      }),
    );
  };
  try {
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await model.methods.check_mr_merge_endpoint.execute(
      { project: "group/proj", iid: 12 },
      context as any,
    );
    const d = getWrittenResources().find((r) =>
      r.specName === "mrMergeEndpointCheck"
    )!.data as any;
    assertEquals(d.status, 302);
    assertEquals(seen, ["manual"]);
  } finally {
    globalThis.fetch = original;
  }
});

Deno.test("redirect errors do not echo an opaque-origin Location", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = () =>
    Promise.resolve(
      new Response(null, {
        status: 302,
        headers: { location: "data:text/html,alert(1)" },
      }),
    );
  try {
    const { context } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    const err = await assertRejects(
      () =>
        model.methods.get_snippet.execute(
          { id: 1, includeContent: false },
          context as any,
        ),
      Error,
      "unexpected redirect (302)",
    );
    assertEquals(err.message.includes("alert"), false);
    assertEquals(err.message.includes("unsupported location"), true);
  } finally {
    globalThis.fetch = original;
  }
});

Deno.test("merge warns instead of claiming success when GitLab has not finished the merge", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = () =>
    Promise.resolve(
      new Response(
        JSON.stringify({ iid: 10, state: "opened", labels: [] }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
  try {
    const { context, getLogsByLevel, getWrittenResources } =
      createModelTestContext({ globalArgs: TEST_GLOBAL_ARGS });
    await model.methods.merge.execute(
      { project: "org/repo", iid: 10, squash: false },
      context as any,
    );
    assertEquals((getWrittenResources()[0].data as any).state, "opened");
    assertEquals(getLogsByLevel("warning").length, 1);
    assertEquals(
      getLogsByLevel("info").some((l: any) => l.message.includes("Merged MR")),
      false,
    );
  } finally {
    globalThis.fetch = original;
  }
});

Deno.test("merge sends an upper-case sha lower-case", async () => {
  const original = globalThis.fetch;
  let sent: Record<string, unknown> | undefined;
  globalThis.fetch = (_input: any, init?: any) => {
    sent = JSON.parse(init.body);
    return Promise.resolve(
      new Response(JSON.stringify({ iid: 10, state: "merged", labels: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
  };
  try {
    const { context } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await model.methods.merge.execute(
      {
        project: "org/repo",
        iid: 10,
        squash: false,
        sha: "ABCDEF0123456789ABCDEF0123456789ABCDEF01",
      },
      context as any,
    );
    assertEquals(sent?.sha, "abcdef0123456789abcdef0123456789abcdef01");
  } finally {
    globalThis.fetch = original;
  }
});

Deno.test("merge arguments convert to JSON Schema with sha documented", async () => {
  const { z } = await import("npm:zod@4.6.7");
  const schema = z.toJSONSchema(model.methods.merge.arguments) as any;
  assertEquals(schema.properties.sha.type, "string");
});

// =============================================================================
// Issue lookup by global id, note pagination, issue links (2026.12.20.1)
// =============================================================================

/** A fetch mock that answers each request from a handler and records it. */
function mockFetchHandler(
  handler: (
    method: string,
    url: URL,
    body: any,
  ) => { status: number; body: unknown } | undefined,
): {
  restore: () => void;
  calls: Array<{ method: string; url: URL; body: any }>;
} {
  const original = globalThis.fetch;
  const calls: Array<{ method: string; url: URL; body: any }> = [];
  globalThis.fetch = (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(
      typeof input === "string"
        ? input
        : input instanceof URL
        ? input.toString()
        : (input as Request).url,
    );
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(init.body as string) : undefined;
    calls.push({ method, url, body });
    const r = handler(method, url, body) ?? { status: 404, body: "nope" };
    return Promise.resolve(
      new Response(JSON.stringify(r.body), {
        status: r.status,
        headers: { "content-type": "application/json" },
      }),
    );
  };
  return {
    restore: () => {
      globalThis.fetch = original;
    },
    calls,
  };
}

const ISSUE_NODE = {
  id: "gid://gitlab/Issue/4321",
  iid: "12",
  title: "Adopt a tool",
  description: "Body",
  state: "opened",
  webUrl: "https://git.example.org/org/sub/repo/-/issues/12",
  reference: "org/sub/repo#12",
  labels: { nodes: [{ title: "status::open" }] },
  assignees: { nodes: [{ username: "ada" }] },
  createdAt: "2026-10-01T00:00:00Z",
  updatedAt: "2026-10-02T00:00:00Z",
};

Deno.test("get_issue argument schema accepts an id instead of project and iid", () => {
  const args = model.methods.get_issue.arguments;
  assertEquals(args.safeParse({ id: 4321 }).success, true);
  assertEquals(args.safeParse({ id: "gid://gitlab/Issue/4321" }).success, true);
  assertEquals(args.safeParse({ iid: 3 }).success, false);
  assertEquals(args.safeParse({}).success, false);
});

Deno.test("get_issue by global id queries issue(id:) and keys the resource by project and iid", async () => {
  const cap = mockGraphqlCapture({ data: { issue: ISSUE_NODE } });
  try {
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await model.methods.get_issue.execute({ id: 4321 }, context as any);
    assertEquals(cap.vars(), { id: "gid://gitlab/Issue/4321" });
    const [written] = getWrittenResources();
    assertEquals(written.name, "org~sub~repo-12");
    const data = written.data as any;
    assertEquals(data.project, "org/sub/repo");
    assertEquals(data.iid, 12);
    assertEquals(data.id, 4321);
    assertEquals(data.reference, "org/sub/repo#12");
    assertEquals(data.assignees, ["ada"]);
  } finally {
    cap.restore();
  }
});

Deno.test("get_issue by global id accepts the gid form and fails clearly when missing", async () => {
  const cap = mockGraphqlCapture({ data: { issue: null } });
  try {
    const { context } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await assertRejects(
      () =>
        model.methods.get_issue.execute(
          { id: "gid://gitlab/Issue/9" },
          context as any,
        ),
      Error,
      "Issue with global ID 9 not found",
    );
    assertEquals(cap.vars(), { id: "gid://gitlab/Issue/9" });
    await assertRejects(
      () =>
        model.methods.get_issue.execute(
          { id: "gid://gitlab/MergeRequest/9" },
          context as any,
        ),
      Error,
      "is not an issue global ID",
    );
  } finally {
    cap.restore();
  }
});

Deno.test("get_issue by project and iid reports id, reference and assignees", async () => {
  const restore = mockGraphqlFetch({
    data: { project: { issue: ISSUE_NODE } },
  });
  try {
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await model.methods.get_issue.execute(
      { project: "org/sub/repo", iid: 12 },
      context as any,
    );
    const data = getWrittenResources()[0].data as any;
    assertEquals([data.id, data.reference], [4321, "org/sub/repo#12"]);
  } finally {
    restore();
  }
});

Deno.test("list_issue_notes pages with the end cursor up to limit and flags system notes", async () => {
  const note = (n: number, system = false) => ({
    id: `gid://gitlab/Note/${n}`,
    body: `note ${n}`,
    system,
    createdAt: `2026-10-0${n}T00:00:00Z`,
    author: { username: "ada" },
  });
  const pages: Record<string, any> = {
    first: {
      nodes: [note(1), note(2, true)],
      pageInfo: { hasNextPage: true, endCursor: "c2" },
    },
    c2: {
      nodes: [note(3)],
      pageInfo: { hasNextPage: false, endCursor: "c3" },
    },
  };
  const mock = mockFetchHandler((_m, _u, body) => ({
    status: 200,
    body: {
      data: {
        project: {
          issue: { notes: pages[body.variables.after ?? "first"] },
        },
      },
    },
  }));
  try {
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await model.methods.list_issue_notes.execute(
      { project: "org/repo", iid: 3, limit: 500 },
      context as any,
    );
    const data = getWrittenResources()[0].data as any;
    assertEquals(data.notes.map((n: any) => [n.id, n.system]), [
      [1, false],
      [2, true],
      [3, false],
    ]);
    assertEquals(data.truncated, false);
    assertEquals(mock.calls.map((c) => c.body.variables.after), [null, "c2"]);
  } finally {
    mock.restore();
  }
});

Deno.test("list_issue_notes stops at limit and reports truncated", async () => {
  const mock = mockFetchHandler((_m, _u, body) => ({
    status: 200,
    body: {
      data: {
        project: {
          issue: {
            notes: {
              nodes: Array.from(
                { length: body.variables.first },
                (_, i) => ({
                  id: `gid://gitlab/Note/${i + 1}`,
                  body: "x",
                  system: false,
                  createdAt: "2026-10-01T00:00:00Z",
                  author: null,
                }),
              ),
              pageInfo: { hasNextPage: true, endCursor: "next" },
            },
          },
        },
      },
    },
  }));
  try {
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await model.methods.list_issue_notes.execute(
      { project: "org/repo", iid: 3, limit: 2 },
      context as any,
    );
    const data = getWrittenResources()[0].data as any;
    assertEquals([data.count, data.truncated], [2, true]);
    assertEquals(mock.calls.length, 1);
  } finally {
    mock.restore();
  }
});

Deno.test("list_issue_notes fails when the issue is not found", async () => {
  const restore = mockGraphqlFetch({ data: { project: { issue: null } } });
  try {
    const { context } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await assertRejects(
      () =>
        model.methods.list_issue_notes.execute(
          { project: "org/repo", iid: 404 },
          context as any,
        ),
      Error,
      "Issue #404 not found",
    );
  } finally {
    restore();
  }
});

const LINKED = [
  {
    id: 900,
    iid: 7,
    issue_link_id: 55,
    link_type: "is_blocked_by",
    title: "Blocker",
    state: "opened",
    web_url: "https://git.example.org/org/other/-/issues/7",
    references: { full: "org/other#7" },
  },
  {
    id: 901,
    iid: 8,
    issue_link_id: 56,
    link_type: "relates_to",
    title: "No references field",
    state: "closed",
    web_url: "https://git.example.org/org/repo/-/issues/8",
  },
];

Deno.test("list_issue_links maps each linked issue with its link id and type", async () => {
  const mock = mockFetchHandler((method, url) =>
    method === "GET" &&
      url.pathname === "/api/v4/projects/org%2Frepo/issues/3/links"
      ? { status: 200, body: LINKED }
      : undefined
  );
  try {
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await model.methods.list_issue_links.execute(
      { project: "org/repo", iid: 3 },
      context as any,
    );
    const [written] = getWrittenResources();
    assertEquals(written.specName, "issueLinks");
    assertEquals(written.name, "org~repo-issue-3-links");
    const data = written.data as any;
    assertEquals(data.count, 2);
    assertEquals(data.links[0], {
      issueLinkId: 55,
      linkType: "is_blocked_by",
      id: 900,
      iid: 7,
      project: "org/other",
      reference: "org/other#7",
      title: "Blocker",
      state: "opened",
      webUrl: "https://git.example.org/org/other/-/issues/7",
    });
    // Without references, the project comes from the web URL.
    assertEquals(
      [data.links[1].project, data.links[1].reference],
      ["org/repo", "org/repo#8"],
    );
  } finally {
    mock.restore();
  }
});

Deno.test("create_issue_link posts the target and reads the new link's id back", async () => {
  const mock = mockFetchHandler((method, url) => {
    if (
      method === "POST" &&
      url.pathname === "/api/v4/projects/org%2Frepo/issues/3/links"
    ) {
      return {
        status: 201,
        body: {
          source_issue: { id: 300, iid: 3 },
          target_issue: { id: 900, iid: 7 },
          link_type: "is_blocked_by",
        },
      };
    }
    if (method === "GET") return { status: 200, body: LINKED };
    return undefined;
  });
  try {
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await model.methods.create_issue_link.execute(
      {
        project: "org/repo",
        iid: 3,
        targetProject: "org/other",
        targetIid: 7,
        linkType: "is_blocked_by",
      },
      context as any,
    );
    assertEquals(mock.calls[0].body, {
      target_project_id: "org/other",
      target_issue_iid: "7",
      link_type: "is_blocked_by",
    });
    const [written] = getWrittenResources();
    assertEquals(written.specName, "issueLink");
    assertEquals(written.name, "org~repo-issue-3-link-55");
    assertEquals(
      [(written.data as any).issueLinkId, (written.data as any).linkType],
      [55, "is_blocked_by"],
    );
  } finally {
    mock.restore();
  }
});

Deno.test("create_issue_link surfaces GitLab's refusal with its status", async () => {
  const mock = mockFetchHandler((method) =>
    method === "POST"
      ? { status: 409, body: { message: "Issue(s) already assigned" } }
      : undefined
  );
  try {
    const { context } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await assertRejects(
      () =>
        model.methods.create_issue_link.execute(
          {
            project: "org/repo",
            iid: 3,
            targetProject: "org/other",
            targetIid: 7,
          },
          context as any,
        ),
      Error,
      "409",
    );
  } finally {
    mock.restore();
  }
});

Deno.test("delete_issue_link deletes the link by id and records it", async () => {
  const mock = mockFetchHandler((method, url) =>
    method === "DELETE" &&
      url.pathname === "/api/v4/projects/org%2Frepo/issues/3/links/55"
      ? { status: 200, body: { link_type: "relates_to" } }
      : undefined
  );
  try {
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await model.methods.delete_issue_link.execute(
      { project: "org/repo", iid: 3, issueLinkId: 55 },
      context as any,
    );
    const [written] = getWrittenResources();
    assertEquals(written.specName, "issueLinkDeleted");
    assertEquals((written.data as any).deleted, true);
  } finally {
    mock.restore();
  }
});

// =============================================================================
// Review fixes: EE is_blocked_by read-back, read-back failure, get_issue ids
// =============================================================================

/** Runs create_issue_link for org/repo#3 -> org/other#7 against a handler. */
async function runCreateLink(
  post: Record<string, unknown>,
  get: { status: number; body: unknown },
  linkType: "relates_to" | "blocks" | "is_blocked_by" = "is_blocked_by",
) {
  const mock = mockFetchHandler((method, url) => {
    if (
      method === "POST" &&
      url.pathname === "/api/v4/projects/org%2Frepo/issues/3/links"
    ) return { status: 201, body: post };
    if (method === "GET") return get;
    return undefined;
  });
  const { context, getWrittenResources } = createModelTestContext({
    globalArgs: TEST_GLOBAL_ARGS,
  });
  try {
    await model.methods.create_issue_link.execute(
      {
        project: "org/repo",
        iid: 3,
        targetProject: "org/other",
        targetIid: 7,
        linkType,
      },
      context as any,
    );
    return getWrittenResources();
  } finally {
    mock.restore();
  }
}

Deno.test("create_issue_link finds an EE is_blocked_by link whose response swaps source and target", async () => {
  // EE stores is_blocked_by as a blocks link from the target, so the
  // response names the source issue (300) as target_issue.
  const [written] = await runCreateLink(
    {
      source_issue: { id: 900, iid: 7 },
      target_issue: { id: 300, iid: 3 },
      link_type: "blocks",
    },
    { status: 200, body: LINKED },
  );
  assertEquals(written.name, "org~repo-issue-3-link-55");
  assertEquals(
    [(written.data as any).issueLinkId, (written.data as any).linkType],
    [55, "is_blocked_by"],
  );
});

Deno.test("create_issue_link uses the link id GitLab returns when present", async () => {
  // GitLab 18.9+ returns id; it wins even when the issue ids would not match.
  const [written] = await runCreateLink(
    { id: 56, source_issue: { id: 1 }, target_issue: { id: 2 } },
    { status: 200, body: LINKED },
    "relates_to",
  );
  assertEquals((written.data as any).issueLinkId, 56);
});

Deno.test("create_issue_link falls back to project and iid when the response names no issue ids", async () => {
  const [written] = await runCreateLink(
    { link_type: "is_blocked_by" },
    { status: 200, body: LINKED },
  );
  assertEquals((written.data as any).issueLinkId, 55);
});

Deno.test("create_issue_link says the link exists when reading it back fails", async () => {
  await assertRejects(
    () =>
      runCreateLink(
        { source_issue: { id: 300 }, target_issue: { id: 900 } },
        { status: 502, body: { message: "bad gateway" } },
      ),
    Error,
    "GitLab created the link from issue #3 in org/repo to org/other#7, but reading it back failed",
  );
});

Deno.test("create_issue_link keeps a read-back timeout as the error's cause", async () => {
  const original = globalThis.fetch;
  globalThis.fetch =
    ((_url: string, init?: RequestInit) =>
      init?.method === "POST"
        ? Promise.resolve(
          new Response(JSON.stringify({ source_issue: { id: 300 } }), {
            status: 201,
          }),
        )
        : Promise.reject(
          new DOMException("timed out", "TimeoutError"),
        )) as typeof fetch;
  try {
    const { context } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    const err = await assertRejects(
      () =>
        model.methods.create_issue_link.execute(
          {
            project: "org/repo",
            iid: 3,
            targetProject: "org/other",
            targetIid: 7,
            linkType: "relates_to",
          },
          context as any,
        ),
      Error,
      "GitLab created the link",
    );
    assertEquals((err as Error).cause instanceof GitLabTimeoutError, true);
  } finally {
    globalThis.fetch = original;
  }
});

Deno.test("create_issue_link says the link exists when the source does not list it", async () => {
  await assertRejects(
    () =>
      runCreateLink(
        { source_issue: { id: 300 }, target_issue: { id: 12345 } },
        { status: 200, body: LINKED },
      ),
    Error,
    "GitLab created the link but issue #3 in org/repo does not list org/other#7",
  );
});

Deno.test("list_issue_links reads a missing link type as relates_to and fails on an unknown one", async () => {
  const handler = (links: unknown[]) =>
    mockFetchHandler((method) =>
      method === "GET" ? { status: 200, body: links } : undefined
    );
  const run = async () => {
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await model.methods.list_issue_links.execute(
      { project: "org/repo", iid: 3 },
      context as any,
    );
    return getWrittenResources();
  };
  const { link_type: _omit, ...untyped } = LINKED[0] as any;
  let mock = handler([untyped]);
  try {
    const [written] = await run();
    assertEquals((written.data as any).links[0].linkType, "relates_to");
  } finally {
    mock.restore();
  }
  mock = handler([{ ...LINKED[0], link_type: "duplicates" }]);
  try {
    await assertRejects(
      run,
      Error,
      "link 55 has link type 'duplicates', which this model does not read",
    );
  } finally {
    mock.restore();
  }
});

Deno.test("get_issue rejects malformed string ids and mixed forms at the schema", () => {
  const schema = model.methods.get_issue.arguments;
  for (const ok of ["12", "gid://gitlab/Issue/12", "007"]) {
    assertEquals(schema.safeParse({ id: ok }).success, true, `rejected ${ok}`);
  }
  for (
    const bad of [
      "0",
      "000",
      "gid://gitlab/Issue/0",
      "-1",
      "12abc",
      "gid://gitlab/MergeRequest/5",
      "gid://gitlab/Issue/1/../2",
      "",
    ]
  ) {
    assertEquals(
      schema.safeParse({ id: bad }).success,
      false,
      `accepted ${bad}`,
    );
  }
  assertEquals(
    schema.safeParse({ id: 4321, project: "org/a", iid: 1 }).success,
    false,
  );
  assertEquals(schema.safeParse({ id: 4321, project: "org/a" }).success, false);
  assertEquals(schema.safeParse({ project: "org/a" }).success, false);
  assertEquals(schema.safeParse({}).success, false);
});

Deno.test("create_issue_link rejects non-integer and non-positive target iids", () => {
  const schema = model.methods.create_issue_link.arguments;
  const ok = { project: "org/a", iid: 1, targetProject: "org/b", targetIid: 2 };
  assertEquals(schema.safeParse(ok).success, true);
  for (const bad of [0, -3, 1.5]) {
    assertEquals(
      schema.safeParse({ ...ok, targetIid: bad }).success,
      false,
      `accepted targetIid ${bad}`,
    );
  }
});

Deno.test("get_issue by global id fails when the issue's reference names no project", async () => {
  const cap = mockGraphqlCapture({
    data: { issue: { ...ISSUE_NODE, reference: "#12" } },
  });
  try {
    const { context } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await assertRejects(
      () => model.methods.get_issue.execute({ id: 12 }, context as any),
      Error,
      "has no full reference to read its project from",
    );
  } finally {
    cap.restore();
  }
});

Deno.test("get_issue rejects a string global id beyond 2^53", () => {
  const schema = model.methods.get_issue.arguments;
  assertEquals(schema.safeParse({ id: "9007199254740993" }).success, false);
  assertEquals(schema.safeParse({ id: "9007199254740991" }).success, true);
});

Deno.test("list_issue_notes reports truncated when an empty page says more exist", async () => {
  const cap = mockGraphqlCapture({
    data: {
      project: {
        issue: {
          notes: {
            nodes: [],
            pageInfo: { hasNextPage: true, endCursor: "x" },
          },
        },
      },
    },
  });
  try {
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await model.methods.list_issue_notes.execute(
      { project: "org/repo", iid: 3 },
      context as any,
    );
    const [written] = getWrittenResources();
    assertEquals((written.data as any).truncated, true);
  } finally {
    cap.restore();
  }
});

Deno.test("create_issue_link's fallback match ignores the target project's letter case", async () => {
  const mock = mockFetchHandler((method) => {
    if (method === "POST") return { status: 201, body: {} };
    if (method === "GET") return { status: 200, body: LINKED };
    return undefined;
  });
  try {
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await model.methods.create_issue_link.execute(
      {
        project: "org/repo",
        iid: 3,
        targetProject: "Org/Other",
        targetIid: 7,
      },
      context as any,
    );
    assertEquals((getWrittenResources()[0].data as any).issueLinkId, 55);
  } finally {
    mock.restore();
  }
});

Deno.test("every GitLab request carries a deadline and a timeout names the request", async () => {
  const original = globalThis.fetch;
  const signals: unknown[] = [];
  globalThis.fetch = ((_url: string, init?: RequestInit) => {
    signals.push(init?.signal);
    return Promise.reject(new DOMException("timed out", "TimeoutError"));
  }) as typeof fetch;
  try {
    const { context } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await assertRejects(
      () =>
        model.methods.list_issue_links.execute(
          { project: "org/repo", iid: 3 },
          context as any,
        ),
      Error,
      `/api/v4/projects/org%2Frepo/issues/3/links: no response within ${
        GITLAB_REQUEST_TIMEOUT_MS / 1000
      }s`,
    );
    await assertRejects(
      () =>
        model.methods.get_issue.execute(
          { project: "org/repo", iid: 3 },
          context as any,
        ),
      Error,
      "/api/graphql: no response within",
    );
    assertEquals(signals.length, 2);
    for (const s of signals) assertEquals(s instanceof AbortSignal, true);
  } finally {
    globalThis.fetch = original;
  }
});

/** A body that delivers one chunk, then fails as a stalled read would. */
function stallingBody(first: string): ReadableStream<Uint8Array> {
  let sent = false;
  return new ReadableStream({
    pull(controller) {
      if (!sent) {
        sent = true;
        controller.enqueue(new TextEncoder().encode(first));
      } else {
        controller.error(new DOMException("timed out", "TimeoutError"));
      }
    },
  });
}

Deno.test("a timeout while reading the body names the request, for REST and GraphQL", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = ((url: string) =>
    Promise.resolve(
      new Response(
        stallingBody(String(url).includes("graphql") ? '{"da' : "["),
        {
          status: 200,
        },
      ),
    )) as typeof fetch;
  try {
    const { context } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await assertRejects(
      () =>
        model.methods.list_issue_links.execute(
          { project: "org/repo", iid: 3 },
          context as any,
        ),
      Error,
      "/api/v4/projects/org%2Frepo/issues/3/links: no response within 120s",
    );
    const err = await assertRejects(
      () =>
        model.methods.get_issue.execute(
          { project: "org/repo", iid: 3 },
          context as any,
        ),
      Error,
      "/api/graphql: no response within 120s",
    );
    assertEquals(err.message.includes("not valid JSON"), false);
  } finally {
    globalThis.fetch = original;
  }
});

Deno.test("requests use the default deadline and job traces the longer one", async () => {
  const original = globalThis.fetch;
  const originalTimeout = AbortSignal.timeout;
  const deadlines: number[] = [];
  AbortSignal.timeout = (ms: number) => {
    deadlines.push(ms);
    return originalTimeout.call(AbortSignal, ms);
  };
  globalThis.fetch = (() =>
    Promise.resolve(
      new Response("line1\nline2\n", { status: 200 }),
    )) as typeof fetch;
  try {
    const { context } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await model.methods.get_job_log.execute(
      { project: "org/repo", jobId: 9, tailLines: 200 },
      context as any,
    );
    assertEquals(deadlines, [JOB_TRACE_TIMEOUT_MS]);
    deadlines.length = 0;
    globalThis.fetch = (() =>
      Promise.resolve(
        new Response(JSON.stringify(LINKED), { status: 200 }),
      )) as typeof fetch;
    await model.methods.list_issue_links.execute(
      { project: "org/repo", iid: 3 },
      context as any,
    );
    assertEquals(deadlines, [GITLAB_REQUEST_TIMEOUT_MS]);
  } finally {
    globalThis.fetch = original;
    AbortSignal.timeout = originalTimeout;
  }
});

Deno.test("a real stalled body fails at the deadline, and a caller signal still aborts it", async () => {
  // A local server sends headers and one chunk, then never finishes.
  const ac = new AbortController();
  const server = Deno.serve(
    { port: 0, signal: ac.signal, onListen: () => {} },
    () =>
      new Response(
        new ReadableStream({
          start(c) {
            c.enqueue(new TextEncoder().encode("[{"));
          },
        }),
        { headers: { "content-type": "application/json" } },
      ),
  );
  const url = `http://localhost:${server.addr.port}/api/v4/x`;
  try {
    // Allocate while waiting so the original Response is eligible for GC.
    const churn = setInterval(() => new Array(1e5).fill(0), 5);
    try {
      const start = Date.now();
      // A regression hangs instead of failing, so race each read against a
      // guard that fails the test after 5s.
      const guarded = (p: Promise<unknown>) => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const guard = new Promise((_, reject) => {
          timer = setTimeout(
            () =>
              reject(new Error("hung: the deadline never aborted the body")),
            5000,
          );
        });
        return Promise.race([p, guard]).finally(() => clearTimeout(timer));
      };
      const resp = await _internal.timedFetch(url, { timeoutMs: 300 });
      await assertRejects(
        () => guarded(resp.text()),
        GitLabTimeoutError,
        "no response within 0.3s",
      );
      assertEquals(Date.now() - start < 5000, true);
      const caller = new AbortController();
      const resp2 = await _internal.timedFetch(url, {
        timeoutMs: 60_000,
        signal: caller.signal,
      });
      setTimeout(() => caller.abort(), 100);
      const err = await assertRejects(() => guarded(resp2.text()));
      assertEquals((err as Error).message.startsWith("hung"), false);
    } finally {
      clearInterval(churn);
    }
  } finally {
    ac.abort();
    await server.finished;
  }
});

Deno.test("get_file stops probing ref candidates when a request times out", async () => {
  const original = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (() => {
    calls++;
    return Promise.reject(new DOMException("timed out", "TimeoutError"));
  }) as typeof fetch;
  try {
    const { context } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await assertRejects(
      () =>
        model.methods.get_file.execute(
          {
            url: "https://git.example.org/org/repo/-/blob/a/b/c/d/e/file.txt",
          } as any,
          context as any,
        ),
      GitLabTimeoutError,
    );
    assertEquals(calls, 1);
  } finally {
    globalThis.fetch = original;
  }
});

Deno.test("bulk methods stop at the first timeout and mark the rest not attempted", async () => {
  const original = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (() => {
    calls++;
    return Promise.reject(new DOMException("timed out", "TimeoutError"));
  }) as typeof fetch;
  try {
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await model.methods.mark_todos_done.execute(
      { todoIds: ["1", "2", "gid://gitlab/Todo/3"] },
      context as any,
    ).catch(() => {});
    assertEquals(calls, 1);
    const data = getWrittenResources()[0]?.data as any;
    assertEquals(data.failed.map((f: any) => f.id), [
      "gid://gitlab/Todo/1",
      "gid://gitlab/Todo/2",
      "gid://gitlab/Todo/3",
    ]);
    assertEquals(
      data.failed[1].error,
      "not attempted: an earlier request timed out",
    );
  } finally {
    globalThis.fetch = original;
  }
});

/** Answers the first `okCount` GraphQL requests with `payload`, then times out. */
function timeoutAfter(okCount: number, payload: () => unknown) {
  const original = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = ((_url: string) => {
    calls++;
    if (calls > okCount) {
      return Promise.reject(new DOMException("timed out", "TimeoutError"));
    }
    return Promise.resolve(
      new Response(JSON.stringify({ data: payload() }), { status: 200 }),
    );
  }) as typeof fetch;
  return { restore: () => (globalThis.fetch = original), calls: () => calls };
}

for (
  const [method, payload] of [
    ["unassign_from_issues", () => ({
      issueSetAssignees: { errors: [], issue: { assignees: { nodes: [] } } },
    })],
    ["unassign_from_mrs", () => ({
      mergeRequestSetAssignees: {
        errors: [],
        mergeRequest: { assignees: { nodes: [] } },
      },
    })],
    ["remove_mr_reviewers", () => ({
      mergeRequestSetReviewers: {
        errors: [],
        mergeRequest: { reviewers: { nodes: [] } },
      },
    })],
  ] as const
) {
  Deno.test(`${method} stops at the first timeout, duplicate ids included`, async () => {
    const stub = timeoutAfter(1, payload);
    try {
      const { context, getWrittenResources } = createModelTestContext({
        globalArgs: TEST_GLOBAL_ARGS,
      });
      await (model.methods as any)[method].execute(
        { project: "org/repo", iids: [5, 5, 6, 5], username: "me" },
        context,
      );
      const data = getWrittenResources()[0].data as any;
      assertEquals(stub.calls(), 2);
      assertEquals(data.results.map((r: any) => r.iid), [5]);
      assertEquals(data.failed.map((f: any) => f.iid), [5, 6, 5]);
      assertEquals(data.failed[0].error.includes("no response within"), true);
      assertEquals(
        data.failed.slice(1).every((f: any) =>
          f.error === "not attempted: an earlier request timed out"
        ),
        true,
      );
    } finally {
      stub.restore();
    }
  });
}

/**
 * A pipeline 100 whose root has failed job 10 and two downstream pipelines,
 * 200 (failed jobs 21, 22) and 300 (failed job 31). `stall` names the one
 * request that times out; every request is recorded.
 */
async function runRetryWithStall(
  stall: (method: string, path: string) => boolean,
) {
  const original = globalThis.fetch;
  const requests: string[] = [];
  globalThis.fetch = ((input: string, init?: RequestInit) => {
    const url = new URL(input);
    const method = init?.method ?? "GET";
    const path = url.pathname.replace("/api/v4/projects/org%2Frepo", "")
      .replace("/api/v4/projects/1", "");
    requests.push(`${method} ${path}`);
    const json = (body: unknown, status = 200) =>
      Promise.resolve(new Response(JSON.stringify(body), { status }));
    if (stall(method, path)) {
      return Promise.reject(new DOMException("timed out", "TimeoutError"));
    }
    if (path === "/pipelines/100/jobs") {
      return json([{ id: 10, status: "failed" }]);
    }
    if (path === "/pipelines/100/bridges") {
      return json([
        { status: "success", downstream_pipeline: { id: 200, project_id: 1 } },
        { status: "success", downstream_pipeline: { id: 300, project_id: 1 } },
      ]);
    }
    if (path === "/pipelines/200/jobs") {
      return json([{ id: 21, status: "failed" }, { id: 22, status: "failed" }]);
    }
    if (path === "/pipelines/300/jobs") {
      return json([{ id: 31, status: "failed" }]);
    }
    if (path.endsWith("/bridges")) return json([]);
    if (path === "/pipelines/100/retry") {
      return json({ status: "pending" }, 201);
    }
    const job = /^\/jobs\/(\d+)\/retry$/.exec(path);
    if (job) return json({ id: Number(job[1]) + 1000 }, 201);
    return json({}, 404);
  }) as typeof fetch;
  try {
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    const error = await model.methods.retry_pipeline.execute(
      { project: "org/repo", pipelineId: 100 },
      context as any,
    ).then(() => undefined, (e: Error) => e);
    const data = getWrittenResources().find((r) => r.specName === "retryResult")
      ?.data as any;
    return { requests, error, data };
  } finally {
    globalThis.fetch = original;
  }
}

Deno.test("retry_pipeline retries nothing when a downstream read times out", async () => {
  const { requests, error, data } = await runRetryWithStall((m, p) =>
    m === "GET" && p === "/pipelines/200/bridges"
  );
  assertEquals(requests.some((r) => r.startsWith("POST")), false);
  assertEquals(requests.includes("GET /pipelines/300/bridges"), false);
  assertEquals(data.retriedJobIds, []);
  assertEquals(data.status, "");
  assertEquals(
    data.failedRetries.includes(
      "stopped reading downstream pipelines and retried nothing: a request timed out",
    ),
    true,
  );
  assertEquals(
    data.failedRetries.filter((p: string) =>
      p.endsWith("not attempted: an earlier request timed out")
    ).length,
    data.failedRetries.length - 2,
  );
  assertEquals(error instanceof Error, true);
});

Deno.test("retry_pipeline stops downstream retries when the root retry times out", async () => {
  const { requests, data } = await runRetryWithStall((m, p) =>
    m === "POST" && p === "/pipelines/100/retry"
  );
  assertEquals(requests.filter((r) => r.startsWith("POST /jobs")), []);
  assertEquals(data.retriedJobIds, []);
  assertEquals(
    data.failedRetries.filter((p: string) =>
      p.endsWith("not attempted: an earlier request timed out")
    ).length,
    3,
  );
});

Deno.test("retry_pipeline stops at a job retry that times out and records the rest", async () => {
  const { requests, data } = await runRetryWithStall((m, p) =>
    m === "POST" && p === "/jobs/21/retry"
  );
  assertEquals(requests.includes("POST /pipelines/100/retry"), true);
  assertEquals(requests.filter((r) => r.startsWith("POST /jobs")), [
    "POST /jobs/21/retry",
  ]);
  assertEquals(data.status, "pending");
  assertEquals(data.failedRetries, [
    `job 21: GitLab POST https://git.example.org/api/v4/projects/1/jobs/21/retry: no response within 120s`,
    "job 22: not attempted: an earlier request timed out",
    "job 31: not attempted: an earlier request timed out",
  ]);
});

Deno.test("create_pipeline_schedule stops setting variables after a timeout", async () => {
  const original = globalThis.fetch;
  let variablePosts = 0;
  globalThis.fetch = ((input: string, init?: RequestInit) => {
    const url = new URL(input);
    if (
      init?.method === "POST" && url.pathname.endsWith("/pipeline_schedules")
    ) {
      return Promise.resolve(
        new Response(JSON.stringify({ id: 42, description: "d" }), {
          status: 201,
        }),
      );
    }
    variablePosts++;
    return Promise.reject(new DOMException("timed out", "TimeoutError"));
  }) as typeof fetch;
  try {
    const { context } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await assertRejects(
      () =>
        model.methods.create_pipeline_schedule.execute(
          {
            project: "org/repo",
            description: "d",
            ref: "main",
            cron: "0 1 * * *",
            variables: [
              { key: "A", value: "1" },
              { key: "B", value: "2" },
              { key: "C", value: "3" },
            ],
          } as any,
          context as any,
        ),
      Error,
      "Created pipeline schedule 42 in org/repo, but failed to set variable(s): A, B, C",
    );
    assertEquals(variablePosts, 1);
  } finally {
    globalThis.fetch = original;
  }
});

Deno.test("an HTTP status outside 100-599 fails clearly instead of hanging", async () => {
  const ac = new AbortController();
  const listener = Deno.listen({ port: 0 });
  const port = (listener.addr as Deno.NetAddr).port;
  (async () => {
    for await (const conn of listener) {
      await conn.write(
        new TextEncoder().encode(
          "HTTP/1.1 600 Weird\r\nContent-Length: 100\r\n\r\npartial",
        ),
      );
      ac.signal.addEventListener("abort", () => conn.close());
    }
  })().catch(() => {});
  try {
    await assertRejects(
      () =>
        _internal.timedFetch(`http://localhost:${port}/api/v4/x`, {
          timeoutMs: 5000,
        }),
      Error,
      "invalid HTTP status 600",
    );
  } finally {
    ac.abort();
    listener.close();
  }
});

Deno.test("list_issue_links fails when a link names no project", async () => {
  const { references: _r, web_url: _w, ...bare } = LINKED[0] as any;
  const mock = mockFetchHandler((method) =>
    method === "GET" ? { status: 200, body: [bare] } : undefined
  );
  try {
    const { context } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await assertRejects(
      () =>
        model.methods.list_issue_links.execute(
          { project: "org/repo", iid: 3 },
          context as any,
        ),
      Error,
      "link 55 names no project",
    );
  } finally {
    mock.restore();
  }
});

Deno.test("list_issue_links takes the project from the first /-/ segment of a web URL", async () => {
  const { references: _r, ...noRefs } = LINKED[0] as any;
  const mock = mockFetchHandler((method) =>
    method === "GET"
      ? {
        status: 200,
        body: [{
          ...noRefs,
          web_url: "https://git.example.org/org/other/-/issues/7/-/issues/9",
        }],
      }
      : undefined
  );
  try {
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await model.methods.list_issue_links.execute(
      { project: "org/repo", iid: 3 },
      context as any,
    );
    assertEquals(
      (getWrittenResources()[0].data as any).links[0].project,
      "org/other",
    );
  } finally {
    mock.restore();
  }
});

Deno.test("list_issue_notes says whether the project or the issue was missing", async () => {
  for (
    const [data, message] of [
      [
        { project: null },
        "Project org/repo not found, or the token cannot read it",
      ],
      [
        { project: { issue: null } },
        "Issue #3 not found in org/repo, or the token cannot read it",
      ],
    ] as const
  ) {
    const cap = mockGraphqlCapture({ data });
    try {
      const { context } = createModelTestContext({
        globalArgs: TEST_GLOBAL_ARGS,
      });
      await assertRejects(
        () =>
          model.methods.list_issue_notes.execute(
            { project: "org/repo", iid: 3 },
            context as any,
          ),
        Error,
        message,
      );
    } finally {
      cap.restore();
    }
  }
});

Deno.test("list_issue_links fails when a link has no link id", async () => {
  const { issue_link_id: _id, ...noId } = LINKED[0] as any;
  const mock = mockFetchHandler((method) =>
    method === "GET" ? { status: 200, body: [noId] } : undefined
  );
  try {
    const { context } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await assertRejects(
      () =>
        model.methods.list_issue_links.execute(
          { project: "org/repo", iid: 3 },
          context as any,
        ),
      Error,
      "linked issue 7 has no link id",
    );
  } finally {
    mock.restore();
  }
});

Deno.test("create_issue_link stores GitLab's path for the target project", async () => {
  const mock = mockFetchHandler((method) => {
    if (method === "POST") return { status: 201, body: {} };
    if (method === "GET") return { status: 200, body: LINKED };
    return undefined;
  });
  try {
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs: TEST_GLOBAL_ARGS,
    });
    await model.methods.create_issue_link.execute(
      {
        project: "org/repo",
        iid: 3,
        targetProject: "Org/Other",
        targetIid: 7,
      },
      context as any,
    );
    assertEquals(
      (getWrittenResources()[0].data as any).targetProject,
      "org/other",
    );
  } finally {
    mock.restore();
  }
});
