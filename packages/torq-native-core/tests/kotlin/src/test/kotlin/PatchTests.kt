import com.margelo.nitro.torq.TorqAssets
import com.margelo.nitro.torq.TorqConfig
import com.margelo.nitro.torq.TorqDisk
import com.margelo.nitro.torq.TorqEnvironment
import com.margelo.nitro.torq.TorqFetched
import com.margelo.nitro.torq.TorqPatch
import com.margelo.nitro.torq.TorqPatchReader
import com.margelo.nitro.torq.TorqRequest
import com.margelo.nitro.torq.TorqStore
import com.margelo.nitro.torq.writeAtomicallyDefault
import com.sun.net.httpserver.HttpServer
import java.io.File
import java.io.IOException
import java.net.InetAddress
import java.net.InetSocketAddress
import java.nio.file.Files
import java.security.KeyPairGenerator
import java.security.MessageDigest
import java.security.Signature
import java.security.spec.ECGenParameterSpec
import java.util.Base64
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.zip.Deflater
import org.json.JSONArray
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

private fun sha(data: ByteArray): String =
  MessageDigest.getInstance("SHA-256").digest(data).joinToString("") { "%02x".format(it) }

/** Bytes that look random and are the same on every run (xorshift32). */
private fun noise(count: Int, seed: Int): ByteArray {
  var x = seed
  return ByteArray(count) {
    x = x xor (x shl 13)
    x = x xor (x ushr 17)
    x = x xor (x shl 5)
    x.toByte()
  }
}

private fun deflate(data: ByteArray): ByteArray {
  val deflater = Deflater(9, true)
  deflater.setInput(data)
  deflater.finish()
  val out = java.io.ByteArrayOutputStream()
  val buffer = ByteArray(4096)
  while (!deflater.finished()) out.write(buffer, 0, deflater.deflate(buffer))
  deflater.end()
  return out.toByteArray()
}

private fun word(value: Int) = ByteArray(4) { (value ushr (8 * it)).toByte() }

/** A patch of one step: the difference to the base as far as it goes, then the rest as it is. */
private fun makePatch(base: ByteArray, target: ByteArray): ByteArray {
  val add = minOf(base.size, target.size)
  val stream =
    word(0) + word(add) + word(target.size - add) + ByteArray(add) { (target[it] - base[it]).toByte() } +
      target.copyOfRange(add, target.size)
  return "TQP1".toByteArray() + word(target.size) + deflate(stream)
}

private val HERMES = intArrayOf(0xc6, 0x1f, 0xbc, 0x03, 0xc1, 0x03, 0x19, 0x1f, 96, 0, 0, 0).map { it.toByte() }.toByteArray()
private val EMBEDDED = HERMES + noise(200_000, 1)

/** The embedded bundle with a few bytes changed and some appended. */
private fun edited(base: ByteArray, seed: Int): ByteArray {
  val bytes = base.copyOf()
  for (i in (100 + seed) until bytes.size step 997) bytes[i] = (bytes[i] + seed).toByte()
  return bytes + noise(500, seed + 7)
}

private val signer = KeyPairGenerator.getInstance("EC").apply { initialize(ECGenParameterSpec("secp256r1")) }.generateKeyPair()

private class Release(val id: String, val bundle: ByteArray, val manifest: String, val signature: String)

private fun release(n: Int, bundle: ByteArray, size: Int = bundle.size, assets: ByteArray? = null): Release {
  val id = "00000000-0000-4000-8000-%012d".format(n)
  val fields =
    JSONObject()
      .put("v", 1).put("id", id).put("keyId", "k1").put("appId", "app").put("platform", "android")
      .put("channel", "production").put("frameworkId", "fw")
      .put("bundle", JSONObject().put("sha256", sha(bundle)).put("size", size))
      .put("requires", JSONObject().put("classes", JSONArray()).put("images", JSONArray()).put("fonts", JSONArray()))
  if (assets != null) fields.put("assets", JSONObject().put("sha256", sha(assets)).put("size", assets.size))
  val manifest = fields.toString()
  val signature =
    Signature.getInstance("SHA256withECDSAinP1363Format").run {
      initSign(signer.private)
      update(manifest.toByteArray())
      Base64.getUrlEncoder().withoutPadding().encodeToString(sign())
    }
  return Release(id, bundle, manifest, signature)
}

