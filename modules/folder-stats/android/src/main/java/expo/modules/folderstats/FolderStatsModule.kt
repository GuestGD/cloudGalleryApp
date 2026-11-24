package expo.modules.folderstats

import android.net.Uri
import android.os.SystemClock
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.io.File
import java.util.ArrayDeque

class FolderStatsModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("FolderStats")

    AsyncFunction("getFolderStatsAsync") { rawPath: String, maxFiles: Int, maxTimeMs: Int ->
      val cleanPath = if (rawPath.startsWith("file://")) {
        Uri.parse(rawPath).path ?: rawPath.removePrefix("file://")
      } else {
        rawPath
      }

      val root = File(cleanPath)
      if (!root.exists() || !root.isDirectory) {
        return@AsyncFunction mapOf(
          "filesCount" to 0,
          "totalBytes" to 0.0,
          "partial" to false,
          "mtimeMs" to 0.0
        )
      }

      val limitFiles = maxFiles.coerceAtLeast(1)
      val limitTime = maxTimeMs.coerceAtLeast(50).toLong()
      val startedAt = SystemClock.elapsedRealtime()

      var filesCount = 0
      var totalBytes = 0.0
      var partial = false
      var scannedEntries = 0

      val visited = HashSet<String>()
      val stack = ArrayDeque<File>()
      stack.push(root)

      while (stack.isNotEmpty()) {
        val dir = stack.pop()
        val canonical = try {
          dir.canonicalPath
        } catch (_: Throwable) {
          dir.absolutePath
        }
        if (!visited.add(canonical)) continue

        val children = try {
          dir.listFiles()
        } catch (_: Throwable) {
          null
        } ?: continue

        for (child in children) {
          val name = child.name
          if (name.startsWith(".")) continue

          scannedEntries++
          if (scannedEntries % 64 == 0) {
            if (SystemClock.elapsedRealtime() - startedAt >= limitTime) {
              partial = true
              break
            }
          }

          if (child.isDirectory) {
            stack.push(child)
          } else if (child.isFile) {
            filesCount++
            totalBytes += child.length().toDouble()
            if (filesCount >= limitFiles) {
              partial = true
              break
            }
          }
        }
        if (partial) break
      }

      mapOf(
        "filesCount" to filesCount,
        "totalBytes" to totalBytes,
        "partial" to partial,
        "mtimeMs" to root.lastModified().toDouble()
      )
    }
  }
}