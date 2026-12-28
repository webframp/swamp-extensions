// GCP Access Diff Report Tests
// SPDX-License-Identifier: Apache-2.0

import {
  assertEquals,
  assertNotMatch,
  assertStringIncludes,
} from "jsr:@std/assert@1.0.19";
import { createReportTestContext } from "@swamp-club/swamp-testing";
import { renderDiff, renderGrant, report } from "./access_diff_report.ts";

const DIFF = {
  reference: "ref@example.org",
  candidate: "new@example.org",
  generatedAt: "2026-11-10T12:00:00.000Z",
  complete: true,
  warnings: [] as string[],
  groups: {
    missing: [
      { email: "dev@example.org", name: "Developers", depth: 1 },
      { email: "all-staff@example.org", name: "All staff", depth: 2 },
    ],
    extra: [{ email: "all@example.org", name: "Everyone", depth: 1 }],
  },
  workspaceRoles: {
    missing: [
      {
        roleId: "r1",
        roleName: "Groups Admin",
        scopeType: "CUSTOMER",
        orgUnitId: null,
        assignedToGroup: "dev@example.org",
      },
      {
        roleId: "r2",
        roleName: "Help Desk",
        scopeType: "ORG_UNIT",
        orgUnitId: "ou-7",
        assignedToGroup: null,
      },
    ],
    missingNotCoveredByGroups: [
      {
        roleId: "r2",
        roleName: "Help Desk",
        scopeType: "ORG_UNIT",
        orgUnitId: "ou-7",
        assignedToGroup: null,
      },
    ],
    extra: [],
  },
  gcpBindings: {
    missing: [
      {
        role: "roles/viewer",
        resource: "//cloudresourcemanager.googleapis.com/organizations/1",
        condition: null,
        resolvedBy: "group:dev@example.org",
      },
      {
        role: "roles/editor",
        resource: "//cloudresourcemanager.googleapis.com/projects/2",
        condition: "a | b",
        resolvedBy: "direct-binding",
      },
    ],
    missingNotCoveredByGroups: [
      {
        role: "roles/editor",
        resource: "//cloudresourcemanager.googleapis.com/projects/2",
        condition: "a | b",
        resolvedBy: "direct-binding",
      },
    ],
    extra: [],
  },
  denyPolicies: { referenceOnly: ["policies/p1"], candidateOnly: [] },
  remediation: [
    {
      action: "add-to-group",
      target: "dev@example.org",
      detail: "Add new@example.org to dev@example.org",
      swampType: "@swamp/gcp/admin/members",
      swampMethod: "create",
    },
    {
      action: "review",
      target: "//storage.googleapis.com/b",
      detail: "Grant roles/storage.admin",
      swampType: null,
      swampMethod: null,
    },
  ],
};

Deno.test("renderDiff lays out each section", () => {
  const md = renderDiff(DIFF);
  assertStringIncludes(md, "# Access gap: new@example.org vs ref@example.org");
  assertStringIncludes(md, "## Groups to join");
  assertStringIncludes(md, "| dev@example.org | Developers |");
  assertStringIncludes(md, "Groups Admin (customer) | dev@example.org");
  assertStringIncludes(
    md,
    "Help Desk (org unit ou-7) | needs a direct assignment",
  );
  assertStringIncludes(md, "join dev@example.org");
  assertStringIncludes(md, "| direct binding |");
  assertStringIncludes(md, "@swamp/gcp/admin/members create");
  assertStringIncludes(md, "## Deny policies that differ");
  assertStringIncludes(md, "## Access only the candidate has");
});

Deno.test("renderDiff counts and lists only the direct groups as needing a grant", () => {
  const md = renderDiff(DIFF);
  // Two groups are missing, but joining dev@ restores all-staff@ too.
  assertStringIncludes(md, "| Workspace groups | 2 | 1 | 1 |");
  assertStringIncludes(md, "| dev@example.org | Developers |");
  assertNotMatch(md, /\| all-staff@example\.org \| All staff \|/);
});

Deno.test("renderDiff escapes pipes in table cells", () => {
  assertStringIncludes(renderDiff(DIFF), "a \\| b");
});

Deno.test("renderDiff warns when the data is incomplete", () => {
  const md = renderDiff({
    ...DIFF,
    complete: false,
    warnings: ["new@example.org: groups is denied (scope)"],
  });
  assertStringIncludes(md, "**Incomplete data.**");
  assertStringIncludes(md, "new@example.org: groups is denied (scope)");
});

