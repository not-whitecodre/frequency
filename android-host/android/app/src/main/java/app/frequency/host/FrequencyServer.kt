package app.frequency.host

import android.content.Context
import com.google.zxing.BarcodeFormat
import com.google.zxing.EncodeHintType
import com.google.zxing.qrcode.QRCodeWriter
import com.google.zxing.qrcode.decoder.ErrorCorrectionLevel
import java.io.BufferedInputStream
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.net.Socket
import java.net.SocketTimeoutException
import java.security.MessageDigest
import java.util.Base64
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledExecutorService
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicLong
import org.json.JSONArray
import org.json.JSONObject

/**
 * The chat server on the phone: serves the web client from the app's assets and relays
 * WebSocket frames through the shared hub running in [Engine].
 *
 * Deliberately small and dependency-free (plain sockets): it starts in milliseconds,
 * which a full web framework does not on a mid-range phone.
 */
class FrequencyServer(private val context: Context, private val chat: Engine, val port: Int) {
  private var listener: ServerSocket? = null
  private val workers = Executors.newCachedThreadPool { r -> Thread(r, "frequency-conn").apply { isDaemon = true } }
  private val heartbeat: ScheduledExecutorService = Executors.newSingleThreadScheduledExecutor { r -> Thread(r, "frequency-heartbeat").apply { isDaemon = true } }
  private val sockets = ConcurrentHashMap<Long, WebSocketConnection>()
  private val open = ConcurrentHashMap.newKeySet<Socket>()
  private val nextId = AtomicLong(1)

  val connections: Int get() = sockets.size

  /**
   * Whether devices on the Wi-Fi may connect. In Online mode this phone is only a client, so only
   * the app's own screens (loopback) are let in and anyone who finds the phone's address on the
   * network is turned away.
   */
  @Volatile var lanOpen = true
    set(value) {
      field = value
      if (!value) for (s in open.toList()) if (!isLocal(s)) runCatching { s.close() }
    }

  /** The name the owner gave the phone ("Drake's phone"), or its model when it has none. */
  private fun deviceName(): String =
    runCatching { android.provider.Settings.Global.getString(context.contentResolver, "device_name") }.getOrNull()?.takeIf { it.isNotBlank() }
      ?: android.os.Build.MODEL

  private fun isLocal(socket: Socket) = socket.inetAddress?.isLoopbackAddress == true

  fun start() {
    val server = ServerSocket().apply {
      reuseAddress = true
      bind(InetSocketAddress(port), 128) // wildcard: reachable from the Wi-Fi, not only this phone
    }
    listener = server
    workers.execute { acceptLoop(server) }
    // Phones drop off Wi-Fi without closing the socket. Pings keep the connection honest;
    // a client that stops answering hits the read timeout and is removed.
    heartbeat.scheduleWithFixedDelay({ sockets.values.forEach { it.ping() } }, 15, 15, TimeUnit.SECONDS)
  }

  fun stop() {
    runCatching { listener?.close() }
    listener = null
    heartbeat.shutdownNow()
    for (s in open.toList()) runCatching { s.close() }
    open.clear()
    sockets.clear()
    workers.shutdownNow()
  }

  private fun acceptLoop(server: ServerSocket) {
    while (!server.isClosed) {
      val socket = try {
        server.accept()
      } catch (_: IOException) {
        return
      }
      if (!lanOpen && !isLocal(socket)) {
        runCatching { socket.close() }
        continue
      }
      if (open.size >= MAX_CONNECTIONS) {
        runCatching { socket.close() }
        continue
      }
      open.add(socket)
      try {
        workers.execute {
          try {
            handle(socket)
          } finally {
            open.remove(socket)
            runCatching { socket.close() }
          }
        }
      } catch (_: Exception) {
        open.remove(socket)
        runCatching { socket.close() }
      }
    }
  }

  // ---- HTTP -----------------------------------------------------------------

  private class Request(val method: String, val path: String, val query: String, val headers: Map<String, String>)

