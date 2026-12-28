/**
 * AWS CloudTrail event-history model for swamp.
 *
 * Read-only. Searches CloudTrail's management-event history (the last 90
 * days, via `LookupEvents`) across one or many regions in a single run and
 * groups the matches by calling principal and user agent. Each group lists the
 * access keys, session names, source addresses, event names and error codes
 * seen, so one run answers "who used this credential, from where, and which
 * of its calls succeeded?"
 *
 * Trail, event data store and channel management belong to the official
 * `@swamp/aws/cloudtrail` types; this model never changes CloudTrail
 * configuration.
 *
 * @module
 */
// SPDX-License-Identifier: Apache-2.0

import { z } from "npm:zod@4.6.7";
import {
  CloudTrailClient,
  type CloudTrailClientConfig,
  type Event as TrailEvent,
  type LookupAttribute,
  LookupEventsCommand,
} from "npm:@aws-sdk/client-cloudtrail@3.1179.0";
import {
  DescribeRegionsCommand,
  EC2Client,
  type EC2ClientConfig,
} from "npm:@aws-sdk/client-ec2@3.1179.0";
import {
  GetCallerIdentityCommand,
  STSClient,
} from "npm:@aws-sdk/client-sts@3.1179.0";
import { fromIni } from "npm:@aws-sdk/credential-providers@3.1179.0";

const EXTENSION_NAME = "@webframp/aws/cloudtrail";

/** CloudTrail event history keeps management events for 90 days. */
const MAX_LOOKBACK_MS = 90 * 24 * 60 * 60 * 1000;

/** LookupEvents returns at most 50 events per page. */
const PAGE_SIZE = 50;

/**
 * Regions searched at once. LookupEvents is throttled at about 2 requests per
 * second per account and region, so regions run in parallel while each
 * region's own pages stay sequential.
 */
const REGION_CONCURRENCY = 4;

/**
 * Cap on each per-caller list of access keys, session names and source
 * addresses. The matching count field always holds the full number; see
 * capBusiestAndRarest for which entries a capped list keeps.
 */
const LIST_CAP = 1000;

/** Cap on the serialized requestParameters kept per timeline event. */
const REQUEST_PARAMS_CAP = 1000;

/**
 * Socket deadlines for each attempt of every AWS call. A stalled connection
 * fails that attempt, and the SDK retries it within maxAttempts, so one hung
 * socket cannot hold a region's worker forever. The SDK only warns when
 * requestTimeout passes unless throwOnRequestTimeout is set.
 */
const CONNECTION_TIMEOUT_MS = 10_000;
const REQUEST_TIMEOUT_MS = 60_000;

/** Tighter deadlines for the best-effort identity lookup. */
const STS_CONNECTION_TIMEOUT_MS = 5_000;
const STS_REQUEST_TIMEOUT_MS = 10_000;

/**
 * Pause between a region's LookupEvents pages, to stay under the ~2 requests
 * per second throttle (the same pacing as aws/cfn-diagnostics). Exported as
 * an object so tests can set it to 0.
 */
export const pacing = { pageDelayMs: 550 };

/**
 * Client constructors, as an object so tests can make construction fail and
 * check that the failure is recorded instead of escaping the fan-out.
 */
export const clientFactory = {
  cloudTrail: (config: CloudTrailClientConfig): CloudTrailClient =>
    new CloudTrailClient(config),
  ec2: (config: EC2ClientConfig): EC2Client => new EC2Client(config),
};

/**
 * Pages fetched per region beyond those needed to reach maxEventsPerRegion.
 * LookupEvents can return empty pages that still carry a NextToken, so the
 * event cap alone does not bound the loop.
 */
const EXTRA_PAGES = 40;

const COVERAGE_NOTE =
  "CloudTrail event history covers management events only. Data events " +
  "(S3 object reads and writes, Lambda invocations, DynamoDB item access) " +
  "are not in it; they need a trail with data events, CloudTrail Lake or " +
  "Athena. IAM events and calls to the global STS endpoint are recorded in " +
  "us-east-1; calls to a regional STS endpoint are recorded in that region. " +
  "Events reach event history within about 15 minutes, so a window ending " +
  "close to now may not hold the latest calls yet.";

const ATTRIBUTE_KEYS = [
  "EventName",
  "Username",
  "AccessKeyId",
  "EventSource",
  "ResourceName",
  "ResourceType",
  "ReadOnly",
  "EventId",
] as const;

type AttributeKey = typeof ATTRIBUTE_KEYS[number];

// =============================================================================
// IP and CIDR matching
// =============================================================================

interface ParsedIp {
  version: 4 | 6;
  value: bigint;
}

interface ParsedCidr {
  version: 4 | 6;
  network: bigint;
  prefix: number;
}

function parseIpv4(s: string): bigint | null {
  const parts = s.split(".");
  if (parts.length !== 4) return null;
  let value = 0n;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const octet = Number(part);
    if (octet > 255) return null;
    value = (value << 8n) | BigInt(octet);
  }
  return value;
}

function parseIpv6(input: string): bigint | null {
  const s = input.split("%")[0];
  if (!s.includes(":")) return null;
  const halves = s.split("::");
  if (halves.length > 2) return null;

  const toGroups = (part: string, allowV4Tail: boolean): number[] | null => {
    if (part === "") return [];
    const groups: number[] = [];
    const pieces = part.split(":");
    for (let i = 0; i < pieces.length; i++) {
      const piece = pieces[i];
      // An embedded IPv4 tail (::ffff:192.0.2.1) fills the last two groups;
      // it is only valid at the very end of the address
      if (allowV4Tail && i === pieces.length - 1 && piece.includes(".")) {
        const v4 = parseIpv4(piece);
        if (v4 === null) return null;
        groups.push(Number(v4 >> 16n), Number(v4 & 0xffffn));
        continue;
      }
      if (!/^[0-9a-fA-F]{1,4}$/.test(piece)) return null;
      groups.push(parseInt(piece, 16));
    }
    return groups;
  };

  const head = toGroups(halves[0], halves.length === 1);
  const tail = halves.length === 2 ? toGroups(halves[1], true) : [];
  if (head === null || tail === null) return null;

  let groups: number[];
  if (halves.length === 2) {
    const missing = 8 - head.length - tail.length;
    if (missing < 1) return null;
    groups = [...head, ...new Array(missing).fill(0), ...tail];
  } else {
    groups = head;
  }
  if (groups.length !== 8) return null;

  let value = 0n;
  for (const g of groups) value = (value << 16n) | BigInt(g);
  return value;
}

