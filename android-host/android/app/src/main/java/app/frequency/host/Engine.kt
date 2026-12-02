package app.frequency.host

import app.cash.zipline.QuickJs
import java.security.SecureRandom
import java.util.concurrent.Callable
import java.util.concurrent.Executors
import org.json.JSONObject

/**
 * Runs the shared chat hub (server/hub.js, bundled as engine.js) inside QuickJS.
 *
 * The hub is pure: it takes a frame from a connection and returns what to send where.
 * Kotlin owns every socket. QuickJS is single-threaded, so every call runs on one
 * dedicated thread; callers block until their call has finished.
 */
class Engine(private val script: String) {
  data class Out(val conn: Long, val frame: String?) // frame == null means "close that socket"

  private val executor = Executors.newSingleThreadExecutor { r -> Thread(r, "frequency-engine") }
  private val random = SecureRandom()
  private var js: QuickJs? = null

  /** Called (from the engine thread) whenever chat state changed and should be saved. */
  @Volatile var onDirty: (() -> Unit)? = null

  private fun <T> onEngine(block: () -> T): T = executor.submit(Callable { block() }).get()

  /** Starts a fresh hub. Safe to call again after a stop: it wipes the previous run. */
  fun start() = onEngine {
    val engine = js ?: QuickJs.create().also {
      it.evaluate(script, "engine.js")
      js = it
    }
    engine.evaluate("FrequencyEngine.init(${quote(seed())})", "init.js")
    Unit
  }

  /** Loads a previous run's state (call right after [start]). A bad file is ignored by the hub. */
  fun restore(json: String) = onEngine {
    js?.evaluate("FrequencyEngine.restore(${quote(json)})", "restore.js")
    Unit
  }

  /** The state to save if anything changed since the last call, else null. */
  fun takeSnapshot(): String? = onEngine {
    (js?.evaluate("FrequencyEngine.takeSnapshot()", "snapshot.js") as? String)?.takeIf { it.isNotEmpty() }
  }

  fun message(conn: Long, text: String): List<Out> = onEngine { call("FrequencyEngine.message($conn, ${quote(text)})") }

  fun disconnect(conn: Long): List<Out> = onEngine { call("FrequencyEngine.disconnect($conn)") }

  fun stats(): String = onEngine {
    js?.evaluate("FrequencyEngine.stats()", "stats.js") as? String ?: "{\"spaces\":0,\"users\":0}"
  }

  private fun call(code: String): List<Out> {
    val engine = js ?: return emptyList()
    val result = JSONObject(engine.evaluate(code, "call.js") as String)
    // The hub draws IDs and space codes from a pool of random bytes; refill it from SecureRandom.
    if (result.optBoolean("low")) engine.evaluate("FrequencyEngine.feed(${quote(seed())})", "feed.js")
    if (result.optBoolean("dirty")) onDirty?.invoke()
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