private fun once(data: ByteArray): TorqFetched {
  var sent = false
  return TorqFetched(200, {
    if (sent) null else {
      sent = true
      data
    }
  }, {})
}

/** The decoder over one patch: what it answered and what it gave. */
private fun decode(base: File, patch: File, size: Long, expired: () -> Boolean = { false }): Pair<String, ByteArray> {
  val out = java.io.ByteArrayOutputStream()
  try {
    patch.inputStream().use { input ->
      java.io.RandomAccessFile(base, "r").use { old ->
        val reader = TorqPatchReader(input, old, size, expired)
        try {
          while (true) {
            val piece = reader.next() ?: break
            out.write(piece)
            if (out.size() > size) return "too long" to out.toByteArray()
          }
        } finally {
          reader.close()
        }
      }
    }
  } catch (failure: TorqPatch.Failure) {
    return failure.reason to out.toByteArray()
  }
  return "" to out.toByteArray()
}

/** What the tests change of a device's environment. */
private class Edit {
  var embedded: (() -> java.io.InputStream?)? = null
  var fetch: ((TorqRequest, (TorqRequest) -> TorqFetched) -> TorqFetched)? = null
  var disk: TorqDisk = TorqDisk()
  var patchPiece: (next: () -> ByteArray?) -> ByteArray? = { next -> next() }
  var patchTimeMs: Int = TorqPatch.TIME_LIMIT_MS
  var writeState: (File, ByteArray) -> Unit = ::writeAtomicallyDefault
  var nowMs: () -> Long = { 1_796_292_000_000 }
}

class PatchTests {
  private val directory = Files.createTempDirectory("torq-patch-").toFile()
  private val objects = HashMap<String, ByteArray>()
  private val asked = mutableListOf<String>()
  private val logged = mutableListOf<String>()
  private var server: HttpServer? = null
  private val release = CountDownLatch(1)

  @After
  fun stop() {
    release.countDown()
    server?.stop(0)
    directory.deleteRecursively()
  }

  private fun file(name: String, data: ByteArray) = File(directory, name).apply { writeBytes(data) }

  private val embeddedFile by lazy { file("embedded.bundle", EMBEDDED) }

  private fun makeStore(edit: Edit = Edit()): TorqStore {
    val spki = Base64.getEncoder().encodeToString(signer.public.encoded)
    val serve = { request: TorqRequest ->
      val hash = request.url.substringAfterLast('/')
      asked.add(hash)
      objects[hash]?.let(::once) ?: TorqFetched(404, { null }, {})
    }
    val store =
      TorqStore(
        TorqEnvironment(
          directory = File(directory, "store"),
          config = TorqConfig("https://torq.test", "app", "production", "android", "1.0/1", listOf("k1:$spki")),
          binaryKey = "1.0/1",
          embeddedBytecodeVersion = { 96 },
          hasFont = { false },
          today = { "2026-12-28" },
          newUUID = { java.util.UUID.randomUUID().toString() },
          nowMs = edit.nowMs,
          writeState = edit.writeState,
          fetchObject = { once(objects.getValue(it.substringAfterLast('/'))) },
          fetchRequest = { request -> edit.fetch?.invoke(request, serve) ?: serve(request) },
          embeddedBundle = edit.embedded ?: { embeddedFile.inputStream() },
          log = { logged.add(it) },
          patchTimeMs = edit.patchTimeMs,
          disk = edit.disk,
          patchPiece = edit.patchPiece,
        ),
      )
    store.beginLaunch()
    return store
  }

  /** Serves the release's bundle and a patch to it from [base], and returns the offer. */
  private fun serve(release: Release, base: ByteArray, patch: ByteArray = makePatch(base, release.bundle)): TorqPatch.Offer {
    objects[sha(release.bundle)] = release.bundle
    objects[sha(patch)] = patch
    return TorqPatch.Offer(sha(patch), sha(base), patch.size.toDouble())
  }