/** Parse an IPv4 or IPv6 address. Returns null for hostnames and garbage. */
export function parseIp(s: string): ParsedIp | null {
  const v4 = parseIpv4(s);
  if (v4 !== null) return { version: 4, value: v4 };
  const v6 = parseIpv6(s);
  if (v6 !== null) return { version: 6, value: v6 };
  return null;
}

/** Parse a CIDR block; a bare address is treated as a /32 or /128. */
export function parseCidr(s: string): ParsedCidr | null {
  const [addr, prefixStr, ...rest] = s.trim().split("/");
  if (rest.length > 0) return null;
  const ip = parseIp(addr);
  if (!ip) return null;
  const width = ip.version === 4 ? 32 : 128;
  let prefix = width;
  if (prefixStr !== undefined) {
    if (!/^\d{1,3}$/.test(prefixStr)) return null;
    prefix = Number(prefixStr);
    if (prefix > width) return null;
  }
  const shift = BigInt(width - prefix);
  return {
    version: ip.version,
    network: (ip.value >> shift) << shift,
    prefix,
  };
}

/** The IPv4-mapped IPv6 block, ::ffff:0:0/96. */
const V4_MAPPED_PREFIX = 0xffffn << 32n;

/**
 * True when `ip` (an address string) falls inside `cidr`. An IPv4-mapped IPv6
 * address (::ffff:192.0.2.1) matches the IPv4 block it maps, and the reverse.
 */
export function cidrContains(cidr: ParsedCidr, ip: string): boolean {
  let parsed = parseIp(ip);
  if (!parsed) return false;
  if (parsed.version === 6 && cidr.version === 4) {
    if ((parsed.value >> 32n) << 32n !== V4_MAPPED_PREFIX) return false;
    parsed = { version: 4, value: parsed.value & 0xffffffffn };
  } else if (parsed.version === 4 && cidr.version === 6) {
    parsed = { version: 6, value: V4_MAPPED_PREFIX | parsed.value };
  }
  const width = cidr.version === 4 ? 32 : 128;
  const shift = BigInt(width - cidr.prefix);
  return (parsed.value >> shift) === (cidr.network >> shift);
}

// =============================================================================
// Schemas
// =============================================================================

