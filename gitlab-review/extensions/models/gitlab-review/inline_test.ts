import { assertEquals, assertRejects } from "jsr:@std/assert@1.0.19";
import { createModelTestContext } from "@swamp-club/swamp-testing";
import { z } from "npm:zod@4.6.7";
import { extension } from "./inline.ts";

const project = "group/repo";
const iid = 4;
const key = (spec: string) => `${spec}-${encodeURIComponent(project)}-${iid}`;
const globalArgs = { host: "gitlab.example.com", token: "test-token" };
const method = <K extends string>(name: K) =>
  // deno-lint-ignore no-explicit-any
  (extension.methods.find((m) => name in m) as any)[name];

/** mrDiff snapshot with lines 1-60 of src/a.ts added, taken at head "head". */
const mrDiff = {
  state: "opened",
  diffs: [{
    newPath: "src/a.ts",
    diff: "@@ -0,0 +1,60 @@\n" +
      Array.from({ length: 60 }, (_, i) => `+line ${i + 1}`).join("\n"),
  }],
  diffRefs: { baseSha: "base", startSha: "start", headSha: "head" },
};
/** A GitLab discussion ID: 40 lowercase hex characters. */
const DID = "a".repeat(40);
const comment = (newLine: number, body = "nit") => ({
  path: "src/a.ts",
  newLine,
  body,
});

type Handler = (url: URL, init?: RequestInit) => Response;
async function withFetch(handler: Handler, fn: () => Promise<void>) {
  const original = globalThis.fetch;
  globalThis.fetch = (input: string | URL | Request, init?: RequestInit) =>
    Promise.resolve(handler(new URL(String(input)), init));
  try {
    await fn();
  } finally {
    globalThis.fetch = original;
  }
}
const noFetch: Handler = () => {
  throw new Error("unexpected fetch");
};
const json = (body: unknown, headers?: Record<string, string>) =>
  new Response(JSON.stringify(body), { status: 200, headers });

Deno.test("get_head_sha stores the latest diff version SHAs", async () => {
  const { context, getWrittenResources } = createModelTestContext({
    globalArgs,
  });
  await withFetch(
    () =>
      json([{
        head_commit_sha: "head",
        base_commit_sha: "base",
        start_commit_sha: "start",
      }]),
    async () => {
      await method("get_head_sha").execute({ project, iid }, context);
    },
  );
  const data = getWrittenResources()[0].data as Record<string, unknown>;
  assertEquals(getWrittenResources()[0].name, key("headSha"));
  assertEquals(
    [data.headSha, data.baseSha, data.startSha],
    ["head", "base", "start"],
  );
});

Deno.test("get_head_sha names the method and MR in API errors", async () => {
  const { context } = createModelTestContext({ globalArgs });
  await withFetch(() => new Response("nope", { status: 403 }), async () => {
    await assertRejects(
      () => method("get_head_sha").execute({ project, iid }, context),
      Error,
      `get_head_sha ${project}!${iid}: GitLab API 403: nope`,
    );
  });
});

Deno.test("get_approvals lists approvers and the token user", async () => {
  const { context, getWrittenResources } = createModelTestContext({
    globalArgs,
  });
  await withFetch(
    (url) =>
      url.pathname.endsWith("/user")
        ? json({ username: "me" })
        : json({ approved_by: [{ user: { username: "alice" } }, {}] }),
    async () => {
      await method("get_approvals").execute({ project, iid }, context);
    },
  );
  const data = getWrittenResources()[0].data as Record<string, unknown>;
  assertEquals(data.approvedBy, ["alice"]);
  assertEquals(data.currentUser, "me");
});

Deno.test("get_approvals wraps a non-JSON response", async () => {
  const { context } = createModelTestContext({ globalArgs });
  await withFetch(() => new Response("<html>", { status: 200 }), async () => {
    await assertRejects(
      () => method("get_approvals").execute({ project, iid }, context),
      Error,
      "response was not valid JSON",
    );
  });
});

