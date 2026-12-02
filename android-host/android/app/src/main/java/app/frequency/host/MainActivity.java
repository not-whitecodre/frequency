package app.frequency.host;

import android.os.Bundle;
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
    super.onCreate(savedInstanceState);
  }
}
