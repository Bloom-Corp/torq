// Generated from packages/torq-native-core/ios/TorqPatch.swift. Edit it there.
import Compression
import CryptoKit
import Foundation
import os

// Patch updates on the device (docs/designs/patch-updates.md): the TQP1 decoder (sections 1 and 7) and the attempt
// that uses it (section 6). A patch is only a cheaper way to the signed bytes, so nothing here trusts it and no failure
// here says anything about the release: the caller downloads the full bundle.

enum TorqPatch {
  /// A bundle over this gets no patch. A measurement on a phone sets it before release. The same as the CLI's
  /// `PATCH_MAX_BUNDLE`.
  static let maxBundleBytes = 16 * 1024 * 1024
  /// The attempt's time, network and decoding together. The full download that follows keeps its own limit.
  static let timeLimitMs = 15_000
  static let chunk = 64 * 1024

  /// Why a try ended, as the `downloaded` event says it.
  enum Failure: String, Error {
    case base = "patch:base"
    case network = "patch:network"
    case server = "patch:server"
    case transfer = "patch:transfer"
    case format = "patch:format"
    case hash = "patch:hash"
    case storage = "patch:storage"
    case time = "patch:time"
    case error = "patch:error"
  }

  /// The launch answer's `patch`, as JavaScript passed it. `size` is checked before it becomes a whole number.
  struct Offer {
    var sha256: String
    var base: String
    var size: Double
  }

  static func log(_ line: String) {
    os_log("%{public}@", log: OSLog(subsystem: "dev.torq", category: "TorqPatch"), type: .default, line)
  }
}

/// Rebuilds a bundle from a patch and the base, handed out in pieces as a network body is. Memory is four 64 KB buffers
/// and the inflater: no size in the file sets an allocation. Sums are checked before they are used, because an index out
/// of range would end the app.
final class TorqPatchReader {
  private let patch: FileHandle
  private let base: FileHandle
  private let baseSize: Int64
  private let expired: () -> Bool
  private let maxSteps: Int64
  /// Bytes of the signed size that no step has claimed yet.
  private var left: Int64
  private var at: Int64 = 0
  private var add: Int64 = 0
  private var copy: Int64 = 0
  private var steps: Int64 = 0
  private let stream = UnsafeMutablePointer<compression_stream>.allocate(capacity: 1)
  private var streaming = false
  private let input = UnsafeMutablePointer<UInt8>.allocate(capacity: TorqPatch.chunk)
  private let plain = UnsafeMutablePointer<UInt8>.allocate(capacity: TorqPatch.chunk)
  private let output = UnsafeMutablePointer<UInt8>.allocate(capacity: TorqPatch.chunk)
  private let held = UnsafeMutablePointer<UInt8>.allocate(capacity: TorqPatch.chunk)
  private var from = 0
  private var have = 0
  private var ended = false
  private var inputDone = false

  /// Reads the header. `size` is the signed size of the target, never the one the patch names.
  init(patch: FileHandle, base: FileHandle, size: Int64, expired: @escaping () -> Bool) throws {
    self.patch = patch
    self.base = base
    self.expired = expired
    left = size
    maxSteps = size / 16 + 1024
    baseSize = lseek(base.fileDescriptor, 0, SEEK_END)
    guard baseSize >= 0 else { throw TorqPatch.Failure.base }
    var head = [UInt8](repeating: 0, count: 8)
    guard read(patch.fileDescriptor, &head, 8) == 8, Array(head[0..<4]) == Array("TQP1".utf8),
      Int64(Self.word(head, 4)) == size,
      compression_stream_init(stream, COMPRESSION_STREAM_DECODE, COMPRESSION_ZLIB) == COMPRESSION_STATUS_OK
    else { throw TorqPatch.Failure.format }
    streaming = true
    stream.pointee.src_ptr = UnsafePointer(input)
    stream.pointee.src_size = 0
  }

  deinit {
    if streaming { compression_stream_destroy(stream) }
    stream.deallocate()
    input.deallocate()
    plain.deallocate()
    output.deallocate()
    held.deallocate()
  }

  private static func word(_ bytes: [UInt8], _ i: Int) -> UInt32 {
    UInt32(bytes[i]) | UInt32(bytes[i + 1]) << 8 | UInt32(bytes[i + 2]) << 16 | UInt32(bytes[i + 3]) << 24
  }

  private func word(_ i: Int) -> UInt32 {
    UInt32(output[i]) | UInt32(output[i + 1]) << 8 | UInt32(output[i + 2]) << 16 | UInt32(output[i + 3]) << 24
  }

