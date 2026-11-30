/**
 * AWS CloudWatch Logs operations model for swamp.
 *
 * Provides methods to query and analyze CloudWatch Logs, including log group
 * discovery, Logs Insights queries, error pattern analysis, and recent event
 * filtering. Uses the AWS SDK v3 CloudWatch Logs client with the default
 * credential chain.
 *
 * @module
 */
// SPDX-License-Identifier: Apache-2.0

import { z } from "npm:zod@4.6.7";
import {
  CloudWatchLogsClient,
  type CloudWatchLogsClientConfig,
  DescribeLogGroupsCommand,
  FilterLogEventsCommand,
  GetQueryResultsCommand,
  StartQueryCommand,
  StopQueryCommand,
} from "npm:@aws-sdk/client-cloudwatch-logs@3.1179.0";
import { fromIni } from "npm:@aws-sdk/credential-providers@3.1179.0";

const EXTENSION_NAME = "@webframp/aws/logs";

/** StartQuery's documented cap on queryString length. */
const QUERY_STRING_MAX = 10000;

/** StartQuery's documented maximum for `limit`. */
const QUERY_LIMIT_MAX = 100000;

/**
 * GetQueryResults returns at most 10,000 rows per call and the rest via
 * `nextToken`. QUERY_LIMIT_MAX / 10,000 pages plus one bounds the loop.
 */
const MAX_RESULT_PAGES = 11;

// =============================================================================
// Schemas
// =============================================================================

const GlobalArgsSchema = z.object({
  region: z
    .string()
    .default("us-east-1")
    .describe("AWS region for CloudWatch Logs"),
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

const LogGroupSchema = z.object({
  name: z.string(),
  arn: z.string().nullable(),
  creationTime: z.string().nullable(),
  retentionDays: z.number().nullable(),
  storedBytes: z.number().nullable(),
  logGroupClass: z.string().nullable(),
});

const LogGroupListSchema = z.object({
  logGroups: z.array(LogGroupSchema),
  count: z.number(),
  fetchedAt: z.string(),
  durationMs: z.number().optional().describe(
    "Method execution duration in milliseconds",
  ),
  collectedBy: z.string().optional().describe(
    "Extension that collected this data",
  ),
});

const LogEventSchema = z.object({
  timestamp: z.string(),
  message: z.string(),
  logStreamName: z.string().nullable(),
});

const LogQueryResultSchema = z.object({
  queryId: z.string(),
  status: z.string(),
  results: z.array(z.record(z.string(), z.string())),
  statistics: z.object({
    recordsMatched: z.number(),
    recordsScanned: z.number(),
    bytesScanned: z.number(),
  }).nullable(),
  fetchedAt: z.string(),
  limit: z.number().nullable().optional().describe(
    "StartQuery limit that was passed, or null when the API default applied",
  ),
  truncated: z.boolean().nullable().optional().describe(
    "True when the row limit was reached (or pagination was capped), so more " +
      "rows may exist. Null when no limit was passed and it cannot be known.",
  ),
  durationMs: z.number().optional().describe(
    "Method execution duration in milliseconds",
  ),
  collectedBy: z.string().optional().describe(
    "Extension that collected this data",
  ),
});

const ErrorPatternSchema = z.object({
  pattern: z.string(),
  count: z.number(),
  firstOccurrence: z.string().nullable(),
  lastOccurrence: z.string().nullable(),
  sampleMessages: z.array(z.string()),
});

const ErrorAnalysisSchema = z.object({
  logGroupName: z.string(),
  timeRange: z.object({
    start: z.string(),
    end: z.string(),
  }),
  totalErrors: z.number(),
  patterns: z.array(ErrorPatternSchema),
  fetchedAt: z.string(),
  durationMs: z.number().optional().describe(
    "Method execution duration in milliseconds",
  ),
  collectedBy: z.string().optional().describe(
    "Extension that collected this data",
  ),
});

// =============================================================================
// Helper Functions
// =============================================================================

/**
 * Deterministic short hash (SHA-1, first 16 hex chars) for building stable,
 * collision-resistant resource instance names from variable-length inputs such
 * as a set of log group names plus a query string. Keeps re-runs of the same
 * query idempotent instead of writing a fresh resource on every invocation.
 */
async function shortHash(input: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-1",
    new TextEncoder().encode(input),
  );
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("")
    .slice(0, 16);
}

function parseRelativeTime(timeStr: string): Date {
  const now = new Date();

  // Handle relative times like "1h", "30m", "2d"
  const match = timeStr.match(/^(\d+)([mhd])$/);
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
    }
  }

  // Try parsing as ISO date
  const parsed = new Date(timeStr);
  if (!isNaN(parsed.getTime())) {
    return parsed;
  }

  // Default to 1 hour ago
  return new Date(now.getTime() - 60 * 60 * 1000);
}

