import { createVideoPlayer } from "expo-video";
import type { VideoPlayer, VideoThumbnail } from "expo-video";
import { createMutex } from "./concurrency";

/**
 * Локальные превью для уже скачанных видео (localUri из cloud_downloads),
 * когда VK не отдаёт картинку-превью.
 *
 * generateThumbnailsAsync из expo-video создаёт нативный кадр (SharedRef
 * с bitmap), который можно передать напрямую в <Image> из expo-image.
 * Нативный декодер тяжёлый, поэтому:
 *  - генерация сериализуется (один декодер одновременно),
 *  - готовые превью кэшируются в памяти по localUri (размер кэша ограничен),
 *  - ошибки глотаются — тогда плитка показывает обычную заглушку.
 */
const THUMBNAIL_TIME_SEC = 0;
const MAX_THUMBNAIL_SIZE = 256;
const MAX_CACHED_THUMBNAILS = 24;

const cacheByUri = new Map<string, VideoThumbnail>();
const cacheOrder: string[] = [];
const thumbMutex = createMutex();

function evictIfNeeded(): void {
  while (cacheByUri.size > MAX_CACHED_THUMBNAILS) {
    const key = cacheOrder.shift();
    if (!key) continue;
    cacheByUri.delete(key);
  }
}

async function generateOne(
  localUri: string,
): Promise<VideoThumbnail | null> {
  let player: VideoPlayer | null = null;
  try {
    player = createVideoPlayer({ uri: localUri });
    const thumbs = await player.generateThumbnailsAsync(THUMBNAIL_TIME_SEC, {
      maxWidth: MAX_THUMBNAIL_SIZE,
      maxHeight: MAX_THUMBNAIL_SIZE,
    });
    return thumbs[0] ?? null;
  } catch {
    return null;
  } finally {
    player?.release?.();
  }
}

const pending = new Map<string, Promise<VideoThumbnail | null>>();

/**
 * Возвращает нативный превью-кадр для видео (или null). Вызов для одного и
 * того же localUri не запускает декодер повторно — результат кэшируется.
 */
export async function generateVideoThumbnailAsync(
  localUri: string,
): Promise<VideoThumbnail | null> {
  const cached = cacheByUri.get(localUri);
  if (cached) return cached;

  const existing = pending.get(localUri);
  if (existing) return existing;

  const promise = (async (): Promise<VideoThumbnail | null> => {
    const thumb = await thumbMutex.runExclusive(() => generateOne(localUri));
    pending.delete(localUri);
    if (thumb) {
      cacheByUri.set(localUri, thumb);
      cacheOrder.push(localUri);
      evictIfNeeded();
    }
    return thumb;
  })();

  pending.set(localUri, promise);
  return promise;
}

/**
 * Превью-кадр для удалённого видео (URL из облака), которое ещё не скачано
 * на устройство. VK для видеодокументов почти никогда не отдаёт
 * `doc.preview.photo.sizes`, поэтому кадр декодируем на стороне клиента
 * через expo-video.
 *
 * Ограничения (чтобы не положить память, сеть и UI):
 *  - генерация сериализуется через общий мьютекс (один декодер одновременно);
 *  - одинаковый URL не декодируется дважды — результат кэшируется в памяти;
 *  - перед декодом ждём готовности источника (readyToPlay) с таймаутом, иначе
 *   удалённое видео может висеть в загрузке долго;
 *  - player.release() вызывается в finally, чтобы не удерживать декодер.
 *
 * Возвращает SharedRef<'image'>, пригодный для <Image> из expo-image.
 * Сохранять SharedRef в файл напрямую нельзя — кэш только в памяти (с LRU и
 * release()), что достаточно для сессии работы с вкладкой «Облако».
 */
const REMOTE_READY_POLL_INTERVAL_MS = 100;
const REMOTE_READY_MAX_WAIT_MS = 5000;
const REMOTE_THUMBNAIL_TIMEOUT_MS = 8000;
const MAX_REMOTE_CACHED_THUMBNAILS = 48;

const remoteCacheByUrl = new Map<string, VideoThumbnail>();
const remoteCacheOrder: string[] = [];
const remotePending = new Map<string, Promise<VideoThumbnail | null>>();

function evictRemoteIfNeeded(): void {
  while (remoteCacheByUrl.size > MAX_REMOTE_CACHED_THUMBNAILS) {
    const key = remoteCacheOrder.shift();
    if (!key) continue;
    remoteCacheByUrl.delete(key);
  }
}

async function waitForReady(player: VideoPlayer, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const status = player.status;
    if (status === "readyToPlay") return true;
    if (status === "error") return false;
    await new Promise((resolve) => setTimeout(resolve, REMOTE_READY_POLL_INTERVAL_MS));
  }
  return false;
}

async function generateRemoteOne(
  uri: string,
): Promise<VideoThumbnail | null> {
  let player: VideoPlayer | null = null;
  try {
    player = createVideoPlayer({ uri });
    const ready = await waitForReady(player, REMOTE_READY_MAX_WAIT_MS);
    if (!ready) return null;
    const thumbs = await Promise.race([
      player.generateThumbnailsAsync(THUMBNAIL_TIME_SEC, {
        maxWidth: MAX_THUMBNAIL_SIZE,
        maxHeight: MAX_THUMBNAIL_SIZE,
      }),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("Таймаут генерации кадра")), REMOTE_THUMBNAIL_TIMEOUT_MS),
      ),
    ]);
    return (thumbs as VideoThumbnail[])[0] ?? null;
  } catch {
    return null;
  } finally {
    player?.release?.();
  }
}

/**
 * Возвращает превью-кадр для удалённого видео по URL (или null). Вызов для
 * одного URL не запускает декодер повторно — результат кэшируется в памяти.
 * Плитка должна вызывать это только когда она видима на экране, и после
 * размонтирования не применять результат (проверять mounted-флаг).
 */
export async function generateRemoteVideoThumbnailAsync(
  uri: string,
): Promise<VideoThumbnail | null> {
  if (!uri) return null;

  const cached = remoteCacheByUrl.get(uri);
  if (cached) return cached;

  const existing = remotePending.get(uri);
  if (existing) return existing;

  const promise = (async (): Promise<VideoThumbnail | null> => {
    try {
      const thumb = await thumbMutex.runExclusive(() => generateRemoteOne(uri));
      if (thumb) {
        remoteCacheByUrl.set(uri, thumb);
        remoteCacheOrder.push(uri);
        evictRemoteIfNeeded();
      }
      return thumb;
    } finally {
      remotePending.delete(uri);
    }
  })();

  remotePending.set(uri, promise);
  return promise;
}

/** Очистить кэш превью локальных видео (например, при разлогинье/сбросе индекса). */
export function clearVideoThumbnailCache(): void {
  for (const thumb of cacheByUri.values()) {
    thumb?.release?.();
  }
  cacheByUri.clear();
  cacheOrder.length = 0;
  pending.clear();
}

/** Очистить кэш превью удалённых видео. */
export function clearRemoteVideoThumbnailCache(): void {
  for (const thumb of remoteCacheByUrl.values()) {
    thumb?.release?.();
  }
  remoteCacheByUrl.clear();
  remoteCacheOrder.length = 0;
  remotePending.clear();
}
