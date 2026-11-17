import { Directory, File, Paths } from "expo-file-system";
import * as LegacyFS from "expo-file-system/legacy";
import * as MediaLibrary from "expo-media-library/legacy";
import { createMutex } from "./concurrency";

export const VK_CLOUD_DIR = "file:///storage/emulated/0/Pictures/vkCloud";

// Сериализует поиск/создание альбома "vkCloud" и createAssetAsync/addAssetsToAlbumAsync,
// чтобы параллельные потоки скачивания не создали дубликаты альбома.
const albumMutex = createMutex();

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
    const name = getSafeDownloadName(title, ext);
    return new File(dir, name).exists;
  } catch {
    return false;
  }
}

export async function getVkCloudDownloadedSet(): Promise<Set<string>> {
  const set = new Set<string>();
  try {
    const dir = new Directory(VK_CLOUD_DIR);
    if (dir.exists) {
      for (const item of dir.list()) {
        if (item instanceof File) {
          set.add(item.name.toLowerCase());
        }
      }
      return set;
    }
  } catch {}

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
  // Уникальное имя временного файла — параллельные потоки не перезапишут друг друга.
  const tmpName = `tmp_${Date.now()}_${Math.random().toString(36).slice(2, 10)}_${safeName}`;
  const tmp = new File(Paths.cache, tmpName);
  try {
    if (tmp.exists) tmp.delete();
  } catch {}

  const resumable = LegacyFS.createDownloadResumable(url, tmp.uri, {}, (p) => {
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

    await albumMutex.runExclusive(async () => {
      const asset = await MediaLibrary.createAssetAsync(res.uri);
      const album = await MediaLibrary.getAlbumAsync("vkCloud");
      if (album) {
        await MediaLibrary.addAssetsToAlbumAsync([asset], album, false);
      } else {
        await MediaLibrary.createAlbumAsync("vkCloud", asset, false);
      }
    });
  } finally {
    registerCancel?.(null);
    try {
      if (tmp.exists) tmp.delete();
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
