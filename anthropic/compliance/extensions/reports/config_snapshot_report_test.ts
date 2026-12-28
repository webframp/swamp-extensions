// Config Snapshot Report Tests
// SPDX-License-Identifier: Apache-2.0

import { assertEquals, assertStringIncludes } from "jsr:@std/assert@1.0.19";
import { createReportTestContext } from "@swamp-club/swamp-testing";
import { report } from "./config_snapshot_report.ts";

const MODEL_TYPE = "@webframp/anthropic/compliance";
const MODEL_ID = "claude-compliance-id";

// deno-lint-ignore no-explicit-any
function artifact(dataName: string, content: Record<string, unknown>): any {
  const bytes = new TextEncoder().encode(JSON.stringify(content));
  return {
    modelType: MODEL_TYPE,
    modelId: MODEL_ID,
    data: {
      name: dataName,
      kind: "resource",
      dataId: `data-${dataName}`,
      version: 1,
      size: bytes.length,
      contentType: "application/json",
    },
    content: bytes,
  };
}

function createContext(
  // deno-lint-ignore no-explicit-any
  dataArtifacts: any[] = [],
  modelType: string = MODEL_TYPE,
) {
  const { context } = createReportTestContext({
    scope: "method",
    modelType,
    modelId: MODEL_ID,
    methodName: "sync_effective_settings",
    executionStatus: "succeeded",
    globalArgs: { orgId: "org-123" },
    methodArgs: {},
    dataHandles: [],
    dataArtifacts,
  });
  return context;
}

// ============================================================
// Export structure
// ============================================================

Deno.test("report has correct name", () => {
  assertEquals(report.name, "@webframp/compliance-config-snapshot");
});

Deno.test("report has method scope", () => {
  assertEquals(report.scope, "method");
});

// ============================================================
// Skip behavior: non-compliance model
// ============================================================

Deno.test("skips report for a non-compliance model type", async () => {
  const context = createContext([], "@webframp/aws/ec2");
  // deno-lint-ignore no-explicit-any
  const result = await report.execute(context as any);
  assertEquals(result.json.skipped, true);
  assertEquals(result.json.reason, "not-compliance-model");
});

// ============================================================
// Aggregation: all specs present
// ============================================================

Deno.test("aggregates effectiveSettings, roles, groups, organizations, and user count", async () => {
  const context = createContext([
    artifact("effectiveSettings", {
      orgId: "org-123",
      settings: [
        { name: "sso_enabled", value: true },
        { name: "ip_allowlist_enabled", value: false },
      ],
      count: 2,
      fetchedAt: "2026-07-10T00:00:00.000Z",
    }),
    artifact("roles", {
      orgId: "org-123",
      roles: [
        { id: "role_2", name: "user", description: "Standard access" },
        { id: "role_1", name: "admin", description: "Full access" },
      ],
      count: 2,
      has_more: false,
      fetchedAt: "2026-07-12T00:00:00.000Z",
    }),
    artifact("groups", {
      orgId: "org-123",
      groups: [
        {
          id: "grp_1",
          name: "Engineering",
          description: "Eng team",
          member_count: 12,
        },
      ],
      count: 1,
      has_more: false,
      fetchedAt: "2026-07-11T00:00:00.000Z",
    }),
    artifact("all", {
      organizations: [
        { id: "org-123", name: "Acme Corp", type: "enterprise" },
      ],
      count: 1,
      fetchedAt: "2026-07-09T00:00:00.000Z",
    }),
    artifact("users", {
      orgId: "org-123",
      users: [
        {
          id: "user_1",
          email: "alice@example.com",
          name: "Alice",
          role: "primary_owner",
          created_at: "2025-01-01T00:00:00Z",
        },
      ],
      count: 483,
      has_more: false,
      fetchedAt: "2026-07-16T00:00:00.000Z",
    }),
  ]);

  // deno-lint-ignore no-explicit-any
  const result = await report.execute(context as any);

  assertEquals(result.json.orgId, "org-123");
  assertEquals(result.json.effectiveSettings, {
    settings: [
      { name: "ip_allowlist_enabled", value: false },
      { name: "sso_enabled", value: true },
    ],
  });
  assertEquals(result.json.roles, [
    { id: "role_1", name: "admin", description: "Full access" },
    { id: "role_2", name: "user", description: "Standard access" },
  ]);
  assertEquals(result.json.groups, [
    {
      id: "grp_1",
      name: "Engineering",
      description: "Eng team",
      member_count: 12,
    },
  ]);
  assertEquals(result.json.organizations, [
    { id: "org-123", name: "Acme Corp", type: "enterprise" },
  ]);
  assertEquals(result.json.directoryUserCount, {
    count: 483,
    asOf: "2026-07-16T00:00:00.000Z",
  });
  assertEquals(result.json.capturedAt, "2026-07-16T00:00:00.000Z");
  assertStringIncludes(result.markdown, "Config Snapshot");
});