/**
 * Build a CloudWatchLogsClient with region and optional profile credentials.
 * When `profile` is set, credentials resolve via fromIni (supports SSO token
 * cache and shared config). When absent, the default credential chain applies.
 */
function makeClient(globalArgs: GlobalArgs): CloudWatchLogsClient {
  const config: CloudWatchLogsClientConfig = { region: globalArgs.region };
  if (globalArgs.profile) {
    config.credentials = fromIni({ profile: globalArgs.profile });
  }
  return new CloudWatchLogsClient(config);
}

async function waitForQueryCompletion(
  client: CloudWatchLogsClient,
  queryId: string,
  maxWaitMs: number = 30000,
  requireComplete: boolean = true,
): Promise<{
  status: string;
  results: Array<Record<string, string>>;
  statistics: {
    recordsMatched: number;
    recordsScanned: number;
    bytesScanned: number;
  } | null;
  pagesCapped: boolean;
}> {
  const startTime = Date.now();
  let status = "Running";
  let results: Array<Record<string, string>> = [];
  let statistics: {
    recordsMatched: number;
    recordsScanned: number;
    bytesScanned: number;
  } | null = null;
  let nextToken: string | undefined;

  while (Date.now() - startTime < maxWaitMs) {
    const command = new GetQueryResultsCommand({ queryId });
    let response;
    try {
      response = await client.send(command);
    } catch (err) {
      throw new Error(
        `Failed to get results for Logs Insights query "${queryId}": ${
          err instanceof Error ? err.message : String(err)
        }`,
        { cause: err },
      );
    }

    status = response.status || "Unknown";

    if (
      status === "Complete" || status === "Failed" || status === "Cancelled"
    ) {
      results = toRecords(response.results);
      nextToken = response.nextToken;

      if (response.statistics) {
        statistics = {
          recordsMatched: response.statistics.recordsMatched || 0,
          recordsScanned: response.statistics.recordsScanned || 0,
          bytesScanned: response.statistics.bytesScanned || 0,
        };
      }

      break;
    }

    // Wait before polling again
    await new Promise((resolve) => setTimeout(resolve, 500));
  }

  // Handle non-Complete terminal states
  if (requireComplete) {
    if (status === "Running" || status === "Scheduled") {
      // Query did not finish in time — cancel it to stop scanning
      try {
        await client.send(new StopQueryCommand({ queryId }));
      } catch {
        // Best-effort cancel; query may have completed between check and stop
      }
      throw new Error(
        `Query ${queryId} timed out after ${
          maxWaitMs / 1000
        }s (status: ${status}). ` +
          "Query was stopped by this method. Increase maxWaitSeconds or narrow the time range.",
      );
    }
    if (status === "Failed") {
      throw new Error(
        `Query ${queryId} failed. The Logs Insights query could not be executed.`,
      );
    }
    if (status === "Cancelled") {
      throw new Error(
        `Query ${queryId} was cancelled externally before completion.`,
      );
    }
    // Catch any unrecognized status that isn't Complete
    if (status !== "Complete") {
      throw new Error(
        `Query ${queryId} ended in unexpected status: ${status}. Results may be incomplete.`,
      );
    }
  }

  // A Complete query holds at most 10,000 rows per page; the rest come via
  // nextToken. Without this loop a larger result silently stops at 10,000.
  let pages = 1;
  while (status === "Complete" && nextToken && pages < MAX_RESULT_PAGES) {
    let page;
    try {
      page = await client.send(
        new GetQueryResultsCommand({ queryId, nextToken }),
      );
    } catch (err) {
      throw new Error(
        `Failed to get results page ${
          pages + 1
        } for Logs Insights query "${queryId}": ${
          err instanceof Error ? err.message : String(err)
        }`,
        { cause: err },
      );
    }
    results.push(...toRecords(page.results));
    nextToken = page.nextToken;
    pages++;
  }

  return {
    status,
    results,
    statistics,
    pagesCapped: status === "Complete" && Boolean(nextToken),
  };
}