const GlobalArgsSchema = z.object({
  regions: z
    .array(
      z.string().regex(/^[a-z]{2,4}(-[a-z]+)+-\d+$/, {
        message: "must be an AWS region name such as us-east-1",
      }),
    )
    .min(1, "at least one region required")
    .default(["us-east-1"])
    .describe(
      "AWS regions whose event history to search (fan-out across all). The " +
        "first region is also the endpoint for allEnabledRegions discovery.",
    ),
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

const LookupArgsSchema = z.object({
  attributeKey: z
    .enum(ATTRIBUTE_KEYS)
    .optional()
    .describe(
      "Server-side lookup attribute. LookupEvents accepts one attribute per " +
        "call. Requires attributeValue. Omit both to scan every event.",
    ),
  attributeValue: z
    .string()
    .min(1)
    .max(2000)
    .optional()
    .describe(
      "Value to match for attributeKey, e.g. an access key ID, an instance " +
        "ID as Username (instance-role sessions are named after the " +
        "instance), or an event name",
    ),
  startTime: z
    .string()
    .default("24h")
    .describe(
      "Window start: ISO date or relative (30m, 12h, 7d). Clamped to the " +
        "90-day history limit; the clamp is recorded in the output.",
    ),
  endTime: z
    .string()
    .optional()
    .describe("Window end: ISO date or relative; defaults to now"),
  sourceCidrs: z
    .array(
      z.string().refine((s) => parseCidr(s) !== null, {
        message: "must be an IPv4/IPv6 address or CIDR block",
      }),
    )
    .min(1)
    .max(100)
    .optional()
    .describe(
      "Client-side filter: keep only events whose source address falls in " +
        "one of these CIDR blocks or addresses. Events from AWS service " +
        "hostnames never match.",
    ),
  errorsOnly: z
    .boolean()
    .default(false)
    .describe("Client-side filter: keep only calls that returned an errorCode"),
  allEnabledRegions: z
    .boolean()
    .default(false)
    .describe(
      "Search every region enabled for the account (ec2:DescribeRegions) " +
        "instead of the regions global argument",
    ),
  maxEventsPerRegion: z
    .number()
    .int()
    .min(1)
    .max(20000)
    .default(1000)
    .describe(
      "Events scanned per region before stopping. A region that stops here " +
        "is marked truncated.",
    ),
  includeEvents: z
    .boolean()
    .default(false)
    .describe(
      "Also return a time-ordered timeline of the matched events, with " +
        "error codes and request parameters",
    ),
  eventLimit: z
    .number()
    .int()
    .min(1)
    .max(2000)
    .default(200)
    .describe("Maximum timeline events returned when includeEvents is set"),
});

type LookupArgsInput = z.input<typeof LookupArgsSchema>;

const NamedCountSchema = z.object({
  name: z.string(),
  count: z.number(),
});

const SourceIpSummarySchema = z.object({
  sourceIp: z.string(),
  eventCount: z.number(),
  errorCount: z.number(),
  firstSeen: z.string(),
  lastSeen: z.string(),
  eventNames: z.array(NamedCountSchema),
});

const EventNameSummarySchema = z.object({
  eventName: z.string(),
  eventSource: z.string(),
  count: z.number(),
  errorCount: z.number(),
  errorCodes: z.array(NamedCountSchema),
});

const CallerSchema = z.object({
  principalArn: z.string(),
  principalType: z.string(),
  userName: z.string().nullable(),
  userAgent: z.string(),
  eventCount: z.number(),
  errorCount: z.number(),
  firstSeen: z.string(),
  lastSeen: z.string(),
  regions: z.array(z.string()),
  accessKeyIds: z.array(z.string()),
  accessKeyIdCount: z.number(),
  sessionNames: z.array(z.string()),
  sessionNameCount: z.number(),
  sourceIps: z.array(SourceIpSummarySchema),
  sourceIpCount: z.number(),
  eventNames: z.array(EventNameSummarySchema),
});

const TimelineEventSchema = z.object({
  eventId: z.string(),
  eventTime: z.string(),
  region: z.string(),
  eventName: z.string(),
  eventSource: z.string(),
  sourceIp: z.string().nullable(),
  userAgent: z.string(),
  principalArn: z.string(),
  principalType: z.string(),
  userName: z.string().nullable(),
  sessionName: z.string().nullable(),
  accessKeyId: z.string().nullable(),
  readOnly: z.boolean().nullable(),
  errorCode: z.string().nullable(),
  errorMessage: z.string().nullable(),
  resources: z.array(z.object({
    type: z.string().nullable(),
    name: z.string().nullable(),
  })),
  requestParameters: z.string().nullable(),
});

const RegionResultSchema = z.object({
  region: z.string(),
  status: z.enum(["ok", "error"]),
  error: z.string().nullable(),
  eventsScanned: z.number(),
  eventsMatched: z.number(),
  pages: z.number().describe("LookupEvents pages fetched"),
  unparsedEvents: z
    .number()
    .describe("Events whose CloudTrailEvent JSON was missing or unreadable"),
  untestableEvents: z
    .number()
    .describe(
      "Events the sourceCidrs or errorsOnly filter could not test: an " +
        "unreadable record; under sourceCidrs, a source that is neither an " +
        'IP address nor an AWS service hostname (missing, or "AWS ' +
        'Internal"); under errorsOnly, a non-string errorCode. A region ' +
        "with any is not complete.",
    ),
  truncated: z
    .boolean()
    .describe(
      "The region was not searched to the end of the window: it stopped at " +
        "the event or page cap, or failed after scanning some events",
    ),
});

const LookupResultSchema = z.object({
  identity: z
    .object({
      accountId: z.string().nullable(),
      arn: z.string().nullable(),
    })
    .describe(
      "The account and principal the credentials resolved to " +
        "(sts:GetCallerIdentity); null when that call failed",
    ),
  filter: z.object({
    profile: z
      .string()
      .nullable()
      .describe("Shared-config profile the search ran under, if any"),
    attributeKey: z.string().nullable(),
    attributeValue: z.string().nullable(),
    sourceCidrs: z.array(z.string()),
    errorsOnly: z.boolean(),
    windowStart: z.string(),
    windowEnd: z.string(),
    windowClamped: z.boolean(),
    maxEventsPerRegion: z.number(),
  }),
  accountIds: z
    .array(z.string())
    .describe(
      "Accounts whose event history was read (recipientAccountId of the " +
        "events scanned); empty when no event was scanned",
    ),
  regions: z.array(RegionResultSchema),
  regionsQueried: z.number(),
  regionsFailed: z.number(),
  eventsScanned: z.number(),
  eventsMatched: z.number(),
  truncated: z
    .boolean()
    .describe("At least one region was not searched to the end of the window"),
  complete: z
    .boolean()
    .describe(
      "Every region was searched to the end of the window without error, " +
        "and every event could be tested against the client-side filters. " +
        "Only a complete result with zero matches proves a negative.",
    ),
  callers: z.array(CallerSchema),
  callerCount: z.number(),
  events: z
    .array(TimelineEventSchema)
    .describe("The earliest eventLimit matched events, oldest first"),
  eventsTruncated: z
    .boolean()
    .describe(
      "More events matched than the timeline holds. Always false without " +
        "includeEvents, when no timeline is kept.",
    ),
  coverageNote: z.string(),
  fetchedAt: z.string(),
  durationMs: z.number().optional().describe(
    "Method execution duration in milliseconds",
  ),
  collectedBy: z.string().optional().describe(
    "Extension that collected this data",
  ),
});

type TimelineEvent = z.infer<typeof TimelineEventSchema>;
type Caller = z.infer<typeof CallerSchema>;
type RegionResult = z.infer<typeof RegionResultSchema>;

// =============================================================================
// Helpers
// =============================================================================

/**
 * Client config for one region: per-attempt socket timeouts, and the named
 * profile's credentials when the profile global argument is set. Tests pass
 * shorter timeouts.
 */
export function makeClientConfig(
  globalArgs: GlobalArgs,
  region: string,
  timeouts: { connectionMs: number; requestMs: number } = {
    connectionMs: CONNECTION_TIMEOUT_MS,
    requestMs: REQUEST_TIMEOUT_MS,
  },
): {
  region: string;
  requestHandler: {
    connectionTimeout: number;
    requestTimeout: number;
    throwOnRequestTimeout: boolean;
  };
  credentials?: ReturnType<typeof fromIni>;
} {
  return {
    region,
    requestHandler: {
      connectionTimeout: timeouts.connectionMs,
      requestTimeout: timeouts.requestMs,
      throwOnRequestTimeout: true,
    },
    ...(globalArgs.profile
      ? { credentials: fromIni({ profile: globalArgs.profile }) }
      : {}),
  };
}

/**
 * ISO 8601 accepted for window bounds: a bare date (read as UTC midnight), or
 * a date and time with an explicit zone. A time without a zone is refused,
 * because the JavaScript parser would read it in the host's local zone.
 */
const ISO_TIME_RE =
  /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:?\d{2}))?$/i;

