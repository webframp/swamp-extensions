/**
 * Redmine issue tracker model for swamp.
 *
 * Provides CRUD operations on Redmine issues, project queries,
 * status/tracker/user lookups, and custom field access via the
 * Redmine REST API.
 *
 * @module
 */
// SPDX-License-Identifier: Apache-2.0

import { z } from "npm:zod@4.6.7";
import {
  MAX_DOWNLOAD_BYTES,
  redmineApi,
  RedmineApiError,
  redmineApiPaginated,
  redmineDownload,
  RedmineDownloadTooLargeError,
  redmineFetch,
} from "./_lib/api.ts";

const EXTENSION_NAME = "@webframp/redmine";

// =============================================================================
// Types for raw Redmine API responses (snake_case)
// =============================================================================

interface RawStatus {
  id: number;
  name: string;
  is_closed: boolean;
}

interface RawTracker {
  id: number;
  name: string;
  default_status: { id: number; name: string };
  description: string;
}

interface RawProject {
  id: number;
  name: string;
  identifier: string;
  description: string;
  status: number;
  is_public: boolean;
  created_on: string;
  updated_on: string;
}

interface RawMembership {
  id: number;
  project: { id: number; name: string };
  user?: { id: number; name: string };
  group?: { id: number; name: string };
  roles: Array<{ id: number; name: string }>;
}

interface RawCustomField {
  id: number;
  name: string;
  customized_type: string;
  field_format: string;
  is_required: boolean;
  is_filter: boolean;
  multiple: boolean;
  default_value: string;
  possible_values: Array<{ value: string }> | null;
  trackers: Array<{ id: number; name: string }>;
}

/** Raw Redmine issue shape (snake_case) as returned by the API. */
export interface RawIssue {
  /** Issue ID. */
  id: number;
  /** Project reference. */
  project: { id: number; name: string };
  /** Tracker reference. */
  tracker: { id: number; name: string };
  /** Status reference. */
  status: { id: number; name: string; is_closed?: boolean };
  /** Priority reference. */
  priority: { id: number; name: string };
  /** Author reference. */
  author: { id: number; name: string };
  /** Assignee reference (absent when unassigned). */
  assigned_to?: { id: number; name: string };
  /** Issue subject line. */
  subject: string;
  /** Issue description body. */
  description: string;
  /** Planned start date (ISO 8601 or null). */
  start_date: string | null;
  /** Planned due date (ISO 8601 or null). */
  due_date: string | null;
  /** Percent done (0–100). */
  done_ratio: number;
  /** Whether the issue is private. */
  is_private: boolean;
  /** Estimated hours (null if unset). */
  estimated_hours: number | null;
  /** Hours spent (present when include=spent_hours). */
  spent_hours?: number;
  /** Creation timestamp (ISO 8601). */
  created_on: string;
  /** Last-updated timestamp (ISO 8601). */
  updated_on: string;
  /** Closed timestamp (ISO 8601 or null). */
  closed_on: string | null;
  /** Parent issue reference. */
  parent?: { id: number };
  /** Custom field values. */
  custom_fields?: Array<{
    id: number;
    name: string;
    value: string | string[];
  }>;
  /** Journal entries (present in detail responses). */
  journals?: Array<{
    id: number;
    user: { id: number; name: string };
    notes: string;
    created_on: string;
    details: Array<{
      property: string;
      name: string;
      old_value: string | null;
      new_value: string | null;
    }>;
  }>;
  /** Child issue references. */
  children?: Array<
    { id: number; tracker: { id: number; name: string }; subject: string }
  >;
  /** Issue relations (present when include=relations). */
  relations?: Array<{
    id: number;
    issue_id: number;
    issue_to_id: number;
    relation_type: string;
    delay: number | null;
  }>;
  /** Watchers (present when include=watchers). */
  watchers?: Array<{ id: number; name: string }>;
}

// =============================================================================
// Mapping helpers: snake_case → camelCase
// =============================================================================

/** Map a raw Redmine issue to camelCase fields. */
export function mapIssue(raw: RawIssue): Record<string, unknown> {
  return {
    id: raw.id,
    project: raw.project,
    tracker: raw.tracker,
    status: raw.status,
    priority: raw.priority,
    author: raw.author,
    assignedTo: raw.assigned_to ?? null,
    subject: raw.subject,
    description: raw.description,
    startDate: raw.start_date,
    dueDate: raw.due_date,
    doneRatio: raw.done_ratio,
    isPrivate: raw.is_private,
    estimatedHours: raw.estimated_hours,
    spentHours: raw.spent_hours ?? null,
    createdOn: raw.created_on,
    updatedOn: raw.updated_on,
    closedOn: raw.closed_on,
    parent: raw.parent ?? null,
    customFields: (raw.custom_fields ?? []).map((cf) => ({
      id: cf.id,
      name: cf.name,
      value: cf.value,
    })),
  };
}

/** Map a raw Redmine issue detail (with journals and children) to camelCase fields. */
export function mapIssueDetail(raw: RawIssue): Record<string, unknown> {
  return {
    ...mapIssue(raw),
    journals: (raw.journals ?? []).map((j) => ({
      id: j.id,
      user: j.user,
      notes: j.notes,
      createdOn: j.created_on,
      details: j.details.map((d) => ({
        property: d.property,
        name: d.name,
        oldValue: d.old_value,
        newValue: d.new_value,
      })),
    })),
    children: (raw.children ?? []).map((c) => ({
      id: c.id,
      tracker: c.tracker,
      subject: c.subject,
    })),
    relations: (raw.relations ?? []).map((r) => ({
      id: r.id,
      issueId: r.issue_id,
      issueToId: r.issue_to_id,
      relationType: r.relation_type,
      delay: r.delay,
    })),
    watchers: raw.watchers ?? [],
  };
}

// =============================================================================
// Attachments
// =============================================================================

interface RawAttachment {
  id: number;
  filename: string;
  filesize: number;
  content_type?: string | null;
  description?: string | null;
  author?: { id: number; name: string };
  created_on: string;
}

/**
 * URL path segment for a project identifier. Rejects `.` and `..`, which URL
 * parsing would treat as dot segments and resolve to a different endpoint
 * (`/projects/../search.json` becomes `/search.json`).
 */
export function projectSegment(project: string): string {
  if (project === "." || project === "..") {
    throw new Error(`Invalid project identifier "${project}"`);
  }
  return encodeURIComponent(project);
}

/** Redmine search result types that can be selected with `types`. */
export const SEARCH_TYPES = [
  "issues",
  "news",
  "documents",
  "changesets",
  "wiki_pages",
  "messages",
  "projects",
] as const;

/** Search filters that change which results match, and so the data name. */
export interface SearchFilters {
  titlesOnly?: boolean;
  allWords?: boolean;
  openIssuesOnly?: boolean;
  types?: Array<typeof SEARCH_TYPES[number]>;
}

function normalizeSearchFilters(
  filters: SearchFilters | undefined,
): Record<string, unknown> | undefined {
  if (!filters) return undefined;
  const out: Record<string, unknown> = {};
  if (filters.titlesOnly !== undefined) out.titlesOnly = filters.titlesOnly;
  if (filters.allWords !== undefined) out.allWords = filters.allWords;
  if (filters.openIssuesOnly !== undefined) {
    out.openIssuesOnly = filters.openIssuesOnly;
  }
  if (filters.types !== undefined) {
    out.types = [...new Set(filters.types)].sort();
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * Data name for search results. The readable part is lossy (punctuation
 * becomes `_`, truncated to 40 characters), so a hash of the exact query and
 * project scope keeps `foo bar` and `foo-bar` apart.
 */
export async function searchDataName(
  query: string,
  project: string | undefined,
  filters?: SearchFilters,
  offset?: number,
): Promise<string> {
  // Unfiltered searches from offset 0 keep the hash input they had before
  // filters and offset existed, so their data names do not change. A resumed
  // search (offset > 0) gets its own name, so it does not replace the chunk
  // before it as the latest version.
  const key: unknown[] = [query, project ?? null];
  const f = normalizeSearchFilters(filters);
  if (f) key.push(f);
  if (offset !== undefined && offset > 0) key.push({ offset });
  const digest = await crypto.subtle.digest(
    "SHA-1",
    new TextEncoder().encode(JSON.stringify(key)),
  );
  const hash = Array.from(new Uint8Array(digest).slice(0, 4))
    .map((b) => b.toString(16).padStart(2, "0")).join("");
  return `search-${query.replace(/[^a-zA-Z0-9]/g, "_").slice(0, 40)}-${hash}`;
}

/** A real calendar date as YYYY-MM-DD (rejects 2026-02-31). */
export function isIsoDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) &&
    parsed.toISOString().slice(0, 10) === value;
}

/** Default `maxBytes` for download_attachments (20 MiB). */
export const DEFAULT_MAX_DOWNLOAD_BYTES = 20_971_520;

/** Per-attempt deadline for upload_file's binary POST. */
export const UPLOAD_TIMEOUT_MS = 600_000;

/** Status of one attachment in the attachments resource. */
export type AttachmentStatus =
  | "listed"
  | "not-selected"
  | "downloaded"
  | "skipped-too-large"
  | "failed";

/** One attachment as stored in the attachments resource. */
export interface Attachment {
  id: number;
  filename: string;
  filesize: number;
  contentType: string;
  description: string;
  author: { id: number; name: string } | null;
  createdOn: string;
  dataName: string | null;
  status: AttachmentStatus;
  error: string | null;
}

/** Data name of the attachments resource of one issue. */
export function attachmentsResourceName(issueId: number): string {
  return `attachments-${issueId}`;
}

/** Data name of one stored attachment file. */
export function attachmentDataName(
  issueId: number,
  attachmentId: number,
): string {
  return `attachment-${issueId}-${attachmentId}`;
}

/**
 * Map Redmine attachments to the attachments resource shape. The attachment
 * ID ends up in a URL path and a data name, so anything other than a
 * positive integer is rejected rather than interpolated.
 */
