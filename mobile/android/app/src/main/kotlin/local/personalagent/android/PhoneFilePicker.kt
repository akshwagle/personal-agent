package local.personalagent.android

import android.app.Activity
import android.content.ActivityNotFoundException
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.CancellationSignal
import android.os.Process
import android.provider.DocumentsContract
import android.provider.OpenableColumns
import android.webkit.ValueCallback
import android.webkit.WebView
import android.widget.Toast

private val pickerCodes = 0x5000..0x7fff
internal const val maxPhoneFileBytes = 50L * 1024 * 1024

/** One pending picker result, including while its provider supplies metadata. */
internal class PhoneFilePickRequest<T>(nextCode: Int = pickerCodes.first) {
    class Ticket<T>(val code: Int, val context: T)

    var nextCode = nextCode.takeIf { it in pickerCodes } ?: pickerCodes.first
        private set
    private var pending: Ticket<T>? = null
    private var resultReceived = false

    fun begin(context: T): Ticket<T>? {
        if (pending != null) return null
        val ticket = Ticket(nextCode, context)
        nextCode = if (nextCode == pickerCodes.last) pickerCodes.first else nextCode + 1
        pending = ticket
        resultReceived = false
        return ticket
    }

    fun receive(code: Int): Ticket<T>? {
        val ticket = pending?.takeIf { it.code == code && !resultReceived } ?: return null
        resultReceived = true
        return ticket
    }

    fun finish(ticket: Ticket<T>): Boolean {
        if (pending !== ticket) return false
        pending = null
        return true
    }

    fun cancel(): Ticket<T>? = pending.also { pending = null }
}

internal fun phoneFileSizeAllowed(reported: Long?) = reported == null || reported in 0..maxPhoneFileBytes

/** The asset page receives one transient document URI, tied to the requesting page and pairing. */
internal class PhoneFilePicker(private val activity: Activity, nextCode: Int, private val pairing: (WebView) -> Long?) {
    private class Selection(val view: WebView, val generation: Long, val callback: ValueCallback<Array<Uri>>) {
        val page = view.url
        val signal = CancellationSignal()
    }

    private val requests = PhoneFilePickRequest<Selection>(nextCode)
    val nextCode get() = requests.nextCode

    @Suppress("DEPRECATION")
    fun open(view: WebView, callback: ValueCallback<Array<Uri>>): Boolean {
        val generation = pairing(view) ?: return false
        val ticket = requests.begin(Selection(view, generation, callback)) ?: return false
        val intent = Intent(Intent.ACTION_OPEN_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE).setType("*/*")
            .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        try {
            activity.startActivityForResult(intent, ticket.code)
        } catch (_: ActivityNotFoundException) {
            finish(ticket, null, "No document picker is available.")
        } catch (_: SecurityException) {
            finish(ticket, null, "Android could not open the document picker.")
        }
        return true
    }

    fun cancel() {
        val selection = requests.cancel()?.context ?: return
        selection.signal.cancel()
        selection.callback.onReceiveValue(null)
    }

    fun result(code: Int, result: Int, data: Intent?): Boolean {
        if (code !in pickerCodes) return false
        val ticket = requests.receive(code) ?: return true
        if (result != Activity.RESULT_OK || !current(ticket.context)) {
            finish(ticket, null)
            return true
        }
        val uri = resultUri(data)
        if (uri == null || !permitted(uri)) {
            finish(ticket, null, "Choose one readable file from the Android document picker.")
            return true
        }
        // Some document providers perform work when asked for metadata. Keep it off the UI thread.
        Thread {
            val size = reportedSize(uri, ticket.context.signal)
            activity.runOnUiThread {
                when {
                    !phoneFileSizeAllowed(size) -> finish(ticket, null, "Choose a file no larger than 50 MiB.")
                    !permitted(uri) -> finish(ticket, null, "The selected file is no longer available.")
                    else -> finish(ticket, uri)
                }
            }
        }.start()
        return true
    }

    private fun current(selection: Selection): Boolean = pairing(selection.view) == selection.generation && selection.view.url == selection.page

    private fun finish(ticket: PhoneFilePickRequest.Ticket<Selection>, uri: Uri?, error: String? = null) {
        if (!requests.finish(ticket)) return
        val selection = ticket.context
        val current = current(selection)
        selection.callback.onReceiveValue(uri?.takeIf { current }?.let { arrayOf(it) })
        if (current && error != null) Toast.makeText(activity, error, Toast.LENGTH_LONG).show()
    }

    private fun resultUri(data: Intent?): Uri? {
        val clip = data?.clipData ?: return data?.data
        if (clip.itemCount != 1) return null
        val uri = clip.getItemAt(0).uri ?: return null
        return uri.takeIf { data.data == null || data.data == uri }
    }

    private fun permitted(uri: Uri): Boolean {
        val authority = uri.authority ?: return false
        if (uri.scheme != "content" || !uri.isHierarchical || '@' in authority) return false
        val provider = activity.packageManager.resolveContentProvider(authority, 0)
        return provider?.applicationInfo?.uid != Process.myUid() && DocumentsContract.isDocumentUri(activity, uri) &&
            activity.checkUriPermission(uri, Process.myPid(), Process.myUid(), Intent.FLAG_GRANT_READ_URI_PERMISSION) == PackageManager.PERMISSION_GRANTED
    }

    private fun reportedSize(uri: Uri, signal: CancellationSignal): Long? = try {
        activity.contentResolver.query(uri, arrayOf(OpenableColumns.SIZE), null, null, null, signal)?.use { cursor ->
            val column = cursor.getColumnIndex(OpenableColumns.SIZE)
            if (column >= 0 && cursor.moveToFirst() && !cursor.isNull(column)) cursor.getLong(column).takeIf { it >= 0 } else null
        }
    } catch (_: RuntimeException) { null }
}
