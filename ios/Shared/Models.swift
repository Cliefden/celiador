import Foundation

// Sessions, tasks and usage are the generated API types (packages/client,
// CeliadorAPI.swift); the extensions here add what the screens need on top.

/// Lifecycle of an agent session, mirroring the daemon's state machine. Unknown
/// (newer) states decode too.
typealias SessionState = CeliadorAPI.SessionState

extension CeliadorAPI.SessionState {
    /// A run is in flight (or paused waiting on you) — worth a live stream + spinner.
    var isActive: Bool { self == .running || self == .awaiting }

    var label: String {
        switch self {
        case .idle: return "idle"
        case .running: return "working…"
        case .awaiting: return "needs you"
        case .done: return "done"
        case .error: return "failed"
        case .cancelled: return "cancelled"
        default: return rawValue
        }
    }
}

/// A server-side handle on one agent run. The editor (runner) drives it; the phone
/// (watcher) observes and steers. Summary and detail share the same shape today.
typealias Session = CeliadorAPI.Session

extension CeliadorAPI.Session: Identifiable {
    /// Runs on Celiador's servers rather than an editor.
    var isCloud: Bool { runner == .server }
}

/// A cloud session's checkout: a git worktree on `branch`, started from `base`.
typealias SessionRepo = CeliadorAPI.SessionRepo

/// One of your repos the cloud can run on (GET /api/sessions/cloud/repos).
struct CloudRepo: Codable, Identifiable, Hashable {
    let url: String
    let owner: String
    let name: String
    /// The Celiador GitHub App is installed (private fetch, push, PR, merge).
    let app: Bool
    var defaultBranch: String? = nil
    var `private`: Bool? = nil
    var id: String { url }
    var label: String { "\(owner)/\(name)" }
}

typealias SessionSummary = Session

/// What one run cost: the gateway requests the daemon attributed to its session,
/// priced at the daemon's published rate card (`GET /api/limits` → `prices`, USD
/// per million tokens; cache reads count as input). Shared by `Session.usage` and
/// `Task.usage`.
typealias RunUsage = CeliadorAPI.Usage

extension CeliadorAPI.Usage: Hashable {
    /// "$0.38", or "<$0.01" for a run that cost less than a cent.
    var costLabel: String { RunUsage.formatCost(costUsd) }

    /// Two decimals, with "<$0.01" under a cent so a cheap run never reads as free.
    static func formatCost(_ usd: Double) -> String {
        if usd > 0 && usd < 0.01 { return "<$0.01" }
        return String(format: "$%.2f", usd)
    }

    public func hash(into hasher: inout Hasher) {
        hasher.combine(requests)
        hasher.combine(inputTokens)
        hasher.combine(outputTokens)
        hasher.combine(costUsd)
    }
}

/// A repo open in the user's editor(s) right now (daemon presence). Feeds the
/// phone's "from your editor" repo picker; `remoteUrl` is a normalised https
/// clone URL the cloud run can clone directly.
typealias EditorWorkspace = CeliadorAPI.WorkspaceEntry

extension CeliadorAPI.WorkspaceEntry: Identifiable, Hashable {
    public var id: String { remoteUrl }
    public func hash(into hasher: inout Hasher) {
        hasher.combine(name)
        hasher.combine(remoteUrl)
        hasher.combine(branch)
    }
}

/// One entry in a session's event log. The daemon sends a discriminated union
/// keyed by `kind`; we decode leniently so an unknown kind never drops the frame.
struct SessionEvent: Codable, Identifiable, Equatable {
    let seq: Int
    let at: String?
    let kind: String
    // Payloads (all optional; which are set depends on `kind`).
    let text: String?
    let role: String?
    let callId: String?
    let name: String?
    let input: [String: String]?
    let ok: Bool?
    let approvalKind: String?
    let title: String?
    let path: String?
    let preview: String?
    let requestId: String?
    let prompt: String?
    let choices: [String]?
    let patch: String?
    let state: SessionState?
    let message: String?
    let from: Int?

    var id: Int { seq }