function toRecords(
  rows: Array<Array<{ field?: string; value?: string }>> | undefined,
): Array<Record<string, string>> {
  return (rows ?? []).map((row) => {
    const record: Record<string, string> = {};
    for (const field of row) {
      if (field.field && field.value !== undefined) {
        record[field.field] = field.value;
      }
    }
    return record;
  });
}

// =============================================================================
// Model Definition
// =============================================================================

/**
 * CloudWatch Logs model definition.
 *
 * Exposes four methods -- `list_log_groups`, `query`, `find_errors`, and
 * `get_recent_events` -- backed by the AWS CloudWatch Logs SDK. Each method
 * writes its results to a typed swamp resource for downstream consumption in
 * workflows and reports.
 */
export const model = {
  type: "@webframp/aws/logs",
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
      description:
        "Fail on non-Complete query status instead of storing empty results",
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
        "Tighten find_errors/get_recent_events validation, no schema changes",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.08.21.2",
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
      description:
        "query: follow nextToken, optional limit/instanceName; added optional limit and truncated fields",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.09.24.2",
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
    log_groups: {
      description: "List of CloudWatch log groups",
      schema: LogGroupListSchema,
      lifetime: "1h" as const,
      garbageCollection: 5,
    },
    query_results: {
      description: "Results from a Logs Insights query",
      schema: LogQueryResultSchema,
      lifetime: "1d" as const,
      garbageCollection: 20,
    },
    error_analysis: {
      description: "Error pattern analysis results",
      schema: ErrorAnalysisSchema,
      lifetime: "1d" as const,
      garbageCollection: 10,
    },
  },

  methods: {
    list_log_groups: {
      description: "List CloudWatch log groups with optional prefix filter",
      arguments: z.object({
        prefix: z
          .string()
          .optional()
          .describe("Filter log groups by name prefix"),
        limit: z
          .number()
          .default(50)
          .describe("Maximum number of log groups to return"),
      }),
      execute: async (
        args: { prefix?: string; limit: number },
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
        const client = makeClient(context.globalArgs);
        try {
          const logGroups: z.infer<typeof LogGroupSchema>[] = [];
          let nextToken: string | undefined;

          do {
            const command = new DescribeLogGroupsCommand({
              logGroupNamePrefix: args.prefix,
              nextToken,
              limit: Math.min(50, args.limit - logGroups.length),
            });
            let response;
            try {
              response = await client.send(command);
            } catch (err) {
              throw new Error(
                `Failed to describe CloudWatch log groups${
                  args.prefix ? ` with prefix "${args.prefix}"` : ""
                } (region=${context.globalArgs.region}): ${
                  err instanceof Error ? err.message : String(err)
                }`,
                { cause: err },
              );
            }

            if (response.logGroups) {
              for (const lg of response.logGroups) {
                if (logGroups.length >= args.limit) break;
                logGroups.push({
                  name: lg.logGroupName || "",
                  arn: lg.arn || null,
                  creationTime: lg.creationTime
                    ? new Date(lg.creationTime).toISOString()
                    : null,
                  retentionDays: lg.retentionInDays || null,
                  storedBytes: lg.storedBytes || null,
                  logGroupClass: lg.logGroupClass || null,
                });
              }
            }

            nextToken = response.nextToken;
          } while (nextToken && logGroups.length < args.limit);

          const instanceName = args.prefix
            ? `prefix-${args.prefix.replace(/\//g, "-")}`
            : "all";

          const handle = await context.writeResource(
            "log_groups",
            instanceName,
            {
              logGroups,
              count: logGroups.length,
              fetchedAt: new Date().toISOString(),
              durationMs: Date.now() - startMs,
              collectedBy: EXTENSION_NAME,
            },
          );

          context.logger.info("Found {count} log groups", {
            count: logGroups.length,
          });
          return { dataHandles: [handle] };
        } finally {
          client.destroy();
        }
      },
    },

    query: {
      description: "Run a CloudWatch Logs Insights query",
      arguments: z.object({
        logGroupNames: z
          .array(z.string())
          .min(1, "at least one log group name required")
          .describe("Log group names to query"),
        queryString: z
          .string()
          .min(1, "queryString must not be empty")
          .max(
            QUERY_STRING_MAX,
            `queryString must be at most ${QUERY_STRING_MAX} characters (StartQuery limit)`,
          )
          .describe(
            "Logs Insights query string (e.g., 'fields @timestamp, @message | filter @message like /error/i | limit 50')",
          ),
        startTime: z
          .string()
          .default("1h")
          .describe("Start time (ISO date or relative: 1h, 30m, 2d)"),
        endTime: z
          .string()
          .optional()
          .describe("End time (ISO date, defaults to now)"),
        maxWaitSeconds: z
          .number()
          .default(30)
          .describe("Maximum seconds to wait for query completion"),
        requireComplete: z
          .boolean()
          .default(true)
          .describe(
            "Fail if the query does not reach Complete status. Set to false " +
              "to store partial/incomplete results without error.",
          ),
        limit: z
          .number()
          .int()
          .min(1)
          .max(QUERY_LIMIT_MAX)
          .optional()
          .describe(
            "Maximum rows to return, passed to StartQuery. Set it whenever " +
              "completeness matters: `truncated` is only known when it is set.",
          ),
        instanceName: z
          .string()
          .min(1)
          .optional()
          .describe(
            "Resource instance name to write. Defaults to a hash of the log " +
              "groups and query string. Set it to address the result from CEL.",
          ),
      }),
      execute: async (
        args: {
          logGroupNames: string[];
          queryString: string;
          startTime: string;
          endTime?: string;
          maxWaitSeconds: number;
          requireComplete?: boolean;
          limit?: number;
          instanceName?: string;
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
        const client = makeClient(context.globalArgs);
        try {
          const startTime = parseRelativeTime(args.startTime);
          const endTime = args.endTime
            ? parseRelativeTime(args.endTime)
            : new Date();

          // Start the query
          const startCommand = new StartQueryCommand({
            logGroupNames: args.logGroupNames,
            queryString: args.queryString,
            startTime: Math.floor(startTime.getTime() / 1000),
            endTime: Math.floor(endTime.getTime() / 1000),
            limit: args.limit,
          });

          let startResponse;
          try {
            startResponse = await client.send(startCommand);
          } catch (err) {
            throw new Error(
              `Failed to start Logs Insights query on log group(s) [${
                args.logGroupNames.join(", ")
              }]: ${err instanceof Error ? err.message : String(err)}`,
              { cause: err },
            );
          }
          const queryId = startResponse.queryId;

          if (!queryId) {
            throw new Error(
              `StartQuery for log group(s) [${
                args.logGroupNames.join(", ")
              }] returned no queryId`,
            );
          }

          context.logger.info("Started query {queryId}", { queryId });

          // Wait for completion
          const { status, results, statistics, pagesCapped } =
            await waitForQueryCompletion(
              client,
              queryId,
              args.maxWaitSeconds * 1000,
              args.requireComplete ?? true,
            );

          const truncated = pagesCapped ||
            (args.limit !== undefined ? results.length >= args.limit : null);

          const groupsKey = args.logGroupNames.slice().sort().join(",");
          const instanceName = args.instanceName ??
            `query-${await shortHash(`${groupsKey}\n${args.queryString}`)}`;

          const handle = await context.writeResource(
            "query_results",
            instanceName,
            {
              queryId,
              status,
              results,
              statistics,
              fetchedAt: new Date().toISOString(),
              limit: args.limit ?? null,
              truncated,
              durationMs: Date.now() - startMs,
              collectedBy: EXTENSION_NAME,
            },
          );

          context.logger.info(
            "Query {status}: {matched} records matched, {scanned} scanned",
            {
              status,
              matched: statistics?.recordsMatched || 0,
              scanned: statistics?.recordsScanned || 0,
            },
          );
          return { dataHandles: [handle] };
        } finally {
          client.destroy();
        }
      },
    },

    find_errors: {
      description:
        "Find and analyze error patterns in log groups using common error keywords",
      arguments: z.object({
        logGroupNames: z
          .array(z.string())
          .min(1)
          .describe("Log group names to search"),
        startTime: z
          .string()
          .default("1h")
          .describe("Start time (ISO date or relative: 1h, 30m, 2d)"),
        endTime: z
          .string()
          .optional()
          .describe("End time (ISO date, defaults to now)"),
        keywords: z
          .array(z.string())
          .default(["error", "exception", "fail", "fatal", "timeout"])
          .describe("Error keywords to search for"),
        limit: z
          .number()
          .default(100)
          .describe("Maximum number of error events to analyze"),
        maxWaitSeconds: z
          .number()
          .default(30)
          .describe("Maximum seconds to wait for query completion"),
      }),
      execute: async (
        args: {
          logGroupNames: string[];
          startTime: string;
          endTime?: string;
          keywords: string[];
          limit: number;
          maxWaitSeconds?: number;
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
        const client = makeClient(context.globalArgs);
        try {
          const startTime = parseRelativeTime(args.startTime);
          const endTime = args.endTime
            ? parseRelativeTime(args.endTime)
            : new Date();

          // Query for error patterns
          const queryString = `
            fields @timestamp, @message, @logStream
            | filter @message like /(?i)(${args.keywords.join("|")})/
            | sort @timestamp desc
            | limit ${args.limit}
          `;

          const startCommand = new StartQueryCommand({
            logGroupNames: args.logGroupNames,
            queryString,
            startTime: Math.floor(startTime.getTime() / 1000),
            endTime: Math.floor(endTime.getTime() / 1000),
          });

          let startResponse;
          try {
            startResponse = await client.send(startCommand);
          } catch (err) {
            throw new Error(
              `Failed to start error-pattern query on log group(s) [${
                args.logGroupNames.join(", ")
              }]: ${err instanceof Error ? err.message : String(err)}`,
              { cause: err },
            );
          }
          const queryId = startResponse.queryId;

          if (!queryId) {
            throw new Error(
              `StartQuery for error-pattern search on log group(s) [${
                args.logGroupNames.join(", ")
              }] returned no queryId`,
            );
          }

          const { results } = await waitForQueryCompletion(
            client,
            queryId,
            (args.maxWaitSeconds ?? 30) * 1000,
            true,
          );

          // Analyze patterns from results
          const patternCounts = new Map<
            string,
            {
              count: number;
              firstTs: string | null;
              lastTs: string | null;
              samples: string[];
            }
          >();

          for (const row of results) {
            const message = row["@message"] || "";
            const timestamp = row["@timestamp"] || "";

            // Extract a simplified pattern (remove timestamps, IDs, numbers)
            const pattern = message
              .replace(
                /\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}[^\s]*/g,
                "[TIMESTAMP]",
              )
              .replace(
                /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi,
                "[UUID]",
              )
              .replace(/\b\d+\b/g, "[NUM]")
              .substring(0, 200);

            const existing = patternCounts.get(pattern);
            if (existing) {
              existing.count++;
              if (timestamp < (existing.firstTs || "")) {
                existing.firstTs = timestamp;
              }
              if (timestamp > (existing.lastTs || "")) {
                existing.lastTs = timestamp;
              }
              if (existing.samples.length < 3) {
                existing.samples.push(message.substring(0, 500));
              }
            } else {
              patternCounts.set(pattern, {
                count: 1,
                firstTs: timestamp,
                lastTs: timestamp,
                samples: [message.substring(0, 500)],
              });
            }
          }

          // Convert to sorted array
          const patterns = [...patternCounts.entries()]
            .map(([pattern, data]) => ({
              pattern,
              count: data.count,
              firstOccurrence: data.firstTs,
              lastOccurrence: data.lastTs,
              sampleMessages: data.samples,
            }))
            .sort((a, b) => b.count - a.count)
            .slice(0, 20);

          const instanceName = `errors-${await shortHash(
            args.logGroupNames.slice().sort().join(","),
          )}`;

          const handle = await context.writeResource(
            "error_analysis",
            instanceName,
            {
              logGroupName: args.logGroupNames.join(", "),
              timeRange: {
                start: startTime.toISOString(),
                end: endTime.toISOString(),
              },
              totalErrors: results.length,
              patterns,
              fetchedAt: new Date().toISOString(),
              durationMs: Date.now() - startMs,
              collectedBy: EXTENSION_NAME,
            },
          );

          context.logger.info(
            "Found {total} errors with {patterns} unique patterns",
            {
              total: results.length,
              patterns: patterns.length,
            },
          );
          return { dataHandles: [handle] };
        } finally {
          client.destroy();
        }
      },
    },

    get_recent_events: {
      description: "Get recent log events from a log group using filter",
      arguments: z.object({
        logGroupName: z.string().min(1).describe("Log group name"),
        filterPattern: z
          .string()
          .optional()
          .describe(
            "CloudWatch filter pattern (e.g., 'ERROR' or '{ $.level = \"error\" }')",
          ),
        startTime: z
          .string()
          .default("1h")
          .describe("Start time (ISO date or relative: 1h, 30m, 2d)"),
        limit: z
          .number()
          .default(100)
          .describe("Maximum number of events to return"),
      }),
      execute: async (
        args: {
          logGroupName: string;
          filterPattern?: string;
          startTime: string;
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
        const client = makeClient(context.globalArgs);
        try {
          const startTime = parseRelativeTime(args.startTime);
          const events: z.infer<typeof LogEventSchema>[] = [];
          let nextToken: string | undefined;

          do {
            const command = new FilterLogEventsCommand({
              logGroupName: args.logGroupName,
              filterPattern: args.filterPattern,
              startTime: startTime.getTime(),
              limit: Math.min(100, args.limit - events.length),
              nextToken,
            });

            let response;
            try {
              response = await client.send(command);
            } catch (err) {
              throw new Error(
                `Failed to filter log events for log group "${args.logGroupName}": ${
                  err instanceof Error ? err.message : String(err)
                }`,
                { cause: err },
              );
            }

            if (response.events) {
              for (const event of response.events) {
                if (events.length >= args.limit) break;
                events.push({
                  timestamp: event.timestamp
                    ? new Date(event.timestamp).toISOString()
                    : "",
                  message: event.message || "",
                  logStreamName: event.logStreamName || null,
                });
              }
            }

            nextToken = response.nextToken;
          } while (nextToken && events.length < args.limit);

          const instanceName = `events-${
            args.logGroupName.replace(/\//g, "-")
          }`;

          const handle = await context.writeResource(
            "query_results",
            instanceName,
            {
              queryId: "filter-events",
              status: "Complete",
              results: events.map((e) => ({
                "@timestamp": e.timestamp,
                "@message": e.message,
                "@logStream": e.logStreamName || "",
              })),
              statistics: {
                recordsMatched: events.length,
                recordsScanned: events.length,
                bytesScanned: 0,
              },
              fetchedAt: new Date().toISOString(),
              durationMs: Date.now() - startMs,
              collectedBy: EXTENSION_NAME,
            },
          );

          context.logger.info("Retrieved {count} log events", {
            count: events.length,
          });
          return { dataHandles: [handle] };
        } finally {
          client.destroy();
        }
      },
    },
  },
};
