# The Celiador daemon (`daemon/` in `Cliefden/celiador`)

Celiador is the loop: label a GitHub issue `celiador` and an agent runs it in its
own git worktree, comments on the issue, opens a pull request that closes it, and
you review and merge from your phone. This daemon is the hub that loop runs
through. It receives the GitHub App's webhooks and turns labelled issues into
queued tasks, dispatches them to whichever runner has the repository open (the
Celiador editor, or VS Code and Cursor with the Celiador Remote extension) — or to
its own sandboxed cloud runner when none does (cloud runs need the GitHub App on
the repository, to push and open the pull request), relays each run to the phone
so it can be watched and steered, proxies the agent's requests to Anthropic on the
server-held key with published per-user limits and a per-run cost, verifies
Supabase sign-in, sends APNs pushes, keeps profile and chat history, and serves
the editor's release feed. No client ever holds the model key.

Auth is Supabase HS256 JWT verification (multi-user), a shared-token mode, or open
localhost dev (only with `CELIADOR_ALLOW_NO_AUTH=1` on a loopback HOST — otherwise
the daemon refuses to start without auth configured).

> This replaces the previous monorepo backend, now archived at
> [`Cliefden/daemon-old`](https://github.com/Cliefden/daemon-old) (local
> `../daemon-old`). The old spec/codegen engine, studio web UI, Expo publishing,
> previews, and spreadsheet import were intentionally dropped.

## Stack

