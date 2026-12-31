/**
 * Claude Enterprise Compliance API model for swamp.
 *
 * Observes the compliance surface: activity feed (6-year audit trail),
 * organization directory (users, roles, groups with SCIM source),
 * effective settings, and the Security Center posture (each control's
 * current value against Anthropic's recommended value). Requires a Compliance Access Key
 * created by the primary owner in claude.ai org settings.
 *
 * @module
 */
// SPDX-License-Identifier: Apache-2.0
// deno-lint-ignore-file no-explicit-any

import { z } from "npm:zod@4.6.7";
import { crypto as stdCrypto } from "jsr:@std/crypto@1.0.5";

const EXTENSION_NAME = "@webframp/anthropic/compliance";

// =============================================================================
// Schemas
// =============================================================================

const GlobalArgsSchema = z.object({
  complianceKey: z.string().min(1).meta({ sensitive: true }).describe(
    'Compliance Access Key from claude.ai org settings. Supply it as ${{ vault.get("anthropic", "COMPLIANCE_KEY") }}; never pass the literal key',
  ),
  orgId: z.string().optional().describe(
    "Organization ID to scope queries. Omit to auto-discover from /v1/compliance/organizations.",
  ),
});

type GlobalArgs = z.infer<typeof GlobalArgsSchema>;

// --- Activity Feed ---

const ActivityActorSchema = z.object({
  type: z.string().describe("Actor type (e.g. user, api_key, system)"),
  id: z.string().nullable().optional().describe("Actor's unique identifier"),
  email: z.string().nullable().optional().describe(
    "Actor's email address, if known",
  ),
  name: z.string().nullable().optional().describe(
    "Actor's display name, if known",
  ),
  user_id: z.string().nullable().optional().describe(
    "User ID for user_actor activities (matches the directory user ID)",
  ),
  email_address: z.string().nullable().optional().describe(
    "Actor's email address for user_actor activities",
  ),
});

const ActivitySchema = z.object({
  id: z.string().describe("Unique activity identifier"),
  type: z.string().describe(
    "Activity type (e.g. claude_chat_created, github_integration_updated)",
  ),
  created_at: z.string().describe("ISO 8601 timestamp the activity occurred"),
  actor: ActivityActorSchema.describe("Who or what performed the activity"),
  organization_id: z.string().nullable().describe(
    "Organization the activity belongs to",
  ),
  details: z.record(z.string(), z.unknown()).nullable().optional().describe(
    "Activity-type-specific detail payload",
  ),
});

const ActivityFeedSchema = z.object({
  activities: z.array(ActivitySchema).describe(
    "Activities returned for this page",
  ),
  count: z.number().describe("Number of activities in this page"),
  has_more: z.boolean().describe(
    "Whether more activities exist beyond this page",
  ),
  oldest_id: z.string().nullable().describe(
    "ID of the oldest activity in this page, or null if empty",
  ),
  newest_id: z.string().nullable().describe(
    "ID of the newest activity in this page, or null if empty",
  ),
  next_cursor: z.string().nullable().optional().describe(
    "Pass as after_id to continue to older activities; null when exhausted",
  ),
  pages: z.number().optional().describe("Number of API pages fetched"),
  stalled: z.boolean().optional().describe(
    "True when the API reported more data but returned no cursor that advances; has_more is then true and next_cursor null",
  ),
  filters: z.record(z.string(), z.unknown()).optional().describe(
    "Filters that produced this feed; next_cursor is only valid for the same filters",
  ),
  fetchedAt: z.string().describe(
    "ISO 8601 timestamp when the feed was fetched",
  ),
  durationMs: z.number().optional().describe(
    "Method execution duration in milliseconds",
  ),
  collectedBy: z.string().optional().describe(
    "Extension that collected this data",
  ),
});

// --- Directory ---

const OrgSchema = z.object({
  id: z.string().describe("Organization unique identifier"),
  name: z.string().describe("Organization display name"),
  type: z.string().nullable().describe(
    "Organization type, if provided by the API",
  ),
});

const OrgListSchema = z.object({
  organizations: z.array(OrgSchema).describe(
    "Organizations visible to the compliance key",
  ),
  count: z.number().describe("Number of organizations returned"),
  fetchedAt: z.string().describe(
    "ISO 8601 timestamp when organizations were fetched",
  ),
  durationMs: z.number().optional().describe(
    "Method execution duration in milliseconds",
  ),
  collectedBy: z.string().optional().describe(
    "Extension that collected this data",
  ),
});

const DirectoryUserSchema = z.object({
  id: z.string().describe("User's unique identifier"),
  email: z.string().describe("User's email address"),
  name: z.string().nullable().describe("User's display name, if known"),
  role: z.string().describe("User's organization role"),
  created_at: z.string().nullable().describe(
    "ISO 8601 timestamp the user was created, if known",
  ),
});

const DirectoryUserListSchema = z.object({
  orgId: z.string().describe("Organization these users belong to"),
  users: z.array(DirectoryUserSchema).describe(
    "Directory users for the organization",
  ),
  count: z.number().describe("Number of users returned"),
  has_more: z.boolean().describe("Whether more users exist beyond this page"),
  fetchedAt: z.string().describe("ISO 8601 timestamp when users were fetched"),
  durationMs: z.number().optional().describe(
    "Method execution duration in milliseconds",
  ),
  collectedBy: z.string().optional().describe(
    "Extension that collected this data",
  ),
});

const RoleSchema = z.object({
  id: z.string().describe("Role's unique identifier"),
  name: z.string().describe("Role display name"),
  description: z.string().nullable().describe("Role description, if provided"),
});

const RoleListSchema = z.object({
  orgId: z.string().describe("Organization these roles belong to"),
  roles: z.array(RoleSchema).describe("Roles defined for the organization"),
  count: z.number().describe("Number of roles returned"),
  has_more: z.boolean().describe("Whether more roles exist beyond this page"),
  fetchedAt: z.string().describe("ISO 8601 timestamp when roles were fetched"),
  durationMs: z.number().optional().describe(
    "Method execution duration in milliseconds",
  ),
  collectedBy: z.string().optional().describe(
    "Extension that collected this data",
  ),
});

const GroupMemberSchema = z.object({
  id: z.string().describe("Member's unique identifier"),
  email: z.string().describe("Member's email address"),
  name: z.string().nullable().describe("Member's display name, if known"),
  source_type: z.string().describe(
    "How the member was added (e.g. direct, scim)",
  ),
});

const GroupSchema = z.object({
  id: z.string().describe("Group's unique identifier"),
  name: z.string().describe("Group display name"),
  description: z.string().nullable().describe("Group description, if provided"),
  member_count: z.number().nullable().describe(
    "Number of members in the group, if known",
  ),
});

const GroupListSchema = z.object({
  orgId: z.string().describe("Organization these groups belong to"),
  groups: z.array(GroupSchema).describe("Groups defined for the organization"),
  count: z.number().describe("Number of groups returned"),
  has_more: z.boolean().describe("Whether more groups exist beyond this page"),
  fetchedAt: z.string().describe("ISO 8601 timestamp when groups were fetched"),
  durationMs: z.number().optional().describe(
    "Method execution duration in milliseconds",
  ),
  collectedBy: z.string().optional().describe(
    "Extension that collected this data",
  ),
});

const GroupDetailSchema = z.object({
  orgId: z.string().describe("Organization the group belongs to"),
  groupId: z.string().describe("Group's unique identifier"),
  groupName: z.string().describe("Group display name"),
  members: z.array(GroupMemberSchema).describe(
    "Group members with SCIM source attribution",
  ),
  count: z.number().describe("Number of members returned"),
  has_more: z.boolean().optional().describe(
    "Whether more members exist beyond those returned (page cap reached)",
  ),
  fetchedAt: z.string().describe(
    "ISO 8601 timestamp when membership was fetched",
  ),
  durationMs: z.number().optional().describe(
    "Method execution duration in milliseconds",
  ),
  collectedBy: z.string().optional().describe(
    "Extension that collected this data",
  ),
});

// --- Effective Settings ---

const EffectiveSettingSchema = z.object({
  name: z.string().describe("Setting name/key"),
  value: z.unknown().describe("Setting's effective value"),
});

const EffectiveSettingsSchema = z.object({
  orgId: z.string().describe("Organization these settings belong to"),
  settings: z.array(EffectiveSettingSchema).describe(
    "Effective runtime settings (retention, redaction, IP allowlist, SSO mode, etc.)",
  ),
  count: z.number().describe("Number of settings returned"),
  fetchedAt: z.string().describe(
    "ISO 8601 timestamp when settings were fetched",
  ),
  durationMs: z.number().optional().describe(
    "Method execution duration in milliseconds",
  ),
  collectedBy: z.string().optional().describe(
    "Extension that collected this data",
  ),
});

// --- Security Posture ---

// Enum-like fields stay plain strings: the API documents that new `status`,
// `rating`, `section`, and attestation `state` values can be added.
const PostureAttestationSchema = z.object({
  state: z.string().nullable().describe(
    "in_force, review_due, setting_changed, check_passing, or null (in force, manual controls); read unknown values as not in effect",
  ),
  attested_at: z.string().nullable().describe(
    "RFC 3339 UTC time the attestation was made",
  ),
  attested_by: z.object({
    type: z.string().nullable(),
    user_id: z.string(),
  }).nullable().describe(
    "Who attested; null when the key lacks the user-data scope or the account is deleted",
  ),
});

