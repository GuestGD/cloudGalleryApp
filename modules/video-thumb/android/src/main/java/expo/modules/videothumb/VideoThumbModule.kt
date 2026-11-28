package expo.modules.videothumb

import android.graphics.Bitmap
import android.media.MediaMetadataRetriever
import android.net.Uri
import android.os.Build
import expo.modules.kotlin.functions.Coroutine
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import kotlinx.coroutines.asCoroutineDispatcher
import kotlinx.coroutines.withContext
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.util.concurrent.Executors

private const val THUMBS_DIR_NAME = "video_thumbs"
private const val MAX_CACHE_FILES = 1000
private const val MAX_CACHE_BYTES = 15L * 1024L * 1024L
private const val PRUNE_TARGET_RATIO = 0.8

class VideoThumbModule : Module() {
  private val thumbExecutor = Executors.newFixedThreadPool(2)
  private val thumbDispatcher = thumbExecutor.asCoroutineDispatcher()
  private val cacheLock = Any()

  override fun definition() = ModuleDefinition {
    Name("VideoThumb")

    AsyncFunction("getLocalVideoThumbnailAsync") Coroutine {
        sourceUri: String,
        cacheKey: String,
        maxSize: Int,
        quality: Int ->
      withContext(thumbDispatcher) {
        extractAndCacheThumbnail(
          sourceUri = sourceUri,
          cacheKey = cacheKey,
          maxSize = maxSize.coerceIn(64, 512),
          quality = quality.coerceIn(30, 95),
        )
      }
    }

    AsyncFunction("pruneThumbnailCacheAsync") {
          val ctx = appContext.reactContext
          if (ctx != null) {
            val dir = File(ctx.cacheDir, THUMBS_DIR_NAME)
            if (dir.exists()) pruneCacheIfNeeded(dir)
          }
        }

    OnDestroy {
      thumbExecutor.shutdownNow()
    }
  }

  private fun sanitizeKey(raw: String): String {
    val clean = raw.replace(Regex("[^a-zA-Z0-9_-]"), "_")
    return clean.ifEmpty { "thumb_${System.currentTimeMillis()}" }
  }

  private fun resolveFilePath(sourceUri: String): String {
    val withoutScheme = sourceUri.removePrefix("file://")
    val regex = Regex("(?:%[0-9a-fA-F]{2})+")
    return regex.replace(withoutScheme) { match ->
      try {
        Uri.decode(match.value)
      } catch (_: Throwable) {
        match.value
      }
    }
  }

  private fun extractAndCacheThumbnail(
    sourceUri: String,
    cacheKey: String,
    maxSize: Int,
    quality: Int,
  ): String? {
    val ctx = appContext.reactContext ?: return null
    val thumbsDir = File(ctx.cacheDir, THUMBS_DIR_NAME)
    if (!thumbsDir.exists()) thumbsDir.mkdirs()

    val destFile = File(thumbsDir, "${sanitizeKey(cacheKey)}.jpg")
    if (destFile.exists() && destFile.length() > 0L) {
      destFile.setLastModified(System.currentTimeMillis())
      return "file://${destFile.absolutePath}"
    }

    val retriever = MediaMetadataRetriever()
    var bitmap: Bitmap? = null
    try {
      when {
        sourceUri.startsWith("content://") -> {
          retriever.setDataSource(ctx, Uri.parse(sourceUri))
        }
        sourceUri.startsWith("file://") -> {
          val path = resolveFilePath(sourceUri)
          FileInputStream(path).use { fis ->
            retriever.setDataSource(fis.fd)
          }
        }
        else -> {
          FileInputStream(sourceUri).use { fis ->
            retriever.setDataSource(fis.fd)
          }
        }
      }

      val rawW = retriever.extractMetadata(MediaMetadataRetriever.METADATA_KEY_VIDEO_WIDTH)?.toIntOrNull() ?: 0
      val rawH = retriever.extractMetadata(MediaMetadataRetriever.METADATA_KEY_VIDEO_HEIGHT)?.toIntOrNull() ?: 0

      bitmap = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O_MR1 && rawW > 0 && rawH > 0) {
        val scale = minOf(maxSize.toFloat() / maxOf(rawW, rawH).toFloat(), 1f)
        val dstW = (rawW * scale).toInt().coerceAtLeast(1)
        val dstH = (rawH * scale).toInt().coerceAtLeast(1)
        retriever.getScaledFrameAtTime(1_000_000L, MediaMetadataRetriever.OPTION_CLOSEST_SYNC, dstW, dstH)
          ?: retriever.getScaledFrameAtTime(0L, MediaMetadataRetriever.OPTION_CLOSEST_SYNC, dstW, dstH)
          ?: retriever.getFrameAtTime(-1L, MediaMetadataRetriever.OPTION_CLOSEST_SYNC)
      } else {
        retriever.getFrameAtTime(1_000_000L, MediaMetadataRetriever.OPTION_CLOSEST_SYNC)
          ?: retriever.getFrameAtTime(0L, MediaMetadataRetriever.OPTION_CLOSEST_SYNC)
          ?: retriever.getFrameAtTime(-1L, MediaMetadataRetriever.OPTION_CLOSEST_SYNC)
      }

      val frame = bitmap ?: return null
      val maxDim = maxOf(frame.width, frame.height)
      val finalBitmap = if (maxDim > maxSize) {
        val scale = maxSize.toFloat() / maxDim.toFloat()
        val w = (frame.width * scale).toInt().coerceAtLeast(1)
        val h = (frame.height * scale).toInt().coerceAtLeast(1)
        val scaled = Bitmap.createScaledBitmap(frame, w, h, true)
        if (scaled !== frame) {
          frame.recycle()
          bitmap = scaled
        }
        scaled
      } else {
        frame
      }

      val tmpFile = File(thumbsDir, "${destFile.name}.${Thread.currentThread().id}.tmp")
      FileOutputStream(tmpFile).use { fos ->
        finalBitmap.compress(Bitmap.CompressFormat.JPEG, quality, fos)
        fos.flush()
      }

      if (tmpFile.exists() && tmpFile.length() > 0L) {
        if (destFile.exists()) destFile.delete()
        if (!tmpFile.renameTo(destFile)) {
          tmpFile.copyTo(destFile, overwrite = true)
          tmpFile.delete()
        }
      } else {
        tmpFile.delete()
        return null
      }

      pruneCacheIfNeeded(thumbsDir)
      return "file://${destFile.absolutePath}"
    } catch (_: Throwable) {
      return null
    } finally {
      try {
        bitmap?.recycle()
      } catch (_: Throwable) {}
      try {
        retriever.release()
      } catch (_: Throwable) {}
    }
  }

  private fun pruneCacheIfNeeded(dir: File) {
    synchronized(cacheLock) {
      val files = dir.listFiles { f -> f.isFile && f.name.endsWith(".jpg") } ?: return
      var totalBytes = 0L
      for (f in files) totalBytes += f.length()

      if (files.size <= MAX_CACHE_FILES && totalBytes <= MAX_CACHE_BYTES) return

      val targetFiles = (MAX_CACHE_FILES * PRUNE_TARGET_RATIO).toInt()
      val targetBytes = (MAX_CACHE_BYTES * PRUNE_TARGET_RATIO).toLong()
      val sorted = files.sortedBy { it.lastModified() }

      var remainingCount = files.size
      for (f in sorted) {
        if (remainingCount <= targetFiles && totalBytes <= targetBytes) break
        val len = f.length()
        if (f.delete()) {
          remainingCount--
          totalBytes -= len
        }
      }
    }
  }
}