/**
 * Resolve a window bound: a relative value (`30m`, `12h`, `7d`) counted back
 * from `now`, or a strict ISO 8601 date or zoned date-time. Throws on
 * anything else, including impossible calendar dates.
 */
export function parseRelativeTime(timeStr: string, now: Date): Date {
  const s = timeStr.trim();
  const hint =
    "use a relative value like 30m, 12h or 7d, a date like 2026-01-31, or a date and time with a zone like 2026-01-31T09:00:00Z";
  let parsed: Date | null = null;
  const match = s.toLowerCase().match(/^(\d+)([mhd])$/);
  if (match) {
    const value = parseInt(match[1], 10);
    const unitMs = { m: 60_000, h: 3_600_000, d: 86_400_000 }[
      match[2] as "m" | "h" | "d"
    ];
    parsed = new Date(now.getTime() - value * unitMs);
  } else if (ISO_TIME_RE.test(s)) {
    parsed = new Date(s);
    // The parser rolls an impossible day over (2026-02-30 is March 2), so
    // check the calendar date against the one written
    const [y, mo, d] = s.slice(0, 10).split("-").map(Number);
    const check = new Date(Date.UTC(y, mo - 1, d));
    if (
      check.getUTCFullYear() !== y || check.getUTCMonth() !== mo - 1 ||
      check.getUTCDate() !== d
    ) parsed = null;
  }
  if (parsed === null || isNaN(parsed.getTime())) {
    throw new Error(`Cannot parse time "${timeStr}": ${hint}`);
  }
  return parsed;
}

function toIso(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  const parsed = new Date(String(value));
  return isNaN(parsed.getTime()) ? String(value) : parsed.toISOString();
}

function errorText(err: unknown): string {
  if (err instanceof Error) {
    return err.name && err.name !== "Error"
      ? `${err.name}: ${err.message}`
      : err.message;
  }
  return String(err);
}

/** The fields read from an event's CloudTrailEvent JSON, type-checked. */
interface CloudTrailRecord {
  parsed: boolean;
  /** errorCode is present but not a string. */
  errorCodeInvalid: boolean;
  sourceIPAddress?: string;
  userAgent?: string;
  errorCode?: string;
  errorMessage?: string;
  readOnly?: boolean;
  recipientAccountId?: string;
  requestParameters?: unknown;
  identity: {
    type?: string;
    arn?: string;
    principalId?: string;
    accessKeyId?: string;
    userName?: string;
    invokedBy?: string;
    issuerArn?: string;
    issuerUserName?: string;
  };
}

type Json = Record<string, unknown>;

function obj(v: unknown): Json | undefined {
  return v !== null && typeof v === "object" && !Array.isArray(v)
    ? v as Json
    : undefined;
}

function str(v: unknown): string | undefined {
  return typeof v === "string" ? v : undefined;
}

function parseRecord(raw: string | undefined): CloudTrailRecord {
  let root: Json | undefined;
  if (raw) {
    try {
      root = obj(JSON.parse(raw));
    } catch {
      root = undefined;
    }
  }
  if (!root) return { parsed: false, errorCodeInvalid: false, identity: {} };
  const id = obj(root.userIdentity) ?? {};
  const issuer = obj(obj(id.sessionContext)?.sessionIssuer) ?? {};
  return {
    parsed: true,
    errorCodeInvalid: root.errorCode !== undefined &&
      root.errorCode !== null && typeof root.errorCode !== "string",
    sourceIPAddress: str(root.sourceIPAddress),
    userAgent: str(root.userAgent),
    errorCode: str(root.errorCode),
    errorMessage: str(root.errorMessage),
    readOnly: typeof root.readOnly === "boolean" ? root.readOnly : undefined,
    recipientAccountId: str(root.recipientAccountId),
    requestParameters: root.requestParameters,
    identity: {
      type: str(id.type),
      arn: str(id.arn),
      principalId: str(id.principalId),
      accessKeyId: str(id.accessKeyId),
      userName: str(id.userName),
      invokedBy: str(id.invokedBy),
      issuerArn: str(issuer.arn),
      issuerUserName: str(issuer.userName),
    },
  };
}

/**
 * Flatten a LookupEvents event into a timeline record. Assumed-role sessions
 * report the role (the session issuer) as their principal and keep the
 * session name separately, so a busy role groups once per user agent rather
 * than once per session.
 */
export function normalizeEvent(ev: TrailEvent, region: string): TimelineEvent {
  return normalizeWithMeta(ev, region).event;
}

/**
 * A source a CIDR filter can judge: an IP address, or an AWS service
 * hostname (which is known not to be in any CIDR). Anything else, such as a
 * missing value or "AWS Internal", hides the real source.
 */
function sourceTestable(source: string | undefined): boolean {
  if (source === undefined) return false;
  return parseIp(source) !== null ||
    /^[a-z0-9-]+(\.[a-z0-9-]+)*\.amazonaws\.com$/i.test(source);
}

interface NormalizedEvent {
  event: TimelineEvent;
  /** The CloudTrailEvent JSON was present and readable. */
  parsed: boolean;
  /** No IP or service-hostname source, so a CIDR filter cannot test it. */
  sourceIpUntestable: boolean;
  /** An errorCode that is not a string, so errorsOnly cannot test it. */
  errorCodeUntestable: boolean;
  accountId: string | null;
}