// ============================================================
// Privacy: never expose the users roster
// ============================================================

Deno.test("never includes the raw users array, only the count", async () => {
  const context = createContext([
    artifact("users", {
      orgId: "org-123",
      users: [
        { id: "user_1", email: "alice@example.com", name: "Alice" },
      ],
      count: 1,
      has_more: false,
      fetchedAt: "2026-07-16T00:00:00.000Z",
    }),
  ]);

  // deno-lint-ignore no-explicit-any
  const result = await report.execute(context as any);

  assertEquals(result.json.users, undefined);
  assertEquals(result.json.directoryUserCount, {
    count: 1,
    asOf: "2026-07-16T00:00:00.000Z",
  });
  const asString = JSON.stringify(result.json);
  assertEquals(asString.includes("alice@example.com"), false);
  assertEquals(result.markdown.includes("alice@example.com"), false);
  assertEquals(result.markdown.includes("Alice"), false);
});

Deno.test("marks the directory user count truncated when more users remain", async () => {
  const context = createContext([
    artifact("users", {
      orgId: "org-123",
      users: [],
      count: 20000,
      has_more: true,
      fetchedAt: "2026-07-16T00:00:00.000Z",
    }),
  ]);

  // deno-lint-ignore no-explicit-any
  const result = await report.execute(context as any);

  assertEquals(result.json.directoryUserCount, {
    count: 20000,
    asOf: "2026-07-16T00:00:00.000Z",
    truncated: true,
  });
});

Deno.test("flags roles and groups truncated only when has_more is true", async () => {
  const context = createContext([
    artifact("roles", {
      orgId: "org-123",
      roles: [{ id: "r1", name: "A" }],
      count: 1,
      has_more: true,
      fetchedAt: "2026-07-16T00:00:00.000Z",
    }),
    artifact("groups", {
      orgId: "org-123",
      groups: [{ id: "g1", name: "A" }],
      count: 1,
      has_more: false,
      fetchedAt: "2026-07-16T00:00:00.000Z",
    }),
  ]);

  // deno-lint-ignore no-explicit-any
  const result = await report.execute(context as any);

  assertEquals(Array.isArray(result.json.roles), true);
  assertEquals(result.json.rolesTruncated, true);
  assertEquals(Array.isArray(result.json.groups), true);
  assertEquals(result.json.groupsTruncated, undefined);
});

// ============================================================
// Resilience: malformed spec data doesn't crash the whole report
// ============================================================

Deno.test("omits a spec whose array field is malformed instead of throwing", async () => {
  const context = createContext([
    artifact("effectiveSettings", {
      orgId: "org-123",
      settings: [{ name: "sso_enabled", value: true }],
      count: 1,
      fetchedAt: "2026-07-10T00:00:00.000Z",
    }),
    // Malformed: "roles" should be an array, but isn't.
    artifact("roles", {
      orgId: "org-123",
      roles: "not-an-array",
      count: 0,
      has_more: false,
      fetchedAt: "2026-07-12T00:00:00.000Z",
    }),
  ]);

  // deno-lint-ignore no-explicit-any
  const result = await report.execute(context as any);

  assertEquals(result.json.roles, undefined);
  assertEquals(result.json.effectiveSettings, {
    settings: [{ name: "sso_enabled", value: true }],
  });
});

// ============================================================
// Missing specs are omitted, not fabricated
// ============================================================

Deno.test("omits specs that have never been synced", async () => {
  const context = createContext([
    artifact("effectiveSettings", {
      orgId: "org-123",
      settings: [{ name: "sso_enabled", value: true }],
      count: 1,
      fetchedAt: "2026-07-10T00:00:00.000Z",
    }),
  ]);

  // deno-lint-ignore no-explicit-any
  const result = await report.execute(context as any);

  assertEquals(result.json.roles, undefined);
  assertEquals(result.json.groups, undefined);
  assertEquals(result.json.organizations, undefined);
  assertEquals(result.json.directoryUserCount, undefined);
  assertEquals(result.json.capturedAt, "2026-07-10T00:00:00.000Z");
});