  private fun TorqPatch.Offer.with(sha256: String = this.sha256, base: String = this.base, size: Double = this.size) =
    TorqPatch.Offer(sha256, base, size)

  private fun download(store: TorqStore, release: Release, offer: TorqPatch.Offer, deadlineMs: Int = 600_000) =
    TorqAssets.downloadUpdatePatched(
      store, release.manifest, release.signature, "https://torq.test/v1/bundles/${sha(release.bundle)}", "fw",
      deadlineMs, offer,
    )

  private fun state(store: TorqStore) = JSONObject(store.stateJson())

  private fun stored() = JSONObject(File(directory, "store/state.json").readText())

  private fun events(store: TorqStore): List<String> {
    val events = state(store).getJSONArray("events")
    return (0 until events.length()).map {
      val event = events.getJSONObject(it)
      "${event.getString("type")} ${event.optString("reason", "-")}"
    }
  }

  private fun temporaries() =
    File(directory, "store/updates").list().orEmpty().filter { it.startsWith(".tmp-") }

  private fun assertStaged(store: TorqStore, release: Release, reason: String?) {
    assertEquals(release.id, state(store).getJSONObject("pending").getString("id"))
    assertTrue(release.bundle.contentEquals(File(directory, "store/updates/${release.id}/main.hbc").readBytes()))
    assertEquals(listOf("downloaded ${reason ?: "-"}"), events(store))
    assertEquals(0, state(store).getJSONArray("failed").length())
    assertEquals(0, state(store).getJSONArray("rejected").length())
    assertFalse(stored().has("patch"))
    assertEquals(emptyList<String>(), temporaries())
    assertTrue(store.fetching.isEmpty())
  }

  private fun reset() {
    File(directory, "store").deleteRecursively()
    objects.clear()
    asked.clear()
  }

  // The decoder

  @Test
  fun everyVector() {
    val json = JSONObject(File(System.getProperty("torq.vectors"), "patches.json").readText())
    val bases = json.getJSONObject("bases")
    val cases = json.getJSONArray("cases")
    assertTrue(cases.length() >= 46)
    for (i in 0 until cases.length()) {
      val item = cases.getJSONObject(i)
      val entry = bases.getJSONObject(item.getString("base"))
      val once = Base64.getDecoder().decode(entry.getString("base64"))
      val base = java.io.ByteArrayOutputStream().apply { repeat(entry.optInt("repeat", 1)) { write(once) } }.toByteArray()
      val size = item.getInt("size")
      val (failure, out) =
        decode(file("base", base), file("patch", Base64.getDecoder().decode(item.getString("patch"))), size.toLong())
      val right = out.size == size && sha(out) == item.getString("sha256")
      val got = failure.ifEmpty { if (right) "patch" else "patch:hash" }
      assertEquals(item.getString("name"), item.getString("expect"), got)
    }
  }

  private val smallBase = noise(3000, 11)
  private val smallTarget =
    smallBase.copyOf().also { for (i in 40 until it.size step 97) it[i] = (it[i] + 3).toByte() } + noise(200, 12)
  private val smallPatch = makePatch(smallBase, smallTarget)

  /**
   * The inflater takes the last byte of the file while it still holds output. That happens when the stream ends a few
   * hundred bytes past a buffer and ends in an unchanged run, which the shared vectors have no case of.
   */
  @Test
  fun aStreamThatEndsJustPastABufferIsRead() {
    for (length in TorqPatch.CHUNK + 1..TorqPatch.CHUNK + 600) {
      // The stream is one step of 12 bytes and the difference, all zero but one byte.
      val base = ByteArray(length - 12) { (it * 7).toByte() }
      val target = base.copyOf().also { it[100] = (it[100] + 1).toByte() }
      val (failure, out) = decode(file("base", base), file("patch", makePatch(base, target)), target.size.toLong())
      assertEquals("$length bytes", "", failure)
      assertTrue("$length bytes", out.contentEquals(target))
    }
  }

