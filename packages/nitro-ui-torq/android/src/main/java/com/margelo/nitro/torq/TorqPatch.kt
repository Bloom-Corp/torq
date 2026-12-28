// Generated from packages/torq-native-core/android/TorqPatch.kt. Edit it there.
package com.margelo.nitro.torq

import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.io.IOException
import java.io.InputStream
import java.io.RandomAccessFile
import java.security.MessageDigest
import java.util.UUID
import java.util.concurrent.ExecutionException
import java.util.concurrent.FutureTask
import java.util.concurrent.TimeUnit
import java.util.concurrent.TimeoutException
import java.util.concurrent.atomic.AtomicBoolean
import java.util.zip.DataFormatException
import java.util.zip.Inflater

// Patch updates on the device (docs/designs/patch-updates.md): the TQP1 decoder (sections 1 and 7) and the attempt
// that uses it (section 6). A patch is only a cheaper way to the signed bytes, so nothing here trusts it and no failure
// here says anything about the release: the caller downloads the full bundle. Only `java.*`, so the JVM can test it.

object TorqPatch {
  /**
   * A bundle over this gets no patch. A measurement on a phone sets it before release. The same as the CLI's
   * `PATCH_MAX_BUNDLE`.
   */
  const val MAX_BUNDLE_BYTES = 16 * 1024 * 1024

  /** The attempt's time, network and decoding together. The full download that follows keeps its own limit. */
  const val TIME_LIMIT_MS = 15_000

  internal const val CHUNK = 64 * 1024

  /** Why a try ended, as the `downloaded` event says it. */
  internal class Failure(val reason: String) : Exception(reason)

  /** The launch answer's `patch`, as JavaScript passed it. [size] is checked before it becomes a whole number. */
  class Offer(val sha256: String, val base: String, val size: Double)
}

/**
 * Rebuilds a bundle from a patch and the base, handed out in pieces as a network body is. Memory is four 64 KB buffers
 * and the inflater: no size in the file sets an allocation. [close] ends the inflater and must always be called.
 */
internal class TorqPatchReader(
  private val patch: InputStream,
  private val base: RandomAccessFile,
  /** The signed size of the target, never the one the patch names. */
  size: Long,
  private val expired: () -> Boolean,
) {
  private val baseSize = base.length()
  private val maxSteps = size / 16 + 1024

  /** Bytes of the signed size that no step has claimed yet. */
  private var left = size
  private var at = 0L
  private var add = 0L
  private var copy = 0L
  private var steps = 0L
  private val input = ByteArray(TorqPatch.CHUNK)
  private val plain = ByteArray(TorqPatch.CHUNK)
  private val output = ByteArray(TorqPatch.CHUNK)
  private val held = ByteArray(TorqPatch.CHUNK)
  private var from = 0
  private var have = 0
  private val inflater: Inflater

  init {
    var got = 0
    while (got < 8) {
      val count = readPatch(output, got, 8 - got)
      if (count < 0) throw TorqPatch.Failure("patch:format")
      got += count
    }
    if (String(output, 0, 4, Charsets.ISO_8859_1) != "TQP1" || word(4) != size) throw TorqPatch.Failure("patch:format")
    inflater = Inflater(true)
  }

  fun close() = inflater.end()

  private fun readPatch(into: ByteArray, offset: Int, count: Int): Int =
    try { patch.read(into, offset, count) } catch (_: IOException) { throw TorqPatch.Failure("patch:storage") }

  private fun word(i: Int): Long =
    (output[i].toLong() and 255) or ((output[i + 1].toLong() and 255) shl 8) or
      ((output[i + 2].toLong() and 255) shl 16) or ((output[i + 3].toLong() and 255) shl 24)

  /**
   * The next inflated bytes into `plain`. A stream that ends or gives nothing more is refused, never waited for. The
   * inflater is asked before the file: it can want input while it still holds output.
   */
  private fun inflate() {
    from = 0
    have = 0
    while (have == 0) {
      if (expired()) throw TorqPatch.Failure("patch:time")
      val before = inflater.remaining
      have = try { inflater.inflate(plain) } catch (_: DataFormatException) { throw TorqPatch.Failure("patch:format") }
      if (have > 0) return
      if (inflater.finished() || inflater.needsDictionary()) throw TorqPatch.Failure("patch:format")
      if (inflater.needsInput()) {
        val count = readPatch(input, 0, input.size)
        if (count <= 0) throw TorqPatch.Failure("patch:format")
        inflater.setInput(input, 0, count)
      } else if (inflater.remaining == before) {
        // No output, no input taken: more calls would give the same.
        throw TorqPatch.Failure("patch:format")
      }
    }
  }

  private fun fill(count: Int) {
    var done = 0
    while (done < count) {
      if (from == have) inflate()
      val n = minOf(count - done, have - from)
      System.arraycopy(plain, from, output, done, n)
      from += n
      done += n
    }
  }

  private fun readBase(count: Int) {
    try {
      base.seek(at)
      base.readFully(held, 0, count)
    } catch (_: IOException) {
      throw TorqPatch.Failure("patch:base")
    }
  }

  // A full buffer is handed out as it is: the reader has written and hashed it before it asks again.
  private fun piece(count: Int): ByteArray = if (count == output.size) output else output.copyOf(count)

  /** The next piece of the new bundle, or null once `size` bytes were handed out. What follows is not read. */
  fun next(): ByteArray? {
    while (true) {
      if (expired()) throw TorqPatch.Failure("patch:time")
      if (add > 0) {
        val n = minOf(add, TorqPatch.CHUNK.toLong()).toInt()
        fill(n)
        readBase(n)
        for (i in 0 until n) output[i] = (output[i] + held[i]).toByte()
        at += n
        add -= n
        return piece(n)
      }
      if (copy > 0) {
        val n = minOf(copy, TorqPatch.CHUNK.toLong()).toInt()
        fill(n)
        copy -= n
        return piece(n)
      }
      if (left == 0L) return null
      fill(12)
      steps += 1
      at += word(0).toInt()
      add = word(4)
      copy = word(8)
      // Every step writes something, stays inside the signed size, and has its place inside the base.
      if (steps > maxSteps || add + copy == 0L || add + copy > left || at < 0 || at + add > baseSize) {
        throw TorqPatch.Failure("patch:format")
      }
      left -= add + copy
    }
  }
}

