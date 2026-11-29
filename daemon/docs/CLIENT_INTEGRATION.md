# Client integration plan — macOS editor & iOS companion → daemon

How the two clients talk to the daemon (`https://celiador.ai/api/*`). Everything is
Bearer-authenticated with a Supabase JWT (see AUTH.md); the daemon holds the LLM
key and the DB connection — clients never hold either.

## The daemon API surface (all live in prod)

The exact request and response shapes, status codes and SSE event payloads are
in the OpenAPI spec, `packages/client/openapi.yaml` (generated TypeScript types
next to it). This table is the map; the spec is the contract. Changes to either
are additive only — released clients can't be updated in lockstep
(`packages/client/README.md`).

| Area | Endpoint | Who | Notes |
|---|---|---|---|
| Health/boot | `GET /api/health`, `GET /api/config`, `GET /api/limits` | any (no auth) | limits → the per-user limits in force + `prices` / `modelPrices` (see "Cost per run") | config → authMode + Supabase client cfg + `signIn {password, magicLink, github}` — hide the sign-in buttons whose flag is `false`; the field is absent on an older daemon or when GoTrue is unreachable (show them all) |
| Agent | `POST /api/agent/messages` | editor | Claude proxy, SSE. Server-owned system prompt + tools; client sends `messages` only; per-user quota (429 + Retry-After). Refusals (401/403/429/503) use Anthropic's error envelope `{type:"error", error:{type, message}, request_id:null}` — same on `/api/anthropic/v1/*` |
| Gateway | `POST /api/anthropic/v1/messages`, `GET /api/anthropic/v1/models` | editor's native agent host (Claude SDK) | Anthropic-compatible; same quota and error envelope as `/api/agent/messages` |
| Inline completion | `POST /api/complete` | editor | non-streaming `{ prefix, suffix, language? }` → the text to insert (may be empty); prefix keeps its last 4000 chars, suffix its first 1000; rate limited per user |
| Relay | `GET /api/sessions`, `POST /api/sessions`, `GET\|DELETE /:id`, `GET /:id/events`, `GET /:id/commands`, `POST /:id/events`, `POST /:id/{message,approvals/:rid,answers/:rid,cancel}` | editor=runner, phone=watcher | live, ephemeral |
| Workspace files | `GET /api/sessions/:id/files?path=`, `GET\|PUT /api/sessions/:id/file?path=` | phone | served from the daemon's checkout for a cloud session, round-tripped to the editor for an editor session (409 editor offline, 504 editor timeout); binary files → 415; writes capped at 2,000,000 characters |
| Review (git) | `GET /api/sessions/:id/git/{status,diff}`, `POST /api/sessions/:id/git/{commit,revert,push,pr,merge}` | phone | same shapes for editor and cloud sessions; see "Cloud sessions" |
| Presence | `PUT /api/presence/workspaces` (editor heartbeat), `GET /api/presence/workspaces` (phone), `GET /api/presence/commands` (editor, SSE), `POST /api/presence/requests` (phone) | editor + phone | which repos are open in the user's editors (entries age out ~90 s after the last heartbeat); the phone starts a run in an open editor; the editor's control stream also carries queued tasks |
| Profile | `GET /api/profile`, `PATCH /api/profile` | both | durable |
| Chat history | `GET /api/chats`, `GET /api/chats/:id`, `PATCH/DELETE /api/chats/:id` | both | durable; rows written by the relay persister |
| Me | `GET /api/me` | both | account summary: plan, usage against limits, `tasks` metrics |
| Push | `POST/DELETE /api/push/register`, `POST /api/push/activity`, `POST /api/push/test` | phone | APNs; `test` sends a test alert to the caller's devices |
| Account | `DELETE /api/account` | phone (editor later) | permanent account deletion (App Store 5.1.1(v)) |
| Tasks | `GET /api/tasks` (+ `/stream` SSE `task` events), `POST /api/tasks`, `POST\|DELETE /api/tasks/repos`, `POST /:id/{cancel,status,merge,followup}` | phone + editor | the agent queue; see "Agents UI" below. `GET` answers `{ tasks, concurrency, repos, repoLinks }` |
| GitHub | `GET\|DELETE /api/github/account`, `POST /api/github/account/connect` | phone + editor | see "Connecting GitHub" |
| Deep links | `GET /api/open/task/:id`, `GET /api/open/queue` | browser (no auth) | bounce pages → `celiador://task/<id>`, `celiador://queue` |
| Editor updates | `GET /api/update/:platform/:quality/:commit`, `GET /api/releases[/latest/:platform/:quality[/:kind]\|/:file]` | editor's updater, site (no auth) | 204 = up to date; `celiador-editor/docs/RELEASING.md` |
| Extension control | `GET /api/extensions/control` | editor (no auth) | `product.json` `extensionsGallery.controlUrl`: Open VSX's malicious list + Celiador's own warnings |
| Waitlist | `POST /api/waitlist`, `GET\|POST /api/waitlist/{confirm,unsubscribe}` | site, mail links (no auth) | sign-up with double opt-in; confirm/unsubscribe are HTML pages (unsubscribe also RFC 8058 one-click) |
| Operator | `GET /api/admin/usage`, `GET\|DELETE /api/admin/waitlist`, `/api/github/app/*`, `POST /api/github/webhook` | operator / GitHub | not for clients |

