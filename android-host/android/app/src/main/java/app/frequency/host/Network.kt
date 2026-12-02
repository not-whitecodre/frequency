package app.frequency.host

import java.net.Inet4Address
import java.net.NetworkInterface

/** Finds the address other phones on the same Wi-Fi (or this phone's hotspot) can reach. */
object Network {
  // Mobile data, VPNs and tunnels: never the network people in the room are on.
  private val skip = Regex("^(lo|dummy|rmnet|ccmni|tun|ipsec|clat|v4-|p2p|ifb|sit|ip6)", RegexOption.IGNORE_CASE)
  // Wi-Fi client first, then hotspot interfaces (names vary by phone maker).
  private val wifi = Regex("^(wlan|wl|swlan|ap|softap)", RegexOption.IGNORE_CASE)

  fun addresses(): List<String> {
    val interfaces = runCatching { NetworkInterface.getNetworkInterfaces()?.toList() }.getOrNull().orEmpty()
    return interfaces
      .filter { runCatching { it.isUp && !it.isLoopback }.getOrDefault(false) && !skip.containsMatchIn(it.name) }
      .sortedBy { if (wifi.containsMatchIn(it.name)) 0 else 1 }
      .flatMap { ni ->
        ni.inetAddresses.toList()
          .filterIsInstance<Inet4Address>()
          .filter { it.isSiteLocalAddress && !it.isLinkLocalAddress }
          .mapNotNull { it.hostAddress }
      }
      .distinct()
  }

  fun url(port: Int): String? = addresses().firstOrNull()?.let { "http://$it:$port" }
}
