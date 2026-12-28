import com.margelo.nitro.torq.TorqAssets
import com.margelo.nitro.torq.TorqConfig
import com.margelo.nitro.torq.TorqEnvironment
import com.margelo.nitro.torq.TorqRequest
import com.margelo.nitro.torq.TorqStore
import com.sun.net.httpserver.HttpExchange
import com.sun.net.httpserver.HttpServer
import java.io.File
import java.net.InetAddress
import java.net.InetSocketAddress
import java.nio.file.Files
import java.util.Base64
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * `downloadUpdate` over a real connection: what a slow, silent or cut one answers, and how long it holds the download
 * lock. The release is the first case of `download.json`; only the server differs. The idle limit is shortened so the
 * tests are quick.
 */
class DownloadTests {
  private val vectors = JSONObject(File(System.getProperty("torq.vectors"), "download.json").readText())
  private val case = vectors.getJSONArray("cases").getJSONObject(0)
  private val step = case.getJSONArray("steps").getJSONObject(0)
  private val bundle =
    Base64.getDecoder().decode(case.getJSONObject("server").getJSONObject("GET " + step.getString("path")).getString("bodyBase64"))

  private val release = CountDownLatch(1)
  private val requests = AtomicInteger()
  private var server: HttpServer? = null
  private val directory = Files.createTempDirectory("torq-").toFile()

  @After
  fun stop() {
    release.countDown()
    server?.stop(0)
    directory.deleteRecursively()
  }

  private fun serve(handler: (HttpExchange) -> Unit): String {
    val started = HttpServer.create(InetSocketAddress(InetAddress.getLoopbackAddress(), 0), 0)
    started.createContext("/") { exchange ->
      requests.incrementAndGet()
      try {
        handler(exchange)
      } catch (_: Exception) {
        // The client hung up.
      } finally {
        exchange.close()
      }
    }
    started.executor = Executors.newCachedThreadPool { Thread(it).apply { isDaemon = true } }
    started.start()
    server = started
    return "http://127.0.0.1:${started.address.port}" + step.getString("path")
  }

  /** The head, then the first [count] bytes in pieces of 8, [gapMs] apart. */
  private fun send(exchange: HttpExchange, count: Int, gapMs: Long) {
    exchange.sendResponseHeaders(200, bundle.size.toLong())
    var at = 0
    while (at < count) {
      exchange.responseBody.write(bundle, at, minOf(8, count - at))
      exchange.responseBody.flush()
      at += 8
      Thread.sleep(gapMs)
    }
  }

  private fun makeStore(): TorqStore {
    val defaults = vectors.getJSONObject("defaults")
    val config = defaults.getJSONObject("config")
    val keys = config.getJSONArray("publicKeys")
    val store =
      TorqStore(
        TorqEnvironment(
          directory = directory,
          config =
            TorqConfig(
              config.getString("server"), config.getString("appId"), config.getString("channel"),
              config.getString("platform"), config.getString("binaryVersion"), List(keys.length()) { keys.getString(it) },
            ),
          binaryKey = defaults.getString("binaryKey"),
          embeddedBytecodeVersion = { defaults.getInt("embeddedBytecodeVersion") },
          hasFont = { false },
          today = { defaults.getString("today") },
          newUUID = { java.util.UUID.randomUUID().toString() },
          nowMs = { defaults.getLong("nowMs") },
          fetchRequest = { TorqAssets.httpRequest(TorqRequest(it.url, deadlineMs = it.deadlineMs, idleMs = 500)) },
        ),
      )
    store.beginLaunch()
    return store
  }

  private fun download(store: TorqStore, url: String, deadlineMs: Int = 600_000): String =
    TorqAssets.downloadUpdate(
      store, step.getString("manifest"), step.getString("signature"), url, step.getString("frameworkId"), deadlineMs,
    )

  /** The answer, and the milliseconds the call held the lock. */
  private fun timed(store: TorqStore, url: String, deadlineMs: Int = 600_000): Pair<String, Long> {
    val started = System.nanoTime()
    val answer = download(store, url, deadlineMs)
    return answer to TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - started)
  }

  /** A download that did not finish: nothing is staged, and the release is not held against the device. */
  private fun assertNetwork(store: TorqStore, answer: String) {
    assertEquals("network", answer)
    val state = JSONObject(store.stateJson())
    assertTrue(state.isNull("pending"))
    assertEquals(0, state.getJSONArray("rejected").length())
  }

  @Test
  fun aSlowSteadyDownloadOutlastsTheIdleLimit() {
    val url = serve { send(it, bundle.size, 100) }
    val (answer, ms) = timed(makeStore(), url)
    assertEquals("", answer)
    assertTrue(ms > 1_000)
  }

  @Test
  fun aSilentServerIsStoppedByTheIdleLimitNotTheDeadline() {
    val url = serve { release.await(30, TimeUnit.SECONDS) }
    val store = makeStore()
    val (answer, ms) = timed(store, url)
    assertNetwork(store, answer)
    assertTrue(ms < 5_000)
  }

  @Test
  fun aStalledBodyIsStoppedByTheIdleLimit() {
    val url =
      serve {
        send(it, bundle.size / 2, 0)
        release.await(30, TimeUnit.SECONDS)
      }
    val store = makeStore()
    val (answer, ms) = timed(store, url)
    assertNetwork(store, answer)
    assertTrue(ms < 5_000)
  }

  @Test
  fun aDripBelowTheIdleLimitIsStoppedByTheDeadline() {
    // 14 pieces, 300 ms apart: never silent for 500 ms, and 4 seconds in all.
    val url = serve { send(it, bundle.size, 300) }
    val store = makeStore()
    val (answer, ms) = timed(store, url, deadlineMs = 1_500)
    assertNetwork(store, answer)
    assertTrue(ms in 1_500..3_000)
  }

  @Test
  fun aConnectionCutNearTheEndIsANetworkErrorNotAWrongHash() {
    val url = serve { send(it, bundle.size * 9 / 10, 0) }
    val store = makeStore()
    assertNetwork(store, download(store, url))
  }

  @Test
  fun aSecondCallWaitsForTheDownloadThatIsRunning() {
    val started = CountDownLatch(1)
    val url =
      serve {
        started.countDown()
        send(it, bundle.size, 50)
      }
    val store = makeStore()
    var first: String? = null
    val thread = Thread { first = download(store, url) }.apply { start() }
    assertTrue(started.await(5, TimeUnit.SECONDS))
    assertEquals(1, requests.get())
    val (second, ms) = timed(store, url)
    thread.join()
    assertEquals("", first)
    assertEquals("", second)
    assertTrue(ms > 300)
  }

  @Test
  fun theLimitWithoutDataIs30Seconds() {
    assertEquals(30_000, TorqRequest("http://127.0.0.1/", deadlineMs = 600_000).idleMs)
  }
}
