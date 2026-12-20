/**
 * GCP and Google Workspace access audit.
 *
 * Observes everything one principal (a user, a group or a service account) can
 * do across the two consoles that split Google administration: Google
 * Workspace admin roles and groups (admin.google.com) and Google Cloud IAM
 * (console.cloud.google.com). A second method compares two principals so a new
 * user can be given the same access as an existing one.
 *
 * Workspace calls use a short-lived token minted by signing a
 * domain-wide-delegation JWT as a service account through the IAM Credentials
 * API, authenticated with the caller's own gcloud session. No key file or
 * OAuth client is stored. Google Cloud calls use the caller's gcloud token.
 * Every method is read-only.
 *
 * @module
 */
// SPDX-License-Identifier: Apache-2.0

import { z } from "npm:zod@4.6.7";

const DIRECTORY_API = "https://admin.googleapis.com/admin/directory/v1";
const IAMCREDENTIALS_API = "https://iamcredentials.googleapis.com/v1";
const CLOUDASSET_API = "https://cloudasset.googleapis.com/v1";
const RESOURCE_MANAGER_API = "https://cloudresourcemanager.googleapis.com/v3";
const IAM_API = "https://iam.googleapis.com";
const TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token";
const TOKENINFO_ENDPOINT = "https://oauth2.googleapis.com/tokeninfo";
const SCOPE_PREFIX = "https://www.googleapis.com/auth/";

// ---------------------------------------------------------------------------
// Schemas
// ---------------------------------------------------------------------------

const EMAIL_RE = /^[^\s@:]+@[^\s@:]+$/;
const PRINCIPAL_RE = /^(?:(?:user|group|serviceAccount):)?[^\s@:]+@[^\s@:]+$/;
const SERVICE_ACCOUNT_RE =
  /^[^\s@:]+@([a-z][a-z0-9-]*)\.iam\.gserviceaccount\.com$/;

/** Global arguments for the access-audit model. */
const GlobalArgsSchema = z.object({
  organizationId: z
    .string()
    .regex(/^\d+$/, "Must be the numeric organization ID")
    .describe(
      "Numeric Google Cloud organization ID. IAM bindings are analyzed across " +
        "this whole organization.",
    ),
  customerId: z
    .string()
    .min(1)
    .default("my_customer")
    .describe(
      "Google Workspace customer ID. my_customer resolves to the customer of " +
        "the impersonated admin.",
    ),
  serviceAccount: z
    .string()
    .regex(SERVICE_ACCOUNT_RE, "Must be a service account email")
    .describe(
      "Service account with domain-wide delegation, for example " +
        "workspace-admin-sdk@my-project.iam.gserviceaccount.com. The caller " +
        "needs iam.serviceAccounts.signJwt on it (Service Account Token Creator).",
    ),
  subject: z
    .string()
    .regex(EMAIL_RE, "Must be an email address")
    .describe(
      "Workspace admin the service account impersonates. Needs permission to " +
        "read users, groups and admin role assignments.",
    ),
  scopeVariant: z
    .enum(["readonly", "full"])
    .default("readonly")
    .describe(
      "Which Admin SDK scopes to request. readonly asks for the .readonly " +
        "variants; use full when the domain-wide delegation lists only the " +
        "broad scopes.",
    ),
  scopes: z
    .object({
      users: z.string().min(1).optional(),
      groups: z.string().min(1).optional(),
      roles: z.string().min(1).optional(),
      groupMembers: z.string().min(1).optional(),
      rolesWrite: z.string().min(1).optional(),
    })
    .default({})
    .describe(
      "Override individual Admin SDK scopes (full URLs) when the delegation " +
        "authorizes a different variant of one of them than scopeVariant picks.",
    ),
  quotaProject: z
    .string()
    .min(1)
    .describe(
      "Project billed for API calls made with the caller's token. Defaults to " +
        "the project that owns serviceAccount.",
    )
    .optional(),
  accessToken: z
    .string()
    .meta({ sensitive: true })
    .describe(
      "OAuth access token for the caller, with the cloud-platform scope. " +
        "Wire it with a vault.get expression. If omitted, GCP_ACCESS_TOKEN and " +
        "then `gcloud auth print-access-token` are used.",
    )
    .optional(),
  maxGroupDepth: z
    .number()
    .int()
    .min(1)
    .max(10)
    .default(5)
    .describe("How many levels of nested group membership to follow."),
  maxPages: z
    .number()
    .int()
    .min(1)
    .max(100)
    .default(20)
    .describe("Maximum pages fetched from any one paginated API call."),
  policyReadsPerMinute: z
    .number()
    .int()
    .min(1)
    .max(600)
    .default(30)
    .describe(
      "Ceiling on IAM deny-policy reads per minute. Google meters them per " +
        "user per minute; a principal with access in many projects exceeds " +
        "the quota quickly without a limit.",
    ),
  lookupsPerMinute: z
    .number()
    .int()
    .min(1)
    .max(600)
    .default(120)
    .describe(
      "Ceiling on Resource Manager and Cloud Asset search calls per minute " +
        "while finding the folders and projects above and below where access " +
        "is attached.",
    ),
});

type GlobalArgs = z.infer<typeof GlobalArgsSchema>;

const SourceStatusSchema = z.object({
  status: z.enum(["ok", "partial", "denied", "error", "skipped"]).describe(
    "ok: complete. partial: results returned but incomplete. denied: the " +
      "caller or delegation lacks permission. error: the call failed. " +
      "skipped: not applicable to this principal type.",
  ),
  error: z.string().nullable().describe("Failure message when not ok"),
  truncated: z.boolean().describe(
    "True when a pagination, depth or analysis limit may have hidden results",
  ),
});

type SourceStatus = z.infer<typeof SourceStatusSchema>;

const MetaFields = {
  principal: z.string().describe("Normalized principal email"),
  fetchedAt: z.string().describe("ISO timestamp when the data was collected"),
};

const PrincipalSchema = z.object({
  ...MetaFields,
  type: z.enum(["user", "group", "serviceAccount"]).nullable().describe(
    "Principal kind; null when the lookup failed before it was known",
  ),
  identity: z.string().nullable().describe(
    "IAM member string, for example user:a@b.org; null when the type is unknown",
  ),
  directoryId: z.string().nullable(),
  customerId: z.string().nullable().describe(
    "Workspace customer ID of a user, for customer-wide deny rules",
  ),
  displayName: z.string().nullable(),
  isSuperAdmin: z.boolean().nullable(),
  isDelegatedAdmin: z.boolean().nullable(),
  suspended: z.boolean().nullable(),
  orgUnitPath: z.string().nullable(),
  source: SourceStatusSchema,
});

const GroupSchema = z.object({
  email: z.string(),
  id: z.string().nullable(),
  name: z.string().nullable(),
  depth: z.number().describe("1 for direct membership, 2 for nested, ..."),
  memberOf: z.string().describe(
    "Email of the principal or group that is a member of this group",
  ),
});

const GroupsSchema = z.object({
  ...MetaFields,
  groups: z.array(GroupSchema),
  maxDepth: z.number(),
  source: SourceStatusSchema,
});

const WorkspaceRoleSchema = z.object({
  roleAssignmentId: z.string(),
  roleId: z.string(),
  roleName: z.string().nullable(),
  isSuperAdminRole: z.boolean().nullable(),
  isSystemRole: z.boolean().nullable(),
  privileges: z.array(z.string()).describe("serviceId:privilegeName pairs"),
  scopeType: z.string().nullable(),
  orgUnitId: z.string().nullable(),
  assignedTo: z.string().describe("Directory ID the role is assigned to"),
  assignedToGroup: z.string().nullable().describe(
    "Group email when the assignment is through a group the principal belongs to",
  ),
  via: z.enum(["direct", "group", "unknown"]),
});

const WorkspaceRolesSchema = z.object({
  ...MetaFields,
  roles: z.array(WorkspaceRoleSchema),
  source: SourceStatusSchema,
});

const BindingSchema = z.object({
  role: z.string(),
  resource: z.string().describe(
    "Full resource name the binding is attached to",
  ),
  resourceType: z.string(),
  via: z.array(z.string()).describe(
    "direct, or the group members through which the principal gets the role",
  ),
  condition: z
    .object({
      expression: z.string().nullable(),
      title: z.string().nullable(),
    })
    .nullable(),
  conditionEvaluation: z.string().nullable(),
});

const GcpBindingsSchema = z.object({
  ...MetaFields,
  organizationId: z.string(),
  bindings: z.array(BindingSchema),
  source: SourceStatusSchema,
});

const RoleDefinitionSchema = z.object({
  name: z.string(),
  title: z.string().nullable(),
  stage: z.string().nullable(),
  permissionCount: z.number(),
  includedPermissions: z.array(z.string()),
});

const RoleDefinitionsSchema = z.object({
  ...MetaFields,
  roles: z.array(RoleDefinitionSchema),
  failed: z.array(z.object({ role: z.string(), error: z.string() })),
  source: SourceStatusSchema,
});

const DenyRuleSchema = z.object({
  deniedPrincipals: z.array(z.string()),
  exceptionPrincipals: z.array(z.string()),
  deniedPermissions: z.array(z.string()),
  exceptionPermissions: z.array(z.string()),
  condition: z.string().nullable(),
});

const DenyPolicySchema = z.object({
  name: z.string(),
  displayName: z.string().nullable(),
  attachmentPoint: z.string(),
  appliesToPrincipal: z.boolean().describe(
    "True when a rule denies the principal (or one of its groups, or everyone) and does not except it",
  ),
  rules: z.array(DenyRuleSchema),
});

const DenyPoliciesSchema = z.object({
  ...MetaFields,
  attachmentPoints: z.array(z.string()).describe(
    "Resources checked for deny policies; policies attached elsewhere are not seen",
  ),
  policies: z.array(DenyPolicySchema),
  source: SourceStatusSchema,
});

const DiffBindingSchema = z.object({
  role: z.string(),
  resource: z.string(),
  resourceType: z.string(),
  condition: z.string().nullable(),
  conditionTitle: z.string().nullable(),
  via: z.array(z.string()),
  resolvedBy: z.string().describe(
    "group:<email> when joining that group restores it, otherwise direct-binding",
  ),
});

const GrantItemSchema = z.object({
  kind: z.enum(["group", "workspace-role", "iam-binding"]),
  target: z.string(),
  detail: z.string(),
  outcome: z.enum([
    "granted",
    "already-present",
    "would-grant",
    "skipped",
    "denied",
    "failed",
  ]),
  error: z.string().nullable(),
});

const GrantResultSchema = z.object({
  reference: z.string(),
  candidate: z.string(),
  generatedAt: z.string(),
  dryRun: z.boolean(),
  diffName: z.string(),
  diffHash: z.string().describe(
    "SHA-256 of the diff this run read; pass it as expectedDiffHash to apply exactly that diff",
  ),
  approvalKey: z.string().nullable().describe(
    "Key that ties a dry run to the apply it approves, when one was given",
  ),
  items: z.array(GrantItemSchema),
  summary: z.object({
    granted: z.number(),
    alreadyPresent: z.number(),
    wouldGrant: z.number(),
    skipped: z.number(),
    denied: z.number(),
    failed: z.number(),
  }),
});

const GrantPreviewSchema = z.object({
  reference: z.string(),
  candidate: z.string(),
  approvalKey: z.string(),
  diffHash: z.string().describe("SHA-256 of the diff the dry run previewed"),
  include: z.array(z.string()).describe("Kinds of grant the dry run covered"),
  allowIncomplete: z.boolean(),
  approvalHash: z.string().describe(
    "SHA-256 of the diff hash, include and allowIncomplete together; the approved run must match it",
  ),
  generatedAt: z.string(),
});

const RemediationSchema = z.object({
  action: z.enum([
    "add-to-group",
    "assign-workspace-role",
    "add-iam-binding",
    "review",
  ]),
  target: z.string(),
  detail: z.string(),
  swampType: z.string().nullable(),
  swampMethod: z.string().nullable(),
});

const AccessDiffSchema = z.object({
  reference: z.string(),
  candidate: z.string(),
  generatedAt: z.string(),
  complete: z.boolean().describe(
    "False when either principal had a failed, partial or truncated source",
  ),
  warnings: z.array(z.string()),
  groups: z.object({
    missing: z.array(GroupSchema),
    extra: z.array(GroupSchema),
  }),
  workspaceRoles: z.object({
    missing: z.array(WorkspaceRoleSchema),
    missingNotCoveredByGroups: z.array(WorkspaceRoleSchema),
    extra: z.array(WorkspaceRoleSchema),
  }),
  gcpBindings: z.object({
    missing: z.array(DiffBindingSchema),
    missingNotCoveredByGroups: z.array(DiffBindingSchema),
    extra: z.array(DiffBindingSchema),
  }),
  denyPolicies: z.object({
    referenceOnly: z.array(z.string()),
    candidateOnly: z.array(z.string()),
  }),
  remediation: z.array(RemediationSchema),
});

// ---------------------------------------------------------------------------
// Context and HTTP
// ---------------------------------------------------------------------------

interface CommandResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** The slice of the swamp method context these methods use. */
interface MethodContext {
  globalArgs: GlobalArgs;
  writeResource: (
    spec: string,
    instance: string,
    data: unknown,
  ) => Promise<{ name: string }>;
  readResource?: (
    instance: string,
    version?: number,
  ) => Promise<Record<string, unknown> | null>;
  logger: {
    info: (msg: string, props: Record<string, unknown>) => void;
    warn: (msg: string, props: Record<string, unknown>) => void;
  };
  /** Injected for tests. */
  fetchFn?: typeof fetch;
  /** Injected for tests so retry backoff does not sleep. */
  sleepFn?: (ms: number) => Promise<void>;
  /** Injected for tests so token expiry does not depend on the wall clock. */
  nowFn?: () => number;
  /** Injected for tests so a request deadline does not take a minute. */
  requestTimeoutMs?: number;
  /** Injected for tests so no gcloud process is started. */
  commandFn?: (cmd: string, args: string[]) => Promise<CommandResult>;
}

interface Http {
  fetchFn: typeof fetch;
  sleepFn: (ms: number) => Promise<void>;
  nowFn: () => number;
  /** Awaited before each first attempt when set; see makeRateLimiter. */
  limit?: () => Promise<void>;
  /** Overrides every request deadline; set only by tests. */
  timeoutMs?: number;
}

const RETRY_STATUSES = new Set([429, 500, 502, 503, 504]);
const MAX_RETRIES = 4;
const BASE_DELAY_MS = 500;
const RATE_LIMIT_DELAY_MS = 5_000;
/** Client-side deadline for one request attempt, response body included. */
const REQUEST_TIMEOUT_MS = 60_000;
/** analyzeIamPolicy may run for its whole 300s executionTimeout. */
const ANALYSIS_TIMEOUT_MS = 330_000;
/** Deadline for one gcloud subprocess. */
const COMMAND_TIMEOUT_MS = 30_000;

