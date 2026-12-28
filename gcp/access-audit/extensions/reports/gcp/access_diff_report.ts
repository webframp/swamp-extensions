/**
 * Renders the result of diff_principals as a readable access gap report: what
 * a candidate principal lacks compared with a reference principal, and the
 * grants that would close the gap. Also renders what apply_diff did about it.
 *
 * @module
 */
// SPDX-License-Identifier: Apache-2.0

interface DiffGroup {
  email: string;
  name: string | null;
  /** 1 for a direct membership; deeper groups come with the one they sit in. */
  depth: number;
}

interface DiffRole {
  roleId: string;
  roleName: string | null;
  scopeType: string | null;
  orgUnitId: string | null;
  assignedToGroup: string | null;
}

interface DiffBinding {
  role: string;
  resource: string;
  condition: string | null;
  resolvedBy: string;
}

interface Remediation {
  action: string;
  target: string;
  detail: string;
  swampType: string | null;
  swampMethod: string | null;
}

interface AccessDiff {
  reference: string;
  candidate: string;
  generatedAt: string;
  complete: boolean;
  warnings: string[];
  groups: { missing: DiffGroup[]; extra: DiffGroup[] };
  workspaceRoles: {
    missing: DiffRole[];
    missingNotCoveredByGroups: DiffRole[];
    extra: DiffRole[];
  };
  gcpBindings: {
    missing: DiffBinding[];
    missingNotCoveredByGroups: DiffBinding[];
    extra: DiffBinding[];
  };
  denyPolicies: { referenceOnly: string[]; candidateOnly: string[] };
  remediation: Remediation[];
}

interface GrantItem {
  kind: string;
  target: string;
  detail: string;
  outcome: string;
  error: string | null;
}

interface GrantResult {
  reference: string;
  candidate: string;
  generatedAt: string;
  dryRun: boolean;
  items: GrantItem[];
  summary: {
    granted: number;
    alreadyPresent: number;
    wouldGrant: number;
    skipped: number;
    denied: number;
    failed: number;
  };
}

function cell(text: string | null | undefined): string {
  return (text ?? "").replaceAll("|", "\\|").replaceAll("\n", " ");
}

function table(header: string[], rows: string[][]): string {
  if (rows.length === 0) return "_None._\n";
  const lines = [
    `| ${header.join(" | ")} |`,
    `| ${header.map(() => "---").join(" | ")} |`,
    ...rows.map((r) => `| ${r.map(cell).join(" | ")} |`),
  ];
  return lines.join("\n") + "\n";
}

function roleLabel(r: DiffRole): string {
  const scope = r.scopeType === "ORG_UNIT" && r.orgUnitId
    ? `org unit ${r.orgUnitId}`
    : (r.scopeType ?? "scope unknown").toLowerCase();
  return `${r.roleName ?? r.roleId} (${scope})`;
}

