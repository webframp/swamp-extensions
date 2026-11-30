/**
 * AWS X-Ray Traces Operations Model
 *
 * Provides methods to query and analyze AWS X-Ray distributed traces,
 * including service dependency graphs, trace summaries, error filtering,
 * and error-pattern analysis for incident investigation.
 *
 * @module
 */
// SPDX-License-Identifier: Apache-2.0

import { z } from "npm:zod@4.6.7";
import {
  GetServiceGraphCommand,
  GetTraceSummariesCommand,
  XRayClient,
} from "npm:@aws-sdk/client-xray@3.1179.0";
import { fromIni } from "npm:@aws-sdk/credential-providers@3.1179.0";

const EXTENSION_NAME = "@webframp/aws/traces";

// =============================================================================
// Schemas
// =============================================================================

const GlobalArgsSchema = z.object({
  region: z
    .string()
    .default("us-east-1")
    .describe("AWS region for X-Ray"),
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

const ServiceNodeSchema = z.object({
  name: z.string(),
  type: z.string().nullable(),
  referenceId: z.number().nullable(),
  accountId: z.string().nullable(),
  state: z.string().nullable(),
  startTime: z.string().nullable(),
  endTime: z.string().nullable(),
  edges: z.array(z.object({
    referenceId: z.number(),
    summaryStatistics: z.object({
      okCount: z.number(),
      errorStatistics: z.object({
        throttleCount: z.number(),
        otherCount: z.number(),
        totalCount: z.number(),
      }),
      faultStatistics: z.object({
        otherCount: z.number(),
        totalCount: z.number(),
      }),
      totalCount: z.number(),
      totalResponseTime: z.number(),
    }).nullable(),
  })),
  summaryStatistics: z.object({
    okCount: z.number(),
    errorStatistics: z.object({
      throttleCount: z.number(),
      otherCount: z.number(),
      totalCount: z.number(),
    }),
    faultStatistics: z.object({
      otherCount: z.number(),
      totalCount: z.number(),
    }),
    totalCount: z.number(),
    totalResponseTime: z.number(),
  }).nullable(),
  responseTimeHistogram: z.array(z.object({
    value: z.number(),
    count: z.number(),
  })),
});

const ServiceGraphSchema = z.object({
  services: z.array(ServiceNodeSchema),
  timeRange: z.object({
    start: z.string(),
    end: z.string(),
  }),
  containsOldGroupVersions: z.boolean(),
  truncated: z.boolean().default(false),
  fetchedAt: z.string(),
  durationMs: z.number().optional().describe(
    "Method execution duration in milliseconds",
  ),
  collectedBy: z.string().optional().describe(
    "Extension that collected this data",
  ),
});

const TraceSummarySchema = z.object({
  traceId: z.string(),
  duration: z.number().nullable(),
  responseTime: z.number().nullable(),
  hasFault: z.boolean(),
  hasError: z.boolean(),
  hasThrottle: z.boolean(),
  isPartial: z.boolean(),
  http: z.object({
    httpURL: z.string().nullable(),
    httpMethod: z.string().nullable(),
    httpStatus: z.number().nullable(),
    userAgent: z.string().nullable(),
    clientIp: z.string().nullable(),
  }).nullable(),
  annotations: z.record(
    z.string(),
    z.array(z.object({
      annotationValue: z.string(),
    })),
  ),
  users: z.array(z.object({
    userName: z.string().nullable(),
  })),
  serviceIds: z.array(z.object({
    name: z.string().nullable(),
    type: z.string().nullable(),
    accountId: z.string().nullable(),
  })),
});

const TraceSummaryListSchema = z.object({
  traces: z.array(TraceSummarySchema),
  count: z.number(),
  filterExpression: z.string().nullable(),
  truncated: z.boolean().default(false),
  timeRange: z.object({
    start: z.string(),
    end: z.string(),
  }),
  fetchedAt: z.string(),
  durationMs: z.number().optional().describe(
    "Method execution duration in milliseconds",
  ),
  collectedBy: z.string().optional().describe(
    "Extension that collected this data",
  ),
});

const ErrorAnalysisSchema = z.object({
  totalTraces: z.number(),
  faultCount: z.number(),
  errorCount: z.number(),
  throttleCount: z.number(),
  faultRate: z.number(),
  errorRate: z.number(),
  throttleRate: z.number(),
  topFaultyServices: z.array(z.object({
    serviceName: z.string(),
    faultCount: z.number(),
  })),
  topFaultyUrls: z.array(z.object({
    url: z.string(),
    faultCount: z.number(),
  })),
  timeRange: z.object({
    start: z.string(),
    end: z.string(),
  }),
  fetchedAt: z.string(),
  durationMs: z.number().optional().describe(
    "Method execution duration in milliseconds",
  ),
  collectedBy: z.string().optional().describe(
    "Extension that collected this data",
  ),
});

const ServiceListItemSchema = z.object({
  name: z.string(),
  type: z.string().nullable(),
  accountId: z.string().nullable(),
  requestCount: z.number(),
  faultCount: z.number(),
  errorCount: z.number(),
  throttleCount: z.number(),
  avgResponseTimeMs: z.number(),
});

const ServiceListSchema = z.object({
  services: z.array(ServiceListItemSchema),
  count: z.number(),
  timeRange: z.object({
    start: z.string(),
    end: z.string(),
  }),
  truncated: z.boolean().default(false),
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
 * Parse a time string into a Date.
 *
 * Accepts relative durations such as 30m, 1h, or 2d (minutes, hours,
 * days before now) and ISO 8601 timestamps. Falls back to one hour ago when
 * the input cannot be parsed.
 */
/**
 * Deterministic short hash (SHA-1, first 16 hex chars) for building stable
 * resource instance names from variable-length inputs such as filter
 * expressions. Keeps re-runs of the same query idempotent instead of writing a
 * fresh resource on every invocation.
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

const MAX_PAGES = 20;

/**
 * Wrap an error from an external X-Ray API call with the operation and
 * relevant identifiers, preserving the original error via `cause`.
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
  throw new Error(`${operation} failed (${detailStr}): ${message}`, {
    cause: err,
  });
}

function parseRelativeTime(timeStr: string): Date {
  const now = new Date();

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

  const parsed = new Date(timeStr);
  if (!isNaN(parsed.getTime())) {
    return parsed;
  }

  return new Date(now.getTime() - 60 * 60 * 1000);
}

/** Local interface representing X-Ray edge summary statistics. */
interface EdgeStatistics {
  OkCount?: number;
  ErrorStatistics?: {
    ThrottleCount?: number;
    OtherCount?: number;
    TotalCount?: number;
  };
  FaultStatistics?: {
    OtherCount?: number;
    TotalCount?: number;
  };
  TotalCount?: number;
  TotalResponseTime?: number;
}

/** Local interface for a service-to-service edge in the X-Ray graph. */
interface ServiceEdge {
  ReferenceId?: number;
  SummaryStatistics?: EdgeStatistics;
}

/** Local interface for a response-time histogram bucket. */
interface HistogramEntry {
  Value?: number;
  Count?: number;
}

/** Local interface representing an X-Ray service node. */
interface ServiceNode {
  Name?: string;
  Type?: string;
  ReferenceId?: number;
  AccountId?: string;
  State?: string;
  StartTime?: Date;
  EndTime?: Date;
  Edges?: ServiceEdge[];
  SummaryStatistics?: EdgeStatistics;
  ResponseTimeHistogram?: HistogramEntry[];
}

/** Local interface for an X-Ray trace annotation value. */
interface AnnotationValue {
  AnnotationValue?: {
    StringValue?: string;
    NumberValue?: number;
    BooleanValue?: boolean;
  };
}

/** Local interface for an X-Ray trace user identity. */
interface TraceUser {
  UserName?: string;
}

/** Local interface for an X-Ray service identifier. */
interface ServiceId {
  Name?: string;
  Type?: string;
  AccountId?: string;
}

/** Local interface for HTTP metadata on a trace. */
interface HttpInfo {
  HttpURL?: string;
  HttpMethod?: string;
  HttpStatus?: number;
  UserAgent?: string;
  ClientIp?: string;
}

/** Local interface for a raw X-Ray trace summary. */
interface TraceSummaryItem {
  Id?: string;
  Duration?: number;
  ResponseTime?: number;
  HasFault?: boolean;
  HasError?: boolean;
  HasThrottle?: boolean;
  IsPartial?: boolean;
  Http?: HttpInfo;
  Annotations?: Record<string, AnnotationValue[]>;
  Users?: TraceUser[];
  ServiceIds?: ServiceId[];
}

// =============================================================================
// Model Definition
// =============================================================================

/**
 * X-Ray traces model definition.
 *
 * Exposes four methods -- get_service_graph, get_traces, get_errors,
 * and analyze_errors -- that query the AWS X-Ray API and write structured
 * resources for downstream consumption by swamp reports and workflows.
 */
export const model = {
  type: "@webframp/aws/traces",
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
        "Wrap X-Ray API errors with operation context, bound pagination with " +
        "a MAX_PAGES cap and honest truncated flags, and constrain get_traces/" +
        "get_errors limit to 1-1000. Added optional/defaulted truncated fields.",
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
      toVersion: "2026.08.24.4",
      description:
        "Added list_services method and service_list resource spec for " +
        "lightweight service enumeration with request counts and error rates",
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
    service_graph: {
      description: "X-Ray service dependency graph",
      schema: ServiceGraphSchema,
      lifetime: "30m" as const,
      garbageCollection: 5,
    },
    trace_summaries: {
      description: "List of trace summaries",
      schema: TraceSummaryListSchema,
      lifetime: "1h" as const,
      garbageCollection: 10,
    },
    error_analysis: {
      description: "Analysis of errors and faults in traces",
      schema: ErrorAnalysisSchema,
      lifetime: "1h" as const,
      garbageCollection: 5,
    },
    service_list: {
      description:
        "Lightweight service listing with request counts and error rates",
      schema: ServiceListSchema,
      lifetime: "30m" as const,
      garbageCollection: 5,
    },
  },

  methods: {
    get_service_graph: {
      description:
        "Get the X-Ray service dependency graph showing service relationships and health",
      arguments: z.object({
        startTime: z
          .string()
          .default("1h")
          .describe("Start time (ISO date or relative: 1h, 30m, 2d)"),
        endTime: z
          .string()
          .optional()
          .describe("End time (ISO date, defaults to now)"),
        groupName: z
          .string()
          .optional()
          .describe("X-Ray group name to filter by"),
      }),
      execute: async (
        args: { startTime: string; endTime?: string; groupName?: string },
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
        const client = new XRayClient(makeClientConfig(context.globalArgs));
        try {
          const startTime = parseRelativeTime(args.startTime);
          const endTime = args.endTime
            ? parseRelativeTime(args.endTime)
            : new Date();

          const services: z.infer<typeof ServiceNodeSchema>[] = [];
          let nextToken: string | undefined;
          let containsOldVersions = false;
          let pages = 0;

          do {
            const command = new GetServiceGraphCommand({
              StartTime: startTime,
              EndTime: endTime,
              GroupName: args.groupName,
              NextToken: nextToken,
            });
            let response;
            try {
              response = await client.send(command);
            } catch (err) {
              wrapApiError("GetServiceGraph", {
                groupName: args.groupName,
                startTime: args.startTime,
                page: pages,
              }, err);
            }

            if (response.ContainsOldGroupVersions) {
              containsOldVersions = true;
            }

            if (response.Services) {
              for (const svc of response.Services) {
                services.push(mapService(svc as ServiceNode));
              }
            }

            nextToken = response.NextToken;
            pages++;
          } while (nextToken && pages < MAX_PAGES);

          const truncated = !!nextToken;
          const instanceName = args.groupName
            ? `graph-${args.groupName.replace(/[\/\s]/g, "-")}`
            : "graph-default";

          const handle = await context.writeResource(
            "service_graph",
            instanceName,
            {
              services,
              timeRange: {
                start: startTime.toISOString(),
                end: endTime.toISOString(),
              },
              containsOldGroupVersions: containsOldVersions,
              truncated,
              fetchedAt: new Date().toISOString(),
              durationMs: Date.now() - startMs,
              collectedBy: EXTENSION_NAME,
            },
          );

          context.logger.info(
            "Found {count} services in graph (truncated: {truncated})",
            { count: services.length, truncated },
          );
          return { dataHandles: [handle] };
        } finally {
          client.destroy();
        }
      },
    },

    get_traces: {
      description: "Get trace summaries with optional filter expression",
      arguments: z.object({
        startTime: z
          .string()
          .default("1h")
          .describe("Start time (ISO date or relative: 1h, 30m, 2d)"),
        endTime: z
          .string()
          .optional()
          .describe("End time (ISO date, defaults to now)"),
        filterExpression: z
          .string()
          .optional()
          .describe(
            "X-Ray filter expression (e.g., 'service(\"api\") AND http.status = 500')",
          ),
        sampling: z
          .boolean()
          .default(true)
          .describe("Enable sampling for large result sets"),
        limit: z
          .number()
          .min(1)
          .max(1000)
          .default(100)
          .describe("Maximum number of traces to return (1-1000)"),
      }),
      execute: async (
        args: {
          startTime: string;
          endTime?: string;
          filterExpression?: string;
          sampling: boolean;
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
        const client = new XRayClient(makeClientConfig(context.globalArgs));
        try {
          const startTime = parseRelativeTime(args.startTime);
          const endTime = args.endTime
            ? parseRelativeTime(args.endTime)
            : new Date();

          const traces: z.infer<typeof TraceSummarySchema>[] = [];
          let nextToken: string | undefined;
          let pages = 0;

          do {
            const command = new GetTraceSummariesCommand({
              StartTime: startTime,
              EndTime: endTime,
              FilterExpression: args.filterExpression,
              Sampling: args.sampling,
              NextToken: nextToken,
            });
            let response;
            try {
              response = await client.send(command);
            } catch (err) {
              wrapApiError("GetTraceSummaries (get_traces)", {
                filterExpression: args.filterExpression,
                startTime: args.startTime,
                page: pages,
              }, err);
            }

            if (response.TraceSummaries) {
              for (const trace of response.TraceSummaries) {
                if (traces.length >= args.limit) break;
                traces.push(mapTraceSummary(trace as TraceSummaryItem));
              }
            }

            nextToken = response.NextToken;
            pages++;
          } while (
            nextToken && traces.length < args.limit && pages < MAX_PAGES
          );

          const instanceName = args.filterExpression
            ? `traces-filtered-${await shortHash(args.filterExpression)}`
            : "traces-all";

          const truncated = !!nextToken;

          const handle = await context.writeResource(
            "trace_summaries",
            instanceName,
            {
              traces,
              count: traces.length,
              filterExpression: args.filterExpression || null,
              truncated,
              timeRange: {
                start: startTime.toISOString(),
                end: endTime.toISOString(),
              },
              fetchedAt: new Date().toISOString(),
              durationMs: Date.now() - startMs,
              collectedBy: EXTENSION_NAME,
            },
          );

          context.logger.info(
            "Found {count} traces (truncated: {truncated})",
            { count: traces.length, truncated },
          );
          return { dataHandles: [handle] };
        } finally {
          client.destroy();
        }
      },
    },

    get_errors: {
      description:
        "Get traces with errors or faults (convenience method for incident investigation)",
      arguments: z.object({
        startTime: z
          .string()
          .default("1h")
          .describe("Start time (ISO date or relative: 1h, 30m, 2d)"),
        endTime: z
          .string()
          .optional()
          .describe("End time (ISO date, defaults to now)"),
        errorType: z
          .enum(["fault", "error", "throttle", "any"])
          .default("any")
          .describe("Type of error to filter for"),
        limit: z
          .number()
          .min(1)
          .max(1000)
          .default(50)
          .describe("Maximum number of traces to return (1-1000)"),
      }),
      execute: async (
        args: {
          startTime: string;
          endTime?: string;
          errorType: "fault" | "error" | "throttle" | "any";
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
        const client = new XRayClient(makeClientConfig(context.globalArgs));
        try {
          const startTime = parseRelativeTime(args.startTime);
          const endTime = args.endTime
            ? parseRelativeTime(args.endTime)
            : new Date();

          // Build filter expression based on error type
          let filterExpression: string;
          switch (args.errorType) {
            case "fault":
              filterExpression = "fault = true";
              break;
            case "error":
              filterExpression = "error = true";
              break;
            case "throttle":
              filterExpression = "throttle = true";
              break;
            case "any":
            default:
              filterExpression =
                "fault = true OR error = true OR throttle = true";
          }

          const traces: z.infer<typeof TraceSummarySchema>[] = [];
          let nextToken: string | undefined;
          let pages = 0;

          do {
            const command = new GetTraceSummariesCommand({
              StartTime: startTime,
              EndTime: endTime,
              FilterExpression: filterExpression,
              Sampling: false, // Don't sample for error investigation
              NextToken: nextToken,
            });
            let response;
            try {
              response = await client.send(command);
            } catch (err) {
              wrapApiError("GetTraceSummaries (get_errors)", {
                errorType: args.errorType,
                startTime: args.startTime,
                page: pages,
              }, err);
            }

            if (response.TraceSummaries) {
              for (const trace of response.TraceSummaries) {
                if (traces.length >= args.limit) break;
                traces.push(mapTraceSummary(trace as TraceSummaryItem));
              }
            }

            nextToken = response.NextToken;
            pages++;
          } while (
            nextToken && traces.length < args.limit && pages < MAX_PAGES
          );

          const instanceName = `errors-${args.errorType}`;
          const truncated = !!nextToken;

          const handle = await context.writeResource(
            "trace_summaries",
            instanceName,
            {
              traces,
              count: traces.length,
              filterExpression,
              truncated,
              timeRange: {
                start: startTime.toISOString(),
                end: endTime.toISOString(),
              },
              fetchedAt: new Date().toISOString(),
              durationMs: Date.now() - startMs,
              collectedBy: EXTENSION_NAME,
            },
          );

          context.logger.info(
            "Found {count} error traces (truncated: {truncated})",
            { count: traces.length, truncated },
          );
          return { dataHandles: [handle] };
        } finally {
          client.destroy();
        }
      },
    },

    analyze_errors: {
      description:
        "Analyze error patterns across traces for incident investigation",
      arguments: z.object({
        startTime: z
          .string()
          .default("1h")
          .describe("Start time (ISO date or relative: 1h, 30m, 2d)"),
        endTime: z
          .string()
          .optional()
          .describe("End time (ISO date, defaults to now)"),
      }),
      execute: async (
        args: { startTime: string; endTime?: string },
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
        const client = new XRayClient(makeClientConfig(context.globalArgs));
        try {
          const startTime = parseRelativeTime(args.startTime);
          const endTime = args.endTime
            ? parseRelativeTime(args.endTime)
            : new Date();

          // Get all traces for analysis
          const allTraces: TraceSummaryItem[] = [];
          let nextToken: string | undefined;

          do {
            const command = new GetTraceSummariesCommand({
              StartTime: startTime,
              EndTime: endTime,
              Sampling: true,
              NextToken: nextToken,
            });
            let response;
            try {
              response = await client.send(command);
            } catch (err) {
              wrapApiError("GetTraceSummaries (analyze_errors)", {
                startTime: args.startTime,
                tracesSoFar: allTraces.length,
              }, err);
            }

            if (response.TraceSummaries) {
              allTraces.push(
                ...(response.TraceSummaries as TraceSummaryItem[]),
              );
            }

            nextToken = response.NextToken;
            // Limit to 1000 traces for analysis
          } while (nextToken && allTraces.length < 1000);

          // Analyze the traces
          let faultCount = 0;
          let errorCount = 0;
          let throttleCount = 0;
          const serviceFaults: Record<string, number> = {};
          const urlFaults: Record<string, number> = {};

          for (const trace of allTraces) {
            if (trace.HasFault) faultCount++;
            if (trace.HasError) errorCount++;
            if (trace.HasThrottle) throttleCount++;

            if (trace.HasFault) {
              // Track faulty services
              if (trace.ServiceIds) {
                for (const svc of trace.ServiceIds) {
                  const name = svc.Name || "unknown";
                  serviceFaults[name] = (serviceFaults[name] || 0) + 1;
                }
              }

              // Track faulty URLs
              if (trace.Http?.HttpURL) {
                const url = trace.Http.HttpURL;
                urlFaults[url] = (urlFaults[url] || 0) + 1;
              }
            }
          }

          const totalTraces = allTraces.length;
          const faultRate = totalTraces > 0 ? faultCount / totalTraces : 0;
          const errorRate = totalTraces > 0 ? errorCount / totalTraces : 0;
          const throttleRate = totalTraces > 0
            ? throttleCount / totalTraces
            : 0;

          // Sort and get top faulty services
          const topFaultyServices = Object.entries(serviceFaults)
            .map(([serviceName, count]) => ({ serviceName, faultCount: count }))
            .sort((a, b) => b.faultCount - a.faultCount)
            .slice(0, 10);

          // Sort and get top faulty URLs
          const topFaultyUrls = Object.entries(urlFaults)
            .map(([url, count]) => ({ url, faultCount: count }))
            .sort((a, b) => b.faultCount - a.faultCount)
            .slice(0, 10);

          const handle = await context.writeResource(
            "error_analysis",
            "error-analysis",
            {
              totalTraces,
              faultCount,
              errorCount,
              throttleCount,
              faultRate,
              errorRate,
              throttleRate,
              topFaultyServices,
              topFaultyUrls,
              timeRange: {
                start: startTime.toISOString(),
                end: endTime.toISOString(),
              },
              fetchedAt: new Date().toISOString(),
              durationMs: Date.now() - startMs,
              collectedBy: EXTENSION_NAME,
            },
          );

          context.logger.info(
            "Analyzed {total} traces: {faults} faults ({rate}%)",
            {
              total: totalTraces,
              faults: faultCount,
              rate: (faultRate * 100).toFixed(1),
            },
          );
          return { dataHandles: [handle] };
        } finally {
          client.destroy();
        }
      },
    },

    list_services: {
      description:
        "List services observed by X-Ray with request counts and error rates — a lightweight alternative to get_service_graph",
      arguments: z.object({
        startTime: z
          .string()
          .default("1h")
          .describe("Start time (ISO date or relative: 1h, 30m, 2d)"),
        endTime: z
          .string()
          .optional()
          .describe("End time (ISO date, defaults to now)"),
        groupName: z
          .string()
          .optional()
          .describe("X-Ray group name to filter by"),
      }),
      execute: async (
        args: { startTime: string; endTime?: string; groupName?: string },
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
        const client = new XRayClient(makeClientConfig(context.globalArgs));
        try {
          const startTime = parseRelativeTime(args.startTime);
          const endTime = args.endTime
            ? parseRelativeTime(args.endTime)
            : new Date();

          const rawServices: ServiceNode[] = [];
          let nextToken: string | undefined;
          let pages = 0;

          do {
            const command = new GetServiceGraphCommand({
              StartTime: startTime,
              EndTime: endTime,
              GroupName: args.groupName,
              NextToken: nextToken,
            });
            let response;
            try {
              response = await client.send(command);
            } catch (err) {
              wrapApiError("GetServiceGraph (list_services)", {
                groupName: args.groupName,
                startTime: args.startTime,
                page: pages,
              }, err);
            }

            if (response.Services) {
              rawServices.push(...(response.Services as ServiceNode[]));
            }

            nextToken = response.NextToken;
            pages++;
          } while (nextToken && pages < MAX_PAGES);

          const truncated = !!nextToken;

          const services = rawServices.map((svc) => {
            const stats = svc.SummaryStatistics;
            const totalCount = stats?.TotalCount ?? 0;
            const totalResponseTime = stats?.TotalResponseTime ?? 0;
            return {
              name: svc.Name || "",
              type: svc.Type || null,
              accountId: svc.AccountId || null,
              requestCount: totalCount,
              faultCount: stats?.FaultStatistics?.TotalCount ?? 0,
              errorCount: stats?.ErrorStatistics?.TotalCount ?? 0,
              throttleCount: stats?.ErrorStatistics?.ThrottleCount ?? 0,
              avgResponseTimeMs: totalCount > 0
                ? Math.round((totalResponseTime / totalCount) * 1000)
                : 0,
            };
          });

          const instanceName = args.groupName
            ? `services-${await shortHash(args.groupName)}`
            : "services-all";

          const handle = await context.writeResource(
            "service_list",
            instanceName,
            {
              services,
              count: services.length,
              timeRange: {
                start: startTime.toISOString(),
                end: endTime.toISOString(),
              },
              truncated,
              fetchedAt: new Date().toISOString(),
              durationMs: Date.now() - startMs,
              collectedBy: EXTENSION_NAME,
            },
          );

          context.logger.info(
            "Listed {count} services (truncated: {truncated})",
            { count: services.length, truncated },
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
// Helper Functions for Mapping
// =============================================================================

/** Map raw X-Ray edge statistics to the normalized schema shape. */
function mapStatistics(stats: EdgeStatistics | undefined): {
  okCount: number;
  errorStatistics: {
    throttleCount: number;
    otherCount: number;
    totalCount: number;
  };
  faultStatistics: {
    otherCount: number;
    totalCount: number;
  };
  totalCount: number;
  totalResponseTime: number;
} | null {
  if (!stats) return null;
  return {
    okCount: stats.OkCount ?? 0,
    errorStatistics: {
      throttleCount: stats.ErrorStatistics?.ThrottleCount ?? 0,
      otherCount: stats.ErrorStatistics?.OtherCount ?? 0,
      totalCount: stats.ErrorStatistics?.TotalCount ?? 0,
    },
    faultStatistics: {
      otherCount: stats.FaultStatistics?.OtherCount ?? 0,
      totalCount: stats.FaultStatistics?.TotalCount ?? 0,
    },
    totalCount: stats.TotalCount ?? 0,
    totalResponseTime: stats.TotalResponseTime ?? 0,
  };
}

/** Map a raw X-Ray service node to the ServiceNodeSchema shape. */
function mapService(svc: ServiceNode): z.infer<typeof ServiceNodeSchema> {
  return {
    name: svc.Name || "",
    type: svc.Type || null,
    referenceId: svc.ReferenceId ?? null,
    accountId: svc.AccountId || null,
    state: svc.State || null,
    startTime: svc.StartTime?.toISOString() || null,
    endTime: svc.EndTime?.toISOString() || null,
    edges: (svc.Edges || []).map((edge: ServiceEdge) => ({
      referenceId: edge.ReferenceId ?? 0,
      summaryStatistics: mapStatistics(edge.SummaryStatistics),
    })),
    summaryStatistics: mapStatistics(svc.SummaryStatistics),
    responseTimeHistogram: (svc.ResponseTimeHistogram || []).map(
      (h: HistogramEntry) => ({
        value: h.Value ?? 0,
        count: h.Count ?? 0,
      }),
    ),
  };
}

/** Map a raw X-Ray trace summary to the TraceSummarySchema shape. */
function mapTraceSummary(
  trace: TraceSummaryItem,
): z.infer<typeof TraceSummarySchema> {
  return {
    traceId: trace.Id || "",
    duration: trace.Duration ?? null,
    responseTime: trace.ResponseTime ?? null,
    hasFault: trace.HasFault ?? false,
    hasError: trace.HasError ?? false,
    hasThrottle: trace.HasThrottle ?? false,
    isPartial: trace.IsPartial ?? false,
    http: trace.Http
      ? {
        httpURL: trace.Http.HttpURL || null,
        httpMethod: trace.Http.HttpMethod || null,
        httpStatus: trace.Http.HttpStatus ?? null,
        userAgent: trace.Http.UserAgent || null,
        clientIp: trace.Http.ClientIp || null,
      }
      : null,
    annotations: Object.fromEntries(
      Object.entries(trace.Annotations || {}).map(([key, values]) => [
        key,
        (values as AnnotationValue[]).map((v: AnnotationValue) => ({
          annotationValue: String(
            v.AnnotationValue?.StringValue ??
              v.AnnotationValue?.NumberValue ??
              v.AnnotationValue?.BooleanValue ??
              "",
          ),
        })),
      ]),
    ),
    users: (trace.Users || []).map((u: TraceUser) => ({
      userName: u.UserName || null,
    })),
    serviceIds: (trace.ServiceIds || []).map((s: ServiceId) => ({
      name: s.Name || null,
      type: s.Type || null,
      accountId: s.AccountId || null,
    })),
  };
}