/**
 * Steps 2 to 7 of section 6. Returns the rebuilt bundle, a temporary file in `updates/` with the signed size and
 * SHA-256, or null: the caller then downloads the full bundle. The download lock and `fetching` stay held. Everything
 * the try can throw, an `OutOfMemoryError` too, ends it here: JavaScript would read an exception as a failed check.
 */
internal fun TorqAssets.rebuildFromPatch(
  store: TorqStore, parsed: ParsedManifest, offer: TorqPatch.Offer, limitMs: Int,
): File? {
  val env = store.env
  var tried = false
  var rebuilt: File? = null
  var reason = "patch:error"
  var downloadMs = 0L
  var baseMs = 0L
  var decodeMs = 0L
  var cpuNanos = 0L
  val temporaries = mutableListOf<File>()
  val started = System.nanoTime()
  val end = started + TimeUnit.MILLISECONDS.toNanos(limitMs.toLong().coerceAtLeast(0))
  val expired = { System.nanoTime() - end >= 0 }
  fun milliseconds(since: Long) = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - since)
  try {
    // Step 2: neither of these is a try, so neither gives a reason.
    if (!isHex64(offer.sha256) || !isHex64(offer.base) || !(offer.size >= 9) || offer.size != Math.floor(offer.size) ||
      parsed.size > TorqPatch.MAX_BUNDLE_BYTES
    ) return null
    // Step 3.
    val held =
      when (val start = onStore(store) { store.beginPatch(parsed.id) }) {
        TorqStore.PatchStart.Skip -> return null
        is TorqStore.PatchStart.Attempt -> start.current
      }
    tried = true
    // Step 4, before any request.
    if (offer.size > parsed.size / 2) throw TorqPatch.Failure("patch:format")
    val size = offer.size.toLong()
    val folder = store.updatesDirectory
    if (!folder.isDirectory && !folder.mkdirs() && !folder.isDirectory) throw TorqPatch.Failure("patch:storage")
    var mark = System.nanoTime()
    openBase(env, held, folder, offer.base, expired, temporaries).use { base ->
      baseMs = milliseconds(mark)

      // Step 5.
      mark = System.nanoTime()
      val url = "${env.config.server.trimEnd('/')}/v1/bundles/${offer.sha256}"
      val left = TimeUnit.NANOSECONDS.toMillis(end - mark).toInt().coerceAtLeast(0)
      val patch = downloadPatch(env, url, offer.sha256, size, folder, left, expired)
      temporaries.add(patch)
      downloadMs = milliseconds(mark)

      // Step 6: the decoder is a source of bytes, so the signed size and SHA-256, the writes, the sync and the cleanup
      // are the ones a full download has.
      mark = System.nanoTime()
      val cpu = env.threadCpuNanos()
      try {
        val input = try { FileInputStream(patch) } catch (_: IOException) { throw TorqPatch.Failure("patch:storage") }
        input.use {
          val reader = TorqPatchReader(input, base, parsed.size.toLong(), expired)
          try {
            var refused: Throwable? = null
            val source =
              TorqFetched(200, {
                try { env.patchPiece(reader::next) } catch (error: Throwable) {
                  refused = error
                  throw error
                }
              }, {})
            when (val result = downloadToTemporary(source, parsed.size.toLong(), parsed.sha256, folder, env.disk)) {
              is TorqAssets.Temporary.Stored -> rebuilt = result.file
              is TorqAssets.Temporary.Failure ->
                throw when (result.reason) {
                  TorqAssets.Downloaded.HASH -> TorqPatch.Failure("patch:hash")
                  TorqAssets.Downloaded.STORAGE -> TorqPatch.Failure("patch:storage")
                  else -> refused ?: TorqPatch.Failure("patch:error")
                }
            }
          } finally {
            reader.close()
          }
        }
      } finally {
        decodeMs = milliseconds(mark)
        cpuNanos = env.threadCpuNanos() - cpu
      }
    }
  } catch (failure: TorqPatch.Failure) {
    reason = failure.reason
  } catch (_: Throwable) {
    reason = "patch:error"
  }
  // Step 7.
  temporaries.forEach { it.delete() }
  val outcome = if (rebuilt == null) reason else "patch"
  // Nothing from here may reach JavaScript either.
  try {
    if (rebuilt == null) onStore(store) { store.notePatch(parsed.id, outcome) }
    // For measuring on a phone. No URL, id or anything about the user.
    if (tried) {
      env.log(
        "TorqPatch $outcome patch=${offer.size.toLong()} bundle=${parsed.size} download_ms=$downloadMs " +
          "base_ms=$baseMs decode_ms=$decodeMs decode_cpu_ms=${TimeUnit.NANOSECONDS.toMillis(cpuNanos)}",
      )
    }
  } catch (_: Throwable) {}
  return rebuilt
}

