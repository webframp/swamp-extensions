import { assertEquals, assertRejects } from "jsr:@std/assert@1.0.19";
import { createModelTestContext } from "@swamp-club/swamp-testing";
import { model } from "./collective.ts";

const globalArgs = {
  host: "swamp-club.com",
  apiKey: "test-key",
  collective: "twonines",
};

type Call = { url: string; method: string; body?: string; auth?: string };

async function withFetch(
  handler: (call: Call) => Response,
  fn: (calls: Call[]) => Promise<void>,
) {
  const originalFetch = globalThis.fetch;
  const calls: Call[] = [];
  globalThis.fetch = (input: string | URL | Request, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    const call = {
      url: String(input),
      method: init?.method ?? "GET",
      body: init?.body ? String(init.body) : undefined,
      auth: headers.get("Authorization") ?? undefined,
    };
    calls.push(call);
    return Promise.resolve(handler(call));
  };
  try {
    await fn(calls);
  } finally {
    globalThis.fetch = originalFetch;
  }
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status });

const roster = {
  members: [
    {
      memberId: "m1",
      userId: "u1",
      username: "webframp",
      name: "Owner Person",
      role: "owner",
      joinedAt: "2026-05-05T22:38:44.342Z",
    },
    {
      memberId: "m2",
      userId: "u2",
      username: "second",
      name: null,
      role: "admin",
      joinedAt: "2026-05-06T00:00:00.000Z",
    },
    {
      memberId: "m3",
      userId: "u3",
      username: "third",
      name: "Third",
      role: "member",
      joinedAt: "2026-05-07T00:00:00.000Z",
      futureField: true,
    },
  ],
  total: 3,
};

Deno.test("collective model exposes only bearer-capable methods", () => {
  assertEquals(Object.keys(model.methods).sort(), [
    "get_collective",
    "list_collectives",
    "list_extensions",
    "list_invitations",
    "list_members",
    "transfer_ownership",
  ]);
});

Deno.test("no-argument methods accept the global args swamp passes to them", () => {
  for (
    const name of [
      "list_collectives",
      "get_collective",
      "list_members",
      "list_invitations",
      "list_extensions",
    ] as const
  ) {
    assertEquals(
      model.methods[name].arguments.safeParse(globalArgs).success,
      true,
      name,
    );
  }
});

Deno.test("global args reject a collective slug that could escape the path", () => {
  assertEquals(
    model.globalArguments.safeParse({ ...globalArgs, collective: "../me" })
      .success,
    false,
  );
});

Deno.test("list_members records the roster, total and role counts", async () => {
  await withFetch(() => json(roster), async (calls) => {
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs,
    });
    await model.methods.list_members.execute({}, context as never);
    assertEquals(
      calls[0].url,
      "https://swamp-club.com/api/v1/collectives/twonines/members",
    );
    assertEquals(calls[0].auth, "Bearer test-key");
    const written = getWrittenResources()[0];
    assertEquals(written.name, "members-twonines");
    const data = written.data as {
      total: number;
      roles: Record<string, number>;
      members: Array<Record<string, unknown>>;
    };
    assertEquals(data.total, 3);
    assertEquals(data.roles, { owner: 1, admin: 1, member: 1 });
    assertEquals(data.members[1].name, null);
    // Unknown server fields are dropped so the strict resource schema holds.
    assertEquals("futureField" in data.members[2], false);
  });
});

Deno.test("list_members fails clearly when the response shape changes", async () => {
  await withFetch(() => json({ people: [] }), async () => {
    const { context } = createModelTestContext({ globalArgs });
    await assertRejects(
      () => model.methods.list_members.execute({}, context as never),
      Error,
      "unexpected shape",
    );
  });
});

Deno.test("a 404 explains the private-collective ambiguity and bounds the body", async () => {
  await withFetch(
    () => new Response("x".repeat(5000), { status: 404 }),
    async () => {
      const { context } = createModelTestContext({ globalArgs });
      const error = await assertRejects(
        () => model.methods.get_collective.execute({}, context as never),
        Error,
        "it is private and this credential is not a member",
      );
      assertEquals(error.message.length < 700, true);
    },
  );
});

Deno.test("get_collective records settings and member count", async () => {
  await withFetch(
    () =>
      json({
        slug: "twonines",
        name: "Two Nines",
        description: null,
        personal: false,
        private: true,
        hideIssuesByDefault: true,
        hideMembersFromPublic: false,
        memberCount: 49,
        createdAt: "2026-05-05T22:38:44.270Z",
      }),
    async (calls) => {
      const { context, getWrittenResources } = createModelTestContext({
        globalArgs,
      });
      await model.methods.get_collective.execute({}, context as never);
      assertEquals(
        calls[0].url,
        "https://swamp-club.com/api/v1/collectives/twonines",
      );
      const written = getWrittenResources()[0];
      assertEquals(written.name, "collective-twonines");
      assertEquals((written.data as { memberCount: number }).memberCount, 49);
    },
  );
});

