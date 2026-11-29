#if DEBUG
import Foundation

/// Static sample data for UI screenshots (gated by the CELIADOR_UI_DEMO env var).
/// DEBUG-only; never compiled into Release.
enum DemoData {
    static var mode: String { ProcessInfo.processInfo.environment["CELIADOR_UI_DEMO"] ?? "" }
    static var isActive: Bool { !mode.isEmpty }

    static func iso(_ ago: TimeInterval) -> String {
        ISO8601DateFormatter().string(from: Date().addingTimeInterval(-ago))
    }

    static let profile = Profile(id: "u1", email: "demo@celiador.ai", displayName: "Stefan", plan: "pro",
                                 settings: [:], createdAt: iso(90 * 86_400), updatedAt: iso(86_400))

    static func usage(requests: Int, input: Int, output: Int, usd: Double) -> AgentUsage {
        AgentUsage(requests: requests, inputTokens: input, outputTokens: output, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: usd)
    }

    /// The account summary: today's usage against the default limits, the month so
    /// far and 14 days of spend (one day over the $10 budget, two idle days).
    static var me: Me {
        let spend: [Double] = [3.42, 6.10, 0, 2.75, 11.20, 4.05, 1.30, 0, 7.85, 5.50, 2.20, 8.90, 3.15, 4.60]
        let day = { (ago: Int) in String(ISO8601DateFormatter().string(from: Date().addingTimeInterval(Double(-ago) * 86_400)).prefix(10)) }
        let history = spend.enumerated().map { i, usd in
            UsageDay(day: day(i), usage: usage(requests: Int(usd * 14), input: Int(usd * 600_000), output: Int(usd * 40_000), usd: usd))
        }
        let today = day(0)
        return Me(
            userId: "u1", email: profile.email, plan: profile.plan,
            usage: history[0].usage,
            limits: AgentLimits(rpm: 30, concurrency: 2, dailyRequests: 500, dailyUsd: 10, dailyInput: 0, dailyOutput: 0),
            resetsAt: ISO8601DateFormatter().string(from: Date().addingTimeInterval(7 * 3600)),
            period: UsagePeriod(
                from: String(today.prefix(8)) + "01", to: today,
                usage: usage(requests: 912, input: 39_400_000, output: 2_610_000, usd: 65.82)
            ),
            history: history,
            tasks: AgentTaskSummary(running: 1, prOpen: 2, mergedLast7Days: 5, costUsdLast7Days: 4.12, concurrency: 3)
        )
    }

    static let diffs: [DiffFile] = [
        DiffFile(id: 1, path: "src/auth/middleware.ts", patch: """
        @@ -12,7 +12,9 @@ export function requireAuth(req, res, next) {
        -  const token = req.headers.authorization
        +  const token = req.headers.authorization?.replace("Bearer ", "")
        +  if (!token) return res.status(401).json({ error: "missing token" })
           // verify the Supabase JWT before continuing
           const user = verify(token, SECRET)
           req.user = user
        """),
        DiffFile(id: 2, path: "src/auth/session.ts", patch: """
        @@ -3,4 +3,6 @@ import { verify } from "./jwt"
        +import { refresh } from "./refresh"
        +
         export async function restore() {
        -  return null
        +  return await refresh()
         }
        """),
    ]

    /// A small workspace tree for the Explorer, keyed by directory path ("" = root).
    static let fileTree: [String: [FileEntry]] = [
        "": [
            FileEntry(name: "src", type: .dir, size: nil),
            FileEntry(name: "README.md", type: .file, size: 1_240),
            FileEntry(name: "package.json", type: .file, size: 512),
        ],
        "src": [
            FileEntry(name: "auth", type: .dir, size: nil),
            FileEntry(name: "index.ts", type: .file, size: 860),
        ],
        "src/auth": [
            FileEntry(name: "middleware.ts", type: .file, size: 734),
            FileEntry(name: "session.ts", type: .file, size: 420),
        ],
    ]

    /// File contents for the code viewer/editor, keyed by path.
    static let fileContents: [String: String] = [
        "src/auth/middleware.ts": """
        import { verify } from "./jwt"

        // Require a valid Supabase bearer token on every protected route.
        export function requireAuth(req, res, next) {
          const token = req.headers.authorization?.replace("Bearer ", "")
          if (!token) return res.status(401).json({ error: "missing token" })
          // verify the Supabase JWT before continuing
          const user = verify(token, SECRET)
          req.user = user
          next()
        }
        """,
        "README.md": """
        # Celiador

        The AI coding editor and its companion app.
        Run an agent, watch it work, and approve changes from your phone.
        """,
    ]

    /// The ready-to-merge task the `run` demo opens.
    static let readyTaskId = "t49"