const PostureControlSchema = z.object({
  id: z.string().describe("Stable control ID, the same across organizations"),
  display_name: z.string().describe("English display name; wording can change"),
  section: z.string().describe(
    "Security Center section, e.g. identity_access, data_privacy, capabilities",
  ),
  setting_name: z.string().nullable().describe(
    "Effective setting the control reads; null for manual controls",
  ),
  status: z.string().describe(
    "Reason for the result, e.g. passed, failed, review, failed_check_accepted_risk, not_attested",
  ),
  rating: z.string().describe(
    "Result: passed, failed, not_attested, or descriptive; read unknown values as not passed",
  ),
  current_value: z.string().nullable().describe(
    "English display text of the current value; null on manual controls or when unread",
  ),
  desired_state: z.string().nullable().describe(
    "Anthropic's recommended value as English display text; null when there is none",
  ),
  attestation: PostureAttestationSchema.nullable().describe(
    "Attestation shown for the control; null does not prove nobody attested",
  ),
});

const SecurityPostureSchema = z.object({
  orgId: z.string().describe("Organization UUID the posture was evaluated for"),
  evaluatedAt: z.string().nullable().describe(
    "Time the API evaluated every control",
  ),
  commentsStatus: z.string().nullable().describe(
    "Whether attestation comments could be read (the endpoint never returns comment text)",
  ),
  controls: z.array(PostureControlSchema).describe(
    "Every Security Center control with current and recommended values",
  ),
  count: z.number().describe("Number of controls returned"),
  fetchedAt: z.string().describe("ISO 8601 timestamp when posture was fetched"),
  durationMs: z.number().optional().describe(
    "Method execution duration in milliseconds",
  ),
  collectedBy: z.string().optional().describe(
    "Extension that collected this data",
  ),
});

// --- Artifacts ---

const ArtifactVersionSchema = z.object({
  id: z.string().describe("Opaque version identifier"),
  created_at: z.string().nullable().describe(
    "ISO 8601 timestamp the version was created",
  ),
  name: z.string().nullable().describe("Artifact name at this version"),
});

const ArtifactSchema = z.object({
  id: z.string().describe("Artifact ID (cart_...)"),
  name: z.string().describe("Artifact name (its title)"),
  artifact_type: z.string().nullable().describe(
    "Artifact type, e.g. html, design, doc, sheet",
  ),
  owner_user_id: z.string().nullable().describe(
    "Owning user ID; null for artifacts published by an agent session",
  ),
  owner_email: z.string().nullable().describe("Owning user's email, if known"),
  read_mode: z.string().nullable().describe(
    "Who can read it: owner (private), users (a named set), org, or public; read unknown values as not shared",
  ),
  shared: z.boolean().describe(
    "True when read_mode is users, org, or public",
  ),
  organization_uuid: z.string().nullable().describe(
    "Organization the artifact belongs to",
  ),
  published_version_id: z.string().nullable().describe(
    "Version currently published; null for Claude Docs and Sheets",
  ),
  updated_at: z.string().nullable().describe(
    "Last update; null for artifacts older than the field. Sharing changes do not move it",
  ),
  versions: z.array(ArtifactVersionSchema).describe(
    "Recent versions (about 20 at most); empty for Docs and Sheets",
  ),
});

const ArtifactListSchema = z.object({
  artifacts: z.array(ArtifactSchema).describe("Artifacts matching the filters"),
  count: z.number().describe("Number of artifacts returned"),
  shared_count: z.number().describe(
    "Artifacts readable by anyone but the owner",
  ),
  has_more: z.boolean().describe(
    "True when the page cap stopped the listing before the API ran out",
  ),
  pages: z.number().describe("Number of API pages fetched"),
  filters: z.object({
    user_ids: z.array(z.string()),
    updated_since: z.string().nullable(),
    updated_until: z.string().nullable(),
  }).describe("Filters that produced this list"),
  fetchedAt: z.string().describe(
    "ISO 8601 timestamp when the list was fetched",
  ),
  durationMs: z.number().optional().describe(
    "Method execution duration in milliseconds",
  ),
  collectedBy: z.string().optional().describe(
    "Extension that collected this data",
  ),
});

const ChatArtifactVersionSchema = z.object({
  version_id: z.string().describe(
    "Chat artifact version ID (claude_artifact_version_...); pass to download_artifacts",
  ),
  message_id: z.string().describe("Chat message that produced this version"),
  created_at: z.string().nullable().describe("When that message was created"),
  title: z.string().nullable().describe("Artifact title at this version"),
});

const ChatArtifactSchema = z.object({
  id: z.string().describe("Chat artifact ID (claude_artifact_...)"),
  title: z.string().nullable().describe("Title at the latest version"),
  artifact_type: z.string().nullable().describe(
    "MIME-like type, e.g. text/html, application/vnd.ant.react, text/markdown",
  ),
  chat_id: z.string().describe("Chat the artifact was generated in"),
  chat_name: z.string().describe("Chat name; empty when the chat is deleted"),
  chat_deleted_at: z.string().nullable().describe(
    "When the chat was deleted, if it was",
  ),
  owner_user_id: z.string().nullable().describe("Chat owner's user ID"),
  latest_version_id: z.string().describe("Newest version ID seen"),
  first_seen_at: z.string().nullable().describe(
    "Creation time of the first version",
  ),
  last_seen_at: z.string().nullable().describe(
    "Creation time of the newest version",
  ),
  versions: z.array(ChatArtifactVersionSchema).describe(
    "Every version seen, oldest first",
  ),
});

const ChatArtifactListSchema = z.object({
  artifacts: z.array(ChatArtifactSchema).describe(
    "Artifacts generated in the users' chats, newest first",
  ),
  count: z.number().describe("Number of distinct chat artifacts"),
  chats_scanned: z.number().describe("Chats whose messages were read"),
  chats_with_artifacts: z.number().describe(
    "Chats that produced at least one artifact",
  ),
  chats_failed: z.array(z.object({
    chat_id: z.string(),
    error: z.string(),
  })).describe(
    "Chats whose messages could not be read; their artifacts are missing and has_more is true",
  ),
  has_more: z.boolean().describe(
    "True when a page cap, a stuck cursor, or an unreadable chat left the listing incomplete",
  ),
  filters: z.object({
    user_ids: z.array(z.string()),
    created_since: z.string().nullable(),
  }).describe("Filters that produced this list"),
  fetchedAt: z.string().describe(
    "ISO 8601 timestamp when the list was fetched",
  ),
  durationMs: z.number().optional().describe(
    "Method execution duration in milliseconds",
  ),
  collectedBy: z.string().optional().describe(
    "Extension that collected this data",
  ),
});

const ArtifactDownloadSchema = z.object({
  artifact_id: z.string().describe("Artifact ID requested"),
  version_id: z.string().nullable().describe(
    "Version requested; null means the current content",
  ),
  status: z.enum(["downloaded", "failed"]).describe(
    "Outcome for this artifact",
  ),
  data_name: z.string().nullable().describe(
    "Data name of the stored file; read its path with data.latest(<model>, <data_name>).path",
  ),
  filename: z.string().nullable().describe(
    "File name the API suggested in Content-Disposition",
  ),
  content_type: z.string().nullable().describe("Content-Type of the download"),
  size_bytes: z.number().nullable().describe("Bytes received"),
  md5: z.string().nullable().describe(
    "MD5 (lowercase hex) of the stored content, after any Content-Encoding was decoded",
  ),
  md5_verified: z.boolean().nullable().describe(
    "True when the bytes match the server's Content-MD5; null when the server sent none",
  ),
  error: z.string().nullable().describe("Why the download failed"),
});

const ArtifactDownloadListSchema = z.object({
  downloads: z.array(ArtifactDownloadSchema).describe("One entry per artifact"),
  downloaded: z.number().describe("Artifacts stored"),
  failed: z.number().describe("Artifacts that could not be stored"),
  format: z.string().describe("Download format requested: zip or raw"),
  fetchedAt: z.string().describe("ISO 8601 timestamp when downloads finished"),
  durationMs: z.number().optional().describe(
    "Method execution duration in milliseconds",
  ),
  collectedBy: z.string().optional().describe(
    "Extension that collected this data",
  ),
});

// =============================================================================
// API Client
// =============================================================================

const BASE = "https://api.anthropic.com";
const API_VERSION = "2023-06-01";
// The security posture endpoint requires this newer version header.
const POSTURE_API_VERSION = "2026-10-21";
// Transient statuses the API documents as retryable after `retry-after`.
const RETRYABLE_STATUSES = new Set([429, 503, 504]);
const MAX_RETRIES = 3;
const MAX_RETRY_DELAY_MS = 60_000;

/** Delay before a retry: the server's `retry-after` seconds, else backoff. */
function retryDelayMs(resp: Response, attempt: number): number {
  const header = resp.headers.get("retry-after");
  const value = header?.trim() ?? "";
  if (/^\d+(\.\d+)?$/.test(value)) {
    return Math.min(Number(value) * 1000, MAX_RETRY_DELAY_MS);
  }
  // Only a non-numeric value can be an HTTP-date; a malformed number such as
  // "-1" falls through to backoff instead of parsing as a past date.
  if (value !== "" && !/^[-+.\d]/.test(value)) {
    const at = Date.parse(value);
    if (!Number.isNaN(at)) {
      return Math.min(Math.max(at - Date.now(), 0), MAX_RETRY_DELAY_MS);
    }
  }
  return Math.min(1000 * 2 ** attempt, MAX_RETRY_DELAY_MS);
}

