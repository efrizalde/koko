package dev.koko.mobile.receivedfile

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.provider.OpenableColumns
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.io.File
import java.util.UUID

// A file opened or shared into Koko from another app (#1675). The
// intent filters live in plugins/withReceivedFile.js; this module reads
// the file out of the activity intent, copies it to the cache folder
// while the sending app's grant still holds, and hands the copy to
// JavaScript. The received-file screen attaches it through the same
// staging path as a picked file and deletes the copy either way.
// Reading consumes the intent, so a relaunch never receives it twice.
class KokoReceivedFileModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("KokoReceivedFile")

    Events("onReceivedFile")

    Function("takeReceivedFile") {
      takeReceivedFile()
    }
  }

  private fun takeReceivedFile() {
    val activity = appContext.currentActivity ?: return
    val context = appContext.reactContext ?: return
    val intent = activity.intent ?: return
    val uri = sharedUri(intent) ?: return
    // Consume before copying: whatever happens next, this delivery
    // does not come back on rotation, foreground, or relaunch.
    activity.intent = Intent()
    val reportedType = intent.type
    Thread {
      val file = copy(context, uri, reportedType)
      if (file != null) {
        Handler(Looper.getMainLooper()).post {
          sendEvent("onReceivedFile", file)
        }
      }
    }.start()
  }

  private fun sharedUri(intent: Intent): Uri? =
    when (intent.action) {
      Intent.ACTION_SEND ->
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
          intent.getParcelableExtra(Intent.EXTRA_STREAM, Uri::class.java)
        } else {
          @Suppress("DEPRECATION")
          intent.getParcelableExtra<Uri>(Intent.EXTRA_STREAM)
        }
      Intent.ACTION_VIEW -> intent.data
      else -> null
    }

  private fun copy(context: Context, uri: Uri, reportedType: String?): Bundle? {
    return try {
      val resolver = context.contentResolver
      var name: String? = null
      var size: Long? = null
      resolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE), null, null, null)
        ?.use { cursor ->
          if (cursor.moveToFirst()) {
            name = cursor.getString(0)
            if (!cursor.isNull(1)) {
              size = cursor.getLong(1)
            }
          }
        }
      val fileName = (name ?: uri.lastPathSegment ?: "Received file")
        .substringAfterLast('/')
        .ifEmpty { "Received file" }
      val folder = File(context.cacheDir, "koko-received").apply { mkdirs() }
      val destination = File(folder, "${UUID.randomUUID()}-$fileName")
      val input = resolver.openInputStream(uri) ?: return null
      input.use { stream ->
        destination.outputStream().use { stream.copyTo(it) }
      }
      Bundle().apply {
        putString("uri", Uri.fromFile(destination).toString())
        putString("name", fileName)
        putDouble("size", (size ?: destination.length()).toDouble())
        (resolver.getType(uri) ?: reportedType)?.let { putString("mimeType", it) }
      }
    } catch (error: Exception) {
      null
    }
  }
}