/** Render a diff as markdown. Exported for tests. */
export function renderDiff(diff: AccessDiff): string {
  const out: string[] = [];
  // Joining a direct group also restores the groups it sits in, so only the
  // direct ones need a grant of their own.
  const toJoin = diff.groups.missing.filter((g) => g.depth === 1);
  out.push(`# Access gap: ${diff.candidate} vs ${diff.reference}`);
  out.push("");
  out.push(
    `Compares what **${diff.candidate}** has with what **${diff.reference}** ` +
      `has, as collected before ${diff.generatedAt}.`,
  );
  out.push("");

  if (!diff.complete) {
    out.push("> **Incomplete data.** The gaps below may be understated.");
    for (const w of diff.warnings) out.push(`> - ${w}`);
    out.push("");
  }

  out.push("## Summary");
  out.push("");
  out.push(table(["Area", "Missing", "Needs its own grant", "Extra"], [
    [
      "Workspace groups",
      String(diff.groups.missing.length),
      String(toJoin.length),
      String(diff.groups.extra.length),
    ],
    [
      "Workspace admin roles",
      String(diff.workspaceRoles.missing.length),
      String(diff.workspaceRoles.missingNotCoveredByGroups.length),
      String(diff.workspaceRoles.extra.length),
    ],
    [
      "Google Cloud IAM bindings",
      String(diff.gcpBindings.missing.length),
      String(diff.gcpBindings.missingNotCoveredByGroups.length),
      String(diff.gcpBindings.extra.length),
    ],
  ]));
  out.push(
    '"Needs its own grant" excludes access that joining the missing groups ' +
      "restores, and nested groups that joining their parent group restores.",
  );
  out.push("");

  out.push("## Groups to join");
  out.push("");
  out.push(table(
    ["Group", "Name"],
    toJoin.map((g) => [g.email, g.name ?? ""]),
  ));

  out.push("## Workspace admin roles");
  out.push("");
  out.push(table(
    ["Role", "Restored by joining"],
    diff.workspaceRoles.missing.map((r) => [
      roleLabel(r),
      r.assignedToGroup &&
        diff.groups.missing.some((g) => g.email === r.assignedToGroup)
        ? r.assignedToGroup
        : "needs a direct assignment",
    ]),
  ));

  out.push("## Google Cloud IAM bindings");
  out.push("");
  out.push(table(
    ["Role", "Resource", "Condition", "Fix"],
    diff.gcpBindings.missing.map((b) => [
      b.role,
      b.resource,
      b.condition ?? "",
      b.resolvedBy === "direct-binding"
        ? "direct binding"
        : `join ${b.resolvedBy.replace(/^group:/, "")}`,
    ]),
  ));

  out.push("## Steps to close the gap");
  out.push("");
  out.push(table(
    ["#", "Action", "Target", "Detail", "swamp"],
    diff.remediation.map((r, i) => [
      String(i + 1),
      r.action,
      r.target,
      r.detail,
      r.swampType && r.swampMethod ? `${r.swampType} ${r.swampMethod}` : "",
    ]),
  ));

  if (
    diff.denyPolicies.referenceOnly.length > 0 ||
    diff.denyPolicies.candidateOnly.length > 0
  ) {
    out.push("## Deny policies that differ");
    out.push("");
    out.push(table(
      ["Applies to", "Policy"],
      [
        ...diff.denyPolicies.referenceOnly.map((n) => [diff.reference, n]),
        ...diff.denyPolicies.candidateOnly.map((n) => [diff.candidate, n]),
      ],
    ));
  }

  const extras = diff.groups.extra.length +
    diff.workspaceRoles.extra.length + diff.gcpBindings.extra.length;
  if (extras > 0) {
    out.push("## Access only the candidate has");
    out.push("");
    out.push(
      "Nothing here is removed. Review it if the candidate should match the " +
        "reference exactly.",
    );
    out.push("");
    out.push(table(
      ["Kind", "Item"],
      [
        ...diff.groups.extra.map((g) => ["group", g.email]),
        ...diff.workspaceRoles.extra.map((r) => [
          "workspace role",
          roleLabel(r),
        ]),
        ...diff.gcpBindings.extra.map((b) => [
          "iam binding",
          `${b.role} on ${b.resource}`,
        ]),
      ],
    ));
  }
  return out.join("\n").trimEnd() + "\n";
}

/** Render an apply_diff result as markdown. Exported for tests. */
export function renderGrant(result: GrantResult): string {
  const out: string[] = [];
  out.push(
    `# ${
      result.dryRun ? "Grant preview" : "Grants applied"
    }: ${result.candidate} from ${result.reference}`,
  );
  out.push("");
  out.push(
    result.dryRun
      ? "Nothing was changed. This is what a run with dryRun false would do."
      : `Applied at ${result.generatedAt}. Grants only add access; nothing was removed.`,
  );
  out.push("");
  const s = result.summary;
  out.push(table(
    [
      "Granted",
      "Would grant",
      "Already present",
      "Skipped",
      "Denied",
      "Failed",
    ],
    [[
      String(s.granted),
      String(s.wouldGrant),
      String(s.alreadyPresent),
      String(s.skipped),
      String(s.denied),
      String(s.failed),
    ]],
  ));
  out.push("");
  out.push(table(
    ["Kind", "Target", "Outcome", "Note"],
    result.items.map((i) => [i.kind, i.target, i.outcome, i.error ?? ""]),
  ));
  return out.join("\n").trimEnd() + "\n";
}

