package `in`.thecontrarian.manorama

import android.app.Activity
import android.content.pm.ActivityInfo
import android.graphics.Bitmap
import android.graphics.Color
import android.graphics.ImageDecoder
import android.graphics.drawable.BitmapDrawable
import android.graphics.BitmapFactory
import android.graphics.BitmapShader
import android.graphics.Canvas
import android.graphics.Matrix
import android.graphics.Paint
import android.graphics.Shader
import android.view.View
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.view.ViewGroup
import android.webkit.WebView
import android.widget.FrameLayout
import android.widget.ImageView
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.Executors

/**
 * Spike B (P2-3): the WebView on this device clamps Ultra HDR to SDR, so the
 * settled active photograph is shown in a native ImageView placed behind a
 * transparent WebView. The original bytes are fetched exactly as the viewer
 * fetches them (Worker proxy URL + bearer), decoded once, never re-encoded,
 * never persisted. With a gain map (Android 14+) the window goes HDR; the
 * platform's own HDR boost control is left to do whatever it does.
 */
@CapacitorPlugin(name = "HdrStage")
class HdrStagePlugin : Plugin() {
    private val worker = Executors.newSingleThreadExecutor()
    private val main = Handler(Looper.getMainLooper())
    private var image: ImageView? = null
    private var groundView: View? = null
    private var bitmap: Bitmap? = null
    private var savedColorMode = ActivityInfo.COLOR_MODE_DEFAULT
    private var colorModeChanged = false
    @Volatile private var generation = 0
    // The WebView already fetched these bytes; keep the last two so a
    // re-engage after a pan decodes instead of downloading again.
    private val byteCache = object : LinkedHashMap<String, ByteArray>(4, 0.75f, true) {
        override fun removeEldestEntry(eldest: MutableMap.MutableEntry<String, ByteArray>?) = size > 2
    }

    private fun host(): Activity? = if (bridge != null) activity else null

    @PluginMethod
    fun capabilities(call: PluginCall) {
        val display = host()?.display
        val hdrTypes = if (Build.VERSION.SDK_INT >= 26) display?.hdrCapabilities?.supportedHdrTypes?.isNotEmpty() == true else false
        val out = JSObject()
        out.put("hdrDisplay", hdrTypes)
        out.put("gainMapSupported", Build.VERSION.SDK_INT >= 34)
        out.put("apiLevel", Build.VERSION.SDK_INT)
        call.resolve(out)
    }

    @PluginMethod
    fun show(call: PluginCall) {
        val url = call.getString("url")
        if (url == null) { call.reject("url required"); return }
        val x = call.getDouble("x") ?: 0.0
        val y = call.getDouble("y") ?: 0.0
        val width = call.getDouble("width") ?: 0.0
        val height = call.getDouble("height") ?: 0.0
        if (width <= 0 || height <= 0) { call.reject("rect required"); return }
        val headers = call.getObject("headers") ?: JSObject()
        val ground = call.getString("ground")
        val token = ++generation
        val density = host()?.resources?.displayMetrics?.density ?: 1f
        worker.execute {
            var decoded: Bitmap? = null
            try {
                val bytes = synchronized(byteCache) { byteCache[url] } ?: fetch(url, headers).also { synchronized(byteCache) { byteCache[url] = it } }
                val source = ImageDecoder.createSource(java.nio.ByteBuffer.wrap(bytes))
                decoded = ImageDecoder.decodeBitmap(source) { decoder, info, _ ->
                    decoder.allocator = ImageDecoder.ALLOCATOR_SOFTWARE
                    decoder.isMutableRequired = false
                    // Cap to the displayed pixel box so a huge original never
                    // exceeds the framework's bitmap budget; the gain map is
                    // scaled with the base and stays compatible.
                    val maxW = Math.max(1, (width * density).toInt())
                    val maxH = Math.max(1, (height * density).toInt())
                    val scale = minOf(maxW.toFloat() / info.size.width, maxH.toFloat() / info.size.height, 1f)
                    if (scale < 1f) decoder.setTargetSize(Math.max(1, (info.size.width * scale).toInt()), Math.max(1, (info.size.height * scale).toInt()))
                }
                val bitmap = decoded
                val gainMap = Build.VERSION.SDK_INT >= 34 && bitmap.hasGainmap()
                main.post {
                    if (token != generation) { bitmap.recycle(); call.reject("superseded"); return@post }
                    val out = JSObject()
                    out.put("gainMap", gainMap)
                    out.put("width", bitmap.width)
                    out.put("height", bitmap.height)
                    // An SDR decode never needs a native layer, even for one frame.
                    if (!gainMap) { bitmap.recycle(); clear(); call.resolve(out); return@post }
                    val shown = try { present(bitmap, x, y, width, height, ground) } catch (t: Throwable) { bitmap.recycle(); call.reject("hdr stage failed: ${t.message}"); return@post }
                    if (!shown) { bitmap.recycle(); call.reject("hdr stage unavailable"); return@post }
                    call.resolve(out)
                }
            } catch (t: Throwable) {
                decoded?.recycle()
                main.post { call.reject("hdr stage failed: ${t.message}") }
            }
        }
    }