Deno.test("line-comment drafts are capped at post_inline_review's 50-comment limit", () => {
  const comments = Array.from({ length: 51 }, (_, i) => comment(i + 1));
  for (const name of ["analyze_line_comments", "edit_line_comments"]) {
    assertEquals(
      method(name).arguments.safeParse({ project, iid, comments }).success,
      false,
    );
  }
});

Deno.test("edit_line_comments rejects duplicates and unchanged lines while the draft is edited", async () => {
  const { context, getWrittenResources } = createModelTestContext({
    globalArgs,
    storedResources: {
      [key("mrDiff")]: {
        ...mrDiff,
        diffs: [{ newPath: "src/a.ts", diff: "@@ -1 +1 @@\n-old\n+new" }],
      },
    },
  });
  await assertRejects(
    () =>
      method("edit_line_comments").execute(
        { project, iid, comments: [comment(1), comment(1, "again")] },
        context,
      ),
    Error,
    "duplicated",
  );
  await assertRejects(
    () =>
      method("edit_line_comments").execute(
        { project, iid, comments: [comment(999)] },
        context,
      ),
    Error,
    "not a changed line",
  );
  assertEquals(getWrittenResources(), []);
});

Deno.test("analyze_line_comments requires get_mr_diff for a non-empty draft", async () => {
  const { context } = createModelTestContext({ globalArgs });
  await assertRejects(
    () =>
      method("analyze_line_comments").execute(
        { project, iid, comments: [comment(1)] },
        context,
      ),
    Error,
    "run get_mr_diff first",
  );
});

Deno.test("analyze_line_comments stores an empty draft without an mrDiff snapshot", async () => {
  const { context, getWrittenResources } = createModelTestContext({
    globalArgs,
  });
  await method("analyze_line_comments").execute(
    { project, iid, comments: [] },
    context,
  );
  assertEquals(getWrittenResources()[0].name, key("lineCommentDraft"));
});

Deno.test("post_line_comments skips an empty draft without calling GitLab", async () => {
  const { context } = createModelTestContext({
    globalArgs,
    storedResources: { [key("lineCommentDraft")]: { comments: [] } },
  });
  await withFetch(noFetch, async () => {
    const result = await method("post_line_comments").execute(
      { project, iid, action: "comment" },
      context,
    );
    assertEquals(result.dataHandles, []);
  });
});

Deno.test("post_line_comments rejects request_changes with an empty draft", async () => {
  const { context } = createModelTestContext({
    globalArgs,
    storedResources: { [key("lineCommentDraft")]: { comments: [] } },
  });
  await withFetch(noFetch, async () => {
    await assertRejects(
      () =>
        method("post_line_comments").execute(
          { project, iid, action: "request_changes" },
          context,
        ),
      Error,
      "use unapprove_mr",
    );
  });
});

Deno.test("post_line_comments fails when no draft exists", async () => {
  const { context } = createModelTestContext({ globalArgs });
  await withFetch(noFetch, async () => {
    await assertRejects(
      () =>
        method("post_line_comments").execute(
          { project, iid, action: "request_changes" },
          context,
        ),
      Error,
      "no line comment draft found",
    );
  });
});

Deno.test("post_line_comments posts the draft at the head the mrDiff snapshot was taken at", async () => {
  const { context, getWrittenResources } = createModelTestContext({
    globalArgs,
    storedResources: {
      [key("mrDiff")]: mrDiff,
      [key("lineCommentDraft")]: { comments: [comment(1)], headSha: "head" },
    },
  });
  let posted: { body?: string; position?: { head_sha?: string } } | undefined;
  await withFetch((url, init) => {
    if (url.pathname.endsWith("/versions")) {
      return json([{
        head_commit_sha: "head",
        base_commit_sha: "base",
        start_commit_sha: "start",
      }]);
    }
    posted = JSON.parse(String(init?.body));
    return json({ id: "d1", notes: [{ id: 7 }] });
  }, async () => {
    await method("post_line_comments").execute(
      { project, iid, action: "comment" },
      context,
    );
  });
  assertEquals([posted?.body, posted?.position?.head_sha], ["nit", "head"]);
  const last = getWrittenResources().at(-1)!;
  assertEquals(last.specName, "inlineReview");
  assertEquals(
    (last.data as { expectedHeadSha: string }).expectedHeadSha,
    "head",
  );
});