## Agents UI (tasks)

The phone's Queue / One-run screens and the editor's Agents view read tasks from
`GET /api/tasks` (`{ tasks, concurrency, repos }`) and live `task` events on
`GET /api/tasks/stream`. On top of the original fields (`id, repo, issue?, title,
prompt, branch, source, state, sessionId?, prUrl?, error?, createdAt, updatedAt`)
a task may carry — all optional, old tasks lack them:

| Field | Meaning |
|---|---|
| `runner` | `"mac"` (an editor took it at dispatch) or `"cloud"` |
| `machine` | the editor's computer name as it reported it ("Stefan's MacBook Pro") |
| `startedAt` / `finishedAt` | first `running`; reaching pr-open / failed / merged / cancelled (cleared when a follow-up turn runs again) |
| `activity` | latest one-line activity of the linked session (≤200 chars, in memory, published at most every 2 s); gone when the run isn't running |
| `awaiting` | `{ kind: "permission" \| "question", requestId, text, preview?, choices? }` while the linked session waits on the user; answer with the session's `approvals/:requestId` / `answers/:requestId` endpoints |
| `pr` | `{ number, url, additions?, deletions?, changedFiles?, checks?, mergeable?, updatedAt }`; `checks` = passing / failing / pending / none / unknown (unknown without the GitHub App or its checks permission) |

Buckets: **Needs you** = `awaiting` present · **Ready to merge** = `pr-open` ·
**Running** = queued / dispatched / running without `awaiting` · **Merged today** =
`merged` with `finishedAt` today.

Editor → daemon, `POST /api/tasks/:id/status`:
`{ state: "running" | "pr-open" | "merged" | "failed", sessionId?, prUrl?, error?, machine?, pr?: { number, additions, deletions, changedFiles } }`.
Invalid `machine` / `pr` values are dropped, not rejected. `pr-open` may be re-sent
(idempotent; needs a `prUrl` only the first time) and `running` may follow it.
A task already `merged` answers 409 to anything but `merged`.

Other calls:

- `POST /api/tasks` with `issue: { number, title, url }` (url = `https://github.com/<same owner>/<same repo>/issues/<number>`) — the editor's "Run an issue…" picker; `details` = the issue body. An open task for that issue comes back as `200 { task, deduped: true }`.
- `POST /api/tasks/:id/merge` `{ method?: "merge" | "squash" | "rebase" }` → `{ ok, merged: true, sha?, url }` or 409 `{ error }`. Needs `pr-open`. The daemon merges as the GitHub App when it is installed on the repo and the user's link to it is proven (see "Connecting GitHub"); otherwise it relays `git.merge` with `head: <task branch>` to the run's editor session (the editor merges the open PR for that branch); with neither: 409 "editor offline and the GitHub App isn't installed on this repo".
- `POST /api/tasks/:id/followup` `{ text }` → `{ ok: true }`: logged as the user's turn and relayed as `instruct` to the task's linked session; 409 when the task has no session or the editor is offline.

With the GitHub App on the repo the daemon posts the issue comments itself — the
"Picked up" comment when the editor first reports `running` (it names `machine`),
"Pull request opened: <url>" on the first `pr-open` — and `start-task` says
`commented: true`, so the editor skips its own comment. Without the App the editor
posts the same "Picked up" text.

## Cost, cloud fallback and the GitHub surface (the "stand out" round, 2026-10-27)

Additive; old tasks and sessions simply lack the new fields.

### Cost per run

The daemon attributes every gateway request (`POST /api/agent/messages`,
`POST /api/anthropic/v1/messages`) to a relay session:

- **Editor runs**: send `X-Celiador-Mirror: <agent-host session resource string>`
  on every gateway request of a session — the same value the relay bridge passes
  as `mirrorKey` when it creates the session. Unknown or missing → the request is
  only counted against the user's quota, as before.
- **Cloud runs**: the runner token carries the run id (= the session id); no header.

