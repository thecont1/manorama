package `in`.thecontrarian.manorama

import android.net.ConnectivityManager
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin

/**
 * The web layer's cover warm-up spends bytes the owner never asked for
 * photograph by photograph, so it stands down on connections the owner
 * would rather not spend: a metered network (no NET_CAPABILITY_NOT_METERED,
 * the same signal ConnectivityManager.isActiveNetworkMetered reads) and
 * Data Saver. There is no web standard for either answer, so this
 * one-method bridge is how the platform's report reaches the Library.
 *
 * The read is cheap and side-effect free, so it answers synchronously at
 * call time rather than listening — a warm-up that starts seconds after the
 * radio changes is still inside the budget the fill itself bounds.
 */
@CapacitorPlugin(name = "NetworkStatus")
class NetworkStatusPlugin : Plugin() {
    @PluginMethod
    fun getStatus(call: PluginCall) {
        val manager = bridge.context.getSystemService(ConnectivityManager::class.java)
        val answer = JSObject()
        if (manager == null) {
            // No connectivity service at all is not a report of constraint —
            // the web layer treats it as unmetered, exactly like a probe error.
            answer.put("metered", false)
            answer.put("constrained", false)
        } else {
            @Suppress("DEPRECATION")
            answer.put("metered", manager.isActiveNetworkMetered)
            answer.put(
                "constrained",
                manager.restrictBackgroundStatus == ConnectivityManager.RESTRICT_BACKGROUND_STATUS_ENABLED,
            )
        }
        call.resolve(answer)
    }
}
