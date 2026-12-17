package `in`.thecontrarian.manorama.events

import android.content.Context
import com.google.crypto.tink.KeysetHandle
import com.google.crypto.tink.StreamingAead
import com.google.crypto.tink.integration.android.AndroidKeysetManager
import com.google.crypto.tink.streamingaead.StreamingAeadConfig
import com.google.crypto.tink.streamingaead.StreamingAeadKeyTemplates
import java.io.File
import java.io.InputStream
import java.io.OutputStream

/**
 * P4-1: app-layer authenticated encryption for the event cache. iOS delegates
 * to OS Data Protection; Android needs ciphertext even under `run-as` on an
 * unlocked debug build, so the bytes are encrypted with Tink streaming AEAD
 * (AES256_GCM_HKDF_4KB). The keyset is wrapped by an Android Keystore master
 * key that never leaves the device, so a backup restore to another device
 * cannot read it. Key loss is a disposable-cache event: the keyset is dropped
 * and regenerated, never a crash.
 */
internal class EventCrypto(context: Context) {
    private val appContext = context.applicationContext
    private val streamingAead: StreamingAead? = open() ?: regenerate()

    private fun manager(): AndroidKeysetManager =
        AndroidKeysetManager.Builder()
            .withSharedPref(appContext, KEYSET_NAME, PREFS_NAME)
            .withKeyTemplate(StreamingAeadKeyTemplates.AES256_GCM_HKDF_4KB)
            .withMasterKeyUri(KEYSTORE_URI)
            .build()

    private fun open(): StreamingAead? = try {
        StreamingAeadConfig.register()
        manager().keysetHandle.getPrimitive(StreamingAead::class.java)
    } catch (_: Exception) {
        null
    }

    /** Master key gone (keystore reset, restore) or a corrupt keyset: drop the
     *  wrapped keyset and build a fresh one. The cache it protected is unreadable
     *  and the service treats those files as misses. */
    private fun regenerate(): StreamingAead? = try {
        appContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE).edit().remove(KEYSET_NAME).apply()
        manager().keysetHandle.getPrimitive(StreamingAead::class.java)
    } catch (_: Exception) {
        null
    }

    val available: Boolean get() = streamingAead != null

    /** Wraps [out] in an encrypting stream; the caller owns and closes both. */
    fun encryptingStream(out: OutputStream): OutputStream {
        val aead = streamingAead ?: error("Event encryption key is unavailable")
        return aead.newEncryptingStream(out, AAD)
    }

    /** Opens a ciphertext file for reading; throws on tamper or key loss. */
    fun decrypt(file: File): InputStream {
        val aead = streamingAead ?: error("Event encryption key is unavailable")
        return aead.newDecryptingStream(file.inputStream(), AAD)
    }

    companion object {
        private const val PREFS_NAME = "manorama_event_keys"
        private const val KEYSET_NAME = "event_keyset"
        private const val KEYSTORE_URI = "android-keystore://manorama_event_master"
        private val AAD = "manorama-event-cache-v1".toByteArray(Charsets.UTF_8)
    }
}