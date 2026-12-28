import Compression
import CryptoKit
import Foundation
import Network
import XCTest

@testable import TorqCore

private func sha(_ data: Data) -> String { SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined() }

/// Bytes that look random and are the same on every run (xorshift32).
private func noise(_ count: Int, _ seed: UInt32) -> Data {
  var x = seed
  return Data(
    (0..<count).map { _ in
      x ^= x << 13
      x ^= x >> 17
      x ^= x << 5
      return UInt8(truncatingIfNeeded: x)
    })
}

private func deflate(_ data: Data) -> Data {
  var out = [UInt8](repeating: 0, count: data.count + 1024)
  let length = data.withUnsafeBytes {
    compression_encode_buffer(
      &out, out.count, $0.bindMemory(to: UInt8.self).baseAddress!, data.count, nil, COMPRESSION_ZLIB)
  }
  return Data(out[0..<length])
}

private func word(_ value: UInt32) -> Data { Data((0..<4).map { UInt8(truncatingIfNeeded: value >> (8 * $0)) }) }

/// A patch of one step: the difference to the base as far as it goes, then the rest as it is.
private func makePatch(base: Data, target: Data) -> Data {
  let add = min(base.count, target.count)
  var stream = word(0) + word(UInt32(add)) + word(UInt32(target.count - add))
  let (a, b) = ([UInt8](base), [UInt8](target))
  stream += Data((0..<add).map { b[$0] &- a[$0] })
  stream += Data(b[add...])
  return Data("TQP1".utf8) + word(UInt32(target.count)) + deflate(stream)
}

private let hermes = Data([0xc6, 0x1f, 0xbc, 0x03, 0xc1, 0x03, 0x19, 0x1f, 96, 0, 0, 0])

private struct Release {
  let id: String
  let bundle: Data
  let manifest: String
  let signature: String
}

private let signer = P256.Signing.PrivateKey()

private func makeRelease(_ n: Int, _ bundle: Data, size: Int? = nil, assets: Data? = nil) -> Release {
  let id = "00000000-0000-4000-8000-\(String(format: "%012d", n))"
  var fields: [String: Any] = [
    "v": 1, "id": id, "keyId": "k1", "appId": "app", "platform": "ios", "channel": "production", "frameworkId": "fw",
    "bundle": ["sha256": sha(bundle), "size": size ?? bundle.count],
    "requires": ["classes": [String](), "images": [String](), "fonts": [String]()],
  ]
  if let assets { fields["assets"] = ["sha256": sha(assets), "size": assets.count] }
  let manifest = String(data: try! JSONSerialization.data(withJSONObject: fields), encoding: .utf8)!
  let signature = try! signer.signature(for: Data(manifest.utf8)).rawRepresentation.base64EncodedString()
    .replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_")
    .replacingOccurrences(of: "=", with: "")
  return Release(id: id, bundle: bundle, manifest: manifest, signature: signature)
}

private let embedded = hermes + noise(200_000, 1)

/// The embedded bundle with a few bytes changed and some appended.
private func edited(_ base: Data, _ seed: Int) -> Data {
  var bytes = [UInt8](base)
  for i in stride(from: 100 + seed, to: bytes.count, by: 997) { bytes[i] = bytes[i] &+ UInt8(truncatingIfNeeded: seed) }
  return Data(bytes) + noise(500, UInt32(seed) + 7)
}

private func once(_ data: Data) -> TorqFetched {
  var sent = false
  return TorqFetched(
    status: 200,
    next: {
      if sent { return nil }
      sent = true
      return data
    }, close: {})
}

/// The decoder over one patch: what it answered and what it gave.
private func decode(base: URL, patch: URL, size: Int64) -> (String, Data) {
  var out = Data()
  do {
    let patchHandle = try FileHandle(forReadingFrom: patch)
    let baseHandle = try FileHandle(forReadingFrom: base)
    defer {
      try? patchHandle.close()
      try? baseHandle.close()
    }
    let reader = try TorqPatchReader(patch: patchHandle, base: baseHandle, size: size, expired: { false })
    while let piece = try reader.next() {
      out += piece
      if out.count > size { return ("too long", out) }
    }
    return ("", out)
  } catch {
    return ((error as? TorqPatch.Failure)?.rawValue ?? "\(error)", out)
  }
}

