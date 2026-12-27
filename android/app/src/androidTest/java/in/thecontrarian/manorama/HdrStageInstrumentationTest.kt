package `in`.thecontrarian.manorama

import android.content.pm.ActivityInfo
import android.os.Build
import android.view.ViewGroup
import android.widget.ImageView
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import com.getcapacitor.BridgeActivity
import com.getcapacitor.JSObject
import java.io.File
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith

/** Spike B (P2-3): show / hide and the HDR colour-mode switch, on a real
 *  Ultra HDR fixture and its byte-exact SDR primary. */
@RunWith(AndroidJUnit4::class)
class HdrStageInstrumentationTest {
    private lateinit var plugin: HdrStagePlugin
    private lateinit var hdrFile: File
    private lateinit var sdrFile: File

    @Before
    fun setUp() {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        plugin = HdrStagePlugin()
        // The plugin reads activity/bridge from Capacitor; drive the pure
        // pieces through a minimal bridge is out of scope here, so the
        // colour-mode and decode assertions use the plugin's own surface
        // via reflection-free calls where possible.
        hdrFile = copyAsset("hdr-ultrahdr.jpg")
        sdrFile = copyAsset("hdr-sdr.jpg")
    }

    private fun copyAsset(name: String): File {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val out = File(context.filesDir, name)
        InstrumentationRegistry.getInstrumentation().context.assets.open(name).use { input ->
            out.outputStream().use { input.copyTo(it) }
        }
        return out
    }

    @Test
    fun capabilities_report_gain_map_support_on_api_34_plus() {
        val latch = CountDownLatch(1)
        var result: JSObject? = null
        val call = TestCall { result = it; latch.countDown() }
        plugin.capabilities(call)
        assertTrue(latch.await(5, TimeUnit.SECONDS))
        val caps = result!!
        assertEquals(Build.VERSION.SDK_INT, caps.getInteger("apiLevel"))
        assertEquals(Build.VERSION.SDK_INT >= 34, caps.getBoolean("gainMapSupported"))
    }

    @Test
    fun the_ultrahdr_fixture_decodes_with_a_gain_map_and_the_sdr_does_not() {
        // The API-34 emulator's default ImageDecoder drops the gain map (the
        // plugin's software-allocator path keeps it); only assert the bare
        // decode on platforms whose decoder retains it. Runs on the Razr (37).
        assumeTrue(Build.VERSION.SDK_INT >= 35)
        val hdr = android.graphics.ImageDecoder.decodeBitmap(android.graphics.ImageDecoder.createSource(hdrFile))
        val sdr = android.graphics.ImageDecoder.decodeBitmap(android.graphics.ImageDecoder.createSource(sdrFile))
        assertTrue("Ultra HDR fixture must carry a gain map", hdr.hasGainmap())
        assertFalse("SDR primary must not carry a gain map", sdr.hasGainmap())
        assertEquals(4080, hdr.width)
        assertEquals(3072, hdr.height)
        hdr.recycle(); sdr.recycle()
    }

    @Test
    fun apple_heic_decodes_but_image_decoder_drops_the_gain_map() {
        assumeTrue(Build.VERSION.SDK_INT >= 34)
        val file = copyAsset("hdr-apple.heic")
        val bitmap = android.graphics.ImageDecoder.decodeBitmap(android.graphics.ImageDecoder.createSource(file))
        // P2-5 step 1, recorded on the Razr (Android 17): ImageDecoder decodes
        // the Apple Adaptive HDR HEIC to its base image but does NOT expose the
        // gain map. Per the work order the canvas path stays; no transcode.
        assertTrue(bitmap.width > 0 && bitmap.height > 0)
        assertFalse("ImageDecoder does not carry Apple's gain map on this platform", bitmap.hasGainmap())
        bitmap.recycle()
    }