Deno.test("list_collectives records each collective and the caller's role", async () => {
  await withFetch(
    () =>
      json({
        collectives: [
          {
            slug: "twonines",
            name: "Two Nines",
            personal: false,
            private: true,
            role: "owner",
          },
        ],
        total: 1,
      }),
    async (calls) => {
      const { context, getWrittenResources } = createModelTestContext({
        globalArgs,
      });
      await model.methods.list_collectives.execute({}, context as never);
      assertEquals(calls[0].url, "https://swamp-club.com/api/v1/collectives");
      const data = getWrittenResources()[0].data as { total: number };
      assertEquals(data.total, 1);
    },
  );
});

Deno.test("list_invitations keeps null usernames and emails", async () => {
  await withFetch(
    () =>
      json({
        invitations: [
          {
            invitationId: "i1",
            username: "invitee",
            email: null,
            role: "member",
          },
          { invitationId: "i2", username: null, email: null, role: "admin" },
        ],
        total: 2,
      }),
    async (calls) => {
      const { context, getWrittenResources } = createModelTestContext({
        globalArgs,
      });
      await model.methods.list_invitations.execute({}, context as never);
      assertEquals(
        calls[0].url,
        "https://swamp-club.com/api/v1/collectives/twonines/invitations",
      );
      const written = getWrittenResources()[0];
      assertEquals(written.name, "invitations-twonines");
      assertEquals((written.data as { total: number }).total, 2);
    },
  );
});

// Shape captured from a live GET /collectives/{slug}/extensions (field names
// and types only; values are synthetic).
const ext = (n: number) => ({
  name: `@example/ext-${n}`,
  description: "An example extension",
  latestVersion: "2026.12.24.1",
  license: n % 2 ? null : "Apache-2.0",
  repository: n % 3 ? "https://example.com/repo" : null,
  platforms: [],
  labels: ["example"],
  pullCount: n,
  private: true,
  yanked: false,
  createdAt: "2026-12-01T00:00:00.000Z",
  updatedAt: "2026-12-24T00:00:00.000Z",
});
const page = (offset: number, rows: unknown[], total: number) =>
  json({ extensions: rows, limit: 100, offset, total });

Deno.test("list_extensions pages until it has every extension", async () => {
  await withFetch((call) => {
    const offset = Number(new URL(call.url).searchParams.get("offset"));
    return offset === 0
      ? page(0, Array.from({ length: 100 }, (_, i) => ext(i)), 102)
      : page(offset, [ext(100), ext(101)], 102);
  }, async (calls) => {
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs,
    });
    await model.methods.list_extensions.execute({}, context as never);
    assertEquals(calls.length, 2);
    assertEquals(new URL(calls[1].url).searchParams.get("offset"), "100");
    const written = getWrittenResources()[0];
    model.resources.extensions.schema.parse(written.data);
    const data = written.data as { total: number; extensions: unknown[] };
    assertEquals(data.total, 102);
    assertEquals(data.extensions.length, 102);
  });
});

Deno.test("list_extensions fails instead of defaulting a renamed field", async () => {
  await withFetch(
    () => page(0, [{ name: "@example/x", version: "1", isPrivate: true }], 1),
    async () => {
      const { context, getWrittenResources } = createModelTestContext({
        globalArgs,
      });
      await assertRejects(
        () => model.methods.list_extensions.execute({}, context as never),
        Error,
        "unexpected shape",
      );
      assertEquals(getWrittenResources().length, 0);
    },
  );
});

Deno.test("list_extensions refuses a server that ignores offset", async () => {
  await withFetch(
    () => page(0, Array.from({ length: 100 }, (_, i) => ext(i)), 150),
    async () => {
      const { context, getWrittenResources } = createModelTestContext({
        globalArgs,
      });
      await assertRejects(
        () => model.methods.list_extensions.execute({}, context as never),
        Error,
        "asked for offset 100",
      );
      assertEquals(getWrittenResources().length, 0);
    },
  );
});

Deno.test("list_extensions refuses a row repeated across pages", async () => {
  await withFetch((call) => {
    const offset = Number(new URL(call.url).searchParams.get("offset"));
    return offset === 0
      ? page(0, [ext(0), ext(1)], 3)
      : page(offset, [ext(1)], 3);
  }, async () => {
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs,
    });
    await assertRejects(
      () => model.methods.list_extensions.execute({}, context as never),
      Error,
      "saw @example/ext-1 on two pages",
    );
    assertEquals(getWrittenResources().length, 0);
  });
});