Deno.test("post_line_comments fails for a draft stored without a head SHA", async () => {
  const { context } = createModelTestContext({
    globalArgs,
    storedResources: {
      [key("mrDiff")]: mrDiff,
      [key("lineCommentDraft")]: { comments: [comment(1)] },
    },
  });
  await withFetch(noFetch, async () => {
    await assertRejects(
      () =>
        method("post_line_comments").execute(
          { project, iid, action: "comment" },
          context,
        ),
      Error,
      "the draft records no head SHA",
    );
  });
});

Deno.test("post_line_comments rejects a draft checked at an older head after get_mr_diff re-ran", async () => {
  const { context } = createModelTestContext({
    globalArgs,
    storedResources: {
      // get_mr_diff ran again after a push to "head-b"; the draft was
      // checked against "head".
      [key("mrDiff")]: {
        ...mrDiff,
        diffRefs: { ...mrDiff.diffRefs, headSha: "head-b" },
      },
      [key("lineCommentDraft")]: { comments: [comment(1)], headSha: "head" },
    },
  });
  await withFetch(noFetch, async () => {
    await assertRejects(
      () =>
        method("post_line_comments").execute(
          { project, iid, action: "comment" },
          context,
        ),
      Error,
      "not the head the mrDiff snapshot was taken at",
    );
  });
});

Deno.test("edit_line_comments records the snapshot's head SHA in the draft", async () => {
  const { context, getWrittenResources } = createModelTestContext({
    globalArgs,
    storedResources: { [key("mrDiff")]: mrDiff },
  });
  await method("edit_line_comments").execute(
    { project, iid, comments: [comment(1)] },
    context,
  );
  assertEquals(
    (getWrittenResources()[0].data as { headSha: string }).headSha,
    "head",
  );
});

Deno.test("edit_line_comments rejects a snapshot with no head SHA or of a closed MR", async () => {
  for (
    const snapshot of [{ ...mrDiff, diffRefs: null }, {
      ...mrDiff,
      state: "merged",
    }]
  ) {
    const { context } = createModelTestContext({
      globalArgs,
      storedResources: { [key("mrDiff")]: snapshot },
    });
    await assertRejects(() =>
      method("edit_line_comments").execute(
        { project, iid, comments: [comment(1)] },
        context,
      )
    );
  }
});

Deno.test("post_line_comments validates the stored draft against post_inline_review's arguments", async () => {
  const { context } = createModelTestContext({
    globalArgs,
    storedResources: {
      [key("mrDiff")]: mrDiff,
      [key("lineCommentDraft")]: {
        comments: Array.from({ length: 51 }, (_, i) => comment(i + 1)),
        headSha: "head",
      },
    },
  });
  await withFetch(noFetch, async () => {
    await assertRejects(
      () =>
        method("post_line_comments").execute(
          { project, iid, action: "comment" },
          context,
        ),
    ).then((err) => {
      // assertRejects' class check accepts any Error for zod v4's ZodError,
      // so check the class here: the draft must fail argument parsing, not
      // reach GitLab.
      assertEquals(err instanceof z.ZodError, true);
    });
  });
});