  private fun handle(socket: Socket) {
    socket.tcpNoDelay = true
    val input = BufferedInputStream(socket.getInputStream(), 8192)
    val output = socket.getOutputStream()
    try {
      while (true) {
        socket.soTimeout = IDLE_TIMEOUT_MS
        val request = readRequest(input) ?: return
        if (request.headers["upgrade"]?.equals("websocket", ignoreCase = true) == true) {
          return upgrade(socket, input, output, request)
        }
        if (request.method != "GET" && request.method != "HEAD") return respond(output, 405, "text/plain", "Method not allowed".toByteArray(), close = true)
        val keepAlive = !request.headers["connection"].equals("close", ignoreCase = true)
        route(output, request, keepAlive)
        if (!keepAlive) return
      }
    } catch (_: SocketTimeoutException) {
      // Idle keep-alive connection: let it go.
    } catch (_: IOException) {
      // Peer closed or reset.
    }
  }

  private fun readRequest(input: InputStream): Request? {
    val first = readLine(input) ?: return null
    val parts = first.split(' ')
    if (parts.size < 3) return null
    val headers = HashMap<String, String>()
    var total = first.length
    while (true) {
      val line = readLine(input) ?: return null
      if (line.isEmpty()) break
      total += line.length
      if (total > MAX_HEADER_BYTES || headers.size > 64) return null
      val colon = line.indexOf(':')
      if (colon > 0) headers[line.substring(0, colon).trim().lowercase()] = line.substring(colon + 1).trim()
    }
    val target = parts[1]
    val noFragment = target.substringBefore('#')
    return Request(parts[0].uppercase(), noFragment.substringBefore('?'), noFragment.substringAfter('?', ""), headers)
  }

  private fun readLine(input: InputStream): String? {
    val sb = StringBuilder()
    while (true) {
      val b = input.read()
      if (b < 0) return if (sb.isEmpty()) null else sb.toString()
      if (b == '\n'.code) return sb.toString().trimEnd('\r')
      if (sb.length > 8192) return null
      sb.append(b.toChar())
    }
  }

  private fun route(out: OutputStream, request: Request, keepAlive: Boolean) {
    val head = request.method == "HEAD"
    when (request.path) {
      "/healthz" -> {
        // The phone's model lets other phones show "Redmi 14C" instead of an address when they find this host.
        val stats = runCatching { JSONObject(chat.stats()).put("host", deviceName()).toString() }.getOrDefault(chat.stats())
        respond(out, 200, "application/json; charset=utf-8", stats.toByteArray(), keepAlive, head)
      }
      "/api/info" -> {
        val url = Network.url(port)
        val body = JSONObject().put("url", url ?: JSONObject.NULL).put("urls", JSONArray(listOfNotNull(url))).put("public", false)
        respond(out, 200, "application/json; charset=utf-8", body.toString().toByteArray(), keepAlive, head)
      }
      "/qr.svg" -> {
        // ?u=<web link> draws a QR for that link (used to share the online server); only plain http(s) links.
        val custom = queryParam(request.query, "u")
        val text = if (custom != null) custom.takeIf { WEB_LINK.matches(it) } else Network.url(port)
        when {
          custom != null && text == null -> respond(out, 400, "text/plain", "Bad link".toByteArray(), keepAlive, head)
          text == null -> respond(out, 404, "text/plain", "No network".toByteArray(), keepAlive, head)
          else -> respond(out, 200, "image/svg+xml; charset=utf-8", qrSvg(text).toByteArray(), keepAlive, head)
        }
      }
      else -> serveAsset(out, request.path, keepAlive, head)
    }
  }

  private fun queryParam(query: String, name: String): String? {
    for (pair in query.split('&')) {
      val key = pair.substringBefore('=')
      if (key == name) return runCatching { java.net.URLDecoder.decode(pair.substringAfter('=', ""), "UTF-8") }.getOrNull()
    }
    return null
  }

  private fun serveAsset(out: OutputStream, rawPath: String, keepAlive: Boolean, head: Boolean) {
    // The chat is at / here, and also at /app/ (the address online links and the installed web app use).
    val path = (if (rawPath == "/" || rawPath == "/app" || rawPath == "/app/") "/index.html" else rawPath).removePrefix("/")
    if (path.contains("..") || path.contains('\\') || path.contains('\u0000')) {
      return respond(out, 404, "text/plain", "Not found".toByteArray(), keepAlive, head)
    }
    val bytes = try {
      context.assets.open("chat/$path").use { it.readBytes() }
    } catch (_: IOException) {
      return respond(out, 404, "text/plain; charset=utf-8", "Not found".toByteArray(), keepAlive, head)
    }
    respond(out, 200, contentType(path), bytes, keepAlive, head)
  }

