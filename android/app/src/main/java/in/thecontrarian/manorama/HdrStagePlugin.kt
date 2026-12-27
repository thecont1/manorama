package `in`.thecontrarian.manorama

import android.animation.Animator
import android.animation.AnimatorListenerAdapter
import android.animation.ValueAnimator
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
import android.view.animation.AccelerateDecelerateInterpolator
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
import java.util.concurrent.FutureTask

/**
 * Spike B (P2-3): the WebView on this device clamps Ultra HDR to SDR, so the
 * settled active photograph is shown in a native ImageView placed behind a
 * transparent WebView. The original bytes are fetched exactly as the viewer
 * fetches them (Worker proxy URL + bearer), decoded once, never re-encoded,
 * never persisted. With a gain map (Android 14+) the window goes HDR.
 *
 * Brightness never jumps. The photograph arrives at standard range, where
 * it is indistinguishable from the web copy it replaces, and eases up to
 * its full range from there; a planned return to web pixels eases down
 * first. While it is on the native surface it follows its web twin, so a
 * photograph in motion keeps the brightness it had at rest. The ramps need
 * Window.setDesiredHdrHeadroom (Android 15+); older devices switch at once.
 */
@CapacitorPlugin(name = "HdrStage")
class HdrStagePlugin : Plugin() {
    // A show waits here for its bytes, then decodes. Downloads run apart,
    // so a photograph already fetched is never queued behind one that is not.
    private val worker = Executors.newCachedThreadPool()
    private val downloads = Executors.newFixedThreadPool(2)
    // Fetching ahead has its own single lane, so it can never take a slot
    // from the photograph actually on screen.
    private val ahead = Executors.newSingleThreadExecutor()
    private val decodeLock = Any()
    private val main = Handler(Looper.getMainLooper())
    private var image: ImageView? = null
    private var groundView: View? = null
    private var bitmap: Bitmap? = null
    private var savedColorMode = ActivityInfo.COLOR_MODE_DEFAULT
    private var colorModeChanged = false
    // Where the photograph was shown, in CSS px, so a move is a translation.
    private var shownX = 0.0
    private var shownY = 0.0
    private var headroom = 1f
    private var headroomAnimator: ValueAnimator? = null
    @Volatile private var generation = 0
    // The WebView already fetched these bytes and cannot share them. Keep
    // the photograph in view and its neighbours, so stepping to the next one
    // decodes at once instead of downloading again. Memory only, never disk.
    private val byteCache = LinkedHashMap<String, ByteArray>(8, 0.75f, true)
    private val fetching = HashMap<String, FutureTask<ByteArray>>()
    // Files already seen to carry no gain map: never fetched a second time.
    private val plain = object : LinkedHashMap<String, Boolean>(64, 0.75f, true) {
        override fun removeEldestEntry(eldest: MutableMap.MutableEntry<String, Boolean>?) = size > 512
    }

