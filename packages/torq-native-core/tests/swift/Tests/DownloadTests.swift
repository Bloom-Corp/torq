import Foundation
import Network
import XCTest

@testable import TorqCore

// `downloadUpdate` over a real connection: what a slow, silent or cut one answers, and how long it holds the download
// lock. The release is the first case of `download.json`; only the server differs.
final class DownloadTests: XCTestCase {
  private var directory: URL!
  private var manifest = ""
  private var signature = ""
  private var frameworkId = ""
  private var path = ""
  private var bundle = Data()
  private var defaults: [String: Any] = [:]

  override func setUpWithError() throws {
    directory = FileManager.default.temporaryDirectory.appendingPathComponent("torq-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    let vectors = URL(fileURLWithPath: #filePath).deletingLastPathComponent().appendingPathComponent("../../vectors/download.json")
    let json = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(contentsOf: vectors)) as? [String: Any])
    defaults = try XCTUnwrap(json["defaults"] as? [String: Any])
    let first = try XCTUnwrap((json["cases"] as? [[String: Any]])?.first)
    let step = try XCTUnwrap((first["steps"] as? [[String: Any]])?.first)
    manifest = try XCTUnwrap(step["manifest"] as? String)
    signature = try XCTUnwrap(step["signature"] as? String)
    frameworkId = try XCTUnwrap(step["frameworkId"] as? String)
    path = try XCTUnwrap(step["path"] as? String)
    let served = try XCTUnwrap((first["server"] as? [String: [String: Any]])?["GET \(path)"])
    bundle = try XCTUnwrap(Data(base64Encoded: try XCTUnwrap(served["bodyBase64"] as? String)))
  }

  override func tearDown() {
    try? FileManager.default.removeItem(at: directory)
  }

  private func makeStore(_ name: String = "store") throws -> TorqStore {
    let config = try XCTUnwrap(defaults["config"] as? [String: Any])
    let version = UInt32(try XCTUnwrap(defaults["embeddedBytecodeVersion"] as? Int))
    let environment = TorqEnvironment(
      directory: directory.appendingPathComponent(name),
      config: TorqConfig(
        server: config["server"] as! String, appId: config["appId"] as! String, channel: config["channel"] as! String,
        platform: config["platform"] as! String, binaryVersion: config["binaryVersion"] as! String,
        publicKeys: config["publicKeys"] as! [String]),
      binaryKey: defaults["binaryKey"] as! String,
      embeddedBytecodeVersion: { version },
      hasFont: { _ in false },
      today: { "2026-12-03" },
      newUUID: { UUID().uuidString.lowercased() },
      nowMs: { 1_796_292_000_000 })
    let store = TorqStore(environment: environment)
    _ = store.beginLaunch()
    return store
  }

  private func download(_ store: TorqStore, _ server: LocalServer, deadlineMs: Int = 600_000) -> String {
    TorqAssets.downloadUpdate(
      store: store, manifest: manifest, signature: signature, url: server.url(path).absoluteString,
      frameworkId: frameworkId, deadlineMs: deadlineMs)
  }

  private var head: String { "HTTP/1.1 200 OK\r\nContent-Length: \(bundle.count)\r\nConnection: close\r\n\r\n" }

  /// Sends the head, then the first `count` bytes in pieces of 8, `gap` seconds apart, then `close`s or says nothing.
  /// The pieces go out on one serial queue: a timer may fire late, and on a concurrent queue two that fire together can
  /// be sent in the wrong order, which is a `hash` answer.
  private func server(count: Int? = nil, gap: TimeInterval = 0, close: Bool = false) throws -> LocalServer {
    let (bundle, head) = (bundle, head)
    let count = count ?? bundle.count
    let pieces = DispatchQueue(label: "torq.download-tests.pieces")
    return try LocalServer { connection, _ in
      send(connection, head)
      for start in stride(from: 0, to: count, by: 8) {
        pieces.asyncAfter(deadline: .now() + gap * Double(start / 8 + 1)) {
          let last = start + 8 >= count
          send(connection, "", body: bundle.subdata(in: start..<min(start + 8, count)), close: last && close)
        }
      }
    }
  }

  /// A download that did not finish: nothing is staged, and the release is not held against the device.
  private func assertNetwork(_ store: TorqStore, _ answer: String, line: UInt = #line) throws {
    XCTAssertEqual(answer, "network", line: line)
    let state = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(store.stateJson().utf8)) as? [String: Any])
    XCTAssertNil(state["pending"] as? [String: Any], line: line)
    XCTAssertEqual((state["rejected"] as? [Any])?.count, 0, line: line)
  }

  func testASlowSteadyDownloadIsStaged() throws {
    let server = try server(gap: 0.1, close: true)
    defer { server.stop() }
    XCTAssertEqual(download(try makeStore(), server), "")
  }

  func testADripIsStoppedByTheDeadline() throws {
    let server = try server(gap: 0.3, close: true)
    defer { server.stop() }
    let store = try makeStore()
    let started = Date()
    try assertNetwork(store, download(store, server, deadlineMs: 1_500))
    XCTAssertLessThan(Date().timeIntervalSince(started), 3.5)
  }

  func testAConnectionCutNearTheEndIsANetworkError() throws {
    let server = try server(count: bundle.count * 9 / 10, gap: 0.01, close: true)
    defer { server.stop() }
    let store = try makeStore()
    let started = Date()
    try assertNetwork(store, download(store, server))
    // The cut ends it, not the 30 seconds without data.
    XCTAssertLessThan(Date().timeIntervalSince(started), 15)
  }

  private static func drain(_ request: TorqRequest) throws {
    let fetched = try TorqAssets.httpRequest(request)
    defer { fetched.close() }
    while try fetched.next() != nil {}
  }

  /// Takes 30 seconds: the shared session's limit without data, which every iOS binary with `downloadUpdate` has. The
  /// two requests run at once, below the download lock, which would run them in turn.
  func testASilentServerAndAStalledBodyAreStoppedLongBeforeTheDeadline() throws {
    let silent = try LocalServer { _, _ in }
    let stalled = try server(count: bundle.count / 2)
    defer {
      silent.stop()
      stalled.stop()
    }
    let group = DispatchGroup()
    for (name, server) in [("silent", silent), ("stalled", stalled)] {
      let request = TorqRequest(url: server.url(path), deadlineMs: 600_000)
      DispatchQueue.global().async(group: group) {
        let started = Date()
        do {
          try Self.drain(request)
          XCTFail("\(name) should have failed")
        } catch {}
        XCTAssertEqual(Date().timeIntervalSince(started), 30, accuracy: 10, name)
      }
    }
    XCTAssertEqual(group.wait(timeout: .now() + 90), .success)
  }

  func testASecondCallWaitsForTheDownloadThatIsRunning() throws {
    let server = try server(gap: 0.05, close: true)
    defer { server.stop() }
    let store = try makeStore()
    let first = expectation(description: "first")
    DispatchQueue.global().async {
      XCTAssertEqual(self.download(store, server), "")
      first.fulfill()
    }
    while server.requests.isEmpty { usleep(1_000) }
    let started = Date()
    XCTAssertEqual(download(store, server), "")
    XCTAssertGreaterThan(Date().timeIntervalSince(started), 0.3)
    wait(for: [first], timeout: 10)
  }
}
