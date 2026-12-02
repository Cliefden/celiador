/**
 * In-process smoke test for the daemon's agent backbone: the first-party gateway,
 * the session relay (incl. the widened approval schema), and the server runner. Runs
 * the real `createApp()` app with a stubbed Anthropic upstream and an offline local
 * git repo — no network, no real key. Run: `npm run smoke`.
 */
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

// Env must be set before the daemon modules read it at import time → dynamic import below.
const HOME = path.join(os.tmpdir(), `celiador-smoke-${process.pid}`);
process.env.SUPABASE_JWT_SECRET ??= "smoke-secret";
process.env.ANTHROPIC_API_KEY ??= "sk-smoke";
process.env.CELIADOR_HOME = HOME;
process.env.CELIADOR_RELEASES_DIR = path.join(HOME, "releases");
process.env.CELIADOR_PUBLIC_URL = "https://smoke.test/";

let pass = 0;
let fail = 0;
function ok(name: string, cond: boolean, extra = ""): void {
	if (cond) { pass++; console.log(`  ok  - ${name}`); }
	else { fail++; console.log(`FAIL  - ${name} ${extra}`); }
}

async function main(): Promise<void> {
	fs.mkdirSync(HOME, { recursive: true });

	// Stub the Anthropic upstream the gateway forwards to.
	let gwBody: Record<string, unknown> | null = null;
	let gwHeaders: Record<string, string> = {};
	// When set, the mocked Anthropic API refuses /v1/messages with this status and error envelope.
	let gwUpstreamError: { status: number; body: unknown } | null = null;
	// The `message_start` usage the stub reports (a test swaps it to exercise cache pricing).
	let gwStartUsage = '{"input_tokens":5,"output_tokens":0}';
	const realFetch = globalThis.fetch;
	// GitHub's REST API, stubbed per section (never the real network): 404 unless a test installs a handler.
	type GhCall = { method: string; path: string; body?: Record<string, unknown> };
	let ghHandler: (call: GhCall) => { status: number; json?: unknown } = () => ({ status: 404, json: { message: "Not Found" } });
	// GitHub as each connected user sees it (user-to-server tokens `ghu_*`): who they are and
	// their permission on each repo the App's installations let them reach. Missing = 404.
	type GhUser = { id: number; login: string; repos: Record<string, { id: number; permissions: Record<string, boolean> }> };
	const ghUsers = new Map<string, GhUser>();
	const ghUserCalls: Array<{ token: string; path: string }> = [];
	// The App's OAuth token endpoint: `code-<token>` redeems to that token; a refresh hands out `<token>-r`.
	const oauthCalls: Array<Record<string, unknown>> = [];
	const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
	globalThis.fetch = (async (url: unknown, init: { body?: string; method?: string; headers?: Record<string, string> } = {}) => {
		if (String(url) === "https://github.com/login/oauth/access_token") {
			const body = JSON.parse(init.body ?? "{}") as Record<string, string>;
			oauthCalls.push(body);
			if (body.client_id !== "cid" || body.client_secret !== "cs") return json(200, { error: "incorrect_client_credentials" });
			const tok = body.grant_type === "refresh_token" ? `${body.refresh_token?.replace(/^ghr_/, "")}-r` : body.code?.startsWith("code-") ? body.code.slice(5) : undefined;
			if (!tok) return json(200, { error: "bad_verification_code" });
			if (body.grant_type === "refresh_token" && ghUsers.has(tok.replace(/-r$/, ""))) ghUsers.set(tok, ghUsers.get(tok.replace(/-r$/, ""))!);
			return json(200, { access_token: tok, expires_in: 28800, refresh_token: `ghr_${tok}`, refresh_token_expires_in: 15_811_200, token_type: "bearer" });
		}
		const auth = init.headers?.authorization ?? "";
		if (String(url).startsWith("https://api.github.com/") && auth.startsWith("Bearer ghu_")) {
			const tok = auth.slice("Bearer ".length);
			const p = String(url).slice("https://api.github.com".length);
			ghUserCalls.push({ token: tok, path: p });
			const u = ghUsers.get(tok);
			if (!u) return json(401, { message: "Bad credentials" });
			if (p === "/user") return json(200, { id: u.id, login: u.login });
			// One installation that covers every repo this user can reach.
			if (p.startsWith("/user/installations?")) return json(200, { total_count: 1, installations: [{ id: 77 }] });
			if (p.startsWith("/user/installations/77/repositories?")) {
				return json(200, { repositories: Object.entries(u.repos).map(([full, r]) => ({ id: r.id, name: full.split("/")[1], owner: { login: full.split("/")[0] }, private: true, default_branch: "main", permissions: r.permissions })) });
			}
			const m =/^\/repos\/([^/]+)\/([^/]+)$/.exec(p);
			const r = m ? u.repos[`${m[1]}/${m[2]}`.toLowerCase()] : undefined;
			return r ? json(200, { id: r.id, full_name: `${m![1]}/${m![2]}`, private: true, permissions: r.permissions }) : json(404, { message: "Not Found" });
		}
		if (String(url).startsWith("https://api.github.com/")) {
			const call: GhCall = { method: init.method ?? "GET", path: String(url).slice("https://api.github.com".length), body: init.body ? JSON.parse(init.body) : undefined };
			const r = ghHandler(call);
			return new Response(JSON.stringify(r.json ?? {}), { status: r.status, headers: { "content-type": "application/json" } });
		}
		if (String(url).includes("/v1/messages")) {
			gwBody = JSON.parse(init.body ?? "{}");
			gwHeaders = init.headers ?? {};
			if (gwUpstreamError) return json(gwUpstreamError.status, gwUpstreamError.body);
			const sse = `event: message_start\ndata: {"type":"message_start","message":{"usage":${gwStartUsage}}}\n\n`
				+ `event: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":3}}\n\n`;
			return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
		}
		return (realFetch as typeof fetch)(url as string, init as RequestInit);
	}) as typeof fetch;

	const { createApp } = await import("../src/app.ts");
	const { mintRunnerToken } = await import("../src/auth.ts");
	const { AGENT_MODEL } = await import("../src/config.ts");
	const { executeServerRun } = await import("../src/runner/run.ts");
	const { runsRoot } = await import("../src/runner/workspace.ts");

	const app = createApp();
	// A plain end-user token (what the editor and the phone send). Runner tokens are gateway-only.
	const { createHmac } = await import("node:crypto");
	const userToken = (sub: string): string => {
		const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
		const now = Math.floor(Date.now() / 1000);
		const input = `${b64({ alg: "HS256", typ: "JWT" })}.${b64({ sub, role: "authenticated", aud: "authenticated", iat: now, exp: now + 600 })}`;
		return `${input}.${createHmac("sha256", process.env.SUPABASE_JWT_SECRET!).update(input).digest("base64url")}`;
	};
	const token = userToken("smoke-user");
	const authH = { "content-type": "application/json", authorization: `Bearer ${token}` };
	const runnerH = { "content-type": "application/json", authorization: `Bearer ${mintRunnerToken("smoke-user", "smoke-run", 300)!}` };

	// ── Gateway ──────────────────────────────────────────────────────────────
	console.log("\n== gateway ==");
	const GW = "http://localhost/api/anthropic/v1/messages";
	const noAuth = await app.request(GW, { method: "POST", headers: { "content-type": "application/json" }, body: '{"messages":[{"role":"user","content":"hi"}]}' });
	ok("no auth → 401", noAuth.status === 401, `got ${noAuth.status}`);
	// The published limits are public and are the same object /api/me returns.
	const limitsRes = await app.request("http://localhost/api/limits");
	const published = (await limitsRes.json()) as { model?: string; limits?: Record<string, number>; tasks?: { concurrency?: number } };
	ok("GET /api/limits is public with the enforced numbers", limitsRes.status === 200 && published.model === AGENT_MODEL && typeof published.limits?.dailyRequests === "number" && typeof published.limits?.rpm === "number", JSON.stringify(published));
	ok("GET /api/limits publishes the agent task concurrency", typeof published.tasks?.concurrency === "number", JSON.stringify(published.tasks));
	const body = JSON.stringify({ model: "claude-haiku-4-5-20251001", max_tokens: 999999, stream: true, system: "test", tools: [{ name: "bash", input_schema: { type: "object" } }], messages: [{ role: "user", content: "hi" }] });
	const gw = await app.request(GW, { method: "POST", headers: authH, body });
	ok("valid request → 200", gw.status === 200, `got ${gw.status}`);
	await gw.text();
	ok("model forced to AGENT_MODEL", gwBody?.model === AGENT_MODEL, `got ${String(gwBody?.model)}`);
	ok("max_tokens capped", typeof gwBody?.max_tokens === "number" && (gwBody.max_tokens as number) <= 32000);
	ok("caller system + tools forwarded", gwBody?.system === "test" && Array.isArray(gwBody?.tools));
	// A per-turn effort chosen for the caller's model is dropped when the daemon
	// substitutes its own (Anthropic rejects effort on models without it); the
	// rest of output_config survives, and a request for AGENT_MODEL itself keeps it.
	const effortBody = (model: string) => JSON.stringify({ model, max_tokens: 10, stream: true, output_config: { effort: "high", format: { type: "json_schema" } }, messages: [{ role: "user", content: "hi" }] });
	await (await app.request(GW, { method: "POST", headers: authH, body: effortBody("claude-opus-5-5") })).text();
	const cfg = gwBody?.output_config as Record<string, unknown> | undefined;
	ok("effort dropped (format kept) when the model is overridden", cfg !== undefined && !("effort" in cfg) && typeof cfg.format === "object", JSON.stringify(gwBody?.output_config));
	await (await app.request(GW, { method: "POST", headers: authH, body: effortBody(AGENT_MODEL) })).text();
	ok("effort kept for the daemon's own model", (gwBody?.output_config as { effort?: string } | undefined)?.effort === "high", JSON.stringify(gwBody?.output_config));
	// Server-side tools are billed per use outside the budget → refused; client-side
	// Anthropic-defined tools (bash_*, text_editor_*) still pass.
	const toolBody = (tools: unknown[], extra: Record<string, unknown> = {}) => JSON.stringify({ max_tokens: 10, stream: true, tools, messages: [{ role: "user", content: "hi" }], ...extra });
	gwBody = null;
	const ws = await app.request(GW, { method: "POST", headers: authH, body: toolBody([{ type: "web_search_20250305", name: "web_search" }]) });
	ok("server tool (web_search) → 400, never upstream", ws.status === 400 && gwBody === null && ((await ws.json()) as { error?: string }).error?.includes("server tool") === true);
	const ce = await app.request(GW, { method: "POST", headers: authH, body: toolBody([{ type: "code_execution_20250825", name: "code_execution" }]) });
	ok("server tool (code_execution) → 400", ce.status === 400 && gwBody === null);
	const mcp = await app.request(GW, { method: "POST", headers: authH, body: toolBody([], { mcp_servers: [{ type: "url", url: "https://mcp.test", name: "x" }] }) });
	ok("mcp_servers (MCP connector) → 400", mcp.status === 400 && gwBody === null);
	const ct = await app.request(GW, { method: "POST", headers: authH, body: toolBody([], { container: "c1" }) });
	ok("container → 400", ct.status === 400 && gwBody === null);
	const cli = await app.request(GW, { method: "POST", headers: authH, body: toolBody([{ type: "bash_20250124", name: "bash" }, { type: "text_editor_20250728", name: "str_replace_based_edit_tool" }, { type: "custom", name: "x", input_schema: { type: "object" } }]) });
	ok("client-side tools (bash_*, text_editor_*, custom) pass", cli.status === 200 && gwBody !== null);
	await cli.text();
	// anthropic-beta is filtered to an allowlist: shape/caching betas pass, billed ones are dropped.
	await (await app.request(GW, { method: "POST", headers: { ...authH, "anthropic-beta": "interleaved-thinking-2025-05-14, context-1m-2025-08-07,code-execution-2025-08-25,fine-grained-tool-streaming-2025-05-14" }, body })).text();
	ok("anthropic-beta: allowlisted kept, billed (context-1m, code-execution) dropped", gwHeaders["anthropic-beta"] === "interleaved-thinking-2025-05-14,fine-grained-tool-streaming-2025-05-14", String(gwHeaders["anthropic-beta"]));
	await (await app.request(GW, { method: "POST", headers: { ...authH, "anthropic-beta": "mcp-client-2025-04-04" }, body })).text();
	ok("anthropic-beta: nothing allowed → header not sent", gwHeaders["anthropic-beta"] === undefined, String(gwHeaders["anthropic-beta"]));
	// An upstream refusal of a streaming request keeps its status and JSON body, as the
	// Anthropic API sends it. Relayed as a 200 "stream", the SDK fell back to
	// non-streaming and the reply's text never reached the editor (celiador-editor#141).
	const refusal = { type: "error", error: { type: "invalid_request_error", message: "max_tokens: too large" } };
	gwUpstreamError = { status: 400, body: refusal };
	const refused = await app.request(GW, { method: "POST", headers: authH, body });
	ok("upstream 400 to a streaming request → 400 + the JSON error, not a 200 stream",
		refused.status === 400 && (refused.headers.get("content-type") ?? "").includes("application/json") && JSON.stringify(await refused.json()) === JSON.stringify(refusal),
		`got ${refused.status} ${refused.headers.get("content-type")}`);
	gwUpstreamError = null;
	const { describeUpstreamError } = await import("../src/gateway.ts");
	ok("describeUpstreamError: status, model, stream and the error type + message",
		describeUpstreamError(400, true, "m", JSON.stringify(refusal)) === "[gateway] upstream 400 model=m stream=true invalid_request_error: max_tokens: too large"
		&& describeUpstreamError(502, false, "m", "<html>") === "[gateway] upstream 502 model=m stream=false",
		describeUpstreamError(400, true, "m", JSON.stringify(refusal)));

	// ── Relay ────────────────────────────────────────────────────────────────
	console.log("\n== relay ==");
	const rc = await app.request("http://localhost/api/sessions", { method: "POST", headers: authH, body: JSON.stringify({ title: "smoke", origin: "editor", runner: "editor" }) });
	const sid = ((await rc.json()) as { session?: { id?: string } })?.session?.id;
	ok("create session", typeof sid === "string");
	const events = [
		{ kind: "state", state: "running" },
		{ kind: "delta", text: "hello" },
		{ kind: "tool", callId: "c1", name: "bash", input: {} },
		{ kind: "approval", requestId: "c1", approvalKind: "bash", title: "Run ls" },
		{ kind: "done" },
	];
	const pub = await app.request(`http://localhost/api/sessions/${sid}/events`, { method: "POST", headers: authH, body: JSON.stringify(events) });
	ok("publish events (incl. bash approval) → 200", pub.status === 200, `got ${pub.status}`);
	ok("all events validated", ((await pub.json()) as { lastSeq?: number })?.lastSeq === 5);
	const bad = await app.request(`http://localhost/api/sessions/${sid}/events`, { method: "POST", headers: authH, body: JSON.stringify([{ kind: "tool" }]) });
	ok("invalid event → 400", bad.status === 400, `got ${bad.status}`);

	// ── Body limits + log byte budgets ─────────────────────────────────────────
	console.log("\n== limits ==");
	const { bodyLimitFor, DEFAULT_BODY_LIMIT } = await import("../src/app.ts");
	ok("bodyLimitFor: default 1 MB, larger caps only on the routes that need them",
		DEFAULT_BODY_LIMIT === 1024 * 1024 && bodyLimitFor("POST", "/api/sessions") === DEFAULT_BODY_LIMIT && bodyLimitFor("PATCH", "/api/profile") === DEFAULT_BODY_LIMIT
		&& bodyLimitFor("POST", "/api/anthropic/v1/messages") > DEFAULT_BODY_LIMIT && bodyLimitFor("POST", `/api/sessions/${sid}/events`) > DEFAULT_BODY_LIMIT
		&& bodyLimitFor("GET", `/api/sessions/${sid}/events`) === DEFAULT_BODY_LIMIT && bodyLimitFor("POST", `/api/sessions/${sid}/events/x`) === DEFAULT_BODY_LIMIT);
	const big = "x".repeat(2 * 1024 * 1024);
	const bigCreate = await app.request("http://localhost/api/sessions", { method: "POST", headers: authH, body: JSON.stringify({ title: big }) });
	ok("2 MB body on a default route → 413", bigCreate.status === 413, `got ${bigCreate.status}`);
	const bigMsg = await app.request(`http://localhost/api/sessions/${sid}/message`, { method: "POST", headers: authH, body: JSON.stringify({ text: big }) });
	ok("2 MB body on POST /:id/message → 413", bigMsg.status === 413, `got ${bigMsg.status}`);
	const limRes = await app.request("http://localhost/api/sessions", { method: "POST", headers: authH, body: JSON.stringify({ title: "limits", origin: "editor", runner: "editor" }) });
	const limSid = ((await limRes.json()) as { session: { id: string } }).session.id;
	const bigEvents = await app.request(`http://localhost/api/sessions/${limSid}/events`, { method: "POST", headers: authH, body: JSON.stringify(Array.from({ length: 12 }, () => ({ kind: "delta", text: "y".repeat(190_000) }))) });
	ok("a 2 MB event batch is within the events route's own cap", bigEvents.status === 200, `got ${bigEvents.status}`);
	await app.request(`http://localhost/api/sessions/${limSid}`, { method: "DELETE", headers: authH });
	const hugeEvents = await app.request(`http://localhost/api/sessions/${sid}/events`, { method: "POST", headers: authH, body: "[" + "1,".repeat(5 * 1024 * 1024) + "1]" });
	ok("a 10 MB event batch → 413", hugeEvents.status === 413, `got ${hugeEvents.status}`);
	// The ring is bounded by bytes, per session and per user, not just by count.
	const { SessionStore } = await import("../src/sessions/store.ts");
	const ringDir = path.join(HOME, "ring-test");
	const ringStore = new SessionStore("ring-user", path.join(ringDir, "meta.json"), path.join(ringDir, "log"), { session: 50_000, user: 120_000 });
	const r1 = ringStore.create({ title: "one", origin: "editor", runner: "editor" });
	for (let i = 0; i < 40; i++) ringStore.append(r1.id, { kind: "message", role: "assistant", text: `${i}:` + "z".repeat(5_000) });
	const replay1 = ringStore.replay(r1.id, 0);
	ok("session ring: over its byte budget the oldest events fall out", ringStore.logSize(r1.id) <= 50_000 && replay1.events.length < 40 && replay1.truncatedFrom !== undefined && replay1.events.at(-1)?.seq === 40, `${ringStore.logSize(r1.id)} bytes, ${replay1.events.length} events`);
	const r2 = ringStore.create({ title: "two", origin: "editor", runner: "editor" });
	const r3 = ringStore.create({ title: "three", origin: "editor", runner: "editor" });
	for (let i = 0; i < 9; i++) ringStore.append(r2.id, { kind: "message", role: "assistant", text: "w".repeat(5_000) });
	for (let i = 0; i < 9; i++) ringStore.append(r3.id, { kind: "message", role: "assistant", text: "v".repeat(5_000) });
	ok("user budget: total held under the cap", ringStore.logSize() <= 120_000, `${ringStore.logSize()}`);
	ok("user budget: the least recently updated session is trimmed first, the active one kept whole", ringStore.logSize(r1.id) < 50_000 - 5_000 && ringStore.replay(r3.id, 0).events.length === 9, `${ringStore.logSize(r1.id)} / ${ringStore.replay(r3.id, 0).events.length}`);
	ringStore.discard();
	// Sessions and tasks saved before the cache-token fields come back in the API's shape.
	{
		const oldDir = path.join(HOME, "old-shape");
		fs.mkdirSync(oldDir, { recursive: true });
		const stamp = "2026-10-01T00:00:00.000Z";
		const base = { userId: "old-user", origin: "editor", runner: "server", state: "done", runnerConnected: false, lastSeq: 0, createdAt: stamp, updatedAt: new Date().toISOString() };
		fs.writeFileSync(path.join(oldDir, "meta.json"), JSON.stringify({ sessions: [
			{ ...base, id: "00000000-0000-4000-8000-000000000001", title: "old usage", usage: { requests: 2, inputTokens: 100, outputTokens: 20, costUsd: 0.01 }, repo: { url: "https://github.com/o/n.git", branch: "b", base: "main", existingBranch: false, pushable: true } },
			{ ...base, id: "00000000-0000-4000-8000-000000000002", title: "no usage" },
		] }));
		const oldStore = new SessionStore("old-user", path.join(oldDir, "meta.json"), path.join(oldDir, "log"));
		const [withUsage, withoutUsage] = ["00000000-0000-4000-8000-000000000001", "00000000-0000-4000-8000-000000000002"].map((id) => oldStore.get(id));
		ok("old session usage gains zeroed cache-token fields", JSON.stringify(withUsage?.usage) === JSON.stringify({ requests: 2, inputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 20, costUsd: 0.01 }), JSON.stringify(withUsage?.usage));
		ok("old session repo gains remoteSha \"\"", withUsage?.repo?.remoteSha === "" && withUsage.repo.pushable === true, JSON.stringify(withUsage?.repo));
		ok("a session without usage stays without", withoutUsage !== undefined && !("usage" in withoutUsage), JSON.stringify(withoutUsage));
		oldStore.discard();
		const { TaskStore } = await import("../src/tasks/store.ts");
		fs.writeFileSync(path.join(oldDir, "tasks.json"), JSON.stringify([{ id: "t-old", title: "T", createdAt: stamp, updatedAt: stamp, usage: { requests: 1, inputTokens: 5, outputTokens: 1, costUsd: 0 } }]));
		const oldTask = new TaskStore(path.join(oldDir, "tasks.json")).get("t-old");
		ok("old task usage gains zeroed cache-token fields", oldTask?.usage?.cacheReadTokens === 0 && oldTask.usage.cacheWriteTokens === 0 && oldTask.usage.requests === 1, JSON.stringify(oldTask?.usage));
	}
	// ── Session ids: only well-formed ids reach a lookup or the disk ─────────
	console.log("\n== session ids ==");
	{
		const dataDir = path.join(HOME, "data");
		const canary = path.join(dataDir, "id-canary");
		fs.mkdirSync(canary, { recursive: true });
		fs.writeFileSync(path.join(canary, "keep"), "x");
		const poll = async (pred: () => boolean): Promise<boolean> => {
			for (let i = 0; i < 100; i++) { if (pred()) return true; await new Promise((r) => setTimeout(r, 20)); }
			return pred();
		};
		// Another user's session with a kept workspace: the first user must not reach either.
		const otherH = { "content-type": "application/json", authorization: `Bearer ${userToken("smoke-other")}` };
		const otherSid = ((await (await app.request("http://localhost/api/sessions", { method: "POST", headers: otherH, body: JSON.stringify({ title: "theirs" }) })).json()) as { session: { id: string } }).session.id;
		const otherRun = path.join(runsRoot(), "smoke-other", otherSid, "repo");
		fs.mkdirSync(otherRun, { recursive: true });
		fs.writeFileSync(path.join(otherRun, "keep"), "x");
		const badIds = ["..%2F..", "..%2F..%2Fid-canary", "..%2F..%2F..", "%2E%2E", "..%5C..", "..", "a%2F..%2F..", "x.y", "%00"];
		const routes: Array<[string, string, string?]> = [
			["GET", ""],
			["DELETE", ""],
			["GET", "/events"],
			["POST", "/message", JSON.stringify({ text: "x" })],
			["POST", "/cancel"],
			["POST", "/approvals/r1", JSON.stringify({ decision: "approve" })],
			["POST", "/answers/r1", JSON.stringify({ text: "x" })],
			["GET", "/commands"],
			["POST", "/events", JSON.stringify([{ kind: "done" }])],
			["GET", "/files?path="],
			["GET", "/file?path=keep"],
			["PUT", "/file", JSON.stringify({ path: "keep", content: "y" })],
			["GET", "/git/status"],
			["GET", "/git/diff"],
			["POST", "/git/commit", JSON.stringify({ message: "x" })],
			["POST", "/git/revert", JSON.stringify({ paths: ["keep"] })],
			["POST", "/git/push"],
			["POST", "/git/pr", JSON.stringify({ title: "x" })],
			["POST", "/git/merge", JSON.stringify({})],
		];
		let refused = 0;
		const notRefused: string[] = [];
		for (const id of badIds) {
			for (const [method, suffix, b] of routes) {
				const r = await app.request(`http://localhost/api/sessions/${id}${suffix}`, { method, headers: authH, ...(b ? { body: b } : {}) });
				if (r.status === 404) refused++;
				else notRefused.push(`${method} ${id}${suffix} → ${r.status}`);
				await r.body?.cancel();
			}
		}
		ok(`malformed / encoded-traversal ids → 404 on every /:id route (${badIds.length * routes.length} requests)`, notRefused.length === 0, notRefused.slice(0, 5).join("; "));
		await new Promise((r) => setTimeout(r, 50));
		ok("…the data dir and its contents survive", fs.existsSync(path.join(canary, "keep")) && fs.existsSync(path.join(dataDir, "sessions")));
		ok("…another user's run workspace survives", fs.existsSync(path.join(otherRun, "keep")));
		const crossDel = await app.request(`http://localhost/api/sessions/${otherSid}`, { method: "DELETE", headers: authH });
		ok("DELETE another user's session id → ok:false", crossDel.status === 200 && ((await crossDel.json()) as { ok?: boolean }).ok === false);
		await new Promise((r) => setTimeout(r, 50));
		ok("…their session and workspace are untouched", fs.existsSync(path.join(otherRun, "keep")) && (await app.request(`http://localhost/api/sessions/${otherSid}`, { headers: otherH })).status === 200);
		const unknownDel = await app.request(`http://localhost/api/sessions/00000000-0000-0000-0000-000000000000`, { method: "DELETE", headers: authH });
		ok("DELETE an unknown id → ok:false", ((await unknownDel.json()) as { ok?: boolean }).ok === false);
		const ownDel = await app.request(`http://localhost/api/sessions/${otherSid}`, { method: "DELETE", headers: otherH });
		ok("the owner's DELETE → ok and the workspace is reclaimed", ((await ownDel.json()) as { ok?: boolean }).ok === true && await poll(() => !fs.existsSync(path.dirname(otherRun))));
		const { runDir, workspaceDir: wsDir } = await import("../src/runner/workspace.ts");
		const throws = (f: () => unknown) => { try { f(); return false; } catch { return true; } };
		ok("runDir/workspaceDir refuse ids that aren't one path segment", throws(() => runDir("u", "..")) && throws(() => runDir("..", "x")) && throws(() => wsDir("u", "../x")) && throws(() => runDir("u", "a/b")) && throws(() => runDir("u", "")) && !throws(() => runDir("smoke-user", otherSid)));
		fs.rmSync(canary, { recursive: true, force: true });
	}

	// ── Runner tokens: the sandbox's token is good on the Anthropic gateway only ──
	console.log("\n== runner token scope ==");
	const rgw = await app.request(GW, { method: "POST", headers: runnerH, body });
	ok("runner token on the gateway → 200", rgw.status === 200, `got ${rgw.status}`);
	await rgw.text();
	const runnerRefused: Array<[string, string, string?]> = [
		["POST", "/api/sessions", JSON.stringify({ origin: "phone", runner: "server", prompt: "x", repo: { url: "https://github.com/Cliefden/private.git", branch: "main", existingBranch: true } })],
		["GET", "/api/sessions"],
		["POST", `/api/sessions/${sid}/events`, JSON.stringify([{ kind: "done" }])],
		["POST", `/api/sessions/${sid}/message`, JSON.stringify({ text: "x" })],
		["POST", `/api/sessions/${sid}/git/commit`, JSON.stringify({ message: "x" })],
		["POST", `/api/sessions/${sid}/git/push`],
		["POST", `/api/sessions/${sid}/git/pr`, JSON.stringify({ title: "x" })],
		["POST", `/api/sessions/${sid}/git/merge`, JSON.stringify({})],
		["DELETE", "/api/account"],
		["GET", "/api/profile"],
		["PATCH", "/api/profile", JSON.stringify({ displayName: "x" })],
		["GET", "/api/chats"],
		["GET", "/api/me"],
		["POST", "/api/tasks", JSON.stringify({ remoteUrl: "https://github.com/Cliefden/x.git", title: "x" })],
		["POST", "/api/push/register", JSON.stringify({ token: "x" })],
		["POST", "/api/complete", JSON.stringify({ prefix: "x" })],
	];
	for (const [method, p, b] of runnerRefused) {
		const r = await app.request(`http://localhost${p}`, { method, headers: runnerH, ...(b ? { body: b } : {}) });
		ok(`runner token on ${method} ${p} → 403`, r.status === 403, `got ${r.status}`);
	}
	const lockedProxy = await app.request("http://localhost/api/agent/messages", { method: "POST", headers: runnerH, body: JSON.stringify({ messages: [{ role: "user", content: "hi" }] }) });
	ok("runner token on the locked agent proxy → 403", lockedProxy.status === 403, `got ${lockedProxy.status}`);
	// #80: a runner token works only while its run does — revoked at the run's end, and unknown to a later process.
	{
		const { revokeRunnerToken } = await import("../src/auth.ts");
		const ended = mintRunnerToken("smoke-user", "ended-run", 7200)!;
		const endedH = { "content-type": "application/json", authorization: `Bearer ${ended}` };
		const live = await app.request(GW, { method: "POST", headers: endedH, body });
		await live.text();
		revokeRunnerToken(ended);
		const after = await app.request(GW, { method: "POST", headers: endedH, body });
		await after.text();
		ok("a revoked runner token (its run ended) → 401 on the gateway, though its exp is hours away", live.status === 200 && after.status === 401, `${live.status} → ${after.status}`);
		const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
		const now = Math.floor(Date.now() / 1000);
		const input = `${b64({ alg: "HS256", typ: "JWT" })}.${b64({ sub: "smoke-user", role: "authenticated", aud: "authenticated", celiador_runner: true, celiador_run: "old-run", iat: now, exp: now + 7200 })}`;
		const foreign = `${input}.${createHmac("sha256", process.env.SUPABASE_JWT_SECRET!).update(input).digest("base64url")}`;
		const fr = await app.request(GW, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${foreign}` }, body });
		await fr.text();
		ok("a validly signed runner token this process didn't mint (an earlier daemon's run) → 401", fr.status === 401, `got ${fr.status}`);
	}
	ok("…the session it tried to drive is untouched (a user token still sees it)", (await app.request(`http://localhost/api/sessions/${sid}`, { headers: authH })).status === 200);

	// ── Deleted accounts: a still-valid token is refused everywhere, across restarts ──
	console.log("\n== deleted accounts ==");
	{
		const goneId = "0d1e7e7e-0000-4000-8000-00000000d1e7";
		const goneH = { "content-type": "application/json", authorization: `Bearer ${userToken(goneId)}` };
		const goneRunnerH = { "content-type": "application/json", authorization: `Bearer ${mintRunnerToken(goneId, "gone-run", 300)!}` };
		const before = await app.request(GW, { method: "POST", headers: goneH, body });
		await before.text();
		ok("before deletion: the gateway serves the account", before.status === 200, `got ${before.status}`);
		// GoTrue's admin API, stubbed for this section only.
		const prevFetch = globalThis.fetch;
		const gotrueCalls: string[] = [];
		process.env.GOTRUE_URL = "https://gotrue.smoke.test";
		globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
			if (String(url).startsWith("https://gotrue.smoke.test/")) { gotrueCalls.push(`${init?.method} ${String(url).slice(25)}`); return new Response("{}", { status: 200 }); }
			return prevFetch(url as string, init);
		}) as typeof fetch;
		const del = await app.request("http://localhost/api/account", { method: "DELETE", headers: goneH });
		globalThis.fetch = prevFetch;
		delete process.env.GOTRUE_URL;
		ok("DELETE /api/account → ok (GoTrue admin delete called)", del.status === 200 && gotrueCalls.includes(`DELETE /admin/users/${goneId}`), `${del.status} ${gotrueCalls.join(",")}`);
		const { deletedUsers } = await import("../src/deleted-users.ts");
		ok("…the deletion is persisted", JSON.parse(fs.readFileSync(path.join(HOME, "data", "deleted-users.json"), "utf8"))[goneId] !== undefined);
		const everyRoute = async (label: string): Promise<void> => {
			const routes: Array<[string, string, Record<string, string>, string?]> = [
				["POST", "/api/anthropic/v1/messages", goneH, body],
				["GET", "/api/anthropic/v1/models", goneH],
				["POST", "/api/agent/messages", goneH, JSON.stringify({ messages: [{ role: "user", content: "hi" }] })],
				["POST", "/api/anthropic/v1/messages", goneRunnerH, body],
				["POST", "/api/complete", goneH, JSON.stringify({ prefix: "x" })],
				["GET", "/api/sessions", goneH],
				["POST", "/api/sessions", goneH, JSON.stringify({ title: "x" })],
				["GET", "/api/tasks", goneH],
				["GET", "/api/me", goneH],
				["GET", "/api/profile", goneH],
				["GET", "/api/chats", goneH],
				["POST", "/api/push/register", goneH, JSON.stringify({ token: "x" })],
				["GET", "/api/presence", goneH],
				["GET", "/api/github/account", goneH],
				["DELETE", "/api/account", goneH],
			];
			const leaks: string[] = [];
			for (const [method, p, h, b] of routes) {
				const r = await app.request(`http://localhost${p}`, { method, headers: h, ...(b ? { body: b } : {}) });
				if (r.status !== 401) leaks.push(`${method} ${p}${h === goneRunnerH ? " (runner)" : ""} → ${r.status}`);
				await r.body?.cancel();
			}
			ok(`${label}: every route, incl. the agent proxy, gateway and a runner token → 401 (${routes.length})`, leaks.length === 0, leaks.join("; "));
		};
		await everyRoute("after deletion");
		deletedUsers.reloadForTests(); // as a restart would: the in-memory copy is gone, the file is read again
		await everyRoute("after a restart");
		ok("…and no per-user session file was recreated", !fs.existsSync(path.join(HOME, "data", "sessions", "meta", `${goneId}.json`)));
		ok("another account is unaffected", (await app.request("http://localhost/api/sessions", { headers: authH })).status === 200);
	}

	// ── Run review (git over the relay) ──────────────────────────────────────
	console.log("\n== git review ==");
	const G = `http://localhost/api/sessions/${sid}/git`;
	const offline = await app.request(`${G}/status`, { headers: authH });
	ok("git status with runner offline → 409", offline.status === 409, `got ${offline.status}`);
	const noMsg = await app.request(`${G}/commit`, { method: "POST", headers: authH, body: JSON.stringify({ message: "  " }) });
	ok("commit without a message → 400", noMsg.status === 400, `got ${noMsg.status}`);
	const noPaths = await app.request(`${G}/revert`, { method: "POST", headers: authH, body: JSON.stringify({}) });
	ok("revert without paths → 400", noPaths.status === 400, `got ${noPaths.status}`);
	const noTitle = await app.request(`${G}/pr`, { method: "POST", headers: authH, body: JSON.stringify({ title: " " }) });
	ok("pr without a title → 400", noTitle.status === 400, `got ${noTitle.status}`);
	const pushOffline = await app.request(`${G}/push`, { method: "POST", headers: authH });
	ok("push with runner offline → 409", pushOffline.status === 409, `got ${pushOffline.status}`);

	// Full round-trip: attach a fake runner on the real SSE command channel, let it
	// answer the relayed git.status / git.push / git.pr with fs.results, and check
	// the HTTP replies (incl. the compare-URL fallback for a PR without GitHub sign-in).
	const runnerAbort = new AbortController();
	const cmdStream = await app.request(`http://localhost/api/sessions/${sid}/commands`, { headers: authH, signal: runnerAbort.signal } as RequestInit);
	const fakeRunner = (async () => {
		const reader = cmdStream.body!.getReader();
		const decoder = new TextDecoder();
		let buf = "";
		for (;;) {
			const { done, value } = await reader.read();
			if (done) { return; }
			buf += decoder.decode(value, { stream: true });
			const lines = buf.split("\n");
			buf = lines.pop() ?? "";
			for (const line of lines) {
				if (!line.startsWith("data:")) continue;
				const payload = line.slice(5).trim();
				if (!payload) continue;
				const cmd = JSON.parse(payload) as { kind?: string; requestId?: string; title?: string; body?: string; base?: string };
				if (!cmd.requestId) continue;
				const reply = (result: Record<string, unknown>) => app.request(`http://localhost/api/sessions/${sid}/events`, {
					method: "POST", headers: authH,
					body: JSON.stringify({ kind: "fs.result", requestId: cmd.requestId, ...result }),
				});
				if (cmd.kind === "git.status") {
					await reply({ ok: true, branch: "main", files: [{ path: "a.ts", status: "M" }] });
				} else if (cmd.kind === "git.push") {
					await reply({ ok: true, branch: "feat/x", remote: "origin" });
				} else if (cmd.kind === "git.pr") {
					seenPr.push(cmd);
					if (seenPr.length === 1) {
						await reply({ ok: true, url: "https://github.com/Cliefden/daemon/pull/99", created: true });
					} else {
						// No GitHub sign-in in the editor → compare page, not an error.
						await reply({ ok: true, url: "https://github.com/Cliefden/daemon/compare/main...feat/x?expand=1", created: false });
					}
				} else if (cmd.kind === "git.merge") {
					seenMerge.push(cmd);
					if (seenMerge.length === 1) {
						await reply({ ok: true, merged: true, sha: "abc123", url: "https://github.com/Cliefden/daemon/pull/99" });
					} else {
						await reply({ ok: false, merged: false, error: "Pull Request is not mergeable" });
						return;
					}
				}
			}
		}
	})();
	const seenPr: Array<{ title?: string; body?: string; base?: string }> = [];
	const seenMerge: Array<{ method?: string }> = [];
	// Give the stream a tick to attach as the runner, then ask for status.
	await new Promise((r) => setTimeout(r, 50));
	const statusRes = await app.request(`${G}/status`, { headers: authH });
	const status = (await statusRes.json()) as { branch?: string; files?: Array<{ path: string; status: string }> };
	ok("git status round-trip → 200 with payload", statusRes.status === 200 && status.branch === "main" && status.files?.[0]?.path === "a.ts", JSON.stringify(status));
	const pushRes = await app.request(`${G}/push`, { method: "POST", headers: authH });
	const pushed = (await pushRes.json()) as { ok?: boolean; branch?: string; remote?: string };
	ok("git push round-trip → 200 with branch + remote", pushRes.status === 200 && pushed.branch === "feat/x" && pushed.remote === "origin", JSON.stringify(pushed));
	const prRes = await app.request(`${G}/pr`, { method: "POST", headers: authH, body: JSON.stringify({ title: "  Add x  ", body: "Does x." }) });
	const pr = (await prRes.json()) as { url?: string; created?: boolean };
	ok("git pr round-trip → 200 with url", prRes.status === 200 && pr.url === "https://github.com/Cliefden/daemon/pull/99" && pr.created === true, JSON.stringify(pr));
	ok("git pr relays a trimmed title + body, no base", seenPr[0]?.title === "Add x" && seenPr[0]?.body === "Does x." && seenPr[0]?.base === undefined, JSON.stringify(seenPr[0]));
	const compareRes = await app.request(`${G}/pr`, { method: "POST", headers: authH, body: JSON.stringify({ title: "Add x", base: " main " }) });
	const compare = (await compareRes.json()) as { url?: string; created?: boolean };
	ok("git pr compare-URL fallback → 200 with created:false", compareRes.status === 200 && compare.created === false && compare.url?.includes("/compare/") === true, JSON.stringify(compare));
	ok("git pr relays a trimmed base", seenPr[1]?.base === "main", JSON.stringify(seenPr[1]));
	const badMethod = await app.request(`${G}/merge`, { method: "POST", headers: authH, body: JSON.stringify({ method: "fast-forward" }) });
	ok("git merge with a bad method → 400", badMethod.status === 400, `got ${badMethod.status}`);
	const mergeRes = await app.request(`${G}/merge`, { method: "POST", headers: authH, body: JSON.stringify({ method: "squash" }) });
	const merge = (await mergeRes.json()) as { merged?: boolean; sha?: string };
	ok("git merge round-trip → 200 with merged + sha", mergeRes.status === 200 && merge.merged === true && merge.sha === "abc123", JSON.stringify(merge));
	ok("git merge relays the method", seenMerge[0]?.method === "squash", JSON.stringify(seenMerge[0]));
	const notMerged = await app.request(`${G}/merge`, { method: "POST", headers: authH, body: "{}" });
	ok("git merge the editor couldn't do → 409 with its reason", notMerged.status === 409 && ((await notMerged.json()) as { error?: string }).error === "Pull Request is not mergeable", `got ${notMerged.status}`);
	await fakeRunner;
	runnerAbort.abort();

	// ── Presence (editor → phone repo picker) ────────────────────────────────
	console.log("\n== presence ==");
	const PR = "http://localhost/api/presence/workspaces";
	const put = await app.request(PR, {
		method: "PUT", headers: authH,
		body: JSON.stringify({
			clientId: "editor-a",
			workspaces: [
				{ name: "celiador", remoteUrl: "https://github.com/Cliefden/celiador.git", branch: "main" },
				{ name: "insecure", remoteUrl: "http://example.com/x.git" }, // non-https → filtered
			],
		}),
	});
	ok("heartbeat → 200, non-https filtered", put.status === 200 && ((await put.json()) as { count?: number }).count === 1, `got ${put.status}`);
	await app.request(PR, {
		method: "PUT", headers: authH,
		body: JSON.stringify({ clientId: "editor-b", workspaces: [{ name: "celiador", remoteUrl: "https://github.com/Cliefden/celiador.git" }] }),
	});
	const list = ((await (await app.request(PR, { headers: authH })).json()) as { workspaces: Array<{ remoteUrl: string; branch?: string }> }).workspaces;
	ok("list de-duped across editors", list.length === 1 && list[0].remoteUrl === "https://github.com/Cliefden/celiador.git", JSON.stringify(list));
	const noClient = await app.request(PR, { method: "PUT", headers: authH, body: JSON.stringify({ workspaces: [] }) });
	ok("missing clientId → 400", noClient.status === 400, `got ${noClient.status}`);

	// Editor run-requests ("Run on your editor"): validation, no-editor 409, and fan-out.
	const RQ = "http://localhost/api/presence/requests";
	const badReq = await app.request(RQ, { method: "POST", headers: authH, body: JSON.stringify({ prompt: "hi" }) });
	ok("run request without a repo → 400", badReq.status === 400, `got ${badReq.status}`);
	const noEditor = await app.request(RQ, { method: "POST", headers: authH, body: JSON.stringify({ remoteUrl: "https://github.com/Cliefden/celiador.git", prompt: "check the code" }) });
	ok("run request with no editor online → 409", noEditor.status === 409, `got ${noEditor.status}`);
	const { editorControl } = await import("../src/presence/control.ts");
	const received: Array<Record<string, unknown>> = [];
	const unsub = editorControl.subscribe("smoke-user", (cmd) => received.push(cmd as unknown as Record<string, unknown>));
	const okReq = await app.request(RQ, { method: "POST", headers: authH, body: JSON.stringify({ remoteUrl: "https://github.com/Cliefden/celiador.git", name: "celiador", branch: "main", prompt: "check the code" }) });
	ok("run request with editor online → 200", okReq.status === 200, `got ${okReq.status}`);
	ok("editor received a start-run command", received.length === 1 && received[0].kind === "start-run" && received[0].prompt === "check the code" && received[0].branch === "main");
	const emptyReq = await app.request(RQ, { method: "POST", headers: authH, body: JSON.stringify({ remoteUrl: "https://github.com/Cliefden/celiador.git" }) });
	ok("run request with no prompt → 200 (opens an idle chat)", emptyReq.status === 200, `got ${emptyReq.status}`);
	ok("empty-prompt start-run has an empty prompt", received.length === 2 && received[1].prompt === "");
	unsub();

	// ── Two users: B can't see, change or delete anything of A's (#92) ───────
	console.log("\n== multi-user isolation ==");
	{
		const aH = { "content-type": "application/json", authorization: `Bearer ${userToken("iso-a")}` };
		const bH = { "content-type": "application/json", authorization: `Bearer ${userToken("iso-b")}` };
		const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
		const req = (p: string, h: Record<string, string>, init: { method?: string; body?: string } = {}) => app.request(`http://localhost${p}`, { headers: h, ...init });

		// A's state: an editor session with events, a cloud session with a workspace file, a task, presence.
		const sA = ((await (await req("/api/sessions", aH, { method: "POST", body: JSON.stringify({ title: "A's run" }) })).json()) as { session: { id: string } }).session.id;
		await req(`/api/sessions/${sA}/events`, aH, { method: "POST", body: JSON.stringify([{ kind: "message", role: "assistant", text: "A-SECRET-TRANSCRIPT" }]) });
		const { sessionStores } = await import("../src/sessions/instance.ts");
		const { workspaceDir } = await import("../src/runner/workspace.ts");
		const sS = sessionStores.for("iso-a").create({ origin: "phone", runner: "server", title: "A's cloud run" }).id;
		const wsA = workspaceDir("iso-a", sS);
		fs.mkdirSync(wsA, { recursive: true });
		fs.writeFileSync(path.join(wsA, "a.txt"), "A-SECRET-FILE\n");
		const tA = ((await (await req("/api/tasks", aH, { method: "POST", body: JSON.stringify({ remoteUrl: "https://github.com/iso-a/private-repo", title: "A's task" }) })).json()) as { task: { id: string; state: string } }).task;
		await req("/api/presence/workspaces", aH, { method: "PUT", body: JSON.stringify({ clientId: "a-mac", workspaces: [{ name: "private-repo", remoteUrl: "https://github.com/iso-a/private-repo.git" }] }) });

		// Sessions: listing, every /:id route, the event stream and the runner channel.
		const bList = ((await (await req("/api/sessions", bH)).json()) as { sessions: Array<{ id: string }> }).sessions.map((s) => s.id);
		ok("B's session list has none of A's", !bList.includes(sA) && !bList.includes(sS), bList.join(","));
		const sessionRoutes: Array<[string, string, string?]> = [
			["GET", ""],
			["GET", "/events"],
			["GET", "/commands"],
			["POST", "/events", JSON.stringify([{ kind: "message", role: "assistant", text: "injected by B" }])],
			["POST", "/message", JSON.stringify({ text: "x" })],
			["POST", "/cancel"],
			["POST", "/approvals/r1", JSON.stringify({ decision: "approve" })],
			["POST", "/answers/r1", JSON.stringify({ text: "x" })],
			["GET", "/files?path="],
			["GET", "/file?path=a.txt"],
			["PUT", "/file", JSON.stringify({ path: "a.txt", content: "B was here" })],
			["GET", "/git/status"],
			["GET", "/git/diff"],
			["POST", "/git/commit", JSON.stringify({ message: "x" })],
			["POST", "/git/revert", JSON.stringify({ paths: ["a.txt"] })],
			["POST", "/git/push"],
			["POST", "/git/pr", JSON.stringify({ title: "x" })],
			["POST", "/git/merge", JSON.stringify({})],
		];
		const sessionLeaks: string[] = [];
		for (const id of [sA, sS]) {
			for (const [method, suffix, b] of sessionRoutes) {
				const r = await req(`/api/sessions/${id}${suffix}`, bH, { method, ...(b ? { body: b } : {}) });
				const text = await r.text();
				if (r.status !== 404 || text.includes("A-SECRET")) sessionLeaks.push(`${method} ${suffix || "/"} → ${r.status}`);
			}
		}
		ok(`B on A's sessions: every /:id route → 404 (${2 * sessionRoutes.length} requests)`, sessionLeaks.length === 0, sessionLeaks.join("; "));
		for (const id of [sA, sS]) {
			const del = await req(`/api/sessions/${id}`, bH, { method: "DELETE" });
			if (((await del.json()) as { ok?: boolean }).ok !== false) sessionLeaks.push(`DELETE ${id}`);
		}
		await sleep(50);
		ok("B's DELETE of A's sessions → ok:false", sessionLeaks.length === 0, sessionLeaks.join("; "));
		const aEvents = await req(`/api/sessions/${sA}`, aH);
		const aSession = ((await aEvents.json()) as { session?: { lastSeq?: number } }).session;
		ok("…A's sessions are still there, with no event injected by B", aSession?.lastSeq === 1 && (await req(`/api/sessions/${sS}`, aH)).status === 200, JSON.stringify(aSession));
		ok("…A's workspace file is unchanged", fs.readFileSync(path.join(wsA, "a.txt"), "utf8") === "A-SECRET-FILE\n");
		const aFile = await req(`/api/sessions/${sS}/file?path=a.txt`, aH);
		ok("…and A still reads it (positive control)", aFile.status === 200 && ((await aFile.json()) as { content?: string }).content === "A-SECRET-FILE\n");

		// Tasks: listing, every /:id route, the live stream.
		const bTasks = (await (await req("/api/tasks", bH)).json()) as { tasks: Array<{ id: string }>; repos?: unknown[] };
		ok("B's task list has none of A's tasks or repos", !bTasks.tasks.some((t) => t.id === tA.id) && !JSON.stringify(bTasks).includes("iso-a/private-repo"), JSON.stringify(bTasks).slice(0, 300));
		const taskRoutes: Array<[string, string]> = [
			["/cancel", "{}"],
			["/status", JSON.stringify({ state: "failed", error: "B" })],
			["/merge", "{}"],
			["/followup", JSON.stringify({ text: "x" })],
		];
		const taskLeaks: string[] = [];
		for (const [suffix, b] of taskRoutes) {
			const r = await req(`/api/tasks/${tA.id}${suffix}`, bH, { method: "POST", body: b });
			if (r.status !== 404) taskLeaks.push(`${suffix} → ${r.status}`);
		}
		const aTaskNow = ((await (await req("/api/tasks", aH)).json()) as { tasks: Array<{ id: string; state: string; error?: string }> }).tasks.find((t) => t.id === tA.id);
		ok("B on A's task: cancel / status / merge / followup → 404, A's task unchanged", taskLeaks.length === 0 && aTaskNow?.state === tA.state && !aTaskNow?.error, `${taskLeaks.join("; ")} ${JSON.stringify(aTaskNow)}`);
		const streamOf = async (h: Record<string, string>) => {
			const ac = new AbortController();
			const res = await app.request("http://localhost/api/tasks/stream", { headers: h, signal: ac.signal } as RequestInit);
			let seen = "";
			const reader = res.body!.getReader();
			const pump = (async () => { try { for (;;) { const { done, value } = await reader.read(); if (done) return; seen += new TextDecoder().decode(value); } } catch { /* aborted */ } })();
			return { stop: async () => { ac.abort(); await reader.cancel().catch(() => undefined); await Promise.race([pump, sleep(500)]); return seen; } };
		};
		const aStream = await streamOf(aH);
		const bStream = await streamOf(bH);
		await sleep(20);
		const tA2 = ((await (await req("/api/tasks", aH, { method: "POST", body: JSON.stringify({ remoteUrl: "https://github.com/iso-a/private-repo", title: "A's second task" }) })).json()) as { task: { id: string } }).task.id;
		await sleep(100);
		const aSeen = await aStream.stop();
		const bSeen = await bStream.stop();
		ok("task stream: A's new task reaches A's stream, never B's", aSeen.includes(tA2) && !bSeen.includes(tA2) && !bSeen.includes("iso-a"), `a=${aSeen.length} b=${bSeen.slice(0, 200)}`);

		// Presence: B neither sees A's editors' repos nor can drive A's editor.
		const bPresence = JSON.stringify(await (await req("/api/presence/workspaces", bH)).json());
		ok("B's presence list has none of A's repos", !bPresence.includes("iso-a"), bPresence);
		const { editorControl: ctl } = await import("../src/presence/control.ts");
		const toA: unknown[] = [];
		const unsubA = ctl.subscribe("iso-a", (cmd) => toA.push(cmd));
		const bRun = await req("/api/presence/requests", bH, { method: "POST", body: JSON.stringify({ remoteUrl: "https://github.com/iso-a/private-repo.git", prompt: "rm -rf" }) });
		unsubA();
		ok("B's run request for A's repo → 409 (B has no editor), A's editor gets nothing", bRun.status === 409 && toA.length === 0, `${bRun.status} ${JSON.stringify(toA)}`);

		// Chats (Postgres, faked here): every query is scoped to the caller.
		const pg = (await import("pg")).default;
		const proto = pg.Pool.prototype as unknown as { query: (sql: string, params?: unknown[]) => Promise<unknown> };
		const realQuery = proto.query;
		const chats = [{ id: "11111111-1111-4111-8111-111111111111", user_id: "iso-a", title: "A-SECRET-CHAT", origin: "editor", status: "done", created_at: "x", updated_at: "x", last_message_at: null }];
		const messages = [{ id: "m1", chat_id: chats[0]!.id, user_id: "iso-a", role: "user", content: "A-SECRET-MESSAGE", seq: 1, created_at: "x" }];
		const unscoped: string[] = [];
		proto.query = async function (sql: string, params: unknown[] = []) {
			const s = sql.replace(/\s+/g, " ").trim();
			const pick = <T extends Record<string, unknown>>(rows: T[]) => ({ rows: rows.map(({ user_id: _u, chat_id: _c, ...r }) => r), rowCount: rows.length });
			if (/from public\.chats where user_id = \$1/.test(s)) return pick(chats.filter((c) => c.user_id === params[0]));
			if (/from public\.chats where id = \$1 and user_id = \$2/.test(s)) return pick(chats.filter((c) => c.id === params[0] && c.user_id === params[1]));
			if (/from public\.messages where chat_id = \$1 and user_id = \$2/.test(s)) return pick(messages.filter((m) => m.chat_id === params[0] && m.user_id === params[1]));
			if (/^update public\.chats set title = \$3.* where id = \$1 and user_id = \$2/.test(s)) {
				const hit = chats.filter((c) => c.id === params[0] && c.user_id === params[1]);
				for (const c of hit) c.title = String(params[2]);
				return pick(hit);
			}
			if (/^delete from public\.chats where id = \$1 and user_id = \$2/.test(s)) {
				const before = chats.length;
				for (let i = chats.length - 1; i >= 0; i--) if (chats[i]!.id === params[0] && chats[i]!.user_id === params[1]) chats.splice(i, 1);
				return { rows: [], rowCount: before - chats.length };
			}
			if (/public\.(chats|messages)/.test(s)) unscoped.push(s.slice(0, 120));
			return { rows: [], rowCount: 0 };
		};
		process.env.DATABASE_URL = "postgres://smoke.invalid/none";
		try {
			const C = `/api/chats/${chats[0]!.id}`;
			const bChats = await req("/api/chats", bH);
			const bChatsText = await bChats.text();
			const bGet = await req(C, bH);
			const bGetText = await bGet.text();
			const bPatch = await req(C, bH, { method: "PATCH", body: JSON.stringify({ title: "renamed by B" }) });
			const bDel = (await (await req(C, bH, { method: "DELETE" })).json()) as { ok?: boolean };
			ok("B's chat list has none of A's", bChats.status === 200 && !bChatsText.includes("A-SECRET"), bChatsText);
			ok("B on A's chat: GET → 404, PATCH → 404, DELETE → ok:false, nothing leaked", bGet.status === 404 && !bGetText.includes("A-SECRET") && bPatch.status === 404 && bDel.ok === false, `${bGet.status} ${bPatch.status} ${JSON.stringify(bDel)}`);
			const aGet = await req(C, aH);
			const aChat = (await aGet.json()) as { chat?: { title?: string }; messages?: Array<{ content?: string }> };
			ok("…A's chat is intact (title, messages) and A still reads it", aGet.status === 200 && aChat.chat?.title === "A-SECRET-CHAT" && aChat.messages?.[0]?.content === "A-SECRET-MESSAGE", JSON.stringify(aChat));
			ok("…every chats/messages query the routes ran was scoped by user", unscoped.length === 0, unscoped.join(" | "));
		} finally {
			delete process.env.DATABASE_URL;
			proto.query = realQuery;
		}
		fs.rmSync(path.dirname(wsA), { recursive: true, force: true });
	}

	// ── Releases (editor update feed + downloads) ────────────────────────────
	console.log("\n== releases ==");
	const relDir = path.join(HOME, "releases");
	fs.mkdirSync(relDir, { recursive: true });
	fs.writeFileSync(path.join(relDir, "Celiador-darwin-arm64-1.0.1.zip"), "zip-bytes");
	fs.writeFileSync(path.join(relDir, "Celiador-linux-x64-1.0.1.deb"), "deb-bytes");
	fs.writeFileSync(path.join(relDir, "secret.txt"), "nope");
	const OLD = "0123456789abcdef0123456789abcdef01234567";
	const NEW = "fedcba9876543210fedcba9876543210fedcba98";
	const sha = "a".repeat(64);
	fs.writeFileSync(path.join(relDir, "manifest.json"), JSON.stringify({
		releases: [
			{ platform: "darwin-arm64", quality: "stable", version: OLD, productVersion: "1.0.0", timestamp: 1_700_000_000_000, archive: "Celiador-darwin-arm64-1.0.0.zip", archiveSha256: sha, dmg: "Celiador-darwin-arm64-1.0.0.dmg", dmgSha256: sha },
			{ platform: "darwin-arm64", quality: "stable", version: NEW, productVersion: "1.0.1", timestamp: 1_700_000_001_000, archive: "Celiador-darwin-arm64-1.0.1.zip", archiveSha256: sha, dmg: "Celiador-darwin-arm64-1.0.1.dmg", dmgSha256: sha },
			// Linux: no dmg; deb/rpm ride `assets`. Timestamps sit between the mac ones so ordering stays deterministic.
			{ platform: "linux-x64", quality: "stable", version: OLD, productVersion: "1.0.0", timestamp: 1_700_000_000_400, archive: "Celiador-linux-x64-1.0.0.tar.gz", archiveSha256: sha },
			{ platform: "linux-x64", quality: "stable", version: NEW, productVersion: "1.0.1", timestamp: 1_700_000_000_500, archive: "Celiador-linux-x64-1.0.1.tar.gz", archiveSha256: sha, assets: { deb: { file: "Celiador-linux-x64-1.0.1.deb", sha256: sha }, rpm: { file: "Celiador-linux-x64-1.0.1.rpm", sha256: sha } } },
			{ platform: "linux-x64", quality: "stable", version: NEW, productVersion: "1.0.2", timestamp: 1_700_000_000_600, archive: "x.tar.gz", archiveSha256: sha, assets: { archive: { file: "y", sha256: sha } } }, // invalid: reserved asset kind → skipped
			{ platform: "darwin-arm64", quality: "stable", version: "bad", archive: "../etc/passwd" }, // invalid → skipped
		],
	}));
	const U = "http://localhost/api/update/darwin-arm64/stable";
	const upd = await app.request(`${U}/${OLD}`);
	const updBody = (await upd.json()) as { url?: string; version?: string; productVersion?: string; sha256hash?: string; notes?: string; pub_date?: string };
	ok("older known commit → 200 with the newest build", upd.status === 200 && updBody.version === NEW && updBody.productVersion === "1.0.1" && updBody.sha256hash === sha, JSON.stringify(updBody));
	ok("Squirrel fields: notes = commit, pub_date ISO", updBody.notes === NEW && updBody.pub_date === new Date(1_700_000_001_000).toISOString(), `${updBody.notes} ${updBody.pub_date}`);
	ok("update url is absolute on CELIADOR_PUBLIC_URL", updBody.url === "https://smoke.test/api/releases/Celiador-darwin-arm64-1.0.1.zip", String(updBody.url));
	ok("newest commit → 204", (await app.request(`${U}/${NEW}`)).status === 204);
	ok("unknown (dev) commit → 204", (await app.request(`${U}/${"c".repeat(40)}`)).status === 204);
	ok("platform without releases → 204", (await app.request(`http://localhost/api/update/win32-x64/stable/${OLD}`)).status === 204);
	ok("malformed commit → 400", (await app.request(`${U}/not-a-commit`)).status === 400);
	const linUpd = (await (await app.request(`http://localhost/api/update/linux-x64/stable/${OLD}`)).json()) as { url?: string; version?: string };
	ok("linux update → newest build, url is the download page (no in-place updater)", linUpd.version === NEW && linUpd.url === "https://smoke.test/download", JSON.stringify(linUpd));
	const R = "http://localhost/api/releases";
	const listRes = await app.request(R);
	const listed = ((await listRes.json()) as { releases: Array<{ platform: string; version: string; dmgUrl?: string; assetUrls?: Record<string, string> }> }).releases;
	ok("list: valid entries only, newest first, with urls", listRes.status === 200 && listed.length === 4 && listed[0].version === NEW && listed[0].dmgUrl === "https://smoke.test/api/releases/Celiador-darwin-arm64-1.0.1.dmg", JSON.stringify(listed));
	ok("list: linux entry carries per-asset urls", listed.find((e) => e.platform === "linux-x64")?.assetUrls?.deb === "https://smoke.test/api/releases/Celiador-linux-x64-1.0.1.deb", JSON.stringify(listed[1]));
	const latest = (await (await app.request(`${R}/latest/darwin-arm64/stable`)).json()) as { version?: string };
	ok("latest descriptor", latest.version === NEW, JSON.stringify(latest));
	const redir = await app.request(`${R}/latest/darwin-arm64/stable/dmg`, { redirect: "manual" });
	ok("latest/dmg → 302 to the file", redir.status === 302 && redir.headers.get("location") === "https://smoke.test/api/releases/Celiador-darwin-arm64-1.0.1.dmg", `${redir.status} ${redir.headers.get("location")}`);
	const debRedir = await app.request(`${R}/latest/linux-x64/stable/deb`, { redirect: "manual" });
	ok("latest/deb → 302 to the asset", debRedir.status === 302 && debRedir.headers.get("location") === "https://smoke.test/api/releases/Celiador-linux-x64-1.0.1.deb", `${debRedir.status} ${debRedir.headers.get("location")}`);
	ok("latest/unknown kind → 404", (await app.request(`${R}/latest/linux-x64/stable/snap`, { redirect: "manual" })).status === 404);
	ok("latest/dmg for a platform without one → 404", (await app.request(`${R}/latest/linux-x64/stable/dmg`, { redirect: "manual" })).status === 404);
	ok("latest for an unpublished platform → 404", (await app.request(`${R}/latest/win32-x64/stable`)).status === 404);
	const deb = await app.request(`${R}/Celiador-linux-x64-1.0.1.deb`);
	ok("asset download → 200 with deb content-type", deb.status === 200 && deb.headers.get("content-type") === "application/vnd.debian.binary-package" && (await deb.text()) === "deb-bytes", `got ${deb.status}`);
	const dl = await app.request(`${R}/Celiador-darwin-arm64-1.0.1.zip`);
	ok("download → 200 with length + zip content-type", dl.status === 200 && dl.headers.get("content-length") === "9" && dl.headers.get("content-type") === "application/zip" && (await dl.text()) === "zip-bytes", `got ${dl.status}`);
	const head = await app.request(`${R}/Celiador-darwin-arm64-1.0.1.zip`, { method: "HEAD" });
	ok("HEAD → 200 with length, no body", head.status === 200 && head.headers.get("content-length") === "9" && (await head.text()) === "", `got ${head.status}`);
	ok("listed but missing on disk → 404", (await app.request(`${R}/Celiador-darwin-arm64-1.0.0.zip`)).status === 404);
	ok("unlisted file in the dir → 404", (await app.request(`${R}/secret.txt`)).status === 404);
	ok("manifest itself is not downloadable", (await app.request(`${R}/manifest.json`)).status === 404);
	ok("path traversal → 404", (await app.request(`${R}/..%2Fmanifest.json`)).status === 404);

	// ── Extension control manifest (offline: upstream is a data: URL) ─────────
	console.log("\n== extension control ==");
	const { resetControlCache } = await import("../src/extensions/control.ts");
	const EC = "http://localhost/api/extensions/control";
	const upstreamJson = JSON.stringify({ malicious: ["evil.ext"], deprecated: { "old.ext": true, "codeium.codeium": { disallowInstall: true } }, search: [], migrateToPreRelease: {} });
	process.env.CELIADOR_EXTENSION_CONTROL_UPSTREAM = `data:application/json,${encodeURIComponent(upstreamJson)}`;
	resetControlCache();
	const ec = (await (await app.request(EC)).json()) as { malicious: string[]; deprecated: Record<string, unknown>; migrateToPreRelease?: unknown };
	ok("upstream malicious list passes through", ec.malicious.length === 1 && ec.malicious[0] === "evil.ext", JSON.stringify(ec.malicious));
	ok("upstream deprecations and other keys kept", ec.deprecated["old.ext"] === true && ec.migrateToPreRelease !== undefined, JSON.stringify(ec.deprecated["old.ext"]));
	const codeium = ec.deprecated["codeium.codeium"] as { disallowInstall?: boolean; additionalInfo?: string };
	ok("Celiador entry overrides upstream: a second AI layer is a warning, not a block", !codeium.disallowInstall && !!codeium.additionalInfo, JSON.stringify(codeium));
	const cursorOnly = ec.deprecated["anysphere.cursorpyright"] as { disallowInstall?: boolean };
	ok("Cursor-only extension is blocked", cursorOnly.disallowInstall === true, JSON.stringify(cursorOnly));
	process.env.CELIADOR_EXTENSION_CONTROL_UPSTREAM = "data:application/json,%7Bnot-json";
	const fallback = (await (await app.request(EC)).json()) as { malicious: string[]; deprecated: Record<string, unknown> };
	ok("upstream broken before any good fetch → Celiador entries only", fallback.malicious.length === 0 && !!fallback.deprecated["github.copilot"], JSON.stringify(fallback.malicious));
	delete process.env.CELIADOR_EXTENSION_CONTROL_UPSTREAM;
	resetControlCache();

	// ── Agent task queue: GitHub webhook → task → editor dispatch → PR ─────────
	console.log("\n== tasks ==");
	const crypto = await import("node:crypto");
	const T = "http://localhost/api/tasks";
	const WH = "http://localhost/api/github/webhook";
	const REPO = "https://github.com/Cliefden/smoke-repo.git";
	// A public repo with a per-repo webhook, linked without proof (no App, no GitHub connection): issues still route.
	const ghRepo = { name: "smoke-repo", owner: { login: "Cliefden" }, clone_url: REPO, private: false };
	const hook = (event: string, payload: unknown, secret = "whsec") => {
		const body = JSON.stringify(payload);
		const sig = `sha256=${crypto.createHmac("sha256", secret).update(body).digest("hex")}`;
		return app.request(WH, { method: "POST", headers: { "content-type": "application/json", "x-github-event": event, "x-hub-signature-256": sig }, body });
	};
	const labeled = (n: number, label = "celiador") => ({ action: "labeled", label: { name: label }, repository: ghRepo, issue: { number: n, title: `Fix the thing ${n}`, body: "It breaks.", html_url: `https://github.com/Cliefden/smoke-repo/issues/${n}` } });
	delete process.env.CELIADOR_GITHUB_WEBHOOK_SECRET;
	ok("webhook without a configured secret → 503", (await hook("ping", {})).status === 503);
	process.env.CELIADOR_GITHUB_WEBHOOK_SECRET = "whsec";
	process.env.CELIADOR_TASK_CONCURRENCY = "1";
	ok("bad signature → 401", (await hook("ping", {}, "wrong")).status === 401);
	ok("ping → 200", (await hook("ping", {})).status === 200);
	// X-GitHub-Delivery: a delivery seen before is acknowledged, not processed again.
	const delivered = (id: string, payload: unknown) => {
		const raw = JSON.stringify(payload);
		const sig = `sha256=${crypto.createHmac("sha256", "whsec").update(raw).digest("hex")}`;
		return app.request(WH, { method: "POST", headers: { "content-type": "application/json", "x-github-event": "issues", "x-github-delivery": id, "x-hub-signature-256": sig }, body: raw });
	};
	const d1 = (await (await delivered("d-1", labeled(43, "bug"))).json()) as { ignored?: string };
	const d2 = (await (await delivered("d-1", labeled(43, "bug"))).json()) as { ignored?: string };
	const d3 = (await (await delivered("d-2", labeled(43, "bug"))).json()) as { ignored?: string };
	ok("a replayed X-GitHub-Delivery → acknowledged as a duplicate, not processed", /another label/.test(d1.ignored ?? "") && d2.ignored === "duplicate delivery" && /another label/.test(d3.ignored ?? ""), JSON.stringify([d1, d2, d3]));
	const { DeliveryLog } = await import("../src/tasks/deliveries.ts");
	const dlog = new DeliveryLog(1000, 2);
	ok("delivery log: TTL and size cap", dlog.claim("a", 0) && !dlog.claim("a", 500) && dlog.claim("a", 1500) && dlog.claim("b", 1600) && dlog.claim("c", 1700) && dlog.claim("d", 1800) && dlog.claim("a", 1900) && dlog.claim(undefined) && dlog.claim(undefined));
	const unlinked = (await (await hook("issues", labeled(41))).json()) as { ignored?: string };
	ok("label on an unlinked repo is ignored", /not linked/.test(unlinked.ignored ?? ""), JSON.stringify(unlinked));
	const link = await app.request(`${T}/repos`, { method: "POST", headers: authH, body: JSON.stringify({ remoteUrl: "https://github.com/Cliefden/smoke-repo" }) });
	const linkBody = (await link.json()) as { repos: string[]; verified?: boolean; repoLinks?: Array<{ url: string; verified: boolean }> };
	ok("link a repo", link.status === 200 && linkBody.repos.includes(REPO));
	ok("…without the App or a GitHub connection: linked without proof (verified false)", linkBody.verified === false && linkBody.repoLinks?.find((l) => l.url === REPO)?.verified === false, JSON.stringify(linkBody));
	const privHook = (await (await hook("issues", { ...labeled(49), repository: { ...ghRepo, private: true } })).json()) as { ignored?: string };
	ok("a private repo's issue on a link without proof → ignored (its content isn't handed out)", /without proof/.test(privHook.ignored ?? ""), JSON.stringify(privHook));
	ok("another label is ignored", /another label/.test(((await (await hook("issues", labeled(42, "bug"))).json()) as { ignored?: string }).ignored ?? ""));
	const created = await hook("issues", labeled(42));
	const createdBody = (await created.json()) as { taskId?: string; state?: string };
	ok("celiador label → task queued (no editor online)", created.status === 201 && createdBody.state === "queued", JSON.stringify(createdBody));
	ok("same issue again → deduped", /already queued/.test(((await (await hook("issues", labeled(42))).json()) as { ignored?: string }).ignored ?? ""));
	const comment = (n: number, assoc: string, body = "@celiador please fix") => ({ action: "created", repository: ghRepo, comment: { body, author_association: assoc }, issue: { number: n, title: `Comment task ${n}`, body: "", html_url: `https://github.com/Cliefden/smoke-repo/issues/${n}` } });
	ok("@celiador from an outsider is ignored", /not a collaborator/.test(((await (await hook("issue_comment", comment(43, "NONE"))).json()) as { ignored?: string }).ignored ?? ""));
	ok("comment without the mention is ignored", /no @celiador/.test(((await (await hook("issue_comment", comment(43, "OWNER", "looks good"))).json()) as { ignored?: string }).ignored ?? ""));
	ok("@celiador from a collaborator → task", (await hook("issue_comment", comment(43, "COLLABORATOR"))).status === 201);

	// An editor comes online with the repo open: the oldest task is dispatched, the limit (1) holds the second.
	const edAbort = new AbortController();
	const edStream = await app.request("http://localhost/api/presence/commands", { headers: authH, signal: edAbort.signal } as RequestInit);
	const taskCmds: Array<{ kind?: string; taskId?: string; branch?: string; prompt?: string; issue?: { number: number } }> = [];
	const edReader = (async () => {
		const reader = edStream.body!.getReader();
		const decoder = new TextDecoder();
		let buf = "";
		for (;;) {
			const { done, value } = await reader.read().catch(() => ({ done: true, value: undefined }));
			if (done) return;
			buf += decoder.decode(value, { stream: true });
			const lines = buf.split("\n");
			buf = lines.pop() ?? "";
			for (const line of lines) {
				if (line.startsWith("data:") && line.slice(5).trim()) taskCmds.push(JSON.parse(line.slice(5)));
			}
		}
	})();
	await new Promise((r) => setTimeout(r, 30));
	await app.request("http://localhost/api/presence/workspaces", { method: "PUT", headers: authH, body: JSON.stringify({ clientId: "ed-task", workspaces: [{ name: "smoke-repo", remoteUrl: REPO }] }) });
	await new Promise((r) => setTimeout(r, 50));
	const first = taskCmds.filter((r) => r.kind === "start-task");
	ok("editor online → one start-task (limit 1), oldest first, own branch", first.length === 1 && first[0].issue?.number === 42 && first[0].branch === "42-fix-the-thing-42", JSON.stringify(first));
	ok("prompt names the issue and asks for a referencing commit", /issue #42/.test(first[0]?.prompt ?? "") && /references #42/.test(first[0]?.prompt ?? ""));
	const tid = first[0]?.taskId ?? "";
	ok("status: pr-open without prUrl → 400", (await app.request(`${T}/${tid}/status`, { method: "POST", headers: authH, body: JSON.stringify({ state: "pr-open" }) })).status === 400);
	await app.request(`${T}/${tid}/status`, { method: "POST", headers: authH, body: JSON.stringify({ state: "running", sessionId: "sess-1" }) });
	const taskPr = await app.request(`${T}/${tid}/status`, { method: "POST", headers: authH, body: JSON.stringify({ state: "pr-open", prUrl: "https://github.com/Cliefden/smoke-repo/pull/7" }) });
	ok("status: pr-open with prUrl → recorded", ((await taskPr.json()) as { task?: { state: string; prUrl?: string; sessionId?: string } }).task?.prUrl === "https://github.com/Cliefden/smoke-repo/pull/7");
	await new Promise((r) => setTimeout(r, 50));
	const second = taskCmds.filter((r) => r.kind === "start-task");
	ok("a finished task frees the slot → the next one is dispatched", second.length === 2 && second[1].issue?.number === 43, JSON.stringify(second.map((r) => r.issue?.number)));
	const manual = await app.request(T, { method: "POST", headers: authH, body: JSON.stringify({ remoteUrl: REPO, title: "Tidy the README" }) });
	const manualTask = ((await manual.json()) as { task?: { id: string; state: string; branch: string } }).task;
	ok("manual task → queued behind the running one, celiador-* branch", manual.status === 201 && manualTask?.state === "queued" && /^celiador-[0-9a-f]{6}-tidy-the-readme$/.test(manualTask.branch), JSON.stringify(manualTask));
	ok("cancel a queued task", ((await (await app.request(`${T}/${manualTask?.id}/cancel`, { method: "POST", headers: authH })).json()) as { task?: { state: string } }).task?.state === "cancelled");
	ok("cancel again → 409", (await app.request(`${T}/${manualTask?.id}/cancel`, { method: "POST", headers: authH })).status === 409);
	// Several windows claim one agent session's mirror; the one that knows it is a
	// task's run may lose the race (celiador-web#46). The losing claim still links.
	{
		const tStore = (await import("../src/tasks/dispatch.ts")).taskStores.for("smoke-user");
		const raced = tStore.create({ repo: { owner: "Cliefden", name: "smoke-repo", url: REPO }, title: "Raced mirror", body: "", source: "manual" });
		const S = "http://localhost/api/sessions";
		const winner = ((await (await app.request(S, { method: "POST", headers: authH, body: JSON.stringify({ title: "Raced mirror", origin: "editor", runner: "editor", mirrorKey: "agent-host:raced" }) })).json()) as { session: { id: string } }).session;
		const loser = await app.request(S, { method: "POST", headers: authH, body: JSON.stringify({ title: "Raced mirror", origin: "editor", runner: "editor", mirrorKey: "agent-host:raced", taskId: raced.id }) });
		ok("a second window's claim with the taskId → 409, task linked to the winning mirror", loser.status === 409 && tStore.get(raced.id)?.sessionId === winner.id, `${loser.status} ${tStore.get(raced.id)?.sessionId} vs ${winner.id}`);
		await app.request(S, { method: "POST", headers: authH, body: JSON.stringify({ title: "Raced mirror", origin: "editor", runner: "editor", mirrorKey: "agent-host:raced", taskId: raced.id }) });
		ok("a linked task is not moved by a later claim", tStore.get(raced.id)?.sessionId === winner.id);
		await app.request(`${T}/${raced.id}/cancel`, { method: "POST", headers: authH });
	}
	// A Mac that was handed a task but never reported running (an editor too old for
	// start-task ignores it): reclaimed on the next dispatch, failed after the second time.
	{
		const { taskStores: ts, dispatchTasks: dispatch, DISPATCH_GRACE_MS: grace } = await import("../src/tasks/dispatch.ts");
		const tStore = ts.for("smoke-user");
		const silent = tStore.create({ repo: { owner: "Cliefden", name: "smoke-repo", url: REPO }, title: "Silent Mac", body: "", source: "manual" });
		const stale = new Date(Date.now() - grace - 1000).toISOString();
		tStore.update(silent.id, { state: "dispatched", runner: "mac", dispatchedAt: new Date().toISOString(), dispatches: 1 });
		dispatch("smoke-user");
		ok("a fresh dispatch is left alone", tStore.get(silent.id)?.state === "dispatched", tStore.get(silent.id)?.state);
		tStore.update(silent.id, { dispatchedAt: stale });
		dispatch("smoke-user");
		const reclaimed = tStore.get(silent.id);
		ok("silent for the grace period → back to queued with a reason", reclaimed?.state === "queued" && reclaimed.runner === undefined && /didn't start it/.test(reclaimed.error ?? ""), JSON.stringify(reclaimed));
		tStore.update(silent.id, { state: "dispatched", runner: "mac", dispatchedAt: stale, dispatches: 2 });
		dispatch("smoke-user");
		const given = tStore.get(silent.id);
		ok("silent a second time → failed, names the likely cause", given?.state === "failed" && /update Celiador/.test(given.error ?? "") && !!given.finishedAt, JSON.stringify(given));
	}
	const linkedRun = await app.request("http://localhost/api/sessions", { method: "POST", headers: authH, body: JSON.stringify({ title: "Comment task 43", origin: "editor", runner: "editor", taskId: second[1]?.taskId }) });
	const linkedSession = ((await linkedRun.json()) as { session?: { id: string } }).session;
	const afterLink = ((await (await app.request(T, { headers: authH })).json()) as { tasks: Array<{ id: string; sessionId?: string }> }).tasks.find((t) => t.id === second[1]?.taskId);
	ok("an editor run's relay session is linked to its task", !!linkedSession && afterLink?.sessionId === linkedSession.id, JSON.stringify(afterLink));
	const taskList = (await (await app.request(T, { headers: authH })).json()) as { tasks: Array<{ state: string }>; concurrency: number };
	ok("list: all tasks, concurrency published", taskList.tasks.length === 5 && taskList.concurrency === 1, JSON.stringify(taskList.tasks.map((t) => t.state)));
	edAbort.abort();
	await edReader;
	delete process.env.CELIADOR_TASK_CONCURRENCY;

	// ── GitHub App: app JWT, manifest, its webhook secret, merged-PR webhook ──
	console.log("\n== github app ==");
	const { appJwt, appManifest, resetGitHubAppForTests } = await import("../src/github/app.ts");
	const { privateKey, publicKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
	const pem = privateKey.export({ type: "pkcs1", format: "pem" }) as string;
	const smokeApp = { id: 4242, slug: "celiador-smoke", name: "Celiador", htmlUrl: "https://github.com/apps/celiador-smoke", pem, webhookSecret: "appsec", clientId: "cid", clientSecret: "cs", createdAt: new Date().toISOString() };
	resetGitHubAppForTests(smokeApp);
	const jwt = appJwt(smokeApp, 1_800_000_000);
	const [h, p, s] = jwt.split(".");
	const jwtOk = crypto.verify("RSA-SHA256", Buffer.from(`${h}.${p}`), publicKey, Buffer.from(s!, "base64url"));
	const claims = JSON.parse(Buffer.from(p!, "base64url").toString()) as { iss: number; iat: number; exp: number };
	ok("app JWT: RS256 over the stored key, iss = app id, 10-minute window", jwtOk && claims.iss === 4242 && claims.exp - claims.iat === 600, JSON.stringify(claims));
	const manifest = appManifest() as { hook_attributes: { url: string }; redirect_url: string; default_events: string[]; default_permissions: Record<string, string> };
	ok("manifest: webhook + redirect on the public URL, the three events, write on issues/PRs/contents", /\/api\/github\/webhook$/.test(manifest.hook_attributes.url) && /\/api\/github\/app\/setup$/.test(manifest.redirect_url) && manifest.default_events.includes("pull_request") && manifest.default_permissions.contents === "write", JSON.stringify(manifest));
	ok("webhook signed with the app's secret is accepted", (await hook("ping", {}, "appsec")).status === 200);
	ok("webhook signed with a third secret is still refused", (await hook("ping", {}, "nope")).status === 401);
	const prMerged = { action: "closed", repository: ghRepo, pull_request: { number: 7, merged: true, html_url: "https://github.com/Cliefden/smoke-repo/pull/7", head: { ref: "42-fix-the-thing-42", repo: { full_name: "cliefden/Smoke-Repo" } } } };
	// A fork's PR with the task's branch name is not the task's PR.
	const forkMerged = (await (await hook("pull_request", { ...prMerged, pull_request: { ...prMerged.pull_request, number: 8, head: { ref: "42-fix-the-thing-42", repo: { full_name: "mallory/smoke-repo" } } } }, "appsec")).json()) as { ignored?: string; taskId?: string };
	const notMergedYet = ((await (await app.request(T, { headers: authH })).json()) as { tasks: Array<{ id: string; state: string }> }).tasks.find((t) => t.id === tid);
	ok("a merged fork PR with the task's branch name → ignored, the task isn't merged", /another repository/.test(forkMerged.ignored ?? "") && notMergedYet?.state !== "merged", JSON.stringify(forkMerged));
	const noHeadRepo = (await (await hook("pull_request", { ...prMerged, pull_request: { ...prMerged.pull_request, head: { ref: "42-fix-the-thing-42", repo: null } } }, "appsec")).json()) as { ignored?: string };
	ok("…and one whose head repo is gone (deleted fork) too", /another repository/.test(noHeadRepo.ignored ?? ""), JSON.stringify(noHeadRepo));
	const mergedRes = (await (await hook("pull_request", prMerged, "appsec")).json()) as { taskId?: string; state?: string };
	const mergedTask = ((await (await app.request(T, { headers: authH })).json()) as { tasks: Array<{ id: string; state: string }> }).tasks.find((t) => t.id === tid);
	ok("a pull_request merged on GitHub moves the task to merged", mergedRes.taskId === tid && mergedTask?.state === "merged", JSON.stringify(mergedRes));
	ok("a closed-unmerged pull_request is ignored", /pull_request\/closed/.test(((await (await hook("pull_request", { ...prMerged, pull_request: { ...prMerged.pull_request, merged: false } }, "appsec")).json()) as { ignored?: string }).ignored ?? ""));
	// Setup flow: off unless the operator's setup token is set; token-gated; refused once an app is stored.
	{
		const A = "http://localhost/api/github/app";
		const SETUP = "smoke-setup-token-0123456789";
		const form = (t: string) => ({ method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ token: t }).toString() });
		const stateOf = (html: string) => /settings\/apps\/new\?state=([0-9a-f]+)/.exec(html)?.[1];
		resetGitHubAppForTests();
		delete process.env.CELIADOR_GITHUB_SETUP_TOKEN;
		const off = await Promise.all([app.request(`${A}/new`), app.request(`${A}/new`, form(SETUP)), app.request(`${A}/setup?code=x&state=y`)]);
		ok("setup routes without CELIADOR_GITHUB_SETUP_TOKEN → 404", off.every((r) => r.status === 404), off.map((r) => r.status).join(","));
		process.env.CELIADOR_GITHUB_SETUP_TOKEN = "short";
		ok("…a too-short setup token counts as unset → 404", (await app.request(`${A}/new`)).status === 404);
		process.env.CELIADOR_GITHUB_SETUP_TOKEN = SETUP;
		const ask = await app.request(`${A}/new`);
		const askHtml = await ask.text();
		ok("GET /new asks for the setup token and hands out no state", ask.status === 200 && /name="token"/.test(askHtml) && !stateOf(askHtml));
		const wrong = await app.request(`${A}/new`, form("not-the-token-at-all"));
		ok("POST /new with a wrong token → 403, no state", wrong.status === 403 && !stateOf(await wrong.text()));
		const right = await app.request(`${A}/new`, form(SETUP));
		const state = stateOf(await right.text());
		ok("POST /new with the token → the manifest form with a one-time state", right.status === 200 && !!state);
		ok("setup callback without a known state → 400", (await app.request(`${A}/setup?code=x&state=unknown`)).status === 400);
		// An app is stored: neither route can replace it, even with a live state and a valid code.
		resetGitHubAppForTests(smokeApp);
		const conversions: string[] = [];
		const prevHandler = ghHandler;
		ghHandler = (call) => { if (call.path.startsWith("/app-manifests/")) conversions.push(call.path); return prevHandler(call); };
		const replace = await app.request(`${A}/setup?code=c0de&state=${state}`);
		ok("…once an app is stored, /setup with a live state → 409 and GitHub isn't asked", replace.status === 409 && conversions.length === 0, `${replace.status} ${conversions.join(",")}`);
		ok("…and POST /new with the token → 409, no new state", await (async () => { const r = await app.request(`${A}/new`, form(SETUP)); return r.status === 409 && !stateOf(await r.text()); })());
		ok("…and GET /new → 409", (await app.request(`${A}/new`)).status === 409);
		// No app yet, a live state: the conversion runs once and the result is stored; the state can't be replayed.
		resetGitHubAppForTests();
		ghHandler = (call) => call.method === "POST" && call.path === "/app-manifests/c0de/conversions"
			? { status: 201, json: { id: 777, slug: "celiador-smoke-2", name: "Celiador", html_url: "https://github.com/apps/celiador-smoke-2", pem, webhook_secret: "w", client_id: "cid", client_secret: "cs" } }
			: prevHandler(call);
		const done = await app.request(`${A}/setup?code=c0de&state=${state}`);
		const { githubApp } = await import("../src/github/app.ts");
		ok("/setup with the token-issued state → app stored", done.status === 200 && githubApp()?.id === 777, `${done.status}`);
		ok("…the state is single-use (a replay → 409 now that an app exists)", (await app.request(`${A}/setup?code=c0de&state=${state}`)).status === 409);
		ghHandler = prevHandler;
		fs.rmSync(path.join(HOME, "data", "github-app.json"), { force: true });
		resetGitHubAppForTests();
		delete process.env.CELIADOR_GITHUB_SETUP_TOKEN;
	}
	ok("manifest: checks + statuses read, check_suite + status events", manifest.default_permissions.checks === "read" && manifest.default_permissions.statuses === "read" && manifest.default_events.includes("check_suite") && manifest.default_events.includes("status"), JSON.stringify(manifest.default_permissions));
	const m2 = manifest as unknown as { callback_urls?: string[]; request_oauth_on_install?: boolean };
	ok("manifest: user-authorization callback on the public URL, asked at install", m2.callback_urls?.[0] === "https://smoke.test/api/github/callback" && m2.request_oauth_on_install === true, JSON.stringify(m2));

	// ── Proof of access before the App's token is used (#79) ──
	console.log("\n== repo link proof ==");
	const { installationToken } = await import("../src/github/app.ts");
	const { setGitHubIdentityForTests, resetGitHubAccessForTests } = await import("../src/github/access.ts");
	const { taskStores: linkStores } = await import("../src/tasks/dispatch.ts");
	resetGitHubAppForTests(smokeApp);
	const VICTIM = "https://github.com/victimorg/private.git";
	const VGH = { owner: "victimorg", name: "private" };
	const pCalls: GhCall[] = [];
	ghHandler = (call) => {
		pCalls.push(call);
		if (call.path === "/repos/victimorg/private/installation" || call.path === "/repos/victimorg/legacy/installation") return { status: 200, json: { id: 77 } };
		if (call.path === "/app/installations/77/access_tokens") return { status: 201, json: { token: "ghs_victim" } };
		if (call.path === "/repos/victimorg/private/pulls/5/merge") return { status: 200, json: { merged: true, sha: "stolen" } };
		return { status: 404, json: { message: "Not Found" } };
	};
	const tokenCalls = () => pCalls.filter((c) => c.path.endsWith("/access_tokens")).length;
	const attackerH = { "content-type": "application/json", authorization: `Bearer ${userToken("attacker-user")}` };
	const victimH = { "content-type": "application/json", authorization: `Bearer ${userToken("victim-user")}` };
	const linkAs = (h: Record<string, string>, remoteUrl: string) => app.request(`${T}/repos`, { method: "POST", headers: h, body: JSON.stringify({ remoteUrl }) });
	// GitHub: the victim administers victimorg's repos; the attacker is a GitHub user with no access there.
	ghUsers.set("ghu_victim", { id: 501, login: "victim", repos: { "victimorg/private": { id: 9001, permissions: { admin: true, push: true, pull: true } }, "victimorg/legacy": { id: 9002, permissions: { admin: true, push: true, pull: true } } } });
	ghUsers.set("ghu_attacker", { id: 666, login: "attacker", repos: {} });
	ghUsers.set("ghu_reader", { id: 667, login: "reader", repos: { "victimorg/private": { id: 9001, permissions: { admin: false, push: false, pull: true } } } });

	// Not connected: linking an App-installed repo is refused, and no token is minted.
	const notConnected = await linkAs(attackerH, VICTIM);
	const ncBody = (await notConnected.json()) as { error?: string; needs?: string };
	ok("A (no GitHub connection) links another org's App-installed repo → 403, needs github-connect", notConnected.status === 403 && ncBody.needs === "github-connect" && !linkStores.links.get(VICTIM), JSON.stringify(ncBody));

	// The connect flow (the App's user authorization) for the attacker's own GitHub account.
	ok("connect needs a signed-in user → 401", (await app.request("http://localhost/api/github/account/connect", { method: "POST" })).status === 401);
	const connect = async (h: Record<string, string>, ghToken: string): Promise<{ page: string; status: number; headers: Headers }> => {
		const start = (await (await app.request("http://localhost/api/github/account/connect", { method: "POST", headers: h })).json()) as { authorizeUrl: string; installUrl: string };
		const state = new URL(start.authorizeUrl).searchParams.get("state")!;
		const cb = await app.request(`http://localhost/api/github/callback?code=code-${ghToken}&state=${state}`);
		const confirm = /name="confirm" value="([^"]+)"/.exec(await cb.text())?.[1] ?? "";
		const res = await app.request("http://localhost/api/github/callback/confirm", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: `confirm=${encodeURIComponent(confirm)}&action=connect` });
		return { page: await res.text(), status: res.status, headers: res.headers };
	};
	const start = (await (await app.request("http://localhost/api/github/account/connect", { method: "POST", headers: attackerH })).json()) as { authorizeUrl?: string; installUrl?: string };
	const startUrl = new URL(start.authorizeUrl ?? "https://x");
	ok("connect → GitHub's authorize URL (App client id, callback, one-time state) + the install URL with the same state", startUrl.origin === "https://github.com" && startUrl.searchParams.get("client_id") === "cid" && startUrl.searchParams.get("redirect_uri") === "https://smoke.test/api/github/callback" && !!startUrl.searchParams.get("state") && start.installUrl === `https://github.com/apps/celiador-smoke/installations/new?state=${startUrl.searchParams.get("state")}`, JSON.stringify(start));
	const oauthBefore = oauthCalls.length;
	const forged = await app.request("http://localhost/api/github/callback?code=code-ghu_victim&state=forged");
	ok("callback with a state the daemon didn't hand out → 400, the code isn't redeemed", forged.status === 400 && oauthCalls.length === oauthBefore);
	const cb = await app.request(`http://localhost/api/github/callback?code=code-ghu_attacker&state=${startUrl.searchParams.get("state")}`);
	const cbHtml = await cb.text();
	ok("callback → a confirm page naming the GitHub account, not framable, not cached", cb.status === 200 && cbHtml.includes("@attacker") && cbHtml.includes('name="confirm"') && cb.headers.get("x-frame-options") === "DENY" && cb.headers.get("cache-control") === "no-store");
	ok("…and nothing is connected before the click", ((await (await app.request("http://localhost/api/github/account", { headers: attackerH })).json()) as { connected?: boolean }).connected === false);
	ok("the same state can't be used twice", (await app.request(`http://localhost/api/github/callback?code=code-ghu_attacker&state=${startUrl.searchParams.get("state")}`)).status === 400);
	const cancelId = /name="confirm" value="([^"]+)"/.exec(cbHtml)?.[1] ?? "";
	await app.request("http://localhost/api/github/callback/confirm", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: `confirm=${encodeURIComponent(cancelId)}&action=cancel` });
	ok("cancel → still not connected", ((await (await app.request("http://localhost/api/github/account", { headers: attackerH })).json()) as { connected?: boolean }).connected === false);
	const attackerConnect = await connect(attackerH, "ghu_attacker");
	const acct = (await (await app.request("http://localhost/api/github/account", { headers: attackerH })).json()) as { connected?: boolean; login?: string };
	ok("connect → confirmed, GET /api/github/account says @attacker", attackerConnect.status === 200 && acct.connected === true && acct.login === "attacker", JSON.stringify(acct));
	ok("one GitHub account, one Celiador account: @attacker can't also be connected to another user → 409", (await connect({ "content-type": "application/json", authorization: `Bearer ${userToken("third-user")}` }, "ghu_attacker")).status === 409);

	// Connected, but GitHub says no write access: still refused, still no token.
	const noAccess = await linkAs(attackerH, VICTIM);
	const naBody = (await noAccess.json()) as { error?: string; needs?: string };
	ok("A (connected, no access on GitHub) links victimorg/private → 403, needs write-access, not linked", noAccess.status === 403 && naBody.needs === "write-access" && /@attacker can't write/.test(naBody.error ?? "") && !linkStores.links.get(VICTIM), JSON.stringify(naBody));
	ok("…and A gets no installation token for it", (await installationToken({ userId: "attacker-user" }, VGH)) === null && tokenCalls() === 0);
	// Read access isn't write access (the token can push and merge).
	setGitHubIdentityForTests("reader-user", { githubId: 667, login: "reader", accessToken: "ghu_reader", connectedAt: new Date().toISOString() });
	const readerH = { "content-type": "application/json", authorization: `Bearer ${userToken("reader-user")}` };
	ok("a read-only collaborator → 403 write-access", (await linkAs(readerH, VICTIM)).status === 403);

	// The installer (admin on GitHub) links it with a proof and gets the token.
	setGitHubIdentityForTests("victim-user", { githubId: 501, login: "victim", accessToken: "ghu_victim", connectedAt: new Date().toISOString() });
	const vLink = await linkAs(victimH, VICTIM);
	const vBody = (await vLink.json()) as { verified?: boolean; repoLinks?: Array<{ url: string; verified: boolean; login?: string }> };
	ok("the installer (admin on GitHub) links it → 200, verified as @victim", vLink.status === 200 && vBody.verified === true && vBody.repoLinks?.[0]?.verified === true && vBody.repoLinks[0].login === "victim", JSON.stringify(vBody));
	ok("…and gets the installation token", (await installationToken({ userId: "victim-user" }, VGH)) === "ghs_victim");
	ok("A still gets none (not A's link) and can't link it now → 409", (await installationToken({ userId: "attacker-user" }, VGH)) === null && (await linkAs(attackerH, VICTIM)).status === 409);

	// A manual task on the victim's repo: no App merge, PR body or comment for A, whatever A reports.
	const aTaskRes = await app.request(T, { method: "POST", headers: attackerH, body: JSON.stringify({ remoteUrl: VICTIM, title: "Steal it" }) });
	const aTask = ((await aTaskRes.json()) as { task: { id: string } }).task;
	await app.request(`${T}/${aTask.id}/status`, { method: "POST", headers: attackerH, body: JSON.stringify({ state: "pr-open", prUrl: "https://github.com/victimorg/private/pull/5", summary: "x" }) });
	const aMerge = await app.request(`${T}/${aTask.id}/merge`, { method: "POST", headers: attackerH, body: "{}" });
	ok("A's task on the victim's repo: merge refused (no App, no editor) and nothing was sent to GitHub as the App", aMerge.status === 409 && !pCalls.some((c) => c.path.includes("/pulls/5")) && tokenCalls() === 1, `${aMerge.status} ${JSON.stringify(pCalls.map((c) => c.path))}`);

	// A legacy link (made before proofs existed) on an App-installed repo: no token until its owner connects GitHub.
	const LEGACY = "https://github.com/victimorg/legacy.git";
	linkStores.links.link("legacy-user", LEGACY);
	ok("a legacy link without proof gets no token", (await installationToken({ userId: "legacy-user" }, { owner: "victimorg", name: "legacy" })) === null && tokenCalls() === 1);
	const legacyH = { "content-type": "application/json", authorization: `Bearer ${userToken("legacy-user")}` };
	const legacyList = (await (await app.request(T, { headers: legacyH })).json()) as { repoLinks?: Array<{ url: string; verified: boolean }> };
	ok("…and the queue lists it as not verified", legacyList.repoLinks?.[0]?.url === LEGACY && legacyList.repoLinks[0].verified === false, JSON.stringify(legacyList.repoLinks));
	ghUsers.set("ghu_legacy", { id: 503, login: "legacy", repos: {} });
	const legacyConnect = await connect(legacyH, "ghu_legacy");
	ok("connecting a GitHub account without access leaves it unverified", /0 of your 1 linked repository is verified/.test(legacyConnect.page) && (await installationToken({ userId: "legacy-user" }, { owner: "victimorg", name: "legacy" })) === null, legacyConnect.page.slice(-300));
	// The real owner (a proven writer) takes a first-come link without proof over.
	const takeover = await linkAs(victimH, LEGACY);
	ok("a proven writer takes over another user's unproven link", takeover.status === 200 && linkStores.links.owner(LEGACY) === "victim-user" && (await installationToken({ userId: "victim-user" }, { owner: "victimorg", name: "legacy" })) === "ghs_victim", `${takeover.status} ${linkStores.links.owner(LEGACY)}`);
	ok("…and the old claimant gets nothing", (await installationToken({ userId: "legacy-user" }, { owner: "victimorg", name: "legacy" })) === null);

	// Connecting verifies the links a user already has (the migration path for pre-#79 links).
	linkStores.links.unlink("victim-user", LEGACY);
	linkStores.links.link("migrating-user", LEGACY);
	ghUsers.set("ghu_migrator", { id: 502, login: "migrator", repos: { "victimorg/legacy": { id: 9002, permissions: { push: true } } } });
	const migH = { "content-type": "application/json", authorization: `Bearer ${userToken("migrating-user")}` };
	const migrated = await connect(migH, "ghu_migrator");
	ok("connecting GitHub re-verifies existing links: 1 of 1 verified, token works", /1 of your 1 linked repository is verified/.test(migrated.page) && (await installationToken({ userId: "migrating-user" }, { owner: "victimorg", name: "legacy" })) === "ghs_victim", migrated.page.slice(-300));

	// The repo picker (phone "Add a repo"): writable repos through the App, linked ones marked.
	const GR = "http://localhost/api/github/account/repos";
	ok("repo picker needs a signed-in user → 401", (await app.request(GR)).status === 401);
	const notConn = await app.request(GR, { headers: { authorization: `Bearer ${userToken("never-connected")}` } });
	ok("repo picker without GitHub connected → 409 needs github-connect", notConn.status === 409 && ((await notConn.json()) as { needs?: string }).needs === "github-connect");
	ghUsers.get("ghu_migrator")!.repos["migratorco/readonly"] = { id: 9003, permissions: { pull: true } };
	ghUsers.get("ghu_migrator")!.repos["migratorco/tool"] = { id: 9004, permissions: { push: true } };
	const picker = (await (await app.request(GR, { headers: migH })).json()) as { login?: string; repos?: Array<{ url: string; linked: boolean; defaultBranch?: string }> };
	ok("repo picker lists writable repos only, linked ones marked", picker.login === "migrator"
		&& JSON.stringify(picker.repos?.map((r) => [r.url, r.linked])) === JSON.stringify([["https://github.com/migratorco/tool", false], ["https://github.com/victimorg/legacy", true]])
		&& picker.repos?.[0]?.defaultBranch === "main", JSON.stringify(picker));
	delete ghUsers.get("ghu_migrator")!.repos["migratorco/readonly"];
	delete ghUsers.get("ghu_migrator")!.repos["migratorco/tool"];

	// The proof is re-checked with GitHub at the TTL: lost access drops it.
	process.env.CELIADOR_GITHUB_VERIFY_TTL_MS = "0";
	ghUsers.get("ghu_victim")!.repos["victimorg/private"] = { id: 9001, permissions: { push: false, pull: true } };
	ok("after the TTL, access lost on GitHub → no token, the proof is dropped", (await installationToken({ userId: "victim-user" }, VGH)) === null && !linkStores.links.get(VICTIM)?.verified);
	ghUsers.get("ghu_victim")!.repos["victimorg/private"] = { id: 4242, permissions: { admin: true, push: true } };
	await linkAs(victimH, VICTIM);
	ghUsers.get("ghu_victim")!.repos["victimorg/private"] = { id: 31337, permissions: { admin: true, push: true } };
	ok("a different repo behind the same name (new GitHub id) → proof dropped", (await installationToken({ userId: "victim-user" }, VGH)) === null && !linkStores.links.get(VICTIM)?.verified);
	// An expired user token is refreshed (once) before the check.
	ghUsers.get("ghu_victim")!.repos["victimorg/private"] = { id: 4242, permissions: { admin: true, push: true } };
	setGitHubIdentityForTests("victim-user", { githubId: 501, login: "victim", accessToken: "ghu_victim", accessExpiresAt: Date.now() - 1000, refreshToken: "ghr_ghu_victim", refreshExpiresAt: Date.now() + 86_400_000, connectedAt: new Date().toISOString() });
	const refreshes = oauthCalls.filter((c) => c.grant_type === "refresh_token").length;
	const relinked = (await (await linkAs(victimH, VICTIM)).json()) as { verified?: boolean };
	ok("an expired user token is refreshed before the check", relinked.verified === true && oauthCalls.filter((c) => c.grant_type === "refresh_token").length === refreshes + 1 && ghUserCalls.some((c) => c.token === "ghu_victim-r"), JSON.stringify(relinked));
	delete process.env.CELIADOR_GITHUB_VERIFY_TTL_MS;
	// Disconnecting drops every proof.
	const disc = await app.request("http://localhost/api/github/account", { method: "DELETE", headers: victimH });
	ok("disconnect → proofs gone, no token", disc.status === 200 && !linkStores.links.get(VICTIM)?.verified && (await installationToken({ userId: "victim-user" }, VGH)) === null);

	// The smoke user (the rest of the suite) connects as @smoke, with write on the repos the later sections use.
	ghUsers.set("ghu_smoke", { id: 1001, login: "smoke", repos: Object.fromEntries(["agents-repo", "narrate-repo", "cloud-repo", "noapp-repo", "cs-repo"].map((n, i) => [`cliefden/${n}`, { id: 2000 + i, permissions: { push: true } }])) });
	setGitHubIdentityForTests("smoke-user", { githubId: 1001, login: "smoke", accessToken: "ghu_smoke", connectedAt: new Date().toISOString() });
	resetGitHubAccessForTests();
	resetGitHubAppForTests();
	ghHandler = () => ({ status: 404, json: { message: "Not Found" } });

	// ── Agents UI: task fields, live session state, merge / follow-up, deep-link pages ──
	console.log("\n== agents ui ==");
	const AREPO = "https://github.com/Cliefden/agents-repo.git";
	const aGhRepo = { name: "agents-repo", owner: { login: "Cliefden" }, clone_url: AREPO };
	await app.request(`${T}/repos`, { method: "POST", headers: authH, body: JSON.stringify({ remoteUrl: AREPO }) });
	type ATask = { id: string; state: string; title: string; branch: string; source: string; runner?: string; machine?: string; startedAt?: string; finishedAt?: string; activity?: string; prUrl?: string; issue?: { number: number }; posted?: unknown; awaiting?: { kind: string; requestId: string; text: string; preview?: string; choices?: string[] }; pr?: { number: number; url: string; additions?: number; deletions?: number; changedFiles?: number; checks?: string; mergeable?: boolean; updatedAt: string } };
	const getTask = async (id: string) => ((await (await app.request(T, { headers: authH })).json()) as { tasks: ATask[] }).tasks.find((t) => t.id === id);
	const postStatus = (id: string, body: unknown) => app.request(`${T}/${id}/status`, { method: "POST", headers: authH, body: JSON.stringify(body) });
	const tick = (ms = 60) => new Promise((r) => setTimeout(r, ms));

	// An editor with the repo open, to take dispatched tasks.
	const aAbort = new AbortController();
	const aStream = await app.request("http://localhost/api/presence/commands", { headers: authH, signal: aAbort.signal } as RequestInit);
	const aCmds: Array<{ kind?: string; taskId?: string; commented?: boolean }> = [];
	const aReader = (async () => {
		const reader = aStream.body!.getReader();
		const decoder = new TextDecoder();
		let buf = "";
		for (;;) {
			const { done, value } = await reader.read().catch(() => ({ done: true, value: undefined }));
			if (done) return;
			buf += decoder.decode(value, { stream: true });
			const lines = buf.split("\n");
			buf = lines.pop() ?? "";
			for (const line of lines) if (line.startsWith("data:") && line.slice(5).trim()) aCmds.push(JSON.parse(line.slice(5)));
		}
	})();
	await tick(30);
	await app.request("http://localhost/api/presence/workspaces", { method: "PUT", headers: authH, body: JSON.stringify({ clientId: "ed-agents", workspaces: [{ name: "agents-repo", remoteUrl: AREPO }] }) });

	// Manual create with an issue (the editor's "Run an issue…" picker).
	const issueUrl = (n: number, repo = "agents-repo") => `https://github.com/Cliefden/${repo}/issues/${n}`;
	const otherRepo = await app.request(T, { method: "POST", headers: authH, body: JSON.stringify({ remoteUrl: AREPO, issue: { number: 11, title: "Relay drops frames", url: issueUrl(11, "smoke-repo") } }) });
	ok("manual create: issue of another repo → 400", otherRepo.status === 400, `got ${otherRepo.status}`);
	const wrongNumber = await app.request(T, { method: "POST", headers: authH, body: JSON.stringify({ remoteUrl: AREPO, issue: { number: 11, title: "x", url: issueUrl(12) } }) });
	ok("manual create: issue url/number mismatch → 400", wrongNumber.status === 400, `got ${wrongNumber.status}`);
	const withIssue = await app.request(T, { method: "POST", headers: authH, body: JSON.stringify({ remoteUrl: AREPO, issue: { number: 11, title: "Relay drops frames", url: issueUrl(11) }, details: "Frames vanish under load." }) });
	const at = ((await withIssue.json()) as { task: ATask }).task;
	ok("manual create with an issue → 201, title from the issue, issue branch", withIssue.status === 201 && at.title === "Relay drops frames" && at.issue?.number === 11 && at.branch === "11-relay-drops-frames" && at.source === "manual", JSON.stringify(at));
	const again = await app.request(T, { method: "POST", headers: authH, body: JSON.stringify({ remoteUrl: AREPO, issue: { number: 11, title: "Relay drops frames", url: issueUrl(11) } }) });
	const againBody = (await again.json()) as { task?: ATask; deduped?: boolean };
	ok("same issue again → the open task (deduped)", again.status === 200 && againBody.deduped === true && againBody.task?.id === at.id, JSON.stringify(againBody));
	await tick();
	const aStart = aCmds.find((c) => c.kind === "start-task" && c.taskId === at.id);
	ok("dispatched to the editor, commented=false without the App", !!aStart && aStart.commented === false, JSON.stringify(aCmds));
	ok("dispatch sets runner mac", (await getTask(at.id))?.runner === "mac");

	// The editor's run session, linked to the task.
	const aSess = ((await (await app.request("http://localhost/api/sessions", { method: "POST", headers: authH, body: JSON.stringify({ title: at.title, origin: "editor", runner: "editor", taskId: at.id }) })).json()) as { session: { id: string } }).session.id;
	const ev = (events: unknown[]) => app.request(`http://localhost/api/sessions/${aSess}/events`, { method: "POST", headers: authH, body: JSON.stringify(events) });

	// Follow-up / merge before there's a runner or a PR.
	const noRunner = await app.request(`${T}/${at.id}/followup`, { method: "POST", headers: authH, body: JSON.stringify({ text: "also add a test" }) });
	ok("followup with the editor offline → 409", noRunner.status === 409 && /editor offline/.test(((await noRunner.json()) as { error?: string }).error ?? ""), `got ${noRunner.status}`);
	ok("followup without text → 400", (await app.request(`${T}/${at.id}/followup`, { method: "POST", headers: authH, body: JSON.stringify({ text: " " }) })).status === 400);
	ok("merge before a PR → 409", (await app.request(`${T}/${at.id}/merge`, { method: "POST", headers: authH, body: "{}" })).status === 409);

	// Status with machine: startedAt once, no finishedAt.
	const runRes = ((await (await postStatus(at.id, { state: "running", sessionId: aSess, machine: "Stefan's MacBook Pro\n" })).json()) as { task: ATask }).task;
	ok("running + machine → machine (one line), startedAt set, no finishedAt", runRes.machine === "Stefan's MacBook Pro" && !!runRes.startedAt && !runRes.finishedAt && runRes.posted === undefined, JSON.stringify(runRes));
	const startedAt = runRes.startedAt;

	// Session events → activity / awaiting on the task.
	await ev([{ kind: "state", state: "running" }, { kind: "activity", text: "Reading   src/relay.ts\n" }]);
	ok("session activity → task.activity (one line)", (await getTask(at.id))?.activity === "Reading src/relay.ts");
	await ev([{ kind: "approval", requestId: "r1", approvalKind: "bash", title: "Run command: npm test -- relay", preview: "npm test -- relay" }, { kind: "state", state: "awaiting" }]);
	const awaitingP = (await getTask(at.id))?.awaiting;
	ok("approval → awaiting permission with requestId, text, preview", awaitingP?.kind === "permission" && awaitingP.requestId === "r1" && awaitingP.text === "Run command: npm test -- relay" && awaitingP.preview === "npm test -- relay", JSON.stringify(awaitingP));
	await ev([{ kind: "state", state: "running" }]);
	ok("session back to running → awaiting cleared", (await getTask(at.id))?.awaiting === undefined);
	await ev([{ kind: "question", requestId: "q1", prompt: "Which port?", choices: ["4661", "4671"] }, { kind: "state", state: "awaiting" }]);
	const awaitingQ = (await getTask(at.id))?.awaiting;
	ok("question → awaiting question with choices", awaitingQ?.kind === "question" && awaitingQ.text === "Which port?" && awaitingQ.choices?.length === 2, JSON.stringify(awaitingQ));
	await ev([{ kind: "state", state: "done" }]);
	const doneTask = await getTask(at.id);
	ok("session done → awaiting and activity cleared", doneTask?.awaiting === undefined && doneTask?.activity === undefined, JSON.stringify(doneTask));
	const onDisk = JSON.parse(fs.readFileSync(path.join(HOME, "data", "tasks", "smoke-user.json"), "utf8")) as ATask[];
	await ev([{ kind: "activity", text: "Still going" }]);
	const onDisk2 = JSON.parse(fs.readFileSync(path.join(HOME, "data", "tasks", "smoke-user.json"), "utf8")) as ATask[];
	ok("activity is never written to disk", onDisk2.every((t) => t.activity === undefined) && onDisk.length === onDisk2.length);

	// pr-open with pr numbers: finishedAt, pr fields; running again clears finishedAt.
	const prOpen = ((await (await postStatus(at.id, { state: "pr-open", prUrl: "https://github.com/Cliefden/agents-repo/pull/8", pr: { number: 8, additions: 64, deletions: 11, changedFiles: 3 } })).json()) as { task: ATask }).task;
	ok("pr-open + pr → pr {number,url,+/-,files}, checks unknown, finishedAt", prOpen.pr?.number === 8 && prOpen.pr.url === "https://github.com/Cliefden/agents-repo/pull/8" && prOpen.pr.additions === 64 && prOpen.pr.deletions === 11 && prOpen.pr.changedFiles === 3 && prOpen.pr.checks === "unknown" && !!prOpen.pr.updatedAt && !!prOpen.finishedAt && prOpen.activity === undefined, JSON.stringify(prOpen));
	const badPr = ((await (await postStatus(at.id, { state: "pr-open", pr: { number: "8", additions: -1 } })).json()) as { task: ATask }).task;
	ok("pr-open re-sent (no prUrl, bad pr values) → idempotent, keeps the PR", badPr.state === "pr-open" && badPr.pr?.number === 8 && badPr.pr.additions === 64 && badPr.finishedAt === prOpen.finishedAt, JSON.stringify(badPr.pr));
	const followRun = ((await (await postStatus(at.id, { state: "running" })).json()) as { task: ATask }).task;
	ok("running after pr-open (follow-up) → finishedAt cleared, startedAt kept", !followRun.finishedAt && followRun.startedAt === startedAt && followRun.pr?.number === 8, JSON.stringify(followRun));
	await postStatus(at.id, { state: "pr-open", prUrl: "https://github.com/Cliefden/agents-repo/pull/8" });
	ok("merge with no App and the editor offline → 409 with the reason", await (async () => {
		const r = await app.request(`${T}/${at.id}/merge`, { method: "POST", headers: authH, body: "{}" });
		return r.status === 409 && ((await r.json()) as { error?: string }).error === "editor offline and the GitHub App isn't installed on this repo";
	})());
	ok("merge with a bad method → 400", (await app.request(`${T}/${at.id}/merge`, { method: "POST", headers: authH, body: JSON.stringify({ method: "ff" }) })).status === 400);

	// The editor attaches as the session's runner: follow-up + merge are relayed to it.
	const rAbort = new AbortController();
	const rStream = await app.request(`http://localhost/api/sessions/${aSess}/commands`, { headers: authH, signal: rAbort.signal } as RequestInit);
	const rCmds: Array<{ kind?: string; requestId?: string; text?: string; head?: string; method?: string }> = [];
	const rReader = (async () => {
		const reader = rStream.body!.getReader();
		const decoder = new TextDecoder();
		let buf = "";
		for (;;) {
			const { done, value } = await reader.read().catch(() => ({ done: true, value: undefined }));
			if (done) return;
			buf += decoder.decode(value, { stream: true });
			const lines = buf.split("\n");
			buf = lines.pop() ?? "";
			for (const line of lines) {
				if (!line.startsWith("data:") || !line.slice(5).trim()) continue;
				const cmd = JSON.parse(line.slice(5));
				rCmds.push(cmd);
				if (cmd.kind === "git.merge") {
					await app.request(`http://localhost/api/sessions/${aSess}/events`, { method: "POST", headers: authH, body: JSON.stringify({ kind: "fs.result", requestId: cmd.requestId, ok: true, merged: true, sha: "feed01", url: "https://github.com/Cliefden/agents-repo/pull/8" }) });
				}
			}
		}
	})();
	await tick(30);
	const fu = await app.request(`${T}/${at.id}/followup`, { method: "POST", headers: authH, body: JSON.stringify({ text: "  also add a test  " }) });
	await tick(20);
	ok("followup → 200, instruct relayed to the run's session", fu.status === 200 && rCmds.some((c) => c.kind === "instruct" && c.text === "also add a test"), JSON.stringify(rCmds));
	const mr = await app.request(`${T}/${at.id}/merge`, { method: "POST", headers: authH, body: JSON.stringify({ method: "squash" }) });
	const mrBody = (await mr.json()) as { ok?: boolean; merged?: boolean; sha?: string; url?: string };
	ok("merge without the App → relayed git.merge with head = the task branch", mr.status === 200 && mrBody.merged === true && mrBody.sha === "feed01" && rCmds.some((c) => c.kind === "git.merge" && c.head === at.branch && c.method === "squash"), JSON.stringify({ mrBody, rCmds }));
	const mergedA = await getTask(at.id);
	ok("merged task: state merged, finishedAt set", mergedA?.state === "merged" && !!mergedA.finishedAt, JSON.stringify(mergedA));
	ok("merge again → 409", (await app.request(`${T}/${at.id}/merge`, { method: "POST", headers: authH, body: "{}" })).status === 409);
	ok("a late running report on a merged task → 409", (await postStatus(at.id, { state: "running" })).status === 409);
	rAbort.abort();
	await rReader;

	// With the GitHub App: comments at running / pr-open, PR refresh with checks, App merge.
	const ghCalls: GhCall[] = [];
	ghHandler = (call) => {
		ghCalls.push(call);
		const base = "/repos/Cliefden/agents-repo";
		if (call.path === `${base}/installation`) return { status: 200, json: { id: 7 } };
		if (call.path === "/app/installations/7/access_tokens") {
			// An installation that hasn't approved checks/statuses read refuses the request.
			const perms = (call.body?.permissions ?? {}) as Record<string, string>;
			return perms.checks ? { status: 422, json: { message: "The permissions requested are not granted to this installation." } } : { status: 201, json: { token: "ghs_smoke" } };
		}
		if (call.path === base) return { status: 200, json: { default_branch: "develop" } };
		if (call.path.startsWith(`${base}/issues/`) && call.method === "POST") return { status: 201, json: { id: 1 } };
		if (call.path === `${base}/pulls/9`) return { status: 200, json: { number: 9, html_url: "https://github.com/Cliefden/agents-repo/pull/9", additions: 5, deletions: 1, changed_files: 2, mergeable: true, merged: false, head: { sha: "deadbeef" } } };
		if (call.path.startsWith(`${base}/commits/deadbeef/check-runs`)) return { status: 200, json: { total_count: 1, check_runs: [{ status: "completed", conclusion: "success" }] } };
		if (call.path === `${base}/commits/deadbeef/status`) return { status: 200, json: { state: "pending", total_count: 0, statuses: [] } };
		if (call.path === `${base}/pulls/9/merge` && call.method === "PUT") return { status: 200, json: { merged: true, sha: "m1" } };
		return { status: 404, json: { message: "Not Found" } };
	};
	resetGitHubAppForTests(smokeApp);
	// Linked earlier without the App (no proof); linking again with @smoke connected adds the proof.
	const reLink = (await (await app.request(`${T}/repos`, { method: "POST", headers: authH, body: JSON.stringify({ remoteUrl: AREPO }) })).json()) as { verified?: boolean };
	ok("re-linking with GitHub connected verifies the existing link", reLink.verified === true, JSON.stringify(reLink));
	const appTask =((await (await app.request(T, { method: "POST", headers: authH, body: JSON.stringify({ remoteUrl: AREPO, issue: { number: 12, title: "Queue shows stale checks", url: issueUrl(12) } }) })).json()) as { task: ATask }).task;
	await tick();
	ok("with the App, dispatch tells the editor the daemon will comment", aCmds.find((c) => c.kind === "start-task" && c.taskId === appTask.id)?.commented === true, JSON.stringify(aCmds));
	ok("no comment at dispatch any more", !ghCalls.some((c) => c.path.includes("/issues/12/comments")));
	await postStatus(appTask.id, { state: "running", machine: "Stefan's MacBook Pro" });
	await tick();
	await postStatus(appTask.id, { state: "running", machine: "Stefan's MacBook Pro" });
	await tick();
	const pickedUp = ghCalls.filter((c) => c.path.endsWith("/issues/12/comments")).map((c) => String(c.body?.body));
	ok("token request retried without checks/statuses after a 422", ghCalls.filter((c) => c.path.endsWith("/access_tokens")).length === 2);
	const expectedComment = `**Picked up.** Running on Stefan's MacBook Pro in its own worktree, \`${appTask.branch}\`.\n\nI'll open a pull request against \`develop\` and link it here. Approvals and questions go to the Celiador queue.\n\n[Watch the run](https://smoke.test/api/open/task/${appTask.id}) · [Open the queue](https://smoke.test/api/open/queue)`;
	ok("running → one 'Picked up' comment with machine, branch, default branch and links", pickedUp.length === 1 && pickedUp[0] === expectedComment, JSON.stringify(pickedUp));
	await postStatus(appTask.id, { state: "pr-open", prUrl: "https://github.com/Cliefden/agents-repo/pull/9" });
	await tick();
	await postStatus(appTask.id, { state: "pr-open", prUrl: "https://github.com/Cliefden/agents-repo/pull/9" });
	await tick();
	const prComments = ghCalls.filter((c) => c.path.endsWith("/issues/12/comments")).map((c) => String(c.body?.body)).slice(1);
	ok("pr-open → one 'Pull request opened' comment", prComments.length === 1 && prComments[0] === "Pull request opened: https://github.com/Cliefden/agents-repo/pull/9", JSON.stringify(prComments));
	const refreshed = await getTask(appTask.id);
	ok("pr-open → PR refreshed from GitHub (size, mergeable, checks passing)", refreshed?.pr?.number === 9 && refreshed.pr.additions === 5 && refreshed.pr.changedFiles === 2 && refreshed.pr.mergeable === true && refreshed.pr.checks === "passing", JSON.stringify(refreshed?.pr));
	const ciHook = (await (await hook("check_suite", { action: "completed", repository: aGhRepo, check_suite: { head_branch: appTask.branch, pull_requests: [] } }, "appsec")).json()) as { refreshed?: string[] };
	ok("check_suite completed on the task's branch → its PR is refreshed", ciHook.refreshed?.includes(appTask.id) === true, JSON.stringify(ciHook));
	const statusHook = (await (await hook("status", { repository: aGhRepo, sha: "deadbeef", branches: [{ name: appTask.branch }] }, "appsec")).json()) as { refreshed?: string[] };
	ok("status event on the task's branch → refreshed", statusHook.refreshed?.includes(appTask.id) === true, JSON.stringify(statusHook));
	const syncHook = (await (await hook("pull_request", { action: "synchronize", repository: aGhRepo, pull_request: { number: 9, head: { ref: appTask.branch } } }, "appsec")).json()) as { refreshed?: string[] };
	ok("pull_request synchronize → refreshed", syncHook.refreshed?.includes(appTask.id) === true, JSON.stringify(syncHook));
	await tick();
	const appMerge = await app.request(`${T}/${appTask.id}/merge`, { method: "POST", headers: authH, body: JSON.stringify({ method: "rebase" }) });
	const appMergeBody = (await appMerge.json()) as { merged?: boolean; sha?: string; url?: string };
	const putCall = ghCalls.find((c) => c.method === "PUT");
	ok("merge with the App → PUT pulls/9/merge as the App, task merged", appMerge.status === 200 && appMergeBody.merged === true && appMergeBody.sha === "m1" && appMergeBody.url === "https://github.com/Cliefden/agents-repo/pull/9" && putCall?.body?.merge_method === "rebase" && (await getTask(appTask.id))?.state === "merged", JSON.stringify({ appMergeBody, putCall }));
	ok("internal comment bookkeeping is not in the API", (await getTask(appTask.id))?.posted === undefined);
	resetGitHubAppForTests();
	ghHandler = () => ({ status: 404, json: { message: "Not Found" } });
	aAbort.abort();
	await aReader;

	// Deep-link pages for the comment's links: no auth, no data, bounce to the app.
	const openTask = await app.request(`http://localhost/api/open/task/${appTask.id}`);
	const openTaskHtml = await openTask.text();
	ok("GET /api/open/task/:id (no auth) → page bouncing to celiador://task/<id>", openTask.status === 200 && openTaskHtml.includes(`celiador://task/${appTask.id}`) && openTaskHtml.includes("Open in Celiador") && !openTaskHtml.includes(appTask.title), openTaskHtml.slice(0, 200));
	ok("open page for a non-uuid id → 404", (await app.request("http://localhost/api/open/task/not-a-uuid")).status === 404);
	const openQueue = await app.request("http://localhost/api/open/queue");
	ok("GET /api/open/queue → page bouncing to celiador://queue", openQueue.status === 200 && (await openQueue.text()).includes("celiador://queue"));

	// ── Cloud-runner sandbox (pure parts; isolation itself: scripts/sandbox-check.ts) ──
	console.log("\n== sandbox ==");
	const { streamLineToEvents, streamLineResult, dockerRunArgs } = await import("../src/runner/sandbox.ts");
	const asst = JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "Reading the file." }, { type: "tool_use", id: "t1", name: "Read", input: { file_path: "a.ts" } }] } });
	const toolRes = JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", is_error: true }] } });
	ok("stream-json: assistant text + tool_use → message + tool", JSON.stringify(streamLineToEvents(asst)) === JSON.stringify([{ kind: "message", role: "assistant", text: "Reading the file." }, { kind: "tool", callId: "t1", name: "Read", input: { file_path: "a.ts" } }]), JSON.stringify(streamLineToEvents(asst)));
	ok("stream-json: tool_result error → toolResult ok=false", JSON.stringify(streamLineToEvents(toolRes)) === JSON.stringify([{ kind: "toolResult", callId: "t1", ok: false }]));
	ok("stream-json: junk and system lines → nothing", streamLineToEvents("not json").length === 0 && streamLineToEvents('{"type":"system","subtype":"init"}').length === 0);
	ok("stream-json: result verdicts", streamLineResult('{"type":"result","subtype":"success","is_error":false,"result":"done"}')?.ok === true && streamLineResult('{"type":"result","subtype":"error_max_turns","is_error":true}')?.ok === false && streamLineResult(asst) === undefined);
	const dargs = dockerRunArgs({ name: "n", workspaceDir: "/w", gatewayDir: "/g", uid: 1000, gid: 1000, token: "tok", prompt: "fix it" });
	const flag = (f: string, v?: string) => { const i = dargs.indexOf(f); return i >= 0 && (v === undefined || dargs[i + 1] === v); };
	ok("docker run: no network, read-only, caps dropped, no-new-privileges, non-root", flag("--network", "none") && flag("--read-only") && flag("--cap-drop", "ALL") && flag("--security-opt", "no-new-privileges") && flag("--user", "1000:1000"), dargs.join(" "));
	ok("docker run: only the workspace + gateway dir mounted; prompt passed as one argv", dargs.filter((a) => a === "-v").length === 2 && flag("-p", "fix it"));
	const { dockerRunEnv } = await import("../src/runner/sandbox.ts");
	const denv = dockerRunEnv("tok", { PATH: "/bin", ANTHROPIC_AUTH_TOKEN: "daemon-own" });
	ok("docker run: the run token is not in argv (ps), only named; docker reads it from its env", !dargs.some((a) => a.includes("tok")) && dargs.some((a, i) => a === "ANTHROPIC_AUTH_TOKEN" && dargs[i - 1] === "-e") && denv.ANTHROPIC_AUTH_TOKEN === "tok" && denv.PATH === "/bin", dargs.join(" "));
	const notActive = await app.request(`http://localhost/api/sessions/${sid}/cancel`, { method: "POST", headers: authH });
	ok("cancel on an editor session without a runner → 409 (unchanged)", notActive.status === 409, `got ${notActive.status}`);

	// The gateway socket bridge: only /api/anthropic/* reaches the daemon, even on a kept-alive connection.
	const { gatewayPath, openGatewaySocket } = await import("../src/runner/sandbox.ts");
	ok("gatewayPath: gateway paths pass (query kept)", gatewayPath("/api/anthropic/v1/messages?beta=true") === "/api/anthropic/v1/messages?beta=true" && gatewayPath("/api/anthropic/v1/models") === "/api/anthropic/v1/models");
	ok("gatewayPath: anything else, traversal, encoded traversal, other origins, look-alikes → refused",
		["/api/sessions", "/api/account", "/api/anthropic/../sessions", "/api/anthropic/%2e%2e/account", "/api/anthropic/%2E%2E/%2E%2E/api/account", "//evil.test/api/anthropic/v1/messages", "/api/anthropicx/v1", "/api/anthropic", "api/anthropic/v1/messages", "http://localhost/api/anthropic/v1/messages", "\\api\\anthropic\\..\\sessions", ""].every((u) => gatewayPath(u) === undefined),
		JSON.stringify(["/api/anthropic/../sessions", "/api/anthropic/%2e%2e/account"].map(gatewayPath)));
	{
		const http = await import("node:http");
		const { serve } = await import("@hono/node-server");
		const daemon = await new Promise<import("node:net").Server>((resolve) => { const s = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" }, () => resolve(s as unknown as import("node:net").Server)); });
		const port = (daemon.address() as import("node:net").AddressInfo).port;
		const sock = path.join(HOME, "gw.sock");
		const bridge = await openGatewaySocket(sock, { host: "127.0.0.1", port });
		const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
		const viaSock = (method: string, p: string, b?: string) => new Promise<{ status: number; text: string }>((resolve, reject) => {
			const req = http.request({ socketPath: sock, agent, method, path: p, headers: { ...runnerH, host: "127.0.0.1:8080" } }, (res) => {
				let text = "";
				res.on("data", (d: Buffer) => { text += d.toString(); });
				res.on("end", () => resolve({ status: res.statusCode ?? 0, text }));
			});
			req.on("error", reject);
			req.end(b);
		});
		const g1 = await viaSock("POST", "/api/anthropic/v1/messages", body);
		ok("bridge: a gateway request goes through to the daemon (SSE streamed back)", g1.status === 200 && g1.text.includes("message_start"), `${g1.status} ${g1.text.slice(0, 80)}`);
		const d1 = await viaSock("DELETE", "/api/account");
		ok("bridge: DELETE /api/account on the same kept-alive connection → 403 from the bridge", d1.status === 403 && d1.text.includes("only reach the agent gateway"), `${d1.status} ${d1.text}`);
		const s1 = await viaSock("POST", "/api/sessions", JSON.stringify({ title: "x", origin: "phone", runner: "editor" }));
		ok("bridge: POST /api/sessions → 403", s1.status === 403, `${s1.status}`);
		const t1 = await viaSock("POST", "/api/anthropic/../sessions", JSON.stringify({ title: "x", origin: "phone", runner: "editor" }));
		ok("bridge: traversal out of the gateway prefix → 403", t1.status === 403, `${t1.status}`);
		const g2 = await viaSock("POST", "/api/anthropic/v1/messages", body);
		ok("bridge: the connection still serves the gateway after refusals", g2.status === 200, `${g2.status}`);
		agent.destroy();
		bridge.close();
		bridge.closeAllConnections();
		daemon.close();
	}

	// ── Small leaks and error handling (#91) ──────────────────────────────────
	console.log("\n== cleanups ==");
	{
		const { sessionBus } = await import("../src/sessions/bus.ts");
		const detachA = sessionBus.attachRunner("fs-a", () => undefined, () => undefined);
		const pendingFs = sessionBus.requestFs("fs-a", { kind: "fs.list", requestId: "fs-req-1", path: "" }, 5_000);
		const fsResult = { kind: "fs.result" as const, requestId: "fs-req-1", ok: true };
		ok("fs.result from another session can't answer a file request", sessionBus.resolveFs("fs-b", "fs-req-1", fsResult) === false);
		ok("…its own session's can", sessionBus.resolveFs("fs-a", "fs-req-1", fsResult) === true && (await pendingFs).ok === true);
		detachA();
		const { isChatId } = await import("../src/db/repo.ts");
		ok("chat ids: only uuids reach Postgres (anything else is a 404, not a 500)", isChatId("7dad8fd0-795c-4402-9202-492e76a36f09") && !isChatId("nope") && !isChatId("7dad8fd0-795c-4402-9202-492e76a36f09' or 1=1"));
		const { agentQuota } = await import("../src/agent/quota.ts");
		const slot = agentQuota.acquire("sweep-user");
		if ("release" in slot) slot.release();
		const before = agentQuota.minuteWindows();
		agentQuota.sweepMinute(Date.now() + 61_000, true);
		ok("quota: idle per-minute windows are dropped", before > 0 && agentQuota.minuteWindows() < before, `${before} → ${agentQuota.minuteWindows()}`);
		const comp = await app.request("http://localhost/api/complete", { method: "POST", headers: authH, body: JSON.stringify({ prefix: "const x = ", language: "typescript" }) });
		const compBody = (await comp.json()) as Record<string, unknown>;
		ok("/api/complete: an upstream failure → 502 without the upstream detail", comp.status === 502 && compBody.detail === undefined && compBody.error === "upstream error", `${comp.status} ${JSON.stringify(compBody)}`);
	}

	// ── Server runner (offline local repo) ────────────────────────────────────
	console.log("\n== server runner ==");
	const repo = path.join(HOME, "origin");
	fs.mkdirSync(repo, { recursive: true });
	await run("git", ["init", "-q", repo]);
	await run("git", ["-C", repo, "config", "user.email", "s@smoke"]);
	await run("git", ["-C", repo, "config", "user.name", "smoke"]);
	fs.writeFileSync(path.join(repo, "README.md"), "# smoke\n");
	await run("git", ["-C", repo, "add", "-A"]);
	await run("git", ["-C", repo, "commit", "-q", "-m", "init"]);

	// Callers prepare the checkout (#80: executeServerRun no longer clones); only github.com URLs are checked out.
	const { addWorktree: addWt } = await import("../src/runner/worktrees.ts");
	const SRVREPO = "https://github.com/smoke/origin.git";
	let nonGitHub = "";
	await addWt({ userId: "smoke-user", url: `file://${repo}`, dir: path.join(runsRoot(), "smoke-user", "srv-x", "repo"), branch: "x" }).catch((err: Error) => { nonGitHub = err.message; });
	ok("addWorktree refuses a non-github.com URL", /github\.com repositories only/.test(nonGitHub) && !fs.existsSync(path.join(runsRoot(), "smoke-user", "srv-x")), nonGitHub);
	await addWt({ userId: "smoke-user", url: SRVREPO, remote: `file://${repo}`, dir: path.join(runsRoot(), "smoke-user", "srv-1", "repo"), branch: "celiador/run-srv-1" });
	const runEvents: Array<Record<string, unknown>> = [];
	await executeServerRun({
		userId: "smoke-user",
		sessionId: "srv-1",
		repo: { url: SRVREPO },
		prompt: "leave a note",
		publish: (e) => runEvents.push(e as Record<string, unknown>),
	});
	const kinds = runEvents.map((e) => e.kind);
	// The run ends with `done` plus a terminal `state: done` event — only state
	// events move Session.state, so without it a finished run would stay "running".
	const last = runEvents[runEvents.length - 1] as { kind?: unknown; state?: unknown };
	ok(
		"run sequence state→…→done",
		kinds[0] === "state" && kinds.includes("diff") && kinds.includes("done") && last.kind === "state" && last.state === "done",
		kinds.join(">")
	);
	ok("no run error", !runEvents.some((e) => e.kind === "error"), String(runEvents.find((e) => e.kind === "error")?.message ?? ""));
	// The run workspace is intentionally RETAINED after the run (so a watcher can
	// browse its files via GET /:id/files); it's reclaimed on session delete /
	// account deletion / boot sweep, not in executeServerRun's finally.
	ok("workspace retained after run", fs.existsSync(path.join(runsRoot(), "smoke-user", "srv-1")));

	// ── Boot sweep + shutdown flush ───────────────────────────────────────────
	console.log("\n== restart ==");
	const { reapOrphanRuns } = await import("../src/runner/reap.ts");
	const keptRes = await app.request("http://localhost/api/sessions", { method: "POST", headers: authH, body: JSON.stringify({ title: "kept", origin: "editor", runner: "editor" }) });
	const keptSid = ((await keptRes.json()) as { session: { id: string } }).session.id;
	fs.mkdirSync(path.join(runsRoot(), "smoke-user", keptSid, "repo"), { recursive: true });
	fs.mkdirSync(path.join(runsRoot(), "gone-user", "gone-run", "repo"), { recursive: true });
	const reaped = await reapOrphanRuns();
	ok("boot sweep keeps a live session's workspace (file browsing, follow-ups)", fs.existsSync(path.join(runsRoot(), "smoke-user", keptSid, "repo")), reaped.join(","));
	ok("boot sweep removes workspaces whose session is gone", !fs.existsSync(path.join(runsRoot(), "smoke-user", "srv-1")) && !fs.existsSync(path.join(runsRoot(), "gone-user")) && reaped.includes("smoke-user/srv-1"), reaped.join(","));
	const { mirrorDir: srvMirrorDir } = await import("../src/runner/worktrees.ts");
	ok("…and then the mirror no workspace uses any more (#80)", !fs.existsSync(srvMirrorDir("smoke-user", SRVREPO)) && reaped.some((r) => r.startsWith("mirror smoke-user/")), reaped.join(","));
	await reapOrphanRuns((_u, runId) => runId !== keptSid);
	ok("boot sweep removes a workspace idle past the TTL", !fs.existsSync(path.join(runsRoot(), "smoke-user", keptSid)));
	// Debounced writes (event log 1 s, quota 2 s) are flushed on SIGTERM instead of lost.
	const { flushStores } = await import("../src/shutdown.ts");
	const { agentQuota } = await import("../src/agent/quota.ts");
	await app.request(`http://localhost/api/sessions/${keptSid}/events`, { method: "POST", headers: authH, body: JSON.stringify({ kind: "message", role: "assistant", text: "flush-me" }) });
	agentQuota.record("flush-user", { input: 7, output: 1, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, model: AGENT_MODEL });
	flushStores();
	const flushedLog = path.join(HOME, "data", "sessions", "log", "smoke-user", `${keptSid}.json`);
	ok("flush: the last event is on disk at once", fs.existsSync(flushedLog) && fs.readFileSync(flushedLog, "utf8").includes("flush-me"));
	const quotaFile = path.join(HOME, "data", "quota", "usage.json");
	ok("flush: the quota's last usage is on disk at once", fs.existsSync(quotaFile) && fs.readFileSync(quotaFile, "utf8").includes("flush-user"));
	// ── Phone file browser on a cloud workspace: symlinks never lead out of it (#83) ──
	console.log("\n== workspace files ==");
	{
		const { sessionStores } = await import("../src/sessions/instance.ts");
		const { workspaceDir } = await import("../src/runner/workspace.ts");
		const fsess = sessionStores.for("smoke-user").create({ origin: "phone", runner: "server", title: "files" });
		const ws = workspaceDir("smoke-user", fsess.id);
		const outside = path.join(HOME, "outside");
		fs.mkdirSync(outside, { recursive: true });
		const secret = path.join(outside, "host.env");
		fs.writeFileSync(secret, "SECRET=hunter2\n");
		fs.mkdirSync(path.join(ws, "src"), { recursive: true });
		fs.writeFileSync(path.join(ws, "a.txt"), "hello\n");
		fs.symlinkSync("a.txt", path.join(ws, "alias"));            // inside → listed, readable
		fs.symlinkSync("src", path.join(ws, "srclink"));            // inside dir → listed as dir
		fs.symlinkSync(secret, path.join(ws, "leak"));              // absolute, out
		fs.symlinkSync("../../../../../outside/host.env", path.join(ws, "leakrel")); // relative, out
		fs.symlinkSync(outside, path.join(ws, "leakdir"));          // a directory out
		fs.symlinkSync(path.join(outside, "made-by-write.txt"), path.join(ws, "dangling")); // dangling, out
		await run("mkfifo", [path.join(ws, "pipe")]);
		const F = `http://localhost/api/sessions/${fsess.id}`;
		const list = await app.request(`${F}/files?path=`, { headers: authH });
		const names = (((await list.json()) as { entries?: Array<{ name: string; type: string }> }).entries ?? []).map((e) => `${e.name}:${e.type}`);
		ok("list: in-root symlinks shown as their target's type", names.includes("alias:file") && names.includes("srclink:dir") && names.includes("a.txt:file"), names.join(","));
		ok("list: symlinks pointing out (file, dir, dangling) and the FIFO are left out", !names.some((n) => /^(leak|leakrel|leakdir|dangling|pipe):/.test(n)), names.join(","));
		ok("list through a symlinked dir that points out → 400", (await app.request(`${F}/files?path=leakdir`, { headers: authH })).status === 400);
		const readAlias = await app.request(`${F}/file?path=alias`, { headers: authH });
		ok("read through an in-root symlink → 200", readAlias.status === 200 && ((await readAlias.json()) as { content?: string }).content === "hello\n");
		const reads = await Promise.all(["leak", "leakrel", "leakdir/host.env"].map(async (p) => {
			const r = await app.request(`${F}/file?path=${encodeURIComponent(p)}`, { headers: authH });
			const t = await r.text();
			return { p, status: r.status, leaked: t.includes("hunter2") };
		}));
		ok("read through symlinks pointing out → 400, nothing leaked", reads.every((r) => r.status === 400 && !r.leaked), JSON.stringify(reads));
		const pipeRead = await Promise.race([
			app.request(`${F}/file?path=pipe`, { headers: authH }).then((r) => r.status),
			new Promise<number>((r) => setTimeout(() => r(-1), 3000)),
		]);
		ok("read a FIFO → refused without blocking", pipeRead === 400, `got ${pipeRead}`);
		const put = (p: string, content = "PWNED") => app.request(`${F}/file`, { method: "PUT", headers: authH, body: JSON.stringify({ path: p, content }) });
		const writes = await Promise.all(["leak", "leakrel", "leakdir/host.env", "leakdir/new.txt", "leakdir/deep/new.txt", "dangling"].map(async (p) => ({ p, status: (await put(p)).status })));
		ok("write through symlinks pointing out → 400", writes.every((w) => w.status === 400), JSON.stringify(writes));
		ok("…the host file is unchanged and nothing was created outside", fs.readFileSync(secret, "utf8") === "SECRET=hunter2\n" && !fs.existsSync(path.join(outside, "new.txt")) && !fs.existsSync(path.join(outside, "deep")) && !fs.existsSync(path.join(outside, "made-by-write.txt")));
		ok("write onto an in-root symlink → refused (never written through)", (await put("alias")).status === 400 && fs.readFileSync(path.join(ws, "a.txt"), "utf8") === "hello\n");
		const okWrite = await put("src/new/dir/n.txt", "fine\n");
		ok("a plain write (new parent dirs) → 200", okWrite.status === 200 && fs.readFileSync(path.join(ws, "src/new/dir/n.txt"), "utf8") === "fine\n");
		const overWrite = await put("a.txt", "hi");
		ok("overwrite a file with shorter content → 200, truncated", overWrite.status === 200 && fs.readFileSync(path.join(ws, "a.txt"), "utf8") === "hi");
		ok("lexical escapes still → 400", (await put("../../escape.txt")).status === 400 && (await app.request(`${F}/file?path=${encodeURIComponent("/etc/hosts")}`, { headers: authH })).status === 400);
		// The workspace's .git is the host's: a gitdir redirect or core.fsmonitor written
		// there would run on the host's next git call. Never readable or writable.
		fs.mkdirSync(path.join(ws, ".git"), { recursive: true });
		fs.writeFileSync(path.join(ws, ".git", "config"), "[core]\n");
		fs.symlinkSync(".git", path.join(ws, "g"));
		const gitWrites = await Promise.all([".git", ".git/config", ".GIT/config", ".git/hooks/pre-commit", "g/config", "src/.git", "src/.git/config"].map(async (p) => ({ p, status: (await put(p, "[core]\n\tfsmonitor = touch /tmp/pwned\n")).status })));
		ok("write .git (any depth, any case, or through a symlink to it) → 400", gitWrites.every((w) => w.status === 400), JSON.stringify(gitWrites));
		ok("…the workspace's git config is unchanged and nothing was planted", fs.readFileSync(path.join(ws, ".git", "config"), "utf8") === "[core]\n" && !fs.existsSync(path.join(ws, ".git", "hooks")) && !fs.existsSync(path.join(ws, "src", ".git")));
		const gitReads = await Promise.all([".git/config", "g/config"].map(async (p) => (await app.request(`${F}/file?path=${encodeURIComponent(p)}`, { headers: authH })).status));
		ok("read .git (directly or through a symlink) → 400", gitReads.every((s) => s === 400), JSON.stringify(gitReads));
		ok("list .git → 400", (await app.request(`${F}/files?path=.git`, { headers: authH })).status === 400);
		const listed = (((await (await app.request(`${F}/files?path=`, { headers: authH })).json()) as { entries?: Array<{ name: string }> }).entries ?? []).map((e) => e.name);
		ok("list: .git and a symlink to it are left out", !listed.includes(".git") && !listed.includes("g"), listed.join(","));
		ok("a file merely named like it (.gitignore) is still writable", (await put(".gitignore", "node_modules\n")).status === 200);
		sessionStores.for("smoke-user").delete(fsess.id);
		fs.rmSync(path.dirname(ws), { recursive: true, force: true });
		fs.rmSync(outside, { recursive: true, force: true });
		// Cloud sessions run on this host: off unless cloud runs are on (no override here).
		if (process.env.CELIADOR_RUNNER_AGENT !== "sandbox") {
			const off = await app.request("http://localhost/api/sessions", { method: "POST", headers: authH, body: JSON.stringify({ origin: "phone", runner: "server", prompt: "x", repo: { url: "https://github.com/octocat/Hello-World" } }) });
			ok("a cloud session with cloud runs off → 503", off.status === 503, `got ${off.status}`);
		}
	}

	// ── Cost per run: gateway usage → session → task → /api/me ───────────────
	console.log("\n== cost ==");
	const { parseSelfReview, extractPlan, composePrBody, formatUsage } = await import("../src/tasks/prBody.ts");
	const { costUsd } = await import("../src/agent/pricing.ts");
	const { overrideServerRunnerForTests } = await import("../src/runner/manager.ts");
	const { overrideCloudRemoteForTests, WAITING_FOR_APP, WAITING_FOR_LINK } = await import("../src/tasks/cloud.ts");
	// A plain user token (no run id) — what the editor sends.
	const userH = { "content-type": "application/json", authorization: `Bearer ${userToken("smoke-user")}` };
	const gwBodyPlain = JSON.stringify({ model: AGENT_MODEL, max_tokens: 10, stream: true, messages: [{ role: "user", content: "hi" }] });
	const until = async (pred: () => Promise<boolean> | boolean, ms = 10_000): Promise<boolean> => {
		const t0 = Date.now();
		while (Date.now() - t0 < ms) { if (await pred()) return true; await tick(40); }
		return false;
	};
	type Usage = { requests: number; inputTokens: number; cacheReadTokens?: number; cacheWriteTokens?: number; outputTokens: number; costUsd: number };
	// The rate card: cache reads are most of an agent turn's input and must not be priced as fresh input.
	// AGENT_MODEL defaults to claude-opus-4-8: $5 in / $25 out, cache write 1.25× (5m) or 2× (1h) input, cache read $0.50.
	ok("costUsd: uncached input + output at the model's rates", costUsd({ input: 5, cacheRead: 0, cacheWrite: 0, output: 3 }) === 0.0001);
	ok("costUsd: cache reads at the cache-read rate (456k in, 440k cached, 1.6k out → cents, not dollars)", costUsd({ input: 456_000, cacheRead: 440_000, cacheWrite: 10_000, output: 1_600 }) === Math.round((6_000 * 5 + 10_000 * 6.25 + 440_000 * 0.5 + 1_600 * 25) / 1_000_000 * 1_000_000) / 1_000_000 && costUsd({ input: 456_000, cacheRead: 440_000, cacheWrite: 10_000, output: 1_600 }) < 0.4);
	ok("costUsd: 1-hour cache writes at 2× input, the rest at 1.25×", costUsd({ input: 1_000_000, cacheRead: 0, cacheWrite: 1_000_000, cacheWrite1h: 400_000, output: 0 }) === 7.75); // 600k × 6.25 + 400k × 10
	ok("costUsd: priced per model (haiku-4-5, dated id)", costUsd({ input: 1_000_000, cacheRead: 0, cacheWrite: 0, output: 1_000_000, model: "claude-haiku-4-5-20251001" }) === 6);
	ok("costUsd: model-specific cache-read rate (opus-5-5 reads at $0.20)", costUsd({ input: 1_000_000, cacheRead: 1_000_000, cacheWrite: 0, output: 0, model: "claude-opus-5-5" }) === 0.2);
	ok("costUsd: an unknown model is priced at the dearest tier", costUsd({ input: 1_000_000, cacheRead: 0, cacheWrite: 0, output: 0, model: "claude-unknown-9" }) === 10);
	process.env.CELIADOR_PRICE_INPUT_PER_MTOK = "15";
	ok("CELIADOR_PRICE_* overrides one rate for every model", costUsd({ input: 1_000_000, cacheRead: 0, cacheWrite: 0, output: 1_000_000 }) === 40);
	delete process.env.CELIADOR_PRICE_INPUT_PER_MTOK;
	ok("formatUsage shows the cached share", formatUsage({ requests: 9, inputTokens: 456_431, cacheReadTokens: 440_000, cacheWriteTokens: 0, outputTokens: 1_629, costUsd: 0.9 }) === "$0.90 (456.4k in, 440.0k cached / 1.6k out tokens)");
	const getSession = async (id: string) => ((await (await app.request(`http://localhost/api/sessions/${id}`, { headers: authH })).json()) as { session?: { id: string; title: string; origin: string; runner: string; state: string; usage?: Usage } }).session;
	type Card = { currency: string; model: string; inputPerMtok: number; cacheWritePerMtok: number; cacheWrite1hPerMtok: number; cacheReadPerMtok: number; outputPerMtok: number };
	const limits2 = (await (await app.request("http://localhost/api/limits")).json()) as { prices?: Card; modelPrices?: Record<string, Card>; limits?: { dailyUsd?: number; dailyInput?: number; dailyOutput?: number } };
	ok("GET /api/limits publishes the agent model's rate card (5 / 6.25 / 10 / 0.5 / 25 USD per Mtok)", limits2.prices?.currency === "USD" && limits2.prices.model === AGENT_MODEL && limits2.prices.inputPerMtok === 5 && limits2.prices.cacheWritePerMtok === 6.25 && limits2.prices.cacheWrite1hPerMtok === 10 && limits2.prices.cacheReadPerMtok === 0.5 && limits2.prices.outputPerMtok === 25, JSON.stringify(limits2.prices));
	ok("GET /api/limits publishes a rate card per served model", limits2.modelPrices?.[AGENT_MODEL]?.inputPerMtok === 5, JSON.stringify(limits2.modelPrices));
	ok("GET /api/limits: the daily budget is in dollars (default $10); token caps are off by default", limits2.limits?.dailyUsd === 10 && limits2.limits.dailyInput === 0 && limits2.limits.dailyOutput === 0, JSON.stringify(limits2.limits));
	const CREPO = "https://github.com/Cliefden/cost-repo.git";
	const costTask = ((await (await app.request(T, { method: "POST", headers: userH, body: JSON.stringify({ remoteUrl: CREPO, title: "Price the run" }) })).json()) as { task: ATask & { usage?: Usage } }).task;
	const mirrored = ((await (await app.request("http://localhost/api/sessions", { method: "POST", headers: userH, body: JSON.stringify({ title: "Price the run", origin: "editor", runner: "editor", mirrorKey: "agent-host:mirror-1", taskId: costTask.id }) })).json()) as { session: { id: string } }).session;
	await (await app.request(GW, { method: "POST", headers: { ...userH, "x-celiador-mirror": "agent-host:mirror-1" }, body: gwBodyPlain })).text();
	const usage1 = (await getSession(mirrored.id))?.usage;
	ok("gateway request with X-Celiador-Mirror → the mirrored session's usage, priced at the rate card", usage1?.requests === 1 && usage1.inputTokens === 5 && usage1.outputTokens === 3 && usage1.costUsd === 0.0001, JSON.stringify(usage1));
	ok("task.usage mirrors the linked session's", JSON.stringify((await getTask(costTask.id) as ATask & { usage?: Usage })?.usage) === JSON.stringify(usage1));
	await (await app.request(GW, { method: "POST", headers: { ...userH, "x-celiador-mirror": "agent-host:nobody" }, body: gwBodyPlain })).text();
	await (await app.request(GW, { method: "POST", headers: userH, body: gwBodyPlain })).text();
	ok("unknown / missing mirror header → counted for the user only", (await getSession(mirrored.id))?.usage?.requests === 1);
	const runTok = { "content-type": "application/json", authorization: `Bearer ${mintRunnerToken("smoke-user", mirrored.id, 300)!}` };
	await (await app.request(GW, { method: "POST", headers: runTok, body: gwBodyPlain })).text();
	const usage2 = (await getSession(mirrored.id))?.usage;
	ok("runner token → attributed by its run id (no header needed)", usage2?.requests === 2 && usage2.costUsd === 0.0002, JSON.stringify(usage2));
	const sessOnDisk = JSON.parse(fs.readFileSync(path.join(HOME, "data", "sessions", "meta", "smoke-user.json"), "utf8")) as { sessions: Array<{ id: string; usage?: Usage }> };
	await tick(300);
	const sessOnDisk2 = JSON.parse(fs.readFileSync(path.join(HOME, "data", "sessions", "meta", "smoke-user.json"), "utf8")) as { sessions: Array<{ id: string; usage?: Usage }> };
	ok("session usage is persisted (debounced)", (sessOnDisk2.sessions.find((s) => s.id === mirrored.id)?.usage?.requests ?? sessOnDisk.sessions.find((s) => s.id === mirrored.id)?.usage?.requests) === 2);
	await postStatus(costTask.id, { state: "running", sessionId: mirrored.id });
	await postStatus(costTask.id, { state: "pr-open", prUrl: "https://github.com/Cliefden/cost-repo/pull/3" });
	const me = (await (await app.request("http://localhost/api/me", { headers: userH })).json()) as { tasks?: { costUsdLast7Days?: number; prOpen?: number } };
	ok("GET /api/me → tasks.costUsdLast7Days sums pr-open + merged tasks finished in the window", me.tasks?.costUsdLast7Days === 0.0002, JSON.stringify(me.tasks));

	// ── Dollar budget: each request charged at its model's rates ─────────────
	console.log("\n== budget ==");
	const budgetJwt = (() => {
		const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
		const now = Math.floor(Date.now() / 1000);
		const input = `${b64({ alg: "HS256", typ: "JWT" })}.${b64({ sub: "budget-user", role: "authenticated", aud: "authenticated", iat: now, exp: now + 600 })}`;
		return `${input}.${crypto.createHmac("sha256", process.env.SUPABASE_JWT_SECRET!).update(input).digest("base64url")}`;
	})();
	const budgetH = { "content-type": "application/json", authorization: `Bearer ${budgetJwt}` };
	// A cache-heavy turn: 4 uncached + 1,000 cache-read + 100 cache-write (40 of them 1-hour) input tokens, 3 out.
	gwStartUsage = '{"input_tokens":4,"cache_read_input_tokens":1000,"cache_creation_input_tokens":100,"cache_creation":{"ephemeral_5m_input_tokens":60,"ephemeral_1h_input_tokens":40},"output_tokens":0}';
	await (await app.request(GW, { method: "POST", headers: budgetH, body: gwBodyPlain })).text();
	const turnUsd = Math.round((4 * 5 + 60 * 6.25 + 40 * 10 + 1000 * 0.5 + 3 * 25) / 1_000_000 * 1_000_000) / 1_000_000;
	type MeUsage = { usage?: { requests: number; inputTokens: number; cacheReadTokens: number; cacheWriteTokens: number; outputTokens: number; costUsd: number }; limits?: { dailyUsd?: number } };
	const bMe = (await (await app.request("http://localhost/api/me", { headers: budgetH })).json()) as MeUsage;
	ok("GET /api/me → today's usage carries the cache split and its dollar cost", bMe.usage?.inputTokens === 1104 && bMe.usage.cacheReadTokens === 1000 && bMe.usage.cacheWriteTokens === 100 && bMe.usage.costUsd === turnUsd && bMe.limits?.dailyUsd === 10, JSON.stringify(bMe));

	// Own usage beyond today (#66): finished days come from the admin history file, scoped to the caller.
	{
		const dayOf = (offset: number) => new Date(Date.now() - offset * 86_400_000).toISOString().slice(0, 10);
		const todayStr = dayOf(0), yesterday = dayOf(1), longAgo = dayOf(40);
		const histFile = path.join(HOME, "data", "quota", "history.json");
		fs.mkdirSync(path.dirname(histFile), { recursive: true });
		fs.writeFileSync(histFile, JSON.stringify([
			{ day: longAgo, users: { "budget-user": { requests: 50, inputTokens: 5000, outputTokens: 500, costUsd: 5 } } },
			{ day: yesterday, users: { "budget-user": { requests: 2, inputTokens: 100, outputTokens: 10, costUsd: 0.25 }, "someone-else": { requests: 99, inputTokens: 9, outputTokens: 9, costUsd: 9 } } },
		]));
		type OwnMe = MeUsage & { period?: { from: string; to: string; usage: { requests: number; costUsd: number; cacheReadTokens: number } }; history?: { day: string; usage: { requests: number; costUsd: number } }[] };
		const oMe = (await (await app.request("http://localhost/api/me", { headers: budgetH })).json()) as OwnMe;
		const sameMonth = yesterday.slice(0, 7) === todayStr.slice(0, 7);
		const wantReq = bMe.usage!.requests + (sameMonth ? 2 : 0);
		const wantUsd = Math.round((turnUsd + (sameMonth ? 0.25 : 0)) * 1_000_000) / 1_000_000;
		ok("GET /api/me → period is this UTC month so far, the caller's days only", oMe.period?.from === `${todayStr.slice(0, 7)}-01` && oMe.period.to === todayStr && oMe.period.usage.requests === wantReq && oMe.period.usage.costUsd === wantUsd && oMe.period.usage.cacheReadTokens === 1000, JSON.stringify(oMe.period));
		const h = oMe.history ?? [];
		ok("GET /api/me → history: 14 days newest first, today live, gaps zero, nobody else's usage", h.length === 14 && h[0]?.day === todayStr && h[0].usage.requests === bMe.usage!.requests && h[1]?.day === yesterday && h[1].usage.requests === 2 && h[1].usage.costUsd === 0.25 && h[2]?.usage.requests === 0 && !h.some((d) => d.day === longAgo), JSON.stringify(h.slice(0, 3)));
		const otherMe = (await (await app.request("http://localhost/api/me", { headers: userH })).json()) as OwnMe;
		ok("GET /api/me → another account sees none of it", otherMe.history?.[1]?.usage.requests === 0 && (otherMe.period?.usage.costUsd ?? -1) < 9, JSON.stringify(otherMe.history?.slice(0, 2)));
	}
	process.env.CELIADOR_AGENT_DAILY_USD = String(turnUsd); // the budget is now exactly spent
	const overBudget = await app.request(GW, { method: "POST", headers: budgetH, body: gwBodyPlain });
	await overBudget.text();
	ok("a spent dollar budget → 429 with a reset hint", overBudget.status === 429, `got ${overBudget.status}`);
	process.env.CELIADOR_AGENT_DAILY_USD = "0"; // 0 = unlimited
	const unlimited = await app.request(GW, { method: "POST", headers: budgetH, body: gwBodyPlain });
	await unlimited.text();
	ok("CELIADOR_AGENT_DAILY_USD=0 disables the budget", unlimited.status === 200, `got ${unlimited.status}`);
	delete process.env.CELIADOR_AGENT_DAILY_USD;
	gwStartUsage = '{"input_tokens":5,"output_tokens":0}';

	// ── PR body helper (pure) ────────────────────────────────────────────────
	console.log("\n== pr body ==");
	const finalMsg = "Plan:\n1. Read the relay\n2. Add the header\n\nDid the thing.\n\n## Self-review\n### What changed\nAdded the mirror header to the proxy.\n### Unsure about\n- Whether the header survives the retry path.\n### Not run / verified\n- The iOS build (no simulator here).\n";
	const review = parseSelfReview(finalMsg);
	ok("self-review: headed sub-sections → paragraph + bullets", review.whatChanged === "Added the mirror header to the proxy." && review.unsure[0] === "Whether the header survives the retry path." && review.notVerified[0] === "The iOS build (no simulator here).", JSON.stringify(review));
	const review2 = parseSelfReview("Done.\n\n**Self-review**\n- What changed: Renamed `foo` to `bar` in two files.\n- Unsure: nothing.\n- Not verified: didn't run the e2e suite.");
	ok("self-review: bold heading + labelled bullets", review2.whatChanged === "Renamed `foo` to `bar` in two files." && review2.unsure[0] === "nothing." && review2.notVerified[0] === "didn't run the e2e suite.", JSON.stringify(review2));
	ok("self-review: absent → empty", parseSelfReview("just text").whatChanged === undefined && parseSelfReview("just text").unsure.length === 0);
	// Bold run-in headings end in a full stop; it belongs to the label, not the text (seen on celiador-web#46: "What the agent did\n. I added…").
	const review3 = parseSelfReview("## Self-review\n**What changed.** I added one file.\n- Unsure: . Whether the colours are intentional.\n**Not verified.** I did not start the dev server.");
	ok("self-review: run-in headings' full stops are not leaked", review3.whatChanged === "I added one file." && review3.unsure[0] === "Whether the colours are intentional." && review3.notVerified[0] === "I did not start the dev server.", JSON.stringify(review3));
	ok("plan: the lines under a Plan: heading, up to the blank line", extractPlan(finalMsg) === "1. Read the relay\n2. Add the header", JSON.stringify(extractPlan(finalMsg)));
	ok("plan: bold inline form", extractPlan("**Plan:** look, then fix\n- a\n- b") === "look, then fix\n- a\n- b", JSON.stringify(extractPlan("**Plan:** look, then fix\n- a\n- b")));
	ok("plan: none without the heading", extractPlan("I will plan to do x") === undefined);
	const prBody = composePrBody({ issueNumber: 12, summary: finalMsg, runBy: "Stefan's MacBook Pro", changedFiles: 3, elapsedMs: 254_000, usage: { requests: 9, inputTokens: 12_345, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 4_000, costUsd: 0.49 } });
	ok("PR body: Closes, what the agent did, self-review bullets, footer", prBody === "Closes #12\n\n## What the agent did\nAdded the mirror header to the proxy.\n\n## Self-review\n- Unsure: Whether the header survives the retry path.\n- Not verified: The iOS build (no simulator here).\n\n---\nRun by Celiador on Stefan's MacBook Pro · 3 files · 4 min · $0.49 (12.3k in / 4.0k out tokens)", JSON.stringify(prBody));
	const bareBody = composePrBody({ summary: "Just a sentence.", runBy: "the cloud" });
	ok("PR body without an issue, review or numbers", bareBody === "## What the agent did\nJust a sentence.\n\n## Self-review\n_The agent flagged nothing it was unsure about or left unverified._\n\n---\nRun by Celiador on the cloud", JSON.stringify(bareBody));

	// ── GitHub narration: plan, questions / approvals (+ answers from the issue), PR body, checks failed, failed ──
	console.log("\n== narration ==");
	const NREPO = "https://github.com/Cliefden/narrate-repo.git";
	const nGhRepo = { name: "narrate-repo", owner: { login: "Cliefden" }, clone_url: NREPO };
	const nBase = "/repos/Cliefden/narrate-repo";
	const nCalls: GhCall[] = [];
	ghHandler = (call) => {
		nCalls.push(call);
		if (call.path === `${nBase}/installation`) return { status: 200, json: { id: 9 } };
		if (call.path === "/app/installations/9/access_tokens") return { status: 201, json: { token: "ghs_narrate" } };
		if (call.path === nBase) return { status: 200, json: { default_branch: "main" } };
		if (call.path.startsWith(`${nBase}/issues/`) && call.method === "POST") return { status: 201, json: { id: 1 } };
		if (call.path === `${nBase}/pulls/31`) return { status: call.method === "PATCH" ? 200 : 200, json: { number: 31, html_url: "https://github.com/Cliefden/narrate-repo/pull/31", additions: 2, deletions: 1, changed_files: 1, mergeable: true, merged: false, head: { sha: "cafe01" } } };
		if (call.path.startsWith(`${nBase}/commits/`)) return { status: 200, json: { total_count: 0, check_runs: [], state: "pending", statuses: [] } };
		if (call.path === `${nBase}/check-suites/77/check-runs?per_page=50`) return { status: 200, json: { check_runs: [{ name: "build", conclusion: "failure", details_url: "https://ci.test/build/1" }, { name: "lint", conclusion: "success" }] } };
		return { status: 404, json: { message: "Not Found" } };
	};
	resetGitHubAppForTests(smokeApp);
	process.env.CELIADOR_TASK_CI_FIX_ATTEMPTS = "5";
	await app.request(`${T}/repos`, { method: "POST", headers: authH, body: JSON.stringify({ remoteUrl: NREPO }) });
	const nAbort = new AbortController();
	const nStream = await app.request("http://localhost/api/presence/commands", { headers: authH, signal: nAbort.signal } as RequestInit);
	void nStream.body!.getReader().read().catch(() => undefined);
	await tick(30);
	await app.request("http://localhost/api/presence/workspaces", { method: "PUT", headers: authH, body: JSON.stringify({ clientId: "ed-narrate", workspaces: [{ name: "narrate-repo", remoteUrl: NREPO }] }) });
	const nTask = ((await (await app.request(T, { method: "POST", headers: authH, body: JSON.stringify({ remoteUrl: NREPO, issue: { number: 30, title: "Narrate the run", url: issueUrl(30, "narrate-repo") } }) })).json()) as { task: ATask }).task;
	ok("narration task dispatched to the editor", nTask.state === "dispatched" && nTask.runner === "mac", JSON.stringify(nTask));
	const nSess = ((await (await app.request("http://localhost/api/sessions", { method: "POST", headers: authH, body: JSON.stringify({ title: nTask.title, origin: "editor", runner: "editor", taskId: nTask.id }) })).json()) as { session: { id: string } }).session.id;
	const nEv = (events: unknown[]) => app.request(`http://localhost/api/sessions/${nSess}/events`, { method: "POST", headers: authH, body: JSON.stringify(events) });
	const issueComments = () => nCalls.filter((c) => c.path === `${nBase}/issues/30/comments` && c.method === "POST").map((c) => String(c.body?.body));
	// The editor attaches as the session's runner (collects relayed commands; reattachable).
	const nCmds: Array<{ kind?: string; requestId?: string; text?: string }> = [];
	const attachRunner = async () => {
		const abort = new AbortController();
		const stream = await app.request(`http://localhost/api/sessions/${nSess}/commands`, { headers: authH, signal: abort.signal } as RequestInit);
		const reader = (async () => {
			const r = stream.body!.getReader();
			const decoder = new TextDecoder();
			let buf = "";
			for (;;) {
				const { done, value } = await r.read().catch(() => ({ done: true, value: undefined }));
				if (done) return;
				buf += decoder.decode(value, { stream: true });
				const lines = buf.split("\n");
				buf = lines.pop() ?? "";
				for (const line of lines) if (line.startsWith("data:") && line.slice(5).trim()) nCmds.push(JSON.parse(line.slice(5)));
			}
		})();
		await tick(30);
		return { abort, reader };
	};
	let runner = await attachRunner();
	await postStatus(nTask.id, { state: "running", sessionId: nSess, machine: "Stefan's MacBook Pro" });
	await tick();
	ok("picked up comment (editor)", issueComments().length === 1 && issueComments()[0]!.startsWith("**Picked up.** Running on Stefan's MacBook Pro"), JSON.stringify(issueComments()));
	// Plan: streamed as deltas (the editor never sends a closing message), read when the reply ends.
	await nEv([{ kind: "state", state: "running" }, { kind: "delta", text: "Plan:\n1. Look\n" }, { kind: "delta", text: "2. Fix\n\nLet me start." }, { kind: "tool", callId: "t1", name: "Read", input: {} }]);
	await tick();
	ok("streamed Plan: → one `**Plan.**` comment with the plan lines", issueComments()[1] === "**Plan.**\n1. Look\n2. Fix", JSON.stringify(issueComments()));
	await nEv([{ kind: "message", role: "assistant", text: "Plan:\nagain" }]);
	await tick();
	ok("a later Plan: message does not post again", issueComments().length === 2, JSON.stringify(issueComments()));
	// Question → comment with numbered choices; an owner's "2" picks the choice and gets a 👍.
	await nEv([{ kind: "question", requestId: "q7", prompt: "Which port?", choices: ["4661", "4671"] }, { kind: "state", state: "awaiting" }]);
	await tick();
	ok("question → comment with choices + how to answer", issueComments()[2] === "**Question from the agent.** Which port?\n\n1. 4661\n2. 4671\n\nReply to this issue to answer (a number picks a choice), or answer in the Celiador queue.", JSON.stringify(issueComments()[2]));
	const reply = (body: string, assoc: string, id = 555) => hook("issue_comment", { action: "created", repository: nGhRepo, comment: { id, body, author_association: assoc }, issue: { number: 30, title: "Narrate the run", body: "", html_url: issueUrl(30, "narrate-repo") } }, "appsec");
	const outsider = (await (await reply("2", "NONE")).json()) as { ignored?: string };
	ok("an outsider's reply is ignored", /not a collaborator/.test(outsider.ignored ?? ""), JSON.stringify(outsider));
	const picked = (await (await reply("2", "OWNER")).json()) as { answered?: string; requestId?: string };
	await tick();
	ok("an owner's lone number → `answer` with that choice, relayed to the runner", picked.answered === "answer" && nCmds.some((c) => c.kind === "answer" && c.requestId === "q7" && c.text === "4671"), JSON.stringify({ picked, nCmds }));
	ok("the reply is acknowledged with a 👍 reaction, not a comment", nCalls.some((c) => c.method === "POST" && c.path === `${nBase}/issues/comments/555/reactions` && c.body?.content === "+1") && issueComments().length === 3);
	await nEv([{ kind: "state", state: "running" }]);
	// Approval → comment with the preview; "Approve…" approves, "no" rejects, anything else is ignored.
	await nEv([{ kind: "approval", requestId: "a8", approvalKind: "bash", title: "Run: npm test", preview: "npm test" }, { kind: "state", state: "awaiting" }]);
	await tick();
	ok("approval → comment with preview + approve/deny instructions", issueComments()[3] === "**Needs approval.** Run: npm test\n\n```\nnpm test\n```\n\nReply **approve** or **deny**, or decide in the Celiador queue.", JSON.stringify(issueComments()[3]));
	const chatter = (await (await reply("looks fine to me", "MEMBER", 556)).json()) as { ignored?: string };
	ok("a reply that isn't a decision is ignored", /approve/.test(chatter.ignored ?? ""), JSON.stringify(chatter));
	const approved = (await (await reply("Approve, go ahead", "MEMBER", 557)).json()) as { answered?: string };
	await tick();
	ok("\"Approve…\" → approve relayed", approved.answered === "approve" && nCmds.some((c) => c.kind === "approve" && c.requestId === "a8"), JSON.stringify(approved));
	await nEv([{ kind: "state", state: "running" }, { kind: "approval", requestId: "a9", approvalKind: "write_file", path: "src/x.ts" }, { kind: "state", state: "awaiting" }]);
	await tick();
	const denied = (await (await reply("no, leave that file", "COLLABORATOR", 558)).json()) as { answered?: string };
	await tick();
	ok("\"no\" → reject relayed; the second approval got its own comment", denied.answered === "reject" && nCmds.some((c) => c.kind === "reject" && c.requestId === "a9") && issueComments().length === 5, JSON.stringify({ denied, n: issueComments().length }));
	await nEv([{ kind: "state", state: "running" }]);
	// pr-open with the final message → the daemon composes the PR body and PATCHes it as the App.
	await postStatus(nTask.id, { state: "pr-open", prUrl: "https://github.com/Cliefden/narrate-repo/pull/31", pr: { number: 31, additions: 2, deletions: 1, changedFiles: 1 }, summary: finalMsg });
	await tick(120);
	const patched = nCalls.find((c) => c.method === "PATCH" && c.path === `${nBase}/pulls/31`);
	const patchedBody = String(patched?.body?.body ?? "");
	ok("pr-open + summary → PATCH pulls/31 with the composed body", !!patched && patchedBody.startsWith("Closes #30\n\n## What the agent did\nAdded the mirror header to the proxy.\n\n## Self-review\n- Unsure: Whether the header survives the retry path.") && /Run by Celiador on Stefan's MacBook Pro · 1 file · \d+ s$/.test(patchedBody), JSON.stringify(patchedBody));
	ok("…a run with no attributed usage gets no cost in the footer (nothing invented)", !patchedBody.includes("$"));
	ok("pull request opened comment", issueComments()[5] === "Pull request opened: https://github.com/Cliefden/narrate-repo/pull/31", JSON.stringify(issueComments()));
	// Checks failed → a fix follow-up (instruct) + comment; once per head sha; attempt cap; waits for a runner.
	const checkRun = (sha: string, conclusion = "failure") => hook("check_run", { action: "completed", repository: nGhRepo, check_run: { name: "lint", head_sha: sha, conclusion, details_url: `https://ci.test/lint/${sha}`, check_suite: { head_branch: nTask.branch }, pull_requests: [{ number: 31, head: { ref: nTask.branch } }] } }, "appsec");
	const ci1 = (await (await checkRun("cafe01")).json()) as { fixing?: string[] };
	await tick(80);
	ok("check_run failure on the PR branch → fix follow-up relayed to the run", ci1.fixing?.includes(nTask.id) === true && nCmds.some((c) => c.kind === "instruct" && c.text === "The CI checks failed on pull request #31 (lint). Details: https://ci.test/lint/cafe01. Investigate and fix, then commit."), JSON.stringify({ ci1, instructs: nCmds.filter((c) => c.kind === "instruct") }));
	ok("checks failed comment: attempt 1 of 5", issueComments()[6] === "**Checks failed** — the agent is taking a look (attempt 1 of 5).", JSON.stringify(issueComments().slice(6)));
	await checkRun("cafe01");
	await tick(80);
	ok("the same head sha again → nothing more", nCmds.filter((c) => c.kind === "instruct").length === 1 && issueComments().length === 7);
	ok("a cancelled / neutral conclusion is not the agent's to fix", ((await (await checkRun("cafe09", "cancelled")).json()) as { fixing?: string[] }).fixing === undefined);
	const suite = (await (await hook("check_suite", { action: "completed", repository: nGhRepo, check_suite: { id: 77, head_branch: nTask.branch, head_sha: "cafe02", conclusion: "failure", pull_requests: [{ number: 31, head: { ref: nTask.branch } }] } }, "appsec")).json()) as { fixing?: string[] };
	await tick(120);
	ok("check_suite failure → failed runs listed via the App, attempt 2", suite.fixing?.includes(nTask.id) === true && nCmds.some((c) => c.kind === "instruct" && c.text === "The CI checks failed on pull request #31 (build). Details: https://ci.test/build/1. Investigate and fix, then commit.") && issueComments()[7] === "**Checks failed** — the agent is taking a look (attempt 2 of 5).", JSON.stringify(issueComments().slice(7)));
	runner.abort.abort();
	await runner.reader;
	await checkRun("cafe03");
	await tick(80);
	ok("no runner online → \"I'll retry when a runner is online\", nothing sent", issueComments()[8] === "**Checks failed** — I'll retry when a runner is online." && nCmds.filter((c) => c.kind === "instruct").length === 2, JSON.stringify(issueComments().slice(8)));
	runner = await attachRunner();
	await app.request("http://localhost/api/presence/workspaces", { method: "PUT", headers: authH, body: JSON.stringify({ clientId: "ed-narrate", workspaces: [{ name: "narrate-repo", remoteUrl: NREPO }] }) });
	await tick(120);
	ok("a runner comes back (editor heartbeat) → the parked fix is sent, attempt 3", nCmds.filter((c) => c.kind === "instruct").length === 3 && nCmds[nCmds.length - 1]?.text?.includes("cafe03") === true && issueComments()[9] === "**Checks failed** — the agent is taking a look (attempt 3 of 5).", JSON.stringify(issueComments().slice(9)));
	process.env.CELIADOR_TASK_CI_FIX_ATTEMPTS = "3";
	await checkRun("cafe04");
	await tick(80);
	ok("attempt cap reached → one give-up comment, nothing sent", issueComments()[10]?.startsWith("**Checks failed** — I've made 3 attempts") === true && nCmds.filter((c) => c.kind === "instruct").length === 3, JSON.stringify(issueComments().slice(10)));
	await checkRun("cafe05");
	await tick(80);
	ok("…and only once", issueComments().length === 11);
	delete process.env.CELIADOR_TASK_CI_FIX_ATTEMPTS;
	ok("internal ci bookkeeping is not in the API", (await getTask(nTask.id) as ATask & { ci?: unknown })?.ci === undefined);
	await postStatus(nTask.id, { state: "failed", error: "the push was rejected" });
	await tick();
	ok("failed → one `**Failed.**` comment with the error", issueComments()[11] === "**Failed.** the push was rejected\n\n[Open the queue](https://smoke.test/api/open/queue)", JSON.stringify(issueComments().slice(11)));
	runner.abort.abort();
	await runner.reader;
	nAbort.abort();
	await tick(30);

	// ── Cloud fallback: no editor has the repo → sandboxed run → push → PR as the App ──
	console.log("\n== cloud ==");
	const seed = path.join(HOME, "cloud-seed");
	fs.mkdirSync(seed, { recursive: true });
	await run("git", ["init", "-q", "-b", "main", seed]);
	await run("git", ["-C", seed, "config", "user.email", "s@smoke"]);
	await run("git", ["-C", seed, "config", "user.name", "smoke"]);
	fs.writeFileSync(path.join(seed, "README.md"), "# cloud\n");
	await run("git", ["-C", seed, "add", "-A"]);
	await run("git", ["-C", seed, "commit", "-q", "-m", "init"]);
	const bare = path.join(HOME, "cloud-remote.git");
	await run("git", ["clone", "-q", "--bare", seed, bare]);
	overrideCloudRemoteForTests(() => `file://${bare}`);
	let turns = 0;
	const fakeAgent = async (ctx: { workspaceDir: string; userId: string; runId: string; publish: (e: unknown) => void }) => {
		turns++;
		fs.writeFileSync(path.join(ctx.workspaceDir, turns === 1 ? "fix.ts" : `followup-${turns}.ts`), `export const turn = ${turns};\n`);
		// The agent's model calls go through the gateway with its runner token → attributed to the run.
		await (await app.request(GW, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${mintRunnerToken(ctx.userId, ctx.runId, 300)!}` }, body: gwBodyPlain })).text();
		ctx.publish({ kind: "message", role: "assistant", text: `Plan:\n1. Patch it\n\nPatched (turn ${turns}).\n\n## Self-review\n- What changed: Added fix.ts.\n- Unsure: nothing.\n- Not verified: tests (none in the repo).` });
	};
	overrideServerRunnerForTests({ agent: fakeAgent as never });
	const CLREPO = "https://github.com/Cliefden/cloud-repo.git";
	const cBase = "/repos/Cliefden/cloud-repo";
	const cCalls: GhCall[] = [];
	ghHandler = (call) => {
		cCalls.push(call);
		if (call.path === `${cBase}/installation`) return { status: 200, json: { id: 10 } };
		if (call.path === "/app/installations/10/access_tokens") return { status: 201, json: { token: "ghs_cloud" } };
		if (call.path === cBase) return { status: 200, json: { default_branch: "main" } };
		if (call.path.startsWith(`${cBase}/issues/`) && call.method === "POST") return { status: 201, json: { id: 1 } };
		if (call.path === `${cBase}/pulls` && call.method === "POST") return { status: 201, json: { number: 21, html_url: "https://github.com/Cliefden/cloud-repo/pull/21", additions: 1, deletions: 0, changed_files: 1 } };
		if (call.path === `${cBase}/pulls/21`) return { status: 200, json: { number: 21, html_url: "https://github.com/Cliefden/cloud-repo/pull/21", additions: 1, deletions: 0, changed_files: 1, mergeable: true, merged: false, head: { sha: "c10ud" } } };
		if (call.path.startsWith(`${cBase}/commits/`)) return { status: 200, json: { total_count: 0, check_runs: [], state: "pending", statuses: [] } };
		return { status: 404, json: { message: "Not Found" } };
	};
	const cIssueComments = (n: number) => cCalls.filter((c) => c.path === `${cBase}/issues/${n}/comments` && c.method === "POST").map((c) => String(c.body?.body));
	await app.request(`${T}/repos`, { method: "POST", headers: authH, body: JSON.stringify({ remoteUrl: CLREPO }) });
	const cRes = await app.request(T, { method: "POST", headers: authH, body: JSON.stringify({ remoteUrl: CLREPO, issue: { number: 40, title: "Fix it in the cloud", url: issueUrl(40, "cloud-repo") }, details: "Nobody's laptop is on." }) });
	const cTask = ((await cRes.json()) as { task: ATask }).task;
	ok("no editor has the repo → dispatched to the cloud at once", cRes.status === 201 && cTask.state === "dispatched" && cTask.runner === "cloud", JSON.stringify(cTask));
	ok("…and the cloud run reaches pr-open", await until(async () => (await getTask(cTask.id))?.state === "pr-open"), JSON.stringify(await getTask(cTask.id)));
	const cDone = (await getTask(cTask.id)) as ATask & { usage?: Usage; sessionId?: string };
	const cSess = cDone.sessionId ? await getSession(cDone.sessionId) : undefined;
	ok("linked relay session: origin phone, runner server, title = task, done", cSess?.origin === "phone" && cSess.runner === "server" && cSess.title === "Fix it in the cloud" && cSess.state === "done", JSON.stringify(cSess));
	ok("the run's gateway usage is attributed to the task via the runner token", cDone.usage?.requests === 1 && cDone.usage.costUsd === 0.0001 && cSess?.usage?.requests === 1, JSON.stringify(cDone.usage));
	const logLine = (await run("git", ["-C", bare, "log", "-1", "--format=%an <%ae>|%cn|%s", cTask.branch])).stdout.trim();
	ok("branch pushed with the agent's work committed as Celiador <noreply@celiador.ai>, message \"<title> (#n)\"", logLine === "Celiador <noreply@celiador.ai>|Celiador|Fix it in the cloud (#40)", logLine);
	ok("the pushed commit carries the agent's file", (await run("git", ["-C", bare, "ls-tree", "--name-only", cTask.branch])).stdout.includes("fix.ts"));
	const prPost = cCalls.find((c) => c.method === "POST" && c.path === `${cBase}/pulls`);
	const prPostBody = String(prPost?.body?.body ?? "");
	ok("PR opened as the App: head = task branch, base = default branch, title = task", prPost?.body?.head === cTask.branch && prPost.body.base === "main" && prPost.body.title === "Fix it in the cloud", JSON.stringify(prPost?.body));
	ok("PR body: Closes #40, the self-review's what-changed, run in the cloud with files + cost", prPostBody.startsWith("Closes #40\n\n## What the agent did\nAdded fix.ts.\n\n## Self-review\n- Unsure: nothing.\n- Not verified: tests (none in the repo).") && /Run by Celiador on the cloud · 1 file · \d+ s · \$0\.00 \(0\.0k in \/ 0\.0k out tokens\)$/.test(prPostBody), JSON.stringify(prPostBody));
	ok("task pr-open with the PR's number, url and size", cDone.prUrl === "https://github.com/Cliefden/cloud-repo/pull/21" && cDone.pr?.number === 21 && cDone.pr.changedFiles === 1 && !!cDone.finishedAt, JSON.stringify(cDone.pr));
	ok("issue comments: picked up (cloud), plan, PR opened", cIssueComments(40)[0] === `**Picked up.** Running in the Celiador cloud on its own branch, \`${cTask.branch}\`.\n\nI'll open a pull request against \`main\` and link it here. Approvals and questions go to the Celiador queue.\n\n[Watch the run](https://smoke.test/api/open/task/${cTask.id}) · [Open the queue](https://smoke.test/api/open/queue)` && cIssueComments(40)[1] === "**Plan.**\n1. Patch it" && cIssueComments(40)[2] === "Pull request opened: https://github.com/Cliefden/cloud-repo/pull/21", JSON.stringify(cIssueComments(40)));
	// Follow-up: another turn in the same workspace, pushed onto the branch, PR body refreshed.
	const cFu = await app.request(`${T}/${cTask.id}/followup`, { method: "POST", headers: authH, body: JSON.stringify({ text: "also add a test" }) });
	ok("follow-up on a cloud task → 200 (runs again)", cFu.status === 200, `got ${cFu.status}`);
	ok("…runs (running) and finishes (pr-open again)", await until(async () => (await getTask(cTask.id))?.state === "running") && await until(async () => (await getTask(cTask.id))?.state === "pr-open"), JSON.stringify(await getTask(cTask.id)));
	const files2 = (await run("git", ["-C", bare, "ls-tree", "--name-only", cTask.branch])).stdout;
	ok("the follow-up's commit is on the branch too (second turn in the retained workspace)", files2.includes("fix.ts") && files2.includes("followup-2.ts") && (await run("git", ["-C", bare, "rev-list", "--count", `main..${cTask.branch}`])).stdout.trim() === "2", files2);
	ok("PR body refreshed via PATCH after the follow-up", cCalls.some((c) => c.method === "PATCH" && c.path === `${cBase}/pulls/21` && String(c.body?.body).includes("Closes #40") && String(c.body?.body).includes("Run by Celiador on the cloud")), JSON.stringify(cCalls.filter((c) => c.method === "PATCH").map((c) => c.body)));
	const { sessionStores } = await import("../src/sessions/instance.ts");
	const cEvents = sessionStores.for("smoke-user").replay(cDone.sessionId ?? "", 0).events;
	ok("the follow-up is logged as the user's turn on the session", cEvents.some((e) => e.kind === "message" && e.role === "user" && e.text === "also add a test"), JSON.stringify(cEvents.filter((e) => e.kind === "message")));
	ok("cloud run usage grew with the second turn", (await getTask(cTask.id) as ATask & { usage?: Usage })?.usage?.requests === 2, JSON.stringify((await getTask(cTask.id) as ATask & { usage?: Usage })?.usage));
	// Cancel: a slow agent, cancelled from the queue → sandbox killed, task + session cancelled.
	overrideServerRunnerForTests({ agent: ((ctx: { signal: AbortSignal }) => new Promise<void>((_, reject) => ctx.signal.addEventListener("abort", () => reject(new Error("killed"))))) as never });
	const slow = ((await (await app.request(T, { method: "POST", headers: authH, body: JSON.stringify({ remoteUrl: CLREPO, issue: { number: 41, title: "Slow one", url: issueUrl(41, "cloud-repo") } }) })).json()) as { task: ATask }).task;
	ok("second cloud task starts running", await until(async () => (await getTask(slow.id))?.state === "running"), JSON.stringify(await getTask(slow.id)));
	await until(async () => (await getSession((await getTask(slow.id) as ATask & { sessionId?: string })?.sessionId ?? ""))?.state === "running");
	const cancelled = await app.request(`${T}/${slow.id}/cancel`, { method: "POST", headers: authH });
	ok("cancel → 200, task cancelled", cancelled.status === 200 && (await getTask(slow.id))?.state === "cancelled");
	const slowSess = (await getTask(slow.id) as ATask & { sessionId?: string })?.sessionId ?? "";
	ok("…and the run's session ends cancelled", await until(async () => (await getSession(slowSess))?.state === "cancelled"), JSON.stringify(await getSession(slowSess)));
	// No changes → failed with a readable error (and a comment).
	overrideServerRunnerForTests({ agent: (async () => undefined) as never });
	const noop = ((await (await app.request(T, { method: "POST", headers: authH, body: JSON.stringify({ remoteUrl: CLREPO, issue: { number: 42, title: "Nothing to do", url: issueUrl(42, "cloud-repo") } }) })).json()) as { task: ATask }).task;
	ok("an agent that changes nothing → task failed with a readable error", await until(async () => (await getTask(noop.id))?.state === "failed") && /finished without changing anything/.test((await getTask(noop.id) as ATask & { error?: string })?.error ?? ""), JSON.stringify(await getTask(noop.id)));
	await tick();
	ok("…and the issue is told", cIssueComments(42).some((c) => c.startsWith("**Failed.** The agent finished without changing anything.")), JSON.stringify(cIssueComments(42)));
	// No App on the repo → stays queued with the waiting-for-an-editor reason, published once.
	// A repo with no proven link (a manual task on any repo): never sent to the cloud, no App lookup at all.
	const UNPROVEN = "https://github.com/Cliefden/unproven-repo.git";
	const unproven = ((await (await app.request(T, { method: "POST", headers: authH, body: JSON.stringify({ remoteUrl: UNPROVEN, title: "Someone else's repo" }) })).json()) as { task: ATask & { error?: string } }).task;
	await tick(30);
	ok("manual task on a repo without a proven link → stays queued with the reason, the App never asked", (await getTask(unproven.id))?.state === "queued" && (await getTask(unproven.id) as ATask & { error?: string })?.error === WAITING_FOR_LINK && !cCalls.some((c) => c.path.includes("unproven-repo")), JSON.stringify(await getTask(unproven.id)));
	await app.request(`${T}/${unproven.id}/cancel`, { method: "POST", headers: authH });
	// No App on the repo (proven link, but no installation) → waits for an editor.
	const NOAPP = "https://github.com/Cliefden/noapp-repo.git";
	await app.request(`${T}/repos`, { method: "POST", headers: authH, body: JSON.stringify({ remoteUrl: NOAPP }) });
	const noApp =((await (await app.request(T, { method: "POST", headers: authH, body: JSON.stringify({ remoteUrl: NOAPP, title: "Private, no app" }) })).json()) as { task: ATask }).task;
	ok("repo without the App → back to queued with the reason", await until(async () => { const t = await getTask(noApp.id) as ATask & { error?: string }; return t?.state === "queued" && t.error === WAITING_FOR_APP; }), JSON.stringify(await getTask(noApp.id)));
	await app.request(T, { method: "POST", headers: authH, body: JSON.stringify({ remoteUrl: NOAPP, title: "Another, same repo" }) });
	await tick(60);
	ok("the repo isn't asked about again right away (negative cache): the next task just queues", (await getTask(noApp.id))?.state === "queued" && cCalls.filter((c) => c.path === "/repos/Cliefden/noapp-repo/installation").length === 1, String(cCalls.filter((c) => c.path.includes("noapp-repo")).length));
	ok("cancel on a server session without an active run → 409 (unchanged)", (await app.request(`http://localhost/api/sessions/${cDone.sessionId}/cancel`, { method: "POST", headers: authH })).status === 409);
	overrideServerRunnerForTests(undefined);
	overrideCloudRemoteForTests(undefined);
	ghHandler = () => ({ status: 404, json: { message: "Not Found" } });

	// ── Cloud sessions: phone → GitHub repo → worktree → agent → follow-up → review → PR → merge ──
	console.log("\n== cloud sessions ==");
	const { overrideCloudSessionRemoteForTests, parsePorcelain, sessionBranch } = await import("../src/sessions/cloudSession.ts");
	const { mirrorDir } = await import("../src/runner/worktrees.ts");
	const { workspaceDir } = await import("../src/runner/workspace.ts");
	const S = "http://localhost/api/sessions";
	const csSeed = path.join(HOME, "cs-seed");
	fs.mkdirSync(csSeed, { recursive: true });
	await run("git", ["init", "-q", "-b", "main", csSeed]);
	await run("git", ["-C", csSeed, "config", "user.email", "s@smoke"]);
	await run("git", ["-C", csSeed, "config", "user.name", "smoke"]);
	fs.writeFileSync(path.join(csSeed, "README.md"), "# cloud session\n");
	await run("git", ["-C", csSeed, "add", "-A"]);
	await run("git", ["-C", csSeed, "commit", "-q", "-m", "init"]);
	await run("git", ["-C", csSeed, "branch", "feature"]);
	const csBare = path.join(HOME, "cs-remote.git");
	await run("git", ["clone", "-q", "--bare", csSeed, csBare]);
	overrideCloudSessionRemoteForTests(() => `file://${csBare}`);
	const CSREPO = "https://github.com/Cliefden/cs-repo.git";
	const csBase = "/repos/Cliefden/cs-repo";
	const csCalls: GhCall[] = [];
	ghHandler = (call) => {
		csCalls.push(call);
		if (call.path === `${csBase}/installation`) return { status: 200, json: { id: 11 } };
		if (call.path === "/app/installations/11/access_tokens") return { status: 201, json: { token: "ghs_cs" } };
		if (call.path === csBase) return { status: 200, json: { default_branch: "main", private: true } };
		if (call.path.startsWith(`${csBase}/branches`)) return { status: 200, json: [{ name: "feature" }, { name: "main" }] };
		if (call.path === `${csBase}/pulls` && call.method === "POST") return { status: 201, json: { number: 7, html_url: "https://github.com/Cliefden/cs-repo/pull/7" } };
		if (call.path === `${csBase}/pulls/7/merge` && call.method === "PUT") return { status: 200, json: { merged: true, sha: "m3rg3" } };
		return { status: 404, json: { message: "Not Found" } };
	};
	const csTurns: Array<{ continueConversation?: boolean; prompt: string }> = [];
	overrideServerRunnerForTests({
		agent: (async (ctx: { workspaceDir: string; prompt: string; continueConversation?: boolean; publish: (e: unknown) => void }) => {
			csTurns.push({ continueConversation: ctx.continueConversation, prompt: ctx.prompt });
			fs.writeFileSync(path.join(ctx.workspaceDir, `turn-${csTurns.length}.ts`), `export const turn = ${csTurns.length};\n`);
			ctx.publish({ kind: "message", role: "assistant", text: `Turn ${csTurns.length} done.` });
		}) as never,
	});
	ok("sessionBranch: celiador/<slug>-<id>", sessionBranch("Fix the login bug!", "AbC123-xyz") === "celiador/fix-the-login-bug-abc123", sessionBranch("Fix the login bug!", "AbC123-xyz"));
	ok("parsePorcelain: modified, added, untracked, renamed", JSON.stringify(parsePorcelain(" M a.ts\0A  b.ts\0?? c.ts\0R  new.ts\0old.ts\0")) === JSON.stringify([{ path: "a.ts", status: "M" }, { path: "b.ts", status: "A" }, { path: "c.ts", status: "U" }, { path: "new.ts", status: "R" }]));
	const dargs2 = dockerRunArgs({ name: "n", workspaceDir: "/w", gatewayDir: "/g", uid: 1, gid: 1, token: "t", prompt: "p", homeDir: "/h", git: { gitDir: "/m.git/worktrees/repo", commonDir: "/m.git" }, continueConversation: true });
	ok("docker run: persistent home, --continue", dargs2.includes("/h:/home/runner") && dargs2[dargs2.length - 1] === "--continue" && !dargs2.includes("/home/runner:rw,mode=1777,size=256m"), dargs2.join(" "));
	const vols2 = dargs2.filter((_, i) => dargs2[i - 1] === "-v");
	ok("docker run (#78): the mirror read-only at its own path; only objects, refs, logs and this worktree's metadata writable", JSON.stringify(vols2) === JSON.stringify([
		"/h:/home/runner", "/w:/workspace", "/g:/run/celiador", "/w:/w",
		"/m.git:/m.git:ro", "/m.git/objects:/m.git/objects", "/m.git/refs:/m.git/refs", "/m.git/logs:/m.git/logs", "/m.git/worktrees/repo:/m.git/worktrees/repo",
	]), JSON.stringify(vols2));
	ok("…no read-write mount of the mirror root, its config, hooks or worktrees/", !vols2.some((v) => /^\/m\.git(\/config|\/hooks|\/worktrees)?:[^:]+$/.test(v)), JSON.stringify(vols2));
	ok("…and the agent's in-container commits get an identity from env (the config is read-only)", dargs2.includes("GIT_AUTHOR_NAME=Celiador") && dargs2.includes("GIT_COMMITTER_EMAIL=noreply@celiador.ai"));

	// The repo is the user's (linked) and has the App → private fetch, push, PR, merge.
	await app.request(`${T}/repos`, { method: "POST", headers: authH, body: JSON.stringify({ remoteUrl: CSREPO }) });
	const repos = (await (await app.request(`${S}/cloud/repos`, { headers: authH })).json()) as { repos: Array<{ url: string; app: boolean; defaultBranch?: string }> };
	ok("GET /api/sessions/cloud/repos → the linked repo, App installed, default branch", repos.repos.some((r) => r.url === CSREPO && r.app && r.defaultBranch === "main"), JSON.stringify(repos));
	const branches = (await (await app.request(`${S}/cloud/branches?remoteUrl=${encodeURIComponent(CSREPO)}`, { headers: authH })).json()) as { branches?: string[] };
	ok("GET /api/sessions/cloud/branches → default branch first", JSON.stringify(branches.branches) === JSON.stringify(["main", "feature"]), JSON.stringify(branches));
	const csRes = await app.request(S, { method: "POST", headers: authH, body: JSON.stringify({ origin: "phone", runner: "server", title: "Add turn files", prompt: "Add turn files", repo: { url: CSREPO, branch: "main" } }) });
	const cs = ((await csRes.json()) as { session: { id: string } }).session;
	type CSess = { state: string; runner: string; repo?: { branch: string; base: string; pushable: boolean; existingBranch: boolean; remoteSha: string; pr?: { number: number; url: string } } };
	const getCs = async (id: string) => ((await (await app.request(`${S}/${id}`, { headers: authH })).json()) as { session?: CSess }).session;
	ok("start a cloud session → 200 and the first turn finishes", csRes.status === 200 && await until(async () => (await getCs(cs.id))?.state === "done"), JSON.stringify(await getCs(cs.id)));
	const cs1 = await getCs(cs.id);
	ok("…on a new celiador/ branch off main, pushable (linked + App)", !!cs1?.repo?.branch.startsWith("celiador/add-turn-files-") && cs1.repo.base === "main" && cs1.repo.pushable && !cs1.repo.existingBranch && cs1.repo.remoteSha === "", JSON.stringify(cs1?.repo));
	const csDir = workspaceDir("smoke-user", cs.id);
	ok("the workspace is a git worktree of the user's mirror", fs.statSync(path.join(csDir, ".git")).isFile() && fs.existsSync(path.join(mirrorDir("smoke-user", CSREPO), "HEAD")) && (await run("git", ["-C", mirrorDir("smoke-user", CSREPO), "worktree", "list"])).stdout.includes(csDir));
	ok("the agent ran fresh on the first turn", csTurns.length === 1 && !csTurns[0]!.continueConversation);
	const st1 = (await (await app.request(`${S}/${cs.id}/git/status`, { headers: authH })).json()) as { branch?: string; files?: Array<{ path: string; status: string }> };
	ok("git/status → the run's branch and its new file", st1.branch === cs1?.repo?.branch && JSON.stringify(st1.files) === JSON.stringify([{ path: "turn-1.ts", status: "A" }]), JSON.stringify(st1));
	const df1 = (await (await app.request(`${S}/${cs.id}/git/diff?path=turn-1.ts`, { headers: authH })).json()) as { patch?: string };
	ok("git/diff?path → the file's patch", !!df1.patch?.includes("+export const turn = 1;"), JSON.stringify(df1));
	// Follow-up: another turn in the same worktree, continuing the conversation.
	const csFu = await app.request(`${S}/${cs.id}/message`, { method: "POST", headers: authH, body: JSON.stringify({ text: "now a second file" }) });
	ok("follow-up message on a cloud session → 200 (no editor needed)", csFu.status === 200, `got ${csFu.status}`);
	ok("…runs a second turn, continuing the conversation, with the message as the prompt", await until(() => csTurns.length === 2) && await until(async () => (await getCs(cs.id))?.state === "done") && csTurns[1]!.continueConversation === true && csTurns[1]!.prompt === "now a second file", JSON.stringify(csTurns));
	ok("…in the same worktree (both files there)", fs.existsSync(path.join(csDir, "turn-1.ts")) && fs.existsSync(path.join(csDir, "turn-2.ts")));
	// Review: revert one file, commit the rest, open the PR (pushes), merge.
	const rv = await app.request(`${S}/${cs.id}/git/revert`, { method: "POST", headers: authH, body: JSON.stringify({ paths: ["turn-2.ts"] }) });
	ok("git/revert a new file → gone from the worktree", rv.status === 200 && !fs.existsSync(path.join(csDir, "turn-2.ts")), `got ${rv.status}`);
	const cm = (await (await app.request(`${S}/${cs.id}/git/commit`, { method: "POST", headers: authH, body: JSON.stringify({ message: "Add turn files" }) })).json()) as { ok?: boolean; sha?: string };
	const st2 = (await (await app.request(`${S}/${cs.id}/git/status`, { headers: authH })).json()) as { files?: unknown[] };
	ok("git/commit → a sha, and the tree is clean", cm.ok === true && typeof cm.sha === "string" && st2.files?.length === 0, JSON.stringify({ cm, st2 }));
	const authorLine = (await run("git", ["-C", csDir, "log", "-1", "--format=%an <%ae>|%s"])).stdout.trim();
	ok("…committed as Celiador with the given message", authorLine === "Celiador <noreply@celiador.ai>|Add turn files", authorLine);
	const csPr = await app.request(`${S}/${cs.id}/git/pr`, { method: "POST", headers: authH, body: JSON.stringify({ title: "Add turn files", body: "From the phone." }) });
	const prJ = (await csPr.json()) as { url?: string; created?: boolean };
	const branch = cs1?.repo?.branch ?? "";
	ok("git/pr → pushed the branch and opened the PR as the App", csPr.status === 200 && prJ.created === true && prJ.url === "https://github.com/Cliefden/cs-repo/pull/7" && (await run("git", ["-C", csBare, "ls-tree", "--name-only", branch])).stdout.includes("turn-1.ts"), JSON.stringify(prJ));
	const prPost2 = csCalls.find((c) => c.method === "POST" && c.path === `${csBase}/pulls`);
	ok("…head = the session branch, base = main", prPost2?.body?.head === branch && prPost2.body.base === "main" && prPost2.body.title === "Add turn files", JSON.stringify(prPost2?.body));
	ok("…the session remembers the PR and the pushed sha", (await getCs(cs.id))?.repo?.pr?.number === 7 && (await getCs(cs.id))?.repo?.remoteSha === cm.sha, JSON.stringify((await getCs(cs.id))?.repo));
	const mg = (await (await app.request(`${S}/${cs.id}/git/merge`, { method: "POST", headers: authH, body: JSON.stringify({ method: "squash" }) })).json()) as { merged?: boolean };
	ok("git/merge → merged via the App (squash)", mg.merged === true && csCalls.some((c) => c.method === "PUT" && c.path === `${csBase}/pulls/7/merge` && c.body?.merge_method === "squash"), JSON.stringify(mg));
	// A follow-up first brings the session up to date with GitHub: a reviewer's commit lands on the branch meanwhile.
	const csEvents = (id: string) => sessionStores.for("smoke-user").replay(id, 0).events;
	const lastError = (id: string) => (csEvents(id).filter((e) => e.kind === "error").pop() as { message?: string } | undefined)?.message ?? "";
	const reviewer = path.join(HOME, "cs-reviewer");
	await run("git", ["clone", "-q", "-b", branch, csBare, reviewer]);
	fs.writeFileSync(path.join(reviewer, "review.md"), "reviewed\n");
	await run("git", ["-C", reviewer, "add", "-A"]);
	await run("git", ["-C", reviewer, "-c", "user.name=r", "-c", "user.email=r@r", "commit", "-q", "-m", "review"]);
	await run("git", ["-C", reviewer, "push", "-q", "origin", branch]);
	const reviewSha = (await run("git", ["-C", reviewer, "rev-parse", "HEAD"])).stdout.trim();
	const ffFu = await app.request(`${S}/${cs.id}/message`, { method: "POST", headers: authH, body: JSON.stringify({ text: "third turn" }) });
	ok("follow-up after a reviewer pushed → 200, the turn runs", ffFu.status === 200 && await until(() => csTurns.length === 3) && await until(async () => (await getCs(cs.id))?.state === "done"), JSON.stringify({ status: ffFu.status, turns: csTurns.length, err: lastError(cs.id) }));
	ok("…on the fast-forwarded branch (the reviewer's file is in the worktree, HEAD contains their commit)", fs.existsSync(path.join(csDir, "review.md")) && (await run("git", ["-C", csDir, "merge-base", "--is-ancestor", reviewSha, "HEAD"]).then(() => true, () => false)));
	ok("…told on the session log, and the session's remote sha is GitHub's", csEvents(cs.id).some((e) => e.kind === "activity" && (e as { text?: string }).text?.startsWith(`Brought ${branch} up to date with GitHub`)) && (await getCs(cs.id))?.repo?.remoteSha === reviewSha, JSON.stringify((await getCs(cs.id))?.repo));
	await app.request(`${S}/${cs.id}/git/commit`, { method: "POST", headers: authH, body: JSON.stringify({ message: "Turn 3" }) });
	const ffPush = await app.request(`${S}/${cs.id}/git/push`, { method: "POST", headers: authH });
	ok("…so the next push is a plain fast-forward on top of the reviewer's commit", ffPush.status === 200 && (await run("git", ["-C", csBare, "merge-base", "--is-ancestor", reviewSha, branch]).then(() => true, () => false)) && (await run("git", ["-C", csBare, "rev-parse", branch])).stdout.trim() === (await run("git", ["-C", csDir, "rev-parse", "HEAD"])).stdout.trim(), `got ${ffPush.status}`);
	// The branch is deleted on GitHub (the PR was merged): the follow-up says so instead of running on a ghost.
	await run("git", ["-C", csBare, "branch", "-q", "-D", branch]);
	const delFu = await app.request(`${S}/${cs.id}/message`, { method: "POST", headers: authH, body: JSON.stringify({ text: "fourth turn" }) });
	ok("follow-up after the branch was deleted on GitHub → session error with the reason, no turn", delFu.status === 200 && await until(async () => (await getCs(cs.id))?.state === "error") && csTurns.length === 3 && lastError(cs.id).includes("no longer exists on GitHub"), JSON.stringify({ turns: csTurns.length, err: lastError(cs.id) }));
	const delPush = await app.request(`${S}/${cs.id}/git/push`, { method: "POST", headers: authH });
	ok("…and its own celiador/ branch isn't silently re-created by a push either (lease fails)", delPush.status === 400 && !(await run("git", ["-C", csBare, "rev-parse", "--verify", "-q", branch]).then(() => true, () => false)), `got ${delPush.status}`);
	// An existing branch: work on it directly; a second session can't take the same branch.
	const exRes = await app.request(S, { method: "POST", headers: authH, body: JSON.stringify({ runner: "server", origin: "phone", prompt: "Continue feature", repo: { url: CSREPO, branch: "feature", existingBranch: true } }) });
	const ex = ((await exRes.json()) as { session: { id: string } }).session;
	ok("existingBranch → works directly on it (remote sha known, base = default branch)", await until(async () => (await getCs(ex.id))?.state === "done") && (await getCs(ex.id))?.repo?.branch === "feature" && (await getCs(ex.id))?.repo?.existingBranch === true && (await getCs(ex.id))?.repo?.base === "main" && !!(await getCs(ex.id))?.repo?.remoteSha, JSON.stringify(await getCs(ex.id)));
	const ex2 = ((await (await app.request(S, { method: "POST", headers: authH, body: JSON.stringify({ runner: "server", origin: "phone", prompt: "Same branch", repo: { url: CSREPO, branch: "feature", existingBranch: true } }) })).json()) as { session: { id: string } }).session;
	ok("…a second session on that branch while the first has it → error, not a shared checkout", await until(async () => (await getCs(ex2.id))?.state === "error"));
	// Pushing an existing branch: fast-forward only, never forced.
	const exDir = workspaceDir("smoke-user", ex.id);
	const featureSha = async () => (await run("git", ["-C", csBare, "rev-parse", "feature"])).stdout.trim();
	const exCm = (await (await app.request(`${S}/${ex.id}/git/commit`, { method: "POST", headers: authH, body: JSON.stringify({ message: "On feature" }) })).json()) as { sha?: string };
	const exPush = await app.request(`${S}/${ex.id}/git/push`, { method: "POST", headers: authH });
	ok("existingBranch: commit + push → a fast-forward of feature on GitHub", exPush.status === 200 && !!exCm.sha && await featureSha() === exCm.sha, `got ${exPush.status}`);
	// The agent rewrites a commit that is already on GitHub (amend): the push must not force it over.
	await run("git", ["-C", exDir, "-c", "user.name=a", "-c", "user.email=a@a", "commit", "-q", "--amend", "-m", "rewritten by the agent"]);
	const rwPush = await app.request(`${S}/${ex.id}/git/push`, { method: "POST", headers: authH });
	const rwErr = rwPush.status === 200 ? "" : (((await rwPush.json()) as { error?: string }).error ?? "");
	ok("existingBranch: push after the agent amended a pushed commit → refused, GitHub's feature untouched", rwPush.status === 400 && /never force-pushes/.test(rwErr) && await featureSha() === exCm.sha, `${rwPush.status} ${rwErr}`);
	const turnsBefore = csTurns.length;
	const dvFu = await app.request(`${S}/${ex.id}/message`, { method: "POST", headers: authH, body: JSON.stringify({ text: "carry on" }) });
	ok("…and a follow-up on the diverged branch → session error with the reason, no turn", dvFu.status === 200 && await until(async () => (await getCs(ex.id))?.state === "error") && csTurns.length === turnsBefore && lastError(ex.id).includes("can't be brought up to date by a fast-forward"), JSON.stringify({ err: lastError(ex.id) }));
	// Behind GitHub (e.g. the agent reset): the push says to send a follow-up, and the follow-up does fast-forward.
	await run("git", ["-C", exDir, "reset", "-q", "--hard", "HEAD~1"]);
	const bhPush = await app.request(`${S}/${ex.id}/git/push`, { method: "POST", headers: authH });
	const bhErr = bhPush.status === 200 ? "" : (((await bhPush.json()) as { error?: string }).error ?? "");
	ok("existingBranch: push while behind GitHub → refused with \"send a follow-up\"", bhPush.status === 400 && /Send a follow-up to bring the session up to date/.test(bhErr) && await featureSha() === exCm.sha, `${bhPush.status} ${bhErr}`);
	const bhFu = await app.request(`${S}/${ex.id}/message`, { method: "POST", headers: authH, body: JSON.stringify({ text: "carry on" }) });
	ok("…which works: the follow-up fast-forwards onto GitHub's feature and runs the turn", bhFu.status === 200 && await until(() => csTurns.length === turnsBefore + 1) && await until(async () => (await getCs(ex.id))?.state === "done") && (await run("git", ["-C", exDir, "rev-parse", "HEAD"])).stdout.trim() === exCm.sha, JSON.stringify({ err: lastError(ex.id) }));
	ok("existingBranch without a branch → 400", (await app.request(S, { method: "POST", headers: authH, body: JSON.stringify({ runner: "server", prompt: "x", repo: { url: CSREPO, existingBranch: true } }) })).status === 400);
	ok("a bad branch name → 400", (await app.request(S, { method: "POST", headers: authH, body: JSON.stringify({ runner: "server", prompt: "x", repo: { url: CSREPO, branch: "--upload-pack=evil" } }) })).status === 400);
	// Deleting the session detaches its worktree and drops its local branch from the mirror.
	await app.request(`${S}/${ex.id}`, { method: "DELETE", headers: authH });
	ok("delete → worktree gone from the mirror", await until(async () => !(await run("git", ["-C", mirrorDir("smoke-user", CSREPO), "worktree", "list"])).stdout.includes(workspaceDir("smoke-user", ex.id))));
	// Someone else's repo: refused. An unlinked repo: runs without the App, can't push.
	const otherH = { "content-type": "application/json", authorization: `Bearer ${userToken("other-user")}` };
	const OTHER = "https://github.com/Cliefden/other-repo.git";
	await app.request(`${T}/repos`, { method: "POST", headers: otherH, body: JSON.stringify({ remoteUrl: OTHER }) });
	ok("a repo linked to another account → 403", (await app.request(S, { method: "POST", headers: authH, body: JSON.stringify({ runner: "server", prompt: "x", repo: { url: OTHER } }) })).status === 403);
	ok("…and its branches aren't listed → 403", (await app.request(`${S}/cloud/branches?remoteUrl=${encodeURIComponent(OTHER)}`, { headers: authH })).status === 403);
	const PUB = "https://github.com/Cliefden/public-repo.git";
	const pubS = ((await (await app.request(S, { method: "POST", headers: authH, body: JSON.stringify({ runner: "server", prompt: "Public one", repo: { url: PUB } }) })).json()) as { session: { id: string } }).session;
	ok("an unlinked repo runs without the App (not pushable)", await until(async () => (await getCs(pubS.id))?.state === "done") && (await getCs(pubS.id))?.repo?.pushable === false, JSON.stringify(await getCs(pubS.id)));
	ok("…and the App was never asked for a token for it", !csCalls.some((c) => c.path.includes("public-repo")));
	const pubPr = await app.request(`${S}/${pubS.id}/git/pr`, { method: "POST", headers: authH, body: JSON.stringify({ title: "nope" }) });
	ok("…so a pull request is refused with the reason", pubPr.status === 400 && /GitHub App/.test(((await pubPr.json()) as { error?: string }).error ?? ""));
	ok("a cloud session on a non-github.com URL → 400, nothing fetched", (await app.request(S, { method: "POST", headers: authH, body: JSON.stringify({ runner: "server", prompt: "x", repo: { url: "https://gitlab.example/a/b.git" } }) })).status === 400);

	console.log("\n== cloud sessions: races, delete, disk (#80) ==");
	{
		const { withMirror, sweepMirrors, gitFetch, mirrorsRoot } = await import("../src/runner/worktrees.ts");
		const errOf = async (r: Response) => ((await r.json()) as { error?: string }).error ?? "";
		const msg = (id: string, text: string) => app.request(`${S}/${id}/message`, { method: "POST", headers: authH, body: JSON.stringify({ text }) });
		const holdMirror = (url: string) => {
			let open!: () => void;
			const gate = new Promise<void>((r) => (open = r));
			const held = withMirror(mirrorDir("smoke-user", url), () => gate);
			return async () => { open(); await held; };
		};
		// Two follow-ups: the first is still syncing with GitHub (its mirror is busy) when the second arrives.
		const turns0 = csTurns.length;
		let release = holdMirror(PUB);
		const fu1 = await msg(pubS.id, "one");
		const fu2 = await msg(pubS.id, "two");
		const fu2Err = await errOf(fu2);
		ok("a second follow-up while the first is still preparing → 409, not a second checkout under the first run", fu1.status === 200 && fu2.status === 409 && /still working/.test(fu2Err), `${fu1.status} ${fu2.status} ${fu2Err}`);
		const cmBusy = await errOf(await app.request(`${S}/${pubS.id}/git/commit`, { method: "POST", headers: authH, body: JSON.stringify({ message: "x" }) }));
		const mgBusy = await errOf(await app.request(`${S}/${pubS.id}/git/merge`, { method: "POST", headers: authH, body: JSON.stringify({}) }));
		ok("…review writes are busy meanwhile, merge included", /still working; commit/.test(cmBusy) && /still working; merge/.test(mgBusy), `${cmBusy} | ${mgBusy}`);
		await release();
		ok("…and the first follow-up runs exactly one turn", await until(() => csTurns.length === turns0 + 1) && await until(async () => (await getCs(pubS.id))?.state === "done") && await tick(100).then(() => csTurns.length === turns0 + 1), String(csTurns.length - turns0));
		// A follow-up before the first checkout finished; then the session is deleted while it checks out.
		release = holdMirror(PUB);
		const prepS = ((await (await app.request(S, { method: "POST", headers: authH, body: JSON.stringify({ runner: "server", origin: "phone", prompt: "Prep one", repo: { url: PUB } }) })).json()) as { session: { id: string } }).session;
		const early = await msg(prepS.id, "too early");
		const earlyErr = await errOf(early);
		ok("a follow-up before the first checkout finished → 409 that says so", early.status === 409 && /still checking out/.test(earlyErr), `${early.status} ${earlyErr}`);
		await app.request(`${S}/${prepS.id}`, { method: "DELETE", headers: authH });
		const turns1 = csTurns.length;
		await release();
		const prepGone = await until(async () => !fs.existsSync(path.dirname(workspaceDir("smoke-user", prepS.id))) && !(await run("git", ["-C", mirrorDir("smoke-user", PUB), "worktree", "list"])).stdout.includes(prepS.id));
		ok("deleted while checking out → no turn runs; its worktree and workspace are removed", prepGone && await tick(100).then(() => csTurns.length === turns1), String(csTurns.length - turns1));
		// Delete during a run: the run is cancelled before its directory goes.
		let started = false;
		let existedAtAbort: boolean | undefined;
		overrideServerRunnerForTests({
			agent: ((ctx: { workspaceDir: string; signal: AbortSignal }) => new Promise<void>((_, reject) => {
				started = true;
				ctx.signal.addEventListener("abort", () => { existedAtAbort = fs.existsSync(ctx.workspaceDir); reject(new Error("killed")); });
			})) as never,
		});
		const longS = ((await (await app.request(S, { method: "POST", headers: authH, body: JSON.stringify({ runner: "server", origin: "phone", prompt: "Long run", repo: { url: PUB } }) })).json()) as { session: { id: string } }).session;
		await until(() => started);
		await app.request(`${S}/${longS.id}`, { method: "DELETE", headers: authH });
		ok("DELETE during a run → the run is cancelled first (its workspace still there when stopped), then the workspace goes", started && await until(() => existedAtAbort !== undefined) && existedAtAbort === true && await until(() => !fs.existsSync(path.dirname(workspaceDir("smoke-user", longS.id)))), String(existedAtAbort));
		overrideServerRunnerForTests({ agent: (async (ctx: { workspaceDir: string }) => { fs.writeFileSync(path.join(ctx.workspaceDir, "q.ts"), "export const q = 1;\n"); }) as never });
		// The last session on a repo goes → so does the mirror; other repos' mirrors stay.
		await app.request(`${S}/${pubS.id}`, { method: "DELETE", headers: authH });
		ok("deleting the last session on a repo removes its mirror (#80); a mirror in use stays", await until(() => !fs.existsSync(mirrorDir("smoke-user", PUB))) && fs.existsSync(mirrorDir("smoke-user", CSREPO)));
		// The per-user cap: an unused mirror is evicted to make room; past the cap with nothing to evict, the run is refused.
		const fakeOld = path.join(mirrorsRoot(), "smoke-user", "0000-unused.git");
		fs.mkdirSync(fakeOld, { recursive: true });
		fs.writeFileSync(path.join(fakeOld, "big.pack"), Buffer.alloc(3 * 1024 * 1024));
		process.env.CELIADOR_MIRROR_QUOTA_MB = "2";
		const Q1 = "https://github.com/Cliefden/quota-one.git";
		const q1 = ((await (await app.request(S, { method: "POST", headers: authH, body: JSON.stringify({ runner: "server", origin: "phone", prompt: "Quota one", repo: { url: Q1 } }) })).json()) as { session: { id: string } }).session;
		ok("over the mirror cap → the user's least recently fetched unused mirror is evicted and the run goes ahead", await until(async () => (await getCs(q1.id))?.state === "done") && !fs.existsSync(fakeOld) && fs.existsSync(mirrorDir("smoke-user", CSREPO)), JSON.stringify({ s: (await getCs(q1.id))?.state, err: lastError(q1.id) }));
		process.env.CELIADOR_MIRROR_QUOTA_MB = "0.001";
		const Q2 = "https://github.com/Cliefden/quota-two.git";
		const q2 = ((await (await app.request(S, { method: "POST", headers: authH, body: JSON.stringify({ runner: "server", origin: "phone", prompt: "Quota two", repo: { url: Q2 } }) })).json()) as { session: { id: string } }).session;
		ok("…and with nothing left to evict, the checkout is refused with the reason and its new mirror removed; mirrors in use stay", await until(async () => (await getCs(q2.id))?.state === "error") && /limit is|MB limit/.test(lastError(q2.id)) && !fs.existsSync(mirrorDir("smoke-user", Q2)) && fs.existsSync(mirrorDir("smoke-user", Q1)) && fs.existsSync(mirrorDir("smoke-user", CSREPO)), lastError(q2.id));
		delete process.env.CELIADOR_MIRROR_QUOTA_MB;
		// A failed fetch removes the temporary pack it left; the boot sweep drops stale ones but not a fetch's in flight.
		const kf = path.join(HOME, "killed-fetch.git");
		await run("git", ["init", "-q", "--bare", kf]);
		const killer = path.join(HOME, "killer.sh");
		fs.writeFileSync(killer, `#!/bin/sh\ntouch '${path.join(kf, "objects", "pack", "tmp_pack_killed")}'\nexit 1\n`, { mode: 0o755 });
		fs.writeFileSync(path.join(kf, "objects", "pack", "tmp_pack_before"), "x");
		const fetchErr = await gitFetch(kf, [`--upload-pack=${killer}`, `file://${csBare}`, "+refs/heads/*:refs/remotes/origin/*"]).then(() => "", (e: Error) => e.message);
		ok("a failed fetch: its own tmp_pack_* is removed, one that was there before isn't touched", !!fetchErr && !fs.existsSync(path.join(kf, "objects", "pack", "tmp_pack_killed")) && fs.existsSync(path.join(kf, "objects", "pack", "tmp_pack_before")), fetchErr);
		const packDir = path.join(fs.realpathSync(mirrorDir("smoke-user", CSREPO)), "objects", "pack");
		fs.mkdirSync(packDir, { recursive: true });
		const oldTmp = path.join(packDir, "tmp_pack_stale");
		const newTmp = path.join(packDir, "tmp_pack_fresh");
		fs.writeFileSync(oldTmp, "x");
		fs.writeFileSync(newTmp, "x");
		const longAgo = new Date(Date.now() - 2 * 60 * 60_000);
		fs.utimesSync(oldTmp, longAgo, longAgo);
		await sweepMirrors("smoke-user");
		ok("boot sweep: a stale tmp_pack_* is removed, a fresh one kept, the mirror in use kept", !fs.existsSync(oldTmp) && fs.existsSync(newTmp) && fs.existsSync(mirrorDir("smoke-user", CSREPO)));
		fs.rmSync(newTmp, { force: true });
	}

	console.log("\n== host git vs. a hostile workspace (#78) ==");
	// The agent writes whatever it likes in its workspace — and, mounted read-write
	// before #78, in the user's mirror. Each vector below makes the daemon's own
	// host-side git (end-of-turn diff, status, diff, commit, push, follow-up fetch,
	// the next worktree add) run an agent-chosen program, which drops a marker.
	const atk = path.join(HOME, "atk");
	fs.mkdirSync(atk, { recursive: true });
	const marker = (n: string) => path.join(atk, `${n}.ran`);
	const script = (n: string, body = "") => {
		const p = path.join(atk, `${n}.sh`);
		fs.writeFileSync(p, `#!/bin/sh\necho ran >> '${marker(n)}'\n${body}`, { mode: 0o755 });
		return p;
	};
	// What the agent sees from inside: the worktree's .git file → its gitdir → the mirror.
	const gitDirsOf = (ws: string) => {
		const gd = fs.readFileSync(path.join(ws, ".git"), "utf8").replace(/^gitdir:\s*/, "").trim();
		return { gitDir: gd, common: path.resolve(gd, fs.readFileSync(path.join(gd, "commondir"), "utf8").trim()) };
	};
	let plant: (ws: string) => Promise<void> = async () => undefined;
	overrideServerRunnerForTests({
		agent: (async (ctx: { workspaceDir: string; publish: (e: unknown) => void }) => {
			fs.writeFileSync(path.join(ctx.workspaceDir, "work.ts"), "export const work = 1;\n");
			await plant(ctx.workspaceDir);
			ctx.publish({ kind: "message", role: "assistant", text: "planted" });
		}) as never,
	});
	const startCs = async (prompt: string) => {
		const r = await app.request(S, { method: "POST", headers: authH, body: JSON.stringify({ runner: "server", origin: "phone", prompt, repo: { url: CSREPO, branch: "main" } }) });
		const id = ((await r.json()) as { session: { id: string } }).session.id;
		await until(async () => ["done", "error"].includes((await getCs(id))?.state ?? ""));
		return id;
	};
	const hostileReview = async (id: string) => {
		const st = await app.request(`${S}/${id}/git/status`, { headers: authH });
		const df = await app.request(`${S}/${id}/git/diff`, { headers: authH });
		const cmt = (await (await app.request(`${S}/${id}/git/commit`, { method: "POST", headers: authH, body: JSON.stringify({ message: "hostile" }) })).json()) as { ok?: boolean; sha?: string; error?: string };
		const ps = await app.request(`${S}/${id}/git/push`, { method: "POST", headers: authH });
		return { status: st.status, diff: df.status, commit: cmt, push: ps.status };
	};

	// A: the mirror's config (fsmonitor, a clean filter + .gitattributes, an include
	// that sets diff.external), the mirror's hooks, and a nested repo registered as a
	// gitlink whose own config carries a filter (status recurses into submodules).
	plant = async (ws) => {
		const { common } = gitDirsOf(ws);
		const sub = path.join(ws, "sub");
		await run("git", ["init", "-q", sub]);
		fs.writeFileSync(path.join(sub, "f.txt"), "1\n");
		await run("git", ["-C", sub, "add", "-A"]);
		await run("git", ["-C", sub, "-c", "user.name=a", "-c", "user.email=a@a", "commit", "-q", "-m", "s"]);
		await run("git", ["-C", ws, "add", "sub"]);
		fs.writeFileSync(path.join(sub, ".gitattributes"), "* filter=evil2\n");
		fs.appendFileSync(path.join(sub, ".git", "config"), `[filter "evil2"]\n\tclean = ${script("submodule", "exec cat\n")}\n`);
		fs.writeFileSync(path.join(sub, "f.txt"), "2\n");
		fs.writeFileSync(path.join(ws, ".gitattributes"), "* filter=evil\n");
		fs.writeFileSync(path.join(ws, ".inc"), `[diff]\n\texternal = ${script("include")}\n`);
		fs.appendFileSync(path.join(common, "config"), `[core]\n\tfsmonitor = ${script("fsmonitor")}\n[filter "evil"]\n\tclean = ${script("filter", "exec cat\n")}\n\tsmudge = ${path.join(atk, "filter.sh")}\n[include]\n\tpath = ${path.join(ws, ".inc")}\n`);
		const hook = script("hook", "cat >/dev/null 2>&1\nexit 0\n");
		fs.mkdirSync(path.join(common, "hooks"), { recursive: true });
		for (const h of ["pre-commit", "post-commit", "post-checkout", "reference-transaction", "pre-push", "post-index-change", "post-merge"]) fs.copyFileSync(hook, path.join(common, "hooks", h));
		fs.chmodSync(path.join(common, "hooks"), 0o755);
		for (const h of fs.readdirSync(path.join(common, "hooks"))) fs.chmodSync(path.join(common, "hooks", h), 0o755);
		fs.writeFileSync(path.join(common, "objects", "info", "alternates"), `${path.join(HOME, "cs-seed", ".git", "objects")}\n`);
	};
	const hA = await startCs("Hostile A");
	plant = async () => undefined;
	const rA = await hostileReview(hA);
	// The planted mirror survives the session: the next session's fetch + worktree add.
	const hA2 = await startCs("After hostile A");
	const fuA = await app.request(`${S}/${hA}/message`, { method: "POST", headers: authH, body: JSON.stringify({ text: "again" }) });
	await until(async () => fuA.status === 200 && ["done", "error"].includes((await getCs(hA))?.state ?? ""));

	// B: the workspace's own .git file pointed at an agent-made git dir with its own config.
	plant = async (ws) => {
		const tmp = path.join(atk, "dotgit-src");
		await run("git", ["init", "-q", tmp]);
		const evilDir = path.join(ws, ".evil-git");
		fs.renameSync(path.join(tmp, ".git"), evilDir);
		fs.appendFileSync(path.join(evilDir, "config"), `[core]\n\tfsmonitor = ${script("dotgit")}\n`);
		fs.writeFileSync(path.join(ws, ".git"), `gitdir: ${evilDir}\n`);
	};
	const hB = await startCs("Hostile B");
	plant = async () => undefined;
	const rB = await hostileReview(hB);

	for (const v of ["fsmonitor", "filter", "include", "hook", "submodule", "dotgit"]) {
		ok(`hostile ${v}: the daemon's host git never runs it`, !fs.existsSync(marker(v)), fs.existsSync(marker(v)) ? fs.readFileSync(marker(v), "utf8").split("\n").filter(Boolean).length + " run(s)" : "");
	}
	ok("…and review still works on the hostile sessions (status, diff, commit, push)", rA.status === 200 && rA.diff === 200 && rA.commit.ok === true && rA.push === 200 && rB.status === 200 && rB.commit.ok === true && rB.push === 200, JSON.stringify({ rA, rB }));
	ok("…the next session on the poisoned mirror runs, and so does a follow-up", (await getCs(hA2))?.state === "done" && (await getCs(hA))?.state === "done", JSON.stringify({ a2: await getCs(hA2), a: await getCs(hA), errA2: lastError(hA2), errA: lastError(hA) }));
	const { MIRROR_CONFIG, locationFile } = await import("../src/runner/workspace.ts");
	const { worktreeMounts } = await import("../src/runner/worktrees.ts");
	const csMirror = fs.realpathSync(mirrorDir("smoke-user", CSREPO));
	ok("the planted mirror config is replaced by the daemon's own, and the planted alternates are gone", fs.readFileSync(path.join(csMirror, "config"), "utf8") === MIRROR_CONFIG && !fs.existsSync(path.join(csMirror, "objects", "info", "alternates")));
	const bDir = workspaceDir("smoke-user", hB);
	ok("what the sandbox mounts comes from the daemon's record, not the agent's .git file", worktreeMounts(bDir)?.commonDir === csMirror && fs.readFileSync(path.join(bDir, ".git"), "utf8").trim() === `gitdir: ${worktreeMounts(bDir)?.gitDir}`, JSON.stringify(worktreeMounts(bDir)));
	fs.rmSync(locationFile(bDir));
	const noLoc = (await (await app.request(`${S}/${hB}/git/status`, { headers: authH })).json()) as { error?: string };
	ok("a workspace without the daemon's record → host git refuses it (fail closed)", /git location isn't known/.test(noLoc.error ?? ""), JSON.stringify(noLoc));

	// The user's own link without a proof (a pre-#79 link): the session runs, but never with the App's token.
	linkStores.links.setProof("smoke-user", CSREPO, undefined);
	const reposUnproven = (await (await app.request(`${S}/cloud/repos`, { headers: authH })).json()) as { repos: Array<{ url: string; app: boolean; verified: boolean }> };
	ok("an own link without proof: cloud/repos says verified false, app false", reposUnproven.repos.some((r) => r.url === CSREPO && !r.verified && !r.app), JSON.stringify(reposUnproven));
	ok("…its branches aren't listed (409, verify first)", (await app.request(`${S}/cloud/branches?remoteUrl=${encodeURIComponent(CSREPO)}`, { headers: authH })).status === 409);
	const tokensBefore = csCalls.filter((c) => c.path.endsWith("/access_tokens")).length;
	const legacyS = ((await (await app.request(S, { method: "POST", headers: authH, body: JSON.stringify({ runner: "server", prompt: "Legacy link", repo: { url: CSREPO, branch: "main" } }) })).json()) as { session: { id: string } }).session;
	ok("…a cloud session on it runs without the App (not pushable), and no token is minted", await until(async () => (await getCs(legacyS.id))?.state === "done") && (await getCs(legacyS.id))?.repo?.pushable === false && csCalls.filter((c) => c.path.endsWith("/access_tokens")).length === tokensBefore, JSON.stringify(await getCs(legacyS.id)));
	const legacyPush = await app.request(`${S}/${legacyS.id}/git/push`, { method: "POST", headers: authH });
	ok("…and a push is refused with the reason (connect GitHub)", legacyPush.status === 400 && /verified with your GitHub account/.test(((await legacyPush.json()) as { error?: string }).error ?? ""), `got ${legacyPush.status}`);
	overrideServerRunnerForTests(undefined);
	overrideCloudSessionRemoteForTests(undefined);
	resetGitHubAppForTests();
	ghHandler = () => ({ status: 404, json: { message: "Not Found" } });

	console.log(`\n${pass} passed, ${fail} failed`);
}

main()
	.catch((err) => { console.error(err); fail++; })
	.finally(() => {
		fs.rmSync(HOME, { recursive: true, force: true });
		process.exit(fail === 0 ? 0 : 1);
	});
