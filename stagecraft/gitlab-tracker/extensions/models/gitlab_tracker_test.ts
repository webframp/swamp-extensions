// GitLab tracker for stagecraft - tests, against a fake GitLab (no network)
// through the real @webframp/gitlab methods.
// SPDX-License-Identifier: Apache-2.0
// deno-lint-ignore-file no-explicit-any

import {
  assert,
  assertEquals,
  assertMatch,
  assertStringIncludes,
} from "jsr:@std/assert@1.0.19";
import { createModelTestContext } from "@swamp-club/swamp-testing";
import {
  configOf,
  Failure,
  kindOfMessage,
  missingAssignees,
  model,
  refOf,
  statusOf,
  withoutQuickActions,
} from "./gitlab_tracker.ts";
import {
  FakeGitLab,
  type FakeOptions,
  fakeRunModel,
  HOST,
  install,
  PROJECT,
  type RunModelCall,
  TOKEN,
} from "./_testing/fake_gitlab.ts";

const STATUSES = [
  { name: "open", label: "status::open", state: "opened" },
  { name: "in_progress", label: "status::in_progress", state: "opened" },
  { name: "closed", label: "status::closed", state: "closed" },
  { name: "shipped", label: "status::shipped", state: "closed" },
];

const GLOBALS = {
  host: HOST,
  project: PROJECT,
  token: TOKEN,
  gitlab: "stagecraft-gitlab",
  statuses: STATUSES,
  types: { delta: "type::delta", tool: "type::tool" },
};

interface Harness {
  fake: FakeGitLab;
  calls: RunModelCall[];
  ctx: any;
  answers: () => Record<string, unknown>[];
  logs: () => string[];
  /** Run operate and return the answer it wrote (or the prior one). */
  operate: (
    operation: string,
    request: Record<string, unknown> | string,
    answer?: string,
    run?: string,
  ) => Promise<any>;
  restore: () => void;
  warnings: () => string[];
}

let answerCount = 0;

function harness(
  options: FakeOptions & { globals?: Record<string, unknown> } = {},
): Harness {
  const fake = new FakeGitLab(options);
  const restore = install(fake);
  const calls: RunModelCall[] = [];
  const test = createModelTestContext({
    globalArgs: { ...GLOBALS, ...(options.globals ?? {}) },
    definition: { name: "gitlab-tickets" },
  });
  const ctx = { ...test.context, runModel: fakeRunModel(calls) };
  return {
    fake,
    calls,
    ctx,
    answers: () =>
      test.getWrittenResources()
        .filter((r) => r.specName === "answer")
        .map((r) => r.data as Record<string, unknown>),
    logs: () =>
      test.getLogs().map((l) => `${l.message} ${JSON.stringify(l.args)}`),
    warnings: () =>
      test.getLogsByLevel("warning").map((l) =>
        `${l.message} ${JSON.stringify(l.args)}`
      ),
    operate: async (operation, request, answer, run = "run-1") => {
      const name = answer ?? `answer-${++answerCount}`;
      await model.methods.operate.execute(
        { operation: operation as any, request, answer: name, run },
        ctx,
      );
      return await ctx.readResource(name);
    },
    restore,
  };
}

/** Run a test body against a fresh fake GitLab. */
function withHarness(
  options: FakeOptions & { globals?: Record<string, unknown> },
  body: (h: Harness) => Promise<void>,
): () => Promise<void> {
  return async () => {
    const h = harness(options);
    try {
      await body(h);
    } finally {
      h.restore();
    }
  };
}

async function created(h: Harness, title = "A request"): Promise<any> {
  const answer = await h.operate("create", {
    title,
    body: "Why",
    type: "delta",
  });
  assertEquals(answer.ok, true, JSON.stringify(answer));
  return answer.result;
}

function ok(answer: any): any {
  assertEquals(answer.ok, true, JSON.stringify(answer));
  return answer.result;
}

function failed(answer: any, kind: string): string {
  assertEquals(answer.ok, false, JSON.stringify(answer));
  assertEquals(answer.kind, kind, answer.detail);
  return answer.detail;
}

/** GitLab writes the fake saw (not reads). */
function writes(fake: FakeGitLab): string[] {
  return fake.requests.filter((r) =>
    /^(PUT|POST|DELETE) /.test(r) ||
    /^GRAPHQL (createIssue|createNote|setIssueAssignees)$/.test(r)
  );
}

async function relationsOf(h: Harness, id: string): Promise<string[]> {
  const ticket = ok(await h.operate("fetch_issue", { issue: id }));
  return ticket.relations.map((r: any) => `${r.direction} ${r.type} ${r.issue}`)
    .sort();
}

// =============================================================================
// Model shape and configuration
// =============================================================================

Deno.test("model exports its type, version and methods", () => {
  assertEquals(model.type, "@webframp/stagecraft/gitlab-tracker");
  assertMatch(model.version, /^\d{4}\.\d{2}\.\d{2}\.\d+$/);
  assertEquals(Object.keys(model.methods).sort(), ["describe", "operate"]);
  assertEquals(Object.keys(model.resources).sort(), [
    "answer",
    "description",
    "link",
    "pendingLink",
  ]);
});

Deno.test("the token global argument is marked sensitive", () => {
  const token = model.globalArguments.shape.token as any;
  assertEquals(token.meta()?.sensitive, true);
});

Deno.test(
  "describe records the gitlab tracker, contract 1, assign and the assignee",
  withHarness({ globals: { assignee: "ada" } }, async (h) => {
    await model.methods.describe.execute({}, h.ctx);
    assertEquals(await h.ctx.readResource("description"), {
      tracker: "gitlab",
      contract: 1,
      origin: "snapshot",
      capabilities: { history: false, assign: true, pullRequests: false },
      closesDuplicates: false,
      assignee: "ada",
    });
    assertEquals(h.calls.length, 0);
  }),
);

Deno.test(
  "describe leaves the assignee out when none is set",
  withHarness({}, async (h) => {
    await model.methods.describe.execute({}, h.ctx);
    const description = await h.ctx.readResource("description");
    assertEquals("assignee" in description, false);
  }),
);

Deno.test("configOf accepts statuses and types as JSON strings", () => {
  const config = configOf({
    ...GLOBALS,
    statuses: JSON.stringify(STATUSES),
    types: '{"delta":"type::delta"}',
  });
  assertEquals(config.statuses.length, 4);
  assertEquals(config.types, { delta: "type::delta" });
});

Deno.test("configOf refuses missing and inconsistent arguments as invalid", () => {
  const refused = (args: Record<string, unknown>, text: string) => {
    try {
      configOf(args);
    } catch (error) {
      assert(error instanceof Failure);
      assertEquals(error.kind, "invalid");
      assertStringIncludes(error.detail, text);
      return;
    }
    throw new Error("expected a refusal");
  };
  const { gitlab: _g, ...noGitlab } = GLOBALS;
  refused(noGitlab, "gitlab");
  refused({ ...GLOBALS, statuses: "not json" }, "statuses");
  refused({ ...GLOBALS, statuses: [] }, "statuses");
  refused(
    {
      ...GLOBALS,
      statuses: [STATUSES[0], { ...STATUSES[1], label: STATUSES[0].label }],
    },
    "its own label",
  );
  refused(
    { ...GLOBALS, statuses: [{ name: "x", label: "y", state: "done" }] },
    "statuses",
  );
});

Deno.test("refOf reads stable ids, display ids and bare iids", () => {
  assertEquals(refOf("issue-42", PROJECT), { id: 42 });
  assertEquals(refOf("gid://gitlab/Issue/42", PROJECT), { id: 42 });
  assertEquals(refOf("group/sub/proj#7", PROJECT), {
    project: "group/sub/proj",
    iid: 7,
  });
  // A short reference names a project in the tracker project's namespace.
  assertEquals(refOf("proj#7", PROJECT), { project: "adoption/proj", iid: 7 });
  assertEquals(refOf("proj#7", "toplevel"), { project: "proj", iid: 7 });
  assertEquals(refOf("#7", PROJECT), { project: PROJECT, iid: 7 });
  assertEquals(refOf("7", PROJECT), { project: PROJECT, iid: 7 });
  assertEquals(refOf("ABC-12", PROJECT), null);
  assertEquals(refOf("issue-", PROJECT), null);
  // 0 and ids beyond 2^53 name no issue.
  for (
    const bad of [
      "issue-0",
      "issue-99999999999999999999",
      "gid://gitlab/Issue/0",
      `${PROJECT}#0`,
      "#0",
      "0",
      `${PROJECT}#99999999999999999999`,
    ]
  ) {
    assertEquals(refOf(bad, PROJECT), null, bad);
  }
});

Deno.test("statusOf prefers a labeled status in the issue's state", () => {
  const statuses = configOf(GLOBALS).statuses;
  assertEquals(statusOf(["status::in_progress"], "opened", statuses), {
    id: "status::in_progress",
    name: "in_progress",
  });
  // Closed by hand in GitLab, still labeled in progress: the first closed status.
  assertEquals(
    statusOf(["status::in_progress"], "closed", statuses).name,
    "closed",
  );
  // Never labeled: the first status of its state.
  assertEquals(statusOf([], "opened", statuses).name, "open");
});