/** How one request may be sent and retried. */
interface RequestOptions {
  /** Per-attempt deadline in milliseconds. */
  timeoutMs?: number;
  /**
   * Whether the request can be sent again after a 5xx, a timeout or a network
   * error without doing its work twice. Defaults to true for GET and false for
   * any other method; reads and etag-guarded writes made with POST pass true.
   * A 429 is retried either way: Google rejected the request unprocessed.
   */
  idempotent?: boolean;
  /** Statuses an idempotent request is retried on. */
  retryStatuses?: Set<number>;
  /** Retry an idempotent attempt that hit its deadline. Defaults to true. */
  retryTimeouts?: boolean;
  /** Rate limiter awaited before the first attempt, overriding Http.limit. */
  limit?: () => Promise<void>;
}

/** A response with its body already read inside the request deadline. */
interface HttpResponse {
  status: number;
  ok: boolean;
  headers: Headers;
  text: string;
}

function makeHttp(
  context: Pick<
    MethodContext,
    "fetchFn" | "sleepFn" | "nowFn" | "requestTimeoutMs"
  >,
): Http {
  return {
    fetchFn: context.fetchFn ?? fetch,
    sleepFn: context.sleepFn ??
      ((ms) => new Promise((resolve) => setTimeout(resolve, ms))),
    nowFn: context.nowFn ?? Date.now,
    timeoutMs: context.requestTimeoutMs,
  };
}

/** host + path of a URL: what errors name, so a query never reaches them. */
function where(url: string): string {
  const u = new URL(url);
  return `${u.host}${u.pathname}`;
}

/** Drop query strings and fragments from any URL inside a message. */
function redactQuery(text: string): string {
  return text.replace(/(https?:\/\/[^\s?#"'()]+)[?#][^\s"'()]*/g, "$1");
}

/** A non-2xx response from a Google API. */
class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly url: string,
    readonly body: string,
  ) {
    super(`${status} from ${where(url)}: ${googleMessage(body)}`);
    this.name = "ApiError";
  }
}

/** A request that got no response: its deadline passed or the network failed. */
class RequestError extends Error {
  constructor(message: string, readonly timedOut: boolean) {
    super(message);
    this.name = "RequestError";
  }
}

/** A failure to obtain a token, with guidance for the operator. */
class AuthError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "AuthError";
  }
}

/** Extract error.message from a Google error body, else the trimmed body. */
function googleMessage(body: string): string {
  try {
    const parsed = JSON.parse(body) as {
      error?: { message?: string } | string;
      error_description?: string;
    };
    if (typeof parsed.error === "string") {
      return parsed.error_description
        ? `${parsed.error}: ${parsed.error_description}`
        : parsed.error;
    }
    if (parsed.error?.message) return parsed.error.message;
  } catch {
    // Not JSON; fall through to the raw body.
  }
  return redactQuery(body.trim().slice(0, 300));
}

/** Parse a JSON object body, failing with a message that names no query. */
function parseJson(text: string, what: string): Record<string, unknown> {
  try {
    const value = JSON.parse(text);
    if (value && typeof value === "object" && !Array.isArray(value)) {
      return value as Record<string, unknown>;
    }
  } catch {
    // Reported below.
  }
  throw new Error(`Malformed JSON from ${what}`);
}

/**
 * Sliding-window limiter: at most `perMinute` requests in any 60s window.
 */
function makeRateLimiter(
  perMinute: number,
  http: Pick<Http, "sleepFn" | "nowFn">,
): () => Promise<void> {
  const stamps: number[] = [];
  return async () => {
    // Sleeps in a row after which the clock read the same: a frozen clock.
    // A clock that steps backward (an NTP or VM resync) is not frozen; the
    // loop recomputes the wait from the new time and sleeps again.
    let stalled = 0;
    for (;;) {
      const t = http.nowFn();
      let expired = 0;
      while (expired < stamps.length && t - stamps[expired] >= 60_000) {
        expired++;
      }
      if (expired > 0) stamps.splice(0, expired);
      if (stamps.length < perMinute) {
        stamps.push(t);
        return;
      }
      await http.sleepFn(stamps[0] + 60_000 - t);
      // A clock that stands still while the window is full would loop here
      // forever; say so instead.
      stalled = http.nowFn() === t ? stalled + 1 : 0;
      if (stalled >= 3) {
        throw new Error(
          "rate limiter clock did not advance while waiting for the window; " +
            "the sleep and clock functions do not agree",
        );
      }
    }
  };
}

/** One attempt: the response and its body, both within the deadline. */
async function attemptRequest(
  http: Http,
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<HttpResponse> {
  const method = init.method ?? "GET";
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await http.fetchFn(url, {
      ...init,
      signal: controller.signal,
    });
    const text = await resp.text();
    return { status: resp.status, ok: resp.ok, headers: resp.headers, text };
  } catch (err) {
    if (controller.signal.aborted) {
      throw new RequestError(
        `${method} ${where(url)} got no response within ${timeoutMs / 1000}s`,
        true,
      );
    }
    throw new RequestError(
      `${method} ${where(url)} failed: ${
        redactQuery(err instanceof Error ? err.message : String(err))
      }`,
      false,
    );
  } finally {
    clearTimeout(timer);
  }
}

/**
 * fetch with a deadline per attempt and exponential backoff. 429s are always
 * retried; 5xx responses, timeouts and network errors only for requests that
 * are safe to send twice.
 */
async function gcpFetch(
  http: Http,
  url: string,
  init: RequestInit = {},
  opts: RequestOptions = {},
): Promise<HttpResponse> {
  const method = (init.method ?? "GET").toUpperCase();
  const idempotent = opts.idempotent ?? method === "GET";
  const retryStatuses = opts.retryStatuses ?? RETRY_STATUSES;
  const timeoutMs = http.timeoutMs ?? opts.timeoutMs ?? REQUEST_TIMEOUT_MS;
  const limit = opts.limit ?? http.limit;
  for (let attempt = 0;; attempt++) {
    if (attempt === 0) await limit?.();
    let resp: HttpResponse | undefined;
    try {
      resp = await attemptRequest(http, url, init, timeoutMs);
    } catch (err) {
      const retryable = idempotent && attempt < MAX_RETRIES &&
        !(err instanceof RequestError && err.timedOut &&
          opts.retryTimeouts === false);
      if (!retryable) throw err;
    }
    if (resp) {
      const retryable = attempt < MAX_RETRIES &&
        (resp.status === 429 ||
          (idempotent && retryStatuses.has(resp.status)));
      if (!retryable) return resp;
    }
    const retryAfter = Number(resp?.headers.get("retry-after"));
    // Quota (429) windows last a minute, so back off harder than for 5xx.
    const base = resp?.status === 429 ? RATE_LIMIT_DELAY_MS : BASE_DELAY_MS;
    const delay = Number.isFinite(retryAfter) && retryAfter > 0
      ? Math.min(retryAfter * 1000, 60_000)
      : Math.min(base * 2 ** attempt, 30_000);
    await http.sleepFn(delay);
  }
}

async function apiJson(
  http: Http,
  url: string,
  headers: Record<string, string>,
  init: RequestInit = {},
  opts: RequestOptions = {},
): Promise<Record<string, unknown>> {
  const resp = await gcpFetch(http, url, { ...init, headers }, opts);
  if (!resp.ok) throw new ApiError(resp.status, url, resp.text);
  return parseJson(resp.text, `${init.method ?? "GET"} ${where(url)}`);
}

/**
 * Follow nextPageToken until exhausted or maxPages is hit. truncated is true
 * only when the cap stopped the loop with more pages still available.
 */
async function collectPages<T>(
  fetchPage: (
    pageToken: string | undefined,
  ) => Promise<{ items: T[]; next: string | undefined }>,
  maxPages: number,
): Promise<{ items: T[]; truncated: boolean }> {
  const items: T[] = [];
  let token: string | undefined;
  for (let page = 0; page < maxPages; page++) {
    const result = await fetchPage(token);
    items.push(...result.items);
    if (!result.next) return { items, truncated: false };
    token = result.next;
  }
  return { items, truncated: true };
}

// ---------------------------------------------------------------------------
// Authentication
// ---------------------------------------------------------------------------

/** Admin SDK scopes the audit needs, by what they read. */
function workspaceScopes(
  g: Pick<GlobalArgs, "scopeVariant" | "scopes">,
): {
  users: string;
  groups: string;
  roles: string;
  groupMembers: string;
  rolesWrite: string;
} {
  const suffix = g.scopeVariant === "readonly" ? ".readonly" : "";
  return {
    users: g.scopes.users ?? `${SCOPE_PREFIX}admin.directory.user${suffix}`,
    groups: g.scopes.groups ?? `${SCOPE_PREFIX}admin.directory.group${suffix}`,
    roles: g.scopes.roles ??
      `${SCOPE_PREFIX}admin.directory.rolemanagement${suffix}`,
    // Writes never use a readonly variant.
    groupMembers: g.scopes.groupMembers ??
      `${SCOPE_PREFIX}admin.directory.group.member`,
    rolesWrite: g.scopes.rolesWrite ??
      `${SCOPE_PREFIX}admin.directory.rolemanagement`,
  };
}

function quotaProjectOf(g: GlobalArgs): string {
  return g.quotaProject ?? g.serviceAccount.match(SERVICE_ACCOUNT_RE)![1];
}

function bearer(token: string): Record<string, string> {
  return { Authorization: `Bearer ${token}` };
}

async function defaultCommand(
  cmd: string,
  args: string[],
  timeoutMs = COMMAND_TIMEOUT_MS,
): Promise<CommandResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const timedOut = {
    code: -1,
    stdout: "",
    stderr: `timed out after ${timeoutMs / 1000}s`,
  };
  try {
    // Only called with fixed gcloud arguments; see "Authentication" in the README.
    // swamp-quality-ignore deno-command
    const out = await new Deno.Command(cmd, {
      args,
      // No terminal: gcloud must fail rather than prompt for reauthentication.
      stdin: "null",
      stdout: "piped",
      stderr: "piped",
      env: { CLOUDSDK_CORE_DISABLE_PROMPTS: "1" },
      signal: controller.signal,
    }).output();
    if (controller.signal.aborted) return timedOut;
    return {
      code: out.code,
      stdout: new TextDecoder().decode(out.stdout),
      stderr: new TextDecoder().decode(out.stderr),
    };
  } catch (err) {
    if (controller.signal.aborted) return timedOut;
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

interface Auth {
  http: Http;
  /** The caller's own token, for Google Cloud APIs. */
  userToken(): Promise<string>;
  /** A domain-wide-delegation token for the given Workspace scopes. */
  delegatedToken(scopes: string[]): Promise<string>;
  /**
   * JSON from a Google Cloud API called with the caller's token. A 401 drops
   * the cached token, mints a new one and sends the request once more.
   */
  cloudJson(
    url: string,
    init?: RequestInit,
    opts?: RequestOptions,
  ): Promise<Record<string, unknown>>;
  /** JSON from the Admin SDK with a delegated token; a 401 re-mints it once. */
  directoryJson(
    scopes: string[],
    url: string,
    init?: RequestInit,
    opts?: RequestOptions,
  ): Promise<Record<string, unknown>>;
}

/** A cached token and when to stop using it (ms since the epoch). */
interface CachedToken {
  token: string;
  expiresAt: number;
}

/**
 * gcloud prints a token without its expiry, so a printed token is used for
 * at most this long before gcloud is asked again (it refreshes as needed).
 */
const PRINTED_TOKEN_REUSE_MS = 10 * 60_000;
/** A delegated token is re-minted this long before Google's expiry. */
const TOKEN_EXPIRY_MARGIN_MS = 5 * 60_000;

function makeAuth(context: Omit<MethodContext, "writeResource">): Auth {
  const g = context.globalArgs;
  const http = makeHttp(context);
  const command = context.commandFn ??
    ((cmd: string, args: string[]) => defaultCommand(cmd, args));
  let cachedUser: CachedToken | undefined;
  const cachedDelegated = new Map<string, CachedToken>();
  const live = (c: CachedToken | undefined) =>
    c && http.nowFn() < c.expiresAt ? c.token : undefined;

  const userToken = async (): Promise<string> => {
    const hit = live(cachedUser);
    if (hit) return hit;
    // A token given as an argument or in the environment cannot be renewed.
    const fixed = g.accessToken ?? Deno.env.get("GCP_ACCESS_TOKEN");
    if (fixed) {
      cachedUser = { token: fixed, expiresAt: Infinity };
      return fixed;
    }
    // The gcloud user session first, then application-default credentials:
    // either can hold a valid cloud-platform token when the other has expired.
    const attempts: string[][] = [
      ["auth", "print-access-token"],
      ["auth", "application-default", "print-access-token"],
    ];
    const failures: string[] = [];
    for (const args of attempts) {
      try {
        const result = await command("gcloud", args);
        const token = result.stdout.trim();
        if (result.code === 0 && token) {
          cachedUser = {
            token,
            expiresAt: http.nowFn() + PRINTED_TOKEN_REUSE_MS,
          };
          return token;
        }
        failures.push(
          `gcloud ${args.join(" ")}: ${result.stderr.trim().slice(0, 200)}`,
        );
      } catch (err) {
        failures.push(`gcloud ${args.join(" ")}: ${String(err)}`);
      }
    }
    throw new AuthError(
      "No caller credentials. Set accessToken, set GCP_ACCESS_TOKEN, or run " +
        `\`gcloud auth login\`. ${failures.join(" | ")}`,
    );
  };

  const cloudJson = async (
    url: string,
    init: RequestInit = {},
    opts: RequestOptions = {},
  ): Promise<Record<string, unknown>> => {
    for (let attempt = 0;; attempt++) {
      const headers: Record<string, string> = {
        ...bearer(await userToken()),
        "x-goog-user-project": quotaProjectOf(g),
        ...(init.body ? { "Content-Type": "application/json" } : {}),
      };
      try {
        return await apiJson(http, url, headers, init, opts);
      } catch (err) {
        if (attempt === 0 && err instanceof ApiError && err.status === 401) {
          cachedUser = undefined;
          continue;
        }
        throw err;
      }
    }
  };

  const delegatedToken = async (scopes: string[]): Promise<string> => {
    const key = [...scopes].sort().join(" ");
    const hit = live(cachedDelegated.get(key));
    if (hit) return hit;

    const now = Math.floor(http.nowFn() / 1000);
    const claims = {
      iss: g.serviceAccount,
      sub: g.subject,
      scope: key,
      aud: TOKEN_ENDPOINT,
      iat: now,
      exp: now + 3600,
    };
    let signedJwt: string;
    try {
      const signed = await cloudJson(
        `${IAMCREDENTIALS_API}/projects/-/serviceAccounts/${
          encodeURIComponent(g.serviceAccount)
        }:signJwt`,
        {
          method: "POST",
          body: JSON.stringify({ payload: JSON.stringify(claims) }),
        },
        // Signing has no side effect, so it is safe to send again.
        { idempotent: true },
      );
      signedJwt = String(signed.signedJwt ?? "");
    } catch (err) {
      if (err instanceof ApiError && err.status === 403) {
        throw new AuthError(
          `Cannot sign as ${g.serviceAccount}: ${err.message}. The caller needs ` +
            "iam.serviceAccounts.signJwt on it (roles/iam.serviceAccountTokenCreator), " +
            `and the IAM Credentials API must be enabled in ${
              quotaProjectOf(g)
            }.`,
          { cause: err },
        );
      }
      throw err;
    }
    if (!signedJwt) {
      throw new AuthError("signJwt returned no signedJwt");
    }

    const resp = await gcpFetch(
      http,
      TOKEN_ENDPOINT,
      {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
          assertion: signedJwt,
        }).toString(),
      },
      { idempotent: true },
    );
    if (!resp.ok) {
      const hint = resp.text.includes("unauthorized_client")
        ? ` Domain-wide delegation for ${g.serviceAccount} does not authorize ` +
          `these scopes: ${key.split(" ").join(", ")}. Add them for the ` +
          "service account's client ID in admin.google.com under Security, " +
          "API controls, Domain-wide delegation."
        : "";
      throw new AuthError(
        `Delegated token exchange failed (${resp.status}): ${
          googleMessage(resp.text)
        }.${hint}`,
      );
    }
    let body: { access_token?: unknown; expires_in?: unknown };
    try {
      body = JSON.parse(resp.text);
    } catch {
      throw new AuthError(
        `Delegated token exchange returned a body that is not JSON (${resp.status})`,
      );
    }
    const token = typeof body?.access_token === "string"
      ? body.access_token
      : "";
    if (!token) {
      throw new AuthError("Token exchange response had no access_token");
    }
    const lifetimeMs = (typeof body.expires_in === "number" &&
        body.expires_in > 0
      ? body.expires_in
      : 3600) * 1000;
    const issued = http.nowFn();
    cachedDelegated.set(key, {
      token,
      expiresAt: issued +
        Math.max(
          lifetimeMs - TOKEN_EXPIRY_MARGIN_MS,
          Math.min(lifetimeMs, 60_000),
        ),
    });
    return token;
  };

  const directoryJson = async (
    scopes: string[],
    url: string,
    init: RequestInit = {},
    opts: RequestOptions = {},
  ): Promise<Record<string, unknown>> => {
    const key = [...scopes].sort().join(" ");
    for (let attempt = 0;; attempt++) {
      const headers: Record<string, string> = {
        ...bearer(await delegatedToken(scopes)),
        ...(init.body ? { "Content-Type": "application/json" } : {}),
      };
      try {
        return await apiJson(http, url, headers, init, opts);
      } catch (err) {
        if (attempt === 0 && err instanceof ApiError && err.status === 401) {
          cachedDelegated.delete(key);
          continue;
        }
        throw err;
      }
    }
  };

  return { http, userToken, delegatedToken, cloudJson, directoryJson };
}