/** Make an authenticated JSON request to the Compliance API. */
async function complianceRequest(
  key: string,
  path: string,
  params?: Record<string, string | string[]>,
  apiVersion: string = API_VERSION,
): Promise<any> {
  const resp = await complianceFetch(key, path, params, apiVersion);
  return resp.json();
}

/**
 * Make an authenticated request and return the successful Response unread,
 * retrying documented transient statuses. Throws on any other non-2xx.
 */
async function complianceFetch(
  key: string,
  path: string,
  params?: Record<string, string | string[]>,
  apiVersion: string = API_VERSION,
  extraHeaders: Record<string, string> = {},
): Promise<Response> {
  const url = new URL(`${BASE}${path}`);
  if (params) {
    for (const [k, v] of Object.entries(params)) {
      // Array values repeat the key (k=a&k=b), the form the API expects for
      // bracketed list filters such as `activity_types[]`.
      if (Array.isArray(v)) {
        for (const item of v) {
          if (item !== "") url.searchParams.append(k, item);
        }
      } else if (v !== undefined && v !== "") {
        url.searchParams.set(k, v);
      }
    }
  }
  for (let attempt = 0;; attempt++) {
    const resp = await fetch(url.toString(), {
      method: "GET",
      headers: {
        "x-api-key": key,
        "anthropic-version": apiVersion,
        "Content-Type": "application/json",
        ...extraHeaders,
      },
    });
    if (resp.ok) return resp;
    const body = await resp.text();
    if (RETRYABLE_STATUSES.has(resp.status)) {
      if (attempt < MAX_RETRIES) {
        await new Promise((r) => setTimeout(r, retryDelayMs(resp, attempt)));
        continue;
      }
      throw new Error(
        `Compliance API ${path}: ${resp.status} ${body} (transient; gave up after ${MAX_RETRIES} retries)`,
      );
    }
    throw new Error(`Compliance API ${path}: ${resp.status} ${body}`);
  }
}

/** A nullable display string: null stays null, scalars become strings. */
function strOrNull(v: unknown): string | null {
  if (v === null || v === undefined) return null;
  return typeof v === "string" ? v : JSON.stringify(v);
}

/**
 * Map one raw posture control to the stored shape. The API documents every
 * field as always present, so a control without an `id` or `rating` means the
 * contract changed: throw rather than store a blank that reads as a result.
 */
function mapPostureControl(c: any, index: number) {
  if (
    !c || typeof c !== "object" || typeof c.id !== "string" || c.id === "" ||
    typeof c.rating !== "string" || c.rating === ""
  ) {
    throw new Error(
      `Security posture control at index ${index} has no id or rating; the response shape changed`,
    );
  }
  const a = c.attestation;
  const by = a?.attested_by;
  return {
    id: c.id,
    display_name: String(c.display_name ?? ""),
    section: String(c.section ?? ""),
    setting_name: strOrNull(c.setting_name),
    status: String(c.status ?? ""),
    rating: c.rating,
    current_value: strOrNull(c.current_value),
    desired_state: strOrNull(c.desired_state),
    attestation: a && typeof a === "object"
      ? {
        state: strOrNull(a.state),
        attested_at: strOrNull(a.attested_at),
        attested_by: by && typeof by === "object" && by.user_id
          ? { type: strOrNull(by.type), user_id: String(by.user_id) }
          : null,
      }
      : null,
  };
}

/** Resolve the org ID — use provided or discover from /organizations. */
async function resolveOrgId(
  key: string,
  globalArgs: GlobalArgs,
): Promise<string> {
  if (globalArgs.orgId) return globalArgs.orgId;
  const data = await complianceRequest(key, "/v1/compliance/organizations");
  const orgs = data.data ?? data.organizations ?? data;
  if (Array.isArray(orgs) && orgs.length > 0) {
    const id = orgs[0].uuid ?? orgs[0].id;
    if (id) return id;
  }
  throw new Error(
    "Could not discover org ID from /v1/compliance/organizations. Set orgId in globalArguments.",
  );
}

/**
 * Paginate a directory list endpoint (users, roles, groups, group members),
 * collecting all pages. These endpoints page with an opaque `next_page` token
 * passed back unchanged as `page`; they reject the activity feed's `after_id`.
 *
 * `hasMore` is true whenever data may remain unread: the page cap was hit,
 * the API said `has_more` without giving a usable `next_page`, or the token
 * stopped advancing.
 */
async function paginateAll(
  key: string,
  path: string,
  params: Record<string, string>,
  dataKey: string,
  limit = 1000,
): Promise<{ items: any[]; hasMore: boolean }> {
  const items: any[] = [];
  const seen = new Set<string>();
  let pageToken: string | undefined;
  let hasMore = false;
  const maxPages = 20;

  for (let page = 0; page < maxPages; page++) {
    const p: Record<string, string> = { ...params, limit: String(limit) };
    if (pageToken) p.page = pageToken;
    const data = await complianceRequest(key, path, p);
    items.push(...(data[dataKey] ?? data.data ?? []));
    const next = typeof data.next_page === "string" && data.next_page !== ""
      ? data.next_page
      : undefined;
    // Trust an explicit has_more; otherwise a next_page token means more.
    const more = data.has_more ?? next !== undefined;
    if (!more) {
      hasMore = false;
      break;
    }
    if (next === undefined || seen.has(next)) {
      // More data is claimed but we cannot advance: report it, don't loop.
      hasMore = true;
      break;
    }
    seen.add(next);
    pageToken = next;
    hasMore = true; // stays true if the page cap ends the loop
  }
  return { items, hasMore };
}

/** Parse an optional positive-integer argument, clamped to `max`. */
function positiveInt(
  name: string,
  value: string | undefined,
  def: number,
  max: number,
): number {
  if (value === undefined || value.trim() === "") return def;
  if (!/^\d+$/.test(value.trim()) || parseInt(value, 10) < 1) {
    throw new Error(`${name} (${value}) must be a positive integer`);
  }
  return Math.min(parseInt(value, 10), max);
}

/**
 * Validate and normalize an ISO-8601 timestamp argument to UTC. A date-only
 * value means 00:00:00Z of that day. A value with a time part must carry `Z`
 * or a UTC offset: without one the result would depend on the host's timezone.
 * Impossible calendar dates (2026-02-31) are rejected rather than rolled over.
 */