    enum CodingKeys: String, CodingKey {
        case seq, at, kind, text, role, callId, name, input, ok, approvalKind, title
        case path, preview, requestId, prompt, choices, patch, state, message, from
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        seq = (try? c.decode(Int.self, forKey: .seq)) ?? 0
        kind = (try? c.decode(String.self, forKey: .kind)) ?? "unknown"
        at = try? c.decodeIfPresent(String.self, forKey: .at)
        text = try? c.decodeIfPresent(String.self, forKey: .text)
        role = try? c.decodeIfPresent(String.self, forKey: .role)
        callId = try? c.decodeIfPresent(String.self, forKey: .callId)
        name = try? c.decodeIfPresent(String.self, forKey: .name)
        input = Self.decodeInput(c)
        ok = try? c.decodeIfPresent(Bool.self, forKey: .ok)
        approvalKind = try? c.decodeIfPresent(String.self, forKey: .approvalKind)
        title = try? c.decodeIfPresent(String.self, forKey: .title)
        path = try? c.decodeIfPresent(String.self, forKey: .path)
        preview = try? c.decodeIfPresent(String.self, forKey: .preview)
        requestId = try? c.decodeIfPresent(String.self, forKey: .requestId)
        prompt = try? c.decodeIfPresent(String.self, forKey: .prompt)
        choices = (try? c.decodeIfPresent([String].self, forKey: .choices)) ?? nil
        patch = try? c.decodeIfPresent(String.self, forKey: .patch)
        state = try? c.decodeIfPresent(SessionState.self, forKey: .state)
        message = try? c.decodeIfPresent(String.self, forKey: .message)
        from = try? c.decodeIfPresent(Int.self, forKey: .from)
    }

    /// Tool input as display strings. Tools send any JSON (`{"limit": 50,
    /// "replace_all": true, "edits": [...]}`); a strict `[String: String]`
    /// decode dropped the whole input — path and command included — as soon as
    /// one value wasn't a string. Scalars become their text, arrays/objects
    /// compact JSON, nulls are left out.
    private static func decodeInput(_ c: KeyedDecodingContainer<CodingKeys>) -> [String: String]? {
        guard let raw = try? c.decodeIfPresent([String: JSONValue].self, forKey: .input) else { return nil }
        return raw.compactMapValues(\.displayString)
    }

    /// A short human label for tool calls (e.g. `write_file(src/app.ts)`).
    var toolSummary: String {
        let arg = input?["path"] ?? input?["dir"] ?? ""
        return arg.isEmpty ? (name ?? "tool") : "\(name ?? "tool")(\(arg))"
    }
}

/// Any JSON value, for payloads whose shape the app doesn't own (tool inputs).
enum JSONValue: Codable, Equatable {
    case string(String), number(Double), bool(Bool), array([JSONValue]), object([String: JSONValue]), null

    init(from decoder: Decoder) throws {
        let c = try decoder.singleValueContainer()
        if c.decodeNil() { self = .null }
        else if let b = try? c.decode(Bool.self) { self = .bool(b) }
        else if let n = try? c.decode(Double.self) { self = .number(n) }
        else if let s = try? c.decode(String.self) { self = .string(s) }
        else if let a = try? c.decode([JSONValue].self) { self = .array(a) }
        else { self = .object(try c.decode([String: JSONValue].self)) }
    }

    func encode(to encoder: Encoder) throws {
        var c = encoder.singleValueContainer()
        switch self {
        case .string(let s): try c.encode(s)
        case .number(let n): try c.encode(n)
        case .bool(let b): try c.encode(b)
        case .array(let a): try c.encode(a)
        case .object(let o): try c.encode(o)
        case .null: try c.encodeNil()
        }
    }

    /// Text for display: strings as-is, whole numbers without ".0", arrays and
    /// objects as compact JSON; nil for null.
    var displayString: String? {
        switch self {
        case .string(let s): return s
        case .bool(let b): return b ? "true" : "false"
        case .number(let n):
            if n.rounded() == n, abs(n) < 1e15 { return String(Int64(n)) }
            return String(n)
        case .null: return nil
        case .array, .object:
            let encoder = JSONEncoder()
            encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
            guard let data = try? encoder.encode(self) else { return nil }
            return String(decoding: data, as: UTF8.self)
        }
    }
}

