import { Directory, File } from "expo-file-system";
import { Image } from "expo-image";
import { Stack, useLocalSearchParams, useRouter } from "expo-router";
import { useVideoPlayer, VideoView } from "expo-video";
import { useState } from "react";
import {
  ActivityIndicator,
  Alert,
  Pressable,
  StyleSheet,
  Text,
  View,
} from "react-native";
import { loadSettings, removeCloudDocByMsgId } from "../lib/db";
import { deleteChatMessage, formatBytes } from "../lib/vk";

const VIDEO_EXTS = new Set(["mp4", "mov", "mkv", "avi", "3gp", "webm"]);

export default function ViewerScreen() {
  const router = useRouter();
  const params = useLocalSearchParams<{
    url: string;
    title: string;
    ext: string;
    size: string;
    msgId?: string;
    text?: string;
  }>();

  const isVideo = VIDEO_EXTS.has((params.ext ?? "").toLowerCase());
  const [downloading, setDownloading] = useState(false);

  const player = useVideoPlayer(isVideo ? params.url : null, (p) => {
    p.loop = false;
    p.play();
  });

  const handleDownload = async () => {
    setDownloading(true);
    try {
      const dlDir = new Directory("file:///storage/emulated/0/Download");
      const outDir = new Directory(dlDir, "vkCloud");
      if (!outDir.exists) outDir.create();
      const target = new File(outDir, params.title || "file");
      await File.downloadFileAsync(params.url, target, { idempotent: true });
      Alert.alert("Скачано", `Сохранено в Download/vkCloud/${params.title}`);
    } catch (e: any) {
      Alert.alert("Ошибка скачивания", e?.message ?? String(e));
    } finally {
      setDownloading(false);
    }
  };

  const handleDeleteFromChat = async () => {
    if (!params.msgId) return;
    Alert.alert("Удалить из облака?", "Сообщение будет удалено из чата ВК.", [
      { text: "Отмена", style: "cancel" },
      {
        text: "Удалить",
        style: "destructive",
        onPress: async () => {
          try {
            const s = await loadSettings();
            const msgId = Number(params.msgId);
            await deleteChatMessage(s.vkToken, msgId);
            await removeCloudDocByMsgId(msgId);
            router.back();
          } catch (e: any) {
            Alert.alert("Ошибка", e?.message ?? String(e));
          }
        },
      },
    ]);
  };

  return (
    <View style={styles.root}>
      <Stack.Screen options={{ title: params.title || "Просмотр" }} />

      <View style={styles.stage}>
        {isVideo ? (
          <VideoView
            player={player}
            style={styles.media}
            nativeControls
            contentFit="contain"
          />
        ) : (
          <Image
            source={{ uri: params.url }}
            style={styles.media}
            contentFit="contain"
          />
        )}
      </View>

      <View style={styles.footer}>
        <Text style={styles.meta} numberOfLines={2}>
          {params.title} · {formatBytes(Number(params.size ?? 0))}
        </Text>
        <View style={styles.actions}>
          <Pressable
            style={styles.btn}
            onPress={handleDownload}
            disabled={downloading}
          >
            {downloading ? (
              <ActivityIndicator size="small" color="#fff" />
            ) : (
              <Text style={styles.btnTxt}>Скачать в Download</Text>
            )}
          </Pressable>
          {params.msgId ? (
            <Pressable style={styles.btnDanger} onPress={handleDeleteFromChat}>
              <Text style={styles.btnTxt}>Удалить из чата</Text>
            </Pressable>
          ) : null}
        </View>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: "#000" },
  stage: { flex: 1, justifyContent: "center", alignItems: "center" },
  media: { width: "100%", height: "100%" },
  footer: {
    backgroundColor: "#12161e",
    padding: 12,
    gap: 8,
    borderTopWidth: 1,
    borderTopColor: "#232a36",
  },
  meta: { color: "#d5dde6", fontSize: 13 },
  actions: { flexDirection: "row", gap: 8 },
  btn: {
    flex: 1,
    backgroundColor: "#2d7ff9",
    padding: 12,
    borderRadius: 8,
    alignItems: "center",
  },
  btnDanger: {
    backgroundColor: "#b83535",
    paddingHorizontal: 14,
    paddingVertical: 12,
    borderRadius: 8,
    alignItems: "center",
  },
  btnTxt: { color: "#fff", fontWeight: "600", fontSize: 13 },
});
