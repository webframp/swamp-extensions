// SPDX-License-Identifier: Apache-2.0
/**
 * Review follow-up and approval-gate helpers for @webframp/gitlab-review.
 *
 * - `get_head_sha` returns the MR's current head/base/start SHAs.
 * - `analyze_line_comments` / `edit_line_comments` store and revise a draft
 *   set of file/line comments, like `analyze` / `edit_draft` do for the body.
 *   Each comment is checked against the `mrDiff` snapshot when it is stored.
 * - `post_line_comments` posts that draft through `post_inline_review` at the
 *   head the draft was checked against, so a push after the draft was written
 *   fails instead of posting on unreviewed code. It reads the draft by instance
 *   name, so edits made out of band at a workflow approval gate are seen
 *   after resume.
 * - `reply_to_discussion` replies to an existing thread and optionally
 *   resolves or reopens it.
 * - `get_discussions` snapshots an MR's threads with notes and resolved state.
 * - `get_approvals` lists approvers and the token's own username.
 * - `check_draft_ready` fails while the review draft is empty or still a
 *   placeholder.
 *
 * @module
 */
import { z } from "npm:zod@4.6.7";
import { extension as triage, validateComments } from "./triage.ts";

type Ctx = {
  globalArgs: { host: string; token: string };
  writeResource: (
    spec: string,
    name: string,
    data: unknown,
  ) => Promise<{ name: string; version?: number }>;
  readResource: (name: string) => Promise<Record<string, unknown> | null>;
  logger: { info: (msg: string, meta?: Record<string, unknown>) => void };
};

/** Body the README's approval-gate workflow stores at analyze until edit_draft replaces it. */
const DRAFT_PLACEHOLDER = "Placeholder";

/** post_inline_review accepts at most this many comments per call. */
const MAX_LINE_COMMENTS = 50;

/** Discussions are fetched this many per page, for at most MAX_DISCUSSION_PAGES pages. */
const DISCUSSIONS_PER_PAGE = 100;
const MAX_DISCUSSION_PAGES = 50;

/** GitLab discussion IDs are 40 lowercase hex characters. */
const DISCUSSION_ID = /^[0-9a-f]{40}$/;

const instanceName = (spec: string, project: string, iid: number) =>
  `${spec}-${encodeURIComponent(project)}-${iid}`;

/** First 16 hex chars of the SHA-256 of `text` — a stable instance-name key. */
async function sha256Prefix(text: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(text),
  );
  return Array.from(new Uint8Array(digest).slice(0, 8))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/** Same normalisation post_discussion applies before comparing bodies. */
const normaliseBody = (body: string) => body.replace(/\r\n?/g, "\n").trimEnd();

/** Calls the GitLab REST API; errors carry `label` (method and MR) like review.ts's contextFetch. */
async function request(
  ctx: Ctx,
  label: string,
  path: string,
  init?: RequestInit,
): Promise<Response> {
  const response = await fetch(`https://${ctx.globalArgs.host}/api/v4${path}`, {
    ...init,
    headers: {
      "PRIVATE-TOKEN": ctx.globalArgs.token,
      "Content-Type": "application/json",
      ...init?.headers,
    },
  });
  if (!response.ok) {
    let body: string;
    try {
      body = await response.text();
    } catch {
      body = "[unable to read response body]";
    }
    throw new Error(`${label}: GitLab API ${response.status}: ${body}`);
  }
  return response;
}

async function readJson<T>(label: string, response: Response): Promise<T> {
  try {
    return await response.json() as T;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`${label}: response was not valid JSON: ${msg}`, {
      cause: err,
    });
  }
}

/**
 * A project path or numeric ID. "." and ".." are rejected: encodeURIComponent
 * leaves dots alone, so the URL parser would collapse them into another path.
 */
const ProjectPath = z.string().min(1).refine((p) => !/^\.{1,2}$/.test(p), {
  message: 'project must not be "." or ".."',
});

const MrArgs = z.object({
  project: ProjectPath.describe("Project path (e.g. mygroup/myproject)"),
  iid: z.number().int().positive().describe("Merge request IID"),
});
type MrArgs = z.infer<typeof MrArgs>;

