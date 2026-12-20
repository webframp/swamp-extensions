/**
 * GitLab project operations model for swamp.
 *
 * Queries and mutates GitLab data via GraphQL API with REST fallback
 * where GraphQL lacks coverage (merge accept). Supports self-hosted
 * instances. Auth via personal access token stored in a swamp vault.
 *
 * @module
 */
// SPDX-License-Identifier: Apache-2.0
// deno-lint-ignore-file no-explicit-any

import { z } from "npm:zod@4.6.7";

const EXTENSION_NAME = "@webframp/gitlab";

/** Cap (in bytes, not chars) on stored file content for get_file — guards against pasting a URL to a huge generated file. */
const MAX_FILE_BYTES = 500_000;

/** Cap on ref/path split candidates probed by get_file — guards against a pathologically deep blob URL path forcing an unbounded burst of API calls. */
const MAX_REF_CANDIDATES = 10;

/** Cap on pages fetched by list_repository_tree (100 entries/page) — guards against unbounded pagination on a huge monorepo directory. */
const REPOSITORY_TREE_MAX_PAGES = 20;

/** Cap on pages fetched by search (100 results/page) — bounds `limit` so a broad term can't trigger unbounded pagination. */
const SEARCH_MAX_PAGES = 10;

/** Cap on lines returned by get_job_log — bounds the stored tail when a caller asks for far more than a diagnosis needs. */
const MAX_TAIL_LINES = 10_000;

/** Search scopes for which GitLab honors the `ref` parameter. */
const SEARCH_REF_SCOPES = ["blobs", "commits", "wiki_blobs"];

// =============================================================================
// Schemas
// =============================================================================

const GlobalArgsSchema = z.object({
  host: z.string().min(1).describe(
    "GitLab hostname (e.g. git.example.org)",
  ),
  token: z.string().min(1).meta({ sensitive: true }).describe(
    'GitLab personal access token with api scope. Supply it as ${{ vault.get("gitlab", "TOKEN") }}; never pass the literal token',
  ),
});

const ProjectSchema = z.object({
  name: z.string().describe("Project name"),
  pathWithNamespace: z.string().describe(
    "Full project path including group/namespace",
  ),
  description: z.string().nullable().describe("Project description"),
  visibility: z.string().describe(
    "Project visibility level (private/internal/public)",
  ),
  starCount: z.number().describe("Number of stars"),
  forksCount: z.number().describe("Number of forks"),
  lastActivityAt: z.string().describe("Timestamp of last project activity"),
  defaultBranch: z.string().nullable().describe("Default branch name"),
  archived: z.boolean().describe("Whether the project is archived"),
  topics: z.array(z.string()).describe("Topics/tags assigned to the project"),
});

const ProjectListSchema = z.object({
  projects: z.array(ProjectSchema).describe(
    "Projects for the authenticated user",
  ),
  count: z.number().describe("Number of projects returned"),
  truncated: z.boolean().describe(
    "Whether more projects exist beyond this page",
  ),
  fetchedAt: z.string().describe("Timestamp the list was fetched"),
  durationMs: z.number().optional().describe(
    "Method execution duration in milliseconds",
  ),
  collectedBy: z.string().optional().describe(
    "Extension that collected this data",
  ),
});

const ProjectInfoSchema = z.object({
  name: z.string().describe("Project name"),
  pathWithNamespace: z.string().describe(
    "Full project path including group/namespace",
  ),
  description: z.string().nullable().describe("Project description"),
  visibility: z.string().describe(
    "Project visibility level (private/internal/public)",
  ),
  defaultBranch: z.string().nullable().describe("Default branch name"),
  starCount: z.number().describe("Number of stars"),
  forksCount: z.number().describe("Number of forks"),
  openIssuesCount: z.number().describe("Number of open issues"),
  archived: z.boolean().describe("Whether the project is archived"),
  topics: z.array(z.string()).describe("Topics/tags assigned to the project"),
  webUrl: z.string().describe("Web URL for the project"),
  createdAt: z.string().describe("Timestamp the project was created"),
  lastActivityAt: z.string().describe("Timestamp of last project activity"),
  fetchedAt: z.string().describe("Timestamp this info was fetched"),
  durationMs: z.number().optional().describe(
    "Method execution duration in milliseconds",
  ),
  collectedBy: z.string().optional().describe(
    "Extension that collected this data",
  ),
});

const MergeRequestSchema = z.object({
  iid: z.number().describe("Merge request internal ID (project-scoped)"),
  title: z.string().describe("Merge request title"),
  state: z.string().describe("Merge request state (opened/closed/merged)"),
  author: z.object({ username: z.string() }).nullable().describe(
    "Merge request author, or null if unavailable",
  ),
  sourceBranch: z.string().describe("Source branch"),
  targetBranch: z.string().describe("Target branch"),
  draft: z.boolean().describe("Whether the merge request is a draft"),
  createdAt: z.string().describe("Timestamp the merge request was created"),
  updatedAt: z.string().describe(
    "Timestamp the merge request was last updated",
  ),
  mergedAt: z.string().nullable().default(null).describe(
    "Timestamp the merge request was merged, or null if not merged. " +
      "Enables downstream review-outcome / unblock-rate analysis.",
  ),
  approvers: z.array(z.string()).default([]).describe(
    "Usernames who approved (reviewed) this merge request. Enables " +
      "cross-boundary review attribution: an approver helps the MR author.",
  ),
  labels: z.array(z.string()).describe("Labels applied to the merge request"),
});

const MergeRequestListSchema = z.object({
  project: z.string().describe("Project the merge requests belong to"),
  mergeRequests: z.array(MergeRequestSchema).describe(
    "Merge requests matching the queried state",
  ),
  count: z.number().describe("Number of merge requests returned"),
  truncated: z.boolean().describe(
    "Whether more merge requests exist beyond this page",
  ),
  state: z.string().describe("State filter used for the query"),
  fetchedAt: z.string().describe("Timestamp the list was fetched"),
  durationMs: z.number().optional().describe(
    "Method execution duration in milliseconds",
  ),
  collectedBy: z.string().optional().describe(
    "Extension that collected this data",
  ),
});

const CommitSchema = z.object({
  id: z.string().describe("Commit SHA"),
  shortId: z.string().describe("Abbreviated commit SHA"),
  title: z.string().describe("Commit title (first line of the message)"),
  authorName: z.string().describe("Commit author name"),
  authorEmail: z.string().describe("Commit author email"),
  committedDate: z.string().describe("ISO 8601 timestamp the commit was made"),
  webUrl: z.string().default("").describe("Web URL for the commit"),
});

const CommitListSchema = z.object({
  project: z.string().describe("Project the commits belong to"),
  ref: z.string().default("").describe(
    "Branch or ref the commits were listed from (empty = default branch)",
  ),
  commits: z.array(CommitSchema).describe("Commits matching the query"),
  count: z.number().describe("Number of commits returned"),
  truncated: z.boolean().describe(
    "Whether more commits exist beyond this page",
  ),
  since: z.string().default("").describe(
    "Lower time bound applied to the query (ISO 8601), empty if none",
  ),
  fetchedAt: z.string().describe("Timestamp the list was fetched"),
  durationMs: z.number().optional().describe(
    "Method execution duration in milliseconds",
  ),
  collectedBy: z.string().optional().describe(
    "Extension that collected this data",
  ),
});

const CommitDetailSchema = z.object({
  project: z.string().describe("Project the commit belongs to"),
  requestedSha: z.string().describe("SHA (full or abbreviated) as requested"),
  id: z.string().describe("Full commit SHA"),
  shortId: z.string().describe("Abbreviated commit SHA"),
  title: z.string().describe("Commit title (first line of the message)"),
  message: z.string().describe("Full commit message"),
  authorName: z.string().describe("Commit author name"),
  authorEmail: z.string().describe("Commit author email"),
  authoredDate: z.string().describe(
    "ISO 8601 timestamp the commit was authored",
  ),
  committerName: z.string().describe("Committer name"),
  committerEmail: z.string().describe("Committer email"),
  committedDate: z.string().describe("ISO 8601 timestamp the commit was made"),
  parentIds: z.array(z.string()).describe("Parent commit SHAs"),
  stats: z.object({
    additions: z.number(),
    deletions: z.number(),
    total: z.number(),
  }).nullable().describe("Line change counts, null if GitLab omitted them"),
  webUrl: z.string().describe("Web URL for the commit"),
  fetchedAt: z.string().describe("Timestamp the commit was fetched"),
  durationMs: z.number().optional().describe(
    "Method execution duration in milliseconds",
  ),
  collectedBy: z.string().optional().describe(
    "Extension that collected this data",
  ),
});

const IssueSchema = z.object({
  iid: z.number().describe("Issue internal ID (project-scoped)"),
  title: z.string().describe("Issue title"),
  state: z.string().describe("Issue state (opened/closed)"),
  author: z.object({ username: z.string() }).nullable().describe(
    "Issue author, or null if unavailable",
  ),
  createdAt: z.string().describe("Timestamp the issue was created"),
  updatedAt: z.string().describe("Timestamp the issue was last updated"),
  labels: z.array(z.string()).describe("Labels applied to the issue"),
});

const IssueListSchema = z.object({
  project: z.string().describe("Project the issues belong to"),
  issues: z.array(IssueSchema).describe("Issues matching the queried state"),
  count: z.number().describe("Number of issues returned"),
  truncated: z.boolean().describe("Whether more issues exist beyond this page"),
  state: z.string().describe("State filter used for the query"),
  fetchedAt: z.string().describe("Timestamp the list was fetched"),
  durationMs: z.number().optional().describe(
    "Method execution duration in milliseconds",
  ),
  collectedBy: z.string().optional().describe(
    "Extension that collected this data",
  ),
});

const IssueDetailSchema = z.object({
  project: z.string().describe("Project the issue belongs to"),
  iid: z.number().describe("Issue internal ID (project-scoped)"),
  title: z.string().describe("Issue title"),
  description: z.string().describe("Issue description body"),
  state: z.string().describe("Issue state (opened/closed)"),
  webUrl: z.string().describe("Web URL for the issue"),
  labels: z.array(z.string()).describe("Labels applied to the issue"),
  createdAt: z.string().describe("Timestamp the issue was created"),
  updatedAt: z.string().describe("Timestamp the issue was last updated"),
  id: z.number().optional().describe(
    "Issue global ID (instance-wide, stable; absent in data written before 2026.12.20.1)",
  ),
  reference: z.string().optional().describe(
    "Full issue reference, e.g. group/project#12",
  ),
  assignees: z.array(z.string()).optional().describe(
    "Assignee usernames",
  ),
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

const NoteSchema = z.object({
  id: z.number().describe("Note ID"),
  body: z.string().describe("Note body text"),
  author: z.object({ username: z.string() }).nullable().describe(
    "Note author, or null if unavailable",
  ),
  createdAt: z.string().describe("Timestamp the note was created"),
  system: z.boolean().optional().describe(
    "Whether GitLab generated the note (label, state and link changes); set by list_issue_notes",
  ),
});

const NoteListSchema = z.object({
  project: z.string().describe("Project the noteable belongs to"),
  noteableType: z.string().describe(
    "Type of the commented-on object (issue/merge_request)",
  ),
  noteableIid: z.number().describe("Internal ID of the commented-on object"),
  notes: z.array(NoteSchema).describe("Notes/comments returned"),
  count: z.number().describe("Number of notes returned"),
  truncated: z.boolean().describe("Whether older notes exist beyond this page"),
  fetchedAt: z.string().describe("Timestamp the notes were fetched"),
  durationMs: z.number().optional().describe(
    "Method execution duration in milliseconds",
  ),
  collectedBy: z.string().optional().describe(
    "Extension that collected this data",
  ),
});

// A single note inside a discussion thread. `file`/`line` are the slim diff
// position (null for a general, non-diff comment).
const DiscussionNoteSchema = z.object({
  id: z.number().describe("Note ID"),
  author: z.string().nullable().describe(
    "Note author's username, or null if unavailable",
  ),
  body: z.string().describe("Note body text"),
  createdAt: z.string().describe("Timestamp the note was created"),
  file: z.string().nullable().describe(
    "File path the note is anchored to, null for a general comment",
  ),
  line: z.number().nullable().describe(
    "Line number the note is anchored to, null for a general comment",
  ),
});

// A discussion (thread). Resolution state, location, and opener are hoisted to
// the top level so CEL can filter/count without reaching into `notes`, e.g.
// size(discussions.filter(d, d.resolvable && !d.resolved)).
const DiscussionSchema = z.object({
  // GraphQL discussion gid — the exact id add_mr_note(discussionId) and
  // resolve_mr_discussion consume.
  id: z.string().describe("GraphQL discussion gid"),
  resolvable: z.boolean().describe("Whether the discussion can be resolved"),
  resolved: z.boolean().describe(
    "Whether the discussion is currently resolved",
  ),
  resolvedBy: z.string().nullable().describe(
    "Username who resolved the discussion, null if unresolved",
  ),
  // Location + opener, hoisted from the thread's root note.
  file: z.string().nullable().describe(
    "File path the discussion is anchored to, null for a general comment",
  ),
  line: z.number().nullable().describe(
    "Line number the discussion is anchored to, null for a general comment",
  ),
  author: z.string().nullable().describe("Username who opened the discussion"),
  createdAt: z.string().describe("Timestamp the discussion was opened"),
  notes: z.array(DiscussionNoteSchema).describe(
    "Notes in this discussion thread",
  ),
});

const DiscussionListSchema = z.object({
  project: z.string().describe("Project the merge request belongs to"),
  iid: z.number().describe("Merge request internal ID"),
  discussions: z.array(DiscussionSchema).describe(
    "Discussion threads on the merge request",
  ),
  truncated: z.boolean().describe(
    "Whether more discussions exist beyond this page",
  ),
  fetchedAt: z.string().describe("Timestamp the discussions were fetched"),
  durationMs: z.number().optional().describe(
    "Method execution duration in milliseconds",
  ),
  collectedBy: z.string().optional().describe(
    "Extension that collected this data",
  ),
});

const DiscussionResolutionSchema = z.object({
  project: z.string().describe("Project the merge request belongs to"),
  iid: z.number().describe("Merge request internal ID"),
  discussionId: z.string().describe(
    "GraphQL discussion gid that was resolved/unresolved",
  ),
  resolved: z.boolean().describe("Resulting resolution state"),
  resolvedBy: z.string().nullable().describe(
    "Username who resolved the discussion, null if unresolved",
  ),
  fetchedAt: z.string().describe("Timestamp the resolution was recorded"),
  durationMs: z.number().optional().describe(
    "Method execution duration in milliseconds",
  ),
  collectedBy: z.string().optional().describe(
    "Extension that collected this data",
  ),
});

const NoteDeletedSchema = z.object({
  project: z.string().describe("Project the merge request belongs to"),
  iid: z.number().describe("Merge request internal ID"),
  noteId: z.number().describe("Deleted note's ID"),
  deleted: z.boolean().describe("Whether the deletion was confirmed"),
  fetchedAt: z.string().describe("Timestamp the deletion was recorded"),
  durationMs: z.number().optional().describe(
    "Method execution duration in milliseconds",
  ),
  collectedBy: z.string().optional().describe(
    "Extension that collected this data",
  ),
});

const MrAssigneesSchema = z.object({
  project: z.string().describe("Project the merge request belongs to"),
  iid: z.number().describe("Merge request internal ID"),
  // Resulting assignee usernames after the set (empty when unassigned).
  assignees: z.array(z.string()).describe(
    "Resulting assignee usernames after the operation (empty when unassigned)",
  ),
  fetchedAt: z.string().describe("Timestamp the assignees were recorded"),
  durationMs: z.number().optional().describe(
    "Method execution duration in milliseconds",
  ),
  collectedBy: z.string().optional().describe(
    "Extension that collected this data",
  ),
});

const MrReviewersSchema = z.object({
  project: z.string().describe("Project the merge request belongs to"),
  iid: z.number().describe("Merge request internal ID"),
  // Resulting reviewer usernames after the set (empty when cleared).
  reviewers: z.array(z.string()).describe(
    "Resulting reviewer usernames after the operation (empty when cleared)",
  ),
  fetchedAt: z.string().describe("Timestamp the reviewers were recorded"),
  durationMs: z.number().optional().describe(
    "Method execution duration in milliseconds",
  ),
  collectedBy: z.string().optional().describe(
    "Extension that collected this data",
  ),
});

const UnassignResultSchema = z.object({
  project: z.string().describe("Project the merge requests belong to"),
  // The user removed from each MR (the authenticated user unless overridden).
  username: z.string().describe(
    "The user removed from each MR (the authenticated user unless overridden)",
  ),
  // Only confirmed removals land here (user absent from the resulting
  // assignees). Anything unconfirmable — null payload, no mergeRequest, or the
  // user still present after a REMOVE — goes to `failed` instead.
  results: z.array(z.object({
    iid: z.number().describe("Merge request internal ID"),
    // Assignees remaining after removal — proof co-assignees are preserved.
    remainingAssignees: z.array(z.string()).describe(
      "Assignees remaining after removal — proof co-assignees are preserved",
    ),
  })).describe("Confirmed removals, one entry per successfully updated MR"),
  // Per-MR failures (permission denied, missing MR); one bad MR does not sink
  // the batch.
  failed: z.array(z.object({
    iid: z.number().describe("Merge request internal ID"),
    error: z.string().describe("Why the removal could not be confirmed"),
  })).describe("Per-MR failures; one bad MR does not sink the batch"),
  fetchedAt: z.string().describe("Timestamp the batch was executed"),
  durationMs: z.number().optional().describe(
    "Method execution duration in milliseconds",
  ),
  collectedBy: z.string().optional().describe(
    "Extension that collected this data",
  ),
});

const IssueAssigneesSchema = z.object({
  project: z.string().describe("Project the issue belongs to"),
  iid: z.number().describe("Issue internal ID (project-scoped)"),
  // Resulting assignee usernames after the set (empty when unassigned).
  assignees: z.array(z.string()).describe(
    "Resulting assignee usernames after the operation (empty when unassigned)",
  ),
  fetchedAt: z.string().describe("Timestamp the assignees were recorded"),
  durationMs: z.number().optional().describe(
    "Method execution duration in milliseconds",
  ),
  collectedBy: z.string().optional().describe(
    "Extension that collected this data",
  ),
});

const WorkItemParentSchema = z.object({
  project: z.string().describe("Project the work item belongs to"),
  iid: z.number().describe("Work item internal ID (project-scoped)"),
  previousParent: z.string().nullable().describe(
    "Full reference of the parent before removal (null when it had none)",
  ),
  parent: z.string().nullable().describe(
    "Full reference of the parent after the operation (null when detached)",
  ),
  fetchedAt: z.string().describe("Timestamp the change was recorded"),
  durationMs: z.number().optional().describe(
    "Method execution duration in milliseconds",
  ),
  collectedBy: z.string().optional().describe(
    "Extension that collected this data",
  ),
});

const WorkItemTypeSchema = z.object({
  project: z.string().describe("Project the work item belongs to"),
  iid: z.number().describe("Work item internal ID (project-scoped)"),
  previousType: z.string().describe("Work item type before the conversion"),
  type: z.string().describe("Work item type after the conversion"),
  fetchedAt: z.string().describe("Timestamp the change was recorded"),
  durationMs: z.number().optional().describe(
    "Method execution duration in milliseconds",
  ),
  collectedBy: z.string().optional().describe(
    "Extension that collected this data",
  ),
});

const IssueUnassignResultSchema = z.object({
  project: z.string().describe("Project the issues belong to"),
  // The user removed from each issue (the authenticated user unless overridden).
  username: z.string().describe(
    "The user removed from each issue (the authenticated user unless overridden)",
  ),
  // Only confirmed removals land here (user absent from the resulting
  // assignees). Anything unconfirmable — null payload, no issue, or the user
  // still present after a REMOVE — goes to `failed` instead.
  results: z.array(z.object({
    iid: z.number().describe("Issue internal ID (project-scoped)"),
    // Assignees remaining after removal — proof co-assignees are preserved.
    remainingAssignees: z.array(z.string()).describe(
      "Assignees remaining after removal — proof co-assignees are preserved",
    ),
  })).describe("Confirmed removals, one entry per successfully updated issue"),
  // Per-issue failures (permission denied, missing issue); one bad issue does
  // not sink the batch.
  failed: z.array(z.object({
    iid: z.number().describe("Issue internal ID (project-scoped)"),
    error: z.string().describe("Why the removal could not be confirmed"),
  })).describe("Per-issue failures; one bad issue does not sink the batch"),
  fetchedAt: z.string().describe("Timestamp the batch was executed"),
  durationMs: z.number().optional().describe(
    "Method execution duration in milliseconds",
  ),
  collectedBy: z.string().optional().describe(
    "Extension that collected this data",
  ),
});

// Issue discussion threads reuse DiscussionSchema/DiscussionNoteSchema — same
// shape as MR discussions, just scoped to an issue. GitLab does not support
// resolving plain issue discussions (only MR/diff discussions), so unlike
// DiscussionListSchema's MR sibling there is no companion resolve method —
// `resolvable`/`resolved` will simply read false for issue threads.
const IssueDiscussionListSchema = z.object({
  project: z.string().describe("Project the issue belongs to"),
  iid: z.number().describe("Issue internal ID (project-scoped)"),
  discussions: z.array(DiscussionSchema).describe(
    "Discussion threads on the issue",
  ),
  truncated: z.boolean().describe(
    "Whether more discussions exist beyond this page",
  ),
  fetchedAt: z.string().describe("Timestamp the discussions were fetched"),
  durationMs: z.number().optional().describe(
    "Method execution duration in milliseconds",
  ),
  collectedBy: z.string().optional().describe(
    "Extension that collected this data",
  ),
});

const RemoveReviewerResultSchema = z.object({
  project: z.string().describe("Project the merge requests belong to"),
  // The reviewer removed from each MR (the authenticated user unless overridden).
  username: z.string().describe(
    "The reviewer removed from each MR (the authenticated user unless overridden)",
  ),
  // Only confirmed removals land here (user absent from the resulting
  // reviewers). Unconfirmable results — null payload, no mergeRequest, or the
  // user still present after a REMOVE — go to `failed` instead.
  results: z.array(z.object({
    iid: z.number().describe("Merge request internal ID"),
    // Reviewers remaining after removal — proof co-reviewers are preserved.
    remainingReviewers: z.array(z.string()).describe(
      "Reviewers remaining after removal — proof co-reviewers are preserved",
    ),
  })).describe("Confirmed removals, one entry per successfully updated MR"),
  failed: z.array(z.object({
    iid: z.number().describe("Merge request internal ID"),
    error: z.string().describe("Why the removal could not be confirmed"),
  })).describe("Per-MR failures; one bad MR does not sink the batch"),
  fetchedAt: z.string().describe("Timestamp the batch was executed"),
  durationMs: z.number().optional().describe(
    "Method execution duration in milliseconds",
  ),
  collectedBy: z.string().optional().describe(
    "Extension that collected this data",
  ),
});

const ReleaseSchema = z.object({
  tagName: z.string().describe("Git tag associated with the release"),
  name: z.string().describe("Release title"),
  createdAt: z.string().describe("Timestamp the release was created"),
  releasedAt: z.string().describe("Timestamp the release was/will be released"),
  upcoming: z.boolean().describe(
    "Whether the release is upcoming (not yet released)",
  ),
});

const ReleaseListSchema = z.object({
  project: z.string().describe("Project the releases belong to"),
  releases: z.array(ReleaseSchema).describe("Releases for the project"),
  count: z.number().describe("Number of releases returned"),
  truncated: z.boolean().describe(
    "Whether more releases exist beyond this page",
  ),
  fetchedAt: z.string().describe("Timestamp the list was fetched"),
  durationMs: z.number().optional().describe(
    "Method execution duration in milliseconds",
  ),
  collectedBy: z.string().optional().describe(
    "Extension that collected this data",
  ),
});

const PipelineSchema = z.object({
  iid: z.number().describe("Pipeline internal ID"),
  name: z.string().nullable().describe("Pipeline name, if set"),
  status: z.string().describe("Current pipeline status"),
  source: z.string().describe(
    "What triggered the pipeline (push, schedule, etc.)",
  ),
  ref: z.string().describe("Git ref the pipeline ran against"),
  createdAt: z.string().describe("Timestamp the pipeline was created"),
  updatedAt: z.string().describe("Timestamp the pipeline was last updated"),
});

const PipelineListSchema = z.object({
  project: z.string().describe("Project the pipelines belong to"),
  pipelines: z.array(PipelineSchema).describe(
    "Recent pipelines for the project",
  ),
  count: z.number().describe("Number of pipelines returned"),
  truncated: z.boolean().describe(
    "Whether more pipelines exist beyond this page",
  ),
  fetchedAt: z.string().describe("Timestamp the list was fetched"),
  durationMs: z.number().optional().describe(
    "Method execution duration in milliseconds",
  ),
  collectedBy: z.string().optional().describe(
    "Extension that collected this data",
  ),
});

const LabelSchema = z.object({
  name: z.string().describe("Label name"),
  color: z.string().describe("Label color"),
  description: z.string().nullable().describe("Label description"),
});

const LabelListSchema = z.object({
  project: z.string().describe("Project the labels belong to"),
  labels: z.array(LabelSchema).describe("Labels defined on the project"),
  count: z.number().describe("Number of labels returned"),
  truncated: z.boolean().describe("Whether more labels exist beyond this page"),
  fetchedAt: z.string().describe("Timestamp the list was fetched"),
  durationMs: z.number().optional().describe(
    "Method execution duration in milliseconds",
  ),
  collectedBy: z.string().optional().describe(
    "Extension that collected this data",
  ),
});

const MemberSchema = z.object({
  username: z.string().describe("Member's GitLab username"),
  name: z.string().describe("Member's display name"),
  accessLevel: z.number().describe(
    "GitLab access level (10=Guest, 20=Reporter, 30=Developer, 40=Maintainer, 50=Owner)",
  ),
});

const MemberListSchema = z.object({
  project: z.string().describe("Project the members belong to"),
  members: z.array(MemberSchema).describe("Members of the project"),
  count: z.number().describe("Number of members returned"),
  truncated: z.boolean().describe(
    "Whether more members exist beyond this page",
  ),
  fetchedAt: z.string().describe("Timestamp the list was fetched"),
  durationMs: z.number().optional().describe(
    "Method execution duration in milliseconds",
  ),
  collectedBy: z.string().optional().describe(
    "Extension that collected this data",
  ),
});

const BranchSchema = z.object({
  name: z.string().describe("Branch name"),
  protected: z.boolean().describe("Whether the branch is protected"),
  default: z.boolean().describe("Whether this is the project's default branch"),
});

const BranchListSchema = z.object({
  project: z.string().describe("Project the branches belong to"),
  branches: z.array(BranchSchema).describe("Branches on the project"),
  count: z.number().describe("Number of branches returned"),
  truncated: z.boolean().describe(
    "Whether more branches exist beyond this page",
  ),
  fetchedAt: z.string().describe("Timestamp the list was fetched"),
  durationMs: z.number().optional().describe(
    "Method execution duration in milliseconds",
  ),
  collectedBy: z.string().optional().describe(
    "Extension that collected this data",
  ),
});

const DashboardMRSchema = z.object({
  project: z.string().describe("Project the merge request belongs to"),
  iid: z.number().describe("Merge request internal ID"),
  // GitLab-flavored, cross-project unique reference (e.g. group/project!123).
  // Autolinks in GitLab markdown; unambiguous in cross-project lists. Optional
  // for read-back parity with dashboards written before this field existed.
  reference: z.string().optional().describe(
    "GitLab-flavored cross-project reference (e.g. group/project!123)",
  ),
  title: z.string().describe("Merge request title"),
  author: z.string().describe("Merge request author's username"),
  updatedAt: z.string().describe(
    "Timestamp the merge request was last updated",
  ),
  draft: z.boolean().describe("Whether the merge request is a draft"),
  labels: z.array(z.string()).describe("Labels applied to the merge request"),
  webUrl: z.string().describe("Web URL for the merge request"),
  commented: z.boolean().describe(
    "Whether the authenticated user has commented",
  ),
  approvedByMe: z.boolean().describe(
    "Whether the authenticated user has approved",
  ),
  myReviewState: z
    .enum(["pending", "reviewed", "approved", "unapproved"])
    .nullable()
    .describe("The authenticated user's review state, null if not a reviewer"),
  // Head pipeline status (success, failed, running, etc.) — null when no
  // pipeline exists. Optional for read-back parity with dashboards written
  // before this field existed.
  pipelineStatus: z.string().nullable().optional().describe(
    "Head pipeline status (success, failed, running, etc.), null when no pipeline exists",
  ),
});

const TodoSchema = z.object({
  id: z.string().describe("Todo gid"),
  action: z.string().describe(
    "What triggered the todo (e.g. mentioned, assigned)",
  ),
  body: z.string().describe("Todo body text"),
  targetType: z.string().describe(
    "Type of the target object (MERGEREQUEST, ISSUE, etc.)",
  ),
  targetUrl: z.string().describe("URL of the target object"),
  project: z.string().nullable().describe(
    "Display name of the project the todo belongs to",
  ),
  // Work-item iid parsed from targetUrl (null for targets without one).
  // Optional so dashboards written before this field existed still validate.
  iid: z.number().nullable().optional().describe(
    "Work-item iid parsed from targetUrl, null for targets without one",
  ),
  // GitLab-flavored, cross-project unique reference derived from targetUrl:
  // group/project!123 for MRs, group/project#123 for issues (null otherwise).
  reference: z.string().nullable().optional().describe(
    "GitLab-flavored cross-project reference derived from targetUrl",
  ),
  // Target's lifecycle state (opened/closed/merged) for MR/issue targets, null
  // otherwise. Hoisted so "is this todo stale" is a flat CEL filter. Only
  // list_todos populates it; the capped dashboard leaves it null. Optional so
  // dashboards written before this field existed still validate.
  targetState: z.string().nullable().optional().describe(
    "Target's lifecycle state (opened/closed/merged), null when unavailable",
  ),
  author: z.string().describe("Username who triggered the todo"),
  createdAt: z.string().describe("Timestamp the todo was created"),
});

const DashboardSchema = z.object({
  username: z.string().describe("Authenticated user's GitLab username"),
  reviewing: z.array(DashboardMRSchema).describe(
    "MRs where the user is a reviewer",
  ),
  assigned: z.array(DashboardMRSchema).describe("MRs assigned to the user"),
  authored: z.array(DashboardMRSchema).describe("MRs authored by the user"),
  todos: z.array(TodoSchema).describe("Pending todos, capped at 20"),
  totalCount: z.number().describe("Total items across all dashboard sections"),
  truncated: z.boolean().describe("Whether any section hit its page cap"),
  fetchedAt: z.string().describe("Timestamp the dashboard was fetched"),
  durationMs: z.number().optional().describe(
    "Method execution duration in milliseconds",
  ),
  collectedBy: z.string().optional().describe(
    "Extension that collected this data",
  ),
});

const TodoListSchema = z.object({
  // All pending (or requested-state) todos for the authenticated user, fetched
  // across every page — unlike the dashboard, which caps todos at 20. Each
  // carries a hoisted `targetState`, so stale todos are a flat CEL filter:
  // `todos.filter(t, t.targetState in ["merged", "closed"])`.
  todos: z.array(TodoSchema).describe(
    "All todos for the authenticated user matching the requested state, across every page",
  ),
  count: z.number().describe("Number of todos returned"),
  // True when the safety cap (maxTodos) was hit before all pages were read.
  truncated: z.boolean().describe(
    "Whether the safety cap (maxTodos) was hit before all pages were read",
  ),
  fetchedAt: z.string().describe("Timestamp the list was fetched"),
  durationMs: z.number().optional().describe(
    "Method execution duration in milliseconds",
  ),
  collectedBy: z.string().optional().describe(
    "Extension that collected this data",
  ),
});

const BulkTodoResultSchema = z.object({
  // Todos confirmed done — todoMarkDone returned a non-null payload with no
  // errors. Anything unconfirmable (null payload, errors) goes to `failed`.
  results: z.array(z.object({
    id: z.string().describe("Todo id"),
    state: z.string().describe("Resulting todo state"),
  })).describe("Todos confirmed marked done"),
  // Per-todo failures; one bad id never sinks the batch.
  failed: z.array(z.object({
    id: z.string().describe("Todo id"),
    error: z.string().describe("Why the todo could not be confirmed done"),
  })).describe(
    "Per-todo failures; one bad id never sinks the batch, but a timeout " +
      "stops it and the rest are recorded as not attempted",
  ),
  // Total ids submitted (results.length + failed.length).
  count: z.number().describe(
    "Total ids submitted (results.length + failed.length)",
  ),
  fetchedAt: z.string().describe("Timestamp the batch was executed"),
  durationMs: z.number().optional().describe(
    "Method execution duration in milliseconds",
  ),
  collectedBy: z.string().optional().describe(
    "Extension that collected this data",
  ),
});

const MergeStatusSchema = z.object({
  project: z.string().describe("Project the merge request belongs to"),
  iid: z.number().describe("Merge request internal ID"),
  title: z.string().describe("Merge request title"),
  state: z.string().describe("Merge request state"),
  draft: z.boolean().describe("Whether the merge request is a draft"),
  sourceBranch: z.string().nullable().describe("Source branch"),
  targetBranch: z.string().nullable().describe("Target branch"),
  webUrl: z.string().nullable().describe("Web URL for the merge request"),
  mergeable: z.boolean().nullable().describe(
    "Whether the merge request can currently merge",
  ),
  // GitLab's detailed_merge_status enum, e.g. mergeable, need_rebase, conflict,
  // ci_must_pass, not_approved, discussions_not_resolved, draft_status.
  detailedMergeStatus: z.string().nullable().describe(
    "GitLab's detailed_merge_status enum (e.g. mergeable, need_rebase, conflict)",
  ),
  conflicts: z.boolean().nullable().describe(
    "Whether there are merge conflicts",
  ),
  headPipelineStatus: z.string().nullable().describe(
    "Status of the head pipeline",
  ),
  // Head pipeline id — feed to get_pipeline_jobs to drill into CI failures.
  headPipelineId: z.number().nullable().describe(
    "Head pipeline id — feed to get_pipeline_jobs to drill into CI failures",
  ),
  // Human-readable reasons the MR cannot merge (empty when mergeable).
  blockers: z.array(z.string()).describe(
    "Human-readable reasons the MR cannot merge (empty when mergeable)",
  ),
  summary: z.string().describe("Plain-English summary of mergeability"),
  fetchedAt: z.string().describe("Timestamp the status was fetched"),
  durationMs: z.number().optional().describe(
    "Method execution duration in milliseconds",
  ),
  collectedBy: z.string().optional().describe(
    "Extension that collected this data",
  ),
});

const PipelineJobSchema = z.object({
  id: z.number().describe("Job ID"),
  name: z.string().describe("Job name"),
  stage: z.string().describe("Pipeline stage the job belongs to"),
  status: z.string().describe("Current job status"),
  // GitLab failure_reason: script_failure (real/code) vs runner_system_failure,
  // stuck_or_timeout_failure, job_execution_timeout, api_failure (transient).
  failureReason: z.string().nullable().describe(
    "GitLab failure_reason (script_failure is a real/code failure; " +
      "runner_system_failure, stuck_or_timeout_failure, job_execution_timeout, " +
      "api_failure are transient)",
  ),
  allowFailure: z.boolean().describe(
    "Whether the job is allowed to fail without blocking the pipeline",
  ),
  webUrl: z.string().nullable().describe("Web URL for the job"),
});

const PipelineJobsSchema = z.object({
  project: z.string().describe("Project the pipeline belongs to"),
  pipelineId: z.number().describe("Pipeline ID"),
  scope: z.string().nullable().describe(
    "Status scope filter applied to the query",
  ),
  jobs: z.array(PipelineJobSchema).describe("Jobs matching the scope filter"),
  count: z.number().describe("Number of jobs returned"),
  // true when the pipeline has more jobs than one page (100) returned.
  truncated: z.boolean().describe(
    "True when the pipeline has more jobs than one page (100) returned",
  ),
  fetchedAt: z.string().describe("Timestamp the jobs were fetched"),
  durationMs: z.number().optional().describe(
    "Method execution duration in milliseconds",
  ),
  collectedBy: z.string().optional().describe(
    "Extension that collected this data",
  ),
});

const JobLogSchema = z.object({
  project: z.string().describe("Project the job belongs to"),
  jobId: z.number().describe("Job ID"),
  totalLines: z.number().describe("Total lines in the full job trace"),
  returnedLines: z.number().describe("Number of lines returned (the tail)"),
  truncated: z.boolean().describe(
    "Whether the returned tail is shorter than the full trace",
  ),
  // Tail of the job trace. Common credential patterns are redacted, but CI logs
  // can still leak secrets — treat as sensitive.
  log: z.string().describe(
    "Tail of the job trace. Common credential patterns are redacted, but " +
      "treat as sensitive — CI logs can still leak secrets",
  ),
  fetchedAt: z.string().describe("Timestamp the log was fetched"),
  durationMs: z.number().optional().describe(
    "Method execution duration in milliseconds",
  ),
  collectedBy: z.string().optional().describe(
    "Extension that collected this data",
  ),
});

const FileContentSchema = z.object({
  project: z.string().describe("Project the file belongs to"),
  ref: z.string().describe("Branch, tag, or commit the file was read at"),
  path: z.string().describe("File path within the repository"),
  content: z.string().describe(
    "File content, redacted for common credential patterns; truncated at " +
      `${MAX_FILE_BYTES / 1000}KB (bytes) for very large files`,
  ),
  truncated: z.boolean().describe(
    "Whether the content was cut off at the size cap",
  ),
  fetchedAt: z.string().describe("Timestamp the file was fetched"),
  durationMs: z.number().optional().describe(
    "Method execution duration in milliseconds",
  ),
  collectedBy: z.string().optional().describe(
    "Extension that collected this data",
  ),
});

// Cap on downstream pipelines visited by retry_pipeline.
const MAX_DOWNSTREAM_PIPELINES = 50;

const RetryResultSchema = z.object({
  project: z.string().describe("Project the job/pipeline belongs to"),
  kind: z.enum(["job", "pipeline"]).describe(
    "Whether a job or a pipeline was retried",
  ),
  // The id retried (job id or pipeline id).
  id: z.number().describe("The id retried (job id or pipeline id)"),
  // For job retries, the id of the new job GitLab created.
  newJobId: z.number().nullable().describe(
    "For job retries, the id of the new job GitLab created; null for pipeline retries",
  ),
  status: z.string().describe("Resulting status after the retry"),
  retriedJobIds: z.array(z.number()).optional().describe(
    "For pipeline retries, ids of the failed jobs that were re-run in the downstream pipelines (the pipeline's own failed jobs are retried by the pipeline retry itself)",
  ),
  failedRetries: z.array(z.string()).optional().describe(
    "For pipeline retries, retry or lookup steps that failed",
  ),
  truncated: z.boolean().optional().describe(
    "For pipeline retries, true when a list page or the downstream-pipeline cap left part of the chain unvisited",
  ),
  fetchedAt: z.string().describe("Timestamp the retry was triggered"),
  durationMs: z.number().optional().describe(
    "Method execution duration in milliseconds",
  ),
  collectedBy: z.string().optional().describe(
    "Extension that collected this data",
  ),
});

const RebaseResultSchema = z.object({
  project: z.string().describe("Project the merge request belongs to"),
  iid: z.number().describe("Merge request internal ID"),
  // "rebased" (finished clean), "error" (see mergeError), or "in_progress"
  // (still running when polling gave up — re-check with get_merge_request).
  status: z.enum(["rebased", "error", "in_progress"]).describe(
    "Rebase outcome: rebased (finished clean), error (see mergeError), or " +
      "in_progress (still running when polling gave up)",
  ),
  mergeError: z.string().nullable().describe(
    "Error message if the rebase failed",
  ),
  fetchedAt: z.string().describe("Timestamp the rebase was triggered"),
  durationMs: z.number().optional().describe(
    "Method execution duration in milliseconds",
  ),
  collectedBy: z.string().optional().describe(
    "Extension that collected this data",
  ),
});

const PipelineCancelSchema = z.object({
  project: z.string().describe("Project the pipeline belongs to"),
  pipelineId: z.number().describe("Pipeline ID"),
  status: z.string().describe("Resulting pipeline status after cancelling"),
  webUrl: z.string().nullable().describe("Web URL for the pipeline"),
  cancelledAt: z.string().describe("Timestamp the cancellation was triggered"),
  durationMs: z.number().optional().describe(
    "Method execution duration in milliseconds",
  ),
  collectedBy: z.string().optional().describe(
    "Extension that collected this data",
  ),
});

const PipelineByIidSchema = z.object({
  project: z.string().describe("Project the pipeline belongs to"),
  iid: z.number().describe("Pipeline internal ID (project-scoped)"),
  id: z.number().describe(
    "Pipeline global ID — the id get_pipeline_jobs and retry_pipeline require",
  ),
  status: z.string().describe("Current pipeline status"),
  webUrl: z.string().nullable().describe("Web URL for the pipeline"),
  fetchedAt: z.string().describe("Timestamp the pipeline was resolved"),
  durationMs: z.number().optional().describe(
    "Method execution duration in milliseconds",
  ),
  collectedBy: z.string().optional().describe(
    "Extension that collected this data",
  ),
});

const PipelineBridgeSchema = z.object({
  id: z.number().describe("Bridge job ID"),
  name: z.string().describe("Bridge job name"),
  status: z.string().describe("Bridge job status"),
  downstreamPipelineId: z.number().nullable().describe(
    "ID of the downstream (child) pipeline the bridge triggered, null if none",
  ),
  downstreamPipelineStatus: z.string().nullable().describe(
    "Status of the downstream pipeline, null if none",
  ),
  downstreamPipelineWebUrl: z.string().nullable().describe(
    "Web URL of the downstream pipeline, null if none",
  ),
});

const PipelineBridgesSchema = z.object({
  project: z.string().describe("Project the pipeline belongs to"),
  pipelineId: z.number().describe("Pipeline ID"),
  bridges: z.array(PipelineBridgeSchema).describe(
    "Bridge (trigger) jobs in the pipeline, each fanning out to a downstream pipeline",
  ),
  count: z.number().describe("Number of bridges returned"),
  truncated: z.boolean().describe(
    "Whether more bridges exist beyond this page",
  ),
  fetchedAt: z.string().describe("Timestamp the bridges were fetched"),
  durationMs: z.number().optional().describe(
    "Method execution duration in milliseconds",
  ),
  collectedBy: z.string().optional().describe(
    "Extension that collected this data",
  ),
});

const PipelineScheduleSchema = z.object({
  id: z.number().describe("Pipeline schedule ID"),
  project: z.string().describe("Project the schedule belongs to"),
  description: z.string().describe("Schedule description"),
  ref: z.string().describe("Git ref the schedule runs against"),
  cron: z.string().describe(
    "Cron expression controlling when the schedule runs",
  ),
  cronTimezone: z.string().describe(
    "Timezone the cron expression is evaluated in",
  ),
  active: z.boolean().describe("Whether the schedule is active"),
  variables: z.array(z.object({
    key: z.string().describe("Variable name"),
    value: z.string().describe("Variable value"),
  })).describe("CI/CD variables set for pipelines created by this schedule"),
  webUrl: z.string().nullable().describe("Web URL for the schedule"),
  createdAt: z.string().describe("Timestamp the schedule was created"),
  durationMs: z.number().optional().describe(
    "Method execution duration in milliseconds",
  ),
  collectedBy: z.string().optional().describe(
    "Extension that collected this data",
  ),
});

const PipelineSchedulePlayResultSchema = z.object({
  project: z.string().describe("Project the schedule belongs to"),
  scheduleId: z.number().describe("Pipeline schedule ID"),
  message: z.string().describe("GitLab's response message (e.g. 202 Accepted)"),
  triggeredAt: z.string().describe("Timestamp the schedule was played"),
  durationMs: z.number().optional().describe(
    "Method execution duration in milliseconds",
  ),
  collectedBy: z.string().optional().describe(
    "Extension that collected this data",
  ),
});

const BranchCreateResultSchema = z.object({
  project: z.string().describe("Project the branch belongs to"),
  name: z.string().describe("New branch name"),
  ref: z.string().describe("Ref the branch was created from"),
  commitSha: z.string().describe("SHA of the commit the branch now points at"),
  webUrl: z.string().nullable().describe("Web URL for the branch"),
  createdAt: z.string().describe("Timestamp the branch was created"),
  durationMs: z.number().optional().describe(
    "Method execution duration in milliseconds",
  ),
  collectedBy: z.string().optional().describe(
    "Extension that collected this data",
  ),
});

const CommitFileResultSchema = z.object({
  project: z.string().describe("Project the commit belongs to"),
  branch: z.string().describe("Branch the commit was made on"),
  filePath: z.string().describe("File path that was created or updated"),
  action: z.enum(["create", "update"]).describe(
    "Whether the file was newly created or an existing file was updated",
  ),
  commitId: z.string().describe("Commit SHA"),
  shortId: z.string().describe("Abbreviated commit SHA"),
  message: z.string().describe("Commit message"),
  webUrl: z.string().nullable().describe("Web URL for the commit"),
  durationMs: z.number().optional().describe(
    "Method execution duration in milliseconds",
  ),
  collectedBy: z.string().optional().describe(
    "Extension that collected this data",
  ),
});

const RepositoryTreeEntrySchema = z.object({
  id: z.string().describe("Blob or tree SHA"),
  name: z.string().describe("File or directory name"),
  type: z.enum(["blob", "tree", "commit"]).describe(
    "Entry kind: blob (file), tree (directory), or commit (submodule)",
  ),
  path: z.string().describe("Full path of the entry within the repository"),
  mode: z.string().describe("Git file mode"),
});

const RepositoryTreeSchema = z.object({
  project: z.string().describe("Project the tree belongs to"),
  path: z.string().describe("Directory path listed (empty = repository root)"),
  ref: z.string().describe("Branch, tag, or commit the tree was listed at"),
  entries: z.array(RepositoryTreeEntrySchema).describe(
    "Entries directly under the listed path",
  ),
  count: z.number().describe("Number of entries returned"),
  truncated: z.boolean().describe(
    "Whether more entries exist beyond the pages fetched",
  ),
  fetchedAt: z.string().describe("Timestamp the tree was fetched"),
  durationMs: z.number().optional().describe(
    "Method execution duration in milliseconds",
  ),
  collectedBy: z.string().optional().describe(
    "Extension that collected this data",
  ),
});

const SearchScopeSchema = z.enum([
  "blobs",
  "commits",
  "issues",
  "merge_requests",
  "milestones",
  "notes",
  "projects",
  "snippet_titles",
  "users",
  "wiki_blobs",
]);

const SearchResultsSchema = z.object({
  query: z.string().describe("Search term"),
  scope: SearchScopeSchema.describe("Search scope"),
  project: z.string().nullable().describe(
    "Project the search was limited to, null if not project-scoped",
  ),
  group: z.string().nullable().describe(
    "Group the search was limited to, null if not group-scoped",
  ),
  state: z.string().nullable().describe(
    "State filter applied (issues/merge_requests only), null if none",
  ),
  results: z.array(z.record(z.string(), z.unknown())).describe(
    "Raw GitLab search result objects; their shape depends on scope",
  ),
  count: z.number().describe("Number of results returned"),
  truncated: z.boolean().describe(
    "Whether more results exist beyond the limit or page cap",
  ),
  fetchedAt: z.string().describe("Timestamp the search ran"),
  durationMs: z.number().optional().describe(
    "Method execution duration in milliseconds",
  ),
  collectedBy: z.string().optional().describe(
    "Extension that collected this data",
  ),
});

const ProjectVisibilitySchema = z.object({
  project: z.string().describe("Project path"),
  visibility: z.string().describe("Resulting project visibility"),
  webUrl: z.string().nullable().describe("Web URL for the project"),
  fetchedAt: z.string().describe("Timestamp the visibility change was applied"),
  durationMs: z.number().optional().describe(
    "Method execution duration in milliseconds",
  ),
  collectedBy: z.string().optional().describe(
    "Extension that collected this data",
  ),
});

const MrMergeEndpointCheckSchema = z.object({
  project: z.string().describe("Project the merge request belongs to"),
  iid: z.number().describe("Merge request internal ID"),
  url: z.string().describe("The merge endpoint URL that was probed"),
  status: z.number().describe("HTTP status returned by the OPTIONS probe"),
  allowHeader: z.string().nullable().describe(
    "The Allow header from the OPTIONS response — the verbs the endpoint permits",
  ),
  serverHeader: z.string().nullable().describe(
    "The Server header from the OPTIONS response",
  ),
  viaHeader: z.string().nullable().describe(
    "The Via header from the OPTIONS response — present when a proxy handled the request",
  ),
  bodySnippet: z.string().describe(
    "First 500 characters of the OPTIONS response body",
  ),
  checkedAt: z.string().describe("Timestamp the probe was sent"),
  durationMs: z.number().optional().describe(
    "Method execution duration in milliseconds",
  ),
  collectedBy: z.string().optional().describe(
    "Extension that collected this data",
  ),
});

const SnippetVisibilitySchema = z.enum(["private", "internal", "public"]);

const SnippetDetailSchema = z.object({
  id: z.number().describe("Snippet ID"),
  title: z.string().describe("Snippet title"),
  visibility: SnippetVisibilitySchema.describe("Snippet visibility"),
  webUrl: z.string().describe("Web URL for the snippet"),
  rawUrl: z.string().describe("Raw content URL for the whole snippet"),
  projectId: z.number().nullable().describe(
    "Project ID for a project snippet; null for an instance/personal snippet",
  ),
  fileCount: z.number().describe("Number of files in the snippet"),
  content: z.string().optional().describe(
    "Raw content of a fetched file, redacted for common credential " +
      `patterns; truncated at ${
        MAX_FILE_BYTES / 1000
      }KB (bytes); only present when a file's content was fetched`,
  ),
  contentTruncated: z.boolean().optional().describe(
    "Whether fetched content was cut off at the size cap; only present " +
      "when content was fetched",
  ),
  createdAt: z.string().describe("Timestamp the snippet was created"),
  fetchedAt: z.string().describe("Timestamp this data was fetched"),
  durationMs: z.number().optional().describe(
    "Method execution duration in milliseconds",
  ),
  collectedBy: z.string().optional().describe(
    "Extension that collected this data",
  ),
});

const SnippetListItemSchema = z.object({
  id: z.number().describe("Snippet ID"),
  title: z.string().describe("Snippet title"),
  visibility: SnippetVisibilitySchema.describe("Snippet visibility"),
  webUrl: z.string().describe("Web URL for the snippet"),
  fileCount: z.number().describe("Number of files in the snippet"),
});

const SnippetListSchema = z.object({
  snippets: z.array(SnippetListItemSchema).describe(
    "Snippets visible to the caller — personal snippets, or a project's " +
      "snippets when a project was given",
  ),
  truncated: z.boolean().describe(
    "Whether more pages existed past what was fetched",
  ),
  fetchedAt: z.string().describe("Timestamp the list was fetched"),
  durationMs: z.number().optional().describe(
    "Method execution duration in milliseconds",
  ),
  collectedBy: z.string().optional().describe(
    "Extension that collected this data",
  ),
});

const SnippetDeletedSchema = z.object({
  id: z.number().describe("Deleted snippet's ID"),
  project: z.string().nullable().describe(
    "Project the snippet belonged to; null for an instance/personal snippet",
  ),
  deleted: z.boolean().describe("Whether the deletion was confirmed"),
  fetchedAt: z.string().describe("Timestamp the deletion was recorded"),
  durationMs: z.number().optional().describe(
    "Method execution duration in milliseconds",
  ),
  collectedBy: z.string().optional().describe(
    "Extension that collected this data",
  ),
});

const IssueLinkTypeSchema = z.enum(["relates_to", "blocks", "is_blocked_by"]);

const LinkedIssueSchema = z.object({
  issueLinkId: z.number().describe(
    "ID of the link itself (what delete_issue_link takes)",
  ),
  linkType: IssueLinkTypeSchema.describe(
    "The link's type as read from this issue: relates_to, blocks (this " +
      "issue blocks the linked one) or is_blocked_by",
  ),
  id: z.number().describe("Linked issue's global ID"),
  iid: z.number().describe("Linked issue's internal ID (project-scoped)"),
  project: z.string().describe("Linked issue's project path"),
  reference: z.string().describe(
    "Linked issue's full reference, e.g. group/project#12",
  ),
  title: z.string().describe("Linked issue's title"),
  state: z.string().describe("Linked issue's state (opened/closed)"),
  webUrl: z.string().describe("Linked issue's web URL"),
});

const IssueLinkListSchema = z.object({
  project: z.string().describe("Project the issue belongs to"),
  iid: z.number().describe("Issue internal ID (project-scoped)"),
  links: z.array(LinkedIssueSchema).describe(
    "Every issue linked to this one, with the link's type from this side",
  ),
  count: z.number().describe("Number of links returned"),
  fetchedAt: z.string().describe("Timestamp the links were fetched"),
  durationMs: z.number().optional().describe(
    "Method execution duration in milliseconds",
  ),
  collectedBy: z.string().optional().describe(
    "Extension that collected this data",
  ),
});

const IssueLinkSchema = z.object({
  project: z.string().describe("Source issue's project path"),
  iid: z.number().describe("Source issue's internal ID"),
  targetProject: z.string().describe("Target issue's project path"),
  targetIid: z.number().describe("Target issue's internal ID"),
  issueLinkId: z.number().describe("ID of the created link"),
  linkType: IssueLinkTypeSchema.describe(
    "The link's type as GitLab stored it, read from the source issue " +
      "(GitLab without blocking-issue support stores relates_to)",
  ),
  fetchedAt: z.string().describe("Timestamp the link was created"),
  durationMs: z.number().optional().describe(
    "Method execution duration in milliseconds",
  ),
  collectedBy: z.string().optional().describe(
    "Extension that collected this data",
  ),
});

const IssueLinkDeletedSchema = z.object({
  project: z.string().describe("Issue's project path"),
  iid: z.number().describe("Issue internal ID the link was removed through"),
  issueLinkId: z.number().describe("ID of the removed link"),
  deleted: z.boolean().describe("Always true once GitLab removed the link"),
  fetchedAt: z.string().describe("Timestamp the link was removed"),
  durationMs: z.number().optional().describe(
    "Method execution duration in milliseconds",
  ),
  collectedBy: z.string().optional().describe(
    "Extension that collected this data",
  ),
});

// =============================================================================
// GraphQL Client
// =============================================================================

/**
 * Origin and path of a redirect Location, without query or fragment: an SSO
 * redirect can carry a signed state or code in the query string, and the
 * error text ends up in logs.
 */
function redirectTarget(location: string | null, base: string): string {
  if (!location) return "unknown location";
  try {
    const u = new URL(location, base);
    if (u.origin === "null") return "unsupported location";
    return `${u.origin}${u.pathname}`;
  } catch {
    return "unparseable location";
  }
}

/** How long one GitLab request may take, response body included. */
export const GITLAB_REQUEST_TIMEOUT_MS = 120_000;

/** The deadline for a job trace, which can run to tens of megabytes. */
export const JOB_TRACE_TIMEOUT_MS = 600_000;

/** A GitLab request that missed its deadline, before or while its body was read. */
export class GitLabTimeoutError extends Error {
  constructor(method: string, url: string, timeoutMs: number, cause: unknown) {
    const u = new URL(url);
    super(
      `GitLab ${method} ${u.origin}${u.pathname}: no response within ` +
        `${timeoutMs / 1000}s`,
      { cause },
    );
    this.name = "GitLabTimeoutError";
  }
}

/** RequestInit plus the deadline for this request (default GITLAB_REQUEST_TIMEOUT_MS). */
type TimedInit = RequestInit & { timeoutMs?: number };

function isTimeout(err: unknown): boolean {
  return err instanceof DOMException && err.name === "TimeoutError";
}

/**
 * fetch with a deadline, so a stalled GitLab cannot hold the model's lock
 * indefinitely. The deadline covers reading the body too: the returned
 * response's body reports a timeout as a GitLabTimeoutError, whichever reader
 * (json, text, a stream reader) consumes it. A caller's own signal is joined
 * with the deadline, not substituted for it.
 */
async function timedFetch(url: string, init: TimedInit): Promise<Response> {
  const { timeoutMs = GITLAB_REQUEST_TIMEOUT_MS, ...rest } = init;
  const method = rest.method ?? "GET";
  const deadline = AbortSignal.timeout(timeoutMs);
  const signal = rest.signal
    ? AbortSignal.any([rest.signal, deadline])
    : deadline;
  let resp: Response;
  try {
    resp = await fetch(url, { ...rest, signal });
  } catch (err) {
    if (isTimeout(err)) {
      throw new GitLabTimeoutError(method, url, timeoutMs, err);
    }
    throw err;
  }
  // GitLab never sends a status outside 100-599; one from a broken proxy
  // would also be rejected by the Response constructor below.
  if (resp.status < 100 || resp.status > 599) {
    await resp.body?.cancel();
    throw new Error(
      `GitLab ${method} ${new URL(url).origin}${
        new URL(url).pathname
      }: invalid HTTP status ${resp.status}`,
    );
  }
  if (resp.body === null || resp.status < 200) return resp;
  const reader = resp.body.getReader();
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        // Keep the original Response reachable: once it is collected, Deno
        // stops aborting its body when the signal fires. The test "a real
        // stalled body fails at the deadline" fails within 5s if this goes.
        void resp;
        const { done, value } = await reader.read();
        if (done) controller.close();
        else controller.enqueue(value);
      } catch (err) {
        controller.error(
          isTimeout(err)
            ? new GitLabTimeoutError(method, url, timeoutMs, err)
            : err,
        );
      }
    },
    cancel(reason) {
      return reader.cancel(reason);
    },
  });
  return new Response(body, {
    status: resp.status,
    statusText: resp.statusText,
    headers: resp.headers,
  });
}

