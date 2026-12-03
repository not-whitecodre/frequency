package app.frequency.host

import java.net.InetSocketAddress
import java.net.Socket
import java.util.concurrent.Callable
import java.util.concurrent.ConcurrentLinkedQueue
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import org.json.JSONObject

/**
 * Finds other Frequency hosts on the Wi-Fi this phone is on: it asks every address on the same
 * network (the /24 around each of this phone's own addresses) whether something answers on the
 * chat port, then checks that the answer really is Frequency. Needs no internet and no special
 * router support, so it also works on a phone's hotspot.
 */
object Discovery {
  class Host(val ip: String, val port: Int, val name: String?, val users: Int, val spaces: Int)

  private const val CONNECT_MS = 350
  private const val READ_MS = 900
  private const val TOTAL_SECONDS = 4L

  fun scan(port: Int): List<Host> {
    val own = Network.addresses().toSet()
    val candidates = LinkedHashSet<String>()
    for (address in own) {
      val parts = address.split('.')
      if (parts.size != 4) continue
      val prefix = parts.take(3).joinToString(".")
      for (last in 1..254) {
        val ip = "$prefix.$last"
        if (ip !in own) candidates.add(ip)
      }
    }
    if (candidates.isEmpty()) return emptyList()

    val found = ConcurrentLinkedQueue<Host>()
    val pool = Executors.newFixedThreadPool(64) { r -> Thread(r, "frequency-scan").apply { isDaemon = true } }
    try {
      pool.invokeAll(candidates.map { ip -> Callable { probe(ip, port)?.let(found::add) } }, TOTAL_SECONDS, TimeUnit.SECONDS)
    } finally {
      pool.shutdownNow()
    }
    return found.sortedWith(compareByDescending<Host> { it.users }.thenBy { it.ip })
  }

  private fun probe(ip: String, port: Int): Host? {
    val socket = Socket()
    return try {
      socket.connect(InetSocketAddress(ip, port), CONNECT_MS)
      socket.soTimeout = READ_MS
      socket.getOutputStream().apply {
        write("GET /healthz HTTP/1.0\r\nHost: $ip\r\nConnection: close\r\n\r\n".toByteArray(Charsets.ISO_8859_1))
        flush()
      }
      val reply = socket.getInputStream().readBytes().toString(Charsets.UTF_8)
      val body = reply.substringAfter("\r\n\r\n", "")
      val json = JSONObject(body)
      // Frequency's health check always reports these two counts.
      if (!json.has("spaces") || !json.has("users")) return null
      Host(ip, port, json.optString("host").ifBlank { null }, json.optInt("users"), json.optInt("spaces"))
    } catch (_: Exception) {
      null
    } finally {
      runCatching { socket.close() }
    }
  }
}