  private fun respond(out: OutputStream, status: Int, type: String, body: ByteArray, keepAlive: Boolean = false, head: Boolean = false, close: Boolean = false) {
    val reason = when (status) { 200 -> "OK"; 404 -> "Not Found"; 405 -> "Method Not Allowed"; 400 -> "Bad Request"; else -> "OK" }
    val keep = keepAlive && !close
    val header = "HTTP/1.1 $status $reason\r\n" +
      "Content-Type: $type\r\n" +
      "Content-Length: ${body.size}\r\n" +
      "Cache-Control: no-cache\r\n" +
      "X-Content-Type-Options: nosniff\r\n" +
      "Referrer-Policy: no-referrer\r\n" +
      "Connection: ${if (keep) "keep-alive" else "close"}\r\n\r\n"
    out.write(header.toByteArray(Charsets.ISO_8859_1))
    if (!head) out.write(body)
    out.flush()
  }

  private fun contentType(path: String): String = when (path.substringAfterLast('.', "").lowercase()) {
    "html" -> "text/html; charset=utf-8"
    "css" -> "text/css; charset=utf-8"
    "js", "mjs" -> "application/javascript; charset=utf-8"
    "json" -> "application/json; charset=utf-8"
    "webmanifest" -> "application/manifest+json; charset=utf-8"
    "svg" -> "image/svg+xml; charset=utf-8"
    "png" -> "image/png"
    "woff2" -> "font/woff2"
    else -> "application/octet-stream"
  }

  // ---- WebSocket ------------------------------------------------------------

  private fun upgrade(socket: Socket, input: InputStream, output: OutputStream, request: Request) {
    val key = request.headers["sec-websocket-key"]
    if (request.path != "/ws" || key == null) return respond(output, 400, "text/plain", "Bad request".toByteArray(), close = true)
    val accept = Base64.getEncoder().encodeToString(MessageDigest.getInstance("SHA-1").digest((key + WS_GUID).toByteArray(Charsets.ISO_8859_1)))
    output.write(("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: $accept\r\n\r\n").toByteArray(Charsets.ISO_8859_1))
    output.flush()
    socket.soTimeout = WS_READ_TIMEOUT_MS

    val id = nextId.getAndIncrement()
    val connection = WebSocketConnection(id, socket, input, output) { text -> deliver(chat.message(id, text)) }
    sockets[id] = connection
    try {
      connection.run()
    } finally {
      sockets.remove(id)
      runCatching { deliver(chat.disconnect(id)) }
    }
  }

  private fun deliver(out: List<Engine.Out>) {
    for (o in out) {
      val connection = sockets[o.conn] ?: continue
      if (o.frame == null) connection.close(1000) else connection.sendText(o.frame)
    }
  }

  private fun qrSvg(text: String): String {
    val hints = mapOf(EncodeHintType.ERROR_CORRECTION to ErrorCorrectionLevel.M, EncodeHintType.MARGIN to 1)
    val m = QRCodeWriter().encode(text, BarcodeFormat.QR_CODE, 0, 0, hints)
    val d = StringBuilder()
    for (y in 0 until m.height) for (x in 0 until m.width) if (m.get(x, y)) d.append("M$x ${y}h1v1h-1z")
    return """<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${m.width} ${m.height}" shape-rendering="crispEdges">""" +
      """<rect width="100%" height="100%" fill="#fff"/><path fill="#0e0c14" d="$d"/></svg>"""
  }

  private companion object {
    val WEB_LINK = Regex("^https?://[^\\s<>\"']{1,300}$")
    const val WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
    const val MAX_CONNECTIONS = 400
    const val MAX_HEADER_BYTES = 16 * 1024
    const val IDLE_TIMEOUT_MS = 15_000
    const val WS_READ_TIMEOUT_MS = 45_000
  }
}