export function mapAttachments(
  issueId: number,
  raw: RawAttachment[],
): Attachment[] {
  return raw.map((a) => {
    if (!Number.isSafeInteger(a.id) || a.id <= 0) {
      throw new Error(
        `Redmine returned an invalid attachment id ${
          JSON.stringify(a.id)
        } on issue ${issueId}`,
      );
    }
    return {
      id: a.id,
      filename: a.filename,
      filesize: a.filesize,
      // An empty content_type means Redmine does not know it.
      contentType: a.content_type || "application/octet-stream",
      description: a.description ?? "",
      author: a.author ?? null,
      createdOn: a.created_on,
      dataName: null,
      status: "listed" as const,
      error: null,
    };
  });
}

const HTML_FILE = /\.(html?|xhtml)$/i;

/**
 * True when the server answered with an HTML page (a login page, a proxy's
 * error page) where the attachment is not HTML. Redmine resolves an unknown
 * recorded type from the file name, so a `.html` file recorded as
 * application/octet-stream is legitimately served as text/html.
 */
export function servedHtmlInsteadOf(
  attachment: Pick<Attachment, "filename" | "contentType">,
  servedContentType: string | null,
): boolean {
  const served = servedContentType?.toLowerCase() ?? "";
  if (!served.startsWith("text/html")) return false;
  const recorded = attachment.contentType.toLowerCase();
  if (recorded.startsWith("text/html") || recorded.includes("xhtml")) {
    return false;
  }
  return !HTML_FILE.test(attachment.filename);
}

/**
 * Return the IDs of the attachments that match the requested IDs and
 * content-type prefix. An `attachmentIds` array selects exactly those IDs
 * (the schema rejects an empty one); the prefix match ignores case, as MIME
 * types do. Throws when a requested ID is not on the issue.
 */
export function selectAttachments(
  attachments: Attachment[],
  attachmentIds: number[] | undefined,
  contentTypePrefix: string | undefined,
): Set<number> {
  if (attachmentIds !== undefined) {
    const missing = attachmentIds.filter((id) =>
      !attachments.some((a) => a.id === id)
    );
    if (missing.length > 0) {
      throw new Error(
        `Attachment(s) ${missing.join(", ")} are not on this issue`,
      );
    }
  }
  const prefix = contentTypePrefix?.toLowerCase();
  return new Set(
    attachments.filter((a) =>
      (attachmentIds === undefined || attachmentIds.includes(a.id)) &&
      (prefix === undefined || a.contentType.toLowerCase().startsWith(prefix))
    ).map((a) => a.id),
  );
}

async function fetchAttachments(
  host: string,
  apiKey: string,
  issueId: number,
  username?: string,
): Promise<Attachment[]> {
  const data = await redmineApi<{ issue: { attachments?: RawAttachment[] } }>(
    host,
    apiKey,
    "GET",
    `/issues/${issueId}.json?include=attachments`,
    undefined,
    username,
  );
  return mapAttachments(issueId, data.issue.attachments ?? []);
}

// =============================================================================
// Context type used by all methods
// =============================================================================

type MethodContext = {
  globalArgs: {
    host: string;
    apiKey: string;
    project?: string;
    username?: string;
  };
  writeResource: (
    spec: string,
    name: string,
    data: unknown,
  ) => Promise<{ name: string; dataId: string; version: number }>;
  createFileWriter: (
    spec: string,
    name: string,
    overrides?: { contentType?: string },
  ) => {
    writeAll: (
      content: Uint8Array,
    ) => Promise<{ name: string; dataId: string; version: number }>;
  };
  logger: {
    info: (msg: string, props: Record<string, unknown>) => void;
    warn: (msg: string, props: Record<string, unknown>) => void;
  };
};

// =============================================================================
// Model Definition
// =============================================================================

