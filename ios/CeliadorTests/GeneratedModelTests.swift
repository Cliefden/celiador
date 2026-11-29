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

    @Test func editorWorkspaceIsIdentifiedByRemote() throws {
        let ws = try decode(EditorWorkspace.self, #"{"name":"celiador","remoteUrl":"https://github.com/Cliefden/celiador.git"}"#)
        #expect(ws.id == "https://github.com/Cliefden/celiador.git")
        #expect(ws.branch == nil)
    }
}