// ---------------------------------------------------------------------------
// Principals and small helpers
// ---------------------------------------------------------------------------

type PrincipalType = "user" | "group" | "serviceAccount";

interface ParsedPrincipal {
  /** Undefined when the input is a bare email of unknown kind. */
  type: PrincipalType | undefined;
  email: string;
}

function parsePrincipal(input: string): ParsedPrincipal {
  const trimmed = input.trim();
  const m = trimmed.match(/^(user|group|serviceAccount):(.+)$/);
  if (m) return { type: m[1] as PrincipalType, email: m[2].toLowerCase() };
  const email = trimmed.toLowerCase();
  return {
    type: SERVICE_ACCOUNT_RE.test(email) ? "serviceAccount" : undefined,
    email,
  };
}

function identityOf(type: PrincipalType, email: string): string {
  return `${type}:${email}`;
}

/** Sanitized principal email, safe inside a data name. */
function instanceName(email: string): string {
  return email.toLowerCase().replace(/[^a-z0-9@._-]/g, "-").replace(
    /\.\./g,
    "--",
  );
}

/** 32-bit FNV-1a of a string, as 8 hex digits. */
function fnv1a(text: string): string {
  let h = 0x811c9dc5;
  for (const byte of new TextEncoder().encode(text)) {
    h ^= byte;
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}

/**
 * Data name for one spec and principal. swamp keys stored data by name, so
 * each spec needs its own prefix or two specs would overwrite each other. The
 * sanitized email folds distinct emails together (jo+ops and jo-ops), so a
 * hash of the exact email keeps their data apart; readDoc also checks it.
 */
function docName(spec: string, email: string): string {
  return `${spec}-${instanceName(email)}-${fnv1a(email.toLowerCase())}`;
}

function errMessage(err: unknown): string {
  return redactQuery(err instanceof Error ? err.message : String(err));
}

function statusFromError(err: unknown): SourceStatus {
  const denied = (err instanceof ApiError &&
    (err.status === 401 || err.status === 403)) ||
    (err instanceof AuthError &&
      /unauthorized_client|signJwt|Cannot sign/.test(err.message));
  return {
    status: denied ? "denied" : "error",
    error: errMessage(err),
    truncated: false,
  };
}

const OK: SourceStatus = { status: "ok", error: null, truncated: false };

async function mapLimit<T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const workers = Array.from(
    { length: Math.min(limit, items.length) },
    async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i]);
      }
    },
  );
  await Promise.all(workers);
  return out;
}

async function shortHash(...parts: string[]): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-1",
    new TextEncoder().encode(parts.join("\u0000")),
  );
  return Array.from(new Uint8Array(digest))
    .slice(0, 4)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/** Data name for a result about a reference/candidate pair. */
async function pairName(
  spec: string,
  reference: string,
  candidate: string,
): Promise<string> {
  const pair = `${instanceName(reference)}--vs--${instanceName(candidate)}`;
  return `${spec}-${pair.slice(0, 160)}-${await shortHash(
    reference,
    candidate,
  )}`;
}

function resourceTypeOf(fullName: string): string {
  const m = fullName.match(
    /^\/\/cloudresourcemanager\.googleapis\.com\/(organizations|folders|projects)\//,
  );
  // organizations -> organization, folders -> folder, projects -> project.
  if (m) return m[1].slice(0, -1);
  const host = fullName.match(/^\/\/([^/]+)\//);
  return host ? host[1] : "unknown";
}

// ---------------------------------------------------------------------------
// resolve_principal
// ---------------------------------------------------------------------------

interface DirectoryUser {
  id?: string;
  primaryEmail?: string;
  name?: { fullName?: string };
  isAdmin?: boolean;
  isDelegatedAdmin?: boolean;
  suspended?: boolean;
  orgUnitPath?: string;
  customerId?: string;
}

interface DirectoryGroup {
  id?: string;
  email?: string;
  name?: string;
}

interface ResolvedPrincipal {
  type: PrincipalType;
  email: string;
  directoryId: string | null;
  data: z.infer<typeof PrincipalSchema>;
}

async function resolvePrincipal(
  auth: Auth,
  g: GlobalArgs,
  parsed: ParsedPrincipal,
  fetchedAt: string,
): Promise<ResolvedPrincipal> {
  const base = {
    principal: parsed.email,
    fetchedAt,
    directoryId: null,
    customerId: null,
    displayName: null,
    isSuperAdmin: null,
    isDelegatedAdmin: null,
    suspended: null,
    orgUnitPath: null,
  };
  if (parsed.type === "serviceAccount") {
    const data = {
      ...base,
      type: "serviceAccount" as const,
      identity: identityOf("serviceAccount", parsed.email),
      source: {
        status: "skipped" as const,
        error: null,
        truncated: false,
      },
    };
    return {
      type: "serviceAccount",
      email: parsed.email,
      directoryId: null,
      data,
    };
  }

  const scopes = workspaceScopes(g);
  const lookup = [scopes.users, scopes.groups];
  const key = encodeURIComponent(parsed.email);

  const tryUser = async (): Promise<DirectoryUser | undefined> => {
    try {
      return await auth.directoryJson(
        lookup,
        `${DIRECTORY_API}/users/${key}`,
      ) as DirectoryUser;
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) return undefined;
      throw err;
    }
  };
  const tryGroup = async (): Promise<DirectoryGroup | undefined> => {
    try {
      return await auth.directoryJson(
        lookup,
        `${DIRECTORY_API}/groups/${key}`,
      ) as DirectoryGroup;
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) return undefined;
      throw err;
    }
  };

  let user: DirectoryUser | undefined;
  let group: DirectoryGroup | undefined;
  if (parsed.type === "group") group = await tryGroup();
  else if (parsed.type === "user") user = await tryUser();
  else {
    user = await tryUser();
    if (!user) group = await tryGroup();
  }

  if (user) {
    return {
      type: "user",
      email: parsed.email,
      directoryId: user.id ?? null,
      data: {
        ...base,
        type: "user",
        identity: identityOf("user", parsed.email),
        directoryId: user.id ?? null,
        customerId: user.customerId ?? null,
        displayName: user.name?.fullName ?? null,
        isSuperAdmin: user.isAdmin ?? null,
        isDelegatedAdmin: user.isDelegatedAdmin ?? null,
        suspended: user.suspended ?? null,
        orgUnitPath: user.orgUnitPath ?? null,
        source: OK,
      },
    };
  }
  if (group) {
    return {
      type: "group",
      email: parsed.email,
      directoryId: group.id ?? null,
      data: {
        ...base,
        type: "group",
        identity: identityOf("group", parsed.email),
        directoryId: group.id ?? null,
        displayName: group.name ?? null,
        source: OK,
      },
    };
  }
  throw new Error(
    `${parsed.email} is not a Workspace ${parsed.type ?? "user or group"} ` +
      `(customer ${g.customerId}). Prefix it with serviceAccount: if it is a service account.`,
  );
}

const PrincipalArg = z.object({
  principal: z
    .string()
    .regex(
      PRINCIPAL_RE,
      "Must be an email, optionally prefixed user:, group: or serviceAccount:",
    )
    .describe(
      "User, group or service account email. A bare email is looked up as a " +
        "Workspace user, then a group; *.iam.gserviceaccount.com is a service account.",
    ),
});

const DEFAULT_MAX_DESCENDANTS = 2000;

const BindingsArgs = PrincipalArg.extend({
  scanDescendantDenies: z
    .boolean()
    .default(false)
    .describe(
      "Also read deny policies on every folder and project under an " +
        "organization- or folder-level binding. Without it those are not read " +
        "and deny_policies is partial whenever such a binding exists.",
    ),
  maxDescendants: z
    .number()
    .int()
    .min(1)
    .max(100_000)
    .default(DEFAULT_MAX_DESCENDANTS)
    .describe(
      "Most descendant folders and projects whose deny policies are read; " +
        "past it deny_policies is partial and says how many were skipped.",
    ),
});

// ---------------------------------------------------------------------------
// collect_groups
// ---------------------------------------------------------------------------

async function collectGroups(
  auth: Auth,
  g: GlobalArgs,
  email: string,
): Promise<{ groups: z.infer<typeof GroupSchema>[]; truncated: boolean }> {
  const scopes = [workspaceScopes(g).groups];
  const seen = new Set<string>([email]);
  const groups: z.infer<typeof GroupSchema>[] = [];
  let frontier = [email];
  let truncated = false;

  const parentsOf = (member: string, maxPages: number) =>
    collectPages<DirectoryGroup>(
      async (pageToken) => {
        const params = new URLSearchParams({
          userKey: member,
          maxResults: "200",
        });
        if (pageToken) params.set("pageToken", pageToken);
        const body = await auth.directoryJson(
          scopes,
          `${DIRECTORY_API}/groups?${params}`,
        );
        return {
          items: (body.groups ?? []) as DirectoryGroup[],
          next: body.nextPageToken as string | undefined,
        };
      },
      maxPages,
    );

  for (
    let depth = 1;
    depth <= g.maxGroupDepth && frontier.length > 0;
    depth++
  ) {
    const next: string[] = [];
    for (const member of frontier) {
      const { items, truncated: cut } = await parentsOf(member, g.maxPages);
      truncated = truncated || cut;
      for (const grp of items) {
        const groupEmail = (grp.email ?? "").toLowerCase();
        if (!groupEmail || seen.has(groupEmail)) continue;
        seen.add(groupEmail);
        groups.push({
          email: groupEmail,
          id: grp.id ?? null,
          name: grp.name ?? null,
          depth,
          memberOf: member,
        });
        next.push(groupEmail);
      }
    }
    frontier = next;
  }
  // Groups found on the last allowed level may themselves be members of more
  // groups that were never followed. Look one level further, without
  // recording, so only a tree that really goes deeper counts as truncated.
  for (const member of truncated ? [] : frontier) {
    const { items, truncated: cut } = await parentsOf(member, 1);
    const deeper = items.some((grp) => {
      const groupEmail = (grp.email ?? "").toLowerCase();
      return groupEmail !== "" && !seen.has(groupEmail);
    });
    if (deeper || cut) {
      truncated = true;
      break;
    }
  }
  return { groups, truncated };
}

// ---------------------------------------------------------------------------
// collect_workspace_roles
// ---------------------------------------------------------------------------

interface DirectoryRole {
  roleId?: string;
  roleName?: string;
  isSuperAdminRole?: boolean;
  isSystemRole?: boolean;
  rolePrivileges?: { privilegeName?: string; serviceId?: string }[];
}

interface DirectoryRoleAssignment {
  roleAssignmentId?: string;
  roleId?: string;
  assignedTo?: string;
  scopeType?: string;
  orgUnitId?: string;
}

/** Who role assignments are read or written for: its type and directory ID. */
type Assignee = Pick<ResolvedPrincipal, "type" | "email" | "directoryId">;

/**
 * A service account's IAM uniqueId (its numeric OAuth2 client ID), which the
 * Admin SDK takes as roleAssignments assignedTo. Read with the caller's token
 * from IAM projects.serviceAccounts.get.
 */
async function serviceAccountAssignee(
  auth: Auth,
  email: string,
): Promise<Assignee> {
  const body = await auth.cloudJson(
    `${IAM_API}/v1/projects/-/serviceAccounts/${encodeURIComponent(email)}`,
  );
  const uniqueId = typeof body.uniqueId === "string" && body.uniqueId
    ? body.uniqueId
    : null;
  if (!uniqueId) {
    throw new Error(`IAM returned no uniqueId for service account ${email}`);
  }
  return { type: "serviceAccount", email, directoryId: uniqueId };
}

/**
 * Role assignments held by an assignee. A user or group is listed by userKey
 * (with indirect assignments when asked). roleAssignments.list documents
 * userKey only for users and groups, so a service account's assignments are
 * found by listing the customer's and keeping those assigned to its uniqueId
 * or to one of `groupIds` (the groups it belongs to).
 */