  @Test
  fun theTimeLimitStopsTheDecoderBetweenPieces() {
    val base = ByteArray(3 * TorqPatch.CHUNK) { (it * 7).toByte() }
    var asked = 0
    var late = false
    val patch = file("patch", makePatch(base, base))
    val old = file("base", base)
    patch.inputStream().use { input ->
      java.io.RandomAccessFile(old, "r").use { held ->
        val reader = TorqPatchReader(input, held, base.size.toLong()) { asked++; late }
        try {
          assertEquals(TorqPatch.CHUNK, reader.next()?.size)
          assertTrue(asked > 0)
          late = true
          val failure = org.junit.Assert.assertThrows(TorqPatch.Failure::class.java) { reader.next() }
          assertEquals("patch:time", failure.reason)
        } finally {
          reader.close()
        }
      }
    }
  }

  @Test
  fun aLimitThatPassesWhileDecodingIsFollowedByTheFullBundle() {
    var pieces = 0
    fallsBack("patch:time") {
      patchTimeMs = 2000
      patchPiece = { next ->
        val piece = next()
        pieces++
        Thread.sleep(2100)
        piece
      }
    }
    assertEquals(1, pieces)
  }

  @Test
  fun theFullDownloadHasWhatIsLeftOfTheDeadline() {
    val limits = mutableListOf<Int>()
    fallsBack("patch:error") {
      fetch = { request, serve ->
        limits.add(request.deadlineMs)
        serve(request)
      }
      patchPiece = {
        Thread.sleep(200)
        throw IllegalStateException("after a while")
      }
    }
    // The patch request has the try's limit, the full one the call's 600 s less the try.
    assertEquals(2, limits.size)
    assertTrue("$limits", limits[1] in 500_000..599_800)
  }

  /** The patch worked and placing the release did not: the reason must not say it worked. */
  @Test
  fun aPatchedReleaseThatCannotBePlacedSaysStorage() {
    val store = makeStore()
    val next = release(1, edited(EMBEDDED, 1))
    val offer = serve(next, EMBEDDED)
    val target = File(directory, "store/updates/${next.id}/main.hbc")
    assertTrue(File(target, "in-the-way").mkdirs())
    assertEquals("write_failed", download(store, next, offer))
    assertEquals("patch:storage", stored().getJSONObject("patch").getString("reason"))
    target.deleteRecursively()
    asked.clear()
    assertEquals("", download(store, next, offer))
    assertEquals(listOf(sha(next.bundle)), asked)
    assertStaged(store, next, "patch:storage")
  }

  @Test
  fun aCutOffPatchIsRefused() {
    val base = file("base", smallBase)
    // Every cut short of the last byte the decoder needs.
    for (length in 0 until smallPatch.size - 8) {
      val (failure, _) = decode(base, file("patch", smallPatch.copyOf(length)), smallTarget.size.toLong())
      assertEquals("$length bytes", "patch:format", failure)
    }
  }

  @Test
  fun randomlyDamagedPatchesNeverGiveOtherBytesOrEndTheProcess() {
    val base = file("base", smallBase)
    val patch = File(directory, "patch")
    var x = 99L
    fun random(below: Int): Int {
      x = x xor (x shl 13 and 0xffffffffL)
      x = x xor (x ushr 17)
      x = x xor (x shl 5 and 0xffffffffL)
      return (x % below).toInt()
    }
    var right = 0
    repeat(100_000) {
      var damaged = smallPatch.copyOf()
      repeat(random(4) + 1) {
        val at = random(damaged.size)
        damaged[at] = (damaged[at].toInt() xor (1 + random(255))).toByte()
      }
      if (random(8) == 0) damaged = damaged.copyOf(damaged.size - random(damaged.size))
      patch.writeBytes(damaged)
      val (failure, out) = decode(base, patch, smallTarget.size.toLong())
      assertTrue(out.size <= smallTarget.size)
      if (failure.isEmpty()) {
        assertEquals(smallTarget.size, out.size)
        if (out.contentEquals(smallTarget)) right++
      } else {
        assertTrue(failure, failure.startsWith("patch:"))
      }
    }
    assertTrue(right < 100_000)
  }

