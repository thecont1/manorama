package `in`.thecontrarian.manorama.events

import android.content.Context
import android.security.keystore.KeyPermanentlyInvalidatedException
import com.google.crypto.tink.StreamingAead
import com.google.crypto.tink.integration.android.AndroidKeysetManager
import com.google.crypto.tink.streamingaead.StreamingAeadConfig
import com.google.crypto.tink.streamingaead.StreamingAeadKeyTemplates
import java.io.File
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.security.GeneralSecurityException
import javax.crypto.AEADBadTagException

internal class EventCrypto(context: Context) {
    private val appContext = context.applicationContext
    private val streamingAead: StreamingAead? = open()

    private fun manager(): StreamingAead {
        StreamingAeadConfig.register()
        return AndroidKeysetManager.Builder()
            .withSharedPref(appContext, KEYSET_NAME, PREFS_NAME)
            .withKeyTemplate(StreamingAeadKeyTemplates.AES256_GCM_HKDF_4KB)
            .withMasterKeyUri(KEYSTORE_URI)
            .build().keysetHandle.getPrimitive(StreamingAead::class.java)
    }

    private fun open(): StreamingAead? {
        repeat(2) { attempt ->
            try {
                return manager()
            } catch (error: Exception) {
                if (attempt == 1 && (isUndecryptableKeyset(error) || missingMasterKey(error))) return regenerate()
            }
        }
        return null
    }

    private fun missingMasterKey(error: Exception): Boolean {
        if (error !is java.security.InvalidKeyException || generateSequence<Throwable>(error) { it.cause }.any { it is IOException }) return false
        return try {
            val store = java.security.KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
            !store.containsAlias(KEYSTORE_URI.removePrefix("android-keystore://"))
        } catch (_: Exception) { false }
    }

    private fun regenerate(): StreamingAead? {
        val preferences = appContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
        if (!preferences.edit().remove(KEYSET_NAME).commit()) return null
        return try { manager() } catch (_: Exception) { null }
    }

    val available: Boolean get() = streamingAead != null

    fun encryptingStream(out: OutputStream): OutputStream =
        (streamingAead ?: error("Event encryption key is unavailable")).newEncryptingStream(out, AAD)

    fun decrypt(file: File): InputStream {
        val aead = streamingAead ?: error("Event encryption key is unavailable")
        val input = file.inputStream()
        return try { aead.newDecryptingStream(input, AAD) } catch (error: Exception) {
            input.close()
            throw error
        }
    }

    companion object {
        private const val PREFS_NAME = "manorama_event_keys"
        private const val KEYSET_NAME = "event_keyset"
        private const val KEYSTORE_URI = "android-keystore://manorama_event_master"
        private val AAD = "manorama-event-cache-v1".toByteArray(Charsets.UTF_8)
        private var shared: EventCrypto? = null

        @Synchronized
        fun current(context: Context): EventCrypto {
            shared?.let { return it }
            return EventCrypto(context).also { if (it.available) shared = it }
        }

        @Synchronized
        fun invalidate(instance: EventCrypto) {
            if (shared === instance) shared = null
        }

        internal fun isUndecryptableKeyset(error: Exception): Boolean {
            val causes = generateSequence<Throwable>(error) { it.cause }.toList()
            if (causes.any { it is IOException }) return false
            return causes.any {
                it is AEADBadTagException || it is KeyPermanentlyInvalidatedException ||
                    (it is GeneralSecurityException && it.message == "cannot decrypt keyset")
            }
        }
    }
}
