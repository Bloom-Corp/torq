import com.margelo.nitro.torq.TorqConfig
import com.margelo.nitro.torq.TorqEnvironment
import com.margelo.nitro.torq.TorqStore
import java.io.File
import java.io.IOException
import java.nio.file.Files
import org.json.JSONArray
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** A new binary renames `updates/` and `assets/` to `.old-*` and deletes them after the state is saved. */
class OldFolderTests {
  private val directory = Files.createTempDirectory("torq-old-folders-").toFile()

  init {
    write("updates/u1/main.hbc")
    write("assets/a.png")
    val state =
      JSONObject()
        .put("v", 1)
        .put("installId", "00000000-0000-4000-8000-000000000001")
        .put("binaryKey", "1.0.0/1/100")
        .put("binaryFrameworkId", JSONObject.NULL)
        .put("current", JSONObject().put("id", "u1").put("frameworkId", "f").put("confirmed", true).put("attempts", 0))
        .put("previous", JSONObject.NULL)
        .put("pending", JSONObject.NULL)
        .put("failed", JSONArray())
        .put("rejected", JSONArray())
        .put("events", JSONArray())
        .put("lastActiveDay", JSONObject.NULL)
    File(directory, "state.json").writeText(state.toString())
  }

  @After fun cleanUp() {
    directory.deleteRecursively()
  }

  private fun write(path: String) =
    File(directory, path).apply {
      parentFile!!.mkdirs()
      writeText("x")
    }

  private fun store(
    binaryKey: String,
    renameFails: Boolean = false,
    writeState: (File, ByteArray) -> Unit = { file, bytes -> file.writeBytes(bytes) },
  ) =
    TorqStore(
      TorqEnvironment(
        directory = directory,
        config = TorqConfig("https://torq.example.workers.dev", "my-app", "production", "android", "1.0.0/1", emptyList()),
        binaryKey = binaryKey,
        embeddedBytecodeVersion = { 96 },
        hasFont = { false },
        today = { "2026-12-03" },
        newUUID = { "00000000-0000-4000-8000-000000000002" },
        nowMs = { 1_796_292_000_000 },
        framework = "react-native",
        writeState = writeState,
        renameFolder = { from, to -> !renameFails && from.renameTo(to) },
      ),
    )

  private fun names() = directory.list().orEmpty().sorted()

  private fun state() = JSONObject(File(directory, "state.json").readText())

  private fun waitFor(expected: List<String>) {
    val deadline = System.currentTimeMillis() + 10_000
    while (names() != expected && System.currentTimeMillis() < deadline) Thread.sleep(5)
    assertEquals(expected, names())
  }

  @Test
  fun aNewBinaryLeavesOnlyTheState() {
    var atSave = emptyList<String>()
    val store =
      store("1.1.0/2/200", writeState = { file, bytes ->
        atSave = names()
        file.writeBytes(bytes)
      })
    assertNull(store.beginLaunch())
    assertEquals(
      "the files are renamed, not deleted, before the save",
      listOf(".old", ".old", "state.json"),
      atSave.map { if (it.startsWith(".old-")) ".old" else it },
    )
    assertTrue("out of reach on return", "updates" !in names() && "assets" !in names())
    assertEquals("1.1.0/2/200", state().getString("binaryKey"))
    waitFor(listOf("state.json"))
  }

  @Test
  fun aFailedRenameDeletesBeforeItReturns() {
    assertNull(store("1.1.0/2/200", renameFails = true).beginLaunch())
    assertEquals(listOf("state.json"), names())
    assertEquals("1.1.0/2/200", state().getString("binaryKey"))
    assertTrue(state().isNull("current"))
  }

  @Test
  fun aFullDiskSavesOnceTheOldFilesAreGone() {
    val store =
      store("1.1.0/2/200", writeState = { file, bytes ->
        if (names().any { it.startsWith(".old-") || it == "updates" || it == "assets" }) throw IOException("disk full")
        file.writeBytes(bytes)
      })
    assertNull(store.beginLaunch())
    assertEquals(listOf("state.json"), names())
    assertEquals("1.1.0/2/200", state().getString("binaryKey"))
  }

  @Test
  fun aSaveThatStillFailsKeepsTheOldState() {
    val before = File(directory, "state.json").readText()
    assertNull(store("1.1.0/2/200", writeState = { _, _ -> throw IOException("read-only") }).beginLaunch())
    assertEquals(listOf("state.json"), names())
    assertEquals(before, File(directory, "state.json").readText())
  }

  /** What a process killed between the rename and the save leaves: the old state and the renamed folders. */
  @Test
  fun theNextProcessFinishesAfterAKillBeforeTheSave() {
    listOf("updates", "assets").forEach { assertTrue(File(directory, it).renameTo(File(directory, ".old-$it"))) }
    assertNull(store("1.1.0/2/200").beginLaunch())
    assertEquals("1.1.0/2/200", state().getString("binaryKey"))
    waitFor(listOf("state.json"))
  }

  @Test
  fun aLaunchSweepsLeftoversAndKeepsTheStore() {
    write(".old-0193a5c0/a.png")
    assertEquals("updates/u1/main.hbc", store("1.0.0/1/100").beginLaunch())
    waitFor(listOf("assets", "state.json", "updates"))
    assertTrue(File(directory, "assets/a.png").isFile)
  }
}