  // The attempt

  @Test
  fun aFirstUpdateIsPatchedFromTheEmbeddedBundle() {
    val store = makeStore()
    val next = release(1, edited(EMBEDDED, 1))
    val offer = serve(next, EMBEDDED)
    assertEquals("", download(store, next, offer))
    assertEquals(listOf(offer.sha256), asked)
    assertStaged(store, next, "patch")
    assertEquals(1, logged.size)
    assertTrue(logged[0], logged[0].startsWith("TorqPatch patch patch=${offer.size.toLong()} bundle=${next.bundle.size} "))
    assertFalse(logged[0].contains("http") || logged[0].contains(next.id))
  }

  @Test
  fun anUpdateIsPatchedFromTheRunningRelease() {
    var store = makeStore()
    val first = release(1, edited(EMBEDDED, 1))
    assertEquals("", download(store, first, serve(first, EMBEDDED)))
    store = makeStore()
    store.markHealthy(first.id, "fw")
    val queued = state(store).getJSONArray("events")
    store.dropEvents(JSONArray((0 until queued.length()).map { queued.getJSONObject(it).getString("id") }).toString())
    asked.clear()
    val second = release(2, edited(first.bundle, 2))
    val offer = serve(second, first.bundle)
    assertEquals("", download(store, second, offer))
    assertEquals(listOf(offer.sha256), asked)
    assertStaged(store, second, "patch")
  }

  /** One failure of the try: the full bundle follows in the same call and the release is not held to blame. */
  private fun fallsBack(
    reason: String, patch: ((Release) -> ByteArray)? = null, offer: (TorqPatch.Offer) -> TorqPatch.Offer = { it },
    asksForPatch: Boolean = true, edit: Edit.() -> Unit = {},
  ) {
    reset()
    val store = makeStore(Edit().apply(edit))
    val next = release(1, edited(EMBEDDED, 1))
    val changed = offer(serve(next, EMBEDDED, patch?.invoke(next) ?: makePatch(EMBEDDED, next.bundle)))
    assertEquals(reason, "", download(store, next, changed))
    assertEquals(reason, (if (asksForPatch) listOf(changed.sha256) else emptyList()) + sha(next.bundle), asked)
    assertStaged(store, next, reason)
  }

  @Test
  fun everyFailureIsFollowedByTheFullBundle() {
    val zeros = "0".repeat(64)
    fallsBack("patch:base", offer = { it.with(base = zeros) }, asksForPatch = false)
    fallsBack("patch:base", asksForPatch = false) { embedded = { null } }
    fallsBack("patch:base", asksForPatch = false) { embedded = { throw IOException("no asset") } }
    fallsBack("patch:server", offer = { it.with(sha256 = zeros) })
    fallsBack("patch:transfer", offer = { it.with(size = it.size + 1) })
    fallsBack("patch:format", patch = { "TQP2 is not this format".toByteArray() })
    fallsBack("patch:format", offer = { it.with(size = edited(EMBEDDED, 1).size / 2 + 1.0) }, asksForPatch = false)
    fallsBack("patch:format", offer = { it.with(size = 1e30) }, asksForPatch = false)
    fallsBack("patch:hash", patch = { makePatch(EMBEDDED, noise(20, 5) + it.bundle.copyOfRange(20, it.bundle.size)) })
    fallsBack("patch:error") { patchPiece = { throw IllegalStateException("inside the decoder") } }
    fallsBack("patch:error") { patchPiece = { throw OutOfMemoryError("inside the decoder") } }
    fallsBack("patch:error") { patchPiece = { throw StackOverflowError() } }
    fallsBack("patch:error", asksForPatch = false) { embedded = { throw OutOfMemoryError("opening the base") } }
  }

