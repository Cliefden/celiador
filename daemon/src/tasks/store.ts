import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { normalizeUsage } from "../sessions/store";
import type { SessionUsage } from "../sessions/types";

/**
 * Agent tasks: units of work that end in a pull request (Phase 1 of the
 * agent-first plan). A task is created from a GitHub issue (label `celiador`,
 * or a collaborator's `@celiador` comment) or by hand from the phone, queued per
 * user, dispatched to the user's editor — which runs it in its own worktree on
 * its own branch — and tracked to an open pull request.
 *
 * File-backed like the session store: one JSON file per user plus one file of
 * repo links (which user a repo's issues belong to).
 */

export type TaskState = "queued" | "dispatched" | "running" | "pr-open" | "merged" | "failed" | "cancelled";

/** Tasks in these states hold one of the user's parallel slots. */
export const ACTIVE_STATES: ReadonlySet<TaskState> = new Set(["dispatched", "running"]);
/** Tasks in these states are finished; nothing moves them again except a new task. */
export const TERMINAL_STATES: ReadonlySet<TaskState> = new Set(["pr-open", "merged", "failed", "cancelled"]);

export interface TaskRepo {
  readonly owner: string;
  readonly name: string;
  /** Normalised https clone URL, the same form the editor's presence heartbeat uses. */
  readonly url: string;
}

export interface TaskIssue {
  readonly number: number;
  readonly title: string;
  readonly url: string;
}

/** What the linked session is blocked on, while it waits for the user. */
export interface TaskAwaiting {
  readonly kind: "permission" | "question";
  /** Pass to the session's approve/reject/answer endpoints. */
  readonly requestId: string;
  /** permission: the approval's title or command; question: the prompt. */
  readonly text: string;
  readonly preview?: string;
  readonly choices?: string[];
}

export type TaskChecks = "passing" | "failing" | "pending" | "none" | "unknown";

/** The task's pull request as last seen (editor report, refreshed from GitHub with the App). */
export interface TaskPullRequest {
  readonly number: number;
  readonly url: string;
  readonly additions?: number;
  readonly deletions?: number;
  readonly changedFiles?: number;
  readonly checks?: TaskChecks;
  /** GitHub's mergeable flag (false = conflicts); absent while GitHub computes it. */
  readonly mergeable?: boolean;
  /** When the daemon last refreshed it. */
  readonly updatedAt: string;
}

export interface Task {
  readonly id: string;
  readonly repo: TaskRepo;
  readonly issue?: TaskIssue;
  readonly title: string;
  /** What the agent is told, built once at creation. */
  readonly prompt: string;
  /** The branch (and worktree) the run works on. */
  readonly branch: string;
  readonly source: "issue-label" | "issue-comment" | "manual";
  state: TaskState;
  sessionId?: string;
  prUrl?: string;
  error?: string;
  readonly createdAt: string;
  updatedAt: string;
  /** Where it runs: "mac" = an editor took it at dispatch. */
  runner?: "mac" | "cloud";
  /** When it was last handed to a Mac; the dispatcher reclaims it if no `running` follows. */
  dispatchedAt?: string;
  /** How many times a Mac was handed it (tasks/dispatch.ts gives up after a few silent ones). */
  dispatches?: number;
  /** The editor's computer name, as it reported it. */
  machine?: string;
  /** First time the state became `running`. */
  startedAt?: string;
  /** When it reached pr-open / failed / merged / cancelled (cleared by a follow-up run). */
  finishedAt?: string;
  /** Latest one-line activity of the linked session; in memory only, never written to disk. */
  activity?: string;
  awaiting?: TaskAwaiting;
  pr?: TaskPullRequest;
  /** What the run has spent: the linked session's usage, copied here as it grows (survives the session's reaping). */
  usage?: SessionUsage;
  /** Daemon-internal: which issue comments the App already posted. Stripped from API output. */
  posted?: TaskPosted;
  /** Daemon-internal: the checks-failed auto-fix bookkeeping. Stripped from API output. */
  ci?: TaskCi;
}