Deno.test("kindOfMessage reads @webframp/gitlab errors as failure kinds", () => {
  assertEquals(
    kindOfMessage("GraphQL request failed: 401 Unauthorized"),
    "auth",
  );
  assertEquals(kindOfMessage("GitLab PUT a/b/issues/1: 403 {}"), "auth");
  assertEquals(
    kindOfMessage("GitLab GET a/b/issues/1/links: 404 {}"),
    "not_found",
  );
  assertEquals(
    kindOfMessage("GitLab POST a/b/issues/1/links: 429 slow"),
    "rate_limited",
  );
  assertEquals(
    kindOfMessage("GraphQL request failed: 502 bad gateway"),
    "upstream",
  );
  // A request GitLab refuses as it stands is a per-ticket refusal.
  for (const status of [400, 409, 422]) {
    assertEquals(
      kindOfMessage(`GitLab POST a/b/issues/1/links: ${status} refused`),
      "invalid",
    );
  }
  assertEquals(
    kindOfMessage(
      "GitLab POST https://h/api/v4/projects/a%2Fb/issues/1/links: no response within 120s",
    ),
    "upstream",
  );
  assertEquals(kindOfMessage("Issue #4 not found in a/b"), "not_found");
  assertEquals(
    kindOfMessage("Issue #4 not found in a/b, or the token cannot read it"),
    "not_found",
  );
  assertEquals(
    kindOfMessage("Project a/b not found, or the token cannot read it"),
    "not_found",
  );
  assertEquals(
    kindOfMessage(
      "GitLab GET a/b/issues/1/links: linked issue 123 has no link id",
    ),
    "upstream",
  );
  assertEquals(kindOfMessage("Issue with global ID 9 not found"), "not_found");
  assertEquals(
    kindOfMessage(
      "set_issue_assignees: issueSetAssignees returned null (permission denied or issue not found)",
    ),
    "auth",
  );
  assertEquals(
    kindOfMessage(
      "set_issue_assignees: GitLab did not assign bob (unknown user)",
    ),
    "invalid",
  );
  assertEquals(kindOfMessage("createIssue failed: boom"), "invalid");
  assertEquals(
    kindOfMessage("createNote failed: Commands only Closed this issue."),
    "invalid",
  );
});

// =============================================================================
// fetch_issue
// =============================================================================

Deno.test(
  "fetch_issue finds a ticket by stable id and every display form",
  withHarness({}, async (h) => {
    const issue = h.fake.addIssue({
      title: "Adopt a tool",
      description: "Body",
      labels: ["type::delta", "status::in_progress"],
      assignees: ["ada"],
    });
    const forms = [
      `issue-${issue.id}`,
      `gid://gitlab/Issue/${issue.id}`,
      `${PROJECT}#${issue.iid}`,
      `#${issue.iid}`,
      `${issue.iid}`,
    ];
    for (const form of forms) {
      const ticket = ok(await h.operate("fetch_issue", { issue: form }));
      assertEquals(ticket.id, `issue-${issue.id}`, form);
      assertEquals(ticket.display, `${PROJECT}#${issue.iid}`, form);
    }
    const ticket = ok(await h.operate("fetch_issue", { issue: forms[0] }));
    assertEquals(ticket.title, "Adopt a tool");
    assertEquals(ticket.description, "Body");
    assertEquals(ticket.status, {
      id: "status::in_progress",
      name: "in_progress",
    });
    assertEquals(ticket.labels, ["type::delta", "status::in_progress"]);
    assertEquals(ticket.assignees, ["ada"]);
    assertEquals(
      ticket.url,
      `https://${HOST}/${PROJECT}/-/issues/${issue.iid}`,
    );
    assertEquals(ticket.relations, []);
    assertEquals(ticket.activity, []);
    assert(!isNaN(Date.parse(ticket.createdAt)));
    assert(!isNaN(Date.parse(ticket.updatedAt)));
  }),
);

Deno.test(
  "fetch_issue reads comments oldest first, by note id, without system notes",
  withHarness({}, async (h) => {
    const issue = h.fake.addIssue({ labels: ["status::open"] });
    const one = ok(
      await h.operate("comment", { issue: `issue-${issue.id}`, body: "first" }),
    );
    await h.operate("set_status", {
      issue: `issue-${issue.id}`,
      status: "in_progress",
    });
    const two = ok(
      await h.operate("comment", {
        issue: `issue-${issue.id}`,
        body: "second",
      }),
    );
    assert(
      h.fake.notes.some((n) => n.system),
      "the status move made a system note",
    );
    const ticket = ok(
      await h.operate("fetch_issue", { issue: `issue-${issue.id}` }),
    );
    assertEquals(
      ticket.activity.map((a: any) => [a.kind, a.id, a.body, a.author]),
      [
        ["comment", one.id, "first", "ada"],
        ["comment", two.id, "second", "ada"],
      ],
    );
    assertEquals(one.url, `${ticket.url}#note_${one.id}`);
  }),
);

Deno.test(
  "fetch_issue reads every page of a long discussion",
  withHarness({}, async (h) => {
    const issue = h.fake.addIssue();
    for (let i = 0; i < 230; i++) {
      h.fake.notes.push({
        id: 50_000 + i,
        issue: issue.id,
        body: `n${i}`,
        system: false,
        author: "grace",
        createdAt: new Date(Date.parse("2026-09-01T00:00:00Z") + i * 1000)
          .toISOString(),
      });
    }
    const ticket = ok(
      await h.operate("fetch_issue", { issue: `issue-${issue.id}` }),
    );
    assertEquals(ticket.activity.length, 230);
    assertEquals(ticket.activity.at(-1).body, "n229");
  }),
);

Deno.test(
  "fetch_issue of no ticket is not_found, for any form",
  withHarness({}, async (h) => {
    for (const ref of ["issue-999999", `${PROJECT}#77`, "#77", "not an id"]) {
      failed(await h.operate("fetch_issue", { issue: ref }), "not_found");
    }
  }),
);

// =============================================================================
// create
// =============================================================================

Deno.test(
  "create files an issue labeled with its type and the first opened status",
  withHarness({}, async (h) => {
    const ticket = await created(h, "Adopt Claude Code");
    const issue = h.fake.issues.get(parseInt(ticket.id.slice(6), 10))!;
    assertEquals(issue.project, PROJECT);
    assertEquals(issue.title, "Adopt Claude Code");
    assertEquals(issue.description, "Why");
    assertEquals(issue.labels, ["type::delta", "status::open"]);
    assertEquals(ticket.status, { id: "status::open", name: "open" });
    assertEquals(ticket.display, `${PROJECT}#${issue.iid}`);
    const read = ok(await h.operate("fetch_issue", { issue: ticket.display }));
    assertEquals(read.id, ticket.id);
    assertEquals(read.description, "Why");
  }),
);

Deno.test(
  "create of an unknown type is invalid, names the types, and files nothing",
  withHarness({}, async (h) => {
    const detail = failed(
      await h.operate("create", { title: "x", body: "", type: "bug" }),
      "invalid",
    );
    assertStringIncludes(detail, "delta, tool");
    assertEquals(h.fake.issues.size, 0);
    assertEquals(h.calls.length, 0);
  }),
);

Deno.test(
  "create that succeeded is never made again under the same answer",
  withHarness({}, async (h) => {
    const first = await h.operate("create", {
      title: "Once",
      body: "",
      type: "tool",
    }, "answer-create-1");
    const callsAfterFirst = h.calls.length;
    const again = await h.operate(
      "create",
      { title: "Once", body: "", type: "tool" },
      "answer-create-1",
      "run-2",
    );
    assertEquals(again, first);
    assertEquals(h.calls.length, callsAfterFirst);
    assertEquals(h.fake.issues.size, 1);
  }),
);

Deno.test(
  "a failed answer is made again, and the new answer carries the new run",
  withHarness({}, async (h) => {
    h.fake.failNext.push({ status: 503 });
    const first = await h.operate(
      "create",
      { title: "Retry", body: "", type: "tool" },
      "answer-retry",
      "run-1",
    );
    failed(first, "upstream");
    assertEquals(first.run, "run-1");
    const second = await h.operate(
      "create",
      { title: "Retry", body: "", type: "tool" },
      "answer-retry",
      "run-2",
    );
    ok(second);
    assertEquals(second.run, "run-2");
    assertEquals(h.fake.issues.size, 1);
  }),
);

// =============================================================================
// comment
// =============================================================================

Deno.test(
  "comment posts a note and returns its id and url",
  withHarness({}, async (h) => {
    const ticket = await created(h);
    const result = ok(
      await h.operate("comment", { issue: ticket.id, body: "**Finding:** ok" }),
    );
    const note = h.fake.notes.find((n) => String(n.id) === result.id)!;
    assertEquals(note.body, "**Finding:** ok");
    assertEquals(note.system, false);
  }),
);

Deno.test(
  "comment on no ticket is not_found and writes nothing",
  withHarness({}, async (h) => {
    failed(
      await h.operate("comment", { issue: "issue-424242", body: "x" }),
      "not_found",
    );
    assertEquals(writes(h.fake), []);
  }),
);

// =============================================================================
// set_status
// =============================================================================