function normalizeWithMeta(ev: TrailEvent, region: string): NormalizedEvent {
  const record = parseRecord(ev.CloudTrailEvent);
  const identity = record.identity;
  const principalType = identity.type ?? "Unknown";

  let principalArn: string;
  let sessionName: string | null = null;
  if (principalType === "AssumedRole" && identity.issuerArn) {
    principalArn = identity.issuerArn;
    const arn = identity.arn ?? "";
    sessionName = arn.includes("/")
      ? arn.slice(arn.lastIndexOf("/") + 1)
      : null;
  } else {
    principalArn = identity.arn ??
      `${principalType}:${
        identity.invokedBy ?? identity.principalId ?? ev.Username ?? "unknown"
      }`;
  }

  let readOnly: boolean | null = null;
  if (typeof record.readOnly === "boolean") readOnly = record.readOnly;
  else if (ev.ReadOnly === "true") readOnly = true;
  else if (ev.ReadOnly === "false") readOnly = false;

  let requestParameters: string | null = null;
  if (record.requestParameters !== undefined) {
    const serialized = JSON.stringify(record.requestParameters);
    if (serialized !== undefined && serialized !== "null") {
      requestParameters = serialized.length > REQUEST_PARAMS_CAP
        ? `${serialized.slice(0, REQUEST_PARAMS_CAP)}…`
        : serialized;
    }
  }

  const event: TimelineEvent = {
    eventId: ev.EventId ?? "",
    eventTime: toIso(ev.EventTime),
    region,
    eventName: ev.EventName ?? "",
    eventSource: ev.EventSource ?? "",
    sourceIp: record.sourceIPAddress ?? null,
    userAgent: record.userAgent ?? "",
    principalArn,
    principalType,
    userName: identity.issuerUserName ?? identity.userName ?? ev.Username ??
      null,
    sessionName,
    accessKeyId: ev.AccessKeyId ?? identity.accessKeyId ?? null,
    readOnly,
    errorCode: record.errorCode ?? null,
    errorMessage: record.errorMessage ?? null,
    resources: (ev.Resources ?? []).map((r) => ({
      type: r.ResourceType ?? null,
      name: r.ResourceName ?? null,
    })),
    requestParameters,
  };
  return {
    event,
    parsed: record.parsed,
    sourceIpUntestable: !sourceTestable(record.sourceIPAddress),
    errorCodeUntestable: !record.parsed || record.errorCodeInvalid,
    accountId: record.recipientAccountId ?? null,
  };
}

/**
 * The earliest `limit` events by time, kept sorted, so a large scan never
 * holds more than `limit` timeline events in memory.
 */
class EarliestEvents {
  #events: TimelineEvent[] = [];
  #seen = 0;
  constructor(readonly limit: number) {}

  static #before(x: TimelineEvent, y: TimelineEvent): boolean {
    return (x.eventTime.localeCompare(y.eventTime) ||
      x.eventId.localeCompare(y.eventId)) < 0;
  }

  add(ev: TimelineEvent): void {
    this.#seen++;
    const list = this.#events;
    if (
      list.length >= this.limit &&
      !EarliestEvents.#before(ev, list[list.length - 1])
    ) return;
    let lo = 0;
    let hi = list.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (EarliestEvents.#before(list[mid], ev)) lo = mid + 1;
      else hi = mid;
    }
    list.splice(lo, 0, ev);
    if (list.length > this.limit) list.pop();
  }

  get events(): TimelineEvent[] {
    return this.#events;
  }

  get truncated(): boolean {
    return this.#seen > this.#events.length;
  }
}

interface IpAgg {
  eventCount: number;
  errorCount: number;
  firstSeen: string;
  lastSeen: string;
  eventNames: Map<string, number>;
}

interface EventNameAgg {
  eventSource: string;
  count: number;
  errorCount: number;
  errorCodes: Map<string, number>;
}

interface CallerAgg {
  principalArn: string;
  principalType: string;
  userName: string | null;
  userAgent: string;
  eventCount: number;
  errorCount: number;
  firstSeen: string;
  lastSeen: string;
  regions: Set<string>;
  accessKeyIds: Map<string, number>;
  sessionNames: Map<string, number>;
  sourceIps: Map<string, IpAgg>;
  eventNames: Map<string, EventNameAgg>;
}

function bump(map: Map<string, number>, key: string): void {
  map.set(key, (map.get(key) ?? 0) + 1);
}

function sortedCounts(
  map: Map<string, number>,
): { name: string; count: number }[] {
  return [...map.entries()]
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
}

/**
 * Cap a list sorted busiest first at LIST_CAP, keeping the busiest half and
 * the least-seen half. A one-off address or key is often the one that
 * matters, so plain top-N would drop exactly what triage looks for.
 */
function capBusiestAndRarest<T>(sorted: T[]): T[] {
  if (sorted.length <= LIST_CAP) return sorted;
  return [
    ...sorted.slice(0, LIST_CAP / 2),
    ...sorted.slice(sorted.length - LIST_CAP / 2),
  ];
}

/** Streaming caller aggregation, so events need not all stay in memory. */
export class CallerAggregator {
  #groups = new Map<string, CallerAgg>();

