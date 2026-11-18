import { Ionicons } from "@expo/vector-icons";
import { FlashList } from "@shopify/flash-list";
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
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  useWindowDimensions,
  View,
} from "react-native";
import {
  CloudDoc,
  getCloudDocsTotalCount,
  getMaxCloudMsgId,
  getStaleCloudDocs,
  getTopCloudTags,
  loadSettings,
  queryCloudDocs,
  replaceCloudDocs,
  updateCloudDocUrls,
  upsertCloudDocs,
  type CloudDocsSortMode,
  type CloudTagCount,
} from "../../lib/db";
import {
  deleteDownloaded,
  downloadCloudDoc,
  ensureDownloadPermission,
  getDownloadedDocKeys,
} from "../../lib/downloads";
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

type SortMode = CloudDocsSortMode;
const VIDEO_EXTS = new Set(["mp4", "mov", "mkv", "avi", "3gp", "webm"]);
const TAGS_LIMIT = 20;
/** Задержка поиска: SQL-запрос не выполняется на каждый символ (P-04). */
const SEARCH_DEBOUNCE_MS = 250;

/**
 * Ячейка сетки облака (P-08): миниатюра — только preview_url. Полный оригинал
 * (item.url) никогда не грузится ради превью. Ошибка запоминается по doc_key,
 * поэтому переиспользованная ячейка с другим документом показывает превью
 * снова — без useEffect и setState в нём.
 */