    /** A call that records whichever way it settles. */
    private class SettlingCall : com.getcapacitor.PluginCall(null, "HdrStage", "test", "test", JSObject()) {
        val latch = CountDownLatch(1)
        var resolved: JSObject? = null
        var rejected: String? = null
        override fun resolve(data: JSObject?) { resolved = data ?: JSObject(); latch.countDown() }
        override fun resolve() { resolved = JSObject(); latch.countDown() }
        override fun reject(msg: String?) { rejected = msg; latch.countDown() }
        fun await(): Boolean = latch.await(20, TimeUnit.SECONDS)
    }

    private fun activityPlugin(scenario: ActivityScenario<MainActivity>): HdrStagePlugin {
        var plugin: HdrStagePlugin? = null
        scenario.onActivity { activity ->
            plugin = (activity as BridgeActivity).bridge.getPlugin("HdrStage").instance as HdrStagePlugin
        }
        return plugin!!
    }

    @Test
    fun show_then_hide_restores_color_mode_and_leaves_no_image_view() {
        assumeTrue(Build.VERSION.SDK_INT >= 34)
        ActivityScenario.launch(MainActivity::class.java).use { scenario ->
            val plugin = activityPlugin(scenario)
            var savedMode = 0
            scenario.onActivity { savedMode = it.window.colorMode }
            val show = SettlingCall()
            val data = JSObject()
            data.put("url", "file://" + hdrFile.absolutePath)
            data.put("x", 0.0); data.put("y", 0.0); data.put("width", 400.0); data.put("height", 300.0)
            // Drive through a settling wrapper bound to the same data.
            val settling = object : com.getcapacitor.PluginCall(null, "HdrStage", "show", "show", data) {
                override fun resolve(d: JSObject?) { show.resolve(d) }
                override fun reject(m: String?) { show.reject(m) }
            }
            plugin.show(settling)
            assertTrue("show must settle", show.await())
            assertEquals(null, show.rejected)
            assertTrue(show.resolved!!.getBoolean("gainMap"))
            scenario.onActivity { activity ->
                assertEquals(ActivityInfo.COLOR_MODE_HDR, activity.window.colorMode)
                val content = activity.findViewById<ViewGroup>(android.R.id.content)
                assertTrue(content.childCount > 0)
            }
            val hide = SettlingCall()
            plugin.hide(hide)
            assertTrue(hide.await())
            scenario.onActivity { activity ->
                assertEquals(savedMode, activity.window.colorMode)
                val content = activity.findViewById<ViewGroup>(android.R.id.content)
                var imageViews = 0
                for (i in 0 until content.childCount) if (content.getChildAt(i) is ImageView) imageViews++
                assertEquals(0, imageViews)
            }
        }
    }

    private fun settled(method: String, data: JSObject, run: (com.getcapacitor.PluginCall) -> Unit): SettlingCall {
        val outcome = SettlingCall()
        run(object : com.getcapacitor.PluginCall(null, "HdrStage", method, method, data) {
            override fun resolve(d: JSObject?) { outcome.resolve(d) }
            override fun resolve() { outcome.resolve() }
            override fun reject(m: String?) { outcome.reject(m) }
        })
        assertTrue("$method must settle", outcome.await())
        assertEquals(null, outcome.rejected)
        return outcome
    }