/**
 * The base, open and hashed now, from the file the decoder reads: an earlier record would miss a damaged file. The
 * current release's file when one is held, else the store build's bundle, which is inside the APK and so is copied out
 * while it is hashed. The copy is added to [temporaries].
 */
private fun openBase(
  env: TorqEnvironment, held: File?, folder: File, sha256: String, expired: () -> Boolean,
  temporaries: MutableList<File>,
): RandomAccessFile {
  val buffer = ByteArray(TorqPatch.CHUNK)
  val digest = MessageDigest.getInstance("SHA-256")
  fun hash(read: () -> Int, write: (Int) -> Unit) {
    while (true) {
      if (expired()) throw TorqPatch.Failure("patch:time")
      val count = try { read() } catch (_: IOException) { throw TorqPatch.Failure("patch:base") }
      if (count < 0) return
      digest.update(buffer, 0, count)
      write(count)
    }
  }
  val file: File
  if (held != null) {
    file = held
  } else {
    val embedded =
      try { env.embeddedBundle() } catch (_: IOException) { null } ?: throw TorqPatch.Failure("patch:base")
    file = File(folder, ".tmp-${UUID.randomUUID()}")
    temporaries.add(file)
    embedded.use { input ->
      try {
        FileOutputStream(file).use { out -> hash({ input.read(buffer) }) { out.write(buffer, 0, it) } }
      } catch (_: IOException) {
        throw TorqPatch.Failure("patch:storage")
      }
    }
  }
  val base = try { RandomAccessFile(file, "r") } catch (_: IOException) { throw TorqPatch.Failure("patch:base") }
  var good = false
  try {
    if (held != null) hash({ base.read(buffer) }) {}
    if (digest.digest().joinToString("") { "%02x".format(it) } != sha256) throw TorqPatch.Failure("patch:base")
    good = true
    return base
  } finally {
    if (!good) base.close()
  }
}

/**
 * The patch, downloaded with its own size and SHA-256. A blocked read can outlast the request's deadline (on a JVM,
 * `disconnect()` waits for it), so the network runs on its own thread and the try stops waiting at the limit. A thread
 * left behind ends at its read timeout and deletes what it wrote.
 */
private fun TorqAssets.downloadPatch(
  env: TorqEnvironment, url: String, sha256: String, size: Long, folder: File, limitMs: Int, expired: () -> Boolean,
): File {
  // Whoever sets this first owns the file: the try that took it, or the try that gave up.
  val owned = AtomicBoolean(false)
  val task =
    FutureTask {
      fun network(): Nothing = throw TorqPatch.Failure(if (expired()) "patch:time" else "patch:network")
      val fetched =
        try { env.fetchRequest(TorqRequest(url, deadlineMs = limitMs)) } catch (_: TorqTimeoutException) {
          throw TorqPatch.Failure("patch:time")
        } catch (_: Exception) {
          network()
        }
      try {
        if (fetched.status != 200) throw TorqPatch.Failure("patch:server")
        val body =
          TorqFetched(200, {
            if (expired()) throw TorqTimeoutException()
            fetched.next()
          }, {})
        val file =
          when (val result = downloadToTemporary(body, size, sha256, folder, env.disk)) {
            is TorqAssets.Temporary.Stored -> result.file
            is TorqAssets.Temporary.Failure ->
              when (result.reason) {
                TorqAssets.Downloaded.HASH -> throw TorqPatch.Failure("patch:transfer")
                TorqAssets.Downloaded.STORAGE -> throw TorqPatch.Failure("patch:storage")
                else -> network()
              }
          }
        if (!owned.compareAndSet(false, true)) file.delete()
        file
      } finally {
        fetched.close()
      }
    }
  Thread(task, "torq-patch").apply { isDaemon = true }.start()
  var taken = false
  try {
    val file =
      try {
        task.get(limitMs.toLong(), TimeUnit.MILLISECONDS)
      } catch (_: TimeoutException) {
        if (owned.compareAndSet(false, true)) throw TorqPatch.Failure("patch:time")
        task.get()
      }
    taken = true
    return file
  } catch (error: ExecutionException) {
    throw error.cause ?: error
  } finally {
    if (!taken) owned.compareAndSet(false, true)
  }
}
