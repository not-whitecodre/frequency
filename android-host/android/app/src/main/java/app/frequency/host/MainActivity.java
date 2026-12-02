package app.frequency.host;

import android.os.Bundle;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
  @Override
  public void onCreate(Bundle savedInstanceState) {
    registerPlugin(HostPlugin.class);
    super.onCreate(savedInstanceState);
  }
}