async function listAssignments(
  auth: Auth,
  g: GlobalArgs,
  scopes: string[],
  who: Assignee,
  options: { indirect: boolean; groupIds?: Set<string> },
): Promise<{ items: DirectoryRoleAssignment[]; truncated: boolean }> {
  const customer = encodeURIComponent(g.customerId);
  const serviceAccount = who.type === "serviceAccount";
  const page = await collectPages<DirectoryRoleAssignment>(
    async (pageToken) => {
      const params = new URLSearchParams({ maxResults: "200" });
      if (!serviceAccount) {
        params.set("userKey", who.directoryId ?? who.email);
        if (options.indirect) {
          params.set("includeIndirectRoleAssignments", "true");
        }
      }
      if (pageToken) params.set("pageToken", pageToken);
      const body = await auth.directoryJson(
        scopes,
        `${DIRECTORY_API}/customer/${customer}/roleassignments?${params}`,
      );
      return {
        items: (body.items ?? []) as DirectoryRoleAssignment[],
        next: body.nextPageToken as string | undefined,
      };
    },
    g.maxPages,
  );
  if (!serviceAccount) return page;
  const mine = new Set([
    who.directoryId ?? "",
    ...(options.indirect ? options.groupIds ?? [] : []),
  ]);
  return {
    items: page.items.filter((a) => mine.has(String(a.assignedTo ?? ""))),
    truncated: page.truncated,
  };
}

async function collectWorkspaceRoles(
  auth: Auth,
  g: GlobalArgs,
  principal: Assignee,
  groupsById: Map<string, string>,
): Promise<{
  roles: z.infer<typeof WorkspaceRoleSchema>[];
  truncated: boolean;
}> {
  const scopes = [workspaceScopes(g).roles];
  const customer = encodeURIComponent(g.customerId);

  const definitions = await collectPages<DirectoryRole>(async (pageToken) => {
    const params = new URLSearchParams({ maxResults: "100" });
    if (pageToken) params.set("pageToken", pageToken);
    const body = await auth.directoryJson(
      scopes,
      `${DIRECTORY_API}/customer/${customer}/roles?${params}`,
    );
    return {
      items: (body.items ?? []) as DirectoryRole[],
      next: body.nextPageToken as string | undefined,
    };
  }, g.maxPages);
  const byId = new Map(definitions.items.map((r) => [String(r.roleId), r]));

  const assignments = await listAssignments(auth, g, scopes, principal, {
    indirect: true,
    groupIds: new Set(groupsById.keys()),
  });

  const roles = assignments.items.map((a) => {
    const def = byId.get(String(a.roleId));
    const assignedTo = String(a.assignedTo ?? "");
    const direct = principal.directoryId !== null &&
      assignedTo === principal.directoryId;
    const groupEmail = groupsById.get(assignedTo) ?? null;
    return {
      roleAssignmentId: String(a.roleAssignmentId ?? ""),
      roleId: String(a.roleId ?? ""),
      roleName: def?.roleName ?? null,
      isSuperAdminRole: def?.isSuperAdminRole ?? null,
      isSystemRole: def?.isSystemRole ?? null,
      privileges: (def?.rolePrivileges ?? []).map(
        (p) => `${p.serviceId ?? "?"}:${p.privilegeName ?? "?"}`,
      ),
      scopeType: a.scopeType ?? null,
      orgUnitId: a.orgUnitId ?? null,
      assignedTo,
      assignedToGroup: direct ? null : groupEmail,
      via: direct
        ? "direct" as const
        : groupEmail
        ? "group" as const
        : "unknown" as const,
    };
  });
  return {
    roles,
    truncated: definitions.truncated || assignments.truncated,
  };
}

// ---------------------------------------------------------------------------
// collect_bindings
// ---------------------------------------------------------------------------

interface AnalysisResult {
  attachedResourceFullName?: string;
  iamBinding?: {
    role?: string;
    members?: string[];
    condition?: { expression?: string; title?: string };
  };
  identityList?: {
    groupEdges?: { sourceNode?: string; targetNode?: string }[];
  };
  accessControlLists?: {
    conditionEvaluation?: { evaluationValue?: string };
  }[];
  fullyExplored?: boolean;
}

function conditionOf(
  c: { expression?: string; title?: string } | undefined,
): { expression: string | null; title: string | null } | null {
  if (!c || (!c.expression && !c.title)) return null;
  return { expression: c.expression ?? null, title: c.title ?? null };
}

async function analyzeBindings(
  auth: Auth,
  g: GlobalArgs,
  identity: string,
): Promise<{
  bindings: z.infer<typeof BindingSchema>[];
  truncated: boolean;
  notes: string[];
}> {
  const params = new URLSearchParams({
    "analysisQuery.identitySelector.identity": identity,
    "analysisQuery.options.expandGroups": "true",
    // Without this the response omits which group each binding came through.
    "analysisQuery.options.outputGroupEdges": "true",
    "analysisQuery.options.expandRoles": "false",
    "analysisQuery.options.expandResources": "false",
    executionTimeout: "300s",
  });
  const body = await auth.cloudJson(
    `${CLOUDASSET_API}/organizations/${g.organizationId}:analyzeIamPolicy?${params}`,
    {},
    {
      timeoutMs: ANALYSIS_TIMEOUT_MS,
      // A 504 or a client timeout means the analysis outran its deadline;
      // sending it again only waits as long a second time.
      retryStatuses: new Set([500, 502, 503]),
      retryTimeouts: false,
    },
  );
  const main = (body.mainAnalysis ?? {}) as {
    analysisResults?: AnalysisResult[];
    fullyExplored?: boolean;
    nonCriticalErrors?: { cause?: string }[];
  };
  const notes = (main.nonCriticalErrors ?? []).map((e) =>
    e.cause ?? "unspecified"
  );
  const seen = new Set<string>();
  const bindings: z.infer<typeof BindingSchema>[] = [];
  let truncated = main.fullyExplored === false;

  for (const result of main.analysisResults ?? []) {
    if (result.fullyExplored === false) truncated = true;
    const binding = result.iamBinding;
    const resource = result.attachedResourceFullName;
    if (!binding?.role || !resource) continue;
    const members = binding.members ?? [];
    const groupNodes = new Set<string>();
    for (const edge of result.identityList?.groupEdges ?? []) {
      if (edge.sourceNode) groupNodes.add(edge.sourceNode.toLowerCase());
      if (edge.targetNode) groupNodes.add(edge.targetNode.toLowerCase());
    }
    const lowered = members.map((m) => m.toLowerCase());
    const via = lowered.includes(identity.toLowerCase())
      ? ["direct"]
      : members.filter((m) => groupNodes.has(m.toLowerCase())).map((m) =>
        m.toLowerCase()
      );
    const condition = conditionOf(binding.condition);
    const evaluation = result.accessControlLists?.[0]?.conditionEvaluation
      ?.evaluationValue ?? null;
    const key = [
      binding.role,
      resource,
      condition?.expression ?? "",
      via.join(","),
    ].join("|");
    if (seen.has(key)) continue;
    seen.add(key);
    bindings.push({
      role: binding.role,
      resource,
      resourceType: resourceTypeOf(resource),
      via: via.length > 0 ? via : ["unknown"],
      condition,
      conditionEvaluation: evaluation,
    });
  }
  return { bindings, truncated, notes };
}

async function fetchRoleDefinitions(
  auth: Auth,
  roleNames: string[],
): Promise<{
  roles: z.infer<typeof RoleDefinitionSchema>[];
  failed: { role: string; error: string }[];
}> {
  const roles: z.infer<typeof RoleDefinitionSchema>[] = [];
  const failed: { role: string; error: string }[] = [];
  await mapLimit(roleNames, 8, async (role) => {
    try {
      const body = await auth.cloudJson(`${IAM_API}/v1/${role}`);
      const perms = ((body.includedPermissions ?? []) as string[]).slice()
        .sort();
      roles.push({
        name: role,
        title: (body.title as string | undefined) ?? null,
        stage: (body.stage as string | undefined) ?? null,
        permissionCount: perms.length,
        includedPermissions: perms,
      });
    } catch (err) {
      failed.push({ role, error: errMessage(err) });
    }
  });
  roles.sort((a, b) => a.name.localeCompare(b.name));
  failed.sort((a, b) => a.role.localeCompare(b.role));
  return { roles, failed };
}

/** The deny-policy attachment point for a full resource name, if it has one. */
function attachmentPointOf(fullName: string): string | undefined {
  const m = fullName.match(
    /^\/\/cloudresourcemanager\.googleapis\.com\/((?:organizations|folders|projects)\/[^/]+)$/,
  );
  return m ? `cloudresourcemanager.googleapis.com/${m[1]}` : undefined;
}

/**
 * Every deny-rule principal identifier that names this principal, lowercased:
 * itself, its groups, its domain, its Workspace customer (users only) and
 * everyone.
 */
function principalIdentifiers(
  type: PrincipalType,
  email: string,
  groupEmails: string[],
  customerId: string | null = null,
): Set<string> {
  const ids = new Set<string>(["principalset://goog/public:all"]);
  if (type === "user") ids.add(`principal://goog/subject/${email}`);
  if (type === "user" && customerId) {
    ids.add(
      `principalset://goog/cloudidentitycustomerid/${customerId}`.toLowerCase(),
    );
  }
  if (type === "serviceAccount") {
    ids.add(
      `principal://iam.googleapis.com/projects/-/serviceaccounts/${email}`,
    );
  }
  if (type === "group") ids.add(`principalset://goog/group/${email}`);
  for (const group of groupEmails) {
    ids.add(`principalset://goog/group/${group}`);
  }
  const domain = email.split("@")[1];
  if (domain) {
    ids.add(`principalset://goog/cloudidentity/domain/${domain}`.toLowerCase());
  }
  return ids;
}

/** Resource Manager name (organizations/1, folders/2, projects/3) of a full name. */
function resourceManagerName(fullName: string): string | undefined {
  return attachmentPointOf(fullName)?.replace(
    "cloudresourcemanager.googleapis.com/",
    "",
  );
}

/** Most folder levels Resource Manager allows, plus the project and org. */
const MAX_ANCESTRY = 12;

/** Cloud Asset types for the resource name shapes a binding commonly sits on. */
const ASSET_TYPES: [RegExp, string][] = [
  [
    /^\/\/storage\.googleapis\.com\/projects\/_\/buckets\/[^/]+$/,
    "storage.googleapis.com/Bucket",
  ],
  [
    /^\/\/bigquery\.googleapis\.com\/projects\/[^/]+\/datasets\/[^/]+$/,
    "bigquery.googleapis.com/Dataset",
  ],
  [
    /^\/\/bigquery\.googleapis\.com\/projects\/[^/]+\/datasets\/[^/]+\/tables\/[^/]+$/,
    "bigquery.googleapis.com/Table",
  ],
  [
    /^\/\/pubsub\.googleapis\.com\/projects\/[^/]+\/topics\/[^/]+$/,
    "pubsub.googleapis.com/Topic",
  ],
  [
    /^\/\/pubsub\.googleapis\.com\/projects\/[^/]+\/subscriptions\/[^/]+$/,
    "pubsub.googleapis.com/Subscription",
  ],
  [
    /^\/\/secretmanager\.googleapis\.com\/projects\/[^/]+\/secrets\/[^/]+$/,
    "secretmanager.googleapis.com/Secret",
  ],
  [
    /^\/\/iam\.googleapis\.com\/projects\/[^/]+\/serviceAccounts\/[^/]+$/,
    "iam.googleapis.com/ServiceAccount",
  ],
  [
    /^\/\/cloudkms\.googleapis\.com\/projects\/[^/]+\/locations\/[^/]+\/keyRings\/[^/]+$/,
    "cloudkms.googleapis.com/KeyRing",
  ],
  [
    /^\/\/cloudkms\.googleapis\.com\/projects\/[^/]+\/locations\/[^/]+\/keyRings\/[^/]+\/cryptoKeys\/[^/]+$/,
    "cloudkms.googleapis.com/CryptoKey",
  ],
  [
    /^\/\/compute\.googleapis\.com\/projects\/[^/]+\/zones\/[^/]+\/instances\/[^/]+$/,
    "compute.googleapis.com/Instance",
  ],
];

/** The Cloud Asset type of a full resource name, when its shape is known. */
function assetTypeOf(fullName: string): string | undefined {
  return ASSET_TYPES.find(([re]) => re.test(fullName))?.[1];
}

const toPoint = (name: string) => `cloudresourcemanager.googleapis.com/${name}`;

/**
 * Deny-policy attachment points for a set of binding resources: the
 * organization, each resource that is an organization, folder or project, and
 * every folder and project above each resource. Deny policies are inherited
 * down the hierarchy, so a policy on any ancestor of where access is attached
 * can deny it. Organization, folder and project parents come from Resource
 * Manager; other resources (a bucket, a dataset) from a Cloud Asset search,
 * which reports the project and folders a resource sits in. Every lookup goes
 * through `limit` (lookupsPerMinute).
 */
async function ancestryPoints(
  auth: Auth,
  g: GlobalArgs,
  resources: string[],
  limit: () => Promise<void>,
): Promise<{ points: string[]; failures: string[] }> {
  const points = new Set<string>([
    toPoint(`organizations/${g.organizationId}`),
  ]);
  const failures: string[] = [];
  const parents = new Map<string, Promise<string | null>>();
  const parentOf = (name: string) => {
    let hit = parents.get(name);
    if (!hit) {
      hit = auth.cloudJson(`${RESOURCE_MANAGER_API}/${name}`, {}, { limit })
        .then((body) =>
          typeof body.parent === "string" && body.parent ? body.parent : null
        );
      parents.set(name, hit);
    }
    return hit;
  };
  const walk = async (start: string) => {
    let name: string | null = start;
    for (let i = 0; name && i < MAX_ANCESTRY; i++) {
      points.add(toPoint(name));
      if (name.startsWith("organizations/")) return;
      name = await parentOf(name);
    }
    if (name) {
      throw new Error(`more than ${MAX_ANCESTRY} levels above ${start}`);
    }
  };
  const searched = async (fullName: string) => {
    type Hit = { name?: string; project?: string; folders?: string[] };
    let match: Hit | undefined;
    let token: string | undefined;
    let pages = 0;
    // The name query matches substrings, so page until the exact name turns
    // up or the results run out.
    do {
      const params = new URLSearchParams({
        query: `name:"${fullName.replaceAll('"', '\\"')}"`,
        pageSize: "500",
      });
      const assetType = assetTypeOf(fullName);
      if (assetType) params.set("assetTypes", assetType);
      if (token) params.set("pageToken", token);
      const body = await auth.cloudJson(
        `${CLOUDASSET_API}/organizations/${g.organizationId}:searchAllResources?${params}`,
        {},
        { limit },
      );
      match = ((body.results ?? []) as Hit[]).find((r) => r.name === fullName);
      token = body.nextPageToken as string | undefined;
      pages++;
    } while (!match && token && pages < g.maxPages);
    if (!match) {
      throw new Error(
        token
          ? `Cloud Asset search did not find it in ${pages} pages`
          : "Cloud Asset search did not find it",
      );
    }
    if (match.project) points.add(toPoint(match.project));
    for (const folder of match.folders ?? []) points.add(toPoint(folder));
    // A project's folders come from the search, but walk it too in case the
    // search index lags a move.
    if (match.project) await walk(match.project);
  };
  await mapLimit([...new Set(resources)], 4, async (resource) => {
    try {
      const name = resourceManagerName(resource);
      if (name) await walk(name);
      else await searched(resource);
    } catch (err) {
      failures.push(`ancestors of ${resource}: ${errMessage(err)}`);
    }
  });
  return { points: [...points].sort(), failures: failures.sort() };
}

