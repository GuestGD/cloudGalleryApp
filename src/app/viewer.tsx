import { Ionicons } from "@expo/vector-icons";
import { Image } from "expo-image";
import { Stack, useRouter } from "expo-router";
import { useVideoPlayer, VideoView } from "expo-video";
import { useCallback, useEffect, useMemo, useState } from "react";
import {
  ActivityIndicator,
  Alert,
  FlatList,
  Pressable,
  StyleSheet,
  Text,
  useWindowDimensions,
  View,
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
import { loadSettings, removeCloudDocByMsgId } from "../lib/db";
import {
  deleteFromVkCloud,
  downloadDocToVkCloud,
  ensureDownloadPermission,
  isFileInVkCloud,
} from "../lib/downloads";
import {
  clearViewerSession,
  getViewerSession,
  removeViewerItemByMsgId,
  ViewerItem,
} from "../lib/viewerStore";
import { deleteChatMessage, formatBytes } from "../lib/vk";

const VIDEO_EXTS = new Set(["mp4", "mov", "mkv", "avi", "3gp", "webm"]);

function ZoomableImage({
  uri,
  width,
  height,
  isZoomed,
  onZoomChange,
}: {
  uri: string;
  width: number;
  height: number;
  isZoomed: boolean;
  onZoomChange: (zoomed: boolean) => void;
}) {
  const scale = useSharedValue(1);
  const savedScale = useSharedValue(1);
  const tx = useSharedValue(0);
  const ty = useSharedValue(0);
  const savedTx = useSharedValue(0);
  const savedTy = useSharedValue(0);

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
    [onZoomChange, savedScale, savedTx, savedTy, scale, tx, ty],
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
    [onZoomChange, savedScale, savedTx, savedTy, scale, tx, ty],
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
    [height, isZoomed, savedTx, savedTy, scale, tx, ty, width],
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

  return (
    <GestureDetector gesture={composed}>
      <Animated.View style={[{ width, height }, styles.center, animStyle]}>
        <Image source={{ uri }} style={styles.media} contentFit="contain" />
      </Animated.View>
    </GestureDetector>
  );
}

function VideoSlide({
  uri,
  width,
  height,
  isActive,
}: {
  uri: string;
  width: number;
  height: number;
  isActive: boolean;
}) {
  const player = useVideoPlayer(isActive ? uri : null, (p) => {
    p.loop = false;
  });

  useEffect(() => {
    if (isActive) {
      player.replace(uri);
      player.play();
    } else {
      player.pause();
      player.replace(null);
    }
  }, [isActive, player, uri]);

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

export default function ViewerScreen() {
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const { width, height } = useWindowDimensions();
  const stageHeight = Math.max(240, height - 185 - insets.bottom);

  const session = useMemo(() => getViewerSession(), []);
  const [items, setItems] = useState<ViewerItem[]>(session.items);
  const [activeIndex, setActiveIndex] = useState(session.initialIndex);
  const [isZoomed, setIsZoomed] = useState(false);
  const [downloading, setDownloading] = useState(false);
  const [deletingLocal, setDeletingLocal] = useState(false);
  const [downloadPct, setDownloadPct] = useState(0);
  const [isDownloaded, setIsDownloaded] = useState(false);

  const current = items[activeIndex];

  useEffect(() => {
    if (!current || current.isLocal) {
      setIsDownloaded(false);
      return;
    }
    setIsDownloaded(isFileInVkCloud(current.title, current.ext));
  }, [current]);

  useEffect(() => {
    return () => {
      clearViewerSession();
    };
  }, []);

  const handleZoomChange = useCallback((zoomed: boolean) => {
    setIsZoomed(zoomed);
  }, []);

  const handleDownload = async () => {
    if (!current || isDownloaded || downloading) return;
    setDownloading(true);
    setDownloadPct(0);
    try {
      const ok = await ensureDownloadPermission();
      if (!ok) {
        Alert.alert("Нет доступа", "Разреши сохранение в галерею.");
        return;
      }

      await downloadDocToVkCloud(
        current.url,
        current.title,
        current.ext,
        (frac) => setDownloadPct(Math.round(frac * 100)),
      );
      setIsDownloaded(true);
    } catch (e: any) {
      Alert.alert("Ошибка скачивания", e?.message ?? String(e));
    } finally {
      setDownloading(false);
      setDownloadPct(0);
    }
  };

  const handleDeleteFromDevice = async () => {
    if (!current || deletingLocal) return;
    setDeletingLocal(true);
    try {
      const res = await deleteFromVkCloud([
        { title: current.title, ext: current.ext },
      ]);
      setIsDownloaded(isFileInVkCloud(current.title, current.ext));
      if (res.failed > 0) {
        Alert.alert("Ошибка", "Не удалось удалить файл с устройства.");
      }
    } catch (e: any) {
      Alert.alert("Ошибка", e?.message ?? String(e));
    } finally {
      setDeletingLocal(false);
    }
  };

  const handleDeleteFromChat = async () => {
    if (!current?.msgId) return;
    const msgId = current.msgId;
    Alert.alert("Удалить из облака?", "Сообщение будет удалено из чата ВК.", [
      { text: "Отмена", style: "cancel" },
      {
        text: "Удалить",
        style: "destructive",
        onPress: async () => {
          try {
            const s = await loadSettings();
            await deleteChatMessage(s.vkToken, msgId);
            await removeCloudDocByMsgId(msgId);
            removeViewerItemByMsgId(msgId);

            const next = items.filter((i) => i.msgId !== msgId);
            if (!next.length) {
              router.back();
              return;
            }
            setIsZoomed(false);
            setItems(next);
            setActiveIndex((prev) => Math.min(prev, next.length - 1));
          } catch (e: any) {
            Alert.alert("Ошибка", e?.message ?? String(e));
          }
        },
      },
    ]);
  };

  if (!current) {
    return (
      <View style={[styles.root, styles.center]}>
        <Text style={styles.meta}>Нет файла для просмотра</Text>
      </View>
    );
  }

  return (
    <View style={styles.root}>
      <Stack.Screen
        options={{
          title: `${activeIndex + 1} / ${items.length} · ${current.title}`,
        }}
      />

      <FlatList
        data={items}
        horizontal
        pagingEnabled
        scrollEnabled={!isZoomed}
        showsHorizontalScrollIndicator={false}
        initialScrollIndex={session.initialIndex}
        initialNumToRender={1}
        maxToRenderPerBatch={2}
        windowSize={3}
        keyExtractor={(item, idx) => `${item.msgId ?? item.url}_${idx}`}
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
          const isVideo = VIDEO_EXTS.has((item.ext ?? "").toLowerCase());
          return isVideo ? (
            <VideoSlide
              uri={item.url}
              width={width}
              height={stageHeight}
              isActive={index === activeIndex}
            />
          ) : (
            <ZoomableImage
              uri={item.url}
              width={width}
              height={stageHeight}
              isZoomed={isZoomed && index === activeIndex}
              onZoomChange={handleZoomChange}
            />
          );
        }}
      />

      <View style={[styles.footer, { paddingBottom: 12 + insets.bottom }]}>
        <Text style={styles.meta} numberOfLines={2}>
          {current.title} · {formatBytes(current.size)}
        </Text>
        {!current.isLocal && isDownloaded ? (
          <View style={styles.savedRow}>
            <Ionicons name="checkmark-circle" size={15} color="#4cd97b" />
            <Text style={styles.savedTxt}>Скачано в Pictures/vkCloud</Text>
          </View>
        ) : null}
        {!current.isLocal ? (
          <View style={styles.actions}>
            {isDownloaded ? (
              <Pressable
                style={[
                  styles.btnDeleteLocal,
                  deletingLocal && { opacity: 0.6 },
                ]}
                onPress={handleDeleteFromDevice}
                disabled={deletingLocal}
              >
                {deletingLocal ? (
                  <ActivityIndicator size="small" color="#fff" />
                ) : (
                  <View style={styles.btnContent}>
                    <Ionicons name="trash-outline" size={16} color="#fff" />
                    <Text style={styles.btnTxt}>Удалить с устройства</Text>
                  </View>
                )}
              </Pressable>
            ) : (
              <Pressable
                style={[styles.btn, downloading && { opacity: 0.7 }]}
                onPress={handleDownload}
                disabled={downloading}
              >
                {downloading ? (
                  <View style={styles.btnContent}>
                    <ActivityIndicator size="small" color="#fff" />
                    <Text style={styles.btnTxt}>
                      {downloadPct > 0 ? `${downloadPct}%` : "Скачиваю..."}
                    </Text>
                  </View>
                ) : (
                  <Text style={styles.btnTxt}>Скачать в Pictures/vkCloud</Text>
                )}
              </Pressable>
            )}
            {current.msgId ? (
              <Pressable
                style={styles.btnDanger}
                onPress={handleDeleteFromChat}
              >
                <Text style={styles.btnTxt}>Удалить из чата</Text>
              </Pressable>
            ) : null}
          </View>
        ) : null}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: "#000" },
  center: { justifyContent: "center", alignItems: "center" },
  media: { width: "100%", height: "100%" },
  footer: {
    backgroundColor: "#12161e",
    paddingHorizontal: 12,
    paddingTop: 10,
    gap: 8,
    borderTopWidth: 1,
    borderTopColor: "#232a36",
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
    flex: 1,
    backgroundColor: "#c94040",
    padding: 12,
    borderRadius: 8,
    alignItems: "center",
    justifyContent: "center",
  },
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
});