Node ≥20 · TypeScript · [Hono](https://hono.dev) (+ `@hono/node-server`) · run via
`tsx` (no build step). Deployed on the box under `systemd`, same model as before.

## Develop

```sh
npm install
cp .env.example .env      # add ANTHROPIC_API_KEY; for no-auth local dev set CELIADOR_ALLOW_NO_AUTH=1
npm run dev               # tsx watch → http://127.0.0.1:4661
npm run typecheck
```

Smoke test:

```sh
curl -s localhost:4661/api/health      # {"ok":true,"name":"celiador-daemon",...}
curl -s localhost:4661/api/config
```

## API

The full contract — every route's request and response shapes, errors, auth
and SSE payloads — is the OpenAPI spec in
[`packages/client/openapi.yaml`](../packages/client/openapi.yaml). Changing a
route means updating it (and regenerating the types) in the same pull request;
changes must be additive. See [`packages/client/README.md`](../packages/client/README.md).

| Method | Path | Auth | Purpose |
|---|---|---|---|
| GET | `/api/health` | none | Liveness + version |
| GET | `/api/config` | none | `authMode` + Supabase client config + `signIn {password, magicLink, github}` (which sign-in methods this environment offers, from GoTrue's settings + `CELIADOR_MAGIC_LINK`; absent when GoTrue is unreachable — clients then show every method) |
| GET | `/api/limits` | none | The per-user agent limits in force (same object `/api/me` returns) — what the pricing page shows — including `dailyUsd` (the daily dollar budget; token caps `dailyInput` / `dailyOutput` are 0 = off by default), plus `prices` (`{currency, model, inputPerMtok, cacheWritePerMtok, cacheWrite1hPerMtok, cacheReadPerMtok, outputPerMtok}`, the agent model's rate card) and `modelPrices` (one card per served model) — what a run's cost and the dollar budget are priced at (Anthropic list prices per model; `CELIADOR_PRICE_*_PER_MTOK` override) |
| GET | `/api/me` | user | The signed-in account: identity, plan, today's usage vs. quota, the caller's own `period` (this UTC month so far: `{from, to, usage}`) and `history` (last 14 days, newest first, `[{day, usage}]`), and `tasks` (`running`, `prOpen`, `mergedLast7Days`, `costUsdLast7Days` = the cost of merged + pr-open tasks finished in the last 7 days, `concurrency`) |
| GET | `/api/tasks` | user | The agent task queue (+ concurrency, linked repos); `GET /api/tasks/stream` = live changes (SSE). Tasks carry `runner` (`mac` / `cloud`), `machine`, `startedAt`, `finishedAt`, live `activity` / `awaiting` (from the linked session), `pr` (size, checks, mergeable — refreshed from GitHub with the App, lazily when older than 60 s) and `usage` (`{requests, inputTokens, outputTokens, costUsd}` — the linked session's, see §cost in `docs/CLIENT_INTEGRATION.md`) |
| POST | `/api/tasks` | user | A task by hand: `{remoteUrl, title, details?}` or `{remoteUrl, issue: {number, title, url}, details?}` (github.com repos; an open task for the same issue is returned, `deduped: true`) |
| POST | `/api/tasks/:id/cancel` | user | Cancel a queued or running task (a cloud run's sandbox is killed) |
| POST | `/api/tasks/:id/status` | user (editor) | The editor reports `running` / `pr-open` (+`prUrl`, `pr {number, additions, deletions, changedFiles}`, `summary` = the run's final assistant message, ≤8000 chars — with the App the daemon composes the PR body from it and PATCHes it) / `merged` / `failed`, + `machine`. `running` after `pr-open` = a follow-up turn; `pr-open` may be re-sent |
| POST | `/api/tasks/:id/merge` | user | Merge the task's PR `{method?}`: as the GitHub App when installed, else relayed to the run's editor (`git.merge` with `head` = the task branch); 409 `{error}` otherwise |
| POST | `/api/tasks/:id/followup` | user | `{text}` → an `instruct` to an editor run's session (409 when there is none or the editor is offline); on a cloud run, another sandbox turn in the retained workspace (409 while it is still working, 503 when the sandbox is unavailable) |
| GET | `/api/open/task/:id`, `/api/open/queue` | none | Data-free pages that bounce to `celiador://task/<id>` / `celiador://queue` (the GitHub comment's links; scheme via `CELIADOR_APP_SCHEME`) |
| POST/DELETE | `/api/tasks/repos` | user | Link / unlink a repo whose GitHub issues become tasks (one owner per repo). Linked **with a proof** when the user's connected GitHub account can write to it — the only case the GitHub App acts on the repo for them; a repo the App is installed on can't be linked without one (403, `needs: "github-connect" \| "write-access"`). Responses carry `repoLinks: [{url, verified, login?}]` (`docs/GITHUB_APP.md` § Proof of access) |
| GET/DELETE | `/api/github/account` | user | The user's GitHub connection (`{app, connected, login?}`) / disconnect (drops every proof) |
| GET | `/api/github/account/repos` | user | Repos the connected GitHub account can write to through the App (`{login, repos: [{url, owner, name, private, defaultBranch?, linked}]}`), for a picker; 409 `needs: github-connect` |
| POST | `/api/github/account/connect` | user | `{authorizeUrl, installUrl, expiresIn}`: open one in a browser to connect GitHub (the App's user authorization) |
| GET/POST | `/api/github/callback`, `/api/github/callback/confirm` | none (browser) | GitHub's redirect back; a confirm page ("connect @login to <email>?"), then the proof check of the user's existing links |
| POST | `/api/github/webhook` | GitHub signature (`CELIADOR_GITHUB_WEBHOOK_SECRET` or the GitHub App's secret) | `issues` labelled `celiador`, or a collaborator's `@celiador` comment → a task, dispatched to the user's editor (`start-task` on the control stream) or, when no online editor has the repo and `CELIADOR_RUNNER_AGENT=sandbox`, run in the cloud (needs the App on the repo) — within `CELIADOR_TASK_CONCURRENCY` (default 3); a collaborator's comment on an issue whose task is `awaiting` → the answer / approve / deny, relayed to the run and acknowledged with a 👍; a merged `pull_request` on a task's branch → the task is `merged`; `pull_request` opened/synchronize/reopened, `check_suite`/`check_run` completed and `status` → the task's `pr` is refreshed; a `check_suite`/`check_run` that failed on a pr-open task → a fix follow-up (once per head sha, at most `CELIADOR_TASK_CI_FIX_ATTEMPTS` (default 2) per task) |
| GET+POST | `/api/github/app/new`, GET `/api/github/app/setup` | setup token (`CELIADOR_GITHUB_SETUP_TOKEN`; 404 when unset, 409 once an app is stored) | One-time creation of the Celiador GitHub App via GitHub's manifest flow; credentials land in `data/github-app.json`. With the app installed the daemon narrates runs on the issue (picked up, plan, questions / approvals, PR opened, checks failed, failed), writes the PR body, pushes and opens PRs for cloud runs, and clones private repos |
| POST | `/api/agent/messages` | user JWT **or** `CELIADOR_AGENT_TOKEN` | Locked Claude proxy, daemon-owned 3-tool set (SSE). `X-Celiador-Mirror: <mirrorKey>` attributes the request's tokens to that relay session's `usage` |
| POST | `/api/anthropic/v1/messages` | user JWT **or** `CELIADOR_AGENT_TOKEN` | First-party gateway: forwards caller's own system + tools; daemon keeps key/model/caps/quota (SSE). Same `X-Celiador-Mirror` attribution; a runner token's run id attributes without the header |
| GET | `/api/anthropic/v1/models` | user JWT **or** `CELIADOR_AGENT_TOKEN` | Model list (proxied) |
| POST | `/api/complete` | user | Inline completion ("Tab autocomplete"): `{prefix, suffix?, language?}` → `{completion}`, one non-streaming call to `CELIADOR_COMPLETE_MODEL`; its own per-user limits (`CELIADOR_COMPLETE_RPM`, `CELIADOR_COMPLETE_DAILY_OUTPUT_TOKENS`), separate from the agent budget; 429 with `retryAfter` |
| POST | `/api/push/register` | user | Register an APNs device token |
| DELETE | `/api/push/register` | user | Remove a device token |
| POST | `/api/push/activity` | user | Register a Live Activity token (`activityId`) |
| POST | `/api/push/test` | user | Send a test alert to the caller's devices |
| PUT | `/api/presence/workspaces` | user (editor) | Editor heartbeat: `{clientId, workspaces: [{name, remoteUrl (https), branch?}]}` (≤ 50) replaces that editor's open repos; also re-runs task dispatch |
| GET | `/api/presence/workspaces` | user (phone) | Repos open in the user's editor(s) right now, de-duped by remote URL (the phone's "from your editor" picker) |
| GET | `/api/presence/commands` | user (editor) | The editor's control stream (SSE): `start-run` (from the phone) and `start-task` (the queue's dispatch) |
| POST | `/api/presence/requests` | user (phone) | "Run on your editor": `{remoteUrl, name?, branch?, prompt?}` → a `start-run` to every online editor (no prompt = an idle chat); 409 when none is online |
| POST | `/api/sessions` | user | Create a relay session `{title?, origin, runner, mirrorKey?, taskId?}`; `runner: "server"` + `{repo: {url, branch?, existingBranch?}, prompt}` starts a cloud session on a git worktree (`docs/CLOUD_RUNS.md`) |
| GET | `/api/sessions`, `/api/sessions/:id` | user | List the user's sessions / one session |
| DELETE | `/api/sessions/:id` | user | Delete a session (and a cloud session's worktree) |
| GET | `/api/sessions/cloud/repos`, `/api/sessions/cloud/branches?remoteUrl=` | user | Repos a cloud session can start on (linked, whether the App can act) / one repo's branches, default first |
| GET | `/api/sessions/:id/events` | user (watcher) | The session's event log (SSE): replay after `Last-Event-ID` / `?cursor=`, then live |
| POST | `/api/sessions/:id/message`, `/:id/approvals/:requestId`, `/:id/answers/:requestId`, `/:id/cancel` | user (watcher) | Steer the run: a follow-up message, approve / reject, answer a question, cancel |
| GET | `/api/sessions/:id/commands` | user (runner) | The runner's command stream (SSE) |
| POST | `/api/sessions/:id/events` | user (runner) | Publish a batch of events (≤ 500), and `fs.result` replies to file / git requests |
| GET/PUT | `/api/sessions/:id/files?path=`, `/api/sessions/:id/file?path=` | user (watcher) | Browse / read / write the run's working copy (a cloud run's worktree here, an editor run's via the relay) |
| GET/POST | `/api/sessions/:id/git/{status,diff}` · `/git/{commit,revert,push,pr,merge}` | user (watcher) | Review the run's changes, then commit, push and open / merge its PR (the editor's git, or the App for a cloud session) |
| GET/PATCH | `/api/profile` | user | Profile (DB) |
| GET/PATCH/DELETE | `/api/chats`, `/api/chats/:id` | user | Durable chat history (DB) |
| DELETE | `/api/account` | user (supabase mode) | Delete the caller's account (GoTrue user + DB rows + relay/push files) |
| GET | `/api/admin/usage?days=30` | admin (`CELIADOR_ADMIN_USER_IDS` / `CELIADOR_ADMIN_EMAILS`; 404 for anyone else) | The paid key's use per UTC day (≤ 90 days, today live), per account with its email and signup date |
| GET | `/api/extensions/control` | none | The editor's extension control manifest (`product.json` `extensionsGallery.controlUrl`): Open VSX's malicious list (cached 6 h) plus Celiador's own entries (a second AI layer = warning, Cursor-only = blocked) |
| POST | `/api/waitlist` | none (rate limited) | The site's "get notified" form: `{email, lists?: ["early-access"\|"windows"\|"linux"]}` → always 202 `{ok:true}` (never says whether the address is known); mails a double-opt-in link. 400 bad address, 429 per-IP limit, 503 when no SMTP is configured (see §Waitlist) |
| GET/POST | `/api/waitlist/confirm`, `/api/waitlist/unsubscribe` | link token | The mail's links: GET shows a button, POST acts (unsubscribe also takes RFC 8058 one-click) |
| GET/DELETE | `/api/admin/waitlist` | admin | Export sign-ups (`?status=confirmed\|pending\|all`, `?list=`, `?format=csv`) / erase one (`?email=`) — `scripts/admin-waitlist.py` |
| GET | `/api/update/:platform/:quality/:commit` | none | Editor update feed (Squirrel.Mac): 204 = up to date, else the newest build's descriptor |
| GET | `/api/releases` | none | Every published editor build (newest first) with download URLs |
| GET | `/api/releases/latest/:platform/:quality[/dmg\|/archive]` | none | Newest build descriptor, or a 302 to its DMG / update archive |
| GET/HEAD | `/api/releases/:file` | none | The artifact itself (only files `manifest.json` names) |

## Layout

```
src/
  main.ts        bootstrap + @hono/node-server listen (imports env.ts FIRST)
  env.ts         .env loader — runs before config.ts reads process.env
  app.ts         Hono app, route wiring, CORS, error handling
  config.ts      env-derived constants, version
  auth.ts        Supabase JWT verify + requireUser middleware + fail-closed guard
  anthropic.ts   agent proxy (SSE relay of the Anthropic stream)
  agent/         policy.ts (server-owned system prompt + tool allowlist), quota.ts (per-user limits), pricing.ts (per-model rate card, dollar cost)
  account/       DELETE /api/account
  sessions/      relay (bus, store, routes, notify, persist, usage = per-run cost attribution)
  data/, db/     profile + chat-history routes and Postgres access
  push/
    apns.ts      ES256 provider JWT + HTTP/2 APNs sender (dependency-free)
    store.ts     per-user device/activity token registry (data/push/<uid>.json)
    routes.ts    /api/push/* endpoints
  releases/      editor update feed + artifact downloads, read from releases/manifest.json
  tasks/         agent task queue: store, routes, dispatch (editor or cloud), github (webhook: tasks, answers, CI),
                 cloud (sandbox run → commit / push / PR as the App), followup, ci (checks-failed fixes),
                 live (session → task fields), comments + pulls (the App's issue comments, PR refresh/merge/body),
                 prBody (pure: plan + self-review parsing, PR body composition)
  runner/        cloud runs: manager, run, sandbox (Docker, no network), workspace (clone / git helper), agent
  github/        the Celiador GitHub App (manifest setup, installation tokens) + access.ts (users' GitHub connection, proof of access per linked repo)
  open/          /api/open/* deep-link bounce pages
  presence/      /api/presence/*: editor heartbeat (open repos) + the editor control stream
  complete/      /api/complete (inline completion) + its own rate limiter
  admin/         /api/admin/usage (operator view)
  me/            /api/me
  extensions/    /api/extensions/control (extension control manifest)
  waitlist/      the site's double-opt-in waitlist: store (data/waitlist/list.json), mailer (SMTP), routes + admin export
```

## Waitlist

The website's "get notified" form posts to `POST /api/waitlist`. Double opt-in:
the address gets a mail with a confirm link and is only on the list after the
click. Stored in `data/waitlist/list.json` (mode 600): the address, which lists,
when it signed up / confirmed — no IP, no user agent. Unconfirmed requests are
forgotten after 7 days; unsubscribing deletes the record. Links carry a random
id + an HMAC token (secret `CELIADOR_WAITLIST_SECRET`, else generated into
`data/waitlist/secret`), never the address.

Limits: 5 sign-ups per client IP per 10 minutes (`CELIADOR_WAITLIST_IP_PER_10MIN`,
in memory only), one confirmation mail per address per 5 minutes and 3 per day,
`CELIADOR_WAITLIST_MAILS_PER_HOUR` (default 100) mails overall, and a honeypot
field. Mail goes out over SMTP — `CELIADOR_SMTP_HOST`, `CELIADOR_SMTP_PORT` (587),
`CELIADOR_SMTP_USER`, `CELIADOR_SMTP_PASS`, optional `CELIADOR_MAIL_FROM`; without
them the endpoint answers 503 and the site falls back to a `mailto:` link (in a
`local` environment the links are logged instead).

Export: `python3 scripts/admin-waitlist.py you@example.com --list=windows --csv`
(your account in `CELIADOR_ADMIN_EMAILS`). The CSV has each confirmed address's
own unsubscribe URL for the announcement mail's footer and `List-Unsubscribe`
header. `--status=pending` shows unconfirmed requests; `--delete=addr` erases one.

## Editor releases

The editor's release script (`celiador-editor/build/celiador/release-macos.sh
--publish`) rsyncs each build's update archive (`.zip`), DMG and a fresh
`manifest.json` into `CELIADOR_RELEASES_DIR` (default `<CELIADOR_HOME>/releases`).
`manifest.json` is `{ "releases": [ { platform, quality, version (commit),
productVersion, timestamp, archive, archiveSha256, dmg?, dmgSha256?, notes? } ] }`;
entries are appended, never pruned — only commits the manifest knows are offered an
update, so a local dev build is never "updated" to an older published release.
Download URLs are built on `CELIADOR_PUBLIC_URL` (default `https://celiador.ai`).

## Env

See `.env.example` (and `.env.{dev,test,prod}.example`). Auth mode is chosen
by which vars are set: `SUPABASE_JWT_SECRET` → supabase, else `CELIADOR_TOKEN` →
token, else none (loopback dev with `CELIADOR_ALLOW_NO_AUTH=1` only). Push is a
no-op unless the `APNS_*` vars are set. Cloud runs need `CELIADOR_RUNNER_AGENT=sandbox`
(+ Docker and the runner image, `docs/CLOUD_RUNS.md`) and the GitHub App installed
on the repo. Agent usage is budgeted in dollars (`CELIADOR_AGENT_DAILY_USD`, default 10 per
user; `CELIADOR_AGENT_GLOBAL_DAILY_USD`, default 100 across all users), each request priced
at its model's list price in `agent/pricing.ts` — cache writes at 1.25× (5-minute) or 2× (1-hour)
input, cache reads at the model's read rate, because cache reads are most of an agent turn's
input. `CELIADOR_PRICE_{INPUT,CACHE_WRITE,CACHE_WRITE_1H,CACHE_READ,OUTPUT}_PER_MTOK` override a rate
for every model; the checks-failed fix cap is `CELIADOR_TASK_CI_FIX_ATTEMPTS`
(default 2). Under systemd `EnvironmentFile`, keep comments on their own lines —
inline `# …` becomes part of the value.

## Deploy (box)

Live since 2026-09-24. Three environments — dev, test, prod — each with its
own daemon instance, Postgres and GoTrue; `ENVIRONMENTS.md` is the map,
`deploy/provision-env.sh` stands a non-prod one up, `deploy/deploy.sh <env>`
ships code by hand (the Actions workflow does the same on push/tag). `tsx` is a
runtime dependency (the unit runs `npm run start` → `tsx src/main.ts`), so
`npm ci --omit=dev` works. Schema changes are `db/migrations/*.sql`, applied
forward-only by `npm run migrate`. Releases: `RELEASING.md` (`scripts/release.sh`,
the two-stage push, `.github/workflows/deploy.yml`); changes go in a fragment
under `changes/unreleased/` (`changes/README.md`).