  /// The next inflated bytes into `plain`. A stream that ends or gives nothing more is refused, never waited for.
  private func inflate() throws {
    from = 0
    have = 0
    while have == 0 {
      if expired() { throw TorqPatch.Failure.time }
      if ended { throw TorqPatch.Failure.format }
      if stream.pointee.src_size == 0 && !inputDone {
        let count = read(patch.fileDescriptor, input, TorqPatch.chunk)
        if count < 0 { throw TorqPatch.Failure.storage }
        inputDone = count == 0
        stream.pointee.src_ptr = UnsafePointer(input)
        stream.pointee.src_size = count
      }
      let before = stream.pointee.src_size
      stream.pointee.dst_ptr = plain
      stream.pointee.dst_size = TorqPatch.chunk
      let flags = inputDone ? Int32(COMPRESSION_STREAM_FINALIZE.rawValue) : 0
      let status = compression_stream_process(stream, flags)
      if status == COMPRESSION_STATUS_ERROR { throw TorqPatch.Failure.format }
      ended = status == COMPRESSION_STATUS_END
      have = TorqPatch.chunk - stream.pointee.dst_size
      // No output, no input taken: more calls would give the same.
      if have == 0 && !ended && stream.pointee.src_size == before { throw TorqPatch.Failure.format }
    }
  }

  private func fill(_ out: UnsafeMutablePointer<UInt8>, _ count: Int) throws {
    var done = 0
    while done < count {
      if from == have { try inflate() }
      let n = min(count - done, have - from)
      memcpy(out + done, plain + from, n)
      from += n
      done += n
    }
  }

  private func readBase(_ count: Int) throws {
    var done = 0
    while done < count {
      let n = pread(base.fileDescriptor, held + done, count - done, off_t(at) + off_t(done))
      if n <= 0 { throw TorqPatch.Failure.base }
      done += n
    }
  }

  /// The next piece of the new bundle, or nil once `size` bytes were handed out. What follows is not read.
  func next() throws -> Data? {
    while true {
      if expired() { throw TorqPatch.Failure.time }
      if add > 0 {
        let n = Int(min(add, Int64(TorqPatch.chunk)))
        try fill(output, n)
        try readBase(n)
        for i in 0..<n { output[i] = output[i] &+ held[i] }
        at += Int64(n)
        add -= Int64(n)
        return Data(bytes: output, count: n)
      }
      if copy > 0 {
        let n = Int(min(copy, Int64(TorqPatch.chunk)))
        try fill(output, n)
        copy -= Int64(n)
        return Data(bytes: output, count: n)
      }
      if left == 0 { return nil }
      try fill(output, 12)
      steps += 1
      at += Int64(Int32(bitPattern: word(0)))
      add = Int64(word(4))
      copy = Int64(word(8))
      // Every step writes something, stays inside the signed size, and has its place inside the base.
      guard steps <= maxSteps, add + copy > 0, add + copy <= left, at >= 0, at + add <= baseSize else {
        throw TorqPatch.Failure.format
      }
      left -= add + copy
    }
  }
}

