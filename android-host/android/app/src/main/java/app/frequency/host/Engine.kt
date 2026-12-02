package app.frequency.host

import app.cash.zipline.QuickJs
import java.security.SecureRandom
import java.util.concurrent.Executors
import kotlinx.coroutines.asCoroutineDispatcher
import kotlinx.coroutines.withContext
import org.json.JSONObject

/**
 * Runs the shared chat hub (server/hub.js, bundled as engine.js) inside QuickJS.
 *
 * The hub is pure: it takes a frame from a connection and returns what to send where.
 * Kotlin owns every socket. QuickJS is single-threaded, so all calls are confined to
 * one dedicated thread.
 */
class Engine(private val script: String) {
  data class Out(val conn: Long, val frame: String?) // frame == null means "close that socket"

  private val executor = Executors.newSingleThreadExecutor { r -> Thread(r, "frequency-engine") }
  private val thread = executor.asCoroutineDispatcher()
  private val random = SecureRandom()
  private var js: QuickJs? = null

  /** Starts a fresh hub. Safe to call again after a stop: it wipes the previous run. */
  suspend fun start() = withContext(thread) {
    val engine = js ?: QuickJs.create().also {
      it.evaluate(script, "engine.js")
      js = it
    }
    engine.evaluate("FrequencyEngine.init(${quote(seed())})", "init.js")
  }

  suspend fun message(conn: Long, text: String): List<Out> =
    withContext(thread) { call("FrequencyEngine.message($conn, ${quote(text)})") }

  suspend fun disconnect(conn: Long): List<Out> =
    withContext(thread) { call("FrequencyEngine.disconnect($conn)") }

  suspend fun stats(): String = withContext(thread) {
    js?.evaluate("FrequencyEngine.stats()", "stats.js") as? String ?: "{\"spaces\":0,\"users\":0}"
  }

  private fun call(code: String): List<Out> {
    val engine = js ?: return emptyList()
    val result = JSONObject(engine.evaluate(code, "call.js") as String)
    // The hub draws IDs and space codes from a pool of random bytes; refill it from SecureRandom.
    if (result.optBoolean("low")) engine.evaluate("FrequencyEngine.feed(${quote(seed())})", "feed.js")
    val out = result.getJSONArray("out")
    return List(out.length()) { i ->
      val pair = out.getJSONArray(i)
      Out(pair.getLong(0), if (pair.isNull(1)) null else pair.getString(1))
    }
  }

  private fun seed(bytes: Int = 4096): String {
    val buf = ByteArray(bytes)
    random.nextBytes(buf)
    val hex = StringBuilder(bytes * 2)
    for (b in buf) {
      val v = b.toInt() and 0xff
      hex.append(HEX[v ushr 4]).append(HEX[v and 0x0f])
    }
    return hex.toString()
  }

  /** A JSON string literal is also a valid JavaScript string literal. */
  private fun quote(s: String): String = JSONObject.quote(s)

  private companion object {
    const val HEX = "0123456789abcdef"
  }
}
