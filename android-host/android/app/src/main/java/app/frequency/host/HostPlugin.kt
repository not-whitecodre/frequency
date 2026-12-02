package app.frequency.host

import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin

/** Bridge between the host screen (web) and the server running on the phone. */
@CapacitorPlugin(name = "Host")
class HostPlugin : Plugin() {
  // Capacitor runs plugin methods on its own background thread, so blocking here is fine.
  @PluginMethod
  fun start(call: PluginCall) {
    try {
      call.resolve(status(HostRuntime.start(context)))
    } catch (e: Exception) {
      call.reject(e.message ?: "Could not start", e)
    }
  }

  @PluginMethod
  fun stop(call: PluginCall) {
    HostRuntime.stop()
    call.resolve(status(null))
  }

  @PluginMethod
  fun status(call: PluginCall) {
    call.resolve(status(if (HostRuntime.running) Network.url(HostRuntime.PORT) else null))
  }

  /** Stops hosting and closes the app. Everyone connected is disconnected. */
  @PluginMethod
  fun quit(call: PluginCall) {
    context.stopService(android.content.Intent(context, HostService::class.java))
    HostRuntime.stop()
    call.resolve()
    activity.runOnUiThread { activity.finishAndRemoveTask() }
  }

  private fun status(url: String?) = JSObject().apply {
    put("running", HostRuntime.running)
    put("url", url)
    put("connections", HostRuntime.connections)
  }
}