Deno.test("list_extensions refuses a total that changes between pages", async () => {
  // ext-5 is removed after page 1: page 2 shifts left, so ext-100 is skipped
  // while the unique count still matches the new total.
  await withFetch((call) => {
    const offset = Number(new URL(call.url).searchParams.get("offset"));
    return offset === 0
      ? page(0, Array.from({ length: 100 }, (_, i) => ext(i)), 150)
      : page(offset, Array.from({ length: 49 }, (_, i) => ext(101 + i)), 149);
  }, async () => {
    const { context, getWrittenResources } = createModelTestContext({
      globalArgs,
    });
    await assertRejects(
      () => model.methods.list_extensions.execute({}, context as never),
      Error,
      "total change from 150 to 149",
    );
    assertEquals(getWrittenResources().length, 0);
  });
});

Deno.test("list_extensions names the offset when a page comes back empty early", async () => {
  await withFetch((call) => {
    const offset = Number(new URL(call.url).searchParams.get("offset"));
    return offset === 0 ? page(0, [ext(0), ext(1)], 5) : page(offset, [], 5);
  }, async () => {
    const { context } = createModelTestContext({ globalArgs });
    await assertRejects(
      () => model.methods.list_extensions.execute({}, context as never),
      Error,
      "empty page at offset 2 with 2 of 5",
    );
  });
});

Deno.test("transfer_ownership refuses without the collective slug as confirm", async () => {
  await withFetch(() => json(roster), async (calls) => {
    const { context } = createModelTestContext({ globalArgs });
    await assertRejects(
      () =>
        model.methods.transfer_ownership.execute(
          { username: "second", confirm: "yes" },
          context as never,
        ),
      Error,
      'confirm must equal the collective slug "twonines"',
    );
    assertEquals(calls.length, 0);
  });
});

Deno.test("transfer_ownership refuses a non-member before posting", async () => {
  await withFetch(() => json(roster), async (calls) => {
    const { context } = createModelTestContext({ globalArgs });
    await assertRejects(
      () =>
        model.methods.transfer_ownership.execute(
          { username: "stranger", confirm: "twonines" },
          context as never,
        ),
      Error,
      "stranger is not a member of twonines",
    );
    assertEquals(calls.every((c) => c.method === "GET"), true);
  });
});

Deno.test("transfer_ownership refuses the current owner before posting", async () => {
  await withFetch(() => json(roster), async (calls) => {
    const { context } = createModelTestContext({ globalArgs });
    await assertRejects(
      () =>
        model.methods.transfer_ownership.execute(
          { username: "webframp", confirm: "twonines" },
          context as never,
        ),
      Error,
      "already owns",
    );
    assertEquals(calls.every((c) => c.method === "GET"), true);
  });
});

Deno.test("transfer_ownership strips a leading @ and records previous owners", async () => {
  assertEquals(
    model.methods.transfer_ownership.arguments.parse({
      username: "@second",
      confirm: "twonines",
    }).username,
    "second",
  );
  await withFetch(
    (call) =>
      call.method === "POST"
        ? json({ owner: { username: "second" } })
        : json(roster),
    async (calls) => {
      const { context, getWrittenResources } = createModelTestContext({
        globalArgs,
      });
      await model.methods.transfer_ownership.execute(
        { username: "Second", confirm: "twonines" },
        context as never,
      );
      const post = calls.find((c) => c.method === "POST")!;
      assertEquals(
        post.url,
        "https://swamp-club.com/api/v1/collectives/twonines/owner",
      );
      assertEquals(post.body, JSON.stringify({ username: "second" }));
      const data = getWrittenResources()[0].data as {
        previousOwners: string[];
        newOwner: string;
        response: Record<string, unknown>;
      };
      assertEquals(data.previousOwners, ["webframp"]);
      // Named by the new owner's id, never a timestamp.
      assertEquals(getWrittenResources()[0].name, "ownership-twonines-u2");
      assertEquals(data.newOwner, "second");
      assertEquals(data.response, { owner: { username: "second" } });
    },
  );
});

Deno.test("transfer_ownership records a non-JSON success body as text", async () => {
  await withFetch(
    (call) =>
      call.method === "POST"
        ? new Response("ok", { status: 200 })
        : json(roster),
    async () => {
      const { context, getWrittenResources } = createModelTestContext({
        globalArgs,
      });
      await model.methods.transfer_ownership.execute(
        { username: "third", confirm: "twonines" },
        context as never,
      );
      const data = getWrittenResources()[0].data as {
        response: Record<string, unknown>;
      };
      assertEquals(data.response, { body: "ok" });
    },
  );
});
