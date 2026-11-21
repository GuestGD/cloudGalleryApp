import { Directory, File, Paths } from "expo-file-system";
import { ImageManipulator, SaveFormat } from "expo-image-manipulator";
import { createVideoPlayer } from "expo-video";
import type { VideoPlayer, VideoThumbnail } from "expo-video";
import { createMutex } from "./concurrency";
import { localUriKey, normalizeLocalUri } from "./localUri";
import { getNativeVideoThumbModule } from "./nativeVideoThumb";

const THUMBNAIL_TIME_SEC = 0;
const MAX_THUMBNAIL_SIZE = 256;
const JPEG_QUALITY = 65;
const JPEG_COMPRESS = 0.65;

/** Не тянем кадр по сети для видео тяжелее 150 МБ — экономно к трафику и RAM. */
export const MAX_REMOTE_THUMB_BYTES = 150 * 1024 * 1024;
const REMOTE_READY_POLL_INTERVAL_MS = 100;
const REMOTE_READY_MAX_WAIT_MS = 5000;
const REMOTE_THUMBNAIL_TIMEOUT_MS = 8000;

const THUMBS_DIR = new Directory(Paths.cache, "video_thumbs");

const diskCacheIndex = new Map<string, string>();
let cacheIndexLoaded = false;

const thumbListeners = new Map<string, Set<(uri: string) => void>>();
const localPending = new Map<string, Promise<string | null>>();
const remoteDecoderMutex = createMutex();
const fallbackThumbMutex = createMutex();

export interface RemoteThumbJob {
  docKey: string;
  url: string;
  sizeBytes: number;
}

let visibleRemoteKeys = new Set<string>();
const remoteStack: RemoteThumbJob[] = [];
const inStackKeys = new Set<string>();
const failedRemoteKeys = new Set<string>();
let activeRemoteDocKey: string | null = null;
let remoteWorkerRunning = false;
let remoteFailHandler: ((docKey: string) => void) | null = null;

function sanitizeCacheKey(raw: string): string {
  const clean = String(raw ?? "").replace(/[^a-zA-Z0-9_-]/g, "_");
  return clean || `thumb_${Date.now()}`;
}

function notifyThumbReady(cacheKey: string, uri: string): void {
  const safeKey = sanitizeCacheKey(cacheKey);
  diskCacheIndex.set(safeKey, uri);
  const listeners = thumbListeners.get(safeKey);
  if (!listeners) return;
  for (const cb of listeners) cb(uri);
}

/**
 * Стабильный короткий ключ кэша для локального видеофайла (учитывает размер
 * и дату изменения — перезаписанный файл обновит превью).
 */
export function makeLocalVideoThumbKey(
  uri: string,
  size: number,
  mtimeSec: number,
): string {
  const input = `${localUriKey(uri)}|${size}|${mtimeSec}`;
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return `loc_${(hash >>> 0).toString(36)}_${size}`;
}

/** Подгружает список готовых JPEG из `cache/video_thumbs` в память (один раз). */
export async function initVideoThumbnailCache(): Promise<void> {
  if (cacheIndexLoaded) return;
  cacheIndexLoaded = true;
  try {
    if (!THUMBS_DIR.exists) return;
    for (const entry of THUMBS_DIR.list()) {
      if (!(entry instanceof File) || !entry.name.endsWith(".jpg")) continue;
      const safeKey = entry.name.slice(0, -4);
      const uri = normalizeLocalUri(entry.uri);
      diskCacheIndex.set(safeKey, uri);
      const listeners = thumbListeners.get(safeKey);
      if (listeners) {
        for (const cb of listeners) cb(uri);
      }
    }
  } catch {
    // Ошибка чтения кэша не критична.
  }
}

/** Быстрая синхронная проверка кэша превью на диске (через индекс). */
export function getCachedVideoThumbUri(cacheKey: string): string | null {
  if (!cacheKey) return null;
  return diskCacheIndex.get(sanitizeCacheKey(cacheKey)) ?? null;
}

/** Подписка на появление превью для конкретного ключа кэша. */
export function subscribeVideoThumb(
  cacheKey: string,
  onReady: (uri: string) => void,
): () => void {
  if (!cacheKey) return () => {};
  const safeKey = sanitizeCacheKey(cacheKey);
  let set = thumbListeners.get(safeKey);
  if (!set) {
    set = new Set();
    thumbListeners.set(safeKey, set);
  }
  set.add(onReady);
  return () => {
    const cur = thumbListeners.get(safeKey);
    if (!cur) return;
    cur.delete(onReady);
    if (cur.size === 0) thumbListeners.delete(safeKey);
  };
}


/**
 * Сохраняет нативный `VideoThumbnail` (`SharedRef<'image'>`) в ограниченный
 * дисковый кэш `video_thumbs/<safeKey>.jpg` через `expo-image-manipulator`.
 */
