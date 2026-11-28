import { Ionicons } from "@expo/vector-icons";
import { useEventListener } from "expo";
import { Directory, File, Paths } from "expo-file-system";
import * as LegacyFS from "expo-file-system/legacy";
import { Image } from "expo-image";
import { Stack, useRouter } from "expo-router";
import { useVideoPlayer, VideoView } from "expo-video";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  Alert,
  FlatList,
  Modal,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  useWindowDimensions,
  View,
  ViewInstance,
} from "react-native";
import { Gesture, GestureDetector } from "react-native-gesture-handler";
import Animated, {
  ReduceMotion,
  useAnimatedStyle,
  useSharedValue,
  withTiming,
} from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { scheduleOnRN } from "react-native-worklets";
import {
  countCloudDocsByMsgId,
  getCloudDocKeysByMsgId,
  loadSettings,
  removeCloudDocByDocKey,
  removeLocalCloudLink,
  updateCloudDocUrls,
} from "../lib/db";
import {
  cancelDocDownload,
  deleteCloudDocsFromDevice,
  deleteDownloaded,
  deleteLocalMediaFiles,
  downloadCloudDoc,
  downloadDocToVkCloud,
  ensureDownloadPermission,
  getDocDeviceStatus,
  isDocDownloading,
  isDocDownloadPaused,
  pauseDocDownload,
  resumeDocDownload,
  subscribeDocDownload,
  DownloadCancelledError,
  VK_CLOUD_DIR,
  type DocDeviceStatus,
} from "../lib/downloads";
import { openFileWithChooser } from "../lib/openWith";
import { extFromName, getSafeDownloadName } from "../lib/downloadName";
import { PHOTO_EXTS, VIDEO_EXTS, fileIconForExt } from "../lib/fileKinds";
import {
  normalizeLocalUri,
  toFileUri,
  toLocalPath,
} from "../lib/localUri";
import {
  clearViewerSession,
  getViewerSession,
  removeViewerItemByMsgId,
  setViewerItems,
  ViewerItem,
} from "../lib/viewerStore";
import {
  deleteChatMessage,
  formatBytes,
  refreshDocUrl,
} from "../lib/vk";
import {
  ensureUploadPrivacyConfirmed,
  isLocalUriUploading,
  subscribeActiveUploads,
  startBackgroundLocalUpload,
} from "../lib/upload";

/** Временная папка для файлов, подготовленных к отправке во внешние приложения. */
function getShareTmpDir(): Directory {
  return new Directory(Paths.cache, "share_tmp");
}

/** Реально ли файл лежит на диске по file:// URI. */
async function fileExistsAsync(uri: string): Promise<boolean> {
  try {
    const info = await LegacyFS.getInfoAsync(toFileUri(uri));
    return info.exists ? true : false;
  } catch {
    return false;
  }
}

/** Код HTTP-ошибки из исключения скачивания (как в lib/downloads.ts). */
function extractHttpStatus(err: unknown): number {
  const message = String((err as any)?.message ?? err ?? "");
  const match = message.match(/HTTP\s+(\d{3})/i);
  return match ? Number(match[1]) : 0;
}

function ensureShareTmpDir(): void {
  const dir = getShareTmpDir();
  if (!dir.exists) dir.create({ intermediates: true, idempotent: true });
}

/**
 * Временный кэш картинок просмотра: когда expo-image не смогла открыть
 * VK-ссылку (редирект https://vk.com/doc… / таймаут / 403 после обновления
 * ссылки), качаем тот же файл через LegacyFS.downloadAsync (следует за
 * редиректами) во временную папку и открываем уже file:// — файл, который
 * реально доступен в ВК, гарантированно откроется во весь экран.
 */
const VIEWER_TMP_DIR = new Directory(Paths.cache, "viewer_tmp");
const VIEWER_CACHE_MAX_FILES = 40;

async function enforceViewerCacheLimit(): Promise<void> {
  try {
    if (!VIEWER_TMP_DIR.exists) return;
    const entries = VIEWER_TMP_DIR.list().filter((e) => e instanceof File);
    if (entries.length <= VIEWER_CACHE_MAX_FILES) return;
    const withMtime = await Promise.all(
      entries.map(async (e) => {
        const info = await LegacyFS.getInfoAsync(e.uri);
        return {
          entry: e as File,
          mtime: info.exists ? Number(info.modificationTime ?? 0) : 0,
        };
      }),
    );
    withMtime.sort((a, b) => a.mtime - b.mtime);
    for (const { entry } of withMtime.slice(
      0,
      entries.length - VIEWER_CACHE_MAX_FILES,
    )) {
      try {
        entry.delete();
      } catch {}
    }
  } catch {}
}

async function downloadImageToViewerCache(
  url: string,
  title: string,
  docKey?: string,
): Promise<string | null> {
  try {
    if (!VIEWER_TMP_DIR.exists)
      VIEWER_TMP_DIR.create({ intermediates: true, idempotent: true });
    await enforceViewerCacheLimit();
    const safeName =
      getSafeDownloadName(title, extFromName(title)) ||
      `viewer_${Date.now()}`;
    const fileName = docKey ? `${docKey}_${safeName}` : safeName;
    const dest = new File(VIEWER_TMP_DIR, fileName);
    try {
      if (dest.exists) dest.delete();
    } catch {}
    const res = await LegacyFS.downloadAsync(url, dest.uri);
    if (!res || (res.status != null && (res.status < 200 || res.status >= 300))) {
      return null;
    }
    if (!(await fileExistsAsync(dest.uri))) return null;
    return normalizeLocalUri(dest.uri);
  } catch {
    return null;
  }
}

async function cleanupViewerTmp(): Promise<void> {
  try {
    if (!VIEWER_TMP_DIR.exists) return;
    for (const entry of VIEWER_TMP_DIR.list()) {
      if (entry instanceof File) {
        try {
          entry.delete();
        } catch {}
      }
    }
  } catch {}
}

/**
 * Очистка старых временных файлов отправки. Не удаляем файл сразу после
 * Sharing.shareAsync: внешние приложения (Bluetooth и др.) читают
 * content:// URI асинхронно после возврата управления. Поэтому чистим
 * share_tmp перед подготовкой следующей отправки (и файлы старше 1 часа).
 */
async function cleanupShareTmp(maxAgeMs = 60 * 60 * 1000): Promise<void> {
  try {
    const dir = getShareTmpDir();
    if (!dir.exists) return;
    const cutoff = Date.now() - maxAgeMs;
    for (const entry of dir.list()) {
      if (!(entry instanceof File)) continue;
      let stale = false;
      try {
        const info = await LegacyFS.getInfoAsync(entry.uri);
        if (info.exists) {
          const raw = Number(info.modificationTime ?? 0);
          const mtime = raw > 1e12 ? raw : raw * 1000;
          stale = mtime > 0 && mtime < cutoff;
        } else {
          // Файла уже нет — временный мусор, удаляем.
          stale = true;
        }
      } catch {
        // Временная папка приложения — неразобранное тоже удаляем.
        stale = true;
      }
      if (stale) {
        try {
          entry.delete();
        } catch {}
      }
    }
  } catch {}
}

/**
 * Копирует файл во временную папку кэша под безопасным именем с расширением.
 * Гарантирует доступ FileProvider на Android для путей на внешней памяти и
 * имён с # / %.
 */
async function copyToShareTmp(
  srcUri: string,
  safeName: string,
): Promise<string> {
  ensureShareTmpDir();
  const dir = getShareTmpDir();
  const dest = new File(dir, safeName);
  try {
    if (dest.exists) dest.delete();
  } catch {}
  await new File(srcUri).copy(dest);
  if (!dest.exists) {
    throw new Error(
      "Не удалось подготовить временную копию файла для отправки.",
    );
  }
  return normalizeLocalUri(dest.uri);
}

