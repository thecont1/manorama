package `in`.thecontrarian.manorama.events

import android.content.ContentProvider
import android.content.ContentValues
import android.database.Cursor
import android.net.Uri
import android.os.ParcelFileDescriptor
import java.io.File
import java.io.FileNotFoundException
import java.io.FileOutputStream
import java.io.InputStream

/**
 * P4-1: decrypt-on-read for the encrypted event cache. The WebView loads a
 * content:// lease through Capacitor's content handling; this provider streams
 * plaintext decrypted from the ciphertext on disk, so no plaintext copy is ever
 * written. Read-only, not exported: only the app's own WebView resolves it.
 * A key loss or tampered tag fails to decrypt and surfaces as a missing file
 * (the viewer falls back), never a crash.
 */
class EventAssetProvider : ContentProvider() {
    private lateinit var cache: File

    override fun onCreate(): Boolean {
        val ctx = context ?: return false
        cache = ctx.cacheDir
        return true
    }

    override fun openFile(uri: Uri, mode: String): ParcelFileDescriptor {
        if (mode != "r") throw FileNotFoundException("Read-only event cache")
        val relative = uri.path?.removePrefix("/") ?: throw FileNotFoundException("No path")
        if (!THUMB.matches(relative) && !ORIGINAL.matches(relative)) throw FileNotFoundException("Not an event asset")
        val file = File(cache, relative)
        val canonical = runCatching { file.canonicalFile }.getOrNull() ?: throw FileNotFoundException("Bad path")
        val thumbsRoot = File(cache, "event-thumbs").canonicalFile
        val originalsRoot = File(cache, "event-originals").canonicalFile
        val underThumbs = canonical.path.startsWith(thumbsRoot.path + File.separator)
        val underOriginals = canonical.path.startsWith(originalsRoot.path + File.separator)
        if (!underThumbs && !underOriginals) throw FileNotFoundException("Outside the event cache")
        if (!canonical.isFile) throw FileNotFoundException("Missing event asset")

        val pipe = ParcelFileDescriptor.createPipe()
        val readSide = pipe[0]
        val writeSide = pipe[1]
        val ctx = context!!
        val worker = Thread {
            try {
                val crypto = EventCrypto.current(ctx)
                fun failedRead() {
                    EventCrypto.invalidate(crypto)
                    if (underThumbs) EventAssetService.invalidateThumbnail(ctx, canonical)
                    EventCrypto.current(ctx)
                }
                val input: InputStream = try { crypto.decrypt(canonical) } catch (error: Exception) {
                    failedRead()
                    throw error
                }
                input.use { source ->
                    FileOutputStream(writeSide.fileDescriptor).use { output ->
                        val buffer = ByteArray(DEFAULT_BUFFER_SIZE)
                        while (true) {
                            val count = try { source.read(buffer) } catch (error: Exception) {
                                failedRead()
                                throw error
                            }
                            if (count < 0) break
                            output.write(buffer, 0, count)
                        }
                    }
                }
            } catch (e: Exception) {
                // Tamper or key loss: closing the write side ends the stream;
                // the viewer treats the failed load as a miss.
                android.util.Log.e("EventAssetProvider", "decrypt failed for $canonical", e)
            } finally {
                runCatching { writeSide.close() }
            }
        }
        worker.isDaemon = true
        worker.start()
        return readSide
    }

    override fun getType(uri: Uri): String? = null
    override fun query(uri: Uri, projection: Array<out String>?, selection: String?, selectionArgs: Array<out String>?, sortOrder: String?): Cursor? = null
    override fun insert(uri: Uri, values: ContentValues?): Uri? = throw UnsupportedOperationException("Read-only")
    override fun delete(uri: Uri, selection: String?, selectionArgs: Array<out String>?): Int = 0
    override fun update(uri: Uri, values: ContentValues?, selection: String?, selectionArgs: Array<out String>?): Int = 0

    companion object {
        private val THUMB = Regex("event-thumbs/[0-9a-f]{64}\\.jpg")
        private val ORIGINAL = Regex("event-originals/[0-9a-f-]{36}/[0-9a-f-]{36}\\.[a-zA-Z0-9]+")
    }
}