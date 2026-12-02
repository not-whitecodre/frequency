package app.frequency.host

import android.content.Context

/** Owns the engine and the server for the whole app process. */
object HostRuntime {
  const val PORT = 3000
  private var engine: Engine? = null
  private var server: FrequencyServer? = null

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
      lap("hub ready")
      server = FrequencyServer(app, e, PORT).also { it.start() }
      lap("server listening")
    }
    return Network.url(PORT)
  }

  @Synchronized
  fun stop() {
    server?.stop()
    server = null
  }
}
