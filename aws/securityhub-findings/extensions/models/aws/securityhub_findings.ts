/**
 * AWS Security Hub findings operations model for swamp.
 *
 * Queries and manages Security Hub findings from a delegated administrator
 * account, leveraging cross-region aggregation to cover the entire AWS
 * Organization in a single API call. Supports listing, filtering, and
 * workflow status updates (archive, resolve, reopen) for operational triage.
 *
 * Does NOT duplicate the upstream @swamp/aws/securityhub extension which
 * manages Security Hub infrastructure (hubs, rules, policies, controls).
 *
 * @module
 */
// SPDX-License-Identifier: Apache-2.0

import { z } from "npm:zod@4.6.7";
import {
  type AwsSecurityFinding,
  type AwsSecurityFindingFilters,
  BatchUpdateFindingsCommand,
  GetFindingsCommand,
  SecurityHubClient,
  type SortCriterion,
} from "npm:@aws-sdk/client-securityhub@3.1179.0";
import {
  ListAccountsCommand,
  OrganizationsClient,
} from "npm:@aws-sdk/client-organizations@3.1179.0";
import { fromIni } from "npm:@aws-sdk/credential-providers@3.1179.0";

const EXTENSION_NAME = "@webframp/aws/securityhub-findings";

// =============================================================================
// Schemas
// =============================================================================

const GlobalArgsSchema = z.object({
  region: z
    .string()
    .default("us-east-1")
    .describe("AWS region (aggregation home region)"),
  profile: z
    .string()
    .min(1)
    .optional()
    .describe(
      "AWS shared-config profile to resolve credentials from (fromIni / SSO " +
        "token cache). Omit to use the default credential chain.",
    ),
});

type GlobalArgs = z.infer<typeof GlobalArgsSchema>;

/**
 * Build base AWS client configuration with region and optional profile credentials.
 * When `profile` is set, credentials resolve via fromIni (supports SSO token
 * cache and shared config). When absent, the default credential chain applies.
 */
function makeClientConfig(
  globalArgs: GlobalArgs,
): { region: string; credentials?: ReturnType<typeof fromIni> } {
  return {
    region: globalArgs.region,
    ...(globalArgs.profile
      ? { credentials: fromIni({ profile: globalArgs.profile }) }
      : {}),
  };
}

const FindingSummarySchema = z.object({
  id: z.string(),
  arn: z.string(),
  type: z.string(),
  severity: z.string(),
  severityScore: z.number(),
  title: z.string(),
  description: z.string(),
  accountId: z.string(),
  region: z.string(),
  productName: z.string(),
  productArn: z.string(),
  resourceType: z.string().nullable(),
  resourceId: z.string().nullable(),
  workflowStatus: z.string(),
  recordState: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

const FindingListSchema = z.object({
  findings: z.array(FindingSummarySchema),
  count: z.number(),
  truncated: z.boolean(),
  filters: z.object({
    productName: z.string().nullable(),
    severityLabel: z.string().nullable(),
    accountId: z.string().nullable(),
    workflowStatus: z.string(),
    startTime: z.string().nullable(),
    endTime: z.string().nullable(),
  }),
  fetchedAt: z.string(),
  durationMs: z.number().optional().describe(
    "Method execution duration in milliseconds",
  ),
  collectedBy: z.string().optional().describe(
    "Extension that collected this data",
  ),
});

const FindingDetailSchema = z.object({
  id: z.string(),
  arn: z.string(),
  type: z.string(),
  severity: z.string(),
  severityScore: z.number(),
  title: z.string(),
  description: z.string(),
  accountId: z.string(),
  region: z.string(),
  productName: z.string(),
  productArn: z.string(),
  workflowStatus: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
  resources: z.array(z.record(z.string(), z.unknown())),
  productFields: z.record(z.string(), z.string()),
  note: z.string().nullable(),
});

const FindingDetailsSchema = z.object({
  findings: z.array(FindingDetailSchema),
  count: z.number(),
  truncated: z.boolean(),
  notFound: z.array(z.string()),
  fetchedAt: z.string(),
  durationMs: z.number().optional().describe(
    "Method execution duration in milliseconds",
  ),
  collectedBy: z.string().optional().describe(
    "Extension that collected this data",
  ),
});

const SeveritySummarySchema = z.object({
  critical: z.number(),
  high: z.number(),
  medium: z.number(),
  low: z.number(),
  informational: z.number(),
  total: z.number(),
  truncated: z.boolean(),
  accountBreakdown: z.array(
    z.object({
      accountId: z.string(),
      critical: z.number(),
      high: z.number(),
      medium: z.number(),
      low: z.number(),
      informational: z.number(),
    }),
  ),
  fetchedAt: z.string(),
  durationMs: z.number().optional().describe(
    "Method execution duration in milliseconds",
  ),
  collectedBy: z.string().optional().describe(
    "Extension that collected this data",
  ),
});

const UpdateResultSchema = z.object({
  updated: z.number(),
  failed: z.number(),
  failures: z.array(
    z.object({
      findingArn: z.string(),
      errorCode: z.string(),
      errorMessage: z.string(),
    }),
  ),
  newStatus: z.string(),
  note: z.string(),
  updatedAt: z.string(),
  fetchedAt: z.string().optional().describe(
    "ISO 8601 timestamp when data was fetched",
  ),
  durationMs: z.number().optional().describe(
    "Method execution duration in milliseconds",
  ),
  collectedBy: z.string().optional().describe(
    "Extension that collected this data",
  ),
});

const FindingsByTypeSchema = z.object({
  groups: z.array(
    z.object({
      type: z.string(),
      count: z.number(),
      severities: z.object({
        critical: z.number(),
        high: z.number(),
        medium: z.number(),
        low: z.number(),
        informational: z.number(),
      }),
      accounts: z.array(z.string()),
      findings: z.array(FindingSummarySchema),
    }),
  ),
  totalTypes: z.number(),
  totalFindings: z.number(),
  truncated: z.boolean(),
  fetchedAt: z.string(),
  durationMs: z.number().optional().describe(
    "Method execution duration in milliseconds",
  ),
  collectedBy: z.string().optional().describe(
    "Extension that collected this data",
  ),
});

const DiffFindingsSchema = z.object({
  newFindings: z.array(FindingSummarySchema),
  resolvedFindings: z.array(FindingSummarySchema),
  newCount: z.number(),
  resolvedCount: z.number(),
  truncated: z.boolean(),
  currentSnapshot: z.array(FindingSummarySchema),
  hasBaseline: z.boolean().optional().describe(
    "False on the first run: no prior snapshot, so nothing is reported as new",
  ),
  fetchedAt: z.string(),
  durationMs: z.number().optional().describe(
    "Method execution duration in milliseconds",
  ),
  collectedBy: z.string().optional().describe(
    "Extension that collected this data",
  ),
});

const AccountMapSchema = z.object({
  accounts: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      email: z.string(),
      status: z.string(),
    }),
  ),
  count: z.number(),
  truncated: z.boolean(),
  fetchedAt: z.string(),
  durationMs: z.number().optional().describe(
    "Method execution duration in milliseconds",
  ),
  collectedBy: z.string().optional().describe(
    "Extension that collected this data",
  ),
});

