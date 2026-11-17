import { Ionicons } from "@expo/vector-icons";
import { FlashList } from "@shopify/flash-list";
import { Image } from "expo-image";
import { useFocusEffect, useRouter } from "expo-router";
import { useCallback, useMemo, useState } from "react";
import {
  ActivityIndicator,
  Alert,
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
import { formatBytes, syncCloudFromVk } from "../../lib/vk";

type SortMode = "newest" | "size" | "name";
const VIDEO_EXTS = new Set(["mp4", "mov", "mkv", "avi", "3gp", "webm"]);

export default function CloudScreen() {
  const router = useRouter();
  const { width } = useWindowDimensions();
  const itemSize = Math.floor((width - 8) / 3);

  const [docs, setDocs] = useState<CloudDoc[]>([]);
  const [query, setQuery] = useState("");
  const [activeTag, setActiveTag] = useState<string>("all");
  const [sortMode, setSortMode] = useState<SortMode>("newest");
  const [syncing, setSyncing] = useState(false);
  const [progressText, setProgressText] = useState("");

  const loadLocal = useCallback(async () => {
    const rows = await getCloudDocs();
    setDocs(rows);
  }, []);

  useFocusEffect(
    useCallback(() => {
      loadLocal();
    }, [loadLocal]),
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

  const cycleSort = () => {
    setSortMode((prev) =>
      prev === "newest" ? "size" : prev === "size" ? "name" : "newest",
    );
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

      <Text style={styles.stats}>
        {progressText
          ? `Синхронизация: ${progressText}`
          : `Показано: ${filtered.length} · ${formatBytes(totalBytes)}`}
      </Text>

      <FlashList
        data={filtered}
        numColumns={3}
        keyExtractor={(item) => item.doc_key}
        renderItem={({ item }) => {
          const isVideo = VIDEO_EXTS.has(item.ext);
          return (
            <Pressable
              style={{ width: itemSize, height: itemSize, padding: 1.5 }}
              onPress={() =>
                router.push({
                  pathname: "/viewer",
                  params: {
                    url: item.url,
                    title: item.title,
                    ext: item.ext,
                    size: String(item.size),
                    msgId: String(item.msg_id),
                    text: item.text,
                  },
                })
              }
            >
              <View style={styles.tile}>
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
            из чата ВК.
          </Text>
        }
      />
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
  stats: {
    color: "#8a96a8",
    fontSize: 12,
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  tile: {
    flex: 1,
    backgroundColor: "#171c26",
    borderRadius: 4,
    overflow: "hidden",
  },
  thumb: { width: "100%", height: "100%" },
  placeholder: {
    flex: 1,
    justifyContent: "center",
    alignItems: "center",
    padding: 6,
    gap: 4,
  },
  tileName: { color: "#a5b1c2", fontSize: 10, textAlign: "center" },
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
});