  add(ev: TimelineEvent): void {
    const key = `${ev.principalArn}\u0000${ev.userAgent}`;
    let g = this.#groups.get(key);
    if (!g) {
      g = {
        principalArn: ev.principalArn,
        principalType: ev.principalType,
        userName: ev.userName,
        userAgent: ev.userAgent,
        eventCount: 0,
        errorCount: 0,
        firstSeen: ev.eventTime,
        lastSeen: ev.eventTime,
        regions: new Set(),
        accessKeyIds: new Map(),
        sessionNames: new Map(),
        sourceIps: new Map(),
        eventNames: new Map(),
      };
      this.#groups.set(key, g);
    }
    const isError = ev.errorCode !== null;
    g.eventCount++;
    if (isError) g.errorCount++;
    if (ev.eventTime < g.firstSeen) g.firstSeen = ev.eventTime;
    if (ev.eventTime > g.lastSeen) g.lastSeen = ev.eventTime;
    g.regions.add(ev.region);
    if (ev.accessKeyId) bump(g.accessKeyIds, ev.accessKeyId);
    if (ev.sessionName) bump(g.sessionNames, ev.sessionName);

    const ipKey = ev.sourceIp ?? "unknown";
    let ip = g.sourceIps.get(ipKey);
    if (!ip) {
      ip = {
        eventCount: 0,
        errorCount: 0,
        firstSeen: ev.eventTime,
        lastSeen: ev.eventTime,
        eventNames: new Map(),
      };
      g.sourceIps.set(ipKey, ip);
    }
    ip.eventCount++;
    if (isError) ip.errorCount++;
    if (ev.eventTime < ip.firstSeen) ip.firstSeen = ev.eventTime;
    if (ev.eventTime > ip.lastSeen) ip.lastSeen = ev.eventTime;
    bump(ip.eventNames, ev.eventName);

    const nameKey = `${ev.eventSource}\u0000${ev.eventName}`;
    let en = g.eventNames.get(nameKey);
    if (!en) {
      en = {
        eventSource: ev.eventSource,
        count: 0,
        errorCount: 0,
        errorCodes: new Map(),
      };
      g.eventNames.set(nameKey, en);
    }
    en.count++;
    if (isError) {
      en.errorCount++;
      bump(en.errorCodes, ev.errorCode!);
    }
  }

  result(): Caller[] {
    return [...this.#groups.values()]
      .map((g) => {
        const sourceIps = [...g.sourceIps.entries()]
          .map(([sourceIp, a]) => ({
            sourceIp,
            eventCount: a.eventCount,
            errorCount: a.errorCount,
            firstSeen: a.firstSeen,
            lastSeen: a.lastSeen,
            eventNames: sortedCounts(a.eventNames),
          }))
          .sort((a, b) =>
            b.eventCount - a.eventCount || a.sourceIp.localeCompare(b.sourceIp)
          );
        const eventNames = [...g.eventNames.entries()]
          .map(([key, a]) => ({
            eventName: key.slice(key.indexOf("\u0000") + 1),
            eventSource: a.eventSource,
            count: a.count,
            errorCount: a.errorCount,
            errorCodes: sortedCounts(a.errorCodes),
          }))
          .sort((a, b) =>
            b.count - a.count || a.eventName.localeCompare(b.eventName)
          );
        const keys = capBusiestAndRarest(
          sortedCounts(g.accessKeyIds).map((c) => c.name),
        );
        const sessions = capBusiestAndRarest(
          sortedCounts(g.sessionNames).map((c) => c.name),
        );
        return {
          principalArn: g.principalArn,
          principalType: g.principalType,
          userName: g.userName,
          userAgent: g.userAgent,
          eventCount: g.eventCount,
          errorCount: g.errorCount,
          firstSeen: g.firstSeen,
          lastSeen: g.lastSeen,
          regions: [...g.regions].sort(),
          accessKeyIds: keys,
          accessKeyIdCount: g.accessKeyIds.size,
          sessionNames: sessions,
          sessionNameCount: g.sessionNames.size,
          sourceIps: capBusiestAndRarest(sourceIps),
          sourceIpCount: sourceIps.length,
          eventNames,
        };
      })
      .sort((a, b) =>
        b.eventCount - a.eventCount ||
        a.principalArn.localeCompare(b.principalArn) ||
        a.userAgent.localeCompare(b.userAgent)
      );
  }
}

async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const workers = Array.from(
    { length: Math.min(limit, items.length) },
    async () => {
      while (next < items.length) {
        const i = next++;
        results[i] = await fn(items[i]);
      }
    },
  );
  await Promise.all(workers);
  return results;
}

async function sha1Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-1",
    new TextEncoder().encode(text),
  );
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/**
 * The account and principal the credentials resolve to. Without it, a search
 * that scans no events (the usual negative) would not say which account it
 * covered. GetCallerIdentity needs no IAM permission. A failure is recorded
 * as null rather than failing the search; when the credentials are bad, the
 * lookups fail too.
 */
async function resolveIdentity(
  globalArgs: GlobalArgs,
  regions: string[],
  logger: ModelContext["logger"],
  stop: AbortSignal,
): Promise<{ accountId: string | null; arn: string | null }> {
  // A disabled opt-in region or an unreachable regional STS endpoint should
  // not cost the identity, so ask the first two searched regions and
  // us-east-1 at once and take the first answer. Short timeouts and two
  // attempts bound the worst case to about 30 seconds.
  const candidates = [...new Set([...regions.slice(0, 2), "us-east-1"])];
  const errors: string[] = [];
  // Cancels the other attempts once one answers, or all when the caller
  // no longer needs the identity
  const done = new AbortController();
  const onStop = () => done.abort();
  stop.addEventListener("abort", onStop, { once: true });
  const attempt = async (region: string) => {
    const client = new STSClient({
      ...makeClientConfig(globalArgs, region, {
        connectionMs: STS_CONNECTION_TIMEOUT_MS,
        requestMs: STS_REQUEST_TIMEOUT_MS,
      }),
      maxAttempts: 2,
    });
    try {
      const resp = await client.send(new GetCallerIdentityCommand({}), {
        abortSignal: done.signal,
      });
      if (!resp.Account) throw new Error("no account in the response");
      return { accountId: resp.Account, arn: resp.Arn ?? null };
    } catch (err) {
      errors.push(`${region}: ${errorText(err)}`);
      throw err;
    } finally {
      client.destroy();
    }
  };
  try {
    return await Promise.any(candidates.map(attempt));
  } catch {
    if (!stop.aborted) {
      logger.warn(
        "Could not identify the account searched (sts:GetCallerIdentity): {error}",
        { error: errors.join("; ") },
      );
    }
    return { accountId: null, arn: null };
  } finally {
    stop.removeEventListener("abort", onStop);
    done.abort();
  }
}