const LineComment = z.object({
  path: z.string().min(1).describe("File path on the new side of the diff"),
  newLine: z.number().int().positive().describe(
    "Line number on the new side (added/changed lines)",
  ),
  body: z.string().min(1).max(20000).describe("Comment body (markdown)"),
}).strict();
type LineComment = z.infer<typeof LineComment>;

const LineComments = z.array(LineComment).max(MAX_LINE_COMMENTS);

const DiscussionNote = z.object({
  noteId: z.number().describe("GitLab note ID"),
  author: z.string().describe("Username of the note's author"),
  createdAt: z.string().describe("Timestamp the note was created"),
  body: z.string().describe("Note body (markdown)"),
  system: z.boolean().describe("Whether GitLab generated the note"),
  resolved: z.boolean().nullable().describe(
    "Whether the note is resolved; null if the note is not resolvable",
  ),
});

const Discussion = z.object({
  discussionId: z.string().describe("GitLab discussion ID"),
  resolvable: z.boolean().describe("Whether the thread can be resolved"),
  resolved: z.boolean().nullable().describe(
    "Whether the thread is resolved; null if it is not resolvable",
  ),
  position: z.object({
    newPath: z.string().nullable().describe("File path on the new side"),
    newLine: z.number().nullable().describe("Line number on the new side"),
    oldPath: z.string().nullable().describe("File path on the old side"),
    oldLine: z.number().nullable().describe(
      "Line number on the old side (set for removed lines)",
    ),
  }).nullable().describe(
    "Diff position of the thread; null for general threads",
  ),
  notes: z.array(DiscussionNote).describe("Notes in the thread, oldest first"),
});

type GitLabNote = {
  id: number;
  author?: { username?: string };
  created_at: string;
  body: string;
  system: boolean;
  resolvable?: boolean;
  resolved?: boolean;
  position?: {
    new_path?: string | null;
    new_line?: number | null;
    old_path?: string | null;
    old_line?: number | null;
  };
};

/**
 * A thread's resolved state as GitLab defines it: resolved only when every
 * resolvable note is; null when no note is resolvable.
 */
function threadResolved(
  notes: Array<{ resolvable?: boolean; resolved?: boolean }>,
): boolean | null {
  const resolvable = notes.filter((n) => n.resolvable);
  return resolvable.length > 0
    ? resolvable.every((n) => n.resolved === true)
    : null;
}

/** Maps a GitLab discussion to the stored shape. */
function toDiscussion(
  raw: { id: string; notes?: GitLabNote[] },
): z.infer<typeof Discussion> {
  const notes = raw.notes ?? [];
  const resolved = threadResolved(notes);
  const position = notes[0]?.position;
  return {
    discussionId: raw.id,
    resolvable: resolved !== null,
    resolved,
    position: position
      ? {
        newPath: position.new_path ?? null,
        newLine: position.new_line ?? null,
        oldPath: position.old_path ?? null,
        oldLine: position.old_line ?? null,
      }
      : null,
    notes: notes.map((n) => ({
      noteId: n.id,
      author: n.author?.username ?? "",
      createdAt: n.created_at,
      body: n.body,
      system: n.system,
      resolved: n.resolvable ? n.resolved ?? false : null,
    })),
  };
}

/**
 * Stores a line-comment draft after checking it against the mrDiff snapshot,
 * so a duplicate or an unchanged line fails while the draft is being edited,
 * not after the approval gate.
 */