Deno.test("renderDiff omits optional sections when empty", () => {
  const md = renderDiff({
    ...DIFF,
    groups: { missing: [], extra: [] },
    workspaceRoles: { missing: [], missingNotCoveredByGroups: [], extra: [] },
    gcpBindings: { missing: [], missingNotCoveredByGroups: [], extra: [] },
    denyPolicies: { referenceOnly: [], candidateOnly: [] },
    remediation: [],
  });
  assertNotMatch(md, /Deny policies that differ/);
  assertNotMatch(md, /Access only the candidate has/);
  assertStringIncludes(md, "_None._");
});

function contextWith(
  overrides: { methodName: string; executionStatus: string; withData: boolean },
) {
  const content = new TextEncoder().encode(JSON.stringify(DIFF));
  const handle = {
    name: "access_diff-x",
    specName: "access_diff",
    kind: "resource" as const,
    dataId: "d1",
    version: 1,
    size: content.length,
    tags: { type: "resource", specName: "access_diff" },
    metadata: {
      contentType: "application/json",
      lifetime: "30d" as const,
      garbageCollection: 10,
      streaming: false,
      tags: { type: "resource", specName: "access_diff" },
      ownerDefinition: {
        ownerType: "model-method" as const,
        ownerRef: "diff_principals",
      },
    },
  };
  return createReportTestContext({
    scope: "method",
    modelType: "@webframp/gcp/access-audit",
    modelId: "gcp-access",
    methodName: overrides.methodName,
    executionStatus: overrides.executionStatus as "succeeded" | "failed",
    dataHandles: overrides.withData ? [handle] : [],
    dataArtifacts: overrides.withData
      ? [{
        modelType: "@webframp/gcp/access-audit",
        modelId: "gcp-access",
        data: {
          name: handle.name,
          kind: "resource",
          dataId: "d1",
          version: 1,
          size: content.length,
          contentType: "application/json",
          attributes: DIFF,
        },
        content,
      }]
      : [],
  }).context as unknown as Parameters<typeof report.execute>[0];
}

Deno.test("report renders the diff written by diff_principals", async () => {
  const result = await report.execute(
    contextWith({
      methodName: "diff_principals",
      executionStatus: "succeeded",
      withData: true,
    }),
  );
  assertStringIncludes(result.markdown, "# Access gap: new@example.org");
  assertEquals(result.json.missingGroups, 2);
  assertEquals(result.json.groupsToJoin, 1);
  assertEquals(result.json.missingWorkspaceRoles, 2);
  assertEquals(result.json.missingBindings, 2);
  assertEquals(result.json.steps, 2);
  assertEquals(result.json.complete, true);
});

Deno.test("report ignores methods other than diff_principals", async () => {
  const result = await report.execute(
    contextWith({
      methodName: "collect_groups",
      executionStatus: "succeeded",
      withData: false,
    }),
  );
  assertEquals(result.json, { applicable: false });
});

Deno.test("report says so when diff_principals failed", async () => {
  const result = await report.execute(
    contextWith({
      methodName: "diff_principals",
      executionStatus: "failed",
      withData: false,
    }),
  );
  assertStringIncludes(result.markdown, "failed");
  assertEquals(result.json.diff, undefined);
});

Deno.test("report handles a successful run that wrote no diff", async () => {
  const result = await report.execute(
    contextWith({
      methodName: "diff_principals",
      executionStatus: "succeeded",
      withData: false,
    }),
  );
  assertStringIncludes(result.markdown, "wrote no access_diff data");
});

Deno.test("report metadata names the report and scope", () => {
  assertEquals(report.name, "@webframp/gcp/access-diff-report");
  assertEquals(report.scope, "method");
});

const GRANT = {
  reference: "ref@example.org",
  candidate: "new@example.org",
  generatedAt: "2026-11-10T12:00:00.000Z",
  dryRun: false,
  items: [
    {
      kind: "group",
      target: "dev@example.org",
      detail: "x",
      outcome: "granted",
      error: null,
    },
    {
      kind: "iam-binding",
      target: "roles/editor on p",
      detail: "x",
      outcome: "denied",
      error: "403 | nope",
    },
  ],
  summary: {
    granted: 1,
    alreadyPresent: 0,
    wouldGrant: 0,
    skipped: 0,
    denied: 1,
    failed: 0,
  },
};