    private static func repo(_ name: String) -> AgentTask.Repo {
        .init(owner: "Cliefden", name: name, url: "https://github.com/Cliefden/\(name).git")
    }

    private static func task(
        _ id: String, _ number: Int, _ repoName: String, _ title: String, branch: String, state: CeliadorAPI.TaskState,
        session: String?, runner: AgentTask.Runner = .mac, started: TimeInterval, finished: TimeInterval? = nil,
        activity: String? = nil, awaiting: AgentTask.Awaiting? = nil, pr: AgentTask.PullRequest? = nil, error: String? = nil,
        usage: RunUsage? = nil
    ) -> AgentTask {
        let r = repo(repoName)
        return AgentTask(
            id: id, repo: r,
            issue: .init(number: number, title: title, url: "https://github.com/Cliefden/\(repoName)/issues/\(number)"),
            title: title, prompt: title, branch: branch, source: .issueLabel, state: state, sessionId: session,
            prUrl: pr?.url, error: error, createdAt: iso(started + 30), updatedAt: iso(finished ?? 20),
            runner: runner, machine: runner == .mac ? "Stefan's MacBook Pro" : nil,
            startedAt: iso(started), finishedAt: finished.map(iso), activity: activity, awaiting: awaiting, pr: pr,
            usage: usage
        )
    }

    /// Usage priced at the daemon's default rate card ($15 in / $75 out per Mtok).
    private static func usage(_ requests: Int, in input: Int, out output: Int) -> RunUsage {
        RunUsage(requests: requests, inputTokens: input, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: output,
                 costUsd: Double(input) * 15 / 1_000_000 + Double(output) * 75 / 1_000_000)
    }

    /// The queue as designed (Main.dc.html): two that need you, one ready to
    /// merge, two running, plus a little finished history. #58 is a cloud run.
    static let tasks: [AgentTask] = [
        task("t52", 52, "celiador-editor", "Retry the relay with backoff", branch: "52-relay-backoff", state: .running,
             session: "s1", started: 4 * 60 + 10,
             awaiting: .init(kind: .permission, requestId: "r52", text: "Run command: npm test -- relay"),
             usage: usage(3, in: 4_000, out: 800)),
        task("t58", 58, "daemon", "Add arm64 Linux to the release matrix", branch: "58-arm64-linux", state: .running,
             session: "s58", runner: .cloud, started: 9 * 60 + 5,
             awaiting: .init(kind: .question, requestId: "r58", text: "Build on a hosted arm64 runner, or cross-compile on x64?",
                             choices: ["Hosted arm64 runner", "Cross-compile on x64"]),
             usage: usage(5, in: 7_000, out: 1_200)),
        task("t49", 49, "celiador-ios", "Show cloud-run cancel in the session view", branch: "49-cloud-run-cancel", state: .prOpen,
             session: "s49", started: 40 * 60, finished: 28 * 60,
             pr: .init(number: 8, url: "https://github.com/Cliefden/celiador-ios/pull/8", additions: 64, deletions: 11,
                       changedFiles: 3, checks: .passing, mergeable: true, updatedAt: iso(60)),
             usage: usage(9, in: 12_000, out: 2_700)), // $0.38
        task("t61", 61, "celiador-web", "Security page from the docs", branch: "61-security-page", state: .running,
             session: "s61", started: 6 * 60, activity: "Editing src/app/security/page.tsx",
             usage: usage(2, in: 2_000, out: 270)),
        task("t63", 63, "daemon", "Self-hosted daemon guide", branch: "63-self-hosted-guide", state: .running,
             session: "s63", runner: .cloud, started: 2 * 60, activity: "Reading deploy/ and README.md",
             usage: usage(1, in: 600, out: 120)),
        task("t47", 47, "celiador-editor", "Agents view: group runs by repo", branch: "47-group-by-repo", state: .merged,
             session: "s47", started: 5 * 3600, finished: 4 * 3600,
             pr: .init(number: 61, url: "https://github.com/Cliefden/celiador-editor/pull/61", updatedAt: iso(4 * 3600)),
             usage: usage(18, in: 31_000, out: 5_900)), // $0.91
        task("t45", 45, "daemon", "Rate-limit the push test endpoint", branch: "45-push-rate-limit", state: .failed,
             session: "s45", runner: .cloud, started: 7 * 3600, finished: 6 * 3600, error: "tests failed",
             usage: usage(1, in: 200, out: 40)), // under a cent → "<$0.01"
    ]