Deno.test(
  "set_status swaps the status label, closes and reopens the issue",
  withHarness({}, async (h) => {
    const ticket = await created(h);
    const id = parseInt(ticket.id.slice(6), 10);
    const moved = ok(
      await h.operate("set_status", {
        issue: ticket.id,
        status: "in_progress",
      }),
    );
    assertEquals(moved, {
      changed: true,
      status: { id: "status::in_progress", name: "in_progress" },
    });
    assertEquals(h.fake.issues.get(id)!.labels, [
      "type::delta",
      "status::in_progress",
    ]);
    ok(await h.operate("set_status", { issue: ticket.id, status: "shipped" }));
    assertEquals(h.fake.issues.get(id)!.state, "closed");
    assertEquals(h.fake.issues.get(id)!.labels, [
      "type::delta",
      "status::shipped",
    ]);
    const read = ok(await h.operate("fetch_issue", { issue: ticket.id }));
    assertEquals(read.status.name, "shipped");
    ok(await h.operate("set_status", { issue: ticket.id, status: "open" }));
    assertEquals(h.fake.issues.get(id)!.state, "opened");
  }),
);

Deno.test(
  "set_status to the status a ticket has reports changed false and writes nothing",
  withHarness({}, async (h) => {
    const ticket = await created(h);
    ok(
      await h.operate("set_status", {
        issue: ticket.id,
        status: "in_progress",
      }),
    );
    const before = writes(h.fake).length;
    const again = ok(
      await h.operate("set_status", {
        issue: ticket.id,
        status: "in_progress",
      }),
    );
    assertEquals(again, {
      changed: false,
      status: { id: "status::in_progress", name: "in_progress" },
    });
    assertEquals(writes(h.fake).length, before);
    // A new ticket is already open.
    const fresh = await created(h, "fresh");
    const before2 = writes(h.fake).length;
    assertEquals(
      ok(await h.operate("set_status", { issue: fresh.id, status: "open" }))
        .changed,
      false,
    );
    assertEquals(writes(h.fake).length, before2);
  }),
);

Deno.test(
  "set_status of an unknown status is invalid and names the statuses",
  withHarness({}, async (h) => {
    const ticket = await created(h);
    const before = h.calls.length;
    const detail = failed(
      await h.operate("set_status", { issue: ticket.id, status: "Done" }),
      "invalid",
    );
    assertStringIncludes(detail, "open, in_progress, closed, shipped");
    assertEquals(h.calls.length, before);
  }),
);

Deno.test(
  "an issue closed by hand reads as the first closed status, and moving it there labels it",
  withHarness({}, async (h) => {
    const issue = h.fake.addIssue({
      labels: ["status::in_progress"],
      state: "closed",
    });
    const read = ok(
      await h.operate("fetch_issue", { issue: `issue-${issue.id}` }),
    );
    assertEquals(read.status.name, "closed");
    const moved = ok(
      await h.operate("set_status", {
        issue: `issue-${issue.id}`,
        status: "closed",
      }),
    );
    assertEquals(moved.changed, true);
    assertEquals(issue.labels, ["status::closed"]);
  }),
);

// =============================================================================
// Failure kinds and credentials
// =============================================================================

Deno.test(
  "a refused credential is auth",
  withHarness(
    { globals: { token: "glpat-wrong-wrong-wrong-wrong" } },
    async (h) => {
      const issue = h.fake.addIssue();
      const detail = failed(
        await h.operate("comment", { issue: `issue-${issue.id}`, body: "x" }),
        "auth",
      );
      assert(!detail.includes("glpat-wrong"), detail);
    },
  ),
);

Deno.test(
  "GitLab asking to slow down is rate_limited",
  withHarness({}, async (h) => {
    const issue = h.fake.addIssue();
    h.fake.failNext.push({ status: 429 });
    failed(
      await h.operate("fetch_issue", { issue: `issue-${issue.id}` }),
      "rate_limited",
    );
    h.fake.failNext.push({ status: 429, match: /links/ });
    failed(
      await h.operate("fetch_issue", { issue: `issue-${issue.id}` }),
      "rate_limited",
    );
  }),
);

Deno.test(
  "any other GitLab failure is upstream",
  withHarness({}, async (h) => {
    const issue = h.fake.addIssue();
    h.fake.failNext.push({ status: 500, match: /^PUT/ });
    failed(
      await h.operate("set_status", {
        issue: `issue-${issue.id}`,
        status: "closed",
      }),
      "upstream",
    );
  }),
);

Deno.test(
  "a request that does not parse is invalid",
  withHarness({}, async (h) => {
    failed(await h.operate("comment", "{not json"), "invalid");
    failed(await h.operate("comment", "[1,2]"), "invalid");
    failed(await h.operate("comment", { issue: "issue-1" }), "invalid");
    failed(
      await h.operate("relate", {
        issue: "issue-1",
        type: "child_of",
        to: "issue-2",
      }),
      "invalid",
    );
    assertEquals(h.calls.length, 0);
  }),
);

Deno.test(
  "a request given as a JSON string is made",
  withHarness({}, async (h) => {
    const issue = h.fake.addIssue();
    ok(
      await h.operate(
        "fetch_issue",
        JSON.stringify({ issue: `#${issue.iid}` }),
      ),
    );
  }),
);

Deno.test(
  "operations the tracker does not offer are invalid",
  withHarness({}, async (h) => {
    for (const operation of ["post_entry", "set_type", "link_pr"]) {
      const detail = failed(
        await h.operate(operation, { issue: "issue-1" }),
        "invalid",
      );
      assertStringIncludes(detail, operation);
    }
  }),
);

Deno.test(
  "a missing @webframp/gitlab instance is invalid and says how to make one",
  withHarness({ globals: { gitlab: "nope" } }, async (h) => {
    const detail = failed(
      await h.operate("fetch_issue", { issue: "#1" }),
      "invalid",
    );
    assertStringIncludes(detail, "swamp model create @webframp/gitlab nope");
  }),
);

Deno.test(
  "without runModel (a remote worker) every operation is upstream",
  withHarness({}, async (h) => {
    const { runModel: _r, ...noRun } = h.ctx;
    const name = "answer-no-runmodel";
    await model.methods.operate.execute(
      { operation: "fetch_issue", request: { issue: "#1" }, answer: name },
      noRun,
    );
    failed(await h.ctx.readResource(name), "upstream");
  }),
);

Deno.test(
  "the credential reaches GitLab only as the PRIVATE-TOKEN header, never an answer or a log",
  withHarness({}, async (h) => {
    const ticket = await created(h);
    await h.operate("comment", { issue: ticket.id, body: "x" });
    await h.operate("fetch_issue", { issue: "issue-1" });
    h.fake.failNext.push({ status: 500 });
    await h.operate("fetch_issue", { issue: ticket.id });
    assert(h.fake.tokens.every((t) => t === TOKEN));
    for (const answer of h.answers()) {
      assert(!JSON.stringify(answer).includes(TOKEN), JSON.stringify(answer));
    }
    for (const line of h.logs()) assert(!line.includes(TOKEN), line);
    // Only runModel's arguments carry it, which swamp registers as a secret.
    assert(h.calls.every((c) => c.arguments.token === TOKEN));
  }),
);

// =============================================================================
// Relations
// =============================================================================

async function four(h: Harness) {
  return [
    await created(h, "A"),
    await created(h, "B"),
    await created(h, "C"),
    await created(h, "D"),
  ];
}

Deno.test(
  "relate and unrelate each kind: read on both ends, repeats write nothing",
  withHarness({}, async (h) => {
    const [a, b] = await four(h);
    for (
      const type of ["parent_of", "blocked_by", "related_to", "duplicate_of"]
    ) {
      assertEquals(
        ok(await h.operate("relate", { issue: a.id, type, to: b.id })),
        { changed: true },
        type,
      );
      const before = writes(h.fake).length;
      assertEquals(
        ok(await h.operate("relate", { issue: a.id, type, to: b.id })),
        { changed: false },
        type,
      );
      assertEquals(writes(h.fake).length, before, type);
      assertEquals(
        await relationsOf(h, a.id),
        [`outgoing ${type} ${b.id}`],
        type,
      );
      assertEquals(
        await relationsOf(h, b.id),
        [`incoming ${type} ${a.id}`],
        type,
      );
      assertEquals(h.fake.links.length, 1, type);
      assertEquals(
        ok(await h.operate("unrelate", { issue: a.id, type, to: b.id })),
        { changed: true },
        type,
      );
      assertEquals(
        ok(await h.operate("unrelate", { issue: a.id, type, to: b.id })),
        { changed: false },
        type,
      );
      assertEquals(await relationsOf(h, a.id), [], type);
      assertEquals(await relationsOf(h, b.id), [], type);
      assertEquals(h.fake.links.length, 0, type);
    }
  }),
);

Deno.test(
  "blocked_by is a GitLab blocking link; the others are relates_to links",
  withHarness({}, async (h) => {
    const [a, b, c] = await four(h);
    ok(
      await h.operate("relate", { issue: a.id, type: "blocked_by", to: b.id }),
    );
    ok(await h.operate("relate", { issue: a.id, type: "parent_of", to: c.id }));
    const ida = parseInt(a.id.slice(6), 10);
    const idb = parseInt(b.id.slice(6), 10);
    // b blocks a, as GitLab stores "a is blocked by b".
    assert(
      h.fake.links.some((l) =>
        l.type === "blocks" && l.source === idb && l.target === ida
      ),
    );
    assert(h.fake.links.some((l) => l.type === "relates_to"));
    const ticket = ok(await h.operate("fetch_issue", { issue: a.id }));
    const blocked = ticket.relations.find((r: any) => r.type === "blocked_by");
    assertEquals(blocked.display, b.display);
  }),
);

