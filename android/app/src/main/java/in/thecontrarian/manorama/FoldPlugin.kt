package `in`.thecontrarian.manorama

import android.graphics.Rect
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.lifecycleScope
import androidx.lifecycle.repeatOnLifecycle
import androidx.window.layout.FoldingFeature
import androidx.window.layout.WindowInfoTracker
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch

/**
 * P3-4: the WebView exposes no viewport segments on Android, so the fold is
 * reported from Jetpack WindowManager as an additional, validated source for
 * native/lib/fold.ts. Emits a `fold` event whenever the layout changes while
 * STARTED; `current()` answers the last reading for a cold read. Bounds are
 * converted from window pixels to CSS pixels relative to the WebView, so the
 * web layer's exactly-two-non-overlapping validation sees the same coordinate
 * space it already uses. Nothing here decides layout — the core does.
 */
@CapacitorPlugin(name = "Fold")
class FoldPlugin : Plugin() {
    private var job: Job? = null
    private var last: JSObject = JSObject().put("none", true)

    override fun load() {
        val activity = activity ?: return
        job = activity.lifecycleScope.launch {
            activity.repeatOnLifecycle(Lifecycle.State.STARTED) {
                WindowInfoTracker.getOrCreate(activity).windowLayoutInfo(activity).collect { info ->
                    val feature = info.displayFeatures.filterIsInstance<FoldingFeature>().firstOrNull()
                    last = if (feature == null) JSObject().put("none", true) else toJs(feature)
                    notifyListeners("fold", last)
                }
            }
        }
    }

    @PluginMethod
    fun current(call: PluginCall) {
        call.resolve(last)
    }

    private fun toJs(feature: FoldingFeature): JSObject {
        val density = activity.resources.displayMetrics.density
        val webView = bridge?.webView
        val offsetX = webView?.left ?: 0
        val offsetY = webView?.top ?: 0
        val bounds: Rect = feature.bounds
        val css = JSObject()
        css.put("left", (bounds.left - offsetX) / density)
        css.put("top", (bounds.top - offsetY) / density)
        css.put("right", (bounds.right - offsetX) / density)
        css.put("bottom", (bounds.bottom - offsetY) / density)
        val out = JSObject()
        out.put("none", false)
        out.put("state", if (feature.state == FoldingFeature.State.HALF_OPENED) "HALF_OPENED" else "FLAT")
        out.put("orientation", if (feature.orientation == FoldingFeature.Orientation.VERTICAL) "VERTICAL" else "HORIZONTAL")
        out.put("isSeparating", feature.isSeparating)
        out.put("occlusion", if (feature.occlusionType == FoldingFeature.OcclusionType.FULL) "FULL" else "NONE")
        out.put("bounds", css)
        return out
    }

    override fun handleOnDestroy() {
        job?.cancel()
        job = null
    }
}
