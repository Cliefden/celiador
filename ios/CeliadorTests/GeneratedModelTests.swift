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

    @Test func editorWorkspaceIsIdentifiedByRemote() throws {
        let ws = try decode(EditorWorkspace.self, #"{"name":"celiador","remoteUrl":"https://github.com/Cliefden/celiador.git"}"#)
        #expect(ws.id == "https://github.com/Cliefden/celiador.git")
        #expect(ws.branch == nil)
    }
}