Deno.test(
  "two relations between the same pair share one link, and removing one keeps the other",
  withHarness({}, async (h) => {
    const [a, b] = await four(h);
    ok(
      await h.operate("relate", { issue: a.id, type: "related_to", to: b.id }),
    );
    ok(await h.operate("relate", { issue: a.id, type: "parent_of", to: b.id }));
    assertEquals(h.fake.links.length, 1);
    assertEquals(await relationsOf(h, a.id), [
      `outgoing parent_of ${b.id}`,
      `outgoing related_to ${b.id}`,
    ]);
    ok(
      await h.operate("unrelate", {
        issue: a.id,
        type: "related_to",
        to: b.id,
      }),
    );
    assertEquals(await relationsOf(h, b.id), [`incoming parent_of ${a.id}`]);
    assertEquals(h.fake.links.length, 1);
  }),
);

Deno.test(
  "a relation added to a linked pair keeps its GitLab link and never remakes it",
  withHarness({}, async (h) => {
    const [a, b] = await four(h);
    ok(await h.operate("relate", { issue: a.id, type: "parent_of", to: b.id }));
    const linkId = h.fake.links[0].id;
    ok(
      await h.operate("relate", { issue: a.id, type: "blocked_by", to: b.id }),
    );
    // The relates_to link stays; the record carries blocked_by.
    assertEquals(h.fake.links.map((l) => [l.id, l.type]), [
      [linkId, "relates_to"],
    ]);
    assertEquals(
      h.fake.requests.filter((r) => r.startsWith("DELETE")).length,
      0,
    );
    assertEquals(await relationsOf(h, a.id), [
      `outgoing blocked_by ${b.id}`,
      `outgoing parent_of ${b.id}`,
    ]);
    ok(
      await h.operate("unrelate", {
        issue: a.id,
        type: "blocked_by",
        to: b.id,
      }),
    );
    assertEquals(h.fake.links.map((l) => l.id), [linkId]);
    assertEquals(await relationsOf(h, b.id), [`incoming parent_of ${a.id}`]);
  }),
);

Deno.test(
  "a GitLab without blocking links keeps blocked_by on a relates_to link and does not remake it",
  withHarness({ noBlocking: true }, async (h) => {
    const [a, b, c] = await four(h);
    ok(
      await h.operate("relate", { issue: a.id, type: "blocked_by", to: b.id }),
    );
    assertEquals(h.fake.links.map((l) => l.type), ["relates_to"]);
    assertEquals(await relationsOf(h, b.id), [`incoming blocked_by ${a.id}`]);
    const linkId = h.fake.links[0].id;
    ok(
      await h.operate("relate", { issue: a.id, type: "related_to", to: b.id }),
    );
    assertEquals(h.fake.links.map((l) => l.id), [linkId]);
    ok(
      await h.operate("relate", { issue: c.id, type: "blocked_by", to: a.id }),
    );
    assertEquals(await relationsOf(h, a.id), [
      `incoming blocked_by ${c.id}`,
      `outgoing blocked_by ${b.id}`,
      `outgoing related_to ${b.id}`,
    ]);
  }),
);

Deno.test(
  "links people make in GitLab read as relations from both ends",
  withHarness({}, async (h) => {
    const low = h.fake.addIssue({ id: 10 });
    const high = h.fake.addIssue({ id: 20 });
    const blocker = h.fake.addIssue({ id: 30 });
    h.fake.links.push({
      id: 1,
      source: high.id,
      target: low.id,
      type: "relates_to",
    });
    h.fake.links.push({
      id: 2,
      source: blocker.id,
      target: low.id,
      type: "blocks",
    });
    assertEquals(await relationsOf(h, "issue-10"), [
      "outgoing blocked_by issue-30",
      "outgoing related_to issue-20",
    ]);
    assertEquals(await relationsOf(h, "issue-20"), [
      "incoming related_to issue-10",
    ]);
    assertEquals(await relationsOf(h, "issue-30"), [
      "incoming blocked_by issue-10",
    ]);
    // The tracker unrelates a person's link like its own.
    assertEquals(
      ok(
        await h.operate("unrelate", {
          issue: "issue-10",
          type: "related_to",
          to: "issue-20",
        }),
      ),
      { changed: true },
    );
    assertEquals(h.fake.links.map((l) => l.id), [2]);
  }),
);

Deno.test(
  "every relation rule is refused as invalid, writing nothing",
  withHarness({}, async (h) => {
    const [a, b, c, d] = await four(h);
    const refuse = async (issue: any, type: string, to: any, text: string) => {
      const before = writes(h.fake).length;
      const records = h.answers().length;
      const detail = failed(
        await h.operate("relate", { issue: issue.id, type, to: to.id }),
        "invalid",
      );
      assertStringIncludes(detail, text);
      assertEquals(writes(h.fake).length, before, `${type}: no GitLab write`);
      assertEquals(
        h.answers().length,
        records + 1,
        "only the answer is written",
      );
    };
    // No ticket is related to itself, by any id.
    await refuse(a, "related_to", a, "itself");
    const failedSelf = await h.operate("relate", {
      issue: a.id,
      type: "parent_of",
      to: a.display,
    });
    failed(failedSelf, "invalid");
    // One parent.
    ok(await h.operate("relate", { issue: a.id, type: "parent_of", to: b.id }));
    ok(await h.operate("relate", { issue: b.id, type: "parent_of", to: c.id }));
    await refuse(d, "parent_of", b, "already has a parent");
    // No cycles: directly and up the chain.
    await refuse(b, "parent_of", a, "circular");
    await refuse(c, "parent_of", a, "circular");
    ok(
      await h.operate("unrelate", { issue: b.id, type: "parent_of", to: c.id }),
    );
    ok(
      await h.operate("unrelate", { issue: a.id, type: "parent_of", to: b.id }),
    );
    // One primary per duplicate; no chains; no duplicates of a duplicate-to-be.
    ok(
      await h.operate("relate", {
        issue: d.id,
        type: "duplicate_of",
        to: a.id,
      }),
    );
    await refuse(d, "duplicate_of", b, "already a duplicate");
    await refuse(c, "duplicate_of", d, "mark");
    await refuse(a, "duplicate_of", b, "re-point");
    ok(
      await h.operate("unrelate", {
        issue: d.id,
        type: "duplicate_of",
        to: a.id,
      }),
    );
    for (const t of [a, b, c, d]) assertEquals(await relationsOf(h, t.id), []);
    assertEquals(h.fake.links, []);
  }),
);

Deno.test(
  "the parent cycle walk goes ten deep, and no deeper",
  withHarness({}, async (h) => {
    const chain: any[] = [];
    for (let i = 0; i < 12; i++) chain.push(await created(h, `T${i}`));
    for (let i = 0; i < 10; i++) {
      ok(
        await h.operate("relate", {
          issue: chain[i].id,
          type: "parent_of",
          to: chain[i + 1].id,
        }),
      );
    }
    // T10 parent_of T0 loops: T0 is the tenth parent up from T10.
    failed(
      await h.operate("relate", {
        issue: chain[10].id,
        type: "parent_of",
        to: chain[0].id,
      }),
      "invalid",
    );
    // From T11, T0 would be the eleventh parent up: not walked, as every
    // stagecraft tracker walks it.
    ok(
      await h.operate("relate", {
        issue: chain[10].id,
        type: "parent_of",
        to: chain[11].id,
      }),
    );
    assertEquals(
      ok(
        await h.operate("relate", {
          issue: chain[11].id,
          type: "parent_of",
          to: chain[0].id,
        }),
      ),
      { changed: true },
    );
  }),
);

Deno.test(
  "relate and unrelate with a missing ticket at either end are not_found",
  withHarness({}, async (h) => {
    const [a] = await four(h);
    failed(
      await h.operate("relate", {
        issue: a.id,
        type: "related_to",
        to: "issue-999999",
      }),
      "not_found",
    );
    failed(
      await h.operate("relate", {
        issue: "issue-999999",
        type: "related_to",
        to: a.id,
      }),
      "not_found",
    );
    failed(
      await h.operate("unrelate", {
        issue: a.id,
        type: "related_to",
        to: "issue-999999",
      }),
      "not_found",
    );
    assertEquals(h.fake.links, []);
  }),
);

Deno.test(
  "relate takes display ids as well as stable ids",
  withHarness({}, async (h) => {
    const [a, b] = await four(h);
    ok(
      await h.operate("relate", {
        issue: a.display,
        type: "related_to",
        to: `#${b.display.split("#")[1]}`,
      }),
    );
    assertEquals(await relationsOf(h, a.id), [`outgoing related_to ${b.id}`]);
  }),
);

// =============================================================================
// assign
// =============================================================================

Deno.test(
  "assign adds the user once and keeps others (GitLab with many assignees)",
  withHarness({}, async (h) => {
    const issue = h.fake.addIssue({
      assignees: ["grace"],
      labels: ["status::open"],
    });
    const id = `issue-${issue.id}`;
    assertEquals(ok(await h.operate("assign", { issue: id, user: "ada" })), {
      changed: true,
      user: "ada",
      status: "open",
      dropped: [],
    });
    assertEquals(issue.assignees, ["grace", "ada"]);
    const before = writes(h.fake).length;
    assertEquals(ok(await h.operate("assign", { issue: id, user: "ada" })), {
      changed: false,
      user: "ada",
      status: "open",
      dropped: [],
    });
    assertEquals(writes(h.fake).length, before);
  }),
);

