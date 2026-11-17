import { Ionicons } from "@expo/vector-icons";
import { FlashList } from "@shopify/flash-list";
import { Image } from "expo-image";
import { useFocusEffect, useRouter } from "expo-router";
import { useCallback, useMemo, useRef, useState } from "react";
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
  getCloudDocs,
  loadSettings,
  replaceCloudDocs,
} from "../../lib/db";
import {
  downloadDocToVkCloud,
  ensureDownloadPermission,
  getSafeDownloadName,
  getVkCloudDownloadedSet,
} from "../../lib/downloads";
import { setViewerSession } from "../../lib/viewerStore";
import { formatBytes, syncCloudFromVk } from "../../lib/vk";

type SortMode = "newest" | "size" | "name";
const VIDEO_EXTS = new Set(["mp4", "mov", "mkv", "avi", "3gp", "webm"]);

export default function CloudScreen() {
  const router = useRouter();
  const { width } = useWindowDimensions();
  const itemSize = Math.floor((width - 8) / 3);

  const [docs, setDocs] = useState<CloudDoc[]>([]);
  const [downloadedNames, setDownloadedNames] = useState<Set<string>>(
    new Set(),
  );
  const [query, setQuery] = useState("");
  const [activeTag, setActiveTag] = useState<string>("all");
  const [sortMode, setSortMode] = useState<SortMode>("newest");
  const [syncing, setSyncing] = useState(false);
  const [progressText, setProgressText] = useState("");

  const [selectMode, setSelectMode] = useState(false);
  const [selectedKeys, setSelectedKeys] = useState<Set<string>>(new Set());

  const [downloadingBatch, setDownloadingBatch] = useState(false);
  const [batchStatus, setBatchStatus] = useState("");
  const [batchPct, setBatchPct] = useState(0);
  const [batchBanner, setBatchBanner] = useState("");
  const cancelBatchRef = useRef(false);
  const activeCancelFnRef = useRef<(() => Promise<void>) | null>(null);

  const loadLocal = useCallback(async () => {
    const [rows, dlSet] = await Promise.all([
      getCloudDocs(),
      getVkCloudDownloadedSet(),
    ]);
    setDocs(rows);
    setDownloadedNames(dlSet);
  }, []);

  useFocusEffect(
    useCallback(() => {
      loadLocal();
    }, [loadLocal]),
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

  const handleSync = async () => {
    const s = await loadSettings();
    if (!s.vkToken || !s.peerId) {
      Alert.alert(
        "Нет настроек",
        "Сначала заполни токен и нажми «Сохранить и проверить VK» на вкладке Настройки.",
      );
      return;
    }
    setSyncing(true);
    setProgressText("Загрузка...");
    try {
      const fresh = await syncCloudFromVk(
        s.vkToken,
        Number(s.peerId),
        (loaded, total) => setProgressText(`${loaded} / ${total}`),
      );
      await replaceCloudDocs(fresh);
      await loadLocal();
    } catch (e: any) {
      Alert.alert("Ошибка синхронизации", e?.message ?? String(e));
    } finally {
      setSyncing(false);
      setProgressText("");
    }
  };

  const availableTags = useMemo(() => {
    const counts = new Map<string, number>();
    for (const d of docs) {
      try {
        const tags: string[] = JSON.parse(d.tags_json);
        for (const t of tags) {
          counts.set(t, (counts.get(t) ?? 0) + 1);
        }
      } catch {}
    }
    return Array.from(counts.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, 20)
      .map(([tag, count]) => ({ tag, count }));
  }, [docs]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = docs.filter((d) => {
      if (
        q &&
        !d.title.toLowerCase().includes(q) &&
        !d.text.toLowerCase().includes(q)
      ) {
        return false;
      }
      if (activeTag !== "all") {
        if (!d.tags_json.includes(`"${activeTag}"`)) return false;
      }
      return true;
    });

    if (sortMode === "size") {
      return [...list].sort((a, b) => b.size - a.size);
    }
    if (sortMode === "name") {
      return [...list].sort((a, b) => a.title.localeCompare(b.title));
    }
    return list;
  }, [docs, query, activeTag, sortMode]);

  const totalBytes = useMemo(
    () => filtered.reduce((acc, d) => acc + d.size, 0),
    [filtered],
  );

  const selectedBytes = useMemo(
    () =>
      filtered
        .filter((d) => selectedKeys.has(d.doc_key))
        .reduce((acc, d) => acc + d.size, 0),
    [filtered, selectedKeys],
  );

  const cycleSort = () => {
    setSortMode((prev) =>
      prev === "newest" ? "size" : prev === "size" ? "name" : "newest",
    );
  };

  const toggleKey = (docKey: string) => {
    setSelectedKeys((prev) => {
      const next = new Set(prev);
      if (next.has(docKey)) next.delete(docKey);
      else next.add(docKey);
      if (next.size === 0) setSelectMode(false);
      return next;
    });
  };

  const toggleSelectMode = () => {
    if (selectMode) {
      setSelectMode(false);
      setSelectedKeys(new Set());
    } else {
      setSelectMode(true);
    }
  };

  const selectAllFiltered = () => {
    if (!filtered.length) return;
    setSelectMode(true);
    setSelectedKeys(new Set(filtered.map((d) => d.doc_key)));
  };

  const openViewer = (index: number) => {
    setViewerSession(
      filtered.map((d) => ({
        url: d.url,
        title: d.title,
        ext: d.ext,
        size: d.size,
        msgId: d.msg_id,
        text: d.text,
      })),
      index,
    );
    router.push("/viewer");
  };

  const handleStopBatch = async () => {
    cancelBatchRef.current = true;
    try {
      await activeCancelFnRef.current?.();
    } catch {}
  };

  const handleBatchDownload = async () => {
    const chosen = filtered.filter((d) => selectedKeys.has(d.doc_key));
    if (!chosen.length || downloadingBatch) return;

    const okPerm = await ensureDownloadPermission();
    if (!okPerm) {
      Alert.alert("Нет доступа", "Разреши сохранение в галерею.");
      return;
    }

    cancelBatchRef.current = false;
    setDownloadingBatch(true);
    setBatchBanner("");
    let ok = 0;
    let already = 0;
    let failed = 0;

    try {
      for (let i = 0; i < chosen.length; i++) {
        if (cancelBatchRef.current) break;
        const item = chosen[i];
        setBatchPct(0);
        setBatchStatus(`[${i + 1}/${chosen.length}] ${item.title}`);

        try {
          const res = await downloadDocToVkCloud(
            item.url,
            item.title,
            item.ext,
            (frac) => setBatchPct(Math.round(frac * 100)),
            (fn) => {
              activeCancelFnRef.current = fn;
            },
          );
          if (res === "already") already++;
          else ok++;
        } catch {
          if (cancelBatchRef.current) break;
          failed++;
        }
      }
    } finally {
      activeCancelFnRef.current = null;
      setDownloadingBatch(false);
      setBatchStatus("");
      setBatchPct(0);
      setSelectMode(false);
      setSelectedKeys(new Set());

      const dlSet = await getVkCloudDownloadedSet();
      setDownloadedNames(dlSet);

      const stoppedTxt = cancelBatchRef.current ? " (остановлено)" : "";
      setBatchBanner(
        `Скачивание${stoppedTxt}: новых ${ok}, уже на устройстве ${already}, ошибок ${failed}`,
      );
    }
  };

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
          style={[styles.iconBtn, selectMode && styles.iconBtnActive]}
          onPress={toggleSelectMode}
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
          disabled={syncing}
        >
          {syncing ? (
            <ActivityIndicator size="small" color="#fff" />
          ) : (
            <Ionicons name="refresh" size={18} color="#fff" />
          )}
        </Pressable>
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
          <Text style={styles.chipText}>Все ({docs.length})</Text>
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
            : `Показано: ${filtered.length} · ${formatBytes(totalBytes)}`}
        </Text>
        {selectMode ? (
          <Pressable style={styles.selectAllBtn} onPress={selectAllFiltered}>
            <Text style={styles.selectAllTxt}>
              Выбрать все ({filtered.length})
            </Text>
          </Pressable>
        ) : null}
      </View>

      {downloadingBatch ? (
        <View style={styles.progressBox}>
          <ActivityIndicator size="small" color="#4ea1ff" />
          <Text style={styles.progressTxt} numberOfLines={1}>
            {batchStatus} {batchPct > 0 ? `· ${batchPct}%` : ""}
          </Text>
          <Pressable style={styles.stopBtn} onPress={handleStopBatch}>
            <Text style={styles.stopTxt}>Стоп</Text>
          </Pressable>
        </View>
      ) : batchBanner ? (
        <Pressable style={styles.bannerBox} onPress={() => setBatchBanner("")}>
          <Ionicons name="checkmark-circle" size={16} color="#58d68d" />
          <Text style={styles.bannerTxt}>{batchBanner}</Text>
          <Ionicons name="close" size={16} color="#8a96a8" />
        </Pressable>
      ) : null}

      <FlashList
        data={filtered}
        numColumns={3}
        extraData={{ selectMode, selectedKeys, downloadedNames }}
        keyExtractor={(item) => item.doc_key}
        renderItem={({ item, index }) => {
          const isVideo = VIDEO_EXTS.has(item.ext);
          const isSelected = selectedKeys.has(item.doc_key);
          const safeName = getSafeDownloadName(
            item.title,
            item.ext,
          ).toLowerCase();
          const isOnDevice = downloadedNames.has(safeName);

          return (
            <Pressable
              style={{ width: itemSize, height: itemSize, padding: 1.5 }}
              onPress={() => {
                if (selectMode) toggleKey(item.doc_key);
                else openViewer(index);
              }}
              onLongPress={() => {
                setSelectMode(true);
                toggleKey(item.doc_key);
              }}
            >
              <View style={[styles.tile, isSelected && styles.tileSelected]}>
                {item.preview_url ? (
                  <Image
                    source={{ uri: item.preview_url }}
                    recyclingKey={item.doc_key}
                    style={styles.thumb}
                    contentFit="cover"
                  />
                ) : (
                  <View style={styles.placeholder}>
                    <Ionicons
                      name={isVideo ? "videocam" : "document"}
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
                    style={[
                      styles.checkMark,
                      isSelected && styles.checkMarkActive,
                    ]}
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
        }}
        ListEmptyComponent={
          <Text style={styles.empty}>
            Пусто. Нажми кнопку обновления справа вверху, чтобы загрузить индекс
            из чата.
          </Text>
        }
      />

      {selectMode && selectedKeys.size > 0 ? (
        <View style={styles.bottomBar}>
          <View style={{ flex: 1 }}>
            <Text style={styles.bottomTitle}>
              Выбрано: {selectedKeys.size} · {formatBytes(selectedBytes)}
            </Text>
          </View>
          <Pressable
            style={styles.cancelBtn}
            onPress={() => {
              setSelectMode(false);
              setSelectedKeys(new Set());
            }}
            disabled={downloadingBatch}
          >
            <Text style={styles.btnTxt}>Отмена</Text>
          </Pressable>
          <Pressable
            style={[styles.downloadBtn, downloadingBatch && { opacity: 0.6 }]}
            onPress={handleBatchDownload}
            disabled={downloadingBatch}
          >
            <Ionicons name="download-outline" size={16} color="#fff" />
            <Text style={styles.btnTxt}>Скачать</Text>
          </Pressable>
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
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  stats: { color: "#8a96a8", fontSize: 12 },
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
    gap: 8,
    backgroundColor: "#141820",
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderTopWidth: 1,
    borderTopColor: "#232a36",
  },
  bottomTitle: { color: "#f0f4f8", fontSize: 13, fontWeight: "600" },
  cancelBtn: {
    backgroundColor: "#263040",
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderRadius: 8,
  },
  downloadBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    backgroundColor: "#2d7ff9",
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderRadius: 8,
  },
  btnTxt: { color: "#fff", fontSize: 13, fontWeight: "600" },
});