Deno.test("reply_to_discussion replies, resolves, and skips an identical repeat", async () => {
  const calls: string[] = [];
  const handler: Handler = (url, init) => {
    calls.push(`${init?.method} ${url.pathname}${url.search}`);
    return init?.method === "PUT"
      ? json({ notes: [{ resolvable: true, resolved: true }] })
      : json({ id: 9 });
  };
  const first = createModelTestContext({ globalArgs });
  await withFetch(handler, async () => {
    await method("reply_to_discussion").execute(
      { project, iid, discussionId: DID, body: "done", resolved: true },
      first.context,
    );
  });
  assertEquals(calls.length, 2);
  assertEquals(calls[1].endsWith(`/discussions/${DID}?resolved=true`), true);
  const written = first.getWrittenResources();
  assertEquals(written.at(-1)!.name, `${key("discussionReply")}-${DID}`);
  const stored = written.at(-1)!.data as Record<string, unknown>;
  assertEquals([stored.noteId, stored.resolved], [9, true]);

  // A repeat whose body differs only by line endings and trailing
  // whitespace posts nothing and leaves the record untouched.
  calls.length = 0;
  const second = createModelTestContext({
    globalArgs,
    storedResources: { [`${key("discussionReply")}-${DID}`]: stored },
  });
  await withFetch(handler, async () => {
    const result = await method("reply_to_discussion").execute(
      { project, iid, discussionId: DID, body: "done\r\n" },
      second.context,
    );
    assertEquals(result.dataHandles, []);
  });
  assertEquals(calls, []);
  assertEquals(second.getWrittenResources(), []);
});

Deno.test("reply_to_discussion records the reply before resolving, so a retry after a failed resolve does not re-post", async () => {
  const calls: string[] = [];
  const { context, getWrittenResources } = createModelTestContext({
    globalArgs,
  });
  await withFetch((url, init) => {
    calls.push(`${init?.method} ${url.pathname}`);
    return init?.method === "PUT"
      ? new Response("boom", { status: 500 })
      : json({ id: 9 });
  }, async () => {
    await assertRejects(
      () =>
        method("reply_to_discussion").execute(
          { project, iid, discussionId: DID, body: "done", resolved: true },
          context,
        ),
      Error,
      "GitLab API 500",
    );
  });
  const stored = getWrittenResources()[0];
  assertEquals(stored.name, `${key("discussionReply")}-${DID}`);
  const data = stored.data as Record<string, unknown>;
  assertEquals([data.noteId, data.resolved], [9, null]);

  calls.length = 0;
  const retry = createModelTestContext({
    globalArgs,
    storedResources: { [stored.name]: data },
  });
  await withFetch((url, init) => {
    calls.push(`${init?.method} ${url.pathname}`);
    return json({ notes: [{ resolvable: true, resolved: true }] });
  }, async () => {
    await method("reply_to_discussion").execute(
      { project, iid, discussionId: DID, body: "done", resolved: true },
      retry.context,
    );
  });
  assertEquals(calls.length, 1);
  assertEquals(calls[0].startsWith("PUT "), true);
  const retried = retry.getWrittenResources()[0].data as Record<
    string,
    unknown
  >;
  assertEquals(
    [retried.resolved, retried.postedAt],
    [true, data.postedAt],
  );
});

Deno.test("reply_to_discussion rejects a blank body", () => {
  assertEquals(
    method("reply_to_discussion").arguments.safeParse({
      project,
      iid,
      discussionId: DID,
      body: "   ",
    }).success,
    false,
  );
});

Deno.test("get_discussions follows pages and filters by note ID", async () => {
  const note = (id: number) => ({
    id,
    created_at: "t",
    body: `n${id}`,
    system: false,
    resolvable: true,
    resolved: false,
  });
  const { context, getWrittenResources } = createModelTestContext({
    globalArgs,
  });
  await withFetch(
    (url) =>
      url.searchParams.get("page") === "1"
        ? json([{ id: "a", notes: [note(1)] }], { "x-next-page": "2" })
        : json([{ id: "b", notes: [note(2)] }], { "x-next-page": "" }),
    async () => {
      await method("get_discussions").execute(
        { project, iid, noteIds: [2] },
        context,
      );
      await assertRejects(
        () =>
          method("get_discussions").execute(
            { project, iid, noteIds: [3] },
            context,
          ),
        Error,
        "note(s) 3 not found",
      );
      await method("get_discussions").execute({ project, iid }, context);
    },
  );
  const [filtered, full] = getWrittenResources();
  const filteredData = filtered.data as {
    discussions: Array<{ discussionId: string; resolved: boolean | null }>;
    noteIds: number[] | null;
  };
  assertEquals(
    filteredData.discussions.map((d) => [d.discussionId, d.resolved]),
    [["b", false]],
  );
  assertEquals(filteredData.noteIds, [2]);
  // The filtered subset does not overwrite the full snapshot.
  assertEquals(full.name, key("discussions"));
  assertEquals(filtered.name.startsWith(`${key("discussions")}-notes-`), true);
  assertEquals(
    [
      (full.data as { discussions: unknown[] }).discussions.length,
      (full.data as { noteIds: unknown }).noteIds,
    ],
    [2, null],
  );
});

