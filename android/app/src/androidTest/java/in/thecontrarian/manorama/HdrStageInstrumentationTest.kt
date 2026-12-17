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

    /** The bytes are the platform-independent truth: MPF + hdrgm markers. */
    private fun hasGainMapMarkers(file: File): Boolean {
        val bytes = file.readBytes()
        val text = String(bytes, Charsets.ISO_8859_1)
        return text.contains("MPF\u0000") && text.contains("hdrgm:")
    }

    @Test
    fun the_fixtures_carry_and_lack_the_gain_map_markers() {
        assertTrue("Ultra HDR fixture must carry MPF + hdrgm markers", hasGainMapMarkers(hdrFile))
        assertFalse("SDR primary must not carry gain-map markers", hasGainMapMarkers(sdrFile))
    }

    @Test
    fun image_decoder_exposes_the_gain_map_where_the_platform_supports_it() {
        // Recorded: the API 34 emulator's ImageDecoder does NOT expose the
        // gain map (hasGainmap false) even though the symbol exists; the
        // Razr (API 37) does. Gain-map decoding needs a newer media framework
        // than the API 34 system image ships, so the decoder assertion is
        // gated on 35+; the marker test above is the unconditional truth.
        assumeTrue(Build.VERSION.SDK_INT >= 35)
        val hdr = android.graphics.ImageDecoder.decodeBitmap(android.graphics.ImageDecoder.createSource(hdrFile))
        val sdr = android.graphics.ImageDecoder.decodeBitmap(android.graphics.ImageDecoder.createSource(sdrFile))
        assertTrue("Ultra HDR fixture must decode with a gain map here", hdr.hasGainmap())
        assertFalse("SDR primary must not carry a gain map", sdr.hasGainmap())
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
        // Needs a platform whose ImageDecoder exposes the gain map (35+).
        assumeTrue(Build.VERSION.SDK_INT >= 35)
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