package app.frequency.host

import android.util.Log
import java.io.File
import java.nio.file.Files
import java.nio.file.StandardCopyOption
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.TimeUnit

/**
 * Saves the chat's state (spaces, members, messages...) to one file in the app's private
 * storage shortly after it changes, and loads it back when hosting starts, so spaces
 * survive the app being closed, killed by Android, or stopped and started again.
 * Writes go to a temp file first and are then renamed into place, so a crash or a flat
 * battery mid-write can never leave a half-written file.
 */
class StateStore(private val file: File, private val engine: Engine) {
  private val executor = Executors.newSingleThreadScheduledExecutor { r -> Thread(r, "frequency-save").apply { isDaemon = true } }
  private var pending: ScheduledFuture<*>? = null

  /** Loads the saved state into the engine. Never throws; a bad file is set aside, not deleted. */
  fun load() {
    if (!file.exists()) return
    try {
      engine.restore(file.readText())
    } catch (e: Exception) {
      Log.e(TAG, "Could not load saved state; starting empty", e)
      runCatching { file.renameTo(File(file.parentFile, "${file.name}.corrupt-${System.currentTimeMillis()}")) }
    }
  }

  /** Called after each change: save once things have been quiet for a moment. */
  @Synchronized
  fun touch() {
    if (pending?.isDone == false) return
    pending = executor.schedule({ flush() }, DELAY_MS, TimeUnit.MILLISECONDS)
  }

  /** Writes any unsaved changes right now. */
  @Synchronized
  fun flush() {
    pending?.cancel(false)
    pending = null
    val snapshot = try {
      engine.takeSnapshot()
    } catch (e: Exception) {
      Log.e(TAG, "Could not read state to save", e)
      null
    } ?: return
    try {
      file.parentFile?.mkdirs()
      val tmp = File(file.parentFile, "${file.name}.tmp")
      tmp.writeText(snapshot)
      Files.move(tmp.toPath(), file.toPath(), StandardCopyOption.REPLACE_EXISTING, StandardCopyOption.ATOMIC_MOVE)
    } catch (e: Exception) {
      Log.e(TAG, "Could not save state", e)
    }
  }

  fun close() {
    flush()
    executor.shutdown()
  }

  private companion object {
    const val TAG = "FrequencyState"
    const val DELAY_MS = 1500L
  }
}