    @PluginMethod
    fun hide(call: PluginCall) {
        val token = ++generation
        val moving = call.getBoolean("moving", false) == true
        main.post {
            val web = bridge?.webView
            val old = image
            if (!moving || old == null || web == null || !web.isAttachedToWindow) {
                clear()
            } else {
                // A JS class change is not a painted frame. Keep the native
                // image behind the WebView until its replacement can draw.
                web.postVisualStateCallback(token.toLong(), object : WebView.VisualStateCallback() {
                    override fun onComplete(requestId: Long) {
                        web.postOnAnimation {
                            if (image === old) clear(keepMode = true)
                        }
                    }
                })
                // Also retire the mode if scrolling ends on a video, the end
                // card or a suspended WebView with no next decode.
                main.postDelayed({ if (token == generation) clear() }, 1500L)
            }
            call.resolve()
        }
    }

    private fun fetch(url: String, headers: JSObject): ByteArray {
        val parsed = URL(url)
        if (parsed.protocol == "file") return parsed.openStream().use { it.readBytes() }
        val connection = parsed.openConnection() as HttpURLConnection
        connection.instanceFollowRedirects = true
        connection.connectTimeout = 30000
        connection.readTimeout = 60000
        for (key in headers.keys()) connection.setRequestProperty(key, headers.getString(key))
        try {
            if (connection.responseCode !in 200..299) throw IllegalStateException("HTTP ${connection.responseCode}")
            return connection.inputStream.use { it.readBytes() }
        } finally { connection.disconnect() }
    }

    private fun present(decoded: Bitmap, x: Double, y: Double, width: Double, height: Double, ground: String?): Boolean {
        val act: Activity = host() ?: return false
        val webView = bridge.webView ?: return false
        val parent = webView.parent as? ViewGroup ?: return false
        clear(keepMode = true)
        bitmap = decoded
        val density = act.resources.displayMetrics.density
        // Fit whole inside the rect, never enlarged past real resolution.
        val scale = minOf(width / decoded.width, height / decoded.height, 1.0)
        val w = (decoded.width * scale * density).toInt()
        val h = (decoded.height * scale * density).toInt()
        // Margins live in the parent's coordinate space: the WebView's own
        // left/top within it, not its screen position.
        val left = (webView.left + (x + (width - decoded.width * scale) / 2) * density).toInt()
        val top = (webView.top + (y + (height - decoded.height * scale) / 2) * density).toInt()
        val groundLayer = GroundView(act, ground, density)
        parent.addView(groundLayer, 0, FrameLayout.LayoutParams(FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT))
        groundView = groundLayer
        val view = ImageView(act)
        view.setImageDrawable(BitmapDrawable(act.resources, decoded))
        view.scaleType = ImageView.ScaleType.FIT_CENTER
        val params = FrameLayout.LayoutParams(w, h)
        params.leftMargin = left
        params.topMargin = top
        view.layoutParams = params
        // Behind the WebView, above the native ground.
        parent.addView(view, 1, params)
        image = view
        webView.setBackgroundColor(Color.TRANSPARENT)
        if (!colorModeChanged && Build.VERSION.SDK_INT >= 26) {
            savedColorMode = act.window.colorMode
            act.window.colorMode = ActivityInfo.COLOR_MODE_HDR
            colorModeChanged = true
        }
        return true
    }

    private fun clear(keepMode: Boolean = false) {
        val act = host()
        val webView = if (act != null && bridge != null) bridge.webView else null
        image?.let { (it.parent as? ViewGroup)?.removeView(it) }
        image = null
        groundView?.let { (it.parent as? ViewGroup)?.removeView(it) }
        groundView = null
        bitmap?.recycle()
        bitmap = null
        if (act != null) {
            if (!keepMode && colorModeChanged && Build.VERSION.SDK_INT >= 26) {
                act.window.colorMode = savedColorMode
                colorModeChanged = false
            }
            if (!keepMode) {
                val configured = if (bridge != null) bridge.config.backgroundColor else null
                webView?.setBackgroundColor(if (configured != null) Color.parseColor(configured) else Color.WHITE)
            }
        }
    }

    /** The gallery ground the web layer would have painted: the canvas
     *  colour with the approved doodle tile repeated at its 1024 CSS px
     *  size, so the gutters keep the wall while the photo is native. */
    private class GroundView(act: Activity, groundColor: String?, private val density: Float) : View(act) {
        private val paint = Paint()
        private val color = try { Color.parseColor(groundColor ?: "#101010") } catch (_: Throwable) { Color.parseColor("#101010") }
        private val tile: Bitmap? = run {
            val light = Color.luminance(color) > 0.5f
            val id = if (light) R.drawable.hdr_doodle_light else R.drawable.hdr_doodle_dark
            BitmapFactory.decodeResource(act.resources, id)
        }
        init {
            tile?.let {
                val shader = BitmapShader(it, Shader.TileMode.REPEAT, Shader.TileMode.REPEAT)
                shader.setLocalMatrix(Matrix().apply { setScale(density * 0.5f, density * 0.5f) })
                paint.shader = shader
            }
        }
        override fun onDraw(canvas: Canvas) {
            canvas.drawColor(color)
            if (tile != null) canvas.drawRect(0f, 0f, width.toFloat(), height.toFloat(), paint)
        }
    }

    override fun handleOnDestroy() {
        generation++
        main.post { clear() }
        worker.shutdownNow()
    }
}