    @Test
    fun the_photograph_follows_its_twin_and_brightness_only_ever_ramps() {
        // Window.desiredHdrHeadroom is the ramp; it arrived with Android 15.
        assumeTrue(Build.VERSION.SDK_INT >= 35)
        ActivityScenario.launch(MainActivity::class.java).use { scenario ->
            val plugin = activityPlugin(scenario)
            val box = JSObject()
            box.put("url", "file://" + hdrFile.absolutePath)
            box.put("x", 20.0); box.put("y", 40.0); box.put("width", 300.0); box.put("height", 200.0)
            settled("show", box) { plugin.show(it) }
            fun photograph(activity: android.app.Activity): ImageView {
                val content = activity.findViewById<ViewGroup>(android.R.id.content)
                val parent = (activity as BridgeActivity).bridge.webView.parent as ViewGroup
                for (i in 0 until parent.childCount) (parent.getChildAt(i) as? ImageView)?.let { return it }
                throw AssertionError("no native photograph among ${content.childCount} children")
            }
            // It arrives at standard range, where the swap cannot be seen.
            var first = 0f
            scenario.onActivity { first = it.window.desiredHdrHeadroom }
            assertTrue("arrives at or just above standard range, was $first", first >= 1f && first < 1.5f)
            Thread.sleep(1000)
            var full = 0f
            scenario.onActivity { full = it.window.desiredHdrHeadroom }
            // The photograph's own range, within what this panel offers: on a
            // standard-range panel that is 1, and the ramp has nowhere to go.
            var expected = 0f
            scenario.onActivity { activity ->
                val file = android.graphics.ImageDecoder.decodeBitmap(android.graphics.ImageDecoder.createSource(hdrFile))
                val panel = if (Build.VERSION.SDK_INT >= 36) activity.display!!.highestHdrSdrRatio else Float.MAX_VALUE
                expected = minOf(file.gainmap!!.displayRatioForFullHdr, panel).coerceAtLeast(1f)
                file.recycle()
            }
            assertEquals("eases up to the photograph's range within the panel's", expected, full, 0.01f)

            val to = JSObject()
            to.put("x", -100.0); to.put("y", 40.0)
            settled("move", to) { plugin.move(it) }
            scenario.onActivity { activity ->
                val density = activity.resources.displayMetrics.density
                assertEquals(-120f * density, photograph(activity).translationX, 0.5f)
                assertEquals(0f, photograph(activity).translationY, 0.5f)
                // Moving costs it nothing.
                assertEquals(full, activity.window.desiredHdrHeadroom, 0.01f)
                assertEquals(ActivityInfo.COLOR_MODE_HDR, activity.window.colorMode)
            }

            settled("dim", JSObject()) { plugin.dim(it) }
            scenario.onActivity { activity ->
                assertEquals(1f, activity.window.desiredHdrHeadroom, 0.01f)
                // Still on screen, still in HDR mode: only the range changed.
                assertNotNull(photograph(activity))
                assertEquals(ActivityInfo.COLOR_MODE_HDR, activity.window.colorMode)
            }
            settled("hide", JSObject()) { plugin.hide(it) }
            scenario.onActivity { assertEquals("the system chooses again", 0f, it.window.desiredHdrHeadroom, 0.01f) }
        }
    }

    @Test
    fun what_the_page_downloads_is_what_the_stage_decodes() {
        assumeTrue(Build.VERSION.SDK_INT >= 34)
        ActivityScenario.launch(MainActivity::class.java).use { scenario ->
            val plugin = activityPlugin(scenario)
            // Unreachable on purpose: a second download could only fail.
            fun url(name: String) = "https://photographs.invalid/$name"
            fun show(name: String): SettlingCall {
                val box = JSObject()
                box.put("url", url(name))
                box.put("x", 0.0); box.put("y", 0.0); box.put("width", 300.0); box.put("height", 200.0)
                val outcome = SettlingCall()
                plugin.show(object : com.getcapacitor.PluginCall(null, "HdrStage", "show", "show", box) {
                    override fun resolve(d: JSObject?) { outcome.resolve(d) }
                    override fun reject(m: String?) { outcome.reject(m) }
                })
                assertTrue("show must settle", outcome.await())
                return outcome
            }
            // The page receives every byte unchanged.
            val hdr = plugin.tee(url("hdr"), hdrFile.inputStream(), -1).use { it.readBytes() }
            assertTrue(hdr.contentEquals(hdrFile.readBytes()))
            assertTrue(show("hdr").resolved!!.getBoolean("gainMap"))
            val sdr = plugin.tee(url("sdr"), sdrFile.inputStream(), -1).use { it.readBytes() }
            assertTrue(sdr.contentEquals(sdrFile.readBytes()))
            assertFalse(show("sdr").resolved!!.getBoolean("gainMap"))
            // A reader that stops at the announced length never sees the end.
            plugin.tee(url("sized"), hdrFile.inputStream(), hdrFile.length()).use { stream ->
                var left = hdrFile.length().toInt()
                val chunk = ByteArray(32768)
                while (left > 0) left -= stream.read(chunk, 0, minOf(chunk.size, left))
            }
            assertTrue(show("sized").resolved!!.getBoolean("gainMap"))
            // Replaced under the same name, in either direction.
            plugin.tee(url("sdr"), hdrFile.inputStream(), -1).use { it.readBytes() }
            assertTrue(show("sdr").resolved!!.getBoolean("gainMap"))
            plugin.tee(url("hdr"), sdrFile.inputStream(), -1).use { it.readBytes() }
            assertFalse(show("hdr").resolved!!.getBoolean("gainMap"))
            // The gain-map namespace counts under any prefix.
            val xmp = "http://ns.adobe.com/xap/1.0/\u0000<x xmlns:g=\"http://ns.adobe.com/hdr-gain-map/1.0/\" g:Version=\"1.0\"/>".toByteArray(Charsets.ISO_8859_1)
            val size = xmp.size + 2
            val head = byteArrayOf(-1, 0xd8.toByte(), -1, 0xe1.toByte(), (size shr 8).toByte(), size.toByte()) + xmp + byteArrayOf(-1, 0xda.toByte(), 0, 2)
            assertEquals(true, OriginalTee.gainMapIn(head))
            // Half a file is not a photograph.
            plugin.tee(url("half"), hdrFile.inputStream(), hdrFile.length()).use { it.read(ByteArray(300_000)) }
            assertNotNull(show("half").rejected)
            settled("hide", JSObject()) { plugin.hide(it) }
        }
    }

