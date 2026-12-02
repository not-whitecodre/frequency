package app.frequency.host

import android.content.Context
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock

/** Owns the engine and the server for the whole app process. */
object HostRuntime {
  const val PORT = 3000
  private val lock = Mutex()
  private var engine: Engine? = null
  private var server: FrequencyServer? = null

  val running: Boolean get() = server != null
  val connections: Int get() = server?.connections ?: 0

  suspend fun start(context: Context): String? = lock.withLock {
    if (server == null) {
      val app = context.applicationContext
      val e = engine ?: Engine(app.assets.open("engine.js").bufferedReader().use { it.readText() }).also { engine = it }
      e.start()
      server = FrequencyServer(app, e, PORT).also { it.start() }
    }
    Network.url(PORT)
  }

  suspend fun stop() = lock.withLock {
    server?.stop()
    server = null
  }
}
