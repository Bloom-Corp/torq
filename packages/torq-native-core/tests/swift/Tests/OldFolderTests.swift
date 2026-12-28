import XCTest

@testable import TorqCore

/// A new binary renames `updates/` and `assets/` to `.old-*` and deletes them after the state is saved.
final class OldFolderTests: XCTestCase {
  private let updateId = "0193a5c0-0000-7000-8000-000000000001"
  private var directory: URL!

  override func setUpWithError() throws {
    directory = FileManager.default.temporaryDirectory.appendingPathComponent("torq-\(UUID().uuidString)")
    try write("updates/\(updateId)/main.hbc")
    try write("assets/a.png")
    let state: [String: Any] = [
      "v": 1, "installId": "install-1", "binaryKey": "1.0.0/1/100", "binaryFrameworkId": NSNull(),
      "current": ["id": updateId, "frameworkId": String(repeating: "a", count: 64), "confirmed": true, "attempts": 0],
      "previous": NSNull(), "pending": NSNull(), "failed": [], "rejected": [], "events": [], "lastActiveDay": NSNull(),
    ]
    try JSONSerialization.data(withJSONObject: state).write(to: directory.appendingPathComponent("state.json"))
  }

  override func tearDown() {
    try? FileManager.default.removeItem(at: directory)
  }

  private func write(_ path: String) throws {
    let file = directory.appendingPathComponent(path)
    try FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
    try Data("x".utf8).write(to: file)
  }

  private func makeStore(
    binaryKey: String, renameFails: Bool = false, writeState: ((Data, URL) throws -> Void)? = nil
  ) -> TorqStore {
    var environment = TorqEnvironment(
      directory: directory,
      config: TorqConfig(
        server: "https://torq.example.workers.dev", appId: "my-app", channel: "production", platform: "ios",
        binaryVersion: "1.0.0", publicKeys: []),
      binaryKey: binaryKey, embeddedBytecodeVersion: { 96 }, hasFont: { _ in false }, today: { "2026-12-03" },
      newUUID: { UUID().uuidString.lowercased() }, nowMs: { 1_796_292_000_000 }, framework: "react-native")
    if renameFails { environment.renameFolder = { _, _ in throw CocoaError(.fileWriteUnknown) } }
    if let writeState { environment.writeState = writeState }
    return TorqStore(environment: environment)
  }

  private func names() throws -> [String] {
    try FileManager.default.contentsOfDirectory(atPath: directory.path).sorted()
  }

  private func stateData() throws -> Data {
    try Data(contentsOf: directory.appendingPathComponent("state.json"))
  }

  private func wait(for expected: [String]) throws {
    let deadline = Date().addingTimeInterval(10)
    while try names() != expected && Date() < deadline { usleep(5_000) }
    XCTAssertEqual(try names(), expected)
  }

  func testANewBinaryLeavesOnlyTheState() throws {
    let directory = self.directory!
    var atSave: [String] = []
    let store = makeStore(binaryKey: "1.1.0/2/200") { data, url in
      atSave = try FileManager.default.contentsOfDirectory(atPath: directory.path)
      try data.write(to: url, options: .atomic)
    }
    XCTAssertNil(store.beginLaunch())
    XCTAssertEqual(
      atSave.map { $0.hasPrefix(".old-") ? ".old" : $0 }.sorted(), [".old", ".old", "state.json"],
      "the files are renamed, not deleted, before the save")
    XCTAssertFalse(try names().contains("updates"), "out of reach on return")
    XCTAssertFalse(try names().contains("assets"), "out of reach on return")
    XCTAssertEqual(store.state.binaryKey, "1.1.0/2/200")
    try wait(for: ["state.json"])
  }

  func testAFailedRenameDeletesBeforeItReturns() throws {
    let store = makeStore(binaryKey: "1.1.0/2/200", renameFails: true)
    XCTAssertNil(store.beginLaunch())
    XCTAssertEqual(try names(), ["state.json"])
    XCTAssertEqual(try JSONDecoder().decode(TorqState.self, from: stateData()).binaryKey, "1.1.0/2/200")
    XCTAssertNil(store.state.current)
  }

  func testAFullDiskSavesOnceTheOldFilesAreGone() throws {
    let directory = self.directory!
    let store = makeStore(binaryKey: "1.1.0/2/200") { data, url in
      let names = try FileManager.default.contentsOfDirectory(atPath: directory.path)
      if names.contains(where: { $0.hasPrefix(".old-") || $0 == "updates" || $0 == "assets" }) {
        throw CocoaError(.fileWriteOutOfSpace)
      }
      try data.write(to: url, options: .atomic)
    }
    XCTAssertNil(store.beginLaunch())
    XCTAssertEqual(try names(), ["state.json"])
    XCTAssertEqual(try JSONDecoder().decode(TorqState.self, from: stateData()).binaryKey, "1.1.0/2/200")
  }

  func testASaveThatStillFailsKeepsTheOldState() throws {
    let before = try stateData()
    let store = makeStore(binaryKey: "1.1.0/2/200") { _, _ in throw CocoaError(.fileWriteUnknown) }
    XCTAssertNil(store.beginLaunch())
    XCTAssertEqual(try names(), ["state.json"])
    XCTAssertEqual(try stateData(), before)
  }

  /// What a process killed between the rename and the save leaves: the old state and the renamed folders.
  func testTheNextProcessFinishesAfterAKillBeforeTheSave() throws {
    for name in ["updates", "assets"] {
      try FileManager.default.moveItem(
        at: directory.appendingPathComponent(name), to: directory.appendingPathComponent(".old-\(name)"))
    }
    let store = makeStore(binaryKey: "1.1.0/2/200")
    XCTAssertNil(store.beginLaunch())
    XCTAssertEqual(store.state.binaryKey, "1.1.0/2/200")
    try wait(for: ["state.json"])
  }

  func testALaunchSweepsLeftoversAndKeepsTheStore() throws {
    try write(".old-0193a5c0/a.png")
    XCTAssertEqual(makeStore(binaryKey: "1.0.0/1/100").beginLaunch(), "updates/\(updateId)/main.hbc")
    try wait(for: ["assets", "state.json", "updates"])
    XCTAssertTrue(FileManager.default.fileExists(atPath: directory.appendingPathComponent("assets/a.png").path))
  }
}
