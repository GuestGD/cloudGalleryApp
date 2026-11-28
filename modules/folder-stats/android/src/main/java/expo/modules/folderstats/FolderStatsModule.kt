package expo.modules.folderstats

import android.net.Uri
import android.os.SystemClock
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.io.File
import java.util.ArrayDeque
import java.util.ArrayList
import java.util.HashSet

class FolderStatsModule : Module() {
  private fun decodePercentSequences(input: String): String {
    val regex = Regex("(?:%[0-9a-fA-F]{2})+")
    return regex.replace(input) { match ->
      try {
        Uri.decode(match.value)
      } catch (_: Throwable) {
        match.value
      }
    }
  }

  private fun resolveLocalPath(rawPath: String): String {
    if (!rawPath.startsWith("file://")) return rawPath
    return decodePercentSequences(rawPath.removePrefix("file://"))
  }

  override fun definition() = ModuleDefinition {
    Name("FolderStats")

    AsyncFunction("getFolderStatsAsync") { rawPath: String, maxFiles: Int, maxTimeMs: Int ->
      val cleanPath = resolveLocalPath(rawPath)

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

    AsyncFunction("listDirectoryFastAsync") { rawPath: String ->
      val path = resolveLocalPath(rawPath)
      val root = File(path)
      if (!root.exists() || !root.isDirectory) {
        return@AsyncFunction mapOf(
          "exists" to false,
          "dirs" to emptyList<Any>(),
          "files" to emptyList<Any>()
        )
      }
      val children = try { root.listFiles() } catch (_: Throwable) { null }
      if (children == null) {
        return@AsyncFunction mapOf(
          "exists" to true,
          "dirs" to emptyList<Any>(),
          "files" to emptyList<Any>()
        )
      }
      val dirs = ArrayList<Map<String, Any>>()
      val files = ArrayList<Map<String, Any>>()
      for (child in children) {
        val name = child.name
        if (name.startsWith(".")) continue
        if (child.isDirectory) {
          dirs.add(mapOf(
            "name" to name,
            "path" to child.absolutePath,
            "uri" to Uri.fromFile(child).toString()
          ))
        } else if (child.isFile) {
          files.add(mapOf(
            "name" to name,
            "path" to child.absolutePath,
            "uri" to Uri.fromFile(child).toString(),
            "size" to child.length().toDouble(),
            "mtimeSec" to (child.lastModified() / 1000L).toDouble()
          ))
        }
      }
      mapOf("exists" to true, "dirs" to dirs, "files" to files)
    }

    AsyncFunction("listFilesRecursiveAsync") { rawPath: String, maxDepth: Int ->
      val path = resolveLocalPath(rawPath)
      val root = File(path)
      val maxD = maxDepth.coerceAtLeast(0)
      val files = ArrayList<Map<String, Any>>()
      val visited = HashSet<String>()
      val stack = ArrayDeque<Pair<File, Int>>()
      stack.push(Pair(root, 0))

      while (stack.isNotEmpty()) {
        val (dir, depth) = stack.pop()
        val canonical = try { dir.canonicalPath } catch (_: Throwable) { dir.absolutePath }
        if (!visited.add(canonical)) continue

        val children = try { dir.listFiles() } catch (_: Throwable) { null } ?: continue

        for (child in children) {
          val name = child.name
          if (name.startsWith(".")) continue

          if (child.isDirectory) {
            if (depth < maxD) {
              stack.push(Pair(child, depth + 1))
            }
          } else if (child.isFile) {
            files.add(mapOf(
              "name" to name,
              "path" to child.absolutePath,
              "uri" to Uri.fromFile(child).toString(),
              "size" to child.length().toDouble(),
              "mtimeSec" to (child.lastModified() / 1000L).toDouble()
            ))
          }
        }
      }
      files
    }
  }
}