async function persistSharedThumbnailToDisk(
  thumb: VideoThumbnail,
  cacheKey: string,
): Promise<string | null> {
  const safeKey = sanitizeCacheKey(cacheKey);
  const ctx = ImageManipulator.manipulate(thumb);
  let rendered: Awaited<ReturnType<typeof ctx.renderAsync>> | null = null;
  let savedUri: string | null = null;
  try {
    rendered = await ctx.renderAsync();
    const saved = await rendered.saveAsync({
      format: SaveFormat.JPEG,
      compress: JPEG_COMPRESS,
    });
    savedUri = saved.uri;

    if (!THUMBS_DIR.exists) {
      THUMBS_DIR.create({ intermediates: true, idempotent: true });
    }
    const destFile = new File(THUMBS_DIR, `${safeKey}.jpg`);
    try {
      if (destFile.exists) destFile.delete();
    } catch {}
    await new File(saved.uri).copy(destFile);
    if (!destFile.exists) return null;

    const native = getNativeVideoThumbModule();
    if (native) {
      void native.pruneThumbnailCacheAsync().catch(() => {});
    }

    return normalizeLocalUri(destFile.uri);
  } catch {
    return null;
  } finally {
    rendered?.release?.();
    ctx.release?.();
    if (savedUri) {
      try {
        new File(savedUri).delete();
      } catch {}
    }
  }
}

async function generateLocalViaExpoVideoFallback(
  localUri: string,
  cacheKey: string,
): Promise<string | null> {
  return fallbackThumbMutex.runExclusive(async () => {
    let player: VideoPlayer | null = null;
    let thumb: VideoThumbnail | null = null;
    try {
      player = createVideoPlayer({ uri: localUri });
      const thumbs = await player.generateThumbnailsAsync(THUMBNAIL_TIME_SEC, {
        maxWidth: MAX_THUMBNAIL_SIZE,
        maxHeight: MAX_THUMBNAIL_SIZE,
      });
      thumb = thumbs[0] ?? null;
      if (!thumb) return null;
      return await persistSharedThumbnailToDisk(thumb, cacheKey);
    } catch {
      return null;
    } finally {
      thumb?.release?.();
      player?.release?.();
    }
  });
}

/**
 * Гарантирует наличие превью на диске для локального видеофайла:
 * 1) мгновенно возвращает путь из кэша, если файл уже есть;
 * 2) иначе извлекает кадр через Kotlin `MediaMetadataRetriever` (2 потока);
 * 3) если нативный модуль ещё не вшит в APK — fallback через `expo-video` + `ImageManipulator`.
 */
export async function ensureVideoThumbnailForLocalFile(
  localUri: string,
  cacheKey: string,
): Promise<string | null> {
  if (!localUri || !cacheKey) return null;
  void initVideoThumbnailCache();

  const safeKey = sanitizeCacheKey(cacheKey);
  const cached = diskCacheIndex.get(safeKey);
  if (cached) {
    try {
      if (new File(cached).exists) return cached;
      diskCacheIndex.delete(safeKey);
    } catch {
      diskCacheIndex.delete(safeKey);
    }
  }

  const existing = localPending.get(safeKey);
  if (existing) return existing;

  const promise = (async (): Promise<string | null> => {
    try {
      const native = getNativeVideoThumbModule();
      let uri: string | null = null;
      if (native) {
        uri = await native.getLocalVideoThumbnailAsync(
          localUri,
          safeKey,
          MAX_THUMBNAIL_SIZE,
          JPEG_QUALITY,
        );
      } else {
        uri = await generateLocalViaExpoVideoFallback(localUri, safeKey);
      }
      if (uri) {
        const normalized = normalizeLocalUri(uri);
        notifyThumbReady(safeKey, normalized);
        return normalized;
      }
      return null;
    } catch {
      return null;
    } finally {
      localPending.delete(safeKey);
    }
  })();

  localPending.set(safeKey, promise);
  return promise;
}

async function waitForRemoteReady(
  player: VideoPlayer,
  docKey: string,
  timeoutMs: number,
): Promise<"ready" | "error" | "cancelled"> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    // Плитка уехала с экрана — не ждём таймаута, сразу отдаём декодер видимым.
    if (!visibleRemoteKeys.has(docKey)) return "cancelled";
    const status = player.status;
    if (status === "readyToPlay") return "ready";
    if (status === "error") return "error";
    await new Promise((resolve) =>
      setTimeout(resolve, REMOTE_READY_POLL_INTERVAL_MS),
    );
  }
  return "error";
}