  @Test
  fun aFailingNetworkIsFollowedByTheFullBundle() {
    for (kind in listOf("connect", "body", "memory")) {
      var failed = false
      fallsBack(if (kind == "memory") "patch:error" else "patch:network") {
        fetch = { request, serve ->
          val fetched = serve(request)
          if (failed) fetched else {
            failed = true
            when (kind) {
              "connect" -> throw IOException("refused")
              "body" -> TorqFetched(200, { throw IOException("cut") }, {})
              else -> TorqFetched(200, { throw OutOfMemoryError() }, {})
            }
          }
        }
      }
    }
  }

  /** A full disk, a short write and a failing sync. */
  @Test
  fun aDiskThatFailsIsFollowedByTheFullBundle() {
    for (kind in listOf("full", "short", "sync", "rebuild")) {
      var writes = 0
      var syncs = 0
      fallsBack("patch:storage") {
        disk =
          TorqDisk(
            write = { out, piece ->
              writes++
              if ((kind == "full" && writes == 1) || (kind == "rebuild" && writes == 2)) throw IOException("No space left")
              if (kind == "short" && writes == 1) {
                out.write(piece, 0, piece.size / 2)
                throw IOException("No space left")
              }
              out.write(piece)
            },
            sync = { out ->
              syncs++
              if (kind == "sync" && syncs == 2) throw java.io.SyncFailedException("sync")
              out.fd.sync()
            },
          )
      }
    }
  }

  @Test
  fun eachFailureIsNotTriedAgain() {
    val cases =
      listOf<Pair<String, Edit.() -> Unit>>(
        "patch:error" to { patchPiece = { throw OutOfMemoryError() } },
        "patch:base" to { embedded = { null } },
        "patch:time" to { patchTimeMs = 0 },
      )
    for ((reason, edit) in cases) {
      reset()
      val next = release(1, edited(EMBEDDED, 1))
      val offer = serve(next, EMBEDDED)
      objects.remove(sha(next.bundle))
      var store = makeStore(Edit().apply(edit))
      assertEquals(reason, "missing", download(store, next, offer))
      assertEquals(reason, stored().getJSONObject("patch").getString("reason"))
      objects[sha(next.bundle)] = next.bundle
      store = makeStore()
      asked.clear()
      assertEquals(reason, "", download(store, next, offer))
      assertEquals(reason, listOf(sha(next.bundle)), asked)
      assertStaged(store, next, reason)
    }
  }

  @Test
  fun aProcessThatDiedInTheTryTakesTheFullBundleNext() {
    val next = release(1, edited(EMBEDDED, 1))
    val offer = serve(next, EMBEDDED)
    // A decoder that never comes back: the note is what a dead process leaves, with its temporary files.
    val inside = CountDownLatch(1)
    val dying = makeStore(Edit().apply { patchPiece = { inside.countDown(); release.await(); null } })
    Thread { download(dying, next, offer) }.apply { isDaemon = true }.start()
    assertTrue(inside.await(5, TimeUnit.SECONDS))
    assertEquals("patch:died", stored().getJSONObject("patch").getString("reason"))
    assertTrue(temporaries().isNotEmpty())
    // The next process. The download lock is the dead one's, so the store is asked directly.
    val store = makeStore()
    assertEquals(emptyList<String>(), temporaries())
    assertEquals(0, state(store).getJSONArray("failed").length())
    assertEquals(0, state(store).getJSONArray("rejected").length())
    assertEquals("patch:died", stored().getJSONObject("patch").getString("reason"))
    assertEquals(TorqStore.PatchStart.Skip, store.beginPatch(next.id))
  }