Deno.test(
  "assign on GitLab Free replaces the one assignee and reports them dropped",
  withHarness({ singleAssignee: true }, async (h) => {
    const issue = h.fake.addIssue({ assignees: ["grace"] });
    const result = ok(
      await h.operate("assign", { issue: `issue-${issue.id}`, user: "ada" }),
    );
    assertEquals([result.changed, result.dropped], [true, ["grace"]]);
    assertEquals(issue.assignees, ["ada"]);
  }),
);

Deno.test(
  "assign of an unknown user is invalid and leaves the assignees as they were",
  withHarness({ singleAssignee: true }, async (h) => {
    const issue = h.fake.addIssue({ assignees: ["grace"] });
    failed(
      await h.operate("assign", { issue: `issue-${issue.id}`, user: "nobody" }),
      "invalid",
    );
    assertEquals(issue.assignees, ["grace"]);
    const empty = h.fake.addIssue();
    failed(
      await h.operate("assign", { issue: `issue-${empty.id}`, user: "nobody" }),
      "invalid",
    );
    failed(
      await h.operate("assign", { issue: `issue-${empty.id}`, user: " " }),
      "invalid",
    );
  }),
);

Deno.test(
  "assign on no ticket is not_found",
  withHarness({}, async (h) => {
    failed(
      await h.operate("assign", { issue: "issue-999999", user: "ada" }),
      "not_found",
    );
  }),
);

// =============================================================================
// Review fixes: no remake, link fallback, assign, error kinds, quick actions
// =============================================================================

Deno.test(
  "adding a relation to a linked pair writes no GitLab link, so no failure can drop the others",
  withHarness({}, async (h) => {
    const [a, b] = await four(h);
    ok(
      await h.operate("relate", { issue: a.id, type: "related_to", to: b.id }),
    );
    ok(await h.operate("relate", { issue: a.id, type: "parent_of", to: b.id }));
    // Every link write fails from here: none is needed.
    for (let i = 0; i < 4; i++) {
      h.fake.failNext.push({ status: 429, match: /^(POST|DELETE) .*links/ });
    }
    ok(
      await h.operate("relate", { issue: a.id, type: "blocked_by", to: b.id }),
    );
    assertEquals(await relationsOf(h, a.id), [
      `outgoing blocked_by ${b.id}`,
      `outgoing parent_of ${b.id}`,
      `outgoing related_to ${b.id}`,
    ]);
    assertEquals(h.fake.links.length, 1);
    assertEquals(
      h.fake.requests.filter((r) => /^(POST|DELETE) .*links/.test(r)).length,
      1,
    );
  }),
);

Deno.test(
  "a failed link create on an unlinked pair answers its kind and leaves other pairs as they were",
  withHarness({}, async (h) => {
    const [a, b, c] = await four(h);
    ok(await h.operate("relate", { issue: a.id, type: "parent_of", to: c.id }));
    h.fake.failNext.push({ status: 429, match: /^POST .*links/ });
    failed(
      await h.operate("relate", { issue: a.id, type: "blocked_by", to: b.id }),
      "rate_limited",
    );
    assertEquals(await relationsOf(h, a.id), [`outgoing parent_of ${c.id}`]);
    ok(
      await h.operate("relate", { issue: a.id, type: "blocked_by", to: b.id }),
    );
    assertEquals(h.fake.links.map((l) => l.type).sort(), [
      "blocks",
      "relates_to",
    ]);
  }),
);

Deno.test(
  "a blocking link GitLab refuses with 400 or 422 falls back to relates_to",
  async () => {
    for (const status of [400, 422]) {
      const h = harness();
      try {
        const [a, b] = await four(h);
        h.fake.failNext.push({ status, match: /^POST .*links.*is_blocked_by/ });
        ok(
          await h.operate("relate", {
            issue: a.id,
            type: "blocked_by",
            to: b.id,
          }),
        );
        assertEquals(
          h.fake.links.map((l) => l.type),
          ["relates_to"],
          `${status}`,
        );
        assertEquals(await relationsOf(h, a.id), [
          `outgoing blocked_by ${b.id}`,
        ]);
      } finally {
        h.restore();
      }
    }
  },
);

Deno.test(
  "a 5xx on a blocking link is upstream, never a quiet relates_to",
  withHarness({}, async (h) => {
    const [a, b] = await four(h);
    h.fake.failNext.push({ status: 500, match: /^POST .*links/ });
    failed(
      await h.operate("relate", { issue: a.id, type: "blocked_by", to: b.id }),
      "upstream",
    );
    assertEquals(h.fake.links, []);
    ok(
      await h.operate("relate", { issue: a.id, type: "blocked_by", to: b.id }),
    );
    assertEquals(h.fake.links.map((l) => l.type), ["blocks"]);
  }),
);

Deno.test(
  "a record whose ends are another pair's is ignored: the link reads as GitLab has it",
  withHarness({}, async (h) => {
    const [a, b, c] = await four(h);
    ok(
      await h.operate("relate", { issue: a.id, type: "related_to", to: b.id }),
    );
    const link = h.fake.links[0];
    await h.ctx.writeResource("link", `link-${link.id}`, {
      linkId: link.id,
      ends: [a.id, c.id].sort(),
      requested: { linkType: "relates_to", source: a.id },
      edges: [{ type: "parent_of", from: a.id, to: c.id }],
    });
    const lowFirst = [a.id, b.id].sort((x, y) =>
      parseInt(x.slice(6)) - parseInt(y.slice(6))
    );
    assertEquals(await relationsOf(h, lowFirst[0]), [
      `outgoing related_to ${lowFirst[1]}`,
    ]);
  }),
);

Deno.test(
  "relating from the blocker's side of a person-made blocking link keeps it and records its type",
  withHarness({}, async (h) => {
    const [a, b] = await four(h);
    const aId = parseInt(a.id.slice("issue-".length));
    const bId = parseInt(b.id.slice("issue-".length));
    // A person made "a blocks b" in GitLab.
    h.fake.links.push({ id: 7777, source: aId, target: bId, type: "blocks" });
    ok(
      await h.operate("relate", { issue: a.id, type: "related_to", to: b.id }),
    );
    assertEquals(h.fake.links.map((l) => [l.id, l.type]), [[7777, "blocks"]]);
    const record = await h.ctx.readResource("link-7777");
    assertEquals(record.requested, { linkType: "is_blocked_by", source: b.id });
    assertEquals(await relationsOf(h, b.id), [
      `incoming related_to ${a.id}`,
      `outgoing blocked_by ${a.id}`,
    ]);
  }),
);

Deno.test(
  "create adds the type and status labels when GitLab drops them",
  withHarness({ dropLabelsOnCreate: true }, async (h) => {
    const ticket = await created(h);
    assertEquals([...ticket.labels].sort(), ["status::open", "type::delta"]);
    assertEquals(ticket.status.name, "open");
    assert(h.fake.requests.some((r) => r.startsWith("PUT ")));
  }),
);

Deno.test(
  "a GitLab error that echoes the token is redacted in the answer",
  withHarness({}, async (h) => {
    const ticket = await created(h);
    h.fake.failNext.push({ status: 500, message: `bad token ${TOKEN} here` });
    const detail = failed(
      await h.operate("fetch_issue", { issue: ticket.id }),
      "upstream",
    );
    assert(!detail.includes(TOKEN), detail);
    assertStringIncludes(detail, "[redacted]");
  }),
);

Deno.test(
  "assign to an unknown user leaves several assignees untouched",
  withHarness({}, async (h) => {
    const issue = h.fake.addIssue({ assignees: ["grace", "linus"] });
    const detail = failed(
      await h.operate("assign", { issue: `issue-${issue.id}`, user: "nobody" }),
      "invalid",
    );
    assertStringIncludes(detail, "nobody");
    assertEquals(issue.assignees, ["grace", "linus"]);
    assertEquals(
      h.fake.requests.filter((r) => r === "GRAPHQL setIssueAssignees").length,
      1,
    );
  }),
);

Deno.test(
  "assign says so when putting the assignee back fails",
  withHarness({}, async (h) => {
    const issue = h.fake.addIssue({ assignees: ["grace"] });
    h.fake.failNext.push({
      status: 503,
      match: /setIssueAssignees.*"usernames":\["grace"\]/,
    });
    const detail = failed(
      await h.operate("assign", { issue: `issue-${issue.id}`, user: "nobody" }),
      "invalid",
    );
    assertStringIncludes(detail, "putting back grace also failed");
  }),
);

Deno.test(
  "assign on GitLab Free replaces the one assignee",
  withHarness({ singleAssignee: true }, async (h) => {
    const issue = h.fake.addIssue({ assignees: ["grace"] });
    const result = ok(
      await h.operate("assign", { issue: `issue-${issue.id}`, user: "ada" }),
    );
    assertEquals(result.dropped, ["grace"]);
    assertEquals(issue.assignees, ["ada"]);
  }),
);

Deno.test("missingAssignees reads the usernames a did-not-assign error names", () => {
  assertEquals(
    missingAssignees(
      "set_issue_assignees: set_issue_assignees: GitLab did not assign linus, nobody (unknown user, or GitLab CE's single-assignee limit)",
    ),
    ["linus", "nobody"],
  );
  assertEquals(missingAssignees("something else"), null);
});