/**
 * Folders and projects under the given organizations and folders, from
 * Resource Manager folders.list and projects.list, breadth first, until `max`
 * have been found. Each becomes a deny-policy attachment point. Once the cap
 * is reached no further parent is listed, so the work is bounded by the cap,
 * not by the size of the organization: at most two list calls (times
 * maxPages) for each root and for each folder found. `skipped` counts only
 * names already returned past the cap, a lower bound; `capped` says more may
 * exist. Every list call goes through `limit`.
 */
async function descendantPoints(
  auth: Auth,
  g: GlobalArgs,
  roots: string[],
  max: number,
  limit: () => Promise<void>,
): Promise<{
  points: string[];
  skipped: number;
  capped: boolean;
  truncated: boolean;
  failures: string[];
}> {
  const seen = new Set<string>(roots);
  let capped = false;
  const points: string[] = [];
  const failures: string[] = [];
  let skipped = 0;
  let truncated = false;
  let frontier = [...roots];
  const list = async (kind: "folders" | "projects", parent: string) => {
    const page = await collectPages<{ name?: string }>(async (pageToken) => {
      const params = new URLSearchParams({ parent, pageSize: "500" });
      if (pageToken) params.set("pageToken", pageToken);
      const body = await auth.cloudJson(
        `${RESOURCE_MANAGER_API}/${kind}?${params}`,
        {},
        { limit },
      );
      return {
        items: (body[kind] ?? []) as { name?: string }[],
        next: body.nextPageToken as string | undefined,
      };
    }, g.maxPages);
    if (page.truncated) truncated = true;
    return page.items.flatMap((x) => x.name ? [x.name] : []);
  };
  scan:
  while (frontier.length > 0) {
    const next: string[] = [];
    for (const parent of frontier) {
      if (points.length >= max) {
        // Parents not yet listed may hold more; stop here instead of walking
        // the rest of the tree just to count it.
        capped = true;
        break scan;
      }
      try {
        const [folders, projects] = [
          await list("folders", parent),
          await list("projects", parent),
        ];
        for (const name of [...folders, ...projects]) {
          if (seen.has(name)) continue;
          seen.add(name);
          if (points.length < max) {
            points.push(toPoint(name));
            if (name.startsWith("folders/")) next.push(name);
          } else {
            skipped++;
            capped = true;
          }
        }
      } catch (err) {
        failures.push(`children of ${parent}: ${errMessage(err)}`);
      }
    }
    frontier = next;
  }
  return { points, skipped, capped, truncated, failures };
}

interface RawDenyRule {
  denyRule?: {
    deniedPrincipals?: string[];
    exceptionPrincipals?: string[];
    deniedPermissions?: string[];
    exceptionPermissions?: string[];
    denialCondition?: { expression?: string };
  };
}

async function collectDenyPolicies(
  auth: Auth,
  g: GlobalArgs,
  attachmentPoints: string[],
  ids: Set<string>,
): Promise<{
  policies: z.infer<typeof DenyPolicySchema>[];
  truncated: boolean;
  failures: string[];
}> {
  const limit = makeRateLimiter(g.policyReadsPerMinute, auth.http);
  const policies: z.infer<typeof DenyPolicySchema>[] = [];
  const failures: string[] = [];
  let truncated = false;
  await mapLimit(attachmentPoints, 4, async (point) => {
    try {
      const page = await collectPages<{
        name?: string;
        displayName?: string;
        rules?: RawDenyRule[];
      }>(async (pageToken) => {
        const params = new URLSearchParams({ pageSize: "100" });
        if (pageToken) params.set("pageToken", pageToken);
        const body = await auth.cloudJson(
          `${IAM_API}/v2/policies/${
            encodeURIComponent(point)
          }/denypolicies?${params}`,
          {},
          { limit },
        );
        return {
          items: (body.policies ?? []) as {
            name?: string;
            displayName?: string;
            rules?: RawDenyRule[];
          }[],
          next: body.nextPageToken as string | undefined,
        };
      }, g.maxPages);
      truncated = truncated || page.truncated;
      for (const policy of page.items) {
        const rules = (policy.rules ?? []).flatMap((r) =>
          r.denyRule ? [r.denyRule] : []
        ).map((r) => ({
          deniedPrincipals: r.deniedPrincipals ?? [],
          exceptionPrincipals: r.exceptionPrincipals ?? [],
          deniedPermissions: r.deniedPermissions ?? [],
          exceptionPermissions: r.exceptionPermissions ?? [],
          condition: r.denialCondition?.expression ?? null,
        }));
        const matches = (list: string[]) =>
          list.some((p) => ids.has(p.toLowerCase()));
        const applies = rules.some((r) =>
          matches(r.deniedPrincipals) && !matches(r.exceptionPrincipals)
        );
        policies.push({
          name: policy.name ?? "",
          displayName: policy.displayName ?? null,
          attachmentPoint: point,
          appliesToPrincipal: applies,
          rules,
        });
      }
    } catch (err) {
      failures.push(`${point}: ${errMessage(err)}`);
    }
  });
  policies.sort((a, b) => a.name.localeCompare(b.name));
  return { policies, truncated, failures: failures.sort() };
}

// ---------------------------------------------------------------------------
// diff_principals
// ---------------------------------------------------------------------------

type Group = z.infer<typeof GroupSchema>;
type WorkspaceRole = z.infer<typeof WorkspaceRoleSchema>;
type Binding = z.infer<typeof BindingSchema>;
type DenyPolicy = z.infer<typeof DenyPolicySchema>;

function roleKey(r: WorkspaceRole): string {
  return [r.roleId, r.scopeType ?? "", r.orgUnitId ?? ""].join("|");
}

function bindingKey(
  b: Pick<Binding, "role" | "resource"> & {
    condition: { expression: string | null } | null;
  },
): string {
  return [b.role, b.resource, b.condition?.expression ?? ""].join("|");
}

function swampTypeFor(resourceType: string): string | null {
  switch (resourceType) {
    case "organization":
      return "@swamp/gcp/cloudresourcemanager/organizations";
    case "folder":
      return "@swamp/gcp/cloudresourcemanager/folders";
    case "project":
      return "@swamp/gcp/cloudresourcemanager/projects";
    default:
      return null;
  }
}

/** Sources whose results cannot be trusted to be complete. */
function incompleteSources(
  who: string,
  docs: Record<string, { source: SourceStatus } | null>,
): string[] {
  const warnings: string[] = [];
  for (const [name, doc] of Object.entries(docs)) {
    if (!doc) {
      warnings.push(`${who}: ${name} has not been collected`);
      continue;
    }
    const s = doc.source;
    if (s.status === "ok" || s.status === "skipped") {
      if (s.truncated) warnings.push(`${who}: ${name} was truncated`);
      continue;
    }
    warnings.push(
      `${who}: ${name} is ${s.status}${s.error ? ` (${s.error})` : ""}`,
    );
  }
  return warnings;
}

/**
 * Read a stored document. With `principal`, a document written for a different
 * principal fails the read instead of being used: two emails can never share
 * a data name, but this makes a mix-up loud rather than silent.
 */
async function readDoc<S extends z.ZodType>(
  context: MethodContext,
  schema: S,
  instance: string,
  principal?: string,
): Promise<z.infer<S> | null> {
  if (!context.readResource) {
    throw new Error("This swamp version does not provide readResource");
  }
  const raw = await context.readResource(instance);
  if (!raw) return null;
  const doc = schema.parse(raw);
  if (
    principal !== undefined &&
    (doc as { principal?: unknown }).principal !== principal
  ) {
    throw new Error(
      `${instance} holds data for ${
        String((doc as { principal?: unknown }).principal)
      }, not ${principal}`,
    );
  }
  return doc;
}

/** What is known about a principal beyond its email. */
interface PrincipalFacts {
  type: PrincipalType;
  /** Workspace customer of a user, when known. */
  customerId: string | null;
}

/**
 * The principal's type and customer. A prefix or a service-account address
 * decides the type; otherwise the document resolve_principal stored does, and
 * failing that the directory is asked. A bare email is never assumed to be a
 * user: a group read as a user finds none of the group's access.
 */
async function principalFacts(
  context: MethodContext,
  auth: Auth,
  g: GlobalArgs,
  parsed: ParsedPrincipal,
  fetchedAt: string,
): Promise<PrincipalFacts> {
  if (parsed.type === "serviceAccount") {
    return { type: "serviceAccount", customerId: null };
  }
  const configured = g.customerId === "my_customer" ? null : g.customerId;
  const stored = await readDoc(
    context,
    PrincipalSchema,
    docName(SPEC.principal, parsed.email),
    parsed.email,
  ).catch(() => null);
  const known = stored?.source.status === "ok" ? stored : null;
  const type = parsed.type ?? known?.type ?? undefined;
  // The customer applies only to a user the directory has confirmed: an
  // external user: principal is not in the customer, so the configured ID is
  // never assumed for it.
  const confirmedCustomer = (
    doc: { type: PrincipalType | null; customerId: string | null },
  ) => doc.type === "user" ? doc.customerId ?? configured : null;
  if (type && type !== "user") return { type, customerId: null };
  if (type && known?.type === "user") {
    return { type, customerId: confirmedCustomer(known) };
  }
  if (type) {
    // The type is settled and only the customer is missing: a failed lookup
    // leaves customer-wide deny rules unmatched, which the caller reports.
    try {
      const resolved = await resolvePrincipal(auth, g, parsed, fetchedAt);
      return { type, customerId: confirmedCustomer(resolved.data) };
    } catch {
      return { type, customerId: null };
    }
  }
  const resolved = await resolvePrincipal(auth, g, parsed, fetchedAt);
  return {
    type: resolved.type,
    customerId: confirmedCustomer(resolved.data),
  };
}

// ---------------------------------------------------------------------------
// apply_diff
// ---------------------------------------------------------------------------

type GrantItem = z.infer<typeof GrantItemSchema>;
type AccessDiff = z.infer<typeof AccessDiffSchema>;
type DiffBinding = z.infer<typeof DiffBindingSchema>;

/** A candidate whose type is settled. */
interface Candidate {
  type: PrincipalType;
  email: string;
}

const GRANT_KINDS = ["groups", "workspaceRoles", "iamBindings"] as const;

/** Classify a failed write: permission problems are reported as denied. */
function failureOutcome(err: unknown): "denied" | "failed" {
  const denied = (err instanceof ApiError &&
    (err.status === 401 || err.status === 403)) ||
    (err instanceof AuthError &&
      /unauthorized_client|Cannot sign|signJwt/.test(err.message));
  return denied ? "denied" : "failed";
}

function failedItems(
  kind: GrantItem["kind"],
  entries: { target: string; detail: string }[],
  err: unknown,
): GrantItem[] {
  return entries.map((e) => ({
    ...e,
    kind,
    outcome: failureOutcome(err),
    error: errMessage(err),
  }));
}

/** The groups apply_diff joins: only direct ones, since a missing nested group is restored by joining the group it sits in. */
function groupEntries(
  candidate: { email: string },
  groups: AccessDiff["groups"]["missing"],
): { target: string; detail: string }[] {
  return groups.filter((x) => x.depth === 1).map((x) => ({
    target: x.email,
    detail: `Add ${candidate.email} to ${x.email}`,
  }));
}

async function applyGroups(
  auth: Auth,
  g: GlobalArgs,
  candidate: Candidate,
  groups: AccessDiff["groups"]["missing"],
  dryRun: boolean,
): Promise<GrantItem[]> {
  const entries = groupEntries(candidate, groups);
  const scopes = workspaceScopes(g);
  const items: GrantItem[] = [];
  const memberKey = encodeURIComponent(candidate.email);
  for (const entry of entries) {
    const group = encodeURIComponent(entry.target);
    if (dryRun) {
      // A direct member already in place is what a real run reports as
      // already-present, so the preview checks the same thing. members.get
      // accepts admin.directory.group.readonly (the default groups scope)
      // as well as the group.member scopes: see "Authorization scopes" at
      // developers.google.com/workspace/admin/directory/reference/rest/v1/members/get.
      // The test router enforces that list.
      try {
        await auth.directoryJson(
          [scopes.groups],
          `${DIRECTORY_API}/groups/${group}/members/${memberKey}`,
        );
        items.push({
          ...entry,
          kind: "group",
          outcome: "already-present",
          error: null,
        });
      } catch (err) {
        if (err instanceof ApiError && err.status === 404) {
          items.push({
            ...entry,
            kind: "group",
            outcome: "would-grant",
            error: null,
          });
        } else {
          items.push(...failedItems("group", [entry], err));
        }
      }
      continue;
    }
    try {
      await auth.directoryJson(
        [scopes.groupMembers],
        `${DIRECTORY_API}/groups/${group}/members`,
        {
          method: "POST",
          body: JSON.stringify({
            email: candidate.email,
            role: "MEMBER",
            // The Member resource's type takes CUSTOMER, EXTERNAL, GROUP or
            // USER; there is no SERVICE_ACCOUNT value, so a service account
            // joins as USER (developers.google.com/workspace/admin/directory/
            // reference/rest/v1/members).
            type: candidate.type === "group" ? "GROUP" : "USER",
          }),
        },
      );
      items.push({ ...entry, kind: "group", outcome: "granted", error: null });
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        items.push({
          ...entry,
          kind: "group",
          outcome: "already-present",
          error: null,
        });
      } else {
        items.push(...failedItems("group", [entry], err));
      }
    }
  }
  return items;
}

function workspaceRoleKey(
  r: { roleId?: string; scopeType?: string | null; orgUnitId?: string | null },
): string {
  return [r.roleId ?? "", r.scopeType ?? "", r.orgUnitId ?? ""].join("|");
}

function workspaceRoleEntry(
  candidate: { email: string },
  r: WorkspaceRole,
): { target: string; detail: string } {
  return {
    target: r.roleName ?? r.roleId,
    detail: `Assign ${r.roleName ?? r.roleId} (${r.scopeType ?? "CUSTOMER"}${
      r.orgUnitId ? ` ${r.orgUnitId}` : ""
    }) to ${candidate.email}`,
  };
}

