package expo.modules.openwith

import android.content.ClipData
import android.content.Intent
import android.net.Uri
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

class OpenWithModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("OpenWith")

    AsyncFunction("openWithChooserAsync") { contentUri: String, mimeType: String, title: String ->
      val parsedUri = Uri.parse(contentUri)
      val viewIntent = Intent(Intent.ACTION_VIEW).apply {
        setDataAndType(parsedUri, mimeType)
        addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        clipData = ClipData.newRawUri("", parsedUri)
      }
      val chooser = Intent.createChooser(viewIntent, title).apply {
        addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
      }
      val activity = appContext.currentActivity
      if (activity != null) {
        activity.startActivity(chooser)
      } else {
        chooser.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        val ctx = appContext.reactContext ?: throw IllegalStateException("React context is null")
        ctx.startActivity(chooser)
      }
    }
  }
}