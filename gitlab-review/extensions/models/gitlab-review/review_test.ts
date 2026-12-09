// GitLab Review Model - Tests
// SPDX-License-Identifier: Apache-2.0
// deno-lint-ignore-file no-explicit-any

import {
  assertEquals,
  assertExists,
  assertRejects,
} from "jsr:@std/assert@1.0.19";
import { createModelTestContext } from "@swamp-club/swamp-testing";
import { model } from "./review.ts";

// =============================================================================
// Export Structure Tests
// =============================================================================

Deno.test("model exports required fields", () => {
  assertEquals(model.type, "@webframp/gitlab-review");
  assertExists(model.version);
  assertExists(model.globalArguments);
  assertExists(model.resources);
  assertExists(model.methods);
});

Deno.test("model has all expected methods", () => {
  const methodNames = Object.keys(model.methods);
  assertEquals(methodNames.sort(), [
    "analyze",
    "approve_mr",
    "edit_draft",
    "get_mr_diff",
    "post_discussion",
    "post_line_comment",
    "post_review",
    "unapprove_mr",
    "update_review",
  ]);
});

Deno.test("model has all expected resources", () => {
  const resourceNames = Object.keys(model.resources);
  assertEquals(resourceNames.sort(), [
    "discussionThread",
    "inlineReview",
    "lineComment",
    "mrDiff",
    "reviewDraft",
    "reviewPosted",
  ]);
});

// =============================================================================
// Argument Schema Tests
// =============================================================================

Deno.test("get_mr_diff requires project and iid", () => {
  const missing = model.methods.get_mr_diff.arguments.safeParse({});
  assertEquals(missing.success, false);

  const valid = model.methods.get_mr_diff.arguments.safeParse({
    project: "group/repo",
    iid: 42,
  });
  assertEquals(valid.success, true);
});

Deno.test("get_mr_diff rejects empty project and non-positive iid", () => {
  const emptyProject = model.methods.get_mr_diff.arguments.safeParse({
    project: "",
    iid: 42,
  });
  assertEquals(emptyProject.success, false);

  const zeroIid = model.methods.get_mr_diff.arguments.safeParse({
    project: "group/repo",
    iid: 0,
  });
  assertEquals(zeroIid.success, false);

  const negativeIid = model.methods.get_mr_diff.arguments.safeParse({
    project: "group/repo",
    iid: -1,
  });
  assertEquals(negativeIid.success, false);

  const fractionalIid = model.methods.get_mr_diff.arguments.safeParse({
    project: "group/repo",
    iid: 1.5,
  });
  assertEquals(fractionalIid.success, false);
});

Deno.test("post_review action defaults to comment", () => {
  const valid = model.methods.post_review.arguments.safeParse({
    project: "group/repo",
    iid: 1,
  });
  assertEquals(valid.success, true);
  if (valid.success) {
    assertEquals(valid.data.action, "comment");
  }
});

Deno.test("post_review rejects invalid action", () => {
  const invalid = model.methods.post_review.arguments.safeParse({
    project: "group/repo",
    iid: 1,
    action: "invalid",
  });
  assertEquals(invalid.success, false);
});

// =============================================================================
// Execute Tests (with mocked fetch)
// =============================================================================

function mockFetch(
  routes: Record<string, { status: number; body: unknown }>,
): () => void {
  const original = globalThis.fetch;
  globalThis.fetch = (input: string | URL | Request, _init?: RequestInit) => {
    const url = typeof input === "string"
      ? input
      : input instanceof URL
      ? input.toString()
      : (input as Request).url;
    const method = _init?.method ?? "GET";
    const path = new URL(url).pathname;
    const search = new URL(url).search;
    const key = `${method} ${path}${search}`;
    const route = routes[key];
    if (route) {
      return Promise.resolve(
        new Response(JSON.stringify(route.body), {
          status: route.status,
          headers: { "Content-Type": "application/json" },
        }),
      );
    }
    return Promise.resolve(new Response("Not Found", { status: 404 }));
  };
  return () => {
    globalThis.fetch = original;
  };
}