async function discoverEnabledRegions(
  globalArgs: GlobalArgs,
): Promise<string[]> {
  const endpoint = globalArgs.regions[0];
  let client: EC2Client | undefined;
  try {
    client = clientFactory.ec2(makeClientConfig(globalArgs, endpoint));
    const resp = await client.send(new DescribeRegionsCommand({}));
    const names = (resp.Regions ?? [])
      .map((r) => r.RegionName)
      .filter((n): n is string => Boolean(n))
      .sort();
    if (names.length === 0) {
      throw new Error("DescribeRegions returned no regions");
    }
    return names;
  } catch (err) {
    const text = errorText(err);
    const hint = /UnauthorizedOperation|AccessDenied/.test(text)
      ? " Grant ec2:DescribeRegions, or pass the regions global argument " +
        "instead of allEnabledRegions."
      : "";
    throw new Error(
      `Failed to discover enabled regions via ${endpoint}: ${text}.${hint}`,
      { cause: err },
    );
  } finally {
    client?.destroy();
  }
}

// =============================================================================
// Context
// =============================================================================

interface ModelContext {
  globalArgs: GlobalArgs;
  logger: {
    info: (msg: string, props?: Record<string, unknown>) => void;
    warn: (msg: string, props?: Record<string, unknown>) => void;
  };
  writeResource: (
    spec: string,
    instance: string,
    data: unknown,
  ) => Promise<{ name: string }>;
}

// =============================================================================
// Model Definition
// =============================================================================

/**
 * CloudTrail event-history model: multi-region caller analysis with error
 * codes, source-address breakdown and an optional event timeline.
 */