async function writeLineDraft(
  method: string,
  args: MrArgs & { comments: LineComment[]; expectedHeadSha?: string },
  context: Ctx,
  revision = false,
) {
  const label = `${method} ${args.project}!${args.iid}`;
  // An empty draft has nothing to anchor, so it needs no snapshot, but it
  // still records the snapshot's head when there is one: post_line_comments
  // then fails on a push during the gate even when there is nothing to post.
  let headSha: string | null = null;
  if (args.comments.length === 0) {
    const snapshot = await context.readResource(
      instanceName("mrDiff", args.project, args.iid),
    );
    const diffRefs = snapshot?.diffRefs as { headSha?: unknown } | null;
    if (typeof diffRefs?.headSha === "string" && diffRefs.headSha) {
      headSha = diffRefs.headSha;
    }
    if (
      args.expectedHeadSha !== undefined && args.expectedHeadSha !== headSha
    ) {
      throw new Error(
        `${label}: expectedHeadSha ${args.expectedHeadSha} is not the mrDiff snapshot's head (${
          headSha ?? "none"
        }); re-read the diff from get_mr_diff and review again`,
      );
    }
  } else {
    const snapshot = await context.readResource(
      instanceName("mrDiff", args.project, args.iid),
    );
    if (!snapshot || snapshot.state !== "opened") {
      throw new Error(
        `${label}: an mrDiff snapshot of an opened MR is required — run get_mr_diff first`,
      );
    }
    const diffRefs = snapshot.diffRefs as { headSha?: unknown } | null;
    if (typeof diffRefs?.headSha !== "string" || !diffRefs.headSha) {
      throw new Error(
        `${label}: the mrDiff snapshot has no head SHA (it predates diffRefs, or ` +
          "GitLab returned no diff_refs because the MR has no diff version yet) — " +
          "re-run get_mr_diff once the MR has commits",
      );
    }
    headSha = diffRefs.headSha;
    // Check the head before the lines, so comments written against an older
    // head are reported as that, not as unchanged lines.
    if (
      args.expectedHeadSha !== undefined && args.expectedHeadSha !== headSha
    ) {
      throw new Error(
        `${label}: expectedHeadSha ${args.expectedHeadSha} is not the mrDiff snapshot's head (${headSha}); re-read the diff from get_mr_diff and review again`,
      );
    }
    try {
      validateComments(snapshot, args.comments);
    } catch (err) {
      throw new Error(`${label}: ${(err as Error).message}`);
    }
  }
  // A revision without expectedHeadSha keeps the head the draft was bound to,
  // so a snapshot that moved since cannot silently rebind it.
  if (revision && args.expectedHeadSha === undefined) {
    const previous = await context.readResource(
      instanceName("lineCommentDraft", args.project, args.iid),
    );
    const previousHead = previous?.headSha;
    if (
      typeof previousHead === "string" && previousHead &&
      previousHead !== headSha
    ) {
      throw new Error(
        headSha === null
          ? `${label}: the draft was written at ${previousHead} but mrDiff is missing or records no head; re-run get_mr_diff, review the diff, then pass its head as expectedHeadSha`
          : `${label}: the draft was written at ${previousHead} but mrDiff is now at ${headSha}; review the new diff and pass its head as expectedHeadSha`,
      );
    }
  }
  return await context.writeResource(
    "lineCommentDraft",
    instanceName("lineCommentDraft", args.project, args.iid),
    {
      project: args.project,
      iid: args.iid,
      comments: args.comments,
      headSha,
      createdAt: new Date().toISOString(),
    },
  );
}

