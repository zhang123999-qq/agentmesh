package com.agentmesh.admin;

import android.content.pm.ApplicationInfo;
import android.os.Bundle;
import android.webkit.WebView;
import androidx.activity.EdgeToEdge;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        EdgeToEdge.enable(this);

        // Security: the release APK must never expose the WebView DevTools
        // socket. Debug builds keep the normal inspectable WebView; a release
        // build (FLAG_DEBUGGABLE unset) force-disables it even if a Capacitor
        // config or a future dependency tries to turn it on.
        boolean debuggable =
                (getApplicationInfo().flags & ApplicationInfo.FLAG_DEBUGGABLE) != 0;
        WebView.setWebContentsDebuggingEnabled(debuggable);
    }
}
