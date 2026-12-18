package `in`.thecontrarian.manorama.events

import android.content.Context
import android.graphics.Bitmap
import android.net.Uri
import android.webkit.WebResourceRequest
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import com.getcapacitor.Bridge
import com.getcapacitor.BridgeActivity
import `in`.thecontrarian.manorama.MainActivity
import java.io.File
import java.util.UUID
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith

/** P4-1: the WebView reads the encrypted cache through the shell's
 *  ContentProvider via Capacitor's content handling. Drives the local server
 *  with the exact URL convertFileSrc produces from the reply's srcUrl and
 *  asserts the response is plaintext, while the file on disk stays ciphertext. */
@RunWith(AndroidJUnit4::class)
class EventAssetReadHandlerInstrumentationTest {
    private val context: Context = InstrumentationRegistry.getInstrumentation().targetContext

    private fun request(url: Uri): WebResourceRequest = object : WebResourceRequest {
        override fun getUrl(): Uri = url
        override fun isForMainFrame(): Boolean = true
        override fun isRedirect(): Boolean = false
        override fun hasGesture(): Boolean = false
        override fun getMethod(): String = "GET"
        override fun getRequestHeaders(): Map<String, String> = emptyMap()
    }

    @Test
    fun launch_migration_clears_legacy_thumbnails_only_once() {
        val preferences = context.getSharedPreferences("manorama_event_cache", Context.MODE_PRIVATE)
        preferences.edit().remove("encryption_version").commit()
        val service = EventAssetService(context, MediaStoreSource(context)) { _, _ -> }
        val file = File(context.cacheDir, "event-thumbs/${"a".repeat(64)}.jpg")
        try {
            file.writeBytes(byteArrayOf(0xff.toByte(), 0xd8.toByte(), 0xff.toByte()))
            service.sweepLaunch()
            assertFalse(file.exists())
            val crypto = EventCrypto.current(context)
            file.outputStream().use { out -> crypto.encryptingStream(out).use { it.write(byteArrayOf(1, 2, 3)) } }
            val ciphertext = file.readBytes()
            service.sweepLaunch()
            assertArrayEquals(ciphertext, file.readBytes())
        } finally {
            service.close()
        }
    }

    @Test
    fun provider_invalidates_tampered_thumbnails_but_preserves_original_leases() {
        val service = EventAssetService(context, MediaStoreSource(context)) { _, _ -> }
        try {
            val thumbnail = File(context.cacheDir, "event-thumbs/${"b".repeat(64)}.jpg")
            val directory = File(context.cacheDir, "event-originals/${UUID.randomUUID()}").apply { mkdirs() }
            val original = File(directory, "${UUID.randomUUID()}.jpg")
            for (file in listOf(thumbnail, original)) {
                file.outputStream().use { out -> EventCrypto.current(context).encryptingStream(out).use { it.write(ByteArray(8192)) } }
                val ciphertext = file.readBytes()
                ciphertext[ciphertext.lastIndex] = (ciphertext.last().toInt() xor 1).toByte()
                file.writeBytes(ciphertext)
                val path = file.relativeTo(context.cacheDir).path
                context.contentResolver.openInputStream(Uri.parse("content://${EventAssetService.CONTENT_AUTHORITY}/$path"))!!.use { it.readBytes() }
            }
            assertFalse(thumbnail.exists())
            assertTrue(original.exists())
            thumbnail.outputStream().use { out -> EventCrypto.current(context).encryptingStream(out).use { it.write(byteArrayOf(1, 2, 3)) } }
            assertArrayEquals(byteArrayOf(1, 2, 3), EventCrypto.current(context).decrypt(thumbnail).use { it.readBytes() })
        } finally {
            service.close()
        }
    }

    @Test
    fun the_content_provider_streams_decrypted_plaintext_for_an_event_thumbnail() {
        ActivityScenario.launch(MainActivity::class.java).use { scenario ->
            var bridge: Bridge? = null
            scenario.onActivity { bridge = (it as BridgeActivity).bridge }
            val b = bridge!!
            val service = EventAssetService(context, MediaStoreSource(context)) { _, _ -> }
            try {
                val file = File(context.cacheDir, "event-read-${UUID.randomUUID()}.jpg")
                val bitmap = Bitmap.createBitmap(48, 24, Bitmap.Config.ARGB_8888)
                file.outputStream().use { bitmap.compress(Bitmap.CompressFormat.JPEG, 90, it) }
                bitmap.recycle()
                val bytes = file.readBytes()
                val record = MediaRecord("701", 1_700_000_000.0, null, null, false, file.lastModified() / 1000.0, file.absolutePath, "image/jpeg", file.name, 48, 24, bytes.size.toLong())
                val reply = service.request(listOf("701"), listOf(record), "thumbnail", 1000, false) { error("No network") }.getJSONObject(0)
                val fileUrl = reply.getString("url")
                val srcUrl = reply.getString("srcUrl")
                assertTrue(srcUrl.startsWith("content://in.thecontrarian.manorama.eventassets/event-thumbs/"))
                val onDisk = File(Uri.parse(fileUrl).path!!)
                val raw = onDisk.readBytes()
                assertFalse("disk stays ciphertext", raw[0] == 0xFF.toByte() && raw[1] == 0xD8.toByte())

                // Mirror native convertFileSrc for a content:// URL.
                val converted = Uri.parse("https://${b.host}" + srcUrl.replace("content:/", "/_capacitor_content_"))
                val response = b.localServer.shouldInterceptRequest(request(converted))
                assertNotNull("the content URL must be served by the provider", response)
                val served = response!!.data.use { it.readBytes() }
                val expected = EventCrypto(context).decrypt(onDisk).use { it.readBytes() }
                assertArrayEquals("the WebView receives decrypted plaintext", expected, served)
                assertTrue(served[0] == 0xFF.toByte() && served[1] == 0xD8.toByte())
                service.release(listOf(fileUrl))
                file.delete()
            } finally {
                service.close()
            }
        }
    }
}