const FullExportSchema = z.object({
  findings: z.array(FindingSummarySchema),
  count: z.number(),
  truncated: z.boolean(),
  totalPages: z.number(),
  filters: z.object({
    productName: z.string().nullable(),
    severityLabel: z.string().nullable(),
    workflowStatus: z.string(),
    startTime: z.string().nullable(),
  }),
  fetchedAt: z.string(),
  durationMs: z.number().optional().describe(
    "Method execution duration in milliseconds",
  ),
  collectedBy: z.string().optional().describe(
    "Extension that collected this data",
  ),
});

// =============================================================================
// Helpers
// =============================================================================

/** Parse relative time strings (e.g., "24h", "7d", "30m") to ISO date. */
function parseRelativeTime(input: string): string {
  const match = input.match(/^(\d+)([mhd])$/);
  if (!match) {
    // Validate it looks like an ISO date before passing through
    if (!/^\d{4}-\d{2}-\d{2}/.test(input)) {
      throw new Error(
        `Invalid time format: "${input}". Use a relative duration (e.g. 24h, 7d, 30m) or ISO 8601 date.`,
      );
    }
    return input;
  }
  const [, value, unit] = match;
  const magnitude = parseInt(value);
  if (magnitude === 0) {
    throw new Error(
      `Invalid time format: "${input}". Magnitude must be greater than 0.`,
    );
  }
  const ms = { m: 60_000, h: 3_600_000, d: 86_400_000 }[unit] ?? 0;
  return new Date(Date.now() - magnitude * ms).toISOString();
}

/** Create a SecurityHubClient for the configured region. */
function createClient(globalArgs: GlobalArgs): SecurityHubClient {
  return new SecurityHubClient(makeClientConfig(globalArgs));
}

/**
 * ASFF finding fields that are safe and meaningful to sort findings by. This is
 * a curated subset of the fields Security Hub accepts in SortCriteria.Field —
 * severity, the observation/update timestamps, and a few identity fields a
 * triager actually orders on. Constraining it with an enum means an invalid
 * sort field fails at the swamp boundary with a clear message instead of
 * surfacing as an opaque InvalidInputException from the AWS API mid-run.
 */
export const SortFieldSchema = z
  .enum([
    "SeverityNormalized",
    "SeverityLabel",
    "UpdatedAt",
    "CreatedAt",
    "FirstObservedAt",
    "LastObservedAt",
    "Confidence",
    "Criticality",
    "ProductName",
    "Title",
    "AwsAccountId",
  ])
  .describe(
    "Field to sort findings by. Defaults to SeverityNormalized (worst first).",
  );

/**
 * Sort direction for findings. Maps to Security Hub's SortCriteria.SortOrder;
 * `desc` puts the highest severity or newest timestamp first.
 */
export const SortOrderSchema = z
  .enum(["asc", "desc"])
  .describe("Sort direction. Defaults to desc (highest/newest first).");

const DEFAULT_SORT_FIELD = "SeverityNormalized";
const DEFAULT_SORT_ORDER = "desc";

/**
 * Build the SortCriteria for a GetFindings call. Always returns a single
 * criterion: the caller-supplied field/order when given, otherwise the default
 * severity-descending sort. Every findings query is sorted — an unsorted query
 * under a page cap keeps an arbitrary slice, which silently biases truncated
 * results and (for count aggregations) corrupts the tallies.
 */
function buildSortCriteria(
  sortField?: string,
  sortOrder?: string,
): SortCriterion[] {
  return [
    {
      Field: sortField ?? DEFAULT_SORT_FIELD,
      SortOrder:
        (sortOrder ?? DEFAULT_SORT_ORDER) as SortCriterion["SortOrder"],
    },
  ];
}

/** Map an AWS finding to our normalized summary schema. */
function mapFindingSummary(f: AwsSecurityFinding) {
  return {
    id: f.Id?.split("/").pop() ?? f.Id ?? "",
    arn: f.Id ?? "",
    type: f.Types?.[0] ?? "Unknown",
    severity: f.Severity?.Label ?? "UNKNOWN",
    severityScore: f.Severity?.Product ?? 0,
    title: f.Title ?? "",
    description: f.Description ?? "",
    accountId: f.AwsAccountId ?? "",
    region: f.Region ?? "",
    productName: f.ProductFields?.["aws/securityhub/ProductName"] ?? "",
    productArn: f.ProductArn ?? "",
    resourceType: f.Resources?.[0]?.Type ?? null,
    resourceId: f.Resources?.[0]?.Id ?? null,
    workflowStatus: f.Workflow?.Status ?? "NEW",
    recordState: f.RecordState ?? "ACTIVE",
    createdAt: f.CreatedAt ? String(f.CreatedAt) : "",
    updatedAt: f.UpdatedAt ? String(f.UpdatedAt) : "",
  };
}

/**
 * Wrap an error from an external AWS API call with the operation being
 * attempted and the relevant identifiers, preserving the original error via
 * `cause`.
 */
function wrapApiError(
  operation: string,
  detail: Record<string, unknown>,
  err: unknown,
): never {
  const detailStr = Object.entries(detail)
    .filter(([, v]) => v !== undefined)
    .map(([k, v]) => `${k}=${JSON.stringify(v)}`)
    .join(", ");
  const message = err instanceof Error ? err.message : String(err);
  throw new Error(
    `${operation} failed (${detailStr}): ${message}`,
    { cause: err },
  );
}

