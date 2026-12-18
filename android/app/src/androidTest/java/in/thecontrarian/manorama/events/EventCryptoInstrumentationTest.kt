package `in`.thecontrarian.manorama.events

import android.content.Context
import android.graphics.Bitmap
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import java.io.ByteArrayOutputStream
import java.io.File
import java.security.KeyStore
import java.util.UUID
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import org.junit.runner.RunWith

/** P4-1: the event cache is authenticated ciphertext on disk. Proves the
 *  write/read round-trip, that no image magic survives, that a tampered byte
 *  fails to decrypt, and that a lost Keystore master key regenerates silently
 *  while the old cache reads as a miss. */
@RunWith(AndroidJUnit4::class)
class EventCryptoInstrumentationTest {
    private val context: Context = InstrumentationRegistry.getInstrumentation().targetContext

    private fun jpegBytes(): ByteArray {
        val bitmap = Bitmap.createBitmap(64, 32, Bitmap.Config.ARGB_8888)
        val out = ByteArrayOutputStream()
        bitmap.compress(Bitmap.CompressFormat.JPEG, 90, out)
        bitmap.recycle()
        return out.toByteArray()
    }

    private fun encryptedFile(plain: ByteArray): File {
        val file = File(context.cacheDir, "event-crypto-${UUID.randomUUID()}.bin")
        val crypto = EventCrypto.current(context)
        assertTrue("encryption key must be available", crypto.available)
        file.outputStream().use { fileOut ->
            crypto.encryptingStream(fileOut).use { it.write(plain) }
        }
        return file
    }

    @Test
    fun round_trips_and_leaves_no_image_magic_on_disk() {
        val plain = jpegBytes()
        assertTrue(plain[0] == 0xFF.toByte() && plain[1] == 0xD8.toByte()) // sanity: source is JPEG
        val file = encryptedFile(plain)
        try {
            val raw = file.readBytes()
            val jpeg = raw[0] == 0xFF.toByte() && raw[1] == 0xD8.toByte() && raw[2] == 0xFF.toByte()
            val png = raw[0] == 0x89.toByte() && raw[1] == 0x50.toByte()
            assertFalse("ciphertext must not start with JPEG magic", jpeg)
            assertFalse("ciphertext must not start with PNG magic", png)
            val decrypted = EventCrypto.current(context).decrypt(file).use { it.readBytes() }
            assertArrayEquals(plain, decrypted)
        } finally {
            file.delete()
        }
    }

    @Test
    fun a_tampered_byte_fails_to_decrypt() {
        val file = encryptedFile(jpegBytes())
        try {
            val raw = file.readBytes()
            raw[raw.size / 2] = (raw[raw.size / 2].toInt() xor 0x01).toByte()
            file.writeBytes(raw)
            try {
                EventCrypto.current(context).decrypt(file).use { it.readBytes() }
                fail("a modified ciphertext byte must fail authentication")
            } catch (_: Exception) {
                // expected: GCM tag mismatch
            }
        } finally {
            file.delete()
        }
    }

    @Test
    fun transient_errors_do_not_qualify_for_keyset_deletion() {
        assertFalse(EventCrypto.isUndecryptableKeyset(java.io.IOException("temporarily unavailable")))
        assertFalse(EventCrypto.isUndecryptableKeyset(java.security.GeneralSecurityException("temporarily unavailable")))
        assertFalse(EventCrypto.isUndecryptableKeyset(java.security.GeneralSecurityException("cannot decrypt keyset", java.io.IOException())))
        assertTrue(EventCrypto.isUndecryptableKeyset(javax.crypto.AEADBadTagException()))
    }

    @Test
    fun key_loss_regenerates_and_the_old_cache_is_a_miss() {
        val file = encryptedFile(jpegBytes())
        try {
            // Simulate a keystore reset / restore without the master key.
            val keyStore = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
            val preferences = context.getSharedPreferences("manorama_event_keys", Context.MODE_PRIVATE)
            val stored = preferences.getString("event_keyset", null)
            keyStore.deleteEntry("manorama_event_master")
            org.junit.Assert.assertEquals(stored, preferences.getString("event_keyset", null))
            EventCrypto.invalidate(EventCrypto.current(context))
            val reborn = EventCrypto.current(context)
            assertTrue("a fresh key must regenerate after key loss", reborn.available)
            try {
                reborn.decrypt(file).use { it.readBytes() }
                fail("the old cache must be unreadable under the new key")
            } catch (_: Exception) {
                // expected: disposable cache miss
            }
            // The new key round-trips new bytes.
            val plain = jpegBytes()
            val next = File(context.cacheDir, "event-crypto-${UUID.randomUUID()}.bin")
            try {
                next.outputStream().use { fileOut -> reborn.encryptingStream(fileOut).use { it.write(plain) } }
                assertArrayEquals(plain, reborn.decrypt(next).use { it.readBytes() })
            } finally {
                next.delete()
            }
        } finally {
            file.delete()
        }
    }
}