Usage accumulates on the session and is persisted with it:

```json
"usage": { "requests": 12, "inputTokens": 48210, "cacheReadTokens": 41900, "cacheWriteTokens": 3100, "outputTokens": 6120, "costUsd": 0.57 }
```

`inputTokens` is the total input, cache included; `cacheReadTokens` / `cacheWriteTokens`
break it down (an agent turn re-reads its whole context on every request, so most input is
cache reads). `costUsd` is the sum of each request's cost at its model's rates — the same
pricing the daily dollar budget (`limits.dailyUsd`) is charged at. The rate cards are public:
`GET /api/limits` → `prices` (the agent model, e.g. claude-opus-4-8:
`{ currency: "USD", model: "claude-opus-4-8", inputPerMtok: 5, cacheWritePerMtok: 6.25, cacheWrite1hPerMtok: 10, cacheReadPerMtok: 0.5, outputPerMtok: 25 }`)
and `modelPrices` (one card per model the gateway serves). Exposed as:

| Where | Field |
|---|---|
| `GET /api/sessions`, `GET /api/sessions/:id` | `session.usage` |
| `GET /api/tasks`, `GET /api/tasks/stream`, every task payload | `task.usage` — the linked session's usage, copied onto the task as it grows (survives the session's 7-day reaping; published throttled, at most every 2 s) |
| `GET /api/me` | `tasks.costUsdLast7Days` — the sum over `merged` + `pr-open` tasks whose `finishedAt` is in the last 7 days |

### Cloud fallback

With `CELIADOR_RUNNER_AGENT=sandbox` on the daemon, a queued task whose repo no
online editor has open is run in the sandboxed cloud runner — provided the
Celiador GitHub App is installed on the repo (pushing and opening the PR need its
token). Clients see: `runner: "cloud"`, no `machine`, a linked `sessionId` whose
session has `origin: "phone"`, `runner: "server"` (so the existing session views
work unchanged: live transcript, cancel, files), `dispatched → running → pr-open`
with `pr` sizes from the PR the daemon opened. Without the App on the repo the
task stays `queued` with `error: "waiting for an editor: cloud runs need the
Celiador GitHub App on this repo"` until an editor takes it. `POST
/api/tasks/:id/followup` on a cloud task runs another sandbox turn in the same
workspace (`running` → `pr-open` again, PR body refreshed); `POST
/api/tasks/:id/cancel` kills the sandbox. Cloud runs hold the user's parallel
slots like editor runs. Clients never need to do anything to get a cloud run — it
is the daemon's dispatch decision.

### Cloud sessions (start a run on a GitHub repo from the phone)

`POST /api/sessions` with `runner: "server"` starts a **cloud session**: the
daemon checks the repo out as a git worktree of the user's cached mirror of it
and runs the agent in the sandboxed runner (no editor, no computer).

```json
{ "runner": "server", "origin": "phone", "title": "…", "prompt": "…",
  "repo": { "url": "https://github.com/owner/name.git", "branch": "main", "existingBranch": false } }
```

