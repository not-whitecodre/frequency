package app.frequency.host;

import android.Manifest;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.content.res.Configuration;
import android.graphics.Color;
import android.os.Build;
import android.os.Bundle;
import androidx.core.app.ActivityCompat;
import androidx.core.content.ContextCompat;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
  @Override
  public void onCreate(Bundle savedInstanceState) {
    registerPlugin(HostPlugin.class);

    // The app window is the chat itself, loaded from the server running on this phone,
    // so the server has to be up before the web view loads.
    try {
      HostRuntime.INSTANCE.start(this);
    } catch (Exception e) {
      android.util.Log.e("Frequency", "Could not start the server", e);
    }
    // The foreground service keeps it running with the screen off or the app in the background.
    if (HostPrefs.INSTANCE.hosting(this)) {
      ContextCompat.startForegroundService(this, new Intent(this, HostService.class));
    }
    // Stopping from the notification closes this window too.
    HostRuntime.INSTANCE.setOnStopped(() -> runOnUiThread(this::finishAndRemoveTask));

    // Android 13+ needs permission to show the "Frequency is hosting" notification.
    if (Build.VERSION.SDK_INT >= 33
        && ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
      ActivityCompat.requestPermissions(this, new String[] {Manifest.permission.POST_NOTIFICATIONS}, 1);
    }

    super.onCreate(savedInstanceState);

    // Match the page's theme before it paints, so there is no white flash in dark mode.
    boolean dark = (getResources().getConfiguration().uiMode & Configuration.UI_MODE_NIGHT_MASK) == Configuration.UI_MODE_NIGHT_YES;
    getBridge().getWebView().setBackgroundColor(dark ? Color.parseColor("#0E0C14") : Color.parseColor("#F5F3FA"));
  }

  @Override
  public void onPause() {
    // Make sure nothing is lost if Android kills the app while it is in the background.
    HostRuntime.INSTANCE.flush();
    super.onPause();
  }

  @Override
  public void onDestroy() {
    HostRuntime.INSTANCE.setOnStopped(null);
    super.onDestroy();
  }
}