Deno.test(
  "per-ticket refusals are invalid, so the publish sweep goes on",
  withHarness({}, async (h) => {
    const ticket = await created(h);
    for (const status of [400, 409, 422]) {
      h.fake.failNext.push({ status, match: /createNote/ });
      failed(
        await h.operate("comment", { issue: ticket.id, body: "hi" }),
        "invalid",
      );
    }
    for (const ref of ["issue-0", "issue-99999999999999999999", "#0", "0"]) {
      failed(await h.operate("fetch_issue", { issue: ref }), "not_found");
    }
  }),
);

Deno.test("withoutQuickActions deletes every CR and escapes every line that starts with /", () => {
  const esc = withoutQuickActions;
  assertEquals(esc("/close"), "\\/close");
  assertEquals(
    esc("text\n/move other/proj\n  /indented"),
    "text\n\\/move other/proj\n  /indented",
  );
  // GitLab deletes every \r before it looks for quick actions.
  assertEquals(esc("x\n\r/close"), "x\n\\/close");
  assertEquals(esc("\r/close"), "\\/close");
  assertEquals(esc("a\r\n/close\r\n"), "a\n\\/close\n");
  // Code is not told apart: every / line is escaped, fences and all. Each
  // of these bypassed a fence-aware escape in an earlier review round.
  for (
    const text of [
      "```\n/close\n```",
      "```\n```js\n```\n/close\n```",
      "~~~\n```\n~~~\n/close\n```",
      "- item\n  ```\n/close\n  ```",
      "1. item\n   ```\n/close\n   ```",
      "<!--\n```\n-->\n/close\n```",
      "<pre>\n```\n</pre>\n/close\n```",
      "````\n```\n/close\n````",
      "```\r\n/close\r\n```",
    ]
  ) {
    const out = esc(text);
    assert(!out.includes("\r"), JSON.stringify(text));
    for (const line of out.split("\n")) {
      assert(
        !line.startsWith("/"),
        `${JSON.stringify(text)} -> ${JSON.stringify(out)}`,
      );
    }
    assertStringIncludes(out, "\\/close");
  }
});

Deno.test(
  "comment and create bodies reach GitLab with quick actions escaped",
  withHarness({}, async (h) => {
    const ticket = ok(
      await h.operate("create", {
        title: "T",
        body: "/close\nwhy",
        type: "delta",
      }),
    );
    ok(
      await h.operate("comment", {
        issue: ticket.id,
        body: "/move other/project\nnote",
      }),
    );
    const issue = h.fake.issues.get(parseInt(ticket.id.slice(6)))!;
    assertEquals(issue.description, "\\/close\nwhy");
    const note = h.fake.notes.find((n) => !n.system)!;
    assertEquals(note.body, "\\/move other/project\nnote");
  }),
);

Deno.test(
  "set_status clears a conflicting status label even when the status already holds",
  withHarness({}, async (h) => {
    const issue = h.fake.addIssue({
      labels: ["status::open", "status::in_progress"],
    });
    const result = ok(
      await h.operate("set_status", {
        issue: `issue-${issue.id}`,
        status: "open",
      }),
    );
    assertEquals(result.changed, true);
    assertEquals(issue.labels, ["status::open"]);
    assertEquals(
      ok(
        await h.operate("set_status", {
          issue: `issue-${issue.id}`,
          status: "open",
        }),
      ).changed,
      false,
    );
  }),
);

Deno.test(
  "fetch_issue says when an issue has more notes than it reads",
  withHarness({}, async (h) => {
    const issue = h.fake.addIssue();
    for (let i = 0; i < 1001; i++) {
      h.fake.notes.push({
        id: 50_000 + i,
        issue: issue.id,
        body: `n${i}`,
        system: i % 2 === 0,
        author: "ada",
        createdAt: new Date(Date.UTC(2026, 9, 2, 0, 0, i)).toISOString(),
      });
    }
    const ticket = ok(
      await h.operate("fetch_issue", { issue: `issue-${issue.id}` }),
    );
    assertEquals(ticket.details.activityTruncated, true);
    assertEquals(ticket.activity.length, 500);
    const small = h.fake.addIssue();
    assertEquals(
      ok(await h.operate("fetch_issue", { issue: `issue-${small.id}` }))
        .details.activityTruncated,
      false,
    );
  }),
);

Deno.test(
  "a short project#iid reference resolves in the tracker project's namespace",
  withHarness({}, async (h) => {
    const issue = h.fake.addIssue();
    const ticket = ok(
      await h.operate("fetch_issue", { issue: `requests#${issue.iid}` }),
    );
    assertEquals(ticket.id, `issue-${issue.id}`);
  }),
);

Deno.test(
  "a link whose record never landed reads as the relation it was made for, and unrelating removes it",
  withHarness({}, async (h) => {
    const [a, b] = await four(h);
    const write = h.ctx.writeResource;
    let failOnce = true;
    h.ctx.writeResource = (spec: string, name: string, data: any) => {
      if (spec === "link" && failOnce) {
        failOnce = false;
        return Promise.reject(new Error("datastore unavailable"));
      }
      return write(spec, name, data);
    };
    failed(
      await h.operate("relate", { issue: a.id, type: "parent_of", to: b.id }),
      "upstream",
    );
    assertEquals(h.fake.links.length, 1);
    // No related_to nobody asked for.
    assertEquals(await relationsOf(h, a.id), [`outgoing parent_of ${b.id}`]);
    // The retry writes nothing to GitLab and repairs the record.
    const before = writes(h.fake).length;
    assertEquals(
      ok(
        await h.operate("relate", { issue: a.id, type: "parent_of", to: b.id }),
      ),
      { changed: false },
    );
    assertEquals(writes(h.fake).length, before);
    const linkId = h.fake.links[0].id;
    assertEquals((await h.ctx.readResource(`link-${linkId}`)).edges, [
      { type: "parent_of", from: a.id, to: b.id },
    ]);
    // The repair clears the pending record.
    assertEquals(
      (await h.ctx.readResource(`pending-${[a.id, b.id].sort().join("--")}`))
        .edges,
      [],
    );
    ok(
      await h.operate("unrelate", { issue: a.id, type: "parent_of", to: b.id }),
    );
    assertEquals(h.fake.links, []);
    assertEquals(await relationsOf(h, a.id), []);
    assertEquals(await relationsOf(h, b.id), []);
  }),
);

Deno.test(
  "a pending record is ignored once the link has its own, and for a link nobody is making",
  withHarness({}, async (h) => {
    const [a, b] = await four(h);
    ok(await h.operate("relate", { issue: a.id, type: "parent_of", to: b.id }));
    const pend = await h.ctx.readResource(
      `pending-${[a.id, b.id].sort().join("--")}`,
    );
    assertEquals(pend.edges, []);
    assertEquals(await relationsOf(h, a.id), [`outgoing parent_of ${b.id}`]);
  }),
);

Deno.test(
  "assign on a GitLab that keeps the new user drops the others without a second write",
  withHarness(
    { singleAssignee: true, singleAssigneeKeepsLast: true },
    async (h) => {
      const issue = h.fake.addIssue({ assignees: ["grace"] });
      const result = ok(
        await h.operate("assign", { issue: `issue-${issue.id}`, user: "ada" }),
      );
      assertEquals(result, {
        changed: true,
        user: "ada",
        status: "open",
        dropped: ["grace"],
      });
      assertEquals(issue.assignees, ["ada"]);
      assertEquals(
        h.fake.requests.filter((r) => r === "GRAPHQL setIssueAssignees").length,
        1,
      );
    },
  ),
);

// =============================================================================
// Stale pending records never type a link someone makes later
// =============================================================================

const pendingOf = (a: any, b: any) =>
  `pending-${[a.id, b.id].sort().join("--")}`;
const numOf = (t: any) => parseInt(t.id.slice("issue-".length), 10);

/** Fail the nth write of one resource spec; returns the undo. */
function failWrite(h: Harness, spec: string, nth = 1): () => void {
  const write = h.ctx.writeResource;
  let n = 0;
  h.ctx.writeResource = (s: string, name: string, data: any) => {
    if (s === spec && ++n === nth) {
      return Promise.reject(new Error(`datastore down (${spec})`));
    }
    return write(s, name, data);
  };
  return () => {
    h.ctx.writeResource = write;
  };
}

Deno.test(
  "a failed clear, then unrelate, then a link someone makes: it reads as GitLab has it",
  withHarness({}, async (h) => {
    const [a, b] = await four(h);
    // pendingLink writes on a relate: before the create, with the link id,
    // then the clear. The clear fails.
    const undo = failWrite(h, "pendingLink", 3);
    failed(
      await h.operate("relate", { issue: a.id, type: "parent_of", to: b.id }),
      "upstream",
    );
    undo();
    assertEquals(await relationsOf(h, a.id), [`outgoing parent_of ${b.id}`]);
    ok(
      await h.operate("unrelate", { issue: a.id, type: "parent_of", to: b.id }),
    );
    assertEquals(h.fake.links, []);
    assertEquals((await h.ctx.readResource(pendingOf(a, b))).edges, []);
    h.fake.links.push({
      id: 9002,
      source: numOf(b),
      target: numOf(a),
      type: "relates_to",
    });
    const low = numOf(a) < numOf(b) ? a : b;
    const high = low === a ? b : a;
    assertEquals(await relationsOf(h, low.id), [
      `outgoing related_to ${high.id}`,
    ]);
    // The one-parent rule sees no parent on b.
    const z = await created(h, "Z");
    ok(await h.operate("relate", { issue: z.id, type: "parent_of", to: b.id }));
  }),
);