// ============================================================
// Security posture
// ============================================================

function postureControl(
  id: string,
  rating: string,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id,
    display_name: `Control ${id}`,
    section: "identity_access",
    setting_name: id,
    status: rating,
    rating,
    current_value: "Off",
    desired_state: "On",
    attestation: null,
    ...overrides,
  };
}

Deno.test("includes posture controls sorted by id, without attester IDs or evaluatedAt", async () => {
  const context = createContext([
    artifact("securityPosture", {
      orgId: "org-123",
      evaluatedAt: "2026-12-17T18:00:00.000Z",
      commentsStatus: "unavailable",
      controls: [
        postureControl("sso_claude_ai_enforced", "failed"),
        postureControl("claude_code_bash_sandbox", "not_attested", {
          setting_name: null,
          current_value: null,
          desired_state: null,
          attestation: {
            state: "review_due",
            attested_at: "2026-11-01T00:00:00Z",
            attested_by: { type: "user", user_id: "user_secret" },
          },
        }),
      ],
      count: 2,
      fetchedAt: "2026-12-17T18:00:01.000Z",
    }),
  ]);

  // deno-lint-ignore no-explicit-any
  const result = await report.execute(context as any);

  assertEquals(result.json.securityPosture, {
    commentsStatus: "unavailable",
    controls: [
      {
        id: "claude_code_bash_sandbox",
        display_name: "Control claude_code_bash_sandbox",
        section: "identity_access",
        setting_name: null,
        status: "not_attested",
        rating: "not_attested",
        current_value: null,
        desired_state: null,
        attestation: {
          state: "review_due",
          attested_at: "2026-11-01T00:00:00Z",
        },
      },
      {
        id: "sso_claude_ai_enforced",
        display_name: "Control sso_claude_ai_enforced",
        section: "identity_access",
        setting_name: "sso_claude_ai_enforced",
        status: "failed",
        rating: "failed",
        current_value: "Off",
        desired_state: "On",
        attestation: null,
      },
    ],
  });
  assertEquals(JSON.stringify(result.json).includes("user_secret"), false);
  assertEquals(JSON.stringify(result.json).includes("evaluatedAt"), false);
  assertEquals(result.json.capturedAt, "2026-12-17T18:00:01.000Z");
});

Deno.test("summarises posture ratings and lists every control not passed or descriptive", async () => {
  const context = createContext([
    artifact("securityPosture", {
      orgId: "org-123",
      evaluatedAt: null,
      commentsStatus: null,
      controls: [
        postureControl("b_passed", "passed"),
        postureControl("c_descriptive", "descriptive"),
        postureControl("d_failed", "failed"),
        postureControl("a_new", "needs_review"),
      ],
      count: 4,
      fetchedAt: "2026-12-17T18:00:01.000Z",
    }),
  ]);

  // deno-lint-ignore no-explicit-any
  const result = await report.execute(context as any);

  assertStringIncludes(
    result.markdown,
    "- Security posture controls: 4 (1 failed, 1 passed, 1 descriptive, 1 needs_review)",
  );
  assertStringIncludes(result.markdown, "  - needs_review: a_new");
  assertStringIncludes(result.markdown, "  - failed: d_failed");
  assertEquals(result.markdown.includes("b_passed"), false);
  assertEquals(result.markdown.includes("c_descriptive"), false);
  assertEquals(
    (result.json.securityPosture as { commentsStatus: unknown })
      .commentsStatus,
    null,
  );
});

Deno.test("omits a posture with an empty or malformed controls array", async () => {
  for (const controls of [[], "not-an-array", undefined]) {
    const context = createContext([
      artifact("securityPosture", {
        orgId: "org-123",
        controls,
        count: 0,
        fetchedAt: "2026-12-17T18:00:01.000Z",
      }),
    ]);
    // deno-lint-ignore no-explicit-any
    const result = await report.execute(context as any);
    assertEquals(result.json.securityPosture, undefined);
    assertEquals(result.markdown.includes("Security posture"), false);
  }
});

Deno.test("takes orgId from the posture when no other spec has one", async () => {
  const { context } = createReportTestContext({
    scope: "method",
    modelType: MODEL_TYPE,
    modelId: MODEL_ID,
    methodName: "sync_security_posture",
    executionStatus: "succeeded",
    globalArgs: {},
    methodArgs: {},
    dataHandles: [],
    dataArtifacts: [
      artifact("securityPosture", {
        orgId: "org-posture",
        controls: [postureControl("x", "passed")],
        count: 1,
        fetchedAt: "2026-12-17T18:00:01.000Z",
      }),
    ],
  });
  // deno-lint-ignore no-explicit-any
  const result = await report.execute(context as any);
  assertEquals(result.json.orgId, "org-posture");
});

