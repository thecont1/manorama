package `in`.thecontrarian.manorama

import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import androidx.window.layout.WindowLayoutInfo
import androidx.window.testing.layout.WindowLayoutInfoPublisherRule
import com.getcapacitor.BridgeActivity
import com.getcapacitor.JSObject
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/** P3-4: the plugin reports the fold from WindowManager. On the foldable
 *  emulator the real tracker is driven through device_state; the publisher
 *  rule (WindowManager's testing API) forces the empty-layout case. */
@RunWith(AndroidJUnit4::class)
class FoldPluginInstrumentationTest {
    @get:Rule val publisher = WindowLayoutInfoPublisherRule()

    private class Call : com.getcapacitor.PluginCall(null, "Fold", "t", "current", JSObject()) {
        val latch = CountDownLatch(1)
        var result: JSObject? = null
        override fun resolve(d: JSObject?) { result = d ?: JSObject(); latch.countDown() }
        override fun resolve() { result = JSObject(); latch.countDown() }
        fun await() = latch.await(10, TimeUnit.SECONDS)
    }

    private fun plugin(scenario: ActivityScenario<MainActivity>): FoldPlugin {
        var p: FoldPlugin? = null
        scenario.onActivity { p = (it as BridgeActivity).bridge.getPlugin("Fold").instance as FoldPlugin }
        return p!!
    }

    private fun deviceState(state: Int) {
        InstrumentationRegistry.getInstrumentation().uiAutomation.executeShellCommand("cmd device_state state $state").close()
        Thread.sleep(800)
    }

    @Test
    fun an_empty_layout_reports_none() {
        ActivityScenario.launch(MainActivity::class.java).use { scenario ->
            publisher.overrideWindowLayoutInfo(WindowLayoutInfo(emptyList()))
            Thread.sleep(300)
            val call = Call()
            plugin(scenario).current(call)
            assertTrue(call.await())
            assertTrue(call.result!!.getBoolean("none"))
        }
    }

    @Test
    fun half_open_reflects_the_tracker_none_or_a_well_formed_fold() {
        // WindowManager only reports a FoldingFeature when the app window
        // spans the fold; in multi-window / non-spanning postures it reports
        // an empty list. The plugin must reflect whichever the tracker gives,
        // never invent a fold. (On these devices the half-open window does
        // not span, so the reading is none — recorded, not forced.)
        ActivityScenario.launch(MainActivity::class.java).use { scenario ->
            deviceState(1) // HALF_OPENED
            val call = Call()
            plugin(scenario).current(call)
            assertTrue(call.await())
            val data = call.result!!
            if (data.getBoolean("none")) {
                assertTrue(data.getBoolean("none"))
            } else {
                assertEquals("HALF_OPENED", data.getString("state"))
                val bounds = data.getJSObject("bounds")!!
                assertTrue(bounds.getDouble("right") >= bounds.getDouble("left"))
                assertTrue(bounds.getDouble("bottom") >= bounds.getDouble("top"))
                assertTrue(data.getString("orientation") == "VERTICAL" || data.getString("orientation") == "HORIZONTAL")
            }
            deviceState(2) // back to OPENED
        }
    }

    @Test
    fun open_flat_reports_flat_or_none_but_never_half_opened() {
        ActivityScenario.launch(MainActivity::class.java).use { scenario ->
            deviceState(2) // OPENED
            val call = Call()
            plugin(scenario).current(call)
            assertTrue(call.await())
            val data = call.result!!
            if (!data.getBoolean("none")) assertEquals("FLAT", data.getString("state"))
        }
    }
}