- `repo.branch` — where a new `celiador/<slug>-<id>` branch starts (default: the
  repo's default branch); with `existingBranch: true`, the branch to work on
  directly (it must exist on GitHub, and only one session can have it at a time).
- The session carries `repo: { url, owner, name, branch, base, existingBranch,
  pushable, remoteSha, pr? }` once its worktree exists. `pushable` is true when
  the repo is linked to the user (`POST /api/tasks/repos`) **with a proof** of
  their GitHub access (see "Connecting GitHub" below) **and** the Celiador
  GitHub App is installed on it; then private repos work and push / pull request
  / merge are available. A repo linked to another account → 403. Any other
  public repo (or the user's own link without a proof) runs anonymously, without push.
- `POST /api/sessions/:id/message` is a follow-up: another turn in the same
  worktree that continues the agent's conversation (409 while a turn runs).
- The review API (`GET git/status`, `GET git/diff`, `POST git/commit|revert|push|pr|merge`)
  works on cloud sessions with the same request and response shapes as for editor
  runs, executed by the daemon in the worktree: commits are authored
  `Celiador <noreply@celiador.ai>`, push leases against the last known remote sha,
  and the PR (base = `repo.base`) and merge go through the App.
- `GET /api/sessions/cloud/repos` → `{ repos: [{ url, owner, name, app, verified, defaultBranch?, private? }] }`
  (the user's linked repos; `verified: false` → offer "Connect GitHub");
  `GET /api/sessions/cloud/branches?remoteUrl=` →
  `{ branches, defaultBranch }` (proven App repos only, default branch first; 409 otherwise).
- `DELETE /api/sessions/:id` removes the worktree and its local branch (a pushed
  branch stays on GitHub).

### Connecting GitHub (proof of access, #79)

The GitHub App's token can clone, push, open and merge on every repo its
installation covers, so the daemon uses it for a user only on repos that user's
own GitHub account can write to. Clients connect the account once:

1. `POST /api/github/account/connect` → `{ authorizeUrl, installUrl, expiresIn }`.
   Open `authorizeUrl` in the system browser (`ASWebAuthenticationSession` /
   `vscode.env.openExternal`); or `installUrl` when the App still has to be
   installed on the user's org (installing asks for the authorization in the same go).
2. GitHub sends the browser to the daemon's `/api/github/callback`, which shows
   "Connect @login to <your Celiador email>?"; the user confirms there. The page
   then says how many of their linked repos are verified. Nothing comes back to
   the app over a URL scheme: poll `GET /api/github/account` (`{ app, connected,
   login? }`) or re-fetch `GET /api/tasks` when the app returns to the foreground.
3. `POST /api/tasks/repos` now answers `{ repos, repoLinks: [{ url, verified, login? }], verified, message? }`.
   A repo the App is installed on can't be linked without a proof:
   403 `{ error, needs: "github-connect" }` (connect first) or
   `{ error, needs: "write-access" }` (GitHub says this account can't write to it).
   Other repos still link without one (`verified: false`, with `message`).
   `GET /api/tasks` also carries `repoLinks`.
4. `GET /api/github/account/repos` → `{ login, repos: [{ url, owner, name, private,
   defaultBranch?, linked }] }`: the repos the connected account can write to through
   the App's installations, for a picker (the iOS app's Settings → GitHub). Add one with
   `POST /api/tasks/repos`. 409 `{ error, needs: "github-connect" }` when GitHub isn't
   connected or the connection expired; 503 when GitHub can't be reached.
5. `DELETE /api/github/account` disconnects (every proof goes).

A queued task on a repo without a proven link stays queued for an editor with
`error: "waiting for an editor: cloud runs need this repo in your repos, verified
with your GitHub account (connect GitHub in Celiador)"`.

### The pull request body (`summary`)

The task prompt asks the agent to start with a `Plan:` block and end with a
`## Self-review` section. The editor reports the run's final assistant message as
`summary` (≤8000 chars) in its `pr-open` status body; with the App the daemon
composes the PR body and PATCHes it:

```
Closes #<n>

## What the agent did
<the self-review's "what changed", or the final message trimmed to 2000 chars>

## Self-review
- Unsure: …
- Not verified: …

---
Run by Celiador on <machine | the cloud> · <k> files · <elapsed> · $<cost> (<in>k in / <out>k out tokens)
```

Footer parts that aren't known are left out (no cost without attributed usage).
Without the App the editor writes the same body itself (minus the cost) from the
final message; keep its parser in step with `src/tasks/prBody.ts`.

### What the issue shows (App only)

With the App installed the issue narrates the run (each comment once): **Picked
up** (names the machine, or "the Celiador cloud"), **Plan.** (the first assistant
message with a `Plan:` heading, ≤1500 chars), **Question from the agent.** /
**Needs approval.** whenever the task enters `awaiting` (a collaborator's reply on
the issue answers it — a number picks a choice, `approve` / `deny` decide — and
gets a 👍), **Pull request opened**, **Checks failed** (the agent is sent a fix,
at most `CELIADOR_TASK_CI_FIX_ATTEMPTS` times), **Failed.** Phone and editor keep
answering through the session's `approvals/:requestId` / `answers/:requestId`
endpoints; `awaiting` clears as the session reports, whoever answered.

Two layers, already wired end-to-end on the daemon: **relay = live**, **Supabase = durable**.
As the editor (runner) publishes to `/api/sessions/:id/events`, the daemon fans out
to watchers AND persists turns into `chats`/`messages`. So chat history fills itself
in — no extra write path needed from clients.

> **Update 2026-09-25:** profile + chat-history are now WIRED in both clients
> (editor `celiador.account`/`celiador.pastChats` + `src/api.ts`; iOS Account/History
> screens + `Api` methods). Editor compiles, iOS builds on simulator. Committed
> locally, not yet pushed. Remaining: live cross-process E2E + push registration
> check, then commit/push + ship.

## Current state

- **Daemon**: all endpoints live; DB wired (`DATABASE_URL`), verified end-to-end.
- **macOS editor (`celiador-editor`)**: the runner-side relay lives in the
  workbench — `src/vs/workbench/contrib/chat/browser/celiadorRelayClient.ts`
  mirrors the agent session (delta/tool/toolResult/reply/state/done, approvals,
  command channel for instruct/cancel/approve/reject) to the daemon. The
  `celiador-ai` extension's own agent loop and its `src/relay.ts` were retired;
  the extension keeps auth + account/past-chats reads.
- **iOS (`ios/`)**: the watcher — auth (`LoginView`), session list/open, live
  transcript with approve/instruct/cancel, Live Activity + widget
  (`Shared/Api.swift`, `Events.swift`, `Models.swift`, `SessionsView`/`SessionView`),
  plus account (`AccountView.swift`) and durable history (`HistoryView.swift`).
  Shipped via TestFlight (`ios/TESTFLIGHT.md`). (The old `daemon-old/apps/apple`
  companion is retired.)

## Plan — macOS editor (`celiador-ai`)

Runner relay is done, so this is small:

- **E1 · Account/profile.** On sign-in, `GET /api/profile`; show the account (name,
  plan) in the existing account status-bar item. Persist editor-side prefs via
  `PATCH /api/profile { settings }` (keep it small; settings is a jsonb blob).
- **E2 · Chat history (optional, nice-to-have).** A "Past chats" view: `GET /api/chats`
  → list; `GET /api/chats/:id` → rehydrate a conversation into the chat webview.
  Because the relay already persists, this is pure read. Wire "resume" to attach the
  runner to an existing `session_id` if `status = active`.
- **E3 · Token refresh.** Confirm the agent/relay/data calls all refresh once on
  `401` (the agent call already does; reuse that helper for the data calls).

Effort: E1 small, E2 medium, E3 tiny. No daemon changes.

## Plan — iOS companion (`celiador-ios`)

Watcher-first (remote-control). **I0/I1/I4 largely built** (auth, session list/open,
live transcript + approve/instruct/cancel, Live Activity + widget). Remaining:

- **I2 · Durable history + profile (NEXT).** Add screens backed by the new endpoints:
  `GET /api/chats` (past conversations), `GET /api/chats/:id` (open one), and
  `GET/PATCH /api/profile` (account). These are the pieces today's daemon work unlocked.
- **I3 · Push registration wiring.** Confirm the app registers APNs via
  `POST /api/push/register` and Live Activity tokens via `POST /api/push/activity`;
  the daemon already alerts on approval/question/done and drives Live Activities
  (`sessions/notify.ts`).
- **Harden · Live E2E + ship.** Full cross-process test (editor runs a task → phone
  watches/steers it live, backgrounded); handle token refresh on `401`; **commit the
  repo** (currently git-init'd, uncommitted) and push; then TestFlight/device deploy.

## Shared conventions

- **Base URL**: `https://celiador.ai` (prod). `GET /api/config` first for auth cfg.
- **Auth**: `Authorization: Bearer <supabase access_token>`; refresh within ~60s of
  expiry and retry once on `401`.
- **SSE**: send `Last-Event-ID` (or `?cursor=`) to resume the event log without gaps;
  expect periodic `ping` comments.
- **Errors**: endpoints return `{ error }` with a proper status; `503
  {"error":"database not configured"}` means the daemon has no DB (won't happen in
  prod, but handle it). Known exceptions, kept for released clients:
  - the agent routes (`/api/agent/messages`, `/api/anthropic/v1/*`) use
    Anthropic's error envelope (see the table);
  - `DELETE /api/sessions/:id` and `DELETE /api/chats/:id` answer `200 { ok: false }`
    for an id that doesn't exist, not 404;
  - the 404 text varies ("not found", "Not found", "Unknown endpoint") — match on
    the status, never the text.
- **Shapes**: profile and chat rows are snake_case (they are database rows);
  everything else is camelCase. `runner` means `"editor" | "server"` on a session
  and `"mac" | "cloud"` on a task. `POST /api/tasks` answers 201 for a new task and
  200 with `deduped: true` for an existing open one. Unknown values are `null` in
  some responses (`branch` in `git/status` and `git/push`) and left out in others:
  treat both as absent.

## Suggested order of work

The relay path (editor runner ↔ daemon ↔ iOS watcher) is already built on all three
sides, so the highest-value next step is proving and shipping it, then filling the
durable layer:

1. **iOS live E2E + commit** — verify editor-runs → phone-watches/steers end-to-end
   (backgrounded), confirm push registration, then commit `celiador-ios` and push.
2. **iOS I2 + Editor E1** — history/profile screens on both, using the new
   `/api/chats` + `/api/profile` endpoints (the durable layer this pass unlocked).
3. **Ship** — iOS to TestFlight/device; Editor E2 (past-chats view) as polish.
