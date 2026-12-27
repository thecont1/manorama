package `in`.thecontrarian.manorama

import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import com.getcapacitor.Bridge
import com.getcapacitor.BridgeWebViewClient
import java.io.ByteArrayOutputStream
import java.io.InputStream
import java.net.HttpURLConnection
import java.net.URL

/**
 * Loads the page's photographs once for both of their readers. The WebView
 * cannot share the bytes of an image it has loaded, and originals are served
 * `no-store`, so the native stage used to download each one a second time.
 * Here the app makes the request the page asked for and passes the response
 * through untouched, keeping a copy only of files that carry a gain map.
 */
internal class OriginalTeeClient(bridge: Bridge, private val stage: HdrStagePlugin) : BridgeWebViewClient(bridge) {
    override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? {
        if (!isPhotograph(request)) return super.shouldInterceptRequest(view, request)
        val url = request.url.toString()
        var connection: HttpURLConnection? = null
        return try {
            connection = URL(url).openConnection() as HttpURLConnection
            connection.connectTimeout = 30000
            connection.readTimeout = 60000
            for ((name, value) in request.requestHeaders) connection.setRequestProperty(name, value)
            val status = connection.responseCode
            // Anything but a plain success is the WebView's to ask for and
            // to report, exactly as it would have.
            if (status != 200) { connection.disconnect(); return null }
            val headers = HashMap<String, String>()
            for ((name, values) in connection.headerFields) {
                if (name != null && !name.equals("Transfer-Encoding", true)) headers[name] = values.joinToString(", ")
            }
            val mime = (connection.contentType ?: "application/octet-stream").substringBefore(';').trim()
            val body = stage.tee(url, connection.inputStream, connection.contentLengthLong)
            WebResourceResponse(mime, null, status, "OK", headers, body)
        } catch (_: Exception) {
            connection?.disconnect()
            null
        }
    }

    /** An `<img>` asking the API for a photograph. Thumbnails never carry a
     *  gain map; a fetch, a video or a range request is not an image load. */
    private fun isPhotograph(request: WebResourceRequest): Boolean {
        val url = request.url
        val path = url.path ?: return false
        if (request.method != "GET" || url.scheme != "https" || !path.startsWith("/api/") || path.endsWith("/thumbnail")) return false
        val headers = request.requestHeaders ?: return false
        fun header(name: String) = headers.entries.firstOrNull { it.key.equals(name, true) }?.value
        return header("Range") == null && header("Accept")?.startsWith("image/") == true
    }
}

/** Passes [source] through unchanged. When it has been read to its end,
 *  [done] receives the bytes, or null for a file known to carry no gain map;
 *  a download that was abandoned reports nothing. */
internal class OriginalTee(
    private val source: InputStream,
    private val length: Long,
    private val done: (ByteArray?) -> Unit,
) : InputStream() {
    private var copy: ByteArrayOutputStream? = ByteArrayOutputStream(HEADER_BYTES)
    private var known = false
    private var received = 0L
    private var settled = false

    override fun read(): Int {
        val one = ByteArray(1)
        return if (read(one, 0, 1) < 0) -1 else one[0].toInt() and 0xff
    }

    override fun read(into: ByteArray, offset: Int, count: Int): Int {
        val n = source.read(into, offset, count)
        // Settled before the page is told the file has ended, so by the time
        // it reports the image as loaded the bytes are here.
        if (n < 0) { finish(); return n }
        received += n
        val held = copy ?: return n
        try {
            held.write(into, offset, n)
            if (!known) when (gainMapIn(held.toByteArray())) {
                true -> known = true
                false -> { copy = null; settle(null) }
                null -> if (held.size() > HEADER_LIMIT) copy = null
            }
            if (held.size() > FILE_LIMIT) copy = null
        } catch (_: OutOfMemoryError) { copy = null }
        return n
    }

    override fun available() = source.available()

    override fun close() {
        if (length in 1..received) finish()
        copy = null
        source.close()
    }

    private fun finish() {
        val held = copy ?: return
        copy = null
        try { settle(held.toByteArray()) } catch (_: OutOfMemoryError) { /* the stage will fetch it */ }
    }

    private fun settle(bytes: ByteArray?) {
        if (settled) return
        settled = true
        done(bytes)
    }

    companion object {
        private const val HEADER_BYTES = 128 * 1024
        private const val HEADER_LIMIT = 4 * 1024 * 1024
        private const val FILE_LIMIT = 64 * 1024 * 1024
        // The XMP namespace itself: a file may bind any prefix to it.
        private val MARKERS = listOf("http://ns.adobe.com/hdr-gain-map/", "urn:iso:std:iso:ts:21496:-1").map { it.toByteArray(Charsets.ISO_8859_1) }

        /** Whether a JPEG announces a gain map in its metadata, or null while
         *  there is not enough of it to say. Other formats are left for the
         *  decoder to judge. */
        fun gainMapIn(head: ByteArray): Boolean? {
            if (head.size < 4) return null
            fun at(i: Int) = head[i].toInt() and 0xff
            if (at(0) != 0xff || at(1) != 0xd8) return true
            var i = 2
            while (i + 4 <= head.size) {
                if (at(i) != 0xff) return true // not a shape we know; let the decoder decide
                val marker = at(i + 1)
                if (marker == 0xff) { i++; continue }
                if (marker == 0xda) return false
                val end = i + 2 + (at(i + 2) shl 8 or at(i + 3))
                if (end > head.size) return null
                if (marker in 0xe1..0xe2 && MARKERS.any { contains(head, i + 4, end, it) }) return true
                i = end
            }
            return null
        }

        private fun contains(bytes: ByteArray, from: Int, to: Int, what: ByteArray): Boolean {
            for (start in from..to - what.size) {
                var k = 0
                while (k < what.size && bytes[start + k] == what[k]) k++
                if (k == what.size) return true
            }
            return false
        }
    }
}