  @Test
  fun noTryAndNoReasonWhenTheTryIsNotWanted() {
    // Another release is staged.
    var store = makeStore()
    val first = release(1, edited(EMBEDDED, 1))
    assertEquals("", download(store, first, serve(first, EMBEDDED)))
    val second = release(2, edited(EMBEDDED, 2))
    var offer = serve(second, EMBEDDED)
    asked.clear()
    assertEquals("", download(store, second, offer))
    assertEquals(listOf(sha(second.bundle)), asked)
    assertEquals("downloaded -", events(store).last())

    // The running release is not confirmed yet.
    store = makeStore()
    val third = release(3, edited(second.bundle, 3))
    offer = serve(third, second.bundle)
    asked.clear()
    assertEquals("", download(store, third, offer))
    assertEquals(listOf(sha(third.bundle)), asked)

    // A bundle over the limit. Its signed size is all that is looked at before the try.
    reset()
    store = makeStore()
    val big = release(4, edited(EMBEDDED, 4), size = TorqPatch.MAX_BUNDLE_BYTES + 1)
    offer = serve(big, EMBEDDED)
    assertEquals("hash", download(store, big, offer))
    assertEquals(listOf(sha(big.bundle)), asked)
    assertFalse(stored().has("patch"))

    // An offer that is not well formed.
    val next = release(5, edited(EMBEDDED, 5))
    val good = serve(next, EMBEDDED)
    for (bad in listOf(good.with(base = "nothing"), good.with(size = 8.0), good.with(size = 20.5), good.with(size = Double.NaN))) {
      reset()
      store = makeStore()
      serve(next, EMBEDDED)
      assertEquals("", download(store, next, bad))
      assertEquals(listOf(sha(next.bundle)), asked)
      assertStaged(store, next, null)
    }
    assertEquals(emptyList<String>(), logged.filter { " patch:" in it })
  }

  @Test
  fun aTryThatCannotBeSavedIsNotMade() {
    var broken = false
    val store =
      makeStore(
        Edit().apply {
          writeState = { file, bytes ->
            if (broken) {
              broken = false
              throw IOException("No space left")
            }
            writeAtomicallyDefault(file, bytes)
          }
        },
      )
    val next = release(1, edited(EMBEDDED, 1))
    val offer = serve(next, EMBEDDED)
    broken = true
    assertEquals("", download(store, next, offer))
    assertEquals(listOf(sha(next.bundle)), asked)
    assertStaged(store, next, "patch:storage")
  }

  /**
   * The base is read through the handle it was hashed from: a file put in its place changes nothing, and bytes changed
   * inside it give the wrong output, which the signed hash catches.
   */
  @Test
  fun aBaseReplacedBetweenHashAndRead() {
    for (inPlace in listOf(false, true)) {
      reset()
      var store = makeStore()
      val first = release(1, edited(EMBEDDED, 1))
      assertEquals("", download(store, first, serve(first, EMBEDDED)))
      store = makeStore()
      store.markHealthy(first.id, "fw")
      val queued = state(store).getJSONArray("events")
      store.dropEvents(JSONArray((0 until queued.length()).map { queued.getJSONObject(it).getString("id") }).toString())
      val base = File(directory, "store/updates/${first.id}/main.hbc")
      var done = false
      store =
        makeStore(
          Edit().apply {
            patchPiece = { next ->
              if (!done) {
                done = true
                if (inPlace) base.writeBytes(noise(first.bundle.size, 77))
                else check(file("other", noise(first.bundle.size, 77)).renameTo(base))
              }
              next()
            }
          },
        )
      val second = release(2, edited(first.bundle, 2))
      val offer = serve(second, first.bundle)
      asked.clear()
      assertEquals("", download(store, second, offer))
      assertEquals(if (inPlace) listOf(offer.sha256, sha(second.bundle)) else listOf(offer.sha256), asked)
      assertStaged(store, second, if (inPlace) "patch:hash" else "patch")
    }
  }