Deno.test("get_discussions stops at the page cap and reports truncation", async () => {
  let requests = 0;
  const { context, getWrittenResources } = createModelTestContext({
    globalArgs,
  });
  await withFetch((url) => {
    requests++;
    const page = Number(url.searchParams.get("page"));
    return json([{ id: `d${page}`, notes: [] }], {
      "x-next-page": String(page + 1),
    });
  }, async () => {
    await method("get_discussions").execute({ project, iid }, context);
  });
  assertEquals(requests, 50);
  const data = getWrittenResources()[0].data as {
    discussions: unknown[];
    truncated: boolean;
  };
  assertEquals([data.discussions.length, data.truncated], [50, true]);
});

Deno.test("get_discussions reports truncated: false when every page was read", async () => {
  const { context, getWrittenResources } = createModelTestContext({
    globalArgs,
  });
  await withFetch(
    () => json([{ id: "a", notes: [] }], { "x-next-page": "" }),
    async () => {
      await method("get_discussions").execute({ project, iid }, context);
    },
  );
  assertEquals(
    (getWrittenResources()[0].data as { truncated: boolean }).truncated,
    false,
  );
});

Deno.test("get_discussions treats a full page without x-next-page as truncated", async () => {
  const { context, getWrittenResources } = createModelTestContext({
    globalArgs,
  });
  await withFetch(
    () =>
      json(Array.from({ length: 100 }, (_, i) => ({ id: `d${i}`, notes: [] }))),
    async () => {
      await method("get_discussions").execute({ project, iid }, context);
    },
  );
  assertEquals(
    (getWrittenResources()[0].data as { truncated: boolean }).truncated,
    true,
  );
});

Deno.test("get_discussions fails when x-next-page does not advance", async () => {
  let requests = 0;
  const { context, getWrittenResources } = createModelTestContext({
    globalArgs,
  });
  await withFetch(() => {
    requests++;
    return json([{ id: "a", notes: [] }], { "x-next-page": "1" });
  }, async () => {
    await assertRejects(
      () => method("get_discussions").execute({ project, iid }, context),
      Error,
      "is not page 2",
    );
  });
  assertEquals(requests, 1);
  assertEquals(getWrittenResources(), []);
});

Deno.test("check_draft_ready rejects the placeholder and accepts a real body", async () => {
  const run = (body: string) =>
    method("check_draft_ready").execute(
      { project, iid },
      createModelTestContext({
        globalArgs,
        storedResources: { [key("reviewDraft")]: { body } },
      }).context,
    );
  await assertRejects(() => run("Placeholder"), Error, "placeholder");
  await assertRejects(() => run("  "), Error, "empty");
  assertEquals((await run("Looks good.")).dataHandles, []);
});

Deno.test("check_draft_ready honours a custom placeholder", async () => {
  const { context } = createModelTestContext({
    globalArgs,
    storedResources: { [key("reviewDraft")]: { body: "TBD\n" } },
  });
  await assertRejects(
    () =>
      method("check_draft_ready").execute(
        { project, iid, placeholder: "TBD" },
        context,
      ),
    Error,
    "placeholder",
  );
});

Deno.test("reply_to_discussion rejects a discussionId that is not 40 hex characters", async () => {
  for (const discussionId of ["..", ".", "1-x", "d1"]) {
    assertEquals(
      method("reply_to_discussion").arguments.safeParse({
        project,
        iid,
        discussionId,
        body: "done",
      }).success,
      false,
    );
    const { context } = createModelTestContext({ globalArgs });
    await withFetch(noFetch, async () => {
      await assertRejects(
        () =>
          method("reply_to_discussion").execute(
            { project, iid, discussionId, body: "done" },
            context,
          ),
        Error,
        "40 hex characters",
      );
    });
  }
});