Deno.test(
  "a failed create, then unrelate, then a link someone makes: it reads as GitLab has it",
  withHarness({}, async (h) => {
    const [a, b] = await four(h);
    h.fake.failNext.push({ status: 503, match: /^POST .*links/ });
    failed(
      await h.operate("relate", {
        issue: a.id,
        type: "duplicate_of",
        to: b.id,
      }),
      "upstream",
    );
    assertEquals(
      ok(
        await h.operate("unrelate", {
          issue: a.id,
          type: "duplicate_of",
          to: b.id,
        }),
      ),
      { changed: false },
    );
    assertEquals((await h.ctx.readResource(pendingOf(a, b))).edges, []);
    h.fake.links.push({
      id: 9001,
      source: numOf(a),
      target: numOf(b),
      type: "relates_to",
    });
    const low = numOf(a) < numOf(b) ? a : b;
    const high = low === a ? b : a;
    assertEquals(await relationsOf(h, low.id), [
      `outgoing related_to ${high.id}`,
    ]);
    // a is no duplicate, so a ticket may become a duplicate of it.
    const e = await created(h, "E");
    ok(
      await h.operate("relate", {
        issue: e.id,
        type: "duplicate_of",
        to: a.id,
      }),
    );
  }),
);

Deno.test(
  "a failed record write, then a person deletes the link and relinks: the new link reads as GitLab has it",
  withHarness({}, async (h) => {
    const [a, b] = await four(h);
    const undo = failWrite(h, "link");
    failed(
      await h.operate("relate", { issue: a.id, type: "parent_of", to: b.id }),
      "upstream",
    );
    undo();
    h.fake.links = [];
    assertEquals(await relationsOf(h, a.id), []);
    h.fake.links.push({
      id: 9003,
      source: numOf(a),
      target: numOf(b),
      type: "blocks",
    });
    assertEquals(await relationsOf(h, a.id), [`incoming blocked_by ${b.id}`]);
    assertEquals(await relationsOf(h, b.id), [`outgoing blocked_by ${a.id}`]);
    const z = await created(h, "Z");
    ok(await h.operate("relate", { issue: z.id, type: "parent_of", to: b.id }));
  }),
);

Deno.test(
  "relating what is related clears a pending record a failed clear left behind",
  withHarness({}, async (h) => {
    const [a, b] = await four(h);
    const undo = failWrite(h, "pendingLink", 3);
    failed(
      await h.operate("relate", { issue: a.id, type: "parent_of", to: b.id }),
      "upstream",
    );
    undo();
    assertEquals(
      ok(
        await h.operate("relate", { issue: a.id, type: "parent_of", to: b.id }),
      ),
      { changed: false },
    );
    assertEquals((await h.ctx.readResource(pendingOf(a, b))).edges, []);
  }),
);

Deno.test(
  "a create GitLab refused leaves no pending record to retype a person's later link",
  withHarness({}, async (h) => {
    const [a, b] = await four(h);
    h.fake.failNext.push({ status: 422, match: /^POST .*links/ });
    failed(
      await h.operate("relate", { issue: a.id, type: "parent_of", to: b.id }),
      "invalid",
    );
    assertEquals((await h.ctx.readResource(pendingOf(a, b))).edges, []);
    h.fake.links.push({
      id: 9100,
      source: numOf(a),
      target: numOf(b),
      type: "relates_to",
    });
    const low = numOf(a) < numOf(b) ? a : b;
    const high = low === a ? b : a;
    assertEquals(await relationsOf(h, low.id), [
      `outgoing related_to ${high.id}`,
    ]);
    // The requested relation was never made: unrelating it leaves the link.
    assertEquals(
      ok(
        await h.operate("unrelate", {
          issue: a.id,
          type: "parent_of",
          to: b.id,
        }),
      ),
      { changed: false },
    );
    assertEquals(h.fake.links.map((l) => l.id), [9100]);
  }),
);

Deno.test(
  "a create timeout keeps the pending record: the link may exist",
  withHarness({}, async (h) => {
    const [a, b] = await four(h);
    const original = globalThis.fetch;
    let once = true;
    globalThis.fetch = ((input: any, init?: RequestInit) => {
      if (once && init?.method === "POST" && String(input).includes("/links")) {
        once = false;
        return Promise.reject(new DOMException("timed out", "TimeoutError"));
      }
      return original(input, init);
    }) as typeof fetch;
    try {
      failed(
        await h.operate("relate", { issue: a.id, type: "parent_of", to: b.id }),
        "upstream",
      );
    } finally {
      globalThis.fetch = original;
    }
    assertEquals((await h.ctx.readResource(pendingOf(a, b))).edges, [
      { type: "parent_of", from: a.id, to: b.id },
    ]);
  }),
);

Deno.test(
  "a 409 because the pair was just linked adds the relation to that link and keeps its own",
  withHarness({}, async (h) => {
    const [a, b] = await four(h);
    // A person links "b blocks a" between the tracker's read and its create.
    const fetch = h.fake.fetch;
    let linked = false;
    h.fake.fetch = (input: any, init?: RequestInit) => {
      if (
        !linked && init?.method === "POST" && String(input).includes("/links")
      ) {
        linked = true;
        h.fake.links.push({
          id: 9200,
          source: numOf(b),
          target: numOf(a),
          type: "blocks",
        });
      }
      return fetch(input, init);
    };
    globalThis.fetch = h.fake.fetch as typeof globalThis.fetch;
    assertEquals(
      ok(
        await h.operate("relate", {
          issue: a.id,
          type: "duplicate_of",
          to: b.id,
        }),
      ),
      { changed: true },
    );
    assertEquals(h.fake.links.map((l) => [l.id, l.type]), [[9200, "blocks"]]);
    assertEquals(await relationsOf(h, a.id), [
      `outgoing blocked_by ${b.id}`,
      `outgoing duplicate_of ${b.id}`,
    ]);
    assertEquals((await h.ctx.readResource(pendingOf(a, b))).edges, []);
  }),
);

Deno.test(
  "with no link id recorded, a link of another type keeps its own relation too",
  withHarness({}, async (h) => {
    const [a, b] = await four(h);
    // The write that records the link id fails.
    const undo = failWrite(h, "pendingLink", 2);
    failed(
      await h.operate("relate", { issue: a.id, type: "parent_of", to: b.id }),
      "upstream",
    );
    undo();
    h.fake.links = [{
      id: 9300,
      source: numOf(a),
      target: numOf(b),
      type: "blocks",
    }];
    assertEquals(await relationsOf(h, b.id), [
      `incoming parent_of ${a.id}`,
      `outgoing blocked_by ${a.id}`,
    ]);
    // Unrelating the pending relation leaves the person's blocking link.
    ok(
      await h.operate("unrelate", { issue: a.id, type: "parent_of", to: b.id }),
    );
    assertEquals(h.fake.links.map((l) => l.id), [9300]);
    assertEquals(await relationsOf(h, b.id), [`outgoing blocked_by ${a.id}`]);
  }),
);

Deno.test(
  "a comment that is empty once carriage returns are gone is invalid, and GitLab is not called",
  withHarness({}, async (h) => {
    const ticket = await created(h);
    const before = h.fake.requests.length;
    for (const body of ["\r", "\r\n", "  "]) {
      failed(await h.operate("comment", { issue: ticket.id, body }), "invalid");
    }
    assertEquals(h.fake.requests.length, before);
    // A create may still have an empty description.
    ok(await h.operate("create", { title: "T", body: "\r", type: "delta" }));
  }),
);

Deno.test(
  "a create GitLab made but could not read back keeps the pending record",
  withHarness({}, async (h) => {
    const [a, b] = await four(h);
    const fetch = h.fake.fetch;
    let posted = false;
    h.fake.fetch = (input: any, init?: RequestInit) => {
      const isLinks = String(input).includes("/links");
      if (isLinks && init?.method === "POST") posted = true;
      else if (posted && isLinks && (init?.method ?? "GET") === "GET") {
        posted = false;
        return Promise.resolve(
          new Response(JSON.stringify({ message: "bad gateway" }), {
            status: 502,
          }),
        );
      }
      return fetch(input, init);
    };
    globalThis.fetch = h.fake.fetch as typeof globalThis.fetch;
    const detail = failed(
      await h.operate("relate", { issue: a.id, type: "parent_of", to: b.id }),
      "upstream",
    );
    assertStringIncludes(detail, "GitLab created the link");
    assertEquals(h.fake.links.length, 1);
    assertEquals(await relationsOf(h, a.id), [`outgoing parent_of ${b.id}`]);
  }),
);

for (
  const [name, options, refuse] of [
    ["the 422 fallback", {}, true],
    ["a GitLab without blocking links", { noBlocking: true }, false],
  ] as const
) {
  Deno.test(
    `with no link id recorded, a blocked_by stored as relates_to by ${name} reads as blocked_by only`,
    withHarness(options, async (h) => {
      const [a, b] = await four(h);
      if (refuse) {
        h.fake.failNext.push({
          status: 422,
          match: /^POST .*links.*is_blocked_by/,
        });
      }
      // The write that records the link id fails.
      const undo = failWrite(h, "pendingLink", 2);
      failed(
        await h.operate("relate", {
          issue: a.id,
          type: "blocked_by",
          to: b.id,
        }),
        "upstream",
      );
      undo();
      assertEquals(h.fake.links.map((l) => l.type), ["relates_to"]);
      assertEquals(await relationsOf(h, a.id), [`outgoing blocked_by ${b.id}`]);
      assertEquals(await relationsOf(h, b.id), [`incoming blocked_by ${a.id}`]);
      ok(
        await h.operate("unrelate", {
          issue: a.id,
          type: "blocked_by",
          to: b.id,
        }),
      );
      assertEquals(h.fake.links, []);
      assertEquals(await relationsOf(h, a.id), []);
    }),
  );
}

