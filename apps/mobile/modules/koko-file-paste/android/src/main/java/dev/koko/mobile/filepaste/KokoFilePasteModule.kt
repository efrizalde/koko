package dev.koko.mobile.filepaste

import android.app.Activity
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.provider.OpenableColumns
import android.view.ActionMode
import android.view.KeyEvent
import android.view.Menu
import android.view.MenuItem
import android.view.Window
import android.widget.EditText
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.io.File
import java.util.Collections
import java.util.UUID
import java.util.WeakHashMap

// A file copied in another app pastes into the composer as an attachment.
// React Native's text input has no paste event, and a file paste inserts
// no text, so nothing reaches JavaScript on its own. This module watches
// the one paste the user makes in the focused composer: text pastes and
// image pastes keep the system behavior, a file paste is copied to the
// cache folder and handed to JavaScript, which attaches it through the
// same path as the file picker and deletes the temporary copy.
class KokoFilePasteModule : Module() {
  private var composerFocused = false
  private val wrappedEditors: MutableSet<EditText> =
    Collections.newSetFromMap(WeakHashMap<EditText, Boolean>())
  private var wrappedWindow: Window? = null

  override fun definition() = ModuleDefinition {
    Name("KokoFilePaste")

    Events("onFilePaste")

    Function("setComposerFocused") { focused: Boolean ->
      composerFocused = focused
      if (focused) {
        wrapFocusedEditor()
      }
    }
  }

  private val context: Context?
    get() = appContext.reactContext

  // The composer is the focused editor when JavaScript reports focus, so
  // its paste menu items can be wrapped there. The window wrapper covers
  // a hardware keyboard paste, which never opens that menu.
  private fun wrapFocusedEditor() {
    val activity = appContext.currentActivity ?: return
    activity.runOnUiThread {
      wrapWindow(activity)
      val editor = activity.currentFocus as? EditText ?: return@runOnUiThread
      if (!wrappedEditors.add(editor)) {
        return@runOnUiThread
      }
      editor.customSelectionActionModeCallback =
        PasteCallback(editor.customSelectionActionModeCallback)
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
        editor.customInsertionActionModeCallback =
          PasteCallback(editor.customInsertionActionModeCallback)
      }
    }
  }

  private fun wrapWindow(activity: Activity) {
    val window = activity.window
    if (wrappedWindow === window) {
      return
    }
    wrappedWindow = window
    val original = window.callback
    window.callback = object : Window.Callback by original {
      override fun dispatchKeyEvent(event: KeyEvent): Boolean {
        val pasteKey = event.keyCode == KeyEvent.KEYCODE_PASTE ||
          (event.keyCode == KeyEvent.KEYCODE_V && event.isCtrlPressed)
        if (composerFocused && pasteKey && event.action == KeyEvent.ACTION_DOWN && handlePaste()) {
          return true
        }
        return original.dispatchKeyEvent(event)
      }
    }
  }

  private inner class PasteCallback(
    private val original: ActionMode.Callback?
  ) : ActionMode.Callback {
    override fun onCreateActionMode(mode: ActionMode, menu: Menu): Boolean =
      original?.onCreateActionMode(mode, menu) ?: true

    override fun onPrepareActionMode(mode: ActionMode, menu: Menu): Boolean =
      original?.onPrepareActionMode(mode, menu) ?: false

    override fun onActionItemClicked(mode: ActionMode, item: MenuItem): Boolean {
      if (item.itemId == android.R.id.paste && handlePaste()) {
        mode.finish()
        return true
      }
      return original?.onActionItemClicked(mode, item) ?: false
    }

    override fun onDestroyActionMode(mode: ActionMode) {
      original?.onDestroyActionMode(mode)
    }
  }

  // True when this paste attached files (or tried and reported why not),
  // false when the system paste should run as before. When an app copies
  // text together with a file version of it, the text wins.
  private fun handlePaste(): Boolean {
    val context = context ?: return false
    val clipboard = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
      ?: return false
    val clip = clipboard.primaryClip ?: return false
    if (clip.hasText()) {
      return false
    }
    val uris = clip.fileUris(context)
    if (uris.isEmpty()) {
      return false
    }
    Thread {
      val attached = arrayListOf<Bundle>()
      var failed = 0
      for (uri in uris) {
        val file = copy(context, uri)
        if (file != null) {
          attached.add(file)
        } else {
          failed++
        }
      }
      val payload = Bundle().apply {
        putParcelableArrayList("files", attached)
        if (failed > 0) {
          putString(
            "error",
            if (attached.isEmpty()) {
              "That file could not be pasted. Try the attach button instead."
            } else {
              "Some files could not be pasted. Try the attach button for those."
            }
          )
        }
      }
      Handler(Looper.getMainLooper()).post {
        sendEvent("onFilePaste", payload)
      }
    }.start()
    return true
  }

  private fun ClipData.hasText(): Boolean =
    (0 until itemCount).any { index ->
      val item = getItemAt(index)
      !item.text.isNullOrEmpty() || !item.htmlText.isNullOrEmpty()
    }

  // Copied files arrive as content or file uris. An image on its own
  // keeps its current paste, so it is not a file here.
  private fun ClipData.fileUris(context: Context): List<Uri> =
    (0 until itemCount).mapNotNull { index ->
      val uri = getItemAt(index).uri ?: return@mapNotNull null
      val mimeType = context.contentResolver.getType(uri)
      if (mimeType?.startsWith("image/") == true) null else uri
    }

  private fun copy(context: Context, uri: Uri): Bundle? {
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
      val fileName = (name ?: uri.lastPathSegment ?: "Pasted file")
        .substringAfterLast('/')
        .ifEmpty { "Pasted file" }
      val folder = File(context.cacheDir, "koko-paste").apply { mkdirs() }
      val destination = File(folder, "${UUID.randomUUID()}-$fileName")
      val input = resolver.openInputStream(uri) ?: return null
      input.use { stream ->
        destination.outputStream().use { stream.copyTo(it) }
      }
      Bundle().apply {
        putString("uri", Uri.fromFile(destination).toString())
        putString("name", fileName)
        putDouble("size", (size ?: destination.length()).toDouble())
        resolver.getType(uri)?.let { putString("mimeType", it) }
      }
    } catch (error: Exception) {
      null
    }
  }
}
