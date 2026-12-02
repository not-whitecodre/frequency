package app.frequency.host

import android.content.Context
import java.io.File

/** Owns the engine and the server for the whole app process. */
object HostRuntime {
  const val PORT = 3000
  private var engine: Engine? = null
  private var server: FrequencyServer? = null
  private var store: StateStore? = null

  /** Called after hosting is stopped from outside the app window (the notification's Stop button). */
  @Volatile var onStopped: Runnable? = null

  val running: Boolean get() = server != null
  val connections: Int get() = server?.connections ?: 0

  /** Starts hosting (a no-op if it already is). Returns the address people should open. */
  @Synchronized
  fun start(context: Context): String? {
    if (server == null) {
      val app = context.applicationContext
      val t0 = android.os.SystemClock.elapsedRealtime()
      fun lap(what: String) = android.util.Log.i("FrequencyTiming", "$what at +${android.os.SystemClock.elapsedRealtime() - t0} ms")
      val e = engine ?: Engine(app.assets.open("engine.js").bufferedReader().use { it.readText() }).also { engine = it }
      e.start()
      // Bring back the spaces and messages from the last run, then keep saving as things change.
      store = StateStore(File(app.filesDir, "state.json"), e).also {
        it.load()
        e.onDirty = it::touch
      }
      lap("hub ready")
      server = FrequencyServer(app, e, PORT).also {
        it.lanOpen = HostPrefs.hosting(app)
        it.start()
      }
      lap("server listening")
    }
    return Network.url(PORT)
  }

  /** Local mode lets the Wi-Fi in; Online mode keeps only this phone's own screens connected. */
  fun setLanOpen(open: Boolean) {
    server?.lanOpen = open
  }

  /** Writes unsaved changes now (called when the app goes to the background). */
  @Synchronized
  fun flush() {
    store?.flush()
  }

  @Synchronized
  fun stop() {
    server?.stop()
    server = null
    engine?.onDirty = null
    store?.close()
    store = null
  }
}