    /// The #49 run's session log: what the One-run checklist summarises.
    static func runEvents(taskId: String) -> [SessionEvent] {
        guard taskId == readyTaskId else { return [] }
        let json = """
        [
          {"seq":1,"at":"2026-11-29T10:00:01Z","kind":"tool","callId":"c1","name":"Read","input":{"file_path":"Celiador/SessionView.swift"}},
          {"seq":2,"at":"2026-11-29T10:00:02Z","kind":"toolResult","callId":"c1","ok":true},
          {"seq":3,"at":"2026-11-29T10:00:03Z","kind":"tool","callId":"c2","name":"Read","input":{"file_path":"Shared/Api.swift"}},
          {"seq":4,"at":"2026-11-29T10:00:04Z","kind":"toolResult","callId":"c2","ok":true},
          {"seq":5,"at":"2026-11-29T10:00:05Z","kind":"tool","callId":"c3","name":"Edit","input":{"file_path":"Celiador/SessionView.swift"}},
          {"seq":6,"at":"2026-11-29T10:00:06Z","kind":"tool","callId":"c4","name":"Edit","input":{"file_path":"Shared/Api.swift"}},
          {"seq":7,"at":"2026-11-29T10:00:07Z","kind":"tool","callId":"c5","name":"Edit","input":{"file_path":"Shared/Models.swift"}},
          {"seq":8,"at":"2026-11-29T10:00:08Z","kind":"tool","callId":"c6","name":"Bash","input":{"command":"xcodebuild -scheme Celiador -destination 'generic/platform=iOS Simulator' build"}},
          {"seq":9,"at":"2026-11-29T10:00:09Z","kind":"toolResult","callId":"c6","ok":true}
        ]
        """
        return (try? JSONDecoder().decode([SessionEvent].self, from: Data(json.utf8))) ?? []
    }

    /// A patch whose first hunk is `head` and whose totals come to +adds −dels.
    private static func patch(_ head: [String], adds: Int, dels: Int) -> String {
        let headAdds = head.filter { $0.hasPrefix("+") }.count
        let headDels = head.filter { $0.hasPrefix("-") || $0.hasPrefix("−") }.count
        var lines = head
        lines.append("@@ -120,8 +122,\(8 + adds - dels) @@")
        lines += Array(repeating: "+    // …", count: max(0, adds - headAdds))
        lines += Array(repeating: "-    // …", count: max(0, dels - headDels))
        return lines.joined(separator: "\n")
    }

    /// The #49 run's changed files (Changes · 3 files).
    static func runDiffs(taskId: String) -> [DiffFile] {
        guard taskId == readyTaskId else { return [] }
        return [
            DiffFile(id: 1, path: "Celiador/SessionView.swift", patch: patch([
                "@@ toolbar @@",
                "+ if session.runner == .server {",
                "+   Button(\"Cancel run\") { cancel() }",
                "-   Button(\"Stop\") { stop() }",
            ], adds: 48, dels: 9)),
            DiffFile(id: 2, path: "Shared/Api.swift", patch: patch([
                "@@ func cancelSession @@",
                "+ func cancelCloudRun(_ id: String) async throws {",
                "+   _ = try await request(OkEnvelope.self, path: \"api/sessions/\\(id)/cancel\", method: \"POST\")",
            ], adds: 12, dels: 2)),
            DiffFile(id: 3, path: "Shared/Models.swift", patch: patch([
                "@@ struct Session @@",
                "+ var isCloud: Bool { runner == \"server\" }",
            ], adds: 4, dels: 0)),
        ]
    }

    /// Repos "open in the editor" for the New run sheet.
    static let editorWorkspaces: [EditorWorkspace] = [
        EditorWorkspace(name: "celiador-editor", remoteUrl: "https://github.com/Cliefden/celiador-editor.git", branch: "main"),
        EditorWorkspace(name: "celiador", remoteUrl: "https://github.com/Cliefden/celiador.git", branch: "main"),
    ]

    /// Recently used cloud-run repos for the New run sheet.
    static let repoRecents = [
        "https://github.com/Cliefden/celiador-loop-sandbox.git",
        "https://github.com/Cliefden/celiador-remote.git",
    ]

    static let chats: [ChatSummary] = [
        ChatSummary(id: "c1", title: "Refactor auth middleware", origin: "editor", status: "done", createdAt: iso(7200), updatedAt: iso(7200), lastMessageAt: iso(7200)),
        ChatSummary(id: "c2", title: "Fix flaky checkout test", origin: "editor", status: "error", createdAt: iso(90000), updatedAt: iso(90000), lastMessageAt: iso(90000)),
        ChatSummary(id: "c3", title: "Add dark-mode toggle to settings", origin: "phone", status: "done", createdAt: iso(200000), updatedAt: iso(200000), lastMessageAt: iso(200000)),
        ChatSummary(id: "c4", title: "Write onboarding docs", origin: "editor", status: "done", createdAt: iso(540000), updatedAt: iso(540000), lastMessageAt: iso(540000)),
    ]
}
#endif