const CloudTile = React.memo(function CloudTile({
  item,
  itemSize,
  selectMode,
  isSelected,
  isOnDevice,
  onPress,
  onLongPress,
}: {
  item: CloudDoc;
  itemSize: number;
  selectMode: boolean;
  isSelected: boolean;
  isOnDevice: boolean;
  onPress: () => void;
  onLongPress: () => void;
}) {
  const isVideo = VIDEO_EXTS.has(item.ext);
  const [failedDocKey, setFailedDocKey] = useState<string | null>(null);
  const previewUri =
    item.preview_url && failedDocKey !== item.doc_key ? item.preview_url : "";

  return (
    <Pressable
      style={{ width: itemSize, height: itemSize, padding: 1.5 }}
      onPress={onPress}
      onLongPress={onLongPress}
    >
      <View style={[styles.tile, isSelected && styles.tileSelected]}>
        {previewUri ? (
          <Image
            source={{ uri: previewUri }}
            recyclingKey={item.doc_key}
            cachePolicy="memory-disk"
            transition={120}
            style={styles.thumb}
            contentFit="cover"
            onError={() => setFailedDocKey(item.doc_key)}
          />
        ) : (
          <View style={styles.placeholder}>
            <Ionicons
              name={isVideo ? "videocam" : "image-outline"}
              size={28}
              color="#6f86a6"
            />
            <Text style={styles.tileName} numberOfLines={2}>
              {item.title}
            </Text>
          </View>
        )}

        {isOnDevice ? (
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
      </View>
    </Pressable>
  );
});

export default function CloudScreen() {
  const router = useRouter();
  const { width } = useWindowDimensions();
  const itemSize = Math.floor((width - 8) / 3);

  const [docs, setDocs] = useState<CloudDoc[]>([]);
  const [allCount, setAllCount] = useState(0);
  const [tagCounts, setTagCounts] = useState<CloudTagCount[]>([]);
  const [filteredBytes, setFilteredBytes] = useState(0);
  const [downloadedKeys, setDownloadedKeys] = useState<Set<string>>(
    new Set(),
  );
  const [query, setQuery] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const [activeTag, setActiveTag] = useState<string>("all");
  const [sortMode, setSortMode] = useState<SortMode>("newest");
  const [syncing, setSyncing] = useState(false);
  const [progressText, setProgressText] = useState("");
  // Счётчик перезагрузки: меняется после синхронизации/возврата на экран.
  const [reloadToken, setReloadToken] = useState(0);
  // Отмена полной/инкрементальной синхронизации кнопкой «Стоп» (P-05).
  const syncCancelRef = useRef(false);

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

  const clearBannerTimer = useCallback(() => {
    if (bannerTimerRef.current) {
      clearTimeout(bannerTimerRef.current);
      bannerTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      // Отменяем пакетную операцию, синхронизацию и таймер баннера (B-27).
      cancelBatchRef.current = true;
      syncCancelRef.current = true;
      clearBannerTimer();
    };
  }, [clearBannerTimer]);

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
    const dlSet = await getDownloadedDocKeys();
    if (!mountedRef.current) return;
    setDownloadedKeys(dlSet);
    // Сами документы перечитываются эффектом ниже: фильтр и сортировка в SQL.
    setReloadToken((prev) => prev + 1);
  }, []);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const [res, tags, total] = await Promise.all([
          queryCloudDocs({
            query: debouncedQuery,
            tag: activeTag === "all" ? "" : activeTag,
            sortMode,
          }),
          getTopCloudTags(TAGS_LIMIT),
          getCloudDocsTotalCount(),
        ]);
        if (cancelled || !mountedRef.current) return;
        setDocs(res.docs);
        setFilteredBytes(res.totalBytes);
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
  }, [debouncedQuery, activeTag, sortMode, reloadToken]);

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
        const updates: { docKey: string; url: string }[] = [];
        for (const doc of stale) {
          const url = fresh.get(doc.doc_key);
          // url_fetched_at обновляем для ВСЕХ найденных документов, иначе одни
          // и те же строки будут запрашиваться при каждой синхронизации (B-06).
          if (url) updates.push({ docKey: doc.doc_key, url });
        }
        await updateCloudDocUrls(updates);
      } catch (error) {
        // Ссылки обновятся при следующей синхронизации, но причину видно в dev.
        if (__DEV__) {
          console.warn("refreshStaleUrls failed:", error);
        }
      }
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

  // Теги и документы уже отфильтрованы/посчитаны в SQL (P-04).
  const availableTags = tagCounts;

  const selectedItems = useMemo(
    () => docs.filter((d) => selectedKeys.has(d.doc_key)),
    [docs, selectedKeys],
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

  const cycleSort = () => {
    setSortMode((prev) =>
      prev === "newest" ? "size" : prev === "size" ? "name" : "newest",
    );
  };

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
    if (busyBatch || !docs.length) return;
    setSelectMode(true);
    setSelectedKeys(new Set(docs.map((d) => d.doc_key)));
  };

  const openViewer = useCallback(
    (index: number) => {
      setViewerSession(
        docs.map((d) => ({
          // Старые записи в SQLite могли сохранить http:// (B-15).
          url: normalizeVkUrl(d.url),
          title: d.title,
          ext: d.ext,
          size: d.size,
          msgId: d.msg_id,
          docKey: d.doc_key,
          text: d.text,
          // Размеры для «Свойств» без скачивания оригинала (P-09).
          width: d.width,
          height: d.height,
        })),
        index,
      );
      router.push("/viewer");
    },
    [docs, router],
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
    clearBannerTimer();
    setBatchBanner("");

    const total = toDownload.length;
    let ok = 0;
    let already = 0;
    let failed = 0;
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
            // Пользователь сам нажал «Стоп» — это не ошибка (B-11).
            if (!cancelBatchRef.current) {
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

      const dlSet = await getDownloadedDocKeys();
      if (mountedRef.current) setDownloadedKeys(dlSet);

      const stoppedTxt = cancelBatchRef.current ? " (остановлено)" : "";
      const reasonTxt =
        failed > 0 && firstErrorMessage ? ` (${firstErrorMessage})` : "";
      showBanner(
        `Скачивание${stoppedTxt}: новых ${ok}, уже на устройстве ${already}, ошибок ${failed}${reasonTxt}`,
      );
    }
  };

  const handleBatchDeleteLocal = () => {
    if (!toDeleteLocal.length || busyBatch) return;
    Alert.alert(
      "Удалить с устройства?",
      `Локальные копии (${toDeleteLocal.length}) будут удалены из Pictures/vkCloud. В облаке файлы останутся.`,
      [
        { text: "Отмена", style: "cancel" },
        {
          text: "Удалить",
          style: "destructive",
          onPress: async () => {
            setBatchMode("delete");
            setBusyBatch(true);
            setBatchPct(0);
            setBatchStatus(
              `Удаление с устройства (${toDeleteLocal.length})...`,
            );
            try {
              // Удаляем строго те локальные копии, чьи doc_key выбраны (B-02).
              const res = await deleteDownloaded(
                toDeleteLocal.map((d) => ({ docKey: d.doc_key })),
              );
              const dlSet = await getDownloadedDocKeys();
              if (mountedRef.current) {
                setDownloadedKeys(dlSet);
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
    () => ({ selectMode, selectedKeys, downloadedKeys, busyBatch }),
    [selectMode, selectedKeys, downloadedKeys, busyBatch],
  );

  const renderCloudItem = useCallback(
    ({ item, index }: { item: CloudDoc; index: number }) => {
      const isSelected = selectedKeys.has(item.doc_key);
      const isOnDevice = downloadedKeys.has(item.doc_key);

      return (
        <CloudTile
          item={item}
          itemSize={itemSize}
          selectMode={selectMode}
          isSelected={isSelected}
          isOnDevice={isOnDevice}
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
        />
      );
    },
    [
      busyBatch,
      downloadedKeys,
      itemSize,
      openViewer,
      selectMode,
      selectedKeys,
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
          placeholder="Поиск по имени или #тегу..."
          placeholderTextColor="#6b7688"
        />
        <Pressable style={styles.iconBtn} onPress={cycleSort}>
          <Ionicons name="swap-vertical" size={18} color="#f0f4f8" />
          <Text style={styles.sortTxt}>
            {sortMode === "newest"
              ? "Новые"
              : sortMode === "size"
                ? "Размер"
                : "Имя"}
          </Text>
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

      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        style={styles.tagsBar}
        contentContainerStyle={styles.tagsContent}
      >
        <Pressable
          style={[styles.chip, activeTag === "all" && styles.chipActive]}
          onPress={() => setActiveTag("all")}
        >
          <Text style={styles.chipText}>Все ({allCount})</Text>
        </Pressable>
        {availableTags.map(({ tag, count }) => (
          <Pressable
            key={tag}
            style={[styles.chip, activeTag === tag && styles.chipActive]}
            onPress={() => setActiveTag(activeTag === tag ? "all" : tag)}
          >
            <Text style={styles.chipText}>
              {tag} ({count})
            </Text>
          </Pressable>
        ))}
      </ScrollView>

      <View style={styles.statsRow}>
        <Text style={styles.stats}>
          {progressText
            ? `Синхронизация: ${progressText}`
            : `Показано: ${docs.length} · ${formatBytes(filteredBytes)}`}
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
              Выбрать все ({docs.length})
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

      <FlashList
        data={docs}
        numColumns={3}
        extraData={listExtraData}
        keyExtractor={(item) => item.doc_key}
        renderItem={renderCloudItem}
        ListEmptyComponent={
          <Text style={styles.empty}>
            Пусто. Нажми кнопку обновления справа вверху, чтобы загрузить индекс
            из чата.
          </Text>
        }
      />

      {selectMode && selectedItems.length > 0 ? (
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
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: "#0e1116" },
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
  tagsBar: { maxHeight: 40 },
  tagsContent: { paddingHorizontal: 8, gap: 6, alignItems: "center" },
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
