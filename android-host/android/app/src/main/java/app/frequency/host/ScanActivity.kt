package app.frequency.host

import android.content.pm.PackageManager
import android.graphics.Color
import android.graphics.drawable.GradientDrawable
import android.view.Gravity
import android.view.ViewGroup
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.TextView
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import com.journeyapps.barcodescanner.CaptureActivity
import com.journeyapps.barcodescanner.DecoratedBarcodeView

/**
 * The camera screen for scanning a host's QR code: portrait only, with a title, a Close button
 * and a flash switch that stay clear of the status bar.
 */
class ScanActivity : CaptureActivity() {
  override fun initializeContent(): DecoratedBarcodeView {
    val dp = resources.displayMetrics.density
    fun px(v: Int) = (v * dp).toInt()

    val scanner = DecoratedBarcodeView(this).apply { setStatusText("Hold the camera steady over the QR code") }
    val root = FrameLayout(this).apply { setBackgroundColor(Color.BLACK) }
    root.addView(scanner, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))

    fun pill(label: String, onTap: () -> Unit) = TextView(this).apply {
      text = label
      setTextColor(Color.WHITE)
      textSize = 15f
      typeface = android.graphics.Typeface.DEFAULT_BOLD
      gravity = Gravity.CENTER
      minHeight = px(48)
      minWidth = px(48)
      setPadding(px(18), 0, px(18), 0)
      background = GradientDrawable().apply {
        cornerRadius = px(24).toFloat()
        setColor(0x33FFFFFF)
      }
      contentDescription = label
      setOnClickListener { onTap() }
    }

    val title = TextView(this).apply {
      text = "Scan the host’s QR code"
      setTextColor(Color.WHITE)
      textSize = 17f
      typeface = android.graphics.Typeface.DEFAULT_BOLD
      gravity = Gravity.CENTER
    }
    val bar = LinearLayout(this).apply {
      orientation = LinearLayout.HORIZONTAL
      gravity = Gravity.CENTER_VERTICAL
      setPadding(px(16), px(56), px(16), px(12))
      addView(pill("Close") { finish() })
      addView(title, LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f))
    }
    // The flash switch is only offered on phones that have a flash.
    if (packageManager.hasSystemFeature(PackageManager.FEATURE_CAMERA_FLASH)) {
      var on = false
      lateinit var flash: TextView
      flash = pill("Flash") {
        on = !on
        if (on) scanner.setTorchOn() else scanner.setTorchOff()
        flash.text = if (on) "Flash on" else "Flash"
      }
      bar.addView(flash)
    } else {
      bar.addView(android.view.View(this), LinearLayout.LayoutParams(px(48), px(48)))
    }
    root.addView(bar, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT, Gravity.TOP))

    // Keep the bar below the status bar and the hint above the navigation bar.
    ViewCompat.setOnApplyWindowInsetsListener(root) { _, insets ->
      val bars = insets.getInsets(WindowInsetsCompat.Type.systemBars())
      bar.setPadding(px(16), maxOf(bars.top, px(24)) + px(32), px(16), px(12))
      scanner.setPadding(0, 0, 0, bars.bottom)
      insets
    }
    setContentView(root)
    return scanner
  }
}