struct DaemonConfig: Codable {
    let authMode: String
    let supabaseUrl: String?
    let supabaseAnonKey: String?
    /// Which sign-in methods this daemon's environment offers. Absent on an
    /// older daemon or when it couldn't ask GoTrue — then show every method.
    let signIn: SignInMethods?

    struct SignInMethods: Codable {
        let password: Bool?
        let magicLink: Bool?
        let github: Bool?
    }
}

// MARK: - App data (served by the daemon: /api/profile, /api/chats)

/// The signed-in user's profile row (public.profiles).
struct Profile: Codable, Identifiable {
    let id: String
    let email: String?
    let displayName: String?
    let plan: String

    enum CodingKeys: String, CodingKey {
        case id, email, plan
        case displayName = "display_name"
    }
}

/// GET /api/me — the signed-in account summary: identity, plan, and today's agent
/// usage against the daemon-enforced daily quota. Mirrors the editor's account
/// panel so both clients show the user the SAME honest numbers the daemon meters.
/// Keys are already camelCase on the wire, so default decoding maps them 1:1.
struct Me: Codable {
    let userId: String
    let email: String?
    /// Billing plan, or nil in token/none (self-host/dev) mode or before a profile row exists.
    let plan: String?
    let usage: AgentUsage
    let limits: AgentLimits
    /// ISO timestamp when the daily counters reset (next UTC midnight).
    let resetsAt: String
    /// Agent task counts (absent on an older daemon).
    let tasks: AgentTaskSummary?
    /// This calendar month (UTC) so far, today included (absent on an older daemon).
    var period: UsagePeriod? = nil
    /// The last 14 UTC days, newest first, zeros on idle days (absent on an older daemon).
    var history: [UsageDay]? = nil
}

/// The account's own usage summed over a span of UTC days (`from`/`to` inclusive, YYYY-MM-DD).
struct UsagePeriod: Codable {
    let from: String
    let to: String
    let usage: AgentUsage
}

/// One UTC day (YYYY-MM-DD) of the account's own usage.
struct UsageDay: Codable, Identifiable {
    let day: String
    let usage: AgentUsage
    var id: String { day }
}

/// The account's agent tasks: what runs now, what waits for review, and the
/// pull requests merged in the last seven days — the number Celiador steers by.
struct AgentTaskSummary: Codable {
    let running: Int
    let prOpen: Int
    let mergedLast7Days: Int
    /// Tasks allowed to run at once (published like the other limits).
    let concurrency: Int
    /// Agent spend over the merged + pr-open tasks finished in the last seven
    /// days, in USD at the daemon's rate card (absent on an older daemon).
    var costUsdLast7Days: Double? = nil
}

/// Today's agent usage (UTC day), as metered by the daemon's quota tracker.
struct AgentUsage: Codable {
    let requests: Int
    let inputTokens: Int
    let outputTokens: Int
    /// What those tokens cost, USD, at the daemon's rate card (absent on an older daemon).
    var costUsd: Double? = nil
}

/// Active per-user daily limits. A `0` means that limit is disabled (unlimited).
struct AgentLimits: Codable {
    let rpm: Int
    let concurrency: Int
    let dailyRequests: Int
    let dailyInput: Int
    let dailyOutput: Int
    /// The daily agent budget in USD — the limit that usually bites (absent on an older daemon).
    var dailyUsd: Double? = nil
}

/// A durable past conversation (public.chats). A chat is a persisted session.
struct ChatSummary: Codable, Identifiable {
    let id: String
    let title: String?
    let origin: String
    let status: String
    let updatedAt: String
    let lastMessageAt: String?

    enum CodingKeys: String, CodingKey {
        case id, title, origin, status
        case updatedAt = "updated_at"
        case lastMessageAt = "last_message_at"
    }
}

/// One durable message within a chat (public.messages). `content` is jsonb `{text}`.
struct ChatMessage: Codable, Identifiable {
    let id: String
    let role: String
    let content: Content
    let seq: Int?
    let createdAt: String

    struct Content: Codable { let text: String? }

    enum CodingKeys: String, CodingKey {
        case id, role, content, seq
        case createdAt = "created_at"
    }

    var text: String { content.text ?? "" }
}

/// Response of GET /api/chats/:id.
struct ChatDetail: Codable {
    let chat: ChatSummary
    let messages: [ChatMessage]
}

