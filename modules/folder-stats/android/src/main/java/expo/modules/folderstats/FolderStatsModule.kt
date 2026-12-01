package expo.modules.folderstats

import android.net.Uri
import android.os.Build
import android.os.Environment
import android.os.SystemClock
import androidx.core.content.ContextCompat
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.io.InputStream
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

    // --- Проверка доступа «Все файлы» (MANAGE_EXTERNAL_STORAGE) ---
    AsyncFunction("hasAllFilesAccessAsync") { ->
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
        // Android 11+: Environment.isExternalStorageManager()
        return@AsyncFunction Environment.isExternalStorageManager()
      }
      // Android 8–10: оба обычных разрешения должны быть выданы
      val ctx = appContext.reactContext ?: return@AsyncFunction false
      val read = ContextCompat.checkSelfPermission(
        ctx,
        android.Manifest.permission.READ_EXTERNAL_STORAGE,
      )
      val write = ContextCompat.checkSelfPermission(
        ctx,
        android.Manifest.permission.WRITE_EXTERNAL_STORAGE,
      )
      return@AsyncFunction (
        read == android.content.pm.PackageManager.PERMISSION_GRANTED &&
          write == android.content.pm.PackageManager.PERMISSION_GRANTED
      )
    }

    // --- Нативная проверка записи в каталог через java.io.File ---
    AsyncFunction("canWriteToDirAsync") { rawPath: String ->
      val path = resolveLocalPath(rawPath)
      val dir = File(path)
      if (!dir.exists() && !dir.mkdirs()) return@AsyncFunction false
      if (!dir.isDirectory) return@AsyncFunction false
      val probe = File(dir, ".write_probe_${System.currentTimeMillis()}.tmp")
      try {
        FileOutputStream(probe).use { }
        probe.delete()
        return@AsyncFunction true
      } catch (_: Throwable) {
        return@AsyncFunction false
      }
    }

    // --- Нативное копирование файла в целевую папку через java.io.File ---
    AsyncFunction("copyFileToDirAsync") { srcUri: String, destDirPath: String, fileName: String ->
      val destDir = File(resolveLocalPath(destDirPath))
      if (!destDir.exists() && !destDir.mkdirs()) return@AsyncFunction null
      val destFile = File(destDir, fileName)

      val input: InputStream
      if (srcUri.startsWith("content://")) {
        val uri = Uri.parse(srcUri)
        input = appContext.reactContext?.contentResolver?.openInputStream(uri)
          ?: return@AsyncFunction null
      } else {
        input = FileInputStream(File(resolveLocalPath(srcUri)))
      }

      try {
        val tempFile = File(destDir, ".copy_tmp_${System.currentTimeMillis()}")
        FileOutputStream(tempFile).use { out ->
          input.copyTo(out)
        }
        input.close()
        // Пробуем переименовать (атомарно на одном разделе)
        if (!tempFile.renameTo(destFile)) {
          // Fallback: копируем содержимое и удаляем временный файл
          FileOutputStream(destFile).use { out ->
            FileInputStream(tempFile).use { inp -> inp.copyTo(out) }
          }
          tempFile.delete()
        }
        if (!destFile.exists() || !destFile.isFile) return@AsyncFunction null
        return@AsyncFunction Uri.fromFile(destFile).toString()
      } catch (_: Throwable) {
        return@AsyncFunction null
      }
    }
  }
}