/** One-time GitHub comments, so a re-sent report or a replayed event never posts twice. */
export interface TaskPosted {
  pickedUp?: boolean;
  prOpened?: boolean;
  plan?: boolean;
  failed?: boolean;
  /** The requestId of the approval / question last announced on the issue. */
  awaiting?: string;
  /** The head shas a "Checks failed" comment was posted for. */
  checksFailed?: string[];
  ciGaveUp?: boolean;
}

/** Checks-failed follow-ups: how many were sent, for which head shas, and one waiting for a runner. */
export interface TaskCi {
  attempts: number;
  shas: string[];
  /** A fix that couldn't be sent (no runner online); retried when one connects. */
  pending?: { sha: string; text: string };
}

/** Fields a task update may set; an explicit `undefined` removes the field. */
export type TaskPatch = Partial<
  Pick<Task, "state" | "sessionId" | "prUrl" | "error" | "runner" | "dispatchedAt" | "dispatches" | "machine" | "startedAt" | "finishedAt" | "activity" | "awaiting" | "pr" | "usage" | "posted" | "ci">
>;

/** A task as clients see it (internal bookkeeping removed). */
export function publicTask(task: Task): Omit<Task, "posted" | "ci"> {
  const { posted: _posted, ci: _ci, ...rest } = task;
  return rest;
}

/** `https://github.com/<owner>/<repo>/pull/<n>` → n. */
export function prNumberFromUrl(url: string | undefined): number | undefined {
  const m = url ? /\/pull\/(\d{1,9})(?:[/?#]|$)/.exec(url) : null;
  return m ? Number(m[1]) : undefined;
}

/** `https://github.com/<owner>/<repo>.git`, lower-cased for matching. */
export function repoKey(url: string): string {
  return url.trim().toLowerCase().replace(/\/+$/, "").replace(/\.git$/, "");
}

/** A git-safe branch name from an issue number and title. */
export function branchFor(title: string, issueNumber?: number, id?: string): string {
  const slug = title
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
    .replace(/-+$/, "");
  const prefix = issueNumber !== undefined ? String(issueNumber) : `celiador-${(id ?? randomUUID()).slice(0, 6)}`;
  return slug ? `${prefix}-${slug}` : prefix;
}

/**
 * How the agent is asked to structure its reply. The daemon reads both parts
 * back (tasks/prBody.ts): the plan becomes the issue's first comment, the
 * self-review becomes the pull request body.
 */
const REPLY_SHAPE =
  "Start your reply with a short plan, 3–6 lines under a \"Plan:\" heading, then do the work. " +
  "Commit, but don't push or open a pull request: Celiador does that when you finish. " +
  "End with a \"## Self-review\" section: what changed; what you're unsure about; what you did not run or verify, and why.";

/** The instruction the agent gets. Kept plain: the issue is the spec. */
export function promptFor(task: { repo: TaskRepo; issue?: TaskIssue; title: string }, body: string): string {
  const head = task.issue
    ? `Resolve GitHub issue #${task.issue.number} in ${task.repo.owner}/${task.repo.name}: "${task.issue.title}".`
    : `Task in ${task.repo.owner}/${task.repo.name}: ${task.title}`;
  const description = body.trim() ? `\n\n${task.issue ? "Issue description" : "Details"}:\n${body.trim().slice(0, 20_000)}` : "";
  const footer = task.issue
    ? `\n\nKeep the change focused on this issue. When the work is done, commit it with a message that references #${task.issue.number}.`
    : "\n\nKeep the change focused. When the work is done, commit it.";
  return `${head}${description}${footer}\n\n${REPLY_SHAPE}`;
}

function readJson<T>(file: string): T | null {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as T;
  } catch {
    return null;
  }
}

function writeJson(file: string, data: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data));
  fs.renameSync(tmp, file);
}

/** Cap on stored tasks per user; the oldest finished ones are dropped first. */
const MAX_TASKS = 500;

