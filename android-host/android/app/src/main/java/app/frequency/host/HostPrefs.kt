package app.frequency.host

import android.content.Context

/** Small native settings that must be readable before the web page loads. */
object HostPrefs {
  private const val FILE = "frequency"
  private const val HOSTING = "hosting"

  /** Whether this phone should host a chat on the Wi-Fi (Local mode). Defaults to yes. */
  fun hosting(context: Context): Boolean = context.getSharedPreferences(FILE, Context.MODE_PRIVATE).getBoolean(HOSTING, true)

  fun setHosting(context: Context, enabled: Boolean) {
    context.getSharedPreferences(FILE, Context.MODE_PRIVATE).edit().putBoolean(HOSTING, enabled).apply()
  }
}