/** One row per role, scope and org unit: the diff can list a role twice (direct and through an unknown group). */
function uniqueRoles(roles: WorkspaceRole[]): WorkspaceRole[] {
  const seen = new Set<string>();
  return roles.filter((r) => {
    const key = workspaceRoleKey(r);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

async function applyWorkspaceRoles(
  auth: Auth,
  g: GlobalArgs,
  candidate: Candidate,
  allRoles: AccessDiff["workspaceRoles"]["missingNotCoveredByGroups"],
  dryRun: boolean,
  fetchedAt: string,
): Promise<GrantItem[]> {
  const roles = uniqueRoles(allRoles);
  const entries = roles.map((r) => workspaceRoleEntry(candidate, r));
  if (entries.length === 0) return [];
  const scopes = workspaceScopes(g);
  const roleScopes = [dryRun ? scopes.roles : scopes.rolesWrite];
  // A service account is assigned by its IAM uniqueId; users and groups by
  // their directory ID.
  const resolved: Assignee = candidate.type === "serviceAccount"
    ? await serviceAccountAssignee(auth, candidate.email)
    : await resolvePrincipal(auth, g, candidate, fetchedAt);
  const customer = encodeURIComponent(g.customerId);
  if (!resolved.directoryId) {
    // Without an ID there is nothing to assign to: never send assignedTo null.
    // (A service account without a uniqueId already failed in
    // serviceAccountAssignee, so only a user or group can get here.)
    const error =
      `The directory returned no id for ${candidate.email}; nothing was assigned`;
    return entries.map((e) => ({
      ...e,
      kind: "workspace-role" as const,
      outcome: "failed" as const,
      error,
    }));
  }
  const existing = await listAssignments(auth, g, roleScopes, resolved, {
    indirect: false,
  });
  const held = new Set(existing.items.map(workspaceRoleKey));
  // Past the page cap a role may be held without being listed. A real run
  // finds out from the 409; a preview can only say it is unsure.
  const unsure = existing.truncated
    ? `The candidate's assignments run past ${g.maxPages} pages; this role may already be held`
    : null;
  const items: GrantItem[] = [];
  for (let i = 0; i < roles.length; i++) {
    const r = roles[i];
    const entry = entries[i];
    const key = workspaceRoleKey(r);
    if (held.has(key)) {
      items.push({
        ...entry,
        kind: "workspace-role",
        outcome: "already-present",
        error: null,
      });
    } else if (dryRun) {
      items.push({
        ...entry,
        kind: "workspace-role",
        outcome: "would-grant",
        error: unsure,
      });
    } else {
      try {
        // Not retried after a 5xx: an insert that committed before the error
        // would come back as a 409 and hide that it was granted.
        await auth.directoryJson(
          roleScopes,
          `${DIRECTORY_API}/customer/${customer}/roleassignments`,
          {
            method: "POST",
            body: JSON.stringify({
              roleId: r.roleId,
              assignedTo: resolved.directoryId,
              scopeType: r.scopeType ?? "CUSTOMER",
              ...(r.orgUnitId ? { orgUnitId: r.orgUnitId } : {}),
            }),
          },
        );
        held.add(key);
        items.push({
          ...entry,
          kind: "workspace-role",
          outcome: "granted",
          error: null,
        });
      } catch (err) {
        if (err instanceof ApiError && err.status === 409) {
          held.add(key);
          items.push({
            ...entry,
            kind: "workspace-role",
            outcome: "already-present",
            error: null,
          });
        } else {
          items.push(...failedItems("workspace-role", [entry], err));
        }
      }
    }
  }
  return items;
}

interface IamPolicyBinding {
  role?: string;
  members?: string[];
  condition?: { title?: string; expression?: string; description?: string };
}

interface IamPolicy {
  version?: number;
  etag?: string;
  bindings?: IamPolicyBinding[];
}

const RESOURCE_MANAGER_TYPES = new Set(["organization", "folder", "project"]);

async function applyBindingsToResource(
  auth: Auth,
  resource: string,
  rows: DiffBinding[],
  member: string,
  dryRun: boolean,
): Promise<GrantItem[]> {
  const path = resource.replace(
    "//cloudresourcemanager.googleapis.com/",
    "",
  );
  const describe = (row: DiffBinding) => ({
    target: `${row.role} on ${resource}`,
    detail: `Grant ${row.role} on ${resource} to ${member}${
      row.condition ? ` with condition ${row.condition}` : ""
    }`,
  });

  // Rows a setIamPolicy was sent for. A write can land and still report an
  // error (a 5xx, then a 409 on the retry with the old etag); the reread then
  // finds the member, and that is this run's grant, not one already present.
  const sent = new Set<number>();
  const readPolicy = async () =>
    await auth.cloudJson(
      `${RESOURCE_MANAGER_API}/${path}:getIamPolicy`,
      {
        method: "POST",
        body: JSON.stringify({ options: { requestedPolicyVersion: 3 } }),
      },
      { idempotent: true },
    ) as IamPolicy;
  const holds = (p: IamPolicy, row: DiffBinding) =>
    (p.bindings ?? []).some((b) =>
      b.role === row.role &&
      (b.condition?.expression ?? null) === row.condition &&
      (b.members ?? []).includes(member)
    );
  for (let attempt = 0;; attempt++) {
    const policy = await readPolicy();
    const bindings = policy.bindings ?? [];
    const outcomes: GrantItem["outcome"][] = [];
    let changed = false;
    const writing: number[] = [];
    for (const [i, row] of rows.entries()) {
      const existing = bindings.find((b) =>
        b.role === row.role &&
        (b.condition?.expression ?? null) === row.condition
      );
      if (existing?.members?.includes(member)) {
        outcomes.push(sent.has(i) ? "granted" : "already-present");
        continue;
      }
      changed = true;
      writing.push(i);
      outcomes.push(dryRun ? "would-grant" : "granted");
      if (dryRun) continue;
      if (existing) {
        existing.members = [...(existing.members ?? []), member];
      } else {
        bindings.push({
          role: row.role,
          members: [member],
          ...(row.condition
            ? {
              condition: {
                title: row.conditionTitle ?? "access-audit",
                expression: row.condition,
              },
            }
            : {}),
        });
      }
    }
    if (changed && !dryRun) {
      for (const i of writing) sent.add(i);
      try {
        await auth.cloudJson(
          `${RESOURCE_MANAGER_API}/${path}:setIamPolicy`,
          {
            method: "POST",
            body: JSON.stringify({
              policy: { ...policy, bindings, version: 3 },
            }),
          },
          // The etag makes a repeat safe: a write that already landed turns
          // the retry into a 409, and the reread below finds it in place.
          { idempotent: true },
        );
      } catch (err) {
        // Another writer changed the policy between read and write; the
        // etag rejects the stale write, so read again and redo it once.
        if (err instanceof ApiError && err.status === 409 && attempt === 0) {
          continue;
        }
        // Any other failure after a write was sent: the write may still have
        // landed (a 5xx or a timeout after commit, or a 409 on a retry that
        // carried the old etag). Read once more and credit what is there.
        let after: IamPolicy;
        try {
          after = await readPolicy();
        } catch {
          throw err;
        }
        return rows.map((row, i) => {
          const present = holds(after, row);
          return {
            ...describe(row),
            kind: "iam-binding" as const,
            outcome: present
              ? (sent.has(i) ? "granted" as const : "already-present" as const)
              : failureOutcome(err),
            error: present ? null : errMessage(err),
          };
        });
      }
    }
    return rows.map((row, i) => ({
      ...describe(row),
      kind: "iam-binding" as const,
      outcome: outcomes[i],
      error: null,
    }));
  }
}

async function applyBindings(
  auth: Auth,
  candidate: Candidate,
  bindings: DiffBinding[],
  dryRun: boolean,
): Promise<GrantItem[]> {
  const member = identityOf(candidate.type, candidate.email);
  const byResource = new Map<string, DiffBinding[]>();
  for (const b of bindings) {
    byResource.set(b.resource, [...(byResource.get(b.resource) ?? []), b]);
  }
  const items: GrantItem[] = [];
  for (const [resource, rows] of byResource) {
    if (!rows.every((r) => RESOURCE_MANAGER_TYPES.has(r.resourceType))) {
      items.push(...rows.map((row) => ({
        kind: "iam-binding" as const,
        target: `${row.role} on ${resource}`,
        detail: `Grant ${row.role} on ${resource} to ${member}`,
        outcome: "skipped" as const,
        error:
          `Resource type ${row.resourceType} is not an organization, folder or project; grant it on that service`,
      })));
      continue;
    }
    try {
      items.push(
        ...await applyBindingsToResource(auth, resource, rows, member, dryRun),
      );
    } catch (err) {
      items.push(...failedItems(
        "iam-binding",
        rows.map((row) => ({
          target: `${row.role} on ${resource}`,
          detail: `Grant ${row.role} on ${resource} to ${member}`,
        })),
        err,
      ));
    }
  }
  return items;
}

/** SHA-256 of a value's JSON, as hex. */
async function contentHash(value: unknown): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(JSON.stringify(value)),
  );
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function summarize(
  items: GrantItem[],
): z.infer<typeof GrantResultSchema>["summary"] {
  const count = (o: GrantItem["outcome"]) =>
    items.filter((i) => i.outcome === o).length;
  return {
    granted: count("granted"),
    alreadyPresent: count("already-present"),
    wouldGrant: count("would-grant"),
    skipped: count("skipped"),
    denied: count("denied"),
    failed: count("failed"),
  };
}

// ---------------------------------------------------------------------------
// Model
// ---------------------------------------------------------------------------

const SPEC = {
  principal: "principal",
  groups: "groups",
  workspaceRoles: "workspace_roles",
  gcpBindings: "gcp_bindings",
  roleDefinitions: "role_definitions",
  denyPolicies: "deny_policies",
  accessDiff: "access_diff",
  grantResult: "grant_result",
  grantPreview: "grant_preview",
} as const;

/**
 * Write a collection document, then fail the method when the whole source
 * failed so a workflow stops while the stored document still explains why.
 */
async function finish(
  context: MethodContext,
  spec: string,
  instance: string,
  data: { source: SourceStatus },
  what: string,
): Promise<{ dataHandles: { name: string }[] }> {
  const handle = await context.writeResource(spec, instance, data);
  if (data.source.status === "denied" || data.source.status === "error") {
    throw new Error(`${what} failed: ${data.source.error}`);
  }
  if (data.source.status === "partial") {
    context.logger.warn("{what} is partial: {error}", {
      what,
      error: data.source.error,
    });
  } else {
    context.logger.info("{what}: {status}", {
      what,
      status: data.source.status,
    });
  }
  return { dataHandles: [handle] };
}

/**
 * The `@webframp/gcp/access-audit` model: collects what a principal can do in
 * Google Workspace and Google Cloud, and diffs two principals.
 */
export const model = {
  type: "@webframp/gcp/access-audit",
  version: "2026.12.20.1",
  globalArguments: GlobalArgsSchema,

  resources: {
    [SPEC.principal]: {
      description: "Resolved identity of an audited principal",
      schema: PrincipalSchema,
      lifetime: "30d" as const,
      garbageCollection: 10,
    },
    [SPEC.groups]: {
      description: "Transitive Workspace group memberships of a principal",
      schema: GroupsSchema,
      lifetime: "30d" as const,
      garbageCollection: 10,
    },
    [SPEC.workspaceRoles]: {
      description:
        "Workspace admin role assignments held by a principal, direct and through groups",
      schema: WorkspaceRolesSchema,
      lifetime: "30d" as const,
      garbageCollection: 10,
    },
    [SPEC.gcpBindings]: {
      description:
        "Google Cloud IAM bindings that give a principal a role, with inheritance and group expansion",
      schema: GcpBindingsSchema,
      lifetime: "30d" as const,
      garbageCollection: 10,
    },
    [SPEC.roleDefinitions]: {
      description: "Permissions included in the IAM roles a principal holds",
      schema: RoleDefinitionsSchema,
      lifetime: "30d" as const,
      garbageCollection: 10,
    },
    [SPEC.denyPolicies]: {
      description:
        "IAM deny policies at the places a principal has access, with whether each applies to it",
      schema: DenyPoliciesSchema,
      lifetime: "30d" as const,
      garbageCollection: 10,
    },
    [SPEC.grantResult]: {
      description:
        "What apply_diff granted, found already in place, or could not grant for a candidate",
      schema: GrantResultSchema,
      lifetime: "30d" as const,
      garbageCollection: 10,
    },
    [SPEC.grantPreview]: {
      description:
        "The diff a dry run of apply_diff previewed under an approvalKey, which the apply with the same key must still match",
      schema: GrantPreviewSchema,
      lifetime: "30d" as const,
      garbageCollection: 10,
    },
    [SPEC.accessDiff]: {
      description:
        "What a candidate principal lacks compared with a reference principal, with remediation steps",
      schema: AccessDiffSchema,
      lifetime: "30d" as const,
      garbageCollection: 10,
    },
  },

  checks: {
    "delegation-token": {
      description:
        "Verify the service account can mint a domain-wide-delegation token with the Admin SDK scopes the audit needs, before any Workspace call",
      labels: ["live"],
      appliesTo: [
        "resolve_principal",
        "collect_groups",
        "collect_workspace_roles",
      ],
      execute: async (
        context: {
          globalArgs: GlobalArgs;
          logger: MethodContext["logger"];
          methodName?: string;
        },
      ) => {
        const g = context.globalArgs;
        const scopes = workspaceScopes(g);
        // Every scope the method's calls use: collect_workspace_roles also
        // looks the principal up (users, groups), collect_groups only lists
        // groups.
        const wanted = context.methodName === "collect_workspace_roles"
          ? [scopes.users, scopes.groups, scopes.roles]
          : context.methodName === "collect_groups"
          ? [scopes.groups]
          : [scopes.users, scopes.groups];
        try {
          const auth = makeAuth(context);
          const token = await auth.delegatedToken(wanted);
          // The token goes in the body, never the URL, so no error or log
          // line can carry it.
          const resp = await gcpFetch(
            auth.http,
            TOKENINFO_ENDPOINT,
            {
              method: "POST",
              headers: { "Content-Type": "application/x-www-form-urlencoded" },
              body: new URLSearchParams({ access_token: token }).toString(),
            },
            { idempotent: true },
          );
          if (!resp.ok) {
            throw new ApiError(resp.status, TOKENINFO_ENDPOINT, resp.text);
          }
          const info = parseJson(
            resp.text,
            `POST ${where(TOKENINFO_ENDPOINT)}`,
          );
          const granted = String(info.scope ?? "").split(" ");
          const missing = wanted.filter((s) => !granted.includes(s));
          if (missing.length > 0) {
            return {
              pass: false,
              errors: [`Token is missing scopes: ${missing.join(", ")}`],
            };
          }
          return { pass: true };
        } catch (err) {
          return { pass: false, errors: [errMessage(err)] };
        }
      },
    },
    "caller-credentials": {
      description:
        "Verify the caller has a usable Google Cloud token before analyzing IAM",
      labels: ["live"],
      appliesTo: ["collect_bindings"],
      execute: async (
        context: { globalArgs: GlobalArgs; logger: MethodContext["logger"] },
      ) => {
        try {
          await makeAuth(context).userToken();
          return { pass: true };
        } catch (err) {
          return { pass: false, errors: [errMessage(err)] };
        }
      },
    },
  },

  methods: {
    resolve_principal: {
      description:
        "Look up a user, group or service account and record its identity, admin flags and org unit",
      arguments: PrincipalArg,
      execute: async (
        args: z.infer<typeof PrincipalArg>,
        context: MethodContext,
      ) => {
        const g = context.globalArgs;
        const auth = makeAuth(context);
        const parsed = parsePrincipal(args.principal);
        const fetchedAt = new Date(auth.http.nowFn()).toISOString();
        let data: z.infer<typeof PrincipalSchema>;
        try {
          data = (await resolvePrincipal(auth, g, parsed, fetchedAt)).data;
        } catch (err) {
          data = {
            principal: parsed.email,
            fetchedAt,
            type: parsed.type ?? null,
            identity: parsed.type
              ? identityOf(parsed.type, parsed.email)
              : null,
            directoryId: null,
            customerId: null,
            displayName: null,
            isSuperAdmin: null,
            isDelegatedAdmin: null,
            suspended: null,
            orgUnitPath: null,
            source: statusFromError(err),
          };
        }
        return await finish(
          context,
          SPEC.principal,
          docName(SPEC.principal, parsed.email),
          data,
          "Principal lookup",
        );
      },
    },

    collect_groups: {
      description:
        "Collect every Workspace group the principal belongs to, following nested membership",
      arguments: PrincipalArg,
      execute: async (
        args: z.infer<typeof PrincipalArg>,
        context: MethodContext,
      ) => {
        const g = context.globalArgs;
        const auth = makeAuth(context);
        const parsed = parsePrincipal(args.principal);
        const fetchedAt = new Date(auth.http.nowFn()).toISOString();
        let data: z.infer<typeof GroupsSchema>;
        {
          // Service accounts can be members of Workspace groups, so they are
          // looked up like users. The Directory API may refuse a service
          // account as userKey; that leaves its groups unknown, not empty.
          try {
            const { groups, truncated } = await collectGroups(
              auth,
              g,
              parsed.email,
            );
            data = {
              principal: parsed.email,
              fetchedAt,
              groups,
              maxDepth: g.maxGroupDepth,
              source: {
                status: truncated ? "partial" : "ok",
                error: truncated
                  ? `Stopped at depth ${g.maxGroupDepth} or ${g.maxPages} pages; more groups may exist`
                  : null,
                truncated,
              },
            };
          } catch (err) {
            const refused = parsed.type === "serviceAccount" &&
              err instanceof ApiError &&
              (err.status === 400 || err.status === 404);
            data = {
              principal: parsed.email,
              fetchedAt,
              groups: [],
              maxDepth: g.maxGroupDepth,
              source: refused
                ? {
                  status: "partial",
                  error:
                    `The Directory API would not list groups for service account ${parsed.email} (${
                      errMessage(err)
                    }); its group memberships are unknown`,
                  truncated: false,
                }
                : statusFromError(err),
            };
          }
        }
        return await finish(
          context,
          SPEC.groups,
          docName(SPEC.groups, parsed.email),
          data,
          "Group collection",
        );
      },
    },

    collect_workspace_roles: {
      description:
        "Collect the Workspace admin roles assigned to the principal, directly and through groups, with each role's privileges",
      arguments: PrincipalArg,
      execute: async (
        args: z.infer<typeof PrincipalArg>,
        context: MethodContext,
      ) => {
        const g = context.globalArgs;
        const auth = makeAuth(context);
        const parsed = parsePrincipal(args.principal);
        const fetchedAt = new Date(auth.http.nowFn()).toISOString();
        let data: z.infer<typeof WorkspaceRolesSchema>;
        {
          try {
            // Service accounts can hold admin roles, assigned by IAM uniqueId.
            const resolved: Assignee = parsed.type === "serviceAccount"
              ? await serviceAccountAssignee(auth, parsed.email)
              : await resolvePrincipal(auth, g, parsed, fetchedAt);
            const groupsDoc = context.readResource
              ? await readDoc(
                context,
                GroupsSchema,
                docName(SPEC.groups, parsed.email),
                parsed.email,
              ).catch(() => null)
              : null;
            const groupsById = new Map<string, string>(
              (groupsDoc?.groups ?? []).flatMap((
                grp,
              ) => grp.id ? [[grp.id, grp.email] as [string, string]] : []),
            );
            const { roles, truncated } = await collectWorkspaceRoles(
              auth,
              g,
              resolved,
              groupsById,
            );
            const problems: string[] = [];
            if (truncated) {
              problems.push(
                `Stopped after ${g.maxPages} pages; more assignments may exist`,
              );
            }
            // A user's or group's indirect roles come from Google
            // (includeIndirectRoleAssignments). A service account's come
            // only from the groups collect_groups found, so without those
            // its group-held roles are missing.
            if (parsed.type === "serviceAccount") {
              if (!groupsDoc) {
                problems.push(
                  "groups not collected: roles held through the service account's groups are missing; run collect_groups first",
                );
              } else if (
                groupsDoc.source.status !== "ok" || groupsDoc.source.truncated
              ) {
                problems.push(
                  `groups are ${groupsDoc.source.status}${
                    groupsDoc.source.truncated ? " and truncated" : ""
                  }: roles held through groups that were not found are missing`,
                );
              }
            }
            data = {
              principal: parsed.email,
              fetchedAt,
              roles,
              source: {
                status: problems.length > 0 ? "partial" : "ok",
                error: problems.length > 0 ? problems.join("; ") : null,
                truncated,
              },
            };
          } catch (err) {
            data = {
              principal: parsed.email,
              fetchedAt,
              roles: [],
              source: statusFromError(err),
            };
          }
        }
        return await finish(
          context,
          SPEC.workspaceRoles,
          docName(SPEC.workspaceRoles, parsed.email),
          data,
          "Workspace role collection",
        );
      },
    },

    collect_bindings: {
      description:
        "Analyze Google Cloud IAM across the organization for the principal: the roles it holds and where, through which groups, the permissions in those roles, and any deny policies that apply",
      arguments: BindingsArgs,
      execute: async (
        args: {
          principal: string;
          scanDescendantDenies?: boolean;
          maxDescendants?: number;
        },
        context: MethodContext,
      ) => {
        const g = context.globalArgs;
        const auth = makeAuth(context);
        const parsed = parsePrincipal(args.principal);
        const fetchedAt = new Date(auth.http.nowFn()).toISOString();
        const meta = { principal: parsed.email, fetchedAt };

        let facts: PrincipalFacts | undefined;
        let bindings: Binding[] = [];
        let bindingsSource: SourceStatus;
        try {
          facts = await principalFacts(context, auth, g, parsed, fetchedAt);
          const identity = identityOf(facts.type, parsed.email);
          const analysis = await analyzeBindings(auth, g, identity);
          bindings = analysis.bindings;
          bindingsSource = {
            status: analysis.truncated || analysis.notes.length > 0
              ? "partial"
              : "ok",
            error: analysis.truncated || analysis.notes.length > 0
              ? [
                analysis.truncated ? "Analysis was not fully explored" : "",
                ...analysis.notes,
              ].filter(Boolean).join("; ")
              : null,
            truncated: analysis.truncated,
          };
        } catch (err) {
          bindingsSource = statusFromError(err);
        }
        const bindingsDoc: z.infer<typeof GcpBindingsSchema> = {
          ...meta,
          organizationId: g.organizationId,
          bindings,
          source: bindingsSource,
        };
        const handles: { name: string }[] = [
          await context.writeResource(
            SPEC.gcpBindings,
            docName(SPEC.gcpBindings, parsed.email),
            bindingsDoc,
          ),
        ];

        if (
          !facts ||
          bindingsSource.status === "denied" ||
          bindingsSource.status === "error"
        ) {
          throw new Error(`IAM analysis failed: ${bindingsSource.error}`);
        }
        const type = facts.type;

        // Role definitions for every distinct role found.
        const roleNames = [...new Set(bindings.map((b) => b.role))].sort();
        const defs = await fetchRoleDefinitions(auth, roleNames);
        const defsSource: SourceStatus = defs.failed.length > 0
          ? {
            status: "partial",
            error:
              `${defs.failed.length} of ${roleNames.length} role definitions could not be read`,
            truncated: false,
          }
          : OK;
        handles.push(
          await context.writeResource(
            SPEC.roleDefinitions,
            docName(SPEC.roleDefinitions, parsed.email),
            {
              ...meta,
              roles: defs.roles,
              failed: defs.failed,
              source: defsSource,
            } satisfies z.infer<typeof RoleDefinitionsSchema>,
          ),
        );

        // Deny policies at the organization, wherever access is attached, and
        // at every folder and project above those places.
        const lookupLimit = makeRateLimiter(g.lookupsPerMinute, auth.http);
        const ancestry = await ancestryPoints(
          auth,
          g,
          bindings.map((b) => b.resource),
          lookupLimit,
        );
        const gaps = [...ancestry.failures];
        if (bindingsSource.status !== "ok") {
          gaps.push(
            `IAM analysis is ${bindingsSource.status}: deny policies where unreported access is attached were not read`,
          );
        }
        // A role on an organization or folder reaches everything under it, so
        // a deny policy on any descendant can deny it.
        const roots = [
          ...new Set(
            bindings.flatMap((b) => {
              const name = resourceManagerName(b.resource);
              return name && !name.startsWith("projects/") ? [name] : [];
            }),
          ),
        ].sort();
        let points = ancestry.points;
        if (roots.length > 0 && args.scanDescendantDenies !== true) {
          gaps.push(
            `deny policies below organization- or folder-level bindings were not read (${
              roots.join(", ")
            }); set scanDescendantDenies to read them`,
          );
        } else if (roots.length > 0) {
          const max = args.maxDescendants ?? DEFAULT_MAX_DESCENDANTS;
          const below = await descendantPoints(
            auth,
            g,
            roots,
            max,
            lookupLimit,
          );
          points = [...new Set([...points, ...below.points])].sort();
          gaps.push(...below.failures);
          if (below.capped) {
            gaps.push(
              below.skipped > 0
                ? `maxDescendants ${max} reached: deny policies on at least ${below.skipped} more folders and projects below organization- or folder-level bindings were not read, and more may exist in folders that were not listed`
                : `maxDescendants ${max} reached: folders below the last ones read were not listed, so deny policies on further folders and projects may exist and were not read`,
            );
          }
          if (below.truncated) {
            gaps.push(
              `listing folders and projects stopped at ${g.maxPages} pages for a parent; more may exist`,
            );
          }
        }
        // Group-targeted deny rules match only through the stored groups, so
        // without a complete groups document some rules cannot be matched.
        const groupsDoc = await readDoc(
          context,
          GroupsSchema,
          docName(SPEC.groups, parsed.email),
          parsed.email,
        ).catch(() => null);
        {
          // Service accounts can be group members too, so their groups are
          // needed like anyone's.
          if (!groupsDoc) {
            gaps.push(
              "groups not collected: deny rules on the principal's groups were not matched",
            );
          } else if (
            groupsDoc.source.status !== "ok" || groupsDoc.source.truncated
          ) {
            gaps.push(
              `groups are ${groupsDoc.source.status}: deny rules on groups it was not found in were not matched`,
            );
          }
        }
        if (type === "user" && !facts.customerId) {
          gaps.push(
            "Workspace customer ID unknown: deny rules on the whole customer were not matched",
          );
        }
        const ids = principalIdentifiers(
          type,
          parsed.email,
          (groupsDoc?.groups ?? []).map((grp) => grp.email),
          facts.customerId,
        );
        const denies = await collectDenyPolicies(auth, g, points, ids);
        const problems = [...gaps, ...denies.failures];
        const denySource: SourceStatus = {
          status: problems.length > 0 || denies.truncated ? "partial" : "ok",
          error: problems.length > 0 ? problems.join("; ") : null,
          truncated: denies.truncated,
        };
        handles.push(
          await context.writeResource(
            SPEC.denyPolicies,
            docName(SPEC.denyPolicies, parsed.email),
            {
              ...meta,
              attachmentPoints: points,
              policies: denies.policies,
              source: denySource,
            } satisfies z.infer<typeof DenyPoliciesSchema>,
          ),
        );

        if (bindingsSource.status === "partial") {
          context.logger.warn("IAM analysis is partial: {error}", {
            error: bindingsSource.error,
          });
        }
        if (denySource.status === "partial") {
          context.logger.warn("Deny policies are partial: {error}", {
            error: denySource.error,
          });
        }
        context.logger.info(
          "IAM bindings: {bindings}; deny policies: {deny} ({points} attachment points)",
          {
            bindings: bindingsSource.status,
            deny: denySource.status,
            points: points.length,
          },
        );
        return { dataHandles: handles };
      },
    },

    apply_diff: {
      description:
        "Grant the candidate what diff_principals found missing: join the groups, assign the Workspace roles groups do not restore, and add the IAM bindings. Reads the stored diff, skips what is already in place, and writes what happened for each step. Runs as a dry run unless dryRun is false. With approvalKey, a dry run records the diff it previewed and a real run with the same key refuses a diff that has changed since.",
      arguments: z.object({
        reference: PrincipalArg.shape.principal.describe(
          "Principal whose access was copied, as given to diff_principals",
        ),
        candidate: PrincipalArg.shape.principal.describe(
          "Principal that receives the access",
        ),
        dryRun: z
          .boolean()
          .default(true)
          .describe(
            "Report what would be granted without changing anything. Set false to grant.",
          ),
        include: z
          .array(z.enum(GRANT_KINDS))
          .min(1)
          .default([...GRANT_KINDS])
          .describe("Which kinds of grant to apply."),
        allowIncomplete: z
          .boolean()
          .default(false)
          .describe(
            "Apply a diff built from failed, partial or truncated collections. " +
              "Off by default because the diff may then understate the gap.",
          ),
        approvalKey: z
          .string()
          .min(1)
          .max(200)
          .optional()
          .describe(
            "Ties a dry run to the real run it approves. The dry run records " +
              "the diff it previewed under this key; a real run with the same " +
              "key refuses to grant unless the stored diff is still that one. " +
              "The grant workflow passes its run id.",
          ),
        expectedDiffHash: z
          .string()
          .regex(/^[0-9a-f]{64}$/, "Must be a diffHash from a grant_result")
          .optional()
          .describe(
            "diffHash from a previewed grant_result; a real run refuses to " +
              "grant unless the stored diff still has this hash.",
          ),
      }),
      execute: async (
        args: {
          reference: string;
          candidate: string;
          dryRun?: boolean;
          include?: (typeof GRANT_KINDS)[number][];
          allowIncomplete?: boolean;
          approvalKey?: string;
          expectedDiffHash?: string;
        },
        context: MethodContext,
      ) => {
        const g = context.globalArgs;
        // Anything but an explicit false is a dry run, so a caller that skips
        // the schema defaults still cannot grant by accident.
        const dryRun = args.dryRun !== false;
        const include = args.include ?? [...GRANT_KINDS];
        const ref = parsePrincipal(args.reference);
        const parsedCand = parsePrincipal(args.candidate);
        if (ref.email === parsedCand.email) {
          throw new Error("reference and candidate are the same principal");
        }
        const name = await pairName(
          SPEC.accessDiff,
          ref.email,
          parsedCand.email,
        );
        const diff = await readDoc(context, AccessDiffSchema, name);
        if (!diff) {
          throw new Error(
            `No diff for ${ref.email} and ${parsedCand.email}. Run diff_principals first.`,
          );
        }
        if (
          diff.reference !== ref.email || diff.candidate !== parsedCand.email
        ) {
          throw new Error(
            `${name} holds the diff of ${diff.candidate} against ${diff.reference}, not this pair`,
          );
        }
        if (!diff.complete && args.allowIncomplete !== true) {
          throw new Error(
            `The diff is incomplete (${diff.warnings.join("; ")}). Fix the ` +
              "collections and run diff_principals again, or set allowIncomplete.",
          );
        }
        const diffHash = await contentHash(diff);
        // What the approval covers: the diff and the options that decide what
        // is granted from it.
        const scope = {
          include: [...new Set(include)].sort(),
          allowIncomplete: args.allowIncomplete === true,
        };
        const approvalHash = await contentHash({ diffHash, ...scope });
        const previewName = args.approvalKey
          ? `${await pairName(
            SPEC.grantPreview,
            ref.email,
            parsedCand.email,
          )}-${await shortHash(
            args.approvalKey,
          )}`
          : null;
        if (!dryRun) {
          if (args.expectedDiffHash && args.expectedDiffHash !== diffHash) {
            throw new Error(
              "The stored diff is not the one expectedDiffHash names: it was " +
                "rewritten after the preview. Preview it again before granting.",
            );
          }
          if (previewName) {
            const preview = await readDoc(
              context,
              GrantPreviewSchema,
              previewName,
            );
            if (!preview || preview.approvalKey !== args.approvalKey) {
              throw new Error(
                `No dry run was recorded under approvalKey ${args.approvalKey}; ` +
                  "run apply_diff with dryRun true and the same key first.",
              );
            }
            if (preview.diffHash !== diffHash) {
              throw new Error(
                "The diff changed after the dry run that was approved " +
                  `(previewed ${preview.diffHash.slice(0, 12)}, now ${
                    diffHash.slice(0, 12)
                  }). Nothing was granted; preview and approve it again.`,
              );
            }
            if (preview.approvalHash !== approvalHash) {
              throw new Error(
                "This run's include or allowIncomplete differs from the dry " +
                  `run that was approved (previewed include ${
                    preview.include.join(",")
                  }, allowIncomplete ${preview.allowIncomplete}; now include ${
                    scope.include.join(",")
                  }, allowIncomplete ${scope.allowIncomplete}). Nothing was granted.`,
              );
            }
          }
        }

        const auth = makeAuth(context);
        const fetchedAt = new Date(auth.http.nowFn()).toISOString();
        const items: GrantItem[] = [];
        const guard = async (
          kind: GrantItem["kind"],
          entries: { target: string; detail: string }[],
          run: () => Promise<GrantItem[]>,
        ) => {
          try {
            items.push(...await run());
          } catch (err) {
            items.push(...failedItems(kind, entries, err));
          }
        };

        const groupRows = groupEntries(parsedCand, diff.groups.missing);
        const roles = diff.workspaceRoles.missingNotCoveredByGroups;
        const roleRows = uniqueRoles(roles).map((r) =>
          workspaceRoleEntry(parsedCand, r)
        );
        const bindingRows = diff.gcpBindings.missingNotCoveredByGroups;

        // Group membership and IAM members are written by type, so a bare
        // email must be resolved, never assumed to be a user.
        let cand: Candidate | undefined;
        try {
          const facts = await principalFacts(
            context,
            auth,
            g,
            parsedCand,
            fetchedAt,
          );
          cand = { type: facts.type, email: parsedCand.email };
        } catch (err) {
          if (include.includes("groups")) {
            items.push(...failedItems("group", groupRows, err));
          }
          if (include.includes("workspaceRoles")) {
            items.push(...failedItems("workspace-role", roleRows, err));
          }
          if (include.includes("iamBindings")) {
            items.push(...failedItems(
              "iam-binding",
              bindingRows.map((b) => ({
                target: `${b.role} on ${b.resource}`,
                detail:
                  `Grant ${b.role} on ${b.resource} to ${parsedCand.email}`,
              })),
              err,
            ));
          }
        }

        if (cand && include.includes("groups")) {
          const c = cand;
          await guard(
            "group",
            groupRows,
            () => applyGroups(auth, g, c, diff.groups.missing, dryRun),
          );
        }
        if (cand && include.includes("workspaceRoles")) {
          const c = cand;
          await guard(
            "workspace-role",
            roleRows,
            () => applyWorkspaceRoles(auth, g, c, roles, dryRun, fetchedAt),
          );
        }
        if (cand && include.includes("iamBindings")) {
          // Only bindings that joining groups does not restore, and only
          // ones that live on a resource this method can write.
          items.push(...await applyBindings(auth, cand, bindingRows, dryRun));
        }

        const result: z.infer<typeof GrantResultSchema> = {
          reference: ref.email,
          candidate: parsedCand.email,
          generatedAt: fetchedAt,
          dryRun,
          diffName: name,
          diffHash,
          approvalKey: args.approvalKey ?? null,
          items,
          summary: summarize(items),
        };
        const handles = [
          await context.writeResource(
            SPEC.grantResult,
            await pairName(SPEC.grantResult, ref.email, parsedCand.email),
            result,
          ),
        ];
        if (dryRun && previewName && args.approvalKey) {
          handles.push(
            await context.writeResource(
              SPEC.grantPreview,
              previewName,
              {
                reference: ref.email,
                candidate: parsedCand.email,
                approvalKey: args.approvalKey,
                diffHash,
                ...scope,
                approvalHash,
                generatedAt: fetchedAt,
              } satisfies z.infer<typeof GrantPreviewSchema>,
            ),
          );
        }
        const bad = result.summary.denied + result.summary.failed;
        if (bad > 0) {
          throw new Error(
            `${bad} of ${items.length} grants did not apply; ` +
              "see the grant_result data for each error",
          );
        }
        context.logger.info(
          "{mode}: {granted} granted, {present} already present, {would} would grant",
          {
            mode: dryRun ? "dry run" : "applied",
            granted: result.summary.granted,
            present: result.summary.alreadyPresent,
            would: result.summary.wouldGrant,
          },
        );
        return { dataHandles: handles };
      },
    },

    diff_principals: {
      description:
        "Compare two audited principals and write what the candidate lacks, grouped by how to fix it (join a group, get a Workspace role, add an IAM binding)",
      arguments: z.object({
        reference: PrincipalArg.shape.principal.describe(
          "Principal whose access is the target, for example your own account",
        ),
        candidate: PrincipalArg.shape.principal.describe(
          "Principal that should end up with the same access",
        ),
      }),
      execute: async (
        args: { reference: string; candidate: string },
        context: MethodContext,
      ) => {
        const ref = parsePrincipal(args.reference);
        const cand = parsePrincipal(args.candidate);
        if (ref.email === cand.email) {
          throw new Error("reference and candidate are the same principal");
        }
        const load = async (email: string) => {
          return {
            groups: await readDoc(
              context,
              GroupsSchema,
              docName(SPEC.groups, email),
              email,
            ),
            roles: await readDoc(
              context,
              WorkspaceRolesSchema,
              docName(SPEC.workspaceRoles, email),
              email,
            ),
            bindings: await readDoc(
              context,
              GcpBindingsSchema,
              docName(SPEC.gcpBindings, email),
              email,
            ),
            denies: await readDoc(
              context,
              DenyPoliciesSchema,
              docName(SPEC.denyPolicies, email),
              email,
            ),
          };
        };
        const refData = await load(ref.email);
        const candData = await load(cand.email);

        const warnings = [
          ...incompleteSources(ref.email, {
            groups: refData.groups,
            workspace_roles: refData.roles,
            gcp_bindings: refData.bindings,
            deny_policies: refData.denies,
          }),
          ...incompleteSources(cand.email, {
            groups: candData.groups,
            workspace_roles: candData.roles,
            gcp_bindings: candData.bindings,
            deny_policies: candData.denies,
          }),
        ];

        const candGroupEmails = new Set(
          (candData.groups?.groups ?? []).map((x) => x.email),
        );
        const refGroupEmails = new Set(
          (refData.groups?.groups ?? []).map((x) => x.email),
        );
        const missingGroups: Group[] = (refData.groups?.groups ?? []).filter((
          x,
        ) => !candGroupEmails.has(x.email));
        const extraGroups: Group[] = (candData.groups?.groups ?? []).filter((
          x,
        ) => !refGroupEmails.has(x.email));
        const missingGroupEmails = new Set(missingGroups.map((x) => x.email));

        const candRoleKeys = new Set(
          (candData.roles?.roles ?? []).map(roleKey),
        );
        const refRoleKeys = new Set((refData.roles?.roles ?? []).map(roleKey));
        const missingRoles = (refData.roles?.roles ?? []).filter((r) =>
          !candRoleKeys.has(roleKey(r))
        );
        const extraRoles = (candData.roles?.roles ?? []).filter((r) =>
          !refRoleKeys.has(roleKey(r))
        );
        const rolesNotCovered = missingRoles.filter(
          (r) =>
            !(r.assignedToGroup && missingGroupEmails.has(r.assignedToGroup)),
        );

        const toDiffBinding = (
          b: Binding,
        ): z.infer<typeof DiffBindingSchema> => {
          const viaGroups = b.via
            .filter((v) => v.startsWith("group:"))
            .map((v) => v.slice("group:".length));
          const covering = viaGroups.find((email) =>
            missingGroupEmails.has(email)
          );
          return {
            role: b.role,
            resource: b.resource,
            resourceType: b.resourceType,
            condition: b.condition?.expression ?? null,
            conditionTitle: b.condition?.title ?? null,
            via: b.via,
            resolvedBy: covering ? `group:${covering}` : "direct-binding",
          };
        };
        const candBindingKeys = new Set(
          (candData.bindings?.bindings ?? []).map(bindingKey),
        );
        const refBindingKeys = new Set(
          (refData.bindings?.bindings ?? []).map(bindingKey),
        );
        const missingBindings = (refData.bindings?.bindings ?? [])
          .filter((b) => !candBindingKeys.has(bindingKey(b)))
          .map(toDiffBinding);
        const extraBindings = (candData.bindings?.bindings ?? [])
          .filter((b) => !refBindingKeys.has(bindingKey(b)))
          .map(toDiffBinding);
        const bindingsNotCovered = missingBindings.filter((b) =>
          b.resolvedBy === "direct-binding"
        );

        const refDeny = new Set(
          (refData.denies?.policies ?? []).filter((p) => p.appliesToPrincipal)
            .map((p) => p.name),
        );
        const candDeny = new Set(
          (candData.denies?.policies ?? []).filter((p) => p.appliesToPrincipal)
            .map((p) => p.name),
        );

        const remediation: z.infer<typeof RemediationSchema>[] = [];
        // A missing nested group is restored by joining the group it sits in,
        // so only the groups the reference belongs to directly need a step.
        for (const grp of missingGroups.filter((x) => x.depth === 1)) {
          remediation.push({
            action: "add-to-group",
            target: grp.email,
            detail: `Add ${cand.email} to ${grp.email}${
              grp.name ? ` (${grp.name})` : ""
            }; restores access that comes through this group`,
            swampType: "@swamp/gcp/admin/members",
            swampMethod: "create",
          });
        }
        for (const r of rolesNotCovered) {
          remediation.push({
            action: "assign-workspace-role",
            target: r.roleName ?? r.roleId,
            detail: `Assign Workspace role ${r.roleName ?? r.roleId} (${
              r.scopeType ?? "scope unknown"
            }${r.orgUnitId ? ` ${r.orgUnitId}` : ""}) to ${cand.email}`,
            swampType: "@swamp/gcp/admin/roleassignments",
            swampMethod: "create",
          });
        }
        for (const b of bindingsNotCovered) {
          const swampType = swampTypeFor(b.resourceType);
          remediation.push({
            action: swampType ? "add-iam-binding" : "review",
            target: b.resource,
            detail: `Grant ${b.role} on ${b.resource} to ${cand.email}${
              b.condition ? ` with condition ${b.condition}` : ""
            }`,
            swampType,
            swampMethod: swampType ? "add_iam_binding" : null,
          });
        }
        for (const name of refDeny) {
          if (!candDeny.has(name)) {
            remediation.push({
              action: "review",
              target: name,
              detail:
                `Deny policy ${name} applies to ${ref.email} but not to ${cand.email}`,
              swampType: null,
              swampMethod: null,
            });
          }
        }

        const diff: z.infer<typeof AccessDiffSchema> = {
          reference: ref.email,
          candidate: cand.email,
          generatedAt: new Date((context.nowFn ?? Date.now)()).toISOString(),
          complete: warnings.length === 0,
          warnings,
          groups: { missing: missingGroups, extra: extraGroups },
          workspaceRoles: {
            missing: missingRoles,
            missingNotCoveredByGroups: rolesNotCovered,
            extra: extraRoles,
          },
          gcpBindings: {
            missing: missingBindings,
            missingNotCoveredByGroups: bindingsNotCovered,
            extra: extraBindings,
          },
          denyPolicies: {
            referenceOnly: [...refDeny].filter((n) => !candDeny.has(n)).sort(),
            candidateOnly: [...candDeny].filter((n) => !refDeny.has(n)).sort(),
          },
          remediation,
        };
        const handle = await context.writeResource(
          SPEC.accessDiff,
          await pairName(SPEC.accessDiff, ref.email, cand.email),
          diff,
        );
        context.logger.info(
          "{candidate} lacks {groups} groups, {roles} Workspace roles and {bindings} IAM bindings that {reference} has ({complete})",
          {
            candidate: cand.email,
            reference: ref.email,
            groups: missingGroups.length,
            roles: missingRoles.length,
            bindings: missingBindings.length,
            complete: diff.complete ? "complete" : "incomplete: see warnings",
          },
        );
        return { dataHandles: [handle] };
      },
    },
  },
};

/** Pure helpers exposed so the tests can exercise them directly. */
export const _internal = {
  parsePrincipal,
  instanceName,
  makeRateLimiter,
  resourceTypeOf,
  attachmentPointOf,
  principalIdentifiers,
  workspaceScopes,
  docName,
  pairName,
  redactQuery,
  contentHash,
  defaultCommand,
};