Deno.test("omits a posture with a bad control entry but keeps every other section", async () => {
  const bad: unknown[] = [
    null,
    { ...postureControl("x", "passed"), id: undefined },
    { ...postureControl("x", "passed"), id: "" },
    { ...postureControl("x", "passed"), rating: 3 },
    "control",
    [],
  ];
  for (const entry of bad) {
    const { context, warnings } = withRecordingLogger(createContext([
      artifact("effectiveSettings", {
        orgId: "org-123",
        settings: [{ name: "sso_enabled", value: true }],
        fetchedAt: "2026-12-17T10:00:00.000Z",
      }),
      artifact("securityPosture", {
        orgId: "org-123",
        controls: [postureControl("ok", "failed"), entry],
        fetchedAt: "2026-12-17T18:00:01.000Z",
      }),
    ]));
    // deno-lint-ignore no-explicit-any
    const result = await report.execute(context as any);
    assertEquals(result.json.securityPosture, undefined);
    assertEquals(result.json.effectiveSettings, {
      settings: [{ name: "sso_enabled", value: true }],
    });
    // The omitted posture's fetchedAt does not count toward capturedAt.
    assertEquals(result.json.capturedAt, "2026-12-17T10:00:00.000Z");
    assertEquals(
      warnings.map((w) => [w.dataName, w.field, w.index, w.problem]),
      [[
        "securityPosture",
        "controls",
        1,
        "is not an object with a non-empty id and rating",
      ]],
    );
  }
});

function withRecordingLogger(
  // deno-lint-ignore no-explicit-any
  context: any,
): { context: unknown; warnings: Array<Record<string, unknown>> } {
  const warnings: Array<Record<string, unknown>> = [];
  return {
    context: {
      ...context,
      logger: {
        warn: (_msg: string, props: Record<string, unknown>) => {
          warnings.push(props);
        },
      },
    },
    warnings,
  };
}

Deno.test("omits only a list section with a non-object entry, and warns naming it", async () => {
  const { context, warnings } = withRecordingLogger(createContext([
    artifact("effectiveSettings", {
      orgId: "org-123",
      settings: [{ name: "sso_enabled", value: true }],
      fetchedAt: "2026-07-10T00:00:00.000Z",
    }),
    artifact("roles", {
      orgId: "org-123",
      roles: [{ id: "role_1", name: "admin", description: null }, null],
      fetchedAt: "2026-07-10T00:00:00.000Z",
    }),
    artifact("groups", {
      orgId: "org-123",
      groups: [{
        id: "grp_1",
        name: "Eng",
        description: null,
        member_count: 1,
      }],
      fetchedAt: "2026-07-11T00:00:00.000Z",
    }),
    artifact("all", {
      organizations: [{ id: "org-1", name: "A", type: null }, "org-2"],
      fetchedAt: "2026-07-10T00:00:00.000Z",
    }),
  ]));
  // deno-lint-ignore no-explicit-any
  const result = await report.execute(context as any);
  assertEquals(result.json.roles, undefined);
  assertEquals(result.json.organizations, undefined);
  assertEquals(result.json.effectiveSettings, {
    settings: [{ name: "sso_enabled", value: true }],
  });
  assertEquals(result.json.groups, [
    { id: "grp_1", name: "Eng", description: null, member_count: 1 },
  ]);
  assertEquals(result.json.capturedAt, "2026-07-11T00:00:00.000Z");
  assertEquals(
    warnings.map((w) => [w.dataName, w.field, w.index, w.problem]),
    [
      ["roles", "roles", 1, "is not an object"],
      ["all", "organizations", 1, "is not an object"],
    ],
  );
});

