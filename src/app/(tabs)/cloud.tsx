import { Ionicons } from "@expo/vector-icons";
import { FlashList, FlashListRef } from "@shopify/flash-list";
import { Image } from "expo-image";
import { useFocusEffect, useRouter } from "expo-router";
import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  ActivityIndicator,
  Alert,
  BackHandler,
  NativeSyntheticEvent,
  NativeScrollEvent,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  useWindowDimensions,
  View,
  ViewInstance,
} from "react-native";
import ScrollToTopButton from "../../components/ScrollToTopButton";
import {
  clearFailedRemoteVideoKey,
  ensureVideoThumbnailForLocalFile,
  getCachedVideoThumbUri,
  initVideoThumbnailCache,
  subscribeVideoThumb,
  syncVisibleRemoteVideos,
  type RemoteThumbJob,
} from "../../lib/videoThumbnail";
import {
  CloudDoc,
  getAllCloudTags,
  getCloudDocsTotalCount,
  getMaxCloudMsgId,
  getStaleCloudDocs,
  getTopCloudTags,
  loadSettings,
  queryCloudDocs,
  replaceCloudDocs,
  updateCloudDocUrls,
  upsertCloudDocs,
  type CloudDocsSortDirection,
  type CloudDocsSortField,
  type CloudTagCount,
} from "../../lib/db";
import TagsModal from "../../components/TagsModal";
import SortMenuModal, {
  formatSortButtonLabel,
  type SortAnchor,
  type SortDirection,
  type SortField,
} from "../../components/SortMenuModal";
import {
  cancelDocDownload,
  deleteCloudDocsFromDevice,
  downloadCloudDoc,
  ensureDownloadPermission,
  getActiveDownloadsMap,
  getDeviceCloudCopies,
  getPausedDownloadKeys,
  pauseDocDownload,
  resumeDocDownload,
  subscribeActiveDownloads,
  DownloadCancelledError,
} from "../../lib/downloads";
import { extFromName } from "../../lib/downloadName";
import { PHOTO_EXTS, VIDEO_EXTS, fileIconForExt } from "../../lib/fileKinds";
import { runPool } from "../../lib/concurrency";
import { setViewerSession } from "../../lib/viewerStore";
import {
  formatBytes,
  normalizeVkUrl,
  refreshDocUrlsForMessages,
  syncCloudFromVk,
  syncCloudIncrementalFromVk,
  SyncCancelledError,
} from "../../lib/vk";

/** Задержка поиска: SQL-запрос не выполняется на каждый символ (P-04). */
const SEARCH_DEBOUNCE_MS = 250;
const TAGS_LIMIT = 10;
const VIEWABILITY_CONFIG = {
  itemVisiblePercentThreshold: 20,
};

type CloudFilter = "all" | "not_downloaded" | "downloaded";