/** Internals exposed for tests only. */
export const _internal = { timedFetch };

/**
 * fetch for authenticated GitLab requests. Deno strips only Authorization on
 * a cross-origin redirect, so a followed redirect (SSO front proxy, hostile
 * or compromised instance) would forward PRIVATE-TOKEN to another origin.
 * GitLab API endpoints used here do not redirect, so a 3xx is an error.
 */
async function apiFetch(url: string, init: TimedInit): Promise<Response> {
  const resp = await timedFetch(url, { ...init, redirect: "manual" });
  if (resp.status >= 300 && resp.status < 400) {
    await resp.body?.cancel();
    throw new Error(
      `GitLab ${
        init.method ?? "GET"
      } ${url}: unexpected redirect (${resp.status}) to ${
        redirectTarget(resp.headers.get("location"), url)
      } — refusing to follow it with the access token. If the project was moved or renamed, update the project argument to its new path.`,
    );
  }
  return resp;
}

async function graphqlRequest(
  host: string,
  token: string,
  query: string,
  variables?: Record<string, unknown>,
): Promise<any> {
  const resp = await apiFetch(`https://${host}/api/graphql`, {
    method: "POST",
    headers: {
      "PRIVATE-TOKEN": token,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ query, variables }),
  });
  if (!resp.ok) {
    const body = await resp.text();
    throw new Error(`GraphQL request failed: ${resp.status} ${body}`);
  }
  let result: any;
  try {
    result = await resp.json();
  } catch (err) {
    if (err instanceof GitLabTimeoutError) throw err;
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(
      `GraphQL response from ${host} was not valid JSON: ${msg}`,
      { cause: err },
    );
  }
  if (result.errors?.length) {
    throw new Error(
      `GraphQL errors: ${result.errors.map((e: any) => e.message).join("; ")}`,
    );
  }
  return result.data;
}

const DASHBOARD_QUERY = `
query dashboard($mrState: MergeRequestState, $perPage: Int!, $includeArchived: Boolean) {
  currentUser {
    username
    reviewRequestedMergeRequests(state: $mrState, first: $perPage, includeArchived: $includeArchived, sort: UPDATED_DESC) {
      nodes { iid title webUrl updatedAt draft project { fullPath } author { username } labels { nodes { title } } notes(last: 5) { nodes { author { username } } } approvedBy { nodes { username } } reviewers { nodes { username mergeRequestInteraction { reviewState } } } headPipeline { status } }
      pageInfo { hasNextPage }
    }
    assignedMergeRequests(state: $mrState, first: $perPage, includeArchived: $includeArchived, sort: UPDATED_DESC) {
      nodes { iid title webUrl updatedAt draft project { fullPath } author { username } labels { nodes { title } } notes(last: 5) { nodes { author { username } } } approvedBy { nodes { username } } reviewers { nodes { username mergeRequestInteraction { reviewState } } } headPipeline { status } }
      pageInfo { hasNextPage }
    }
    authoredMergeRequests(state: $mrState, first: $perPage, includeArchived: $includeArchived, sort: UPDATED_DESC) {
      nodes { iid title webUrl updatedAt draft project { fullPath } author { username } labels { nodes { title } } notes(last: 5) { nodes { author { username } } } approvedBy { nodes { username } } reviewers { nodes { username mergeRequestInteraction { reviewState } } } headPipeline { status } }
      pageInfo { hasNextPage }
    }
    todos(state: pending, first: 20) {
      nodes { id action body targetType targetUrl createdAt author { username } project { fullPath nameWithNamespace } }
      pageInfo { hasNextPage }
    }
  }
}`;

// Paginated, state-aware todos. Unlike DASHBOARD_QUERY (first: 20, no target),
// this pulls the target's lifecycle state via inline fragments so callers can
// classify stale todos without a per-item MR/issue fetch.
const LIST_TODOS_QUERY = `
query listTodos($state: [TodoStateEnum!], $first: Int!, $after: String) {
  currentUser {
    username
    todos(state: $state, first: $first, after: $after) {
      nodes {
        id action body targetType targetUrl createdAt
        author { username } project { fullPath nameWithNamespace }
        target {
          __typename
          ... on MergeRequest { state }
          ... on Issue { state }
        }
      }
      pageInfo { hasNextPage endCursor }
    }
  }
}`;

function mapDashboardMR(
  node: any,
  currentUser?: string,
): z.infer<typeof DashboardMRSchema> {
  const noteAuthors: string[] =
    node.notes?.nodes?.map((n: any) => n.author?.username).filter(Boolean) ??
      [];
  const approvers: string[] =
    node.approvedBy?.nodes?.map((a: any) => a.username).filter(Boolean) ?? [];
  const myReviewer = currentUser
    ? (node.reviewers?.nodes ?? []).find(
      (r: any) => r.username === currentUser,
    )
    : null;
  const rawState: string | null =
    myReviewer?.mergeRequestInteraction?.reviewState ?? null;
  const STATE_MAP: Record<
    string,
    "pending" | "reviewed" | "approved" | "unapproved"
  > = {
    "unreviewed": "pending",
    "reviewed": "reviewed",
    "approved": "approved",
    "requested_changes": "unapproved",
  };
  const normalized = rawState?.toLowerCase() ?? null;
  const myReviewState = normalized ? (STATE_MAP[normalized] ?? null) : null;
  const project = node.project?.fullPath ?? "";
  const iid = typeof node.iid === "string" ? parseInt(node.iid, 10) : node.iid;
  return {
    project,
    iid,
    // Omit rather than emit a malformed reference when the project path is
    // absent or the iid isn't a valid integer (e.g. GraphQL returned null).
    reference: project && Number.isInteger(iid)
      ? `${project}!${iid}`
      : undefined,
    title: node.title ?? "",
    author: node.author?.username ?? "",
    updatedAt: node.updatedAt ?? "",
    draft: node.draft ?? false,
    labels: node.labels?.nodes?.map((l: any) => l.title) ?? [],
    webUrl: node.webUrl ?? "",
    commented: currentUser ? noteAuthors.includes(currentUser) : false,
    approvedByMe: currentUser ? approvers.includes(currentUser) : false,
    myReviewState,
    pipelineStatus: node.headPipeline?.status
      ? String(node.headPipeline.status).toLowerCase()
      : null,
  };
}

// Parse the work-item iid from a GitLab MR/issue targetUrl. Only the
// `/-/(merge_requests|issues)/<iid>` tail is matched, so this is robust to
// subpath installs, nested subgroups, and trailing URL segments.
function iidFromTargetUrl(url: string): number | null {
  const m = url.match(/\/-\/(?:merge_requests|issues)\/(\d+)/);
  return m ? parseInt(m[1], 10) : null;
}

function mapTodo(node: any): z.infer<typeof TodoSchema> {
  // Build the reference from the authoritative project path (GraphQL fullPath),
  // the target type (MR → `!`, issue → `#`), and the iid parsed from the URL.
  // The todo's own `project` display field is a name, not a path, so it is kept
  // only for display and never used to form a reference.
  const fullPath: string | null = node.project?.fullPath ?? null;
  const iid = iidFromTargetUrl(node.targetUrl ?? "");
  const sep = node.targetType === "MERGEREQUEST"
    ? "!"
    : node.targetType === "ISSUE"
    ? "#"
    : null;
  const reference = fullPath && iid !== null && sep
    ? `${fullPath}${sep}${iid}`
    : null;
  return {
    id: node.id ?? "",
    action: node.action ?? "",
    body: node.body ?? "",
    targetType: node.targetType ?? "",
    targetUrl: node.targetUrl ?? "",
    project: node.project?.nameWithNamespace ?? null,
    iid,
    reference,
    // node.target is only present in the list_todos query (MR/Issue inline
    // fragments). The dashboard query omits it, so this is null there.
    targetState: node.target?.state
      ? String(node.target.state).toLowerCase()
      : null,
    author: node.author?.username ?? "",
    createdAt: node.createdAt ?? "",
  };
}

// =============================================================================
// GraphQL Queries
// =============================================================================

const PROJECTS_QUERY = `
query projects($first: Int!) {
  projects(membership: true, first: $first, sort: "latest_activity_desc") {
    nodes {
      name fullPath description visibility starCount forksCount
      lastActivityAt archived topics
      repository { rootRef }
    }
    pageInfo { hasNextPage }
  }
}`;

const PROJECT_INFO_QUERY = `
query projectInfo($fullPath: ID!) {
  project(fullPath: $fullPath) {
    name fullPath description visibility starCount forksCount
    archived topics webUrl createdAt lastActivityAt
    openIssuesCount
    repository { rootRef }
  }
}`;

const MERGE_REQUESTS_QUERY = `
query mergeRequests($fullPath: ID!, $state: MergeRequestState, $first: Int!) {
  project(fullPath: $fullPath) {
    mergeRequests(state: $state, first: $first, sort: UPDATED_DESC) {
      nodes {
        iid title state draft createdAt updatedAt mergedAt
        sourceBranch targetBranch
        author { username }
        approvedBy { nodes { username } }
        labels { nodes { title } }
      }
      pageInfo { hasNextPage }
    }
  }
}`;

const ISSUES_QUERY = `
query issues($fullPath: ID!, $state: IssuableState, $first: Int!) {
  project(fullPath: $fullPath) {
    issues(state: $state, first: $first, sort: UPDATED_DESC) {
      nodes {
        iid title state createdAt updatedAt
        author { username }
        labels { nodes { title } }
      }
      pageInfo { hasNextPage }
    }
  }
}`;

const RELEASES_QUERY = `
query releases($fullPath: ID!, $first: Int!) {
  project(fullPath: $fullPath) {
    releases(first: $first, sort: RELEASED_AT_DESC) {
      nodes { tagName name createdAt releasedAt upcomingRelease }
      pageInfo { hasNextPage }
    }
  }
}`;

const PIPELINES_QUERY = `
query pipelines($fullPath: ID!, $first: Int!) {
  project(fullPath: $fullPath) {
    pipelines(first: $first) {
      nodes { iid status source ref createdAt updatedAt }
      pageInfo { hasNextPage }
    }
  }
}`;

const ISSUE_NOTES_QUERY = `
query issueNotes($fullPath: ID!, $iid: String!, $first: Int!, $after: String) {
  project(fullPath: $fullPath) {
    issue(iid: $iid) {
      notes(first: $first, after: $after) {
        nodes { id body createdAt system author { username } }
        pageInfo { hasNextPage endCursor }
      }
    }
  }
}`;

/** Most notes list_issue_notes reads; pages of 100 up to this many. */
const ISSUE_NOTES_MAX = 1000;

const ISSUE_DETAIL_FIELDS = `id iid title description state webUrl
      reference(full: true)
      labels { nodes { title } }
      assignees { nodes { username } }
      createdAt updatedAt`;

const GET_ISSUE_QUERY = `
query getIssue($fullPath: ID!, $iid: String!) {
  project(fullPath: $fullPath) {
    issue(iid: $iid) {
      ${ISSUE_DETAIL_FIELDS}
    }
  }
}`;

const GET_ISSUE_BY_ID_QUERY = `
query getIssueById($id: IssueID!) {
  issue(id: $id) {
    ${ISSUE_DETAIL_FIELDS}
  }
}`;

const MR_NOTES_QUERY = `
query mrNotes($fullPath: ID!, $iid: String!, $last: Int!) {
  project(fullPath: $fullPath) {
    mergeRequest(iid: $iid) {
      notes(last: $last) {
        nodes { id body createdAt author { username } }
        pageInfo { hasPreviousPage }
      }
    }
  }
}`;

const MARK_TODO_DONE_MUTATION = `
mutation todoMarkDone($id: TodoID!) {
  todoMarkDone(input: { id: $id }) {
    todo { id state }
    errors
  }
}`;

const PIPELINE_BY_IID_QUERY = `
query pipelineByIid($fullPath: ID!, $iid: ID!) {
  project(fullPath: $fullPath) {
    pipeline(iid: $iid) {
      id status
    }
  }
}`;

const MR_STATUS_QUERY = `
query mrStatus($fullPath: ID!, $iid: String!) {
  project(fullPath: $fullPath) {
    mergeRequest(iid: $iid) {
      iid title state draft
      sourceBranch targetBranch webUrl
      detailedMergeStatus
      mergeable
      conflicts
      headPipeline { id status }
    }
  }
}`;

/**
 * Plain-English reasons keyed by GitLab's detailed_merge_status (GraphQL returns
 * the enum upper-cased). Unlisted values fall back to a humanized form.
 */
const MERGE_STATUS_EXPLANATION: Record<string, string> = {
  MERGEABLE: "ready to merge",
  NEED_REBASE: "the source branch is behind the target and must be rebased",
  CONFLICT: "there are merge conflicts with the target branch",
  CI_MUST_PASS: "a required CI/CD pipeline must succeed first",
  CI_STILL_RUNNING: "the CI/CD pipeline is still running",
  DRAFT_STATUS: "the merge request is marked as a draft",
  NOT_APPROVED: "required approvals are missing",
  DISCUSSIONS_NOT_RESOLVED: "there are unresolved discussions",
  NOT_OPEN: "the merge request is not open",
  BLOCKED_STATUS: "it is blocked by another merge request",
  EXTERNAL_STATUS_CHECKS: "external status checks must pass",
  REQUESTED_CHANGES: "changes were requested in review",
  CHECKING: "GitLab is still checking mergeability — try again shortly",
  UNCHECKED: "mergeability has not been checked yet",
  PREPARING: "GitLab is still preparing the merge request",
};

/** Max status polls for a triggered rebase before reporting it still in progress. */
const REBASE_MAX_POLLS = 15;

/**
 * Delay between rebase status polls, in ms. Env-overridable so tests can run the
 * loop fast; defaults to 2s and falls back safely if env access is denied.
 */
function rebasePollMs(): number {
  try {
    const v = Number(Deno.env.get("SWAMP_GITLAB_REBASE_POLL_MS"));
    return Number.isFinite(v) && v > 0 ? v : 2000;
  } catch {
    return 2000;
  }
}

const LABELS_QUERY = `
query labels($fullPath: ID!, $first: Int!) {
  project(fullPath: $fullPath) {
    labels(first: $first) {
      nodes { title color description }
      pageInfo { hasNextPage }
    }
  }
}`;

const MEMBERS_QUERY = `
query members($fullPath: ID!, $first: Int!) {
  project(fullPath: $fullPath) {
    projectMembers(first: $first) {
      nodes { user { username name } accessLevel { integerValue } }
      pageInfo { hasNextPage }
    }
  }
}`;