    /** The original bytes: from memory, from a download already under way,
     *  or from a new one. Blocks the calling thread until they are here.
     *  A photograph on screen never waits its turn behind fetching ahead:
     *  its task is offered to the foreground lane as well. A task runs once,
     *  so whichever lane reaches it second finds nothing to do. */
    private fun bytesFor(url: String, headers: JSObject, early: Boolean = false): ByteArray {
        val download = synchronized(byteCache) {
            byteCache[url]?.let { return it }
            fetching.getOrPut(url) {
                FutureTask<ByteArray> {
                    try {
                        fetch(url, headers).also { bytes ->
                            synchronized(byteCache) {
                                byteCache[url] = bytes
                                // Least recently used first, down to the budget; the newest always stays.
                                val eldest = byteCache.entries.iterator()
                                var held = byteCache.values.sumOf { it.size.toLong() }
                                while ((held > CACHE_BYTES || byteCache.size > CACHE_FILES) && byteCache.size > 1 && eldest.hasNext()) {
                                    held -= eldest.next().value.size
                                    eldest.remove()
                                }
                            }
                        }
                    } finally { synchronized(byteCache) { fetching.remove(url) } }
                }.also { if (early) ahead.execute(it) }
            }.also { if (!early) downloads.execute(it) }
        }
        return download.get()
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
        if (synchronized(byteCache) { plain.containsKey(url) }) {
            // Known to carry no gain map: the web copy is already the photograph.
            main.post {
                if (token != generation) { call.reject("superseded"); return@post }
                clear()
                val out = JSObject()
                out.put("gainMap", false)
                call.resolve(out)
            }
            return
        }
        worker.execute {
            var decoded: Bitmap? = null
            try {
                val bytes = bytesFor(url, headers)
                // The gallery moved on while these arrived; they stay in
                // memory for a return, and nothing is decoded for a show
                // nobody is waiting on.
                if (token != generation) { main.post { call.reject("superseded") }; return@execute }
                val source = ImageDecoder.createSource(java.nio.ByteBuffer.wrap(bytes))
                decoded = synchronized(decodeLock) { ImageDecoder.decodeBitmap(source) { decoder, info, _ ->
                    decoder.allocator = ImageDecoder.ALLOCATOR_SOFTWARE
                    decoder.isMutableRequired = false
                    // Cap to the displayed pixel box so a huge original never
                    // exceeds the framework's bitmap budget; the gain map is
                    // scaled with the base and stays compatible.
                    val maxW = Math.max(1, (width * density).toInt())
                    val maxH = Math.max(1, (height * density).toInt())
                    val scale = minOf(maxW.toFloat() / info.size.width, maxH.toFloat() / info.size.height, 1f)
                    if (scale < 1f) decoder.setTargetSize(Math.max(1, (info.size.width * scale).toInt()), Math.max(1, (info.size.height * scale).toInt()))
                } }
                val bitmap = decoded
                val gainMap = Build.VERSION.SDK_INT >= 34 && bitmap.hasGainmap()
                if (!gainMap) synchronized(byteCache) { plain[url] = true; byteCache.remove(url) }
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

    /** Fetch the neighbours' bytes ahead of the step that will want them, so
     *  a photograph reaches its full range as it settles rather than seconds
     *  later. The caller decides whether the connection can afford it. */
    @PluginMethod
    fun prepare(call: PluginCall) {
        val urls = call.getArray("urls")
        val headers = call.getObject("headers") ?: JSObject()
        if (urls != null && Build.VERSION.SDK_INT >= 34) {
            for (i in 0 until minOf(urls.length(), 2)) {
                val url = urls.optString(i)
                if (url.isNullOrEmpty() || synchronized(byteCache) { plain.containsKey(url) || byteCache.containsKey(url) || fetching.containsKey(url) }) continue
                worker.execute { try { bytesFor(url, headers, early = true) } catch (_: Throwable) { /* the show will ask again */ } }
            }
        }
        call.resolve()
    }

    /** Slide the shown photograph to where its web twin now is. */
    @PluginMethod
    fun move(call: PluginCall) {
        val x = call.getDouble("x")
        val y = call.getDouble("y")
        if (x == null || y == null) { call.reject("position required"); return }
        main.post {
            val view = image
            val density = host()?.resources?.displayMetrics?.density
            if (view != null && density != null) {
                view.translationX = ((x - shownX) * density).toFloat()
                view.translationY = ((y - shownY) * density).toFloat()
            }
            call.resolve()
        }
    }

    /** Ease back to standard range and say when it is there. */
    @PluginMethod
    fun dim(call: PluginCall) {
        main.post {
            if (image == null) { call.resolve(); return@post }
            rampHeadroom(1f, DIM_MILLIS) { call.resolve() }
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
        shownX = x
        shownY = y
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
        // Enter HDR at standard range, then ease up: the swap from web
        // pixels is invisible and the brightness arrives as a ramp.
        setHeadroom(1f)
        if (!colorModeChanged && Build.VERSION.SDK_INT >= 26) {
            savedColorMode = act.window.colorMode
            act.window.colorMode = ActivityInfo.COLOR_MODE_HDR
            colorModeChanged = true
        }
        rampHeadroom(fullHeadroom(decoded), BRIGHTEN_MILLIS)
        return true
    }

    /** The range this photograph asks for, within what the panel can give. */
    private fun fullHeadroom(decoded: Bitmap): Float {
        if (Build.VERSION.SDK_INT < 34) return 1f
        val wanted = decoded.gainmap?.displayRatioForFullHdr ?: return 1f
        val panel = if (Build.VERSION.SDK_INT >= 36) host()?.display?.highestHdrSdrRatio ?: wanted else wanted
        return minOf(wanted, panel).coerceIn(1f, 10000f)
    }

    private fun setHeadroom(value: Float) {
        headroom = value
        if (Build.VERSION.SDK_INT >= 35) host()?.window?.desiredHdrHeadroom = value
    }

    /** Brightness is perceived in ratios, so the ramp runs in log space. */
    private fun rampHeadroom(to: Float, millis: Long, done: (() -> Unit)? = null) {
        headroomAnimator?.cancel()
        headroomAnimator = null
        val from = headroom
        if (Build.VERSION.SDK_INT < 35 || host() == null || Math.abs(to - from) < 0.01f) {
            setHeadroom(to)
            done?.invoke()
            return
        }
        val logFrom = Math.log(from.toDouble())
        val logTo = Math.log(to.toDouble())
        val animator = ValueAnimator.ofFloat(0f, 1f)
        animator.duration = millis
        animator.interpolator = AccelerateDecelerateInterpolator()
        animator.addUpdateListener { setHeadroom(Math.exp(logFrom + (logTo - logFrom) * (it.animatedValue as Float)).toFloat()) }
        animator.addListener(object : AnimatorListenerAdapter() {
            // Fires for a cancelled ramp too, so a caller is never left waiting.
            override fun onAnimationEnd(animation: Animator) { done?.invoke() }
        })
        headroomAnimator = animator
        animator.start()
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
        headroomAnimator?.cancel()
        headroomAnimator = null
        if (act != null) {
            // Between photographs the window stays in HDR at standard range,
            // so the next one ramps from the same place this one left.
            if (keepMode) setHeadroom(1f)
            if (!keepMode && colorModeChanged && Build.VERSION.SDK_INT >= 26) {
                act.window.colorMode = savedColorMode
                colorModeChanged = false
                headroom = 1f
                // 0 hands the choice of headroom back to the system.
                if (Build.VERSION.SDK_INT >= 35) act.window.desiredHdrHeadroom = 0f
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

    private companion object {
        const val BRIGHTEN_MILLIS = 700L
        const val DIM_MILLIS = 180L
        const val CACHE_FILES = 4
        const val CACHE_BYTES = 72L * 1024 * 1024
    }

    override fun handleOnDestroy() {
        generation++
        main.post { clear() }
        worker.shutdownNow()
        downloads.shutdownNow()
        ahead.shutdownNow()
    }
}