/** MIME-тип (+ UTI для iOS) по расширению файла. */
function mimeTypeFor(ext: string): { mimeType: string; uti?: string } {
  const e = (ext || "").toLowerCase().replace(/^\./, "");
  switch (e) {
    case "jpg":
    case "jpeg":
      return { mimeType: "image/jpeg", uti: "public.jpeg" };
    case "png":
      return { mimeType: "image/png", uti: "public.png" };
    case "webp":
      return { mimeType: "image/webp" };
    case "gif":
      return { mimeType: "image/gif", uti: "com.compuserve.gif" };
    case "heic":
      return { mimeType: "image/heic", uti: "public.heic" };
    case "heif":
      return { mimeType: "image/heif", uti: "public.heif" };
    case "mp4":
      return { mimeType: "video/mp4", uti: "public.mpeg-4" };
    case "mov":
      return { mimeType: "video/quicktime", uti: "com.apple.quicktime-movie" };
    case "mkv":
      return { mimeType: "video/x-matroska", uti: "public.video" };
    case "webm":
      return { mimeType: "video/webm", uti: "public.video" };
    case "avi":
      return { mimeType: "video/x-msvideo", uti: "public.avi" };
    case "3gp":
      return { mimeType: "video/3gpp", uti: "public.3gpp" };
    case "pdf":
      return { mimeType: "application/pdf", uti: "com.adobe.pdf" };
    case "txt":
    case "log":
    case "md":
      return { mimeType: "text/plain", uti: "public.plain-text" };
    case "csv":
      return { mimeType: "text/csv", uti: "public.comma-separated-values-text" };
    case "json":
      return { mimeType: "application/json", uti: "public.json" };
    case "xml":
      return { mimeType: "application/xml", uti: "public.xml" };
    case "doc":
      return { mimeType: "application/msword" };
    case "docx":
      return {
        mimeType:
          "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      };
    case "xls":
      return { mimeType: "application/vnd.ms-excel" };
    case "xlsx":
      return {
        mimeType:
          "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      };
    case "ppt":
      return { mimeType: "application/vnd.ms-powerpoint" };
    case "pptx":
      return {
        mimeType:
          "application/vnd.openxmlformats-officedocument.presentationml.presentation",
      };
    case "rtf":
      return { mimeType: "application/rtf" };
    case "epub":
      return { mimeType: "application/epub+zip" };
    case "zip":
      return { mimeType: "application/zip", uti: "public.zip-archive" };
    case "rar":
      return { mimeType: "application/vnd.rar" };
    case "7z":
      return { mimeType: "application/x-7z-compressed" };
    case "tar":
      return { mimeType: "application/x-tar" };
    case "gz":
      return { mimeType: "application/gzip" };
    case "mp3":
      return { mimeType: "audio/mpeg", uti: "public.mp3" };
    case "wav":
      return { mimeType: "audio/wav" };
    case "ogg":
    case "opus":
      return { mimeType: "audio/ogg" };
    case "flac":
      return { mimeType: "audio/flac" };
    case "aac":
      return { mimeType: "audio/aac" };
    case "m4a":
      return { mimeType: "audio/mp4", uti: "public.mpeg-4-audio" };
    case "apk":
      return { mimeType: "application/vnd.android.package-archive" };
    default:
      return { mimeType: "*/*" };
  }
}

/**
 * Готовит локальную копию файла в Paths.cache/share_tmp для открытия/отправки
 * во внешнем приложении, и возвращает её file:// URI + MIME-тип (+ UTI для iOS).
 * Работает и для локальных файлов, и для облачных: при необходимости скачивает
 * файл, обновляя протухшую ссылку VK при 403/404.
 * Временный файл не удаляется сразу после возврата: сторонние приложения
 * читают content:// URI асинхронно уже после того, как управление вернулось.
 */
async function prepareLocalFileForExternalApp(
  item: ViewerItem,
): Promise<{ localFileUri: string; mimeType: string; uti?: string }> {
  await cleanupShareTmp();
  const rawExt = (item.ext || extFromName(item.title) || "")
    .replace(/^\./, "")
    .toLowerCase();
  const { mimeType, uti } = mimeTypeFor(rawExt);
  const safeName = getSafeDownloadName(item.title, rawExt) || `file_${Date.now()}`;

  let localFileUri: string | null = null;

  if (item.isLocal) {
    // Локальный файл: копируем во временную папку кэша под безопасным именем —
    // FileProvider на Android надёжно отдаёт такой файл даже для путей на
    // внешней памяти и имён с # / %.
    if (item.url.startsWith("file://")) {
      localFileUri = await copyToShareTmp(item.url, safeName);
    } else {
      // content:// и др. валидные URI отдаём как есть.
      localFileUri = item.url;
    }
  } else {
    // Облачный файл: отдаём уже скачанную копию — без лишнего трафика.
    let localUri: string | null = null;
    if (item.docKey) {
      const status = await getDocDeviceStatus(item.docKey);
      if (
        status.onDevice &&
        status.localUri &&
        status.localUri.startsWith("file://") &&
        (await fileExistsAsync(status.localUri))
      ) {
        localUri = await copyToShareTmp(toFileUri(status.localUri), safeName);
      }
    }
    if (!localUri) {
      if (!item.docKey || !item.msgId) {
        throw new Error("Не удалось подготовить файл облака для отправки.");
      }
      const s = await loadSettings();
      let url = item.url;
      let triedRefresh = false;
      ensureShareTmpDir();
      const tmpDir = getShareTmpDir();
      const tmpFile = new File(tmpDir, safeName);
      try {
        if (tmpFile.exists) tmpFile.delete();
      } catch {}
      for (;;) {
        try {
          const res = await LegacyFS.downloadAsync(url, tmpFile.uri);
          if (
            !res ||
            (res.status != null && (res.status < 200 || res.status >= 300))
          ) {
            throw new Error(`HTTP ${res?.status ?? "unknown"}`);
          }
          break;
        } catch (err: any) {
          const status = extractHttpStatus(err);
          if (
            !triedRefresh &&
            (status === 403 || status === 404) &&
            s.vkToken &&
            s.peerId
          ) {
            triedRefresh = true;
            const fresh = await refreshDocUrl(
              s.vkToken,
              Number(s.peerId),
              item.msgId,
              item.docKey,
            );
            if (fresh && fresh !== url) {
              await updateCloudDocUrls([
                { docKey: item.docKey, url: fresh },
              ]);
              url = fresh;
              continue;
            }
          }
          throw err;
        }
      }
      if (!(await fileExistsAsync(tmpFile.uri))) {
        throw new Error("Файл не был скачан.");
      }
      localUri = normalizeLocalUri(tmpFile.uri);
    }
    localFileUri = localUri;
  }

  if (!localFileUri) {
    throw new Error("Не удалось подготовить файл для открытия.");
  }
  return { localFileUri, mimeType, uti };
}

/**
 * file:// → content:// (через FileProvider в Paths.cache) для безопасной
 * отдачи сторонним приложениям на Android.
 */
async function toSharableContentUri(localFileUri: string): Promise<string> {
  if (localFileUri.startsWith("content://")) return localFileUri;
  try {
    const contentUri = new File(localFileUri).contentUri;
    if (contentUri) return contentUri;
  } catch {}
  return await LegacyFS.getContentUriAsync(localFileUri);
}

function ZoomableImage({
  uri,
  previewUri,
  width,
  height,
  isZoomed,
  onZoomChange,
  isActiveSlide = false,
  initiallyLoaded = false,
  slideKey,
  item,
  onSlideLoad,
  onSlideError,
}: {
  uri: string;
  /** Превью/миниатюра: показывается вместо чёрного экрана во время загрузки оригинала. */
  previewUri?: string;
  width: number;
  height: number;
  isZoomed: boolean;
  onZoomChange: (zoomed: boolean) => void;
  /** Активный слайд в FlatList — получает приоритет загрузки/декодирования. */
  isActiveSlide?: boolean;
  /** Превью уже завершило загрузку в этой сессии просмотра — плашку не показываем. */
  initiallyLoaded?: boolean;
  /** Ключ слайда (docKey ?? url) — передаётся в колбэки загрузки/ошибки. */
  slideKey?: string;
  item?: ViewerItem;
  onSlideLoad?: (key: string) => void;
  onSlideError?: (item: ViewerItem, message: string) => void;
}) {
  const scale = useSharedValue(1);
  const savedScale = useSharedValue(1);
  const tx = useSharedValue(0);
  const ty = useSharedValue(0);
  const savedTx = useSharedValue(0);
  const savedTy = useSharedValue(0);
  const isFile = uri.startsWith("file://");
  const [loading, setLoading] = useState(!isFile && !initiallyLoaded);
  const [error, setError] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(initiallyLoaded);
  // Реальный прогресс скачивания оригинала (onProgress expo-image).
  const [progress, setProgress] = useState<{ loaded: number; total: number } | null>(null);
  // Миниатюра не загрузилась (чёрный экран) — показывать центральный спиннер вместо плашки.
  const [previewError, setPreviewError] = useState(false);
  // URI последнего успешно загруженного оригинала этого слайда — зеркало
  // loadedUriRef, безопасное для чтения при рендере (refs в рендере читать нельзя).
  const [resolvedLoadedUri, setResolvedLoadedUri] = useState<string | null>(null);
  const mountedRef = useRef(true);
  // URI, который уже успешно загрузился (onLoad сработал) — чтобы не
  // перетирать loading в true при повторном входе в эффект по тому же uri
  // (экпо-image может не вызвать onLoad повторно для памяти/диска).
  const loadedUriRef = useRef<string | null>(null);
  // Время срабатывания onLoadStart — для __DEV__-логов с метками мс.
  const loadStartTimeRef = useRef<number>(0);

  const source = useMemo(() => ({ uri }), [uri]);
  const previewSource = useMemo(
    () => (previewUri ? { uri: previewUri } : undefined),
    [previewUri],
  );
  const mediaStyle = useMemo(() => ({ width, height }), [width, height]);
  const previewStyle = useMemo(
    () => ({ position: "absolute" as const, width, height }),
    [width, height],
  );

  useEffect(() => {
    mountedRef.current = true;
    const isFile = uri.startsWith("file://");
    if (!isFile && loadedUriRef.current === uri) return;
    setError(null);
    setLoaded(initiallyLoaded);
    setLoading(!isFile && !initiallyLoaded);
    loadStartTimeRef.current = 0;
    setProgress(null);
    setPreviewError(false);
    return () => {
      mountedRef.current = false;
    };
  }, [uri, initiallyLoaded]);

  const clampPan = (val: number, maxVal: number) => {
    "worklet";
    return Math.max(-maxVal, Math.min(maxVal, val));
  };

  const doubleTap = useMemo(
    () =>
      Gesture.Tap()
        .numberOfTaps(2)
        .onEnd(() => {
          const timingCfg = {
            duration: 180,
            reduceMotion: ReduceMotion.Never,
          };
          if (scale.value > 1.05) {
            scale.value = withTiming(1, timingCfg);
            savedScale.value = 1;
            tx.value = withTiming(0, timingCfg);
            ty.value = withTiming(0, timingCfg);
            savedTx.value = 0;
            savedTy.value = 0;
            scheduleOnRN(onZoomChange, false);
          } else {
            scale.value = withTiming(2.5, timingCfg);
            savedScale.value = 2.5;
            scheduleOnRN(onZoomChange, true);
          }
        }),
    // Shared values из useSharedValue стабильны между рендерами, поэтому
    // в зависимостях их не держим: мутировать их внутри жеста безопасно,
    // а линтер React Compiler иначе считает это изменением аргумента хука.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [onZoomChange],
  );

  const pinch = useMemo(
    () =>
      Gesture.Pinch()
        .onUpdate((e) => {
          scale.value = Math.max(1, Math.min(5, savedScale.value * e.scale));
        })
        .onEnd(() => {
          const timingCfg = {
            duration: 150,
            reduceMotion: ReduceMotion.Never,
          };
          if (scale.value <= 1.05) {
            scale.value = withTiming(1, timingCfg);
            savedScale.value = 1;
            tx.value = withTiming(0, timingCfg);
            ty.value = withTiming(0, timingCfg);
            savedTx.value = 0;
            savedTy.value = 0;
            scheduleOnRN(onZoomChange, false);
          } else {
            savedScale.value = scale.value;
            scheduleOnRN(onZoomChange, true);
          }
        }),
    // Те же стабильные shared values — см. комментарий выше.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [onZoomChange],
  );

  const pan = useMemo(
    () =>
      Gesture.Pan()
        .enabled(isZoomed)
        .onUpdate((e) => {
          const maxX = Math.max(0, ((scale.value - 1) * width) / 2);
          const maxY = Math.max(0, ((scale.value - 1) * height) / 2);
          tx.value = clampPan(savedTx.value + e.translationX, maxX);
          ty.value = clampPan(savedTy.value + e.translationY, maxY);
        })
        .onEnd(() => {
          savedTx.value = tx.value;
          savedTy.value = ty.value;
        }),
    // Те же стабильные shared values — см. комментарий выше.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [height, isZoomed, width],
  );

  const composed = useMemo(
    () => Gesture.Simultaneous(doubleTap, pinch, pan),
    [doubleTap, pan, pinch],
  );

  const animStyle = useAnimatedStyle(() => ({
    transform: [
      { translateX: tx.value },
      { translateY: ty.value },
      { scale: scale.value },
    ],
  }));

  const handleLoadStart = useCallback(() => {
    // Уже загруженный/кешированный URI — не сбрасываем загрузку и не
    // показываем спиннер: expo-image может не вызвать onLoad повторно
    // для памяти/диска, и плашка зависнет навсегда.
    if (loadedUriRef.current === uri || initiallyLoaded) return;
    setError(null);
    loadStartTimeRef.current = Date.now();
    setProgress(null);
    setPreviewError(false);
    setLoading(true);
    if (__DEV__) {
      console.log(`[ViewerImage] start uri=${uri} t=0ms ${width}x${height}`);
    }
  }, [uri, initiallyLoaded, width, height, setError, setLoading, setProgress, setPreviewError]);

  const handleProgress = useCallback(
    (e: any) => {
      if (!mountedRef.current) return;
      // expo-image v58: loaded и total приходят прямо в событии, а не в
      // e.nativeEvent — иначе получаем спам предупреждений и 0/0.
      const loadedBytes = Number(e?.loaded ?? 0);
      const totalBytes = Number(e?.total ?? 0);
      setProgress({ loaded: loadedBytes, total: totalBytes });
      if (__DEV__) {
        const t = Date.now() - loadStartTimeRef.current;
        const pct = totalBytes
          ? Math.round((loadedBytes / totalBytes) * 100)
          : -1;
        console.log(
          `[ViewerImage] progress uri=${uri} t=${t}ms ${loadedBytes}/${totalBytes}${totalBytes ? ` (${pct}%)` : ""}`,
        );
      }
    },
    [uri, setProgress],
  );

  const handleLoad = useCallback(() => {
    if (!mountedRef.current) return;
    loadedUriRef.current = uri;
    setResolvedLoadedUri(uri);
    setLoaded(true);
    setLoading(false);
    setError(null);
    setProgress(null);
    if (__DEV__) {
      const t = Date.now() - loadStartTimeRef.current;
      console.log(`[ViewerImage] load uri=${uri} t=${t}ms ${width}x${height}`);
    }
    if (slideKey) {
      onSlideLoad?.(slideKey);
    }
  }, [onSlideLoad, slideKey, uri, setLoaded, setLoading, setError, setResolvedLoadedUri, width, height, setProgress]);

  const handleError = useCallback(
    (e: any) => {
      if (!mountedRef.current) return;
      const message = (e as { error?: string })?.error ?? "Не удалось загрузить изображение";
      setError(message);
      setLoading(false);
      setProgress(null);
      if (__DEV__) {
        const t = Date.now() - loadStartTimeRef.current;
        console.log(`[ViewerImage] error uri=${uri} t=${t}ms ${message}`);
      }
      if (item) onSlideError?.(item, message);
    },
    [item, onSlideError, setError, setLoading, uri, setProgress],
  );

  const handleLoadEnd = useCallback(() => {
    if (!mountedRef.current) return;
    setLoading(false);
    if (__DEV__) {
      const t = Date.now() - loadStartTimeRef.current;
      console.log(`[ViewerImage] loadEnd uri=${uri} t=${t}ms`);
    }
  }, [setLoading, uri]);

  const handlePreviewError = useCallback(() => {
    setPreviewError(true);
    if (__DEV__) {
      console.log(`[ViewerImage] previewError previewUri=${previewUri}`);
    }
  }, [previewUri, setPreviewError]);
  
  return (
    <GestureDetector gesture={composed}>
      <Animated.View style={[{ width, height }, styles.center, animStyle]}>
        {/* Фоновое превью: пока оригинал не загружен, мгновенно берётся из
            кэша expo-image (ту же миниатюру уже загрузил CloudTile). */}
        {previewSource && !loaded && (
          <Image
            source={previewSource}
            cachePolicy="memory-disk"
            contentFit="contain"
            transition={0}
            style={previewStyle}
            onError={handlePreviewError}
          />
        )}
        {/* Оригинал грузим только для активного слайда (или уже
            загруженного): соседние слайды FlatList не тянут по сети
            тяжёлые оригиналы и не декодируют их одновременно. */}
        {(isActiveSlide || loaded) && (
          <Image
            source={source}
            cachePolicy={isFile ? "none" : "memory-disk"}
            priority={isActiveSlide ? "high" : "low"}
            transition={120}
            style={mediaStyle}
            contentFit="contain"
            allowDownscaling={true}
            onLoadStart={handleLoadStart}
            onProgress={handleProgress}
            onLoad={handleLoad}
            onLoadEnd={handleLoadEnd}
            onError={handleError}
          />
        )}
        {/* Индикатор загрузки — абсолютный оверлей вне зоны анимации зума;
            никогда не заходит под нижнюю панель (footer). */}
        {loading &&
          !loaded &&
          !error &&
          (isActiveSlide || loaded) &&
          !(initiallyLoaded || (isFile && resolvedLoadedUri === uri)) && (
          <View style={styles.loadingOverlay} pointerEvents="none">
            {previewUri && !previewError ? (
              <View style={styles.loadingBadge}>
                <ActivityIndicator size="small" color="#f0f4f8" />
                <Text style={styles.loadingText}>
                  {progress && progress.total
                    ? `Загрузка фото: ${Math.round((progress.loaded / progress.total) * 100)}%`
                    : "Загрузка фото…"}
                </Text>
              </View>
            ) : (
              // Нет превью — экран чёрный, спиннер ровно по центру области просмотра.
              <ActivityIndicator size="large" color="#f0f4f8" />
            )}
          </View>
        )}
      </Animated.View>
    </GestureDetector>
  );
}

/**
 * Активный видеослайд (P-15): нативный плеер создаётся только для него.
 * Неактивные слайды вообще не монтируют VideoView, поэтому в памяти
 * не держится до 3 декодеров одновременно (windowSize={3}).
 */
function ActiveVideoSlide({
  uri,
  width,
  height,
  item,
  onSlideError,
}: {
  uri: string;
  width: number;
  height: number;
  item?: ViewerItem;
  onSlideError?: (item: ViewerItem, message: string) => void;
}) {
  const player = useVideoPlayer(uri, (p) => {
    p.loop = false;
    p.play();
  });

  const onPlayerError = useCallback(() => {
    if (item) onSlideError?.(item, "Не удалось загрузить видео");
  }, [item, onSlideError]);

  // Протухшая ссылка VK проявляется как status === 'error': один раз
  // пробуем обновить её в родительском экране.
  useEventListener(player, "statusChange", ({ status }) => {
    if (status === "error") onPlayerError();
  });

  return (
    <View style={{ width, height }}>
      <VideoView
        player={player}
        style={styles.media}
        nativeControls
        contentFit="contain"
      />
    </View>
  );
}

function VideoSlide({
  uri,
  width,
  height,
  isActive,
  slideKey,
  item,
  onSlideError,
}: {
  uri: string;
  width: number;
  height: number;
  isActive: boolean;
  /** Ключ слайда (docKey ?? url) — передаётся в колбэк ошибки. */
  slideKey?: string;
  item?: ViewerItem;
  onSlideError?: (item: ViewerItem, message: string) => void;
}) {
  if (!isActive) {
    return (
      <View style={[styles.center, { width, height }]}>
        <Ionicons name="videocam" size={44} color="#4a5568" />
      </View>
    );
  }

  return (
    <ActiveVideoSlide
      uri={uri}
      width={width}
      height={height}
      item={item}
      onSlideError={onSlideError}
    />
  );
}

/**
 * Безопасный слайд не-медиа файла (PDF, ZIP, DOCX и др.): только карточка
 * с иконкой, расширением, именем и размером — без загрузки содержимого.
 */
function FileSlide({
  item,
  width,
  height,
}: {
  item: ViewerItem;
  width: number;
  height: number;
}) {
  const ext = (item.ext || extFromName(item.title)).toLowerCase();
  return (
    <View style={[styles.center, styles.fileSlide, { width, height }]}>
      <View style={styles.fileSlideCard}>
        <Ionicons name={fileIconForExt(ext)} size={56} color="#7cc4ff" />
        {ext ? (
          <Text style={styles.fileSlideExt}>.{ext.toUpperCase()}</Text>
        ) : null}
        <Text style={styles.fileSlideTitle} numberOfLines={3}>
          {item.title}
        </Text>
        <Text style={styles.fileSlideSize}>{formatBytes(item.size)}</Text>
      </View>
    </View>
  );
}

export default function ViewerScreen() {
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const { width, height } = useWindowDimensions();
  // Реальная высота контейнера просмотра между верхней и нижней панелями
  // измеряется через onLayout; до первого layout — безопасный fallback.
  const [stageHeight, setStageHeight] = useState<number | null>(null);

  const onStageLayout = useCallback(
    (e: any) => {
      const h = e.nativeEvent.layout.height;
      if (h > 0 && stageHeight !== h) setStageHeight(h);
    },
    [stageHeight],
  );

  const session = useMemo(() => getViewerSession(), []);
  const [items, setItems] = useState<ViewerItem[]>(session.items);
  const [activeIndex, setActiveIndex] = useState(session.initialIndex);
  const [isZoomed, setIsZoomed] = useState(false);
  const [downloading, setDownloading] = useState(false);
  const [downloadPaused, setDownloadPaused] = useState(false);
  const [deletingLocal, setDeletingLocal] = useState(false);
  const [deletingChat, setDeletingChat] = useState(false);
  // Файл из реестра активных выгрузок — выгружается прямо сейчас (в т. ч.
  // из другого окна просмотра после возврата на вкладку «Устройство»).
  const [currentIsUploading, setCurrentIsUploading] = useState(false);
  const [downloadPct, setDownloadPct] = useState(0);
  const [deviceStatus, setDeviceStatus] = useState<DocDeviceStatus>({
    onDevice: false,
    inVkCloud: false,
    localUri: null,
  });
  const mountedRef = useRef(true);
  const [showInfo, setShowInfo] = useState(false);
  const [mediaInfo, setMediaInfo] = useState<{
    url: string;
    width: number;
    height: number;
  } | null>(null);
  const [shareMenu, setShareMenu] = useState(false);
  const [sharing, setSharing] = useState(false);
  const [menuAnchor, setMenuAnchor] = useState<{ top: number; right: number } | null>(null);
  // Снимок элемента на момент открытия меню — пункты меню работают с ним, а не
  // с текущим слайдом (пользователь мог листать, пока меню открыто).
  // Состояние вместо ref: значение читается при рендере пунктов меню (что
  // запрещено для ref.current), а пишется только в обработчике открытия меню.
  const [menuItemSnapshot, setMenuItemSnapshot] = useState<ViewerItem | null>(null);
  const moreBtnRef = useRef<ViewInstance | null>(null);
  // URI, которые уже успешно загрузили onLoad в текущей сессии просмотра —
  // для них не показываем плашку «Зарзагрузка оригала…» и не сбрасываем
  // загрузку при повторном попадании на слайд. Очищается при закрытии экрана.
  const loadedUrisRef = useRef<Set<string>>(new Set());

  const current = items[activeIndex];
  const showTopBar = Boolean(current && (current.isLocal || !!current.msgId));
  const itemsRef = useRef(items);
  const currentKey = current ? (current.docKey ?? current.url) : "";
  // Ресурс просмотра по ключу слайда (docKey ?? url): локальная копия
  // (file://) приоритетнее временной ссылки VK, которая может протухнуть.
  // Хранение по ключу — вместо единого sourceUri на весь экран — позволяет
  // каждому слайду (в т.ч. предпредзагруженным windowSize={3}) загружать
  // свою актуальную ссылку.
  const [resolvedUrls, setResolvedUrls] = useState<Record<string, string>>({});
  const resolvedUrlsRef = useRef(resolvedUrls);
  useEffect(() => {
    resolvedUrlsRef.current = resolvedUrls;
  });
  // Ошибки загрузки по ключу слайда; оверлей с «Повторить» показывается только
  // для текущего слайда — ошибки неактивных слайдов записываются, но не всплывают.
  const [slideErrors, setSlideErrors] = useState<Record<string, string>>({});
  // doc_key, для которых уже один раз пытались refreshStaleUrl (защита от цикла).
  const retriedKeysRef = useRef<Set<string>>(new Set());
  // Инкремент по ключу слайда пересобирает только ZoomableImage/
  // ActiveVideoSlide этого слайда — форсирует повторную загрузку после
  // «Повторить» или обновления ссылки, не перемонтируя соседние.
  const [slideVersions, setSlideVersions] = useState<Record<string, number>>({});

  useEffect(() => {
    itemsRef.current = items;
  }, [items]);

  /**
   * Временная ссылка VK протухает. Если картинка/видео не загрузились,
   * один раз запрашиваем свежий url, сохраняем его в cloud_docs и
   * подменяем в текущей сессии просмотра.
   */
  /**
   * Временная ссылка VK протухает. Запрашиваем свежий url через
   * messages.getById, сохраняем в cloud_docs и подменяем в сессии просмотра.
   * Вызов можно повторять (блокировки на «один раз» больше нет — повтор
   * инициируется только пользователем кнопкой «Повторить»).
   */
  const refreshStaleUrl = useCallback(
    async (item: ViewerItem | undefined): Promise<string | null> => {
      if (!item || item.isLocal || !item.docKey || !item.msgId) return null;
      const docKey = item.docKey;
      try {
        const s = await loadSettings();
        if (!s.vkToken || !s.peerId) return null;
        const fresh = await refreshDocUrl(
          s.vkToken,
          Number(s.peerId),
          item.msgId,
          docKey,
        );
        if (!fresh) return null;
        await updateCloudDocUrls([{ docKey, url: fresh }]);
        const next = itemsRef.current.map((it) =>
          it.docKey === docKey ? { ...it, url: fresh } : it,
        );
        itemsRef.current = next;
        setItems(next);
        setViewerItems(next);
        return fresh === item.url ? null : fresh;
      } catch (error) {
        if (__DEV__) {
          console.warn("refreshStaleUrl failed:", error);
        }
        return null;
      }
    },
    [],
  );

  useEffect(() => {
    let cancelled = false;

    const resolveSourceAndStatus = async () => {
      if (!current) {
        if (!cancelled) {
          setDeviceStatus({ onDevice: false, inVkCloud: false, localUri: null });
          setDownloading(false);
          setDownloadPaused(false);
          setDownloadPct(0);
        }
        return;
      }
      if (current.isLocal || !current.docKey) {
        if (!cancelled) {
          setResolvedIfChanged(current.url);
          setDeviceStatus({ onDevice: false, inVkCloud: false, localUri: null });
          setDownloading(false);
          setDownloadPaused(false);
          setDownloadPct(0);
        }
        return;
      }
      let status: DocDeviceStatus = {
        onDevice: false,
        inVkCloud: false,
        localUri: null,
      };
      let downloading = false;
      let paused = false;
      try {
        status = await getDocDeviceStatus(current.docKey);
        downloading = isDocDownloading(current.docKey);
        paused = downloading && isDocDownloadPaused(current.docKey);
      } catch {
        status = { onDevice: false, inVkCloud: false, localUri: null };
        downloading = false;
        paused = false;
      }
      // Локальная копия (file://) приоритетнее временной ссылки VK, которая
      // может протухнуть или выдавать редирект/ошибку в expo-image.
      const local = status.localUri ?? current.localUri;
      const target = status.onDevice && local ? local : current.url;
      if (!cancelled) {
        setResolvedIfChanged(target);
        setDeviceStatus(status);
        setDownloading(downloading);
        setDownloadPaused(paused);
        if (!status.onDevice && !downloading) setDownloadPct(0);
      }
    };

    // Не перезаписываем resolvedUrls, если целевой URI уже совпадает с
    // текущим (или ничего не было и цель — исходный item.url): иначе при
    // открытии локального файла происходит лишний ререндер всего FlatList.
    const setResolvedIfChanged = (target: string) => {
      const prev = resolvedUrlsRef.current;
      if (prev[currentKey] === target || (!prev[currentKey] && target === current.url)) {
        return;
      }
      setResolvedUrls((prev) => ({ ...prev, [currentKey]: target }));
    };

    // Проверка асинхронная, поэтому setState не вызывается синхронно в эффекте.
    void resolveSourceAndStatus();

    // Подписка на прогресс фоновой загрузки того же документа (начиналась,
    // например, на другом экране или до размонтирования этого экрана).
    let unsubscribe: (() => void) | undefined;
    if (current?.docKey) {
      const docKey = current.docKey;
      unsubscribe = subscribeDocDownload(
        docKey,
        (frac) => {
          if (!cancelled) {
            setDownloading(true);
            setDownloadPaused(isDocDownloadPaused(docKey));
            setDownloadPct(Math.round(frac * 100));
          }
        },
        (ok) => {
          if (!cancelled) {
            setDownloading(false);
            setDownloadPaused(false);
            setDownloadPct(ok ? 100 : 0);
            if (ok) {
              void getDocDeviceStatus(docKey).then((status) => {
                if (cancelled) return;
                setDeviceStatus(status);
                if (status.localUri) {
                  const localUri = status.localUri;
                  setResolvedUrls((prev) => ({ ...prev, [currentKey]: localUri }));
                }
              });
            }
          }
        },
      );
    }

    return () => {
      cancelled = true;
      unsubscribe?.();
    };
  }, [current, currentKey]);

  useEffect(() => {
    if (!current || !showInfo) return;
    if (!PHOTO_EXTS.has((current.ext ?? "").toLowerCase())) return;
    // Размеры уже известны из preview VK — оригинал не скачиваем (P-09).
    if ((current.width ?? 0) > 0 && (current.height ?? 0) > 0) return;
    // Для удалённых файлов вообще не тянем оригинал только ради размеров.
    if (!current.isLocal) return;
    const url = current.url;
    let cancelled = false;
    Image.loadAsync(url)
      .then((ref) => {
        if (cancelled) return;
        setMediaInfo({ url, width: ref.width, height: ref.height });
      })
      .catch(() => {
        if (!cancelled) setMediaInfo(null);
      });
    return () => {
      cancelled = true;
    };
  }, [current, showInfo]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      clearViewerSession();
      void cleanupViewerTmp();
    };
  }, []);

  // Очищаем набор загруженных URI при закрытии экрана — новая сессия
  // просмотра начинается с чистого кэша.
  useEffect(() => {
    const loadedUris = loadedUrisRef.current;
    return () => {
      loadedUris.clear();
    };
  }, []);

  // Реестр активных выгрузок: если текущий локальный файл выгружается
  // (в т. ч. после возврата с вкладки «Устройство»), блокируем его действия
  // и показываем бейдж «Выгружается…» вместо кнопок.
  useEffect(() => {
    const update = () => {
      if (!mountedRef.current) return;
      setCurrentIsUploading(
        Boolean(
          current && current.isLocal && isLocalUriUploading(current.url),
        ),
      );
    };
    update();
    const unsub = subscribeActiveUploads(update);
    return () => unsub();
  }, [current]);

  const handleZoomChange = useCallback((zoomed: boolean) => {
    setIsZoomed(zoomed);
  }, []);

  /**
   * Успешная загрузка слайда: запоминаем URI в наборе загруженных этой
   * сессией (чтобы не показывать плашку «Зарзагрузка оригала…» при
   * повторном попадании на слайд) и снимаем ошибку текущего слайда.
   */
  const handleSlideLoad = useCallback((key: string) => {
    const item = itemsRef.current.find((it) => (it.docKey ?? it.url) === key);
    const loadedUri = resolvedUrlsRef.current[key] ?? item?.url;
    if (loadedUri) loadedUrisRef.current.add(loadedUri);
    if (key === currentKey) {
      setSlideErrors((prev) => {
        if (!(key in prev)) return prev;
        const next = { ...prev };
        delete next[key];
        return next;
      });
    }
  }, [currentKey]);

  /**
   * Ошибка загрузки слайда: запоминает по ключа слайда, один раз пробует
   * обновить протухшую ссылку VK, а при неудаче — скачивает файл во
   * временный кэш как file:// (надёжный fallback для vk.com/doc…).
   */
  const handleSlideError = useCallback(
    async (item: ViewerItem, message: string) => {
      if (!mountedRef.current) return;
      const key = item.docKey ?? item.url;
      const isVideo = VIDEO_EXTS.has((item.ext ?? "").toLowerCase());
      // Очищаем ошибку сразу при запуске восстановления, чтобы оверлей с
      // «Повторить» не застрял на экране (в т. ч. для видео, у которого нет
      // onLoad, который бы очистил ошибку после успешной загрузки).
      setSlideErrors((prev) => {
        const next = { ...prev };
        delete next[key];
        return next;
      });

      const alreadyRetried = retriedKeysRef.current.has(key);
      if (!alreadyRetried && item.docKey && item.msgId) {
        retriedKeysRef.current.add(key);
        const fresh = await refreshStaleUrl(item);
        if (!mountedRef.current) return;
        if (fresh) {
          setResolvedUrls((prev) => ({ ...prev, [key]: fresh }));
          setSlideVersions((v) => ({ ...v, [key]: (v[key] ?? 0) + 1 }));
          return; // ждём повторной загрузки уже по свежей ссылке
        }
      }

      // Fallback для VK-ссылок: только для изображений — не скачиваем тяжёлое
      // видео целиком в кэш картинок. Для видео оверлей ошибки останется,
      // пользователь сможет нажать «Повторить».
      const sourceUrl = resolvedUrlsRef.current[key] ?? item.url;
      if (!isVideo && sourceUrl.startsWith("http")) {
        const cached = await downloadImageToViewerCache(
          sourceUrl,
          item.title,
          item.docKey,
        );
        if (!mountedRef.current) return;
        if (cached) {
          setResolvedUrls((prev) => ({ ...prev, [key]: cached }));
          setSlideVersions((v) => ({ ...v, [key]: (v[key] ?? 0) + 1 }));
          return;
        }
      }

      // Все попытки восстановления исчерпаны — фиксируем ошибку, оверлей
      // с «Повторить» покажется для текущего слайда.
      setSlideErrors((prev) => ({ ...prev, [key]: message }));
    },
    [refreshStaleUrl],
  );

  const handleRetrySlide = useCallback(async () => {
    if (!current) return;
    const key = currentKey;
    const lastErr = slideErrors[key] ?? "Повторная загрузка";
    retriedKeysRef.current.delete(key);
    setSlideErrors((prev) => {
      if (!(key in prev)) return prev;
      const next = { ...prev };
      delete next[key];
      return next;
    });
    if (current.isLocal) {
      setSlideVersions((v) => ({ ...v, [key]: (v[key] ?? 0) + 1 }));
      return;
    }
    await handleSlideError(current, lastErr);
  }, [current, currentKey, slideErrors, handleSlideError]);

  // Прямой объект options (не функция): иначе Expo Router ругается на
  // «Stack.Screen: Function-form options are not supported».
  // headerRight вынесен в useCallback, чтобы не перерендерить заголовок
  // при каждом рендере; сам заголовок пересчитывается при каждом рендере,
  // поэтому корректно обновляется при свайпе слайдов (activeIndex/current).
  const headerRight = useCallback(
    () => (
      <Pressable
        style={styles.infoBtn}
        onPress={() => setShowInfo(true)}
        hitSlop={8}
      >
        <Ionicons
          name="information-circle-outline"
          size={24}
          color="#f0f4f8"
        />
      </Pressable>
    ),
    [],
  );

  const handleDownload = async () => {
    if (!current) return;
    // Модульный реестр уже дедуплицирует загрузки по docKey. Если загрузка
    // уже идёт, эта же кнопка работает как «Пауза» / «Продолжить».
    if (current.docKey && isDocDownloading(current.docKey)) {
      if (isDocDownloadPaused(current.docKey)) {
        if (resumeDocDownload(current.docKey) && mountedRef.current) {
          setDownloadPaused(false);
        }
      } else {
        const paused = await pauseDocDownload(current.docKey);
        if (paused && mountedRef.current) {
          setDownloadPaused(true);
        }
      }
      return;
    }
    if (deviceStatus.onDevice) return;
    if (!mountedRef.current) return;
    setDownloading(true);
    setDownloadPaused(false);
    setDownloadPct(0);
    try {
      // Медиа требует доступа к галерее; для документов (PDF/ZIP) достаточно
      // записи в Pictures/vkCloud, которую проверит сам downloadDocToVkCloud.
      const ext = ((current.ext ?? "") || extFromName(current.title))
        .toLowerCase();
      const isMediaFile = PHOTO_EXTS.has(ext) || VIDEO_EXTS.has(ext);
      if (isMediaFile) {
        const ok = await ensureDownloadPermission();
        if (!ok) {
          if (!mountedRef.current) return;
          Alert.alert(
            "Нет доступа",
            "Разреши сохранение в галерею или выдай «Доступ ко всем файлам» в настройках Android.",
          );
          setDownloading(false);
          setDownloadPct(0);
          return;
        }
      }

      if (current.docKey) {
        await downloadCloudDoc(
          {
            doc_key: current.docKey,
            msg_id: current.msgId ?? 0,
            url: current.url,
            title: current.title,
            ext: current.ext,
          },
          { onProgress: (frac) => setDownloadPct(Math.round(frac * 100)) },
        );
      } else {
        await downloadDocToVkCloud(current.url, current.title, current.ext, {
          onProgress: (frac) => setDownloadPct(Math.round(frac * 100)),
        });
      }
      if (!mountedRef.current) return;
      const status = current.docKey
        ? await getDocDeviceStatus(current.docKey)
        : { onDevice: true, inVkCloud: true, localUri: null };
      if (!mountedRef.current) return;
      setDeviceStatus(status);
      if (status.localUri && current.docKey) {
        const localUri = status.localUri;
        const next = itemsRef.current.map((it) =>
          it.docKey === current.docKey ? { ...it, localUri } : it,
        );
        itemsRef.current = next;
        setItems(next);
        setViewerItems(next);
        setResolvedUrls((prev) => ({ ...prev, [currentKey]: localUri }));
      }
    } catch (e: any) {
      if (!mountedRef.current) return;
      if (e instanceof DownloadCancelledError) return;
      Alert.alert("Ошибка скачивания", e?.message ?? String(e));
    } finally {
      if (!mountedRef.current) return;
      setDownloading(false);
      setDownloadPaused(false);
      setDownloadPct(0);
    }
  };

  /** Полная отмена загрузки (в отличие от паузы удаляет недокачанный файл). */
  const handleCancelDownload = async () => {
    if (!current?.docKey) return;
    await cancelDocDownload(current.docKey);
    if (!mountedRef.current) return;
    setDownloadPaused(false);
    setDownloading(false);
    setDownloadPct(0);
  };

  const handleDeleteFromDevice = async () => {
    if (!current || deletingLocal) return;
    if (!current.docKey) {
      Alert.alert(
        "Ошибка",
        "Не удалось определить документ — удаление по имени файла небезопасно.",
      );
      return;
    }
    const docKey = current.docKey;
    const targetUrl = current.url;
    const targetKey = currentKey;
    if (!mountedRef.current) return;
    setDeletingLocal(true);
    try {
      // Удаляем все локальные копии этого doc_key (и vkCloud, и local_cloud).
      const res = await deleteCloudDocsFromDevice([docKey]);
      if (!mountedRef.current) return;
      const status = await getDocDeviceStatus(docKey);
      if (!mountedRef.current) return;
      setDeviceStatus(status);
      if (!status.onDevice) {
        const next = itemsRef.current.map((it) =>
          it.docKey === docKey ? { ...it, localUri: undefined } : it,
        );
        itemsRef.current = next;
        setItems(next);
        setViewerItems(next);
        setResolvedUrls((prev) => ({ ...prev, [targetKey]: targetUrl }));
      }
      if (res.failed > 0) {
        Alert.alert("Ошибка", "Не удалось удалить файл с устройства.");
      }
    } catch (e: any) {
      if (!mountedRef.current) return;
      Alert.alert("Ошибка", e?.message ?? String(e));
    } finally {
      if (!mountedRef.current) return;
      setDeletingLocal(false);
    }
  };

  const handleDeleteLocal = async () => {
    if (!current || deletingLocal) return;
    if (!mountedRef.current) return;
    setDeletingLocal(true);
    try {
      const confirmed = await new Promise<boolean>((resolve) => {
        Alert.alert(
          "Удалить с устройства?",
          "Файл будет удалён из памяти телефона.",
          [
            { text: "Отмена", style: "cancel", onPress: () => resolve(false) },
            { text: "Удалить", style: "destructive", onPress: () => resolve(true) },
          ],
          // Закрытие диалога «Назад»/тапом мимо не должно оставлять UI занятым (B-12).
          { cancelable: true, onDismiss: () => resolve(false) },
        );
      });
      if (!confirmed) return;

      const isVkCloud = normalizeLocalUri(current.url).startsWith(
        `${normalizeLocalUri(VK_CLOUD_DIR)}/`,
      );
      if (isVkCloud) {
        // Точный URI, а не имя файла: одноимённых копий может быть много (B-02).
        const res = await deleteDownloaded([{ localUri: current.url }]);
        if (res.failed > 0) {
          throw new Error("Не удалось удалить файл.");
        }
        await removeLocalCloudLink(current.url);
      } else {
        // Файл вне Pictures/vkCloud: удаляем через MediaStore, иначе в галерее
        // остаются битые thumbnail (B-16).
        const res = await deleteLocalMediaFiles([current.url]);
        if (res.failed > 0) {
          throw new Error("Не удалось удалить файл.");
        }
        await removeLocalCloudLink(current.url);
      }

      const next = items.filter((_, idx) => idx !== activeIndex);
      if (!next.length) {
        if (!mountedRef.current) return;
        router.back();
        return;
      }
      if (!mountedRef.current) return;
      setIsZoomed(false);
      setViewerItems(next);
      setItems(next);
      setActiveIndex((prev) => Math.min(prev, next.length - 1));
    } catch (e: any) {
      if (!mountedRef.current) return;
      Alert.alert("Ошибка", e?.message ?? String(e));
    } finally {
      if (!mountedRef.current) return;
      setDeletingLocal(false);
    }
  };

  const handleDeleteFromChat = async () => {
    if (!current?.msgId || deletingChat) return;
    const msgId = current.msgId;

    // Одно сообщение VK может содержать несколько документов, а
    // messages.delete удаляет сообщение целиком (B-05).
    let total = 0;
    try {
      total = await countCloudDocsByMsgId(msgId);
    } catch {
      total = 0;
    }
    const warning =
      total > 1
        ? `В этом сообщении ${total} файлов — будут удалены ВСЕ. Действие необратимо для всех участников чата.`
        : "Сообщение будет удалено из чата ВК. Действие необратимо для всех участников.";

    Alert.alert("Удалить из облака?", warning, [
      { text: "Отмена", style: "cancel" },
      {
        text: "Удалить",
        style: "destructive",
        onPress: async () => {
          if (!mountedRef.current) return;
          setDeletingChat(true);
          try {
            const s = await loadSettings();
            const docKeys = await getCloudDocKeysByMsgId(msgId);
            await deleteChatMessage(s.vkToken, msgId);
            // Удаляем записи индекса по doc_key, а не «всё по msg_id» (B-05).
            for (const docKey of docKeys) {
              await removeCloudDocByDocKey(docKey);
            }
            removeViewerItemByMsgId(msgId);

            const next = items.filter((i) => i.msgId !== msgId);
            if (!next.length) {
              if (!mountedRef.current) return;
              router.back();
              return;
            }
            if (!mountedRef.current) return;
            setIsZoomed(false);
            setViewerItems(next);
            setItems(next);
            setActiveIndex((prev) => Math.min(prev, next.length - 1));
          } catch (e: any) {
            if (!mountedRef.current) return;
            Alert.alert("Ошибка", e?.message ?? String(e));
          } finally {
            if (!mountedRef.current) return;
            setDeletingChat(false);
          }
        },
      },
    ]);
  };

  const handleUploadToCloud = async () => {
    const targetIndex = activeIndex;
    const target = itemsRef.current[targetIndex];
    if (!target || !target.isLocal || target.inCloud || deletingLocal) {
      return;
    }

    const s = await loadSettings();
    if (!mountedRef.current) return;
    if (!s.vkToken || !s.groupId || !s.peerId) {
      Alert.alert(
        "Нет настроек VK",
        "Сначала заполни токен, ID группы и проверь VK на вкладке Настройки.",
      );
      return;
    }

    if (!(await ensureUploadPrivacyConfirmed())) return;
    if (!mountedRef.current) return;

    const fullPath = target.filePath || toLocalPath(target.url);
    const cleanPath = fullPath.replace(/\/+$/, "");
    const slashIdx = cleanPath.lastIndexOf("/");
    const folderPath = slashIdx > 0 ? cleanPath.slice(0, slashIdx) : "";
    const ext = (target.ext || extFromName(target.title)).toLowerCase();

    // Выгрузка уходит в фон: реестр заполняется синхронно, плитка сразу
    // блокируется с индикатором, а экран просмотра закрывается. Ошибки
    // всплывут на вкладке «Устройство» через реестр активных выгрузок.
    void startBackgroundLocalUpload(
      {
        uri: target.url,
        name: target.title,
        ext,
        size: target.size,
        mtimeSec: target.mtimeSec ?? 0,
        folderPath,
      },
      s,
    );
    router.back();
  };

  const closeShareMenu = useCallback(() => {
    setShareMenu(false);
    setMenuAnchor(null);
  }, []);

  const openShareMenu = useCallback(() => {
    if (!current) return;
    setMenuItemSnapshot(current);
    const btn = moreBtnRef.current;
    if (btn) {
      // Координаты кнопки в окне — меню позиционируем относительно всего
      // модального оверлея (на весь экран), а не относительно контейнера.
      btn.measureInWindow((x, y, w, h) => {
        let top = y + h + 6;
        // Убедимся, что меню целиком помещается на экране.
        const maxTop = Math.max(0, height - 110);
        if (top > maxTop) top = maxTop;
        if (top < 0) top = 0;
        setMenuAnchor({ top, right: 12 });
        setShareMenu(true);
      });
      return;
    }
    // Fallback: если ref ещё не привязался — прижимаем к правому краю сверху.
    setMenuAnchor({ top: 12, right: 12 });
    setShareMenu(true);
  }, [current, height]);

  /**
   * Отправка файла через системный диалог (Bluetooth, мессенджеры и др.).
   * Временный файл не удаляется сразу после shareAsync: внешние приложения
   * могут читать content:// URI асинхронно уже после возврата управления.
   * Старые файлы в share_tmp чистятся перед каждой новой отправкой.
   */
  const handleOpenWith = async (item: ViewerItem) => {
    setSharing(true);
    try {
      const { localFileUri, mimeType, uti } = await prepareLocalFileForExternalApp(
        item,
      );
      if (Platform.OS === "android") {
        const contentUri = await toSharableContentUri(localFileUri);
        await openFileWithChooser(
          contentUri,
          mimeType,
          `Открыть ${item.title}`,
        );
      } else {
        const Sharing = await import("expo-sharing");
        const isAvailable = await Sharing.isAvailableAsync();
        if (!isAvailable) {
          Alert.alert(
            "Недоступно",
            "Открытие файла во внешнем приложении не поддерживается.",
          );
          return;
        }
        await Sharing.shareAsync(localFileUri, {
          mimeType: mimeType === "*/*" ? "application/octet-stream" : mimeType,
          ...(uti ? { UTI: uti } : {}),
          dialogTitle: item.title,
        });
      }
    } catch (e: any) {
      const msg = String(e?.message ?? e);
      if (/cancel/i.test(msg)) return;
      if (/No Activity found|ActivityNotFoundException/i.test(msg)) {
        Alert.alert(
          "Нет приложения",
          "На устройстве не найдено приложение для открытия этого типа файлов.",
        );
        return;
      }
      Alert.alert("Не удалось открыть файл", msg);
    } finally {
      setSharing(false);
    }
  };

  const handleSendFile = async (item: ViewerItem) => {
    setSharing(true);
    try {
      // expo-sharing загружается лениво: маршрут не должен падать на старых
      // сборках без нативного модуля ExpoSharing.
      let Sharing: typeof import("expo-sharing");
      try {
        Sharing = await import("expo-sharing");
      } catch {
        Alert.alert(
          "Отправка недоступна",
          "Нативный модуль ExpoSharing не найден. Пересоберите приложение с пакетом expo-sharing.",
        );
        return;
      }

      const isAvailable = await Sharing.isAvailableAsync();
      if (!isAvailable) {
        Alert.alert(
          "Отправка недоступна",
          "Системная отправка файлов не поддерживается на этом устройстве.",
        );
        return;
      }

      const { localFileUri, mimeType, uti } = await prepareLocalFileForExternalApp(
        item,
      );

      await Sharing.shareAsync(localFileUri, {
        mimeType: mimeType === "*/*" ? "application/octet-stream" : mimeType,
        ...(uti ? { UTI: uti } : {}),
        dialogTitle: item.title,
      });
      // Не удаляем файл здесь: Bluetooth и др. читают content:// URI
      // асинхронно после возврата управления из shareAsync.
    } catch (e: any) {
      const msg = String(e?.message ?? e);
      if (/cancel/i.test(msg)) return; // пользователь закрыл меню без выбора
      Alert.alert("Ошибка отправки", msg);
    } finally {
      setSharing(false);
    }
  };

  if (!current) {
    return (
      <View style={[styles.root, styles.center]}>
        <Text style={styles.meta}>Нет файла для просмотра</Text>
      </View>
    );
  }

  const isVideoFile = VIDEO_EXTS.has((current.ext ?? "").toLowerCase());
  const isPhotoFile = PHOTO_EXTS.has((current.ext ?? "").toLowerCase());
  const knownCloudDimensions =
    (current.width ?? 0) > 0 && (current.height ?? 0) > 0
      ? { width: current.width ?? 0, height: current.height ?? 0 }
      : null;
  const mediaDimensions =
    knownCloudDimensions ??
    (mediaInfo && mediaInfo.url === current.url ? mediaInfo : null);

  // Ошибка загрузки текущего слайда (записывается по ключу слайда, но
  // оверлей показывается только для текущего).
  const currentError = currentKey ? slideErrors[currentKey] : null;

  // Описания пунктов меню «Ещё» — легко расширяется новыми действиями:
  // добавьте новый объект с id/label/icon/onPress (и при besoin disabled/danger).
  const shareMenuItems = [
    {
      id: "open_with",
      label: "Открыть как",
      icon: "open-outline",
      disabled: sharing,
      danger: false,
    },
    {
      id: "send",
      label: "Отправить",
      icon: "share-social",
      disabled: sharing,
      danger: false,
    },
  ] as const;

  // Выносим за границу JSX, чтобы компилятор React не считал элементы
  // массива за значения ref во время рендера.
  const shareMenuRows = shareMenuItems.map((menuItem, index) => (
    <Pressable
      key={menuItem.id}
      style={[
        styles.shareMenuRow,
        index === shareMenuItems.length - 1 && { borderBottomWidth: 0 },
        menuItem.disabled && styles.shareMenuRowDisabled,
      ]}
      onPress={() => {
        const item = menuItemSnapshot;
        closeShareMenu();
        if (!item) return;
        setSharing(true);
        if (menuItem.id === "open_with") void handleOpenWith(item);
        else void handleSendFile(item);
      }}
      disabled={menuItem.disabled}
    >
      <Ionicons
        name={menuItem.icon}
        size={18}
        color={menuItem.disabled ? "#8b97a8" : "#f0f4f8"}
      />
      <Text
        style={[
          styles.shareMenuLabel,
          menuItem.disabled && { color: "#8b97a8" },
          menuItem.danger && { color: "#ff7878" },
        ]}
      >
        {menuItem.label}
      </Text>
    </Pressable>
  ));

  return (
    <View style={styles.root}>
      <Stack.Screen
        options={{
          title: `${activeIndex + 1} / ${items.length} · ${current.title}`,
          headerRight,
        }}
      />

      {showTopBar && (
        <View style={styles.topBar}>
          {current.msgId ? (
            <Pressable
              style={[styles.topBarBtn, deletingChat && styles.btnDisabled]}
              onPress={handleDeleteFromChat}
              disabled={deletingChat}
            >
              {deletingChat ? (
                <ActivityIndicator size="small" color="#fff" />
              ) : (
                <>
                  <Ionicons name="trash-outline" size={16} color="#fff" />
                  <Text style={styles.topBarBtnText}>Удалить из чата</Text>
                </>
              )}
            </Pressable>
          ) : current.isLocal && !current.inCloud ? (
            currentIsUploading ? (
              <View style={[styles.topBarUploadBtn, { backgroundColor: "#1e2633" }]}>
                <ActivityIndicator size="small" color="#fff" />
                <Text style={styles.topBarBtnText}>Выгружается…</Text>
              </View>
            ) : (
              <Pressable
                style={[styles.topBarUploadBtn, deletingLocal && styles.btnDisabled]}
                onPress={handleUploadToCloud}
                disabled={deletingLocal}
              >
                <Ionicons name="cloud-upload-outline" size={16} color="#fff" />
                <Text style={styles.topBarBtnText}>В облако</Text>
              </Pressable>
            )
          ) : current.isLocal && current.inCloud ? (
            <View style={styles.topBarInCloudBadge}>
              <Ionicons name="cloud-done" size={15} color="#4cd97b" />
              <Text style={styles.topBarInCloudText}>В облаке</Text>
            </View>
          ) : null}
          <Pressable
            ref={moreBtnRef}
            style={[
              styles.topBarMoreBtn,
              (sharing || currentIsUploading) && styles.btnDisabled,
            ]}
            onPress={openShareMenu}
            hitSlop={8}
            disabled={sharing || currentIsUploading}
          >
            {sharing ? (
              <ActivityIndicator size="small" color="#f0f4f8" />
            ) : (
              <Ionicons name="ellipsis-vertical" size={18} color="#f0f4f8" />
            )}
            <Text style={styles.topBarBtnText}>Ещё</Text>
          </Pressable>
        </View>
      )}

      <View style={styles.stage} onLayout={onStageLayout}>
        {stageHeight !== null && (
          <FlatList
            style={{ height: stageHeight }}
            data={items}
            horizontal
            pagingEnabled
            scrollEnabled={!isZoomed && !currentIsUploading}
            showsHorizontalScrollIndicator={false}
            removeClippedSubviews={false}
            initialScrollIndex={session.initialIndex}
            initialNumToRender={1}
            maxToRenderPerBatch={2}
            windowSize={3}
            extraData={resolvedUrls}
            keyExtractor={(item) =>
              item.docKey
                ? item.docKey
                : item.stableKey
                  ? item.stableKey
                  : `${item.msgId ?? "local"}_${item.url}`
            }
            getItemLayout={(_, index) => ({
              length: width,
              offset: width * index,
              index,
            })}
            onMomentumScrollEnd={(e) => {
              const idx = Math.round(e.nativeEvent.contentOffset.x / width);
              if (idx >= 0 && idx < items.length) {
                setIsZoomed(false);
                setActiveIndex(idx);
              }
            }}
            renderItem={({ item, index }) => {
              const ext = (item.ext || extFromName(item.title)).toLowerCase();
              const isVideo = VIDEO_EXTS.has(ext);
              const isPhoto = PHOTO_EXTS.has(ext);
              const isActiveSlide = index === activeIndex;
              const key = item.docKey ?? item.url;
              // Каждый слайд грузит свой актуальный uri: разрешённый источник
              // (локальная копия / обновлённая ссылка), либо исходный item.url.
              // item.localUri есть сразу для уже скачанных фото (file:// в
              // Pictures/vkCloud) — открываем мгновенно без сетевого запроса.
              const uri = resolvedUrls[key] ?? item.localUri ?? item.url;
              const slideVersion = slideVersions[key] ?? 0;
              if (isVideo) {
                return (
                  <VideoSlide
                    key={`${key}_v${slideVersion}`}
                    slideKey={key}
                    item={item}
                    uri={uri}
                    width={width}
                    height={stageHeight}
                    isActive={isActiveSlide}
                    onSlideError={handleSlideError}
                  />
                );
              }
              if (isPhoto) {
                return (
                  <ZoomableImage
                    key={`${key}_v${slideVersion}`}
                    slideKey={key}
                    item={item}
                    uri={uri}
                    // previewUri всегда стабилен для слайда — не переключаемся
                    // между undefined и строкой при свайпе, иначе expo-image
                    // перезапускает загрузку оригинала.
                    previewUri={item.previewUrl}
                    width={width}
                    height={stageHeight}
                    isActiveSlide={isActiveSlide}
                    initiallyLoaded={loadedUrisRef.current.has(uri)}
                    isZoomed={isZoomed && isActiveSlide}
                    onZoomChange={handleZoomChange}
                    onSlideLoad={handleSlideLoad}
                    onSlideError={handleSlideError}
                  />
                );
              }
              return (
                <FileSlide
                  key={`${key}_v${slideVersion}`}
                  item={item}
                  width={width}
                  height={stageHeight}
                />
              );
            }}
          />
        )}
      </View>

      {currentError && (
        <View style={styles.errorOverlay}>
          <Text style={styles.errorTitle}>Не удалось загрузить оригинал</Text>
          <Text style={styles.errorMsg}>{currentError}</Text>
          {current.previewUrl && (
            <Text style={styles.errorHint}>
              Показана миниатюра; повторите загрузку оригинала.
            </Text>
          )}
          <Pressable style={styles.errorRetry} onPress={handleRetrySlide}>
            <Text style={styles.errorRetryText}>Повторить</Text>
          </Pressable>
        </View>
      )}

      <View style={[styles.footer, { paddingBottom: 12 + insets.bottom }]}>
        <Text style={styles.meta} numberOfLines={2}>
          {current.title} · {formatBytes(current.size)}
        </Text>
        {!current.isLocal && deviceStatus.onDevice ? (
          <View style={styles.savedRow}>
            <Ionicons name="checkmark-circle" size={15} color="#4cd97b" />
            <Text style={styles.savedTxt}>
              {deviceStatus.inVkCloud
                ? "Скачано в Pictures/vkCloud"
                : "Есть на устройстве"}
            </Text>
          </View>
        ) : null}
        {current.isLocal ? (
          currentIsUploading ? (
            <View style={[styles.btnDeleteLocal, { backgroundColor: "#1e2633" }]}>
              <ActivityIndicator size="small" color="#fff" />
              <Text style={styles.btnTxt}>Выгружается…</Text>
            </View>
          ) : (
            <Pressable
              style={[styles.btnDeleteLocal, deletingLocal && styles.btnDisabled]}
              onPress={handleDeleteLocal}
              disabled={deletingLocal}
            >
              {deletingLocal ? (
                <ActivityIndicator size="small" color="#fff" />
              ) : (
                <>
                  <Ionicons name="trash-outline" size={16} color="#fff" />
                  <Text style={styles.btnTxt}>Удалить с устройства</Text>
                </>
              )}
            </Pressable>
          )
        ) : (
          <View style={styles.actions}>
            {downloading ? (
              <>
                <Pressable
                  style={[
                    styles.btn,
                    styles.btnGrow,
                    downloadPaused && styles.btnPaused,
                  ]}
                  onPress={handleDownload}
                >
                  <View style={styles.btnContent}>
                    <Ionicons
                      name={downloadPaused ? "play" : "pause"}
                      size={16}
                      color="#fff"
                    />
                    <Text style={styles.btnTxt}>
                      {downloadPaused
                        ? `Продолжить${downloadPct > 0 ? ` · ${downloadPct}%` : ""}`
                        : `Пауза${downloadPct > 0 ? ` · ${downloadPct}%` : ""}`}
                    </Text>
                  </View>
                </Pressable>
                <Pressable
                  style={styles.btnDeleteLocal}
                  onPress={handleCancelDownload}
                >
                  <Ionicons name="close" size={16} color="#fff" />
                  <Text style={styles.btnTxt}>Отмена</Text>
                </Pressable>
              </>
            ) : deviceStatus.onDevice ? (
              <Pressable
                style={[
                  styles.btnDeleteLocal,
                  styles.btnGrow,
                  (deletingLocal || currentIsUploading) && styles.btnDisabled,
                ]}
                onPress={handleDeleteFromDevice}
                disabled={deletingLocal || currentIsUploading}
              >
                {deletingLocal ? (
                  <ActivityIndicator size="small" color="#fff" />
                ) : (
                  <>
                    <Ionicons name="trash-outline" size={16} color="#fff" />
                    <Text style={styles.btnTxt}>Удалить с устройства</Text>
                  </>
                )}
              </Pressable>
            ) : (
              <Pressable style={styles.btn} onPress={handleDownload}>
                <Text style={styles.btnTxt}>Скачать в Pictures/vkCloud</Text>
              </Pressable>
            )}
          </View>
        )}
      </View>

      <Modal
        visible={showInfo}
        transparent
        animationType="fade"
        onRequestClose={() => setShowInfo(false)}
      >
        <View style={styles.modalOverlay}>
          <Pressable
            style={StyleSheet.absoluteFill}
            onPress={() => setShowInfo(false)}
          />
          <Pressable
            style={styles.modalContainer}
            onPress={(e) => e.stopPropagation()}
          >
            <View style={styles.modalHeader}>
              <Text style={styles.modalTitle}>Свойства файла</Text>
              <Pressable
                style={styles.modalCloseBtn}
                onPress={() => setShowInfo(false)}
                hitSlop={8}
              >
                <Ionicons name="close" size={20} color="#a5b1c2" />
              </Pressable>
            </View>
            <View style={styles.modalDivider} />

            <View style={styles.modalRow}>
              <Text style={styles.modalLabel}>Имя</Text>
              <Text style={styles.modalValue} numberOfLines={3}>
                {current.title}
              </Text>
            </View>

            {mediaDimensions ? (
              <View style={styles.modalRow}>
                <Text style={styles.modalLabel}>Разрешение</Text>
                <Text style={styles.modalValue}>
                  {mediaDimensions.width} × {mediaDimensions.height}
                </Text>
              </View>
            ) : null}

            <View style={styles.modalRow}>
              <Text style={styles.modalLabel}>Размер</Text>
              <Text style={styles.modalValue}>
                {formatBytes(current.size)} ({current.size} байт)
              </Text>
            </View>

            <View style={styles.modalRow}>
              <Text style={styles.modalLabel}>Тип</Text>
              <Text style={styles.modalValue}>
                {isVideoFile ? "Видео" : isPhotoFile ? "Изображение" : "Файл"}
                {current.ext ? ` · ${current.ext.toUpperCase()}` : ""}
              </Text>
            </View>

            <View style={styles.modalRow}>
              <Text style={styles.modalLabel}>Статус</Text>
              <Text style={styles.modalValue}>
                {current.msgId || current.inCloud
                  ? "Загружено в облако"
                  : deviceStatus.onDevice
                    ? "Есть на устройстве"
                    : "Локальный файл"}
              </Text>
            </View>

            <View style={[styles.modalRow, styles.modalRowLast]}>
              <Text style={styles.modalLabel}>Путь</Text>
              <Text style={styles.modalValue} numberOfLines={4}>
                {current.filePath || current.url}
              </Text>
            </View>
          </Pressable>
        </View>
      </Modal>

      <Modal
        visible={shareMenu}
        transparent
        animationType="fade"
        onRequestClose={closeShareMenu}
      >
        <View style={styles.shareModalOverlay}>
          <Pressable style={StyleSheet.absoluteFill} onPress={closeShareMenu} />
          {menuAnchor && (
            <View
              style={[
                styles.shareMenu,
                { top: menuAnchor.top, right: menuAnchor.right },
              ]}
            >
              {shareMenuRows}
            </View>
          )}
        </View>
      </Modal>

    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: "#000" },
  center: { justifyContent: "center", alignItems: "center" },
  // Контейнер области просмотра между верхней и нижней панелями; его реальная
  // высота измеряется через onLayout.
  stage: { flex: 1 },
  media: { width: "100%", height: "100%" },
  fileSlide: {
    flex: 1,
    justifyContent: "center",
    alignItems: "center",
    backgroundColor: "#141923",
  },
  fileSlideCard: {
    alignItems: "center",
    gap: 10,
    padding: 16,
    backgroundColor: "#1e2633",
    borderRadius: 12,
    borderWidth: 1,
    borderColor: "#232a36",
  },
  fileSlideExt: {
    color: "#7cc4ff",
    fontSize: 14,
    fontWeight: "700",
  },
  fileSlideTitle: {
    color: "#f0f4f8",
    fontSize: 15,
    fontWeight: "600",
    textAlign: "center",
  },
  fileSlideSize: {
    color: "#9ecbff",
    fontSize: 12,
    textAlign: "center",
  },
  loadingOverlay: {
    ...StyleSheet.absoluteFill,
    alignItems: "center",
    justifyContent: "center",
  },
  loadingBadge: {
    position: "absolute",
    top: 12,
    alignSelf: "center",
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    backgroundColor: "rgba(0, 0, 0, 0.6)",
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  loadingText: { color: "#f0f4f8", fontSize: 13, fontWeight: "600" },
  // Перехват ошибки загрузки оригинала — показан поверх кадра просмотра.
  errorOverlay: {
    ...StyleSheet.absoluteFill,
    backgroundColor: "rgba(0, 0, 0, 0.8)",
    justifyContent: "center",
    alignItems: "center",
    padding: 24,
    gap: 12,
  },
  errorTitle: {
    color: "#ffb3b3",
    fontSize: 16,
    fontWeight: "700",
    textAlign: "center",
  },
  errorMsg: {
    color: "#d5dde6",
    fontSize: 13,
    textAlign: "center",
    lineHeight: 20,
  },
  errorHint: {
    color: "#9ecbff",
    fontSize: 12,
    textAlign: "center",
  },
  errorRetry: {
    backgroundColor: "#2d7ff9",
    paddingHorizontal: 16,
    paddingVertical: 8,
    borderRadius: 8,
    alignItems: "center",
  },
  errorRetryText: { color: "#fff", fontWeight: "600", fontSize: 13 },
  footer: {
    backgroundColor: "#12161e",
    paddingHorizontal: 12,
    paddingTop: 10,
    gap: 8,
    borderTopWidth: 1,
    borderTopColor: "#232a36",
  },
  // Верхняя панель с кнопкой «Удалить из чата» (только для облачных элементов).
  topBar: {
    backgroundColor: "#12161e",
    borderBottomWidth: 1,
    borderBottomColor: "#232a36",
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    paddingHorizontal: 12,
    paddingVertical: 8,
  },
  topBarMoreBtn: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
    marginLeft: "auto",
    backgroundColor: "#1e2633",
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 8,
  },
  topBarUploadBtn: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
    backgroundColor: "#2d7ff9",
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderRadius: 8,
  },
  topBarInCloudBadge: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    backgroundColor: "rgba(38, 155, 75, 0.16)",
    borderWidth: 1,
    borderColor: "rgba(76, 217, 123, 0.35)",
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 8,
  },
  topBarInCloudText: {
    color: "#4cd97b",
    fontSize: 12,
    fontWeight: "600",
  },
  topBarBtn: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
    backgroundColor: "#7a2424",
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderRadius: 8,
  },
  topBarBtnText: { color: "#fff", fontWeight: "600", fontSize: 13 },
  // Всплывающее меню «Ещё» — позиционируется абсолютно под правым краем topBar.
  shareModalOverlay: {
    flex: 1,
    backgroundColor: "rgba(0, 0, 0, 0.45)",
  },
  shareMenu: {
    position: "absolute",
    backgroundColor: "#161c26",
    borderWidth: 1,
    borderColor: "#232a36",
    borderRadius: 10,
    minWidth: 140,
    maxWidth: 280,
    elevation: 8,
    shadowColor: "#000",
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.35,
    shadowRadius: 8,
  },
  shareMenuRow: {
    flexDirection: "row",
    alignItems: "center",
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderBottomWidth: 1,
    borderBottomColor: "#1f2a39",
  },
  shareMenuRowDisabled: { opacity: 0.5 },
  shareMenuLabel: {
    color: "#f0f4f8",
    fontSize: 14,
    marginLeft: 10,
    flexShrink: 1,
  },
  meta: { color: "#d5dde6", fontSize: 13 },
  savedRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  savedTxt: {
    color: "#4cd97b",
    fontSize: 12,
    fontWeight: "600",
  },
  actions: { flexDirection: "row", gap: 8 },
  btn: {
    flex: 1,
    backgroundColor: "#2d7ff9",
    padding: 12,
    borderRadius: 8,
    alignItems: "center",
    justifyContent: "center",
  },
  btnDeleteLocal: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
    backgroundColor: "#c94040",
    paddingHorizontal: 12,
    paddingVertical: 12,
    borderRadius: 8,
    minHeight: 44,
  },
  btnGrow: { flex: 1 },
  btnPaused: { backgroundColor: "#2f8f5b" },
  btnDisabled: { opacity: 0.6 },
  btnContent: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  btnDanger: {
    backgroundColor: "#7a2424",
    paddingHorizontal: 14,
    paddingVertical: 12,
    borderRadius: 8,
    alignItems: "center",
    justifyContent: "center",
  },
  btnTxt: { color: "#fff", fontWeight: "600", fontSize: 13 },
  infoBtn: { marginRight: 8, padding: 4 },
  modalOverlay: {
    flex: 1,
    backgroundColor: "rgba(0, 0, 0, 0.72)",
    justifyContent: "center",
    alignItems: "center",
    padding: 24,
  },
  modalContainer: {
    backgroundColor: "#161c26",
    borderRadius: 12,
    paddingTop: 14,
    paddingHorizontal: 16,
    paddingBottom: 16,
    maxWidth: 360,
    width: "100%",
    borderWidth: 1,
    borderColor: "#232a36",
    elevation: 12,
  },
  modalHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
  },
  modalCloseBtn: { padding: 4 },
  modalDivider: {
    height: 1,
    backgroundColor: "#232a36",
    marginTop: 10,
    marginBottom: 12,
  },
  modalTitle: {
    color: "#f0f4f8",
    fontSize: 16,
    fontWeight: "700",
    flexShrink: 1,
  },
  modalRow: {
    flexDirection: "row",
    alignItems: "flex-start",
    justifyContent: "space-between",
    gap: 12,
    marginBottom: 10,
  },
  modalRowLast: { marginBottom: 0 },
  modalLabel: { color: "#8b97a8", fontSize: 13, flexShrink: 0 },
  modalValue: { color: "#f0f4f8", fontSize: 13, flex: 1, textAlign: "right" },
});