final class PatchTests: XCTestCase {
  private var directory: URL!
  /// What the "server" holds, by hash, and the hashes asked for.
  private var objects: [String: Data] = [:]
  private var asked: [String] = []
  private var logged: [String] = []

  override func setUpWithError() throws {
    directory = FileManager.default.temporaryDirectory.appendingPathComponent("torq-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    objects = [:]
    asked = []
    logged = []
  }

  override func tearDown() {
    try? FileManager.default.removeItem(at: directory)
  }

  private func file(_ name: String, _ data: Data) throws -> URL {
    let url = directory.appendingPathComponent(name)
    try data.write(to: url)
    return url
  }

  private func makeEnvironment() throws -> TorqEnvironment {
    let base = try file("embedded.jsbundle", embedded)
    var environment = TorqEnvironment(
      directory: directory.appendingPathComponent("store"),
      config: TorqConfig(
        server: "https://torq.test", appId: "app", channel: "production", platform: "ios", binaryVersion: "1.0/1",
        publicKeys: ["k1:\(signer.publicKey.derRepresentation.base64EncodedString())"]),
      binaryKey: "1.0/1",
      embeddedBytecodeVersion: { 96 },
      hasFont: { _ in false },
      today: { "2026-12-28" },
      newUUID: { UUID().uuidString.lowercased() },
      nowMs: { 1_796_292_000_000 })
    environment.embeddedBundle = { base }
    environment.log = { [unowned self] line in logged.append(line) }
    environment.fetchRequest = { [unowned self] request in
      let hash = request.url.lastPathComponent
      asked.append(hash)
      guard let data = objects[hash] else { return TorqFetched(status: 404, next: { nil }, close: {}) }
      return once(data)
    }
    environment.fetchObject = { [unowned self] url in once(objects[url.lastPathComponent]!) }
    return environment
  }

  private func makeStore(_ environment: TorqEnvironment) -> TorqStore {
    let store = TorqStore(environment: environment)
    _ = store.beginLaunch()
    return store
  }

  /// Serves the release's bundle and a patch to it from `base`, and returns the offer.
  private func serve(_ release: Release, base: Data, patch: Data? = nil) -> TorqPatch.Offer {
    let patch = patch ?? makePatch(base: base, target: release.bundle)
    objects[sha(release.bundle)] = release.bundle
    objects[sha(patch)] = patch
    return TorqPatch.Offer(sha256: sha(patch), base: sha(base), size: Double(patch.count))
  }

  private func download(_ store: TorqStore, _ release: Release, _ offer: TorqPatch.Offer, deadlineMs: Int = 600_000)
    -> String
  {
    TorqAssets.downloadUpdatePatched(
      store: store, manifest: release.manifest, signature: release.signature,
      url: "https://torq.test/v1/bundles/\(sha(release.bundle))", frameworkId: "fw", deadlineMs: deadlineMs,
      patch: offer)
  }

  private func state(_ store: TorqStore) -> [String: Any] {
    try! JSONSerialization.jsonObject(with: Data(store.stateJson().utf8)) as! [String: Any]
  }

  private func stored() throws -> [String: Any] {
    let data = try Data(contentsOf: directory.appendingPathComponent("store/state.json"))
    return try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
  }

  private func events(_ store: TorqStore) -> [String] {
    (state(store)["events"] as! [[String: Any]]).map { "\($0["type"]!) \($0["reason"] ?? "-")" }
  }

  private func temporaries() -> [String] {
    ((try? FileManager.default.contentsOfDirectory(atPath: directory.appendingPathComponent("store/updates").path)) ?? [])
      .filter { $0.hasPrefix(".tmp-") }
  }

  private func assertStaged(
    _ store: TorqStore, _ release: Release, reason: String?, line: UInt = #line
  ) throws {
    XCTAssertEqual((state(store)["pending"] as? [String: Any])?["id"] as? String, release.id, line: line)
    let staged = directory.appendingPathComponent("store/updates/\(release.id)/main.hbc")
    XCTAssertEqual(try Data(contentsOf: staged), release.bundle, line: line)
    XCTAssertEqual(events(store), ["downloaded \(reason ?? "-")"], line: line)
    XCTAssertEqual(state(store)["failed"] as? [String], [], line: line)
    XCTAssertEqual((state(store)["rejected"] as? [Any])?.count, 0, line: line)
    XCTAssertNil(try stored()["patch"], line: line)
    XCTAssertEqual(temporaries(), [], line: line)
    XCTAssertTrue(store.fetching.isEmpty, line: line)
  }

  // MARK: The decoder

  func testEveryVector() throws {
    let url = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
      .appendingPathComponent("../../vectors/patches.json")
    let json = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(contentsOf: url)) as? [String: Any])
    let bases = try XCTUnwrap(json["bases"] as? [String: [String: Any]]).mapValues { entry -> Data in
      let data = Data(base64Encoded: entry["base64"] as! String)!
      return (0..<(entry["repeat"] as? Int ?? 1)).reduce(into: Data()) { all, _ in all += data }
    }
    let cases = try XCTUnwrap(json["cases"] as? [[String: Any]])
    XCTAssertGreaterThanOrEqual(cases.count, 46)
    for item in cases {
      let name = item["name"] as! String
      let size = item["size"] as! Int
      let base = try file("base", bases[item["base"] as! String]!)
      let patch = try file("patch", Data(base64Encoded: item["patch"] as! String)!)
      let (failure, out) = decode(base: base, patch: patch, size: Int64(size))
      let right = out.count == size && sha(out) == item["sha256"] as! String
      let got = !failure.isEmpty ? failure : right ? "patch" : "patch:hash"
      XCTAssertEqual(got, item["expect"] as! String, name)
    }
  }

  private var small: (base: Data, target: Data, patch: Data) {
    let base = noise(3000, 11)
    var target = [UInt8](base)
    for i in stride(from: 40, to: target.count, by: 97) { target[i] = target[i] &+ 3 }
    let full = Data(target) + noise(200, 12)
    return (base, full, makePatch(base: base, target: full))
  }

  /// A stream that ends a few hundred bytes past a buffer, in an unchanged run: a decoder can have taken the whole file
  /// while it still holds output. The shared vectors have no case of it.
  func testAStreamThatEndsJustPastABufferIsRead() throws {
    for length in (TorqPatch.chunk + 1)...(TorqPatch.chunk + 600) {
      // The stream is one step of 12 bytes and the difference, all zero but one byte.
      let base = Data((0..<(length - 12)).map { UInt8(truncatingIfNeeded: $0 * 7) })
      var target = base
      target[100] &+= 1
      let (failure, out) = decode(
        base: try file("base", base), patch: try file("patch", makePatch(base: base, target: target)),
        size: Int64(target.count))
      XCTAssertEqual(failure, "", "\(length) bytes")
      XCTAssertEqual(out, target, "\(length) bytes")
    }
  }

  func testTheTimeLimitStopsTheDecoderBetweenPieces() throws {
    let base = Data((0..<(3 * TorqPatch.chunk)).map { UInt8(truncatingIfNeeded: $0 * 7) })
    let patch = try FileHandle(forReadingFrom: file("patch", makePatch(base: base, target: base)))
    let old = try FileHandle(forReadingFrom: file("base", base))
    var asked = 0
    var late = false
    let reader = try TorqPatchReader(
      patch: patch, base: old, size: Int64(base.count),
      expired: {
        asked += 1
        return late
      })
    XCTAssertEqual(try reader.next()?.count, TorqPatch.chunk)
    XCTAssertGreaterThan(asked, 0)
    late = true
    XCTAssertThrowsError(try reader.next()) { XCTAssertEqual($0 as? TorqPatch.Failure, .time) }
  }

  func testALimitThatPassesWhileDecodingIsFollowedByTheFullBundle() throws {
    var pieces = 0
    try fallsBack(
      "patch:time",
      environment: { environment in
        environment.patchTimeMs = 2000
        environment.patchPiece = { next in
          let piece = try next()
          pieces += 1
          Thread.sleep(forTimeInterval: 2.1)
          return piece
        }
      })
    XCTAssertEqual(pieces, 1)
  }

  func testTheFullDownloadHasWhatIsLeftOfTheDeadline() throws {
    var limits: [Int] = []
    try fallsBack(
      "patch:error",
      environment: { environment in
        let serve = environment.fetchRequest
        environment.fetchRequest = { request in
          limits.append(request.deadlineMs)
          return try serve(request)
        }
        environment.patchPiece = { _ in
          Thread.sleep(forTimeInterval: 0.2)
          throw CocoaError(.featureUnsupported)
        }
      })
    // The patch request has the try's limit, the full one the call's 600 s less the try.
    XCTAssertEqual(limits.count, 2)
    XCTAssertTrue((500_000...599_800).contains(limits.last ?? 0), "\(limits)")
  }

  /// The patch worked and placing the release did not: the reason must not say it worked.
  func testAPatchedReleaseThatCannotBePlacedSaysStorage() throws {
    let store = makeStore(try makeEnvironment())
    let next = makeRelease(1, edited(embedded, 1))
    let offer = serve(next, base: embedded)
    let target = directory.appendingPathComponent("store/updates/\(next.id)/main.hbc")
    try FileManager.default.createDirectory(
      at: target.appendingPathComponent("in-the-way"), withIntermediateDirectories: true)
    XCTAssertEqual(download(store, next, offer), "write_failed")
    XCTAssertEqual((try stored()["patch"] as? [String: Any])?["reason"] as? String, "patch:storage")
    try FileManager.default.removeItem(at: target)
    asked = []
    XCTAssertEqual(download(store, next, offer), "")
    XCTAssertEqual(asked, [sha(next.bundle)])
    try assertStaged(store, next, reason: "patch:storage")
  }

  func testACutOffPatchIsRefused() throws {
    let (base, target, patch) = small
    let baseFile = try file("base", base)
    // Every cut short of the last byte the decoder needs.
    for length in 0..<(patch.count - 8) {
      let (failure, _) = decode(base: baseFile, patch: try file("patch", patch.prefix(length)), size: Int64(target.count))
      XCTAssertEqual(failure, "patch:format", "\(length) bytes")
    }
  }

  func testRandomlyDamagedPatchesNeverGiveOtherBytesOrEndTheProcess() throws {
    let (base, target, patch) = small
    let baseFile = try file("base", base)
    let patchFile = try file("patch", patch)
    let handle = try FileHandle(forWritingTo: patchFile)
    var x: UInt32 = 99
    func random(_ below: Int) -> Int {
      x ^= x << 13
      x ^= x >> 17
      x ^= x << 5
      return Int(x % UInt32(below))
    }
    // Damage is applied to the file, or to the stream before it is deflated, which reaches the step rules.
    let bytes = [UInt8](patch)
    var right = 0
    for _ in 0..<100_000 {
      var damaged = bytes
      for _ in 0...random(3) {
        let at = random(damaged.count)
        damaged[at] ^= UInt8(1 + random(255))
      }
      if random(8) == 0 { damaged.removeLast(random(damaged.count)) }
      try handle.truncate(atOffset: 0)
      try handle.write(contentsOf: Data(damaged))
      let (failure, out) = decode(base: baseFile, patch: patchFile, size: Int64(target.count))
      XCTAssertLessThanOrEqual(out.count, target.count)
      if failure.isEmpty {
        XCTAssertEqual(out.count, target.count)
        if out == target { right += 1 }
      } else {
        XCTAssertTrue(failure.hasPrefix("patch:"), failure)
      }
    }
    // Some damage sits where it changes nothing; none of it may turn into the signed bytes by another route.
    XCTAssertLessThan(right, 100_000)
  }

  // MARK: The attempt

  func testAFirstUpdateIsPatchedFromTheEmbeddedBundle() throws {
    let store = makeStore(try makeEnvironment())
    let next = makeRelease(1, edited(embedded, 1))
    let offer = serve(next, base: embedded)
    XCTAssertEqual(download(store, next, offer), "")
    XCTAssertEqual(asked, [offer.sha256])
    try assertStaged(store, next, reason: "patch")
    XCTAssertEqual(logged.count, 1)
    XCTAssertTrue(logged[0].hasPrefix("TorqPatch patch patch=\(Int(offer.size)) bundle=\(next.bundle.count) "), logged[0])
    XCTAssertFalse(logged[0].contains("http") || logged[0].contains(next.id))
  }

  func testAnUpdateIsPatchedFromTheRunningRelease() throws {
    let environment = try makeEnvironment()
    var store = makeStore(environment)
    let first = makeRelease(1, edited(embedded, 1))
    XCTAssertEqual(download(store, first, serve(first, base: embedded)), "")
    store = makeStore(environment)
    store.markHealthy(ranUpdateId: first.id, frameworkId: "fw")
    store.dropEvents(
      String(data: try JSONSerialization.data(withJSONObject: (state(store)["events"] as! [[String: Any]]).map { $0["id"]! }), encoding: .utf8)!)
    asked = []
    let second = makeRelease(2, edited(first.bundle, 2))
    let offer = serve(second, base: first.bundle)
    XCTAssertEqual(download(store, second, offer), "")
    XCTAssertEqual(asked, [offer.sha256])
    try assertStaged(store, second, reason: "patch")
  }

  /// One failure of the try: the full bundle follows in the same call and the release is not held to blame.
  private func fallsBack(
    _ reason: String, line: UInt = #line, patch: ((Release) -> Data)? = nil,
    offer change: ((inout TorqPatch.Offer) -> Void)? = nil, environment edit: ((inout TorqEnvironment) -> Void)? = nil,
    asksForPatch: Bool = true
  ) throws {
    try? FileManager.default.removeItem(at: directory.appendingPathComponent("store"))
    objects = [:]
    asked = []
    var environment = try makeEnvironment()
    edit?(&environment)
    let store = makeStore(environment)
    let next = makeRelease(1, edited(embedded, 1))
    var offer = serve(next, base: embedded, patch: patch?(next))
    change?(&offer)
    XCTAssertEqual(download(store, next, offer), "", reason, line: line)
    XCTAssertEqual(asked, (asksForPatch ? [offer.sha256] : []) + [sha(next.bundle)], reason, line: line)
    try assertStaged(store, next, reason: reason, line: line)
  }

  /// And the release is not tried again, also by the next process when the full download failed too.
  private func isNotTriedAgain(
    _ reason: String, line: UInt = #line, environment edit: ((inout TorqEnvironment) -> Void)? = nil
  ) throws {
    try? FileManager.default.removeItem(at: directory.appendingPathComponent("store"))
    objects = [:]
    asked = []
    var environment = try makeEnvironment()
    edit?(&environment)
    let next = makeRelease(1, edited(embedded, 1))
    let offer = serve(next, base: embedded)
    objects[sha(next.bundle)] = nil
    var store = makeStore(environment)
    XCTAssertEqual(download(store, next, offer), "missing", reason, line: line)
    XCTAssertEqual((try stored()["patch"] as? [String: Any])?["reason"] as? String, reason, line: line)
    objects[sha(next.bundle)] = next.bundle
    store = makeStore(try makeEnvironment())
    asked = []
    XCTAssertEqual(download(store, next, offer), "", reason, line: line)
    XCTAssertEqual(asked, [sha(next.bundle)], reason, line: line)
    try assertStaged(store, next, reason: reason, line: line)
  }

  func testEveryFailureIsFollowedByTheFullBundle() throws {
    try fallsBack("patch:base", offer: { $0.base = String(repeating: "0", count: 64) }, asksForPatch: false)
    try fallsBack("patch:base", environment: { $0.embeddedBundle = { nil } }, asksForPatch: false)
    try fallsBack("patch:server", offer: { $0.sha256 = String(repeating: "0", count: 64) })
    try fallsBack("patch:transfer", offer: { $0.size += 1 })
    try fallsBack("patch:format", patch: { _ in Data("TQP2 is not this format".utf8) })
    try fallsBack(
      "patch:format", offer: { $0.size = Double(edited(embedded, 1).count / 2 + 1) }, asksForPatch: false)
    try fallsBack("patch:format", offer: { $0.size = 1e30 }, asksForPatch: false)
    try fallsBack("patch:hash", patch: { makePatch(base: embedded, target: noise($0.bundle.count, 5).prefix(20) + $0.bundle.dropFirst(20)) })
    try fallsBack("patch:error", environment: { $0.patchPiece = { _ in throw CocoaError(.featureUnsupported) } })
  }

  func testAFailingNetworkIsFollowedByTheFullBundle() throws {
    var failed = false
    try fallsBack(
      "patch:network",
      environment: { environment in
        let serve = environment.fetchRequest
        environment.fetchRequest = { request in
          let fetched = try serve(request)
          if failed { return fetched }
          failed = true
          return TorqFetched(status: 200, next: { throw URLError(.networkConnectionLost) }, close: {})
        }
      })
  }

  /// A full disk, a short write and a failing sync, each on the first write of the try.
  func testADiskThatFailsIsFollowedByTheFullBundle() throws {
    for kind in ["full", "short", "sync", "rebuild"] {
      var disk = TorqDisk()
      var writes = 0
      var syncs = 0
      disk.write = { handle, piece in
        writes += 1
        if (kind == "full" && writes == 1) || (kind == "rebuild" && writes == 2) { throw CocoaError(.fileWriteOutOfSpace) }
        if kind == "short" && writes == 1 {
          try handle.write(contentsOf: piece.prefix(piece.count / 2))
          throw CocoaError(.fileWriteOutOfSpace)
        }
        try handle.write(contentsOf: piece)
      }
      disk.sync = { handle in
        syncs += 1
        if kind == "sync" && syncs == 2 { throw CocoaError(.fileWriteUnknown) }
        try handle.synchronize()
      }
      try fallsBack("patch:storage", environment: { $0.disk = disk })
    }
  }

  func testEachFailureIsNotTriedAgain() throws {
    try isNotTriedAgain("patch:error", environment: { $0.patchPiece = { _ in throw CocoaError(.featureUnsupported) } })
    try isNotTriedAgain("patch:base", environment: { $0.embeddedBundle = { nil } })
    try isNotTriedAgain("patch:time", environment: { $0.patchTimeMs = 0 })
  }

  func testAProcessThatDiedInTheTryTakesTheFullBundleNext() throws {
    let environment = try makeEnvironment()
    var store = makeStore(environment)
    let next = makeRelease(1, edited(embedded, 1))
    let offer = serve(next, base: embedded)
    // What the dead process left: the note, and its temporary files.
    XCTAssertEqual(store.beginPatch(next.id).isAttempt, true)
    let updates = directory.appendingPathComponent("store/updates")
    try FileManager.default.createDirectory(at: updates, withIntermediateDirectories: true)
    try Data("half".utf8).write(to: updates.appendingPathComponent(".tmp-dead"))
    store = makeStore(environment)
    XCTAssertEqual(temporaries(), [])
    XCTAssertEqual(state(store)["failed"] as? [String], [])
    XCTAssertEqual(download(store, next, offer), "")
    XCTAssertEqual(asked, [sha(next.bundle)])
    try assertStaged(store, next, reason: "patch:died")
  }

  func testNoTryAndNoReasonWhenTheTryIsNotWanted() throws {
    // Another release is staged.
    var environment = try makeEnvironment()
    var store = makeStore(environment)
    let first = makeRelease(1, edited(embedded, 1))
    XCTAssertEqual(download(store, first, serve(first, base: embedded)), "")
    let second = makeRelease(2, edited(embedded, 2))
    var offer = serve(second, base: embedded)
    asked = []
    XCTAssertEqual(download(store, second, offer), "")
    XCTAssertEqual(asked, [sha(second.bundle)])
    XCTAssertEqual(events(store).last, "downloaded -")

    // The running release is not confirmed yet.
    store = makeStore(environment)
    let third = makeRelease(3, edited(second.bundle, 3))
    offer = serve(third, base: second.bundle)
    asked = []
    XCTAssertEqual(download(store, third, offer), "")
    XCTAssertEqual(asked, [sha(third.bundle)])

    // A bundle over the limit. Its signed size is all that is looked at before the try.
    try FileManager.default.removeItem(at: directory.appendingPathComponent("store"))
    store = makeStore(environment)
    let big = makeRelease(4, edited(embedded, 4), size: TorqPatch.maxBundleBytes + 1)
    offer = serve(big, base: embedded)
    asked = []
    XCTAssertEqual(download(store, big, offer), "hash")
    XCTAssertEqual(asked, [sha(big.bundle)])
    XCTAssertNil(try stored()["patch"])

    // An offer that is not well formed.
    let next = makeRelease(5, edited(embedded, 5))
    offer = serve(next, base: embedded)
    offer.base = "nothing"
    asked = []
    XCTAssertEqual(download(store, next, offer), "")
    XCTAssertEqual(asked, [sha(next.bundle)])
    XCTAssertNil(try stored()["patch"])
    XCTAssertEqual(logged.filter { $0.contains(" patch:") }, [])
    environment.log = { _ in }
  }

  func testATryThatCannotBeSavedIsNotMade() throws {
    var environment = try makeEnvironment()
    var broken = false
    environment.writeState = { data, url in
      if broken {
        broken = false
        throw CocoaError(.fileWriteOutOfSpace)
      }
      try data.write(to: url, options: .atomic)
    }
    let store = makeStore(environment)
    let next = makeRelease(1, edited(embedded, 1))
    let offer = serve(next, base: embedded)
    broken = true
    XCTAssertEqual(download(store, next, offer), "")
    XCTAssertEqual(asked, [sha(next.bundle)])
    try assertStaged(store, next, reason: "patch:storage")
  }

  /// The base is read through the handle it was hashed from: a file put in its place changes nothing, and bytes changed
  /// inside it give the wrong output, which the signed hash catches.
  func testABaseReplacedBetweenHashAndRead() throws {
    for inPlace in [false, true] {
      try? FileManager.default.removeItem(at: directory.appendingPathComponent("store"))
      var environment = try makeEnvironment()
      let base = try XCTUnwrap(environment.embeddedBundle())
      var done = false
      environment.patchPiece = { next in
        if !done {
          done = true
          if inPlace {
            let handle = try FileHandle(forWritingTo: base)
            try handle.write(contentsOf: noise(embedded.count, 77))
            try handle.close()
          } else {
            try noise(embedded.count, 77).write(to: base, options: .atomic)
          }
        }
        return try next()
      }
      let store = makeStore(environment)
      let next = makeRelease(1, edited(embedded, 1))
      let offer = serve(next, base: embedded)
      asked = []
      XCTAssertEqual(download(store, next, offer), "")
      XCTAssertEqual(asked, inPlace ? [offer.sha256, sha(next.bundle)] : [offer.sha256])
      try assertStaged(store, next, reason: inPlace ? "patch:hash" : "patch")
    }
  }

  func testAStalledServerIsLeftAtTheLimit() throws {
    let server = try LocalServer { connection, _ in
      send(connection, "HTTP/1.1 200 OK\r\nContent-Length: 1000\r\n\r\nTQP1")
    }
    defer { server.stop() }
    for limit in [600, 1500] {
      try? FileManager.default.removeItem(at: directory.appendingPathComponent("store"))
      var environment = try makeEnvironment()
      environment.patchTimeMs = limit
      let memory = environment.fetchRequest
      let next = makeRelease(1, edited(embedded, 1))
      var offer = serve(next, base: embedded)
      offer.size = 1000
      let patch = offer.sha256
      environment.fetchRequest = { request in
        guard request.url.lastPathComponent == patch else { return try memory(request) }
        return try TorqAssets.httpRequest(TorqRequest(url: server.url("/p"), deadlineMs: request.deadlineMs))
      }
      let store = makeStore(environment)
      let started = Date()
      XCTAssertEqual(download(store, next, offer), "")
      let ms = Date().timeIntervalSince(started) * 1000
      XCTAssertGreaterThan(ms, Double(limit) - 50)
      XCTAssertLessThan(ms, Double(limit) + 1500)
      try assertStaged(store, next, reason: "patch:time")
    }
    XCTAssertEqual(TorqPatch.timeLimitMs, 15_000)
  }

  func testTheAssetsFetchedForTheReleaseSurviveAFallback() throws {
    var environment = try makeEnvironment()
    let image = noise(100, 3)
    let list = Data(
      #"{"v":1,"files":[{"key":"images/a.png","sha256":"\#(sha(image))","size":100,"from":"update"}]}"#.utf8)
    objects[sha(image)] = image
    objects[sha(list)] = list
    var cleaning: TorqStore?
    let serveBundle = environment.fetchRequest
    let next = makeRelease(1, edited(embedded, 1), assets: list)
    environment.fetchRequest = { request in
      // A cleanup while the full bundle downloads, two days after the files were fetched.
      if request.url.lastPathComponent == sha(next.bundle) { cleaning?.markHealthy(ranUpdateId: nil, frameworkId: "fw") }
      return try serveBundle(request)
    }
    var later = false
    environment.nowMs = { later ? 1_796_292_000_000 + 10 * 86_400_000 : 1_796_292_000_000 }
    let store = makeStore(environment)
    XCTAssertEqual(TorqAssets.fetch(store: store, manifest: next.manifest, signature: next.signature, frameworkId: "fw"), "")
    var offer = serve(next, base: embedded)
    offer.base = String(repeating: "0", count: 64)
    later = true
    cleaning = store
    XCTAssertEqual(download(store, next, offer), "")
    XCTAssertEqual((state(store)["pending"] as? [String: Any])?["id"] as? String, next.id)
    XCTAssertTrue(
      FileManager.default.fileExists(atPath: directory.appendingPathComponent("store/assets/\(sha(image)).png").path))
  }

  // MARK: state.json

  func testAPatchFieldOfAnyShapeNeverStopsALaunch() throws {
    let environment = try makeEnvironment()
    var writes = 0
    var counting = environment
    counting.writeState = { data, url in
      writes += 1
      try data.write(to: url, options: .atomic)
    }
    let store = makeStore(environment)
    let first = makeRelease(1, edited(embedded, 1))
    XCTAssertEqual(download(store, first, serve(first, base: embedded)), "")
    let url = directory.appendingPathComponent("store/state.json")
    let good = try stored()
    for value: Any in [7, "text", [1, 2], ["id": 5], ["id": "x"], ["id": "x", "reason": 9, "more": true], NSNull()] {
      var json = good
      json["patch"] = value
      try JSONSerialization.data(withJSONObject: json).write(to: url)
      writes = 0
      let loaded = TorqStore(environment: counting)
      XCTAssertEqual(loaded.beginLaunch(), "updates/\(first.id)/main.hbc", "\(value)")
      // One write, the launch's own, as without the field.
      XCTAssertEqual(writes, 1)
      XCTAssertEqual(loaded.state.installId, good["installId"] as? String)
    }
    // A reason from a newer SDK still counts as a try.
    var json = good
    json["patch"] = ["id": "x", "reason": "patch:something-new"]
    try JSONSerialization.data(withJSONObject: json).write(to: url)
    XCTAssertEqual(TorqStore(environment: environment).state.patch?.reason, "patch:something-new")
  }
}

extension TorqStore.PatchStart {
  fileprivate var isAttempt: Bool {
    if case .attempt = self { return true }
    return false
  }
}