/** Review follow-up, line-comment draft, and approval-gate methods for @webframp/gitlab-review. */
export const extension = {
  type: "@webframp/gitlab-review",
  resources: {
    headSha: {
      description: "MR's current head/base/start commit SHAs",
      schema: z.object({
        project: z.string().describe("Project the merge request belongs to"),
        iid: z.number().describe("Merge request IID"),
        headSha: z.string().describe("Head commit SHA of the latest version"),
        baseSha: z.string().describe("Base commit SHA of the latest version"),
        startSha: z.string().describe(
          "Start commit SHA of the latest version",
        ),
        fetchedAt: z.string().describe("Timestamp the SHAs were fetched"),
      }),
      lifetime: "7d" as const,
      garbageCollection: 5,
    },
    lineCommentDraft: {
      description:
        "Draft set of file/line-anchored review comments, editable before post_line_comments",
      schema: z.object({
        project: z.string().describe("Project the merge request belongs to"),
        iid: z.number().describe("Merge request IID"),
        comments: LineComments.describe("File/line-anchored comments"),
        headSha: z.string().nullable().optional().describe(
          "Head SHA of the mrDiff snapshot the comments were checked against; null for an empty draft",
        ),
        createdAt: z.string().describe(
          "Timestamp the draft was created or last edited",
        ),
      }),
      lifetime: "7d" as const,
      garbageCollection: 10,
    },
    discussionReply: {
      description:
        "Most recent reply this model posted to an existing MR thread, and the thread's resolved state afterwards",
      schema: z.object({
        project: z.string().describe("Project the merge request belongs to"),
        iid: z.number().describe("Merge request IID"),
        discussionId: z.string().describe("GitLab discussion ID replied to"),
        noteId: z.number().describe("ID of the posted reply note"),
        body: z.string().describe("Reply body (markdown)"),
        resolved: z.boolean().nullable().describe(
          "Thread resolved state set by the reply; null if not changed",
        ),
        postedAt: z.string().describe("Timestamp the reply was posted"),
      }),
      lifetime: "30d" as const,
      garbageCollection: 20,
    },
    discussions: {
      description:
        "Snapshot of an MR's discussion threads with each thread's notes and resolved state",
      schema: z.object({
        project: z.string().describe("Project the merge request belongs to"),
        iid: z.number().describe("Merge request IID"),
        discussions: z.array(Discussion).describe("Threads read from GitLab"),
        noteIds: z.array(z.number()).nullable().describe(
          "Note IDs the threads were filtered to; null for an unfiltered snapshot",
        ),
        truncated: z.boolean().describe(
          "Whether the page cap was hit, so some threads were not read",
        ),
        fetchedAt: z.string().describe("Timestamp the threads were fetched"),
      }),
      lifetime: "7d" as const,
      garbageCollection: 10,
    },
    approvals: {
      description:
        "Usernames that approved an MR and the username the token belongs to",
      schema: z.object({
        project: z.string().describe("Project the merge request belongs to"),
        iid: z.number().describe("Merge request IID"),
        approvedBy: z.array(z.string()).describe(
          "Usernames that approved the MR",
        ),
        currentUser: z.string().describe(
          "Username of the GitLab user the token authenticates as",
        ),
        fetchedAt: z.string().describe("Timestamp the approvals were fetched"),
      }),
      lifetime: "7d" as const,
      garbageCollection: 10,
    },
  },
  methods: [
    {
      get_head_sha: {
        description:
          "Read-only: fetch the MR's current head/base/start commit SHAs (REST " +
          "merge_requests/:iid/versions). post_inline_review only accepts the head " +
          "recorded by get_mr_diff, so after a push re-run get_mr_diff, not just this.",
        arguments: MrArgs,
        execute: async (args: MrArgs, context: Ctx) => {
          const label = `get_head_sha ${args.project}!${args.iid}`;
          const versions = await readJson<
            Array<{
              base_commit_sha?: string;
              start_commit_sha?: string;
              head_commit_sha?: string;
            }>
          >(
            label,
            await request(
              context,
              label,
              `/projects/${
                encodeURIComponent(args.project)
              }/merge_requests/${args.iid}/versions`,
            ),
          );
          const version = Array.isArray(versions) ? versions[0] : undefined;
          if (
            !version?.head_commit_sha || !version.base_commit_sha ||
            !version.start_commit_sha
          ) {
            throw new Error(`${label}: no diff versions found`);
          }
          const handle = await context.writeResource(
            "headSha",
            instanceName("headSha", args.project, args.iid),
            {
              project: args.project,
              iid: args.iid,
              headSha: version.head_commit_sha,
              baseSha: version.base_commit_sha,
              startSha: version.start_commit_sha,
              fetchedAt: new Date().toISOString(),
            },
          );
          context.logger.info("Fetched MR head SHA", {
            project: args.project,
            iid: args.iid,
          });
          return { dataHandles: [handle] };
        },
      },
    },
    {
      get_approvals: {
        description:
          "Read-only: list the usernames that approved an MR and the username the token belongs to.",
        arguments: MrArgs,
        execute: async (args: MrArgs, context: Ctx) => {
          const label = `get_approvals ${args.project}!${args.iid}`;
          const approvals = await readJson<{
            approved_by?: Array<{ user?: { username?: string } }>;
          }>(
            label,
            await request(
              context,
              label,
              `/projects/${
                encodeURIComponent(args.project)
              }/merge_requests/${args.iid}/approvals`,
            ),
          );
          const me = await readJson<{ username?: string }>(
            label,
            await request(context, label, "/user"),
          );
          if (!me.username) {
            throw new Error(`${label}: GitLab /user returned no username`);
          }
          const approvedBy = (approvals.approved_by ?? [])
            .map((a) => a.user?.username)
            .filter((u): u is string => Boolean(u));
          const handle = await context.writeResource(
            "approvals",
            instanceName("approvals", args.project, args.iid),
            {
              project: args.project,
              iid: args.iid,
              approvedBy,
              currentUser: me.username,
              fetchedAt: new Date().toISOString(),
            },
          );
          context.logger.info("Fetched MR approvals", {
            project: args.project,
            iid: args.iid,
            count: approvedBy.length,
          });
          return { dataHandles: [handle] };
        },
      },
    },
    {
      analyze_line_comments: {
        description:
          "Store an initial (possibly empty) set of file/line-anchored review comments " +
          "for human review before posting. Each comment must be on a changed line in " +
          "the mrDiff snapshot, so run get_mr_diff first.",
        arguments: MrArgs.extend({
          comments: LineComments.describe("File/line-anchored comments"),
          expectedHeadSha: z.string().min(1).optional().describe(
            "Head SHA the comments were written against (mrDiff.diffRefs.headSha as read); the write fails if the snapshot has moved on",
          ),
        }),
        execute: async (
          args: MrArgs & { comments: LineComment[]; expectedHeadSha?: string },
          context: Ctx,
        ) => {
          const handle = await writeLineDraft(
            "analyze_line_comments",
            args,
            context,
          );
          context.logger.info("Stored line comment draft", {
            project: args.project,
            iid: args.iid,
            count: args.comments.length,
          });
          return { dataHandles: [handle] };
        },
      },
    },
    {
      edit_line_comments: {
        description:
          "Replace the line-comment draft (add, edit, or drop entries). Creates a new " +
          "version; previous versions are retained per the garbageCollection policy. " +
          "Each comment must be on a changed line in the mrDiff snapshot.",
        arguments: MrArgs.extend({
          comments: LineComments.describe(
            "Updated file/line-anchored comments",
          ),
          expectedHeadSha: z.string().min(1).optional().describe(
            "Head SHA the comments were written against (mrDiff.diffRefs.headSha as read); the write fails if the snapshot has moved on",
          ),
        }),
        execute: async (
          args: MrArgs & { comments: LineComment[]; expectedHeadSha?: string },
          context: Ctx,
        ) => {
          const handle = await writeLineDraft(
            "edit_line_comments",
            args,
            context,
            true,
          );
          context.logger.info("Updated line comment draft", {
            project: args.project,
            iid: args.iid,
            count: args.comments.length,
            version: handle.version,
          });
          return { dataHandles: [handle] };
        },
      },
    },
    {
      post_line_comments: {
        description:
          "Post the stored line-comment draft through post_inline_review (SHA-bound, " +
          "changed-line-validated, idempotent per head SHA) at the head the draft was " +
          "checked against; fails if the MR or the mrDiff snapshot has moved on since. " +
          "Reads mrDiff and lineCommentDraft by instance name, so " +
          "get_mr_diff and analyze_line_comments/edit_line_comments must run first. An " +
          "empty draft posts nothing with action=comment and is rejected with " +
          "action=request_changes (use unapprove_mr).",
        arguments: MrArgs.extend({
          action: z.enum(["comment", "request_changes"]).describe(
            "comment = notes only; request_changes = also unapprove the MR",
          ),
        }),
        execute: async (
          args: MrArgs & { action: "comment" | "request_changes" },
          context: Ctx,
        ) => {
          const label = `post_line_comments ${args.project}!${args.iid}`;
          const draft = await context.readResource(
            instanceName("lineCommentDraft", args.project, args.iid),
          ) as { comments?: LineComment[]; headSha?: string | null } | null;
          if (!draft) {
            throw new Error(
              `${label}: no line comment draft found — run analyze_line_comments first`,
            );
          }
          const comments = draft.comments ?? [];
          if (comments.length === 0) {
            if (args.action === "request_changes") {
              throw new Error(
                `${label}: the draft is empty, so there is nothing to post with ` +
                  "request_changes — use unapprove_mr to request changes without line comments",
              );
            }
            // Nothing to post, but a workflow may still rely on this step to
            // stop when the MR moved during the gate, so check the head the
            // draft recorded against the snapshot and the live MR.
            if (draft.headSha) {
              const snapshot = await context.readResource(
                instanceName("mrDiff", args.project, args.iid),
              );
              const snapshotHead =
                (snapshot?.diffRefs as { headSha?: unknown } | null)?.headSha;
              const versions = await readJson<
                Array<{ head_commit_sha?: string }>
              >(
                label,
                await request(
                  context,
                  label,
                  `/projects/${
                    encodeURIComponent(args.project)
                  }/merge_requests/${args.iid}/versions`,
                ),
              );
              if (!Array.isArray(versions)) {
                throw new Error(
                  `${label}: expected an array of MR diff versions`,
                );
              }
              const liveHead = versions[0]?.head_commit_sha;
              if (snapshotHead === undefined || snapshotHead === null) {
                throw new Error(
                  `${label}: no mrDiff snapshot with a head SHA (it may have expired) — ` +
                    "re-run get_mr_diff, review the diff, and store the draft again with " +
                    "edit_line_comments, passing mrDiff.diffRefs.headSha as expectedHeadSha",
                );
              }
              if (
                snapshotHead !== draft.headSha || liveHead !== draft.headSha
              ) {
                throw new Error(
                  `${label}: the MR head moved since the draft was stored at ${draft.headSha} — ` +
                    "re-run get_mr_diff, review the diff, and store the draft again with " +
                    "edit_line_comments, passing mrDiff.diffRefs.headSha as expectedHeadSha",
                );
              }
            }
            context.logger.info("No line comments to post — skipping", {
              project: args.project,
              iid: args.iid,
            });
            return { dataHandles: [] };
          }
          if (!draft.headSha) {
            throw new Error(
              `${label}: the draft records no head SHA — re-run get_mr_diff and ` +
                "store the draft again with edit_line_comments, passing its head as expectedHeadSha",
            );
          }
          const inlineReview =
            triage.methods.find((m) => "post_inline_review" in m)!
              .post_inline_review;
          // Calling execute directly skips swamp's argument validation, so
          // parse here to keep post_inline_review's comment and SHA bounds.
          return await inlineReview.execute(
            inlineReview.arguments.parse({
              project: args.project,
              iid: args.iid,
              // The draft's head, not the current snapshot's: if get_mr_diff
              // ran again after a push, post_inline_review rejects the
              // mismatch instead of posting the old comments on new code.
              expectedHeadSha: draft.headSha,
              comments,
              action: args.action,
            }),
            context,
          );
        },
      },
    },
    {
      reply_to_discussion: {
        description:
          "Reply to an existing MR discussion thread (REST discussions/:id/notes), optionally " +
          "resolving (resolved=true) or reopening (resolved=false) it afterwards. Skips " +
          "re-posting when the body matches the most recent reply this method recorded " +
          "for the thread (line endings and trailing whitespace ignored); repeat=true " +
          "posts it anyway. Works on " +
          "closed and merged MRs, so a review's threads can be followed up after merge.",
        arguments: MrArgs.extend({
          discussionId: z.string().regex(DISCUSSION_ID).describe(
            "ID of the discussion thread to reply to (40 hex characters)",
          ),
          body: z.string().min(1).max(20000).refine(
            (s) => s.trim().length > 0,
            { message: "body must not be blank" },
          ).describe("Reply body (markdown)"),
          resolved: z.boolean().optional().describe(
            "If set, resolve (true) or reopen (false) the thread after replying",
          ),
          repeat: z.boolean().default(false).describe(
            "Post even when the body matches the last recorded reply, e.g. the same " +
              "answer in a later review round",
          ),
        }),
        execute: async (
          args: MrArgs & {
            discussionId: string;
            body: string;
            resolved?: boolean;
            repeat?: boolean;
          },
          context: Ctx,
        ) => {
          const label = `reply_to_discussion ${args.project}!${args.iid}`;
          // Also checked here because callers that invoke execute directly
          // skip argument validation: "." or ".." would resolve to another
          // endpoint, and "-" would let two threads share a record name.
          if (!DISCUSSION_ID.test(args.discussionId)) {
            throw new Error(
              `${label}: discussionId must be 40 hex characters, got "${args.discussionId}"`,
            );
          }
          const project = encodeURIComponent(args.project);
          const discussionPath =
            `/projects/${project}/merge_requests/${args.iid}/discussions/${
              encodeURIComponent(args.discussionId)
            }`;
          const resourceName = `${
            instanceName("discussionReply", args.project, args.iid)
          }-${encodeURIComponent(args.discussionId)}`;

          const previous = await context.readResource(resourceName) as
            | {
              noteId?: number;
              body?: string;
              resolved?: boolean | null;
              postedAt?: string;
            }
            | null;
          const record = (
            noteId: number,
            resolved: boolean | null,
            postedAt: string,
          ) =>
            context.writeResource("discussionReply", resourceName, {
              project: args.project,
              iid: args.iid,
              discussionId: args.discussionId,
              noteId,
              body: args.body,
              resolved,
              postedAt,
            });

          let noteId: number;
          let postedAt: string;
          if (
            !args.repeat &&
            previous?.noteId !== undefined &&
            typeof previous.body === "string" &&
            normaliseBody(previous.body) === normaliseBody(args.body)
          ) {
            noteId = previous.noteId;
            postedAt = previous.postedAt ?? new Date().toISOString();
            context.logger.info("Reply already posted — skipping", {
              project: args.project,
              iid: args.iid,
              discussionId: args.discussionId,
              noteId,
            });
            if (args.resolved === undefined) return { dataHandles: [] };
          } else {
            const note = await readJson<{ id?: number }>(
              label,
              await request(context, label, `${discussionPath}/notes`, {
                method: "POST",
                body: JSON.stringify({ body: args.body }),
              }),
            );
            if (typeof note.id !== "number") {
              throw new Error(`${label}: unexpected discussion note response`);
            }
            noteId = note.id;
            postedAt = new Date().toISOString();
            // Record the reply before resolving, so a failed resolve that is
            // retried does not post the reply a second time.
            const handle = await record(noteId, null, postedAt);
            if (args.resolved === undefined) {
              context.logger.info("Replied to discussion", {
                project: args.project,
                iid: args.iid,
                discussionId: args.discussionId,
                noteId,
              });
              return { dataHandles: [handle] };
            }
          }

          const discussion = await readJson<{
            notes?: Array<{ resolvable?: boolean; resolved?: boolean }>;
          }>(
            label,
            await request(
              context,
              label,
              `${discussionPath}?resolved=${args.resolved}`,
              { method: "PUT" },
            ),
          );
          const resolved = threadResolved(discussion.notes ?? []);
          if (resolved !== args.resolved) {
            throw new Error(
              `${label}: thread ${args.discussionId} resolved=${resolved}, expected ${args.resolved}`,
            );
          }

          const handle = await record(noteId, resolved, postedAt);
          context.logger.info("Replied to discussion", {
            project: args.project,
            iid: args.iid,
            discussionId: args.discussionId,
            noteId,
            resolved,
          });
          return { dataHandles: [handle] };
        },
      },
    },
    {
      check_draft_ready: {
        description:
          "Fail unless the stored review draft has a real body: not empty and not the " +
          "placeholder text. Reads reviewDraft by instance name, so it sees edit_draft " +
          "changes made at a workflow approval gate. Posts nothing.",
        arguments: MrArgs.extend({
          placeholder: z.string().default(DRAFT_PLACEHOLDER).describe(
            "Placeholder body written by the workflow's analyze step",
          ),
        }),
        execute: async (
          args: MrArgs & { placeholder?: string },
          context: Ctx,
        ) => {
          const draft = await context.readResource(
            instanceName("reviewDraft", args.project, args.iid),
          ) as { body?: string } | null;
          if (!draft) {
            throw new Error(
              `check_draft_ready ${args.project}!${args.iid}: no review draft found — run analyze first`,
            );
          }
          const body = draft.body?.trim() ?? "";
          const placeholder = (args.placeholder ?? DRAFT_PLACEHOLDER).trim();
          if (!body || body === placeholder) {
            throw new Error(
              `check_draft_ready ${args.project}!${args.iid}: review draft is empty or ` +
                "still the placeholder — run edit_draft before posting",
            );
          }
          context.logger.info("Review draft is ready to post", {
            project: args.project,
            iid: args.iid,
            length: body.length,
          });
          return { dataHandles: [] };
        },
      },
    },
    {
      get_discussions: {
        description: "Read-only: fetch the discussion threads on an MR (REST " +
          "merge_requests/:iid/discussions, up to 5000 threads; truncated is set when " +
          "there are more) with notes, authors, resolved state and file/line position. " +
          "With noteIds, keep only threads containing those notes; the filtered " +
          "snapshot is stored under its own instance name.",
        arguments: MrArgs.extend({
          noteIds: z.array(z.number().int().positive()).min(1).max(1000)
            .optional()
            .describe(
              "If set, keep only the threads that contain one of these note IDs",
            ),
        }),
        execute: async (
          args: MrArgs & { noteIds?: number[] },
          context: Ctx,
        ) => {
          const label = `get_discussions ${args.project}!${args.iid}`;
          const project = encodeURIComponent(args.project);
          const raw: Array<{ id: string; notes?: GitLabNote[] }> = [];
          let page = 1;
          let truncated = false;
          // The page checks below end the loop first; the request count is
          // a defensive bound in case they are ever changed.
          for (let requests = 0; requests < MAX_DISCUSSION_PAGES; requests++) {
            const response = await request(
              context,
              label,
              `/projects/${project}/merge_requests/${args.iid}/discussions?per_page=${DISCUSSIONS_PER_PAGE}&page=${page}`,
            );
            const items = await readJson<typeof raw>(label, response);
            if (!Array.isArray(items)) {
              throw new Error(`${label}: expected an array of discussions`);
            }
            raw.push(...items);
            const header = response.headers.get("x-next-page");
            if (header === null) {
              // GitLab always sends the header; if a proxy stripped it, a
              // full page may have more behind it.
              truncated = items.length === DISCUSSIONS_PER_PAGE;
              break;
            }
            if (header.trim() === "") break;
            const next = Number(header);
            if (next !== page + 1) {
              throw new Error(
                `${label}: x-next-page "${header}" is not page ${page + 1}`,
              );
            }
            if (page >= MAX_DISCUSSION_PAGES) {
              truncated = true;
              break;
            }
            page = next;
          }

          let discussions = raw.map(toDiscussion);
          const noteIds = args.noteIds?.length
            ? [...new Set(args.noteIds)].sort((a, b) => a - b)
            : null;
          if (noteIds) {
            const wanted = new Set(noteIds);
            discussions = discussions.filter((d) =>
              d.notes.some((n) => wanted.has(n.noteId))
            );
            const found = new Set(
              discussions.flatMap((d) => d.notes.map((n) => n.noteId)),
            );
            const missing = noteIds.filter((id) => !found.has(id));
            if (missing.length > 0) {
              throw new Error(
                `${label}: note(s) ${missing.join(", ")} not found${
                  truncated
                    ? ` (only the first ${
                      MAX_DISCUSSION_PAGES * DISCUSSIONS_PER_PAGE
                    } threads were read)`
                    : ""
                }`,
              );
            }
          }

          const baseName = instanceName("discussions", args.project, args.iid);
          const resourceName = noteIds
            ? `${baseName}-notes-${await sha256Prefix(noteIds.join(","))}`
            : baseName;
          const handle = await context.writeResource(
            "discussions",
            resourceName,
            {
              project: args.project,
              iid: args.iid,
              discussions,
              noteIds,
              truncated,
              fetchedAt: new Date().toISOString(),
            },
          );
          context.logger.info("Fetched MR discussions", {
            project: args.project,
            iid: args.iid,
            count: discussions.length,
            unresolved: discussions.filter((d) => d.resolved === false).length,
            truncated,
          });
          return { dataHandles: [handle] };
        },
      },
    },
  ],
};
