package app.frequency.host

import android.content.Intent
import android.net.Uri
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch

/** Bridge between the host screen (web) and the server running on the phone. */
@CapacitorPlugin(name = "Host")
class HostPlugin : Plugin() {
  private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)

  @PluginMethod
  fun start(call: PluginCall) {
    scope.launch {
      try {
        val url = HostRuntime.start(context)
        call.resolve(status(url))
      } catch (e: Exception) {
        call.reject(e.message ?: "Could not start", e)
      }
    }
  }

  @PluginMethod
  fun stop(call: PluginCall) {
    scope.launch {
      HostRuntime.stop()
      call.resolve(status(null))
    }
  }

  @PluginMethod
  fun status(call: PluginCall) {
    call.resolve(status(if (HostRuntime.running) Network.url(HostRuntime.PORT) else null))
  }

  @PluginMethod
  fun openChat(call: PluginCall) {
    val intent = Intent(Intent.ACTION_VIEW, Uri.parse("http://127.0.0.1:${HostRuntime.PORT}/"))
    intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
    context.startActivity(intent)
    call.resolve()
  }

  private fun status(url: String?) = JSObject().apply {
    put("running", HostRuntime.running)
    put("url", url)
    put("connections", HostRuntime.connections)
  }
}