  /**
   * A server that sends a little and then nothing, or drips. The read and the timer both may be blocked past the limit,
   * so this is what shows the try does not wait for them.
   */
  @Test
  fun aStalledServerIsLeftAtTheLimit() {
    val started = HttpServer.create(InetSocketAddress(InetAddress.getLoopbackAddress(), 0), 0)
    started.createContext("/") { exchange ->
      try {
        exchange.sendResponseHeaders(200, 1000)
        val drip = exchange.requestURI.path == "/drip"
        repeat(if (drip) 100 else 1) {
          exchange.responseBody.write("TQP1".toByteArray())
          exchange.responseBody.flush()
          if (drip) Thread.sleep(200)
        }
        release.await(30, TimeUnit.SECONDS)
      } catch (_: Exception) {
      } finally {
        exchange.close()
      }
    }
    started.executor = Executors.newCachedThreadPool { Thread(it).apply { isDaemon = true } }
    started.start()
    server = started
    for ((path, limit) in listOf("stall" to 600, "stall" to 1500, "drip" to 1500)) {
      reset()
      val next = release(1, edited(EMBEDDED, 1))
      val offer = serve(next, EMBEDDED).with(size = 1000.0)
      val store =
        makeStore(
          Edit().apply {
            patchTimeMs = limit
            fetch = { request, memory ->
              if (!request.url.endsWith(offer.sha256)) memory(request)
              else TorqAssets.httpRequest(TorqRequest("http://127.0.0.1:${started.address.port}/$path", deadlineMs = request.deadlineMs))
            }
          },
        )
      val began = System.nanoTime()
      assertEquals("", download(store, next, offer))
      val ms = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - began)
      assertTrue("$path $limit took $ms ms", ms >= limit - 50 && ms < limit + 1500)
      // A thread the try left behind deletes its file when its read ends, at most its read timeout later.
      for (wait in 0 until 100) if (temporaries().isEmpty()) break else Thread.sleep(50)
      assertStaged(store, next, "patch:time")
    }
    assertEquals(15_000, TorqPatch.TIME_LIMIT_MS)
  }

  @Test
  fun theAssetsFetchedForTheReleaseSurviveAFallback() {
    val image = noise(100, 3)
    val list =
      """{"v":1,"files":[{"key":"images/a.png","sha256":"${sha(image)}","size":100,"from":"update"}]}""".toByteArray()
    objects[sha(image)] = image
    objects[sha(list)] = list
    val next = release(1, edited(EMBEDDED, 1), assets = list)
    var later = false
    var cleaning: TorqStore? = null
    val store =
      makeStore(
        Edit().apply {
          nowMs = { if (later) 1_796_292_000_000 + 10 * 86_400_000L else 1_796_292_000_000 }
          // A cleanup while the full bundle downloads, two days after the files were fetched.
          fetch = { request, serve ->
            if (request.url.endsWith(sha(next.bundle))) cleaning?.markHealthy(null, "fw")
            serve(request)
          }
        },
      )
    assertEquals("", TorqAssets.fetch(store, next.manifest, next.signature, "fw"))
    val offer = serve(next, EMBEDDED).with(base = "0".repeat(64))
    later = true
    cleaning = store
    assertEquals("", download(store, next, offer))
    assertEquals(next.id, state(store).getJSONObject("pending").getString("id"))
    assertTrue(File(directory, "store/assets/${sha(image)}.png").isFile)
  }

  // state.json

  @Test
  fun aPatchFieldOfAnyShapeNeverStopsALaunch() {
    var writes = 0
    val store = makeStore()
    val first = release(1, edited(EMBEDDED, 1))
    assertEquals("", download(store, first, serve(first, EMBEDDED)))
    val good = stored()
    val counting = Edit().apply { writeState = { file, bytes -> writes++; writeAtomicallyDefault(file, bytes) } }
    val values =
      listOf<Any>(
        7, "text", JSONArray(listOf(1, 2)), JSONObject().put("id", 5), JSONObject().put("id", "x"),
        JSONObject().put("id", "x").put("reason", 9).put("more", true), JSONObject.NULL,
      )
    for (value in values) {
      File(directory, "store/state.json").writeText(JSONObject(good.toString()).put("patch", value).toString())
      writes = 0
      val loaded = makeStore(counting)
      assertEquals("$value", first.id, loaded.loaded)
      // One write, the launch's own, as without the field.
      assertEquals(1, writes)
      assertEquals(good.getString("installId"), state(loaded).getString("installId"))
    }
    // A reason from a newer SDK still counts as a try.
    File(directory, "store/state.json").writeText(
      JSONObject(good.toString()).put("patch", JSONObject().put("id", "x").put("reason", "patch:something-new")).toString(),
    )
    makeStore()
    assertEquals("patch:something-new", stored().getJSONObject("patch").getString("reason"))
  }
}