// Only declare/pass the optional input fields the caller supplied. GitLab
// rejects the whole mutation if CreateIssueInput lacks a declared field, and
// `weight` exists only on EE. CreateIssueInput has no assigneeUsernames, so
// assignees are applied afterwards via issueSetAssignees.
function buildCreateIssueMutation(optional: {
  description: boolean;
  labels: boolean;
  milestoneId: boolean;
  dueDate: boolean;
  confidential: boolean;
  weight: boolean;
}): string {
  const decls = ["$projectPath: ID!", "$title: String!"];
  const inputs = ["projectPath: $projectPath", "title: $title"];
  const add = (on: boolean, name: string, type: string) => {
    if (!on) return;
    decls.push(`$${name}: ${type}`);
    inputs.push(`${name}: $${name}`);
  };
  add(optional.description, "description", "String");
  add(optional.labels, "labels", "[String!]");
  add(optional.milestoneId, "milestoneId", "MilestoneID");
  add(optional.dueDate, "dueDate", "ISO8601Date");
  add(optional.confidential, "confidential", "Boolean");
  add(optional.weight, "weight", "Int");
  return `
mutation createIssue(${decls.join(", ")}) {
  createIssue(input: { ${inputs.join(", ")} }) {
    issue {
      id iid title description state webUrl reference(full: true)
      labels { nodes { title } } createdAt updatedAt
      assignees { nodes { username } }
    }
    errors
  }
}`;
}

const CREATE_NOTE_MUTATION = `
mutation createNote($noteableId: NoteableID!, $body: String!) {
  createNote(input: { noteableId: $noteableId, body: $body }) {
    note { id body createdAt author { username } }
    errors
  }
}`;

// Reply into an existing thread. Separate from CREATE_NOTE_MUTATION so the
// top-level path (also used by add_issue_note) is untouched.
const REPLY_NOTE_MUTATION = `
mutation replyNote($noteableId: NoteableID!, $discussionId: DiscussionID!, $body: String!) {
  createNote(input: { noteableId: $noteableId, discussionId: $discussionId, body: $body }) {
    note { id body createdAt author { username } }
    errors
  }
}`;

const RESOLVE_DISCUSSION_MUTATION = `
mutation resolveDiscussion($id: DiscussionID!, $resolve: Boolean!) {
  discussionToggleResolve(input: { id: $id, resolve: $resolve }) {
    discussion { id resolved resolvedBy { username } }
    errors
  }
}`;

const MR_DISCUSSIONS_QUERY = `
query mrDiscussions($fullPath: ID!, $iid: String!, $first: Int!) {
  project(fullPath: $fullPath) {
    mergeRequest(iid: $iid) {
      discussions(first: $first) {
        nodes {
          id
          resolvable
          resolved
          resolvedBy { username }
          notes(first: 100) {
            nodes {
              id system body createdAt author { username }
              position { filePath oldLine newLine }
            }
          }
        }
        pageInfo { hasNextPage }
      }
    }
  }
}`;

// Mirrors MR_DISCUSSIONS_QUERY exactly, scoped to an issue instead of an MR.
// GitLab's Note type exposes `position` generically; it is simply null for
// non-diff (issue) notes, same as a general MR comment.
const ISSUE_DISCUSSIONS_QUERY = `
query issueDiscussions($fullPath: ID!, $iid: String!, $first: Int!) {
  project(fullPath: $fullPath) {
    issue(iid: $iid) {
      discussions(first: $first) {
        nodes {
          id
          resolvable
          resolved
          resolvedBy { username }
          notes(first: 100) {
            nodes {
              id system body createdAt author { username }
              position { filePath oldLine newLine }
            }
          }
        }
        pageInfo { hasNextPage }
      }
    }
  }
}`;

const UPDATE_NOTE_MUTATION = `
mutation updateNote($id: NoteID!, $body: String!) {
  updateNote(input: { id: $id, body: $body }) {
    note { id body createdAt author { username } }
    errors
  }
}`;

const DESTROY_NOTE_MUTATION = `
mutation destroyNote($id: NoteID!) {
  destroyNote(input: { id: $id }) {
    note { id }
    errors
  }
}`;

// operationMode REPLACE sets the full assignee set: [] unassigns, one username
// assigns one (all GitLab CE supports), multiple assigns many (EE/Premium).
const SET_ASSIGNEES_MUTATION = `
mutation setAssignees($projectPath: ID!, $iid: String!, $usernames: [String!]!) {
  mergeRequestSetAssignees(input: { projectPath: $projectPath, iid: $iid, assigneeUsernames: $usernames, operationMode: REPLACE }) {
    mergeRequest { iid assignees { nodes { username } } }
    errors
  }
}`;

// operationMode REMOVE drops the given usernames and leaves every other
// assignee in place — atomic, no read-modify-write, so no race and no risk of
// clobbering a co-assignee. Removing a user who isn't assigned is a no-op.
const REMOVE_ASSIGNEES_MUTATION = `
mutation removeAssignees($projectPath: ID!, $iid: String!, $usernames: [String!]!) {
  mergeRequestSetAssignees(input: { projectPath: $projectPath, iid: $iid, assigneeUsernames: $usernames, operationMode: REMOVE }) {
    mergeRequest { iid assignees { nodes { username } } }
    errors
  }
}`;

// operationMode REPLACE sets the full assignee set: [] unassigns, one username
// assigns one (all GitLab CE supports), multiple assigns many (EE/Premium).
// Mirrors SET_ASSIGNEES_MUTATION exactly, swapped to the issueSetAssignees mutation.
const SET_ISSUE_ASSIGNEES_MUTATION = `
mutation setIssueAssignees($projectPath: ID!, $iid: String!, $usernames: [String!]!) {
  issueSetAssignees(input: { projectPath: $projectPath, iid: $iid, assigneeUsernames: $usernames, operationMode: REPLACE }) {
    issue { iid assignees { nodes { username } } }
    errors
  }
}`;

// operationMode REMOVE drops the given usernames and leaves every other
// assignee in place — atomic, no read-modify-write. Mirrors
// REMOVE_ASSIGNEES_MUTATION exactly, swapped to the issueSetAssignees mutation.
const REMOVE_ISSUE_ASSIGNEES_MUTATION = `
mutation removeIssueAssignees($projectPath: ID!, $iid: String!, $usernames: [String!]!) {
  issueSetAssignees(input: { projectPath: $projectPath, iid: $iid, assigneeUsernames: $usernames, operationMode: REMOVE }) {
    issue { iid assignees { nodes { username } } }
    errors
  }
}`;

const REMOVE_REVIEWERS_MUTATION = `
mutation removeReviewers($projectPath: ID!, $iid: String!, $usernames: [String!]!) {
  mergeRequestSetReviewers(input: { projectPath: $projectPath, iid: $iid, reviewerUsernames: $usernames, operationMode: REMOVE }) {
    mergeRequest { iid reviewers { nodes { username } } }
    errors
  }
}`;

const SET_REVIEWERS_MUTATION = `
mutation setReviewers($projectPath: ID!, $iid: String!, $usernames: [String!]!) {
  mergeRequestSetReviewers(input: { projectPath: $projectPath, iid: $iid, reviewerUsernames: $usernames, operationMode: REPLACE }) {
    mergeRequest { iid reviewers { nodes { username } } }
    errors
  }
}`;

const CURRENT_USER_QUERY = `
query { currentUser { username } }`;

const CREATE_MR_MUTATION = `
mutation createMR($projectPath: ID!, $title: String!, $sourceBranch: String!, $targetBranch: String!, $description: String) {
  mergeRequestCreate(input: { projectPath: $projectPath, title: $title, sourceBranch: $sourceBranch, targetBranch: $targetBranch, description: $description }) {
    mergeRequest { iid title state draft createdAt updatedAt sourceBranch targetBranch author { username } labels { nodes { title } } }
    errors
  }
}`;

const LABEL_CREATE_MUTATION = `
mutation labelCreate($projectPath: ID!, $title: String!, $color: String!, $description: String) {
  labelCreate(input: { projectPath: $projectPath, title: $title, color: $color, description: $description }) {
    label { title color description }
    errors
  }
}`;

// Work items: the REST issues API cannot touch hierarchy or type, so these
// go through the work-item GraphQL API. Each method has its own lookup:
// `hasParent` needs GitLab 17.2+, and keeping it out of the type lookup lets
// convert_work_item_type run on older instances. The type lookup also returns
// the project's work item types so a type name can resolve to its global ID.
const WORK_ITEM_PARENT_QUERY = `
query workItemParent($fullPath: ID!, $iid: String!) {
  project(fullPath: $fullPath) {
    workItems(iid: $iid) {
      nodes {
        id
        widgets { ... on WorkItemWidgetHierarchy { hasParent parent { reference(full: true) } } }
      }
    }
  }
}`;

const WORK_ITEM_TYPE_QUERY = `
query workItemType($fullPath: ID!, $iid: String!) {
  project(fullPath: $fullPath) {
    workItems(iid: $iid) {
      nodes {
        id
        workItemType { name }
      }
    }
    workItemTypes { nodes { id name } }
  }
}`;

const REMOVE_WORK_ITEM_PARENT_MUTATION = `
mutation removeWorkItemParent($id: WorkItemID!) {
  workItemUpdate(input: { id: $id, hierarchyWidget: { parentId: null } }) {
    workItem { widgets { ... on WorkItemWidgetHierarchy { hasParent parent { reference(full: true) } } } }
    errors
  }
}`;

const CONVERT_WORK_ITEM_MUTATION = `
mutation convertWorkItem($id: WorkItemID!, $typeId: WorkItemsTypeID!) {
  workItemConvert(input: { id: $id, workItemTypeId: $typeId }) {
    workItem { workItemType { name } }
    errors
  }
}`;

// Helpers for extracting GraphQL global IDs
const ISSUE_ID_QUERY = `
query issueId($fullPath: ID!, $iid: String!) {
  project(fullPath: $fullPath) { issue(iid: $iid) { id } }
}`;

const MR_ID_QUERY = `
query mrId($fullPath: ID!, $iid: String!) {
  project(fullPath: $fullPath) { mergeRequest(iid: $iid) { id } }
}`;

// The hierarchy widget is the only widget carrying `hasParent`; other widgets
// come back as empty objects from the inline fragment. `hasParent` is read
// separately from `parent` because GitLab nulls `parent` when the token
// cannot read it (confidential, or in a project the token cannot see), and
// that must not be mistaken for having no parent. Returns null when the
// hierarchy widget is absent.
function workItemHierarchy(
  workItem: any,
): { hasParent: boolean; parent: string | null } | null {
  const hierarchy = (workItem?.widgets ?? []).find((w: any) =>
    w && "hasParent" in w
  );
  if (!hierarchy) return null;
  const parent: string | null = hierarchy.parent?.reference ?? null;
  return { hasParent: hierarchy.hasParent === true || parent !== null, parent };
}

async function lookupWorkItem(
  host: string,
  token: string,
  query: string,
  project: string,
  iid: number,
  method: string,
): Promise<{ workItem: any; types: Array<{ id: string; name: string }> }> {
  const data = await graphqlRequest(host, token, query, {
    fullPath: project,
    iid: String(iid),
  });
  const workItem = data.project?.workItems?.nodes?.[0];
  if (!workItem) {
    throw new Error(`${method}: work item ${project}#${iid} not found`);
  }
  return { workItem, types: data.project?.workItemTypes?.nodes ?? [] };
}

// =============================================================================
// GraphQL Mappers
// =============================================================================

function gqlMapProject(node: any): z.infer<typeof ProjectSchema> {
  return {
    name: node.name ?? "",
    pathWithNamespace: node.fullPath ?? "",
    description: node.description ?? null,
    visibility: node.visibility ?? "private",
    starCount: node.starCount ?? 0,
    forksCount: node.forksCount ?? 0,
    lastActivityAt: node.lastActivityAt ?? "",
    defaultBranch: node.repository?.rootRef ?? null,
    archived: node.archived ?? false,
    topics: node.topics ?? [],
  };
}

function gqlMapMR(node: any): z.infer<typeof MergeRequestSchema> {
  return {
    iid: typeof node.iid === "string" ? parseInt(node.iid, 10) : node.iid,
    title: node.title ?? "",
    state: node.state ?? "",
    author: node.author ? { username: node.author.username } : null,
    sourceBranch: node.sourceBranch ?? "",
    targetBranch: node.targetBranch ?? "",
    draft: node.draft ?? false,
    createdAt: node.createdAt ?? "",
    updatedAt: node.updatedAt ?? "",
    mergedAt: node.mergedAt ?? null,
    approvers: node.approvedBy?.nodes?.map((a: any) => a?.username).filter(
      Boolean,
    ) ?? [],
    labels: node.labels?.nodes?.map((l: any) => l.title) ?? [],
  };
}

function gqlMapIssue(node: any): z.infer<typeof IssueSchema> {
  return {
    iid: typeof node.iid === "string" ? parseInt(node.iid, 10) : node.iid,
    title: node.title ?? "",
    state: node.state ?? "",
    author: node.author ? { username: node.author.username } : null,
    createdAt: node.createdAt ?? "",
    updatedAt: node.updatedAt ?? "",
    labels: node.labels?.nodes?.map((l: any) => l.title) ?? [],
  };
}

// Maps a GraphQL issue node into the issueDetail shape. Unlike gqlMapIssue,
// this includes description and webUrl, matching the fields selected by
// GET_ISSUE_QUERY and the create/update issue mutations.
function gqlMapIssueDetail(
  node: any,
  project: string,
): Omit<
  z.infer<typeof IssueDetailSchema>,
  "fetchedAt" | "durationMs" | "collectedBy"
> {
  return {
    project,
    iid: typeof node.iid === "string" ? parseInt(node.iid, 10) : node.iid,
    title: node.title ?? "",
    description: node.description ?? "",
    state: node.state ?? "",
    webUrl: node.webUrl ?? "",
    labels: node.labels?.nodes?.map((l: any) => l.title) ?? [],
    createdAt: node.createdAt ?? "",
    updatedAt: node.updatedAt ?? "",
    ...issueIdentityFields(node),
  };
}

/** The numeric ID at the end of a GraphQL global ID (gid://gitlab/Issue/123). */
function numericGid(gid: unknown): number | undefined {
  if (typeof gid === "number") return gid;
  if (typeof gid !== "string") return undefined;
  const match = /\/(\d+)$/.exec(gid);
  return match ? parseInt(match[1], 10) : undefined;
}

/**
 * The optional identity fields of an issue node (global ID, full reference,
 * assignees), each present only when the query selected it, so data from a
 * query that did not stays as it was.
 */
function issueIdentityFields(
  node: any,
): Pick<z.infer<typeof IssueDetailSchema>, "id" | "reference" | "assignees"> {
  const id = numericGid(node.id);
  return {
    ...(id === undefined ? {} : { id }),
    ...(typeof node.reference === "string"
      ? { reference: node.reference }
      : {}),
    ...(Array.isArray(node.assignees?.nodes)
      ? { assignees: node.assignees.nodes.map((n: any) => n.username) }
      : {}),
  };
}

/** The project path in a full issue reference (group/sub/project#12). */
function projectOfReference(reference: string): string | undefined {
  const at = reference.lastIndexOf("#");
  return at > 0 ? reference.slice(0, at) : undefined;
}

function gqlMapNote(node: any): z.infer<typeof NoteSchema> {
  const rawId = node.id ?? "";
  // Extract numeric ID from gid://gitlab/Note/123
  const numId = typeof rawId === "string"
    ? parseInt(rawId.split("/").pop() ?? "0", 10)
    : rawId;
  return {
    id: numId,
    body: node.body ?? "",
    author: node.author ? { username: node.author.username } : null,
    createdAt: node.createdAt ?? "",
    ...(typeof node.system === "boolean" ? { system: node.system } : {}),
  };
}

/**
 * `milestone` argument for create_issue: a positive integer id, a
 * numeric-looking string id, or a title. A string of only zeros would parse
 * to id 0, which names no milestone, so it is rejected like the number 0.
 */
const createMilestoneArg = z.union([
  z.number().int().positive(),
  z.string().min(1).refine((s) => !/^0+$/.test(s), {
    message: "milestone id must be a positive integer",
  }),
]);

/**
 * `milestone` argument for update_issue. Same as create_issue, except that 0
 * (or a string of only zeros) is allowed: the REST edit-issue API reads
 * `milestone_id: 0` as "unassign the milestone".
 */
const updateMilestoneArg = z.union([
  z.number().int().nonnegative(),
  z.string().min(1),
]);

/**
 * Resolve a `milestone` argument (a numeric id, a numeric-looking string, or
 * a title) to GitLab's numeric milestone id. Neither the GraphQL nor REST
 * issue write APIs accept a milestone title directly, so a title is looked
 * up via REST (GET /milestones?search=) and matched exactly. Throws if zero
 * or more than one milestone matches the title.
 */
async function resolveMilestoneId(
  host: string,
  token: string,
  project: string,
  milestone: number | string,
): Promise<number> {
  if (typeof milestone === "number") return milestone;
  if (/^\d+$/.test(milestone)) return parseInt(milestone, 10);
  const client = new GitLabClient(host, token);
  const { data } = await client.getProjectList(project, "/milestones", {
    search: milestone,
    per_page: "100",
  });
  const matches = (data as Array<{ id: number; title: string }>).filter(
    (m) => m.title === milestone,
  );
  if (matches.length === 0) {
    throw new Error(
      `resolveMilestoneId: no milestone titled "${milestone}" found in ${project}`,
    );
  }
  if (matches.length > 1) {
    throw new Error(
      `resolveMilestoneId: multiple milestones titled "${milestone}" found in ${project}`,
    );
  }
  return matches[0].id;
}

// =============================================================================
// REST API Client (kept for merge accept + branches which lack GraphQL)
// =============================================================================

/** Response from a list endpoint including pagination state. */
interface ListResponse {
  data: any;
  truncated: boolean;
}

class GitLabClient {
  private readonly baseUrl: string;
  private readonly token: string;

  constructor(host: string, token: string) {
    this.baseUrl = `https://${host}/api/v4`;
    this.token = token;
  }

  private headers(): Record<string, string> {
    return { "PRIVATE-TOKEN": this.token, "Content-Type": "application/json" };
  }

  private projectUrl(project: string): string {
    return `${this.baseUrl}/projects/${encodeURIComponent(project)}`;
  }

  /** Public accessor for the project's base API URL, for diagnostics that need to report the exact URL probed. */
  baseProjectUrl(project: string): string {
    return this.projectUrl(project);
  }

  /** GET a list scoped to a project, returning data + truncation flag. */
  async getProjectList(
    project: string,
    path: string,
    params?: Record<string, string>,
  ): Promise<ListResponse> {
    const url = new URL(`${this.projectUrl(project)}${path}`);
    if (params) {
      for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
    }
    const resp = await apiFetch(url.toString(), { headers: this.headers() });
    if (!resp.ok) {
      const body = await resp.text();
      throw new Error(
        `GitLab GET ${project}${path}: ${resp.status} ${body}`,
      );
    }
    const nextPage = resp.headers.get("x-next-page");
    return {
      data: await resp.json(),
      truncated: !!nextPage && nextPage !== "",
    };
  }

  async put(
    project: string,
    path: string,
    body: Record<string, unknown>,
  ): Promise<any> {
    const resp = await apiFetch(`${this.projectUrl(project)}${path}`, {
      method: "PUT",
      headers: this.headers(),
      body: JSON.stringify(body),
    });
    if (!resp.ok) {
      const text = await resp.text();
      throw new Error(`GitLab PUT ${project}${path}: ${resp.status} ${text}`);
    }
    return resp.json();
  }

  async post(
    project: string,
    path: string,
    body: Record<string, unknown> = {},
  ): Promise<any> {
    const resp = await apiFetch(`${this.projectUrl(project)}${path}`, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify(body),
    });
    if (!resp.ok) {
      const text = await resp.text();
      throw new Error(`GitLab POST ${project}${path}: ${resp.status} ${text}`);
    }
    return resp.json();
  }

  /** GET a project endpoint returning raw text (e.g. a job trace, not JSON). */
  async getProjectText(
    project: string,
    path: string,
    timeoutMs?: number,
  ): Promise<string> {
    const resp = await apiFetch(`${this.projectUrl(project)}${path}`, {
      headers: this.headers(),
      timeoutMs,
    });
    if (!resp.ok) {
      const text = await resp.text();
      throw new Error(`GitLab GET ${project}${path}: ${resp.status} ${text}`);
    }
    return resp.text();
  }

  /**
   * Like getProjectText, but returns null on a 404 instead of throwing, so
   * callers can probe multiple candidate paths (e.g. disambiguating a ref
   * that may contain slashes) without treating "not this one" as fatal.
   * Rejects binary content (images, archives, compiled artifacts) rather
   * than decoding it as corrupted text. Detection sniffs the fetched bytes
   * for a NUL byte rather than trusting Content-Type alone — GitLab's
   * raw-file endpoint commonly serves extension-less text files
   * (Dockerfile, Jenkinsfile, Makefile) as application/octet-stream.
   * The body is read up to maxBytes and the rest of the stream is
   * discarded, so a huge file doesn't get fully buffered into memory
   * before the caller's own size cap trims it back down.
   */
  async getProjectTextOrNull(
    project: string,
    path: string,
    maxBytes: number,
  ): Promise<{ text: string; truncated: boolean } | null> {
    const resp = await apiFetch(`${this.projectUrl(project)}${path}`, {
      headers: this.headers(),
    });
    if (resp.status === 404) return null;
    if (!resp.ok) {
      const text = await resp.text();
      throw new Error(`GitLab GET ${project}${path}: ${resp.status} ${text}`);
    }
    const { bytes, truncated } = await readBoundedBytes(resp, maxBytes);
    if (isBinaryContent(bytes)) {
      throw new Error(
        `GitLab GET ${project}${path}: binary content detected — get_file only supports text/code files`,
      );
    }
    // Only the truncated case can have a dangling multi-byte sequence at
    // the tail caused by our own cap — an untruncated read is the complete
    // file, and trimming its genuine trailing bytes on a UTF-8 heuristic
    // would silently corrupt non-UTF-8 (e.g. Latin-1) text that happens to
    // end in a byte matching a UTF-8 lead-byte pattern.
    const text = truncated
      ? decodeUtf8TrimmingIncompleteTail(bytes)
      : new TextDecoder().decode(bytes);
    return { text, truncated };
  }

  /**
   * Sends a non-mutating OPTIONS probe to a project endpoint and reports
   * back the raw status and headers, without throwing on a non-2xx status —
   * unlike every other client method, the point of this one IS the failure
   * status (e.g. distinguishing a proxy's 405 from GitLab's own).
   */
  async optionsRaw(
    project: string,
    path: string,
  ): Promise<{
    status: number;
    allowHeader: string | null;
    serverHeader: string | null;
    viaHeader: string | null;
    bodySnippet: string;
  }> {
    const url = `${this.projectUrl(project)}${path}`;
    // Diagnostic probe: report a redirect's status rather than follow it or
    // throw, and never forward the token across origins.
    const resp = await timedFetch(url, {
      method: "OPTIONS",
      headers: this.headers(),
      redirect: "manual",
    });
    const body = await resp.text();
    return {
      status: resp.status,
      allowHeader: resp.headers.get("allow"),
      serverHeader: resp.headers.get("server"),
      viaHeader: resp.headers.get("via"),
      bodySnippet: body.slice(0, 500),
    };
  }

  /** GET a single JSON resource scoped to a project (not a list — no pagination handling). */
  async get(project: string, path: string): Promise<any> {
    const resp = await apiFetch(`${this.projectUrl(project)}${path}`, {
      headers: this.headers(),
    });
    if (!resp.ok) {
      const text = await resp.text();
      throw new Error(`GitLab GET ${project}${path}: ${resp.status} ${text}`);
    }
    return resp.json();
  }

  /** DELETE a project-scoped endpoint. GitLab returns 204 with no body on success. */
  async del(project: string, path: string): Promise<void> {
    const resp = await apiFetch(`${this.projectUrl(project)}${path}`, {
      method: "DELETE",
      headers: this.headers(),
    });
    if (!resp.ok) {
      const text = await resp.text();
      throw new Error(
        `GitLab DELETE ${project}${path}: ${resp.status} ${text}`,
      );
    }
    // Some DELETEs (issue links) answer 200 with the removed object; the
    // body is not needed, so release it.
    await resp.body?.cancel();
  }

  /**
   * Instance-level (non-project-scoped) GET of a single JSON resource, e.g.
   * `/snippets/:id`. Personal/instance snippets live directly off the API
   * base URL rather than under `/projects/:id`, unlike every other resource
   * this client reads.
   */
  async getInstance(path: string): Promise<any> {
    const resp = await apiFetch(`${this.baseUrl}${path}`, {
      headers: this.headers(),
    });
    if (!resp.ok) {
      const text = await resp.text();
      throw new Error(`GitLab GET ${path}: ${resp.status} ${text}`);
    }
    return resp.json();
  }

  /** Instance-level GET of a list, returning data + truncation flag (mirrors getProjectList). */
  async getInstanceList(
    path: string,
    params?: Record<string, string>,
  ): Promise<ListResponse> {
    const url = new URL(`${this.baseUrl}${path}`);
    if (params) {
      for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
    }
    const resp = await apiFetch(url.toString(), { headers: this.headers() });
    if (!resp.ok) {
      const body = await resp.text();
      throw new Error(`GitLab GET ${path}: ${resp.status} ${body}`);
    }
    const nextPage = resp.headers.get("x-next-page");
    return {
      data: await resp.json(),
      truncated: !!nextPage && nextPage !== "",
    };
  }

  /** Instance-level POST. */
  async postInstance(
    path: string,
    body: Record<string, unknown> = {},
  ): Promise<any> {
    const resp = await apiFetch(`${this.baseUrl}${path}`, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify(body),
    });
    if (!resp.ok) {
      const text = await resp.text();
      throw new Error(`GitLab POST ${path}: ${resp.status} ${text}`);
    }
    return resp.json();
  }

  /** Instance-level PUT. */
  async putInstance(
    path: string,
    body: Record<string, unknown>,
  ): Promise<any> {
    const resp = await apiFetch(`${this.baseUrl}${path}`, {
      method: "PUT",
      headers: this.headers(),
      body: JSON.stringify(body),
    });
    if (!resp.ok) {
      const text = await resp.text();
      throw new Error(`GitLab PUT ${path}: ${resp.status} ${text}`);
    }
    return resp.json();
  }

  /** Instance-level DELETE. GitLab returns 204 with no body on success. */
  async deleteInstance(path: string): Promise<void> {
    const resp = await apiFetch(`${this.baseUrl}${path}`, {
      method: "DELETE",
      headers: this.headers(),
    });
    if (!resp.ok) {
      const text = await resp.text();
      throw new Error(`GitLab DELETE ${path}: ${resp.status} ${text}`);
    }
    // Release the connection even when a DELETE answers with a body.
    await resp.body?.cancel();
  }

  /**
   * GET raw text content from an API path under the instance's `/api/v4`
   * base (e.g. `/snippets/:id/raw`), with the same size-cap and
   * binary-rejection handling as getProjectTextOrNull. Only API raw
   * endpoints are usable: a snippet's `raw_url` is a web route that ignores
   * the PRIVATE-TOKEN header and, on an SSO instance, answers 200 with the
   * sign-in page. Building the URL from the configured base also means the
   * token can only ever be sent to the configured host.
   */
  async getRawTextOrNull(
    path: string,
    maxBytes: number,
  ): Promise<{ text: string; truncated: boolean } | null> {
    const url = `${this.baseUrl}${path}`;
    const resp = await apiFetch(url, { headers: this.headers() });
    if (resp.status === 404) return null;
    if (!resp.ok) {
      const text = await resp.text();
      throw new Error(`GitLab GET ${path}: ${resp.status} ${text}`);
    }
    if (
      (resp.headers.get("content-type") ?? "").toLowerCase().includes(
        "text/html",
      )
    ) {
      // A raw endpoint serves file text; HTML carrying the sign-in markers
      // is the web login page, never file content. Any other HTML is a
      // legitimate HTML file and falls through to the normal read.
      const sniff = await readBoundedBytes(resp.clone(), 64 * 1024);
      const head = new TextDecoder().decode(sniff.bytes);
      if (head.includes("/users/auth/")) {
        throw new Error(
          `GitLab GET ${path}: received an HTML sign-in page instead of file content — the token was not accepted for this request`,
        );
      }
    }
    const { bytes, truncated } = await readBoundedBytes(resp, maxBytes);
    if (isBinaryContent(bytes)) {
      throw new Error(
        `GitLab GET ${path}: binary content detected — get_snippet only supports text/code files`,
      );
    }
    const text = truncated
      ? decodeUtf8TrimmingIncompleteTail(bytes)
      : new TextDecoder().decode(bytes);
    return { text, truncated };
  }
}

/**
 * The git ref a snippet file's `raw_url` was generated for. The snippet JSON
 * has no ref field; it is the segment between `/raw/` and the file path in
 * `files[].raw_url`. Anchored after `/-/snippets/<id>` so a group or project
 * named "raw" earlier in the path cannot be mistaken for the marker. Falls
 * back to HEAD when the URL is absent or does not end in the file path.
 */
function hasDotSegment(value: string): boolean {
  return value.split("/").some((seg) => seg === "." || seg === "..");
}

function snippetFileRef(rawUrl: unknown, filePath: string): string {
  if (typeof rawUrl !== "string") return "HEAD";
  let tail: string;
  try {
    const pathname = new URL(rawUrl).pathname;
    const m = /\/-\/snippets\/\d+\/raw\/(.+)$/.exec(pathname);
    if (!m) return "HEAD";
    tail = decodeURIComponent(m[1]);
  } catch {
    return "HEAD";
  }
  const suffix = `/${filePath}`;
  const ref = tail.length > suffix.length && tail.endsWith(suffix)
    ? tail.slice(0, -suffix.length)
    : "HEAD";
  // encodeURIComponent leaves "." and ".." intact, and URL parsing would
  // collapse them into a different API path.
  return hasDotSegment(ref) ? "HEAD" : ref;
}

/**
 * Reads at most maxBytes from a response body and cancels the underlying
 * stream once that cap is reached, instead of buffering the entire body
 * (which could be gigabytes) before the caller truncates it back down.
 * `truncated` reports whether more data existed past maxBytes, so callers
 * that also truncate downstream (e.g. after shrinking text via redaction)
 * don't lose the signal that source data was actually cut off.
 */
