/**
 * AWS GuardDuty operations model for swamp.
 *
 * Provides methods to list and inspect GuardDuty findings from a
 * delegated administrator account, covering all member accounts
 * in an AWS Organization. Also lists member account enrollment status.
 *
 * @module
 */
// SPDX-License-Identifier: Apache-2.0

import { z } from "npm:zod@4.6.7";
import {
  type Condition,
  type Finding,
  GetFindingsCommand,
  GuardDutyClient,
  ListDetectorsCommand,
  ListFindingsCommand,
  ListMembersCommand,
  type Member,
} from "npm:@aws-sdk/client-guardduty@3.1179.0";
import { fromIni } from "npm:@aws-sdk/credential-providers@3.1179.0";

const EXTENSION_NAME = "@webframp/aws/guardduty";

// =============================================================================
// Schemas
// =============================================================================

const GlobalArgsSchema = z.object({
  region: z
    .string()
    .default("us-east-1")
    .describe("AWS region for GuardDuty"),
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
  type: z.string(),
  severity: z.number(),
  title: z.string(),
  description: z.string(),
  accountId: z.string(),
  region: z.string(),
  resourceType: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

const FindingListSchema = z.object({
  findings: z.array(FindingSummarySchema),
  count: z.number(),
  truncated: z.boolean(),
  filters: z.object({
    typePrefix: z.string().nullable(),
    severityMin: z.number().nullable(),
    accountId: z.string().nullable(),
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
  type: z.string(),
  severity: z.number(),
  title: z.string(),
  description: z.string(),
  accountId: z.string(),
  region: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
  resource: z.record(z.string(), z.unknown()),
  service: z.record(z.string(), z.unknown()),
});

const FindingDetailsSchema = z.object({
  findings: z.array(FindingDetailSchema),
  count: z.number(),
  fetchedAt: z.string(),
  durationMs: z.number().optional().describe(
    "Method execution duration in milliseconds",
  ),
  collectedBy: z.string().optional().describe(
    "Extension that collected this data",
  ),
});

const MemberSchema = z.object({
  accountId: z.string(),
  email: z.string(),
  relationshipStatus: z.string(),
  invitedAt: z.string().nullable(),
  updatedAt: z.string().nullable(),
  detectorId: z.string().nullable(),
});

const MemberListSchema = z.object({
  members: z.array(MemberSchema),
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

// =============================================================================
// Helpers
// =============================================================================

function parseRelativeTime(timeStr: string): Date {
  const now = new Date();
  const match = timeStr.toLowerCase().match(/^(\d+)([mhd])$/);
  if (match) {
    const value = parseInt(match[1], 10);
    const unit = match[2];
    switch (unit) {
      case "m":
        return new Date(now.getTime() - value * 60 * 1000);
      case "h":
        return new Date(now.getTime() - value * 60 * 60 * 1000);
      case "d":
        return new Date(now.getTime() - value * 24 * 60 * 60 * 1000);
      default:
        throw new Error(`Unknown time unit: ${unit}`);
    }
  }
  const parsed = new Date(timeStr);
  if (!isNaN(parsed.getTime())) return parsed;
  throw new Error(`Cannot parse time: ${timeStr}`);
}

async function getDetectorId(
  client: GuardDutyClient,
  logger?: { info: (msg: string, props: Record<string, unknown>) => void },
  region?: string,
): Promise<string> {
  let resp;
  try {
    resp = await client.send(new ListDetectorsCommand({}));
  } catch (err) {
    throw new Error(
      `Failed to list GuardDuty detectors in ${
        region ?? "the configured region"
      }: ${err instanceof Error ? err.message : String(err)}`,
      { cause: err },
    );
  }
  const ids = resp.DetectorIds || [];
  if (ids.length === 0) {
    const regionLabel = region ?? "the configured region";
    throw new Error(
      `No GuardDuty detector found in ${regionLabel}.\n\n` +
        "GuardDuty must be enabled before querying findings. " +
        "Create a detector using the infrastructure model:\n\n" +
        "  swamp model create @swamp/aws/guardduty/detector my-detector " +
        `--global-arg region=${region ?? "us-east-1"}\n` +
        "  swamp model method run my-detector create\n\n" +
        "Then retry this command.",
    );
  }
  if (ids.length > 1 && logger) {
    logger.info("Multiple detectors found, using {id}", { id: ids[0] });
  }
  return ids[0];
}

function mapFindingSummary(
  f: Finding,
): z.infer<typeof FindingSummarySchema> {
  return {
    id: f.Id || "",
    type: f.Type || "",
    severity: f.Severity ?? 0,
    title: f.Title || "",
    description: f.Description || "",
    accountId: f.AccountId || "",
    region: f.Region || "",
    resourceType: f.Resource?.ResourceType || null,
    createdAt: f.CreatedAt ? String(f.CreatedAt) : "",
    updatedAt: f.UpdatedAt ? String(f.UpdatedAt) : "",
  };
}

function mapFindingDetail(
  f: Finding,
): z.infer<typeof FindingDetailSchema> {
  return {
    id: f.Id || "",
    type: f.Type || "",
    severity: f.Severity ?? 0,
    title: f.Title || "",
    description: f.Description || "",
    accountId: f.AccountId || "",
    region: f.Region || "",
    createdAt: f.CreatedAt ? String(f.CreatedAt) : "",
    updatedAt: f.UpdatedAt ? String(f.UpdatedAt) : "",
    resource: (f.Resource as Record<string, unknown> | undefined) ?? {},
    service: (f.Service as Record<string, unknown> | undefined) ?? {},
  };
}

function mapMember(m: Member): z.infer<typeof MemberSchema> {
  return {
    accountId: m.AccountId || "",
    email: m.Email || "",
    relationshipStatus: m.RelationshipStatus || "",
    invitedAt: m.InvitedAt ? String(m.InvitedAt) : null,
    updatedAt: m.UpdatedAt ? String(m.UpdatedAt) : null,
    detectorId: m.DetectorId ?? null,
  };
}

// =============================================================================
// Model Definition
// =============================================================================

/**
 * GuardDuty extension model — list findings, get finding details,
 * and list member accounts from a delegated administrator.
 */
export const model = {
  type: "@webframp/aws/guardduty",
  version: "2026.11.29.1",
  globalArguments: GlobalArgsSchema,
  upgrades: [
    {
      toVersion: "2026.07.30.1",
      description: "Add optional profile global argument for multi-account use",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.07.30.2",
      description: "Improve pre-flight error when no GuardDuty detector exists",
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
      description: "Error-message quality improvements, no schema changes",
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
      description: "List of GuardDuty finding summaries",
      schema: FindingListSchema,
      lifetime: "30m" as const,
      garbageCollection: 5,
    },
    finding_details: {
      description: "Full GuardDuty finding details",
      schema: FindingDetailsSchema,
      lifetime: "1h" as const,
      garbageCollection: 10,
    },
    member_list: {
      description: "GuardDuty member account enrollment",
      schema: MemberListSchema,
      lifetime: "1h" as const,
      garbageCollection: 5,
    },
  },

  methods: {
    list_findings: {
      description:
        "List GuardDuty findings with optional filters for type, severity, time window, and account",
      arguments: z.object({
        typePrefix: z
          .string()
          .optional()
          .describe(
            "Filter by finding type prefix (e.g. UnauthorizedAccess, CredentialAccess, Recon)",
          ),
        severityMin: z
          .number()
          .min(0)
          .max(10)
          .optional()
          .describe("Minimum severity threshold (0-10)"),
        accountId: z
          .string()
          .optional()
          .describe("Filter to a specific member account ID"),
        startTime: z
          .string()
          .default("24h")
          .describe("Start time (ISO date or relative: 1h, 30m, 7d)"),
        endTime: z
          .string()
          .optional()
          .describe("End time (ISO date, defaults to now)"),
        limit: z
          .number()
          .min(1)
          .max(500)
          .default(50)
          .describe("Maximum number of findings to return"),
      }),
      execute: async (
        args: {
          typePrefix?: string;
          severityMin?: number;
          accountId?: string;
          startTime: string;
          endTime?: string;
          limit: number;
        },
        context: {
          globalArgs: GlobalArgs;
          writeResource: (
            spec: string,
            instance: string,
            data: unknown,
          ) => Promise<{ name: string }>;
          logger: {
            info: (msg: string, props: Record<string, unknown>) => void;
          };
        },
      ) => {
        const startMs = Date.now();
        const client = new GuardDutyClient(
          makeClientConfig(context.globalArgs),
        );
        try {
          const detectorId = await getDetectorId(
            client,
            context.logger,
            context.globalArgs.region,
          );

          const startTime = parseRelativeTime(args.startTime);
          const endTime = args.endTime
            ? parseRelativeTime(args.endTime)
            : new Date();

          // Build filter criteria
          const criterion: Record<string, Condition> = {
            updatedAt: {
              GreaterThanOrEqual: startTime.getTime(),
              LessThanOrEqual: endTime.getTime(),
            },
          };
          if (args.severityMin !== undefined) {
            criterion["severity"] = { GreaterThanOrEqual: args.severityMin };
          }
          if (args.accountId) {
            criterion["accountId"] = { Eq: [args.accountId] };
          }

          // List finding IDs — when using typePrefix, fetch more to compensate
          // for client-side filtering, but cap to avoid unbounded API calls
          const maxIds = args.typePrefix ? args.limit * 20 : args.limit;
          const allIds: string[] = [];
          let nextToken: string | undefined;
          do {
            const batchSize = Math.min(50, maxIds - allIds.length);
            if (batchSize <= 0) break;
            let resp;
            try {
              resp = await client.send(
                new ListFindingsCommand({
                  DetectorId: detectorId,
                  FindingCriteria: { Criterion: criterion },
                  MaxResults: batchSize,
                  NextToken: nextToken,
                }),
              );
            } catch (err) {
              throw new Error(
                `Failed to list GuardDuty findings for detector "${detectorId}": ${
                  err instanceof Error ? err.message : String(err)
                }`,
                { cause: err },
              );
            }
            if (resp.FindingIds) {
              allIds.push(...resp.FindingIds);
            }
            nextToken = resp.NextToken;
          } while (nextToken && allIds.length < maxIds);
          const capReached = allIds.length >= maxIds;

          // Fetch details in batches of 50
          const findings: z.infer<typeof FindingSummarySchema>[] = [];
          for (let i = 0; i < allIds.length; i += 50) {
            const batch = allIds.slice(i, i + 50);
            let resp;
            try {
              resp = await client.send(
                new GetFindingsCommand({
                  DetectorId: detectorId,
                  FindingIds: batch,
                }),
              );
            } catch (err) {
              throw new Error(
                `Failed to get details for ${batch.length} GuardDuty finding(s) (detector "${detectorId}"): ${
                  err instanceof Error ? err.message : String(err)
                }`,
                { cause: err },
              );
            }
            if (resp.Findings) {
              findings.push(...resp.Findings.map(mapFindingSummary));
            }
          }

          // Apply client-side prefix filter and enforce limit
          const matched = args.typePrefix
            ? findings.filter((f) => f.type.startsWith(args.typePrefix!))
            : findings;
          const filtered = matched.slice(0, args.limit);

          const instanceParts = [
            args.typePrefix ?? "_all",
            args.severityMin !== undefined ? `sev${args.severityMin}` : null,
            args.accountId ?? null,
          ].filter(Boolean);
          const instanceName = instanceParts.join("__").replace(
            /[^a-zA-Z0-9_-]/g,
            "-",
          );

          const handle = await context.writeResource(
            "finding_list",
            instanceName,
            {
              findings: filtered,
              count: filtered.length,
              truncated: nextToken !== undefined || capReached ||
                matched.length > args.limit,
              filters: {
                typePrefix: args.typePrefix || null,
                severityMin: args.severityMin ?? null,
                accountId: args.accountId || null,
                startTime: startTime.toISOString(),
                endTime: endTime.toISOString(),
              },
              fetchedAt: new Date().toISOString(),
              durationMs: Date.now() - startMs,
              collectedBy: EXTENSION_NAME,
            },
          );

          context.logger.info("Found {count} findings", {
            count: filtered.length,
          });
          return { dataHandles: [handle] };
        } finally {
          client.destroy();
        }
      },
    },

    get_finding_details: {
      description:
        "Get full details for specific findings by ID, including resource and service action data",
      arguments: z.object({
        findingIds: z
          .array(z.string())
          .min(1, "at least one finding ID required")
          .max(50)
          .describe("Finding IDs to retrieve (max 50)"),
      }),
      execute: async (
        args: { findingIds: string[] },
        context: {
          globalArgs: GlobalArgs;
          writeResource: (
            spec: string,
            instance: string,
            data: unknown,
          ) => Promise<{ name: string }>;
          logger: {
            info: (msg: string, props: Record<string, unknown>) => void;
          };
        },
      ) => {
        const startMs = Date.now();
        const client = new GuardDutyClient(
          makeClientConfig(context.globalArgs),
        );
        try {
          const detectorId = await getDetectorId(
            client,
            context.logger,
            context.globalArgs.region,
          );

          const ids = args.findingIds.slice(0, 50);

          // Build a stable, collision-resistant instance name
          const instanceSuffix = ids.length === 1 ? ids[0] : Array.from(
            new Uint8Array(
              await crypto.subtle.digest(
                "SHA-1",
                new TextEncoder().encode(ids.slice().sort().join(",")),
              ),
            ),
          ).map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 16);

          let resp;
          try {
            resp = await client.send(
              new GetFindingsCommand({
                DetectorId: detectorId,
                FindingIds: ids,
              }),
            );
          } catch (err) {
            throw new Error(
              `Failed to get GuardDuty finding details for ID(s) [${
                ids.join(", ")
              }] (detector "${detectorId}"): ${
                err instanceof Error ? err.message : String(err)
              }`,
              { cause: err },
            );
          }

          const findings = (resp.Findings || []).map(mapFindingDetail);

          const handle = await context.writeResource(
            "finding_details",
            `details-${instanceSuffix}`.replace(/[^a-zA-Z0-9_-]/g, "-"),
            {
              findings,
              count: findings.length,
              fetchedAt: new Date().toISOString(),
              durationMs: Date.now() - startMs,
              collectedBy: EXTENSION_NAME,
            },
          );

          context.logger.info("Retrieved {count} finding details", {
            count: findings.length,
          });
          return { dataHandles: [handle] };
        } finally {
          client.destroy();
        }
      },
    },

    list_members: {
      description: "List GuardDuty member accounts and their enrollment status",
      arguments: z.object({
        onlyAssociated: z
          .boolean()
          .default(true)
          .describe("Only return associated (active) members"),
        limit: z
          .number()
          .min(1)
          .max(1000)
          .default(500)
          .describe("Maximum number of members to return"),
      }),
      execute: async (
        args: { onlyAssociated: boolean; limit: number },
        context: {
          globalArgs: GlobalArgs;
          writeResource: (
            spec: string,
            instance: string,
            data: unknown,
          ) => Promise<{ name: string }>;
          logger: {
            info: (msg: string, props: Record<string, unknown>) => void;
          };
        },
      ) => {
        const startMs = Date.now();
        const client = new GuardDutyClient(
          makeClientConfig(context.globalArgs),
        );
        try {
          const detectorId = await getDetectorId(
            client,
            context.logger,
            context.globalArgs.region,
          );

          const members: z.infer<typeof MemberSchema>[] = [];
          let nextToken: string | undefined;
          do {
            let resp;
            try {
              resp = await client.send(
                new ListMembersCommand({
                  DetectorId: detectorId,
                  OnlyAssociated: args.onlyAssociated ? "true" : "false",
                  MaxResults: Math.min(50, args.limit - members.length),
                  NextToken: nextToken,
                }),
              );
            } catch (err) {
              throw new Error(
                `Failed to list GuardDuty member accounts for detector "${detectorId}": ${
                  err instanceof Error ? err.message : String(err)
                }`,
                { cause: err },
              );
            }
            if (resp.Members) {
              members.push(...resp.Members.map(mapMember));
            }
            nextToken = resp.NextToken;
          } while (nextToken && members.length < args.limit);

          const truncated = nextToken !== undefined ||
            members.length > args.limit;
          const result = members.slice(0, args.limit);

          const handle = await context.writeResource("member_list", "members", {
            members: result,
            count: result.length,
            truncated,
            fetchedAt: new Date().toISOString(),
            durationMs: Date.now() - startMs,
            collectedBy: EXTENSION_NAME,
          });

          context.logger.info("Found {count} member accounts", {
            count: result.length,
          });
          return { dataHandles: [handle] };
        } finally {
          client.destroy();
        }
      },
    },
  },
};
