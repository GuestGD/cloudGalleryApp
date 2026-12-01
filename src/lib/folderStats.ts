import { requireOptionalNativeModule } from "expo";
import { Directory, File } from "expo-file-system";

export interface FolderStatsResult {
  filesCount: number;
  totalBytes: number;
  partial: boolean;
  mtimeMs: number;
}

export interface NativeDirListItem {
  name: string;
  path: string;
  uri: string;
}

export interface NativeFileListItem {
  name: string;
  path: string;
  uri: string;
  size: number;
  mtimeSec: number;
}

export interface NativeDirectoryFastResult {
  exists: boolean;
  dirs: NativeDirListItem[];
  files: NativeFileListItem[];
}

interface NativeFolderStatsModule {
  getFolderStatsAsync(
    dirUri: string,
    maxFiles: number,
    maxTimeMs: number,
  ): Promise<FolderStatsResult>;
  listDirectoryFastAsync?: (rawPath: string) => Promise<NativeDirectoryFastResult>;
  listFilesRecursiveAsync?: (rawPath: string, maxDepth: number) => Promise<NativeFileListItem[]>;
  hasAllFilesAccessAsync?: () => Promise<boolean>;
  canWriteToDirAsync?: (rawPath: string) => Promise<boolean>;
  copyFileToDirAsync?: (
    srcUri: string,
    destDirPath: string,
    fileName: string,
  ) => Promise<string>;
}

const nativeFolderStats =
  requireOptionalNativeModule<NativeFolderStatsModule>("FolderStats");

/** Задержка чтобы не блокировать UI-поток при JS-обходе. */
function yieldToUi(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/**
 * Быстрая статистика папки: количество файлов и суммарный размер.
 *
 * Нативно — итеративный обход `java.io.File` в фоне без создания JS-объектов
 * на каждый файл. Если нативный модуль отсутствует (старая сборка) — fallback
 * через `Directory` / `File` с паузой `setTimeout(0)` каждые 60 элементов.
 *
 * @param dirUri — file:// URI папки
 * @param options.maxFiles — лимит файлов (по умолчанию 10 000)
 * @param options.maxTimeMs — лимит времени в мс (по умолчанию 700)
 */
export async function getFolderStatsFast(
  dirUri: string,
  options?: { maxFiles?: number; maxTimeMs?: number },
): Promise<FolderStatsResult> {
  const maxFiles = options?.maxFiles ?? 10_000;
  const maxTimeMs = options?.maxTimeMs ?? 700;

  const native = nativeFolderStats;
  if (native) {
    return native.getFolderStatsAsync(dirUri, maxFiles, maxTimeMs);
  }

  // ---------- Fallback: JS-обход через expo-file-system ----------
  let filesCount = 0;
  let totalBytes = 0;
  let partial = false;
  let scannedEntries = 0;
  const startedAt = Date.now();

  const visited = new Set<string>();
  const stack: string[] = [dirUri];

  while (stack.length > 0) {
    const current = stack.pop()!;
    if (visited.has(current)) continue;
    visited.add(current);

    let entries: (Directory | File)[] = [];
    try {
      const dir = new Directory(current);
      if (!dir.exists) continue;
      entries = dir.list();
    } catch {
      continue;
    }

    for (const item of entries) {
      scannedEntries++;
      if (scannedEntries % 64 === 0) {
        if (Date.now() - startedAt >= maxTimeMs) {
          partial = true;
          break;
        }
      }

      if (item.name.startsWith(".")) continue;

      if (item instanceof Directory) {
        stack.push(item.uri);
      } else if (item instanceof File) {
        try {
          if (!item.exists) continue;
          filesCount++;
          totalBytes += Number(item.size ?? 0);
          if (filesCount >= maxFiles) {
            partial = true;
            break;
          }
        } catch {}
      }
    }

    if (partial) break;

    // Раз в 60 обработанных записей отдаём управление UI-потоку.
    if (scannedEntries % 60 === 0) {
      await yieldToUi();
    }
  }

  let mtimeMs = 0;
  try {
    mtimeMs = new File(dirUri).modificationTime ?? 0;
  } catch {}

  return {
    filesCount,
    totalBytes: totalBytes as unknown as number,
    partial,
    mtimeMs,
  };
}

/**
 * Быстрый нативный список содержимого папки за 1 вызов моста.
 * Возвращает null, если нативный модуль или метод отсутствует (старая сборка).
 */
export async function listDirectoryFast(
  dirPath: string,
): Promise<NativeDirectoryFastResult | null> {
  const native = nativeFolderStats;
  if (native?.listDirectoryFastAsync) {
    return native.listDirectoryFastAsync(dirPath);
  }
  return null;
}

/**
 * Быстрый нативный рекурсивный сбор файлов за 1 вызов моста.
 * Возвращает null, если нативный модуль или метод отсутствует (старая сборка).
 */
export async function listFilesRecursiveFast(
  dirPath: string,
  maxDepth = 32,
): Promise<NativeFileListItem[] | null> {
  const native = nativeFolderStats;
  if (native?.listFilesRecursiveAsync) {
    return native.listFilesRecursiveAsync(dirPath, maxDepth);
  }
  return null;
}

/**
 * Нативная проверка «Доступ ко всем файлам» (MANAGE_EXTERNAL_STORAGE).
 * Возвращает null, если нативный модуль отсутствует (старая сборка).
 */
export async function hasAllFilesAccessNative(): Promise<boolean | null> {
  const native = nativeFolderStats;
  if (native?.hasAllFilesAccessAsync) {
    return native.hasAllFilesAccessAsync();
  }
  return null;
}

/**
 * Нативная проверка возможности записи в каталог через java.io.File.
 * Возвращает null, если нативный модуль отсутствует (старая сборка).
 */
export async function canWriteToDirNative(dirPath: string): Promise<boolean | null> {
  const native = nativeFolderStats;
  if (native?.canWriteToDirAsync) {
    return native.canWriteToDirAsync(dirPath);
  }
  return null;
}

/**
 * Нативное копирование файла в целевую папку через java.io.File.
 * Возвращает null, если нативный модуль отсутствует (старая сборка).
 */
export async function copyFileToDirNative(
  srcUri: string,
  destDirPath: string,
  fileName: string,
): Promise<string | null> {
  const native = nativeFolderStats;
  if (native?.copyFileToDirAsync) {
    return native.copyFileToDirAsync(srcUri, destDirPath, fileName);
  }
  return null;
}