/** Redmine issue tracker model definition for swamp. */
export const model = {
  type: "@webframp/redmine",
  version: "2026.12.18.1",

  upgrades: [
    {
      toVersion: "2026.04.30.1",
      description:
        "Add Zod schemas to all resource specs — no globalArguments changes",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.06.21.1",
      description:
        "Method additions (journal edit, file upload, relations) — no globalArguments changes",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.07.09.1",
      description:
        "Version bump to align model version with manifest (#194) — no globalArguments changes",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.07.18.1",
      description: "No schema changes",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.08.10.1",
      description:
        "Make project global arg optional for cross-project queries (list_issues, search)",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.08.14.1",
      description:
        "Allow null assignedToId in update_issue to unassign — sends empty string to Redmine API",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.08.20.1",
      description: "Pin zod to 4.4.3 — no schema changes",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.08.21.1",
      description:
        "Documentation-only: retroactive compatibility note for list_issues instance-name change in 2026.08.10.1",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.08.21.2",
      description:
        "Require non-empty host, apiKey, and create_issue subject — no behavioral change for valid configs",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.08.21.3",
      description:
        "No schema changes other than rejecting an empty search query — API and network error messages now name the request method/path/host instead of only the HTTP status code",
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
      description: "No schema changes — dependency/license maintenance bump",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.09.19.1",
      description:
        "No schema changes — redmineApi/redmineApiPaginated now retry 429/502/503/504 with Retry-After and exponential backoff",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.10.14.1",
      description:
        "No schema changes — manifest now declares license: Apache-2.0 (SPDX)",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.10.20.1",
      description:
        "No globalArguments changes — adds list_attachments and download_attachments, an attachments resource and an attachment file spec; resource data names gain a spec prefix (stored data under the old names is not migrated)",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.10.20.2",
      description:
        "No schema changes — Retry-After cap raised to 300s; https upgrade keeps credentials only on default ports",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.10.21.1",
      description:
        "No schema changes — documentation and apiKey description now direct the key through a vault.get expression",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.11.03.1",
      description: "No schema changes — dependency/license maintenance bump",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.12.18.1",
      description:
        "No globalArguments changes — search pages past Redmine's 100-result cap and takes offset, titlesOnly, allWords, openIssuesOnly and types; search_results gains optional offset, truncated, nextOffset and error fields",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
  ],

  globalArguments: z.object({
    host: z.string().min(1).describe(
      "Redmine instance URL (e.g. https://redmine.example.com)",
    ),
    apiKey: z.string().min(1).meta({ sensitive: true }).describe(
      'Redmine API key. Store it in a swamp vault and supply it as ${{ vault.get("redmine", "API_KEY") }}; never pass the literal key',
    ),
    project: z.string().optional().describe(
      "Default project identifier (omit for cross-project queries)",
    ),
    username: z.string().optional().describe(
      "Redmine username for X-Redmine-Username header (required by some ingress configurations)",
    ),
  }),

  // ---------------------------------------------------------------------------
  // Resources
  // ---------------------------------------------------------------------------

  resources: {
    issues: {
      description: "List of issues matching query filters",
      schema: z.object({
        issues: z.array(z.object({
          id: z.number(),
          project: z.object({ id: z.number(), name: z.string() }),
          tracker: z.object({ id: z.number(), name: z.string() }),
          status: z.object({
            id: z.number(),
            name: z.string(),
            is_closed: z.boolean().optional(),
          }),
          priority: z.object({ id: z.number(), name: z.string() }),
          author: z.object({ id: z.number(), name: z.string() }),
          assignedTo: z.object({ id: z.number(), name: z.string() }).nullable(),
          subject: z.string(),
          description: z.string(),
          startDate: z.string().nullable(),
          dueDate: z.string().nullable(),
          doneRatio: z.number(),
          isPrivate: z.boolean(),
          estimatedHours: z.number().nullable(),
          spentHours: z.number().nullable(),
          createdOn: z.string(),
          updatedOn: z.string(),
          closedOn: z.string().nullable(),
          parent: z.object({ id: z.number() }).nullable(),
          customFields: z.array(z.object({
            id: z.number(),
            name: z.string(),
            value: z.union([z.string(), z.array(z.string())]),
          })),
        })),
        totalCount: z.number(),
        fetchedAt: z.string(),
        durationMs: z.number().optional().describe(
          "Method execution duration in milliseconds",
        ),
        collectedBy: z.string().optional().describe(
          "Extension that collected this data",
        ),
      }),
      lifetime: "30m" as const,
      garbageCollection: 5,
    },
    issue_detail: {
      description: "Single issue with journals and children",
      schema: z.object({
        id: z.number(),
        project: z.object({ id: z.number(), name: z.string() }),
        tracker: z.object({ id: z.number(), name: z.string() }),
        status: z.object({
          id: z.number(),
          name: z.string(),
          is_closed: z.boolean().optional(),
        }),
        priority: z.object({ id: z.number(), name: z.string() }),
        author: z.object({ id: z.number(), name: z.string() }),
        assignedTo: z.object({ id: z.number(), name: z.string() }).nullable(),
        subject: z.string(),
        description: z.string(),
        startDate: z.string().nullable(),
        dueDate: z.string().nullable(),
        doneRatio: z.number(),
        isPrivate: z.boolean(),
        estimatedHours: z.number().nullable(),
        spentHours: z.number().nullable(),
        createdOn: z.string(),
        updatedOn: z.string(),
        closedOn: z.string().nullable(),
        parent: z.object({ id: z.number() }).nullable(),
        customFields: z.array(z.object({
          id: z.number(),
          name: z.string(),
          value: z.union([z.string(), z.array(z.string())]),
        })),
        journals: z.array(z.object({
          id: z.number(),
          user: z.object({ id: z.number(), name: z.string() }),
          notes: z.string(),
          createdOn: z.string(),
          details: z.array(z.object({
            property: z.string(),
            name: z.string(),
            oldValue: z.string().nullable(),
            newValue: z.string().nullable(),
          })),
        })),
        children: z.array(z.object({
          id: z.number(),
          tracker: z.object({ id: z.number(), name: z.string() }),
          subject: z.string(),
        })),
        relations: z.array(z.object({
          id: z.number(),
          issueId: z.number(),
          issueToId: z.number(),
          relationType: z.string(),
          delay: z.number().nullable(),
        })),
        watchers: z.array(z.object({
          id: z.number(),
          name: z.string(),
        })),
      }),
      lifetime: "30m" as const,
      garbageCollection: 10,
    },
    projects: {
      description: "List of accessible projects",
      schema: z.object({
        projects: z.array(z.object({
          id: z.number(),
          name: z.string(),
          identifier: z.string(),
          description: z.string(),
          status: z.number(),
          isPublic: z.boolean(),
          createdOn: z.string(),
          updatedOn: z.string(),
        })),
        fetchedAt: z.string(),
        durationMs: z.number().optional().describe(
          "Method execution duration in milliseconds",
        ),
        collectedBy: z.string().optional().describe(
          "Extension that collected this data",
        ),
      }),
      lifetime: "1h" as const,
      garbageCollection: 3,
    },
    statuses: {
      description: "Issue statuses (id, name, isClosed)",
      schema: z.object({
        statuses: z.array(z.object({
          id: z.number(),
          name: z.string(),
          isClosed: z.boolean(),
        })),
        fetchedAt: z.string(),
        durationMs: z.number().optional().describe(
          "Method execution duration in milliseconds",
        ),
        collectedBy: z.string().optional().describe(
          "Extension that collected this data",
        ),
      }),
      lifetime: "infinite" as const,
      garbageCollection: 1,
    },
    trackers: {
      description: "Trackers (id, name, defaultStatus, description)",
      schema: z.object({
        trackers: z.array(z.object({
          id: z.number(),
          name: z.string(),
          defaultStatus: z.object({ id: z.number(), name: z.string() }),
          description: z.string(),
        })),
        fetchedAt: z.string(),
        durationMs: z.number().optional().describe(
          "Method execution duration in milliseconds",
        ),
        collectedBy: z.string().optional().describe(
          "Extension that collected this data",
        ),
      }),
      lifetime: "infinite" as const,
      garbageCollection: 1,
    },
    users: {
      description: "Project memberships (users and groups with roles)",
      schema: z.object({
        members: z.array(z.object({
          id: z.number(),
          name: z.string(),
          type: z.enum(["user", "group"]),
          roles: z.array(z.object({ id: z.number(), name: z.string() })),
        })),
        project: z.string(),
        fetchedAt: z.string(),
        durationMs: z.number().optional().describe(
          "Method execution duration in milliseconds",
        ),
        collectedBy: z.string().optional().describe(
          "Extension that collected this data",
        ),
      }),
      lifetime: "1h" as const,
      garbageCollection: 3,
    },
    custom_fields: {
      description:
        "Custom field definitions (id, name, fieldFormat, possibleValues, ...)",
      schema: z.object({
        customFields: z.array(z.object({
          id: z.number(),
          name: z.string(),
          customizedType: z.string(),
          fieldFormat: z.string(),
          isRequired: z.boolean(),
          isFilter: z.boolean(),
          multiple: z.boolean(),
          defaultValue: z.string(),
          possibleValues: z.array(z.object({ value: z.string() })).nullable(),
          trackers: z.array(z.object({ id: z.number(), name: z.string() })),
        })),
        fetchedAt: z.string(),
        durationMs: z.number().optional().describe(
          "Method execution duration in milliseconds",
        ),
        collectedBy: z.string().optional().describe(
          "Extension that collected this data",
        ),
      }),
      lifetime: "infinite" as const,
      garbageCollection: 1,
    },
    relations: {
      description: "Issue relations (blocks, precedes, relates, etc.)",
      schema: z.object({
        relations: z.array(z.object({
          id: z.number(),
          issueId: z.number(),
          issueToId: z.number(),
          relationType: z.string(),
          delay: z.number().nullable(),
        })),
        issueId: z.number(),
        fetchedAt: z.string(),
        durationMs: z.number().optional().describe(
          "Method execution duration in milliseconds",
        ),
        collectedBy: z.string().optional().describe(
          "Extension that collected this data",
        ),
      }),
      lifetime: "30m" as const,
      garbageCollection: 5,
    },
    versions: {
      description: "Project versions (milestones/sprints)",
      schema: z.object({
        versions: z.array(z.object({
          id: z.number(),
          project: z.object({ id: z.number(), name: z.string() }),
          name: z.string(),
          description: z.string(),
          status: z.string(),
          dueDate: z.string().nullable(),
          sharing: z.string(),
          wikiPageTitle: z.string().nullable(),
          createdOn: z.string(),
          updatedOn: z.string(),
        })),
        fetchedAt: z.string(),
        durationMs: z.number().optional().describe(
          "Method execution duration in milliseconds",
        ),
        collectedBy: z.string().optional().describe(
          "Extension that collected this data",
        ),
      }),
      lifetime: "1h" as const,
      garbageCollection: 3,
    },
    time_entries: {
      description: "Time entries for issues or projects",
      schema: z.object({
        timeEntries: z.array(z.object({
          id: z.number(),
          project: z.object({ id: z.number(), name: z.string() }),
          issue: z.object({ id: z.number() }).optional(),
          user: z.object({ id: z.number(), name: z.string() }),
          activity: z.object({ id: z.number(), name: z.string() }),
          hours: z.number(),
          comments: z.string(),
          spentOn: z.string(),
          createdOn: z.string(),
          updatedOn: z.string(),
        })),
        totalCount: z.number(),
        fetchedAt: z.string(),
        durationMs: z.number().optional().describe(
          "Method execution duration in milliseconds",
        ),
        collectedBy: z.string().optional().describe(
          "Extension that collected this data",
        ),
      }),
      lifetime: "30m" as const,
      garbageCollection: 5,
    },
    search_results: {
      description: "Search results across issues, projects, and wiki",
      schema: z.object({
        results: z.array(z.object({
          id: z.number(),
          title: z.string(),
          type: z.string(),
          url: z.string(),
          description: z.string(),
          datetime: z.string(),
        })),
        totalCount: z.number(),
        query: z.string(),
        offset: z.number().optional().describe(
          "Offset of the first returned result within totalCount",
        ),
        truncated: z.boolean().optional().describe(
          "True when more matches exist past the returned results",
        ),
        nextOffset: z.number().optional().describe(
          "Offset to pass to continue a truncated search",
        ),
        error: z.string().optional().describe(
          "Why paging stopped early; results hold the pages fetched before it",
        ),
        fetchedAt: z.string(),
        durationMs: z.number().optional().describe(
          "Method execution duration in milliseconds",
        ),
        collectedBy: z.string().optional().describe(
          "Extension that collected this data",
        ),
      }),
      lifetime: "15m" as const,
      garbageCollection: 3,
    },
    issue_categories: {
      description: "Issue categories for a project",
      schema: z.object({
        categories: z.array(z.object({
          id: z.number(),
          project: z.object({ id: z.number(), name: z.string() }),
          name: z.string(),
        })),
        project: z.string(),
        fetchedAt: z.string(),
        durationMs: z.number().optional().describe(
          "Method execution duration in milliseconds",
        ),
        collectedBy: z.string().optional().describe(
          "Extension that collected this data",
        ),
      }),
      lifetime: "1h" as const,
      garbageCollection: 3,
    },
    attachments: {
      description:
        "Every attachment of one issue: ID, file name, size, content type, author, date, " +
        "and (after download_attachments) the data name and status of each, selected or not",
      schema: z.object({
        issueId: z.number(),
        attachments: z.array(z.object({
          id: z.number(),
          filename: z.string(),
          filesize: z.number(),
          contentType: z.string(),
          description: z.string(),
          author: z.object({ id: z.number(), name: z.string() }).nullable(),
          createdOn: z.string(),
          dataName: z.string().nullable().describe(
            "Data name of the file this run stored (attachment file spec); null unless status is downloaded",
          ),
          status: z.enum([
            "listed",
            "not-selected",
            "downloaded",
            "skipped-too-large",
            "failed",
          ]).describe(
            "listed (list_attachments); not-selected, downloaded, " +
              "skipped-too-large or failed (download_attachments)",
          ),
          error: z.string().nullable().describe(
            "Why the download failed (status failed), else null",
          ),
        })),
        filter: z.object({
          attachmentIds: z.array(z.number()).nullable(),
          contentTypePrefix: z.string().nullable(),
          maxBytes: z.number(),
        }).nullable().describe(
          "Selection download_attachments used; null for list_attachments",
        ),
        fetchedAt: z.string(),
        durationMs: z.number().optional().describe(
          "Method execution duration in milliseconds",
        ),
        collectedBy: z.string().optional().describe(
          "Extension that collected this data",
        ),
      }),
      lifetime: "1d" as const,
      garbageCollection: 3,
    },
  },

  // ---------------------------------------------------------------------------
  // Files
  // ---------------------------------------------------------------------------

  files: {
    attachment: {
      description:
        "Content of one issue attachment, named attachment-<issueId>-<attachmentId>",
      contentType: "application/octet-stream",
      lifetime: "1d" as const,
      garbageCollection: 3,
    },
  },

  // ---------------------------------------------------------------------------
  // Methods
  // ---------------------------------------------------------------------------

  methods: {
    // ── Lookup methods (implemented) ──────────────────────────────────────

    list_statuses: {
      description: "List all issue statuses",
      arguments: z.object({}),
      execute: async (_args: Record<string, never>, context: MethodContext) => {
        const startMs = Date.now();
        const { host, apiKey, username } = context.globalArgs;
        const data = await redmineApi<{ issue_statuses: RawStatus[] }>(
          host,
          apiKey,
          "GET",
          "/issue_statuses.json",
          undefined,
          username,
        );

        const statuses = data.issue_statuses.map((s) => ({
          id: s.id,
          name: s.name,
          isClosed: s.is_closed,
        }));

        const handle = await context.writeResource("statuses", "statuses-all", {
          statuses,
          fetchedAt: new Date().toISOString(),
          durationMs: Date.now() - startMs,
          collectedBy: EXTENSION_NAME,
        });

        context.logger.info("Found {count} statuses", {
          count: statuses.length,
        });
        return { dataHandles: [handle] };
      },
    },

    list_trackers: {
      description: "List all trackers",
      arguments: z.object({}),
      execute: async (_args: Record<string, never>, context: MethodContext) => {
        const startMs = Date.now();
        const { host, apiKey, username } = context.globalArgs;
        const data = await redmineApi<{ trackers: RawTracker[] }>(
          host,
          apiKey,
          "GET",
          "/trackers.json",
          undefined,
          username,
        );

        const trackers = data.trackers.map((t) => ({
          id: t.id,
          name: t.name,
          defaultStatus: t.default_status,
          description: t.description,
        }));

        const handle = await context.writeResource("trackers", "trackers-all", {
          trackers,
          fetchedAt: new Date().toISOString(),
          durationMs: Date.now() - startMs,
          collectedBy: EXTENSION_NAME,
        });

        context.logger.info("Found {count} trackers", {
          count: trackers.length,
        });
        return { dataHandles: [handle] };
      },
    },

    list_projects: {
      description: "List all accessible projects",
      arguments: z.object({}),
      execute: async (_args: Record<string, never>, context: MethodContext) => {
        const startMs = Date.now();
        const { host, apiKey, username } = context.globalArgs;
        const rawProjects = await redmineApiPaginated<RawProject>(
          host,
          apiKey,
          "/projects.json",
          "projects",
          undefined,
          undefined,
          username,
        );

        const projects = rawProjects.map((p) => ({
          id: p.id,
          name: p.name,
          identifier: p.identifier,
          description: p.description,
          status: p.status,
          isPublic: p.is_public,
          createdOn: p.created_on,
          updatedOn: p.updated_on,
        }));

        const handle = await context.writeResource("projects", "projects-all", {
          projects,
          fetchedAt: new Date().toISOString(),
          durationMs: Date.now() - startMs,
          collectedBy: EXTENSION_NAME,
        });

        context.logger.info("Found {count} projects", {
          count: projects.length,
        });
        return { dataHandles: [handle] };
      },
    },

    list_users: {
      description:
        "List project memberships (users and groups with their roles)",
      arguments: z.object({
        project: z.string().optional().describe(
          "Project identifier (defaults to global project arg)",
        ),
      }),
      execute: async (
        args: { project?: string },
        context: MethodContext,
      ) => {
        const startMs = Date.now();
        const { host, apiKey, username } = context.globalArgs;
        const project = args.project ?? context.globalArgs.project;
        if (!project) {
          throw new Error(
            "list_users requires a project identifier (pass as argument or set globally)",
          );
        }

        const rawMemberships = await redmineApiPaginated<RawMembership>(
          host,
          apiKey,
          `/projects/${projectSegment(project)}/memberships.json`,
          "memberships",
          undefined,
          undefined,
          username,
        );

        const members = rawMemberships.map((m) => {
          if (m.user) {
            return {
              id: m.user.id,
              name: m.user.name,
              type: "user" as const,
              roles: m.roles,
            };
          }
          return {
            id: m.group!.id,
            name: m.group!.name,
            type: "group" as const,
            roles: m.roles,
          };
        });

        const handle = await context.writeResource(
          "users",
          `users-${project}`,
          {
            members,
            project,
            fetchedAt: new Date().toISOString(),
            durationMs: Date.now() - startMs,
            collectedBy: EXTENSION_NAME,
          },
        );

        context.logger.info("Found {count} members in project {project}", {
          count: members.length,
          project,
        });
        return { dataHandles: [handle] };
      },
    },

    list_custom_fields: {
      description: "List all custom field definitions",
      arguments: z.object({}),
      execute: async (_args: Record<string, never>, context: MethodContext) => {
        const startMs = Date.now();
        const { host, apiKey, username } = context.globalArgs;
        const data = await redmineApi<{ custom_fields: RawCustomField[] }>(
          host,
          apiKey,
          "GET",
          "/custom_fields.json",
          undefined,
          username,
        );

        const customFields = data.custom_fields.map((cf) => ({
          id: cf.id,
          name: cf.name,
          customizedType: cf.customized_type,
          fieldFormat: cf.field_format,
          isRequired: cf.is_required,
          isFilter: cf.is_filter,
          multiple: cf.multiple,
          defaultValue: cf.default_value,
          possibleValues: cf.possible_values ?? [],
          trackers: cf.trackers,
        }));

        const handle = await context.writeResource(
          "custom_fields",
          "custom-fields-all",
          {
            customFields,
            fetchedAt: new Date().toISOString(),
            durationMs: Date.now() - startMs,
            collectedBy: EXTENSION_NAME,
          },
        );

        context.logger.info("Found {count} custom fields", {
          count: customFields.length,
        });
        return { dataHandles: [handle] };
      },
    },

    list_issues: {
      description: "List issues matching filters",
      arguments: z.object({
        project: z.string().optional().describe("Project identifier"),
        trackerId: z.number().optional().describe("Filter by tracker ID"),
        statusId: z.union([
          z.number(),
          z.literal("open"),
          z.literal("closed"),
          z.literal("*"),
        ])
          .optional()
          .describe("Filter by status ID or open/closed/*"),
        assignedToId: z.union([z.number(), z.literal("me")])
          .optional()
          .describe("Filter by assignee ID or 'me'"),
        parentId: z.number().optional().describe("Filter by parent issue ID"),
        limit: z.number().optional().describe(
          "Max results (default 100, max 500)",
        ),
        sort: z.string().optional().describe(
          "Sort field (e.g., 'updated_on:desc')",
        ),
      }),
      execute: async (
        args: {
          project?: string;
          trackerId?: number;
          statusId?: number | "open" | "closed" | "*";
          assignedToId?: number | "me";
          parentId?: number;
          limit?: number;
          sort?: string;
        },
        context: MethodContext,
      ) => {
        const startMs = Date.now();
        const { host, apiKey, username } = context.globalArgs;
        const params: Record<string, string> = {};

        const projectId = args.project ?? context.globalArgs.project;
        if (projectId) {
          params.project_id = projectId;
        }

        if (args.trackerId !== undefined) {
          params.tracker_id = String(args.trackerId);
        }
        if (args.statusId !== undefined) {
          params.status_id = String(args.statusId);
        }
        if (args.assignedToId !== undefined) {
          params.assigned_to_id = String(args.assignedToId);
        }
        if (args.parentId !== undefined) {
          params.parent_id = String(args.parentId);
        }
        if (args.sort !== undefined) {
          params.sort = args.sort;
        }

        const rawIssues = await redmineApiPaginated<RawIssue>(
          host,
          apiKey,
          "/issues.json",
          "issues",
          params,
          args.limit ?? 100,
          username,
        );

        const issues = rawIssues.map(mapIssue);

        // Build instance name from active filters (prefixed to avoid collisions
        // between hyphenated project identifiers and downstream field values)
        const filterParts: string[] = [];
        if (projectId) {
          filterParts.push(`p:${projectId}`);
        }
        if (args.assignedToId !== undefined) {
          filterParts.push(`a:${args.assignedToId}`);
        }
        if (args.statusId !== undefined) {
          filterParts.push(`s:${args.statusId}`);
        }
        if (args.trackerId !== undefined) {
          filterParts.push(`t:${args.trackerId}`);
        }
        if (args.parentId !== undefined) {
          filterParts.push(`parent:${args.parentId}`);
        }
        const instanceName = filterParts.length > 0
          ? filterParts.join("-")
          : "all";

        const handle = await context.writeResource(
          "issues",
          `issues-${instanceName}`,
          {
            issues,
            totalCount: issues.length,
            fetchedAt: new Date().toISOString(),
            durationMs: Date.now() - startMs,
            collectedBy: EXTENSION_NAME,
          },
        );

        context.logger.info("Found {count} issues", { count: issues.length });
        return { dataHandles: [handle] };
      },
    },

    get_issue: {
      description: "Get a single issue with journals and children",
      arguments: z.object({
        issueId: z.number().describe("Issue ID"),
      }),
      execute: async (
        args: { issueId: number },
        context: MethodContext,
      ) => {
        const startMs = Date.now();
        const { host, apiKey, username } = context.globalArgs;
        const data = await redmineApi<{ issue: RawIssue }>(
          host,
          apiKey,
          "GET",
          `/issues/${args.issueId}.json?include=journals,children,relations,watchers`,
          undefined,
          username,
        );

        const issue = mapIssueDetail(data.issue);

        const handle = await context.writeResource(
          "issue_detail",
          `issue-${args.issueId}`,
          {
            ...issue,
            fetchedAt: new Date().toISOString(),
            durationMs: Date.now() - startMs,
            collectedBy: EXTENSION_NAME,
          },
        );

        context.logger.info("Fetched issue {id}", { id: args.issueId });
        return { dataHandles: [handle] };
      },
    },

    create_issue: {
      description: "Create a new issue",
      arguments: z.object({
        subject: z.string().min(1).describe("Issue subject"),
        project: z.string().optional().describe("Project identifier"),
        trackerId: z.number().optional().describe("Tracker ID"),
        statusId: z.number().optional().describe("Status ID"),
        priorityId: z.number().optional().describe("Priority ID"),
        assignedToId: z.number().optional().describe("Assignee user ID"),
        description: z.string().optional().describe("Issue description"),
        parentIssueId: z.number().optional().describe("Parent issue ID"),
        estimatedHours: z.number().optional().describe("Estimated hours"),
        customFields: z.array(z.object({
          id: z.number(),
          value: z.union([z.string(), z.array(z.string())]),
        })).optional().describe("Custom field values"),
      }),
      execute: async (
        args: {
          subject: string;
          project?: string;
          trackerId?: number;
          statusId?: number;
          priorityId?: number;
          assignedToId?: number;
          description?: string;
          parentIssueId?: number;
          estimatedHours?: number;
          customFields?: Array<{
            id: number;
            value: string | string[];
          }>;
        },
        context: MethodContext,
      ) => {
        const startMs = Date.now();
        const { host, apiKey, username } = context.globalArgs;

        // Build payload with only defined fields
        const project = args.project ?? context.globalArgs.project;
        if (!project) {
          throw new Error(
            "create_issue requires a project identifier (pass as argument or set globally)",
          );
        }
        const issuePayload: Record<string, unknown> = {
          project_id: project,
          subject: args.subject,
        };
        if (args.trackerId !== undefined) {
          issuePayload.tracker_id = args.trackerId;
        }
        if (args.description !== undefined) {
          issuePayload.description = args.description;
        }
        if (args.assignedToId !== undefined) {
          issuePayload.assigned_to_id = args.assignedToId;
        }
        if (args.statusId !== undefined) {
          issuePayload.status_id = args.statusId;
        }
        if (args.priorityId !== undefined) {
          issuePayload.priority_id = args.priorityId;
        }
        if (args.parentIssueId !== undefined) {
          issuePayload.parent_issue_id = args.parentIssueId;
        }
        if (args.estimatedHours !== undefined) {
          issuePayload.estimated_hours = args.estimatedHours;
        }
        if (args.customFields !== undefined) {
          issuePayload.custom_fields = args.customFields;
        }

        const data = await redmineApi<{ issue: RawIssue }>(
          host,
          apiKey,
          "POST",
          "/issues.json",
          { issue: issuePayload },
          username,
        );

        const issue = mapIssueDetail(data.issue);

        const handle = await context.writeResource(
          "issue_detail",
          `issue-${data.issue.id}`,
          {
            ...issue,
            fetchedAt: new Date().toISOString(),
            durationMs: Date.now() - startMs,
            collectedBy: EXTENSION_NAME,
          },
        );

        context.logger.info("Created issue {id}", { id: data.issue.id });
        return { dataHandles: [handle] };
      },
    },

    update_issue: {
      description: "Update an existing issue",
      arguments: z.object({
        issueId: z.number().describe("Issue ID to update"),
        subject: z.string().optional().describe("New subject"),
        trackerId: z.number().optional().describe("New tracker ID"),
        statusId: z.number().optional().describe("New status ID"),
        priorityId: z.number().optional().describe("New priority ID"),
        assignedToId: z.number().nullable().optional().describe(
          "New assignee user ID (null to unassign)",
        ),
        description: z.string().optional().describe("New description"),
        parentIssueId: z.number().optional().describe("New parent issue ID"),
        estimatedHours: z.number().optional().describe("New estimated hours"),
        doneRatio: z.number().optional().describe("Percent done (0-100)"),
        dueDate: z.string().optional().describe(
          "Updated due date (YYYY-MM-DD)",
        ),
        notes: z.string().optional().describe("Journal note to add"),
        customFields: z.array(z.object({
          id: z.number(),
          value: z.union([z.string(), z.array(z.string())]),
        })).optional().describe("Custom field values to update"),
      }),
      execute: async (
        args: {
          issueId: number;
          subject?: string;
          statusId?: number;
          trackerId?: number;
          priorityId?: number;
          assignedToId?: number | null;
          description?: string;
          parentIssueId?: number;
          estimatedHours?: number;
          doneRatio?: number;
          dueDate?: string;
          notes?: string;
          customFields?: Array<{
            id: number;
            value: string | string[];
          }>;
        },
        context: MethodContext,
      ) => {
        const startMs = Date.now();
        const { host, apiKey, username } = context.globalArgs;

        // Build update payload with only defined fields
        const issuePayload: Record<string, unknown> = {};
        if (args.statusId !== undefined) {
          issuePayload.status_id = args.statusId;
        }
        if (args.subject !== undefined) {
          issuePayload.subject = args.subject;
        }
        if (args.description !== undefined) {
          issuePayload.description = args.description;
        }
        if (args.assignedToId !== undefined) {
          // Redmine API expects "" to clear the assignee
          issuePayload.assigned_to_id = args.assignedToId === null
            ? ""
            : args.assignedToId;
        }
        if (args.notes !== undefined) {
          issuePayload.notes = args.notes;
        }
        if (args.doneRatio !== undefined) {
          issuePayload.done_ratio = args.doneRatio;
        }
        if (args.dueDate !== undefined) {
          issuePayload.due_date = args.dueDate;
        }
        if (args.trackerId !== undefined) {
          issuePayload.tracker_id = args.trackerId;
        }
        if (args.priorityId !== undefined) {
          issuePayload.priority_id = args.priorityId;
        }
        if (args.parentIssueId !== undefined) {
          issuePayload.parent_issue_id = args.parentIssueId;
        }
        if (args.estimatedHours !== undefined) {
          issuePayload.estimated_hours = args.estimatedHours;
        }
        if (args.customFields !== undefined) {
          issuePayload.custom_fields = args.customFields;
        }

        // PUT returns 204 No Content
        await redmineApi(
          host,
          apiKey,
          "PUT",
          `/issues/${args.issueId}.json`,
          { issue: issuePayload },
          username,
        );

        // Re-fetch the updated issue
        const data = await redmineApi<{ issue: RawIssue }>(
          host,
          apiKey,
          "GET",
          `/issues/${args.issueId}.json?include=journals,children,relations,watchers`,
          undefined,
          username,
        );

        const issue = mapIssueDetail(data.issue);

        const handle = await context.writeResource(
          "issue_detail",
          `issue-${args.issueId}`,
          {
            ...issue,
            fetchedAt: new Date().toISOString(),
            durationMs: Date.now() - startMs,
            collectedBy: EXTENSION_NAME,
          },
        );

        context.logger.info("Updated issue {id}", { id: args.issueId });
        return { dataHandles: [handle] };
      },
    },

    delete_issue: {
      description: "Delete an issue",
      arguments: z.object({
        issueId: z.number().describe("Issue ID to delete"),
      }),
      execute: async (
        args: { issueId: number },
        context: MethodContext,
      ) => {
        const { host, apiKey, username } = context.globalArgs;
        await redmineApi(
          host,
          apiKey,
          "DELETE",
          `/issues/${args.issueId}.json`,
          undefined,
          username,
        );
        context.logger.info("Deleted issue {id}", { id: args.issueId });
        return { dataHandles: [] };
      },
    },

    list_relations: {
      description: "List relations for an issue",
      arguments: z.object({
        issueId: z.number().describe("Issue ID"),
      }),
      execute: async (
        args: { issueId: number },
        context: MethodContext,
      ) => {
        const startMs = Date.now();
        const { host, apiKey, username } = context.globalArgs;
        const data = await redmineApi<{
          relations: Array<{
            id: number;
            issue_id: number;
            issue_to_id: number;
            relation_type: string;
            delay: number | null;
          }>;
        }>(
          host,
          apiKey,
          "GET",
          `/issues/${args.issueId}/relations.json`,
          undefined,
          username,
        );

        const relations = data.relations.map((r) => ({
          id: r.id,
          issueId: r.issue_id,
          issueToId: r.issue_to_id,
          relationType: r.relation_type,
          delay: r.delay,
        }));

        const handle = await context.writeResource(
          "relations",
          `relations-${args.issueId}`,
          {
            relations,
            issueId: args.issueId,
            fetchedAt: new Date().toISOString(),
            durationMs: Date.now() - startMs,
            collectedBy: EXTENSION_NAME,
          },
        );

        context.logger.info("Found {count} relations for issue {id}", {
          count: relations.length,
          id: args.issueId,
        });
        return { dataHandles: [handle] };
      },
    },

    create_relation: {
      description: "Create a relation between two issues",
      arguments: z.object({
        issueId: z.number().describe("Source issue ID"),
        issueToId: z.number().describe("Target issue ID"),
        relationType: z.enum([
          "relates",
          "duplicates",
          "duplicated",
          "blocks",
          "blocked",
          "precedes",
          "follows",
          "copied_to",
          "copied_from",
        ]).describe("Relation type"),
        delay: z.number().optional().describe(
          "Delay in days (for precedes/follows)",
        ),
      }),
      execute: async (
        args: {
          issueId: number;
          issueToId: number;
          relationType: string;
          delay?: number;
        },
        context: MethodContext,
      ) => {
        const { host, apiKey, username } = context.globalArgs;
        const payload: Record<string, unknown> = {
          issue_to_id: args.issueToId,
          relation_type: args.relationType,
        };
        if (args.delay !== undefined) payload.delay = args.delay;

        await redmineApi<{
          relation: {
            id: number;
            issue_id: number;
            issue_to_id: number;
            relation_type: string;
            delay: number | null;
          };
        }>(
          host,
          apiKey,
          "POST",
          `/issues/${args.issueId}/relations.json`,
          { relation: payload },
          username,
        );

        context.logger.info("Created {type} relation from {from} to {to}", {
          type: args.relationType,
          from: args.issueId,
          to: args.issueToId,
        });
        return { dataHandles: [] };
      },
    },

    delete_relation: {
      description: "Delete a relation",
      arguments: z.object({
        relationId: z.number().describe("Relation ID to delete"),
      }),
      execute: async (
        args: { relationId: number },
        context: MethodContext,
      ) => {
        const { host, apiKey, username } = context.globalArgs;
        await redmineApi(
          host,
          apiKey,
          "DELETE",
          `/relations/${args.relationId}.json`,
          undefined,
          username,
        );
        context.logger.info("Deleted relation {id}", { id: args.relationId });
        return { dataHandles: [] };
      },
    },

    list_versions: {
      description: "List project versions (milestones/sprints)",
      arguments: z.object({
        project: z.string().optional().describe(
          "Project identifier (defaults to global project arg)",
        ),
      }),
      execute: async (
        args: { project?: string },
        context: MethodContext,
      ) => {
        const startMs = Date.now();
        const { host, apiKey, username } = context.globalArgs;
        const project = args.project ?? context.globalArgs.project;
        if (!project) {
          throw new Error(
            "list_versions requires a project identifier (pass as argument or set globally)",
          );
        }

        interface RawVersion {
          id: number;
          project: { id: number; name: string };
          name: string;
          description: string;
          status: string;
          due_date: string | null;
          sharing: string;
          wiki_page_title: string | null;
          created_on: string;
          updated_on: string;
        }

        const data = await redmineApi<{ versions: RawVersion[] }>(
          host,
          apiKey,
          "GET",
          `/projects/${projectSegment(project)}/versions.json`,
          undefined,
          username,
        );

        const versions = data.versions.map((v) => ({
          id: v.id,
          project: v.project,
          name: v.name,
          description: v.description,
          status: v.status,
          dueDate: v.due_date,
          sharing: v.sharing,
          wikiPageTitle: v.wiki_page_title,
          createdOn: v.created_on,
          updatedOn: v.updated_on,
        }));

        const handle = await context.writeResource(
          "versions",
          `versions-${project}`,
          {
            versions,
            fetchedAt: new Date().toISOString(),
            durationMs: Date.now() - startMs,
            collectedBy: EXTENSION_NAME,
          },
        );

        context.logger.info("Found {count} versions in project {project}", {
          count: versions.length,
          project,
        });
        return { dataHandles: [handle] };
      },
    },

    list_time_entries: {
      description: "List time entries, optionally filtered by issue or project",
      arguments: z.object({
        issueId: z.number().optional().describe("Filter by issue ID"),
        project: z.string().optional().describe(
          "Filter by project identifier",
        ),
        userId: z.number().optional().describe("Filter by user ID"),
        from: z.string().refine(isIsoDate, "from must be a YYYY-MM-DD date")
          .optional().describe("Start date (YYYY-MM-DD)"),
        to: z.string().refine(isIsoDate, "to must be a YYYY-MM-DD date")
          .optional().describe("End date (YYYY-MM-DD)"),
        limit: z.number().optional().describe(
          "Max results (default 100, max 500)",
        ),
      }),
      execute: async (
        args: {
          issueId?: number;
          project?: string;
          userId?: number;
          from?: string;
          to?: string;
          limit?: number;
        },
        context: MethodContext,
      ) => {
        const startMs = Date.now();
        const { host, apiKey, username } = context.globalArgs;
        const params: Record<string, string> = {};
        if (args.issueId !== undefined) {
          params.issue_id = String(args.issueId);
        }
        if (args.project !== undefined) {
          params.project_id = args.project;
        }
        if (args.userId !== undefined) params.user_id = String(args.userId);
        if (args.from !== undefined) params.from = args.from;
        if (args.to !== undefined) params.to = args.to;

        const rawEntries = await redmineApiPaginated<{
          id: number;
          project: { id: number; name: string };
          issue?: { id: number };
          user: { id: number; name: string };
          activity: { id: number; name: string };
          hours: number;
          comments: string;
          spent_on: string;
          created_on: string;
          updated_on: string;
        }>(
          host,
          apiKey,
          "/time_entries.json",
          "time_entries",
          params,
          args.limit ?? 100,
          username,
        );

        const timeEntries = rawEntries.map((e) => ({
          id: e.id,
          project: e.project,
          issue: e.issue,
          user: e.user,
          activity: e.activity,
          hours: e.hours,
          comments: e.comments,
          spentOn: e.spent_on,
          createdOn: e.created_on,
          updatedOn: e.updated_on,
        }));

        // Every filter is in the name (prefixed, like list_issues), so runs
        // with different filters do not overwrite each other.
        const filterParts: string[] = [];
        if (args.issueId !== undefined) filterParts.push(`i:${args.issueId}`);
        if (args.project !== undefined) filterParts.push(`p:${args.project}`);
        if (args.userId !== undefined) filterParts.push(`u:${args.userId}`);
        if (args.from !== undefined) filterParts.push(`from:${args.from}`);
        if (args.to !== undefined) filterParts.push(`to:${args.to}`);
        const instanceName = filterParts.length > 0
          ? filterParts.join("-")
          : "all";

        const handle = await context.writeResource(
          "time_entries",
          `time-entries-${instanceName}`,
          {
            timeEntries,
            totalCount: timeEntries.length,
            fetchedAt: new Date().toISOString(),
            durationMs: Date.now() - startMs,
            collectedBy: EXTENSION_NAME,
          },
        );

        context.logger.info("Found {count} time entries", {
          count: timeEntries.length,
        });
        return { dataHandles: [handle] };
      },
    },

    log_time: {
      description: "Log time spent on an issue",
      arguments: z.object({
        issueId: z.number().describe("Issue ID"),
        hours: z.number().describe("Hours spent"),
        activityId: z.number().optional().describe("Activity ID"),
        comments: z.string().optional().describe("Comment"),
        spentOn: z.string().optional().describe(
          "Date spent (YYYY-MM-DD, defaults to today)",
        ),
      }),
      execute: async (
        args: {
          issueId: number;
          hours: number;
          activityId?: number;
          comments?: string;
          spentOn?: string;
        },
        context: MethodContext,
      ) => {
        const { host, apiKey, username } = context.globalArgs;
        const payload: Record<string, unknown> = {
          issue_id: args.issueId,
          hours: args.hours,
        };
        if (args.activityId !== undefined) {
          payload.activity_id = args.activityId;
        }
        if (args.comments !== undefined) payload.comments = args.comments;
        if (args.spentOn !== undefined) payload.spent_on = args.spentOn;

        await redmineApi<{
          time_entry: {
            id: number;
            project: { id: number; name: string };
            issue: { id: number };
            user: { id: number; name: string };
            activity: { id: number; name: string };
            hours: number;
            comments: string;
            spent_on: string;
            created_on: string;
            updated_on: string;
          };
        }>(
          host,
          apiKey,
          "POST",
          "/time_entries.json",
          { time_entry: payload },
          username,
        );

        context.logger.info("Logged {hours}h on issue {id}", {
          hours: args.hours,
          id: args.issueId,
        });
        return { dataHandles: [] };
      },
    },

    add_watcher: {
      description: "Add a watcher to an issue",
      arguments: z.object({
        issueId: z.number().describe("Issue ID"),
        userId: z.number().describe("User ID to add as watcher"),
      }),
      execute: async (
        args: { issueId: number; userId: number },
        context: MethodContext,
      ) => {
        const { host, apiKey, username } = context.globalArgs;
        await redmineApi(
          host,
          apiKey,
          "POST",
          `/issues/${args.issueId}/watchers.json`,
          { user_id: args.userId },
          username,
        );
        context.logger.info("Added watcher {userId} to issue {issueId}", {
          userId: args.userId,
          issueId: args.issueId,
        });
        return { dataHandles: [] };
      },
    },

    remove_watcher: {
      description: "Remove a watcher from an issue",
      arguments: z.object({
        issueId: z.number().describe("Issue ID"),
        userId: z.number().describe("User ID to remove as watcher"),
      }),
      execute: async (
        args: { issueId: number; userId: number },
        context: MethodContext,
      ) => {
        const { host, apiKey, username } = context.globalArgs;
        await redmineApi(
          host,
          apiKey,
          "DELETE",
          `/issues/${args.issueId}/watchers/${args.userId}.json`,
          undefined,
          username,
        );
        context.logger.info("Removed watcher {userId} from issue {issueId}", {
          userId: args.userId,
          issueId: args.issueId,
        });
        return { dataHandles: [] };
      },
    },

    search: {
      description:
        "Search across issues, projects, and wiki pages. Pages through Redmine's 100-per-request cap with offset until limit results are collected; truncated says whether more matches remain.",
      arguments: z.object({
        query: z.string().min(1, "query must not be empty").describe(
          "Search query",
        ),
        project: z.string().optional().describe(
          "Scope search to project identifier",
        ),
        limit: z.number().int().min(1).max(5000).optional().describe(
          "Max results (default 25, max 5000); fetched 100 per request",
        ),
        offset: z.number().int().min(0).optional().describe(
          "Skip this many matches before collecting results (default 0)",
        ),
        titlesOnly: z.boolean().optional().describe(
          "Match the query against titles only",
        ),
        allWords: z.boolean().optional().describe(
          "Require every word of the query (Redmine default true); false matches any word",
        ),
        openIssuesOnly: z.boolean().optional().describe(
          "Return only open issues",
        ),
        types: z.array(z.enum(SEARCH_TYPES)).min(1).optional().describe(
          "Result types to search; omitted = every type Redmine searches by default. With project set, Redmine drops projects from the list, and searches every type if nothing else is left",
        ),
      }),
      execute: async (
        args: {
          query: string;
          project?: string;
          limit?: number;
          offset?: number;
        } & SearchFilters,
        context: MethodContext,
      ) => {
        const startMs = Date.now();
        const { host, apiKey, username } = context.globalArgs;
        const baseParams = new URLSearchParams({ q: args.query });
        // Redmine treats any non-blank flag value as true ("0" included), so
        // a false titles_only/open_issues is sent by leaving it out (their
        // default is off), and a false all_words (default on) by an empty
        // value, which is what Redmine's own search form sends.
        if (args.titlesOnly === true) baseParams.set("titles_only", "1");
        if (args.openIssuesOnly === true) baseParams.set("open_issues", "1");
        if (args.allWords !== undefined) {
          baseParams.set("all_words", args.allWords ? "1" : "");
        }
        for (const t of args.types ?? []) {
          baseParams.set(t, "1");
        }

        const basePath = args.project
          ? `/projects/${projectSegment(args.project)}/search.json`
          : "/search.json";

        type SearchResult = {
          id: number;
          title: string;
          type: string;
          url: string;
          description: string;
          datetime: string;
        };
        const cap = args.limit ?? 25;
        const startOffset = args.offset ?? 0;
        const results: SearchResult[] = [];
        let totalCount = 0;
        let offset = startOffset;
        let pageError: string | undefined;
        let stalled = false;
        let previousFirstKey: string | undefined;
        let previousTotal: number | undefined;
        const resultKey = (r: SearchResult) => `${r.type}:${r.id}:${r.url}`;
        const seen = new Set<string>();
        // Position just past the last match consumed, duplicates included:
        // where a resumed search continues.
        let nextPosition = startOffset;
        while (results.length < cap) {
          const params = new URLSearchParams(baseParams);
          params.set("offset", String(offset));
          // Always ask for a full page and trim locally: a small final page is
          // easily filled with repeats by a few new matches, which would look
          // like a server that ignores offset.
          params.set("limit", "100");
          // null for a 204, which a search GET should never return.
          let data: { results?: SearchResult[]; total_count?: number } | null;
          try {
            data = await redmineApi<{
              results: SearchResult[];
              total_count: number;
            }>(
              host,
              apiKey,
              "GET",
              `${basePath}?${params}`,
              undefined,
              username,
            );
          } catch (e) {
            // With nothing collected there is nothing to keep: fail the run.
            // After that, a transport, server or rate-limit failure keeps the
            // pages already fetched (a long search can run for an hour) and
            // says where to resume.
            if (results.length === 0) throw e;
            // A client error (bad request, lost permission) would fail again
            // on resume, so it fails the run too.
            if (
              e instanceof RedmineApiError && e.status >= 400 &&
              e.status < 500 && e.status !== 429
            ) {
              throw e;
            }
            pageError = e instanceof Error ? e.message : String(e);
            break;
          }
          // A bodyless response, or one whose results are not a list of objects, says
          // nothing about the matches: treat it as a failed page, not as the
          // end of the results.
          if (
            data === null ||
            (data.results != null &&
              (!Array.isArray(data.results) ||
                data.results.some((r) => r === null || typeof r !== "object")))
          ) {
            const message = data === null
              ? `Redmine returned no body for ${basePath} at offset ${offset}`
              : `Redmine returned results that are not a list of results for ${basePath} at offset ${offset}`;
            if (results.length === 0) throw new Error(message);
            pageError = message;
            break;
          }
          const page = data.results ?? [];
          const total = data.total_count;
          const reportedTotal = typeof total === "number";
          // Redmine always sends total_count. If a proxy drops it, count what
          // has been seen, plus one while pages come back full, so paging goes
          // on and truncated says more may remain.
          totalCount = typeof total === "number"
            ? total
            : offset + page.length + (page.length >= 100 ? 1 : 0);
          // Redmine lists newest first, so a match added between pages shifts
          // the rest forward one place and the next page repeats a result
          // already collected; that repeat is dropped. (A match removed
          // between pages shifts them back and one is skipped, which the API
          // gives no way to detect.)
          const pageStart = offset;
          const before = results.length;
          for (const [i, r] of page.entries()) {
            if (results.length >= cap) break;
            nextPosition = offset + i + 1;
            const key = resultKey(r);
            if (seen.has(key)) continue;
            seen.add(key);
            results.push(r);
          }
          offset += page.length;
          // A page with nothing new ends the loop rather than spinning to the
          // cap. Repeats alone can come from new matches arriving between
          // requests; nextPosition already points past them, so the search
          // can resume. A stall is an empty page, or one that starts with the
          // same result as the page before with an unchanged total (a server
          // that ignores offset; exactly 100 new matches would also shift the
          // first result into place, but they raise the total), while matches
          // remain: resuming would get the same page again, so
          // say so and offer no resume point.
          const firstKey = page.length > 0 ? resultKey(page[0]) : undefined;
          // Without a reported total the made-up one grows every page, so
          // only the first result can show that offset was ignored.
          const repeatsPrevious = firstKey !== undefined &&
            firstKey === previousFirstKey &&
            (!reportedTotal || totalCount === previousTotal);
          previousFirstKey = firstKey;
          previousTotal = totalCount;
          if (results.length === before) {
            if (
              (page.length === 0 || repeatsPrevious) && pageStart < totalCount
            ) {
              stalled = true;
              pageError =
                `Redmine returned no new results at offset ${pageStart} although it reports ${totalCount} matches`;
            }
            break;
          }
          if (offset >= totalCount) break;
        }

        const truncated = pageError !== undefined ||
          nextPosition < totalCount;
        if (stalled) {
          context.logger.warn(
            "Search for '{query}' stopped after {count} results: {error}; resuming would return the same page",
            { query: args.query, count: results.length, error: pageError },
          );
        } else if (pageError !== undefined) {
          context.logger.warn(
            "Search for '{query}' stopped after {count} results: {error}; rerun with offset {next} to continue",
            {
              query: args.query,
              count: results.length,
              error: pageError,
              next: nextPosition,
            },
          );
        }
        const handle = await context.writeResource(
          "search_results",
          await searchDataName(
            args.query,
            args.project,
            args,
            args.offset,
          ),
          {
            results,
            totalCount,
            query: args.query,
            offset: startOffset,
            truncated,
            nextOffset: truncated && !stalled ? nextPosition : undefined,
            error: pageError,
            fetchedAt: new Date().toISOString(),
            durationMs: Date.now() - startMs,
            collectedBy: EXTENSION_NAME,
          },
        );

        context.logger.info(
          "Search for '{query}' returned {count} of {total} results",
          { query: args.query, count: results.length, total: totalCount },
        );
        return { dataHandles: [handle] };
      },
    },

    get_version: {
      description: "Get a single version by ID",
      arguments: z.object({
        versionId: z.number().describe("Version ID"),
      }),
      execute: async (
        args: { versionId: number },
        context: MethodContext,
      ) => {
        const startMs = Date.now();
        const { host, apiKey, username } = context.globalArgs;

        interface RawVersion {
          id: number;
          project: { id: number; name: string };
          name: string;
          description: string;
          status: string;
          due_date: string | null;
          sharing: string;
          wiki_page_title: string | null;
          created_on: string;
          updated_on: string;
        }

        const data = await redmineApi<{ version: RawVersion }>(
          host,
          apiKey,
          "GET",
          `/versions/${args.versionId}.json`,
          undefined,
          username,
        );

        const v = data.version;
        const version = {
          id: v.id,
          project: v.project,
          name: v.name,
          description: v.description,
          status: v.status,
          dueDate: v.due_date,
          sharing: v.sharing,
          wikiPageTitle: v.wiki_page_title,
          createdOn: v.created_on,
          updatedOn: v.updated_on,
        };

        const handle = await context.writeResource(
          "versions",
          `version-${args.versionId}`,
          {
            versions: [version],
            fetchedAt: new Date().toISOString(),
            durationMs: Date.now() - startMs,
            collectedBy: EXTENSION_NAME,
          },
        );

        context.logger.info("Fetched version {id}", { id: args.versionId });
        return { dataHandles: [handle] };
      },
    },

    create_version: {
      description: "Create a project version (milestone/sprint)",
      arguments: z.object({
        project: z.string().optional().describe(
          "Project identifier (defaults to global project arg)",
        ),
        name: z.string().describe("Version name"),
        description: z.string().optional().describe("Description"),
        status: z.enum(["open", "locked", "closed"]).optional().describe(
          "Version status",
        ),
        dueDate: z.string().optional().describe("Due date (YYYY-MM-DD)"),
        sharing: z.enum([
          "none",
          "descendants",
          "hierarchy",
          "tree",
          "system",
        ]).optional().describe("Sharing scope"),
        wikiPageTitle: z.string().optional().describe("Wiki page title"),
      }),
      execute: async (
        args: {
          project?: string;
          name: string;
          description?: string;
          status?: string;
          dueDate?: string;
          sharing?: string;
          wikiPageTitle?: string;
        },
        context: MethodContext,
      ) => {
        const startMs = Date.now();
        const { host, apiKey, username } = context.globalArgs;
        const project = args.project ?? context.globalArgs.project;
        if (!project) {
          throw new Error(
            "create_version requires a project identifier (pass as argument or set globally)",
          );
        }

        const payload: Record<string, unknown> = { name: args.name };
        if (args.description !== undefined) {
          payload.description = args.description;
        }
        if (args.status !== undefined) payload.status = args.status;
        if (args.dueDate !== undefined) payload.due_date = args.dueDate;
        if (args.sharing !== undefined) payload.sharing = args.sharing;
        if (args.wikiPageTitle !== undefined) {
          payload.wiki_page_title = args.wikiPageTitle;
        }

        const data = await redmineApi<{
          version: {
            id: number;
            project: { id: number; name: string };
            name: string;
            description: string;
            status: string;
            due_date: string | null;
            sharing: string;
            wiki_page_title: string | null;
            created_on: string;
            updated_on: string;
          };
        }>(
          host,
          apiKey,
          "POST",
          `/projects/${projectSegment(project)}/versions.json`,
          { version: payload },
          username,
        );

        const v = data.version;
        const version = {
          id: v.id,
          project: v.project,
          name: v.name,
          description: v.description,
          status: v.status,
          dueDate: v.due_date,
          sharing: v.sharing,
          wikiPageTitle: v.wiki_page_title,
          createdOn: v.created_on,
          updatedOn: v.updated_on,
        };

        const handle = await context.writeResource(
          "versions",
          `version-${v.id}`,
          {
            versions: [version],
            fetchedAt: new Date().toISOString(),
            durationMs: Date.now() - startMs,
            collectedBy: EXTENSION_NAME,
          },
        );

        context.logger.info("Created version {name} ({id})", {
          name: v.name,
          id: v.id,
        });
        return { dataHandles: [handle] };
      },
    },

    update_version: {
      description: "Update a version",
      arguments: z.object({
        versionId: z.number().describe("Version ID"),
        name: z.string().optional().describe("New name"),
        description: z.string().optional().describe("New description"),
        status: z.enum(["open", "locked", "closed"]).optional().describe(
          "New status",
        ),
        dueDate: z.string().optional().describe("New due date (YYYY-MM-DD)"),
        sharing: z.enum([
          "none",
          "descendants",
          "hierarchy",
          "tree",
          "system",
        ]).optional().describe("New sharing scope"),
        wikiPageTitle: z.string().optional().describe("New wiki page title"),
      }),
      execute: async (
        args: {
          versionId: number;
          name?: string;
          description?: string;
          status?: string;
          dueDate?: string;
          sharing?: string;
          wikiPageTitle?: string;
        },
        context: MethodContext,
      ) => {
        const { host, apiKey, username } = context.globalArgs;
        const payload: Record<string, unknown> = {};
        if (args.name !== undefined) payload.name = args.name;
        if (args.description !== undefined) {
          payload.description = args.description;
        }
        if (args.status !== undefined) payload.status = args.status;
        if (args.dueDate !== undefined) payload.due_date = args.dueDate;
        if (args.sharing !== undefined) payload.sharing = args.sharing;
        if (args.wikiPageTitle !== undefined) {
          payload.wiki_page_title = args.wikiPageTitle;
        }

        await redmineApi(
          host,
          apiKey,
          "PUT",
          `/versions/${args.versionId}.json`,
          { version: payload },
          username,
        );

        context.logger.info("Updated version {id}", { id: args.versionId });
        return { dataHandles: [] };
      },
    },

    delete_version: {
      description: "Delete a version",
      arguments: z.object({
        versionId: z.number().describe("Version ID to delete"),
      }),
      execute: async (
        args: { versionId: number },
        context: MethodContext,
      ) => {
        const { host, apiKey, username } = context.globalArgs;
        await redmineApi(
          host,
          apiKey,
          "DELETE",
          `/versions/${args.versionId}.json`,
          undefined,
          username,
        );
        context.logger.info("Deleted version {id}", { id: args.versionId });
        return { dataHandles: [] };
      },
    },

    update_journal: {
      description: "Update a journal entry's notes",
      arguments: z.object({
        journalId: z.number().describe("Journal ID"),
        notes: z.string().describe("Updated notes content"),
        privateNotes: z.boolean().optional().describe(
          "Mark notes as private",
        ),
      }),
      execute: async (
        args: { journalId: number; notes: string; privateNotes?: boolean },
        context: MethodContext,
      ) => {
        const { host, apiKey, username } = context.globalArgs;
        const payload: Record<string, unknown> = { notes: args.notes };
        if (args.privateNotes !== undefined) {
          payload.private_notes = args.privateNotes;
        }

        await redmineApi(
          host,
          apiKey,
          "PUT",
          `/journals/${args.journalId}.json`,
          { journal: payload },
          username,
        );

        context.logger.info("Updated journal {id}", { id: args.journalId });
        return { dataHandles: [] };
      },
    },

    list_issue_categories: {
      description: "List issue categories for a project",
      arguments: z.object({
        project: z.string().optional().describe(
          "Project identifier (defaults to global project arg)",
        ),
      }),
      execute: async (
        args: { project?: string },
        context: MethodContext,
      ) => {
        const startMs = Date.now();
        const { host, apiKey, username } = context.globalArgs;
        const project = args.project ?? context.globalArgs.project;
        if (!project) {
          throw new Error(
            "list_issue_categories requires a project identifier (pass as argument or set globally)",
          );
        }

        const data = await redmineApi<{
          issue_categories: Array<{
            id: number;
            project: { id: number; name: string };
            name: string;
          }>;
        }>(
          host,
          apiKey,
          "GET",
          `/projects/${projectSegment(project)}/issue_categories.json`,
          undefined,
          username,
        );

        const categories = data.issue_categories;

        const handle = await context.writeResource(
          "issue_categories",
          `issue-categories-${project}`,
          {
            categories,
            project,
            fetchedAt: new Date().toISOString(),
            durationMs: Date.now() - startMs,
            collectedBy: EXTENSION_NAME,
          },
        );

        context.logger.info("Found {count} categories in project {project}", {
          count: categories.length,
          project,
        });
        return { dataHandles: [handle] };
      },
    },

    upload_file: {
      description:
        "Upload a file and attach it to an issue (two-step: upload binary, then attach token)",
      arguments: z.object({
        issueId: z.number().describe("Issue ID to attach the file to"),
        filePath: z.string().min(1).refine(
          (p) => !p.startsWith("/") && !p.startsWith("~") && !p.includes(".."),
          "Only relative paths without '..', '~', or absolute prefixes are allowed",
        ).describe("Local file path to upload (relative to working directory)"),
        filename: z.string().optional().describe(
          "Filename for the attachment (defaults to basename of filePath)",
        ),
        description: z.string().optional().describe(
          "Attachment description",
        ),
        contentType: z.string().optional().describe(
          "MIME type (auto-detected from filename if omitted)",
        ),
      }),
      execute: async (
        args: {
          issueId: number;
          filePath: string;
          filename?: string;
          description?: string;
          contentType?: string;
        },
        context: MethodContext,
      ) => {
        const { host, apiKey, username } = context.globalArgs;
        const fileName = args.filename ??
          args.filePath.split("/").pop() ??
          "attachment";

        // Step 1: Upload binary
        const fileData = await Deno.readFile(args.filePath).catch((e) => {
          throw new Error(
            `Failed to read attachment file "${args.filePath}" for issue ${args.issueId}: ${
              e instanceof Error ? e.message : String(e)
            }`,
            { cause: e },
          );
        });
        const params = new URLSearchParams();
        params.set("filename", fileName);
        if (args.contentType) params.set("content_type", args.contentType);

        const headers: Record<string, string> = {
          "X-Redmine-API-Key": apiKey,
          "Content-Type": "application/octet-stream",
        };
        if (username) headers["X-Redmine-Username"] = username;

        let uploadResp: Response;
        try {
          uploadResp = await redmineFetch(
            `${host}/uploads.json?${params}`,
            { method: "POST", headers, body: fileData },
            { makeSignal: () => AbortSignal.timeout(UPLOAD_TIMEOUT_MS) },
          );
        } catch (e) {
          throw new Error(
            `Failed to upload "${fileName}" to ${host} for issue ${args.issueId}: ${
              e instanceof Error ? e.message : String(e)
            }`,
            { cause: e },
          );
        }

        if (!uploadResp.ok) {
          let detail = "";
          try {
            const data = await uploadResp.json();
            if (data.errors && Array.isArray(data.errors)) {
              detail = `: ${data.errors.join("; ")}`;
            }
          } catch {
            // Response body may not be JSON
          }
          throw new Error(
            `Failed to upload "${fileName}" to ${host} for issue ${args.issueId} (${uploadResp.status})${detail}`,
          );
        }

        const uploadData = (await uploadResp.json()) as {
          upload: { id: number; token: string };
        };
        const token = uploadData.upload.token;

        // Step 2: Attach to issue
        const attachment: Record<string, string> = {
          token,
          filename: fileName,
        };
        if (args.description) attachment.description = args.description;
        if (args.contentType) attachment.content_type = args.contentType;

        await redmineApi(
          host,
          apiKey,
          "PUT",
          `/issues/${args.issueId}.json`,
          { issue: { uploads: [attachment] } },
          username,
        );

        context.logger.info("Attached {filename} to issue {id}", {
          filename: fileName,
          id: args.issueId,
        });
        return { dataHandles: [] };
      },
    },

    list_attachments: {
      description:
        "List the attachments of an issue (ID, file name, size, content type, author, date). Read-only",
      arguments: z.object({
        issueId: z.number().int().positive().describe("Issue ID"),
      }),
      execute: async (
        args: { issueId: number },
        context: MethodContext,
      ) => {
        const startMs = Date.now();
        const { host, apiKey, username } = context.globalArgs;
        const attachments = await fetchAttachments(
          host,
          apiKey,
          args.issueId,
          username,
        );
        const handle = await context.writeResource(
          "attachments",
          attachmentsResourceName(args.issueId),
          {
            issueId: args.issueId,
            attachments,
            filter: null,
            fetchedAt: new Date().toISOString(),
            durationMs: Date.now() - startMs,
            collectedBy: EXTENSION_NAME,
          },
        );
        context.logger.info("Issue {id} has {count} attachments", {
          id: args.issueId,
          count: attachments.length,
        });
        return { dataHandles: [handle] };
      },
    },

    download_attachments: {
      description:
        "Download the attachments of an issue in one run (fan-out). Stores each file under the attachment file spec and writes the attachments resource listing every attachment with its data name and status. Filter by attachment IDs or a content-type prefix such as image/. Fails after writing the resource if any download failed. Read-only on Redmine",
      arguments: z.object({
        issueId: z.number().int().positive().describe("Issue ID"),
        attachmentIds: z.array(z.number().int().positive()).min(1).max(100)
          .optional().describe(
            "Only these attachment IDs (default: all)",
          ),
        contentTypePrefix: z.string().min(1).optional().describe(
          "Only attachments whose content type starts with this, e.g. image/ (case-insensitive)",
        ),
        maxBytes: z.number().int().positive().max(MAX_DOWNLOAD_BYTES).default(
          DEFAULT_MAX_DOWNLOAD_BYTES,
        ).describe("Skip an attachment larger than this (default 20 MiB)"),
      }),
      execute: async (
        args: {
          issueId: number;
          attachmentIds?: number[];
          contentTypePrefix?: string;
          maxBytes?: number;
        },
        context: MethodContext,
      ) => {
        const startMs = Date.now();
        const { host, apiKey, username } = context.globalArgs;
        const maxBytes = args.maxBytes ?? DEFAULT_MAX_DOWNLOAD_BYTES;
        const all = await fetchAttachments(
          host,
          apiKey,
          args.issueId,
          username,
        );
        const selected = selectAttachments(
          all,
          args.attachmentIds,
          args.contentTypePrefix,
        );

        const handles: Array<
          { name: string; dataId: string; version: number }
        > = [];
        // Every attachment of the issue stays in the resource, so a filtered
        // run does not shrink the listing that list_attachments wrote.
        const results: Attachment[] = [];
        for (const attachment of all) {
          if (!selected.has(attachment.id)) {
            results.push({ ...attachment, status: "not-selected" });
            continue;
          }
          if (attachment.filesize > maxBytes) {
            results.push({ ...attachment, status: "skipped-too-large" });
            continue;
          }
          // Redmine's recorded filesize can disagree with the bytes it
          // serves; the download enforces maxBytes on the actual body too.
          let bytes: Uint8Array;
          try {
            const download = await redmineDownload(
              host,
              apiKey,
              `/attachments/download/${attachment.id}`,
              username,
              maxBytes,
            );
            // A login page or a storage proxy's error page arrives as a 200
            // text/html response; do not store it as the attachment.
            if (
              servedHtmlInsteadOf(attachment, download.contentType)
            ) {
              throw new Error(
                `server returned text/html instead of ${attachment.contentType}`,
              );
            }
            bytes = download.bytes;
          } catch (e) {
            if (e instanceof RedmineDownloadTooLargeError) {
              results.push({ ...attachment, status: "skipped-too-large" });
            } else {
              results.push({
                ...attachment,
                status: "failed",
                error: e instanceof Error ? e.message : String(e),
              });
            }
            continue;
          }
          const dataName = attachmentDataName(args.issueId, attachment.id);
          try {
            const writer = context.createFileWriter(
              "attachment",
              dataName,
              { contentType: attachment.contentType },
            );
            handles.push(await writer.writeAll(bytes));
          } catch (e) {
            results.push({
              ...attachment,
              status: "failed",
              error: `storing the file failed: ${
                e instanceof Error ? e.message : String(e)
              }`,
            });
            continue;
          }
          results.push({ ...attachment, dataName, status: "downloaded" });
        }

        handles.push(
          await context.writeResource(
            "attachments",
            attachmentsResourceName(args.issueId),
            {
              issueId: args.issueId,
              attachments: results,
              filter: {
                attachmentIds: args.attachmentIds ?? null,
                contentTypePrefix: args.contentTypePrefix ?? null,
                maxBytes,
              },
              fetchedAt: new Date().toISOString(),
              durationMs: Date.now() - startMs,
              collectedBy: EXTENSION_NAME,
            },
          ),
        );
        context.logger.info(
          "Downloaded {done} of {count} selected attachments of issue {id}",
          {
            done: results.filter((r) => r.status === "downloaded").length,
            count: selected.size,
            id: args.issueId,
          },
        );

        // The files that did download, and a resource that says which did
        // not, are stored first; then the run fails so a workflow step does
        // not pass over a missing attachment.
        const failed = results.filter((r) => r.status === "failed");
        if (failed.length > 0) {
          throw new Error(
            `Failed to download ${failed.length} attachment(s) of issue ${args.issueId}: ${
              failed.map((f) =>
                `${f.id} (${f.filename}): ${f.error ?? "unknown error"}`
              ).join(
                "; ",
              )
            }`,
          );
        }
        return { dataHandles: handles };
      },
    },
  },
};
