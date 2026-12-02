package app.frequency.host

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.net.wifi.WifiManager
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat

/**
 * Keeps the chat server alive while the app is in the background or the screen is off.
 * Android only lets a process keep running reliably if it shows an ongoing notification,
 * so this is the "Frequency is hosting" notification, with a Stop button.
 */
class HostService : Service() {
  private var wake: PowerManager.WakeLock? = null
  private var wifi: WifiManager.WifiLock? = null

  override fun onBind(intent: Intent?): IBinder? = null

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    if (intent?.action == ACTION_STOP) {
      HostRuntime.stop()
      HostRuntime.onStopped?.run()
      ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
      stopSelf()
      return START_NOT_STICKY
    }

    // Must happen straight away, or Android stops the service.
    val type = if (Build.VERSION.SDK_INT >= 34) ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE else 0
    ServiceCompat.startForeground(this, NOTIFICATION_ID, notification(), type)
    acquireLocks()

    // If Android restarted us after killing the app, the server is gone: bring it back.
    if (!HostRuntime.running) Thread({ runCatching { HostRuntime.start(this) } }, "frequency-restart").start()
    return START_STICKY
  }

  private fun acquireLocks() {
    if (wake == null) {
      val power = getSystemService(Context.POWER_SERVICE) as PowerManager
      wake = power.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "frequency:host").apply {
        setReferenceCounted(false)
        acquire()
      }
    }
    if (wifi == null) {
      val manager = applicationContext.getSystemService(Context.WIFI_SERVICE) as WifiManager
      @Suppress("DEPRECATION")
      wifi = manager.createWifiLock(WifiManager.WIFI_MODE_FULL_HIGH_PERF, "frequency:wifi").apply {
        setReferenceCounted(false)
        acquire()
      }
    }
  }

  private fun notification(): Notification {
    val manager = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
    if (Build.VERSION.SDK_INT >= 26 && manager.getNotificationChannel(CHANNEL) == null) {
      manager.createNotificationChannel(
        NotificationChannel(CHANNEL, "Hosting", NotificationManager.IMPORTANCE_LOW).apply {
          description = "Shown while Frequency is hosting a chat on your Wi-Fi."
          setShowBadge(false)
        },
      )
    }
    val open = PendingIntent.getActivity(
      this, 0, Intent(this, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP),
      PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
    )
    val stop = PendingIntent.getService(
      this, 1, Intent(this, HostService::class.java).setAction(ACTION_STOP),
      PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
    )
    return NotificationCompat.Builder(this, CHANNEL)
      .setSmallIcon(R.drawable.ic_stat_frequency)
      .setContentTitle("Frequency is hosting")
      .setContentText("People on your Wi-Fi can join. Tap to open.")
      .setContentIntent(open)
      .addAction(0, "Stop hosting", stop)
      .setOngoing(true)
      .setOnlyAlertOnce(true)
      .setCategory(NotificationCompat.CATEGORY_SERVICE)
      .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
      .build()
  }

  override fun onDestroy() {
    runCatching { wake?.takeIf { it.isHeld }?.release() }
    runCatching { wifi?.takeIf { it.isHeld }?.release() }
    wake = null
    wifi = null
    super.onDestroy()
  }

  companion object {
    const val ACTION_STOP = "app.frequency.host.STOP"
    private const val CHANNEL = "hosting"
    private const val NOTIFICATION_ID = 1
  }
}