Deno.test("keeps entries whose name is empty or missing, as the model stores them", async () => {
  const { context, warnings } = withRecordingLogger(createContext([
    artifact("effectiveSettings", {
      orgId: "org-123",
      settings: [{ name: "sso", value: true }, { value: false }, {
        name: "",
        value: null,
      }],
      fetchedAt: "2026-07-10T00:00:00.000Z",
    }),
    artifact("roles", {
      orgId: "org-123",
      roles: [{ id: "r2", name: "admin", description: null }, {
        id: "r1",
        name: "",
        description: null,
      }],
      fetchedAt: "2026-07-10T00:00:00.000Z",
    }),
    artifact("groups", {
      orgId: "org-123",
      groups: [{ id: "g1", description: null, member_count: 0 }, {
        id: "g2",
        name: "Eng",
        description: null,
        member_count: 1,
      }],
      fetchedAt: "2026-07-10T00:00:00.000Z",
    }),
    artifact("all", {
      organizations: [{ id: "o1", name: "", type: null }],
      fetchedAt: "2026-07-10T00:00:00.000Z",
    }),
  ]));
  // deno-lint-ignore no-explicit-any
  const result = await report.execute(context as any);
  assertEquals(result.json.effectiveSettings, {
    settings: [{ value: false }, { name: "", value: null }, {
      name: "sso",
      value: true,
    }],
  });
  assertEquals(result.json.roles, [
    { id: "r1", name: "", description: null },
    { id: "r2", name: "admin", description: null },
  ]);
  assertEquals(result.json.groups, [
    { id: "g1", description: null, member_count: 0 },
    { id: "g2", name: "Eng", description: null, member_count: 1 },
  ]);
  assertEquals(result.json.organizations, [{ id: "o1", name: "", type: null }]);
  assertEquals(warnings, []);
});

Deno.test("exports attestations that are null, partial, or not objects safely", async () => {
  const context = createContext([
    artifact("securityPosture", {
      orgId: "org-123",
      controls: [
        postureControl("a_null_by", "passed", {
          attestation: {
            state: "in_force",
            attested_at: "2026-11-01T00:00:00Z",
            attested_by: null,
          },
        }),
        postureControl("b_partial", "passed", { attestation: {} }),
        postureControl("c_string", "passed", { attestation: "yes" }),
        postureControl("d_array", "passed", { attestation: [] }),
        postureControl("e_missing", "passed", {
          attestation: undefined,
          display_name: undefined,
          section: undefined,
          status: undefined,
          setting_name: undefined,
          current_value: undefined,
          desired_state: undefined,
        }),
      ],
      fetchedAt: "2026-12-17T18:00:01.000Z",
    }),
  ]);
  // deno-lint-ignore no-explicit-any
  const result = await report.execute(context as any);
  const controls = (result.json.securityPosture as {
    controls: Array<Record<string, unknown>>;
  }).controls;
  assertEquals(controls.map((c) => c.attestation), [
    { state: "in_force", attested_at: "2026-11-01T00:00:00Z" },
    { state: null, attested_at: null },
    null,
    null,
    null,
  ]);
  // Every field stays present as null, so a missing value never makes a
  // key disappear from the git-tracked export.
  assertEquals(Object.keys(controls[4]).sort(), [
    "attestation",
    "current_value",
    "desired_state",
    "display_name",
    "id",
    "rating",
    "section",
    "setting_name",
    "status",
  ]);
  assertEquals(controls[4].display_name, null);
  assertEquals(controls[4].section, null);
  assertEquals(controls[4].status, null);
  assertEquals(controls[4].setting_name, null);
  assertEquals(controls[4].current_value, null);
  assertEquals(controls[4].desired_state, null);
});

Deno.test("prefers the settings orgId over the posture orgId", async () => {
  const context = createContext([
    artifact("effectiveSettings", {
      orgId: "org-settings",
      settings: [],
      fetchedAt: "2026-12-17T19:00:00.000Z",
    }),
    artifact("securityPosture", {
      orgId: "org-posture",
      controls: [postureControl("x", "passed")],
      fetchedAt: "2026-12-17T18:00:01.000Z",
    }),
  ]);
  // deno-lint-ignore no-explicit-any
  const result = await report.execute(context as any);
  assertEquals(result.json.orgId, "org-settings");
  // The newer settings fetch, not the posture, sets capturedAt.
  assertEquals(result.json.capturedAt, "2026-12-17T19:00:00.000Z");
});

Deno.test("lists no controls in the markdown when every control passes", async () => {
  const context = createContext([
    artifact("securityPosture", {
      orgId: "org-123",
      controls: [
        postureControl("a", "passed"),
        postureControl("b", "descriptive"),
      ],
      fetchedAt: "2026-12-17T18:00:01.000Z",
    }),
  ]);
  // deno-lint-ignore no-explicit-any
  const result = await report.execute(context as any);
  assertStringIncludes(
    result.markdown,
    "- Security posture controls: 2 (1 passed, 1 descriptive)",
  );
  assertEquals(result.markdown.includes("\n  - "), false);
});