    @Test
    fun hiding_immediately_after_show_still_settles_the_show_call() {
        assumeTrue(Build.VERSION.SDK_INT >= 34)
        ActivityScenario.launch(MainActivity::class.java).use { scenario ->
            val plugin = activityPlugin(scenario)
            val data = JSObject()
            data.put("url", "file://" + hdrFile.absolutePath)
            data.put("x", 0.0); data.put("y", 0.0); data.put("width", 400.0); data.put("height", 300.0)
            val show = SettlingCall()
            val settling = object : com.getcapacitor.PluginCall(null, "HdrStage", "show", "show", data) {
                override fun resolve(d: JSObject?) { show.resolve(d) }
                override fun reject(m: String?) { show.reject(m) }
            }
            plugin.show(settling)
            plugin.hide(SettlingCall())
            assertTrue("a superseded show must still settle", show.await())
            assertNotNull(show.rejected)
        }
    }

    @Test
    fun show_without_a_host_does_not_resolve_success() {
        val bare = HdrStagePlugin()
        val data = JSObject()
        data.put("url", "file://" + hdrFile.absolutePath)
        data.put("x", 0.0); data.put("y", 0.0); data.put("width", 400.0); data.put("height", 300.0)
        val call = object : com.getcapacitor.PluginCall(null, "HdrStage", "show", "show", data) {
            val latch = CountDownLatch(1)
            var ok = false
            var err: String? = null
            override fun resolve(d: JSObject?) { ok = true; latch.countDown() }
            override fun reject(m: String?) { err = m; latch.countDown() }
        }
        bare.show(call)
        assertTrue(call.latch.await(20, TimeUnit.SECONDS))
        assertFalse("no host must not resolve success", call.ok)
        assertNotNull(call.err)
    }

    @Test
    fun color_mode_constants_are_the_platform_hdr_pair() {
        assumeTrue(Build.VERSION.SDK_INT >= 26)
        assertNotNull(ActivityInfo.COLOR_MODE_HDR)
        assertTrue(ActivityInfo.COLOR_MODE_HDR != ActivityInfo.COLOR_MODE_DEFAULT)
    }

    /** Minimal PluginCall stand-in capturing resolve/reject. */
    private class TestCall(private val onResolve: (JSObject) -> Unit) : com.getcapacitor.PluginCall(
        null, "HdrStage", "test", "test", JSObject(),
    ) {
        override fun resolve(data: JSObject?) { onResolve(data ?: JSObject()) }
        override fun resolve() { onResolve(JSObject()) }
        override fun reject(msg: String?) { throw AssertionError("rejected: $msg") }
    }
}