export class TaskStore {
  private tasks: Task[];

  constructor(private readonly file: string) {
    // Usage saved before the cache-token fields existed is brought up to the API shape.
    this.tasks = (readJson<Task[]>(file) ?? []).map((t) => {
      if (t.usage === undefined) return t;
      const { usage: raw, ...rest } = t;
      const usage = normalizeUsage(raw);
      return usage ? { ...rest, usage } : rest;
    });
  }

  list(): Task[] {
    return [...this.tasks].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  /** Queued tasks in the order they were created (dispatch order). */
  queued(): Task[] {
    return this.tasks.filter((t) => t.state === "queued");
  }

  get(id: string): Task | undefined {
    return this.tasks.find((t) => t.id === id);
  }

  /** The task whose editor run is relay session `sessionId`, if any. */
  forSession(sessionId: string): Task | undefined {
    return this.tasks.find((t) => t.sessionId === sessionId);
  }

  /** An unfinished task for the same repo + issue, if any (dedupe for webhooks). */
  openForIssue(repo: TaskRepo, issueNumber: number): Task | undefined {
    const key = repoKey(repo.url);
    return this.tasks.find((t) => repoKey(t.repo.url) === key && t.issue?.number === issueNumber && !TERMINAL_STATES.has(t.state));
  }

  create(input: { repo: TaskRepo; issue?: TaskIssue; title: string; body: string; source: Task["source"] }): Task {
    const id = randomUUID();
    const now = new Date().toISOString();
    const task: Task = {
      id,
      repo: input.repo,
      issue: input.issue,
      title: input.title.slice(0, 400),
      prompt: promptFor(input, input.body),
      branch: branchFor(input.title, input.issue?.number, id),
      source: input.source,
      state: "queued",
      createdAt: now,
      updatedAt: now,
    };
    this.tasks.push(task);
    if (this.tasks.length > MAX_TASKS) {
      const finished = this.tasks.filter((t) => TERMINAL_STATES.has(t.state)).sort((a, b) => a.updatedAt.localeCompare(b.updatedAt));
      const drop = new Set(finished.slice(0, this.tasks.length - MAX_TASKS).map((t) => t.id));
      this.tasks = this.tasks.filter((t) => !drop.has(t.id));
    }
    this.save();
    return task;
  }

  /**
   * Patch a task and persist it. A state change also keeps the timeline right:
   * `running` stamps startedAt (once) and clears finishedAt (a follow-up turn
   * after pr-open); reaching a terminal state stamps finishedAt and drops the
   * live fields (activity, awaiting).
   */
  update(id: string, patch: TaskPatch): Task | undefined {
    const task = this.get(id);
    if (!task) return undefined;
    const now = new Date().toISOString();
    const next: TaskPatch = { ...patch };
    if (patch.state === "running") {
      if (!task.startedAt && !("startedAt" in patch)) next.startedAt = now;
      next.finishedAt = undefined;
    } else if (patch.state && TERMINAL_STATES.has(patch.state)) {
      if ((task.state !== patch.state || !task.finishedAt) && !("finishedAt" in patch)) next.finishedAt = now;
      next.activity = undefined;
      next.awaiting = undefined;
    }
    for (const [key, value] of Object.entries(next)) {
      if (value === undefined) delete (task as unknown as Record<string, unknown>)[key];
      else (task as unknown as Record<string, unknown>)[key] = value;
    }
    task.updatedAt = now;
    this.save();
    return task;
  }

  /** The live activity line: memory only (it changes many times a second while a run streams). */
  setActivity(id: string, activity: string | undefined): Task | undefined {
    const task = this.get(id);
    if (!task) return undefined;
    if (activity) task.activity = activity;
    else delete task.activity;
    return task;
  }

  private save(): void {
    writeJson(this.file, this.tasks.map(({ activity: _activity, ...rest }) => rest));
  }
}

/**
 * Proof that a link's owner can write to the repo on GitHub, checked with their
 * own GitHub identity (github/access.ts). Only a link with a current proof lets
 * the Celiador GitHub App act on the repo for that user.
 */
export interface RepoLinkProof {
  /** The GitHub account that proved it (the user's connected identity). */
  readonly githubId: number;
  readonly login: string;
  /** GitHub's id for the repo when it was checked (survives renames; a different id = a different repo). */
  readonly repoId: number;
  /** The user's effective permission: what made it pass. */
  readonly permission: "admin" | "maintain" | "push";
  /** When GitHub last confirmed it (re-checked once it is older than the verify TTL). */
  readonly at: string;
}

export interface RepoLink {
  readonly userId: string;
  readonly url: string;
  /** Absent: a link without proof (made before #79, or by a user without GitHub connected). Never gets the App's token. */
  readonly verified?: RepoLinkProof;
}

/** Which user a repo's issues belong to. One owner per repo in v1. */
export class RepoLinks {
  private links: Record<string, RepoLink>;