Deno.test("get_mr_diff fetches metadata via GraphQL and diffs via REST", async () => {
  let callCount = 0;
  const original = globalThis.fetch;
  globalThis.fetch = (input: string | URL | Request, init?: RequestInit) => {
    callCount++;
    const url = typeof input === "string"
      ? input
      : input instanceof URL
      ? input.toString()
      : (input as Request).url;
    const method = init?.method ?? "GET";

    // First call: GraphQL for MR metadata
    if (method === "POST" && url.includes("/api/graphql")) {
      return Promise.resolve(
        new Response(
          JSON.stringify({
            data: {
              project: {
                mergeRequest: {
                  id: "gid://gitlab/MergeRequest/100",
                  iid: "42",
                  title: "Test MR",
                  state: "opened",
                  description: "A test",
                  sourceBranch: "feature",
                  targetBranch: "main",
                  author: { username: "testuser" },
                },
              },
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      );
    }

    // Second call: REST for /changes
    if (method === "GET" && url.includes("/changes")) {
      return Promise.resolve(
        new Response(
          JSON.stringify({
            changes: [{
              old_path: "file.ts",
              new_path: "file.ts",
              diff: "@@ -1 +1 @@\n-old\n+new",
              new_file: false,
              renamed_file: false,
              deleted_file: false,
            }],
            diff_refs: { base_sha: "b", start_sha: "s", head_sha: "h" },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      );
    }

    return Promise.resolve(new Response("Not Found", { status: 404 }));
  };

  const { context, getWrittenResources } = createModelTestContext({
    globalArgs: { host: "gitlab.example.com", token: "test-token" },
  });

  try {
    await model.methods.get_mr_diff.execute(
      { project: "group/repo", iid: 42 },
      context as any,
    );
    const resources = getWrittenResources();
    assertEquals(resources.length, 1);
    const data = resources[0].data as any;
    assertEquals(data.diffRefs, { baseSha: "b", startSha: "s", headSha: "h" });
    assertEquals(data.title, "Test MR");
    assertEquals(data.state, "opened");
    assertEquals(data.sourceBranch, "feature");
    assertEquals(data.diffs.length, 1);
    assertEquals(data.truncated, false);
    assertEquals(callCount, 2); // GraphQL + REST
  } finally {
    globalThis.fetch = original;
  }
});

Deno.test("get_mr_diff handles non-array changes gracefully", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string"
      ? input
      : input instanceof URL
      ? input.toString()
      : (input as Request).url;
    const method = init?.method ?? "GET";
    if (method === "POST" && url.includes("/api/graphql")) {
      return Promise.resolve(
        new Response(
          JSON.stringify({
            data: {
              project: {
                mergeRequest: {
                  id: "gid://gitlab/MergeRequest/1",
                  iid: "1",
                  title: "MR",
                  state: "opened",
                  sourceBranch: "a",
                  targetBranch: "b",
                  author: { username: "dev" },
                },
              },
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      );
    }
    if (method === "GET" && url.includes("/changes")) {
      return Promise.resolve(
        new Response(JSON.stringify({ changes: false, overflow: false }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );
    }
    return Promise.resolve(new Response("Not Found", { status: 404 }));
  };

  const { context, getWrittenResources } = createModelTestContext({
    globalArgs: { host: "gitlab.example.com", token: "test-token" },
  });

  try {
    await model.methods.get_mr_diff.execute(
      { project: "group/repo", iid: 1 },
      context as any,
    );
    const data = getWrittenResources()[0].data as any;
    assertEquals(data.diffs.length, 0);
    assertEquals(data.truncated, false);
    assertEquals(data.diffRefs, null);
  } finally {
    globalThis.fetch = original;
  }
});

Deno.test("get_mr_diff sets truncated when overflow is true", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string"
      ? input
      : input instanceof URL
      ? input.toString()
      : (input as Request).url;
    const method = init?.method ?? "GET";
    if (method === "POST" && url.includes("/api/graphql")) {
      return Promise.resolve(
        new Response(
          JSON.stringify({
            data: {
              project: {
                mergeRequest: {
                  id: "gid://gitlab/MergeRequest/1",
                  iid: "1",
                  title: "MR",
                  state: "opened",
                  sourceBranch: "a",
                  targetBranch: "b",
                  author: { username: "dev" },
                },
              },
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      );
    }
    if (method === "GET" && url.includes("/changes")) {
      return Promise.resolve(
        new Response(
          JSON.stringify({
            changes: [{
              old_path: "a.ts",
              new_path: "a.ts",
              diff: "+x",
              new_file: false,
              renamed_file: false,
              deleted_file: false,
            }],
            overflow: true,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      );
    }
    return Promise.resolve(new Response("Not Found", { status: 404 }));
  };

  const { context, getWrittenResources } = createModelTestContext({
    globalArgs: { host: "gitlab.example.com", token: "test-token" },
  });

  try {
    await model.methods.get_mr_diff.execute(
      { project: "group/repo", iid: 1 },
      context as any,
    );
    const data = getWrittenResources()[0].data as any;
    assertEquals(data.diffs.length, 1);
    assertEquals(data.truncated, true);
  } finally {
    globalThis.fetch = original;
  }
});

Deno.test("post_review writes reviewPosted before approve — partial failure preserves noteId", async () => {
  let callCount = 0;
  const original = globalThis.fetch;
  globalThis.fetch = (input: string | URL | Request, init?: RequestInit) => {
    callCount++;
    const url = typeof input === "string"
      ? input
      : input instanceof URL
      ? input.toString()
      : (input as Request).url;
    const method = init?.method ?? "GET";

    // GraphQL calls (MR metadata + createNote)
    if (method === "POST" && url.includes("/api/graphql")) {
      const body = init?.body ? JSON.parse(init.body as string) : {};
      if (body.query?.includes("mrMetadata")) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              data: {
                project: {
                  mergeRequest: {
                    id: "gid://gitlab/MergeRequest/100",
                    iid: "1",
                    title: "Test",
                    state: "opened",
                    sourceBranch: "a",
                    targetBranch: "b",
                    author: { username: "x" },
                  },
                },
              },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
        );
      }
      // createNote
      return Promise.resolve(
        new Response(
          JSON.stringify({
            data: {
              createNote: {
                note: { id: "gid://gitlab/Note/999", body: "Test review" },
                errors: [],
              },
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      );
    }

    // REST: approve fails
    if (method === "POST" && url.includes("/approve")) {
      return Promise.resolve(
        new Response(JSON.stringify({ message: "403 Forbidden" }), {
          status: 403,
          headers: { "Content-Type": "application/json" },
        }),
      );
    }

    return Promise.resolve(new Response("Not Found", { status: 404 }));
  };

  const { context, getWrittenResources } = createModelTestContext({
    globalArgs: { host: "gitlab.example.com", token: "test-token" },
    storedResources: {
      [`mrDiff-${encodeURIComponent("group/repo")}-1`]: {
        project: "group/repo",
        iid: 1,
        title: "Test",
        state: "opened",
        description: null,
        sourceBranch: "a",
        targetBranch: "b",
        author: "x",
        diffs: [],
        fetchedAt: "2026-01-01T00:00:00Z",
        truncated: false,
      },
      [`reviewDraft-${encodeURIComponent("group/repo")}-1`]: {
        body: "Test review",
        project: "group/repo",
        iid: 1,
        createdAt: "2026-01-01T00:00:00Z",
      },
    },
  });

  try {
    await assertRejects(
      () =>
        model.methods.post_review.execute(
          { project: "group/repo", iid: 1, action: "approve" },
          context as any,
        ),
      Error,
      "403",
    );

    // The noteId was recorded despite the approve failure
    const resources = getWrittenResources();
    assertEquals(resources.length, 1);
    const posted = resources[0].data as any;
    assertEquals(posted.noteId, 999);
  } finally {
    globalThis.fetch = original;
  }
});

const OPENED_MR_DIFF = {
  project: "group/repo",
  iid: 1,
  title: "Test",
  state: "opened",
  description: null,
  sourceBranch: "a",
  targetBranch: "b",
  author: "x",
  diffs: [],
  fetchedAt: "2026-01-01T00:00:00Z",
  truncated: false,
};

Deno.test("post_review request_changes tolerates 404 unapprove (never-approved MR)", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string"
      ? input
      : input instanceof URL
      ? input.toString()
      : (input as Request).url;
    const method = init?.method ?? "GET";
    if (method === "POST" && url.includes("/api/graphql")) {
      const body = init?.body ? JSON.parse(init.body as string) : {};
      if (body.query?.includes("mrMetadata")) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              data: {
                project: {
                  mergeRequest: {
                    id: "gid://gitlab/MergeRequest/100",
                    iid: "1",
                    title: "Test",
                    state: "opened",
                    sourceBranch: "a",
                    targetBranch: "b",
                    author: { username: "x" },
                  },
                },
              },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
        );
      }
      return Promise.resolve(
        new Response(
          JSON.stringify({
            data: {
              createNote: {
                note: { id: "gid://gitlab/Note/999", body: "Test review" },
                errors: [],
              },
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      );
    }
    // REST unapprove: MR was never approved → GitLab returns 404
    if (method === "POST" && url.includes("/unapprove")) {
      return Promise.resolve(
        new Response(JSON.stringify({ message: "404 Not Found" }), {
          status: 404,
          headers: { "Content-Type": "application/json" },
        }),
      );
    }
    return Promise.resolve(new Response("Not Found", { status: 404 }));
  };

  const { context, getWrittenResources } = createModelTestContext({
    globalArgs: { host: "gitlab.example.com", token: "test-token" },
    storedResources: {
      [`mrDiff-${encodeURIComponent("group/repo")}-1`]: OPENED_MR_DIFF,
      [`reviewDraft-${encodeURIComponent("group/repo")}-1`]: {
        body: "Test review",
        project: "group/repo",
        iid: 1,
        createdAt: "2026-01-01T00:00:00Z",
      },
    },
  });

  try {
    // Must NOT throw even though unapprove 404s — the comment posted and the
    // MR is left unapproved, which is the intended "request changes" outcome.
    await model.methods.post_review.execute(
      { project: "group/repo", iid: 1, action: "request_changes" },
      context as any,
    );
    const resources = getWrittenResources();
    assertEquals(resources.length, 1);
    assertEquals((resources[0].data as any).noteId, 999);
  } finally {
    globalThis.fetch = original;
  }
});

// Mock for unapprove_mr: answers the live MR-metadata GraphQL probe, then the
// REST /unapprove. `mrAccessible:false` makes the probe return no MR; `unapprove`
// sets the REST status/body; `onUnapprove` captures the URL that was hit.
function unapproveFetchMock(opts: {
  unapprove?: { status: number; body?: unknown };
  mrAccessible?: boolean;
  onUnapprove?: (url: string) => void;
}): () => void {
  const original = globalThis.fetch;
  globalThis.fetch = (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string"
      ? input
      : input instanceof URL
      ? input.toString()
      : (input as Request).url;
    const method = init?.method ?? "GET";
    if (method === "POST" && url.includes("/api/graphql")) {
      const mergeRequest = opts.mrAccessible === false ? null : {
        id: "gid://gitlab/MergeRequest/100",
        iid: "1",
        title: "T",
        state: "opened",
        sourceBranch: "a",
        targetBranch: "b",
        author: { username: "x" },
      };
      return Promise.resolve(
        new Response(JSON.stringify({ data: { project: { mergeRequest } } }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );
    }
    if (method === "POST" && url.includes("/unapprove")) {
      opts.onUnapprove?.(url);
      const u = opts.unapprove ?? { status: 201 };
      return Promise.resolve(
        new Response(JSON.stringify(u.body ?? {}), {
          status: u.status,
          headers: { "Content-Type": "application/json" },
        }),
      );
    }
    return Promise.resolve(new Response("Not Found", { status: 404 }));
  };
  return () => {
    globalThis.fetch = original;
  };
}

function unapproveContext() {
  return createModelTestContext({
    globalArgs: { host: "gitlab.example.com", token: "t" },
    storedResources: {
      [`mrDiff-${encodeURIComponent("group/repo")}-1`]: OPENED_MR_DIFF,
    },
  });
}

Deno.test("unapprove_mr is idempotent when there is no approval (404)", async () => {
  const restore = unapproveFetchMock({
    unapprove: { status: 404, body: { message: "404 Not Found" } },
  });
  try {
    const { context } = unapproveContext();
    const res = await model.methods.unapprove_mr.execute(
      { project: "group/repo", iid: 1 },
      context as any,
    );
    assertEquals(res.dataHandles.length, 0);
  } finally {
    restore();
  }
});

Deno.test("unapprove_mr propagates non-404 errors", async () => {
  const restore = unapproveFetchMock({
    unapprove: { status: 500, body: { message: "500 Server Error" } },
  });
  try {
    const { context } = unapproveContext();
    await assertRejects(
      () =>
        model.methods.unapprove_mr.execute(
          { project: "group/repo", iid: 1 },
          context as any,
        ),
      Error,
      "500",
    );
  } finally {
    restore();
  }
});

Deno.test("unapprove_mr hits the correct REST endpoint on success", async () => {
  // Guards against an endpoint typo silently degrading to a 404 no-op.
  let hit = "";
  const restore = unapproveFetchMock({
    unapprove: { status: 201 },
    onUnapprove: (u) => (hit = u),
  });
  try {
    const { context } = unapproveContext();
    const res = await model.methods.unapprove_mr.execute(
      { project: "group/repo", iid: 1 },
      context as any,
    );
    assertEquals(res.dataHandles.length, 0);
    assertEquals(
      hit.endsWith("/merge_requests/1/unapprove"),
      true,
      `unexpected unapprove URL: ${hit}`,
    );
  } finally {
    restore();
  }
});

Deno.test("unapprove_mr throws when the MR is not live-accessible", async () => {
  // A 404 must NOT be silently swallowed if the MR itself is inaccessible.
  const restore = unapproveFetchMock({ mrAccessible: false });
  try {
    const { context } = unapproveContext();
    await assertRejects(
      () =>
        model.methods.unapprove_mr.execute(
          { project: "group/repo", iid: 1 },
          context as any,
        ),
      Error,
      "not found or not accessible",
    );
  } finally {
    restore();
  }
});

Deno.test("analyze stores review draft", async () => {
  const { context, getWrittenResources } = createModelTestContext({
    globalArgs: { host: "localhost", token: "x" },
  });

  await model.methods.analyze.execute(
    { project: "org/app", iid: 5, body: "Review text here" },
    context as any,
  );

  const resources = getWrittenResources();
  assertEquals(resources.length, 1);
  const data = resources[0].data as { body: string; project: string };
  assertEquals(data.body, "Review text here");
  assertEquals(data.project, "org/app");
});

Deno.test("edit_draft creates new version of draft", async () => {
  const { context, getWrittenResources } = createModelTestContext({
    globalArgs: { host: "localhost", token: "x" },
  });

  await model.methods.edit_draft.execute(
    { project: "org/app", iid: 5, body: "Revised review" },
    context as any,
  );

  const resources = getWrittenResources();
  assertEquals(resources.length, 1);
  const data = resources[0].data as { body: string };
  assertEquals(data.body, "Revised review");
});

Deno.test("post_review rejects merged MR", async () => {
  const restore = mockFetch({
    "POST /api/v4/projects/group%2Frepo/merge_requests/99/notes": {
      status: 201,
      body: { id: 1 },
    },
  });

  const { context } = createModelTestContext({
    globalArgs: { host: "gitlab.example.com", token: "test-token" },
    storedResources: {
      [`mrDiff-${encodeURIComponent("group/repo")}-99`]: {
        project: "group/repo",
        iid: 99,
        title: "Old MR",
        state: "merged",
        description: null,
        sourceBranch: "a",
        targetBranch: "b",
        author: "x",
        diffs: [],
        fetchedAt: "2026-01-01T00:00:00Z",
        truncated: false,
      },
      [`reviewDraft-${encodeURIComponent("group/repo")}-99`]: {
        body: "Review text",
        project: "group/repo",
        iid: 99,
        createdAt: "2026-01-01T00:00:00Z",
      },
    },
  });

  try {
    await assertRejects(
      () =>
        model.methods.post_review.execute(
          { project: "group/repo", iid: 99, action: "comment" },
          context as any,
        ),
      Error,
      "is merged",
    );
  } finally {
    restore();
  }
});

Deno.test("approve_mr rejects closed MR", async () => {
  const restore = mockFetch({});

  const { context } = createModelTestContext({
    globalArgs: { host: "gitlab.example.com", token: "test-token" },
    storedResources: {
      [`mrDiff-${encodeURIComponent("group/repo")}-50`]: {
        project: "group/repo",
        iid: 50,
        title: "Closed MR",
        state: "closed",
        description: null,
        sourceBranch: "a",
        targetBranch: "b",
        author: "x",
        diffs: [],
        fetchedAt: "2026-01-01T00:00:00Z",
        truncated: false,
      },
    },
  });

  try {
    await assertRejects(
      () =>
        model.methods.approve_mr.execute(
          { project: "group/repo", iid: 50 },
          context as any,
        ),
      Error,
      "is closed",
    );
  } finally {
    restore();
  }
});

Deno.test("post_line_comment argument schema accepts newLine-only, oldLine-only, or both", () => {
  const withNewLine = model.methods.post_line_comment.arguments.safeParse({
    project: "group/repo",
    iid: 1,
    body: "nit",
    newPath: "file.ts",
    newLine: 42,
  });
  assertEquals(withNewLine.success, true);

  const withOldLine = model.methods.post_line_comment.arguments.safeParse({
    project: "group/repo",
    iid: 1,
    body: "nit",
    newPath: "file.ts",
    oldLine: 10,
  });
  assertEquals(withOldLine.success, true);
});

Deno.test("post_line_comment rejects when neither newLine nor oldLine is provided", async () => {
  const restore = mockFetch({});
  const { context } = createModelTestContext({
    globalArgs: { host: "gitlab.example.com", token: "test-token" },
    storedResources: {
      [`mrDiff-${encodeURIComponent("group/repo")}-1`]: OPENED_MR_DIFF,
    },
  });

  try {
    await assertRejects(
      () =>
        model.methods.post_line_comment.execute(
          {
            project: "group/repo",
            iid: 1,
            body: "nit",
            newPath: "file.ts",
          },
          context as any,
        ),
      Error,
      "at least one of newLine or oldLine must be provided",
    );
  } finally {
    restore();
  }
});

Deno.test("post_line_comment posts a positioned discussion", async () => {
  const restore = mockFetch({
    "GET /api/v4/projects/group%2Frepo/merge_requests/1/versions": {
      status: 200,
      body: [{
        base_commit_sha: "base123",
        start_commit_sha: "start123",
        head_commit_sha: "head123",
      }],
    },
    "POST /api/v4/projects/group%2Frepo/merge_requests/1/discussions": {
      status: 201,
      body: {
        id: "abc123discussion",
        notes: [{ id: 555, body: "nice catch" }],
      },
    },
  });

  const { context, getWrittenResources } = createModelTestContext({
    globalArgs: { host: "gitlab.example.com", token: "test-token" },
    storedResources: {
      [`mrDiff-${encodeURIComponent("group/repo")}-1`]: OPENED_MR_DIFF,
    },
  });

  try {
    await model.methods.post_line_comment.execute(
      {
        project: "group/repo",
        iid: 1,
        body: "nice catch",
        newPath: "src/file.ts",
        newLine: 42,
      },
      context as any,
    );
    const resources = getWrittenResources();
    assertEquals(resources.length, 1);
    const data = resources[0].data as any;
    assertEquals(data.discussionId, "abc123discussion");
    assertEquals(data.noteId, 555);
    assertEquals(data.newPath, "src/file.ts");
    assertEquals(data.newLine, 42);
    assertEquals(data.oldLine, null);
  } finally {
    restore();
  }
});

Deno.test("post_line_comment keys distinct positions on the same MR as separate resource instances", async () => {
  let discussionCall = 0;
  const original = globalThis.fetch;
  globalThis.fetch = (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string"
      ? input
      : input instanceof URL
      ? input.toString()
      : (input as Request).url;
    const method = init?.method ?? "GET";

    if (method === "GET" && url.includes("/versions")) {
      return Promise.resolve(
        new Response(
          JSON.stringify([{
            base_commit_sha: "base123",
            start_commit_sha: "start123",
            head_commit_sha: "head123",
          }]),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      );
    }
    if (method === "POST" && url.includes("/discussions")) {
      discussionCall++;
      return Promise.resolve(
        new Response(
          JSON.stringify({
            id: `discussion-${discussionCall}`,
            notes: [{ id: discussionCall }],
          }),
          { status: 201, headers: { "Content-Type": "application/json" } },
        ),
      );
    }
    return Promise.resolve(new Response("Not Found", { status: 404 }));
  };

  const { context, getWrittenResources } = createModelTestContext({
    globalArgs: { host: "gitlab.example.com", token: "test-token" },
    storedResources: {
      [`mrDiff-${encodeURIComponent("group/repo")}-1`]: OPENED_MR_DIFF,
    },
  });

  try {
    await model.methods.post_line_comment.execute(
      {
        project: "group/repo",
        iid: 1,
        body: "first",
        newPath: "src/a.ts",
        newLine: 10,
      },
      context as any,
    );
    await model.methods.post_line_comment.execute(
      {
        project: "group/repo",
        iid: 1,
        body: "second",
        newPath: "src/b.ts",
        newLine: 20,
      },
      context as any,
    );
    const resources = getWrittenResources();
    assertEquals(resources.length, 2);
    const names = resources.map((r) => r.name);
    assertEquals(new Set(names).size, 2);
  } finally {
    globalThis.fetch = original;
  }
});

Deno.test("post_line_comment throws when no diff versions exist", async () => {
  const restore = mockFetch({
    "GET /api/v4/projects/group%2Frepo/merge_requests/1/versions": {
      status: 200,
      body: [],
    },
  });

  const { context } = createModelTestContext({
    globalArgs: { host: "gitlab.example.com", token: "test-token" },
    storedResources: {
      [`mrDiff-${encodeURIComponent("group/repo")}-1`]: OPENED_MR_DIFF,
    },
  });

  try {
    await assertRejects(
      () =>
        model.methods.post_line_comment.execute(
          {
            project: "group/repo",
            iid: 1,
            body: "nice catch",
            newPath: "src/file.ts",
            newLine: 42,
          },
          context as any,
        ),
      Error,
      "no diff versions found",
    );
  } finally {
    restore();
  }
});

Deno.test("post_line_comment rejects closed MR", async () => {
  const restore = mockFetch({});

  const { context } = createModelTestContext({
    globalArgs: { host: "gitlab.example.com", token: "test-token" },
    storedResources: {
      [`mrDiff-${encodeURIComponent("group/repo")}-50`]: {
        project: "group/repo",
        iid: 50,
        title: "Closed MR",
        state: "closed",
        description: null,
        sourceBranch: "a",
        targetBranch: "b",
        author: "x",
        diffs: [],
        fetchedAt: "2026-01-01T00:00:00Z",
        truncated: false,
      },
    },
  });

  try {
    await assertRejects(
      () =>
        model.methods.post_line_comment.execute(
          {
            project: "group/repo",
            iid: 50,
            body: "nice catch",
            newPath: "src/file.ts",
            newLine: 42,
          },
          context as any,
        ),
      Error,
      "is closed",
    );
  } finally {
    restore();
  }
});

// =============================================================================
// post_discussion
// =============================================================================

function discussionFetchMock(): {
  calls: { url: string; body: any }[];
  restore: () => void;
} {
  const calls: { url: string; body: any }[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string"
      ? input
      : input instanceof URL
      ? input.toString()
      : (input as Request).url;
    if (init?.method === "POST" && url.includes("/discussions")) {
      calls.push({ url, body: JSON.parse(String(init.body)) });
      return Promise.resolve(
        new Response(
          JSON.stringify({
            id: `discussion-${calls.length}`,
            notes: [{ id: 700 + calls.length }],
          }),
          { status: 201, headers: { "Content-Type": "application/json" } },
        ),
      );
    }
    return Promise.resolve(new Response("Not Found", { status: 404 }));
  };
  return {
    calls,
    restore: () => {
      globalThis.fetch = original;
    },
  };
}

Deno.test("post_discussion rejects an empty or blank body", () => {
  for (const body of ["", "   ", "\r\n"]) {
    const result = model.methods.post_discussion.arguments.safeParse({
      project: "group/repo",
      iid: 1,
      body,
    });
    assertEquals(result.success, false, JSON.stringify(body));
  }
});

Deno.test("post_discussion keeps leading whitespace significant", async () => {
  const { calls, restore } = discussionFetchMock();
  const { context } = createModelTestContext({
    globalArgs: { host: "gitlab.example.com", token: "test-token" },
    storedResources: {
      [`mrDiff-${encodeURIComponent("group/repo")}-1`]: OPENED_MR_DIFF,
    },
  });

  try {
    const args = { project: "group/repo", iid: 1 };
    await model.methods.post_discussion.execute(
      { ...args, body: "    x = 1" },
      context as any,
    );
    await model.methods.post_discussion.execute(
      { ...args, body: "x = 1" },
      context as any,
    );
    assertEquals(calls.length, 2);
  } finally {
    restore();
  }
});

Deno.test("post_discussion opens a thread with no position", async () => {
  const { calls, restore } = discussionFetchMock();
  const { context, getWrittenResources } = createModelTestContext({
    globalArgs: { host: "gitlab.example.com", token: "test-token" },
    storedResources: {
      [`mrDiff-${encodeURIComponent("group/repo")}-1`]: OPENED_MR_DIFF,
    },
  });

  try {
    await model.methods.post_discussion.execute(
      { project: "group/repo", iid: 1, body: "use feat, not fix" },
      context as any,
    );
    assertEquals(calls.length, 1);
    assertEquals(
      new URL(calls[0].url).pathname,
      "/api/v4/projects/group%2Frepo/merge_requests/1/discussions",
    );
    assertEquals(calls[0].body, { body: "use feat, not fix" });

    const resources = getWrittenResources();
    assertEquals(resources.length, 1);
    assertEquals(resources[0].specName, "discussionThread");
    const data = resources[0].data as any;
    assertEquals(data.discussionId, "discussion-1");
    assertEquals(data.noteId, 701);
    assertEquals(data.body, "use feat, not fix");
    assertEquals(data.collectedBy, "@webframp/gitlab-review");
  } finally {
    restore();
  }
});

Deno.test("post_discussion keys distinct bodies as separate instances and skips a repeated body", async () => {
  const { calls, restore } = discussionFetchMock();
  const { context, getWrittenResources } = createModelTestContext({
    globalArgs: { host: "gitlab.example.com", token: "test-token" },
    storedResources: {
      [`mrDiff-${encodeURIComponent("group/repo")}-1`]: OPENED_MR_DIFF,
    },
  });

  try {
    const args = { project: "group/repo", iid: 1 };
    await model.methods.post_discussion.execute(
      { ...args, body: "first point" },
      context as any,
    );
    await model.methods.post_discussion.execute(
      { ...args, body: "second point" },
      context as any,
    );
    const second = await model.methods.post_discussion.execute(
      { ...args, body: "first point" },
      context as any,
    );

    assertEquals(calls.length, 2);
    assertEquals(second.dataHandles, []);
    const names = getWrittenResources().map((r) => r.name);
    assertEquals(names.length, 2);
    assertEquals(new Set(names).size, 2);
  } finally {
    restore();
  }
});

Deno.test("post_discussion treats whitespace-only body differences as the same thread", async () => {
  const { calls, restore } = discussionFetchMock();
  const { context } = createModelTestContext({
    globalArgs: { host: "gitlab.example.com", token: "test-token" },
    storedResources: {
      [`mrDiff-${encodeURIComponent("group/repo")}-1`]: OPENED_MR_DIFF,
    },
  });

  try {
    const args = { project: "group/repo", iid: 1 };
    await model.methods.post_discussion.execute(
      { ...args, body: "line one\nline two" },
      context as any,
    );
    const retry = await model.methods.post_discussion.execute(
      { ...args, body: "line one\r\nline two\n" },
      context as any,
    );
    assertEquals(calls.length, 1);
    assertEquals(retry.dataHandles, []);
  } finally {
    restore();
  }
});

Deno.test("post_discussion does not share keys across MRs", async () => {
  const { calls, restore } = discussionFetchMock();
  const { context } = createModelTestContext({
    globalArgs: { host: "gitlab.example.com", token: "test-token" },
    storedResources: {
      [`mrDiff-${encodeURIComponent("group/repo")}-1`]: OPENED_MR_DIFF,
      [`mrDiff-${encodeURIComponent("group/repo")}-2`]: {
        ...OPENED_MR_DIFF,
        iid: 2,
      },
    },
  });

  try {
    await model.methods.post_discussion.execute(
      { project: "group/repo", iid: 1, body: "same text" },
      context as any,
    );
    await model.methods.post_discussion.execute(
      { project: "group/repo", iid: 2, body: "same text" },
      context as any,
    );
    assertEquals(calls.length, 2);
  } finally {
    restore();
  }
});

Deno.test("post_discussion throws on an unexpected discussion response", async () => {
  const restore = mockFetch({
    "POST /api/v4/projects/group%2Frepo/merge_requests/1/discussions": {
      status: 201,
      body: { id: "abc", notes: [] },
    },
  });
  const { context, getWrittenResources } = createModelTestContext({
    globalArgs: { host: "gitlab.example.com", token: "test-token" },
    storedResources: {
      [`mrDiff-${encodeURIComponent("group/repo")}-1`]: OPENED_MR_DIFF,
    },
  });

  try {
    await assertRejects(
      () =>
        model.methods.post_discussion.execute(
          { project: "group/repo", iid: 1, body: "point" },
          context as any,
        ),
      Error,
      "unexpected discussion response",
    );
    assertEquals(getWrittenResources().length, 0);
  } finally {
    restore();
  }
});

Deno.test("post_discussion throws on a non-JSON discussion response", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = () =>
    Promise.resolve(new Response("<html>oops</html>", { status: 201 }));
  const { context, getWrittenResources } = createModelTestContext({
    globalArgs: { host: "gitlab.example.com", token: "test-token" },
    storedResources: {
      [`mrDiff-${encodeURIComponent("group/repo")}-1`]: OPENED_MR_DIFF,
    },
  });

  try {
    await assertRejects(
      () =>
        model.methods.post_discussion.execute(
          { project: "group/repo", iid: 1, body: "point" },
          context as any,
        ),
      Error,
      "response was not valid JSON",
    );
    assertEquals(getWrittenResources().length, 0);
  } finally {
    globalThis.fetch = original;
  }
});

Deno.test("post_discussion rejects merged MR without calling GitLab", async () => {
  const { calls, restore } = discussionFetchMock();
  const { context } = createModelTestContext({
    globalArgs: { host: "gitlab.example.com", token: "test-token" },
    storedResources: {
      [`mrDiff-${encodeURIComponent("group/repo")}-1`]: {
        ...OPENED_MR_DIFF,
        state: "merged",
      },
    },
  });

  try {
    await assertRejects(
      () =>
        model.methods.post_discussion.execute(
          { project: "group/repo", iid: 1, body: "point" },
          context as any,
        ),
      Error,
      "is merged",
    );
    assertEquals(calls.length, 0);
  } finally {
    restore();
  }
});

Deno.test("approve_mr binds the approval to the head get_mr_diff recorded", async () => {
  const original = globalThis.fetch;
  const bodies: Array<string | undefined> = [];
  globalThis.fetch = (_input: string | URL | Request, init?: RequestInit) => {
    bodies.push(init?.body as string | undefined);
    return Promise.resolve(new Response("{}", { status: 201 }));
  };
  const mrDiff = {
    project: "group/repo",
    iid: 1,
    state: "opened",
    diffs: [],
  };
  try {
    for (
      const diffRefs of [
        { baseSha: "b", startSha: "s", headSha: "h" },
        undefined,
      ]
    ) {
      const { context } = createModelTestContext({
        globalArgs: { host: "gitlab.example.com", token: "test-token" },
        storedResources: {
          "mrDiff-group%2Frepo-1": { ...mrDiff, diffRefs },
        },
      });
      await model.methods.approve_mr.execute(
        { project: "group/repo", iid: 1 },
        context as any,
      );
    }
    // With diffRefs GitLab gets the sha and refuses a moved head (409);
    // an older snapshot without diffRefs approves as before.
    assertEquals(bodies, [JSON.stringify({ sha: "h" }), undefined]);
  } finally {
    globalThis.fetch = original;
  }
});

/**
 * post_review approve fixture: mrDiff at `snapshotHead`, a draft written at
 * `draftHead`, and GitLab reporting `liveHead`. Records every request.
 */
function postReviewApproveFixture(opts: {
  snapshotHead: string | null;
  draftHead: string | null;
  liveHead: string;
}) {
  const calls: Array<{ url: string; method: string; body?: string }> = [];
  const original = globalThis.fetch;
  globalThis.fetch = (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    const method = init?.method ?? "GET";
    calls.push({ url, method, body: init?.body as string | undefined });
    if (url.includes("/versions")) {
      return Promise.resolve(
        new Response(JSON.stringify([{ head_commit_sha: opts.liveHead }])),
      );
    }
    if (url.includes("/api/graphql")) {
      const body = JSON.parse(String(init?.body ?? "{}"));
      return Promise.resolve(
        new Response(JSON.stringify(
          body.query?.includes("mrMetadata")
            ? {
              data: {
                project: {
                  mergeRequest: { id: "gid://gitlab/MergeRequest/100" },
                },
              },
            }
            : {
              data: {
                createNote: {
                  note: { id: "gid://gitlab/Note/999" },
                  errors: [],
                },
              },
            },
        )),
      );
    }
    return Promise.resolve(new Response("{}", { status: 201 }));
  };
  const { context } = createModelTestContext({
    globalArgs: { host: "gitlab.example.com", token: "test-token" },
    storedResources: {
      "mrDiff-group%2Frepo-1": {
        project: "group/repo",
        iid: 1,
        state: "opened",
        diffs: [],
        diffRefs: opts.snapshotHead === null
          ? null
          : { baseSha: "b", startSha: "s", headSha: opts.snapshotHead },
      },
      "reviewDraft-group%2Frepo-1": {
        project: "group/repo",
        iid: 1,
        body: "Looks good",
        headSha: opts.draftHead,
        createdAt: "t",
      },
    },
  });
  return {
    calls,
    run: () =>
      model.methods.post_review.execute(
        { project: "group/repo", iid: 1, action: "approve" },
        context as any,
      ),
    restore: () => {
      globalThis.fetch = original;
    },
  };
}

Deno.test("post_review approve sends the reviewed head as sha", async () => {
  const f = postReviewApproveFixture({
    snapshotHead: "h",
    draftHead: "h",
    liveHead: "h",
  });
  try {
    await f.run();
    const approve = f.calls.find((c) => c.url.endsWith("/approve"));
    assertEquals(approve?.body, JSON.stringify({ sha: "h" }));
  } finally {
    f.restore();
  }
});

Deno.test("post_review approve posts nothing when the MR head moved since review", async () => {
  const f = postReviewApproveFixture({
    snapshotHead: "h",
    draftHead: "h",
    liveHead: "pushed",
  });
  try {
    await assertRejects(() => f.run(), Error, "nothing was posted");
    assertEquals(f.calls.some((c) => c.url.includes("/api/graphql")), false);
    assertEquals(f.calls.some((c) => c.url.endsWith("/approve")), false);
  } finally {
    f.restore();
  }
});

Deno.test("post_review approve rejects a draft written at another head than the snapshot", async () => {
  const f = postReviewApproveFixture({
    snapshotHead: "b",
    draftHead: "a",
    liveHead: "b",
  });
  try {
    await assertRejects(() => f.run(), Error, "revise with edit_draft");
    assertEquals(f.calls.length, 0);
  } finally {
    f.restore();
  }
});

Deno.test("analyze and edit_draft record the snapshot head in the draft", async () => {
  const { context, getWrittenResources } = createModelTestContext({
    globalArgs: { host: "gitlab.example.com", token: "test-token" },
    storedResources: {
      "mrDiff-group%2Frepo-1": {
        state: "opened",
        diffs: [],
        diffRefs: { baseSha: "b", startSha: "s", headSha: "h" },
      },
    },
  });
  await model.methods.analyze.execute(
    { project: "group/repo", iid: 1, body: "x" },
    context as any,
  );
  await model.methods.edit_draft.execute(
    { project: "group/repo", iid: 1, body: "y" },
    context as any,
  );
  assertEquals(
    getWrittenResources().map((r) => (r.data as any).headSha),
    ["h", "h"],
  );
});

Deno.test("post_review approve falls back to the snapshot head for a draft without one", async () => {
  const f = postReviewApproveFixture({
    snapshotHead: "h",
    draftHead: null,
    liveHead: "pushed",
  });
  try {
    await assertRejects(() => f.run(), Error, "nothing was posted");
    assertEquals(f.calls.some((c) => c.url.includes("/api/graphql")), false);
  } finally {
    f.restore();
  }
});

Deno.test("post_review approve uses the draft head when the snapshot has no diffRefs", async () => {
  const f = postReviewApproveFixture({
    snapshotHead: null,
    draftHead: "h",
    liveHead: "h",
  });
  try {
    await f.run();
    const approve = f.calls.find((c) => c.url.endsWith("/approve"));
    assertEquals(approve?.body, JSON.stringify({ sha: "h" }));
  } finally {
    f.restore();
  }
});

Deno.test("edit_draft rejects an expectedHeadSha the snapshot has moved past", async () => {
  const { context, getWrittenResources } = createModelTestContext({
    globalArgs: { host: "gitlab.example.com", token: "test-token" },
    storedResources: {
      "mrDiff-group%2Frepo-1": {
        state: "opened",
        diffs: [],
        diffRefs: { baseSha: "b", startSha: "s", headSha: "b-head" },
      },
    },
  });
  for (const name of ["analyze", "edit_draft"] as const) {
    await assertRejects(
      () =>
        model.methods[name].execute(
          {
            project: "group/repo",
            iid: 1,
            body: "about A",
            expectedHeadSha: "a-head",
          },
          context as any,
        ),
      Error,
      "is not the mrDiff snapshot's head",
    );
  }
  await model.methods.edit_draft.execute(
    {
      project: "group/repo",
      iid: 1,
      body: "about B",
      expectedHeadSha: "b-head",
    },
    context as any,
  );
  assertEquals(
    getWrittenResources().map((r) => (r.data as any).headSha),
    ["b-head"],
  );
});

Deno.test("analyze and edit_draft reject an expectedHeadSha when the snapshot records no head", async () => {
  for (
    const storedResources of <Array<Record<string, Record<string, unknown>>>> [
      {},
      {
        "mrDiff-group%2Frepo-1": { state: "opened", diffs: [], diffRefs: null },
      },
    ]
  ) {
    const { context } = createModelTestContext({
      globalArgs: { host: "gitlab.example.com", token: "test-token" },
      storedResources,
    });
    for (const name of ["analyze", "edit_draft"] as const) {
      await assertRejects(
        () =>
          model.methods[name].execute(
            { project: "group/repo", iid: 1, body: "x", expectedHeadSha: "a" },
            context as any,
          ),
        Error,
        "(none)",
      );
    }
  }
});

Deno.test("edit_draft without expectedHeadSha will not rebind a draft to a newer snapshot head", async () => {
  const { context, getWrittenResources } = createModelTestContext({
    globalArgs: { host: "gitlab.example.com", token: "test-token" },
    storedResources: {
      "mrDiff-group%2Frepo-1": {
        state: "opened",
        diffs: [],
        diffRefs: { baseSha: "b", startSha: "s", headSha: "b-head" },
      },
      "reviewDraft-group%2Frepo-1": {
        project: "group/repo",
        iid: 1,
        body: "about A",
        headSha: "a-head",
        createdAt: "t",
      },
    },
  });
  await assertRejects(
    () =>
      model.methods.edit_draft.execute(
        { project: "group/repo", iid: 1, body: "revised" },
        context as any,
      ),
    Error,
    "pass its head as expectedHeadSha",
  );
  // analyze starts a fresh draft at the current head while the stale draft
  // is still stored, as a new workflow run after a push does.
  await model.methods.analyze.execute(
    { project: "group/repo", iid: 1, body: "Placeholder" },
    context as any,
  );
  // The documented recovery from a stale draft: name the new head.
  const rebind = createModelTestContext({
    globalArgs: { host: "gitlab.example.com", token: "test-token" },
    storedResources: {
      "mrDiff-group%2Frepo-1": {
        state: "opened",
        diffs: [],
        diffRefs: { baseSha: "b", startSha: "s", headSha: "b-head" },
      },
      "reviewDraft-group%2Frepo-1": {
        project: "group/repo",
        iid: 1,
        body: "about A",
        headSha: "a-head",
        createdAt: "t",
      },
    },
  });
  await model.methods.edit_draft.execute(
    {
      project: "group/repo",
      iid: 1,
      body: "revised for B",
      expectedHeadSha: "b-head",
    },
    rebind.context as any,
  );
  assertEquals((rebind.getWrittenResources()[0].data as any).headSha, "b-head");
  assertEquals(
    getWrittenResources().map((r) => (r.data as any).headSha),
    ["b-head"],
  );
});

Deno.test("post_review approve names a non-array versions response", async () => {
  const f = postReviewApproveFixture({
    snapshotHead: "h",
    draftHead: "h",
    liveHead: "h",
  });
  const original = globalThis.fetch;
  const fixtureFetch = globalThis.fetch;
  globalThis.fetch = (input: string | URL | Request, init?: RequestInit) =>
    String(input).includes("/versions")
      ? Promise.resolve(new Response("{}"))
      : fixtureFetch(input, init);
  try {
    await assertRejects(
      () => f.run(),
      Error,
      "expected an array of MR diff versions",
    );
  } finally {
    globalThis.fetch = original;
    f.restore();
  }
});