extension TorqAssets {
  /// Steps 2 to 7 of section 6. Returns the rebuilt bundle, a temporary file in `updates/` with the signed size and
  /// SHA-256, or nil: the caller then downloads the full bundle. The download lock and `fetching` stay held.
  static func rebuildFromPatch(
    store: TorqStore, parsed: ParsedManifest, offer: TorqPatch.Offer, limitMs: Int
  ) -> URL? {
    let env = store.env
    // Step 2: neither of these is a try, so neither gives a reason.
    guard isHex64(offer.sha256), isHex64(offer.base), offer.size >= 9, offer.size == offer.size.rounded(.down),
      parsed.size <= TorqPatch.maxBundleBytes
    else { return nil }
    let started = DispatchTime.now().uptimeNanoseconds
    let end = started + UInt64(max(0, limitMs)) * 1_000_000
    func now() -> UInt64 { DispatchTime.now().uptimeNanoseconds }
    func expired() -> Bool { now() >= end }
    func milliseconds(since: UInt64) -> UInt64 { (now() - since) / 1_000_000 }

    // Step 3.
    guard case .attempt(let current) = onStore(store, { store.beginPatch(parsed.id) }) else { return nil }

    var rebuilt: URL?
    var reason = TorqPatch.Failure.error
    var downloadMs: UInt64 = 0
    var baseMs: UInt64 = 0
    var decodeMs: UInt64 = 0
    var cpuNanos: UInt64 = 0
    var patchFile: URL?
    do {
      // Step 4, before any request.
      guard offer.size <= Double(parsed.size / 2) else { throw TorqPatch.Failure.format }
      let folder = store.updatesDirectory
      do { try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true) } catch {
        throw TorqPatch.Failure.storage
      }
      guard let file = current ?? env.embeddedBundle(), let base = try? FileHandle(forReadingFrom: file) else {
        throw TorqPatch.Failure.base
      }
      defer { try? base.close() }
      // Hashed now, from the handle the decoder reads: an earlier record would miss a damaged file.
      var mark = now()
      try checkBase(base, sha256: offer.base, expired: expired)
      baseMs = milliseconds(since: mark)

      // Step 5.
      guard let url = URL(string: "\(serverBase(env))/v1/bundles/\(offer.sha256)") else {
        throw TorqPatch.Failure.network
      }
      mark = now()
      let left = Int((end &- min(mark, end)) / 1_000_000)
      let fetched: TorqFetched
      do { fetched = try env.fetchRequest(TorqRequest(url: url, deadlineMs: left)) } catch {
        throw expired() || error as? TorqFetchError == .timeout ? TorqPatch.Failure.time : .network
      }
      defer { fetched.close() }
      guard fetched.status == 200 else { throw TorqPatch.Failure.server }
      let body = TorqFetched(
        status: 200,
        next: {
          if expired() { throw TorqFetchError.timeout }
          return try fetched.next()
        }, close: {})
      switch downloadToTemporary(
        body, size: Int64(offer.size), sha256: offer.sha256, folder: folder, disk: env.disk)
      {
      case .file(let downloaded): patchFile = downloaded
      case .failure(.hash): throw TorqPatch.Failure.transfer
      case .failure(.storage): throw TorqPatch.Failure.storage
      case .failure: throw expired() ? TorqPatch.Failure.time : .network
      }
      downloadMs = milliseconds(since: mark)

      // Step 6: the decoder is a source of bytes, so the signed size and SHA-256, the writes, the sync and the cleanup
      // are the ones a full download has.
      mark = now()
      let cpu = clock_gettime_nsec_np(CLOCK_THREAD_CPUTIME_ID)
      defer {
        decodeMs = milliseconds(since: mark)
        cpuNanos = clock_gettime_nsec_np(CLOCK_THREAD_CPUTIME_ID) - cpu
      }
      guard let patch = try? FileHandle(forReadingFrom: patchFile!) else { throw TorqPatch.Failure.storage }
      defer { try? patch.close() }
      let reader = try TorqPatchReader(patch: patch, base: base, size: Int64(parsed.size), expired: expired)
      var refused: Error?
      let decoded = TorqFetched(
        status: 200,
        next: {
          do { return try env.patchPiece(reader.next) } catch {
            refused = error
            throw error
          }
        }, close: {})
      switch downloadToTemporary(
        decoded, size: Int64(parsed.size), sha256: parsed.sha256, folder: folder, disk: env.disk)
      {
      case .file(let file): rebuilt = file
      case .failure(.hash): throw TorqPatch.Failure.hash
      case .failure(.storage): throw TorqPatch.Failure.storage
      case .failure: throw refused as? TorqPatch.Failure ?? .error
      }
    } catch {
      reason = error as? TorqPatch.Failure ?? .error
    }
    // Step 7.
    if let patchFile { try? FileManager.default.removeItem(at: patchFile) }
    let outcome = rebuilt == nil ? reason.rawValue : "patch"
    if rebuilt == nil { onStore(store) { store.notePatch(parsed.id, reason: outcome) } }
    // For measuring on a phone. No URL, id or anything about the user.
    env.log(
      "TorqPatch \(outcome) patch=\(Int(min(offer.size, 1e9))) bundle=\(parsed.size) download_ms=\(downloadMs) "
        + "base_ms=\(baseMs) decode_ms=\(decodeMs) decode_cpu_ms=\(cpuNanos / 1_000_000)")
    return rebuilt
  }

  private static func checkBase(_ base: FileHandle, sha256: String, expired: () -> Bool) throws {
    var buffer = [UInt8](repeating: 0, count: TorqPatch.chunk)
    var hasher = SHA256()
    while true {
      if expired() { throw TorqPatch.Failure.time }
      let count = read(base.fileDescriptor, &buffer, buffer.count)
      if count < 0 { throw TorqPatch.Failure.base }
      if count == 0 { break }
      buffer.withUnsafeBytes { hasher.update(bufferPointer: UnsafeRawBufferPointer(rebasing: $0[0..<count])) }
    }
    guard hasher.finalize().map({ String(format: "%02x", $0) }).joined() == sha256 else { throw TorqPatch.Failure.base }
  }
}