Deno.test("reply_to_discussion fails when resolving a thread that cannot be resolved", async () => {
  const { context, getWrittenResources } = createModelTestContext({
    globalArgs,
  });
  await withFetch(
    (_url, init) =>
      init?.method === "PUT"
        ? json({ notes: [{ resolvable: false }] })
        : json({ id: 9 }),
    async () => {
      await assertRejects(
        () =>
          method("reply_to_discussion").execute(
            { project, iid, discussionId: DID, body: "done", resolved: true },
            context,
          ),
        Error,
        "resolved=null, expected true",
      );
    },
  );
  // The reply itself is still recorded, so a retry does not re-post it.
  assertEquals(getWrittenResources().length, 1);
});

Deno.test("get_discussions fails on a non-numeric x-next-page", async () => {
  const { context } = createModelTestContext({ globalArgs });
  await withFetch(
    () => json([{ id: "a", notes: [] }], { "x-next-page": "abc" }),
    async () => {
      await assertRejects(
        () => method("get_discussions").execute({ project, iid }, context),
        Error,
        "is not page 2",
      );
    },
  );
});

Deno.test("get_discussions rejects an empty noteIds list", () => {
  assertEquals(
    method("get_discussions").arguments.safeParse({ project, iid, noteIds: [] })
      .success,
    false,
  );
});

Deno.test("check_draft_ready points to analyze when no draft exists", async () => {
  const { context } = createModelTestContext({ globalArgs });
  await assertRejects(
    () => method("check_draft_ready").execute({ project, iid }, context),
    Error,
    "run analyze first",
  );
});

Deno.test("get_discussions fails when x-next-page skips a page", async () => {
  const { context } = createModelTestContext({ globalArgs });
  await withFetch(
    () => json([{ id: "a", notes: [] }], { "x-next-page": "5" }),
    async () => {
      await assertRejects(
        () => method("get_discussions").execute({ project, iid }, context),
        Error,
        "is not page 2",
      );
    },
  );
});

Deno.test("get_discussions keeps the old side of a removed-line position", async () => {
  const { context, getWrittenResources } = createModelTestContext({
    globalArgs,
  });
  await withFetch(
    () =>
      json([{
        id: "a",
        notes: [{
          id: 1,
          created_at: "t",
          body: "b",
          system: false,
          position: {
            new_path: "src/a.ts",
            new_line: null,
            old_path: "src/a.ts",
            old_line: 7,
          },
        }],
      }], { "x-next-page": "" }),
    async () => {
      await method("get_discussions").execute({ project, iid }, context);
    },
  );
  const data = getWrittenResources()[0].data as {
    discussions: Array<{ position: Record<string, unknown> }>;
  };
  assertEquals(data.discussions[0].position, {
    newPath: "src/a.ts",
    newLine: null,
    oldPath: "src/a.ts",
    oldLine: 7,
  });
});

Deno.test("analyze_line_comments records the snapshot head in an empty draft", async () => {
  const { context, getWrittenResources } = createModelTestContext({
    globalArgs,
    storedResources: { [key("mrDiff")]: mrDiff },
  });
  await method("analyze_line_comments").execute(
    { project, iid, comments: [] },
    context,
  );
  assertEquals(
    (getWrittenResources()[0].data as { headSha: string }).headSha,
    "head",
  );
});

Deno.test("post_line_comments with an empty draft fails when the MR moved during the gate", async () => {
  const { context } = createModelTestContext({
    globalArgs,
    storedResources: {
      [key("mrDiff")]: mrDiff,
      [key("lineCommentDraft")]: { comments: [], headSha: "head" },
    },
  });
  await withFetch(() => json([{ head_commit_sha: "pushed" }]), async () => {
    await assertRejects(
      () =>
        method("post_line_comments").execute(
          { project, iid, action: "comment" },
          context,
        ),
      Error,
      "the MR head moved",
    );
  });
});