async function decodeAndCacheRemoteOne(
  job: RemoteThumbJob,
): Promise<"ok" | "cancelled" | "failed"> {
  let player: VideoPlayer | null = null;
  let thumb: VideoThumbnail | null = null;
  try {
    if (!visibleRemoteKeys.has(job.docKey)) return "cancelled";
    player = createVideoPlayer({ uri: job.url });
    const ready = await waitForRemoteReady(
      player,
      job.docKey,
      REMOTE_READY_MAX_WAIT_MS,
    );
    if (ready === "cancelled") return "cancelled";
    if (ready === "error") return "failed";
    if (!visibleRemoteKeys.has(job.docKey)) return "cancelled";

    const thumbs = await Promise.race([
      player.generateThumbnailsAsync(THUMBNAIL_TIME_SEC, {
        maxWidth: MAX_THUMBNAIL_SIZE,
        maxHeight: MAX_THUMBNAIL_SIZE,
      }),
      new Promise<never>((_, reject) =>
        setTimeout(
          () => reject(new Error("Таймаут генерации кадра")),
          REMOTE_THUMBNAIL_TIMEOUT_MS,
        ),
      ),
    ]);
    thumb = (thumbs as VideoThumbnail[])[0] ?? null;
    if (!thumb) return "failed";

    const uri = await persistSharedThumbnailToDisk(thumb, job.docKey);
    if (!uri) return "failed";
    notifyThumbReady(job.docKey, uri);
    return "ok";
  } catch {
    return "failed";
  } finally {
    thumb?.release?.();
    player?.release?.();
  }
}

async function drainRemoteQueue(): Promise<void> {
  if (remoteWorkerRunning) return;
  remoteWorkerRunning = true;
  try {
    while (remoteStack.length > 0) {
      // LIFO: последняя видимая плитка — первая в обработке.
      const job = remoteStack.pop();
      if (!job) continue;
      inStackKeys.delete(job.docKey);

      if (!visibleRemoteKeys.has(job.docKey)) continue;
      if (failedRemoteKeys.has(job.docKey)) continue;
      if (getCachedVideoThumbUri(job.docKey)) continue;
      if (job.sizeBytes > MAX_REMOTE_THUMB_BYTES) continue;

      activeRemoteDocKey = job.docKey;
      const outcome = await remoteDecoderMutex.runExclusive(() =>
        decodeAndCacheRemoteOne(job),
      );
      activeRemoteDocKey = null;

      if (outcome === "failed") {
        failedRemoteKeys.add(job.docKey);
        remoteFailHandler?.(job.docKey);
      }
    }
  } finally {
    activeRemoteDocKey = null;
    remoteWorkerRunning = false;
  }
}

/**
 * Обновляет набор видимых на экране облачных видео и управляет LIFO-очередью:
 * - уехавшие с экрана задачи удаляются из очереди и отменяют ожидание;
 * - видимые без превью/кэша и не тяжелее MAX_REMOTE_THUMB_BYTES ставятся наверх стека.
 */
export function syncVisibleRemoteVideos(
  visibleJobs: RemoteThumbJob[],
  visibleKeys: Set<string>,
  onRemoteFailed?: (docKey: string) => void,
): void {
  void initVideoThumbnailCache();
  visibleRemoteKeys = visibleKeys;
  if (onRemoteFailed) remoteFailHandler = onRemoteFailed;

  // Убираем из ожидания задачи, которые уже ушли с экрана.
  for (let i = remoteStack.length - 1; i >= 0; i--) {
    const key = remoteStack[i].docKey;
    if (!visibleKeys.has(key)) {
      remoteStack.splice(i, 1);
      inStackKeys.delete(key);
    }
  }

  for (const job of visibleJobs) {
    if (!job.docKey || !job.url) continue;
    if (job.sizeBytes > MAX_REMOTE_THUMB_BYTES) continue;
    if (failedRemoteKeys.has(job.docKey)) continue;
    if (getCachedVideoThumbUri(job.docKey)) continue;
    if (activeRemoteDocKey === job.docKey) continue;

    if (inStackKeys.has(job.docKey)) {
      // Поднимаем свежую видимую плитку в конец стека (LIFO).
      const idx = remoteStack.findIndex((j) => j.docKey === job.docKey);
      if (idx >= 0) remoteStack.splice(idx, 1);
    }
    remoteStack.push(job);
    inStackKeys.add(job.docKey);
  }

  if (remoteStack.length > 0) {
    void drainRemoteQueue();
  }
}

/** Сбрасывает отметку сбоя, когда у документа обновилась ссылка VK. */
export function clearFailedRemoteVideoKey(docKey: string): void {
  if (docKey) failedRemoteKeys.delete(docKey);
}

/** Очистить очередь и список сбоев (например, при полной очистке индекса). */
export function clearRemoteVideoQueue(): void {
  visibleRemoteKeys = new Set();
  remoteStack.length = 0;
  inStackKeys.clear();
  failedRemoteKeys.clear();
}

