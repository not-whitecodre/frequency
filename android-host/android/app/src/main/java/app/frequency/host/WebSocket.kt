package app.frequency.host

import java.io.EOFException
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.net.Socket
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit

/** One WebSocket client (RFC 6455): a reader loop on the caller's thread plus a writer thread. */
class WebSocketConnection(
  val id: Long,
  private val socket: Socket,
  private val input: InputStream,
  private val output: OutputStream,
  private val onText: (String) -> Unit,
) {
  private class Close(val code: Int)

  // A phone that stops reading must never stall everyone else: bounded queue, then drop it.
  private val queue = LinkedBlockingQueue<Any>(QUEUE_LIMIT)
  @Volatile private var open = true

  fun sendText(text: String) = enqueue(Frame(OP_TEXT, text.toByteArray(Charsets.UTF_8)))
  fun ping() = enqueue(Frame(OP_PING, ByteArray(0)))
  fun close(code: Int = 1000) {
    if (open) queue.offer(Close(code))
  }

  private class Frame(val opcode: Int, val payload: ByteArray)

  private fun enqueue(frame: Frame) {
    if (!open) return
    if (!queue.offer(frame)) kill()
  }

  /** Runs until the connection ends. Blocks the calling thread. */
  fun run() {
    val writer = Thread({ writeLoop() }, "frequency-ws-write-$id").apply { isDaemon = true; start() }
    try {
      readLoop()
    } catch (_: IOException) {
      // Closed, reset, or timed out: all the same to us.
    } finally {
      open = false
      queue.offer(Close(0)) // wakes the writer so it can exit
      kill()
      writer.join(500)
    }
  }

  private fun kill() {
    open = false
    runCatching { socket.close() }
  }

  private fun readLoop() {
    val message = java.io.ByteArrayOutputStream()
    var messageOpcode = 0
    while (open) {
      val b0 = readByte()
      val b1 = readByte()
      val fin = b0 and 0x80 != 0
      val opcode = b0 and 0x0f
      val masked = b1 and 0x80 != 0
      var length = (b1 and 0x7f).toLong()
      if (length == 126L) length = ((readByte() shl 8) or readByte()).toLong()
      else if (length == 127L) {
        length = 0
        repeat(8) { length = (length shl 8) or readByte().toLong() }
      }
      // Browsers always mask. An unmasked frame, an oversized one or a bad control frame ends the connection.
      if (!masked) return closeWith(1002)
      if (length < 0 || length > MAX_MESSAGE) return closeWith(1009)
      if (opcode >= 8 && (!fin || length > 125)) return closeWith(1002)
      val mask = ByteArray(4).also { readFully(it) }
      val payload = ByteArray(length.toInt()).also { readFully(it) }
      for (i in payload.indices) payload[i] = (payload[i].toInt() xor mask[i and 3].toInt()).toByte()

      when (opcode) {
        OP_TEXT, OP_CONTINUATION -> {
          if (opcode == OP_TEXT) {
            message.reset()
            messageOpcode = OP_TEXT
          } else if (messageOpcode != OP_TEXT) return closeWith(1002)
          if (message.size() + payload.size > MAX_MESSAGE) return closeWith(1009)
          message.write(payload)
          if (fin) {
            val text = String(message.toByteArray(), Charsets.UTF_8)
            message.reset()
            messageOpcode = 0
            onText(text)
          }
        }
        OP_PING -> enqueue(Frame(OP_PONG, payload))
        OP_PONG -> Unit
        OP_CLOSE -> return closeWith(1000)
        else -> return closeWith(1003) // binary frames are not part of our protocol
      }
    }
  }

  private fun closeWith(code: Int) {
    queue.offer(Close(code))
    // Give the writer a moment to send the close frame before the socket is torn down.
    Thread.sleep(50)
  }

  private fun writeLoop() {
    try {
      while (true) {
        val item = queue.poll(1, TimeUnit.SECONDS)
        if (item == null) {
          if (!open) return // the connection ended while we were idle
          continue
        }
        if (item is Close) {
          if (item.code != 0) {
            val body = byteArrayOf((item.code shr 8).toByte(), item.code.toByte())
            writeFrame(OP_CLOSE, body)
          }
          return
        }
        item as Frame
        writeFrame(item.opcode, item.payload)
      }
    } catch (_: IOException) {
      // Peer went away mid-write.
    } finally {
      kill()
    }
  }

  private fun writeFrame(opcode: Int, payload: ByteArray) {
    val header = java.io.ByteArrayOutputStream(10)
    header.write(0x80 or opcode)
    when {
      payload.size < 126 -> header.write(payload.size)
      payload.size < 65536 -> {
        header.write(126)
        header.write(payload.size ushr 8)
        header.write(payload.size and 0xff)
      }
      else -> {
        header.write(127)
        for (shift in 56 downTo 0 step 8) header.write(((payload.size.toLong() ushr shift) and 0xff).toInt())
      }
    }
    output.write(header.toByteArray())
    output.write(payload)
    output.flush()
  }

  private fun readByte(): Int {
    val b = input.read()
    if (b < 0) throw EOFException()
    return b
  }

  private fun readFully(buf: ByteArray) {
    var off = 0
    while (off < buf.size) {
      val n = input.read(buf, off, buf.size - off)
      if (n < 0) throw EOFException()
      off += n
    }
  }

  companion object {
    const val OP_CONTINUATION = 0x0
    const val OP_TEXT = 0x1
    const val OP_CLOSE = 0x8
    const val OP_PING = 0x9
    const val OP_PONG = 0xA
    const val MAX_MESSAGE = 8 * 1024L // a chat message is a few hundred bytes
    const val QUEUE_LIMIT = 512
  }
}