/** Run `body` with a fetch that lets the fake answer POST /links via `onPost`. */
function onLinkPost(
  h: Harness,
  onPost: (
    input: any,
    init: RequestInit | undefined,
    fetch: typeof h.fake.fetch,
  ) => Promise<Response>,
) {
  const fetch = h.fake.fetch;
  let done = false;
  h.fake.fetch = (input: any, init?: RequestInit) => {
    if (!done && init?.method === "POST" && String(input).includes("/links")) {
      done = true;
      return onPost(input, init, fetch);
    }
    return fetch(input, init);
  };
  globalThis.fetch = h.fake.fetch as typeof globalThis.fetch;
}

for (const type of ["parent_of", "duplicate_of", "blocked_by", "related_to"]) {
  Deno.test(
    `a 409 over a person's relates_to link keeps their related_to beside ${type}`,
    withHarness({}, async (h) => {
      const [a, b] = await four(h);
      // a has the lower id, so the person's link reads as a related_to b.
      // The request runs from b, so a related_to request is its own edge.
      onLinkPost(h, (input, init, fetch) => {
        h.fake.links.push({
          id: 9400,
          source: numOf(a),
          target: numOf(b),
          type: "relates_to",
        });
        return fetch(input, init);
      });
      assertEquals(
        ok(await h.operate("relate", { issue: b.id, type, to: a.id })),
        { changed: true },
      );
      assertEquals(h.fake.links.map((l) => l.id), [9400]);
      assert(
        (await relationsOf(h, a.id)).includes(`outgoing related_to ${b.id}`),
        type,
      );
      assert(
        (await relationsOf(h, b.id)).includes(`outgoing ${type} ${a.id}`),
        type,
      );
      ok(await h.operate("unrelate", { issue: b.id, type, to: a.id }));
      assertEquals(h.fake.links.map((l) => l.id), [9400], type);
      assertEquals(await relationsOf(h, a.id), [`outgoing related_to ${b.id}`]);
    }),
  );
}

Deno.test(
  "a 409 whose re-read fails leaves no pending record armed",
  withHarness({}, async (h) => {
    const [a, b] = await four(h);
    onLinkPost(h, (input, init, fetch) => {
      h.fake.links.push({
        id: 9500,
        source: numOf(a),
        target: numOf(b),
        type: "relates_to",
      });
      h.fake.failNext.push({ status: 502, match: /^GET .*links/ });
      return fetch(input, init);
    });
    const detail = failed(
      await h.operate("relate", { issue: a.id, type: "parent_of", to: b.id }),
      "upstream",
    );
    assertStringIncludes(detail, "reading the pair again failed");
    assertEquals((await h.ctx.readResource(pendingOf(a, b))).edges, []);
    assertEquals(await relationsOf(h, a.id), [`outgoing related_to ${b.id}`]);
  }),
);

Deno.test(
  "a 504 after GitLab made the link keeps the pending record, and a retry records only the requested edge",
  withHarness({}, async (h) => {
    const [a, b] = await four(h);
    onLinkPost(h, async (input, init, fetch) => {
      await fetch(input, init);
      return new Response(JSON.stringify({ message: "gateway timeout" }), {
        status: 504,
      });
    });
    failed(
      await h.operate("relate", { issue: a.id, type: "parent_of", to: b.id }),
      "upstream",
    );
    assertEquals(h.fake.links.length, 1);
    assertEquals((await h.ctx.readResource(pendingOf(a, b))).edges, [
      { type: "parent_of", from: a.id, to: b.id },
    ]);
    assertEquals(await relationsOf(h, a.id), [`outgoing parent_of ${b.id}`]);
    assertEquals(
      ok(
        await h.operate("relate", { issue: a.id, type: "parent_of", to: b.id }),
      ),
      { changed: false },
    );
    const linkId = h.fake.links[0].id;
    assertEquals((await h.ctx.readResource(`link-${linkId}`)).edges, [
      { type: "parent_of", from: a.id, to: b.id },
    ]);
  }),
);

for (
  const [type, landed] of [
    ["parent_of", "relates_to"],
    ["duplicate_of", "relates_to"],
    ["related_to", "relates_to"],
    ["blocked_by", "is_blocked_by"],
  ] as const
) {
  Deno.test(
    `the tracker's own late link, found by a retry's 409, records only ${type}`,
    withHarness({}, async (h) => {
      const [a, b] = await four(h);
      // Attempt 1: the proxy answers 504 while GitLab is still making the link.
      h.fake.failNext.push({ status: 504, match: /^POST .*links/ });
      failed(
        await h.operate("relate", { issue: a.id, type, to: b.id }),
        "upstream",
      );
      // Attempt 2: attempt 1's link lands between the read and the POST.
      onLinkPost(h, (input, init, fetch) => {
        h.fake.links.push(
          landed === "is_blocked_by"
            ? { id: 9700, source: numOf(b), target: numOf(a), type: "blocks" }
            : { id: 9700, source: numOf(a), target: numOf(b), type: landed },
        );
        return fetch(input, init);
      });
      ok(await h.operate("relate", { issue: a.id, type, to: b.id }));
      assertEquals((await h.ctx.readResource("link-9700")).edges, [
        { type, from: a.id, to: b.id },
      ]);
      assertEquals((await h.ctx.readResource(pendingOf(a, b))).edges, []);
      assertEquals(await relationsOf(h, a.id), [`outgoing ${type} ${b.id}`]);
      ok(await h.operate("unrelate", { issue: a.id, type, to: b.id }));
      assertEquals(h.fake.links, []);
      assertEquals(await relationsOf(h, a.id), []);
    }),
  );
}

Deno.test(
  "a 409 whose pending clear fails answers upstream and names both errors",
  withHarness({}, async (h) => {
    const [a, b] = await four(h);
    onLinkPost(h, (input, init, fetch) => {
      h.fake.links.push({
        id: 9900,
        source: numOf(a),
        target: numOf(b),
        type: "relates_to",
      });
      return fetch(input, init);
    });
    // pendingLink writes: before the create, then the clear, which fails.
    const undo = failWrite(h, "pendingLink", 2);
    const detail = failed(
      await h.operate("relate", { issue: a.id, type: "parent_of", to: b.id }),
      "upstream",
    );
    undo();
    assertStringIncludes(detail, "409");
    assertStringIncludes(
      detail,
      "clearing the pending link record also failed",
    );
    assertStringIncludes(detail, "datastore down (pendingLink)");
  }),
);

Deno.test(
  "an earlier attempt for other relations does not claim the link a 409 finds",
  withHarness({}, async (h) => {
    const [a, b] = await four(h);
    h.fake.failNext.push({ status: 504, match: /^POST .*links/ });
    failed(
      await h.operate("relate", { issue: a.id, type: "parent_of", to: b.id }),
      "upstream",
    );
    // A different request on the pair meets a person's link with a 409.
    onLinkPost(h, (input, init, fetch) => {
      h.fake.links.push({
        id: 9950,
        source: numOf(a),
        target: numOf(b),
        type: "relates_to",
      });
      return fetch(input, init);
    });
    ok(
      await h.operate("relate", {
        issue: a.id,
        type: "duplicate_of",
        to: b.id,
      }),
    );
    assertEquals(await relationsOf(h, a.id), [
      `outgoing duplicate_of ${b.id}`,
      `outgoing related_to ${b.id}`,
    ]);
  }),
);

for (const status of [403, 404, 422]) {
  Deno.test(
    `a ${status} after an earlier timed-out attempt clears the pending record`,
    withHarness({}, async (h) => {
      const [a, b] = await four(h);
      // Attempt 1: 504, and GitLab made no link.
      h.fake.failNext.push({ status: 504, match: /^POST .*links/ });
      failed(
        await h.operate("relate", { issue: a.id, type: "parent_of", to: b.id }),
        "upstream",
      );
      // Attempt 2: GitLab refuses outright, so no late link can explain it.
      h.fake.failNext.push({ status, match: /^POST .*links/ });
      const r = await h.operate("relate", {
        issue: a.id,
        type: "parent_of",
        to: b.id,
      });
      assertEquals(r.ok, false);
      assertEquals(
        (await h.ctx.readResource(pendingOf(a, b)))?.edges ?? [],
        [],
      );
      // A person later links the pair as related in GitLab: it reads natively.
      h.fake.links.push({
        id: 9990,
        source: numOf(a),
        target: numOf(b),
        type: "relates_to",
      });
      assertEquals(await relationsOf(h, a.id), [`outgoing related_to ${b.id}`]);
    }),
  );
}

Deno.test(
  "a failed answer is logged as a warning with its kind, the token redacted",
  withHarness({}, async (h) => {
    const answer = await h.operate("fetch_issue", { issue: "issue-0" });
    assertEquals(answer.ok, false);
    const warned = h.warnings().join("\n");
    assertEquals(
      warned.includes("{operation} answered {kind}: {detail}"),
      true,
    );
    assertEquals(warned.includes("not_found"), true);
    assertEquals(warned.includes(TOKEN), false);
  }),
);