Deno.test("post_line_comments with an empty draft succeeds when the head has not moved", async () => {
  const { context } = createModelTestContext({
    globalArgs,
    storedResources: {
      [key("mrDiff")]: mrDiff,
      [key("lineCommentDraft")]: { comments: [], headSha: "head" },
    },
  });
  await withFetch(() => json([{ head_commit_sha: "head" }]), async () => {
    const result = await method("post_line_comments").execute(
      { project, iid, action: "comment" },
      context,
    );
    assertEquals(result.dataHandles, []);
  });
});

Deno.test("MR arguments reject a project of . or ..", () => {
  for (const bad of [".", ".."]) {
    assertEquals(
      method("get_discussions").arguments.safeParse({ project: bad, iid })
        .success,
      false,
    );
  }
});

Deno.test("reply_to_discussion posts a repeated body when repeat is set", async () => {
  const stored = {
    project,
    iid,
    discussionId: DID,
    noteId: 9,
    body: "Addressed.",
    resolved: null,
    postedAt: "t0",
  };
  const { context, getWrittenResources } = createModelTestContext({
    globalArgs,
    storedResources: { [`${key("discussionReply")}-${DID}`]: stored },
  });
  let posts = 0;
  await withFetch(() => {
    posts++;
    return json({ id: 11 });
  }, async () => {
    await method("reply_to_discussion").execute(
      { project, iid, discussionId: DID, body: "Addressed.", repeat: true },
      context,
    );
  });
  assertEquals(posts, 1);
  assertEquals(
    (getWrittenResources()[0].data as { noteId: number }).noteId,
    11,
  );
});

Deno.test("post_line_comments with an empty draft fails when get_mr_diff re-ran at another head", async () => {
  const { context } = createModelTestContext({
    globalArgs,
    storedResources: {
      [key("mrDiff")]: {
        ...mrDiff,
        diffRefs: { ...mrDiff.diffRefs, headSha: "other" },
      },
      [key("lineCommentDraft")]: { comments: [], headSha: "head" },
    },
  });
  await withFetch(() => json([{ head_commit_sha: "head" }]), async () => {
    await assertRejects(
      () =>
        method("post_line_comments").execute(
          { project, iid, action: "comment" },
          context,
        ),
      Error,
      "the MR head moved",
    );
  });
});

Deno.test("post_line_comments with an empty draft names a missing snapshot", async () => {
  const { context } = createModelTestContext({
    globalArgs,
    storedResources: {
      [key("lineCommentDraft")]: { comments: [], headSha: "head" },
    },
  });
  await withFetch(() => json([{ head_commit_sha: "head" }]), async () => {
    await assertRejects(
      () =>
        method("post_line_comments").execute(
          { project, iid, action: "comment" },
          context,
        ),
      Error,
      "may have expired",
    );
  });
});

Deno.test("get_discussions marks a thread resolved only when every resolvable note is", async () => {
  const note = (id: number, resolved: boolean) => ({
    id,
    created_at: "t",
    body: "b",
    system: false,
    resolvable: true,
    resolved,
  });
  const { context, getWrittenResources } = createModelTestContext({
    globalArgs,
  });
  await withFetch(
    () =>
      json([
        { id: "mixed", notes: [note(1, true), note(2, false)] },
        { id: "done", notes: [note(3, true), note(4, true)] },
      ], { "x-next-page": "" }),
    async () => {
      await method("get_discussions").execute({ project, iid }, context);
    },
  );
  const data = getWrittenResources()[0].data as {
    discussions: Array<{ discussionId: string; resolved: boolean | null }>;
  };
  assertEquals(
    data.discussions.map((d) => [d.discussionId, d.resolved]),
    [["mixed", false], ["done", true]],
  );
});

Deno.test("get_discussions caps noteIds at 1000", () => {
  assertEquals(
    method("get_discussions").arguments.safeParse({
      project,
      iid,
      noteIds: Array.from({ length: 1001 }, (_, i) => i + 1),
    }).success,
    false,
  );
});

