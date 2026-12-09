import { assertEquals, assertRejects } from "jsr:@std/assert@1.0.19";
import { createModelTestContext } from "@swamp-club/swamp-testing";
import { extension } from "./triage.ts";

const project = "group/repo";
const iid = 4;
const storedResources = {
  [`mrDiff-${encodeURIComponent(project)}-${iid}`]: {
    project,
    iid,
    state: "opened",
    diffs: [{ newPath: "src/example.ts", diff: "@@ -1 +1 @@\n-old\n+new" }],
  },
};

Deno.test("post_inline_review rejects stale MR heads", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = () =>
    Promise.resolve(
      new Response(
        JSON.stringify([{
          base_commit_sha: "base",
          start_commit_sha: "start",
          head_commit_sha: "different-head",
        }]),
        { status: 200 },
      ),
    );
  const { context } = createModelTestContext({
    globalArgs: { host: "gitlab.example.com", token: "test-token" },
    storedResources,
  });
  try {
    await assertRejects(
      () =>
        extension.methods[0].post_inline_review.execute({
          project,
          iid,
          expectedHeadSha: "expected-head",
          action: "comment",
          comments: [{
            path: "src/example.ts",
            newLine: 1,
            body: "Review note",
          }],
        }, context as never),
      Error,
      "head SHA changed since expected-head; re-run get_mr_diff",
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

Deno.test("post_inline_review validates changed lines and records discussions", async () => {
  const originalFetch = globalThis.fetch;
  let discussionBody: Record<string, unknown> | undefined;
  globalThis.fetch = (input: string | URL | Request, init?: RequestInit) => {
    const path = new URL(String(input)).pathname;
    if (path.endsWith("/versions")) {
      return Promise.resolve(
        new Response(
          JSON.stringify([{
            base_commit_sha: "base",
            start_commit_sha: "start",
            head_commit_sha: "expected-head",
          }]),
          { status: 200 },
        ),
      );
    }
    discussionBody = JSON.parse(String(init?.body));
    return Promise.resolve(
      new Response(
        JSON.stringify({
          id: "discussion-1",
          notes: [{ id: 10 }],
        }),
        { status: 201 },
      ),
    );
  };
  const { context, getWrittenResources } = createModelTestContext({
    globalArgs: { host: "gitlab.example.com", token: "test-token" },
    storedResources,
  });
  try {
    await extension.methods[0].post_inline_review.execute({
      project,
      iid,
      expectedHeadSha: "expected-head",
      action: "comment",
      comments: [{ path: "src/example.ts", newLine: 1, body: "Review note" }],
    }, context as never);
    assertEquals(discussionBody?.body, "Review note");
    assertEquals(getWrittenResources()[0].data, {
      project,
      iid,
      expectedHeadSha: "expected-head",
      action: "comment",
      discussions: [{
        discussionId: "discussion-1",
        noteId: 10,
        path: "src/example.ts",
        newLine: 1,
        // SHA-256 prefix of "Review note".
        bodyHash: "c2d4c598bbf18c16",
      }],
      postedAt:
        (getWrittenResources()[0].data as { postedAt: string }).postedAt,
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

Deno.test("post_inline_review accepts a changed line following a no-newline-at-eof marker", async () => {
  const originalFetch = globalThis.fetch;
  let discussionBody: Record<string, unknown> | undefined;
  globalThis.fetch = (input: string | URL | Request, init?: RequestInit) => {
    const path = new URL(String(input)).pathname;
    if (path.endsWith("/versions")) {
      return Promise.resolve(
        new Response(
          JSON.stringify([{
            base_commit_sha: "base",
            start_commit_sha: "start",
            head_commit_sha: "expected-head",
          }]),
          { status: 200 },
        ),
      );
    }
    discussionBody = JSON.parse(String(init?.body));
    return Promise.resolve(
      new Response(
        JSON.stringify({ id: "discussion-1", notes: [{ id: 10 }] }),
        { status: 201 },
      ),
    );
  };
  const noEofResources = {
    [`mrDiff-${encodeURIComponent(project)}-${iid}`]: {
      project,
      iid,
      state: "opened",
      diffs: [{
        newPath: "src/example.ts",
        diff: [
          "@@ -1,2 +1,3 @@",
          " unchanged",
          "-last line",
          "\\ No newline at end of file",
          "+last line",
          "+new line",
        ].join("\n"),
      }],
    },
  };
  const { context } = createModelTestContext({
    globalArgs: { host: "gitlab.example.com", token: "test-token" },
    storedResources: noEofResources,
  });
  try {
    await extension.methods[0].post_inline_review.execute({
      project,
      iid,
      expectedHeadSha: "expected-head",
      action: "comment",
      comments: [{ path: "src/example.ts", newLine: 2, body: "Review note" }],
    }, context as never);
    assertEquals(discussionBody?.body, "Review note");
  } finally {
    globalThis.fetch = originalFetch;
  }
});
Deno.test("post_inline_review rejects two comments at the same path and line in one request", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = () =>
    Promise.resolve(
      new Response(
        JSON.stringify([{
          base_commit_sha: "base",
          start_commit_sha: "start",
          head_commit_sha: "expected-head",
        }]),
        { status: 200 },
      ),
    );
  const { context } = createModelTestContext({
    globalArgs: { host: "gitlab.example.com", token: "test-token" },
    storedResources,
  });
  try {
    await assertRejects(
      () =>
        extension.methods[0].post_inline_review.execute({
          project,
          iid,
          expectedHeadSha: "expected-head",
          action: "comment",
          comments: [
            { path: "src/example.ts", newLine: 1, body: "First" },
            { path: "src/example.ts", newLine: 1, body: "Second" },
          ],
        }, context as never),
      Error,
      "is duplicated in this request",
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});
Deno.test("post_inline_review does not repost a discussion already recorded from a prior attempt", async () => {
  const originalFetch = globalThis.fetch;
  let discussionPosts = 0;
  globalThis.fetch = (input: string | URL | Request) => {
    const path = new URL(String(input)).pathname;
    if (path.endsWith("/versions")) {
      return Promise.resolve(
        new Response(
          JSON.stringify([{
            base_commit_sha: "base",
            start_commit_sha: "start",
            head_commit_sha: "expected-head",
          }]),
          { status: 200 },
        ),
      );
    }
    discussionPosts++;
    return Promise.resolve(
      new Response(
        JSON.stringify({
          id: `discussion-${discussionPosts}`,
          notes: [{ id: 10 + discussionPosts }],
        }),
        { status: 201 },
      ),
    );
  };
  const resourceName = `${encodeURIComponent(project)}-${iid}-expected-head`;
  const priorAttempt = {
    [`mrDiff-${encodeURIComponent(project)}-${iid}`]:
      storedResources[`mrDiff-${encodeURIComponent(project)}-${iid}`],
    [resourceName]: {
      project,
      iid,
      expectedHeadSha: "expected-head",
      action: "comment",
      discussions: [{
        discussionId: "discussion-already-posted",
        noteId: 1,
        path: "src/example.ts",
        newLine: 1,
      }],
      postedAt: "2026-09-08T00:00:00.000Z",
    },
  };
  const { context, getWrittenResources } = createModelTestContext({
    globalArgs: { host: "gitlab.example.com", token: "test-token" },
    storedResources: priorAttempt,
  });
  try {
    await extension.methods[0].post_inline_review.execute({
      project,
      iid,
      expectedHeadSha: "expected-head",
      action: "comment",
      comments: [{ path: "src/example.ts", newLine: 1, body: "Review note" }],
    }, context as never);
    assertEquals(discussionPosts, 0);
    const written = getWrittenResources().at(-1)?.data as {
      discussions: unknown[];
    };
    assertEquals(written.discussions, [{
      discussionId: "discussion-already-posted",
      noteId: 1,
      path: "src/example.ts",
      newLine: 1,
    }]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

Deno.test("post_inline_review arguments accept the global args swamp merges in", () => {
  // swamp merges a definition's globalArguments under per-method arguments before
  // validating them, so the schema must tolerate host/token alongside its own keys.
  const result = extension.methods[0].post_inline_review.arguments.safeParse({
    host: "gitlab.example.com",
    token: "test-token",
    project,
    iid,
    expectedHeadSha: "expected-head",
    action: "comment",
    comments: [{ path: "src/example.ts", newLine: 1, body: "Review note" }],
  });

  assertEquals(result.error, undefined);
  assertEquals(result.data, {
    project,
    iid,
    expectedHeadSha: "expected-head",
    action: "comment",
    comments: [{ path: "src/example.ts", newLine: 1, body: "Review note" }],
  });
});

Deno.test("post_inline_review rejects a head SHA other than the one the mrDiff snapshot was taken at", async () => {
  const originalFetch = globalThis.fetch;
  let fetched = false;
  globalThis.fetch = () => {
    fetched = true;
    return Promise.resolve(new Response("[]", { status: 200 }));
  };
  const name = `mrDiff-${encodeURIComponent(project)}-${iid}`;
  const { context } = createModelTestContext({
    globalArgs: { host: "gitlab.example.com", token: "test-token" },
    storedResources: {
      [name]: {
        ...storedResources[name],
        diffRefs: { baseSha: "base", startSha: "start", headSha: "head-a" },
      },
    },
  });
  try {
    await assertRejects(
      () =>
        extension.methods[0].post_inline_review.execute({
          project,
          iid,
          expectedHeadSha: "head-b",
          action: "comment",
          comments: [{ path: "src/example.ts", newLine: 1, body: "nit" }],
        }, context as never),
      Error,
      "not the head the mrDiff snapshot was taken at",
    );
    assertEquals(fetched, false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

Deno.test("post_inline_review rejects an edited body at a position already posted at this head", async () => {
  const originalFetch = globalThis.fetch;
  const posts: unknown[] = [];
  globalThis.fetch = (_input, init) => {
    if (init?.method === "POST") {
      posts.push(JSON.parse(String(init.body)));
      return Promise.resolve(
        new Response(JSON.stringify({ id: "d1", notes: [{ id: 7 }] })),
      );
    }
    return Promise.resolve(
      new Response(
        JSON.stringify([{
          base_commit_sha: "base",
          start_commit_sha: "start",
          head_commit_sha: "head",
        }]),
      ),
    );
  };
  const first = createModelTestContext({
    globalArgs: { host: "gitlab.example.com", token: "test-token" },
    storedResources,
  });
  const args = (body: string) => ({
    project,
    iid,
    expectedHeadSha: "head",
    action: "comment" as const,
    comments: [{ path: "src/example.ts", newLine: 1, body }],
  });
  try {
    await extension.methods[0].post_inline_review.execute(
      args("x"),
      first.context as never,
    );
    const record = first.getWrittenResources().at(-1)!;
    const second = createModelTestContext({
      globalArgs: { host: "gitlab.example.com", token: "test-token" },
      storedResources: {
        ...storedResources,
        [record.name]: record.data as Record<string, unknown>,
      },
    });
    // The same body is skipped; an edited one fails instead of being dropped.
    await extension.methods[0].post_inline_review.execute(
      args("x\n"),
      second.context as never,
    );
    await assertRejects(
      () =>
        extension.methods[0].post_inline_review.execute(
          args("y"),
          second.context as never,
        ),
      Error,
      "already posted at this head with a different body",
    );
    assertEquals(posts.length, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

Deno.test("post_inline_review uses the old path for a renamed file", async () => {
  const originalFetch = globalThis.fetch;
  let position: Record<string, unknown> | undefined;
  globalThis.fetch = (_input, init) => {
    if (init?.method === "POST") {
      position = JSON.parse(String(init.body)).position;
      return Promise.resolve(
        new Response(JSON.stringify({ id: "d1", notes: [{ id: 7 }] })),
      );
    }
    return Promise.resolve(
      new Response(
        JSON.stringify([{
          base_commit_sha: "base",
          start_commit_sha: "start",
          head_commit_sha: "head",
        }]),
      ),
    );
  };
  const name = `mrDiff-${encodeURIComponent(project)}-${iid}`;
  const { context } = createModelTestContext({
    globalArgs: { host: "gitlab.example.com", token: "test-token" },
    storedResources: {
      [name]: {
        ...storedResources[name],
        diffs: [{
          oldPath: "src/old.ts",
          newPath: "src/example.ts",
          diff: "@@ -1 +1 @@\n-old\n+new",
        }],
      },
    },
  });
  try {
    await extension.methods[0].post_inline_review.execute({
      project,
      iid,
      expectedHeadSha: "head",
      action: "comment",
      comments: [{ path: "src/example.ts", newLine: 1, body: "nit" }],
    }, context as never);
    assertEquals(
      [position?.old_path, position?.new_path],
      ["src/old.ts", "src/example.ts"],
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});
