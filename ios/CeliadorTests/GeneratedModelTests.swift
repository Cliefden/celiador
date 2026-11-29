import Foundation
import Testing
@testable import Celiador

/// The models that now alias the generated `CeliadorAPI` types (#68): the
/// payloads the daemon sends still decode, and the app-side conformances
/// (Identifiable ids, isDir) behave as the hand-written structs did.
@Suite("Generated API models")
struct GeneratedModelTests {
    private func decode<T: Decodable>(_ type: T.Type, _ json: String) throws -> T {
        try JSONDecoder().decode(type, from: Data(json.utf8))
    }

    @Test func gitStatusDecodes() throws {
        let s = try decode(GitStatus.self, #"{"branch":"celiador/42-fix","files":[{"path":"a.ts","status":"M"},{"path":"b.ts","status":"U"}]}"#)
        #expect(s.branch == "celiador/42-fix")
        #expect(s.files.map(\.id) == ["a.ts", "b.ts"])
        #expect(s.files[1].status == "U")
    }

    @Test func gitStatusWithoutBranchDecodes() throws {
        let s = try decode(GitStatus.self, #"{"files":[]}"#)
        #expect(s.branch == nil)
        #expect(s.files.isEmpty)
    }

    @Test func fileEntriesDecodeIncludingUnknownKinds() throws {
        let entries = try decode([FileEntry].self, #"[{"name":"src","type":"dir"},{"name":"a.ts","type":"file","size":12},{"name":"l","type":"symlink"}]"#)
        #expect(entries.map(\.isDir) == [true, false, false])
        #expect(entries[1].size == 12)
        #expect(entries[2].type.isKnown == false)
        #expect(Set(entries).count == 3)
    }

    @Test func fileContentDecodes() throws {
        let f = try decode(FileContent.self, #"{"path":"a.ts","content":"x","encoding":"utf8","truncated":false}"#)
        #expect(f == FileContent(path: "a.ts", content: "x", encoding: "utf8", truncated: false))
    }

    @Test func sessionEventDecodesThroughTheContract() throws {
        let e = try decode(SessionEvent.self, #"{"seq":4,"at":"2026-11-29T10:00:00Z","kind":"tool","callId":"c1","name":"Edit","input":{"file_path":"a.swift","replace_all":true,"limit":50}}"#)
        guard case .tool(let tool) = e.payload else {
            Issue.record("expected .tool, got \(e.payload)")
            return
        }
        #expect(tool.callId == "c1")
        #expect(e.seq == 4 && e.at == "2026-11-29T10:00:00Z")
        #expect(e.input == ["file_path": "a.swift", "replace_all": "true", "limit": "50"])
        #expect(e.text == nil)
    }

    @Test func typedFieldsComeThrough() throws {
        let message = try decode(SessionEvent.self, #"{"seq":1,"at":"2026-11-29T10:00:00Z","kind":"message","role":"assistant","text":"Done."}"#)
        let state = try decode(SessionEvent.self, #"{"seq":2,"at":"2026-11-29T10:00:01Z","kind":"state","state":"awaiting"}"#)
        #expect(message.role == "assistant" && message.text == "Done.")
        #expect(state.state == .awaiting)
    }

    /// A known kind that doesn't match the contract (no `at`) is still shown from its raw fields.
    @Test func offContractFrameKeepsItsFields() throws {
        let e = try decode(SessionEvent.self, #"{"seq":3,"kind":"toolResult","callId":"c1","ok":false}"#)
        guard case .unknown(let kind, _) = e.payload else {
            Issue.record("expected .unknown, got \(e.payload)")
            return
        }
        #expect(kind == "toolResult" && e.kind == "toolResult")
        #expect(e.seq == 3 && e.at == nil)
        #expect(e.callId == "c1" && e.ok == false)
    }

    @Test func newerKindIsKept() throws {
        let e = try decode(SessionEvent.self, #"{"seq":9,"at":"2026-11-29T10:00:00Z","kind":"thinking","text":"hmm"}"#)
        #expect(e.kind == "thinking" && e.seq == 9)
        #expect(e.text == "hmm")
    }

    @Test func configDecodesWithAndWithoutSignInMethods() throws {
        let full = try decode(DaemonConfig.self, #"{"authMode":"supabase","supabaseUrl":"https://db.example","supabaseAnonKey":"k","signIn":{"password":true,"magicLink":false,"github":true}}"#)
        #expect(full.authMode == .supabase)
        #expect(full.signIn == DaemonConfig.SignInMethods(password: true, magicLink: false, github: true))
        // An older daemon: no signIn → nil, and the login screen shows every method.
        let old = try decode(DaemonConfig.self, #"{"authMode":"token"}"#)
        #expect(old.signIn == nil && old.supabaseUrl == nil)
    }

    @Test func profileDecodesTheDatabaseRow() throws {
        let p = try decode(Profile.self, #"{"id":"u1","email":"a@b.c","display_name":"Ada","avatar_url":null,"plan":"pro","settings":{"theme":"dark"},"created_at":"2026-01-01T00:00:00.000Z","updated_at":"2026-11-29T10:00:00.000Z"}"#)
        #expect(p.id == "u1" && p.displayName == "Ada" && p.avatarUrl == nil)
        #expect(p.settings["theme"] == .string("dark"))
        let envelope = try decode(CeliadorAPI.ProfileEnvelope.self, #"{"profile":{"id":"u1","email":null,"display_name":null,"avatar_url":null,"plan":"free","settings":{},"created_at":"2026-01-01T00:00:00Z","updated_at":"2026-01-01T00:00:00Z"}}"#)
        #expect(envelope.profile.plan == "free")
    }

    @Test func meDecodesTheAccountSummary() throws {
        let usage = #"{"requests":12,"inputTokens":40000,"outputTokens":2000,"cacheReadTokens":30000,"cacheWriteTokens":500,"costUsd":0.42}"#
        let json = """
        {"userId":"u1","email":null,"plan":"pro","usage":\(usage),
         "limits":{"rpm":30,"concurrency":2,"dailyRequests":500,"dailyUsd":10,"dailyInput":0,"dailyOutput":0},
         "resetsAt":"2026-11-30T00:00:00.000Z",
         "period":{"from":"2026-11-01","to":"2026-11-29","usage":\(usage)},
         "history":[{"day":"2026-11-29","usage":\(usage)},{"day":"2026-11-28","usage":\(usage)}],
         "tasks":{"running":1,"prOpen":2,"mergedLast7Days":5,"costUsdLast7Days":4.12,"concurrency":3}}
        """
        let me = try decode(Me.self, json)
        #expect(me.usage.costUsd == 0.42 && me.limits.dailyUsd == 10)
        #expect(me.period?.from == "2026-11-01")
        #expect(me.history?.map(\.id) == ["2026-11-29", "2026-11-28"])
        #expect(me.tasks.mergedLast7Days == 5 && me.tasks.costUsdLast7Days == 4.12)
    }

    /// The month and the 14 days came later: a daemon without them still decodes.
    @Test func meWithoutPeriodAndHistoryDecodes() throws {
        let usage = #"{"requests":0,"inputTokens":0,"outputTokens":0,"cacheReadTokens":0,"cacheWriteTokens":0,"costUsd":0}"#
        let me = try decode(Me.self, #"{"userId":"u1","email":null,"plan":null,"usage":\#(usage),"limits":{"rpm":0,"concurrency":0,"dailyRequests":0,"dailyUsd":0,"dailyInput":0,"dailyOutput":0},"resetsAt":"2026-11-30T00:00:00Z","tasks":{"running":0,"prOpen":0,"mergedLast7Days":0,"costUsdLast7Days":0,"concurrency":1}}"#)
        #expect(me.period == nil && me.history == nil && me.plan == nil)
    }

    @Test func chatDetailDecodesAndReadsMessageText() throws {
        let detail = try decode(ChatDetail.self, """
        {"chat":{"id":"c1","title":null,"origin":"editor","status":"done","created_at":"2026-11-29T09:00:00Z","updated_at":"2026-11-29T10:00:00Z","last_message_at":null},
         "messages":[{"id":"m1","role":"user","content":{"text":"Fix it"},"seq":1,"created_at":"2026-11-29T09:00:00Z"},
                     {"id":"m2","role":"assistant","content":{"blocks":[]},"seq":null,"created_at":"2026-11-29T09:01:00Z"}]}
        """)
        #expect(detail.chat.id == "c1" && detail.chat.title == nil)
        #expect(detail.messages.map(\.text) == ["Fix it", ""])
        #expect(detail.messages[1].seq == nil)
    }

    @Test func cloudRepoIsIdentifiedByURL() throws {
        let repos = try decode([CloudRepo].self, #"[{"url":"https://github.com/o/r.git","owner":"o","name":"r","app":true,"verified":false,"defaultBranch":"main","private":true}]"#)
        #expect(repos[0].id == "https://github.com/o/r.git" && repos[0].label == "o/r")
        #expect(repos[0].app && !repos[0].verified && repos[0].private == true)
    }

    @Test func gitAndTaskResultsDecode() throws {
        let push = try decode(GitPushResult.self, #"{"ok":true,"branch":null}"#)
        #expect(push.branch == nil && push.remote == nil)
        let pr = try decode(GitPullRequest.self, #"{"url":"https://github.com/o/r/compare/main...b","created":false}"#)
        #expect(URL(string: pr.url) != nil && !pr.created)
        let merge = try decode(GitMergeResult.self, #"{"ok":true,"merged":true,"sha":"abc","url":"https://github.com/o/r/pull/8","taskId":"t1"}"#)
        #expect(merge.merged && merge.taskId == "t1")
        let task = try decode(TaskMergeResult.self, #"{"ok":true,"merged":true,"url":"https://github.com/o/r/pull/8"}"#)
        #expect(task.merged && task.sha == nil)
    }

    @Test func editorWorkspaceIsIdentifiedByRemote() throws {
        let ws = try decode(EditorWorkspace.self, #"{"name":"celiador","remoteUrl":"https://github.com/Cliefden/celiador.git"}"#)
        #expect(ws.id == "https://github.com/Cliefden/celiador.git")
        #expect(ws.branch == nil)
    }
}
