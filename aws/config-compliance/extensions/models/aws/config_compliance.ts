/**
 * AWS Config Compliance Model — observe compliance evaluations from AWS Config
 * as typed queryable data.
 *
 * This model reads evaluation results from AWS Config rules. It does not manage
 * Config rules or recorders — use @swamp/aws/config for infrastructure management.
 *
 * @module
 */
// SPDX-License-Identifier: Apache-2.0

import { z } from "npm:zod@4.6.7";
import {
  ConfigServiceClient,
  DescribeComplianceByConfigRuleCommand,
  DescribeConfigRulesCommand,
  GetComplianceDetailsByConfigRuleCommand,
} from "npm:@aws-sdk/client-config-service@3.1179.0";
import {
  GetCallerIdentityCommand,
  STSClient,
} from "npm:@aws-sdk/client-sts@3.1179.0";
import { fromIni } from "npm:@aws-sdk/credential-providers@3.1179.0";

const EXTENSION_NAME = "@webframp/aws/config-compliance";

const MAX_PAGES = 20;

// =============================================================================
// Schemas
// =============================================================================

const GlobalArgsSchema = z.object({
  region: z.string().default("us-east-1").describe("AWS region to query"),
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

const ComplianceEvaluationSchema = z.object({
  resourceId: z.string(),
  resourceType: z.string(),
  resourceArn: z.string().nullable(),
  accountId: z.string(),
  region: z.string(),
  complianceType: z.enum([
    "COMPLIANT",
    "NON_COMPLIANT",
    "NOT_APPLICABLE",
    "INSUFFICIENT_DATA",
  ]),
  configRuleName: z.string(),
  annotation: z.string().nullable(),
  evaluatedAt: z.string(),
});

const RuleSummarySchema = z.object({
  configRuleName: z.string(),
  complianceType: z.string(),
  compliantCount: z.number(),
  nonCompliantCount: z.number(),
  source: z.string(),
  scope: z.string().nullable(),
});

const ComplianceResultSchema = z.object({
  fetchedAt: z.string(),
  durationMs: z.number().optional().describe(
    "Method execution duration in milliseconds",
  ),
  collectedBy: z.string().optional().describe(
    "Extension that collected this data",
  ),
  accountId: z.string(),
  region: z.string(),
  evaluations: z.array(ComplianceEvaluationSchema),
  summary: z.object({
    totalRules: z.number(),
    compliantRules: z.number(),
    nonCompliantRules: z.number(),
    totalEvaluations: z.number(),
    nonCompliantResources: z.number(),
  }),
});

const RuleListSchema = z.object({
  fetchedAt: z.string(),
  durationMs: z.number().optional().describe(
    "Method execution duration in milliseconds",
  ),
  collectedBy: z.string().optional().describe(
    "Extension that collected this data",
  ),
  region: z.string(),
  rules: z.array(RuleSummarySchema),
});

// =============================================================================
// Context type
// =============================================================================

type ConfigComplianceContext = {
  globalArgs: GlobalArgs;
  writeResource: (
    spec: string,
    instance: string,
    data: unknown,
  ) => Promise<{ name: string }>;
  readResource: (
    instance: string,
  ) => Promise<{ attributes: Record<string, unknown> } | null>;
  logger: {
    info: (msg: string, props: Record<string, unknown>) => void;
    warn: (msg: string, props: Record<string, unknown>) => void;
    error: (msg: string, props: Record<string, unknown>) => void;
  };
};

// =============================================================================
// Helpers
// =============================================================================

async function getAccountId(globalArgs: GlobalArgs): Promise<string> {
  const sts = new STSClient(makeClientConfig(globalArgs));
  try {
    const resp = await sts.send(new GetCallerIdentityCommand({}));
    return resp.Account ?? "unknown";
  } catch (err) {
    throw new Error(
      `GetCallerIdentity failed (region=${globalArgs.region}${
        globalArgs.profile ? `, profile=${globalArgs.profile}` : ""
      }): ${err instanceof Error ? err.message : String(err)}`,
      { cause: err },
    );
  } finally {
    sts.destroy();
  }
}

// =============================================================================
// Model
// =============================================================================

/** AWS Config compliance observation model — stores evaluation results as typed queryable data. */
export const model = {
  type: "@webframp/aws/config-compliance",
  version: "2026.11.29.1",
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
        "Error-message quality pass: no schema changes to stored resources",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },

    {
      toVersion: "2026.08.24.1",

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
      description: "No schema changes — dependency/license maintenance bump",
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
        "Stored results renamed from the reserved data name 'latest' to 'compliance-current' / 'summary-current'; attributes unchanged",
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
  globalArguments: GlobalArgsSchema,
  resources: {
    compliance: {
      description: "Full compliance evaluation results (non-compliant focus)",
      schema: ComplianceResultSchema,
      lifetime: "6h",
      garbageCollection: 5,
    },
    summary: {
      description: "Rule-level compliance summary",
      schema: RuleListSchema,
      lifetime: "1h",
      garbageCollection: 3,
    },
  },
  methods: {
    get_non_compliant: {
      description:
        "Fetch all non-compliant evaluations across Config rules. Primary output for drift-state consumption.",
      arguments: z.object({
        includeCompliant: z.boolean().optional().default(false).describe(
          "Also include COMPLIANT evaluations (larger output)",
        ),
      }),
      execute: async (
        args: { includeCompliant?: boolean },
        context: ConfigComplianceContext,
      ) => {
        const startMs = Date.now();
        const region = context.globalArgs.region;
        const client = new ConfigServiceClient(
          makeClientConfig(context.globalArgs),
        );
        const accountId = await getAccountId(context.globalArgs);

        try {
          // Step 1: Get all non-compliant rules
          const nonCompliantRules: string[] = [];
          let nextToken: string | undefined;
          let pages = 0;

          do {
            let resp;
            try {
              resp = await client.send(
                new DescribeComplianceByConfigRuleCommand({
                  ComplianceTypes: ["NON_COMPLIANT"],
                  NextToken: nextToken,
                }),
              );
            } catch (err) {
              throw new Error(
                `DescribeComplianceByConfigRule failed (region=${region}, ` +
                  `complianceTypes=NON_COMPLIANT, page=${pages}): ${
                    err instanceof Error ? err.message : String(err)
                  }`,
                { cause: err },
              );
            }
            for (const rule of resp.ComplianceByConfigRules ?? []) {
              if (rule.ConfigRuleName) {
                nonCompliantRules.push(rule.ConfigRuleName);
              }
            }
            nextToken = resp.NextToken;
            pages++;
          } while (nextToken && pages < MAX_PAGES);

          context.logger.info(
            "Found {count} non-compliant Config rules in {region}",
            { count: nonCompliantRules.length, region },
          );

          // Step 2: Get evaluation details for each non-compliant rule
          const evaluations: z.infer<typeof ComplianceEvaluationSchema>[] = [];

          for (const ruleName of nonCompliantRules) {
            let ruleToken: string | undefined;
            let rulePages = 0;

            do {
              let resp;
              try {
                resp = await client.send(
                  new GetComplianceDetailsByConfigRuleCommand({
                    ConfigRuleName: ruleName,
                    ComplianceTypes: args.includeCompliant
                      ? ["NON_COMPLIANT", "COMPLIANT"]
                      : ["NON_COMPLIANT"],
                    NextToken: ruleToken,
                  }),
                );
              } catch (err) {
                throw new Error(
                  `GetComplianceDetailsByConfigRule failed for rule ` +
                    `"${ruleName}" (region=${region}, page=${rulePages}): ${
                      err instanceof Error ? err.message : String(err)
                    }`,
                  { cause: err },
                );
              }

              for (const result of resp.EvaluationResults ?? []) {
                const qualifier = result.EvaluationResultIdentifier
                  ?.EvaluationResultQualifier;
                if (!qualifier?.ResourceId) continue;

                evaluations.push({
                  resourceId: qualifier.ResourceId,
                  resourceType: qualifier.ResourceType ?? "Unknown",
                  resourceArn: null,
                  accountId,
                  region,
                  complianceType: (result.ComplianceType as
                    | "COMPLIANT"
                    | "NON_COMPLIANT"
                    | "NOT_APPLICABLE"
                    | "INSUFFICIENT_DATA") ?? "INSUFFICIENT_DATA",
                  configRuleName: ruleName,
                  annotation: result.Annotation ?? null,
                  evaluatedAt: result.ResultRecordedTime?.toISOString() ??
                    new Date().toISOString(),
                });
              }

              ruleToken = resp.NextToken;
              rulePages++;
            } while (ruleToken && rulePages < MAX_PAGES);
          }

          const nonCompliantCount = evaluations.filter(
            (e) => e.complianceType === "NON_COMPLIANT",
          ).length;

          const result = {
            fetchedAt: new Date().toISOString(),
            accountId,
            region,
            evaluations,
            summary: {
              totalRules: nonCompliantRules.length,
              compliantRules: 0,
              nonCompliantRules: nonCompliantRules.length,
              totalEvaluations: evaluations.length,
              nonCompliantResources: nonCompliantCount,
            },
          };

          const handle = await context.writeResource(
            "compliance",
            "compliance-current",
            {
              ...result,
              fetchedAt: new Date().toISOString(),
              durationMs: Date.now() - startMs,
              collectedBy: EXTENSION_NAME,
            },
          );

          context.logger.info(
            "Stored {count} non-compliant evaluations across {rules} rules",
            { count: nonCompliantCount, rules: nonCompliantRules.length },
          );

          return { dataHandles: [handle] };
        } finally {
          client.destroy();
        }
      },
    },

    get_compliance_summary: {
      description: "Get rule-level compliance summary with counts per rule",
      arguments: z.object({}),
      execute: async (
        _args: Record<string, never>,
        context: ConfigComplianceContext,
      ) => {
        const startMs = Date.now();
        const region = context.globalArgs.region;
        const client = new ConfigServiceClient(
          makeClientConfig(context.globalArgs),
        );

        try {
          // Get all rules with their compliance status
          const rules: z.infer<typeof RuleSummarySchema>[] = [];
          let nextToken: string | undefined;
          let pages = 0;

          do {
            let resp;
            try {
              resp = await client.send(
                new DescribeComplianceByConfigRuleCommand({
                  NextToken: nextToken,
                }),
              );
            } catch (err) {
              throw new Error(
                `DescribeComplianceByConfigRule failed while building ` +
                  `compliance summary (region=${region}, page=${pages}): ${
                    err instanceof Error ? err.message : String(err)
                  }`,
                { cause: err },
              );
            }

            for (const rule of resp.ComplianceByConfigRules ?? []) {
              if (!rule.ConfigRuleName) continue;
              const counts = rule.Compliance?.ComplianceContributorCount;
              rules.push({
                configRuleName: rule.ConfigRuleName,
                complianceType: rule.Compliance?.ComplianceType ?? "UNKNOWN",
                compliantCount: counts?.CappedCount ?? 0,
                nonCompliantCount: counts?.CappedCount ?? 0,
                source: "AWS",
                scope: null,
              });
            }
            nextToken = resp.NextToken;
            pages++;
          } while (nextToken && pages < MAX_PAGES);

          // Enrich with rule metadata
          let ruleToken: string | undefined;
          let rulePages = 0;
          const ruleMetadata = new Map<
            string,
            { source: string; scope: string | null }
          >();

          do {
            let resp;
            try {
              resp = await client.send(
                new DescribeConfigRulesCommand({ NextToken: ruleToken }),
              );
            } catch (err) {
              throw new Error(
                `DescribeConfigRules failed while enriching compliance ` +
                  `summary (region=${region}, page=${rulePages}): ${
                    err instanceof Error ? err.message : String(err)
                  }`,
                { cause: err },
              );
            }
            for (const rule of resp.ConfigRules ?? []) {
              if (!rule.ConfigRuleName) continue;
              ruleMetadata.set(rule.ConfigRuleName, {
                source: rule.Source?.Owner ?? "UNKNOWN",
                scope: rule.Scope?.ComplianceResourceTypes?.join(", ") ?? null,
              });
            }
            ruleToken = resp.NextToken;
            rulePages++;
          } while (ruleToken && rulePages < MAX_PAGES);

          for (const rule of rules) {
            const meta = ruleMetadata.get(rule.configRuleName);
            if (meta) {
              rule.source = meta.source;
              rule.scope = meta.scope;
            }
          }

          const result = {
            fetchedAt: new Date().toISOString(),
            region,
            rules,
          };

          const handle = await context.writeResource(
            "summary",
            "summary-current",
            {
              ...result,
              fetchedAt: new Date().toISOString(),
              durationMs: Date.now() - startMs,
              collectedBy: EXTENSION_NAME,
            },
          );

          context.logger.info("Found {count} Config rules in {region}", {
            count: rules.length,
            region,
          });

          return { dataHandles: [handle] };
        } finally {
          client.destroy();
        }
      },
    },

    list_rules: {
      description: "List active AWS Config rules with their source and scope",
      arguments: z.object({}),
      execute: async (
        _args: Record<string, never>,
        context: ConfigComplianceContext,
      ) => {
        const startMs = Date.now();
        const region = context.globalArgs.region;
        const client = new ConfigServiceClient(
          makeClientConfig(context.globalArgs),
        );

        try {
          const rules: z.infer<typeof RuleSummarySchema>[] = [];
          let nextToken: string | undefined;
          let pages = 0;

          do {
            let resp;
            try {
              resp = await client.send(
                new DescribeConfigRulesCommand({ NextToken: nextToken }),
              );
            } catch (err) {
              throw new Error(
                `DescribeConfigRules failed while listing rules (region=${region}, page=${pages}): ${
                  err instanceof Error ? err.message : String(err)
                }`,
                { cause: err },
              );
            }
            for (const rule of resp.ConfigRules ?? []) {
              if (!rule.ConfigRuleName) continue;
              rules.push({
                configRuleName: rule.ConfigRuleName,
                complianceType: "UNKNOWN",
                compliantCount: 0,
                nonCompliantCount: 0,
                source: rule.Source?.Owner ?? "UNKNOWN",
                scope: rule.Scope?.ComplianceResourceTypes?.join(", ") ?? null,
              });
            }
            nextToken = resp.NextToken;
            pages++;
          } while (nextToken && pages < MAX_PAGES);

          const result = {
            fetchedAt: new Date().toISOString(),
            region,
            rules,
          };

          const handle = await context.writeResource(
            "summary",
            "rules",
            {
              ...result,
              fetchedAt: new Date().toISOString(),
              durationMs: Date.now() - startMs,
              collectedBy: EXTENSION_NAME,
            },
          );

          context.logger.info("Listed {count} Config rules in {region}", {
            count: rules.length,
            region,
          });

          return { dataHandles: [handle] };
        } finally {
          client.destroy();
        }
      },
    },
  },
};