async function readBoundedBytes(
  resp: Response,
  maxBytes: number,
): Promise<{ bytes: Uint8Array; truncated: boolean }> {
  if (!resp.body) {
    const buf = new Uint8Array(await resp.arrayBuffer());
    return {
      bytes: buf.length > maxBytes ? buf.slice(0, maxBytes) : buf,
      truncated: buf.length > maxBytes,
    };
  }
  const reader = resp.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;
  try {
    while (total < maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      total += value.length;
    }
    // A single chunk can carry more bytes than maxBytes (e.g. the whole
    // body arrives in one read), so total can already exceed maxBytes here
    // — that alone proves data was dropped. Only the exact-boundary case
    // (total === maxBytes) is ambiguous and needs a peek to tell whether
    // the stream happened to end right there or has more behind it.
    if (total > maxBytes) {
      truncated = true;
    } else if (total === maxBytes) {
      const { done } = await reader.read();
      if (!done) truncated = true;
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  const combined = new Uint8Array(Math.min(total, maxBytes));
  let offset = 0;
  for (const chunk of chunks) {
    if (offset >= combined.length) break;
    const take = Math.min(chunk.length, combined.length - offset);
    combined.set(chunk.subarray(0, take), offset);
    offset += take;
  }
  return { bytes: combined, truncated };
}

/**
 * Whether a fetched file's bytes look binary rather than text, using the
 * same NUL-byte heuristic Git uses to classify blobs: text files essentially
 * never contain a NUL byte, while binary formats (images, archives,
 * compiled artifacts) almost always do within the first few KB.
 */
function isBinaryContent(bytes: Uint8Array): boolean {
  const sniffLength = Math.min(bytes.length, 8000);
  for (let i = 0; i < sniffLength; i++) {
    if (bytes[i] === 0) return true;
  }
  return false;
}

// =============================================================================
// REST Mappers (kept for merge method which uses REST)
// =============================================================================

function mapMR(raw: any): z.infer<typeof MergeRequestSchema> {
  return {
    iid: raw.iid,
    title: raw.title ?? "",
    state: raw.state ?? "",
    author: raw.author ? { username: raw.author.username } : null,
    sourceBranch: raw.source_branch ?? "",
    targetBranch: raw.target_branch ?? "",
    draft: raw.draft ?? false,
    createdAt: raw.created_at ?? "",
    updatedAt: raw.updated_at ?? "",
    mergedAt: raw.merged_at ?? null,
    approvers: Array.isArray(raw.approvers) ? raw.approvers : [],
    labels: raw.labels ?? [],
  };
}

function sanitizeName(project: string): string {
  return project.replace(/\//g, "~");
}

/**
 * Deterministic short hash (SHA-1, first 16 hex chars) for building
 * collision-resistant resource instance names from variable components that
 * may themselves contain the separator character used to join them.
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

/**
 * Normalizes a URL's host:port for comparison, stripping an explicit port
 * when it matches the scheme's default (e.g. ":443" on https) so that
 * "git.example.org" and "git.example.org:443" are recognized as the same
 * host.
 */
function normalizedHostPort(url: URL): string {
  const defaultPort = url.protocol === "https:" ? "443" : "80";
  const port = url.port === "" || url.port === defaultPort ? "" : url.port;
  return port ? `${url.hostname}:${port}` : url.hostname;
}

/**
 * Decodes UTF-8 bytes up to (at most) maxBytes, trimming back to the nearest
 * codepoint boundary so a multi-byte character straddling the cap is dropped
 * whole rather than decoded as a replacement character (U+FFFD).
 */
function decodeUtf8UpToBoundary(bytes: Uint8Array, maxBytes: number): string {
  let end = maxBytes;
  // A UTF-8 continuation byte matches 0b10xxxxxx; back up over any trailing
  // continuation bytes to land on a lead byte (or ASCII byte) boundary.
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) {
    end--;
  }
  return new TextDecoder().decode(bytes.slice(0, end));
}

/**
 * Decodes the full extent of a byte buffer that may itself end mid-codepoint
 * (e.g. a network read cut off at an arbitrary byte, with no known cut
 * position to check the following byte against). Unlike
 * decodeUtf8UpToBoundary, which looks at the byte just past a known cut
 * point, this walks backward from the buffer's actual end to find the last
 * lead byte and checks whether enough continuation bytes followed it to
 * form a complete sequence — trimming the whole incomplete tail if not.
 */
function decodeUtf8TrimmingIncompleteTail(bytes: Uint8Array): string {
  let end = bytes.length;
  let i = end - 1;
  let continuationBytes = 0;
  while (i >= 0 && (bytes[i] & 0xc0) === 0x80 && continuationBytes < 3) {
    continuationBytes++;
    i--;
  }
  // i can land on another continuation byte if the walk hit the 3-byte cap
  // inside a longer run of them (malformed UTF-8) — that's not a lead byte,
  // so there's no valid boundary to trim to; leave the buffer as-is rather
  // than guessing.
  if (i >= 0 && (bytes[i] & 0xc0) !== 0x80) {
    const leadByte = bytes[i];
    let seqLen = 1;
    if ((leadByte & 0xf8) === 0xf0) seqLen = 4;
    else if ((leadByte & 0xf0) === 0xe0) seqLen = 3;
    else if ((leadByte & 0xe0) === 0xc0) seqLen = 2;
    if (seqLen > 1 && end - i < seqLen) {
      end = i;
    }
  }
  return new TextDecoder().decode(bytes.slice(0, end));
}

/**
 * Parses a GitLab blob URL (https://<host>/<project>/-/blob/<ref>/<path>)
 * into its project and every plausible (ref, path) split of the remainder.
 * GitLab's URL scheme concatenates ref and path with no distinguishing
 * separator, so a ref containing slashes (e.g. "feat/my-feature") is
 * ambiguous from the URL alone — candidates are returned shortest-ref-first
 * so callers can probe the API and take the first split that actually
 * resolves, rather than guessing.
 */
function parseBlobUrl(
  url: string,
  expectedHost: string,
): { project: string; candidates: Array<{ ref: string; path: string }> } {
  const parsed = new URL(url);
  const expected = new URL(`https://${expectedHost}`);
  if (normalizedHostPort(parsed) !== normalizedHostPort(expected)) {
    throw new Error(
      `URL host ${parsed.host} does not match configured host ${expectedHost}`,
    );
  }
  const pathname = parsed.pathname.replace(/^\//, "");
  const marker = "/-/blob/";
  const idx = pathname.indexOf(marker);
  if (idx === -1) {
    throw new Error(`URL is not a GitLab blob URL (missing /-/blob/): ${url}`);
  }
  const project = decodeUriComponentOrThrow(pathname.slice(0, idx), url);
  const rest = pathname.slice(idx + marker.length);
  const segments = rest.split("/").filter((s) => s.length > 0);
  if (!project || segments.length < 2) {
    throw new Error(`Could not parse project/ref/path from URL: ${url}`);
  }
  const candidates: Array<{ ref: string; path: string }> = [];
  const maxSplit = Math.min(segments.length - 1, MAX_REF_CANDIDATES);
  for (let i = 1; i <= maxSplit; i++) {
    candidates.push({
      ref: decodeUriComponentOrThrow(segments.slice(0, i).join("/"), url),
      path: decodeUriComponentOrThrow(segments.slice(i).join("/"), url),
    });
  }
  return { project, candidates };
}

/**
 * decodeURIComponent throws a bare, unhelpful URIError on a malformed
 * percent-escape (e.g. a literal "%" not followed by two hex digits, as in
 * a real filename like "100%complete.md"). Rethrows with the offending URL
 * so this failure is as diagnosable as every other rejection in
 * parseBlobUrl, instead of surfacing as an unrelated-looking crash.
 */
function decodeUriComponentOrThrow(segment: string, url: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    throw new Error(`Malformed percent-encoding in blob URL: ${url}`);
  }
}

/**
 * Best-effort redaction of common credential patterns from CI log text before
 * it is persisted. Not exhaustive — CI logs can still leak secrets — but masks
 * the obvious ones (GitLab/GitHub tokens, AWS keys, bearer tokens, URL creds,
 * and token/password assignments).
 */
function redactSecrets(text: string): string {
  return text
    .replace(
      /\b(glpat|glptt|gldt|gloas|github_pat|ghp|gho|ghs|ghr)-[A-Za-z0-9_-]{16,}/g,
      "$1-[REDACTED]",
    )
    .replace(/\bAKIA[0-9A-Z]{16}\b/g, "AKIA[REDACTED]")
    .replace(/\b(sk-ant-[A-Za-z0-9-]{6})[A-Za-z0-9_-]{12,}/g, "$1[REDACTED]")
    .replace(/(bearer\s+)[A-Za-z0-9._-]{12,}/gi, "$1[REDACTED]")
    .replace(/(\/\/[^:@/\s]+:)[^@/\s]+@/g, "$1[REDACTED]@")
    .replace(
      /((?:password|passwd|token|secret|api[_-]?key|private[_-]?token)["']?\s*[:=]\s*["']?)[^\s"']{6,}/gi,
      "$1[REDACTED]",
    );
}

/** A listed link's id; a link without one cannot be removed, so it fails the read. */
function linkIdOf(l: any, project: string, iid: number): number {
  if (typeof l.issue_link_id !== "number") {
    throw new Error(
      `GitLab GET ${project}/issues/${iid}/links: linked issue ` +
        `${l.iid ?? "?"} has no link id`,
    );
  }
  return l.issue_link_id;
}

/** The link types this model reads; any other type fails the read. */
const ISSUE_LINK_TYPES = new Set(["relates_to", "blocks", "is_blocked_by"]);

/** An issue global ID as a string: digits, or gid://gitlab/Issue/<digits>, above zero. */
const ISSUE_GLOBAL_ID_PATTERN = /^(?:gid:\/\/gitlab\/Issue\/)?(0*[1-9]\d*)$/;

/** The issue global ID a string names, or undefined if it names none or is beyond 2^53. */
function issueGlobalIdOf(value: string): number | undefined {
  const match = ISSUE_GLOBAL_ID_PATTERN.exec(value);
  if (!match) return undefined;
  const n = Number(match[1]);
  return Number.isSafeInteger(n) ? n : undefined;
}

/**
 * An issue's links (GET /issues/:iid/links), each mapped to the linked
 * issue and the link's id and type as read from this issue. The endpoint is
 * not paginated. The linked issue's project comes from its full reference,
 * or, where an older GitLab omits references, from its web URL.
 */
async function readIssueLinks(
  client: GitLabClient,
  project: string,
  iid: number,
): Promise<z.infer<typeof LinkedIssueSchema>[]> {
  const raw = await client.get(project, `/issues/${iid}/links`);
  if (!Array.isArray(raw)) {
    throw new Error(
      `GitLab GET ${project}/issues/${iid}/links: expected a list of linked issues`,
    );
  }
  return raw.map((l: any) => {
    const fromUrl = typeof l.web_url === "string"
      ? /^https?:\/\/[^/]+\/(.+?)\/-\/(?:issues|work_items)\/\d+/.exec(
        l.web_url,
      )?.[1]
      : undefined;
    const reference: string = typeof l.references?.full === "string"
      ? l.references.full
      : `${fromUrl ?? ""}#${l.iid}`;
    const linkedProject = projectOfReference(reference) ?? fromUrl;
    if (linkedProject === undefined) {
      throw new Error(
        `GitLab GET ${project}/issues/${iid}/links: link ${l.issue_link_id} ` +
          "names no project (no full reference and no issue web URL)",
      );
    }
    // GitLab before link types reported none; those links are relates_to.
    // A type this model does not know fails rather than being relabelled.
    const linkType = l.link_type ?? "relates_to";
    if (!ISSUE_LINK_TYPES.has(linkType)) {
      throw new Error(
        `GitLab GET ${project}/issues/${iid}/links: link ${l.issue_link_id} ` +
          `has link type '${linkType}', which this model does not read ` +
          "(relates_to, blocks, is_blocked_by)",
      );
    }
    return {
      issueLinkId: linkIdOf(l, project, iid),
      linkType,
      id: l.id,
      iid: l.iid,
      project: linkedProject,
      reference,
      title: l.title ?? "",
      state: l.state ?? "",
      webUrl: l.web_url ?? "",
    };
  });
}

// =============================================================================
// Context Type
// =============================================================================

type ModelContext = {
  globalArgs: { host: string; token: string };
  writeResource: (
    spec: string,
    instance: string,
    data: unknown,
  ) => Promise<{ name: string }>;
  logger: {
    info: (msg: string, props: Record<string, unknown>) => void;
    warn: (msg: string, props: Record<string, unknown>) => void;
  };
};

// =============================================================================
// Model Definition
// =============================================================================

/** GitLab model — read and write projects, issues, MRs, pipelines via GraphQL API (REST fallback for branches and merge accept). */
export const model = {
  type: "@webframp/gitlab",
  version: "2026.12.20.1",
  globalArguments: GlobalArgsSchema,
  upgrades: [
    {
      toVersion: "2026.07.18.1",
      description: "No schema changes",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.07.30.1",
      description:
        "Added sourceBranch, targetBranch, webUrl to the mergeStatus " +
        "resource schema. No globalArguments change — resource schema " +
        "changes require no attribute migration. (Prior releases erroneously " +
        "injected these fields into globalArguments here; the upgrade to " +
        "2026.09.02.1 removes them.)",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.08.12.1",
      description:
        "Add pipelineStatus to dashboard MR entries (null for older data)",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.08.21.1",
      description: "No schema changes (added field descriptions only)",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.08.21.2",
      description:
        "No schema changes (GraphQL malformed-JSON responses now raise a clear error)",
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
      toVersion: "2026.09.01.1",
      description:
        "Added optional nullable mergedAt and approvers[] fields to merge " +
        "requests, and a new list_commits method (commits resource). All " +
        "additive — previously-stored MR lists validate on read via the " +
        "field defaults.",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.09.02.1",
      description: "Added the get_issue method (issueDetail resource; no " +
        "globalArguments change). Also removes the stray sourceBranch, " +
        "targetBranch, and webUrl keys that a prior 2026.07.30.1 upgrade " +
        "erroneously injected into globalArguments — they are not valid " +
        "global arguments (only host and token are) and broke method " +
        "execution with an 'Unknown argument(s)' validation error.",
      upgradeAttributes: (old: Record<string, unknown>) => {
        const {
          sourceBranch: _sourceBranch,
          targetBranch: _targetBranch,
          webUrl: _webUrl,
          ...rest
        } = old;
        return rest;
      },
    },
    {
      toVersion: "2026.09.08.1",
      description:
        "No schema changes — manifest description now lists all methods " +
        "(list_commits, get_issue, list_mr_discussions, resolve_mr_discussion, " +
        "set_mr_reviewers, remove_mr_reviewers, unassign_from_mrs were shipped " +
        "in code but missing from the registry-facing method list).",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.09.08.2",
      description:
        "Added the get_file method (fileContent resource; no globalArguments " +
        "change). Fetches a file's raw content at a ref from a pasted GitLab " +
        "blob URL, for impact review of a specific config/policy file.",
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
      toVersion: "2026.09.20.1",
      description:
        "Added cancel_pipeline, get_pipeline_by_iid, list_pipeline_bridges, " +
        "create_pipeline_schedule, play_pipeline_schedule, create_branch, " +
        "commit_file, list_repository_tree, update_project_visibility, and " +
        "check_mr_merge_endpoint methods (new resources: pipelineCancel, " +
        "pipelineByIid, pipelineBridges, pipelineSchedule, " +
        "pipelineSchedulePlayResult, branchCreateResult, commitFileResult, " +
        "repositoryTree, projectVisibility, mrMergeEndpointCheck). Also " +
        "extended get_file to accept a project/filePath/ref trio as an " +
        "alternative to a blob url (fileContent schema unchanged). No " +
        "globalArguments change; all additive.",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.09.20.2",
      description:
        "Brought issue management to parity with merge requests (closes #412): " +
        "set_issue_assignees, unassign_from_issues, update_issue_note, " +
        "delete_issue_note, and list_issue_discussions methods (new resources: " +
        "issueAssignees, issueUnassignResult, issueDiscussions). Also added " +
        "optional assignees/milestone/dueDate/confidential/weight to " +
        "create_issue and update_issue, addLabels/removeLabels to update_issue, " +
        "and discussionId (threaded replies) to add_issue_note. No " +
        "globalArguments change; all additive.",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.09.21.1",
      description:
        "Added create_snippet, list_snippets, get_snippet, update_snippet, and " +
        "delete_snippet methods for GitLab instance and project snippets " +
        "(new resources: snippetDetail, snippetList, snippetDeleted; new " +
        "GitLabClient instance-level HTTP helpers). No globalArguments change; " +
        "all additive.",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.09.23.1",
      description:
        "Documented @-mention escaping on add_issue_note / add_mr_note: a " +
        "comment body that starts with @ must be escaped as \\@ on the CLI " +
        "because `--arg body=@...` reads a leading @ as a file path. Method " +
        "descriptions and the body argument .describe() only; no schema, " +
        "resource, or globalArguments change.",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.10.01.1",
      description:
        "Fixed create_issue failing on GitLab CE: the mutation now declares " +
        "only the optional fields supplied, and assignees are applied via " +
        "issueSetAssignees. No schema or globalArguments change.",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.10.07.1",
      description:
        "Fixed get_pipeline_by_iid failing on GitLab schemas without " +
        "Pipeline.webUrl: the URL is now built from host, project, and id. " +
        "No schema or globalArguments change.",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.10.14.1",
      description:
        "No schema changes — manifest now declares license: Apache-2.0 (SPDX)",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.10.14.2",
      description:
        "Added a search method wrapping the GitLab REST search API at " +
        "instance, group, or project level (new resource: searchResults). " +
        "No globalArguments change; additive.",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.10.21.1",
      description:
        "Added remove_work_item_parent and convert_work_item_type methods " +
        "(new resources: workItemParent, workItemType). Method iid/iids " +
        "arguments now require positive integers. No globalArguments " +
        "change; resource schemas additive.",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.10.21.2",
      description:
        "Note, pipeline, job, schedule and snippet id arguments now require " +
        "positive integers; get_job_log tailLines is capped at 10000; " +
        "create_issue milestone ids must be positive; update_issue milestone " +
        "must be a nonnegative integer or non-empty string (0 still " +
        "clears). No globalArguments change; resource schemas unchanged.",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.10.21.3",
      description:
        "No schema changes; the token argument description and README now point to vault.get and an interactive vault put",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.11.03.1",
      description: "No schema changes — dependency/license maintenance bump",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.11.09.1",
      description:
        "get_snippet now reads content through the API raw endpoints; no schema changes",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.11.12.1",
      description:
        "Adds get_commit and the commitDetail resource; existing schemas unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.11.16.1",
      description:
        "update_snippet now sends the required files[].action (default update); no schema changes",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.11.17.1",
      description:
        "retryResult gains optional retriedJobIds, failedRetries, truncated; retry_pipeline now retries failed jobs in downstream pipelines",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.12.09.1",
      description:
        "merge accepts an optional sha that must match the source branch head; no schema changes",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.12.20.1",
      description:
        "Added list_issue_links, create_issue_link and delete_issue_link " +
        "(new resources: issueLinks, issueLink, issueLinkDeleted); get_issue " +
        "also finds an issue by global id; issueDetail gains optional id, " +
        "reference and assignees; list_issue_notes paginates up to limit " +
        "and flags system notes. No globalArguments change; additive.",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
  ],
  reports: ["@webframp/review-dashboard"],

  resources: {
    projects: {
      description: "List of projects for the authenticated user",
      schema: ProjectListSchema,
      lifetime: "30m" as const,
      garbageCollection: 5,
    },
    projectInfo: {
      description: "Detailed information about a specific project",
      schema: ProjectInfoSchema,
      lifetime: "30m" as const,
      garbageCollection: 10,
    },
    mergeRequests: {
      description: "List of merge requests for a project",
      schema: MergeRequestListSchema,
      lifetime: "15m" as const,
      garbageCollection: 10,
    },
    commits: {
      description: "List of commits for a project",
      schema: CommitListSchema,
      lifetime: "15m" as const,
      garbageCollection: 10,
    },
    commitDetail: {
      description: "A single commit looked up by SHA",
      schema: CommitDetailSchema,
      lifetime: "15m" as const,
      garbageCollection: 10,
    },
    fileContent: {
      description: "Raw content of a file at a given ref",
      schema: FileContentSchema,
      lifetime: "15m" as const,
      garbageCollection: 10,
    },
    issues: {
      description: "List of issues for a project",
      schema: IssueListSchema,
      lifetime: "15m" as const,
      garbageCollection: 10,
    },
    issueDetail: {
      description: "Single issue detail (from create/update)",
      schema: IssueDetailSchema,
      lifetime: "15m" as const,
      garbageCollection: 10,
    },
    notes: {
      description: "Notes/comments on an issue or MR",
      schema: NoteListSchema,
      lifetime: "15m" as const,
      garbageCollection: 10,
    },
    discussions: {
      description:
        "Resolvable discussion threads on an MR, with per-thread resolution state and slim diff position",
      schema: DiscussionListSchema,
      lifetime: "15m" as const,
      garbageCollection: 10,
    },
    issueDiscussions: {
      description:
        "Discussion threads on an issue with slim diff position (issues are not resolvable, unlike MR discussions)",
      schema: IssueDiscussionListSchema,
      lifetime: "15m" as const,
      garbageCollection: 10,
    },
    discussionResolution: {
      description: "Outcome of resolving/unresolving an MR discussion",
      schema: DiscussionResolutionSchema,
      lifetime: "15m" as const,
      garbageCollection: 10,
    },
    mergeStatus: {
      description:
        "Mergeability of an MR — detailed_merge_status plus human-readable blockers",
      schema: MergeStatusSchema,
      lifetime: "15m" as const,
      garbageCollection: 10,
    },
    rebaseResult: {
      description: "Outcome of a triggered MR rebase",
      schema: RebaseResultSchema,
      lifetime: "15m" as const,
      garbageCollection: 10,
    },
    pipelineJobs: {
      description: "Jobs in a pipeline (with failure_reason), for CI diagnosis",
      schema: PipelineJobsSchema,
      lifetime: "15m" as const,
      garbageCollection: 10,
    },
    jobLog: {
      description: "Tail of a CI job's trace/log",
      schema: JobLogSchema,
      lifetime: "15m" as const,
      garbageCollection: 10,
    },
    retryResult: {
      description: "Outcome of a triggered job/pipeline retry",
      schema: RetryResultSchema,
      lifetime: "15m" as const,
      garbageCollection: 10,
    },
    noteDeleted: {
      description: "Record of a deleted MR note",
      schema: NoteDeletedSchema,
      lifetime: "15m" as const,
      garbageCollection: 10,
    },
    unassignResult: {
      description:
        "Result of a fan-out unassign across MRs (remaining assignees + failures)",
      schema: UnassignResultSchema,
      lifetime: "infinite" as const,
      garbageCollection: 10,
    },
    reviewerRemovalResult: {
      description:
        "Result of a fan-out reviewer removal across MRs (remaining reviewers + failures)",
      schema: RemoveReviewerResultSchema,
      lifetime: "infinite" as const,
      garbageCollection: 10,
    },
    mrAssignees: {
      description: "Assignees of an MR after a set/unassign",
      schema: MrAssigneesSchema,
      lifetime: "15m" as const,
      garbageCollection: 10,
    },
    issueAssignees: {
      description: "Assignees of an issue after a set/unassign",
      schema: IssueAssigneesSchema,
      lifetime: "15m" as const,
      garbageCollection: 10,
    },
    workItemParent: {
      description:
        "Parent of a work item before and after remove_work_item_parent",
      schema: WorkItemParentSchema,
      lifetime: "15m" as const,
      garbageCollection: 10,
    },
    workItemType: {
      description:
        "Type of a work item before and after convert_work_item_type",
      schema: WorkItemTypeSchema,
      lifetime: "15m" as const,
      garbageCollection: 10,
    },
    issueUnassignResult: {
      description:
        "Result of a fan-out unassign across issues (remaining assignees + failures)",
      schema: IssueUnassignResultSchema,
      lifetime: "infinite" as const,
      garbageCollection: 10,
    },
    mrReviewers: {
      description: "Reviewers of an MR after a set/clear",
      schema: MrReviewersSchema,
      lifetime: "15m" as const,
      garbageCollection: 10,
    },
    releases: {
      description: "List of releases for a project",
      schema: ReleaseListSchema,
      lifetime: "1h" as const,
      garbageCollection: 5,
    },
    pipelines: {
      description: "List of recent CI/CD pipelines",
      schema: PipelineListSchema,
      lifetime: "10m" as const,
      garbageCollection: 10,
    },
    pipelineCancel: {
      description: "Outcome of cancelling a running pipeline",
      schema: PipelineCancelSchema,
      lifetime: "15m" as const,
      garbageCollection: 10,
    },
    pipelineByIid: {
      description:
        "A pipeline's global id resolved from its project-scoped iid",
      schema: PipelineByIidSchema,
      lifetime: "15m" as const,
      garbageCollection: 10,
    },
    pipelineBridges: {
      description:
        "Bridge (trigger) jobs in a pipeline, each fanning out to a downstream pipeline",
      schema: PipelineBridgesSchema,
      lifetime: "15m" as const,
      garbageCollection: 10,
    },
    pipelineSchedule: {
      description: "A created CI/CD pipeline schedule",
      schema: PipelineScheduleSchema,
      lifetime: "infinite" as const,
      garbageCollection: 10,
    },
    pipelineSchedulePlayResult: {
      description: "Outcome of playing a pipeline schedule",
      schema: PipelineSchedulePlayResultSchema,
      lifetime: "15m" as const,
      garbageCollection: 10,
    },
    branchCreateResult: {
      description: "Outcome of creating a branch",
      schema: BranchCreateResultSchema,
      lifetime: "infinite" as const,
      garbageCollection: 10,
    },
    commitFileResult: {
      description: "Outcome of creating or updating a file via a commit",
      schema: CommitFileResultSchema,
      lifetime: "infinite" as const,
      garbageCollection: 10,
    },
    repositoryTree: {
      description: "Entries in a repository directory at a given ref",
      schema: RepositoryTreeSchema,
      lifetime: "15m" as const,
      garbageCollection: 10,
    },
    issueLinks: {
      description: "Issues linked to an issue, with each link's id and type",
      schema: IssueLinkListSchema,
      lifetime: "15m" as const,
      garbageCollection: 10,
    },
    issueLink: {
      description: "A link created between two issues",
      schema: IssueLinkSchema,
      lifetime: "15m" as const,
      garbageCollection: 10,
    },
    issueLinkDeleted: {
      description: "Confirmation that a link between two issues was removed",
      schema: IssueLinkDeletedSchema,
      lifetime: "15m" as const,
      garbageCollection: 10,
    },
    searchResults: {
      description: "Results of a GitLab search (REST search API)",
      schema: SearchResultsSchema,
      lifetime: "15m" as const,
      garbageCollection: 10,
    },
    projectVisibility: {
      description: "Outcome of changing a project's visibility",
      schema: ProjectVisibilitySchema,
      lifetime: "infinite" as const,
      garbageCollection: 10,
    },
    mrMergeEndpointCheck: {
      description:
        "Result of an OPTIONS probe against an MR's merge endpoint, for " +
        "distinguishing a proxy rejection from GitLab's own",
      schema: MrMergeEndpointCheckSchema,
      lifetime: "15m" as const,
      garbageCollection: 10,
    },
    labels: {
      description: "Labels for a project",
      schema: LabelListSchema,
      lifetime: "1h" as const,
      garbageCollection: 5,
    },
    members: {
      description: "Members of a project",
      schema: MemberListSchema,
      lifetime: "1h" as const,
      garbageCollection: 5,
    },
    branches: {
      description: "Branches for a project",
      schema: BranchListSchema,
      lifetime: "15m" as const,
      garbageCollection: 5,
    },
    dashboard: {
      description:
        "Cross-project MR dashboard and todos for the authenticated user",
      schema: DashboardSchema,
      lifetime: "30m" as const,
      garbageCollection: 3,
    },
    todoList: {
      description:
        "All todos for the authenticated user (paginated past the dashboard's " +
        "20-cap), each with a hoisted target lifecycle state",
      schema: TodoListSchema,
      lifetime: "15m" as const,
      garbageCollection: 5,
    },
    bulkTodoResult: {
      description:
        "Result of a bulk mark-todos-done (confirmed done + per-todo failures)",
      schema: BulkTodoResultSchema,
      lifetime: "infinite" as const,
      garbageCollection: 10,
    },
    snippetDetail: {
      description:
        "A single instance (personal) or project snippet's metadata, " +
        "optionally including a fetched file's redacted content",
      schema: SnippetDetailSchema,
      lifetime: "infinite" as const,
      garbageCollection: 10,
    },
    snippetList: {
      description:
        "List of the caller's personal snippets, or a project's snippets",
      schema: SnippetListSchema,
      lifetime: "15m" as const,
      garbageCollection: 10,
    },
    snippetDeleted: {
      description: "Record of a deleted snippet",
      schema: SnippetDeletedSchema,
      lifetime: "infinite" as const,
      garbageCollection: 10,
    },
  },

  methods: {
    list_projects: {
      description:
        "List projects for the authenticated user with basic metadata",
      arguments: z.object({}),
      execute: async (_args: Record<string, never>, ctx: ModelContext) => {
        const startMs = Date.now();
        const { host, token } = ctx.globalArgs;
        const data = await graphqlRequest(host, token, PROJECTS_QUERY, {
          first: 30,
        });
        const nodes = data.projects?.nodes ?? [];
        const projects = nodes.map(gqlMapProject);
        const truncated = data.projects?.pageInfo?.hasNextPage ?? false;
        const handle = await ctx.writeResource("projects", "all", {
          projects,
          count: projects.length,
          truncated,
          fetchedAt: new Date().toISOString(),
          durationMs: Date.now() - startMs,
          collectedBy: EXTENSION_NAME,
        });
        ctx.logger.info("Found {count} projects", { count: projects.length });
        return { dataHandles: [handle] };
      },
    },

    get_project_info: {
      description: "Get detailed information about a specific project",
      arguments: z.object({
        project: z.string().min(1).describe(
          "Project path (e.g. mygroup/myproject)",
        ),
      }),
      execute: async (args: { project: string }, ctx: ModelContext) => {
        const startMs = Date.now();
        const { host, token } = ctx.globalArgs;
        const data = await graphqlRequest(host, token, PROJECT_INFO_QUERY, {
          fullPath: args.project,
        });
        const p = data.project;
        if (!p) throw new Error(`Project not found: ${args.project}`);
        const info = {
          name: p.name ?? "",
          pathWithNamespace: p.fullPath ?? "",
          description: p.description ?? null,
          visibility: p.visibility ?? "private",
          defaultBranch: p.repository?.rootRef ?? null,
          starCount: p.starCount ?? 0,
          forksCount: p.forksCount ?? 0,
          openIssuesCount: p.openIssuesCount ?? 0,
          archived: p.archived ?? false,
          topics: p.topics ?? [],
          webUrl: p.webUrl ?? "",
          createdAt: p.createdAt ?? "",
          lastActivityAt: p.lastActivityAt ?? "",
          fetchedAt: new Date().toISOString(),
        };
        const handle = await ctx.writeResource(
          "projectInfo",
          sanitizeName(args.project),
          {
            ...info,
            fetchedAt: new Date().toISOString(),
            durationMs: Date.now() - startMs,
            collectedBy: EXTENSION_NAME,
          },
        );
        ctx.logger.info("Fetched info for {project}", {
          project: args.project,
        });
        return { dataHandles: [handle] };
      },
    },

    list_merge_requests: {
      description:
        "List merge requests for a project with optional state filter",
      arguments: z.object({
        project: z.string().min(1),
        state: z.enum(["opened", "closed", "merged", "all"]).default("opened"),
      }),
      execute: async (
        args: { project: string; state: string },
        ctx: ModelContext,
      ) => {
        const startMs = Date.now();
        const { host, token } = ctx.globalArgs;
        const data = await graphqlRequest(host, token, MERGE_REQUESTS_QUERY, {
          fullPath: args.project,
          state: args.state === "all" ? undefined : args.state,
          first: 20,
        });
        const conn = data.project?.mergeRequests;
        const mrs = (conn?.nodes ?? []).map(gqlMapMR);
        const truncated = conn?.pageInfo?.hasNextPage ?? false;
        const handle = await ctx.writeResource(
          "mergeRequests",
          `${sanitizeName(args.project)}-${args.state}`,
          {
            project: args.project,
            mergeRequests: mrs,
            count: mrs.length,
            truncated,
            state: args.state,
            fetchedAt: new Date().toISOString(),
            durationMs: Date.now() - startMs,
            collectedBy: EXTENSION_NAME,
          },
        );
        ctx.logger.info("Found {count} MRs for {project} ({state})", {
          count: mrs.length,
          project: args.project,
          state: args.state,
        });
        return { dataHandles: [handle] };
      },
    },

    list_commits: {
      description:
        "List commits for a project (optionally a branch), newest first. " +
        "Supports a `since` lower time bound for windowed collection. Uses " +
        "the REST repository/commits endpoint. Enables commit-based " +
        "cross-boundary attribution (who commits to another crew's repo).",
      arguments: z.object({
        project: z.string().min(1).describe(
          "Project path (group/repo) or numeric ID",
        ),
        ref: z.string().default("").describe(
          "Branch or ref to list from; empty uses the default branch",
        ),
        since: z.string().default("").describe(
          "Only commits after this ISO 8601 timestamp; empty = no lower bound",
        ),
        perPage: z.number().int().min(1).max(100).default(100).describe(
          "Page size (max 100)",
        ),
      }),
      execute: async (
        args: {
          project: string;
          ref: string;
          since: string;
          perPage: number;
        },
        ctx: ModelContext,
      ) => {
        const startMs = Date.now();
        const client = new GitLabClient(
          ctx.globalArgs.host,
          ctx.globalArgs.token,
        );
        const params: Record<string, string> = {
          per_page: String(args.perPage),
        };
        if (args.ref !== "") params.ref_name = args.ref;
        if (args.since !== "") params.since = args.since;
        const { data, truncated } = await client.getProjectList(
          args.project,
          `/repository/commits`,
          params,
        );
        const raw = Array.isArray(data) ? data : [];
        const commits = raw.map((c: any) => ({
          id: c.id ?? "",
          shortId: c.short_id ?? "",
          title: c.title ?? "",
          authorName: c.author_name ?? "",
          authorEmail: c.author_email ?? "",
          committedDate: c.committed_date ?? "",
          webUrl: c.web_url ?? "",
        }));
        const handle = await ctx.writeResource(
          "commits",
          // Include the ref so collecting commits from different branches of
          // the same project does not clobber a single "<project>-commits"
          // instance. `since` is intentionally not in the key — a newer window
          // for the same (project, ref) legitimately supersedes the prior one.
          `${sanitizeName(args.project)}-${args.ref || "default"}-commits`,
          {
            project: args.project,
            ref: args.ref,
            commits,
            count: commits.length,
            truncated,
            since: args.since,
            fetchedAt: new Date().toISOString(),
            durationMs: Date.now() - startMs,
            collectedBy: EXTENSION_NAME,
          },
        );
        ctx.logger.info("Found {count} commits for {project}", {
          count: commits.length,
          project: args.project,
        });
        return { dataHandles: [handle] };
      },
    },

    get_commit: {
      description:
        "Fetch a single commit by SHA (full or abbreviated) from a project, " +
        "including the full message, parents, committer, and line stats. " +
        "Uses the REST repository/commits/:sha endpoint; fails if the SHA " +
        "does not exist in the project.",
      arguments: z.object({
        project: z.string().min(1).describe(
          "Project path (group/repo) or numeric ID",
        ),
        sha: z.string().regex(/^[0-9a-fA-F]{7,64}$/).describe(
          "Commit SHA, full or abbreviated (at least 7 hex characters)",
        ),
      }),
      execute: async (
        args: { project: string; sha: string },
        ctx: ModelContext,
      ) => {
        const startMs = Date.now();
        const client = new GitLabClient(
          ctx.globalArgs.host,
          ctx.globalArgs.token,
        );
        const c = await client.get(
          args.project,
          `/repository/commits/${encodeURIComponent(args.sha)}?stats=true`,
        );
        const id = c.id ?? "";
        if (id === "") {
          throw new Error(
            `GitLab returned no commit id for ${args.project}@${args.sha}`,
          );
        }
        const handle = await ctx.writeResource(
          "commitDetail",
          // Keyed by the resolved full SHA so short and full lookups of the
          // same commit share one instance.
          `${sanitizeName(args.project)}-${id}-commit`,
          {
            project: args.project,
            requestedSha: args.sha,
            id,
            shortId: c.short_id ?? "",
            title: c.title ?? "",
            message: c.message ?? "",
            authorName: c.author_name ?? "",
            authorEmail: c.author_email ?? "",
            authoredDate: c.authored_date ?? "",
            committerName: c.committer_name ?? "",
            committerEmail: c.committer_email ?? "",
            committedDate: c.committed_date ?? "",
            parentIds: Array.isArray(c.parent_ids) ? c.parent_ids : [],
            stats: c.stats
              ? {
                additions: c.stats.additions ?? 0,
                deletions: c.stats.deletions ?? 0,
                total: c.stats.total ?? 0,
              }
              : null,
            webUrl: c.web_url ?? "",
            fetchedAt: new Date().toISOString(),
            durationMs: Date.now() - startMs,
            collectedBy: EXTENSION_NAME,
          },
        );
        ctx.logger.info("Fetched commit {id} from {project}", {
          id,
          project: args.project,
        });
        return { dataHandles: [handle] };
      },
    },

    get_file: {
      description:
        "Fetch a file's raw content at a given ref via GitLab's REST raw-file " +
        "endpoint. Accepts either a GitLab blob URL (https://<host>/<project>" +
        "/-/blob/<ref>/<path>, e.g. pasted from the web UI) — resolving " +
        "project, ref, and path from it, with the URL's host required to " +
        "match this instance's configured host — or the project/filePath " +
        "pair directly (ref optional, defaults to the project's default " +
        "branch), for callers that already have those values and shouldn't " +
        "have to assemble a blob URL just to have it parsed apart again. " +
        "A ref containing slashes is disambiguated by probing the API, " +
        "since GitLab's URL scheme does not mark where the ref ends and " +
        `the path begins (up to ${MAX_REF_CANDIDATES} splits). Content is ` +
        `capped at ${
          MAX_FILE_BYTES / 1000
        }KB and common credential patterns are ` +
        "redacted. Only text/code files are supported — binary content " +
        "(images, archives, compiled artifacts) is detected and rejected " +
        "rather than decoded as corrupted text.",
      arguments: z.object({
        url: z.string().min(1).url().optional().describe(
          "GitLab blob URL, e.g. https://<host>/<group>/<project>/-/blob/<ref>/<path>. " +
            "Alternative to project/filePath — provide exactly one.",
        ),
        project: z.string().min(1).optional().describe(
          "Project path. Alternative to url — requires filePath.",
        ),
        filePath: z.string().min(1).optional().describe(
          "File path within the repository. Alternative to url — requires project.",
        ),
        ref: z.string().optional().describe(
          "Branch, tag, or commit. Only used with project/filePath; " +
            "defaults to the project's default branch when omitted.",
        ),
      }).refine(
        (v) =>
          (v.url !== undefined && v.project === undefined &&
            v.filePath === undefined) ||
          (v.url === undefined && v.project !== undefined &&
            v.filePath !== undefined),
        {
          message:
            "Provide either url, or the project/filePath pair (ref optional) — not both, not neither",
        },
      ),
      execute: async (
        args: {
          url?: string;
          project?: string;
          filePath?: string;
          ref?: string;
        },
        ctx: ModelContext,
      ) => {
        const startMs = Date.now();
        const { project, candidates } = args.url !== undefined
          ? parseBlobUrl(args.url, ctx.globalArgs.host)
          : {
            project: args.project!,
            candidates: [{ ref: args.ref ?? "", path: args.filePath! }],
          };
        const client = new GitLabClient(
          ctx.globalArgs.host,
          ctx.globalArgs.token,
        );
        const matches: Array<
          { ref: string; path: string; raw: string; sourceTruncated: boolean }
        > = [];
        const skippedBinaryRefs: string[] = [];
        let binaryError: unknown;
        let lastError: unknown;
        for (const candidate of candidates) {
          try {
            // An empty ref (the trio path with no ref supplied) omits the
            // query param entirely so GitLab falls back to the project's
            // default branch, rather than sending a literal empty ref=.
            const refQuery = candidate.ref
              ? `?ref=${encodeURIComponent(candidate.ref)}`
              : "";
            const result = await client.getProjectTextOrNull(
              project,
              `/repository/files/${
                encodeURIComponent(candidate.path)
              }/raw${refQuery}`,
              MAX_FILE_BYTES + 4,
            );
            if (result !== null) {
              matches.push({
                ref: candidate.ref,
                path: candidate.path,
                raw: result.text,
                sourceTruncated: result.truncated,
              });
            }
          } catch (err) {
            // A timeout means GitLab stopped answering, not that this
            // candidate is wrong: probing the rest would spend a full
            // deadline on each.
            if (err instanceof GitLabTimeoutError) throw err;
            // A non-404 error (e.g. GitLab rejecting a malformed ref, or a
            // binary-content rejection) rules out this candidate, not every
            // remaining one — keep probing and only surface the error if
            // nothing else resolves.
            if (
              err instanceof Error &&
              err.message.includes("binary content detected")
            ) {
              skippedBinaryRefs.push(candidate.ref);
              binaryError ??= err;
            }
            lastError = err;
          }
        }
        if (matches.length === 0) {
          // A binary-content rejection is more useful than a later,
          // unrelated candidate's error (e.g. a transient 500) — the file
          // the URL pointed at was found, it's just an unsupported type.
          if (binaryError) throw binaryError;
          if (lastError) throw lastError;
          throw new Error(
            args.url !== undefined
              ? `No matching ref/path found in project ${project} for blob URL: ${args.url}`
              : `File not found in project ${project}: ${args.filePath} @ ${
                args.ref || "(default branch)"
              }`,
          );
        }
        if (matches.length > 1) {
          ctx.logger.warn(
            "Ambiguous ref/path split for {url}: {count} candidates resolved " +
              "in {project} (e.g. a branch and a tag sharing a slash-containing " +
              "name); using the shortest ref match {ref}",
            {
              url: args.url,
              count: matches.length,
              project,
              ref: matches[0].ref,
            },
          );
        }
        if (skippedBinaryRefs.length > 0) {
          ctx.logger.warn(
            "Skipped binary content for {url}: ref(s) {refs} in {project} " +
              "resolved but were rejected as binary; using text match {ref} " +
              "instead — verify this is the file you intended",
            {
              url: args.url,
              refs: skippedBinaryRefs.join(", "),
              project,
              ref: matches[0].ref,
            },
          );
        }
        const { ref, path, raw, sourceTruncated } = matches[0];
        const redacted = redactSecrets(raw);
        const encoded = new TextEncoder().encode(redacted);
        const truncated = sourceTruncated || encoded.length > MAX_FILE_BYTES;
        const content = encoded.length > MAX_FILE_BYTES
          ? decodeUtf8UpToBoundary(encoded, MAX_FILE_BYTES)
          : redacted;
        const instanceName = await shortHash(`${project}\0${ref}\0${path}`);
        const handle = await ctx.writeResource(
          "fileContent",
          instanceName,
          {
            project,
            ref,
            path,
            content,
            truncated,
            fetchedAt: new Date().toISOString(),
            durationMs: Date.now() - startMs,
            collectedBy: EXTENSION_NAME,
          },
        );
        ctx.logger.info("Fetched {path} @ {ref} from {project}", {
          path,
          ref,
          project,
        });
        return { dataHandles: [handle] };
      },
    },

    list_issues: {
      description: "List issues for a project with optional state filter",
      arguments: z.object({
        project: z.string().min(1),
        state: z.enum(["opened", "closed", "all"]).default("opened"),
      }),
      execute: async (
        args: { project: string; state: string },
        ctx: ModelContext,
      ) => {
        const startMs = Date.now();
        const { host, token } = ctx.globalArgs;
        const data = await graphqlRequest(host, token, ISSUES_QUERY, {
          fullPath: args.project,
          state: args.state === "all" ? undefined : args.state,
          first: 20,
        });
        const conn = data.project?.issues;
        const issues = (conn?.nodes ?? []).map(gqlMapIssue);
        const truncated = conn?.pageInfo?.hasNextPage ?? false;
        const handle = await ctx.writeResource(
          "issues",
          `${sanitizeName(args.project)}-${args.state}`,
          {
            project: args.project,
            issues,
            count: issues.length,
            truncated,
            state: args.state,
            fetchedAt: new Date().toISOString(),
            durationMs: Date.now() - startMs,
            collectedBy: EXTENSION_NAME,
          },
        );
        ctx.logger.info("Found {count} issues for {project} ({state})", {
          count: issues.length,
          project: args.project,
          state: args.state,
        });
        return { dataHandles: [handle] };
      },
    },

    list_releases: {
      description: "List releases for a project",
      arguments: z.object({ project: z.string().min(1) }),
      execute: async (args: { project: string }, ctx: ModelContext) => {
        const startMs = Date.now();
        const { host, token } = ctx.globalArgs;
        const data = await graphqlRequest(host, token, RELEASES_QUERY, {
          fullPath: args.project,
          first: 10,
        });
        const conn = data.project?.releases;
        const releases = (conn?.nodes ?? []).map((n: any) => ({
          tagName: n.tagName ?? "",
          name: n.name ?? "",
          createdAt: n.createdAt ?? "",
          releasedAt: n.releasedAt ?? n.createdAt ?? "",
          upcoming: n.upcomingRelease ?? false,
        }));
        const truncated = conn?.pageInfo?.hasNextPage ?? false;
        const handle = await ctx.writeResource(
          "releases",
          sanitizeName(args.project),
          {
            project: args.project,
            releases,
            count: releases.length,
            truncated,
            fetchedAt: new Date().toISOString(),
            durationMs: Date.now() - startMs,
            collectedBy: EXTENSION_NAME,
          },
        );
        ctx.logger.info("Found {count} releases for {project}", {
          count: releases.length,
          project: args.project,
        });
        return { dataHandles: [handle] };
      },
    },

    list_pipelines: {
      description: "List recent CI/CD pipelines for a project",
      arguments: z.object({ project: z.string().min(1) }),
      execute: async (args: { project: string }, ctx: ModelContext) => {
        const startMs = Date.now();
        const { host, token } = ctx.globalArgs;
        const data = await graphqlRequest(host, token, PIPELINES_QUERY, {
          fullPath: args.project,
          first: 10,
        });
        const conn = data.project?.pipelines;
        const pipelines = (conn?.nodes ?? []).map((n: any) => ({
          iid: typeof n.iid === "string" ? parseInt(n.iid, 10) : (n.iid ?? 0),
          name: null,
          status: (n.status ?? "").toLowerCase(),
          source: (n.source ?? "").toLowerCase(),
          ref: n.ref ?? "",
          createdAt: n.createdAt ?? "",
          updatedAt: n.updatedAt ?? "",
        }));
        const truncated = conn?.pageInfo?.hasNextPage ?? false;
        const handle = await ctx.writeResource(
          "pipelines",
          sanitizeName(args.project),
          {
            project: args.project,
            pipelines,
            count: pipelines.length,
            truncated,
            fetchedAt: new Date().toISOString(),
            durationMs: Date.now() - startMs,
            collectedBy: EXTENSION_NAME,
          },
        );
        ctx.logger.info("Found {count} pipelines for {project}", {
          count: pipelines.length,
          project: args.project,
        });
        return { dataHandles: [handle] };
      },
    },

    get_issue: {
      description:
        "Get a single issue including its description body (for reading " +
        "work-item details), by project + iid or by its global id. Returns " +
        "issue detail keyed by project and iid.",
      arguments: z.object({
        project: z.string().min(1).optional().describe(
          "Project path; with iid, names the issue",
        ),
        iid: z.number().int().positive().optional().describe(
          "Issue internal ID (project-scoped); with project, names the issue",
        ),
        id: z.union([
          z.number().int().positive(),
          z.string().regex(ISSUE_GLOBAL_ID_PATTERN, {
            message: "expected a positive number or gid://gitlab/Issue/<n>",
          }).refine((v) => issueGlobalIdOf(v) !== undefined, {
            message: "issue global ID is too large",
          }),
        ]).optional().describe(
          "Issue global ID instead of project + iid: a number or " +
            "gid://gitlab/Issue/<n>",
        ),
      }).refine(
        (a) =>
          (a.id !== undefined && a.project === undefined &&
            a.iid === undefined) ||
          (a.id === undefined && a.project !== undefined &&
            a.iid !== undefined),
        {
          message:
            "Provide either id, or the project/iid pair — not both, not neither",
        },
      ),
      execute: async (
        args: { project?: string; iid?: number; id?: number | string },
        ctx: ModelContext,
      ) => {
        const startMs = Date.now();
        const { host, token } = ctx.globalArgs;
        let issue: any;
        let project: string;
        if (args.id !== undefined) {
          const numeric = typeof args.id === "number"
            ? (Number.isSafeInteger(args.id) && args.id > 0
              ? args.id
              : undefined)
            : issueGlobalIdOf(args.id);
          if (numeric === undefined) {
            throw new Error(
              `get_issue: id '${args.id}' is not an issue global ID ` +
                "(a number or gid://gitlab/Issue/<n>)",
            );
          }
          const data = await graphqlRequest(
            host,
            token,
            GET_ISSUE_BY_ID_QUERY,
            {
              id: `gid://gitlab/Issue/${numeric}`,
            },
          );
          issue = data.issue;
          if (!issue) {
            throw new Error(`Issue with global ID ${numeric} not found`);
          }
          const fromReference = typeof issue.reference === "string"
            ? projectOfReference(issue.reference)
            : undefined;
          if (fromReference === undefined) {
            throw new Error(
              `get_issue: issue ${numeric} has no full reference to read its project from`,
            );
          }
          project = fromReference;
        } else {
          project = args.project!;
          const data = await graphqlRequest(host, token, GET_ISSUE_QUERY, {
            fullPath: project,
            iid: String(args.iid),
          });
          issue = data.project?.issue;
          if (!issue) {
            throw new Error(
              `Issue #${args.iid} not found in ${project}`,
            );
          }
        }
        const detail = gqlMapIssueDetail(issue, project);
        const handle = await ctx.writeResource(
          "issueDetail",
          `${sanitizeName(project)}-${detail.iid}`,
          {
            ...detail,
            durationMs: Date.now() - startMs,
            collectedBy: EXTENSION_NAME,
            fetchedAt: new Date().toISOString(),
          },
        );
        ctx.logger.info("Fetched issue #{iid} in {project}", {
          iid: detail.iid,
          project,
        });
        return { dataHandles: [handle] };
      },
    },

    create_issue: {
      description: "Create a new issue in a project",
      arguments: z.object({
        project: z.string().min(1),
        title: z.string().min(1),
        description: z.string().default(""),
        labels: z.array(z.string()).default([]),
        assignees: z.array(z.string()).optional().describe(
          "Usernames to assign on creation",
        ),
        milestone: createMilestoneArg.optional().describe(
          "Milestone id, or a title to resolve to an id",
        ),
        dueDate: z.string().optional().describe(
          "Due date, ISO 8601 (YYYY-MM-DD)",
        ),
        confidential: z.boolean().optional(),
        weight: z.number().int().nonnegative().optional().describe(
          "Issue weight (GitLab EE)",
        ),
      }),
      execute: async (
        args: {
          project: string;
          title: string;
          description: string;
          labels: string[];
          assignees?: string[];
          milestone?: number | string;
          dueDate?: string;
          confidential?: boolean;
          weight?: number;
        },
        ctx: ModelContext,
      ) => {
        const startMs = Date.now();
        const { host, token } = ctx.globalArgs;
        const milestoneId = args.milestone !== undefined
          ? await resolveMilestoneId(host, token, args.project, args.milestone)
          : undefined;
        const vars: Record<string, unknown> = {
          projectPath: args.project,
          title: args.title,
        };
        const description = args.description || undefined;
        const labels = args.labels.length ? args.labels : undefined;
        const gidMilestone = milestoneId !== undefined
          ? `gid://gitlab/Milestone/${milestoneId}`
          : undefined;
        const optional = {
          description,
          labels,
          milestoneId: gidMilestone,
          dueDate: args.dueDate || undefined,
          confidential: args.confidential,
          weight: args.weight,
        };
        for (const [k, v] of Object.entries(optional)) {
          if (v !== undefined) vars[k] = v;
        }
        const data = await graphqlRequest(
          host,
          token,
          buildCreateIssueMutation({
            description: description !== undefined,
            labels: labels !== undefined,
            milestoneId: gidMilestone !== undefined,
            dueDate: optional.dueDate !== undefined,
            confidential: args.confidential !== undefined,
            weight: args.weight !== undefined,
          }),
          vars,
        );
        const result = data.createIssue;
        if (result.errors?.length) {
          throw new Error(`createIssue failed: ${result.errors.join("; ")}`);
        }
        const issue = result.issue;
        if (!issue) {
          throw new Error(
            `createIssue returned no issue (project: ${args.project})`,
          );
        }
        // GitLab does NOT error on an unknown/unassignable username — it just
        // omits it. Fail loudly so an assign to a typo'd user isn't reported as
        // success (mirrors set_mr_assignees/set_issue_assignees).
        if (args.assignees?.length) {
          // CreateIssueInput takes only assigneeIds, so apply usernames in a
          // follow-up issueSetAssignees call and verify its result.
          const created = `issue was already created as #${issue.iid} (${
            issue.webUrl ?? "no webUrl available"
          })`;
          let assigned;
          try {
            assigned = await graphqlRequest(
              host,
              token,
              SET_ISSUE_ASSIGNEES_MUTATION,
              {
                projectPath: args.project,
                iid: String(issue.iid),
                usernames: args.assignees,
              },
            );
          } catch (e) {
            throw new Error(
              `create_issue: ${created} but assigning failed: ${
                e instanceof Error ? e.message : String(e)
              }`,
            );
          }
          const setResult = assigned.issueSetAssignees;
          if (!setResult) {
            throw new Error(
              `create_issue: ${created} but issueSetAssignees returned null ` +
                `(permission denied or issue not found)`,
            );
          }
          if (setResult.errors?.length) {
            throw new Error(
              `create_issue: ${created} but assigning failed: ${
                setResult.errors.join("; ")
              }`,
            );
          }
          issue.assignees = setResult.issue?.assignees ?? { nodes: [] };
          const got = new Set(
            (issue.assignees?.nodes ?? []).map((n: any) =>
              n.username.toLowerCase()
            ),
          );
          const missing = args.assignees.filter((u) =>
            !got.has(u.toLowerCase())
          );
          if (missing.length) {
            throw new Error(
              `create_issue: GitLab did not assign ${
                missing.join(", ")
              } (unknown user, or GitLab CE's single-assignee limit) — ` +
                `the issue was already created as #${issue.iid} (${
                  issue.webUrl ?? "no webUrl available"
                }); reconcile assignees on it directly`,
            );
          }
        }
        const handle = await ctx.writeResource(
          "issueDetail",
          `${sanitizeName(args.project)}-${issue.iid}`,
          {
            project: args.project,
            iid: typeof issue.iid === "string"
              ? parseInt(issue.iid, 10)
              : issue.iid,
            title: issue.title ?? "",
            description: issue.description ?? "",
            state: issue.state ?? "opened",
            webUrl: issue.webUrl ?? "",
            labels: issue.labels?.nodes?.map((l: any) => l.title) ?? [],
            createdAt: issue.createdAt ?? "",
            updatedAt: issue.updatedAt ?? "",
            ...issueIdentityFields(issue),
            durationMs: Date.now() - startMs,
            collectedBy: EXTENSION_NAME,
            fetchedAt: new Date().toISOString(),
          },
        );
        ctx.logger.info("Created issue #{iid} in {project}", {
          iid: issue.iid,
          project: args.project,
        });
        return { dataHandles: [handle] };
      },
    },

    update_issue: {
      description:
        "Update an existing issue (title, description, labels, state, " +
        "assignees, milestone, due date, confidentiality, weight)",
      arguments: z.object({
        project: z.string().min(1),
        iid: z.number().int().positive(),
        title: z.string().optional(),
        description: z.string().optional(),
        labels: z.array(z.string()).optional(),
        addLabels: z.array(z.string()).optional().describe(
          "Labels to add incrementally, alongside any wholesale `labels` replacement",
        ),
        removeLabels: z.array(z.string()).optional().describe(
          "Labels to remove incrementally, alongside any wholesale `labels` replacement",
        ),
        stateEvent: z.enum(["close", "reopen"]).optional(),
        assignees: z.array(z.string()).optional().describe(
          "Replace (wholesale) the issue's assignees by username",
        ),
        milestone: updateMilestoneArg.optional().describe(
          "Milestone id, or a title to resolve to an id; 0 clears the milestone",
        ),
        dueDate: z.string().optional().describe(
          "Due date, ISO 8601 (YYYY-MM-DD)",
        ),
        confidential: z.boolean().optional(),
        weight: z.number().int().nonnegative().optional().describe(
          "Issue weight (GitLab EE)",
        ),
      }),
      execute: async (
        args: {
          project: string;
          iid: number;
          title?: string;
          description?: string;
          labels?: string[];
          addLabels?: string[];
          removeLabels?: string[];
          stateEvent?: string;
          assignees?: string[];
          milestone?: number | string;
          dueDate?: string;
          confidential?: boolean;
          weight?: number;
        },
        ctx: ModelContext,
      ) => {
        const startMs = Date.now();
        const { host, token } = ctx.globalArgs;
        const client = new GitLabClient(host, token);
        const body: Record<string, unknown> = {};
        if (args.title !== undefined) body.title = args.title;
        if (args.description !== undefined) body.description = args.description;
        if (args.labels !== undefined) body.labels = args.labels.join(",");
        if (args.addLabels !== undefined) {
          body.add_labels = args.addLabels.join(",");
        }
        if (args.removeLabels !== undefined) {
          body.remove_labels = args.removeLabels.join(",");
        }
        if (args.stateEvent !== undefined) body.state_event = args.stateEvent;
        if (args.milestone !== undefined) {
          body.milestone_id = await resolveMilestoneId(
            host,
            token,
            args.project,
            args.milestone,
          );
        }
        if (args.dueDate !== undefined) body.due_date = args.dueDate;
        if (args.confidential !== undefined) {
          body.confidential = args.confidential;
        }
        if (args.weight !== undefined) body.weight = args.weight;
        const raw = await client.put(
          args.project,
          `/issues/${args.iid}`,
          body,
        );
        // Assignees are set via the same GraphQL mutation set_issue_assignees
        // uses (REPLACE), since the REST issues API only accepts numeric
        // assignee_ids, not usernames. Same loud-failure check: GitLab silently
        // omits an unknown/unassignable username rather than erroring.
        // The assignees the stored detail reports: the REST PUT's, unless the
        // GraphQL set below replaces them.
        let assigneesAfter: string[] | undefined = Array.isArray(raw.assignees)
          ? raw.assignees.map((a: any) => a.username)
          : undefined;
        if (args.assignees !== undefined) {
          const assignData = await graphqlRequest(
            host,
            token,
            SET_ISSUE_ASSIGNEES_MUTATION,
            {
              projectPath: args.project,
              iid: String(args.iid),
              usernames: args.assignees,
            },
          );
          const assignResult = assignData.issueSetAssignees;
          // GitLab returns a null payload on permission-denied / missing
          // issue as a routine path — guard before reading .errors. By this
          // point the REST PUT above has already committed, so the issue's
          // other fields were already updated; only assignees failed to
          // apply. Say so explicitly so the caller isn't confused about
          // partial state.
          if (!assignResult) {
            throw new Error(
              `update_issue: issueSetAssignees returned null (permission denied or issue not found) — ` +
                `issue #${args.iid} in ${args.project} was already updated via REST for its other fields, ` +
                `but assignees were not applied`,
            );
          }
          if (assignResult.errors?.length) {
            throw new Error(
              `update_issue: issueSetAssignees failed: ${
                assignResult.errors.join("; ")
              }`,
            );
          }
          assigneesAfter = (assignResult.issue?.assignees?.nodes ?? []).map((
            n: any,
          ) => n.username);
          if (args.assignees.length > 0) {
            const got = new Set(
              (assignResult.issue?.assignees?.nodes ?? []).map((n: any) =>
                n.username.toLowerCase()
              ),
            );
            const missing = args.assignees.filter((u) =>
              !got.has(u.toLowerCase())
            );
            if (missing.length) {
              throw new Error(
                `update_issue: GitLab did not assign ${
                  missing.join(", ")
                } (unknown user, or GitLab CE's single-assignee limit)`,
              );
            }
          }
        }
        const handle = await ctx.writeResource(
          "issueDetail",
          `${sanitizeName(args.project)}-${raw.iid}`,
          {
            project: args.project,
            iid: raw.iid,
            title: raw.title ?? "",
            description: raw.description ?? "",
            state: raw.state ?? "opened",
            webUrl: raw.web_url ?? "",
            labels: raw.labels ?? [],
            createdAt: raw.created_at ?? "",
            updatedAt: raw.updated_at ?? "",
            ...(typeof raw.id === "number" ? { id: raw.id } : {}),
            ...(typeof raw.references?.full === "string"
              ? { reference: raw.references.full }
              : {}),
            ...(assigneesAfter === undefined
              ? {}
              : { assignees: assigneesAfter }),
            durationMs: Date.now() - startMs,
            collectedBy: EXTENSION_NAME,
            fetchedAt: new Date().toISOString(),
          },
        );
        ctx.logger.info("Updated issue #{iid} in {project}", {
          iid: args.iid,
          project: args.project,
        });
        return { dataHandles: [handle] };
      },
    },

    add_issue_note: {
      description:
        "Add a comment to an issue, or reply into an existing thread by passing discussionId (from list_issue_discussions). To @-mention a user, put the @handle in the body normally (e.g. \"@ADADY please review\"); on the CLI, a body that STARTS with @ must be escaped as \\@ because `--arg body=@...` otherwise reads the value as a file path (e.g. --arg 'body=\\@ADADY ...').",
      arguments: z.object({
        project: z.string().min(1),
        iid: z.number().int().positive(),
        body: z.string().min(1).describe(
          "Comment body (GitLab Flavored Markdown). @mentions notify the user. If the body starts with @, escape it as \\@ on the CLI so `--arg` does not treat it as a file path; a mid-body @ needs no escape.",
        ),
        discussionId: z
          .string()
          .optional()
          .describe("Reply into this discussion thread instead of top-level"),
      }),
      execute: async (
        args: {
          project: string;
          iid: number;
          body: string;
          discussionId?: string;
        },
        ctx: ModelContext,
      ) => {
        const startMs = Date.now();
        const { host, token } = ctx.globalArgs;
        // Resolve issue global ID
        const idData = await graphqlRequest(host, token, ISSUE_ID_QUERY, {
          fullPath: args.project,
          iid: String(args.iid),
        });
        const issueGid = idData.project?.issue?.id;
        if (!issueGid) {
          throw new Error(`Issue #${args.iid} not found in ${args.project}`);
        }
        // Reply into a thread when discussionId is given; else top-level note.
        const data = args.discussionId
          ? await graphqlRequest(host, token, REPLY_NOTE_MUTATION, {
            noteableId: issueGid,
            discussionId: args.discussionId,
            body: args.body,
          })
          : await graphqlRequest(host, token, CREATE_NOTE_MUTATION, {
            noteableId: issueGid,
            body: args.body,
          });
        const result = data.createNote;
        if (result.errors?.length) {
          throw new Error(`createNote failed: ${result.errors.join("; ")}`);
        }
        if (!result.note) {
          throw new Error(
            `createNote returned no note (project: ${args.project}, iid: ${args.iid})`,
          );
        }
        const note = gqlMapNote(result.note);
        const handle = await ctx.writeResource(
          "notes",
          `${sanitizeName(args.project)}-issue-${args.iid}-note-${note.id}`,
          {
            project: args.project,
            noteableType: "issue",
            noteableIid: args.iid,
            notes: [note],
            count: 1,
            truncated: false,
            fetchedAt: new Date().toISOString(),
            durationMs: Date.now() - startMs,
            collectedBy: EXTENSION_NAME,
          },
        );
        ctx.logger.info("Added note to issue #{iid} in {project}", {
          iid: args.iid,
          project: args.project,
        });
        return { dataHandles: [handle] };
      },
    },

    update_issue_note: {
      description: "Edit an existing comment on an issue by note id.",
      arguments: z.object({
        project: z.string().min(1),
        iid: z.number().int().positive(),
        noteId: z.number().int().positive(),
        body: z.string().min(1),
      }),
      execute: async (
        args: { project: string; iid: number; noteId: number; body: string },
        ctx: ModelContext,
      ) => {
        const startMs = Date.now();
        const { host, token } = ctx.globalArgs;
        const data = await graphqlRequest(host, token, UPDATE_NOTE_MUTATION, {
          id: `gid://gitlab/Note/${args.noteId}`,
          body: args.body,
        });
        const result = data.updateNote;
        // GitLab returns a null payload (not a userland error) when the caller
        // can't edit the note — another user's note, a system note, a locked issue.
        if (!result) {
          throw new Error(
            `update_issue_note: note ${args.noteId} not found or permission denied`,
          );
        }
        if (result.errors?.length) {
          throw new Error(`updateNote failed: ${result.errors.join("; ")}`);
        }
        if (!result.note) {
          throw new Error(
            `updateNote returned no note (noteId: ${args.noteId}, project: ${args.project})`,
          );
        }
        const note = gqlMapNote(result.note);
        const handle = await ctx.writeResource(
          "notes",
          `${sanitizeName(args.project)}-issue-${args.iid}-note-${note.id}`,
          {
            project: args.project,
            noteableType: "issue",
            noteableIid: args.iid,
            notes: [note],
            count: 1,
            truncated: false,
            fetchedAt: new Date().toISOString(),
            durationMs: Date.now() - startMs,
            collectedBy: EXTENSION_NAME,
          },
        );
        ctx.logger.info("Updated note {noteId} on issue #{iid}", {
          noteId: args.noteId,
          iid: args.iid,
        });
        return { dataHandles: [handle] };
      },
    },

    delete_issue_note: {
      description: "Delete a comment on an issue by note id.",
      arguments: z.object({
        project: z.string().min(1),
        iid: z.number().int().positive(),
        noteId: z.number().int().positive(),
      }),
      execute: async (
        args: { project: string; iid: number; noteId: number },
        ctx: ModelContext,
      ) => {
        const startMs = Date.now();
        const { host, token } = ctx.globalArgs;
        const data = await graphqlRequest(host, token, DESTROY_NOTE_MUTATION, {
          id: `gid://gitlab/Note/${args.noteId}`,
        });
        const result = data.destroyNote;
        // Null payload = permission denied / note not found (not a userland
        // error). A successful delete returns { note: null, errors: [] }.
        if (!result) {
          throw new Error(
            `delete_issue_note: note ${args.noteId} not found or permission denied`,
          );
        }
        if (result.errors?.length) {
          throw new Error(`destroyNote failed: ${result.errors.join("; ")}`);
        }
        const handle = await ctx.writeResource(
          "noteDeleted",
          `${sanitizeName(args.project)}-issue-${args.iid}-note-${args.noteId}`,
          {
            project: args.project,
            iid: args.iid,
            noteId: args.noteId,
            deleted: true,
            fetchedAt: new Date().toISOString(),
            durationMs: Date.now() - startMs,
            collectedBy: EXTENSION_NAME,
          },
        );
        ctx.logger.info("Deleted note {noteId} on issue #{iid}", {
          noteId: args.noteId,
          iid: args.iid,
        });
        return { dataHandles: [handle] };
      },
    },

    set_issue_assignees: {
      description:
        "Set (replace) an issue's assignees by username; pass an empty list to unassign. GitLab CE keeps one; EE/Premium support multiple.",
      arguments: z.object({
        project: z.string().min(1),
        iid: z.number().int().positive(),
        usernames: z.array(z.string()).default([]),
      }),
      execute: async (
        args: { project: string; iid: number; usernames: string[] },
        ctx: ModelContext,
      ) => {
        const startMs = Date.now();
        const { host, token } = ctx.globalArgs;
        const data = await graphqlRequest(
          host,
          token,
          SET_ISSUE_ASSIGNEES_MUTATION,
          {
            projectPath: args.project,
            iid: String(args.iid),
            usernames: args.usernames,
          },
        );
        const result = data.issueSetAssignees;
        // GitLab returns a null payload on permission-denied / missing
        // issue as a routine path — guard before reading .errors.
        if (!result) {
          throw new Error(
            "set_issue_assignees: issueSetAssignees returned null (permission denied or issue not found)",
          );
        }
        if (result.errors?.length) {
          throw new Error(
            `issueSetAssignees failed: ${result.errors.join("; ")}`,
          );
        }
        const assignees: string[] = (result.issue?.assignees?.nodes ?? []).map((
          n: any,
        ) => n.username);
        // GitLab does NOT error on an unknown/unassignable username — it just
        // omits it. Fail loudly so an assign to a typo'd user isn't reported as
        // success (and, on CE, so dropping an extra assignee surfaces).
        if (args.usernames.length > 0) {
          // GitLab lowercases usernames in responses but accepts mixed case in
          // requests — compare case-insensitively so a valid assign isn't
          // reported as failed.
          const got = new Set(assignees.map((u) => u.toLowerCase()));
          const missing = args.usernames.filter((u) =>
            !got.has(u.toLowerCase())
          );
          if (missing.length) {
            throw new Error(
              `set_issue_assignees: GitLab did not assign ${
                missing.join(", ")
              } (unknown user, or GitLab CE's single-assignee limit)`,
            );
          }
        }
        const handle = await ctx.writeResource(
          "issueAssignees",
          `${sanitizeName(args.project)}-issue-${args.iid}`,
          {
            project: args.project,
            iid: args.iid,
            assignees,
            fetchedAt: new Date().toISOString(),
            durationMs: Date.now() - startMs,
            collectedBy: EXTENSION_NAME,
          },
        );
        ctx.logger.info(
          assignees.length
            ? "Set issue #{iid} assignees: {who}"
            : "Unassigned issue #{iid}",
          { iid: args.iid, who: assignees.join(", ") },
        );
        return { dataHandles: [handle] };
      },
    },

    remove_work_item_parent: {
      description:
        "Detach a work item (issue, task, ...) from its parent so it has no ancestor. No-op when it has no parent.",
      arguments: z.object({
        project: z.string().min(1),
        iid: z.number().int().positive(),
      }),
      execute: async (
        args: { project: string; iid: number },
        ctx: ModelContext,
      ) => {
        const startMs = Date.now();
        const { host, token } = ctx.globalArgs;
        const { workItem } = await lookupWorkItem(
          host,
          token,
          WORK_ITEM_PARENT_QUERY,
          args.project,
          args.iid,
          "remove_work_item_parent",
        );
        const before = workItemHierarchy(workItem);
        if (!before) {
          throw new Error(
            `remove_work_item_parent: work item ${args.project}#${args.iid} has no hierarchy widget`,
          );
        }
        // GitLab only removes a parent link when the token can administer both
        // ends, so a parent it cannot even read would fail with a misleading
        // "No Work Item Link found". Fail first with the actual cause.
        if (before.hasParent && before.parent === null) {
          throw new Error(
            `remove_work_item_parent: work item ${args.project}#${args.iid} has a parent this token cannot read, so GitLab will not remove it`,
          );
        }
        const previousParent = before.parent;
        let parent: string | null = null;
        if (previousParent) {
          const data = await graphqlRequest(
            host,
            token,
            REMOVE_WORK_ITEM_PARENT_MUTATION,
            { id: workItem.id },
          );
          const result = data.workItemUpdate;
          if (!result) {
            throw new Error(
              "remove_work_item_parent: workItemUpdate returned null (permission denied or work item not found)",
            );
          }
          if (result.errors?.length) {
            const joined = result.errors.join("; ");
            // GitLab answers a parent link the token cannot administer with
            // "No Work Item Link found", even though the link exists.
            const hint = /No Work Item Link found/i.test(joined)
              ? ` (the token must be able to administer both the work item and its parent ${previousParent})`
              : "";
            throw new Error(`workItemUpdate failed: ${joined}${hint}`);
          }
          const after = workItemHierarchy(result.workItem);
          if (!after) {
            throw new Error(
              "remove_work_item_parent: workItemUpdate returned no hierarchy widget, so the removal is unconfirmed",
            );
          }
          if (after.hasParent) {
            throw new Error(
              `remove_work_item_parent: GitLab kept parent ${previousParent}`,
            );
          }
          parent = after.parent;
        }
        const handle = await ctx.writeResource(
          "workItemParent",
          `${sanitizeName(args.project)}-work-item-${args.iid}-parent`,
          {
            project: args.project,
            iid: args.iid,
            previousParent,
            parent,
            fetchedAt: new Date().toISOString(),
            durationMs: Date.now() - startMs,
            collectedBy: EXTENSION_NAME,
          },
        );
        ctx.logger.info(
          previousParent
            ? "Removed parent {parent} from work item #{iid}"
            : "Work item #{iid} has no parent",
          { iid: args.iid, parent: previousParent },
        );
        return { dataHandles: [handle] };
      },
    },

    convert_work_item_type: {
      description:
        "Change a work item's type (e.g. Task to Issue) by type name, as listed in the project's work item types. No-op when it already has that type.",
      arguments: z.object({
        project: z.string().min(1),
        iid: z.number().int().positive(),
        type: z.string().trim().min(1).describe(
          "Target type name, case-insensitive (e.g. Issue, Task, Incident)",
        ),
      }),
      execute: async (
        args: { project: string; iid: number; type: string },
        ctx: ModelContext,
      ) => {
        const startMs = Date.now();
        const { host, token } = ctx.globalArgs;
        const { workItem, types } = await lookupWorkItem(
          host,
          token,
          WORK_ITEM_TYPE_QUERY,
          args.project,
          args.iid,
          "convert_work_item_type",
        );
        if (types.length === 0) {
          throw new Error(
            `convert_work_item_type: GitLab returned no work item types for ${args.project}`,
          );
        }
        const wanted = args.type.trim().toLowerCase();
        const target = types.find((t) => t.name.toLowerCase() === wanted);
        if (!target) {
          throw new Error(
            `convert_work_item_type: unknown type "${args.type}" (available: ${
              types.map((t) => t.name).join(", ")
            })`,
          );
        }
        const previousType: string | undefined = workItem.workItemType?.name;
        if (!previousType) {
          throw new Error(
            `convert_work_item_type: work item ${args.project}#${args.iid} has no work item type`,
          );
        }
        let type = previousType;
        if (previousType.toLowerCase() !== target.name.toLowerCase()) {
          const data = await graphqlRequest(
            host,
            token,
            CONVERT_WORK_ITEM_MUTATION,
            { id: workItem.id, typeId: target.id },
          );
          const result = data.workItemConvert;
          if (!result) {
            throw new Error(
              "convert_work_item_type: workItemConvert returned null (permission denied or work item not found)",
            );
          }
          if (result.errors?.length) {
            throw new Error(
              `workItemConvert failed: ${result.errors.join("; ")}`,
            );
          }
          const converted = result.workItem?.workItemType?.name;
          if (!converted) {
            throw new Error(
              "convert_work_item_type: workItemConvert returned no work item type",
            );
          }
          if (converted.toLowerCase() !== target.name.toLowerCase()) {
            throw new Error(
              `convert_work_item_type: GitLab kept type ${converted} (requested ${target.name})`,
            );
          }
          type = converted;
        }
        const handle = await ctx.writeResource(
          "workItemType",
          `${sanitizeName(args.project)}-work-item-${args.iid}-type`,
          {
            project: args.project,
            iid: args.iid,
            previousType,
            type,
            fetchedAt: new Date().toISOString(),
            durationMs: Date.now() - startMs,
            collectedBy: EXTENSION_NAME,
          },
        );
        ctx.logger.info("Work item #{iid} type: {from} -> {to}", {
          iid: args.iid,
          from: previousType,
          to: type,
        });
        return { dataHandles: [handle] };
      },
    },

    unassign_from_issues: {
      description:
        "Remove an assignee (default: the authenticated user) from multiple issues " +
        "in a project, in one fan-out. Uses operationMode REMOVE, so other " +
        "assignees are preserved. Idempotent: removing a user who isn't assigned " +
        "is a no-op. Per-issue failures are recorded and never abort the batch." +
        " A timeout stops the batch; the rest are recorded as not attempted.",
      arguments: z.object({
        project: z.string().min(1),
        iids: z.array(z.number().int().positive()).min(1),
        username: z.string().optional(),
      }),
      execute: async (
        args: { project: string; iids: number[]; username?: string },
        ctx: ModelContext,
      ) => {
        const startMs = Date.now();
        const { host, token } = ctx.globalArgs;
        let resolved = args.username;
        if (!resolved) {
          const who = await graphqlRequest(host, token, CURRENT_USER_QUERY, {});
          resolved = who.currentUser?.username;
        }
        if (!resolved) {
          throw new Error(
            "unassign_from_issues: could not resolve the authenticated user; pass `username` explicitly",
          );
        }
        const username: string = resolved;

        const results: z.infer<typeof IssueUnassignResultSchema>["results"] =
          [];
        const failed: z.infer<typeof IssueUnassignResultSchema>["failed"] = [];
        for (const [index, iid] of args.iids.entries()) {
          try {
            const data = await graphqlRequest(
              host,
              token,
              REMOVE_ISSUE_ASSIGNEES_MUTATION,
              {
                projectPath: args.project,
                iid: String(iid),
                usernames: [username],
              },
            );
            const result = data.issueSetAssignees;
            // GitLab returns a null payload on permission-denied / missing
            // issue as a routine path — guard before reading .errors.
            if (!result) {
              throw new Error(
                "issueSetAssignees returned null (permission denied or issue not found)",
              );
            }
            if (result.errors?.length) {
              throw new Error(result.errors.join("; "));
            }
            // A null issue with empty errors is unconfirmable — do not read
            // `assignees` off it and report a fabricated empty success.
            if (!result.issue) {
              throw new Error(
                "issueSetAssignees returned no issue — removal unconfirmed",
              );
            }
            const remainingAssignees: string[] =
              (result.issue.assignees?.nodes ?? []).map((
                n: any,
              ) => n.username);
            // "No error" is not "removed". If the user is still in the
            // resulting set, treat it as a failure so a queue-clearing caller
            // isn't told it succeeded (mirrors set_issue_assignees failing loudly).
            const stillAssigned = remainingAssignees
              .map((u) => u.toLowerCase())
              .includes(username.toLowerCase());
            if (stillAssigned) {
              throw new Error(
                "REMOVE reported success but the user is still assigned",
              );
            }
            results.push({ iid, remainingAssignees });
          } catch (e) {
            failed.push({
              iid,
              error: e instanceof Error ? e.message : String(e),
            });
            if (e instanceof GitLabTimeoutError) {
              // GitLab stopped answering: stop here rather than spend a full
              // deadline on every remaining item while holding the lock.
              for (const rest of args.iids.slice(index + 1)) {
                failed.push({
                  iid: rest,
                  error: "not attempted: an earlier request timed out",
                });
              }
              break;
            }
          }
        }

        const handle = await ctx.writeResource(
          "issueUnassignResult",
          `${sanitizeName(args.project)}-issue-unassign-${username}`,
          {
            project: args.project,
            username,
            results,
            failed,
            fetchedAt: new Date().toISOString(),
            durationMs: Date.now() - startMs,
            collectedBy: EXTENSION_NAME,
          },
        );
        ctx.logger.info(
          "Unassigned {user} from {ok}/{total} issues in {project} ({failed} failed)",
          {
            user: username,
            ok: results.length,
            total: args.iids.length,
            project: args.project,
            failed: failed.length,
          },
        );
        return { dataHandles: [handle] };
      },
    },

    list_issue_discussions: {
      description:
        "List discussion threads on an issue, with slim diff position (file/line, generally null for issues). " +
        "GitLab does not support resolving plain issue discussions (only MR/diff discussions), so `resolvable`/`resolved` read false here.",
      arguments: z.object({
        project: z.string().min(1),
        iid: z.number().int().positive(),
        first: z.number().int().positive().max(100).default(50),
      }),
      execute: async (
        args: { project: string; iid: number; first?: number },
        ctx: ModelContext,
      ) => {
        const startMs = Date.now();
        const { host, token } = ctx.globalArgs;
        // `?? 50` is not redundant with the Zod default: the test harness (and
        // any caller that skips schema validation) does not apply defaults.
        const first = args.first ?? 50;
        const data = await graphqlRequest(
          host,
          token,
          ISSUE_DISCUSSIONS_QUERY,
          {
            fullPath: args.project,
            iid: String(args.iid),
            first,
          },
        );
        const conn = data.project?.issue?.discussions;
        if (!conn) {
          throw new Error(`Issue #${args.iid} not found in ${args.project}`);
        }
        const parseNoteId = (gid: unknown): number =>
          parseInt(String(gid ?? "").split("/").pop() || "0", 10);
        const slim = (
          pos: any,
        ): { file: string | null; line: number | null } => ({
          file: pos?.filePath ?? null,
          line: pos?.newLine ?? pos?.oldLine ?? null,
        });
        const discussions: z.infer<typeof DiscussionSchema>[] = [];
        for (const d of conn.nodes ?? []) {
          // Drop system-only threads (label/assignee events, not human threads).
          const userNotes = (d.notes?.nodes ?? []).filter(
            (n: any) => !n.system,
          );
          if (userNotes.length === 0) continue;
          const root = userNotes[0];
          const rootPos = slim(root.position);
          discussions.push({
            id: d.id ?? "",
            resolvable: d.resolvable ?? false,
            resolved: d.resolved ?? false,
            resolvedBy: d.resolvedBy?.username ?? null,
            file: rootPos.file,
            line: rootPos.line,
            author: root.author?.username ?? null,
            createdAt: root.createdAt ?? "",
            notes: userNotes.map((n: any) => {
              const p = slim(n.position);
              return {
                id: parseNoteId(n.id),
                author: n.author?.username ?? null,
                body: n.body ?? "",
                createdAt: n.createdAt ?? "",
                file: p.file,
                line: p.line,
              };
            }),
          });
        }
        const handle = await ctx.writeResource(
          "issueDiscussions",
          `${sanitizeName(args.project)}-issue-${args.iid}`,
          {
            project: args.project,
            iid: args.iid,
            discussions,
            truncated: !!conn.pageInfo?.hasNextPage,
            fetchedAt: new Date().toISOString(),
            durationMs: Date.now() - startMs,
            collectedBy: EXTENSION_NAME,
          } as unknown as Record<string, unknown>,
        );
        ctx.logger.info(
          "Fetched {count} discussions for {project}#{iid}",
          {
            count: discussions.length,
            project: args.project,
            iid: args.iid,
          },
        );
        return { dataHandles: [handle] };
      },
    },

    list_issue_notes: {
      description:
        "List comments on an issue, oldest first, including GitLab's system " +
        "notes (flagged system: true). Reads pages of 100 up to limit.",
      arguments: z.object({
        project: z.string().min(1),
        iid: z.number().int().positive(),
        limit: z.number().int().min(1).max(ISSUE_NOTES_MAX).default(50)
          .describe(
            `Most notes to read (1-${ISSUE_NOTES_MAX}); truncated says whether more exist`,
          ),
      }),
      execute: async (
        args: { project: string; iid: number; limit?: number },
        ctx: ModelContext,
      ) => {
        const startMs = Date.now();
        const { host, token } = ctx.globalArgs;
        const limit = args.limit ?? 50;
        const notes: z.infer<typeof NoteSchema>[] = [];
        let after: string | null = null;
        let truncated = false;
        // Bounded: at most ceil(ISSUE_NOTES_MAX / 100) pages.
        while (notes.length < limit) {
          const data: any = await graphqlRequest(
            host,
            token,
            ISSUE_NOTES_QUERY,
            {
              fullPath: args.project,
              iid: String(args.iid),
              first: Math.min(100, limit - notes.length),
              after,
            },
          );
          const conn: any = data.project?.issue?.notes;
          if (!conn) {
            // GraphQL answers null both for something missing and for
            // something the token cannot read, so say both.
            throw new Error(
              data.project
                ? `Issue #${args.iid} not found in ${args.project}, or the token cannot read it`
                : `Project ${args.project} not found, or the token cannot read it`,
            );
          }
          notes.push(...(conn.nodes ?? []).map(gqlMapNote));
          const hasNext = conn.pageInfo?.hasNextPage ?? false;
          const cursor = conn.pageInfo?.endCursor ?? null;
          if (!hasNext || cursor === null || (conn.nodes ?? []).length === 0) {
            // An empty page or a missing cursor ends the read, but if GitLab
            // still says more exist, the result is truncated.
            truncated = hasNext;
            break;
          }
          truncated = true;
          after = cursor;
        }
        const handle = await ctx.writeResource(
          "notes",
          `${sanitizeName(args.project)}-issue-${args.iid}`,
          {
            project: args.project,
            noteableType: "issue",
            noteableIid: args.iid,
            notes,
            count: notes.length,
            truncated,
            fetchedAt: new Date().toISOString(),
            durationMs: Date.now() - startMs,
            collectedBy: EXTENSION_NAME,
          },
        );
        ctx.logger.info("Found {count} notes on issue #{iid}", {
          count: notes.length,
          iid: args.iid,
        });
        return { dataHandles: [handle] };
      },
    },

    list_issue_links: {
      description:
        "List the issues linked to an issue (GitLab related/blocking issue " +
        "links), each with the link's id and its type read from this issue: " +
        "relates_to, blocks or is_blocked_by",
      arguments: z.object({
        project: z.string().min(1),
        iid: z.number().int().positive(),
      }),
      execute: async (
        args: { project: string; iid: number },
        ctx: ModelContext,
      ) => {
        const startMs = Date.now();
        const { host, token } = ctx.globalArgs;
        const client = new GitLabClient(host, token);
        const links = await readIssueLinks(client, args.project, args.iid);
        const handle = await ctx.writeResource(
          "issueLinks",
          `${sanitizeName(args.project)}-issue-${args.iid}-links`,
          {
            project: args.project,
            iid: args.iid,
            links,
            count: links.length,
            fetchedAt: new Date().toISOString(),
            durationMs: Date.now() - startMs,
            collectedBy: EXTENSION_NAME,
          },
        );
        ctx.logger.info("Found {count} links on issue #{iid}", {
          count: links.length,
          iid: args.iid,
        });
        return { dataHandles: [handle] };
      },
    },

    create_issue_link: {
      description:
        "Link two issues (POST /issues/:iid/links). linkType is relates_to " +
        "(default), blocks (this issue blocks the target) or is_blocked_by; " +
        "GitLab without blocking-issue support may store relates_to, and the " +
        "resource reports the type GitLab stored. Fails if they are already " +
        "linked.",
      arguments: z.object({
        project: z.string().min(1).describe("Source issue's project path"),
        iid: z.number().int().positive().describe("Source issue's internal ID"),
        targetProject: z.string().min(1).describe(
          "Target issue's project path",
        ),
        targetIid: z.number().int().positive().describe(
          "Target issue's internal ID",
        ),
        linkType: IssueLinkTypeSchema.default("relates_to"),
      }),
      execute: async (
        args: {
          project: string;
          iid: number;
          targetProject: string;
          targetIid: number;
          linkType?: z.infer<typeof IssueLinkTypeSchema>;
        },
        ctx: ModelContext,
      ) => {
        const startMs = Date.now();
        const { host, token } = ctx.globalArgs;
        const client = new GitLabClient(host, token);
        const created = await client.post(
          args.project,
          `/issues/${args.iid}/links`,
          {
            target_project_id: args.targetProject,
            target_issue_iid: String(args.targetIid),
            link_type: args.linkType ?? "relates_to",
          },
        );
        // GitLab 18.9 and later return the link's id. Older versions do
        // not, so the link is read back from the source issue's links. The
        // response's source_issue and target_issue cannot be trusted to
        // name the other issue: EE stores is_blocked_by as a blocks link with
        // the two swapped. The source never lists itself, so whichever of
        // the two ids appears in its links is the target.
        const linkId = typeof created?.id === "number" ? created.id : undefined;
        const otherIds = new Set(
          [created?.source_issue?.id, created?.target_issue?.id].filter((
            v: unknown,
          ) => typeof v === "number"),
        );
        const target = `${args.targetProject}#${args.targetIid}`;
        let links: z.infer<typeof LinkedIssueSchema>[];
        try {
          links = await readIssueLinks(client, args.project, args.iid);
        } catch (err) {
          throw new Error(
            `create_issue_link: GitLab created the link from issue ` +
              `#${args.iid} in ${args.project} to ${target}, but reading it ` +
              `back failed: ${err instanceof Error ? err.message : err}. Run ` +
              "list_issue_links to find its id; creating it again fails " +
              "because they are already linked.",
            { cause: err },
          );
        }
        const link = links.find((l) =>
          linkId !== undefined
            ? l.issueLinkId === linkId
            : otherIds.size > 0
            ? otherIds.has(l.id)
            : l.iid === args.targetIid &&
              l.project.toLowerCase() === args.targetProject.toLowerCase()
        );
        if (!link) {
          throw new Error(
            `create_issue_link: GitLab created the link but issue ` +
              `#${args.iid} in ${args.project} does not list ${target}. Run ` +
              "list_issue_links to check; creating it again fails because " +
              "they are already linked.",
          );
        }
        const handle = await ctx.writeResource(
          "issueLink",
          `${
            sanitizeName(args.project)
          }-issue-${args.iid}-link-${link.issueLinkId}`,
          {
            project: args.project,
            iid: args.iid,
            // GitLab's own path for the target, not the caller's spelling.
            targetProject: link.project,
            targetIid: args.targetIid,
            issueLinkId: link.issueLinkId,
            linkType: link.linkType,
            fetchedAt: new Date().toISOString(),
            durationMs: Date.now() - startMs,
            collectedBy: EXTENSION_NAME,
          },
        );
        ctx.logger.info(
          "Linked issue #{iid} {linkType} {target} (link {linkId})",
          {
            iid: args.iid,
            linkType: link.linkType,
            target: `${args.targetProject}#${args.targetIid}`,
            linkId: link.issueLinkId,
          },
        );
        return { dataHandles: [handle] };
      },
    },

    delete_issue_link: {
      description:
        "Remove a link between two issues by its id (from list_issue_links), " +
        "through either linked issue",
      arguments: z.object({
        project: z.string().min(1),
        iid: z.number().int().positive(),
        issueLinkId: z.number().int().positive(),
      }),
      execute: async (
        args: { project: string; iid: number; issueLinkId: number },
        ctx: ModelContext,
      ) => {
        const startMs = Date.now();
        const { host, token } = ctx.globalArgs;
        const client = new GitLabClient(host, token);
        await client.del(
          args.project,
          `/issues/${args.iid}/links/${args.issueLinkId}`,
        );
        const handle = await ctx.writeResource(
          "issueLinkDeleted",
          `${
            sanitizeName(args.project)
          }-issue-${args.iid}-link-${args.issueLinkId}`,
          {
            project: args.project,
            iid: args.iid,
            issueLinkId: args.issueLinkId,
            deleted: true,
            fetchedAt: new Date().toISOString(),
            durationMs: Date.now() - startMs,
            collectedBy: EXTENSION_NAME,
          },
        );
        ctx.logger.info("Removed link {linkId} from issue #{iid}", {
          linkId: args.issueLinkId,
          iid: args.iid,
        });
        return { dataHandles: [handle] };
      },
    },

    list_mr_notes: {
      description:
        "List the most recent comments/discussion notes on a merge request (newest 50; truncated=true when older notes exist)",
      arguments: z.object({
        project: z.string().min(1),
        iid: z.number().int().positive(),
      }),
      execute: async (
        args: { project: string; iid: number },
        ctx: ModelContext,
      ) => {
        const startMs = Date.now();
        const { host, token } = ctx.globalArgs;
        // last:50 returns the most recent notes — what a reviewer/replier wants
        // — rather than first:50 (the oldest). truncated flags older history.
        const data = await graphqlRequest(host, token, MR_NOTES_QUERY, {
          fullPath: args.project,
          iid: String(args.iid),
          last: 50,
        });
        const conn = data.project?.mergeRequest?.notes;
        const notes = (conn?.nodes ?? []).map(gqlMapNote);
        const truncated = conn?.pageInfo?.hasPreviousPage ?? false;
        const handle = await ctx.writeResource(
          "notes",
          `${sanitizeName(args.project)}-mr-${args.iid}`,
          {
            project: args.project,
            noteableType: "merge_request",
            noteableIid: args.iid,
            notes,
            count: notes.length,
            truncated,
            fetchedAt: new Date().toISOString(),
            durationMs: Date.now() - startMs,
            collectedBy: EXTENSION_NAME,
          },
        );
        ctx.logger.info("Found {count} notes on MR !{iid}", {
          count: notes.length,
          iid: args.iid,
        });
        return { dataHandles: [handle] };
      },
    },

    mark_todo_done: {
      description:
        "Mark a to-do as done so it drops off the pending list (todoMarkDone).",
      arguments: z.object({
        todoId: z.string().min(1).describe(
          "Todo ID — the gid (gid://gitlab/Todo/NNN) or the numeric id",
        ),
      }),
      execute: async (args: { todoId: string }, ctx: ModelContext) => {
        const { host, token } = ctx.globalArgs;
        const id = /^\d+$/.test(args.todoId)
          ? `gid://gitlab/Todo/${args.todoId}`
          : args.todoId;
        const data = await graphqlRequest(
          host,
          token,
          MARK_TODO_DONE_MUTATION,
          { id },
        );
        const errors = data.todoMarkDone?.errors ?? [];
        if (errors.length) {
          throw new Error(`mark_todo_done failed: ${errors.join("; ")}`);
        }
        ctx.logger.info("Marked todo done: {id} -> {state}", {
          id,
          state: data.todoMarkDone?.todo?.state ?? "unknown",
        });
        return { dataHandles: [] };
      },
    },

    list_todos: {
      description:
        "List the authenticated user's todos across ALL pages (the dashboard " +
        "caps todos at 20), each with a hoisted targetState " +
        "(opened/closed/merged for MR/issue targets, null otherwise) so stale " +
        "todos are a flat CEL filter. Writes a todoList resource.",
      arguments: z.object({
        state: z.enum(["pending", "done", "all"]).default("pending").describe(
          "Which todos to fetch (default pending)",
        ),
        maxTodos: z.number().int().positive().default(2000).describe(
          "Safety cap on total todos fetched across pages",
        ),
      }),
      execute: async (
        args: { state: "pending" | "done" | "all"; maxTodos: number },
        ctx: ModelContext,
      ) => {
        const startMs = Date.now();
        const { host, token } = ctx.globalArgs;
        // GraphQL `state` is a list; "all" means both pending and done.
        const stateArg = args.state === "all"
          ? ["pending", "done"]
          : [args.state];
        const PAGE = 100;
        const todos: z.infer<typeof TodoSchema>[] = [];
        let after: string | null = null;
        let username = "";
        let truncated = false;
        let hasNext = true;
        while (hasNext) {
          const data = await graphqlRequest(host, token, LIST_TODOS_QUERY, {
            state: stateArg,
            first: PAGE,
            after,
          });
          const user = data.currentUser;
          if (!user) {
            throw new Error(
              "GitLab GraphQL: currentUser is null — verify the token has 'read_api' scope and is not expired",
            );
          }
          username = user.username ?? username;
          const conn = user.todos;
          const nodes = conn?.nodes ?? [];
          for (const node of nodes) {
            if (todos.length >= args.maxTodos) {
              // Unconsumed nodes remain on this page — genuinely capped.
              truncated = true;
              break;
            }
            todos.push(mapTodo(node));
          }
          if (truncated) break;
          const morePages = !!conn?.pageInfo?.hasNextPage;
          const nextCursor = conn?.pageInfo?.endCursor ?? null;
          if (todos.length >= args.maxTodos) {
            // Consumed the page and hit the cap exactly. Only truncated if
            // GitLab says more pages remain — not when this was the last page.
            truncated = morePages;
            break;
          }
          // Advance. Stop when there are no more pages, no cursor came back, or
          // the cursor didn't move (defensive against a spinning/empty page —
          // the cap can't bound a loop whose nodes never accumulate).
          hasNext = morePages && !!nextCursor && nextCursor !== after;
          after = nextCursor;
        }
        const handle = await ctx.writeResource(
          "todoList",
          `todos-${username || "user"}`,
          {
            todos,
            count: todos.length,
            truncated,
            fetchedAt: new Date().toISOString(),
            durationMs: Date.now() - startMs,
            collectedBy: EXTENSION_NAME,
          },
        );
        ctx.logger.info("Fetched {count} todos for {user}{trunc}", {
          count: todos.length,
          user: username,
          trunc: truncated ? ` (capped at ${args.maxTodos})` : "",
        });
        return { dataHandles: [handle] };
      },
    },

    mark_todos_done: {
      description:
        "Mark MANY todos done in one call — one sequential GraphQL request per " +
        "todo (not parallel). Bulk companion to mark_todo_done. Accepts todo " +
        "gids or numeric ids; per-todo failures are recorded and never abort " +
        "the batch. A timeout stops the batch; the rest are recorded as not " +
        "attempted. Writes a bulkTodoResult resource.",
      arguments: z.object({
        todoIds: z.array(z.string().min(1)).min(1).describe(
          "Todo ids (gid://gitlab/Todo/NNN or numeric)",
        ),
      }),
      execute: async (args: { todoIds: string[] }, ctx: ModelContext) => {
        const startMs = Date.now();
        const { host, token } = ctx.globalArgs;
        const results: z.infer<typeof BulkTodoResultSchema>["results"] = [];
        const failed: z.infer<typeof BulkTodoResultSchema>["failed"] = [];
        for (const [index, raw] of args.todoIds.entries()) {
          const id = /^\d+$/.test(raw) ? `gid://gitlab/Todo/${raw}` : raw;
          try {
            const data = await graphqlRequest(
              host,
              token,
              MARK_TODO_DONE_MUTATION,
              { id },
            );
            const payload = data.todoMarkDone;
            // GitLab returns a null payload on permission-denied / not-found as
            // a routine path — guard before reading .errors.
            if (!payload) {
              throw new Error(
                "todoMarkDone returned null (permission denied or todo not found)",
              );
            }
            if (payload.errors?.length) {
              throw new Error(payload.errors.join("; "));
            }
            // A null todo with empty errors is unconfirmable — don't fabricate
            // a "done" success (mirrors the loud-failure pattern of the sibling
            // assignee/reviewer removals, which never trust "no error" alone).
            if (!payload.todo) {
              throw new Error(
                "todoMarkDone returned no todo — completion unconfirmed",
              );
            }
            results.push({ id, state: payload.todo.state ?? "done" });
          } catch (e) {
            failed.push({
              id,
              error: e instanceof Error ? e.message : String(e),
            });
            if (e instanceof GitLabTimeoutError) {
              // GitLab stopped answering: stop here rather than spend a full
              // deadline on every remaining item while holding the lock.
              for (const rest of args.todoIds.slice(index + 1)) {
                failed.push({
                  id: /^\d+$/.test(rest) ? `gid://gitlab/Todo/${rest}` : rest,
                  error: "not attempted: an earlier request timed out",
                });
              }
              break;
            }
          }
        }
        const handle = await ctx.writeResource(
          "bulkTodoResult",
          "todos-marked-done",
          {
            results,
            failed,
            count: args.todoIds.length,
            fetchedAt: new Date().toISOString(),
            durationMs: Date.now() - startMs,
            collectedBy: EXTENSION_NAME,
          },
        );
        ctx.logger.info("Marked {ok}/{total} todos done ({failed} failed)", {
          ok: results.length,
          total: args.todoIds.length,
          failed: failed.length,
        });
        return { dataHandles: [handle] };
      },
    },

    create_merge_request: {
      description: "Create a new merge request",
      arguments: z.object({
        project: z.string().min(1),
        title: z.string().min(1),
        sourceBranch: z.string().min(1),
        targetBranch: z.string().default("main"),
        description: z.string().default(""),
      }),
      execute: async (
        args: {
          project: string;
          title: string;
          sourceBranch: string;
          targetBranch: string;
          description: string;
        },
        ctx: ModelContext,
      ) => {
        const startMs = Date.now();
        const { host, token } = ctx.globalArgs;
        const data = await graphqlRequest(host, token, CREATE_MR_MUTATION, {
          projectPath: args.project,
          title: args.title,
          sourceBranch: args.sourceBranch,
          targetBranch: args.targetBranch,
          description: args.description || undefined,
        });
        const result = data.mergeRequestCreate;
        if (result.errors?.length) {
          throw new Error(
            `mergeRequestCreate failed: ${result.errors.join("; ")}`,
          );
        }
        if (!result.mergeRequest) {
          throw new Error(
            `mergeRequestCreate returned no MR (project: ${args.project})`,
          );
        }
        const mr = gqlMapMR(result.mergeRequest);
        const handle = await ctx.writeResource(
          "mergeRequests",
          `${sanitizeName(args.project)}-created-${mr.iid}`,
          {
            project: args.project,
            mergeRequests: [mr],
            count: 1,
            truncated: false,
            state: "opened",
            fetchedAt: new Date().toISOString(),
            durationMs: Date.now() - startMs,
            collectedBy: EXTENSION_NAME,
          },
        );
        ctx.logger.info("Created MR !{iid} in {project}", {
          iid: mr.iid,
          project: args.project,
        });
        return { dataHandles: [handle] };
      },
    },

    get_merge_request: {
      description:
        "Report an MR's mergeability: detailed_merge_status plus a plain-English summary of why it can or cannot merge.",
      arguments: z.object({
        project: z.string().min(1),
        iid: z.number().int().positive(),
      }),
      execute: async (
        args: { project: string; iid: number },
        ctx: ModelContext,
      ) => {
        const startMs = Date.now();
        const { host, token } = ctx.globalArgs;
        const data = await graphqlRequest(host, token, MR_STATUS_QUERY, {
          fullPath: args.project,
          iid: String(args.iid),
        });
        const mr = data.project?.mergeRequest;
        if (!mr) {
          throw new Error(
            `get_merge_request: MR !${args.iid} not found in ${args.project}`,
          );
        }
        const dms: string | null = mr.detailedMergeStatus ?? null;
        const mergeable = mr.mergeable ?? (dms === "MERGEABLE");
        // headPipeline.id is a gid (gid://gitlab/Ci::Pipeline/123) — extract the number.
        const headPipelineId = mr.headPipeline?.id
          ? (parseInt(String(mr.headPipeline.id).split("/").pop() ?? "", 10) ||
            null)
          : null;
        const blockers: string[] = [];
        if (!mergeable) {
          const key = dms ?? "";
          blockers.push(
            MERGE_STATUS_EXPLANATION[key] ??
              (key ? key.toLowerCase().replace(/_/g, " ") : "not mergeable"),
          );
        }
        const summary = mergeable
          ? `!${args.iid} is mergeable.`
          : `!${args.iid} cannot merge: ${blockers.join("; ")}${
            dms ? ` (${dms.toLowerCase()})` : ""
          }.`;
        const handle = await ctx.writeResource(
          "mergeStatus",
          `${sanitizeName(args.project)}-mr-${args.iid}`,
          {
            project: args.project,
            iid: args.iid,
            title: mr.title ?? "",
            state: mr.state ?? "",
            draft: mr.draft ?? false,
            sourceBranch: mr.sourceBranch ?? null,
            targetBranch: mr.targetBranch ?? null,
            webUrl: mr.webUrl ?? null,
            mergeable,
            detailedMergeStatus: dms,
            conflicts: mr.conflicts ?? null,
            headPipelineStatus: mr.headPipeline?.status ?? null,
            headPipelineId,
            blockers,
            summary,
            fetchedAt: new Date().toISOString(),
            durationMs: Date.now() - startMs,
            collectedBy: EXTENSION_NAME,
          },
        );
        ctx.logger.info(summary, { project: args.project, iid: args.iid });
        return { dataHandles: [handle] };
      },
    },

    rebase_merge_request: {
      description:
        "Trigger a rebase of an MR's source branch onto its target (async), polling until it finishes or errors.",
      arguments: z.object({
        project: z.string().min(1),
        iid: z.number().int().positive(),
        skipCi: z.boolean().default(false),
      }),
      execute: async (
        args: { project: string; iid: number; skipCi: boolean },
        ctx: ModelContext,
      ) => {
        const startMs = Date.now();
        const { host, token } = ctx.globalArgs;
        const client = new GitLabClient(host, token);
        // Trigger the async rebase (202 { rebase_in_progress: true }).
        await client.put(
          args.project,
          `/merge_requests/${args.iid}/rebase${
            args.skipCi ? "?skip_ci=true" : ""
          }`,
          {},
        );
        // Poll for completion. The rebase is asynchronous, so we wait BEFORE
        // each check (including the first) to give the job time to register —
        // otherwise a first read could see a stale `rebase_in_progress: false`
        // (or a leftover `merge_error`) and report a false result. Bounded so we
        // never hang; if it never finishes we report "in_progress".
        let status: "rebased" | "error" | "in_progress" = "in_progress";
        let mergeError: string | null = null;
        const pollMs = rebasePollMs();
        for (let i = 0; i < REBASE_MAX_POLLS; i++) {
          await new Promise((resolve) => setTimeout(resolve, pollMs));
          const { data } = await client.getProjectList(
            args.project,
            `/merge_requests/${args.iid}`,
            { include_rebase_in_progress: "true" },
          );
          if (!data.rebase_in_progress) {
            mergeError = data.merge_error ?? null;
            status = mergeError ? "error" : "rebased";
            break;
          }
        }
        const handle = await ctx.writeResource(
          "rebaseResult",
          `${sanitizeName(args.project)}-mr-${args.iid}`,
          {
            project: args.project,
            iid: args.iid,
            status,
            mergeError,
            fetchedAt: new Date().toISOString(),
            durationMs: Date.now() - startMs,
            collectedBy: EXTENSION_NAME,
          },
        );
        ctx.logger.info(
          status === "rebased"
            ? "Rebased MR !{iid}"
            : status === "error"
            ? "Rebase of MR !{iid} failed: {error}"
            : "Rebase of MR !{iid} still running",
          { iid: args.iid, error: mergeError ?? "" },
        );
        return { dataHandles: [handle] };
      },
    },

    get_pipeline_jobs: {
      description:
        "List a pipeline's jobs with failure_reason (script_failure = real; runner_system_failure / stuck_or_timeout_failure / job_execution_timeout / api_failure = transient). Defaults to failed jobs only.",
      arguments: z.object({
        project: z.string().min(1),
        pipelineId: z.number().int().positive(),
        scope: z.enum(["failed", "success", "running", "all"]).default(
          "failed",
        ),
      }),
      execute: async (
        args: { project: string; pipelineId: number; scope: string },
        ctx: ModelContext,
      ) => {
        const startMs = Date.now();
        const client = new GitLabClient(
          ctx.globalArgs.host,
          ctx.globalArgs.token,
        );
        const params: Record<string, string> = { per_page: "100" };
        if (args.scope !== "all") params.scope = args.scope;
        const { data, truncated } = await client.getProjectList(
          args.project,
          `/pipelines/${args.pipelineId}/jobs`,
          params,
        );
        const raw = Array.isArray(data) ? data : [];
        // Filter client-side too, so the result is correct regardless of how
        // the server interprets the scope query param.
        const filtered = args.scope === "all"
          ? raw
          : raw.filter((j: any) => j.status === args.scope);
        const jobs = filtered.map((j: any) => ({
          id: j.id,
          name: j.name ?? "",
          stage: j.stage ?? "",
          status: j.status ?? "",
          failureReason: j.failure_reason ?? null,
          allowFailure: j.allow_failure ?? false,
          webUrl: j.web_url ?? null,
        }));
        const handle = await ctx.writeResource(
          "pipelineJobs",
          `${sanitizeName(args.project)}-pipeline-${args.pipelineId}`,
          {
            project: args.project,
            pipelineId: args.pipelineId,
            scope: args.scope,
            jobs,
            count: jobs.length,
            truncated,
            fetchedAt: new Date().toISOString(),
            durationMs: Date.now() - startMs,
            collectedBy: EXTENSION_NAME,
          },
        );
        ctx.logger.info("Pipeline {pid}: {count} {scope} job(s)", {
          pid: args.pipelineId,
          count: jobs.length,
          scope: args.scope,
        });
        return { dataHandles: [handle] };
      },
    },

    get_job_log: {
      description:
        "Fetch the tail of a CI job's trace/log (last N lines) to diagnose a failure.",
      arguments: z.object({
        project: z.string().min(1),
        jobId: z.number().int().positive(),
        tailLines: z.number().int().positive().max(MAX_TAIL_LINES).default(200),
      }),
      execute: async (
        args: { project: string; jobId: number; tailLines: number },
        ctx: ModelContext,
      ) => {
        const startMs = Date.now();
        const client = new GitLabClient(
          ctx.globalArgs.host,
          ctx.globalArgs.token,
        );
        const full = await client.getProjectText(
          args.project,
          `/jobs/${args.jobId}/trace`,
          JOB_TRACE_TIMEOUT_MS,
        );
        // Drop a single trailing newline so it doesn't count as a blank last
        // "line" (traces normally end with \n).
        const lines = full.replace(/\n$/, "").split("\n");
        const total = lines.length;
        const tail = lines.slice(Math.max(0, total - args.tailLines));
        const handle = await ctx.writeResource(
          "jobLog",
          `${sanitizeName(args.project)}-job-${args.jobId}`,
          {
            project: args.project,
            jobId: args.jobId,
            totalLines: total,
            returnedLines: tail.length,
            truncated: total > tail.length,
            log: redactSecrets(tail.join("\n")),
            fetchedAt: new Date().toISOString(),
            durationMs: Date.now() - startMs,
            collectedBy: EXTENSION_NAME,
          },
        );
        ctx.logger.info("Fetched job {jobId} log tail ({n}/{total} lines)", {
          jobId: args.jobId,
          n: tail.length,
          total,
        });
        return { dataHandles: [handle] };
      },
    },

    retry_job: {
      description:
        "Retry a CI job (e.g. after a transient failure). Returns the new job's id and status.",
      arguments: z.object({
        project: z.string().min(1),
        jobId: z.number().int().positive(),
      }),
      execute: async (
        args: { project: string; jobId: number },
        ctx: ModelContext,
      ) => {
        const startMs = Date.now();
        const client = new GitLabClient(
          ctx.globalArgs.host,
          ctx.globalArgs.token,
        );
        const raw = await client.post(
          args.project,
          `/jobs/${args.jobId}/retry`,
        );
        const handle = await ctx.writeResource(
          "retryResult",
          `${sanitizeName(args.project)}-job-${args.jobId}`,
          {
            project: args.project,
            kind: "job",
            id: args.jobId,
            newJobId: raw.id ?? null,
            status: raw.status ?? "",
            fetchedAt: new Date().toISOString(),
            durationMs: Date.now() - startMs,
            collectedBy: EXTENSION_NAME,
          },
        );
        ctx.logger.info("Retried job {jobId} → new job {newId} ({status})", {
          jobId: args.jobId,
          newId: raw.id ?? "?",
          status: raw.status ?? "?",
        });
        return { dataHandles: [handle] };
      },
    },

    retry_pipeline: {
      description:
        "Retry the failed jobs in a pipeline and in every downstream " +
        "(child/multi-project) pipeline reachable through its bridge jobs. " +
        "Fails when no pipeline in the chain has a failed job to retry, or " +
        "when any retry fails (the retryResult still records what was re-run).",
      arguments: z.object({
        project: z.string().min(1),
        pipelineId: z.number().int().positive(),
      }),
      execute: async (
        args: { project: string; pipelineId: number },
        ctx: ModelContext,
      ) => {
        const startMs = Date.now();
        const client = new GitLabClient(
          ctx.globalArgs.host,
          ctx.globalArgs.token,
        );
        let truncated = false;
        const problems: string[] = [];
        const failedJobs = async (
          project: string,
          pipelineId: number,
        ): Promise<any[]> => {
          const { data, truncated: more } = await client.getProjectList(
            project,
            `/pipelines/${pipelineId}/jobs`,
            { per_page: "100", scope: "failed" },
          );
          truncated ||= more;
          return (Array.isArray(data) ? data : [])
            .filter((j: any) => j.status === "failed");
        };
        const rootJobs = (await failedJobs(args.project, args.pipelineId))
          .filter((j: any) => j.allow_failure !== true);

        // The root retry also re-triggers a failed root bridge, so when a
        // failed bridge's old downstream pipeline still has failed jobs those
        // jobs may run twice; GitLab's behavior here is unverified.
        // Breadth-first walk of the bridge chain. Pipeline ids are unique
        // across the instance, so they alone dedupe the walk. The cap is
        // checked before every pipeline is admitted.
        const downstreamJobs: Array<{ project: string; jobId: number }> = [];
        const seen = new Set<number>([args.pipelineId]);
        let rootBridgeFailed = false;
        let queue = [{ project: args.project, pipelineId: args.pipelineId }];
        // Set once a request times out: GitLab has stopped answering, so
        // the walk and the retries stop rather than spend a full deadline on
        // every remaining request while holding the lock.
        let stalled = false;
        while (queue.length > 0 && !stalled) {
          const next: typeof queue = [];
          for (const current of queue) {
            if (stalled) break;
            let data: unknown;
            try {
              const res = await client.getProjectList(
                current.project,
                `/pipelines/${current.pipelineId}/bridges`,
                { per_page: "100" },
              );
              data = res.data;
              truncated ||= res.truncated;
            } catch (e) {
              // An unreadable downstream project must not block the retries
              // that are possible.
              if (current.pipelineId === args.pipelineId) throw e;
              problems.push(
                `pipeline ${current.pipelineId}: ${(e as Error).message}`,
              );
              if (e instanceof GitLabTimeoutError) stalled = true;
              continue;
            }
            for (const bridge of Array.isArray(data) ? data : []) {
              if (
                current.pipelineId === args.pipelineId &&
                (bridge as any).status === "failed" &&
                (bridge as any).allow_failure !== true
              ) {
                rootBridgeFailed = true;
              }
              const down = (bridge as any).downstream_pipeline;
              if (!down?.id || seen.has(down.id)) continue;
              if (seen.size > MAX_DOWNSTREAM_PIPELINES) {
                truncated = true;
                continue;
              }
              seen.add(down.id);
              const project = down.project_id != null
                ? String(down.project_id)
                : current.project;
              next.push({ project, pipelineId: down.id });
              try {
                for (const job of await failedJobs(project, down.id)) {
                  // Allowed-to-fail jobs are not failures the caller can act on.
                  if (job.allow_failure === true) continue;
                  downstreamJobs.push({ project, jobId: job.id });
                }
              } catch (e) {
                problems.push(`pipeline ${down.id}: ${(e as Error).message}`);
                if (e instanceof GitLabTimeoutError) {
                  stalled = true;
                  break;
                }
              }
            }
          }
          queue = next;
        }
        if (stalled) {
          problems.push(
            "stopped reading downstream pipelines and retried nothing: a " +
              "request timed out",
          );
        }
        const stalledReading = stalled;

        const retryRoot = !stalledReading &&
          (rootJobs.length > 0 || rootBridgeFailed);
        if (
          !retryRoot && downstreamJobs.length === 0 && problems.length === 0
        ) {
          throw new Error(
            `Pipeline ${args.pipelineId} and its downstream pipelines have ` +
              "no failed jobs to retry",
          );
        }

        let status = "";
        if (retryRoot) {
          try {
            const raw = await client.post(
              args.project,
              `/pipelines/${args.pipelineId}/retry`,
            );
            status = raw.status ?? "";
          } catch (e) {
            problems.push(
              `pipeline ${args.pipelineId}: ${(e as Error).message}`,
            );
            if (e instanceof GitLabTimeoutError) stalled = true;
          }
        }
        const retriedJobIds: number[] = [];
        for (const [index, { project, jobId }] of downstreamJobs.entries()) {
          if (stalled) {
            // An earlier read or retry timed out: record every job left
            // rather than send requests GitLab is not answering.
            for (const rest of downstreamJobs.slice(index)) {
              problems.push(
                `job ${rest.jobId}: not attempted: an earlier request timed out`,
              );
            }
            break;
          }
          try {
            const raw = await client.post(project, `/jobs/${jobId}/retry`);
            if (typeof raw.id === "number") retriedJobIds.push(raw.id);
          } catch (e) {
            problems.push(`job ${jobId}: ${(e as Error).message}`);
            if (e instanceof GitLabTimeoutError) stalled = true;
          }
        }
        const handle = await ctx.writeResource(
          "retryResult",
          `${sanitizeName(args.project)}-pipeline-${args.pipelineId}`,
          {
            project: args.project,
            kind: "pipeline",
            id: args.pipelineId,
            newJobId: null,
            status,
            retriedJobIds,
            failedRetries: problems,
            truncated,
            fetchedAt: new Date().toISOString(),
            durationMs: Date.now() - startMs,
            collectedBy: EXTENSION_NAME,
          },
        );
        ctx.logger.info(
          "Retried pipeline {pid} ({status}); {n} downstream job(s) re-run",
          { pid: args.pipelineId, status, n: retriedJobIds.length },
        );
        if (truncated) {
          ctx.logger.warn(
            "Pipeline {pid}: job/bridge lists or the {cap}-pipeline cap " +
              "truncated the walk; run retry_pipeline again to retry the rest",
            { pid: args.pipelineId, cap: MAX_DOWNSTREAM_PIPELINES },
          );
        }
        if (problems.length > 0) {
          throw new Error(
            `retry_pipeline ${args.pipelineId}: ${problems.length} retry ` +
              `step(s) failed (${retriedJobIds.length} downstream job(s) ` +
              `were re-run): ${problems.join("; ")}`,
          );
        }
        return { dataHandles: [handle] };
      },
    },

    cancel_pipeline: {
      description:
        "Cancel a running pipeline. Unlike retry_pipeline, this stops a " +
        "pipeline that is still in progress instead of re-running a finished one.",
      arguments: z.object({
        project: z.string().min(1),
        pipelineId: z.number().int().positive(),
      }),
      execute: async (
        args: { project: string; pipelineId: number },
        ctx: ModelContext,
      ) => {
        const startMs = Date.now();
        const client = new GitLabClient(
          ctx.globalArgs.host,
          ctx.globalArgs.token,
        );
        const raw = await client.post(
          args.project,
          `/pipelines/${args.pipelineId}/cancel`,
        );
        const handle = await ctx.writeResource(
          "pipelineCancel",
          `${sanitizeName(args.project)}-pipeline-${args.pipelineId}`,
          {
            project: args.project,
            pipelineId: args.pipelineId,
            status: raw.status ?? "",
            webUrl: raw.web_url ?? null,
            cancelledAt: new Date().toISOString(),
            durationMs: Date.now() - startMs,
            collectedBy: EXTENSION_NAME,
          },
        );
        ctx.logger.info("Cancelled pipeline {pid} in {project} ({status})", {
          pid: args.pipelineId,
          project: args.project,
          status: raw.status ?? "?",
        });
        return { dataHandles: [handle] };
      },
    },

    get_pipeline_by_iid: {
      description:
        "Resolve a pipeline's global id from its project-scoped iid via " +
        "GraphQL (REST has no endpoint for this lookup). get_pipeline_jobs " +
        "and retry_pipeline both need the global id; list_pipelines and the " +
        "web UI only show the iid.",
      arguments: z.object({
        project: z.string().min(1),
        iid: z.number().int().positive(),
      }),
      execute: async (
        args: { project: string; iid: number },
        ctx: ModelContext,
      ) => {
        const startMs = Date.now();
        const { host, token } = ctx.globalArgs;
        const data = await graphqlRequest(host, token, PIPELINE_BY_IID_QUERY, {
          fullPath: args.project,
          iid: String(args.iid),
        });
        const pipeline = data.project?.pipeline;
        if (!pipeline) {
          throw new Error(
            `Pipeline !${args.iid} not found in ${args.project}`,
          );
        }
        // GraphQL id is a gid (gid://gitlab/Ci::Pipeline/123) — extract the number.
        const id = parseInt(String(pipeline.id).split("/").pop() ?? "", 10);
        if (Number.isNaN(id)) {
          throw new Error(
            `Could not parse pipeline id from GraphQL response: ${pipeline.id}`,
          );
        }
        const handle = await ctx.writeResource(
          "pipelineByIid",
          `${sanitizeName(args.project)}-${args.iid}`,
          {
            project: args.project,
            iid: args.iid,
            id,
            status: (pipeline.status ?? "").toLowerCase(),
            // `Pipeline.webUrl` is not in every GitLab schema, so build it.
            webUrl: `https://${host}/${args.project}/-/pipelines/${id}`,
            fetchedAt: new Date().toISOString(),
            durationMs: Date.now() - startMs,
            collectedBy: EXTENSION_NAME,
          },
        );
        ctx.logger.info("Resolved pipeline !{iid} in {project} -> id {id}", {
          iid: args.iid,
          project: args.project,
          id,
        });
        return { dataHandles: [handle] };
      },
    },

    list_pipeline_bridges: {
      description:
        "List a pipeline's bridge (trigger) jobs, each fanning out to a " +
        "downstream (child) pipeline invisible to get_pipeline_jobs and " +
        "list_pipelines. Use this to find the real failing job behind a " +
        "dynamically generated child pipeline.",
      arguments: z.object({
        project: z.string().min(1),
        pipelineId: z.number().int().positive(),
      }),
      execute: async (
        args: { project: string; pipelineId: number },
        ctx: ModelContext,
      ) => {
        const startMs = Date.now();
        const client = new GitLabClient(
          ctx.globalArgs.host,
          ctx.globalArgs.token,
        );
        const { data, truncated } = await client.getProjectList(
          args.project,
          `/pipelines/${args.pipelineId}/bridges`,
          { per_page: "100" },
        );
        const raw = Array.isArray(data) ? data : [];
        const bridges = raw.map((b: any) => ({
          id: b.id,
          name: b.name ?? "",
          status: b.status ?? "",
          downstreamPipelineId: b.downstream_pipeline?.id ?? null,
          downstreamPipelineStatus: b.downstream_pipeline?.status ?? null,
          downstreamPipelineWebUrl: b.downstream_pipeline?.web_url ?? null,
        }));
        const handle = await ctx.writeResource(
          "pipelineBridges",
          `${sanitizeName(args.project)}-pipeline-${args.pipelineId}`,
          {
            project: args.project,
            pipelineId: args.pipelineId,
            bridges,
            count: bridges.length,
            truncated,
            fetchedAt: new Date().toISOString(),
            durationMs: Date.now() - startMs,
            collectedBy: EXTENSION_NAME,
          },
        );
        ctx.logger.info("Pipeline {pid}: {count} bridge job(s)", {
          pid: args.pipelineId,
          count: bridges.length,
        });
        return { dataHandles: [handle] };
      },
    },

    create_pipeline_schedule: {
      description:
        "Create a CI/CD pipeline schedule, optionally with variables " +
        "(a schedule is often only useful when it sets a variable a " +
        ".gitlab-ci.yml rule checks for).",
      arguments: z.object({
        project: z.string().min(1),
        description: z.string().min(1),
        cron: z.string().min(1),
        ref: z.string().default("master"),
        cronTimezone: z.string().default("UTC"),
        active: z.boolean().default(true),
        variables: z.array(z.object({
          key: z.string().min(1),
          value: z.string(),
        })).default([]),
      }),
      execute: async (
        args: {
          project: string;
          description: string;
          cron: string;
          ref: string;
          cronTimezone: string;
          active: boolean;
          variables: Array<{ key: string; value: string }>;
        },
        ctx: ModelContext,
      ) => {
        const startMs = Date.now();
        const client = new GitLabClient(
          ctx.globalArgs.host,
          ctx.globalArgs.token,
        );
        const raw = await client.post(args.project, "/pipeline_schedules", {
          description: args.description,
          ref: args.ref,
          cron: args.cron,
          cron_timezone: args.cronTimezone,
          active: args.active,
        });
        // Attempt every variable even if one fails, so a single bad key
        // doesn't leave the rest unset — and surface the schedule's id in
        // any failure so the caller isn't left with an orphaned schedule
        // they have no way to find (the earlier POST's response is the
        // only place that id exists until this method returns it).
        const failedVariables: string[] = [];
        for (const [index, variable] of args.variables.entries()) {
          try {
            await client.post(
              args.project,
              `/pipeline_schedules/${raw.id}/variables`,
              { key: variable.key, value: variable.value },
            );
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            ctx.logger.warn(
              "Failed to set variable {key} on schedule {id} in {project}: {msg}",
              { key: variable.key, id: raw.id, project: args.project, msg },
            );
            failedVariables.push(variable.key);
            if (err instanceof GitLabTimeoutError) {
              // GitLab stopped answering: the rest would each wait a full
              // deadline. They are reported as failed, with the schedule id.
              failedVariables.push(
                ...args.variables.slice(index + 1).map((v) => v.key),
              );
              break;
            }
          }
        }
        if (failedVariables.length > 0) {
          throw new Error(
            `Created pipeline schedule ${raw.id} in ${args.project}, but ` +
              `failed to set variable(s): ${failedVariables.join(", ")}. ` +
              `Re-run with only the failed variables, or delete schedule ${raw.id} and retry.`,
          );
        }
        const handle = await ctx.writeResource(
          "pipelineSchedule",
          `${sanitizeName(args.project)}-${raw.id}`,
          {
            id: raw.id,
            project: args.project,
            description: raw.description ?? args.description,
            ref: raw.ref ?? args.ref,
            cron: raw.cron ?? args.cron,
            cronTimezone: raw.cron_timezone ?? args.cronTimezone,
            active: raw.active ?? args.active,
            variables: args.variables,
            webUrl: raw.web_url ?? null,
            createdAt: raw.created_at ?? new Date().toISOString(),
            durationMs: Date.now() - startMs,
            collectedBy: EXTENSION_NAME,
          },
        );
        ctx.logger.info("Created pipeline schedule {id} in {project}", {
          id: raw.id,
          project: args.project,
        });
        return { dataHandles: [handle] };
      },
    },

    play_pipeline_schedule: {
      description:
        "Trigger a fresh pipeline run carrying a schedule's CI/CD variables " +
        "(retry_pipeline only re-runs a pipeline's own commit and jobs, not " +
        "a schedule's variables). GitLab returns 202 Accepted with no " +
        "pipeline id — pair with get_pipeline_by_iid to find the resulting pipeline.",
      arguments: z.object({
        project: z.string().min(1),
        scheduleId: z.number().int().positive(),
      }),
      execute: async (
        args: { project: string; scheduleId: number },
        ctx: ModelContext,
      ) => {
        const startMs = Date.now();
        const client = new GitLabClient(
          ctx.globalArgs.host,
          ctx.globalArgs.token,
        );
        const raw = await client.post(
          args.project,
          `/pipeline_schedules/${args.scheduleId}/play`,
        );
        const handle = await ctx.writeResource(
          "pipelineSchedulePlayResult",
          `${sanitizeName(args.project)}-${args.scheduleId}`,
          {
            project: args.project,
            scheduleId: args.scheduleId,
            message: raw.message ?? "",
            triggeredAt: new Date().toISOString(),
            durationMs: Date.now() - startMs,
            collectedBy: EXTENSION_NAME,
          },
        );
        ctx.logger.info("Played pipeline schedule {id} in {project}", {
          id: args.scheduleId,
          project: args.project,
        });
        return { dataHandles: [handle] };
      },
    },

    merge: {
      description:
        "Merge a merge request; with sha, only if the source branch head is still that commit. " +
        "GitLab may finish a merge in the background: the stored state is what it reported, so " +
        "check it is merged before relying on the merge.",
      arguments: z.object({
        project: z.string().min(1),
        iid: z.number().int().positive(),
        squash: z.boolean().default(false),
        sha: z
          .string()
          .regex(
            /^(?:[0-9a-fA-F]{40}|[0-9a-fA-F]{64})$/,
            "sha must be a full 40- or 64-character hex commit SHA",
          )
          .optional()
          .describe(
            "Expected source branch head. GitLab refuses the merge (409) when the branch has moved, so commits pushed after a review are never merged unreviewed.",
          ),
      }),
      execute: async (
        args: { project: string; iid: number; squash: boolean; sha?: string },
        ctx: ModelContext,
      ) => {
        const startMs = Date.now();
        const client = new GitLabClient(
          ctx.globalArgs.host,
          ctx.globalArgs.token,
        );
        const body: Record<string, unknown> = { squash: args.squash };
        // GitLab compares sha to the head as an exact string, and its SHAs
        // are lowercase.
        if (args.sha !== undefined) body.sha = args.sha.toLowerCase();
        const raw = await client.put(
          args.project,
          `/merge_requests/${args.iid}/merge`,
          body,
        );
        // GitLab can return 200 with an error message on merge conflicts
        if (raw.message) {
          throw new Error(
            `GitLab merge failed for !${args.iid}: ${raw.message}`,
          );
        }
        const mr = mapMR(raw);
        const handle = await ctx.writeResource(
          "mergeRequests",
          `${sanitizeName(args.project)}-merged-${args.iid}`,
          {
            project: args.project,
            mergeRequests: [mr],
            count: 1,
            truncated: false,
            state: mr.state,
            fetchedAt: new Date().toISOString(),
            durationMs: Date.now() - startMs,
            collectedBy: EXTENSION_NAME,
          },
        );
        if (mr.state === "merged") {
          ctx.logger.info("Merged MR !{iid} in {project}", {
            iid: args.iid,
            project: args.project,
          });
        } else {
          // GitLab may accept the merge and finish it in the background,
          // where it can still fail (for example on a push that lands in
          // between). The stored state says what GitLab reported.
          ctx.logger.warn(
            "Merge of !{iid} in {project} accepted but not complete (state: {state}); check the MR before relying on it",
            { iid: args.iid, project: args.project, state: mr.state },
          );
        }
        return { dataHandles: [handle] };
      },
    },

    update_merge_request: {
      description: "Update a merge request (title, description, labels, state)",
      arguments: z.object({
        project: z.string().min(1),
        iid: z.number().int().positive(),
        title: z.string().optional(),
        description: z.string().optional(),
        labels: z.array(z.string()).optional(),
        stateEvent: z.enum(["close", "reopen"]).optional(),
      }),
      execute: async (
        args: {
          project: string;
          iid: number;
          title?: string;
          description?: string;
          labels?: string[];
          stateEvent?: string;
        },
        ctx: ModelContext,
      ) => {
        const startMs = Date.now();
        const client = new GitLabClient(
          ctx.globalArgs.host,
          ctx.globalArgs.token,
        );
        const body: Record<string, unknown> = {};
        if (args.title !== undefined) body.title = args.title;
        if (args.description !== undefined) body.description = args.description;
        if (args.labels !== undefined) body.labels = args.labels.join(",");
        if (args.stateEvent !== undefined) body.state_event = args.stateEvent;
        const raw = await client.put(
          args.project,
          `/merge_requests/${args.iid}`,
          body,
        );
        const mr = mapMR(raw);
        const handle = await ctx.writeResource(
          "mergeRequests",
          `${sanitizeName(args.project)}-updated-${args.iid}`,
          {
            project: args.project,
            mergeRequests: [mr],
            count: 1,
            truncated: false,
            state: mr.state,
            fetchedAt: new Date().toISOString(),
            durationMs: Date.now() - startMs,
            collectedBy: EXTENSION_NAME,
          },
        );
        ctx.logger.info("Updated MR !{iid} in {project}", {
          iid: args.iid,
          project: args.project,
        });
        return { dataHandles: [handle] };
      },
    },

    add_mr_note: {
      description:
        "Add a comment to a merge request, or reply into an existing thread by passing discussionId (from list_mr_discussions). To @-mention a user, put the @handle in the body normally (e.g. \"@ADADY please review\"); on the CLI, a body that STARTS with @ must be escaped as \\@ because `--arg body=@...` otherwise reads the value as a file path (e.g. --arg 'body=\\@ADADY ...').",
      arguments: z.object({
        project: z.string().min(1),
        iid: z.number().int().positive(),
        body: z.string().min(1).describe(
          "Comment body (GitLab Flavored Markdown). @mentions notify the user. If the body starts with @, escape it as \\@ on the CLI so `--arg` does not treat it as a file path; a mid-body @ needs no escape.",
        ),
        discussionId: z
          .string()
          .optional()
          .describe("Reply into this discussion thread instead of top-level"),
      }),
      execute: async (
        args: {
          project: string;
          iid: number;
          body: string;
          discussionId?: string;
        },
        ctx: ModelContext,
      ) => {
        const startMs = Date.now();
        const { host, token } = ctx.globalArgs;
        // Resolve MR global ID
        const idData = await graphqlRequest(host, token, MR_ID_QUERY, {
          fullPath: args.project,
          iid: String(args.iid),
        });
        const mrGid = idData.project?.mergeRequest?.id;
        if (!mrGid) {
          throw new Error(`MR !${args.iid} not found in ${args.project}`);
        }
        // Reply into a thread when discussionId is given; else top-level note.
        const data = args.discussionId
          ? await graphqlRequest(host, token, REPLY_NOTE_MUTATION, {
            noteableId: mrGid,
            discussionId: args.discussionId,
            body: args.body,
          })
          : await graphqlRequest(host, token, CREATE_NOTE_MUTATION, {
            noteableId: mrGid,
            body: args.body,
          });
        const result = data.createNote;
        if (result.errors?.length) {
          throw new Error(`createNote failed: ${result.errors.join("; ")}`);
        }
        if (!result.note) {
          throw new Error(
            `createNote returned no note (project: ${args.project}, iid: ${args.iid})`,
          );
        }
        const note = gqlMapNote(result.note);
        const handle = await ctx.writeResource(
          "notes",
          `${sanitizeName(args.project)}-mr-${args.iid}-note-${note.id}`,
          {
            project: args.project,
            noteableType: "merge_request",
            noteableIid: args.iid,
            notes: [note],
            count: 1,
            truncated: false,
            fetchedAt: new Date().toISOString(),
            durationMs: Date.now() - startMs,
            collectedBy: EXTENSION_NAME,
          },
        );
        ctx.logger.info("Added note to MR !{iid} in {project}", {
          iid: args.iid,
          project: args.project,
        });
        return { dataHandles: [handle] };
      },
    },

    update_mr_note: {
      description: "Edit an existing comment on a merge request by note id.",
      arguments: z.object({
        project: z.string().min(1),
        iid: z.number().int().positive(),
        noteId: z.number().int().positive(),
        body: z.string().min(1),
      }),
      execute: async (
        args: { project: string; iid: number; noteId: number; body: string },
        ctx: ModelContext,
      ) => {
        const startMs = Date.now();
        const { host, token } = ctx.globalArgs;
        const data = await graphqlRequest(host, token, UPDATE_NOTE_MUTATION, {
          id: `gid://gitlab/Note/${args.noteId}`,
          body: args.body,
        });
        const result = data.updateNote;
        // GitLab returns a null payload (not a userland error) when the caller
        // can't edit the note — another user's note, a system note, a locked MR.
        if (!result) {
          throw new Error(
            `update_mr_note: note ${args.noteId} not found or permission denied`,
          );
        }
        if (result.errors?.length) {
          throw new Error(`updateNote failed: ${result.errors.join("; ")}`);
        }
        if (!result.note) {
          throw new Error(
            `updateNote returned no note (noteId: ${args.noteId}, project: ${args.project})`,
          );
        }
        const note = gqlMapNote(result.note);
        const handle = await ctx.writeResource(
          "notes",
          `${sanitizeName(args.project)}-mr-${args.iid}-note-${note.id}`,
          {
            project: args.project,
            noteableType: "merge_request",
            noteableIid: args.iid,
            notes: [note],
            count: 1,
            truncated: false,
            fetchedAt: new Date().toISOString(),
            durationMs: Date.now() - startMs,
            collectedBy: EXTENSION_NAME,
          },
        );
        ctx.logger.info("Updated note {noteId} on MR !{iid}", {
          noteId: args.noteId,
          iid: args.iid,
        });
        return { dataHandles: [handle] };
      },
    },

    delete_mr_note: {
      description: "Delete a comment on a merge request by note id.",
      arguments: z.object({
        project: z.string().min(1),
        iid: z.number().int().positive(),
        noteId: z.number().int().positive(),
      }),
      execute: async (
        args: { project: string; iid: number; noteId: number },
        ctx: ModelContext,
      ) => {
        const startMs = Date.now();
        const { host, token } = ctx.globalArgs;
        const data = await graphqlRequest(host, token, DESTROY_NOTE_MUTATION, {
          id: `gid://gitlab/Note/${args.noteId}`,
        });
        const result = data.destroyNote;
        // Null payload = permission denied / note not found (not a userland
        // error). A successful delete returns { note: null, errors: [] }.
        if (!result) {
          throw new Error(
            `delete_mr_note: note ${args.noteId} not found or permission denied`,
          );
        }
        if (result.errors?.length) {
          throw new Error(`destroyNote failed: ${result.errors.join("; ")}`);
        }
        const handle = await ctx.writeResource(
          "noteDeleted",
          `${sanitizeName(args.project)}-mr-${args.iid}-note-${args.noteId}`,
          {
            project: args.project,
            iid: args.iid,
            noteId: args.noteId,
            deleted: true,
            fetchedAt: new Date().toISOString(),
            durationMs: Date.now() - startMs,
            collectedBy: EXTENSION_NAME,
          },
        );
        ctx.logger.info("Deleted note {noteId} on MR !{iid}", {
          noteId: args.noteId,
          iid: args.iid,
        });
        return { dataHandles: [handle] };
      },
    },

    set_mr_assignees: {
      description:
        "Set (replace) an MR's assignees by username; pass an empty list to unassign. GitLab CE keeps one; EE/Premium support multiple.",
      arguments: z.object({
        project: z.string().min(1),
        iid: z.number().int().positive(),
        usernames: z.array(z.string()).default([]),
      }),
      execute: async (
        args: { project: string; iid: number; usernames: string[] },
        ctx: ModelContext,
      ) => {
        const startMs = Date.now();
        const { host, token } = ctx.globalArgs;
        const data = await graphqlRequest(host, token, SET_ASSIGNEES_MUTATION, {
          projectPath: args.project,
          iid: String(args.iid),
          usernames: args.usernames,
        });
        const result = data.mergeRequestSetAssignees;
        if (result.errors?.length) {
          throw new Error(
            `mergeRequestSetAssignees failed: ${result.errors.join("; ")}`,
          );
        }
        const assignees: string[] =
          (result.mergeRequest?.assignees?.nodes ?? []).map((n: any) =>
            n.username
          );
        // GitLab does NOT error on an unknown/unassignable username — it just
        // omits it. Fail loudly so an assign to a typo'd user isn't reported as
        // success (and, on CE, so dropping an extra assignee surfaces).
        if (args.usernames.length > 0) {
          // GitLab lowercases usernames in responses but accepts mixed case in
          // requests — compare case-insensitively so a valid assign isn't
          // reported as failed.
          const got = new Set(assignees.map((u) => u.toLowerCase()));
          const missing = args.usernames.filter((u) =>
            !got.has(u.toLowerCase())
          );
          if (missing.length) {
            throw new Error(
              `set_mr_assignees: GitLab did not assign ${
                missing.join(", ")
              } (unknown user, or GitLab CE's single-assignee limit)`,
            );
          }
        }
        const handle = await ctx.writeResource(
          "mrAssignees",
          `${sanitizeName(args.project)}-mr-${args.iid}`,
          {
            project: args.project,
            iid: args.iid,
            assignees,
            fetchedAt: new Date().toISOString(),
            durationMs: Date.now() - startMs,
            collectedBy: EXTENSION_NAME,
          },
        );
        ctx.logger.info(
          assignees.length
            ? "Set MR !{iid} assignees: {who}"
            : "Unassigned MR !{iid}",
          { iid: args.iid, who: assignees.join(", ") },
        );
        return { dataHandles: [handle] };
      },
    },

    unassign_from_mrs: {
      description:
        "Remove an assignee (default: the authenticated user) from multiple MRs " +
        "in a project, in one fan-out. Uses operationMode REMOVE, so other " +
        "assignees are preserved. Idempotent: removing a user who isn't assigned " +
        "is a no-op. Per-MR failures are recorded and never abort the batch." +
        " A timeout stops the batch; the rest are recorded as not attempted.",
      arguments: z.object({
        project: z.string().min(1),
        iids: z.array(z.number().int().positive()).min(1),
        username: z.string().optional(),
      }),
      execute: async (
        args: { project: string; iids: number[]; username?: string },
        ctx: ModelContext,
      ) => {
        const startMs = Date.now();
        const { host, token } = ctx.globalArgs;
        let resolved = args.username;
        if (!resolved) {
          const who = await graphqlRequest(host, token, CURRENT_USER_QUERY, {});
          resolved = who.currentUser?.username;
        }
        if (!resolved) {
          throw new Error(
            "unassign_from_mrs: could not resolve the authenticated user; pass `username` explicitly",
          );
        }
        const username: string = resolved;

        const results: z.infer<typeof UnassignResultSchema>["results"] = [];
        const failed: z.infer<typeof UnassignResultSchema>["failed"] = [];
        for (const [index, iid] of args.iids.entries()) {
          try {
            const data = await graphqlRequest(
              host,
              token,
              REMOVE_ASSIGNEES_MUTATION,
              {
                projectPath: args.project,
                iid: String(iid),
                usernames: [username],
              },
            );
            const result = data.mergeRequestSetAssignees;
            // GitLab returns a null payload on permission-denied / missing MR
            // as a routine path — guard before reading .errors.
            if (!result) {
              throw new Error(
                "mergeRequestSetAssignees returned null (permission denied or MR not found)",
              );
            }
            if (result.errors?.length) {
              throw new Error(result.errors.join("; "));
            }
            // A null mergeRequest with empty errors is unconfirmable — do not
            // read `assignees` off it and report a fabricated empty success.
            if (!result.mergeRequest) {
              throw new Error(
                "mergeRequestSetAssignees returned no mergeRequest — removal unconfirmed",
              );
            }
            const remainingAssignees: string[] =
              (result.mergeRequest.assignees?.nodes ?? []).map((
                n: any,
              ) => n.username);
            // "No error" is not "removed". If the user is still in the
            // resulting set, treat it as a failure so a queue-clearing caller
            // isn't told it succeeded (mirrors set_mr_assignees failing loudly).
            const stillAssigned = remainingAssignees
              .map((u) => u.toLowerCase())
              .includes(username.toLowerCase());
            if (stillAssigned) {
              throw new Error(
                "REMOVE reported success but the user is still assigned",
              );
            }
            results.push({ iid, remainingAssignees });
          } catch (e) {
            failed.push({
              iid,
              error: e instanceof Error ? e.message : String(e),
            });
            if (e instanceof GitLabTimeoutError) {
              // GitLab stopped answering: stop here rather than spend a full
              // deadline on every remaining item while holding the lock.
              for (const rest of args.iids.slice(index + 1)) {
                failed.push({
                  iid: rest,
                  error: "not attempted: an earlier request timed out",
                });
              }
              break;
            }
          }
        }

        const handle = await ctx.writeResource(
          "unassignResult",
          `${sanitizeName(args.project)}-unassign-${username}`,
          {
            project: args.project,
            username,
            results,
            failed,
            fetchedAt: new Date().toISOString(),
            durationMs: Date.now() - startMs,
            collectedBy: EXTENSION_NAME,
          },
        );
        ctx.logger.info(
          "Unassigned {user} from {ok}/{total} MRs in {project} ({failed} failed)",
          {
            user: username,
            ok: results.length,
            total: args.iids.length,
            project: args.project,
            failed: failed.length,
          },
        );
        return { dataHandles: [handle] };
      },
    },

    remove_mr_reviewers: {
      description:
        "Remove a reviewer (default: the authenticated user) from multiple MRs " +
        "in a project, in one fan-out. Uses operationMode REMOVE, so other " +
        "reviewers are preserved. Idempotent: removing a user who isn't a " +
        "reviewer is a no-op. Per-MR failures are recorded and never abort the batch." +
        " A timeout stops the batch; the rest are recorded as not attempted. " +
        "Useful to clear yourself off MRs you've already reviewed.",
      arguments: z.object({
        project: z.string().min(1),
        iids: z.array(z.number().int().positive()).min(1),
        username: z.string().optional(),
      }),
      execute: async (
        args: { project: string; iids: number[]; username?: string },
        ctx: ModelContext,
      ) => {
        const startMs = Date.now();
        const { host, token } = ctx.globalArgs;
        let resolved = args.username;
        if (!resolved) {
          const who = await graphqlRequest(host, token, CURRENT_USER_QUERY, {});
          resolved = who.currentUser?.username;
        }
        if (!resolved) {
          throw new Error(
            "remove_mr_reviewers: could not resolve the authenticated user; pass `username` explicitly",
          );
        }
        const username: string = resolved;

        const results: z.infer<typeof RemoveReviewerResultSchema>["results"] =
          [];
        const failed: z.infer<typeof RemoveReviewerResultSchema>["failed"] = [];
        for (const [index, iid] of args.iids.entries()) {
          try {
            const data = await graphqlRequest(
              host,
              token,
              REMOVE_REVIEWERS_MUTATION,
              {
                projectPath: args.project,
                iid: String(iid),
                usernames: [username],
              },
            );
            const result = data.mergeRequestSetReviewers;
            // GitLab returns a null payload on permission-denied / missing MR
            // as a routine path — guard before reading .errors.
            if (!result) {
              throw new Error(
                "mergeRequestSetReviewers returned null (permission denied or MR not found)",
              );
            }
            if (result.errors?.length) {
              throw new Error(result.errors.join("; "));
            }
            if (!result.mergeRequest) {
              throw new Error(
                "mergeRequestSetReviewers returned no mergeRequest — removal unconfirmed",
              );
            }
            const remainingReviewers: string[] =
              (result.mergeRequest.reviewers?.nodes ?? []).map((
                n: any,
              ) => n.username);
            // "No error" is not "removed": if the user is still a reviewer,
            // treat it as a failure rather than report a false success.
            const stillReviewer = remainingReviewers
              .map((u) => u.toLowerCase())
              .includes(username.toLowerCase());
            if (stillReviewer) {
              throw new Error(
                "REMOVE reported success but the user is still a reviewer",
              );
            }
            results.push({ iid, remainingReviewers });
          } catch (e) {
            failed.push({
              iid,
              error: e instanceof Error ? e.message : String(e),
            });
            if (e instanceof GitLabTimeoutError) {
              // GitLab stopped answering: stop here rather than spend a full
              // deadline on every remaining item while holding the lock.
              for (const rest of args.iids.slice(index + 1)) {
                failed.push({
                  iid: rest,
                  error: "not attempted: an earlier request timed out",
                });
              }
              break;
            }
          }
        }

        const handle = await ctx.writeResource(
          "reviewerRemovalResult",
          `${sanitizeName(args.project)}-reviewer-remove-${username}`,
          {
            project: args.project,
            username,
            results,
            failed,
            fetchedAt: new Date().toISOString(),
            durationMs: Date.now() - startMs,
            collectedBy: EXTENSION_NAME,
          },
        );
        ctx.logger.info(
          "Removed reviewer {user} from {ok}/{total} MRs in {project} ({failed} failed)",
          {
            user: username,
            ok: results.length,
            total: args.iids.length,
            project: args.project,
            failed: failed.length,
          },
        );
        return { dataHandles: [handle] };
      },
    },

    set_mr_reviewers: {
      description:
        "Set (replace) an MR's reviewers by username; pass an empty list to clear. " +
        "GitLab EE/Premium supports multiple reviewers.",
      arguments: z.object({
        project: z.string().min(1),
        iid: z.number().int().positive(),
        usernames: z.array(z.string()).default([]),
      }),
      execute: async (
        args: { project: string; iid: number; usernames: string[] },
        ctx: ModelContext,
      ) => {
        const startMs = Date.now();
        const { host, token } = ctx.globalArgs;
        const data = await graphqlRequest(host, token, SET_REVIEWERS_MUTATION, {
          projectPath: args.project,
          iid: String(args.iid),
          usernames: args.usernames,
        });
        const result = data.mergeRequestSetReviewers;
        if (result.errors?.length) {
          throw new Error(
            `mergeRequestSetReviewers failed: ${result.errors.join("; ")}`,
          );
        }
        const reviewers: string[] =
          (result.mergeRequest?.reviewers?.nodes ?? []).map((n: any) =>
            n.username
          );
        if (args.usernames.length > 0) {
          const got = new Set(reviewers.map((u) => u.toLowerCase()));
          const missing = args.usernames.filter((u) =>
            !got.has(u.toLowerCase())
          );
          if (missing.length) {
            throw new Error(
              `set_mr_reviewers: GitLab did not set ${
                missing.join(", ")
              } as reviewer(s) (unknown user or permission issue)`,
            );
          }
        }
        const handle = await ctx.writeResource(
          "mrReviewers",
          `${sanitizeName(args.project)}-mr-${args.iid}`,
          {
            project: args.project,
            iid: args.iid,
            reviewers,
            fetchedAt: new Date().toISOString(),
            durationMs: Date.now() - startMs,
            collectedBy: EXTENSION_NAME,
          },
        );
        ctx.logger.info(
          reviewers.length
            ? "Set MR !{iid} reviewers: {who}"
            : "Cleared MR !{iid} reviewers",
          {
            iid: args.iid,
            who: reviewers.join(", "),
            project: args.project,
          },
        );
        return { dataHandles: [handle] };
      },
    },

    list_mr_discussions: {
      description:
        "List resolvable discussion threads on an MR with per-thread resolution state and slim diff position (file/line). System-only threads are excluded. Filter for blockers with CEL: size(discussions.filter(d, d.resolvable && !d.resolved)).",
      arguments: z.object({
        project: z.string().min(1),
        iid: z.number().int().positive(),
        first: z.number().int().positive().max(100).default(50),
      }),
      execute: async (
        args: { project: string; iid: number; first?: number },
        ctx: ModelContext,
      ) => {
        const startMs = Date.now();
        const { host, token } = ctx.globalArgs;
        // `?? 50` is not redundant with the Zod default: the test harness (and
        // any caller that skips schema validation) does not apply defaults.
        const first = args.first ?? 50;
        const data = await graphqlRequest(host, token, MR_DISCUSSIONS_QUERY, {
          fullPath: args.project,
          iid: String(args.iid),
          first,
        });
        const conn = data.project?.mergeRequest?.discussions;
        if (!conn) {
          throw new Error(`MR !${args.iid} not found in ${args.project}`);
        }
        const parseNoteId = (gid: unknown): number =>
          parseInt(String(gid ?? "").split("/").pop() ?? "0", 10);
        const slim = (
          pos: any,
        ): { file: string | null; line: number | null } => ({
          file: pos?.filePath ?? null,
          line: pos?.newLine ?? pos?.oldLine ?? null,
        });
        const discussions: z.infer<typeof DiscussionSchema>[] = [];
        for (const d of conn.nodes ?? []) {
          // Drop system-only threads (label/assignee events, not human threads).
          const userNotes = (d.notes?.nodes ?? []).filter(
            (n: any) => !n.system,
          );
          if (userNotes.length === 0) continue;
          const root = userNotes[0];
          const rootPos = slim(root.position);
          discussions.push({
            id: d.id ?? "",
            resolvable: d.resolvable ?? false,
            resolved: d.resolved ?? false,
            resolvedBy: d.resolvedBy?.username ?? null,
            file: rootPos.file,
            line: rootPos.line,
            author: root.author?.username ?? null,
            createdAt: root.createdAt ?? "",
            notes: userNotes.map((n: any) => {
              const p = slim(n.position);
              return {
                id: parseNoteId(n.id),
                author: n.author?.username ?? null,
                body: n.body ?? "",
                createdAt: n.createdAt ?? "",
                file: p.file,
                line: p.line,
              };
            }),
          });
        }
        const handle = await ctx.writeResource(
          "discussions",
          `${sanitizeName(args.project)}-mr-${args.iid}`,
          {
            project: args.project,
            iid: args.iid,
            discussions,
            truncated: !!conn.pageInfo?.hasNextPage,
            fetchedAt: new Date().toISOString(),
            durationMs: Date.now() - startMs,
            collectedBy: EXTENSION_NAME,
          } as unknown as Record<string, unknown>,
        );
        ctx.logger.info(
          "Fetched {count} discussions for {project}!{iid} ({unresolved} unresolved)",
          {
            count: discussions.length,
            project: args.project,
            iid: args.iid,
            unresolved:
              discussions.filter((x) => x.resolvable && !x.resolved).length,
          },
        );
        return { dataHandles: [handle] };
      },
    },

    resolve_mr_discussion: {
      description:
        "Resolve (or unresolve) a merge request discussion thread by its discussionId (from list_mr_discussions). MUTATING.",
      arguments: z.object({
        project: z.string().min(1),
        iid: z.number().int().positive(),
        discussionId: z.string().min(1),
        resolved: z.boolean().default(true),
      }),
      execute: async (
        args: {
          project: string;
          iid: number;
          discussionId: string;
          resolved?: boolean;
        },
        ctx: ModelContext,
      ) => {
        const startMs = Date.now();
        const { host, token } = ctx.globalArgs;
        const resolve = args.resolved ?? true;
        const data = await graphqlRequest(
          host,
          token,
          RESOLVE_DISCUSSION_MUTATION,
          { id: args.discussionId, resolve },
        );
        const result = data.discussionToggleResolve;
        // GitLab returns null on permission-denied / missing discussion.
        if (!result) {
          throw new Error(
            "discussionToggleResolve returned null (permission denied or discussion not found)",
          );
        }
        if (result.errors?.length) {
          throw new Error(
            `discussionToggleResolve failed: ${result.errors.join("; ")}`,
          );
        }
        const disc = result.discussion;
        const handle = await ctx.writeResource(
          "discussionResolution",
          `${sanitizeName(args.project)}-mr-${args.iid}-disc-${
            sanitizeName(args.discussionId)
          }`,
          {
            project: args.project,
            iid: args.iid,
            discussionId: disc?.id ?? args.discussionId,
            resolved: disc?.resolved ?? resolve,
            resolvedBy: disc?.resolvedBy?.username ?? null,
            fetchedAt: new Date().toISOString(),
            durationMs: Date.now() - startMs,
            collectedBy: EXTENSION_NAME,
          } as unknown as Record<string, unknown>,
        );
        ctx.logger.info("{action} discussion on {project}!{iid}", {
          action: (disc?.resolved ?? resolve) ? "Resolved" : "Unresolved",
          project: args.project,
          iid: args.iid,
        });
        return { dataHandles: [handle] };
      },
    },

    list_labels: {
      description: "List labels for a project",
      arguments: z.object({ project: z.string().min(1) }),
      execute: async (args: { project: string }, ctx: ModelContext) => {
        const startMs = Date.now();
        const { host, token } = ctx.globalArgs;
        const data = await graphqlRequest(host, token, LABELS_QUERY, {
          fullPath: args.project,
          first: 100,
        });
        const conn = data.project?.labels;
        const labels = (conn?.nodes ?? []).map((n: any) => ({
          name: n.title ?? "",
          color: n.color ?? "",
          description: n.description ?? null,
        }));
        const truncated = conn?.pageInfo?.hasNextPage ?? false;
        const handle = await ctx.writeResource(
          "labels",
          sanitizeName(args.project),
          {
            project: args.project,
            labels,
            count: labels.length,
            truncated,
            fetchedAt: new Date().toISOString(),
            durationMs: Date.now() - startMs,
            collectedBy: EXTENSION_NAME,
          },
        );
        ctx.logger.info("Found {count} labels for {project}", {
          count: labels.length,
          project: args.project,
        });
        return { dataHandles: [handle] };
      },
    },

    create_label: {
      description: "Create a label in a project",
      arguments: z.object({
        project: z.string().min(1),
        name: z.string().min(1),
        color: z.string().default("#428BCA"),
        description: z.string().default(""),
      }),
      execute: async (
        args: {
          project: string;
          name: string;
          color: string;
          description: string;
        },
        ctx: ModelContext,
      ) => {
        const { host, token } = ctx.globalArgs;
        const data = await graphqlRequest(host, token, LABEL_CREATE_MUTATION, {
          projectPath: args.project,
          title: args.name,
          color: args.color,
          description: args.description || undefined,
        });
        const result = data.labelCreate;
        if (result.errors?.length) {
          throw new Error(`labelCreate failed: ${result.errors.join("; ")}`);
        }
        ctx.logger.info("Created label {name} in {project}", {
          name: args.name,
          project: args.project,
        });
        return { dataHandles: [] };
      },
    },

    list_members: {
      description: "List members of a project",
      arguments: z.object({ project: z.string().min(1) }),
      execute: async (args: { project: string }, ctx: ModelContext) => {
        const startMs = Date.now();
        const { host, token } = ctx.globalArgs;
        const data = await graphqlRequest(host, token, MEMBERS_QUERY, {
          fullPath: args.project,
          first: 100,
        });
        const conn = data.project?.projectMembers;
        const members = (conn?.nodes ?? []).map((n: any) => ({
          username: n.user?.username ?? "",
          name: n.user?.name ?? "",
          accessLevel: n.accessLevel?.integerValue ?? 0,
        }));
        const truncated = conn?.pageInfo?.hasNextPage ?? false;
        const handle = await ctx.writeResource(
          "members",
          sanitizeName(args.project),
          {
            project: args.project,
            members,
            count: members.length,
            truncated,
            fetchedAt: new Date().toISOString(),
            durationMs: Date.now() - startMs,
            collectedBy: EXTENSION_NAME,
          },
        );
        ctx.logger.info("Found {count} members for {project}", {
          count: members.length,
          project: args.project,
        });
        return { dataHandles: [handle] };
      },
    },

    list_branches: {
      description: "List branches for a project",
      arguments: z.object({ project: z.string().min(1) }),
      execute: async (args: { project: string }, ctx: ModelContext) => {
        const startMs = Date.now();
        // REST fallback: GitLab GraphQL does not expose repository branch listing
        const client = new GitLabClient(
          ctx.globalArgs.host,
          ctx.globalArgs.token,
        );
        const { data, truncated } = await client.getProjectList(
          args.project,
          "/repository/branches",
          { per_page: "50" },
        );
        const branches = (data as any[]).map((raw: any) => ({
          name: raw.name ?? "",
          protected: raw.protected ?? false,
          default: raw.default ?? false,
        }));
        const handle = await ctx.writeResource(
          "branches",
          sanitizeName(args.project),
          {
            project: args.project,
            branches,
            count: branches.length,
            truncated,
            fetchedAt: new Date().toISOString(),
            durationMs: Date.now() - startMs,
            collectedBy: EXTENSION_NAME,
          },
        );
        ctx.logger.info("Found {count} branches for {project}", {
          count: branches.length,
          project: args.project,
        });
        return { dataHandles: [handle] };
      },
    },

    create_branch: {
      description: "Create a new branch. list_branches is read-only, and " +
        "create_merge_request needs a source branch that already exists.",
      arguments: z.object({
        project: z.string().min(1),
        name: z.string().min(1),
        ref: z.string().default("main"),
      }),
      execute: async (
        args: { project: string; name: string; ref: string },
        ctx: ModelContext,
      ) => {
        const startMs = Date.now();
        const client = new GitLabClient(
          ctx.globalArgs.host,
          ctx.globalArgs.token,
        );
        const raw = await client.post(
          args.project,
          "/repository/branches",
          { branch: args.name, ref: args.ref },
        );
        const handle = await ctx.writeResource(
          "branchCreateResult",
          `${sanitizeName(args.project)}-${args.name}`,
          {
            project: args.project,
            name: raw.name ?? args.name,
            ref: args.ref,
            commitSha: raw.commit?.id ?? "",
            webUrl: raw.web_url ?? null,
            createdAt: new Date().toISOString(),
            durationMs: Date.now() - startMs,
            collectedBy: EXTENSION_NAME,
          },
        );
        ctx.logger.info("Created branch {name} in {project} from {ref}", {
          name: args.name,
          project: args.project,
          ref: args.ref,
        });
        return { dataHandles: [handle] };
      },
    },

    commit_file: {
      description:
        "Create or update a single file via a commit. Tries a create " +
        "action first and falls back to an update action if the file " +
        "already exists, so the caller does not need to know which applies.",
      arguments: z.object({
        project: z.string().min(1),
        branch: z.string().min(1),
        filePath: z.string().min(1),
        content: z.string(),
        commitMessage: z.string().min(1),
      }),
      execute: async (
        args: {
          project: string;
          branch: string;
          filePath: string;
          content: string;
          commitMessage: string;
        },
        ctx: ModelContext,
      ) => {
        const startMs = Date.now();
        const client = new GitLabClient(
          ctx.globalArgs.host,
          ctx.globalArgs.token,
        );
        const commitBody = (action: "create" | "update") => ({
          branch: args.branch,
          commit_message: args.commitMessage,
          actions: [{
            action,
            file_path: args.filePath,
            content: args.content,
          }],
        });
        let action: "create" | "update" = "create";
        let raw: any;
        try {
          raw = await client.post(
            args.project,
            "/repository/commits",
            commitBody("create"),
          );
        } catch (err) {
          // GitLab's commits API rejects a create action for a path that
          // already exists with "A file with this name already exists" —
          // that's the signal to retry as an update instead of surfacing
          // this candidate's failure as fatal.
          if (
            err instanceof Error &&
            /already exists/i.test(err.message)
          ) {
            action = "update";
            raw = await client.post(
              args.project,
              "/repository/commits",
              commitBody("update"),
            );
          } else {
            throw err;
          }
        }
        const handle = await ctx.writeResource(
          "commitFileResult",
          `${sanitizeName(args.project)}-${await shortHash(
            `${args.branch}\0${args.filePath}`,
          )}`,
          {
            project: args.project,
            branch: args.branch,
            filePath: args.filePath,
            action,
            commitId: raw.id ?? "",
            shortId: raw.short_id ?? "",
            message: raw.title ?? args.commitMessage,
            webUrl: raw.web_url ?? null,
            durationMs: Date.now() - startMs,
            collectedBy: EXTENSION_NAME,
          },
        );
        ctx.logger.info(
          "Committed {path} to {project}@{branch} ({action})",
          {
            path: args.filePath,
            project: args.project,
            branch: args.branch,
            action,
          },
        );
        return { dataHandles: [handle] };
      },
    },

    list_repository_tree: {
      description:
        "List entries (files and directories) directly under a repository " +
        "path at a ref. Follows GitLab's x-next-page header across pages " +
        `(capped at ${REPOSITORY_TREE_MAX_PAGES} pages) so a large directory ` +
        "is not silently cut off.",
      arguments: z.object({
        project: z.string().min(1),
        path: z.string().default(""),
        ref: z.string().default(""),
      }),
      execute: async (
        args: { project: string; path: string; ref: string },
        ctx: ModelContext,
      ) => {
        const startMs = Date.now();
        const client = new GitLabClient(
          ctx.globalArgs.host,
          ctx.globalArgs.token,
        );
        const entries: Array<
          { id: string; name: string; type: string; path: string; mode: string }
        > = [];
        let truncated = false;
        for (let page = 1; page <= REPOSITORY_TREE_MAX_PAGES; page++) {
          const params: Record<string, string> = {
            per_page: "100",
            page: String(page),
          };
          if (args.path) params.path = args.path;
          if (args.ref) params.ref = args.ref;
          const { data, truncated: hasMore } = await client.getProjectList(
            args.project,
            "/repository/tree",
            params,
          );
          const raw = Array.isArray(data) ? data : [];
          for (const e of raw) {
            entries.push({
              id: e.id ?? "",
              name: e.name ?? "",
              type: e.type ?? "blob",
              path: e.path ?? "",
              mode: e.mode ?? "",
            });
          }
          if (!hasMore) {
            truncated = false;
            break;
          }
          if (page === REPOSITORY_TREE_MAX_PAGES) {
            truncated = true;
          }
        }
        const handle = await ctx.writeResource(
          "repositoryTree",
          `${sanitizeName(args.project)}-${await shortHash(
            `${args.path}\0${args.ref}`,
          )}`,
          {
            project: args.project,
            path: args.path,
            ref: args.ref,
            entries,
            count: entries.length,
            truncated,
            fetchedAt: new Date().toISOString(),
            durationMs: Date.now() - startMs,
            collectedBy: EXTENSION_NAME,
          },
        );
        ctx.logger.info("Found {count} entries under {path} in {project}", {
          count: entries.length,
          path: args.path || "/",
          project: args.project,
        });
        return { dataHandles: [handle] };
      },
    },

    search: {
      description:
        "Search GitLab via the REST search API — instance-wide, within a " +
        "group, or within a project. Scope picks what is searched (blobs = " +
        "code). Instances without Advanced Search only support blobs, " +
        "commits, notes, and wiki_blobs in a project search, and an " +
        "administrator can disable individual scopes for instance and group " +
        "searches. Results are raw GitLab objects whose shape depends on " +
        "scope. Follows x-next-page until `limit` " +
        `(capped at ${SEARCH_MAX_PAGES} pages of 100).`,
      arguments: z.object({
        query: z.string().trim().min(2).describe(
          "Search term (GitLab requires at least 2 characters)",
        ),
        scope: SearchScopeSchema.default("blobs").describe(
          "What to search (blobs = code)",
        ),
        project: z.string().default("").describe(
          "Limit to a project path (e.g. group/repo); empty = not limited",
        ),
        group: z.string().default("").describe(
          "Limit to a group path; empty = not limited. Mutually exclusive with project",
        ),
        ref: z.string().default("").describe(
          "Branch or tag for blobs/commits/wiki_blobs; requires project",
        ),
        state: z.enum(["", "opened", "closed", "merged"]).default("")
          .describe(
            "State filter for issues/merge_requests scopes; empty = any state",
          ),
        limit: z.number().int().min(1).max(SEARCH_MAX_PAGES * 100).default(100)
          .describe("Maximum results to return"),
      }),
      execute: async (
        args: {
          query: string;
          scope: z.infer<typeof SearchScopeSchema>;
          project: string;
          group: string;
          ref: string;
          state: "" | "opened" | "closed" | "merged";
          limit: number;
        },
        ctx: ModelContext,
      ) => {
        if (args.project && args.group) {
          throw new Error("search: set project or group, not both");
        }
        if (args.ref && !args.project) {
          throw new Error("search: ref requires project");
        }
        if (
          args.state &&
          args.scope !== "issues" && args.scope !== "merge_requests"
        ) {
          throw new Error(
            `search: state only applies to issues and merge_requests, not ${args.scope}`,
          );
        }
        if (args.ref && !SEARCH_REF_SCOPES.includes(args.scope)) {
          throw new Error(
            `search: ref only applies to ${
              SEARCH_REF_SCOPES.join(", ")
            }, not ${args.scope}`,
          );
        }
        if (args.state === "merged" && args.scope !== "merge_requests") {
          throw new Error(
            "search: state=merged only applies to merge_requests",
          );
        }
        const startMs = Date.now();
        const client = new GitLabClient(
          ctx.globalArgs.host,
          ctx.globalArgs.token,
        );
        const path = args.project
          ? `/projects/${encodeURIComponent(args.project)}/search`
          : args.group
          ? `/groups/${encodeURIComponent(args.group)}/search`
          : "/search";
        const results: Array<Record<string, unknown>> = [];
        let hasMore = false;
        for (
          let page = 1;
          page <= SEARCH_MAX_PAGES && results.length < args.limit;
          page++
        ) {
          const params: Record<string, string> = {
            scope: args.scope,
            search: args.query,
            per_page: String(Math.min(100, args.limit)),
            page: String(page),
          };
          if (args.ref) params.ref = args.ref;
          if (args.state) params.state = args.state;
          const { data, truncated } = await client.getInstanceList(
            path,
            params,
          );
          if (!Array.isArray(data)) {
            throw new Error(
              `search: expected an array from GitLab ${path}, got ${typeof data}`,
            );
          }
          results.push(...data);
          hasMore = truncated;
          if (!hasMore) break;
        }
        const truncated = hasMore || results.length > args.limit;
        results.length = Math.min(results.length, args.limit);
        const handle = await ctx.writeResource(
          "searchResults",
          `search-${await shortHash(
            [
              args.scope,
              args.query,
              args.project,
              args.group,
              args.ref,
              args.state,
              String(args.limit),
            ].join("\0"),
          )}`,
          {
            query: args.query,
            scope: args.scope,
            project: args.project || null,
            group: args.group || null,
            state: args.state || null,
            results,
            count: results.length,
            truncated,
            fetchedAt: new Date().toISOString(),
            durationMs: Date.now() - startMs,
            collectedBy: EXTENSION_NAME,
          },
        );
        ctx.logger.info("Found {count} {scope} results for {query}", {
          count: results.length,
          scope: args.scope,
          query: args.query,
        });
        return { dataHandles: [handle] };
      },
    },

    update_project_visibility: {
      description: "Change a project's visibility level.",
      arguments: z.object({
        project: z.string().min(1),
        visibility: z.enum(["private", "internal", "public"]),
      }),
      execute: async (
        args: { project: string; visibility: string },
        ctx: ModelContext,
      ) => {
        const startMs = Date.now();
        const client = new GitLabClient(
          ctx.globalArgs.host,
          ctx.globalArgs.token,
        );
        const raw = await client.put(args.project, "", {
          visibility: args.visibility,
        });
        const handle = await ctx.writeResource(
          "projectVisibility",
          sanitizeName(args.project),
          {
            project: raw.path_with_namespace ?? args.project,
            visibility: raw.visibility ?? args.visibility,
            webUrl: raw.web_url ?? null,
            fetchedAt: new Date().toISOString(),
            durationMs: Date.now() - startMs,
            collectedBy: EXTENSION_NAME,
          },
        );
        ctx.logger.info("Set visibility of {project} to {visibility}", {
          project: args.project,
          visibility: args.visibility,
        });
        return { dataHandles: [handle] };
      },
    },

    check_mr_merge_endpoint: {
      description:
        "Send a non-mutating OPTIONS probe to an MR's merge endpoint and " +
        "report back the real Allow/Server/Via headers. A 405 on a " +
        "correctly formed merge request usually means something in front " +
        "of the API (a proxy, ingress, or WAF) rejected the verb rather " +
        "than GitLab itself; this never attempts a merge.",
      arguments: z.object({
        project: z.string().min(1),
        iid: z.number().int().positive(),
      }),
      execute: async (
        args: { project: string; iid: number },
        ctx: ModelContext,
      ) => {
        const startMs = Date.now();
        const client = new GitLabClient(
          ctx.globalArgs.host,
          ctx.globalArgs.token,
        );
        const path = `/merge_requests/${args.iid}/merge`;
        const result = await client.optionsRaw(args.project, path);
        const handle = await ctx.writeResource(
          "mrMergeEndpointCheck",
          `${sanitizeName(args.project)}-${args.iid}`,
          {
            project: args.project,
            iid: args.iid,
            url: `${client.baseProjectUrl(args.project)}${path}`,
            status: result.status,
            allowHeader: result.allowHeader,
            serverHeader: result.serverHeader,
            viaHeader: result.viaHeader,
            bodySnippet: result.bodySnippet,
            checkedAt: new Date().toISOString(),
            durationMs: Date.now() - startMs,
            collectedBy: EXTENSION_NAME,
          },
        );
        ctx.logger.info(
          "Probed merge endpoint for !{iid} in {project}: {status} (allow={allow})",
          {
            iid: args.iid,
            project: args.project,
            status: result.status,
            allow: result.allowHeader ?? "?",
          },
        );
        return { dataHandles: [handle] };
      },
    },

    list_my_merge_requests: {
      description:
        "List MRs and todos for the authenticated user via GraphQL (reviewer, assignee, author roles + pending todos)",
      arguments: z.object({
        role: z
          .enum(["reviewer", "assignee", "author", "all"])
          .default("all")
          .describe("Filter by role: reviewer, assignee, author, or all"),
        state: z
          .enum(["opened", "merged", "closed", "all"])
          .default("opened")
          .describe("MR state filter"),
        includeArchived: z
          .boolean()
          .default(false)
          .describe("Include MRs from archived projects"),
      }),
      execute: async (
        args: { role: string; state: string; includeArchived: boolean },
        ctx: ModelContext,
      ) => {
        const startMs = Date.now();
        const { host, token } = ctx.globalArgs;
        const variables: Record<string, unknown> = {
          mrState: args.state === "all" ? undefined : args.state,
          perPage: 20,
          includeArchived: args.includeArchived,
        };

        const data = await graphqlRequest(
          host,
          token,
          DASHBOARD_QUERY,
          variables,
        );
        const user = data.currentUser;
        if (!user) {
          throw new Error(
            "GitLab GraphQL: currentUser is null — verify the token has 'read_api' scope and is not expired",
          );
        }

        const showReviewing = args.role === "all" || args.role === "reviewer";
        const showAssigned = args.role === "all" || args.role === "assignee";
        const showAuthored = args.role === "all" || args.role === "author";

        const reviewing = showReviewing
          ? (user.reviewRequestedMergeRequests?.nodes ?? []).map((n: any) =>
            mapDashboardMR(n, user.username)
          )
          : [];
        const assigned = showAssigned
          ? (user.assignedMergeRequests?.nodes ?? []).map((n: any) =>
            mapDashboardMR(n, user.username)
          )
          : [];
        const authored = showAuthored
          ? (user.authoredMergeRequests?.nodes ?? []).map((n: any) =>
            mapDashboardMR(n, user.username)
          )
          : [];
        const todos = (user.todos?.nodes ?? []).map(mapTodo);

        const truncated = !!(
          (showReviewing &&
            user.reviewRequestedMergeRequests?.pageInfo?.hasNextPage) ||
          (showAssigned &&
            user.assignedMergeRequests?.pageInfo?.hasNextPage) ||
          (showAuthored &&
            user.authoredMergeRequests?.pageInfo?.hasNextPage) ||
          user.todos?.pageInfo?.hasNextPage
        );

        const totalCount = reviewing.length + assigned.length + authored.length;
        const handle = await ctx.writeResource("dashboard", user.username, {
          username: user.username,
          reviewing,
          assigned,
          authored,
          todos,
          totalCount,
          truncated,
          fetchedAt: new Date().toISOString(),
          durationMs: Date.now() - startMs,
          collectedBy: EXTENSION_NAME,
        });

        ctx.logger.info(
          "Found {total} MRs + {todos} todos for {user} (reviewing={r}, assigned={a}, authored={auth})",
          {
            total: totalCount,
            todos: todos.length,
            user: user.username,
            r: reviewing.length,
            a: assigned.length,
            auth: authored.length,
          },
        );
        return { dataHandles: [handle] };
      },
    },

    create_snippet: {
      description:
        "Create a snippet with one or more files. Omit project for a " +
        "personal/instance snippet (POST /snippets); provide it for a " +
        "project snippet (POST /projects/:id/snippets).",
      arguments: z.object({
        title: z.string().min(1),
        files: z.array(
          z.object({
            filePath: z.string().min(1),
            content: z.string(),
          }),
        ).min(1).describe(
          "Snippet files. Mapped to GitLab's files[] with file_path/content.",
        ),
        visibility: SnippetVisibilitySchema.default("private"),
        description: z.string().default(""),
        project: z.string().min(1).optional().describe(
          "Project path. Omit for a personal/instance snippet.",
        ),
      }),
      execute: async (
        args: {
          title: string;
          files: Array<{ filePath: string; content: string }>;
          visibility: "private" | "internal" | "public";
          description: string;
          project?: string;
        },
        ctx: ModelContext,
      ) => {
        const startMs = Date.now();
        const client = new GitLabClient(
          ctx.globalArgs.host,
          ctx.globalArgs.token,
        );
        const body = {
          title: args.title,
          description: args.description || undefined,
          visibility: args.visibility,
          files: args.files.map((f) => ({
            file_path: f.filePath,
            content: f.content,
          })),
        };
        const raw = args.project
          ? await client.post(args.project, "/snippets", body)
          : await client.postInstance("/snippets", body);
        const instanceName = args.project
          ? `${sanitizeName(args.project)}-snippet-${raw.id}`
          : `snippet-${raw.id}`;
        const handle = await ctx.writeResource("snippetDetail", instanceName, {
          id: raw.id,
          title: raw.title ?? args.title,
          visibility: raw.visibility ?? args.visibility,
          webUrl: raw.web_url ?? "",
          rawUrl: raw.raw_url ?? "",
          projectId: raw.project_id ?? null,
          fileCount: Array.isArray(raw.files)
            ? raw.files.length
            : args.files.length,
          createdAt: raw.created_at ?? new Date().toISOString(),
          fetchedAt: new Date().toISOString(),
          durationMs: Date.now() - startMs,
          collectedBy: EXTENSION_NAME,
        });
        ctx.logger.info("Created snippet {id} ({title})", {
          id: raw.id,
          title: raw.title ?? args.title,
        });
        return { dataHandles: [handle] };
      },
    },

    list_snippets: {
      description:
        "List the caller's personal snippets (GET /snippets), or a " +
        "project's snippets when project is given (GET " +
        "/projects/:id/snippets).",
      arguments: z.object({
        project: z.string().min(1).optional().describe(
          "When given, list this project's snippets instead of personal ones",
        ),
      }),
      execute: async (args: { project?: string }, ctx: ModelContext) => {
        const startMs = Date.now();
        const client = new GitLabClient(
          ctx.globalArgs.host,
          ctx.globalArgs.token,
        );
        const { data, truncated } = args.project
          ? await client.getProjectList(args.project, "/snippets", {
            per_page: "100",
          })
          : await client.getInstanceList("/snippets", { per_page: "100" });
        const rawList = Array.isArray(data) ? data : [];
        const snippets = rawList.map((raw: any) => ({
          id: raw.id,
          title: raw.title ?? "",
          visibility: raw.visibility ?? "private",
          webUrl: raw.web_url ?? "",
          fileCount: Array.isArray(raw.files)
            ? raw.files.length
            : (raw.file_name ? 1 : 0),
        }));
        const instanceName = args.project
          ? `${sanitizeName(args.project)}-snippets`
          : "personal-snippets";
        const handle = await ctx.writeResource("snippetList", instanceName, {
          snippets,
          truncated,
          fetchedAt: new Date().toISOString(),
          durationMs: Date.now() - startMs,
          collectedBy: EXTENSION_NAME,
        });
        ctx.logger.info("Found {count} snippets", { count: snippets.length });
        return { dataHandles: [handle] };
      },
    },

    get_snippet: {
      description:
        "Fetch metadata for a snippet (instance/personal, or project when " +
        "project is given). Set includeContent to also fetch raw file " +
        "content — the whole snippet's raw content by default, or a " +
        "specific file's when filePath is given — capped at " +
        `${MAX_FILE_BYTES / 1000}KB and redacted for common credential ` +
        "patterns, same as get_file. Binary content is rejected rather " +
        "than decoded as corrupted text.",
      arguments: z.object({
        id: z.number().int().positive(),
        project: z.string().min(1).optional().describe(
          "Project path, for a project snippet. Omit for an instance/personal snippet.",
        ),
        includeContent: z.boolean().default(false).describe(
          "Fetch raw file content in addition to metadata",
        ),
        filePath: z.string().min(1).optional().describe(
          "When given (implies includeContent), fetch this file's raw " +
            "content instead of the whole snippet's",
        ),
      }),
      execute: async (
        args: {
          id: number;
          project?: string;
          includeContent: boolean;
          filePath?: string;
        },
        ctx: ModelContext,
      ) => {
        if (
          (args.project !== undefined && hasDotSegment(args.project)) ||
          (args.filePath !== undefined && hasDotSegment(args.filePath))
        ) {
          throw new Error(
            "get_snippet: project and filePath must not contain . or .. path segments",
          );
        }
        const startMs = Date.now();
        const client = new GitLabClient(
          ctx.globalArgs.host,
          ctx.globalArgs.token,
        );
        const raw = args.project
          ? await client.get(args.project, `/snippets/${args.id}`)
          : await client.getInstance(`/snippets/${args.id}`);

        let content: string | undefined;
        let contentTruncated: boolean | undefined;
        const wantContent = args.includeContent || args.filePath !== undefined;
        if (wantContent) {
          const base = args.project
            ? `/projects/${
              encodeURIComponent(args.project)
            }/snippets/${args.id}`
            : `/snippets/${args.id}`;
          let rawPath = `${base}/raw`;
          if (args.filePath !== undefined) {
            // A filePath was explicitly requested — resolving to the
            // whole-snippet raw content on a miss (typo, renamed file, or a
            // files[] the API didn't return) would silently serve the
            // wrong file's content mislabeled as the requested one. Fail
            // loudly instead.
            const match = Array.isArray(raw.files)
              ? raw.files.find((f: any) =>
                f.path === args.filePath || f.file_path === args.filePath
              )
              : undefined;
            if (!match) {
              throw new Error(
                `get_snippet: file ${args.filePath} not found in snippet ${args.id} (available: ${
                  Array.isArray(raw.files)
                    ? raw.files.map((f: any) => f.path ?? f.file_path).join(
                      ", ",
                    )
                    : "none"
                })`,
              );
            }
            const filePath: string = match.path ?? match.file_path;
            rawPath = `${base}/files/${
              encodeURIComponent(snippetFileRef(match.raw_url, filePath))
            }/${encodeURIComponent(filePath)}/raw`;
          }
          const result = await client.getRawTextOrNull(
            rawPath,
            MAX_FILE_BYTES + 4,
          );
          if (result === null) {
            throw new Error(
              `get_snippet: raw content not found for snippet ${args.id} at ${rawPath}`,
            );
          }
          const redacted = redactSecrets(result.text);
          const encoded = new TextEncoder().encode(redacted);
          contentTruncated = result.truncated ||
            encoded.length > MAX_FILE_BYTES;
          content = encoded.length > MAX_FILE_BYTES
            ? decodeUtf8UpToBoundary(encoded, MAX_FILE_BYTES)
            : redacted;
        }

        const instanceName = args.project
          ? `${sanitizeName(args.project)}-snippet-${args.id}`
          : `snippet-${args.id}`;
        const handle = await ctx.writeResource("snippetDetail", instanceName, {
          id: raw.id,
          title: raw.title ?? "",
          visibility: raw.visibility ?? "private",
          webUrl: raw.web_url ?? "",
          rawUrl: raw.raw_url ?? "",
          projectId: raw.project_id ?? null,
          fileCount: Array.isArray(raw.files)
            ? raw.files.length
            : (raw.file_name ? 1 : 0),
          content,
          contentTruncated,
          createdAt: raw.created_at ?? "",
          fetchedAt: new Date().toISOString(),
          durationMs: Date.now() - startMs,
          collectedBy: EXTENSION_NAME,
        });
        ctx.logger.info("Fetched snippet {id}", { id: args.id });
        return { dataHandles: [handle] };
      },
    },

    update_snippet: {
      description:
        "Update an existing snippet's title, description, visibility, " +
        "and/or files. Only fields provided are changed.",
      arguments: z.object({
        id: z.number().int().positive(),
        project: z.string().min(1).optional().describe(
          "Project path, for a project snippet. Omit for an instance/personal snippet.",
        ),
        title: z.string().min(1).optional(),
        description: z.string().optional(),
        visibility: SnippetVisibilitySchema.optional(),
        files: z.array(
          z.object({
            action: z.enum(["create", "update", "delete", "move"]).default(
              "update",
            ).describe(
              "What to do with this file. GitLab requires an action on " +
                "every files[] entry. Defaults to update.",
            ),
            filePath: z.string().min(1),
            content: z.string().optional().describe(
              "File content. Required for create and update; ignored by " +
                "delete; optional for move (omit to keep the content).",
            ),
            previousPath: z.string().min(1).optional().describe(
              "Current path of the file. Required for move, where " +
                "filePath is the new path; rejected for other actions.",
            ),
          }).superRefine((f, c) => {
            if (
              (f.action === "create" || f.action === "update") &&
              f.content === undefined
            ) {
              c.addIssue({
                code: "custom",
                path: ["content"],
                message: `content is required for action "${f.action}"`,
              });
            }
            if (f.action !== "move" && f.previousPath !== undefined) {
              c.addIssue({
                code: "custom",
                path: ["previousPath"],
                message: 'previousPath is only valid with action "move"',
              });
            }
            if (f.action === "move" && f.previousPath === undefined) {
              c.addIssue({
                code: "custom",
                path: ["previousPath"],
                message: 'previousPath is required for action "move"',
              });
            }
          }),
        ).min(1).optional().describe(
          "File changes for the snippet. Mapped to GitLab's files[] with " +
            "action/file_path/content/previous_path.",
        ),
      }),
      execute: async (
        args: {
          id: number;
          project?: string;
          title?: string;
          description?: string;
          visibility?: "private" | "internal" | "public";
          files?: Array<{
            action?: "create" | "update" | "delete" | "move";
            filePath: string;
            content?: string;
            previousPath?: string;
          }>;
        },
        ctx: ModelContext,
      ) => {
        const startMs = Date.now();
        const client = new GitLabClient(
          ctx.globalArgs.host,
          ctx.globalArgs.token,
        );
        const body: Record<string, unknown> = {};
        if (args.title !== undefined) body.title = args.title;
        if (args.description !== undefined) body.description = args.description;
        if (args.visibility !== undefined) body.visibility = args.visibility;
        if (args.files !== undefined) {
          body.files = args.files.map((f) => {
            const action = f.action ?? "update";
            const entry: Record<string, unknown> = {
              action,
              file_path: f.filePath,
            };
            if (f.content !== undefined && action !== "delete") {
              entry.content = f.content;
            }
            if (f.previousPath !== undefined && action === "move") {
              entry.previous_path = f.previousPath;
            }
            return entry;
          });
        }
        if (Object.keys(body).length === 0) {
          throw new Error(
            "update_snippet: no fields to update — provide at least one of " +
              "title, description, visibility, or files",
          );
        }
        const raw = args.project
          ? await client.put(args.project, `/snippets/${args.id}`, body)
          : await client.putInstance(`/snippets/${args.id}`, body);
        const instanceName = args.project
          ? `${sanitizeName(args.project)}-snippet-${args.id}`
          : `snippet-${args.id}`;
        const handle = await ctx.writeResource("snippetDetail", instanceName, {
          id: raw.id ?? args.id,
          title: raw.title ?? args.title ?? "",
          visibility: raw.visibility ?? args.visibility ?? "private",
          webUrl: raw.web_url ?? "",
          rawUrl: raw.raw_url ?? "",
          projectId: raw.project_id ?? null,
          fileCount: Array.isArray(raw.files)
            ? raw.files.length
            : (raw.file_name ? 1 : 0),
          createdAt: raw.created_at ?? "",
          fetchedAt: new Date().toISOString(),
          durationMs: Date.now() - startMs,
          collectedBy: EXTENSION_NAME,
        });
        ctx.logger.info("Updated snippet {id}", { id: args.id });
        return { dataHandles: [handle] };
      },
    },

    delete_snippet: {
      description:
        "Delete a snippet by id (instance/personal, or project when " +
        "project is given). Throws a descriptive error on a non-2xx " +
        "response (e.g. 404 not found) rather than silently succeeding.",
      arguments: z.object({
        id: z.number().int().positive(),
        project: z.string().min(1).optional().describe(
          "Project path, for a project snippet. Omit for an instance/personal snippet.",
        ),
      }),
      execute: async (
        args: { id: number; project?: string },
        ctx: ModelContext,
      ) => {
        const startMs = Date.now();
        const client = new GitLabClient(
          ctx.globalArgs.host,
          ctx.globalArgs.token,
        );
        if (args.project) {
          await client.del(args.project, `/snippets/${args.id}`);
        } else {
          await client.deleteInstance(`/snippets/${args.id}`);
        }
        const instanceName = args.project
          ? `${sanitizeName(args.project)}-snippet-${args.id}`
          : `snippet-${args.id}`;
        const handle = await ctx.writeResource(
          "snippetDeleted",
          instanceName,
          {
            id: args.id,
            project: args.project ?? null,
            deleted: true,
            fetchedAt: new Date().toISOString(),
            durationMs: Date.now() - startMs,
            collectedBy: EXTENSION_NAME,
          },
        );
        ctx.logger.info("Deleted snippet {id}", { id: args.id });
        return { dataHandles: [handle] };
      },
    },
  },
};