Deno.test("edit_line_comments rejects an expectedHeadSha the snapshot has moved past", async () => {
  const { context, getWrittenResources } = createModelTestContext({
    globalArgs,
    storedResources: { [key("mrDiff")]: mrDiff },
  });
  for (const comments of [[comment(1)], []]) {
    await assertRejects(
      () =>
        method("edit_line_comments").execute(
          { project, iid, comments, expectedHeadSha: "older" },
          context,
        ),
      Error,
      "is not the mrDiff snapshot's head",
    );
  }
  await method("edit_line_comments").execute(
    { project, iid, comments: [comment(1)], expectedHeadSha: "head" },
    context,
  );
  assertEquals(getWrittenResources().length, 1);
});

Deno.test("reply_to_discussion fails when GitLab leaves a resolvable note unresolved", async () => {
  const { context } = createModelTestContext({ globalArgs });
  await withFetch(
    (_url, init) =>
      init?.method === "PUT"
        ? json({
          notes: [
            { resolvable: true, resolved: true },
            { resolvable: true, resolved: false },
          ],
        })
        : json({ id: 9 }),
    async () => {
      await assertRejects(
        () =>
          method("reply_to_discussion").execute(
            { project, iid, discussionId: DID, body: "done", resolved: true },
            context,
          ),
        Error,
        "resolved=false, expected true",
      );
    },
  );
});

Deno.test("post_line_comments with an empty draft names a non-array versions response", async () => {
  const { context } = createModelTestContext({
    globalArgs,
    storedResources: {
      [key("mrDiff")]: mrDiff,
      [key("lineCommentDraft")]: { comments: [], headSha: "head" },
    },
  });
  await withFetch(() => json({}), async () => {
    await assertRejects(
      () =>
        method("post_line_comments").execute(
          { project, iid, action: "comment" },
          context,
        ),
      Error,
      "expected an array of MR diff versions",
    );
  });
});

Deno.test("edit_line_comments rejects an expectedHeadSha when the snapshot records no head", async () => {
  for (
    const storedResources of <Array<Record<string, Record<string, unknown>>>> [
      {},
      {
        [key("mrDiff")]: { ...mrDiff, diffRefs: null },
      },
    ]
  ) {
    const { context } = createModelTestContext({ globalArgs, storedResources });
    await assertRejects(
      () =>
        method("edit_line_comments").execute(
          { project, iid, comments: [], expectedHeadSha: "x" },
          context,
        ),
      Error,
      "(none)",
    );
  }
});

Deno.test("edit_line_comments without expectedHeadSha will not rebind a draft to a newer snapshot head", async () => {
  const { context, getWrittenResources } = createModelTestContext({
    globalArgs,
    storedResources: {
      [key("mrDiff")]: mrDiff,
      [key("lineCommentDraft")]: { comments: [], headSha: "older" },
    },
  });
  for (const comments of [[comment(1)], []]) {
    await assertRejects(
      () =>
        method("edit_line_comments").execute(
          { project, iid, comments },
          context,
        ),
      Error,
      "pass its head as expectedHeadSha",
    );
  }
  // analyze_line_comments starts a fresh draft at the current head while the
  // stale draft is still stored.
  await method("analyze_line_comments").execute(
    { project, iid, comments: [] },
    context,
  );
  assertEquals(
    getWrittenResources().map((r) => (r.data as { headSha: string }).headSha),
    ["head"],
  );
  // The documented recovery from a stale draft: name the new head.
  const rebind = createModelTestContext({
    globalArgs,
    storedResources: {
      [key("mrDiff")]: mrDiff,
      [key("lineCommentDraft")]: { comments: [], headSha: "older" },
    },
  });
  await method("edit_line_comments").execute(
    { project, iid, comments: [comment(1)], expectedHeadSha: "head" },
    rebind.context,
  );
  assertEquals(
    (rebind.getWrittenResources()[0].data as { headSha: string }).headSha,
    "head",
  );
});