  constructor(private readonly file: string) {
    this.links = readJson<Record<string, RepoLink>>(file) ?? {};
  }

  owner(url: string): string | undefined {
    return this.links[repoKey(url)]?.userId;
  }

  get(url: string): RepoLink | undefined {
    return this.links[repoKey(url)];
  }

  forUser(userId: string): string[] {
    return Object.values(this.links).filter((l) => l.userId === userId).map((l) => l.url);
  }

  /** The user's links with their proof state (for the clients' "your repos" list). */
  detailedForUser(userId: string): RepoLink[] {
    return Object.values(this.links).filter((l) => l.userId === userId);
  }

  /**
   * Link a repo to a user. Without `proof`: only when nobody else has it (and an
   * own link keeps its proof). With `proof`: also takes the repo over from
   * another user whose link has none — a proven writer beats a first-come claim —
   * but never from another user's proven link. "taken" when refused.
   */
  link(userId: string, url: string, proof?: RepoLinkProof): "linked" | "taken" {
    const key = repoKey(url);
    const existing = this.links[key];
    if (existing && existing.userId !== userId && (existing.verified || !proof)) return "taken";
    const keep = existing?.userId === userId ? existing.verified : undefined;
    this.links[key] = { userId, url: existing?.userId === userId ? existing.url : url, ...(proof ?? keep ? { verified: proof ?? keep } : {}) };
    writeJson(this.file, this.links);
    return "linked";
  }

  /** Record (or, with undefined, drop) the proof on a user's link. No-op when the link isn't theirs. */
  setProof(userId: string, url: string, proof: RepoLinkProof | undefined): void {
    const key = repoKey(url);
    const existing = this.links[key];
    if (!existing || existing.userId !== userId) return;
    const { verified: _old, ...rest } = existing;
    this.links[key] = proof ? { ...rest, verified: proof } : rest;
    writeJson(this.file, this.links);
  }

  unlink(userId: string, url: string): void {
    const key = repoKey(url);
    if (this.links[key]?.userId === userId) {
      delete this.links[key];
      writeJson(this.file, this.links);
    }
  }

  purgeUser(userId: string): void {
    for (const [key, link] of Object.entries(this.links)) {
      if (link.userId === userId) delete this.links[key];
    }
    writeJson(this.file, this.links);
  }
}

export class TaskStores {
  private readonly stores = new Map<string, TaskStore>();
  readonly links: RepoLinks;

  constructor(private readonly root: string) {
    this.links = new RepoLinks(path.join(root, "data", "tasks", "repo-links.json"));
  }

  for(userId: string): TaskStore {
    let store = this.stores.get(userId);
    if (!store) {
      store = new TaskStore(path.join(this.root, "data", "tasks", `${userId}.json`));
      this.stores.set(userId, store);
    }
    return store;
  }

  /** Account deletion: every task and repo link of the user. */
  purge(userId: string): void {
    this.stores.delete(userId);
    fs.rmSync(path.join(this.root, "data", "tasks", `${userId}.json`), { force: true });
    this.links.purgeUser(userId);
  }
}
