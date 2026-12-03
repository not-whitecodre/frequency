package app.frequency.host

import androidx.activity.result.ActivityResult
import com.getcapacitor.JSArray
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.ActivityCallback
import com.getcapacitor.annotation.CapacitorPlugin
import com.journeyapps.barcodescanner.ScanContract
import com.journeyapps.barcodescanner.ScanOptions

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

  /**
   * Local mode hosts for the Wi-Fi (foreground service, notification, wake locks). Online mode
   * does not: the app is just a client of an internet server. The small local server keeps
   * running either way, because the app's own screens are served by it.
   */
  @PluginMethod
  fun setHosting(call: PluginCall) {
    val enabled = call.getBoolean("enabled", true) ?: true
    HostPrefs.setHosting(context, enabled)
    HostRuntime.setLanOpen(enabled)
    if (enabled) androidx.core.content.ContextCompat.startForegroundService(context, android.content.Intent(context, HostService::class.java))
    else context.stopService(android.content.Intent(context, HostService::class.java))
    call.resolve()
  }

  /** Looks for other Frequency hosts on the Wi-Fi this phone is on. Takes a second or two. */
  @PluginMethod
  fun discover(call: PluginCall) {
    val hosts = JSArray()
    for (h in Discovery.scan(HostRuntime.PORT)) {
      hosts.put(JSObject().apply {
        put("ip", h.ip)
        put("port", h.port)
        put("url", "http://${h.ip}:${h.port}")
        put("name", h.name)
        put("users", h.users)
        put("spaces", h.spaces)
      })
    }
    call.resolve(JSObject().put("hosts", hosts))
  }

  /** Opens the camera to scan a host's QR code and returns the text it holds ("" if cancelled). */
  @PluginMethod
  fun scanQr(call: PluginCall) {
    val options = ScanOptions()
      .setDesiredBarcodeFormats(ScanOptions.QR_CODE)
      .setPrompt("Point the camera at the host’s QR code")
      .setBeepEnabled(false)
      .setOrientationLocked(false)
    startActivityForResult(call, ScanContract().createIntent(context, options), "scanResult")
  }

  @ActivityCallback
  fun scanResult(call: PluginCall?, result: ActivityResult) {
    call ?: return
    val text = ScanContract().parseResult(result.resultCode, result.data).contents
    call.resolve(JSObject().put("text", text ?: ""))
  }

  /**
   * Whether Android is allowed to stop this app in the background to save battery, and which
   * phone maker made the device (some, like Xiaomi, add a separate "autostart" switch).
   */
  @PluginMethod
  fun batteryStatus(call: PluginCall) {
    val power = context.getSystemService(android.content.Context.POWER_SERVICE) as android.os.PowerManager
    call.resolve(JSObject().apply {
      put("exempt", power.isIgnoringBatteryOptimizations(context.packageName))
      put("maker", android.os.Build.MANUFACTURER.lowercase())
    })
  }

  /** Opens Android's own "let this app run without battery limits" prompt (falls back to the full list). */
  @PluginMethod
  fun requestBatteryExemption(call: PluginCall) {
    val direct = android.content.Intent(android.provider.Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS)
      .setData(android.net.Uri.parse("package:${context.packageName}"))
    val list = android.content.Intent(android.provider.Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS)
    if (!launch(direct)) launch(list)
    call.resolve()
  }

  /** Xiaomi/Redmi/Poco keep a second "autostart" switch; other phones just get this app's settings page. */
  @PluginMethod
  fun openAutostart(call: PluginCall) {
    val miui = android.content.Intent().setClassName("com.miui.securitycenter", "com.miui.permcenter.autostart.AutoStartManagementActivity")
    val details = android.content.Intent(android.provider.Settings.ACTION_APPLICATION_DETAILS_SETTINGS)
      .setData(android.net.Uri.parse("package:${context.packageName}"))
    if (!launch(miui)) launch(details)
    call.resolve()
  }

  private fun launch(intent: android.content.Intent): Boolean = try {
    activity.startActivity(intent.addFlags(android.content.Intent.FLAG_ACTIVITY_NEW_TASK))
    true
  } catch (_: Exception) {
    false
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