/** Извлекает уникальные #теги из строки поиска в нижнем регистре. */
function extractQueryTags(text: string): string[] {
  const matches = text.match(/#[a-zA-Zа-яА-ЯёЁ0-9_]+/g);
  if (!matches) return [];
  return Array.from(new Set(matches.map((t) => t.toLowerCase())));
}

/** Добавляет тег в строку поиска или удаляет его, если он уже там есть. */
function toggleTagInQuery(currentQuery: string, tag: string): string {
  const target = tag.toLowerCase();
  const tokens = currentQuery.trim().split(/\s+/).filter(Boolean);
  if (tokens.some((t) => t.toLowerCase() === target)) {
    return tokens.filter((t) => t.toLowerCase() !== target).join(" ");
  }

  // На случай слитно введённых тегов (например, "#jpg#y2024") — удаляем по границе тега.
  const escaped = target.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const inlineRe = new RegExp(`${escaped}(?![a-zA-Zа-яА-ЯёЁ0-9_])`, "gi");
  if (inlineRe.test(currentQuery)) {
    return currentQuery
      .replace(inlineRe, " ")
      .replace(/\s+/g, " ")
      .trim();
  }

  return [...tokens, tag].join(" ");
}

/**
 * Ячейка сетки облака (P-08): превью по приоритету:
 * 1) нормализованный preview_url (если не упал),
 * 2) локальная копия из cloud_downloads (нулевой трафик),
 * 3) normalizeVkUrl(item.url) — только для фото, никогда для видео/не-медиа.
 * Ошибка запоминается по конкретному URI, поэтому при появлении нового URL
 * у того же doc_key картинка загружается заново.
 */
const CloudTile = React.memo(function CloudTile({
  item,
  itemSize,
  selectMode,
  isSelected,
  isOnDevice,
  localUri,
  onPress,
  onLongPress,
  onPreviewError,
  downloadFrac,
  isDownloadPaused,
  onCancelDownload,
  onTogglePauseDownload,
}: {
  item: CloudDoc;
  itemSize: number;
  selectMode: boolean;
  isSelected: boolean;
  isOnDevice: boolean;
  localUri?: string;
  onPress: () => void;
  onLongPress: () => void;
  onPreviewError?: (item: CloudDoc) => void;
  /** Доля скачивания 0..1, если файл качается прямо сейчас. */
  downloadFrac?: number;
  /** Скачивание приостановлено (кнопка «Продолжить»). */
  isDownloadPaused?: boolean;
  /** Отмена скачивания этого документа (кнопка ✕ на оверлее прогресса). */
  onCancelDownload?: () => void;
  /** Пауза / продолжение скачивания этого документа. */
  onTogglePauseDownload?: () => void;
}) {
  const ext = (item.ext || extFromName(item.title)).toLowerCase();
  const isPhoto = PHOTO_EXTS.has(ext);
  const isVideo = VIDEO_EXTS.has(ext);
  const [failedState, setFailedState] = useState<{
    docKey: string;
    uri: string;
  } | null>(null);
  const [asyncThumb, setAsyncThumb] = useState<{
    docKey: string;
    uri: string;
  } | null>(null);
  // Идёт ли скачивание этого документа прямо сейчас.
  const isDownloadingItem = downloadFrac !== undefined;

  const failedUri =
    failedState?.docKey === item.doc_key ? failedState.uri : null;
  const diskThumbUri =
    getCachedVideoThumbUri(item.doc_key) ??
    (asyncThumb?.docKey === item.doc_key ? asyncThumb.uri : null);

  // Подписка на появление превью на диске (из локального кэша или LIFO-очереди).
  useEffect(() => {
    return subscribeVideoThumb(item.doc_key, (uri) => {
      setAsyncThumb({ docKey: item.doc_key, uri });
    });
  }, [item.doc_key]);

  const previewUri = normalizeVkUrl(item.preview_url);
  const urlUri = normalizeVkUrl(item.url);

  // Если видео скачано локально, а превью на диске ещё нет — извлекаем через Kotlin.
  useEffect(() => {
    if (!isVideo || !localUri || previewUri || diskThumbUri) return;
    void ensureVideoThumbnailForLocalFile(localUri, item.doc_key);
  }, [isVideo, localUri, previewUri, diskThumbUri, item.doc_key]);

  // Приоритет 1 — preview_url от VK; 2 — локальная копия фото;
  // 3 — кэшированный JPEG-кадр видео; 4 — item.url (только для фото).
  let sourceUri = "";
  let isUrlFallback = false;

  if (previewUri && failedUri !== previewUri) {
    sourceUri = previewUri;
  } else if (isPhoto && localUri && failedUri !== localUri) {
    sourceUri = localUri;
  } else if (isVideo && diskThumbUri && failedUri !== diskThumbUri) {
    sourceUri = diskThumbUri;
  } else if (isPhoto && urlUri && failedUri !== urlUri) {
    sourceUri = urlUri;
    isUrlFallback = true;
  }

  const imageSource = sourceUri ? { uri: sourceUri } : null;

  return (
    <Pressable
      style={{ width: itemSize, height: itemSize, padding: 1.5 }}
      onPress={onPress}
      onLongPress={onLongPress}
    >
      <View style={[styles.tile, isSelected && styles.tileSelected]}>
        {imageSource ? (
          <Image
            source={imageSource}
            recyclingKey={item.doc_key}
            cachePolicy="memory-disk"
            transition={120}
            style={styles.thumb}
            contentFit="cover"
            priority={isUrlFallback ? ("low" as const) : undefined}
            allowDownscaling={isUrlFallback}
            onError={() => {
              if (sourceUri) {
                setFailedState({ docKey: item.doc_key, uri: sourceUri });
                onPreviewError?.(item);
              }
            }}
          />
        ) : (
          <View style={styles.placeholder}>
            <Ionicons
              name={isVideo ? "videocam" : isPhoto ? "image-outline" : fileIconForExt(ext)}
              size={28}
              color="#6f86a6"
            />
            {!isVideo && !isPhoto && ext ? (
              <Text style={styles.fileExtLabel}>.{ext.toUpperCase()}</Text>
            ) : null}
            <Text style={styles.tileName} numberOfLines={2}>
              {item.title}
            </Text>
          </View>
        )}

        {(!isDownloadingItem && isOnDevice) ? (
          <View style={styles.downloadedMark}>
            <Ionicons name="checkmark" size={13} color="#fff" />
          </View>
        ) : null}

        {selectMode ? (
          <View
            style={[styles.checkMark, isSelected && styles.checkMarkActive]}
          >
            {isSelected ? (
              <Ionicons name="checkmark" size={14} color="#fff" />
            ) : null}
          </View>
        ) : null}

        <View style={styles.badge}>
          <Text style={styles.badgeText}>
            {isVideo ? "▶ " : ""}
            {formatBytes(item.size)}
          </Text>
        </View>

        {isDownloadingItem ? (
          // Оверлей поверх картинки/заглушки, как индикатор выгрузки на
          // вкладке «Устройство», но без блокировки открытия плитки.
          <View style={styles.tileDownloadOverlay}>
            {onTogglePauseDownload ? (
              <Pressable
                style={styles.tilePauseBtn}
                hitSlop={8}
                onPress={(e) => {
                  e.stopPropagation();
                  onTogglePauseDownload();
                }}
              >
                <Ionicons
                  name={isDownloadPaused ? "play" : "pause"}
                  size={14}
                  color="#fff"
                />
              </Pressable>
            ) : null}
            {onCancelDownload ? (
              <Pressable
                style={styles.tileCancelBtn}
                hitSlop={8}
                onPress={(e) => {
                  e.stopPropagation();
                  onCancelDownload();
                }}
              >
                <Ionicons name="close" size={14} color="#fff" />
              </Pressable>
            ) : null}
            <ActivityIndicator size="small" color="#fff" />
            <View style={styles.tileDownloadRow}>
              <Ionicons
                name={isDownloadPaused ? "pause" : "arrow-down"}
                size={13}
                color="#fff"
              />
              <Text style={styles.tileDownloadPct}>
                {Math.round(downloadFrac * 100)}%
              </Text>
            </View>
          </View>
        ) : null}
      </View>
    </Pressable>
  );
});

export default function CloudScreen() {
  const router = useRouter();
  const { width } = useWindowDimensions();
  const itemSize = Math.floor((width - 8) / 3);

  const [docs, setDocs] = useState<CloudDoc[]>([]);
  const [downloadedKeys, setDownloadedKeys] = useState<Set<string>>(
    new Set(),
  );
  const [downloadedUris, setDownloadedUris] = useState<Map<string, string>>(
    new Map(),
  );
  // Активные скачивания: doc_key → доля 0..1 (для индикатора на плитке).
  const [downloadingDocs, setDownloadingDocs] = useState<Map<string, number>>(
    new Map(),
  );
  // Приостановленные скачивания (кнопка «Продолжить» на плитке).
  const [pausedDocs, setPausedDocs] = useState<Set<string>>(new Set());
  const [query, setQuery] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const [sortField, setSortField] = useState<SortField>("date");
  const [sortDir, setSortDir] = useState<SortDirection>("desc");
  const [cloudFilter, setCloudFilter] = useState<CloudFilter>("all");
  const [sortMenuOpen, setSortMenuOpen] = useState(false);
  const [sortAnchor, setSortAnchor] = useState<SortAnchor | null>(null);
  const [tagsModalOpen, setTagsModalOpen] = useState(false);
  const [allCount, setAllCount] = useState(0);
  const [tagCounts, setTagCounts] = useState<CloudTagCount[]>([]);
  const [allTags, setAllTags] = useState<CloudTagCount[]>([]);
  const [allTagsLoading, setAllTagsLoading] = useState(false);
  const sortBtnRef = useRef<ViewInstance | null>(null);
  const [syncing, setSyncing] = useState(false);
  const [progressText, setProgressText] = useState("");
  // Счётчик перезагрузки: меняется после синхронизации/возврата на экран.
  const [reloadToken, setReloadToken] = useState(0);
  // Отмена полной/инкрементальной синхронизации кнопкой «Стоп» (P-05).
  const syncCancelRef = useRef(false);
  // Реф FlashList для мгновенной прокрутки в начало по кнопке «Наверх».
  const listRef = useRef<FlashListRef<CloudDoc>>(null);
  const [showScrollTop, setShowScrollTop] = useState(false);

  const [selectMode, setSelectMode] = useState(false);
  const [selectedKeys, setSelectedKeys] = useState<Set<string>>(new Set());

  const [busyBatch, setBusyBatch] = useState(false);
  // Явный режим активной пакетной операции (B-11): «Стоп» показываем только
  // во время скачивания, а выделение блокируем на время любой операции.
  const [batchMode, setBatchMode] = useState<"download" | "delete" | null>(
    null,
  );
  const [batchStatus, setBatchStatus] = useState("");
  const [batchPct, setBatchPct] = useState(0);
  const [batchBanner, setBatchBanner] = useState("");

  const bannerTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cancelBatchRef = useRef(false);
  // Набор активных функций отмены — кнопка «Стоп» отменяет все загрузки разом.
  const activeCancelFnsRef = useRef<Set<() => Promise<void>>>(new Set());
  // Защита от setState после размонтирования (B-27).
  const mountedRef = useRef(true);
  // doc_key, которые уже освежали в этой сессии — иначе битый файл уходит в
  // бесконечный цикл «ошибка → refresh → та же ошибка».
  const refreshErrorKeysRef = useRef<Set<string>>(new Set());
  // Очередь документов на дебаунсированный пакетный refresh превью.
  const pendingRefreshRef = useRef<Map<string, { msgId: number; docKey: string }>>(
    new Map(),
  );
  const refreshTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearBannerTimer = useCallback(() => {
    if (bannerTimerRef.current) {
      clearTimeout(bannerTimerRef.current);
      bannerTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    void initVideoThumbnailCache();
    return () => {
      mountedRef.current = false;
      // Отменяем пакетную операцию, синхронизацию, таймер баннера и
      // отложенный refresh превью (B-27).
      cancelBatchRef.current = true;
      syncCancelRef.current = true;
      clearBannerTimer();
      if (refreshTimeoutRef.current) {
        clearTimeout(refreshTimeoutRef.current);
        refreshTimeoutRef.current = null;
      }
    };
  }, [clearBannerTimer]);

  // Индикатор скачивания на плитках: держим в стейте долю 0..1 по каждому
  // активному doc_key и обновляем downloadedKeys/downloadedUris по
  const refreshDeviceCopies = useCallback(async () => {
    const copies = await getDeviceCloudCopies();
    if (!mountedRef.current) return;
    const keys = new Set<string>();
    const uris = new Map<string, string>();
    for (const [docKey, info] of copies) {
      keys.add(docKey);
      if (info.preferredUri) uris.set(docKey, info.preferredUri);
    }
    setDownloadedKeys(keys);
    setDownloadedUris(uris);
  }, []);

  // завершении одиночной загрузки (вне пакетной операции).
  useEffect(() => {
    const unsub = subscribeActiveDownloads(
      () => {
        setDownloadingDocs(getActiveDownloadsMap());
        setPausedDocs(getPausedDownloadKeys());
      },
      async (info) => {
        if (!mountedRef.current || busyBatch || !info.ok) return;
        await refreshDeviceCopies();
      },
    );
    return () => unsub();
  }, [busyBatch, refreshDeviceCopies]);

  // Debounce поиска: SQL-запрос уходит только после паузы в наборе (P-04).
  useEffect(() => {
    const timer = setTimeout(() => {
      setDebouncedQuery(query);
    }, SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [query]);

  const showBanner = useCallback(
    (text: string) => {
      if (!mountedRef.current) return;
      clearBannerTimer();
      setBatchBanner(text);
      bannerTimerRef.current = setTimeout(() => {
        if (!mountedRef.current) return;
        setBatchBanner("");
        bannerTimerRef.current = null;
      }, 3000);
    },
    [clearBannerTimer],
  );

  const loadLocal = useCallback(async () => {
    await refreshDeviceCopies();
    if (!mountedRef.current) return;
    // Сами документы перечитываются эффектом ниже: фильтр и сортировка в SQL.
    setReloadToken((prev) => prev + 1);
  }, [refreshDeviceCopies]);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const [res, tags, total] = await Promise.all([
          queryCloudDocs({
            query: debouncedQuery,
            sortField: sortField as CloudDocsSortField,
            sortDir: sortDir as CloudDocsSortDirection,
          }),
          getTopCloudTags(TAGS_LIMIT),
          getCloudDocsTotalCount(),
        ]);
        if (cancelled || !mountedRef.current) return;
        setDocs(res.docs);
        setTagCounts(tags);
        setAllCount(total);
      } catch (error) {
        if (__DEV__) {
          console.warn("queryCloudDocs failed:", error);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [debouncedQuery, sortField, sortDir, reloadToken]);

  useFocusEffect(
    useCallback(() => {
      loadLocal();
      return () => {
        clearBannerTimer();
        setBatchBanner("");
      };
    }, [clearBannerTimer, loadLocal]),
  );

  useFocusEffect(
    useCallback(() => {
      const sub = BackHandler.addEventListener("hardwareBackPress", () => {
        if (selectMode) {
          setSelectMode(false);
          setSelectedKeys(new Set());
          return true;
        }
        return false;
      });
      return () => sub.remove();
    }, [selectMode]),
  );

  /**
   * Освежает протухшие временные ссылки документов пачками через
   * messages.getById (B-06). Ошибки не критичны для синхронизации.
   */
  const refreshStaleUrls = useCallback(
    async (token: string, peerId: number) => {
      try {
        const stale = await getStaleCloudDocs(6 * 60 * 60);
        if (!stale.length) return;
        if (mountedRef.current) {
          setProgressText(`Обновление ссылок: 0 / ${stale.length}`);
        }
        const fresh = await refreshDocUrlsForMessages(
          token,
          peerId,
          stale.map((d) => d.msg_id),
          (done, total) => {
            if (mountedRef.current) {
              setProgressText(`Обновление ссылок: ${done} / ${total}`);
            }
          },
        );
        const updates: {
          docKey: string;
          url: string;
          previewUrl: string;
          width: number;
          height: number;
        }[] = [];
        const byKey = new Map<
          string,
          { url: string; previewUrl: string; width: number; height: number }
        >();
        for (const doc of stale) {
          const data = fresh.get(doc.doc_key);
          // url_fetched_at обновляем для ВСЕХ найденных документов, иначе одни
          // и те же строки будут запрашиваться при каждой синхронизации (B-06).
          if (data) {
            byKey.set(doc.doc_key, data);
            updates.push({
              docKey: doc.doc_key,
              url: data.url,
              previewUrl: data.previewUrl,
              width: data.width,
              height: data.height,
            });
          }
        }
        await updateCloudDocUrls(updates);
        // Сразу подставляем свежие preview_url/размеры в текущий список, чтобы
        // плитки FlashList обновились без перезагрузки экрана.
        if (updates.length && mountedRef.current) {
          setDocs((prev) =>
            prev.map((doc) => {
              const data = byKey.get(doc.doc_key);
              if (!data) return doc;
              return {
                ...doc,
                url: data.url,
                preview_url: data.previewUrl,
                width: data.width,
                height: data.height,
              };
            }),
          );
        }
      } catch (error) {
        // Ссылки обновятся при следующей синхронизации, но причину видно в dev.
        if (__DEV__) {
          console.warn("refreshStaleUrls failed:", error);
        }
      }
    },
    [],
  );

  /**
   * Дебаунсированный (~200 мс) пакетный refresh превью для плиток, у
   * которых expo-image вернул onError. Не чаще 1 раза на doc_key за
   * сессию (refreshErrorKeysRef) — иначе битый файл уходит в бесконечный
   * цикл «ошибка → refresh → та же ошибка».
   */
  const flushPreviewRefresh = useCallback(async () => {
    refreshTimeoutRef.current = null;
    const pending = Array.from(pendingRefreshRef.current.values());
    pendingRefreshRef.current.clear();
    if (!pending.length) return;

    let s: Awaited<ReturnType<typeof loadSettings>>;
    try {
      s = await loadSettings();
    } catch {
      return;
    }
    if (!s.vkToken || !s.peerId) return;

    try {
      const fresh = await refreshDocUrlsForMessages(
        s.vkToken,
        Number(s.peerId),
        pending.map((p) => p.msgId),
      );

      const updates: {
        docKey: string;
        url: string;
        previewUrl: string;
        width: number;
        height: number;
      }[] = [];
      const byKey = new Map<
        string,
        { url: string; previewUrl: string; width: number; height: number }
      >();

      for (const p of pending) {
        // Помечаем ключ как отработанный в этой сессии — защита от бесконечного цикла.
        refreshErrorKeysRef.current.add(p.docKey);
        const data = fresh.get(p.docKey);
        if (!data) continue;
        // Ссылка обновилась — даём LIFO-очереди один чистый шанс декодировать кадр.
        clearFailedRemoteVideoKey(p.docKey);
        byKey.set(p.docKey, data);
        updates.push({
          docKey: p.docKey,
          url: data.url,
          previewUrl: data.previewUrl,
          width: data.width,
          height: data.height,
        });
      }

      if (updates.length) {
        await updateCloudDocUrls(updates);
        // Сразу подставляем свежие preview_url/размеры в текущий список,
        // плитки FlashList обновились без перезагрузки экрана.
        if (mountedRef.current) {
          setDocs((prev) =>
            prev.map((doc) => {
              const data = byKey.get(doc.doc_key);
              if (!data) return doc;
              return {
                ...doc,
                url: data.url,
                preview_url: data.previewUrl,
                width: data.width,
                height: data.height,
              };
            }),
          );
        }
      }
    } catch (error) {
      if (__DEV__) {
        console.warn("flushPreviewRefresh failed:", error);
      }
    }
  }, []);

  const schedulePreviewRefresh = useCallback(
    (item: CloudDoc) => {
      if (!item.msg_id || !item.doc_key) return;
      if (refreshErrorKeysRef.current.has(item.doc_key)) return;
      pendingRefreshRef.current.set(item.doc_key, {
        msgId: item.msg_id,
        docKey: item.doc_key,
      });
      if (refreshTimeoutRef.current) return;
      refreshTimeoutRef.current = setTimeout(() => {
        refreshTimeoutRef.current = null;
        void flushPreviewRefresh();
      }, 200);
    },
    [flushPreviewRefresh],
  );

  const docsRef = useRef(docs);
  const downloadedUrisRef = useRef(downloadedUris);
  const schedulePreviewRefreshRef = useRef(schedulePreviewRefresh);
  // Держим ссылки актуальными — доступ к ref только из эффекта/обработчиков,
  // никогда не во время рендера.
  useEffect(() => {
    docsRef.current = docs;
    downloadedUrisRef.current = downloadedUris;
    schedulePreviewRefreshRef.current = schedulePreviewRefresh;
  }, [docs, downloadedUris, schedulePreviewRefresh]);

  const handleViewableItemsChanged = useCallback(
    ({ viewableItems }: { viewableItems: { item?: CloudDoc | null }[] }) => {
      const visibleKeys = new Set<string>();
      const jobs: RemoteThumbJob[] = [];

      for (const token of viewableItems) {
        const doc = token.item;
        if (!doc?.doc_key) continue;
        visibleKeys.add(doc.doc_key);

        const ext = (doc.ext || extFromName(doc.title)).toLowerCase();
        if (!VIDEO_EXTS.has(ext)) continue;
        if (normalizeVkUrl(doc.preview_url)) continue;
        if (downloadedUrisRef.current.has(doc.doc_key)) continue;

        const url = normalizeVkUrl(doc.url);
        if (!url) continue;

        jobs.push({
          docKey: doc.doc_key,
          url,
          sizeBytes: doc.size,
        });
      }

      syncVisibleRemoteVideos(jobs, visibleKeys, (failedDocKey) => {
        const doc = docsRef.current.find((d) => d.doc_key === failedDocKey);
        if (doc) schedulePreviewRefreshRef.current(doc);
      });
    },
    [],
  );

  const handleSync = async () => {
    const s = await loadSettings();
    if (!s.vkToken || !s.peerId) {
      Alert.alert(
        "Нет настроек",
        "Сначала заполни токен и нажми «Сохранить и проверить VK» на вкладке Настройки.",
      );
      return;
    }
    syncCancelRef.current = false;
    setSyncing(true);
    setProgressText("Загрузка...");
    try {
      const maxMsgId = await getMaxCloudMsgId();
      if (maxMsgId > 0) {
        // Быстрая инкрементальная синхронизация — только новые сообщения.
        const fresh = await syncCloudIncrementalFromVk(
          s.vkToken,
          Number(s.peerId),
          maxMsgId,
          (loaded, total) => {
            if (mountedRef.current) setProgressText(`${loaded} / ${total}`);
          },
          () => syncCancelRef.current || !mountedRef.current,
        );
        await upsertCloudDocs(fresh);
        if (fresh.length) {
          showBanner(`Новых файлов: ${fresh.length}`);
        } else {
          showBanner("Облако актуально");
        }
      } else {
        // База пустая — полная синхронизация с заменой всего индекса.
        const fresh = await syncCloudFromVk(
          s.vkToken,
          Number(s.peerId),
          (loaded, total) => {
            if (mountedRef.current) setProgressText(`${loaded} / ${total}`);
          },
          () => syncCancelRef.current || !mountedRef.current,
        );
        await replaceCloudDocs(fresh);
        showBanner(`Синхронизировано: ${fresh.length} файлов`);
      }
      // Инкрементальный sync не обновляет url уже сохранённых строк —
      // освежаем протухшие ссылки отдельно (B-06).
      await refreshStaleUrls(s.vkToken, Number(s.peerId));
      await loadLocal();
    } catch (e: any) {
      if (!mountedRef.current) return;
      if (e instanceof SyncCancelledError) {
        // Отмена: cloud_docs не перезаписываем, просто сообщаем пользователю.
        showBanner("Синхронизация отменена");
      } else {
        Alert.alert("Ошибка синхронизации", e?.message ?? String(e));
      }
    } finally {
      if (mountedRef.current) {
        setSyncing(false);
        setProgressText("");
      }
    }
  };

  /** Полная пересинхронизация: видимая кнопка, а не только long-press (B-06). */
  const handleSyncFull = async () => {
    const s = await loadSettings();
    if (!s.vkToken || !s.peerId) {
      Alert.alert(
        "Нет настроек",
        "Сначала заполни токен и нажми «Сохранить и проверить VK» на вкладке Настройки.",
      );
      return;
    }

    const confirmed = await new Promise<boolean>((res) => {
      Alert.alert(
        "Полная пересинхронизация",
        "Обновить все ссылки и убрать из базы сообщения, которых больше нет в чате?",
        [
          { text: "Отмена", style: "cancel", onPress: () => res(false) },
          { text: "Полная синхро", style: "destructive", onPress: () => res(true) },
        ],
        // Закрытие диалога «Назад»/тапом мимо не должно оставлять syncing (B-12).
        { cancelable: true, onDismiss: () => res(false) },
      );
    });
    if (!confirmed) return;

    syncCancelRef.current = false;
    setSyncing(true);
    setProgressText("Загрузка...");
    try {
      const fresh = await syncCloudFromVk(
        s.vkToken,
        Number(s.peerId),
        (loaded, total) => {
          if (mountedRef.current) setProgressText(`${loaded} / ${total}`);
        },
        () => syncCancelRef.current || !mountedRef.current,
      );
      await replaceCloudDocs(fresh);
      showBanner(`Полная синхронизация: ${fresh.length} файлов`);
      await loadLocal();
    } catch (e: any) {
      if (!mountedRef.current) return;
      if (e instanceof SyncCancelledError) {
        // Отмена: существующий cloud_docs остаётся нетронутым.
        showBanner("Синхронизация отменена");
      } else {
        Alert.alert("Ошибка синхронизации", e?.message ?? String(e));
      }
    } finally {
      if (mountedRef.current) {
        setSyncing(false);
        setProgressText("");
      }
    }
  };

  const handleStopSync = () => {
    syncCancelRef.current = true;
    if (mountedRef.current) setProgressText("Остановка...");
  };

  // Подсветка чипов завязана на текущий query (без задержки debounce).
  const selectedTags = useMemo(
    () => new Set(extractQueryTags(query)),
    [query],
  );
  const isAllSelected = query.trim().length === 0;
  const availableTags = useMemo(() => tagCounts, [tagCounts]);

  const handleSelectAllTags = useCallback(() => {
    setQuery("");
    setDebouncedQuery("");
  }, []);

  const handleToggleTag = useCallback(
    (tag: string) => {
      const next = toggleTagInQuery(query, tag);
      setQuery(next);
      setDebouncedQuery(next);
    },
    [query],
  );

  const handleCloseTagsModal = useCallback(() => {
    setTagsModalOpen(false);
  }, []);

  const handleOpenTagsModal = useCallback(async () => {
    setAllTagsLoading(true);
    try {
      const tags = await getAllCloudTags();
      if (mountedRef.current) {
        setAllTags(tags);
      }
    } catch {
      if (__DEV__) {
        console.warn("getAllCloudTags failed:");
      }
    } finally {
      if (mountedRef.current) {
        setAllTagsLoading(false);
        setTagsModalOpen(true);
      }
    }
  }, []);

  const { visibleDocs, visibleBytes, downloadedCount, notDownloadedCount } =
    useMemo(() => {
      let dlCount = 0;
      let bytes = 0;
      const filtered: CloudDoc[] = [];
      for (const doc of docs) {
        const onDevice = downloadedKeys.has(doc.doc_key);
        if (onDevice) dlCount++;
        if (
          cloudFilter === "all" ||
          (cloudFilter === "downloaded" && onDevice) ||
          (cloudFilter === "not_downloaded" && !onDevice)
        ) {
          filtered.push(doc);
          bytes += doc.size;
        }
      }
      return {
        visibleDocs: filtered,
        visibleBytes: bytes,
        downloadedCount: dlCount,
        notDownloadedCount: docs.length - dlCount,
      };
    }, [docs, downloadedKeys, cloudFilter]);

  const changeCloudFilter = useCallback((next: CloudFilter) => {
    setCloudFilter(next);
    setSelectMode(false);
    setSelectedKeys(new Set());
  }, []);

  const selectedItems = useMemo(
    () => visibleDocs.filter((d) => selectedKeys.has(d.doc_key)),
    [visibleDocs, selectedKeys],
  );

  const { toDownload, toDeleteLocal, selectedBytes } = useMemo(() => {
    const dl: CloudDoc[] = [];
    const del: CloudDoc[] = [];
    let bytes = 0;
    for (const item of selectedItems) {
      bytes += item.size;
      // Точная привязка по doc_key, а не по имени файла (B-02).
      if (downloadedKeys.has(item.doc_key)) del.push(item);
      else dl.push(item);
    }
    return { toDownload: dl, toDeleteLocal: del, selectedBytes: bytes };
  }, [selectedItems, downloadedKeys]);

  const openSortMenu = useCallback(() => {
    const btn = sortBtnRef.current;
    if (btn) {
      btn.measureInWindow((x, y, w, h) => {
        // Геометрия кнопки уходит в SortMenuModal, там clamping от краёв экрана.
        setSortAnchor({ buttonRect: { x, y, w, h } });
        setSortMenuOpen(true);
      });
      return;
    }
    // Fallback: привязка к верхней панели, clamping — внутри модалки.
    setSortAnchor({ buttonRect: { x: 0, y: 96, w: 0, h: 0 } });
    setSortMenuOpen(true);
  }, []);

  const handleChangeSort = useCallback(
    (field: SortField, dir: SortDirection) => {
      setSortField(field);
      setSortDir(dir);
    },
    [],
  );

  // Показываем кнопку «Наверх» только после скролла ниже 300 пкс, и только
  // при смене флага — иначе на каждый тик onScroll будет ререндер списка.
  const handleListScroll = useCallback(
    (e: NativeSyntheticEvent<NativeScrollEvent>) => {
      const next = e.nativeEvent.contentOffset.y > 300;
      if (showScrollTop !== next) setShowScrollTop(next);
    },
    [showScrollTop],
  );

  const scrollToTop = useCallback(() => {
    listRef.current?.scrollToOffset({ offset: 0, animated: false });
    setShowScrollTop(false);
  }, []);

  const toggleKey = useCallback((docKey: string) => {
    setSelectedKeys((prev) => {
      const next = new Set(prev);
      if (next.has(docKey)) next.delete(docKey);
      else next.add(docKey);
      if (next.size === 0) setSelectMode(false);
      return next;
    });
  }, []);

  const toggleSelectMode = () => {
    // Во время пакетной операции выделение не меняем (B-11).
    if (busyBatch) return;
    if (selectMode) {
      setSelectMode(false);
      setSelectedKeys(new Set());
    } else {
      setSelectMode(true);
    }
  };

  const selectAllFiltered = () => {
    if (busyBatch || !visibleDocs.length) return;
    setSelectMode(true);
    setSelectedKeys(new Set(visibleDocs.map((d) => d.doc_key)));
  };

  const selectNext10 = useCallback(() => {
    if (busyBatch) return;
    const candidates = visibleDocs.filter(
      (d) => !downloadingDocs.has(d.doc_key),
    );
    if (!candidates.length) return;

    setSelectMode(true);
    setSelectedKeys((prev) => {
      const nextBatch = candidates
        .filter((d) => !prev.has(d.doc_key))
        .slice(0, 10);
      if (!nextBatch.length) return prev;
      const next = new Set(prev);
      for (const item of nextBatch) next.add(item.doc_key);
      return next;
    });
  }, [visibleDocs, busyBatch, downloadingDocs]);

  const openViewer = useCallback(
    (index: number) => {
      setViewerSession(
        visibleDocs.map((d) => ({
          // Старые записи в SQLite могли сохранить http:// (B-15).
          url: normalizeVkUrl(d.url),
          title: d.title,
          ext: d.ext,
          size: d.size,
          msgId: d.msg_id,
          docKey: d.doc_key,
          text: d.text,
          // Локальная копия (file://) — приоритетный источник просмотра;
          // preview_url — placeholder во время загрузки оригинала.
          localUri: downloadedUris.get(d.doc_key) ?? undefined,
          previewUrl: normalizeVkUrl(d.preview_url),
          // Размеры для «Свойств» без скачивания оригинала (P-09).
          width: d.width,
          height: d.height,
        })),
        index,
      );
      router.push("/viewer");
    },
    [visibleDocs, router, downloadedUris],
  );

  const handleStopBatch = async () => {
    cancelBatchRef.current = true;
    // Отменяем все текущие активные загрузки разом.
    const fns = Array.from(activeCancelFnsRef.current);
    activeCancelFnsRef.current.clear();
    await Promise.allSettled(fns.map((fn) => fn()));
  };

  const handleBatchDownload = async () => {
    if (!toDownload.length || busyBatch) return;

    const okPerm = await ensureDownloadPermission();
    if (!okPerm) {
      Alert.alert("Нет доступа", "Разреши сохранение в галерею.");
      return;
    }

    cancelBatchRef.current = false;
    activeCancelFnsRef.current.clear();
    setBatchMode("download");
    setBusyBatch(true);
    setSelectMode(false);
    setSelectedKeys(new Set());
    clearBannerTimer();
    setBatchBanner("");

    const total = toDownload.length;
    let ok = 0;
    let already = 0;
    let failed = 0;
    let cancelled = 0;
    let firstErrorMessage = "";
    let done = 0;
    const fracs = new Map<number, number>();
    let lastProgressUpdate = 0;
    const recomputePct = (force = false) => {
      if (!mountedRef.current) return;
      const now = Date.now();
      if (!force && now - lastProgressUpdate < 200) {
        return;
      }
      lastProgressUpdate = now;
      const active = Array.from(fracs.values()).reduce((sum, f) => sum + f, 0);
      setBatchPct(Math.round(((done + active) / total) * 100));
    };

    try {
      await runPool(
        toDownload,
        3,
        async (item, idx) => {
          if (cancelBatchRef.current) return;

          if (mountedRef.current) {
            setBatchStatus(`Скачано ${done} / ${total} · ${item.title}`);
          }
          recomputePct(true);

          let myCancel: (() => Promise<void>) | null = null;
          let res: "downloaded" | "already";
          try {
            res = await downloadCloudDoc(item, {
              onProgress: (frac) => {
                fracs.set(idx, frac);
                recomputePct(false);
              },
              registerCancel: (fn) => {
                if (fn) {
                  activeCancelFnsRef.current.add(fn);
                  myCancel = fn;
                } else if (myCancel) {
                  activeCancelFnsRef.current.delete(myCancel);
                  myCancel = null;
                }
              },
            });
          } catch (err: any) {
            if (err instanceof DownloadCancelledError) {
              if (!cancelBatchRef.current) cancelled++;
            } else if (!cancelBatchRef.current) {
              failed++;
              // Первая причина важнее счётчика: покажем её в баннере (S-08).
              if (!firstErrorMessage) {
                firstErrorMessage = err?.message ?? String(err);
              }
            }
            done++;
            recomputePct(true);
            return;
          } finally {
            if (myCancel) {
              activeCancelFnsRef.current.delete(myCancel);
              myCancel = null;
            }
            fracs.delete(idx);
            recomputePct(true);
          }

          if (cancelBatchRef.current) return;
          if (res === "already") already++;
          else ok++;
          done++;
          recomputePct(true);
        },
        () => cancelBatchRef.current,
      );
    } catch (error: any) {
      // Непредвиденная ошибка пула — поштучные ошибки уже учтены в `failed`.
      if (__DEV__) {
        console.warn("handleBatchDownload pool failed:", error);
      }
      if (!firstErrorMessage && !failed) {
        failed++;
        firstErrorMessage = error?.message ?? String(error);
      }
    } finally {
      if (mountedRef.current) {
        setBusyBatch(false);
        setBatchMode(null);
        setBatchStatus("");
        setBatchPct(0);
        setSelectMode(false);
        setSelectedKeys(new Set());
      }

      await refreshDeviceCopies();

      const stoppedTxt = cancelBatchRef.current ? " (остановлено)" : "";
      const cancelledTxt = cancelled > 0 ? `, отменено ${cancelled}` : "";
      const reasonTxt =
        failed > 0 && firstErrorMessage ? ` (${firstErrorMessage})` : "";
      showBanner(
        `Скачивание${stoppedTxt}: новых ${ok}, уже на устройстве ${already}, ошибок ${failed}${cancelledTxt}${reasonTxt}`,
      );
    }
  };

  const handleBatchDeleteLocal = () => {
    if (!toDeleteLocal.length || busyBatch) return;
    Alert.alert(
      "Удалить с устройства?",
      `Локальные копии (${toDeleteLocal.length}) будут удалены с устройства. В облаке файлы останутся.`,
      [
        { text: "Отмена", style: "cancel" },
        {
          text: "Удалить",
          style: "destructive",
          onPress: async () => {
            setBatchMode("delete");
            setBusyBatch(true);
            setSelectMode(false);
            setSelectedKeys(new Set());
            setBatchPct(0);
            setBatchStatus(
              `Удаление с устройства (${toDeleteLocal.length})...`,
            );
            try {
              // Удаляем все локальные копии выбранных doc_key (и из vkCloud, и из local_cloud).
              const res = await deleteCloudDocsFromDevice(
                toDeleteLocal.map((d) => d.doc_key),
              );
              await refreshDeviceCopies();
              if (mountedRef.current) {
                setSelectMode(false);
                setSelectedKeys(new Set());
              }
              showBanner(
                `Удалено с устройства: ${res.deleted}${res.failed ? `, ошибок: ${res.failed}` : ""}`,
              );
            } finally {
              if (mountedRef.current) {
                setBusyBatch(false);
                setBatchMode(null);
                setBatchStatus("");
              }
            }
          },
        },
      ],
    );
  };

  const listExtraData = useMemo(
    () => ({
      selectMode,
      selectedKeys,
      downloadedKeys,
      busyBatch,
      downloadedUris,
      downloadingDocs,
      pausedDocs,
    }),
    [
      selectMode,
      selectedKeys,
      downloadedKeys,
      busyBatch,
      downloadedUris,
      downloadingDocs,
      pausedDocs,
    ],
  );

  const renderCloudItem = useCallback(
    ({ item, index }: { item: CloudDoc; index: number }) => {
      const isSelected = selectedKeys.has(item.doc_key);
      const isOnDevice = downloadedKeys.has(item.doc_key);
      const localUri = downloadedUris.get(item.doc_key);
      const downloadFrac = downloadingDocs.get(item.doc_key);

      return (
        <CloudTile
          item={item}
          itemSize={itemSize}
          selectMode={selectMode}
          isSelected={isSelected}
          isOnDevice={isOnDevice}
          localUri={localUri}
          downloadFrac={downloadFrac}
          isDownloadPaused={pausedDocs.has(item.doc_key)}
          onCancelDownload={() => {
            void cancelDocDownload(item.doc_key);
          }}
          onTogglePauseDownload={() => {
            if (pausedDocs.has(item.doc_key)) {
              resumeDocDownload(item.doc_key);
            } else {
              void pauseDocDownload(item.doc_key);
            }
          }}
          onPress={() => {
            // Пока идёт пакетная операция, выделение заблокировано (B-11).
            if (busyBatch) return;
            if (selectMode) toggleKey(item.doc_key);
            else openViewer(index);
          }}
          onLongPress={() => {
            if (busyBatch) return;
            setSelectMode(true);
            toggleKey(item.doc_key);
          }}
          onPreviewError={schedulePreviewRefresh}
        />
      );
    },
    [
      busyBatch,
      downloadingDocs,
      downloadedKeys,
      downloadedUris,
      itemSize,
      openViewer,
      pausedDocs,
      selectMode,
      selectedKeys,
      schedulePreviewRefresh,
      toggleKey,
    ],
  );

  return (
    <View style={styles.root}>
      <View style={styles.topBar}>
        <TextInput
          style={styles.search}
          value={query}
          onChangeText={setQuery}
          placeholder="Поиск по тегу..."
          placeholderTextColor="#6b7688"
        />
        <Pressable
          ref={sortBtnRef}
          style={styles.iconBtn}
          onPress={openSortMenu}
        >
          <Ionicons name="swap-vertical" size={18} color="#f0f4f8" />
          <Text style={styles.sortTxt}>
            {formatSortButtonLabel(sortField)}
          </Text>
          <Ionicons
            name={sortDir === "asc" ? "arrow-up" : "arrow-down"}
            size={13}
            color="#7cc4ff"
          />
        </Pressable>
        <Pressable
          style={[
            styles.iconBtn,
            selectMode && styles.iconBtnActive,
            busyBatch && { opacity: 0.6 },
          ]}
          onPress={toggleSelectMode}
          disabled={busyBatch}
        >
          <Ionicons
            name="checkbox-outline"
            size={18}
            color={selectMode ? "#fff" : "#f0f4f8"}
          />
        </Pressable>
        <Pressable
          style={[styles.syncBtn, syncing && { opacity: 0.6 }]}
          onPress={handleSync}
          onLongPress={handleSyncFull}
          disabled={syncing}
        >
          {syncing ? (
            <ActivityIndicator size="small" color="#fff" />
          ) : (
            <Ionicons name="refresh" size={18} color="#fff" />
          )}
        </Pressable>
        {syncing ? (
          <Pressable style={styles.stopBtn} onPress={handleStopSync}>
            <Text style={styles.stopTxt}>Стоп</Text>
          </Pressable>
        ) : null}
      </View>

      <View style={styles.tagsRow}>
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          style={styles.tagsBar}
          contentContainerStyle={styles.tagsContent}
        >
          <Pressable
            style={[styles.chip, isAllSelected && styles.chipActive]}
            onPress={handleSelectAllTags}
          >
            <Text style={styles.chipText}>Все ({allCount})</Text>
          </Pressable>
          {availableTags.map(({ tag, count }) => {
            const isSelected = selectedTags.has(tag.toLowerCase());
            return (
              <Pressable
                key={tag}
                style={[styles.chip, isSelected && styles.chipActive]}
                onPress={() => handleToggleTag(tag)}
              >
                <Text style={styles.chipText}>
                  {tag} ({count})
                </Text>
              </Pressable>
            );
          })}
        </ScrollView>
        <Pressable style={styles.allTagsBtn} onPress={handleOpenTagsModal}>
          <Ionicons name="pricetags-outline" size={14} color="#7cc4ff" />
          <Text style={styles.allTagsBtnText}>Все теги</Text>
        </Pressable>
      </View>

      <View style={styles.filterRow}>
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          style={styles.tagsBar}
          contentContainerStyle={styles.tagsContent}
        >
          <Pressable
            style={[styles.chip, cloudFilter === "all" && styles.chipActive]}
            onPress={() => changeCloudFilter("all")}
          >
            <Text style={styles.chipText}>Все ({docs.length})</Text>
          </Pressable>
          <Pressable
            style={[
              styles.chip,
              cloudFilter === "not_downloaded" && styles.chipActive,
            ]}
            onPress={() => changeCloudFilter("not_downloaded")}
          >
            <Text style={styles.chipText}>
              Не скачано ({notDownloadedCount})
            </Text>
          </Pressable>
          <Pressable
            style={[
              styles.chip,
              cloudFilter === "downloaded" && styles.chipActive,
            ]}
            onPress={() => changeCloudFilter("downloaded")}
          >
            <Text style={styles.chipText}>Скачано ({downloadedCount})</Text>
          </Pressable>
        </ScrollView>
        <Pressable
          style={[styles.plus10Btn, busyBatch && { opacity: 0.5 }]}
          onPress={selectNext10}
          disabled={busyBatch}
        >
          <Ionicons name="checkmark-done" size={15} color="#7cc4ff" />
          <Text style={styles.allTagsBtnText}>+10</Text>
        </Pressable>
      </View>

      <View style={styles.statsRow}>
        <Text style={styles.stats}>
          {progressText
            ? `Синхронизация: ${progressText}`
            : `Показано: ${visibleDocs.length} · ${formatBytes(visibleBytes)}`}
        </Text>
        <Pressable
          style={styles.selectAllBtn}
          onPress={handleSyncFull}
          disabled={syncing}
        >
          <Text style={styles.selectAllTxt}>Полная синхронизация</Text>
        </Pressable>
        {selectMode ? (
          <Pressable
            style={[styles.selectAllBtn, busyBatch && { opacity: 0.6 }]}
            onPress={selectAllFiltered}
            disabled={busyBatch}
          >
            <Text style={styles.selectAllTxt}>
              Выбрать все ({visibleDocs.length})
            </Text>
          </Pressable>
        ) : null}
      </View>

      {busyBatch ? (
        <View style={styles.progressBox}>
          <ActivityIndicator size="small" color="#4ea1ff" />
          <Text style={styles.progressTxt} numberOfLines={1}>
            {batchStatus} {batchPct > 0 ? `· ${batchPct}%` : ""}
          </Text>
          {batchMode === "download" ? (
            <Pressable style={styles.stopBtn} onPress={handleStopBatch}>
              <Text style={styles.stopTxt}>Стоп</Text>
            </Pressable>
          ) : null}
        </View>
      ) : batchBanner ? (
        <Pressable
          style={styles.bannerBox}
          onPress={() => {
            clearBannerTimer();
            setBatchBanner("");
          }}
        >
          <Ionicons name="checkmark-circle" size={16} color="#58d68d" />
          <Text style={styles.bannerTxt}>{batchBanner}</Text>
          <Ionicons name="close" size={16} color="#8a96a8" />
        </Pressable>
      ) : null}

      <View style={styles.listWrap}>
        <FlashList
          ref={listRef}
          data={visibleDocs}
          numColumns={3}
          extraData={listExtraData}
          keyExtractor={(item) => item.doc_key}
          renderItem={renderCloudItem}
          onScroll={handleListScroll}
          scrollEventThrottle={100}
          viewabilityConfig={VIEWABILITY_CONFIG}
          onViewableItemsChanged={handleViewableItemsChanged}
          ListEmptyComponent={
            <Text style={styles.empty}>
              {docs.length > 0
                ? "Нет файлов для выбранного фильтра."
                : "Пусто. Нажми кнопку обновления справа вверху, чтобы загрузить индекс из чата."}
            </Text>
          }
        />
        <ScrollToTopButton
          visible={showScrollTop}
          onPress={scrollToTop}
        />
      </View>

      {!busyBatch && selectMode && selectedItems.length > 0 ? (
        <View style={styles.bottomBar}>
          <View style={{ flex: 1 }}>
            <Text style={styles.bottomTitle} numberOfLines={1}>
              Выбрано: {selectedItems.length} · {formatBytes(selectedBytes)}
            </Text>
          </View>
          <Pressable
            style={styles.cancelBtn}
            onPress={() => {
              setSelectMode(false);
              setSelectedKeys(new Set());
            }}
            disabled={busyBatch}
          >
            <Text style={styles.btnTxt}>Отмена</Text>
          </Pressable>
          {toDeleteLocal.length > 0 ? (
            <Pressable
              style={[styles.deleteBtn, busyBatch && { opacity: 0.6 }]}
              onPress={handleBatchDeleteLocal}
              disabled={busyBatch}
            >
              <Ionicons name="trash-outline" size={16} color="#fff" />
              <Text style={styles.btnTxt}>
                {toDownload.length > 0
                  ? `Удалить (${toDeleteLocal.length})`
                  : "Удалить с устройства"}
              </Text>
            </Pressable>
          ) : null}
          {toDownload.length > 0 ? (
            <Pressable
              style={[styles.downloadBtn, busyBatch && { opacity: 0.6 }]}
              onPress={handleBatchDownload}
              disabled={busyBatch}
            >
              <Ionicons name="download-outline" size={16} color="#fff" />
              <Text style={styles.btnTxt}>
                {toDeleteLocal.length > 0
                  ? `Скачать (${toDownload.length})`
                  : "Скачать"}
              </Text>
            </Pressable>
          ) : null}
        </View>
      ) : null}

      <SortMenuModal
        visible={sortMenuOpen}
        anchor={sortAnchor}
        sortField={sortField}
        sortDir={sortDir}
        onChangeSort={handleChangeSort}
        onClose={() => setSortMenuOpen(false)}
      />

      <TagsModal
        visible={tagsModalOpen}
        tags={allTags}
        loading={allTagsLoading}
        selectedTags={selectedTags}
        isAllSelected={isAllSelected}
        onToggleTag={handleToggleTag}
        onClearAll={handleSelectAllTags}
        onClose={handleCloseTagsModal}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: "#0e1116" },
  // Контейнер списка с относительным позиционированием — кнопка «Наверх»
  // лежит поверх плиток в левом верхнем углу контейнера.
  listWrap: { flex: 1, position: "relative" },
  topBar: { flexDirection: "row", padding: 8, gap: 6, alignItems: "center" },
  search: {
    flex: 1,
    backgroundColor: "#171c26",
    color: "#f0f4f8",
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
    fontSize: 14,
  },
  iconBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    backgroundColor: "#1e2633",
    paddingHorizontal: 10,
    paddingVertical: 8,
    borderRadius: 8,
  },
  iconBtnActive: {
    backgroundColor: "#2d7ff9",
  },
  sortTxt: { color: "#f0f4f8", fontSize: 12 },
  syncBtn: {
    backgroundColor: "#2d7ff9",
    padding: 9,
    borderRadius: 8,
  },
  tagsRow: {
    flexDirection: "row",
    alignItems: "center",
    height: 40,
    paddingRight: 8,
    gap: 6,
  },
  tagsBar: { flex: 1 },
  tagsContent: { paddingLeft: 8, paddingRight: 4, gap: 6, alignItems: "center" },
  filterRow: {
    flexDirection: "row",
    alignItems: "center",
    height: 38,
    paddingRight: 8,
    gap: 6,
  },
  plus10Btn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    backgroundColor: "#1e2633",
    borderWidth: 1,
    borderColor: "#2f3a4d",
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 16,
  },
  allTagsBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    backgroundColor: "#1e2633",
    borderWidth: 1,
    borderColor: "#2f3a4d",
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 16,
  },
  allTagsBtnText: {
    color: "#7cc4ff",
    fontSize: 12,
    fontWeight: "600",
  },
  chip: {
    backgroundColor: "#1a212d",
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 16,
  },
  chipActive: { backgroundColor: "#2d7ff9" },
  chipText: { color: "#e1e7ef", fontSize: 12 },
  statsRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 6,
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  stats: { color: "#8a96a8", fontSize: 12, flexShrink: 1 },
  selectAllBtn: {
    backgroundColor: "#1e2633",
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 6,
  },
  selectAllTxt: { color: "#7cc4ff", fontSize: 12, fontWeight: "600" },
  progressBox: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    backgroundColor: "#162235",
    paddingHorizontal: 12,
    paddingVertical: 8,
  },
  progressTxt: { color: "#9ecbff", fontSize: 13, flex: 1 },
  stopBtn: {
    backgroundColor: "#b83535",
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 6,
  },
  stopTxt: { color: "#fff", fontSize: 12, fontWeight: "600" },
  bannerBox: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    backgroundColor: "#13261d",
    paddingHorizontal: 12,
    paddingVertical: 8,
  },
  bannerTxt: { color: "#b6f0cb", fontSize: 12, flex: 1 },
  tile: {
    flex: 1,
    backgroundColor: "#171c26",
    borderRadius: 4,
    overflow: "hidden",
    borderWidth: 2,
    borderColor: "transparent",
  },
  tileSelected: { borderColor: "#4ea1ff" },
  thumb: { width: "100%", height: "100%" },
  placeholder: {
    flex: 1,
    justifyContent: "center",
    alignItems: "center",
    padding: 6,
    gap: 4,
  },
  tileName: { color: "#a5b1c2", fontSize: 10, textAlign: "center" },
  downloadedMark: {
    position: "absolute",
    top: 4,
    left: 4,
    backgroundColor: "rgba(31, 143, 78, 0.9)",
    borderRadius: 10,
    padding: 3,
  },
  tileDownloadOverlay: {
    ...StyleSheet.absoluteFill,
    backgroundColor: "rgba(0, 0, 0, 0.55)",
    justifyContent: "center",
    alignItems: "center",
    zIndex: 10,
  },
  tileDownloadRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 3,
    marginTop: 4,
  },
  tileDownloadPct: {
    color: "#fff",
    fontSize: 10,
  },
  tileCancelBtn: {
    position: "absolute",
    top: 4,
    left: 4,
    width: 22,
    height: 22,
    borderRadius: 11,
    backgroundColor: "rgba(0, 0, 0, 0.7)",
    justifyContent: "center",
    alignItems: "center",
    zIndex: 20,
  },
  tilePauseBtn: {
    position: "absolute",
    top: 4,
    right: 4,
    width: 22,
    height: 22,
    borderRadius: 11,
    backgroundColor: "rgba(0, 0, 0, 0.7)",
    justifyContent: "center",
    alignItems: "center",
    zIndex: 20,
  },
  fileExtLabel: {
    color: "#7cc4ff",
    fontSize: 10,
    fontWeight: "700",
  },
  checkMark: {
    position: "absolute",
    top: 4,
    right: 4,
    width: 20,
    height: 20,
    borderRadius: 10,
    borderWidth: 1.5,
    borderColor: "#fff",
    backgroundColor: "rgba(0,0,0,0.45)",
    justifyContent: "center",
    alignItems: "center",
  },
  checkMarkActive: {
    backgroundColor: "#2d7ff9",
    borderColor: "#2d7ff9",
  },
  badge: {
    position: "absolute",
    bottom: 3,
    right: 3,
    backgroundColor: "rgba(0,0,0,0.68)",
    paddingHorizontal: 5,
    paddingVertical: 2,
    borderRadius: 4,
  },
  badgeText: { color: "#fff", fontSize: 10 },
  empty: {
    color: "#8a96a8",
    textAlign: "center",
    marginTop: 40,
    paddingHorizontal: 24,
  },
  bottomBar: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    backgroundColor: "#141820",
    paddingHorizontal: 10,
    paddingVertical: 10,
    borderTopWidth: 1,
    borderTopColor: "#232a36",
  },
  bottomTitle: { color: "#f0f4f8", fontSize: 12, fontWeight: "600" },
  cancelBtn: {
    backgroundColor: "#263040",
    paddingHorizontal: 10,
    paddingVertical: 10,
    borderRadius: 8,
  },
  deleteBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    backgroundColor: "#b83535",
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderRadius: 8,
  },
  downloadBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    backgroundColor: "#2d7ff9",
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderRadius: 8,
  },
  btnTxt: { color: "#fff", fontSize: 12, fontWeight: "600" },
});