/** Create a collision-resistant instance name from filter parameters. */
function hashInstanceName(parts: Record<string, unknown>): string {
  const canonical = JSON.stringify(parts, Object.keys(parts).sort());
  // Simple FNV-1a 32-bit hash for deterministic short names
  let hash = 0x811c9dc5;
  for (let i = 0; i < canonical.length; i++) {
    hash ^= canonical.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

// =============================================================================
// Model Definition
// =============================================================================

/** Security Hub findings operations model. */
export const model = {
  type: "@webframp/aws/securityhub-findings",
  version: "2026.11.29.1",
  globalArguments: GlobalArgsSchema,
  upgrades: [
    {
      toVersion: "2026.07.30.1",
      description: "Add optional profile global argument for multi-account use",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.08.05.1",
      description: "Version bump, no schema changes",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.08.20.1",
      description: "Dependency bump, no schema changes",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.08.21.1",
      description:
        "Wrap SecurityHub/Organizations API errors with operation context, no schema changes",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.08.24.2",
      description: "No schema changes",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },

    {
      toVersion: "2026.08.24.3",

      description:
        "Added optional durationMs, collectedBy, and fetchedAt output metadata fields",

      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.08.25.1",
      description: "Label metadata update, no schema changes",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.08.26.1",
      description: "Fix missing upgrade description metadata",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.08.26.2",
      description:
        "No schema changes — restored inline npm:zod specifier for registry scoring; retained strict mode",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.08.28.1",
      description:
        "No schema changes — restored inline npm:zod specifier for registry scoring; retained strict mode",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.08.28.2",
      description:
        "No schema changes — normalized license to Apache-2.0 and corrected copyright holder to Sean Escriva",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.08.29.1",
      description:
        "Dependency bump: AWS SDK 3.1120.0 → 3.1121.0, no schema changes",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.09.04.1",
      description:
        "Dependency bump: AWS SDK 3.1121.0 → 3.1126.0, no schema changes",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.09.14.1",
      description: "No schema changes — dependency/license maintenance bump",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.09.15.1",
      description: "No schema changes — dependency/license maintenance bump",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.09.17.1",
      description: "No schema changes — dependency/license maintenance bump",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.09.18.1",
      description:
        "Normalized zod dependency version to 4.6.5; no behavioral changes",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.09.24.1",
      description: "No schema changes — dependency/license maintenance bump",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.10.14.1",
      description:
        "No schema changes — manifest now declares license: Apache-2.0 (SPDX)",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.10.21.1",
      description:
        "No schema changes — documentation recommends SSO, named profiles, or an attached IAM role for AWS credentials",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.10.23.1",
      description:
        "Sort findings by severity (SeverityNormalized desc) by default on " +
        "every GetFindings query; get_severity_summary previously paged " +
        "unsorted, so a truncated summary could undercount the worst " +
        "findings. list_findings and list_all_findings gain optional " +
        "sortField/sortOrder overrides, and both now encode the sort in the " +
        "resource instance name so a different sort cannot silently overwrite " +
        "a prior truncated slice. No stored-attribute changes.",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.11.03.1",
      description: "No schema changes — dependency/license maintenance bump",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.11.10.1",
      description: "No schema changes — dependency/license maintenance bump",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.11.18.1",
      description:
        "diff_findings keeps its baseline 7d, reports nothing new without one, " +
        "and accepts several severity labels. Adds optional hasBaseline.",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.11.20.1",
      description: "No schema changes — dependency/license maintenance bump",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.11.29.1",
      description: "No schema changes — dependency/license maintenance bump",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
  ],
  resources: {
    finding_list: {
      description: "List of Security Hub finding summaries",
      schema: FindingListSchema,
      lifetime: "30m",
      garbageCollection: 5,
    },
    finding_details: {
      description: "Full ASFF finding details",
      schema: FindingDetailsSchema,
      lifetime: "1h",
      garbageCollection: 10,
    },
    severity_summary: {
      description: "Severity aggregation across accounts",
      schema: SeveritySummarySchema,
      lifetime: "30m",
      garbageCollection: 5,
    },
    update_result: {
      description: "Result of a findings workflow status update",
      schema: UpdateResultSchema,
      lifetime: "1h",
      garbageCollection: 10,
    },
    findings_by_type: {
      description: "Findings grouped by finding type",
      schema: FindingsByTypeSchema,
      lifetime: "30m",
      garbageCollection: 5,
    },
    diff_findings: {
      description: "New and resolved findings since last run",
      schema: DiffFindingsSchema,
      lifetime: "7d",
      garbageCollection: 10,
    },
    account_map: {
      description: "AWS Organizations account ID to name mapping",
      schema: AccountMapSchema,
      lifetime: "24h",
      garbageCollection: 3,
    },
    full_export: {
      description: "Paginated full findings export",
      schema: FullExportSchema,
      lifetime: "1h",
      garbageCollection: 5,
    },
  },
  methods: {
    list_findings: {
      description:
        "List Security Hub findings with filters for product, severity, account, and time window",
      arguments: z.object({
        productName: z
          .string()
          .optional()
          .describe("Filter by product (e.g. GuardDuty, Inspector, Macie)"),
        severityLabel: z
          .string()
          .optional()
          .describe(
            "Filter by severity label (CRITICAL, HIGH, MEDIUM, LOW, INFORMATIONAL)",
          ),
        accountId: z
          .string()
          .optional()
          .describe("Filter to a specific AWS account ID"),
        workflowStatus: z
          .string()
          .default("NEW")
          .describe(
            "Filter by workflow status (NEW, NOTIFIED, SUPPRESSED, RESOLVED)",
          ),
        startTime: z
          .string()
          .default("24h")
          .describe("Start time (ISO date or relative: 1h, 24h, 7d)"),
        endTime: z
          .string()
          .optional()
          .describe("End time (ISO date, defaults to now)"),
        limit: z
          .number()
          .min(1)
          .max(100)
          .default(100)
          .describe("Maximum findings to return"),
        sortField: SortFieldSchema.optional(),
        sortOrder: SortOrderSchema.optional(),
      }),
      execute: async (
        args: {
          productName?: string;
          severityLabel?: string;
          accountId?: string;
          workflowStatus: string;
          startTime: string;
          endTime?: string;
          limit: number;
          sortField?: string;
          sortOrder?: string;
        },
        context: {
          globalArgs: GlobalArgs;
          logger: {
            info: (msg: string, props?: Record<string, unknown>) => void;
          };
          writeResource: (
            spec: string,
            name: string,
            data: unknown,
          ) => Promise<unknown>;
        },
      ): Promise<{ dataHandles: unknown[] }> => {
        const startMs = Date.now();
        context.logger.info("Listing findings", {
          productName: args.productName ?? "all",
          severityLabel: args.severityLabel ?? "all",
          workflowStatus: args.workflowStatus,
          startTime: args.startTime,
        });

        const client = createClient(context.globalArgs);
        try {
          const filters: Record<string, unknown[]> = {
            RecordState: [{ Value: "ACTIVE", Comparison: "EQUALS" }],
            WorkflowStatus: [
              { Value: args.workflowStatus, Comparison: "EQUALS" },
            ],
          };

          const startIso = parseRelativeTime(args.startTime);
          const endIso = args.endTime
            ? parseRelativeTime(args.endTime)
            : new Date().toISOString();
          filters.UpdatedAt = [{ Start: startIso, End: endIso }];

          if (args.productName) {
            filters.ProductName = [
              { Value: args.productName, Comparison: "EQUALS" },
            ];
          }
          if (args.severityLabel) {
            filters.SeverityLabel = [
              { Value: args.severityLabel, Comparison: "EQUALS" },
            ];
          }
          if (args.accountId) {
            filters.AwsAccountId = [
              { Value: args.accountId, Comparison: "EQUALS" },
            ];
          }

          let resp;
          try {
            resp = await client.send(
              new GetFindingsCommand({
                Filters: filters as AwsSecurityFindingFilters,
                MaxResults: args.limit,
                SortCriteria: buildSortCriteria(args.sortField, args.sortOrder),
              }),
            );
          } catch (err) {
            wrapApiError("GetFindings (list_findings)", {
              productName: args.productName,
              severityLabel: args.severityLabel,
              accountId: args.accountId,
              workflowStatus: args.workflowStatus,
              startTime: startIso,
            }, err);
          }

          const findings = (resp.Findings ?? []).map(mapFindingSummary);

          const data = {
            findings,
            count: findings.length,
            truncated: !!resp.NextToken,
            filters: {
              productName: args.productName ?? null,
              severityLabel: args.severityLabel ?? null,
              accountId: args.accountId ?? null,
              workflowStatus: args.workflowStatus,
              startTime: startIso,
              endTime: endIso,
            },
            fetchedAt: new Date().toISOString(),
          };

          const suffix = hashInstanceName({
            p: args.productName,
            s: args.severityLabel,
            a: args.accountId,
            w: args.workflowStatus,
            st: args.startTime,
            et: args.endTime,
            sf: args.sortField,
            so: args.sortOrder,
          });

          context.logger.info(
            "Found {count} findings (truncated: {truncated})",
            { count: findings.length, truncated: data.truncated },
          );

          const handle = await context.writeResource(
            "finding_list",
            suffix,
            {
              ...data,
              fetchedAt: new Date().toISOString(),
              durationMs: Date.now() - startMs,
              collectedBy: EXTENSION_NAME,
            },
          );
          return { dataHandles: [handle] };
        } finally {
          client.destroy();
        }
      },
    },

    get_finding_details: {
      description: "Get full ASFF details for specific findings by ARN",
      arguments: z.object({
        findingArns: z
          .array(z.string())
          .min(1)
          .max(20)
          .describe("Finding ARNs to retrieve (max 20)"),
      }),
      execute: async (
        args: { findingArns: string[] },
        context: {
          globalArgs: GlobalArgs;
          logger: {
            info: (msg: string, props?: Record<string, unknown>) => void;
          };
          writeResource: (
            spec: string,
            name: string,
            data: unknown,
          ) => Promise<unknown>;
        },
      ): Promise<{ dataHandles: unknown[] }> => {
        const startMs = Date.now();
        context.logger.info("Getting details for {count} findings", {
          count: args.findingArns.length,
        });

        const client = createClient(context.globalArgs);
        try {
          // Paginate — API may not return all matching findings in one page
          const allRawFindings: AwsSecurityFinding[] = [];
          let detailToken: string | undefined;
          for (let page = 0; page < 3; page++) {
            let resp;
            try {
              resp = await client.send(
                new GetFindingsCommand({
                  Filters: {
                    Id: args.findingArns.map((arn) => ({
                      Value: arn,
                      Comparison: "EQUALS" as const,
                    })),
                  },
                  MaxResults: 20,
                  NextToken: detailToken,
                }),
              );
            } catch (err) {
              wrapApiError("GetFindings (get_finding_details)", {
                findingArns: args.findingArns,
                page,
              }, err);
            }
            allRawFindings.push(...(resp.Findings ?? []));
            detailToken = resp.NextToken;
            if (!detailToken) break;
          }

          const findings = allRawFindings.map((
            f: AwsSecurityFinding,
          ) => ({
            id: f.Id?.split("/").pop() ?? f.Id ?? "",
            arn: f.Id ?? "",
            type: f.Types?.[0] ?? "Unknown",
            severity: f.Severity?.Label ?? "UNKNOWN",
            severityScore: f.Severity?.Product ?? 0,
            title: f.Title ?? "",
            description: f.Description ?? "",
            accountId: f.AwsAccountId ?? "",
            region: f.Region ?? "",
            productName: f.ProductFields?.["aws/securityhub/ProductName"] ?? "",
            productArn: f.ProductArn ?? "",
            workflowStatus: f.Workflow?.Status ?? "NEW",
            createdAt: f.CreatedAt ? String(f.CreatedAt) : "",
            updatedAt: f.UpdatedAt ? String(f.UpdatedAt) : "",
            resources: f.Resources ?? [],
            productFields: f.ProductFields ?? {},
            note: f.Note?.Text ?? null,
          }));

          const data = {
            findings,
            count: findings.length,
            truncated: !!detailToken,
            notFound: args.findingArns.filter(
              (arn) => !findings.some((f) => f.arn === arn),
            ),
            fetchedAt: new Date().toISOString(),
          };

          context.logger.info("Retrieved {count} finding details", {
            count: findings.length,
          });

          const suffix = hashInstanceName({
            arns: [...args.findingArns].sort(),
          });
          const handle = await context.writeResource(
            "finding_details",
            suffix,
            {
              ...data,
              fetchedAt: new Date().toISOString(),
              durationMs: Date.now() - startMs,
              collectedBy: EXTENSION_NAME,
            },
          );
          return { dataHandles: [handle] };
        } finally {
          client.destroy();
        }
      },
    },

    get_severity_summary: {
      description:
        "Aggregate findings by severity across all accounts in the organization",
      arguments: z.object({
        productName: z
          .string()
          .optional()
          .describe("Filter by product (e.g. GuardDuty)"),
        workflowStatus: z
          .string()
          .default("NEW")
          .describe(
            "Workflow status to include (NEW, NOTIFIED, SUPPRESSED, RESOLVED). Defaults to NEW.",
          ),
        startTime: z
          .string()
          .default("24h")
          .describe("Start time (ISO date or relative: 1h, 24h, 7d)"),
      }),
      execute: async (
        args: {
          productName?: string;
          workflowStatus: string;
          startTime: string;
        },
        context: {
          globalArgs: GlobalArgs;
          logger: {
            info: (msg: string, props?: Record<string, unknown>) => void;
          };
          writeResource: (
            spec: string,
            name: string,
            data: unknown,
          ) => Promise<unknown>;
        },
      ): Promise<{ dataHandles: unknown[] }> => {
        const startMs = Date.now();
        context.logger.info("Generating severity summary", {
          productName: args.productName ?? "all",
          workflowStatus: args.workflowStatus,
          startTime: args.startTime,
        });

        const client = createClient(context.globalArgs);
        try {
          const startIso = parseRelativeTime(args.startTime);
          const filters: Record<string, unknown[]> = {
            RecordState: [{ Value: "ACTIVE", Comparison: "EQUALS" }],
            WorkflowStatus: [
              { Value: args.workflowStatus, Comparison: "EQUALS" },
            ],
            UpdatedAt: [{ Start: startIso, End: new Date().toISOString() }],
          };
          if (args.productName) {
            filters.ProductName = [
              { Value: args.productName, Comparison: "EQUALS" },
            ];
          }

          const allFindings: Array<
            { Severity?: { Label?: string }; AwsAccountId?: string }
          > = [];
          let nextToken: string | undefined;
          const maxPages = 5;

          for (let page = 0; page < maxPages; page++) {
            let resp;
            try {
              resp = await client.send(
                new GetFindingsCommand({
                  Filters: filters as AwsSecurityFindingFilters,
                  MaxResults: 100,
                  SortCriteria: buildSortCriteria(),
                  NextToken: nextToken,
                }),
              );
            } catch (err) {
              wrapApiError("GetFindings (get_severity_summary)", {
                productName: args.productName,
                workflowStatus: args.workflowStatus,
                startTime: args.startTime,
                page,
              }, err);
            }
            allFindings.push(...(resp.Findings ?? []));
            nextToken = resp.NextToken;
            if (!nextToken) break;
          }

          const truncated = !!nextToken;
          const counts = {
            critical: 0,
            high: 0,
            medium: 0,
            low: 0,
            informational: 0,
          };
          const byAccount: Record<string, typeof counts> = {};

          for (const f of allFindings) {
            const label = (f.Severity?.Label ?? "")
              .toLowerCase() as keyof typeof counts;
            if (label in counts) counts[label]++;
            const acct = f.AwsAccountId ?? "unknown";
            if (!byAccount[acct]) {
              byAccount[acct] = {
                critical: 0,
                high: 0,
                medium: 0,
                low: 0,
                informational: 0,
              };
            }
            if (label in byAccount[acct]) byAccount[acct][label]++;
          }

          const data = {
            ...counts,
            total: allFindings.length,
            truncated,
            accountBreakdown: Object.entries(byAccount).map(
              ([accountId, c]) => ({
                accountId,
                critical: c.critical,
                high: c.high,
                medium: c.medium,
                low: c.low,
                informational: c.informational,
              }),
            ),
            fetchedAt: new Date().toISOString(),
          };

          context.logger.info(
            "Summary: {total} findings across {accounts} accounts (truncated: {truncated})",
            {
              total: allFindings.length,
              accounts: Object.keys(byAccount).length,
              truncated,
            },
          );

          const suffix = hashInstanceName({
            p: args.productName,
            w: args.workflowStatus,
            t: args.startTime,
          });
          const handle = await context.writeResource(
            "severity_summary",
            suffix,
            {
              ...data,
              fetchedAt: new Date().toISOString(),
              durationMs: Date.now() - startMs,
              collectedBy: EXTENSION_NAME,
            },
          );
          return { dataHandles: [handle] };
        } finally {
          client.destroy();
        }
      },
    },

    archive_findings: {
      description:
        "Suppress findings (mark as false positive or expected behavior). Sets Workflow.Status to SUPPRESSED with a required note.",
      arguments: z.object({
        findingArns: z
          .array(z.string())
          .min(1)
          .max(100)
          .describe("Finding ARNs to archive"),
        note: z
          .string()
          .min(1).max(512)
          .describe("Reason for archiving (required for audit trail)"),
      }),
      execute: async (
        args: { findingArns: string[]; note: string },
        context: {
          globalArgs: GlobalArgs;
          logger: {
            info: (msg: string, props?: Record<string, unknown>) => void;
          };
          writeResource: (
            spec: string,
            name: string,
            data: unknown,
          ) => Promise<unknown>;
        },
      ): Promise<{ dataHandles: unknown[] }> => {
        return await updateWorkflowStatus(
          context.globalArgs,
          args.findingArns,
          "SUPPRESSED",
          args.note,
          context,
        );
      },
    },

    resolve_findings: {
      description:
        "Mark findings as resolved. Sets Workflow.Status to RESOLVED with a required note.",
      arguments: z.object({
        findingArns: z
          .array(z.string())
          .min(1)
          .max(100)
          .describe("Finding ARNs to resolve"),
        note: z
          .string()
          .min(1).max(512)
          .describe("Resolution details (required for audit trail)"),
      }),
      execute: async (
        args: { findingArns: string[]; note: string },
        context: {
          globalArgs: GlobalArgs;
          logger: {
            info: (msg: string, props?: Record<string, unknown>) => void;
          };
          writeResource: (
            spec: string,
            name: string,
            data: unknown,
          ) => Promise<unknown>;
        },
      ): Promise<{ dataHandles: unknown[] }> => {
        return await updateWorkflowStatus(
          context.globalArgs,
          args.findingArns,
          "RESOLVED",
          args.note,
          context,
        );
      },
    },

    reopen_findings: {
      description:
        "Reopen previously archived or resolved findings. Sets Workflow.Status to NEW with a required note.",
      arguments: z.object({
        findingArns: z
          .array(z.string())
          .min(1)
          .max(100)
          .describe("Finding ARNs to reopen"),
        note: z
          .string()
          .min(1).max(512)
          .describe("Reason for reopening (required for audit trail)"),
      }),
      execute: async (
        args: { findingArns: string[]; note: string },
        context: {
          globalArgs: GlobalArgs;
          logger: {
            info: (msg: string, props?: Record<string, unknown>) => void;
          };
          writeResource: (
            spec: string,
            name: string,
            data: unknown,
          ) => Promise<unknown>;
        },
      ): Promise<{ dataHandles: unknown[] }> => {
        return await updateWorkflowStatus(
          context.globalArgs,
          args.findingArns,
          "NEW",
          args.note,
          context,
        );
      },
    },

    list_findings_by_type: {
      description:
        "List findings grouped by finding type with severity breakdown per group",
      arguments: z.object({
        productName: z
          .string()
          .optional()
          .describe("Filter by product (e.g. GuardDuty)"),
        severityLabel: z
          .string()
          .optional()
          .describe("Minimum severity to include"),
        startTime: z
          .string()
          .default("24h")
          .describe("Start time (ISO date or relative: 1h, 24h, 7d)"),
        limit: z
          .number()
          .min(1)
          .max(100)
          .default(100)
          .describe("Maximum findings to fetch before grouping"),
      }),
      execute: async (
        args: {
          productName?: string;
          severityLabel?: string;
          startTime: string;
          limit: number;
        },
        context: {
          globalArgs: GlobalArgs;
          logger: {
            info: (msg: string, props?: Record<string, unknown>) => void;
          };
          writeResource: (
            spec: string,
            name: string,
            data: unknown,
          ) => Promise<unknown>;
        },
      ): Promise<{ dataHandles: unknown[] }> => {
        const startMs = Date.now();
        context.logger.info("Listing findings by type", {
          productName: args.productName ?? "all",
          startTime: args.startTime,
        });

        const client = createClient(context.globalArgs);
        try {
          const filters: Record<string, unknown[]> = {
            RecordState: [{ Value: "ACTIVE", Comparison: "EQUALS" }],
            WorkflowStatus: [{ Value: "NEW", Comparison: "EQUALS" }],
            UpdatedAt: [{
              Start: parseRelativeTime(args.startTime),
              End: new Date().toISOString(),
            }],
          };
          if (args.productName) {
            filters.ProductName = [
              { Value: args.productName, Comparison: "EQUALS" },
            ];
          }
          if (args.severityLabel) {
            filters.SeverityLabel = [
              { Value: args.severityLabel, Comparison: "EQUALS" },
            ];
          }

          let resp;
          try {
            resp = await client.send(
              new GetFindingsCommand({
                Filters: filters as AwsSecurityFindingFilters,
                MaxResults: args.limit,
                SortCriteria: [
                  { Field: "SeverityNormalized", SortOrder: "desc" },
                ],
              }),
            );
          } catch (err) {
            wrapApiError("GetFindings (list_findings_by_type)", {
              productName: args.productName,
              severityLabel: args.severityLabel,
              startTime: args.startTime,
            }, err);
          }

          const findings = (resp.Findings ?? []).map(mapFindingSummary);
          const grouped: Record<
            string,
            {
              findings: typeof findings;
              severities: Record<string, number>;
              accounts: Set<string>;
            }
          > = {};

          for (const f of findings) {
            if (!grouped[f.type]) {
              grouped[f.type] = {
                findings: [],
                severities: {
                  critical: 0,
                  high: 0,
                  medium: 0,
                  low: 0,
                  informational: 0,
                },
                accounts: new Set(),
              };
            }
            grouped[f.type].findings.push(f);
            const sev = f.severity.toLowerCase();
            if (sev in grouped[f.type].severities) {
              grouped[f.type].severities[sev]++;
            }
            grouped[f.type].accounts.add(f.accountId);
          }

          const groups = Object.entries(grouped)
            .map(([type, g]) => ({
              type,
              count: g.findings.length,
              severities: {
                critical: g.severities.critical,
                high: g.severities.high,
                medium: g.severities.medium,
                low: g.severities.low,
                informational: g.severities.informational,
              },
              accounts: [...g.accounts],
              findings: g.findings,
            }))
            .sort((a, b) => b.count - a.count);

          const data = {
            groups,
            totalTypes: groups.length,
            totalFindings: findings.length,
            truncated: !!resp.NextToken,
            fetchedAt: new Date().toISOString(),
          };

          context.logger.info("Grouped {total} findings into {types} types", {
            total: findings.length,
            types: groups.length,
          });

          const suffix = hashInstanceName({
            p: args.productName,
            s: args.severityLabel,
            t: args.startTime,
          });
          const handle = await context.writeResource(
            "findings_by_type",
            suffix,
            {
              ...data,
              fetchedAt: new Date().toISOString(),
              durationMs: Date.now() - startMs,
              collectedBy: EXTENSION_NAME,
            },
          );
          return { dataHandles: [handle] };
        } finally {
          client.destroy();
        }
      },
    },

    diff_findings: {
      description:
        "Compare current findings with the previous run to identify new and resolved findings",
      arguments: z.object({
        productName: z
          .string()
          .optional()
          .describe("Filter by product (e.g. GuardDuty)"),
        severityLabel: z
          .union([z.string(), z.array(z.string()).min(1)])
          .optional()
          .describe("Filter by severity label, or several (matches any)"),
        startTime: z
          .string()
          .default("24h")
          .describe("Start time (ISO date or relative: 1h, 24h, 7d)"),
        limit: z
          .number()
          .min(1)
          .max(100)
          .default(100)
          .describe("Maximum findings to fetch"),
      }),
      execute: async (
        args: {
          productName?: string;
          severityLabel?: string | string[];
          startTime: string;
          limit: number;
        },
        context: {
          globalArgs: GlobalArgs;
          logger: {
            info: (msg: string, props?: Record<string, unknown>) => void;
          };
          readResource?: (
            name: string,
            version?: number,
          ) => Promise<Record<string, unknown> | null>;
          writeResource: (
            spec: string,
            name: string,
            data: unknown,
          ) => Promise<unknown>;
        },
      ): Promise<{ dataHandles: unknown[] }> => {
        const startMs = Date.now();
        context.logger.info("Computing findings diff", {
          productName: args.productName ?? "all",
          startTime: args.startTime,
        });

        const client = createClient(context.globalArgs);
        try {
          const filters: Record<string, unknown[]> = {
            RecordState: [{ Value: "ACTIVE", Comparison: "EQUALS" }],
            WorkflowStatus: [{ Value: "NEW", Comparison: "EQUALS" }],
            UpdatedAt: [{
              Start: parseRelativeTime(args.startTime),
              End: new Date().toISOString(),
            }],
          };
          if (args.productName) {
            filters.ProductName = [
              { Value: args.productName, Comparison: "EQUALS" },
            ];
          }
          // Sorted + deduped so label order never changes the instance name
          // (and so never orphans the previous run's baseline).
          const severity = Array.isArray(args.severityLabel)
            ? [...new Set(args.severityLabel)].sort()
            : args.severityLabel;
          if (severity) {
            filters.SeverityLabel = [severity].flat().map((v) => ({
              Value: v,
              Comparison: "EQUALS",
            }));
          }

          let resp;
          try {
            resp = await client.send(
              new GetFindingsCommand({
                Filters: filters as AwsSecurityFindingFilters,
                MaxResults: args.limit,
                SortCriteria: [
                  { Field: "SeverityNormalized", SortOrder: "desc" },
                ],
              }),
            );
          } catch (err) {
            wrapApiError("GetFindings (diff_findings)", {
              productName: args.productName,
              severityLabel: args.severityLabel,
              startTime: args.startTime,
            }, err);
          }

          const currentFindings = (resp.Findings ?? []).map(mapFindingSummary);
          const suffix = hashInstanceName({
            p: args.productName,
            s: severity,
            t: args.startTime,
          });

          // Read previous diff output to get the full snapshot from last run
          type PrevSnapshot = Array<{ arn: string } & Record<string, unknown>>;
          let previousFindings: PrevSnapshot = [];
          let previousWasTruncated = false;
          let hasBaseline = false;
          if (context.readResource) {
            const prev = await context.readResource(suffix);
            if (prev && Array.isArray(prev.currentSnapshot)) {
              previousFindings = prev.currentSnapshot as PrevSnapshot;
              previousWasTruncated = !!(prev.truncated);
              hasBaseline = true;
            }
          }

          const currentTruncated = !!resp.NextToken;
          const eitherTruncated = previousWasTruncated || currentTruncated;

          const currentArns = new Set(currentFindings.map((f) => f.arn));
          const previousArns = new Set(previousFindings.map((f) => f.arn));

          // Only compute diff when NEITHER snapshot was truncated.
          // When truncated, we can't distinguish "new/resolved" from
          // "fell off the page" — both directions produce false positives.
          // Without a baseline every current finding would read as "new".
          let newFindings: typeof currentFindings = [];
          let resolvedFindings: typeof currentFindings = [];
          if (hasBaseline && !eitherTruncated) {
            newFindings = currentFindings.filter(
              (f) => !previousArns.has(f.arn),
            );
            resolvedFindings = previousFindings.filter(
              (f) => !currentArns.has(f.arn),
            ) as typeof currentFindings;
          }

          const diffData = {
            newFindings,
            resolvedFindings,
            newCount: newFindings.length,
            resolvedCount: resolvedFindings.length,
            truncated: eitherTruncated,
            currentSnapshot: currentFindings,
            hasBaseline,
            fetchedAt: new Date().toISOString(),
          };

          context.logger.info(
            "Diff: {new} new, {resolved} resolved",
            { new: newFindings.length, resolved: resolvedFindings.length },
          );

          const handle = await context.writeResource(
            "diff_findings",
            suffix,
            {
              ...diffData,
              fetchedAt: new Date().toISOString(),
              durationMs: Date.now() - startMs,
              collectedBy: EXTENSION_NAME,
            },
          );
          return { dataHandles: [handle] };
        } finally {
          client.destroy();
        }
      },
    },

    resolve_accounts: {
      description:
        "Fetch AWS Organizations account list to map account IDs to friendly names",
      arguments: z.object({}),
      execute: async (
        _args: Record<string, never>,
        context: {
          globalArgs: GlobalArgs;
          logger: {
            info: (msg: string, props?: Record<string, unknown>) => void;
          };
          writeResource: (
            spec: string,
            name: string,
            data: unknown,
          ) => Promise<unknown>;
        },
      ): Promise<{ dataHandles: unknown[] }> => {
        const startMs = Date.now();
        context.logger.info("Fetching AWS Organizations account list", {});

        // AWS Organizations is a global service — must use us-east-1 regardless of model region
        const client = new OrganizationsClient({
          ...makeClientConfig(context.globalArgs),
          region: "us-east-1",
        });
        try {
          const accounts: Array<{
            id: string;
            name: string;
            email: string;
            status: string;
          }> = [];
          let nextToken: string | undefined;
          const maxPages = 10;

          for (let page = 0; page < maxPages; page++) {
            let resp;
            try {
              resp = await client.send(
                new ListAccountsCommand({
                  NextToken: nextToken,
                  MaxResults: 20,
                }),
              );
            } catch (err) {
              wrapApiError("ListAccounts (resolve_accounts)", { page }, err);
            }
            for (const acct of resp.Accounts ?? []) {
              accounts.push({
                id: acct.Id ?? "",
                name: acct.Name ?? "",
                email: acct.Email ?? "",
                status: acct.Status ?? "",
              });
            }
            nextToken = resp.NextToken;
            if (!nextToken) break;
          }

          const data = {
            accounts,
            count: accounts.length,
            truncated: !!nextToken,
            fetchedAt: new Date().toISOString(),
          };

          context.logger.info("Resolved {count} accounts", {
            count: accounts.length,
          });

          const handle = await context.writeResource(
            "account_map",
            "org",
            {
              ...data,
              fetchedAt: new Date().toISOString(),
              durationMs: Date.now() - startMs,
              collectedBy: EXTENSION_NAME,
            },
          );
          return { dataHandles: [handle] };
        } finally {
          client.destroy();
        }
      },
    },

    list_all_findings: {
      description:
        "Paginated full export of findings (up to 500). Fetches multiple pages internally.",
      arguments: z.object({
        productName: z
          .string()
          .optional()
          .describe("Filter by product (e.g. GuardDuty)"),
        severityLabel: z
          .string()
          .optional()
          .describe("Filter by severity label"),
        workflowStatus: z
          .string()
          .default("NEW")
          .describe("Workflow status filter"),
        startTime: z
          .string()
          .default("24h")
          .describe("Start time (ISO date or relative: 1h, 24h, 7d)"),
        maxPages: z
          .number()
          .min(1)
          .max(5)
          .default(5)
          .describe("Maximum pages to fetch (100 findings per page, max 500)"),
        sortField: SortFieldSchema.optional(),
        sortOrder: SortOrderSchema.optional(),
      }),
      execute: async (
        args: {
          productName?: string;
          severityLabel?: string;
          workflowStatus: string;
          startTime: string;
          maxPages: number;
          sortField?: string;
          sortOrder?: string;
        },
        context: {
          globalArgs: GlobalArgs;
          logger: {
            info: (msg: string, props?: Record<string, unknown>) => void;
          };
          writeResource: (
            spec: string,
            name: string,
            data: unknown,
          ) => Promise<unknown>;
        },
      ): Promise<{ dataHandles: unknown[] }> => {
        const startMs = Date.now();
        context.logger.info("Exporting all findings (paginated)", {
          productName: args.productName ?? "all",
          maxPages: args.maxPages,
          startTime: args.startTime,
        });

        const client = createClient(context.globalArgs);
        try {
          const filters: Record<string, unknown[]> = {
            RecordState: [{ Value: "ACTIVE", Comparison: "EQUALS" }],
            WorkflowStatus: [
              { Value: args.workflowStatus, Comparison: "EQUALS" },
            ],
            UpdatedAt: [{
              Start: parseRelativeTime(args.startTime),
              End: new Date().toISOString(),
            }],
          };
          if (args.productName) {
            filters.ProductName = [
              { Value: args.productName, Comparison: "EQUALS" },
            ];
          }
          if (args.severityLabel) {
            filters.SeverityLabel = [
              { Value: args.severityLabel, Comparison: "EQUALS" },
            ];
          }

          const allFindings: ReturnType<typeof mapFindingSummary>[] = [];
          let nextToken: string | undefined;
          let totalPages = 0;

          for (let page = 0; page < args.maxPages; page++) {
            let resp;
            try {
              resp = await client.send(
                new GetFindingsCommand({
                  Filters: filters as AwsSecurityFindingFilters,
                  MaxResults: 100,
                  SortCriteria: buildSortCriteria(
                    args.sortField,
                    args.sortOrder,
                  ),
                  NextToken: nextToken,
                }),
              );
            } catch (err) {
              wrapApiError("GetFindings (list_all_findings)", {
                productName: args.productName,
                severityLabel: args.severityLabel,
                workflowStatus: args.workflowStatus,
                startTime: args.startTime,
                page,
              }, err);
            }
            allFindings.push(
              ...(resp.Findings ?? []).map(mapFindingSummary),
            );
            totalPages++;
            nextToken = resp.NextToken;
            if (!nextToken) break;
          }

          const data = {
            findings: allFindings,
            count: allFindings.length,
            totalPages,
            truncated: !!nextToken,
            filters: {
              productName: args.productName ?? null,
              severityLabel: args.severityLabel ?? null,
              workflowStatus: args.workflowStatus,
              startTime: args.startTime,
            },
            fetchedAt: new Date().toISOString(),
          };

          context.logger.info(
            "Exported {count} findings across {pages} pages",
            { count: allFindings.length, pages: totalPages },
          );

          const suffix = hashInstanceName({
            p: args.productName,
            s: args.severityLabel,
            w: args.workflowStatus,
            t: args.startTime,
            sf: args.sortField,
            so: args.sortOrder,
          });
          const handle = await context.writeResource(
            "full_export",
            suffix,
            {
              ...data,
              fetchedAt: new Date().toISOString(),
              durationMs: Date.now() - startMs,
              collectedBy: EXTENSION_NAME,
            },
          );
          return { dataHandles: [handle] };
        } finally {
          client.destroy();
        }
      },
    },
  },
};

// =============================================================================
// Shared update helper
// =============================================================================

/**
 * Update workflow status for findings. Retrieves the actual ProductArn from
 * each finding first (via GetFindings), then passes correct identifiers to
 * BatchUpdateFindings.
 */
async function updateWorkflowStatus(
  globalArgs: GlobalArgs,
  findingArns: string[],
  status: "SUPPRESSED" | "RESOLVED" | "NEW",
  note: string,
  context: {
    logger: {
      info: (msg: string, props?: Record<string, unknown>) => void;
    };
    writeResource: (
      spec: string,
      name: string,
      data: unknown,
    ) => Promise<unknown>;
  },
): Promise<{ dataHandles: unknown[] }> {
  const client = createClient(globalArgs);
  try {
    context.logger.info("Updating {count} findings to {status}", {
      count: findingArns.length,
      status,
    });

    // Retrieve the actual ProductArn for each finding (paginate if needed, max 20 pages)
    // GetFindings Id filter accepts at most 20 values — chunk accordingly
    const foundFindings: AwsSecurityFinding[] = [];
    const chunkSize = 20;
    for (let i = 0; i < findingArns.length; i += chunkSize) {
      const chunk = findingArns.slice(i, i + chunkSize);
      let lookupToken: string | undefined;
      const maxLookupPages = 5;
      for (let page = 0; page < maxLookupPages; page++) {
        let lookupResp;
        try {
          lookupResp = await client.send(
            new GetFindingsCommand({
              Filters: {
                Id: chunk.map((arn) => ({
                  Value: arn,
                  Comparison: "EQUALS" as const,
                })),
              },
              MaxResults: 20,
              NextToken: lookupToken,
            }),
          );
        } catch (err) {
          wrapApiError(`GetFindings (${status.toLowerCase()} lookup)`, {
            chunk,
            page,
          }, err);
        }
        foundFindings.push(...(lookupResp.Findings ?? []));
        lookupToken = lookupResp.NextToken;
        if (!lookupToken) break;
      }
    }
    if (foundFindings.length === 0) {
      throw new Error(
        `None of the ${findingArns.length} finding ARNs could be resolved. ` +
          `Verify the ARNs are correct and the findings exist.`,
      );
    }

    const findingIdentifiers = foundFindings.map((f: AwsSecurityFinding) => ({
      Id: f.Id!,
      ProductArn: f.ProductArn!,
    }));

    let resp;
    try {
      resp = await client.send(
        new BatchUpdateFindingsCommand({
          FindingIdentifiers: findingIdentifiers,
          Workflow: { Status: status },
          Note: { Text: note, UpdatedBy: "swamp-securityhub-findings" },
        }),
      );
    } catch (err) {
      wrapApiError(`BatchUpdateFindings (set status to ${status})`, {
        findingCount: findingIdentifiers.length,
      }, err);
    }

    const notFound = findingArns.filter(
      (arn) => !foundFindings.some((f: AwsSecurityFinding) => f.Id === arn),
    );

    const data = {
      updated: resp.ProcessedFindings?.length ?? 0,
      failed: (resp.UnprocessedFindings?.length ?? 0) + notFound.length,
      failures: [
        ...(resp.UnprocessedFindings ?? []).map((
          f: {
            FindingIdentifier?: { Id?: string };
            ErrorCode?: string;
            ErrorMessage?: string;
          },
        ) => ({
          findingArn: f.FindingIdentifier?.Id ?? "",
          errorCode: f.ErrorCode ?? "",
          errorMessage: f.ErrorMessage ?? "",
        })),
        ...notFound.map((arn) => ({
          findingArn: arn,
          errorCode: "FindingNotFound",
          errorMessage: "Finding ARN not found in GetFindings lookup",
        })),
      ],
      newStatus: status,
      note,
      updatedAt: new Date().toISOString(),
    };

    context.logger.info(
      "Update complete: {updated} updated, {failed} failed",
      { updated: data.updated, failed: data.failed },
    );

    const suffix = hashInstanceName({
      status,
      arns: [...findingArns].sort(),
      n: note,
    });
    const handle = await context.writeResource(
      "update_result",
      suffix,
      data,
    );
    return { dataHandles: [handle] };
  } finally {
    client.destroy();
  }
}