/** Parse stored JSON, or undefined when it is not JSON. */
function parseStored<T>(raw: Uint8Array): T | undefined {
  try {
    return JSON.parse(new TextDecoder().decode(raw)) as T;
  } catch {
    return undefined;
  }
}

/** The `@webframp/gcp/access-diff-report` report, run after `diff_principals` and `apply_diff`. */
export const report = {
  name: "@webframp/gcp/access-diff-report",
  description:
    "Render the access gap between two audited principals, the steps that close it, and what apply_diff granted",
  scope: "method" as const,
  labels: ["gcp", "workspace", "iam", "access-review"],
  execute: async (context: {
    methodName: string;
    executionStatus: string;
    modelType: string;
    modelId: string;
    dataHandles: { name: string; specName: string; version: number }[];
    dataRepository: {
      getContent(
        modelType: string,
        modelId: string,
        name: string,
        version?: number,
      ): Promise<Uint8Array | null>;
    };
  }): Promise<{ markdown: string; json: Record<string, unknown> }> => {
    if (
      context.methodName !== "diff_principals" &&
      context.methodName !== "apply_diff"
    ) {
      return {
        markdown:
          `This report applies to diff_principals and apply_diff, not ${context.methodName}.\n`,
        json: { applicable: false },
      };
    }
    if (context.methodName === "apply_diff") {
      const handle = context.dataHandles.find((h) =>
        h.specName === "grant_result"
      );
      const raw = handle
        ? await context.dataRepository.getContent(
          context.modelType,
          context.modelId,
          handle.name,
          handle.version,
        )
        : null;
      if (!raw) {
        return {
          markdown: `# Grants\n\napply_diff ${context.executionStatus}; ` +
            "it wrote no grant_result data.\n",
          json: { applicable: true, executionStatus: context.executionStatus },
        };
      }
      const result = parseStored<GrantResult>(raw);
      if (!result) {
        return {
          markdown: `# Grants\n\nThe stored ${
            handle!.name
          } is not valid JSON.\n`,
          json: { applicable: true, executionStatus: context.executionStatus },
        };
      }
      return {
        markdown: renderGrant(result),
        json: {
          applicable: true,
          dryRun: result.dryRun,
          candidate: result.candidate,
          ...result.summary,
        },
      };
    }
    if (context.executionStatus !== "succeeded") {
      return {
        markdown:
          `# Access gap\n\ndiff_principals ${context.executionStatus}; there is no diff to render.\n`,
        json: { applicable: true, executionStatus: context.executionStatus },
      };
    }
    const handle = context.dataHandles.find((h) =>
      h.specName === "access_diff"
    );
    if (!handle) {
      return {
        markdown: "# Access gap\n\nThe method wrote no access_diff data.\n",
        json: { applicable: true, diff: null },
      };
    }
    const raw = await context.dataRepository.getContent(
      context.modelType,
      context.modelId,
      handle.name,
      handle.version,
    );
    if (!raw) {
      return {
        markdown: `# Access gap\n\nCould not read ${handle.name}.\n`,
        json: { applicable: true, diff: null },
      };
    }
    const diff = parseStored<AccessDiff>(raw);
    if (!diff) {
      return {
        markdown:
          `# Access gap\n\nThe stored ${handle.name} is not valid JSON.\n`,
        json: { applicable: true, diff: null },
      };
    }
    return {
      markdown: renderDiff(diff),
      json: {
        applicable: true,
        reference: diff.reference,
        candidate: diff.candidate,
        complete: diff.complete,
        missingGroups: diff.groups.missing.length,
        groupsToJoin: diff.groups.missing.filter((g) => g.depth === 1).length,
        missingWorkspaceRoles: diff.workspaceRoles.missing.length,
        missingBindings: diff.gcpBindings.missing.length,
        steps: diff.remediation.length,
      },
    };
  },
};
