package app.frequency.host

import android.content.Context
import com.google.zxing.BarcodeFormat
import com.google.zxing.EncodeHintType
import com.google.zxing.qrcode.QRCodeWriter
import com.google.zxing.qrcode.decoder.ErrorCorrectionLevel
import io.ktor.http.ContentType
import io.ktor.http.HttpStatusCode
import io.ktor.server.application.ApplicationCall
import io.ktor.server.application.install
import io.ktor.server.cio.CIO
import io.ktor.server.engine.EmbeddedServer
import io.ktor.server.engine.embeddedServer
import io.ktor.server.response.header
import io.ktor.server.response.respond
import io.ktor.server.response.respondBytes
import io.ktor.server.response.respondText
import io.ktor.server.routing.get
import io.ktor.server.routing.routing
import io.ktor.server.websocket.DefaultWebSocketServerSession
import io.ktor.server.websocket.WebSockets
import io.ktor.server.websocket.pingPeriod
import io.ktor.server.websocket.timeout
import io.ktor.server.websocket.webSocket
import io.ktor.websocket.CloseReason
import io.ktor.websocket.Frame
import io.ktor.websocket.close
import io.ktor.websocket.readText
import java.io.IOException
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicLong
import kotlin.time.Duration.Companion.seconds
import org.json.JSONArray
import org.json.JSONObject

/**
 * The chat server on the phone: serves the web client from the app's assets and
 * relays WebSocket frames through the shared hub running in [Engine].
 */
class FrequencyServer(private val context: Context, private val chat: Engine, val port: Int) {
  private var server: EmbeddedServer<*, *>? = null
  private val sockets = ConcurrentHashMap<Long, DefaultWebSocketServerSession>()
  private val nextId = AtomicLong(1)

  val connections: Int get() = sockets.size

  fun start() {
    server = embeddedServer(CIO, port = port, host = "0.0.0.0") {
      install(WebSockets) {
        pingPeriod = 15.seconds // phones drop off Wi-Fi silently; pings catch it
        timeout = 30.seconds
        maxFrameSize = 8L * 1024 // a message is a few hundred bytes
      }
      routing {
        get("/healthz") { call.respondText(chat.stats(), ContentType.Application.Json) }
        get("/api/info") {
          val url = Network.url(port)
          val body = JSONObject().put("url", url ?: JSONObject.NULL).put("urls", JSONArray(listOfNotNull(url)))
          call.respondText(body.toString(), ContentType.Application.Json)
        }
        get("/qr.svg") {
          val url = Network.url(port) ?: return@get call.respond(HttpStatusCode.NotFound)
          call.response.header("Cache-Control", "no-cache")
          call.respondText(qrSvg(url), ContentType.Image.SVG)
        }
        webSocket("/ws") {
          val id = nextId.getAndIncrement()
          sockets[id] = this
          try {
            for (frame in incoming) {
              if (frame is Frame.Text) deliver(chat.message(id, frame.readText()))
            }
          } finally {
            sockets.remove(id)
            deliver(chat.disconnect(id))
          }
        }
        get("/") { serveAsset(call, "index.html") }
        get("/{path...}") { serveAsset(call, call.parameters.getAll("path").orEmpty().joinToString("/")) }
      }
    }.start(wait = false)
  }

  fun stop() {
    server?.stop(gracePeriodMillis = 300, timeoutMillis = 1500)
    server = null
    sockets.clear()
  }

  // Never suspend on a slow phone: queue the frame and move on.
  private suspend fun deliver(out: List<Engine.Out>) {
    for (o in out) {
      val socket = sockets[o.conn] ?: continue
      if (o.frame == null) socket.close(CloseReason(CloseReason.Codes.NORMAL, "Replaced by a newer connection"))
      else socket.outgoing.trySend(Frame.Text(o.frame))
    }
  }

  private suspend fun serveAsset(call: ApplicationCall, rawPath: String) {
    val path = rawPath.ifEmpty { "index.html" }
    if (path.contains("..") || path.startsWith("/")) return call.respond(HttpStatusCode.NotFound)
    val bytes = try {
      context.assets.open("chat/$path").use { it.readBytes() }
    } catch (e: IOException) {
      return call.respond(HttpStatusCode.NotFound)
    }
    call.response.header("X-Content-Type-Options", "nosniff")
    call.response.header("Referrer-Policy", "no-referrer")
    call.response.header("Cache-Control", "no-cache")
    call.respondBytes(bytes, contentType(path))
  }

  private fun contentType(path: String): ContentType = when (path.substringAfterLast('.', "").lowercase()) {
    "html" -> ContentType.Text.Html
    "css" -> ContentType.Text.CSS
    "js", "mjs" -> ContentType.Application.JavaScript
    "json" -> ContentType.Application.Json
    "webmanifest" -> ContentType("application", "manifest+json")
    "svg" -> ContentType.Image.SVG
    "png" -> ContentType.Image.PNG
    "woff2" -> ContentType("font", "woff2")
    else -> ContentType.Application.OctetStream
  }

  private fun qrSvg(text: String): String {
    val hints = mapOf(EncodeHintType.ERROR_CORRECTION to ErrorCorrectionLevel.M, EncodeHintType.MARGIN to 1)
    val m = QRCodeWriter().encode(text, BarcodeFormat.QR_CODE, 0, 0, hints)
    val d = StringBuilder()
    for (y in 0 until m.height) for (x in 0 until m.width) if (m.get(x, y)) d.append("M$x ${y}h1v1h-1z")
    return """<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${m.width} ${m.height}" shape-rendering="crispEdges">""" +
      """<rect width="100%" height="100%" fill="#fff"/><path fill="#0e0c14" d="$d"/></svg>"""
  }
}