// MARK: - Run review (git, served by the editor runner over the relay)

/// One changed file in the session repo's working copy.
/// `status`: "M" modified, "A" added, "D" deleted, "R" renamed, "U" untracked.
typealias GitFileStatus = CeliadorAPI.GitFileStatus

extension CeliadorAPI.GitFileStatus: Identifiable, Hashable {
    public var id: String { path }
    public func hash(into hasher: inout Hasher) {
        hasher.combine(path)
        hasher.combine(status)
    }
}

/// The working copy's review state (GET /api/sessions/:id/git/status).
typealias GitStatus = CeliadorAPI.GitStatus

/// Where the run's branch went (POST /api/sessions/:id/git/push).
struct GitPushResult: Codable {
    let branch: String?
    let remote: String?
}

/// The pull request for the run's branch (POST /api/sessions/:id/git/pr): opened
/// now (`created`), already open, or — when the editor has no GitHub sign-in — a
/// compare link to finish it in the browser.
struct GitPullRequest: Codable {
    let url: String?
    let created: Bool
}

/// The outcome of merging the run's pull request (POST /api/sessions/:id/git/merge).
struct GitMergeResult: Codable {
    let merged: Bool
    let sha: String?
    let url: String?
    /// The agent task that moved to `merged`, when the run belonged to one.
    let taskId: String?
}

// MARK: - Workspace files (served by the daemon: /api/sessions/:id/files|file)

/// One entry in a workspace directory listing.
typealias FileEntry = CeliadorAPI.FsEntry

extension CeliadorAPI.FsEntry: Identifiable, Hashable {
    public var id: String { name }
    var isDir: Bool { type == .dir }
    public func hash(into hasher: inout Hasher) {
        hasher.combine(name)
        hasher.combine(type)
        hasher.combine(size)
    }
}

/// A file's contents (GET /api/sessions/:id/file). `truncated` when it exceeded the cap.
typealias FileContent = CeliadorAPI.FileContent

// MARK: - Agent tasks (the queue: GET /api/tasks)

/// One unit of agent work that ends in a pull request: from a GitHub issue
/// (label `celiador` / `@celiador`) or started by hand. The daemon queues it,
/// hands it to the editor (its own worktree + branch) and records the PR.
typealias AgentTask = CeliadorAPI.Task

extension CeliadorAPI.Task: Identifiable, Hashable {
    typealias Repo = CeliadorAPI.TaskRepo
    typealias Issue = CeliadorAPI.TaskIssue
    /// The linked session is blocked on you: a permission to grant or a question
    /// to answer. `requestId` goes to the session approve/reject/answer endpoints.
    typealias Awaiting = CeliadorAPI.TaskAwaiting
    /// The run's pull request, refreshed by the daemon. Its stats are optional
    /// (a PR GitHub hasn't computed yet leaves them out).
    typealias PullRequest = CeliadorAPI.TaskPullRequest

    /// Equal tasks share an id, so the id is enough for the hash.
    public func hash(into hasher: inout Hasher) { hasher.combine(id) }

    /// queued / dispatched / running hold work; the rest are finished.
    var isActive: Bool { [.queued, .dispatched, .running].contains(state) }
    var isFinished: Bool { [.merged, .failed, .cancelled].contains(state) }
    var isCloud: Bool { runner == .cloud }

    /// The pull request number, from `pr` or parsed from `prUrl` (…/pull/8).
    var prNumber: Int? {
        if let pr { return pr.number }
        guard let prUrl, let range = prUrl.range(of: "/pull/") else { return nil }
        return Int(prUrl[range.upperBound...].prefix { $0.isNumber })
    }

    var pullRequestURL: URL? { (pr?.url ?? prUrl).flatMap(URL.init(string:)) }
}

extension CeliadorAPI.TaskAwaiting {
    /// Anything that isn't a question (including a kind this build doesn't know) is a permission.
    var isPermission: Bool { kind != .question }
}

/// Outcome of POST /api/tasks/:id/merge.
struct TaskMergeResult: Codable {
    let ok: Bool?
    let merged: Bool
    let sha: String?
    let url: String?
}

typealias TaskList = CeliadorAPI.TaskList
