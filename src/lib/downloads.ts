import { Directory, File, Paths } from "expo-file-system";
import * as LegacyFS from "expo-file-system/legacy";
import * as MediaLibrary from "expo-media-library/legacy";
import { createMutex } from "./concurrency";

export const VK_CLOUD_DIR = "file:///storage/emulated/0/Pictures/vkCloud";

// Сериализует поиск/создание альбома "vkCloud" и createAssetAsync/addAssetsToAlbumAsync,
// чтобы параллельные потоки скачивания не создали дубликаты альбома.
const albumMutex = createMutex();

const PHOTO_SET = new Set([
  "jpg",
  "jpeg",
  "png",
  "webp",
  "heic",
  "heif",
  "gif",
]);
const VIDEO_SET = new Set(["mp4", "mov", "mkv", "avi", "3gp", "webm"]);

export function getSafeDownloadName(title: string, ext?: string): string {
  let base = (title || "file").replace(/[\\/:*?"<>|]/g, "_").trim();
  const cleanExt = (ext || "").replace(/[^a-z0-9]/gi, "").toLowerCase();
  if (cleanExt && !base.toLowerCase().endsWith(`.${cleanExt}`)) {
    base = `${base}.${cleanExt}`;
  }
  return base;
}

export function isFileInVkCloud(title: string, ext?: string): boolean {
  try {
    const dir = new Directory(VK_CLOUD_DIR);
    if (!dir.exists) return false;
    const target = getSafeDownloadName(title, ext).toLowerCase();
    for (const entry of dir.list()) {
      if (entry instanceof File && entry.name.toLowerCase() === target) {
        return true;
      }
    }
    return false;
  } catch {
    return false;
  }
}

export async function getVkCloudDownloadedSet(): Promise<Set<string>> {
  const set = new Set<string>();

  // 1. Читаем из физической директории (если есть доступ к файловой системе)
  try {
    const dir = new Directory(VK_CLOUD_DIR);
    if (dir.exists) {
      for (const item of dir.list()) {
        if (item instanceof File) {
          set.add(item.name.toLowerCase());
        }
      }
    }
  } catch {}

  // 2. Дополняем данными из MediaStore через MediaLibrary (без выхода из первого блока)
  try {
    const album = await MediaLibrary.getAlbumAsync("vkCloud");
    if (album) {
      let after: string | undefined;
      while (true) {
        const page = await MediaLibrary.getAssetsAsync({
          album,
          first: 500,
          after,
          mediaType: ["photo", "video"],
        });
        for (const a of page.assets) {
          set.add(a.filename.toLowerCase());
        }
        if (!page.hasNextPage) break;
        after = page.endCursor;
      }
    }
  } catch {}

  return set;
}

export async function ensureDownloadPermission(): Promise<boolean> {
  const perm = await MediaLibrary.getPermissionsAsync(true);
  if (perm.granted) return true;
  const req = await MediaLibrary.requestPermissionsAsync(true);
  return req.granted;
}

export async function downloadDocToVkCloud(
  url: string,
  title: string,
  ext?: string,
  onProgress?: (fraction: number) => void,
  registerCancel?: (cancelFn: (() => Promise<void>) | null) => void,
): Promise<"downloaded" | "already"> {
  if (isFileInVkCloud(title, ext)) {
    return "already";
  }

  const safeName = getSafeDownloadName(title, ext);
  const cleanExt = (ext || "").replace(/[^a-z0-9]/gi, "").toLowerCase();
  const isMedia = PHOTO_SET.has(cleanExt) || VIDEO_SET.has(cleanExt);

  // Временная папка с уникальным именем, внутри — файл с оригинальным именем safeName.
  // Тогда MediaStore на Android получит настоящее имя файла, а не tmp_...
  const tmpDirName = "dl_" + Date.now() + "_" + Math.random().toString(36).slice(2, 8);
  const tmpDir = new Directory(Paths.cache, tmpDirName);
  tmpDir.create({ intermediates: true, idempotent: true });
  const tmpFile = new File(tmpDir, safeName);
  try {
    if (tmpFile.exists) tmpFile.delete();
  } catch {}

  const resumable = LegacyFS.createDownloadResumable(url, tmpFile.uri, {}, (p) => {
    if (onProgress && p.totalBytesExpectedToWrite > 0) {
      onProgress(
        Math.min(1, p.totalBytesWritten / p.totalBytesExpectedToWrite),
      );
    }
  });

  registerCancel?.(() => resumable.cancelAsync());

  try {
    const res = await resumable.downloadAsync();
    if (!res || (res.status && (res.status < 200 || res.status >= 300))) {
      throw new Error(`HTTP ${res?.status ?? "unknown"}`);
    }

    if (isMedia) {
      await albumMutex.runExclusive(async () => {
        const asset = await MediaLibrary.createAssetAsync(res.uri);
        const album = await MediaLibrary.getAlbumAsync("vkCloud");
        if (album) {
          await MediaLibrary.addAssetsToAlbumAsync([asset], album, false);
        } else {
          await MediaLibrary.createAlbumAsync("vkCloud", asset, false);
        }
      });
    } else {
      // Не-медиа (архив, PDF, документ и т. д.) — сохраняем напрямую в папку vkCloud,
      // MediaLibrary поддерживает только фото и видео.
      // File#move синхронный, принимает только целевую Directory/File (нет опции overwrite).
      const destDir = new Directory(VK_CLOUD_DIR);
      destDir.create({ intermediates: true, idempotent: true });
      const destFile = new File(destDir, safeName);
      if (destFile.exists) {
        destFile.delete();
      }
      tmpFile.move(destDir);
    }
  } finally {
    registerCancel?.(null);
    try {
      if (tmpDir.exists) tmpDir.delete();
    } catch {}
  }

  return "downloaded";
}

export async function deleteFromVkCloud(
  items: { title: string; ext?: string }[],
): Promise<{ deleted: number; failed: number }> {
  const targetNames = new Set(
    items.map((i) => getSafeDownloadName(i.title, i.ext).toLowerCase()),
  );

  try {
    const album = await MediaLibrary.getAlbumAsync("vkCloud");
    if (album) {
      const assetsToDelete: MediaLibrary.Asset[] = [];
      let after: string | undefined;
      while (true) {
        const page = await MediaLibrary.getAssetsAsync({
          album,
          first: 500,
          after,
          mediaType: ["photo", "video"],
        });
        for (const a of page.assets) {
          if (targetNames.has(a.filename.toLowerCase())) {
            assetsToDelete.push(a);
          }
        }
        if (!page.hasNextPage) break;
        after = page.endCursor;
      }
      if (assetsToDelete.length > 0) {
        await MediaLibrary.deleteAssetsAsync(assetsToDelete);
      }
    }
  } catch {}

  try {
    const dir = new Directory(VK_CLOUD_DIR);
    if (dir.exists) {
      for (const entry of dir.list()) {
        if (
          entry instanceof File &&
          targetNames.has(entry.name.toLowerCase())
        ) {
          try {
            entry.delete();
          } catch {}
        }
      }
    }
  } catch {}

  let deleted = 0;
  let failed = 0;
  for (const item of items) {
    if (isFileInVkCloud(item.title, item.ext)) failed++;
    else deleted++;
  }
  return { deleted, failed };
}