export const model = {
  type: "@webframp/aws/cloudtrail",
  version: "2026.12.18.1",
  globalArguments: GlobalArgsSchema,
  upgrades: [],

  resources: {
    lookup: {
      description:
        "CloudTrail event-history search: per-region coverage, callers " +
        "grouped by principal and user agent, and an optional timeline",
      schema: LookupResultSchema,
      lifetime: "30d" as const,
      garbageCollection: 10,
    },
  },

  methods: {
    lookup_events: {
      description:
        "Search CloudTrail management-event history across regions in one " +
        "run, filtered by one lookup attribute plus optional source CIDRs " +
        "and errors-only, and group matches by caller with access keys, " +
        "sessions, source addresses, event names and error codes",
      arguments: LookupArgsSchema,
      execute: async (args: LookupArgsInput, context: ModelContext) => {
        const startMs = Date.now();
        const a = LookupArgsSchema.parse(args);

        if (
          (a.attributeKey === undefined) !== (a.attributeValue === undefined)
        ) {
          throw new Error(
            "attributeKey and attributeValue must be given together",
          );
        }
        if (
          a.attributeKey === "ReadOnly" &&
          a.attributeValue !== "true" && a.attributeValue !== "false"
        ) {
          throw new Error(
            `attributeKey ReadOnly takes "true" or "false", not "${a.attributeValue}"`,
          );
        }

        const now = new Date();
        const earliest = new Date(now.getTime() - MAX_LOOKBACK_MS);
        let windowStart = parseRelativeTime(a.startTime, now);
        const windowEnd = a.endTime ? parseRelativeTime(a.endTime, now) : now;
        let windowClamped = false;
        if (windowStart < earliest) {
          windowStart = earliest;
          windowClamped = true;
        }
        if (windowStart >= windowEnd) {
          throw new Error(
            `Window start ${windowStart.toISOString()} is not before window end ${windowEnd.toISOString()}`,
          );
        }

        const regions = a.allEnabledRegions
          ? await discoverEnabledRegions(context.globalArgs)
          : [...new Set(context.globalArgs.regions)];
        // Best-effort label: runs alongside the search so a slow STS
        // endpoint never delays it
        const stopIdentity = new AbortController();
        const identityPromise = resolveIdentity(
          context.globalArgs,
          regions,
          context.logger,
          stopIdentity.signal,
        );

        const cidrs = (a.sourceCidrs ?? []).map((s) => parseCidr(s)!);
        const lookupAttributes: LookupAttribute[] | undefined =
          a.attributeKey && a.attributeValue
            ? [{
              AttributeKey: a.attributeKey as AttributeKey,
              AttributeValue: a.attributeValue,
            }]
            : undefined;

        const aggregator = new CallerAggregator();
        const timeline = new EarliestEvents(a.eventLimit);
        const accountIds = new Set<string>();
        const maxPages = Math.ceil(a.maxEventsPerRegion / PAGE_SIZE) +
          EXTRA_PAGES;

        context.logger.info(
          "Searching CloudTrail in {count} region(s) for {filter} from {start} to {end}",
          {
            count: regions.length,
            filter: lookupAttributes
              ? `${a.attributeKey}=${a.attributeValue}`
              : "all events",
            start: windowStart.toISOString(),
            end: windowEnd.toISOString(),
          },
        );

        const regionResultsPromise: Promise<RegionResult[]> =
          mapWithConcurrency(
            regions,
            REGION_CONCURRENCY,
            async (region) => {
              let client: CloudTrailClient | undefined;
              let scanned = 0;
              let matched = 0;
              let pages = 0;
              let unparsed = 0;
              let untestable = 0;
              let hitCap = false;
              let more = false;
              let nextToken: string | undefined;
              try {
                // Built inside the try so a constructor error is recorded as
                // this region's failure instead of abandoning the fan-out
                client = clientFactory.cloudTrail({
                  ...makeClientConfig(context.globalArgs, region),
                  // LookupEvents allows ~2 TPS: adaptive retry backs off
                  // instead of failing the scan
                  maxAttempts: 10,
                  retryMode: "adaptive",
                });
                do {
                  const resp = await client.send(
                    new LookupEventsCommand({
                      LookupAttributes: lookupAttributes,
                      StartTime: windowStart,
                      EndTime: windowEnd,
                      MaxResults: PAGE_SIZE,
                      NextToken: nextToken,
                    }),
                  );
                  pages++;
                  for (const raw of resp.Events ?? []) {
                    if (scanned >= a.maxEventsPerRegion) {
                      hitCap = true;
                      break;
                    }
                    scanned++;
                    const n = normalizeWithMeta(raw, region);
                    if (!n.parsed) unparsed++;
                    if (
                      (cidrs.length > 0 && n.sourceIpUntestable) ||
                      (a.errorsOnly && n.errorCodeUntestable)
                    ) untestable++;
                    if (n.accountId) accountIds.add(n.accountId);
                    const ev = n.event;
                    if (a.errorsOnly && ev.errorCode === null) continue;
                    if (
                      cidrs.length > 0 &&
                      !(ev.sourceIp &&
                        cidrs.some((c) => cidrContains(c, ev.sourceIp!)))
                    ) continue;
                    matched++;
                    aggregator.add(ev);
                    if (a.includeEvents) timeline.add(ev);
                  }
                  // An empty token means the same as none
                  nextToken = resp.NextToken || undefined;
                  more = nextToken !== undefined && !hitCap &&
                    scanned < a.maxEventsPerRegion && pages < maxPages;
                  if (more && pacing.pageDelayMs > 0) {
                    await new Promise((res) =>
                      setTimeout(res, pacing.pageDelayMs)
                    );
                  }
                } while (more);

                return {
                  region,
                  status: "ok" as const,
                  error: null,
                  eventsScanned: scanned,
                  eventsMatched: matched,
                  pages,
                  unparsedEvents: unparsed,
                  untestableEvents: untestable,
                  truncated: hitCap || nextToken !== undefined,
                };
              } catch (err) {
                context.logger.warn(
                  "CloudTrail lookup failed in {region}: {error}",
                  { region, error: errorText(err) },
                );
                return {
                  region,
                  status: "error" as const,
                  error: errorText(err),
                  eventsScanned: scanned,
                  eventsMatched: matched,
                  pages,
                  unparsedEvents: unparsed,
                  untestableEvents: untestable,
                  // Events already scanned stay in the callers; the rest of
                  // the window was not searched
                  truncated: scanned > 0,
                };
              } finally {
                client?.destroy();
              }
            },
          );
        let regionResults: RegionResult[];
        try {
          regionResults = await regionResultsPromise;
        } catch (err) {
          stopIdentity.abort();
          throw err;
        }

        const failed = regionResults.filter((r) => r.status === "error");
        if (failed.length === regionResults.length) {
          // The identity would label a record that will not be written
          stopIdentity.abort();
          throw new Error(
            `CloudTrail lookup failed in every region searched: ${
              failed.map((r) => `${r.region} (${r.error})`).join("; ")
            }`,
          );
        }

        const identity = await identityPromise;
        const callers = aggregator.result();
        const eventsScanned = regionResults.reduce(
          (n, r) => n + r.eventsScanned,
          0,
        );
        const eventsMatched = regionResults.reduce(
          (n, r) => n + r.eventsMatched,
          0,
        );
        const truncated = regionResults.some((r) => r.truncated);
        const untestable = regionResults.some((r) => r.untestableEvents > 0);
        const profile = context.globalArgs.profile ?? null;

        const filter = {
          profile,
          attributeKey: a.attributeKey ?? null,
          attributeValue: a.attributeValue ?? null,
          sourceCidrs: a.sourceCidrs ?? [],
          errorsOnly: a.errorsOnly,
          windowStart: windowStart.toISOString(),
          windowEnd: windowEnd.toISOString(),
          windowClamped,
          maxEventsPerRegion: a.maxEventsPerRegion,
        };

        // Deterministic instance name from the arguments as given (relative
        // times stay relative), so repeat runs version one record instead of
        // accumulating new ones.
        const fingerprint = await sha1Hex(JSON.stringify({
          p: profile,
          // The account, so a default-chain run against another account
          // writes its own record instead of versioning this one
          // Without an identity, fall back to the accounts the events name;
          // one account is written the same way STS would have named it
          acct: identity.accountId ??
            (accountIds.size === 1
              ? [...accountIds][0]
              : [...accountIds].sort()),
          k: a.attributeKey ?? null,
          v: a.attributeValue ?? null,
          s: a.startTime,
          e: a.endTime ?? null,
          c: [...(a.sourceCidrs ?? [])].sort(),
          x: a.errorsOnly,
          r: a.allEnabledRegions ? "all-enabled" : [...regions].sort(),
          m: a.maxEventsPerRegion,
          i: a.includeEvents ? a.eventLimit : null,
        }));
        const instanceName = `${(a.attributeKey ?? "all").toLowerCase()}-${
          fingerprint.slice(0, 12)
        }`;

        const handle = await context.writeResource("lookup", instanceName, {
          identity,
          filter,
          accountIds: [...accountIds].sort(),
          regions: regionResults,
          regionsQueried: regionResults.length,
          regionsFailed: failed.length,
          eventsScanned,
          eventsMatched,
          truncated,
          complete: failed.length === 0 && !truncated && !untestable,
          callers,
          callerCount: callers.length,
          events: timeline.events,
          eventsTruncated: timeline.truncated,
          coverageNote: COVERAGE_NOTE,
          fetchedAt: new Date().toISOString(),
          durationMs: Date.now() - startMs,
          collectedBy: EXTENSION_NAME,
        });

        context.logger.info(
          "Scanned {scanned} events in {regions} region(s): {matched} matched, {callers} caller(s){note}",
          {
            scanned: eventsScanned,
            regions: regionResults.length,
            matched: eventsMatched,
            callers: callers.length,
            note: failed.length > 0
              ? `; ${failed.length} region(s) failed`
              : truncated
              ? "; some regions not searched to the end of the window"
              : "",
          },
        );
        return { dataHandles: [handle] };
      },
    },
  },
};