function isoTimestamp(name: string, value: string): string {
  const v = value.trim();
  const m =
    /^(\d{4}-\d{2}-\d{2})(?:[Tt ]((?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?)(Z|z|[+-]\d{2}:?\d{2})?)?$/
      .exec(v);
  if (!m) {
    throw new Error(`${name} (${value}) is not a valid ISO-8601 timestamp`);
  }
  if (m[2] !== undefined && m[3] === undefined) {
    throw new Error(
      `${name} (${value}) has a time but no timezone; add Z or an offset such as +00:00`,
    );
  }
  const [y, mo, d] = m[1].split("-").map(Number);
  // The feed is a recent audit trail, and years outside this range either
  // misparse (Date.UTC maps 0-99 to 19xx) or serialize as extended years.
  if (y < 1970 || y > 9998) {
    throw new Error(`${name} (${value}) year must be between 1970 and 9998`);
  }
  const day = new Date(Date.UTC(y, mo - 1, d));
  if (
    day.getUTCFullYear() !== y || day.getUTCMonth() !== mo - 1 ||
    day.getUTCDate() !== d
  ) {
    throw new Error(`${name} (${value}) is not a real calendar date`);
  }
  const parsed = new Date(
    m[2] === undefined ? `${m[1]}T00:00:00Z` : v.replace(" ", "T"),
  );
  if (Number.isNaN(parsed.getTime())) {
    throw new Error(`${name} (${value}) is not a valid ISO-8601 timestamp`);
  }
  return parsed.toISOString();
}

/** Split a comma-separated argument into trimmed, non-empty, unique items. */
function splitUnique(v?: string): string[] {
  return [
    ...new Set(
      (v ?? "").split(",").map((t) => t.trim()).filter((t) => t !== ""),
    ),
  ];
}

const SHARED_READ_MODES = new Set(["users", "org", "public"]);

/** Map one raw code-artifact list entry to the stored shape. */
function mapArtifact(a: any, index: number) {
  if (!a || typeof a !== "object" || typeof a.id !== "string" || a.id === "") {
    throw new Error(
      `Artifact at index ${index} has no id; the response shape changed`,
    );
  }
  const readMode = strOrNull(a.read_mode);
  const user = a.user && typeof a.user === "object" ? a.user : null;
  return {
    id: a.id,
    name: String(a.name ?? a.title ?? ""),
    artifact_type: strOrNull(a.artifact_type),
    owner_user_id: strOrNull(a.owner_user_id ?? user?.id),
    owner_email: strOrNull(user?.email_address ?? user?.email),
    read_mode: readMode,
    shared: readMode !== null && SHARED_READ_MODES.has(readMode),
    organization_uuid: strOrNull(a.organization_uuid),
    published_version_id: strOrNull(a.published_version_id),
    updated_at: strOrNull(a.updated_at),
    versions: Array.isArray(a.versions)
      ? a.versions
        .filter((v: any) =>
          v && typeof v === "object" && typeof v.id === "string" && v.id !== ""
        )
        .map((v: any) => ({
          id: v.id,
          created_at: strOrNull(v.created_at),
          name: strOrNull(v.name),
        }))
      : [],
  };
}

const USER_ID_RE = /^user_[A-Za-z0-9]+$/;

/**
 * Resolve a list of user IDs or email addresses to directory user IDs. Emails
 * are matched case-insensitively against the directory; an email that matches
 * no user, or a value that is neither form, throws rather than silently
 * widening or emptying the filter.
 */
async function resolveUserIds(
  key: string,
  globalArgs: GlobalArgs,
  values: string[],
): Promise<string[]> {
  const ids: string[] = [];
  const emails: string[] = [];
  for (const v of values) {
    if (USER_ID_RE.test(v)) ids.push(v);
    else if (v.includes("@")) emails.push(v.toLowerCase());
    else {
      throw new Error(
        `users entry (${v}) is neither a user_... ID nor an email address`,
      );
    }
  }
  if (emails.length > 0) {
    const orgId = await resolveOrgId(key, globalArgs);
    const { items, hasMore } = await paginateAll(
      key,
      `/v1/compliance/organizations/${orgId}/users`,
      {},
      "data",
    );
    const byEmail = new Map<string, string>();
    for (const u of items) {
      if (typeof u?.email === "string" && typeof u?.id === "string") {
        byEmail.set(u.email.toLowerCase(), u.id);
      }
    }
    for (const e of emails) {
      const id = byEmail.get(e);
      if (!id) {
        throw new Error(
          `No directory user has email ${e}${
            hasMore ? " (the directory listing was cut off)" : ""
          }. A user who has left the organization is no longer in the directory: pass their user_... ID instead, found as actor.user_id in collect_activities`,
        );
      }
      ids.push(id);
    }
  }
  return [...new Set(ids)];
}

/**
 * Undo a Content-Encoding the server applied even though identity was asked
 * for. gzip and deflate decode in place; any other coding throws rather than
 * storing bytes that are not the artifact.
 */
async function decodeBody(
  bytes: Uint8Array<ArrayBuffer>,
  header: string | null,
): Promise<Uint8Array<ArrayBuffer>> {
  const codings = (header ?? "").split(",").map((c) => c.trim().toLowerCase())
    .filter((c) => c !== "" && c !== "identity");
  let out = bytes;
  // Codings are listed in the order applied; undo them last-first.
  for (const coding of codings.reverse()) {
    const format = coding === "gzip" || coding === "x-gzip"
      ? "gzip"
      : coding === "deflate"
      ? "deflate"
      : null;
    if (format === null) {
      throw new Error(`unsupported Content-Encoding ${coding}`);
    }
    out = new Uint8Array(
      await new Response(
        new Blob([out]).stream().pipeThrough(new DecompressionStream(format)),
      ).arrayBuffer(),
    );
  }
  return out;
}

/** MD5 of bytes as lowercase hex. */
async function md5Hex(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const digest = await stdCrypto.subtle.digest("MD5", bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/**
 * Compare a Content-MD5 header with a hex digest. RFC 1864 sends base64; accept
 * hex too. Returns null when there is no header to compare.
 */
function contentMd5Matches(
  header: string | null,
  hex: string,
): boolean | null {
  const h = header?.trim() ?? "";
  if (h === "") return null;
  if (/^[0-9a-fA-F]{32}$/.test(h)) return h.toLowerCase() === hex;
  try {
    const raw = atob(h);
    const asHex = [...raw].map((c) =>
      c.charCodeAt(0).toString(16).padStart(2, "0")
    ).join("");
    return asHex === hex;
  } catch {
    return false;
  }
}

/** File name from a Content-Disposition header, or null. */
function dispositionFilename(header: string | null): string | null {
  if (!header) return null;
  const star = /filename\*\s*=\s*(?:UTF-8|utf-8)''([^;]+)/.exec(header);
  if (star) {
    try {
      return decodeURIComponent(star[1].trim());
    } catch {
      // fall through to the plain form
    }
  }
  const plain = /filename\s*=\s*"([^"]*)"|filename\s*=\s*([^;]+)/.exec(header);
  const name = plain?.[1] ?? plain?.[2]?.trim();
  return name ? name : null;
}

/**
 * Data instance name for a listing: keyed on the users and, when a time filter
 * narrows it, on the filter too, so a filtered run never replaces the full
 * inventory under the same name.
 */
async function listingInstance(
  prefix: string,
  userIds: string[],
  timeFilters: (string | undefined)[],
): Promise<string> {
  const short = async (v: string) =>
    (await md5Hex(new TextEncoder().encode(v))).slice(0, 12);
  const who = userIds.length === 0
    ? "all"
    : userIds.length === 1
    ? userIds[0]
    : await short([...userIds].sort().join(","));
  const narrowed = timeFilters.some((f) => f !== undefined);
  return narrowed
    ? `${prefix}-${who}-filtered-${await short(
      timeFilters.map((f) => f ?? "").join("|"),
    )}`
    : `${prefix}-${who}`;
}

const ARTIFACT_ID_RE = /^cart_[A-Za-z0-9]+$/;
const CHAT_ARTIFACT_VERSION_RE = /^claude_artifact_version_[A-Za-z0-9]+$/;

// =============================================================================
// Context Type
// =============================================================================

type ModelContext = {
  globalArgs: GlobalArgs;
  writeResource: (
    spec: string,
    instance: string,
    data: unknown,
  ) => Promise<{ name: string }>;
  createFileWriter: (
    spec: string,
    instance: string,
    overrides?: { contentType?: string },
  ) => { writeAll: (content: Uint8Array) => Promise<{ name: string }> };
  logger: { info: (msg: string, props: Record<string, unknown>) => void };
};

// =============================================================================
// Model Definition
// =============================================================================

/** Claude Enterprise Compliance API — activity feed, directory, effective settings, and security posture observation. */
export const model = {
  type: "@webframp/anthropic/compliance",
  version: "2026.12.31.1",
  globalArguments: GlobalArgsSchema,
  upgrades: [
    {
      toVersion: "2026.07.18.1",
      description: "No schema changes",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.07.30.1",
      description: "Groups endpoint moved to top-level path; no schema changes",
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
      toVersion: "2026.08.26.3",
      description:
        "No schema changes — restored inline npm:zod specifier for registry scoring; retained strict mode",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.08.28.1",
      description:
        "No schema changes — normalized license to Apache-2.0 and corrected copyright holder to Sean Escriva",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.09.15.1",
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
      toVersion: "2026.10.06.1",
      description:
        "Fixed collect_activities activity_types filter; no schema changes",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.10.07.1",
      description:
        "Fixed directory pagination (page/next_page) and user field mapping; collect_activities gains actor_ids/until/after_id/max_pages; additive schema fields only",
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
        "No schema changes — complianceKey description drops the token-shaped prefix and directs the key through vault.get",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.11.03.1",
      description: "No schema changes — dependency/license maintenance bump",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.12.17.1",
      description:
        "Added securityPosture resource and sync_security_posture method; requests retry 429/503/504; existing schemas unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.12.17.2",
      description:
        "Config snapshot report includes security posture; no schema changes",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.12.31.1",
      description:
        "Added artifacts, chatArtifacts, and artifactDownloads resources, the artifactContent file, and list_artifacts / list_chat_artifacts / download_artifacts methods; existing schemas unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
  ],
  reports: ["@webframp/compliance-config-snapshot"],

  resources: {
    activities: {
      description: "Compliance activity feed (audit trail, 6-year retention)",
      schema: ActivityFeedSchema,
      lifetime: "1h" as const,
      garbageCollection: 10,
    },
    organizations: {
      description: "Organizations visible to the compliance key",
      schema: OrgListSchema,
      lifetime: "24h" as const,
      garbageCollection: 5,
    },
    users: {
      description: "Directory users for an organization",
      schema: DirectoryUserListSchema,
      lifetime: "1h" as const,
      garbageCollection: 10,
    },
    roles: {
      description: "Roles defined for an organization",
      schema: RoleListSchema,
      lifetime: "24h" as const,
      garbageCollection: 5,
    },
    groups: {
      description: "Groups defined for an organization",
      schema: GroupListSchema,
      lifetime: "24h" as const,
      garbageCollection: 5,
    },
    groupMembers: {
      description: "Members of a specific group with SCIM source attribution",
      schema: GroupDetailSchema,
      lifetime: "1h" as const,
      garbageCollection: 10,
    },
    effectiveSettings: {
      description:
        "Effective runtime settings (retention, redaction, IP allowlist, SSO mode)",
      schema: EffectiveSettingsSchema,
      lifetime: "1h" as const,
      garbageCollection: 5,
    },
    securityPosture: {
      description:
        "Security Center posture: each control's current value, Anthropic's recommended value, rating, and attestation",
      schema: SecurityPostureSchema,
      lifetime: "1h" as const,
      garbageCollection: 5,
    },
    artifacts: {
      description:
        "Artifacts (designs, pages, docs, sheets) with owner, sharing mode, and recent versions",
      schema: ArtifactListSchema,
      lifetime: "1h" as const,
      garbageCollection: 10,
    },
    chatArtifacts: {
      description:
        "Artifacts generated inside users' chats, with every version ID, the chat they came from, and its deletion state",
      schema: ChatArtifactListSchema,
      lifetime: "1h" as const,
      garbageCollection: 10,
    },
    artifactDownloads: {
      description:
        "Outcome of a download_artifacts run: one entry per artifact, with the stored file's data name and MD5 check",
      schema: ArtifactDownloadListSchema,
      lifetime: "7d" as const,
      garbageCollection: 10,
    },
  },

  files: {
    artifactContent: {
      description:
        "An artifact's content as the Compliance API returned it (a ZIP archive by default)",
      contentType: "application/octet-stream",
      lifetime: "7d" as const,
      garbageCollection: 3,
    },
  },

  methods: {
    collect_activities: {
      description:
        "Collect compliance activities, newest first. Filter by activity_types, actor_ids (directory user IDs) and a created_at window (since/until). Follow older pages with max_pages or resume from a previous next_cursor via after_id.",
      arguments: z.object({
        activity_types: z.string().optional().describe(
          "Comma-separated activity type filter (e.g. 'claude_chat_created,github_integration_updated')",
        ),
        actor_ids: z.string().optional().describe(
          "Comma-separated user IDs to filter by actor (e.g. 'user_01abc,user_01def'); IDs come from sync_users",
        ),
        since: z.string().optional().describe(
          "ISO-8601 timestamp — collect activities created at or after this time",
        ),
        until: z.string().optional().describe(
          "ISO-8601 timestamp — collect activities created at or before this time",
        ),
        limit: z.string().optional().describe(
          "Max activities to collect per page (default 100, max 5000)",
        ),
        after_id: z.string().optional().describe(
          "Cursor from a previous run's next_cursor; resumes at the next older page",
        ),
        max_pages: z.string().optional().describe(
          "Max pages to fetch while has_more is true (default 1, max 50)",
        ),
      }),
      execute: async (
        args: {
          activity_types?: string;
          actor_ids?: string;
          since?: string;
          until?: string;
          limit?: string;
          after_id?: string;
          max_pages?: string;
        },
        ctx: ModelContext,
      ) => {
        const startMs = Date.now();
        const key = ctx.globalArgs.complianceKey;
        const params: Record<string, string | string[]> = {};
        const splitList = (v?: string) =>
          (v ?? "").split(",").map((t) => t.trim()).filter((t) => t !== "");
        // The API takes repeated `activity_types[]` / `actor_ids[]` lists; a
        // bare key returns HTTP 400.
        const activityTypes = splitList(args.activity_types);
        if (activityTypes.length > 0) {
          params["activity_types[]"] = activityTypes;
        }
        const actorIds = splitList(args.actor_ids);
        if (actorIds.length > 0) {
          params["actor_ids[]"] = actorIds;
        }
        // The Compliance API expects dotted range filters (created_at.gte),
        // not bracketed ones (created_at[gte]) — the latter returns HTTP 400.
        const since = args.since
          ? isoTimestamp("since", args.since)
          : undefined;
        const until = args.until
          ? isoTimestamp("until", args.until)
          : undefined;
        if (since && until && until < since) {
          throw new Error(`until (${until}) is earlier than since (${since})`);
        }
        if (since) params["created_at.gte"] = since;
        if (until) params["created_at.lte"] = until;
        params.limit = String(positiveInt("limit", args.limit, 100, 5000));
        const maxPages = positiveInt("max_pages", args.max_pages, 1, 50);

        // Activities page newest -> oldest; `last_id` as `after_id` yields the
        // next older page.
        const activities: any[] = [];
        let cursor: string | undefined = args.after_id?.trim() || undefined;
        let hasMore = true; // loop control: more pages worth fetching
        let moreRemains = false; // honest answer: API says data is unread
        let stalled = false;
        let pages = 0;
        while (hasMore && pages < maxPages) {
          const pageParams = cursor ? { ...params, after_id: cursor } : params;
          const data = await complianceRequest(
            key,
            "/v1/compliance/activities",
            pageParams,
          );
          const batch = data.data ?? [];
          activities.push(...batch);
          pages++;
          const tail = batch.length > 0 ? batch[batch.length - 1].id : null;
          const candidates = [data.last_id, tail];
          const lastId: string | null = candidates.find((c) =>
            typeof c === "string" && c !== ""
          ) ?? null;
          moreRemains = data.has_more ?? false;
          const advanced = lastId !== null && lastId !== cursor;
          hasMore = moreRemains && advanced;
          if (moreRemains && !advanced) {
            // The API claims more data but gave no cursor that moves us on.
            // Say so in the output instead of reporting a complete feed.
            stalled = true;
            ctx.logger.info(
              "Activity cursor did not advance (last_id {lastId}); stopping",
              { lastId },
            );
          }
          cursor = lastId ?? cursor;
        }
        const result = {
          activities,
          count: activities.length,
          has_more: moreRemains,
          oldest_id: activities.length > 0
            ? activities[activities.length - 1].id
            : null,
          newest_id: activities.length > 0 ? activities[0].id : null,
          next_cursor: moreRemains && !stalled ? cursor ?? null : null,
          stalled,
          pages,
          filters: {
            activity_types: activityTypes,
            actor_ids: actorIds,
            since: since ?? null,
            until: until ?? null,
            after_id: args.after_id?.trim() || null,
          },
          fetchedAt: new Date().toISOString(),
        };
        const handle = await ctx.writeResource(
          "activities",
          "recent",
          {
            ...result,
            fetchedAt: new Date().toISOString(),
            durationMs: Date.now() - startMs,
            collectedBy: EXTENSION_NAME,
          },
        );
        ctx.logger.info("Collected {count} activities in {pages} page(s)", {
          count: result.count,
          pages,
        });
        return { dataHandles: [handle] };
      },
    },

    sync_organizations: {
      description: "Discover organizations visible to the compliance key.",
      arguments: z.object({}),
      execute: async (_args: Record<string, never>, ctx: ModelContext) => {
        const startMs = Date.now();
        const key = ctx.globalArgs.complianceKey;
        const data = await complianceRequest(
          key,
          "/v1/compliance/organizations",
        );
        const orgs = data.data ?? data.organizations ?? [];
        const result = {
          organizations: orgs.map((o: any) => ({
            id: o.uuid ?? o.id ?? "",
            name: o.name ?? "",
            type: o.type ?? null,
          })),
          count: orgs.length,
          fetchedAt: new Date().toISOString(),
        };
        const handle = await ctx.writeResource(
          "organizations",
          "all",
          {
            ...result,
            fetchedAt: new Date().toISOString(),
            durationMs: Date.now() - startMs,
            collectedBy: EXTENSION_NAME,
          },
        );
        ctx.logger.info("Found {count} organizations", {
          count: result.count,
        });
        return { dataHandles: [handle] };
      },
    },

    sync_users: {
      description:
        "Sync all directory users for the organization. Paginates automatically.",
      arguments: z.object({}),
      execute: async (_args: Record<string, never>, ctx: ModelContext) => {
        const startMs = Date.now();
        const key = ctx.globalArgs.complianceKey;
        const orgId = await resolveOrgId(key, ctx.globalArgs);
        const { items, hasMore } = await paginateAll(
          key,
          `/v1/compliance/organizations/${orgId}/users`,
          {},
          "data",
        );
        const users = items.map((u: any) => ({
          id: u.id ?? "",
          email: u.email ?? "",
          name: u.full_name ?? u.name ?? null,
          role: u.organization_role ?? u.role ?? "",
          created_at: u.created_at ?? null,
        }));
        const result = {
          orgId,
          users,
          count: users.length,
          has_more: hasMore,
          fetchedAt: new Date().toISOString(),
        };
        const handle = await ctx.writeResource("users", "users", {
          ...result,
          fetchedAt: new Date().toISOString(),
          durationMs: Date.now() - startMs,
          collectedBy: EXTENSION_NAME,
        });
        ctx.logger.info("Synced {count} users for org {orgId}", {
          count: result.count,
          orgId,
        });
        return { dataHandles: [handle] };
      },
    },

    sync_roles: {
      description: "Sync roles defined for the organization.",
      arguments: z.object({}),
      execute: async (_args: Record<string, never>, ctx: ModelContext) => {
        const startMs = Date.now();
        const key = ctx.globalArgs.complianceKey;
        const orgId = await resolveOrgId(key, ctx.globalArgs);
        const { items: roleItems, hasMore: rolesHasMore } = await paginateAll(
          key,
          `/v1/compliance/organizations/${orgId}/roles`,
          {},
          "data",
        );
        const roles = roleItems.map((r: any) => ({
          id: r.id ?? "",
          name: r.name ?? "",
          description: r.description ?? null,
        }));
        const result = {
          orgId,
          roles,
          count: roles.length,
          has_more: rolesHasMore,
          fetchedAt: new Date().toISOString(),
        };
        const handle = await ctx.writeResource("roles", "roles", {
          ...result,
          fetchedAt: new Date().toISOString(),
          durationMs: Date.now() - startMs,
          collectedBy: EXTENSION_NAME,
        });
        ctx.logger.info("Synced {count} roles for org {orgId}", {
          count: result.count,
          orgId,
        });
        return { dataHandles: [handle] };
      },
    },

    sync_groups: {
      description:
        "Sync groups for the organization. Use get_group_members for member detail with SCIM source attribution.",
      arguments: z.object({}),
      execute: async (_args: Record<string, never>, ctx: ModelContext) => {
        const startMs = Date.now();
        const key = ctx.globalArgs.complianceKey;
        const orgId = await resolveOrgId(key, ctx.globalArgs);
        // Groups endpoint is top-level, not org-scoped — the org-scoped path
        // (/v1/compliance/organizations/{orgId}/groups) returns 404 as of
        // July 2026. See: https://github.com/webframp/swamp-extensions/issues/270
        const { items: groupItems, hasMore: groupsHasMore } = await paginateAll(
          key,
          `/v1/compliance/groups`,
          {},
          "data",
        );
        const groups = groupItems.map((g: any) => ({
          id: g.id ?? "",
          name: g.name ?? "",
          description: g.description ?? null,
          member_count: g.member_count ?? null,
        }));
        const result = {
          orgId,
          groups,
          count: groups.length,
          has_more: groupsHasMore,
          fetchedAt: new Date().toISOString(),
        };
        const handle = await ctx.writeResource("groups", "groups", {
          ...result,
          fetchedAt: new Date().toISOString(),
          durationMs: Date.now() - startMs,
          collectedBy: EXTENSION_NAME,
        });
        ctx.logger.info("Synced {count} groups for org {orgId}", {
          count: result.count,
          orgId,
        });
        return { dataHandles: [handle] };
      },
    },

    get_group_members: {
      description:
        "Get members of a specific group, including SCIM source attribution (direct vs scim).",
      arguments: z.object({
        groupId: z.string().min(1).describe(
          "Group ID to fetch members for",
        ),
      }),
      execute: async (args: { groupId: string }, ctx: ModelContext) => {
        const startMs = Date.now();
        const key = ctx.globalArgs.complianceKey;
        const orgId = await resolveOrgId(key, ctx.globalArgs);
        // Groups are globally addressable by ID, not org-scoped like /organizations/{orgId}/users
        const { items, hasMore: membersHasMore } = await paginateAll(
          key,
          `/v1/compliance/groups/${encodeURIComponent(args.groupId)}/members`,
          {},
          "data",
        );
        const members = items.map((m: any) => ({
          id: m.user_id ?? m.id ?? "",
          email: m.email ?? "",
          name: m.full_name ?? m.name ?? null,
          source_type: m.source_type ?? "direct",
        }));

        let groupName = args.groupId;
        try {
          // Groups listing is top-level, not org-scoped (see issue #270)
          const { items: allGroups, hasMore: groupsHasMore } =
            await paginateAll(
              key,
              `/v1/compliance/groups`,
              {},
              "data",
            );
          const match = allGroups.find(
            (g: any) => g.id === args.groupId,
          );
          if (match) {
            groupName = match.name;
          } else if (groupsHasMore) {
            ctx.logger.info(
              "Group {groupId} not found in a truncated group list; using ID as name",
              { groupId: args.groupId },
            );
          }
        } catch (err) {
          // Non-fatal — use groupId as name, but surface why the lookup
          // failed so a persistent auth/permissions issue isn't silently
          // masked as "group just has no friendly name".
          ctx.logger.info(
            "Could not resolve display name for group {groupId}, falling back to ID: {error}",
            { groupId: args.groupId, error: String(err) },
          );
        }

        const result = {
          orgId,
          groupId: args.groupId,
          groupName,
          members,
          count: members.length,
          has_more: membersHasMore,
          fetchedAt: new Date().toISOString(),
        };
        // Namespaced so a groupId can never collide with another spec's
        // fixed instance name (e.g. a group literally named "users").
        const handle = await ctx.writeResource(
          "groupMembers",
          `member:${args.groupId}`,
          {
            ...result,
            fetchedAt: new Date().toISOString(),
            durationMs: Date.now() - startMs,
            collectedBy: EXTENSION_NAME,
          },
        );
        ctx.logger.info("Fetched {count} members for group {group}", {
          count: result.count,
          group: groupName,
        });
        return { dataHandles: [handle] };
      },
    },

    sync_effective_settings: {
      description:
        "Observe effective runtime settings: data retention, content redaction, IP allowlist, SSO mode, code execution egress.",
      arguments: z.object({}),
      execute: async (_args: Record<string, never>, ctx: ModelContext) => {
        const startMs = Date.now();
        const key = ctx.globalArgs.complianceKey;
        const orgId = await resolveOrgId(key, ctx.globalArgs);
        const data = await complianceRequest(
          key,
          `/v1/compliance/organizations/${orgId}/settings`,
        );
        const raw = data.data ?? data.settings ?? data;
        const settings = Array.isArray(raw)
          ? raw.map((s: any) => ({
            name: s.name ?? s.key ?? "",
            value: s.value ?? s.setting ?? null,
          }))
          : Object.entries(raw).map(([name, value]) => ({ name, value }));

        const result = {
          orgId,
          settings,
          count: settings.length,
          fetchedAt: new Date().toISOString(),
        };
        const handle = await ctx.writeResource(
          "effectiveSettings",
          "effectiveSettings",
          {
            ...result,
            fetchedAt: new Date().toISOString(),
            durationMs: Date.now() - startMs,
            collectedBy: EXTENSION_NAME,
          },
        );
        ctx.logger.info(
          "Synced {count} effective settings for org {orgId}",
          { count: result.count, orgId },
        );
        return { dataHandles: [handle] };
      },
    },

    sync_security_posture: {
      description:
        "Observe the Security Center posture: every control's current value against Anthropic's recommended value (desired_state), its rating, and any attestation.",
      arguments: z.object({}),
      execute: async (_args: Record<string, never>, ctx: ModelContext) => {
        const startMs = Date.now();
        const key = ctx.globalArgs.complianceKey;
        const orgId = await resolveOrgId(key, ctx.globalArgs);
        const path = `/v1/compliance/organizations/${orgId}/security_posture`;
        let data: any;
        try {
          // No query parameters: the endpoint returns 400 for any of them.
          data = await complianceRequest(
            key,
            path,
            undefined,
            POSTURE_API_VERSION,
          );
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (msg.includes(": 404 ")) {
            throw new Error(
              `${msg} — the Security posture page may be off for this organization, the org may not be on Claude Enterprise, or orgId is not a linked organization's uuid. A 404 does not mean there are no failed controls.`,
            );
          }
          throw err;
        }
        // The API documents `controls` as never empty, so an empty or missing
        // array is a broken response; storing it would read as all-clear.
        if (
          !data || !Array.isArray(data.controls) || data.controls.length === 0
        ) {
          throw new Error(
            `Compliance API ${path}: response has no controls; refusing to write an empty posture`,
          );
        }
        if (
          typeof data.organization_id === "string" &&
          data.organization_id.toLowerCase() !== orgId.toLowerCase()
        ) {
          throw new Error(
            `Compliance API ${path}: response is for organization ${data.organization_id}, not ${orgId}`,
          );
        }
        const controls = data.controls.map(mapPostureControl);
        const result = {
          orgId,
          evaluatedAt: strOrNull(data.evaluated_at),
          commentsStatus: strOrNull(data.comments_status),
          controls,
          count: controls.length,
          fetchedAt: new Date().toISOString(),
          durationMs: Date.now() - startMs,
          collectedBy: EXTENSION_NAME,
        };
        const handle = await ctx.writeResource(
          "securityPosture",
          "securityPosture",
          result,
        );
        ctx.logger.info(
          "Synced {count} security posture controls for org {orgId}",
          { count: result.count, orgId: result.orgId },
        );
        return { dataHandles: [handle] };
      },
    },

    list_artifacts: {
      description:
        "List artifacts (designs, pages, docs, sheets) with owner, sharing mode (read_mode), and recent versions. Filter by owner (user IDs or emails) and an updated_at window. Metadata only; use download_artifacts for content.",
      arguments: z.object({
        users: z.string().optional().describe(
          "Comma-separated owners as user_... IDs or email addresses (up to 200); emails are resolved through the directory. Omit to list every artifact the key can read",
        ),
        updated_since: z.string().optional().describe(
          "ISO-8601 timestamp — artifacts updated at or after this time. The filter is eventually consistent and sharing changes do not move updated_at; omit it for a complete inventory",
        ),
        updated_until: z.string().optional().describe(
          "ISO-8601 timestamp — artifacts updated at or before this time",
        ),
        max_pages: z.string().optional().describe(
          "Max pages of 100 to fetch (default 50, max 200)",
        ),
      }),
      execute: async (
        args: {
          users?: string;
          updated_since?: string;
          updated_until?: string;
          max_pages?: string;
        },
        ctx: ModelContext,
      ) => {
        const startMs = Date.now();
        const key = ctx.globalArgs.complianceKey;
        const requested = splitUnique(args.users);
        if (requested.length > 200) {
          throw new Error(
            `users lists ${requested.length} entries; the API accepts at most 200`,
          );
        }
        const userIds = await resolveUserIds(key, ctx.globalArgs, requested);
        const since = args.updated_since
          ? isoTimestamp("updated_since", args.updated_since)
          : undefined;
        const until = args.updated_until
          ? isoTimestamp("updated_until", args.updated_until)
          : undefined;
        if (since && until && until < since) {
          throw new Error(
            `updated_until (${until}) is earlier than updated_since (${since})`,
          );
        }
        const maxPages = positiveInt("max_pages", args.max_pages, 50, 200);
        const params: Record<string, string | string[]> = { limit: "100" };
        if (userIds.length > 0) params["user_ids[]"] = userIds;
        if (ctx.globalArgs.orgId) {
          params["organization_ids[]"] = [ctx.globalArgs.orgId];
        }
        if (since) params["updated_at.gte"] = since;
        if (until) params["updated_at.lte"] = until;

        // Pages can be short or empty while next_page is set, so follow the
        // token until it is absent rather than stopping on an empty page.
        const raw: any[] = [];
        const seen = new Set<string>();
        let page: string | undefined;
        let pages = 0;
        let hasMore = false;
        while (pages < maxPages) {
          const p = page ? { ...params, page } : params;
          const data = await complianceRequest(
            key,
            "/v1/compliance/apps/code/artifacts",
            p,
          );
          pages++;
          raw.push(...(Array.isArray(data?.data) ? data.data : []));
          const next = typeof data?.next_page === "string" &&
              data.next_page !== ""
            ? data.next_page
            : undefined;
          if (next === undefined) {
            hasMore = false;
            break;
          }
          if (seen.has(next)) {
            hasMore = true;
            ctx.logger.info(
              "Artifact page token repeated after {pages} page(s); stopping",
              { pages },
            );
            break;
          }
          seen.add(next);
          page = next;
          hasMore = true; // stays true if the page cap ends the loop
        }
        // The list is ordered by ID, and a page boundary can repeat an entry
        // while the index changes underneath; keep the first copy.
        const byId = new Map<string, ReturnType<typeof mapArtifact>>();
        raw.forEach((a, i) => {
          const m = mapArtifact(a, i);
          if (!byId.has(m.id)) byId.set(m.id, m);
        });
        const artifacts = [...byId.values()];
        const instance = await listingInstance("artifacts", userIds, [
          since,
          until,
        ]);
        const handle = await ctx.writeResource("artifacts", instance, {
          artifacts,
          count: artifacts.length,
          shared_count: artifacts.filter((a) => a.shared).length,
          has_more: hasMore,
          pages,
          filters: {
            user_ids: userIds,
            updated_since: since ?? null,
            updated_until: until ?? null,
          },
          fetchedAt: new Date().toISOString(),
          durationMs: Date.now() - startMs,
          collectedBy: EXTENSION_NAME,
        });
        ctx.logger.info(
          "Listed {count} artifacts ({shared} shared) in {pages} page(s)",
          {
            count: artifacts.length,
            shared: artifacts.filter((a) => a.shared).length,
            pages,
          },
        );
        return { dataHandles: [handle] };
      },
    },

    list_chat_artifacts: {
      description:
        "List the artifacts generated in one or more users' chats (up to 10 users): reads each chat's messages and collects every artifact version with its title, type, and chat. Metadata only; pass a version ID to download_artifacts for content.",
      arguments: z.object({
        users: z.string().min(1).describe(
          "Comma-separated chat owners as user_... IDs or email addresses (up to 10); emails are resolved through the directory",
        ),
        created_since: z.string().optional().describe(
          "ISO-8601 timestamp — only chats created at or after this time",
        ),
        max_chats: z.string().optional().describe(
          "Max chats to read messages from (default 500, max 5000)",
        ),
      }),
      execute: async (
        args: { users: string; created_since?: string; max_chats?: string },
        ctx: ModelContext,
      ) => {
        const startMs = Date.now();
        const key = ctx.globalArgs.complianceKey;
        const requested = splitUnique(args.users);
        if (requested.length === 0) throw new Error("users is empty");
        if (requested.length > 10) {
          throw new Error(
            `users lists ${requested.length} entries; the chats endpoint accepts at most 10`,
          );
        }
        const userIds = await resolveUserIds(key, ctx.globalArgs, requested);
        const since = args.created_since
          ? isoTimestamp("created_since", args.created_since)
          : undefined;
        const maxChats = positiveInt("max_chats", args.max_chats, 500, 5000);
        let hasMore = false;

        // Chats page by after_id = last_id, newest-created first by default.
        const chats: any[] = [];
        const chatParams: Record<string, string | string[]> = {
          "user_ids[]": userIds,
          limit: "1000",
        };
        if (ctx.globalArgs.orgId) {
          chatParams["organization_ids[]"] = [ctx.globalArgs.orgId];
        }
        if (since) chatParams["created_at.gte"] = since;
        let cursor: string | undefined;
        const seenCursors = new Set<string>();
        for (let page = 0; chats.length < maxChats; page++) {
          if (page >= 200) {
            hasMore = true;
            ctx.logger.info("Chat listing hit the 200-page cap; stopping", {});
            break;
          }
          const data = await complianceRequest(
            key,
            "/v1/compliance/apps/chats",
            cursor ? { ...chatParams, after_id: cursor } : chatParams,
          );
          const batch = Array.isArray(data?.data) ? data.data : [];
          chats.push(...batch);
          const last = typeof data?.last_id === "string" && data.last_id !== ""
            ? data.last_id
            : batch.length > 0
            ? batch[batch.length - 1]?.id
            : undefined;
          // While the API reports more, the listing is incomplete until a
          // later page says otherwise; the cap or a stuck cursor leaves it so.
          hasMore = Boolean(data?.has_more);
          if (!hasMore) break;
          // A cursor seen before means the API is cycling; stop, still flagged.
          if (!last || seenCursors.has(last)) break;
          seenCursors.add(last);
          cursor = last;
        }
        // The index can shift mid-scan and repeat a chat across pages.
        const seenChats = new Set<string>();
        for (let i = chats.length - 1; i >= 0; i--) {
          const id = chats[i]?.id;
          if (typeof id !== "string") continue;
          if (seenChats.has(id)) chats.splice(i, 1);
          else seenChats.add(id);
        }
        if (chats.length > maxChats) {
          chats.length = maxChats;
          hasMore = true;
        }

        type Found = z.infer<typeof ChatArtifactSchema>;
        const found = new Map<string, Found>();
        let withArtifacts = 0;
        const chatsFailed: { chat_id: string; error: string }[] = [];
        for (const chat of chats) {
          if (!chat || typeof chat.id !== "string" || chat.id === "") continue;
          let chatHadArtifact = false;
          let mCursor: string | undefined;
          try {
            for (let page = 0; page < 50; page++) {
              const p: Record<string, string> = { limit: "1000", order: "asc" };
              if (mCursor) p.after_id = mCursor;
              const data = await complianceRequest(
                key,
                `/v1/compliance/apps/chats/${
                  encodeURIComponent(chat.id)
                }/messages`,
                p,
              );
              const messages = Array.isArray(data?.chat_messages)
                ? data.chat_messages
                : Array.isArray(data?.data)
                ? data.data
                : [];
              for (const m of messages) {
                if (!m || !Array.isArray(m.artifacts)) continue;
                for (const a of m.artifacts) {
                  if (
                    !a || typeof a.id !== "string" || a.id === "" ||
                    typeof a.version_id !== "string" || a.version_id === ""
                  ) continue;
                  const created = strOrNull(m.created_at);
                  let entry = found.get(a.id);
                  if (!entry) {
                    entry = {
                      id: a.id,
                      title: strOrNull(a.title),
                      artifact_type: strOrNull(a.artifact_type),
                      chat_id: chat.id,
                      chat_name: String(chat.name ?? ""),
                      chat_deleted_at: strOrNull(chat.deleted_at),
                      owner_user_id: strOrNull(chat.user?.id ?? chat.user_id),
                      latest_version_id: a.version_id,
                      first_seen_at: created,
                      last_seen_at: created,
                      versions: [],
                    };
                    found.set(a.id, entry);
                  }
                  if (
                    entry.versions.some((v) => v.version_id === a.version_id)
                  ) {
                    continue;
                  }
                  chatHadArtifact = true;
                  entry.versions.push({
                    version_id: a.version_id,
                    message_id: String(m.id ?? ""),
                    created_at: created,
                    title: strOrNull(a.title),
                  });
                  entry.latest_version_id = a.version_id;
                  entry.last_seen_at = created;
                  if (a.title) entry.title = String(a.title);
                  if (a.artifact_type) {
                    entry.artifact_type = String(a.artifact_type);
                  }
                }
              }
              const tail = messages.length > 0
                ? messages[messages.length - 1]?.id
                : undefined;
              const last =
                typeof data?.last_id === "string" && data.last_id !== ""
                  ? data.last_id
                  : typeof tail === "string" && tail !== ""
                  ? tail
                  : undefined;
              if (!data?.has_more) break;
              if (!last || last === mCursor || page === 49) {
                hasMore = true;
                break;
              }
              mCursor = last;
            }
          } catch (err) {
            // One unreadable chat (a 5xx, or a chat removed mid-scan) must not
            // discard every other chat's artifacts: record it and go on.
            const error = err instanceof Error ? err.message : String(err);
            chatsFailed.push({ chat_id: chat.id, error });
            hasMore = true;
            ctx.logger.info("Reading chat {chat} failed: {error}", {
              chat: chat.id,
              error,
            });
          }
          if (chatHadArtifact) withArtifacts++;
        }
        const readable =
          chats.filter((c) => c && typeof c.id === "string" && c.id !== "")
            .length;
        if (readable > 0 && chatsFailed.length === readable) {
          throw new Error(
            `Could not read any of ${readable} chat(s): ${
              chatsFailed.slice(0, 3).map((f) => `${f.chat_id}: ${f.error}`)
                .join("; ")
            }`,
          );
        }
        // Order each artifact's versions by time rather than trusting the
        // message order, then derive latest and seen times from that order.
        for (const a of found.values()) {
          a.versions.sort((x, y) =>
            (x.created_at ?? "").localeCompare(y.created_at ?? "")
          );
          const newest = a.versions[a.versions.length - 1];
          a.latest_version_id = newest.version_id;
          a.first_seen_at = a.versions[0].created_at;
          a.last_seen_at = newest.created_at;
          const titled = [...a.versions].reverse().find((v) => v.title);
          if (titled) a.title = titled.title;
        }
        const artifacts = [...found.values()].sort((a, b) =>
          (b.last_seen_at ?? "").localeCompare(a.last_seen_at ?? "")
        );
        const instance = await listingInstance("chat-artifacts", userIds, [
          since,
        ]);
        const handle = await ctx.writeResource("chatArtifacts", instance, {
          artifacts,
          count: artifacts.length,
          chats_scanned: chats.length,
          chats_with_artifacts: withArtifacts,
          chats_failed: chatsFailed,
          has_more: hasMore,
          filters: { user_ids: userIds, created_since: since ?? null },
          fetchedAt: new Date().toISOString(),
          durationMs: Date.now() - startMs,
          collectedBy: EXTENSION_NAME,
        });
        ctx.logger.info(
          "Found {count} chat artifacts across {chats} chat(s)",
          { count: artifacts.length, chats: chats.length },
        );
        return { dataHandles: [handle] };
      },
    },

    download_artifacts: {
      description:
        "Fan-out: download the content of one or more artifacts and store each as an artifactContent file, verifying the server's Content-MD5. Takes code artifact IDs (cart_..., from list_artifacts; ZIP by default, which Docs, Sheets, and multi-file artifacts require) and chat artifact version IDs (claude_artifact_version_..., from list_chat_artifacts; always their text). Read-only on the Anthropic side.",
      arguments: z.object({
        artifact_ids: z.string().min(1).describe(
          "Comma-separated IDs, up to 50: cart_... from list_artifacts or claude_artifact_version_... from list_chat_artifacts",
        ),
        version_id: z.string().optional().describe(
          "Download this version of a cart_... artifact instead of its current content; needs exactly one artifact_id",
        ),
        format: z.enum(["zip", "raw"]).optional().describe(
          "For cart_... IDs: zip (default) requests multi_file_format=zip; raw requests the bare content, which only single-file artifacts support. Ignored for chat artifact versions",
        ),
      }),
      execute: async (
        args: { artifact_ids: string; version_id?: string; format?: string },
        ctx: ModelContext,
      ) => {
        const startMs = Date.now();
        const key = ctx.globalArgs.complianceKey;
        const ids = splitUnique(args.artifact_ids);
        if (ids.length === 0) throw new Error("artifact_ids is empty");
        if (ids.length > 50) {
          throw new Error(
            `artifact_ids lists ${ids.length} artifacts; download at most 50 per run`,
          );
        }
        const bad = ids.filter((id) =>
          !ARTIFACT_ID_RE.test(id) && !CHAT_ARTIFACT_VERSION_RE.test(id)
        );
        if (bad.length > 0) {
          throw new Error(
            `artifact_ids must be cart_... or claude_artifact_version_... IDs; not valid: ${
              bad.join(", ")
            }`,
          );
        }
        const versionId = args.version_id?.trim() || null;
        if (
          versionId !== null &&
          (ids.length !== 1 || !ARTIFACT_ID_RE.test(ids[0]))
        ) {
          throw new Error(
            "version_id needs exactly one cart_... artifact_id",
          );
        }
        if (versionId !== null && !/^[A-Za-z0-9_-]+$/.test(versionId)) {
          throw new Error(
            `version_id (${versionId}) has unexpected characters`,
          );
        }
        const format = args.format ?? "zip";
        const params = format === "zip"
          ? { multi_file_format: "zip" }
          : undefined;

        const handles: { name: string }[] = [];
        const downloads: z.infer<typeof ArtifactDownloadSchema>[] = [];
        for (const id of ids) {
          const isChat = CHAT_ARTIFACT_VERSION_RE.test(id);
          const path = isChat
            ? `/v1/compliance/apps/artifacts/${id}/content`
            : versionId
            ? `/v1/compliance/apps/code/artifacts/${id}/versions/${
              encodeURIComponent(versionId)
            }`
            : `/v1/compliance/apps/code/artifacts/${id}/content`;
          const entry: z.infer<typeof ArtifactDownloadSchema> = {
            artifact_id: id,
            version_id: versionId,
            status: "failed",
            data_name: null,
            filename: null,
            content_type: null,
            size_bytes: null,
            md5: null,
            md5_verified: null,
            error: null,
          };
          try {
            // Ask for the bytes unencoded. Setting accept-encoding also stops
            // fetch from decoding a compressed body itself, so the length and
            // MD5 checks below always see the bytes as sent; a server that
            // compresses anyway is decoded after the checks.
            const resp = await complianceFetch(
              key,
              path,
              isChat ? undefined : params,
              API_VERSION,
              { "accept-encoding": "identity" },
            );
            // An error after the 200 can cut the body short; arrayBuffer then
            // rejects, and the length and MD5 checks catch a quiet truncation.
            const received = new Uint8Array(await resp.arrayBuffer());
            const declared = resp.headers.get("content-length");
            if (
              declared !== null && /^\d+$/.test(declared) &&
              Number(declared) !== received.byteLength
            ) {
              throw new Error(
                `received ${received.byteLength} bytes, Content-Length said ${declared}`,
              );
            }
            const verified = contentMd5Matches(
              resp.headers.get("content-md5"),
              await md5Hex(received),
            );
            if (verified === false) {
              throw new Error("Content-MD5 does not match the bytes received");
            }
            const bytes = await decodeBody(
              received,
              resp.headers.get("content-encoding"),
            );
            const hex = await md5Hex(bytes);
            const contentType = resp.headers.get("content-type") ??
              "application/octet-stream";
            const dataName = versionId
              ? `content-${id}-v-${versionId}`
              : `content-${id}`;
            const handle = await ctx.createFileWriter(
              "artifactContent",
              dataName,
              { contentType },
            ).writeAll(bytes);
            handles.push(handle);
            Object.assign(entry, {
              status: "downloaded",
              data_name: handle.name ?? dataName,
              filename: dispositionFilename(
                resp.headers.get("content-disposition"),
              ),
              content_type: contentType,
              size_bytes: bytes.byteLength,
              md5: hex,
              md5_verified: verified,
            });
          } catch (err) {
            entry.error = err instanceof Error ? err.message : String(err);
            ctx.logger.info("Download of {id} failed: {error}", {
              id,
              error: entry.error,
            });
          }
          downloads.push(entry);
        }
        const downloaded = downloads.filter((d) => d.status === "downloaded")
          .length;
        const failed = downloads.length - downloaded;
        handles.push(
          await ctx.writeResource("artifactDownloads", "downloads", {
            downloads,
            downloaded,
            failed,
            format,
            fetchedAt: new Date().toISOString(),
            durationMs: Date.now() - startMs,
            collectedBy: EXTENSION_NAME,
          }),
        );
        ctx.logger.info(
          "Downloaded {downloaded} artifact(s), {failed} failed",
          {
            downloaded,
            failed,
          },
        );
        if (downloaded === 0) {
          throw new Error(
            `No artifact downloaded: ${
              downloads.map((d) => `${d.artifact_id}: ${d.error}`).join("; ")
            }`,
          );
        }
        return { dataHandles: handles };
      },
    },

    sync_directory: {
      description:
        "Fan-out: sync users, roles, and groups for the organization in one method call.",
      arguments: z.object({}),
      execute: async (_args: Record<string, never>, ctx: ModelContext) => {
        const startMs = Date.now();
        const key = ctx.globalArgs.complianceKey;
        const orgId = await resolveOrgId(key, ctx.globalArgs);
        // Fetch everything before writing anything, so a failure on a later
        // endpoint (429, 5xx) cannot leave users written but roles/groups stale.
        // Users and roles remain org-scoped as of July 2026; only groups
        // moved to the top-level path (see issue #270).
        const { items: userItems, hasMore: usersHasMore } = await paginateAll(
          key,
          `/v1/compliance/organizations/${orgId}/users`,
          {},
          "data",
        );
        const { items: roleItems, hasMore: rolesHasMore } = await paginateAll(
          key,
          `/v1/compliance/organizations/${orgId}/roles`,
          {},
          "data",
        );
        // Groups endpoint is top-level, not org-scoped (see issue #270)
        const { items: groupItems, hasMore: groupsHasMore } = await paginateAll(
          key,
          `/v1/compliance/groups`,
          {},
          "data",
        );

        const users = userItems.map((u: any) => ({
          id: u.id ?? "",
          email: u.email ?? "",
          name: u.full_name ?? u.name ?? null,
          role: u.organization_role ?? u.role ?? "",
          created_at: u.created_at ?? null,
        }));
        const roles = roleItems.map((r: any) => ({
          id: r.id ?? "",
          name: r.name ?? "",
          description: r.description ?? null,
        }));
        const groups = groupItems.map((g: any) => ({
          id: g.id ?? "",
          name: g.name ?? "",
          description: g.description ?? null,
          member_count: g.member_count ?? null,
        }));
        const meta = () => ({
          fetchedAt: new Date().toISOString(),
          durationMs: Date.now() - startMs,
          collectedBy: EXTENSION_NAME,
        });
        const handles = [
          await ctx.writeResource("users", "users", {
            orgId,
            users,
            count: users.length,
            has_more: usersHasMore,
            ...meta(),
          }),
          await ctx.writeResource("roles", "roles", {
            orgId,
            roles,
            count: roles.length,
            has_more: rolesHasMore,
            ...meta(),
          }),
          await ctx.writeResource("groups", "groups", {
            orgId,
            groups,
            count: groups.length,
            has_more: groupsHasMore,
            ...meta(),
          }),
        ];

        ctx.logger.info(
          "Synced directory: {users} users, {roles} roles, {groups} groups",
          {
            users: users.length,
            roles: roles.length,
            groups: groups.length,
          },
        );
        return { dataHandles: handles };
      },
    },
  },
};