Deno.test("renderGrant shows the outcome of each grant", () => {
  const md = renderGrant(GRANT);
  assertStringIncludes(
    md,
    "# Grants applied: new@example.org from ref@example.org",
  );
  assertStringIncludes(md, "| group | dev@example.org | granted |  |");
  assertStringIncludes(md, "denied | 403 \\| nope");
  assertStringIncludes(md, "nothing was removed");
});

Deno.test("renderGrant labels a dry run as a preview", () => {
  const md = renderGrant({ ...GRANT, dryRun: true });
  assertStringIncludes(md, "# Grant preview:");
  assertStringIncludes(md, "Nothing was changed.");
});

Deno.test("report renders the grant_result written by apply_diff", async () => {
  const content = new TextEncoder().encode(JSON.stringify(GRANT));
  const handle = {
    name: "grant_result-x",
    specName: "grant_result",
    kind: "resource" as const,
    dataId: "d2",
    version: 1,
    size: content.length,
    tags: { type: "resource", specName: "grant_result" },
    metadata: {
      contentType: "application/json",
      lifetime: "30d" as const,
      garbageCollection: 10,
      streaming: false,
      tags: { type: "resource", specName: "grant_result" },
      ownerDefinition: {
        ownerType: "model-method" as const,
        ownerRef: "apply_diff",
      },
    },
  };
  const { context } = createReportTestContext({
    scope: "method",
    modelType: "@webframp/gcp/access-audit",
    modelId: "gcp-access",
    methodName: "apply_diff",
    executionStatus: "succeeded",
    dataHandles: [handle],
    dataArtifacts: [{
      modelType: "@webframp/gcp/access-audit",
      modelId: "gcp-access",
      data: {
        name: handle.name,
        kind: "resource",
        dataId: "d2",
        version: 1,
        size: content.length,
        contentType: "application/json",
        attributes: GRANT,
      },
      content,
    }],
  });
  const result = await report.execute(
    context as unknown as Parameters<typeof report.execute>[0],
  );
  assertStringIncludes(result.markdown, "Grants applied");
  assertEquals(result.json.granted, 1);
  assertEquals(result.json.denied, 1);
  assertEquals(result.json.dryRun, false);
});

Deno.test("report says so when apply_diff wrote no grant_result", async () => {
  const { context } = createReportTestContext({
    scope: "method",
    modelType: "@webframp/gcp/access-audit",
    modelId: "gcp-access",
    methodName: "apply_diff",
    executionStatus: "failed",
    dataHandles: [],
  });
  const result = await report.execute(
    context as unknown as Parameters<typeof report.execute>[0],
  );
  assertStringIncludes(result.markdown, "wrote no grant_result data");
});

Deno.test("report says so when the stored data is not JSON", async () => {
  for (
    const [methodName, specName] of [
      ["diff_principals", "access_diff"],
      ["apply_diff", "grant_result"],
    ]
  ) {
    const content = new TextEncoder().encode("{not json");
    const handle = {
      name: `${specName}-x`,
      specName,
      kind: "resource" as const,
      dataId: "d3",
      version: 1,
      size: content.length,
      tags: { type: "resource", specName },
      metadata: {
        contentType: "application/json",
        lifetime: "30d" as const,
        garbageCollection: 10,
        streaming: false,
        tags: { type: "resource", specName },
        ownerDefinition: {
          ownerType: "model-method" as const,
          ownerRef: methodName,
        },
      },
    };
    const { context } = createReportTestContext({
      scope: "method",
      modelType: "@webframp/gcp/access-audit",
      modelId: "gcp-access",
      methodName,
      executionStatus: "succeeded",
      dataHandles: [handle],
      dataArtifacts: [{
        modelType: "@webframp/gcp/access-audit",
        modelId: "gcp-access",
        data: {
          name: handle.name,
          kind: "resource",
          dataId: "d3",
          version: 1,
          size: content.length,
          contentType: "application/json",
          attributes: {},
        },
        content,
      }],
    });
    const result = await report.execute(
      context as unknown as Parameters<typeof report.execute>[0],
    );
    assertStringIncludes(result.markdown, "is not valid JSON");
  }
});
